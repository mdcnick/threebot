// A "?" (or "What's this?") button that opens a plain-English explanation with an optional link to the
// matching docs section. The popover portals to document.body with fixed positioning and clamped width &
// height so dialog transforms or clipped scroll containers can never cut it off. Focusing the popover on
// open (tabIndex={-1}) and restoring focus on Escape keeps keyboard navigation predictable with or without
// a link inside.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { CircleHelp, ExternalLink } from "lucide-react";
import { HELP, type HelpTopicId } from "../lib/helpTopics";

const GAP = 6;
const MARGIN = 8;
const MAX_WIDTH = 320;
const MIN_COMFORTABLE_HEIGHT = 120;

type Box = { left: number; top: number; right: number; bottom: number; width: number; height: number };

/**
 * Where the popover goes: below the button when it fits, else above, centred on the button, with both
 * width and maxHeight clamped inside `MARGIN` px of every viewport edge.
 */
export function placePopover(anchor: Box, size: { width: number; height: number }, viewport: { width: number; height: number }) {
  const maxViewportWidth = Math.max(0, viewport.width - MARGIN * 2);
  const maxViewportHeight = Math.max(0, viewport.height - MARGIN * 2);
  const width = Math.min(size.width, maxViewportWidth);
  const left = Math.max(MARGIN, Math.min(anchor.left + anchor.width / 2 - width / 2, viewport.width - width - MARGIN));

  const availBelow = Math.max(0, viewport.height - MARGIN - (anchor.bottom + GAP));
  const availAbove = Math.max(0, anchor.top - GAP - MARGIN);
  const placement: "below" | "above" =
    size.height <= availBelow ? "below"
    : size.height <= availAbove ? "above"
    : availBelow >= availAbove ? "below" : "above";

  const avail = placement === "below" ? availBelow : availAbove;
  const maxHeight = avail >= Math.min(size.height, MIN_COMFORTABLE_HEIGHT) ? Math.min(maxViewportHeight, avail) : maxViewportHeight;
  const effectiveHeight = Math.min(size.height, maxHeight);
  const desiredTop = placement === "below" ? anchor.bottom + GAP : anchor.top - GAP - effectiveHeight;
  const top = Math.max(MARGIN, Math.min(desiredTop, viewport.height - MARGIN - effectiveHeight));
  return { left, top, width, maxHeight, placement };
}

export function HelpTip({ topic, title, children, href, variant = "icon", label, className }: {
  /** A shared entry from HELP; `title`, `children` and `href` override its parts. */
  topic?: HelpTopicId;
  title?: string;
  children?: ReactNode;
  href?: string;
  /** `icon` is a "?" button; `link` reads "What's this?" (or `label`). */
  variant?: "icon" | "link";
  label?: string;
  className?: string;
}) {
  const entry = topic ? HELP[topic] : undefined;
  const heading = title ?? entry?.title ?? "What's this?";
  const body = children ?? entry?.body;
  const link = href ?? (entry && "href" in entry ? entry.href : undefined);
  const [open, setOpen] = useState(false);
  const [style, setStyle] = useState<CSSProperties>({ left: MARGIN, top: MARGIN, visibility: "hidden" });
  const wrap = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const refocusRaf = useRef<number | null>(null);
  const openFocusRaf = useRef<number | null>(null);
  const restoreClickCleanup = useRef<(() => void) | null>(null);
  const id = useId();
  const popoverId = `help-${id}`;
  const titleId = `help-title-${id}`;

  const clearPendingFocus = useCallback(() => {
    if (refocusRaf.current !== null) { cancelAnimationFrame(refocusRaf.current); refocusRaf.current = null; }
    if (openFocusRaf.current !== null) { cancelAnimationFrame(openFocusRaf.current); openFocusRaf.current = null; }
    restoreClickCleanup.current?.();
    restoreClickCleanup.current = null;
  }, []);

  useEffect(() => clearPendingFocus, [clearPendingFocus]);

  const isInside = useCallback((target: EventTarget | null) => {
    return target instanceof Node && (Boolean(wrap.current?.contains(target)) || Boolean(popover.current?.contains(target)));
  }, []);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus({ preventScroll: true });
  }, []);

  const place = useCallback(() => {
    const anchor = button.current?.getBoundingClientRect();
    const box = popover.current;
    if (!anchor || !box) return;
    const width = Math.min(MAX_WIDTH, Math.max(0, window.innerWidth - MARGIN * 2));
    // Apply final width and clear any previous height cap before measuring natural wrapped height.
    box.style.width = `${width}px`;
    box.style.maxHeight = "";
    const height = box.offsetHeight;
    const { left, top, maxHeight } = placePopover(anchor, { width, height }, { width: window.innerWidth, height: window.innerHeight });
    // Unhide synchronously in the DOM too so initial focus() works on first paint (browsers ignore focus on visibility:hidden).
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
    box.style.maxHeight = `${maxHeight}px`;
    box.style.visibility = "visible";
    setStyle({ left, top, width, maxHeight, visibility: "visible" });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    clearPendingFocus();
    place();
    popover.current?.focus({ preventScroll: true });
    openFocusRaf.current = requestAnimationFrame(() => {
      openFocusRaf.current = null;
      if (popover.current?.isConnected && !popover.current.contains(document.activeElement)) {
        popover.current.focus({ preventScroll: true });
      }
    });
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      if (openFocusRaf.current !== null) { cancelAnimationFrame(openFocusRaf.current); openFocusRaf.current = null; }
    };
  }, [open, place, clearPendingFocus]);

  useEffect(() => {
    if (!open) return;
    // Capture phase, so Escape closes only this popover and Tab stays coherent even inside a Modal's focus trap.
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        close(true);
        return;
      }
      if (event.key !== "Tab") return;
      const box = popover.current;
      if (!box || !box.contains(document.activeElement)) return;
      const focusables = Array.from(box.querySelectorAll<HTMLElement>('a[href], button:not(:disabled), [tabindex]:not([tabindex="-1"])'));
      if (!event.shiftKey) {
        if (document.activeElement === box && focusables.length > 0) {
          event.preventDefault();
          event.stopImmediatePropagation();
          focusables[0].focus();
        } else {
          // Move focus back to the trigger without preventing default so Tab advances cleanly to the next control.
          button.current?.focus({ preventScroll: true });
          setOpen(false);
        }
      } else {
        const index = focusables.indexOf(document.activeElement as HTMLElement);
        event.preventDefault();
        event.stopImmediatePropagation();
        if (index > 0) focusables[index - 1].focus();
        else if (index === 0) box.focus({ preventScroll: true });
        else close(true);
      }
    };
    const onPointer = (event: PointerEvent | MouseEvent) => {
      if (isInside(event.target)) return;
      const focusWasInside = Boolean(popover.current?.contains(document.activeElement));
      const clickedFocusable = event.target instanceof Element && Boolean(event.target.closest('a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'));
      if (focusWasInside && !clickedFocusable) {
        close(true);
        // Chromium mouse clicks and touch compatibility mousedown events can blur activeElement back to document.body
        // after pointerdown; restore focus on the trailing click (or next frame if no click follows).
        const restoreIfBlurred = () => {
          if ((document.activeElement === document.body || document.activeElement === null) && button.current?.isConnected) {
            button.current.focus({ preventScroll: true });
          }
        };
        clearPendingFocus();
        const cleanupTrailing = () => {
          restoreClickCleanup.current?.();
          restoreClickCleanup.current = null;
        };
        const onTrailingClick = () => {
          cleanupTrailing();
          restoreIfBlurred();
        };
        const cancelTimer = setTimeout(cleanupTrailing, 500);
        const timerHandle: unknown = cancelTimer;
        if (timerHandle && typeof timerHandle === "object" && "unref" in timerHandle && typeof (timerHandle as { unref?: unknown }).unref === "function") {
          (timerHandle as { unref: () => void }).unref();
        }
        document.addEventListener("click", onTrailingClick, true);
        document.addEventListener("pointercancel", cleanupTrailing, true);
        document.addEventListener("touchmove", cleanupTrailing, true);
        document.addEventListener("pointerdown", cleanupTrailing, true);
        restoreClickCleanup.current = () => {
          clearTimeout(cancelTimer);
          document.removeEventListener("click", onTrailingClick, true);
          document.removeEventListener("pointercancel", cleanupTrailing, true);
          document.removeEventListener("touchmove", cleanupTrailing, true);
          document.removeEventListener("pointerdown", cleanupTrailing, true);
        };
        refocusRaf.current = requestAnimationFrame(() => {
          refocusRaf.current = null;
          restoreIfBlurred();
        });
      } else {
        close(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointer, true);
    document.addEventListener("mousedown", onPointer, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer, true);
      document.removeEventListener("mousedown", onPointer, true);
    };
  }, [open, close, isInside, clearPendingFocus]);

  const handleBlur = (event: React.FocusEvent) => {
    const next = event.relatedTarget;
    if (open && next instanceof Node && !isInside(next)) close(false);
  };

  return <span ref={wrap} className={clsx("help-tip inline-flex align-middle", className)} data-help-topic={topic} onBlur={handleBlur}>
    <button ref={button} type="button" aria-expanded={open} aria-controls={popoverId} aria-haspopup="dialog"
      aria-label={variant === "icon" ? `What's this? ${heading}` : undefined}
      title={variant === "icon" ? `What's this? ${heading}` : undefined}
      onClick={(event) => { event.stopPropagation(); event.preventDefault(); if (open) close(true); else setOpen(true); }}
      className={clsx(variant === "icon"
        ? "help-tip-button relative ms-1 inline-grid size-7 min-h-7 min-w-7 shrink-0 place-items-center rounded-full text-faint transition-colors hover:bg-hover hover:text-fg focus-visible:text-fg before:absolute before:-inset-2 before:content-[''] sm:before:inset-0 [@media(pointer:coarse)]:before:-inset-2"
        : "help-tip-link inline-flex min-h-7 items-center gap-1 text-[12.5px] text-accent underline-offset-2 hover:underline",
      open && "text-fg")}>
      {variant === "icon" ? <CircleHelp size={15} aria-hidden="true" /> : <><CircleHelp size={13} aria-hidden="true" />{label ?? "What's this?"}</>}
    </button>
    {open && createPortal(
      <div ref={popover} id={popoverId} role="dialog" aria-modal="false" aria-labelledby={titleId} tabIndex={-1} style={style}
        onClick={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onBlur={handleBlur}
        className="help-tip-popover fixed z-[70] overflow-y-auto whitespace-normal rounded-xl border border-line bg-elevated p-3.5 text-left text-[12.5px] font-normal leading-5 text-fg shadow-[var(--shadow-pop)] outline-none">
        <div id={titleId} className="mb-1 text-[13px] font-semibold">{heading}</div>
        {body && <div className="whitespace-normal break-words text-muted">{body}</div>}
        {link && <a href={link} target="_blank" rel="noreferrer" className="mt-2 inline-flex items-center gap-1 text-accent underline-offset-2 hover:underline">
          Read the guide<ExternalLink size={12} aria-hidden="true" />
        </a>}
      </div>,
      document.body,
    )}
  </span>;
}

/** A Row or Group title followed by its "?" HelpTip. */
export function TitleWithHelp({ children, topic, ...rest }: { children: ReactNode; topic: HelpTopicId; title?: string; href?: string }) {
  return <span className="inline-flex flex-wrap items-center">{children}<HelpTip topic={topic} {...rest} /></span>;
}
