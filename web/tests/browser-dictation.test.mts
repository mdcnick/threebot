import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { buildOnce, entryChunk } from "./support.mts";

async function load(path: string) {
  const bundle = await buildOnce({
    configFile: false,
    logLevel: "silent",
    build: { ssr: fileURLToPath(new URL(path, import.meta.url)), write: false },
    ssr: { noExternal: true },
  });
  const directory = await mkdtemp(join(tmpdir(), "bot-browser-dictation-"));
  try {
    const file = join(directory, "module.mjs");
    await writeFile(file, entryChunk(bundle).code);
    return await import(pathToFileURL(file).href);
  } finally {
    await rm(directory, { recursive: true });
  }
}

const {
  isIOSWebKit,
  shouldProbeMicrophoneForBrowserSpeech,
  joinTranscriptPieces,
  startBrowserDictation,
  MAX_QUICK_ENDS,
  RESTART_BASE_DELAY_MS,
  NO_SPEECH_RESTART_DELAY_MS,
  QUICK_END_BACKOFF_MS,
  SILENCE_IDLE_LIMIT_MS,
  STALL_WATCHDOG_MS,
  STOP_FLUSH_TIMEOUT_MS,
} = await load("../src/lib/browserDictation.ts");
const { appendDictation } = await load("../src/lib/t3Speech.ts");

function captureLogs() {
  const info: unknown[][] = [];
  const debug: unknown[][] = [];
  const originalInfo = console.info;
  const originalDebug = console.debug;
  console.info = (...args: unknown[]) => { info.push(args); };
  console.debug = (...args: unknown[]) => { debug.push(args); };
  return {
    info,
    debug,
    restore() {
      console.info = originalInfo;
      console.debug = originalDebug;
    },
  };
}

function createHarness({
  initialText = "",
  lang = "en-US",
  iosWebKit = true,
  silenceIdleLimitMs,
  stallWatchdogMs,
  stopFlushTimeoutMs,
  onStart,
  onStop,
}: {
  initialText?: string;
  lang?: string;
  iosWebKit?: boolean;
  silenceIdleLimitMs?: number;
  stallWatchdogMs?: number;
  stopFlushTimeoutMs?: number;
  onStart?: (index: number, rec: any) => void;
  onStop?: (index: number, rec: any) => void;
} = {}) {
  let draftText = initialText;
  let time = 10_000;
  const listeners = new Set<() => void>();
  const recognitions: any[] = [];
  const errors: string[] = [];
  const ends: string[] = [];
  const timers: Array<{ id: number; run: () => void; ms: number; fireAt: number; cancelled: boolean }> = [];
  let nextTimerId = 1;

  const setExternalText = (next: string) => {
    draftText = next;
    for (const listener of [...listeners]) listener();
  };

  const session = startBrowserDictation({
    createRecognition: () => {
      const index = recognitions.length;
      const rec: any = {
        continuous: false,
        interimResults: false,
        lang: "",
        onresult: null,
        onerror: null,
        onend: null,
        onaudiostart: null,
        onspeechstart: null,
        onspeechend: null,
        started: 0,
        stopped: 0,
        aborted: 0,
        start() {
          this.started += 1;
          onStart?.(index, this);
        },
        stop() {
          this.stopped += 1;
          onStop?.(index, this);
        },
        abort() {
          this.aborted += 1;
        },
      };
      recognitions.push(rec);
      return rec;
    },
    lang,
    iosWebKit,
    getDraftText: () => draftText,
    setDraftText: (next: string) => {
      draftText = next;
      for (const listener of [...listeners]) listener();
    },
    appendText: appendDictation,
    subscribeDraft: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onError: (message: string) => errors.push(message),
    onEnd: (reason: string) => ends.push(reason),
    now: () => time,
    schedule: (run: () => void, ms: number) => {
      const entry = { id: nextTimerId++, run, ms, fireAt: time + ms, cancelled: false };
      timers.push(entry);
      return () => { entry.cancelled = true; };
    },
    ...(silenceIdleLimitMs !== undefined ? { silenceIdleLimitMs } : {}),
    ...(stallWatchdogMs !== undefined ? { stallWatchdogMs } : {}),
    ...(stopFlushTimeoutMs !== undefined ? { stopFlushTimeoutMs } : {}),
  });

  const activeTimers = () => timers.filter((item) => !item.cancelled).sort((a, b) => a.fireAt - b.fireAt);

  const flushNextTimer = () => {
    const next = activeTimers()[0];
    assert.ok(next, "expected a scheduled timer");
    next.cancelled = true;
    time = Math.max(time, next.fireAt);
    next.run();
    return next.ms;
  };

  const advance = (ms: number) => {
    const target = time + ms;
    while (true) {
      const next = activeTimers()[0];
      if (!next || next.fireAt > target) break;
      next.cancelled = true;
      time = next.fireAt;
      next.run();
    }
    time = target;
  };

  return {
    session,
    recognitions,
    errors,
    ends,
    timers,
    get text() { return draftText; },
    get now() { return time; },
    advance,
    advanceClockOnly(ms: number) { time += ms; },
    setExternalText,
    flushNextTimer,
    activeTimers,
  };
}

test("iOS WebKit detection skips getUserMedia pre-probe on iOS while keeping it on Android and desktop", () => {
  const iphoneSafari = { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1", platform: "iPhone", maxTouchPoints: 5 };
  const iphonePwa = { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148", platform: "iPhone", maxTouchPoints: 5 };
  const iphoneChrome = { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1", platform: "iPhone", maxTouchPoints: 5 };
  const ipadDesktopMode = { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15", platform: "MacIntel", maxTouchPoints: 5 };
  const androidChrome = { userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36", platform: "Linux armv8l", maxTouchPoints: 5 };
  const macDesktop = { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15", platform: "MacIntel", maxTouchPoints: 0 };

  assert.equal(isIOSWebKit(iphoneSafari), true);
  assert.equal(shouldProbeMicrophoneForBrowserSpeech(iphoneSafari), false);
  assert.equal(isIOSWebKit(iphonePwa), true);
  assert.equal(shouldProbeMicrophoneForBrowserSpeech(iphonePwa), false);
  assert.equal(isIOSWebKit(iphoneChrome), true);
  assert.equal(shouldProbeMicrophoneForBrowserSpeech(iphoneChrome), false);
  assert.equal(isIOSWebKit(ipadDesktopMode), true);
  assert.equal(shouldProbeMicrophoneForBrowserSpeech(ipadDesktopMode), false);

  assert.equal(isIOSWebKit(androidChrome), false);
  assert.equal(shouldProbeMicrophoneForBrowserSpeech(androidChrome), true);
  assert.equal(isIOSWebKit(macDesktop), false);
  assert.equal(shouldProbeMicrophoneForBrowserSpeech(macDesktop), true);
});

test("premature onend auto-restarts and preserves committed text across multiple segments without duplication", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  const h = createHarness({ initialText: "Note:" });
  assert.ok(h.session?.active);
  assert.equal(h.recognitions.length, 1);
  assert.equal(h.recognitions[0].continuous, true);
  assert.equal(h.recognitions[0].interimResults, true);
  assert.equal(h.recognitions[0].lang, "en-US");

  // Segment 1: interim -> final -> premature iOS onend after 1.5s
  h.recognitions[0].onresult({ resultIndex: 0, results: [{ isFinal: false, 0: { transcript: "check the" } }] });
  assert.equal(h.text, "Note: check the");
  h.recognitions[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: "check the build" } }] });
  assert.equal(h.text, "Note: check the build");
  h.advanceClockOnly(1500);
  h.recognitions[0].onend();

  assert.equal(h.ends.length, 0, "premature onend keeps dictation active");
  assert.equal(h.flushNextTimer(), RESTART_BASE_DELAY_MS);
  assert.equal(h.recognitions.length, 2);

  // Segment 2: fresh results array starting at index 0, plus an unfinalized trailing interim when onend fires
  h.recognitions[1].onresult({
    resultIndex: 0,
    results: [
      { isFinal: true, 0: { transcript: "and ship" } },
      { isFinal: false, 0: { transcript: "the fix" } },
    ],
  });
  assert.equal(h.text, "Note: check the build and ship the fix");
  h.advanceClockOnly(1200);
  h.recognitions[1].onend();

  assert.equal(h.flushNextTimer(), RESTART_BASE_DELAY_MS);
  assert.equal(h.recognitions.length, 3);

  // Segment 3: sparse resultIndex=1 update after resultIndex=0 final
  h.recognitions[2].onresult({
    resultIndex: 0,
    results: [{ isFinal: true, 0: { transcript: "today" } }],
  });
  h.recognitions[2].onresult({
    resultIndex: 1,
    results: [undefined, { isFinal: true, 0: { transcript: "please" } }],
  });
  assert.equal(h.text, "Note: check the build and ship the fix today please");

  // Explicit stop flushes cleanly until onend without restarting
  h.session!.stop();
  assert.equal(h.session!.active, false);
  assert.equal(h.session!.stopping, true);
  assert.equal(h.recognitions[2].stopped, 1);
  h.recognitions[2].onend();
  assert.equal(h.session!.stopping, false);
  assert.deepEqual(h.ends, ["user-stop"]);
  assert.equal(h.activeTimers().length, 0);
  assert.equal(h.errors.length, 0);
  assert.equal(h.recognitions.length, 3);

  const startLog = logs.info.find((entry) => entry[0] === "[dictation]" && entry[1] === "start");
  const endLog = logs.info.find((entry) => entry[0] === "[dictation]" && entry[1] === "end");
  const restartLogs = logs.debug.filter((entry) => entry[0] === "[dictation]" && entry[1] === "restart");
  assert.ok(startLog);
  assert.equal((startLog[2] as any).continuous, true);
  assert.equal(restartLogs.length, 2);
  assert.equal((restartLogs[1][2] as any).restartCount, 2);
  assert.ok(endLog);
  assert.equal((endLog[2] as any).reason, "user-stop");
  assert.equal((endLog[2] as any).restartCount, 2);
  assert.equal((endLog[2] as any).hadText, true);
});

test("stop keeps onresult active until onend so final flushed words are never discarded", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  const h = createHarness();
  h.recognitions[0].onresult({ resultIndex: 0, results: [{ isFinal: false, 0: { transcript: "send the" } }] });
  assert.equal(h.text, "send the");

  // User taps Stop; recognizer flushes final "send the report" before firing onend
  h.session!.stop();
  assert.equal(h.session!.active, false);
  assert.equal(h.session!.stopping, true);
  assert.equal(h.recognitions[0].stopped, 1);
  assert.equal(h.ends.length, 0, "waits for onend to finish flushing");

  h.recognitions[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: "send the report" } }] });
  assert.equal(h.text, "send the report", "final flushed words are preserved");

  h.recognitions[0].onend();
  assert.equal(h.session!.stopping, false);
  assert.deepEqual(h.ends, ["user-stop"]);
  assert.equal(h.recognitions.length, 1, "does not restart after user stop");
  assert.equal(h.activeTimers().length, 0, "stop timeout and watchdog are both cleared");
});

test("stop cleans up via bounded safety timeout when onend never fires, and aborts immediately on draft edits", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  // 1) Recognizer ignores stop() and never fires onend -> safety timeout aborts cleanly
  const h1 = createHarness();
  h1.recognitions[0].onresult({ results: [{ isFinal: true, 0: { transcript: "almost done" } }] });
  h1.session!.stop();
  assert.equal(h1.session!.stopping, true);
  assert.equal(h1.flushNextTimer(), STOP_FLUSH_TIMEOUT_MS);
  assert.equal(h1.session!.stopping, false);
  assert.equal(h1.recognitions[0].aborted, 1);
  assert.deepEqual(h1.ends, ["user-stop"]);
  assert.equal(h1.text, "almost done");

  // 2) User edits the draft while stopping -> immediately aborts flush and ignores late results
  const h2 = createHarness();
  h2.recognitions[0].onresult({ results: [{ isFinal: false, 0: { transcript: "send the" } }] });
  h2.session!.stop();
  assert.equal(h2.session!.stopping, true);
  h2.setExternalText("send the invoice");
  assert.equal(h2.session!.stopping, false);
  assert.equal(h2.recognitions[0].aborted, 1);
  assert.deepEqual(h2.ends, ["draft-changed"]);
  h2.recognitions[0].onresult?.({ results: [{ isFinal: true, 0: { transcript: "send the report" } }] });
  assert.equal(h2.text, "send the invoice", "late flush never overwrites user edit");

  // 3) Error emitted during stopping explicitly aborts the recognizer and clears the flush timeout
  const h3 = createHarness();
  h3.recognitions[0].onresult({ results: [{ isFinal: true, 0: { transcript: "partial" } }] });
  h3.session!.stop();
  assert.equal(h3.session!.stopping, true);
  h3.recognitions[0].onerror({ error: "audio-capture" });
  assert.equal(h3.session!.stopping, false);
  assert.equal(h3.recognitions[0].aborted, 1, "error during stop explicitly aborts the recognizer");
  assert.equal(h3.activeTimers().length, 0, "stop flush timeout is cleared");
  assert.deepEqual(h3.ends, ["user-stop"]);
  assert.equal(h3.errors.length, 0, "does not show a spurious error toast while stopping");
});

test("withdrawn interim results restore the committed prefix or original draft, and punctuation joins without extra spaces", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  // Unit assertions on joinTranscriptPieces
  assert.equal(joinTranscriptPieces("hello", "! Next", "en-US", appendDictation), "hello! Next");
  assert.equal(joinTranscriptPieces("hello", ", world", "en-US", appendDictation), "hello, world");
  assert.equal(joinTranscriptPieces("hello", ". Done", "en-US", appendDictation), "hello. Done");
  assert.equal(joinTranscriptPieces("hello ", "world", "en-US", appendDictation), "hello world");
  assert.equal(joinTranscriptPieces("hello", " world", "en-US", appendDictation), "hello world");
  assert.equal(joinTranscriptPieces("hello ", "! Next", "en-US", appendDictation), "hello! Next");
  assert.equal(joinTranscriptPieces("修正", "テスト", "ja-JP", appendDictation), "修正テスト");

  // 1) Interim-only result followed by an empty result list restores original draft
  const h1 = createHarness({ initialText: "Note:" });
  h1.recognitions[0].onresult({ resultIndex: 0, results: [{ isFinal: false, 0: { transcript: "false start" } }] });
  assert.equal(h1.text, "Note: false start");
  h1.recognitions[0].onresult({ resultIndex: 0, results: [] });
  assert.equal(h1.text, "Note:", "withdrawn interim restores original draft");
  h1.session!.abort("user-stop");

  // 2) Punctuation between adjacent results and across restarts is preserved without inserting spaces
  const h2 = createHarness();
  h2.recognitions[0].onresult({
    resultIndex: 0,
    results: [
      { isFinal: true, 0: { transcript: "hello" } },
      { isFinal: true, 0: { transcript: "! Next" } },
    ],
  });
  assert.equal(h2.text, "hello! Next");

  // After a restart, a withdrawn interim restores the committed prefix cleanly
  h2.advanceClockOnly(1200);
  h2.recognitions[0].onend();
  h2.flushNextTimer();
  h2.recognitions[1].onresult({ resultIndex: 0, results: [{ isFinal: false, 0: { transcript: "um" } }] });
  assert.equal(h2.text, "hello! Next um");
  h2.recognitions[1].onresult({ resultIndex: 0, results: [] });
  assert.equal(h2.text, "hello! Next", "withdrawn interim restores committed prefix");

  // Punctuation at the start of a restarted segment attaches cleanly too
  h2.recognitions[1].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: ", right?" } }] });
  assert.equal(h2.text, "hello! Next, right?");
  h2.session!.abort("user-stop");
});

test("spaceless languages join across restarts without inserting ASCII spaces", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  const h = createHarness({ initialText: "修正", lang: "ja-JP" });
  h.recognitions[0].onresult({ results: [{ isFinal: true, 0: { transcript: "テスト" } }] });
  h.advanceClockOnly(1500);
  h.recognitions[0].onend();
  h.flushNextTimer();
  h.recognitions[1].onresult({ results: [{ isFinal: true, 0: { transcript: "完了" } }] });
  assert.equal(h.text, "修正テスト完了");
  h.session!.abort("user-stop");
});

test("typing or clearing the draft aborts dictation immediately without overwriting edits or restarting", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  const h = createHarness();
  h.recognitions[0].onresult({ results: [{ isFinal: true, 0: { transcript: "hello" } }] });
  assert.equal(h.text, "hello");

  // User types while listening
  h.setExternalText("hello world!");
  assert.equal(h.session!.active, false);
  assert.equal(h.recognitions[0].aborted, 1);
  assert.deepEqual(h.ends, ["draft-changed"]);
  assert.equal(h.text, "hello world!");
  assert.equal(h.activeTimers().length, 0);

  // Even during a pending restart timer, editing the draft cancels the restart cleanly
  const h2 = createHarness();
  h2.recognitions[0].onresult({ results: [{ isFinal: true, 0: { transcript: "first" } }] });
  h2.advanceClockOnly(1200);
  h2.recognitions[0].onend();
  assert.equal(h2.activeTimers().length, 1);
  h2.setExternalText(""); // draft cleared / sent
  assert.equal(h2.session!.active, false);
  assert.equal(h2.activeTimers().length, 0);
  assert.equal(h2.recognitions.length, 1);
  assert.deepEqual(h2.ends, ["draft-changed"]);
  assert.equal(h2.text, "");
});

for (const [code, expectedPattern] of [
  ["not-allowed", /allow microphone access/i],
  ["service-not-allowed", /not allowed|isn't allowed/i],
  ["audio-capture", /microphone isn't available/i],
] as const) {
  test(`fatal error '${code}' stops immediately with a clear error and never restarts`, (t) => {
    const logs = captureLogs();
    t.after(() => logs.restore());

    const h = createHarness();
    h.recognitions[0].onerror({ error: code });
    // Even if onend fires right after onerror, it must not restart or log twice
    h.recognitions[0].onend?.();

    assert.equal(h.session!.active, false);
    assert.equal(h.recognitions.length, 1);
    assert.equal(h.activeTimers().length, 0);
    assert.deepEqual(h.ends, ["fatal-error"]);
    assert.equal(h.errors.length, 1);
    assert.match(h.errors[0], expectedPattern);

    const errLog = logs.info.find((entry) => entry[0] === "[dictation]" && entry[1] === "error");
    assert.ok(errLog);
    assert.equal((errLog[2] as any).code, code);
    assert.equal((errLog[2] as any).fatal, true);
  });
}

test("quick-end loop guard backs off and stops cleanly after repeated immediate empty crash-like onend events", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  const h = createHarness();
  const delays: number[] = [];
  for (let i = 0; i < MAX_QUICK_ENDS - 1; i++) {
    h.advanceClockOnly(100); // < QUICK_END_MS, no no-speech error
    h.recognitions.at(-1).onend();
    assert.equal(h.session!.active, true, `still retries before attempt ${MAX_QUICK_ENDS}`);
    delays.push(h.flushNextTimer());
  }
  assert.deepEqual(delays, [QUICK_END_BACKOFF_MS, QUICK_END_BACKOFF_MS * 2, QUICK_END_BACKOFF_MS * 3]);
  assert.equal(h.recognitions.length, MAX_QUICK_ENDS);

  // The 4th immediate empty end trips the guard
  h.advanceClockOnly(100);
  h.recognitions.at(-1).onend();

  assert.equal(h.session!.active, false);
  assert.equal(h.activeTimers().length, 0);
  assert.equal(h.recognitions.length, MAX_QUICK_ENDS);
  assert.deepEqual(h.ends, ["quick-end-limit"]);
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0], /isn't responding/i);

  const endLog = logs.info.find((entry) => entry[0] === "[dictation]" && entry[1] === "end");
  assert.ok(endLog);
  assert.equal((endLog[2] as any).reason, "quick-end-limit");
  assert.equal((endLog[2] as any).restartCount, MAX_QUICK_ENDS - 1);
});

test("ordinary 500ms no-speech cycles survive past 3.2s and use the elapsed silence budget instead of quick-end cap", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  const h = createHarness();

  // 8 consecutive 500ms no-speech cycles (~6s total) must NOT prematurely stop at 4 cycles (~3.2s)
  for (let i = 0; i < 8; i++) {
    h.advanceClockOnly(500);
    h.recognitions.at(-1).onerror({ error: "no-speech" });
    h.recognitions.at(-1).onend();
    assert.equal(h.session!.active, true, `cycle ${i + 1} stays alive during ordinary pause`);
    assert.equal(h.flushNextTimer(), NO_SPEECH_RESTART_DELAY_MS);
  }
  assert.equal(h.errors.length, 0);

  // Speaking after the pause works cleanly and resets the idle budget
  h.recognitions.at(-1).onresult({ results: [{ isFinal: true, 0: { transcript: "after a pause" } }] });
  assert.equal(h.text, "after a pause");
  h.advanceClockOnly(500);
  h.recognitions.at(-1).onend();
  assert.equal(h.flushNextTimer(), RESTART_BASE_DELAY_MS);

  // Prolonged continuous silence eventually hits SILENCE_IDLE_LIMIT_MS cleanly without spamming a toast
  let elapsedSilence = 0;
  while (h.session!.active && elapsedSilence < SILENCE_IDLE_LIMIT_MS + 5000) {
    h.advanceClockOnly(3000);
    elapsedSilence += 3000;
    h.recognitions.at(-1).onerror({ error: "no-speech" });
    h.recognitions.at(-1).onend();
    if (h.session!.active) {
      h.flushNextTimer();
      elapsedSilence += NO_SPEECH_RESTART_DELAY_MS;
    }
  }
  assert.equal(h.session!.active, false);
  assert.deepEqual(h.ends, ["silence-timeout"]);
  assert.equal(h.text, "after a pause");
  assert.equal(h.errors.length, 0, "does not spam a toast when text was already captured");
});

test("stall watchdog terminates a hung recognizer that emits no events, and resets on activity", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  // 1) Completely hung recognizer (zero events after start) triggers stall-timeout
  const h1 = createHarness();
  h1.advance(STALL_WATCHDOG_MS - 1);
  assert.equal(h1.session!.active, true);
  h1.advance(1);
  assert.equal(h1.session!.active, false);
  assert.equal(h1.recognitions[0].aborted, 1);
  assert.deepEqual(h1.ends, ["stall-timeout"]);
  assert.equal(h1.errors.length, 1);
  assert.match(h1.errors[0], /isn't responding/i);
  const stallLog = logs.info.find((entry) => entry[0] === "[dictation]" && entry[1] === "error" && (entry[2] as any).code === "stalled");
  assert.ok(stallLog);

  // 2) Activity events (onaudiostart, onspeechstart, onresult) reset the watchdog so healthy speech continues
  const h2 = createHarness();
  h2.advance(STALL_WATCHDOG_MS - 2000);
  h2.recognitions[0].onaudiostart();
  h2.advance(STALL_WATCHDOG_MS - 2000);
  h2.recognitions[0].onspeechstart();
  h2.advance(STALL_WATCHDOG_MS - 2000);
  h2.recognitions[0].onresult({ results: [{ isFinal: true, 0: { transcript: "still healthy" } }] });
  assert.equal(h2.session!.active, true, "activity kept the stall watchdog reset");
  assert.equal(h2.text, "still healthy");
  h2.session!.abort("user-stop");
  assert.equal(h2.activeTimers().length, 0, "abort cancels watchdog timer");
});

test("stopping during a pending restart cancels the timer cleanly without creating another instance", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  const h = createHarness();
  h.recognitions[0].onresult({ results: [{ isFinal: true, 0: { transcript: "one moment" } }] });
  h.advanceClockOnly(1500);
  h.recognitions[0].onend();
  assert.equal(h.activeTimers().length, 1);

  h.session!.stop();
  assert.equal(h.session!.active, false);
  assert.equal(h.session!.stopping, false);
  assert.equal(h.activeTimers().length, 0);
  assert.equal(h.recognitions.length, 1);
  assert.deepEqual(h.ends, ["user-stop"]);
  assert.equal(h.text, "one moment");
});

test("synchronous start errors on initial start and on restart end cleanly with diagnostics", (t) => {
  const logs = captureLogs();
  t.after(() => logs.restore());

  // Initial start throws
  const h1 = createHarness({
    onStart: () => { throw new Error("audio unavailable"); },
  });
  assert.equal(h1.session, null);
  assert.deepEqual(h1.ends, ["start-error"]);
  assert.equal(h1.errors.length, 1);
  assert.match(h1.errors[0], /Could not start voice input: audio unavailable/);

  // Restart throws after capturing text
  const h2 = createHarness({
    onStart: (index) => {
      if (index === 1) throw Object.assign(new Error("permission revoked"), { name: "NotAllowedError" });
    },
  });
  assert.ok(h2.session?.active);
  h2.recognitions[0].onresult({ results: [{ isFinal: true, 0: { transcript: "kept text" } }] });
  h2.advanceClockOnly(1500);
  h2.recognitions[0].onend();
  h2.flushNextTimer();

  assert.equal(h2.session!.active, false);
  assert.equal(h2.text, "kept text");
  assert.deepEqual(h2.ends, ["restart-error"]);
  assert.equal(h2.errors.length, 1);
  assert.match(h2.errors[0], /Allow microphone access/i);
});
