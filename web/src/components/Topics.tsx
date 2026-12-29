import { useEffect, useId, useRef, useState } from "react";
import clsx from "clsx";
import { ChevronRight, Hash, MessagesSquare } from "lucide-react";
import { AnchoredPopover } from "./AnchoredPopover";
import { loadRoutineOrigins, quietRoutinePass, setDetailsOpen, switchThread, topicsOf, useApp } from "../store";
import { botMainThreadKey } from "../lib/botThreads";
import { MOBILE_LAYOUT_QUERY } from "../lib/layout";
import { isThreadWorking, threadDot, type NotificationDot } from "../lib/notificationDots";
import { timeAgo } from "../lib/projects";
import { shellWithCard } from "../lib/t3Cards";
import type { Topic } from "../lib/topics";
import type { Bot } from "../lib/types";
import { useFormat, useT, type MessageKey } from "../i18n";
import "./Topics.css";

// A Bot's main chat and its topics. Nothing shows until the Bot has a topic.

type RowState = NotificationDot["state"] | "working";
const STATE_KEYS: Record<RowState, MessageKey> = {
  needs_you: "chat.sideChats.state.needsYou",
  failed: "common.failed",
  unread: "chat.sideChats.state.replied",
  working: "chat.sideChats.state.working",
};

/** The Bot's topics; asks the gateway about the ones that may be a routine's run. */
export function useTopics(bot: Bot): Topic[] {
  const { topics, unchecked } = useApp((s) => topicsOf(bot, s));
  const online = useApp((s) => s.connection === "open");
  const asking = unchecked.join("\n");
  useEffect(() => { if (asking && online) void loadRoutineOrigins(asking.split("\n")); }, [asking, online]);
  return topics;
}

/** What a conversation has to say, or null. A failure already seen and a routine's quiet run say nothing. */
function rowState(s: ReturnType<typeof useApp.getState>, threadKey: string, current: boolean): RowState | null {
  const thread = shellWithCard(s, threadKey);
  const dot = threadDot(thread, { viewed: current, quiet: !!thread && quietRoutinePass(thread, s) });
  return dot && !dot.seen ? dot.state : isThreadWorking(thread) ? "working" : null;
}

function TopicRow({ bot, threadKey, title, at, current, onPick }: { bot: Bot; threadKey: string; title: string; at?: string; current: boolean; onPick: (current: boolean) => void }) {
  const t = useT();
  const format = useFormat();
  const state = useApp((s) => rowState(s, threadKey, current));
  return <li>
    <button type="button" className="topic-row" aria-current={current ? "true" : undefined} title={title} onClick={() => { onPick(current); if (!current) switchThread(bot, threadKey); }}>
      {at === undefined ? <MessagesSquare size={14} aria-hidden="true" /> : <Hash size={14} aria-hidden="true" />}
      <span className="truncate">{title}</span>
      {state ? <span className="topic-row-state" data-state={state}>{t(STATE_KEYS[state])}</span>
        : at && <time className="topic-row-state" dateTime={at}>{timeAgo(at, Date.now(), t, format)}</time>}
    </button>
  </li>;
}

/** The main chat, the open topics, and the closed ones folded away unless one of them is the open conversation. */
function TopicRows({ bot, topics, threadId, onPick, onFold }: { bot: Bot; topics: Topic[]; threadId: string | null; onPick: (current: boolean) => void; onFold?: (open: boolean) => void }) {
  const t = useT();
  const main = botMainThreadKey(bot)!;
  const closed = topics.filter((topic) => topic.closed);
  const currentClosed = closed.some((topic) => topic.key === threadId);
  const [showClosed, setShowClosed] = useState(currentClosed);
  useEffect(() => { if (currentClosed) setShowClosed(true); }, [currentClosed, threadId]);
  const row = (topic: Topic) => <TopicRow key={topic.key} bot={bot} threadKey={topic.key} title={topic.thread.title} at={topic.at} current={topic.key === threadId} onPick={onPick} />;
  return <ul className="topic-rows scroll-thin" data-popover-scroll>
    <TopicRow bot={bot} threadKey={main} title={t("bots.details.mainThread")} current={!threadId || threadId === main || threadId === bot.mainThreadId} onPick={onPick} />
    {topics.filter((topic) => !topic.closed).map(row)}
    {closed.length > 0 && <li>
      <button type="button" className="topic-row topic-closed-toggle" aria-expanded={showClosed} onClick={() => { setShowClosed(!showClosed); onFold?.(!showClosed); }}>
        <ChevronRight size={14} aria-hidden="true" className={clsx("transition-transform", showClosed && "rotate-90")} />
        <span className="truncate">{t("chat.topics.closed", { count: closed.length })}</span>
      </button>
    </li>}
    {showClosed && closed.map(row)}
  </ul>;
}

export function TopicsPopover({ bot, topics, threadId, anchor, id, onClose }: { bot: Bot; topics: Topic[]; threadId: string | null; anchor: HTMLElement | null; id?: string; onClose: () => void }) {
  const t = useT();
  const [unfolded, setUnfolded] = useState(false);
  return <AnchoredPopover anchor={anchor} id={id} label={t("chat.topics.title")} contentKey={`${topics.length}:${unfolded}`} onClose={onClose}>
    <TopicRows bot={bot} topics={topics} threadId={threadId} onPick={onClose} onFold={setUnfolded} />
  </AnchoredPopover>;
}

/** The chat header's Topics control, on screens with room for it; the phone has it in the chat's menu and in details. */
export function TopicsButton({ bot, topics, threadId, compact = false }: { bot: Bot; topics: Topic[]; threadId: string | null; compact?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
  const news = useApp((s) => topics.filter(({ key }) => {
    const state = key === threadId ? null : rowState(s, key, false);
    return state && state !== "working";
  }).length);
  useEffect(() => { setOpen(false); }, [threadId]);
  if (!topics.length) return null;
  const label = [t("chat.topics.buttonLabel", { count: topics.length }), news ? t("chat.sideChats.news", { count: news }) : null].filter(Boolean).join(", ");
  return <>
    <button ref={trigger} type="button" className={clsx("topics-trigger", compact && "topics-trigger-compact")} aria-label={label} title={label} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? popoverId : undefined} onClick={() => setOpen((value) => !value)}>
      <Hash size={16} aria-hidden="true" />
      <span className="topics-trigger-label" aria-hidden="true">{t("chat.topics.title")}</span>
      <span className="topics-count" aria-hidden="true">{topics.length}</span>
      {news > 0 && <span className="topics-news" aria-hidden="true" />}
    </button>
    {open && <TopicsPopover bot={bot} topics={topics} threadId={threadId} anchor={trigger.current} id={popoverId} onClose={() => setOpen(false)} />}
  </>;
}

/** Bot details: the same list, above the settings of the conversation that is open. */
export function TopicList({ bot, threadId }: { bot: Bot; threadId: string | null }) {
  const t = useT();
  const topics = useTopics(bot);
  const headingId = useId();
  if (!topics.length) return null;
  return <section aria-labelledby={headingId} className="topic-list mb-5">
    <h3 id={headingId} className="mb-2 px-1 text-[12.5px] text-muted">{t("chat.topics.title")}</h3>
    {/* On a phone details cover the chat: picking the conversation already open closes them. */}
    <div className="overflow-hidden rounded-2xl bg-card p-1"><TopicRows key={bot.slug} bot={bot} topics={topics} threadId={threadId} onPick={(current) => { if (current && matchMedia(MOBILE_LAYOUT_QUERY).matches) setDetailsOpen(false); }} /></div>
  </section>;
}
