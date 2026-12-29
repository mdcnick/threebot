// Routine Bot handoffs on screen: each item a routine handed to another Bot (who asked whom, what was
// asked and answered last, what changed, and every wake, skipped unchanged ask and record-only update
// across runs) in Routines, a short badge on the routine's row, and both sides in each Bot's Activity.
// A link to a routine that isn't on screen (still loading, deleted or unlinked) opens its handoff
// history instead of failing silently.
import { useEffect, useId, useState } from "react";
import clsx from "clsx";
import { ArrowRight, ChevronDown, ChevronLeft, RefreshCw } from "lucide-react";
import { Avatar } from "./Avatar";
import { useT, type TranslateFn } from "../i18n";
import { openExchange, openRoutineHandoff, select, useApp } from "../store";
import { displayTimezone, routineDate } from "../lib/routines";
import {
  handoffAnchor,
  handoffStatus,
  routineHandoffSummary,
  useRoutineHandoffs,
  type HandoffBotInfo,
  type HandoffEvent,
  type HandoffStatus,
  type RoutineHandoff,
  type RoutineHandoffRead,
} from "../lib/routineHandoffs";
import type { Bot, ScheduledTask } from "../lib/types";

const LINK = "flex min-h-10 items-center gap-1 text-[12.5px] text-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fg/40 rounded max-sm:min-h-11";

/** A Bot from the store when it is still there, else as the route described it. */
function useBotInfo(slug: string, fallback?: HandoffBotInfo): HandoffBotInfo {
  const bot = useApp((s) => s.bots[slug]);
  return bot
    ? { slug, name: bot.name, color: bot.color, shape: bot.shape, material: bot.material, avatarImage: bot.avatarImage ?? undefined, avatarPetdex: bot.avatarPetdex ?? undefined }
    : fallback ?? { slug, name: slug };
}

function BotFace({ info, size = 20 }: { info: HandoffBotInfo; size?: number }) {
  return <Avatar shape={info.shape} color={info.color} material={info.material as Bot["material"]} picture={info.avatarImage} petdex={info.avatarPetdex} size={size} still />;
}

function statusLabel(t: TranslateFn, status: HandoffStatus) {
  switch (status) {
    case "refused": return t("bots.routines.handoffs.statusRefused");
    case "unconfirmed": return t("bots.routines.handoffs.statusUnconfirmed");
    case "answered": return t("bots.routines.handoffs.statusAnswered");
    case "waiting": return t("bots.routines.handoffs.statusWaiting");
    case "recorded": return t("bots.routines.handoffs.statusRecorded");
  }
}

function eventLabel(t: TranslateFn, event: HandoffEvent, recipient: string) {
  switch (event.kind) {
    case "woke": return t("bots.routines.handoffs.eventWoke", { name: recipient });
    case "skipped_unchanged": return t("bots.routines.handoffs.eventSkipped");
    case "record_only": return t("bots.routines.handoffs.eventRecorded");
    case "answered": return t("bots.routines.handoffs.eventAnswered", { name: recipient });
    case "failed": return event.reason === "refused" ? t("bots.routines.handoffs.eventRefused") : t("bots.routines.handoffs.eventUnconfirmed");
  }
}

/**
 * A link asked for one group of this routine: bring it into view once the list is on screen, then the
 * request is spent. Until the list has loaded (or while `hold` is set) the request waits, so a slow
 * read never drops it.
 */
function useHandoffFocus(slug: string, routineId: string, data: RoutineHandoffRead | null, hold = false) {
  const focus = useApp((s) => s.routineFocus);
  const focused = focus && focus.slug === slug && focus.routineId === routineId ? focus.handoffId : null;
  useEffect(() => {
    if (!focused || !data || hold) return;
    const card = document.getElementById(handoffAnchor(focused));
    if (card) {
      card.scrollIntoView?.({ block: "center" });
      card.focus({ preventScroll: true });
    }
    useApp.setState({ routineFocus: null });
  }, [focused, data, hold]);
  return focused;
}

function HandoffList({ handoffs, bots, focused }: { handoffs: RoutineHandoff[]; bots: Record<string, HandoffBotInfo>; focused: string | null }) {
  return <ul className="space-y-2">
    {handoffs.map((handoff) => <li key={handoff.id}><HandoffCard handoff={handoff} bots={bots} highlighted={handoff.id === focused} /></li>)}
  </ul>;
}

function LoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  const t = useT();
  return <div role="alert" className="mb-2 flex flex-wrap items-center gap-x-3 rounded-2xl bg-card px-3.5 py-2 text-[13px] text-danger">
    <span>{message}</span>
    <button type="button" onClick={onRetry} className={clsx(LINK, "text-fg")}>{t("common.retry")}</button>
  </div>;
}

/**
 * Details › Routine › Bot handoffs. Shown only when the routine has handed something off; a link from
 * either Bot's Activity opens it with that group in view.
 */
export function RoutineHandoffsSection({ bot, task }: { bot: Bot; task: ScheduledTask }) {
  const t = useT();
  const { data, loading, failed, reload } = useRoutineHandoffs({ routineId: task.id }, `${task.lastRunAt ?? ""}`);
  const headingId = useId();
  const handoffs = data?.handoffs.filter((handoff) => handoff.originBotSlug === bot.slug) ?? [];
  const focused = useHandoffFocus(bot.slug, task.id, data);

  if (!handoffs.length && !failed) return null;
  return <section aria-labelledby={headingId} className="mb-5">
    <div className="mb-1.5 flex items-center px-1 text-[12.5px] text-muted">
      <h3 id={headingId} className="min-w-0 font-normal">{t("bots.routines.handoffs.title")}</h3>
      <button type="button" onClick={reload} disabled={loading} aria-label={t("bots.routines.handoffs.refreshAria")}
        className="ml-auto grid min-h-10 min-w-10 place-items-center rounded-full text-muted hover:text-fg disabled:opacity-40 max-sm:min-h-11">
        <RefreshCw size={13} className={loading ? "animate-spin" : undefined} />
      </button>
    </div>
    <p className="mb-2 px-1 text-[12px] leading-relaxed text-muted">{t("bots.routines.handoffs.intro")}</p>
    {failed && <LoadError message={t("bots.routines.handoffs.loadError")} onRetry={reload} />}
    <HandoffList handoffs={handoffs} bots={data?.bots ?? {}} focused={focused} />
  </section>;
}

/**
 * Details › a routine's handoff history, for a link whose routine isn't on screen: while the Bot's
 * routines are still loading it says so, and once they're in and the routine isn't among them
 * (deleted, unavailable, or not linked to this Bot) it says that, above the handoffs it sent.
 */
export function RoutineHandoffHistory({ bot, routineId, waiting, onBack }: { bot: Bot; routineId: string; waiting: boolean; onBack: () => void }) {
  const t = useT();
  const { data, loading, failed, reload } = useRoutineHandoffs({ routineId });
  // While the routine may still arrive, the link's request stays for the routine's own page.
  const focused = useHandoffFocus(bot.slug, routineId, data, waiting);
  const handoffs = data?.handoffs.filter((handoff) => handoff.originBotSlug === bot.slug) ?? [];
  const title = handoffs.find((handoff) => handoff.routineTitle)?.routineTitle;
  const headingId = useId();
  return <section aria-labelledby={headingId} className="details-content routine-handoff-history scroll-thin min-h-0 flex-1 overflow-y-auto px-4 pb-6">
    <button type="button" onClick={onBack} className={clsx(LINK, "-ml-1 mb-1 text-muted")}><ChevronLeft size={15} aria-hidden="true" />{t("common.back")}</button>
    <h2 id={headingId} tabIndex={-1} className="mb-0.5 px-1 text-[15px] font-medium outline-none">{t("bots.routines.handoffs.historyTitle")}</h2>
    {title && <p className="mb-2 px-1 text-[12.5px] text-muted [overflow-wrap:anywhere]">{title}</p>}
    <p role="status" className="mb-3 px-1 text-[12.5px] leading-relaxed text-muted">
      {waiting ? t("bots.routines.handoffs.historyLoading") : t("bots.routines.handoffs.historyUnavailable", { name: bot.name })}
    </p>
    {failed && <LoadError message={t("bots.routines.handoffs.loadError")} onRetry={reload} />}
    {loading && !data && !failed && <p className="px-1 text-[12.5px] text-muted">…</p>}
    <HandoffList handoffs={handoffs} bots={data?.bots ?? {}} focused={focused} />
  </section>;
}

function HandoffCard({ handoff, bots, highlighted }: { handoff: RoutineHandoff; bots: Record<string, HandoffBotInfo>; highlighted: boolean }) {
  const t = useT();
  const timezone = displayTimezone(useApp((s) => s.settings?.timezone ?? ""));
  const origin = useBotInfo(handoff.originBotSlug, bots[handoff.originBotSlug]);
  const recipient = useBotInfo(handoff.recipientBotSlug, bots[handoff.recipientBotSlug]);
  const recipientBot = useApp((s) => s.bots[handoff.recipientBotSlug]);
  const originBot = useApp((s) => s.bots[handoff.originBotSlug]);
  const recipientHere = Boolean(recipientBot);
  // The exchange view lists one machine's messages between two Bots: across machines it would be
  // empty, so then only the recipient's own conversation is offered.
  const machineOf = (bot: Bot) => bot.activeEnvironmentId ?? bot.environmentId ?? "local";
  const exchangeHere = Boolean(originBot && recipientBot && machineOf(originBot) === machineOf(recipientBot));
  const [open, setOpen] = useState(false);
  const timelineId = useId();
  const status = handoffStatus(handoff);
  const when = (at?: string) => (at ? routineDate(at, timezone) : "");
  const recordedSinceAsk = handoff.lastRecordedAt && (!handoff.lastAskedAt || handoff.lastRecordedAt > handoff.lastAskedAt);
  const counts: [string, number][] = ([
    [t("bots.routines.handoffs.countWoke", { count: handoff.counts.woke }), handoff.counts.woke],
    [t("bots.routines.handoffs.countSkipped", { count: handoff.counts.skipped_unchanged }), handoff.counts.skipped_unchanged],
    [t("bots.routines.handoffs.countRecorded", { count: handoff.counts.record_only }), handoff.counts.record_only],
    [t("bots.routines.handoffs.countAnswered", { count: handoff.counts.answered }), handoff.counts.answered],
    [t("bots.routines.handoffs.countFailed", { count: handoff.counts.failed }), handoff.counts.failed],
  ] as [string, number][]).filter(([, count]) => count > 0);

  return <article id={handoffAnchor(handoff.id)} tabIndex={-1}
    aria-label={t("bots.routines.handoffs.cardAria", { from: origin.name, to: recipient.name, key: handoff.key })}
    className={clsx("rounded-2xl bg-card px-3.5 py-3 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-fg/40", highlighted && "ring-2 ring-fg/30")}>
    <div className="flex flex-wrap items-center gap-1.5">
      <BotFace info={origin} /><span className="font-medium">{origin.name}</span>
      <ArrowRight size={13} className="text-muted" aria-hidden="true" />
      <BotFace info={recipient} /><span className="font-medium">{recipient.name}</span>
      <span className={clsx("ml-auto rounded-full px-2 py-0.5 text-[11px]", status === "refused" ? "text-danger" : status === "waiting" || status === "unconfirmed" ? "bg-active text-fg" : "text-muted")}>{statusLabel(t, status)}</span>
    </div>
    <p className="mt-1 break-all font-mono text-[11.5px] text-muted">{t("bots.routines.handoffs.key", { key: handoff.key })}</p>

    <dl className="mt-2 space-y-1.5">
      <div>
        <dt className="text-[12px] text-muted">{t("bots.routines.handoffs.lastAsked")}{handoff.lastAskedAt ? ` · ${when(handoff.lastAskedAt)}` : ""}</dt>
        <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{handoff.lastAsked ?? <span className="text-muted">{t("bots.routines.handoffs.notAsked")}</span>}</dd>
      </div>
      {recordedSinceAsk && handoff.lastRecorded && <div>
        <dt className="text-[12px] text-muted">{t("bots.routines.handoffs.lastRecorded", { name: recipient.name })} · {when(handoff.lastRecordedAt)}</dt>
        <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{handoff.lastRecorded}</dd>
      </div>}
      <div>
        <dt className="text-[12px] text-muted">{t("bots.routines.handoffs.answer")}{handoff.lastAnsweredAt ? ` · ${when(handoff.lastAnsweredAt)}` : ""}</dt>
        <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{handoff.lastAnswer ?? <span className="text-muted">{t("bots.routines.handoffs.noAnswer")}</span>}</dd>
      </div>
      <div>
        <dt className="text-[12px] text-muted">{t("bots.routines.handoffs.changed")}{handoff.lastEvidenceRev ? <> · <span className="font-mono">{t("bots.routines.handoffs.evidence", { rev: handoff.lastEvidenceRev })}</span></> : null}</dt>
        <dd className="[overflow-wrap:anywhere]">{handoff.lastChangeSummary ?? <span className="text-muted">{t("bots.routines.handoffs.noChange")}</span>}</dd>
      </div>
    </dl>
    {handoff.lastFailure && <p role="status" className="mt-2 text-[12px] text-danger">
      {handoff.lastFailure.reason === "refused"
        ? t("bots.routines.handoffs.failureRefused", { rev: handoff.lastFailure.evidenceRev, name: recipient.name })
        : t("bots.routines.handoffs.failureUnconfirmed", { rev: handoff.lastFailure.evidenceRev, name: recipient.name })}
    </p>}

    {counts.length > 0 && <p className="mt-2 text-[12px] text-muted">{counts.map(([label]) => label).join(" · ")}</p>}

    <div className="mt-1 flex flex-wrap items-center gap-x-4 border-t border-line pt-1">
      {handoff.events.length > 0 && <button type="button" aria-expanded={open} aria-controls={timelineId} onClick={() => setOpen((value) => !value)} className={LINK}>
        <ChevronDown size={13} aria-hidden="true" className={clsx("transition-transform", open && "rotate-180")} />
        {open ? t("bots.routines.handoffs.hideTimeline") : t("bots.routines.handoffs.showTimeline", { count: handoff.events.length })}
      </button>}
      {exchangeHere && <button type="button" className={LINK} onClick={() => { select(handoff.originBotSlug); openExchange(handoff.recipientBotSlug); }}>
        {t("bots.routines.handoffs.openExchange")}
      </button>}
      {recipientHere && <button type="button" className={LINK} onClick={() => select(handoff.recipientBotSlug)}>{t("bots.routines.handoffs.openBot", { name: recipient.name })}</button>}
    </div>
    {open && <ol id={timelineId} className="mt-1 space-y-1 border-l border-line pl-3">
      {[...handoff.events].reverse().map((event, index) => <li key={`${event.at}-${index}`} className="text-[12px]">
        <span className={clsx(event.kind === "failed" ? (event.reason === "refused" ? "text-danger" : "text-muted") : event.kind === "woke" || event.kind === "answered" ? "text-fg" : "text-muted")}>{eventLabel(t, event, recipient.name)}</span>
        <span className="text-muted"> · {when(event.at)}{event.evidenceRev ? <> · <span className="font-mono">{event.evidenceRev}</span></> : null}</span>
        {(event.changeSummary || event.text) && <span className="block text-muted [overflow-wrap:anywhere]">{event.changeSummary ?? event.text}</span>}
      </li>)}
    </ol>}
  </article>;
}

/** The routine row's short pill: how many items it hands off and how many wakes it skipped. */
export function RoutineHandoffBadge({ handoffs, routineId, botSlug }: { handoffs: readonly RoutineHandoff[]; routineId: string; botSlug: string }) {
  const t = useT();
  const summary = routineHandoffSummary(handoffs, routineId, botSlug);
  if (!summary.groups) return null;
  const parts = [t("bots.routines.handoffs.badge", { count: summary.groups })];
  if (summary.skipped) parts.push(t("bots.routines.handoffs.badgeSkipped", { count: summary.skipped }));
  if (summary.failed) parts.push(t("bots.routines.handoffs.countFailed", { count: summary.failed }));
  return <span className={clsx("mt-0.5 inline-flex max-w-full rounded-full bg-pill-soft px-2 py-0.5 text-[11px]", summary.failed ? "text-danger" : "text-muted")}>
    <span className="truncate">{parts.join(" · ")}</span>
  </span>;
}

/**
 * Details › Bot handoffs: the routine handoffs this Bot sent and received, newest first. Each opens the
 * sending Bot's routine with that handoff in view. Nothing to show, no section.
 */
export function BotHandoffsActivity({ bot }: { bot: Bot }) {
  const t = useT();
  const { data, failed, reload } = useRoutineHandoffs({ bot: bot.slug });
  const timezone = displayTimezone(useApp((s) => s.settings?.timezone ?? ""));
  const bots = useApp((s) => s.bots);
  const handoffs = data?.handoffs.slice(0, 6) ?? [];
  if (!handoffs.length && !failed) return null;
  return <div className="details-handoffs mb-5">
    <div className="mb-1.5 px-1 text-[12.5px] text-muted">{t("bots.handoffs.title")}</div>
    {failed && <LoadError message={t("bots.handoffs.loadError")} onRetry={reload} />}
    {handoffs.length > 0 && <ul className="overflow-hidden rounded-2xl bg-card">
      {handoffs.map((handoff) => {
        const sent = handoff.originBotSlug === bot.slug;
        const otherSlug = sent ? handoff.recipientBotSlug : handoff.originBotSlug;
        const other = bots[otherSlug]?.name ?? data?.bots[otherSlug]?.name ?? otherSlug;
        const direction = sent ? t("bots.handoffs.sentTo", { name: other }) : t("bots.handoffs.from", { name: other });
        const status = statusLabel(t, handoffStatus(handoff));
        const routine = handoff.routineTitle ?? t("bots.routines.singular");
        const counts = [
          handoff.counts.woke ? t("bots.routines.handoffs.countWoke", { count: handoff.counts.woke }) : "",
          handoff.counts.skipped_unchanged ? t("bots.routines.handoffs.countSkipped", { count: handoff.counts.skipped_unchanged }) : "",
          handoff.counts.record_only ? t("bots.routines.handoffs.countRecorded", { count: handoff.counts.record_only }) : "",
        ].filter(Boolean).join(" · ");
        const canOpen = Boolean(bots[handoff.originBotSlug]);
        return <li key={handoff.id} className="border-b border-line last:border-0">
          <button type="button" disabled={!canOpen}
            aria-label={t("bots.handoffs.rowAria", { direction, routine, key: handoff.key, status })}
            onClick={() => openRoutineHandoff({ slug: handoff.originBotSlug, routineId: handoff.routineId, handoffId: handoff.id })}
            className="flex min-h-11 w-full items-center gap-2.5 px-3.5 py-2 text-left enabled:hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fg/40">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px]">{direction} <span className="text-muted">· {routine}</span></span>
              <span className="block truncate text-[12px] text-muted">{handoff.key} · {status}{counts ? ` · ${counts}` : ""} · {routineDate(handoff.lastUpdatedAt, timezone)}</span>
            </span>
            {canOpen && <ArrowRight size={14} className="shrink-0 text-muted" aria-hidden="true" />}
          </button>
        </li>;
      })}
    </ul>}
  </div>;
}
