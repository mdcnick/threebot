// Tells a link request that follows the user's own click in a frame apart from one that borrows the host
// page's user activation. Sandboxed `html_render` frames ask the host to open links (`ui/open-link`); the
// host checks that the frame holds focus and the page has transient activation. Both also hold when the
// user clicks elsewhere in Threebot and, within the activation's ~5s lifetime, the frame calls `focus()`
// on itself and sends a request (Chrome and Firefox let a frame take focus that way; WebKit does not).
//
// So after a trusted interaction outside the frame, a request needs evidence the user then went to the
// frame. What the host can observe differs by engine (checked in Chrome 145, Firefox 162, WebKit 27.2):
// - Firefox and WebKit (iPhone taps too) report the pointer entering the frame: `pointerover` /
//   `mouseover` on the iframe, `pointerout` / `mouseout` toward it, and `iframe:hover`.
// - Chrome reports nothing about the pointer once it is over a frame, but a real mouse is seen moving up
//   to the frame's edge, so the last host pointer sample lands next to it (within a few pixels: a pointer
//   resting well outside the card is not evidence). A sample over a link prompt is never evidence.
// Without any of these (e.g. a Chrome touch tap or a keyboard Tab press right before Enter, since Chromium
// grants transient activation on Tab and cannot distinguish native Tab traversal from script-driven focus),
// the host asks before opening instead of refusing.

/** Longest transient user activation lifetime across engines (5s), plus margin. */
export const HTML_RENDER_LINK_QUIET_MS = 6000;
/** How far from a frame's edge Chrome's last host pointer sample may land, in CSS pixels. */
export const HTML_RENDER_LINK_EDGE_PX = 16;
/** Most touch / pen pointers remembered as cancelled (scrolls) at once; the oldest are forgotten first. */
export const HTML_RENDER_LINK_MAX_CANCELLED = 64;
/** How long a cancelled pointer is remembered while its release has not come (a long-held scroll). */
const CANCELLED_TTL_MS = 60_000;

// Keys that only change modifiers or locks, and Escape: they do not grant activation, and holding Ctrl
// before Ctrl+clicking a link in a card must not count as leaving it.
const IGNORED_KEYS = new Set([
  "Alt", "AltGraph", "CapsLock", "Control", "Fn", "FnLock", "Hyper", "Meta", "NumLock", "OS",
  "ScrollLock", "Shift", "Super", "Symbol", "SymbolLock", "Escape",
]);

type Stamp = { at: number };
type FrameStamp = Stamp & { frame: Element };
type GuardState = {
  /** Last trusted interaction outside any frame that could have granted the page activation. */
  outside: (Stamp & { kind: "pointer" | "key" }) | null;
  /** Last trusted mouse or pen position seen by the host page. */
  sample: (Stamp & { x: number; y: number }) | null;
  /** Last time the host saw the pointer enter a frame. */
  entered: FrameStamp | null;
  /** Touch / pen pointers the browser cancelled (a scroll), by pointer id, with when; bounded. */
  cancelled: Map<number, number>;
  now: () => number;
};

const states = new WeakMap<Window, GuardState>();

function frameOf(view: Window, target: EventTarget | null): Element | null {
  return target instanceof (view as unknown as typeof globalThis).HTMLIFrameElement ? (target as Element) : null;
}

/**
 * Start watching trusted host interactions for `view` (idempotent). It runs when this module loads and
 * again when a frame mounts, so the click that opened the first card is already seen.
 */
export function installHtmlRenderLinkGuard(view: Window | null | undefined): void {
  if (!view || typeof view.addEventListener !== "function" || states.has(view)) return;
  const state: GuardState = {
    outside: null,
    sample: null,
    entered: null,
    cancelled: new Map(),
    now: () => (typeof view.performance?.now === "function" ? view.performance.now() : Date.now()),
  };
  states.set(view, state);
  const listen = <K extends keyof WindowEventMap>(type: K, fn: (event: WindowEventMap[K]) => void) =>
    view.addEventListener(type, (event) => {
      if (event.isTrusted) fn(event);
    }, { capture: true, passive: true });
  const outside = (kind: "pointer" | "key") => {
    state.outside = { at: state.now(), kind };
  };
  const sample = (event: MouseEvent) => {
    const frame = frameOf(view, event.target);
    if (frame) {
      state.entered = { frame, at: state.now() };
      return;
    }
    // The pointer is on a link prompt (Open / Dismiss), not at a frame's edge, even if the prompt is.
    if (onPrompt(view, event.target)) {
      state.sample = null;
      return;
    }
    // A finger has no position between taps, so only mouse and pen positions say where the user went.
    if ((event as PointerEvent).pointerType === "touch") return;
    // Browsers repeat a move at the same spot after scrolling or layout changes; only real movement counts.
    const last = state.sample;
    if (last && last.x === event.clientX && last.y === event.clientY && event.type !== "pointerdown") return;
    state.sample = { x: event.clientX, y: event.clientY, at: state.now() };
  };

  // Browsers that number touches afresh would otherwise grow this with every scroll: keep it bounded.
  const pruneCancelled = () => {
    const now = state.now();
    for (const [id, at] of state.cancelled) {
      if (state.cancelled.size > HTML_RENDER_LINK_MAX_CANCELLED || now - at > CANCELLED_TTL_MS) state.cancelled.delete(id);
    }
  };

  // Mouse activation comes on press; touch and pen activation on a release that was not a scroll.
  listen("pointerdown", (event) => {
    if (event.pointerType !== "mouse") state.cancelled.delete(event.pointerId);
    pruneCancelled();
    sample(event);
    if (event.pointerType === "mouse" || !event.pointerType) outside("pointer");
  });
  listen("pointercancel", (event) => {
    state.cancelled.delete(event.pointerId);
    state.cancelled.set(event.pointerId, state.now());
    pruneCancelled();
  });
  listen("pointerup", (event) => {
    if (event.pointerType === "mouse" || !event.pointerType) return;
    const cancelledAt = state.cancelled.get(event.pointerId);
    state.cancelled.delete(event.pointerId);
    const wasCancelled = cancelledAt !== undefined && state.now() - cancelledAt <= CANCELLED_TTL_MS;
    if (!wasCancelled) outside("pointer");
  });
  listen("mousedown", () => outside("pointer"));
  listen("click", (event) => outside(event.detail === 0 ? "key" : "pointer"));
  listen("keydown", (event) => {
    if (IGNORED_KEYS.has(event.key)) return;
    outside("key");
  });
  for (const type of ["pointerover", "pointermove", "mouseover", "mousemove"] as const) listen(type, sample);
  for (const type of ["pointerout", "mouseout"] as const) {
    listen(type, (event) => {
      const frame = frameOf(view, event.relatedTarget);
      if (frame) state.entered = { frame, at: state.now() };
    });
  }
}

function onPrompt(view: Window, target: EventTarget | null): boolean {
  const ElementCtor = (view as unknown as typeof globalThis).Element;
  return typeof ElementCtor === "function" && target instanceof ElementCtor && target.closest("[data-html-render-link-prompt]") !== null;
}

/** How many cancelled pointers the guard for `view` remembers (for tests). */
export function htmlRenderLinkGuardCancelledCount(view: Window): number {
  return states.get(view)?.cancelled.size ?? 0;
}

function hovered(frame: Element): boolean {
  try {
    return frame.matches(":hover");
  } catch {
    return false;
  }
}

/**
 * Whether a link request from `frame` (already focused, with live user activation) might be borrowing
 * activation from an interaction elsewhere in the page, so the host should ask before opening it.
 */
export function htmlRenderLinkNeedsConfirmation(frame: Element): boolean {
  const view = frame.ownerDocument.defaultView;
  const state = view ? states.get(view) : undefined;
  const out = state?.outside;
  if (!state || !out || state.now() - out.at > HTML_RENDER_LINK_QUIET_MS) return false;
  if (state.entered?.frame === frame && state.entered.at > out.at) return false;
  // After a pointer interaction elsewhere the pointer was outside the frame, so hovering it now means the
  // user moved to it. After a key press the pointer may simply have been resting on the frame.
  if (out.kind === "pointer" && hovered(frame)) return false;
  const s = state.sample;
  if (s && s.at > out.at) {
    const r = frame.getBoundingClientRect();
    const edge = HTML_RENDER_LINK_EDGE_PX;
    if (s.x >= r.left - edge && s.x <= r.right + edge && s.y >= r.top - edge && s.y <= r.bottom + edge) return false;
  }
  return true;
}

// Install eagerly: a card's frame mounts (and its effects run) after the click that showed it.
if (typeof window !== "undefined") installHtmlRenderLinkGuard(window);
