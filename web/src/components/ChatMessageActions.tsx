import { useEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { Check, Copy, Forward, MessageSquareDot, MoreHorizontal, Reply, RotateCcw, SmilePlus, TextCursor, TextQuote, X } from "lucide-react";
import { copyText } from "../lib/t3";
import { markThreadUnread, toggleReaction, toast, useApp } from "../store";
import { MOBILE_CHAT_QUERY } from "../lib/chatBehavior";
import { sentenceAt } from "../lib/reply";
import { optionalView } from "./optionalView";
import "./ChatMessageActions.css";
import { useDraftLauncher } from "./MessageReviews";
import { fullTime } from "../lib/messageTime";
import { inBackSwipeZone } from "../lib/useEdgeSwipe";
import { useT } from "../i18n";

// Full emoji picker and quote-part sheet load only when opened from the message menu.
const EmojiPicker = optionalView(() => import("./EmojiPicker").then((module) => module.EmojiPicker));
const QuoteSelectionSheet = optionalView(() => import("./QuoteSelectionSheet").then((module) => module.QuoteSelectionSheet));

type ActionState = "idle" | "copying" | "copied" | "copy-error" | "marking-unread" | "marked-unread" | "unread-error" | "selection-error";
const QUICK_REACTIONS = ["👍", "👎", "❤️", "😂", "🎉", "😮", "🔥", "👀", "🙏", "😢", "💯"];
type Point = { x: number; y: number };
/** Where the menu opens. `bottom` anchors it above a selection that has no room below; `sentence` marks a long press, `quote` the sentence it picked. */
type MenuAt = Point & { bottom?: number; maxHeight?: number; sentence?: true; quote?: string };

/** The long-press menu goes under the selection, or above it when the selection sits near the composer. */
function menuUnder(range: Range, quote: string | undefined): MenuAt {
  const rect = range.getBoundingClientRect(), view = window.visualViewport;
  const top = view?.offsetTop ?? 0, height = view?.height ?? window.innerHeight;
  const upper = Math.min(rect.top, top + height), lower = Math.max(rect.bottom, top);
  const above = upper - top - 16, below = top + height - lower - 16;
  const anchor = { x: rect.left, sentence: true as const, quote };
  // If the selection fills the viewport, keep the actions reachable over its edge.
  if (Math.max(above, below) < 88) return { ...anchor, y: top + 8, maxHeight: height - 16 };
  if (below >= 360 || below >= above) return { ...anchor, y: lower + 8, maxHeight: below };
  return { ...anchor, y: 0, bottom: document.documentElement.clientHeight - upper + 8, maxHeight: above };
}

// The one floating selection bar: compact beside a desktop selection, a full-width bar on phones.
const BAR_GAP = 8;
const BAR_INSET = 4;
const DESKTOP_BAR = { width: 250, height: 42 };
const MOBILE_BAR_HEIGHT = 104;

/** Place the bar under the selection, flip it above when the bottom is tight, and clamp it inside the view. */
function barInside(rect: { top: number; bottom: number; left: number }, view: VisualViewport | null, mobile: boolean) {
  const x = view?.offsetLeft ?? 0, y = view?.offsetTop ?? 0;
  const width = view?.width ?? window.innerWidth, height = view?.height ?? window.innerHeight;
  const barWidth = mobile ? Math.max(0, width - BAR_GAP * 2) : Math.min(DESKTOP_BAR.width, width - BAR_GAP * 2);
  const barHeight = mobile ? MOBILE_BAR_HEIGHT : DESKTOP_BAR.height;
  const below = y + height - rect.bottom, above = rect.top - y;
  const top = below >= barHeight + BAR_GAP || below >= above
    ? Math.max(y + BAR_INSET, Math.min(rect.bottom + BAR_GAP, y + height - barHeight - BAR_INSET))
    : Math.max(y + BAR_INSET, Math.min(rect.top - barHeight - BAR_GAP, y + height - barHeight - BAR_INSET));
  const left = Math.max(x + BAR_GAP, Math.min(rect.left, x + width - barWidth - BAR_GAP));
  return { left, top, ...(mobile ? { width: barWidth } : {}) };
}

function interactive(target: EventTarget | null) {
  return target instanceof Element && !!target.closest("a,button,input,textarea,select,video,audio,[contenteditable=true]");
}

/** Read the actual rendered message, without its controls or duplicate math
 * trees. Mounting the inert clone lets innerText retain browser block layout. */
function renderedMessageText(body: HTMLElement) {
  if (body.dataset.messageBody === "plain") return body.textContent ?? "";
  const clone = body.cloneNode(true);
  if (!(clone instanceof HTMLElement)) return "";
  for (const math of clone.querySelectorAll(".katex")) {
    const annotation = math.querySelector('annotation[encoding="application/x-tex"]');
    math.replaceWith(document.createTextNode(annotation?.textContent ?? math.querySelector(".katex-html")?.textContent ?? ""));
  }
  for (const control of clone.querySelectorAll('.code-copy-button,.code-block-preview-bar,.mermaid-toolbar,.mermaid-canvas,.md-table-toolbar,.md-table-hint,[role="toolbar"],input,textarea,select,[role="status"],[role="alert"],[hidden],[aria-hidden="true"],.sr-only,svg,script,style')) control.remove();
  const staging = document.createElement("div");
  staging.setAttribute("aria-hidden", "true"); staging.inert = true;
  staging.style.cssText = "position:fixed;left:-100000px;top:0;opacity:0;pointer-events:none;contain:layout style paint;";
  staging.append(clone); document.body.append(staging);
  try { return clone.innerText.trim(); } finally { staging.remove(); }
}

/** Message content stays mounted while actions and native text selection open. */
/** `onRevert` offers "Revert to here" on your own messages: a hover button on desktop, a menu item everywhere. */
export function ChatMessageActions({ text, at, threadId, itemId, runId, onReply, onCite, onRevert, side, children, className = "" }: { text: string; at?: string; threadId?: string; itemId?: string; runId?: string | null; onReply?: (text: string, itemId?: string, partial?: boolean) => void; onCite?: (text: string) => void; onRevert?: () => void; side: "user" | "bot"; children: ReactNode; className?: string }) {
  const t = useT();
  const draft = useDraftLauncher();
  const [position, setPosition] = useState<MenuAt | null>(null);
  const [selectionBar, setSelectionBar] = useState<{ style: CSSProperties; preview?: string } | null>(null);
  const [picking, setPicking] = useState(false);
  const [quoteSheet, setQuoteSheet] = useState<{ text: string; initial?: string } | null>(null);
  const reactions = useApp((s) => threadId && itemId ? s.threadMeta?.[threadId]?.reactions?.[itemId] : undefined);
  const [state, setState] = useState<ActionState>("idle");
  const [selecting, setSelecting] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const copyButton = useRef<HTMLButtonElement>(null);
  const operation = useRef<symbol | null>(null);
  const hold = useRef<{ timer: number; point: Point; pointerId: number } | null>(null);
  const swipe = useRef<(Point & { pointerId: number; dragging: boolean; stopListening: () => void }) | null>(null);
  // Long press selects the sentence and swipe replies with the message, on Bot replies only.
  const citable = !!onCite && side === "bot";
  const swipeable = (!!onReply || !!onCite) && side === "bot";
  const menuOpen = position !== null;
  const sentenceMenu = position?.sentence === true;
  const cancelHold = () => { if (hold.current) window.clearTimeout(hold.current.timer); hold.current = null; };
  const messageBody = () => wrapper.current?.querySelector<HTMLElement>("[data-message-body]");
  const ownsSelection = () => {
    const selection = window.getSelection(), body = messageBody();
    return !!(selection && !selection.isCollapsed && body?.contains(selection.anchorNode) && body.contains(selection.focusNode));
  };
  /** The selected part of the message as rendered text, as browser Copy and Cite take it. */
  const selectedText = () => {
    const selection = window.getSelection(), body = messageBody();
    if (!selection || !body || !ownsSelection()) return null;
    const selected = document.createElement("div");
    const anchorPre = selection.anchorNode?.parentElement?.closest("pre");
    const focusPre = selection.focusNode?.parentElement?.closest("pre");
    if (body.dataset.messageBody === "plain" || anchorPre && anchorPre === focusPre) selected.dataset.messageBody = "plain";
    for (let index = 0; index < selection.rangeCount; index++) selected.append(selection.getRangeAt(index).cloneContents());
    return renderedMessageText(selected);
  };

  useEffect(() => {
    setPosition(null); setState("idle"); setSelecting(false); setPicking(false);
    return () => { operation.current = null; cancelHold(); endSwipe(); if (ownsSelection()) window.getSelection()?.removeAllRanges(); };
  }, [text, threadId]);
  useEffect(() => {
    const changed = () => {
      if (ownsSelection()) { cancelHold(); endSwipe(); setSelecting(true); }
    };
    document.addEventListener("selectionchange", changed);
    return () => document.removeEventListener("selectionchange", changed);
  }, [text, threadId]);
  useEffect(() => {
    if (state !== "copied" && state !== "marked-unread") return;
    const timer = window.setTimeout(() => setState("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [state]);
  useEffect(() => {
    if (!selecting) { setSelectionBar(null); return; }
    // One floating bar: above the composer on phones (clear of the OS selection menu), beside the selection elsewhere.
    const place = () => {
      const selection = window.getSelection();
      const range = (onCite || onReply) && ownsSelection() && selection ? selection.getRangeAt(selection.rangeCount - 1) : null;
      const rects = range?.getClientRects();
      const last = rects?.length ? rects[rects.length - 1] : range?.getBoundingClientRect();
      const view = window.visualViewport;
      const touch = window.matchMedia(MOBILE_CHAT_QUERY).matches;
      const preview = () => (selectedText() ?? "").replace(/\s+/g, " ").trim();
      const composer = touch && wrapper.current?.closest(".chat-view")?.querySelector(".composer-shell")?.getBoundingClientRect();
      if (!last) setSelectionBar(null);
      else if (composer) setSelectionBar({ preview: preview(), style: { left: composer.left, width: composer.width, bottom: document.documentElement.clientHeight - composer.top + 6 } });
      else setSelectionBar({ ...(touch ? { preview: preview() } : {}), style: barInside(last, view, touch) });
    };
    const changed = () => {
      const owned = ownsSelection(), selection = window.getSelection();
      setSelecting(owned); place();
      const range = owned && selection?.rangeCount ? selection.getRangeAt(selection.rangeCount - 1) : null;
      setPosition((at) => at?.sentence ? range ? menuUnder(range, at.quote) : null : at);
    };
    place();
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (ownsSelection()) window.getSelection()?.removeAllRanges();
      setPosition(null);
      setSelecting(false); trigger.current?.focus({ preventScroll: true });
    };
    document.addEventListener("selectionchange", changed);
    window.addEventListener("keydown", escape, true);
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    const view = window.visualViewport;
    view?.addEventListener("resize", changed);
    view?.addEventListener("scroll", changed);
    return () => {
      document.removeEventListener("selectionchange", changed); window.removeEventListener("keydown", escape, true);
      window.removeEventListener("scroll", place, true); window.removeEventListener("resize", place);
      view?.removeEventListener("resize", changed); view?.removeEventListener("scroll", changed);
    };
  }, [selecting]);
  useEffect(() => {
    if (!menuOpen) { setPicking(false); return; }
    if (!sentenceMenu) copyButton.current?.focus();
    const close = () => setPosition(null);
    const scrolling = (event: Event) => { if (!(event.target instanceof Node && menu.current?.contains(event.target))) close(); };
    const outside = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target) && !trigger.current?.contains(event.target)) close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault(); event.stopImmediatePropagation(); close(); trigger.current?.focus({ preventScroll: true });
      } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        const items = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)') ?? []);
        const current = items.findIndex((item) => item === document.activeElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : event.key === "ArrowUp" ? (current <= 0 ? items.length - 1 : current - 1) : (current + 1) % items.length;
        items[next]?.focus();
      } else if (event.key === "Tab") { close(); trigger.current?.focus({ preventScroll: true }); }
    };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", key, true);
    const overflow = document.body.style.overflow;
    const mobile = window.matchMedia(MOBILE_CHAT_QUERY).matches && !sentenceMenu;
    if (mobile) document.body.style.overflow = "hidden";
    window.addEventListener("scroll", scrolling, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", outside); window.removeEventListener("keydown", key, true);
      window.removeEventListener("scroll", scrolling, true); window.removeEventListener("resize", close);
      if (mobile) document.body.style.overflow = overflow;
    };
  }, [menuOpen, sentenceMenu]);

  const copy = async () => {
    if (operation.current) return;
    const token = Symbol(); operation.current = token; setState("copying");
    try {
      const body = messageBody();
      if (!body) throw new Error("Message content unavailable");
      await copyText(renderedMessageText(body));
      if (operation.current !== token) return;
      operation.current = null; setState("copied"); setPosition(null); trigger.current?.focus({ preventScroll: true });
    } catch {
      if (operation.current !== token) return;
      operation.current = null; setState("copy-error");
    }
  };
  const selectText = () => {
    const body = messageBody(), selection = window.getSelection();
    if (!body || !selection) { setState("selection-error"); return; }
    cancelHold(); setState("idle"); setPosition(null);
    const range = document.createRange(); range.selectNodeContents(body);
    flushSync(() => setSelecting(true));
    selection.removeAllRanges(); selection.addRange(range);
  };
  const markUnread = async () => {
    if (!threadId || operation.current) return;
    const token = Symbol(); operation.current = token; setState("marking-unread");
    try {
      await markThreadUnread(threadId);
      if (operation.current !== token) return;
      operation.current = null; setState("marked-unread"); setPosition(null); trigger.current?.focus({ preventScroll: true });
    } catch {
      if (operation.current !== token) return;
      operation.current = null; setState("unread-error");
    }
  };
  const react = (emoji: string) => {
    if (!threadId || !itemId) return;
    setPosition(null);
    toggleReaction(threadId, itemId, emoji).catch(() => toast(t("chat.actions.reactionSaveError")));
  };
  const reply = () => {
    const body = messageBody();
    setPosition(null);
    onReply?.(body ? renderedMessageText(body) : text, itemId);
  };
  const cite = () => {
    const quote = selectedText();
    window.getSelection()?.removeAllRanges(); setSelecting(false); setPosition(null);
    if (quote) onCite?.(quote);
  };
  const replyToSelection = () => {
    const quote = selectedText();
    window.getSelection()?.removeAllRanges(); setSelecting(false); setPosition(null);
    if (quote) onReply?.(quote, itemId, true);
  };
  const revert = () => { setPosition(null); onRevert?.(); };
  const clearSelection = () => { window.getSelection()?.removeAllRanges(); setSelecting(false); setPosition(null); };
  /** Open the sheet on the whole message, with whatever the user already selected chosen first. */
  const openQuoteSheet = () => {
    const body = messageBody();
    const initial = selectedText() ?? undefined;
    window.getSelection()?.removeAllRanges(); setSelecting(false); setPosition(null);
    setQuoteSheet({ text: body ? renderedMessageText(body) : text, ...(initial ? { initial } : {}) });
  };
  /** The sheet is a dialog over this message; its close returns focus to the actions trigger. */
  const closeQuoteSheet = () => { setQuoteSheet(null); trigger.current?.focus({ preventScroll: true }); };
  // A mouse selection joins the Select Text state, so Cite shows for it too. The drag often ends outside the message.
  const noticeSelection = () => { if (ownsSelection()) setSelecting(true); };
  const copyRequestId = () => {
    if (!runId) return;
    copyText(runId).then(() => toast(t("chat.actions.requestIdCopied")), () => toast(t("chat.actions.requestIdCopyError")));
    setPosition(null);
  };
  /** A long press, from its timer or the browser's contextmenu, whichever comes first. */
  const held = (point: Point) => {
    cancelHold(); endSwipe();
    navigator.vibrate?.(10);
    const body = messageBody(), selection = window.getSelection();
    // A press on text that's already selected keeps that selection; elsewhere it picks the sentence.
    const current = ownsSelection() && selection?.rangeCount ? selection.getRangeAt(0) : null;
    const inside = current && [...current.getClientRects()].some((rect) => point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom);
    const sentence = citable && body && selection ? sentenceAt(body, point.x, point.y) : null;
    if (!sentence || !selection) { setPosition(point); return; }
    const range = inside ? current : sentence;
    // Enable text selection on the message before setting the native range.
    flushSync(() => setSelecting(true));
    if (range !== current) { selection.removeAllRanges(); selection.addRange(range); }
    setPosition(menuUnder(range, inside ? undefined : range.toString()));
  };
  const startHold = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
    cancelHold(); endSwipe();
    if (!event.isPrimary || interactive(event.target)) return;
    // An active selection belongs to the browser, including its handles and context menu.
    const selected = selecting || ownsSelection();
    if (selected) return;
    const point = { x: event.clientX, y: event.clientY };
    // At the screen's left edge the drag is the back swipe (lib/useEdgeSwipe.ts), not a reply.
    if (swipeable && !selected && !inBackSwipeZone(event.clientX) && !(event.target instanceof Element && event.target.closest("pre,table"))) {
      const cancelOnSecondTouch = (pointer: globalThis.PointerEvent) => {
        if (pointer.pointerType === "touch" && !pointer.isPrimary) { cancelHold(); endSwipe(); }
      };
      window.addEventListener("pointerdown", cancelOnSecondTouch, true);
      const stopListening = () => window.removeEventListener("pointerdown", cancelOnSecondTouch, true);
      swipe.current = { ...point, pointerId: event.pointerId, dragging: false, stopListening };
    }
    hold.current = { point, pointerId: event.pointerId, timer: window.setTimeout(() => held(point), 500) };
  };
  const moveHold = (event: PointerEvent<HTMLDivElement>) => {
    const point = hold.current?.pointerId === event.pointerId ? hold.current.point : null;
    if (point && Math.hypot(event.clientX - point.x, event.clientY - point.y) > 10) cancelHold();
    const start = swipe.current, el = wrapper.current;
    if (!start || !el || start.pointerId !== event.pointerId) return;
    const dx = event.clientX - start.x, dy = event.clientY - start.y;
    if (!start.dragging) {
      if (Math.abs(dy) > 10 && Math.abs(dy) >= dx) { endSwipe(); return; }
      if (dx <= 10 || dx <= Math.abs(dy)) return;
      start.dragging = true;
    }
    el.style.transition = "none";
    el.style.transform = `translateX(${Math.max(0, Math.min(dx, 72))}px)`;
  };
  /** Swipe right past the threshold replies with the whole message in the composer's Reply chip, or cites it without one. */
  const endSwipe = (release?: PointerEvent<HTMLDivElement>) => {
    const start = swipe.current;
    if (!start) return;
    swipe.current = null;
    start.stopListening();
    const el = wrapper.current;
    if (el) { el.style.transition = ""; el.style.transform = ""; }
    if (release && start.dragging && !ownsSelection() && release.clientX - start.x >= 56) {
      const body = messageBody(), quote = body ? renderedMessageText(body) : text;
      if (onReply) onReply(quote, itemId);
      else onCite?.(quote);
    }
  };
  const finishGesture = (event: PointerEvent<HTMLDivElement>) => {
    if (hold.current?.pointerId === event.pointerId) cancelHold();
    if (swipe.current?.pointerId === event.pointerId) endSwipe(event.type === "pointerup" ? event : undefined);
  };
  const viewport = window.visualViewport;
  const offsetX = viewport?.offsetLeft ?? 0, offsetY = viewport?.offsetTop ?? 0;
  const left = position ? Math.max(offsetX + 8, Math.min(position.x, offsetX + (viewport?.width ?? window.innerWidth) - 232)) : 0;
  const viewportBottom = offsetY + (viewport?.height ?? window.innerHeight);
  const top = position?.sentence ? position.y : position ? Math.max(offsetY + 8, Math.min(position.y, viewportBottom - (threadId ? 370 : 180))) : 0;
  const menuHeight = position?.maxHeight ?? Math.max(0, viewportBottom - top - 8);
  const pending = state === "copying" || state === "marking-unread";
  // Resize dismisses the menu, so its next open uses the current input layout.
  const mobile = typeof window.matchMedia === "function" && window.matchMedia(MOBILE_CHAT_QUERY).matches;
  // A long press that selected a sentence opens the menu under it, not as the phone's bottom sheet.
  const sheet = mobile && !position?.sentence;
  const keepSelection = (event: { preventDefault: () => void }) => event.preventDefault();
  const confirmed = state === "copied" || state === "marked-unread";
  const feedback = state === "copied" ? t("chat.actions.feedbackCopied") : state === "copying" ? t("chat.actions.feedbackCopying") : state === "marked-unread" ? t("chat.actions.feedbackMarkedUnread") : state === "marking-unread" ? t("chat.actions.feedbackMarkingUnread") : selecting ? t("chat.actions.feedbackSelected") : "";
  const close = () => { setPosition(null); trigger.current?.focus({ preventScroll: true }); };

  const reactionChips = reactions?.length ? <div className="chat-reactions" role="group" aria-label={t("chat.reactions.label")}>{reactions.map((emoji) => <button key={emoji} type="button" aria-pressed="true" aria-label={t("chat.reactions.youReacted", { emoji })} onClick={() => react(emoji)}>{emoji}</button>)}</div> : null;
  if (!text.length) return <div className={className}>{children}{reactionChips}</div>;
  return <div ref={wrapper} className={`chat-message-actions ${className}`} data-side={side} data-actions-open={menuOpen} data-selecting={selecting} data-mobile={mobile} data-swipeable={swipeable && !selecting}
    onCopy={(event) => {
      const selected = selectedText();
      if (selected === null) return;
      event.clipboardData.setData("text/plain", selected); event.preventDefault();
    }}
    onContextMenu={(event) => {
      // Leave native context actions alone when text is selected.
      if (ownsSelection()) { cancelHold(); return; }
      if (hold.current) { event.preventDefault(); held(hold.current.point); }
      else if (position?.sentence) event.preventDefault();
      else if (!selecting && !ownsSelection() && !interactive(event.target)) { event.preventDefault(); cancelHold(); setPosition({ x: event.clientX, y: event.clientY }); }
    }}
    onPointerDown={(event) => { startHold(event); if ((onCite || onReply) && event.pointerType === "mouse") document.addEventListener("pointerup", noticeSelection, { once: true }); }}
    onPointerMove={moveHold}
    onPointerUp={finishGesture} onPointerCancel={finishGesture} onPointerLeave={finishGesture}>
    {children}
    {reactionChips}
    {quoteSheet && <QuoteSelectionSheet text={quoteSheet.text} initialSelection={quoteSheet.initial} onClose={closeQuoteSheet} onQuote={(quote) => { closeQuoteSheet(); onReply?.(quote, itemId, true); }} />}
    <button ref={trigger} type="button" className="chat-message-action-trigger" aria-label={t("chat.actions.triggerAria")} aria-haspopup="menu" aria-expanded={!!position}
      onClick={() => { if (ownsSelection()) window.getSelection()?.removeAllRanges(); setSelecting(false); const rect = trigger.current?.getBoundingClientRect(); setPosition(position ? null : { x: rect?.left ?? 8, y: rect?.bottom ?? 8 }); }}>
      <MoreHorizontal size={16} aria-hidden="true" />
    </button>
    {onRevert && <button type="button" className="chat-message-revert-trigger" aria-label={t("chat.revert.actionAria")} title={t("chat.revert.action")} onClick={revert}>
      <RotateCcw size={14} aria-hidden="true" />
    </button>}
    <span role="status" className={confirmed || state === "marking-unread" ? "chat-message-copy-feedback" : "sr-only"}>{feedback}</span>
    {selectionBar && !position && (onReply || onCite) && createPortal(
      <div className="chat-selection-bar" role="toolbar" aria-label={t("chat.actions.selectionAria")} data-mobile={mobile} style={selectionBar.style}>
      {mobile && <p className="chat-selection-preview">{selectionBar.preview || t("chat.actions.selectedText")}</p>}
      <div className="chat-selection-actions">
        {onReply && <button type="button" className="chat-selection-reply" onPointerDown={keepSelection} onMouseDown={keepSelection} onClick={replyToSelection}><Reply size={16} aria-hidden="true" />{t("chat.actions.replyToSelection")}</button>}
        {onCite && <button type="button" className="chat-selection-cite" onPointerDown={keepSelection} onMouseDown={keepSelection} onClick={cite}><TextQuote size={16} aria-hidden="true" />{t("chat.actions.cite")}</button>}
        {mobile && <button type="button" className="chat-selection-dismiss" aria-label={t("chat.actions.clearSelection")} onPointerDown={keepSelection} onMouseDown={keepSelection} onClick={clearSelection}><X size={18} aria-hidden="true" /></button>}
      </div>
    </div>, document.body)}
    {position && createPortal(<>
    <div className="chat-message-action-backdrop" data-mobile={sheet} onPointerDown={(event) => event.stopPropagation()} onClick={close} />
    <div ref={menu} role="menu" aria-label={t("chat.actions.triggerAria")} data-mobile={sheet} className="chat-message-action-menu" style={sheet ? undefined : { left, top: position.bottom === undefined ? top : undefined, bottom: position.bottom, maxHeight: menuHeight, maxWidth: sentenceMenu && viewport ? viewport.width - 16 : undefined, overflowY: "auto" }}>
      <button type="button" className="chat-message-sheet-dismiss" aria-label={t("chat.actions.closeAria")} onClick={close}><span aria-hidden="true" /></button>
      {at && !picking && !Number.isNaN(Date.parse(at)) && <p>{fullTime(new Date(at))}</p>}
      {picking ? <EmojiPicker onBack={() => setPicking(false)} onPick={react} /> : <>
      {position.sentence && <div role="group" aria-label={t("chat.actions.cite")} className="chat-message-action-group">
        <button type="button" role="menuitem" onPointerDown={keepSelection} onMouseDown={keepSelection} onClick={cite}><TextQuote size={20} aria-hidden="true" />{window.getSelection()?.toString() === position.quote ? t("chat.actions.citeSentence") : t("chat.actions.citeSelection")}</button>
        {onReply && <button type="button" role="menuitem" onPointerDown={keepSelection} onMouseDown={keepSelection} onClick={replyToSelection}><Reply size={20} aria-hidden="true" />{t("chat.actions.replyToSelection")}</button>}
      </div>}
      {threadId && itemId && <div role="group" aria-label={t("chat.reactions.label")} className="chat-reaction-grid">
        {QUICK_REACTIONS.map((emoji) => <button key={emoji} type="button" aria-pressed={!!reactions?.includes(emoji)} aria-label={reactions?.includes(emoji) ? t("chat.reactions.removeReaction", { emoji }) : t("chat.reactions.reactWith", { emoji })} onClick={() => react(emoji)}>{emoji}</button>)}
        <button type="button" aria-label={t("chat.reactions.moreEmoji")} onClick={() => setPicking(true)}><SmilePlus size={21} aria-hidden="true" /></button>
      </div>}
      {threadId && <div role="group" aria-label={t("chat.actions.conversationGroupAria")} className="chat-message-action-group">
        {onRevert && <button type="button" role="menuitem" aria-label={t("chat.revert.actionAria")} disabled={pending} onClick={revert}><RotateCcw size={20} aria-hidden="true" />{t("chat.revert.action")}</button>}
        {onReply && <><button type="button" role="menuitem" disabled={pending} onClick={reply}><Reply size={20} aria-hidden="true" />{t("chat.actions.reply")}</button><button type="button" role="menuitem" disabled={pending} onClick={openQuoteSheet}><TextQuote size={20} aria-hidden="true" />{t("chat.actions.quotePart")}</button></>}
        {draft && itemId && text.trim() && onReply && <button type="button" role="menuitem" disabled={pending}
          onClick={() => { const body = selectedText() || text; clearSelection(); close(); draft(itemId, body); }}>
          <Forward size={20} aria-hidden="true" />{t("draft.forward")}
        </button>}
        <button type="button" role="menuitem" aria-label={state === "unread-error" ? t("chat.actions.retryMarkUnreadAria") : t("chat.actions.markUnreadAria")} disabled={pending} onClick={markUnread}>
        <MessageSquareDot size={20} aria-hidden="true" />
        {state === "marking-unread" ? t("chat.actions.markingUnread") : state === "unread-error" ? t("chat.actions.retryMarkUnread") : t("chat.actions.markUnread")}
      </button></div>}
      <div role="group" aria-label={t("chat.actions.messageTextGroupAria")} className="chat-message-action-group">
      <button ref={copyButton} type="button" role="menuitem" aria-label={t("chat.actions.copyMessage")} disabled={pending} onClick={copy}>
        {state === "copied" ? <Check size={20} aria-hidden="true" /> : <Copy size={20} aria-hidden="true" />}
        {state === "copying" ? t("common.copying") : t("common.copy")}
      </button>
      <button type="button" role="menuitem" disabled={pending} onClick={selectText}><TextCursor size={20} aria-hidden="true" />{t("chat.actions.selectText")}</button>
      {runId && <button type="button" role="menuitem" disabled={pending} onClick={copyRequestId}><Copy size={20} aria-hidden="true" />{t("chat.actions.copyRequestId")}</button>}
      </div>
      </>}
      {state === "copy-error" && <p role="alert">{t("chat.actions.copyError")}</p>}
      {state === "unread-error" && <p role="alert">{t("chat.actions.unreadError")}</p>}
      {state === "selection-error" && <p role="alert">{t("chat.actions.selectionError")}</p>}
    </div></>, document.body)}
  </div>;
}
