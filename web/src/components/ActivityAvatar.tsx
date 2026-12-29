import { useEffect, useLayoutEffect, useReducer, useRef, useSyncExternalStore, type ComponentProps } from "react";
import { Avatar, useObjectDefinition } from "./Avatar";
import { useApp, type ThreadData } from "../store";
import { deriveActivity, holdStep, holdWake, isBusy, type Hold, type LocalActivity } from "../lib/avatarActivity";
import type { AvatarState } from "../lib/character";
import { isLegacyDefinition } from "../lib/objectAvatars";

// ---------- this browser's own activity per thread (composer, uploads, voice) ----------
const local = new Map<string, LocalActivity>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => (listeners.add(listener), () => void listeners.delete(listener));

/** Shows a thread's composer or voice activity on every avatar of that thread while it lasts. */
export function useReportLocalActivity(threadId: string | null | undefined, activity: LocalActivity | null) {
  useEffect(() => {
    if (!threadId || !activity) return;
    local.set(threadId, activity);
    for (const listener of listeners) listener();
    return () => {
      if (local.get(threadId) !== activity) return;
      local.delete(threadId);
      for (const listener of listeners) listener();
    };
  }, [threadId, activity]);
}

const loadedData = (data: ThreadData | undefined) => (data?.loaded ? data : null);

/** The state a thread's avatar shows now, held so it never flickers. */
export function useAvatarActivity(threadId: string | null | undefined, status: string | null | undefined, { quietWaiting = false } = {}): AvatarState {
  const [, rerun] = useReducer((n: number) => n + 1, 0);
  const localActivity = useSyncExternalStore(subscribe, () => (threadId ? local.get(threadId) ?? null : null));
  // The selector returns a string, so a token streaming into an open thread re-renders
  // this avatar only when the state or its next deadline actually changes.
  const derived = useApp((s) => {
    const activity = deriveActivity({ shell: threadId ? s.threads[threadId] : null, data: threadId ? loadedData(s.threadData[threadId]) : null, status, local: localActivity, quietWaiting }, Date.now());
    return `${activity.state}|${activity.until ?? ""}`;
  });
  const [wanted, untilText] = derived.split("|") as [AvatarState, string];
  const hold = useRef<{ quietWaiting: boolean; value: Hold } | null>(null);
  const now = Date.now();
  // A renderer change can change which waiting pose is allowed on this surface.
  const previous = hold.current?.quietWaiting === quietWaiting ? hold.current.value : null;
  const next = holdStep(previous, wanted, now);
  useLayoutEffect(() => { hold.current = { quietWaiting, value: next }; });
  const wake = Math.min(untilText ? Number(untilText) : Infinity, holdWake(next, wanted) ?? Infinity);
  useEffect(() => {
    if (!Number.isFinite(wake)) return;
    const timer = window.setTimeout(rerun, Math.max(0, wake - Date.now()) + 20);
    return () => window.clearTimeout(timer);
  }, [wake]);
  return next.shown;
}

/** An Avatar that acts out what its thread is doing. Replaces passing a state by hand. */
export function ActivityAvatar({ threadId, status, quietWaiting, keepFace, ...props }: Omit<ComponentProps<typeof Avatar>, "state"> & { threadId: string | null | undefined; status: string | null | undefined; quietWaiting?: boolean; keepFace?: boolean }) {
  const object = useObjectDefinition(props, quietWaiting === true);
  const showsWaiting = object && !isLegacyDefinition(object);
  const state = useAvatarActivity(threadId, status, { quietWaiting: quietWaiting && !showsWaiting });
  // Some activity poses fold the face into dots. Pinned tiles show progress separately
  // so the full silhouette stays behind the role badge throughout the turn.
  const pose = keepFace && isBusy(state) ? "working" : state;
  return <Avatar {...props} state={pose} />;
}
