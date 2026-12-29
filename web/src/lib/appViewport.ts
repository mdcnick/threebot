import { MOBILE_LAYOUT_QUERY } from "./layout";

// The app shell on a phone's visible viewport. useVisualViewport (beside this file) does the same for
// a single full-window panel; this one sizes the whole app once, at startup.

/** Less than this between the tallest viewport and the visible one is browser chrome, not a keyboard. */
export const KEYBOARD_MIN_HEIGHT = 150;

export type ViewportReading = {
  /** The layout viewport, which an iOS keyboard leaves alone and Android's `resizes-content` shrinks. */
  innerWidth: number;
  innerHeight: number;
  /** The visual viewport: what is left above the keyboard. */
  height: number;
  offsetTop: number;
  scale: number;
  /** Whether a text field has focus: only then is a shorter viewport a keyboard. */
  editing: boolean;
};

/**
 * Where the app shell goes on a phone: over the visible viewport, and whether the keyboard is up.
 * `tallest` keeps the tallest viewport seen per width, so a keyboard that resizes the layout
 * (Android) is told apart from one that only covers it (iOS) and from a rotation. Pinch zoom
 * returns null: the page is magnified, not shorter, and the shell keeps its layout size.
 */
export function appViewport(reading: ViewportReading, tallest: Map<number, number>): { height: number; top: number; keyboard: boolean } | null {
  if (Math.abs(reading.scale - 1) > 0.01) return null;
  if (!Number.isFinite(reading.height) || reading.height <= 0) return null;
  const full = Math.max(tallest.get(reading.innerWidth) ?? 0, reading.innerHeight, reading.height);
  tallest.set(reading.innerWidth, full);
  const height = Math.round(reading.height);
  return { height, top: Math.max(0, Math.round(reading.offsetTop)), keyboard: reading.editing && full - height >= KEYBOARD_MIN_HEIGHT };
}

function editing(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  if (element instanceof HTMLTextAreaElement) return !element.readOnly;
  if (element instanceof HTMLInputElement) return !element.readOnly && !["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(element.type);
  return element.isContentEditable;
}

function interactiveOverlay(element: Element | null): boolean {
  const tag = element?.tagName;
  return tag === "IFRAME" || tag === "SELECT";
}

/**
 * On a phone, keep the app shell on the visible viewport (`--app-height`, `--app-top` on <html>,
 * read by index.css) and mark `data-keyboard` while the keyboard is up. An iOS keyboard covers the
 * page instead of resizing it, so without this the browser pans the whole app up and the chat header
 * leaves the screen; and the home-indicator inset under the composer is wasted behind the keyboard.
 */
export function trackAppViewport(win: Window = window): () => void {
  const visual = win.visualViewport;
  if (!visual) return () => {};
  const root = win.document.documentElement;
  const mobile = win.matchMedia(MOBILE_LAYOUT_QUERY);
  const tallest = new Map<number, number>();
  let frame = 0;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let hadKeyboard = false;
  let pendingResumeReset = false;
  let resetScroll = false;
  const clear = () => {
    hadKeyboard = false;
    pendingResumeReset = false;
    resetScroll = false;
    root.style.removeProperty("--app-height");
    root.style.removeProperty("--app-top");
    delete root.dataset.keyboard;
  };
  const apply = () => {
    frame = 0;
    const active = win.document.activeElement;
    const isEditing = editing(active);
    const fit = mobile.matches ? appViewport({ innerWidth: win.innerWidth, innerHeight: win.innerHeight, height: visual.height, offsetTop: visual.offsetTop, scale: visual.scale, editing: isEditing }, tallest) : null;
    if (!fit) return clear();
    if (fit.keyboard || isEditing) {
      hadKeyboard = true;
      resetScroll = false;
    } else if (!interactiveOverlay(active) && (hadKeyboard || pendingResumeReset)) {
      // Dismissing an iOS keyboard or resuming a Home Screen app can leave the document scrolled
      // upward, shifting the top header out of view until scrollY is reset back to 0.
      if ((win.scrollY || 0) > 0) {
        if (!resetScroll) {
          resetScroll = true;
          win.scrollTo?.(0, 0);
          if ((win.scrollY || 0) === 0) {
            hadKeyboard = false;
            pendingResumeReset = false;
            resetScroll = false;
          }
        }
      } else {
        hadKeyboard = false;
        pendingResumeReset = false;
        resetScroll = false;
      }
    }
    root.style.setProperty("--app-height", `${fit.height}px`);
    root.style.setProperty("--app-top", `${fit.top}px`);
    if (fit.keyboard) root.dataset.keyboard = "open";
    else delete root.dataset.keyboard;
  };
  // One update per frame: iOS reports every step of the keyboard's slide.
  const update = () => { if (!frame) frame = win.requestAnimationFrame(apply); };
  // iOS keyboard dismiss, rotation, and Home Screen resume can finish animating after the event
  // without emitting a trailing visualViewport resize (or ignore a mid-animation scrollTo), so run
  // one bounded settle re-check that allows a retry of the scroll reset.
  const settle = () => {
    update();
    if (settleTimer !== undefined) win.clearTimeout(settleTimer);
    settleTimer = win.setTimeout(() => {
      settleTimer = undefined;
      resetScroll = false;
      update();
    }, 300);
  };
  const onResume = () => {
    pendingResumeReset = true;
    resetScroll = false;
    settle();
  };
  const onVisibility = () => { if (win.document.visibilityState !== "hidden") onResume(); };
  apply();
  visual.addEventListener("resize", update);
  visual.addEventListener("scroll", update);
  win.addEventListener("resize", update);
  win.addEventListener("orientationchange", settle);
  // Home Screen apps can resume with new geometry without a viewport resize.
  win.addEventListener("pageshow", onResume);
  win.document.addEventListener("visibilitychange", onVisibility);
  win.addEventListener("focusin", update);
  win.addEventListener("focusout", settle);
  mobile.addEventListener("change", update);
  return () => {
    if (frame) win.cancelAnimationFrame(frame);
    if (settleTimer !== undefined) win.clearTimeout(settleTimer);
    visual.removeEventListener("resize", update);
    visual.removeEventListener("scroll", update);
    win.removeEventListener("resize", update);
    win.removeEventListener("orientationchange", settle);
    win.removeEventListener("pageshow", onResume);
    win.document.removeEventListener("visibilitychange", onVisibility);
    win.removeEventListener("focusin", update);
    win.removeEventListener("focusout", settle);
    mobile.removeEventListener("change", update);
    clear();
  };
}
