// Keeps T3 in step with the Bot folders, without a browser open:
// - a Bot folder with no projectId (for example a helper Bot another Bot just made)
//   gets a T3 project and a main thread, and its brief is delivered as its first message;
// - the T3 project title and favicon follow the profile in bot.json, except for a Bot made from an
//   existing project, whose project stays as the user named it.
import { randomUUID } from "node:crypto";
import { isT3Timeout, T3Client } from "./t3rpc.mts";
import { createThrottledLog, isTransientT3Error, t3CauseHas, THREAD_GONE_AFTER_MS } from "./t3-transient.mts";
import { syncBotProject } from "./bot-avatar.mts";
import { hasProviderReport, parseModelSelection, resolveTargetModel, targetModelError, type ModelSelection } from "./target-model.mts";
import type { T3ProviderSummary } from "./t3-setup.mts";
import type { Bot, BotExpectedPlacement, BotPatch, BotSaveOptions } from "./main-bot.mts";

/** A project as T3's /api/projects lists it; only the fields used here. */
type T3Project = { id: string; workspaceRoot?: string; defaultModelSelection?: unknown; [key: string]: unknown };
/** The global settings the provisioner reads. */
type ProvisionerSettings = { defaultModel?: unknown; autoReview?: boolean };

/** Read T3's provider report once per tick; an old T3 that omits providers leaves the list unreported. */
async function readLocalProviders(c: T3Client): Promise<readonly T3ProviderSummary[] | undefined> {
  try {
    const cfg = await c.call("server.getConfig", {}) as { providers?: T3ProviderSummary[] } | null;
    return hasProviderReport(cfg) ? cfg?.providers : undefined;
  } catch (error) {
    if (isT3Timeout(error)) throw error;
    return undefined;
  }
}

const MODEL_ERROR_CODES = new Set(["MODEL_SELECTION_REQUIRED", "MODEL_UNAVAILABLE_ON_TARGET", "NO_READY_MODEL_ON_TARGET", "INVALID_MODEL_SELECTION"]);
function modelErrorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && MODEL_ERROR_CODES.has(code) ? code : null;
}

/** Validate the Bot's explicit model, or pick from the project default, settings default and ready local providers. */
function resolveBotModel({
  bot,
  projectDefault,
  settingsDefault,
  providers,
  localId,
}: {
  bot: Bot;
  projectDefault?: unknown;
  settingsDefault?: unknown;
  providers?: readonly T3ProviderSummary[];
  localId?: string | null;
}): ModelSelection {
  const explicit = parseModelSelection(bot.model);
  if (explicit) {
    return resolveTargetModel({
      requested: explicit,
      providers,
      allowReadyFallback: false,
      targetEnvironmentId: localId ?? undefined,
      targetLabel: "this machine",
    });
  }
  return resolveTargetModel({
    existingProjectDefault: projectDefault,
    fallbackModel: settingsDefault,
    providers,
    allowReadyFallback: true,
    targetEnvironmentId: localId ?? undefined,
    targetLabel: "this machine",
  });
}

export type SeedDeps = {
  writeInstructions?: (bot: Bot, text: string) => Promise<unknown>;
  saveBot: (slug: string, patch: BotPatch, options?: BotSaveOptions) => Promise<unknown>;
  log?: (message: string) => void;
  error?: (message: string) => void;
};

function expectedPlacementOf(bot: Bot, projectId?: string | null): BotExpectedPlacement {
  return {
    environmentId: typeof bot.activeEnvironmentId === "string" && bot.activeEnvironmentId ? bot.activeEnvironmentId : "local",
    epoch: typeof bot.placementEpoch === "number" ? bot.placementEpoch : 0,
    ...(projectId !== undefined ? { projectId } : {}),
  };
}

/**
 * A main-thread launch reserved in bot.json before it is sent, so a retry reuses its IDs.
 * goneSince: when T3 first said, after a failed launch, that the thread was not there.
 */
type MainOperation = { projectId: string; threadId: string; commandId: string; goneSince?: number };
/** A first-brief dispatch reserved in bot.json before it is sent, so a retry reuses its ID. */
type BriefOperation = { threadId: string; text: string; commandId: string };

const isString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const mainOperation = (value: unknown): MainOperation | null => {
  const op = value as Partial<MainOperation> | null;
  return op && typeof op === "object" && isString(op.projectId) && isString(op.threadId) && isString(op.commandId) ? op as MainOperation : null;
};
const briefOperation = (value: unknown): BriefOperation | null => {
  const op = value as Partial<BriefOperation> | null;
  return op && typeof op === "object" && isString(op.threadId) && isString(op.text) && isString(op.commandId) ? op as BriefOperation : null;
};
// T3 keeps a refusal against its command ID and replays it for every retry. Only that replay, or an ID reused on another
// thread, proves the saved ID can never work; any other T3 error can follow a commit, so the ID is kept (T3 replays the result).
// Both checks read the error class names (`name` or `_tag`) T3 keeps in the wire cause, never its message text.
const refused = (error: unknown) => t3CauseHas(error, ["OrchestratorCommandPreviouslyRejectedError", "OrchestratorCommandIdConflictError"]);
// T3 answers this for a thread that was never created and for one that was deleted (it hides deleted threads).
const threadNotFound = (error: unknown) => t3CauseHas(error, ["ProjectionStoreThreadNotFoundError"]);

/**
 * How long T3 must keep saying a reserved thread is not there before its launch is given up. A launch
 * still running in T3 (say, after a dropped socket) shows its thread within seconds; a deleted one never does.
 */
export const MAIN_GONE_AFTER_MS = THREAD_GONE_AFTER_MS;

/**
 * How long the provisioner waits for any one T3 call. Generous, so a slow but healthy launch is not cut off;
 * bounded, so one call T3 never answers cannot stall every later tick and the Bot creation that awaits one.
 * See https://github.com/swk-tools/threebot/issues/164.
 */
export const T3_CALL_TIMEOUT_MS = 30_000;

/** The first message a Bot's brief becomes, or null when it has none. */
function briefText(bot: Bot): string | null {
  const brief = isString(bot.pendingBrief) ? bot.pendingBrief : isString(bot.brief) ? bot.brief : null;
  if (!brief) return null;
  return (bot.createdBy ? `From ${bot.createdBy}: ` : "") + brief;
}

/** The reserved dispatch for this text on this thread, or a new one: a command ID only means "done" for the thread it ran on. */
function briefFor(bot: Bot, threadId: string, text: string): BriefOperation {
  const pending = briefOperation(bot.provisioningBrief);
  return pending?.text === text && pending.threadId === threadId ? pending : { threadId, text, commandId: randomUUID() };
}

/** A Bot with a main thread still owes its brief while one is pending, or while a reserved dispatch is unconfirmed. */
export const owesBrief = (bot: Bot) => isString(bot.pendingBrief) || (isString(bot.brief) && briefOperation(bot.provisioningBrief) !== null);

/**
 * After a launch fails with an error that can follow a commit, decides whether its saved IDs can still work.
 * A thread T3 can read keeps them (T3 replays the launch). A thread T3 keeps reporting as not there, a minute
 * apart, was deleted or never launched; nothing will ever replay those IDs, so the next tick reserves new ones.
 * See https://github.com/swk-tools/threebot/issues/162.
 */
async function checkMainThread(c: T3Client, bot: Bot, operation: MainOperation, saveBot: SeedDeps["saveBot"], clock: () => number) {
  try {
    await c.call("orchestration.getThreadProjection", { threadId: operation.threadId });
  } catch (error) {
    // T3 stopped answering: let the tick end and reconnect rather than move on to the next Bot.
    if (isT3Timeout(error)) throw error;
    if (!threadNotFound(error)) return;
    const now = clock();
    if (!Number.isFinite(operation.goneSince)) {
      await saveBot(bot.slug, { provisioningMain: { ...operation, goneSince: now } }, { expectedPlacement: expectedPlacementOf(bot, bot.projectId) });
    } else if (now - operation.goneSince! >= MAIN_GONE_AFTER_MS) {
      await saveBot(bot.slug, { provisioningMain: null }, { expectedPlacement: expectedPlacementOf(bot, bot.projectId) });
      console.error(`[provisioner] ${bot.slug}: its main thread ${operation.threadId} is gone from T3 (deleted, or never launched); launching a new one`);
    }
    return;
  }
  if (operation.goneSince !== undefined) {
    const { goneSince: _, ...live } = operation;
    await saveBot(bot.slug, { provisioningMain: live }, { expectedPlacement: expectedPlacementOf(bot, bot.projectId) });
  }
}

export type SyncAdoptedThread = (bot: Bot, worktreePath: string | null | undefined) => Promise<unknown>;

function extractWorktreePath(value: unknown): string | null | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as { worktreePath?: unknown; thread?: { worktreePath?: unknown } | null };
  const candidate = record.thread && typeof record.thread === "object" && record.thread.worktreePath !== undefined
    ? record.thread.worktreePath
    : record.worktreePath;
  if (typeof candidate === "string") return candidate.trim() || null;
  if (candidate === null) return null;
  return undefined;
}

async function resolveThreadWorktree(c: T3Client, threadId: string, launchResult?: unknown): Promise<string | null | undefined> {
  const fromLaunch = extractWorktreePath(launchResult);
  if (fromLaunch !== undefined) return fromLaunch;
  try {
    const projection = await c.call("orchestration.getThreadProjection", { threadId });
    const extracted = extractWorktreePath(projection);
    if (extracted !== undefined) return extracted;
    // A valid thread projection that omits `worktreePath` means the thread runs in the project root.
    if (projection && typeof projection === "object" && (projection as { thread?: unknown }).thread && typeof (projection as { thread?: unknown }).thread === "object") {
      return null;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export async function launchMain(
  c: T3Client,
  bot: Bot,
  settings: ProvisionerSettings,
  model: unknown,
  saveBot: SeedDeps["saveBot"],
  clock: () => number = Date.now,
  syncAdoptedThread?: SyncAdoptedThread,
) {
  const modelSelection = model;
  if (!modelSelection) {
    throw targetModelError({
      code: "NO_READY_MODEL_ON_TARGET",
      message: "No model is available for this Bot on this machine. Pick a model or sign in to a provider in T3 Code.",
      targetLabel: "this machine",
    });
  }
  const reserved = mainOperation(bot.provisioningMain);
  const pending = reserved?.projectId === bot.projectId ? reserved : null;
  const operation = pending ?? { projectId: bot.projectId!, threadId: randomUUID(), commandId: randomUUID() };
  const expected = expectedPlacementOf(bot, bot.projectId);
  if (!pending) await saveBot(bot.slug, { provisioningMain: operation }, { expectedPlacement: expected });
  const { threadId, commandId } = operation;
  let launchResult: unknown;
  try {
    launchResult = await c.call("orchestration.launchThread", {
      commandId,
      threadId,
      projectId: bot.projectId,
      title: bot.name,
      modelSelection,
      runtimeMode: settings.autoReview === false ? "full-access" : "auto",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
    });
  } catch (error) {
    // Nothing was launched under these IDs; the next tick reserves new ones.
    if (refused(error)) await saveBot(bot.slug, { provisioningMain: null }, { expectedPlacement: expected });
    // A timeout keeps the IDs, so the next tick replays the launch T3 may have run; asking about the thread
    // on a socket that just stopped answering would only wait out another timeout.
    else if (!isT3Timeout(error)) await checkMainThread(c, bot, operation, saveBot, clock).catch((checkError) => { if (isT3Timeout(checkError)) throw checkError; });
    throw error;
  }
  // Reserve the brief in the same write that records the thread, so it is never left unowed.
  const text = briefText(bot);
  const brief = text ? briefFor(bot, threadId, text) : null;
  const launchedBot: Bot = { ...bot, mainThreadId: threadId, ...(brief ? { provisioningBrief: brief } : {}) };
  if (bot.adopted && syncAdoptedThread) {
    const worktreePath = await resolveThreadWorktree(c, threadId, launchResult);
    if (worktreePath === undefined) {
      // Keep provisioningMain reserved (do not publish mainThreadId yet) so the next tick replays
      // the idempotent launch and mirrors instructions before any user or brief turn can start.
      throw new Error(`Could not resolve thread workspace directory for ${bot.slug} before publishing main thread.`);
    }
    await syncAdoptedThread(launchedBot, worktreePath);
  }
  await saveBot(bot.slug, { mainThreadId: threadId, provisioningMain: null, model: null, ...(brief ? { provisioningBrief: brief } : {}) }, { expectedPlacement: expected });
  console.log(`[provisioner] started main thread for ${bot.slug}`);
  if (brief) await deliverBrief(c, launchedBot, saveBot);
}

export async function deliverBrief(
  c: T3Client,
  bot: Bot,
  saveBot: SeedDeps["saveBot"],
  syncAdoptedThread?: SyncAdoptedThread,
) {
  const text = briefText(bot);
  if (!text || !isString(bot.mainThreadId)) return;
  const expected = expectedPlacementOf(bot, bot.projectId);
  const operation = briefFor(bot, bot.mainThreadId, text);
  if (operation !== bot.provisioningBrief) await saveBot(bot.slug, { provisioningBrief: operation }, { expectedPlacement: expected });
  if (bot.adopted && syncAdoptedThread) {
    const worktreePath = await resolveThreadWorktree(c, bot.mainThreadId);
    if (worktreePath === undefined) {
      throw new Error(`Could not resolve thread workspace directory for ${bot.slug} before brief delivery.`);
    }
    await syncAdoptedThread(bot, worktreePath);
  }
  try {
    await c.dispatch({
      commandId: operation.commandId,
      type: "message.dispatch",
      threadId: bot.mainThreadId,
      messageId: operation.commandId,
      text,
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      dispatchMode: { type: "queue_after_active" },
    });
  } catch (error) {
    // Still owed: the next tick sends it under a new ID.
    if (refused(error)) await saveBot(bot.slug, { provisioningBrief: { ...operation, commandId: randomUUID() } }, { expectedPlacement: expected });
    throw error;
  }
  await saveBot(bot.slug, { brief: null, pendingBrief: null, provisioningBrief: null }, { expectedPlacement: expected });
}

/**
 * Writes the standing instructions a helper Bot brought in its bot.json, before T3 starts it.
 * A permanent 400 drops the field and lets the Bot start without them. Anything else is
 * "retry": the caller holds the Bot back this tick, so its first session never misses them.
 */
export async function seedInstructions(bot: Bot, { writeInstructions, saveBot, log = console.log, error = console.error }: SeedDeps): Promise<"none" | "written" | "dropped" | "retry"> {
  const text = typeof bot.instructions === "string" ? bot.instructions : "";
  if (!text.trim() || !writeInstructions) return "none";
  try {
    await writeInstructions(bot, text);
  } catch (cause) {
    error(`[provisioner] ${bot.slug}: could not write its instructions: ${(cause as Error).message ?? cause}`);
    if ((cause as { status?: number }).status === 400) {
      await saveBot(bot.slug, { instructions: null }, { expectedPlacement: expectedPlacementOf(bot) }).catch((clearError) => error(`[provisioner] ${bot.slug}: could not drop its invalid instruction seed: ${(clearError as Error).message ?? clearError}`));
      error(`[provisioner] ${bot.slug}: dropped an invalid instruction seed`);
      return "dropped";
    }
    return "retry";
  }
  await saveBot(bot.slug, { instructions: null }, { expectedPlacement: expectedPlacementOf(bot) }).catch((cause) => error(`[provisioner] ${bot.slug}: could not clear its instruction seed: ${(cause as Error).message ?? cause}`));
  log(`[provisioner] wrote instructions for ${bot.slug}`);
  return "written";
}

export function startProvisioner({ t3Url, token, listBots, saveBot, getSettings, writeInstructions, syncAdoptedThread, beforeRequest, localEnvironmentId, intervalMs = 5000, callTimeoutMs = T3_CALL_TIMEOUT_MS, maxBackoffMs = 30_000, log = (line: string) => console.error(line), now = () => Date.now(), createClient }: {
  t3Url: string; token: string; beforeRequest?: () => Promise<unknown>; listBots: () => Promise<Bot[]>; saveBot: (slug: string, patch: BotPatch, options?: BotSaveOptions) => Promise<unknown>;
  getSettings: () => Promise<ProvisionerSettings>; intervalMs?: number; callTimeoutMs?: number;
  /** While T3 is unreachable, ticks are skipped for up to this long (doubling from `intervalMs`). */
  maxBackoffMs?: number;
  /** Where unreachable-T3 errors go, at most once a minute (default console.error). */
  log?: (line: string) => void;
  now?: () => number;
  /** For tests: the T3 client to use instead of a real one. */
  createClient?: () => T3Client;
  /** Writes a Bot's standing instructions into its AGENTS.md; absent in tests that don't need files. */
  writeInstructions?: (bot: Bot, text: string) => Promise<unknown>;
  /** Mirrors an adopted Bot's managed instructions into its newly launched thread's child dir or worktree before turn 1. */
  syncAdoptedThread?: SyncAdoptedThread;
  /** Local T3's environmentId so Bots active on another machine are never clobbered by this host's provisioner. */
  localEnvironmentId?: () => Promise<string | null | undefined>;
}) {
  let client: T3Client | null = null;
  let inFlight: Promise<void> | null = null;
  /** T3 restarts: the first unreachable tick is logged, repeats at most once a minute, and ticks back off. */
  const quiet = createThrottledLog(log, { now });
  let unreachable = 0;
  let resumeAt = 0;

  async function connect() {
    if (client) return client;
    const c = createClient ? createClient() : new T3Client({ baseUrl: t3Url, token, clientLabel: "bot-gateway", beforeRequest, timeoutMs: callTimeoutMs });
    try {
      await c.connect();
    } catch (error) {
      // A half-opened socket must not linger until its own timeout.
      try { c.close(); } catch {}
      throw error;
    }
    c.ws.addEventListener("close", () => {
      if (client === c) client = null;
    });
    client = c;
    return c;
  }

  async function tick() {
    try {
      const bots = await listBots();
      const c = await connect();
      const { projects } = await c.http("/api/projects");
      // T3 answers: whatever happens later in this tick, it is reachable again.
      if (unreachable) quiet.recover("t3", `[provisioner] T3 reachable again after ${unreachable} failed tick${unreachable === 1 ? "" : "s"}`);
      unreachable = 0;
      resumeAt = 0;
      const byId = new Map<string, T3Project>(projects.map((p: T3Project) => [p.id, p]));
      const settings = await getSettings();
      const localId = localEnvironmentId ? await localEnvironmentId().catch(() => null) : null;
      let localProviders: readonly T3ProviderSummary[] | undefined;
      let providersLoaded = false;
      const localProvidersFor = async () => {
        if (!providersLoaded) {
          providersLoaded = true;
          localProviders = await readLocalProviders(c);
        }
        return localProviders;
      };
      for (const bot of bots) {
        // A Bot whose active machine is another host (synced from a peer or moved via ThreadHandoff)
        // is owned by that host's T3: never recreate or overwrite its project/thread here.
        const activeEnv = bot.activeEnvironmentId ?? bot.environmentId;
        if (activeEnv && activeEnv !== "local" && activeEnv !== localId) continue;
        // One bad Bot (a malformed seed, an unavailable project) must not starve the rest of the roster.
        try {
          // Seed the standing role before either path can launch a session.
          if (typeof bot.instructions === "string" && bot.instructions.trim() && await seedInstructions(bot, { writeInstructions, saveBot }) === "retry") continue;
          if (!bot.projectId || !byId.has(bot.projectId)) {
            await provision(c, bot, settings, byId, localProvidersFor, localId);
          } else {
            const p = byId.get(bot.projectId)!;
            // A project the Bot was made from keeps its own title and icon.
            if (!bot.adopted) await syncBotProject(c, bot, p);
            if (!bot.mainThreadId) {
              const chosenModel = resolveBotModel({
                bot,
                projectDefault: p.defaultModelSelection,
                settingsDefault: settings.defaultModel,
                providers: await localProvidersFor(),
                localId,
              });
              await launchMain(c, bot, settings, chosenModel, saveBot, now, syncAdoptedThread);
            } else if (owesBrief(bot)) await deliverBrief(c, bot, saveBot, syncAdoptedThread);
          }
        } catch (error) {
          // A T3 that stopped answering (or went away mid-tick, a restart) would make every later Bot wait out its
          // own timeout or fail the same way: end the tick and reconnect.
          if (isT3Timeout(error) || isTransientT3Error(error)) throw error;
          const code = modelErrorCode(error);
          if (code) quiet.warn(`${bot.slug}:${code}`, `[provisioner] ${bot.slug}: ${(error as Error).message ?? error}`);
          else console.error(`[provisioner] ${bot.slug}:`, (error as Error).message ?? error);
        }
      }
    } catch (err) {
      if (isTransientT3Error(err)) {
        unreachable += 1;
        resumeAt = now() + Math.min(maxBackoffMs, intervalMs * 2 ** (unreachable - 1));
        quiet.warn("t3", `[provisioner] T3 unreachable: ${(err as Error).message ?? err}`);
      } else {
        console.error("[provisioner]", (err as Error).message ?? err);
      }
      try { client?.close(); } catch {}
      client = null;
    }
  }

  async function provision(
    c: T3Client,
    bot: Bot,
    settings: ProvisionerSettings,
    byId: Map<string, T3Project>,
    localProvidersFor: () => Promise<readonly T3ProviderSummary[] | undefined>,
    localId: string | null | undefined,
  ) {
    const existing = [...byId.values()].find((p) => p.workspaceRoot === bot.workspaceRoot);
    let model: ModelSelection | undefined;
    const resolveModel = async () => {
      if (!model) {
        model = resolveBotModel({
          bot,
          projectDefault: existing?.defaultModelSelection,
          settingsDefault: settings.defaultModel,
          providers: await localProvidersFor(),
          localId,
        });
      }
      return model;
    };
    let projectId = existing?.id;
    if (!projectId) {
      const chosen = await resolveModel();
      projectId = randomUUID();
      await c.call("projects.mutate", {
        type: "project.create",
        commandId: randomUUID(),
        projectId,
        title: bot.name,
        workspaceRoot: bot.workspaceRoot,
        createWorkspaceRootIfMissing: true,
        defaultModelSelection: chosen,
      });
      console.log(`[provisioner] created project for ${bot.slug}`);
    }
    await saveBot(bot.slug, { projectId }, { expectedPlacement: expectedPlacementOf(bot) });
    if (!bot.adopted) await syncBotProject(c, bot, { ...existing, id: projectId });
    if (!bot.mainThreadId || (bot.projectId && !byId.has(bot.projectId))) {
      await launchMain(c, { ...bot, projectId }, settings, await resolveModel(), saveBot, now, syncAdoptedThread);
    } else if (owesBrief(bot)) {
      await deliverBrief(c, { ...bot, projectId }, saveBot, syncAdoptedThread);
    }
  }

  function runTick(force = false) {
    if (inFlight) return inFlight;
    if (!force && now() < resumeAt) return Promise.resolve();
    const p = tick().finally(() => {
      if (inFlight === p) inFlight = null;
    });
    inFlight = p;
    return p;
  }
  const runNow = async () => {
    if (inFlight) await inFlight;
    await runTick(true);
  };
  const timer = setInterval(() => { void runTick(); }, intervalMs);
  void runTick();
  /** One timer tick, as the interval runs it: skipped while backing off from an unreachable T3. */
  const poll = () => runTick();
  return { stop: () => { clearInterval(timer); client?.close(); client = null; }, runNow, poll };
}
