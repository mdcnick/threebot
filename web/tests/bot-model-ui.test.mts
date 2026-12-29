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
} as unknown as typeof MessageChannel;

const window = domWindow(new Window({ url: "http://bot-model-ui.test", width: 390, height: 844, settings: { device: { prefersReducedMotion: "reduce" } } }));
for (const key of [
  "window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent",
  "FocusEvent", "PointerEvent", "localStorage", "location", "history", "requestAnimationFrame", "cancelAnimationFrame",
  "MutationObserver", "ResizeObserver", "IntersectionObserver", "getComputedStyle", "matchMedia",
]) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    value: typeof (window as any)[key] === "function" && (key === "getComputedStyle" || key === "matchMedia")
      ? (window as any)[key].bind(window)
      : (window as any)[key],
  });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
(window as any).HTMLElement.prototype.getClientRects = () => [{ width: 32, height: 32 }] as unknown as DOMRectList;
(window as any).HTMLElement.prototype.scrollIntoView = () => {};
if (!(window as any).matchMedia) {
  (window as any).matchMedia = (query: string) => ({
    matches: false, media: query, addEventListener() {}, removeEventListener() {},
    addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false,
  });
}
globalThis.fetch = (async () => Response.json({ configured: false })) as typeof fetch;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "bot-model-ui-test",
    resolveId: (id) => (id.endsWith("virtual:bot-model-ui") ? "\0bot-model-ui" : undefined),
    load: (id) => (id === "\0bot-model-ui" ? `
      export { createElement as h, act } from "react";
      export { createRoot } from "react-dom/client";
      export { ModelSection } from ${JSON.stringify(`${src}components/details/DetailsOverviewTab.tsx`)};
      export { ChatComposer } from ${JSON.stringify(`${src}components/ChatComposer.tsx`)};
      export { SearchDialog } from ${JSON.stringify(`${src}components/SearchDialog.tsx`)};
      export { setKeyboardShortcutsMode } from ${JSON.stringify(`${src}lib/shortcuts.ts`)};
      export { chatDraft } from ${JSON.stringify(`${src}lib/chatDrafts.ts`)};
      export { useApp, toast } from ${JSON.stringify(`${src}store.ts`)};
      export { t3, environmentT3, T3Client } from ${JSON.stringify(`${src}lib/t3.ts`)};
      export { watchProviderDataForScope } from ${JSON.stringify(`${src}lib/providerData.ts`)};
      export { botScopedKey } from ${JSON.stringify(`${src}lib/botThreads.ts`)};
    ` : undefined),
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:bot-model-ui", write: false },
});
const directory = await mkdtemp(join(tmpdir(), "bot-model-ui-"));
await writeFile(join(directory, "entry.mjs"), entryChunk(bundle).code);
const runtime = await import(pathToFileURL(join(directory, "entry.mjs")).href);
const { h, act, createRoot, ModelSection, ChatComposer, SearchDialog, setKeyboardShortcutsMode, useApp, t3, T3Client, environmentT3, watchProviderDataForScope, botScopedKey } = runtime;

const providers = [
  {
    instanceId: "codex", driver: "codex", displayName: "Codex", enabled: true, status: "ready",
    models: [
      {
        slug: "gpt-fast", name: "GPT Fast", inputModalities: ["text"],
        capabilities: { optionDescriptors: [{ id: "effort", label: "Effort", type: "select", currentValue: "medium", options: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }] }] },
      },
      {
        slug: "gpt-deep", name: "GPT Deep",
        capabilities: { optionDescriptors: [{ id: "effort", label: "Effort", type: "select", currentValue: "medium", options: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }] }] },
      },
      { slug: "gpt-vision", name: "GPT Vision", inputModalities: ["text", "image"] },
    ],
  },
  {
    instanceId: "claude", driver: "claudeAgent", displayName: "Claude", enabled: true, status: "ready",
    models: [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5" }],
  },
];
const FAST = { instanceId: "codex", model: "gpt-fast", options: [] };
const FAST_HIGH = { instanceId: "codex", model: "gpt-fast", options: [{ id: "effort", value: "high" }] };
const DEEP = { instanceId: "codex", model: "gpt-deep", options: [] };
const CLAUDE = { instanceId: "claude", model: "claude-opus-5-5", options: [] };
const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "main", shape: "blob", color: "blue", createdAt: "2026-01-01", workspaceRoot: "/fixture", notifications: true };
const shell = (id: string, modelSelection: any, patch: Record<string, unknown> = {}) => ({
  id, projectId: "project", title: "Conversation", status: "completed", activityRunStatus: null, pendingRuntimeRequest: null,
  settledOverride: null, settledAt: null, archivedAt: null, snoozedUntil: null,
  lineage: { parentThreadId: null, rootThreadId: id }, updatedAt: "2026-01-02T00:00:00Z", modelSelection, ...patch,
});
const project = (defaultModelSelection: any) => ({ id: "project", title: "Project", workspaceRoot: "/fixture", defaultModelSelection, archivedAt: null, createdAt: "2026-01-01", updatedAt: "2026-01-01" });
const syncKey = "project";
const partial = (requested: any, savedProject = requested, patch: Record<string, unknown> = {}) => ({
  botKey: syncKey, slug: bot.slug, busy: false, target: null,
  partial: { requested, savedProject, retryTarget: "mainThread", error: "thread offline", uncertain: false, mainAtFailure: FAST, ...patch },
});

const calls: { tag: string; payload: any }[] = [];
const dispatchCalls = () => calls.filter((call) => call.tag === "orchestration.dispatchCommand").map((call) => call.payload);
let fetchHandler: (tag: string, payload: any) => Promise<any> = async (tag) => tag === "orchestration.dispatchCommand" ? { sequence: 1 } : {};
const installTransport = (handler?: (tag: string, payload: any) => Promise<any>) => {
  calls.length = 0;
  fetchHandler = handler ?? (async (tag) => tag === "orchestration.dispatchCommand" ? { sequence: 1 } : {});
  t3.call = async (tag: string, payload: any) => { calls.push({ tag, payload }); return fetchHandler(tag, payload); };
  t3.dispatch = async (command: any) => { calls.push({ tag: "orchestration.dispatchCommand", payload: { commandId: "test", ...command } }); return fetchHandler("orchestration.dispatchCommand", command); };
  T3Client.prototype.connect = () => {};
};

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
let botSeq = 0;
const freshBot = (patch: Record<string, unknown> = {}) => ({ ...bot, slug: `alpha-${++botSeq}`, ...patch });
const baseState = (overrides: Record<string, unknown> = {}) => ({
  bots: { alpha: bot }, historicalBots: {}, botModelSync: {}, projects: { [syncKey]: project(FAST) }, threads: { main: shell("main", FAST) },
  providers, providerModelPreferences: {}, allProviders: providers, machines: null,
  auth: "ready", connection: "open", offline: false, selected: "alpha", selectedThreadId: "main",
  dialog: null, detailsOpen: true, detailsTab: "details", page: null, routineAlerts: {}, rooms: {}, previews: {}, tasks: [],
  searchSession: { query: "", filter: "All", index: 0, scrollTop: 0 }, searchResultRevision: 0, settings: { sections: [], autoReview: true },
  runtimeFeatures: { ...useApp.getState().runtimeFeatures, sideChats: false },
  toast: null, toastLink: null, ...overrides,
});

beforeEach(() => {
  window.localStorage.clear();
  calls.length = 0;
  installTransport();
  setKeyboardShortcutsMode("auto");
  useApp.setState(baseState() as any);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
});
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true, force: true });
});

const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const closePicker = async () => {
  const close = [...document.querySelectorAll<HTMLButtonElement>('[data-bot-modal] button[aria-label="Close"]')].at(-1);
  if (close) await act(async () => close.click());
};
const buttons = () => [...host.querySelectorAll<HTMLButtonElement>("button")];
const byText = (pattern: RegExp) => buttons().find((button) => pattern.test(button.textContent ?? ""));
const byAria = (pattern: RegExp) => buttons().find((button) => pattern.test(button.getAttribute("aria-label") ?? ""));
const containsNull = (value: unknown) => value === null;

test("aligned main thread shows one compact picker, changes both, and Set separately keeps both rows open", async () => {
  const target = freshBot();
  useApp.setState(baseState({ bots: { [target.slug]: target }, selected: target.slug }) as any);
  await act(async () => root.render(h(ModelSection, { bot: target, threadId: "main" })));
  const text = host.textContent ?? "";
  assert.match(text, /Used for main chat, new side chats, and routines\./);
  assert.ok(byText(/Use different models/));
  assert.ok(byAria(/^Model: Fast/));
  assert.equal(/Main chat and new chats are using different models\./.test(text), false);

  const trigger = byAria(/^Model: Fast/);
  await act(async () => trigger!.click());
  const deep = document.querySelector<HTMLButtonElement>('button.model-row[data-model-slug="gpt-deep"]');
  assert.ok(deep);
  await act(async () => deep!.click());
  await closePicker();
  await settle();
  assert.equal(calls.filter((call) => call.tag === "projects.mutate").length, 1);
  assert.deepEqual(calls.find((call) => call.tag === "projects.mutate")!.payload.defaultModelSelection, DEEP);
  assert.deepEqual(dispatchCalls().map((command) => [command.type, command.threadId]), [["thread.model-selection.set", "main"]]);
  assert.equal(calls.find((call) => call.tag === "projects.mutate")!.payload.projectId, "project");

  await act(async () => byText(/Use different models/)!.click());
  assert.ok(byAria(/^Main chat:/));
  assert.ok(byAria(/^New chats:/));
  assert.match(host.textContent ?? "", /Side chats, routines, and future chats\./);
  assert.match(host.textContent ?? "", /Use one model for both/);
  assert.equal(/Used for main chat, new side chats, and routines\./.test(host.textContent ?? ""), false);

  await act(async () => byAria(/^Main chat:/)!.click());
  const deepMain = document.querySelector<HTMLButtonElement>('button.model-row[data-model-slug="gpt-deep"]');
  assert.ok(deepMain);
  await act(async () => deepMain!.click());
  await closePicker();
  await settle();
  const lastDispatch = dispatchCalls().at(-1);
  assert.deepEqual([lastDispatch.type, lastDispatch.threadId], ["thread.model-selection.set", "main"]);
  assert.equal(lastDispatch.modelSelection.model, "gpt-deep");
  assert.equal(calls.filter((call) => call.tag === "projects.mutate").length, 1, "the main chat picker never rewrites new chats");

  await act(async () => byText(/Use one model for both/)!.click());
  assert.match(host.textContent ?? "", /Used for main chat, new side chats, and routines\./);

  await act(async () => byText(/Use different models/)!.click());
  const otherBot = { ...target, slug: `${target.slug}-moved` };
  await act(async () => root.render(h(ModelSection, { bot: otherBot, threadId: "main" })));
  assert.equal(byAria(/^Main chat:/) === undefined, true, "changing the Bot resets the local separate state");
});

test("divergent rows name each picker, distinguish options-only differences, and copy the main thread model to new threads", async () => {
  const target = freshBot();
  useApp.setState(baseState({
    bots: { [target.slug]: target }, selected: target.slug,
    projects: { [syncKey]: project(DEEP) },
    threads: { main: shell("main", FAST) },
  }) as any);
  await act(async () => root.render(h(ModelSection, { bot: target, threadId: "main" })));
  const text = host.textContent ?? "";
  assert.match(text, /Main chat and new chats are using different models\./);
  assert.match(text, /Side chats, routines, and future chats\./);
  assert.ok(byAria(/^Main chat: Fast/));
  assert.ok(byAria(/^New chats: Deep/));
  assert.ok(byText(/Use main chat model for both/));
  assert.match(byAria(/^Main chat:/)!.textContent ?? "", /Fast/);
  assert.match(byAria(/^New chats:/)!.textContent ?? "", /Deep/);
  assert.ok(host.querySelector(".rounded-2xl.bg-card.min-w-0"));
  for (const button of buttons().filter((entry) => /Main chat|New chats|Use main chat|Use different models/.test(entry.getAttribute("aria-label") ?? entry.textContent ?? ""))) {
    assert.match(button.className, /min-h-11/);
  }

  await act(async () => byText(/Use main chat model for both/)!.click());
  await settle();
  assert.equal(calls.filter((call) => call.tag === "projects.mutate").length, 1);
  assert.deepEqual(calls.find((call) => call.tag === "projects.mutate")!.payload.defaultModelSelection, FAST);
  assert.equal(dispatchCalls().length, 0, "copying to new chats leaves the main chat untouched");

  const optionsTarget = freshBot();
  await act(async () => {
    useApp.setState(baseState({
      bots: { [optionsTarget.slug]: optionsTarget }, selected: optionsTarget.slug,
      projects: { [syncKey]: project(FAST_HIGH) },
      threads: { main: shell("main", FAST) },
    }) as any);
  });
  await act(async () => root.render(h(ModelSection, { bot: optionsTarget, threadId: "main" })));
  const optionsText = host.textContent ?? "";
  assert.match(optionsText, /Main chat and new chats are using different models\./);
  assert.match(optionsText, /High/);
  assert.match(optionsText, /Medium/);
});

test("a null default for new threads is shown as Not set while divergent", async () => {
  const target = freshBot();
  useApp.setState(baseState({
    bots: { [target.slug]: target }, selected: target.slug,
    projects: { [syncKey]: project(null) },
    threads: { main: shell("main", FAST) },
  }) as any);
  await act(async () => root.render(h(ModelSection, { bot: target, threadId: "main" })));
  assert.match(host.textContent ?? "", /Main chat and new chats are using different models\./);
  assert.match(host.textContent ?? "", /Not set/);
  assert.ok(byAria(/^New chats: Not set/));
  assert.equal((host.textContent ?? "").match(/Not set/g)?.length, 1, "Not set appears once in the New chats row");
  assert.equal(/Used for main chat, new side chats, and routines\./.test(host.textContent ?? ""), false);
});

test("aligning from divergent keeps both rows mounted and moves focus to Use one model for both", async () => {
  const target = freshBot();
  useApp.setState(baseState({
    bots: { [target.slug]: target }, selected: target.slug,
    projects: { [syncKey]: project(FAST) },
    threads: { main: shell("main", DEEP) },
  }) as any);
  await act(async () => root.render(h(ModelSection, { bot: target, threadId: "main" })));
  assert.ok(byAria(/^Main chat: Deep/));
  assert.ok(byAria(/^New chats: Fast/));
  const action = byText(/Use main chat model for both/);
  assert.ok(action);
  action!.focus();
  await act(async () => action!.click());
  await settle();
  await act(async () => {
    useApp.setState({ projects: { [syncKey]: project(DEEP) } } as any);
  });
  await settle();
  assert.ok(byAria(/^Main chat: Deep/), "the main chat row stays mounted");
  assert.ok(byAria(/^New chats: Deep/), "the new chats row stays mounted");
  const collapse = byText(/Use one model for both/);
  assert.ok(collapse, "the explicit collapse action appears once aligned");
  assert.equal(document.activeElement !== document.body, true, "focus never falls back to document.body");
  assert.equal(document.activeElement === collapse, true, "focus moves to the stable collapse action");
});

test("remote Bot labels use the remote environment providers for aria names and partial alerts", async () => {
  const remote = freshBot({ environmentId: "peer", activeEnvironmentId: "peer" });
  const projectKey = botScopedKey(remote, remote.projectId);
  const mainKey = botScopedKey(remote, remote.mainThreadId);
  const remoteFast = { instanceId: "remote-prov", model: "remote-fast", options: [] };
  const remoteDeep = { instanceId: "remote-prov", model: "remote-deep", options: [] };
  const remoteProviders = [{
    instanceId: "remote-prov", driver: "codex", displayName: "Remote Provider", enabled: true, status: "ready",
    models: [{ slug: "remote-fast", name: "Remote Fast" }, { slug: "remote-deep", name: "Remote Deep" }],
  }];
  const peer = environmentT3("peer");
  const originalCall = peer.call;
  const originalStream = peer.stream;
  peer.call = async (tag: string) => tag === "server.getConfig" ? { providers: remoteProviders } : {};
  peer.stream = () => ({ cancel() {}, done: Promise.resolve(), live: () => true });
  const stop = watchProviderDataForScope(() => {}, () => {}, { threadId: mainKey, environmentId: "peer" });
  try {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    useApp.setState(baseState({
      bots: { [remote.slug]: remote }, selected: remote.slug,
      projects: { [projectKey]: project(remoteDeep) },
      threads: { [mainKey]: shell("main", remoteFast, { projectId: "project" }) },
      botModelSync: { [projectKey]: { ...partial(remoteDeep, remoteDeep, { mainAtFailure: remoteFast }), botKey: projectKey, slug: remote.slug } },
    }) as any);
    await act(async () => root.render(h(ModelSection, { bot: remote, threadId: mainKey })));
    assert.ok(byAria(/^Main chat: Remote Fast/));
    assert.ok(byAria(/^New chats: Remote Deep/));
    const alert = host.querySelector<HTMLElement>('[role="alert"]');
    assert.ok(alert);
    assert.match(alert!.textContent ?? "", /Saved Remote Deep for new chats, but main chat is still on Remote Fast\./);
    assert.equal(/remote-deep|remote-fast/.test(alert!.textContent ?? ""), false, "raw slugs do not leak into the alert");
  } finally {
    stop();
    peer.call = originalCall;
    peer.stream = originalStream;
  }
});

test("a partial update shows an inline alert, disables actions while retrying, and retries only the main thread", async () => {
  const target = freshBot();
  let releaseRetry!: () => void;
  installTransport((tag, payload) => {
    if (tag === "orchestration.dispatchCommand" && payload.type === "thread.model-selection.set") {
      return new Promise((resolve) => { releaseRetry = () => resolve({ sequence: 1 }); });
    }
    return Promise.resolve({});
  });
  useApp.setState(baseState({
    bots: { [target.slug]: target }, selected: target.slug,
    projects: { [syncKey]: project(DEEP) },
    threads: { main: shell("main", FAST) },
    botModelSync: { [syncKey]: { ...partial(DEEP), slug: target.slug } },
  }) as any);
  await act(async () => root.render(h(ModelSection, { bot: target, threadId: "main" })));
  const alert = host.querySelector<HTMLElement>('[role="alert"]');
  assert.ok(alert);
  assert.match(alert!.textContent ?? "", /Model partially updated/);
  assert.match(alert!.textContent ?? "", /Saved Deep for new chats, but main chat is still on Fast\./);
  assert.ok(byText(/Retry main chat/));
  assert.ok(byAria(/^Main chat: Fast/));
  assert.ok(byAria(/^New chats: Deep/));
  assert.equal(byText(/Use main chat model for both/) === undefined, true, "the directional action is hidden during a partial failure");

  await act(async () => byText(/Retry main chat/)!.click());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const retrying = byText(/Retrying…/);
  assert.ok(retrying);
  assert.equal(retrying!.disabled, true);
  const status = host.querySelector<HTMLElement>('[role="status"][aria-live="polite"]');
  assert.ok(status);
  assert.equal(byAria(/^Main chat:/)!.disabled, true);
  assert.equal(byAria(/^New chats:/)!.disabled, true);
  assert.equal(byText(/Dismiss/)!.disabled, true);

  await act(async () => releaseRetry());
  await settle();
  assert.equal(calls.filter((call) => call.tag === "projects.mutate").length, 0, "retry does not rewrite the project");
  assert.deepEqual(dispatchCalls().map((command) => [command.type, command.threadId]), [["thread.model-selection.set", "main"]]);
  assert.deepEqual(dispatchCalls()[0].modelSelection, DEEP);
  assert.equal(containsNull(host.querySelector('[role="alert"]')), true);
  assert.equal(useApp.getState().botModelSync[syncKey], undefined);
});

test("partial options-only failures show option labels and can be dismissed", async () => {
  const target = freshBot();
  useApp.setState(baseState({
    bots: { [target.slug]: target }, selected: target.slug,
    projects: { [syncKey]: project(FAST_HIGH) },
    threads: { main: shell("main", FAST) },
    botModelSync: { [syncKey]: { ...partial(FAST_HIGH), slug: target.slug } },
  }) as any);
  await act(async () => root.render(h(ModelSection, { bot: target, threadId: "main" })));
  const alert = host.querySelector<HTMLElement>('[role="alert"]');
  assert.ok(alert);
  assert.match(alert!.textContent ?? "", /Fast \(High\)/);
  assert.match(alert!.textContent ?? "", /Fast \(Medium\)/);
  await act(async () => byText(/Dismiss/)!.click());
  assert.equal(containsNull(host.querySelector('[role="alert"]')), true);
  assert.equal(useApp.getState().botModelSync[syncKey], undefined);
});

test("busy state disables every model action for that Bot", async () => {
  const target = freshBot();
  useApp.setState(baseState({
    bots: { [target.slug]: target }, selected: target.slug,
    botModelSync: { [syncKey]: { botKey: syncKey, slug: target.slug, busy: true, target: "both", partial: null } },
  }) as any);
  await act(async () => root.render(h(ModelSection, { bot: target, threadId: "main" })));
  assert.equal(byAria(/^Model:/)!.disabled, true);
  assert.equal(byText(/Use different models/)!.disabled, true);
});

test("a secondary thread has one This side chat picker, notes a default fallback, and writes only that thread", async () => {
  const target = freshBot();
  const sideLineage = { parentThreadId: "main", relationshipToParent: "fork", rootThreadId: "main", sideChat: true };
  useApp.setState(baseState({
    bots: { [target.slug]: target }, selected: target.slug,
    projects: { [syncKey]: project(FAST) },
    threads: { main: shell("main", FAST), side: shell("side", DEEP, { projectId: "project", lineage: sideLineage }) },
  }) as any);
  await act(async () => root.render(h(ModelSection, { bot: target, threadId: "side" })));
  let text = host.textContent ?? "";
  assert.match(text, /This side chat/);
  assert.match(text, /Changes only this chat\./);
  assert.equal(/Used for main chat, new side chats, and routines\./.test(text), false);
  assert.equal(/Main chat/.test(text), false);
  assert.ok(byAria(/^This side chat: Deep/));
  await act(async () => byAria(/^This side chat:/)!.click());
  const fast = document.querySelector<HTMLButtonElement>('button.model-row[data-model-slug="gpt-fast"]');
  assert.ok(fast);
  await act(async () => fast!.click());
  await closePicker();
  await settle();
  assert.equal(calls.filter((call) => call.tag === "projects.mutate").length, 0);
  assert.deepEqual(dispatchCalls().map((command) => [command.type, command.threadId]), [["thread.model-selection.set", "side"]]);
  assert.equal(dispatchCalls()[0].modelSelection.model, "gpt-fast");

  await act(async () => { useApp.setState({ threads: { main: shell("main", FAST), side: shell("side", null, { lineage: sideLineage }) } } as any); });
  await act(async () => root.render(h(ModelSection, { bot: target, threadId: "side" })));
  text = host.textContent ?? "";
  assert.match(text, /Using the default for new chats\./);
  assert.ok(byAria(/^This side chat: Fast/));
});

test("loading never claims the models match or differ", async () => {
  const target = freshBot();
  useApp.setState(baseState({ bots: { [target.slug]: target }, selected: target.slug, projects: {}, threads: {} }) as any);
  await act(async () => root.render(h(ModelSection, { bot: target, threadId: "main" })));
  const text = host.textContent ?? "";
  assert.equal(/Used for main chat, new side chats, and routines\./.test(text), false);
  assert.equal(/Main chat and new chats are using different models\./.test(text), false);
  assert.equal(/Use different models/.test(text), false);
});

test("ChatComposer reports a partial vision-model switch honestly instead of Switched to", async () => {
  const target = freshBot();
  const draftKey = `bot.draft.state.${JSON.stringify([target.slug, target.mainThreadId])}`;
  window.localStorage.setItem(draftKey, JSON.stringify({
    pendingCount: 0,
    attachments: [{ type: "image", id: "img1", name: "shot.png", mimeType: "image/png", sizeBytes: 12 }],
    failed: [], inFlight: null, retryMessageId: null, replyTo: null, fresh: false,
  }));
  useApp.setState(baseState({
    bots: { [target.slug]: target }, selected: target.slug,
    projects: { [syncKey]: project(FAST) },
    threads: { main: shell("main", { instanceId: "codex", model: "gpt-fast", options: [] }) },
    botModelSync: {},
  }) as any);
  installTransport(async (tag, payload) => {
    if (tag === "orchestration.dispatchCommand" && payload.type === "thread.model-selection.set") throw new Error("thread offline");
    return tag === "orchestration.dispatchCommand" ? { sequence: 1 } : {};
  });
  await act(async () => root.render(h(ChatComposer, { bot: target, threadId: target.mainThreadId, working: false, embedded: false, offline: false, inVoiceChat: false, onVoiceChat: () => {} })));
  await settle();
  const banner = host.querySelector<HTMLElement>("[data-vision-guard-banner]");
  assert.ok(banner, "the text-only model warns about the attached image");
  const switchButton = [...banner!.querySelectorAll<HTMLButtonElement>("button")].find((button) => /Switch model/.test(button.textContent ?? ""));
  assert.ok(switchButton);
  await act(async () => switchButton!.click());
  await settle();
  const toast = useApp.getState().toast ?? "";
  assert.match(toast, /Saved GPT Vision for new chats/);
  assert.match(toast, /couldn't be switched/i);
  assert.equal(/^Switched to/.test(toast), false);
  assert.equal(useApp.getState().botModelSync[syncKey]?.partial?.requested.model, "gpt-vision");
});

test("ChatComposer reports a failed vision-model switch as an error", async () => {
  const target = freshBot();
  const draftKey = `bot.draft.state.${JSON.stringify([target.slug, target.mainThreadId])}`;
  window.localStorage.setItem(draftKey, JSON.stringify({
    pendingCount: 0,
    attachments: [{ type: "image", id: "img2", name: "shot.png", mimeType: "image/png", sizeBytes: 12 }],
    failed: [], inFlight: null, retryMessageId: null, replyTo: null, fresh: false,
  }));
  useApp.setState(baseState({
    bots: { [target.slug]: target }, selected: target.slug,
    projects: { [syncKey]: project(FAST) },
    threads: { main: shell("main", FAST) },
    botModelSync: {},
  }) as any);
  installTransport(async (tag) => {
    if (tag === "projects.mutate") throw new Error("project offline");
    return tag === "orchestration.dispatchCommand" ? { sequence: 1 } : {};
  });
  await act(async () => root.render(h(ChatComposer, { bot: target, threadId: target.mainThreadId, working: false, embedded: false, offline: false, inVoiceChat: false, onVoiceChat: () => {} })));
  await settle();
  const banner = host.querySelector<HTMLElement>("[data-vision-guard-banner]");
  assert.ok(banner);
  const switchButton = [...banner!.querySelectorAll<HTMLButtonElement>("button")].find((button) => /Switch model/.test(button.textContent ?? ""));
  await act(async () => switchButton!.click());
  await settle();
  const toast = useApp.getState().toast ?? "";
  assert.match(toast, /project offline/);
  assert.equal(/^Switched to/.test(toast), false);
  assert.equal(useApp.getState().botModelSync[syncKey], undefined);
});

const openSearch = async () => {
  await act(async () => root.render(h(SearchDialog)));
  await settle();
};
const searchInput = () => document.querySelector<HTMLInputElement>(".search-dialog input")!;
const typeSearch = (value: string) => act(async () => {
  Object.getOwnPropertyDescriptor((window as any).HTMLInputElement.prototype, "value")!.set!.call(searchInput(), value);
  searchInput().dispatchEvent(new (window as any).Event("input", { bubbles: true }));
});
const keySearch = (name: string, init: KeyboardEventInit = {}) => act(async () => {
  searchInput().dispatchEvent(new (window as any).KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init }));
});
const pickDeepFromSearch = async () => {
  await typeSearch("switch mod");
  await keySearch("Enter");
  await typeSearch("deep");
  await keySearch("Enter");
  await settle();
};

test("SearchDialog reports a partial model update and leaves the Details retry warning", async () => {
  const target = freshBot();
  useApp.setState(baseState({
    bots: { [target.slug]: target }, selected: target.slug, dialog: "search",
    projects: { [syncKey]: project(FAST) },
    threads: { main: shell("main", FAST) },
    botModelSync: {},
    sidebarCompact: false,
  }) as any);
  installTransport(async (tag, payload) => {
    if (tag === "orchestration.dispatchCommand" && payload.type === "thread.model-selection.set") throw new Error("thread offline");
    if (tag.startsWith("orchestration.")) return { entries: [], truncated: false, matches: [] };
    return tag === "orchestration.dispatchCommand" ? { sequence: 1 } : {};
  });
  await openSearch();
  await pickDeepFromSearch();
  const toast = useApp.getState().toast ?? "";
  assert.match(toast, /Saved GPT Deep for Alpha's new chats/);
  assert.match(toast, /main chat couldn't be updated/);
  assert.match(toast, /Retry in Details/);
  assert.equal(useApp.getState().dialog === null, true);
  assert.equal(useApp.getState().botModelSync[syncKey]?.partial?.savedProject.model, "gpt-deep");
});

test("SearchDialog reports a failed model update instead of success", async () => {
  const target = freshBot();
  useApp.setState(baseState({
    bots: { [target.slug]: target }, selected: target.slug, dialog: "search",
    projects: { [syncKey]: project(FAST) },
    threads: { main: shell("main", FAST) },
    botModelSync: {}, sidebarCompact: false,
  }) as any);
  installTransport(async (tag) => {
    if (tag === "projects.mutate") throw new Error("project offline");
    if (tag.startsWith("orchestration.")) return { entries: [], truncated: false, matches: [] };
    return {};
  });
  await openSearch();
  await pickDeepFromSearch();
  const toast = useApp.getState().toast ?? "";
  assert.match(toast, /project offline/);
  assert.equal(/now uses GPT Deep/.test(toast), false);
});

test("a topic's model picker says this topic", async () => {
  const target = freshBot();
  useApp.setState(baseState({ bots: { [target.slug]: target }, selected: target.slug, threads: { main: shell("main", FAST), trip: shell("trip", DEEP, { projectId: "project" }) } }) as any);
  await act(async () => root.render(h(ModelSection, { bot: target, threadId: "trip" })));
  assert.match(host.textContent ?? "", /This topic/);
  assert.ok(byAria(/^This topic: Deep/));
});

test("SearchDialog uses an honest default-only message when the Bot has no main thread", async () => {
  const target = freshBot({ mainThreadId: null });
  useApp.setState(baseState({
    bots: { [target.slug]: target }, selected: target.slug, dialog: "search",
    projects: { [syncKey]: project(FAST) },
    threads: {}, botModelSync: {}, sidebarCompact: false,
  }) as any);
  installTransport(async (tag) => {
    if (tag.startsWith("orchestration.")) return { entries: [], truncated: false, matches: [] };
    return {};
  });
  await openSearch();
  await pickDeepFromSearch();
  assert.equal(useApp.getState().toast, "Alpha now uses GPT Deep for new chats");
  assert.equal(dispatchCalls().length, 0);
  assert.equal(calls.filter((call) => call.tag === "projects.mutate").length, 1);
});


test("expanding and collapsing the model rows moves focus to the matching picker trigger", async () => {
  const target = freshBot();
  useApp.setState(baseState({ bots: { [target.slug]: target }, selected: target.slug }) as any);
  await act(async () => root.render(h(ModelSection, { bot: target, threadId: "main" })));
  const expand = byText(/Use different models/);
  assert.ok(expand);
  await act(async () => expand!.click());
  const mainTrigger = byAria(/^Main chat:/);
  assert.ok(mainTrigger);
  assert.equal(document.activeElement === mainTrigger, true, "Use different models focuses the main chat picker trigger");
  const collapse = byText(/Use one model for both/);
  assert.ok(collapse);
  await act(async () => collapse!.click());
  const single = byAria(/^Model:/);
  assert.ok(single);
  assert.equal(document.activeElement === single, true, "Use one model for both focuses the compact picker trigger");
});

test("a partial warning clears itself when the main chat already reached the requested model", async () => {
  const target = freshBot();
  useApp.setState(baseState({
    bots: { [target.slug]: target }, selected: target.slug,
    projects: { [syncKey]: project(DEEP) },
    threads: { main: shell("main", DEEP) },
    botModelSync: { [syncKey]: { ...partial(DEEP), slug: target.slug } },
  }) as any);
  await act(async () => root.render(h(ModelSection, { bot: target, threadId: "main" })));
  await settle();
  assert.equal(containsNull(host.querySelector('[role="alert"]')), true);
  assert.equal(/Saved Deep for new chats/.test(host.textContent ?? ""), false);
  assert.equal(useApp.getState().botModelSync[syncKey], undefined);
});

test("partial copy distinguishes an unconfirmed switch from a main chat that could not be updated", async () => {
  const target = freshBot();
  useApp.setState(baseState({
    bots: { [target.slug]: target }, selected: target.slug,
    projects: { [syncKey]: project(DEEP) },
    threads: { main: shell("main", FAST) },
    botModelSync: { [syncKey]: { ...partial(DEEP, DEEP, { uncertain: true }), slug: target.slug } },
  }) as any);
  await act(async () => root.render(h(ModelSection, { bot: target, threadId: "main" })));
  let alert = host.querySelector<HTMLElement>('[role="alert"]');
  assert.ok(alert);
  assert.match(alert!.textContent ?? "", /Saved Deep for new chats, but couldn't confirm whether main chat switched\./);
  assert.equal(/still on|Not set/.test(alert!.textContent ?? ""), false);

  const noCurrent = freshBot();
  await act(async () => {
    useApp.setState(baseState({
      bots: { [noCurrent.slug]: noCurrent }, selected: noCurrent.slug,
      projects: { [syncKey]: project(DEEP) },
      threads: { main: shell("main", null) },
      botModelSync: { [syncKey]: { ...partial(DEEP, DEEP, { uncertain: false, mainAtFailure: null }), slug: noCurrent.slug } },
    }) as any);
  });
  await act(async () => root.render(h(ModelSection, { bot: noCurrent, threadId: "main" })));
  alert = host.querySelector<HTMLElement>('[role="alert"]');
  assert.ok(alert);
  assert.match(alert!.textContent ?? "", /Saved Deep for new chats, but main chat couldn't be updated\./);
  assert.equal(/still on|Not set/.test(alert!.textContent ?? ""), false, "the alert never says the main chat is still on Not set");
});

test("a side chat model picker stays enabled while the Bot's main model write is busy", async () => {
  const target = freshBot();
  useApp.setState(baseState({
    bots: { [target.slug]: target }, selected: target.slug,
    projects: { [syncKey]: project(FAST) },
    threads: { main: shell("main", FAST), side: shell("side", DEEP, { projectId: "project", lineage: { parentThreadId: "main", relationshipToParent: "fork", rootThreadId: "main", sideChat: true } }) },
    botModelSync: { [syncKey]: { botKey: syncKey, slug: target.slug, busy: true, target: "both", partial: null } },
  }) as any);
  await act(async () => root.render(h(ModelSection, { bot: target, threadId: "side" })));
  const picker = byAria(/^This side chat:/);
  assert.ok(picker);
  assert.equal(picker!.disabled, false);
  await act(async () => picker!.click());
  const fast = document.querySelector<HTMLButtonElement>('button.model-row[data-model-slug="gpt-fast"]');
  assert.ok(fast);
  await act(async () => fast!.click());
  await closePicker();
  await settle();
  assert.deepEqual(dispatchCalls().map((command) => [command.type, command.threadId]), [["thread.model-selection.set", "side"]]);
});

test("a direct main chat edit while a partial warning exists does not say Retrying", async () => {
  const target = freshBot();
  useApp.setState(baseState({
    bots: { [target.slug]: target }, selected: target.slug,
    projects: { [syncKey]: project(DEEP) },
    threads: { main: shell("main", FAST) },
    botModelSync: { [syncKey]: { botKey: syncKey, slug: target.slug, busy: true, target: "mainThread", partial: partial(DEEP).partial } },
  }) as any);
  await act(async () => root.render(h(ModelSection, { bot: target, threadId: "main" })));
  const alert = host.querySelector<HTMLElement>('[role="alert"]');
  assert.ok(alert);
  assert.ok(byText(/Retry main chat/), "the action stays labeled Retry main chat");
  assert.equal(byText(/Retrying…/) === undefined, true, "a direct main chat write does not look like a retry");
});
