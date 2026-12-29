import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import clsx from "clsx";
import { ArrowLeft, ArrowRight, Monitor, MonitorOff, RotateCw, WifiOff } from "lucide-react";
import { Spinner } from "./ui";
import { useT } from "../i18n";
import { botMainThreadKey, useApp } from "../store";
import { browserStreamUrl, watchBrowser, type BrowserState } from "../lib/previewApi";
import { frameCapFor, useComputerDock, type ComputerZoom } from "../lib/computerDock";
import { MOBILE_LAYOUT_QUERY } from "../lib/layout";
import type { Bot } from "../lib/types";
import "./Computer.css";

// The Bot's computer: T3's headless browser on the server, streamed as JPEG frames over
// /api/preview-stream/ws. Watching is read-only; "Take control" forwards mouse and keys.
// Besides input, the stream takes T3's own viewer messages: ack, pause/resume, and frameCap
// once T3 says frameCapSupported. Back, forward and reload are viewer input like navigate,
// so T3 only acts on them from the viewer in control.

const subscribeVisibility = (listener: () => void) => { document.addEventListener("visibilitychange", listener); return () => document.removeEventListener("visibilitychange", listener); };
/** Whether this browser tab is showing: a hidden page streams nothing. */
export const usePageVisible = () => useSyncExternalStore(subscribeVisibility, () => document.visibilityState !== "hidden", () => true);
const RETRY_MAX_MS = 10_000;
const CAP_SHRINK = 0.75; // Ask for smaller frames only once the screen is clearly smaller, so a drag doesn't thrash.
const ACK_MESSAGE = JSON.stringify({ type: "ack" });
const RELEASE_MESSAGE = JSON.stringify({ type: "releaseControl" });
// T3 sizes the page to the controlling viewer in Fit, within these bounds (ServerBrowser "resize").
const VIEWPORT_MIN = 100, VIEWPORT_MAX_WIDTH = 3840, VIEWPORT_MAX_HEIGHT = 2160;
const RESIZE_DEBOUNCE_MS = 150;
const RESTORE_WAIT_MS = 1000;
const CLOSE_WAIT_MS = 1000;
const FRAME_SETTLE_MS = 350; // Longer than T3's 200ms screencast settle so a replacement frame wins when one is coming.
const ASPECT_SLOP = 0.01; // JPEG sides round to whole pixels when T3 scales a frame down.
type Size = { width: number; height: number };
/** `size` is what a resize sends, in the page's own pixels; `expect` is the layout size T3 then reports. */
type Resize = { size: Size; expect: Size };
/** `answers` are the layout sizes T3 reports, in order, before the restore has landed. */
type Restore = { size: Size; answers: Size[]; zoom: number };

/** T3 reports the page's layout size, its own pixels divided by the tab's zoom ("resize" takes its own pixels). */
const zoomOf = (value: number | undefined) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 1;
const layoutOf = (size: Size, zoom: number): Size => ({ width: Math.max(1, Math.round(size.width / zoom)), height: Math.max(1, Math.round(size.height / zoom)) });
const pixelsOf = (size: Size, zoom: number): Size => ({
  width: Math.min(Math.max(Math.round(size.width * zoom), VIEWPORT_MIN), VIEWPORT_MAX_WIDTH),
  height: Math.min(Math.max(Math.round(size.height * zoom), VIEWPORT_MIN), VIEWPORT_MAX_HEIGHT),
});
// Rounding through non-100% zoom can move a side by a pixel; 100% zoom matches exact pixels.
const sameLayout = (a: Size, b: Size, zoom = 1) => {
  const slop = zoom === 1 ? 0 : 1;
  return Math.abs(a.width - b.width) <= slop && Math.abs(a.height - b.height) <= slop;
};

const SAVED_ORIGINALS_MAX = 32;
/** Pre-control viewport size saved per tab across transient disconnects, cleared once restored or gone. */
const savedOriginals = new Map<string, Size>();
function rememberOriginal(key: string, size: Size) {
  savedOriginals.delete(key);
  savedOriginals.set(key, size);
  if (savedOriginals.size > SAVED_ORIGINALS_MAX) {
    const oldest = savedOriginals.keys().next().value;
    if (oldest !== undefined) savedOriginals.delete(oldest);
  }
}

/** One controlling socket per tab at a time: T3 refuses takeControl while another viewer still owns
 * the tab, so a retake waits until the previous socket has restored, released and closed. */
const handoffs = new Map<string, Promise<void>>();
function trackHandoff(key: string, done: Promise<void>) {
  const previous = handoffs.get(key);
  const all: Promise<void> = (previous ? Promise.all([previous, done]) : done).then(() => { if (handoffs.get(key) === all) handoffs.delete(key); });
  handoffs.set(key, all);
}

/** Close a controlling socket. T3 drops input still queued when control changes hands, so a resize sent
 * just before releaseControl would be lost: restore the page's size first and release once T3 has
 * answered every resize still on its way and the restore itself, or after a bounded wait. T3 answers
 * each resize that changes the page's size once, in the order sent, so an earlier report of the
 * restore's size is not its answer. Settles once the socket has closed, or after a bounded wait for that. */
function handBack(socket: WebSocket, release: boolean, restore: Restore | null) {
  return new Promise<void>(resolve => {
    let restoreTimer: ReturnType<typeof setTimeout> | null = null;
    let closeTimer: ReturnType<typeof setTimeout> | null = null;
    let closing = false, done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (restoreTimer !== null) clearTimeout(restoreTimer);
      if (closeTimer !== null) clearTimeout(closeTimer);
      restoreTimer = closeTimer = null;
      socket.onmessage = null; socket.onclose = null;
      resolve();
    };
    const close = () => {
      if (closing || done) return;
      closing = true;
      if (restoreTimer !== null) clearTimeout(restoreTimer);
      restoreTimer = null;
      socket.onmessage = null;
      if (release && socket.readyState === WebSocket.OPEN) {
        try { socket.send(RELEASE_MESSAGE); } catch { /* Disconnect also releases viewer ownership on T3. */ }
      }
      try { socket.close(); } catch { /* Already closing. */ }
      if (!done) closeTimer = setTimeout(finish, CLOSE_WAIT_MS);
    };
    // A socket that closes early, even mid restore, ends the hand back at once.
    socket.onclose = finish;
    if (socket.readyState === WebSocket.CLOSED) { finish(); return; }
    if (!release || !restore || socket.readyState !== WebSocket.OPEN) { close(); return; }
    let answered = 0;
    socket.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        const message: unknown = JSON.parse(ev.data);
        if (!message || typeof message !== "object" || !("type" in message)) return;
        const next = restore.answers[answered];
        if (next && message.type === "viewport" && "width" in message && "height" in message && typeof message.width === "number" && typeof message.height === "number" && sameLayout({ width: message.width, height: message.height }, next, restore.zoom)) answered++;
        const lost = message.type === "control" && "controller" in message && message.controller !== "you";
        if (answered >= restore.answers.length || lost) close();
      } catch { /* Ignore unknown stream metadata. */ }
    };
    restoreTimer = setTimeout(close, RESTORE_WAIT_MS);
    try { socket.send(JSON.stringify({ type: "resize", ...restore.size })); } catch { close(); return; }
    if (!restore.answers.length) close();
  });
}

export function useBrowser(threadId: string | null | undefined) {
  const [result, setResult] = useState<{ target: string; state: BrowserState } | null>(null);
  const refresh = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    if (!threadId) return;
    const watcher = watchBrowser(threadId, state => setResult({ target: threadId, state }));
    refresh.current = watcher.refresh;
    return () => { refresh.current = null; watcher.dispose(); };
  }, [threadId]);
  const state: BrowserState = result && result.target === threadId ? result.state : { kind: "loading" };
  return { state, refresh: () => refresh.current?.() };
}

const MODIFIERS = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) =>
  (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
const BUTTONS = ["left", "middle", "right"] as const;

export type ComputerFeed = "connecting" | "live" | "reconnecting" | "gone" | "error" | "paused";
export type ComputerControl = { canOperate: boolean; controller: "agent" | "you" | "another-viewer" | "unclaimed" };
type Point = { x: number; y: number; scaleX: number; scaleY: number };
type MouseButton = typeof BUTTONS[number];
type Click = { button: MouseButton; pointerType: string; time: number; x: number; y: number; count: number };
type Press = { id: number; touch: boolean; startX: number; startY: number; lastX: number; lastY: number; panning: boolean; point: Point; buttons: number; clicks: Record<MouseButton, number> };
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_SLOP_PX = 4;
const TEXT_LIMIT = 10_000; // ServerBrowser dispatchViewerInput limits each text message in UTF-16 units.
const CONTROL_KEYS = [{ key: "Enter", code: "Enter", keyCode: 13 }, { key: "Backspace", code: "Backspace", keyCode: 8 }, { key: "Tab", code: "Tab", keyCode: 9 }, { key: "Escape", code: "Escape", keyCode: 27 }] as const;

export function ComputerNotice({ icon, title, detail, children, error }: {
  icon: React.ReactNode; title: string; detail?: string; children?: React.ReactNode; error?: boolean;
}) {
  return <div className="computer-notice">
    <div>
      <div aria-hidden="true">{icon}</div>
      <strong role={error ? "alert" : "status"}>{title}</strong>
      {detail && <p>{detail}</p>}
      {children}
    </div>
  </div>;
}

export function ComputerScreen({ threadId, tabId, interactive, url = "", className, zoom = "fit", zoomFactor = 1, keyboardPanel = true, onControl, onFeed, closedAction, thumbnail }: {
  threadId: string; tabId: string; interactive: boolean; url?: string; className?: string; zoom?: ComputerZoom;
  /** The tab's page zoom in T3 (preview zoomFactor). */
  zoomFactor?: number;
  /** The on-screen text entry for touch keyboards; it still appears to keep text a paste couldn't send. */
  keyboardPanel?: boolean;
  onControl?: (control: ComputerControl | null) => void;
  onFeed?: (feed: ComputerFeed) => void;
  closedAction?: React.ReactNode;
  thumbnail?: boolean;
}) {
  const t = useT();
  const img = useRef<HTMLImageElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const ws = useRef<WebSocket | null>(null);
  const viewport = useRef({ width: 1280, height: 800 });
  const ownership = useRef<ComputerControl | null>(null);
  const press = useRef<Press | null>(null);
  const lastClick = useRef<Click | null>(null);
  const keys = useRef(new Map<string, { key: string; code: string; keyCode: number }>());
  const pendingMove = useRef<Record<string, unknown> | null>(null);
  const moveFrame = useRef<number | null>(null);
  // Fit in control sizes the page to this screen. `original` is the page's size before, in its own
  // pixels, for hand back; `outstanding` are sent resizes T3 has not answered yet, oldest first.
  const fit = useRef<{ original: Size | null; sent: Size | null; outstanding: Resize[]; known: boolean; timer: ReturnType<typeof setTimeout> | null }>({ original: null, sent: null, outstanding: [], known: false, timer: null });
  // Pointer input maps through the frame on screen, so it waits for this socket's viewport and a frame
  // decoded on this socket that was drawn at the page's current size. A kept frame only shows.
  const ready = useRef({ viewport: false, frame: false });
  const frameFits = (size: Size) => {
    const el = img.current;
    if (!el?.naturalWidth || !el.naturalHeight) return false;
    const page = size.width / size.height;
    return Math.abs(el.naturalWidth / el.naturalHeight - page) <= page * ASPECT_SLOP;
  };
  const retries = useRef(0);
  const frameCap = useRef<{ supported: boolean; sent: { maxWidth: number; maxHeight: number } | null }>({ supported: false, sent: null });
  const pendingWheel = useRef<{ x: number; y: number; deltaX: number; deltaY: number; modifiers: number } | null>(null);
  const wheelFrame = useRef<number | null>(null);
  const interactiveRef = useRef(interactive);
  interactiveRef.current = interactive;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const zoomFactorRef = useRef(zoomFactor);
  zoomFactorRef.current = zoomFactor;
  const controlCallback = useRef(onControl);
  controlCallback.current = onControl;
  const visible = usePageVisible();
  // Watching stops while the page is hidden; control keeps its connection and only pauses frames.
  const suspended = !interactive && !visible;
  const [control, setControl] = useState<ComputerControl | null>(null);
  const [text, setText] = useState("");
  const [address, setAddress] = useState(url);
  const [addressError, setAddressError] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);
  const textHintId = useId();
  const [state, setState] = useState<Exclude<ComputerFeed, "paused">>("connecting");
  useEffect(() => { onFeed?.(visible ? state : "paused"); }, [onFeed, state, visible]);
  const [hasFrame, setHasFrame] = useState(false);
  const [page, setPage] = useState(viewport.current);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const canInput = interactive && control?.canOperate === true && control.controller === "you";
  const hasControl = () => interactiveRef.current && ownership.current?.canOperate === true && ownership.current.controller === "you";
  useEffect(() => { setAddress(url); setAddressError(null); }, [threadId, tabId, url, interactive]);
  // The same screen stays mounted across take and hand back; nothing typed outlives control.
  useEffect(() => { if (!interactive) { setText(""); setTextError(null); } }, [interactive]);
  const stream = (message: Record<string, unknown>) => {
    if (ws.current?.readyState !== WebSocket.OPEN) return false;
    try { ws.current.send(JSON.stringify(message)); return true; } catch { return false; }
  };
  const send = (message: Record<string, unknown>) => {
    if (!hasControl()) return false;
    return stream(message);
  };
  const cancelMove = () => {
    if (moveFrame.current !== null) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(moveFrame.current);
      moveFrame.current = null;
    }
    pendingMove.current = null;
  };
  const flushMove = () => {
    if (moveFrame.current !== null) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(moveFrame.current);
      moveFrame.current = null;
    }
    const next = pendingMove.current;
    pendingMove.current = null;
    if (next) send(next);
  };
  // Only the newest move in each animation frame goes out; every other input flushes it first,
  // and a move flushes a waiting wheel first, so the page gets them in the order they happened.
  const queueMove = (message: Record<string, unknown>) => {
    flushWheel();
    pendingMove.current = message;
    if (typeof requestAnimationFrame === "function") {
      if (moveFrame.current === null) moveFrame.current = requestAnimationFrame(flushMove);
    } else {
      flushMove();
    }
  };
  const cancelWheel = () => {
    if (wheelFrame.current !== null) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(wheelFrame.current);
      wheelFrame.current = null;
    }
    pendingWheel.current = null;
  };
  const flushWheel = () => {
    if (wheelFrame.current !== null) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(wheelFrame.current);
      wheelFrame.current = null;
    }
    const next = pendingWheel.current;
    pendingWheel.current = null;
    if (next) send({ type: "wheel", ...next });
  };
  // At most one of a move and a wheel waits at a time; send whichever does.
  const flushInput = () => { flushWheel(); flushMove(); };
  const queueWheel = (at: Point, deltaX: number, deltaY: number, modifiers: number) => {
    if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY) || (!deltaX && !deltaY)) return;
    flushMove();
    const pending = pendingWheel.current;
    const sameGesture =
      pending !== null &&
      pending.modifiers === modifiers &&
      (pending.deltaX === 0 || deltaX === 0 || Math.sign(pending.deltaX) === Math.sign(deltaX)) &&
      (pending.deltaY === 0 || deltaY === 0 || Math.sign(pending.deltaY) === Math.sign(deltaY));
    if (pending && !sameGesture) flushWheel();
    const current = pendingWheel.current;
    pendingWheel.current = {
      x: at.x,
      y: at.y,
      deltaX: (current?.deltaX ?? 0) + deltaX,
      deltaY: (current?.deltaY ?? 0) + deltaY,
      modifiers,
    };
    if (typeof requestAnimationFrame === "function") {
      if (wheelFrame.current === null) wheelFrame.current = requestAnimationFrame(flushWheel);
    } else {
      flushWheel();
    }
  };
  const measureFrameCap = () => {
    const el = box.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return null;
    return frameCapFor(rect, viewport.current, zoomRef.current, window.devicePixelRatio || 1);
  };
  // Sharp at any panel size: ask for frames as large as the screen shows them, in device pixels.
  const updateFrameCap = () => {
    if (!frameCap.current.supported) return;
    const next = measureFrameCap();
    if (!next) return;
    const sent = frameCap.current.sent;
    const grow = !sent || next.maxWidth > sent.maxWidth || next.maxHeight > sent.maxHeight;
    const shrink = sent && (next.maxWidth <= sent.maxWidth * CAP_SHRINK || next.maxHeight <= sent.maxHeight * CAP_SHRINK);
    if ((grow || shrink) && stream({ type: "frameCap", ...next })) frameCap.current.sent = next;
  };
  const cancelViewportSync = () => {
    if (fit.current.timer !== null) clearTimeout(fit.current.timer);
    fit.current.timer = null;
  };
  // In control and Fit, T3 lays the page out at this screen's size, as its own viewer does.
  const syncViewport = () => {
    cancelViewportSync();
    if (!hasControl() || zoomRef.current !== "fit" || !fit.current.known) return;
    const rect = box.current?.getBoundingClientRect();
    if (!rect || rect.width < VIEWPORT_MIN || rect.height < VIEWPORT_MIN) return;
    const next = { width: Math.min(Math.round(rect.width), VIEWPORT_MAX_WIDTH), height: Math.min(Math.round(rect.height), VIEWPORT_MAX_HEIGHT) };
    const sent = fit.current.sent;
    if (sent && sent.width === next.width && sent.height === next.height) return;
    const factor = zoomOf(zoomFactorRef.current);
    // Already this size with nothing on the way: a resize T3 would not answer has nothing to do.
    if (!fit.current.outstanding.length && sameLayout(viewport.current, layoutOf(next, factor), factor)) return;
    const key = target.current;
    const original = fit.current.original ?? (key ? savedOriginals.get(key) : undefined) ?? pixelsOf(viewport.current, factor);
    if (send({ type: "resize", ...next })) {
      fit.current.original = original;
      if (key) rememberOriginal(key, original);
      fit.current.sent = next;
      fit.current.outstanding.push({ size: next, expect: layoutOf(next, factor) });
    }
  };
  /** What hand back sends: the page's size from before control, if any resize went out since (even
   * one T3 has not answered yet) or across a transient disconnect, unless the page already reports
   * that size. Hand back waits for T3's answer to each resize still on its way, then the restore's
   * own, which T3 skips when the last of them already sizes the page that way. */
  const restoreTarget = (key: string): Restore | null => {
    const saved = savedOriginals.get(key);
    const original = fit.current.original ?? saved;
    if (!original || !fit.current.known || (!fit.current.sent && !saved)) return null;
    const factor = zoomOf(zoomFactorRef.current);
    const expect = layoutOf(original, factor);
    const last = fit.current.outstanding.at(-1);
    if (!last && sameLayout(viewport.current, expect, factor)) {
      savedOriginals.delete(key);
      return null;
    }
    const unchanged = last !== undefined && last.size.width === original.width && last.size.height === original.height;
    return { size: original, zoom: factor, answers: [...fit.current.outstanding.map(resize => resize.expect), ...(unchanged ? [] : [expect])] };
  };
  const scheduleViewportSync = () => {
    cancelViewportSync();
    if (hasControl() && zoomRef.current === "fit") fit.current.timer = setTimeout(syncViewport, RESIZE_DEBOUNCE_MS);
  };
  const queueText = (value: string) => {
    if (!value || value.length > TEXT_LIMIT) return false;
    const queued = send({ type: "text", text: value });
    setTextError(queued ? null : t("computer.textNotSent"));
    return queued;
  };
  const countClick = (event: React.PointerEvent, button: MouseButton) => {
    const last = lastClick.current;
    const elapsed = last ? event.timeStamp - last.time : -1;
    const count = last && last.button === button && last.pointerType === event.pointerType && elapsed >= 0 && elapsed < MULTI_CLICK_MS && Math.hypot(event.clientX - last.x, event.clientY - last.y) < MULTI_CLICK_SLOP_PX ? last.count + 1 : 1;
    lastClick.current = { button, pointerType: event.pointerType, time: event.timeStamp, x: event.clientX, y: event.clientY, count };
    return count;
  };
  const releasePress = (resetClicks = false) => {
    const held = press.current;
    press.current = null;
    if (!held) return;
    flushInput();
    if (resetClicks) lastClick.current = null;
    for (const [bit, button] of [[1, "left"], [2, "right"], [4, "middle"]] as const) {
      if (!(held.buttons & bit)) continue;
      held.buttons &= ~bit;
      send({ type: "mouse", action: "up", x: held.point.x, y: held.point.y, button, buttons: held.buttons, clickCount: held.clicks[button], modifiers: 0 });
    }
  };
  const releaseKeys = () => {
    for (const held of keys.current.values()) send({ type: "key", action: "up", ...held, modifiers: 0 });
    keys.current.clear();
  };

  const shown = useRef<string | null>(null);
  const target = useRef("");
  const mode = useRef("");
  useEffect(() => () => { cancelWheel(); cancelMove(); cancelViewportSync(); if (shown.current) URL.revokeObjectURL(shown.current); shown.current = null; }, []);
  useEffect(() => {
    setControl(null); ownership.current = null; lastClick.current = null; cancelWheel(); cancelMove();
    controlCallback.current?.(null);
    // A reconnect, take control or hand back keeps the last frame on screen, dimmed; another tab starts blank.
    const frameTarget = `${threadId}\n${tabId}`;
    if (target.current !== frameTarget) { target.current = frameTarget; setHasFrame(false); }
    if (mode.current !== `${frameTarget}\n${interactive}`) { mode.current = `${frameTarget}\n${interactive}`; retries.current = 0; }
    fit.current = { original: null, sent: null, outstanding: [], known: false, timer: null };
    ready.current = { viewport: false, frame: false };
    if (suspended) return;
    setState(current => current === "reconnecting" ? current : "connecting");
    let stopped = false, opened = false, ended = false;
    // Ask for control once, and again only if another viewer held it before T3 ever granted it here.
    let asked = false, granted = false;
    let socket: WebSocket | null = null;
    let pendingUrl: string | null = null;
    let queuedBlob: Blob | null = null;
    // T3 sends frames and viewport reports in one ordered stream. `epoch` counts this socket's reports
    // of a new page size; a frame remembers the epoch and size it arrived at.
    type Arrival = { epoch: number; page: Size };
    let epoch = 0;
    let queuedAt: Arrival | null = null;
    let shownAt: Arrival | null = null;
    let settle: ReturnType<typeof setTimeout> | null = null;
    const cancelSettle = () => { if (settle) { clearTimeout(settle); settle = null; } };
    /** The arrival a decoded frame counts as at the current size, or null if it may be older or mismatched.
     * A frame must always match the current viewport's shape so a resized frame that beats its viewport
     * report never maps clicks through the old coordinates. One that arrived just before the report counts
     * immediately only if its shape distinguishes the new size from the previous one. */
    const fresh = (at: Arrival): Arrival | null => {
      if (!frameFits(viewport.current)) return null;
      if (at.epoch === epoch) return at;
      if (at.epoch === epoch - 1 && !frameFits(at.page)) return { epoch, page: viewport.current };
      return null;
    };
    // If an early same-aspect replacement beat its viewport report on a static page, T3's duplicate filter
    // may send no further frame: confirm the matching frame on screen once no replacement arrives.
    const scheduleSettle = () => {
      cancelSettle();
      if (stopped || ended || ready.current.frame || !ready.current.viewport) return;
      if (!shownAt || shownAt.epoch !== epoch - 1 || !frameFits(viewport.current)) return;
      const expectedEpoch = epoch;
      const expectedPage = viewport.current;
      settle = setTimeout(() => {
        settle = null;
        if (stopped || ended || epoch !== expectedEpoch || !ready.current.viewport || !frameFits(expectedPage)) return;
        shownAt = { epoch: expectedEpoch, page: expectedPage };
        ready.current.frame = true;
      }, FRAME_SETTLE_MS);
    };
    let unavailable: string | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const online = () => setAttempt(value => value + 1);
    const paint = (blob: Blob, at: Arrival) => {
      const el = img.current;
      if (stopped || !el) return;
      // Decode one frame at a time and keep only the newest waiting frame so fast streams
      // cannot starve img.onload on busy main threads or large HD frames.
      if (pendingUrl) { queuedBlob = blob; queuedAt = at; return; }
      const url = URL.createObjectURL(blob);
      pendingUrl = url;
      const drain = () => {
        const next = queuedBlob, nextAt = queuedAt;
        queuedBlob = null; queuedAt = null;
        if (next && nextAt && !stopped) paint(next, nextAt);
      };
      el.onload = () => {
        if (stopped || pendingUrl !== url) return;
        el.onload = null;
        el.onerror = null;
        if (shown.current) URL.revokeObjectURL(shown.current);
        shown.current = url; pendingUrl = null; retries.current = 0;
        const current = fresh(at);
        shownAt = current ?? at;
        ready.current.frame = current !== null;
        if (ready.current.frame) cancelSettle();
        else scheduleSettle();
        // A decode that finishes after the socket closed must not hide its failure.
        if (!ended) setState("live");
        setHasFrame(true);
        drain();
      };
      el.onerror = () => {
        if (stopped || pendingUrl !== url) return;
        el.onload = null;
        el.onerror = null;
        URL.revokeObjectURL(url);
        pendingUrl = null;
        if (queuedBlob) drain();
        else if (shown.current) el.src = shown.current;
      };
      el.src = url;
    };
    const connect = () => {
      if (stopped) return;
      const initialCap = measureFrameCap();
      frameCap.current = { supported: false, sent: initialCap };
      const current = new WebSocket(browserStreamUrl(threadId, tabId, interactive, initialCap));
      current.binaryType = "blob";
      socket = current;
      ws.current = current;
      current.onopen = () => { opened = true; };
      current.onmessage = (ev) => {
        if (stopped) return;
        if (typeof ev.data === "string") {
          try {
            const message: unknown = JSON.parse(ev.data);
            if (!message || typeof message !== "object" || !("type" in message)) return;
            if (message.type === "frameCapSupported") { frameCap.current.supported = true; updateFrameCap(); }
            if (message.type === "unavailable" && "message" in message && typeof message.message === "string") unavailable = message.message;
            if (message.type === "viewport" && "width" in message && "height" in message && typeof message.width === "number" && typeof message.height === "number" && Number.isFinite(message.width) && Number.isFinite(message.height) && message.width > 0 && message.height > 0) {
              const next = { width: message.width, height: message.height };
              const changed = next.width !== viewport.current.width || next.height !== viewport.current.height;
              viewport.current = next;
              ready.current.viewport = true;
              // A frame drawn at another size maps pointer input to the wrong place, even one of the same
              // shape, since a page lays out again at a new size: wait for one drawn at this size. T3 may
              // send that frame just before this message; its shape alone can tell it apart.
              if (changed) {
                epoch++;
                // Discard queued pointer moves/wheels mapped against the previous viewport size.
                cancelMove();
                cancelWheel();
                const current = shownAt && fresh(shownAt);
                if (current) shownAt = current;
                ready.current.frame = current !== null;
                if (ready.current.frame) cancelSettle();
                else scheduleSettle();
              }
              fit.current.known = true;
              // T3 answers resizes in the order sent.
              const outstanding = fit.current.outstanding;
              if (outstanding.length && sameLayout(next, outstanding[0].expect, zoomOf(zoomFactorRef.current))) outstanding.shift();
              setPage(current => current.width === next.width && current.height === next.height ? current : next);
              updateFrameCap();
              scheduleViewportSync();
            }
            if (message.type === "control" && "canOperate" in message && typeof message.canOperate === "boolean" && "controller" in message && (message.controller === "you" || message.controller === "agent" || message.controller === "another-viewer" || message.controller === "unclaimed")) {
              const next: ComputerControl = { canOperate: message.canOperate, controller: message.controller };
              ownership.current = next; setControl(next); controlCallback.current?.(next);
              if (next.controller !== "you" || !next.canOperate) { cancelWheel(); cancelMove(); cancelViewportSync(); press.current = null; keys.current.clear(); lastClick.current = null; }
              else scheduleViewportSync();
              // T3 may grant control in its first frame. That satisfies the request too. Control lost
              // after it was granted never comes back by itself; taking it again stays the person's choice.
              if (interactive && next.canOperate && !granted) {
                if (next.controller === "you") granted = true;
                else if (next.controller === "another-viewer") asked = false;
                else if (!asked) {
                  asked = true;
                  try { current.send(JSON.stringify({ type: "takeControl" })); } catch { /* The close handler reports it. */ }
                }
              }
            }
          } catch { /* Ignore unknown stream metadata. */ }
          return;
        }
        if (!(ev.data instanceof Blob) && !(ev.data instanceof ArrayBuffer)) return;
        // T3's PreviewFrameWindow expects an immediate ack for every binary message, including
        // 0-byte latency probes. Waiting for img.onload (or skipping probes/decode errors) stalls it.
        if (current.readyState === WebSocket.OPEN) {
          try { current.send(ACK_MESSAGE); } catch { /* Socket closed before ack went out. */ }
        }
        const size = ev.data instanceof Blob ? ev.data.size : ev.data.byteLength;
        if (size === 0) return;
        paint(ev.data instanceof Blob ? ev.data : new Blob([ev.data], { type: "image/jpeg" }), { epoch, page: viewport.current });
      };
      current.onclose = (ev) => {
        if (stopped) return;
        ended = true;
        cancelSettle();
        cancelWheel(); cancelMove(); cancelViewportSync();
        ownership.current = null; setControl(null); controlCallback.current?.(null);
        press.current = null; keys.current.clear(); lastClick.current = null;
        const denied = ev.code === 4403 || ev.code === 4401 || ev.code === 1008;
        if (ev.code === 4404) { savedOriginals.delete(frameTarget); setState("gone"); return; }
        // The feed stopped after it was working: keep watching through it, as T3's own viewer does.
        // Control never comes back by itself; taking it again stays the person's choice.
        if (!interactive && (opened || ev.code === 1012) && !denied && ev.code !== 4503 && ev.code !== 4500) {
          setState("reconnecting");
          if (typeof navigator !== "undefined" && navigator.onLine === false) { window.addEventListener("online", online, { once: true }); return; }
          retry = setTimeout(online, Math.min(500 * 2 ** retries.current++, RETRY_MAX_MS));
          return;
        }
        setFailure(denied ? t("computer.denied") : ev.code === 4503 ? t("computer.hostSetup") : ev.code === 4500 && unavailable ? unavailable : null);
        setState("error");
      };
    };
    // Watching never waits; control of a tab waits for this app's previous controller of it to let go.
    const prior = interactive ? handoffs.get(frameTarget) : undefined;
    if (prior) void prior.then(connect);
    else connect();
    return () => {
      cancelWheel(); cancelMove(); cancelViewportSync(); releasePress(true); releaseKeys(); lastClick.current = null;
      const current = socket;
      const releasing = !!current && interactive && ownership.current?.controller === "you" && current.readyState === WebSocket.OPEN;
      // Hand the Bot back the page size it had, not this screen's. Keep savedOriginals only if the
      // controlling socket dropped unexpectedly (ended) so a reconnect can still restore it.
      const restore = releasing ? restoreTarget(frameTarget) : null;
      if (releasing || !ended) savedOriginals.delete(frameTarget);
      fit.current = { original: null, sent: null, outstanding: [], known: false, timer: null };
      ready.current = { viewport: false, frame: false };
      stopped = true; ownership.current = null; socket = null;
      cancelSettle();
      if (retry) clearTimeout(retry);
      window.removeEventListener("online", online);
      if (current) {
        if (interactive) trackHandoff(frameTarget, handBack(current, releasing, restore));
        else current.close();
        if (ws.current === current) ws.current = null;
      }
      queuedBlob = null; queuedAt = null;
      if (pendingUrl) {
        const el = img.current;
        if (el) {
          el.onload = null;
          el.onerror = null;
          if (shown.current) el.src = shown.current;
        }
        URL.revokeObjectURL(pendingUrl);
        pendingUrl = null;
      }
    };
  }, [threadId, tabId, interactive, attempt, suspended]);
  // Control keeps its connection while the page is hidden; T3 just stops sending frames.
  const wasVisible = useRef(visible);
  useEffect(() => {
    if (wasVisible.current === visible) return;
    wasVisible.current = visible;
    if (interactive) stream({ type: visible ? "resume" : "pause" });
  }, [visible, interactive]);
  useEffect(() => {
    updateFrameCap();
    const el = box.current;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => { if (timer) clearTimeout(timer); timer = setTimeout(updateFrameCap, 120); scheduleViewportSync(); };
    scheduleViewportSync();
    let observer: ResizeObserver | null = null;
    if (el && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(schedule);
      observer.observe(el);
    }
    let dprQuery: MediaQueryList | null = null;
    const watchDpr = () => {
      dprQuery?.removeEventListener?.("change", onDprChange);
      if (typeof matchMedia !== "function") { dprQuery = null; return; }
      dprQuery = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      dprQuery?.addEventListener?.("change", onDprChange);
    };
    const onDprChange = () => {
      updateFrameCap();
      watchDpr();
    };
    watchDpr();
    return () => {
      observer?.disconnect();
      dprQuery?.removeEventListener?.("change", onDprChange);
      if (timer) clearTimeout(timer);
      cancelViewportSync();
    };
  }, [zoom]);

  // The image element fills the viewer; object-contain centers the actual JPEG inside it.
  // JPEG dimensions may differ from the page's CSS viewport, so use each independently. Only a frame
  // this socket decoded at the page's current size counts; until then pointer input goes nowhere.
  const point = (clientX: number, clientY: number, clamp = false): Point | null => {
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
    if (!ready.current.viewport || !ready.current.frame) return null;
    const el = img.current;
    if (!el || !el.naturalWidth || !el.naturalHeight) return null;
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(rect.width / el.naturalWidth, rect.height / el.naturalHeight);
    const width = el.naturalWidth * ratio, height = el.naturalHeight * ratio;
    if (width <= 0 || height <= 0) return null;
    const x = clientX - rect.left - (rect.width - width) / 2;
    const y = clientY - rect.top - (rect.height - height) / 2;
    const inside = x >= 0 && y >= 0 && x <= width && y <= height;
    if (!inside && !clamp) return null;
    const cx = Math.min(Math.max(x, 0), width);
    const cy = Math.min(Math.max(y, 0), height);
    return { x: Math.max(0, Math.min(viewport.current.width - 1, Math.round(cx / width * viewport.current.width))), y: Math.max(0, Math.min(viewport.current.height - 1, Math.round(cy / height * viewport.current.height))), scaleX: viewport.current.width / width, scaleY: viewport.current.height / height };
  };
  const mouse = (action: "down" | "up" | "move", at: Point, button: string, buttons: number, modifiers: number, clickCount = 1) => send({ type: "mouse", action, x: at.x, y: at.y, button, buttons, clickCount, modifiers });
  const pointerDown = (event: React.PointerEvent<HTMLImageElement>) => {
    if (!hasControl() || !event.isPrimary || press.current) return;
    const at = point(event.clientX, event.clientY);
    if (!at) return;
    event.preventDefault();
    flushInput();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const touch = event.pointerType === "touch";
    const button = BUTTONS[event.button] ?? "left";
    const clicks = { left: 1, middle: 1, right: 1 };
    if (!touch) clicks[button] = countClick(event, button);
    press.current = { id: event.pointerId, touch, startX: event.clientX, startY: event.clientY, lastX: event.clientX, lastY: event.clientY, panning: false, point: at, buttons: touch ? 0 : event.buttons & 7, clicks };
    if (!touch) {
      event.currentTarget.focus({ preventScroll: true });
      mouse("down", at, button, event.buttons & 7, MODIFIERS(event), clicks[button]);
    }
  };
  const pointerMove = (event: React.PointerEvent<HTMLImageElement>) => {
    if (!hasControl() || !event.isPrimary) return;
    const held = press.current;
    if (held && held.id !== event.pointerId) return;
    const at = point(event.clientX, event.clientY, Boolean(held?.touch));
    if (held && Math.hypot(event.clientX - held.startX, event.clientY - held.startY) >= MULTI_CLICK_SLOP_PX) {
      lastClick.current = null;
      if (!held.touch) held.panning = true;
    }
    if (held?.touch) {
      event.preventDefault();
      if (!held.panning && Math.hypot(event.clientX - held.startX, event.clientY - held.startY) < 6) return;
      held.panning = true;
      if (at) queueWheel(at, (held.lastX - event.clientX) * at.scaleX, (held.lastY - event.clientY) * at.scaleY, 0);
      held.lastX = event.clientX; held.lastY = event.clientY;
      return;
    }
    if (!at || event.pointerType === "touch") return;
    if (held) {
      const changed = held.buttons ^ (event.buttons & 7);
      for (const [bit, button] of [[1, "left"], [2, "right"], [4, "middle"]] as const) {
        if (!(changed & bit)) continue;
        flushInput();
        held.buttons ^= bit;
        if (held.buttons & bit) held.clicks[button] = countClick(event, button);
        mouse(held.buttons & bit ? "down" : "up", at, button, held.buttons, MODIFIERS(event), held.clicks[button]);
      }
      held.point = at;
    }
    queueMove({ type: "mouse", action: "move", x: at.x, y: at.y, button: "none", buttons: held?.buttons ?? 0, clickCount: 0, modifiers: MODIFIERS(event) });
  };
  const pointerEnd = (event: React.PointerEvent<HTMLImageElement>) => {
    const held = press.current;
    if (!held || held.id !== event.pointerId) return;
    const at = point(event.clientX, event.clientY);
    if (!held.touch) { if (at) held.point = at; releasePress(event.type !== "pointerup" || !at || held.panning); }
    else {
      flushInput();
      press.current = null;
      if (event.type !== "pointerup" || held.panning || !at) { lastClick.current = null; return; }
      const clickCount = countClick(event, "left");
      mouse("move", at, "none", 0, 0, 0); mouse("down", at, "left", 1, 0, clickCount); mouse("up", at, "left", 0, 0, clickCount);
    }
  };
  const key = (action: "down" | "up") => (event: React.KeyboardEvent) => {
    if (!hasControl()) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "v") return;
    event.preventDefault();
    flushInput();
    const keyId = event.code || event.key;
    const held = { key: event.key, code: event.code, keyCode: event.keyCode };
    if (action === "down") keys.current.set(keyId, held); else keys.current.delete(keyId);
    const shortcut = event.ctrlKey || event.metaKey;
    const text = shortcut ? undefined : [...event.key].length === 1 ? event.key : event.key === "Enter" ? "\r" : undefined;
    send({ type: "key", action, ...held, ...(action === "down" && text !== undefined ? { text } : {}), modifiers: MODIFIERS(event) });
  };
  useEffect(() => {
    const el = img.current;
    if (!el) return;
    const wheel = (event: WheelEvent) => {
      if (!hasControl()) return;
      const at = point(event.clientX, event.clientY);
      if (!at) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.current.height : 1;
      queueWheel(at, event.deltaX * unit, event.deltaY * unit, MODIFIERS(event));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);

  const actual = zoom === "actual";
  const count = { count: text.length.toLocaleString(), limit: TEXT_LIMIT.toLocaleString() };
  const navButton = "computer-nav-button";
  return (
    <div className={clsx("computer-screen relative flex flex-col overflow-hidden", className)}>
      {canInput && <form className="computer-nav flex shrink-0 items-center gap-1 px-2 pb-2" onSubmit={event => {
        event.preventDefault();
        try {
          const next = new URL(address.includes(":") ? address.trim() : `https://${address.trim()}`);
          if (!["http:", "https:"].includes(next.protocol) || next.href.length > 2048 || next.username || next.password) throw new Error("Invalid address");
          setAddressError(send({ type: "navigate", url: next.href }) ? null : t("computer.addressNeedsControl"));
        } catch { setAddressError(t("computer.addressInvalid")); }
      }}>
        <button type="button" aria-label={t("computer.back")} title={t("computer.back")} className={navButton} onClick={() => send({ type: "history", delta: -1 })}><ArrowLeft size={17} /></button>
        <button type="button" aria-label={t("computer.forward")} title={t("computer.forward")} className={navButton} onClick={() => send({ type: "history", delta: 1 })}><ArrowRight size={17} /></button>
        <button type="button" aria-label={t("computer.reload")} title={t("computer.reload")} className={navButton} onClick={() => send({ type: "reload" })}><RotateCw size={16} /></button>
        <input aria-label={t("computer.address")} aria-invalid={addressError ? true : undefined} type="text" inputMode="url" autoComplete="off" value={address} onChange={event => setAddress(event.target.value)} placeholder={t("computer.addressPlaceholder")} spellCheck={false} name="address" className="computer-field min-w-0 flex-1 px-3 text-base" />
        <button type="submit" className="computer-key">{t("computer.go")}</button>
      </form>}
      {addressError && <p role="alert" className="computer-message">{addressError}</p>}
      <div className="computer-viewport relative flex min-h-0 flex-1 flex-col">
        <div ref={box} className={clsx("relative min-h-0 flex-1", actual && "overflow-auto overscroll-contain")}>
          <img ref={img} alt={t("computer.screenAlt")} draggable={false} tabIndex={canInput ? 0 : -1}
            onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerEnd} onPointerCancel={pointerEnd} onLostPointerCapture={() => releasePress(true)}
            onBlur={() => { cancelMove(); releasePress(true); releaseKeys(); lastClick.current = null; }}
            onContextMenu={event => canInput && event.preventDefault()} onKeyDown={key("down")} onKeyUp={key("up")}
            onPaste={event => { if (!canInput) return; event.preventDefault(); const value = event.clipboardData.getData("text"); if (value && !queueText(value)) setText(draft => draft + value); }}
            style={{ touchAction: canInput ? "none" : "auto", ...(actual ? { width: page.width, height: page.height, maxWidth: "none" } : {}) }}
            className={clsx("block select-none motion-safe:transition-opacity", actual ? "mx-auto object-contain" : "h-full w-full object-contain", canInput && "cursor-default", !hasFrame ? "opacity-0" : state !== "live" && "opacity-40")} />
        </div>
        {state === "connecting" && !hasFrame && <ComputerNotice icon={<Spinner size={22} />} title={t("common.connecting")} />}
        {state === "reconnecting" && <div role="status" className="computer-reconnecting"><Spinner size={16} />{t("computer.reconnecting")}</div>}
        {state === "gone" && <ComputerNotice icon={<MonitorOff size={26} />} title={t("computer.pageClosed")}>{closedAction}</ComputerNotice>}
        {state === "error" && <ComputerNotice error icon={<WifiOff size={26} />} title={t("computer.connectFailed")} detail={failure ?? undefined}>
          {!thumbnail && <button type="button" className="computer-primary" onClick={() => setAttempt(value => value + 1)}>{t("computer.reconnect")}</button>}
        </ComputerNotice>}
      </div>
      {interactive && ((keyboardPanel && canInput) || text.length > 0 || textError) && <div className="computer-keyboard shrink-0 space-y-1 p-2 text-[13px]">
        <form className="flex items-start gap-2" onSubmit={event => { event.preventDefault(); if (queueText(text)) setText(""); }}>
          <textarea aria-label={t("computer.typeLabel")} aria-describedby={textHintId} aria-invalid={text.length > TEXT_LIMIT || undefined} placeholder={t("computer.typePlaceholder")} value={text} onChange={event => { setText(event.target.value); setTextError(null); }} rows={1} name="text" autoComplete="off" className="computer-field min-w-0 flex-1 px-3 py-2 text-base" />
          <button type="submit" disabled={!canInput || !text || text.length > TEXT_LIMIT} className="computer-primary">{t("computer.send")}</button>
        </form>
        <p id={textHintId} role={text.length > TEXT_LIMIT || textError ? "alert" : undefined} className="computer-secondary">{text.length > TEXT_LIMIT ? t("computer.textTooLong", count) : textError ?? (!canInput ? t("computer.textNeedsControl") : t("computer.textCount", count))}</p>
        <div className="flex flex-wrap gap-1">{CONTROL_KEYS.map(command => <button key={command.key} type="button" disabled={!canInput} className="computer-key" onClick={() => { flushInput(); send({ type: "key", action: "down", ...command, ...(command.key === "Enter" ? { text: "\r" } : {}), modifiers: 0 }); send({ type: "key", action: "up", ...command, modifiers: 0 }); }}>{command.key}</button>)}</div>
      </div>}
    </div>
  );
}

/** Settings → Computer → Remote desktop, when one replaces T3's browser. */
export const useDesktop = () => useApp((s) => s.settings?.desktop ?? null);

/** Details owns a read-only feed until the viewer takes over. A closed viewer stays quiet
 * until the user asks to see the computer again or returns to the Computer tab. */
export function ComputerThumbnail({ bot }: { bot: Bot }) {
  const t = useT();
  const desktop = useDesktop();
  const dialog = useApp(s => typeof s.dialog === "object" && s.dialog?.kind === "computer");
  const docked = useComputerDock(s => s.slug === bot.slug);
  const collapsed = useComputerDock(s => s.slug === bot.slug && s.collapsed);
  const [paused, setPaused] = useState(false);
  const covered = dialog || docked;
  if (covered && !paused) setPaused(true);
  const preview = !desktop && !covered && !paused;
  const threadId = preview ? botMainThreadKey(bot) : null;
  const { state } = useBrowser(threadId);
  const tab = state.kind === "loading" ? null : state.index?.tabs.findLast(entry => entry.runtime === "server");
  const name = { name: bot.name };
  const open = () => {
    // Both overlays share one phone history entry. Replace Details so Back returns to chat.
    const narrow = typeof matchMedia === "function" && matchMedia(MOBILE_LAYOUT_QUERY).matches;
    useApp.setState({ dialog: { kind: "computer", slug: bot.slug }, ...(narrow && { detailsOpen: false }) });
  };
  const label = desktop ? t("computer.openDesktop", name) : collapsed ? t("computer.show", name) : t("computer.openBrowserOf", name);
  const placeholder = desktop ? t("computer.remoteDesktop") : collapsed ? label : !preview ? t("computer.browser")
    : state.kind === "loading" ? t("computer.checking") : state.kind === "error" ? t("computer.unavailable") : t("computer.noTabs");
  return <div className="computer-thumbnail">
    <button type="button" onClick={open} aria-label={label} className="block w-full overflow-hidden rounded-2xl border border-line bg-card text-left">
      {tab && threadId ? <ComputerScreen threadId={threadId} tabId={tab.tabId} interactive={false} thumbnail className="pointer-events-none aspect-[16/10] w-full" /> : (
        <div className="grid aspect-[16/10] place-items-center p-4 text-center text-[13px] computer-secondary">
          <div><Monitor size={22} className="mx-auto mb-2" />{placeholder}</div>
        </div>
      )}
    </button>
    {!desktop && <div className="mt-1 flex items-center px-1 text-[12px] computer-secondary">
      <span className="min-w-0 flex-1 truncate">{tab ? tab.title || tab.url : t("computer.panelLabel", name)}</span>
      <button type="button" onClick={open} className="ml-2 shrink-0 text-fg hover:underline">{t(collapsed ? "common.show" : "common.open")}</button>
    </div>}
  </div>;
}
