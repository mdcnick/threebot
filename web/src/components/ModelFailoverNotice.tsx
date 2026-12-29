// Says which model took over a conversation and why, after the gateway moved a failed turn to the backup
// model (server/model-failover.mts), and offers to switch back. A failover the gateway declined says why
// too, so a Bot that stopped on a usage limit is never a silent mystery. Local conversations only: the
// gateway watches its own machine's T3.
import { useEffect, useState } from "react";
import { ArrowLeftRight, X } from "lucide-react";
import { useT } from "../i18n";
import { failoverEvents, failoverModelLabel, type FailoverEvent } from "../lib/modelFailover";
import { threadClient, threadTarget } from "../lib/t3";
import { botMainThreadKey, setBotMainThreadModel, toast, useApp } from "../store";
import { watchFailover } from "../store/events";
import type { Bot, Provider } from "../lib/types";

const DISMISSED_KEY = "threebot.failover.dismissed";
/** A notice older than this is history, not news. */
const FRESH_MS = 24 * 60 * 60_000;

function dismissed(): string[] {
  try {
    const saved = JSON.parse(window.localStorage.getItem(DISMISSED_KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : [];
  } catch { return []; }
}

function dismiss(id: string) {
  try { window.localStorage.setItem(DISMISSED_KEY, JSON.stringify([...dismissed().filter((entry) => entry !== id), id].slice(-50))); } catch { /* Private browsing: it hides for this view only. */ }
}

/** The notice worth showing now: the newest decision, if it is recent and not dismissed. */
export function noticeFor(events: readonly FailoverEvent[], hidden: readonly string[], now = Date.now()): FailoverEvent | null {
  const newest = events[0];
  if (!newest || hidden.includes(newest.id)) return null;
  return now - Date.parse(newest.at) < FRESH_MS ? newest : null;
}

/** What happened, in one sentence: who took over from whom and why, or why nothing did. */
export function failoverMessage(event: FailoverEvent, t: ReturnType<typeof useT>, providers: readonly Provider[]): string {
  const from = failoverModelLabel(event.from, providers);
  const reason = t(`failover.reason.${event.reason}`);
  return event.outcome === "retried" && event.to
    ? t("failover.retried", { to: failoverModelLabel(event.to, providers), from, reason })
    : t("failover.skipped", { from, reason, why: t(`failover.skip.${event.skip ?? "no_candidate"}`) });
}

/** The newest failover of one of this machine's routines, under its advanced options. */
export function RoutineFailoverLine({ taskId }: { taskId: string }) {
  const t = useT();
  const providers = useApp((s) => s.providers);
  const [event, setEvent] = useState<FailoverEvent | null>(null);
  useEffect(() => {
    let controller = new AbortController();
    const load = () => {
      controller.abort();
      controller = new AbortController();
      failoverEvents({ task: taskId }, controller.signal).then((events) => setEvent(events[0] ?? null), () => {});
    };
    load();
    const stop = watchFailover((scope) => { if (!scope.taskId || scope.taskId === taskId) load(); });
    return () => { stop(); controller.abort(); };
  }, [taskId]);
  if (!event) return null;
  return (
    <p className="routine-failover-line mt-2 break-words text-[12px] text-muted" data-outcome={event.outcome}>
      <span className="font-medium text-fg">{t("routine.fallback.last")}</span> · {failoverMessage(event, t, providers)}
      {event.result && <span className={event.result === "failed" ? " text-danger" : ""}> {t(`failover.result.${event.result}`)}.</span>}
    </p>
  );
}

export function ModelFailoverNotice({ bot, threadId }: { bot: Bot; threadId: string | null }) {
  const t = useT();
  const providers = useApp((s) => s.providers);
  const current = useApp((s) => (threadId ? s.threads[threadId]?.modelSelection : undefined));
  const [events, setEvents] = useState<FailoverEvent[]>([]);
  const [hidden, setHidden] = useState<string[]>(() => dismissed());
  const [busy, setBusy] = useState(false);
  const target = threadId ? threadTarget(threadId) : null;
  const rawId = target && !target.environmentId ? target.threadId : null;

  useEffect(() => {
    if (!rawId) { setEvents([]); return; }
    let controller = new AbortController();
    const load = () => {
      controller.abort();
      controller = new AbortController();
      failoverEvents({ thread: rawId }, controller.signal).then(setEvents, () => { /* Nothing to show is the safe answer. */ });
    };
    load();
    const stop = watchFailover((scope) => { if (!scope.threadId || scope.threadId === rawId) load(); });
    return () => { stop(); controller.abort(); };
  }, [rawId]);

  const event = noticeFor(events, hidden);
  if (!event || !threadId) return null;
  const from = failoverModelLabel(event.from, providers);
  const close = () => { dismiss(event.id); setHidden((prev) => [...prev, event.id]); };
  // Only while the conversation is still on the model that took over: after a manual change there is nothing to undo.
  const canSwitchBack = event.outcome === "retried" && !!event.to && current?.instanceId === event.to.instanceId && current.model === event.to.model;
  const switchBack = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (threadId === botMainThreadKey(bot) || threadId === bot.mainThreadId) {
        // A usage-limit failover moved only the main chat, so switching back must not change the default for new chats.
        const write = await setBotMainThreadModel(bot.slug, event.from);
        if (write.status === "saved") {
          toast(t("failover.switchedBack", { model: from }));
          close();
        } else {
          toast(write.error || t("bots.details.changeModelError"));
        }
        return;
      }
      await threadClient(threadId).dispatch({ type: "thread.model-selection.set", threadId: threadTarget(threadId).threadId, modelSelection: event.from });
      toast(t("failover.switchedBack", { model: from }));
      close();
    } catch (error) {
      toast(error instanceof Error ? error.message : t("bots.details.changeModelError"));
    } finally { setBusy(false); }
  };
  const message = failoverMessage(event, t, providers);
  return (
    <div className="model-failover-notice mb-3 flex min-w-0 items-start gap-2.5 rounded-xl border border-line bg-card px-3.5 py-2.5 text-[13px]" role="status" data-outcome={event.outcome}>
      <ArrowLeftRight size={14} className="mt-[3px] shrink-0 text-muted" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="break-words"><span className="font-medium">{t("failover.title")}</span><span className="text-muted"> · {message}</span></p>
        {(event.result || canSwitchBack) && (
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
            {event.result && <span className={event.result === "failed" ? "text-[12px] text-danger" : "text-[12px] text-muted"}>{t(`failover.result.${event.result}`)}</span>}
            {canSwitchBack && (
              <button type="button" disabled={busy} onClick={() => void switchBack()} className="max-w-full truncate rounded-full bg-pill px-3 py-1 text-[12.5px] font-medium text-pill-fg disabled:opacity-50">
                {t("failover.switchBack", { model: from })}
              </button>
            )}
          </div>
        )}
      </div>
      <button type="button" onClick={close} aria-label={t("failover.dismiss")} className="grid size-6 shrink-0 place-items-center rounded-md text-muted hover:bg-hover hover:text-fg">
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  );
}
