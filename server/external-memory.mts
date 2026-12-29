// Opt-in external memory retain: one worker, two transports.
//
// It watches completed turns the same bounded way server/routine-history.mts watches routine runs
// (`orchestration.subscribeShell`, then one `orchestration.getThreadProjection` per changed thread),
// and sends each completed turn once to the provider the owner picked — the documented webhook, or a
// save tool on the owner's MCP server. Nothing runs while the provider is `none` or while a Bot has
// not said yes: no subscription, no projection reads, no network calls.
//
// A turn is sanitized with the same rules the memory files and Bot archives use, and a dead provider
// never blocks or breaks a turn: every send is bounded and every failure is dropped.
import { promises as fs } from "node:fs";
import { isSilentRoutinePass } from "../shared/routine-pass.mts";
import { isProjectEnrichmentSnapshot, type SharedT3Streams } from "./t3-observations.mts";
import {
  RETAIN_SAMPLE_MESSAGES, botNamespace, buildRetainPayload, externalMemoryBotConfig, externalMemorySettings, namespaceConflict,
  retainDestinationFingerprint, retainEnabled, retainEndpoint, type ExternalMemoryBotConfig, type ExternalMemorySettings, type RetainMessage, type RetainPayload,
} from "../shared/external-memory.mts";
import { writeTextAtomic } from "./memory.mts";
import { callRetainTool } from "./mcp-retain.mts";
import { pinnedFetch } from "./external-fetch.mts";

/** A thread from T3's shell subscription. */
type ShellThread = { id: string; projectId?: string | null; updatedAt?: string | null };
type ShellEvent = {
  kind?: string;
  resolvedRepositoryIdentityRoots?: unknown;
  snapshot?: { threads?: ShellThread[] | null } | null;
  thread?: ShellThread;
  threadId?: string;
};
type RpcStream = { done: Promise<unknown>; cancel(): void };
export type RetainRpcClient = {
  call(tag: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  stream(tag: string, payload: Record<string, unknown>, onItem: (event: any) => void): RpcStream;
};

type ProjectionItem = {
  item?: ProjectionItem | null;
  id?: unknown; type?: unknown; runId?: unknown; text?: unknown; status?: unknown; toolName?: unknown;
  ordinal?: unknown; startedAt?: unknown; updatedAt?: unknown; completedAt?: unknown;
};
export type RetainProjection = {
  runs?: { id?: unknown; status?: unknown; startedAt?: unknown; requestedAt?: unknown; userMessageId?: unknown }[] | null;
  turnItems?: ProjectionItem[] | null;
  visibleTurnItems?: ProjectionItem[] | null;
};

export type RetainBot = {
  slug: string; name: string; mainThreadId?: string | null; externalMemory?: ExternalMemoryBotConfig;
  /** Where a placed or adopted Bot's conversation lives on another machine. */
  placements?: Record<string, { mainThreadId?: string } | undefined>;
};

const TURN_ID = /^[\w:%.-]{1,300}$/;
const TERMINAL_RUN = "completed";
/** Turn items that are not what either side said: tool calls, errors, and a secret being requested. */
const NOT_CONVERSATION = new Set(["reasoning", "dynamic_tool", "command_execution", "file_change", "tool_call", "error", "system"]);
const MAX_RETAINED_IDS = 5_000;

/** A turn item's text, with the request_secret call and its output left out. */
function itemText(item: ProjectionItem): string | null {
  if (typeof item.type === "string" && NOT_CONVERSATION.has(item.type)) return null;
  if (typeof item.toolName === "string" && /request_secret/i.test(item.toolName)) return null;
  if (item.status === "failed" || item.status === "error") return null;
  if (item.type !== "user_message" && item.type !== "assistant_message") return null;
  const text = typeof item.text === "string" ? item.text : "";
  return text.trim() ? text : null;
}

/**
 * The completed turns in one thread projection that this Bot has not been sent yet, newest last.
 * A run is kept only with an id and a completed status, and only items of that same run are read;
 * a silent routine pass (`(pass)`) carries nothing worth remembering and is skipped.
 */
export function collectRetainedTurns({ projection, bot, config, threadId, now }: {
  projection: RetainProjection | null | undefined;
  bot: { slug: string; name: string };
  config: ExternalMemoryBotConfig;
  threadId: string;
  now: () => string;
}): RetainPayload[] {
  const runs = Array.isArray(projection?.runs) ? projection.runs : [];
  const rows = Array.isArray(projection?.turnItems) ? projection.turnItems : projection?.visibleTurnItems ?? [];
  const items = rows.map((row) => row?.item ?? row).filter(Boolean) as ProjectionItem[];
  const namespace = botNamespace(bot.slug, config);
  const payloads: RetainPayload[] = [];
  for (const run of runs) {
    if (typeof run.id !== "string" || !TURN_ID.test(run.id) || run.status !== TERMINAL_RUN) continue;
    if (!TURN_ID.test(threadId)) continue;
    const messages: RetainMessage[] = [];
    for (const item of items) {
      if (item.runId !== run.id) continue;
      const text = itemText(item);
      if (!text) continue;
      messages.push({ role: item.type === "user_message" ? "user" : "assistant", text });
    }
    if (!messages.length) continue;
    if (messages.every((message) => message.role === "assistant" && isSilentRoutinePass(message.text))) continue;
    // A run whose time cannot be established is skipped: a guessed time could slip past a Bot's lower bound.
    const occurredAt = [run.startedAt, run.requestedAt].find((value): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)));
    if (!occurredAt) continue;
    payloads.push(buildRetainPayload({ bot, namespace, threadId, runId: run.id, occurredAt, messages }));
  }
  return payloads.sort((left, right) => left.occurredAt.localeCompare(right.occurredAt));
}

/** What the calls a provider would receive look like. Values are already masked; a token never appears. */
export type RetainPreview = {
  transport: "http-webhook" | "mcp";
  method: "POST";
  url: string;
  headers: Record<string, string>;
  tool?: string;
  arguments?: Record<string, string>;
  body?: RetainPayload;
  /** The service may run its own model over the text and bill for it. */
  note: string;
};

export function previewRetainCall({ settings, bot, namespace, hasCredential }: {
  settings: ExternalMemorySettings;
  bot: { slug: string; name: string };
  namespace: string;
  hasCredential: boolean;
}): RetainPreview | null {
  if (settings.provider === "none") return null;
  const payload = buildRetainPayload({
    bot, namespace, threadId: "thread-example", runId: "run-example", occurredAt: "2026-01-01T00:00:00.000Z", messages: RETAIN_SAMPLE_MESSAGES,
  });
  const headers = { "content-type": "application/json", ...(settings.credentialId ? { authorization: hasCredential ? "Bearer [Vault token]" : "Bearer [missing Vault item]" } : {}) };
  const note = "Your memory service may run its own model over the text it receives and bill you for it. Text Threebot already recognizes as a secret is masked.";
  const url = retainEndpoint(settings.endpoint, namespace);
  if (settings.provider === "http-webhook") return { transport: "http-webhook", method: "POST", url, headers, body: payload, note };
  return {
    transport: "mcp", method: "POST", url, headers, tool: settings.tool,
    arguments: { [settings.textArgument]: payload.text, ...(settings.namespaceArgument ? { [settings.namespaceArgument]: namespace } : {}) },
    note,
  };
}

/** A hard deadline: a provider that ignores the abort signal still cannot hold a turn. */
async function withDeadline<T>(timeoutMs: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(Object.assign(new Error("The provider didn't answer in time."), { name: "TimeoutError" })); }, timeoutMs);
  });
  try { return await Promise.race([work(controller.signal), deadline]); } finally { clearTimeout(timer); }
}

/** One delivery. Never throws: a provider that is down, slow, or wrong must not affect a turn. */
export async function deliverRetain({ settings, payload, token, fetchImpl = pinnedFetch, logger = () => {} }: {
  settings: ExternalMemorySettings;
  payload: RetainPayload;
  token?: string | null;
  fetchImpl?: typeof fetch;
  logger?: (line: string) => void;
}): Promise<{ ok: boolean; error?: string }> {
  if (settings.provider === "none") return { ok: false, error: "off" };
  const headers: Record<string, string> = { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const endpoint = retainEndpoint(settings.endpoint, payload.namespace);
  try {
    if (settings.provider === "http-webhook") {
      const response = await withDeadline(settings.timeoutMs, (signal) => fetchImpl(endpoint, { method: "POST", headers, body: JSON.stringify(payload), signal, redirect: "error" }));
      await response.body?.cancel().catch(() => {});
      if (!response.ok) { logger(`external memory: webhook answered HTTP ${response.status}`); return { ok: false, error: `HTTP ${response.status}` }; }
      return { ok: true };
    }
    await withDeadline(settings.timeoutMs, () => callRetainTool(
      { endpoint, headers, timeoutMs: settings.timeoutMs, fetchImpl },
      settings.tool,
      { [settings.textArgument]: payload.text, ...(settings.namespaceArgument ? { [settings.namespaceArgument]: payload.namespace } : {}) },
    ));
    return { ok: true };
  } catch (error) {
    const reason = error instanceof Error
      ? (error.name === "TimeoutError" || /timed out|didn't answer/i.test(error.message) ? "timeout" : error.message)
      : "failed";
    logger(`external memory: ${settings.provider} send failed (${reason})`);
    return { ok: false, error: reason };
  }
}

/** The bearer token a provider is called with, read from the Vault when one is configured. */
export type RetainVault = { get(id: string, options: { reveal: true }): Promise<{ password?: unknown } | null> };

/**
 * What was already sent. `watermarks` is the newest turn time handled per Bot, so trimming `retained`
 * can never re-send an evicted turn; `notBefore` is when this Bot opted in, so turns from before it
 * are never sent even if the worker was already running for another Bot.
 */
type RetainState = { version: 3; since: string; watermarks: Record<string, string>; notBefore: Record<string, string>; retained: string[] };

export function createExternalMemoryWorker({
  rpc, streams, readProjection, getSettings, listBots, vault, file, timeoutMs = 15_000, now = () => new Date().toISOString(),
  fetchImpl, logger = (line: string) => console.log(line), retryMs = 60_000,
}: {
  rpc: () => Promise<RetainRpcClient>;
  /** The gateway's shared local T3 streams, when it keeps a persistent one (see t3-observations.mts). */
  streams?: Pick<SharedT3Streams, "subscribeShell">;
  /** The gateway's client-scoped projection coalescer, so background reads share one per thread. */
  readProjection?: (client: RetainRpcClient, threadId: string, timeoutMs: number) => Promise<unknown>;
  getSettings: () => Promise<{ externalMemory?: unknown } & Record<string, unknown>>;
  listBots: () => Promise<RetainBot[]>;
  vault: RetainVault;
  file: string;
  timeoutMs?: number;
  now?: () => string;
  fetchImpl?: typeof fetch;
  logger?: (line: string) => void;
  retryMs?: number;
}) {
  let state: RetainState | null = null;
  // When retain began on this gateway: a turn that ended before it is history, not a new memory.
  const startedAt = now();
  let queue: Promise<unknown> = Promise.resolve();
  const retained = new Set<string>();
  /** Turns a worker has claimed and is still sending: another update for the same thread skips them. */
  const sending = new Set<string>();
  let connection: RetainRpcClient | null | undefined;
  let stream: RpcStream | null | undefined;
  let starting: Promise<void> | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let primed = false;
  const stamps = new Map<string, string | null | undefined>();
  const threads = new Map<string, ShellThread>();
  const work = new Map<string, ShellThread>();
  let workers = 0;
  /** Thread checks still running, which stop() waits for so nothing writes the state file after it. */
  const running = new Set<Promise<void>>();

  const serial = <T,>(job: () => T | Promise<T>): Promise<T> => {
    const result = queue.catch(() => {}).then(async () => { await load(); return job(); });
    queue = result.catch(() => {});
    return result;
  };
  async function load(): Promise<void> {
    if (state) return;
    const empty = (): RetainState => ({ version: 3, since: startedAt, watermarks: {}, notBefore: {}, retained: [] });
    // This file only remembers what was already sent: an unreadable one starts empty, never blocks a turn.
    try {
      const value = JSON.parse(await fs.readFile(file, "utf8")) as Partial<RetainState> & { version?: number };
      state = value && Array.isArray(value.retained) && typeof value.since === "string"
        ? {
          version: 3, since: value.since,
          watermarks: value.watermarks && typeof value.watermarks === "object" ? value.watermarks : {},
          notBefore: (value as { notBefore?: Record<string, string> }).notBefore && typeof (value as { notBefore?: Record<string, string> }).notBefore === "object" ? (value as { notBefore: Record<string, string> }).notBefore : {},
          retained: value.retained,
        }
        : empty();
    } catch {
      state = empty();
    }
    for (const id of state.retained) retained.add(id);
  }
  /** Wait for the file before the first eligibility check: an unloaded state must never decide a turn. */
  const ready = () => serial(async () => {});
  async function persist(): Promise<void> {
    if (!state) return;
    state.retained = [...retained].slice(-MAX_RETAINED_IDS);
    // The memory writer retries a Windows rename over a momentarily locked file; a bare rename does not.
    await writeTextAtomic(file, JSON.stringify(state) + String.fromCharCode(10), 0o600);
  }
  const bounded = <T,>(promise: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("External memory read timed out")), timeoutMs); })]).finally(() => clearTimeout(timer));
  };

  async function settings(): Promise<ExternalMemorySettings> {
    return externalMemorySettings((await getSettings()).externalMemory);
  }
  async function tokenFor(settings_: ExternalMemorySettings): Promise<string | null> {
    if (!settings_.credentialId) return null;
    try {
      const item = await vault.get(settings_.credentialId, { reveal: true });
      return typeof item?.password === "string" ? item.password : null;
    } catch { return null; }
  }

  /**
   * Remember when this Bot opted in: a turn that ended before that is history, not a new memory.
   * Returns the timestamp it persisted, so the caller can keep it with the approval itself.
   */
  async function recordEnabled(slug: string): Promise<string> {
    return await serial(async () => {
      const stamped = now();
      state!.notBefore[slug] = stamped;
      await persist();
      return stamped;
    });
  }

  /** The thread a Bot actually talks in. Side chats, routines and subagents are never retained. */
  function ownsThread(bot: RetainBot, threadId: string): boolean {
    if (bot.mainThreadId === threadId) return true;
    return Object.values(bot.placements ?? {}).some((placement) => placement?.mainThreadId === threadId);
  }

  /** One changed thread: find its Bot, read the projection, send the turns that are new. */
  async function retainThread(thread: ShellThread): Promise<void> {
    const bot = (await listBots()).find((candidate) => retainEnabled(externalMemoryBotConfig(candidate.externalMemory)) && ownsThread(candidate, thread.id));
    if (!bot) return;
    const settings_ = await settings();
    if (settings_.provider === "none") return;
    const active = connection;
    if (!active) return;
    // The watermarks must be on hand before anything is judged new: load first, then read.
    await ready();
    const projection = await bounded(readProjection ? readProjection(active, thread.id, timeoutMs) : active.call("orchestration.getThreadProjection", { threadId: thread.id }, timeoutMs)) as RetainProjection | null;
    const config = externalMemoryBotConfig(bot.externalMemory);
    const namespace = botNamespace(bot.slug, config);
    // A restored or truncated state file may have lost this Bot's cutoff; it is recorded now, which
    // deliberately skips history that can no longer be verified.
    if (!Object.hasOwn(state!.notBefore, bot.slug)) {
      await serial(async () => { state!.notBefore[bot.slug] ??= now(); await persist(); });
    }
    // Latest of: the approval kept with the Bot (survives a restored state file), the worker's own
    // stamp, and when the worker started — a turn older than any of them is history.
    const lowerBound = [config.approvedAt, state!.notBefore[bot.slug], state!.since]
      .filter((value): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)))
      .sort().at(-1)!;
    const watermark = state!.watermarks[bot.slug] ?? lowerBound;
    // The destination changed since this Bot's owner last looked? Then it waits for a fresh preview.
    if (config.approval !== retainDestinationFingerprint(settings_, namespace)) {
      logger(`external memory: ${bot.slug} is paused until its destination is confirmed again`);
      return;
    }
    const token = await tokenFor(settings_);
    for (const payload of collectRetainedTurns({ projection, bot, config, threadId: thread.id, now })) {
      // Stopped (or switched off) mid-thread: send nothing more. What already went out is still marked.
      if (stopped || connection !== active) break;
      if (retained.has(payload.turnId) || sending.has(payload.turnId) || payload.occurredAt < watermark || payload.occurredAt < lowerBound) continue;
      // Claimed before the send, in the same tick as the check: two workers reading one thread can't
      // both send a turn while the first send is still out.
      sending.add(payload.turnId);
      try {
        await deliverRetain({ settings: settings_, payload, token, fetchImpl, logger });
        // Marked whichever way it went: a dead provider is not hammered with the same turn, and the
        // next turn moves on. Fail-open means a lost memory write never blocks a conversation.
        await serial(async () => {
          retained.add(payload.turnId);
          const current = state!.watermarks[bot.slug];
          if (!current || payload.occurredAt > current) state!.watermarks[bot.slug] = payload.occurredAt;
          await persist();
        });
      } finally {
        sending.delete(payload.turnId);
      }
    }
  }

  function pump() {
    while (connection && workers < 2 && work.size) {
      const active = connection;
      const [key, thread] = work.entries().next().value!; work.delete(key); workers++;
      const job: Promise<void> = retainThread(thread).catch((error) => logger(`external memory: ${error instanceof Error ? error.message : "read failed"}`))
        .finally(() => {
          running.delete(job);
          if (connection === active && threads.get(key) === thread) stamps.set(key, thread.updatedAt);
          workers--; pump();
        });
      running.add(job);
    }
  }
  function enqueue(thread: ShellThread) {
    if (!primed) return;
    if (typeof thread.id !== "string" || !thread.updatedAt || stamps.get(thread.id) === thread.updatedAt) return;
    work.set(thread.id, thread);
    pump();
  }

  async function open(): Promise<void> {
    const client = await bounded(rpc());
    connection = client;
    const onShellEvent = (event: ShellEvent) => {
      // A project-only enrichment snapshot is not the roster: it must not reset it.
      if (isProjectEnrichmentSnapshot(event)) return;
      if (event.kind === "thread.removed" && typeof event.threadId === "string") { threads.delete(event.threadId); stamps.delete(event.threadId); work.delete(event.threadId); return; }
      if (event.kind === "snapshot") {
        if (!Array.isArray(event.snapshot?.threads)) return;
        const list = event.snapshot.threads.filter((entry): entry is ShellThread => Boolean(entry && typeof entry.id === "string"));
        const ids = new Set(list.map((entry) => entry.id));
        for (const key of [...threads.keys()]) if (!ids.has(key)) threads.delete(key);
        for (const key of [...stamps.keys()]) if (!ids.has(key)) stamps.delete(key);
        for (const entry of list) { threads.set(entry.id, entry); if (!primed) stamps.set(entry.id, entry.updatedAt); }
        // The first snapshot is the roster, not events: history is never backfilled.
        primed = true;
        return;
      }
      if (event.kind === "thread.updated" && event.thread && typeof event.thread.id === "string") {
        threads.set(event.thread.id, event.thread);
        // A stream that never sent a roster still works; runs before the worker started are ignored.
        primed = true;
        enqueue(event.thread);
      }
    };
    const shell = streams ? streams.subscribeShell(onShellEvent) : client.stream("orchestration.subscribeShell", { omitIdleSubagents: true }, onShellEvent);
    stream = shell;
    const closed = () => {
      if (connection !== client) return;
      connection = null;
      const old = stream; stream = null;
      try { old?.cancel(); } catch { /* the transport already ended */ }
      scheduleRetry();
    };
    shell.done.then(closed, closed);
  }

  function scheduleRetry() {
    if (stopped || retry) return;
    retry = setTimeout(() => { retry = undefined; void refresh(); }, retryMs);
    retry.unref?.();
  }

  /** Start when a provider is chosen and at least one Bot opted in; stop when neither is true. */
  async function refresh(): Promise<boolean> {
    stopped = false;
    try {
      const settings_ = await settings();
      const anyEnabled = settings_.provider !== "none" && (await listBots()).some((bot) => retainEnabled(externalMemoryBotConfig(bot.externalMemory)));
      if (!anyEnabled) { void stop(); return false; }
      if (connection || starting) return true;
      starting = open().catch((error) => {
        logger(`external memory: couldn't subscribe (${error instanceof Error ? error.message : "unknown error"})`);
        connection = null;
        scheduleRetry();
      }).finally(() => { starting = null; });
      await starting;
      return Boolean(connection);
    } catch (error) {
      logger(`external memory: ${error instanceof Error ? error.message : "couldn't start"}`);
      return false;
    }
  }

  /**
   * Stop listening. Resolves once the sends already under way have finished and their marks are on
   * disk, so a caller can then remove the state file's folder (Windows refuses while a write is open).
   */
  function stop(): Promise<void> {
    stopped = true; primed = false;
    if (retry) { clearTimeout(retry); retry = undefined; }
    const old = stream; stream = null; connection = null;
    try { old?.cancel(); } catch { /* the transport already ended */ }
    stamps.clear(); threads.clear(); work.clear();
    return idle();
  }
  async function idle(): Promise<void> {
    while (running.size) await Promise.allSettled([...running]);
    await queue;
  }

  return {
    refresh,
    start: refresh,
    recordEnabled,
    /** For tests: resolve once the id file has been read. */
    ready,
    stop,
    close: stop,
    /** For tests and diagnostics: the ids already sent, and the bot that would own a thread. */
    hasRetained: (turnId: string) => retained.has(turnId),
    retainedIds: () => [...retained],
    settings, tokenFor,
  };
}
