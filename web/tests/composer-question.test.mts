import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import type { Question } from "../src/lib/runtimeRequests.ts";
import type { RuntimeRequest, TurnItem } from "../src/lib/types.ts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://composer-question.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);

const src = fileURLToPath(new URL("../src/", import.meta.url));
const chatPath = `${src}components/ChatComposer.tsx`;
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "composer-question-test",
    resolveId: (id) => id.endsWith("virtual:composer-question") ? "\0composer-question" : undefined,
    load: (id) => id === "\0composer-question" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { ChatComposer as Composer } from ${JSON.stringify(chatPath)};
      export { QuestionCard } from ${JSON.stringify(`${src}components/Cards.tsx`)};
      export { buildEntries } from ${JSON.stringify(`${src}lib/transcript.ts`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:composer-question", write: false },
});
const entry = entryChunk(bundle);
const directory = await mkdtemp(join(tmpdir(), "bot-composer-question-"));
const filename = join(directory, "components.mjs");
await writeFile(filename, entry.code);
const { act, buildEntries, Composer, createElement: h, createRoot, QuestionCard, t3, useApp } =
  await import(pathToFileURL(filename).href);

const bot = { slug: "example", name: "Example", mainThreadId: "main", color: "teal", shape: "sphere", projectId: null };
const question: Question = { id: "example", question: "Which example?", options: [{ label: "First", value: "first" }] };
const answer = "A different example that is longer than the compact receipt summary.\nKeep this final line visible.";
const at = "2026-11-23T00:00:00Z";
const sent: Record<string, unknown>[] = [];
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
function ask(id: string, questions: Question[]) {
  const request: RuntimeRequest = { id, kind: "user_input", status: "pending", responseCapability: { type: "message" } };
  const item: TurnItem = {
    id: `item-${id}`, requestId: id, questions, type: "user_input_request", status: "waiting",
    threadId: bot.mainThreadId, runId: "run", ordinal: 1, title: null, parentItemId: null,
    startedAt: at, completedAt: null, updatedAt: at,
  };
  return { item, request };
}

beforeEach(() => {
  sent.length = 0;
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
  useApp.setState({ bots: { [bot.slug]: bot }, threads: {}, threadData: {} });
  t3.dispatch = async (command: Record<string, unknown>) => { sent.push(command); return { sequence: 1 }; };
  t3.call = async (method: string) => {
    assert.equal(method, "attachments.createUploadUrl");
    return { attachmentId: "upload-1", relativeUrl: "/upload" };
  };
  globalThis.fetch = async () => Response.json({});
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true });
});

async function render(...questions: ReturnType<typeof ask>[]) {
  const items = Object.fromEntries(questions.map(({ item }) => [item.id, item]));
  const requests = Object.fromEntries(questions.map(({ request }) => [request.id, request]));
  await act(async () => {
    useApp.setState({ threadData: { [bot.mainThreadId]: { items, requests, loaded: true, runs: {}, subagents: {} } } });
    const cards = buildEntries(Object.values(items), { bot, requests, botsByThread: new Map(), tasks: [] })
      .filter((entry) => entry.kind === "question")
      .map((entry) => h(QuestionCard, { key: entry.id, entry, threadId: bot.mainThreadId }));
    root.render([...cards, h(Composer, { key: "composer", bot, threadId: bot.mainThreadId, working: false })]);
  });
}

async function typeText(value: string) {
  const text = host.querySelector("textarea");
  assert.ok(text);
  await act(async () => {
    text.focus();
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(text, value);
    text.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

async function sendText(withAttachment = false, value = answer, expectedSent = 1) {
  await typeText(value);
  if (withAttachment) {
    const picker = host.querySelector<HTMLInputElement>('input[aria-label="Files"]');
    assert.ok(picker);
    const transfer = new window.DataTransfer();
    transfer.items.add(new window.File(["notes"], "notes.txt", { type: "text/plain" }));
    picker.files = transfer.files;
    await act(async () => picker.dispatchEvent(new window.Event("change", { bubbles: true })));
  }
  const send = host.querySelector<HTMLButtonElement>('[title="Send"]');
  assert.ok(send);
  assert.equal(send.disabled, false);
  await act(async () => send.click());
  assert.equal(sent.length, expectedSent);
}

test("composer text answers the single pending custom question", async () => {
  const pending = ask("pending", [question]);
  await render(pending);
  assert.equal(host.querySelector("textarea")?.placeholder, "Your answer");
  await sendText();
  assert.deepEqual(sent.map(({ type, threadId, requestId, answers }) => ({ type, threadId, requestId, answers })), [{
    type: "runtime-request.respond", threadId: bot.mainThreadId, requestId: pending.request.id,
    answers: { [question.id]: answer },
  }]);
  assert.match(host.textContent ?? "", /Waiting for confirmation/);
  assert.ok(host.textContent?.includes(answer));
  const resolved = { ...pending.request, status: "resolved" as const, answers: { [question.id]: answer } };
  await render({ item: { ...pending.item, status: "completed" }, request: resolved });
  assert.ok(host.querySelector('[aria-label="Answered question"]')?.textContent?.includes(answer));
  assert.equal(host.querySelector("textarea")?.value, "");
});

test("composer reverts to normal messaging while a submitted answer awaits confirmation and restores on failure", async () => {
  const pending = ask("delayed-confirm", [question]);
  await render(pending);
  assert.equal(host.querySelector("textarea")?.placeholder, "Your answer");

  // First submission fails asynchronously: placeholder leaves "Your answer" while in flight,
  // then returns to "Your answer" once failure makes the question editable again.
  let rejectFirst!: (error: Error) => void;
  t3.dispatch = (command: Record<string, unknown>) => {
    sent.push(command);
    return new Promise((_resolve, reject) => { rejectFirst = reject; });
  };
  await typeText(answer);
  const sendBeforeFail = host.querySelector<HTMLButtonElement>('[title="Send"]');
  assert.ok(sendBeforeFail);
  await act(async () => sendBeforeFail.click());
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, "runtime-request.respond");
  assert.equal(host.querySelector("textarea")?.placeholder, "Ask Example");
  assert.equal(host.querySelector<HTMLButtonElement>('[title="Send"]')?.disabled, true);

  await act(async () => {
    rejectFirst(new Error("transport failed"));
    await Promise.resolve();
  });
  assert.match(host.textContent ?? "", /Couldn't send your response\. Try again\./);
  assert.equal(host.querySelector("textarea")?.placeholder, "Your answer");
  assert.equal(host.querySelector("textarea")?.value, answer);
  const retrySend = host.querySelector<HTMLButtonElement>('[title="Send"]');
  assert.ok(retrySend);
  assert.equal(retrySend.disabled, false);

  // Retry succeeds, leaving the question pending on the server (delayed confirmation):
  // placeholder reverts to normal composer prompt and a second send dispatches a normal message.
  t3.dispatch = async (command: Record<string, unknown>) => { sent.push(command); return { sequence: 2 }; };
  await act(async () => retrySend.click());
  assert.equal(sent.length, 2);
  assert.equal(sent[1].type, "runtime-request.respond");
  assert.match(host.textContent ?? "", /Waiting for confirmation/);
  assert.equal(host.querySelector("textarea")?.value, "");
  assert.equal(host.querySelector("textarea")?.placeholder, "Ask Example");

  const followUp = "Follow-up message while confirming";
  await sendText(false, followUp, 3);
  assert.equal(sent[2].type, "message.dispatch");
  assert.equal(sent[2].threadId, bot.mainThreadId);
  assert.equal(sent[2].text, followUp);
  assert.equal(host.querySelector("textarea")?.value, "");
});

test("answering from the question card also updates the composer placeholder while confirming", async () => {
  const pending = ask("card-confirm", [question]);
  await render(pending);
  assert.equal(host.querySelector("textarea")?.placeholder, "Your answer");

  const option = Array.from(host.querySelectorAll<HTMLButtonElement>("button.question-option")).find((button) => button.textContent?.includes("First"));
  assert.ok(option);
  await act(async () => option.click());
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, "runtime-request.respond");
  assert.match(host.textContent ?? "", /Waiting for confirmation/);
  assert.equal(host.querySelector("textarea")?.placeholder, "Ask Example");
});

test("composer text answers a pending async message-mode question whose turn item is already completed", async () => {
  const base = ask("async-pending", [question]);
  const pending = {
    item: { ...base.item, status: "completed", responseMode: "message" },
    request: base.request,
  };
  await render(pending);
  assert.equal(host.querySelector("[data-request-receipt]"), null);
  await sendText();
  assert.deepEqual(sent.map(({ type, threadId, requestId, answers }) => ({ type, threadId, requestId, answers })), [{
    type: "runtime-request.respond", threadId: bot.mainThreadId, requestId: pending.request.id,
    answers: { [question.id]: answer },
  }]);
  assert.match(host.textContent ?? "", /Waiting for confirmation/);
  assert.ok(host.textContent?.includes(answer));
  const resolved = { ...pending.request, status: "resolved" as const, answers: { [question.id]: answer } };
  const item = { ...pending.item, questionAnswer: { requestId: pending.request.id, answers: { [question.id]: answer } } };
  await render({ item, request: resolved });
  assert.ok(host.querySelector('[aria-label="Answered question"]')?.textContent?.includes(answer));
  await act(async () => root.render(null));
  await render(structuredClone({ item, request: { ...pending.request, status: "resolved" as const } }));
  assert.ok(host.querySelector('[aria-label="Answered question"]')?.textContent?.includes(answer));
  assert.equal(host.querySelector("textarea")?.value, "");
});

const fallbacks = [
  { name: "several questions", questions: [ask("multi", [question, { ...question, id: "second" }])] },
  { name: "no custom option", questions: [ask("choice-only", [{ ...question, allowCustomAnswer: false }])] },
  { name: "an attachment", questions: [ask("with-file", [question])], attachment: true },
  { name: "several pending requests", questions: [ask("first", [question]), ask("second", [question])] },
  { name: "no pending request", questions: [] },
];

for (const { name, questions, attachment } of fallbacks) {
  test(`composer sends a normal message with ${name}`, async () => {
    await render(...questions);
    await sendText(attachment);
    assert.equal(sent[0].type, "message.dispatch");
    assert.equal(sent[0].threadId, bot.mainThreadId);
    assert.equal(sent[0].text, answer);
    assert.deepEqual(sent[0].attachments, attachment ? [
      { type: "file", id: "upload-1", name: "notes.txt", mimeType: "text/plain", sizeBytes: 5 },
    ] : []);
  });
}

test("editing the draft while live dictation runs ends it at once, without an error", async (t) => {
  let socket!: FakeWebSocket;
  class FakeWebSocket {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    readyState = 1; bufferedAmount = 0; closed = false; sent: unknown[] = [];
    onmessage: ((event: { data: string }) => void) | null = null;
    constructor() { socket = this; }
    addEventListener() {}
    send(message: unknown) { this.sent.push(message); }
    close() { this.closed = true; }
  }
  const node = () => ({ connect() {}, disconnect() {}, onaudioprocess: null });
  class FakeAudioContext { state = "running"; destination = {}; createMediaStreamSource = node; createScriptProcessor = node; async close() {} }
  const getUserMedia = async () => ({ getTracks: () => [{ stop() {} }] });
  Object.defineProperty(window.navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
  const globals: Record<string, unknown> = { WebSocket: FakeWebSocket, MediaRecorder: class {}, location: window.location };
  const originals = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  (window as any).AudioContext = FakeAudioContext;
  t.after(() => { for (const [key, descriptor] of originals) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); });
  globalThis.fetch = async () => Response.json({ provider: "openai" });
  await render();
  const mic = () => host.querySelector(".composer-dictate") as HTMLButtonElement;
  await act(async () => { mic().click(); await new Promise((resolve) => setTimeout(resolve, 100)); });
  assert.equal(mic().getAttribute("aria-pressed"), "true");
  const say = (text: string) => act(async () => socket.onmessage!({ data: JSON.stringify({ type: "done", item: text, text }) }));
  await say("hello");
  const textarea = host.querySelector("textarea")!;
  assert.match(textarea.value, /hello/i);
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "My own words");
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  assert.equal(textarea.value, "My own words");
  assert.equal(mic().getAttribute("aria-pressed"), "false");
  assert.equal(socket.closed, true);
});
