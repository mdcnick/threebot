import { useLayoutEffect, useMemo, useRef, useState, type SyntheticEvent, type UIEvent } from "react";
import type { Entry } from "./transcript";

type Offset = { top: number; left: number };
type ContentOffset = Offset & { entryId: string; path: number[]; tag: string };
type View = { top: number; followLatest: boolean; content: Map<string, ContentOffset>; visibleCount: number; entryCount: number };
type ActiveScroll = {
  key: string;
  view: View;
  loaded: boolean;
  restoring: boolean;
  jumping: boolean;
  nativeSmoothActive: boolean;
  resuming: boolean;
  pendingUserInput: boolean;
  pendingWheels: Array<{ event: Event; delta: number }>;
  suspended: { top: number; followLatest: boolean } | null;
  pointerStart: { x: number; y: number } | null;
  /** Last touch/pen Y, to tell the direction of a drag. */
  touchY: number | null;
  /** The transcript's scrollTop when the current touch began. */
  touchStartTop: number | null;
  /** When the reader last gestured toward older messages (0: never), see UPWARD_INTENT_MS. */
  upwardIntentAt: number;
  /** The gesture's event: one a later handler cancelled never scrolled the transcript. */
  upwardIntentEvent: Event | null;
  revealingUntil: number;
  height: number;
  viewportHeight: number;
  top: number;
  anchoring: string;
  settleFrame: number;
  settleTimer: ReturnType<typeof setTimeout> | undefined;
  jumpTimer: ReturnType<typeof setTimeout> | undefined;
};
type WrittenOffset = Offset & { owner: ActiveScroll };
/** The first entry in view: its offset from the scroller's top edge, and from the top of the transcript's content. */
type ReadingAnchor = { id: string; top: number; contentTop: number };

const HISTORY_BATCH = 20;
/** Within this of the latest message, a reader stays with it when the chat is resized. */
export const NEAR_LATEST = 160;
/**
 * Tolerance in CSS pixels for bottom detection and programmatic scroll matching.
 * High-DPR iOS devices (e.g. 3x) round scrollHeight/clientHeight to integers while scrollTop
 * can be fractional or clamped up to ~1.5-2px short of scrollHeight - clientHeight.
 */
export const BOTTOM_TOLERANCE = 2;
/** Post-resume settle delay matching appViewport.ts's 300ms iOS animation window plus buffer. */
const RESUME_SETTLE_MS = 350;
/** Fallback settle delay for smooth jump-to-latest when scrollend is absent or stops short. */
const JUMP_SETTLE_MS = 600;
/** Window during which a search/quote scrollIntoView scroll event takes precedence over resize anchoring. */
const REVEAL_GRACE_MS = 500;

/** Minimum vertical pointer/touch travel (px) during resume to count as a scroll drag rather than tap jitter. */
const RESUME_DRAG_PX = 8;
/** Keys that can actually scroll a transcript container. */
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
/** Keys that scroll a transcript toward older messages. */
const UPWARD_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);
/**
 * How long an upward gesture (wheel, key, touch drag) counts as the reader leaving the latest message
 * when classifying the next scroll/resize. Browsers apply a gesture's first scroll within a frame or two.
 */
const UPWARD_INTENT_MS = 300;

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

function hasUpwardIntent(current: { upwardIntentAt: number; upwardIntentEvent: Event | null }): boolean {
  return current.upwardIntentAt > 0
    && now() - current.upwardIntentAt <= UPWARD_INTENT_MS
    && current.upwardIntentEvent?.defaultPrevented !== true;
}

function eventKey(event?: SyntheticEvent | Event): string | null {
  if (!event) return null;
  const native = ("nativeEvent" in event ? event.nativeEvent : event) as { key?: unknown };
  return typeof native.key === "string" && native.key.length > 0 ? native.key : null;
}

function isEditableKeyTarget(target: EventTarget | null | undefined, key: string | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (key === " " && target.closest("button, a, [role='button'], summary")) return true;
  return false;
}

function isNonVerticalWheel(event?: SyntheticEvent | Event): boolean {
  if (!event || event.type !== "wheel") return false;
  const native = ("nativeEvent" in event ? event.nativeEvent : event) as {
    ctrlKey?: unknown;
    metaKey?: unknown;
    shiftKey?: unknown;
    defaultPrevented?: unknown;
    deltaX?: unknown;
    deltaY?: unknown;
  };
  if (native.ctrlKey === true || native.metaKey === true || native.defaultPrevented === true) return true;
  // Shift+wheel scrolls sideways; Chromium on Windows still reports it as deltaY with deltaX 0.
  if (native.shiftKey === true && (native.deltaX === undefined || native.deltaX === 0)) return true;
  // Horizontal-only or mostly sideways (e.g. a trackpad swipe over a Markdown table/code block, which
  // carries a little vertical drift) or zero-delta wheel: not reader scrolling of the transcript.
  if (typeof native.deltaY === "number" && typeof native.deltaX === "number" && Math.abs(native.deltaX) > Math.abs(native.deltaY)) return true;
  return typeof native.deltaY === "number" && native.deltaY === 0;
}

function wheelDeltaY(event?: SyntheticEvent | Event): number {
  if (!event || event.type !== "wheel" || isNonVerticalWheel(event)) return 0;
  const native = ("nativeEvent" in event ? event.nativeEvent : event) as { deltaY?: unknown; deltaMode?: unknown };
  if (typeof native.deltaY !== "number" || !Number.isFinite(native.deltaY) || native.deltaY === 0) return 0;
  // DOM_DELTA_PIXEL (0) maps directly to CSS pixels; line/page deltas fall back to observed scrollTop delta.
  return native.deltaMode === undefined || native.deltaMode === 0 ? native.deltaY : 0;
}

/** Whether the browser keeps content in view itself when content above it changes size (CSS scroll anchoring). */
function nativeScrollAnchoring(element: HTMLElement): boolean {
  if (typeof CSS === "undefined" || typeof CSS.supports !== "function" || !CSS.supports("overflow-anchor", "auto")) return false;
  const value = element.style.overflowAnchor || (typeof getComputedStyle === "function" ? getComputedStyle(element).overflowAnchor : "");
  return value !== "none";
}

/** Whether target is inside a vertically scrollable element nested in the transcript. */
function insideNestedScroller(target: EventTarget | null | undefined, scroller: HTMLElement): boolean {
  let node = target instanceof Element ? target : null;
  while (node && node !== scroller) {
    if (node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 1) {
      const overflowY = typeof getComputedStyle === "function" ? getComputedStyle(node).overflowY : "";
      if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return true;
    }
    node = node.parentElement;
  }
  return false;
}

/**
 * Whether a vertical scroller between target and the transcript (exclusive) takes a vertical gesture
 * (up: direction < 0, down: > 0) instead of the transcript: it can still scroll that way, or it is at
 * that edge but stops scroll chaining (overscroll-behavior-y: contain/none).
 */
function innerScrollerTakes(target: EventTarget | null | undefined, scroller: HTMLElement, direction: number): boolean {
  let node = target instanceof Element ? target : null;
  while (node && node !== scroller) {
    if (node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 1) {
      const style = typeof getComputedStyle === "function" ? getComputedStyle(node) : null;
      const overflowY = style?.overflowY ?? "";
      if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
        const canMove = direction < 0 ? node.scrollTop > 0 : node.scrollTop < node.scrollHeight - node.clientHeight - 1;
        if (canMove) return true;
        const overscroll = style?.getPropertyValue("overscroll-behavior-y") || style?.getPropertyValue("overscroll-behavior") || "";
        if (/\b(contain|none)\b/.test(overscroll)) return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

function pointerPoint(event?: SyntheticEvent | Event): { x: number; y: number } | null {
  if (!event) return null;
  const native = ("nativeEvent" in event ? event.nativeEvent : event) as {
    touches?: ArrayLike<{ clientX?: unknown; clientY?: unknown }>;
    clientX?: unknown;
    clientY?: unknown;
  };
  const touch = native.touches && native.touches.length > 0 ? native.touches[0] : undefined;
  if (touch && typeof touch.clientX === "number" && typeof touch.clientY === "number") {
    return { x: touch.clientX, y: touch.clientY };
  }
  if (typeof native.clientX === "number" && typeof native.clientY === "number") {
    return { x: native.clientX, y: native.clientY };
  }
  return null;
}

export function isAtBottom(metrics: { scrollTop: number; scrollHeight: number; clientHeight: number }): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= BOTTOM_TOLERANCE;
}

function matchesOffset(actual: Offset, expected: Offset): boolean {
  return Math.abs(actual.top - expected.top) <= BOTTOM_TOLERANCE
    && Math.abs(actual.left - expected.left) <= BOTTOM_TOLERANCE;
}

/**
 * Whether a scroller scroll event was caused by layout/viewport changes before ResizeObserver ran,
 * rather than deliberate reader scrolling or an explicit reveal jump.
 */
export function isLayoutInducedScroll(
  before: { top: number; scrollHeight: number; clientHeight: number; restoring: boolean; followLatest: boolean; upwardIntent?: boolean },
  after: { scrollTop: number; scrollHeight: number; clientHeight: number },
): boolean {
  const viewportChanged = before.clientHeight !== after.clientHeight;
  const heightChanged = before.scrollHeight !== after.scrollHeight;
  if (!viewportChanged && !heightChanged) return false;
  if (before.clientHeight <= 0) return true;
  // A fresh upward gesture that leaves the follower short of the bottom is the reader leaving the
  // latest message, even when browser anchoring for content growing above moved scrollTop further
  // down in the same frame than the gesture moved it up (net movement would otherwise look like layout).
  if (before.followLatest && before.upwardIntent && !isAtBottom(after)) return false;
  const newMaxTop = Math.max(0, after.scrollHeight - after.clientHeight);
  const clampedBeforeTop = Math.min(Math.max(0, before.top), newMaxTop);
  // Pure layout or viewport changes either keep scrollTop where it was or clamp it to newMaxTop.
  if (Math.abs(after.scrollTop - clampedBeforeTop) <= BOTTOM_TOLERANCE) {
    return viewportChanged || before.restoring || before.followLatest;
  }
  if (before.followLatest) {
    if (isAtBottom(after)) return true;
    const previousBottom = Math.max(0, before.scrollHeight - before.clientHeight);
    if (previousBottom - after.scrollTop <= BOTTOM_TOLERANCE) return true;
  }
  return false;
}

/**
 * Where a reader near the latest message stays when the chat's height changes (the keyboard opens,
 * the composer grows a line, the phone rotates): the same distance from the bottom, so the newest
 * bubble stays just above the composer, as in a native chat. Further up, null: the top holds.
 */
export function bottomAnchoredTop(before: { top: number; scrollHeight: number; clientHeight: number }, after: { scrollHeight: number; clientHeight: number }): number | null {
  // Unchanged, or a scroller not laid out (hidden): nothing to anchor.
  if (before.clientHeight === after.clientHeight || before.clientHeight <= 0 || after.clientHeight <= 0) return null;
  const fromBottom = Math.max(0, before.scrollHeight - before.clientHeight - before.top);
  if (fromBottom > NEAR_LATEST) return null;
  return Math.max(0, after.scrollHeight - after.clientHeight - fromBottom);
}

// View state belongs to the conversation, including when Chat is unmounted.
// Keep DOM nodes out of this cache so leaving a conversation releases its tree.
const views = new Map<string, View>();
/** How many trailing entries `useChatScroll` will mount on the initial paint of `threadKey` given `entryCount`. */
export function initialVisibleCount(threadKey: string, entryCount: number): number {
  const view = views.get(threadKey);
  if (!view) return HISTORY_BATCH;
  let count = view.followLatest ? HISTORY_BATCH : view.visibleCount;
  if (view.entryCount > count && entryCount > view.entryCount) {
    count += entryCount - view.entryCount;
  }
  return count;
}
function viewFor(threadKey: string) {
  let view = views.get(threadKey);
  if (!view) {
    view = { top: 0, followLatest: true, content: new Map(), visibleCount: HISTORY_BATCH, entryCount: 0 };
    views.set(threadKey, view);
  }
  return view;
}

function contentOffset(target: HTMLElement, scroller: HTMLElement): ContentOffset | null {
  const entry = target.closest<HTMLElement>("[data-chat-entry]");
  const entryId = entry?.getAttribute("data-chat-entry");
  if (!entry || !entryId || !scroller.contains(entry)) return null;
  const path: number[] = [];
  let element: Element = target;
  while (element !== entry) {
    const parent = element.parentElement;
    if (!parent) return null;
    path.unshift(Array.from(parent.children).indexOf(element));
    element = parent;
  }
  return { entryId, path, tag: target.tagName, top: target.scrollTop, left: target.scrollLeft };
}

export function useChatScroll({ threadKey, loaded, stale = false, entries }: { threadKey: string; loaded: boolean; stale?: boolean; entries: readonly Entry[] }) {
  const scroller = useRef<HTMLDivElement>(null);
  const view = useMemo(() => {
    const view = viewFor(threadKey);
    // Someone back at the latest message no longer needs the history they scrolled through.
    if (view.followLatest) view.visibleCount = HISTORY_BATCH;
    return view;
  }, [threadKey]);
  const active = useRef<ActiveScroll | null>(null);
  const written = useRef(new WeakMap<HTMLElement, WrittenOffset>());
  const [showJump, setShowJump] = useState(!view.followLatest);
  const [, refreshHistory] = useState(0);
  const shown = useRef<{ key: string; count: number; anchor?: string; anchorAt: number; last?: string; visibleIds: string[]; readingAnchor?: ReadingAnchor | null } | null>(null);
  const previousStale = useRef<{ key: string; stale: boolean }>({ key: threadKey, stale });
  // Keep the oldest displayed entry when new content arrives. Initial snapshots
  // start at the latest batch; unrelated shell updates never expand history.
  if (loaded) {
    if (view.entryCount > view.visibleCount && entries.length > view.entryCount) view.visibleCount += entries.length - view.entryCount;
    // When scrolled up, keep previously mounted entries (including the anchor being read) in the
    // rendered window even if a bounded live snapshot shifts forward with the same total length.
    if (!view.followLatest && shown.current?.key === threadKey && shown.current.visibleIds.length > 0) {
      const entryIndexById = new Map(entries.map((entry, index) => [entry.id, index]));
      const keptId = shown.current.visibleIds.find((id) => entryIndexById.has(id));
      if (keptId !== undefined) {
        const keptIndex = entryIndexById.get(keptId)!;
        const prefix = keptId === shown.current.anchor ? shown.current.anchorAt : 0;
        const start = Math.max(0, keptIndex - prefix);
        view.visibleCount = Math.max(view.visibleCount, entries.length - start);
      }
    }
    view.entryCount = entries.length;
  }
  const hiddenCount = Math.max(0, entries.length - view.visibleCount);
  const visibleEntries = useMemo(() => entries.slice(hiddenCount), [entries, hiddenCount]);

  const measureReadingAnchor = (element: HTMLElement): ReadingAnchor | null => {
    const scrollerRect = element.getBoundingClientRect();
    if (scrollerRect.height <= 0) return null;
    for (const node of element.querySelectorAll<HTMLElement>("[data-chat-entry]")) {
      const id = node.getAttribute("data-chat-entry");
      if (!id) continue;
      const rect = node.getBoundingClientRect();
      if (rect.height <= 0) continue;
      if (rect.bottom >= scrollerRect.top) return { id, top: rect.top - scrollerRect.top, contentTop: rect.top - scrollerRect.top + element.scrollTop };
    }
    return null;
  };

  const cancelSettle = (current: ActiveScroll) => {
    if (current.settleFrame) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(current.settleFrame);
      current.settleFrame = 0;
    }
    if (current.settleTimer !== undefined) {
      clearTimeout(current.settleTimer);
      current.settleTimer = undefined;
    }
  };

  const cancelJump = (current: ActiveScroll) => {
    if (current.jumpTimer !== undefined) {
      clearTimeout(current.jumpTimer);
      current.jumpTimer = undefined;
    }
  };

  const stopNativeSmoothScroll = (element: HTMLElement) => {
    if (typeof element.scrollTo === "function") {
      element.scrollTo({ top: element.scrollTop, left: element.scrollLeft, behavior: "auto" });
    } else {
      element.scrollTop = element.scrollTop;
    }
  };

  const stopJump = (current: ActiveScroll, element: HTMLElement | null) => {
    const shouldStopNative = current.jumping || current.nativeSmoothActive;
    current.jumping = false;
    current.nativeSmoothActive = false;
    cancelJump(current);
    if (shouldStopNative && element) stopNativeSmoothScroll(element);
  };

  const write = (element: HTMLElement, top: number, left = element.scrollLeft) => {
    const previousTop = element.scrollTop;
    const previousLeft = element.scrollLeft;
    const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
    if (previousTop === top && previousLeft === left && previousTop <= maxTop) return;
    element.scrollTop = top;
    element.scrollLeft = left;
    const current = active.current;
    if (element === scroller.current && current) current.top = element.scrollTop;
    const changed = element.scrollTop !== previousTop || element.scrollLeft !== previousLeft;
    // Record the effective offset if it moved, or while restoring a clamped reading position
    // (where the browser may have already clamped scrollTop and queued a delayed scroll event).
    if (current && (changed || (current.restoring && !current.view.followLatest))) {
      written.current.set(element, { top: element.scrollTop, left: element.scrollLeft, owner: current });
    }
  };

  const scheduleJumpFallback = (current: ActiveScroll) => {
    cancelJump(current);
    current.jumpTimer = setTimeout(() => {
      current.jumpTimer = undefined;
      if (active.current !== current || !current.jumping) return;
      current.jumping = false;
      current.nativeSmoothActive = false;
      if (current.view.followLatest && scroller.current) {
        current.top = scroller.current.scrollTop;
        restore();
      }
    }, JUMP_SETTLE_MS);
  };

  const commitUserScroll = (current: ActiveScroll, element: HTMLElement) => {
    current.restoring = false;
    stopJump(current, element);
    current.resuming = false;
    current.pendingUserInput = false;
    current.pendingWheels = [];
    current.upwardIntentAt = 0;
    current.upwardIntentEvent = null;
    current.suspended = null;
    cancelSettle(current);
    element.style.overflowAnchor = current.anchoring;
    current.height = element.scrollHeight;
    current.viewportHeight = element.clientHeight;
    current.top = element.scrollTop;
    current.view.top = Math.max(0, element.scrollTop);
    current.view.followLatest = isAtBottom(element);
    if (shown.current && shown.current.key === threadKey) {
      shown.current.readingAnchor = current.view.followLatest ? null : measureReadingAnchor(element);
    }
    setShowJump(!current.view.followLatest);
  };

  const restore = () => {
    const current = active.current;
    const element = scroller.current;
    if (!current?.loaded || !element) return;
    // A hidden scroller has no laid-out geometry; keep prior metrics until visible again.
    if (element.clientHeight <= 0 && element.scrollHeight <= 0) return;
    const before = { top: current.top, scrollHeight: current.height, clientHeight: current.viewportHeight };
    // An explicit search/quote reveal destination takes precedence over simultaneous resize anchoring.
    if (now() < current.revealingUntil && !current.view.followLatest) {
      current.height = element.scrollHeight;
      current.viewportHeight = element.clientHeight;
      current.top = element.scrollTop;
      current.view.top = Math.max(0, element.scrollTop);
      if (shown.current && shown.current.key === threadKey) {
        shown.current.readingAnchor = measureReadingAnchor(element);
      }
      return;
    }
    // If ResizeObserver fires after user scrolling moved scrollTop but before the queued scroll
    // event arrives, honor that pending movement instead of snapping back to the prior anchor.
    const expected = written.current.get(element);
    const matchesWritten = expected?.owner === current && matchesOffset({ top: element.scrollTop, left: element.scrollLeft }, expected);
    // A follower's upward gesture can be cancelled out exactly by anchoring for content growing above,
    // leaving scrollTop where it (and the last write) was: short of the new bottom, it is still the reader leaving.
    const upwardIntent = current.view.followLatest && hasUpwardIntent(current);
    const leftLatest = upwardIntent && !isAtBottom(element);
    // Seen here, in a layout pass, a follower's scrollTop moving with no fresh gesture toward older
    // messages is the browser (scroll anchoring for rows a live snapshot replaced above, or a clamp),
    // not the reader: a swipe toward newer replies cannot take a follower away from the latest one.
    const followerLayout = current.view.followLatest && !upwardIntent;
    if (
      !followerLayout
      && !current.resuming
      && !current.jumping
      && current.suspended === null
      && (!matchesWritten || leftLatest)
      && before.clientHeight > 0
      && (Math.abs(element.scrollTop - before.top) > BOTTOM_TOLERANCE || leftLatest)
      && !isLayoutInducedScroll(
        {
          top: before.top,
          scrollHeight: before.scrollHeight,
          clientHeight: before.clientHeight,
          restoring: current.restoring,
          followLatest: current.view.followLatest,
          upwardIntent,
        },
        element,
      )
    ) {
      commitUserScroll(current, element);
      return;
    }
    // While restoring a saved reading position that is clamped by either the prior or incoming
    // loading geometry, do not let bottomAnchoredTop replace the saved offset with a clamp.
    const beforeMaxTop = Math.max(0, before.scrollHeight - before.clientHeight);
    const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
    const clampedRestore = current.restoring
      && !current.view.followLatest
      && (current.view.top > Math.max(0, before.top) + BOTTOM_TOLERANCE
        || current.view.top > beforeMaxTop + BOTTOM_TOLERANCE
        || current.view.top > maxTop + BOTTOM_TOLERANCE);
    current.height = element.scrollHeight;
    current.viewportHeight = element.clientHeight;
    // A reader near the latest message keeps the same gap above it across viewport changes, also
    // while the app is in the background (the keyboard closing as it goes).
    const anchored = current.view.followLatest || clampedRestore || current.resuming ? null : bottomAnchoredTop(before, element);
    if (current.view.followLatest) {
      if (current.jumping && typeof element.scrollTo === "function") {
        current.nativeSmoothActive = true;
        element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
        if (isAtBottom(element)) {
          current.jumping = false;
          cancelJump(current);
        } else if (current.jumpTimer === undefined) {
          scheduleJumpFallback(current);
        }
      } else {
        write(element, element.scrollHeight);
      }
    } else if (anchored !== null) {
      current.view.top = anchored;
      write(element, anchored);
      if (shown.current && shown.current.key === threadKey) {
        shown.current.readingAnchor = measureReadingAnchor(element);
      }
    } else if (current.restoring) {
      write(element, current.view.top);
    }
    current.top = element.scrollTop;
    // Layout changed under a reader in view (an image loading above them, with or without the browser's
    // own anchoring): later transcript updates must correct from where their message is now, not
    // re-apply this change. Any movement of the reader's own was committed above.
    if (!current.view.followLatest && !current.restoring && current.suspended === null
      && (typeof document === "undefined" || document.visibilityState !== "hidden")
      && shown.current && shown.current.key === threadKey) {
      shown.current.readingAnchor = measureReadingAnchor(element);
    }
    if (!current.restoring || !current.view.content.size) return;
    const entryNodes = new Map(Array.from(element.querySelectorAll<HTMLElement>("[data-chat-entry]")).map((entry) => [entry.getAttribute("data-chat-entry"), entry]));
    for (const offset of current.view.content.values()) {
      let target: Element | undefined = entryNodes.get(offset.entryId);
      for (const index of offset.path) target = target?.children.item(index) ?? undefined;
      if (target instanceof HTMLElement && target.tagName === offset.tag) write(target, offset.top, offset.left);
    }
  };

  const scheduleSettle = (current: ActiveScroll, delayMs = RESUME_SETTLE_MS) => {
    cancelSettle(current);
    const run = (final: boolean) => {
      if (active.current !== current) return;
      if (current.view.followLatest || current.restoring) restore();
      if (final) {
        current.resuming = false;
        const element = scroller.current;
        if (element && !current.view.followLatest && Math.abs(element.scrollTop - current.view.top) <= BOTTOM_TOLERANCE) {
          current.restoring = false;
          element.style.overflowAnchor = current.anchoring;
        }
      }
    };
    if (typeof requestAnimationFrame === "function") {
      current.settleFrame = requestAnimationFrame(() => {
        current.settleFrame = 0;
        run(false);
      });
    }
    current.settleTimer = setTimeout(() => {
      current.settleTimer = undefined;
      run(true);
    }, delayMs);
  };

  useLayoutEffect(() => {
    const element = scroller.current;
    const current: ActiveScroll = {
      key: threadKey,
      view,
      loaded,
      restoring: true,
      jumping: false,
      nativeSmoothActive: false,
      resuming: false,
      pendingUserInput: false,
      pendingWheels: [],
      suspended: null,
      pointerStart: null,
      touchY: null,
      touchStartTop: null,
      upwardIntentAt: 0,
      upwardIntentEvent: null,
      revealingUntil: 0,
      height: element?.scrollHeight ?? 0,
      viewportHeight: element?.clientHeight ?? 0,
      top: element?.scrollTop ?? 0,
      anchoring: element?.style.overflowAnchor ?? "",
      settleFrame: 0,
      settleTimer: undefined,
      jumpTimer: undefined,
    };
    active.current = current;
    let disposed = false;
    const revealSearch = () => {
      current.restoring = false;
      stopJump(current, element);
      current.resuming = false;
      current.suspended = null;
      cancelSettle(current);
      current.view.followLatest = false;
      current.revealingUntil = now() + REVEAL_GRACE_MS;
      if (element) {
        written.current.delete(element);
        element.style.overflowAnchor = current.anchoring;
        current.height = element.scrollHeight;
        current.viewportHeight = element.clientHeight;
        current.top = element.scrollTop;
        current.view.top = Math.max(0, element.scrollTop);
      }
      setShowJump(true);
    };
    const onMediaLoad = () => {
      if (active.current !== current || !current.loaded) return;
      if (current.view.followLatest || current.restoring) restore();
    };
    const onScrollEnd = () => {
      if (active.current !== current || !current.loaded) return;
      const wasJumping = current.jumping;
      current.jumping = false;
      current.nativeSmoothActive = false;
      cancelJump(current);
      if (wasJumping && current.view.followLatest && element) {
        current.top = element.scrollTop;
        restore();
      }
    };
    const onSuspend = () => {
      if (active.current !== current || !current.loaded) return;
      if (!current.suspended) {
        current.suspended = { top: current.view.top, followLatest: current.view.followLatest };
      }
      stopJump(current, element);
      cancelSettle(current);
    };
    const onResume = () => {
      if (active.current !== current || !current.loaded) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        onSuspend();
        return;
      }
      const following = current.suspended ? current.suspended.followLatest : current.view.followLatest;
      stopJump(current, element);
      current.pointerStart = null;
      current.touchY = null;
      current.touchStartTop = null;
      current.upwardIntentAt = 0;
      current.upwardIntentEvent = null;
      current.pendingUserInput = false;
      current.pendingWheels = [];
      current.revealingUntil = 0;
      if (!following) {
        // A reader scrolled up into history: coming back changes nothing, as for any page. The browser's
        // own anchoring has followed layout meanwhile, a pending chat-open restoration carries on, and a
        // viewport change (the keyboard closed while away) keeps their gap above the latest message when
        // its resize arrives. Only a follower is re-pinned. Scroll events were ignored while away, so
        // re-measure which message is being read for later transcript updates to correct from.
        current.suspended = null;
        if (element && !current.restoring && shown.current && shown.current.key === threadKey) shown.current.readingAnchor = measureReadingAnchor(element);
        return;
      }
      if (current.suspended) {
        current.view.followLatest = current.suspended.followLatest;
        current.view.top = current.suspended.top;
        current.suspended = null;
      }
      setShowJump(!current.view.followLatest);
      current.restoring = true;
      current.resuming = true;
      restore();
      scheduleSettle(current);
    };
    const onViewportResize = () => {
      if (active.current !== current || !current.loaded) return;
      restore();
    };
    element?.addEventListener("chat-search-reveal", revealSearch);
    element?.addEventListener("load", onMediaLoad, true);
    element?.addEventListener("scrollend", onScrollEnd);
    const doc = typeof document !== "undefined" ? document : null;
    const win = typeof window !== "undefined" ? window : null;
    const visual = win?.visualViewport ?? null;
    doc?.addEventListener("visibilitychange", onResume);
    win?.addEventListener("pagehide", onSuspend);
    win?.addEventListener("pageshow", onResume);
    visual?.addEventListener("resize", onViewportResize);
    if (loaded && doc?.fonts?.ready) {
      void doc.fonts.ready.then(() => {
        if (disposed || active.current !== current) return;
        if (current.view.followLatest || current.restoring) restore();
      });
    }
    // Browser anchoring must not fight restoration while images/layout settle.
    if (element && !view.followLatest) element.style.overflowAnchor = "none";
    setShowJump(!view.followLatest);
    restore();
    const content = scroller.current?.querySelector(".chat-messages");
    const observer = new ResizeObserver(() => { if (active.current === current) restore(); });
    if (content) observer.observe(content);
    if (scroller.current) observer.observe(scroller.current);
    return () => {
      disposed = true;
      cancelSettle(current);
      stopJump(current, element);
      observer.disconnect();
      element?.removeEventListener("chat-search-reveal", revealSearch);
      element?.removeEventListener("load", onMediaLoad, true);
      element?.removeEventListener("scrollend", onScrollEnd);
      doc?.removeEventListener("visibilitychange", onResume);
      win?.removeEventListener("pagehide", onSuspend);
      win?.removeEventListener("pageshow", onResume);
      visual?.removeEventListener("resize", onViewportResize);
      if (element) element.style.overflowAnchor = current.anchoring;
      if (active.current === current) active.current = null;
    };
  }, [threadKey, view, loaded]);

  // Streaming text and status updates may change height without changing the
  // number of entries. Readers away from the bottom keep their position.
  // Runs before the stale-to-live settle effect so pre-update anchor geometry is reconciled first.
  useLayoutEffect(() => {
    const before = shown.current, current = active.current, element = scroller.current;
    // The first message, not a day divider: a divider takes its id from the day's first message, which an earlier one replaces.
    const anchorAt = visibleEntries.findIndex((entry) => entry.kind !== "date"), last = visibleEntries.at(-1)?.id;
    const visibleIds = visibleEntries.flatMap((entry) => (entry.kind !== "date" ? [entry.id] : []));
    // Entries above the same first message and the same last one: earlier messages arrived, so move down by their height.
    // An entry inserted lower down moves that first message no further from the top and must not move the reader.
    const added = visibleEntries.length - (before?.count ?? 0);
    if (element && current && !view.followLatest && before?.key === threadKey && before.last === last && added > 0 && before.anchor !== undefined && visibleEntries[before.anchorAt + added]?.id === before.anchor) {
      // Browsers that also hold the position themselves would move twice.
      element.style.overflowAnchor = "none";
      const baseTop = current.restoring || current.suspended !== null ? view.top : element.scrollTop;
      view.top = Math.max(0, baseTop + element.scrollHeight - current.height);
      if (current.suspended) current.suspended.top = view.top;
      write(element, view.top);
      current.height = element.scrollHeight;
      current.viewportHeight = element.clientHeight;
      element.style.overflowAnchor = current.restoring ? "none" : current.anchoring;
    } else if (element && current && !view.followLatest && !current.restoring && before?.key === threadKey && before.readingAnchor) {
      // Snapshot replacement can shift entries above and below at once; preserve the visible
      // reading anchor's viewport offset when real DOM geometry is available. Only treat an
      // unconsumed scrollTop delta as user movement when real user input actually occurred,
      // using explicit pixel wheel deltas when available so simultaneous native anchoring cannot
      // cancel out a real wheel scroll.
      const anchorNode = Array.from(element.querySelectorAll<HTMLElement>("[data-chat-entry]"))
        .find((node) => node.dataset.chatEntry === before.readingAnchor!.id);
      if (anchorNode) {
        const scrollerRect = element.getBoundingClientRect();
        const rect = anchorNode.getBoundingClientRect();
        if (scrollerRect.height > 0 && rect.height > 0) {
          let pendingScrollDelta = 0;
          // Whether the movement since the last measurement is known exactly (pixel wheel deltas), or
          // only as scrollTop's change, which mixes the reader's movement with any native anchoring.
          let exactInput = true;
          if (current.pendingWheels.length > 0) {
            const boundMax = Math.max(0, current.height - current.viewportHeight);
            let virtualTop = current.top;
            let total = 0;
            let hadActiveWheel = false;
            let hadPixelWheel = false;
            for (const entry of current.pendingWheels) {
              if (entry.event.defaultPrevented) continue;
              hadActiveWheel = true;
              if (entry.delta !== 0) {
                hadPixelWheel = true;
                const nextTop = Math.max(0, Math.min(boundMax, virtualTop + entry.delta));
                total += nextTop - virtualTop;
                virtualTop = nextTop;
              }
            }
            if (hadPixelWheel) pendingScrollDelta = total;
            else if (hadActiveWheel || current.pendingUserInput) {
              pendingScrollDelta = element.scrollTop - current.top;
              exactInput = false;
            }
          } else if (current.pendingUserInput) {
            pendingScrollDelta = element.scrollTop - current.top;
            exactInput = false;
          }
          current.pendingUserInput = false;
          current.pendingWheels = [];
          // Nothing above the anchor moved (e.g. a reply appended below): wherever the reader has
          // scrolled, including a fling whose scroll events have not arrived yet, is already right.
          const contentTop = rect.top - scrollerRect.top + element.scrollTop;
          const shifted = Math.abs(contentTop - before.readingAnchor.contentTop) > 0.5;
          const expectedTop = before.readingAnchor.top - pendingScrollDelta;
          const delta = shifted ? (rect.top - scrollerRect.top) - expectedTop : 0;
          // Unshifted, scrollTop is left for restore() to classify against the previous metrics: a
          // reader's scroll is committed there, a layout clamp (the keyboard closing) is not saved as one.
          // A touch drag (or line/page wheel) in the same frame as the browser's own scroll anchoring
          // (Safari 27+, Chromium, Firefox) cannot be told apart from that anchoring: trust the browser,
          // as before this hook corrected anything, and leave restore() to record where the reader is.
          if (!shifted || (!exactInput && nativeScrollAnchoring(element))) {
            // Nothing to correct.
          } else if (Math.abs(delta) > 0.5) {
            element.style.overflowAnchor = "none";
            view.top = Math.max(0, element.scrollTop + delta);
            if (current.suspended) current.suspended.top = view.top;
            write(element, view.top);
            element.style.overflowAnchor = current.anchoring;
          } else if (element.scrollTop !== current.top) {
            current.top = element.scrollTop;
            view.top = Math.max(0, element.scrollTop);
            if (current.suspended) current.suspended.top = view.top;
          }
        }
      }
    }
    shown.current = {
      key: threadKey,
      count: visibleEntries.length,
      anchor: visibleEntries[anchorAt]?.id,
      anchorAt,
      last,
      visibleIds,
      readingAnchor: element && !view.followLatest && !current?.restoring ? measureReadingAnchor(element) : null,
    };
    restore();
  }, [entries, hiddenCount]);

  // Live history replacing a cached/stale snapshot can add messages, cards, or banners
  // without toggling `loaded`; re-pin followers while preserving scrolled-up readers.
  useLayoutEffect(() => {
    const previous = previousStale.current;
    previousStale.current = { key: threadKey, stale };
    const current = active.current;
    if (!current?.loaded || current.key !== threadKey) return;
    if (previous.key === threadKey && previous.stale && !stale) {
      if (current.view.followLatest) {
        current.restoring = true;
        restore();
        scheduleSettle(current);
      } else {
        restore();
      }
    }
  }, [threadKey, loaded, stale]);

  const loadEarlier = () => {
    const element = scroller.current;
    if (!element || !hiddenCount) return;
    const current = active.current;
    if (current?.loaded && current.key === threadKey) {
      current.restoring = false;
      stopJump(current, element);
      current.resuming = false;
      current.suspended = null;
      cancelSettle(current);
      element.style.overflowAnchor = current.anchoring;
      current.view.top = Math.max(0, element.scrollTop);
    }
    view.followLatest = false;
    setShowJump(true);
    view.visibleCount += HISTORY_BATCH;
    refreshHistory((revision) => revision + 1);
  };

  const revealEntry = (id: string) => {
    const index = entries.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    view.followLatest = false;
    if (active.current) {
      active.current.restoring = false;
      stopJump(active.current, scroller.current);
      active.current.resuming = false;
      active.current.suspended = null;
      active.current.revealingUntil = now() + REVEAL_GRACE_MS;
      cancelSettle(active.current);
    }
    setShowJump(true);
    view.visibleCount = Math.max(view.visibleCount, entries.length - index);
    refreshHistory((revision) => revision + 1);
    return true;
  };

  const scrollToEntry = (target: HTMLElement, options: ScrollIntoViewOptions = { block: "center" }) => {
    const current = active.current;
    const element = scroller.current;
    view.followLatest = false;
    if (current && current.key === threadKey) {
      current.restoring = false;
      stopJump(current, element);
      current.resuming = false;
      current.suspended = null;
      current.revealingUntil = now() + REVEAL_GRACE_MS;
      cancelSettle(current);
    }
    if (element) {
      written.current.delete(element);
      if (current) element.style.overflowAnchor = current.anchoring;
    }
    target.scrollIntoView(options);
    const atBottom = Boolean(element && (element.clientHeight > 0 || element.scrollHeight > 0) && isAtBottom(element));
    if (atBottom) {
      view.followLatest = true;
      if (current && current.key === threadKey) current.revealingUntil = 0;
      setShowJump(false);
    } else {
      setShowJump(true);
    }
    if (current && current.key === threadKey && element) {
      current.height = element.scrollHeight;
      current.viewportHeight = element.clientHeight;
      current.top = element.scrollTop;
      current.view.top = Math.max(0, element.scrollTop);
      if (shown.current && shown.current.key === threadKey) {
        shown.current.readingAnchor = atBottom ? null : measureReadingAnchor(element);
      }
    }
  };

  const scrollToLatest = (behavior: ScrollBehavior = "smooth") => {
    const current = active.current;
    const element = scroller.current;
    if (!current?.loaded || current.key !== threadKey || !element) return;
    current.view.followLatest = true;
    current.restoring = true;
    current.resuming = false;
    current.suspended = null;
    current.revealingUntil = 0;
    setShowJump(false);
    cancelSettle(current);
    cancelJump(current);
    const reducedMotion = typeof window !== "undefined" && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (behavior === "smooth" && !reducedMotion && typeof element.scrollTo === "function") {
      current.jumping = true;
      current.nativeSmoothActive = true;
      current.top = element.scrollTop;
      element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
      if (isAtBottom(element)) {
        current.jumping = false;
        current.top = element.scrollTop;
        current.view.top = Math.max(0, element.scrollTop);
      } else {
        scheduleJumpFallback(current);
      }
      return;
    }
    stopJump(current, element);
    write(element, element.scrollHeight);
  };

  const onUserScrollIntent = (event?: SyntheticEvent | Event) => {
    const current = active.current;
    const element = scroller.current;
    if (!current?.loaded || current.key !== threadKey || !element) return;
    const type = event?.type;
    // Non-scrolling keys (e.g. Shift, Meta, Escape), canceled events, and zoom wheel gestures are not scroll intent.
    const nativeEvent = event ? ("nativeEvent" in event ? event.nativeEvent : event) : null;
    if (event?.defaultPrevented || nativeEvent?.defaultPrevented) return;
    if (type === "keydown") {
      const key = eventKey(event);
      if (key !== null && !SCROLL_KEYS.has(key)) return;
      if (isEditableKeyTarget(nativeEvent?.target ?? event?.target, key)) return;
    }
    if (isNonVerticalWheel(event)) return;
    const point = pointerPoint(event);
    const tapStart = type === "touchstart" || type === "pointerdown";
    const pointerDrag = type === "touchmove" || type === "pointermove";
    const gestureTarget = nativeEvent?.target ?? event?.target;
    const wheel = type === "wheel" ? (nativeEvent as { deltaY?: unknown } | null) : null;
    const rawWheelY = typeof wheel?.deltaY === "number" ? wheel.deltaY : 0;
    const wheelDelta = wheelDeltaY(event);
    if (tapStart) {
      current.pointerStart = point;
      current.touchStartTop = element.scrollTop;
    }
    // Direction of the gesture: toward older messages (up) is the reader leaving the latest message.
    const pointerType = (nativeEvent as { pointerType?: unknown } | null)?.pointerType;
    const touchLike = type === "touchstart" || type === "touchmove" || pointerType === "touch" || pointerType === "pen";
    let upward = false;
    if (type === "wheel") {
      upward = rawWheelY < 0;
    } else if (type === "keydown") {
      const key = eventKey(event);
      upward = key !== null && (UPWARD_KEYS.has(key) || (key === " " && (nativeEvent as { shiftKey?: unknown } | null)?.shiftKey === true));
    } else if (touchLike && point) {
      // One finger moving down the screen, mostly vertically and past jitter since it touched down,
      // scrolls the transcript up. A sideways swipe (a table or code block) or a pinch does not.
      const touches = (nativeEvent as { touches?: ArrayLike<unknown> } | null)?.touches;
      const singleFinger = !touches || touches.length <= 1;
      if (tapStart) current.touchY = point.y;
      else if (pointerDrag && singleFinger && current.pointerStart && current.touchY !== null) {
        const dy = point.y - current.pointerStart.y;
        const dx = Math.abs(point.x - current.pointerStart.x);
        upward = dy >= RESUME_DRAG_PX && dy > dx && point.y > current.touchY;
      }
      if (!singleFinger) current.touchY = null;
      else if (current.touchY !== null) current.touchY = point.y;
    }
    // Already at the top (a chat too short to scroll), or a nested scroller takes it: the transcript cannot move up.
    if (upward && (element.scrollTop <= 0 || innerScrollerTakes(gestureTarget, element, -1))) upward = false;
    // A gesture a nested scroller takes (it can still move that way, or contains its overscroll) never
    // reaches the transcript: it must not drop resume protection, stop a jump to latest, cancel
    // restoration, or be counted as transcript movement for the reading anchor.
    if (rawWheelY !== 0 && innerScrollerTakes(gestureTarget, element, rawWheelY)) return;
    // Once the transcript has moved during a touch, it owns the pan (WebKit latches it) even if the
    // finger reverses toward a direction the nested scroller could take. A smooth jump to latest moves
    // the transcript down by itself, so during one only movement back up shows the reader's hand.
    const touchMoved = current.touchStartTop === null ? 0 : element.scrollTop - current.touchStartTop;
    const transcriptOwnsTouch = current.jumping || current.nativeSmoothActive ? touchMoved < -BOTTOM_TOLERANCE : Math.abs(touchMoved) > BOTTOM_TOLERANCE;
    const dragY = touchLike && pointerDrag && point && current.pointerStart ? point.y - current.pointerStart.y : 0;
    const verticalDrag = Math.abs(dragY) >= RESUME_DRAG_PX && point !== null && current.pointerStart !== null
      && Math.abs(dragY) > Math.abs(point.x - current.pointerStart.x);
    if (verticalDrag && !transcriptOwnsTouch && innerScrollerTakes(gestureTarget, element, dragY > 0 ? -1 : 1)) return;
    // Interrupting an in-flight smooth jump stops the native animation and hands control back immediately.
    if (current.jumping || current.nativeSmoothActive) {
      // Contact inside a nested scroller may stay there (a touch, finger jitter): wait until a vertical
      // drag reaches the transcript or the transcript has moved against the jump.
      if ((tapStart || (touchLike && pointerDrag && !verticalDrag && !transcriptOwnsTouch)) && insideNestedScroller(gestureTarget, element)) return;
      written.current.delete(element);
      current.revealingUntil = 0;
      commitUserScroll(current, element);
      return;
    }
    // A tap (including slight pointer/touch jitter) right after resume must not drop resume drift
    // protection; require real vertical drag travel or an explicit scroll event (wheel/keydown).
    if (current.resuming) {
      if (tapStart) return;
      if (pointerDrag && point) {
        if (!current.pointerStart) {
          current.pointerStart = point;
          return;
        }
        const dx = Math.abs(point.x - current.pointerStart.x);
        const dy = Math.abs(point.y - current.pointerStart.y);
        if (dy < RESUME_DRAG_PX || dy <= dx) return;
      }
    }
    written.current.delete(element);
    current.resuming = false;
    current.suspended = null;
    current.revealingUntil = 0;
    // While following latest, a tap/touch/keydown has not moved the scroller yet: cancel pending
    // restoration/settle timers, but wait for an actual upward scroll before dropping followLatest.
    if (current.view.followLatest) {
      // Only the reading-anchor correction reads queued wheels, and leaving latest clears them: none are kept here.
      if (!tapStart && type !== "wheel") current.pendingUserInput = true;
      if (upward) {
        current.upwardIntentAt = now();
        current.upwardIntentEvent = nativeEvent ?? null;
      }
      current.restoring = false;
      cancelSettle(current);
      element.style.overflowAnchor = current.anchoring;
      return;
    }
    const carriedWheels = element.scrollTop === current.top ? current.pendingWheels : [];
    const carriedNonWheel = element.scrollTop === current.top ? current.pendingUserInput : false;
    commitUserScroll(current, element);
    if (!tapStart) {
      current.pendingWheels = carriedWheels;
      current.pendingUserInput = carriedNonWheel;
      if (type === "wheel" && nativeEvent) current.pendingWheels.push({ event: nativeEvent, delta: wheelDelta });
      else current.pendingUserInput = true;
    }
  };

  const onScrollCapture = (event: UIEvent<HTMLDivElement>) => {
    const current = active.current;
    const element = scroller.current;
    const target = event.target;
    if (!current?.loaded || current.key !== threadKey || !element || !(target instanceof HTMLElement)) return;
    const expected = written.current.get(target);
    if (expected) {
      if (expected.owner === current && matchesOffset({ top: target.scrollTop, left: target.scrollLeft }, expected)) {
        if (target === element && (current.viewportHeight !== element.clientHeight || (current.view.followLatest && current.height !== element.scrollHeight))) {
          restore();
        }
        return;
      }
      written.current.delete(target);
    }
    if (target === element) {
      if (element.clientHeight <= 0 && element.scrollHeight <= 0) return;
      // A hidden or pagehide-suspended page cannot receive deliberate user scrolling; keep saved state until resume.
      if ((typeof document !== "undefined" && document.visibilityState === "hidden") || current.suspended !== null) return;
      // OS/bfcache scroll events fired during resume settle before any user scroll gesture are drift, not intent.
      if (current.resuming) {
        restore();
        return;
      }
      if (current.jumping) {
        if (isAtBottom(element)) {
          current.jumping = false;
          cancelJump(current);
          current.height = element.scrollHeight;
          current.viewportHeight = element.clientHeight;
          current.top = element.scrollTop;
          current.view.top = Math.max(0, element.scrollTop);
          current.view.followLatest = true;
          setShowJump(false);
          return;
        }
        if (element.scrollTop >= current.top - BOTTOM_TOLERANCE) {
          current.top = element.scrollTop;
          if (current.height !== element.scrollHeight || current.viewportHeight !== element.clientHeight) {
            restore();
          }
          return;
        }
        stopJump(current, element);
      }
      // Explicit search/quote reveal scrollIntoView takes precedence over simultaneous viewport resize.
      if (now() < current.revealingUntil) {
        commitUserScroll(current, element);
        return;
      }
      // Layout growth/shrinkage or a resized viewport can emit scroll before ResizeObserver runs.
      // That is layout, not a new reading position chosen by the user.
      if (isLayoutInducedScroll(
        {
          top: current.top,
          scrollHeight: current.height,
          clientHeight: current.viewportHeight,
          restoring: current.restoring,
          followLatest: current.view.followLatest,
          upwardIntent: current.view.followLatest && hasUpwardIntent(current),
        },
        element,
      )) {
        restore();
        return;
      }
      commitUserScroll(current, element);
    } else {
      const offset = contentOffset(target, element);
      if (offset) current.view.content.set(JSON.stringify([offset.entryId, offset.path]), offset);
    }
  };
  return { scroller, showJump, onScrollCapture, onUserScrollIntent, scrollToLatest, scrollToEntry, visibleEntries, hiddenCount, loadEarlier, revealEntry };
}
