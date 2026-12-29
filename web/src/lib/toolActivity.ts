import { useEffect, useState } from "react";
import { installChunkRetry } from "./chunkRetry";

installChunkRetry();

/** The tool activity view and its parser: one optional chunk, loaded while Settings shows tool activity or a chat has read pictures to show. */
export type ToolActivity = typeof import("../components/ToolCallGroup");

export type ToolActivityState = {
  module: ToolActivity | null;
  /** True while enabled and the chunk is still loading (neither resolved nor failed). */
  loading: boolean;
  /** True only during the brief initial wait window before rendering in-place placeholders. */
  holdingPaint: boolean;
};

/**
 * Brief window to hold first paint before rendering messages with exact-height in-place tool-group
 * placeholders. Cached/fast loads resolve well within this window so tool rows paint in one shot,
 * while slow or stalled downloads show readable history promptly without shifting layout when the
 * chunk arrives.
 */
export const TOOL_ACTIVITY_PAINT_WAIT_MS = 150;
/** Base and maximum delay for automatic retries after a transient asset error while online. */
export const TOOL_ACTIVITY_RETRY_BASE_MS = 2_000;
const TOOL_ACTIVITY_RETRY_MAX_MS = 30_000;

let loaded: ToolActivity | null = null;
let pending: Promise<ToolActivity> | null = null;

/** The chunk once it has loaded, else null. */
export const loadedToolActivity = (): ToolActivity | null => loaded;

// Kept separate from the `.then()` cleanup below so Vite's CSS preload helper wraps only the
// dynamic import, never swallowing `pending = null` or reconnect retries if CSS preload fails.
const importToolActivityChunk = () => import("../components/ToolCallGroup");

/** Load (once) the tool activity chunk; a failed load is retried immediately if `online` fired in flight, or on the next call. */
export function loadToolActivity(): Promise<ToolActivity> {
  if (loaded) return Promise.resolve(loaded);
  if (pending) return pending;
  let reconnected = false;
  const onOnline = () => { reconnected = true; };
  if (typeof window !== "undefined") window.addEventListener("online", onOnline);
  const clear = () => { if (typeof window !== "undefined") window.removeEventListener("online", onOnline); };
  pending = importToolActivityChunk().then(
    (module) => { clear(); return (loaded = module); },
    (error: unknown) => {
      clear();
      pending = null;
      if (reconnected) return loadToolActivity();
      throw error;
    },
  );
  return pending;
}

/**
 * The tool activity chunk while `enabled`, loading it on first use. Subscribes to `online` before
 * starting the import so a reconnect during an in-flight failure always retries; while offline
 * before the chunk is cached, `loading` clears so the chat renders its messages without placeholders,
 * and during a slow download `holdingPaint` clears after `TOOL_ACTIVITY_PAINT_WAIT_MS` while
 * `loading` stays true so in-place placeholders reserve each tool group's slot without shifting.
 */
export function useToolActivity(enabled: boolean): ToolActivityState {
  const [module, setModule] = useState(loadedToolActivity);
  const [failed, setFailed] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const active = module ?? loadedToolActivity();

  useEffect(() => {
    if (!enabled) {
      setFailed(false);
      setTimedOut(false);
      return;
    }
    if (active) return;
    let live = true;
    let settled = false;
    let onlineDuringLoad = false;
    let retryTimer: number | undefined;
    const waitTimer = window.setTimeout(() => {
      if (live && !settled) setTimedOut(true);
    }, TOOL_ACTIVITY_PAINT_WAIT_MS);
    const retry = () => {
      if (!live) return;
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      setFailed(false);
      setTimedOut(false);
      setAttempt((value) => value + 1);
    };
    const scheduleRetry = () => {
      if (!live || retryTimer !== undefined || navigator.onLine === false) return;
      const delay = Math.min(TOOL_ACTIVITY_RETRY_MAX_MS, TOOL_ACTIVITY_RETRY_BASE_MS * 2 ** Math.min(attempt, 4));
      retryTimer = window.setTimeout(() => {
        retryTimer = undefined;
        if (live && navigator.onLine !== false && document.visibilityState !== "hidden") retry();
      }, delay);
    };
    const onOnline = () => {
      if (!live) return;
      if (settled) retry();
      else onlineDuringLoad = true;
    };
    const onRecover = () => {
      if (!live || !settled || navigator.onLine === false) return;
      if (document.visibilityState === "hidden") return;
      retry();
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("focus", onRecover);
    document.addEventListener("visibilitychange", onRecover);
    loadToolActivity().then(
      (next) => {
        settled = true;
        window.clearTimeout(waitTimer);
        if (live) {
          setModule(next);
          setFailed(false);
          setTimedOut(false);
        }
      },
      () => {
        settled = true;
        window.clearTimeout(waitTimer);
        if (!live) return;
        if (onlineDuringLoad) {
          onlineDuringLoad = false;
          retry();
        } else {
          setFailed(true);
          scheduleRetry();
        }
      },
    );
    return () => {
      live = false;
      window.clearTimeout(waitTimer);
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("focus", onRecover);
      document.removeEventListener("visibilitychange", onRecover);
    };
  }, [enabled, active, attempt]);

  const loading = enabled && !active && !failed;
  return {
    module: enabled ? active : null,
    loading,
    holdingPaint: loading && !timedOut,
  };
}
