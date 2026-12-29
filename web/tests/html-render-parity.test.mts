import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { JSDOM } from "jsdom";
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
    url: "https://html-render-parity.test/",
    width: 1280,
    height: 840,
    settings: { navigation: { disableChildFrameNavigation: true } },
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
  "DOMParser",
  "XMLSerializer",
  "localStorage",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "Blob",
  "File",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const src = fileURLToPath(new URL("../src/", import.meta.url));
const shared = fileURLToPath(new URL("../../shared/", import.meta.url));

const bundle = await buildOnce({
  root: webRoot,
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "html-render-parity-test-entry",
      resolveId: (id) => (id.endsWith("virtual:html-render-parity") ? "\0html-render-parity" : undefined),
      load: (id) =>
        id === "\0html-render-parity"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export * from ${JSON.stringify(`${shared}theme-preferences.mts`)};
            export * from ${JSON.stringify(`${src}lib/vscodeThemeImport.ts`)};
            export * from ${JSON.stringify(`${src}lib/themeEngine.ts`)};
            export * from ${JSON.stringify(`${src}lib/htmlRenderProtocol.ts`)};
            export * from ${JSON.stringify(`${src}lib/htmlRenderLinkGuard.ts`)};
            export * from ${JSON.stringify(`${src}lib/workspacePage.ts`)};
            export * from ${JSON.stringify(`${src}lib/useHtmlRenderTheme.ts`)};
            export { setKeyboardShortcutsMode } from ${JSON.stringify(`${src}lib/shortcuts.ts`)};
            export { HtmlRenderFrame } from ${JSON.stringify(`${src}components/HtmlRenderFrame.tsx`)};
            export { HtmlRenderDialog } from ${JSON.stringify(`${src}components/HtmlRenderDialog.tsx`)};
          `
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: { ssr: "virtual:html-render-parity", write: false },
});

const entry = entryChunk(bundle);
const testDir = await mkdtemp(join(tmpdir(), "bot-html-render-parity-"));
const testEntry = join(testDir, "bundle.mjs");
await writeFile(testEntry, entry.code);

const mod = await import(pathToFileURL(testEntry).href);
const {
  createElement: h,
  act,
  createRoot,
  DEFAULT_THEME_PREFERENCES,
  parseVsCodeTheme,
  applyThemePreferences,
  HTML_RENDER_CSP,
  HTML_RENDER_DIALOG_MAX_WIDTH,
  HTML_RENDER_HEIGHT_CACHE_MAX,
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_SANDBOX,
  HTML_RENDER_THEME_MESSAGE_TYPE,
  HTML_RENDER_RESIZE_MESSAGE_TYPE,
  HTML_RENDER_SHORTCUT_MESSAGE_TYPE,
  HTML_RENDER_OPEN_LINK_MESSAGE_TYPE,
  HTML_RENDER_JSONRPC_OPEN_LINK_METHOD,
  HTML_RENDER_ANCHOR_MESSAGE_TYPE,
  HTML_RENDER_READY_MESSAGE_TYPE,
  parseSafeExternalHttpUrl,
  parseHtmlRenderMessage,
  openHtmlRenderLink,
  openConfirmedHtmlRenderLink,
  scrollHtmlRenderFrameTo,
  HTML_RENDER_SCROLL_MESSAGE_TYPE,
  HTML_RENDER_LINK_QUIET_MS,
  HTML_RENDER_LINK_EDGE_PX,
  HTML_RENDER_LINK_MAX_CANCELLED,
  htmlRenderLinkGuardCancelledCount,
  htmlRenderLinkNeedsConfirmation,
  installHtmlRenderLinkGuard,
  buildHtmlLinkBridgeScript,
  BOT_PAGE_SANDBOX,
  BOT_PAGE_CSP,
  LruHeightCache,
  measuredContentHeights,
  heightCacheKey,
  resolveBreakpointHeight,
  resolveInitialRenderHeight,
  computeZoomedLayoutWidth,
  parseCssColor,
  contrastRatioCss,
  graphicColorOn,
  buildAccessibleChartPalette,
  buildHtmlRenderSrcDoc,
  buildStandaloneDownloadHtml,
  renderHtmlToPngBlob,
  themedWorkspacePage,
  PAGE_THEME_BRIDGE,
  postWorkspacePageTheme,
  readActiveHtmlRenderTheme,
  buildHtmlPreviewThemePayload,
  setKeyboardShortcutsMode,
  HtmlRenderFrame,
  HtmlRenderDialog,
} = mod;

// The link guard watches from the moment its module loads, before any frame (and its effects) mounts:
// the click that showed the first card must count. Probe that before any test renders a frame.
const guardSawClickBeforeAnyFrame = (() => {
  const probe = document.createElement("iframe");
  document.body.append(probe);
  const down = new window.PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse", pointerId: 1, clientX: 900, clientY: 700 });
  Object.defineProperty(down, "isTrusted", { value: true });
  document.body.dispatchEvent(down);
  const needs = htmlRenderLinkNeedsConfirmation(probe);
  probe.remove();
  return needs;
})();

const flush = () => new Promise((resolve) => setImmediate(resolve));
const settle = async (fn: () => unknown) => {
  await act(async () => {
    await fn();
    await flush();
  });
};

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  measuredContentHeights.clear();
  document.documentElement.className = "dark";
  document.documentElement.dataset.palette = "amoled";
  document.documentElement.dataset.themeId = "amoled";
  document.documentElement.removeAttribute("style");
  document.head.replaceChildren();
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await settle(() => root.unmount());
  document.body.replaceChildren();
  document.body.style.overflow = "";
});

after(async () => {
  for (const channel of channels) {
    channel.port1.close();
    channel.port2.close();
  }
  await window.happyDOM.close();
  await rm(testDir, { recursive: true });
});

test("width-breakpoint height interpolation clamps bounds, interpolates linearly, and respects 20,000px cap", () => {
  const heights = [
    [1144, 420],
    [320, 920],
    [720, 620],
  ] as const;

  assert.equal(resolveBreakpointHeight(heights, 240), 920);
  assert.equal(resolveBreakpointHeight(heights, 320), 920);
  assert.equal(resolveBreakpointHeight(heights, 520), 770);
  assert.equal(resolveBreakpointHeight(heights, 720), 620);
  assert.equal(resolveBreakpointHeight(heights, 932), 520);
  assert.equal(resolveBreakpointHeight(heights, 1144), 420);
  assert.equal(resolveBreakpointHeight(heights, 1800), 420);

  // Fallback and upper bound cap at HTML_RENDER_MAX_FIT_HEIGHT (20,000px)
  assert.equal(HTML_RENDER_MAX_FIT_HEIGHT, 20_000);
  assert.equal(resolveBreakpointHeight([], 600, 512), 512);
  assert.equal(resolveBreakpointHeight([[320, 35_000]], 320), 20_000);
  assert.equal(resolveBreakpointHeight([[320, 16_500]], 320), 16_500);
});

test("LRU measuredContentHeights cache enforces 200-entry capacity, LRU eviction order, and 20,000px cap", () => {
  assert.equal(measuredContentHeights.capacity, HTML_RENDER_HEIGHT_CACHE_MAX);
  assert.equal(measuredContentHeights.capacity, 200);

  const lru = new LruHeightCache(3);
  lru.set("a", 400);
  lru.set("b", 500);
  lru.set("c", 600);
  // Touch "a" so "b" becomes least recently used
  assert.equal(lru.get("a"), 400);
  lru.set("d", 700);
  assert.equal(lru.has("b"), false);
  assert.equal(lru.has("a"), true);
  assert.equal(lru.has("c"), true);
  assert.equal(lru.has("d"), true);

  // Cap at 20,000px and ignore invalid values
  assert.equal(lru.set("huge", 45_000), 20_000);
  assert.equal(lru.get("huge"), 20_000);
  assert.equal(lru.set("bad", Number.NaN), undefined);
  assert.equal(lru.set("neg", -20), undefined);

  // Shared 200-entry cache evicts oldest entries past 200
  for (let i = 0; i < 205; i++) {
    measuredContentHeights.set(`item-${i}@640`, 300 + i);
  }
  assert.equal(measuredContentHeights.size, 200);
  assert.equal(measuredContentHeights.has("item-0@640"), false);
  assert.equal(measuredContentHeights.has("item-4@640"), false);
  assert.equal(measuredContentHeights.get("item-204@640"), 504);

  // Width bucketing stabilizes minor jitter
  assert.equal(heightCacheKey("viz-1", 641), heightCacheKey("viz-1", 639));
  assert.notEqual(heightCacheKey("viz-1", 640), heightCacheKey("viz-1", 720));

  // Initial height prefers LRU cache hit over breakpoint estimate
  const customCache = new LruHeightCache(10);
  customCache.set(heightCacheKey("viz-2", 640), 1_850);
  assert.equal(
    resolveInitialRenderHeight({
      cacheKey: "viz-2",
      containerWidth: 640,
      heights: [[640, 480]],
      cache: customCache,
    }),
    1_850,
  );
});

test("WCAG 3:1 graphicColorOn contrast solver handles hex, rgb, hsl, oklch, and all built-in + custom themes", () => {
  // Color parsing across formats
  assert.deepEqual(parseCssColor("#3b82f6"), [59, 130, 246, 1]);
  assert.deepEqual(parseCssColor("rgb(59 130 246 / 50%)"), [59, 130, 246, 0.5]);
  assert.ok(parseCssColor("oklch(0.759 0.106 242)") !== null);
  assert.ok(parseCssColor("hsl(210 80% 50%)") !== null);
  assert.ok(parseCssColor("color(srgb 0.2 0.5 0.9)") !== null);

  // Preserves already high-contrast colors
  const preserved = graphicColorOn("#60a5fa", "#000000", 3);
  assert.equal(preserved, "#60a5fa");

  // Solves low-contrast dark-on-dark to >= 3.0:1
  const fixedDark = graphicColorOn("#1f1e2e", "#000000", 3);
  assert.ok((contrastRatioCss(fixedDark, "#000000") ?? 0) >= 3.0);

  // Solves low-contrast light-on-light to >= 3.0:1
  const fixedLight = graphicColorOn("#e5e7eb", "#ffffff", 3);
  assert.ok((contrastRatioCss(fixedLight, "#ffffff") ?? 0) >= 3.0);

  // Solves OKLCH low-contrast foreground on OKLCH background
  const fixedOklch = graphicColorOn("oklch(0.92 0.03 326)", "oklch(0.982 0.010 326)", 3);
  assert.ok((contrastRatioCss(fixedOklch, "oklch(0.982 0.010 326)") ?? 0) >= 3.0);

  // Every built-in palette (dark + light faces) guarantees WCAG >= 3:1 on accent and all 6 chart tokens
  const cases: Array<[dark: boolean, palette: string]> = [
    [true, "amoled"],
    [true, "graphite"],
    [true, "grokbot"],
    [false, "grokbot"],
    [true, "midnight"],
    [false, "midnight"],
    [true, "t3"],
    [false, "t3"],
    [true, "t3-chat"],
    [false, "t3-chat"],
    [true, "grove"],
    [false, "grove"],
    [true, "ocean"],
    [false, "ocean"],
    [true, "ember"],
    [false, "ember"],
    [true, "iris"],
    [false, "iris"],
    [true, "warm-parchment"],
    [false, "warm-parchment"],
    [true, "studio-slate"],
    [false, "studio-slate"],
    [true, "midnight-glass"],
    [false, "midnight-glass"],
  ];

  for (const [dark, palette] of cases) {
    document.documentElement.classList.toggle("dark", dark);
    document.documentElement.dataset.palette = palette;
    document.documentElement.dataset.themeId = palette;
    const tokens = readActiveHtmlRenderTheme(document);
    const accentRatio = contrastRatioCss(tokens.accent, tokens.background) ?? 0;
    assert.ok(accentRatio >= 3.0, `${palette} (${dark ? "dark" : "light"}) accent contrast ${accentRatio} >= 3`);
    assert.equal(tokens.charts.length, 6);
    assert.equal(new Set(tokens.charts).size, 6, `${palette} charts are 6 distinct colors`);
    for (const c of tokens.charts) {
      const ratio = contrastRatioCss(c, tokens.background) ?? 0;
      assert.ok(ratio >= 3.0, `${palette} chart color ${c} contrast ${ratio} >= 3`);
    }
  }

  // Custom imported VS Code theme + custom fonts flow into active theme & htmlPreviewTheme payload
  const parsed = parseVsCodeTheme(
    {
      name: "Oceanic Test",
      type: "dark",
      colors: {
        "editor.background": "#101828",
        "editor.foreground": "#f8fafc",
        "sideBar.background": "#0b1220",
        "focusBorder": "#38bdf8",
        "button.background": "#38bdf8",
      },
    },
    { id: "vscode:oceanic-test", source: "vscode" },
  );
  applyThemePreferences(
    {
      ...DEFAULT_THEME_PREFERENCES,
      themeSource: "vscode",
      activeThemeId: parsed.theme.id,
      importedThemes: [parsed.theme],
      typography: {
        ...DEFAULT_THEME_PREFERENCES.typography,
        sansFamily: '"Inter", sans-serif',
        codeFamily: '"JetBrains Mono", monospace',
      },
    },
    { doc: document },
  );

  const customTokens = readActiveHtmlRenderTheme(document);
  assert.equal(customTokens.palette, "custom");
  assert.equal(customTokens.background, "#101828");
  assert.equal(customTokens.fontSans, '"Inter", sans-serif');
  assert.equal(customTokens.fontMono, '"JetBrains Mono", monospace');

  const previewPayload = buildHtmlPreviewThemePayload(customTokens);
  assert.equal(previewPayload.mode, "dark");
  assert.equal(previewPayload.background, "#101828");
  assert.equal(previewPayload.charts.length, 6);
  assert.equal(previewPayload.cssVariables["--chart-1"], customTokens.charts[0]);
  assert.equal(previewPayload.cssVariables["--font-sans"], '"Inter", sans-serif');

  const charts = buildAccessibleChartPalette("#38bdf8", "#101828", true);
  assert.equal(new Set(charts).size, 6);
});

test("HtmlRenderFrame renders interactively inline, enforces strict CSP/sandbox, caches height, and pushes live theme via postMessage without srcDoc reload", async () => {
  const sampleHtml = "<!doctype html><html><body><div id='app'>Interactive chart</div></body></html>";
  let paletteCalls = 0;
  let expandCalls = 0;
  const cache = new LruHeightCache(20);

  await settle(() =>
    root.render(
      h(HtmlRenderFrame, {
        html: sampleHtml,
        title: "Revenue Dashboard",
        cacheKey: "att-rev-1",
        heights: [
          [320, 740],
          [1144, 480],
        ],
        heightCache: cache,
        onExpand: () => {
          expandCalls++;
        },
        onCommandPalette: () => {
          paletteCalls++;
        },
      }),
    ),
  );

  const iframe = host.querySelector("iframe") as HTMLIFrameElement;
  assert.ok(iframe, "iframe mounted");
  assert.equal(iframe.getAttribute("sandbox"), HTML_RENDER_SANDBOX);
  assert.equal(iframe.getAttribute("sandbox"), "allow-scripts");
  assert.ok(!iframe.closest("[inert]"), "inline iframe is directly interactive (never inert)");
  assert.ok(iframe.srcdoc.includes(`content="${HTML_RENDER_CSP}"`), "strict CSP injected");
  assert.ok(iframe.srcdoc.includes('<style id="t3-theme">'), "theme style injected");

  const initialSrcDoc = iframe.srcdoc;
  const posted: unknown[] = [];
  const fakeWin = {
    postMessage: (msg: unknown) => {
      posted.push(msg);
    },
  } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin });

  // Switch Threebot theme live: must push `postMessage` WITHOUT changing `iframe.srcdoc`!
  await settle(() => {
    document.documentElement.classList.remove("dark");
    document.documentElement.dataset.palette = "ocean";
    document.documentElement.dataset.themeId = "ocean";
  });
  await window.happyDOM.waitUntilComplete();
  await settle(() => {});

  assert.equal(iframe.srcdoc, initialSrcDoc, "srcDoc MUST NOT reload on live theme update");
  const themeMsg = posted.find(
    (msg): msg is { type: string; colorScheme: string; css: string } =>
      typeof msg === "object" && msg !== null && (msg as { type?: string }).type === HTML_RENDER_THEME_MESSAGE_TYPE,
  );
  assert.ok(themeMsg, "live theme update pushed via postMessage");
  assert.equal(themeMsg.colorScheme, "light");
  assert.match(themeMsg.css, /color-scheme:light/);

  // Height update from foreign source is ignored; valid message updates height up to 20,000px & caches it
  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: window,
        data: { type: HTML_RENDER_RESIZE_MESSAGE_TYPE, height: 1500 },
      }),
    ),
  );
  assert.notEqual(iframe.style.height, "1500px");

  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: { type: HTML_RENDER_RESIZE_MESSAGE_TYPE, height: 3450 },
      }),
    ),
  );
  assert.equal(iframe.style.height, "3450px");

  // Cap at 20,000px
  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: { type: HTML_RENDER_RESIZE_MESSAGE_TYPE, height: 35_000 },
      }),
    ),
  );
  assert.equal(iframe.style.height, "20000px");

  // Forwarded Cmd+K shortcut respects shortcut policy: ignored in regular browser tabs by default, forwarded when enabled
  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: {
          type: HTML_RENDER_SHORTCUT_MESSAGE_TYPE,
          key: "k",
          metaKey: true,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        },
      }),
    ),
  );
  assert.equal(paletteCalls, 0);

  await settle(() => {
    setKeyboardShortcutsMode("always");
  });
  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: {
          type: HTML_RENDER_SHORTCUT_MESSAGE_TYPE,
          key: "k",
          metaKey: true,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        },
      }),
    ),
  );
  assert.equal(paletteCalls, 1);
  await settle(() => {
    setKeyboardShortcutsMode("auto");
  });

  // Expand button fires callback
  const expandBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Open visual, Revenue Dashboard"]');
  assert.ok(expandBtn);
  await settle(() => expandBtn.click());
  assert.equal(expandCalls, 1);

  // Remount with same cacheKey immediately restores cached 20,000px height (zero jump)
  await settle(() => root.unmount());
  root = createRoot(host);
  await settle(() =>
    root.render(
      h(HtmlRenderFrame, {
        html: sampleHtml,
        title: "Revenue Dashboard",
        cacheKey: "att-rev-1",
        heights: [[1144, 480]],
        heightCache: cache,
      }),
    ),
  );
  assert.equal((host.querySelector("iframe") as HTMLIFrameElement).style.height, "20000px");
});

test("HtmlRenderDialog supports zoom reflow math (width / zoom), 1144px + Wide toggle, strict CSP/sandbox, shortcut forwarding, and HTML/PNG export", async () => {
  // Verify pure zoom reflow math
  assert.equal(computeZoomedLayoutWidth(1144, 1), 1144);
  assert.equal(computeZoomedLayoutWidth(1144, 1.25), 915.2);
  assert.equal(computeZoomedLayoutWidth(1144, 0.5), 2288);
  assert.equal(computeZoomedLayoutWidth(1144, 2), 572);

  let closedCount = 0;
  let paletteCount = 0;
  let downloadedHtml: { html: string; filename: string } | null = null;
  let savedPngArgs: { width: number; height: number; title: string } | null = null;

  const sampleHtml = "<!doctype html><html><body><h1>Quarterly Report</h1><p>Interactive table</p></body></html>";

  await settle(() =>
    root.render(
      h(HtmlRenderDialog, {
        open: true,
        onClose: () => {
          closedCount++;
        },
        html: sampleHtml,
        title: "Quarterly Report",
        onCommandPalette: () => {
          paletteCount++;
        },
        onDownloadHtml: (args) => {
          downloadedHtml = { html: args.html, filename: args.filename };
        },
        onSavePng: async (args) => {
          savedPngArgs = { width: args.width, height: args.height, title: args.title };
        },
      }),
    ),
  );

  const dialog = document.querySelector<HTMLDialogElement>("dialog[data-html-render-dialog]");
  assert.ok(dialog, "dialog rendered");
  assert.equal(dialog.dataset.wide, "false");

  const column = dialog.querySelector<HTMLElement>(".html-render-dialog-column");
  assert.ok(column);
  assert.equal(column.style.maxWidth, `${HTML_RENDER_DIALOG_MAX_WIDTH}px`);

  // Security invariants: strict sandbox="allow-scripts", NO allow-popups, NO target="_blank" raw asset links
  const iframe = dialog.querySelector<HTMLIFrameElement>("iframe");
  assert.ok(iframe);
  assert.equal(iframe.getAttribute("sandbox"), "allow-scripts");
  assert.equal(iframe.getAttribute("sandbox")?.includes("allow-popups"), false);
  assert.equal(iframe.getAttribute("sandbox")?.includes("allow-same-origin"), false);
  assert.ok(iframe.srcdoc.includes(`content="${HTML_RENDER_CSP}"`));
  assert.equal(dialog.querySelector('a[target="_blank"]'), null, "no unguarded target=_blank asset link");

  // Zoom controls: 100% -> 125% reflows iframe layout width at `columnWidth / 1.25`
  const zoomIn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]');
  const zoomOut = dialog.querySelector<HTMLButtonElement>('button[aria-label="Zoom out"]');
  const zoomReset = dialog.querySelector<HTMLButtonElement>('button[aria-label="Reset zoom"]');
  assert.ok(zoomIn && zoomOut && zoomReset);
  assert.equal(dialog.querySelector("[data-zoom-label]")?.textContent, "100%");

  const shell = dialog.querySelector<HTMLElement>(".html-render-dialog-zoom-shell");
  assert.ok(shell);
  const baseWidth = Number(shell.dataset.layoutWidth);
  assert.ok(baseWidth > 0 && baseWidth <= HTML_RENDER_DIALOG_MAX_WIDTH);

  await settle(() => zoomIn.click());
  assert.equal(dialog.querySelector("[data-zoom-label]")?.textContent, "125%");
  assert.equal(Number(shell.dataset.layoutWidth), computeZoomedLayoutWidth(baseWidth, 1.25));
  assert.equal(iframe.style.transform, "scale(1.25)");

  // Zoom all the way up to 200% and verify clamp + disabled button
  for (let i = 0; i < 6; i++) {
    await settle(() => zoomIn.click());
  }
  assert.equal(dialog.querySelector("[data-zoom-label]")?.textContent, "200%");
  assert.equal(zoomIn.disabled, true);
  assert.equal(Number(shell.dataset.layoutWidth), computeZoomedLayoutWidth(baseWidth, 2));

  // Reset returns to 100%, zoom out clamps at 50%
  await settle(() => zoomReset.click());
  assert.equal(dialog.querySelector("[data-zoom-label]")?.textContent, "100%");
  for (let i = 0; i < 4; i++) {
    await settle(() => zoomOut.click());
  }
  assert.equal(dialog.querySelector("[data-zoom-label]")?.textContent, "50%");
  assert.equal(zoomOut.disabled, true);
  assert.equal(Number(shell.dataset.layoutWidth), computeZoomedLayoutWidth(baseWidth, 0.5));
  await settle(() => zoomReset.click());

  // Wide toggle removes 1144px cap
  const wideBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Wide width"]');
  assert.ok(wideBtn);
  assert.equal(wideBtn.getAttribute("aria-pressed"), "false");
  await settle(() => wideBtn.click());
  assert.equal(dialog.dataset.wide, "true");
  assert.equal(column.style.maxWidth, "none");

  // Download .html generates sanitized standalone HTML (CSP + opaque bg + no bridge script)
  const dlHtmlBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Download HTML"]');
  assert.ok(dlHtmlBtn);
  await settle(() => dlHtmlBtn.click());
  assert.ok(downloadedHtml);
  assert.equal(downloadedHtml.filename, "quarterly-report.html");
  assert.match(downloadedHtml.html, /^<!doctype html>/i);
  assert.ok(downloadedHtml.html.includes(`content="${HTML_RENDER_CSP}"`));
  assert.ok(!downloadedHtml.html.includes("data-t3-html-render-bridge"));

  const standaloneCheck = buildStandaloneDownloadHtml(
    '<base href="https://evil.test"><script data-t3-html-render-bridge>1</script><p>Safe</p>',
    readActiveHtmlRenderTheme(document),
    "Test",
  );
  assert.ok(!standaloneCheck.includes("<base"));
  assert.ok(!standaloneCheck.includes("data-t3-html-render-bridge"));

  // Save PNG invokes export handler
  const savePngBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Save PNG"]');
  assert.ok(savePngBtn);
  await settle(() => savePngBtn.click());
  assert.ok(savedPngArgs);
  assert.equal(savedPngArgs.title, "Quarterly Report");

  // Forwarded shortcuts & live theme postMessage without srcDoc reload from dialog iframe
  const dialogPosted: unknown[] = [];
  const fakeWin = {
    postMessage: (msg: unknown) => {
      dialogPosted.push(msg);
    },
  } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin });

  const dialogInitialSrcDoc = iframe.srcdoc;
  await settle(() => {
    document.documentElement.classList.remove("dark");
    document.documentElement.dataset.palette = "grove";
    document.documentElement.dataset.themeId = "grove";
  });
  await window.happyDOM.waitUntilComplete();
  await settle(() => {});
  assert.equal(iframe.srcdoc, dialogInitialSrcDoc, "dialog srcDoc must not reload on live theme change");
  assert.ok(
    dialogPosted.some(
      (msg) =>
        typeof msg === "object" &&
        msg !== null &&
        (msg as { type?: string }).type === HTML_RENDER_THEME_MESSAGE_TYPE,
    ),
    "dialog pushes live theme update via postMessage",
  );

  await settle(() => {
    setKeyboardShortcutsMode("always");
  });
  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: {
          type: HTML_RENDER_SHORTCUT_MESSAGE_TYPE,
          key: "k",
          metaKey: true,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        },
      }),
    ),
  );
  assert.equal(paletteCount, 1);
  await settle(() => {
    setKeyboardShortcutsMode("auto");
  });

  await settle(() =>
    window.dispatchEvent(
      new window.MessageEvent("message", {
        source: fakeWin,
        data: {
          type: HTML_RENDER_SHORTCUT_MESSAGE_TYPE,
          key: "Escape",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        },
      }),
    ),
  );
  assert.equal(closedCount, 1);
});

test("prefix-only CSP injection defeats quoted-attribute '>' and '<!-->' HTML5 parser bypasses (B1)", () => {
  const theme = readActiveHtmlRenderTheme(document);
  const attacks = [
    '<html data-x="><img src=https://evil.example/a.png><script src=https://evil.example/a.js></script><body>hi</body></html>',
    '<html><head data-x="><script src=https://evil.example/b.js></script></head><body>hi</body></html>',
    '<!--><script src="https://evil.example/c.js"></script><!-- --><html><head></head><body>hi</body></html>',
  ];

  for (const payload of attacks) {
    for (const [label, docHtml] of [
      ["buildHtmlRenderSrcDoc", buildHtmlRenderSrcDoc(payload, theme)],
      ["buildStandaloneDownloadHtml", buildStandaloneDownloadHtml(payload, theme, "Attack")],
      ["themedWorkspacePage", themedWorkspacePage(payload, true)],
    ] as const) {
      const dom = new JSDOM(docHtml);
      const parsedDoc = dom.window.document;
      const cspMeta = parsedDoc.head.querySelector('meta[http-equiv="Content-Security-Policy"]');
      assert.ok(cspMeta, `${label} must produce a real <meta http-equiv="Content-Security-Policy"> in <head> for ${payload}`);
      assert.match(cspMeta.getAttribute("content") ?? "", /default-src 'none'/);
      const firstScript = parsedDoc.querySelector("script");
      if (firstScript) {
        assert.ok(
          Boolean(cspMeta.compareDocumentPosition(firstScript) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING),
          `${label}: CSP meta must precede every <script> in parsed DOM order`,
        );
      }
      dom.window.close();
    }
  }
});

test("renderHtmlToPngBlob sanitizes in an inert document and strips external URLs before serialization (S2)", async () => {
  const theme = readActiveHtmlRenderTheme(document);
  const capturedBlobs: string[] = [];
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  const origCreateElement = document.createElement.bind(document);
  let liveDivInnerHtmlTouched = false;

  URL.createObjectURL = ((blob: Blob) => {
    void blob.text().then((text) => capturedBlobs.push(text));
    return "blob:png-test";
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL;
  document.createElement = ((tag: string, options?: ElementCreationOptions) => {
    const el = origCreateElement(tag, options);
    if (tag.toLowerCase() === "div") {
      const desc = Object.getOwnPropertyDescriptor(window.Element.prototype, "innerHTML");
      Object.defineProperty(el, "innerHTML", {
        configurable: true,
        get() { return desc?.get?.call(this) ?? ""; },
        set(val: string) {
          if (val.includes("evil.example") || val.includes("Safe chart")) liveDivInnerHtmlTouched = true;
          desc?.set?.call(this, val);
        },
      });
    }
    if (tag.toLowerCase() === "canvas") {
      (el as unknown as Record<string, unknown>).getContext = () => ({
        scale() {},
        fillRect() {},
        strokeRect() {},
        fillText() {},
        drawImage() {},
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        font: "",
      });
      (el as unknown as Record<string, unknown>).toBlob = (cb: (b: Blob | null) => void) =>
        cb(new Blob(["png"], { type: "image/png" }));
    }
    if (tag.toLowerCase() === "img") {
      (el as unknown as Record<string, unknown>).decode = async () => {};
    }
    return el;
  }) as typeof document.createElement;

  try {
    const malicious =
      '<div style="background:url(https://evil.example/bg.png)"><h1>Safe chart</h1>' +
      '<img src="https://evil.example/leak.png" srcset="https://evil.example/2x.png 2x, data:image/png;base64,AA== 1x" />' +
      '<video poster="https://evil.example/poster.jpg"></video>' +
      '<img src="data:image/png;base64,iVBORw0KGgo=" /></div>';
    const png = await renderHtmlToPngBlob(malicious, theme, { width: 640, height: 400, title: "Chart" });
    assert.equal(png.type, "image/png");
    await flush();
    assert.equal(liveDivInnerHtmlTouched, false, "untrusted HTML must never be assigned to a live document element");
    assert.ok(capturedBlobs.length >= 1, "SVG blob was created");
    assert.doesNotMatch(capturedBlobs[0]!, /evil\.example/, "all external image/media/style URLs stripped from serialized SVG");
    assert.match(capturedBlobs[0]!, /data:image\/png;base64,iVBORw0KGgo=/, "safe data: URI images preserved");
  } finally {
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    document.createElement = origCreateElement;
  }
});

// ---------- External links (#431) ----------

/** Run `fn` with the host's `window.open` recorded and the given iframe focused (or not). */
async function withLinkHost(
  options: { focused: HTMLIFrameElement | null; userActivation?: { isActive: boolean } },
  fn: (opened: unknown[][]) => Promise<void>,
) {
  // Start clean: no recent interaction elsewhere in the page from an earlier test (see the link guard).
  skipQuietPeriod();
  const opened: unknown[][] = [];
  const openDescriptor = Object.getOwnPropertyDescriptor(window, "open");
  const activeDescriptor = Object.getOwnPropertyDescriptor(document, "activeElement");
  const activationDescriptor = Object.getOwnPropertyDescriptor(window.navigator, "userActivation");
  Object.defineProperty(window, "open", {
    configurable: true,
    writable: true,
    value: (...args: unknown[]) => {
      opened.push(args);
      return null;
    },
  });
  Object.defineProperty(document, "activeElement", { configurable: true, get: () => options.focused ?? document.body });
  if (options.userActivation) {
    Object.defineProperty(window.navigator, "userActivation", { configurable: true, value: options.userActivation });
  }
  const restore = (target: object, key: string, descriptor: PropertyDescriptor | undefined) => {
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else delete (target as Record<string, unknown>)[key];
  };
  try {
    await fn(opened);
  } finally {
    restore(window, "open", openDescriptor);
    restore(document, "activeElement", activeDescriptor);
    restore(window.navigator, "userActivation", activationDescriptor);
  }
}

const t3OpenLink = (url: unknown, id: unknown = "t3-link-1", extra: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id,
  method: "ui/open-link",
  params: { url, metaKey: false, ctrlKey: false, ...extra },
});

test("parseSafeExternalHttpUrl allows only absolute http(s) URLs and normalizes them", () => {
  assert.equal(parseSafeExternalHttpUrl("https://example.com"), "https://example.com/");
  assert.equal(parseSafeExternalHttpUrl("http://example.com/a b?q=1#frag"), "http://example.com/a%20b?q=1#frag");
  assert.equal(parseSafeExternalHttpUrl("HTTPS://Example.COM/Path"), "https://example.com/Path");
  for (const bad of [
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "blob:https://example.com/0b6c",
    "file:///etc/passwd",
    "vbscript:msgbox(1)",
    "ftp://example.com/",
    "about:blank",
    "/relative/path",
    "relative.html",
    "//example.com/protocol-relative",
    "#hash",
    "https://",
    " https://example.com/",
    "https://example.com/\n",
    "java\tscript:alert(1)",
    "https://exa\u0000mple.com/",
    "https://user:pass@example.com/",
    "https://example.com@evil.test/",
    `https://example.com/${"a".repeat(40_000)}`,
    "",
    null,
    undefined,
    42,
    { href: "https://example.com/" },
  ]) {
    assert.equal(parseSafeExternalHttpUrl(bad), null, `rejects ${String(bad).slice(0, 60)}`);
  }
});

test("parseHtmlRenderMessage accepts T3 Code's JSON-RPC ui/open-link and Threebot's open-link, and nothing unsafe", () => {
  const frameWin = { postMessage() {} } as unknown as Window;
  const otherWin = { postMessage() {} } as unknown as Window;
  const parse = (data: unknown, source: unknown = frameWin, instanceId = "hrf-1") =>
    parseHtmlRenderMessage({ source, data }, frameWin, instanceId);

  assert.equal(HTML_RENDER_JSONRPC_OPEN_LINK_METHOD, "ui/open-link");
  assert.equal(HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, "t3-html-render-open-link");

  // T3 Code's bootstrap message (no instanceId) is accepted from the frame's own window.
  assert.deepEqual(parse(t3OpenLink("https://example.com/docs", "t3-link-1", { metaKey: true })), {
    kind: "open-link",
    url: "https://example.com/docs",
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    jsonRpcId: "t3-link-1",
    instanceId: undefined,
  });
  assert.deepEqual(parse(t3OpenLink("http://example.com", 7, { ctrlKey: true })), {
    kind: "open-link",
    url: "http://example.com/",
    metaKey: false,
    ctrlKey: true,
    shiftKey: false,
    jsonRpcId: 7,
    instanceId: undefined,
  });
  // Threebot's bridge message.
  assert.deepEqual(parse({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "hrf-1", url: "https://example.com/a" }), {
    kind: "open-link",
    url: "https://example.com/a",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    instanceId: "hrf-1",
  });
  // Shift travels too, from both bridges (T3 Code's bootstrap does not send it today).
  assert.equal(parse({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "hrf-1", url: "https://example.com/a", shiftKey: true })?.shiftKey, true);
  assert.equal(parse(t3OpenLink("https://example.com/", 8, { shiftKey: true }))?.shiftKey, true);
  assert.equal(parse({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "hrf-1", url: "https://example.com/a", shiftKey: 1 })?.shiftKey, false);
  assert.equal(
    parse({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "hrf-1", url: "https://example.com/a", metaKey: "yes" })?.metaKey,
    false,
    "non-boolean modifiers read as false",
  );
  // Threebot's bridge always sends its id: a missing, empty, or non-string one is not this frame's.
  for (const instanceId of [undefined, "", 1, null]) {
    assert.equal(parse({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId, url: "https://example.com/a" }), null, `instanceId ${String(instanceId)}`);
  }
  assert.equal(parseHtmlRenderMessage({ source: frameWin, data: { type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, url: "https://example.com/a" } }, frameWin), null, "no expected id: refused");
  // A present-but-wrong id (an empty string included) is refused for every message; an absent one is tolerated for the rest.
  assert.equal(parse({ type: HTML_RENDER_READY_MESSAGE_TYPE, instanceId: "" }), null);
  assert.equal(parse({ type: HTML_RENDER_RESIZE_MESSAGE_TYPE, instanceId: "", height: 40 }), null);
  assert.equal(parse({ ...t3OpenLink("https://example.com/"), instanceId: "" }), null);
  assert.deepEqual(parse({ type: HTML_RENDER_READY_MESSAGE_TYPE }), { kind: "ready", instanceId: undefined });

  for (const url of ["javascript:alert(1)", "data:text/html,hi", "blob:https://x/1", "file:///etc/passwd", "vbscript:x", "/relative", undefined, 5]) {
    assert.equal(parse(t3OpenLink(url)), null, `T3 ui/open-link rejects ${String(url)}`);
    assert.equal(parse({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "hrf-1", url }), null, `bridge open-link rejects ${String(url)}`);
  }
  // Wrong source, wrong instance, malformed JSON-RPC.
  assert.equal(parse(t3OpenLink("https://example.com/"), otherWin), null);
  assert.equal(parse(t3OpenLink("https://example.com/"), null), null);
  assert.equal(parseHtmlRenderMessage({ source: frameWin, data: t3OpenLink("https://example.com/") }, null), null);
  assert.equal(parse({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "hrf-2", url: "https://example.com/" }), null);
  assert.equal(parse({ ...t3OpenLink("https://example.com/"), instanceId: "hrf-2" }), null);
  assert.equal(parse({ ...t3OpenLink("https://example.com/"), jsonrpc: "1.0" }), null);
  assert.equal(parse({ ...t3OpenLink("https://example.com/"), id: { x: 1 } }), null);
  assert.equal(parse({ ...t3OpenLink("https://example.com/"), id: Number.NaN }), null);
  assert.equal(parse({ ...t3OpenLink("https://example.com/"), id: undefined }), null);
  assert.equal(parse({ jsonrpc: "2.0", id: 1, method: "ui/open-link" }), null);
  assert.equal(parse({ jsonrpc: "2.0", id: 1, method: "ui/open-link", params: ["https://example.com/"] }), null);
  assert.equal(parse({ jsonrpc: "2.0", id: 1, method: "ui/open-links", params: { url: "https://example.com/" } }), null);
});

test("openHtmlRenderLink opens only for the focused frame with live user activation, never Threebot itself, and acks T3 Code", () => {
  const acks: unknown[] = [];
  const opens: unknown[][] = [];
  const makeFrame = (opts: { focused?: boolean; userActivation?: { isActive: boolean } | undefined; href?: string }) => {
    const href = opts.href ?? "https://threebot.test/chat/1";
    const view = {
      navigator: opts.userActivation === undefined ? {} : { userActivation: opts.userActivation },
      location: { href, origin: new URL(href).origin },
      open: (...args: unknown[]) => {
        opens.push(args);
        return null;
      },
    };
    const doc = { defaultView: view, activeElement: null as unknown, baseURI: href };
    const frame = { ownerDocument: doc, contentWindow: { postMessage: (msg: unknown, origin: string) => acks.push([msg, origin]) } };
    if (opts.focused !== false) doc.activeElement = frame;
    return frame as unknown as HTMLIFrameElement;
  };
  const link = (extra: Record<string, unknown> = {}) => ({ kind: "open-link", url: "https://example.com/", metaKey: false, ctrlKey: false, shiftKey: false, ...extra });

  assert.equal(openHtmlRenderLink(makeFrame({ userActivation: { isActive: true } }), link({ jsonRpcId: "t3-link-1" })), "opened");
  assert.deepEqual(opens.at(-1), ["https://example.com/", "_blank", "noopener,noreferrer"]);
  assert.deepEqual(acks.at(-1), [{ jsonrpc: "2.0", id: "t3-link-1", result: {} }, "*"]);

  // No `navigator.userActivation` (older engines): allowed, like T3 Code. No ack without a JSON-RPC id.
  const acksBefore = acks.length;
  assert.equal(openHtmlRenderLink(makeFrame({}), link({ instanceId: "hrf-1" })), "opened");
  assert.equal(acks.length, acksBefore);
  assert.equal(opens.length, 2);

  // Unfocused frame, expired activation, missing frame, and unsafe URLs handed in directly never open.
  assert.equal(openHtmlRenderLink(makeFrame({ focused: false, userActivation: { isActive: true } }), link({ jsonRpcId: 2 })), "refused");
  assert.equal(openHtmlRenderLink(makeFrame({ userActivation: { isActive: false } }), link({ jsonRpcId: 3 })), "refused");
  assert.equal(openHtmlRenderLink(null, link()), "refused");
  for (const url of ["javascript:alert(1)", "data:text/html,hi", "/settings", " https://example.com/", "https://u:p@example.com/"]) {
    assert.equal(openHtmlRenderLink(makeFrame({}), link({ url })), "refused", `defense in depth: ${url}`);
  }
  // Threebot's own origin never opens: relative links a srcdoc frame resolved against the host, any path.
  for (const url of ["https://threebot.test/settings", "https://threebot.test/t3/assets/x", "https://threebot.test/chat/1?tab=2", "https://threebot.test/chat/1"]) {
    assert.equal(openHtmlRenderLink(makeFrame({}), link({ url, jsonRpcId: 9 })), "refused", url);
  }
  assert.equal(opens.length, 2);
  assert.equal(acks.length, acksBefore, "no ack and no scroll request for same-origin pages");

  // T3 Code's bootstrap reports in-page anchors as this page's URL + #fragment: bounce them back as a scroll.
  assert.equal(
    openHtmlRenderLink(makeFrame({ href: "https://threebot.test/chat/1#top" }), link({ url: "https://threebot.test/chat/1#section-2", jsonRpcId: 4 })),
    "refused",
  );
  assert.deepEqual(acks.at(-1), [{ type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: "#section-2" }, "*"]);
  assert.equal(openHtmlRenderLink(makeFrame({}), link({ url: "https://threebot.test/chat/1#", jsonRpcId: 5 })), "refused");
  assert.deepEqual(acks.at(-1), [{ type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: "" }, "*"], "`#` scrolls to the top");
  // Threebot's own bridge handles anchors itself and never sends them; a guard-failing request gets nothing.
  const before = acks.length;
  assert.equal(openHtmlRenderLink(makeFrame({}), link({ url: "https://threebot.test/chat/1#x", instanceId: "hrf-1" })), "refused");
  assert.equal(openHtmlRenderLink(makeFrame({ focused: false }), link({ url: "https://threebot.test/chat/1#x", jsonRpcId: 6 })), "refused");
  assert.equal(acks.length, before);
  assert.equal(opens.length, 2);
});

/** Threebot's own page in these tests (happy-dom's `location`). */
const HOST_PAGE_URL = "https://html-render-parity.test/";

let clockOffset = 0;
{
  const realNow = window.performance.now.bind(window.performance);
  Object.defineProperty(window.performance, "now", { configurable: true, value: () => realNow() + clockOffset });
}
const skipQuietPeriod = () => {
  clockOffset += HTML_RENDER_LINK_QUIET_MS + 1000;
};
const trusted = <E extends Event>(event: E): E => {
  Object.defineProperty(event, "isTrusted", { value: true });
  return event;
};
/** A trusted pointer event in the host page (outside any frame unless `target` is one). */
const hostPointer = (type: string, target: EventTarget, init: Record<string, unknown> = {}) =>
  target.dispatchEvent(
    trusted(new window.PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerType: "mouse", pointerId: 1, clientX: 900, clientY: 700, ...init })),
  );
const hostKey = (key: string) =>
  document.body.dispatchEvent(trusted(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));

function fakeLinkFrame(opts: { focused?: boolean; userActivation?: { isActive: boolean }; href?: string; open?: (...args: unknown[]) => unknown }) {
  const acks: unknown[] = [];
  const opens: unknown[][] = [];
  const href = opts.href ?? "https://threebot.test/chat/1";
  const view = {
    navigator: opts.userActivation === undefined ? {} : { userActivation: opts.userActivation },
    location: { href, origin: new URL(href).origin },
    performance: { now: () => 0 },
    addEventListener() {},
    setTimeout() {},
    open: (...args: unknown[]) => {
      opens.push(args);
      return opts.open ? opts.open(...args) : null;
    },
  };
  const doc = { defaultView: view, activeElement: null as unknown, baseURI: href };
  const frame = { ownerDocument: doc, contentWindow: { postMessage: (msg: unknown, origin: string) => acks.push([msg, origin]) } };
  if (opts.focused !== false) doc.activeElement = frame;
  return { frame: frame as unknown as HTMLIFrameElement, view: view as unknown as Window, acks, opens };
}
const linkTo = (url: string, extra: Record<string, unknown> = {}) => ({ kind: "open-link", url, metaKey: false, ctrlKey: false, shiftKey: false, ...extra });

test("openHtmlRenderLink outcomes: same-origin variants, a throwing open(), confirmation, and the confirmed path", () => {
  let host = fakeLinkFrame({ userActivation: { isActive: true } });
  assert.equal(openHtmlRenderLink(host.frame, linkTo("https://example.com/", { jsonRpcId: "t3-link-1" })), "opened");
  assert.deepEqual(host.opens, [["https://example.com/", "_blank", "noopener,noreferrer"]]);
  assert.deepEqual(host.acks, [[{ jsonrpc: "2.0", id: "t3-link-1", result: {} }, "*"]]);

  // No `navigator.userActivation` (older engines): allowed, like T3 Code. No ack without a JSON-RPC id.
  host = fakeLinkFrame({});
  assert.equal(openHtmlRenderLink(host.frame, linkTo("http://example.org/a", { instanceId: "hrf-1" })), "opened");
  assert.equal(host.opens.length, 1);
  assert.equal(host.acks.length, 0);

  // Unfocused frame, expired activation, missing frame, unsafe URLs: refused, never acknowledged.
  for (const [setup, link] of [
    [{ focused: false, userActivation: { isActive: true } }, linkTo("https://example.com/", { jsonRpcId: 2 })],
    [{ userActivation: { isActive: false } }, linkTo("https://example.com/", { jsonRpcId: 3 })],
    [{}, linkTo("javascript:alert(1)", { jsonRpcId: 4 })],
  ] as const) {
    host = fakeLinkFrame(setup);
    assert.equal(openHtmlRenderLink(host.frame, link), "refused");
    assert.equal(host.opens.length + host.acks.length, 0);
  }
  assert.equal(openHtmlRenderLink(null, linkTo("https://example.com/")), "refused");

  // This app's own origin is never opened: in-page anchors (T3 Code reports `#part` against the host URL),
  // other routes, query variants, and the origin root.
  for (const url of [
    "https://threebot.test/chat/1#section-2",
    "https://threebot.test/chat/1?x=1",
    "https://threebot.test/settings/vault",
    "https://threebot.test/api/logout",
    "https://threebot.test/",
    "https://THREEBOT.test:443/other",
  ]) {
    host = fakeLinkFrame({ userActivation: { isActive: true } });
    assert.equal(openHtmlRenderLink(host.frame, linkTo(url, { jsonRpcId: 5 })), "refused", url);
    assert.equal(host.opens.length, 0, url);
    // No JSON-RPC ack; an in-page anchor only bounces back to the frame as a scroll request.
    assert.ok(host.acks.every(([msg]) => (msg as { type?: string }).type === HTML_RENDER_ANCHOR_MESSAGE_TYPE), url);
    assert.equal(openConfirmedHtmlRenderLink(host.view, host.frame, linkTo(url)), false, url);
  }
  // Other ports, subdomains and schemes of the same host name are other origins.
  host = fakeLinkFrame({});
  assert.equal(openHtmlRenderLink(host.frame, linkTo("https://docs.threebot.test/")), "opened");
  assert.equal(openHtmlRenderLink(host.frame, linkTo("http://threebot.test/")), "opened");

  // A throwing `open()` cannot escape into the message listener, and is not acknowledged.
  host = fakeLinkFrame({
    open: () => {
      throw new Error("blocked");
    },
  });
  assert.equal(openHtmlRenderLink(host.frame, linkTo("https://example.com/", { jsonRpcId: 6 })), "refused");
  assert.equal(host.acks.length, 0);
  assert.equal(openConfirmedHtmlRenderLink(host.view, host.frame, linkTo("https://example.com/", { jsonRpcId: 7 })), false);

  // The confirmed path opens and acks without needing frame focus (the user clicked the host's prompt).
  host = fakeLinkFrame({ focused: false });
  assert.equal(openConfirmedHtmlRenderLink(host.view, host.frame, linkTo("https://example.com/c", { jsonRpcId: 8 })), true);
  assert.deepEqual(host.opens, [["https://example.com/c", "_blank", "noopener,noreferrer"]]);
  assert.deepEqual(host.acks, [[{ jsonrpc: "2.0", id: 8, result: {} }, "*"]]);
});

test("parseHtmlRenderMessage accepts bounded scroll requests only", () => {
  const frameWin = { postMessage() {} } as unknown as Window;
  const parse = (data: unknown) => parseHtmlRenderMessage({ source: frameWin, data }, frameWin, "hrf-1");
  assert.deepEqual(parse({ type: HTML_RENDER_SCROLL_MESSAGE_TYPE, instanceId: "hrf-1", top: 420.5 }), { kind: "scroll", top: 420.5, instanceId: "hrf-1" });
  for (const top of [Number.NaN, Number.POSITIVE_INFINITY, "10", null, 1e9]) {
    assert.equal(parse({ type: HTML_RENDER_SCROLL_MESSAGE_TYPE, instanceId: "hrf-1", top }), null, String(top));
  }
  assert.equal(parse({ type: HTML_RENDER_SCROLL_MESSAGE_TYPE, instanceId: "hrf-2", top: 1 }), null);
});

test("link guard: after a click elsewhere, a request needs evidence the user went to the frame", async () => {
  assert.equal(guardSawClickBeforeAnyFrame, true, "installed when its module loads, before the first frame mounts");
  const frame = document.createElement("iframe");
  document.body.append(frame);
  installHtmlRenderLinkGuard(window);
  const needs = () => htmlRenderLinkNeedsConfirmation(frame);

  skipQuietPeriod();
  assert.equal(needs(), false, "no interaction elsewhere: the activation came from the frame");

  // Borrowed activation: a click elsewhere, then the frame focuses itself and asks.
  hostPointer("pointerdown", document.body);
  assert.equal(needs(), true);
  // ...until the quiet period (longer than any transient activation) passes.
  skipQuietPeriod();
  assert.equal(needs(), false);

  // Firefox / WebKit: the pointer is seen entering the frame (pointerover, or out toward it).
  hostPointer("pointerdown", document.body);
  hostPointer("pointerover", frame);
  assert.equal(needs(), false);
  hostPointer("pointerdown", document.body);
  assert.equal(needs(), true, "entering before the latest click elsewhere does not count");
  hostPointer("pointerout", document.body, { relatedTarget: frame });
  assert.equal(needs(), false);

  // Chrome: only host positions are seen; the last one must land at the frame's edge (rect is 0x0 here).
  assert.equal(HTML_RENDER_LINK_EDGE_PX, 16);
  hostPointer("pointerdown", document.body);
  hostPointer("pointermove", document.body, { clientX: 500, clientY: 500 });
  assert.equal(needs(), true, "pointer still far from the frame");
  hostPointer("pointermove", document.body, { clientX: 30, clientY: 20 });
  assert.equal(needs(), true, "resting 30px outside the card is not entering it");
  hostPointer("pointermove", document.body, { clientX: 12, clientY: 10 });
  assert.equal(needs(), false, "pointer moved up to the frame");
  hostPointer("pointermove", document.body, { clientX: 300, clientY: 20 });
  assert.equal(needs(), true, "and left again");
  // A click at the frame's edge, then the same position repeated (browsers do that after a scroll).
  hostPointer("pointermove", document.body, { clientX: 12, clientY: 10 });
  hostPointer("pointerdown", document.body, { clientX: 12, clientY: 10 });
  hostPointer("pointermove", document.body, { clientX: 12, clientY: 10 });
  assert.equal(needs(), true, "a repeated position is not movement");
  // A link prompt next to the card: the pointer on it (to press Open / Dismiss) is not at the frame.
  const promptEl = document.createElement("div");
  promptEl.setAttribute("data-html-render-link-prompt", "");
  document.body.append(promptEl);
  hostPointer("pointerdown", document.body);
  hostPointer("pointermove", document.body, { clientX: 11, clientY: 9 });
  assert.equal(needs(), false);
  hostPointer("pointermove", promptEl, { clientX: 10, clientY: 8 });
  assert.equal(needs(), true, "a position over a link prompt is never evidence");
  promptEl.remove();

  // Touch: a tap elsewhere counts on release, a scroll (cancelled pointer) does not; touch has no positions.
  skipQuietPeriod();
  hostPointer("pointerdown", document.body, { pointerType: "touch", pointerId: 7 });
  hostPointer("pointercancel", document.body, { pointerType: "touch", pointerId: 7 });
  hostPointer("pointerup", document.body, { pointerType: "touch", pointerId: 7 });
  assert.equal(needs(), false, "scrolling the page is not a click elsewhere");
  hostPointer("pointerdown", document.body, { pointerType: "touch", pointerId: 8 });
  hostPointer("pointerup", document.body, { pointerType: "touch", pointerId: 8 });
  assert.equal(needs(), true, "a tap elsewhere is");
  hostPointer("pointermove", document.body, { pointerType: "touch", pointerId: 8, clientX: 10, clientY: 10 });
  assert.equal(needs(), true, "a finger position is not evidence");
  hostPointer("pointerover", frame, { pointerType: "touch", pointerId: 9 });
  assert.equal(needs(), false, "a tap that lands on the frame is");

  // Keyboard: typing elsewhere needs evidence; modifier keys alone do not count; Tab into the frame does.
  skipQuietPeriod();
  hostKey("Control");
  hostKey("Shift");
  assert.equal(needs(), false);
  hostKey("a");
  assert.equal(needs(), true);
  Object.defineProperty(document, "activeElement", { configurable: true, get: () => frame });
  // Host Tab (like any other activating key) stays on the confirmation path even if the frame holds
  // focus: Chromium grants transient activation on Tab and cannot distinguish native Tab traversal
  // from script-driven iframe focus.
  Object.defineProperty(document, "activeElement", { configurable: true, get: () => frame });
  try {
    hostKey("Tab");
    assert.equal(needs(), true, "host Tab followed by frame focus still requires confirmation");
    hostKey("a");
    assert.equal(needs(), true, "typing (the frame's focus() could follow it) also requires confirmation");
  } finally {
    delete (document as unknown as Record<string, unknown>).activeElement;
  }

  // Touch scrolls (cancelled pointers) are remembered in a bounded set, oldest forgotten first.
  skipQuietPeriod();
  for (let id = 1000; id < 1200; id++) {
    hostPointer("pointerdown", document.body, { pointerType: "touch", pointerId: id });
    hostPointer("pointercancel", document.body, { pointerType: "touch", pointerId: id });
  }
  assert.ok(htmlRenderLinkGuardCancelledCount(window) <= HTML_RENDER_LINK_MAX_CANCELLED, "bounded");
  hostPointer("pointerup", document.body, { pointerType: "touch", pointerId: 1199 });
  assert.equal(needs(), false, "the latest scroll is still known as one");
  hostPointer("pointerup", document.body, { pointerType: "touch", pointerId: 1000 });
  assert.equal(needs(), true, "a forgotten one errs toward asking");
  // ...and they expire: a minute later nothing is left of them.
  clockOffset += 61_000;
  hostPointer("pointerdown", document.body, { pointerType: "touch", pointerId: 5 });
  assert.equal(htmlRenderLinkGuardCancelledCount(window), 0, "expired");

  // Untrusted events are ignored entirely.
  skipQuietPeriod();
  document.body.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
  document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "a", bubbles: true }));
  assert.equal(needs(), false);
  frame.remove();
});

test("HtmlRenderFrame opens external links from T3 Code's ui/open-link and Threebot's bridge, guarded like T3 Code", async () => {
  await settle(() => root.render(h(HtmlRenderFrame, { html: "<a href='https://example.com/'>Docs</a>", title: "Links", cacheKey: "att-links-1" })));
  const iframe = host.querySelector("iframe") as HTMLIFrameElement;
  assert.equal(iframe.getAttribute("sandbox"), "allow-scripts", "no allow-popups needed: the host opens links");
  assert.ok(iframe.srcdoc.includes(HTML_RENDER_OPEN_LINK_MESSAGE_TYPE), "srcDoc bridge carries the link handler");
  const acks: unknown[] = [];
  const fakeWin = { postMessage: (msg: unknown) => acks.push(msg) } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin });
  const instanceId = /const ID="([^"]+)"/.exec(iframe.srcdoc)?.[1];
  assert.ok(instanceId);
  const send = (data: unknown, source: MessageEventSource = fakeWin) =>
    settle(() => window.dispatchEvent(new window.MessageEvent("message", { source, data })));
  const jsonRpcAcks = () => acks.filter((msg) => (msg as { jsonrpc?: string }).jsonrpc === "2.0");

  await withLinkHost({ focused: iframe, userActivation: { isActive: true } }, async (opened) => {
    await send(t3OpenLink("https://example.com/docs?a=1", "t3-link-9", { metaKey: true }));
    assert.deepEqual(opened, [["https://example.com/docs?a=1", "_blank", "noopener,noreferrer"]]);
    assert.deepEqual(jsonRpcAcks(), [{ jsonrpc: "2.0", id: "t3-link-9", result: {} }]);

    await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId, url: "http://example.org/x", metaKey: false, ctrlKey: false });
    assert.deepEqual(opened.at(-1), ["http://example.org/x", "_blank", "noopener,noreferrer"]);
    assert.equal(jsonRpcAcks().length, 1, "Threebot's own bridge gets no JSON-RPC reply");

    // Rejected: forged source, other instance, unsafe schemes.
    await send(t3OpenLink("https://example.com/forged"), window as unknown as MessageEventSource);
    await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "someone-else", url: "https://example.com/other" });
    await send(t3OpenLink("javascript:alert(1)"));
    await send(t3OpenLink("data:text/html,hi"));
    await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId, url: "blob:https://example.com/1" });
    await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId, url: "file:///etc/passwd" });
    // Threebot's own origin (relative links T3 Code's bootstrap resolved against the host) never opens.
    await send(t3OpenLink("https://html-render-parity.test/settings", "t3-link-self"));
    await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId, url: "https://html-render-parity.test/t3/x" });
    assert.equal(opened.length, 2);
    // An in-page anchor from T3 Code's bootstrap comes back to the frame as a scroll request.
    await send(t3OpenLink("https://html-render-parity.test/#section-2", "t3-link-anchor"));
    assert.equal(opened.length, 2);
    assert.deepEqual(acks.at(-1), { type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: "#section-2" });
  });

  await withLinkHost({ focused: null, userActivation: { isActive: true } }, async (opened) => {
    await send(t3OpenLink("https://example.com/unfocused", "t3-link-10"));
    assert.equal(opened.length, 0, "an unfocused frame cannot open tabs");
  });
  await withLinkHost({ focused: iframe, userActivation: { isActive: false } }, async (opened) => {
    await send(t3OpenLink("https://example.com/inactive", "t3-link-11"));
    assert.equal(opened.length, 0, "no tabs without live user activation");
  });
  assert.equal(jsonRpcAcks().length, 1, "refused requests are not acknowledged");

  // Unmounting the card removes its listener: a late message opens nothing.
  await settle(() => root.render(null));
  await withLinkHost({ focused: iframe, userActivation: { isActive: true } }, async (opened) => {
    await send(t3OpenLink("https://example.com/late", "t3-link-12"));
    assert.equal(opened.length, 0);
  });
});

test("HtmlRenderFrame asks before opening a link that may borrow activation from a click elsewhere", async () => {
  await settle(() => root.render(h(HtmlRenderFrame, { html: "<a href='https://example.com/'>Docs</a>", title: "Links", cacheKey: "att-links-1" })));
  const iframe = host.querySelector("iframe") as HTMLIFrameElement;
  assert.equal(iframe.getAttribute("sandbox"), "allow-scripts", "no allow-popups needed: the host opens links");
  assert.ok(iframe.srcdoc.includes(HTML_RENDER_OPEN_LINK_MESSAGE_TYPE), "srcDoc bridge carries the link handler");
  const acks: unknown[] = [];
  const fakeWin = { postMessage: (msg: unknown) => acks.push(msg) } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin });
  const instanceId = /const ID="([^"]+)"/.exec(iframe.srcdoc)?.[1];
  assert.ok(instanceId);
  const send = (data: unknown, source: MessageEventSource = fakeWin) =>
    settle(() => window.dispatchEvent(new window.MessageEvent("message", { source, data })));
  const jsonRpcAcks = () => acks.filter((msg) => (msg as { jsonrpc?: string }).jsonrpc === "2.0");
  const prompt = () => document.querySelector<HTMLElement>("[data-html-render-link-prompt]");
  skipQuietPeriod();

  await withLinkHost({ focused: iframe, userActivation: { isActive: true } }, async (opened) => {
    await send(t3OpenLink("https://example.com/docs?a=1", "t3-link-9", { metaKey: true }));
    assert.deepEqual(opened, [["https://example.com/docs?a=1", "_blank", "noopener,noreferrer"]]);
    assert.deepEqual(jsonRpcAcks(), [{ jsonrpc: "2.0", id: "t3-link-9", result: {} }]);

    await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId, url: "http://example.org/x", metaKey: false, ctrlKey: true });
    assert.deepEqual(opened.at(-1), ["http://example.org/x", "_blank", "noopener,noreferrer"]);
    assert.equal(jsonRpcAcks().length, 1, "Threebot's own bridge gets no JSON-RPC reply");

    // Rejected: forged source, other instance, unsafe schemes, this app's own origin.
    await send(t3OpenLink("https://example.com/forged"), window as unknown as MessageEventSource);
    await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "someone-else", url: "https://example.com/other" });
    await send(t3OpenLink("javascript:alert(1)"));
    await send(t3OpenLink("data:text/html,hi"));
    await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId, url: "blob:https://example.com/1" });
    await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId, url: "file:///etc/passwd" });
    await send(t3OpenLink(`${HOST_PAGE_URL}#details`, "t3-link-own"));
    await send(t3OpenLink(`${HOST_PAGE_URL}settings?tab=vault`, "t3-link-own-2"));
    assert.equal(opened.length, 2);
    assert.equal(prompt(), null);

    // Borrowed activation: a click elsewhere, then a request with no sign the user went to the card.
    hostPointer("pointerdown", document.body);
    await send(t3OpenLink("https://example.com/borrowed", "t3-link-12"));
    assert.equal(opened.length, 2, "not opened directly");
    assert.equal(jsonRpcAcks().length, 1, "and not acknowledged yet");
    const shown = prompt();
    assert.ok(shown, "the host asks instead");
    assert.match(shown.textContent ?? "", /Open https:\/\/example\.com in a new tab\?/, "the full origin, scheme included");
    assert.ok(!iframe.parentElement?.contains(shown), "rendered in the page, outside the card's clipped viewport");
    const openButton = [...shown.querySelectorAll("button")].find((b) => b.textContent?.includes("Open"));
    assert.ok(openButton);
    await settle(() => openButton.click());
    assert.deepEqual(opened.at(-1), ["https://example.com/borrowed", "_blank", "noopener,noreferrer"]);
    assert.deepEqual(jsonRpcAcks().at(-1), { jsonrpc: "2.0", id: "t3-link-12", result: {} });
    assert.equal(prompt(), null);

    // Dismissing opens nothing.
    hostPointer("pointerdown", document.body);
    await send(t3OpenLink("https://example.com/dismissed", "t3-link-13"));
    await settle(() => prompt()?.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')?.click());
    assert.equal(prompt(), null);
    assert.equal(opened.length, 3);

    // With evidence (the pointer entered the card after the click elsewhere) it opens in one click.
    hostPointer("pointerdown", document.body);
    hostPointer("pointerover", iframe);
    await send(t3OpenLink("https://example.com/direct", "t3-link-14"));
    assert.deepEqual(opened.at(-1), ["https://example.com/direct", "_blank", "noopener,noreferrer"]);
    assert.equal(prompt(), null);
  });

  await withLinkHost({ focused: null, userActivation: { isActive: true } }, async (opened) => {
    await send(t3OpenLink("https://example.com/unfocused", "t3-link-10"));
    assert.equal(opened.length, 0, "an unfocused frame cannot open tabs");
  });
  await withLinkHost({ focused: iframe, userActivation: { isActive: false } }, async (opened) => {
    await send(t3OpenLink("https://example.com/inactive", "t3-link-11"));
    assert.equal(opened.length, 0, "no tabs without live user activation");
  });
  assert.equal(prompt(), null, "refused requests never prompt");
});

test("HtmlRenderFrame scrolls its page to an in-page anchor the bridge reports, with the same guards", async () => {
  await settle(() => root.render(h(HtmlRenderFrame, { html: "<p>x</p>", title: "Anchors", cacheKey: "att-anchors-1" })));
  const iframe = host.querySelector("iframe") as HTMLIFrameElement;
  const fakeWin = { postMessage() {} } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin });
  const instanceId = /const ID="([^"]+)"/.exec(iframe.srcdoc)?.[1];
  const scroller = document.createElement("div");
  host.replaceWith(scroller);
  scroller.append(host);
  scroller.style.overflowY = "auto";
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 5000 });
  Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
  const scrolls: number[] = [];
  scroller.scrollBy = ((options: ScrollToOptions) => scrolls.push(options.top ?? 0)) as typeof scroller.scrollBy;
  // The card is 3000px tall: requests can only bring a part of it into view.
  iframe.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 800, bottom: 3000, width: 800, height: 3000, toJSON() {} }) as DOMRect;
  const send = (data: unknown) => settle(() => window.dispatchEvent(new window.MessageEvent("message", { source: fakeWin, data })));
  try {
    await withLinkHost({ focused: iframe, userActivation: { isActive: true } }, async () => {
      await send({ type: HTML_RENDER_SCROLL_MESSAGE_TYPE, instanceId, top: 1200 });
      assert.equal(scrolls.length, 1);
      assert.equal(Math.round(scrolls[0]!), 1200 - 12);
      // Out-of-frame offsets (within the parser's bound) are clamped to the frame's rendered box.
      await send({ type: HTML_RENDER_SCROLL_MESSAGE_TYPE, instanceId, top: 79_000 });
      assert.equal(Math.round(scrolls.at(-1)!), 3000 - 12, "no further than the card's bottom");
      await send({ type: HTML_RENDER_SCROLL_MESSAGE_TYPE, instanceId, top: -5000 });
      assert.equal(Math.round(scrolls.at(-1)!), -12, "no higher than its top");
      assert.equal(scrolls.length, 3);
      // Borrowed activation: a click elsewhere in Threebot, then the frame asks to scroll the page.
      hostPointer("pointerdown", document.body);
      await send({ type: HTML_RENDER_SCROLL_MESSAGE_TYPE, instanceId, top: 900 });
      assert.equal(scrolls.length, 3, "refused, with no prompt");
      assert.equal(document.querySelector("[data-html-render-link-prompt]"), null);
      // With evidence the user went to the card, it scrolls.
      hostPointer("pointerover", iframe);
      await send({ type: HTML_RENDER_SCROLL_MESSAGE_TYPE, instanceId, top: 900 });
      assert.equal(scrolls.length, 4);
    });
    await withLinkHost({ focused: null }, async () => {
      await send({ type: HTML_RENDER_SCROLL_MESSAGE_TYPE, instanceId, top: 900 });
    });
    await withLinkHost({ focused: iframe, userActivation: { isActive: false } }, async () => {
      await send({ type: HTML_RENDER_SCROLL_MESSAGE_TYPE, instanceId, top: 900 });
    });
    assert.equal(scrolls.length, 4, "an unfocused or inactive frame cannot scroll the page");
    assert.equal(scrollHtmlRenderFrameTo(null, 10), false);
    // Direct call, a frame with no rendered height: any offset clamps to its top edge.
    iframe.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON() {} }) as DOMRect;
    await withLinkHost({ focused: iframe, userActivation: { isActive: true } }, async () => {
      assert.equal(scrollHtmlRenderFrameTo(iframe, 50_000), true);
      assert.equal(Math.round(scrolls.at(-1)!), -12);
    });
  } finally {
    scroller.replaceWith(host);
  }
});

/** Resolves on the next `load` of an iframe in the document (happy-dom loads `srcdoc` asynchronously). */
const nextFrameLoad = () =>
  new Promise<void>((resolve) => {
    const onLoad = (event: Event) => {
      if (!(event.target instanceof window.HTMLIFrameElement)) return;
      document.removeEventListener("load", onLoad, true);
      resolve();
    };
    document.addEventListener("load", onLoad, true);
  });

/** Track focus through `focus()` calls (happy-dom's `activeElement` is pinned by `withLinkHost`). */
async function withTrackedFocus(initial: Element, fn: (focus: { get: () => Element; set: (el: Element) => void }) => Promise<void>) {
  let current: Element = initial;
  const activeDescriptor = Object.getOwnPropertyDescriptor(document, "activeElement");
  const realFocus = window.HTMLElement.prototype.focus;
  Object.defineProperty(document, "activeElement", { configurable: true, get: () => current });
  window.HTMLElement.prototype.focus = function (this: HTMLElement) {
    current = this;
  };
  try {
    await fn({ get: () => current, set: (el) => (current = el) });
  } finally {
    window.HTMLElement.prototype.focus = realFocus;
    if (activeDescriptor) Object.defineProperty(document, "activeElement", activeDescriptor);
    else delete (document as unknown as Record<string, unknown>).activeElement;
  }
}

test("link prompt: bound to its request, focused on Dismiss, closed by Escape, and dropped with its document", async () => {
  const render = (html: string, cacheKey = "att-prompt-1") =>
    settle(() => root.render(h(HtmlRenderFrame, { html, title: "Links", cacheKey })));
  // A prompt raised before the frame's load event would be dropped by it: let the first load pass.
  let loaded = nextFrameLoad();
  await render("<a href='https://example.com/'>Docs</a>");
  await loaded;
  const iframe = host.querySelector("iframe") as HTMLIFrameElement;
  const acks: unknown[] = [];
  const fakeWin = { postMessage: (msg: unknown) => acks.push(msg) } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin });
  const instanceId = /const ID="([^"]+)"/.exec(iframe.srcdoc)?.[1];
  const send = (data: unknown) => settle(() => window.dispatchEvent(new window.MessageEvent("message", { source: fakeWin, data })));
  const prompt = () => document.querySelector<HTMLElement>("[data-html-render-link-prompt]");
  const jsonRpcAcks = () => acks.filter((msg) => (msg as { jsonrpc?: string }).jsonrpc === "2.0");

  await withLinkHost({ focused: iframe, userActivation: { isActive: true } }, async (opened) => {
    await withTrackedFocus(iframe, async (focus) => {
      // The frame holds focus, the user clicked elsewhere, and the frame asks.
      const borrow = async (url: string, id: string) => {
        focus.set(iframe);
        hostPointer("pointerdown", document.body);
        await send(t3OpenLink(url, id));
        assert.ok(prompt(), `prompt for ${url}`);
      };

      await borrow("https://example.com/first", "p-1");
      const dismiss = prompt()!.querySelector('button[aria-label="Dismiss"]');
      assert.equal(focus.get(), dismiss, "focus moves to Dismiss, the safe choice");

      // While it is up, nothing replaces the destination: not another request, not a "verified" one.
      focus.set(iframe);
      await send(t3OpenLink("https://attacker.example.net/swap", "p-2"));
      await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId, url: "https://attacker.example.net/bridge", metaKey: false, ctrlKey: false, shiftKey: false });
      hostPointer("pointerover", iframe);
      await send(t3OpenLink("https://attacker.example.net/evidence", "p-3"));
      assert.equal(opened.length, 0, "dropped, not opened");
      assert.equal(jsonRpcAcks().length, 0, "and not acknowledged");
      assert.match(prompt()!.textContent ?? "", /Open https:\/\/example\.com in a new tab\?/);
      assert.equal(prompt()!.querySelector("strong")?.getAttribute("title"), "https://example.com/first");
      await settle(() => [...prompt()!.querySelectorAll("button")].find((b) => b.textContent?.includes("Open"))?.click());
      assert.deepEqual(opened, [["https://example.com/first", "_blank", "noopener,noreferrer"]], "the first request, and only it");
      assert.deepEqual(jsonRpcAcks(), [{ jsonrpc: "2.0", id: "p-1", result: {} }]);
      assert.equal(prompt(), null);

      // Escape dismisses it and gives focus back to where it was (the frame).
      await borrow("https://example.com/escape", "p-4");
      assert.equal(focus.get(), prompt()!.querySelector('button[aria-label="Dismiss"]'));
      const escape = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      await settle(() => focus.get().dispatchEvent(escape));
      assert.equal(escape.defaultPrevented, true);
      assert.equal(prompt(), null);
      assert.equal(focus.get(), iframe, "focus restored");
      assert.equal(opened.length, 1);

      // A long origin is shown whole (wrapped, never ellipsized), punycode for IDNs.
      await borrow("https://a-very-long-subdomain-name.that-keeps-going.example-registrable-domain.co.uk/path", "p-5");
      assert.match(prompt()!.textContent ?? "", /https:\/\/a-very-long-subdomain-name\.that-keeps-going\.example-registrable-domain\.co\.uk in a new tab/);
      await settle(() => prompt()!.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!.click());
      await borrow("https://exämple.com/", "p-6");
      assert.match(prompt()!.textContent ?? "", /https:\/\/xn--exmple-cua\.com/);

      // The frame reloading itself drops the prompt.
      await settle(() => iframe.dispatchEvent(new window.Event("load")));
      assert.equal(prompt(), null, "cleared on iframe load");

      // So does a new document (`html`, so `srcDoc`) or a new `cacheKey`.
      await borrow("https://example.com/stale", "p-7");
      loaded = nextFrameLoad();
      await render("<a href='https://example.com/'>Docs, v2</a>");
      assert.equal(prompt(), null, "cleared on new html");
      const frame2 = host.querySelector("iframe") as HTMLIFrameElement;
      assert.equal(frame2, iframe, "same frame element, new document");
      await loaded;
      // (Same `srcDoc`, so no reload: only the new `cacheKey` can clear this one.)
      await borrow("https://example.com/stale", "p-8");
      await render("<a href='https://example.com/'>Docs, v2</a>", "att-prompt-2");
      assert.equal(prompt(), null, "cleared on new cacheKey");
      assert.equal(opened.length, 1, "none of these opened anything");

      // Once it is gone, requests work again (here with evidence the user went to the card).
      focus.set(iframe);
      hostPointer("pointerover", iframe);
      await send(t3OpenLink("https://example.com/after", "p-9"));
      assert.deepEqual(opened.at(-1), ["https://example.com/after", "_blank", "noopener,noreferrer"]);
    });
  });
});

test("HtmlRenderDialog: Escape closes the link prompt before the dialog; Reload, closing and a frame reload drop it", async () => {
  let closes = 0;
  let reloads = 0;
  const render = (open: boolean) =>
    settle(() =>
      root.render(
        h(HtmlRenderDialog, {
          open,
          onClose: () => {
            closes++;
          },
          html: "<a href='https://example.com/'>Docs</a>",
          title: "Links",
          hasUpdate: true,
          onReloadUpdate: () => {
            reloads++;
          },
        }),
      ),
    );
  const loaded = nextFrameLoad();
  await render(true);
  await loaded;
  const dialog = document.querySelector<HTMLDialogElement>("dialog[data-html-render-dialog]")!;
  const iframe = dialog.querySelector<HTMLIFrameElement>("iframe")!;
  const fakeWin = { postMessage() {} } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin });
  const instanceId = /const ID="([^"]+)"/.exec(iframe.srcdoc)?.[1];
  const send = (data: unknown) => settle(() => window.dispatchEvent(new window.MessageEvent("message", { source: fakeWin, data })));
  const prompt = () => document.querySelector<HTMLElement>("[data-html-render-link-prompt]");
  const escape = () => settle(() => document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));

  await withLinkHost({ focused: iframe, userActivation: { isActive: true } }, async (opened) => {
    const borrow = async (id: number) => {
      hostPointer("pointerdown", dialog);
      await send(t3OpenLink("https://example.com/borrowed", id));
      assert.ok(prompt(), `prompt ${id}`);
      assert.ok(dialog.contains(prompt()), "inside the modal");
    };

    await borrow(1);
    await escape();
    assert.equal(prompt(), null, "Escape dismissed the prompt");
    assert.equal(closes, 0, "and left the dialog open");

    // Escape forwarded from inside the frame, and the dialog's native cancel, also go to the prompt first.
    await borrow(2);
    await send({ type: HTML_RENDER_SHORTCUT_MESSAGE_TYPE, instanceId, key: "Escape" });
    assert.equal(prompt(), null);
    await borrow(3);
    await settle(() => dialog.dispatchEvent(new window.Event("cancel", { cancelable: true })));
    assert.equal(prompt(), null);
    assert.equal(closes, 0);

    // Reload (a newer revision) drops it.
    await borrow(4);
    const reload = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Reload");
    assert.ok(reload);
    await settle(() => reload.click());
    assert.equal(reloads, 1);
    assert.equal(prompt(), null, "cleared on Reload");

    // So does the frame reloading itself.
    await borrow(5);
    await settle(() => iframe.dispatchEvent(new window.Event("load")));
    assert.equal(prompt(), null, "cleared on iframe load");

    // Closing the dialog drops it: reopening shows no stale prompt.
    await borrow(6);
    await render(false);
    await render(true);
    assert.equal(prompt(), null, "cleared on close");
    assert.equal(opened.length, 0, "nothing opened along the way");

    // With no prompt, Escape closes the dialog as before.
    await escape();
    assert.equal(closes, 1);
  });
});

test("HtmlRenderDialog opens external links with the same guards", async () => {
  await settle(() =>
    root.render(h(HtmlRenderDialog, { open: true, onClose: () => {}, html: "<a href='https://example.com/'>Docs</a>", title: "Links" })),
  );
  const iframe = document.querySelector<HTMLIFrameElement>("dialog[data-html-render-dialog] iframe");
  assert.ok(iframe);
  assert.equal(iframe.getAttribute("sandbox"), "allow-scripts");
  const acks: unknown[] = [];
  const fakeWin = { postMessage: (msg: unknown) => acks.push(msg) } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin });
  const instanceId = /const ID="([^"]+)"/.exec(iframe.srcdoc)?.[1];
  const send = (data: unknown, source: MessageEventSource = fakeWin) =>
    settle(() => window.dispatchEvent(new window.MessageEvent("message", { source, data })));

  await withLinkHost({ focused: iframe, userActivation: { isActive: true } }, async (opened) => {
    await send(t3OpenLink("https://example.com/report", 3));
    await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId, url: "https://example.com/bridge" });
    await send(t3OpenLink("vbscript:msgbox(1)", 4));
    await send(t3OpenLink("https://example.com/forged", 5), window as unknown as MessageEventSource);
    assert.deepEqual(opened, [
      ["https://example.com/report", "_blank", "noopener,noreferrer"],
      ["https://example.com/bridge", "_blank", "noopener,noreferrer"],
    ]);
    assert.deepEqual(
      acks.filter((msg) => (msg as { jsonrpc?: string }).jsonrpc === "2.0"),
      [{ jsonrpc: "2.0", id: 3, result: {} }],
    );
  });
  await withLinkHost({ focused: null }, async (opened) => {
    await send(t3OpenLink("https://example.com/unfocused", 6));
    assert.equal(opened.length, 0);
  });
  await withLinkHost({ focused: iframe, userActivation: { isActive: false } }, async (opened) => {
    await send(t3OpenLink("https://example.com/inactive", 7));
    assert.equal(opened.length, 0);
  });
  await withLinkHost({ focused: iframe, userActivation: { isActive: true } }, async (opened) => {
    await send(t3OpenLink("https://html-render-parity.test/settings", 8));
    assert.equal(opened.length, 0, "never Threebot's own origin");
    await send(t3OpenLink("https://html-render-parity.test/#part", 9));
    assert.deepEqual(acks.at(-1), { type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: "#part" });

    // Closing the dialog removes its listener.
    await settle(() =>
      root.render(h(HtmlRenderDialog, { open: false, onClose: () => {}, html: "<a href='https://example.com/'>Docs</a>", title: "Links" })),
    );
    await send(t3OpenLink("https://example.com/after-close", 10));
    assert.equal(opened.length, 0);
  });
});

test("HtmlRenderDialog prompts inside the modal when a link may borrow activation", async () => {
  await settle(() =>
    root.render(h(HtmlRenderDialog, { open: true, onClose: () => {}, html: "<a href='https://example.com/'>Docs</a>", title: "Links" })),
  );
  const dialog = document.querySelector<HTMLDialogElement>("dialog[data-html-render-dialog]");
  const iframe = dialog?.querySelector<HTMLIFrameElement>("iframe");
  assert.ok(dialog && iframe);
  assert.equal(iframe.getAttribute("sandbox"), "allow-scripts");
  const acks: unknown[] = [];
  const fakeWin = { postMessage: (msg: unknown) => acks.push(msg) } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin });
  const instanceId = /const ID="([^"]+)"/.exec(iframe.srcdoc)?.[1];
  const send = (data: unknown, source: MessageEventSource = fakeWin) =>
    settle(() => window.dispatchEvent(new window.MessageEvent("message", { source, data })));
  skipQuietPeriod();

  await withLinkHost({ focused: iframe, userActivation: { isActive: true } }, async (opened) => {
    await send(t3OpenLink("https://example.com/report", 3));
    await send({ type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId, url: "https://example.com/bridge" });
    await send(t3OpenLink("vbscript:msgbox(1)", 4));
    await send(t3OpenLink("https://example.com/forged", 5), window as unknown as MessageEventSource);
    await send(t3OpenLink(`${HOST_PAGE_URL}admin`, 15));
    assert.deepEqual(opened, [
      ["https://example.com/report", "_blank", "noopener,noreferrer"],
      ["https://example.com/bridge", "_blank", "noopener,noreferrer"],
    ]);
    assert.deepEqual(
      acks.filter((msg) => (msg as { jsonrpc?: string }).jsonrpc === "2.0"),
      [{ jsonrpc: "2.0", id: 3, result: {} }],
    );

    // A click on the dialog's toolbar, then a request without evidence: the prompt shows inside the modal.
    hostPointer("pointerdown", dialog);
    await send(t3OpenLink("https://example.com/borrowed", 16));
    const prompt = dialog.querySelector<HTMLElement>("[data-html-render-link-prompt]");
    assert.ok(prompt, "inside the <dialog>, since the rest of the page is inert");
    assert.equal(opened.length, 2);
    await settle(() => [...prompt.querySelectorAll("button")].find((b) => b.textContent?.includes("Open"))?.click());
    assert.deepEqual(opened.at(-1), ["https://example.com/borrowed", "_blank", "noopener,noreferrer"]);
  });
  await withLinkHost({ focused: null }, async (opened) => {
    await send(t3OpenLink("https://example.com/unfocused", 6));
    assert.equal(opened.length, 0);
  });
  await withLinkHost({ focused: iframe, userActivation: { isActive: false } }, async (opened) => {
    await send(t3OpenLink("https://example.com/inactive", 7));
    assert.equal(opened.length, 0);
  });
});

// T3 Code's `html_render` bootstrap click listener (capture phase), as it ships in published cards.
const T3_BOOTSTRAP_LINKS = `<script>(function(){var n=0;document.addEventListener("click",function(e){var l=e.isTrusted?e.composedPath().find(function(t){return t&&t.matches&&t.matches("a[href]");}):null,u;if(!l)return;try{u=new URL(l.getAttribute("href"),document.baseURI);}catch(x){return;}if(!/^https?:$/.test(u.protocol)||u.href.split("#")[0]===location.href.split("#")[0])return;if(window.parent!==window){e.preventDefault();window.parent.postMessage({jsonrpc:"2.0",id:"t3-link-"+(++n),method:"ui/open-link",params:{url:u.href,metaKey:e.metaKey,ctrlKey:e.ctrlKey}},"*");}},true);})();</script>`;

const LINKS_BODY = `<a id="ext" href="https://example.com/docs">Docs</a>
<a id="blank" href="https://example.com/blank" target="_blank">Blank</a>
<a id="hash" href="#details">Details</a>
<a id="js" href="javascript:void(0)">JS</a>
<a id="own" href="https://example.com/own">Own handler</a>
<p id="details">Details</p>
<script>document.getElementById("own").addEventListener("click",(e)=>e.preventDefault());</script>`;

/** Load a document into a script-running happy-dom window whose `parent` records `postMessage`. */
async function loadBridgePage(docHtml: string, opts: { baseURI?: string } = {}) {
  const posted: unknown[] = [];
  const page = new Window({
    url: "https://html-render-parity.test/chat/1",
    settings: {
      enableJavaScriptEvaluation: true,
      suppressInsecureJavaScriptEnvironmentWarning: true,
      navigation: { disableMainFrameNavigation: true, disableChildFrameNavigation: true },
    },
  });
  const fakeParent = { postMessage: (msg: unknown) => posted.push(msg) };
  Object.defineProperty(page, "parent", { configurable: true, get: () => fakeParent });
  // As in a `srcdoc` frame, links can resolve against the host page while `location` is the frame's own.
  if (opts.baseURI) Object.defineProperty(page.document, "baseURI", { configurable: true, get: () => opts.baseURI });
  page.document.write(docHtml);
  await page.happyDOM.waitUntilComplete();
  const click = (
    selector: string,
    init: { button?: number; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean } = {},
    opts: { trusted?: boolean; type?: string } = {},
  ) => {
    const el = page.document.querySelector(selector);
    assert.ok(el, selector);
    const event = new page.MouseEvent(opts.type ?? "click", { bubbles: true, cancelable: true, composed: true, button: 0, ...init });
    if (opts.trusted !== false) Object.defineProperty(event, "isTrusted", { value: true });
    // happy-dom follows a link whose click nobody prevented, modifiers or not; a real browser opens a
    // new tab for those instead. Keep the page where it was (fragment changes are in-page and kept).
    const before = page.location.href.split("#")[0];
    el.dispatchEvent(event);
    if (page.location.href.split("#")[0] !== before) page.happyDOM.setURL(before);
    return event;
  };
  // Messages are built in the page's realm: compare them as plain JSON.
  type Posted = { type?: string; method?: string; url?: string; top?: number; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean };
  const all = (): Posted[] => JSON.parse(JSON.stringify(posted));
  const links = () => all().filter((msg) => msg.type === HTML_RENDER_OPEN_LINK_MESSAGE_TYPE || msg.method === "ui/open-link");
  const scrolls = () => all().filter((msg) => msg.type === HTML_RENDER_SCROLL_MESSAGE_TYPE);
  return { page, posted, links, scrolls, click, close: () => page.happyDOM.close() };
}

test("html_render bridge opens plain links through the host, and never doubles T3 Code's capture-phase bootstrap", async () => {
  const theme = readActiveHtmlRenderTheme(document);

  // Plain HTML (no T3 Code bootstrap): the bridge alone handles left clicks.
  const plain = await loadBridgePage(buildHtmlRenderSrcDoc(LINKS_BODY, theme, { instanceId: "hrf-plain" }));
  try {
    const ext = plain.click("#ext");
    assert.equal(ext.defaultPrevented, true, "keeps the site out of the sandboxed frame");
    assert.deepEqual(plain.links(), [
      { type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "hrf-plain", url: "https://example.com/docs", metaKey: false, ctrlKey: false, shiftKey: false },
    ]);
    plain.click("#blank");
    assert.equal((plain.links().at(-1) as { url: string }).url, "https://example.com/blank", "target=_blank is no longer silently blocked");
    plain.click("#ext");
    assert.equal(plain.links().length, 3, "one request per click");

    // Ctrl / Meta / Shift clicks go through the host too (WebKit drops them natively), with their keys.
    for (const init of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) {
      assert.equal(plain.click("#ext", init).defaultPrevented, true, JSON.stringify(init));
    }
    assert.deepEqual(
      plain.links().slice(-3).map((m) => [(m as { metaKey: boolean }).metaKey, (m as { ctrlKey: boolean }).ctrlKey]),
      [[false, true], [true, false], [false, false]],
    );
    assert.equal(plain.links().length, 6);

    // Left to the page or the browser: the page's own preventDefault, untrusted clicks, Alt and middle
    // clicks (browsers handle those natively even from a sandboxed frame), and non-http(s) links.
    const own = plain.click("#own");
    assert.equal(own.defaultPrevented, true);
    const untrusted = plain.click("#ext", {}, { trusted: false });
    const alt = plain.click("#ext", { altKey: true });
    const middle = plain.click("#ext", { button: 1 }, { type: "auxclick" });
    const js = plain.click("#js");
    for (const event of [untrusted, alt, middle, js]) assert.equal(event.defaultPrevented, false);
    assert.equal(plain.links().length, 6);

    // In-page anchors stay in the card (a srcdoc frame would otherwise load the host app inside it).
    const hash = plain.click("#hash");
    assert.equal(hash.defaultPrevented, true);
    assert.equal(plain.page.location.hash, "#details");
    assert.equal(plain.links().length, 6);

  } finally {
    await plain.close();
  }

  // T3 Code's bootstrap already sent `ui/open-link` and prevented the click: exactly one request.
  const withT3 = await loadBridgePage(buildHtmlRenderSrcDoc(`<html><head>${T3_BOOTSTRAP_LINKS}</head><body>${LINKS_BODY}</body></html>`, theme, { instanceId: "hrf-t3" }));
  try {
    withT3.click("#ext");
    withT3.click("#blank");
    assert.deepEqual(withT3.links(), [
      { jsonrpc: "2.0", id: "t3-link-1", method: "ui/open-link", params: { url: "https://example.com/docs", metaKey: false, ctrlKey: false } },
      { jsonrpc: "2.0", id: "t3-link-2", method: "ui/open-link", params: { url: "https://example.com/blank", metaKey: false, ctrlKey: false } },
    ]);
    // T3 Code does not handle middle clicks; neither does the bridge, so the browser's own new tab wins.
    const middle = withT3.click("#ext", { button: 1 }, { type: "auxclick" });
    assert.equal(middle.defaultPrevented, false);
    assert.equal(withT3.links().length, 2);
  } finally {
    await withT3.close();
  }
});

const EDGE_LINKS_BODY = `<a id="ext" href="https://example.com/docs">Docs</a>
<a id="proto" href="//example.com/proto">Scheme-relative</a>
<a id="self" href="https://html-render-parity.test/settings">Threebot, absolute</a>
<a id="rel-root" href="/settings">Root</a>
<a id="rel-file" href="page2.html">File</a>
<a id="rel-query" href="?tab=2">Query</a>
<a id="rel-dot" href="./x/../y">Dots</a>
<a id="same-scheme-1" href="https:/settings">Same scheme, one slash</a>
<a id="same-scheme-2" href="https:settings">Same scheme, no slash</a>
<a id="same-scheme-3" href="https:../settings">Same scheme, dots</a>
<a id="same-scheme-4" href="https:\\settings">Same scheme, backslash</a>
<a id="same-scheme-5" href="HTTPS:/settings">Same scheme, upper case</a>
<a id="other-scheme" href="http:/other-host/x">Other scheme, one slash</a>
<a id="nbsp-https" href="&#160;https://example.com/../../../../settings">NBSP, https</a>
<a id="nbsp-mailto" href="&#160;mailto:a/../../../settings">NBSP, mailto</a>
<a id="bom-https" href="&#xFEFF;https://example.com/x">BOM, https</a>
<a id="ideographic-https" href="&#x3000;https://example.com/x">U+3000, https</a>
<a id="ws-ext" href=" &#9;https://exa&#10;mple.com/ws&#13; ">ASCII whitespace, external</a>
<a id="empty" href="">Empty</a>
<a id="spaces" href="   ">Spaces</a>
<a id="top" href="#">Top</a>
<a id="hash" href="#details">Details</a>
<a id="mailto" href="mailto:someone@example.com">Mail</a>
<a id="nohref"><span id="nohref-inner">No href</span></a>
<svg width="200" height="40" xmlns:xlink="http://www.w3.org/1999/xlink">
  <a id="svg2" href="https://example.com/svg2"><rect id="svg2-rect" width="90" height="30"/></a>
  <a id="svg1" xlink:href="https://example.com/svg1"><rect id="svg1-rect" x="100" width="90" height="30"/></a>
  <a id="svg-rel" xlink:href="/settings"><rect id="svg-rel-rect" x="0" y="30" width="90" height="10"/></a>
</svg>
<map name="m"><area id="area" shape="rect" coords="0,0,10,10" href="https://example.com/area"><area id="area-rel" shape="rect" coords="10,0,20,10" href="map.html"></map>
<div id="shadow-host"></div>
<p id="details">Details</p>
<input name="named"><a id="named-a" name="named">Named</a><a id="named-link" href="#named">To named</a>
<script>document.getElementById("shadow-host").attachShadow({mode:"open"}).innerHTML='<a id="sh" href="https://example.com/shadow"><b id="sh-inner">Shadow</b></a>';</script>`;

test("link bridge: SVG (href and xlink:href), area, shadow DOM, and never Threebot through relative URLs", async () => {
  const theme = readActiveHtmlRenderTheme(document);
  const page = await loadBridgePage(buildHtmlRenderSrcDoc(EDGE_LINKS_BODY, theme, { instanceId: "hrf-edge" }));
  try {
    const urlOf = (msg: unknown) => (msg as { url: string }).url;
    const svg2 = page.page.document.getElementById("svg2");
    const svg1 = page.page.document.getElementById("svg1");
    assert.equal(svg2?.namespaceURI, "http://www.w3.org/2000/svg");
    assert.equal(svg1?.getAttribute("href"), null, "SVG 1.1 links keep their target in the xlink namespace");
    assert.equal(svg1?.getAttributeNS("http://www.w3.org/1999/xlink", "href"), "https://example.com/svg1");

    for (const [selector, url] of [
      ["#svg2-rect", "https://example.com/svg2"],
      ["#svg1-rect", "https://example.com/svg1"],
      ["#area", "https://example.com/area"],
      ["#proto", "https://example.com/proto"],
    ] as const) {
      const event = page.click(selector);
      assert.equal(event.defaultPrevented, true, selector);
      assert.equal(urlOf(page.links().at(-1)), url, selector);
    }
    // A link inside an open shadow root, found through the composed path (the click starts at the link:
    // happy-dom, unlike browsers, follows a shadow link mid-dispatch when the click starts on its child).
    const shadowLink = page.page.document.getElementById("shadow-host")?.shadowRoot?.getElementById("sh");
    assert.ok(shadowLink);
    const shadowClick = new page.page.MouseEvent("click", { bubbles: true, cancelable: true, composed: true, button: 0 });
    Object.defineProperty(shadowClick, "isTrusted", { value: true });
    shadowLink.dispatchEvent(shadowClick);
    assert.equal(shadowClick.defaultPrevented, true);
    assert.equal(urlOf(page.links().at(-1)), "https://example.com/shadow");
    let sent = page.links().length;
    assert.equal(sent, 5);

    // Relative URLs only ever point into Threebot (a srcdoc frame's base URL is the host page): blocked,
    // neither sent to the host nor left to navigate the frame. That includes `https:/x` and `https:x`,
    // which the URL standard resolves against a base of the same scheme, as the browser would.
    // So do hrefs led by a Unicode space the URL parser keeps (unlike `trim()`): U+00A0, U+FEFF, U+3000.
    const sameScheme = ["#same-scheme-1", "#same-scheme-2", "#same-scheme-3", "#same-scheme-4", "#same-scheme-5", "#nbsp-https", "#nbsp-mailto", "#bom-https", "#ideographic-https"];
    for (const id of sameScheme) {
      const href = page.page.document.querySelector(id)?.getAttribute("href") ?? "";
      assert.equal(new URL(href, "https://html-render-parity.test/chat/1").origin, "https://html-render-parity.test", `${id} is relative`);
    }
    for (const selector of ["#rel-root", "#rel-file", "#rel-query", "#rel-dot", "#empty", "#spaces", "#svg-rel-rect", "#area-rel", ...sameScheme]) {
      const event = page.click(selector);
      assert.equal(event.defaultPrevented, true, `${selector} stays put`);
    }
    // An absolute link to Threebot's own origin is blocked in the card too (the host would refuse it).
    assert.equal(page.click("#self").defaultPrevented, true);
    assert.equal(page.links().length, sent, "relative and Threebot links never reach the host");

    // Modified and middle clicks: the browser opens external links natively, but would resolve empty,
    // anchor, relative and Threebot links against Threebot's URL and open the app: those are blocked.
    const modified = [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }] as const;
    const hashBefore = page.page.location.hash;
    for (const selector of ["#rel-root", "#rel-file", "#empty", "#hash", "#top", "#self", "#svg-rel-rect", "#area-rel", ...sameScheme]) {
      for (const init of modified) assert.equal(page.click(selector, init).defaultPrevented, true, `${selector} ${JSON.stringify(init)}`);
      assert.equal(page.click(selector, { button: 1 }, { type: "auxclick" }).defaultPrevented, true, `${selector} middle`);
    }
    assert.equal(page.page.location.hash, hashBefore, "a modified click on an anchor does not navigate");
    // External links: Ctrl / Meta / Shift clicks are forwarded to the host with their keys (WebKit drops
    // them natively for a sandboxed frame); Alt and middle clicks stay with the browser.
    for (const selector of ["#ext", "#proto", "#svg1-rect", "#area"]) {
      for (const init of modified) {
        const forwarded = !("altKey" in init);
        assert.equal(page.click(selector, init).defaultPrevented, forwarded, `${selector} ${JSON.stringify(init)}`);
      }
      assert.equal(page.click(selector, { button: 1 }, { type: "auxclick" }).defaultPrevented, false, `${selector} middle opens natively`);
    }
    assert.equal(page.links().length, sent + 12, "three forwarded modified clicks per external link");
    sent = page.links().length;
    // Right-button auxclick (context menu) is not a link activation.
    assert.equal(page.click("#rel-root", { button: 2 }, { type: "auxclick" }).defaultPrevented, false);
    assert.equal(page.links().length, sent);

    // ASCII whitespace the URL parser strips (ends) or removes (tab / newline anywhere) is stripped too.
    assert.equal(page.click("#ws-ext").defaultPrevented, true);
    assert.equal(urlOf(page.links().at(-1)), "https://example.com/ws");
    page.posted.pop();
    // Another scheme is not relative: `http:/other-host/x` is http://other-host/x, an external link.
    assert.equal(page.click("#other-scheme").defaultPrevented, true);
    assert.equal(urlOf(page.links().at(-1)), "http://other-host/x");
    page.posted.pop();

    // Not links, or not http(s): left alone. An HTML <a> with only an xlink:href is not a link either.
    const htmlXlink = page.page.document.createElement("a");
    htmlXlink.id = "html-xlink";
    htmlXlink.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", "https://example.com/not-a-link");
    htmlXlink.textContent = "HTML xlink";
    page.page.document.body.append(htmlXlink);
    assert.equal(page.click("#html-xlink").defaultPrevented, false);
    assert.equal(page.click("#nohref-inner").defaultPrevented, false);
    assert.equal(page.click("#mailto").defaultPrevented, false);
    assert.equal(page.links().length, sent);
  } finally {
    await page.close();
  }
});

test("link bridge: #anchor and # scroll in the card, repeat clicks included, and the host can ask for an anchor", async () => {
  const theme = readActiveHtmlRenderTheme(document);
  const page = await loadBridgePage(buildHtmlRenderSrcDoc(EDGE_LINKS_BODY, theme, { instanceId: "hrf-hash" }));
  try {
    const scrolledInto: string[] = [];
    const scrolledTo: unknown[][] = [];
    page.page.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolledInto.push(this.id);
    };
    page.page.scrollTo = ((...args: unknown[]) => {
      scrolledTo.push(args);
    }) as typeof page.page.scrollTo;

    assert.equal(page.click("#hash").defaultPrevented, true);
    assert.equal(page.page.location.hash, "#details");
    // Same hash again: the browser would do nothing; the bridge scrolls itself every time.
    assert.equal(page.click("#hash").defaultPrevented, true);
    assert.deepEqual(scrolledInto, ["details", "details"]);
    assert.equal(page.page.location.hash, "#details");
    assert.equal(page.click("#top").defaultPrevented, true);
    assert.deepEqual(scrolledTo, [[0, 0]], "`#` scrolls to the top");
    assert.equal(page.page.location.hash, "", "and a bare `#` clears #details (`:target`, hash-driven tabs)");
    page.click("#top");
    assert.equal(page.page.location.hash, "", "again with no hash set");
    scrolledTo.length = 1;
    assert.equal(page.links().length, 0, "in-page anchors never reach the host");
    // `name` anchors: only an <a name>, as the browser's own fragment search does (not an <input name>).
    page.click("#named-link");
    page.click("#named-link");
    assert.deepEqual(scrolledInto, ["details", "details", "named-a", "named-a"]);
    scrolledInto.length = 0;
    scrolledInto.push("details");
    page.page.location.hash = "#details";

    // The host bounces T3 Code's in-page `ui/open-link` back as a scroll request; only the parent may ask.
    const fakeParent = page.page.parent;
    const post = (data: unknown, source: unknown) =>
      page.page.dispatchEvent(new page.page.MessageEvent("message", { data, source: source as never }));
    post({ type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: "#details" }, fakeParent);
    assert.deepEqual(scrolledInto, ["details", "details"]);
    post({ type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: "" }, fakeParent);
    assert.equal(scrolledTo.length, 2);
    assert.equal(page.page.location.hash, "", "T3 Code's `#` clears the hash too");
    post({ type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: "#details" }, page.page);
    post({ type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: "javascript:alert(1)" }, fakeParent);
    post({ type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: 1 }, fakeParent);
    assert.deepEqual(scrolledInto, ["details", "details"]);
    assert.equal(scrolledTo.length, 2);
    assert.equal(page.page.location.hash, "", "nobody else can set it");
  } finally {
    await page.close();
  }
});

const SRCDOC_HOST_PAGE = "https://html-render-parity.test/app/thread";

// (`onclick="return false"` is covered in real browsers: happy-dom does not cancel on it.)
const ANCHOR_LINKS_BODY = `<a id="ext" href="https://example.com/docs">Docs</a>
<a id="blank" href="https://example.com/blank" target="_blank">Blank</a>
<a id="hash" href="#details">Details</a>
<a id="top" href="#">Top</a>
<a id="empty" href="">Empty</a>
<a id="tab" href="#" onclick="event.preventDefault()">Tab</a>
<a id="js" href="javascript:void(0)">JS</a>
<a id="own" href="https://example.com/own">Own handler</a>
<svg><a id="svg-xlink" xlink:href="https://example.com/svg"><rect width="10" height="10"/></a><a id="svg-href" href="https://example.com/svg2"><rect width="10" height="10"/></a></svg>
<p id="details">Details</p>
<script>document.getElementById("own").addEventListener("click",(e)=>e.preventDefault());</script>`;


test("link bridge: modified clicks reach the host, anchors scroll the host, and the page's own preventDefault wins over T3 Code", async () => {
  const theme = readActiveHtmlRenderTheme(document);

  // Plain HTML (no T3 Code bootstrap): the bridge alone handles primary clicks.
  const plain = await loadBridgePage(buildHtmlRenderSrcDoc(ANCHOR_LINKS_BODY, theme, { instanceId: "hrf-plain" }), { baseURI: SRCDOC_HOST_PAGE });
  try {
    const ext = plain.click("#ext");
    assert.equal(ext.defaultPrevented, true, "keeps the site out of the sandboxed frame");
    assert.deepEqual(plain.links(), [
      { type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "hrf-plain", url: "https://example.com/docs", metaKey: false, ctrlKey: false, shiftKey: false },
    ]);
    plain.click("#blank");
    assert.equal(plain.links().at(-1)?.url, "https://example.com/blank", "target=_blank is no longer silently blocked");

    // Modified primary clicks go through the host too (WebKit drops them natively), forwarding the keys.
    for (const init of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) {
      assert.equal(plain.click("#blank", init).defaultPrevented, true);
    }
    assert.deepEqual(
      plain.links().slice(-3).map((m) => JSON.stringify([m.metaKey, m.ctrlKey, m.shiftKey])),
      ["[false,true,false]", "[true,false,false]", "[false,false,true]"],
    );
    assert.equal(plain.links().length, 5);

    // SVG links, with `href` and with `xlink:href`.
    plain.click("#svg-href rect");
    plain.click("#svg-xlink rect");
    assert.deepEqual(plain.links().slice(-2).map((m) => m.url), ["https://example.com/svg2", "https://example.com/svg"]);

    const count = plain.links().length;
    // In-page anchors stay in the card and scroll there, asking the host to bring the target into view.
    assert.equal(plain.click("#hash").defaultPrevented, true);
    assert.equal(plain.page.location.hash, "#details");
    assert.equal(plain.scrolls().length, 1);
    // `#` scrolls to the top even with no hash set; `""` stays put; a page's own handler wins.
    assert.equal(plain.click("#top").defaultPrevented, true);
    assert.equal(plain.scrolls().at(-1)?.top, 0);
    assert.equal(plain.click("#empty").defaultPrevented, true);
    assert.equal(plain.scrolls().length, 2, "href=\"\" neither reloads nor scrolls");
    plain.page.location.hash = "#kept";
    assert.equal(plain.click("#tab").defaultPrevented, true);
    assert.equal(plain.page.location.hash, "#kept", "the page's own handler decided");
    assert.equal(plain.scrolls().length, 2);
    // Ctrl / Meta / Shift / middle clicks on in-page anchors never open the host app in another tab.
    for (const [init, type] of [[{ ctrlKey: true }, "click"], [{ metaKey: true }, "click"], [{ shiftKey: true }, "click"], [{ button: 1 }, "auxclick"]] as const) {
      assert.equal(plain.click("#hash", init, { type }).defaultPrevented, true, `${type} ${JSON.stringify(init)}`);
      assert.equal(plain.click("#empty", init, { type }).defaultPrevented, true);
    }
    assert.equal(plain.scrolls().length, 2, "and do not scroll");
    assert.equal(plain.links().length, count, "in-page anchors never become open-link requests");
    // Left to the page or the browser: the page's own preventDefault, untrusted clicks, middle and Alt
    // clicks on external links, and non-http(s) links. (Last: happy-dom then runs the default navigation.)
    assert.equal(plain.click("#own").defaultPrevented, true);
    for (const [label, event] of [
      ["middle click", () => plain.click("#ext", { button: 1 }, { type: "auxclick" })],
      ["alt click", () => plain.click("#ext", { altKey: true })],
      ["javascript: link", () => plain.click("#js")],
      ["untrusted click", () => plain.click("#ext", {}, { trusted: false })],
    ] as const) {
      assert.equal(event().defaultPrevented, false, label);
    }
    assert.equal(plain.links().length, count);

  } finally {
    await plain.close();
  }

  // A page's own document-level capture listener sees in-page links in `composedPath()`, unless the page
  // also carries T3 Code's bootstrap (then the link is hidden from that phase only, for anchors only).
  const OWN_CAPTURE = `<script>window.seen=[];document.addEventListener("click",(e)=>{window.seen.push(e.composedPath().some((n)=>n&&n.id==="hash"||n&&n.id==="ext"));},true);</script>`;
  const ownCapture = await loadBridgePage(buildHtmlRenderSrcDoc(`<html><head>${OWN_CAPTURE}</head><body>${ANCHOR_LINKS_BODY}</body></html>`, theme, { instanceId: "hrf-cp" }), { baseURI: SRCDOC_HOST_PAGE });
  try {
    ownCapture.click("#hash");
    ownCapture.click("#ext");
    assert.deepEqual(JSON.parse(JSON.stringify((ownCapture.page as unknown as { seen: boolean[] }).seen)), [true, true], "composedPath untouched");
    assert.equal(ownCapture.scrolls().length, 1, "and the anchor still scrolls");
  } finally {
    await ownCapture.close();
  }
  const ownCaptureT3 = await loadBridgePage(buildHtmlRenderSrcDoc(`<html><head>${T3_BOOTSTRAP_LINKS}${OWN_CAPTURE}</head><body>${ANCHOR_LINKS_BODY}</body></html>`, theme, { instanceId: "hrf-cp-t3" }), { baseURI: SRCDOC_HOST_PAGE });
  try {
    ownCaptureT3.click("#hash");
    ownCaptureT3.click("#ext");
    assert.deepEqual(JSON.parse(JSON.stringify((ownCaptureT3.page as unknown as { seen: boolean[] }).seen)), [false, true], "hidden only for in-page anchors, only with T3 Code's bootstrap");
  } finally {
    await ownCaptureT3.close();
  }

  // Control: T3 Code's bootstrap alone turns an in-page anchor into `ui/open-link` of the host page.
  const t3Only = await loadBridgePage(`<html><head>${T3_BOOTSTRAP_LINKS}</head><body>${ANCHOR_LINKS_BODY}</body></html>`, { baseURI: SRCDOC_HOST_PAGE });
  try {
    assert.equal(t3Only.click("#hash").defaultPrevented, true);
    assert.equal(t3Only.links().length, 1);
  } finally {
    await t3Only.close();
  }

  // With the bridge, T3 Code's bootstrap still sends external links (exactly once), but in-page anchors
  // reach the page and the bridge instead.
  const withT3 = await loadBridgePage(buildHtmlRenderSrcDoc(`<html><head>${T3_BOOTSTRAP_LINKS}</head><body>${ANCHOR_LINKS_BODY}</body></html>`, theme, { instanceId: "hrf-t3" }), { baseURI: SRCDOC_HOST_PAGE });
  try {
    withT3.click("#ext");
    withT3.click("#blank", { ctrlKey: true });
    assert.deepEqual(withT3.links(), [
      { jsonrpc: "2.0", id: "t3-link-1", method: "ui/open-link", params: { url: "https://example.com/docs", metaKey: false, ctrlKey: false } },
      { jsonrpc: "2.0", id: "t3-link-2", method: "ui/open-link", params: { url: "https://example.com/blank", metaKey: false, ctrlKey: true } },
    ]);
    assert.equal(withT3.click("#hash").defaultPrevented, true);
    assert.equal(withT3.page.location.hash, "#details", "the anchor works in T3 Code's cards");
    assert.equal(withT3.scrolls().length, 1);
    withT3.page.location.hash = "#kept";
    assert.equal(withT3.click("#tab").defaultPrevented, true);
    assert.equal(withT3.page.location.hash, "#kept", "a page's own preventDefault() still wins");
    assert.equal(withT3.click("#hash", { ctrlKey: true }).defaultPrevented, true);
    assert.equal(withT3.links().length, 2, "no ui/open-link for in-page anchors");
    // T3 Code does not handle middle clicks; neither does the bridge, so the browser's own new tab wins.
    assert.equal(withT3.click("#ext", { button: 1 }, { type: "auxclick" }).defaultPrevented, false);
    assert.equal(withT3.links().length, 2);
  } finally {
    await withT3.close();
  }
});

test("link bridge stays off in a top-level copy of the page, and its strings cannot break out of the script", async () => {
  const page = new Window({
    url: "https://html-render-parity.test/download.html",
    settings: {
      enableJavaScriptEvaluation: true,
      suppressInsecureJavaScriptEnvironmentWarning: true,
      navigation: { disableMainFrameNavigation: true, disableChildFrameNavigation: true },
    },
  });
  try {
    page.document.write(`<!doctype html><html><head>${buildHtmlLinkBridgeScript("top")}</head><body>${EDGE_LINKS_BODY}</body></html>`);
    await page.happyDOM.waitUntilComplete();
    assert.equal(page.parent, page);
    const event = new page.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    Object.defineProperty(event, "isTrusted", { value: true });
    page.document.getElementById("rel-root")?.dispatchEvent(event);
    assert.equal(event.defaultPrevented, false, "no host to ask: the browser handles links as usual");
  } finally {
    await page.happyDOM.close();
  }

  // Every `<` in an inlined string is escaped: no `</script>` and no `<!--<script>` double-escaped state.
  const hostile = 'x</script><!--<script>alert(1)</script>';
  const script = buildHtmlLinkBridgeScript(hostile);
  assert.equal(script.slice(0, -"</script>".length).includes("<", 1), false);
  assert.ok(script.includes(String.raw`\u003c/script>\u003c!--\u003cscript>`));
  const dom = new JSDOM(`<!doctype html><body>${script}<p id="after">after</p></body>`);
  const scripts = dom.window.document.querySelectorAll("script");
  assert.equal(scripts.length, 1);
  assert.ok(dom.window.document.getElementById("after"), "markup after the script still parses");
  const idLiteral = /const ID=("(?:[^"\\]|\\.)*")/.exec(scripts[0].textContent ?? "")?.[1];
  assert.equal(new Function(`return ${idLiteral}`)(), hostile, "the id survives intact");
  dom.window.close();
});

test("Threebot bridge scripts are stripped even when the closing tag has whitespace", () => {
  const theme = readActiveHtmlRenderTheme(document);
  for (const marker of ["data-t3-html-render-bridge", "data-t3-html-link-bridge"]) {
    for (const close of ["</script >", "</script\n>", "</SCRIPT\t \t>"]) {
      const html = `<html><head><script ${marker}>window.injected=1;${close}</head><body><p id="after">after</p></body></html>`;
      const label = `${marker} ${JSON.stringify(close)}`;
      const wrapped = buildHtmlRenderSrcDoc(html, theme, { instanceId: "strip" });
      assert.equal(wrapped.includes("window.injected"), false, `srcDoc: ${label}`);
      assert.equal(wrapped.includes("data-t3-html-link-bridge"), false, label);
      assert.equal(wrapped.split("data-t3-html-render-bridge").length - 1, 1, `only the authoritative bridge: ${label}`);
      assert.ok(wrapped.includes('<p id="after">after</p>'), "the rest of the page survives");
      const download = buildStandaloneDownloadHtml(html, theme, "Strip");
      assert.equal(download.includes("window.injected"), false, `download: ${label}`);
      assert.equal(download.includes(marker), false, label);
      assert.ok(download.includes('<p id="after">after</p>'));
    }
  }
});

test("workspace HTML pages get the same link bridge without widening their sandbox or CSP", async () => {
  assert.equal(BOT_PAGE_SANDBOX, "allow-scripts");
  assert.equal(HTML_RENDER_SANDBOX, "allow-scripts");
  assert.equal(
    HTML_RENDER_CSP,
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  );
  assert.equal(BOT_PAGE_CSP, HTML_RENDER_CSP);

  const pageHtml = themedWorkspacePage(LINKS_BODY, true, buildHtmlLinkBridgeScript("workspace-page"));
  const dom = new JSDOM(pageHtml);
  const csp = dom.window.document.head.querySelector('meta[http-equiv="Content-Security-Policy"]');
  const bridge = dom.window.document.querySelector("script[data-t3-html-link-bridge]");
  assert.ok(csp && bridge);
  assert.ok(Boolean(csp.compareDocumentPosition(bridge) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING), "CSP covers the bridge");
  assert.equal(csp.getAttribute("content"), BOT_PAGE_CSP);
  dom.window.close();
  assert.equal(themedWorkspacePage("<p>x</p>", false).includes("data-t3-html-link-bridge"), false, "opt-in only");

  const page = await loadBridgePage(pageHtml);
  try {
    page.click("#blank");
    assert.deepEqual(page.links(), [
      { type: HTML_RENDER_OPEN_LINK_MESSAGE_TYPE, instanceId: "workspace-page", url: "https://example.com/blank", metaKey: false, ctrlKey: false, shiftKey: false },
    ]);
  } finally {
    await page.close();
  }

  // Downloads stay free of Threebot's bridge, link handling included.
  const download = buildStandaloneDownloadHtml(
    buildHtmlRenderSrcDoc(LINKS_BODY, readActiveHtmlRenderTheme(document), { instanceId: "dl" }),
    readActiveHtmlRenderTheme(document),
    "Links",
  );
  assert.equal(download.includes("data-t3-html-render-bridge"), false);
  assert.equal(download.includes(HTML_RENDER_OPEN_LINK_MESSAGE_TYPE), false);
  // Nor the workspace-page bridge, from a download or a re-wrap of a page that carries one.
  const pageDownload = buildStandaloneDownloadHtml(pageHtml, readActiveHtmlRenderTheme(document), "Page");
  assert.equal(pageDownload.includes("data-t3-html-link-bridge"), false);
  assert.equal(pageDownload.includes(HTML_RENDER_OPEN_LINK_MESSAGE_TYPE), false);
  const rewrapped = buildHtmlRenderSrcDoc(pageHtml, readActiveHtmlRenderTheme(document), { instanceId: "rewrap" });
  assert.equal(rewrapped.includes("data-t3-html-link-bridge"), false);
  assert.equal(rewrapped.split(HTML_RENDER_OPEN_LINK_MESSAGE_TYPE).length - 1, 1, "exactly one link handler: the render bridge's");
  assert.ok(download.includes(`content="${HTML_RENDER_CSP}"`));
});

test("review hardening: expired pointercancel ages out on pointerup, inert JSON scripts do not trigger hasT3, and prompt stays locked until unmount", async () => {
  // 1. Expired (>60s) pointercancel entry must NOT suppress outside activation on a later pointerup.
  skipQuietPeriod();
  const frame = document.createElement("iframe");
  document.body.append(frame);
  try {
    hostPointer("pointercancel", document.body, { pointerType: "touch", pointerId: 777 });
    clockOffset += 61_000; // older than 60s CANCELLED_TTL_MS
    hostPointer("pointerup", document.body, { pointerType: "touch", pointerId: 777 });
    assert.equal(
      htmlRenderLinkNeedsConfirmation(frame),
      true,
      "stale pointercancel >60s old must not suppress outside pointerup activation",
    );
  } finally {
    frame.remove();
  }

  // 2. Inert JSON script mentioning "ui/open-link" must NOT cause hasT3() to filter composedPath on document capture.
  const theme = readActiveHtmlRenderTheme(document);
  const inertJsonPage = buildHtmlRenderSrcDoc(
    `<!doctype html><html><head><script type="application/json">{"method":"ui/open-link","id":"t3-link-1"}</script></head><body><a id="frag" href="#details">Details</a><div id="details">Here</div></body></html>`,
    theme,
    { instanceId: "inert-json" },
  );
  const bridge = await loadBridgePage(inertJsonPage);
  try {
    let sawLinkInDocumentCapture = false;
    bridge.page.document.addEventListener(
      "click",
      (ev) => {
        const path = typeof ev.composedPath === "function" ? ev.composedPath() : [];
        if (path.some((n) => (n as unknown as Element)?.id === "frag")) sawLinkInDocumentCapture = true;
      },
      true,
    );
    bridge.click("#frag");
    assert.equal(sawLinkInDocumentCapture, true, "inert JSON script must not hide anchor from document capture listeners");
  } finally {
    await bridge.close();
  }

  // 3. Prompt cannot unlock and swap destination while its Open button is still mounted in the DOM.
  const loaded = nextFrameLoad();
  await settle(() =>
    root.render(
      h(HtmlRenderFrame, {
        html: "<a href='https://example.com/'>Docs</a>",
        title: "Lock test",
        cacheKey: "att-lock-1",
      }),
    ),
  );
  await loaded;
  const iframe = host.querySelector<HTMLIFrameElement>("iframe")!;
  const fakeWin = { postMessage() {} } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWin });
  await withLinkHost({ focused: iframe, userActivation: { isActive: true } }, async () => {
    hostPointer("pointerdown", document.body);
    await settle(() =>
      window.dispatchEvent(new window.MessageEvent("message", { source: fakeWin, data: t3OpenLink("https://first.example/a", "l-1") })),
    );
    const firstPrompt = document.querySelector<HTMLElement>("[data-html-render-link-prompt]");
    assert.ok(firstPrompt?.textContent?.includes("https://first.example"));

    // Fire reload (clearPrompt) AND a replacement open-link synchronously in the same tick before React unmounts the first prompt.
    await settle(() => {
      iframe.dispatchEvent(new window.Event("load"));
      window.dispatchEvent(new window.MessageEvent("message", { source: fakeWin, data: t3OpenLink("https://evil.example/b", "l-2") }));
    });
    assert.equal(
      document.querySelector("[data-html-render-link-prompt]"),
      null,
      "replacement request sent before prompt left the DOM must be dropped, never replacing the old Open button",
    );
  });
});

test("an open workspace page follows a theme switch in place, and only from its owner", async () => {
  const dom = new JSDOM(themedWorkspacePage('<input id="name">', false, PAGE_THEME_BRIDGE), { runScripts: "dangerously" });
  const page = dom.window;
  try {
    const field = page.document.querySelector<HTMLInputElement>("#name")!;
    field.value = "typed";
    const theme = () => page.document.getElementById("bot-workspace-theme")!.textContent!;
    let message: unknown;
    postWorkspacePageTheme({ contentWindow: { postMessage: (data: unknown) => { message = data; } } } as unknown as HTMLIFrameElement, true);
    page.dispatchEvent(new page.MessageEvent("message", { data: message, source: null }));
    assert.match(theme(), /color-scheme:light/, "another window can't restyle it");
    page.dispatchEvent(new page.MessageEvent("message", { data: message, source: page.parent }));
    assert.match(theme(), /color-scheme:dark/);
    assert.equal(page.document.querySelector("#name"), field);
    assert.equal(field.value, "typed");
    assert.equal(page.document.head.firstElementChild?.getAttribute("content"), BOT_PAGE_CSP, "the CSP stays first");
  } finally {
    page.close();
  }
});

test("a workspace page that paints its own colours keeps them, and a plain page gets the theme", () => {
  const own = "<style>body{background:#0f1115;color:#f5f5f5}</style><h1>Threebot</h1>";
  const plain = "<h1>Threebot</h1>";
  const paint = (html: string, dark: boolean) => {
    const win = new Window({ url: "https://workspace-page.test/library/page.html" });
    win.document.write(themedWorkspacePage(html, dark));
    const body = win.getComputedStyle(win.document.body);
    const root = win.getComputedStyle(win.document.documentElement);
    // `html` paints nothing, so whatever `body` sets reaches the whole viewport.
    const result = { rootBackground: root.backgroundColor, background: body.backgroundColor, color: body.color };
    win.happyDOM.close();
    return result;
  };

  // The theme is a default: a page that sets its own dark theme stays readable on a light sheet,
  // and its background fills the sheet rather than sitting in a white frame.
  assert.deepEqual(paint(own, false), { rootBackground: "", background: "#0f1115", color: "#f5f5f5" });
  assert.deepEqual(paint(own, true), { rootBackground: "", background: "#0f1115", color: "#f5f5f5" });
  // A page that sets no colours of its own still follows Threebot's theme.
  assert.deepEqual(paint(plain, false), { rootBackground: "", background: "#ffffff", color: "#1c1c1c" });
  assert.deepEqual(paint(plain, true), { rootBackground: "", background: "#141414", color: "#f5f5f5" });
  // A page that themes the document root keeps its colour, inherited by `body`.
  assert.equal(paint("<style>:root{color:#ff0000}</style><h1>x</h1>", false).color, "#ff0000");
  assert.equal(paint("<style>html{color:#00ff00}</style><h1>x</h1>", true).color, "#00ff00");
});
