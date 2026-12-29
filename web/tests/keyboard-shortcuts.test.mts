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

const window = domWindow(
  new Window({
    url: "http://shortcuts.test",
    width: 1280,
    height: 840,
    settings: { device: { prefersReducedMotion: "reduce" } },
  }),
);
for (const key of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
  "MessageEvent",
  "localStorage",
  "location",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "ResizeObserver",
  "IntersectionObserver",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.HTMLElement.prototype.getClientRects = () => [{ width: 32, height: 32 }] as unknown as DOMRectList;

let standaloneQueryMatches: Record<string, boolean> = {};
const mediaListeners = new Map<string, Set<() => void>>();

function installMatchMediaMock() {
  const fn = (query: string): MediaQueryList => {
    const matches = Boolean(standaloneQueryMatches[query]);
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        const set = mediaListeners.get(query) ?? new Set();
        if (typeof listener === "function") set.add(listener as () => void);
        mediaListeners.set(query, set);
      },
      removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        if (typeof listener === "function") mediaListeners.get(query)?.delete(listener as () => void);
      },
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    } as unknown as MediaQueryList;
  };
  window.matchMedia = fn;
  Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: fn });
}

function setDisplayMode(query: string, matches: boolean) {
  standaloneQueryMatches = matches ? { [query]: true } : {};
  for (const listener of mediaListeners.get(query) ?? []) listener();
}

installMatchMediaMock();

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const src = fileURLToPath(new URL("../src/", import.meta.url));

const bundle = await buildOnce({
  root: webRoot,
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "keyboard-shortcuts-test-entry",
      resolveId: (id) => (id.endsWith("virtual:keyboard-shortcuts") ? "\0keyboard-shortcuts" : undefined),
      load: (id) =>
        id === "\0keyboard-shortcuts"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export * from ${JSON.stringify(`${src}lib/shortcuts.ts`)};
            export { handleGlobalShortcutKeydown } from ${JSON.stringify(`${src}App.tsx`)};
            export { SettingsDialog } from ${JSON.stringify(`${src}components/SettingsDialog.tsx`)};
            export { KeyboardShortcutsDialog } from ${JSON.stringify(`${src}components/KeyboardShortcutsDialog.tsx`)};
            export { Sidebar } from ${JSON.stringify(`${src}components/Sidebar.tsx`)};
            export { HtmlRenderDialog } from ${JSON.stringify(`${src}components/HtmlRenderDialog.tsx`)};
            export { HtmlRenderFrame } from ${JSON.stringify(`${src}components/HtmlRenderFrame.tsx`)};
            export { HTML_RENDER_SHORTCUT_MESSAGE_TYPE, HTML_RENDER_THEME_MESSAGE_TYPE } from ${JSON.stringify(`${src}lib/htmlRenderProtocol.ts`)};
            export { useApp } from ${JSON.stringify(`${src}store.ts`)};
          `
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: { ssr: "virtual:keyboard-shortcuts", write: false },
});

const entry = entryChunk(bundle);
const testDir = await mkdtemp(join(tmpdir(), "bot-shortcuts-test-"));
const testEntry = join(testDir, "bundle.mjs");
await writeFile(testEntry, entry.code);

const {
  createElement: h,
  act,
  createRoot,
  KEYBOARD_SHORTCUTS_STORAGE_KEY,
  DEFAULT_KEYBOARD_SHORTCUTS_MODE,
  parseKeyboardShortcutsMode,
  isStandaloneAppWindow,
  readKeyboardShortcutsMode,
  setKeyboardShortcutsMode,
  globalShortcutsActive,
  handleGlobalShortcutKeydown,
  SettingsDialog,
  KeyboardShortcutsDialog,
  Sidebar,
  HtmlRenderDialog,
  HtmlRenderFrame,
  HTML_RENDER_SHORTCUT_MESSAGE_TYPE,
  HTML_RENDER_THEME_MESSAGE_TYPE,
  useApp,
} = await import(pathToFileURL(testEntry).href);

const makeBot = (slug: string, name: string, pinned = false) => ({
  slug,
  name,
  label: name,
  shape: "blob",
  color: "blue",
  section: null,
  pinned,
  hidden: false,
  primary: slug === "alpha",
  notifications: true,
  projectId: `proj-${slug}`,
  mainThreadId: `thread-${slug}`,
  createdAt: "2026-01-01T00:00:00Z",
  workspaceRoot: `/bots/${slug}`,
});

let root: ReturnType<typeof createRoot>;
let host: HTMLElement;

beforeEach(() => {
  standaloneQueryMatches = {};
  mediaListeners.clear();
  localStorage.clear();
  delete (window as unknown as { chrome?: unknown }).chrome;
  delete (window as unknown as { __threebotDesktop?: unknown }).__threebotDesktop;
  Object.defineProperty(navigator, "standalone", { configurable: true, value: undefined });

  globalThis.fetch = async (url) => {
    if (String(url) === "/api/telemetry") {
      return Response.json({ enabled: false, source: "default", doNotTrack: false, envDisabled: false });
    }
    return Response.json({});
  };

  useApp.setState({
    dialog: null,
    page: null,
    selected: "alpha",
    selectedThreadId: null,
    detailsOpen: false,
    sidebarCompact: false,
    focusMode: false,
    settingsPane: "general",
    settings: {
      userName: "Person",
      theme: "dark",
      palette: "amoled",
      accent: "bot",
      timezone: "",
      autoReview: true,
      chatPermissions: true,
      rules: { alwaysAsk: [], allowWithoutAsking: [] },
      sections: [],
      defaultModel: null,
      beta: { projects: false },
    },
    bots: {
      alpha: makeBot("alpha", "Alpha", true),
      beta: makeBot("beta", "Beta", false),
    },
    historicalBots: {},
    threads: {},
    previews: {},
    rooms: {},
    providers: [],
    connection: "open",
  });

  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

after(async () => {
  for (const channel of channels) {
    channel.port1.close();
    channel.port2.close();
  }
  await window.happyDOM.close();
  await rm(testDir, { recursive: true, force: true });
});

function dispatchShortcut(key: string, init: KeyboardEventInit = { metaKey: true }) {
  const event = new window.KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  const handled = handleGlobalShortcutKeydown(event);
  return { event, handled };
}

test("isStandaloneAppWindow detects PWA display modes, iOS standalone, and Windows WebView2 launcher", () => {
  assert.equal(isStandaloneAppWindow(), false, "regular browser tab is not standalone");

  setDisplayMode("(display-mode: standalone)", true);
  assert.equal(isStandaloneAppWindow(), true, "display-mode: standalone detected");

  setDisplayMode("(display-mode: standalone)", false);
  setDisplayMode("(display-mode: window-controls-overlay)", true);
  assert.equal(isStandaloneAppWindow(), true, "display-mode: window-controls-overlay detected");

  setDisplayMode("(display-mode: window-controls-overlay)", false);
  Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
  assert.equal(isStandaloneAppWindow(), true, "iOS Safari navigator.standalone detected");

  Object.defineProperty(navigator, "standalone", { configurable: true, value: false });
  (window as unknown as { chrome?: { webview?: unknown } }).chrome = { webview: {} };
  assert.equal(isStandaloneAppWindow(), true, "Windows WebView2 window.chrome.webview detected");

  delete (window as unknown as { chrome?: unknown }).chrome;
  (window as unknown as { __threebotDesktop?: boolean }).__threebotDesktop = true;
  assert.equal(isStandaloneAppWindow(), true, "explicit desktop flag detected");
});

test("the Mac app's desktop flag turns on shortcuts in auto mode and Cmd+, opens Settings", () => {
  assert.equal(globalShortcutsActive("auto"), false, "regular tab before the flag");
  // The same property shape macos/Sources/ThreebotMacCore/DesktopShell.swift defines at document start.
  Object.defineProperty(window, "__threebotDesktop", { value: true, configurable: true });
  assert.equal(isStandaloneAppWindow(), true);
  assert.equal(globalShortcutsActive("auto"), true);
  assert.equal(Reflect.set(window, "__threebotDesktop", false), false, "the flag is read-only");
  assert.equal(isStandaloneAppWindow(), true, "page code cannot clear the flag by assignment");
  const { event, handled } = dispatchShortcut(",");
  assert.equal(handled, true);
  assert.equal(event.defaultPrevented, true, "the page answers Cmd+, so the native menu does not also fire");
  assert.equal(useApp.getState().dialog, "settings");
});

test("preference persistence defaults to auto and resolves policy across auto, always, and off", () => {
  assert.equal(DEFAULT_KEYBOARD_SHORTCUTS_MODE, "auto");
  assert.equal(readKeyboardShortcutsMode(), "auto");
  assert.equal(parseKeyboardShortcutsMode("invalid"), "auto");
  assert.equal(globalShortcutsActive("auto", false), false);
  assert.equal(globalShortcutsActive("auto", true), true);
  assert.equal(globalShortcutsActive("always", false), true);
  assert.equal(globalShortcutsActive("always", true), true);
  assert.equal(globalShortcutsActive("off", false), false);
  assert.equal(globalShortcutsActive("off", true), false);

  setKeyboardShortcutsMode("always");
  assert.equal(localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY), "always");
  assert.equal(readKeyboardShortcutsMode(), "always");

  setKeyboardShortcutsMode("off");
  assert.equal(localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY), "off");
  assert.equal(readKeyboardShortcutsMode(), "off");

  setKeyboardShortcutsMode("auto");
  assert.equal(localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY), null);
  assert.equal(readKeyboardShortcutsMode(), "auto");
});

test("auto mode ignores Cmd/Ctrl+1..9, N, comma, B, I, K in regular browser tabs with zero preventDefault calls", () => {
  setKeyboardShortcutsMode("auto");
  for (const mod of [{ metaKey: true }, { ctrlKey: true }]) {
    for (const [key, extra] of [
      ["1", {}],
      ["2", {}],
      ["9", {}],
      ["n", {}],
      [",", {}],
      ["b", {}],
      ["b", { altKey: true }],
      ["i", {}],
      ["k", {}],
      ["/", {}],
    ] as const) {
      const { event, handled } = dispatchShortcut(key, { ...mod, ...extra });
      assert.equal(handled, false, `${JSON.stringify(mod)}+${key} not handled in regular tab`);
      assert.equal(event.defaultPrevented, false, `${JSON.stringify(mod)}+${key} never calls preventDefault in regular tab`);
    }
  }
  const state = useApp.getState();
  assert.equal(state.dialog, null);
  assert.equal(state.page, null);
  assert.equal(state.selected, "alpha");
  assert.equal(state.sidebarCompact, false);
  assert.equal(state.detailsOpen, false);
});

test("auto mode activates all global shortcuts in standalone app windows", () => {
  setKeyboardShortcutsMode("auto");
  setDisplayMode("(display-mode: standalone)", true);

  assert.equal(dispatchShortcut("k").event.defaultPrevented, true);
  assert.equal(useApp.getState().dialog, "search");

  assert.equal(dispatchShortcut(",").event.defaultPrevented, true);
  assert.equal(useApp.getState().dialog, "settings");

  assert.equal(dispatchShortcut("n").event.defaultPrevented, true);
  assert.equal(useApp.getState().dialog, "new-bot");

  assert.equal(dispatchShortcut("i").event.defaultPrevented, true);
  assert.equal(useApp.getState().page, "work");

  assert.equal(dispatchShortcut("b").event.defaultPrevented, true);
  assert.equal(useApp.getState().sidebarCompact, true);

  assert.equal(dispatchShortcut("b", { metaKey: true, altKey: true }).event.defaultPrevented, true);
  assert.equal(useApp.getState().detailsOpen, true);

  assert.equal(dispatchShortcut("2").event.defaultPrevented, true);
  assert.equal(useApp.getState().selected, "beta");

  assert.equal(dispatchShortcut("1", { ctrlKey: true }).event.defaultPrevented, true);
  assert.equal(useApp.getState().selected, "alpha");
});

test("always mode activates shortcuts in regular browser tabs and off mode disables them even in standalone", () => {
  setKeyboardShortcutsMode("always");
  assert.equal(isStandaloneAppWindow(), false);
  assert.equal(dispatchShortcut("k").event.defaultPrevented, true);
  assert.equal(useApp.getState().dialog, "search");
  assert.equal(dispatchShortcut("2").event.defaultPrevented, true);
  assert.equal(useApp.getState().selected, "beta");

  setDisplayMode("(display-mode: standalone)", true);
  setKeyboardShortcutsMode("off");
  useApp.setState({ dialog: null, page: null, selected: "alpha", sidebarCompact: false, detailsOpen: false });
  for (const key of ["k", "/", ",", "n", "i", "b", "2"]) {
    const { event, handled } = dispatchShortcut(key);
    assert.equal(handled, false);
    assert.equal(event.defaultPrevented, false);
  }
  assert.equal(useApp.getState().dialog, null);
  assert.equal(useApp.getState().selected, "alpha");
});

test("Settings General renders Keyboard shortcuts control and updates Sidebar hints live without reload", async () => {
  await act(async () => {
    root.render(h("div", null, h(Sidebar, { wide: false }), h(SettingsDialog)));
  });

  const select = document.querySelector<HTMLSelectElement>('select[aria-label="Keyboard shortcuts"]');
  assert.ok(select, "Keyboard shortcuts select renders in Settings -> General");
  assert.equal(select.value, "auto");
  assert.deepEqual(
    [...select.options].map((opt) => [opt.value, opt.textContent]),
    [
      ["auto", "App window only"],
      ["always", "Always"],
      ["off", "Off"],
    ],
  );

  // Regular browser tab + auto: search tooltip omits shortcut badge, sidebar omits aria-keyshortcuts.
  const searchBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Search"]');
  const collapseBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Collapse sidebar"]');
  assert.equal(searchBtn?.getAttribute("title"), "Search");
  assert.equal(collapseBtn?.getAttribute("aria-keyshortcuts"), null);

  // Switch to Always live: persists and immediately activates shortcut hints & keydown handler.
  await act(async () => {
    select.value = "always";
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  assert.equal(readKeyboardShortcutsMode(), "always");
  assert.equal(searchBtn?.getAttribute("title"), "Search (⌘K)");
  assert.equal(collapseBtn?.getAttribute("aria-keyshortcuts"), "Meta+B");
  let activeEvent!: KeyboardEvent;
  await act(async () => {
    activeEvent = dispatchShortcut("k").event;
  });
  assert.equal(activeEvent.defaultPrevented, true);

  // Switch to Off live: hides hints and disables handler immediately.
  await act(async () => {
    select.value = "off";
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  assert.equal(readKeyboardShortcutsMode(), "off");
  assert.equal(searchBtn?.getAttribute("title"), "Search");
  assert.equal(collapseBtn?.getAttribute("aria-keyshortcuts"), null);
  let offEvent!: KeyboardEvent;
  await act(async () => {
    offEvent = dispatchShortcut("k").event;
  });
  assert.equal(offEvent.defaultPrevented, false);
});

test("HtmlRenderDialog and HtmlRenderFrame respect shortcut policy for Cmd/Ctrl+K while keeping Escape active", async () => {
  let dialogPalette = 0;
  let dialogClosed = 0;
  let framePalette = 0;

  await act(async () => {
    root.render(
      h(
        "div",
        null,
        h(HtmlRenderFrame, {
          html: "<p>Chart</p>",
          title: "Chart",
          cacheKey: "k-frame",
          onCommandPalette: () => {
            framePalette++;
          },
        }),
        h(HtmlRenderDialog, {
          open: true,
          onClose: () => {
            dialogClosed++;
          },
          html: "<p>Dialog</p>",
          title: "Dialog",
          onCommandPalette: () => {
            dialogPalette++;
          },
        }),
      ),
    );
  });

  const frameIframe = document.querySelector<HTMLIFrameElement>("[data-html-render-frame] iframe")!;
  const dialogIframe = document.querySelector<HTMLIFrameElement>("dialog[data-html-render-dialog] iframe")!;
  assert.ok(frameIframe.srcdoc.includes("let fwdK=false;"), "frame bridge disables Cmd+K preventDefault in regular tab");
  assert.ok(dialogIframe.srcdoc.includes("let fwdK=false;"), "dialog bridge disables Cmd+K preventDefault in regular tab");

  const framePosted: unknown[] = [];
  const dialogPosted: unknown[] = [];
  const frameWin = { postMessage: (msg: unknown) => framePosted.push(msg) } as unknown as MessageEventSource;
  const dialogWin = { postMessage: (msg: unknown) => dialogPosted.push(msg) } as unknown as MessageEventSource;
  Object.defineProperty(frameIframe, "contentWindow", { configurable: true, value: frameWin });
  Object.defineProperty(dialogIframe, "contentWindow", { configurable: true, value: dialogWin });

  // Regular tab + auto: Cmd+K at dialog window level is NOT prevented, and forwarded Cmd+K is ignored.
  const kEvent = new window.KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true });
  await act(async () => {
    window.dispatchEvent(kEvent);
    window.dispatchEvent(new window.MessageEvent("message", { source: frameWin, data: { type: HTML_RENDER_SHORTCUT_MESSAGE_TYPE, key: "k", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false } }));
    window.dispatchEvent(new window.MessageEvent("message", { source: dialogWin, data: { type: HTML_RENDER_SHORTCUT_MESSAGE_TYPE, key: "k", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false } }));
  });
  assert.equal(kEvent.defaultPrevented, false);
  assert.equal(framePalette, 0);
  assert.equal(dialogPalette, 0);

  // Switch to Always live: pushes forwardCommandPaletteShortcut: true without reloading srcDoc.
  const initialFrameSrcDoc = frameIframe.srcdoc;
  const initialDialogSrcDoc = dialogIframe.srcdoc;
  await act(async () => {
    setKeyboardShortcutsMode("always");
  });
  assert.equal(frameIframe.srcdoc, initialFrameSrcDoc, "frame srcDoc does not reload on shortcut mode toggle");
  assert.equal(dialogIframe.srcdoc, initialDialogSrcDoc, "dialog srcDoc does not reload on shortcut mode toggle");
  assert.ok(
    framePosted.some((m) => typeof m === "object" && m !== null && (m as { type?: string; forwardCommandPaletteShortcut?: boolean }).type === HTML_RENDER_THEME_MESSAGE_TYPE && (m as { forwardCommandPaletteShortcut?: boolean }).forwardCommandPaletteShortcut === true),
    "frame pushes updated shortcut forwarding flag to iframe",
  );
  assert.ok(
    dialogPosted.some((m) => typeof m === "object" && m !== null && (m as { type?: string; forwardCommandPaletteShortcut?: boolean }).type === HTML_RENDER_THEME_MESSAGE_TYPE && (m as { forwardCommandPaletteShortcut?: boolean }).forwardCommandPaletteShortcut === true),
    "dialog pushes updated shortcut forwarding flag to iframe",
  );

  const kEventActive = new window.KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true });
  await act(async () => {
    window.dispatchEvent(kEventActive);
    window.dispatchEvent(new window.MessageEvent("message", { source: frameWin, data: { type: HTML_RENDER_SHORTCUT_MESSAGE_TYPE, key: "k", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false } }));
  });
  assert.equal(kEventActive.defaultPrevented, true);
  assert.equal(dialogPalette, 1);
  assert.equal(framePalette, 1);

  // Escape always closes the dialog even when shortcuts are Off.
  await act(async () => {
    setKeyboardShortcutsMode("off");
  });
  const escEvent = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  await act(async () => {
    window.dispatchEvent(escEvent);
  });
  assert.equal(escEvent.defaultPrevented, true);
  assert.equal(dialogClosed, 1);
});

test("Cmd/Ctrl+/ opens shortcut help only for an unmodified, active combination", () => {
  setKeyboardShortcutsMode("always");
  for (const mod of [{ metaKey: true }, { ctrlKey: true }]) {
    for (const extra of [{ shiftKey: true }, { altKey: true }, { isComposing: true }]) {
      assert.equal(dispatchShortcut("/", { ...mod, ...extra }).event.defaultPrevented, false);
    }
    const { handled, event } = dispatchShortcut("/", mod);
    assert.equal(handled, true);
    assert.equal(event.defaultPrevented, true);
    assert.equal(useApp.getState().dialog, "shortcuts");
    useApp.setState({ dialog: null });
  }
  assert.equal(dispatchShortcut("/", {}).handled, false);
});

test("shortcut help updates its inactive hint and links directly to General", async () => {
  setKeyboardShortcutsMode("off");
  await act(async () => root.render(h(KeyboardShortcutsDialog)));
  const dialog = document.querySelector('[role="dialog"]')!;
  assert.match(dialog.textContent!, /Keyboard shortcuts/);
  assert.match(dialog.textContent!, /Global shortcuts are inactive/);
  const keys = Array.from(dialog.querySelectorAll("kbd"), el => el.textContent);
  assert.ok(keys.includes("Ctrl+/") || keys.includes("⌘/"));
  for (const key of ["↑", "↓", "j", "k", ">", "Enter", "Esc"]) assert.ok(keys.includes(key));
  await act(async () => setKeyboardShortcutsMode("always"));
  assert.doesNotMatch(dialog.textContent!, /Global shortcuts are inactive/);
  await act(async () => setKeyboardShortcutsMode("off"));
  await act(async () => dialog.querySelector<HTMLButtonElement>("p button")!.click());
  assert.equal(useApp.getState().dialog, "settings");
  assert.equal(useApp.getState().settingsPane, "general");
});

test("Focus persists, respects dialogs and restores the original panels", () => {
  setKeyboardShortcutsMode("always");
  useApp.setState({ detailsOpen: true, sidebarCompact: true });
  const toggle = () => dispatchShortcut("F", { ctrlKey: true, shiftKey: true });
  assert.ok(toggle().event.defaultPrevented);
  assert.equal(localStorage.getItem("bot.focus"), "1");
  assert.equal(useApp.getState().detailsOpen, false);
  useApp.setState({ dialog: "search" });
  assert.equal(dispatchShortcut("Escape", {}).handled, false);
  useApp.setState({ dialog: null });
  setKeyboardShortcutsMode("off");
  assert.ok(dispatchShortcut("Escape", {}).handled);
  assert.equal(useApp.getState().detailsOpen, true);
  assert.equal(useApp.getState().sidebarCompact, true);
  assert.equal(localStorage.getItem("bot.focus"), "0");
  assert.equal(toggle().handled, false);
});

test("Focus shortcut leaves fields, IME composition and local dialogs alone", () => {
  setKeyboardShortcutsMode("always");
  const press = (target: EventTarget, init: KeyboardEventInit = {}) => {
    const event = new window.KeyboardEvent("keydown", { key: "F", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true, composed: true, ...init });
    target.dispatchEvent(event);
    return event;
  };
  const listen = (event: Event) => { handleGlobalShortcutKeydown(event as KeyboardEvent); };
  window.addEventListener("keydown", listen);
  const box = document.createElement("div");
  document.body.append(box);
  const untouched = (label: string, event: KeyboardEvent) => {
    assert.equal(event.defaultPrevented, false, `${label} keeps the key`);
    assert.equal(useApp.getState().focusMode, false, `${label} does not toggle Focus`);
  };
  try {
    for (const markup of ["<input>", '<input type="password">', '<input type="search">', "<textarea></textarea>", "<select></select>",
      '<div contenteditable="true"></div>', "<div contenteditable></div>", '<div contenteditable="plaintext-only"></div>', '<div contenteditable="true"><b>nested</b></div>']) {
      box.innerHTML = markup;
      untouched(markup, press(box.querySelector("b") ?? box.firstElementChild!));
    }
    box.innerHTML = "<span></span>";
    const shadow = box.firstElementChild!.attachShadow({ mode: "open" });
    shadow.append(document.createElement("input"));
    untouched("a field in a shadow root", press(shadow.firstElementChild!));
    box.innerHTML = "";
    untouched("composition", press(box, { isComposing: true }));
    untouched("keyCode 229", press(box, { keyCode: 229 }));
    // Dialogs a component opens on its own never reach the store's `dialog`.
    for (const markup of ['<div role="dialog"><button></button></div>', '<div role="alertdialog"><button></button></div>', "<dialog open><button></button></dialog>",
      "<div data-bot-modal><button></button></div>", '<div role="menu"><button></button></div>', "<div data-popover><button></button></div>"]) {
      box.innerHTML = markup;
      untouched(markup, press(box.querySelector("button")!));
      untouched(`${markup} elsewhere`, press(document.body));
    }
    box.innerHTML = "<button></button>";
    assert.equal(press(box.firstElementChild!).defaultPrevented, true, "outside a field it still works");
    assert.equal(useApp.getState().focusMode, true);
  } finally {
    window.removeEventListener("keydown", listen);
    box.remove();
  }
});

test("Focus shortcut stays in chat and leaves a closed drawer closed", () => {
  setKeyboardShortcutsMode("always");
  const toggle = () => dispatchShortcut("f", { metaKey: true, shiftKey: true });
  useApp.setState({ page: "work" });
  assert.equal(toggle().handled, false);
  useApp.setState({ page: null });
  assert.ok(toggle().handled);
  assert.equal(useApp.getState().focusMode, true);
  assert.ok(toggle().handled);
  assert.equal(useApp.getState().focusMode, false);
  assert.equal(useApp.getState().detailsOpen, false);
  toggle();
  dispatchShortcut("b", { metaKey: true, altKey: true });
  assert.equal(useApp.getState().focusMode, false);
  assert.equal(useApp.getState().detailsOpen, true);
});

test("Escape stays with an open menu, and Cmd+B in Focus restores the sidebar unchanged", () => {
  setKeyboardShortcutsMode("always");
  useApp.setState({ sidebarCompact: false });
  dispatchShortcut("f", { metaKey: true, shiftKey: true });
  assert.equal(useApp.getState().focusMode, true);
  const menu = document.createElement("div");
  menu.setAttribute("role", "menu");
  document.body.append(menu);
  try {
    assert.equal(dispatchShortcut("Escape", {}).handled, false);
    assert.equal(useApp.getState().focusMode, true);
  } finally {
    menu.remove();
  }
  assert.equal(dispatchShortcut("Escape", { repeat: true }).handled, false);
  dispatchShortcut("b", { metaKey: true });
  assert.equal(useApp.getState().focusMode, false);
  assert.equal(useApp.getState().sidebarCompact, false);
});
