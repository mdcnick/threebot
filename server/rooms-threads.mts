// Creating a room's member threads. Each member gets its own ordinary T3 thread in its own
// project, titled `#<room>`, so the Bot's one-to-one conversation is not in the room's context.
import { randomUUID } from "node:crypto";
import { THREAD_GONE_AFTER_MS, isTransientT3Error, t3CauseHas } from "./t3-transient.mts";
import type { Room, RoomSettings, RoomMember, RoomsStore } from "./rooms.mts";

/** The slice of the T3 client the threads need; a test passes a fake. */
export type RoomRpc = { call(tag: string, payload: object): Promise<unknown> };
export type LaunchRpc = RoomRpc & { dispatch(command: object): Promise<unknown> };
export type RoomBot = {
  slug: string;
  name: string;
  projectId: string | null;
  mainThreadId: string | null;
  /** The Bot's own model choice, when it has one. */
  model?: unknown;
};
/** What the app would use for a Bot that has no main thread yet. */
export type LaunchDefaults = { runtimeMode?: string; model?: unknown };

type Projection = { thread?: { runtimeMode?: unknown; modelSelection?: unknown } | null } | null;

/**
 * Reads the Bot's main thread once: a room thread always gets the Bot's own runtime mode (a room
 * never changes what a Bot may do without asking), and its model unless the room pins one.
 * A Bot with no main thread (or an unreadable projection) falls back to the app's defaults.
 */
export async function resolveMemberLaunch({ rpc, bot, settings, defaults, requireLive = false }: {
  requireLive?: boolean;
  rpc: RoomRpc;
  bot: RoomBot;
  settings: RoomSettings;
  defaults: LaunchDefaults;
}): Promise<{ runtimeMode: string; modelSelection: unknown }> {
  let projection: Projection = null;
  if (bot.mainThreadId) {
    const read = rpc.call("orchestration.getThreadProjection", { threadId: bot.mainThreadId });
    projection = await (requireLive ? read : read.catch(() => null)) as Projection;
    if (requireLive && !projection?.thread) throw new Error("Could not verify the Bot's current settings");
  }
  const runtimeMode = (typeof projection?.thread?.runtimeMode === "string" && projection.thread.runtimeMode)
    || defaults.runtimeMode
    || "auto";
  const modelSelection = settings.model !== "inherit" && settings.model !== undefined && settings.model !== null
    ? settings.model
    : (projection?.thread?.modelSelection ?? bot.model ?? defaults.model ?? null);
  return { runtimeMode, modelSelection };
}

/** A failed replay alone cannot distinguish a deleted thread from an interrupted launch. */
async function checkReservation(rpc: RoomRpc, rooms: RoomsStore, id: string, slug: string,
  launch: NonNullable<RoomMember["pendingLaunch"]>, now: () => number) {
  let missing: boolean;
  try {
    const projection = await rpc.call("orchestration.getThreadProjection", { threadId: launch.threadId }) as Projection;
    if (!projection?.thread && projection?.thread !== null) return;
    missing = projection.thread === null;
  } catch (error) {
    if (!t3CauseHas(error, ["ProjectionStoreThreadNotFoundError"])) return;
    missing = true;
  }
  const at = now();
  await rooms.setMember(id, slug, (member) => {
    const pending = member.pendingLaunch;
    if (!pending || pending.commandId !== launch.commandId) return null;
    if (!missing) return pending.goneSince === undefined ? null : { pendingLaunch: { ...pending, goneSince: undefined } };
    if (pending.goneSince === undefined) return { pendingLaunch: { ...pending, goneSince: at } };
    return at - pending.goneSince >= THREAD_GONE_AFTER_MS ? { pendingLaunch: undefined } : null;
  });
}

/** Reserve the same command for route and turn retries. Only publish a confirmed thread. */
export async function launchRoomThread({ rooms, rpc, room, slug, bot, settings, defaults, now = Date.now }: {
  now?: () => number;
  rooms: RoomsStore;
  rpc: LaunchRpc;
  room: Room;
  slug: string;
  bot: RoomBot;
  settings: RoomSettings;
  defaults: LaunchDefaults;
}): Promise<RoomMember> {
  const member = room.members.find((candidate) => candidate.slug === slug);
  if (member?.threadId) return member;
  const projectId = bot.projectId;
  if (!projectId) throw new Error(`${bot.name} has no T3 project yet`);
  const saved = member?.pendingLaunch;
  const options = saved?.projectId === projectId ? saved : await resolveMemberLaunch({ rpc, bot, settings, defaults });
  const commandId = randomUUID();
  const reserved = await rooms.setMember(room.id, slug, (current) => {
    if (current.threadId || current.pendingLaunch?.projectId === projectId) return null;
    return { refusedLaunchId: undefined, pendingLaunch: {
      projectId, threadId: randomUUID(), commandId, title: `#${room.name}`,
      runtimeMode: options.runtimeMode, modelSelection: options.modelSelection,
    } };
  });
  const current = reserved.members.find((candidate) => candidate.slug === slug)!;
  if (current.threadId) return current;
  const { goneSince: _goneSince, ...launch } = current.pendingLaunch!;
  try {
    await rpc.call("orchestration.launchThread", {
      ...launch,
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
    });
  } catch (error) {
    // A definitive refusal releases the IDs immediately. Do not probe a timed-out transport.
    if (t3CauseHas(error, ["OrchestratorCommandPreviouslyRejectedError", "OrchestratorCommandIdConflictError"])) {
      await rooms.setMember(room.id, slug, (latest) =>
        latest.pendingLaunch?.commandId === launch.commandId
          ? { pendingLaunch: undefined, refusedLaunchId: launch.commandId } : null);
    } else if (!isTransientT3Error(error)) {
      await checkReservation(rpc, rooms, room.id, slug, launch, now);
    }
    throw error;
  }
  // Replay the original payload for idempotency, then apply current settings before a turn
  // can use the thread. A failed refresh keeps the reservation available for another retry.
  let { runtimeMode, modelSelection } = launch;
  const latestRoom = await rooms.get(room.id);
  const live = latestRoom?.members.find((candidate) => candidate.slug === slug);
  if (!latestRoom || !live) throw new Error("no such room member");
  if (live.threadId) return live;
  if ((live.pendingLaunch?.commandId ?? live.refusedLaunchId) !== launch.commandId) throw new Error("Room launch was superseded");
  if (launch.commandId !== commandId || live.fresh || live.refusedLaunchId) {
    const desired = await resolveMemberLaunch({ rpc, bot, settings: latestRoom.settings, defaults, requireLive: true });
    if (desired.runtimeMode !== runtimeMode) {
      await rpc.dispatch({ type: "thread.runtime-mode.set", threadId: launch.threadId, runtimeMode: desired.runtimeMode });
      runtimeMode = desired.runtimeMode;
    }
    if (desired.modelSelection && JSON.stringify(desired.modelSelection) !== JSON.stringify(modelSelection)) {
      await rpc.dispatch({ type: "thread.model-selection.set", threadId: launch.threadId, modelSelection: desired.modelSelection });
      modelSelection = desired.modelSelection;
    }
  }
  const updated = await rooms.setMember(room.id, slug, (latest) => {
    if (latest.threadId) return null;
    if ((latest.pendingLaunch?.commandId ?? latest.refusedLaunchId) !== launch.commandId) return null;
    return { threadId: launch.threadId, status: "ready", model: modelSelection, runtimeMode, pendingLaunch: undefined, refusedLaunchId: undefined };
  });
  return updated.members.find((candidate) => candidate.slug === slug)!;
}
