import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import clsx from "clsx";
import { MessageCircle, Plus, Trash2, X } from "lucide-react";
import { IconButton } from "./ui";
import { composerBlocked } from "./ComposerFileDrop";
import { hasBlockingOverlay, hasPendingCancel } from "./optionalView";
import { MOBILE_CHAT_QUERY } from "../lib/chatBehavior";
import { disarmDoubleEsc } from "../lib/doubleEsc";
import { HelpTip } from "./HelpTip";
import { AnchoredPopover } from "./AnchoredPopover";
import { bringBackSideChat, closeSideChat, deleteSideChat, markSideChatShown, openSideChat, setSideChatReady, startSideChat, toast, useApp } from "../store";
import { bringBackRun, sideChatState, sideChatsOf, threadBusy } from "../lib/sideChats";
import type { Bot, ThreadShell } from "../lib/types";
import { useT } from "../i18n";
import { displayTitle, stateLabel, useSideChats, useSideChatsOn } from "./SideChat";

// What the side chat controls open: the list popover, the sheet with the side chat itself, and the list in
// Bot details. Loaded on first use, so a conversation whose side chats stay closed never downloads it.

/** Starts an empty side chat and opens it; `starting` keeps the button from starting two. */
function useNewSideChat(bot: Bot, parentThreadId: string, onStarted?: () => void) {
  const [starting, setStarting] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const start = async () => {
    if (starting) return;
    setStarting(true);
    try { if (await startSideChat(bot, parentThreadId)) onStarted?.(); }
    finally { if (mounted.current) setStarting(false); }
  };
  return { starting, start };
}

function NewSideChatButton({ bot, parentThreadId, className, onStarted, variant = "soft" }: { bot: Bot; parentThreadId: string; className?: string; onStarted?: () => void; variant?: "soft" | "primary" | "ghost" }) {
  const t = useT();
  const { starting, start } = useNewSideChat(bot, parentThreadId, onStarted);
  return <button type="button" className={clsx("side-chat-new", className)} data-variant={variant} disabled={starting} aria-busy={starting || undefined} onClick={() => void start()}>
    <Plus size={14} aria-hidden="true" /><span>{t("chat.sideChats.new")}</span>
  </button>;
}

/** The empty state's words: what a side chat is, for someone who has never opened one. */
function SideChatHint({ className }: { className?: string }) {
  const t = useT();
  return <p className={clsx("side-chat-hint-text", className)}>{t("chat.sideChats.empty")}</p>;
}

function SideChatRows({ chats, current, onOpen }: { chats: ThreadShell[]; current?: string | null; onOpen: (thread: ThreadShell) => void }) {
  const t = useT();
  return <ul className="side-chat-rows scroll-thin" data-popover-scroll>
    {chats.map((chat) => {
      const state = stateLabel(t, chat);
      return <li key={chat.id}>
        <button type="button" className="side-chat-row" aria-current={chat.id === current ? "true" : undefined} onClick={() => onOpen(chat)}>
          <MessageCircle size={14} aria-hidden="true" /><span className="truncate">{displayTitle(t, chat.title)}</span>{state && <span className="side-chat-pill-state" data-state={sideChatState(chat) ?? undefined}>{state}</span>}
        </button>
      </li>;
    })}
  </ul>;
}

/** Every side chat of a conversation and a button for a new one, in the popover anchored to the control that opened it. */
export function SideChatsPopover({ bot, parentThreadId, anchor, id, onClose, onReady }: { bot: Bot; parentThreadId: string; anchor: HTMLElement | null; id?: string; onClose: () => void; onReady?: () => void }) {
  const t = useT();
  const chats = useSideChats(parentThreadId);
  const open = useApp((s) => s.sideChat);
  const on = useSideChatsOn(parentThreadId, bot);
  return <AnchoredPopover anchor={anchor} id={id} className="side-chats-popover" contentKey={chats.length} onClose={onClose} onReady={onReady} lazy label={chats.length ? t("chat.sideChats.titleCount", { count: chats.length }) : t("chat.sideChats.title")}>
    {chats.length
      ? <SideChatRows chats={chats} current={open?.parentThreadId === parentThreadId ? open.threadId : null} onOpen={(chat) => { onClose(); openSideChat(parentThreadId, chat.id); }} />
      : <SideChatHint className="px-2.5 pb-2" />}
    {on && <NewSideChatButton bot={bot} parentThreadId={parentThreadId} variant="primary" className="side-chats-popover-new" onStarted={onClose} />}
  </AnchoredPopover>;
}

/** The conversation itself is the Chat passed as children, embedded over its parent. */
export function SideChatSheet({ bot, parentThreadId, threadId, children }: { bot: Bot; parentThreadId: string; threadId: string; children: ReactNode }) {
  const t = useT();
  const shell = useApp((s) => s.threads[threadId]);
  const parent = useApp((s) => s.threads[parentThreadId]);
  const forkPending = useApp((s) => Boolean(s.pendingSideChatForks[threadId]));
  const runs = useApp((s) => s.threadData[threadId]?.runs);
  const chats = useSideChats(parentThreadId);
  const on = useSideChatsOn(parentThreadId, bot);
  const run = bringBackRun(Object.values(runs ?? {}));
  const [working, setWorking] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const blocked = threadBusy(parent) ? `Bring back when ${bot.name} is idle` : !run ? "Bring back after a finished reply" : null;
  const seenThread = useRef<string | null>(null);
  const panelId = useId();
  const tabsId = useId();
  // A just-started side chat may reach this device a moment after the sheet opens: keep it in the strip.
  const tabs = shell && !chats.some((chat) => chat.id === threadId) ? [shell, ...chats] : chats;

  const sheetRef = useRef<HTMLElement>(null);
  const acknowledgedThread = useRef<string | null>(null);
  const pendingFocusThread = useRef<string | null>(null);
  const dialog = useApp((s) => s.dialog);
  // Keep SideChatPill mounted and busy while the lazy chunk loads; hide it the moment the sheet mounts.
  useLayoutEffect(() => {
    setSideChatReady(true);
    return () => setSideChatReady(false);
  }, []);
  // Acknowledge each opened side chat once — only after the sheet actually mounts, the tab is
  // visible, and no modal, native <dialog open>, or full-screen [data-popover] overlay covers it.
  // If an overlay covered the sheet on mount (e.g. a modal opened over a disappearing pill), also
  // hand focus to the side-chat composer once uncovered if closing the overlay leaves focus stranded.
  useEffect(() => {
    if (acknowledgedThread.current !== threadId) acknowledgedThread.current = null;
    if (pendingFocusThread.current !== threadId) pendingFocusThread.current = null;
    const isCovered = () =>
      Boolean(
        dialog ||
        document.visibilityState === "hidden" ||
        document.querySelector('[data-bot-modal], [aria-modal="true"], dialog[open], [data-popover]:not(.bot-exchange)'),
      );
    const needsAck = Boolean(shell) && acknowledgedThread.current !== threadId;
    const needsFocus = pendingFocusThread.current === threadId || (acknowledgedThread.current !== threadId && isCovered());
    if (!needsAck && !needsFocus) return;
    const handoffFocus = () => {
      if (pendingFocusThread.current !== threadId) return;
      if (isCovered() || hasBlockingOverlay()) return;
      pendingFocusThread.current = null;
      if (typeof window.matchMedia === "function" && window.matchMedia(MOBILE_CHAT_QUERY).matches) return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      const ta = sheetRef.current?.querySelector<HTMLTextAreaElement>(".composer-controls textarea");
      if (ta && !ta.disabled && !ta.readOnly && !composerBlocked(ta)) ta.focus({ preventScroll: true });
    };
    let handoffTimer: number | null = null;
    const settleWhenVisible = (deferFocus: boolean) => {
      if (isCovered()) {
        if (acknowledgedThread.current !== threadId) pendingFocusThread.current = threadId;
        return false;
      }
      if (shell && acknowledgedThread.current !== threadId) {
        acknowledgedThread.current = threadId;
        markSideChatShown(threadId);
      }
      if (pendingFocusThread.current === threadId) {
        if (deferFocus) {
          if (handoffTimer !== null) window.clearTimeout(handoffTimer);
          handoffTimer = window.setTimeout(() => { handoffTimer = null; handoffFocus(); }, 0);
        } else {
          handoffFocus();
        }
      }
      return true;
    };
    if (settleWhenVisible(false)) return;
    const onCheck = () => {
      if (settleWhenVisible(true)) stopObserving();
    };
    const observer = new MutationObserver(onCheck);
    const stopObserving = () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", onCheck);
    };
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-modal", "data-bot-modal", "open", "data-popover"],
    });
    document.addEventListener("visibilitychange", onCheck);
    return () => {
      stopObserving();
      if (handoffTimer !== null) window.clearTimeout(handoffTimer);
    };
  }, [threadId, Boolean(shell), dialog]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || event.defaultPrevented || hasBlockingOverlay() || hasPendingCancel()) return;
      event.preventDefault();
      event.stopPropagation();
      disarmDoubleEsc();
      closeSideChat();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, []);
  // Deleted here or on another device (even while the parent chat was unmounted):
  // switch to a surviving side chat for this parent, or close if none remain.
  useEffect(() => {
    if (shell) {
      seenThread.current = threadId;
      return;
    }
    if (seenThread.current === threadId || (parent && !forkPending)) {
      const state = useApp.getState();
      const next = sideChatsOf(state.threads, parentThreadId, state.deletingSideChats).find((chat) => chat.id !== threadId);
      if (next) openSideChat(parentThreadId, next.id);
      else closeSideChat();
    }
  }, [shell, parent, forkPending, threadId, parentThreadId]);
  // Delete asks again for each side chat.
  useEffect(() => { setConfirming(false); }, [threadId]);

  const act = async (action: () => Promise<void>) => {
    setWorking(true);
    try { await action(); }
    catch (error) { toast(error instanceof Error ? error.message : "That didn't work. Try again."); }
    finally { setWorking(false); }
  };
  // Arrow keys move between tabs; Enter or a click switches, so the chat isn't swapped on every key.
  const moveFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const list = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const index = list.findIndex((tab) => tab === document.activeElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? list.length - 1 : (index + (event.key === "ArrowLeft" ? -1 : 1) + list.length) % list.length;
    list[next]?.focus();
  };
  const activeTabId = `${tabsId}-${threadId}`;
  const showTabs = tabs.length > 1;
  return <aside ref={sheetRef} className="side-chat-sheet" role="dialog" aria-label={t("chat.composer.sideChat")}>
    <header className="side-chat-bar">
      <span className="side-chat-heading">
        <span className="flex min-w-0 items-center"><span className="side-chat-title">{displayTitle(t, shell?.title)}</span><HelpTip topic="sideChat" /></span>
        <span className="side-chat-hint">{blocked ?? `Goes into your next message to ${bot.name}`}</span>
      </span>
      <button type="button" className="side-chat-back" disabled={!!blocked || !run || working} onClick={() => run && void act(async () => { await bringBackSideChat(threadId, parentThreadId, run.id); toast(`${bot.name} gets this with your next message`); })}>Bring back</button>
      {confirming
        ? <button type="button" className="side-chat-delete" disabled={working} onClick={() => void act(() => deleteSideChat(threadId))}>Delete?</button>
        : <IconButton title="Delete side chat" aria-label="Delete side chat" onClick={() => setConfirming(true)}><Trash2 size={15} /></IconButton>}
      <IconButton title="Close side chat" aria-label="Close side chat" onClick={closeSideChat}><X size={17} /></IconButton>
    </header>
    {(showTabs || on) && <div className="side-chat-strip">
      {showTabs && <div role="tablist" aria-label={t("chat.sideChats.switcher")} className="side-chat-tabs scroll-thin" onKeyDown={moveFocus}>
        {tabs.map((chat) => {
          const active = chat.id === threadId;
          const state = active ? null : stateLabel(t, chat);
          const title = displayTitle(t, chat.title);
          return <button
            key={chat.id}
            id={`${tabsId}-${chat.id}`}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={active ? panelId : undefined}
            tabIndex={active ? 0 : -1}
            className="side-chat-tab"
            title={state ? `${title} · ${state}` : title}
            onClick={() => { if (!active) openSideChat(parentThreadId, chat.id); }}
          >
            <span className="truncate">{title}</span>
            {state && <span className="side-chats-news" data-state={sideChatState(chat) ?? undefined} role="img" aria-label={state} />}
          </button>;
        })}
      </div>}
      {on && <NewSideChatButton bot={bot} parentThreadId={parentThreadId} variant="ghost" className="side-chat-strip-new" />}
    </div>}
    <div className="side-chat-body" {...(showTabs ? { id: panelId, role: "tabpanel", "aria-labelledby": activeTabId } : {})}>{children}</div>
  </aside>;
}

/** Bot details: every side chat of this conversation, a New side chat button, and what a side chat is when there are none. */
export function SideChatList({ bot, parentThreadId, archived = false }: { bot: Bot; parentThreadId: string; archived?: boolean }) {
  const t = useT();
  const chats = useSideChats(parentThreadId);
  const on = useSideChatsOn(parentThreadId, bot, archived);
  const headingId = useId();
  if (!on && !chats.length) return null;
  return <section aria-labelledby={headingId} className="side-chat-list mb-5">
    <div className="mb-2 flex min-h-8 items-center justify-between gap-2 px-1">
      <h3 id={headingId} className="text-[12.5px] text-muted">{chats.length ? t("chat.sideChats.titleCount", { count: chats.length }) : t("chat.sideChats.title")}</h3>
      {on && <NewSideChatButton bot={bot} parentThreadId={parentThreadId} />}
    </div>
    <div className="overflow-hidden rounded-2xl bg-card p-1">
      {chats.length
        ? <SideChatRows chats={chats} onOpen={(chat) => openSideChat(parentThreadId, chat.id)} />
        : <SideChatHint className="px-2.5 py-2" />}
    </div>
  </section>;
}
