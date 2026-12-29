import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { Window } from "happy-dom";
import postcss from "postcss";
import { compositeOver, contrastRatio, parseHexColor, withAlpha } from "../src/lib/color.ts";
import { buildOnce, domWindow, entryChunk, readBundledCss } from "./support.mts";
import { MessageChannel } from "node:worker_threads";
import avatarConfig from "../../shared/avatar-config.json" with { type: "json" };
import { fileURLToPath } from "node:url";

// React act's browser fallback creates Node message ports in this bundled test.
// Track and close them after the suite so the runner can exit normally.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};

// Real React DOM, generic fixtures, and no live server or browser. happy-dom has
// no layout engine: the CSS test proves declared constraints, not device layout.
const window = domWindow(new Window({ url: "http://settings.test", width: 390, height: 844, settings: { device: { prefersReducedMotion: "reduce" } } }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "IntersectionObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// happy-dom can't evaluate a media query list ("a, b"); answer the phone-layout query by its first clause,
// which this 390px window matches, so Settings shows its phone flow (overview home and Back).
const matchMediaList = window.matchMedia.bind(window);
window.matchMedia = (query: string) => matchMediaList(query.split(",")[0]);
// Layout stand-in: visible elements have one 32×32 box (happy-dom does no layout).
window.HTMLElement.prototype.getClientRects = function (this: HTMLElement) { return (this.hidden ? [] : [{ width: 32, height: 32 }]) as unknown as DOMRectList; };
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "settings-dialog-test-entry", resolveId: (id) => id.endsWith("virtual:settings-tests") ? "\0settings-tests" : undefined,
    load: (id) => id === "\0settings-tests" ? `
      export { createElement, act, useState } from "react";
      export { createRoot } from "react-dom/client";
      export { Sidebar } from ${JSON.stringify(`${src}components/Sidebar.tsx`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};
      export { parseVaultCsv, parseCsv } from ${JSON.stringify(`${src}lib/vaultCsv.ts`)};
      export { SettingsDialog } from ${JSON.stringify(`${src}components/SettingsDialog.tsx`)};
      export { AvatarPicker, NewBotDialog, RenameBotDialog } from ${JSON.stringify(`${src}components/NewBotDialog.tsx`)};
      export { AvatarEditorDialog } from ${JSON.stringify(`${src}components/AvatarEditor.tsx`)};
      export { createCharacter } from ${JSON.stringify(`${src}lib/character.ts`)};
      export { AvatarPlayer } from ${JSON.stringify(`${src}components/avatarPlayer.ts`)};
      export { AvatarDialog } from ${JSON.stringify(`${src}components/Details.tsx`)};
      export { Avatar } from ${JSON.stringify(`${src}components/Avatar.tsx`)};
      export { Modal } from ${JSON.stringify(`${src}components/ui.tsx`)};
      export { keepFullscreen } from ${JSON.stringify(`${src}lib/fullscreen.ts`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { forgetPetdexManifest } from ${JSON.stringify(`${src}lib/petdex.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:settings-tests", write: false },
});
const entry = entryChunk(bundle);
assert.ok(entry);
const testDir = await mkdtemp(join(tmpdir(), "bot-settings-tests-"));
const testEntry = join(testDir, "components.mjs");
await writeFile(testEntry, entry.code);
const { parseVaultCsv, parseCsv, createElement: h, act, useState, createRoot, SettingsDialog, t3, AvatarPicker, NewBotDialog, RenameBotDialog, AvatarEditorDialog, AvatarDialog, Avatar, Modal, useApp, createCharacter, AvatarPlayer, Sidebar, keepFullscreen, forgetPetdexManifest } = await import(pathToFileURL(testEntry).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(testDir, { recursive: true }); });
let root, host, requests, settings, handleRequest;
beforeEach(() => {
  window.happyDOM.setWindowSize({ width: 390, height: 844 });
  requests = []; forgetPetdexManifest();
  settings = { userName: "Person", theme: "system", accent: "bot", timezone: "", autoReview: true, rules: { alwaysAsk: ["Ask before buying"], allowWithoutAsking: [] }, sections: [], defaultModel: null, beta: { projects: false, executor: true } };
  handleRequest = async (url, init) => {
    if (url === "https://petdex.dev/api/manifest") return Response.json({ pets: [{ slug: "boba", displayName: "Boba", submittedBy: "Petdex", spritesheetUrl: "https://assets.petdex.dev/pets/boba/sprite.webp", spriteVersionNumber: 1 }, { slug: "nukey", displayName: "Nukey", submittedBy: "Petdex", spritesheetUrl: "https://assets.petdex.dev/pets/nukey/sprite.webp", spriteVersionNumber: 1 }] });
    if (url === "https://assets.petdex.dev/pets/boba/sprite.webp") return new Response("unavailable", { status: 503 });
    if (url === "https://assets.petdex.dev/pets/nukey/sprite.webp") return new Response("sheet");
    if (url === "/api/settings") { if (init.method === "PUT") settings = { ...settings, ...JSON.parse(init.body) }; return Response.json(settings); }
    if (url === "/api/executor") return Response.json({ configured: false });
    if (url === "/api/vault") return Response.json({ items: [] });
    if (url === "/api/skills/shared") return new Response(null, { status: 404 });
    if (url === "/t3/.well-known/t3/environment") return Response.json({ label: "Test computer", serverVersion: "1.2.3", orchestrationProtocolVersion: 2 });
    throw new Error(`Unexpected request: ${url}`);
  };
  globalThis.fetch = async (url, init = {}) => { requests.push({ url, ...init }); return handleRequest(url, init); };
  useApp.setState({ settingsPane: "overview", settings, vault: null, bots: {}, threads: {}, providers: [], connection: "open", botsRoot: "/example/bots" });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });
const render = async (element = h(SettingsDialog)) => act(async () => root.render(element));
const click = async (el) => { assert.ok(el, "control exists"); await act(async () => el.click()); };
const button = (text, scope: ParentNode = document) => [...scope.querySelectorAll("button")].find((el) => el.textContent.trim() === text);
// Controls by accessible name; pass the element type when the test reads more than HTMLElement has.
const labeled = <T extends Element = HTMLElement,>(label, scope: ParentNode = document) => scope.querySelector<T>(`[aria-label="${label}"]`);
const key = async (el, key, extra = {}) => act(async () => el.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra })));
const input = async (el, value) => act(async () => {
  const prototype = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value").set.call(el, value);
  el.dispatchEvent(new window.Event("input", { bubbles: true })); el.dispatchEvent(new window.Event("change", { bubbles: true }));
});
const select = async (label, value) => act(async () => { const el = labeled<HTMLSelectElement>(label); el.value = value; el.dispatchEvent(new window.Event("change", { bubbles: true })); });

test("disabled Create follows the palette and stays readable on desktop and mobile", async () => {
  const css = postcss.parse(await readBundledCss(new URL("../src/index.css", import.meta.url)));
  const declarations = (selector: string) => {
    const values: Record<string, string> = {};
    css.walkRules(selector, rule => {
      rule.walkDecls(decl => { values[decl.prop] = decl.value; });
    });
    return values;
  };
  assert.equal(declarations(".dark [data-bot-modal]")["--fg"], undefined, "keep the palette foreground");
  const disabled = declarations(".new-bot-sheet .dialog-footer > button:disabled");
  assert.equal(disabled.opacity, "1");
  assert.equal(disabled.background, "var(--bg-active)");
  const mix = disabled.color.match(/^color-mix\(in srgb, var\(--fg\) (\d+)%, transparent\)$/);
  assert.ok(mix, "disabled text uses the palette foreground");
  for (const mode of ["light", "dark"]) {
    for (const palette of ["grokbot", "midnight", "amoled", "graphite", "t3"]) {
      const selector = `[data-palette="${palette}"]`;
      const tokens = { ...declarations(":root"), ...declarations(selector) };
      if (mode === "dark") Object.assign(tokens, declarations(".dark"), declarations(".dark" + selector));
      const text = withAlpha(parseHexColor(tokens["--fg"])!, Number(mix[1]) / 100);
      for (const surface of ["--bg-elevated", "--bg-details"]) {
        const fill = compositeOver(parseHexColor(tokens["--bg-active"])!, parseHexColor(tokens[surface])!);
        assert.ok(contrastRatio(text, fill) >= 4.5, `${mode} ${palette} on ${surface}`);
      }
    }
  }
});

test("Settings announces loading and exposes named sections when ready", async () => {
  useApp.setState({ settings: null, settingsPane: "general" });
  await render();
  assert.equal(document.querySelector('[role="status"]')?.textContent, "Loading…");
  await act(async () => useApp.setState({ settings }));
  assert.ok([...document.querySelectorAll("h2")].some(heading => heading.textContent === "GitHub issue feedback"));
});

test("Settings search restores keyboard focus after clearing an empty result", async () => {
  await render();
  const search = labeled<HTMLInputElement>("Search settings")!;
  await input(search, "no-such-pane");
  assert.equal(document.querySelector('[role="status"]')?.textContent, "No matching settings");
  const clear = labeled("Clear search")!;
  clear.focus();
  await click(clear);
  assert.equal(search.value, "");
  assert.ok(document.activeElement === search);
  assert.ok(document.querySelector(".settings-home-row"));
});

for (const [label, pane] of [["General", "general"], ["Voice", "voice"], ["Permissions", "permissions"], ["Notifications", "notifications"], ["Vault", "vault"], ["Updates", "updates"]]) test(`${label} opens its category and Back returns to overview`, async () => {
  await render();
  if (label !== "General") await click(button(["Voice", "Notifications"].includes(label) ? "Preferences" : "Access & system"));
  const homeRow = () => [...document.querySelectorAll(".settings-home-row")].find(el => el.textContent.startsWith(label));
  await click(homeRow());
  assert.equal(useApp.getState().settingsPane, pane); assert.ok(document.body.textContent.includes(label));
  await click(labeled("Back")); assert.equal(useApp.getState().settingsPane, "overview"); assert.ok(homeRow(), "Back leaves the originating group open");
});

/** Settings → Apps' reads: no MCP servers here, the bundled catalog, and Executor as `executor` answers. */
const appsRequests = (executor: (url: string, init) => Response | Promise<Response>) => async (url, init) => {
  if (url === "/api/mcp") return Response.json({ supported: true, servers: {}, projects: {}, icons: {} });
  if (url === "/api/mcp/icons") return Response.json({ icons: {} });
  if (url.startsWith("/api/catalog")) return new Response("offline", { status: 503 });
  if (url.startsWith("/api/executor")) return executor(url, init);
  if (url === "/api/settings") { if (init.method === "PUT") settings = { ...settings, ...JSON.parse(init.body) }; return Response.json(settings); }
  if (url === "/api/config") return Response.json({ botsRoot: "/example/bots", executorUrl: settings.beta.executor ? "https://executor.example" : null, executorConfigured: true });
  return new Response("not here", { status: 404 });
};
const settleApps = () => act(async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
const openApps = async () => { useApp.setState({ settingsPane: "apps", machines: [] }); await render(); await settleApps(); };
const tab = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((element) => element.textContent!.startsWith(name));

test("Apps is one Settings category; old mcp links land on it; Labs no longer carries Executor", async (t) => {
  Object.defineProperty(globalThis, "location", { configurable: true, value: window.location });
  t.after(() => { delete (globalThis as { location?: unknown }).location; });
  handleRequest = appsRequests(() => { throw new Error("Executor is not read while it isn't configured"); });
  useApp.setState({ executorConfigured: false, machines: [] });
  await render();
  await click(button("Bots & tools"));
  assert.ok(button("AppsWhat your Bots can use, and their sign-ins"), "one Apps row on the overview");
  assert.equal(button("Connect appsSearch plugins"), undefined);
  const home = document.querySelector(".settings-home");
  assert.doesNotMatch(home.textContent, /Connect apps|MCP servers/);
  await click(button("Access & system"));
  await click([...home.querySelectorAll(".settings-home-row")].find(el => el.textContent.startsWith("Labs")));
  assert.equal(labeled("Executor connected apps"), null, "Executor's switch left Labs");
  await act(async () => useApp.setState({ settingsPane: "mcp" })); await settleApps();
  assert.ok(tab("Connected (0)"), "an old Settings → MCP servers link opens Apps");
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 1, "no stacked sheet");
  await click(tab("Browse")); await settleApps();
  assert.ok(document.querySelector('[data-app="notion"]'), "the bundled catalog fills Browse offline");
  assert.equal(labeled("Hosted apps (Executor)"), null, "nothing about Executor where it isn't configured");
  assert.equal(document.body.textContent!.includes("Official Verified"), false, "no trust badges");
});

test("a configured Executor that is off is one switch at the end of Browse", async () => {
  const route = appsRequests(() => Response.json({ configured: true, hasToken: true, connections: [] }));
  handleRequest = (url, init) => url.startsWith("/api/executor/catalog") ? Response.json({ entries: [{ id: "gmail", name: "Gmail", description: "Mail", icon: null, auth: ["oauth"] }] }) : route(url, init);
  settings = { ...settings, beta: { projects: false } };
  useApp.setState({ settings, executorConfigured: true, executorUrl: null });
  await openApps();
  assert.ok(!requests.some((request) => request.url.startsWith("/api/executor")), "off: Executor isn't read");
  assert.doesNotMatch(document.body.textContent!, /hosted|Executor/);
  await click(tab("Browse")); await settleApps();
  const toggle = labeled("Hosted apps (Executor)")!;
  assert.equal(toggle.getAttribute("aria-checked"), "false");
  assert.equal(document.querySelector('[data-app="gmail"]'), null);
  await click(toggle); await settleApps();
  assert.equal(settings.beta.executor, true, "the switch is saved on the server");
  assert.equal(useApp.getState().executorUrl, "https://executor.example", "chat Connect cards work without a reload");
  assert.equal(labeled("Hosted apps (Executor)")!.getAttribute("aria-checked"), "true");
  assert.ok(document.querySelector('[data-app="gmail"][data-source="executor"]'), "hosted apps join Browse once on");
});

test("Settings → Bots imports a ZIP through the shared dialog and returns focus to the row", async () => {
  handleRequest = async (url) => {
    if (String(url).includes("/api/bots/import/preview")) return Response.json({ name: "Imported Bot", label: "", shape: "sphere", color: "teal", instructions: "Be kind", memory: "Tea", skills: [], report: { included: ["AGENTS.md"], excluded: [".env"], redacted: [], warnings: ["Review before using"] } });
    throw new Error(`Unexpected request: ${url}`);
  };
  useApp.setState({ settingsPane: "bots" }); await render();
  const trigger = labeled<HTMLButtonElement>("Import Bot from ZIP file");
  assert.ok(trigger, "Settings → Bots offers Import Bot…");
  assert.equal(trigger.getAttribute("type"), "button", "the row is a real button, not a label");
  assert.ok(trigger.className.includes("min-h-11"), "Import Bot… keeps a 44px touch target");
  assert.ok(trigger.querySelector("svg"), "the row shows an icon tile");
  assert.match(trigger.textContent ?? "", /Import Bot…/);
  assert.match(trigger.textContent ?? "", /review its instructions, memory and skills before anything is written/);
  const describedBy = trigger.getAttribute("aria-describedby");
  assert.ok(describedBy, "the row points at its description");
  assert.match(document.getElementById(describedBy)?.textContent ?? "", /review its instructions, memory and skills before anything is written/);
  assert.equal(trigger.previousElementSibling?.classList.contains("settings-adopt"), true, "it sits right below the project row");
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 1);

  await act(async () => trigger.focus());
  await click(trigger);
  const dialogs = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')];
  assert.equal(dialogs.length, 2, "the ZIP import dialog opens over Settings, without a New Bot step");
  const importDialog = dialogs.at(-1)!;
  assert.equal(importDialog.querySelector(".bot-modal-title")?.textContent, "Import Bot from ZIP");
  const chooser = button("Choose ZIP", importDialog); assert.ok(chooser);
  assert.equal(chooser.getAttribute("type"), "button");
  assert.ok(chooser.className.includes("min-h-11"), "the file chooser keeps a 44px target");
  assert.equal(importDialog.contains(document.activeElement), true, "focus moves into the ZIP dialog");
  const file = importDialog.querySelector<HTMLInputElement>('input[type="file"]'); assert.ok(file);
  assert.equal(file.getAttribute("accept"), ".zip");
  assert.ok(!file.closest("label"), "a button triggers the input; no label wraps it");

  Object.defineProperty(file, "files", { configurable: true, value: [new window.File(["zip"], "alpha.zip", { type: "application/zip" })] });
  await act(async () => file.dispatchEvent(new window.Event("change", { bubbles: true })));
  assert.match(importDialog.textContent ?? "", /Be kind/);
  assert.match(importDialog.textContent ?? "", /\.env/);
  assert.ok(button("Import Bot", importDialog));

  await click(button("Cancel", importDialog));
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 1, "cancelling the ZIP dialog leaves Settings open");
  assert.equal(useApp.getState().settingsPane, "bots");
  assert.equal(document.activeElement === trigger, true, "focus returns to Import Bot… on cancel");

  await click(trigger);
  const reopened = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].at(-1)!;
  await key(reopened, "Escape");
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 1, "Escape closes only the ZIP dialog");
  assert.equal(document.activeElement === trigger, true, "focus returns to Import Bot… on close");
  assert.equal(requests.filter((request) => String(request.url).includes("/api/bots/import/preview")).length, 1);
});

test("Remote access shows scannable links for the active routes only", async () => {
  const state = {
    landingOnly: false,
    password: { set: true, fromEnv: true },
    tailscale: { installed: true, running: true, authUrl: null, fromEnv: true, enabled: false, users: [], serving: true, url: "https://box.example.ts.net:8443" },
    tunnel: { enabled: true, available: true, error: null, url: "https://threebot-example.trycloudflare.com" },
    cloudflareAccess: { emails: ["user@example.com"], url: "https://bot.example.com" },
  };
  handleRequest = async () => Response.json(state);
  useApp.setState({ settingsPane: "access" }); await render();
  const codes = () => [...document.querySelectorAll('[role="img"][aria-label^="QR code for "]')];
  assert.deepEqual(codes().map((code) => code.getAttribute("aria-label")),
    [state.tailscale.url, state.cloudflareAccess?.url, state.tunnel.url].map((url) => `QR code for ${url}`));
  assert.ok(codes().every((code) => code.querySelector("svg path")));
  assert.ok(codes().every((code) => code.parentElement?.classList.contains("flex")));

  handleRequest = async () => Response.json({
    ...state,
    tailscale: { ...state.tailscale, fromEnv: false, enabled: true, https: true, serving: false },
    tunnel: { ...state.tunnel, url: null },
    cloudflareAccess: { ...state.cloudflareAccess, url: window.location.origin },
  });
  useApp.setState({ settingsPane: "overview" }); await render();
  useApp.setState({ settingsPane: "access" }); await render();
  assert.deepEqual(codes().map((code) => code.getAttribute("aria-label")), [`QR code for ${window.location.origin}`]);
  assert.ok(codes()[0]?.parentElement?.classList.contains("hidden"));
  assert.ok(codes()[0]?.parentElement?.classList.contains("sm:flex"));

  handleRequest = async () => Response.json({ ...state, landingOnly: true, cloudflareAccess: null });
  useApp.setState({ settingsPane: "overview" }); await render();
  useApp.setState({ settingsPane: "access" }); await render();
  assert.deepEqual(codes().map((code) => code.getAttribute("aria-label")), [`QR code for ${state.tailscale.url}`]);
});

test("General saves theme, accent, timezone and trimmed name through real PUTs", async () => {
  useApp.setState({ settingsPane: "general" }); await render();
  useApp.setState({ settingsPane: "appearance" }); await render(); await click(button("Dark")); await click(button("Black"));
  useApp.setState({ settingsPane: "general" }); await render(); await select("Timezone", "UTC");
  assert.equal(labeled("Your name"), null, "the name lives in Account, not repeated in General");
  useApp.setState({ settingsPane: "account" }); await render();
  const name = labeled<HTMLInputElement>("Your name"); await act(async () => name.focus()); await input(name, "  New person  "); await act(async () => name.blur());
  assert.equal(settings.theme, "dark"); assert.equal(settings.accent, "black"); assert.equal(settings.timezone, "UTC"); assert.equal(settings.userName, "New person");
  await act(async () => root.unmount()); root = createRoot(host); useApp.setState({ settings }); await render();
  assert.equal(labeled<HTMLInputElement>("Your name").value, "New person"); assert.equal(useApp.getState().settings.theme, "dark");
  useApp.setState({ settingsPane: "general" }); await render(); assert.equal(labeled<HTMLSelectElement>("Timezone").value, "UTC");
  assert.equal(requests.filter((r) => r.method === "PUT").length, 4);
});

test("Appearance is one calm pane: a single mode and color-theme picker, no wallpaper, palette mirrored to the account", async () => {
  try {
    localStorage.removeItem("threebot.themePreferences.v1");
    useApp.setState({ settingsPane: "appearance", settings: { ...settings, theme: "light", palette: "ember" } }); await render();
    const dialog = document.querySelector(".settings-modal");
    assert.equal(dialog.querySelectorAll('[role="radiogroup"][aria-label="Theme"]').length, 1, "one mode picker");
    assert.equal(dialog.querySelectorAll('select[aria-label="Color theme"]').length, 1, "one color-theme picker");
    assert.equal(dialog.querySelectorAll("textarea").length, 0, "no inline JSON or CSS editors");
    assert.doesNotMatch(dialog.textContent, /wallpaper/i);
    // Seeded from the account until this device saves its own preferences.
    assert.equal(labeled("Theme").querySelector('[aria-checked="true"]').textContent, "Light");
    assert.equal(labeled<HTMLSelectElement>("Color theme").value, "palette:ember");
    assert.deepEqual([...dialog.querySelectorAll(".settings-group > h2")].map((el) => el.textContent), ["Chat", "This device", "iPhone Home Screen", "Typography", "Advanced"]);
    assert.equal(labeled<HTMLSelectElement>("Status bar style").value, "default");
    await select("Status bar style", "black-translucent");
    assert.equal(settings.iosStatusBarStyle, "black-translucent");
    assert.equal(labeled<HTMLSelectElement>("Status bar style").value, "black-translucent");
    await select("Color theme", "palette:ocean");
    assert.equal(settings.palette, "ocean");
    assert.equal(JSON.parse(localStorage.getItem("threebot.themePreferences.v1")).activeThemeId, "ocean");
    await click(button("Browse or import themes…"));
    assert.equal(document.querySelectorAll("[data-bot-modal]").length, 2, "the library opens over Settings");
    await key(document.activeElement, "Escape");
    assert.equal(document.querySelectorAll("[data-bot-modal]").length, 1, "Escape closes only the library");
  } finally { localStorage.removeItem("threebot.themePreferences.v1"); }
});

test("Square corners is a per-device switch that zeroes every radius", async () => {
  // happy-dom doesn't cascade this rule, so the Playwright run checks computed radii; here the rule must exist and match.
  const css = (await readBundledCss(new URL("../src/index.css", import.meta.url))).match(/\[data-corners="square"\] \*,[^}]+\}/)?.[0];
  assert.match(css ?? "", /::before[\s\S]*::after \{ border-radius: 0 !important; \}/);
  try {
    useApp.setState({ settingsPane: "appearance" }); await render();
    const toggle = labeled("Square corners");
    assert.equal(toggle.getAttribute("aria-checked"), "false"); assert.equal(toggle.matches('[data-corners="square"] *'), false);
    await click(toggle);
    assert.equal(document.documentElement.dataset.corners, "square"); assert.equal(localStorage.getItem("bot.corners"), "square");
    assert.equal(toggle.matches('[data-corners="square"] *'), true);
    await act(async () => root.unmount()); root = createRoot(host); await render();
    assert.equal(labeled("Square corners").getAttribute("aria-checked"), "true", "remembered on this device");
    await click(labeled("Square corners"));
    assert.equal(document.documentElement.dataset.corners, undefined); assert.equal(localStorage.getItem("bot.corners"), null);
  } finally { localStorage.removeItem("bot.corners"); delete document.documentElement.dataset.corners; }
});

test("Full screen is a per-device switch that enters on a tap and leaves when switched off", async () => {
  useApp.setState({ settingsPane: "appearance" }); await render();
  assert.equal(labeled("Full screen"), null, "hidden without the Fullscreen API");

  const doc = document.documentElement; let current = null; const calls = [];
  const changed = () => document.dispatchEvent(new window.Event("fullscreenchange"));
  Object.defineProperty(document, "fullscreenEnabled", { configurable: true, get: () => true });
  Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => current });
  doc.requestFullscreen = async (options) => { calls.push(["enter", options]); current = doc; changed(); };
  document.exitFullscreen = async () => { calls.push(["exit"]); current = null; changed(); };
  // The tap listener checks in the next task, after the tap's own handlers and default action.
  const tap = async (el) => { await click(el); await act(() => new Promise((resolve) => setTimeout(resolve))); };
  const activation = (isActive) => Object.defineProperty(navigator, "userActivation", { configurable: true, get: () => ({ isActive }) });
  const stop = keepFullscreen();
  try {
    await act(async () => root.unmount()); root = createRoot(host); await render();
    const toggle = labeled("Full screen");
    assert.equal(toggle.getAttribute("aria-checked"), "false");
    await tap(toggle);
    assert.equal(localStorage.getItem("bot.fullscreen"), "1");
    assert.deepEqual(calls, [["enter", { navigationUI: "hide" }]]);

    current = null; activation(true);
    let usedInHandler = false; // a handler that uses the activation (input.click() for a file chooser, window.open)
    const dark = button("Dark"); const use = () => { usedInHandler = true; activation(false); };
    dark.addEventListener("click", use);
    await tap(dark);
    assert.ok(usedInHandler); assert.equal(calls.length, 1, "a tap that used its activation is left alone");
    dark.removeEventListener("click", use); activation(true);
    const synthetic = new window.MouseEvent("click", { bubbles: true }); Object.defineProperty(synthetic, "isTrusted", { value: false });
    await act(async () => { dark.dispatchEvent(synthetic); await new Promise((resolve) => setTimeout(resolve)); });
    assert.equal(calls.length, 1, "synthetic clicks (input.click()) don't enter");
    dark.addEventListener("click", (event) => event.stopPropagation(), { once: true });
    await tap(dark); // dropped after another app; the next tap comes back, even one the app stops propagating
    assert.equal(calls.length, 2);

    await tap(toggle); // switching off while in full screen leaves
    assert.equal(localStorage.getItem("bot.fullscreen"), null);
    assert.deepEqual(calls.slice(2).map(([kind]) => kind), ["exit"]);
    await tap(toggle); current = null; // on again, then dropped
    await tap(toggle); // switching off while dropped doesn't enter first
    assert.equal(calls.length, 4);
    current = doc; changed(); // an entry that lands after the switch went off leaves again
    assert.deepEqual(calls.slice(4).map(([kind]) => kind), ["exit"]);
    await tap(button("Dark"));
    assert.equal(calls.length, 5, "no entry while off");
  } finally {
    stop(); localStorage.removeItem("bot.fullscreen");
    for (const [target, key] of [[doc, "requestFullscreen"], [document, "exitFullscreen"], [document, "fullscreenEnabled"], [document, "fullscreenElement"], [navigator, "userActivation"]] as const) Reflect.deleteProperty(target, key);
  }
});

test("failed save shows status and retains the permission rule draft", async () => {
  useApp.setState({ settingsPane: "permissions" }); let rejectRequest;
  handleRequest = (url, init) => init.method === "PUT"
    ? new Promise((resolve) => { rejectRequest = () => resolve(Response.json({ error: "Storage unavailable" }, { status: 503 })); })
    : Response.json(settings);
  await render(); await click(button("Add Rule")); await input(document.querySelector(".settings-rule-editor textarea"), "Ask before deleting"); await click(button("Add rule"));
  assert.match(document.querySelector('[role="status"]').textContent, /Saving/); assert.equal(document.querySelector("fieldset").disabled, true);
  await act(async () => rejectRequest()); assert.match(document.querySelector('[role="alert"]').textContent, /Storage unavailable/);
  assert.equal(document.querySelector<HTMLTextAreaElement>(".settings-rule-editor textarea")!.value, "Ask before deleting"); assert.equal(document.querySelector("fieldset").disabled, false);
});

test("permission add/edit/delete and Approvals save their values, editing inline", async () => {
  useApp.setState({ settingsPane: "permissions" }); await render(); await select("Approvals", "full"); assert.equal(settings.autoReview, false);
  await click(button("Add Rule")); await input(document.querySelector(".settings-rule-editor textarea"), "Ask before deleting"); assert.equal(document.querySelectorAll("[data-bot-modal]").length, 1); await click(button("Add rule"));
  assert.deepEqual(settings.rules.alwaysAsk, ["Ask before buying", "Ask before deleting"]);
  await click(labeled("Edit rule"));
  assert.ok([...document.querySelectorAll<HTMLButtonElement>('[aria-label="Delete rule"]')].every((button) => button.disabled));
  await input(document.querySelector(".settings-rule-editor textarea"), "Ask before spending\nCheck the amount"); await click(button("Save"));
  assert.deepEqual(settings.rules.alwaysAsk, ["Ask before spending\nCheck the amount", "Ask before deleting"]);
  await click(labeled("Delete rule")); assert.deepEqual(settings.rules.alwaysAsk, ["Ask before deleting"]);
  await click(labeled("Chats can give permissions")); assert.equal(settings.chatPermissions, false);
});

test("Escape cancels the rule editor without closing Settings", async () => {
  useApp.setState({ settingsPane: "permissions", dialog: "settings" }); await render(); await click(button("Add Rule")); await key(document.querySelector(".settings-rule-editor textarea"), "Escape");
  assert.equal(document.querySelector(".settings-rule-editor textarea"), null); assert.equal(useApp.getState().dialog, "settings"); assert.equal(requests.length, 0);
});

test("Machines → This computer and Updates report metadata and retry a genuine failure", async () => {
  window.happyDOM.setWindowSize({ width: 1200, height: 900 });
  // An older link to the Computer pane lands on Machines, which now holds it.
  useApp.setState({ settingsPane: "computer", connection: "closed" }); handleRequest = async () => Response.json({ error: "Offline" }, { status: 503 }); await render();
  assert.equal(document.querySelector('nav [aria-current="page"]')?.textContent, "Machines");
  assert.match(document.body.textContent, /This computer/);
  assert.match(document.body.textContent, /Disconnected/); assert.match(document.body.textContent, /Couldn't load computer information/); assert.doesNotMatch(document.body.textContent, /Reconnecting|undefined/);
  handleRequest = async () => Response.json({ label: "Test computer", serverVersion: "1.2.3", orchestrationProtocolVersion: 2 }); await click(button("Retry"));
  assert.match(document.body.textContent, /Test computer/); assert.doesNotMatch(document.body.textContent, /T3 Code 1.2.3/, "T3 Code's version shows once, under Updates");
  await click(button("Access & system"));
  await click(button("Updates", document.querySelector("nav"))); assert.match(document.body.textContent, /Server 1.2.3 · protocol 2/);
  // The channel comes with GET /api/system; the gateway has no GET /api/updates/channel to ask.
  assert.ok(requests.some((r) => r.url.startsWith("/api/system")));
  assert.ok(!requests.some((r) => r.url.startsWith("/api/updates/channel") && (r.method ?? "GET") === "GET"));
});

test("Vault announces empty and filtered results and returns focus when search is cleared", async () => {
  useApp.setState({ settingsPane: "vault" });
  await render();
  const status = () => document.querySelector('.vault-pane [role="status"]')?.textContent ?? "";
  assert.match(status(), /Nothing saved yet/);
  const search = labeled<HTMLInputElement>("Search Vault")!;
  await input(search, "missing");
  assert.match(status(), /No matches/);
  const clear = labeled("Clear search")!;
  clear.focus();
  await click(clear);
  assert.ok(document.activeElement === search);
  assert.match(status(), /Nothing saved yet/);
});

test("Vault retries, exposes supported types and saves a nested contact", async () => {
  useApp.setState({ settingsPane: "vault" }); handleRequest = async () => Response.json({ error: "Offline" }, { status: 503 }); await render();
  assert.match(document.body.textContent, /Couldn't load Vault/); assert.ok([...document.querySelectorAll("button")].some((button) => button.textContent.startsWith("Payments")));
  handleRequest = async (url, init) => init.method === "POST" ? Response.json({ id: "contact-1", ...JSON.parse(init.body), createdAt: "2026-01-01", updatedAt: "2026-01-01" }) : Response.json({ items: [] });
  await click(button("Retry")); const trigger = button("New item"); await act(async () => trigger.focus()); await click(trigger);
  const contactAction = button("Contact info"); await act(async () => contactAction.focus()); await click(contactAction);
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 2);
  const sheet = [...document.querySelectorAll('[role="dialog"]')].at(-1);
  await input([...sheet.querySelectorAll("label")].find((el) => el.textContent === "Full name").querySelector("input"), "Example person"); assert.equal(button("Save contact info", sheet).disabled, true); await input([...sheet.querySelectorAll("label")].find((el) => el.querySelector('input[type="email"]')).querySelector("input"), "person@example.com"); await click(button("Save contact info", sheet));
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 1); assert.equal(useApp.getState().vault[0].name, "Example person"); assert.ok(document.activeElement === trigger, "closing the contact form restores focus to New item");
});

test("Vault pulls a 1Password vault through the saved connection and reports what it read", async () => {
  useApp.setState({ settingsPane: "vault" });
  const source = { id: "1password", vaultId: "vault-work", vaultName: "Work", lastPullAt: null };
  handleRequest = async (url, init) => {
    if (url === "/api/vault") return Response.json({ items: [] });
    if (url === "/api/vault/sources") return Response.json({ onepassword: source });
    if (url === "/api/vault/1password/vaults") return Response.json({ vaults: [{ id: "vault-work", name: "Work" }] });
    if (url === "/api/vault/1password/pull") return Response.json({ added: 2, updated: 1, skipped: 0, ignored: 3, source: { ...source, lastPullAt: "2026-12-19T10:00:00.000Z" } });
    throw new Error(`Unexpected request: ${url}`);
  };
  await render();
  await click(button("New item"));
  await click(button("Pull from 1Password…"));
  assert.match(document.body.textContent, /Connected to Work/);
  await click(button("List vaults"));
  assert.equal(labeled<HTMLSelectElement>("1Password vault").value, "vault-work", "one vault is picked for you");
  await click(button("Pull"));
  assert.match(document.body.textContent, /2 added, 1 updated/);
  assert.match(document.body.textContent, /3 items Threebot doesn't keep/);
  assert.ok(!requests.some((request) => JSON.stringify(request).includes("ops_")), "the panel sends a token only when one is pasted");
  assert.deepEqual(requests.filter((request) => request.url === "/api/vault/1password/pull").map((request) => JSON.parse(request.body)), [{ vaultId: "vault-work", vaultName: "Work" }]);
  assert.ok(!requests.some((request) => request.url === "/api/vault/sources/1password"), "listing vaults previews, it never saves");
});

test("Vault's List vaults is a preview: two vaults need a pick before Pull", async () => {
  useApp.setState({ settingsPane: "vault" });
  handleRequest = async (url) => {
    if (url === "/api/vault") return Response.json({ items: [] });
    if (url === "/api/vault/sources") return Response.json({ onepassword: null });
    if (url === "/api/vault/1password/vaults") return Response.json({ vaults: [{ id: "vault-work", name: "Work" }, { id: "vault-home", name: "Home" }] });
    throw new Error(`Unexpected request: ${url}`);
  };
  await render();
  await click(button("New item"));
  await click(button("Pull from 1Password…"));
  const sheet = [...document.querySelectorAll('[role="dialog"]')].at(-1);
  await input(sheet.querySelector('input[type="password"]'), "ops_PASTEDTOKEN0123456789abcdef");
  await click(button("List vaults"));
  assert.equal(labeled<HTMLSelectElement>("1Password vault").value, "", "two vaults: nothing is picked for you");
  assert.equal(button("Pull").disabled, true, "Pull waits for a pick");
  await select("1Password vault", "vault-home");
  assert.equal(button("Pull").disabled, false);
  assert.ok(!requests.some((request) => request.url === "/api/vault/sources/1password"), "the token is saved by Pull, not by listing");
});

test("Modal portals outside transformed parents, traps focus and closes only the nested layer", async () => {
  const trigger = document.createElement("button"); document.body.append(trigger); trigger.focus();
  function Nested() { const [inner, setInner] = useState(false); return h("section", { style: { transform: "translateX(160px)" } }, h(Modal, { title: "Outer", onClose: () => assert.fail("outer must stay open") }, h("button", { onClick: () => setInner(true) }, "Open inner"), inner && h(Modal, { title: "Inner", onClose: () => setInner(false) }, h("button", null, "Last action")))); }
  await render(h(Nested)); assert.equal(document.querySelector('[data-bot-modal]').parentElement.parentElement, document.body);
  const opener = button("Open inner"); await act(async () => opener.focus()); await click(opener);
  const inner = [...document.querySelectorAll('[data-bot-modal]')].at(-1), first = labeled("Close", inner), last = button("Last action", inner);
  await act(async () => last.focus()); await key(last, "Tab"); assert.equal(document.activeElement, first); await key(first, "Tab", { shiftKey: true }); assert.equal(document.activeElement, last);
  await key(last, "Escape"); assert.equal(document.querySelectorAll('[data-bot-modal]').length, 1); assert.equal(document.activeElement, opener);
  await act(async () => root.unmount()); root = createRoot(host); assert.equal(document.activeElement, trigger);
});

test("AvatarPicker returns chosen identity and disables saves while busy", async () => {
  const changes = []; await render(h(AvatarPicker, { shape: "sphere", color: "teal", onChange: (...value) => changes.push(value) }));
  const shape = document.querySelector('.avatar-shapes button[aria-pressed="false"]'), nextShape = shape.getAttribute("aria-label").replace(/ shape$/, "");
  await click(shape); await click(labeled("blue")); assert.deepEqual(changes, [[nextShape, "teal"], ["sphere", "blue"]]);
  await render(h(AvatarPicker, { shape: "sphere", color: "teal", disabled: true, onChange: () => assert.fail("disabled picker must not save") })); await click(labeled("blue"));
});

const avatarBot = { slug: "example", name: "Example", shape: "sphere", color: "teal", projectId: null, mainThreadId: "example-main" };

test("a waiting Bot switched from an object to a ball immediately uses the phone roster's quiet pose", async (t) => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const bot = { ...avatarBot, shape: "object:book", pinned: true };
  useApp.setState({ bots: { [bot.slug]: bot }, threads: { [bot.mainThreadId]: { pendingRuntimeRequest: { id: "question" } } }, sidebarCompact: false });
  await render(h(Sidebar, { wide: true }));
  const state = () => host.querySelector(".pinned-bot [data-avatar-state]")?.getAttribute("data-avatar-state");
  assert.equal(state(), "waiting");

  await act(async () => useApp.setState({ bots: { [bot.slug]: { ...bot, shape: "ball" } } }));
  assert.equal(state(), "idle");
});
test("T3 is the final unlabeled grid tile and keeps the color palette visible", async () => {
  let saved = { ...avatarBot };
  useApp.setState({ bots: { example: saved } });
  handleRequest = async (url, init) => {
    if (url === "/api/bots/example" && init.method === "PUT") {
      saved = { ...saved, ...JSON.parse(init.body) }; return Response.json(saved);
    }
    if (url === "/api/bots") return Response.json({ bots: [saved] });
    throw Error(`Unexpected request ${url}`);
  };
  await render(h(AvatarDialog, { bot: saved, onClose() {} }));
  await click(labeled("T3 avatar"));
  assert.equal(labeled("T3 avatar").getAttribute("aria-pressed"), "true");
  assert.ok(document.querySelector(".avatar-colors"));
  assert.equal(labeled("T3 avatar").parentElement.lastElementChild, labeled("T3 avatar"));
  assert.equal(labeled("T3 avatar").querySelector("text"), null);
  assert.equal(labeled("T3 avatar").querySelectorAll(":scope > span").length, 1);
  assert.equal(requests.length, 0);
  await click(button("Done"));
  assert.equal(saved.shape, "t3"); assert.equal(saved.color, "teal");
  await act(async () => root.unmount()); root = createRoot(host);
  await render(h(AvatarDialog, { bot: saved, onClose() {} }));
  assert.equal(labeled("T3 avatar").getAttribute("aria-pressed"), "true");
  await click(labeled("cloud shape"));
  assert.ok(document.querySelector(".avatar-colors"));
  await click(labeled("blue")); await click(button("Done"));
  assert.equal(saved.shape, "cloud"); assert.equal(saved.color, "blue");
});

test("a custom colour previews live while it is picked and is saved, and remembered, only with Done", async () => {
  let saved = { ...avatarBot };
  useApp.setState({ bots: { example: saved } });
  handleRequest = async (url, init) => {
    if (url === "/api/bots/example" && init.method === "PUT") { saved = { ...saved, ...JSON.parse(init.body) }; return Response.json(saved); }
    if (url === "/api/bots") return Response.json({ bots: [saved] });
    throw Error(`Unexpected request ${url}`);
  };
  localStorage.removeItem("bot.avatar.recentColors");
  await render(h(AvatarDialog, { bot: saved, onClose() {} }));
  const custom = labeled("Custom colour");
  assert.equal(custom.parentElement.lastElementChild, custom, "the custom swatch comes after the presets");
  assert.equal(custom.getAttribute("aria-expanded"), "false");
  await click(custom);
  const area = labeled("Saturation and brightness"), hue = labeled("Hue");
  const hex = document.querySelector<HTMLInputElement>(".color-picker-hex input");
  const fill = () => document.querySelector<SVGSVGElement>(".avatar-editor-preview svg").querySelector("path[mask], g[data-figure] > path").getAttribute("fill");
  assert.equal(hex.value, avatarConfig.colors.teal.slice(1).toUpperCase(), "starts from the current colour");
  // Keyboard: Home on the hue is red, End on the area is full saturation, PageUp full brightness.
  await key(hue, "Home"); await key(area, "End"); await key(area, "PageUp");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  assert.equal(hex.value, "FF0000");
  assert.equal(fill(), "#ff0000", "the big preview follows");
  assert.equal(labeled("Custom colour #FF0000").getAttribute("aria-pressed"), "true");
  // Typing six digits applies; three apply on Enter; a bad value reverts on blur.
  await input(hex, "3fa7d6");
  assert.equal(fill(), "#3fa7d6");
  await input(hex, "zz"); await act(async () => { hex.dispatchEvent(new window.FocusEvent("blur", { bubbles: false })); hex.dispatchEvent(new window.FocusEvent("focusout", { bubbles: true })); });
  assert.equal(hex.value, "3FA7D6");
  // Pasting "#rgb" anywhere in the picker.
  await act(async () => {
    const event = new window.Event("paste", { bubbles: true, cancelable: true }) as Event & { clipboardData: { getData: () => string } };
    event.clipboardData = { getData: () => " #F3A ", files: [] } as never;
    area.dispatchEvent(event);
  });
  assert.equal(hex.value, "FF33AA");
  assert.equal(requests.length, 0, "nothing is saved while picking");
  assert.equal(localStorage.getItem("bot.avatar.recentColors"), null, "nor remembered");
  await click(button("Done"));
  assert.equal(saved.color, "#ff33aa");
  assert.deepEqual(JSON.parse(localStorage.getItem("bot.avatar.recentColors")), ["#ff33aa"]);
  await act(async () => root.unmount()); root = createRoot(host);
  await render(h(AvatarDialog, { bot: saved, onClose() {} }));
  assert.equal(labeled("Custom colour #FF33AA").getAttribute("aria-pressed"), "true");
  await click(labeled("Custom colour #FF33AA"));
  assert.equal(labeled("#ff33aa").getAttribute("aria-pressed"), "true", "a recent colour");
  // A picked colour that is exactly a swatch is stored by its name.
  const field = document.querySelector<HTMLInputElement>(".color-picker-hex input");
  await input(field, avatarConfig.pickerColors.find((c) => c.id === "blue").value);
  assert.equal(labeled("blue").getAttribute("aria-pressed"), "true");
  // Except black, whose swatch turns white in dark mode: a picked #000000 stays black.
  await input(field, "000000");
  assert.equal(labeled("black").getAttribute("aria-pressed"), "false");
  assert.equal(labeled("Custom colour #000000").getAttribute("aria-pressed"), "true");
  // Escape cancels a half-typed value instead of committing it.
  await act(async () => field.focus());
  await input(field, "abc");
  await key(field, "Escape");
  assert.equal(field.value, "000000");
  assert.ok(labeled("Custom colour #000000"));
});

test("near-white and near-black fills get an outline, painted eyes and visible ink in each theme", () => {
  for (const [fill, light, dark] of [["#fbf9f2", true, false], ["#15131c", false, true], ["#39ff14", true, false]] as const) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg") as SVGSVGElement;
    document.body.append(svg);
    const character = createCharacter(svg, { shape: "ball", state: "idle", fill, size: 64 });
    const { body, eyes } = character.parts();
    const stroke = body.getAttribute("stroke");
    assert.match(stroke, /^light-dark\(/, `${fill}: outline`);
    assert.equal(stroke.startsWith("light-dark(transparent"), !light, `${fill}: outline in light`);
    assert.equal(stroke.endsWith("transparent)"), !dark, `${fill}: outline in dark`);
    assert.equal(svg.querySelector("mask"), null, `${fill}: eyes are painted`);
    for (const eye of eyes) assert.match(eye.style.fill, /light-dark\(/);
    assert.match(svg.style.getPropertyValue("--fg"), /light-dark\(/, `${fill}: overlay ink`);
    character.destroy(); svg.remove();
  }
  // A mid colour keeps cut-out eyes and no outline.
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg") as SVGSVGElement;
  document.body.append(svg);
  const character = createCharacter(svg, { shape: "ball", state: "idle", fill: "#3fa7d6", size: 64 });
  assert.equal(character.parts().body.getAttribute("stroke"), "none");
  assert.ok(svg.querySelector("mask"));
  assert.equal(svg.style.getPropertyValue("--fg"), "#3fa7d6");
  character.destroy(); svg.remove();
});

test("T3 plays every engine state, folding into a glowing planet with sky-toned glyphs", () => {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  host.append(svg);
  const character = createCharacter(svg, { shape: "t3", fill: "#ffffff", state: "idle", size: 184 });
  try {
    const scene = svg.querySelector('[data-avatar-skin="t3"]');
    const before = scene.outerHTML;
    for (let i = 0; i < 60; i++) character.step(1 / 60);
    assert.notEqual(scene.outerHTML, before);
    const glow = () => Number(svg.querySelector('[data-layer="planet-glow"]').getAttribute("opacity"));
    assert.equal(glow(), 0, "the full face has no planet glow");
    assert.match(svg.style.getPropertyValue("--fg"), /^url\(#/, "engine glyphs use the sky gradient");
    assert.ok(svg.querySelectorAll("[data-t3-fx]").length >= 2, "engine effects are scoped for recolouring");
    assert.match(svg.querySelector("defs style").textContent, /\[data-t3-fx\] stop/);
    const expressions = new Map();
    for (const state of Object.values(avatarConfig.states)) {
      character.setState(state, { resetEyes: true });
      for (let i = 0; i < 60; i++) character.step(1 / 60);
      const { eyes } = character.parts();
      assert.equal(eyes.length, 2);
      for (const eye of eyes) assert.equal(eye.getAttribute("fill"), "#ffffff");
      expressions.set(state, eyes.map(eye => eye.outerHTML).join(" "));
      assert.doesNotMatch(svg.outerHTML, /NaN|Infinity|undefined/, state);
      if (["thinking", "radar", "orbit", "progress"].includes(state)) assert.ok(glow() > 0.4, `${state} folds into the planet`);
    }
    for (const state of ["sleeping", "thinking", "happy", "alerting"]) {
      assert.notEqual(expressions.get(state), expressions.get("idle"), `${state} must change the expression`);
    }
  } finally { character.destroy(); }
});

test("reduced-motion T3 stays still and switching editions cleans up the skin and eye masks", () => {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  host.append(svg);
  // A mid fill: a near-white one paints its eyes instead of cutting them out.
  const props = { shape: "t3", fill: "#1084fe", state: "idle", size: 184 };
  const player = new AvatarPlayer(svg, props);
  try {
    assert.equal(player.wantsFrames(), false);
    assert.ok(svg.querySelector('[data-avatar-skin="t3"]'));
    const before = svg.outerHTML;
    player.refresh(); assert.equal(svg.outerHTML, before);
    player.update({ ...props, shape: "leaf" });
    assert.equal(svg.querySelector('[data-avatar-skin="t3"]'), null);
    assert.equal(svg.querySelectorAll("mask path[fill=black]").length, 2);
    player.update({ ...props, state: "sleeping" });
    assert.equal(svg.querySelectorAll('[data-avatar-skin="t3"]').length, 1);
    assert.equal(svg.querySelectorAll("mask").length, 0);
    assert.equal(player.wantsFrames(), false);
  } finally { player.destroy(); }
  assert.equal(svg.children.length, 0);
});

const t3Scene = (state = "idle", size = 184) => {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"); host.append(svg);
  svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 184, height: 184 }) as DOMRect;
  const character = createCharacter(svg, { shape: "t3", fill: "#A97EFE", state, size });
  return {
    svg, character,
    advance(seconds) { for (let i = 0; i < seconds * 60; i++) character.step(1 / 60); },
    opacity: name => Number(svg.querySelector(name).getAttribute("opacity")),
  };
};

test("T3 puffs billow independently, the pointer ploughs a wake, and clouds spring back", () => {
  const resting = t3Scene(), following = t3Scene();
  const position = (svg, name) => svg.querySelector(`[data-puff="${name}"]`).getAttribute("transform").match(/translate\(([-.\d]+) ([-.\d]+)\)/).slice(1).map(Number);
  const puffs = [...resting.svg.querySelectorAll<SVGElement>("[data-puff]")].map(el => el.dataset.puff);
  const before = puffs.map(name => position(resting.svg, name));
  const fieldsBefore = [...resting.svg.querySelectorAll('[data-layer^="stars-"]')].map(el => el.getAttribute("opacity"));
  const stepBoth = seconds => { resting.advance(seconds); following.advance(seconds); };
  try {
    // Aimed at the near bank's largest lobe, left of the valley.
    following.character.setGazeTarget({ x: 37, y: 140 }); stepBoth(1.5);
    const displacements = puffs.map((name, i) => position(resting.svg, name).map((v, axis) => (v - before[i][axis]).toFixed(2)).join(","));
    assert.ok(new Set(displacements).size === puffs.length, "every puff must move on its own");
    assert.notDeepEqual([...resting.svg.querySelectorAll('[data-layer^="stars-"]')].map(el => el.getAttribute("opacity")), fieldsBefore);
    const shift = name => Math.hypot(...position(following.svg, name).map((v, axis) => v - position(resting.svg, name)[axis]));
    assert.ok(shift("near-3") > 2, "a puff under the pointer is pushed aside");
    assert.ok(shift("near-3") > shift("near-4") * 2, "the wake is local to the pointer");
    following.character.setGazeTarget(null); stepBoth(3);
    for (const name of puffs) assert.ok(shift(name) < 0.05, `${name} returns to rest after the pointer leaves`);
  } finally { resting.character.destroy(); following.character.destroy(); }
});

test("T3 cloud banks share one soft crest per layer and idle has no comet", () => {
  const { svg, character, advance, opacity } = t3Scene();
  try {
    advance(6);
    assert.equal(opacity("[data-comet]"), 0);
    for (const bank of ["far", "middle", "near"]) {
      const puffs = svg.querySelectorAll(`[data-layer="clouds-${bank}"] [data-puff]`);
      assert.equal(new Set([...puffs].map(el => el.getAttribute("fill"))).size, 1, `${bank} bank uses one crest`);
    }
  } finally { character.destroy(); }
});

test("T3 raises an aurora behind the clouds while busy and clears it afterwards", () => {
  const { svg, character, advance, opacity } = t3Scene("working");
  const curtain = () => svg.querySelector("[data-curtain]").getAttribute("d");
  try {
    advance(2);
    assert.ok(opacity('[data-layer="aurora"]') > 0.4);
    const before = curtain();
    advance(0.5);
    assert.notEqual(curtain(), before, "the hems ripple");
    assert.doesNotMatch(curtain(), /NaN/);
    const layers = [...svg.querySelector('[data-avatar-skin="t3"]').children].map(el => (el as SVGElement).dataset.layer);
    for (const bank of ["clouds-far", "clouds-middle", "clouds-near"]) {
      assert.ok(layers.indexOf("aurora") < layers.indexOf(bank), "the aurora stays behind every cloud");
      assert.ok(layers.indexOf("comet") < layers.indexOf(bank), "the comet stays behind every cloud");
    }
    assert.ok(opacity("[data-comet]") > 0.5, "the comet is out while working");
    assert.ok(svg.querySelector('[data-layer="comet"] polyline').getAttribute("points").length > 0, "the comet leaves a trail");
    character.setState("idle", { resetEyes: true }); advance(4);
    assert.equal(svg.querySelector('[data-layer="aurora"]').getAttribute("display"), "none");
  } finally { character.destroy(); }
});

test("T3 weather follows the mood: sleep tide, storm lightning and celebration", () => {
  const { svg, character, advance, opacity } = t3Scene();
  const tide = () => Number(svg.querySelector('[data-layer="clouds-near"]').getAttribute("transform").match(/translate\([-.\d]+ ([-.\d]+)\)/)[1]);
  const glow = () => opacity('[data-layer="sky-glow"]');
  try {
    character.setState("celebrate", { resetEyes: true }); advance(2.4);
    assert.ok([...svg.querySelectorAll("[data-meteor]")].some(el => Number(el.getAttribute("opacity")) > 0));
    const bright = glow(), open = tide();
    character.setSize(32); assert.equal(svg.querySelector('[data-layer="meteors"]').getAttribute("display"), "none");
    character.setSize(184); assert.equal(svg.querySelector('[data-layer="meteors"]').getAttribute("display"), "inline");
    character.setState("sleeping", { resetEyes: true }); advance(5);
    assert.ok(glow() < bright * 0.7, "sleep gradually dims the sky");
    assert.ok(tide() > open + 20, "clouds rise like a blanket");
    assert.ok(opacity('[data-layer="moon"]') > 0.5, "the moon comes out");
    assert.ok([...svg.querySelectorAll("[data-meteor]")].every(el => el.getAttribute("opacity") === "0"));
    character.setState("alerting", { resetEyes: true });
    let strongest = 0, flashes = 0, previous = 0;
    for (let i = 0; i < 480; i++) {
      character.step(1 / 60);
      const flash = opacity('[data-layer="lightning"]');
      if (flash > 0.5 && previous <= 0.5) flashes++;
      strongest = Math.max(strongest, flash); previous = flash;
    }
    assert.ok(strongest > 0.5, "the storm strikes");
    assert.ok(flashes <= 6, "lightning stays under three flashes per second");
    assert.ok(opacity('[data-layer="overcast"]') > 0.5);
    character.holdFrame(); const held = svg.outerHTML;
    advance(2); assert.equal(svg.outerHTML, held, "neither ambient layers nor facial animation advance in a held frame");
    assert.equal(opacity('[data-layer="lightning"]'), 0);
    assert.equal(opacity("[data-comet]"), 0);
  } finally { character.destroy(); }
});

test("small T3 avatars only light the rim for trouble and drop the fine detail", () => {
  const busy = t3Scene("working", 28), angry = t3Scene("angry", 28), calm = t3Scene("idle", 28), folded = t3Scene("thinking", 28);
  const arc = scene => scene.svg.querySelector("[data-status-arc]");
  try {
    for (const scene of [busy, angry, calm, folded]) scene.advance(2);
    assert.equal(arc(busy).getAttribute("opacity"), "0", "busy states act out the work instead of spinning a ring");
    assert.ok(Number(arc(angry).getAttribute("opacity")) > 0.5);
    assert.equal(arc(angry).getAttribute("stroke"), "#ff6b7d");
    assert.equal(arc(calm).getAttribute("opacity"), "0");
    assert.equal(arc(folded).getAttribute("opacity"), "0", "folded states already show their own glyph");
    assert.equal(busy.svg.querySelector('[data-layer="aurora"]').getAttribute("display"), "none");
    assert.equal(busy.svg.querySelector('[data-layer="clouds-far"]').getAttribute("display"), "none");
  } finally { for (const scene of [busy, angry, calm, folded]) scene.character.destroy(); }
});

test("profile avatar choices stay local until Done, while Cancel and Escape discard them", async () => {
  let closes = 0;
  useApp.setState({ bots: { example: avatarBot } });
  await render(h(AvatarDialog, { bot: avatarBot, onClose: () => closes++ }));
  assert.equal(button("Done").disabled, false);
  await click(labeled("blue"));
  assert.equal(labeled("blue").getAttribute("aria-pressed"), "true");
  assert.equal(button("Done").disabled, false);
  assert.equal(requests.length, 0); assert.equal(useApp.getState().bots.example.color, "teal");
  await click(labeled("Back")); assert.equal(closes, 1); assert.equal(requests.length, 0);
  await key(labeled("blue"), "Escape"); assert.equal(closes, 2); assert.equal(requests.length, 0);
});

test("a Petdex pet that can't load says so and leaves the link to correct and retry", async () => {
  await render(h(AvatarEditorDialog, { initial: { shape: "ball", color: "teal" }, onSave: async () => {}, onClose() {} }));
  await click(button("Petdex"));
  await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
  assert.deepEqual(requests.filter(request => String(request.url).includes("petdex.dev")).map(request => [request.url, request.credentials, request.referrerPolicy]), [["https://petdex.dev/api/manifest", "omit", "no-referrer"]], "opening the tab asks Petdex for its pet list only, without cookies or referrer");
  await usePet("boba");
  assert.match(document.body.textContent, /Couldn't load that pet/); assert.equal(linkBox().value, "https://petdex.dev/pets/boba"); assert.equal(button("Use pet").disabled, false);
  await input(linkBox(), "https://example.com/pets/boba"); await click(button("Use pet"));
  assert.match(document.body.textContent, /isn't a Petdex pet link/);
  await usePet("no-such-pet");
  assert.match(document.body.textContent, /no pet called "no-such-pet"/);
});

// Live Petdex sheets are labelled version 1 but are 1536 × 2288 with 11 rows, and their rows are only partly filled. happy-dom has no canvas or image decoder, so stand in for both.
const petdexSheet = { width: 1536, height: 2288, close() {} };
// Source frames drawn onto each canvas size, and how many frames each atlas row really has (row 3 is a 4-frame wave).
let draws, framesInRow;
const stubSheet = t => {
  draws = []; framesInRow = { 3: 4, 4: 6, 8: 0 };
  const proto = window.HTMLCanvasElement.prototype as any, saved = [proto.getContext, proto.toDataURL, globalThis.createImageBitmap];
  globalThis.createImageBitmap = async () => petdexSheet;
  proto.getContext = function () {
    const canvas = this; let last = { sx: 0, sy: 0 };
    return { clearRect() {}, drawImage: (_bitmap, sx, sy, _sw, _sh, dx, dy) => { last = { sx, sy }; draws.push({ width: canvas.width, sx: sx / 192, sy: sy / 208, dx, dy }); },
      getImageData: () => ({ data: new Uint8ClampedArray(192 * 208 * 4).fill(last.sx / 192 < (framesInRow[last.sy / 208] ?? 8) ? 255 : 0) }) };
  };
  proto.toDataURL = function () { return `data:image/png;base64,${this.width}x${this.height}`; };
  t.after(() => { [proto.getContext, proto.toDataURL, globalThis.createImageBitmap] = saved; });
};
const openPetdex = async (onSave) => {
  await render(h(AvatarEditorDialog, { initial: { shape: "ball", color: "teal" }, onSave, onClose() {} }));
  await click(button("Petdex")); await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
};
const linkBox = () => document.querySelector<HTMLInputElement>('input[aria-label="Search Petdex or paste a pet link"]')!;
// Paste a pet's link and press Use; resolves once the pick has settled.
const usePet = async (slug) => { await input(linkBox(), `https://petdex.dev/pets/${slug}`); await click(button("Use pet")); await act(async () => new Promise(resolve => setTimeout(resolve, 0))); };
const startPet = async (slug) => { await input(linkBox(), `https://petdex.dev/pets/${slug}`); await click(button("Use pet")); };
const slowPet = (slug) => { let release; const inner = handleRequest; handleRequest = async (url, init) => url.includes(slug) ? new Promise(resolve => { release = () => resolve(new Response("sheet")); }) : inner(url, init); return () => act(async () => { release(); await new Promise(resolve => setTimeout(resolve, 0)); }); };

test("Petdex loads Boba and Nukey from the sheet's real 11-row layout, saving a 768x672 sheet that stretches a short row's frames", async t => {
  stubSheet(t); const saved = [];
  await openPetdex(async draft => { saved.push(draft); });
  handleRequest = (inner => async (url, init) => url.includes("boba") ? new Response("sheet") : inner(url, init))(handleRequest);
  for (const name of ["boba", "nukey"]) {
    await usePet(name);
    assert.doesNotMatch(document.body.textContent, /Couldn't load that pet/, `${name} loads`);
  }
  await click(button("Done"));
  assert.equal(saved.length, 1); assert.equal(saved[0].avatarPetdex, "data:image/png;base64,768x672"); assert.equal(saved[0].avatarImage, "data:image/png;base64,256x256");
  // Atlas row 3 is the second saved row (dy 96): its four frames stretch over all eight columns, 0 0 1 1 2 2 3 3; row 4's six frames play 0 0 1 2 3 3 4 5.
  const wave = draws.filter(draw => draw.width === 768 && draw.dy < 192 && draw.dy >= 96).slice(-8);
  assert.deepEqual(wave.map(draw => draw.sx), [0, 0, 1, 1, 2, 2, 3, 3]); assert.ok(wave.every(draw => draw.sy === 3));
  assert.deepEqual(draws.filter(draw => draw.width === 768 && draw.dy >= 192 && draw.dy < 288).slice(-8).map(draw => draw.sx), [0, 0, 1, 2, 3, 3, 4, 5]);
  const blank = draws.filter(draw => draw.width === 768 && draw.dy >= 576).slice(-8);
  assert.ok(blank.every(draw => draw.sy === 0), "a pet with an empty row plays its idle row there"); assert.deepEqual(blank.map(draw => draw.sx), [0, 1, 2, 3, 4, 5, 6, 7]);
  const idle = draws.filter(draw => draw.width === 768 && draw.dy < 96).slice(-8);
  assert.deepEqual(idle.map(draw => draw.sx), [0, 1, 2, 3, 4, 5, 6, 7], "a full row plays as drawn");
});

test("a Petdex pet that finishes loading after leaving the tab doesn't change the avatar", async t => {
  stubSheet(t); const saved = [];
  await openPetdex(async draft => { saved.push(draft); });
  const finish = slowPet("nukey");
  await startPet("nukey");
  await click([...document.querySelectorAll('[role="tab"]')].find(tab => tab.textContent.startsWith("Bot"))); await click(button("Reset to default"));
  await finish();
  await click(button("Done"));
  assert.equal(saved.length, 1, "the reset is what gets saved");
  assert.equal(saved[0].avatarPetdex, null, "not the pet that arrived late"); assert.equal(saved[0].avatarImage, null);
});

test("Reset on the Petdex tab drops a pet still downloading", async t => {
  stubSheet(t); const saved = [];
  await openPetdex(async draft => { saved.push(draft); });
  const finish = slowPet("nukey");
  await startPet("nukey");
  await click(button("Reset"));
  assert.equal(linkBox().disabled, false); assert.equal(status(), "", "the link box is usable again at once");
  await finish();
  await click(button("Done"));
  assert.ok(requests.find(request => request.url === "https://assets.petdex.dev/pets/nukey/sprite.webp").signal.aborted, "Reset stops the download");
  assert.equal(saved.length, 1); assert.equal(saved[0].avatarPetdex, null, "the late pet doesn't undo the reset");
});

test("Leaving the Petdex tab for Upload doesn't leave Done waiting on the abandoned download", async t => {
  stubSheet(t);
  await openPetdex(async () => {});
  slowPet("nukey");
  await startPet("nukey"); assert.equal(button("Done").disabled, true);
  await click([...document.querySelectorAll('[role="tab"]')].find(tab => tab.textContent.startsWith("Upload")));
  assert.equal(button("Done").disabled, false);
});

test("Done waits for a pet that is still downloading, then saves it", async t => {
  stubSheet(t); const saved = [];
  await openPetdex(async draft => { saved.push(draft); });
  const finish = slowPet("nukey");
  await startPet("nukey");
  assert.equal(button("Done").disabled, true, "Done can't close over the pick while it loads");
  await finish();
  assert.equal(button("Done").disabled, false); await click(button("Done"));
  assert.equal(saved[0].avatarPetdex, "data:image/png;base64,768x672");
});

const status = () => document.querySelector('[role="status"].avatar-busy')?.textContent ?? "";

test("the Petdex tab shows one loading status while a pet loads, outside the scrolling choices", async t => {
  stubSheet(t);
  await openPetdex(async () => {});
  const row = document.querySelector('[role="status"].avatar-busy');
  assert.ok(row && !row.closest(".avatar-editor-body"), "the row stays in view however far the body is scrolled"); assert.equal(status(), "");
  const finish = slowPet("nukey");
  await startPet("nukey");
  assert.match(status(), /Loading nukey…/); assert.ok(document.querySelector(".avatar-busy .avatar-draw-progress"), "the same moving bar a drawing shows");
  await finish();
  assert.equal(status(), "");
});

test("pasting a Petdex link into the box uses that pet at once", async t => {
  stubSheet(t); const saved = [];
  await openPetdex(async draft => { saved.push(draft); });
  await act(async () => { linkBox().dispatchEvent(Object.assign(new window.Event("paste", { bubbles: true, cancelable: true }), { clipboardData: { getData: () => "https://petdex.dev/pets/nukey", files: [] } })); await new Promise(resolve => setTimeout(resolve, 0)); });
  await click(button("Done"));
  assert.equal(saved[0].avatarPetdex, "data:image/png;base64,768x672");
});

const pasteInto = async (target, text, files = []) => { const event = Object.assign(new window.Event("paste", { bubbles: true, cancelable: true }), { clipboardData: { getData: () => text, files } }); await act(async () => { target.dispatchEvent(event); await new Promise(resolve => setTimeout(resolve, 0)); }); return event; };

test("submitting a link that isn't a pet cancels the pick still loading before it", async t => {
  stubSheet(t); const saved = [];
  await openPetdex(async draft => { saved.push(draft); });
  const finish = slowPet("nukey");
  await startPet("nukey");
  assert.equal(status(), "Loading nukey…");
  await input(linkBox(), "https://example.com/pets/nukey"); await click(button("Use pet"));
  assert.match(document.body.textContent, /isn't a Petdex pet link/); assert.equal(status(), "", "no longer loading");
  await finish();
  await click(button("Done"));
  assert.ok(!saved.some(draft => draft.avatarPetdex), "the first pet doesn't arrive over the error");
});

test("Reset on the Petdex tab clears the link and its error", async () => {
  await openPetdex(async () => {});
  await usePet("boba");
  assert.match(document.body.textContent, /Couldn't load that pet/);
  await click(button("Reset"));
  assert.equal(linkBox().value, ""); assert.doesNotMatch(document.body.textContent, /Couldn't load that pet/);
});

test("pasting into the Petdex box only takes a pet link, and never an image", async t => {
  stubSheet(t);
  await openPetdex(async () => {});
  const half = await pasteInto(linkBox(), "petdex.dev/pets/");
  assert.equal(half.defaultPrevented, false, "half a link is left to the browser");
  assert.equal(status(), "");
  await pasteInto(linkBox(), "https://petdex.dev/pets/nukey", [new window.File(["x"], "a.png", { type: "image/png" })]);
  assert.equal(linkBox().value, "", "a copied picture's text isn't taken as a pet");
  assert.deepEqual(requests.filter(request => String(request.url).includes("petdex.dev")).map(request => request.url), ["https://petdex.dev/api/manifest"], "and asks Petdex for no sheet");
});

test("the Petdex tab lists pets from Petdex's list with each one's credit and licence, and picking one shows its credit", async t => {
  stubSheet(t); const saved = [];
  handleRequest = (inner => async (url, init) => url === "https://petdex.dev/api/manifest" ? Response.json({ pets: [
    { slug: "boba", displayName: "Boba", submittedBy: "Ada", license: "cc-by", spritesheetUrl: "https://assets.petdex.dev/pets/boba/sprite.webp" },
    { slug: "nukey", displayName: "Nukey", submittedBy: "Grace", spritesheetUrl: "https://assets.petdex.dev/pets/nukey/sprite.webp" },
    { slug: "evil", displayName: "Evil", submittedBy: "Mallory", spritesheetUrl: "https://evil.example/sprite.webp" },
  ] }) : url.includes("boba") ? new Response("sheet") : inner(url, init))(handleRequest);
  await openPetdex(async draft => { saved.push(draft); });
  const list = () => document.querySelector('ul[aria-label="Petdex pets"]');
  assert.deepEqual([...list().querySelectorAll("button")].map(item => item.textContent), ["Bobaby Ada · Licence: CC BY", "Nukeyby Grace · Licence not listed on Petdex"], "pets with a sheet off assets.petdex.dev aren't offered");
  await input(linkBox(), "grace");
  assert.deepEqual([...list().querySelectorAll("button")].map(item => item.querySelector(".avatar-petdex-name").textContent), ["Nukey"], "search matches the creator too");
  await click(button("Use pet")); await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
  assert.doesNotMatch(document.body.textContent, /no pet called/, "submitting a search with one match uses that pet, even when the words look like a slug");
  assert.ok(requests.some(request => request.url === "https://assets.petdex.dev/pets/nukey/sprite.webp"));
  requests.length = 0;
  await input(linkBox(), "");
  await click([...list().querySelectorAll("button")].find(item => item.textContent.startsWith("Boba"))); await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
  assert.equal(document.querySelector("[data-petdex-credit]").textContent, "Using Bobaby Ada · Licence: CC BY");
  assert.equal([...list().querySelectorAll("button")].find(item => item.textContent.startsWith("Boba")).getAttribute("aria-pressed"), "true");
  await click(button("Done"));
  assert.equal(saved[0].avatarPetdex, "data:image/png;base64,768x672");
  assert.deepEqual(requests.filter(request => String(request.url).includes("petdex.dev")).map(request => request.url), ["https://assets.petdex.dev/pets/boba/sprite.webp"], "then the picked pet's sheet, without fetching the list again");
});

test("the Petdex tab still takes a pasted link when Petdex's list can't load", async () => {
  handleRequest = (inner => async (url, init) => url === "https://petdex.dev/api/manifest" ? new Response("", { status: 503 }) : inner(url, init))(handleRequest);
  await openPetdex(async () => {});
  assert.match(document.body.textContent, /Couldn't load the Petdex gallery\. You can still paste a pet's link\./);
});

test("a sheet in a layout Threebot can't use says so, not that the connection failed", async t => {
  stubSheet(t);
  await openPetdex(async () => {});
  const original = { ...petdexSheet }; Object.assign(petdexSheet, { width: 100, height: 100 });
  t.after(() => { Object.assign(petdexSheet, original); });
  await usePet("nukey");
  assert.match(document.body.textContent, /isn't in a layout Threebot can use/); assert.doesNotMatch(document.body.textContent, /Check your connection/);
});

test("an image that couldn't be read doesn't leave its error on the other tabs", async () => {
  await openPetdex(async () => {});
  const big = new window.File(["x"], "a.png", { type: "image/png" }); Object.defineProperty(big, "size", { value: 26 * 1024 * 1024 });
  await act(async () => { document.querySelector(".avatar-editor").dispatchEvent(Object.assign(new window.Event("paste", { bubbles: true, cancelable: true }), { clipboardData: { files: [big] } })); await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.match(document.body.textContent, /smaller than 25 MB/);
  await click([...document.querySelectorAll('[role="tab"]')].find(tab => tab.textContent.startsWith("Upload"))); await click(button("Petdex"));
  assert.doesNotMatch(document.body.textContent, /smaller than 25 MB/);
});

test("a pet's sheet is requested without cookies or referrer, and refuses redirects", async t => {
  stubSheet(t);
  await openPetdex(async () => {});
  await usePet("nukey");
  const sheet = requests.find(request => request.url === "https://assets.petdex.dev/pets/nukey/sprite.webp");
  assert.deepEqual([sheet.credentials, sheet.referrerPolicy, sheet.redirect], ["omit", "no-referrer", "error"]);
});

test("a pick dropped while its sheet downloads is never decoded", async t => {
  stubSheet(t); const saved = [];
  await openPetdex(async draft => { saved.push(draft); });
  let decodes = 0; globalThis.createImageBitmap = async () => { decodes++; return petdexSheet; };
  const finish = slowPet("nukey");
  await startPet("nukey"); await click(button("Reset")); await finish();
  assert.equal(decodes, 0);
  await click(button("Done"));
  assert.equal(saved[0].avatarPetdex, null, "and doesn't arrive over the reset");
});

test("a pick dropped while its picture is decoding doesn't arrive", async t => {
  stubSheet(t); const saved = [];
  await openPetdex(async draft => { saved.push(draft); });
  let decoded; globalThis.createImageBitmap = () => new Promise<any>(resolve => { decoded = () => resolve(petdexSheet); });
  await startPet("nukey"); await act(async () => new Promise(resolve => setTimeout(resolve, 0))); await click(button("Reset"));
  await act(async () => { decoded(); await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.ok(!document.body.innerHTML.includes("256x256"), "it never becomes the avatar");
  await click(button("Done"));
  assert.equal(saved[0].avatarPetdex, null);
});

test("a pick dropped while the pet list is still loading never asks for its sheet", async t => {
  stubSheet(t); const saved = [];
  await openPetdex(async draft => { saved.push(draft); });
  // An empty list cache needs one failed fetch first.
  const inner = handleRequest, isList = url => url.endsWith("/api/manifest");
  handleRequest = async (url, init) => isList(url) ? new Response("", { status: 503 }) : inner(url, init);
  await usePet("ghost");
  let list; handleRequest = async (url, init) => isList(url) ? new Promise(resolve => { list = () => resolve(inner(url, init)); }) : inner(url, init);
  await startPet("nukey"); await click(button("Reset")); await act(async () => { list(); await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.equal(requests.filter(request => String(request.url).includes("sprite")).length, 0, "no sheet is asked for");
  await click(button("Done"));
  assert.equal(saved[0].avatarPetdex, null);
});

test("a dropped pick finishing doesn't clear the loading row of the pick that replaced it", async t => {
  stubSheet(t);
  await openPetdex(async () => {});
  const finishNukey = slowPet("nukey"), finishBoba = slowPet("boba");
  await startPet("nukey"); await startPet("boba");
  assert.equal(status(), "Loading boba…");
  await finishNukey();
  assert.equal(status(), "Loading boba…", "the first pick is gone, the second is still loading");
  await finishBoba();
  assert.equal(status(), "");
});

test("under reduced motion a Petdex avatar is the saved still, follows the setting live, and stops listening when it goes", async t => {
  const still = "/api/bots/example/avatar/" + "a".repeat(64) + ".png", sheet = "/api/bots/example/avatar/" + "b".repeat(64) + ".png";
  const motion = stubMotion(t, true);
  await render(h(Avatar, { shape: "sphere", color: "teal", picture: still, petdex: sheet, size: 64 }));
  assert.ok(document.querySelector(`img[src="${still}"]`)); assert.ok(!document.querySelector(`img[src="${sheet}"]`)); assert.ok(!document.querySelector(".petdex-sprites"));
  await motion.change(false);
  assert.ok(document.querySelector(`img[src="${sheet}"]`), "motion allowed again: the sheet loads");
  await motion.change(true);
  assert.ok(!document.querySelector(`img[src="${sheet}"]`), "and reduced again: back to the still");
  await render(h("div"));
  assert.equal(motion.listeners.size, 0);
});


test("reading a pasted image shows the same status on any tab, and never names a pet that Reset dropped", async t => {
  stubSheet(t);
  const url = URL as any, global = globalThis as any, saved = [url.createObjectURL, url.revokeObjectURL, global.Image];
  url.createObjectURL = () => "blob:image"; url.revokeObjectURL = () => {}; global.Image = class { decode() { return new Promise(() => {}); } set src(_) {} };
  t.after(() => { [url.createObjectURL, url.revokeObjectURL, global.Image] = saved; });
  const paste = () => act(async () => { document.querySelector(".avatar-editor").dispatchEvent(Object.assign(new window.Event("paste", { bubbles: true, cancelable: true }), { clipboardData: { files: [new window.File(["x"], "a.png", { type: "image/png" })] } })); });
  await openPetdex(async () => {});
  slowPet("nukey");
  await startPet("nukey"); await click(button("Reset"));
  await paste();
  assert.equal(status(), "Reading image…", "not the pet that Reset dropped");
  await click([...document.querySelectorAll('[role="tab"]')].find(tab => tab.textContent.startsWith("Bot")));
  assert.equal(status(), ""); await paste();
  assert.equal(status(), "Reading image…", "also from the Bot tab");
});

test("a failed save is shown inside the editor, where the fixed-size dialog doesn't clip it", async () => {
  await render(h(AvatarEditorDialog, { initial: { shape: "cat", color: "red" }, onSave: async () => { throw Error("Disk full"); }, onClose() {} }));
  await click(button("Reset")); await click(button("Done"));
  assert.match(document.querySelector(".avatar-editor > .avatar-editor-error")?.textContent ?? "", /Disk full/);
  assert.ok(!document.querySelector(".dialog-body > .avatar-editor-error"));
});

// This window defaults to reduced motion, so a test that cares says which it wants.
const stubMotion = (t, reduce) => {
  const original = window.matchMedia, listeners = new Set(), media = { matches: reduce, media: "", addEventListener: (_type, listener) => listeners.add(listener), removeEventListener: (_type, listener) => listeners.delete(listener) };
  window.matchMedia = (() => media) as any; t.after(() => { window.matchMedia = original; });
  return { media, listeners, change: (matches) => act(async () => { media.matches = matches; listeners.forEach((listener: any) => listener({ matches })); }) };
};

test("a saved Petdex still stays visible while its animation is unavailable", async t => {
  stubMotion(t, false);
  const still = "/api/bots/example/avatar/" + "a".repeat(64) + ".png", sheet = "/api/bots/example/avatar/" + "b".repeat(64) + ".png";
  await render(h(Avatar, { shape: "sphere", color: "teal", picture: still, petdex: sheet, size: 64 }));
  const loader = () => document.querySelector(`img[src="${sheet}"]`), shown = () => document.querySelector(`img[src="${still}"]`);
  assert.ok(shown() && !document.querySelector(".petdex-sprites"), "the still shows while the sheet loads");
  await act(async () => loader().dispatchEvent(new window.Event("error")));
  assert.ok(shown() && !document.querySelector(".petdex-sprites"), "and stays when it fails, not a blank circle");
  await act(async () => loader().dispatchEvent(new window.Event("load")));
  assert.ok(document.querySelector(".petdex-sprites") && !shown(), "the animation replaces it once the sheet is there");
});

test("small and still Petdex avatars show the saved still without loading the sheet or asking Petdex for anything", async t => {
  stubMotion(t, false);
  const still = "/api/bots/example/avatar/" + "a".repeat(64) + ".png", sheet = "/api/bots/example/avatar/" + "b".repeat(64) + ".png";
  await render(h("div", null, h(Avatar, { shape: "sphere", color: "teal", picture: still, petdex: sheet, size: 16 }), h(Avatar, { shape: "sphere", color: "teal", picture: still, petdex: sheet, size: 64, still: true })));
  assert.equal(document.querySelectorAll(`img[src="${still}"]`).length, 2); assert.ok(!document.querySelector(`img[src="${sheet}"]`));
  assert.deepEqual(requests.filter(request => String(request.url).includes("petdex.dev")), []);
});

test("profile avatar Done publishes the confirmed choice and keeps failures retryable", async () => {
  let closes = 0, fail = true, saved = { ...avatarBot };
  useApp.setState({ bots: { example: avatarBot } });
  handleRequest = async (url, init) => {
    if (url === "/api/bots/example" && init.method === "PUT") {
      if (fail) return Response.json({ error: "Avatar storage unavailable" }, { status: 503 });
      saved = { ...saved, ...JSON.parse(init.body) }; return Response.json(saved);
    }
    if (url === "/api/bots") return Response.json({ bots: [saved] });
    throw Error(`Unexpected request ${url}`);
  };
  await render(h(AvatarDialog, { bot: avatarBot, onClose: () => closes++ }));
  await click(labeled("blue")); await click(button("Done"));
  assert.match(document.querySelector('[role="alert"]').textContent, /Avatar storage unavailable/);
  assert.equal(closes, 0); assert.equal(labeled("blue").getAttribute("aria-pressed"), "true");
  assert.equal(useApp.getState().bots.example.color, "teal"); assert.equal(button("Done").disabled, false);
  fail = false; await click(button("Done"));
  assert.equal(closes, 1); assert.equal(useApp.getState().bots.example.color, "blue");
  assert.deepEqual(requests.filter(request => request.method === "PUT").map(request => JSON.parse(request.body)), [{ shape: "sphere", color: "blue", avatarImage: null, avatarPetdex: null, avatarAnimation: null }, { shape: "sphere", color: "blue", avatarImage: null, avatarPetdex: null, avatarAnimation: null }]);
});

// Three drawn looks with distinct bodies, so the preview's outline says which one it shows.
const look = (id, name, path) => ({ version: 1, id, name, body: { path }, eyes: { x: 50, y: 50, spacing: 15, scale: 1 } });
const savedLook = look("own-saved", "Saved", "M32 12 C56 6 86 16 88 42 C90 68 72 90 48 90 C24 90 10 72 12 50 C14 30 18 16 32 12 Z");
const drawnLooks = [look("drawn-1", "Tall", "M50 10 C72 10 88 22 88 38 L82 42 C84 68 70 90 50 90 C30 90 16 68 18 42 L12 38 C12 22 28 10 50 10 Z"), look("drawn-2", "Round", "M50 14 C74 14 90 30 90 54 C90 76 74 88 50 88 C26 88 10 76 10 54 C10 30 26 14 50 14 Z")];
test("the editor previews the selected drawing on the left, with one selection and open eyes", async () => {
  const style = document.createElement("style"); style.textContent = await readFile(new URL("../src/components/avatar-editor.css", import.meta.url), "utf8"); document.head.append(style);
  try {
    const initial = { shape: "object:own-saved", color: "brown", avatarImage: null, avatarDefinition: savedLook };
    const drawing = { description: "a cat", options: drawnLooks.map((definition) => ({ status: "ready", definition })) };
    let closed = 0;
    await render(h(AvatarEditorDialog, { initial, shared: [savedLook], draw: { drawing, start() {}, retry() {}, discard() {} }, onSave: async () => assert.fail("nothing is saved without Use or Done"), onClose: () => { closed++; } }));
    // Each look's scene carries an id made from its outline.
    const scene = (el) => el.querySelector("[data-avatar-scene]").getAttribute("data-avatar-scene");
    const preview = () => scene(document.querySelector(".avatar-editor-preview"));
    const selected = () => [...document.querySelectorAll('.avatar-drawn [aria-pressed="true"]')].map((el) => el.getAttribute("aria-label"));
    const show = async (definition) => { const probe = document.createElement("div"); document.body.append(probe); const r = createRoot(probe);
      await act(async () => r.render(h(AvatarEditorDialog, { initial: { ...initial, shape: `object:${definition.id}`, avatarDefinition: definition }, onSave: async () => {}, onClose() {} })));
      const html = scene([...document.querySelectorAll(".avatar-editor-preview")].at(-1)); await act(async () => r.unmount()); probe.remove(); return html; };
    const [saved, tall, round] = [await show(savedLook), await show(drawnLooks[0]), await show(drawnLooks[1])];
    assert.notEqual(saved, tall); assert.notEqual(tall, round);
    // A finished drawing is the one selection, and the big avatar shows it.
    assert.deepEqual(selected(), ["Option 1 of 2: Tall"]);
    assert.equal(preview(), tall);
    await click(labeled("Option 2 of 2: Round"));
    assert.deepEqual(selected(), ["Option 2 of 2: Round"]);
    assert.equal(preview(), round);
    // Picking the saved look moves the one selection back to it.
    await click(labeled("Saved"));
    assert.deepEqual(selected(), ["Saved"]);
    assert.equal(preview(), saved);
    await click(labeled("Option 1 of 2: Tall"));
    assert.equal(preview(), tall);
    // The small preview rests with open eyes, cut out in an opaque surface colour, never the translucent hover tint.
    const card = document.querySelector(".avatar-draw-preview");
    assert.equal(card.querySelector("[data-avatar-state]").getAttribute("data-avatar-state"), "idle");
    assert.doesNotMatch(style.textContent.match(/\.avatar-draw-preview \{[^}]*\}/)[0], /--bot-eye-bg/);
    for (const [, value] of style.textContent.matchAll(/--bot-eye-bg:\s*([^;}]+)/g)) assert.doesNotMatch(value, /--bg-(hover|active)/);
    await click(labeled("Close"));
    assert.equal(closed, 1);
  } finally { style.remove(); }
});

// On a phone, Bot details show Edit, which opens Edit Bot; its avatar editor must offer drawing too.
test("Edit Bot's avatar editor offers Draw a new object and names the drawing model, which Change opens in Settings", async () => {
  const luna = { instanceId: "codex", driver: "codex", displayName: "Codex", enabled: true, status: "ready", models: [{ slug: "gpt-6-luna", name: "GPT-6 Luna" }] };
  useApp.setState({ bots: { example: { ...avatarBot, projectId: "project-example" } }, providers: [luna], dialog: { kind: "rename-bot", slug: "example" } });
  await render(h(RenameBotDialog, { slug: "example" }));
  await click(labeled("Edit Bot avatar"));
  const editor = [...document.querySelectorAll('[role="dialog"]')].at(-1);
  assert.match(editor.textContent, /Drawn by your Bots/);
  await click(labeled("Draw a new object", editor));
  assert.ok(labeled("Describe the new object", editor));
  assert.match(editor.querySelector(".avatar-draw-model").textContent, /^Drawn with GPT-6 Luna · Change$/);
  await click(button("Change", editor));
  assert.equal(useApp.getState().dialog, "settings");
  assert.equal(useApp.getState().settingsPane, "models");
});

test("the Settings overview leads to Models, where the avatar drawing model is chosen", async () => {
  await render();
  await click([...document.querySelectorAll("button")].find((el) => el.textContent.startsWith("Models")));
  assert.equal(useApp.getState().settingsPane, "models");
  assert.match(document.body.textContent, /Avatar drawing model/);
  assert.match(document.body.textContent, /Default model/);
  assert.match(document.body.textContent, /Draws the avatars you describe in a Bot's avatar editor/);
  await click(labeled("Back")); assert.equal(useApp.getState().settingsPane, "overview");
});

test("computed dialog/grid constraints fit phone and landscape widths", async () => {
  // happy-dom skips CSS @layer blocks; unwrap @layer components when injecting raw CSS here.
  const mobileSettingsCss = (await readFile(new URL("../src/mobile-settings.css", import.meta.url), "utf8")).replace(/@layer\s+components\s*\{([\s\S]*?)\n\}/g, "$1");
  const style = document.createElement("style"); style.textContent = mobileSettingsCss + await readFile(new URL("../src/components/avatar-editor.css", import.meta.url), "utf8"); document.head.append(style);
  try {
    await render(h(Modal, { title: "Avatar", onClose: () => {} }, h(AvatarPicker, { shape: "sphere", color: "teal", onChange: () => {} })));
    for (const [width, height, safeLeft, safeRight] of [[320, 568, 0, 0], [360, 640, 0, 0], [390, 844, 0, 0], [412, 915, 0, 0], [844, 390, 44, 44]]) {
      window.happyDOM.setWindowSize({ width, height });
      await render(h(Modal, { key: width, title: "Avatar", onClose: () => {}, className: "w-[440px] max-w-full" }, h(AvatarPicker, { shape: "sphere", color: "teal", onChange: () => {} })));
      const panel = document.querySelector('[data-bot-modal]'), grid = getComputedStyle(document.querySelector(".avatar-shapes"));
      assert.ok(getComputedStyle(panel).maxWidth === "100%" || getComputedStyle(panel).maxWidth.includes(`${width}px`), "sheet is constrained to the viewport"); assert.equal(getComputedStyle(panel.parentElement).gridTemplateColumns, "minmax(0, 1fr)"); assert.equal(grid.justifyContent, "center");
      assert.equal(grid.gridTemplateColumns, "repeat(10, minmax(0, 1fr))");
      assert.ok(getComputedStyle(panel).maxHeight === "100%" || getComputedStyle(panel).maxHeight.includes("100dvh"));
    }
  } finally { style.remove(); window.happyDOM.setWindowSize({ width: 390, height: 844 }); }
});

test("Executor on without its token is one quiet notice in Connected, and a failed read can be retried", async () => {
  let answer: () => Response = () => Response.json({ error: "Service unavailable" }, { status: 503 });
  handleRequest = appsRequests(() => answer());
  useApp.setState({ executorConfigured: true });
  await openApps();
  assert.match(document.body.textContent!, /Couldn't complete the apps request/);
  answer = () => Response.json({ configured: true, hasToken: false });
  await click(button("Retry")); await settleApps();
  assert.match(document.body.textContent!, /Hosted apps are on, but Executor isn't signed in on this computer yet/);
  assert.doesNotMatch(document.body.textContent!, /Apps aren't set up yet|Couldn't complete/);
  assert.ok(tab("Connected (0)"));
});

test("Browse offers no local twin while Executor's own list is still loading", async () => {
  const slack = { id: "app_slack", slug: "slack", name: "Slack", status: "connected", requirements: [] };
  let release: () => void = () => {};
  const status = new Promise<Response>((resolve) => { release = () => resolve(Response.json({ configured: true, hasToken: true, connections: [slack] })); });
  handleRequest = appsRequests((url) => url === "/api/executor" ? status : Response.json({ entries: [] }));
  useApp.setState({ executorConfigured: true });
  await openApps(); await click(tab("Browse")); await settleApps();
  assert.equal(document.querySelector('[data-app="slack"]'), null, "local Slack isn't offered before hosted Slack is known");
  release(); await settleApps();
  assert.equal(document.querySelector('[data-app="slack"]')!.getAttribute("data-source"), "executor");
});

test("a hosted app list Executor couldn't fully read is shown as a problem with Retry, not as an empty list", async () => {
  handleRequest = appsRequests((url) => url === "/api/executor" ? Response.json({ configured: true, hasToken: true, connections: [], error: "Connection list failed" }) : Response.json({ entries: [] }));
  useApp.setState({ executorConfigured: true });
  await openApps();
  const alert = document.querySelector('[role="alert"]')!;
  assert.match(alert.textContent!, /Some hosted app details couldn't be checked/);
  assert.ok(button("Retry", alert));
});

test("hosted apps merge into Connected and Browse, one card per app, with the local twin only behind its sheet", async () => {
  const gmail = { id: "app_gmail", slug: "gmail", name: "Gmail", status: "connected", requirements: [{ id: "google", scope: "user", name: "Google account", cardinality: "one", accounts: [{ id: "me", name: "person@example.test", linked: true, signIn: "saved" }] }] };
  const slack = { id: "app_slack", slug: "slack", name: "Slack", status: "needs-connection", requirements: [{ id: "slack", scope: "user", name: "Slack workspace", cardinality: "one", accounts: [] }] };
  handleRequest = appsRequests((url, init) => {
    if (url === "/api/executor") return Response.json({ configured: true, hasToken: true, connections: [gmail] });
    if (url.startsWith("/api/executor/catalog")) return Response.json({ entries: [{ id: "gmail", name: "Gmail", description: "Mail", icon: null, auth: ["oauth"] }, { id: "slack", name: "Slack", description: "Team chat", icon: null, auth: ["oauth"] }] });
    if (url === "/api/executor/install" && init.method === "POST") return Response.json({ app: slack });
    if (url === "/api/executor/apps/app_slack") return Response.json({ app: slack });
    if (url === "/api/executor/apps/app_gmail") return Response.json({ app: gmail });
    throw new Error(`Unexpected request: ${url}`);
  });
  useApp.setState({ executorConfigured: true });
  await openApps();
  const row = document.querySelector('[data-hosted-app="app_gmail"]')!;
  assert.match(row.textContent!, /person@example\.test · hosted/);
  assert.equal(row.querySelector('[role="switch"]'), null, "a hosted app has no switch");
  assert.ok(labeled("Manage Gmail"));
  assert.ok(tab("Connected (1)"));

  await click(tab("Browse")); await settleApps();
  assert.equal(document.querySelectorAll('[data-app="slack"]').length, 1, "one Slack, not the hosted one and the local one");
  assert.equal(document.querySelector('[data-app="slack"]')!.getAttribute("data-source"), "executor");
  assert.equal(document.querySelectorAll('[data-app="gmail"]').length, 1);
  assert.equal(labeled("Manage Gmail")!.textContent, "Connected");
  assert.equal(document.querySelector('[data-app="github"]')!.getAttribute("data-source"), "mcp", "official MCP servers stay MCP");
  assert.doesNotMatch(document.body.textContent!, /api\.githubcopilot\.com/, "no address lines on cards");

  await click(labeled("Connect Slack")); await settleApps();
  assert.equal(requests.filter((request) => request.url === "/api/executor/install").length, 1);
  const sheet = [...document.querySelectorAll('[role="dialog"]')].at(-1)!;
  assert.match(sheet.textContent!, /Slack workspace/);
  assert.ok(button("Use local MCP instead", sheet));
  // Once the sheet reads Slack as signed in, its local twin is no longer offered.
  slack.status = "connected"; await act(async () => window.dispatchEvent(new window.Event("focus"))); await settleApps();
  assert.equal(button("Use local MCP instead", [...document.querySelectorAll('[role="dialog"]')].at(-1)!), undefined);
  slack.status = "needs-connection"; await act(async () => window.dispatchEvent(new window.Event("focus"))); await settleApps();
  await click(button("Use local MCP instead", sheet)); await settleApps();
  assert.match([...document.querySelectorAll('[role="dialog"]')].at(-1)!.textContent!, /Security Review · Slack/, "the local twin is reviewed before anything is saved");
  assert.equal(requests.filter((request) => request.url.startsWith("/api/mcp/servers")).length, 0);
});

test("a T3 Code that can't manage MCP servers still shows its hosted apps", async () => {
  const gmail = { id: "app_gmail", slug: "gmail", name: "Gmail", status: "connected", requirements: [] };
  const hosted = appsRequests((url) => url === "/api/executor" ? Response.json({ configured: true, hasToken: true, connections: [gmail] })
    : url.startsWith("/api/executor/catalog") ? Response.json({ entries: [{ id: "gmail", name: "Gmail", description: "Mail", icon: null, auth: ["oauth"] }] })
    : Response.json({ app: gmail }));
  handleRequest = (url, init) => url === "/api/mcp" ? Response.json({ supported: false, servers: {}, projects: {} }) : hosted(url, init);
  useApp.setState({ executorConfigured: true });
  await openApps();
  assert.ok(document.querySelector('[data-hosted-app="app_gmail"]'), "the hosted app is listed");
  assert.match(document.body.textContent!, /can't manage MCP servers/);
  assert.equal(button("Add custom MCP…"), undefined);
  await click(tab("Browse")); await settleApps();
  assert.deepEqual([...document.querySelectorAll("[data-app]")].map((card) => card.getAttribute("data-app")), ["gmail"], "only hosted apps can be connected here");
});

test("Vault generates only on save, with explicit site rules and no secret in the browser", async () => {
  useApp.setState({ settingsPane: "vault" });
  const login = { id: "generated", type: "login", title: "example.test", domain: "example.test", hasPassword: true, botCanRead: false };
  const defaultRequest = handleRequest;
  handleRequest = (url, init) => url === "/api/vault/generate" ? Response.json(login) : defaultRequest(url, init);
  await render(); await click(button("New item")); await click(button("Login"));
  const field = (name: string) => document.querySelector<HTMLInputElement>(`.vault-field-${name} input`);
  const writes = () => requests.filter(request => request.method === "POST");
  await click(button("Generate password"));
  assert.equal(button("Generate and save").disabled, true);
  assert.equal(field("password"), null);
  assert.equal(labeled("API token or key"), null);
  assert.equal(button("Add website"), undefined);
  assert.equal(field("length").value, "20");
  await input(field("website"), "https://example.test");
  await input(field("username-or-email"), "new-user");
  await input(field("length"), "11");
  assert.equal(button("Save").disabled, true);
  await input(field("length"), "16");
  await input(field("allowed-symbols"), "");
  assert.equal(writes().length, 0);
  await click(button("Generate and save"));
  assert.deepEqual(writes().map(req => [req.url, JSON.parse(req.body)]), [
    ["/api/vault/generate", { website: "https://example.test", username: "new-user", hints: "", length: 16, symbols: "" }],
  ]);
  assert.deepEqual(useApp.getState().vault, [login]);
  assert.ok(!requests.some(req => req.url.includes("reveal=")));
  await click(document.querySelector(".vault-items button"));
  await click(button("Edit"));
  assert.equal(button("Generate password"), undefined);
});

test("Vault preserves typed passwords and keeps conflicts open without retrying", async () => {
  useApp.setState({ settingsPane: "vault" });
  const defaultRequest = handleRequest;
  handleRequest = (url, init) => url === "/api/vault/generate"
    ? Response.json({ error: "Already saved" }, { status: 409 }) : defaultRequest(url, init);
  await render(); await click(button("New item")); await click(button("Login"));
  const password = document.querySelector(".vault-field-password input");
  await input(password, "typed-fixture");
  assert.equal(button("Generate password"), undefined);
  await input(password, "");
  await click(button("Generate password"));
  await click(button("Enter a password instead"));
  assert.ok(document.querySelector(".vault-field-password input"));
  await input(document.querySelector(".vault-field-website input"), "example.test");
  await input(document.querySelector(".vault-field-username-or-email input"), "new-user");
  await click(button("Generate password"));
  await click(button("Save"));
  assert.ok(button("Generate and save"));
  assert.equal(document.querySelector<HTMLInputElement>(".vault-field-username-or-email input").value, "new-user");
  assert.deepEqual(requests.filter(req => req.method === "POST").map(req => req.url), ["/api/vault/generate"]);
  assert.deepEqual(useApp.getState().vault, []);
});

test("Vault token toggle edits the form without submitting it", async () => {
  useApp.setState({ settingsPane: "vault" }); await render(); await click(button("New item")); await click(button("Login"));
  const sheet = [...document.querySelectorAll('[role="dialog"]')].at(-1);
  const website = [...sheet.querySelectorAll("label")].find((el) => el.textContent.startsWith("Website")).querySelector("input");
  await input(website, "https://example.test"); await click(labeled("API token or key"));
  assert.equal(labeled("API token or key").getAttribute("aria-checked"), "true");
  assert.equal(button("Generate password"), undefined);
  assert.equal(requests.filter((request) => request.method === "POST").length, 0);
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 2);
  await key(labeled("API token or key"), "Escape");
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 1);
});


test("New Bot keeps a live draft avatar and disables creation for empty or whitespace names", async () => {
  useApp.setState({ bots: { existing: { slug: "existing" } } });
  await render(h(NewBotDialog));
  const create = button("Create"), name = labeled("Name your Bot");
  assert.equal(create.disabled, true);
  await input(name, "   "); assert.equal(create.disabled, true);
  await input(name, "New lab Bot"); assert.equal(create.disabled, false);
  await click(document.querySelector(".new-bot-more-toggle"));
  assert.equal(document.querySelectorAll(".new-bot-sheet > .dialog-body .avatar-shapes button").length,14);
  await click(labeled("Edit Bot avatar"));
  await click(document.querySelector('.avatar-editor-sheet [aria-label="blue"]')); assert.equal(document.querySelector('.avatar-editor-sheet [aria-label="blue"]').getAttribute("aria-pressed"), "true");
  assert.equal(document.querySelectorAll(".avatar-editor-sheet .avatar-shapes button").length, 14);
  assert.equal(document.querySelectorAll(".avatar-editor-sheet .avatar-colors button").length, 12, "eleven swatches and the custom one");
  assert.equal(requests.length, 0, "editing the draft has no external writes");
});

test("New Bot opens collapsed, and More options still saves every field and imports", async (t) => {
  useApp.setState({ bots: { existing: { slug: "existing", name: "Existing", shape: "sphere", color: "teal", createdAt: "2026-01-01", mainThreadId: null } }, settings: { ...settings, sections: ["Work"] } });
  t.mock.method(t3, "dispatch", async () => ({}));
  const posted = [];
  const handleSettings = handleRequest;
  handleRequest = async (url, init) => {
    if (url === "/api/bots" && init.method === "POST") { const body = JSON.parse(init.body); posted.push(body); return Response.json({ slug: "made", createdAt: "2026-01-02", mainThreadId: "thread-made", ...body }); }
    if (url === "/api/bots") return Response.json({ bots: [] });
    return handleSettings(url, init);
  };
  await render(h(NewBotDialog));
  const toggle = () => document.querySelector<HTMLButtonElement>(".new-bot-more-toggle");
  // Collapsed by default: only the avatar, the name, "What is it for?" and Create.
  assert.equal(toggle().getAttribute("aria-expanded"), "false");
  for (const hidden of ["Section", "Import a JSON template"]) assert.equal(labeled(hidden), null, `${hidden} is behind More options`);
  assert.equal(button("Code Reviewer"), undefined);
  assert.equal(document.querySelector(".new-bot-sheet .avatar-shapes"), null);
  assert.equal(document.querySelectorAll(".new-bot-sheet textarea").length, 0);
  assert.doesNotMatch(document.body.textContent, /One line\. It appears|change all of this later/);
  await input(labeled("Name your Bot"), "Quick");
  await input(labeled("What is it for?"), "Typing does not open it");
  assert.equal(toggle().getAttribute("aria-expanded"), "false", "typing never expands More options");

  await click(toggle());
  assert.equal(toggle().getAttribute("aria-expanded"), "true");
  // Import fills every field from a bundle.
  const file = new window.File([JSON.stringify({ format: "threebot-bot-v1", name: "Imported", label: "From a file", shape: "gem", color: "blue", does: "Imported does", doesNot: "Imported doesNot", style: "Imported style" })], "bot.threebot.json", { type: "application/json" });
  const picker = labeled<HTMLInputElement>("Import a JSON template");
  await act(async () => { Object.defineProperty(picker, "files", { value: [file], configurable: true }); picker.dispatchEvent(new window.Event("change", { bubbles: true })); });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.equal(labeled<HTMLInputElement>("Name your Bot").value, "Imported");
  assert.deepEqual([...document.querySelectorAll<HTMLTextAreaElement>(".new-bot-sheet textarea")].map((el) => el.value), ["Imported does", "Imported doesNot"]);
  // Then edit each field by hand.
  const [does, doesNot] = [...document.querySelectorAll(".new-bot-sheet textarea")];
  await input(does, "Review diffs");
  await input(doesNot, "Never merge");
  await input(document.querySelector('.new-bot-sheet input[placeholder="Spanish, direct, technical."]'), "Short");
  await select("Section", "section:Work");
  const shapeButton = document.querySelector('.new-bot-sheet .avatar-shapes button[data-shape="star"]');
  await click(shapeButton);
  assert.equal(shapeButton.getAttribute("aria-pressed"), "true");
  // Collapsing keeps what was typed, and nothing reopens it.
  await click(toggle());
  assert.equal(toggle().getAttribute("aria-expanded"), "false");
  await input(labeled("Name your Bot"), "Saved Bot");
  assert.equal(toggle().getAttribute("aria-expanded"), "false");
  await click(button("Create"));
  assert.equal(posted.length, 1);
  assert.equal(posted[0].name, "Saved Bot");
  assert.equal(posted[0].label, "From a file");
  assert.equal(posted[0].section, "Work");
  assert.equal(posted[0].instructions, "## What this Bot does\nReview diffs\n\n## What this Bot doesn't do\nNever merge\n\n## How this Bot talks\nShort\n");
  assert.equal(posted[0].shape, "star");
  assert.equal(posted[0].color, "blue", "the imported color is kept");
});

test("New Bot drops a picked Petdex pet when a shape is chosen under More options, so Create sends no orphaned sheet", async (t) => {
  stubSheet(t);
  useApp.setState({ bots: { existing: { slug: "existing", name: "Existing", shape: "sphere", color: "teal", createdAt: "2026-01-01", mainThreadId: null } } });
  t.mock.method(t3, "dispatch", async () => ({}));
  const posted = [];
  const inner = handleRequest;
  handleRequest = async (url, init) => {
    if (url === "/api/bots" && init.method === "POST") { const body = JSON.parse(init.body); posted.push(body); return Response.json({ slug: "made", createdAt: "2026-01-02", mainThreadId: "thread-made", ...body }); }
    if (url === "/api/bots") return Response.json({ bots: [] });
    return inner(url, init);
  };
  await render(h(NewBotDialog));
  await input(labeled("Name your Bot"), "Pet Bot");
  await click(labeled("Edit Bot avatar"));
  await click(button("Petdex")); await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
  await usePet("nukey");
  await click(button("Done")); await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
  assert.ok(document.querySelector('[aria-label="Edit Bot avatar"] .petdex-avatar, [aria-label="Edit Bot avatar"] img'), "the pet is the draft avatar");
  await click(document.querySelector(".new-bot-more-toggle"));
  await click(document.querySelector('.new-bot-sheet .avatar-shapes button[data-shape="star"]'));
  assert.equal(document.querySelector('[aria-label="Edit Bot avatar"] .petdex-avatar'), null, "the preview is the shape, not the pet");
  await click(button("Create"));
  assert.equal(posted.length, 1);
  assert.equal(posted[0].shape, "star");
  assert.equal(posted[0].avatarImage ?? null, null);
  assert.equal(posted[0].avatarPetdex ?? null, null, "no sheet without its still");
});

test("New Bot offers a host machine only with another online direct machine, and sends its environmentId", async (t) => {
  const machine = (environmentId, over = {}) => ({ environmentId, label: environmentId, local: false, status: "online", lastSeenAt: null, t3Version: null, threebotVersion: null, laptop: false, route: "direct", paired: true, lastError: null, ...over });
  useApp.setState({ bots: { existing: { slug: "existing", name: "Existing", shape: "sphere", color: "teal", createdAt: "2026-01-01", mainThreadId: null } }, machines: [machine("env-local", { local: true, route: "local" }), machine("env-linked", { route: "linked" }), machine("env-asleep", { status: "asleep" })] });
  t.mock.method(t3, "dispatch", async () => ({}));
  const posted = [];
  const handleSettings = handleRequest;
  handleRequest = async (url, init) => {
    if (url === "/api/bots" && init.method === "POST") { const body = JSON.parse(init.body); posted.push(body); return Response.json({ slug: "made", createdAt: "2026-01-02", mainThreadId: "thread-made", ...body }); }
    if (url === "/api/bots") return Response.json({ bots: [] });
    return handleSettings(url, init);
  };
  await render(h(NewBotDialog));
  await click(document.querySelector(".new-bot-more-toggle"));
  assert.equal(labeled("Host machine"), null, "no other machine can host a Bot");
  await act(async () => { useApp.setState({ machines: [...useApp.getState().machines, machine("env-nas", { label: "NAS" })] }); });
  const host = labeled<HTMLSelectElement>("Host machine");
  assert.deepEqual([...host.options].map((o) => o.textContent), ["This machine", "NAS"]);
  assert.equal(host.value, "", "defaults to this machine");
  await select("Host machine", "env-nas");
  await input(labeled("Name your Bot"), "Remote Bot");
  await click(button("Create"));
  assert.equal(posted.length, 1);
  assert.equal(posted[0].environmentId, "env-nas");
  useApp.setState({ machines: null });
});

test("Payments reports its unsupported boundary and never offers card entry", async () => {
  useApp.setState({ settingsPane: "vault" }); await render();
  await click([...document.querySelectorAll("button")].find((button) => button.textContent.startsWith("Payments")));
  assert.match(document.body.textContent, /Saving cards requires a secure payment provider/);
  assert.equal(document.querySelector('input[autocomplete="cc-number"]'), null);
  assert.equal(requests.filter((request) => request.method === "POST").length, 0);
});


const providerList = (providers) => ({ providers });

test("Settings → Skills lists every provider's skills and never reads a Bot's folder", async (t) => {
  t.mock.method(t3, "stream", () => ({ cancel() {}, done: Promise.resolve(), live: () => false }));
  t.mock.method(t3, "call", async (tag) => tag === "server.getConfig" ? providerList([
    { instanceId: "codex", displayName: "Codex", models: [], skills: [{ name: "review", displayName: "Review tool", description: "Reviews a diff.", enabled: true }, { name: "deploy", displayName: "Deploy tool", enabled: false }] },
    { instanceId: "claude", displayName: "Claude", models: [], skills: [{ name: "handbook", displayName: "Handbook", enabled: true, userInvocable: false }] },
  ]) : null);
  window.happyDOM.setWindowSize({ width: 1200, height: 900 });
  // A Bot is selected on purpose: the overview must not put its folder next to the providers' lists.
  useApp.setState({ bots: { alpha: { slug: "alpha", workspaceRoot: "/lab", model: { instanceId: "codex", model: "example" } } }, selected: "alpha", settingsPane: "skills" });
  await render();
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 1, "Skills is the sheet's own pane, with no modal inside it");
  assert.equal(document.querySelector('nav [aria-current="page"]')?.textContent?.trim(), "Skills", "the desktop nav marks the open pane");
  assert.match(document.body.textContent, /Skills reported by your providers\. Open a Bot's Details to see its workspace skills\./);
  assert.deepEqual([...document.querySelectorAll(".skills-section h3")].map((node) => node.textContent), ["Codex", "Claude"]);
  assert.match(document.body.textContent, /Review tool/);
  assert.equal(labeled("Copy command for Review tool")?.textContent, "Copy command");
  assert.deepEqual([...document.querySelectorAll(".skills-section button")].map((button) => button.textContent), ["Copy command", "Disabled", "Agent only"]);
  assert.equal(requests.some((request) => String(request.url).includes("/api/bots/")), false, "the overview reads no Bot workspace");
  assert.equal(document.querySelectorAll('[role="alert"]').length, 0);
  await input(labeled("Search skills"), "handbook");
  assert.match(document.body.textContent, /Handbook/);
  assert.doesNotMatch(document.body.textContent, /Review tool|Deploy tool/);
  await input(labeled("Search skills"), "nowhere");
  assert.match(document.body.textContent, /No skills match your search\./);
});

test("the provider list fails on its own, and Retry asks again", async (t) => {
  let calls = 0, fails = true;
  t.mock.method(t3, "stream", () => ({ cancel() {}, done: Promise.resolve(), live: () => false }));
  t.mock.method(t3, "call", async (tag) => {
    if (tag !== "server.getConfig") return null;
    calls++;
    if (fails) throw new Error("providers unavailable");
    return providerList([{ instanceId: "codex", displayName: "Codex", models: [], skills: [{ name: "later", displayName: "Later skill", enabled: true }] }]);
  });
  useApp.setState({ settingsPane: "skills" });
  await render();
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 1, "one sheet");
  assert.match(document.body.textContent, /Couldn't load provider skills\./);
  assert.equal(document.querySelector('[role="alert"]')?.getAttribute("role"), "alert");
  fails = false;
  await click([...document.querySelectorAll('[role="alert"]')][0].querySelector("button"));
  assert.equal(calls, 2);
  assert.match(document.body.textContent, /Later skill/);
  assert.equal(Boolean(document.querySelector('[role="alert"]')), false);
});

test("an empty overview says no provider reported anything", async (t) => {
  t.mock.method(t3, "stream", () => ({ cancel() {}, done: Promise.resolve(), live: () => false }));
  t.mock.method(t3, "call", async () => providerList([]));
  useApp.setState({ settingsPane: "skills" });
  await render();
  assert.match(document.body.textContent, /No skills were reported by your providers\./);
  assert.equal(requests.some((request) => String(request.url).includes("/api/bots/")), false);
});

test("Skills is a Settings pane on desktop and on phones, and Back keeps the home's scroll", async (t) => {
  t.mock.method(t3, "stream", () => ({ cancel() {}, done: Promise.resolve(), live: () => false }));
  t.mock.method(t3, "call", async (tag) => tag === "server.getConfig" ? providerList([]) : null);
  await render();
  await click(button("Bots & tools"));
  const row = [...document.querySelectorAll(".settings-home button")].find((button) => button.textContent.startsWith("Skills"));
  assert.ok(row, "the phone's Settings home lists Skills with the other panes");
  assert.match(row.textContent, /Skills every Bot on this machine can use\./);
  document.querySelector(".settings-content").scrollTop = 180;
  await click(row);
  assert.equal(useApp.getState().settingsPane, "skills");
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 1, "opening Skills never stacks a second sheet");
  await click(labeled("Back"));
  assert.equal(useApp.getState().settingsPane, "overview");
  assert.equal(document.querySelector(".settings-content").scrollTop, 180, "Back returns to the home exactly where it was left");
  await render(null);
  window.happyDOM.setWindowSize({ width: 1200, height: 900 });
  await render();
  await click(button("Bots & tools"));
  await click(button("Skills", document.querySelector("nav")));
  assert.equal(useApp.getState().settingsPane, "skills");
  assert.equal(document.querySelector('nav [aria-current="page"]')?.textContent?.trim(), "Skills", "the same pane is one tap away in the desktop nav");
  assert.equal(requests.some((request) => String(request.url).includes("/api/bots/")), false, "and it never reads a Bot's folder");
});

test("Account and General (language, time zone) open separate destinations from the phone's Settings home", async () => {
  await render();
  document.querySelector(".settings-content").scrollTop = 210;
  await click(button("PPersonAccount"));
  assert.equal(useApp.getState().settingsPane, "account");
  assert.ok(labeled("Your name")); assert.equal(labeled("Timezone"), null);
  await click(labeled("Back"));
  assert.equal(document.querySelector(".settings-content").scrollTop, 210);
  await click([...document.querySelectorAll(".settings-home button")].find((button) => button.textContent.startsWith("General")));
  assert.equal(useApp.getState().settingsPane, "general");
  assert.ok(labeled("Language"), "Language is reachable on phones");
  assert.equal(labeled<HTMLSelectElement>("Timezone").value, "", "empty follows the computer's zone");
  await select("Timezone", "Europe/Paris"); assert.equal(settings.timezone, "Europe/Paris");
});

test("Always Ask and Allow without Asking use their distinct editor examples and Cancel closes them", async () => {
  useApp.setState({ settingsPane: "permissions" }); await render();
  const add = () => [...document.querySelectorAll("button")].filter((button) => button.textContent.trim() === "Add Rule");
  await click(add()[0]); assert.equal(document.querySelector<HTMLTextAreaElement>(".settings-rule-editor textarea")!.placeholder, "Purchases over $50");
  await click(button("Cancel")); assert.equal(document.querySelector(".settings-rule-editor textarea"), null); assert.equal(document.activeElement, add()[0]);
  await click(add()[1]); assert.equal(document.querySelector<HTMLTextAreaElement>(".settings-rule-editor textarea")!.placeholder, "Emails to my team at acme.com"); assert.equal(button("Add rule").disabled, true);
  await click(button("Cancel"));
  assert.equal(document.querySelector(".settings-rule-editor textarea"), null); assert.equal(document.querySelectorAll('[role="dialog"]').length, 1); assert.equal(requests.length, 0);
});

test("Sign Out uses the real logout route, suppresses duplicate clicks and retains Settings on failure", async () => {
  let finish;
  handleRequest = (url) => { if (url === "/api/config") return Response.json({ botsRoot: "/bots" }); assert.equal(url, "/api/logout"); return new Promise((resolve) => { finish = resolve; }); };
  await render(); const signOut = button("Sign out"); await click(signOut); await click(signOut);
  assert.equal(requests.filter((request) => request.url === "/api/logout").length, 1); assert.equal(button("Signing out…").disabled, true);
  await act(async () => { finish(Response.json({ error: "Unavailable" }, { status: 503 })); });
  assert.ok(button("Sign out")); assert.equal(button("Sign out").disabled, false); assert.equal(useApp.getState().settingsPane, "overview");
});


test("older shapes outside the picker stay in the preview and reset clears the picture and identity", async () => {
  const bot = { ...avatarBot, shape: "cylinder", color: "amber", avatarImage: "/api/bots/example/avatar/" + "a".repeat(64) + ".png" };
  useApp.setState({ bots: { example: bot } });
  await render(h(AvatarDialog, { bot, onClose() {} }));
  assert.equal(document.querySelector(".avatar-editor-preview img").getAttribute("src"), bot.avatarImage);
  assert.equal(labeled("cylinder shape"), null);
  await click(button("Reset"));
  assert.equal(document.querySelector(".avatar-editor-preview img"), null);
  assert.ok(document.querySelector('.avatar-shapes button[aria-pressed="true"]'));
  assert.equal(labeled("violet").getAttribute("aria-pressed"), "true");
  assert.equal(requests.length, 0);
});

test("the preview keeps an older silhouette and color without selecting a substitute tile", async () => {
  await render(h(AvatarDialog, { bot: { ...avatarBot, shape: "cylinder", color: "amber" }, onClose() {} }));
  assert.equal(document.querySelector('.avatar-shapes [aria-pressed="true"]'), null);
  assert.equal(document.querySelector('.avatar-colors [aria-pressed="true"]'), null);
  const svg = document.querySelector<SVGSVGElement>('.avatar-editor-preview svg');
  assert.match(svg.querySelector('path[mask]').getAttribute('d'), /^M/);
  assert.equal(svg.style.getPropertyValue('--fg'), avatarConfig.colors.amber);
  assert.equal(requests.length, 0);
});


test("Vault repeated websites add, remove, and submit all explicit sites", async () => {
  useApp.setState({ settingsPane: "vault" });
  handleRequest = async (url, init) => url === "/api/vault" && init.method === "POST" ? Response.json({id:"sample-login",...JSON.parse(init.body)}) : Response.json({items:[]});
  await render(); await click(button("New item")); await click(button("Login"));
  const fields = () => [...document.querySelectorAll<HTMLInputElement>('.vault-repeated-website input')];
  await input(fields()[0], "https://first.invalid");
  await click(button("Add website"));
  await input(fields()[1], "https://second.invalid");
  await click(button("Add website"));
  await input(fields()[2], "https://remove.invalid");
  await click([...document.querySelectorAll('.vault-repeated-website .vault-repeated-actions button')].at(-1));
  assert.equal(fields().length, 2);
  assert.equal(requests.filter(request=>request.method==='POST').length,0,"add/remove do not submit");
  await click(button("Save"));
  const saved = useApp.getState().vault[0];
  assert.deepEqual(saved.websites,["https://first.invalid","https://second.invalid"]);
  assert.equal(saved.website,"https://first.invalid");
});

test("Vault repeated phones and emails make primary, remove and save ordered values", async () => {
  useApp.setState({ settingsPane: "vault" });
  handleRequest = async (url, init) => url === "/api/vault" && init.method === "POST" ? Response.json({id:"sample-contact",...JSON.parse(init.body)}) : Response.json({items:[]});
  await render(); await click(button("New item")); await click(button("Contact info"));
  for (const [kind,add,values] of [["phone","Add phone",["+15555550101","+15555550102"]],["email","Add email",["first@example.invalid","second@example.invalid"]]]) {
    const fields = () => [...document.querySelectorAll<HTMLInputElement>(`.vault-repeated-${kind} input`)];
    await input(fields()[0],values[0]); await click(button(add)); await input(fields()[1],values[1]);
    await click(button("Make primary",document.querySelector(`.vault-repeated-${kind}`)));
    assert.deepEqual(fields().map(field=>field.value),[values[1],values[0]]);
  }
  await click(button("Remove",document.querySelector('.vault-repeated-phone')));
  assert.equal(requests.filter(request=>request.method==='POST').length,0);
  await click(button("Save contact info"));
  const saved = useApp.getState().vault[0];
  assert.deepEqual(saved.phones,["+15555550102"]); assert.equal(saved.phone,"+15555550102");
  assert.deepEqual(saved.emails,["second@example.invalid","first@example.invalid"]); assert.equal(saved.email,"second@example.invalid");
});

test("Bot CSV import retains ordered repeatable fields and skips malformed arrays", () => {
  const csvCell=value=>'"'+value.replaceAll('"','""')+'"';
  const websites=["https://first.invalid","https://second.invalid"];
  const login=parseVaultCsv('name,url,username,password,note,websites\nSample,https://first.invalid,user,synthetic,, '+csvCell(JSON.stringify(websites)).trimStart()+'\n');
  assert.deepEqual(login.items[0].websites,websites);
  const contacts=parseVaultCsv('label,name,email,phone,street,kind,emails,phones\nHome,Sample,first@example.invalid,111,,home,'+csvCell(JSON.stringify(["first@example.invalid","second@example.invalid"]))+','+csvCell(JSON.stringify(["111","222"]))+'\n');
  assert.deepEqual(contacts.items[0].emails,["first@example.invalid","second@example.invalid"]);
  assert.deepEqual(contacts.items[0].phones,["111","222"]);
  assert.equal(parseVaultCsv('name,url,username,password,websites\nSample,https://first.invalid,user,synthetic,broken\n').skipped,1);
});

test("New Bot saves chosen and new sections, and the sidebar menu toggles Bot Creator", async (t) => {
  const bot = (slug: string, name: string, extra = {}) => ({
    slug, name, shape: "sphere", color: "teal", createdAt: "2026-01-01", mainThreadId: null, ...extra,
  });
  const alpha = bot("alpha", "Alpha", { primary: true, section: "Work" });
  const beta = bot("beta", "Beta");
  const gamma = bot("gamma", "Gamma", { pinned: true, createdAt: "2025-01-01" });
  let bots = [alpha, beta, gamma];
  settings = { ...settings, sections: ["Work"] };
  useApp.setState({ bots: { alpha, beta, gamma }, settings, sidebarCompact: false });
  t.mock.method(t3, "dispatch", async () => ({}));
  const handleSettings = handleRequest;
  handleRequest = async (url, init) => {
    if (url === "/api/bots" && init.method === "POST") {
      const body = JSON.parse(init.body);
      const created = { ...bot(body.name.toLowerCase(), body.name, body), mainThreadId: "thread-" + body.name };
      bots = [...bots, created];
      return Response.json(created);
    }
    if (url === "/api/bots") return Response.json({ bots });
    if (url === "/api/bots/beta" && init.method === "PUT") {
      const updated = { ...beta, ...JSON.parse(init.body) };
      bots = bots.map((entry) => entry.slug === "beta" ? updated : entry);
      return Response.json(updated);
    }
    return handleSettings(url, init);
  };

  for (const [name, choice, newName] of [["Existing", "Work", ""], ["New", "New section…", " Research "], ["Reuse", "New section…", "research"]]) {
    await render(h(NewBotDialog, { key: name }));
    await input(labeled("Name your Bot"), name);
    await click(document.querySelector(".new-bot-more-toggle"));
    const picker = labeled<HTMLSelectElement>("Section");
    assert.ok(picker);
    assert.equal(picker.selectedOptions[0].textContent, "Unassigned");
    assert.equal(picker.options[1].textContent, "Work");
    const option = Array.from(picker.options).find((option) => option.textContent?.startsWith(choice));
    assert.ok(option, choice);
    await select("Section", option.value);
    if (newName) await input(labeled("Section name"), newName);
    await click(button("Create"));
  }

  assert.deepEqual(requests.filter(({ method }) => method === "PUT" || method === "POST").map(({ url, body }) => {
    const payload = JSON.parse(body);
    return [url, payload.sections ?? payload.section];
  }), [
    ["/api/bots", "Work"],
    ["/api/settings", ["Work", "Research"]],
    ["/api/bots", "Research"],
    ["/api/bots", "Research"],
  ]);

  await render(h(Sidebar));
  await click(labeled("Options for Alpha")); await click(button("More"));
  assert.equal(button("Make Bot Creator")?.disabled, true);
  await act(async () => window.dispatchEvent(new Event("pointerdown")));
  await click(labeled("Options for Beta")); await click(button("More"));
  await click(button("Make Bot Creator"));
  assert.deepEqual(Array.from(document.querySelectorAll(".pinned-bot .pinned-name"), (label) => label.textContent), ["AlphaMain Bot", "BetaBot Creator", "Gamma"]);
  await click(labeled("Options for Beta")); await click(button("More"));
  await click(button("Remove Bot Creator"));
  assert.equal(host.querySelectorAll(".pinned-bot").length, 2);
  assert.deepEqual(requests.filter(({ url }) => url === "/api/bots/beta").map(({ body }) => JSON.parse(body)), [{ creator: true }, { creator: false }]);
});

test("GitHub issue feedback lives in General, not Labs, and Updates names the user's report a pending release fixes", async (t) => {
  Object.defineProperty(globalThis, "location", { configurable: true, value: window.location });
  t.after(() => { delete (globalThis as { location?: unknown }).location; });
  window.happyDOM.setWindowSize({ width: 1200, height: 900 });
  settings = { ...settings, githubFeedback: "ask" };
  useApp.setState({ settings });
  const base = handleRequest;
  handleRequest = async (url, init) => {
    if (url.startsWith("/api/feedback?") || url === "/api/feedback") return Response.json({ mode: settings.githubFeedback, repo: "swk-tools/threebot", gh: { installed: false, authenticated: false, login: null }, proposals: [] });
    if (url === "/api/feedback/shipped") return Response.json({ version: "0.1.55", environment: {}, shipped: [], pendingUpdate: { version: "0.1.56", matchingIssues: [{ id: "p1", issueNumber: 359, title: "Quick Tunnel link goes stale", issueUrl: "https://github.com/swk-tools/threebot/issues/359" }] } });
    if (url.startsWith("/api/system")) return Response.json({ version: "0.1.55", platform: "linux", installed: true, service: true, installKind: "runtime", canUpdate: true, canAutoUpdate: true, updateAvailable: true, latest: { version: "0.1.56", url: "https://github.com/swk-tools/threebot/releases/tag/v0.1.56", notes: "Fixes #359", publishedAt: null }, current: null, error: null, checkedAt: null, auto: false, channel: "stable" });
    if (url === "/api/updates/channel") return Response.json({ channel: "stable" });
    return base(url, init);
  };
  useApp.setState({ settingsPane: "general" }); await render();
  await act(async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
  const control = labeled<HTMLSelectElement>("Flag Threebot issues to GitHub");
  assert.ok(control, "the GitHub feedback control is in General");
  assert.equal(control.value, "ask");
  assert.match(document.body.textContent, /GitHub issue feedback/);
  assert.doesNotMatch(document.body.textContent, /Labs/, "no Labs badge on a default-on setting");
  await select("Flag Threebot issues to GitHub", "background");
  assert.equal(settings.githubFeedback, "background");

  useApp.setState({ settingsPane: "beta" }); await render();
  assert.equal(labeled("Flag Threebot issues to GitHub"), null, "Labs no longer carries it");

  useApp.setState({ settingsPane: "updates" }); await render();
  await act(async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
  const note = document.querySelector("[data-update-includes-report]");
  assert.ok(note, "Includes your report note");
  assert.match(note.textContent, /Includes your report #359/);
  assert.equal(note.querySelector("a")?.getAttribute("href"), "https://github.com/swk-tools/threebot/issues/359");
});

test("Settings Bots, New Bot and Settings search expose the agents importer directly on the Hermes tab", async () => {
  window.happyDOM.setWindowSize({ width: 1200, height: 900 });
  const base = handleRequest;
  handleRequest = async (url, init) => {
    if (url === "/api/bots") return Response.json({ bots: [] });
    if (url === "/api/bot-identities") return Response.json({ bots: [] });
    if (url.startsWith("/api/t3/features")) return Response.json({ features: { agentMcpServers: "supported", agentSessions: "supported" } });
    if (url === "/api/import/workspace/preview") return Response.json({ preview: { source: "hermes", root: "/home/me/.hermes", bots: [], skipped: [] } });
    return base(url, init);
  };

  // Searching "hermes" in Settings surfaces Bots and Apps panes.
  useApp.setState({ settingsPane: "general", bots: {}, settings });
  await render();
  const search = document.querySelector<HTMLInputElement>(".settings-nav input");
  assert.ok(search, "Settings sidebar search input");
  await input(search, "hermes");
  const navText = document.querySelector(".settings-nav")?.textContent ?? "";
  assert.match(navText, /Bots/);
  assert.match(navText, /Apps/);

  // Settings → Bots offers Import from agents, opens on Hermes, and restores focus on close.
  useApp.setState({ settingsPane: "bots", bots: {}, settings });
  await render();
  const botsImport = document.querySelector<HTMLButtonElement>(".settings-import-agents");
  assert.ok(botsImport, "Settings → Bots exposes the agents importer row");
  assert.match(botsImport.textContent ?? "", /Import from agents/);
  await click(botsImport);
  await act(async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(document.querySelector('[role="tab"][data-tab="hermes"]')?.getAttribute("aria-selected"), "true", "opens straight on the Hermes tab");
  const closeImport = [...document.querySelectorAll<HTMLButtonElement>(".import-workspace-modal button")].find((el) => el.getAttribute("aria-label") === "Close");
  assert.ok(closeImport);
  await click(closeImport);
  await act(async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(document.activeElement === botsImport, true, "closing returns focus to the Settings → Bots row");

  // NewBotDialog also exposes Import from agents beside Import Bot… and opens on Hermes.
  useApp.setState({ dialog: "new-bot" });
  await render(h(NewBotDialog));
  const newBotImport = button("Import from agents");
  assert.ok(newBotImport, "NewBotDialog exposes Import from agents");
  await click(newBotImport);
  await act(async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(document.querySelector('[role="tab"][data-tab="hermes"]')?.getAttribute("aria-selected"), "true", "NewBotDialog opens straight on the Hermes tab");
  const closeNewBotImport = [...document.querySelectorAll<HTMLButtonElement>(".import-workspace-modal button")].find((el) => el.getAttribute("aria-label") === "Close");
  assert.ok(closeNewBotImport);
  await click(closeNewBotImport);
  await act(async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(document.activeElement === newBotImport, true, "closing returns focus to NewBotDialog's Import from agents button");
  assert.equal(useApp.getState().dialog, "new-bot", "closing without importing keeps New Bot open");

  // Importing a Bot from New Bot finishes the job and closes the form behind the dialog too.
  handleRequest = async (url, init) => {
    if (url === "/api/bots") return Response.json({ bots: [] });
    if (url === "/api/bot-identities") return Response.json({ bots: [] });
    if (url.startsWith("/api/t3/features")) return Response.json({ features: { agentMcpServers: "supported", agentSessions: "supported" } });
    if (url === "/api/import/workspace/preview") return Response.json({ preview: { source: "hermes", root: "/home/me/.hermes", bots: [{ key: "profiles/sena", name: "sena", instructions: "You are Sena.", memory: [], skills: [], color: null, skipped: [], skippedMemory: 0, skippedSkills: 0 }], skipped: [] } });
    if (url === "/api/import/workspace") return Response.json({ imported: [{ key: "profiles/sena", slug: "sena", name: "sena", instructions: true, memory: 0, skills: 0, skippedMemory: 0, skippedSkills: 0, skipped: [] }], notImported: [], failed: [], skipped: [] });
    return base(url, init);
  };
  await click(newBotImport);
  await act(async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
  const importBot = button("Import 1 Bot");
  assert.ok(importBot, "the Hermes preview offers importing the Bot it found");
  await click(importBot);
  await act(async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.match(document.querySelector(".import-workspace-modal")?.textContent ?? "", /Import complete/);
  await click(button("Close"));
  await act(async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(useApp.getState().dialog === null, true, "a finished import closes New Bot instead of leaving the form open behind it");
  assert.equal(document.querySelector(".import-workspace-modal") === null, true, "the importer closes with it");
  useApp.setState({ dialog: null });
});

test("Vault collects new accounts for Apple Passwords, preserves confirmation across close, and guards post-download edits", async () => {
  useApp.setState({ settingsPane: "vault" });
  window.sessionStorage.removeItem("bot.vault.apple.downloaded");
  let on = false;
  let waiting: { id: string; title: string; username: string; updatedAt: string; problem?: string }[] = [
    { id: "a", title: "Jobs", username: "me", updatedAt: "2026-12-23T10:00:00.000Z" },
    { id: "b", title: "Bank", username: "me", updatedAt: "2026-12-23T10:00:00.000Z" },
    { id: "t", title: "Key", username: "me", updatedAt: "2026-12-23T10:00:00.000Z", problem: "API token" },
  ];
  const donePayloads: { ids?: string[]; items?: { id: string; updatedAt?: string }[] }[] = [];
  let staleAppleResponse = false;
  handleRequest = async (url, init) => {
    if (url === "/api/vault") return Response.json({ items: [] });
    if (url === "/api/vault/apple" && init?.method === "PUT") { on = JSON.parse(init.body).on; return Response.json({ ok: true }); }
    if (url === "/api/vault/apple") {
      if (staleAppleResponse) return Response.json({ ok: true });
      return Response.json({ on, waiting: on ? waiting : [] });
    }
    if (url === "/api/vault/apple/export") {
      const payload = JSON.parse(init.body);
      assert.deepEqual(payload.ids, ["a", "b"]);
      assert.deepEqual(payload.items, [
        { id: "a", updatedAt: "2026-12-23T10:00:00.000Z" },
        { id: "b", updatedAt: "2026-12-23T10:00:00.000Z" },
      ]);
      waiting = [...waiting, { id: "late", title: "Late", username: "me", updatedAt: "2026-12-23T10:01:00.000Z" }];
      return new Response("csv", { headers: { "content-type": "text/csv" } });
    }
    if (url === "/api/vault/apple/done") {
      const payload = JSON.parse(init.body);
      donePayloads.push(payload);
      const targets: { id: string; updatedAt?: string }[] = payload.items ?? (payload.ids ?? []).map((id: string) => ({ id }));
      waiting = waiting.filter((item) => !targets.some((target) => target.id === item.id && (target.updatedAt === undefined || target.updatedAt === item.updatedAt)));
      return Response.json({ ok: true });
    }
    throw new Error("Unexpected route " + url);
  };
  const original = window.HTMLAnchorElement.prototype.click;
  let file = "";
  window.HTMLAnchorElement.prototype.click = function () { file = this.download; };
  try {
    await render();
    await click(document.querySelector('[role="switch"][aria-labelledby="apple-passwords"]'));
    assert.match(document.body.textContent, /2 waiting/);
    assert.match(document.body.textContent, /import them into Apple Passwords/i);
    assert.doesNotMatch(document.body.textContent, /on your Mac/i);
    assert.match(document.body.textContent, /Key can’t be imported: API token/);
    assert.ok(!button("I imported them"), "nothing to confirm before a download");

    await click(button("Download"));
    assert.equal(file, "new-accounts-for-apple-passwords.csv");
    assert.ok(button("I imported them"), "confirmation button appears after download");

    // Simulate closing and reopening Settings after login "b" was edited post-download.
    waiting = waiting.map((item) => item.id === "b" ? { ...item, updatedAt: "2026-12-23T10:02:00.000Z" } : item);
    await act(async () => root.unmount());
    root = createRoot(host);
    await render();
    assert.ok(button("I imported them"), "I imported them survives closing and reopening Settings");

    // Confirming clears only unchanged downloaded item "a"; edited "b" and newly added "late" stay waiting.
    await click(button("I imported them"));
    assert.deepEqual(donePayloads, [{ ids: ["a"], items: [{ id: "a", updatedAt: "2026-12-23T10:00:00.000Z" }] }]);
    assert.match(document.body.textContent, /2 waiting/);
    assert.ok(!button("I imported them"), "confirmation resets once the downloaded snapshot is cleared");

    // A malformed post-action refresh (older gateway) does not crash or corrupt the waiting list.
    staleAppleResponse = true;
    await click(button("Dismiss"));
    assert.match(document.body.textContent, /2 waiting/);
  } finally {
    window.HTMLAnchorElement.prototype.click = original;
    window.sessionStorage.removeItem("bot.vault.apple.downloaded");
  }
});
