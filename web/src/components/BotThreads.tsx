import { lazy, Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { ChevronDown } from "lucide-react";
import { botReferenceKey, loadThreadFamily, selectThread, useApp } from "../store";
import { botMainThreadKey, botThreadRows, t3AppLink, type BotThreadRow } from "../lib/botThreads";
import { timeAgo } from "../lib/projects";
import { groupedList, placeDifferences, placeOf, type ThreadPlace } from "../lib/threadGroups";
import type { Bot, ThreadGroup } from "../lib/types";
import { useFormat, useT, type MessageKey, type TranslateFn } from "../i18n";

// T3 thread groups are rare and off by default, so their heading and actions load only when one shows.
const ThreadGroupHeading = lazy(() => import("./ThreadGroupHeading").then((module) => ({ default: module.ThreadGroupHeading })));
const ThreadPlaceDetail = lazy(() => import("./ThreadGroupHeading").then((module) => ({ default: module.ThreadPlaceDetail })));

const LONG_PRESS_MS = 500;
const STATUS_PRIORITY: readonly BotThreadRow["status"][] = ["waiting", "running", "failed", "done", "stopped"];
const TONE = { running: "text-accent", waiting: "text-attention", done: "text-success", failed: "text-danger", stopped: "text-muted" } as const;
const LABEL_KEYS: Record<BotThreadRow["status"], MessageKey> = {
  running: "projects.status.running",
  waiting: "projects.status.waiting",
  done: "common.done",
  failed: "common.failed",
  stopped: "projects.status.stopped",
};

/** Most urgent row status and concise right-aligned count/breakdown for the collapsed header. */
export function botThreadsSummary(
  rows: readonly BotThreadRow[],
  t: TranslateFn,
): { status: BotThreadRow["status"]; text: string; counts: Record<BotThreadRow["status"], number> } {
  const counts: Record<BotThreadRow["status"], number> = { waiting: 0, running: 0, failed: 0, done: 0, stopped: 0 };
  for (const row of rows) counts[row.status] += 1;
  const status = STATUS_PRIORITY.find((candidate) => counts[candidate] > 0) ?? "stopped";
  const parts: string[] = [];
  if (counts.waiting > 0) parts.push(t("botThreads.summary.waiting", { count: counts.waiting }));
  if (counts.running > 0) parts.push(t("botThreads.summary.running", { count: counts.running }));
  if (counts.failed > 0) parts.push(t("botThreads.summary.failed", { count: counts.failed }));
  if (parts.length === 0) {
    if (counts.done > 0) parts.push(t("botThreads.summary.done", { count: counts.done }));
    if (counts.stopped > 0) parts.push(t("botThreads.summary.stopped", { count: counts.stopped }));
    return { status, text: parts.join(" · "), counts };
  }
  const urgentCount = counts.waiting + counts.running + counts.failed;
  if (urgentCount < rows.length) parts.push(t("botThreads.summary.total", { count: rows.length }));
  return { status, text: parts.join(" · "), counts };
}

/** How long a running thread has been going, without the "ago" a past time takes. */
function elapsed(at: string, now: number, t: TranslateFn): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(at)) / 60_000));
  if (!Number.isFinite(minutes)) return "";
  if (minutes === 0) return t("work.elapsed.underMinute");
  const hours = Math.floor(minutes / 60);
  return hours ? t("work.elapsed.hoursMinutes", { hours, minutes: minutes % 60 }) : t("work.elapsed.minutes", { minutes });
}

/** Threads the Bot's main conversation opened and not yet settled. Collapsed by default; tap opens T3, long-press or right-click opens here. */
export function BotThreadsCard({ bot }: { bot: Bot }) {
  const t = useT();
  const panelId = useId();
  const main = bot.mainThreadId;
  const mainKey = botMainThreadKey(bot);
  const scopeKey = `${bot.slug}:${mainKey ?? ""}`;
  const threads = useApp((s) => s.threads);
  const data = useApp((s) => (main ? s.threadData[main] : undefined));
  const local = useApp((s) => s.machines?.find((machine) => machine.local)?.environmentId);
  const bots = useApp((s) => s.bots);
  const machines = useApp((s) => s.threadGroups);
  // Idle subagent children only reach the store through the family read.
  useEffect(() => { if (main) void loadThreadFamily(main); }, [main]);
  const mains = useMemo(() => new Set(Object.values(bots).flatMap((other) => [other.mainThreadId, botMainThreadKey(other)].filter((key): key is string => !!key))), [bots]);
  const rows = useMemo(() => botThreadRows(bot, threads, Object.values(data?.items ?? {}), data?.subagents, { machines, mains }), [bot, threads, data?.items, data?.subagents, machines, mains]);
  // Key disclosure by Bot + scoped main thread so switching commits collapsed on the very first frame.
  const [expandedScope, setExpandedScope] = useState<string | null>(null);
  const expanded = rows.length > 0 && expandedScope === scopeKey;
  useEffect(() => { if (!rows.length) setExpandedScope(null); }, [rows.length === 0]);
  const sectionRef = useRef<HTMLElement>(null);
  const [listMaxHeight, setListMaxHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!expanded) { setListMaxHeight(null); return; }
    const scroller = sectionRef.current?.closest(".chat-scroller");
    if (!(scroller instanceof HTMLElement)) { setListMaxHeight(null); return; }
    const update = () => {
      const available = scroller.clientHeight;
      // Leave room for the disclosure header so expanding in a short viewport never pushes the toggle offscreen.
      setListMaxHeight(available > 0 ? Math.max(88, available - 88) : null);
    };
    update();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(update);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [expanded]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!expanded) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [expanded]);
  if (!rows.length) return null;
  const summary = botThreadsSummary(rows, t);
  const coarse = window.matchMedia("(pointer: coarse)").matches;
  const href = (row: BotThreadRow) => {
    const environmentId = row.environmentId ?? local;
    return environmentId ? t3AppLink(environmentId, row.threadId, coarse) : `?bot=${encodeURIComponent(botReferenceKey(bot))}&thread=${encodeURIComponent(row.threadId)}`;
  };
  return <section
    ref={sectionRef}
    aria-label={t("botThreads.heading")}
    data-bot-threads-state={expanded ? "expanded" : "collapsed"}
    className="bot-threads my-2 w-full max-w-[560px] self-start rounded-2xl border border-line bg-card p-1"
  >
    <h3 className="m-0">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined}
        onClick={() => setExpandedScope((current) => (current === scopeKey ? null : scopeKey))}
        className="flex min-h-9 w-full min-w-0 items-center gap-2 rounded-[12px] px-2.5 py-1.5 text-left hover:bg-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
      >
        <span
          aria-hidden="true"
          data-bot-threads-status={summary.status}
          className={clsx("size-2 shrink-0 rounded-full bg-current", TONE[summary.status], summary.status === "running" && "motion-safe:animate-pulse")}
        />
        <span className="min-w-[6rem] flex-1 truncate text-[12.5px] font-medium text-fg">{t("botThreads.heading")}</span>
        <span data-bot-threads-summary="" title={summary.text} className="min-w-0 truncate text-[12px] tabular-nums text-muted">{summary.text}</span>
        <ChevronDown size={14} aria-hidden="true" className={clsx("shrink-0 text-muted transition-transform motion-reduce:transition-none", expanded && "rotate-180")} />
      </button>
    </h3>
    {expanded && (
      <div
        id={panelId}
        data-bot-threads-list=""
        style={listMaxHeight !== null ? { maxHeight: `min(40vh, ${listMaxHeight}px)` } : undefined}
        className="scroll-thin mt-1 max-h-[40vh] overflow-y-auto border-t border-line/60 pt-1"
      >
        {groupedList(rows, (row) => row.threadGroup).map((entry) => entry.kind === "row"
          ? <BotThreadLink key={entry.row.key} bot={bot} row={entry.row} now={now} href={href(entry.row)} />
          : <BotThreadGroup key={`group:${entry.group.id}`} bot={bot} group={entry.group} rows={entry.rows} home={placeOf(threads[mainKey!])} now={now} href={href} />)}
      </div>
    )}
  </section>;
}

/** The Bot's T3 thread group: its threads in other projects and on other machines, under one heading. */
function BotThreadGroup({ bot, group, rows, home, now, href }: { bot: Bot; group: ThreadGroup; rows: BotThreadRow[]; home: ThreadPlace; now: number; href: (row: BotThreadRow) => string }) {
  const t = useT();
  // Compared with the Bot's own conversation too: a thread on another machine says so.
  const show = placeDifferences([home, ...rows.map((row) => row.place)]);
  const heading = <h4 className="flex min-h-9 items-center gap-2 truncate px-2.5 pt-1.5 pb-0.5 text-[12.5px] text-muted">{group.name} · {rows.length}</h4>;
  return <div data-bot-thread-group={group.id} role="group" aria-label={t("botThreads.groupAria", { name: group.name })} className="min-w-0">
    <Suspense fallback={heading}>
      <ThreadGroupHeading group={group} rows={rows.map((row) => ({ key: row.key, title: row.title }))} settle={rows.map((row) => row.key)} />
    </Suspense>
    <div className="ml-3.5 min-w-0 border-l border-line pl-1">
      {rows.map((row) => <BotThreadLink key={row.key} bot={bot} row={row} now={now} href={href(row)}
        detail={(show.machine || show.project || show.model) && <Suspense fallback={null}><ThreadPlaceDetail place={row.place} show={show} /></Suspense>} />)}
    </div>
  </div>;
}

function BotThreadLink({ bot, row, now, href, detail }: { bot: Bot; row: BotThreadRow; now: number; href: string; detail?: ReactNode }) {
  const t = useT();
  const format = useFormat();
  const timer = useRef<number | undefined>(undefined);
  const opened = useRef(false);
  const openHere = () => { opened.current = true; selectThread(bot, row.key); };
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => cancel, []);
  const time = row.at ? row.status === "running" ? elapsed(row.at, now, t) : timeAgo(row.at, now, t, format) : "";
  return <a
    href={href} target={href.startsWith("https:") ? "_blank" : undefined} rel="noreferrer"
    title={t("botThreads.openTitle", { title: row.title })}
    data-thread-id={row.threadId} data-bot-thread-status={row.status}
    className="flex min-h-11 w-full min-w-0 select-none items-center gap-2.5 rounded-[12px] px-2.5 py-1.5 text-left [-webkit-touch-callout:none] hover:bg-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
    // iOS fires no contextmenu on long-press, so touch gets its own timer; Android and desktop use contextmenu.
    onPointerDown={(e) => { cancel(); opened.current = false; if (e.pointerType !== "mouse") timer.current = window.setTimeout(openHere, LONG_PRESS_MS); }}
    onPointerUp={cancel} onPointerCancel={cancel} onPointerLeave={cancel}
    onContextMenu={(e) => { e.preventDefault(); cancel(); if (!opened.current) openHere(); }}
    onClick={(e) => { if (opened.current) { e.preventDefault(); opened.current = false; } }}
  >
    <span aria-hidden="true" className={clsx("size-2 shrink-0 rounded-full bg-current", TONE[row.status], row.status === "running" && "motion-safe:animate-pulse")} />
    {detail
      ? <span className="flex min-w-0 flex-1 flex-col"><span className="truncate text-[14px] leading-5">{row.title}</span>{detail}</span>
      : <span className="min-w-0 flex-1 truncate text-[14px] leading-5">{row.title}</span>}
    <span className={clsx("shrink-0 text-[12px] tabular-nums", TONE[row.status])}><span className="sr-only">{t(LABEL_KEYS[row.status])} </span>{time}</span>
  </a>;
}
