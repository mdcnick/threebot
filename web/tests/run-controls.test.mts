import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import { fileURLToPath } from "node:url";

// Child approvals and Force stop, with the real store and React DOM; only the T3 transport is mocked.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://run-controls.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "run-controls-test-entry", resolveId: (id) => id.endsWith("virtual:run-controls") ? "\0run-controls" : undefined,
    load: (id) => id === "\0run-controls" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export * from ${JSON.stringify(`${src}components/RunControls.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:run-controls", write: false, rollupOptions: { output: { entryFileNames: "entry.mjs", chunkFileNames: "[name]-[hash].mjs" } } },
});
const dir = await mkdtemp(join(tmpdir(), "bot-run-controls-"));
for (const output of bundle.output) {
  const outPath = join(dir, output.fileName);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, output.type === "chunk" ? output.code : output.source);
}
const file = join(dir, "entry.mjs");
const { createElement: h, act, createRoot, ChildApprovals, ForceStop, PendingThreadCards, childrenAwaitingApproval, unresponsiveStop, useApp, t3 } = await import(pathToFileURL(file).href);
after(async () => { for (const c of channels) { c.port1.close(); c.port2.close(); } await window.happyDOM.close(); await rm(dir, { recursive: true, force: true }); });

const bot = { slug: "lab", name: "Lab", projectId: "project", mainThreadId: "main", shape: "blob", color: "blue" };
const shell = (id, extra = {}) => ({ id, projectId: "project", title: id, status: "running", activeRunId: null, latestRunId: null, pendingRuntimeRequest: null, archivedAt: null, lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "main" }, updatedAt: "2026-11-05T00:00:00Z", ...extra });
const child = (id, kind, extra = {}) => shell(id, { title: `Helper ${id}`, pendingRuntimeRequest: kind ? { id: `${id}-request`, kind, blocking: true } : null, lineage: { parentThreadId: "main", relationshipToParent: "subagent", rootThreadId: "main" }, ...extra });
const approvalItem = (threadId) => ({ id: `${threadId}-item`, threadId, runId: "run", ordinal: 1, status: "waiting", title: "Delete the build folder", type: "approval_request", requestKind: "command", requestId: `${threadId}-request`, startedAt: null, completedAt: null, updatedAt: "2026-11-05T00:00:00Z", parentItemId: null });
const pending = (threadId) => ({ id: `${threadId}-request`, kind: "command", status: "pending", responseCapability: { type: "live", providerSessionId: "s" } });

let root, host, calls, streams;
beforeEach(() => {
  calls = []; streams = [];
  t3.call = async (tag, payload) => { calls.push({ tag, payload }); return tag === "orchestration.forceStopThread" ? { outcome: "killed", sharedWithThreadIds: [] } : { sequence: 1 }; };
  t3.dispatch = async (command) => { calls.push({ tag: "dispatch", payload: command }); return { sequence: 1 }; };
  t3.stream = (tag, payload) => { streams.push({ tag, payload }); return { cancel() {}, done: new Promise(() => {}) }; };
  useApp.setState({ bots: { lab: bot }, threads: {}, threadData: {}, runtimeFeatures: { sideChats: false, threadForceStop: true }, toast: null });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });
const button = (text) => [...document.querySelectorAll("button")].find((el) => el.textContent.trim() === text);
const click = async (el) => { assert.ok(el, "control exists"); await act(async () => el.click()); };
const waitFor = async (predicate: () => boolean) => {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail("Expected lazy card did not appear.");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
};

test("only direct children waiting on an approval qualify; questions, side chats and archived children do not", () => {
  const threads = {
    main: shell("main"),
    a: child("a", "command"),
    q: child("q", "user_input"),
    auth: child("auth", "auth_refresh"),
    idle: child("idle", null),
    side: child("side", "command", { lineage: { parentThreadId: "main", relationshipToParent: "fork", rootThreadId: "main", sideChat: true } }),
    old: child("old", "command", { archivedAt: "2026-11-01T00:00:00Z" }),
    grand: child("grand", "command", { lineage: { parentThreadId: "a", relationshipToParent: "subagent", rootThreadId: "main" } }),
  };
  assert.deepEqual(childrenAwaitingApproval(threads, "main").map((t) => t.id), ["a"]);
  assert.deepEqual(childrenAwaitingApproval(threads, "a").map((t) => t.id), ["grand"]);
});

test("a child's approval shows in the parent and the answer goes to the child thread", async () => {
  useApp.setState({
    threads: { main: shell("main"), a: child("a", "command") },
    threadData: { a: { loaded: true, runs: {}, subagents: {}, items: { "a-item": approvalItem("a") }, requests: { "a-request": pending("a") } } },
  });
  await act(async () => root.render(h(ChildApprovals, { bot, threadId: "main" })));
  await waitFor(() => host.textContent.includes("Delete the build folder"));
  assert.ok(streams.some((s) => s.tag === "orchestration.subscribeThread" && s.payload.threadId === "a"), "subscribes to the child");
  assert.match(host.textContent, /From Helper a/);
  assert.match(host.textContent, /Delete the build folder/);
  await click(button("Allow once"));
  const respond = calls.find((c) => c.tag === "dispatch" && c.payload.type === "runtime-request.respond");
  assert.ok(respond);
  assert.equal(respond.payload.threadId, "a");
  assert.equal(respond.payload.requestId, "a-request");
  assert.equal(respond.payload.decision, "accept");
});

test("nothing shows once the child's approval is answered", async () => {
  useApp.setState({
    threads: { main: shell("main"), a: child("a", "command") },
    threadData: { a: { loaded: true, runs: {}, subagents: {}, items: { "a-item": { ...approvalItem("a"), status: "completed" } }, requests: { "a-request": { ...pending("a"), status: "resolved" } } } },
  });
  await act(async () => root.render(h(ChildApprovals, { bot, threadId: "main" })));
  await act(async () => Promise.resolve());
  assert.equal(host.textContent, "");
});

const stopItem = (extra = {}) => ({ id: "stop", threadId: "main", runId: "run", ordinal: 5, status: "completed", title: null, type: "run_interrupt_request", message: "Stop", startedAt: null, completedAt: null, updatedAt: "2026-11-05T00:00:00Z", parentItemId: null, ...extra });

test("Force stop appears only for an unconfirmed Stop on a run that is still going", () => {
  const running = { run: { status: "running" } };
  assert.equal(unresponsiveStop([stopItem()], running), null);
  assert.deepEqual(unresponsiveStop([stopItem({ unresponsiveAt: "2026-11-05T00:01:00Z" })], running), { runId: "run" });
  assert.equal(unresponsiveStop([stopItem({ unresponsiveAt: "2026-11-05T00:01:00Z" })], { run: { status: "interrupted" } }), null);
});

test("Force stop sends the run that ignored Stop", async () => {
  const items = [stopItem({ unresponsiveAt: "2026-11-05T00:01:00Z" })];
  useApp.setState({ threads: { main: shell("main") }, threadData: { main: { loaded: true, runs: { run: { id: "run", status: "running" } }, items: {}, requests: {}, subagents: {} } } });
  await act(async () => root.render(h(ForceStop, { threadId: "main", items, readOnly: false })));
  assert.match(host.textContent, /isn’t responding to Stop/);
  await click(button("Force stop"));
  assert.deepEqual(calls.find((c) => c.tag === "orchestration.forceStopThread")?.payload, { threadId: "main", runId: "run" });
});

test("without the T3 capability, Force stop points to T3 Code instead of offering a button", async () => {
  useApp.setState({ runtimeFeatures: { sideChats: false, threadForceStop: false }, threads: { main: shell("main") }, threadData: { main: { loaded: true, runs: { run: { id: "run", status: "running" } }, items: {}, requests: {}, subagents: {} } } });
  await act(async () => root.render(h(ForceStop, { threadId: "main", items: [stopItem({ unresponsiveAt: "2026-11-05T00:01:00Z" })], readOnly: false })));
  assert.match(host.textContent, /from T3 Code/);
  assert.equal(button("Force stop"), undefined);
});

test("PendingThreadCards surfaces and submits an active async message-mode question", async () => {
  const qItem = {
    id: "q-async",
    threadId: "main",
    runId: "run",
    ordinal: 1,
    status: "completed",
    responseMode: "message",
    title: null,
    type: "user_input_request",
    requestId: "req-async",
    questions: [{ id: "choice", question: "Ship it now?", options: [{ label: "Yes", value: "yes" }, { label: "Wait", value: "wait" }] }],
    startedAt: null,
    completedAt: null,
    updatedAt: "2026-11-05T00:00:00Z",
    parentItemId: null,
  };
  const qReq = { id: "req-async", kind: "user_input", status: "pending", responseCapability: { type: "message" } };
  useApp.setState({
    threads: { main: shell("main", { pendingRuntimeRequest: { id: "req-async", kind: "user_input", blocking: false } }) },
    threadData: { main: { loaded: true, stale: false, runs: {}, subagents: {}, items: { "q-async": qItem }, requests: { "req-async": qReq } } },
  });
  await act(async () => root.render(h(PendingThreadCards, { bot, threadId: "main", requestId: "req-async" })));
  await waitFor(() => host.textContent.includes("Ship it now?"));
  await click([...document.querySelectorAll("button")].find((el) => el.textContent.includes("Yes")));
  const respond = calls.find((c) => c.tag === "dispatch" && c.payload.type === "runtime-request.respond");
  assert.ok(respond);
  assert.equal(respond.payload.threadId, "main");
  assert.equal(respond.payload.requestId, "req-async");
  assert.deepEqual(respond.payload.answers, { choice: "yes" });
});

test("PendingThreadCards surfaces all concurrent pending questions in order and keeps remaining ones when one resolves", async () => {
  const makeQuestion = (index: number) => ({
    id: `q-${index}`,
    threadId: "main",
    runId: "run",
    ordinal: index,
    status: "completed",
    responseMode: "message",
    title: null,
    type: "user_input_request",
    requestId: `req-${index}`,
    questions: [{ id: `choice-${index}`, question: `Question ${index}?`, options: [{ label: `Yes ${index}`, value: `yes-${index}` }] }],
    startedAt: null,
    completedAt: null,
    updatedAt: "2026-11-05T00:00:00Z",
    parentItemId: null,
  });
  const makeReq = (index: number, status = "pending") => ({
    id: `req-${index}`,
    kind: "user_input",
    status,
    responseCapability: { type: "message" },
  });
  const items = Object.fromEntries([1, 2, 3, 4].map((i) => [`q-${i}`, makeQuestion(i)]));
  const requests = Object.fromEntries([1, 2, 3, 4].map((i) => [`req-${i}`, makeReq(i)]));

  useApp.setState({
    // Shell only names the first request, matching T3's single pendingRuntimeRequest field.
    threads: { main: shell("main", { pendingRuntimeRequest: { id: "req-1", kind: "user_input", blocking: false } }) },
    threadData: { main: { loaded: true, stale: false, runs: {}, subagents: {}, items, requests } },
  });
  await act(async () => root.render(h(PendingThreadCards, { bot, threadId: "main", requestId: "req-1" })));
  await waitFor(() => host.textContent.includes("Question 4?"));

  const container = host.querySelector("[data-pending-cards]");
  assert.equal(container?.getAttribute("data-pending-cards"), "4");
  const titles = [...host.querySelectorAll(".question-card-title")].map((el) => el.textContent?.trim());
  assert.deepEqual(titles, ["Question 1?", "Question 2?", "Question 3?", "Question 4?"]);

  // Answer question 3 out of order directly from Work.
  await click([...document.querySelectorAll("button")].find((el) => el.textContent?.includes("Yes 3")));
  const respond = calls.find((c) => c.tag === "dispatch" && c.payload.type === "runtime-request.respond");
  assert.equal(respond?.payload.requestId, "req-3");
  assert.deepEqual(respond?.payload.answers, { "choice-3": "yes-3" });

  // Resolving req-1 and req-3 leaves req-2 and req-4 visible in order.
  await act(async () => {
    useApp.setState({
      threads: { main: shell("main", { pendingRuntimeRequest: { id: "req-2", kind: "user_input", blocking: false } }) },
      threadData: {
        main: {
          loaded: true,
          stale: false,
          runs: {},
          subagents: {},
          items,
          requests: { ...requests, "req-1": makeReq(1, "resolved"), "req-3": makeReq(3, "resolved") },
        },
      },
    });
  });
  assert.equal(host.querySelector("[data-pending-cards]")?.getAttribute("data-pending-cards"), "2");
  assert.deepEqual(
    [...host.querySelectorAll(".question-card-title")].map((el) => el.textContent?.trim()),
    ["Question 2?", "Question 4?"],
  );
});

test("PendingThreadCards surfaces mixed pending request types, skips inherited/resolved items, and keeps fallback states", async () => {
  const items = {
    "apr-1": { ...approvalItem("main"), id: "apr-1", ordinal: 1, requestId: "req-apr" },
    "q-1": {
      id: "q-1", threadId: "main", runId: "run", ordinal: 2, status: "completed", responseMode: "message",
      title: null, type: "user_input_request", requestId: "req-q",
      questions: [{ id: "q", question: "Pick env?", options: [{ label: "Prod", value: "prod" }] }],
      startedAt: null, completedAt: null, updatedAt: "2026-11-05T00:00:00Z", parentItemId: null,
    },
    "sec-1": {
      id: "sec-1", threadId: "main", runId: "run", ordinal: 3, status: "waiting", secretStatus: "pending",
      type: "secret_request", label: "Deploy token", startedAt: null, completedAt: null,
      updatedAt: "2026-11-05T00:00:00Z", parentItemId: null,
    },
    "q-inherited": {
      id: "q-inherited", threadId: "parent-thread", runId: "run", ordinal: 4, status: "waiting",
      type: "user_input_request", requestId: "req-inherited",
      questions: [{ id: "inh", question: "Inherited question?", options: [{ label: "No", value: "no" }] }],
      startedAt: null, completedAt: null, updatedAt: "2026-11-05T00:00:00Z", parentItemId: null,
    },
    "q-done": {
      id: "q-done", threadId: "main", runId: "run", ordinal: 5, status: "completed", responseMode: "message",
      type: "user_input_request", requestId: "req-done",
      questions: [{ id: "done", question: "Already answered?", options: [{ label: "Yes", value: "yes" }] }],
      startedAt: null, completedAt: null, updatedAt: "2026-11-05T00:00:00Z", parentItemId: null,
    },
  };
  const requests = {
    "req-apr": { id: "req-apr", kind: "command", status: "pending", responseCapability: { type: "live" } },
    "req-q": { id: "req-q", kind: "user_input", status: "pending", responseCapability: { type: "message" } },
    "req-inherited": { id: "req-inherited", kind: "user_input", status: "pending", responseCapability: { type: "live" } },
    "req-done": { id: "req-done", kind: "user_input", status: "resolved", responseCapability: { type: "message" } },
  };
  useApp.setState({
    threads: { main: shell("main", { pendingRuntimeRequest: { id: "req-apr", kind: "command", blocking: true } }) },
    threadData: { main: { loaded: true, stale: false, runs: {}, subagents: {}, items, requests } },
  });
  await act(async () => root.render(h(PendingThreadCards, { bot, threadId: "main", requestId: "req-apr" })));
  await waitFor(() => host.textContent.includes("Deploy token"));
  assert.equal(host.querySelector("[data-pending-cards]")?.getAttribute("data-pending-cards"), "3");
  assert.match(host.textContent, /Delete the build folder/);
  assert.match(host.textContent, /Pick env\?/);
  assert.match(host.textContent, /Deploy token/);
  assert.doesNotMatch(host.textContent, /Inherited question\?/);
  assert.doesNotMatch(host.textContent, /Already answered\?/);

  // Fallback when unloaded or when shell knows about a request not yet in items.
  await act(async () => {
    useApp.setState({ threadData: { main: { loaded: false, stale: false, runs: {}, subagents: {}, items: {}, requests: {} } } });
  });
  assert.match(host.textContent, /Loading request…/);
  await act(async () => {
    useApp.setState({ threadData: { main: { loaded: true, stale: false, runs: {}, subagents: {}, items: {}, requests: {} } } });
  });
  assert.match(host.textContent, /Open the thread for this request\./);
});
