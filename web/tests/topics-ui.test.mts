import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// A Bot's topics in the chat header and in details, the gateway's word on routine runs, and Back between
// conversations. The real components, store and React DOM; only the transport and the browser history are stand-ins.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://topics-ui.test", width: 1400, height: 900 }));
for (const key of ["window", "document", "navigator", "location", "HTMLElement", "HTMLButtonElement", "Element", "Node", "Event", "MouseEvent", "PointerEvent", "KeyboardEvent", "localStorage", "matchMedia", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key as keyof typeof window] });
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);

// Browser history as App drives it: entries, an index, and Back that fires popstate after the current task.
const entries: unknown[] = [];
let index = -1;
const history = {
  get state() { return entries[index] ?? null; },
  get length() { return entries.length; },
  pushState(state: unknown) { entries.splice(index + 1, Infinity, structuredClone(state)); index += 1; },
  replaceState(state: unknown) { if (index < 0) index = 0; entries[index] = structuredClone(state); },
  back() { if (index <= 0) return; index -= 1; const state = entries[index]; setTimeout(() => window.dispatchEvent(Object.assign(new window.Event("popstate"), { state }))); },
};
Object.defineProperty(globalThis, "history", { configurable: true, value: history });

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "topics-ui-test-entry",
    resolveId: (id) => id.endsWith("virtual:topics-ui") ? "\0topics-ui" : undefined,
    load: (id) => id === "\0topics-ui" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export * from ${JSON.stringify(`${src}components/Topics.tsx`)};
      export * from ${JSON.stringify(`${src}lib/navigation.ts`)};
      export { I18nProvider } from ${JSON.stringify(`${src}i18n/index.tsx`)};
      export { backToThread, leavingThread, loadRoutineOrigins, switchThread, topicsOf, useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { api } from ${JSON.stringify(`${src}lib/api.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:topics-ui", write: false },
});
const dir = await mkdtemp(join(tmpdir(), "topics-ui-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const {
  createElement: h, act, createRoot, I18nProvider, TopicsButton, TopicList, useTopics, backToThread, leavingThread, loadRoutineOrigins, switchThread, topicsOf, useApp, api, t3,
  navigationFor, pushNavigation, readNavigation, replaceNavigation, restoreNavigation,
} = await import(pathToFileURL(file).href);
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

type Patch = Record<string, unknown>;
type Shell = { id: string; title: string };
const at = "2026-12-01T10:00:00.000Z";
const minute = (n: number) => new Date(Date.parse(at) + n * 60_000).toISOString();
const bot = { slug: "roka", name: "Roka", projectId: "project", mainThreadId: "main", workspaceRoot: "/bots/roka", shape: "blob", color: "blue" };
const shell = (id: string, title: string, activity: number, extra: Patch = {}) => ({
  id, projectId: "project", title, status: "idle", activeRunId: null, latestRunId: null, pendingRuntimeRequest: null, archivedAt: null,
  latestUserMessageAt: minute(activity), latestUserAuthoredMessageAt: minute(activity), latestRunCompletedAt: null, createdBy: "user", settledOverride: null, settledAt: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id }, createdAt: at, updatedAt: minute(activity), lastVisitedAt: minute(activity), ...extra,
});
const closed = { settledOverride: "settled", settledAt: minute(100) };
const threads = {
  main: shell("main", "Roka", 0),
  a: shell("a", "Which e-reader", 50, { pendingRuntimeRequest: { id: "q", kind: "user_input", blocking: true } }),
  b: shell("b", "Japan trip", 40, { latestRunId: "r", latestRunCompletedAt: minute(45) }),
  c: shell("c", "Solar quotes", 30, { status: "running", activeRunId: "r" }),
  d: shell("d", "Tax questions", 20),
  x: shell("x", "Old laptop", 10, closed),
  y: shell("y", "Birthday ideas", 5, closed),
};

let roots: { render: (node: unknown) => void; unmount: () => void }[] = [];
beforeEach(() => {
  entries.length = 0; index = -1;
  window.localStorage.clear();
  mock.method(t3, "dispatch", async () => ({ sequence: 1 }));
  mock.method(t3, "call", async () => ({}));
  mock.method(api, "threadPreviews", async () => ({}));
  useApp.setState({ selected: "roka", selectedThreadId: null, page: null, selectedRoom: null, projectItemId: null, exchangeBotSlug: null, detailsOpen: false, dialog: null, connection: "closed", settings: null,
    threads, threadData: {}, tasks: [], rooms: {}, routineOrigins: {}, bots: { roka: bot }, historicalBots: {} });
});
afterEach(async () => {
  for (const root of roots) await act(async () => { root.unmount(); });
  roots = [];
  document.body.innerHTML = "";
  mock.restoreAll();
});

async function render(node: unknown) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push(root);
  await act(async () => { root.render(h(I18nProvider, { initialLocale: "en", persist: false }, node)); });
  return container;
}
/** The chat header: its Topics control with the Bot's topics. */
const Header = ({ threadId }: { threadId: string | null }) => h(TopicsButton, { bot, topics: useTopics(bot), threadId });
const click = (element: Element | null | undefined) => act(async () => { assert.ok(element, "the element is there"); (element as HTMLElement).click(); });
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve)); });
const popover = () => document.querySelector<HTMLElement>(".anchored-popover");
const rowTexts = (root: ParentNode) => Array.from(root.querySelectorAll(".topic-row")).map((row) => row.querySelector(".truncate")?.textContent);
const state = (root: ParentNode, title: string) => Array.from(root.querySelectorAll(".topic-row")).find((row) => row.textContent?.includes(title))?.querySelector(".topic-row-state");

test("the header control shows nothing until the Bot has a topic", async () => {
  useApp.setState({ threads: { main: threads.main } });
  const container = await render(h(Header, { threadId: null }));
  assert.equal(container.innerHTML, "");
});

test("the header control counts topics and their news; its popover lists the main chat, the open ones, and the closed ones folded", async () => {
  const focusedWhileHidden: boolean[] = [];
  const focus = window.HTMLElement.prototype.focus;
  mock.method(window.HTMLElement.prototype, "focus", function (this: HTMLElement, ...args: unknown[]) {
    const box = this.closest<HTMLElement>(".anchored-popover");
    if (box) focusedWhileHidden.push(box.style.visibility === "hidden");
    return focus.apply(this, args as []);
  });
  const container = await render(h(Header, { threadId: null }));
  const trigger = container.querySelector<HTMLButtonElement>(".topics-trigger")!;
  assert.equal(trigger.getAttribute("aria-label"), "Topics (6), 2 have news", "a question and a reply are news; work going on isn't");
  assert.equal(trigger.querySelector(".topics-count")?.textContent, "6");
  assert.ok(trigger.querySelector(".topics-news"));

  await click(trigger);
  const box = popover()!;
  assert.equal(trigger.getAttribute("aria-controls"), box.id);
  assert.deepEqual(rowTexts(box), ["Main chat", "Which e-reader", "Japan trip", "Solar quotes", "Tax questions", "Closed · 2"]);
  assert.deepEqual(["Which e-reader", "Japan trip", "Solar quotes"].map((title) => state(box, title)?.textContent), ["Needs you", "Replied", "Working"]);
  assert.equal(state(box, "Tax questions")?.tagName, "TIME", "a quiet topic says when it last moved");
  assert.equal(box.querySelector('[aria-current="true"]')?.textContent, "Main chat");
  const first = box.querySelector(".topic-row");
  assert.equal(document.activeElement, first, "focus moves to the first button");
  assert.deepEqual(focusedWhileHidden, [false], "focused once, after the popover was placed");

  const toggle = box.querySelector<HTMLButtonElement>(".topic-closed-toggle")!;
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  await click(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.deepEqual(rowTexts(popover()!).slice(-2), ["Old laptop", "Birthday ideas"]);
});

test("the closed group starts unfolded when the open conversation is closed, and marks it", async () => {
  const container = await render(h(Header, { threadId: "y" }));
  assert.equal(container.querySelector(".topics-trigger")?.getAttribute("aria-label"), "Topics (6), 2 have news");
  await click(container.querySelector(".topics-trigger"));
  const box = popover()!;
  assert.equal(box.querySelector(".topic-closed-toggle")?.getAttribute("aria-expanded"), "true");
  assert.equal(box.querySelector('[aria-current="true"]')?.textContent?.startsWith("Birthday ideas"), true);
});

test("picking a topic opens it and closes the popover; the details list has the same rows", async () => {
  const container = await render(h(Header, { threadId: null }));
  await click(container.querySelector(".topics-trigger"));
  await click(Array.from(popover()!.querySelectorAll(".topic-row")).find((row) => row.textContent?.includes("Japan trip")));
  assert.equal(useApp.getState().selectedThreadId, "b");
  assert.equal(popover(), null);

  const details = await render(h(TopicList, { bot, threadId: "b" }));
  assert.equal(details.querySelector("h3")?.textContent, "Topics");
  assert.deepEqual(rowTexts(details), ["Main chat", "Which e-reader", "Japan trip", "Solar quotes", "Tax questions", "Closed · 2"]);
  assert.equal(details.querySelector('[aria-current="true"]')?.textContent?.startsWith("Japan trip"), true);
  await click(details.querySelector(".topic-row"));
  assert.equal(useApp.getState().selectedThreadId, null, "the first row is the main conversation");
});

test("a topic that may be a routine's run is asked about once, and stays listed when the gateway can't say", async () => {
  const brief = { id: "brief", title: "Morning brief", projectId: "project", threadId: null };
  const run = shell("run", "Morning brief", 60, { latestRunId: "r1" });
  const asked: Record<string, string>[] = [];
  mock.method(api, "threadPreviews", async (stamps: Record<string, string>) => { asked.push(stamps); return { run: {} }; });
  useApp.setState({ connection: "open", tasks: [brief], threads: { ...threads, run } });
  const details = await render(h(TopicList, { bot, threadId: null }));
  await settle();
  assert.deepEqual(asked, [{ run: run.updatedAt }], "one request, for the one thread");
  assert.equal(useApp.getState().routineOrigins.run, false);
  assert.equal(rowTexts(details)[1], "Morning brief", "the user started it: listed");
  await act(async () => { useApp.setState({ threads: { ...threads, run: { ...run, updatedAt: minute(70) } } }); });
  await act(async () => { await loadRoutineOrigins(["run"]); });
  await settle();
  assert.equal(asked.length, 1, "a first run never changes: not asked again");

  mock.method(api, "threadPreviews", async () => { throw new Error("offline"); });
  const other = shell("other", "Morning brief", 65, { latestRunId: "r2" });
  await act(async () => { useApp.setState({ threads: { ...threads, run, other } }); });
  await settle();
  assert.equal(useApp.getState().routineOrigins.other, null);
  assert.equal(rowTexts(details).filter((title) => title === "Morning brief").length, 2, "a failed answer keeps it listed");
});

test("more than one request's worth of doubtful threads are all asked about, also when the gateway fails", async () => {
  const brief = { id: "brief", title: "Morning brief", projectId: "project", threadId: null };
  const runs = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`run-${i}`, shell(`run-${i}`, "Morning brief", i, { latestRunId: "r" })]));
  const asked: number[] = [];
  mock.method(api, "threadPreviews", async (stamps: Record<string, string>) => { asked.push(Object.keys(stamps).length); throw new Error("offline"); });
  useApp.setState({ connection: "open", tasks: [brief], threads: { main: threads.main, ...runs } });
  await render(h(TopicList, { bot, threadId: null }));
  await settle();
  assert.deepEqual(asked, [50, 10]);
  assert.equal(topicsOf(bot).topics.length, 60, "none stays hidden");
});

test("a routine's run the user replied to is no topic anywhere, and neither are threads kept from a lost pairing", () => {
  const brief = { id: "brief", title: "Morning brief", projectId: "project", threadId: null };
  const run = shell("run", "Morning brief", 60, { latestRunId: "r1" });
  useApp.setState({ tasks: [brief], threads: { ...threads, run }, routineOrigins: { run: true } });
  assert.equal(topicsOf(bot).keys.has("run"), false);
  assert.equal(topicsOf(bot).keys.has("a"), true);
  assert.equal(topicsOf(bot), topicsOf(bot), "the same state gives the same object");

  const desk = { ...bot, slug: "desk-bot", environmentId: "desk", activeEnvironmentId: "desk" };
  const key = (id: string) => `environment:desk:${id}`;
  const state = { bots: { "desk-bot": desk }, threads: { [key("main")]: threads.main, [key("a")]: threads.a } };
  useApp.setState({ ...state, machines: [{ environmentId: "desk", route: "direct", status: "online" }] });
  assert.deepEqual([...topicsOf(desk).keys], [key("a")]);
  useApp.setState({ machines: [{ environmentId: "desk", route: "linked", status: "online" }] });
  assert.equal(topicsOf(desk).topics.length, 0);
  useApp.setState({ machines: null });
});

test("opening a closed topic elsewhere unfolds the closed ones in details", async () => {
  const container = await render(h(TopicList, { bot, threadId: null }));
  assert.equal(container.querySelector(".topic-closed-toggle")?.getAttribute("aria-expanded"), "false");
  await act(async () => { roots.at(-1)!.render(h(I18nProvider, { initialLocale: "en", persist: false }, h(TopicList, { bot, threadId: "x" }))); });
  assert.equal(container.querySelector('[aria-current="true"]')?.textContent?.startsWith("Old laptop"), true);
});

/** What App.tsx does with history: record each change of conversation, restore on popstate. */
function followHistory() {
  let restoring = false;
  const onPop = (event: Event & { state?: unknown }) => {
    const route = readNavigation(event.state);
    if (!route) return;
    restoring = true;
    const s = useApp.getState();
    useApp.setState({ ...restoreNavigation(route, { ...s.historicalBots, ...s.bots }), detailsOpen: s.detailsOpen });
    restoring = false;
  };
  window.addEventListener("popstate", onPop);
  const unsubscribe = useApp.subscribe((s: Record<string, unknown>, prev: Record<string, unknown>) => {
    if (restoring || (s.selected === prev.selected && s.selectedThreadId === prev.selectedThreadId)) return;
    (leavingThread() ? replaceNavigation : pushNavigation)(navigationFor(useApp.getState(), false));
  });
  return () => { window.removeEventListener("popstate", onPop); unsubscribe(); };
}
const current = () => readNavigation(history.state) as { view: string; threadId: string | null };
const move = async (threadId: string) => { await act(async () => { switchThread(bot, threadId); }); await settle(); };

test("Back: the main chat into a topic is a step, topic to topic takes its place, and the main chat again goes back", async () => {
  history.replaceState({ view: "list" });
  pushNavigation(navigationFor(useApp.getState(), false));
  const stop = followHistory();
  try {
    await move("a");
    assert.deepEqual([entries.length, index, current().threadId], [3, 2, "a"], "pushed");
    await move("b");
    assert.deepEqual([entries.length, index, current().threadId], [3, 2, "b"], "replaced");
    await move("main");
    assert.deepEqual([index, current().view, current().threadId], [1, "chat", null], "went back to the main chat");
    assert.equal(useApp.getState().selectedThreadId, null);
  } finally { stop(); }
});

test("Back: a topic's own Back returns to the main chat it was opened over, also after moving to another topic", async () => {
  history.replaceState({ view: "list" });
  pushNavigation(navigationFor(useApp.getState(), false));
  const stop = followHistory();
  try {
    await move("a");
    await move("b");
    await act(async () => { backToThread(bot, null); });
    await settle();
    assert.deepEqual([index, current().view, current().threadId], [1, "chat", null]);
    assert.equal(useApp.getState().selectedThreadId, null);
  } finally { stop(); }
});

test("Back: from a link straight into a topic, the main chat takes its place", async () => {
  useApp.setState({ selectedThreadId: "a" });
  replaceNavigation(navigationFor(useApp.getState(), false));
  const stop = followHistory();
  try {
    await move("main");
    assert.deepEqual([entries.length, index, current().view, current().threadId], [1, 0, "chat", null]);
    assert.equal(useApp.getState().selectedThreadId, null);
  } finally { stop(); }
});

test("Back: a pick in the details covering a phone's chat leaves neither the details nor the topic behind", async () => {
  history.replaceState({ view: "list" });
  pushNavigation(navigationFor(useApp.getState(), true));
  const stop = followHistory();
  try {
    await move("a");
    pushNavigation({ view: "overlay", slug: "roka", threadId: "a", details: true, dialog: null });
    await move("main");
    assert.deepEqual([index, current().view, current().threadId], [1, "chat", null], "the main chat, right above the list");
  } finally { stop(); }
});

test("Back: with no chat under the details, as after narrowing the window, a pick takes their place", async () => {
  history.replaceState({ view: "list" });
  pushNavigation({ view: "overlay", slug: "roka", threadId: null, details: true, dialog: null });
  const stop = followHistory();
  try {
    await move("a");
    assert.deepEqual([entries.length, index, current().view, current().threadId], [2, 1, "chat", "a"]);
    assert.equal(useApp.getState().selectedThreadId, "a");
  } finally { stop(); }
});
