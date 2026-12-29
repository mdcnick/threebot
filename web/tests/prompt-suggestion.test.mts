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

const channels: any[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
} as any;

const window = domWindow(new Window({ url: "http://prompt-suggestion.test", width: 800, height: 600 }));
for (const key of [
  "window", "document", "navigator", "HTMLElement", "Element", "Node",
  "Event", "MouseEvent", "KeyboardEvent", "ResizeObserver", "IntersectionObserver",
  "localStorage", "requestAnimationFrame", "cancelAnimationFrame",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (window as any)[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);

// happy-dom does not implement comma-separated media queries; resolve the app's mobile query
// against the actual window width so the same DOM can be either a desktop or a phone.
const matchMedia = window.matchMedia.bind(window);
type MediaListener = (event: { matches: boolean; media: string }) => void;
const mediaLists = new Set<{ media: string; matches: boolean; listeners: Set<MediaListener> }>();
const evalQuery = (query: string) => matchMedia(query === "(max-width: 760px), (pointer: coarse)" ? "(max-width: 760px)" : query).matches;
window.matchMedia = ((query: string) => {
  const listeners = new Set<MediaListener>();
  const list = { media: query, matches: evalQuery(query), listeners,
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
    if (next === list.matches) continue;
    list.matches = next;
    for (const listener of list.listeners) listener({ matches: next, media: list.media });
  }
}

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "prompt-suggestion-test",
    resolveId: (id) => (id.endsWith("virtual:prompt-suggestion") ? "\0prompt-suggestion" : undefined),
    load: (id) =>
      id === "\0prompt-suggestion"
        ? `
      export { createElement, StrictMode, act } from "react";
      export { createRoot } from "react-dom/client";
      export { ChatComposer as Composer } from ${JSON.stringify(`${src}components/ChatComposer.tsx`)};
      export { chatDraft } from ${JSON.stringify(`${src}lib/chatDrafts.ts`)};
      export { readPromptSuggestion } from ${JSON.stringify(`${src}lib/promptSuggestion.ts`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};`
        : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:prompt-suggestion", write: false },
});

const entry = entryChunk(bundle);
assert.ok(entry);
const directory = await mkdtemp(join(tmpdir(), "bot-prompt-suggestion-"));
const filename = join(directory, "components.mjs");
await writeFile(filename, entry.code);

type StreamCall = { tag: string; payload: any; onItem: (frame: any) => void; cancelled: number };

let runtime: any, root: any, host: HTMLElement, bot: any, serial = 0;
let streams: StreamCall[] = [], sends: any[] = [];
const load = () => import(`${pathToFileURL(filename).href}?instance=${serial++}`);

const THREAD = () => bot.mainThreadId;
const OTHER_THREAD = () => `${bot.mainThreadId}-other`;
const makeRun = (id: string, ordinal: number, status = "completed") => ({
  id,
  ordinal,
  status,
  requestedAt: "2026-12-23T00:00:00Z",
  startedAt: "2026-12-23T00:00:01Z",
  completedAt: status === "completed" ? "2026-12-23T00:00:02Z" : null,
  modelSelection: { instanceId: "p1", model: "m1" },
});
const threadEntry = (runs: Record<string, ReturnType<typeof makeRun>>) => ({
  items: {},
  runs,
  requests: {},
  subagents: {},
  loaded: true,
});

beforeEach(async () => {
  localStorage.clear();
  streams = [];
  sends = [];
  resizeWindow(800, 600);
  bot = { slug: `cur-${serial}`, name: "CurrentBot", mainThreadId: `thread-cur-${serial}`, color: "teal", shape: "sphere", projectId: null };

  runtime = await load();
  runtime.useApp.setState({
    bots: { [bot.slug]: bot },
    threads: { [bot.mainThreadId]: { id: bot.mainThreadId, status: "idle" } },
    threadData: {
      [bot.mainThreadId]: threadEntry({ "run-1": makeRun("run-1", 1, "completed") }),
      [`${bot.mainThreadId}-other`]: threadEntry({ "run-2": makeRun("run-2", 1, "completed") }),
    },
    projects: {},
    runtimeFeatures: { sideChats: false },
    promptSuggestions: true,
  });

  runtime.t3.stream = (tag: string, payload: any, onItem: (frame: any) => void) => {
    const call: StreamCall = { tag, payload, onItem, cancelled: 0 };
    streams.push(call);
    return { done: new Promise<void>(() => {}), live: () => true, cancel: () => { call.cancelled += 1; } };
  };
  runtime.t3.dispatch = (command: any) => {
    sends.push(command);
    return Promise.resolve();
  };

  host = document.createElement("main");
  document.body.append(host);
  root = runtime.createRoot(host);
});

afterEach(async () => {
  await runtime.act(async () => root.unmount());
  document.body.replaceChildren();
});

after(async () => {
  for (const ch of channels) {
    ch.port1.close();
    ch.port2.close();
  }
  await (window as any).happyDOM.close();
  await rm(directory, { recursive: true });
});

type RenderOptions = {
  working?: boolean;
  latestRun?: { id: string; status: string } | null;
  inVoiceChat?: boolean;
};

const element = (threadId: string = THREAD(), options: boolean | RenderOptions = false) => {
  const opts: RenderOptions = typeof options === "boolean" ? { working: options } : options;
  return runtime.createElement(runtime.Composer, {
    bot,
    threadId,
    ...(opts.latestRun !== undefined ? { latestRun: opts.latestRun } : {}),
    working: opts.working ?? false,
    embedded: false,
    offline: false,
    inVoiceChat: opts.inVoiceChat ?? false,
    onVoiceChat: () => {},
  });
};

const render = async (threadId: string = THREAD(), options: boolean | RenderOptions = false) =>
  runtime.act(async () => { root.render(element(threadId, options)); });

const textarea = () => host.querySelector("textarea") as HTMLTextAreaElement;
const chip = () => host.querySelector(".composer-suggestion") as HTMLElement | null;
const suggestionStreams = () => streams.filter((call) => call.tag === "orchestration.subscribePromptSuggestion");

const type = async (value: string) => {
  await runtime.act(async () => {
    const el = textarea();
    el.focus();
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set.call(el, value);
    el.setSelectionRange(value.length, value.length);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
};

const keyDown = async (key: string, init: any = {}) => {
  await runtime.act(async () => {
    const el = textarea();
    el.dispatchEvent(new (window as any).KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
};

/** Deliver one frame on a recorded stream, as T3 would. */
const emit = async (call: StreamCall, frame: any) => {
  await runtime.act(async () => { call.onItem(frame); });
};

/** A transport that is still opening: what a linked machine, or a page load, hands a first subscriber. */
class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  url: string;
  readyState = 0;
  sent: string[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  constructor(url: string) { this.url = url; }
  send(text: string) { this.sent.push(text); }
  close() { this.readyState = FakeSocket.CLOSED; }
  open() { this.readyState = FakeSocket.OPEN; this.onopen?.(); }
  requests(tag: string) {
    return this.sent.map((text) => JSON.parse(text)).filter((message) => message._tag === "Request" && message.tag === tag);
  }
}

/** Run the real transport against fake sockets, so a subscription made before the socket opens is visible. */
function fakeTransport() {
  const sockets: FakeSocket[] = [];
  const globals = globalThis as any;
  const previous = { WebSocket: globals.WebSocket, fetch: globals.fetch, location: globals.location, setInterval: window.setInterval };
  class Socket extends FakeSocket {
    constructor(url: string) { super(url); sockets.push(this); }
  }
  globals.WebSocket = Socket;
  globals.fetch = async () => ({ ok: true, text: async () => "{}", json: async () => ({}) });
  globals.location = window.location;
  // The transport pings on an interval and a fake socket never answers; leave no timer behind.
  window.setInterval = (() => 0) as unknown as typeof window.setInterval;
  return {
    sockets,
    restore() {
      globals.WebSocket = previous.WebSocket;
      globals.fetch = previous.fetch;
      globals.location = previous.location;
      window.setInterval = previous.setInterval;
    },
  };
}

const tick = async () => {
  for (let i = 0; i < 4; i++) await Promise.resolve();
  await new Promise((done) => setTimeout(done, 0));
};

const DEFAULT_PLACEHOLDER = "Ask CurrentBot";

test("shows the streamed suggestion as faint placeholder text in an empty composer", async () => {
  await render();
  assert.equal(suggestionStreams().length, 1, "one subscription for the open thread");
  assert.deepEqual(suggestionStreams()[0].payload, { threadId: THREAD() });
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER);

  await emit(suggestionStreams()[0], { runId: "run-1", text: "Summarize what changed in the parser" });
  assert.equal(textarea().placeholder, "Summarize what changed in the parser");
});

test("hides the suggestion as soon as the user types", async () => {
  await render();
  await emit(suggestionStreams()[0], { runId: "run-1", text: "Run the tests again" });
  assert.equal(textarea().placeholder, "Run the tests again");

  await type("Something of my own");
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER, "typing takes the composer back");
});

test("hides the suggestion when a new run starts", async () => {
  await render();
  await emit(suggestionStreams()[0], { runId: "run-1", text: "Next, write the changelog" });
  assert.equal(textarea().placeholder, "Next, write the changelog");

  await render(THREAD(), true);
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER, "a new run clears the turn's suggestion");
});

test("Tab accepts the suggestion and fills the draft without sending", async () => {
  await render();
  await emit(suggestionStreams()[0], { runId: "run-1", text: "Fix the failing gateway test" });
  await runtime.act(async () => { textarea().focus(); });

  await keyDown("Tab");
  assert.equal(textarea().value, "Fix the failing gateway test");
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER, "the placeholder is gone once the draft has text");
  assert.equal(sends.length, 0, "accepting never sends");
  assert.equal(suggestionStreams().length, 1, "accepting reuses the thread's stream");
});

test("Shift+Tab and other modified Tab presses leave focus and browser shortcuts alone", async () => {
  await render();
  await emit(suggestionStreams()[0], { runId: "run-1", text: "Fix the failing gateway test" });
  await runtime.act(async () => { textarea().focus(); });

  for (const init of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
    await keyDown("Tab", init);
    assert.equal(textarea().value, "", `Tab with ${JSON.stringify(init)} must not accept`);
  }
});

test("a disabled setting opens no subscription at all", async () => {
  runtime.useApp.setState({ promptSuggestions: false });
  await render();
  assert.equal(suggestionStreams().length, 0, "off means no stream, not a hidden view");
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER);
  assert.equal(chip() === null, true);
});

test("a thread switch cancels the previous stream and drops its late frame", async () => {
  await render();
  const first = suggestionStreams()[0];
  assert.equal(first.cancelled, 0);

  await render(OTHER_THREAD());
  assert.equal(first.cancelled, 1, "the stream for the thread that was left is cancelled");
  const second = suggestionStreams()[1];
  assert.deepEqual(second.payload, { threadId: OTHER_THREAD() });
  assert.equal(suggestionStreams().length, 2, "one stream per thread, never two for the same one");

  await emit(first, { runId: "run-1", text: "A suggestion for the thread nobody is reading" });
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER, "a frame from a cancelled stream is ignored");

  await emit(second, { runId: "run-2", text: "A suggestion for this thread" });
  assert.equal(textarea().placeholder, "A suggestion for this thread");
});

test("a whitespace or missing suggestion reads as none", async () => {
  await render();
  await emit(suggestionStreams()[0], { runId: "run-1", text: "   " });
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER);
  await emit(suggestionStreams()[0], null);
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER);
});

test("a phone gets a tappable suggestion where Tab cannot exist", async () => {
  resizeWindow(390, 844);
  await render();
  await emit(suggestionStreams()[0], { runId: "run-1", text: "Check the build log" });

  const button = chip();
  assert.ok(button, "the suggestion is a button on a phone");
  assert.equal(button!.textContent?.includes("Check the build log"), true);
  assert.equal(button!.getAttribute("aria-label"), "Use suggestion: Check the build log");
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER, "the phone keeps its normal placeholder");

  await runtime.act(async () => { button!.click(); });
  assert.equal(textarea().value, "Check the build log");
  assert.equal(sends.length, 0, "tapping accepts without sending");
});

test("one stream serves every composer on a thread, and the last one leaving cancels it", async () => {
  await render();
  const other = document.createElement("main");
  document.body.append(other);
  const otherRoot = runtime.createRoot(other);
  await runtime.act(async () => { otherRoot.render(element()); });

  assert.equal(suggestionStreams().length, 1, "two composers, one subscription");
  await runtime.act(async () => { otherRoot.unmount(); });
  assert.equal(suggestionStreams()[0].cancelled, 0, "the composer still on screen keeps it");

  await runtime.act(async () => { root.unmount(); });
  assert.equal(suggestionStreams()[0].cancelled, 1, "unmounting the last reader cancels the stream");
  root = runtime.createRoot(host);
  other.remove();
});

test("a linked machine's thread subscribes on that machine with its raw thread id", async () => {
  const transport = fakeTransport();
  try {
    // Threads on another machine carry the environment in their store key; T3 only knows the raw id.
    const key = `environment:env-9:${THREAD()}`;
    await render(key);
    await runtime.act(async () => { await tick(); });
    assert.equal(suggestionStreams().length, 0, "the local transport is not the one asked");
    assert.equal(transport.sockets.length, 1, "the subscription went to the linked machine");
    assert.equal(transport.sockets[0].url, "ws://prompt-suggestion.test/t3/environments/env-9/ws");

    await runtime.act(async () => { transport.sockets[0].open(); await tick(); });
    const requests = transport.sockets[0].requests("orchestration.subscribePromptSuggestion");
    assert.deepEqual(requests[0]?.payload, { threadId: THREAD() }, "the machine gets its own thread id, not the store key");
    assert.equal(requests.length, 1, "one subscription on the linked machine");
  } finally {
    transport.restore();
  }
});

test("a socket that opens after the composer asked gets one subscription, not two", async () => {
  const transport = fakeTransport();
  try {
    delete (runtime.t3 as any).stream;  // the real transport, so the request waits for the socket
    await render();
    assert.equal(transport.sockets.length, 0, "an idle local transport opens no socket until it is asked to");

    await runtime.act(async () => { runtime.t3.connect(); await tick(); });
    assert.equal(transport.sockets.length, 1);
    await runtime.act(async () => { transport.sockets[0].open(); await tick(); });

    const requests = transport.sockets[0].requests("orchestration.subscribePromptSuggestion");
    assert.equal(requests.length, 1, "the queued request is this socket's subscription; the reconnect hook must not add a second");
  } finally {
    transport.restore();
  }
});

test("Strict Mode's double mount leaves one live stream, and a dead one that drops its frames", async () => {
  const strictHost = document.createElement("main");
  document.body.append(strictHost);
  const strictRoot = runtime.createRoot(strictHost);
  await runtime.act(async () => {
    strictRoot.render(runtime.createElement(runtime.StrictMode, null, element()));
  });

  const opened = suggestionStreams();
  assert.deepEqual(opened.map((call) => call.cancelled), [1, 0], "the discarded mount's stream is cancelled, the kept one is not");
  await emit(opened[0]!, { runId: "run-0", text: "A suggestion from the discarded mount" });
  assert.equal((strictHost.querySelector("textarea") as HTMLTextAreaElement).placeholder, DEFAULT_PLACEHOLDER);

  await emit(opened[1]!, { runId: "run-1", text: "The kept stream's suggestion" });
  assert.equal((strictHost.querySelector("textarea") as HTMLTextAreaElement).placeholder, "The kept stream's suggestion");

  await runtime.act(async () => { strictRoot.unmount(); });
  assert.equal(opened[1]!.cancelled, 1, "unmounting the last composer cancels the live stream");
  strictHost.remove();
});

test("hides a stale suggestion whose runId does not match the latest completed run", async () => {
  await render(THREAD(), { latestRun: { id: "run-2", status: "completed" } });
  await emit(suggestionStreams()[0], { runId: "run-1", text: "Stale suggestion from earlier run" });
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER, "mismatched runId is not shown");

  await keyDown("Tab");
  assert.equal(textarea().value, "", "Tab does not accept a stale suggestion");

  // Also verified when latestRun comes from the store's threadData runs after a newer run finishes.
  await render(THREAD());
  await emit(suggestionStreams()[0], { runId: "run-1", text: "Fresh for run-1" });
  assert.equal(textarea().placeholder, "Fresh for run-1");

  await runtime.act(async () => {
    runtime.useApp.setState((state: any) => ({
      threadData: {
        ...state.threadData,
        [THREAD()]: threadEntry({
          "run-1": makeRun("run-1", 1, "completed"),
          "run-2": makeRun("run-2", 2, "completed"),
        }),
      },
    }));
  });
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER, "completing a newer run invalidates the prior run's suggestion");
});

test("hides a suggestion when the latest run did not complete, even if runId matches", async () => {
  for (const status of ["failed", "cancelled", "running", "interrupted"]) {
    await render(THREAD(), { latestRun: { id: "run-1", status } });
    await emit(suggestionStreams()[0], { runId: "run-1", text: `Suggestion during ${status}` });
    assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER, `status=${status} must not show a suggestion`);
  }

  await render(THREAD(), { latestRun: null });
  await emit(suggestionStreams()[0], { runId: "run-1", text: "Suggestion before any run" });
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER, "no latestRun must not show a suggestion");
});

test("rejects frames with missing or whitespace-only runId", async () => {
  assert.equal(runtime.readPromptSuggestion({ text: "Missing run id" }), null);
  assert.equal(runtime.readPromptSuggestion({ runId: "", text: "Empty run id" }), null);
  assert.equal(runtime.readPromptSuggestion({ runId: "   ", text: "Blank run id" }), null);
  assert.deepEqual(runtime.readPromptSuggestion({ runId: " run-1 ", text: " Trim me " }), { runId: "run-1", text: "Trim me" });

  await render();
  await emit(suggestionStreams()[0], { text: "Missing run id" });
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER);
  await emit(suggestionStreams()[0], { runId: "   ", text: "Whitespace run id" });
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER);
});

test("hides the suggestion while starting fresh or in voice chat", async () => {
  await render();
  await emit(suggestionStreams()[0], { runId: "run-1", text: "Follow up on the PR" });
  assert.equal(textarea().placeholder, "Follow up on the PR");

  await runtime.act(async () => { runtime.chatDraft(bot, THREAD()).setFresh(true); });
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER, "/clear (fresh) hides the suggestion");

  await runtime.act(async () => { runtime.chatDraft(bot, THREAD()).setFresh(false); });
  assert.equal(textarea().placeholder, "Follow up on the PR");

  await render(THREAD(), { inVoiceChat: true });
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER, "voice chat hides the suggestion");
});

test("clears the previous thread's suggestion on an unkeyed threadId switch", async () => {
  // Even if the next thread happens to share a completed run id, switching threads clears the old suggestion.
  await render(THREAD(), { latestRun: { id: "run-1", status: "completed" } });
  await emit(suggestionStreams()[0], { runId: "run-1", text: "Suggestion for thread one" });
  assert.equal(textarea().placeholder, "Suggestion for thread one");

  await render(OTHER_THREAD(), { latestRun: { id: "run-1", status: "completed" } });
  assert.equal(textarea().placeholder, DEFAULT_PLACEHOLDER, "thread switch clears the previous thread's suggestion");
});
