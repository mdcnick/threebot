// Routine records and run refs the Bot's details read. Its own module so the core shell, which never
// shows them, doesn't carry them.
import { saveRoutineAlerts, isLocalRoutineTask, loadRoutineRuns, type RoutineRecord, type RoutineRunRef } from "../lib/routineAlerts";
import { reportedRoutineRunStatus } from "../../../shared/routine-status.mts";
import type { ScheduledTask } from "../lib/types";
import { get, set } from "./context";

/** Writes one routine's record and keeps the store in step with what the gateway stored. */
export async function updateRoutineAlerts(taskId: string, patch: { bot?: string | null; alerts?: Partial<Record<"finished" | "failed" | "waiting", boolean>> }): Promise<RoutineRecord> {
  const task = await saveRoutineAlerts(taskId, patch);
  set((s) => ({ routineAlerts: { ...s.routineAlerts, [taskId]: task } }));
  return task;
}

const routineRunReads = new Map<string, Promise<void>>();
/** A request that started later owns the result: an older answer arriving late never wins. */
const routineRunSequences = new Map<string, number>();
const ACTIVE_ROUTINE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
let routineRunSequence = 0;
/** Newest observed run per routine, from the gateway's persisted refs; no T3 projection is opened. */
export async function refreshRoutineRuns(taskIds: string[]): Promise<void> {
  const ids = [...new Set(taskIds)].filter((id) => /^[\w:%.-]{1,600}$/.test(id)).sort();
  if (!ids.length) return;
  const state = get();
  const localId = state.machines?.find((machine) => machine.local)?.environmentId;
  const localTaskOf = (tasks: ScheduledTask[], id: string) => tasks.find((entry) => entry.id === id && isLocalRoutineTask(entry, localId));
  // This gateway only knows its own T3. Another machine's routine, whose id may even match a local
  // one, would be answered with that other machine's runs, so it is never asked here.
  const localIds = ids.filter((id) => Boolean(localTaskOf(state.tasks, id)) || !state.tasks.some((entry) => entry.id === id));
  if (!localIds.length) return;
  const generation = localIds.map((id) => {
    const task = localTaskOf(state.tasks, id);
    return `${id}:${task?.lastRunAt ?? ""}:${task ? reportedRoutineRunStatus(task) ?? "" : ""}`;
  }).join("|");
  const key = `${generation}|${localIds.join("|")}`;
  const pending = routineRunReads.get(key);
  if (pending) return pending;
  const sequence = ++routineRunSequence;
  let read!: Promise<void>;
  const chunks: string[][] = [];
  for (let index = 0; index < localIds.length; index += 20) chunks.push(localIds.slice(index, index + 20));
  read = Promise.all(chunks.map((chunk) => loadRoutineRuns(chunk)))
    .then((results) => set((current) => {
      const routineRuns = { ...current.routineRuns };
      const routineRunsStale = { ...current.routineRunsStale };
      const returned = Object.assign({}, ...results) as Record<string, RoutineRunRef>;
      for (const id of localIds) {
        if ((routineRunSequences.get(id) ?? 0) > sequence) continue;
        routineRunSequences.set(id, sequence);
        const run = returned[id];
        const task = localTaskOf(current.tasks, id);
        const lastRunAt = task?.lastRunAt;
        const since = lastRunAt ? Date.parse(lastRunAt) - 5_000 : null;
        const known = routineRuns[id];
        const reported = task ? reportedRoutineRunStatus(task) : null;
        // Any terminal reported routine status (succeeded or failed, including when T3 omits
        // lastRunInProgress after completion) keeps a lagging active execution ref stale so
        // Details retries until the ledger records a terminal outcome.
        const expectsTerminal = reported === "succeeded" || reported === "failed";
        if (run && (since === null || Date.parse(run.at) >= since)) {
          // The whole ref is replaced at once, including the failure count: same instant is still a
          // different observation when the run, its outcome or its streak changed.
          if (!known || run.at > known.at || (run.at === known.at && (run.runId !== known.runId || run.status !== known.status || run.consecutiveFailures !== known.consecutiveFailures))) routineRuns[id] = run;
          const effective = routineRuns[id] ?? run;
          if (expectsTerminal && ACTIVE_ROUTINE_RUN_STATUSES.has(effective.status)) {
            routineRunsStale[id] = true;
          } else {
            delete routineRunsStale[id];
          }
        } else if (known) {
          routineRunsStale[id] = true;
        }
      }
      return { routineRuns, routineRunsStale };
    }))
    .catch(() => {
      set((current) => {
        const routineRunsStale = { ...current.routineRunsStale };
        for (const id of localIds) if ((routineRunSequences.get(id) ?? 0) <= sequence) routineRunsStale[id] = true;
        return { routineRunsStale };
      });
    })
    .finally(() => { if (routineRunReads.get(key) === read) routineRunReads.delete(key); });
  routineRunReads.set(key, read);
  return read;
}
