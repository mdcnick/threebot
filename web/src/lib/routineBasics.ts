// The routine helpers the core shell uses (the chat's routine lines and model, routine reports): kept apart
// from routines.ts, whose editing, scheduling and webhook code only loads with the routine views.
import { validFailureCount } from "./routineAlerts";
import type { Bot, ModelSelection, ProjectShell, ScheduledTask, ThreadShell } from "./types";
export { isRoutineRunning, reportedRoutineRunStatus, type ScheduledRunStatusFields } from "../../../shared/routine-status.mts";

export type ThreadMode = NonNullable<ScheduledTask["threadMode"]>;
export function threadMode(task: Pick<ScheduledTask, "threadId" | "threadMode">): ThreadMode { return task.threadMode ?? (task.threadId === null ? "new_thread" : "continue"); }
export const record = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Incomplete routine data; reconnect before editing.");
  return Object.fromEntries(Object.entries(v));
};
export const string = (v: unknown): string => { if (typeof v !== "string") throw new Error("Invalid routine field"); return v; };
export const nonempty = (v: unknown): string => { const s = string(v).trim(); if (!s) throw new Error("A value is required"); return s; };
export function chatModelFrom(bot: Bot, thread: ThreadShell | undefined, project: ProjectShell | undefined): ModelSelection | null {
  return thread?.modelSelection ?? project?.defaultModelSelection ?? bot.model ?? null;
}
export type RoutineHistoryRow = { id: string; taskId: string; at: string; status: string; trigger: string; threadId: string | null; runId: string | null; source: "execution" | "dispatch" | "delivery" };
export async function routineHistory(id: string, signal: AbortSignal): Promise<{ rows: RoutineHistoryRow[]; observingSince: string; incomplete: boolean; observing: boolean; consecutiveFailures?: number }> {
  const response = await fetch(`/api/routine-history?task=${encodeURIComponent(id)}`, { signal, cache: "no-store" });
  if (!response.ok) throw new Error(response.status === 404 ? "Recorded history is not available on this gateway yet." : "Couldn't read recorded history");
  const r = record(await response.json());
  if (!Array.isArray(r.rows) || typeof r.incomplete !== "boolean") throw new Error("Invalid routine history");
  // The gateway counts its own rows; a gateway that predates the count leaves the field out.
  const consecutiveFailures = validFailureCount(r.consecutiveFailures);
  return { observingSince: string(r.observingSince), incomplete: r.incomplete, observing: r.observing === true, ...(consecutiveFailures === undefined ? {} : { consecutiveFailures }), rows: r.rows.map((v) => { const row = record(v); if (row.source !== "execution" && row.source !== "dispatch" && row.source !== "delivery") throw new Error("Invalid history source"); return { id: nonempty(row.id), taskId: nonempty(row.taskId), at: string(row.at), status: string(row.status), trigger: string(row.trigger), threadId: row.threadId === null ? null : string(row.threadId), runId: row.runId === null ? null : string(row.runId), source: row.source }; }) };
}
