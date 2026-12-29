import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// The sidebar's Needs you entry and the Work page's filters, keyboard and inline answers, with the real
// store and React DOM. Rows come straight through the WorkRows context; only the T3 transport is mocked.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://needs-you.test", width: 1280, height: 800 }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "PointerEvent", "KeyboardEvent", "localStorage", "location", "requestAnimationFrame", "cancelAnimationFrame", "MutationObserver", "IntersectionObserver", "ResizeObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
window.HTMLElement.prototype.getClientRects = () => [{ width: 32, height: 32 }] as unknown as DOMRectList;
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "needs-you-test-entry", resolveId: (id) => id.endsWith("virtual:needs-you") ? "\0needs-you" : undefined,
    load: (id) => id === "\0needs-you" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { Sidebar } from ${JSON.stringify(`${src}components/Sidebar.tsx`)};
      export { WorkPage } from ${JSON.stringify(`${src}components/Work.tsx`)};
      export { WorkRows, useWorkOverview } from ${JSON.stringify(`${src}components/useWorkOverview.ts`)};
      export { linkedThreadPendingCount } from ${JSON.stringify(`${src}components/useLinkedWorkRequests.ts`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { loadPendingDrafts } from ${JSON.stringify(`${src}store/pendingDrafts.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:needs-you", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const dir = await mkdtemp(join(tmpdir(), "bot-needs-you-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, Sidebar, WorkPage, WorkRows, useWorkOverview, linkedThreadPendingCount, useApp, loadPendingDrafts, t3 } = await import(pathToFileURL(file).href);
after(async () => { for (const c of channels) { c.port1.close(); c.port2.close(); } await window.happyDOM.close(); await rm(dir, { recursive: true, force: true }); });

const now = new Date().toISOString();
const bot = { slug: "lab", name: "Lab", projectId: "project", mainThreadId: "main", shape: "blob", color: "blue", createdAt: "2026-01-01", workspaceRoot: "/fixture" };
const approvalItem = (threadId) => ({ id: `${threadId}-item`, threadId, runId: "run", ordinal: 1, status: "waiting", title: "Delete the build folder", type: "approval_request", requestKind: "command", requestId: `${threadId}-request`, startedAt: null, completedAt: null, updatedAt: now, parentItemId: null });
const pending = (threadId) => ({ id: `${threadId}-request`, kind: "command", status: "pending", responseCapability: { type: "live", providerSessionId: "s" } });
const needs = (id) => ({ id, bot, title: `Ask ${id}`, inApp: true, group: "needs", status: "Needs you", request: { kind: "inline", id: `${id}-request` }, at: now });
const rows = [
  needs("child"),
  needs("other"),
  { id: "broke", bot, title: "Broken run", inApp: true, group: "needs", status: "Failed", request: null, at: now },
  { id: "busy", bot, title: "Busy run", inApp: true, group: "working", status: "Working", at: now },
  { id: "fine", bot, title: "Finished run", inApp: true, group: "done", status: "Completed", at: now },
];

let root, host, calls;
beforeEach(() => {
  calls = [];
  t3.call = async (tag, payload) => { calls.push({ tag, payload }); return { sequence: 1 }; };
  t3.dispatch = async (command) => { calls.push({ tag: "dispatch", payload: command }); return { sequence: 1 }; };
  t3.stream = () => ({ cancel() {}, live: () => true, done: new Promise(() => {}) });
  useApp.setState({ bots: { lab: bot }, threads: {}, threadData: {
    child: { loaded: true, runs: {}, subagents: {}, items: { "child-item": approvalItem("child") }, requests: { "child-request": pending("child") } },
    other: { loaded: true, runs: {}, subagents: {}, items: { "other-item": approvalItem("other") }, requests: { "other-request": pending("other") } },
  }, settings: { sections: [] }, sidebarCompact: false, selected: null, page: null, dialog: null, toast: null, tasks: [], quietRuns: {}, previews: {}, historicalBots: {}, archivedThreads: {} });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });
const render = (component, props, value) => act(async () => root.render(h(WorkRows.Provider, { value }, h(component, props))));
const button = (name) => [...document.querySelectorAll("button")].find((el) => el.textContent.trim() === name || el.getAttribute("aria-label") === name);
const click = async (el) => { assert.ok(el, "control exists"); await act(async () => el.click()); };
const key = (k) => act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });

// One empty-state pattern: a decorative icon beside muted text, inline at the start of a list.
const emptyStates = () => [...host.querySelectorAll("[data-empty-state]")] as HTMLElement[];
const assertQuietEmpty = (el: HTMLElement, text: string) => {
  assert.equal(el.textContent, text);
  assert.equal(el.dataset.emptyState, "compact", `${text} sits at the start of its list, not centered`);
  assert.ok(el.classList.contains("text-muted") && !el.classList.contains("text-fg"), `${text} is muted`);
  const icon = el.firstElementChild;
  assert.equal(icon?.getAttribute("aria-hidden"), "true", "the icon is decorative");
  assert.ok(icon?.querySelector("svg"), "an icon renders");
};

test("with no Bots, the Rooms and Bots empty states share one layout and Rooms does not suggest group chat", async () => {
  useApp.setState({ bots: {}, rooms: {} });
  await render(Sidebar, { wide: false }, []);
  const states = emptyStates();
  assert.deepEqual(states.map((el) => el.textContent), ["No rooms yet", "No Bots yet."]);
  for (const el of states) assertQuietEmpty(el, el.textContent);
  assert.ok(!host.textContent.includes("group chat"), "no group chat suggestion without Bots to invite");
  assert.ok(button("Create your first Bot") && button("Browse Templates"), "both first-run actions stay");
});

test("the sidebar shows Needs you with the live count only while something waits, and opens Work", async () => {
  await render(Sidebar, { wide: false }, rows);
  const work = button("Work");
  assert.match(work.textContent, /Needs you · 3/);
  assert.ok(work.getAttribute("aria-description")?.includes("3"));
  assert.equal(button("Needs you, 3"), undefined);
  await click(work);
  assert.equal(useApp.getState().page, "work");

  await render(Sidebar, { wide: false }, rows.filter((row) => row.group !== "needs"));
  assert.equal(button("Needs you, 0"), undefined);
  assert.ok(!host.textContent.includes("Needs you"), "no empty banner");

  await act(async () => useApp.setState({ sidebarCompact: true }));
  await render(Sidebar, { wide: false }, rows);
  assert.equal(button("Needs you, 3"), undefined, "compact mode folds the pill into the Work badge");
  assert.equal(button("Work").textContent.trim(), "3");
});

test("on a phone, Work and Needs you sit in the header left of Search, and the list starts with the first Bot", async () => {
  await render(Sidebar, { wide: true }, rows);
  const header = document.querySelector(".mobile-home > .sidebar-header");
  assert.ok(header, "the phone header renders");
  const work = header.querySelector(".mobile-work");
  assert.ok(work, "Work is a header button");
  assert.equal(work.getAttribute("aria-label"), "Work");
  assert.ok(work.getAttribute("aria-description")?.includes("3"));
  const badge = work.querySelector<HTMLElement>(".mobile-work-badge");
  assert.equal(badge?.textContent, "Needs you·3", "the badge is part of the same button");
  assert.equal(work.querySelector(".mobile-work-badge-label")?.textContent, "Needs you");
  assert.equal(work.querySelector(".mobile-work-badge-dot")?.getAttribute("aria-hidden"), "true");
  const count = work.querySelector(".mobile-work-badge-count");
  assert.equal(count?.textContent, "3", "the count has its own span");
  assert.ok(count.classList.contains("shrink-0") && !count.classList.contains("truncate"), "a long label truncates before the count does");
  assert.ok(work.querySelector(".mobile-work-badge-label").classList.contains("truncate"));
  assert.equal(badge.style.minWidth, "calc(24px + 1ch + 2px)", "the pill never gets narrower than its padding and digits");
  assert.ok(work.classList.contains("max-w-full") && work.classList.contains("overflow-hidden"), "Work is bounded to its row");
  assert.ok(work.querySelector(".mobile-work-label").classList.contains("truncate"), "even Work can truncate once the badge is down to its count");
  const children = [...header.children];
  const actions = header.querySelector(".mobile-header-actions");
  assert.deepEqual(children.map((el) => el.className.split(" ")[0]), ["mobile-work", "mobile-header-actions"], "Work comes first, then the right-hand controls");
  assert.deepEqual([...actions.querySelectorAll("button")].map((el) => el.getAttribute("aria-label")), ["Search", "Settings"]);

  const list = document.querySelector(".mobile-home .bot-list");
  assert.ok(list.querySelector("[data-status]"), "the Bot is listed");
  assert.equal([...list.querySelectorAll("button")].find((el) => el.getAttribute("aria-label") === "Work"), undefined, "no Work row left in the list");
  assert.ok(!list.textContent.includes("Needs you"), "no Needs you pill in the list");
  assert.ok(list.firstElementChild?.querySelector("[data-status]"), "the list opens on its first Bot");

  await click(work);
  assert.equal(useApp.getState().page, "work", "tapping Work or its badge opens Work");
  assert.equal(document.querySelector(".mobile-work").getAttribute("aria-current"), "page");
});

test("on a phone, the badge hides at zero while Search and the avatar keep their place", async () => {
  await render(Sidebar, { wide: true }, rows.filter((row) => row.group !== "needs"));
  const header = document.querySelector(".mobile-home > .sidebar-header");
  const work = header.querySelector(".mobile-work");
  assert.ok(work, "Work stays in the header with nothing waiting");
  assert.equal(work.querySelector(".mobile-work-badge"), null);
  assert.ok(!header.textContent.includes("Needs you"));
  assert.equal(work.getAttribute("aria-description"), null);
  assert.equal(header.lastElementChild, header.querySelector(".mobile-header-actions"), "the right-hand controls stay last");

  await render(Sidebar, { wide: true }, rows);
  assert.equal(header.querySelector(".mobile-work-badge-count")?.textContent, "3");
  assert.equal(header.lastElementChild, header.querySelector(".mobile-header-actions"), "a count does not push Search or the avatar");
});

test("on a phone, the list and the attention button clear the header at whatever height it wraps to", async () => {
  const Observer = globalThis.ResizeObserver;
  const observers = [];
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: class { callback; element; disconnected = false; constructor(callback) { this.callback = callback; observers.push(this); } observe(element) { this.element = element; } unobserve() {} disconnect() { this.disconnected = true; } } });
  try {
    await render(Sidebar, { wide: true }, rows);
    const aside = document.querySelector<HTMLElement>(".mobile-home");
    const header = aside.querySelector(".sidebar-header");
    const observer = observers.find((o) => o.element === header);
    assert.ok(observer, "the header's size is watched");
    assert.equal(aside.style.getPropertyValue("--mobile-header-height"), "", "no layout yet: the CSS falls back to one 72px row");
    header.getBoundingClientRect = () => ({ top: 0, bottom: 72, height: 72, left: 0, right: 440, width: 440, x: 0, y: 0 }) as DOMRect;
    await act(async () => observer.callback([]));
    assert.equal(aside.style.getPropertyValue("--mobile-header-height"), "72px");
    header.getBoundingClientRect = () => ({ top: 0, bottom: 125.2, height: 125.2, left: 0, right: 375, width: 375, x: 0, y: 0 }) as DOMRect;
    await act(async () => observer.callback([]));
    assert.equal(aside.style.getPropertyValue("--mobile-header-height"), "126px", "a wrapped header pushes the list down with it");
    header.getBoundingClientRect = () => ({ top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0, x: 0, y: 0 }) as DOMRect;
    await act(async () => observer.callback([]));
    assert.equal(aside.style.getPropertyValue("--mobile-header-height"), "126px", "a hidden list (the edge-swipe underlay) keeps the last real height");
    await act(async () => root.unmount());
    assert.ok(observer.disconnected, "stops watching when the list goes");
    root = createRoot(host);
  } finally { Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: Observer }); }
});

test("on a phone, the profile switcher sits by the avatar so Needs you stays right beside Search", async () => {
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = (async (url) => String(url) === "/api/profiles"
    ? Response.json({ current: "side", entries: [{ id: "personal", name: "Personal", url: "http://127.0.0.1:3780" }, { id: "side", name: "Side", url: "http://side.threebot.localhost:3781" }] })
    : Response.json({})) as typeof fetch;
  try {
    await render(Sidebar, { wide: true }, rows);
    for (let i = 0; i < 5 && !document.querySelector('.mobile-header-actions [aria-haspopup="menu"]'); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    const header = document.querySelector(".mobile-home > .sidebar-header");
    const actions = header.querySelector(".mobile-header-actions");
    const buttons = [...actions.children].filter((el) => el.tagName === "BUTTON");
    assert.equal(buttons.length, 3, "the profile switcher renders");
    assert.equal(buttons[0].getAttribute("aria-label"), "Search", "Search comes right after Work and its badge");
    assert.equal(buttons[1].getAttribute("aria-haspopup"), "menu", "then the profile switcher");
    assert.equal(buttons[2].getAttribute("aria-label"), "Settings", "then the avatar");
    assert.equal(header.querySelector(".mobile-work").nextElementSibling, actions);
  } finally { globalThis.fetch = fetchBefore; }
});

test("on a phone, Needs attention never covers the first Bot: below waits at the bottom, above only once scrolled", async () => {
  await render(Sidebar, { wide: true }, rows);
  const list = document.querySelector<HTMLElement>(".mobile-home .bot-list");
  const frame = list.parentElement;
  assert.ok(frame.classList.contains("bot-list-frame"), "the list sits in a frame the button is placed in");
  const rect = (top, bottom) => () => ({ top, bottom, height: bottom - top, left: 0, right: 440, width: 440, x: 0, y: top }) as DOMRect;
  list.getBoundingClientRect = rect(0, 600);
  const waiting = document.createElement("div");
  waiting.dataset.status = "waiting";
  list.append(waiting);
  let scrollTop = 0;
  Object.defineProperty(list, "scrollTop", { configurable: true, get: () => scrollTop });
  const measure = () => act(async () => { list.dispatchEvent(new window.Event("scroll")); });
  const pill = () => frame.querySelector(":scope > .mobile-attention");

  waiting.getBoundingClientRect = rect(900, 972);
  await measure();
  assert.equal(pill()?.getAttribute("data-direction"), "below", "a waiting Bot further down is offered");
  assert.equal(list.querySelector(".mobile-attention"), null, "the button is not part of the scrolling list");
  assert.equal(list.nextElementSibling, pill(), "below comes after the list in focus order, before the toolbar");

  waiting.getBoundingClientRect = rect(-200, -128);
  await measure();
  assert.equal(pill()?.getAttribute("data-direction"), "below", "at the top of the list nothing is above, so no button under the header");
  scrollTop = 300;
  await measure();
  assert.equal(pill()?.getAttribute("data-direction"), "above", "once scrolled past it, the button points back up");
  assert.equal(pill().nextElementSibling, list, "above comes before the list in focus order");

  waiting.getBoundingClientRect = rect(200, 272);
  await measure();
  assert.equal(pill(), null, "no button while the waiting Bot is on screen");
  waiting.remove();
});

test("the desktop sidebar keeps Work as the first row of its list, and compact mode keeps its badge", async () => {
  await render(Sidebar, { wide: false }, rows);
  const aside = document.querySelector<HTMLElement>(".bot-sidebar");
  assert.ok(!aside.classList.contains("mobile-home"));
  assert.equal(aside.style.getPropertyValue("--mobile-header-height"), "");
  assert.equal(aside.querySelector(".bot-list-frame"), null, "no phone list frame on the desktop");
  assert.equal(aside.querySelector(".bot-list").parentElement, aside, "the desktop list stays a direct child of the sidebar");
  const header = aside.querySelector(".sidebar-header");
  assert.equal(header.querySelector(".mobile-work, .mobile-header-actions"), null, "desktop header is unchanged");
  assert.deepEqual([...header.children].filter((el) => el.tagName === "BUTTON").map((el) => el.getAttribute("aria-label") ?? el.textContent.trim()), ["Search", "Create", "Collapse sidebar"]);
  const work = aside.querySelector(".bot-list")?.firstElementChild;
  assert.equal(work?.getAttribute("aria-label"), "Work", "Work leads the list");
  assert.match(work.textContent, /Needs you · 3/);

  await act(async () => useApp.setState({ sidebarCompact: true }));
  await render(Sidebar, { wide: false }, rows);
  const compact = document.querySelector(".compact-sidebar");
  assert.ok(compact, "compact sidebar renders");
  assert.equal(button("Work").textContent.trim(), "3");
  assert.equal(compact.querySelector(".mobile-work"), null);
});

test("phone header CSS: one 72px row that wraps, 44px targets, and no fixed clearance left in the list", async () => {
  const read = (rel) => readFile(new URL(`../src/${rel}`, import.meta.url), "utf8");
  const [mobile, threebot, grokbot, layout] = await Promise.all([read("styles/mobile.css"), read("threebot.css"), read("styles/theme-grokbot.css"), read("styles/layout.css")]);
  const rule = (css, selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    return [...css.matchAll(new RegExp(`(?:^|[},])\\s*${escaped}\\s*(?:,[^{]*)?\\{([^}]*)\\}`, "gm"))].map((m) => m[1]).join(";");
  };
  const header = rule(mobile, ".mobile-home .sidebar-header");
  assert.match(header, /flex-wrap:\s*wrap;/, "the header may take two rows, in DOM and focus order");
  assert.doesNotMatch(mobile, /wrap-reverse/, "no reversed rows: focus would jump from the lower row back up");
  assert.match(header, /height:\s*auto/);
  assert.match(header, /padding:\s*14px 16px;/, "14 + 44 + 14 = 72px for one row");
  assert.match(rule(mobile, ".mobile-home .mobile-header-actions"), /margin-inline-start:\s*auto/, "Search and the avatar stay on the right");
  const work = rule(mobile, ".mobile-home .mobile-work");
  assert.match(work, /flex:\s*1 1 10em;/, "Work asks for the same width whatever the count, then takes the free width beside Search");
  assert.doesNotMatch(work, /flex:\s*1 1 auto/, "a content-sized Work would wrap the header when a count appears");
  assert.match(work, /max-width:\s*100%/);
  assert.match(work, /overflow:\s*hidden/, "Work never overflows its row");
  assert.match(work, /container:\s*mobile-work\s*\/\s*inline-size/);
  assert.match(mobile, /@container mobile-work \(max-width:\s*14em\)\s*\{\s*\.mobile-work-badge-label,\s*\.mobile-work-badge-dot\s*\{\s*display:\s*none;/, "a narrow Work keeps the count and drops the label");
  for (const [name, css] of [["mobile.css", mobile], ["threebot.css", threebot]]) {
    assert.match(rule(css, ".mobile-home .bot-list"), /padding:\s*var\(--mobile-header-height,\s*72px\)\s+0\s+12px/, `${name}: the list clears the measured header`);
    assert.doesNotMatch(css, /\.mobile-home \.sidebar-header\s*\{[^}]*height:\s*\d+px/, `${name}: no fixed header height`);
  }
  assert.match(rule(mobile, ".mobile-attention"), /top:\s*calc\(var\(--mobile-header-height,\s*72px\)\s*\+\s*12px\)/);
  const below = rule(mobile, '.mobile-attention[data-direction="below"]');
  assert.match(below, /top:\s*auto/);
  assert.match(below, /bottom:\s*12px/, "Needs attention ↓ floats at the bottom of the list, not over the first Bot");
  for (const [name, css, selector] of [["mobile.css", mobile, ".mobile-home .mobile-header-actions > button"], ["threebot.css", threebot, ".mobile-home .mobile-header-actions > button"], ["theme-grokbot.css", grokbot, 'html[data-ui-style="grokbot"] .mobile-home .mobile-header-actions > button']]) {
    const body = rule(css, selector);
    assert.match(body, /width:\s*44px/, `${name}: header buttons are 44px wide`);
    assert.match(body, /height:\s*44px/, `${name}: header buttons are 44px tall`);
  }
  assert.match(rule(mobile, ".mobile-home .mobile-work"), /min-height:\s*44px/);
  assert.match(rule(grokbot, 'html[data-ui-style="grokbot"] .mobile-home .sidebar-header > .mobile-work'), /min-height:\s*44px/, "the grokbot theme's 30px desktop header buttons don't shrink Work");
  assert.doesNotMatch(grokbot, /\.mobile-home \.sidebar-header\s*\{[^}]*height:\s*\d+px/);
  for (const [css, selector] of [[threebot, ".mobile-home .bot-section-title"], [grokbot, 'html[data-ui-style="grokbot"] .mobile-home .bot-section-title']]) {
    const title = rule(css, selector);
    assert.match(title, /height:\s*44px/, "phone section headers have a full touch row");
    assert.match(title, /padding:\s*0 \d+px;/, "block padding would shrink the full-height Rooms button");
  }
  assert.match(rule(threebot, ".mobile-home .room-list button[aria-expanded]"), /min-height:\s*44px/, "nested Room sections are touch targets too");
  // The desktop sidebar header and the iPhone safe area (the root pads it) are untouched.
  assert.match(layout, /\.sidebar-header \{ height: 60px; padding-inline: 16px; \}/);
  assert.doesNotMatch(header, /safe-area/);
  // Grokbot solid-accent update fill must only target the auto-updating solid button (never unmanaged
  // runtime, source, or Windows pills) and must contrast against light dark-mode accents like AMOLED.
  assert.equal(rule(grokbot, 'html[data-ui-style="grokbot"] .update-button'), "", "no blanket grokbot fill on non-solid update pills");
  assert.equal(rule(grokbot, 'html[data-ui-style="grokbot"] .update-button[data-update-kind="runtime"]'), "", "unmanaged runtime pills must not inherit solid accent fill");
  const solidUpdate = rule(grokbot, 'html[data-ui-style="grokbot"] .update-button[data-update-style="solid"]');
  assert.match(solidUpdate, /background:\s*var\(--sand-accent,\s*var\(--accent\)\)/);
  assert.match(solidUpdate, /color:\s*var\(--bg-app\)/);
  assert.match(rule(grokbot, 'html[data-ui-style="grokbot"][data-palette="grokbot"] .update-button[data-update-style="solid"]'), /color:\s*#ffffff/);
});

test("Work filters by group with counts, and j/k move between rows", async () => {
  await render(WorkPage, {}, rows);
  const pills = [...document.querySelectorAll("[aria-label=Show] button")].map((el) => [el.textContent.replace(/\s+/g, " ").trim(), el.getAttribute("aria-pressed")]);
  assert.deepEqual(pills, [["All 5", "true"], ["Needs you 3", "false"], ["Working 1", "false"], ["Done 1", "false"], ["Idle 0", "false"]]);
  const titles = () => [...document.querySelectorAll("[data-work-row]")].map((el) => el.querySelector(".break-words")?.textContent);
  assert.deepEqual(titles(), ["Ask child", "Ask other", "Broken run", "Busy run", "Finished run"]);

  await click(button("Working 1"));
  assert.deepEqual(titles(), ["Busy run"]);
  await click(button("Needs you 3"));
  assert.deepEqual(titles(), ["Ask child", "Ask other", "Broken run"]);

  await key("j");
  assert.equal(document.activeElement, document.querySelectorAll("[data-work-row]")[0]);
  await key("ArrowDown"); await key("j");
  assert.equal(document.activeElement, document.querySelectorAll("[data-work-row]")[2]);
  await key("j");
  assert.equal(document.activeElement, document.querySelectorAll("[data-work-row]")[2], "stops at the last row");
  await key("k");
  assert.equal(document.activeElement, document.querySelectorAll("[data-work-row]")[1]);
  await act(async () => (document.activeElement as HTMLElement).click());
  assert.equal(useApp.getState().selectedThreadId, "other", "Enter on a focused row opens its chat");

  await render(WorkPage, {}, rows.filter((row) => row.group !== "needs"));
  await click(button("Needs you 0"));
  assert.match(host.textContent, /Nothing needs you\./);
});

test("Work gives inline requests the row width and keeps verified actions outside the thread link", async () => {
  const style = document.createElement("style");
  style.textContent = await readFile(join(src, "components/Work.css"), "utf8");
  document.body.append(style);
  const question = { ...approvalItem("other"), type: "user_input_request", questions: [
    { id: "day", question: "Which day?", options: [{ label: "Tuesday" }, { label: "Thursday" }] },
  ] };
  useApp.setState({ threadData: { ...useApp.getState().threadData, other: {
    loaded: true, items: { "other-item": question }, requests: { "other-request": { ...pending("other"), kind: "user_input" } },
  } } });
  await render(WorkPage, {}, rows);
  const prompt = document.querySelector('[data-question-status="pending"]');
  assert.ok(prompt?.querySelector("button"));
  assert.equal(getComputedStyle(prompt).maxWidth, "none");
  assert.equal(getComputedStyle(prompt).boxShadow, "none");
  const seal = document.querySelector('[data-threebot-seal="verified"][data-request-kind="approval"]');
  assert.ok(seal);
  const card = seal.parentElement;
  assert.ok(card.querySelector("[data-approval-actions]"));
  assert.equal(card.closest("a"), null);
  assert.equal(getComputedStyle(card).maxWidth, "none");
  assert.equal(getComputedStyle(card).boxShadow, "none");
  assert.equal(getComputedStyle(seal).backgroundColor, "transparent");
  const inner = card.querySelector(":scope > .bg-card-inner");
  if (inner) assert.equal(getComputedStyle(inner).backgroundColor, "transparent");
  assert.equal(getComputedStyle(button("Idle 0").querySelector("span")).fontVariantNumeric, "tabular-nums");
});

test("approvals are answered inline from the inbox", async () => {
  await render(WorkPage, {}, rows);
  const cards = [...document.querySelectorAll("li")].filter((li) => li.textContent.includes("Delete the build folder"));
  assert.equal(cards.length, 2, "each waiting thread shows its own card");
  await click([...cards[0].querySelectorAll("button")].find((el) => el.textContent.trim() === "Allow once"));
  await click([...cards[1].querySelectorAll("button")].find((el) => el.textContent.trim() === "Deny"));
  const answers = calls.filter((c) => c.tag === "dispatch" && c.payload.type === "runtime-request.respond").map((c) => [c.payload.threadId, c.payload.requestId, c.payload.decision]);
  assert.deepEqual(answers, [["child", "child-request", "accept"], ["other", "other-request", "decline"]]);
  assert.equal(useApp.getState().page, null, "answering does not leave the inbox");
});

test("a proposed draft names its recipient and opens the Bot's chat, beside that chat's own request", async () => {
  const draft = (id, state) => ({ id: `draft:${id}`, bot, title: "Kit", inApp: true, group: "needs", status: "Needs you", request: { kind: "draft", state }, at: now });
  await render(WorkPage, {}, [draft("one", "draft"), draft("two", "failed"), needs("child")]);
  const links = [...document.querySelectorAll<HTMLAnchorElement>("a[data-work-row]")];
  assert.equal(links.length, 3);
  assert.match(links[0].textContent, /Message to Kit.*Lab.*Review draft.*Needs you/);
  assert.match(links[1].textContent, /Message to Kit.*Send failed/);
  assert.equal(links[0].getAttribute("href"), "?bot=lab", "a new tab opens the same chat");
  assert.equal(document.querySelectorAll('a[target="_blank"]').length, 0, "nothing sends the owner to T3 Code");
  useApp.setState({ selectedThreadId: "other", page: "work" });
  await act(async () => links[0].click());
  const { selected, selectedThreadId, page } = useApp.getState();
  assert.deepEqual({ selected, selectedThreadId, page }, { selected: "lab", selectedThreadId: null, page: null });
});

test("the list of drafts keeps the newest answer, and closes only notices that were up before it was read", async () => {
  const fetchBefore = globalThis.fetch;
  const tray = new Map();
  const show = (tag) => tray.set(tag, { tag, close: () => tray.delete(tag) });
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { getRegistration: async () => ({ getNotifications: async () => [...tray.values()] }) } });
  const answers = [];
  globalThis.fetch = (async (url) => { assert.equal(url, "/api/reviewed-actions/pending"); return new Promise((resolve) => answers.push(resolve)); }) as typeof fetch;
  const asked = async (count) => { while (answers.length < count) await new Promise((resolve) => setImmediate(resolve)); };
  const draft = (id) => ({ id, source: { threadId: "main", environmentId: "local" }, state: "draft", to: "Kit", createdAt: now });
  const ids = () => useApp.getState().pendingDrafts.map((d) => d.id);
  try {
    show("draft:settled"); show("draft:open"); show("waiting:lab:main");
    const first = loadPendingDrafts();
    await asked(1);
    // Proposed, and pushed, while the list is on its way.
    show("draft:fresh");
    answers[0](Response.json({ drafts: [draft("open")] }));
    await first;
    assert.deepEqual(ids(), ["open"]);
    assert.deepEqual([...tray.keys()], ["draft:open", "waiting:lab:main", "draft:fresh"]);

    const older = loadPendingDrafts(), newer = loadPendingDrafts();
    await asked(3);
    answers[2](Response.json({ drafts: [draft("open"), draft("fresh")] }));
    answers[1](Response.json({ drafts: [] }));
    await Promise.all([older, newer]);
    assert.deepEqual(ids(), ["open", "fresh"], "an older answer that lands last changes nothing");

    const failed = loadPendingDrafts();
    await asked(4);
    answers[3](Response.json({ error: "down" }, { status: 500 }));
    await failed;
    assert.deepEqual(ids(), ["open", "fresh"]);
    assert.equal(tray.size, 3, "an error clears nothing");

    const good = loadPendingDrafts(), bad = loadPendingDrafts();
    await asked(6);
    answers[4](Response.json({ drafts: [draft("fresh")] }));
    answers[5](Response.json({ error: "down" }, { status: 503 }));
    await Promise.all([good, bad]);
    assert.deepEqual(ids(), ["fresh"], "a newer read that fails does not discard a good answer");
  } finally { globalThis.fetch = fetchBefore; delete (navigator as any).serviceWorker; useApp.setState({ pendingDrafts: [] }); }
});

test("a draft waiting in the store counts in the sidebar, unless its Bot's chat can't show it", async () => {
  const App = () => h(WorkRows.Provider, { value: useWorkOverview(false) }, h(Sidebar, { wide: false }));
  const show = async (state) => { await act(async () => useApp.setState(state)); await act(async () => root.render(h(App))); return button("Work").textContent; };
  const draft = (id, environmentId = "local") => ({ id, source: { threadId: "main", environmentId }, state: "draft", to: "Kit", createdAt: now });
  try {
    assert.match(await show({ threadData: {}, pendingDrafts: [draft("one"), draft("two")] }), /Needs you · 2/);
    assert.doesNotMatch(await show({ pendingDrafts: [] }), /Needs you/);
    const away = { lab: { ...bot, environmentId: "studio", activeEnvironmentId: "studio" } };
    const machine = (route) => [{ environmentId: "studio", label: "Studio", local: false, route, status: "online" }];
    assert.match(await show({ bots: away, machines: machine("direct"), pendingDrafts: [draft("one", "studio"), draft("old")] }), /Needs you · 1/);
    assert.doesNotMatch(await show({ machines: machine("linked") }), /Needs you/);
  } finally { useApp.setState({ pendingDrafts: [], machines: null }); }
});

test("Work shows a pending count indicator only when multiple requests wait on a thread, and renders every card inline", async () => {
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
    questions: [{ id: `c-${index}`, question: `Work question ${index}?`, options: [{ label: `Answer ${index}`, value: `a-${index}` }] }],
    startedAt: null,
    completedAt: null,
    updatedAt: now,
    parentItemId: null,
  });
  const makeReq = (index: number, status = "pending") => ({ id: `req-${index}`, kind: "user_input", status, responseCapability: { type: "message" } });
  const shellMain = {
    id: "main", projectId: "project", title: "Main chat", status: "running", activeRunId: "run", latestRunId: "run",
    pendingRuntimeRequest: { id: "req-1", kind: "user_input", blocking: false }, archivedAt: null, lastVisitedAt: null,
    latestVisibleMessage: null, latestUserMessageAt: null, modelSelection: { instanceId: "x", model: "x" }, runtimeMode: "auto",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "main" }, createdAt: now, updatedAt: now,
  };
  useApp.setState({
    bots: { lab: bot },
    connection: "closed",
    threads: { main: shellMain },
    threadData: {
      main: {
        loaded: true,
        stale: false,
        runs: {},
        subagents: {},
        items: { "q-1": makeQuestion(1), "q-2": makeQuestion(2), "q-3": makeQuestion(3) },
        requests: { "req-1": makeReq(1), "req-2": makeReq(2), "req-3": makeReq(3) },
      },
    },
  });
  const LiveWork = () => h(WorkRows.Provider, { value: useWorkOverview(true) }, h(WorkPage, {}));
  await act(async () => root.render(h(LiveWork)));
  assert.equal(document.querySelector("[data-work-pending-count]")?.getAttribute("data-work-pending-count"), "3");
  assert.match(document.querySelector("[data-work-pending-count]")?.textContent ?? "", /3 waiting for you/);
  assert.equal(document.querySelector("[data-pending-cards]")?.getAttribute("data-pending-cards"), "3");
  assert.match(host.textContent, /Work question 1\?.*Work question 2\?.*Work question 3\?/s);

  // Resolving two questions leaves one card and drops the multi-request count indicator.
  await act(async () => {
    useApp.setState({
      threadData: {
        main: {
          loaded: true,
          stale: false,
          runs: {},
          subagents: {},
          items: { "q-1": makeQuestion(1), "q-2": makeQuestion(2), "q-3": makeQuestion(3) },
          requests: { "req-1": makeReq(1, "resolved"), "req-2": makeReq(2, "resolved"), "req-3": makeReq(3, "pending") },
        },
      },
    });
  });
  assert.equal(document.querySelector("[data-work-pending-count]"), null, "single-request rows stay uncluttered");
  assert.equal(document.querySelector("[data-pending-cards]")?.getAttribute("data-pending-cards"), "1");
  assert.match(host.textContent, /Work question 3\?/);

  // Linked-thread Work rows also display multi-request counts cleanly.
  await render(WorkPage, {}, [
    { id: "environment:remote:t1", bot, title: "Remote task", inApp: true, group: "needs", status: "Needs you", request: { kind: "linked", count: 3 }, at: now, startedAt: null, endedAt: null },
  ]);
  assert.equal(document.querySelector("[data-work-pending-count]")?.getAttribute("data-work-pending-count"), "3");
  assert.match(host.textContent, /3 waiting for you/);
  assert.match(host.textContent, /Respond in T3 Code/);

  // Polling helper counts multiple pendingQuestionRequestIds without counting automatic running tool calls.
  assert.equal(linkedThreadPendingCount({ threadId: "t1", title: "T", status: "running", itemCount: 1, activeRunId: "r", pendingQuestionRequestIds: ["q1", "q2", "q3"], pendingRequestCount: 4, updatedAt: now }), 3);
  assert.equal(linkedThreadPendingCount({ threadId: "t1", title: "T", status: "running", itemCount: 1, activeRunId: "r", pendingQuestionRequestIds: [], pendingRequestCount: 1, updatedAt: now }), 0);
  assert.equal(linkedThreadPendingCount({ threadId: "t1", title: "T", status: "running", itemCount: 1, activeRunId: "r", pendingQuestionRequestIds: ["q1", "q2"], pendingRuntimeRequest: { id: "apr-1", kind: "command" }, updatedAt: now }), 3);

  // Partial projection (shell knows req-1 & req-2, loaded items only have req-1): keeps count=2 and shows unmatched fallback.
  useApp.setState({
    bots: { lab: bot },
    connection: "closed",
    threads: { main: { ...shellMain, pendingRuntimeRequest: { id: "req-1", kind: "user_input", blocking: false }, pendingQuestionRequestIds: ["req-1", "req-2"] } },
    threadData: {
      main: {
        loaded: true,
        stale: false,
        runs: {},
        subagents: {},
        items: { "q-1": makeQuestion(1) },
        requests: { "req-1": makeReq(1), "req-2": makeReq(2) },
      },
    },
  });
  await act(async () => root.render(h(LiveWork)));
  assert.equal(document.querySelector("[data-work-pending-count]")?.getAttribute("data-work-pending-count"), "2");
  assert.equal(document.querySelector("[data-pending-unmatched]")?.getAttribute("data-pending-unmatched"), "1");

  // Pending question in loaded projection still surfaces a Needs you row even if shell is idle with no run and cleared pendingRuntimeRequest.
  useApp.setState({
    bots: { lab: bot },
    connection: "closed",
    threads: { main: { ...shellMain, status: "idle", activeRunId: null, latestRunId: null, pendingRuntimeRequest: null, pendingQuestionRequestIds: undefined } },
    threadData: {
      main: {
        loaded: true,
        stale: false,
        runs: {},
        subagents: {},
        items: { "q-2": makeQuestion(2) },
        requests: { "req-2": makeReq(2) },
      },
    },
  });
  await act(async () => root.render(h(LiveWork)));
  assert.equal(document.querySelector("[data-work-status]")?.getAttribute("data-work-status"), "Needs you");
  assert.match(host.textContent, /Work question 2\?/);

  // Releasing/closing the thread stream marks cached projection as streamClosed so projection-only requests do not stay stuck in Needs you.
  await act(async () => {
    useApp.setState((s) => ({
      threadData: { ...s.threadData, main: { ...s.threadData.main, streamClosed: true } },
    }));
  });
  assert.equal(document.querySelector("[data-work-status]")?.getAttribute("data-work-status"), "Idle");

  // Stale shell listing 3 pending questions while loaded projection authoritatively resolved 2 shows count=1 (uncluttered), not 3.
  useApp.setState({
    bots: { lab: bot },
    connection: "closed",
    threads: { main: { ...shellMain, pendingRuntimeRequest: { id: "req-1", kind: "user_input", blocking: false }, pendingQuestionRequestIds: ["req-1", "req-2", "req-3"] } },
    threadData: {
      main: {
        loaded: true,
        stale: false,
        runs: {},
        subagents: {},
        items: { "q-1": makeQuestion(1), "q-2": makeQuestion(2), "q-3": makeQuestion(3) },
        requests: { "req-1": makeReq(1, "resolved"), "req-2": makeReq(2, "resolved"), "req-3": makeReq(3, "pending") },
      },
    },
  });
  await act(async () => root.render(h(LiveWork)));
  assert.equal(document.querySelector("[data-work-pending-count]"), null, "resolved requests in projection are not restored from stale shell count");
  assert.equal(document.querySelector("[data-pending-cards]")?.getAttribute("data-pending-cards"), "1");
});
