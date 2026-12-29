import { useEffect, useId, useRef, useState } from "react";
import clsx from "clsx";
import { ArrowLeft, ChevronRight, Clock, Pencil, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
import { ModelLabel, ModelPicker, modelDisplayName, savedModelNote } from "../ModelPicker";
import { IconButton, Pill, Switch } from "../ui";
import { openDialog, selectThread, toast, useApp } from "../../store";
import { updateRoutineAlerts } from "../../store/routineRuns";
import type { Bot, ModelSelection, ScheduledTask } from "../../lib/types";
import { pushDeviceStatus, type PushDeviceStatus } from "../../lib/push";
import "../routines.css";
import { anyAlert, effectiveAlerts, isLocalRoutineTask, observedFailureStreak, REPEATED_FAILURE_THRESHOLD, routineOwner, routinePlace } from "../../lib/routineAlerts";
import { changeRoutineEnabled, changeRoutineFreshSession, chatModelFrom, clearRoutineProgress, copyWebhookUrl, displayTimezone, isCompletedOneShotRoutine, isFrequentContinueRoutine, isLocalBot, isRoutineRunning, localDateTime, moveRoutineToChat, forgetRoutineChain, loadRoutineChains, readRoutineProgress, removeRoutine, reportedRoutineRunStatus, routineDate, routineDestination, routineHistory, routineScheduleDraft, routineScheduleFromDraft, routineScheduleSame, saveRoutineModel, scheduleText, setRoutineModel, testRoutine, testRoutineGate, threadMode, updateRoutineDetails, type RoutineProgressNote, type RoutineSchedule, type RoutineScheduleDraft, type RoutineScheduleInput, type RoutineScheduleUnit } from "../../lib/routines";
import { modelSelectionsEqual } from "../../lib/botModel";
import { shellWithCard } from "../../lib/t3Cards";
import { threadKey } from "../../lib/t3";
import { useScopedModelLabelData } from "../../lib/useModelPickerData";
import { noteEnvironmentFeature, noteFeature, useEnvironmentFeature, useT3Features } from "../../lib/t3Extensions";
import { RichMarkdown } from "../RichMarkdown";
import { checkRoutineAdvanced, RoutineAdvancedFields, type RoutineAdvanced } from "../RoutineAdvancedFields";
import type { RoutineModelRef } from "../../../../shared/routine-advanced.mts";
import { saveGatewayRoutineChain } from "../../lib/routineChains";
import { RoutineFailoverLine } from "../ModelFailoverNotice";
import { StarterRoutineDialog } from "../StarterRoutineDialog";
import { routineReadyBots } from "../../lib/starterRoutines";
import { RoutineHandoffBadge, RoutineHandoffsSection } from "../RoutineHandoffs";
import { useRoutineHandoffs, type RoutineHandoff } from "../../lib/routineHandoffs";
import { useT } from "../../i18n";

export function DetailsSection({ title, children, action, headingRef, headingTabIndex }: { title: string; children: React.ReactNode; action?: React.ReactNode; headingRef?: React.Ref<HTMLDivElement>; headingTabIndex?: number }) {
  return (
    <div className="mb-5">
      <div ref={headingRef} tabIndex={headingTabIndex} className="mb-1.5 flex items-center rounded px-1 text-[12.5px] text-muted outline-none focus-visible:ring-2 focus-visible:ring-fg/40">
        {title && <h3 className="font-medium">{title}</h3>}
        {action && <span className="ml-auto">{action}</span>}
      </div>
      {children}
    </div>
  );
}

export function DetailsRoutinesTab({
  bot,
  tasks,
  onOpenRoutine,
  onCreate,
  routinesOnly,
}: {
  bot: Bot;
  tasks: ScheduledTask[];
  onOpenRoutine: (id: string) => void;
  onCreate: () => void;
  routinesOnly: boolean;
}) {
  const t = useT();
  // One read for every row's handoff badge; nothing is shown until a routine has handed something off.
  const handoffs = useRoutineHandoffs(tasks.length ? { bot: bot.slug } : null, tasks.map((task) => task.lastRunAt ?? "").join("|")).data?.handoffs;
  const tasksLoaded = useApp((s) => s.tasksLoaded);
  const [starterOpen, setStarterOpen] = useState(false);
  const [completedOpen, setCompletedOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState("");
  const clearingRef = useRef(false);
  const completedListId = useId();
  const starterReady = useApp((s) => routineReadyBots({ [bot.slug]: bot }, s.machines).length > 0);
  const machines = useApp((s) => s.machines);
  const routineRuns = useApp((s) => s.routineRuns);
  const routineRunsStale = useApp((s) => s.routineRunsStale);
  const threads = useApp((s) => s.threads);
  const threadData = useApp((s) => s.threadData);
  const previews = useApp((s) => s.previews);
  const localEnvId = machines?.find((machine) => machine.local)?.environmentId;

  useEffect(() => {
    setCompletedOpen(false);
    setConfirmClear(false);
    setClearError("");
  }, [bot.slug]);

  const activeTasks: ScheduledTask[] = [];
  const completedTasks: ScheduledTask[] = [];
  for (const task of tasks) {
    const local = isLocalRoutineTask(task, localEnvId);
    const knownRun = local ? routineRuns[task.id] : undefined;
    const stale = routineRunsStale[task.id] === true;
    const thread = shellWithCard({ threads, threadData, previews }, knownRun?.threadId ?? task.threadId);
    const knownAt = knownRun ? Date.parse(knownRun.at) : NaN;
    const dispatchAt = task.lastRunAt ? Date.parse(task.lastRunAt) : NaN;
    const knownRunCurrent = !!knownRun && (!Number.isFinite(dispatchAt) || !Number.isFinite(knownAt) || knownAt >= dispatchAt - 5_000);
    const currentRun = local && !stale && knownRunCurrent && !!thread?.latestRunId && thread.latestRunId === knownRun.runId;
    const needsAttention = currentRun && !!thread?.pendingRuntimeRequest && !thread.archivedAt;
    const runFailed = currentRun && (thread?.activityRunStatus ?? thread?.status) === "failed";
    const streak = observedFailureStreak({ task, runRef: knownRun, stale, local, thread });
    const actionable = needsAttention || runFailed || streak >= REPEATED_FAILURE_THRESHOLD;
    if (isCompletedOneShotRoutine(task, { actionable })) completedTasks.push(task);
    else activeTasks.push(task);
  }

  useEffect(() => {
    if (completedTasks.length === 0) {
      setConfirmClear(false);
      setCompletedOpen(false);
    }
  }, [completedTasks.length]);

  const clearCompleted = async () => {
    if (clearingRef.current || completedTasks.length === 0) return;
    clearingRef.current = true;
    setClearing(true);
    setClearError("");
    const snapshot = [...completedTasks];
    let firstError = "";
    try {
      for (const task of snapshot) {
        try { await removeRoutine(task); }
        catch (cause) { if (!firstError) firstError = cause instanceof Error ? cause.message : t("bots.routines.clearCompletedError"); }
      }
      if (firstError) setClearError(firstError);
      else { setConfirmClear(false); setCompletedOpen(false); }
    } finally {
      clearingRef.current = false;
      setClearing(false);
    }
  };

  return (
    <div className={routinesOnly ? "" : "routine-section"}>
      {starterOpen && <StarterRoutineDialog initialBot={bot.slug} title="Start a routine" onClose={() => setStarterOpen(false)} />}
      <DetailsSection
        title={routinesOnly ? "" : t("bots.routines.title")}
        action={
          <button
            onClick={onCreate}
            disabled={!bot.projectId}
            aria-label={t("bots.routines.newAria")}
            className={clsx("flex min-h-9 items-center gap-1 rounded-lg px-1 text-fg enabled:hover:bg-hover disabled:opacity-40 pointer-coarse:min-h-11", !routinesOnly && "-my-1.5")}
          >
            <Plus size={14} aria-hidden="true" /> {t("common.new")}
          </button>
        }
      >
        {tasks.length === 0 && !tasksLoaded ? (
          <div role="status" className="rounded-2xl bg-card px-3.5 py-3 text-[13px] text-muted">{t("common.loading")}</div>
        ) : tasks.length === 0 ? (
          <div className={clsx("rounded-2xl px-3.5 py-3 leading-relaxed text-muted", routinesOnly ? "flex min-h-[calc(100dvh-322px)] flex-col items-center justify-center gap-4 text-center text-[18px]" : "bg-card text-[13px]")}>
            <span>Routines are recurring tasks this Bot runs on a schedule. Ask it in chat to set one up, or start from a ready-made one.</span>
            {starterReady && (
              <button type="button" data-starter-routines="" onClick={() => setStarterOpen(true)}
                className={clsx("inline-flex min-h-9 items-center gap-1.5 rounded-full bg-pill-soft px-3 pointer-coarse:min-h-11 text-[12.5px] font-medium text-fg hover:bg-active", !routinesOnly && "mt-2")}>
                <Clock size={13} aria-hidden="true" />Pick a starter routine
              </button>
            )}
          </div>
        ) : (
          <>
            {activeTasks.length > 0 && (
              <div className="overflow-hidden rounded-2xl bg-card" data-active-routines="">
                {activeTasks.map((task) => <RoutineRow key={task.id} task={task} onOpen={() => onOpenRoutine(task.id)} handoffs={handoffs} botSlug={bot.slug} />)}
              </div>
            )}
            {completedTasks.length > 0 && (
              <div className={activeTasks.length > 0 ? "mt-3" : undefined} data-completed-routines="">
                <div className="flex items-center gap-2 px-1">
                  <button
                    type="button"
                    aria-expanded={completedOpen}
                    aria-controls={completedListId}
                    onClick={() => setCompletedOpen((open) => !open)}
                    className="flex min-h-9 items-center gap-1.5 rounded-md px-1 text-[12.5px] text-muted hover:text-fg focus-visible:outline-2 focus-visible:outline-fg pointer-coarse:min-h-11"
                  >
                    <ChevronRight size={14} aria-hidden="true" className={clsx("shrink-0 transition-transform", completedOpen && "rotate-90")} />
                    <span>{t("bots.routines.completedDisclosure", { count: completedTasks.length })}</span>
                  </button>
                  <button
                    type="button"
                    disabled={clearing}
                    onClick={() => { setClearError(""); setConfirmClear((open) => !open); }}
                    className="ml-auto min-h-9 px-1.5 text-[12px] text-muted hover:text-fg disabled:opacity-40 pointer-coarse:min-h-11"
                  >
                    {t("bots.routines.clearCompleted")}
                  </button>
                </div>
                {confirmClear && (
                  <div className="mt-1.5 rounded-xl bg-elevated px-3 py-2 text-[12.5px]">
                    <p>{t("bots.routines.clearCompletedConfirm", { count: completedTasks.length })}</p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <Pill variant="soft" disabled={clearing} onClick={() => setConfirmClear(false)}>{t("common.cancel")}</Pill>
                      <Pill variant="danger" disabled={clearing} onClick={() => void clearCompleted()}>{t("bots.routines.clearCompletedAction")}</Pill>
                    </div>
                  </div>
                )}
                {clearError && <p role="alert" className="mt-1.5 px-1 text-[12px] text-danger">{clearError}</p>}
                {completedOpen && (
                  <div id={completedListId} className="mt-1.5 overflow-hidden rounded-2xl bg-card">
                    {completedTasks.map((task) => <RoutineRow key={task.id} task={task} completed onOpen={() => onOpenRoutine(task.id)} handoffs={handoffs} botSlug={bot.slug} />)}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </DetailsSection>
    </div>
  );
}

export function RoutineRow({ task, completed = false, onOpen, handoffs, botSlug }: { task: ScheduledTask; /** Listed as a finished one-shot, which T3 turned off itself: nobody paused it. */ completed?: boolean; onOpen: () => void; handoffs?: readonly RoutineHandoff[]; botSlug?: string }) {
  const t = useT();
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [error, setError] = useState("");
  const timezone = useApp((s) => s.settings?.timezone ?? "");
  const machines = useApp((s) => s.machines);
  // A routine on another machine has no rows in this gateway's history; its id may even be a local one.
  const local = isLocalRoutineTask(task, machines?.find((machine) => machine.local)?.environmentId);
  const runRef = useApp((s) => s.routineRuns[task.id]);
  const stale = useApp((s) => s.routineRunsStale[task.id] === true);
  const knownRun = local ? runRef : undefined;
  // The conversation that produced the verified run wins over a task that was just moved to
  // another thread: a waiting run A must still be visible while task.threadId already points at B.
  const thread = useApp((s) => shellWithCard(s, knownRun?.threadId ?? task.threadId));
  // Only the run we observed for this dispatch counts: a manual turn or an earlier dispatch in the
  // same conversation must not be labelled as this run's attention or failure.
  const knownAt = knownRun ? Date.parse(knownRun.at) : NaN;
  const dispatchAt = task.lastRunAt ? Date.parse(task.lastRunAt) : NaN;
  const knownRunCurrent = !!knownRun && (!Number.isFinite(dispatchAt) || !Number.isFinite(knownAt) || knownAt >= dispatchAt - 5_000);
  const currentRun = local && !stale && knownRunCurrent && !!thread?.latestRunId && thread.latestRunId === knownRun.runId;
  const needsAttention = currentRun && !!thread?.pendingRuntimeRequest && !thread.archivedAt;
  const streak = observedFailureStreak({ task, runRef: knownRun, stale, local, thread });
  // T3's own dispatch record travels with the task, wherever it lives; the live run and the streak do not.
  const reportedStatus = reportedRoutineRunStatus(task);
  const queued = reportedStatus === "queued";
  const running = reportedStatus === "running";
  const active = queued || running;
  const dispatchFailed = task.lastRunStatus === "failed";
  const failed = dispatchFailed || (!active && currentRun && (thread?.activityRunStatus ?? thread?.status) === "failed");
  // Stale execution evidence does not hide a live active state or a direct T3 dispatch failure.
  const showStale = stale && !!knownRun && !active && !dispatchFailed;
  // One line, most specific first: a verified wait on the current run comes first, then stale
  // run evidence when idle, then policy/pause, then live queued/running state, then failures.
  const stateText = needsAttention ? t("bots.routines.statusNeedsAttention")
    : showStale ? t("bots.routines.runStateUnavailable")
      : task.blockedByPolicy ? t("common.blocked")
        : completed ? t("bots.routines.statusCompleted")
          : !task.enabled ? t("common.paused")
            : active ? (queued ? t("chat.outbox.queued") : t("projects.status.running"))
              : streak >= REPEATED_FAILURE_THRESHOLD ? t("bots.routines.failureStreak", { count: streak })
                : failed ? t("bots.routines.statusFailed")
                  : "";
  const showingFailure = !needsAttention && !showStale && !task.blockedByPolicy && task.enabled && !active && (streak >= REPEATED_FAILURE_THRESHOLD || failed);
  const stateTone = needsAttention ? "text-attention" : showingFailure ? "text-danger" : "text-muted";
  const toggle = async (enabled: boolean) => {
    if (busy.current) return;
    busy.current = true;
    setPending(true); setError("");
    try { await changeRoutineEnabled(task, enabled); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Couldn't update this routine"); }
    finally { busy.current = false; setPending(false); }
  };
  return <div className="border-b border-line last:border-0">
    <div className="details-routine-row flex items-center gap-3 px-3.5 py-2">
      <button type="button" onClick={onOpen} className="group min-h-11 min-w-0 flex-1 rounded-lg text-left focus-visible:outline-2 focus-visible:outline-fg">
        <span className="block truncate text-[13.5px] group-hover:underline">{task.title}</span>
        <span className={clsx("block text-[12px]", stateTone)}>{stateText && `${stateText} · `}{scheduleText(task, timezone)}</span>
        {handoffs && botSlug && <RoutineHandoffBadge handoffs={handoffs} routineId={task.id} botSlug={botSlug} />}
      </button>
      <span className={pending ? "opacity-50" : ""}><Switch checked={task.enabled} disabled={pending} busy={pending} onChange={(v) => void toggle(v)} label={`Routine enabled: ${task.title}`} /></span>
    </div>
    {error && <p role="alert" className="px-3.5 pb-2 text-[12px] text-danger">{error}</p>}
  </div>;
}

type RoutineEditor = "title" | "instruction" | "schedule" | "advanced" | null;

/**
 * A routine's advanced options. Its fallback chain is T3's when T3 keeps one on the task, else the one the
 * gateway keeps for this machine's routines (`gatewayChain`) while T3 Code doesn't store chains itself.
 */
function routineAdvancedOf(task: ScheduledTask, gatewayChain?: readonly RoutineModelRef[]): RoutineAdvanced {
  const native = Array.isArray(task.fallbackModels) ? task.fallbackModels : [];
  return {
    fallbackModels: native.length ? native : [...(gatewayChain ?? [])],
    gateScript: typeof task.gateScript === "string" && task.gateScript.trim() ? task.gateScript.trim() : null,
  };
}

function sameRoutineAdvanced(a: RoutineAdvanced, b: RoutineAdvanced): boolean {
  const gateA = a.gateScript?.trim() || null;
  const gateB = b.gateScript?.trim() || null;
  return gateA === gateB
    && a.fallbackModels.length === b.fallbackModels.length
    && a.fallbackModels.every((item, idx) => item.instanceId === b.fallbackModels[idx]?.instanceId && item.model === b.fallbackModels[idx]?.model);
}
const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const SCHEDULE_KINDS = [{ type: "interval", label: "Every" }, { type: "fixed_time", label: "Daily & weekly" }, { type: "once", label: "Once" }] as const;
const UNIT_LABELS: Record<RoutineScheduleUnit, string> = { seconds: "Seconds", minutes: "Minutes", hours: "Hours", days: "Days" };
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

/** The draft as T3 would store it, or why it cannot be stored yet: a form still being typed is not an error shown on open. */
function asSchedule(draft: RoutineScheduleDraft, stored: RoutineScheduleInput): { schedule: RoutineSchedule } | { error: string } {
  try { return { schedule: routineScheduleFromDraft(draft, stored) }; }
  catch (cause) { return { error: cause instanceof Error ? cause.message : "Choose a valid schedule." }; }
}

/** A draft of another kind, starting from what the stored schedule already says where that still makes sense. */
function scheduleKindDraft(type: RoutineScheduleDraft["type"], stored: RoutineScheduleInput): RoutineScheduleDraft {
  const current = routineScheduleDraft(stored);
  if (current.type === type) return current;
  if (type === "interval") return { type, amount: "1", unit: "hours" };
  if (type === "fixed_time") return { type, timeOfDay: current.type === "fixed_time" ? current.timeOfDay : "09:00", weekdays: current.type === "fixed_time" ? current.weekdays : [...EVERY_DAY] };
  return { type, local: localDateTime(new Date(Date.now() + 3_600_000).toISOString()) };
}

/** The one question an editor asks before a draft is thrown away; its buttons are its own, so Escape keeps it open. */
function DiscardChanges({ boxRef, busy, onKeep, onDiscard }: { boxRef: React.Ref<HTMLDivElement>; busy: boolean; onKeep: () => void; onDiscard: () => void }) {
  return <div ref={boxRef} className="mt-2 rounded-xl bg-elevated px-3 py-2 text-[12.5px]">
    <p>Discard changes?</p>
    <div className="mt-2 flex flex-wrap gap-2"><Pill variant="soft" onClick={onKeep}>Keep editing</Pill><Pill variant="danger" disabled={busy} onClick={onDiscard}>Discard</Pill></div>
  </div>;
}

/** How much of a long error the card shows before asking: enough to recognise it, never a wall of text. */
function errorPreview(error: string): string | null {
  const lines = error.split("\n");
  if (error.length <= 260 && lines.length <= 4) return null;
  let preview = lines.slice(0, 4).join("\n").slice(0, 260);
  const space = preview.lastIndexOf(" ");
  if (space > preview.length / 2) preview = preview.slice(0, space);
  return `${preview.trimEnd()}…`;
}

export function RoutineDetail({ bot, task, onBack, onEdit, leaveRef }: { bot: Bot; task: ScheduledTask; onBack: () => void; onEdit: () => void; leaveRef?: { current: ((next: () => void) => void) | null } }) {
  const t = useT();
  const [confirm, setConfirm] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const busy = useRef(false);
  const [error, setError] = useState("");
  // A failure from the model control is shown in that card, next to the control that can retry it.
  const [errorAt, setErrorAt] = useState<"page" | "card">("page");
  const [confirmBack, setConfirmBack] = useState(false);
  // One field at a time is edited in place; its draft lives here so a failed save keeps it.
  const [editor, setEditor] = useState<RoutineEditor>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [promptDraft, setPromptDraft] = useState("");
  const [scheduleDraft, setScheduleDraft] = useState<RoutineScheduleDraft | null>(null);
  const [advancedDraft, setAdvancedDraft] = useState<RoutineAdvanced>(() => routineAdvancedOf(task));
  const [editError, setEditError] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const afterDiscard = useRef<(() => void) | null>(null);
  const focusAfter = useRef<RoutineEditor>(null);
  const refocusEditor = useRef(false);
  // Snapshot of the routine when an editor opened, so an external edit to the same field is detected even after React re-renders.
  const openedTask = useRef<ScheduledTask | null>(null);
  // The advanced options as the editor opened them: the baseline a save compares against.
  const openedAdvanced = useRef<RoutineAdvanced | null>(null);
  const editIds = useId();
  const titleField = useRef<HTMLInputElement>(null);
  const promptField = useRef<HTMLTextAreaElement>(null);
  const scheduleFields = useRef<HTMLFieldSetElement>(null);
  const advancedBox = useRef<HTMLDivElement>(null);
  const titleAction = useRef<HTMLButtonElement>(null);
  const instructionAction = useRef<HTMLButtonElement>(null);
  const scheduleAction = useRef<HTMLButtonElement>(null);
  const advancedAction = useRef<HTMLButtonElement>(null);
  const discardBox = useRef<HTMLDivElement>(null);
  const { features: t3Features } = useT3Features();
  const runtimeGateScripts = useApp((s) => s.runtimeFeatures.scheduledTaskGateScripts === true);
  const machines = useApp((s) => s.machines);
  const localMachine = machines?.find((machine) => machine.local);
  // The gateway here only knows this machine's T3, so another machine's routine has no rows to read.
  const local = isLocalRoutineTask(task, localMachine?.environmentId);
  const ownerEnvId = local ? undefined : task.environmentId;
  const ownerMachine = local ? localMachine : machines?.find((machine) => machine.environmentId === task.environmentId);
  const remoteGateState = useEnvironmentFeature(ownerEnvId, "routineGateScript");
  // T3 Code keeps fallback chains itself once it says so; until then this gateway keeps them for its own
  // machine's routines and runs them (server/model-failover.mts). Another machine's routine needs its T3.
  // A chain the gateway kept before T3 could is still shown and still runs while T3's own is empty;
  // the next save moves it to T3.
  const nativeFallbacks = t3Features.routineFallbackModels === "supported";
  const gatewayFallbacks = local && !nativeFallbacks;
  const gatewayChain = useApp((s) => (local ? s.routineChains[task.id] : undefined));
  const advancedOf = (value: ScheduledTask) => routineAdvancedOf(value, local ? gatewayChain : undefined);
  useEffect(() => { if (local) void loadRoutineChains(); }, [local, task.id]);
  // Chains that arrive after the editor opened fill a draft nobody has touched yet, so a save never
  // mistakes "not loaded" for "removed".
  useEffect(() => {
    if (editor !== "advanced" || !openedAdvanced.current || !sameRoutineAdvanced(advancedDraft, openedAdvanced.current)) return;
    const next = routineAdvancedOf(openedTask.current ?? task, local ? gatewayChain : undefined);
    if (sameRoutineAdvanced(next, openedAdvanced.current)) return;
    openedAdvanced.current = next;
    setAdvancedDraft(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a newly loaded chain re-seeds the draft
  }, [gatewayChain]);
  const existingAdvanced = advancedOf(task);
  const isWebhook = task.schedule.type === "webhook";
  const showFallbacks = nativeFallbacks || gatewayFallbacks || existingAdvanced.fallbackModels.length > 0;
  const gateSupported = local
    ? (t3Features.routineGateScript === "supported" || (t3Features.routineGateScript !== "unsupported" && (runtimeGateScripts || localMachine?.scheduledTaskGateScripts === true)))
    : (remoteGateState === "supported" || (remoteGateState !== "unsupported" && ownerMachine?.scheduledTaskGateScripts === true));
  const showGate = !isWebhook && (gateSupported || Boolean(existingAdvanced.gateScript));
  const showAdvanced = showFallbacks || showGate || editor === "advanced";
  const timezone = displayTimezone(useApp((s) => s.settings?.timezone ?? ""));
  // Older T3 versions keep every bound routine in the same conversation and ignore a mode.
  const modes = useApp((s) => s.runtimeFeatures.scheduledTaskThreadModes);
  const mode = threadMode(task);
  const destination = routineDestination(task, bot);
  const ownThreadId = destination === "own" ? task.threadId : null;
  const scoped = (threadId: string) => threadKey({ threadId, environmentId: ownerEnvId });
  const ownThread = useApp((s) => (ownThreadId ? s.threads[scoped(ownThreadId)] : undefined));
  const chatThread = useApp((s) => (bot.mainThreadId ? s.threads[scoped(bot.mainThreadId)] : undefined));
  const project = useApp((s) => (bot.projectId ? s.projects[scoped(bot.projectId)] : undefined));
  const chatModel = chatModelFrom(bot, chatThread, project);
  // Watched: this screen edits the routine's fallback models, which come from its own machine.
  const modelData = useScopedModelLabelData({ environmentId: ownerEnvId, watch: true });
  const { providers } = modelData;
  const bots = useApp((s) => s.bots);
  const records = useApp((s) => s.routineAlerts);
  const owner = routineOwner(task, Object.values(bots), records);
  const ambiguous = owner.kind === "ambiguous";
  const nameOf = (selection: ModelSelection | null | undefined) => modelDisplayName(selection, providers) || "its model";
  const model = destination === "own" ? ownThread?.modelSelection ?? task.modelSelection ?? null : destination === "chat" ? chatModel : task.modelSelection ?? null;
  // A run in progress owns the thread until it ends; moving the routine then is a change nobody asked for.
  const running = isRoutineRunning(task);
  const runRef = useApp((s) => s.routineRuns[task.id]);
  const runStale = useApp((s) => s.routineRunsStale[task.id] === true);
  const knownRun = local ? runRef : undefined;
  const runThread = useApp((s) => shellWithCard(s, knownRun ? knownRun.threadId : null));
  const streak = observedFailureStreak({ task, runRef: knownRun, stale: runStale, local, thread: runThread });
  const lastRunError = task.lastRunError?.trim() ?? "";
  const knownAt = knownRun ? Date.parse(knownRun.at) : NaN;
  const dispatchAt = task.lastRunAt ? Date.parse(task.lastRunAt) : NaN;
  const knownRunCurrent = !!knownRun && (!Number.isFinite(dispatchAt) || !Number.isFinite(knownAt) || knownAt >= dispatchAt - 5_000);
  const runFailed = task.lastRunStatus === "failed" || (knownRunCurrent && !runStale && !!runThread?.latestRunId && runThread.latestRunId === knownRun.runId && (runThread.activityRunStatus ?? runThread.status) === "failed");
  const repeated = streak >= REPEATED_FAILURE_THRESHOLD;
  const showFailure = repeated || (!!lastRunError && (runFailed || running));
  // The conversation that produced the observed run, else the routine's own once it has run.
  const conversation = knownRun && !runStale ? knownRun.threadId : destination === "own" && ownThread?.latestRunId ? task.threadId : null;
  const [recoveryError, setRecoveryError] = useState("");
  // The model this card changed the routine to, until it runs or something else changes it.
  const [changedTo, setChangedTo] = useState<ModelSelection | null>(null);
  const [errorExpanded, setErrorExpanded] = useState(false);
  const failureHeadingId = useId();
  const identity = `${bot.slug}|${task.id}|${task.environmentId ?? ""}`;
  // The identity this instance is showing *now*: a save that outlives a move between routines is not applied.
  const liveIdentity = useRef(identity);
  liveIdentity.current = identity;
  // Our own save updates `task.modelSelection`; this marks that a live change is not an outside one.
  const changingTo = useRef<ModelSelection | null>(null);
  const movingFromCard = useRef(false);
  const picker = useRef<HTMLButtonElement>(null);
  const modelAction = useRef<HTMLButtonElement>(null);
  const backAction = useRef<HTMLButtonElement>(null);
  const confirmBox = useRef<HTMLDivElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const runNowAction = useRef<HTMLButtonElement>(null);
  const cardAction = useRef<HTMLButtonElement>(null);
  const historyHeading = useRef<HTMLDivElement>(null);
  const previousDestination = useRef(destination);
  const busyBlock = pending === "model" || pending === "move" || pending === "back" || pending === "fresh";
  // The region is mounted empty: a node that appears already filled is not announced by every reader.
  const announce = (text: string) => {
    const node = status.current;
    if (!node) return;
    node.textContent = "";
    window.setTimeout(() => { if (status.current === node) node.textContent = text; }, 20);
  };
  // A confirmation belongs to the routine it was made for.
  useEffect(() => { setChangedTo(null); setRecoveryError(""); setErrorExpanded(false); movingFromCard.current = false; }, [bot.slug, task.id, task.environmentId]);
  // A change made elsewhere ends the confirmation; our own save is marked first, so it is not undone by the update it caused.
  useEffect(() => {
    if (!changedTo || changingTo.current !== null) return;
    if (!modelSelectionsEqual(task.modelSelection, changedTo)) setChangedTo(null);
  }, [changedTo, task.modelSelection]);
  // Moving the routine replaces the control that had focus; send it to the control that appears once the change settles.
  useEffect(() => {
    if (previousDestination.current === destination) return;
    // The control it lands on is disabled while the change is still in flight.
    if (pending !== null) return;
    previousDestination.current = destination;
    if (movingFromCard.current) {
      // A recovery here answered a failure in this card: the next step is here, not further down the page.
      movingFromCard.current = false;
      [runNowAction.current, cardAction.current, picker.current].find((node) => node && !node.disabled)?.focus();
      return;
    }
    (destination === "own" ? picker : modelAction).current?.focus();
  }, [destination, pending]);
  useEffect(() => {
    if (!confirmBack) return;
    confirmBox.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [confirmBack]);
  // The draft the form holds right now, as T3 would store it; a draft that is not a schedule yet counts as changed.
  const draftSchedule = editor === "schedule" && scheduleDraft && task.schedule.type !== "webhook" ? asSchedule(scheduleDraft, task.schedule) : null;
  const scheduleDirty = !!draftSchedule && (!("schedule" in draftSchedule) || !routineScheduleSame(draftSchedule.schedule, task.schedule));
  const advancedDirty = editor === "advanced" && !sameRoutineAdvanced(advancedDraft, openedAdvanced.current ?? advancedOf(task));
  const dirty = editor === "title" ? titleDraft.trim() !== task.title : editor === "instruction" ? promptDraft.trim() !== task.prompt : editor === "advanced" ? advancedDirty : scheduleDirty;
  const focusEditor = (which: RoutineEditor) => {
    if (which === "title") { titleField.current?.focus(); titleField.current?.select(); }
    else if (which === "instruction") promptField.current?.focus();
    else if (which === "schedule") scheduleFields.current?.querySelector<HTMLElement>("input")?.focus();
    else if (which === "advanced") advancedBox.current?.querySelector<HTMLElement>("button,select,textarea,input")?.focus();
  };
  const startEditor = (next: Exclude<RoutineEditor, null>) => {
    setEditError(""); setDiscarding(false); afterDiscard.current = null; focusAfter.current = null;
    openedTask.current = task;
    if (next === "title") setTitleDraft(task.title);
    if (next === "instruction") setPromptDraft(task.prompt);
    if (next === "schedule" && task.schedule.type !== "webhook") setScheduleDraft(routineScheduleDraft(task.schedule));
    if (next === "advanced") { const opened = advancedOf(task); openedAdvanced.current = opened; setAdvancedDraft(opened); }
    setEditor(next);
  };
  // Opening another field goes through the same question as leaving: nothing typed is thrown away.
  const openEditor = (next: Exclude<RoutineEditor, null>) => {
    if (editor === next) return;
    if (editor) requestClose(() => startEditor(next)); else startEditor(next);
  };
  // Nothing left behind: opening another field, Cancel, Escape or Back either goes or asks about the draft.
  const requestClose = (next?: () => void) => {
    if (savingEdit) return;
    if (!dirty) { setEditor(null); setEditError(""); setDiscarding(false); afterDiscard.current = null; focusAfter.current = editor; next?.(); return; }
    afterDiscard.current = next ?? null;
    setDiscarding(true);
  };
  const keepEditing = () => {
    setDiscarding(false); afterDiscard.current = null;
    focusEditor(editor);
  };
  const discardChanges = () => {
    const next = afterDiscard.current;
    afterDiscard.current = null; setDiscarding(false); setEditError("");
    if (next) { setEditor(null); next(); return; }
    focusAfter.current = editor;
    setEditor(null);
  };
  const saveEdit = async () => {
    if (busy.current || !editor) return;
    setEditError("");
    const title = editor === "title" ? titleDraft : undefined;
    const prompt = editor === "instruction" ? promptDraft : undefined;
    let schedule: RoutineSchedule | undefined;
    if (editor === "schedule") {
      if (!scheduleDraft) return;
      const next = asSchedule(scheduleDraft, task.schedule);
      if (!("schedule" in next)) { setEditError(next.error); focusEditor("schedule"); return; }
      schedule = next.schedule;
    }
    let advancedPatch: { fallbackModels?: RoutineAdvanced["fallbackModels"]; gateScript?: RoutineAdvanced["gateScript"] } | undefined;
    if (editor === "advanced") {
      const checked = checkRoutineAdvanced(advancedDraft, providers, model ? { instanceId: model.instanceId, model: model.model } : null);
      if (checked.errors.length > 0) { setEditError(checked.errors[0]); focusEditor("advanced"); return; }
      const baselineAdvanced = openedAdvanced.current ?? advancedOf(openedTask.current ?? task);
      const fallbacksChanged = checked.value.fallbackModels.length !== baselineAdvanced.fallbackModels.length
        || checked.value.fallbackModels.some((item, idx) => item.instanceId !== baselineAdvanced.fallbackModels[idx]?.instanceId || item.model !== baselineAdvanced.fallbackModels[idx]?.model);
      const gateChanged = showGate && checked.value.gateScript !== baselineAdvanced.gateScript;
      if (!fallbacksChanged && !gateChanged) {
        setAdvancedDraft(baselineAdvanced);
        openedTask.current = null;
        setDiscarding(false); afterDiscard.current = null;
        focusAfter.current = editor;
        setEditor(null);
        return;
      }
      advancedPatch = {
        ...(fallbacksChanged ? { fallbackModels: checked.value.fallbackModels } : {}),
        ...(gateChanged ? { gateScript: checked.value.gateScript } : {}),
      };
    }
    if (title !== undefined && !title.trim()) { setEditError("Enter a routine name."); titleField.current?.focus(); return; }
    if (prompt !== undefined && !prompt.trim()) { setEditError("Enter the routine’s instructions."); promptField.current?.focus(); return; }
    busy.current = true; setSavingEdit(true);
    try {
      const baseline = openedTask.current ?? task;
      // This gateway keeps the chain while T3 doesn't: it is saved there, and only the rest goes to T3.
      const { fallbackModels: chainPatch, ...t3Advanced } = advancedPatch ?? {};
      const chainOnGateway = gatewayFallbacks && chainPatch !== undefined;
      let storedChain = local ? gatewayChain : undefined;
      if (chainOnGateway) {
        storedChain = await saveGatewayRoutineChain(task.id, chainPatch);
        const chain = storedChain;
        useApp.setState((s) => ({ routineChains: { ...s.routineChains, [task.id]: chain } }));
      }
      const t3Patch = { ...(title === undefined ? {} : { title }), ...(prompt === undefined ? {} : { prompt }), ...(schedule === undefined ? {} : { schedule }), ...(chainOnGateway ? t3Advanced : advancedPatch ?? {}) };
      // Only the chain changed: T3's task is untouched, so it stays as shown.
      const saved = Object.keys(t3Patch).length > 0 ? await updateRoutineDetails(baseline, t3Patch) : task;
      if (advancedPatch && !chainOnGateway) {
        const persisted = routineAdvancedOf(saved);
        // T3 has the chain now: the gateway's older copy would otherwise run next to it.
        if (local && chainPatch !== undefined && gatewayChain?.length && (chainPatch.length === 0 || persisted.fallbackModels.length > 0)) {
          await forgetRoutineChain(task.id).then(() => { storedChain = undefined; }, () => {});
        }
        const droppedFallbacks = (advancedPatch.fallbackModels?.length ?? 0) > 0 && persisted.fallbackModels.length === 0;
        const droppedGate = Boolean(advancedPatch.gateScript) && !persisted.gateScript;
        if (droppedFallbacks || droppedGate) {
          if (droppedFallbacks) noteFeature("routineFallbackModels", "unsupported");
          if (droppedGate) {
            if (ownerEnvId) noteEnvironmentFeature(ownerEnvId, "routineGateScript", "unsupported");
            else noteFeature("routineGateScript", "unsupported");
          }
          setEditError("This T3 Code version didn't save those advanced routine options. Update T3 Code to use fallback models or gate scripts.");
          refocusEditor.current = true;
          return;
        }
      }
      setTitleDraft(saved.title); setPromptDraft(saved.prompt);
      if (saved.schedule.type !== "webhook") setScheduleDraft(routineScheduleDraft(saved.schedule));
      setAdvancedDraft(routineAdvancedOf(saved, storedChain));
      openedTask.current = null; openedAdvanced.current = null;
      setDiscarding(false); afterDiscard.current = null;
      focusAfter.current = editor;
      setEditor(null);
      announce(editor === "title" ? "Title updated." : editor === "instruction" ? "Instructions updated." : editor === "advanced" ? "Advanced options updated." : "Schedule updated.");
    } catch (cause) {
      // Advance the baseline to the latest version in the store so a second Save after reviewing a conflict goes through.
      openedTask.current = useApp.getState().tasks.find((t) => t.id === task.id && (t.environmentId ?? "") === (task.environmentId ?? "")) ?? task;
      if (editor === "advanced") openedAdvanced.current = routineAdvancedOf(openedTask.current, local ? useApp.getState().routineChains[task.id] : undefined);
      setEditError(cause instanceof Error ? cause.message : "Couldn't save this change.");
      refocusEditor.current = true;
    } finally { busy.current = false; setSavingEdit(false); }
  };
  // Escape belongs to the field being edited before the app's own shortcuts, and a dialog on top keeps its own.
  useEffect(() => {
    if (!editor) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.repeat || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"]')) return;
      event.preventDefault();
      event.stopPropagation();
      if (discarding) keepEditing(); else requestClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  useEffect(() => { if (editor) focusEditor(editor); }, [editor]);
  useEffect(() => {
    if (!savingEdit && editor && refocusEditor.current) {
      refocusEditor.current = false;
      focusEditor(editor);
    }
  }, [savingEdit, editor]);
  useEffect(() => { if (discarding) discardBox.current?.querySelector<HTMLButtonElement>("button")?.focus(); }, [discarding]);
  // Closing an editor unmounts the control that had focus; it goes back to the action that opens it.
  useEffect(() => {
    if (editor || !focusAfter.current) return;
    const target = focusAfter.current === "title" ? titleAction : focusAfter.current === "instruction" ? instructionAction : focusAfter.current === "advanced" ? advancedAction : scheduleAction;
    focusAfter.current = null;
    target.current?.focus();
  }, [editor]);
  // Back and Hide details from the panel header belong to this page while a field is open here.
  useEffect(() => {
    if (!leaveRef) return;
    leaveRef.current = (next) => requestClose(next);
    return () => { leaveRef.current = null; };
  });
  const action = async (label: string, work: () => Promise<unknown>) => {
    if (busy.current) return;
    busy.current = true;
    setPending(label); setError(""); setErrorAt(label === "model" ? "card" : "page");
    try { await work(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Couldn't update this routine"); }
    finally { busy.current = false; setPending(null); }
  };
  // In the chat, the chat owns the model: the move needs its own step, and the sheet asks for it.
  const chooseModel = (selection: ModelSelection) => {
    if (destination === "chat") return;
    void action("model", async () => {
      await setRoutineModel(task, bot, selection);
      announce(`Model set to ${nameOf(selection)}.`);
    });
  };
  // The conversation decides what runs; picking its model again brings a stored selection that fell behind up to date.
  // Until that conversation has loaded, `model` is only a fallback and proves nothing.
  const runningModel = (destination === "own" ? ownThread : destination === "chat" ? chatThread : undefined)?.modelSelection;
  const savedNote = savedModelNote(task.modelSelection, runningModel, modelData, t);
  const repickModel = runningModel && savedNote ? () => void action("model", async () => {
    await saveRoutineModel(task, runningModel);
    announce(`Model set to ${nameOf(runningModel)}.`);
  }) : undefined;
  // The sheet owns this step: it stays open, with the pick, until the move really worked.
  const moveOut = async (selection: ModelSelection, recovering = false) => {
    if (busy.current) throw new Error("Another change is already in progress.");
    busy.current = true;
    setPending("move"); setError(""); setRecoveryError("");
    if (recovering) { changingTo.current = selection; movingFromCard.current = true; }
    try {
      const saved = await setRoutineModel(task, bot, selection);
      if (recovering && saved) noteModelChanged(selection);
      announce(`Moved to its own conversation on ${nameOf(selection)}.`);
    } catch (cause) {
      // Nothing moved, so the next destination change is not this card's.
      movingFromCard.current = false;
      throw cause;
    } finally { busy.current = false; setPending(null); changingTo.current = null; }
  };
  const moveBack = () => {
    void action("back", async () => {
      await moveRoutineToChat(task, bot);
      setConfirmBack(false);
      announce("Back in the chat. Its old conversation is still open.");
    });
  };
  // Only a save that really landed for this routine, with no move to another routine in between, is a confirmation.
  const noteModelChanged = (selection: ModelSelection) => {
    if (liveIdentity.current !== identity) return false;
    const stored = useApp.getState().tasks.find((entry) => entry.id === task.id && (entry.environmentId ?? "local") === (task.environmentId ?? "local"));
    if (!stored || !modelSelectionsEqual(stored.modelSelection, selection)) return false;
    setChangedTo(selection);
    return true;
  };
  // Same guard as the page's actions, with its own message: it belongs beside the failure it answers.
  const recovery = async (work: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    setPending("recover"); setRecoveryError("");
    try { await work(); }
    catch (cause) { setRecoveryError(cause instanceof Error ? cause.message : "Couldn't update this routine"); }
    finally { busy.current = false; setPending(null); }
  };
  // A different model is the first thing to try; it never runs the routine, so the test stays an explicit step.
  const tryAnotherModel = (selection: ModelSelection) => {
    if (destination === "chat") return;
    void recovery(async () => {
      changingTo.current = selection;
      try {
        const saved = await setRoutineModel(task, bot, selection);
        if (saved && noteModelChanged(selection)) announce(`Model set to ${nameOf(selection)}.`);
      } finally { changingTo.current = null; }
    });
  };
  // One handler for both Test buttons: the card adds a confirmation, nothing else.
  const runTest = () => action("test", async () => {
    await testRoutine(task);
    setChangedTo(null);
    if (destination === "own" && task.threadId) toast("Test run started in its own conversation.", { href: "#", label: "Open", open: () => selectThread(bot, task.threadId!) });
    else if (destination !== "chat") toast("Test run started in a new thread.");
  });
  const viewHistory = () => {
    const node = historyHeading.current;
    if (!node) return;
    const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (typeof node.scrollIntoView === "function") node.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
    node.focus({ preventScroll: true });
  };
  const destinationNote = destination === "chat"
    ? `Runs with the model of ${bot.name}’s chat. Change it there and this routine follows.`
    : destination === "own"
      ? !ownThread?.latestRunId
        ? `Runs on ${nameOf(model)} in its own conversation. Nothing there until the first run.`
        : ownThread.archivedAt
          ? `Runs on ${nameOf(model)} in its own conversation.`
          : `Runs on ${nameOf(model)} in its own conversation. ${bot.name}’s chat gets a one-line summary.`
      : destination === "own-pending"
        ? "The first run starts its own conversation with this model."
        : (task.runCount ?? 0) > 0
          ? `Each run starts a new thread with this model. ${bot.name}’s chat gets a one-line summary.`
          : "Each run starts a new thread with this model.";
  const frequentContinue = isFrequentContinueRoutine(task);
  const freshNote = mode === "fresh_session"
    ? destination === "chat"
      ? `Each run starts a fresh session instead of re-reading the whole chat. ${bot.name} keeps its memory and files, and your next message carries on from the run.`
      : "Each run starts a fresh session instead of re-reading the earlier runs."
    : frequentContinue
      ? "Each run re-reads the conversation. Frequent runs can use more tokens over time. Start fresh each run to limit this."
      : destination === "chat"
        ? "Each run continues the conversation, re-reading the chat so far."
        : "Each run continues the conversation, re-reading the earlier runs.";
  // A routine T3 accepted with a sub-minute or non-minute interval keeps its exact seconds unit in the form instead of being rounded.
  const intervalUnits: RoutineScheduleUnit[] = (scheduleDraft?.type === "interval" && scheduleDraft.unit === "seconds") || (task.schedule.type === "interval" && task.schedule.everyMs % 60_000 !== 0) ? ["minutes", "hours", "days", "seconds"] : ["minutes", "hours", "days"];
  const weekdayNote = !scheduleDraft || scheduleDraft.type !== "fixed_time" ? "" : scheduleDraft.weekdays.length === EVERY_DAY.length ? "Every day" : scheduleDraft.weekdays.length === 0 ? "Choose at least one day." : scheduleDraft.weekdays.slice().sort((a, b) => a - b).map((day) => WEEKDAY_LONG[day]).join(", ");
  const editorFooter = (centered = false) => <>
    <div className={clsx("mt-2 flex flex-wrap gap-2", centered && "justify-center")}><Pill disabled={savingEdit || discarding} onClick={() => void saveEdit()}>{savingEdit ? "Saving…" : "Save"}</Pill><Pill variant="soft" disabled={savingEdit} onClick={() => requestClose()}>Cancel</Pill></div>
    {discarding && <DiscardChanges boxRef={discardBox} busy={savingEdit} onKeep={keepEditing} onDiscard={discardChanges} />}
    {editError && <p role="alert" id={`${editIds}-error`} className="mt-2 break-words text-[12px] text-danger">{editError}</p>}
    {running && <p className="mt-2 text-[12px] text-muted">Changes apply to future runs.</p>}
  </>;
  return <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-4 pb-6">
    <div className="routine-detail-back mb-3 flex items-center gap-2"><IconButton onClick={() => requestClose(onBack)} aria-label="Back to routines"><ArrowLeft size={16} /></IconButton><span className="text-[14px] font-medium">Routine</span></div>
    <div className="mb-4 flex flex-col items-center gap-2 pt-2 text-center"><span className="grid size-12 place-items-center rounded-2xl bg-card text-muted"><Clock size={20} /></span>{editor === "title" ? <div className="w-full" aria-busy={savingEdit || undefined}>
      <input ref={titleField} disabled={savingEdit} aria-label="Routine name" aria-invalid={editError ? true : undefined} aria-describedby={editError ? `${editIds}-error` : undefined} value={titleDraft} onChange={(event) => { setTitleDraft(event.target.value); setEditError(""); }} onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void saveEdit(); } }} className="w-full rounded-xl bg-card px-3 py-2 text-center text-[16px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-accent" />
      {editorFooter(true)}
    </div> : <button ref={titleAction} type="button" aria-label="Edit title" onClick={() => openEditor("title")} className="flex max-w-full items-center gap-1.5 rounded-lg px-2 text-[16px] font-medium hover:bg-hover"><span className="[overflow-wrap:anywhere]">{task.title}</span><Pencil size={12} aria-hidden="true" className="mt-0.5 shrink-0 text-muted" /></button>}<div className="text-[13px] text-muted">{!task.enabled && "Paused · "}{scheduleText(task, timezone)}</div></div>
    <div className="mb-5 flex flex-wrap justify-center gap-2">
      <Pill variant="soft" disabled={!!pending || savingEdit} onClick={() => void action("state", () => changeRoutineEnabled(task, !task.enabled))}>{pending === "state" ? "Saving…" : task.enabled ? "Pause" : "Resume"}</Pill>
      <Pill variant="soft" disabled={!!pending || savingEdit} onClick={() => requestClose(onEdit)}>Edit in chat</Pill>
      {task.schedule.type !== "webhook" && <Pill disabled={!!pending || savingEdit || running} onClick={() => void runTest()}><Play size={12} fill="currentColor" />{pending === "test" || running ? "Running…" : "Test"}</Pill>}
    </div>
    {error && errorAt === "page" && <p role="alert" id="routine-error" className="mb-4 break-words text-[13px] text-danger">{error}</p>}
    {task.blockedByPolicy && <p role="status" className="mb-4 break-words rounded-2xl bg-card px-3.5 py-3 text-[13px]">This routine can’t run: {task.blockedByPolicy}</p>}
    {ambiguous && <div className="mb-4 rounded-2xl bg-card px-3.5 py-3 text-[13px]">
      <p className="text-muted">Bot association unavailable. This project is shared, so nothing proves which Bot owns this routine.</p>
      <button type="button" disabled={!!pending} onClick={() => void action("link", async () => { await updateRoutineAlerts(task.id, { bot: bot.slug }); announce(`Linked to ${bot.name}.`); })} className="mt-1 flex min-h-10 items-center text-fg hover:underline disabled:text-muted disabled:hover:no-underline max-sm:min-h-11">{pending === "link" ? "Linking…" : `Link it to ${bot.name}`}</button>
    </div>}
    {(showFailure || changedTo) && <section aria-labelledby={failureHeadingId} className="mb-4 rounded-2xl bg-card px-3.5 py-3 text-[13px]">
      <h3 id={failureHeadingId} className={clsx("font-medium", showFailure ? "text-danger" : "text-fg")}>
        {repeated ? `${streak} observed runs failed in a row` : showFailure ? running ? "Previous run failed" : "Last run failed" : "Model updated"}
      </h3>
      {repeated && <p className="mt-0.5 text-[12px] text-muted">Some history may be missing.</p>}
      {showFailure && lastRunError && <>
        <p className="mt-1 whitespace-pre-wrap text-[12px] text-muted [overflow-wrap:anywhere]">{errorExpanded ? lastRunError : errorPreview(lastRunError) ?? lastRunError}</p>
        {errorPreview(lastRunError) && <button type="button" aria-expanded={errorExpanded} onClick={() => setErrorExpanded((open) => !open)} className="mt-1 flex min-h-10 items-center text-[12px] text-fg hover:underline max-sm:min-h-11">{errorExpanded ? "Show less" : "Show full error"}</button>}
      </>}
      {showFailure && ((repeated && !ambiguous) || local || !!conversation) && <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {repeated && !ambiguous && <ModelPicker environmentId={ownerEnvId} value={model} onChange={tryAnotherModel} title="Model for this routine" note={`A different model answers the next run. ${bot.name}’s chat keeps its model.`} trigger={(open) => <Pill variant="soft" ref={cardAction} onClick={open} disabled={running || busyBlock || !!pending || savingEdit} aria-haspopup="dialog" className="max-sm:min-h-11">Try another model</Pill>} confirmStep={destination === "chat" ? {
          title: "Move this routine to its own conversation?",
          describe: () => <>Future runs answer in the routine’s own conversation. {bot.name}’s chat gets a one-line summary and keeps its model.</>,
          actionLabel: "Move routine",
          busyLabel: "Moving…",
          unavailable: running ? "A run is in progress. You can move it when the run finishes." : undefined,
          onConfirm: (selection: ModelSelection) => moveOut(selection, true),
        } : undefined} />}
        {local && <Pill variant="soft" onClick={viewHistory} className="max-sm:min-h-11">View history</Pill>}
        {conversation && <Pill variant="soft" onClick={() => selectThread(bot, conversation)} className="max-sm:min-h-11">Open conversation</Pill>}
      </div>}
      {recoveryError && <p role="alert" className="mt-2 break-words text-[12px] text-danger">{recoveryError}</p>}
      {changedTo && <div className="mt-2.5 border-t border-line pt-2.5">
        {task.schedule.type === "webhook"
          ? <p className="text-[12px] text-muted">Model changed. The next webhook request will run this routine.</p>
          : <>
            <p className="text-[12px] text-muted">Model changed. Run a test now?{!task.enabled && " Test runs even while paused."}</p>
            <Pill ref={runNowAction} className="mt-2 max-sm:min-h-11" disabled={running || !!pending || savingEdit || !!task.blockedByPolicy} onClick={() => void runTest()}>Run now</Pill>
          </>}
      </div>}
    </section>}
    <DetailsSection title="Instruction" action={editor === "instruction" ? undefined : <button ref={instructionAction} type="button" aria-label="Edit instruction" onClick={() => openEditor("instruction")} className="flex min-h-9 items-center gap-1 text-fg hover:underline max-sm:min-h-11"><Pencil size={12} aria-hidden="true" /> Edit</button>}>{editor === "instruction" ? <div className="rounded-2xl bg-card px-3.5 py-3" aria-busy={savingEdit || undefined}>
      <textarea ref={promptField} disabled={savingEdit} aria-label="Routine instructions" aria-invalid={editError ? true : undefined} aria-describedby={editError ? `${editIds}-error` : undefined} value={promptDraft} onChange={(event) => { setPromptDraft(event.target.value); setEditError(""); }} rows={4} className="min-h-[104px] w-full resize-y bg-transparent text-[13.5px] leading-relaxed outline-none" />
      {editorFooter()}
    </div> : <div className="whitespace-pre-wrap break-words rounded-2xl bg-card px-3.5 py-3 text-[13.5px]">{task.prompt}</div>}</DetailsSection>
    <DetailsSection title="When to run" action={editor === "schedule" || task.schedule.type === "webhook" ? undefined : <button ref={scheduleAction} type="button" aria-label="Edit schedule" onClick={() => openEditor("schedule")} className="flex min-h-9 items-center gap-1 text-fg hover:underline max-sm:min-h-11"><Pencil size={12} aria-hidden="true" /> Edit</button>}>{editor === "schedule" && scheduleDraft ? <div className="rounded-2xl bg-card px-3.5 py-3 text-[13px]" aria-busy={savingEdit || undefined}>
      <fieldset ref={scheduleFields} disabled={savingEdit} className="min-w-0" aria-describedby={editError ? `${editIds}-error` : undefined}>
        <legend className="mb-1.5 text-[12px] text-muted">Schedule</legend>
        <div className="flex flex-col">{SCHEDULE_KINDS.map((kind) => <label key={kind.type} className="flex min-h-11 cursor-pointer items-center gap-2 max-sm:min-h-11"><input type="radio" disabled={savingEdit} name={`${editIds}-kind`} className="size-4 accent-[var(--accent)]" checked={scheduleDraft.type === kind.type} onChange={() => { setScheduleDraft(scheduleKindDraft(kind.type, task.schedule)); setEditError(""); }} /><span>{kind.label}</span></label>)}</div>
      </fieldset>
      {scheduleDraft.type === "interval" && <div className="mt-2 flex items-center gap-2">
        <input type="number" disabled={savingEdit} inputMode="numeric" min={1} step={1} aria-label="How often" aria-invalid={editError ? true : undefined} aria-describedby={editError ? `${editIds}-error` : undefined} value={scheduleDraft.amount} onChange={(event) => { setScheduleDraft({ ...scheduleDraft, amount: event.target.value }); setEditError(""); }} className="min-h-11 w-20 rounded-xl bg-elevated px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-accent max-sm:min-h-11" />
        <select disabled={savingEdit} aria-label="Unit" value={scheduleDraft.unit} onChange={(event) => { setScheduleDraft({ ...scheduleDraft, unit: event.target.value as RoutineScheduleUnit }); setEditError(""); }} className="min-h-11 min-w-0 flex-1 rounded-xl bg-elevated px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-accent max-sm:min-h-11">{intervalUnits.map((unit) => <option key={unit} value={unit}>{UNIT_LABELS[unit]}</option>)}</select>
      </div>}
      {scheduleDraft.type === "fixed_time" && <div className="mt-2 space-y-2">
        <input type="time" disabled={savingEdit} aria-label="Time" aria-invalid={editError ? true : undefined} aria-describedby={editError ? `${editIds}-error` : undefined} value={scheduleDraft.timeOfDay} onChange={(event) => { setScheduleDraft({ ...scheduleDraft, timeOfDay: event.target.value }); setEditError(""); }} className="min-h-11 w-full rounded-xl bg-elevated px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-accent max-sm:min-h-11" />
        <fieldset disabled={savingEdit} className="min-w-0">
          <legend className="mb-1 text-[12px] text-muted">Repeat on</legend>
          <div className="flex flex-wrap gap-1">{WEEKDAY_SHORT.map((label, day) => { const on = scheduleDraft.weekdays.includes(day); return <label key={label} className={clsx("flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-xl text-[12px] transition-colors focus-within:ring-2 focus-within:ring-accent max-sm:min-h-11", on ? "bg-pill text-pill-fg" : "bg-elevated text-fg hover:bg-hover")}><input type="checkbox" disabled={savingEdit} className="sr-only" aria-label={WEEKDAY_LONG[day]} checked={on} onChange={() => { setScheduleDraft({ ...scheduleDraft, weekdays: on ? scheduleDraft.weekdays.filter((value) => value !== day) : [...scheduleDraft.weekdays, day] }); setEditError(""); }} /><span aria-hidden="true">{label}</span></label>; })}</div>
          <p className="mt-1 text-[12px] text-muted">{weekdayNote}</p>
        </fieldset>
        <p className="text-[12px] text-muted">Uses the T3 server’s clock and daylight saving rules.</p>
      </div>}
      {scheduleDraft.type === "once" && <div className="mt-2"><input type="datetime-local" disabled={savingEdit} aria-label="Date and time" aria-invalid={editError ? true : undefined} aria-describedby={editError ? `${editIds}-error` : undefined} value={scheduleDraft.local} onChange={(event) => { setScheduleDraft({ ...scheduleDraft, local: event.target.value }); setEditError(""); }} className="min-h-11 w-full rounded-xl bg-elevated px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-accent max-sm:min-h-11" /></div>}
      {editorFooter()}
    </div> : <div className="rounded-2xl bg-card px-3.5 py-3 text-[13px]">{scheduleText(task, timezone)}{!task.enabled && <p className="mt-1 text-muted">{task.schedule.type === "webhook" ? "Paused. Webhook deliveries will not dispatch work." : "Paused. Scheduled runs are off; Test still dispatches work."}</p>}{task.schedule.type === "fixed_time" && <p className="mt-1 text-[12px] text-muted">Uses the T3 server’s clock and daylight saving rules. Changing your display timezone does not change this schedule.</p>}</div>}</DetailsSection>
    <DetailsSection title="Where it runs"><div role="group" aria-label="Where it runs" className={clsx("rounded-2xl bg-card px-3.5 py-3 text-[13px]", busyBlock && "opacity-60")} aria-busy={busyBlock || undefined}>
      {destination === "chat" ? <>
        <div className="flex min-w-0 items-center gap-2"><ModelLabel environmentId={ownerEnvId} value={chatModel} wrap /></div>
        <p id="routine-destination-note" className="mt-1 text-[12px] leading-relaxed text-muted">{destinationNote}</p>
        <ModelPicker environmentId={ownerEnvId} value={chatModel} onChange={chooseModel} onRepick={repickModel} trigger={(open) => <button ref={modelAction} type="button" onClick={open} disabled={running} aria-haspopup="dialog" aria-describedby={`routine-destination-note${savedNote && " routine-saved-model"}${error && errorAt === "card" ? " routine-error" : ""}`} className="mt-1 flex min-h-10 items-center text-[13px] text-fg hover:underline disabled:text-muted disabled:hover:no-underline max-sm:min-h-11">Use its own model…</button>} title="Model for this routine" note={`${savedNote && `${savedNote} `}A model of its own means a conversation of its own. ${bot.name}’s chat keeps its model.`} confirmStep={{
          title: "Move this routine to its own conversation?",
          describe: () => <>Future runs answer in the routine’s own conversation. {bot.name}’s chat gets a one-line summary and keeps its model.</>,
          actionLabel: "Move routine",
          busyLabel: "Moving…",
          unavailable: running ? "A run is in progress. You can move it when the run finishes." : undefined,
          onConfirm: moveOut,
        }} />
        {savedNote && <p id="routine-saved-model" className="mt-1 break-words text-[12px] text-muted">{savedNote}</p>}
      </> : <>
        <ModelPicker environmentId={ownerEnvId} value={model} onChange={chooseModel} onRepick={repickModel} triggerRef={picker} triggerClassName="min-h-11" describedBy={`routine-destination-note${savedNote && " routine-saved-model"}${error && errorAt === "card" ? " routine-error" : ""}`} title="Model for this routine" />
        {savedNote && <p id="routine-saved-model" className="mt-1 break-words text-[12px] text-muted">{savedNote}</p>}
        <p id="routine-destination-note" className="mt-1 text-[12px] leading-relaxed text-muted">{destinationNote}</p>
      </>}
      {destination === "own" && <div className="mt-1 flex flex-wrap items-center gap-x-4">
        {!!ownThread?.latestRunId && <button type="button" className="flex min-h-10 items-center text-[13px] text-fg hover:underline max-sm:min-h-11" onClick={() => { if (task.threadId) selectThread(bot, task.threadId); }}>Open conversation</button>}
        <button ref={backAction} type="button" onClick={() => setConfirmBack(true)} disabled={running} className="flex min-h-10 items-center text-[13px] text-fg hover:underline disabled:text-muted disabled:hover:no-underline max-sm:min-h-11">Move it back to the chat</button>
      </div>}
      {running && destination !== "new-thread" && <p className="mt-1 text-[12px] text-muted">A run is in progress. You can move it when the run finishes.</p>}
      {error && errorAt === "card" && <p role="alert" id="routine-error" className="mt-2 break-words text-[13px] text-danger">{error}</p>}
      {confirmBack && <div ref={confirmBox} className="mt-2.5 border-t border-line pt-2.5">
        <p className="text-[13px]">Move it back to {bot.name}’s chat? Its old conversation stays open.</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Pill variant="soft" disabled={pending === "back" || running} onClick={moveBack}>{pending === "back" ? "Moving…" : "Move it back"}</Pill>
          <Pill variant="soft" disabled={pending === "back"} onClick={() => { setConfirmBack(false); backAction.current?.focus(); }}>Keep it here</Pill>
        </div>
      </div>}
      {modes && destination !== "new-thread" && <>
        <div className="mt-2.5 flex items-center gap-3 border-t border-line pt-2.5">
          <span className="flex-1" id="routine-fresh-label">Start fresh each run</span>
          <Switch labelledBy="routine-fresh-label" describedBy="routine-fresh-note" busy={pending === "fresh"} disabled={!!pending || savingEdit} checked={mode === "fresh_session"} onChange={(on) => void action("fresh", async () => {
            await changeRoutineFreshSession(task, bot, on);
            announce(on ? "Each run now starts a fresh session." : "Each run now continues the conversation.");
          })} />
        </div>
        <p id="routine-fresh-note" className={clsx("mt-1 text-[12px] leading-relaxed", frequentContinue ? "border-l-2 border-accent pl-2.5 text-fg" : "text-muted")}>{freshNote}</p>
      </>}
      <p role="status" aria-live="polite" aria-atomic="true" className="sr-only" ref={status} />
    </div></DetailsSection>
    <RoutineProgress bot={bot} task={task} fresh={mode === "fresh_session"} ambiguous={ambiguous} announce={announce} />
    <RoutineHandoffsSection bot={bot} task={task} />
    {showAdvanced && (
      <DetailsSection
        title="Advanced"
        action={editor === "advanced" ? undefined : (
          <button ref={advancedAction} type="button" aria-label="Edit advanced options" onClick={() => openEditor("advanced")} className="flex min-h-9 items-center gap-1 text-fg hover:underline max-sm:min-h-11">
            <Pencil size={12} aria-hidden="true" /> Edit
          </button>
        )}
      >
        {editor === "advanced" ? (
          <div ref={advancedBox} className="rounded-2xl bg-card px-3.5 py-3 text-[13px]" aria-busy={savingEdit || undefined}>
            <RoutineAdvancedFields
              value={advancedDraft}
              onChange={(next) => { setAdvancedDraft(next); setEditError(""); }}
              providers={providers}
              primary={model ? { instanceId: model.instanceId, model: model.model } : null}
              isWebhook={isWebhook}
              gateSupported={gateSupported}
              fallbacksSupported={nativeFallbacks || gatewayFallbacks}
              // Only this machine's gateway can run a script, and only for its own Bots' routines (an
              // ambiguous one is nobody's yet, so the gateway would refuse it).
              testGate={local && !ambiguous && isLocalBot(bot, machines) ? (script, signal) => testRoutineGate(bot.slug, task.id, script, signal) : null}
              testKey={identity}
            />
            {editorFooter()}
          </div>
        ) : (
          <div className="rounded-2xl bg-card px-3.5 py-3 text-[13px] text-muted">
            {(() => {
              const currentAdvanced = advancedOf(task);
              const parts: string[] = [];
              if (currentAdvanced.fallbackModels.length > 0) {
                parts.push(`${currentAdvanced.fallbackModels.length} fallback model${currentAdvanced.fallbackModels.length === 1 ? "" : "s"}`);
              }
              if (!isWebhook && currentAdvanced.gateScript) {
                parts.push("Gate script");
              }
              if (parts.length > 0) return parts.join(" · ");
              if (showFallbacks && showGate) return "No fallback models or gate script configured.";
              return showGate ? "No gate script configured." : "No fallback models configured.";
            })()}
            {local && <RoutineFailoverLine taskId={task.id} />}
          </div>
        )}
      </DetailsSection>
    )}
    <DetailsSection title="Notifications"><RoutineNotifications bot={bot} task={task} /></DetailsSection>
    {task.schedule.type === "webhook" && <WebhookDetails task={task} />}
    <RoutineHistory task={task} timezone={timezone} bot={bot} local={local} headingRef={historyHeading} />
    {confirm ? <div className="flex flex-wrap items-center gap-2"><span className="flex-1 text-[13px]">Delete this routine?</span><Pill variant="soft" disabled={!!pending || savingEdit} onClick={() => setConfirm(false)}>Cancel</Pill><Pill variant="danger" disabled={!!pending || savingEdit} onClick={() => void action("delete", async () => { await removeRoutine(task); onBack(); })}>{pending === "delete" ? "Deleting…" : "Delete"}</Pill></div> : <button disabled={!!pending || savingEdit} onClick={() => setConfirm(true)} className="flex min-h-10 items-center gap-2 px-1 text-[13px] text-danger hover:underline disabled:opacity-40"><Trash2 size={13} /> Delete routine</button>}
  </div>;
}

const PROGRESS_PREVIEW_LINES = 6;
const PROGRESS_PREVIEW_CHARS = 420;

/** A long note keeps its first lines; the cut is in the Markdown, so nothing focusable hides inside a clip. */
function progressPreview(text: string): string {
  const kept: string[] = [];
  for (const line of text.split("\n").slice(0, PROGRESS_PREVIEW_LINES)) {
    if (kept.length && kept.join("\n").length + 1 + line.length > PROGRESS_PREVIEW_CHARS) break;
    kept.push(line);
  }
  const joined = kept.join("\n");
  const cut = joined.length > PROGRESS_PREVIEW_CHARS ? joined.slice(0, PROGRESS_PREVIEW_CHARS).replace(/\s+\S*$/u, "") : joined;
  return cut.trimEnd();
}

function longProgress(text: string): boolean {
  return text.split("\n").length > PROGRESS_PREVIEW_LINES || text.length > PROGRESS_PREVIEW_CHARS;
}

/** KB with one decimal at most: `7.5 of 8 KB`, the same numbers the Bot sees. */
function progressKb(bytes: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(bytes / 1024);
}

/**
 * Details › Routine › Progress note: the one note a routine keeps between runs. It sits between Where
 * it runs and Notifications, reads only this machine's Bot folder, and stays out of the way when there
 * is nothing to say: no note, no fresh-session promise, no section.
 */
function RoutineProgress({ bot, task, fresh, ambiguous, announce }: { bot: Bot; task: ScheduledTask; fresh: boolean; ambiguous: boolean; announce: (text: string) => void }) {
  const machines = useApp((s) => s.machines);
  const timezone = displayTimezone(useApp((s) => s.settings?.timezone ?? ""));
  const local = isLocalBot(bot, machines);
  const [note, setNote] = useState<RoutineProgressNote | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [remote, setRemote] = useState(!local);
  const [hidden, setHidden] = useState(false);
  const [cleared, setCleared] = useState(false);
  const [revision, setRevision] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<"failed" | "conflict" | "running" | "remote" | null>(null);
  const [expanded, setExpanded] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const clearAction = useRef<HTMLButtonElement>(null);
  const confirmBox = useRef<HTMLDivElement>(null);
  const refocusClear = useRef(false);
  const readController = useRef<AbortController | null>(null);
  const questionId = useId();
  const reportedStatus = reportedRoutineRunStatus(task);
  const running = reportedStatus === "running";

  useEffect(() => {
    if (ambiguous) return;
    if (!local) { setRemote(true); setHidden(false); setNote(null); setFailed(false); setLoading(false); return; }
    const controller = new AbortController();
    readController.current = controller;
    setLoading(true); setFailed(false);
    readRoutineProgress(bot.slug, task.id, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setLoading(false);
        if (!result.available) {
          // Ambiguous or an older gateway: nothing to show, and nothing this screen may guess at.
          setNote(null); setRemote(result.reason === "remote"); setHidden(result.reason !== "remote");
          return;
        }
        // A note that arrived after a clear brings the section back to reading, not to the cleared state.
        if (result.status === "too_large" || result.progress !== null) setCleared(false);
        setHidden(false); setRemote(false); setNote(result); setExpanded(false);
      })
      .catch(() => { if (!controller.signal.aborted) { setLoading(false); setFailed(true); } });
    return () => { controller.abort(); if (readController.current === controller) readController.current = null; };
  }, [ambiguous, bot.slug, task.id, task.lastRunAt, reportedStatus, local, revision]);

  // A different routine or Bot starts clean, never showing the previous one's note or confirmation.
  useEffect(() => {
    setNote(null); setCleared(false); setConfirming(false); setClearError(null); setExpanded(false);
  }, [bot.slug, task.id]);

  // The confirmation opens on Cancel: the safe choice keeps the note, and the focus says so.
  useEffect(() => {
    if (confirming) confirmBox.current?.querySelector<HTMLButtonElement>("button")?.focus();
    else if (refocusClear.current) { refocusClear.current = false; clearAction.current?.focus(); }
  }, [confirming]);

  const clear = async (expected: string | null | undefined) => {
    if (clearing) return;
    setClearing(true); setClearError(null);
    try {
      const result = await clearRoutineProgress(bot.slug, task.id, expected);
      if (result.ok) {
        readController.current?.abort();
        readController.current = null;
        setLoading(false); setFailed(false);
        setNote(null); setCleared(true); setConfirming(false); setClearError(null); setExpanded(false);
        heading.current?.focus();
        announce("Progress note cleared.");
      } else if (result.code === "conflict") {
        // Reload the newer note so the next confirmation clears what the user has just reviewed.
        setRevision((r) => r + 1); setClearError("conflict");
      } else if (result.code === "running") setClearError("running");
      else if (result.code === "remote") setClearError("remote");
      else setClearError("failed");
    } catch { setClearError("failed"); }
    finally { setClearing(false); }
  };

  if (ambiguous) return null;
  if (hidden) return null;
  if (remote && !fresh) return null;
  // A saved note is the section; an empty read is not a note the user needs to see.
  const saved = note && (note.status === "too_large" || note.progress !== null) ? note : null;
  if (!remote && !saved && !failed && !cleared && !fresh) return null;

  const refresh = local && !remote && (
    <button type="button" onClick={() => setRevision((r) => r + 1)} aria-label="Refresh progress note" disabled={loading}
      className="grid min-h-10 min-w-10 place-items-center rounded-full text-muted hover:text-fg disabled:opacity-40 max-sm:min-h-11">
      <RefreshCw size={13} className={loading ? "animate-spin" : undefined} />
    </button>
  );
  const size = saved?.status === "ok" && saved.bytes / saved.maxBytes >= 0.9 ? <span className="ml-2">{progressKb(saved.bytes)} of {progressKb(saved.maxBytes)} KB</span> : null;

  return <div className="mb-5">
    <div className="mb-1.5 flex items-center px-1 text-[12.5px] text-muted">
      <h3 ref={heading} tabIndex={-1} className="min-w-0 font-normal outline-none">Progress note</h3>
      <span className="ml-auto">{refresh}</span>
    </div>
    <div className="rounded-2xl bg-card px-3.5 py-3 text-[13px]" aria-busy={(loading && !!saved) || undefined}>
      <p className="text-[12px] leading-relaxed text-muted">Where this routine left off and what's next.</p>
      {remote
        ? <p className="mt-1">The progress note is on the Bot's machine and isn't available here.</p>
        : loading && !saved && !failed
          ? <p className="mt-1 text-muted">Loading progress note…</p>
          : null}
      {failed && <>
        <p role="alert" className="mt-1 break-words text-danger">{saved ? "Couldn't refresh the progress note. Showing the last loaded note." : "Couldn't load the progress note."}</p>
        <button type="button" onClick={() => setRevision((r) => r + 1)} disabled={loading} className="mt-1 flex min-h-10 items-center text-fg hover:underline disabled:text-muted disabled:hover:no-underline max-sm:min-h-11">Retry</button>
      </>}
      {!remote && saved && <>
        {saved.updatedAt && <p className="mt-1 text-[12px] text-muted">Updated {routineDate(saved.updatedAt, timezone)}{size}</p>}
        {saved.status === "too_large"
          ? <>
            <p className="mt-1 break-words">This progress note is over the 8 KB limit and can't be read. Ask the Bot to shorten or clear it.</p>
            <p className="mt-1 text-[12px] text-muted">It is {progressKb(saved.bytes)} KB.</p>
          </>
          : saved.progress !== null && <div className="md mt-1 min-w-0 max-w-full [overflow-wrap:anywhere] text-[13px] leading-[19px]">
            <RichMarkdown sortableTables={false}>{longProgress(saved.progress) && !expanded ? progressPreview(saved.progress) : saved.progress}</RichMarkdown>
          </div>}
        {saved.status === "ok" && saved.progress !== null && longProgress(saved.progress) && <button type="button" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)} className="mt-1 flex min-h-10 items-center text-[13px] text-fg hover:underline max-sm:min-h-11">{expanded ? "Show less" : "Show more"}</button>}
      </>}
      {!remote && !saved && !failed && fresh && !loading && <p className="mt-1">No progress note yet. The routine can save one between runs.</p>}
      {!remote && !saved && !failed && cleared && !fresh && !loading && <p className="mt-1 text-muted">Progress note cleared.</p>}
      {!remote && saved && !confirming && <div className="mt-2 border-t border-line pt-2">
        <button ref={clearAction} type="button" disabled={running || clearing} onClick={() => { setClearError(null); setConfirming(true); }} className="flex min-h-10 items-center text-[13px] text-fg hover:underline disabled:text-muted disabled:hover:no-underline max-sm:min-h-11">Clear progress note</button>
        {running && <p className="mt-1 text-[12px] text-muted">A run is in progress. You can clear the note when it finishes.</p>}
      </div>}
      {!remote && confirming && <div ref={confirmBox} role="group" aria-labelledby={questionId} className="mt-2 rounded-xl border border-line px-3 py-2">
        <p id={questionId}>Clear this progress note? The next run won't have this note to refer to.</p>
        {clearError === "failed" && <p role="alert" className="mt-1 text-[12px] text-danger">Couldn't clear the progress note.</p>}
        {clearError === "conflict" && <p role="alert" className="mt-1 text-[12px] text-danger">A newer progress note was saved. Review it before clearing.</p>}
        {clearError === "running" && <p role="alert" className="mt-1 text-[12px] text-danger">A run is in progress. You can clear the note when it finishes.</p>}
        {clearError === "remote" && <p role="alert" className="mt-1 text-[12px] text-danger">The progress note is on the Bot's machine and isn't available here.</p>}
        <div className="mt-2 flex flex-wrap gap-2">
          <Pill variant="soft" className="max-sm:min-h-11" disabled={clearing} onClick={() => { refocusClear.current = true; setConfirming(false); setClearError(null); }}>Cancel</Pill>
          <Pill variant="soft" className="max-sm:min-h-11" disabled={clearing || running} onClick={() => void clear(saved?.updatedAt ?? null)}>{clearing ? "Clearing…" : clearError === "failed" ? "Retry" : "Clear note"}</Pill>
        </div>
        {running && <p className="mt-1 text-[12px] text-muted">A run is in progress. You can clear the note when it finishes.</p>}
      </div>}
    </div>
  </div>;
}

function RoutineNotifications({ bot, task }: { bot: Bot; task: ScheduledTask }) {
  const records = useApp((s) => s.routineAlerts);
  const [device, setDevice] = useState<PushDeviceStatus | null>(null);
  const [pending, setPending] = useState<"finished" | "failed" | "waiting" | null>(null);
  const [error, setError] = useState("");
  const busy = useRef(false);
  useEffect(() => { void pushDeviceStatus().then(setDevice); }, []);
  const place = routinePlace(task, bot);
  const alerts = effectiveAlerts(records[task.id], place);
  const toggle = async (kind: "finished" | "failed" | "waiting", on: boolean) => {
    if (busy.current) return;
    busy.current = true;
    setPending(kind); setError("");
    try { await updateRoutineAlerts(task.id, { alerts: { [kind]: on } }); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Couldn’t save this notification"); }
    finally { busy.current = false; setPending(null); }
  };
  const blocked = !!device && device.permission !== "granted";
  const noPush = !!device && device.supported && device.secure && device.permission === "granted" && !device.subscribed;
  const rows = [
    ["finished", "Finished", "The run completed."],
    ["failed", "Failed", "The run ended in an error."],
    ["waiting", "Needs attention", "The run is waiting for you."],
  ] as const;
  return <div className="rounded-2xl bg-card px-3.5 py-3 text-[13px]">
    <p className="text-muted">{place === "chat"
      ? "Its runs happen in the main chat and follow the Bot’s Notifications switch. These choices refine them for this routine."
      : place === "new" ? "Each run starts a new thread, away from this chat. Choose what this routine tells you." : "Its runs happen in their own conversation, away from this chat. Choose what this routine tells you."}</p>
    <div className="mt-1">
      {rows.map(([kind, label, hint]) => <div key={kind} className="flex min-h-11 items-center gap-3 border-t border-line py-2 first:border-0">
        <span className="min-w-0 flex-1"><span className="block">{label}</span><span className="block text-[12px] text-muted">{hint}</span></span>
        <Switch checked={alerts[kind]} disabled={!!pending || bot.notifications === false} busy={pending === kind} onChange={(on) => void toggle(kind, on)} label={`Routine notifications: ${label}`} />
      </div>)}
    </div>
    {error && <p role="alert" className="mt-1 break-words text-[12px] text-danger">{error}</p>}
    {bot.notifications === false
      ? <p role="status" className="mt-1 text-muted">Notifications are off for this Bot. Turn them on above to use these choices.</p>
      : blocked
        ? <p role="status" className="mt-1 text-muted">This device can’t show notifications.</p>
        : noPush
          ? <p role="status" className="mt-1 text-muted">Push is off on this device. An open tab can still show these notices.</p>
          : !anyAlert(alerts) && <p role="status" className="mt-1 text-muted">Muted. This routine’s runs stay silent.</p>}
    {(blocked || noPush) && <button type="button" onClick={() => { useApp.setState({ settingsPane: "notifications" }); openDialog("settings"); }} className="mt-1 flex min-h-10 items-center text-fg hover:underline max-sm:min-h-11">Open device notification settings</button>}
  </div>;
}

const ACTIVE_HISTORY_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

function RoutineHistory({ task, timezone, bot, local, headingRef }: { task: ScheduledTask; timezone: string; bot: Bot; local: boolean; headingRef?: React.Ref<HTMLDivElement> }) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof routineHistory>> | null>(null);
  const [error, setError] = useState(""); const [revision, refresh] = useState(0);
  const [lagRetry, setLagRetry] = useState(0);
  const reportedStatus = reportedRoutineRunStatus(task);
  const expectsTerminal = reportedStatus === "succeeded" || reportedStatus === "failed";
  useEffect(() => { setLagRetry(0); }, [task.id, task.lastRunAt, reportedStatus, task.runCount, revision, local]);
  useEffect(() => {
    // This gateway's history only covers this machine's T3; another machine's routine is not asked here.
    if (!local) { setResult(null); setError(""); return; }
    const controller = new AbortController(); setError("");
    routineHistory(task.id, controller.signal).then(setResult).catch((cause: unknown) => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Couldn't read history"); });
    return () => controller.abort();
  }, [task.id, task.lastRunAt, reportedStatus, task.runCount, revision, lagRetry, local]);
  const latestExecution = result?.rows.filter((row) => row.source === "execution").sort((left, right) => right.at.localeCompare(left.at))[0];
  const historyLagging = Boolean(local && expectsTerminal && latestExecution && ACTIVE_HISTORY_STATUSES.has(latestExecution.status));
  // If the task is already terminal but history returned a lagging active execution, retry boundedly.
  useEffect(() => {
    if (!historyLagging || lagRetry >= 10) return;
    const timer = window.setTimeout(() => setLagRetry((count) => count + 1), 2_000);
    return () => window.clearTimeout(timer);
  }, [historyLagging, lagRetry, task.id, task.lastRunAt, reportedStatus]);
  // Opening the history also proves the newest run for the list's attention state, with the gateway's own count.
  useEffect(() => {
    if (!result || !local) return;
    const latest = result.rows.filter((row) => row.source === "execution" && row.threadId).sort((left, right) => right.at.localeCompare(left.at))[0];
    if (!latest?.threadId) return;
    const threadId = latest.threadId;
    const next = { threadId, runId: latest.runId ?? "", at: latest.at, status: latest.status, ...(result.consecutiveFailures === undefined ? {} : { consecutiveFailures: result.consecutiveFailures }) };
    useApp.setState((state) => {
      const current = state.routineRuns[task.id];
      // Same instant is still a new observation when the run, its outcome or its streak changed; an older one never wins.
      const newer = !current || next.at > current.at || (next.at === current.at && (next.runId !== current.runId || next.status !== current.status || next.consecutiveFailures !== current.consecutiveFailures));
      if (!newer) return {};
      const routineRunsStale = { ...state.routineRunsStale };
      if (!ACTIVE_HISTORY_STATUSES.has(next.status)) delete routineRunsStale[task.id];
      return { routineRuns: { ...state.routineRuns, [task.id]: next }, routineRunsStale };
    });
  }, [result, task.id, local]);
  return <DetailsSection title="History" headingRef={headingRef} headingTabIndex={-1} action={local ? <button className="min-h-9 hover:text-fg" onClick={() => refresh((r) => r + 1)}>Refresh</button> : undefined}>
    <div className="rounded-2xl bg-card px-3.5 py-3 text-[13px] text-muted">
      {!local ? <p>History is only available on this routine’s machine.</p> : error ? <p role="status">{error}</p> : !result ? <p role="status">Loading…</p> : <>
        {!result.observing && <p role="status" className="mb-2">History is unavailable. Try again.</p>}
        {!result.rows.length && <p>No history yet.</p>}
        {result.rows.map((row) => <div key={row.id} className="border-b border-line py-2 last:border-0"><span className="capitalize text-fg">{row.status.replaceAll("_", " ")}</span><div className="mt-1 text-[12px]">{routineDate(row.at, timezone)}</div>{row.threadId && row.runId && <button className="mt-1 min-h-10 text-fg hover:underline max-sm:min-h-11" onClick={() => { if (row.threadId) selectThread(bot, row.threadId); }}>Open conversation</button>}</div>)}
        {result.incomplete && <p className="mt-2 text-[12px]">Some history may be missing.</p>}
      </>}
    </div>
  </DetailsSection>;
}

function WebhookDetails({ task }: { task: ScheduledTask }) {
  const [error, setError] = useState("");
  return <DetailsSection title="Webhook URL"><div className="space-y-3 rounded-2xl bg-card px-3.5 py-3 text-[13px]">
    <p className="text-muted">The address an outside service sends its request to. Each request runs this routine once. It is the "POST to" field.</p>
    <Pill variant="soft" onClick={() => void copyWebhookUrl(task).then(() => toast("Copied")).catch(() => setError("Couldn't load the webhook URL and key"))}>Copy</Pill>
    {error && <p role="alert" className="text-muted">{error}</p>}
  </div></DetailsSection>;
}
