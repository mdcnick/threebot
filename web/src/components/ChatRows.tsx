import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { CircleAlert, Clock, ExternalLink, FileText, KeyRound, Monitor, Pencil, Send, Sparkles, Square } from "lucide-react";
import { Avatar } from "./Avatar";
import { SubagentRow } from "./SubagentRow";
import { sameTaskBot } from "../lib/threadFamily";
import { Spinner } from "./ui";
import { assetUrl, openDialog, selectThread, signsFiles, useApp } from "../store";
import { timeAgo } from "../lib/projects";
import { botMainThreadKey } from "../lib/botThreads";
import { threadTarget } from "../lib/t3";
import { clockTime, dayLabel, fullDay, fullTime } from "../lib/messageTime";
import { assetKey, assetSource } from "../lib/assetCopies";
import type { Entry } from "../lib/transcript";
import type { Bot } from "../lib/types";
import { useFormat, useT, type MessageKey } from "../i18n";

export function DateSep({ at }: { at: string }) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return null;
  return <div className="py-3 text-center text-[12px] text-muted"><time dateTime={at} title={fullDay(date)}>{dayLabel(date)}</time></div>;
}

/** A bubble's time of day. Hover shows the full date; a tap toggles it, for touch screens. */
export function MessageTime({ at, align = "start", className }: { at: string; align?: "start" | "end"; className?: string }) {
  const [full, setFull] = useState(false);
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return null;
  const long = fullTime(date);
  return <button type="button" aria-label={long} aria-pressed={full} title={long} onClick={() => setFull((value) => !value)} className={clsx("max-w-full cursor-pointer select-none rounded-sm text-[11px] leading-4 text-muted pointer-coarse:min-h-6 tabular-nums focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent", align === "end" ? "text-end" : "text-start", className)}>
    <time dateTime={at}>{full ? long : clockTime(date)}</time>
  </button>;
}

const EVENT_ICON = {
  routine: <Clock size={13} />,
  memory: <Sparkles size={13} />,
  rename: <Pencil size={12} />,
  send: <Send size={12} />,
  task: <Sparkles size={13} />,
  stop: <Square size={11} />,
  file: <FileText size={13} />,
  vault: <KeyRound size={12} />,
};

export function EventLine({ entry }: { entry: Extract<Entry, { kind: "event" }> }) {
  return (
    <div className="fade-up flex items-center justify-center gap-1.5 py-2 text-[13px] text-muted">
      <span>{entry.text}</span>
      {entry.bot ? <Avatar shape={entry.bot.shape} color={entry.bot.color} picture={entry.bot.avatarImage} petdex={entry.bot.avatarPetdex} animation={entry.bot.avatarAnimation} size={14} /> : entry.icon && entry.icon !== "send" && <span className="opacity-80">{EVENT_ICON[entry.icon]}</span>}
      {entry.strong && <span className="text-fg">{entry.strong}</span>}
    </div>
  );
}

const ROUTINE_STATE_KEY = {
  finished: "bots.routines.statusCompleted",
  passed: "bots.routines.statusPassed",
  failed: "bots.routines.statusFailed",
  waiting: "bots.routines.statusNeedsAttention",
  running: "bots.routines.statusRunning",
  stopped: "bots.routines.statusStopped",
  unavailable: "bots.routines.statusUnavailable",
} as const satisfies Record<string, MessageKey>;

/** A routine's report, derived from T3's run; it is not a model turn and never wakes the Bot. */
export function RoutineReportLine({ entry, bot }: { entry: Extract<Entry, { kind: "routine-report" }>; bot: Bot }) {
  const t = useT();
  const format = useFormat();
  const state = t(ROUTINE_STATE_KEY[entry.state]);
  return (
    <div role="group" aria-label={t("cards.routine.reportAria", { bot: bot.name, title: entry.title, state })} className="fade-up flex flex-wrap items-center justify-start gap-x-2 gap-y-1 py-2 text-left text-[13px] text-muted sm:justify-center sm:text-center">
      <Clock size={13} className="shrink-0 opacity-80" aria-hidden="true" />
      <Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={14} />
      <span className="sr-only">{bot.name}</span>
      <span className="break-words text-fg">{entry.title}</span>
      <span className={clsx("shrink-0", entry.state === "failed" ? "text-danger" : entry.state === "waiting" ? "text-attention" : entry.state === "running" || entry.state === "passed" ? "text-muted" : "text-fg")}>{state}</span>
      <span className={clsx("line-clamp-2 min-w-0 flex-1 sm:line-clamp-1 sm:flex-none", entry.state === "failed" ? "text-danger" : entry.state === "passed" ? "text-muted" : "text-fg")}>{entry.summary}</span>
      <time dateTime={entry.at} className="shrink-0 text-[12px]">{timeAgo(entry.at, Date.now(), t, format)}</time>
      {entry.threadId && <button type="button" aria-label={t("cards.routine.openConversationAria", { title: entry.title })} className="inline-flex min-h-6 min-w-6 shrink-0 items-center px-1 underline underline-offset-2 hover:text-fg max-sm:min-h-11" onClick={() => selectThread(bot, entry.threadId!)}>{t("common.open")}</button>}
    </div>
  );
}

export function CardShell({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={clsx("fade-up my-1.5 w-full max-w-[560px] rounded-[18px] bg-card p-1.5", className)}>{children}</div>;
}

export function CardHeader({ icon, title, status }: { icon: React.ReactNode; title: string; status?: React.ReactNode }) {
  return (
    <div className="flex h-8 items-center gap-2 px-2.5 text-[13px]">
      <span className="text-muted">{icon}</span>
      <span className="font-medium">{title}</span>
      <span className="ml-auto text-[12.5px] text-muted">{status}</span>
    </div>
  );
}

// ---------- subagent ----------
export const SubagentCard = memo(function SubagentCard({ entry, bot, threadId }: { entry: Extract<Entry, { kind: "subagent" }>; bot: Bot; threadId: string }) {
  return <div className="subagent-card fade-up w-full max-w-[560px]"><SubagentRow bot={bot} parentThreadId={threadId} item={entry.item} /></div>;
}, (previous, next) => previous.entry.item === next.entry.item && previous.threadId === next.threadId && sameTaskBot(previous.bot, next.bot));

// ---------- file ----------
export function FileCard({ entry, bot, onOpen }: { entry: Extract<Entry, { kind: "file" }>; bot: Bot; onOpen: (path: string) => void }) {
  const t = useT();
  const name = entry.path.split("/").pop() ?? entry.path;
  return (
    <button onClick={() => onOpen(entry.path)} className="fade-up my-1 flex w-full max-w-[360px] items-center gap-3 rounded-2xl bg-card px-3 py-2.5 text-left hover:bg-active">
      <span className="grid size-9 place-items-center rounded-xl bg-card-inner text-muted">
        <FileText size={16} />
      </span>
      <span className="min-w-0">
        <span className="block truncate text-[14px]">{name}</span>
        <span className="block truncate text-[12px] text-muted">{t("chat.library.botLibrary", { bot: bot.name })}</span>
      </span>
    </button>
  );
}

// ---------- tool screenshot ----------
export function ToolImage({ entry, threadId, botName }: { entry: Extract<Entry, { kind: "image" }>; threadId: string; botName: string }) {
  const t = useT();
  // Only the active conversation can open its live browser. A saved screenshot still opens the original.
  const liveBot = useApp(s => {
    const bot = s.selected && s.bots[s.selected];
    if (!bot || s.settings?.desktop || s.threadData[threadId]?.stale) return null;
    return (s.selectedThreadId ?? botMainThreadKey(bot)) === threadId ? bot.slug : null;
  });
  const signs = useApp((s) => signsFiles(threadId, s.machines));
  const [url, setUrl] = useState<string | null>(null);
  /** The screenshot on screen: its machine starting or ceasing to sign leaves it as it is. */
  const loaded = useRef<string | null>(null);
  const loadKey = JSON.stringify([threadId, entry.item.id, entry.index]);
  useEffect(() => {
    if (loaded.current === loadKey) return;
    loaded.current = null;
    setUrl(null);
    let live = true;
    assetSource(
      () => assetUrl({ _tag: "tool-output-image", threadId, itemId: entry.item.id, index: entry.index }),
      assetKey({ _tag: "tool-output-image", threadId, itemId: entry.item.id, index: entry.index }),
      { owner: `view:${threadId}`, allowed: () => live && signsFiles(threadId) },
    ).then((source) => { if (live) { loaded.current = loadKey; setUrl(source); } }).catch(() => {});
    return () => { live = false; };
  }, [loadKey, signs]);
  if (!url) return null;
  // Signed on every open: the URL behind the thumbnail may have expired, or be this device's copy.
  const openOriginal = () => {
    const tab = window.open("", "_blank");
    assetUrl({ _tag: "tool-output-image", threadId, itemId: entry.item.id, index: entry.index })
      .then((signed) => { if (!signed.startsWith("/t3/")) throw new Error("Invalid asset response"); if (tab) { tab.opener = null; tab.location.href = signed; } })
      .catch(() => tab?.close());
  };
  return (
    <CardShell className="max-w-[420px]">
      <CardHeader icon={<Monitor size={14} />} title={t("bots.tabs.computer")} status={liveBot ? (
        <button type="button" className="min-h-8 font-medium text-accent hover:underline"
          onClick={() => openDialog({ kind: "computer", slug: liveBot })}>{t("chat.openComputer")}</button>
      ) : t("common.done")} />
      {/* The picture may be this device's copy; the original opens from a URL signed now. */}
      <button type="button" aria-label={t("chat.screen.openAria", { bot: botName })} className="block w-full cursor-pointer overflow-hidden rounded-[13px] bg-card-inner p-0" onClick={openOriginal} onAuxClick={(event) => { if (event.button === 1) openOriginal(); }}>
        {/* One that didn't arrive is asked for again once its machine signs. */}
        <img src={url} alt={t("chat.screen.alt", { bot: botName })} className="w-full" onError={() => { loaded.current = null; }} />
      </button>
    </CardShell>
  );
}

export function ErrorLine({ message, detail, link }: { message: string; detail?: string; link?: { href: string; label: string } }) {
  const t = useT();
  return <div className="notice my-1 max-w-[560px]" role="group" aria-label={t("chat.status.failed")}>
    <CircleAlert size={17} aria-hidden="true" className="notice-icon mt-0.5 self-start" />
    <div className="min-w-0 flex-1">
      <p className="font-medium">{message}</p>
      {detail && <p className="mt-1 text-[12.5px]">{detail}</p>}
    </div>
    {link && <a href={link.href} target="_blank" rel="noopener noreferrer" className="mt-1.5 inline-flex items-center gap-1 text-[12.5px] font-medium text-fg underline">{link.label}<ExternalLink size={12} /></a>}
  </div>;
}

export function useBotsByThread(threadId?: string | null) {
  const bots = useApp((s) => s.bots);
  const historical = useApp((s) => s.historicalBots);
  const machine = threadId ? threadTarget(threadId).environmentId ?? "local" : null;
  return useMemo(() => new Map([...Object.values(historical), ...Object.values(bots)].flatMap((b) => {
    const key = botMainThreadKey(b);
    if (!key || (machine && (threadTarget(key).environmentId ?? "local") !== machine)) return [];
    return [[b.mainThreadId!, b] as const];
  })), [bots, historical, machine]);
}

/**
 * Wraps a lazily loaded interactive card/panel with a calm loading placeholder and an explicit
 * retryable alert when an optional chunk fails to load (offline or version skew), so pending
 * approvals, questions, secrets, or safety prompts never disappear silently.
 */
export function RetryableCard({
  label,
  children,
}: {
  label?: string;
  children: (fallbacks: { key: number; loading: ReactNode; failed: ReactNode }) => ReactNode;
}) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const loading = (
    <div role="status" aria-label={label ?? t("common.loading")} className="my-1.5 flex w-full max-w-[560px] items-center gap-2 rounded-[18px] bg-card px-3.5 py-2.5 text-[13px] text-muted">
      <Spinner size={14} />
      <span>{label ?? t("common.loading")}</span>
    </div>
  );
  const failed = (
    <div role="status" className="notice my-1.5 w-full max-w-[560px] justify-between">
      <span>{navigator.onLine === false ? t("chat.needsConnection") : "Couldn't load this card. Try again or reload."}</span>
      <button
        type="button"
        onClick={() => setAttempt((value) => value + 1)}
        className="font-medium text-fg underline underline-offset-2 hover:text-accent"
      >
        {t("common.tryAgain")}
      </button>
    </div>
  );
  return <>{children({ key: attempt, loading, failed })}</>;
}
