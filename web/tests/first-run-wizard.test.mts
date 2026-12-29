import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// The first-run wizard, driven end to end: at most three steps (T3 Code, installed and started in one click;
// account sign-in in the browser, or the CLI fallback on an older T3; the first Bot with its autonomy and
// tinted page), skipping what's already ready, then the starter prompts.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://first-run.test" }));
for (const key of ["window", "document", "navigator", "localStorage", "HTMLElement", "HTMLInputElement", "Event", "ResizeObserver", "IntersectionObserver", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** The gateway: the auth routes answer per scenario; everything else 404s. */
let olderT3 = false;
/** GET /api/telemetry's answer, or null for a gateway that doesn't answer it. */
let telemetry: { asked: boolean; blockedBy: string | null } | null = null;
const calls: Array<{ path: string; body: unknown }> = [];
const session = (status: string, step: unknown) => ({ id: "auth-1", provider: "claudeAgent", status, step, error: null, updatedAt: 1 });
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input);
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  calls.push({ path, body });
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  if (path.startsWith("/api/t3/features")) return json({ features: { providerAuth: olderT3 ? "unsupported" : "supported" } });
  if (path === "/api/t3/providers/auth/start") {
    return olderT3
      ? json({ supported: false, fallback: { provider: body.provider, install: "npm install -g @openai/codex", signIn: "codex login", note: "Run these on the machine T3 Code runs on." } })
      : json({ supported: true, session: session("waiting", { kind: "api-key", label: "Anthropic API key", helpUrl: null }) });
  }
  if (path === "/api/t3/providers/auth/auth-1") return json({ session: session("waiting", { kind: "api-key", label: "Anthropic API key", helpUrl: null }) });
  if (path === "/api/t3/providers/auth/auth-1/respond") return json({ session: session("signed-in", { kind: "done", account: "me@example.test" }) });
  if (path === "/api/telemetry/preview") {
    return json({ schema: 1, installId: "3f6c2a51-8d1e-4b7a-9c0f-2e5d7a1b4c93", threebot: "0.1.44", os: "win32", installType: "exe" });
  }
  if (path === "/api/telemetry" && telemetry) return init?.method === "PUT" ? json({ ...telemetry, asked: true, enabled: body.enabled }) : json({ enabled: false, ...telemetry });
  if (path === "/api/settings" && init?.method === "PUT") return json(body);
  return json({}, 404);
};

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "first-run-test",
    resolveId: (id) => id.endsWith("virtual:first-run") ? "\0first-run" : undefined,
    load: (id) => id === "\0first-run" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { FirstRunWizard } from ${JSON.stringify(join(src, "components/FirstRunWizard.tsx"))};
      export { AddProviderButton } from ${JSON.stringify(join(src, "components/AddProviderButton.tsx"))};
      export { FIRST_RUN_DONE_KEY } from ${JSON.stringify(join(src, "lib/firstRun.ts"))};
      export { resetT3Features } from ${JSON.stringify(join(src, "lib/t3Extensions.ts"))};
      export { useApp } from ${JSON.stringify(join(src, "store.ts"))};
      export { I18nProvider } from ${JSON.stringify(join(src, "i18n/index.tsx"))};
      export { catalog as zhCN } from ${JSON.stringify(fileURLToPath(new URL("../../shared/i18n/locales/zh-CN.mts", import.meta.url)))};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:first-run", write: false },
});
const directory = await mkdtemp(join(tmpdir(), "first-run-test-"));
const file = join(directory, "first-run.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, FirstRunWizard, AddProviderButton, FIRST_RUN_DONE_KEY, resetT3Features, useApp, I18nProvider, zhCN } = await import(pathToFileURL(file).href);
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true });
});

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const dialog = () => document.querySelector('[role="dialog"][aria-label="Welcome to Threebot"]') as HTMLElement;
const step = () => dialog()?.getAttribute("data-step");
const text = () => dialog()?.textContent ?? "";
const button = (label: string | RegExp) => {
  const found = [...document.querySelectorAll("button")].find((candidate) => typeof label === "string" ? candidate.textContent?.trim() === label || candidate.getAttribute("aria-label") === label : label.test(candidate.textContent ?? ""));
  assert.ok(found, `a button "${label}"`);
  return found as HTMLButtonElement;
};
const click = (target: Element) => act(async () => { (target as HTMLElement).click(); await flush(); });
const type = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  await flush();
});
const submit = (input: HTMLInputElement) => act(async () => { input.form!.requestSubmit(); await flush(); });

type Bot = { slug: string; name: string };
async function mount(props: Record<string, unknown>) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root.render(h(FirstRunWizard, props)); await flush(); });
  return root;
}

beforeEach(() => {
  localStorage.clear();
  calls.length = 0;
  olderT3 = false;
  telemetry = null;
  resetT3Features();
  useApp.setState({ providers: [] });
  document.body.innerHTML = "";
});

test("with T3 ready the wizard skips step 1 and walks account → Bot (with its autonomy) → celebration", async () => {
  const finished: Array<Bot | null> = [];
  const chats: Array<[Bot, string]> = [];
  const autonomy: string[] = [];
  const created: Array<Record<string, string>> = [];
  const root = await mount({
    checkT3: async () => true,
    createBot: async (input: Record<string, string>) => { created.push(input); return { slug: "researcher", name: input.name }; },
    onFinish: (bot: Bot | null) => finished.push(bot),
    onOpenChat: (bot: Bot, prompt: string) => chats.push([bot, prompt]),
    onAutonomy: (level: string) => autonomy.push(level),
    onImport: () => {},
  });

  // Step 2 of the full flow, numbered 1 of 2 because T3 already answers.
  assert.equal(step(), "account");
  assert.match(text(), /Step 1 of 2/);
  assert.match(text(), /Claude/);
  assert.match(text(), /Codex/);
  assert.ok(!document.querySelector('[data-provider="cursor"]'), "other accounts start folded");
  await click(button("Other accounts"));
  assert.ok(document.querySelector('[data-provider="cursor"]'));
  assert.ok(button("Import from your existing agents"));
  assert.equal(button(/Skip for now/).textContent, "Skip for now");

  // Claude, signed in from the browser with an API key through T3's provider.auth.*.
  await click(button("Connect Claude"));
  const key = document.querySelector('input[aria-label="Anthropic API key"]') as HTMLInputElement;
  assert.ok(key, "T3 asked for a key");
  assert.equal(key.type, "password");
  await type(key, "sk-ant-test");
  await submit(key);
  assert.deepEqual(calls.find((call) => call.path.endsWith("/respond"))?.body, { value: "sk-ant-test" });
  assert.match(document.querySelector('[data-provider="claudeAgent"]')!.textContent!, /Connected/);
  await click(button("Continue"));

  // The first Bot: the page takes on its color, and a template fills in the name.
  assert.equal(step(), "bot");
  assert.match(text(), /Step 2 of 2/);
  assert.ok(!document.querySelector("[data-accounts-ready]"), "the account was connected in this run, on its own step");
  // Its autonomy: three levels in one compact toggle, Routine by default.
  const levels = [...document.querySelectorAll('[role="radiogroup"][aria-label="Autonomy"] [role="radio"][data-autonomy]')];
  assert.deepEqual(levels.map((radio) => radio.textContent), ["Ask first", "Routine", "Full auto"]);
  assert.deepEqual(levels.map((radio) => radio.getAttribute("aria-label")), ["Ask before acting", "Act on routine work, ask on money/identity", "Full autonomy"]);
  assert.equal(document.querySelector('[data-autonomy="routine"]')!.getAttribute("aria-checked"), "true");
  assert.match(document.querySelector("[data-autonomy-detail]")!.textContent!, /checks with you before spending money/);
  await click(document.querySelector('[data-autonomy="full"]')!);
  assert.match(document.querySelector("[data-autonomy-detail]")!.textContent!, /acts on its own/);
  // (happy-dom drops color-mix() from inline styles; the tint string itself is checked in t3-features.test.mts.)
  const teal = dialog().getAttribute("data-accent");
  assert.match(teal!, /^#[0-9a-f]{6}$/i);
  await click(document.querySelector('[data-template="researcher"]')!);
  assert.equal((document.querySelector('input[aria-label="Name your Bot"]') as HTMLInputElement).value, "Researcher");
  assert.notEqual(dialog().getAttribute("data-accent"), teal, "the tint follows the template's color");
  await click(button("Create Bot"));
  assert.deepEqual(autonomy, ["full"], "the host keeps the chosen level as a setting");
  assert.equal(created.length, 1);
  assert.equal(created[0].name, "Researcher");
  assert.match(created[0].instructions, /Act on your own judgment/, "the autonomy level travels in the instructions");

  // Celebration: the Bot says hi, and a starter prompt drops into its chat.
  assert.equal(step(), "celebrate");
  assert.match(document.querySelector("[data-greeting]")!.textContent!, /I'm Researcher/);
  const prompts = [...document.querySelectorAll("[data-starter-prompt]")];
  assert.equal(prompts.length, 3);
  await click(prompts[1]);
  assert.deepEqual(chats, [[{ slug: "researcher", name: "Researcher" }, prompts[1].textContent]]);
  assert.deepEqual(finished, [{ slug: "researcher", name: "Researcher" }]);
  assert.equal(localStorage.getItem(FIRST_RUN_DONE_KEY), "1");
  await act(async () => root.unmount());
});

test("with T3 unreachable and no one-click setup (no gateway answer) step 1 offers the manual route and moves on once T3 answers", async () => {
  let up = false;
  const root = await mount({ checkT3: async () => up, onFinish: () => {} });
  assert.equal(step(), "connect-t3");
  assert.match(text(), /Step 1 of 3/);
  assert.ok(calls.some((call) => call.path === "/api/setup"), "it asked the gateway about one-click setup");
  assert.ok(!document.querySelector("[data-setup-t3]"), "the 404 leaves just the manual route");
  assert.ok(document.querySelector('a[href="https://t3.codes"]'));
  await click(button("Check again"));
  assert.equal(step(), "connect-t3");
  assert.match(text(), /still isn't answering/);
  up = true;
  await click(button("Check again"));
  assert.equal(step(), "account");
  assert.match(text(), /Step 2 of 3/);
  await click(button("Back"));
  assert.equal(step(), "connect-t3");
  await act(async () => root.unmount());
});

test("an older T3 gets copy-paste CLI commands instead of the in-browser sign-in", async () => {
  olderT3 = true;
  const root = await mount({ checkT3: async () => true, onFinish: () => {} });
  await click(button("Connect Codex"));
  const fallback = document.querySelector('[data-provider="codex"] [data-fallback="cli"]');
  assert.ok(fallback, "the fallback shows");
  assert.match(fallback!.textContent!, /codex login/);
  assert.match(fallback!.textContent!, /npm install -g @openai\/codex/);
  assert.ok(button("Copy: codex login"));
  await act(async () => root.unmount());
});

test("\"Not now\" on the Bot step finishes without a Bot", async () => {
  const finished: Array<Bot | null> = [];
  const root = await mount({ checkT3: async () => true, onFinish: (bot: Bot | null) => finished.push(bot), createBot: async () => { throw new Error("not expected"); } });
  await click(button("Skip for now"));
  assert.equal(step(), "bot");
  await click(button("Not now"));
  assert.deepEqual(finished, [null]);
  assert.equal(localStorage.getItem(FIRST_RUN_DONE_KEY), "1");
  await act(async () => root.unmount());
});

test("with T3 and an AI account already ready, setup is one step: the Bot, with Add another for more accounts", async () => {
  useApp.setState({ providers: [{ instanceId: "claudeAgent", driver: "claudeAgent", enabled: true, status: "ready", models: [] }] });
  const finished: Array<Bot | null> = [];
  const autonomy: string[] = [];
  const root = await mount({
    checkT3: async () => true,
    createBot: async (input: Record<string, string>) => ({ slug: "threebot", name: input.name }),
    onFinish: (bot: Bot | null) => finished.push(bot),
    onAutonomy: (level: string) => autonomy.push(level),
  });
  assert.equal(step(), "bot", "straight to the Bot");
  assert.match(text(), /Step 1 of 1/);
  assert.ok(![...document.querySelectorAll("button")].some((candidate) => candidate.textContent?.includes("Back")), "nothing to go back to");
  const note = document.querySelector("[data-accounts-ready]")!;
  assert.match(note.textContent!, /1 AI account ready/);
  assert.ok(!document.querySelector('[data-provider="codex"]'), "the account list starts folded");
  await click(button("Add another"));
  assert.ok(document.querySelector('[data-provider="codex"]'), "one click shows the accounts");
  assert.match(document.querySelector('[data-provider="claudeAgent"]')!.textContent!, /Connected/);
  await click(button("Create Bot"));
  assert.equal(step(), "celebrate");
  assert.ok(!document.querySelector("[data-position]"), "the celebration isn't a numbered step");
  assert.deepEqual(autonomy, ["routine"], "the default level when untouched");
  await click(button(/Say hi to Threebot/));
  assert.deepEqual(finished, [{ slug: "threebot", name: "Threebot" }]);
  await act(async () => root.unmount());
});

test("a ready AI account that arrives after T3 answers still skips the account step, until the user acts on it", async () => {
  const root = await mount({ checkT3: async () => true, onFinish: () => {} });
  assert.equal(step(), "account", "no providers yet");
  await act(async () => { useApp.setState({ providers: [{ instanceId: "codex", driver: "codex", enabled: true, status: "ready", models: [] }] }); await flush(); });
  assert.equal(step(), "bot", "T3's providers arrived with one ready");
  assert.match(text(), /Step 1 of 1/);
  assert.match(document.querySelector("[data-accounts-ready]")!.textContent!, /1 AI account ready/);
  await act(async () => root.unmount());

  // Someone already picking an account isn't moved on under their cursor.
  document.body.innerHTML = "";
  useApp.setState({ providers: [] });
  const second = await mount({ checkT3: async () => true, onFinish: () => {} });
  await act(async () => { document.querySelector('[data-provider="claudeAgent"]')!.dispatchEvent(new window.Event("pointerdown", { bubbles: true })); await flush(); });
  await act(async () => { useApp.setState({ providers: [{ instanceId: "codex", driver: "codex", enabled: true, status: "ready", models: [] }] }); await flush(); });
  assert.equal(step(), "account");
  await act(async () => second.unmount());
});

test("step 1 installs and starts T3 Code in one click, shows its progress, and moves on once T3 answers", async () => {
  const task = (state: string, step: string | null, extra: Record<string, unknown> = {}) => ({ state, step, message: null, error: null, warning: null, ...extra });
  const status = (t: ReturnType<typeof task>) => ({ needsT3: true, remoteOnly: false, localAllowed: true, t3Url: "http://127.0.0.1:3773", t3Installed: false, t3Reachable: false, t3Version: null, platform: "darwin", task: t });
  let current = status(task("idle", null));
  let up = false, connected = 0, starts = 0;
  const root = await mount({
    checkT3: async () => up,
    onFinish: () => {},
    setup: {
      status: async () => current,
      start: async () => { starts++; current = status(task("running", "installing", { message: "Installing T3 Code…" })); return current; },
      connected: () => { connected++; },
    },
  });
  assert.equal(step(), "connect-t3");
  assert.match(text(), /Step 1 of 3/);
  const primary = document.querySelector("[data-setup-t3]") as HTMLButtonElement;
  assert.ok(primary, "the one-click button");
  assert.match(primary.textContent!, /Install & connect T3 Code/);
  assert.ok(document.querySelector('a[href="https://t3.codes"]'), "the manual route stays as a fallback");

  await click(primary);
  assert.equal(starts, 1);
  const progress = () => [...document.querySelectorAll("[data-setup-step]")].map((item) => `${item.getAttribute("data-setup-step")}:${item.getAttribute("data-state")}`);
  assert.deepEqual(progress(), ["checking:done", "installing:active", "starting:waiting", "token:waiting", "ready:waiting"]);
  assert.match(text(), /Installing T3 Code…/);
  assert.equal((document.querySelector("[data-setup-t3]") as HTMLButtonElement).disabled, true, "no second install while one runs");

  // The gateway finishes; the wizard notices on its next poll, reconnects, and moves on by itself.
  current = status(task("done", "ready"));
  up = true;
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_100)); await flush(); });
  assert.equal(connected, 1);
  assert.equal(step(), "account");
  assert.match(text(), /Step 2 of 3/);
  await act(async () => root.unmount());
});

test("a failed one-click setup says why and keeps the manual route; remote-only offers only the manual route", async () => {
  const base = { needsT3: true, remoteOnly: false, localAllowed: true, t3Url: "http://127.0.0.1:3773", t3Installed: true, t3Reachable: false, t3Version: null, platform: "linux" };
  const idle = { state: "idle", step: null, message: null, error: null, warning: null };
  const root = await mount({
    checkT3: async () => false,
    onFinish: () => {},
    setup: {
      status: async () => ({ ...base, task: idle }),
      start: async () => ({ ...base, task: { ...idle, state: "error", step: "starting", error: "T3 Code didn't start: port 3773 is busy" } }),
    },
  });
  const primary = document.querySelector("[data-setup-t3]") as HTMLButtonElement;
  assert.match(primary.textContent!, /Start & connect T3 Code/, "already installed: start it");
  await click(primary);
  assert.match(document.querySelector('[role="alert"]')!.textContent!, /port 3773 is busy/);
  assert.equal(step(), "connect-t3");
  assert.equal((document.querySelector("[data-setup-t3]") as HTMLButtonElement).disabled, false, "it can be tried again");
  assert.ok(button("Check again"));
  await act(async () => root.unmount());

  document.body.innerHTML = "";
  const remote = await mount({ checkT3: async () => false, onFinish: () => {}, setup: { status: async () => ({ ...base, remoteOnly: true, task: idle }), start: async () => { throw new Error("not expected"); } } });
  assert.ok(!document.querySelector("[data-setup-t3]"), "remote-only: no local install");
  assert.ok(document.querySelector('a[href="https://t3.codes"]'));
  await act(async () => remote.unmount());
});

test("+ Add provider opens the same accounts list for the model picker", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root.render(h(AddProviderButton, {})); await flush(); });
  await click(button(/Add provider/));
  assert.ok(document.querySelector('[data-provider="claudeAgent"]'));
  assert.ok(document.querySelector('[data-provider="codex"]'));
  await act(async () => root.unmount());
});

test("while checking T3 Code the wizard still offers Not now and Escape so a hanging probe never traps the user (S4)", async () => {
  const finished: Array<Bot | null> = [];
  const neverResolves = () => new Promise<boolean>(() => {});
  const root = await mount({ checkT3: neverResolves, onFinish: (bot: Bot | null) => finished.push(bot) });
  assert.equal(step(), "checking");
  await click(button("Not now"));
  assert.deepEqual(finished, [null]);
  assert.equal(localStorage.getItem(FIRST_RUN_DONE_KEY), "1");
  await act(async () => root.unmount());

  localStorage.clear();
  const escaped: Array<Bot | null> = [];
  const root2 = await mount({ checkT3: neverResolves, onFinish: (bot: Bot | null) => escaped.push(bot) });
  assert.equal(step(), "checking");
  await act(async () => {
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await flush();
  });
  assert.deepEqual(escaped, [null]);
  await act(async () => root2.unmount());
});

/** Straight to the last step: no account, default autonomy, the default Bot. */
async function celebrate(onFinish: (bot: Bot | null) => void) {
  const root = await mount({ checkT3: async () => true, onFinish, createBot: async (input: Record<string, string>) => ({ slug: "bot", name: input.name }) });
  await click(button("Skip for now"));
  await click(button("Create Bot"));
  assert.equal(step(), "celebrate");
  return root;
}

test("setup never asks about usage stats: nothing is shown, fetched or saved before a Bot has answered", async () => {
  for (const answer of [{ asked: false, blockedBy: null }, { asked: true, blockedBy: null }, null]) {
    telemetry = answer;
    calls.length = 0;
    localStorage.clear();
    document.body.innerHTML = "";
    const finished: Array<Bot | null> = [];
    const root = await celebrate((bot) => finished.push(bot));
    assert.equal(document.querySelector("[data-wizard-stats]"), null, "no stats question on the last step");
    assert.doesNotMatch(text(), /usage stats|Preview payload/i);
    assert.ok(document.querySelector("[data-wizard-star]"), "the star ask is still offered");
    await click(button(/Say hi to/));
    assert.equal(calls.filter((call) => call.path === "/api/telemetry").length, 0, "the stats setting is neither read nor saved");
    assert.equal(localStorage.getItem("bot.statsReminder.asked"), null, "so the sidebar can still ask once, after a Bot answers");
    assert.equal(finished.length, 1);
    await act(async () => root.unmount());
  }
});

test("starring from the wizard puts the star reminder away for good; skipping it leaves the reminder its one more chance", async () => {
  const root = await celebrate(() => {});
  const star = document.querySelector("[data-wizard-star] a") as HTMLAnchorElement;
  assert.equal(star.getAttribute("href"), "https://github.com/swk-tools/threebot");
  assert.equal(star.getAttribute("target"), "_blank");
  // Keep happy-dom from navigating; the wizard's handler still runs.
  star.addEventListener("click", (event) => event.preventDefault());
  await click(star);
  assert.match(document.querySelector("[data-wizard-star]")!.textContent!, /Thanks!/);
  assert.deepEqual(calls.filter((call) => call.path === "/api/settings").map((call) => call.body), [{ starReminderDismissed: true }]);
  assert.equal(localStorage.getItem("bot.starReminder.dismissed"), "1");
  await act(async () => root.unmount());

  calls.length = 0;
  localStorage.clear();
  document.body.innerHTML = "";
  const skipped = await celebrate(() => {});
  await click(button(/Say hi to/));
  assert.equal(calls.filter((call) => call.path === "/api/settings").length, 0, "not starring saves nothing");
  assert.equal(localStorage.getItem("bot.starReminder.dismissed"), null);
  await act(async () => skipped.unmount());
});

test("renders FirstRunWizard in zh-CN at runtime", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root.render(h(
      I18nProvider,
      { initialLocale: "zh-CN", loaders: { "zh-CN": async () => zhCN }, persist: false, syncDocument: false },
      h(FirstRunWizard, { checkT3: async () => true, onFinish: () => {} }),
    ));
    await flush();
  });
  const dlg = document.querySelector('[role="dialog"][aria-label="欢迎使用 Threebot"]') as HTMLElement | null;
  assert.ok(dlg, "zh-CN wizard dialog renders");
  const dlgText = dlg.textContent ?? "";
  for (const phrase of ["设置 Threebot", "连接 AI 账号", "暂时跳过"]) {
    assert.ok(dlgText.includes(phrase), `expected zh-CN wizard phrase: ${phrase}`);
  }
  await act(async () => root.unmount());
});
