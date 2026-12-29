import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { hasBlockingOverlay } from "./optionalView";
import { disarmDoubleEsc } from "../lib/doubleEsc";
import { useApp } from "../store";
import "./AnchoredPopover.css";

const POPOVER_MARGIN = 8;
const POPOVER_GAP = 6;
const POPOVER_MAX_WIDTH = 320;
const POPOVER_MAX_HEIGHT = 420;
const MIN_USABLE_POPOVER_HEIGHT = 120;

/** Places a popover above or below its anchor and clamps `maxHeight` to the available visual viewport space. */
export function computePopoverPlacement(
  rect: Pick<DOMRect, "top" | "bottom" | "right"> | null | undefined,
  viewport: { width: number; height: number; offsetTop?: number; offsetLeft?: number },
  naturalHeight: number,
): { left: number; top: number; width: number; maxHeight: number } {
  const offsetTop = viewport.offsetTop ?? 0;
  const offsetLeft = viewport.offsetLeft ?? 0;
  const minTop = offsetTop + POPOVER_MARGIN;
  const maxBottom = offsetTop + viewport.height - POPOVER_MARGIN;
  const minLeft = offsetLeft + POPOVER_MARGIN;
  const width = Math.max(0, Math.min(POPOVER_MAX_WIDTH, viewport.width - POPOVER_MARGIN * 2));
  const viewportCap = Math.max(0, Math.min(POPOVER_MAX_HEIGHT, viewport.height - POPOVER_MARGIN * 2));
  if (!rect) return { left: minLeft, top: minTop, width, maxHeight: viewportCap };
  const left = Math.max(minLeft, Math.min(rect.right - width, offsetLeft + viewport.width - width - POPOVER_MARGIN));
  const spaceBelow = Math.max(0, maxBottom - (rect.bottom + POPOVER_GAP));
  const spaceAbove = Math.max(0, rect.top - POPOVER_GAP - minTop);
  // When neither side fits a usable popover (e.g. a very short mobile visual viewport with keyboard open),
  // overlap the anchor so a footer action stays reachable instead of clipping to ~40px.
  if (Math.max(spaceAbove, spaceBelow) < MIN_USABLE_POPOVER_HEIGHT) {
    return { left, top: minTop, width, maxHeight: viewportCap };
  }
  const desired = naturalHeight > 0 ? Math.min(naturalHeight, viewportCap) : viewportCap;
  // Prefer below when it fits; otherwise above when it fits; when neither fits fully, pick the roomier side.
  const openAbove = desired > spaceBelow && (desired <= spaceAbove || spaceAbove > spaceBelow);
  const maxHeight = Math.min(viewportCap, openAbove ? spaceAbove : spaceBelow);
  const renderedHeight = naturalHeight > 0 ? Math.min(naturalHeight, maxHeight) : maxHeight;
  const maxTop = Math.max(minTop, maxBottom - renderedHeight);
  const rawTop = openAbove ? rect.top - POPOVER_GAP - renderedHeight : rect.bottom + POPOVER_GAP;
  const top = Math.max(minTop, Math.min(rawTop, maxTop));
  return { left, top, width, maxHeight };
}

/**
 * A small non-modal popover anchored to the control that opened it, with a heading and arrow-key
 * navigation between its buttons. Escape or a click elsewhere closes it. The element marked
 * `data-popover-scroll` inside it is the part that scrolls when space is short.
 *
 * `lazy` is for a popover whose code loads on first use: by the time it mounts another overlay may
 * have opened, and then it closes itself instead of taking focus and Escape from it.
 */
export function AnchoredPopover({ anchor, id, label, className, contentKey, onClose, onReady, lazy = false, children }: { anchor: HTMLElement | null; id?: string; label: string; className?: string; contentKey?: unknown; onClose: () => void; onReady?: () => void; lazy?: boolean; children: ReactNode }) {
  const [blockedByOverlay] = useState(() => lazy && Boolean(useApp.getState().dialog || hasBlockingOverlay()));
  const covered = () => blockedByOverlay || (lazy && hasBlockingOverlay(box.current));
  const box = useRef<HTMLDivElement>(null);
  const headingId = useId();
  const [placement, setPlacement] = useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useLayoutEffect(() => {
    if (!covered()) onReady?.();
  }, [blockedByOverlay, onReady]);

  // Below the anchor, right-aligned with it; above it when there is no room below (e.g. over the composer).
  useLayoutEffect(() => {
    let raf = 0;
    const place = () => {
      const boxEl = box.current;
      const scrollEl = boxEl?.querySelector<HTMLElement>("[data-popover-scroll]");
      const naturalHeight = boxEl
        ? boxEl.offsetHeight + (scrollEl ? Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight) : 0)
        : 0;
      const vv = window.visualViewport;
      const viewport = {
        width: vv?.width ?? window.innerWidth,
        height: vv?.height ?? window.innerHeight,
        offsetTop: vv?.offsetTop ?? 0,
        offsetLeft: vv?.offsetLeft ?? 0,
      };
      setPlacement(computePopoverPlacement(anchor?.getBoundingClientRect(), viewport, naturalHeight));
    };
    const onViewportChange = () => {
      place();
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(place);
    };
    place();
    window.addEventListener("resize", onViewportChange);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", onViewportChange);
    vv?.addEventListener("scroll", onViewportChange);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", onViewportChange);
      vv?.removeEventListener("resize", onViewportChange);
      vv?.removeEventListener("scroll", onViewportChange);
    };
  }, [anchor, contentKey]);

  // Only once it is placed: until then it is hidden, and a hidden button takes no focus.
  const placed = placement !== null;
  useEffect(() => {
    if (placed && !covered()) box.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
  }, [placed, blockedByOverlay]);

  useEffect(() => {
    if (covered()) {
      close.current();
      return;
    }
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && (box.current?.contains(target) || anchor?.contains(target))) return;
      close.current();
    };
    // Escape closes this popover only, not a sheet listening on the window,
    // and yields to focused element handlers (like menus) and active overlays above it.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || event.defaultPrevented || hasBlockingOverlay(box.current)) return;
      event.preventDefault();
      event.stopPropagation();
      disarmDoubleEsc();
      close.current();
      anchor?.focus({ preventScroll: true });
    };
    window.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [anchor, blockedByOverlay]);

  const navigate = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
    const index = buttons.findIndex((button) => button === document.activeElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };

  if (blockedByOverlay) return null;

  return createPortal(
    <div ref={box} id={id} role="dialog" aria-labelledby={headingId} className={clsx("anchored-popover pop-in", className)} style={placement ?? { visibility: "hidden" }} onKeyDown={navigate}>
      <h2 id={headingId} className="anchored-popover-title">{label}</h2>
      {children}
    </div>,
    document.body,
  );
}
