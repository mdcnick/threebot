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

// The "Threads this Bot opened" card with the real store and React DOM; only the T3 transport is mocked.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://bot-threads.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "PointerEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "bot-threads-test-entry", resolveId: (id) => id.endsWith("virtual:bot-threads") ? "\0bot-threads" : undefined,
    load: (id) => id === "\0bot-threads" ? `
      export { createElement, act, useLayoutEffect } from "react";
      export { createRoot } from "react-dom/client";
      export * from ${JSON.stringify(`${src}components/BotThreads.tsx`)};
      export * from ${JSON.stringify(`${src}lib/botThreads.ts`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:bot-threads", write: false },
});
const dir = await mkdtemp(join(tmpdir(), "bot-threads-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, useLayoutEffect, createRoot, BotThreadsCard, botThreadRows, launchedThreads, t3AppLink, useApp, t3 } = await import(pathToFileURL(file).href);
after(async () => { for (const c of channels) { c.port1.close(); c.port2.close(); } await window.happyDOM.close(); await rm(dir, { recursive: true, force: true }); });

const at = "2026-11-30T10:00:00.000Z";
const bot = { slug: "lab", name: "Lab", projectId: "project", mainThreadId: "main", shape: "blob", color: "blue" };
const shell = (id, extra = {}) => ({ id, projectId: "project", title: id, status: "idle", activeRunId: null, latestRunId: null, pendingRuntimeRequest: null, archivedAt: null, latestVisibleMessage: null, latestUserMessageAt: null, lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id }, createdAt: at, updatedAt: at, ...extra });
const child = (id, extra = {}) => shell(id, { lineage: { parentThreadId: "main", relationshipToParent: "subagent", rootThreadId: "main" }, ...extra });
const running = { status: "running", activityRunStatus: "running", activityRunStartedAt: at, activeRunId: "r", latestRunId: "r" };
const finished = (status) => ({ status, latestRunId: "r", latestRunCompletedAt: at });
const launch = (threadId, environmentId = null, toolName = "mcp__t3-code__t3_thread_launch") => ({
  id: `launch-${threadId}`, threadId: "main", runId: "run", ordinal: 1, status: "completed", type: "dynamic_tool", toolName, title: null, startedAt: at, completedAt: at, updatedAt: at, parentItemId: null, input: { title: threadId, ...(environmentId ? { environmentId } : {}) },
  output: { content: "{}", structuredContent: { threadId, status: "preparing" } },
});

test("launch ids come from successful t3_thread_launch and create_threads results only", () => {
  assert.deepEqual(launchedThreads([launch("mcp:a"), launch("b", "mac", "create_threads")]), [{ threadId: "mcp:a", environmentId: null }, { threadId: "b", environmentId: "mac" }]);
  const failed = { ...launch("c"), output: { isError: true, structuredContent: { threadId: "c" } } };
  const other = { ...launch("d"), toolName: "mcp__t3-code__t3_thread_send" };
  assert.deepEqual(launchedThreads([failed, other]), []);
  // What the live stream sends: acceptCompactTurnItems reduces the result to { threadId }.
  const compact = { ...launch("f"), output: { threadId: "mcp:f" }, outputOmitted: true };
  assert.deepEqual(launchedThreads([compact]), [{ threadId: "mcp:f", environmentId: null }]);
});

test("rows are the Bot's unsettled, unarchived children and launches, with status and time", () => {
  const threads = {
    main: shell("main", running),
    work: child("work", { ...running, title: "Build card" }),
    ask: child("ask", { ...running, pendingRuntimeRequest: { id: "q", kind: "user_input", blocking: true } }),
    done: child("done", finished("completed")),
    broke: child("broke", finished("failed")),
    settled: child("settled", { ...finished("completed"), settledAt: at, settledOverride: null }),
    forced: child("forced", { ...finished("completed"), settledOverride: "settled" }),
    reopened: child("reopened", { ...finished("completed"), settledAt: at, settledOverride: "active" }),
    halted: child("halted", finished("interrupted")),
    gone: child("gone", { ...finished("completed"), archivedAt: at }),
    side: shell("side", { ...running, lineage: { parentThreadId: "main", relationshipToParent: "fork", rootThreadId: "main", sideChat: true } }),
    step: child("step", { ...running, lineage: { parentThreadId: "main", relationshipToParent: "subagent", rootThreadId: "main", workflowStep: true } }),
    launched: shell("launched", running),
    stranger: shell("stranger", running),
  };
  const rows = botThreadRows(bot, threads, [launch("launched")]);
  assert.deepEqual(rows.map((r) => [r.key, r.status]), [["work", "running"], ["ask", "waiting"], ["done", "done"], ["broke", "failed"], ["reopened", "done"], ["halted", "stopped"], ["launched", "running"]]);
  assert.equal(rows[0].at, at);
  assert.equal(rows[0].title, "Build card");
});

test("remote launches resolve to their environment-keyed shell", () => {
  const key = "environment:mac:mcp%3Ax";
  const rows = botThreadRows(bot, { main: shell("main"), [key]: shell(key, { ...running, environmentId: "mac" }) }, [launch("mcp:x", "mac")]);
  assert.deepEqual(rows.map((r) => [r.key, r.threadId, r.environmentId]), [[key, "mcp:x", "mac"]]);
});

test("desktop links use the T3 app scheme, touch devices the hosted handoff", () => {
  assert.equal(t3AppLink("env 1", "mcp:a", false), "t3code://threads/env%201/mcp%3Aa");
  assert.equal(t3AppLink("env 1", "mcp:a", true), "https://app.t3.codes/threads/env%201/mcp%3Aa");
});

let root, host;
beforeEach(() => {
  t3.call = async () => ({ threads: [] });
  t3.dispatch = async () => ({ sequence: 1 });
  t3.stream = () => ({ cancel() {}, done: new Promise(() => {}), live: () => true });
  useApp.setState({ bots: { lab: bot }, threads: { main: shell("main"), work: child("work", { ...running, title: "Build card" }) }, threadData: {}, machines: [{ environmentId: "env-local", local: true }], selected: null, selectedThreadId: null });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });
const render = (target = bot) => act(async () => root.render(h(BotThreadsCard, { bot: target })));
const section = () => host.querySelector("section.bot-threads");
const toggle = () => host.querySelector("section.bot-threads > h3 > button");
const expand = async () => {
  const button = toggle();
  assert.ok(button, "disclosure toggle renders inside h3");
  if (button.getAttribute("aria-expanded") !== "true") await act(async () => button.click());
};
const row = () => host.querySelector("a[data-thread-id='work']");

test("the card is hidden when the Bot opened nothing", async () => {
  useApp.setState({ threads: { main: shell("main") } });
  await render();
  assert.equal(host.querySelector("section"), null);
});

test("starts collapsed by default with aggregate status dot and summary, and toggles open and closed", async () => {
  await render();
  assert.equal(section().getAttribute("aria-label"), "Threads this Bot opened");
  assert.equal(section().getAttribute("data-bot-threads-state"), "collapsed");
  assert.equal(toggle().getAttribute("aria-expanded"), "false");
  assert.equal(toggle().getAttribute("aria-controls"), null);
  assert.equal(row(), null, "thread rows stay hidden until expanded");
  assert.equal(host.querySelector("[data-bot-threads-list]"), null);
  const dot = toggle().querySelector("[data-bot-threads-status]");
  assert.equal(dot.getAttribute("data-bot-threads-status"), "running");
  assert.match(dot.className, /text-accent.*motion-safe:animate-pulse/);
  assert.equal(toggle().querySelector("[data-bot-threads-summary]").textContent, "1 running");
  assert.doesNotMatch(toggle().querySelector("svg").getAttribute("class") ?? "", /rotate-180/);

  await act(async () => toggle().click());
  assert.equal(section().getAttribute("data-bot-threads-state"), "expanded");
  assert.equal(toggle().getAttribute("aria-expanded"), "true");
  const panelId = toggle().getAttribute("aria-controls");
  assert.ok(panelId, "aria-controls points to the expanded list");
  const list = host.querySelector("[data-bot-threads-list]");
  assert.equal(list.id, panelId);
  assert.match(list.className, /max-h-\[40vh\].*overflow-y-auto/);
  assert.match(toggle().querySelector("svg").getAttribute("class") ?? "", /rotate-180/);
  assert.ok(row(), "thread rows render once expanded");

  await act(async () => toggle().click());
  assert.equal(section().getAttribute("data-bot-threads-state"), "collapsed");
  assert.equal(toggle().getAttribute("aria-expanded"), "false");
  assert.equal(row(), null, "collapsing hides thread rows again");
});

test("aggregate status dot and summary reflect urgency priority (waiting > running > failed > done > stopped)", async () => {
  useApp.setState({
    threads: {
      main: shell("main"),
      ask: child("ask", { ...running, pendingRuntimeRequest: { id: "q", kind: "user_input", blocking: true } }),
      work1: child("work1", running),
      work2: child("work2", running),
      done: child("done", finished("completed")),
    },
  });
  await render();
  let dot = toggle().querySelector("[data-bot-threads-status]");
  assert.equal(dot.getAttribute("data-bot-threads-status"), "waiting");
  assert.match(dot.className, /text-attention/);
  assert.doesNotMatch(dot.className, /animate-pulse/, "only running pulses");
  assert.equal(toggle().querySelector("[data-bot-threads-summary]").textContent, "1 waiting · 2 running · 4 total");

  // When every row is urgent, omit the redundant total.
  await act(async () => useApp.setState({
    threads: {
      main: shell("main"),
      ask: child("ask", { ...running, pendingRuntimeRequest: { id: "q", kind: "user_input", blocking: true } }),
      work1: child("work1", running),
    },
  }));
  assert.equal(toggle().querySelector("[data-bot-threads-summary]").textContent, "1 waiting · 1 running");

  // Failed takes precedence over done/stopped.
  await act(async () => useApp.setState({
    threads: {
      main: shell("main"),
      broke: child("broke", finished("failed")),
      done: child("done", finished("completed")),
    },
  }));
  dot = toggle().querySelector("[data-bot-threads-status]");
  assert.equal(dot.getAttribute("data-bot-threads-status"), "failed");
  assert.match(dot.className, /text-danger/);
  assert.doesNotMatch(dot.className, /animate-pulse/);
  assert.equal(toggle().querySelector("[data-bot-threads-summary]").textContent, "1 failed · 2 total");

  // Done takes precedence over stopped and names both statuses in text, not color alone.
  await act(async () => useApp.setState({
    threads: {
      main: shell("main"),
      done: child("done", finished("completed")),
      halted: child("halted", finished("interrupted")),
    },
  }));
  dot = toggle().querySelector("[data-bot-threads-status]");
  assert.equal(dot.getAttribute("data-bot-threads-status"), "done");
  assert.match(dot.className, /text-success/);
  assert.equal(toggle().querySelector("[data-bot-threads-summary]").textContent, "1 done · 1 stopped");

  // Stopped only.
  await act(async () => useApp.setState({
    threads: {
      main: shell("main"),
      halted: child("halted", finished("interrupted")),
    },
  }));
  dot = toggle().querySelector("[data-bot-threads-status]");
  assert.equal(dot.getAttribute("data-bot-threads-status"), "stopped");
  assert.match(dot.className, /text-muted/);
  assert.equal(toggle().querySelector("[data-bot-threads-summary]").textContent, "1 stopped");
});

test("switching Bots, changing mainThreadId, or clearing rows resets expanded state on first commit", async () => {
  const other = { ...bot, slug: "other", name: "Other", mainThreadId: "other-main" };
  const fresh = { ...bot, mainThreadId: "fresh-main" };
  useApp.setState({
    bots: { lab: bot, other },
    threads: {
      main: shell("main"),
      work: child("work", { ...running, title: "Build card" }),
      "other-main": shell("other-main"),
      "other-work": shell("other-work", { ...running, title: "Other work", lineage: { parentThreadId: "other-main", relationshipToParent: "subagent", rootThreadId: "other-main" } }),
      "fresh-main": shell("fresh-main"),
      "fresh-work": shell("fresh-work", { ...running, title: "Fresh work", lineage: { parentThreadId: "fresh-main", relationshipToParent: "subagent", rootThreadId: "fresh-main" } }),
    },
  });
  const commits = [];
  function Probe({ target }) {
    useLayoutEffect(() => {
      commits.push({
        slug: target.slug,
        main: target.mainThreadId,
        state: section()?.getAttribute("data-bot-threads-state") ?? null,
        links: host.querySelectorAll("a[data-thread-id]").length,
      });
    });
    return h(BotThreadsCard, { bot: target });
  }
  const renderProbe = (target) => act(async () => root.render(h(Probe, { target })));

  await renderProbe(bot);
  await expand();
  assert.equal(section().getAttribute("data-bot-threads-state"), "expanded");

  commits.length = 0;
  await renderProbe(other);
  assert.equal(commits[0]?.state, "collapsed", "switching Bots commits collapsed immediately without an open flash");
  assert.equal(commits[0]?.links, 0);
  assert.equal(toggle().getAttribute("aria-expanded"), "false");

  await expand();
  assert.equal(section().getAttribute("data-bot-threads-state"), "expanded");
  commits.length = 0;
  await renderProbe(fresh);
  assert.equal(commits[0]?.state, "collapsed", "switching mainThreadId commits collapsed immediately without an open flash");
  assert.equal(commits[0]?.links, 0);

  await expand();
  assert.equal(section().getAttribute("data-bot-threads-state"), "expanded");
  await act(async () => useApp.setState((s) => ({ threads: { ...s.threads, "fresh-work": { ...s.threads["fresh-work"], settledOverride: "settled" } } })));
  assert.equal(section(), null, "all threads settled hides the card");
  await act(async () => useApp.setState((s) => ({ threads: { ...s.threads, "fresh-work": { ...s.threads["fresh-work"], settledOverride: "active" } } })));
  assert.equal(section().getAttribute("data-bot-threads-state"), "collapsed", "reappearing rows start collapsed");
});

test("elapsed timer runs only while expanded, refreshes on reopen, and cleans up on collapse", async () => {
  const realNow = Date.now;
  const realSetInterval = window.setInterval;
  const realClearInterval = window.clearInterval;
  let fakeNow = Date.parse(at) + 60_000;
  const activeIntervals = new Set();
  let nextId = 1;
  Date.now = () => fakeNow;
  window.setInterval = (() => { const id = nextId++; activeIntervals.add(id); return id; }) as unknown as typeof window.setInterval;
  window.clearInterval = ((id) => { activeIntervals.delete(id); }) as unknown as typeof window.clearInterval;
  try {
    await render();
    assert.equal(activeIntervals.size, 0, "collapsed card does not schedule an elapsed timer");
    await expand();
    assert.equal(activeIntervals.size, 1, "expanding starts the elapsed timer");
    assert.match(row().textContent, /1m/);
    await act(async () => toggle().click());
    assert.equal(activeIntervals.size, 0, "collapsing clears the elapsed timer");
    fakeNow = Date.parse(at) + 5 * 60_000;
    await expand();
    assert.equal(activeIntervals.size, 1);
    assert.match(row().textContent, /5m/, "reopening refreshes elapsed time immediately");
  } finally {
    Date.now = realNow;
    window.setInterval = realSetInterval;
    window.clearInterval = realClearInterval;
  }
});

test("a tap opens T3; right-click opens the thread in Threebot", async () => {
  await render();
  await expand();
  assert.equal(row().getAttribute("href"), "t3code://threads/env-local/work");
  assert.match(row().querySelector("span[aria-hidden]").className, /text-accent.*motion-safe:animate-pulse/, "running is accent and pulses only without reduced motion");
  const click = new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  await act(async () => row().dispatchEvent(click));
  assert.equal(useApp.getState().selectedThreadId, null, "a plain click stays a link to T3");
  const menu = new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
  await act(async () => row().dispatchEvent(menu));
  assert.equal(menu.defaultPrevented, true);
  assert.equal(useApp.getState().selectedThreadId, "work");
});

test("a long-press opens the thread in Threebot and swallows the click that follows", async () => {
  await render();
  await expand();
  await act(async () => row().dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" })));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 600)));
  assert.equal(useApp.getState().selectedThreadId, "work");
  const click = new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  await act(async () => row().dispatchEvent(click));
  assert.equal(click.defaultPrevented, true, "the release does not also open T3");
  useApp.setState({ selectedThreadId: null });
  await act(async () => row().dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" })));
  await act(async () => row().dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true, pointerType: "touch" })));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 600)));
  assert.equal(useApp.getState().selectedThreadId, null, "a short tap is not a long-press");
});
