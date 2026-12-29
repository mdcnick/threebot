// Markdown-stripping per-reply speech synthesis controller built on `window.speechSynthesis`.
// Degrades gracefully when speech synthesis is unavailable, plays one reply at a time (cancelling
// any previous reply when switching), and exposes a stable snapshot for React's useSyncExternalStore.

export type SpeechStatus = "idle" | "playing" | "paused" | "unsupported" | "error";

export type TtsSnapshot = {
  readonly status: SpeechStatus;
  readonly activeId: string | null;
  readonly supported: boolean;
  readonly error: string | null;
};

export type SpeakOptions = {
  lang?: string;
  rate?: number;
  pitch?: number;
  voice?: SpeechSynthesisVoice | null;
};

export type UtteranceLike = {
  text: string;
  lang: string;
  rate: number;
  pitch: number;
  voice: SpeechSynthesisVoice | null;
  onend: ((event?: unknown) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
};

export type SpeechSynthesisLike = {
  speak(utterance: UtteranceLike): void;
  cancel(): void;
  pause?(): void;
  resume?(): void;
  readonly speaking?: boolean;
  readonly paused?: boolean;
};

export type TtsDeps = {
  /** Override `window.speechSynthesis` (null forces unsupported mode, useful for tests). */
  speechSynthesis?: SpeechSynthesisLike | null;
  /** Override `SpeechSynthesisUtterance` construction. */
  createUtterance?: ((text: string) => UtteranceLike) | null;
  /** Maximum characters per queued speech utterance chunk. */
  maxChunkLength?: number;
};

import { stripMarkdownForSpeech } from "./speechText.ts";
export { stripMarkdownForSpeech };

const DEFAULT_CHUNK_CHARS = 220;

/**
 * Split long prose into sentence-bounded chunks so browsers (notably Chrome/Safari) do not
 * silently stall mid-utterance on long replies.
 */
export function chunkSpeechText(text: string, maxLength = DEFAULT_CHUNK_CHARS): string[] {
  const cleaned = text.trim();
  if (!cleaned) return [];
  const limit = Math.max(40, maxLength);
  const sentences = cleaned.match(/[^.!?\n]+[.!?]*\s*/g) ?? [cleaned];
  const merged: string[] = [];

  for (const rawSentence of sentences) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    const prev = merged.at(-1);
    if (prev !== undefined && prev.length + 1 + sentence.length <= limit) {
      merged[merged.length - 1] = `${prev} ${sentence}`;
      continue;
    }
    if (sentence.length <= limit) {
      merged.push(sentence);
      continue;
    }
    // Sentence itself exceeds limit: split cleanly on word boundaries.
    let rest = sentence;
    while (rest.length > limit) {
      let cut = rest.lastIndexOf(" ", limit);
      if (cut < Math.floor(limit * 0.4)) cut = limit;
      const part = rest.slice(0, cut).trim();
      if (part) merged.push(part);
      rest = rest.slice(cut).trim();
    }
    if (rest) merged.push(rest);
  }
  return merged;
}

function defaultSynthesis(): SpeechSynthesisLike | null {
  if (typeof window === "undefined") return null;
  const synth = window.speechSynthesis;
  if (!synth || typeof synth.speak !== "function" || typeof synth.cancel !== "function") return null;
  return synth as unknown as SpeechSynthesisLike;
}

function defaultUtteranceFactory(): ((text: string) => UtteranceLike) | null {
  if (typeof SpeechSynthesisUtterance !== "function") return null;
  return (text: string) => new SpeechSynthesisUtterance(text) as unknown as UtteranceLike;
}

export function createTtsController(deps: TtsDeps = {}) {
  const hasSynthOverride = "speechSynthesis" in deps;
  const hasUtteranceOverride = "createUtterance" in deps;
  const maxChunkLength = deps.maxChunkLength ?? DEFAULT_CHUNK_CHARS;

  const resolveSynth = (): SpeechSynthesisLike | null =>
    hasSynthOverride ? (deps.speechSynthesis ?? null) : defaultSynthesis();
  const resolveUtterance = (): ((text: string) => UtteranceLike) | null =>
    hasUtteranceOverride ? (deps.createUtterance ?? null) : defaultUtteranceFactory();

  const isSupported = (): boolean => resolveSynth() !== null && resolveUtterance() !== null;

  let snapshot: TtsSnapshot = isSupported()
    ? { status: "idle", activeId: null, supported: true, error: null }
    : { status: "unsupported", activeId: null, supported: false, error: null };

  const listeners = new Set<() => void>();
  let generation = 0;

  function setSnapshot(next: TtsSnapshot) {
    if (
      snapshot.status === next.status &&
      snapshot.activeId === next.activeId &&
      snapshot.supported === next.supported &&
      snapshot.error === next.error
    ) {
      return;
    }
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function cancelHardware(synth: SpeechSynthesisLike | null) {
    if (!synth) return;
    try {
      synth.cancel();
    } catch {
      /* ignore browser synthesis errors on teardown */
    }
  }

  function stop(id?: string): void {
    if (id !== undefined && snapshot.activeId !== id) return;
    const synth = resolveSynth();
    const supported = isSupported();
    generation++;
    cancelHardware(synth);
    setSnapshot({
      status: supported ? "idle" : "unsupported",
      activeId: null,
      supported,
      error: null,
    });
  }

  function play(id: string, markdown: string, options: SpeakOptions = {}): boolean {
    const synth = resolveSynth();
    const makeUtterance = resolveUtterance();
    if (!synth || !makeUtterance) {
      setSnapshot({ status: "unsupported", activeId: null, supported: false, error: null });
      return false;
    }

    const spoken = stripMarkdownForSpeech(markdown);
    const chunks = chunkSpeechText(spoken, maxChunkLength);
    if (chunks.length === 0) {
      if (snapshot.activeId === id) stop(id);
      return false;
    }

    // Cancel any previous reply or prior queue before starting this reply.
    const runId = ++generation;
    cancelHardware(synth);
    setSnapshot({ status: "playing", activeId: id, supported: true, error: null });

    let chunkIndex = 0;
    const speakNext = () => {
      if (runId !== generation) return;
      const chunk = chunks[chunkIndex];
      if (chunk === undefined) {
        setSnapshot({ status: "idle", activeId: null, supported: true, error: null });
        return;
      }

      const utterance = makeUtterance(chunk);
      if (options.lang) utterance.lang = options.lang;
      if (typeof options.rate === "number" && Number.isFinite(options.rate) && options.rate > 0) {
        utterance.rate = Math.max(0.5, Math.min(2, options.rate));
      }
      if (typeof options.pitch === "number" && Number.isFinite(options.pitch) && options.pitch >= 0) {
        utterance.pitch = Math.max(0, Math.min(2, options.pitch));
      }
      if (options.voice) utterance.voice = options.voice;

      utterance.onend = () => {
        if (runId !== generation) return;
        chunkIndex++;
        speakNext();
      };
      utterance.onerror = (event) => {
        if (runId !== generation) return;
        const code = event?.error ?? "";
        if (code === "canceled" || code === "interrupted") {
          setSnapshot({ status: "idle", activeId: null, supported: true, error: null });
          return;
        }
        generation++;
        setSnapshot({
          status: "error",
          activeId: null,
          supported: true,
          error: code ? `Couldn't read reply aloud (${code}).` : "Couldn't read reply aloud.",
        });
      };

      try {
        synth.speak(utterance);
      } catch {
        if (runId !== generation) return;
        generation++;
        setSnapshot({
          status: "error",
          activeId: null,
          supported: true,
          error: "Couldn't start speech synthesis.",
        });
      }
    };

    speakNext();
    return true;
  }

  function pause(): boolean {
    if (snapshot.status !== "playing" || !snapshot.activeId) return false;
    const synth = resolveSynth();
    if (!synth || typeof synth.pause !== "function") return false;
    try {
      synth.pause();
    } catch {
      return false;
    }
    setSnapshot({ ...snapshot, status: "paused" });
    return true;
  }

  function resume(): boolean {
    if (snapshot.status !== "paused" || !snapshot.activeId) return false;
    const synth = resolveSynth();
    if (!synth || typeof synth.resume !== "function") return false;
    try {
      synth.resume();
    } catch {
      return false;
    }
    setSnapshot({ ...snapshot, status: "playing" });
    return true;
  }

  function toggle(id: string, markdown: string, options: SpeakOptions = {}): void {
    if (snapshot.activeId === id) {
      if (snapshot.status === "playing") {
        // If pause isn't supported by the platform synth, stop cleanly instead of getting stuck.
        if (!pause()) stop(id);
        return;
      }
      if (snapshot.status === "paused") {
        if (!resume()) play(id, markdown, options);
        return;
      }
    }
    play(id, markdown, options);
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function getSnapshot(): TtsSnapshot {
    return snapshot;
  }

  return {
    play,
    pause,
    resume,
    stop,
    toggle,
    subscribe,
    getSnapshot,
    isSupported,
  };
}

export type TtsController = ReturnType<typeof createTtsController>;

/** Shared per-window speech synthesizer controller for per-reply Listen buttons. */
export const tts: TtsController = createTtsController();
