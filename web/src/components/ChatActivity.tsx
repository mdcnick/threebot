import { memo, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { ChevronDown, CloudOff, RefreshCw } from "lucide-react";
import { ActivityAvatar } from "./ActivityAvatar";
import { useRuntimeWork } from "../lib/runtimeApi";
import { sameActivity, withBackground, type ActivityStep, type ChatActivity } from "../lib/transcript";
import { useT, type TranslateFn } from "../i18n";
import type { Bot } from "../lib/types";
import "./ChatActivity.css";

type Look = { shape: Bot["shape"]; color: Bot["color"]; picture: Bot["avatarImage"]; petdex: Bot["avatarPetdex"]; animation: Bot["avatarAnimation"] };

/** Phases where the run is actually moving; only these animate. */
const MOVING = new Set<ChatActivity["phase"]>(["preparing", "working", "background"]);

function elapsed(since: string | null, now: number) {
  const start = since ? Date.parse(since) : NaN;
  if (!Number.isFinite(start)) return null;
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = seconds % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

/** What the collapsed line says: the live step, then helpers and background work when known. */
export function activitySummary(activity: ChatActivity, t: TranslateFn) {
  const parts = [t(activity.key)];
  if (activity.helpers.length && activity.key !== "chat.activity.helper") parts.push(t("chat.activity.helpers", { count: activity.helpers.length }));
  if (activity.background && activity.phase !== "background") parts.push(t("chat.activity.backgroundSuffix"));
  return parts.join(" · ");
}

/**
 * The thread's live activity under the transcript: one small line that says what is happening now
 * and opens to the run's recent steps, helpers and background work. Nothing rotates on a timer.
 *
 * Background work comes from the conversation's runtime work, the same retained stream the chat's
 * work panel already holds open, so this opens no stream of its own. It is read only while the chat
 * is live: a saved copy or a lost connection can't vouch for it.
 */
export function ChatActivityLine({ threadId, activity, live, ...look }: Look & { threadId: string | null; activity: ChatActivity | null; live: boolean }) {
  // One tree whether live or not, so losing the connection updates the line (and its live region) in place.
  return threadId ? <WithBackground threadId={threadId} activity={activity} live={live} {...look} /> : <ActivityLine threadId={null} activity={activity} {...look} />;
}

function WithBackground({ threadId, activity, live, ...look }: Look & { threadId: string; activity: ChatActivity | null; live: boolean }) {
  const work = useRuntimeWork(threadId);
  const background = live && work.loaded && work.background;
  return <ActivityLine threadId={threadId} activity={withBackground(activity, background)} {...look} />;
}

const ActivityLine = memo(function ActivityLine({ threadId, activity, shape, color, picture, petdex, animation }: Look & { threadId: string | null; activity: ChatActivity | null }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const phase = activity?.phase ?? null;
  // Once there is nothing to say, the next activity starts collapsed.
  useEffect(() => { if (!phase) setOpen(false); }, [phase]);
  // Announce transitions, not every step: the step changes too often to read out.
  const announce = !phase ? "" : phase === "waiting-user" ? t("chat.status.waiting") : phase === "offline" || phase === "catching-up" || phase === "paused" ? t(activity!.key) : t("chat.status.working");
  if (!activity) return <span className="sr-only" role="status" aria-live="polite" />;
  const moving = MOVING.has(activity.phase);
  const summary = activitySummary(activity, t);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !open) return;
    event.stopPropagation();
    setOpen(false);
    toggle.current?.focus();
  };
  return (
    <div className="chat-activity fade-up" data-phase={activity.phase} onKeyDown={onKeyDown}>
      <span className="sr-only" role="status" aria-live="polite">{announce}</span>
      <button
        ref={toggle}
        type="button"
        className="chat-activity-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        aria-description={t("chat.activity.toggle")}
        onClick={() => setOpen((value) => !value)}
      >
        {activity.phase === "offline" ? <CloudOff size={16} aria-hidden="true" className="chat-activity-icon" />
          : activity.phase === "catching-up" ? <RefreshCw size={16} aria-hidden="true" className="chat-activity-icon" />
          : <ActivityAvatar threadId={threadId} status={activity.phase === "waiting-user" ? "waiting" : "working"} shape={shape} color={color} picture={picture} petdex={petdex} animation={animation} size={24} className={moving ? "chat-activity-live" : undefined} />}
        <span className="chat-activity-label">{summary}</span>
        <ChevronDown size={16} aria-hidden="true" className={clsx("chat-activity-chevron", open && "is-open")} />
      </button>
      {open && <ActivityDetails id={panelId} activity={activity} />}
    </div>
  );
}, (previous, next) => previous.threadId === next.threadId && sameActivity(previous.activity, next.activity)
  && previous.shape === next.shape && previous.color === next.color && previous.picture === next.picture && previous.petdex === next.petdex && previous.animation === next.animation);

function ActivityDetails({ id, activity }: { id: string; activity: ChatActivity }) {
  const t = useT();
  const live = MOVING.has(activity.phase) || activity.phase === "paused";
  // The clock ticks only while the details are open and the run is live.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live || !activity.startedAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live, activity.startedAt]);
  const time = live ? elapsed(activity.startedAt, now) : null;
  const hint = activity.phase === "waiting-user" ? t("chat.activity.pendingHint")
    : activity.phase === "offline" ? t("chat.activity.offlineHint")
    : activity.phase === "catching-up" ? t("chat.activity.catchingUpHint") : null;
  const showSteps = activity.phase === "working" || activity.phase === "paused" || activity.phase === "preparing";
  return (
    <div id={id} className="chat-activity-details">
      {hint && <p>{hint}</p>}
      {time && <p className="chat-activity-elapsed">{t("chat.activity.elapsed", { time })}</p>}
      {showSteps && (
        <section aria-label={t("chat.activity.steps")}>
          <p className="chat-activity-heading" aria-hidden="true">{t("chat.activity.steps")}</p>
          {activity.steps.length ? (
            <ol className="chat-activity-steps">{activity.steps.map((step) => <StepRow key={step.id} step={step} />)}</ol>
          ) : <p>{t("chat.activity.noSteps")}</p>}
        </section>
      )}
      {activity.helpers.length > 0 && (
        <section aria-label={t("chat.activity.helpersHeading")}>
          <p className="chat-activity-heading" aria-hidden="true">{t("chat.activity.helpersHeading")}</p>
          <ul className="chat-activity-steps">
            {activity.helpers.map((helper) => (
              <li key={helper.id} data-state="running">
                <span className="chat-activity-dot" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block chat-activity-step-title">{helper.title ?? t("chat.activity.helperUntitled")}</span>
                  {helper.progress && <ExpandableDetail text={helper.progress} />}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {activity.background && (
        <section className="chat-activity-background" aria-label={t("chat.activity.background")}>
          <p className="chat-activity-heading" aria-hidden="true">{t("chat.activity.background")}</p>
          <p className="chat-activity-background-note">{t("chat.activity.backgroundNote")}</p>
        </section>
      )}
    </div>
  );
}

const LONG_DETAIL_THRESHOLD = 72;

function ExpandableDetail({ text, mono = false }: { text: string; mono?: boolean }) {
  const isLong = text.length > LONG_DETAIL_THRESHOLD || text.includes("\n");
  const [expanded, setExpanded] = useState(false);

  if (!isLong) {
    return (
      <span className={clsx("chat-activity-detail", mono && "is-mono")} title={text}>
        {text}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={clsx("chat-activity-detail", "chat-activity-detail-toggle", expanded && "is-expanded", mono && "is-mono")}
      aria-expanded={expanded}
      title={expanded ? undefined : text}
      onClick={() => setExpanded((value) => !value)}
    >
      {text}
    </button>
  );
}

function StepRow({ step }: { step: ActivityStep }) {
  const t = useT();
  const state = step.state === "running" ? t("chat.activity.stepRunning") : step.state === "failed" ? t("chat.activity.stepFailed") : t("chat.activity.stepDone");
  const isMono = step.key === "chat.activity.commands" || step.key === "chat.activity.code" || step.key === "chat.activity.files" || step.key === "chat.activity.file";
  return (
    <li data-state={step.state}>
      <span className="chat-activity-dot" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="block chat-activity-step-title">
          {t(step.key)}
          {step.count > 1 && <span className="chat-activity-detail-inline"> {t("chat.activity.repeat", { count: step.count })}</span>}
          <span className="sr-only">, {state}</span>
        </span>
        {step.detail && <ExpandableDetail text={step.detail} mono={isMono} />}
      </span>
    </li>
  );
}
