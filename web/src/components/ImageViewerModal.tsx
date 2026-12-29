import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Copy, Download, ExternalLink, Minus, Plus, RotateCcw, X } from "lucide-react";
import { isPermanentAssetError, workspaceAssetUrl } from "../lib/workspaceAssets";
import { assetKey, localAssetUrl, promptly } from "../lib/assetCopies";
import { copyImage, CopyImageError } from "../lib/copyImage";
import { workspaceFileSnapshot } from "../lib/fileSnapshots";
import type { LibraryResource } from "../lib/workspaceLinks";
import { workspaceClient } from "../lib/workspaceTransport";
import type { ViewerImage } from "./ImageViewer";
import { ArtifactAction } from "./ArtifactAction";
import { useCanSign } from "./WorkspaceResource";
import "./ImageViewer.css";

type View = { scale: number; x: number; y: number };
const REST: View = { scale: 1, x: 0, y: 0 };
const MAX_SCALE = 6;
const DOUBLE_TAP_SCALE = 2.5;

async function signedUrl(resource: LibraryResource, scopeThreadId: string | null) {
  if (resource._tag !== "attachment") workspaceClient(resource.threadId);
  const url = await workspaceAssetUrl(resource, scopeThreadId);
  if (!url.startsWith("/t3/")) throw new Error("Invalid asset response");
  return url;
}

class SnapshotUnavailableError extends Error {
  constructor() { super("The saved snapshot is no longer available."); this.name = "SnapshotUnavailableError"; }
}

/**
 * Draw from a message-scoped snapshot when provided; Library, linked machines and older gateways sign live.
 * `maySign` is asked again after each await: the viewer may have closed, or its machine stopped signing, meanwhile.
 */
async function resourceUrl(image: ViewerImage, resource: LibraryResource, scopeThreadId: string | null, maySign: () => boolean): Promise<string> {
  if (image.snapshot && resource._tag === "workspace-file" && !resource.threadId.startsWith("environment:")) {
    const result = await workspaceFileSnapshot(image.snapshot.workspaceRoot, image.snapshot.threadId, image.snapshot.itemId, resource.path);
    if (result.kind === "ready") return result.snapshot.url;
    if (result.kind === "missing" || result.kind === "unavailable") throw new SnapshotUnavailableError();
  }
  if (!maySign()) throw new Error("This machine can't sign files now");
  const url = await signedUrl(resource, scopeThreadId);
  if (!maySign()) throw new Error("This machine can't sign files now");
  return url;
}

/**
 * Full-screen image viewer. Zoom by pinch, double-tap, wheel or trackpad; pan by dragging; swipe or arrow keys
 * between images; close with Esc, ✕, a backdrop tap or Back (it owns one history entry while open).
 */
export function ImageViewerModal({ images, initialIndex, onClose, scopeThreadId: galleryThreadId = null }: { images: ViewerImage[]; initialIndex: number; onClose: () => void; scopeThreadId?: string | null }) {
  const [index, setIndex] = useState(() => Math.min(Math.max(initialIndex, 0), images.length - 1));
  const image = images[index];
  const scopeThreadId = image.scopeThreadId ?? galleryThreadId;
  const canSign = useCanSign(image.resource?._tag === "attachment" ? scopeThreadId : image.resource?.threadId);
  const canSignRef = useRef(canSign);
  canSignRef.current = canSign;
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [state, setState] = useState<{ kind: "loading" } | { kind: "error" } | { kind: "unavailable" } | { kind: "missing" } | { kind: "ready"; url: string; load: string }>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState<View>(REST);
  const [gesturing, setGesturing] = useState(false);
  const [actionError, setActionError] = useState<"unavailable" | "failed" | null>(null);
  const [copyState, setCopyState] = useState<"idle" | "copying" | "copied" | "error">("idle");
  const [copyError, setCopyError] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  const indexRef = useRef(index);
  indexRef.current = index;
  const close = useRef(onClose);
  close.current = onClose;
  const copyToken = useRef(0);
  const copyAbort = useRef<AbortController | null>(null);
  const copyTimer = useRef<number | undefined>(undefined);
  /** Each Open original still waiting for its URL, with its blank tab (null when the browser blocked it). */
  const pendingOpens = useRef(new Set<{ tab: Window | null }>());
  const many = images.length > 1;

  // Back closes the viewer: it pushes one entry and closes when that entry is popped. Closing any other way pops it.
  // The token survives StrictMode's effect replay, so development does not push twice or close itself.
  const entry = useRef<{ token: string; timer?: number } | null>(null);
  useEffect(() => {
    if (entry.current?.timer !== undefined) { window.clearTimeout(entry.current.timer); entry.current.timer = undefined; }
    if (!entry.current || history.state?.imageViewer !== entry.current.token) {
      entry.current = { token: Math.random().toString(36).slice(2) };
      history.pushState({ ...(history.state ?? {}), imageViewer: entry.current.token }, "");
    }
    const current = entry.current;
    const onPop = () => { if (history.state?.imageViewer !== current.token) close.current(); };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      current.timer = window.setTimeout(() => { if (history.state?.imageViewer === current.token) history.back(); });
    };
  }, []);
  const requestClose = useCallback(() => {
    if (entry.current && history.state?.imageViewer === entry.current.token) history.back(); else close.current();
  }, []);

  const go = useCallback((step: number) => {
    if (!many) return;
    setIndex((value) => (value + step + images.length) % images.length);
  }, [many, images.length]);

  useEffect(() => {
    setView(REST); setActionError(null); setCopyState("idle"); setCopyError(null);
    // A copy still fetching the previous picture must not reach the clipboard after this switch.
    copyAbort.current?.abort(); copyAbort.current = null;
    copyToken.current++;
    if (copyTimer.current !== undefined) { window.clearTimeout(copyTimer.current); copyTimer.current = undefined; }
  }, [index]);
  useEffect(() => () => { copyAbort.current?.abort(); if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current); }, []);

  // A lookup can stall for good, so its blank tab closes as soon as nobody waits for it: the viewer
  // closed, another picture is on screen, or the machine stopped signing.
  const cancelOpens = useCallback(() => {
    const opens = [...pendingOpens.current];
    pendingOpens.current.clear();
    for (const { tab } of opens) tab?.close();
    return opens.length > 0;
  }, []);
  useEffect(() => () => { cancelOpens(); }, [cancelOpens, index, image.key]);
  useEffect(() => { if (!canSign && cancelOpens()) setActionError("failed"); }, [cancelOpens, canSign]);

  // Signed T3 URLs expire in minutes, so every open (and every retry) asks for a fresh one; a chat
  // message's image draws from the snapshot that message linked instead.
  const resourceKey = JSON.stringify(image.resource ?? null);
  const snapshotKey = image.snapshot ? `${image.snapshot.workspaceRoot}\0${image.snapshot.threadId}\0${image.snapshot.itemId}` : "";
  const loadKey = JSON.stringify([resourceKey, snapshotKey, image.src, attempt, scopeThreadId]);
  /** The load on screen, if it succeeded: its machine starting or ceasing to sign leaves it as it is, except that a copy this device kept gives way to a freshly signed picture once there is one. */
  const loaded = useRef<string | null>(null);
  useEffect(() => {
    const shown = loaded.current === loadKey && state.kind === "ready" ? state.url : null;
    if (shown && (!canSign || !shown.startsWith("blob:"))) return;
    if (!shown) loaded.current = null;
    if (!image.resource) { setState(image.src ? { kind: "ready", url: image.src, load: loadKey } : { kind: "error" }); return; }
    let live = true;
    if (!shown) setState({ kind: "loading" });
    const resource = image.resource;
    promptly(() => resourceUrl(image, resource, scopeThreadId, () => live && canSignRef.current))
      // Offline, or while its machine can't sign, the picture this device kept is drawn instead; opening or downloading the original still signs.
      .catch(async (error) => {
        if (error instanceof SnapshotUnavailableError) throw error;
        const key = assetKey(resource as unknown as Record<string, unknown>, scopeThreadId ?? undefined);
        const copy = key ? await localAssetUrl(key) : null;
        if (copy) return copy; throw error;
      })
      .then((url) => { if (live) { loaded.current = loadKey; setState({ kind: "ready", url, load: loadKey }); } })
      .catch((error) => { if (live && !shown) setState(error instanceof SnapshotUnavailableError ? { kind: "unavailable" } : resource._tag === "media-file" && isPermanentAssetError(error) ? { kind: "missing" } : { kind: "error" }); });
    return () => { live = false; };
  }, [loadKey, canSign]);

  // Focus, Escape and a Tab trap, only while this is the top dialog. Arrow keys are handled with zoom below.
  useEffect(() => {
    const previous = document.activeElement;
    panel.current?.querySelector<HTMLElement>("[data-viewer-close]")?.focus();
    const top = () => Array.from(document.querySelectorAll("[data-bot-modal]")).at(-1) === panel.current;
    const onKey = (event: KeyboardEvent) => {
      if (!top()) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopImmediatePropagation(); requestClose(); }
      else if (event.key === "Tab") {
        const list = Array.from(panel.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []);
        const first = list[0]; const last = list.at(-1);
        if (!first || !last) return;
        if (event.shiftKey && (document.activeElement === first || !panel.current?.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && (document.activeElement === last || !panel.current?.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("keydown", onKey); if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true }); };
  }, [requestClose]);

  /** Keep the zoomed image covering the stage instead of sliding away. */
  const clamp = useCallback((next: View): View => {
    const scale = Math.min(Math.max(next.scale, 1), MAX_SCALE);
    if (scale <= 1.001) return REST;
    const box = stage.current?.getBoundingClientRect();
    const width = picture.current?.offsetWidth ?? 0; const height = picture.current?.offsetHeight ?? 0;
    if (!box) return { scale, x: next.x, y: next.y };
    const maxX = Math.max(0, (width * scale - box.width) / 2); const maxY = Math.max(0, (height * scale - box.height) / 2);
    return { scale, x: Math.min(Math.max(next.x, -maxX), maxX), y: Math.min(Math.max(next.y, -maxY), maxY) };
  }, []);
  /** Zoom to `scale` keeping the image point under (clientX, clientY) in place. */
  const zoomAt = useCallback((from: View, scale: number, clientX: number, clientY: number): View => {
    const box = stage.current?.getBoundingClientRect();
    const px = box && Number.isFinite(clientX) ? clientX - box.left - box.width / 2 : 0; const py = box && Number.isFinite(clientY) ? clientY - box.top - box.height / 2 : 0;
    const ratio = Math.min(Math.max(scale, 1), MAX_SCALE) / from.scale;
    return clamp({ scale, x: px - (px - from.x) * ratio, y: py - (py - from.y) * ratio });
  }, [clamp]);

  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    // React's wheel listener is passive; zooming must stop the page from scrolling.
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const from = viewRef.current;
      setView(zoomAt(from, from.scale * Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.002)), event.clientX, event.clientY));
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  const zoomIn = useCallback(() => {
    const box = stage.current?.getBoundingClientRect();
    const from = viewRef.current;
    setView(zoomAt(from, from.scale * 1.5, box ? box.left + box.width / 2 : Number.NaN, box ? box.top + box.height / 2 : Number.NaN));
  }, [zoomAt]);
  const zoomOut = useCallback(() => {
    const box = stage.current?.getBoundingClientRect();
    const from = viewRef.current;
    setView(zoomAt(from, from.scale / 1.5, box ? box.left + box.width / 2 : Number.NaN, box ? box.top + box.height / 2 : Number.NaN));
  }, [zoomAt]);
  const resetZoom = useCallback(() => setView(REST), []);

  const ready = state.kind === "ready";
  // Zoom and pan from the keyboard. Arrow keys keep moving through the gallery at fit size; once zoomed
  // they pan the picture instead, so the image never changes under a keyboard user who is inspecting it.
  useEffect(() => {
    const top = () => Array.from(document.querySelectorAll("[data-bot-modal]")).at(-1) === panel.current;
    const onKey = (event: KeyboardEvent) => {
      if (!top() || event.altKey || event.ctrlKey || event.metaKey) return;
      const from = viewRef.current;
      // Nothing to zoom while the picture loads or failed; arrows still move through the gallery.
      if (!ready && ["+", "=", "-", "_", "0"].includes(event.key)) return;
      if (event.key === "+" || event.key === "=") { event.preventDefault(); zoomIn(); return; }
      if (event.key === "-" || event.key === "_") { event.preventDefault(); zoomOut(); return; }
      if (event.key === "0") { event.preventDefault(); resetZoom(); return; }
      if (!event.key.startsWith("Arrow")) return;
      if (from.scale > 1) {
        event.preventDefault();
        const step = 40;
        const x = from.x + (event.key === "ArrowLeft" ? step : event.key === "ArrowRight" ? -step : 0);
        const y = from.y + (event.key === "ArrowUp" ? step : event.key === "ArrowDown" ? -step : 0);
        setView(clamp({ scale: from.scale, x, y }));
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault(); go(event.key === "ArrowLeft" ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [clamp, go, ready, resetZoom, zoomIn, zoomOut]);

  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ kind: "drag"; x: number; y: number; from: View; moved: boolean; onImage: boolean } | { kind: "pinch"; distance: number; mid: { x: number; y: number }; from: View } | null>(null);
  const lastTap = useRef<{ at: number; x: number; y: number } | null>(null);
  const [swipe, setSwipe] = useState(0);
  const pinchStart = () => {
    const [a, b] = [...pointers.current.values()];
    gesture.current = { kind: "pinch", distance: Math.hypot(a.x - b.x, a.y - b.y) || 1, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, from: viewRef.current };
  };
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as Element).closest("button")) return;
    // Capture keeps a drag going outside the stage; it is optional, and throws for pointers the browser no longer tracks.
    try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch { /* keep the gesture without capture */ }
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    setGesturing(true);
    if (pointers.current.size === 2) pinchStart();
    else if (pointers.current.size === 1) gesture.current = { kind: "drag", x: event.clientX, y: event.clientY, from: viewRef.current, moved: false, onImage: event.target === picture.current };
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const current = gesture.current;
    if (current?.kind === "pinch" && pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()];
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const scale = current.from.scale * Math.hypot(a.x - b.x, a.y - b.y) / current.distance;
      const box = stage.current?.getBoundingClientRect();
      const cx = box ? box.left + box.width / 2 : 0; const cy = box ? box.top + box.height / 2 : 0;
      const ratio = Math.min(Math.max(scale, 1), MAX_SCALE) / current.from.scale;
      setView(clamp({ scale, x: mid.x - cx - (current.mid.x - cx - current.from.x) * ratio, y: mid.y - cy - (current.mid.y - cy - current.from.y) * ratio }));
    } else if (current?.kind === "drag") {
      const dx = event.clientX - current.x; const dy = event.clientY - current.y;
      if (Math.hypot(dx, dy) > 6) current.moved = true;
      if (current.from.scale > 1) setView(clamp({ scale: current.from.scale, x: current.from.x + dx, y: current.from.y + dy }));
      else if (many && Math.abs(dx) > Math.abs(dy)) setSwipe(dx);
    }
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointers.current.delete(event.pointerId)) return;
    const current = gesture.current;
    if (pointers.current.size === 1) { const [rest] = [...pointers.current.values()]; gesture.current = { kind: "drag", x: rest.x, y: rest.y, from: viewRef.current, moved: true, onImage: false }; return; }
    if (pointers.current.size > 1) { pinchStart(); return; }
    gesture.current = null; setGesturing(false); setSwipe(0);
    if (current?.kind !== "drag" || event.type === "pointercancel") return;
    const dx = event.clientX - current.x; const dy = event.clientY - current.y;
    if (current.moved) {
      if (current.from.scale <= 1 && many && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.2) go(dx < 0 ? 1 : -1);
      return;
    }
    if (!current.onImage) { requestClose(); return; }
    const now = event.timeStamp || Date.now();
    const previous = lastTap.current;
    if (previous && now - previous.at < 320 && Math.hypot(event.clientX - previous.x, event.clientY - previous.y) < 30) {
      lastTap.current = null;
      setView(viewRef.current.scale > 1 ? REST : zoomAt(viewRef.current, DOUBLE_TAP_SCALE, event.clientX, event.clientY));
    } else lastTap.current = { at: now, x: event.clientX, y: event.clientY };
  };

  /** Open or download with a URL signed now: the one on screen may have expired. */
  const act = async (mode: "open" | "download") => {
    setActionError(null);
    if (!image.resource) { if (image.src) window.open(image.src, "_blank", "noopener,noreferrer"); return; }
    // Open the tab inside the click so pop-up blockers allow it, then point it at the fresh URL.
    const opening = mode === "open" ? { tab: window.open("", "_blank") } : null;
    if (opening) pendingOpens.current.add(opening);
    const cancelled = () => opening !== null && !pendingOpens.current.has(opening);
    try {
      const url = await resourceUrl(image, mode === "download" ? image.download ?? image.resource : image.resource, scopeThreadId, () => mounted.current && canSignRef.current && !cancelled());
      if (opening) {
        if (cancelled()) return;
        const { tab } = opening;
        if (tab) { tab.opener = null; tab.location.href = url; } else window.open(url, "_blank", "noopener,noreferrer");
        return;
      }
      const link = document.createElement("a");
      link.href = url; link.download = image.name ?? image.alt ?? "image"; link.hidden = true;
      document.body.appendChild(link);
      try { link.click(); } finally { link.remove(); }
    } catch (error) {
      // Already closed, and said so if there was anyone to tell.
      if (cancelled()) return;
      opening?.tab?.close();
      // Another picture is on screen by now: this one's failure isn't its caption.
      if (indexRef.current === index) setActionError(error instanceof SnapshotUnavailableError ? "unavailable" : "failed");
    } finally {
      if (opening) pendingOpens.current.delete(opening);
    }
  };

  /** Copy the picture itself, and ignore a result that arrives after the viewer moved to another image. */
  const copyShown = async () => {
    if (state.kind !== "ready" || copyState === "copying") return;
    copyAbort.current?.abort();
    if (copyTimer.current !== undefined) { window.clearTimeout(copyTimer.current); copyTimer.current = undefined; }
    const controller = new AbortController();
    copyAbort.current = controller;
    const token = ++copyToken.current;
    setCopyState("copying"); setCopyError(null);
    try {
      await copyImage(state.url, { signal: controller.signal });
      if (token !== copyToken.current) return;
      setCopyState("copied");
      copyTimer.current = window.setTimeout(() => { if (token === copyToken.current) setCopyState("idle"); }, 2500);
    } catch (error) {
      if (token !== copyToken.current || controller.signal.aborted || (error as Error)?.name === "AbortError") return;
      setCopyState("error");
      setCopyError(error instanceof CopyImageError ? error.message : "Couldn't copy the image.");
    }
  };

  const { resource, snapshot } = image;
  const label = image.alt || image.name || "Image";
  return createPortal(
    <div ref={panel} data-bot-modal role="dialog" aria-modal="true" aria-label={`Image viewer: ${label}`} tabIndex={-1} className="image-viewer">
      <div className="image-viewer-bar">
        <span className="image-viewer-count" aria-live="polite">{many ? `${index + 1} / ${images.length}` : ""}</span>
        <div role="group" aria-label="Zoom" className="image-viewer-group">
          <button type="button" className="image-viewer-button" onClick={zoomOut} aria-label="Zoom out" title="Zoom out ( - )" disabled={!ready || view.scale <= 1}><Minus size={18} aria-hidden="true" /></button>
          <button type="button" className="image-viewer-button" onClick={zoomIn} aria-label="Zoom in" title="Zoom in ( + )" disabled={!ready || view.scale >= MAX_SCALE}><Plus size={18} aria-hidden="true" /></button>
          <button type="button" className="image-viewer-button" onClick={resetZoom} aria-label="Reset zoom" title="Reset zoom ( 0 )" disabled={view.scale <= 1 && view.x === 0 && view.y === 0}><RotateCcw size={17} aria-hidden="true" /></button>
        </div>
        <button type="button" className="image-viewer-button" onClick={() => void copyShown()} aria-label="Copy image" title="Copy image" disabled={state.kind !== "ready" || copyState === "copying"}><Copy size={18} aria-hidden="true" /></button>
        <button type="button" className="image-viewer-button" onClick={() => void act("open")} aria-label="Open original" title="Open original"><ExternalLink size={18} aria-hidden="true" /></button>
        {image.resource && <button type="button" className="image-viewer-button" onClick={() => void act("download")} aria-label="Download" title="Download"><Download size={18} aria-hidden="true" /></button>}
        {image.resource && <ArtifactAction className="image-viewer-button" size={18} onOpen={requestClose} artifact={{
          title: image.name || label, resource: image.resource, scopeThreadId, fileKind: "image",
          loadSnapshot: snapshot && resource?._tag === "workspace-file" && !resource.threadId.startsWith("environment:")
            ? () => workspaceFileSnapshot(snapshot.workspaceRoot, snapshot.threadId, snapshot.itemId, resource.path) : undefined,
        }} />}
        <button type="button" data-viewer-close className="image-viewer-button" onClick={requestClose} aria-label="Close" title="Close"><X size={20} aria-hidden="true" /></button>
      </div>
      {(copyState !== "idle" || copyError) && <p className="image-viewer-status" data-copy={copyState} role={copyState === "error" ? "alert" : "status"}>
        {copyState === "copying" ? "Copying image…" : copyState === "copied" ? "Image copied" : copyError ?? "Couldn't copy the image."}
      </p>}
      <div ref={stage} className="image-viewer-stage" data-zoomed={view.scale > 1 ? "" : undefined} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
        {state.kind === "loading" && <p role="status" className="image-viewer-note">Loading image…</p>}
        {state.kind === "error" && <div role="alert" className="image-viewer-note"><p>Couldn't open this image. It may be unavailable or access may have expired.</p><button type="button" className="image-viewer-retry" onClick={() => setAttempt((value) => value + 1)}>Retry</button></div>}
        {state.kind === "unavailable" && <div role="alert" className="image-viewer-note"><p>This file's saved snapshot is no longer available.</p></div>}
        {state.kind === "missing" && <div role="alert" className="image-viewer-note"><p>This image isn't available: its computer can't find or show it.</p></div>}
        {state.kind === "ready" && <img ref={picture} key={state.load} src={state.url} alt={image.alt} draggable={false} className="image-viewer-image" data-gesturing={gesturing ? "" : undefined}
          style={{ transform: `translate3d(${view.x + swipe}px, ${view.y}px, 0) scale(${view.scale})` }} onError={() => {
            // A signed picture that will not load (offline, expired) is drawn from this device's copy once.
            const key = image.resource && state.url.startsWith("/t3/") ? assetKey(image.resource as unknown as Record<string, unknown>, scopeThreadId ?? undefined) : null;
            const { url: failed, load } = state;
            const stillShowing = (current: { kind: string; url?: string }) => current.kind === "ready" && current.url === failed;
            if (!key) return setState((current) => stillShowing(current) ? { kind: "error" } : current);
            // Applied only if this image is still the one on screen: the user may have moved on meanwhile.
            void localAssetUrl(key).then((copy) => setState((current) => stillShowing(current) ? (copy ? { kind: "ready", url: copy, load } : { kind: "error" }) : current));
          }} />}
        {many && <>
          <button type="button" className="image-viewer-button image-viewer-nav" data-side="prev" onClick={() => go(-1)} aria-label="Previous image" title="Previous image"><ChevronLeft size={22} aria-hidden="true" /></button>
          <button type="button" className="image-viewer-button image-viewer-nav" data-side="next" onClick={() => go(1)} aria-label="Next image" title="Next image"><ChevronRight size={22} aria-hidden="true" /></button>
        </>}
      </div>
      {(image.alt || actionError) && <p className="image-viewer-caption">{actionError === "unavailable" ? "This file's saved snapshot is no longer available." : actionError ? "Couldn't get the original. Try again." : image.alt}</p>}
    </div>, document.body,
  );
}
