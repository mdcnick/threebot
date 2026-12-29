// Resilient browser SpeechRecognition dictation for the chat composer.
//
// iOS Safari / standalone Home Screen PWAs frequently end webkitSpeechRecognition
// sessions after 1–2 seconds even with `continuous = true`, and calling
// `getUserMedia()` + `track.stop()` immediately before `start()` can trigger
// AVAudioSession contention that cuts recognition short. This module handles:
//   1. Platform-aware mic pre-probing (skip on iOS WebKit, keep on Android).
//   2. Resilient session continuation across premature `onend` events while
//      preserving committed transcripts, punctuation, and withdrawn interims cleanly.
//   3. Graceful Stop flushing so final words emitted between `stop()` and `onend`
//      are captured before teardown (with a bounded safety timeout).
//   4. Separate rapid-crash loop protection, elapsed silence budget for ordinary
//      `no-speech` pauses, and a cancellable stall watchdog for hung recognizers.
//   5. Concise structured `[dictation]` console diagnostics.

export type DictationEngineId = "browser" | "t3" | `cloud-${string}`;

export type DictationLogEvent = "select" | "start" | "restart" | "error" | "end";

export type DictationEndReason =
  | "user-stop"
  | "draft-changed"
  | "voice-chat"
  | "unmount"
  | "thread-change"
  | "fatal-error"
  | "start-error"
  | "restart-error"
  | "quick-end-limit"
  | "silence-timeout"
  | "stall-timeout";

export interface SpeechRecognitionAlternativeLike {
  transcript?: string;
}

export interface SpeechRecognitionResultLike {
  isFinal?: boolean;
  readonly length?: number;
  0?: SpeechRecognitionAlternativeLike;
}

export interface SpeechRecognitionEventLike {
  resultIndex?: number;
  results?: ArrayLike<SpeechRecognitionResultLike | undefined>;
}

export interface SpeechRecognitionErrorEventLike {
  error?: string;
  message?: string;
}

export interface DictationRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  onaudiostart?: (() => void) | null;
  onspeechstart?: (() => void) | null;
  onspeechend?: (() => void) | null;
  start: () => void;
  stop?: () => void;
  abort?: () => void;
}

export type NavigatorLike = Pick<Navigator, "userAgent"> &
  Partial<Pick<Navigator, "platform" | "maxTouchPoints">>;

export const QUICK_END_MS = 1000;
export const INSTANT_NO_SPEECH_MS = 100;
export const MAX_QUICK_ENDS = 4;
export const RESTART_BASE_DELAY_MS = 150;
export const NO_SPEECH_RESTART_DELAY_MS = 250;
export const QUICK_END_BACKOFF_MS = 200;
export const SILENCE_IDLE_LIMIT_MS = 18_000;
export const STALL_WATCHDOG_MS = 20_000;
export const STOP_FLUSH_TIMEOUT_MS = 1500;

const RECOVERABLE_SPEECH_ERRORS = new Set(["no-speech", "aborted"]);

/** Punctuation that attaches directly to the preceding token without an inserted space. */
const NO_SPACE_BEFORE = /^[,.;:!?…)\]}”’%‰°、。，．！？：；）］｝」』】》〉]/;
/** Opening delimiters/whitespace that attach directly to the following token without an inserted space. */
const NO_SPACE_AFTER = /[\s(\[{“‘/\-—–（［｛「『【《〈]$/;

/**
 * True on iPhone, iPad, iPod, and iPadOS desktop-mode Safari/WebKit.
 * Every browser on iOS runs WebKit and shares AVAudioSession, where an immediate
 * `getUserMedia()` + `track.stop()` probe before `webkitSpeechRecognition.start()`
 * can contend with audio capture and prematurely end dictation.
 */
export function isIOSWebKit(
  nav: NavigatorLike | undefined = typeof navigator !== "undefined" ? navigator : undefined,
): boolean {
  if (!nav) return false;
  const ua = nav.userAgent ?? "";
  if (/iPad|iPhone|iPod/i.test(ua)) return true;
  const platform = nav.platform ?? "";
  const touchPoints = nav.maxTouchPoints ?? 0;
  return (/Macintosh/i.test(ua) || platform === "MacIntel") && touchPoints > 1;
}

/**
 * Android browsers do not reliably prompt for microphone access from SpeechRecognition
 * alone, so we pre-probe via `getUserMedia()`. On iOS WebKit we skip that pre-probe
 * before `webkitSpeechRecognition.start()` to avoid AVAudioSession contention and
 * preserve user-gesture activation.
 */
export function shouldProbeMicrophoneForBrowserSpeech(nav?: NavigatorLike): boolean {
  return !isIOSWebKit(nav);
}

export function isFatalSpeechError(code: string): boolean {
  return !RECOVERABLE_SPEECH_ERRORS.has(code);
}

export function formatBrowserSpeechError(code: string, lang: string): string {
  switch (code) {
    case "not-allowed":
      return "Allow microphone access to use voice input.";
    case "service-not-allowed":
      return "Voice input isn't allowed on this device. Check Safari microphone and Dictation settings.";
    case "audio-capture":
      return "The microphone isn't available. Check your audio input and try again.";
    case "network":
      return "Voice input lost its network connection. Try again.";
    case "language-not-supported":
      return `Voice input doesn't support this language (${lang}).`;
    default:
      return `Voice input error: ${code}`;
  }
}

/**
 * Joins two adjacent transcript pieces while preserving recognizer-provided whitespace
 * and punctuation instead of unconditionally inserting spaces before punctuation.
 */
export function joinTranscriptPieces(
  left: string,
  right: string,
  lang: string,
  appendText: (base: string, spoken: string, lang: string) => string,
): string {
  if (!right) return left;
  if (!left) return right;
  const rightTrimmed = right.trim();
  if (!rightTrimmed) return left;
  const leftTrimmed = left.trim();
  if (!leftTrimmed) return right;

  if (/\s$/.test(left) || /^\s/.test(right)) {
    if (NO_SPACE_BEFORE.test(rightTrimmed)) {
      return left.trimEnd() + rightTrimmed;
    }
    if (left.endsWith("\n") || right.startsWith("\n")) {
      return left + right;
    }
    return `${left.trimEnd()} ${right.trimStart()}`;
  }

  if (NO_SPACE_BEFORE.test(right) || NO_SPACE_AFTER.test(left)) {
    return left + right;
  }

  return appendText(left, right, lang);
}

export function logDictation(
  event: DictationLogEvent,
  details: Record<string, unknown>,
  level: "info" | "debug" = event === "restart" ? "debug" : "info",
): void {
  const fn = level === "debug" ? console.debug : console.info;
  fn("[dictation]", event, details);
}

export type ScheduleFn = (run: () => void, ms: number) => () => void;

const defaultSchedule: ScheduleFn = (run, ms) => {
  const id = setTimeout(run, ms);
  return () => clearTimeout(id);
};

export interface BrowserDictationOptions {
  createRecognition: () => DictationRecognitionLike;
  lang: string;
  getDraftText: () => string;
  setDraftText: (text: string) => void;
  appendText: (base: string, spoken: string, lang: string) => string;
  subscribeDraft?: (listener: () => void) => () => void;
  onError: (message: string) => void;
  onEnd: (reason: DictationEndReason) => void;
  iosWebKit?: boolean;
  now?: () => number;
  schedule?: ScheduleFn;
  quickEndMs?: number;
  instantNoSpeechMs?: number;
  maxQuickEnds?: number;
  restartBaseDelayMs?: number;
  noSpeechRestartDelayMs?: number;
  quickEndBackoffMs?: number;
  silenceIdleLimitMs?: number;
  stallWatchdogMs?: number;
  stopFlushTimeoutMs?: number;
}

export interface BrowserDictationHandle {
  /** Explicitly stops dictation, flushing any trailing final result until `onend` or timeout. */
  stop: () => void;
  /** Immediately aborts dictation without waiting for trailing results. */
  abort: (reason?: DictationEndReason) => void;
  /** True while actively listening or scheduled to restart (false once stopping or ended). */
  readonly active: boolean;
  /** True while waiting for `rec.stop()` to flush a trailing final result and fire `onend`. */
  readonly stopping: boolean;
}

/**
 * Starts a resilient browser SpeechRecognition dictation session.
 * Returns null if the very first `rec.start()` throws synchronously.
 */
export function startBrowserDictation(options: BrowserDictationOptions): BrowserDictationHandle | null {
  const {
    createRecognition,
    lang,
    getDraftText,
    setDraftText,
    appendText,
    subscribeDraft,
    onError,
    onEnd,
    iosWebKit = isIOSWebKit(),
    now = () => Date.now(),
    schedule = defaultSchedule,
    quickEndMs = QUICK_END_MS,
    instantNoSpeechMs = INSTANT_NO_SPEECH_MS,
    maxQuickEnds = MAX_QUICK_ENDS,
    restartBaseDelayMs = RESTART_BASE_DELAY_MS,
    noSpeechRestartDelayMs = NO_SPEECH_RESTART_DELAY_MS,
    quickEndBackoffMs = QUICK_END_BACKOFF_MS,
    silenceIdleLimitMs = SILENCE_IDLE_LIMIT_MS,
    stallWatchdogMs = STALL_WATCHDOG_MS,
    stopFlushTimeoutMs = STOP_FLUSH_TIMEOUT_MS,
  } = options;

  const baseText = getDraftText();
  const sessionStartedAt = now();
  let written = baseText;
  let committedSpoken = "";
  let currentSegmentText = "";
  let everHeardText = false;
  let ended = false;
  let stopping = false;
  let restartCount = 0;
  let quickEnds = 0;
  let idleSince: number | null = sessionStartedAt;
  let segmentStartedAt = sessionStartedAt;
  let lastRecoverableError: string | null = null;
  let currentRec: DictationRecognitionLike | null = null;
  let cancelRestart: (() => void) | null = null;
  let cancelStallWatchdog: (() => void) | null = null;
  let cancelStopTimeout: (() => void) | null = null;
  let unsubscribeDraft: (() => void) | null = null;

  const clearPendingRestart = () => {
    if (cancelRestart) {
      const cancel = cancelRestart;
      cancelRestart = null;
      cancel();
    }
  };

  const clearStallWatchdog = () => {
    if (cancelStallWatchdog) {
      const cancel = cancelStallWatchdog;
      cancelStallWatchdog = null;
      cancel();
    }
  };

  const clearStopTimeout = () => {
    if (cancelStopTimeout) {
      const cancel = cancelStopTimeout;
      cancelStopTimeout = null;
      cancel();
    }
  };

  const armStallWatchdog = () => {
    clearStallWatchdog();
    if (ended || stopping || stallWatchdogMs <= 0) return;
    cancelStallWatchdog = schedule(() => {
      cancelStallWatchdog = null;
      if (ended || stopping) return;
      logDictation("error", { engine: "browser", lang, code: "stalled", fatal: true, restartCount });
      const message = everHeardText
        ? "Voice input stopped responding. Tap the microphone to continue."
        : "Voice input isn't responding on this device. Try again.";
      finish("stall-timeout", "abort", message);
    }, stallWatchdogMs);
  };

  const detachRecognition = (rec: DictationRecognitionLike | null) => {
    if (!rec) return;
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
    rec.onaudiostart = null;
    rec.onspeechstart = null;
    rec.onspeechend = null;
  };

  const finish = (
    reason: DictationEndReason,
    action: "none" | "abort",
    errorMessage?: string,
  ) => {
    if (ended) return;
    ended = true;
    stopping = false;
    clearPendingRestart();
    clearStallWatchdog();
    clearStopTimeout();
    if (unsubscribeDraft) {
      const unsub = unsubscribeDraft;
      unsubscribeDraft = null;
      unsub();
    }
    const rec = currentRec;
    currentRec = null;
    detachRecognition(rec);
    if (rec && action === "abort") {
      try {
        rec.abort?.();
      } catch {
        // Ignore teardown errors on already-stopped recognition instances.
      }
    }
    logDictation("end", {
      engine: "browser",
      lang,
      reason,
      durationMs: Math.max(0, now() - sessionStartedAt),
      restartCount,
      hadText: everHeardText,
    });
    if (errorMessage) onError(errorMessage);
    onEnd(reason);
  };

  const applySpokenDraft = (combinedSpoken: string) => {
    const cleanSpoken = combinedSpoken.trim();
    const nextWritten = cleanSpoken
      ? baseText.trim()
        ? joinTranscriptPieces(baseText, cleanSpoken, lang, appendText)
        : cleanSpoken
      : baseText;
    if (nextWritten !== written) {
      written = nextWritten;
      setDraftText(nextWritten);
    }
  };

  const startSegment = (isInitial: boolean): boolean => {
    if (ended || stopping) return false;
    if (getDraftText() !== written) {
      finish("draft-changed", "none");
      return false;
    }

    const rec = createRecognition();
    currentRec = rec;
    segmentStartedAt = now();
    currentSegmentText = "";
    lastRecoverableError = null;
    const instanceFinals = new Map<number, string>();

    let continuousEnabled = false;
    try {
      rec.continuous = true;
      continuousEnabled = rec.continuous === true;
    } catch {
      continuousEnabled = false;
    }
    rec.interimResults = true;
    rec.lang = lang;

    rec.onaudiostart = () => {
      if (ended || stopping || currentRec !== rec) return;
      armStallWatchdog();
    };
    rec.onspeechstart = () => {
      if (ended || stopping || currentRec !== rec) return;
      armStallWatchdog();
    };
    rec.onspeechend = () => {
      if (ended || stopping || currentRec !== rec) return;
      armStallWatchdog();
    };

    rec.onresult = (event) => {
      if (ended || currentRec !== rec) return;
      // Typing, clearing, or sending while listening or flushing wins: stop rather than overwrite or refill.
      if (getDraftText() !== written) {
        finish("draft-changed", "abort");
        return;
      }
      if (!stopping) armStallWatchdog();

      const results = event?.results;
      if (!results || typeof results.length !== "number") return;

      const startIndex =
        typeof event.resultIndex === "number" && event.resultIndex >= 0
          ? Math.min(event.resultIndex, results.length)
          : 0;

      // Backfill earlier finalized entries if a browser jumps directly to a later resultIndex.
      for (let i = 0; i < startIndex; i++) {
        if (!instanceFinals.has(i)) {
          const earlier = results[i]?.[0]?.transcript ?? "";
          if (earlier.trim()) instanceFinals.set(i, earlier);
        }
      }

      // Drop stale cached slots if the engine shrank the results list (including to empty).
      for (const key of instanceFinals.keys()) {
        if (key >= results.length) instanceFinals.delete(key);
      }

      const interims = new Map<number, string>();
      for (let i = startIndex; i < results.length; i++) {
        const item = results[i];
        const raw = item?.[0]?.transcript ?? "";
        const hasText = raw.trim().length > 0;
        if (item?.isFinal) {
          if (hasText) instanceFinals.set(i, raw);
          else instanceFinals.delete(i);
        } else {
          instanceFinals.delete(i);
          if (hasText) interims.set(i, raw);
        }
      }

      let segmentText = "";
      for (let i = 0; i < results.length; i++) {
        const piece = instanceFinals.get(i) ?? interims.get(i) ?? "";
        if (piece.trim()) {
          segmentText = segmentText
            ? joinTranscriptPieces(segmentText, piece, lang, appendText)
            : piece;
        }
      }

      currentSegmentText = segmentText.trim();
      const combinedSpoken = committedSpoken
        ? currentSegmentText
          ? joinTranscriptPieces(committedSpoken, currentSegmentText, lang, appendText)
          : committedSpoken
        : currentSegmentText;

      if (combinedSpoken.trim()) {
        everHeardText = true;
        idleSince = null;
      } else if (!committedSpoken) {
        everHeardText = false;
      }

      applySpokenDraft(combinedSpoken);
    };

    rec.onerror = (event) => {
      if (ended || currentRec !== rec) return;
      const code = typeof event?.error === "string" && event.error ? event.error : "unknown";
      if (stopping) {
        logDictation("error", { engine: "browser", lang, code, fatal: false, restartCount });
        finish("user-stop", "abort");
        return;
      }
      const fatal = isFatalSpeechError(code);
      logDictation("error", { engine: "browser", lang, code, fatal, restartCount });
      if (fatal) {
        finish("fatal-error", "abort", formatBrowserSpeechError(code, lang));
        return;
      }
      lastRecoverableError = code;
    };

    rec.onend = () => {
      if (ended || currentRec !== rec) return;
      clearStallWatchdog();
      currentRec = null;
      detachRecognition(rec);

      if (getDraftText() !== written) {
        finish("draft-changed", "none");
        return;
      }

      const segmentHadText = currentSegmentText.length > 0;
      if (segmentHadText) {
        committedSpoken = committedSpoken
          ? joinTranscriptPieces(committedSpoken, currentSegmentText, lang, appendText)
          : currentSegmentText;
        currentSegmentText = "";
        everHeardText = true;
      }

      if (stopping) {
        finish("user-stop", "none");
        return;
      }

      const endedAt = now();
      const segmentDurationMs = Math.max(0, endedAt - segmentStartedAt);

      if (segmentHadText) {
        quickEnds = 0;
        idleSince = null;
      } else {
        if (idleSince === null) idleSince = segmentStartedAt;
        const isOrdinaryNoSpeech =
          lastRecoverableError === "no-speech" && segmentDurationMs >= instantNoSpeechMs;
        if (isOrdinaryNoSpeech) {
          quickEnds = 0;
        } else {
          quickEnds = segmentDurationMs < quickEndMs ? quickEnds + 1 : 0;
        }
      }

      if (quickEnds >= maxQuickEnds) {
        const message = everHeardText
          ? "Voice input stopped responding. Tap the microphone to continue."
          : "Voice input isn't responding on this device. Try again.";
        finish("quick-end-limit", "none", message);
        return;
      }

      const idleElapsedMs = idleSince === null ? 0 : Math.max(0, endedAt - idleSince);
      if (!segmentHadText && idleElapsedMs >= silenceIdleLimitMs) {
        finish(
          "silence-timeout",
          "none",
          everHeardText ? undefined : `Didn't hear anything (${lang})`,
        );
        return;
      }

      restartCount += 1;
      const delayMs =
        quickEnds > 0
          ? quickEndBackoffMs * quickEnds
          : lastRecoverableError === "no-speech"
            ? noSpeechRestartDelayMs
            : restartBaseDelayMs;
      logDictation("restart", {
        engine: "browser",
        lang,
        restartCount,
        quickEnds,
        idleElapsedMs,
        delayMs,
        segmentDurationMs,
        hadText: segmentHadText,
      });
      cancelRestart = schedule(() => {
        cancelRestart = null;
        startSegment(false);
      }, delayMs);
    };

    if (isInitial) {
      logDictation("start", {
        engine: "browser",
        lang,
        continuous: continuousEnabled,
        iosWebKit,
      });
    }

    try {
      rec.start();
      armStallWatchdog();
      return true;
    } catch (error) {
      clearStallWatchdog();
      const code = error instanceof Error && error.name ? error.name : "start-failed";
      const detail = error instanceof Error ? error.message : String(error);
      logDictation("error", { engine: "browser", lang, code, fatal: true, restartCount });
      const message =
        code === "NotAllowedError"
          ? formatBrowserSpeechError("not-allowed", lang)
          : isInitial
            ? `Could not start voice input: ${detail}`
            : `Voice input stopped: ${detail}`;
      finish(isInitial ? "start-error" : "restart-error", "none", message);
      return false;
    }
  };

  if (subscribeDraft) {
    unsubscribeDraft = subscribeDraft(() => {
      if (ended) return;
      if (getDraftText() !== written) {
        finish("draft-changed", "abort");
      }
    });
  }

  if (!startSegment(true)) return null;

  return {
    stop() {
      if (ended || stopping) return;
      clearPendingRestart();
      clearStallWatchdog();
      const rec = currentRec;
      if (!rec || !rec.stop) {
        finish("user-stop", rec ? "abort" : "none");
        return;
      }
      stopping = true;
      cancelStopTimeout = schedule(() => {
        cancelStopTimeout = null;
        finish("user-stop", "abort");
      }, stopFlushTimeoutMs);
      try {
        rec.stop();
      } catch {
        finish("user-stop", "abort");
      }
    },
    abort(reason: DictationEndReason = "unmount") {
      finish(reason, "abort");
    },
    get active() {
      return !ended && !stopping;
    },
    get stopping() {
      return stopping && !ended;
    },
  };
}
