import { Component, lazy, Suspense, useLayoutEffect, useRef, type ComponentType, type ReactNode, type RefObject } from "react";
import { installChunkRetry } from "../lib/chunkRetry";
import { disarmDoubleEsc } from "../lib/doubleEsc";

installChunkRetry();

type Extra = {
  /** Shown while the chunk loads. */
  loading?: ReactNode;
  /** Shown when the chunk can't load (offline, not yet cached). */
  failed?: ReactNode;
  /** Called once when the chunk can't load, to close or explain the view. */
  onFail?: () => void;
};

class Contained extends Component<{ failed: ReactNode; onFail?: () => void; children: ReactNode }, { error: boolean }> {
  state = { error: false };
  static getDerivedStateFromError() { return { error: true }; }
  componentDidCatch() { this.props.onFail?.(); }
  render() { return this.state.error ? this.props.failed : this.props.children; }
}

/**
 * A view loaded on first use. Its chunk is optional in the service worker, so offline it may be
 * missing: a failed load stays inside this view instead of taking down the surface around it,
 * and the next mount tries again (React.lazy alone would keep the failure for good).
 */
export function optionalView<P extends object>(load: () => Promise<ComponentType<P>>) {
  const fresh = () => lazy(() => load().then((view) => ({ default: view }), (error: unknown) => { current = fresh(); throw error; }));
  let current = fresh();
  return function OptionalView({ loading = null, failed = null, onFail, ...props }: P & Extra) {
    const View = current;
    return <Contained failed={failed} onFail={onFail}><Suspense fallback={loading}><View {...(props as P)} /></Suspense></Contained>;
  };
}

const BLOCKING_OVERLAY_SELECTOR =
  '[data-bot-modal], [aria-modal="true"], [data-popover]:not(.bot-exchange), [role="menu"], [role="listbox"], [role="alertdialog"], [role="dialog"]:not(.side-chat-sheet), dialog[open]';

/**
 * Overlays that own Escape above a pending or late-mounting lazy view (modals, popovers, menus,
 * listboxes, and dialog overlays — excluding the non-modal `.side-chat-sheet` panel, which can
 * sit behind a pending popover or dialog, and excluding `ignore` itself once mounted).
 */
export const hasBlockingOverlay = (ignore?: Element | null) => {
  if (!ignore) return Boolean(document.querySelector(BLOCKING_OVERLAY_SELECTOR));
  return Array.from(document.querySelectorAll(BLOCKING_OVERLAY_SELECTOR)).some(
    (el) => el !== ignore && !ignore.contains(el),
  );
};

type PendingEntry = {
  cancel: () => void;
  focusBack: () => void;
};

const pendingStack: PendingEntry[] = [];

/** True while any lazy view has an active `PendingCancel` / `usePendingCancel` handler waiting on its chunk. */
export const hasPendingCancel = () => pendingStack.length > 0;

function onPendingEscape(event: KeyboardEvent) {
  const top = pendingStack.at(-1);
  if (!top || event.key !== "Escape" || event.isComposing || event.keyCode === 229 || event.defaultPrevented || hasBlockingOverlay()) return;
  event.preventDefault();
  event.stopPropagation();
  disarmDoubleEsc();
  top.cancel();
  top.focusBack();
}

/**
 * Used as an `optionalView` `loading` fallback so Escape (LIFO across pending views), outside
 * pointer presses, and moving focus away (`focusin`) cancel an in-flight lazy chunk before its
 * dialog, popover, or sheet can mount and steal focus. Because Suspense unmounts this fallback
 * synchronously during the same commit that mounts the loaded view, its `useLayoutEffect` cleanup
 * detaches before the loaded view's `useEffect` autofocus runs.
 */
export function PendingCancel({ onCancel, outside = false, ignore, onInteract }: { onCancel: () => void; outside?: boolean; ignore?: RefObject<HTMLElement | null>; onInteract?: (target: EventTarget | null) => void }) {
  const cancel = useRef(onCancel);
  cancel.current = onCancel;
  const interact = useRef(onInteract);
  interact.current = onInteract;
  const watchInteract = Boolean(onInteract);
  useLayoutEffect(() => {
    const entry: PendingEntry = {
      cancel: () => cancel.current(),
      focusBack: () => ignore?.current?.focus({ preventScroll: true }),
    };
    const wasEmpty = pendingStack.length === 0;
    pendingStack.push(entry);
    if (wasEmpty) document.addEventListener("keydown", onPendingEscape);
    const onPointerDown = (event: PointerEvent) => {
      if (!outside) return;
      const target = event.target;
      if (target instanceof Node && ignore?.current?.contains(target)) return;
      cancel.current();
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (target instanceof Node && ignore?.current?.contains(target)) return;
      if (outside) cancel.current();
      else interact.current?.(target);
    };
    const onInput = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && ignore?.current?.contains(target)) return;
      interact.current?.(target);
    };
    if (outside) window.addEventListener("pointerdown", onPointerDown);
    if (outside || watchInteract) document.addEventListener("focusin", onFocusIn);
    if (watchInteract) document.addEventListener("input", onInput);
    return () => {
      const idx = pendingStack.lastIndexOf(entry);
      if (idx >= 0) pendingStack.splice(idx, 1);
      if (pendingStack.length === 0) document.removeEventListener("keydown", onPendingEscape);
      if (outside) window.removeEventListener("pointerdown", onPointerDown);
      if (outside || watchInteract) document.removeEventListener("focusin", onFocusIn);
      if (watchInteract) document.removeEventListener("input", onInput);
    };
  }, [outside, ignore, watchInteract]);
  return null;
}
