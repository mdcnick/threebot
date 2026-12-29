import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { after, afterEach, beforeEach, test } from "node:test";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
} as unknown as typeof MessageChannel;
const window = domWindow(new Window({ url: "http://failover.test/", width: 390, height: 844 }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "location", "history", "requestAnimationFrame", "cancelAnimationFrame", "MutationObserver", "ResizeObserver", "IntersectionObserver"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key as keyof typeof window] });
}
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;
let handler: Handler = () => new Response("{}", { status: 404 });
const requests: { url: string; init?: RequestInit }[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => { requests.push({ url: String(input), init }); return handler(String(input), init); }) as typeof fetch;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "model-failover-test-entry",
    resolveId: (id) => (id.endsWith("virtual:model-failover") ? "\0model-failover" : undefined),
    load: (id) => id === "\0model-failover" ? `
      export { createElement as h, act } from "react";
      export { createRoot } from "react-dom/client";
      export { ModelFailoverNotice, RoutineFailoverLine, noticeFor } from ${JSON.stringify(`${src}components/ModelFailoverNotice.tsx`)};
      export { RoutineAdvancedFields } from ${JSON.stringify(`${src}components/RoutineAdvancedFields.tsx`)};
      export * from ${JSON.stringify(`${src}lib/modelFailover.ts`)};
      export * from ${JSON.stringify(`${src}lib/routineChains.ts`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:model-failover", write: false },
});
const directory = await mkdtemp(join(tmpdir(), "model-failover-test-"));
await writeFile(join(directory, "entry.mjs"), entryChunk(bundle).code);
const app = await import(pathToFileURL(join(directory, "entry.mjs")).href);
const { h, act, createRoot, ModelFailoverNotice, RoutineFailoverLine, RoutineAdvancedFields, noticeFor, useApp, t3 } = app;

const CODEX = { instanceId: "codex", model: "gpt-6.1-sol" };
const CLAUDE = { instanceId: "claude", model: "claude-opus-5-5" };
const providers = [
  { instanceId: "codex", driver: "codex", displayName: "Codex", enabled: true, status: "ready", models: [{ slug: "gpt-6.1-sol", name: "GPT-6.1 Sol" }] },
  { instanceId: "claude", driver: "claudeAgent", displayName: "Claude", enabled: true, status: "ready", models: [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5" }] },
];
const event = (patch: Record<string, unknown> = {}) => ({
  id: "e1", at: new Date().toISOString(), threadId: "main", taskId: null, bot: "alpha", runId: "r1", reason: "usage_limit", error: "You've hit your usage limit",
  from: CODEX, to: CLAUDE, source: "backup", hop: 1, mode: "continue", outcome: "retried", result: "pending", ...patch,
});
const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "main" };

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  requests.length = 0;
  window.localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  useApp.setState({ providers, threads: { main: { id: "main", modelSelection: CLAUDE } }, bots: { alpha: bot } });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true, force: true });
});

const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

test("events from the gateway are read strictly and the newest fresh one is the notice", () => {
  assert.equal(app.parseFailoverEvent({ ...event(), reason: "mystery" }), null);
  assert.equal(app.parseFailoverEvent({ ...event(), from: { instanceId: "" } }), null);
  const parsed = app.parseFailoverEvent({ ...event({ outcome: "skipped", skip: "side_effects", to: null, result: null }), extra: true });
  assert.deepEqual([parsed.skip, parsed.to, parsed.outcome], ["side_effects", null, "skipped"]);
  const now = Date.parse("2026-12-14T12:00:00Z");
  assert.equal(noticeFor([event({ at: "2026-12-14T11:00:00Z" })], [], now)?.id, "e1");
  assert.equal(noticeFor([event({ at: "2026-12-12T11:00:00Z" })], [], now), null, "yesterday's failover is history");
  assert.equal(noticeFor([event({ at: "2026-12-14T11:00:00Z" })], ["e1"], now), null, "dismissed");
});

test("the send path only switches early when the account is used up and the backup is another, live account", () => {
  const exhausted = new Set(["codex"]);
  assert.deepEqual(app.proactiveBackup(CODEX, CLAUDE, exhausted), CLAUDE);
  assert.equal(app.proactiveBackup(CLAUDE, CODEX, exhausted), null, "the conversation's account is fine");
  assert.equal(app.proactiveBackup(CODEX, { instanceId: "codex", model: "other" }, exhausted), null, "same account");
  assert.equal(app.proactiveBackup(CODEX, CLAUDE, new Set(["codex", "claude"])), null, "backup used up too");
  assert.equal(app.proactiveBackup(CODEX, null, exhausted), null);
  assert.equal(app.failoverModelLabel(CLAUDE, providers), "Claude Opus 5.5");
  assert.equal(app.failoverModelLabel(CODEX, providers), "GPT-6.1 Sol (Codex)");
  assert.equal(app.failoverModelLabel({ instanceId: "x", model: "raw-slug" }, providers), "raw-slug");
});

test("routine chains go to the gateway and come back cleaned", async () => {
  handler = (url, init) => {
    if (url === "/api/routine-fallbacks") return json({ tasks: { "task-1": { fallbackModels: [CLAUDE, { bad: true }] }, empty: { fallbackModels: [] } } });
    if (url === "/api/routine-fallbacks/task%3A1" && init?.method === "PUT") return json({ taskId: "task:1", fallbackModels: JSON.parse(String(init.body)).fallbackModels });
    if (url === "/api/routine-fallbacks/bad" && init?.method === "PUT") return json({ error: "Choose up to 6 fallback models." }, 400);
    return json({}, 404);
  };
  assert.deepEqual(await app.gatewayRoutineChains(), { "task-1": [CLAUDE] });
  assert.deepEqual(await app.saveGatewayRoutineChain("task:1", [CLAUDE]), [CLAUDE]);
  assert.equal(requests.at(-1)?.init?.headers && (requests.at(-1)!.init!.headers as Record<string, string>)["content-type"], "application/json");
  await assert.rejects(app.saveGatewayRoutineChain("bad", [CLAUDE]), /up to 6/);
  await app.deleteGatewayRoutineChain("task:1");
  assert.equal(requests.at(-1)?.init?.method, "DELETE");
  handler = () => json({}, 404);
  assert.deepEqual(await app.gatewayRoutineChains(), {}, "an older gateway has no chains");
  assert.deepEqual(await app.failoverEvents({ thread: "main" }), [], "and no failover history");
});

test("the chat says which model took over and why, switches back, and can be dismissed", async () => {
  handler = (url) => url.startsWith("/api/model-failover?") ? json({ events: [event()] }) : json({}, 404);
  const commands: Record<string, unknown>[] = [];
  const original = t3.call.bind(t3);
  t3.call = async (tag: string, payload: Record<string, unknown>) => { commands.push({ tag, ...payload }); return tag === "orchestration.dispatchCommand" ? { sequence: 1 } : {}; };
  try {
    await act(async () => root.render(h(ModelFailoverNotice, { bot, threadId: "main" })));
    await settle();
    assert.equal(requests[0]?.url, "/api/model-failover?thread=main&limit=5");
    const text = host.textContent ?? "";
    assert.match(text, /Backup model/);
    assert.match(text, /Claude Opus 5\.5 took over from GPT-6\.1 Sol \(Codex\): it hit its usage limit\./);
    assert.match(text, /Working on it/);
    const back = [...host.querySelectorAll("button")].find((button) => /Switch back to GPT-6\.1 Sol/.test(button.textContent ?? ""));
    assert.ok(back, "switch back is offered while the conversation is on the backup");
    await act(async () => back!.click());
    await settle();
    // Back to the model the Bot had: only its main chat, leaving the default for new chats untouched.
    assert.equal(commands.some((command) => command.tag === "projects.mutate"), false, "switching back never rewrites the default for new chats");
    assert.ok(commands.some((command) => command.tag === "orchestration.dispatchCommand" && command.type === "thread.model-selection.set" && JSON.stringify(command.modelSelection) === JSON.stringify(CODEX)));
    assert.equal(host.querySelector(".model-failover-notice"), null, "switching back closes the notice");
  } finally { t3.call = original; }
});

test("a declined failover says why; dismissing it is remembered on this device", async () => {
  handler = () => json({ events: [event({ id: "e2", outcome: "skipped", skip: "side_effects", to: null, mode: null, result: null, reason: "rate_limit" })] });
  await act(async () => root.render(h(ModelFailoverNotice, { bot, threadId: "main" })));
  await settle();
  assert.match(host.textContent ?? "", /GPT-6\.1 Sol \(Codex\) failed: it was rate limited\. The backup didn't take over: the turn had already run tools, so it wasn't sent twice\./);
  assert.equal([...host.querySelectorAll("button")].some((button) => /Switch back/.test(button.textContent ?? "")), false);
  const close = host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
  await act(async () => close!.click());
  assert.equal(host.querySelector(".model-failover-notice"), null);
  assert.match(window.localStorage.getItem("threebot.failover.dismissed") ?? "", /e2/);
  await act(async () => root.render(h("div", null)));
  await act(async () => root.render(h(ModelFailoverNotice, { bot, threadId: "main" })));
  await settle();
  assert.equal(host.querySelector(".model-failover-notice"), null, "still dismissed after a remount");
});

test("a remote conversation asks nothing: the gateway only watches its own machine", async () => {
  handler = () => json({ events: [event()] });
  await act(async () => root.render(h(ModelFailoverNotice, { bot, threadId: "environment:remote-env:main" })));
  await settle();
  assert.equal(requests.length, 0);
  assert.equal(host.querySelector(".model-failover-notice"), null);
});

test("a routine shows its last failover, and its fallback editor shows without T3's own support", async () => {
  handler = () => json({ events: [event({ taskId: "task-1", source: "routine", result: "succeeded" })] });
  await act(async () => root.render(h(RoutineFailoverLine, { taskId: "task-1" })));
  await settle();
  assert.equal(requests[0]?.url, "/api/model-failover?task=task-1&limit=5");
  assert.match(host.textContent ?? "", /Last failover · Claude Opus 5\.5 took over from GPT-6\.1 Sol \(Codex\)/);
  assert.match(host.textContent ?? "", /Finished on the backup/);

  let value = { fallbackModels: [] as { instanceId: string; model: string }[], gateScript: null };
  const render = () => root.render(h(RoutineAdvancedFields, { value, onChange: (next: typeof value) => { value = next; }, providers, primary: CODEX, fallbacksSupported: true, gateSupported: false }));
  await act(async () => render());
  assert.match(host.textContent ?? "", /Fallback models/);
  assert.match(host.textContent ?? "", /Threebot retries the run on these, in order\. Up to 6 models from up to 3 providers\./);
  const add = [...host.querySelectorAll("button")].find((button) => /Add a fallback model/.test(button.textContent ?? ""));
  await act(async () => add!.click());
  assert.deepEqual(value.fallbackModels, [CLAUDE], "the first model that isn't the routine's own");
  await act(async () => root.render(h(RoutineAdvancedFields, { value: { fallbackModels: [], gateScript: null }, onChange: () => {}, providers, primary: CODEX, fallbacksSupported: false, gateSupported: false })));
  assert.equal(host.querySelector("[data-routine-advanced]"), null, "another machine's routine without T3 support stays hidden");
});

test("switching back keeps the failover notice and reports the error when the main thread update fails", async () => {
  handler = (url) => url.startsWith("/api/model-failover?") ? json({ events: [event()] }) : json({}, 404);
  useApp.setState({ botModelSync: {} } as any);
  const commands: Record<string, unknown>[] = [];
  const original = t3.call.bind(t3);
  t3.call = async (tag: string, payload: Record<string, unknown>) => {
    commands.push({ tag, ...payload });
    if (tag === "orchestration.dispatchCommand" && payload.type === "thread.model-selection.set") throw new Error("thread offline");
    return tag === "orchestration.dispatchCommand" ? { sequence: 1 } : {};
  };
  try {
    await act(async () => root.render(h(ModelFailoverNotice, { bot, threadId: "main" })));
    await settle();
    const back = [...host.querySelectorAll("button")].find((button) => /Switch back to GPT-6\.1 Sol/.test(button.textContent ?? ""));
    assert.ok(back);
    await act(async () => back!.click());
    await settle();
    assert.match(host.textContent ?? "", /Backup model/);
    assert.equal((host.querySelector(".model-failover-notice") === null), false, "the failover notice stays visible after a failed switch back");
    assert.equal(useApp.getState().toast, "thread offline");
    assert.equal(commands.some((command) => command.tag === "projects.mutate"), false, "a failed switch back never rewrites the default for new chats");
    assert.equal(useApp.getState().botModelSync.project?.partial ?? null, null, "a failed main-chat write leaves no partial retry warning");
  } finally { t3.call = original; }
});
