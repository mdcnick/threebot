import { keepThreadsActive, settleQuietThreads } from "./auto-settle.mts";
import { botThreadOwner, type BotThread } from "./auto-update.mts";
import { activeEnvironmentOf } from "./bot-placement.mts";
import type { EnvironmentPool } from "./environment-pool.mts";
import { remoteThreads, type BotWork } from "./machine-alerts.mts";
import type { Bot } from "./main-bot.mts";
import type { RoomsStore } from "./rooms.mts";
import { isProjectEnrichmentSnapshot, type SharedT3Streams } from "./t3-observations.mts";
import type { ThreadProjection } from "./thread-meta.mts";
import { withTimeout } from "./timeout.mts";
import type { UsageRoutine } from "./usage-pass.mts";

export type ScheduledTaskRecord = UsageRoutine & {
  title?: string;
  lastRunAt?: string | null;
  lastRunStatus?: string | null;
  lastRunQueued?: boolean;
  lastRunInProgress?: boolean;
  runCount?: number;
  [key: string]: unknown;
};

/** Look up and maintain the threads each Bot owns on its active T3 machine. */
export function createBotEnvironments({ pool, listBots, rooms, localEnvironmentId, remoteOnly, settleEnabled, localStreams }: {
  pool: EnvironmentPool;
  listBots: () => Promise<Bot[]>;
  rooms: Pick<RoomsStore, "list">;
  localEnvironmentId: () => Promise<string | null>;
  remoteOnly: boolean;
  settleEnabled: () => Promise<boolean>;
  /** Optional shared persistent local streams (push + routine history); reused only when live & authoritative on the same client. */
  localStreams?: SharedT3Streams;
}) {
  async function shellThreads(
    omitIdleSubagents = true,
    environmentId = "local",
    options?: { fresh?: boolean; timeoutMs?: number },
  ): Promise<(BotThread & { updatedAt?: string | null })[]> {
    const fresh = options?.fresh === true;
    const timeoutMs = options?.timeoutMs ?? 15_000;
    if (!fresh && omitIdleSubagents && localStreams && (await pool.keyOf(environmentId)) === "local") {
      const client = await withTimeout(pool.connect("local"), Math.min(10_000, timeoutMs), "T3 timed out");
      const live = localStreams.currentShellThreads(client);
      if (live !== null) return live as unknown as (BotThread & { updatedAt?: string | null })[];
    }
    return pool.readFirstStream<(BotThread & { updatedAt?: string | null })[]>({
      environmentId,
      tag: "orchestration.subscribeShell",
      payload: { omitIdleSubagents },
      pick: (event) => event?.kind === "snapshot" && !isProjectEnrichmentSnapshot(event)
        ? (Array.isArray(event.snapshot?.threads) ? event.snapshot.threads : [])
        : undefined,
      key: `shell:omitIdleSubagents=${Boolean(omitIdleSubagents)}`,
      fresh,
      timeoutMs,
    });
  }

  async function usageRoutines(
    environmentId = "local",
    options?: { fresh?: boolean; timeoutMs?: number },
  ): Promise<ScheduledTaskRecord[]> {
    const fresh = options?.fresh === true;
    const timeoutMs = options?.timeoutMs ?? 15_000;
    if (!fresh && localStreams && (await pool.keyOf(environmentId)) === "local") {
      const client = await withTimeout(pool.connect("local"), Math.min(10_000, timeoutMs), "T3 timed out");
      const live = localStreams.currentTasks(client);
      if (live !== null) return live as ScheduledTaskRecord[];
    }
    return pool.readFirstStream<ScheduledTaskRecord[]>({
      environmentId,
      tag: "scheduledTasks.subscribe",
      payload: {},
      pick: (event) => Array.isArray(event?.tasks) ? event.tasks : undefined,
      key: "tasks",
      fresh,
      timeoutMs,
    });
  }

  async function botsByEnvironment() {
    const bots = await listBots();
    const localId = bots.some((bot) => activeEnvironmentOf(bot) !== "local") ? await localEnvironmentId() : null;
    const groups = new Map<string, Bot[]>();
    for (const bot of bots) {
      const active = activeEnvironmentOf(bot);
      const key = active === localId ? "local" : active;
      const group = groups.get(key);
      if (group) group.push(bot);
      else groups.set(key, [bot]);
    }
    return groups;
  }

  async function environmentForRoomPayload(payload: Record<string, unknown>): Promise<string | null> {
    const threadId = typeof payload.threadId === "string" ? payload.threadId : null;
    const projectId = typeof payload.projectId === "string" ? payload.projectId : null;
    if (!threadId && !projectId) return null;
    const bots = await listBots().catch(() => []);
    if (projectId) {
      const owner = bots.find((b) => b.projectId === projectId);
      if (owner) return owner.activeEnvironmentId ?? owner.environmentId ?? null;
    }
    if (threadId) {
      const owner = bots.find((b) => b.mainThreadId === threadId);
      if (owner) return owner.activeEnvironmentId ?? owner.environmentId ?? null;
      const allRooms = await rooms.list().catch(() => []);
      for (const room of allRooms) {
        const member = [...room.members, ...(room.formerMembers ?? [])].find((m) => m.threadId === threadId || m.pendingLaunch?.threadId === threadId);
        if (member) {
          const bot = bots.find((b) => b.slug === member.slug);
          if (bot) return bot.activeEnvironmentId ?? bot.environmentId ?? null;
        }
      }
    }
    return null;
  }

  // Main and room threads have an explicit placement. Side conversations only appear in the T3 shell.
  // Concurrent shell and projection reads coalesce per machine/client inside `pool`.
  async function previewProjection(threadId: string): Promise<ThreadProjection | null> {
    // Says which machine it came from, so a preview can tell this thread's own machine from another (#555).
    const projection = async (env: string) => {
      const read = await pool.observeThreadProjection<ThreadProjection | null>(env, threadId);
      return read ? { ...read, environmentId: env } : read;
    };
    const known = await environmentForRoomPayload({ threadId });
    if (known) return projection(known);
    if (!remoteOnly) {
      const local = await projection("local").catch(() => null);
      if (local) return local;
    }
    const groups = await botsByEnvironment();
    groups.delete("local");
    return Promise.any([...groups].map(async ([env, bots]) => {
      const thread = (await shellThreads(false, env)).find((candidate) => candidate.id === threadId);
      if (!thread || !botThreadOwner(bots)(thread)) throw new Error("Thread not found on this machine");
      return projection(env);
    }));
  }

  async function forBotThreads(work: (environmentId: string, bots: Bot[], threadIds: (string | null)[]) => Promise<string[]>) {
    const [groups, allRooms] = await Promise.all([botsByEnvironment(), rooms.list()]);
    const hosts = new Map([...groups].flatMap(([env, bots]) => bots.map((bot) => [bot.slug, env] as const)));
    const owned = new Map([...groups].map(([env, bots]) => [env, bots.map((bot) => bot.mainThreadId)]));
    for (const room of allRooms) {
      for (const member of room.members) {
        if (!member.threadId) continue;
        // A legacy room can outlive its Bot record. Its old thread is on the local T3.
        const env = hosts.get(member.slug) ?? "local";
        const threads = owned.get(env);
        if (threads) threads.push(member.threadId);
        else if (!remoteOnly) owned.set(env, [member.threadId]);
      }
    }
    const results = await Promise.all([...owned].map(async ([environmentId, threadIds]) => {
      const bots = groups.get(environmentId) ?? [];
      try { return await work(environmentId, bots, threadIds); }
      catch (error) {
        console.error(`[settle] ${environmentId}: ${(error as Error).message}`);
        return [];
      }
    }));
    return results.flat();
  }
  async function keepBotThreadsActive() {
    const switched = await forBotThreads(async (env, bots, threadIds) => {
      const projects = new Set(bots.filter((bot) => !bot.adopted && bot.projectId).map((bot) => bot.projectId));
      const tasks = await usageRoutines(env).catch(() => []);
      const owned = [...threadIds, ...tasks.filter((task) => task.projectId && projects.has(task.projectId)).map((task) => task.threadId)];
      return keepThreadsActive(owned, { threads: () => shellThreads(true, env), dispatch: (command) => pool.dispatch(env, command) });
    });
    if (switched.length) console.log(`[auto-settle] kept ${switched.length} Bot thread${switched.length === 1 ? "" : "s"} active`);
  }

  async function settleBotThreads() {
    if (!await settleEnabled()) return;
    const settled = await forBotThreads((env, bots, threadIds) => settleQuietThreads({
      threadIds,
      projectIds: bots.filter((bot) => !bot.adopted).map((bot) => bot.projectId),
      rootIds: bots.map((bot) => bot.mainThreadId),
    }, { threads: () => shellThreads(false, env), dispatch: (command) => pool.dispatch(env, command) }));
    if (settled.length) console.log(`[settle] settled ${settled.length} Bot thread${settled.length === 1 ? "" : "s"} in T3`);
  }

  /** The Bots whose main threads have tasks still running on a machine. Throws after the rest if any couldn't be read, so they're tried again. */
  async function botWorkOn(environmentId: string): Promise<BotWork[]> {
    const bots = (await listBots()).filter((bot): bot is Bot & { mainThreadId: string } => Boolean(bot.mainThreadId));
    if (!bots.length) return [];
    const settled = await Promise.allSettled(bots.map(async (bot) => {
      const projection = await pool.observeThreadProjection<Parameters<typeof remoteThreads>[0]>(activeEnvironmentOf(bot), bot.mainThreadId);
      return { bot, threads: remoteThreads(projection, environmentId) };
    }));
    const out: BotWork[] = [];
    const unread: string[] = [];
    settled.forEach((result, i) => {
      if (result.status === "fulfilled") {
        if (result.value.threads.length) out.push({ slug: result.value.bot.slug, mainThreadId: result.value.bot.mainThreadId, threads: result.value.threads });
      } else {
        unread.push(bots[i].slug);
      }
    });
    if (unread.length) throw Object.assign(new Error(`couldn't read ${unread.join(", ")}`), { partial: out });
    return out;
  }

  return { botsByEnvironment, shellThreads, usageRoutines, environmentForRoomPayload, previewProjection, botWorkOn, keepBotThreadsActive, settleBotThreads };
}
