import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import { fileURLToPath } from "node:url";

// Run the actual Composer, AttachmentPicker, React DOM and store. Only the RPC
// and upload HTTP boundaries are replaced; no shared browser or server is used.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://composer.test", width: 390, height: 844 }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "ResizeObserver", "IntersectionObserver", "localStorage", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
// happy-dom does not implement comma-separated media queries; use its actual
// width matcher for the app's mobile query in this phone-sized DOM and track
// live resize listeners so breakpoint transitions reach useMobileChat().
const matchMedia = window.matchMedia.bind(window);
type MediaListener = (event: { matches: boolean; media: string }) => void;
const mediaLists = new Set<{ media: string; matches: boolean; listeners: Set<MediaListener> }>();
const evalQuery = (query: string) => matchMedia(query.startsWith("(max-width: 760px), (pointer: coarse)") ? "(max-width: 760px)" : query).matches;
window.matchMedia = ((query: string) => {
  const listeners = new Set<MediaListener>();
  const list = {
    media: query,
    matches: evalQuery(query),
    listeners,
    addEventListener(type: string, listener: MediaListener) { if (type === "change") listeners.add(listener); },
    removeEventListener(type: string, listener: MediaListener) { if (type === "change") listeners.delete(listener); },
  };
  mediaLists.add(list);
  return list as unknown as MediaQueryList;
}) as typeof window.matchMedia;
function resizeWindow(width: number, height: number) {
  window.happyDOM.setWindowSize({ width, height });
  for (const list of mediaLists) {
    const next = evalQuery(list.media);
    if (next !== list.matches) {
      list.matches = next;
      for (const listener of list.listeners) listener({ matches: next, media: list.media });
    }
  }
}
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "mobile-composer-test", resolveId: (id) => id.endsWith("virtual:mobile-composer") ? "\0mobile-composer" : undefined,
    load: (id) => id === "\0mobile-composer" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { ChatComposer as Composer } from ${JSON.stringify(`${src}components/ChatComposer.tsx`)};
      export { RoomView } from ${JSON.stringify(`${src}components/RoomView.tsx`)};
      export { Chat } from ${JSON.stringify(`${src}components/Chat.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { chatDraft } from ${JSON.stringify(`${src}lib/chatDrafts.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:mobile-composer", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const entry = entryChunk(bundle);
assert.ok(entry);
const directory = await mkdtemp(join(tmpdir(), "bot-mobile-composer-"));
const filename = join(directory, "components.mjs");
await writeFile(filename, entry.code);
let runtime, root, host, bot, sends, uploads, createdUrls, revokedUrls, serial = 0;
const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;
const load = () => import(`${pathToFileURL(filename).href}?instance=${serial++}`);
const deferred = <T = unknown,>() => { let resolve, reject; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
// The DOM types have no SpeechRecognition constructor; the app looks it up on window.
type SpeechWindow = typeof window & { SpeechRecognition?: new () => unknown; webkitSpeechRecognition?: new () => unknown };
function boundaries() {
  runtime.useApp.setState({ bots: { [bot.slug]: bot }, threads: { child: { id: "child", activeRunId: "active-run", modelSelection: { instanceId: "claude", model: "opus", options: [{ id: "effort", value: "medium" }] } } }, projects: {}, providers: [{
    instanceId: "claude", driver: "claudeCode", displayName: "Claude", enabled: true, status: "ready",
    models: [
      { slug: "opus", name: "Opus 5.5", capabilities: { optionDescriptors: [{ id: "effort", label: "Effort", type: "select", currentValue: "medium", options: [{ id: "medium", label: "Medium" }, { id: "high", label: "High" }] }] } },
      { slug: "sonnet", name: "Sonnet 5" },
    ],
  }] });
  runtime.t3.call = async (method, payload) => {
    assert.equal(method, "attachments.createUploadUrl");
    return { attachmentId: `uploaded-${payload.name}`, relativeUrl: `/upload/${payload.name}` };
  };
  runtime.t3.dispatch = (command) => { const result = deferred(); sends.push({ command, ...result }); return result.promise; };
  globalThis.fetch = (url, init) => { const result = deferred<Response>(); uploads.push({ url, init, ...result }); return result.promise; };
}
beforeEach(async () => {
  resizeWindow(390, 844);
  localStorage.clear(); sends = []; uploads = []; createdUrls = []; revokedUrls = [];
  URL.createObjectURL = () => { const url = `blob:draft-${serial}-${createdUrls.length}`; createdUrls.push(url); return url; };
  URL.revokeObjectURL = (url) => revokedUrls.push(url);
  bot = { slug: `example-${serial}`, name: "Example", mainThreadId: `main-${serial}`, color: "teal", shape: "sphere", projectId: null };
  runtime = await load(); boundaries();
  host = document.createElement("main"); document.body.append(host); root = runtime.createRoot(host);
});
afterEach(async () => { await runtime.act(async () => root.unmount()); mediaLists.clear(); document.body.replaceChildren(); delete (window as SpeechWindow).SpeechRecognition; delete (window as SpeechWindow).webkitSpeechRecognition; });
after(async () => {
  URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke;
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close(); await rm(directory, { recursive: true });
});
const render = async ({ threadId = "child", working = false, key = "composer", onVoiceChat = () => {} } = {}) => runtime.act(async () => root.render(runtime.createElement(runtime.Composer, { key, bot, threadId, working, onVoiceChat })));
const textarea = () => host.querySelector("textarea");
const send = () => host.querySelector('[title="Send"]');
const attachments = () => [...host.querySelectorAll(".chat-pending-attachment")];
const click = async (element) => { assert.ok(element, "control exists"); await runtime.act(async () => element.click()); };
const type = async (value) => runtime.act(async () => {
  const element = textarea();
  element.dispatchEvent(new window.Event("pointerdown", { bubbles: true })); element.focus();
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(element, value);
  element.dispatchEvent(new window.Event("input", { bubbles: true }));
});
const choose = async (...files) => runtime.act(async () => {
  const input = host.querySelector('input[aria-label="Files"]');
  const transfer = new window.DataTransfer(); files.forEach((file) => transfer.items.add(file)); input.files = transfer.files;
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
});
const file = (name = "note.txt", type = "text/plain") => new window.File(["generic content"], name, { type });
const finishUpload = async (index = 0) => runtime.act(async () => uploads[index].resolve(Response.json({})));

const actions = () => host.querySelector('[aria-label="Composer actions"]');
const menuItems = () => [...host.querySelectorAll('[role="menuitem"]')].map((element) => element.textContent.trim());

test("an idle conversation offers voice chat in the menu alongside one-tap dictation", async () => {
  let calls = 0;
  await render({ threadId: bot.mainThreadId, onVoiceChat: () => { calls++; } });
  assert.ok(host.querySelector('[title="Start voice input"]'));
  await click(actions());
  await click([...host.querySelectorAll('[role="menuitem"]')].find(item => item.textContent.trim() === "Start voice chat"));
  assert.equal(calls, 1);
  assert.equal(menuItems().length, 0);
  await render({ threadId: bot.mainThreadId, working: true });
  await click(actions());
  assert.ok(!menuItems().includes("Start voice chat"));
});

test("the mobile writing row has no model controls and keeps the raw draft across remounts", async () => {
  await render();
  assert.equal(textarea().placeholder, "Ask Example");
  assert.equal(textarea().getAttribute("aria-label"), "Ask Example");
  assert.equal(textarea().getAttribute("rows"), "1");
  assert.equal(host.querySelector('.composer-controls [aria-label="Opus 5.5"]'), null);
  assert.ok(host.querySelector('[title="Start voice input"]'));
  assert.equal(host.querySelector('[title="Voice call"]'), null);
  await type("  Keep my draft\nwhile choosing  ");
  assert.equal(textarea().getAttribute("aria-label"), "Ask Example");
  await click(actions());
  assert.deepEqual(menuItems(), ["Choose File", "Take Photo", "Photo or Video", "Teach a task"]);
  await runtime.act(async () => window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  assert.equal(host.querySelector('[role="menu"]'), null);
  assert.equal(textarea().value, "  Keep my draft\nwhile choosing  ");
  assert.equal(sends.length, 0);
  await render({ key: "remount" });
  assert.equal(textarea().value, "  Keep my draft\nwhile choosing  ");
});

test("compact controls still send the draft and stop all thread work", async () => {
  await render(); await type("  Send this\nexact thought  "); await click(send());
  assert.equal(sends.length, 1);
  assert.equal(sends[0].command.threadId, "child");
  assert.equal(sends[0].command.text, "Send this\nexact thought");
  assert.equal(textarea().value, "");
  await runtime.act(async () => sends[0].resolve({ sequence: 1 }));
  await render({ working: true });
  const stop = host.querySelector('[title="Stop"]');
  assert.ok(stop); assert.equal(send(), null);
  await click(stop);
  assert.equal(typeof sends[1].command.commandId, "string");
  const { commandId: _id, ...stopCommand } = sends[1].command;
  assert.deepEqual(stopCommand, { type: "thread.stop", threadId: "child", stopDelegatedTasks: true });
  await runtime.act(async () => sends[1].resolve({ sequence: 2 }));
});

test("a wrapped draft stacks above the actions until it is cleared, without reordering controls", async () => {
  await render({ working: true });
  const row = () => host.querySelector(".composer-controls");
  const labels = () => [...row().querySelectorAll("button")].map((element) => element.getAttribute("aria-label") ?? element.getAttribute("title"));
  await type("One line");
  assert.equal(row().getAttribute("data-stacked"), "false");
  const order = labels();
  await type("One line\nand another");
  assert.equal(row().getAttribute("data-stacked"), "true");
  assert.deepEqual(labels(), order);
  // Shrinking back to one line keeps the layout still while typing; only an empty draft resets it.
  await type("One line");
  assert.equal(row().getAttribute("data-stacked"), "true");
  await type("");
  assert.equal(row().getAttribute("data-stacked"), "false");
});

test("soft wraps respond to width changes and stacking belongs to one draft", async () => {
  const original = window.ResizeObserver;
  let resize: (width: number) => void = () => assert.fail("missing width observer");
  class TestObserver extends original {
    callback;
    constructor(callback: ResizeObserverCallback) {
      super(callback);
      this.callback = callback;
    }
    observe(element: Element) {
      if (element === textarea()) resize = (width) => this.callback([{ target: element, contentRect: { width } } as ResizeObserverEntry], this);
    }
  };
  Object.defineProperty(window, "ResizeObserver", { configurable: true, value: TestObserver });
  try {
    await render();
    const el = textarea();
    const stacked = () => el.closest(".composer-controls").dataset.stacked;
    el.style.lineHeight = "22px";
    el.style.padding = "11px 6px";
    let height = 44;
    Object.defineProperty(el, "scrollHeight", { get: () => height });
    await type("Saved");
    await render({ threadId: bot.mainThreadId });
    await type("A draft that fits until Stop appears");
    assert.equal(stacked(), "false");
    height = 66;
    await runtime.act(async () => resize(120));
    assert.equal(stacked(), "true");
    height = 44;
    await render();
    assert.equal(el.value, "Saved");
    assert.equal(stacked(), "false");
    height = 88;
    await type("A single long pasted line that wraps over three rows");
    assert.equal(stacked(), "true");
    await runtime.act(async () => resizeWindow(1280, 900));
    assert.equal(stacked(), "false");
  } finally {
    Object.defineProperty(window, "ResizeObserver", { configurable: true, value: original });
  }
});

test("attachment removal is available without a hover and removes only that file", async () => {
  await render(); await type("Keep the text"); await choose(file("one.txt"), file("two.txt"));
  await finishUpload(0); await finishUpload(1);
  const remove = host.querySelector('[title="Remove one.txt"]');
  assert.ok(remove); assert.equal(remove.hidden, false);
  await click(remove);
  assert.equal(attachments().length, 1);
  assert.ok(attachments()[0].textContent.includes("two.txt"));
  assert.equal(textarea().value, "Keep the text");
});

test("switching threads keeps each draft with its own thread", async () => {
  await render(); await type("Child draft");
  await render({ threadId: bot.mainThreadId });
  assert.equal(textarea().value, "");
  await render(); assert.equal(textarea().value, "Child draft");
});

test("the mobile mic starts real dictation only on an explicit tap", async () => {
  const recognitions = [];
  (window as SpeechWindow).SpeechRecognition = class {
    declare started: boolean;
    constructor() { recognitions.push(this); }
    start() { this.started = true; }
  };
  await render(); await click(actions());
  assert.equal(recognitions.length, 0);
  await runtime.act(async () => window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await click(host.querySelector('[title="Start voice input"]'));
  assert.equal(recognitions.length, 1); assert.equal(recognitions[0].started, true);
  assert.equal(host.querySelector('[title="Start voice input"]').getAttribute("aria-pressed"), "true");
  await runtime.act(async () => {
    recognitions[0].onresult({ results: [[{ transcript: "A spoken draft" }]] });
    recognitions[0].onend();
  });
  assert.equal(textarea().value, "A spoken draft"); assert.ok(send());
  assert.equal(sends.length, 0, "dictation creates a draft without sending it");
});

// What /t3/api/voice/status answers (the supported shapes of T3Status in src/lib/t3Speech.ts).
type FakeSpeechStatus = { supported: boolean; state: string; model: string; languages?: string[] };
function fakeT3Speech({ status = { supported: true, state: "ready", model: "Fixture model", languages: ["en", "es"] }, text = "Hola mundo", statusGate = null }: { status?: FakeSpeechStatus; text?: string; statusGate?: Promise<void> | null } = {}) {
  const calls = [], tracks = [];
  Object.defineProperty(window.navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => {
    const track = { stopped: false, stop() { this.stopped = true; } };
    tracks.push(track);
    return { getTracks: () => [track] };
  } } });
  globalThis.MediaRecorder = class {
    state = "inactive"; mimeType = "audio/webm";
    declare ondataavailable: (event: { data: Blob }) => void; declare onstop: () => void;
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; this.ondataavailable({ data: new Blob([new Uint8Array(16)]) }); queueMicrotask(() => this.onstop()); }
  } as unknown as typeof MediaRecorder;
  window.AudioContext = class { async decodeAudioData() { return { duration: 1.5 }; } async close() {} } as unknown as typeof AudioContext;
  globalThis.OfflineAudioContext = class {
    frames: number; destination = {};
    constructor(channels, frames, rate) { calls.push({ offline: [channels, frames, rate] }); this.frames = frames; }
    createBufferSource() { return { connect() {}, start() {} }; }
    async startRendering() { const pcm = new Float32Array(this.frames).fill(0.25); pcm[0] = 1.2; pcm[1] = -1.3; return { getChannelData: () => pcm }; }
  } as unknown as typeof OfflineAudioContext;
  globalThis.fetch = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body });
    if (url === "/t3/api/voice/status") { await statusGate; return Response.json(status); }
    if (url === "/t3/api/voice/transcribe") return Response.json({ text });
    return new Response("{}", { status: 404 });
  };
  return { calls, tracks, restore() { Reflect.deleteProperty(window.navigator, "mediaDevices"); delete globalThis.MediaRecorder; delete window.AudioContext; delete globalThis.OfflineAudioContext; } };
}

test("without browser speech, a T3 Code that transcribes takes the dictation in the chosen language", async () => {
  const speech = fakeT3Speech();
  try {
    localStorage.setItem("bot.voice", JSON.stringify({ lang: "es-ES" }));
    runtime.useApp.setState({ runtimeFeatures: { ...runtime.useApp.getState().runtimeFeatures, voiceTranscription: true } });
    await render(); await type("Nota:");
    const mic = () => host.querySelector('.composer-dictate');
    await click(mic());
    assert.equal(mic().getAttribute("aria-pressed"), "true", "recording until the second tap");
    assert.equal(speech.tracks.length, 2, "the permission check and the recording each open the microphone");
    await click(mic());
    await runtime.act(async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.equal(textarea().value, "Nota: Hola mundo");
    assert.ok(speech.tracks.every((track) => track.stopped), "the microphone is released");
    assert.deepEqual(speech.calls.find((call) => call.offline).offline, [1, 24000, 16000], "1.5 s resampled to 16 kHz mono");
    const posted = speech.calls.find((call) => call.url === "/t3/api/voice/transcribe");
    const body = posted.body, length = new DataView(body.buffer).getUint32(0, true);
    assert.equal(JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length))).speechLanguage, "es");
    assert.equal(body.byteLength - 4 - length, 24000 * 4, "Float32 PCM follows the options");
    const pcm = new Float32Array(body.slice(4 + length).buffer);
    assert.deepEqual([pcm[0], pcm[1], pcm[2]], [1, -1, 0.25], "overshoot is clamped to the range T3 accepts");
    assert.equal(sends.length, 0, "dictation creates a draft without sending it");
    assert.equal(mic().getAttribute("aria-pressed"), "false");
  } finally { speech.restore(); }
});

test("taps during a slow T3 start open one recording, and leaving the chat releases it", async () => {
  const gate = deferred<void>();
  const speech = fakeT3Speech({ statusGate: gate.promise });
  try {
    runtime.useApp.setState({ runtimeFeatures: { ...runtime.useApp.getState().runtimeFeatures, voiceTranscription: true } });
    await render();
    const mic = host.querySelector('.composer-dictate');
    await click(mic); await click(mic); await click(mic);
    await runtime.act(async () => { gate.resolve(); for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.equal(speech.tracks.length, 2, "one permission check and one recording");
    assert.equal(host.querySelector('.composer-dictate').getAttribute("aria-pressed"), "true");
    await runtime.act(async () => root.unmount());
    assert.ok(speech.tracks.every((track) => track.stopped), "unmounting stops the microphone");
    root = runtime.createRoot(host);
  } finally { speech.restore(); }
});

test("leaving the chat while T3 dictation is starting never leaves the microphone on", async () => {
  const gate = deferred<void>();
  const speech = fakeT3Speech({ statusGate: gate.promise });
  try {
    runtime.useApp.setState({ runtimeFeatures: { ...runtime.useApp.getState().runtimeFeatures, voiceTranscription: true } });
    await render();
    await click(host.querySelector('.composer-dictate'));
    await runtime.act(async () => root.unmount());
    await runtime.act(async () => { gate.resolve(); for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.ok(speech.calls.some((call) => call.url === "/t3/api/voice/status"), "T3 status check ran before unmount");
    assert.equal(speech.tracks.length, 0, "unmounting before status resolves never opens the microphone");
    root = runtime.createRoot(host);
  } finally { speech.restore(); }
});

test("leaving the chat while T3 recording getUserMedia is in flight cancels the recording track", async () => {
  const speech = fakeT3Speech();
  const recGate = deferred<any>();
  let micCalls = 0;
  Object.defineProperty(window.navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: () => {
        micCalls += 1;
        const track = { stopped: false, stop() { this.stopped = true; } };
        speech.tracks.push(track);
        const stream = { getTracks: () => [track] };
        if (micCalls === 1) return Promise.resolve(stream);
        return recGate.promise.then(() => stream);
      },
    },
  });
  try {
    runtime.useApp.setState({ runtimeFeatures: { ...runtime.useApp.getState().runtimeFeatures, voiceTranscription: true } });
    await render();
    await click(host.querySelector('.composer-dictate'));
    await runtime.act(async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.equal(micCalls, 2, "recording getUserMedia is in flight");
    await runtime.act(async () => root.unmount());
    await runtime.act(async () => { recGate.resolve(); for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.ok(speech.tracks.length === 2 && speech.tracks.every((track) => track.stopped), "recording track opened after unmount is cancelled");
    root = runtime.createRoot(host);
  } finally { speech.restore(); }
});

test("browser dictation doesn't start if the chat closes while the microphone is being granted", async () => {
  const grant = deferred();
  Object.defineProperty(window.navigator, "mediaDevices", { configurable: true, value: { getUserMedia: () => grant.promise } });
  const recognitions = [];
  (window as SpeechWindow).SpeechRecognition = class { declare started: boolean; constructor() { recognitions.push(this); } start() { this.started = true; } };
  try {
    await render();
    await click(host.querySelector('.composer-dictate'));
    await runtime.act(async () => root.unmount());
    await runtime.act(async () => { grant.resolve({ getTracks: () => [] }); await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.equal(recognitions.length, 0);
    root = runtime.createRoot(host);
  } finally { Reflect.deleteProperty(window.navigator, "mediaDevices"); }
});

test("a T3 Code without a speech model leaves the browser's dictation in place", async () => {
  const speech = fakeT3Speech({ status: { supported: true, state: "missing-model", model: "None" } });
  const recognitions = [];
  (window as SpeechWindow).SpeechRecognition = class { declare started: boolean; constructor() { recognitions.push(this); } start() { this.started = true; } };
  try {
    localStorage.setItem("bot.voice", JSON.stringify({ t3: true }));
    runtime.useApp.setState({ runtimeFeatures: { ...runtime.useApp.getState().runtimeFeatures, voiceTranscription: true } });
    await render();
    await click(host.querySelector('.composer-dictate'));
    assert.equal(recognitions.length, 1); assert.equal(recognitions[0].started, true);
    assert.equal(speech.calls.some((call) => call.url === "/t3/api/voice/transcribe"), false);
  } finally { speech.restore(); }
});

test("desktop has no model controls in the writing row either", async () => {
  window.happyDOM.setWindowSize({ width: 1200, height: 900 });
  await render({ key: "desktop", threadId: bot.mainThreadId });
  assert.equal(host.querySelector('.composer-controls [aria-label="Opus 5.5"]'), null);
  assert.equal(host.querySelector('.composer-controls [aria-label="Effort: Medium"]'), null);
  await click(actions());
  assert.deepEqual(menuItems(), ["Attach files", "Start voice chat", "Teach a task"]);
});

async function mountTranscript(view: "Chat" | "RoomView") {
  runtime.t3.stream = () => ({ cancel() {}, done: Promise.resolve() });
  const room = {
    id: "team", name: "Team", members: [], turns: [],
    settings: { mode: "panel", lead: "", defaultResponder: "everyone", mentionPolicy: "anywhere" },
  };
  if (view === "RoomView") runtime.useApp.setState({ roomView: room });
  else {
    const child = { ...runtime.useApp.getState().threads.child, title: "Chat", lineage: { parentThreadId: bot.mainThreadId } };
    runtime.useApp.setState({ threads: { child }, threadData: { child: { loaded: true, items: {}, requests: {}, runs: {} } } });
  }
  const props = view === "Chat" ? { bot, threadId: "child" } : { roomId: room.id };
  await runtime.act(async () => root.render(runtime.createElement(runtime[view], props)));
  const input = host.querySelector(".composer-controls textarea");
  const scroller = host.querySelector(".chat-scroller");
  scroller.getBoundingClientRect = () => new window.DOMRect(0, 50, 390, 450);
  const messages = scroller.querySelector(".chat-messages");
  await runtime.act(async () => {
    input.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
    input.focus();
    input.click();
  });
  assert.ok(document.activeElement === input && !input.readOnly);
  return { input, messages };
}

test("Room Markdown export participates in the responsive header actions row", async () => {
  await mountTranscript("RoomView");
  const header = host.querySelector(".chat-header");
  const exportButton = header.querySelector('button[aria-label="Export Room as Markdown"]');
  assert.ok(exportButton, "the Room export button exists");
  const actions = exportButton.closest(".chat-header-actions");
  assert.ok(actions, "the button uses the existing responsive header actions wrapper");
  assert.equal(actions.parentElement, header);
  assert.ok(exportButton.classList.contains("chat-actions"), "the button uses the mobile tap-target styling");
  assert.ok(!exportButton.classList.contains("absolute"), "the button must not float over the Room title on mobile");
});

function touch(target: Element, phase: string, y: number, x = 120, fingers = 1) {
  const points = Array.from({ length: fingers }, (_, identifier) => ({ identifier, clientX: x, clientY: y }));
  const event = Object.assign(new window.Event("touch" + phase, { bubbles: true, cancelable: true }), {
    touches: phase === "end" || phase === "cancel" ? [] : points, changedTouches: points,
  });
  target.dispatchEvent(event);
  assert.equal(event.defaultPrevented, false, "native touch handling stays available");
}

for (const view of ["Chat", "RoomView"] as const) {
  test(view + " dismisses as a downward drag crosses the transcript edge and restores tap-only focus", async () => {
    const { input, messages } = await mountTranscript(view);
    await type("keep my draft");
    await runtime.act(async () => {
      touch(messages, "start", 350);
      touch(messages, "move", 490);
      assert.ok(document.activeElement === input);
      touch(messages, "move", 510);
      assert.ok(document.activeElement !== input);
      touch(messages, "end", 520);
    });
    assert.equal(input.value, "keep my draft");
    assert.ok(input.readOnly);
    await runtime.act(async () => input.focus());
    assert.ok(document.activeElement !== input, "restoring focus cannot reopen the keyboard");
    await click(input);
    assert.ok(document.activeElement === input && !input.readOnly);
  });

  test(view + " keeps focus on reading scrolls, horizontal drags, cancellations, fling-stop taps and multi-touch", async () => {
    const { input, messages } = await mountTranscript(view);
    const scroller = messages.closest(".chat-scroller")!;
    await runtime.act(async () => {
      for (const [start, move, end, x] of [[450, 180, 180, 120], [330, 380, 380, 120],
        [350, 400, 350, 120], [490, 505, 505, 120], [440, 520, 520, 300], [500, 540, 540, 120]]) {
        touch(messages, "start", start);
        touch(messages, "move", move, x);
        touch(messages, "end", end, x);
        assert.ok(document.activeElement === input);
      }
      touch(messages, "start", 320);
      touch(messages, "cancel", 320);
      touch(messages, "end", 320);
      touch(messages, "start", 350);
      touch(messages, "move", 520, 120, 2);
      touch(messages, "end", 520);
      // Scrolling between touchstart and touchend (even at most 8px movement) invalidates tap dismiss.
      // Run before the fling-stop scroll so touchstart begins with canTap === true.
      touch(messages, "start", 220);
      touch(messages, "move", 214);
      scroller.dispatchEvent(new window.Event("scroll", { bubbles: false }));
      touch(messages, "end", 214);
      assert.ok(document.activeElement === input);
      // Tapping immediately after a scroll event (stopping an iOS momentum fling) keeps focus.
      scroller.dispatchEvent(new window.Event("scroll", { bubbles: false }));
      touch(messages, "start", 220);
      touch(messages, "end", 220);
    });
    assert.ok(document.activeElement === input);
    // A deliberate downward swipe crossing into the composer still dismisses right after scroll.
    await runtime.act(async () => {
      scroller.dispatchEvent(new window.Event("scroll", { bubbles: false }));
      touch(messages, "start", 360);
      touch(messages, "move", 510);
      touch(messages, "end", 515);
    });
    assert.ok(document.activeElement !== input && input.readOnly);
  });

  test(view + " dismisses on a plain tap but leaves controls and text selection alone", async () => {
    const { input, messages } = await mountTranscript(view);
    const entry = document.createElement("div");
    entry.tabIndex = -1;
    entry.innerHTML = '<button class="code-copy-button"><span>Copy</span></button><a href="#">Link</a>' +
      '<details><summary>Open</summary></details><div data-card-type="approval">Card</div>' +
      '<input><textarea></textarea><div role="button">Action</div><p>Plain text</p>';
    messages.append(entry);
    const plain = entry.querySelector("p");
    await runtime.act(async () => {
      for (const target of entry.querySelectorAll("span,a,summary,[data-card-type],input,textarea,[role=button]")) {
        touch(target, "start", 200);
        touch(target, "end", 200);
        assert.ok(document.activeElement === input, target.outerHTML);
      }
      const selection = window.getSelection();
      touch(plain, "start", 200);
      selection.selectAllChildren(plain);
      touch(plain, "end", 200);
      assert.ok(document.activeElement === input);
      touch(plain, "start", 200);
      selection.removeAllRanges();
      touch(plain, "end", 200);
      assert.ok(document.activeElement === input);
      touch(plain, "start", 200);
      touch(plain, "end", 202);
    });
    assert.ok(document.activeElement !== input && input.readOnly);
  });

  test(view + " leaves desktop focus alone on tap and downward swipe", async () => {
    resizeWindow(1280, 900);
    const { input, messages } = await mountTranscript(view);
    await runtime.act(async () => {
      touch(messages, "start", 200);
      touch(messages, "end", 200);
      touch(messages, "start", 400);
      touch(messages, "move", 530);
      touch(messages, "end", 530);
    });
    assert.ok(document.activeElement === input && !input.readOnly);
  });
}

test("RoomView mention chip removal keeps editable focus on mobile and desktop-to-mobile resize never leaves focused readOnly", async () => {
  const { input } = await mountTranscript("RoomView");
  await type("@everyone hello");
  const chip = ([...host.querySelectorAll("button")] as HTMLButtonElement[]).find((btn) => /everyone/i.test(btn.getAttribute("aria-label") ?? "") || /everyone/i.test(btn.textContent ?? ""));
  assert.ok(chip, "mention chip renders");
  await runtime.act(async () => {
    chip.focus();
    chip.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  assert.ok(document.activeElement === input && !input.readOnly, "removing mention chip restores editable focus on mobile");

  // Desktop typing followed by resize to mobile must not leave textarea focused and readOnly.
  await runtime.act(async () => { resizeWindow(1280, 900); });
  await runtime.act(async () => { input.focus(); });
  assert.ok(document.activeElement === input && !input.readOnly);
  await runtime.act(async () => { resizeWindow(390, 844); });
  assert.ok(document.activeElement !== input || !input.readOnly, "resizing desktop to mobile never leaves focused readOnly");
});

test("full Chat keeps ordinary input and Stop while waiting, after acknowledgement, and during generation", async () => {
  runtime.t3.stream = () => ({ cancel() {}, done: Promise.resolve() });
  const shell = {
    ...runtime.useApp.getState().threads.child, title: "Example task", status: "waiting",
    lineage: { parentThreadId: bot.mainThreadId, rootThreadId: bot.mainThreadId, relationshipToParent: "subagent" },
    pendingRuntimeRequest: { id: "question", kind: "user_input", blocking: true },
  };
  const run = { id: "active-run", ordinal: 1, status: "waiting", requestedAt: "2026-01-01T00:00:00Z", modelSelection: shell.modelSelection };
  const data = { loaded: true, items: {}, requests: { question: { id: "question", kind: "user_input", status: "pending" } }, runs: { [run.id]: run } };
  runtime.useApp.setState({ threads: { child: shell }, threadData: { child: data } });
  await runtime.act(async () => root.render(runtime.createElement(runtime.Chat, { bot, threadId: "child" })));
  assert.equal(Boolean(host.querySelector('[title="Stop"]')), true, "waiting work remains stoppable");
  assert.ok(host.querySelector('[title="Start voice input"]'));
  await type("A message while the question is pending"); await click(send());
  assert.equal(sends.length, 1); assert.equal(sends[0].command.threadId, "child");
  assert.equal(sends[0].command.text, "A message while the question is pending");
  await runtime.act(async () => sends[0].resolve({ sequence: 1 }));
  assert.equal(Boolean(host.querySelector('[title="Stop"]')), true, "send acknowledgement does not complete waiting work");
  await runtime.act(async () => runtime.useApp.setState({
    threads: { child: { ...shell, pendingRuntimeRequest: null, status: "running" } },
    threadData: { child: { ...data, requests: {}, runs: { [run.id]: { ...run, status: "running" } } } },
  }));
  assert.ok(host.querySelector('[title="Stop"]'), "active generation remains interruptible");
  assert.ok(host.querySelector('[title="Start voice input"]'), "dictation stays available, as in the native composer");
  await click(host.querySelector('[title="Stop"]'));
  assert.equal(typeof sends[1].command.commandId, "string");
  const { commandId: _id, ...stopCommand } = sends[1].command;
  assert.deepEqual(stopCommand, { type: "thread.stop", threadId: "child", stopDelegatedTasks: true });
  await runtime.act(async () => sends[1].resolve({ sequence: 2 }));
  await runtime.act(async () => runtime.useApp.setState({ threadData: { child: { ...data, requests: {}, runs: { [run.id]: run } } } }));
  assert.ok(host.querySelector('[title="Stop"]'), "a waiting run without a human request remains active");
});

test("sending while working steers with no queue control and retains the draft through retry", async () => {
  await render({ working: true }); await type("Queue this small request");
  assert.equal([...host.querySelectorAll("button")].some(button => button.textContent === "Queue message"), false);
  assert.doesNotMatch(host.textContent, /Send to steer, or/);
  await click(send());
  assert.equal(sends.length, 1);
  assert.equal(sends[0].command.type, "message.dispatch");
  assert.equal(sends[0].command.deliveryIntent, "steer");
  assert.equal(textarea().value, "");
  await runtime.act(async () => sends[0].reject(new Error("connection lost")));
  assert.equal(textarea().value, "Queue this small request");
  await click(send());
  assert.equal(sends[1].command.commandId, sends[0].command.commandId);
  assert.equal(sends[1].command.messageId, sends[0].command.messageId);
  await runtime.act(async () => sends[1].resolve({ sequence: 2 }));
  assert.equal(textarea().value, "");
});

test("goal commands use separate turns even when the regular composer would Steer", async () => {
  await render({ working: true }); await type("/goal A small objective"); await click(send());
  assert.equal(sends[0].command.deliveryIntent, "auto");
  assert.equal(sends[0].command.dispatchMode.type, "queue_after_active");
  assert.equal(sends[0].command.text, "/goal A small objective");
  await runtime.act(async () => sends[0].resolve({ sequence: 1 }));
  assert.equal(textarea().value, "");
});

test("mobile Enter key does not submit, while Ctrl+Enter or desktop Enter submits", async () => {
  await render();
  await type("Mobile draft text");
  await runtime.act(async () => {
    textarea().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  assert.equal(sends.length, 0, "mobile Enter does not send");

  await runtime.act(async () => {
    textarea().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
  });
  assert.equal(sends.length, 1, "Ctrl+Enter sends the message");
  assert.equal(sends[0].command.text, "Mobile draft text");
  await runtime.act(async () => sends[0].resolve({ sequence: 1 }));
  assert.equal(textarea().value, "");

  // Desktop Enter behavior
  window.happyDOM.setWindowSize({ width: 1200, height: 900 });
  await render({ key: "desktop" });
  await type("Desktop draft text");
  await runtime.act(async () => {
    textarea().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
  });
  assert.equal(sends.length, 1, "Shift+Enter does not send");

  await runtime.act(async () => {
    textarea().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  assert.equal(sends.length, 2, "desktop Enter sends");
  assert.equal(sends[1].command.text, "Desktop draft text");
  await runtime.act(async () => sends[1].resolve({ sequence: 2 }));
  assert.equal(textarea().value, "");
});

test("a new line in a list item continues the list: Enter on mobile, Shift+Enter on desktop", async () => {
  const enter = (shiftKey = false) => runtime.act(async () => {
    textarea().selectionStart = textarea().selectionEnd = textarea().value.length;
    textarea().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", shiftKey, bubbles: true, cancelable: true }));
  });
  await render();
  await type("- milk");
  await enter();
  assert.equal(textarea().value, "- milk\n- ");
  await enter();
  assert.equal(textarea().value, "- milk\n", "Enter on an empty item ends the list");
  assert.equal(sends.length, 0);

  window.happyDOM.setWindowSize({ width: 1200, height: 900 });
  await render({ key: "desktop-lists" });
  await type("1. First step");
  await enter(true);
  assert.equal(textarea().value, "1. First step\n2. ");
  await type("1. First step\n2. Second");
  await enter();
  assert.equal(sends.length, 1, "plain Enter still sends on desktop");
  assert.equal(sends[0].command.text, "1. First step\n2. Second", "the message is the Markdown as typed");
  await runtime.act(async () => sends[0].resolve({ sequence: 1 }));
});

test("Android Back without change or cancel gives the next attachment attempt a fresh input", async () => {
  await render();
  const findInput = (label: string) => host.querySelector(`input[aria-label="${label}"]`);
  const menuItem = (label: string) => [...host.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent.trim() === label);
  for (const [action, label, name, mime] of [
    ["Choose File", "Files", "report.txt", "text/plain"],
    ["Photo or Video", "Photo library", "photo.png", "image/png"],
    ["Take Photo", "Take photo", "camera.jpg", "image/jpeg"],
  ]) {
    const before = uploads.length;
    await click(actions());
    const pending = findInput(label);
    const otherLabel = label === "Files" ? "Photo library" : "Files";
    const untouched = findInput(otherLabel);
    await click(menuItem(action));
    // The native picker closes without delivering any DOM event. Only reopening + ends the wait.
    assert.equal(findInput(label), pending);
    await click(actions());
    const fresh = findInput(label);
    assert.notEqual(fresh, pending, action);
    assert.equal(findInput(otherLabel), untouched);
    assert.equal(uploads.length, before);
    // A fresh id as well as a fresh element: nothing the browser already answered can answer this.
    assert.notEqual(fresh.id, pending.id, action);
    let activated = false;
    let appClicked = 0;
    fresh.addEventListener("click", () => { activated = true; });
    fresh.click = () => { appClicked += 1; };
    await click(menuItem(action));
    assert.ok(activated, `${action} reaches the input itself`);
    assert.equal(appClicked, 0, `${action} does not depend on a scripted click`);
    await runtime.act(async () => {
      const transfer = new window.DataTransfer();
      transfer.items.add(file(name, mime));
      fresh.files = transfer.files;
      fresh.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    await finishUpload(before);
    assert.equal(attachments().length, before + 1);
  }
});

test("attachment rows label their own input, and pickers remount after every pick and cancel", async () => {
  await render();
  const findInput = (label: string) => host.querySelector(`input[aria-label="${label}"]`);
  const row = (label: string) => [...host.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.trim() === label);
  const linked = (action: string, label: string) => {
    const input = findInput(label);
    assert.equal(row(action).tagName, "LABEL", `${action} is a label`);
    assert.equal(row(action).getAttribute("for"), input.id, `${action} labels the live input`);
    return input;
  };

  // Visually hidden (sr-only), never display:none (hidden), for Android Chrome standalone PWAs.
  for (const label of ["Files", "Take photo", "Photo library"]) {
    const input = findInput(label);
    assert.ok(input, `${label} input exists`);
    assert.equal(input.hidden, false, `${label} input must not use hidden`);
    assert.equal(input.hasAttribute("hidden"), false, `${label} input must not have hidden attribute`);
    assert.equal(input.classList.contains("sr-only"), true, `${label} input uses sr-only`);
  }

  // Each picker row labels the live input, so the tap is the browser's own activation of that input
  // rather than a scripted click() the standalone Android app may no longer honour.
  await click(actions());
  const firstFilesInput = linked("Choose File", "Files");
  linked("Take Photo", "Take photo");
  linked("Photo or Video", "Photo library");
  let connectedDuringClick = false;
  let appClicks = 0;
  firstFilesInput.addEventListener("click", () => { connectedDuringClick = firstFilesInput.isConnected; });
  firstFilesInput.click = () => { appClicks += 1; };
  await click(row("Choose File"));
  assert.equal(appClicks, 0, "the tap does not depend on the app calling click()");
  assert.equal(connectedDuringClick, true, "the input is still in the document when the browser answers the tap");
  assert.equal(host.querySelector('[role="menu"]'), null, "menu closes after triggering picker");

  // Picking a file attaches it and remounts a fresh <input type="file"> with a fresh id.
  await choose(file("first.txt"));
  await finishUpload(0);
  const secondFilesInput = findInput("Files");
  assert.notEqual(secondFilesInput, firstFilesInput, "Files input remounts after change");
  assert.notEqual(secondFilesInput.id, firstFilesInput.id, "the remount is a new id as well");
  assert.equal(secondFilesInput.hasAttribute("hidden"), false);

  // Opening the menu again points the row at the new input, and a second pick succeeds and remounts again.
  await click(actions());
  assert.equal(row("Choose File").getAttribute("for"), findInput("Files").id, "the row follows the new input");
  let secondActivated = false;
  findInput("Files").addEventListener("click", () => { secondActivated = true; });
  await click(row("Choose File"));
  assert.equal(secondActivated, true);
  await choose(file("second.txt"));
  await finishUpload(1);
  assert.equal(attachments().length, 2);
  const thirdFilesInput = findInput("Files");
  assert.notEqual(thirdFilesInput.id, secondFilesInput.id, "Files input remounts after repeated change");

  // Cancelling Photo or Video remounts the input without attaching anything, and a subsequent pick works.
  await click(actions());
  const firstLibraryInput = linked("Photo or Video", "Photo library");
  await click(row("Photo or Video"));
  await runtime.act(async () => {
    firstLibraryInput.dispatchEvent(new window.Event("cancel", { bubbles: false }));
  });
  assert.equal(attachments().length, 2, "cancel attaches no files");
  const secondLibraryInput = findInput("Photo library");
  assert.notEqual(secondLibraryInput, firstLibraryInput, "Photo library input remounts after cancel");

  await click(actions());
  let secondLibraryActivated = false;
  secondLibraryInput.addEventListener("click", () => { secondLibraryActivated = true; });
  await click(row("Photo or Video"));
  assert.equal(secondLibraryActivated, true);
  await runtime.act(async () => {
    const transfer = new window.DataTransfer();
    transfer.items.add(file("photo.png", "image/png"));
    secondLibraryInput.files = transfer.files;
    secondLibraryInput.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  await finishUpload(2);
  assert.equal(attachments().length, 3);
  assert.notEqual(findInput("Photo library"), secondLibraryInput, "Photo library input remounts after pick following cancel");
});

test("a focused picker row opens its picker from the keyboard, and action rows run their own button", async () => {
  await render();
  const row = (label: string) => [...host.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.trim() === label);
  const press = async (element, key: string) => runtime.act(async () => {
    element.focus();
    element.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  const pickers = () => ["Files", "Take photo", "Photo library"].map((label) => host.querySelector(`input[aria-label="${label}"]`));
  let activated = 0;
  for (const input of pickers()) input.addEventListener("click", () => { activated += 1; });

  await click(actions());
  assert.equal(document.activeElement, row("Choose File"), "the menu focuses its first row");
  await press(row("Choose File"), "Enter");
  assert.equal(activated, 1, "Enter asks the same input the row labels");
  assert.equal(host.querySelector('[role="menu"]'), null, "the menu closes after the keyboard request");

  await click(actions());
  assert.equal(document.activeElement, row("Choose File"), "reopening starts again at the first row");
  await press(row("Photo or Video"), " ");
  assert.equal(activated, 2, "Space reaches the photo library input, not the row's position in the file input");

  await click(actions());
  await press(row("Teach a task"), "Enter");
  assert.equal(activated, 2, "a screen action row is not a picker");
  assert.equal(host.querySelector('[role="menu"]'), null, "and it runs its own button instead");
});

test("resizing from mobile to wide or updating drafts while a modal stays open never steals focus behind the dialog", async () => {
  await render({ threadId: "child" });
  assert.equal(textarea().readOnly, true);

  // Open a modal dialog (e.g. full-screen ComputerOverlay) and focus a control inside it.
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  const modalButton = document.createElement("button");
  modalButton.textContent = "Back to conversation";
  dialog.append(modalButton);
  document.body.append(dialog);
  modalButton.focus();
  assert.equal(document.activeElement, modalButton);

  // Resize live from mobile (390px) to wide (1280px) while the modal remains open.
  await runtime.act(async () => { resizeWindow(1280, 900); });
  assert.equal(textarea().readOnly, false, "desktop readOnly unlocks cleanly");
  assert.equal(document.activeElement, modalButton, "focus.onEntry on resize does not steal focus behind the modal");

  // Updating the active draft (thread switch) behind the open modal must also leave focus inside the modal.
  await render({ threadId: bot.mainThreadId });
  assert.equal(document.activeElement, modalButton, "draft update behind a DOM modal does not steal focus");

  // Store-backed dialog (even before its lazy modal mounts in the DOM) also blocks composer focus on draft change.
  dialog.remove();
  const outsideButton = document.createElement("button");
  document.body.append(outsideButton);
  outsideButton.focus();
  runtime.useApp.setState({ dialog: { kind: "computer", slug: bot.slug } });
  await render({ threadId: "child" });
  assert.equal(document.activeElement, outsideButton, "store dialog blocks focus on draft updates");

  // Once the modal is closed, normal desktop thread entry focuses the composer again.
  runtime.useApp.setState({ dialog: null });
  await render({ threadId: bot.mainThreadId });
  assert.equal(document.activeElement, textarea(), "desktop entry focuses the composer once no modal is open");
});

const waitMs = (ms: number) => runtime.act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

function stubUserAgent(userAgent: string, maxTouchPoints = 0) {
  const uaDesc = Object.getOwnPropertyDescriptor(window.navigator, "userAgent");
  const touchDesc = Object.getOwnPropertyDescriptor(window.navigator, "maxTouchPoints");
  Object.defineProperty(window.navigator, "userAgent", { configurable: true, value: userAgent });
  Object.defineProperty(window.navigator, "maxTouchPoints", { configurable: true, value: maxTouchPoints });
  return () => {
    if (uaDesc) Object.defineProperty(window.navigator, "userAgent", uaDesc);
    else Reflect.deleteProperty(window.navigator, "userAgent");
    if (touchDesc) Object.defineProperty(window.navigator, "maxTouchPoints", touchDesc);
    else Reflect.deleteProperty(window.navigator, "maxTouchPoints");
  };
}

test("browser dictation auto-restarts across premature onend, preserves text without duplication, and stops cleanly on explicit Stop", async () => {
  const recognitions = [];
  const infoLogs = [];
  const debugLogs = [];
  const originalInfo = console.info;
  const originalDebug = console.debug;
  console.info = (...args) => infoLogs.push(args);
  console.debug = (...args) => debugLogs.push(args);
  (window as SpeechWindow).SpeechRecognition = class {
    continuous = false;
    interimResults = false;
    lang = "";
    started = false;
    stopped = false;
    aborted = false;
    declare onresult: (ev: any) => void;
    declare onerror: (ev: any) => void;
    declare onend: () => void;
    constructor() { recognitions.push(this); }
    start() { this.started = true; }
    stop() { this.stopped = true; }
    abort() { this.aborted = true; }
  };
  try {
    await render();
    await type("Draft:");
    const mic = () => host.querySelector('.composer-dictate');
    await click(mic());
    assert.equal(recognitions.length, 1);
    assert.equal(recognitions[0].continuous, true);
    assert.equal(mic().getAttribute("aria-pressed"), "true");

    // Segment 1 produces text and ends prematurely (simulating iOS Safari ~1-2s onend)
    await runtime.act(async () => {
      recognitions[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: "first sentence" } }] });
      recognitions[0].onend();
    });
    assert.equal(textarea().value, "Draft: first sentence");
    assert.equal(mic().getAttribute("aria-pressed"), "true", "stays listening across premature onend");

    await waitMs(220);
    assert.equal(recognitions.length, 2, "auto-restarted a fresh SpeechRecognition instance");
    assert.equal(recognitions[1].started, true);

    // Segment 2 has fresh ev.results starting at index 0; previously spoken text is preserved without duplication
    await runtime.act(async () => {
      recognitions[1].onresult({ resultIndex: 0, results: [{ isFinal: false, 0: { transcript: "second" } }] });
      recognitions[1].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: "second sentence" } }] });
    });
    assert.equal(textarea().value, "Draft: first sentence second sentence");

    // Explicit Stop tap enters brief flushing state (blocking immediate restart), preserves final words before onend, and ends cleanly
    await click(mic());
    assert.equal(mic().getAttribute("aria-pressed"), "false");
    assert.equal(mic().getAttribute("aria-busy"), "true", "mic shows flushing state until final result arrives");
    assert.equal(mic().disabled, true, "tapping Mic again during Stop flush cannot abort and drop trailing words");
    assert.equal(recognitions[1].stopped, true);
    await click(mic());
    assert.equal(recognitions[1].aborted, false, "second tap during Stop flush does not abort the flushing recognizer");
    await runtime.act(async () => {
      recognitions[1].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: "second sentence finalized" } }] });
      recognitions[1].onend();
    });
    assert.equal(mic().getAttribute("aria-busy"), "false");
    assert.equal(mic().disabled, false);
    await waitMs(250);
    assert.equal(recognitions.length, 2, "no restart after explicit Stop");
    assert.equal(textarea().value, "Draft: first sentence second sentence finalized");

    const selectLog = infoLogs.find((entry) => entry[0] === "[dictation]" && entry[1] === "select");
    const endLog = infoLogs.find((entry) => entry[0] === "[dictation]" && entry[1] === "end");
    const restartLog = debugLogs.find((entry) => entry[0] === "[dictation]" && entry[1] === "restart");
    assert.ok(selectLog, "logged engine selection");
    assert.equal(selectLog[2].engine, "browser");
    assert.ok(restartLog, "logged auto-restart");
    assert.equal(restartLog[2].restartCount, 1);
    assert.ok(endLog, "logged final end reason");
    assert.equal(endLog[2].reason, "user-stop");
    assert.equal(endLog[2].restartCount, 1);
    assert.equal(typeof endLog[2].durationMs, "number");
  } finally {
    console.info = originalInfo;
    console.debug = originalDebug;
  }
});

test("typing or sending while listening aborts dictation without overwriting user edits or restarting", async () => {
  const recognitions = [];
  (window as SpeechWindow).SpeechRecognition = class {
    continuous = false;
    aborted = false;
    declare onresult: (ev: any) => void;
    declare onend: () => void;
    constructor() { recognitions.push(this); }
    start() {}
    abort() { this.aborted = true; }
  };
  await render();
  const mic = () => host.querySelector('.composer-dictate');
  await click(mic());
  assert.equal(recognitions.length, 1);
  await runtime.act(async () => {
    recognitions[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: "spoken words" } }] });
  });
  assert.equal(textarea().value, "spoken words");

  // User edits the draft while listening -> aborts immediately and preserves user edit
  await type("spoken words + manual edit");
  assert.equal(mic().getAttribute("aria-pressed"), "false");
  assert.equal(recognitions[0].aborted, true);
  assert.equal(textarea().value, "spoken words + manual edit");
  await waitMs(220);
  assert.equal(recognitions.length, 1, "does not restart after user edit");

  // Start again, dictate, then hit Send while listening -> aborts without refilling cleared draft
  await click(mic());
  assert.equal(recognitions.length, 2);
  await runtime.act(async () => {
    recognitions[1].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: "more" } }] });
  });
  assert.equal(textarea().value, "spoken words + manual edit more");
  await click(send());
  assert.equal(sends.length, 1);
  assert.equal(sends[0].command.text, "spoken words + manual edit more");
  assert.equal(textarea().value, "");
  assert.equal(mic().getAttribute("aria-pressed"), "false");
  assert.equal(recognitions[1].aborted, true);
  await waitMs(220);
  assert.equal(recognitions.length, 2, "does not restart after sending");
  assert.equal(textarea().value, "");
  await runtime.act(async () => sends[0].resolve({ sequence: 1 }));
});

test("switching threads while listening aborts dictation without restarting or writing into the new thread", async () => {
  const recognitions = [];
  (window as SpeechWindow).SpeechRecognition = class {
    aborted = false;
    declare onresult: (ev: any) => void;
    declare onend: () => void;
    constructor() { recognitions.push(this); }
    start() {}
    abort() { this.aborted = true; }
  };
  await render({ threadId: "child" });
  const mic = () => host.querySelector('.composer-dictate');
  await click(mic());
  assert.equal(recognitions.length, 1);
  await runtime.act(async () => {
    recognitions[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: "child note" } }] });
  });
  assert.equal(textarea().value, "child note");

  await render({ threadId: bot.mainThreadId });
  assert.equal(recognitions[0].aborted, true, "switching threads aborts active dictation");
  assert.equal(mic().getAttribute("aria-pressed"), "false");
  assert.equal(textarea().value, "", "new thread draft stays clean");
  await waitMs(220);
  assert.equal(recognitions.length, 1, "does not restart after switching threads");
});

test("fatal speech errors stop immediately with a clear toast and never restart", async () => {
  for (const [code, pattern] of [
    ["not-allowed", /allow microphone access/i],
    ["service-not-allowed", /isn't allowed/i],
    ["audio-capture", /microphone isn't available/i],
  ] as const) {
    const recognitions = [];
    (window as SpeechWindow).SpeechRecognition = class {
      aborted = false;
      declare onerror: (ev: any) => void;
      declare onend: () => void;
      constructor() { recognitions.push(this); }
      start() {}
      abort() { this.aborted = true; }
    };
    runtime.useApp.setState({ toast: null });
    await render();
    const mic = () => host.querySelector('.composer-dictate');
    await click(mic());
    assert.equal(recognitions.length, 1);
    await runtime.act(async () => {
      recognitions[0].onerror({ error: code });
      recognitions[0].onend?.();
    });
    assert.equal(mic().getAttribute("aria-pressed"), "false", `${code} stops listening`);
    assert.match(runtime.useApp.getState().toast ?? "", pattern, `${code} shows a clear toast`);
    await waitMs(220);
    assert.equal(recognitions.length, 1, `${code} does not restart`);
  }
});

test("quick-end loop guard stops cleanly after repeated immediate empty onend events", async () => {
  const recognitions = [];
  (window as SpeechWindow).SpeechRecognition = class {
    declare onend: () => void;
    constructor() { recognitions.push(this); }
    start() {}
    abort() {}
  };
  runtime.useApp.setState({ toast: null });
  await render();
  const mic = () => host.querySelector('.composer-dictate');
  await click(mic());
  assert.equal(recognitions.length, 1);

  // Trigger 4 immediate empty onend events with backoff waits (200ms, 400ms, 600ms)
  for (let attempt = 0; attempt < 4; attempt++) {
    await runtime.act(async () => { recognitions.at(-1).onend(); });
    if (attempt < 3) {
      assert.equal(mic().getAttribute("aria-pressed"), "true");
      await waitMs((attempt + 1) * 200 + 40);
      assert.equal(recognitions.length, attempt + 2);
    }
  }
  assert.equal(mic().getAttribute("aria-pressed"), "false", "stops cleanly at quick-end limit");
  assert.match(runtime.useApp.getState().toast ?? "", /isn't responding/i);
  await waitMs(300);
  assert.equal(recognitions.length, 4, "no further restarts after guard trips");
});

test("iOS WebKit skips the getUserMedia pre-probe before webkitSpeechRecognition.start() while Android still calls requestMicrophone()", async () => {
  const infoLogs = [];
  const originalInfo = console.info;
  console.info = (...args) => infoLogs.push(args);
  let gumCalls = 0;
  Object.defineProperty(window.navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async () => {
        gumCalls += 1;
        return { getTracks: () => [{ stop() {} }] };
      },
    },
  });

  // 1) iOS Home Screen PWA / Safari UA with webkitSpeechRecognition
  const restoreIos = stubUserAgent(
    "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1",
    5,
  );
  const iosRecognitions = [];
  (window as SpeechWindow).webkitSpeechRecognition = class {
    started = false;
    continuous = false;
    declare onend: () => void;
    constructor() { iosRecognitions.push(this); }
    start() { this.started = true; }
    stop() { this.onend?.(); }
    abort() {}
  };
  try {
    await render();
    await click(host.querySelector('.composer-dictate'));
    assert.equal(gumCalls, 0, "iOS WebKit does not call getUserMedia before webkitSpeechRecognition.start()");
    assert.equal(iosRecognitions.length, 1);
    assert.equal(iosRecognitions[0].started, true);
    assert.equal(iosRecognitions[0].continuous, true);
    const iosSelect = infoLogs.find((entry) => entry[0] === "[dictation]" && entry[1] === "select");
    assert.ok(iosSelect);
    assert.equal(iosSelect[2].iosWebKit, true);
    assert.equal(iosSelect[2].probeMic, false);
    await click(host.querySelector('.composer-dictate'));
  } finally {
    restoreIos();
    delete (window as SpeechWindow).webkitSpeechRecognition;
  }

  // 2) Android Chrome UA still calls requestMicrophone() (getUserMedia) before SpeechRecognition.start()
  infoLogs.length = 0;
  const restoreAndroid = stubUserAgent(
    "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    5,
  );
  const androidRecognitions = [];
  (window as SpeechWindow).SpeechRecognition = class {
    started = false;
    continuous = false;
    constructor() { androidRecognitions.push(this); }
    start() { this.started = true; }
    stop() {}
    abort() {}
  };
  try {
    await click(host.querySelector('.composer-dictate'));
    assert.equal(gumCalls, 1, "Android still pre-probes microphone via requestMicrophone()");
    assert.equal(androidRecognitions.length, 1);
    assert.equal(androidRecognitions[0].started, true);
    const androidSelect = infoLogs.find((entry) => entry[0] === "[dictation]" && entry[1] === "select");
    assert.ok(androidSelect);
    assert.equal(androidSelect[2].iosWebKit, false);
    assert.equal(androidSelect[2].probeMic, true);
    await click(host.querySelector('.composer-dictate'));
  } finally {
    restoreAndroid();
    Reflect.deleteProperty(window.navigator, "mediaDevices");
    console.info = originalInfo;
  }
});

test("pending async dictation start is cancelled by a second mic tap, draft edit, Send, or Voice Chat", async () => {
  const recognitions = [];
  (window as SpeechWindow).SpeechRecognition = class {
    started = false;
    constructor() { recognitions.push(this); }
    start() { this.started = true; }
    stop() {}
    abort() {}
  };
  globalThis.MediaRecorder = class {} as unknown as typeof MediaRecorder;

  let cloudGate = deferred<Response>();
  globalThis.fetch = (url, init) => {
    if (url === "/api/voice/cloud") return cloudGate.promise;
    const result = deferred<Response>();
    uploads.push({ url, init, ...result });
    return result.promise;
  };

  try {
    const mic = () => host.querySelector('.composer-dictate');

    // 1) Tapping Mic again while cloudTranscription() is pending cancels start cleanly
    await render();
    await click(mic());
    assert.equal(mic().getAttribute("aria-pressed"), "true", "pending start reflects active press");
    await click(mic());
    assert.equal(mic().getAttribute("aria-pressed"), "false", "second tap cancels pending start");
    await runtime.act(async () => {
      cloudGate.resolve(Response.json({ provider: null }));
      for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(recognitions.length, 0, "cancelled pending start never opens SpeechRecognition");

    // 2) Typing while cloudTranscription() is pending cancels start without touching the draft
    cloudGate = deferred<Response>();
    await click(mic());
    await type("typed while pending");
    await runtime.act(async () => {
      cloudGate.resolve(Response.json({ provider: null }));
      for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(recognitions.length, 0, "draft edit cancels pending start");
    assert.equal(textarea().value, "typed while pending");

    // 3) Hitting Send while cloudTranscription() is pending cancels start so mic never opens into cleared draft
    cloudGate = deferred<Response>();
    await click(mic());
    await click(send());
    assert.equal(sends.length, 1);
    assert.equal(textarea().value, "");
    await runtime.act(async () => {
      cloudGate.resolve(Response.json({ provider: null }));
      for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(recognitions.length, 0, "Send cancels pending start");
    await runtime.act(async () => sends[0].resolve({ sequence: 1 }));

    // 4) Entering Voice Chat while cloudTranscription() is pending cancels dictation so it cannot collide with VoiceDock
    cloudGate = deferred<Response>();
    let voiceChatStarted = 0;
    await render({ threadId: bot.mainThreadId, onVoiceChat: () => { voiceChatStarted += 1; } });
    await click(mic());
    await click(actions());
    await click([...host.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent.trim() === "Start voice chat"));
    assert.equal(voiceChatStarted, 1);
    await runtime.act(async () => {
      cloudGate.resolve(Response.json({ provider: null }));
      for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(recognitions.length, 0, "Voice Chat start cancels pending dictation");

    // 5) Switching inVoiceChat to true while pending also cancels dictation
    cloudGate = deferred<Response>();
    await click(mic());
    await runtime.act(async () => root.render(runtime.createElement(runtime.Composer, { key: "composer", bot, threadId: bot.mainThreadId, working: false, inVoiceChat: true, onVoiceChat: () => {} })));
    await runtime.act(async () => {
      cloudGate.resolve(Response.json({ provider: null }));
      for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(recognitions.length, 0, "inVoiceChat=true cancels pending dictation");
  } finally {
    delete globalThis.MediaRecorder;
  }
});

test("cancelling OpenAI live dictation while AudioContext.resume() is pending stops capture and blocks late onText", async () => {
  const resumeGate = deferred<void>();
  const tracks = [];
  let socket: any = null;
  let socketClosed = 0;
  let contextClosed = 0;

  Object.defineProperty(window.navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async () => {
        const track = { stopped: false, stop() { this.stopped = true; } };
        tracks.push(track);
        return { getTracks: () => [track] };
      },
    },
  });
  globalThis.MediaRecorder = class {} as unknown as typeof MediaRecorder;
  window.AudioContext = class {
    state = "suspended";
    sampleRate = 24_000;
    destination = {};
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null }; }
    resume() { return resumeGate.promise; }
    async close() { contextClosed += 1; }
  } as unknown as typeof AudioContext;
  const originalWebSocket = globalThis.WebSocket;
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: window.location });
  globalThis.WebSocket = class {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: ((ev: { code: number }) => void) | null = null;
    constructor() { socket = this; }
    send() {}
    close() { socketClosed += 1; this.readyState = 3; }
  } as unknown as typeof WebSocket;
  globalThis.fetch = async (url: string) => {
    if (url === "/api/voice/cloud") return Response.json({ provider: "openai" });
    return new Response("{}", { status: 404 });
  };

  try {
    await render({ threadId: bot.mainThreadId });
    await click(host.querySelector('.composer-dictate'));
    await runtime.act(async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.ok(socket, "OpenAI live WebSocket opened while awaiting AudioContext.resume()");
    assert.equal(tracks.length, 2, "mic probe and live stream opened");

    // Enter Voice Chat while startLiveDictation() is still awaiting AudioContext.resume()
    await runtime.act(async () => root.render(runtime.createElement(runtime.Composer, { key: "composer", bot, threadId: bot.mainThreadId, working: false, inVoiceChat: true, onVoiceChat: () => {} })));
    assert.ok(tracks.every((track) => track.stopped), "all mic tracks stopped immediately");
    assert.equal(contextClosed, 1, "AudioContext closed immediately");
    assert.equal(socketClosed, 1, "live WebSocket closed immediately");

    // Late message and resume completion must never write to the draft
    await runtime.act(async () => {
      socket.onmessage?.({ data: JSON.stringify({ type: "done", item: "a", text: "late live words" }) });
      resumeGate.resolve();
      for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(textarea().value, "", "cancelled pending live dictation never writes into the draft");
  } finally {
    globalThis.WebSocket = originalWebSocket;
    if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation);
    else Reflect.deleteProperty(globalThis, "location");
    Reflect.deleteProperty(window.navigator, "mediaDevices");
    delete globalThis.MediaRecorder;
    delete window.AudioContext;
  }
});

test("live WebSocket closing while AudioContext.resume() is pending never leaves composer stuck listening or transcribing", async () => {
  const resumeGate = deferred<void>();
  let socket: any = null;

  Object.defineProperty(window.navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }),
    },
  });
  globalThis.MediaRecorder = class {} as unknown as typeof MediaRecorder;
  window.AudioContext = class {
    state = "suspended";
    sampleRate = 24_000;
    destination = {};
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null }; }
    resume() { return resumeGate.promise; }
    async close() {}
  } as unknown as typeof AudioContext;
  const originalWebSocket = globalThis.WebSocket;
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: window.location });
  globalThis.WebSocket = class {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 1;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: ((ev: { code: number }) => void) | null = null;
    constructor() { socket = this; }
    send() {}
    close() { this.readyState = 3; }
  } as unknown as typeof WebSocket;
  globalThis.fetch = async (url: string) => {
    if (url === "/api/voice/cloud") return Response.json({ provider: "openai" });
    return new Response("{}", { status: 404 });
  };

  try {
    await render({ threadId: bot.mainThreadId });
    const mic = () => host.querySelector('.composer-dictate');
    await click(mic());
    await runtime.act(async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.ok(socket);

    // WebSocket drops while AudioContext.resume() is still pending, then resume settles
    await runtime.act(async () => {
      socket.readyState = 3;
      socket.onclose?.({ code: 1006 });
      resumeGate.resolve();
      for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });

    assert.equal(mic().getAttribute("aria-pressed"), "false", "closed live session never leaves mic pressed");
    assert.equal(mic().getAttribute("aria-busy"), "false", "closed live session never leaves mic transcribing");
    assert.equal(mic().disabled, false, "mic stays usable after early socket close");
  } finally {
    globalThis.WebSocket = originalWebSocket;
    if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation);
    else Reflect.deleteProperty(globalThis, "location");
    Reflect.deleteProperty(window.navigator, "mediaDevices");
    delete globalThis.MediaRecorder;
    delete window.AudioContext;
  }
});

test("cancelling startup while getUserMedia() hangs indefinitely synchronously detaches the pending draft listener", async () => {
  // getUserMedia never resolves
  Object.defineProperty(window.navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: () => new Promise(() => {}) },
  });
  (window as SpeechWindow).SpeechRecognition = class {
    start() {}
    stop() {}
    abort() {}
  };

  try {
    const draft = runtime.chatDraft(bot, "child");
    const origSubscribe = draft.subscribe;
    let activeSubscribers = 0;
    draft.subscribe = (listener: () => void) => {
      activeSubscribers += 1;
      const unsub = origSubscribe(listener);
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        activeSubscribers -= 1;
        unsub();
      };
    };

    await render({ threadId: "child" });
    const baseline = activeSubscribers;
    const mic = () => host.querySelector('.composer-dictate');

    // Start (hangs inside getUserMedia), then cancel via second tap — repeat 3 times
    for (let i = 0; i < 3; i++) {
      await click(mic());
      assert.equal(activeSubscribers, baseline + 1, "pending draft listener attached while starting");
      await click(mic());
      assert.equal(activeSubscribers, baseline, "pending draft listener detached synchronously on cancel");
    }
  } finally {
    Reflect.deleteProperty(window.navigator, "mediaDevices");
  }
});

test("native iOS attachment picker opens Files, Camera, and Photo Library directly and falls back to file inputs otherwise", async () => {
  type WebKitWindow = typeof window & {
    webkit?: {
      messageHandlers?: {
        threebotAttachmentPicker?: { postMessage: (body: unknown) => Promise<unknown> };
        threebotPhotoPicker?: { postMessage: (body: unknown) => Promise<unknown> };
      };
    };
  };
  const wkWindow = window as WebKitWindow;

  // Without native bridge: all 3 rows stay <label> elements for <input type="file">, and the
  // fallback camera input stays image-only so Android WebView launches ACTION_IMAGE_CAPTURE.
  delete wkWindow.webkit;
  await render({ threadId: "child" });
  const fallbackCameraInput = host.querySelector('input[aria-label="Take photo"]');
  assert.ok(fallbackCameraInput, "fallback camera input renders on mobile");
  assert.equal(fallbackCameraInput.getAttribute("accept"), "image/*");
  assert.equal(fallbackCameraInput.getAttribute("capture"), "environment");
  await click(actions());
  const fallbackItems = [...host.querySelectorAll('[role="menuitem"]')];
  for (const pattern of [/choose file/i, /take photo/i, /photo or video/i]) {
    const item = fallbackItems.find((el) => pattern.test(el.textContent ?? ""));
    assert.ok(item, `fallback item ${pattern} renders on mobile`);
    assert.equal(item.tagName, "LABEL", `without native bridge, ${pattern} stays a label`);
  }
  await click(actions());

  // With full native bridge: Files, Camera, and Photo Library all invoke threebotAttachmentPicker directly
  const calls: unknown[] = [];
  let pendingPick = deferred<unknown>();
  wkWindow.webkit = {
    messageHandlers: {
      threebotAttachmentPicker: {
        postMessage: (body: unknown) => {
          calls.push(body);
          return pendingPick.promise;
        },
      },
    },
  };

  try {
    await render({ threadId: "child", key: "composer-native-picker" });

    // 1. Photo Library
    await click(actions());
    const nativeItems = [...host.querySelectorAll('[role="menuitem"]')].map((el) => (el.textContent ?? "").trim());
    assert.deepEqual(nativeItems.slice(0, 3), ["Photo Library", "Take Photo or Video", "Choose Files"]);
    const photoItem = [...host.querySelectorAll('[role="menuitem"]')].find((el) => /photo library/i.test(el.textContent ?? ""));
    assert.equal(photoItem?.tagName, "BUTTON");
    await click(photoItem);
    assert.deepEqual(calls.at(-1), { kind: "photos", multiple: true });
    await runtime.act(async () => {
      pendingPick.resolve([
        { name: "IMG_9001.jpg", type: "image/jpeg", data: Buffer.from("fake-jpeg-bytes").toString("base64") },
      ]);
      for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].url, "/t3/upload/IMG_9001.jpg");

    // 2. Choose Files (structured response with skipped oversize notice)
    pendingPick = deferred<unknown>();
    await click(actions());
    const fileItem = [...host.querySelectorAll('[role="menuitem"]')].find((el) => /choose files/i.test(el.textContent ?? ""));
    assert.equal(fileItem?.tagName, "BUTTON");
    await click(fileItem);
    assert.deepEqual(calls.at(-1), { kind: "files", multiple: true });
    await runtime.act(async () => {
      pendingPick.resolve({
        files: [
          { name: "notes.pdf", type: "application/pdf", data: Buffer.from("%PDF-1.4").toString("base64") },
        ],
        skipped: 1,
        reason: "too_large",
      });
      for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(uploads.length, 2);
    assert.equal(uploads[1].url, "/t3/upload/notes.pdf");
    assert.match(runtime.useApp.getState().toast ?? "", /25 MB/i);

    // 2b. Mixed skip reasons report each count accurately without claiming all exceeded 25 MB
    runtime.useApp.setState({ toast: null });
    pendingPick = deferred<unknown>();
    await click(actions());
    await click([...host.querySelectorAll('[role="menuitem"]')].find((el) => /choose files/i.test(el.textContent ?? "")));
    await runtime.act(async () => {
      pendingPick.resolve({
        files: [],
        skipped: 2,
        skippedByReason: { too_large: 1, load_failed: 1 },
      });
      for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.match(runtime.useApp.getState().toast ?? "", /1 item was over the 25 MB limit/i);
    assert.match(runtime.useApp.getState().toast ?? "", /Couldn't load 1 selected item/i);

    // 3. Take Photo or Video (camera unavailable error shows localized toast)
    runtime.useApp.setState({ toast: null });
    pendingPick = deferred<unknown>();
    await click(actions());
    const camItem = [...host.querySelectorAll('[role="menuitem"]')].find((el) => /take photo or video/i.test(el.textContent ?? ""));
    assert.equal(camItem?.tagName, "BUTTON");
    await click(camItem);
    assert.deepEqual(calls.at(-1), { kind: "camera", multiple: false });
    await runtime.act(async () => {
      pendingPick.reject(new Error("camera_unavailable"));
      for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.match(runtime.useApp.getState().toast ?? "", /camera/i);

    // 4. Camera permission denied shows its own Settings hint, not the unavailable copy
    runtime.useApp.setState({ toast: null });
    pendingPick = deferred<unknown>();
    await click(actions());
    await click([...host.querySelectorAll('[role="menuitem"]')].find((el) => /take photo or video/i.test(el.textContent ?? "")));
    await runtime.act(async () => {
      pendingPick.reject(new Error("camera_denied"));
      for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.match(runtime.useApp.getState().toast ?? "", /Camera access is off\. Turn it on in Settings/);
    assert.doesNotMatch(runtime.useApp.getState().toast ?? "", /isn't available/);

    // 5. picker_busy (a sheet still opening or closing) stays silent, and the next pick still works
    runtime.useApp.setState({ toast: null });
    pendingPick = deferred<unknown>();
    await click(actions());
    await click([...host.querySelectorAll('[role="menuitem"]')].find((el) => /photo library/i.test(el.textContent ?? "")));
    await runtime.act(async () => {
      pendingPick.reject(new Error("picker_busy"));
      for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(runtime.useApp.getState().toast, null);
    // Settle the earlier uploads so the retry's upload is not queued behind them.
    for (let index = 0; index < uploads.length; index += 1) await finishUpload(index);
    const uploadsBeforeRetry = uploads.length;
    pendingPick = deferred<unknown>();
    await click(actions());
    await click([...host.querySelectorAll('[role="menuitem"]')].find((el) => /photo library/i.test(el.textContent ?? "")));
    assert.deepEqual(calls.at(-1), { kind: "photos", multiple: true });
    await runtime.act(async () => {
      pendingPick.resolve({
        files: [{ name: "IMG_9002.jpg", type: "image/jpeg", data: Buffer.from("retry-bytes").toString("base64") }],
        skipped: 0,
      });
      for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(uploads.length, uploadsBeforeRetry + 1);
    assert.equal(uploads.at(-1)?.url, "/t3/upload/IMG_9002.jpg");

    // 6. Items past the 25 MB total budget and a timed-out (load_failed) item are each reported
    runtime.useApp.setState({ toast: null });
    pendingPick = deferred<unknown>();
    await click(actions());
    await click([...host.querySelectorAll('[role="menuitem"]')].find((el) => /photo library/i.test(el.textContent ?? "")));
    await runtime.act(async () => {
      pendingPick.resolve({
        files: [],
        skipped: 3,
        skippedByReason: { budget: 2, load_failed: 1 },
      });
      for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.match(runtime.useApp.getState().toast ?? "", /2 items were skipped to stay within the attachment limit/);
    assert.match(runtime.useApp.getState().toast ?? "", /Couldn't load 1 selected item/);

    // 7. A request cancelled by navigation answers an empty result: no upload, no toast
    runtime.useApp.setState({ toast: null });
    const uploadsBeforeCancel = uploads.length;
    pendingPick = deferred<unknown>();
    await click(actions());
    await click([...host.querySelectorAll('[role="menuitem"]')].find((el) => /choose files/i.test(el.textContent ?? "")));
    await runtime.act(async () => {
      pendingPick.resolve({ files: [], skipped: 0 });
      for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(uploads.length, uploadsBeforeCancel);
    assert.equal(runtime.useApp.getState().toast, null);
  } finally {
    delete wkWindow.webkit;
  }
});
