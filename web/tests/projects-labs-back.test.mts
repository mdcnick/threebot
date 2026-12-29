import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, isModule } from "./support.mts";

// Back into a Projects history entry after Settings → Labs → Projects was switched off: the shell
// shows the chat, so the page must not stay "projects" underneath it.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
} as unknown as typeof MessageChannel;

const window = domWindow(new Window({ url: "https://projects-labs-back.test/", width: 1280, height: 860 }));
for (const key of [
  "window", "document", "navigator", "location", "HTMLElement", "Element", "Node",
  "Event", "MouseEvent", "KeyboardEvent", "FocusEvent", "PopStateEvent",
  "localStorage", "history", "requestAnimationFrame", "cancelAnimationFrame",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof IntersectionObserver;
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// A desktop with a mouse: nothing matches the phone layout.
window.matchMedia = globalThis.matchMedia = ((media: string) => ({
  media, matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
})) as unknown as typeof matchMedia;
globalThis.fetch = (async () => { throw new Error("Offline in mock DOM test"); }) as typeof fetch;
const sources: { url: string }[] = [];
globalThis.EventSource = class { url: string; constructor(url: string) { this.url = url; sources.push(this); } addEventListener() {} close() {} } as unknown as typeof EventSource;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "projects-labs-back-"));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' }, ssr: { noExternal: true },
  plugins: [{
    name: "projects-labs-back-test",
    resolveId: (id) => (id.endsWith("virtual:projects-labs-back") ? "\0projects-labs-back" : undefined),
    load: (id) => id === "\0projects-labs-back" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { Shell } from ${JSON.stringify(`${src}App.tsx`)};
      export { useApp, openProjects, select, selectThread, backToThread } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined,
    transform: (code, id) => isModule(id, `${src}App.tsx`) ? { code: `${code}\nexport { Shell };`, map: null } : undefined,
  }],
  build: { ssr: "virtual:projects-labs-back", write: false, rollupOptions: { output: { entryFileNames: "entry.mjs", chunkFileNames: "[name]-[hash].mjs" } } },
});
for (const output of bundle.output) {
  const path = join(directory, output.fileName);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, output.type === "chunk" ? output.code : output.source);
}
const { createElement: h, act, createRoot, Shell, useApp, openProjects, select, selectThread, backToThread, t3 } = await import(pathToFileURL(join(directory, "entry.mjs")).href);
t3.call = async () => ({});
t3.stream = () => ({ cancel() {}, done: new Promise(() => {}), live: () => false });

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true, force: true });
});

const flush = () => new Promise((resolve) => setImmediate(resolve));
const settle = (fn: () => unknown) => act(async () => { await fn(); for (let i = 0; i < 6; i++) await flush(); });
const bot = { slug: "lab", name: "Lab Bot", shape: "sphere", color: "teal", primary: true, hidden: false, mainThreadId: "thread-main", projectId: null, workspaceRoot: "/tmp/lab" };
const settings = (projects: boolean) => ({ sections: [], beta: { projects } });

test("Back into Projects after it was switched off keeps the selected Bot's chat", async () => {
  history.replaceState(null, "", "/");
  useApp.setState({
    bots: { lab: bot }, historicalBots: {}, selected: "lab", selectedThreadId: null, threads: {}, threadData: {}, projects: {},
    page: null, projectItemId: null, exchangeBotSlug: null, dialog: null, detailsOpen: false,
    settings: settings(true), settingsConfirmed: true,
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await settle(() => root.render(h(Shell)));
    const current = () => [...host.querySelectorAll(".bot-sidebar .bg-active")].map((el) => el.getAttribute("aria-label") ?? "");
    assert.equal(history.state?.view, "chat");

    await settle(() => openProjects());
    assert.equal(useApp.getState().page, "projects");
    assert.equal(history.state?.view, "projects");
    assert.deepEqual(current(), ["Projects"], "the Projects entry is the current page, not the Bot");
    assert.equal(host.querySelector('[aria-current="page"]')?.getAttribute("aria-label"), "Projects");

    // Back to the chat, then switch Projects off in Labs.
    await settle(() => { history.back(); });
    assert.equal(useApp.getState().page, null);
    await settle(() => useApp.setState({ settings: settings(false) }));
    assert.equal(host.querySelector('[aria-label="Projects"]'), null);

    // Forward lands on the old Projects entry: it leads back to the chat.
    await settle(() => { history.forward(); });
    assert.equal(useApp.getState().page, null, "a Projects entry is dropped while Projects is off");
    assert.equal(useApp.getState().selected, "lab");
    assert.ok(host.querySelector(".chat-view"), "the chat is on screen");
    assert.equal(current().length, 1);
    assert.match(current()[0], /Lab Bot/, "and its Bot stays highlighted in the sidebar");
  } finally {
    await settle(() => root.unmount());
    host.remove();
  }
});

test("with Projects off, a raw Projects page doesn't hide which Bot is open in the sidebar", async () => {
  // The shell's own clean-up is an effect; the sidebar must not drop the selection in the meantime.
  sources.length = 0;
  useApp.setState({ bots: { lab: bot }, selected: "lab", page: "projects", settings: settings(false), settingsConfirmed: true });
  const s = useApp.getState();
  assert.equal(s.page, "projects");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await settle(() => root.render(h(Shell)));
    assert.equal(useApp.getState().page, null);
    const current = [...host.querySelectorAll(".bot-sidebar .bg-active")].map((el) => el.getAttribute("aria-label") ?? "");
    assert.equal(current.length, 1);
    assert.match(current[0], /Lab Bot/);
    assert.equal(sources.length, 0, "no board stream while Projects is off");
  } finally {
    await settle(() => root.unmount());
    host.remove();
  }
});

test("Back walks past a Projects entry left from before Projects was switched off", async () => {
  history.replaceState(null, "", "/");
  const ops = { ...bot, slug: "ops", name: "Ops Bot", primary: false, mainThreadId: "thread-ops" };
  useApp.setState({
    bots: { lab: bot, ops }, historicalBots: {}, selected: "ops", selectedThreadId: null, threads: {}, threadData: {}, projects: {},
    page: null, projectItemId: null, exchangeBotSlug: null, dialog: null, detailsOpen: false,
    settings: settings(true), settingsConfirmed: true,
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await settle(() => root.render(h(Shell)));
    await settle(() => select("lab"));
    await settle(() => openProjects());
    assert.equal(history.state?.view, "projects");
    // Switched off while on the board: the shell goes to Lab Bot's chat.
    await settle(() => useApp.setState({ settings: settings(false) }));
    assert.equal(useApp.getState().page, null);
    // Back reaches the old Projects entry, which shows the chat and is rewritten rather than pushed over.
    await settle(() => { history.back(); });
    assert.equal(useApp.getState().page, null);
    assert.equal(useApp.getState().selected, "lab");
    assert.notEqual(history.state?.view, "projects", "the entry no longer names the board");
    // Back keeps going: Lab Bot's own entry, then Ops Bot.
    await settle(() => { history.back(); });
    assert.equal(useApp.getState().selected, "lab");
    await settle(() => { history.back(); });
    assert.equal(useApp.getState().selected, "ops", "Back reaches the Bot from before");
  } finally {
    await settle(() => root.unmount());
    host.remove();
  }
});

test("a Projects link opened on a saved copy of the settings waits for the gateway's before showing the board", async () => {
  history.replaceState(null, "", "/");
  sources.length = 0;
  useApp.setState({
    bots: { lab: bot }, historicalBots: {}, selected: "lab", selectedThreadId: null, threads: {}, threadData: {}, projects: {},
    page: "projects", projectItemId: null, exchangeBotSlug: null, dialog: null, detailsOpen: false,
    settings: settings(true), settingsConfirmed: false,
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await settle(() => root.render(h(Shell)));
    assert.equal(useApp.getState().page, "projects", "the link is kept, not dropped");
    assert.equal(host.querySelector('[aria-label="Projects"]'), null, "nothing names Projects yet");
    assert.equal(sources.length, 0, "and nothing follows the board");
    assert.ok(host.querySelector(".chat-view"), "the chat shows meanwhile");
    await settle(() => useApp.setState({ settingsConfirmed: true }));
    assert.equal(useApp.getState().page, "projects");
    assert.ok(sources.some((source) => source.url === "/api/projects/events"), "confirmed on: the board opens");
    assert.equal(host.querySelector(".chat-view"), null);
  } finally {
    await settle(() => root.unmount());
    host.remove();
  }
});

test("a Projects link opened on a saved copy is dropped once the gateway says Projects is off", async () => {
  sources.length = 0;
  useApp.setState({ bots: { lab: bot }, selected: "lab", page: "projects", settings: settings(true), settingsConfirmed: false });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await settle(() => root.render(h(Shell)));
    assert.equal(useApp.getState().page, "projects");
    await settle(() => useApp.setState({ settings: settings(false), settingsConfirmed: true }));
    assert.equal(useApp.getState().page, null);
    assert.equal(sources.length, 0);
  } finally {
    await settle(() => root.unmount());
    host.remove();
  }
});

test("Back from a sub-agent leaves its Bot's chat able to go back further", async () => {
  const child = { id: "child", title: "Sub-agent", status: "idle", lineage: { parentThreadId: "thread-main" } };
  const ops = { ...bot, slug: "ops", name: "Ops Bot", primary: false, mainThreadId: "thread-ops" };
  history.pushState(null, "", "/");
  useApp.setState({
    bots: { lab: bot, ops }, historicalBots: {}, selected: "ops", selectedThreadId: null, threads: { child }, threadData: {}, projects: {},
    page: null, projectItemId: null, exchangeBotSlug: null, dialog: null, detailsOpen: false,
    settings: settings(false), settingsConfirmed: true,
  });
  const at = () => [useApp.getState().selected, useApp.getState().selectedThreadId];
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await settle(() => root.render(h(Shell)));
    await settle(() => select("lab"));
    await settle(() => selectThread(bot, "child"));
    assert.deepEqual(at(), ["lab", "child"]);
    const back = host.querySelector<HTMLButtonElement>(".chat-back");
    assert.ok(back, "the sub-agent shows its Back button");
    await settle(() => back.click());
    assert.deepEqual(at(), ["lab", null], "Back opens the Bot's chat");
    await settle(() => { history.back(); });
    assert.deepEqual(at(), ["ops", null], "Back again leaves the Bot, not into the sub-agent");

    // Opened over no chat, as from a notification, the parent takes the sub-agent's place.
    history.pushState(null, "", "/");
    await settle(() => selectThread(bot, "child"));
    await settle(() => backToThread(bot, "thread-main"));
    assert.deepEqual(at(), ["lab", null]);
    await settle(() => { history.back(); });
    assert.notDeepEqual(at(), ["lab", "child"], "the sub-agent's entry is gone");
    await settle(() => { history.back(); });
    assert.deepEqual(at(), ["ops", null]);
  } finally {
    await settle(() => root.unmount());
    host.remove();
  }
});

test("Back from a thread another Bot's project owns returns to the chat that linked to it", async () => {
  // A Bot can start a thread in a project a hidden Bot lives in; the link opens it as that Bot's.
  const thread = { id: "launched", title: "Launched", status: "idle", projectId: "site", lineage: { parentThreadId: null } };
  const child = { id: "child", title: "Sub-agent", status: "idle", lineage: { parentThreadId: "thread-main" } };
  const site = { ...bot, slug: "site", name: "Site Bot", primary: false, hidden: true, mainThreadId: "thread-site", projectId: "site" };
  history.pushState(null, "", "/");
  useApp.setState({
    bots: { lab: bot, site }, historicalBots: {}, selected: "lab", selectedThreadId: null, threads: { launched: thread, child }, threadData: {}, projects: {},
    page: null, projectItemId: null, exchangeBotSlug: null, dialog: null, detailsOpen: false,
    settings: settings(false), settingsConfirmed: true,
  });
  const at = () => [useApp.getState().selected, useApp.getState().selectedThreadId];
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const back = () => settle(() => {
    const button = host.querySelector<HTMLButtonElement>(".chat-back");
    assert.ok(button, "the thread shows its Back button");
    button.click();
  });
  try {
    await settle(() => root.render(h(Shell)));
    await settle(() => selectThread(site, "launched"));
    assert.deepEqual(at(), ["site", "launched"]);
    await back();
    assert.deepEqual(at(), ["lab", null], "Back returns to the Bot it was opened from, not the hidden one");

    // The same from inside one of the Bot's own sub-agents.
    await settle(() => selectThread(bot, "child"));
    await settle(() => selectThread(site, "launched"));
    await back();
    assert.deepEqual(at(), ["lab", "child"]);
    await back();
    assert.deepEqual(at(), ["lab", null]);

    // A sub-agent opened from another Bot's chat goes back there too.
    await settle(() => select("site"));
    await settle(() => selectThread(bot, "child"));
    await back();
    assert.deepEqual(at(), ["site", null]);

    // With no chat beneath it, the owner's chat takes its place.
    history.replaceState(null, "", "/");
    await settle(() => selectThread(site, "launched"));
    await back();
    assert.deepEqual(at(), ["site", null]);
  } finally {
    await settle(() => root.unmount());
    host.remove();
  }
});
