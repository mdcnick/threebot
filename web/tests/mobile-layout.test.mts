import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import postcss, { type Declaration, type Rule } from "postcss";
import { buildOnce, domWindow, isModule, readBundledCss } from "./support.mts";
import { fileURLToPath } from "node:url";

// DOM lifecycle and CSS conditions/declarations only: happy-dom does not prove
// browser geometry, scrolling, safe areas, or software keyboard behavior.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://mobile-layout.test", width: 390, height: 844, settings: { device: { prefersReducedMotion: "reduce" } } }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "localStorage", "history", "location", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver", "ResizeObserver"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
const nativeMatchMedia = window.matchMedia.bind(window);
let pointer = "coarse";
// Supply pointer input and comma-query OR missing from happy-dom; use its width
// matcher against the actual production conditions rather than duplicate limits.
function matches(query) {
  return query.split(",").some((condition) => nativeMatchMedia(condition
    .replace(/\(not \(pointer: coarse\)\)/g, pointer !== "coarse" ? "(min-width: 0px)" : "(width < 0px)")
    .replace(/\(pointer: (coarse|fine|none)\)/g, (_, value) => value === pointer ? "(min-width: 0px)" : "(width < 0px)")
  ).matches);
}
// A MediaQueryList stand-in that the test can flip as the viewport changes.
type MediaChange = { matches: boolean; media: string };
type FakeMediaList = {
  media: string; matches: boolean; listeners: Set<(event: MediaChange) => void>;
  addEventListener(type: string, listener: (event: MediaChange) => void): void;
  removeEventListener(type: string, listener: (event: MediaChange) => void): void;
};
const mediaLists = new Set<FakeMediaList>();
window.matchMedia = globalThis.matchMedia = (media) => {
  const listeners: FakeMediaList["listeners"] = new Set();
  const list: FakeMediaList = {
    media, matches: matches(media), listeners,
    addEventListener(type, listener) { assert.equal(type, "change"); listeners.add(listener); },
    removeEventListener(type, listener) { assert.equal(type, "change"); listeners.delete(listener); },
  };
  mediaLists.add(list); return list as unknown as MediaQueryList;
};
function viewport(width, height, nextPointer) {
  pointer = nextPointer;
  window.happyDOM.setWindowSize({ width, height });
  for (const list of mediaLists) {
    const next = matches(list.media);
    if (next !== list.matches) {
      list.matches = next;
      for (const listener of list.listeners) listener({ matches: next, media: list.media });
    }
  }
}
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "mobile-layout-test",
    resolveId: (id) => id.endsWith("virtual:mobile-layout") ? "\0mobile-layout" : undefined,
    load: (id) => id === "\0mobile-layout" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { Shell, useNarrow } from ${JSON.stringify(`${src}App.tsx`)};
      export { MOBILE_LAYOUT_QUERY } from ${JSON.stringify(`${src}lib/layout.ts`)};
      export { Sidebar } from ${JSON.stringify(`${src}components/Sidebar.tsx`)};
      export { ChatComposer } from ${JSON.stringify(`${src}components/ChatComposer.tsx`)};
      export { ChatLimitsSetting } from ${JSON.stringify(`${src}components/ChatLimitsSetting.tsx`)};
      export { Details } from ${JSON.stringify(`${src}components/Details.tsx`)};
      export { useApp, dropInvalidExchange, openAppLink } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined,
    transform: (code, id) => isModule(id, `${src}App.tsx`) ? { code: `${code}\nexport { Shell, useNarrow };`, map: null } : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:mobile-layout", write: false, rollupOptions: { output: { entryFileNames: "entry.mjs", chunkFileNames: "[name]-[hash].mjs" } } },
});
const directory = await mkdtemp(join(tmpdir(), "bot-mobile-layout-"));
for (const output of bundle.output) { const file = join(directory, output.fileName); await mkdir(dirname(file), { recursive: true }); await writeFile(file, output.type === "chunk" ? output.code : output.source); }
const filename = join(directory, "entry.mjs");
const { createElement: h, act, createRoot, Shell, useNarrow, MOBILE_LAYOUT_QUERY, Sidebar, ChatComposer, ChatLimitsSetting, Details, useApp, dropInvalidExchange, openAppLink, t3 } = await import(pathToFileURL(filename).href);
const sheets = await Promise.all(["index.css", "mobile-chat.css", "mobile-settings.css"].map(async (name) => ({
  name, css: postcss.parse(await readBundledCss(join(src, name))),
})));
// Select source branches explicitly; don't imply happy-dom parses these queries
// or lays out the result as a browser does.
function stylesForViewport() {
  const style = document.createElement("style");
  style.textContent = sheets.map(({ css }) => {
    const selected = css.clone();
    selected.walkAtRules("media", (rule) => {
      if (matches(rule.params)) rule.replaceWith(...rule.nodes);
      else rule.remove();
    });
    selected.walkAtRules((rule) => { rule.remove(); });
    return selected.toString();
  }).join("\n");
  document.head.append(style); return style;
}
const cases = [
  [320, 568, "coarse", true], [390, 844, "coarse", true],
  [760, 390, "fine", true], [760.5, 390, "fine", false], [761, 390, "fine", false],
  [844, 390, "coarse", true], [844, 390, "fine", false], [844, 390, "none", false],
  [1024, 768, "coarse", true], [1024, 768, "fine", false],
  [1024.5, 768, "coarse", false], [1025, 768, "coarse", false],
  [1440, 900, "fine", false], [1920, 1080, "coarse", false],
];
let root, host;
const bot = { slug: "example", name: "Example", mainThreadId: "main", color: "teal", shape: "sphere", projectId: null, workspaceRoot: "/example" };
beforeEach(() => {
  viewport(390, 844, "coarse"); localStorage.clear(); history.replaceState(null, "", "/");
  t3.stream = () => ({ cancel() {}, done: Promise.resolve(), live: () => false });
  t3.call = async (method) => {
    if (method === "preview.list") return { sessions: [] };
    if (method === "projects.listEntries") return { entries: [], truncated: false };
    throw new Error(`Unexpected RPC: ${method}`);
  };
  globalThis.fetch = async () => { throw new Error("Unexpected HTTP request"); };
  useApp.setState({ bots: { example: bot }, historicalBots: {}, selected: "example", selectedThreadId: "main", threads: {}, threadData: {}, tasks: [], providers: [], projects: {}, detailsOpen: false, detailsTab: "details", dialog: null, toast: null, exchangeBotSlug: null, sidebarCompact: false, sidebarWidth: 280, detailsWidth: 320, settings: { userName: "", sections: [], theme: "system" } });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  assert.equal([...mediaLists].filter((list) => list.media === MOBILE_LAYOUT_QUERY).reduce((count, list) => count + list.listeners.size, 0), 0, "layout media listeners removed on unmount");
  mediaLists.clear(); document.body.replaceChildren(); document.head.replaceChildren();
});
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close(); await rm(directory, { recursive: true });
});
function Probe() { return h("output", null, String(useNarrow())); }

for (const [width, height, input, mobile] of cases) test(`layout hook/CSS: ${width}x${height} ${input} => ${mobile ? "mobile" : "desktop"}`, async () => {
  viewport(width, height, input); await act(async () => root.render(h(Probe)));
  assert.equal(host.textContent, String(mobile));
  assert.ok([...mediaLists].every((list) => list.media === MOBILE_LAYOUT_QUERY));
  for (const { name, css } of sheets) css.walkAtRules("media", (rule) => {
    if (rule.params.includes("width")) {
      const desktop = rule.params === "(width > 760px) and (not (pointer: coarse)), (width > 1024px)";
      assert.ok(desktop || rule.params === MOBILE_LAYOUT_QUERY, `${name} uses the shared mobile condition or its desktop inverse`);
      assert.equal(matches(rule.params), desktop ? !mobile : mobile, `${name}: ${rule.params}`);
    }
  });
});

test("live pointer/width changes update the hook", async () => {
  await act(async () => root.render(h(Probe)));
  for (const [width, height, input, mobile] of cases) {
    await act(async () => viewport(width, height, input)); assert.equal(host.textContent, String(mobile));
  }
});

test("the lazy Map page resolves without remounting the sidebar and returns to chat", async () => {
  await act(async () => root.render(h(Shell)));
  const sidebar = host.querySelector(".chat-view")?.closest("main")?.previousElementSibling;
  assert.ok(sidebar);
  await act(async () => useApp.setState({ page: "map" }));
  for (let attempt = 0; attempt < 50 && !host.querySelector('[aria-label="Map"]'); attempt++) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
  assert.ok(host.querySelector('[aria-label="Map"]'), "the dynamically imported page renders");
  assert.equal(host.querySelector('[aria-label="Map"]')?.closest("main")?.previousElementSibling, sidebar);
  await act(async () => useApp.setState({ page: null }));
  assert.ok(host.querySelector(".chat-view"), "the primary chat remains reachable");
});

test("breakpoint transitions retain chat, draft, dialog nodes and desktop resizing", async () => {
  await act(async () => root.render(h(Shell)));
  const chat = host.querySelector(".chat-view"), textarea = host.querySelector("textarea");
  assert.ok(chat); assert.ok(textarea); assert.equal(textarea.readOnly, true);
  assert.notEqual(document.activeElement, textarea, "opening chat does not focus composer");
  await act(async () => {
    textarea.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(textarea, "Unsent landscape draft");
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
    useApp.setState({ dialog: { kind: "main-bot", intent: { kind: "replace" } } });
  });
  const dialog = document.querySelector('[role="dialog"]'); assert.ok(dialog);
  for (const [width, height, input, mobile] of [[844, 390, "coarse", true], [844, 390, "fine", false], [1440, 900, "fine", false], [1024, 768, "coarse", true], [390, 844, "coarse", true]]) {
    await act(async () => viewport(width, height, input));
    assert.equal(host.querySelector(".chat-view"), chat); assert.equal(host.querySelector("textarea"), textarea);
    assert.equal(textarea.value, "Unsent landscape draft"); assert.equal(document.querySelector('[role="dialog"]'), dialog);
    assert.equal(host.querySelectorAll('[role="separator"]').length, mobile ? 0 : 1);
    assert.equal(Boolean(chat.querySelector('[aria-label="Back"]')), mobile);
    assert.notEqual(document.activeElement, textarea, "resizing while a modal stays open never steals focus into composer");
    assert.equal(dialog.contains(document.activeElement), true, "focus remains inside the open dialog across mobile-to-wide resizes");
  }
  await act(async () => useApp.setState({ dialog: null }));
  await act(async () => viewport(844, 390, "coarse"));
  assert.equal(textarea.readOnly, true);
  await act(async () => textarea.focus());
  assert.notEqual(document.activeElement, textarea, "programmatic focus cannot enable mobile editing");
  await act(async () => useApp.setState({ detailsOpen: true }));
  const details = host.querySelector(".bot-details"); assert.ok(details);
  const style = stylesForViewport();
  const shell = details.closest(".app-shell");
  assert.ok(shell);
  assert.equal(getComputedStyle(shell).position, "relative", "the phone shell anchors overlays inside the safe area");
  assert.ok(details.parentElement.classList.contains("absolute"), "Details stays inside the shell when the keyboard opens");
  style.remove();
  await act(async () => viewport(1440, 900, "fine"));
  assert.ok(details.parentElement.classList.contains("contents"), "desktop Details returns to its column");
  assert.equal(host.querySelector(".bot-details"), details); assert.equal(host.querySelectorAll('[role="separator"]').length, 2);
  const divider = host.querySelector('[aria-label="Resize details"]');
  await act(async () => divider.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
  assert.equal(useApp.getState().detailsWidth, 328);
});

for (const tab of ["details", "library", "computer"]) test(`Details ${tab} profile visibility follows mobile condition`, async () => {
  useApp.setState({ detailsTab: tab }); await act(async () => root.render(h(Details, { bot, threadId: "main" })));
  const profile = host.querySelector(".details-profile"); assert.ok(profile);
  for (const [width, height, input, mobile] of [[390, 844, "coarse", true], [844, 390, "coarse", true], [844, 390, "fine", false], [1024, 768, "coarse", true], [1920, 1080, "coarse", false]]) {
    viewport(width, height, input); const style = stylesForViewport();
    assert.equal(getComputedStyle(profile).display === "none", mobile && tab !== "details"); style.remove();
  }
});

test("mobile Details offers Memory and Instructions in one menu", async () => {
  useApp.setState({ detailsTab: "details", detailsOpen: true });
  await act(async () => root.render(h(Details, { bot, threadId: "main" })));
  const trigger = host.querySelector('.details-tabs [aria-haspopup="menu"]')!;
  trigger.focus();
  await act(async () => trigger.click());
  const sections = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  assert.ok(sections[0].textContent.includes("Instructions"));
  assert.equal(document.activeElement, sections[0]);
  const memory = sections.find(item => item.textContent.includes("Memory"));
  assert.ok(memory);
  const press = async (key: string) => act(async () => document.activeElement.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
  await press("ArrowUp");
  assert.equal(document.activeElement, memory);
  await press("Escape");
  assert.equal(document.activeElement, trigger);
  assert.equal(document.querySelector('[role="menu"]'), null);
  await act(async () => trigger.click());
  const reopened = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent.includes("Memory"));
  await act(async () => reopened!.click());
  assert.equal(useApp.getState().detailsTab, "memory");
});

test("mobile Details offers the ZIP export next to the folder it reads", async () => {
  useApp.setState({ detailsTab: "details", detailsOpen: true });
  await act(async () => root.render(h(Details, { bot, threadId: "main" })));
  const trigger = [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Export Bot…");
  assert.ok(trigger, "Details has an Export Bot… action");
  assert.ok(trigger.className.includes("min-h-11"), "Export Bot… keeps a 44px target");
  await act(async () => trigger.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  assert.ok(dialog);
  assert.match(dialog.textContent ?? "", /Export Example/);
  assert.ok([...dialog.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Review export"));
});

test("mobile Details has accessible Back button with 44px target and non-cyclic Library style", async () => {
  useApp.setState({ detailsTab: "library", detailsOpen: true });
  await act(async () => root.render(h(Details, { bot, threadId: "main" })));
  const back = host.querySelector(".details-back");
  assert.ok(back);
  assert.equal(back.getAttribute("aria-label"), "Back");
  viewport(390, 844, "coarse");
  const style = stylesForViewport();
  assert.equal(getComputedStyle(back).width, "44px");
  assert.equal(getComputedStyle(back).height, "44px");
  style.remove();

  const indexSheet = sheets.find(({ name }) => name === "index.css");
  assert.ok(indexSheet);
  const libRule = indexSheet.css.nodes.find((rule): rule is Rule => rule.type === "rule" && rule.selector === ".dark .bot-details:has(.library-view)");
  assert.ok(libRule, "library-view rule exists in dark mode");
  assert.equal(libRule.nodes.some((d): d is Declaration => d.type === "decl" && d.prop === "--bg-details" && d.value.includes("var(--bg-details)")), false);
  assert.equal(libRule.nodes.some((d): d is Declaration => d.type === "decl" && d.prop === "--bg-elevated" && d.value.includes("var(--bg-elevated)")), false);
  assert.equal(libRule.nodes.find((d): d is Declaration => d.type === "decl" && d.prop === "--bg-card")?.value, "var(--bg-elevated)");
});

test("coarse landscape retains content scrolling and bounded Settings/dialog declarations", () => {
  viewport(844, 390, "coarse"); stylesForViewport();
  host.innerHTML = '<section class="chat-view"><div class="chat-scroller"></div><div class="md"><pre><code>wide code</code></pre><div class="md-table-scroll"><table><tbody><tr><td>wide table</td></tr></tbody></table></div></div></section><div class="bot-modal-backdrop"><div data-bot-modal class="settings-modal"><div class="dialog-body"></div></div></div>';
  const computed = (selector) => getComputedStyle(host.querySelector(selector));
  assert.equal(computed(".chat-scroller").overflowX, "hidden");
  for (const selector of ["pre", ".md-table-scroll"]) {
    assert.equal(computed(selector).overflowX, "auto"); assert.equal(computed(selector).maxInlineSize, "100%");
  }
  assert.equal(computed("pre code").whiteSpace, "pre");
  // A scrolling table keeps its last (prose) column a phrase wide instead of one word per line.
  const proseColumn = sheets.find(({ name }) => name === "index.css").css.nodes.find((rule): rule is Rule => rule.type === "rule" && rule.selector === '.md-table[data-scrollable="true"] td:last-child');
  assert.match(proseColumn?.nodes.find((declaration): declaration is Declaration => declaration.type === "decl" && declaration.prop === "min-width")?.value ?? "", /16em/);
  assert.equal(computed(".settings-modal").position, "static"); assert.equal(computed(".settings-modal").maxHeight, "100%");
  // happy-dom cannot compute dvh; inspect that declaration directly.
  const backdrop = sheets.find(({ name }) => name === "mobile-settings.css").css.nodes.find((rule): rule is Rule => rule.type === "rule" && rule.selector === ".bot-modal-backdrop");
  assert.equal(backdrop.nodes.find((declaration): declaration is Declaration => declaration.type === "decl" && declaration.prop === "height").value, "100dvh");
  assert.equal(computed(".settings-modal").maxWidth, "100%");
  assert.equal(computed(".dialog-body").overflowY, "auto");
});

test("bundled mobile cascade keeps sheets, file viewer, and search aligned with --app-top/--app-height and keyboard state", () => {
  viewport(390, 844, "coarse");
  const style = stylesForViewport();
  document.documentElement.style.setProperty("--app-top", "24px");
  document.documentElement.style.setProperty("--app-height", "520px");
  host.innerHTML = [
    '<div class="bot-modal-backdrop workspace-page-backdrop"><div data-bot-modal class="workspace-page-sheet"><div class="bot-modal-header"></div></div></div>',
    '<div class="bot-modal-backdrop"><div data-bot-modal class="search-dialog"><div class="search-results"></div><div class="search-field"></div></div></div>',
    '<div class="bot-modal-backdrop"><div data-bot-modal class="settings-modal"><div class="settings-content"></div></div></div>',
    '<div class="import-workspace-footer"></div>',
  ].join("");
  try {
    const computed = (selector: string) => getComputedStyle(host.querySelector(selector)!);
    // workspace-page-backdrop wins over layout.css's padding: 0 and lowers its header to 60px.
    const workspaceBackdrop = host.querySelector(".bot-modal-backdrop.workspace-page-backdrop");
    workspaceBackdrop.style.setProperty("--dialog-top", "59px");
    assert.equal(getComputedStyle(workspaceBackdrop).paddingTop, "59px");
    assert.equal(getComputedStyle(workspaceBackdrop).top, "24px");
    assert.equal(getComputedStyle(workspaceBackdrop).height, "520px");
    assert.equal(computed(".workspace-page-sheet > .bot-modal-header").minHeight, "60px");
    assert.equal(computed(".search-results").paddingTop, "16px");

    // Keyboard open trims bottom home-indicator padding on active sheets.
    document.documentElement.dataset.keyboard = "open";
    assert.equal(computed(".search-field").paddingBottom, "14px");
    assert.equal(computed(".settings-modal .settings-content").paddingBottom, "16px");
    assert.equal(computed(".import-workspace-footer").paddingBottom, "12px");
  } finally {
    delete document.documentElement.dataset.keyboard;
    document.documentElement.style.removeProperty("--app-top");
    document.documentElement.style.removeProperty("--app-height");
    style.remove();
  }
});

test("mobile quota follows the active model without rereading provider data", async () => {
  const model = (instanceId: string) => ({ instanceId, model: "example" });
  const providers = ["default", "bot", "project", "thread"].map((instanceId, index) => ({
    instanceId, displayName: instanceId, driver: "codex", models: [],
    usageLimits: { windows: [{ id: "weekly", usedPercent: 10 + index }] },
  }));
  let reads = 0;
  const call = t3.call;
  t3.call = async method => {
    if (method !== "server.getConfig") return call(method);
    reads++;
    return { providers };
  };
  useApp.setState({ providers, settings: { ...useApp.getState().settings, defaultModel: model("default") } });
  await act(async () => root.render(h(Sidebar, { wide: true })));
  const reading = () => host.querySelector("[data-chat-limits]")?.textContent;
  assert.equal(reading(), undefined, "hidden by default until opted in");
  assert.equal(reads, 0, "does not read provider data while opted out");
  await act(async () => useApp.setState({ settings: { ...useApp.getState().settings, showChatLimits: true } }));
  assert.match(reading(), /default.*90%/);
  await act(async () => useApp.setState({ bots: { example: { ...bot, primary: true, projectId: "p", model: model("bot") } } }));
  assert.match(reading(), /bot.*89%/);
  await act(async () => useApp.setState({ projects: { p: { id: "p", defaultModelSelection: model("project") } } }));
  assert.match(reading(), /project.*88%/);
  await act(async () => useApp.setState({ threads: { main: { id: "main", modelSelection: model("thread") } } }));
  assert.match(reading(), /thread.*87%/);
  assert.equal(reads, 1);
  await act(async () => useApp.setState({ settings: { ...useApp.getState().settings, showChatLimits: false } }));
  assert.equal(reading(), undefined, "Settings → Usage can turn it back off");
});

test("chat limits strip and settings toggle default off and show when opted in", async () => {
  const model = { instanceId: "codex", model: "example" };
  const providers = [{
    instanceId: "codex", displayName: "Codex", driver: "codex", models: [],
    usageLimits: { windows: [{ id: "weekly", usedPercent: 25 }] },
  }];
  const call = t3.call;
  t3.call = async (method) => method === "server.getConfig" ? { providers } : call(method);
  const composerBot = { ...bot, model };
  useApp.setState({ providers, bots: { example: composerBot }, settings: { ...useApp.getState().settings } });

  await act(async () => root.render(h(ChatLimitsSetting)));
  const toggle = () => host.querySelector('button[role="switch"]');
  assert.equal(toggle()?.getAttribute("aria-checked"), "false", "switch is off when showChatLimits is omitted");
  await act(async () => useApp.setState({ settings: { ...useApp.getState().settings, showChatLimits: true } }));
  assert.equal(toggle()?.getAttribute("aria-checked"), "true", "switch is on when showChatLimits is true");
  await act(async () => useApp.setState({ settings: { ...useApp.getState().settings, showChatLimits: false } }));
  assert.equal(toggle()?.getAttribute("aria-checked"), "false", "switch is off when showChatLimits is false");

  useApp.setState({ settings: { ...useApp.getState().settings, showChatLimits: undefined } });
  await act(async () => root.render(h(ChatComposer, {
    bot: composerBot, threadId: "main", working: false, embedded: false, offline: false, inVoiceChat: false, onVoiceChat: () => {},
  })));
  const reading = () => host.querySelector("[data-chat-limits]")?.textContent;
  assert.equal(reading(), undefined, "composer limits strip is hidden by default when unset");
  await act(async () => useApp.setState({ settings: { ...useApp.getState().settings, showChatLimits: true } }));
  assert.match(reading(), /Codex.*75%/, "composer limits strip renders when opted in");
  await act(async () => useApp.setState({ settings: { ...useApp.getState().settings, showChatLimits: false } }));
  assert.equal(reading(), undefined, "composer limits strip hides when turned off");
});

test("#555: an exchange opened straight from a link closes to its chat in place, never back out of the app", async () => {
  viewport(1440, 900, "fine");
  const peer = { ...bot, slug: "peer", name: "Peer", mainThreadId: "peer-main" };
  useApp.setState({ bots: { example: bot, peer }, exchangeBotSlug: "peer" });
  const back = history.back;
  let backs = 0;
  history.back = () => { backs++; };
  try {
    await act(async () => root.render(h(Shell)));
    // The linked exchange closes (here its overlay can't load, as it can't without a connection; or by Close).
    await act(async () => useApp.setState({ exchangeBotSlug: null }));
    assert.equal(backs, 0, "nothing of this app is under the linked exchange");
    assert.notEqual(history.state?.view, "exchange");
    assert.doesNotMatch(location.search, /exchange=/u);
  } finally {
    history.back = back;
  }
});

test("#555: on a phone, an exchange that turns out to be with the Bot itself returns to its chat, never to the Bot list or a second copy", async () => {
  viewport(390, 844, "coarse");
  const peer = { ...bot, slug: "peer", name: "Peer", mainThreadId: "peer-main" };
  useApp.setState({ bots: { example: bot, peer }, exchangeBotSlug: null });
  await act(async () => root.render(h(Shell)));
  const back = history.back;
  let backs = 0;
  history.back = () => { backs++; };
  try {
    // Opened over the chat: going back returns to that chat entry, so there is no duplicate to swipe past.
    await act(async () => {
      useApp.setState({ exchangeBotSlug: "peer" });
      assert.equal(history.state?.view, "exchange");
      dropInvalidExchange();
    });
    assert.equal(backs, 1);
    // Opened over the Bot list (a cold link): the chat takes its place, never a step back to the list.
    await act(async () => {
      useApp.setState({ exchangeBotSlug: "peer" });
      history.replaceState({ ...history.state, under: "list" }, "");
      dropInvalidExchange();
    });
    assert.equal(backs, 1, "not back to the Bot list");
    assert.equal(history.state?.view, "chat");
    assert.doesNotMatch(location.search, /exchange=/u);
  } finally {
    history.back = back;
  }
});

test("#555: a link or Forward to an exchange that names no other Bot opens the chat and rewrites the entry", async () => {
  viewport(390, 844, "coarse");
  const peer = { ...bot, slug: "peer", name: "Peer", mainThreadId: "peer-main" };
  const copy = { ...bot, slug: "example-copy", name: "Example copy" };
  useApp.setState({ auth: "ready", bots: { example: bot, peer, "example-copy": copy }, selectedThreadId: null, exchangeBotSlug: null });
  await act(async () => root.render(h(Shell)));
  const back = history.back;
  let backs = 0;
  history.back = () => { backs++; };
  try {
    // A link, with an exchange open over the Bot list, names two records of one chat: the chat takes the entry.
    await act(async () => {
      useApp.setState({ exchangeBotSlug: "peer" });
      history.replaceState({ ...history.state, under: "list" }, "");
      assert.equal(openAppLink("/?bot=example&exchange=example-copy"), true);
    });
    assert.equal(useApp.getState().exchangeBotSlug, null);
    assert.equal(backs, 0, "not back to the Bot list");
    assert.equal(history.state?.view, "chat");
    // Forward (or Back) onto an exchange entry that is no longer one: the chat, and the address says so.
    await act(async () => {
      history.pushState({ view: "exchange", slug: "example", threadId: null, otherSlug: "example-copy", under: "chat" }, "", "/?bot=example&exchange=example-copy");
      window.dispatchEvent(new window.PopStateEvent("popstate", { state: history.state }));
    });
    assert.equal(useApp.getState().exchangeBotSlug, null);
    assert.notEqual(history.state?.view, "exchange");
    assert.doesNotMatch(location.search, /exchange=/u);
  } finally {
    history.back = back;
  }
});
