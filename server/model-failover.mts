// Model failover for Bots and routines.
//
// T3 Code applies Settings → Models → Backup model only when it creates a new thread with no model of
// its own. A Bot lives in one long thread and every Threebot dispatch names its model, so that check
// never ran for a Bot, and nothing at all ran a routine's fallback chain. This watcher does both.
//
// It follows T3's shell stream (shared with push and routine history). When a Bot's main conversation
// or a routine run goes from working to failed, it reads that one thread and, only if the failure is
// about capacity (out of usage, rate limited, overloaded, provider down; see
// shared/model-failover.mts), moves the turn to the next model:
//
// - A run that hit its usage limit is resumed with T3's own continuation (`manualContinuationOfRunId`)
//   on the backup model. T3 hands the conversation over to the new provider and carries on where the
//   run stopped, so tools it already ran are not repeated.
// - Any other capacity failure is retried by sending the same message again on the backup, but only
//   when the failed run did nothing outside the conversation (no command, file change, tool or MCP
//   call). A run that did is left failed and the record says why, so nothing runs twice.
//
// The backup is Settings → Models → Backup model for a Bot's chat, and the routine's chain (or that same
// backup when the chain is empty) for a routine run. Each failed turn ("origin") moves at most once on
// the backup and at most once per chain entry, never to the model that failed, a model it already
// tried, or an account whose usage is used up, and never more than MAX_FAILOVER_HOPS times. Every
// decision is recorded (`.botapp/model-failover.json`) and announced on the gateway's event stream so
// the chat can say which model took over and why. Sending a message with a model makes T3 switch the
// conversation to it, so the Bot keeps the backup until the user switches back.
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  chooseFailover, classifyRunFailure, exhaustedInstances, GLOBAL_BACKUP_HOPS, MAX_FAILOVER_HOPS, modelKey, readFailoverModel, runHadSideEffects,
  type FailoverEvent, type FailoverModel, type FailoverReason, type RunFailure,
} from "../shared/model-failover.mts";
import { parseProviderUsageLimits } from "../shared/usage.mts";
import { isTimeoutError } from "../shared/t3-features.mts";
import type { RoutineModelRef } from "../shared/routine-advanced.mts";
import { isProjectEnrichmentSnapshot, type SharedT3Streams, type StreamHandleLike } from "./t3-observations.mts";
import { scheduledTaskIdFromMessageId } from "./thread-meta.mts";
import { createTaskDeletionTracker } from "./routine-fallbacks.mts";
import { createThrottledLog, isInterruptOnly, isTransientT3Error, neverSentToT3 } from "./t3-transient.mts";
import { singleFlight } from "./single-flight.mts";

type Bot = { slug: string; projectId?: string | null; mainThreadId?: string | null };
type ShellThread = {
  id: string;
  projectId?: string | null;
  status?: string | null;
  activityRunStatus?: string | null;
  archivedAt?: string | null;
  latestRunId?: string | null;
  latestRunCompletedAt?: string | null;
  lastErrorClass?: string | null;
  lastError?: string | null;
  modelSelection?: unknown;
  lineage?: { parentThreadId?: string | null; relationshipToParent?: string | null; sideChat?: boolean; workflowStep?: boolean } | null;
};
type ShellEvent = { kind?: string; snapshot?: { threads?: ShellThread[] | null } | null; thread?: ShellThread; threadId?: string; location?: string; resolvedRepositoryIdentityRoots?: unknown };
type ProjectionRun = { id: string; status?: string | null; ordinal?: number; userMessageId?: string | null; modelSelection?: unknown; manualContinuationOfRunId?: string | null; requestedAt?: string | null };
type ProjectionItem = { runId?: string | null; type?: string | null; status?: string | null; failure?: unknown; text?: unknown; messageId?: string | null; attachments?: unknown };
type ProjectionMessage = { id?: string; text?: unknown; attachments?: unknown; scheduledTaskId?: string | null };
type Projection = {
  thread?: { modelSelection?: unknown; archivedAt?: string | null } | null;
  runs?: ProjectionRun[] | null;
  turnItems?: ProjectionItem[] | null;
  messages?: ProjectionMessage[] | null;
  runtimeRequests?: { status?: string | null }[] | null;
};
type Task = { id: string; projectId?: string | null; threadId?: string | null; fallbackModels?: unknown };
export type FailoverRpc = { call: (tag: string, payload: Record<string, unknown>, timeoutMs?: number) => Promise<unknown> };

type Origin = { tried: string[]; hops: number; at: string; taskId: string | null };
type State = {
  version: 1;
  /** Per failed turn: the models it has tried and how many times it moved. Key: `<thread>:<first failed run>`. */
  origins: Record<string, Origin>;
  /** Messages this watcher sent, to the origin they continue. */
  messages: Record<string, string>;
  /** Failed runs already decided, so a replayed snapshot never retries one twice. */
  handled: string[];
  events: (FailoverEvent & { retryMessageId?: string | null })[];
};

const ACTIVE = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const MAX_EVENTS = 300;
const MAX_HANDLED = 1_000;
const ORIGIN_TTL_MS = 7 * 24 * 60 * 60_000;
const EVENT_TTL_MS = 30 * 24 * 60 * 60_000;
/** A run that failed this recently when the watcher (re)connects is still worth moving. */
const CATCH_UP_MS = 2 * 60_000;
/** A failed run that couldn't be handled because T3 was briefly away is tried again after these delays. */
const HANDLE_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000];
const CONFIG_TTL_MS = 15_000;
const CONTINUE_TEXT = "Continue where you left off.";

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
/**
 * T3 answered the command with a failure (server/t3rpc.mts keeps its Exit cause on the error). A timeout or a
 * dropped socket is not a refusal: T3 may have taken the command, so it must not be sent again.
 */
// An Exit that is only an interruption (T3 shutting down) is not a refusal: the command may have run.
export const refused = (error: unknown) => isRecord(error) && !isTimeoutError(error) && error.cause != null && typeof error.cause === "object" && !isInterruptOnly(error.cause);

/** The decisions on disk. Reads wait for the previous write; an unreadable file starts over rather than block failover. */
export function createFailoverStore({ file, log = (line: string) => console.error(line), now = () => new Date() }: { file: string; log?: (line: string) => void; now?: () => Date }) {
  let state: State | null = null;
  let writes: Promise<void> = Promise.resolve();

  const load = singleFlight(readState);
  async function readState(): Promise<State> {
    if (state) return state;
    try {
      const parsed = JSON.parse(await fs.readFile(file, "utf8")) as Partial<State>;
      if (parsed?.version !== 1) throw new Error("unknown version");
      state = {
        version: 1,
        origins: isRecord(parsed.origins) ? parsed.origins as Record<string, Origin> : {},
        messages: isRecord(parsed.messages) ? parsed.messages as Record<string, string> : {},
        handled: Array.isArray(parsed.handled) ? parsed.handled.filter((id): id is string => typeof id === "string") : [],
        events: Array.isArray(parsed.events) ? parsed.events.filter((event) => isRecord(event) && typeof event.id === "string" && typeof event.threadId === "string") : [],
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") log(`model failover: starting a new record (${(error as Error).message})`);
      state = { version: 1, origins: {}, messages: {}, handled: [], events: [] };
    }
    return state;
  }

  function prune(current: State) {
    const at = now().getTime();
    for (const [key, origin] of Object.entries(current.origins)) if (!(at - Date.parse(origin.at) < ORIGIN_TTL_MS)) delete current.origins[key];
    const live = new Set(Object.keys(current.origins));
    for (const [message, origin] of Object.entries(current.messages)) if (!live.has(origin)) delete current.messages[message];
    current.handled = current.handled.slice(-MAX_HANDLED);
    current.events = current.events.filter((event) => at - Date.parse(event.at) < EVENT_TTL_MS).slice(-MAX_EVENTS);
  }

  function save(): Promise<void> {
    const current = state!;
    prune(current);
    const snapshot = `${JSON.stringify(current)}\n`;
    writes = writes.catch(() => {}).then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(`${file}.tmp`, snapshot, { mode: 0o600 });
      await fs.rename(`${file}.tmp`, file);
    }).catch((error) => log(`model failover: couldn't save (${(error as Error).message})`));
    return writes;
  }

  return { load, save };
}

export type FailoverStore = ReturnType<typeof createFailoverStore>;

/** What a failed run's error item says, else the thread's last error. */
function failureOf(projection: Projection, run: ProjectionRun, thread: ShellThread): RunFailure | null {
  const items = (projection.turnItems ?? []).filter((item) => item.runId === run.id && item.type === "error" && item.status !== "completed");
  for (const item of items.reverse()) {
    if (isRecord(item.failure)) {
      const failure = item.failure;
      return {
        class: typeof failure.class === "string" ? failure.class : null,
        message: typeof failure.message === "string" ? failure.message : null,
        code: typeof failure.code === "string" ? failure.code : null,
        retryable: typeof failure.retryable === "boolean" ? failure.retryable : null,
      };
    }
  }
  if (thread.lastErrorClass || thread.lastError) return { class: thread.lastErrorClass ?? null, message: thread.lastError ?? null };
  return null;
}

/** The routine a run belongs to: T3's `scheduledTaskId` on its message, else the message id's shape. */
function routineOf(projection: Projection, run: ProjectionRun): string | null {
  const message = (projection.messages ?? []).find((entry) => entry?.id === run.userMessageId);
  if (message) return typeof message.scheduledTaskId === "string" && message.scheduledTaskId ? message.scheduledTaskId : null;
  return scheduledTaskIdFromMessageId(run.userMessageId);
}

/** The text and files of the message that started a run, for a retry that sends it again. */
function messageOf(projection: Projection, run: ProjectionRun): { text: string; attachments: unknown[] } | null {
  const message = (projection.messages ?? []).find((entry) => entry?.id === run.userMessageId);
  const item = (projection.turnItems ?? []).find((entry) => entry.type === "user_message" && entry.messageId === run.userMessageId);
  const text = typeof message?.text === "string" ? message.text : typeof item?.text === "string" ? item.text : null;
  if (text === null || !text.trim()) return null;
  const raw = Array.isArray(message?.attachments) ? message.attachments : Array.isArray(item?.attachments) ? item.attachments : [];
  const attachments = raw.flatMap((entry) => isRecord(entry) && typeof entry.id === "string"
    ? [{ type: entry.type, id: entry.id, name: entry.name, mimeType: entry.mimeType, sizeBytes: entry.sizeBytes }]
    : []);
  return { text, attachments };
}

const latestRun = (runs: ProjectionRun[]) => [...runs].sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0) || String(a.requestedAt ?? "").localeCompare(String(b.requestedAt ?? ""))).at(-1);

/**
 * Watches T3 and moves failed Bot turns and routine runs to their backup model. Idle until a run fails;
 * a thread no Bot owns, a side chat, a subagent and a user's own stop are never touched.
 */
export function createModelFailover({
  streams,
  rpc,
  bots,
  routineChain,
  store,
  maskText = (text) => text,
  onEvent,
  onTasksDeleted,
  log = (line: string) => console.log(line),
  now = () => new Date(),
  retryMs = 5_000,
  maxRetryMs = 60_000,
  handleRetryDelaysMs = HANDLE_RETRY_DELAYS_MS,
}: {
  streams: Pick<SharedT3Streams, "subscribeShell" | "subscribeTasks">;
  rpc: () => Promise<FailoverRpc>;
  bots: () => Promise<Bot[]>;
  /** The gateway's stored chain for a routine (used when T3 doesn't keep one on the task). */
  routineChain: (taskId: string) => Promise<RoutineModelRef[]>;
  store: FailoverStore;
  maskText?: (text: string) => string;
  onEvent?: (event: FailoverEvent) => void;
  /** T3 just stopped listing these tasks: their chains can go. */
  onTasksDeleted?: (taskIds: string[]) => void;
  log?: (line: string) => void;
  now?: () => Date;
  /** Stream reconnects: every `retryMs` at first, slowing to `maxRetryMs` while T3 stays away. */
  retryMs?: number;
  maxRetryMs?: number;
  /** Delays before a failed run interrupted by a T3 restart is handled again; then it is given up. */
  handleRetryDelaysMs?: number[];
}) {
  const previous = new Map<string, ShellThread>();
  const quiet = createThrottledLog(log, { now: () => now().getTime() });
  const retryTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; attempt: number }>();
  let failures = 0;
  const queues = new Map<string, Promise<void>>();
  let tasks: Task[] = [];
  let config: { at: number; backup: FailoverModel | null; exhausted: Set<string> } | null = null;
  let stopped = false;
  let shell: StreamHandleLike | null = null;
  let taskStream: StreamHandleLike | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wake: (() => void) | null = null;
  let started: Promise<void> | null = null;
  const deletions = createTaskDeletionTracker();

  const childThread = (thread: ShellThread) => thread.lineage?.sideChat === true || !!thread.lineage?.parentThreadId || thread.lineage?.relationshipToParent === "subagent" || thread.lineage?.workflowStep === true;
  const statusOf = (thread: ShellThread) => thread.activityRunStatus ?? thread.status ?? "";

  function inOrder(threadId: string, work: () => Promise<void>): Promise<void> {
    const run = (queues.get(threadId) ?? Promise.resolve()).then(work).catch((error) => {
      if (isTransientT3Error(error)) quiet.warn("work", `model failover: T3 unreachable: ${(error as Error).message}`);
      else log(`model failover: ${(error as Error).message}`);
    });
    queues.set(threadId, run);
    void run.finally(() => { if (queues.get(threadId) === run) queues.delete(threadId); });
    return run;
  }

  /** Settings → Models → Backup model and the accounts that are out of usage, read from T3 at most every 15 s. */
  async function readConfig(client: FailoverRpc) {
    if (config && Date.now() - config.at < CONFIG_TTL_MS) return config;
    // T3 away (a restart): no answer is not "no backup chosen"; don't cache it, let the caller retry.
    const value = await client.call("server.getConfig", {}, 10_000).catch((error) => { if (isTransientT3Error(error)) throw error; return null; });
    const settings = isRecord(value) && isRecord(value.settings) ? value.settings : {};
    let exhausted = new Set<string>();
    try { exhausted = exhaustedInstances(parseProviderUsageLimits(value), now().getTime()); } catch { /* Unknown usage is not exhaustion. */ }
    config = { at: Date.now(), backup: readFailoverModel(settings.fallbackModelSelection), exhausted };
    return config;
  }

  async function record(event: FailoverEvent & { retryMessageId?: string | null }) {
    const state = await store.load();
    state.events.push(event);
    await store.save();
    const { retryMessageId: _hidden, ...visible } = event;
    onEvent?.(visible);
    log(`model failover: ${event.outcome} ${event.threadId} ${event.reason}${event.to ? ` -> ${event.to.instanceId}/${event.to.model}` : ""}${event.skip ? ` (${event.skip})` : ""}`);
  }

  /** A retry this watcher started has ended: its record says whether the backup got through. */
  async function settle(thread: ShellThread, projection?: Projection) {
    const state = await store.load();
    // Every retry still open on this thread, including one that ended while the gateway was away.
    const pending = state.events.filter((event) => event.threadId === thread.id && event.outcome === "retried" && event.result === "pending");
    if (!pending.length) return;
    const runs = projection?.runs ?? (((await (await rpc()).call("orchestration.getThreadProjection", { threadId: thread.id }).catch(() => null)) as Projection | null)?.runs ?? []);
    const changed: typeof pending = [];
    for (const event of pending) {
      const retry = runs.find((run) => (!!event.retryMessageId && run.userMessageId === event.retryMessageId) || run.manualContinuationOfRunId === event.runId);
      if (!retry || !retry.status || ACTIVE.has(retry.status)) continue;
      // A stop by the user says nothing about the backup: no verdict.
      event.result = retry.status === "completed" ? "succeeded" : retry.status === "failed" ? "failed" : null;
      changed.push(event);
    }
    if (!changed.length) return;
    await store.save();
    for (const event of changed) {
      const { retryMessageId: _hidden, ...visible } = event;
      onEvent?.(visible);
    }
  }

  /** One failed run: decide, and retry it on the next model when that is safe. */
  async function handle(thread: ShellThread) {
    const client = await rpc();
    const projection = (await client.call("orchestration.getThreadProjection", { threadId: thread.id }, 20_000)
      .catch((error) => { if (isTransientT3Error(error)) throw error; return null; })) as Projection | null;
    if (!projection) return;
    const runs = projection.runs ?? [];
    const run = latestRun(runs);
    if (!run?.id || run.status !== "failed") return;
    const state = await store.load();
    if (state.handled.includes(run.id)) return;
    await settle(thread, projection);
    const reason = classifyRunFailure(failureOf(projection, run, thread));
    // Not capacity: a user's stop, a refused permission, a bad request. Leave it exactly as T3 reported it.
    if (!reason) return;
    if (projection.thread?.archivedAt || thread.archivedAt) return;

    // The first run of this turn: a continuation points back to the run it resumed, and a message this
    // watcher sent again belongs to the turn it retried.
    let first = run;
    const seen = new Set([run.id]);
    while (first.manualContinuationOfRunId) {
      const earlier = runs.find((candidate) => candidate.id === first.manualContinuationOfRunId);
      if (!earlier || seen.has(earlier.id)) break;
      seen.add(earlier.id);
      first = earlier;
    }
    const originKey = (first.userMessageId && state.messages[first.userMessageId]) || `${thread.id}:${first.id}`;
    const origin: Origin = state.origins[originKey] ?? { tried: [], hops: 0, at: now().toISOString(), taskId: routineOf(projection, first) };
    const taskId = origin.taskId ?? routineOf(projection, run);

    const roster = await bots();
    const task = taskId ? tasks.find((entry) => entry.id === taskId) : undefined;
    const owner = roster.find((bot) => bot.mainThreadId === thread.id)
      ?? (task ? roster.find((bot) => (task.threadId && bot.mainThreadId === task.threadId) || (!!bot.projectId && bot.projectId === task.projectId)) : undefined)
      ?? (taskId ? roster.find((bot) => !!bot.projectId && bot.projectId === thread.projectId) : undefined);
    // Only Threebot's own conversations: a Bot's chat or a routine of a Bot. The user's other T3 threads are theirs.
    if (!owner) return;

    const failed = readFailoverModel(run.modelSelection) ?? readFailoverModel(projection.thread?.modelSelection) ?? readFailoverModel(thread.modelSelection);
    if (!failed) return;
    const settings = await readConfig(client);
    const nativeChain = task && Array.isArray(task.fallbackModels) ? task.fallbackModels.flatMap((entry) => readFailoverModel(entry) ?? []) : [];
    // T3 keeps and runs this routine's chain itself: retrying here as well would run it twice.
    if (nativeChain.length) return;
    const chain = taskId ? (await routineChain(taskId).catch(() => [])).flatMap((entry) => readFailoverModel(entry) ?? []) : [];
    const source: FailoverEvent["source"] = chain.length ? "routine" : "backup";
    const candidates = chain.length ? chain : settings.backup ? [settings.backup] : [];
    // No backup chosen: nothing to do, and nothing worth a notice.
    if (!candidates.length) return;

    state.handled.push(run.id);
    // A command that certainly never reached T3 (its socket was already closed) leaves the run unhandled,
    // so the retry after the reconnect can still move it.
    const notSent = (error: unknown): never => {
      const index = state.handled.lastIndexOf(run.id);
      if (index >= 0) state.handled.splice(index, 1);
      throw error;
    };
    const tried = [...new Set([...origin.tried, modelKey(failed)])];
    const failure = failureOf(projection, run, thread);
    const base = {
      id: randomUUID(), at: now().toISOString(), threadId: thread.id, taskId: taskId ?? null, bot: owner.slug, runId: run.id, reason,
      error: failure?.message ? clip(maskText(failure.message), 240) : null, from: failed, source, hop: origin.hops + 1, result: null,
    } satisfies Partial<FailoverEvent>;
    const limit = Math.min(MAX_FAILOVER_HOPS, source === "routine" ? chain.length : GLOBAL_BACKUP_HOPS);
    if (origin.hops >= limit) {
      state.origins[originKey] = { ...origin, tried };
      await record({ ...base, hop: origin.hops, to: null, mode: null, outcome: "skipped", skip: "cap" });
      return;
    }
    const { pick } = chooseFailover({ failed, reason, candidates, tried, exhausted: settings.exhausted });
    if (!pick) {
      state.origins[originKey] = { ...origin, tried };
      await record({ ...base, to: null, mode: null, outcome: "skipped", skip: "no_candidate" });
      return;
    }
    if ((projection.runtimeRequests ?? []).some((request) => request.status === "pending")) {
      await record({ ...base, to: pick, mode: null, outcome: "skipped", skip: "refused" });
      return;
    }

    // Each command gets its own id: T3 remembers an id it refused and refuses it again.
    const common = (id: string) => ({ commandId: id, threadId: thread.id, messageId: id, createdBy: "agent", creationSource: "server", modelSelection: pick });
    let sentId = "";
    let mode: "continue" | "resend" | null = null;
    // Out of usage: T3 resumes the run itself on the new model, so nothing the run did is repeated.
    if (reason === "usage_limit") {
      const id = randomUUID();
      try {
        await client.call("orchestration.dispatchCommand", {
          ...common(id), type: "message.dispatch", text: CONTINUE_TEXT, attachments: [], manualContinuationOfRunId: run.id, dispatchMode: { type: "start_immediately" },
        }, 30_000);
        mode = "continue"; sentId = id;
      } catch (error) {
        if (neverSentToT3(error)) notSent(error);
        // No answer is not a no: T3 may have taken it, so nothing else is sent.
        if (!refused(error)) { mode = "continue"; sentId = id; log(`model failover: no answer to resuming ${run.id}; counted as sent`); }
        else log(`model failover: T3 refused to resume ${run.id}: ${(error as Error).message}`);
      }
    }
    if (!mode) {
      const items = projection.turnItems ?? [];
      const message = messageOf(projection, run);
      if (runHadSideEffects(items, run.id)) {
        state.origins[originKey] = { ...origin, tried };
        await record({ ...base, to: pick, mode: null, outcome: "skipped", skip: "side_effects" });
        return;
      }
      if (!message) {
        await record({ ...base, to: pick, mode: null, outcome: "skipped", skip: "refused" });
        return;
      }
      // Sent, or possibly sent: a refusal returns false, no answer counts as sent.
      const send = async (extra: Record<string, unknown>) => {
        const id = randomUUID();
        try {
          await client.call("orchestration.dispatchCommand", {
            ...common(id), type: "message.dispatch", text: message.text, attachments: message.attachments, dispatchMode: { type: "queue_after_active" }, ...extra,
          }, 30_000);
        } catch (error) {
          if (neverSentToT3(error)) notSent(error);
          if (refused(error)) { log(`model failover: T3 refused the retry of ${run.id}: ${(error as Error).message}`); return false; }
          log(`model failover: no answer to the retry of ${run.id}; counted as sent`);
        }
        sentId = id;
        return true;
      };
      // A routine's retry keeps its routine, so history and reports still see the run as the routine's;
      // a T3 that refuses the routine id gets a plain message.
      const sent = taskId ? (await send({ scheduledTaskId: taskId })) || (await send({})) : await send({});
      if (!sent) {
        await record({ ...base, to: pick, mode: null, outcome: "skipped", skip: "refused" });
        return;
      }
      mode = "resend";
    }
    state.origins[originKey] = { tried: [...tried, modelKey(pick)], hops: origin.hops + 1, at: origin.at, taskId: taskId ?? null };
    state.messages[sentId] = originKey;
    await record({ ...base, to: pick, mode, outcome: "retried", result: "pending", retryMessageId: sentId });
  }

  /**
   * Handles a failed run in its thread's queue. When T3 is briefly away (a restart) the run is not lost: it is
   * tried again a few times, with the thread as last seen, and its decision is still made only once
   * (`state.handled`). A reconnect's snapshot also catches up fresh failures.
   */
  function handleSoon(thread: ShellThread, attempt = 0): Promise<void> {
    return inOrder(thread.id, async () => {
      try {
        await handle(thread);
        quiet.recover(`handle:${thread.id}`);
      } catch (error) {
        if (stopped || !isTransientT3Error(error)) throw error;
        const delay = handleRetryDelaysMs[attempt];
        if (delay === undefined) {
          log(`model failover: gave up on ${thread.id} after ${attempt + 1} tries; T3 unreachable: ${(error as Error).message}`);
          return;
        }
        quiet.warn(`handle:${thread.id}`, `model failover: T3 unreachable while handling ${thread.id} (${(error as Error).message}); trying again`);
        // One retry chain per thread; a newer failure keeps its full count of tries rather than riding on an older chain's last one.
        const pending = retryTimers.get(thread.id);
        if (pending && pending.attempt <= attempt) return;
        if (pending) clearTimeout(pending.timer);
        const timer = setTimeout(() => {
          retryTimers.delete(thread.id);
          if (!stopped) void handleSoon(previous.get(thread.id) ?? thread, attempt + 1);
        }, delay);
        timer.unref?.();
        retryTimers.set(thread.id, { timer, attempt });
      }
    });
  }

  function onShell(event: ShellEvent) {
    if (isProjectEnrichmentSnapshot(event)) return;
    if (event.kind === "snapshot") {
      previous.clear();
      const at = now().getTime();
      for (const thread of event.snapshot?.threads ?? []) {
        if (typeof thread?.id !== "string") continue;
        previous.set(thread.id, thread);
        // Failed while the watcher was away (a restart or a reconnect): still worth moving if it's fresh.
        if (statusOf(thread) === "failed" && !thread.archivedAt && !childThread(thread) && at - Date.parse(thread.latestRunCompletedAt ?? "") < CATCH_UP_MS) {
          void handleSoon(thread);
        }
      }
      return;
    }
    if (event.kind === "thread.removed" && typeof event.threadId === "string") { previous.delete(event.threadId); return; }
    if (event.kind !== "thread.updated" || !event.thread || typeof event.thread.id !== "string") return;
    const next = event.thread;
    const before = previous.get(next.id);
    previous.set(next.id, next);
    if (!before || event.location === "archive" || next.archivedAt || childThread(next)) return;
    const was = statusOf(before);
    const status = statusOf(next);
    if (!ACTIVE.has(was) || ACTIVE.has(status)) return;
    if (status === "failed") void handleSoon(next);
    else if (status === "completed" || status === "cancelled" || status === "interrupted") void inOrder(next.id, () => settle(next));
  }

  async function run() {
    while (!stopped) {
      let delivered = false;
      const arrived = () => {
        if (delivered) return;
        delivered = true;
        quiet.recover("streams", `model failover: T3 streams back${failures ? ` after ${failures} failed reconnect${failures === 1 ? "" : "s"}` : ""}`);
        failures = 0;
      };
      try {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const done = () => { if (!settled) { settled = true; resolve(); } };
          const fail = (error: unknown) => { if (!settled) { settled = true; reject(error); } };
          taskStream = streams.subscribeTasks((event: unknown) => {
            const list = isRecord(event) && Array.isArray(event.tasks) ? event.tasks : null;
            if (!list) return;
            tasks = list.filter((task): task is Task => isRecord(task) && typeof task.id === "string");
            const gone = deletions.observe(tasks);
            if (gone.length) onTasksDeleted?.(gone);
          });
          taskStream.done.then(() => { tasks = []; try { shell?.cancel(); } catch {} done(); }, (error) => { tasks = []; try { shell?.cancel(); } catch {} fail(error); });
          shell = streams.subscribeShell((event: unknown) => { arrived(); onShell(event as ShellEvent); });
          shell.done.then(done, fail);
        });
      } catch (error) {
        if (!stopped) quiet.warn("streams", `model failover: T3 stream ended: ${(error as Error).message}`);
      } finally {
        tasks = [];
        // A new connection may be another T3: its first snapshot only seeds what is known.
        deletions.reset();
        try { shell?.cancel(); } catch {}
        try { taskStream?.cancel(); } catch {}
        shell = null;
        taskStream = null;
      }
      if (stopped) break;
      if (!delivered) failures += 1;
      // A T3 restart takes 5–15 s: the first retries stay quick, then a longer outage backs off.
      const delay = failures <= 3 ? retryMs : Math.min(maxRetryMs, retryMs * 2 ** (failures - 3));
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(() => { timer = null; wake = null; resolve(); }, delay);
        timer.unref?.();
      });
    }
  }

  return {
    start() {
      if (!started) started = run();
      return started;
    },
    stop() {
      stopped = true;
      try { shell?.cancel(); } catch {}
      try { taskStream?.cancel(); } catch {}
      if (timer) { clearTimeout(timer); timer = null; }
      wake?.();
      wake = null;
      for (const pending of retryTimers.values()) clearTimeout(pending.timer);
      retryTimers.clear();
    },
    /** For tests: the work queued for one thread. */
    idle(threadId: string) { return queues.get(threadId) ?? Promise.resolve(); },
    /** Forget the cached backup choice, e.g. right after Settings → Models changes it. */
    refreshConfig() { config = null; },
  };
}

export type ModelFailover = ReturnType<typeof createModelFailover>;

/** `GET /api/model-failover?thread=<id>` or `?task=<id>`: the newest decisions first, behind the gateway's session. */
export function createModelFailoverRoutes({ store }: { store: FailoverStore }) {
  return {
    async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
      if (url.pathname !== "/api/model-failover") return false;
      res.setHeader("content-type", "application/json");
      res.setHeader("cache-control", "no-store");
      if (req.method !== "GET") { res.writeHead(405, { allow: "GET" }); res.end(JSON.stringify({ error: "Use GET" })); return true; }
      const thread = url.searchParams.get("thread");
      const task = url.searchParams.get("task");
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 20));
      const state = await store.load();
      const events = state.events
        .filter((event) => (!thread || event.threadId === thread) && (!task || event.taskId === task))
        .slice(-limit)
        .reverse()
        .map(({ retryMessageId: _hidden, ...event }) => event);
      res.writeHead(200);
      res.end(JSON.stringify({ events }));
      return true;
    },
  };
}

export type { FailoverReason };
