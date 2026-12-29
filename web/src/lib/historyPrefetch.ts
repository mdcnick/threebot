// Scroll history prefetch: load the next older page of a long thread before the reader reaches the top,
// so scrolling back never stops at a spinner. One page at a time; nothing when there's no more history.
import { useEffect, useRef, type RefObject } from "react";

/** Whether to fetch now: fewer than `screens` screens of history are left above the view. */
export function shouldPrefetch({ scrollTop, clientHeight, hasMore, loading, screens = 2 }: {
  scrollTop: number; clientHeight: number; hasMore: boolean; loading: boolean; screens?: number;
}): boolean {
  if (!hasMore || loading || clientHeight <= 0) return false;
  return scrollTop < clientHeight * screens;
}

/**
 * Where to scroll after older items were added above, so the reader's place stays put:
 * the old offset plus however much the content grew.
 */
export const anchoredScrollTop = (before: { scrollTop: number; scrollHeight: number }, afterScrollHeight: number) =>
  Math.max(0, before.scrollTop + (afterScrollHeight - before.scrollHeight));

/**
 * Watch a scroll container and call `loadOlder` when the reader nears the top. Keeps the reader's place
 * when the page lands. `loadOlder` resolves once its items are rendered (or rejects; the next scroll retries).
 */
export function useHistoryPrefetch({ container, view, hasMore, loadOlder, enabled = true, screens = 2, eager = true }: {
  container: RefObject<HTMLElement | null>;
  /** The conversation in the container, which stays mounted when another one opens in it. */
  view: string | null | undefined;
  hasMore: boolean;
  loadOlder: () => Promise<void>;
  enabled?: boolean;
  screens?: number;
  eager?: boolean;
}) {
  const loading = useRef(false);
  const viewGen = useRef(0);
  const lastView = useRef(view);
  if (lastView.current !== view) {
    lastView.current = view;
    viewGen.current += 1;
  }
  const latest = useRef({ view, hasMore, loadOlder, screens });
  latest.current = { view, hasMore, loadOlder, screens };

  useEffect(() => {
    const element = container.current;
    if (!enabled || !element) return;
    let frame = 0;
    const check = () => {
      frame = 0;
      const { hasMore: more, loadOlder: load, screens: ahead } = latest.current;
      if (!shouldPrefetch({ scrollTop: element.scrollTop, clientHeight: element.clientHeight, hasMore: more, loading: loading.current, screens: ahead })) return;
      loading.current = true;
      const gen = viewGen.current;
      const before = { scrollTop: element.scrollTop, scrollHeight: element.scrollHeight };
      load().then(() => {
        if (viewGen.current !== gen) return;
        // The page landed above the view: move down by what it added so the same message stays in place.
        if (element.scrollHeight !== before.scrollHeight) element.scrollTop = anchoredScrollTop({ scrollTop: element.scrollTop, scrollHeight: before.scrollHeight }, element.scrollHeight);
      }, () => { /* the next scroll retries */ }).finally(() => { loading.current = false; });
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(check); };
    element.addEventListener("scroll", onScroll, { passive: true });
    if (eager) check();
    return () => { element.removeEventListener("scroll", onScroll); if (frame) cancelAnimationFrame(frame); };
  }, [container, enabled, eager]);
}
