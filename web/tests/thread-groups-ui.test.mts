import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// T3 Code's Thread groups in Work and on a Bot's thread card, with the real store and React DOM. Only the
// T3 transports (this machine's and each remote machine's) are mocked.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://thread-groups.test", width: 1280, height: 800 }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "PointerEvent", "KeyboardEvent", "localStorage", "location", "requestAnimationFrame", "cancelAnimationFrame", "MutationObserver", "IntersectionObserver", "ResizeObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
// A remote machine's transport checks its address first; here it never answers, and each test mocks its calls.
globalThis.fetch = () => new Promise<Response>(() => {});
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "thread-groups-entry", resolveId: (id) => id.endsWith("virtual:thread-groups") ? "\0thread-groups" : undefined,
    load: (id) => id === "\0thread-groups" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { WorkPage } from ${JSON.stringify(`${src}components/Work.tsx`)};
      export { WorkRows } from ${JSON.stringify(`${src}components/useWorkOverview.ts`)};
      export { BotThreadsCard } from ${JSON.stringify(`${src}components/BotThreads.tsx`)};
      export { botThreadRows } from ${JSON.stringify(`${src}lib/botThreads.ts`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { readThreadGroupsSetting, subscribeShell, syncRemoteShells } from ${JSON.stringify(`${src}store/threadsSlice.ts`)};
      export { t3, environmentT3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:thread-groups", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const dir = await mkdtemp(join(tmpdir(), "bot-thread-groups-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, WorkPage, WorkRows, BotThreadsCard, botThreadRows, useApp, readThreadGroupsSetting, subscribeShell, syncRemoteShells, t3, environmentT3 } = await import(pathToFileURL(file).href);
after(async () => { for (const c of channels) { c.port1.close(); c.port2.close(); } await window.happyDOM.close(); await rm(dir, { recursive: true, force: true }); });

const at = new Date().toISOString();
const G = { id: "release-checks", name: "Release checks" };
const STUDIO = "studio", ATTIC = "attic";
const studioKey = (id) => `environment:${STUDIO}:${id}`;
const atticKey = (id) => `environment:${ATTIC}:${id}`;
const alpha = { slug: "alpha", name: "Alpha", projectId: "p-alpha", mainThreadId: "main", shape: "blob", color: "blue", createdAt: "2026-01-01", workspaceRoot: "/fixture" };
const beta = { slug: "beta", name: "Beta", projectId: "p-beta", mainThreadId: "beta-main", shape: "blob", color: "red", createdAt: "2026-01-01", workspaceRoot: "/fixture" };
const shell = (id, extra: Record<string, unknown> = {}): Record<string, any> => ({ id, projectId: "p-alpha", title: id, status: "idle", activeRunId: null, latestRunId: null, pendingRuntimeRequest: null, archivedAt: null, latestVisibleMessage: null, latestUserMessageAt: null, lastVisitedAt: at,
  modelSelection: { instanceId: "fixture", model: "fixture-opus" }, runtimeMode: "auto", lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id }, createdAt: at, updatedAt: at, ...extra });
const running = { status: "running", activityRunStatus: "running", activityRunStartedAt: at, activeRunId: "r", latestRunId: "r" };
const done = { status: "completed", latestRunId: "r", latestRunCompletedAt: at };
const threads = () => ({
  main: shell("main", { group: G }),
  docs: shell("docs", { ...running, projectId: "p-beta", title: "Write the notes", group: G }),
  // As syncRemoteShells stores a remote machine's shell: under a scoped key, with that machine's own id.
  [studioKey("ios")]: shell("ios", { ...done, environmentId: STUDIO, title: "Check the iOS build", modelSelection: { instanceId: "fixture", model: "fixture-sonnet" }, group: G }),
  [atticKey("backup")]: shell("backup", { ...running, environmentId: ATTIC, title: "Back up the attic", group: G }),
  "beta-main": shell("beta-main", { projectId: "p-beta", title: "Beta", group: G }),
  launched: shell("launched", { ...running, title: "Ungrouped launch" }),
});
const launch = (threadId) => ({ id: `launch-${threadId}`, threadId: "main", runId: "run", ordinal: 1, status: "completed", type: "dynamic_tool", toolName: "mcp__t3-code__t3_thread_launch", title: null, startedAt: at, completedAt: at, updatedAt: at, parentItemId: null, input: {}, output: { structuredContent: { threadId } } });

const clients: Record<string, any> = {};
let calls;
const mock = (client, environmentId, { refuse = null } = {}) => {
  client.call = async (tag) => { calls.push({ environmentId, tag }); return { threads: [] }; };
  client.stream = () => ({ cancel() {}, done: new Promise(() => {}), live: () => true });
  client.dispatch = async (command) => {
    calls.push({ environmentId, tag: "dispatch", command });
    if (refuse && refuse(command)) throw new Error(refuse(command));
    return { sequence: 1 };
  };
};
const dispatched = (type) => calls.filter((c) => c.tag === "dispatch" && c.command.type === type).map((c) => ({ environmentId: c.environmentId, threadId: c.command.threadId, group: c.command.group, expectedGroup: c.command.expectedGroup }));

let root, host;
beforeEach(() => {
  calls = [];
  mock(t3, "local");
  clients.studio = environmentT3(STUDIO); mock(clients.studio, STUDIO);
  clients.attic = environmentT3(ATTIC); mock(clients.attic, ATTIC);
  useApp.setState({ bots: { alpha, beta }, threads: threads(), threadData: { main: { loaded: true, runs: {}, subagents: {}, items: { l: launch("launched") }, requests: {} } },
    threadGroups: { local: true, [STUDIO]: true, [ATTIC]: false }, toast: null, dialog: null, page: null, selected: null, selectedThreadId: null, settings: { sections: [] },
    providers: [{ instanceId: "fixture", models: [{ slug: "fixture-opus", name: "Opus" }, { slug: "fixture-sonnet", name: "Sonnet" }] }],
    projects: { "p-alpha": { id: "p-alpha", title: "Alpha" }, "p-beta": { id: "p-beta", title: "Beta project" }, [studioKey("p-alpha")]: { id: "p-alpha", title: "Alpha" } },
    machines: [{ environmentId: "env-local", label: "Laptop", local: true, status: "online", route: "local" }, { environmentId: STUDIO, label: "Studio", local: false, status: "online", route: "direct" }, { environmentId: ATTIC, label: "Attic", local: false, status: "online", route: "direct" }] });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
const button = (name, scope = document) => [...scope.querySelectorAll("button")].find((el) => el.textContent.trim() === name || el.getAttribute("aria-label") === name);
const click = async (el) => { assert.ok(el, "control exists"); await act(async () => el.click()); await settle(); };
const menuItem = (label) => [...document.querySelectorAll("[role=menuitem]")].find((el) => el.textContent.includes(label));
const titles = (scope) => [...scope.querySelectorAll("[data-thread-id]")].map((el) => el.getAttribute("data-thread-id"));

const renderCard = () => act(async () => { root.render(h(BotThreadsCard, { bot: alpha })); for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
const expandCard = async () => {
  const toggle = host.querySelector("section.bot-threads > h3 > button");
  assert.ok(toggle, "card disclosure button exists inside h3");
  if (toggle.getAttribute("aria-expanded") !== "true") await click(toggle);
};
const collapseCard = async () => {
  const toggle = host.querySelector("section.bot-threads > h3 > button");
  assert.ok(toggle, "card disclosure button exists inside h3");
  if (toggle.getAttribute("aria-expanded") === "true") await click(toggle);
};

test("the Bot's card lists its group across projects and machines, never another Bot's main or an off machine's thread", async () => {
  const rows = botThreadRows(alpha, threads(), [launch("launched"), launch("docs")], {}, { machines: useApp.getState().threadGroups, mains: new Set(["main", "beta-main"]) });
  assert.deepEqual(rows.map((row) => [row.key, row.threadGroup?.id ?? null]), [["launched", null], ["docs", G.id], [studioKey("ios"), G.id]], "a launched thread in the group is one row, not two");
  await renderCard();
  assert.equal(host.querySelector("section.bot-threads").getAttribute("data-bot-threads-state"), "collapsed");
  assert.equal(host.querySelector("[data-bot-threads-status]").getAttribute("data-bot-threads-status"), "running");
  assert.equal(host.querySelector("[data-bot-threads-summary]").textContent, "2 running · 3 total");
  assert.equal(host.querySelector(`[data-bot-thread-group='${G.id}']`), null, "grouped rows stay collapsed until expanded");
  await expandCard();
  const group = host.querySelector(`[data-bot-thread-group='${G.id}']`);
  assert.ok(group, "the group has its block");
  assert.match(group.querySelector(`[data-thread-group='${G.id}']`).textContent, /Release checks· 2/);
  assert.deepEqual(titles(group), ["docs", "ios"]);
  assert.deepEqual(titles(host).filter((id) => !titles(group).includes(id)), ["launched"], "the ungrouped launch stays outside the heading");
  // Each row shows what differs from the Bot's own conversation: the docs project, the studio and its model.
  const places = [...group.querySelectorAll("[data-thread-place]")].map((el) => el.textContent);
  assert.deepEqual(places, ["LaptopBeta project · Opus", "StudioAlpha · Sonnet"], "a machine differs in the group, so every row names its own");
  assert.ok(group.querySelector(`[data-machine-badge='${STUDIO}']`));
});

test("with Thread groups off, or on an older T3 Code, the card is as before", async () => {
  for (const threadGroups of [{ local: false, [STUDIO]: true }, {}]) {
    await act(async () => useApp.setState({ threadGroups }));
    await renderCard();
    await expandCard();
    assert.equal(host.querySelector("[data-bot-thread-group]"), null);
    assert.equal(host.querySelector("[data-thread-group]"), null);
    assert.deepEqual(titles(host), ["launched"]);
  }
});

test("rename changes every member on its own machine, checked against the group it had", async () => {
  // The studio had Thread groups off during an earlier rename, so its member still has the old name.
  const old = { id: G.id, name: "Old checks" };
  useApp.setState((s) => ({ threads: { ...s.threads, [studioKey("ios")]: { ...s.threads[studioKey("ios")], group: old } } }));
  await renderCard();
  await expandCard();
  await click(button(`Group actions for ${G.name}`));
  await click(menuItem("Rename group"));
  const input = host.querySelector("input[aria-label='Group name']");
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, "Ship it");
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await click(button("Save"));
  const renamed = { id: G.id, name: "Ship it" };
  // Like T3's group menu, a rename reaches every loaded member, a hand-grouped Bot's main thread too;
  // it is still not listed or owned here.
  assert.deepEqual(dispatched("thread.group.set").sort((a, b) => a.threadId.localeCompare(b.threadId)), [
    { environmentId: "local", threadId: "beta-main", group: renamed, expectedGroup: G },
    { environmentId: "local", threadId: "docs", group: renamed, expectedGroup: G },
    { environmentId: STUDIO, threadId: "ios", group: renamed, expectedGroup: old },
    { environmentId: "local", threadId: "main", group: renamed, expectedGroup: G },
  ], "the off machine's thread is left alone");
  assert.equal(host.querySelector("input[aria-label='Group name']"), null, "the form closes");
});

test("a machine that refuses puts the others back and says why", async () => {
  mock(clients.studio, STUDIO, { refuse: (command) => command.group?.name === "Ship it" || command.group === null ? "Thread groups is off on this machine. Turn it on in its Settings → Labs." : null });
  await renderCard();
  await expandCard();
  await click(button(`Group actions for ${G.name}`));
  await click(menuItem("Ungroup"));
  const sent = dispatched("thread.group.set");
  const forward = sent.filter((c) => c.group === null);
  const back = sent.filter((c) => c.group?.id === G.id);
  assert.deepEqual(forward.map((c) => c.threadId).sort(), ["beta-main", "docs", "ios", "main"]);
  assert.deepEqual(back.map((c) => [c.environmentId, c.threadId, c.expectedGroup]).sort(), [["local", "beta-main", null], ["local", "docs", null], ["local", "main", null]], "only the threads that changed go back, checked against their new state");
  assert.equal(useApp.getState().toast, "Thread groups is off on Studio. Nothing changed.");
  assert.equal(useApp.getState().threadGroups[STUDIO], false, "the refusing machine now reads as off");
});

test("settle and remove act on the threads under the heading", async () => {
  await renderCard();
  await expandCard();
  await click(button(`Group actions for ${G.name}`));
  await click(menuItem("Settle group"));
  assert.deepEqual(dispatched("thread.settle").map((c) => [c.environmentId, c.threadId]).sort(), [["local", "docs"], [STUDIO, "ios"]], "the Bot's own conversation stays open");
  await click(button(`Group actions for ${G.name}`));
  await click(menuItem("Remove from group"));
  await click(menuItem("Check the iOS build"));
  assert.deepEqual(dispatched("thread.group.set"), [{ environmentId: STUDIO, threadId: "ios", group: null, expectedGroup: G }]);
  mock(clients.studio, STUDIO, { refuse: () => "Unknown command thread.settle" });
  await click(button(`Group actions for ${G.name}`));
  await click(menuItem("Settle group"));
  assert.match(useApp.getState().toast, /^Studio refused it \(Unknown command thread\.settle\)\. 1 of 2 threads stayed open\.$/);
});

test("Remove from group is offered when the heading lists one thread of a larger group", async () => {
  // Only the Bot's own conversation and one launch are grouped: the card lists the launch alone.
  useApp.setState((s) => ({ threads: { ...s.threads, [studioKey("ios")]: { ...s.threads[studioKey("ios")], group: null }, "beta-main": { ...s.threads["beta-main"], group: null } } }));
  await renderCard();
  await expandCard();
  await click(button(`Group actions for ${G.name}`));
  await click(menuItem("Remove from group"));
  await click(menuItem("Write the notes"));
  assert.deepEqual(dispatched("thread.group.set"), [{ environmentId: "local", threadId: "docs", group: null, expectedGroup: G }]);
});

test("a remote group member stays after this machine's shell snapshot", async () => {
  syncRemoteShells(useApp.getState().machines);
  let push;
  t3.stream = (tag, _payload, onChunk) => { if (tag === "orchestration.subscribeShell") push = onChunk; return { cancel() {}, done: new Promise(() => {}), live: () => true }; };
  subscribeShell();
  const local = threads();
  await act(async () => push({ kind: "snapshot", snapshot: { projects: [], threads: [local.main, local.docs, local.launched] } }));
  assert.ok(useApp.getState().threads[studioKey("ios")], "the studio's live shell keeps its thread");
  syncRemoteShells([]);
  await act(async () => push({ kind: "snapshot", snapshot: { projects: [], threads: [local.main, local.docs, local.launched] } }));
  assert.equal(useApp.getState().threads[studioKey("ios")], undefined, "a machine no longer streamed is dropped as before");
});

test("Work groups rows that share a group in each section, with per-row differences and the same actions", async () => {
  const row = (id, extra) => ({ id, bot: alpha, inApp: true, title: threads()[id].title, threadGroup: G, place: { environmentId: threads()[id].environmentId ?? null, projectId: threads()[id].projectId, model: threads()[id].modelSelection.model }, ...extra });
  const rows = [
    row("docs", { group: "working", status: "Working", at }),
    { id: "launched", bot: alpha, inApp: true, title: "Ungrouped launch", group: "working", status: "Working", at },
    row(studioKey("ios"), { group: "done", status: "Completed", at }),
    row("main", { group: "done", status: "Completed", at }),
    { id: atticKey("backup"), bot: alpha, inApp: true, title: "Back up the attic", threadGroup: null, group: "working", status: "Working", at },
  ];
  await act(async () => root.render(h(WorkRows.Provider, { value: rows }, h(WorkPage, {}))));
  await settle();
  const sections = [...host.querySelectorAll("section")];
  const working = sections.find((s) => s.querySelector("h2")?.textContent === "Working");
  const finished = sections.find((s) => s.querySelector("h2")?.textContent === "Done");
  assert.equal(working.querySelectorAll("[data-work-group]").length, 1);
  assert.match(working.querySelector("[data-thread-group]").textContent, /Release checks· 1/);
  assert.match(finished.querySelector("[data-thread-group]").textContent, /Release checks· 2/);
  const order = [...working.querySelectorAll("[data-work-row]")].map((el) => el.querySelector(".break-words").textContent);
  assert.deepEqual(order, ["Write the notes", "Ungrouped launch", "Back up the attic"], "the group sits at its first row; the off machine's row is a plain row");
  const places = [...finished.querySelectorAll("[data-thread-place]")].map((el) => el.textContent);
  assert.deepEqual(places, ["StudioAlpha · Sonnet", "LaptopAlpha · Opus"], "machine and model differ, and a project id is only the same project on one machine");
  // Opening Work reads each machine's setting again, in case it changed in T3 Code.
  assert.deepEqual(calls.filter((c) => c.tag === "server.getSettings").map((c) => c.environmentId).sort(), ["attic", "local", "studio"]);
  await click(button(`Group actions for ${G.name}`, finished));
  await click(menuItem("Settle group"));
  assert.deepEqual(dispatched("thread.settle").map((c) => [c.environmentId, c.threadId]), [[STUDIO, "ios"]], "Settle in Work also leaves the Bot's conversation open");
});

test("each machine's setting is read from getSettings, or an older config, and an unreachable one keeps its value", async () => {
  useApp.setState({ threadGroups: {} });
  t3.call = async (tag) => { calls.push({ tag }); if (tag === "server.getSettings") return { threadGroupsEnabled: true }; throw new Error("no"); };
  clients.studio.call = async (tag) => { if (tag === "server.getSettings") throw new Error("Unknown method"); return { settings: { linkedEnvironmentsEnabled: true } }; };
  clients.attic.call = async () => { throw new Error("Couldn't reach the linked machine"); };
  await readThreadGroupsSetting(); await readThreadGroupsSetting(STUDIO); await readThreadGroupsSetting(ATTIC);
  assert.deepEqual(useApp.getState().threadGroups, { local: true, [STUDIO]: false });
  useApp.setState({ threadGroups: { [ATTIC]: true } });
  await readThreadGroupsSetting(ATTIC);
  assert.equal(useApp.getState().threadGroups[ATTIC], true);
});

test("a group arrives and changes live through the shell stream's thread.updated, as T3 sends for thread.group.set", async () => {
  let push;
  t3.stream = (tag, _payload, onChunk) => { if (tag === "orchestration.subscribeShell") push = onChunk; return { cancel() {}, done: new Promise(() => {}), live: () => true }; };
  useApp.setState({ threads: {} });
  subscribeShell();
  const plain = threads();
  for (const id of ["main", "docs", "launched"]) delete plain[id].group;
  await act(async () => push({ kind: "snapshot", snapshot: { projects: [], threads: [plain.main, plain.docs, plain.launched] } }));
  await renderCard();
  await expandCard();
  assert.equal(host.querySelector("[data-bot-thread-group]"), null);
  assert.deepEqual(titles(host), ["launched"]);
  await act(async () => { push({ kind: "thread.updated", thread: { ...plain.main, group: G } }); push({ kind: "thread.updated", thread: { ...plain.docs, group: G } }); });
  await settle();
  assert.equal(useApp.getState().threads.docs.group.id, G.id);
  assert.deepEqual(titles(host.querySelector("[data-bot-thread-group]")), ["docs"]);
  await act(async () => push({ kind: "thread.updated", thread: { ...plain.docs, group: null } }));
  await settle();
  assert.equal(host.querySelector("[data-bot-thread-group]"), null, "ungrouped live");
});

test("collapsing and reopening keeps an in-flight group action locked and scrolling closes the group menu", async () => {
  const pending: Array<() => void> = [];
  const defer = (client, environmentId) => {
    client.dispatch = (command) => {
      calls.push({ environmentId, tag: "dispatch", command });
      return new Promise((resolve) => { pending.push(() => resolve({ sequence: 1 })); });
    };
  };
  defer(t3, "local");
  defer(clients.studio, STUDIO);

  await renderCard();
  await expandCard();

  // Scrolling the inner list closes an open group menu so it never floats detached from its trigger.
  await click(button(`Group actions for ${G.name}`));
  assert.ok(document.querySelector("[role=menu]"), "group menu opens");
  await act(async () => host.querySelector("[data-bot-threads-list]").dispatchEvent(new window.Event("scroll", { bubbles: false })));
  assert.equal(document.querySelector("[role=menu]"), null, "inner list scroll closes the group menu");

  // Starting Settle group locks the group even across collapse and reopen until the pending commands resolve.
  await click(button(`Group actions for ${G.name}`));
  await click(menuItem("Settle group"));
  assert.equal(dispatched("thread.settle").length, 2, "settle dispatched once for each member");
  assert.equal(button(`Group actions for ${G.name}`).disabled, true, "actions button is locked while pending");

  await collapseCard();
  await expandCard();
  const reopenedButton = button(`Group actions for ${G.name}`);
  assert.equal(reopenedButton.disabled, true, "busy lock survives collapse and reopen");
  await click(reopenedButton);
  assert.equal(document.querySelector("[role=menu]"), null, "locked button does not reopen menu");
  assert.equal(dispatched("thread.settle").length, 2, "no duplicate commands while pending");

  await act(async () => { for (const resolve of pending.splice(0)) resolve(); });
  await settle();
  assert.equal(button(`Group actions for ${G.name}`).disabled, false, "actions button unlocks after completion");
});
