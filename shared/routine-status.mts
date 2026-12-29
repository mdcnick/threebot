// T3 Code PR #56811: ScheduledTask carries optional `lastRunInProgress?: boolean` alongside
// `lastRunQueued?: boolean`. While a dispatched turn is still running, `lastRunStatus` is
// `"succeeded"` and `lastRunInProgress` is `true`; queued dispatches take precedence over
// in-progress so both server and web match T3's `reportedScheduledRunStatus` exactly.

export type ScheduledRunStatusFields = {
  lastRunStatus?: string | null;
  lastRunQueued?: boolean;
  lastRunInProgress?: boolean;
};

/**
 * Matches T3 Code's `reportedScheduledRunStatus`:
 * - Any `lastRunStatus` other than `"succeeded"` passes through verbatim.
 * - Otherwise `lastRunQueued === true` reports `"queued"`.
 * - Otherwise `lastRunInProgress === true` reports `"running"`.
 * - Otherwise reports `"succeeded"`.
 */
export function reportedRoutineRunStatus(task: ScheduledRunStatusFields): string | null | undefined {
  return task.lastRunStatus !== "succeeded"
    ? task.lastRunStatus
    : task.lastRunQueued === true
      ? "queued"
      : task.lastRunInProgress === true
        ? "running"
        : "succeeded";
}

/** True when T3 reports the routine as running (dispatching or triggered turn in progress). */
export function isRoutineRunning(task: ScheduledRunStatusFields): boolean {
  return reportedRoutineRunStatus(task) === "running";
}
