import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Check, ChevronDown, ListTodo, Pause, Play, X } from "lucide-react";
import { useT } from "../i18n";
import { api, type OpenTask } from "../lib/api";
import { shortToolName } from "../lib/botMessages";
import { outboxMessageState, outboxSnapshot, subscribeOutbox } from "../lib/outbox";
import type { TurnItem } from "../lib/types";
import { Pill, Spinner } from "./ui";

export type OpenTasksBarProps = {
  botSlug: string;
  working: boolean;
  offline?: boolean;
  /** True when the thread already has locally queued/pending outbox messages. */
  queued?: boolean;
  /** Changes whenever an `open_tasks_save` tool call completes in the transcript. */
  saveSignal?: string;
  /**
   * Sends a concise message to the Bot to continue a task, with a stable idempotency `messageId`.
   * Return `"queued"` if the message was only queued locally (e.g. offline outbox) instead of delivered.
   */
  onResume: (prompt: string, task: OpenTask, messageId: string) => Promise<"delivered" | "queued" | void> | "delivered" | "queued" | void;
  /** Optional notification callback (e.g. toast) when a task was already closed or queued on Resume. */
  onNotify?: (message: string) => void;
  className?: string;
};

type ResumeReceipt = {
  messageId: string;
  delivered: boolean;
  expectedUpdatedAt?: string;
};

type QueuedResumeSettlement = {
  botSlug: string;
  taskId: string;
  messageId: string;
  expectedUpdatedAt: string;
};

type SettlementEvent =
  | { kind: "updated"; tasks: OpenTask[]; taskId: string; gen: number }
  | { kind: "settled-stale"; taskId: string }
  | { kind: "patch-failed"; taskId: string; receipt: ResumeReceipt }
  | { kind: "dropped"; taskId: string }
  | { kind: "refresh"; taskId: string };

type SettlementListener = (botSlug: string, event: SettlementEvent) => void;

// Module-level per-Bot mutation generation + settlement registry so queued Resume prompts still
// complete their `PATCH` to `active` across Bot switches/unmounts/Retries while honoring the same
// stale-response generation guard as direct Done/Dismiss/Resume mutations.
const botGenerations = new Map<string, number>();
const queuedResumeSettlements = new Map<string, QueuedResumeSettlement>();
const retainedDeliveredReceipts = new Map<string, ResumeReceipt>();
const settlementListeners = new Set<SettlementListener>();
let stopQueuedResumeWatcher: (() => void) | null = null;

function currentBotGen(botSlug: string): number {
  return botGenerations.get(botSlug) ?? 0;
}

function nextBotGen(botSlug: string): number {
  const next = currentBotGen(botSlug) + 1;
  botGenerations.set(botSlug, next);
  return next;
}

function receiptKey(botSlug: string, taskId: string): string {
  return `${botSlug}:${taskId}`;
}

function notifySettlementListeners(botSlug: string, event: SettlementEvent) {
  for (const listener of settlementListeners) {
    listener(botSlug, event);
  }
}

function stopWatcherIfIdle() {
  if (queuedResumeSettlements.size === 0 && stopQueuedResumeWatcher) {
    stopQueuedResumeWatcher();
    stopQueuedResumeWatcher = null;
  }
}

function processQueuedResumeSettlements() {
  for (const [messageId, entry] of [...queuedResumeSettlements.entries()]) {
    const state = outboxMessageState(messageId);
    // Keep alive while pending OR transiently failed (so outbox Retry still settles the task on delivery).
    if (state === "pending" || state === "failed") continue;

    queuedResumeSettlements.delete(messageId);
    const key = receiptKey(entry.botSlug, entry.taskId);
    if (state === "delivered") {
      const deliveredReceipt: ResumeReceipt = {
        messageId: entry.messageId,
        delivered: true,
        expectedUpdatedAt: entry.expectedUpdatedAt,
      };
      retainedDeliveredReceipts.set(key, deliveredReceipt);
      const patchGen = nextBotGen(entry.botSlug);
      void api
        .updateOpenTask(entry.botSlug, entry.taskId, {
          status: "active",
          expectedUpdatedAt: entry.expectedUpdatedAt,
        })
        .then((res) => {
          retainedDeliveredReceipts.delete(key);
          if (patchGen === currentBotGen(entry.botSlug)) {
            const committedGen = nextBotGen(entry.botSlug);
            notifySettlementListeners(entry.botSlug, {
              kind: "updated",
              tasks: res.tasks,
              taskId: entry.taskId,
              gen: committedGen,
            });
          } else {
            notifySettlementListeners(entry.botSlug, { kind: "settled-stale", taskId: entry.taskId });
          }
        })
        .catch((error) => {
          const status = (error as { status?: number } | null | undefined)?.status;
          if (status === 404 || status === 409) {
            retainedDeliveredReceipts.delete(key);
            notifySettlementListeners(entry.botSlug, { kind: "refresh", taskId: entry.taskId });
          } else {
            // Preserve the delivered receipt on transient PATCH failure so clicking Resume retries ONLY the PATCH.
            notifySettlementListeners(entry.botSlug, {
              kind: "patch-failed",
              taskId: entry.taskId,
              receipt: deliveredReceipt,
            });
          }
        });
    } else {
      // Explicitly discarded or cleared from outbox: drop without flipping task status.
      retainedDeliveredReceipts.delete(key);
      notifySettlementListeners(entry.botSlug, { kind: "dropped", taskId: entry.taskId });
    }
  }
  stopWatcherIfIdle();
}

function registerQueuedResumeSettlement(entry: QueuedResumeSettlement) {
  queuedResumeSettlements.set(entry.messageId, entry);
  if (!stopQueuedResumeWatcher) {
    stopQueuedResumeWatcher = subscribeOutbox(processQueuedResumeSettlements);
  }
  processQueuedResumeSettlements();
}

function dropQueuedResumeSettlementForTask(botSlug: string, taskId: string) {
  for (const [messageId, entry] of queuedResumeSettlements.entries()) {
    if (entry.botSlug === botSlug && entry.taskId === taskId) {
      queuedResumeSettlements.delete(messageId);
    }
  }
  stopWatcherIfIdle();
}

function makeResumeMessageId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `resume-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Builds a clean, concise message to resume an open task from its next step. */
export function buildResumePrompt(task: Pick<OpenTask, "title" | "nextStep">): string {
  const next = task.nextStep?.trim();
  if (next) return `Continue "${task.title}": ${next}`;
  return `Continue "${task.title}" from where we left off.`;
}

/**
 * Stable signature of completed `open_tasks_save` tool calls in a transcript so `OpenTasksBar`
 * refreshes immediately when the Bot saves a task without refetching on unrelated streaming items.
 */
export function openTasksSaveSignature(items: readonly TurnItem[]): string {
  const hits: string[] = [];
  for (const item of items) {
    if (shortToolName(String(item.toolName ?? "")) !== "open_tasks_save") continue;
    const done = item.status === "completed" || item.status === "succeeded" || Boolean(item.completedAt);
    if (!done) continue;
    hits.push(`${item.id}:${item.completedAt ?? item.updatedAt ?? ""}`);
  }
  return hits.join("|");
}

/** Surface paused tasks first when a turn ends, then active tasks, newest updated first within each. */
function orderForDisplay(tasks: readonly OpenTask[]): OpenTask[] {
  return tasks
    .filter((task) => task.status === "paused" || task.status === "active")
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === "paused" ? -1 : 1;
      const diff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      if (Number.isFinite(diff) && diff !== 0) return diff;
      return a.id.localeCompare(b.id);
    });
}

function StatusBadge({ status }: { status: OpenTask["status"] }) {
  const t = useT();
  const paused = status === "paused";
  return (
    <span
      data-task-status={status}
      className={clsx(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
        paused
          ? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
          : "bg-pill-soft text-muted",
      )}
    >
      {paused ? <Pause size={10} aria-hidden="true" /> : <ListTodo size={10} aria-hidden="true" />}
      {paused ? t("chat.openTasks.statusPaused") : t("chat.openTasks.statusActive")}
    </span>
  );
}

function TaskRow({
  task,
  busyAction,
  disabled,
  resumeDisabled,
  onResume,
  onDone,
  onDismiss,
}: {
  task: OpenTask;
  busyAction: "resume" | "done" | "dismiss" | null;
  disabled: boolean;
  resumeDisabled: boolean;
  onResume: (task: OpenTask) => void;
  onDone: (task: OpenTask) => void;
  onDismiss: (task: OpenTask) => void;
}) {
  const t = useT();
  return (
    <div
      data-open-task-id={task.id}
      className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2"
    >
      <div className="min-w-[min(100%,14rem)] flex-[1_1_14rem]">
        <div className="flex flex-wrap items-center gap-1.5">
          <StatusBadge status={task.status} />
          <span
            data-open-task-title=""
            className="min-w-0 break-words text-[13px] font-medium leading-snug text-fg"
          >
            {task.title}
          </span>
        </div>
        {task.lastVerified && (
          <p className="mt-1 line-clamp-2 break-words text-[12px] leading-snug text-muted">
            <span className="font-medium text-fg/75">{t("chat.openTasks.lastVerified")}</span> {task.lastVerified}
          </p>
        )}
        {task.nextStep && (
          <p className="mt-0.5 line-clamp-2 break-words text-[12px] leading-snug text-fg/85">
            <span className="font-medium text-muted">{t("chat.openTasks.nextStep")}</span> {task.nextStep}
          </p>
        )}
      </div>

      <div
        data-open-task-actions=""
        className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5"
      >
        <Pill
          variant="primary"
          disabled={resumeDisabled || disabled}
          aria-busy={busyAction === "resume" || undefined}
          onClick={() => onResume(task)}
          className="h-7 min-h-7 px-2.5 text-[12px]"
        >
          {busyAction === "resume" ? <Spinner size={11} /> : <Play size={11} aria-hidden="true" />}
          {t("chat.openTasks.resume")}
        </Pill>
        <Pill
          variant="soft"
          disabled={disabled}
          aria-busy={busyAction === "done" || undefined}
          onClick={() => onDone(task)}
          className="h-7 min-h-7 px-2.5 text-[12px]"
        >
          {busyAction === "done" ? <Spinner size={11} /> : <Check size={12} aria-hidden="true" />}
          {t("chat.openTasks.done")}
        </Pill>
        <Pill
          variant="ghost"
          disabled={disabled}
          aria-busy={busyAction === "dismiss" || undefined}
          onClick={() => onDismiss(task)}
          className="h-7 min-h-7 px-2 text-[12px] text-muted hover:text-fg"
        >
          {busyAction === "dismiss" ? <Spinner size={11} /> : <X size={12} aria-hidden="true" />}
          {t("chat.openTasks.dismiss")}
        </Pill>
      </div>
    </div>
  );
}

/**
 * Compact, unobtrusive open-tasks strip shown right above the chat composer when the Bot has
 * active or paused multi-step work. Renders nothing when the Bot has no open tasks, collapses
 * cleanly while the Bot is working, and surfaces paused/active tasks when a turn ends.
 */
export function OpenTasksBar({
  botSlug,
  working,
  offline = false,
  queued = false,
  saveSignal = "",
  onResume,
  onNotify,
  className,
}: OpenTasksBarProps) {
  const t = useT();
  const [tasks, setTasks] = useState<OpenTask[]>([]);
  const [listExpanded, setListExpanded] = useState(false);
  const [peekWhileWorking, setPeekWhileWorking] = useState(false);
  const [busy, setBusy] = useState<{ id: string; action: "resume" | "done" | "dismiss" } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const inFlight = useRef(false);
  const botSlugRef = useRef(botSlug);
  botSlugRef.current = botSlug;
  const offlineRef = useRef(offline);
  offlineRef.current = offline;
  // Monotonic generation bumped before and after every mutation and on bot switch so late GETs/PATCHes never overwrite newer state.
  const generationRef = useRef(currentBotGen(botSlug));
  // Count of active PATCH mutations so any GET triggered during a mutation is deferred until it finishes.
  const pendingMutationsRef = useRef(0);
  // Set whenever a refresh is requested while a PATCH is in flight (or an in-flight GET is aborted by a failed PATCH).
  const refreshPendingRef = useRef(false);
  const activeFetchRef = useRef<AbortController | null>(null);
  // Remains true until a non-aborted initial fetch is issued (re-armed if Strict Mode cleanup aborts mount 1's GET).
  const needsFetchRef = useRef(true);
  // Per-task delivery receipts keyed by `task.id` only, kept until PATCH to `active` also succeeds.
  const resumeReceiptsRef = useRef(new Map<string, ResumeReceipt>());
  const prevWorkingRef = useRef(working);
  const prevSaveSignalRef = useRef(saveSignal);
  const prevBotRef = useRef<string | null>(null);
  const prevOfflineRef = useRef(offline);

  const abortActiveFetch = useCallback((): boolean => {
    const controller = activeFetchRef.current;
    if (!controller) return false;
    controller.abort();
    activeFetchRef.current = null;
    return true;
  }, []);

  const fetchTasks = useCallback(() => {
    // Read latest offline & botSlug from refs so async finally blocks never see a stale closure.
    if (offlineRef.current || typeof fetch !== "function") return;
    if (pendingMutationsRef.current > 0) {
      refreshPendingRef.current = true;
      return;
    }
    const currentBot = botSlugRef.current;
    activeFetchRef.current?.abort();
    const controller = new AbortController();
    activeFetchRef.current = controller;
    const startGen = Math.max(generationRef.current, currentBotGen(currentBot));
    generationRef.current = startGen;
    void api
      .openTasks(currentBot, controller.signal)
      .then((res) => {
        if (
          controller.signal.aborted ||
          pendingMutationsRef.current > 0 ||
          startGen !== generationRef.current ||
          startGen !== currentBotGen(currentBot) ||
          botSlugRef.current !== currentBot
        ) {
          return;
        }
        if (Array.isArray(res?.tasks)) setTasks(orderForDisplay(res.tasks));
      })
      .catch(() => {
        // Older gateways or offline/mocked environments without /open-tasks silently skip.
      })
      .finally(() => {
        if (activeFetchRef.current === controller) activeFetchRef.current = null;
      });
  }, []);

  /** Persists `status: "active"` after a Resume message is confirmed delivered, guarded by `expectedUpdatedAt`. */
  const commitResumeActivePatch = useCallback(
    async (targetBot: string, taskId: string, expectedUpdatedAt: string | undefined) => {
      let shouldRefresh = false;
      pendingMutationsRef.current += 1;
      const hadInFlightGet = abortActiveFetch();
      const patchGen = nextBotGen(targetBot);
      generationRef.current = patchGen;
      try {
        const res = await api.updateOpenTask(targetBot, taskId, {
          status: "active",
          ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
        });
        resumeReceiptsRef.current.delete(taskId);
        retainedDeliveredReceipts.delete(receiptKey(targetBot, taskId));
        if (patchGen === generationRef.current && patchGen === currentBotGen(targetBot)) {
          generationRef.current = nextBotGen(targetBot);
          abortActiveFetch();
          setTasks(orderForDisplay(res.tasks));
        }
      } catch (patchError) {
        if (hadInFlightGet) refreshPendingRef.current = true;
        const status = (patchError as { status?: number } | null | undefined)?.status;
        if (status === 404 || status === 409) {
          resumeReceiptsRef.current.delete(taskId);
          retainedDeliveredReceipts.delete(receiptKey(targetBot, taskId));
          shouldRefresh = true;
        }
        throw patchError;
      } finally {
        pendingMutationsRef.current = Math.max(0, pendingMutationsRef.current - 1);
        const needsRefresh = shouldRefresh || refreshPendingRef.current;
        if (pendingMutationsRef.current === 0 && needsRefresh && botSlugRef.current === targetBot) {
          refreshPendingRef.current = false;
          fetchTasks();
        }
      }
    },
    [abortActiveFetch, fetchTasks],
  );

  // Reflect module-level queued Resume settlements in this mounted bar if it matches the active Bot.
  useEffect(() => {
    const listener: SettlementListener = (settledBot, event) => {
      if (botSlugRef.current !== settledBot) return;
      if (event.kind === "patch-failed") {
        // Keep the delivered receipt intact on transient failure so clicking Resume retries ONLY the PATCH.
        resumeReceiptsRef.current.set(event.taskId, event.receipt);
        return;
      }
      resumeReceiptsRef.current.delete(event.taskId);
      if (event.kind === "updated") {
        // Only apply if no newer local mutation superseded this outbox-triggered PATCH.
        if (pendingMutationsRef.current > 0 || event.gen < generationRef.current || event.gen !== currentBotGen(settledBot)) {
          return;
        }
        generationRef.current = event.gen;
        abortActiveFetch();
        setTasks(orderForDisplay(event.tasks));
      } else if (event.kind === "refresh") {
        fetchTasks();
      }
    };
    settlementListeners.add(listener);
    return () => {
      settlementListeners.delete(listener);
    };
  }, [abortActiveFetch, fetchTasks]);

  // Abort any in-flight GET on unmount; if cleanup aborts an unsettled GET (e.g. React Strict Mode
  // double-invocation), re-arm `needsFetchRef` so the remount effect still performs the initial GET.
  useEffect(() => {
    return () => {
      if (activeFetchRef.current) {
        activeFetchRef.current.abort();
        activeFetchRef.current = null;
        needsFetchRef.current = true;
      }
    };
  }, []);

  // Fetch on mount, Bot switch, reconnect, turn completion (`working` -> `!working`), or completed `open_tasks_save`.
  // Starting a turn (`!working` -> `working`) collapses the bar without issuing a redundant GET.
  useEffect(() => {
    const botChanged = prevBotRef.current !== botSlug;
    const cameOnline = prevOfflineRef.current && !offline;
    const turnFinished = prevWorkingRef.current && !working;
    const turnStarted = !prevWorkingRef.current && working;
    const saveChanged = !botChanged && prevSaveSignalRef.current !== saveSignal;

    prevBotRef.current = botSlug;
    prevOfflineRef.current = offline;
    prevWorkingRef.current = working;
    prevSaveSignalRef.current = saveSignal;

    if (botChanged) {
      generationRef.current = nextBotGen(botSlug);
      activeFetchRef.current?.abort();
      activeFetchRef.current = null;
      refreshPendingRef.current = false;
      resumeReceiptsRef.current.clear();
      needsFetchRef.current = true;
      setTasks([]);
      setListExpanded(false);
      setPeekWhileWorking(false);
      setBusy(null);
      setError(null);
    } else if (turnStarted) {
      setPeekWhileWorking(false);
    }

    if (offline) return;
    if (botChanged || cameOnline || turnFinished || saveChanged || needsFetchRef.current) {
      needsFetchRef.current = false;
      fetchTasks();
    }
  }, [botSlug, working, offline, saveSignal, fetchTasks]);

  const openTasks = useMemo(() => orderForDisplay(tasks), [tasks]);

  if (openTasks.length === 0) return null;

  const top = openTasks[0]!;
  const rest = openTasks.slice(1);
  const collapsed = working && !peekWhileWorking;
  const resumeDisabled = working || offline || queued;

  const updateStatus = async (task: OpenTask, status: "done" | "cancelled", action: "done" | "dismiss") => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy({ id: task.id, action });
    setError(null);
    const targetBot = botSlug;
    pendingMutationsRef.current += 1;
    const hadInFlightGet = abortActiveFetch();
    const patchGen = nextBotGen(targetBot);
    generationRef.current = patchGen;
    try {
      const res = await api.updateOpenTask(targetBot, task.id, { status });
      resumeReceiptsRef.current.delete(task.id);
      retainedDeliveredReceipts.delete(receiptKey(targetBot, task.id));
      dropQueuedResumeSettlementForTask(targetBot, task.id);
      if (patchGen === generationRef.current && patchGen === currentBotGen(targetBot)) {
        generationRef.current = nextBotGen(targetBot);
        abortActiveFetch();
        setTasks(orderForDisplay(res.tasks));
      }
    } catch (cause) {
      if (hadInFlightGet) refreshPendingRef.current = true;
      if (botSlugRef.current === targetBot) {
        setError(
          cause instanceof Error && cause.message
            ? cause.message
            : t("chat.openTasks.updateError", { title: task.title }),
        );
      }
    } finally {
      pendingMutationsRef.current = Math.max(0, pendingMutationsRef.current - 1);
      inFlight.current = false;
      setBusy(null);
      if (pendingMutationsRef.current === 0 && refreshPendingRef.current && botSlugRef.current === targetBot) {
        refreshPendingRef.current = false;
        fetchTasks();
      }
    }
  };

  const handleResume = async (task: OpenTask) => {
    const browserOffline = typeof navigator !== "undefined" && navigator.onLine === false;
    if (inFlight.current || working || offline || queued || browserOffline) return;
    inFlight.current = true;
    setBusy({ id: task.id, action: "resume" });
    setError(null);
    const targetBot = botSlug;
    // Key by task.id only so a refresh updating updatedAt never causes a failed-PATCH retry to double-send.
    // Also check module-level retainedDeliveredReceipts in case an outbox-triggered PATCH failed transiently.
    const attemptKey = task.id;
    let receipt =
      resumeReceiptsRef.current.get(attemptKey) ??
      retainedDeliveredReceipts.get(receiptKey(targetBot, attemptKey));
    if (!receipt) {
      receipt = { messageId: makeResumeMessageId(), delivered: false };
    }
    resumeReceiptsRef.current.set(attemptKey, receipt);
    try {
      let latestTask = task;
      if (!receipt.delivered) {
        // Fresh pre-check before dispatching chat work so already-closed/missing tasks are not resumed.
        const precheckGen = Math.max(generationRef.current, currentBotGen(targetBot));
        generationRef.current = precheckGen;
        const fresh = await api.openTasks(targetBot);
        if (botSlugRef.current !== targetBot) return;
        const freshTasks = Array.isArray(fresh?.tasks) ? fresh.tasks : [];
        const liveTask = freshTasks.find(
          (item) => item.id === task.id && (item.status === "active" || item.status === "paused"),
        );
        if (!liveTask) {
          resumeReceiptsRef.current.delete(attemptKey);
          retainedDeliveredReceipts.delete(receiptKey(targetBot, attemptKey));
          if (precheckGen === generationRef.current && precheckGen === currentBotGen(targetBot) && pendingMutationsRef.current === 0) {
            generationRef.current = nextBotGen(targetBot);
            abortActiveFetch();
            setTasks(orderForDisplay(freshTasks));
          }
          const notice = t("chat.openTasks.alreadyClosed", { title: task.title });
          if (onNotify) onNotify(notice);
          else setError(notice);
          return;
        }
        latestTask = liveTask;
        receipt.expectedUpdatedAt = liveTask.updatedAt;

        // Send the resume message FIRST so a failed or locally queued send never prematurely flips the task to active.
        const sendResult = await onResume(buildResumePrompt(latestTask), latestTask, receipt.messageId);
        const queuedInOutbox = outboxSnapshot().some((item) => item.id === receipt.messageId);
        const wasQueued = sendResult === "queued" || queuedInOutbox;
        if (wasQueued) {
          if (queuedInOutbox) {
            // Register at module level so delivery settles PATCH even across Bot switches or outbox Retry.
            registerQueuedResumeSettlement({
              botSlug: targetBot,
              taskId: task.id,
              messageId: receipt.messageId,
              expectedUpdatedAt: latestTask.updatedAt,
            });
          }
          if (botSlugRef.current === targetBot) {
            const notice = t("chat.openTasks.resumeQueued", { title: latestTask.title });
            if (onNotify) onNotify(notice);
            else setError(notice);
          }
          return;
        }
        receipt.delivered = true;
        if (botSlugRef.current !== targetBot) return;
      }

      await commitResumeActivePatch(targetBot, task.id, receipt.expectedUpdatedAt);
    } catch (cause) {
      if (botSlugRef.current === targetBot) {
        setError(
          cause instanceof Error && cause.message
            ? cause.message
            : t("chat.openTasks.resumeError", { title: task.title }),
        );
      }
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  };

  return (
    <div className={clsx("shrink-0 px-5 pb-2", className)}>
      <aside
        role="region"
        aria-label={t("chat.openTasks.regionLabel")}
        data-open-tasks-bar={collapsed ? "collapsed" : "expanded"}
        className="mx-auto w-full max-w-[820px] rounded-2xl border border-line bg-elevated px-3.5 py-2.5"
      >
        {collapsed ? (
          <div className="flex flex-col gap-1 text-[12.5px]">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-muted">
                <ListTodo size={12} aria-hidden="true" className="shrink-0" />
                <span data-open-tasks-heading="" className="truncate">
                  {t("chat.openTasks.regionLabel")}
                </span>
                {openTasks.length > 1 && (
                  <span className="shrink-0 rounded-full bg-pill-soft px-1.5 py-px text-[10.5px] font-medium text-fg/75 tabular-nums">
                    {openTasks.length}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => setPeekWhileWorking(true)}
                aria-expanded={false}
                className="inline-flex min-h-7 shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] text-muted hover:bg-hover hover:text-fg"
              >
                {t("chat.openTasks.show")}
                <ChevronDown size={12} aria-hidden="true" />
              </button>
            </div>
            <div className="flex min-w-0 items-center gap-2">
              <StatusBadge status={top.status} />
              <span className="min-w-0 truncate font-medium text-fg" title={top.title}>
                {top.title}
              </span>
              {rest.length > 0 && (
                <span className="shrink-0 text-[11.5px] text-muted">
                  {t("chat.openTasks.moreCompact", { count: rest.length })}
                </span>
              )}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-muted">
                <ListTodo size={12} aria-hidden="true" className="shrink-0" />
                <span data-open-tasks-heading="" className="truncate">
                  {t("chat.openTasks.regionLabel")}
                </span>
                {openTasks.length > 1 && (
                  <span className="shrink-0 rounded-full bg-pill-soft px-1.5 py-px text-[10.5px] font-medium text-fg/75 tabular-nums">
                    {openTasks.length}
                  </span>
                )}
              </div>
              {working && (
                <button
                  type="button"
                  aria-expanded={true}
                  onClick={() => setPeekWhileWorking(false)}
                  className="inline-flex min-h-7 shrink-0 items-center rounded-md px-2 py-1 text-[11.5px] text-muted hover:bg-hover hover:text-fg"
                >
                  {t("chat.openTasks.collapse")}
                </button>
              )}
            </div>

            <TaskRow
              task={top}
              busyAction={busy?.id === top.id ? busy.action : null}
              disabled={busy !== null}
              resumeDisabled={resumeDisabled}
              onResume={(item) => void handleResume(item)}
              onDone={(item) => void updateStatus(item, "done", "done")}
              onDismiss={(item) => void updateStatus(item, "cancelled", "dismiss")}
            />

            {rest.length > 0 && (
              <>
                {listExpanded && (
                  <div
                    className="scroll-thin flex max-h-[40vh] flex-col divide-y divide-line/60 overflow-y-auto border-t border-line pt-2 pr-0.5"
                    data-open-tasks-extra=""
                  >
                    {rest.map((task) => (
                      <div key={task.id} className="py-2 first:pt-0 last:pb-0">
                        <TaskRow
                          task={task}
                          busyAction={busy?.id === task.id ? busy.action : null}
                          disabled={busy !== null}
                          resumeDisabled={resumeDisabled}
                          onResume={(item) => void handleResume(item)}
                          onDone={(item) => void updateStatus(item, "done", "done")}
                          onDismiss={(item) => void updateStatus(item, "cancelled", "dismiss")}
                        />
                      </div>
                    ))}
                  </div>
                )}
                <div className="flex items-center justify-between border-t border-line/60 pt-1">
                  <button
                    type="button"
                    aria-expanded={listExpanded}
                    onClick={() => setListExpanded((open) => !open)}
                    className="inline-flex min-h-7 items-center gap-1 rounded-md px-1.5 py-1 text-[12px] text-muted hover:bg-hover hover:text-fg"
                  >
                    <ChevronDown
                      size={13}
                      aria-hidden="true"
                      className={clsx("transition-transform", listExpanded && "rotate-180")}
                    />
                    {listExpanded
                      ? t("chat.openTasks.showFewer")
                      : t("chat.openTasks.showMore", { count: rest.length })}
                  </button>
                </div>
              </>
            )}

            {error && (
              <p role="alert" className="text-[12px] text-danger">
                {error}
              </p>
            )}
          </div>
        )}
      </aside>
    </div>
  );
}
