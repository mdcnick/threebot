import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import { fileURLToPath } from "node:url";

// Real React DOM and store; only the RPC transport boundary is mocked.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://lineage-collapse.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "localStorage", "location", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver = class { observe() {} disconnect() {} } as unknown as typeof ResizeObserver;
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "lineage-collapse-tests", enforce: "pre",
    resolveId: (id) => id.endsWith("virtual:lineage-collapse-tests") ? "\0lineage-collapse-tests" : undefined,
    load: (id) => id === "\0lineage-collapse-tests" ? `
export { createElement, act, StrictMode } from 'react'; export { createRoot } from 'react-dom/client';
export { ThreadFamily, SubagentRow } from ${JSON.stringify(src + "components/ThreadFamily.tsx")};
export { Details } from ${JSON.stringify(src + "components/Details.tsx")};
export { I18nProvider } from ${JSON.stringify(src + "i18n/index.tsx")};
import esCatalog from ${JSON.stringify(fileURLToPath(new URL("../../shared/i18n/locales/es.mts", import.meta.url)))}; export { esCatalog };
export { useApp } from ${JSON.stringify(src + "store.ts")}; export { t3 } from ${JSON.stringify(src + "lib/t3.ts")};` : undefined }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:lineage-collapse-tests", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const dir = await mkdtemp(join(tmpdir(), "lineage-collapse-tests-"));
const filename = join(dir, "entry.mjs");
await writeFile(filename, entryChunk(bundle).code);
const { createElement: h, act, StrictMode, createRoot, ThreadFamily, SubagentRow, Details, I18nProvider, esCatalog, useApp, t3 } = await import(pathToFileURL(filename).href);
after(async () => { for (const c of channels) { c.port1.close(); c.port2.close(); } await window.happyDOM.close(); await rm(dir, { recursive: true }); });

const bot = { slug: "lab", name: "Lab", mainThreadId: "root", workspaceRoot: "/generic/lab", color: "teal", shape: "blob", projectId: "project" };
const shell = (id, extra = {}) => ({ id, title: id, status: "idle", updatedAt: "2026-01-01T00:00:00Z", createdAt: "2026-01-01T00:00:00Z", pendingRuntimeRequest: null, activeRunId: null, latestRunId: null, modelSelection: { instanceId: "codex" }, lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id }, ...extra });
const subItem = (n, extra = {}) => ({ id: `row-${n}`, subagentId: `task-${n}`, type: "subagent", threadId: "root", runId: `run-${n}`, ordinal: n, status: "completed", title: `Task ${n}`, startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-02T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", childThreadId: null, ...extra });
const completedSet = (count, day = (n) => `2026-01-${String(10 + n).padStart(2, "0")}T00:00:00Z`) => {
  const items = {}, extra = {};
  for (let n = 1; n <= count; n++) items[`row-${n}`] = subItem(n, { title: `Done task ${n}`, completedAt: day(n), updatedAt: day(n) });
  return { items, subagents: extra };
};
let host, root, calls;
beforeEach(() => {
  calls = [];
  t3.stream = (_tag, _payload, _callback) => ({ cancel() {}, done: new Promise(() => {}) });
  t3.call = async (tag, payload) => { calls.push({ tag, payload }); if (tag === "orchestration.getThreadFamily") return { threads: [] }; if (tag === "orchestration.getThreadProjection") return { thread: { id: "root", projectId: "project", modelSelection: { instanceId: "codex" } }, runs: [], messages: [], plans: [], providerThreads: [], subagents: [], checkpoints: [] }; return {}; };
  // No selected bot/thread: subscribing the store to a selection would open real T3 streams.
  useApp.setState({ bots: { lab: bot }, historicalBots: {}, threads: { root: shell("root", { title: "Lab" }) }, threadData: { root: { loaded: true, items: {}, subagents: {}, runs: {}, requests: {} } }, previews: {}, machines: [], toast: null });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const render = async (parts, props) => act(async () => root.render(h(ThreadFamily, props)));
const settle = async () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const rows = () => [...host.querySelectorAll("[data-subagent-status]")];
const rowTitles = () => rows().map((row) => [...row.querySelectorAll("span")].map((s) => s.textContent).find((text) => text && text.startsWith("Task")) ?? [...row.querySelectorAll("span")].map((s) => s.textContent).find((text) => text && (text.startsWith("Done task") || text.startsWith("Child"))) ?? row.textContent);
const positions = (titles) => titles.map((title) => { const at = host.textContent.indexOf(title); assert.notEqual(at, -1, `${title} is rendered`); return at; });
const inOrder = (titles) => { const at = positions(titles); assert.deepEqual(at, [...at].sort((a, b) => a - b), `rendered in order: ${titles.join(", ")}`); };
const toggleButton = () => [...host.querySelectorAll("button")].find((b) => /^(Show \d+ more|Show less)$/.test(b.textContent?.trim() ?? ""));
const setParentData = async (data, threadsExtra = {}) => act(async () => {
  useApp.setState((s) => ({ threadData: { ...s.threadData, root: { loaded: true, runs: {}, requests: {}, ...data } }, threads: { ...s.threads, ...threadsExtra } }));
});

test("the section hides when the thread only duplicates itself, and appears when relations arrive", async () => {
  await render(ThreadFamily, { bot, threadId: "root" });
  await settle();
  assert.ok(!host.querySelector("section"), "no ancestors, fallback, subagents or descendants: nothing renders");
  assert.doesNotMatch(host.textContent, /Lineage/);
  assert.ok(calls.some((c) => c.tag === "orchestration.getThreadFamily"), "the family still loads while hidden");
  await setParentData({ items: { "row-1": subItem(1, { title: "Arrived task" }) }, subagents: {} });
  assert.match(host.textContent, /Lineage/);
  assert.match(host.textContent, /Arrived task/);
});

test("a child thread keeps parent and current even without subagents of its own", async () => {
  await act(async () => useApp.setState({ threads: { root: shell("root", { title: "Lab" }), child: shell("child", { title: "Child chat", lineage: { parentThreadId: "root", relationshipToParent: "subagent", rootThreadId: "root" } }) } }));
  await render(ThreadFamily, { bot, threadId: "child" });
  const heading = host.querySelector("section h3");
  assert.equal(heading?.textContent, "Lineage");
  assert.equal(host.querySelector("section")?.getAttribute("aria-labelledby"), heading?.id);
  assert.ok(heading?.id, "heading has a stable id for aria-labelledby");
  assert.match(host.textContent, /Lab/);
  assert.match(host.textContent, /Child chat/);
});

test("the bot main fallback alone keeps the section, while side chats alone do not", async () => {
  await act(async () => useApp.setState({ threads: { root: shell("root", { title: "Lab" }), orphan: shell("orphan", { title: "Orphan chat" }) } }));
  await render(ThreadFamily, { bot, threadId: "orphan" });
  assert.match(host.textContent, /Orphan chat/, "fallback to the bot main thread is a real relation");
  await act(async () => root.render(h(ThreadFamily, { bot, threadId: "root" })));
  await setParentData({ items: {}, subagents: {} }, { side: shell("side", { title: "Sideie", lineage: { parentThreadId: "root", sideChat: true, relationshipToParent: null, rootThreadId: "root" } }) });
  assert.ok(!host.querySelector("section"), "a lone side chat is excluded from lineage");
});

test("zero, one and three history entries show without a disclosure control, with the newest first", async () => {
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData(completedSet(1));
  assert.match(host.textContent, /Done task 1/);
  assert.ok(!toggleButton(), "one history entry needs no expansion");
  await setParentData(completedSet(3));
  inOrder(["Done task 3", "Done task 2", "Done task 1"]);
  assert.ok(!toggleButton(), "three history entries need no expansion");
});

test("four history entries collapse to three behind a labelled native disclosure", async () => {
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData(completedSet(4));
  inOrder(["Done task 4", "Done task 3", "Done task 2"]);
  assert.doesNotMatch(host.textContent, /Done task 1/, "the oldest history entry is behind the disclosure");
  const button = toggleButton();
  assert.ok(button, "a Show more control exists");
  assert.equal(button.type, "button");
  assert.equal(button.textContent?.trim(), "Show 1 more");
  assert.equal(button.getAttribute("aria-expanded"), "false");
  assert.match(button.className, /min-h-11/);
  const controls = button.getAttribute("aria-controls");
  assert.ok(controls, "aria-controls points at the subagents container");
  const newestRow = rows().find((row) => row.textContent.includes("Done task 4"));
  assert.equal(host.querySelector(`#${controls}`)?.contains(newestRow), true, "the controlled container holds the history rows");
  await act(async () => button.click());
  assert.equal(toggleButton()?.textContent?.trim(), "Show less");
  assert.equal(toggleButton()?.getAttribute("aria-expanded"), "true");
  inOrder(["Done task 4", "Done task 3", "Done task 2", "Done task 1"]);
  await act(async () => toggleButton()?.click());
  assert.equal(toggleButton()?.textContent?.trim(), "Show 1 more");
  assert.doesNotMatch(host.textContent, /Done task 1/);
  assert.ok(document.activeElement === toggleButton(), "collapsing from the button keeps focus on the button");
});

test("six history entries count the hidden rows in the disclosure label", async () => {
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData(completedSet(6));
  assert.equal(toggleButton()?.textContent?.trim(), "Show 3 more");
});

test("active, waiting, failed, parked idle and unknown rows always show, ordered by start", async () => {
  const items = {
    "row-old": subItem("old", { title: "Task early runner", status: "running", startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", completedAt: null, runId: "run-old" }),
    "row-new": subItem("new", { title: "Task late runner", status: "running", startedAt: "2026-01-05T00:00:00Z", updatedAt: "2026-01-09T00:00:00Z", completedAt: null, runId: "run-new" }),
    "row-wait": subItem("wait", { title: "Task waiting", status: "waiting", startedAt: "2026-01-03T00:00:00Z", updatedAt: "2026-01-03T00:00:00Z", completedAt: null, runId: "run-wait" }),
    "row-fail": subItem("fail", { title: "Task failed", status: "failed", startedAt: "2026-01-04T00:00:00Z", updatedAt: "2026-01-04T00:00:00Z", completedAt: "2026-01-04T01:00:00Z", runId: "run-fail" }),
    "row-parked": subItem("parked", { title: "Task parked", status: "idle", parked: true, startedAt: "2026-01-06T00:00:00Z", updatedAt: "2026-01-06T00:00:00Z", completedAt: null, runId: "run-parked" }),
    "row-future": subItem("future", { title: "Task future state", status: "mystery-future", startedAt: "2026-01-07T00:00:00Z", updatedAt: "2026-01-07T00:00:00Z", completedAt: null, runId: "run-future" }),
  };
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData({ items: { ...items, ...completedSet(4).items }, subagents: {} });
  for (const title of ["Task early runner", "Task late runner", "Task waiting", "Task failed", "Task parked", "Task future state"]) assert.match(host.textContent, new RegExp(title), `${title} stays visible`);
  inOrder(["Task early runner", "Task waiting", "Task failed", "Task late runner", "Task parked", "Task future state"]);
  assert.match(host.textContent, /Done task 4/, "history still shows its three newest behind the always-visible group");
  assert.doesNotMatch(host.textContent, /Done task 1/);
  assert.equal(toggleButton()?.textContent?.trim(), "Show 1 more");
});

test("descendants dedupe against the effective target from a newer update, not the stale item", async () => {
  const child = shell("child-x", { title: "Child X chat", lineage: { parentThreadId: "root", relationshipToParent: "subagent", rootThreadId: "root" } });
  const item = subItem(1, { title: null, childThreadId: "stale-child", status: "running" });
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData(
    { items: { "row-1": item }, subagents: { "task-1": { id: "task-1", title: null, status: "running", childThreadId: "child-x", result: null, startedAt: "2026-01-01T00:00:00Z", completedAt: null, updatedAt: "2026-01-03T00:00:00Z" } } },
    { "child-x": child },
  );
  assert.equal(host.textContent.split("Child X chat").length - 1, 1, "the descendant is represented once, by the task row");
});

test("a newer remote update frees the stale local descendant to show on its own", async () => {
  const child = shell("child-x", { title: "Child X chat", status: "idle", settledOverride: "settled", settledAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", lineage: { parentThreadId: "root", relationshipToParent: "subagent", rootThreadId: "root" } });
  const item = subItem(1, { title: "Remote task", childThreadId: "child-x", status: "running", updatedAt: "2026-01-02T00:00:00Z" });
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData(
    { items: { "row-1": item }, subagents: { "task-1": { id: "task-1", title: "Remote task", status: "running", childThreadId: null, remoteChild: { environmentId: "mac", threadId: "remote-1", label: "Air M5" }, result: null, startedAt: "2026-01-01T00:00:00Z", completedAt: null, updatedAt: "2026-01-03T00:00:00Z" } } },
    { "child-x": child },
  );
  assert.match(host.textContent, /Remote task/);
  assert.match(host.textContent, /Child X chat/, "the local thread is no longer represented by the task, so it shows as a descendant");
  const freed = rows().find((row) => row.textContent.includes("Child X chat"));
  assert.equal(freed?.getAttribute("data-subagent-status"), "completed", "the freed descendant resolves from its settled shell, not the stale running item (ARGUS-05)");
  assert.match(freed?.textContent ?? "", /Done/);
});

test("pure descendants follow the same history limit through their live conversation status", async () => {
  const descendants = {};
  for (let n = 1; n <= 4; n++) {
    descendants[`desc-${n}`] = shell(`desc-${n}`, {
      title: `Child done ${n}`, status: "idle", settledOverride: "settled", settledAt: `2026-01-${String(10 + n).padStart(2, "0")}T00:00:00Z`, updatedAt: `2026-01-${String(10 + n).padStart(2, "0")}T00:00:00Z`,
      lineage: { parentThreadId: "root", relationshipToParent: "subagent", rootThreadId: "root" },
    });
  }
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData({ items: {}, subagents: {} }, descendants);
  inOrder(["Child done 4", "Child done 3", "Child done 2"]);
  assert.doesNotMatch(host.textContent, /Child done 1/);
  assert.equal(toggleButton()?.textContent?.trim(), "Show 1 more");
});

test("expansion resets when the thread changes, with no flash of the previous thread history", async () => {
  const child = shell("child", { title: "Child chat", lineage: { parentThreadId: "root", relationshipToParent: "subagent", rootThreadId: "root" } });
  const childItems = {};
  for (let n = 1; n <= 4; n++) childItems[`crow-${n}`] = subItem(n, { title: `Child done task ${n}`, completedAt: `2026-01-${String(10 + n).padStart(2, "0")}T00:00:00Z`, updatedAt: `2026-01-${String(10 + n).padStart(2, "0")}T00:00:00Z` });
  await act(async () => useApp.setState((s) => ({ threads: { ...s.threads, child }, threadData: { ...s.threadData, child: { loaded: true, items: childItems, subagents: {}, runs: {}, requests: {} } } })));
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData(completedSet(4));
  await act(async () => toggleButton()?.click());
  assert.match(host.textContent, /Done task 1/, "expanded on the root thread");
  await act(async () => root.render(h(ThreadFamily, { bot, threadId: "child" })));
  assert.doesNotMatch(host.textContent, /Child done task 1/, "the new thread starts collapsed");
  assert.equal(toggleButton()?.textContent?.trim(), "Show 1 more");
  await act(async () => root.render(h(ThreadFamily, { bot, threadId: "root" })));
  // Expansion is derived per thread (expandedThreadId === threadId): the slot still
  // belongs to root, so returning resumes root expanded while child stayed collapsed.
  assert.match(host.textContent, /Done task 1/, "returning to the expanded thread resumes its state");
  assert.equal(toggleButton()?.getAttribute("aria-expanded"), "true");
  await act(async () => root.render(h(ThreadFamily, { bot, threadId: "child" })));
  assert.doesNotMatch(host.textContent, /Child done task 1/, "the other thread is still collapsed");
  assert.equal(toggleButton()?.getAttribute("aria-expanded"), "false");
});

test("a focused row that finishes stays visible until blur while history is full and collapsed", async () => {
  const runnerChild = shell("runner-child", { title: "Runner child", lineage: { parentThreadId: "root", relationshipToParent: "subagent", rootThreadId: "root" } });
  const runner = subItem("runner", { title: "Live runner", status: "running", childThreadId: "runner-child", startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", completedAt: null, runId: "run-runner" });
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData({ items: { ...completedSet(4).items, "row-runner": runner }, subagents: {} }, { "runner-child": runnerChild });
  const link = host.querySelector('a[data-thread-id="runner-child"]');
  assert.ok(link, "the running row is a link to its child thread");
  await act(async () => link.focus());
  assert.ok(document.activeElement === link, "the row link takes focus");
  await setParentData({ items: { ...completedSet(4).items, "row-runner": { ...runner, status: "completed", completedAt: "2026-01-01T12:00:00Z", updatedAt: "2026-01-06T00:00:00Z" } }, subagents: {} }, { "runner-child": runnerChild });
  assert.match(host.textContent, /Live runner/, "the row that just finished is retained under the focused user");
  assert.ok(host.querySelector('a[data-thread-id="runner-child"]') === link, "the focused node is the same DOM node");
  assert.ok(document.activeElement === link, "focus is not lost when running becomes completed");
  await act(async () => link.blur());
  await settle();
  assert.doesNotMatch(host.textContent, /Live runner/, "blur releases the retained row into the collapsed history");
});

test("a hovered row that finishes stays visible until the pointer leaves while history is full and collapsed", async () => {
  const runner = subItem("runner", { title: "Hovered runner", status: "running", startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", completedAt: null, runId: "run-runner" });
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData({ items: { ...completedSet(4).items, "row-runner": runner }, subagents: {} });
  const row = rows().find((candidate) => candidate.textContent.includes("Hovered runner"));
  assert.ok(row, "the running row renders");
  await act(async () => {
    row.dispatchEvent(new window.PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
  });
  await setParentData({ items: { ...completedSet(4).items, "row-runner": { ...runner, status: "completed", completedAt: "2026-01-01T12:00:00Z", updatedAt: "2026-01-06T00:00:00Z" } }, subagents: {} });
  assert.match(host.textContent, /Hovered runner/, "the row under the mouse pointer is retained");
  assert.ok(toggleButton(), "the disclosure stays mounted while the hovered row is retained (ARGUS-06)");
  const retainedRow = rows().find((candidate) => candidate.textContent.includes("Hovered runner")) ?? row;
  await act(async () => {
    retainedRow.dispatchEvent(new window.PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", relatedTarget: document.body }));
  });
  await settle();
  assert.doesNotMatch(host.textContent, /Hovered runner/, "pointer leave releases the retained row");
});

test("the disclosure is a native button that takes focus and toggles on activation", async () => {
  // happy-dom does not synthesize the click a real browser fires for Enter/Space on a
  // native button, so this pins the parts it can prove: type, focusability and the
  // activation click handler with aria-expanded staying in sync.
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData(completedSet(4));
  const button = toggleButton();
  assert.ok(button);
  assert.equal(button.type, "button");
  await act(async () => button.focus());
  assert.ok(document.activeElement === button, "the disclosure is keyboard-focusable");
  await act(async () => button.click());
  assert.equal(toggleButton()?.getAttribute("aria-expanded"), "true", "activation expands the history");
  assert.ok(document.activeElement === toggleButton(), "focus stays on the disclosure after expanding");
  await act(async () => toggleButton()?.click());
  assert.equal(toggleButton()?.getAttribute("aria-expanded"), "false", "activation collapses the history");
  assert.ok(document.activeElement === toggleButton(), "focus stays on the disclosure after collapsing");
});

test("focus moves to the row link when the focused Stop control disappears on completion", async () => {
  const runner = subItem("runner", { title: "Stoppable runner", status: "running", childThreadId: "runner-child", startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", completedAt: null, runId: "run-runner" });
  const runnerChild = shell("runner-child", { title: "Runner child", status: "running", lineage: { parentThreadId: "root", relationshipToParent: "subagent", rootThreadId: "root" } });
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData({ items: { "row-runner": runner }, subagents: {} }, { "runner-child": runnerChild });
  const stop = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Stop task");
  assert.ok(stop, "the running row offers Stop");
  await act(async () => stop.focus());
  assert.ok(document.activeElement === stop);
  await setParentData({ items: { "row-runner": { ...runner, status: "completed", completedAt: "2026-01-02T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z" } }, subagents: {} }, { "runner-child": runnerChild });
  assert.equal([...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Stop task"), undefined, "Stop is gone once completed");
  const link = host.querySelector('a[data-thread-id="runner-child"]');
  assert.ok(document.activeElement === link, "focus recovers to the stable row link instead of the body");
});

test("a touch sequence does not stick hover retention on the row (ARGUS-02)", async () => {
  const runner = subItem("runner", { title: "Touched runner", status: "running", startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", completedAt: null, runId: "run-runner" });
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData({ items: { ...completedSet(4).items, "row-runner": runner }, subagents: {} });
  const row = rows().find((candidate) => candidate.textContent.includes("Touched runner"));
  assert.ok(row);
  await act(async () => {
    row.dispatchEvent(new window.PointerEvent("pointerover", { bubbles: true, pointerType: "touch" }));
    row.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true }));
    row.dispatchEvent(new window.MouseEvent("mouseenter", { bubbles: true }));
  });
  await setParentData({ items: { ...completedSet(4).items, "row-runner": { ...runner, status: "completed", completedAt: "2026-01-01T12:00:00Z", updatedAt: "2026-01-06T00:00:00Z" } }, subagents: {} });
  assert.doesNotMatch(host.textContent, /Touched runner/, "touch compatibility mouse events must not retain the finished row");
  assert.ok(toggleButton(), "the disclosure remains after the touch sequence");
  assert.equal(toggleButton()?.textContent?.trim(), "Show 2 more");
});

test("returning to a thread does not steal focus back to a previously focused row (ARGUS-01)", async () => {
  const runnerChild = shell("runner-child", { title: "Runner child", lineage: { parentThreadId: "root", relationshipToParent: "subagent", rootThreadId: "root" } });
  const runner = subItem("runner", { title: "Live runner", status: "running", childThreadId: "runner-child", startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", completedAt: null, runId: "run-runner" });
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData({ items: { "row-runner": runner }, subagents: {} }, { "runner-child": runnerChild });
  const link = host.querySelector('a[data-thread-id="runner-child"]');
  assert.ok(link);
  await act(async () => link.focus());
  assert.ok(document.activeElement === link);
  await act(async () => root.render(h(ThreadFamily, { bot, threadId: "runner-child" })));
  await settle();
  assert.ok(document.activeElement !== link, "switching threads drops the old focus target");
  await act(async () => root.render(h(ThreadFamily, { bot, threadId: "root" })));
  await settle();
  const backAgain = host.querySelector('a[data-thread-id="runner-child"]');
  assert.ok(backAgain && document.activeElement !== backAgain, "returning to the thread must not resurrect the old focus");
});

test("a section reappearing from null does not steal focus to the disclosure (ARGUS-01)", async () => {
  const runner = subItem("runner", { title: "Vanishing runner", status: "running", startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", completedAt: null, runId: "run-runner" });
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData({ items: { "row-runner": runner }, subagents: {} });
  const stop = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Stop task");
  assert.ok(stop);
  await act(async () => stop.focus());
  assert.ok(document.activeElement === stop);
  await setParentData({ items: {}, subagents: {} });
  assert.ok(!host.querySelector("section"), "the section hides while relations are gone");
  await setParentData(completedSet(4));
  const toggle = toggleButton();
  assert.ok(toggle, "the section reappears with its disclosure");
  assert.ok(document.activeElement !== toggle, "reappearance must not move focus to a never-focused disclosure");
});

test("a child declaring a parent stays visible while the parent shell is missing (ARGUS-03)", async () => {
  const child = shell("child", { title: "Child chat", lineage: { parentThreadId: "root", relationshipToParent: "subagent", rootThreadId: "root" } });
  await act(async () => useApp.setState({ threads: { child } }));
  await render(ThreadFamily, { bot, threadId: "child" });
  assert.ok(host.querySelector("section"), "a declared parent is a known relation even before its shell loads");
  assert.match(host.textContent, /Child chat/);
  await act(async () => useApp.setState((s) => ({ threads: { ...s.threads, root: shell("root", { title: "Lab" }) } })));
  assert.match(host.textContent, /Lab/, "the parent row appears once its shell arrives");
});

test("the disclosure stays mounted with four history entries while the fourth is focus-retained (ARGUS-06)", async () => {
  const runnerChild = shell("runner-child", { title: "Runner child", lineage: { parentThreadId: "root", relationshipToParent: "subagent", rootThreadId: "root" } });
  const runner = subItem("runner", { title: "Live runner", status: "running", childThreadId: "runner-child", startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", completedAt: null, runId: "run-runner" });
  const done3 = { items: { "row-1": subItem(1, { title: "Done task 1", completedAt: "2026-01-11T00:00:00Z", updatedAt: "2026-01-11T00:00:00Z" }), "row-2": subItem(2, { title: "Done task 2", completedAt: "2026-01-12T00:00:00Z", updatedAt: "2026-01-12T00:00:00Z" }), "row-3": subItem(3, { title: "Done task 3", completedAt: "2026-01-13T00:00:00Z", updatedAt: "2026-01-13T00:00:00Z" }) }, subagents: {} };
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData({ items: { ...done3.items, "row-runner": runner }, subagents: {} }, { "runner-child": runnerChild });
  const link = host.querySelector('a[data-thread-id="runner-child"]');
  assert.ok(link);
  await act(async () => link.focus());
  await setParentData({ items: { ...done3.items, "row-runner": { ...runner, status: "completed", completedAt: "2026-01-10T00:00:00Z", updatedAt: "2026-01-14T00:00:00Z" } }, subagents: {} }, { "runner-child": runnerChild });
  assert.match(host.textContent, /Live runner/, "the focused fourth history row is retained");
  const toggle = toggleButton();
  assert.ok(toggle, "the disclosure does not unmount while every history row is visible through retention");
  assert.equal(toggle?.textContent?.trim(), "Show 1 more", "the count never reads Show 0 more");
  await act(async () => link.blur());
  await settle();
  assert.doesNotMatch(host.textContent, /Live runner/);
  assert.ok(toggleButton(), "the disclosure is still there after the retention ends");
});

test("Spanish render localizes fallbacks and the Details header status (ARGUS-07)", async () => {
  globalThis.fetch = (async () => new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } })) as typeof fetch;
  const loaders = { es: async () => esCatalog };
  const untitled = shell("untitled", { title: "", lineage: { parentThreadId: "root", relationshipToParent: "subagent", rootThreadId: "root" } });
  const remote = subItem("remote", { title: "Remote job", status: "running", startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", completedAt: null, remoteChild: { environmentId: "mac", threadId: "remote-9" } });
  const renderEs = async (node) => {
    await act(async () => root.render(h(I18nProvider, { initialLocale: "es", loaders, persist: false, syncDocument: false }, node)));
    for (let i = 0; i < 20 && !host.textContent.includes("Linaje"); i++) await settle();
  };
  await renderEs(h(ThreadFamily, { bot, threadId: "root" }));
  await setParentData({ items: { "row-remote": remote }, subagents: {} }, { untitled });
  for (let i = 0; i < 20 && !host.textContent.includes("Subagente"); i++) await settle();
  assert.match(host.textContent, /Linaje/);
  assert.match(host.textContent, /Subagente/, "an untitled descendant falls back to the localized Subagent label");
  assert.doesNotMatch(host.textContent, /Another machine/);
  const remoteRow = rows().find((row) => row.textContent.includes("Remote job"));
  assert.equal(remoteRow?.tagName, "A");
  assert.match(remoteRow?.getAttribute("title") ?? "", /Otra máquina/, "a remote target without label uses the localized another-machine fallback");
  assert.match(host.textContent, /Trabajando/);
  assert.doesNotMatch(host.textContent, /Working/);
  // Details header status uses the same localized keys.
  await act(async () => useApp.setState({ threads: { root: shell("root", { title: "Lab", status: "idle", settledOverride: "settled", settledAt: "2026-01-01T00:00:00Z" }) } }));
  await renderEs(h(Details, { bot, threadId: "root" }));
  for (let i = 0; i < 20 && !host.textContent.includes("Listo"); i++) await settle();
  const header = [...host.querySelectorAll("p")].find((p) => p.textContent.includes("Listo") || p.textContent.includes("Done"));
  assert.ok(header, "the Details header shows a status line");
  assert.match(header.textContent ?? "", /Listo · Despejado/, "the Details header status and settled suffix are both localized");
  assert.doesNotMatch(header.textContent ?? "", /\b(Done|Settled)\b/);
  // Untitled ancestor and current child rows also localize their fallback title.
  const grandChild = shell("grand", { title: "", lineage: { parentThreadId: "untitled", relationshipToParent: "subagent", rootThreadId: "root" } });
  await act(async () => useApp.setState({ threads: { root: shell("root", { title: "Lab" }), untitled, grand: grandChild } }));
  await renderEs(h(ThreadFamily, { bot, threadId: "grand" }));
  assert.doesNotMatch(host.textContent, /\bSubagent\b/, "untitled ancestor/current rows do not leak English 'Subagent'");
  assert.ok((host.textContent.match(/Subagente/g) ?? []).length >= 2, "both untitled ancestor and current row show localized 'Subagente'");
});

test("stop buttons carry the task title for assistive technology and keep the visible label", async () => {
  const one = subItem(1, { title: "Alpha task", status: "running", startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", completedAt: null });
  const two = subItem(2, { title: "Beta task", status: "running", startedAt: "2026-01-02T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", completedAt: null });
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData({ items: { "row-1": one, "row-2": two }, subagents: {} });
  const stops = [...host.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "Stop task");
  assert.equal(stops.length, 2);
  assert.match(stops[0].getAttribute("aria-label") ?? "", /Alpha task/);
  assert.match(stops[1].getAttribute("aria-label") ?? "", /Beta task/);
  assert.match(stops[0].className, /min-h-9/);
  assert.match(stops[0].className, /max-sm:min-h-11/, "desktop avoids the tall gap while small screens keep the 44px touch target");
  assert.match(stops[0].className, /pointer-coarse:min-h-11/, "coarse-pointer touch devices above 640px also keep the 44px touch target");
});

test("inline SubagentRow keeps remote navigation, stop and result behaviour", async () => {
  const remote = { id: "row-remote", subagentId: "task-remote", type: "subagent", threadId: "root", runId: "run-remote", ordinal: 1, status: "running", title: "Remote job", startedAt: "2026-01-01T00:00:00Z", completedAt: null, updatedAt: "2026-01-01T00:00:00Z", childThreadId: null, remoteChild: { environmentId: "mac", threadId: "remote-1", label: "Air M5" } };
  await act(async () => root.render(h(SubagentRow, { bot, parentThreadId: "root", item: remote })));
  const link = host.querySelector("a");
  assert.match(link?.getAttribute("href") ?? "", /environmentId=mac&threadId=remote-1/);
  assert.equal(link?.getAttribute("title"), "Open Remote job on Air M5");
  const stop = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Stop task");
  assert.ok(stop);
  await act(async () => stop.click());
  const command = calls.find((c) => c.tag === "orchestration.dispatchCommand")?.payload;
  assert.equal(command?.type, "subagent.stop");
  assert.equal(command?.subagentId, "task-remote");
  assert.equal(command?.runId, "run-remote");
  const finished = { ...remote, id: "row-done", subagentId: "task-done", status: "completed", childThreadId: null, remoteChild: undefined, result: "All finished", updatedAt: "2026-01-02T00:00:00Z" };
  await act(async () => root.render(h(SubagentRow, { bot, parentThreadId: "root", item: finished })));
  assert.equal([...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Stop task"), undefined);
  assert.match(host.querySelector("summary")?.textContent ?? "", /^Task result$/);
  assert.match(host.textContent, /All finished/);
});

test("rows use comfortable touch height without losing the status text", async () => {
  await render(ThreadFamily, { bot, threadId: "root" });
  await setParentData({ items: { "row-1": subItem(1, { title: "Tall task" }) }, subagents: {} });
  const row = rows().find((candidate) => candidate.textContent.includes("Tall task"));
  assert.ok(row, "the subagent row renders");
  assert.match(row.className, /min-h-11/);
  assert.match(row.textContent ?? "", /Done/);
});

test("StrictMode preserves focus and pointer retention across simulated ref remounts", async () => {
  const history = [1, 2, 3].map((n) => subItem(n, { title: `History ${n}`, completedAt: `2026-01-0${n + 1}T00:00:00Z`, updatedAt: `2026-01-0${n + 1}T00:00:00Z` }));
  const runner = subItem("run", { title: "Strict runner", status: "running", startedAt: "2026-01-01T00:00:00Z", completedAt: null, updatedAt: "2026-01-01T00:00:00Z" });
  await act(async () => root.render(h(StrictMode, null, h(ThreadFamily, { bot, threadId: "root" }))));
  await setParentData({ items: Object.fromEntries([...history, runner].map((i) => [i.id, i])), subagents: {} }, { "child-run": shell("child-run", { title: "Strict runner" }) });
  const stop = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Stop task");
  assert.ok(stop, "Stop button renders under StrictMode");
  await act(async () => stop.focus());
  assert.equal(document.activeElement, stop);
  await setParentData({ items: Object.fromEntries([...history, runner].map((i) => [i.id, i])), subagents: { "task-run": { id: "task-run", status: "completed", title: "Strict runner", childThreadId: "child-run", completedAt: "2026-01-01T00:05:00Z", updatedAt: "2026-01-01T00:05:00Z" } } }, { "child-run": shell("child-run", { title: "Strict runner", settledAt: "2026-01-01T00:05:00Z" }) });
  const runnerRow = rows().find((row) => row.textContent.includes("Strict runner"));
  assert.ok(runnerRow, "focused row is still retained under StrictMode when finishing into collapsed history");
  assert.equal(document.activeElement, runnerRow, "focus recovers to the row link under StrictMode when Stop unmounts");
});
