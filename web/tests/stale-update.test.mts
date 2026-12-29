import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import {
  STALE_UPDATE_DISMISSED_KEY,
  STALE_UPDATE_THRESHOLD,
  dismissStaleVersion,
  isStaleUpdate,
  isStaleVersionDismissed,
  readDismissedStaleVersion,
  releasesBehind,
} from "../src/lib/staleUpdate.ts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};

const window = domWindow(new Window({ url: "https://stale-update.test", width: 1200, height: 800 }));
for (const key of [
  "window", "document", "navigator", "HTMLElement", "Element", "Node", "Event",
  "MouseEvent", "KeyboardEvent", "StorageEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "stale-update-test-entry",
    resolveId: (id) => id.endsWith("virtual:stale-update") ? "\0stale-update" : undefined,
    load: (id) => id === "\0stale-update" ? `
      export { createElement as h, act } from "react";
      export { createRoot } from "react-dom/client";
      export { StaleUpdateBanner } from ${JSON.stringify(`${src}components/StaleUpdateBanner.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};` : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:stale-update", write: false },
});

const dir = await mkdtemp(join(tmpdir(), "bot-stale-update-"));
const entryFile = join(dir, "entry.mjs");
await writeFile(entryFile, entryChunk(bundle).code);
const { h, act, createRoot, StaleUpdateBanner, useApp } = await import(pathToFileURL(entryFile).href);

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  localStorage.clear();
  useApp.setState({ dialog: null, settingsPane: "general" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  globalThis.fetch = originalFetch;
});

const settle = () => act(async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
});

function mockSystem(overrides: Record<string, unknown>) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/system")) {
      return Response.json({
        version: "0.1.35",
        installed: true,
        service: true,
        installKind: "runtime",
        canUpdate: true,
        canAutoUpdate: true,
        updateAvailable: true,
        latest: {
          version: "0.1.56",
          url: "https://github.com/swk-tools/threebot/releases/tag/v0.1.56",
          notes: "",
          publishedAt: "2026-12-14T00:00:00Z",
        },
        current: null,
        error: null,
        checkedAt: new Date().toISOString(),
        auto: true,
        waiting: null,
        notice: null,
        ...overrides,
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

test("releasesBehind handles patch counts, minor/major bumps, prereleases, and invalid versions", () => {
  assert.equal(STALE_UPDATE_THRESHOLD, 5);
  assert.equal(releasesBehind("0.1.35", "0.1.56"), 21);
  assert.equal(releasesBehind("v0.1.51", "v0.1.56"), 5);
  assert.equal(releasesBehind("0.1.52", "0.1.56"), 4);
  assert.equal(releasesBehind("0.1.56", "0.1.56"), 0);
  assert.equal(releasesBehind("0.1.57", "0.1.56"), 0);

  // Minor and major bumps always count as stale (Infinity).
  assert.equal(releasesBehind("0.1.55", "0.2.0"), Number.POSITIVE_INFINITY);
  assert.equal(releasesBehind("0.9.9", "1.0.0"), Number.POSITIVE_INFINITY);
  assert.equal(releasesBehind("0.2.0", "0.1.55"), 0);
  assert.equal(releasesBehind("1.0.0", "0.9.9"), 0);

  // Prerelease suffixes: a newer nightly is never treated as stale relative to an older stable,
  // and a prerelease target precedes its final patch release by 1.
  assert.equal(releasesBehind("0.1.56-nightly.20261214.1", "0.1.55"), 0);
  assert.equal(releasesBehind("0.1.56-nightly.20261214.1", "0.1.56"), 0);
  assert.equal(releasesBehind("0.2.0-nightly.20261214.1", "0.1.55"), 0);
  assert.equal(releasesBehind("0.1.50-nightly.20261210.1", "0.1.56"), 6);
  assert.equal(releasesBehind("0.1.55", "0.1.56-nightly.20261214.1"), 0);
  assert.equal(releasesBehind("0.1.50", "0.1.55-nightly.20261214.1"), 4);
  assert.equal(releasesBehind("0.1.50", "0.1.56-nightly.20261214.1"), 5);

  // Invalid / missing strings fail closed to 0.
  assert.equal(releasesBehind("", "0.1.56"), 0);
  assert.equal(releasesBehind("not-a-version", "0.1.56"), 0);
  assert.equal(releasesBehind("0.1.35", null), 0);

  assert.equal(isStaleUpdate("0.1.51", "0.1.56"), true);
  assert.equal(isStaleUpdate("0.1.52", "0.1.56"), false);
  assert.equal(isStaleUpdate("0.1.55", "0.2.0"), true);
  assert.equal(isStaleUpdate("0.1.56-nightly.20261214.1", "0.1.55"), false);
});

test("dismissal persistence stores and matches target version cleanly", () => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
  };
  assert.equal(readDismissedStaleVersion(storage), null);
  assert.equal(isStaleVersionDismissed("0.1.56", storage), false);

  dismissStaleVersion("v0.1.56", storage);
  assert.equal(map.get(STALE_UPDATE_DISMISSED_KEY), "0.1.56");
  assert.equal(readDismissedStaleVersion(storage), "0.1.56");
  assert.equal(isStaleVersionDismissed("0.1.56", storage), true);
  assert.equal(isStaleVersionDismissed("0.1.57", storage), false);
});

test("StaleUpdateBanner stays hidden when fewer than 5 releases behind or updateAvailable is false", async () => {
  mockSystem({ version: "0.1.52" });
  await act(async () => root.render(h(StaleUpdateBanner, {})));
  await settle();
  assert.equal(host.querySelector("[data-stale-update-banner]"), null);

  await act(async () => root.unmount());
  host.replaceChildren();
  root = createRoot(host);

  mockSystem({ version: "0.1.35", updateAvailable: false });
  await act(async () => root.render(h(StaleUpdateBanner, {})));
  await settle();
  assert.equal(host.querySelector("[data-stale-update-banner]"), null);
});

test("StaleUpdateBanner renders for 5+ releases behind, opens Settings -> Updates, and persists dismissal per target version", async () => {
  mockSystem({ version: "0.1.35" });
  await act(async () => root.render(h(StaleUpdateBanner, {})));
  await settle();

  const banner = host.querySelector<HTMLElement>('[data-stale-update-banner="0.1.56"]');
  assert.ok(banner, "stale banner should render when 21 versions behind");
  assert.match(banner.textContent ?? "", /Threebot v0\.1\.56 is out \(21 updates behind\)/);

  const updateBtn = [...banner.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Update");
  assert.ok(updateBtn, "installable build should render Update action");
  await act(async () => updateBtn.click());
  assert.equal(useApp.getState().dialog, "settings");
  assert.equal(useApp.getState().settingsPane, "updates");

  const dismissBtn = banner.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
  assert.ok(dismissBtn, "banner should render Dismiss button");
  await act(async () => dismissBtn.click());
  assert.equal(host.querySelector("[data-stale-update-banner]"), null, "banner hides immediately on dismiss");
  assert.equal(localStorage.getItem(STALE_UPDATE_DISMISSED_KEY), "0.1.56");

  // Remounting for the same target version keeps it hidden.
  await act(async () => root.unmount());
  host.replaceChildren();
  root = createRoot(host);
  await act(async () => root.render(h(StaleUpdateBanner, {})));
  await settle();
  assert.equal(host.querySelector("[data-stale-update-banner]"), null, "stays dismissed for 0.1.56");

  // When a newer version arrives, the banner reappears.
  await act(async () => root.unmount());
  host.replaceChildren();
  root = createRoot(host);
  mockSystem({
    version: "0.1.35",
    latest: { version: "0.1.57", url: "https://example.test/v0.1.57", notes: "", publishedAt: "2026-12-15T00:00:00Z" },
  });
  await act(async () => root.render(h(StaleUpdateBanner, {})));
  await settle();
  assert.ok(host.querySelector('[data-stale-update-banner="0.1.57"]'), "reappears when a newer target arrives");
});

test("StaleUpdateBanner shows How to update for source checkouts and Newer Threebot copy for minor/major bumps", async () => {
  mockSystem({
    version: "0.1.55",
    installed: false,
    service: false,
    installKind: "source",
    canUpdate: false,
    canAutoUpdate: false,
    latest: { version: "0.2.0", url: "https://example.test/v0.2.0", notes: "", publishedAt: "2026-12-20T00:00:00Z" },
  });
  await act(async () => root.render(h(StaleUpdateBanner, {})));
  await settle();

  const banner = host.querySelector<HTMLElement>('[data-stale-update-banner="0.2.0"]');
  assert.ok(banner, "banner should render for minor version jump");
  assert.match(banner.textContent ?? "", /Newer Threebot available \(v0\.2\.0\)/);
  const howBtn = [...banner.querySelectorAll("button")].find((b) => b.textContent?.trim() === "How to update");
  assert.ok(howBtn, "non-installable build should render How to update action");
  await act(async () => howBtn.click());
  assert.equal(useApp.getState().dialog, "settings");
  assert.equal(useApp.getState().settingsPane, "updates");

  // Suppressed prop hides the banner (e.g. during first-run wizard).
  await act(async () => root.render(h(StaleUpdateBanner, { suppressed: true })));
  assert.equal(host.querySelector("[data-stale-update-banner]"), null);
});
