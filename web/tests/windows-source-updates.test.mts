import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};

const window = domWindow(new Window({ url: "https://updates-ui.test", width: 1200, height: 800 }));
for (const key of [
  "window", "document", "navigator", "HTMLElement", "Element", "Node", "Event",
  "MouseEvent", "KeyboardEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame",
  "ResizeObserver", "IntersectionObserver",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "windows-source-updates-test-entry",
    resolveId: (id) => id.endsWith("virtual:windows-source-updates") ? "\0windows-source-updates" : undefined,
    load: (id) => id === "\0windows-source-updates" ? `
      export { createElement as h, act } from "react";
      export { createRoot } from "react-dom/client";
      export { UpdatesPane, safeWindowsInstallerUrl } from ${JSON.stringify(`${src}components/RemoteAccess.tsx`)};
      export { Sidebar } from ${JSON.stringify(`${src}components/Sidebar.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};` : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:windows-source-updates", write: false },
});

const dir = await mkdtemp(join(tmpdir(), "bot-win-updates-ui-"));
const entryFile = join(dir, "entry.mjs");
await writeFile(entryFile, entryChunk(bundle).code);
const { h, act, createRoot, UpdatesPane, safeWindowsInstallerUrl, Sidebar, useApp } = await import(pathToFileURL(entryFile).href);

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
  useApp.setState({
    dialog: null,
    settingsPane: "general",
    settings: {
      userName: "Roka",
      theme: "system",
      accent: "bot",
      timezone: "",
      autoReview: true,
      rules: { alwaysAsk: [], allowWithoutAsking: [] },
      sections: [],
      defaultModel: null,
      beta: { projects: false },
    },
    bots: {},
    projects: {},
    threads: {},
    previews: {},
    rooms: {},
    sidebarCompact: false,
    sidebarWidth: 260,
    connection: "open",
  });
  host = document.createElement("main");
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

const latestRelease = {
  version: "0.1.44",
  url: "https://github.com/swk-tools/threebot/releases/tag/v0.1.44",
  notes: "**v0.1.44** · 2 changes from 1 contributor\n\n- **Windows in-app updater.** One-click verified upgrades.\n",
  publishedAt: "2026-12-10T12:00:00Z",
  windowsInstallerUrl: "https://github.com/swk-tools/threebot/releases/download/v0.1.44/Threebot-Setup-0.1.44.exe",
};

test("safeWindowsInstallerUrl enforces canonical HTTPS GitHub release URLs", () => {
  assert.equal(
    safeWindowsInstallerUrl(latestRelease),
    "https://github.com/swk-tools/threebot/releases/download/v0.1.44/Threebot-Setup-0.1.44.exe",
  );
  // Untrusted URL falls back to canonical GitHub release URL for the validated semver.
  assert.equal(
    safeWindowsInstallerUrl({ ...latestRelease, windowsInstallerUrl: "https://evil.example/payload.exe" }),
    "https://github.com/swk-tools/threebot/releases/download/v0.1.44/Threebot-Setup-0.1.44.exe",
  );
  assert.equal(safeWindowsInstallerUrl({ ...latestRelease, version: "../bad" }), null);
});

test("Windows installer UpdatesPane shows one-click Update to vX.Y.Z button, fallback link, and launches verified update", async () => {
  const requests: { url: string; method: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    requests.push({ url, method });
    if (url.startsWith("/api/system/update")) {
      return Response.json({
        started: true,
        version: "0.1.44",
        method: "windows-installer",
        message: "Launching Threebot v0.1.44 installer… Threebot will restart shortly.",
      }, { status: 202 });
    }
    if (url.startsWith("/api/system")) {
      return Response.json({
        version: "0.1.43",
        installed: false,
        service: true,
        installKind: "windows-installer",
        canUpdate: true,
        canAutoUpdate: false,
        latest: latestRelease,
        current: null,
        updateAvailable: true,
        error: null,
        checkedAt: new Date().toISOString(),
        auto: false,
        waiting: null,
        notice: null,
      });
    }
    if (url.startsWith("/api/health")) {
      return Response.json({ ok: true, version: "0.1.43" });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();

  const updateBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Update to v0.1.44");
  assert.ok(updateBtn, "Windows installer should render one-click 'Update to v0.1.44' button");

  const fallbackLink = [...host.querySelectorAll("a")].find((a) => a.textContent?.trim() === "Threebot-Setup-0.1.44.exe");
  assert.ok(fallbackLink, "Windows installer should show fallback download link");
  assert.equal(fallbackLink.getAttribute("href"), latestRelease.windowsInstallerUrl);

  const autoSwitch = host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Automatic updates"]');
  assert.ok(autoSwitch, "Automatic updates switch should render");
  assert.equal(autoSwitch.disabled, true, "Automatic updates switch stays off/disabled for Windows installer");

  // Clicking Update triggers POST /api/system/update and displays the installer launch status.
  await act(async () => updateBtn.click());
  await settle();
  assert.ok(requests.some((r) => r.url === "/api/system/update" && r.method === "POST"));
  assert.match(host.textContent ?? "", /Launching Threebot v0\.1\.44 installer… Threebot will restart shortly\./);
  assert.ok(!requests.some((r) => r.url.startsWith("/api/updates/channel") && r.method === "GET"), "the gateway has no GET /api/updates/channel");
});

test("Source checkout UpdatesPane shows copyable git pull && npm run setup command", async () => {
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => { copied.push(text); } },
  });

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/system")) {
      return Response.json({
        version: "0.1.43",
        installed: false,
        service: false,
        installKind: "source",
        canUpdate: false,
        canAutoUpdate: false,
        latest: latestRelease,
        current: null,
        updateAvailable: true,
        error: null,
        checkedAt: new Date().toISOString(),
        auto: false,
        waiting: null,
        notice: null,
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();

  const code = host.querySelector("code");
  assert.equal(code?.textContent?.trim(), "git pull && npm run setup");
  const copyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Copy update command"]');
  assert.ok(copyBtn, "Source checkout should provide 1-click Copy button");

  await act(async () => copyBtn.click());
  await settle();
  assert.deepEqual(copied, ["git pull && npm run setup"]);
  assert.match(copyBtn.textContent ?? "", /Copied/);
});

const CHANNEL_KEY = "threebot.updateChannel";
const channelRadio = (id: string) => host.querySelector<HTMLButtonElement>(`[role="radio"][data-channel="${id}"]`);
const systemInfo = (overrides: Record<string, unknown>) => ({
  version: "0.1.62",
  installed: true,
  service: true,
  installKind: "runtime",
  canUpdate: true,
  canAutoUpdate: true,
  latest: null,
  current: null,
  updateAvailable: false,
  error: null,
  checkedAt: new Date().toISOString(),
  auto: false,
  waiting: null,
  notice: null,
  ...overrides,
});

/** A gateway like the real one: GET /api/system carries the channel and GET /api/updates/channel is a 404. */
function mockGateway(info: Record<string, unknown>) {
  const requests: { url: string; method: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    requests.push({ url, method });
    if (url.startsWith("/api/system") && method === "GET") return Response.json(systemInfo(info));
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return requests;
}

const fetchedChannelRoute = (requests: { url: string; method: string }[]) =>
  requests.some((r) => r.url.startsWith("/api/updates/channel") && r.method === "GET");

test("a fresh device selects Nightly from GET /api/system and never asks for GET /api/updates/channel", async () => {
  const requests = mockGateway({ version: "0.1.63-nightly.20261220.1", updateChannel: "nightly", channel: "nightly" });

  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();

  assert.equal(channelRadio("nightly")?.getAttribute("aria-checked"), "true");
  assert.equal(channelRadio("stable")?.getAttribute("aria-checked"), "false");
  assert.equal(localStorage.getItem(CHANNEL_KEY), "nightly", "the gateway's channel is remembered on this device");
  assert.ok(requests.some((r) => r.url === "/api/system" && r.method === "GET"));
  assert.equal(fetchedChannelRoute(requests), false);
});

test("a stale Stable choice on this device gives way to the gateway's Nightly channel", async () => {
  localStorage.setItem(CHANNEL_KEY, "stable");
  const requests = mockGateway({ version: "0.1.62", updateChannel: "nightly", channel: "nightly" });

  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();

  assert.equal(channelRadio("nightly")?.getAttribute("aria-checked"), "true");
  assert.equal(localStorage.getItem(CHANNEL_KEY), "nightly");
  assert.equal(fetchedChannelRoute(requests), false);
});

test("an older gateway without a channel falls back to the version, or to this device's choice", async () => {
  mockGateway({ version: "0.1.63-nightly.20261220.1" });
  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();
  assert.equal(channelRadio("nightly")?.getAttribute("aria-checked"), "true", "a nightly build with nothing stored reads as Nightly");
  assert.equal(localStorage.getItem(CHANNEL_KEY), null, "an inferred channel isn't stored");

  await act(async () => root.unmount());
  host.replaceChildren();
  root = createRoot(host);
  localStorage.setItem(CHANNEL_KEY, "stable");
  mockGateway({ version: "0.1.63-nightly.20261220.1" });
  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();
  assert.equal(channelRadio("stable")?.getAttribute("aria-checked"), "true", "a stored choice stands when the gateway reports none");
});

test("switching channel isn't undone by a GET /api/system answer requested before the switch", async () => {
  let serverChannel = "stable";
  let releaseFirst!: () => void;
  const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const requests: { url: string; method: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    requests.push({ url, method });
    if (url === "/api/updates/channel" && method === "PUT") {
      serverChannel = JSON.parse(String(init?.body)).channel;
      return Response.json({ ok: true, channel: serverChannel, updateChannel: serverChannel, version: "0.1.62" });
    }
    if (url.startsWith("/api/system") && method === "GET") {
      // Each answer reflects the channel when it was asked for. The page's first loads (no ?check=1)
      // arrive only after the switch; the re-check the switch makes (?check=1) answers at once.
      const snapshot = serverChannel;
      if (!url.includes("check=1")) await firstHeld;
      return Response.json(systemInfo({ updateChannel: snapshot, channel: snapshot }));
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();
  await act(async () => channelRadio("nightly")!.click());
  await settle();
  assert.equal(channelRadio("nightly")?.getAttribute("aria-checked"), "true");

  await act(async () => releaseFirst());
  await settle();

  assert.equal(requests.filter((r) => r.url === "/api/system?check=1").length, 1, "the switch re-checked updates");
  assert.equal(channelRadio("nightly")?.getAttribute("aria-checked"), "true", "the stale Stable answer is ignored");
  assert.equal(localStorage.getItem(CHANNEL_KEY), "nightly");
  assert.equal(serverChannel, "nightly");
  assert.equal(fetchedChannelRoute(requests), false);
});

/** A promise the test resolves when it wants a held answer to arrive. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const checkNowButton = () => [...host.querySelectorAll<HTMLButtonElement>("button")]
  .find((b) => /^(Check now|Checking…)$/.test(b.textContent ?? ""));
const nightlyRelease = {
  version: "0.1.63-nightly.20261220.1",
  url: "https://github.com/swk-tools/threebot/releases/tag/v0.1.63-nightly.20261220.1",
  notes: "Nightly build",
  publishedAt: "2026-12-20T06:00:00Z",
};
/** What GET /api/system says for a channel: Nightly has a newer build waiting, Stable is up to date. */
const systemFor = (channel: string) => systemInfo(channel === "nightly"
  ? { updateChannel: "nightly", channel: "nightly", latest: nightlyRelease, updateAvailable: true }
  : { updateChannel: "stable", channel: "stable", latest: null, updateAvailable: false });

async function remount() {
  await act(async () => root.unmount());
  host.replaceChildren();
  root = createRoot(host);
}

test("Check now stays off while a channel switch is pending, and a Stable answer from before the switch changes nothing", async () => {
  let serverChannel = "stable";
  // Every GET /api/system asked before the PUT is held: the pane's first check and the other panes' reads.
  const beforePut = deferred();
  let putSeen = false;
  const put = deferred();
  const requests: { url: string; method: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    requests.push({ url, method });
    if (url === "/api/updates/channel" && method === "PUT") {
      putSeen = true;
      await put.promise;
      serverChannel = JSON.parse(String(init?.body)).channel;
      return Response.json({ ok: true, channel: serverChannel });
    }
    if (url.startsWith("/api/system") && method === "GET") {
      const snapshot = serverChannel;
      if (!putSeen) await beforePut.promise;
      return Response.json(systemFor(snapshot));
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();
  await act(async () => channelRadio("nightly")!.click());
  await settle();

  const forcedChecks = () => requests.filter((r) => r.url === "/api/system?check=1").length;
  assert.equal(checkNowButton()?.disabled, true, "Check now is off while the switch is pending");
  await act(async () => checkNowButton()!.click());
  await settle();
  assert.equal(forcedChecks(), 0, "a click on the disabled button starts no check");

  await act(async () => beforePut.resolve());
  await settle();
  assert.equal(channelRadio("nightly")?.getAttribute("aria-checked"), "true", "the Stable answer from before the switch is dropped");
  assert.equal(localStorage.getItem(CHANNEL_KEY), "nightly");
  assert.doesNotMatch(host.textContent ?? "", /Up to date/, "its release details are dropped too");

  await act(async () => put.resolve());
  await settle();
  assert.equal(channelRadio("nightly")?.getAttribute("aria-checked"), "true");
  assert.equal(localStorage.getItem(CHANNEL_KEY), "nightly");
  assert.match(host.textContent ?? "", /Version 0\.1\.63-nightly\.20261220\.1 is available/);
  assert.equal(forcedChecks(), 1, "the switch re-checked once it finished");
});

test("a late first GET /api/system answer can't replace newer Nightly release details", async () => {
  let serverChannel = "stable";
  const beforePut = deferred();
  let putSeen = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/updates/channel" && method === "PUT") {
      putSeen = true;
      serverChannel = JSON.parse(String(init?.body)).channel;
      return Response.json({ ok: true, channel: serverChannel });
    }
    if (url.startsWith("/api/system") && method === "GET") {
      const snapshot = serverChannel;
      if (!putSeen) await beforePut.promise;
      return Response.json(systemFor(snapshot));
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();
  await act(async () => channelRadio("nightly")!.click());
  await settle();
  assert.match(host.textContent ?? "", /Version 0\.1\.63-nightly\.20261220\.1 is available/);

  await act(async () => beforePut.resolve());
  await settle();
  assert.match(host.textContent ?? "", /Version 0\.1\.63-nightly\.20261220\.1 is available/, "the newer Nightly details stay");
  assert.doesNotMatch(host.textContent ?? "", /Up to date/);
  assert.equal(channelRadio("nightly")?.getAttribute("aria-checked"), "true");
  assert.equal(localStorage.getItem(CHANNEL_KEY), "nightly");
  assert.equal(checkNowButton(), undefined, "the Update button shows instead of Check now");
});

test("a late first GET /api/system answer can't clear a failed channel switch's error", async () => {
  const beforePut = deferred();
  let putSeen = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/updates/channel" && method === "PUT") {
      putSeen = true;
      return Response.json({ error: "Couldn't write the config file" }, { status: 500 });
    }
    if (url.startsWith("/api/system") && method === "GET") {
      if (!putSeen) await beforePut.promise;
      return Response.json(systemFor("stable"));
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();
  await act(async () => channelRadio("nightly")!.click());
  await settle();
  const alert = () => host.querySelector('[role="alert"]')?.textContent ?? "";
  assert.equal(alert(), "Couldn't write the config file");
  assert.equal(channelRadio("stable")?.getAttribute("aria-checked"), "true", "the failed switch is rolled back");
  assert.equal(localStorage.getItem(CHANNEL_KEY), "stable");
  assert.match(host.textContent ?? "", /Version 0\.1\.62\. Up to date\./, "the failed switch reloaded the status instead of waiting on the dropped check");

  await act(async () => beforePut.resolve());
  await settle();
  assert.equal(alert(), "Couldn't write the config file", "the late answer leaves the error in place");
  assert.equal(checkNowButton()?.disabled, false, "Check now is back once the switch is over");
});

test("Update stays off while a channel switch is pending, so a late nothing-to-install answer can't undo the failed switch", async () => {
  const put = deferred();
  const startUpdate = deferred();
  const requests: { url: string; method: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    requests.push({ url, method });
    if (url === "/api/updates/channel" && method === "PUT") {
      await put.promise;
      return Response.json({ error: "Couldn't write the config file" }, { status: 500 });
    }
    if (url === "/api/system/update" && method === "POST") {
      await startUpdate.promise;
      return Response.json({ started: false });
    }
    // The gateway always offers the Nightly build, so the pane shows Update instead of Check now.
    if (url.startsWith("/api/system") && method === "GET") return Response.json(systemFor("nightly"));
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();
  await act(async () => channelRadio("stable")!.click());
  await settle();

  const updateButton = () => [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Update");
  assert.equal(updateButton()?.disabled, true, "Update is off while the switch is pending");
  await act(async () => updateButton()!.click());
  await settle();
  assert.equal(requests.filter((r) => r.url === "/api/system/update").length, 0, "a click on the disabled button starts no update");

  await act(async () => put.resolve());
  await settle();
  await act(async () => startUpdate.resolve());
  await settle();
  const alert = () => host.querySelector('[role="alert"]')?.textContent ?? "";
  assert.equal(alert(), "Couldn't write the config file", "the failed switch's error stays");
  assert.equal(channelRadio("nightly")?.getAttribute("aria-checked"), "true", "the failed switch is rolled back");
  assert.equal(localStorage.getItem(CHANNEL_KEY), "nightly");
  assert.equal(updateButton()?.disabled, false, "Update is back once the switch is over");
});

test("a failed switch whose re-check also fails says it couldn't check instead of Checking…", async () => {
  const firstCheck = deferred();
  let putSeen = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/updates/channel" && method === "PUT") {
      putSeen = true;
      return Response.json({ error: "Couldn't write the config file" }, { status: 500 });
    }
    if (url.startsWith("/api/system") && method === "GET") {
      if (!putSeen) { await firstCheck.promise; return Response.json(systemFor("stable")); }
      return Response.json({ error: "Threebot is restarting" }, { status: 503 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();
  assert.match(host.textContent ?? "", /Checking…/, "the first check is still out");
  await act(async () => channelRadio("nightly")!.click());
  await settle();
  await act(async () => firstCheck.resolve());
  await settle();

  assert.equal(host.querySelector('[role="alert"]')?.textContent, "Couldn't write the config file");
  assert.doesNotMatch(host.textContent ?? "", /Checking…/, "nothing is left saying Checking…");
  assert.match(host.textContent ?? "", /Couldn't check for updates\./);
  assert.equal(checkNowButton()?.disabled, false, "Check now can try again");
  assert.equal(channelRadio("stable")?.getAttribute("aria-checked"), "true");
});

test("closing Updates while GET /api/system is in flight leaves this device's channel alone", async () => {
  const held = deferred();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/system") && (init?.method ?? "GET") === "GET") {
      await held.promise;
      return Response.json(systemFor("nightly"));
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();
  await remount();
  await act(async () => held.resolve());
  await settle();
  assert.equal(localStorage.getItem(CHANNEL_KEY), null, "nothing is stored after the pane closed");
});

test("closing Updates while a channel switch is in flight stores nothing more and starts no check", async () => {
  const put = deferred();
  const requests: { url: string; method: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    requests.push({ url, method });
    if (url === "/api/updates/channel" && method === "PUT") {
      await put.promise;
      return Response.json({ error: "Couldn't write the config file" }, { status: 500 });
    }
    if (url.startsWith("/api/system") && method === "GET") return Response.json(systemFor("stable"));
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();
  await act(async () => channelRadio("nightly")!.click());
  await settle();
  assert.equal(localStorage.getItem(CHANNEL_KEY), "nightly", "the pick is stored as soon as it's made");
  const before = requests.length;

  await remount();
  await act(async () => put.resolve());
  await settle();
  assert.equal(localStorage.getItem(CHANNEL_KEY), "nightly", "the failed switch isn't rolled back into storage after the pane closed");
  assert.equal(requests.length, before, "no check starts after the pane closed");
});

test("a malformed updateChannel falls back to channel, and unknown values keep this device's choice", async () => {
  mockGateway({ version: "0.1.62", updateChannel: 42, channel: " Nightly " });
  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();
  assert.equal(channelRadio("nightly")?.getAttribute("aria-checked"), "true", "a valid channel wins over a malformed updateChannel");
  assert.equal(localStorage.getItem(CHANNEL_KEY), "nightly");

  await remount();
  localStorage.setItem(CHANNEL_KEY, "nightly");
  mockGateway({ version: "0.1.62", updateChannel: null, channel: "beta" });
  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();
  assert.equal(channelRadio("nightly")?.getAttribute("aria-checked"), "true", "unknown names don't reset the picker to Stable");
  assert.equal(localStorage.getItem(CHANNEL_KEY), "nightly", "unknown names don't overwrite the stored choice");

  await remount();
  localStorage.clear();
  mockGateway({ version: "0.1.63-nightly.20261220.1", updateChannel: "", channel: "unknown" });
  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();
  assert.equal(channelRadio("nightly")?.getAttribute("aria-checked"), "true", "with nothing stored the version decides");
  assert.equal(localStorage.getItem(CHANNEL_KEY), null);
});

test("Sidebar footer shows quiet update pill for Windows installer and source checkouts linking to Settings -> Updates", async () => {
  // 1. Windows installer footer pill
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/system")) {
      return Response.json({
        version: "0.1.43",
        installed: false,
        service: true,
        installKind: "windows-installer",
        canUpdate: true,
        canAutoUpdate: false,
        latest: latestRelease,
        updateAvailable: true,
        error: null,
        checkedAt: new Date().toISOString(),
        auto: false,
        waiting: null,
        notice: null,
      });
    }
    return Response.json({});
  }) as typeof fetch;

  await act(async () => root.render(h(Sidebar, {})));
  await settle();

  const winPill = host.querySelector<HTMLButtonElement>('button[data-update-kind="windows-installer"]');
  assert.ok(winPill, "Sidebar footer should show subtle Windows update pill");
  assert.equal(winPill.getAttribute("aria-label"), "Update to v0.1.44");
  await act(async () => winPill.click());
  assert.equal(useApp.getState().dialog, "settings");
  assert.equal(useApp.getState().settingsPane, "updates");

  // 2. Source checkout footer dot ("v0.1.44 available")
  await act(async () => root.unmount());
  host.replaceChildren();
  root = createRoot(host);
  useApp.setState({ dialog: null, settingsPane: "general" });

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/system")) {
      return Response.json({
        version: "0.1.43",
        installed: false,
        service: false,
        installKind: "source",
        canUpdate: false,
        canAutoUpdate: false,
        latest: latestRelease,
        updateAvailable: true,
        error: null,
        checkedAt: new Date().toISOString(),
        auto: false,
        waiting: null,
        notice: null,
      });
    }
    return Response.json({});
  }) as typeof fetch;

  await act(async () => root.render(h(Sidebar, {})));
  await settle();

  const srcPill = host.querySelector<HTMLButtonElement>('button[data-update-kind="source"]');
  assert.ok(srcPill, "Sidebar footer should show subtle source checkout update dot");
  assert.match(srcPill.textContent ?? "", /v0\.1\.44 available/);
  await act(async () => srcPill.click());
  assert.equal(useApp.getState().dialog, "settings");
  assert.equal(useApp.getState().settingsPane, "updates");
});
