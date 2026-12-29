// T3 remains the scheduler. This stores observed dispatches and task-to-run
// references only; prompts, webhook tokens, bodies and errors are never stored.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ThreebotDb } from './db.mts';
import { isSilentRoutinePass } from '../shared/routine-pass.mts';
import { isRoutineRunning, reportedRoutineRunStatus } from '../shared/routine-status.mts';
import { isProjectEnrichmentSnapshot, type SharedT3Streams } from './t3-observations.mts';
import { scheduledTaskIdFromMessageId } from './thread-meta.mts';

/** A scheduled task from T3's `scheduledTasks.subscribe`, as far as this file reads it. */
export type RoutineTask = {
  id: string;
  projectId?: string | null;
  threadId?: string | null;
  lastRunAt?: string | null;
  lastRunStatus?: string | null;
  lastRunQueued?: boolean;
  lastRunInProgress?: boolean;
  runCount?: number;
};
/** A message of T3's thread projection; `scheduledTaskId` is absent on ordinary messages. */
type ProjectionMessage = { id: string; scheduledTaskId?: string | null };
type ProjectionRun = { id: string; threadId: string; userMessageId: string; requestedAt: string; startedAt?: string | null; status: unknown };
/** The parts of T3's `orchestration.getThreadProjection` result that point a run at a routine. */
export type RoutineProjection = { messages?: ProjectionMessage[] | null; runs?: ProjectionRun[] | null; turnItems?: ProjectionTurnItem[] | null };
/** The reply text is read to classify a run, never stored. */
type ProjectionTurnItem = { type?: string | null; runId?: string | null; text?: string | null };
/** One observed dispatch or execution. Only references, never content. */
export type RoutineHistoryRow = {
  id: string;
  taskId: string;
  at: string;
  status: string;
  trigger: 'webhook' | 'manual' | 'scheduled' | 'unknown';
  threadId: string | null;
  runId: string | null;
  source: 'dispatch' | 'execution';
};
type RoutineHistoryState = { version: 1; observingSince: string; rows: RoutineHistoryRow[] };
/** The most consecutive failures a row set can report; the web validator refuses more. */
const FAILURE_LIMIT = 200;
/** A thread from T3's shell subscription. */
type ShellThread = { id: string; projectId?: string | null; updatedAt?: string | null };
type TaskEvent = { tasks?: RoutineTask[] };
/** `thread` is set on `thread.updated`, `threadId` on `thread.removed`, `snapshot` on `snapshot`. */
type ShellEvent = {
  kind?: string;
  resolvedRepositoryIdentityRoots?: unknown;
  snapshot?: { threads?: ShellThread[] | null } | null;
  thread?: ShellThread;
  threadId?: string;
};
type RpcStream = { done: Promise<unknown>; cancel(): void };
/** The T3 RPC connection this needs (T3Client fits). Stream events are T3's JSON. */
export type RoutineRpcClient = {
  call(tag: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  stream(tag: string, payload: Record<string, unknown>, onItem: (event: any) => void): RpcStream;
};

const ID = /^[\w:%.-]{1,600}$/;
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'rolled_back']);
const ACTIVE_EXECUTION = new Set(['queued', 'preparing', 'starting', 'running', 'waiting']);
const stamp = (value: unknown): string | null => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
const id = (value: unknown): string | null => typeof value === 'string' && ID.test(value) ? value : null;
const cancel = (stream: RpcStream | null | undefined) => { try { stream?.cancel(); } catch { /* A closed transport has already ended its reads. */ } };
const dispatchStatus = (value: string | null | undefined): string => ({ succeeded: 'dispatched', failed: 'dispatch_failed', running: 'dispatching', queued: 'queued' } as Partial<Record<string, string>>)[value as string] ?? 'unknown';
function triggerFromMessage(messageId: string | null | undefined, taskId: string): RoutineHistoryRow['trigger'] {
  const prefix = `scheduled-task-message:${taskId}:`;
  if (!messageId?.startsWith(prefix)) return 'unknown';
  const tail = messageId.slice(prefix.length);
  return tail.includes(':webhook:') || tail.startsWith('webhook:') ? 'webhook' : tail.endsWith(':manual') ? 'manual' : tail.endsWith(':scheduled') ? 'scheduled' : 'unknown';
}
/**
 * How many of the newest executions failed in a row, from the rows alone. A dispatch is a launch,
 * not an outcome, so it never adds to the streak; a dispatch that failed after the newest execution
 * means the last attempt never produced an observed run, so no streak is proven. Ties on `at` are
 * read as one instant: a group that is not unanimously `failed` stops the count before it.
 */
export function consecutiveObservedFailures(rows: readonly RoutineHistoryRow[]): number {
  const executions = rows.filter((row) => row.source === 'execution')
    .sort((left, right) => Date.parse(right.at) - Date.parse(left.at) || right.at.localeCompare(left.at) || right.id.localeCompare(left.id));
  const newest = executions[0];
  if (!newest) return 0;
  const newestAt = Date.parse(newest.at);
  if (rows.some((row) => row.source === 'dispatch' && row.status === 'dispatch_failed' && Number.isFinite(newestAt) && Date.parse(row.at) > newestAt + 5_000)) return 0;
  let count = 0;
  let index = 0;
  while (index < executions.length) {
    const at = executions[index].at;
    const instant = Date.parse(at);
    const group: RoutineHistoryRow[] = [];
    while (index < executions.length) {
      const next = executions[index];
      if (next.at !== at && Date.parse(next.at) !== instant) break;
      group.push(next); index++;
    }
    // Any other outcome, or a tie that mixes outcomes, ends the streak where it can no longer be proven.
    if (group.some((row) => row.status !== 'failed')) return Math.min(count, FAILURE_LIMIT);
    count += group.length;
  }
  return Math.min(count, FAILURE_LIMIT);
}

const sameRow = (a: RoutineHistoryRow | undefined, b: RoutineHistoryRow) => a === b || (!!a && a.taskId === b.taskId && a.at === b.at
  && a.status === b.status && a.trigger === b.trigger && a.threadId === b.threadId && a.runId === b.runId && a.source === b.source);

export function createRoutineHistory({ file, now = () => new Date().toISOString(), limit = 200, db }: { file: string; now?: () => string; limit?: number; db?: ThreebotDb }) {
  // Every reader goes through serial(), which loads it first.
  let state!: RoutineHistoryState; let queue: Promise<unknown> = Promise.resolve(); const previous = new Map<string, { lastRunAt: string | null; status: string | null | undefined; count: number | undefined }>();
  /** The rows SQLite holds, by id, so a save writes only what differs. A failed save leaves this as it was, and the next one tries again. */
  let saved = new Map<string, RoutineHistoryRow>();
  const load = async (): Promise<void> => {
    if (state) return;
    if (db) {
      const observingSince = db.getMeta('routine_history:observing_since') ?? now();
      if (!db.getMeta('routine_history:observing_since')) db.setMeta('routine_history:observing_since', observingSince);
      const rows = (db.raw.prepare('SELECT id, task_id, at, status, trigger_type, thread_id, run_id, source FROM routine_history ORDER BY at DESC, id DESC').all() as Array<{
        id: string; task_id: string; at: string; status: string; trigger_type: RoutineHistoryRow['trigger'];
        thread_id: string | null; run_id: string | null; source: RoutineHistoryRow['source'];
      }>).map((row) => ({
        id: row.id, taskId: row.task_id, at: row.at, status: row.status, trigger: row.trigger_type,
        threadId: row.thread_id, runId: row.run_id, source: row.source,
      }));
      state = { version: 1, observingSince, rows };
      saved = new Map(rows.map((row) => [row.id, row]));
      return;
    }
    try { state = JSON.parse(await fs.readFile(file, 'utf8')); if (state.version !== 1 || !Array.isArray(state.rows) || !stamp(state.observingSince)) throw new Error('Invalid routine history file'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; state = { version: 1, observingSince: now(), rows: [] }; }
  };
  const persist = async () => {
    if (db) {
      const next = new Map(state.rows.map((row) => [row.id, row]));
      const changed = state.rows.filter((row) => !sameRow(saved.get(row.id), row));
      const removed = [...saved.keys()].filter((rowId) => !next.has(rowId));
      if (!changed.length && !removed.length) return;
      db.transaction(() => {
        const drop = db.raw.prepare('DELETE FROM routine_history WHERE id = ?');
        for (const rowId of removed) drop.run(rowId);
        const put = db.raw.prepare('INSERT OR REPLACE INTO routine_history (id, task_id, at, status, trigger_type, thread_id, run_id, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
        for (const row of changed) put.run(row.id, row.taskId, row.at, row.status, row.trigger, row.threadId, row.runId, row.source);
      });
      saved = next;
      return;
    }
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file + '.tmp', JSON.stringify(state) + '\n', { mode: 0o600 });
    await fs.rename(file + '.tmp', file);
  };
  const serial = <T,>(work: () => T | Promise<T>): Promise<T> => { const result = queue.catch(() => {}).then(async () => { await load(); return work(); }); queue = result; return result; };
  const isTerminalExecution = (row: RoutineHistoryRow | undefined) =>
    row?.source === 'execution' && (TERMINAL.has(row.status) || row.status === 'passed');
  const merge = (rows: RoutineHistoryRow[]) => {
    if (!rows.length) return;
    const all = new Map(state.rows.map((row) => [row.id, row]));
    for (const row of rows) {
      const prior = all.get(row.id);
      // A later read without the reply must not erase a pass already observed for the same run,
      // and a lagging active projection read must not regress a terminal execution back to active.
      if (prior?.status === 'passed' && row.status === 'completed') {
        all.set(row.id, prior);
      } else if (isTerminalExecution(prior) && !isTerminalExecution(row)) {
        all.set(row.id, prior!);
      } else {
        all.set(row.id, row);
      }
    }
    const counts = new Map<string, number>();
    state.rows = [...all.values()].sort((a, b) => b.at.localeCompare(a.at) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)).filter((row) => { const n = (counts.get(row.taskId) ?? 0) + 1; counts.set(row.taskId, n); return n <= limit; });
  };
  return {
    consumeTasks(tasks: RoutineTask[]) { return serial(async () => {
      const rows: RoutineHistoryRow[] = [];
      for (const task of tasks) {
        const taskId = id(task.id); if (!taskId) continue;
        const current = { lastRunAt: stamp(task.lastRunAt), status: reportedRoutineRunStatus(task), count: task.runCount };
        const old = previous.get(taskId);
        // A reconnect's initial summary is not an observed run. Leave it in
        // the task summary, and recover actual executions from projections.
        if (old && current.lastRunAt && (old.lastRunAt !== current.lastRunAt || old.status !== current.status)) rows.push({ id: `dispatch:${taskId}:${current.lastRunAt}`, taskId, at: current.lastRunAt, status: dispatchStatus(current.status), trigger: 'unknown', threadId: id(task.threadId), runId: null, source: 'dispatch' });
        previous.set(taskId, current);
      }
      merge(rows); await persist();
    }); },
    consumeProjection(projection: RoutineProjection, taskIds: ReadonlySet<string>) { return serial(async () => {
      const allMessages = new Map((projection.messages ?? []).filter((m) => id(m.id)).map((m) => [m.id, m]));
      // The last assistant reply of each run, only to classify a quiet pass. Nothing is stored from it.
      const replies = new Map<string, string>();
      for (const item of projection.turnItems ?? []) {
        if (item.type === 'assistant_message' && typeof item.runId === 'string' && typeof item.text === 'string') replies.set(item.runId, item.text);
      }
      const rows: RoutineHistoryRow[] = [];
      for (const run of projection.runs ?? []) {
        if (!id(run.id) || !id(run.threadId) || !stamp(run.requestedAt) || typeof run.status !== 'string') continue;
        const message = allMessages.get(run.userMessageId);
        // Trust `scheduledTaskId` when the triggering message is in the projection; fall back to
        // `run.userMessageId` only when T3 trimmed the triggering message out of a long run.
        const rawTaskId = message ? message.scheduledTaskId : scheduledTaskIdFromMessageId(run.userMessageId);
        if (typeof rawTaskId !== 'string' || !taskIds.has(rawTaskId)) continue;
        const taskId = rawTaskId;
        // No assistant text, title, errors or user-supplied data goes in this file. A reply is read
        // only to tell a quiet (pass) apart; the row keeps the classification, not the words.
        const observed = TERMINAL.has(run.status) || ['queued','preparing','starting','running','waiting'].includes(run.status) ? run.status : 'unknown';
        const status = run.status === 'completed' && isSilentRoutinePass(replies.get(run.id) ?? '') ? 'passed' : observed;
        rows.push({ id: `execution:${run.threadId}:${run.id}`, taskId, at: stamp(run.startedAt) ?? run.requestedAt, status, trigger: triggerFromMessage(message?.id ?? run.userMessageId, taskId), threadId: run.threadId, runId: run.id, source: 'execution' });
      }
      merge(rows); if (rows.length) await persist();
    }); },
    get(taskId: string) { return serial(() => {
      const rows = state.rows.filter((row) => row.taskId === taskId);
      // The same count the list uses, so the history card and the row never disagree.
      return { observingSince: state.observingSince, incomplete: true, rows, consecutiveFailures: consecutiveObservedFailures(rows) };
    }); },
    /** The newest observed execution per task, from the persisted refs only: no T3 read. */
    latest(taskIds: string[]) { return serial(() => {
      const tasks: Record<string, { threadId: string; runId: string; at: string; status: string; consecutiveFailures: number }> = {};
      for (const taskId of taskIds) {
        const taskRows = state.rows.filter((entry) => entry.taskId === taskId);
        const row = taskRows.filter((entry) => entry.source === 'execution' && entry.threadId)
          .sort((left, right) => Date.parse(right.at) - Date.parse(left.at) || right.at.localeCompare(left.at) || right.id.localeCompare(left.id))[0];
        if (row?.threadId) tasks[taskId] = { threadId: row.threadId, runId: row.runId ?? '', at: row.at, status: row.status, consecutiveFailures: consecutiveObservedFailures(taskRows) };
      }
      return tasks;
    }); },
    remove(taskId: string) { return serial(async () => { state.rows = state.rows.filter((r) => r.taskId !== taskId); previous.delete(taskId); await persist(); }); },
  };
}

/** Register behind the gateway's existing authentication boundary. One handler
 * owns both read subscriptions (or joins shared local streams); close() is available to tests/shutdown owners. */
export function createRoutineHistoryRoutes({
  rpc,
  streams,
  readProjection,
  file,
  timeoutMs = 15000,
  db,
  maskObject,
}: {
  rpc: () => Promise<RoutineRpcClient>;
  /** Optional shared persistent local T3 streams (shared with push notifier). */
  streams?: Pick<SharedT3Streams, 'subscribeShell' | 'subscribeTasks'>;
  /** Optional client-scoped projection coalescer for background observer reads. */
  readProjection?: (client: RoutineRpcClient, threadId: string, timeoutMs: number) => Promise<unknown>;
  file: string;
  timeoutMs?: number;
  db?: ThreebotDb;
  maskObject?: <T>(value: T) => T;
}) {
  const safeJson = <T,>(value: T) => JSON.stringify(maskObject ? maskObject(value) : value);
  const bounded = <T,>(promise: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Routine read timed out')), timeoutMs); })]).finally(() => clearTimeout(timer));
  };
  const fetchProjection = (active: RoutineRpcClient, threadId: string, fresh = false) =>
    !fresh && readProjection ? readProjection(active, threadId, timeoutMs) : active.call('orchestration.getThreadProjection', { threadId }, timeoutMs);
  const history = createRoutineHistory({ file, db });
  let connection: RoutineRpcClient | null | undefined; let starting: Promise<void> | null | undefined; let taskStream: RpcStream | null | undefined; let shellStream: RpcStream | null | undefined; let tasks: RoutineTask[] = [];
  let healthy = false; let pending: Promise<unknown> = Promise.resolve(); const stamps = new Map<string, string | null | undefined>(); const threads = new Map<string, ShellThread>();
  const generations = new Map<string, number>(); const forceFresh = new Set<string>(); const inFlight = new Map<string, { promise: Promise<void>; fresh: boolean }>();
  const work = new Map<string, ShellThread>(); let workers = 0;
  const slotWaiters = new Set<() => void>();
  const wakeWaiters = () => {
    for (const wake of [...slotWaiters]) wake();
    slotWaiters.clear();
  };
  const waitForProgress = () => new Promise<void>((resolve) => { slotWaiters.add(resolve); });
  const disconnectWaiters = new Set<() => void>();
  const wakeDisconnect = () => {
    for (const wake of [...disconnectWaiters]) wake();
    disconnectWaiters.clear();
  };
  const awaitWhileConnected = async (promise: Promise<void>, activeConnection: RoutineRpcClient): Promise<void> => {
    if (connection !== activeConnection) return;
    let onDisconnect!: () => void;
    const disconnected = new Promise<void>((resolve) => {
      onDisconnect = resolve;
      disconnectWaiters.add(resolve);
    });
    try {
      await Promise.race([promise, disconnected]);
    } finally {
      disconnectWaiters.delete(onDisconnect);
    }
  };
  let session = 0;
  let closeCount = 0;
  const enqueue = (thread: ShellThread) => {
    if (!tasks.some((task) => task.projectId === thread.projectId)) return;
    if (!forceFresh.has(thread.id) && stamps.has(thread.id) && stamps.get(thread.id) === thread.updatedAt) return;
    work.set(thread.id, thread);
    pump();
  };
  const invalidateThread = (threadId: string, fallback?: ShellThread) => {
    generations.set(threadId, (generations.get(threadId) ?? 0) + 1);
    stamps.delete(threadId);
    forceFresh.add(threadId);
    const thread = threads.get(threadId) ?? fallback;
    if (thread) {
      work.set(thread.id, thread);
      pump();
    }
  };
  const recentProjectThreads = (task: RoutineTask) => {
    if (!task.projectId) return [];
    const since = task.lastRunAt ? Date.parse(task.lastRunAt) - 5 * 60_000 : 0;
    return [...threads.values()]
      .filter((thread) => thread.projectId === task.projectId && (!since || (Date.parse(thread.updatedAt ?? "") || 0) >= since))
      .sort((left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? ""))
      .slice(0, 8);
  };
  const readThread = (thread: ShellThread): Promise<void> => {
    const key = thread.id;
    const existing = inFlight.get(key);
    if (existing) return existing.promise;
    const active = connection;
    if (!active) return Promise.resolve();
    const activeSession = session;
    const fresh = forceFresh.delete(key);
    if (fresh) generations.set(key, (generations.get(key) ?? 0) + 1);
    const readGen = generations.get(key) ?? 0;
    work.delete(key);
    workers++;
    const entry: { promise: Promise<void>; fresh: boolean } = { promise: Promise.resolve(), fresh };
    const promise = bounded(fetchProjection(active, key, fresh)).then(async (projection) => {
      if (session !== activeSession || connection !== active || (generations.get(key) ?? 0) !== readGen) return;
      await history.consumeProjection(projection as RoutineProjection, new Set(tasks.map((task) => task.id)));
      if (session === activeSession && connection === active && threads.get(key) === thread && (generations.get(key) ?? 0) === readGen) {
        stamps.set(key, thread.updatedAt);
      }
    }).catch(() => { healthy = false; }).finally(() => {
      if (inFlight.get(key) === entry) inFlight.delete(key);
      workers--;
      pump();
      wakeWaiters();
    });
    entry.promise = promise;
    inFlight.set(key, entry);
    return promise;
  };
  const pump = () => {
    while (connection && workers < 2 && work.size) { // Reads wait for the next connection, which re-queues every thread.
      let picked: [string, ShellThread] | undefined;
      for (const entry of work.entries()) {
        if (!inFlight.has(entry[0])) { picked = entry; break; }
      }
      if (!picked) break;
      const [key, thread] = picked;
      if (!forceFresh.has(key) && stamps.has(key) && stamps.get(key) === thread.updatedAt) {
        work.delete(key);
        continue;
      }
      void readThread(thread);
    }
  };
  const settleThread = async (threadId: string, fallback?: ShellThread): Promise<void> => {
    while (connection) {
      const activeConnection = connection;
      const active = inFlight.get(threadId);
      if (active) {
        await awaitWhileConnected(active.promise, activeConnection);
        continue;
      }
      const thread = threads.get(threadId) ?? fallback;
      if (!thread || (!forceFresh.has(threadId) && !work.has(threadId))) break;
      // Route through pump() so every interactive and background read shares the 2-worker cap.
      if (!work.has(threadId)) work.set(threadId, thread);
      pump();
      const started = inFlight.get(threadId);
      if (started) {
        await awaitWhileConnected(started.promise, activeConnection);
        continue;
      }
      if (!connection || (!work.has(threadId) && !forceFresh.has(threadId))) break;
      await waitForProgress();
    }
  };
  const ensureFreshIfActive = async (taskId: string, threadId: string, projectId?: string | null): Promise<void> => {
    const fallback: ShellThread = { id: threadId, projectId: projectId ?? null, updatedAt: null };
    await settleThread(threadId, fallback);
    if (!connection) return;
    const latest = (await history.latest([taskId]))[taskId];
    if (!latest || !ACTIVE_EXECUTION.has(latest.status)) return;
    // Coalesce onto an already-running or queued fresh read instead of invalidating it.
    if (!inFlight.get(threadId)?.fresh && !forceFresh.has(threadId)) {
      invalidateThread(threadId, fallback);
    }
    await settleThread(threadId, fallback);
  };
  const runBounded = async <T,>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>) => {
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const next = items[cursor++];
        await fn(next);
      }
    }));
  };
  // A new-thread routine has no stored thread id. When its page is opened, read only the handful of
  // threads that changed around its last dispatch, newest first, and stop at the first execution it
  // finds. This is a bounded backfill, not a watcher: the streams above record later runs.
  const scanning = new Set<string>();
  const findRunThread = async (task: RoutineTask): Promise<void> => {
    if (!connection || task.threadId || !task.projectId || scanning.has(task.id)) return;
    scanning.add(task.id);
    try {
      const candidates = recentProjectThreads(task);
      const dispatchSince = task.lastRunAt ? Date.parse(task.lastRunAt) - 5_000 : NaN;
      for (const thread of candidates) {
        if (!connection) break;
        await settleThread(thread.id);
        if (!connection) break;
        if (forceFresh.has(thread.id) || !stamps.has(thread.id) || stamps.get(thread.id) !== thread.updatedAt) {
          work.set(thread.id, thread);
          pump();
          await settleThread(thread.id);
        }
        const rows = (await history.get(task.id)).rows.filter((row) => row.source === 'execution');
        const matched = Number.isFinite(dispatchSince)
          ? rows.some((row) => Date.parse(row.at) >= dispatchSince && (isRoutineRunning(task) || TERMINAL.has(row.status) || row.status === 'passed'))
          : rows.length > 0;
        if (matched) break;
      }
    } finally {
      scanning.delete(task.id);
    }
  };
  const refreshTaskThreads = async (task: RoutineTask): Promise<void> => {
    const reported = reportedRoutineRunStatus(task);
    const expectsTerminal = reported === 'succeeded' || reported === 'failed';
    if (task.threadId) {
      if (expectsTerminal) await ensureFreshIfActive(task.id, task.threadId, task.projectId);
      else await settleThread(task.threadId);
      return;
    }
    const latest = (await history.latest([task.id]))[task.id];
    if (latest?.threadId) {
      if (expectsTerminal) await ensureFreshIfActive(task.id, latest.threadId, task.projectId);
      else await settleThread(latest.threadId);
    }
    await findRunThread(task);
  };
  const ready = async (): Promise<void> => {
    const closeToken = closeCount;
    const client = await bounded(rpc());
    if (closeToken !== closeCount) throw new Error('Routine history closed');
    if (client === connection && taskStream && shellStream) return;
    if (starting) return starting;
    connection = client;
    const startSession = ++session;
    starting = (async () => {
      cancel(taskStream); cancel(shellStream); taskStream = null; shellStream = null;
      stamps.clear(); threads.clear(); work.clear(); generations.clear(); forceFresh.clear(); inFlight.clear();
      wakeDisconnect(); wakeWaiters();
      let resolveTasks!: () => void; const first = new Promise<void>((resolve) => { resolveTasks = resolve; });
      const onTaskEvent = (event: TaskEvent) => {
        if (session !== startSession || !Array.isArray(event?.tasks)) return;
        const previousTasks = new Map(tasks.map((task) => [task.id, task]));
        const snapshot = event.tasks;
        const completedUnbound: RoutineTask[] = [];
        tasks = snapshot;
        for (const task of snapshot) {
          const before = previousTasks.get(task.id);
          if (before && isRoutineRunning(before) && !isRoutineRunning(task)) {
            if (task.threadId) invalidateThread(task.threadId);
            else completedUnbound.push(task);
          }
        }
        pending = pending.catch(() => {}).then(async () => {
          await history.consumeTasks(snapshot);
          if (session !== startSession || !completedUnbound.length) return;
          const latestMap = await history.latest(completedUnbound.map((task) => task.id));
          if (session !== startSession) return;
          for (const task of completedUnbound) {
            const known = latestMap[task.id];
            const dispatchAt = task.lastRunAt ? Date.parse(task.lastRunAt) : NaN;
            const knownCurrent = Boolean(known?.threadId && threads.has(known.threadId)
              && (!Number.isFinite(dispatchAt) || Date.parse(known.at) >= dispatchAt - 5_000));
            if (knownCurrent && known?.threadId) {
              invalidateThread(known.threadId);
            } else {
              for (const thread of recentProjectThreads(task)) invalidateThread(thread.id);
            }
          }
        });
        pending.then(() => { if (session === startSession) healthy = true; resolveTasks(); }, () => { if (session === startSession) healthy = false; resolveTasks(); });
        for (const thread of threads.values()) {
          if (!inFlight.has(thread.id)) enqueue(thread);
        }
      };
      const openedTasks = streams
        ? streams.subscribeTasks(onTaskEvent)
        : client.stream('scheduledTasks.subscribe', {}, onTaskEvent);
      taskStream = openedTasks;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          first,
          openedTasks.done.then(
            () => { throw new Error('Routine task stream ended'); },
            (error) => { throw error; },
          ),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Routine subscription timed out')), timeoutMs); }),
        ]);
      } catch (error) {
        cancel(openedTasks);
        if (taskStream === openedTasks) taskStream = null;
        if (connection === client) connection = null;
        healthy = false;
        throw error;
      } finally { clearTimeout(timer); }
      if (closeToken !== closeCount || session !== startSession || connection !== client) {
        cancel(openedTasks);
        if (taskStream === openedTasks) taskStream = null;
        throw new Error('Routine history closed');
      }
      const onShellEvent = (event: ShellEvent) => {
        if (session !== startSession) return;
        // A project-only enrichment snapshot (no threads) is not the roster: it must not reset it.
        if (isProjectEnrichmentSnapshot(event)) return;
        if (event.kind === 'thread.removed' && typeof event.threadId === 'string') {
          threads.delete(event.threadId);
          stamps.delete(event.threadId);
          work.delete(event.threadId);
          generations.set(event.threadId, (generations.get(event.threadId) ?? 0) + 1);
          forceFresh.delete(event.threadId);
          inFlight.delete(event.threadId);
          return;
        }
        if (event.kind === 'snapshot') {
          if (!Array.isArray(event.snapshot?.threads)) return;
          const list = event.snapshot.threads.filter((thread): thread is ShellThread => Boolean(thread && typeof thread.id === 'string'));
          const nextIds = new Set(list.map((thread) => thread.id));
          for (const key of threads.keys()) if (!nextIds.has(key)) threads.delete(key);
          for (const key of stamps.keys()) if (!nextIds.has(key)) stamps.delete(key);
          for (const key of work.keys()) if (!nextIds.has(key)) work.delete(key);
          for (const key of generations.keys()) if (!nextIds.has(key) && !inFlight.has(key)) generations.delete(key);
          for (const key of forceFresh.keys()) if (!nextIds.has(key) && !inFlight.has(key)) forceFresh.delete(key);
          for (const thread of list) { threads.set(thread.id, thread); enqueue(thread); }
          return;
        }
        if (event.kind === 'thread.updated' && event.thread && typeof event.thread.id === 'string') {
          threads.set(event.thread.id, event.thread);
          enqueue(event.thread);
        }
      };
      const openedShell = streams
        ? streams.subscribeShell(onShellEvent)
        : client.stream('orchestration.subscribeShell', { omitIdleSubagents: true }, onShellEvent);
      shellStream = openedShell;
      const stopped = () => {
        if (session !== startSession || connection !== client) return;
        connection = null; healthy = false;
        const oldTasks = taskStream; const oldShell = shellStream;
        taskStream = null; shellStream = null;
        cancel(oldTasks); cancel(oldShell);
        wakeDisconnect();
        wakeWaiters();
      };
      openedTasks.done.then(stopped, stopped);
      openedShell.done.then(stopped, stopped);
    })().finally(() => { starting = null; });
    return starting;
  };
  return {
    history,
    async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
      if (url.pathname !== '/api/routine-history' && url.pathname !== '/api/routine-history/latest') return false;
      res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store');
      if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(JSON.stringify({ error: 'Use GET' })); return true; }
      if (url.pathname === '/api/routine-history/latest') {
        const ids = (url.searchParams.get('tasks') ?? '').split(',').map((value) => value.trim()).filter(Boolean);
        if (!ids.length || ids.length > 50 || ids.some((taskId) => !ID.test(taskId))) {
          res.writeHead(400); res.end(JSON.stringify({ error: 'Invalid routine IDs' })); return true;
        }
        try {
          if (connection) await pending;
          let latest = await history.latest(ids);
          const hasActive = ids.some((taskId) => Boolean(latest[taskId] && ACTIVE_EXECUTION.has(latest[taskId].status)));
          if (hasActive) {
            await ready().catch(() => {});
            if (connection) await pending;
          }
          if (connection && hasActive) {
            const staleTargets = ids
              .map((taskId) => tasks.find((entry) => entry.id === taskId))
              .filter((target): target is RoutineTask => {
                if (!target) return false;
                const reported = reportedRoutineRunStatus(target);
                const row = latest[target.id];
                return Boolean((reported === 'succeeded' || reported === 'failed') && row && ACTIVE_EXECUTION.has(row.status));
              });
            if (staleTargets.length) {
              await runBounded(staleTargets, 2, (target) => refreshTaskThreads(target));
              latest = await history.latest(ids);
            }
          }
          res.writeHead(200); res.end(safeJson({ tasks: latest }));
        }
        catch { res.writeHead(503); res.end(JSON.stringify({ error: 'Routine history is temporarily unavailable' })); }
        return true;
      }
      const taskId = id(url.searchParams.get('task'));
      if (!taskId) { res.writeHead(400); res.end(JSON.stringify({ error: 'Invalid routine ID' })); return true; }
      try {
        await ready(); await pending;
        const target = tasks.find((task) => task.id === taskId);
        if (!target) { res.writeHead(404); res.end(JSON.stringify({ error: 'Routine not found' })); return true; }
        // Await any in-flight/queued completion refresh for this task (and backfill new-thread runs).
        await refreshTaskThreads(target);
        const result = await history.get(taskId);
        res.writeHead(200); res.end(safeJson({ ...result, observing: healthy }));
      } catch { res.writeHead(503); res.end(JSON.stringify({ error: 'Routine history is temporarily unavailable' })); }
      return true;
    },
    close() {
      closeCount += 1;
      session += 1;
      connection = null;
      healthy = false;
      const oldTasks = taskStream;
      const oldShell = shellStream;
      taskStream = null;
      shellStream = null;
      work.clear();
      generations.clear();
      forceFresh.clear();
      inFlight.clear();
      wakeDisconnect();
      wakeWaiters();
      cancel(oldTasks);
      cancel(oldShell);
    },
  };
}
