import { environmentT3, uuid } from "./t3";
import { botScopedKey } from "./botThreads";
import { tagTask } from "./remoteTasks";
import { ROUTINE_THREAD_PREFIX } from "./routineAlerts";
import { useApp } from "../store";
import type { Bot, ModelSelection, ScheduledTask } from "./types";
import { modelSelectionsEqual } from "./botModel";
import { chatModelFrom, nonempty, record, reportedRoutineRunStatus, string, threadMode, type ThreadMode } from "./routineBasics";
export { chatModelFrom, isRoutineRunning, reportedRoutineRunStatus, routineHistory, threadMode, type RoutineHistoryRow, type ScheduledRunStatusFields, type ThreadMode } from "./routineBasics";
import type { GateTestResult } from "../../../shared/routine-advanced.mts";

/**
 * True when a one-shot routine has already run, disabled itself, and has nothing actionable left
 * (not running/queued, not blocked, not failed, and not needing attention) so the Routines tab
 * can tuck it under the collapsed Completed disclosure.
 */
export function isCompletedOneShotRoutine(
  task: Pick<ScheduledTask, "schedule" | "enabled" | "runCount" | "lastRunAt" | "lastRunStatus" | "lastRunQueued" | "lastRunInProgress" | "blockedByPolicy">,
  options: { actionable?: boolean } = {},
): boolean {
  if (task.schedule.type !== "once" || task.enabled) return false;
  if (!((task.runCount ?? 0) > 0 || Boolean(task.lastRunAt))) return false;
  if (options.actionable || task.blockedByPolicy) return false;
  const reported = reportedRoutineRunStatus(task);
  if (reported === "queued" || reported === "running" || task.lastRunStatus === "failed") return false;
  return true;
}

export const FREQUENT_CONTINUE_MAX_MS = 6 * 60 * 60 * 1000;

/**
 * True when a routine continues its conversation on a short interval (<= 6h), where each run
 * re-reads a growing history and can quietly accumulate token usage over time.
 */
export function isFrequentContinueRoutine(task: Pick<ScheduledTask, "threadId" | "threadMode" | "schedule">): boolean {
  if (threadMode(task) !== "continue" || task.schedule.type !== "interval") return false;
  return typeof task.schedule.everyMs === "number" && Number.isFinite(task.schedule.everyMs) && task.schedule.everyMs > 0 && task.schedule.everyMs <= FREQUENT_CONTINUE_MAX_MS;
}

export type WorkspaceStrategy = { type: "root"; branch?: string } | { type: "existing_worktree"; worktreePath: string; branch?: string } | { type: "worktree"; baseRef: string; branch?: string; startFromOrigin?: boolean };
export type WebhookFilter = { path: string; op: "exists" } | { path: string; op: "equals" | "notEquals" | "startsWith"; value: string } | { path: string; op: "in"; value: string[] };
export type WebhookSchedule = { type: "webhook"; signature: { header: string; encoding: "hex" | "base64"; prefix: string; secret?: string } | null; maxDeliveryAgeMinutes?: number | null; dedupe?: { replayKey?: string; coalesceKey?: string; coalesceWindowSeconds?: number }; filters?: WebhookFilter[] };
export type RoutineSchedule = Exclude<ScheduledTask["schedule"], { type: "webhook" }> | WebhookSchedule;
export type RoutineActor = "user" | "agent" | "system";
export type RoutineCreationSource = "web" | "mobile" | "mcp" | "provider" | "server";
export type RoutineModelRef = { instanceId: string; model: string };
export type RoutineTask = Omit<ScheduledTask, "schedule"> & { schedule: RoutineSchedule; workspaceStrategy: WorkspaceStrategy; modelSelection: ModelSelection; runtimeMode: "approval-required" | "auto-accept-edits" | "full-access" | "auto"; interactionMode: "default" | "plan"; createdBy?: RoutineActor; creationSource?: RoutineCreationSource; lastRunError?: string | null; webhook?: { path: string; url: string | null; hasSecret: boolean }; fallbackModels?: RoutineModelRef[]; gateScript?: string };
export type RoutineInput = Pick<RoutineTask, "title" | "prompt" | "enabled" | "schedule" | "projectId" | "threadId" | "workspaceStrategy" | "modelSelection" | "runtimeMode" | "interactionMode"> & { threadMode?: ThreadMode; id?: string; requireExisting?: boolean; commandId: string; createdBy: RoutineActor; creationSource: RoutineCreationSource; fallbackModels?: RoutineModelRef[]; gateScript?: string | null };
/** Where T3 will run it: the Bot's chat, a conversation of its own, or one it creates on the first (or every) run. */
export type RoutineDestination = "chat" | "own" | "own-pending" | "new-thread";
/** As T3 reads it: servers before thread modes omit it, and their bound tasks continue the conversation. */


function integer(v: unknown, min: number, max = Number.MAX_SAFE_INTEGER) { if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) throw new Error(`Enter a whole number from ${min} to ${max}`); return v; }
function optionalString(v: unknown) { return v === undefined ? undefined : string(v); }
function parseWorkspace(v: unknown): WorkspaceStrategy {
  const s = record(v); const branch = optionalString(s.branch);
  if (s.type === "root") return { type: "root", ...(branch === undefined ? {} : { branch }) };
  if (s.type === "existing_worktree") return { type: s.type, worktreePath: nonempty(s.worktreePath), ...(branch === undefined ? {} : { branch }) };
  if (s.type === "worktree") {
    if (s.startFromOrigin !== undefined && typeof s.startFromOrigin !== "boolean") throw new Error("Invalid workspace strategy");
    return { type: s.type, baseRef: nonempty(s.baseRef), ...(branch === undefined ? {} : { branch }), ...(s.startFromOrigin === undefined ? {} : { startFromOrigin: s.startFromOrigin }) };
  }
  throw new Error("Unsupported workspace strategy; use T3 to edit this routine.");
}
export function parseFilters(value: unknown): WebhookFilter[] {
  if (!Array.isArray(value) || value.length > 16) throw new Error("Filters must be a list of at most 16 rules");
  return value.map((v) => {
    const f = record(v); const path = nonempty(f.path); if (!/^(body|headers|query)(\.|$)/.test(path)) throw new Error("Filter paths must start with body, headers or query");
    if (f.op === "exists") return { path, op: f.op };
    if (f.op === "equals" || f.op === "notEquals" || f.op === "startsWith") return { path, op: f.op, value: string(f.value) };
    if (f.op === "in" && Array.isArray(f.value) && f.value.length) return { path, op: f.op, value: f.value.map((x) => { const s = nonempty(x); if (s !== x || s.includes(",")) throw new Error("Filter list values cannot contain commas or surrounding spaces"); return s; }) };
    throw new Error("Unsupported webhook filter");
  });
}
function template(v: unknown) { const s = string(v); const remainder = s.replace(/\{\{\s*(?:(?:body|headers|query)(?:\.[^{}.\s]+)*|request)\s*\}\}/g, ""); if (s === remainder || /\{\{|\}\}/.test(remainder)) throw new Error("Dedupe keys need a {{body.path}}, {{headers.name}}, {{query.name}} or {{request}} template"); return s; }
export function parseSchedule(value: unknown, editing = false): RoutineSchedule {
  const s = record(value);
  if (s.type === "interval") return { type: s.type, everyMs: integer(s.everyMs, editing ? 1 : 60_000) };
  if (s.type === "fixed_time") {
    const timeOfDay = string(s.timeOfDay); if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(timeOfDay)) throw new Error("Choose a valid time");
    if (s.weekdays !== undefined && !Array.isArray(s.weekdays)) throw new Error("Choose valid weekdays");
    return { type: s.type, timeOfDay, ...(Array.isArray(s.weekdays) ? { weekdays: [...new Set(s.weekdays.map((d) => integer(d, 0, 6)))].sort() } : {}) };
  }
  if (s.type === "once") { const runAt = nonempty(s.runAt); if (!/(Z|[+-]\d{2}:\d{2})$/.test(runAt) || Number.isNaN(Date.parse(runAt))) throw new Error("Choose a valid date and time"); return { type: s.type, runAt }; }
  if (s.type !== "webhook") throw new Error("Unsupported routine trigger");
  let signature: WebhookSchedule["signature"] = null;
  if (s.signature != null) { const sig = record(s.signature); if (sig.encoding !== "hex" && sig.encoding !== "base64") throw new Error("Invalid signature encoding"); signature = { header: nonempty(sig.header), encoding: sig.encoding, prefix: string(sig.prefix), ...(sig.secret === undefined ? {} : { secret: nonempty(sig.secret) }) }; }
  let dedupe: WebhookSchedule["dedupe"];
  if (s.dedupe !== undefined) { const d = record(s.dedupe); dedupe = { ...(d.replayKey === undefined ? {} : { replayKey: template(d.replayKey) }), ...(d.coalesceKey === undefined ? {} : { coalesceKey: template(d.coalesceKey) }), ...(d.coalesceWindowSeconds === undefined ? {} : { coalesceWindowSeconds: integer(d.coalesceWindowSeconds, 10, 3600) }) }; }
  return { type: s.type, signature, ...(s.maxDeliveryAgeMinutes === undefined ? {} : { maxDeliveryAgeMinutes: s.maxDeliveryAgeMinutes === null ? null : integer(s.maxDeliveryAgeMinutes, 1, 1440) }), ...(dedupe === undefined ? {} : { dedupe }), ...(s.filters === undefined ? {} : { filters: parseFilters(s.filters) }) };
}
export function parseRoutineTask(value: unknown): RoutineTask {
  const t = record(value); const m = record(t.modelSelection);
  if (typeof t.enabled !== "boolean" || !(t.threadId === null || typeof t.threadId === "string")) throw new Error("Incomplete routine data");
  if (t.runtimeMode !== "approval-required" && t.runtimeMode !== "auto-accept-edits" && t.runtimeMode !== "full-access" && t.runtimeMode !== "auto") throw new Error("Unsupported routine runtime mode");
  if (t.interactionMode !== "default" && t.interactionMode !== "plan") throw new Error("Unsupported routine interaction mode");
  const options = m.options === undefined ? undefined : Array.isArray(m.options) ? m.options.map((v) => { const o = record(v); if (typeof o.value !== "string" && typeof o.value !== "boolean") throw new Error("Invalid model option"); return { id: nonempty(o.id), value: o.value }; }) : (() => { throw new Error("Invalid model options"); })();
  let webhook: RoutineTask["webhook"];
  if (t.webhook !== undefined) { const w = record(t.webhook); if (typeof w.hasSecret !== "boolean" || !(w.url === null || typeof w.url === "string")) throw new Error("Invalid webhook endpoint"); webhook = { path: string(w.path), url: w.url, hasSecret: w.hasSecret }; }
  if (t.threadMode !== undefined && t.threadMode !== "new_thread" && t.threadMode !== "continue" && t.threadMode !== "fresh_session") throw new Error("Unsupported routine destination; use T3 to edit this routine.");
  const fallbackModels = Array.isArray(t.fallbackModels)
    ? t.fallbackModels.flatMap((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
        const ref = entry as Record<string, unknown>;
        return typeof ref.instanceId === "string" && ref.instanceId.trim() && typeof ref.model === "string" && ref.model.trim()
          ? [{ instanceId: ref.instanceId.trim(), model: ref.model.trim() }]
          : [];
      })
    : undefined;
  const gateScript = typeof t.gateScript === "string" && t.gateScript.trim() ? t.gateScript.trim() : undefined;
  return { id: nonempty(t.id), title: nonempty(t.title), prompt: nonempty(t.prompt), enabled: t.enabled, schedule: parseSchedule(t.schedule, true), projectId: nonempty(t.projectId), threadId: t.threadId, ...(t.threadMode === undefined ? {} : { threadMode: t.threadMode }), workspaceStrategy: parseWorkspace(t.workspaceStrategy), modelSelection: { instanceId: nonempty(m.instanceId), model: nonempty(m.model), ...(options ? { options } : {}) }, runtimeMode: t.runtimeMode, interactionMode: t.interactionMode, ...(webhook ? { webhook } : {}), nextRunAt: t.nextRunAt == null ? null : string(t.nextRunAt), lastRunAt: t.lastRunAt == null ? null : string(t.lastRunAt), lastRunStatus: t.lastRunStatus == null ? null : string(t.lastRunStatus), lastRunError: t.lastRunError == null ? null : string(t.lastRunError), ...(typeof t.lastRunQueued === "boolean" ? { lastRunQueued: t.lastRunQueued } : {}), ...(typeof t.lastRunInProgress === "boolean" ? { lastRunInProgress: t.lastRunInProgress } : {}), runCount: integer(t.runCount, 0), ...(typeof t.blockedByPolicy === "string" && t.blockedByPolicy ? { blockedByPolicy: t.blockedByPolicy } : {}), ...(t.createdBy === "user" || t.createdBy === "agent" || t.createdBy === "system" ? { createdBy: t.createdBy } : {}), ...(t.creationSource === "web" || t.creationSource === "mobile" || t.creationSource === "mcp" || t.creationSource === "provider" || t.creationSource === "server" ? { creationSource: t.creationSource } : {}), ...(fallbackModels === undefined ? {} : { fallbackModels }), ...(gateScript === undefined ? {} : { gateScript }) };
}
export function routineInput({ task, bot, title, prompt, schedule, commandId }: { task?: ScheduledTask; bot: Bot; title: string; prompt: string; schedule: RoutineSchedule; commandId: string }): RoutineInput {
  const existing = task ? parseRoutineTask(task) : null;
  const thread = bot.mainThreadId ? useApp.getState().threads[botScopedKey(bot, bot.mainThreadId)] : undefined;
  const modelSelection = existing?.modelSelection ?? thread?.modelSelection ?? bot.model;
  if (!modelSelection || !bot.projectId) throw new Error("This Bot needs a project and model before creating a routine.");
  // A schedule the routine already runs on is kept as T3 stored it, even when an older T3 accepted a value this form no longer offers.
  const untouched = !!existing && routineScheduleSame(schedule, existing.schedule);
  const parsedSchedule = parseSchedule(schedule, untouched);
  if (parsedSchedule.type === "webhook" && parsedSchedule.signature && !parsedSchedule.signature.secret && !(existing?.schedule.type === "webhook" && existing.webhook?.hasSecret)) throw new Error("Enter a signing secret for HMAC verification.");
  return { ...(existing ? { id: existing.id, requireExisting: true } : {}), commandId, title: nonempty(title), prompt: nonempty(prompt), enabled: existing?.enabled ?? false, schedule: parsedSchedule, projectId: existing?.projectId ?? bot.projectId, threadId: existing ? existing.threadId : bot.mainThreadId, ...(existing?.threadMode === undefined ? {} : { threadMode: existing.threadMode }), workspaceStrategy: existing?.workspaceStrategy ?? { type: "root" }, modelSelection, runtimeMode: existing?.runtimeMode ?? "approval-required", interactionMode: existing?.interactionMode ?? "default", createdBy: existing?.createdBy ?? "user", creationSource: existing?.creationSource ?? "web", ...(existing?.fallbackModels === undefined ? {} : { fallbackModels: existing.fallbackModels }), ...(existing?.gateScript === undefined ? {} : { gateScript: existing.gateScript }) };
}
export function routineDestination(task: Pick<ScheduledTask, "threadId" | "threadMode">, bot: Pick<Bot, "mainThreadId">): RoutineDestination {
  if (threadMode(task) === "new_thread") return "new-thread";
  if (task.threadId === null) return "own-pending";
  return task.threadId === bot.mainThreadId ? "chat" : "own";
}
/**
 * A save that changes one thing and keeps everything else T3 stored, including who created the routine.
 * The schedule is copied as it is unless the patch replaces it, so a routine T3 accepted before this
 * form existed keeps running exactly as it did, and a signature secret never leaves the server.
 */
export function routineSaveInput(task: RoutineTask, patch: { title?: string; prompt?: string; schedule?: RoutineSchedule; modelSelection?: ModelSelection; threadId?: string; threadMode?: ThreadMode; workspaceStrategy?: WorkspaceStrategy; fallbackModels?: RoutineModelRef[]; gateScript?: string | null } = {}): RoutineInput {
  const schedule = patch.schedule === undefined ? task.schedule : routineScheduleSame(patch.schedule, task.schedule) ? task.schedule : parseSchedule(patch.schedule);
  const mode = patch.threadMode ?? task.threadMode;
  const fallbackModels = patch.fallbackModels !== undefined ? patch.fallbackModels : task.fallbackModels;
  const gateScript = patch.gateScript !== undefined
    ? (typeof patch.gateScript === "string" ? (patch.gateScript.trim() || null) : null)
    : task.gateScript;
  return { id: task.id, requireExisting: true, commandId: uuid(), title: patch.title === undefined ? task.title : nonempty(patch.title), prompt: patch.prompt === undefined ? task.prompt : nonempty(patch.prompt), enabled: task.enabled, schedule, projectId: task.projectId, threadId: patch.threadId ?? task.threadId, ...(mode ? { threadMode: mode } : {}), workspaceStrategy: patch.workspaceStrategy ?? task.workspaceStrategy, modelSelection: patch.modelSelection ?? task.modelSelection, runtimeMode: task.runtimeMode, interactionMode: task.interactionMode, createdBy: task.createdBy ?? "user", creationSource: task.creationSource ?? "web", ...(fallbackModels === undefined ? {} : { fallbackModels }), ...(gateScript === undefined ? {} : { gateScript }) };
}
/** What the schedule editor holds: the stored schedule as the form shows it, and an exact copy of a value it does not offer. */
export type RoutineScheduleUnit = "seconds" | "minutes" | "hours" | "days";
export type RoutineScheduleDraft =
  | { type: "interval"; amount: string; unit: RoutineScheduleUnit }
  | { type: "fixed_time"; timeOfDay: string; weekdays: number[] }
  | { type: "once"; local: string };
/** A schedule as either the editor or a task holds it: a webhook carries keys T3 alone knows. */
export type RoutineScheduleInput = ScheduledTask["schedule"];
const UNIT_MS: Record<RoutineScheduleUnit, number> = { seconds: 1_000, minutes: 60_000, hours: 3_600_000, days: 86_400_000 };
const everyDay = [0, 1, 2, 3, 4, 5, 6];
const pad = (value: number) => String(value).padStart(2, "0");
/** An instant on the browser's wall clock, as a `datetime-local` field shows it. */
export function localDateTime(at: string) { const date = new Date(at); if (Number.isNaN(date.getTime())) throw new Error("Choose a valid date and time."); return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`; }
/** An instant as ISO with the browser's offset, so the server reads the wall clock the user picked. */
export function localOffsetIso(date: Date) { const offset = -date.getTimezoneOffset(); const abs = Math.abs(offset); return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:00${offset < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`; }
const clock = (timeOfDay: string) => (timeOfDay.length === 4 ? `0${timeOfDay}` : timeOfDay);
/** The stored schedule in the form's own terms. Throws for a webhook, which has no schedule to edit. */
export function routineScheduleDraft(schedule: RoutineScheduleInput): RoutineScheduleDraft {
  if (schedule.type === "interval") {
    // An inherited interval under a minute keeps its exact value instead of being rounded to one the form offers.
    const unit: RoutineScheduleUnit = schedule.everyMs % UNIT_MS.days === 0 ? "days" : schedule.everyMs % UNIT_MS.hours === 0 ? "hours" : schedule.everyMs % UNIT_MS.minutes === 0 ? "minutes" : "seconds";
    return { type: "interval", amount: String(schedule.everyMs / UNIT_MS[unit]), unit };
  }
  if (schedule.type === "fixed_time") return { type: "fixed_time", timeOfDay: clock(schedule.timeOfDay), weekdays: schedule.weekdays?.length ? [...schedule.weekdays] : [...everyDay] };
  if (schedule.type === "once") return { type: "once", local: localDateTime(schedule.runAt) };
  throw new Error("A webhook routine runs when its sender calls it, so it has no schedule to edit.");
}
/**
 * The form's draft as a schedule. Strict about a new value, exact about one the routine already has,
 * so an inherited interval under a minute, an all-days week or an untouched date stays untouched.
 */
export function routineScheduleFromDraft(draft: RoutineScheduleDraft, stored: RoutineScheduleInput): RoutineSchedule {
  if (draft.type === "interval") {
    // An untouched inherited interval (even sub-second or under a minute) stays exactly as T3 stored it.
    if (stored.type === "interval") {
      const baseline = routineScheduleDraft(stored);
      if (baseline.type === "interval" && baseline.unit === draft.unit && baseline.amount === draft.amount.trim()) return stored;
    }
    const amount = Number(draft.amount.trim());
    if (!/^\d+$/.test(draft.amount.trim()) || !Number.isSafeInteger(amount) || amount < 1) throw new Error("Enter a whole number of at least 1.");
    const everyMs = amount * UNIT_MS[draft.unit];
    if (!Number.isSafeInteger(everyMs)) throw new Error("Enter a whole number of at least 1.");
    if (stored.type === "interval" && stored.everyMs === everyMs) return stored;
    if (everyMs < 60_000) throw new Error("Choose an interval of at least 1 minute.");
    return { type: "interval", everyMs };
  }
  if (draft.type === "fixed_time") {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.timeOfDay)) throw new Error("Choose a valid time.");
    if (!draft.weekdays.length) throw new Error("Choose at least one day.");
    const weekdays = [...new Set(draft.weekdays)].sort((a, b) => a - b);
    return weekdays.length === everyDay.length ? { type: "fixed_time", timeOfDay: draft.timeOfDay } : { type: "fixed_time", timeOfDay: draft.timeOfDay, weekdays };
  }
  if (stored.type === "once" && draft.local === localDateTime(stored.runAt)) return stored;
  const date = draft.local ? new Date(draft.local) : new Date(Number.NaN);
  if (Number.isNaN(date.getTime())) throw new Error("Choose a valid date and time.");
  if (date.getTime() <= Date.now()) throw new Error("Choose a date and time in the future.");
  return { type: "once", runAt: localOffsetIso(date) };
}
/** Whether two schedules say the same thing to T3, including an omitted every-day list and an offset spelling. */
export function routineScheduleSame(left: RoutineScheduleInput, right: RoutineScheduleInput) {
  const key = (schedule: RoutineScheduleInput) => {
    if (schedule.type === "interval") return `interval:${schedule.everyMs}`;
    if (schedule.type === "fixed_time") { const days = schedule.weekdays?.length ? [...new Set(schedule.weekdays)].sort((a, b) => a - b) : everyDay; return `fixed_time:${clock(schedule.timeOfDay)}:${days.length === everyDay.length ? "every" : days.join(",")}`; }
    if (schedule.type === "once") { const at = Date.parse(schedule.runAt); return `once:${Number.isNaN(at) ? schedule.runAt : new Date(at).toISOString()}`; }
    return `webhook:${JSON.stringify(schedule)}`;
  };
  return key(left) === key(right);
}
/** The model a Bot's chat runs on, wherever the block shows it. */
export function chatModelSelection(bot: Bot): ModelSelection | null {
  const state = useApp.getState();
  return chatModelFrom(bot, bot.mainThreadId ? state.threads[botScopedKey(bot, bot.mainThreadId)] : undefined, bot.projectId ? state.projects[botScopedKey(bot, bot.projectId)] : undefined);
}
/**
 * Sets the model this routine runs on. T3 models belong to threads, so picking a model for a routine
 * that shares the Bot's chat moves it to a conversation of its own, created with that model; one that
 * already has its own conversation changes that thread's model. A task T3 will start a thread for
 * only needs its stored selection. Returns null when the pick matches the chat and nothing moved.
 */
export async function setRoutineModel(task: ScheduledTask, bot: Bot, selection: ModelSelection): Promise<RoutineTask | null> {
  const existing = parseRoutineTask(task);
  // The routine's conversation lives on the machine whose T3 owns the routine.
  const client = environmentT3(task.environmentId);
  const destination = routineDestination(existing, bot);
  if (destination === "chat") {
    const chatModel = chatModelSelection(bot);
    if (modelSelectionsEqual(selection, chatModel)) return null;
    if (!bot.projectId) throw new Error("This Bot needs a T3 project before a routine can have its own conversation.");
    // Keep what the routine could do yesterday: a bound run uses the chat's modes, not the task's snapshot.
    const chat = bot.mainThreadId ? useApp.getState().threads[botScopedKey(bot, bot.mainThreadId)] : undefined;
    const runtimeMode = (chat?.runtimeMode as RoutineTask["runtimeMode"] | undefined) ?? existing.runtimeMode;
    const interactionMode = (chat?.interactionMode as RoutineTask["interactionMode"] | undefined) ?? existing.interactionMode;
    // The id marks it as the routine's own conversation, so the chat knows whose runs to report.
    const launched = record(await client.call<unknown>("orchestration.launchThread", { commandId: uuid(), threadId: `${ROUTINE_THREAD_PREFIX}${uuid()}`, projectId: bot.projectId, title: existing.title, modelSelection: selection, runtimeMode, interactionMode, workspaceStrategy: { type: "root" } }));
    const threadId = nonempty(launched.threadId);
    try {
      return await saveThrough(routineSaveInput(existing, { threadId, threadMode: threadMode(existing), workspaceStrategy: { type: "root" }, modelSelection: selection }), task.environmentId);
    } catch (cause) {
      // The routine stayed in the chat; keep the thread this attempt created out of the way.
      await client.dispatch({ type: "thread.archive", threadId }).catch(() => {});
      throw cause;
    }
  }
  if (destination === "own") {
    if (!existing.threadId) throw new Error("This routine has no conversation.");
    await client.dispatch({ type: "thread.model-selection.set", threadId: existing.threadId, modelSelection: selection });
  }
  return saveThrough(routineSaveInput(existing, { modelSelection: selection }), task.environmentId);
}
/**
 * Saves the model a bound routine already runs on as its stored selection. T3 runs it on its conversation's
 * model, so the stored one falls behind when that conversation switches. The conversation is left alone.
 */
export async function saveRoutineModel(task: ScheduledTask, selection: ModelSelection): Promise<RoutineTask> {
  return saveThrough(routineSaveInput(parseRoutineTask(task), { modelSelection: selection }), task.environmentId);
}
/** Moves a routine back into the Bot's chat; its old conversation stays in T3. */
export async function moveRoutineToChat(task: ScheduledTask, bot: Bot): Promise<RoutineTask> {
  const existing = parseRoutineTask(task);
  if (routineDestination(existing, bot) !== "own") throw new Error("This routine already runs in the chat.");
  if (!bot.mainThreadId) throw new Error("This Bot has no conversation yet.");
  return saveThrough(routineSaveInput(existing, { threadId: bot.mainThreadId, threadMode: threadMode(existing), workspaceStrategy: { type: "root" } }), task.environmentId);
}
/** The machine whose T3 owns a routine already in the list; undefined for this machine's, and for one not saved yet. */
const machineOf = (id: string | undefined) => (id ? useApp.getState().tasks.find((t) => t.id === id)?.environmentId : undefined);
/** An id two machines share names two routines: the machine is part of what identifies one. */
function sameTask(left: Pick<ScheduledTask, "id" | "environmentId">, right: Pick<ScheduledTask, "id" | "environmentId">) { return (left.environmentId ?? "") === (right.environmentId ?? "") && left.id === right.id; }
/** T3's answer goes back into the list with the machine it came from, which T3 itself does not name. */
function reconcile(parsed: RoutineTask, environmentId?: string) { const task = tagTask(parsed, environmentId); useApp.setState((s) => ({ tasks: s.tasks.some((t) => sameTask(t, task)) ? s.tasks.map((t) => sameTask(t, task) ? task : t) : [...s.tasks, task] })); return task; }
/** The save itself, always through the machine named: a routine two machines share needs no guessing. */
async function saveThrough(input: RoutineInput, environmentId: string | undefined) { const result = record(await environmentT3(environmentId).call<unknown>("scheduledTasks.upsert", input)); return reconcile(parseRoutineTask(result.task), environmentId); }
/** Saves through the machine that owns the routine: the one named, or the one the list knows for this id. */
export async function saveRoutine(input: RoutineInput, environmentId?: string) { return saveThrough(input, environmentId ?? machineOf(input.id)); }
export type RoutineDetailsPatch = { title?: string; prompt?: string; schedule?: RoutineSchedule; fallbackModels?: RoutineModelRef[]; gateScript?: string | null };
/**
 * Saves one edited field over the version the list holds now, so a change another client made to a
 * different field in the meantime survives. A change to the very field being edited is refused, not
 * overwritten: the caller keeps the draft and says so.
 */
export async function updateRoutineDetails(task: ScheduledTask, patch: RoutineDetailsPatch): Promise<RoutineTask> {
  if (patch.title === undefined && patch.prompt === undefined && patch.schedule === undefined && patch.fallbackModels === undefined && patch.gateScript === undefined) throw new Error("There is nothing to save.");
  const stored = parseRoutineTask(task);
  const latest = useApp.getState().tasks.find((t) => sameTask(t, task)) ?? task;
  const current = parseRoutineTask(latest);
  const conflict = (what: string) => new Error(`This routine’s ${what} changed somewhere else while you were editing. Your draft is still here; review it and save again.`);
  if (patch.title !== undefined && current.title !== stored.title) throw conflict("name");
  if (patch.prompt !== undefined && current.prompt !== stored.prompt) throw conflict("instructions");
  if (patch.schedule !== undefined && !routineScheduleSame(current.schedule, stored.schedule)) throw conflict("schedule");
  if (patch.gateScript !== undefined && (current.gateScript ?? null) !== (stored.gateScript ?? null)) throw conflict("gate script");
  return saveThrough(routineSaveInput(current, patch), latest.environmentId);
}
/** Runs keep posting in the same thread; a fresh session drops the earlier conversation from the model's context. Needs T3's `scheduledTaskThreadModes`. */
export async function changeRoutineFreshSession(task: ScheduledTask, bot: Bot, fresh: boolean) {
  const existing = parseRoutineTask(task);
  if (threadMode(existing) === "new_thread") throw new Error("This routine starts a new conversation each run.");
  return saveThrough({ ...routineInput({ task: existing, bot, title: existing.title, prompt: existing.prompt, schedule: existing.schedule, commandId: uuid() }), threadMode: fresh ? "fresh_session" : "continue" }, task.environmentId);
}
export async function changeRoutineEnabled(task: ScheduledTask, enabled: boolean) { const result = record(await environmentT3(task.environmentId).call<unknown>("scheduledTasks.setEnabled", { id: task.id, enabled })); return reconcile(parseRoutineTask(result.task), task.environmentId); }
export async function testRoutine(task: ScheduledTask) { if (task.schedule.type === "webhook") throw new Error("Webhook routines run when their sender calls the private URL."); const result = record(await environmentT3(task.environmentId).call<unknown>("scheduledTasks.runNow", { id: task.id })); return reconcile(parseRoutineTask(result.task), task.environmentId); }
export async function removeRoutine(task: ScheduledTask) {
  const result = record(await environmentT3(task.environmentId).call<unknown>("scheduledTasks.delete", { id: task.id }));
  if (result.id !== task.id) throw new Error("The server did not confirm deletion");
  useApp.setState((s) => ({ tasks: s.tasks.filter((t) => !sameTask(t, task)) }));
  // This machine's routine may have a chain on the gateway; it goes with the routine.
  if (!task.environmentId) await forgetRoutineChain(task.id);
}
/** Reads the chains this gateway keeps into the store. A failed read keeps what was there. */
export async function loadRoutineChains() {
  try { useApp.setState({ routineChains: await (await import("./routineChains")).gatewayRoutineChains() }); } catch { /* The editor keeps the last known chains. */ }
}
/** Drops a deleted routine's chain from the gateway and the store. */
export async function forgetRoutineChain(taskId: string) {
  await (await import("./routineChains")).deleteGatewayRoutineChain(taskId);
  useApp.setState((s) => {
    if (!(taskId in s.routineChains)) return {};
    const { [taskId]: _gone, ...rest } = s.routineChains;
    return { routineChains: rest };
  });
}
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export function scheduleText(task: Pick<ScheduledTask, "schedule">, zone = "auto") {
  const s = task.schedule;
  if (s.type === "once") return Number.isNaN(Date.parse(s.runAt)) ? "Once" : `Once, ${new Date(s.runAt).toLocaleString([], { timeZone: displayTimezone(zone), dateStyle: "medium", timeStyle: "short" })}`;
  if (s.type === "interval") { for (const [ms, unit] of [[86400000, "day"], [3600000, "hour"], [60000, "minute"], [1000, "second"]] as const) if (s.everyMs % ms === 0) { const n = s.everyMs / ms; return `Every ${n === 1 ? "" : `${n} `}${unit}${n === 1 ? "" : "s"}`; } return `Every ${s.everyMs} ms`; }
  if (s.type === "fixed_time") { const [h, m] = s.timeOfDay.split(":").map(Number); const time = new Date(2000, 0, 1, h, m).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); const days = s.weekdays ?? []; return `${!days.length || days.length === 7 ? "Every day" : days.length === 5 && [1,2,3,4,5].every((d) => days.includes(d)) ? "Weekdays" : days.map((d) => DAYS[d]).join(", ")} at ${time} (server time)`; }
  return "When a webhook is called";
}
export function displayTimezone(value: string) { const zone = value === "auto" || value === "" ? Intl.DateTimeFormat().resolvedOptions().timeZone : value; try { new Intl.DateTimeFormat([], { timeZone: zone }); return zone; } catch { return Intl.DateTimeFormat().resolvedOptions().timeZone; } }
export function routineDate(at: string, zone: string) { return new Date(at).toLocaleString([], { timeZone: displayTimezone(zone), timeZoneName: "short" }); }
export function dispatchStatus(status?: string | null) { return status === "succeeded" ? "Dispatched" : status === "failed" ? "Dispatch failed" : status === "running" ? "Dispatching" : "No dispatch yet"; }
/** The Bot's note lives on this machine only when the machine it runs on is this one. */
export function isLocalBot(bot: Pick<Bot, "activeEnvironmentId" | "environmentId">, machines: { environmentId: string; local: boolean }[] | null | undefined): boolean {
  const activeId = bot.activeEnvironmentId ?? bot.environmentId ?? "local";
  return activeId === "local" || (machines ?? []).some((machine) => machine.local && machine.environmentId === activeId);
}

/** A routine's progress note as the gateway reports it. `too_large` is a state the user can clear, not an error. */
export type RoutineProgressNote =
  | { status: "ok"; routineId: string; progress: string | null; updatedAt: string | null; bytes: number; maxBytes: number }
  | { status: "too_large"; routineId: string; progress: null; updatedAt: string; bytes: number; maxBytes: number };
/** `unsupported` is a gateway from before this feature: the section stays hidden instead of reporting an error. */
export type RoutineProgressRead = ({ available: true } & RoutineProgressNote) | { available: false; reason: "remote" | "ambiguous" | "unsupported" };
export type RoutineProgressClear = { ok: true } | { ok: false; code: "conflict"; updatedAt: string } | { ok: false; code: "running" | "remote" | "ambiguous" | "not_found" };

const progressUrl = (slug: string, routineId: string) => `/api/bots/${encodeURIComponent(slug)}/routines/${encodeURIComponent(routineId)}/progress`;
const count = (v: unknown) => { if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new Error("Invalid progress note"); return v; };

/** Read a routine's note. The signal cancels a response that a newer routine or Bot has made obsolete. */
export async function readRoutineProgress(slug: string, routineId: string, signal?: AbortSignal): Promise<RoutineProgressRead> {
  const response = await fetch(progressUrl(slug, routineId), { signal, cache: "no-store" });
  // An older gateway has no such route, and a Bot or routine this session may no longer see is hidden.
  if (response.status === 404) return { available: false, reason: "unsupported" };
  const r = record(await response.json().catch(() => ({})));
  if (!response.ok) {
    if (response.status === 409 && r.code === "ambiguous") return { available: false, reason: "ambiguous" };
    throw new Error(typeof r.error === "string" ? r.error : "Couldn't load the progress note.");
  }
  if (r.available === false) return { available: false, reason: r.reason === "remote" ? "remote" : "unsupported" };
  if (r.available !== true) throw new Error("Invalid progress note");
  const base = { routineId: nonempty(r.routineId), bytes: count(r.bytes), maxBytes: count(r.maxBytes) };
  if (r.status === "too_large") return { available: true, status: "too_large", ...base, progress: null, updatedAt: r.updatedAt === null ? "" : nonempty(r.updatedAt) };
  if (r.status !== "ok" || !(r.progress === null || typeof r.progress === "string") || !(r.updatedAt === null || typeof r.updatedAt === "string")) throw new Error("Invalid progress note");
  return { available: true, status: "ok", ...base, progress: r.progress, updatedAt: r.updatedAt };
}

/** Clear a routine's note. `expectedUpdatedAt` refuses a save that landed after the user last saw it. */
export async function clearRoutineProgress(slug: string, routineId: string, expectedUpdatedAt?: string | null): Promise<RoutineProgressClear> {
  const response = await fetch(progressUrl(slug, routineId), {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }),
    cache: "no-store",
  });
  if (response.status === 404) return { ok: false, code: "not_found" };
  const r = record(await response.json().catch(() => ({})));
  if (response.ok && r.cleared === true) return { ok: true };
  if (response.status === 409) {
    if (r.code === "conflict" && typeof r.updatedAt === "string") return { ok: false, code: "conflict", updatedAt: r.updatedAt };
    if (r.code === "running" || r.code === "remote" || r.code === "ambiguous") return { ok: false, code: r.code };
  }
  throw new Error(typeof r.error === "string" ? r.error : "Couldn't clear the progress note.");
}

/**
 * Runs a draft gate script once on this machine for one of its routines (the editor's Test gate button).
 * Refusals (another machine, a routine this gateway can't see, a test already running) come back as
 * errors with the gateway's own message.
 */
export async function testRoutineGate(slug: string, routineId: string, script: string, signal?: AbortSignal): Promise<GateTestResult> {
  const response = await fetch(`/api/bots/${encodeURIComponent(slug)}/routines/${encodeURIComponent(routineId)}/test-gate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ script }),
    cache: "no-store",
    signal,
  });
  const r = record(await response.json().catch(() => ({})));
  if (!response.ok) throw new Error(typeof r.error === "string" ? r.error : response.status === 404 ? "This gateway can't test gate scripts yet." : "Couldn't test the gate script.");
  const exitCode = r.exitCode === null || (typeof r.exitCode === "number" && Number.isInteger(r.exitCode)) ? r.exitCode : undefined;
  if (exitCode === undefined || typeof r.timedOut !== "boolean" || typeof r.wouldRun !== "boolean" || typeof r.durationMs !== "number" || typeof r.stdout !== "string" || typeof r.stderr !== "string") {
    throw new Error("Invalid gate test result");
  }
  return {
    exitCode,
    signal: typeof r.signal === "string" ? r.signal : null,
    timedOut: r.timedOut,
    durationMs: Math.max(0, Math.round(r.durationMs)),
    stdout: r.stdout,
    stderr: r.stderr,
    truncated: r.truncated === true,
    wouldRun: r.wouldRun,
    ...(typeof r.error === "string" && r.error ? { error: r.error } : {}),
  };
}

export async function webhookDeliveries(id: string) {
  const result = record(await environmentT3(machineOf(id)).call<unknown>("scheduledTasks.listWebhookDeliveries", { id, acceptAnyOutcome: true }));
  if (!Array.isArray(result.deliveries)) throw new Error("Webhook diagnostics unavailable");
  // Deliberately exclude bodies, query strings, headers, rendered prompts and errors.
  return result.deliveries.map((v) => { const d = record(v); return { id: nonempty(d.id), at: string(d.receivedAt), outcome: string(d.outcome), verified: d.signatureVerified === true }; });
}
export async function copyWebhookUrl(task: ScheduledTask) {
  const endpoint = parseRoutineTask(task).webhook;
  if (!endpoint?.url) throw new Error("T3 has not published a reachable webhook URL. Configure its remote endpoint in T3.");
  await navigator.clipboard.writeText(endpoint.url);
}
export async function rotateWebhookToken(task: ScheduledTask) { const result = record(await environmentT3(task.environmentId).call<unknown>("scheduledTasks.rotateWebhookToken", { id: task.id })); return reconcile(parseRoutineTask(result.task), task.environmentId); }
