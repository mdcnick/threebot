import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { buildOnce, entryChunk } from "./support.mts";
import { fileURLToPath } from "node:url";

const bundle = await buildOnce({ configFile: false, logLevel: "silent", build: { ssr: fileURLToPath(new URL("../src/lib/cloudLive.ts", import.meta.url)), write: false }, ssr: { noExternal: true } });
const directory = await mkdtemp(join(tmpdir(), "bot-cloud-live-"));
const file = join(directory, "module.mjs");
await writeFile(file, entryChunk(bundle).code);
const { toPcm16, liveTranscript, startLiveDictation } = await import(pathToFileURL(file).href);
await rm(directory, { recursive: true });

test("microphone audio becomes 24 kHz PCM16, clamped", () => {
  const out: Int16Array = toPcm16(new Float32Array([0, 0.5, 1, 2, -1, Number.NaN, 0, 0]), 48_000);
  assert.equal(out.length, 4, "48 kHz halves");
  assert.deepEqual(Array.from(out), [0, 32767, -32768, 0]);
  assert.equal(toPcm16(new Float32Array(16_000), 16_000).length, 24_000, "16 kHz grows by half");
});

test("phrases keep their order and a phrase's final text replaces its running pieces", () => {
  const transcript = liveTranscript();
  transcript.delta("a", "Merhaba");
  transcript.delta("a", ", bugün");
  transcript.delta("b", "deploy");
  assert.equal(String(transcript), "Merhaba, bugün deploy");
  transcript.done("a", "Merhaba, bugün yeni feature.");
  transcript.done("b", "Deploy edeceğim.");
  transcript.done("c", "  ");
  assert.equal(String(transcript), "Merhaba, bugün yeni feature. Deploy edeceğim.");
});

test("committed speech order wins over reversed transcript completion", () => {
  const transcript = liveTranscript();
  transcript.committed("a", null);
  transcript.committed("b", "a");
  transcript.done("b", "Second phrase.");
  transcript.delta("a", "First");
  assert.equal(String(transcript), "First Second phrase.");
  transcript.done("a", "First phrase.");
  assert.equal(String(transcript), "First phrase. Second phrase.");
});

test("late and repeated ordering events reconcile existing text without duplication", () => {
  const transcript = liveTranscript();
  transcript.done("b", "Second.");
  transcript.done("a", "First.");
  transcript.committed("b", "a");
  transcript.committed("a", null);
  transcript.committed("b", "a");
  assert.equal(String(transcript), "First. Second.");
});

test("live dictation applies socket turn metadata without editing a draft before text arrives", async () => {
  let socket!: FakeWebSocket;
  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    constructor() { socket = this; }
    send() {}
    close() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
  }
  class FakeAudioContext {
    state = "running";
    destination = {};
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null }; }
    async close() {}
  }
  const globals = {
    navigator: { mediaDevices: { async getUserMedia() { return { getTracks: () => [{ stop() {} }] }; } } },
    window: { AudioContext: FakeAudioContext },
    location: { protocol: "http:", host: "gateway.invalid" },
    WebSocket: FakeWebSocket,
  };
  const originals = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  const written: string[] = [];
  let dictation: { cancel: () => void } | undefined;
  try {
    dictation = await startLiveDictation({ lang: "en-US", onText: (text: string) => written.push(text), onError: assert.fail, onLimit() {}, onEnd() {} });
    const receive = (event: object) => socket.onmessage!({ data: JSON.stringify(event) });
    receive({ type: "committed", item: "a", previous: null });
    receive({ type: "committed", item: "b", previous: "a" });
    assert.deepEqual(written, [], "turn metadata alone must not change the draft");
    receive({ type: "done", item: "b", text: "Second phrase." });
    receive({ type: "done", item: "a", text: "First phrase." });
    assert.equal(written.at(-1), "First phrase. Second phrase.");
  } finally {
    dictation?.cancel();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("aborting signal while AudioContext.resume() is pending closes mic, context, and socket without sending audio or firing onText", async () => {
  let socket!: FakeWebSocket;
  let audioProcessor: { onaudioprocess: ((ev: any) => void) | null } | null = null;
  const sent: unknown[] = [];
  let socketClosed = 0;
  let contextClosed = 0;
  let trackStopped = 0;
  let resolveResume!: () => void;
  const resumePromise = new Promise<void>((resolve) => { resolveResume = resolve; });

  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    constructor() { socket = this; }
    send(data: unknown) { sent.push(data); }
    close() { socketClosed += 1; this.readyState = 3; }
  }
  class FakeAudioContext {
    state = "suspended";
    sampleRate = 24_000;
    destination = {};
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createScriptProcessor() {
      audioProcessor = { onaudioprocess: null };
      return { connect() {}, disconnect() {}, get onaudioprocess() { return audioProcessor!.onaudioprocess; }, set onaudioprocess(fn) { audioProcessor!.onaudioprocess = fn; } };
    }
    resume() { return resumePromise; }
    async close() { contextClosed += 1; }
  }

  const globals = {
    navigator: { mediaDevices: { async getUserMedia() { return { getTracks: () => [{ stop() { trackStopped += 1; } }] }; } } },
    window: { AudioContext: FakeAudioContext },
    location: { protocol: "http:", host: "gateway.invalid" },
    WebSocket: FakeWebSocket,
  };
  const originals = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });

  const written: string[] = [];
  const errors: string[] = [];
  const controller = new AbortController();

  try {
    const pending = startLiveDictation({
      lang: "en-US",
      signal: controller.signal,
      onText: (text: string) => written.push(text),
      onError: (msg: string) => errors.push(msg),
      onLimit() {},
      onEnd() {},
    });

    // Wait for getUserMedia + WebSocket + suspended AudioContext.resume() to be in flight
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(socket, "WebSocket created before resume finishes");

    // Abort while AudioContext.resume() is still pending
    controller.abort();
    assert.equal(trackStopped, 1, "microphone track stopped immediately on abort");
    assert.equal(contextClosed, 1, "AudioContext closed immediately on abort");
    assert.equal(socketClosed, 1, "WebSocket closed immediately on abort");

    // Late audio frames, socket open, and messages must be completely ignored
    audioProcessor?.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(64) } });
    socket.readyState = 1;
    socket.onopen?.();
    socket.onmessage?.({ data: JSON.stringify({ type: "done", item: "a", text: "stale phrase" }) });

    resolveResume();
    await pending;

    assert.deepEqual(sent, [], "no audio frames sent after abort");
    assert.deepEqual(written, [], "no onText fired after abort");
    assert.deepEqual(errors, [], "no spurious onError fired after abort");
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("socket closing while AudioContext.resume() is pending settles inactive and fires onEnd once", async () => {
  let socket!: FakeWebSocket;
  let resolveResume!: () => void;
  const resumePromise = new Promise<void>((resolve) => { resolveResume = resolve; });
  let endCalls = 0;
  const errors: string[] = [];

  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 1;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    constructor() { socket = this; }
    send() {}
    close() { this.readyState = 3; }
  }
  class FakeAudioContext {
    state = "suspended";
    sampleRate = 24_000;
    destination = {};
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null }; }
    resume() { return resumePromise; }
    async close() {}
  }

  const globals = {
    navigator: { mediaDevices: { async getUserMedia() { return { getTracks: () => [{ stop() {} }] }; } } },
    window: { AudioContext: FakeAudioContext },
    location: { protocol: "http:", host: "gateway.invalid" },
    WebSocket: FakeWebSocket,
  };
  const originals = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });

  try {
    const pending = startLiveDictation({
      lang: "en-US",
      onText() {},
      onError: (msg: string) => errors.push(msg),
      onLimit() {},
      onEnd: () => { endCalls += 1; },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.readyState = 3;
    socket.onclose?.({ code: 1006 });
    resolveResume();
    const session = await pending;
    assert.equal(session.active, false, "already-closed live session reports inactive");
    assert.equal(endCalls, 1, "onEnd fires exactly once");
    assert.equal(errors.length, 1);
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("socket closing or aborting settles startLiveDictation immediately even if AudioContext.resume() never resolves", async () => {
  let socket!: FakeWebSocket;
  let endCalls = 0;

  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 1;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    constructor() { socket = this; }
    send() {}
    close() { this.readyState = 3; }
  }
  class FakeAudioContext {
    state = "suspended";
    sampleRate = 24_000;
    destination = {};
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null }; }
    resume() { return new Promise<void>(() => {}); }
    async close() {}
  }

  const globals = {
    navigator: { mediaDevices: { async getUserMedia() { return { getTracks: () => [{ stop() {} }] }; } } },
    window: { AudioContext: FakeAudioContext },
    location: { protocol: "http:", host: "gateway.invalid" },
    WebSocket: FakeWebSocket,
  };
  const originals = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });

  try {
    // 1) Socket closes while resume() never resolves
    const pending1 = startLiveDictation({
      lang: "en-US",
      onText() {},
      onError() {},
      onLimit() {},
      onEnd: () => { endCalls += 1; },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.readyState = 3;
    socket.onclose?.({ code: 1006 });
    const session1 = await pending1;
    assert.equal(session1.active, false, "settles inactive immediately on socket close");
    assert.equal(endCalls, 1);

    // 2) AbortSignal fires while resume() never resolves
    const controller = new AbortController();
    const pending2 = startLiveDictation({
      lang: "en-US",
      signal: controller.signal,
      onText() {},
      onError() {},
      onLimit() {},
      onEnd: () => { endCalls += 1; },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    const session2 = await pending2;
    assert.equal(session2.active, false, "settles inactive immediately on abort");
    assert.equal(endCalls, 1, "abort does not double-fire onEnd");
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

async function stopRig(t: import("node:test").TestContext, signal?: AbortSignal) {
  let socket!: FakeWebSocket;
  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    bufferedAmount = 0;
    sent: unknown[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    listeners: Array<() => void> = [];
    addEventListener(_type: string, listener: () => void) { this.listeners.push(listener); }
    onclose: ((event: { code: number }) => void) | null = null;
    constructor() { socket = this; }
    send(message: unknown) { this.sent.push(message); if (typeof message === "string") this.bufferedAmount += message.length; }
    close() { /* A dead connection never reports its close. */ }
  }
  const node = () => ({ connect() {}, disconnect() {}, onaudioprocess: null });
  class FakeAudioContext { state = "running"; destination = {}; createMediaStreamSource = node; createScriptProcessor = node; async close() {} }
  const globals = {
    navigator: { mediaDevices: { async getUserMedia() { return { getTracks: () => [{ stop() {} }] }; } } },
    window: { AudioContext: FakeAudioContext }, location: { protocol: "http:", host: "gateway.invalid" }, WebSocket: FakeWebSocket,
  };
  const originals = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => { for (const [key, descriptor] of originals) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const seen = { ends: 0, limits: 0, texts: [] as string[], errors: [] as string[] };
  const dictation = await startLiveDictation({ lang: "en-US", signal, onText: (text: string) => seen.texts.push(text), onError: (message: string) => seen.errors.push(message), onLimit() { seen.limits++; }, onEnd() { seen.ends++; } });
  return { socket, seen, dictation, pass: (seconds: number) => { for (let i = 0; i < seconds; i++) t.mock.timers.tick(1_000); } };
}

test("stopping on a connection that died silently still ends the dictation, and says so", async (t) => {
  const { socket, seen, dictation, pass } = await stopRig(t);
  dictation.stop();
  assert.deepEqual(socket.sent, ['{"type":"stop"}']);
  socket.bufferedAmount = 0; // The system takes the stop at once, though it can never deliver it.
  pass(9);
  assert.equal(seen.ends, 0, "the gateway may take 8 s to finish the last phrase");
  pass(26);
  assert.equal(seen.ends, 1, "about 30 s after the last sign of life");
  assert.equal(seen.errors.length, 1);
});

test("a slow connection still sending its audio, or opening late, keeps the last phrase", async (t) => {
  const { socket, seen, dictation, pass } = await stopRig(t);
  socket.bufferedAmount = 900_000;
  dictation.stop();
  for (let i = 0; i < 90; i++) { pass(1); socket.bufferedAmount -= 10_000; }
  assert.equal(seen.ends, 0, "audio is still going out after 90 s");
  pass(9); // The gateway's own wait starts only now.
  socket.onmessage!({ data: JSON.stringify({ type: "done", item: "a", text: "Last phrase." }) });
  socket.onclose!({ code: 1000 });
  assert.deepEqual([seen.texts.at(-1), seen.ends, seen.errors], ["Last phrase.", 1, []]);
  pass(120);
  assert.equal(seen.ends, 1);
});

test("a connection that opens long after Stop still gets its stop and its phrase", async (t) => {
  const { socket, seen, dictation, pass } = await stopRig(t);
  socket.readyState = 0;
  dictation.stop();
  pass(20);
  assert.equal(seen.ends, 0);
  socket.readyState = 1;
  for (const listener of socket.listeners) listener();
  assert.deepEqual(socket.sent, ['{"type":"stop"}']);
  pass(20);
  assert.equal(seen.ends, 0);
  socket.onclose!({ code: 1000 });
  assert.deepEqual([seen.ends, seen.errors], [1, []]);
});

test("a connection that breaks after Stop says so, and one that closes normally does not", async (t) => {
  const { socket, seen, dictation, pass } = await stopRig(t);
  dictation.stop();
  socket.onclose!({ code: 1006 });
  pass(120);
  assert.deepEqual([seen.ends, seen.errors.length], [1, 1]);
});

test("the five-minute notice stays quiet once the user has stopped", async (t) => {
  const { socket, seen, dictation, pass } = await stopRig(t);
  pass(285);
  socket.bufferedAmount = 250_000;
  dictation.stop();
  for (let i = 0; i < 25; i++) { pass(1); socket.bufferedAmount -= 10_000; }
  socket.onclose!({ code: 1000 });
  assert.deepEqual([seen.limits, seen.ends, seen.errors], [0, 1, []]);
});

test("aborting after Stop leaves nothing to fire later", async (t) => {
  const controller = new AbortController();
  const { socket, seen, dictation, pass } = await stopRig(t, controller.signal);
  dictation.stop();
  controller.abort();
  socket.onclose!({ code: 1000 });
  pass(120);
  assert.deepEqual(seen.errors, []);
});

test("a five-minute notice from the gateway that crosses Stop on the way is ignored", async (t) => {
  const { socket, seen, dictation } = await stopRig(t);
  dictation.stop();
  socket.onmessage!({ data: '{"type":"limit"}' });
  socket.onclose!({ code: 1000 });
  assert.deepEqual([seen.limits, seen.ends, seen.errors], [0, 1, []]);
});
