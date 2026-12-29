import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { ArrowLeft, ChevronRight, FolderKanban, Inbox, Map as MapIcon } from "lucide-react";
import { botReferenceKey, openBotMap, openProjects, select, selectThread, useApp, useProjectsOn } from "../store";
import { isSettled } from "../store/botsSlice";
import { readThreadGroupsSetting, remoteShellStreaming } from "../store/threadsSlice";
import { threadKey, threadTarget } from "../lib/t3";
import type { Machine } from "../lib/types";
import type { PendingDraft } from "../../../shared/reviewed-actions.mts";
import { groupedList, placeDifferences, placeOf } from "../lib/threadGroups";
import type { ThreadGroup } from "../lib/types";
import { idleBots, isoDuration, isRecentWork, observableBot, runMinutes, sameLocalDay, type IdleBot, type WorkRow, type WorkStatus } from "../lib/workOverview";
import { Avatar } from "./Avatar";
import { useWorkRows } from "./useWorkOverview";
import { PendingThreadCards } from "./RunControls";
import { ThreadGroupHeading, ThreadPlaceDetail } from "./ThreadGroupHeading";
import { followBoard, isOpenTask, timeAgo, useBoard } from "../lib/projects";
import { useFormat, useT, type Formatters, type MessageKey, type TranslateFn } from "../i18n";
import "./Work.css";

const groups = [
  { id: "needs", labelKey: "nav.needsYou" },
  { id: "working", labelKey: "common.working" },
  { id: "done", labelKey: "common.done" },
] as const satisfies ReadonlyArray<{ id: "needs" | "working" | "done"; labelKey: MessageKey }>;
const allWork = { id: "all", labelKey: "common.all" } as const;
const filters = [allWork, ...groups, { id: "idle", labelKey: "common.idle" }] as const;
type Filter = (typeof filters)[number]["id"];
const step = (key: string) => key === "j" || key === "ArrowDown" ? 1 : key === "k" || key === "ArrowUp" ? -1 : 0;

const STATUS_KEY: Record<WorkStatus, MessageKey> = {
  "Needs you": "nav.needsYou",
  Failed: "common.failed",
  Working: "common.working",
  Completed: "common.completed",
  Stopped: "common.stopped",
  Idle: "common.idle",
};
const DRAFT_KEY = { draft: "draft.review", failed: "draft.failed", sending: "draft.sending" } as const satisfies Record<PendingDraft["state"], MessageKey>;

function emptyMessage(filter: Filter, t: TranslateFn) {
  switch (filter) {
    case "idle": return t("work.idle.empty");
    case "needs": return t("nav.needsYouSummary", { count: 0 });
    case "done": return t("work.idle.noActivity");
    default: return t("nav.workEmpty");
  }
}

function duration(minutes: number, t: TranslateFn) {
  if (minutes === 0) return t("work.elapsed.underMinute");
  const hours = Math.floor(minutes / 60);
  return hours ? t("work.elapsed.hoursMinutes", { hours, minutes: minutes % 60 }) : t("work.elapsed.minutes", { minutes });
}

const NO_MACHINES: Machine[] = [];

/**
 * The time of day, with the short date when it isn't on `day` (today, or the run's start). `zone` adds the
 * time zone's short name, for a range across a clock change (1:50 AM EDT–1:10 AM EST).
 */
const clock = (at: string, format: Formatters, day: string | number, zone = false) => {
  const timeZoneName = zone ? "short" as const : undefined;
  return sameLocalDay(at, day)
    ? format.formatTime(at, { hour: "numeric", minute: "2-digit", timeZoneName })
    : format.formatDate(at, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName });
};
const fullTime = (at: string, format: Formatters, zone = false) => zone
  ? format.formatDate(at, { weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" })
  : format.formatDate(at, { dateStyle: "full", timeStyle: "short" });
/** Whether the local clock's offset from UTC changed between two instants (a daylight saving switch). */
const offsetChanged = (a: string, b: string) => new Date(a).getTimezoneOffset() !== new Date(b).getTimezoneOffset();

function StatusColumn({ status, children }: { status: WorkStatus; children: ReactNode }) {
  const t = useT();
  return <>
    <span className="work-status">
      <span data-work-status={status}>{t(STATUS_KEY[status])}</span>
      {children}
    </span>
    <ChevronRight size={15} aria-hidden="true" className="shrink-0" />
  </>;
}

/**
 * When the run started and, once over, when it stopped and how long it took: "Started 2:14 PM" while it
 * runs, "2:14 PM–2:40 PM · 26m" after. Only times T3 recorded are shown, so a run without a recorded start
 * shows when it ended, and one without a recorded end shows only when it started.
 */
function runTiming(row: WorkRow, now: number, t: TranslateFn, format: Formatters): ReactNode {
  const startedAt = row.startedAt ?? null;
  const endedAt = row.endedAt ?? null;
  if (startedAt && endedAt) {
    const minutes = runMinutes(startedAt, endedAt);
    const zone = offsetChanged(startedAt, endedAt);
    // The range wraps like text, inside a date or time too, so even a two-date range in an indented group
    // on a 320px screen stays out of the status column. Only the short duration keeps together.
    return <span data-work-timing className="min-w-0 break-words tabular-nums">
      <span title={t("work.timing.rangeTitle", { start: fullTime(startedAt, format, zone), end: fullTime(endedAt, format, zone) })}>
        <time dateTime={startedAt}>{clock(startedAt, format, now, zone)}</time>–<wbr /><time dateTime={endedAt}>{clock(endedAt, format, startedAt, zone)}</time>
      </span>
      {minutes !== null && <> <span className="whitespace-nowrap"><span aria-hidden="true">·</span> <time dateTime={isoDuration(minutes)} title={t("work.timing.ranFor", { duration: duration(minutes, t) })}>{duration(minutes, t)}</time></span></>}
    </span>;
  }
  if (endedAt) return <time data-work-timing dateTime={endedAt} title={fullTime(endedAt, format)} className="min-w-0 break-words tabular-nums">{t("work.timing.ended", { time: clock(endedAt, format, now) })}</time>;
  if (!startedAt) return null;
  return <time data-work-timing dateTime={startedAt} title={fullTime(startedAt, format)} className="min-w-0 break-words tabular-nums">{t("work.timing.started", { time: clock(startedAt, format, now) })}</time>;
}

/** What the row's right edge says under its status: how long a run has gone on, or when it ended. */
function RunAge({ row, now }: { row: WorkRow; now: number }) {
  const t = useT();
  const format = useFormat();
  if (row.group === "working") {
    // Only a recorded start: a row ordered by its last message has no honest elapsed time.
    const minutes = runMinutes(row.startedAt, now);
    if (minutes === null) return null;
    const label = duration(minutes, t);
    return <time dateTime={isoDuration(minutes)} title={t("work.timing.runningFor", { duration: label })} className="tabular-nums">{label}</time>;
  }
  if (row.group !== "done" && row.status !== "Failed") return null;
  return <time dateTime={row.at} title={fullTime(row.at, format)} className="tabular-nums">{timeAgo(row.at, now, t, format)}</time>;
}

/** The muted line under a row's title: its Bot, where it runs, and its timing. Wraps on narrow screens. */
function RowDetail({ name, place, timing }: { name: string; place?: ReactNode; timing?: ReactNode }) {
  return <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12.5px] leading-[18px] text-muted">
    <span className="max-w-full truncate">{name}</span>
    {place}
    {timing && <><span aria-hidden="true">·</span>{timing}</>}
  </span>;
}

/** A T3 thread group's rows in one section. Each row shows only what differs from its siblings. */
function WorkGroup({ group, rows, now }: { group: ThreadGroup; rows: WorkRow[]; now: number }) {
  const t = useT();
  const threads = useApp((s) => s.threads);
  const show = placeDifferences(rows.map((row) => row.place ?? placeOf(undefined)));
  // Settle leaves a Bot's own conversation open.
  const settle = rows.filter((row) => threadTarget(row.id).threadId !== row.bot.mainThreadId && !isSettled(threads[row.id])).map((row) => row.id);
  return <li data-work-group={group.id} className="min-w-0 border-b border-line last:border-b-0">
    <ThreadGroupHeading group={group} rows={rows.map((row) => ({ key: row.id, title: row.title }))} settle={settle} />
    <ul aria-label={t("work.groupAria", { name: group.name })} className="ml-3.5 min-w-0 border-l border-line pl-1">
      {rows.map((row) => <WorkItem key={row.id} row={row} now={now} place={row.place && <ThreadPlaceDetail place={row.place} show={show} />} />)}
    </ul>
  </li>;
}

function WorkItem({ row, now, place }: { row: WorkRow; now: number; place?: ReactNode }) {
  const t = useT();
  const format = useFormat();
  const { bot, id, title, status } = row;
  const draft = row.group === "needs" && row.request?.kind === "draft" ? row.request : null;
  const pendingCount = row.group === "needs" && row.request && (row.request.kind === "inline" || row.request.kind === "linked") ? row.request.count : undefined;
  const target = threadTarget(id);
  const route = new URLSearchParams({ bot: botReferenceKey(bot), ...(draft ? {} : { thread: target.threadId }) });
  if (target.environmentId) route.set("environment", target.environmentId);
  const threadLink = `/api/thread-link?environmentId=${encodeURIComponent(target.environmentId ?? "")}&threadId=${encodeURIComponent(target.threadId)}`;
  const href = row.inApp ? `?${route}` : threadLink;
  return <li className="min-w-0 border-b border-line last:border-b-0">
    <a href={href} target={row.inApp ? undefined : "_blank"} rel={row.inApp ? undefined : "noreferrer"} data-work-row className="flex min-h-14 min-w-0 items-center gap-2.5 rounded-xl px-2.5 py-2.5 hover:bg-hover focus-visible:bg-hover" onClick={(event) => {
      if (row.inApp && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        selectThread(bot, draft ? bot.mainThreadId! : id);
      }
    }}>
      <Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={32} />
      <span className="min-w-0 flex-1">
        <span className="block break-words text-[14px] leading-5">{draft ? t("work.draftTo", { to: title }) : title}</span>
        <RowDetail name={bot.name} place={place} timing={draft ? t(DRAFT_KEY[draft.state]) : runTiming(row, now, t, format)} />
      </span>
      <StatusColumn status={status}>
        {pendingCount && pendingCount > 1
          ? <span data-work-pending-count={pendingCount} className="tabular-nums text-muted">{t("nav.workWaitingCount", { count: pendingCount })}</span>
          : <RunAge row={row} now={now} />}
      </StatusColumn>
    </a>
    {row.group === "needs" && row.request && !draft && (row.request.kind === "inline"
      ? <div className="work-request"><PendingThreadCards bot={bot} threadId={id} requestId={row.request.id} /></div>
      : <a className="mx-3 mb-2 inline-flex min-h-11 items-center text-[13px] text-fg underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-pill" target="_blank" rel="noreferrer"
          href={`${threadLink}&handoff=t3`}>{t("nav.workRespondInT3")}</a>)}
  </li>;
}

/** A Bot with nothing current: when it was last at work, if Work knows, and how that run ended. */
function IdleItem({ entry, now }: { entry: IdleBot; now: number }) {
  const t = useT();
  const format = useFormat();
  const { bot, lastActiveAt, lastStatus } = entry;
  const timing = lastActiveAt
    ? <time data-work-timing dateTime={lastActiveAt} title={fullTime(lastActiveAt, format)} className="min-w-0 break-words tabular-nums">{t("work.idle.lastActive", { time: clock(lastActiveAt, format, now) })}</time>
    : <span data-work-timing>{t("work.idle.noActivity")}</span>;
  return <li className="min-w-0 border-b border-line last:border-b-0">
    <a href={`?${new URLSearchParams({ bot: botReferenceKey(bot) })}`} data-work-row data-idle-bot={bot.slug} className="flex min-h-14 min-w-0 items-center gap-2.5 rounded-xl px-2.5 py-2.5 hover:bg-hover focus-visible:bg-hover" onClick={(event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (bot.mainThreadId) selectThread(bot, bot.mainThreadId);
      else select(bot.slug);
    }}>
      <Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={32} />
      <span className="min-w-0 flex-1">
        <span className="block break-words text-[14px] leading-5">{bot.name}</span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12.5px] leading-[18px] text-muted">
          {timing}
          {lastStatus === "Failed" || lastStatus === "Stopped" ? <><span aria-hidden="true">·</span><span className={lastStatus === "Failed" ? "work-failure" : undefined}>{t(lastStatus === "Failed" ? "work.idle.lastFailed" : "work.idle.lastStopped")}</span></> : null}
        </span>
      </span>
      <StatusColumn status="Idle">
        {lastActiveAt && <time dateTime={lastActiveAt} title={fullTime(lastActiveAt, format)} className="tabular-nums">{timeAgo(lastActiveAt, now, t, format)}</time>}
      </StatusColumn>
    </a>
  </li>;
}

function ProjectsLink() {
  const t = useT();
  // Only watch the board while its count is on screen.
  useEffect(() => followBoard(), []);
  const count = useBoard(s => s.status === "ready" ? Object.values(s.items).filter(isOpenTask).length : null);
  return <button type="button" className="inline-flex min-h-10 items-center gap-1.5 rounded-xl px-2 hover:bg-hover" onClick={() => openProjects()} aria-label={t("nav.projects")} aria-description={count === null ? t("nav.projectsDesc") : t("projects.openTodosCount", { count })}>
    <FolderKanban size={16} aria-hidden="true" />{t("nav.projects")}{count !== null && <span className="text-muted tabular-nums">{count}</span>}
  </button>;
}

export function WorkPage({ onBack }: { onBack?: () => void }) {
  const t = useT();
  const rows = useWorkRows();
  const projectsOn = useProjectsOn();
  const bots = useApp(s => s.bots);
  const threads = useApp(s => s.threads);
  const machines = useApp(s => s.machines) ?? NO_MACHINES;
  const botCount = useMemo(() => Object.values(bots).filter(bot => !bot.hidden).length, [bots]);
  const [now, setNow] = useState(Date.now);
  const [selected, setSelected] = useState<(typeof filters)[number]>(allWork);
  const filter = selected.id;
  const allFilter = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // Thread groups may have been turned on or off in T3 Code since each machine was last read.
  useEffect(() => {
    void readThreadGroupsSetting();
    for (const machine of useApp.getState().machines ?? []) {
      if (!machine.local && machine.route === "direct" && machine.status === "online") void readThreadGroupsSetting(machine.environmentId);
    }
  }, []);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  // j/k or the arrow keys move between rows; Enter opens the focused one. Typing in a card is left alone.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const delta = step(event.key);
      if (!delta || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || useApp.getState().dialog) return;
      if (event.target instanceof Element && event.target.closest("input,textarea,select,[contenteditable=true]")) return;
      const links = [...list.current?.querySelectorAll<HTMLElement>("[data-work-row]") ?? []];
      if (!links.length) return;
      event.preventDefault();
      const index = links.indexOf(document.activeElement as HTMLElement);
      links[index < 0 ? delta > 0 ? 0 : links.length - 1 : Math.min(links.length - 1, Math.max(0, index + delta))].focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const visible = rows.filter((row) => isRecentWork(row, now));
  const idle = useMemo(() => {
    const local = machines.find((machine) => machine.local)?.environmentId;
    const environmentKey = (environmentId: string, threadId: string) => environmentId === local ? threadId : threadKey({ environmentId, threadId });
    // Stream liveness isn't store state: it is read again on each tick.
    return idleBots(Object.values(bots), rows, now, (bot) => observableBot(bot, threads, machines, environmentKey, remoteShellStreaming));
  }, [bots, rows, now, threads, machines]);
  const count = (id: Filter) => id === "all" ? visible.length + idle.length : id === "idle" ? idle.length : visible.filter((row) => row.group === id).length;
  const shown = groups.filter(({ id }) => filter === "all" || filter === id);
  const showIdle = (filter === "all" || filter === "idle") && idle.length > 0;
  return <div className="flex min-w-0 flex-1 flex-col">
    <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-3 py-2 sm:px-6">
      {onBack && <button className="grid size-10 place-items-center rounded-full hover:bg-hover" aria-label={t("common.back")} onClick={onBack}><ArrowLeft size={20} aria-hidden="true" /></button>}
      <h1 className="text-[20px] font-medium">{t("nav.work")}</h1>
      <div className="ms-auto flex flex-wrap items-center gap-1 text-[13px]">
        {projectsOn && <ProjectsLink />}
        <button type="button" className="inline-flex min-h-10 items-center gap-1.5 rounded-xl px-2 hover:bg-hover" onClick={openBotMap} aria-label={t("nav.botMap")} aria-description={t("nav.botMapCount", { count: botCount })}>
          <MapIcon size={16} aria-hidden="true" />{t("nav.botMap")}<span className="text-muted tabular-nums">{botCount}</span>
        </button>
      </div>
    </header>
    <div ref={list} aria-keyshortcuts="j k ArrowDown ArrowUp" className="scroll-thin min-h-0 flex-1 overflow-y-auto px-3 pt-4 pb-8 sm:px-6 sm:pt-6">
      <div className="mx-auto flex max-w-[720px] flex-col gap-5">
        <div className="work-filters" role="group" aria-label={t("work.filterAria")}>
          {filters.map((option) => {
            const { id, labelKey } = option;
            const total = count(id);
            return <button key={id} type="button" ref={id === "all" ? allFilter : undefined}
              aria-pressed={filter === id} data-empty={total === 0} onClick={() => setSelected(option)}>
              {t(labelKey)} <span className="work-count">{total}</span>
            </button>;
          })}
        </div>
        {count(filter) === 0 && <div className="flex flex-col items-center gap-2 py-10 text-center text-[14px]">
          <Inbox size={24} className="text-muted" aria-hidden="true" />
          <div role="status">
            {filter !== "all" && <h2 className="mb-1 font-medium">{t(selected.labelKey)}</h2>}
            <p>{emptyMessage(filter, t)}</p>
          </div>
          {count("all") > 0 && <button type="button" className="work-reset" onClick={() => {
            setSelected(allWork);
            allFilter.current?.focus();
          }}><ArrowLeft size={15} aria-hidden="true" />{t("common.all")}</button>}
        </div>}
        {shown.map(({ id, labelKey }) => {
          const items = visible.filter((row) => row.group === id);
          if (!items.length) return null;
          return <section key={id} aria-labelledby={`work-${id}`}>
            <h2 id={`work-${id}`} className={clsx("mb-2 text-[14px] font-medium", filter !== "all" && "sr-only")}>{t(labelKey)}</h2>
            <ul className="rounded-2xl bg-card p-1">
              {groupedList(items, (row) => row.threadGroup ?? null).map((entry) => entry.kind === "row"
                ? <WorkItem key={entry.row.id} row={entry.row} now={now} />
                : <WorkGroup key={`group:${entry.group.id}`} group={entry.group} rows={entry.rows} now={now} />)}
            </ul>
          </section>;
        })}
        {showIdle && <section aria-labelledby="work-idle" data-work-idle>
          <h2 id="work-idle" className={clsx("mb-2 text-[14px] font-medium", filter !== "all" && "sr-only")}>{t("common.idle")}</h2>
          <ul className="rounded-2xl bg-card p-1">
            {idle.map((entry) => <IdleItem key={entry.bot.slug} entry={entry} now={now} />)}
          </ul>
        </section>}
      </div>
    </div>
  </div>;
}
