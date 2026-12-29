import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, X } from "lucide-react";
import { Avatar } from "./Avatar";
import { DateSep, MessageTime } from "./Cards";
import { botTextColor } from "../lib/character";
import { BotBubble } from "./Chat";
import { HandoffState } from "./HandoffState";
import { localEnvironment, threadTarget } from "../lib/t3";
import { IconButton, Spinner } from "./ui";
import { hasPendingCancel } from "./optionalView";
import { botMainThreadKey, openExchange, retryThread, sendMessage, useApp, watchThread } from "../store";
import { botExchange, observedPeerStreak } from "../lib/botMessages";
import { startsDay, useLocalCalendar } from "../lib/messageTime";
import type { Bot } from "../lib/types";

/** The streak at which two Bots talking to each other is worth telling the user about. */
const ADVISORY_STREAK = 8;

export function BotExchange({ bot, other }: { bot: Bot; other: Bot }) {
  useLocalCalendar();
  const leftKey = botMainThreadKey(bot);
  const rightKey = botMainThreadKey(other);
  const left = useApp(s => leftKey ? s.threadData[leftKey] : undefined);
  const right = useApp(s => rightKey ? s.threadData[rightKey] : undefined);
  const offline = useApp((s) => s.offline);
  const scroller = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const [dismissed, setDismissed] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);
  useEffect(() => {
    const cleanups = [leftKey, rightKey].flatMap((id) => id ? [watchThread(id, false)] : []);
    const previousFocus = document.activeElement;
    close.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.isComposing &&
        event.keyCode !== 229 &&
        !event.defaultPrevented &&
        !useApp.getState().dialog &&
        !document.querySelector(".side-chat-sheet") &&
        !hasPendingCancel()
      ) {
        openExchange(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => { for (const cleanup of cleanups) cleanup(); window.removeEventListener("keydown", onKey); if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true }); };
  }, [leftKey, rightKey]);
  const localEnvironmentId = useApp(() => localEnvironment());
  const [entries, streak] = useMemo(() => {
    // Bare senderThreadId values are local to the machine that emitted them.
    if (!leftKey || !rightKey || threadTarget(leftKey).environmentId !== threadTarget(rightKey).environmentId) return [[], 0] as const;
    const items = [...Object.values(left?.items ?? {}), ...Object.values(right?.items ?? {})];
    const pair = [bot.mainThreadId!, other.mainThreadId!] as const;
    // Their shared machine by its canonical id: a send that names it is still between the two.
    const machine = threadTarget(leftKey).environmentId ?? localEnvironmentId;
    return [botExchange(items, ...pair, machine), observedPeerStreak(items, ...pair, machine)] as const;
  }, [leftKey, rightKey, left?.items, right?.items, bot.mainThreadId, other.mainThreadId, localEnvironmentId]);
  // The advisory sits at the end of the transcript, so it scrolls into view the moment it appears.
  const advisory = streak >= ADVISORY_STREAK && !!bot.mainThreadId && !dismissed;
  useLayoutEffect(() => { if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight; }, [entries.length, advisory]);
  const loaded = left?.loaded && right?.loaded;
  const failed = [left?.loadError && leftKey, right?.loadError && rightKey].filter((id): id is string => !!id);
  const loading = !loaded && failed.length === 0;
  const retry = () => { for (const id of failed) retryThread(id); };
  // One send at a time: a second Continue cannot post while the first is in flight.
  const continueExchange = () => {
    const threadId = bot.mainThreadId;
    if (!threadId || sending.current) return;
    sending.current = true;
    setContinuing(true);
    setError("");
    // The Bot's own machine: a Bot hosted elsewhere gets the message there, not on this one.
    void sendMessage(bot.slug, "Continue", [], botMainThreadKey(bot) ?? threadId)
      .then(() => setDismissed(true))
      .catch(() => setError("Could not send. Try again."))
      .finally(() => { sending.current = false; setContinuing(false); });
  };
  return <section data-popover className="bot-exchange absolute inset-0 z-30 flex flex-col bg-chat" aria-label={`Bot exchange between ${bot.name} and ${other.name}`}>
    <header className="flex min-h-[60px] shrink-0 items-center justify-center px-12">
      <div className="flex min-w-0 items-center gap-2 rounded-full bg-elevated px-3 py-2 text-[13.5px]"><Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={22} /><span className="truncate">{bot.name}</span><ArrowLeftRight size={14} className="shrink-0 text-muted" /><Avatar shape={other.shape} color={other.color} picture={other.avatarImage} petdex={other.avatarPetdex} animation={other.avatarAnimation} size={22} /><span className="truncate">{other.name}</span></div>
      <IconButton className="absolute right-3" onClick={() => openExchange(null)} aria-label="Close exchange"><X size={17} /></IconButton>
    </header>
    <div ref={scroller} className="scroll-thin min-h-0 flex-1 overflow-y-auto" aria-label="Bot exchange transcript">
      <div className="mx-auto flex max-w-[960px] flex-col gap-2 px-5 py-6">
        {loading && <div className="flex justify-center py-6 text-muted" role="status"><Spinner /><span className="sr-only">Loading exchange</span></div>}
        {failed.length > 0 && (
          <div className="rounded-xl border border-line p-3 text-[13px]" role="status">
            <div className="flex flex-wrap items-center justify-between gap-x-3">
              <p>Some exchange history could not be loaded. Available messages are shown.</p>
              <button
                type="button"
                className="inline-flex min-h-11 items-center rounded-lg px-2 underline hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                onClick={retry}
              >
                Retry
              </button>
            </div>
          </div>
        )}
        {loaded && failed.length === 0 && !entries.length && <p className="py-8 text-center text-[13px] text-muted">No messages between these Bots yet.</p>}
        {entries.map((entry, index) => {
          const sender = entry.senderThreadId === bot.mainThreadId ? bot : other;
          return <Fragment key={entry.id}>
            {startsDay(entry.at, entries[index - 1]?.at) && <DateSep at={entry.at} />}
            <article className="mb-2 flex items-end gap-2">
              <Avatar shape={sender.shape} color={sender.color} picture={sender.avatarImage} petdex={sender.avatarPetdex} animation={sender.avatarAnimation} size={23} />
              <div className="min-w-0">
                <div className="mb-1.5 ml-3 flex flex-wrap items-baseline gap-x-2 text-[12px]" style={{ color: botTextColor(sender.color) }}>
                  <span>{sender.name}</span>
                  <MessageTime at={entry.at} />
                  <HandoffState sender={entry.senderThreadId} recipient={(sender === bot ? rightKey : leftKey)!} id={entry.id} />
                </div>
                <BotBubble text={entry.text} at={entry.at} />
              </div>
            </article>
          </Fragment>;
        })}
        {advisory && (
          <div
            className="mt-2 rounded-xl border border-line p-4 text-[13px]"
            role="region"
            aria-label={`Bot-to-bot advisory: ${ADVISORY_STREAK} messages observed`}
          >
            <p className="font-medium">{ADVISORY_STREAK} bot-to-bot messages observed</p>
            <p className="mt-1">Continue posts a new message from you to {bot.name}. It cannot resume a specific send.</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button
                type="button"
                data-action="continue"
                disabled={continuing || offline}
                className="min-h-11 min-w-11 rounded-lg border border-line bg-elevated px-4 text-[13px] font-medium hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60"
                onClick={continueExchange}
              >
                {continuing ? "Sending…" : `Send "Continue" to ${bot.name}`}
              </button>
              <button
                type="button"
                className="min-h-11 min-w-11 rounded-lg px-3 underline hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                onClick={() => setDismissed(true)}
              >
                Dismiss
              </button>
            </div>
            {error && <p role="alert" className="mt-2 text-danger">{error}</p>}
          </div>
        )}
      </div>
    </div>
    <footer className="flex shrink-0 justify-center px-5 py-5"><button ref={close} onClick={() => openExchange(null)} className="rounded-full bg-elevated px-5 py-2.5 text-[14px] hover:bg-hover">Close Chat</button></footer>
  </section>;
}
