import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
} as unknown as typeof MessageChannel;

const window = domWindow(new Window({ url: "http://grokbot-ui.test", width: 1280, height: 860 }));
for (const key of [
  "window",
  "document",
  "location",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
  "MutationObserver",
  "localStorage",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "ResizeObserver",
  "IntersectionObserver",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const matchMediaList = window.matchMedia.bind(window);
window.matchMedia = (query: string) => matchMediaList(query.split(",")[0]);
window.HTMLElement.prototype.getClientRects = function (this: HTMLElement) {
  return (this.hidden ? [] : [{ width: 32, height: 32 }]) as unknown as DOMRectList;
};

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  root: webRoot,
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "grokbot-ui-test-entry",
      resolveId: (id) => (id.endsWith("virtual:grokbot-ui") ? "\0grokbot-ui" : undefined),
      load: (id) =>
        id === "\0grokbot-ui"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export { chatDraft } from ${JSON.stringify(src + "lib/chatDrafts.ts")};
            export { ChatComposer } from ${JSON.stringify(`${src}components/ChatComposer.tsx`)};
            export { Details } from ${JSON.stringify(`${src}components/Details.tsx`)};
            export { SettingsDialog } from ${JSON.stringify(`${src}components/SettingsDialog.tsx`)};
            export { NewBotDialog } from ${JSON.stringify(`${src}components/NewBotDialog.tsx`)};
            export { Sidebar } from ${JSON.stringify(`${src}components/Sidebar.tsx`)};
            export { useApp } from ${JSON.stringify(`${src}store.ts`)};
          `
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: {
    ssr: "virtual:grokbot-ui",
    write: false,
  },
});

const dir = await mkdtemp(join(tmpdir(), "threebot-grokbot-ui-"));
const entry = join(dir, "bundle.mjs");
await writeFile(entry, entryChunk(bundle).code);
const mod = await import(pathToFileURL(entry).href);
const { createElement: h, act, createRoot, ChatComposer, Details, SettingsDialog, NewBotDialog, Sidebar, useApp } = mod;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const sampleBot = {
  slug: "grok",
  name: "Grok",
  label: "Primary assistant",
  shape: "ball",
  color: "black",
  primary: true,
  pinned: true,
  hidden: false,
  workspaceRoot: "/tmp/grok",
  projectId: "proj-1",
  mainThreadId: "thread-1",
  notifications: true,
};

const sampleSettings = {
  userName: "Alex",
  theme: "dark" as const,
  palette: "grokbot" as const,
  accent: "bot" as const,
  autoReview: true,
  timezone: "UTC",
  sections: [],
  rules: { alwaysAsk: [], allowWithoutAsking: [] },
};

beforeEach(() => {
  localStorage.clear();
  document.documentElement.dataset.uiStyle = "default";
  document.body.innerHTML = "";
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  useApp.setState({
    bots: { grok: sampleBot },
    historicalBots: {},
    rooms: {},
    projects: {},
    threads: {},
    threadData: {},
    previews: {},
    tasks: [],
    routineAlerts: [],
    providers: [],
    providersLoaded: true,
    selected: "grok",
    selectedThreadId: "thread-1",
    detailsOpen: true,
    detailsTab: "details",
    settingsPane: "general",
    dialog: null,
    page: null,
    settings: sampleSettings,
    connection: "open",
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.documentElement.dataset.uiStyle = "default";
  document.body.innerHTML = "";
});

after(async () => {
  for (const ch of channels) {
    ch.port1.close();
    ch.port2.close();
  }
  await rm(dir, { recursive: true, force: true });
});

/**
 * Interface style is presentation only. Each test runs the same assertions with the Threebot and Grok
 * Bot styles, so a palette or style can never relocate navigation, swap an editor or hide a feature.
 */
const STYLES = ["default", "grokbot"] as const;
const useStyle = (style: (typeof STYLES)[number]) => { document.documentElement.dataset.uiStyle = style; };
const reset = async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
};
const setInput = async (el: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
    el.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
};
const labels = (selector: string, scope: ParentNode = document) => [...scope.querySelectorAll(selector)].map((el) => el.textContent?.trim());
const controlNames = (scope: ParentNode) => [...scope.querySelectorAll("button, input, select, textarea, [role='tab']")]
  .map((el) => el.getAttribute("aria-label") || el.textContent?.trim() || el.tagName);

test("switching interface style live keeps every Sidebar, Details and Settings control in place", async () => {
  const snapshot = async () => {
    await act(async () => root.render(h("div", null, h(Sidebar), h(Details, { bot: sampleBot, threadId: "thread-1" }), h(SettingsDialog))));
    return controlNames(document.body);
  };
  useStyle("default");
  const before = await snapshot();
  await act(async () => {
    useStyle("grokbot");
    window.dispatchEvent(new window.Event("threebot:theme-prefs-changed"));
  });
  const after = await snapshot();
  assert.deepEqual(after, before);
  assert.ok(before.length > 20, "the snapshot covers real controls");
});

test("Details keeps two primary tabs, every secondary section, Library search and profile editing in both styles", async () => {
  for (const style of STYLES) {
    useStyle(style);
    useApp.setState({ detailsTab: "details" });
    await reset();
    await act(async () => root.render(h(Details, { bot: sampleBot, threadId: "thread-1" })));
    assert.deepEqual(labels('[role="tab"]', host), ["Details", "Library"], style);
    await act(async () => host.querySelector<HTMLButtonElement>('.details-tabs [aria-haspopup="menu"]')!.click());
    const sections = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    assert.deepEqual(sections.map(el => el.querySelectorAll("span")[1].textContent), ["Instructions", "Computer", "Memory"]);
    await act(async () => sections[0].click());
    assert.equal(useApp.getState().detailsTab, "instructions");
    assert.equal(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent, "Instructions");
    await act(async () => host.querySelector<HTMLButtonElement>('#details-tab-details')!.click());
    assert.ok(host.querySelector('button[title="Change avatar"]'), `${style}: avatar control`);
    assert.ok(host.textContent?.includes("Routines"), `${style}: routines`);
    assert.equal(host.querySelector('[aria-label^="Manage "]'), null, `${style}: no style-only Manage view`);

    const libraryTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent?.trim() === "Library")!;
    await act(async () => libraryTab.click());
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Search library"]');
    assert.ok(search, `${style}: Library search`);
    assert.deepEqual(labels('[aria-label="Library filters"] [role="tab"]', host), ["All", "Pages", "Media", "Links", "Files"]);
    await setInput(search!, "quarterly");
    assert.equal(search!.value, "quarterly", `${style}: Library search is editable`);
  }
});

test("Settings uses one grouped nav with search, one General pane and one Models home in both styles", async () => {
  const expectedNav = ["Account", "General", "Usage", "Vault", "Permissions", "Models", "Bots", "Skills", "Machines", "Apps", "Voice", "Appearance", "Notifications", "Remote access", "Updates", "Labs"];
  for (const style of STYLES) {
    useStyle(style);
    useApp.setState({ settingsPane: "general" });
    await reset();
    await act(async () => root.render(h(SettingsDialog)));
    assert.deepEqual(labels(".settings-nav button:not(.settings-search-clear)"),
      ["Account", "General", "Models", "Usage", "Preferences", "Bots & tools", "Access & system"], style);
    const reach = new Set<string>();
    for (const group of document.querySelectorAll<HTMLButtonElement>(".settings-nav button[aria-expanded]")) {
      await act(async () => group.click());
      assert.equal(document.querySelectorAll('.settings-nav [aria-expanded="true"]').length, 1);
      labels(".settings-nav button:not([aria-expanded])").forEach(name => reach.add(name));
    }
    assert.deepEqual([...reach].sort(), [...expectedNav].sort());
    assert.ok(document.querySelector('input[aria-label="Search settings"]'), `${style}: settings search`);
    for (const label of ["Language", "Timezone", "Keyboard shortcuts"]) assert.ok(document.querySelector(`select[aria-label="${label}"]`), `${style}: ${label}`);
    // Theme and voice settings each live in their own pane, never duplicated into General.
    assert.equal(document.querySelector('select[aria-label="Theme"]'), null, style);
    assert.equal(document.querySelector('select[aria-label="Voice language"]'), null, style);

    await act(async () => { useApp.setState({ settingsPane: "bots" }); });
    assert.equal(document.body.textContent?.includes("Set up providers"), false, `${style}: model rows live only in Models`);
    await act(async () => { useApp.setState({ settingsPane: "models" }); });
    assert.ok(document.body.textContent?.includes("Set up providers"), `${style}: Models pane`);
  }
});

test("New Bot has the same fields, shortcuts and avatar picker in both styles", async () => {
  for (const style of STYLES) {
    useStyle(style);
    await reset();
    await act(async () => root.render(h(NewBotDialog)));
    assert.ok(document.body.textContent?.includes("Create New Bot"), style);
    assert.ok(document.querySelector('input[aria-label="Name your Bot"]'), style);
    assert.ok(document.querySelector('input[aria-label="What is it for?"]'), style);
    for (const text of ["Browse Templates", "Create"]) assert.ok([...document.querySelectorAll("button")].some((b) => b.textContent?.trim().endsWith(text)), `${style}: ${text}`);
    assert.ok(document.querySelector(".new-bot-from-project"), `${style}: start from a project`);
    assert.ok(document.querySelector('[aria-label="Edit Bot avatar"]'), `${style}: avatar editor`);
    await act(async () => document.querySelector<HTMLButtonElement>(".new-bot-more-toggle")!.click());
    assert.equal(document.querySelectorAll(".new-bot-sheet .avatar-shapes button").length, 14, `${style}: shape quick picker`);
    assert.ok(document.querySelector('select[aria-label="Section"]'), `${style}: section`);
  }
});

test("Sidebar centers Work and Create with secondary tools in menus in both styles", async () => {
  for (const style of STYLES) {
    useStyle(style);
    useApp.setState({ dialog: null });
    await reset();
    await act(async () => root.render(h(Sidebar)));
    assert.ok(host.querySelector('[aria-label="Collapse sidebar"]'), `${style}: collapse`);
    assert.ok(!host.textContent?.includes("Bot Map"), `${style}: Bot Map row`);
    assert.ok(host.textContent?.includes("Work"), `${style}: Work row`);
    assert.equal(host.querySelector('[aria-label="Apps"]'), null, "Apps lives in the account menu");

    await act(async () => host.querySelector<HTMLButtonElement>(".new-bot-button")!.click());
    const createItems = labels('[role="menuitem"]');
    for (const item of ["New Bot", "Browse Templates", "New Room", "New routine"]) assert.ok(createItems.some((label) => label?.startsWith(item)), `${style}: ${item}`);
    const newBot = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.trim().startsWith("New Bot"))!;
    await act(async () => newBot.click());
    assert.equal(useApp.getState().dialog, "new-bot", style);

    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Account menu"], .sidebar-account-footer button')!.click());
    const accountItems = labels('[role="menuitem"]');
    const signOut = [...host.querySelectorAll('[role="menuitem"]')].find(item => item.textContent?.trim() === "Sign out");
    assert.ok(signOut?.classList.contains("text-danger"), `${style}: Sign out uses the destructive menu treatment`);
    assert.ok(!accountItems.includes("More"), "Account does not duplicate Work and Create");
    for (const item of ["Settings", "Usage", "Apps", "Get Threebot for mobile", "What's new", "Sign out"]) assert.ok(accountItems.some((label) => label?.startsWith(item)), `${style}: account ${item} in ${accountItems.join(", ")}`);
  }
});

test("Permissions uses one rule editor and explains when rules are inactive, in both styles", async () => {
  for (const style of STYLES) {
    useStyle(style);
    useApp.setState({
      settingsPane: "permissions",
      settings: { ...sampleSettings, autoReview: false, rules: { alwaysAsk: ["Ask before purchasing"], allowWithoutAsking: ["Read project files"] } },
    });
    await reset();
    await act(async () => root.render(h(SettingsDialog)));
    const text = document.body.textContent ?? "";
    for (const expected of ["Always Ask", "Allow without Asking", "Ask before purchasing", "Read project files", "Rules only apply with Auto-review"]) assert.ok(text.includes(expected), `${style}: ${expected}`);
    assert.equal(document.querySelectorAll('[aria-label="Edit rule"]').length, 2, style);
  }
});

test("Create routine returns to the main chat and preserves unsent text", async () => {
  const draft = mod.chatDraft(sampleBot, sampleBot.mainThreadId);
  draft.setText("Keep this draft");
  useApp.setState({ selectedThreadId: "side-1", page: "work", detailsOpen: true });
  await act(async () => root.render(h(Sidebar)));
  await act(async () => host.querySelector<HTMLButtonElement>(".new-bot-button")!.click());
  const routine = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent?.startsWith("New routine"));
  assert.ok(routine);
  await act(async () => routine.click());
  const state = useApp.getState();
  assert.equal(state.selected, sampleBot.slug);
  assert.equal(state.selectedThreadId, null);
  assert.equal(state.page, null);
  assert.equal(state.detailsOpen, false);
  assert.equal(draft.getSnapshot().text, "Keep this draft\n\nSet up a routine");
  draft.setText("");
});

test("Composer offers Teach a task in both styles and keeps it out of side chats", async () => {
  for (const style of STYLES) {
    useStyle(style);
    await reset();
    await act(async () => root.render(h(ChatComposer, { key: style, bot: sampleBot, threadId: "thread-1", working: false, embedded: false, offline: false, inVoiceChat: false, onVoiceChat: () => {} })));
    const textarea = host.querySelector("textarea")!;
    assert.equal(textarea.placeholder, "Ask Grok", style);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Composer actions"]')!.click());
    const teach = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.trim() === "Teach a task");
    assert.ok(teach, `${style}: Teach a task`);
    await act(async () => teach!.click());
    assert.equal(host.querySelector("textarea")!.value, "Teach you a task: ", style);

    await reset();
    await act(async () => root.render(h(ChatComposer, { key: `${style}-side`, bot: sampleBot, threadId: "side-1", working: false, embedded: true, offline: false, inVoiceChat: false, onVoiceChat: () => {} })));
    const actions = host.querySelector<HTMLButtonElement>('[aria-label="Composer actions"]');
    if (actions) await act(async () => actions.click());
    assert.equal([...document.querySelectorAll('[role="menuitem"]')].some((el) => el.textContent?.trim() === "Teach a task"), false, `${style}: side chat`);
  }
});

test("Settings live search filters panes by keyword in both styles", async () => {
  for (const style of STYLES) {
    useStyle(style);
    useApp.setState({ settingsPane: "general", dialog: "settings" });
    await reset();
    await act(async () => root.render(h(SettingsDialog)));
    const search = document.querySelector<HTMLInputElement>('input[aria-label="Search settings"]')!;
    assert.ok(search, style);
    await setInput(search, "tailscale");
    assert.deepEqual(labels(".settings-nav button:not(.settings-search-clear)"), ["Remote access"], style);

    // Pressing Enter jumps directly to the first matching pane.
    await act(async () => {
      search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    assert.equal(useApp.getState().settingsPane, "access", style);

    // Pressing Escape clears search without closing the dialog.
    await act(async () => {
      search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    assert.equal(search.value, "", style);
    assert.equal(useApp.getState().dialog, "settings", style);
  }
});

test("Cloud transcription lives inside VoicePane and is removed from BetaPane", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    if (String(url) === "/api/voice/cloud") {
      return Response.json({
        provider: null,
        model: null,
        models: { openai: "gpt-live-transcribe", gemini: "gemini-2.5-flash" },
        options: { openai: ["gpt-live-transcribe"], gemini: ["gemini-2.5-flash"] },
        hasKey: { openai: false, gemini: false },
      });
    }
    return Response.json({});
  }) as typeof fetch;
  try {
    useApp.setState({ settingsPane: "voice" });
    await act(async () => root.render(h(SettingsDialog)));
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    assert.ok(document.body.textContent?.includes("Cloud transcription"));
    assert.ok(document.querySelector('select[aria-label="Cloud transcription"]'));
    assert.ok(document.querySelector('select[aria-label="Voice language"]'), "voice language lives in Voice");

    await act(async () => { useApp.setState({ settingsPane: "beta" }); });
    await act(async () => root.render(h(SettingsDialog)));
    assert.equal(document.body.textContent?.includes("Cloud transcription"), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("mobile Settings home lists every pane with account and search in both styles", async () => {
  const origMatch = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 760px"),
    media: query,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
  try {
    for (const style of STYLES) {
      useStyle(style);
      useApp.setState({ settingsPane: "overview" });
      await reset();
      await act(async () => root.render(h(SettingsDialog)));
      const home = document.querySelector(".settings-home")!;
      assert.ok(home, style);
      assert.ok(!home.textContent?.includes("Remote access"));
      const system = [...home.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Access & system");
      await act(async () => system!.click());
      for (const pane of ["Account", "General", "Permissions", "Models", "Preferences", "Remote access", "Labs", "Sign out"]) assert.ok(home.textContent?.includes(pane), `${style}: ${pane}`);

      const search = home.querySelector<HTMLInputElement>('input[aria-label="Search settings"]')!;
      await setInput(search, "tailscale");
      assert.ok(home.textContent?.includes("Remote access"), style);
      assert.equal(home.textContent?.includes("Permissions"), false, `${style}: search filters`);
    }
  } finally {
    window.matchMedia = origMatch;
  }
});
