import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// Day-1 activation: the one-line T3 Code recovery banner (stopped, missing, or no longer accepting Threebot's
// token, each with its one-click fix), and the getting-started checklist whose last step creates a ready-made
// routine in the Bot's chat and runs it right away. Established installs see neither.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://day-one.test" }));
for (const key of ["window", "document", "navigator", "localStorage", "HTMLElement", "HTMLInputElement", "HTMLSelectElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "ResizeObserver", "IntersectionObserver", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** The gateway: /api/setup answers from `setupAnswers` in turn (the last one repeats); the rest 404. */
let setupAnswers: Array<Record<string, unknown>> = [];
const requests: Array<{ path: string; method: string }> = [];
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = new URL(String(input), "http://day-one.test").pathname;
  requests.push({ path, method: init?.method ?? "GET" });
  if (path === "/api/setup" || path === "/api/setup/t3") {
    const answer = setupAnswers.length > 1 ? setupAnswers.shift()! : setupAnswers[0];
    if (!answer) return new Response("{}", { status: 503 });
    return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response("{}", { status: 404 });
};

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "day-one-test",
    resolveId: (id) => id.endsWith("virtual:day-one") ? "\0day-one" : undefined,
    load: (id) => id === "\0day-one" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { T3HealthBanner } from ${JSON.stringify(join(src, "components/T3HealthBanner.tsx"))};
      export { SidebarReminders } from ${JSON.stringify(join(src, "components/SidebarReminders.tsx"))};
      export { starterDays } from ${JSON.stringify(join(src, "components/StarterRoutineDialog.tsx"))};
      export { shouldCheckT3Health, t3Problem } from ${JSON.stringify(join(src, "lib/t3Health.ts"))};
      export * from ${JSON.stringify(join(src, "lib/quickstart.ts"))};
      export * from ${JSON.stringify(join(src, "lib/starterRoutines.ts"))};
      export { useApp } from ${JSON.stringify(join(src, "store.ts"))};
      export { t3 } from ${JSON.stringify(join(src, "lib/t3.ts"))};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:day-one", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const directory = await mkdtemp(join(tmpdir(), "day-one-test-"));
const file = join(directory, "day-one.mjs");
await writeFile(file, entryChunk(bundle).code);
const {
  createElement: h, act, createRoot, T3HealthBanner, SidebarReminders, starterDays, shouldCheckT3Health, t3Problem,
  QUICKSTART_DISMISSED_KEY, QUICKSTART_FRESH_MS, STARTER_ROUTINES, quickstartSteps, quickstartVisible, routineReadyBots, starterRoutineById, starterRoutineInput,
  useApp, t3,
} = await import(pathToFileURL(file).href);
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-17T09:00:00Z");
const model = { instanceId: "claudeAgent", model: "claude-opus-5-5" };
const bot = (slug: string, over: Record<string, unknown> = {}) => ({
  slug, name: slug[0].toUpperCase() + slug.slice(1), label: "", shape: "blob", color: "teal", workspaceRoot: `/bots/${slug}`, section: null,
  pinned: false, hidden: false, primary: false, notifications: true, projectId: `p-${slug}`, mainThreadId: `t-${slug}`,
  createdAt: new Date(NOW - 60_000).toISOString(), model, ...over,
});
const routine = (projectId: string, over: Record<string, unknown> = {}) => ({ id: `r-${projectId}`, title: "Morning briefing", projectId, threadId: null, ...over });
const status = (over: Record<string, unknown> = {}) => ({
  needsT3: false, remoteOnly: false, localAllowed: true, t3Url: "http://127.0.0.1:3773", t3Installed: true, t3Reachable: false, t3Version: null,
  t3Health: "not-running", platform: "linux", headless: false, task: { state: "idle", step: null, message: null, error: null, warning: null }, ...over,
});

let root: ReturnType<typeof createRoot>;
let calls: Array<{ tag: string; payload: any }>;
let reconnects: string[];
const originals = { call: t3.call, connect: t3.connect, checkAlive: t3.checkAlive };
beforeEach(() => {
  localStorage.clear();
  setupAnswers = [];
  requests.length = 0;
  calls = [];
  reconnects = [];
  t3.call = async (tag: string, payload: any) => {
    calls.push({ tag, payload });
    if (tag === "scheduledTasks.upsert") {
      return { task: { ...payload, id: "r-new", nextRunAt: null, lastRunAt: null, lastRunStatus: null, lastRunError: null, runCount: 0 } };
    }
    if (tag === "scheduledTasks.runNow") {
      const saved = calls.find((c) => c.tag === "scheduledTasks.upsert")!.payload;
      return { task: { ...saved, id: payload.id, nextRunAt: null, lastRunAt: new Date(NOW).toISOString(), lastRunStatus: "running", lastRunError: null, runCount: 1 } };
    }
    return null;
  };
  t3.connect = () => { reconnects.push("connect"); };
  t3.checkAlive = () => { reconnects.push("checkAlive"); };
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  Object.assign(t3, originals);
});
const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
const button = (text: string | RegExp) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((el) => typeof text === "string" ? el.textContent?.trim() === text : text.test(el.textContent ?? ""));
/** Present or not, as a boolean: a failing assert on a happy-dom node takes minutes to print. */
const shown = (selector = "[data-t3-health]") => document.querySelector(selector) !== null;
const click = async (el: HTMLElement | null | undefined) => { assert.ok(el != null, "element to click"); await act(async () => el!.click()); };

// ---------- T3 Code recovery ----------

test("each T3 problem gets its own words and one fix; nothing shows when there's nothing to fix here", () => {
  assert.equal(t3Problem(null), null);
  assert.equal(t3Problem(status({ t3Health: "ready" })), null);
  assert.equal(t3Problem(status({ t3Health: "needs-setup" })), null, "the first-run setup screen covers it");
  assert.equal(t3Problem(status({ t3Health: "remote-only" })), null);
  assert.equal(t3Problem(status({ t3Health: undefined })), null, "an older gateway");
  assert.deepEqual(
    [t3Problem(status({ t3Health: "not-running" })).action, t3Problem(status({ t3Health: "not-installed" })).action, t3Problem(status({ t3Health: "token-rejected" })).action],
    ["Start T3 Code", "Install & connect T3 Code", "Reconnect"],
  );
  assert.match(t3Problem(status({ t3Health: "token-rejected" })).title, /no longer recognizes Threebot/);
  assert.equal(t3Problem(status({ localAllowed: false })).action, null, "a phone can't start T3 Code on the host");
  assert.equal(shouldCheckT3Health({ needsT3Setup: false, connection: "closed", browserOnline: true }), true);
  assert.equal(shouldCheckT3Health({ needsT3Setup: false, connection: "connecting", browserOnline: true }), true);
  assert.equal(shouldCheckT3Health({ needsT3Setup: false, connection: "open", browserOnline: true }), false);
  assert.equal(shouldCheckT3Health({ needsT3Setup: true, connection: "closed", browserOnline: true }), false);
  assert.equal(shouldCheckT3Health({ needsT3Setup: false, connection: "closed", browserOnline: false }), false, "plain offline");
});

test("a stopped T3 Code gets a banner with a one-click start that reconnects and leaves", async () => {
  setupAnswers = [
    status(),
    status({ task: { state: "running", step: "starting", message: "Starting the T3 Code background service…", error: null, warning: null } }),
    status({ t3Health: "ready", t3Reachable: true, task: { state: "done", step: "ready", message: "Connected to T3 Code.", error: null, warning: null } }),
  ];
  await act(async () => {
    useApp.setState({ needsT3Setup: false, connection: "closed" });
    root.render(h(T3HealthBanner, { graceMs: 60_000, pollMs: 60_000, taskPollMs: 1 }));
  });
  await wait(20);
  assert.equal(shown(), false, "nothing during the grace period: a reconnect usually takes less");
  assert.equal(requests.length, 0);
  await act(async () => root.render(h(T3HealthBanner, { graceMs: 1, pollMs: 60_000, taskPollMs: 1 })));
  await wait(20);
  const banner = document.querySelector("[data-t3-health]");
  assert.equal(banner?.getAttribute("data-t3-health"), "not-running");
  assert.match(banner!.textContent ?? "", /T3 Code isn't running/);
  await click(button("Start T3 Code"));
  await wait(30);
  assert.deepEqual(requests.map((r) => `${r.method} ${r.path}`).slice(0, 3), ["GET /api/setup", "POST /api/setup/t3", "GET /api/setup"]);
  assert.equal(shown("[data-t3-health]"), false, "gone once T3 Code is back");
  assert.ok(reconnects.includes("connect"), "the app reconnects right away");
});

test("the banner explains a turned-away token, stays quiet while connected, and only hints on a remote device", async () => {
  setupAnswers = [status({ t3Health: "token-rejected", t3Reachable: true, localAllowed: false })];
  await act(async () => {
    useApp.setState({ needsT3Setup: false, connection: "closed" });
    root.render(h(T3HealthBanner, { graceMs: 1, pollMs: 60_000 }));
  });
  await wait(20);
  const banner = document.querySelector("[data-t3-health]");
  assert.equal(banner?.getAttribute("data-t3-health"), "token-rejected");
  assert.match(banner!.textContent ?? "", /threebot up/);
  assert.equal(button("Reconnect"), undefined, "no fix this device can't run");
  // A phone is often that remote device, so the instructions can't be hidden or cut off there.
  const steps = [...banner!.querySelectorAll("p, p *")];
  assert.ok(steps.some((el) => /threebot up/.test(el.textContent ?? "")));
  for (const el of steps) assert.doesNotMatch(el.className, /sr-only|hidden|truncate|line-clamp/);
  await act(async () => useApp.setState({ connection: "open" }));
  assert.equal(shown("[data-t3-health]"), false, "the connection came back on its own");
  // A gateway that doesn't answer is the app's offline state, not a T3 problem.
  requests.length = 0;
  setupAnswers = [];
  await act(async () => useApp.setState({ connection: "closed" }));
  await wait(20);
  assert.ok(requests.some((r) => r.path === "/api/setup"));
  assert.equal(shown("[data-t3-health]"), false);
});

// ---------- the getting-started checklist ----------

test("the checklist shows on new installs only, and waits for the routine list", () => {
  const one = { alpha: bot("alpha") };
  const show = (over: Record<string, unknown> = {}) => quickstartVisible({ bots: one, tasks: [], tasksLoaded: true, dismissed: false, now: NOW, ...over });
  assert.equal(show(), true, "a first Bot without a routine");
  assert.equal(show({ bots: {} }), true, "no Bot yet");
  assert.equal(show({ tasksLoaded: false }), false, "routines not loaded yet: no flash on a returning user");
  assert.equal(show({ bots: {}, tasksLoaded: false }), true, "nothing to wait for without a Bot");
  assert.equal(show({ dismissed: true }), false);
  assert.equal(show({ tasks: [routine("p-alpha")] }), false, "already has a routine");
  assert.equal(show({ tasks: [routine("p-alpha", { title: "Tidy memory" })] }), true, "the automatic memory tidy-up doesn't count");
  assert.equal(show({ bots: { a: bot("a"), b: bot("b"), c: bot("c") } }), false, "three Bots: an established install");
  assert.equal(show({ bots: { a: bot("a"), b: bot("b"), c: bot("c", { hidden: true }) } }), true, "hidden Bots don't count");
  assert.equal(show({ bots: { alpha: bot("alpha", { createdAt: new Date(NOW - QUICKSTART_FRESH_MS - 1).toISOString() }) } }), false, "first Bot older than two weeks");
  assert.deepEqual(
    quickstartSteps({ connected: true, bots: one, tasks: [] }).map((step) => `${step.id}:${step.done}`),
    ["connect:true", "bot:true", "routine:false"],
  );
  assert.deepEqual(quickstartSteps({ connected: false, bots: {}, tasks: [] }).map((step) => step.done), [false, false, false]);
});

test("a starter routine is on, posts in the Bot's chat and keeps the chat's model and autonomy", () => {
  const alpha = bot("alpha");
  const thread = { id: "t-alpha", runtimeMode: "full-access", modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" } };
  useApp.setState({ threads: { "t-alpha": thread } });
  const briefing = starterRoutineInput({ starter: starterRoutineById("morning-briefing"), bot: alpha, thread, timeOfDay: "07:45", topic: "", commandId: "c-1" });
  assert.equal(briefing.title, "Morning briefing");
  assert.equal(briefing.enabled, true);
  assert.equal(briefing.threadId, "t-alpha");
  assert.equal(briefing.projectId, "p-alpha");
  assert.equal(briefing.runtimeMode, "full-access");
  assert.deepEqual(briefing.modelSelection, thread.modelSelection);
  assert.deepEqual(briefing.schedule, { type: "fixed_time", timeOfDay: "07:45", weekdays: [1, 2, 3, 4, 5] });
  const digest = starterRoutineInput({ starter: starterRoutineById("news-digest"), bot: alpha, thread: undefined, timeOfDay: "08:30", topic: "  Formula 1 ", commandId: "c-2" });
  assert.equal(digest.title, "Daily news digest: Formula 1");
  assert.match(digest.prompt, /about Formula 1 from the last 24 hours/);
  assert.deepEqual(digest.schedule, { type: "fixed_time", timeOfDay: "08:30" }, "every day");
  assert.equal(digest.runtimeMode, "auto", "no chat yet: the app's default autonomy, not approval on every step");
  const fallback = starterRoutineInput({ starter: starterRoutineById("news-digest"), bot: alpha, thread: undefined, timeOfDay: "08:30", topic: "", commandId: "c-3" });
  assert.equal(fallback.title, "Daily news digest");
  assert.match(fallback.prompt, /AI and technology/);
  assert.throws(() => starterRoutineInput({ starter: STARTER_ROUTINES[0], bot: bot("x", { model: null }), thread: undefined, timeOfDay: "08:00", topic: "", commandId: "c" }), /model/);
  assert.deepEqual(STARTER_ROUTINES.map((starter: { weekdays?: number[] }) => starterDays(starter)), ["Weekdays", "Every day", "Fridays"]);
  // Only Bots with a chat on this machine can take one; the primary Bot is offered first.
  assert.deepEqual(routineReadyBots({ a: bot("a"), b: bot("b", { primary: true }), c: bot("c", { projectId: null }), d: bot("d", { activeEnvironmentId: "env-remote" }) }, []).map((b: { slug: string }) => b.slug), ["b", "a"]);
});

test("the checklist's last step creates a routine in one click, runs it now and opens the chat", async () => {
  const alpha = bot("alpha", { primary: true });
  await act(async () => {
    useApp.setState({
      bots: { alpha }, tasks: [], tasksLoaded: true, needsT3Setup: false, providers: [{ instanceId: "claudeAgent", models: [] }], machines: [],
      threads: { "t-alpha": { id: "t-alpha", runtimeMode: "auto", modelSelection: model } }, selected: null, settings: { sections: [], beta: { projects: false } },
    });
    root.render(h(SidebarReminders, {}));
  });
  const card = document.querySelector(".quickstart-card");
  assert.ok(card !== null, "shown on a fresh install");
  assert.equal(card!.getAttribute("data-quickstart"), "routine");
  assert.match(card!.textContent ?? "", /2\/3/);
  assert.equal(shown(".star-reminder"), false, "one card at a time");

  await click(button(/Add a routine/));
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog !== null);
  assert.match(dialog!.textContent ?? "", /Alpha runs it on schedule/);
  await click(document.querySelector<HTMLElement>('[data-starter-routine="news-digest"]')!);
  const topic = document.querySelector<HTMLInputElement>('[role="dialog"] input:not([type="time"])')!;
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setValue.call(topic, "Formula 1");
    topic.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await click(button("Create & run now"));
  await wait(10);

  const upsert = calls.find((c) => c.tag === "scheduledTasks.upsert");
  assert.ok(upsert, "saved through T3");
  assert.equal(upsert!.payload.title, "Daily news digest: Formula 1");
  assert.equal(upsert!.payload.enabled, true);
  assert.equal(upsert!.payload.threadId, "t-alpha");
  assert.equal(upsert!.payload.runtimeMode, "auto");
  assert.deepEqual(calls.find((c) => c.tag === "scheduledTasks.runNow")?.payload, { id: "r-new" }, "and run once right away");
  assert.equal(useApp.getState().selected, "alpha", "the Bot's chat opens to watch it");
  assert.equal(shown('[role="dialog"]'), false);
  assert.equal(shown(".quickstart-card"), false, "done: the checklist leaves");
  assert.ok(useApp.getState().tasks.some((task: { id: string }) => task.id === "r-new"));
});

test("× puts the checklist away for good; an established install never sees it", async () => {
  await act(async () => {
    useApp.setState({ bots: { alpha: bot("alpha") }, tasks: [], tasksLoaded: true, needsT3Setup: false, providers: [], providersLoaded: true, machines: [] });
    root.render(h(SidebarReminders, {}));
  });
  assert.equal(document.querySelector(".quickstart-card")?.getAttribute("data-quickstart"), "connect", "no AI account yet: that step comes first");
  await click(document.querySelector<HTMLElement>('[aria-label="Dismiss the getting started checklist"]')!);
  assert.equal(shown(".quickstart-card"), false);
  assert.equal(localStorage.getItem(QUICKSTART_DISMISSED_KEY), "1");
  await act(async () => root.unmount());
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(h(SidebarReminders, {})));
  assert.equal(shown(".quickstart-card"), false, "remembered after a reload");

  localStorage.clear();
  await act(async () => useApp.setState({ bots: { a: bot("a"), b: bot("b"), c: bot("c") } }));
  assert.equal(shown(".quickstart-card"), false, "three Bots");
  await act(async () => useApp.setState({ bots: { a: bot("a") }, tasks: [routine("p-a")] }));
  assert.equal(shown(".quickstart-card"), false, "a routine already");
  await act(async () => useApp.setState({ tasks: [], tasksLoaded: true }));
  await act(async () => root.render(h(SidebarReminders, { suppressed: true })));
  assert.equal(shown(".quickstart-card"), false, "quiet while the first-run wizard is open");
});

test("a dropped connection stays quiet for the grace period, then offers an immediate retry without claiming T3 stopped", async () => {
  setupAnswers = [];
  useApp.setState({ needsT3Setup: false, connection: "closed", offline: true });
  await act(async () => root.render(h(T3HealthBanner, { graceMs: 60_000, pollMs: 60_000 })));
  await wait(20);
  assert.equal(shown(".t3-health-banner"), false, "a blip leaves only the header's Offline status");
  await act(async () => root.render(h(T3HealthBanner, { graceMs: 1, pollMs: 60_000 })));
  await wait(20);
  const banner = document.querySelector(".t3-health-banner");
  assert.match(banner?.textContent ?? "", /Reconnecting/);
  assert.equal(banner?.getAttribute("data-tone"), "info", "not an alarm");
  assert.equal(shown("[data-t3-health]"), false, "no T3 problem without the gateway saying so");
  await click(button("Retry"));
  assert.deepEqual(reconnects, ["checkAlive"]);
  await click(document.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]'));
  assert.equal(shown(".t3-health-banner"), false);
  await act(async () => useApp.setState({ offline: false, connection: "open" }));
  await act(async () => useApp.setState({ offline: true, connection: "closed" }));
  await wait(20);
  assert.equal(shown(".t3-health-banner"), true, "a later drop shows again");
});
