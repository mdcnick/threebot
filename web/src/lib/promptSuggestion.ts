import { createStreamHub, type StreamLease } from "./streamHub";
import { threadTarget } from "./t3";
import { workspaceClient } from "./workspaceTransport";

export type PromptSuggestion = { runId: string; text: string };

/**
 * T3 Code suggests the next message on its own side and only while its setting is on. A missing
 * setting (an older T3) reads as off, so Threebot opens no subscription rather than hiding one.
 */
export function promptSuggestionsSetting(settings: unknown) {
  return !!settings && typeof settings === "object" && (settings as Record<string, unknown>).promptSuggestionsEnabled === true;
}

/** A frame is `{ runId, text }` or nothing; a suggestion without a run id or visible text is nothing. */
export function readPromptSuggestion(value: unknown): PromptSuggestion | null {
  if (!value || typeof value !== "object") return null;
  const frame = value as Record<string, unknown>;
  const runId = typeof frame.runId === "string" ? frame.runId.trim() : "";
  const text = typeof frame.text === "string" ? frame.text.trim() : "";
  if (!runId || !text) return null;
  return { runId, text };
}

/** A suggestion belongs only to the thread's latest run, and only when that run completed. */
export function matchingPromptSuggestion(
  suggestion: PromptSuggestion | null,
  latestRun: { id: string; status: string } | null | undefined,
): string | null {
  if (!suggestion || !latestRun) return null;
  return latestRun.status === "completed" && suggestion.runId === latestRun.id ? suggestion.text : null;
}

type Listener = (suggestion: PromptSuggestion | null) => void;

type SuggestionState = {
  listeners: Set<Listener>;
  latest: PromptSuggestion | null;
  /** Bumped on every open, so a frame from a stream this entry has already replaced is dropped. */
  generation: number;
};

/** One stream per open thread, however many composers watch it; the last release cancels it. */
const streams = createStreamHub<SuggestionState>();

/**
 * The suggestion T3 suggests for an empty composer in this thread, or null. Subscribes once for the
 * thread, restores the stream after a reconnect, and cancels it when the last listener goes.
 */
export function watchPromptSuggestion(threadId: string, listener: Listener) {
  let lease: StreamLease<SuggestionState>;
  try {
    const client = workspaceClient(threadId);
    // A thread on another machine is stored under a key that carries its environment, and that
    // machine answers to its own thread id.
    const target = threadTarget(threadId).threadId;
    lease = streams.retain(threadId, {
      client,
      data: { listeners: new Set(), latest: null, generation: 0 },
      open: (entry) => {
        const generation = ++entry.data.generation;
        entry.data.latest = null;
        const handle = client.stream("orchestration.subscribePromptSuggestion", { threadId: target }, (frame: unknown) => {
          // A late frame from a stream this entry has already replaced is nobody's suggestion.
          if (generation !== entry.data.generation) return;
          const next = readPromptSuggestion(frame);
          entry.data.latest = next;
          for (const listener of entry.data.listeners) listener(next);
        });
        // An older T3 rejects the unknown tag: no suggestion, quietly, and never an error in the UI.
        void handle.done.catch(() => {});
        return handle;
      },
    });
  } catch {
    return () => {};
  }
  const state = lease.entry.data;
  state.listeners.add(listener);
  if (state.latest) listener(state.latest);
  let watching = true;
  return () => {
    if (!watching) return;
    watching = false;
    state.listeners.delete(listener);
    lease.release();
  };
}
