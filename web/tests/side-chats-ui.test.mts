import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import type { MessageCatalog } from "../../shared/i18n/index.mts";

// Issue #401: several side chats per conversation, and an obvious way to start another one. The real
// side-chat components, store and React DOM; only the T3 transport is mocked.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://side-chats-ui.test", width: 1400, height: 900 }));
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "Element", "Node", "Event", "MouseEvent", "PointerEvent", "KeyboardEvent", "localStorage", "matchMedia", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key as keyof typeof window] });
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "side-chats-ui-test-entry",
    resolveId: (id) => id.endsWith("virtual:side-chats-ui") ? "\0side-chats-ui" : undefined,
    load: (id) => id === "\0side-chats-ui" ? `
      export { createElement, act, StrictMode } from "react";
      export { createRoot } from "react-dom/client";
      export * from ${JSON.stringify(`${src}components/SideChat.tsx`)};
      export * from ${JSON.stringify(`${src}components/SideChatPanels.tsx`)};
      export * from ${JSON.stringify(`${src}components/AnchoredPopover.tsx`)};
      export { sideChatSignals, sideChatState } from ${JSON.stringify(`${src}lib/sideChats.ts`)};
      export { I18nProvider } from ${JSON.stringify(`${src}i18n/index.tsx`)};
      export { closeSideChat, useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:side-chats-ui", write: false },
});
const dir = await mkdtemp(join(tmpdir(), "side-chats-ui-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const {
  createElement: h, act, StrictMode, createRoot, I18nProvider, closeSideChat, useApp, t3,
  SideChatsButton, SideChatSheet, SideChatPill, SideChatList, computePopoverPlacement, sideChatSignals, sideChatState,
} = await import(pathToFileURL(file).href);
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

const at = "2026-12-01T10:00:00.000Z";
const later = "2026-12-01T11:00:00.000Z";
const bot = { slug: "roka", name: "Roka", projectId: "project", mainThreadId: "main", shape: "blob", color: "blue" };
type Patch = Record<string, unknown>;
const shell = (id: string, extra: Patch = {}) => ({ id, projectId: "project", title: id, status: "idle", activeRunId: null, latestRunId: null, pendingRuntimeRequest: null, archivedAt: null, lastVisitedAt: null, latestRunCompletedAt: null, lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id }, createdAt: at, updatedAt: at, ...extra });
const side = (id: string, extra: Patch = {}) => shell(id, { lineage: { parentThreadId: "main", relationshipToParent: "fork", rootThreadId: "main", sideChat: true }, ...extra });
const replied = { latestRunCompletedAt: later };
const working = { status: "running", activeRunId: "r" };
const needsYou = { pendingRuntimeRequest: { id: "q" } };

type Command = { type: string; targetThreadId?: string; threadId?: string; onlyIfUnused?: boolean };
let sent: Command[] = [];
let roots: { unmount: () => void }[] = [];
beforeEach(() => {
  sent = [];
  window.localStorage.clear();
  mock.method(t3, "dispatch", async (command: Command) => {
    sent.push(command);
    if (command.type === "thread.fork" && command.targetThreadId) {
      const id = command.targetThreadId;
      useApp.setState((s: { threads: Record<string, unknown> }) => ({ threads: { ...s.threads, [id]: side(id, { title: "Side chat", updatedAt: "2026-12-02T00:00:00.000Z" }) } }));
    }
    return { sequence: 1 };
  });
  mock.method(t3, "call", async () => ({}));
  useApp.setState({ runtimeFeatures: { sideChats: true }, selected: "roka", selectedThreadId: null, page: null, selectedRoom: null, exchangeBotSlug: null, detailsOpen: false, deletingSideChats: {}, pendingSideChatForks: {}, threads: { main: shell("main") }, threadData: {}, bots: { roka: bot }, historicalBots: {}, sideChat: null });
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
const setThreads = (threads: Record<string, unknown>) => act(async () => { useApp.setState({ threads: { main: shell("main"), ...threads } }); });
const click = (element: Element | null | undefined) => act(async () => { assert.ok(element, "the element is there"); (element as HTMLElement).click(); });
const key = (target: Element | Document, name: string) => act(async () => { target.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
const byText = (root: ParentNode, selector: string, text: string) => Array.from(root.querySelectorAll(selector)).find((element) => element.textContent?.includes(text));
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); });
const popover = () => document.querySelector<HTMLElement>(".side-chats-popover");

test("signals put what needs you first, then fresh replies, then work still going", () => {
  const chats = [side("a", working), side("b", replied), side("c"), side("d", needsYou)];
  assert.deepEqual(sideChatSignals(chats).map((signal: { thread: { id: string } }) => signal.thread.id), ["d", "b", "a"]);
  assert.equal(sideChatState(side("e", { ...replied, lastVisitedAt: "2026-12-01T12:00:00.000Z" })), null);
});

test("the header control is there with no side chats, and its popover explains them and starts one", async () => {
  const container = await render(h(SideChatsButton, { bot, threadId: "main" }));
  const trigger = container.querySelector<HTMLButtonElement>(".side-chats-trigger")!;
  assert.ok(trigger, "the Side chats control shows in the header");
  assert.equal(trigger.getAttribute("aria-label"), "Side chats");
  assert.equal(trigger.getAttribute("aria-haspopup"), "dialog");
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(trigger.querySelector(".side-chats-count"), null, "no count badge without side chats");
  assert.match(trigger.textContent ?? "", /Side chats/);

  await click(trigger);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  const box = popover()!;
  assert.equal(box.getAttribute("role"), "dialog");
  assert.equal(trigger.getAttribute("aria-controls"), box.id);
  assert.equal(document.getElementById(box.getAttribute("aria-labelledby")!)?.textContent, "Side chats");
  assert.match(box.textContent ?? "", /Start a separate detour chat without interrupting your main conversation\. You can bring its result back whenever you're ready\./);
  const create = byText(box, "button", "New side chat") as HTMLButtonElement;
  assert.ok(create, "the popover offers New side chat");
  assert.equal(document.activeElement, create, "focus moves into the popover");

  await click(create);
  await settle();
  const fork = sent.find((command) => command.type === "thread.fork");
  assert.ok(fork, "New side chat forks the conversation");
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: fork.targetThreadId });
  assert.equal(popover(), null, "the popover closes once the side chat opens");
  assert.equal(trigger.querySelector(".side-chats-count")?.textContent, "1");
});

test("the header control counts side chats, lists each with its state, and opens the one clicked", async () => {
  await setThreads({ a: side("a", { title: "Why clamp?", ...replied }), b: side("b", { title: "Rename plan", updatedAt: later, ...working }), other: shell("other") });
  const container = await render(h(SideChatsButton, { bot, threadId: "main" }));
  const trigger = container.querySelector<HTMLButtonElement>(".side-chats-trigger")!;
  assert.equal(trigger.querySelector(".side-chats-count")?.textContent, "2");
  assert.equal(trigger.getAttribute("aria-label"), "Side chats (2), 2 have news");
  assert.ok(trigger.querySelector(".side-chats-news"), "a dot says some have news");

  await click(trigger);
  const box = popover()!;
  assert.equal(box.querySelector("h2")?.textContent, "Side chats · 2");
  const rows = Array.from(box.querySelectorAll(".side-chat-row"));
  assert.deepEqual(rows.map((row) => row.textContent), ["Rename planWorking", "Why clamp?Replied"]);
  assert.ok(byText(box, "button", "New side chat"), "New side chat stays one click away");

  // Arrow keys walk the popover's buttons.
  assert.equal(document.activeElement, rows[0]);
  await key(rows[0], "ArrowDown");
  assert.equal(document.activeElement, rows[1]);

  await click(rows[1]);
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "a" });
  assert.equal(popover(), null);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
});

test("Escape closes the popover and gives focus back, without closing an open side chat", async () => {
  await setThreads({ a: side("a") });
  useApp.setState({ sideChat: { parentThreadId: "main", threadId: "a" } });
  const container = await render(h(SideChatsButton, { bot, threadId: "main" }));
  const trigger = container.querySelector<HTMLButtonElement>(".side-chats-trigger")!;
  await click(trigger);
  assert.ok(popover());
  assert.equal(popover()!.querySelector('[aria-current="true"]')?.textContent, "a", "the open side chat is marked");
  await key(document.activeElement!, "Escape");
  assert.equal(popover(), null);
  assert.equal(document.activeElement, trigger);
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "a" });

  // A click elsewhere closes it too.
  await click(trigger);
  await act(async () => { document.body.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true })); });
  assert.equal(popover(), null);
});

test("the header control hides where side chats can't start", async () => {
  useApp.setState({ runtimeFeatures: { sideChats: false } });
  let container = await render(h(SideChatsButton, { bot, threadId: "main" }));
  assert.equal(container.querySelector(".side-chats-trigger"), null, "an old server");
  await act(async () => { useApp.setState({ runtimeFeatures: { sideChats: true }, threads: { main: shell("main"), child: shell("child", { lineage: { parentThreadId: "main", relationshipToParent: "subagent", rootThreadId: "main" } }) } }); });
  container = await render(h(SideChatsButton, { bot, threadId: "child" }));
  assert.equal(container.querySelector(".side-chats-trigger"), null, "a subagent");
  await act(async () => { useApp.setState({ threads: { main: shell("main", { archivedAt: at }) } }); });
  container = await render(h(SideChatsButton, { bot, threadId: "main" }));
  assert.equal(container.querySelector(".side-chats-trigger"), null, "an archived conversation");
});

test("the sheet offers New side chat, and tabs between side chats once there are two", async () => {
  await setThreads({ a: side("a", { title: "First" }) });
  const sheet = () => h(SideChatSheet, { bot, parentThreadId: "main", threadId: useApp.getState().sideChat?.threadId ?? "a" }, h("div", { id: "conversation" }));
  useApp.setState({ sideChat: { parentThreadId: "main", threadId: "a" } });
  const container = await render(h(() => { useApp((s: { sideChat: unknown }) => s.sideChat); return sheet(); }));
  assert.equal(container.querySelector('[role="tablist"]'), null, "one side chat needs no tabs");
  const create = byText(container, ".side-chat-strip button", "New side chat") as HTMLButtonElement;
  assert.ok(create, "the sheet has New side chat");

  await click(create);
  await settle();
  const fork = sent.find((command) => command.type === "thread.fork")!;
  assert.equal(useApp.getState().sideChat?.threadId, fork.targetThreadId, "the new side chat opens in the sheet");
  const tablist = container.querySelector('[role="tablist"]')!;
  assert.ok(tablist, "two side chats get tabs");
  assert.equal(tablist.getAttribute("aria-label"), "Switch side chat");
  const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  assert.deepEqual(tabs.map((tab) => tab.textContent), ["Side chat", "First"]);
  const selected = tabs.find((tab) => tab.getAttribute("aria-selected") === "true")!;
  assert.equal(selected.textContent, "Side chat");
  assert.equal(selected.tabIndex, 0);
  const panel = container.querySelector('[role="tabpanel"]')!;
  assert.equal(panel.getAttribute("aria-labelledby"), selected.id);
  assert.equal(selected.getAttribute("aria-controls"), panel.id);
  assert.ok(panel.querySelector("#conversation"), "the conversation is the tab panel");

  // Arrows move focus between tabs; a click switches.
  selected.focus();
  await key(selected, "ArrowRight");
  assert.equal(document.activeElement, tabs[1]);
  await click(tabs[1]);
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "a" });
  assert.equal(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent, "First");
  // Switching tabs while the sheet stays open does NOT eagerly delete the empty tab left behind,
  // so switching back immediately never races with a background delete.
  assert.deepEqual(sent.filter((command) => command.type === "thread.delete"), []);
  await click(tabs[0]);
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: fork.targetThreadId });
  // Closing the sheet cleans up abandoned empty side chats with onlyIfUnused.
  await act(async () => { closeSideChat(); });
  assert.ok(sent.some((command) => command.type === "thread.delete" && command.threadId === fork.targetThreadId && command.onlyIfUnused === true));
});

test("a tab shows when another side chat has news", async () => {
  await setThreads({ a: side("a", { title: "First" }), b: side("b", { title: "Second", ...needsYou }) });
  useApp.setState({ sideChat: { parentThreadId: "main", threadId: "a" } });
  const container = await render(h(SideChatSheet, { bot, parentThreadId: "main", threadId: "a" }, h("div")));
  const second = byText(container, '[role="tab"]', "Second")!;
  assert.equal(second.querySelector('[role="img"]')?.getAttribute("aria-label"), "Needs you");
});

test("the pill shows one side chat's news, and a count that opens the list when several have news", async () => {
  await setThreads({ a: side("a", { title: "Why clamp?", ...replied }), b: side("b", { title: "Quiet" }) });
  let container = await render(h(SideChatPill, { bot, parentThreadId: "main" }));
  let pill = container.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  assert.equal(pill.textContent, "Why clamp?Replied");
  assert.equal(pill.getAttribute("aria-haspopup"), null);
  await click(pill);
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "a" });

  await act(async () => { useApp.setState({ sideChat: null }); });
  await setThreads({ a: side("a", { title: "Why clamp?", ...replied }), b: side("b", { title: "Rename", ...needsYou }), c: side("c", { title: "Tests", ...working }) });
  container = await render(h(SideChatPill, { bot, parentThreadId: "main" }));
  pill = container.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  assert.match(pill.textContent ?? "", /^3 side chatsNeeds you3$/);
  assert.equal(pill.querySelector(".side-chats-count")?.textContent, "3");
  assert.equal(pill.getAttribute("aria-label"), "Show all side chats: 3 side chats, Needs you");
  assert.equal(pill.getAttribute("aria-expanded"), "false");
  await click(pill);
  assert.equal(pill.getAttribute("aria-expanded"), "true");
  const rows = Array.from(popover()!.querySelectorAll(".side-chat-row")).map((row) => row.textContent);
  assert.equal(rows.length, 3, "every side chat is in the list, none hidden behind the first");
  assert.ok(rows.includes("RenameNeeds you"));
  assert.ok(byText(popover()!, "button", "New side chat"));
});

test("Bot details always shows Side chats: what they are and New side chat when there are none", async () => {
  const container = await render(h(SideChatList, { bot, parentThreadId: "main" }));
  const section = container.querySelector("section")!;
  assert.ok(section, "the section shows with no side chats");
  const heading = document.getElementById(section.getAttribute("aria-labelledby")!)!;
  assert.equal(heading.textContent, "Side chats");
  assert.match(section.textContent ?? "", /Start a separate detour chat without interrupting your main conversation/);
  const create = byText(section, "button", "New side chat") as HTMLButtonElement;
  assert.ok(create);

  await click(create);
  await settle();
  assert.ok(sent.some((command) => command.type === "thread.fork"), "New side chat starts one");
  assert.equal(heading.textContent, "Side chats · 1");
  assert.doesNotMatch(section.textContent ?? "", /Start a separate detour chat/, "the hint goes once there is one");
});

test("Bot details lists several side chats with a count, and opens the one clicked", async () => {
  await setThreads({ a: side("a", { title: "Why clamp?" }), b: side("b", { title: "Rename", updatedAt: later, ...working }) });
  const container = await render(h(SideChatList, { bot, parentThreadId: "main" }));
  const section = container.querySelector("section")!;
  assert.equal(document.getElementById(section.getAttribute("aria-labelledby")!)?.textContent, "Side chats · 2");
  const rows = Array.from(section.querySelectorAll(".side-chat-row"));
  assert.deepEqual(rows.map((row) => row.textContent), ["RenameWorking", "Why clamp?"]);
  await click(rows[1]);
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "a" });
});

test("Bot details keeps existing side chats listed where new ones can't start, and hides an empty section there", async () => {
  useApp.setState({ runtimeFeatures: { sideChats: false } });
  let container = await render(h(SideChatList, { bot, parentThreadId: "main" }));
  assert.equal(container.querySelector("section"), null);
  await setThreads({ a: side("a", { title: "Old" }) });
  container = await render(h(SideChatList, { bot, parentThreadId: "main" }));
  assert.ok(container.querySelector(".side-chat-row"));
  assert.equal(byText(container, "button", "New side chat"), undefined);
});

test("labels follow the chosen language, including the default Side chat title", async () => {
  await setThreads({ a: side("a", { title: "Side chat", ...replied }), b: side("b", { title: "Why clamp?", updatedAt: later }) });
  useApp.setState({ sideChat: { parentThreadId: "main", threadId: "a" } });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push(root);
  const { catalog } = await import("../../shared/i18n/locales/de.mts") as { catalog: MessageCatalog };
  const wrap = (node: unknown) => h(I18nProvider, { initialLocale: "de", persist: false, loaders: { de: async () => catalog } }, node);
  await act(async () => {
    root.render(wrap(h("div", {}, h(SideChatList, { bot, parentThreadId: "main" }), h(SideChatSheet, { bot, parentThreadId: "main", threadId: "a" }, h("div")))));
  });
  await settle();
  assert.equal(container.querySelector("h3")?.textContent, "Nebenchats · 2");
  assert.ok(byText(container, "button", "Neuer Nebenchat"));
  assert.equal(container.querySelector(".side-chat-title")?.textContent, "Nebenchat");
  assert.deepEqual(Array.from(container.querySelectorAll('[role="tab"]')).map((tab) => tab.textContent), ["Why clamp?", "Nebenchat"]);
  assert.deepEqual(Array.from(container.querySelectorAll(".side-chat-list .side-chat-row")).map((row) => row.textContent), ["Why clamp?", "NebenchatBeantwortet"]);

  // Single-signal pill also localizes the default title.
  await act(async () => { useApp.setState({ sideChat: null }); root.render(wrap(h(SideChatPill, { bot, parentThreadId: "main" }))); });
  await settle();
  assert.equal(container.querySelector(".side-chat-pill")?.textContent, "NebenchatBeantwortet");
});

test("opening or creating a side chat from Details closes the mobile Details drawer, but keeps desktop Details open", async () => {
  await setThreads({ a: side("a", { title: "First" }) });
  const container = await render(h(SideChatList, { bot, parentThreadId: "main" }));

  // Mobile overlay layout: opening an existing side chat closes Details so the sheet is visible.
  const originalMatchMedia = globalThis.matchMedia;
  const setNarrow = (matches: boolean) => {
    const stub = (() => ({ matches, media: "", onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
    Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: stub });
    Object.defineProperty(window, "matchMedia", { configurable: true, value: stub });
  };
  try {
    setNarrow(true);
    await act(async () => { useApp.setState({ detailsOpen: true }); });
    await click(container.querySelector(".side-chat-row"));
    assert.equal(useApp.getState().detailsOpen, false, "mobile Details drawer closes when opening a side chat");
    assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "a" });

    // Mobile overlay layout: creating a new side chat also closes Details.
    await act(async () => { useApp.setState({ detailsOpen: true }); });
    await click(byText(container, "button", "New side chat"));
    await settle();
    assert.equal(useApp.getState().detailsOpen, false, "mobile Details drawer closes when creating a side chat");

    // Desktop layout: Details stays open.
    setNarrow(false);
    await act(async () => { useApp.setState({ detailsOpen: true }); });
    await click(container.querySelector(".side-chat-row"));
    assert.equal(useApp.getState().detailsOpen, true, "desktop Details stays open");
  } finally {
    Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: originalMatchMedia });
    Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
  }
});

test("archived Bot hides New side chat in SideChatList even when existing side chats remain", async () => {
  await setThreads({ a: side("a", { title: "Old detour" }) });
  let container = await render(h(SideChatList, { bot, parentThreadId: "main", archived: true }));
  assert.ok(container.querySelector(".side-chat-row"), "existing side chats stay visible");
  assert.equal(byText(container, "button", "New side chat"), undefined, "New side chat is hidden for archived Bots");

  // Empty archived Bot hides the section completely.
  await setThreads({});
  container = await render(h(SideChatList, { bot, parentThreadId: "main", archived: true }));
  assert.equal(container.querySelector("section"), null);
});

test("pill popover resets when signals drop to <= 1 so returning to 2+ signals never reopens and steals focus", async () => {
  await setThreads({ a: side("a", { title: "One", ...replied }), b: side("b", { title: "Two", ...working }) });
  const container = await render(h(SideChatPill, { bot, parentThreadId: "main" }));
  const outside = document.body.appendChild(document.createElement("button"));
  outside.textContent = "Other control";

  await click(container.querySelector(".side-chat-pill"));
  assert.ok(popover(), "popover opens when user clicks multi-signal pill");

  // Signal count drops to 1: popover unmounts and listOpen resets.
  await setThreads({ a: side("a", { title: "One", ...replied }), b: side("b", { title: "Two" }) });
  assert.equal(popover(), null);
  outside.focus();
  assert.equal(document.activeElement, outside);

  // Signal count rises back to 2: popover must stay closed and must not steal focus.
  await setThreads({ a: side("a", { title: "One", ...replied }), b: side("b", { title: "Two", ...needsYou }) });
  assert.equal(popover(), null, "popover stays closed when multi-signal returns");
  assert.equal(document.activeElement, outside, "focus is not stolen");
});

test("long popover clamps maxHeight to available viewport space and picks the roomier side", async () => {
  // Header anchor on a short landscape screen: opens below, clamped so bottom <= height - 8.
  const below = computePopoverPlacement({ top: 10, bottom: 54, right: 360 }, { width: 640, height: 360 }, 500);
  assert.equal(below.top, 60);
  assert.equal(below.maxHeight, 292);
  assert.ok(below.top + below.maxHeight <= 352);

  // Bottom pill anchor on a short screen where neither side fits 500px: picks roomier space above.
  const above = computePopoverPlacement({ top: 240, bottom: 272, right: 320 }, { width: 390, height: 360 }, 500);
  assert.equal(above.maxHeight, 226);
  assert.equal(above.top, 8);
  assert.ok(above.top + above.maxHeight <= 234);

  // Rendered popover applies inline maxHeight so the pinned New side chat footer stays reachable.
  await setThreads({ a: side("a", { title: "One" }), b: side("b", { title: "Two" }) });
  const container = await render(h(SideChatsButton, { bot, threadId: "main" }));
  await click(container.querySelector(".side-chats-trigger"));
  const box = popover()!;
  assert.ok(box.style.maxHeight.endsWith("px"), `expected inline maxHeight in px, got ${box.style.maxHeight}`);
});

test("removing the active side chat switches the sheet to a surviving tab and closes only when the last tab disappears", async () => {
  await setThreads({ a: side("a", { title: "First", updatedAt: later }), b: side("b", { title: "Second", updatedAt: at }) });
  useApp.setState({ sideChat: { parentThreadId: "main", threadId: "a" } });
  const Host = () => {
    const open = useApp((s: { sideChat: { parentThreadId: string; threadId: string } | null }) => s.sideChat);
    return open ? h(SideChatSheet, { bot, parentThreadId: open.parentThreadId, threadId: open.threadId }, h("div")) : null;
  };
  const container = await render(h(Host));
  assert.equal(container.querySelector(".side-chat-title")?.textContent, "First");

  // Remote delete removes "a" while "b" survives: sheet stays open on "b".
  await setThreads({ b: side("b", { title: "Second", updatedAt: at }) });
  await settle();
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "b" });
  assert.equal(container.querySelector(".side-chat-title")?.textContent, "Second");

  // Removing the last surviving side chat closes the sheet.
  await setThreads({});
  await settle();
  assert.equal(useApp.getState().sideChat, null);
  assert.equal(container.querySelector(".side-chat-sheet"), null);
});

test("React StrictMode does not leave the New side chat button stuck busy", async () => {
  const container = await render(h(StrictMode, {}, h(SideChatList, { bot, parentThreadId: "main" })));
  const create = byText(container, "button", "New side chat") as HTMLButtonElement;
  assert.equal(create.disabled, false);

  await click(create);
  await settle();
  assert.equal(create.disabled, false, "button re-enables after first creation under StrictMode");
  assert.equal(create.getAttribute("aria-busy"), null);

  await click(create);
  await settle();
  assert.equal(sent.filter((command) => command.type === "thread.fork").length, 2, "can create a second side chat");
});

test("chat header uses non-overlapping flex slots on desktop and flattens them on mobile", async () => {
  const [chatTsx, mobileCss] = await Promise.all([
    readFile(new URL("../src/components/Chat.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/styles/mobile.css", import.meta.url), "utf8"),
  ]);
  assert.match(chatTsx, /className="chat-header-start flex min-w-max flex-1 items-center"/);
  assert.match(chatTsx, /className="chat-header-end flex min-w-max flex-1 items-center justify-end"/);
  assert.doesNotMatch(chatTsx, /chat-header-actions[^"]*absolute right-3/);
  assert.doesNotMatch(chatTsx, /max-w-\[35%\]/);
  assert.match(mobileCss, /\.chat-header \.chat-header-start,\s*\.chat-header \.chat-header-end\s*\{\s*display:\s*contents;\s*\}/);
});

test("a side chat whose cleanup delete is in flight disappears from SideChatList immediately", async () => {
  let resolveDelete!: () => void;
  mock.method(t3, "dispatch", async (command: Command) => {
    sent.push(command);
    if (command.type === "thread.delete") await new Promise<void>((resolve) => { resolveDelete = resolve; });
    return { sequence: 1 };
  });
  await setThreads({ a: side("a", { title: "Closing" }), b: side("b", { title: "Keeping", updatedAt: later }) });
  await act(async () => { useApp.setState({ sideChat: { parentThreadId: "main", threadId: "a" } }); });
  const container = await render(h(SideChatList, { bot, parentThreadId: "main" }));
  assert.equal(container.querySelectorAll(".side-chat-row").length, 2);

  await act(async () => { closeSideChat(); });
  assert.deepEqual(Array.from(container.querySelectorAll(".side-chat-row")).map((row) => row.textContent), ["Keeping"]);
  resolveDelete();
  await settle();
});

test("SideChatSheet recovers on mount when its selected side chat was deleted while the parent was unmounted", async () => {
  // Mount fresh with "gone" missing from loaded threads while sibling "b" exists: switches to "b".
  await setThreads({ b: side("b", { title: "Surviving" }) });
  useApp.setState({ sideChat: { parentThreadId: "main", threadId: "gone" } });
  const Host = () => {
    const open = useApp((s: { sideChat: { parentThreadId: string; threadId: string } | null }) => s.sideChat);
    return open ? h(SideChatSheet, { bot, parentThreadId: open.parentThreadId, threadId: open.threadId }, h("div")) : null;
  };
  let container = await render(h(Host));
  await settle();
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "b" });
  assert.equal(container.querySelector(".side-chat-title")?.textContent, "Surviving");

  // Mount fresh with "gone" missing and NO siblings: closes the sheet immediately.
  await setThreads({});
  await act(async () => { useApp.setState({ sideChat: { parentThreadId: "main", threadId: "gone" } }); });
  container = await render(h(Host));
  await settle();
  assert.equal(useApp.getState().sideChat, null);
  assert.equal(container.querySelector(".side-chat-sheet"), null);

  // Reactive pendingSideChatForks: waits while fork is pending, then recovers as soon as it settles.
  await setThreads({ b: side("b", { title: "Surviving" }) });
  await act(async () => { useApp.setState({ pendingSideChatForks: { pendingFork: true }, sideChat: { parentThreadId: "main", threadId: "pendingFork" } }); });
  container = await render(h(Host));
  await settle();
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "pendingFork" }, "waits while fork is in flight");
  await act(async () => { useApp.setState({ pendingSideChatForks: {} }); });
  await settle();
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "b" }, "recovers immediately once fork settles");
  assert.equal(container.querySelector(".side-chat-title")?.textContent, "Surviving");
});

test("SideChatsPopover respects visualViewport height and offsetTop and updates on visualViewport resize/scroll", async () => {
  // Pure placement with simulated iOS keyboard (visualViewport height 420, offsetTop 60).
  const below = computePopoverPlacement({ top: 70, bottom: 114, right: 330 }, { width: 390, height: 420, offsetTop: 60, offsetLeft: 0 }, 500);
  assert.equal(below.top, 120);
  assert.equal(below.maxHeight, 352);
  assert.ok(below.top + below.maxHeight <= 472, "stays above the iOS keyboard");

  const above = computePopoverPlacement({ top: 410, bottom: 440, right: 300 }, { width: 390, height: 420, offsetTop: 60, offsetLeft: 0 }, 500);
  assert.equal(above.top, 68, "clamps to offsetTop + margin");
  assert.equal(above.maxHeight, 336);
  assert.ok(above.top + above.maxHeight <= 404);

  // Off-screen anchor below shrunk visualViewport (e.g. behind iOS keyboard): top strictly clamped within [minTop, maxBottom - height].
  const offBottom = computePopoverPlacement({ top: 750, bottom: 782, right: 320 }, { width: 390, height: 400, offsetTop: 0, offsetLeft: 0 }, 200);
  assert.equal(offBottom.top, 192);
  assert.ok(offBottom.top + 200 <= 392, "popover never sits behind the keyboard");

  // Off-screen anchor above visualViewport: top strictly clamped to offsetTop + margin.
  const offTop = computePopoverPlacement({ top: -100, bottom: -56, right: 320 }, { width: 390, height: 420, offsetTop: 60, offsetLeft: 0 }, 200);
  assert.equal(offTop.top, 68);
  assert.ok(offTop.top + 200 <= 472);

  // Very short visualViewport where neither side fits >= 120px: overlaps anchor to use full visual viewport height.
  const cramped = computePopoverPlacement({ top: 70, bottom: 114, right: 320 }, { width: 390, height: 150, offsetTop: 20, offsetLeft: 0 }, 300);
  assert.equal(cramped.top, 28, "top aligns to offsetTop + margin");
  assert.equal(cramped.maxHeight, 134, "uses full visualViewport height minus margins instead of clipping to ~42px");

  // Live DOM updates when window.visualViewport fires resize/scroll, including post-frame anchor shift via rAF.
  const originalVV = Object.getOwnPropertyDescriptor(window, "visualViewport");
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancelRaf = globalThis.cancelAnimationFrame;
  const vv = Object.assign(new window.EventTarget(), { width: 390, height: 800, offsetTop: 0, offsetLeft: 0 });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 1;
  Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: (cb: FrameRequestCallback) => { const id = nextFrameId++; frames.set(id, cb); return id; } });
  Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: (id: number) => { frames.delete(id); } });
  try {
    await setThreads({ a: side("a", { title: "One" }), b: side("b", { title: "Two" }) });
    const container = await render(h(SideChatsButton, { bot, threadId: "main" }));
    const trigger = container.querySelector<HTMLButtonElement>(".side-chats-trigger")!;
    let anchorTop = 10;
    trigger.getBoundingClientRect = () => ({ top: anchorTop, bottom: anchorTop + 44, left: 280, right: 360, width: 80, height: 44, x: 280, y: anchorTop, toJSON() {} });
    await click(trigger);
    const box = popover()!;
    assert.equal(box.style.maxHeight, "420px");

    // Keyboard opens: visualViewport shrinks to 300px tall, scrolled down 20px.
    await act(async () => {
      vv.height = 300;
      vv.offsetTop = 20;
      vv.dispatchEvent(new window.Event("resize"));
    });
    assert.equal(box.style.maxHeight, "252px");
    assert.equal(box.style.top, "60px");

    // App shell repositions anchor on the next frame: rAF re-measurement updates placement cleanly.
    anchorTop = 36;
    await act(async () => {
      for (const [id, cb] of Array.from(frames)) { frames.delete(id); cb(16); }
    });
    assert.equal(box.style.top, "86px");
    assert.equal(box.style.maxHeight, "226px");

    // Visual viewport scrolls further: popover recomputes on scroll event too.
    await act(async () => {
      vv.offsetTop = 80;
      vv.dispatchEvent(new window.Event("scroll"));
    });
    assert.equal(box.style.top, "88px");
  } finally {
    Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: originalRaf });
    Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: originalCancelRaf });
    if (originalVV) Object.defineProperty(window, "visualViewport", originalVV);
    else delete (window as unknown as { visualViewport?: unknown }).visualViewport;
  }
});
