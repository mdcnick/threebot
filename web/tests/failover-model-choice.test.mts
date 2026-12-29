// Failover model validation in the UI: a 409 MODEL_SELECTION_REQUIRED opens an inline picker scoped to the
// target machine, Continue stays disabled until a model is chosen, and retrying sends that modelSelection.
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk, readBundledCss } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
} as unknown as typeof MessageChannel;

const window = domWindow(new Window({ url: "http://failover-model.test/", width: 390, height: 844 }));
for (const key of [
  "window", "document", "navigator", "location", "history", "HTMLElement", "HTMLInputElement", "SVGElement",
  "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "matchMedia",
  "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver", "ResizeObserver", "MutationObserver",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key as keyof typeof window] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
window.HTMLElement.prototype.getClientRects = function (this: HTMLElement) { return (this.hidden ? [] : [{ width: 32, height: 32 }]) as unknown as DOMRectList; };
class NoSocket { readyState = 0; send() {} close() {} onopen: unknown; onmessage: unknown; onclose: unknown; }
Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: NoSocket });

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "failover-model-choice-test-entry",
    resolveId: (id) => (id.endsWith("virtual:failover-model-choice") ? "\0failover-model-choice" : undefined),
    load: (id) => id === "\0failover-model-choice" ? `
      export { createElement as h, act } from "react";
      export { createRoot } from "react-dom/client";
      export { ChatBanners } from ${JSON.stringify(`${src}components/ChatBanners.tsx`)};
      export { BotMachineSection } from ${JSON.stringify(`${src}components/details/DetailsOverviewTab.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { environmentT3 } from ${JSON.stringify(`${src}lib/t3.ts`)};
    ` : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:failover-model-choice", write: false },
});
const dir = await mkdtemp(join(tmpdir(), "failover-model-choice-"));
const entryFile = join(dir, "entry.mjs");
await writeFile(entryFile, entryChunk(bundle).code);
const { h, act, createRoot, ChatBanners, BotMachineSection, useApp, environmentT3 } = await import(pathToFileURL(entryFile).href);

const BOT = {
  slug: "ops", name: "Ops", label: "Infra", shape: "sphere", color: "teal", section: null,
  pinned: false, hidden: false, primary: false, creator: false, notifications: true,
  projectId: "proj-nas", mainThreadId: "thread-nas", createdAt: "2026-12-01T00:00:00Z",
  adopted: false, environmentId: "env-nas", activeEnvironmentId: "env-nas", homeEnvironmentId: "env-nas",
  dataDir: "/srv/ops", policy: "portable",
};
const MACHINES = [
  { environmentId: "env-nas", label: "NAS", local: false, status: "unreachable", lastSeenAt: null, t3Version: "0.2.0", threebotVersion: null, laptop: false, route: "direct", paired: true, lastError: null },
  { environmentId: "env-air", label: "Air M5", local: false, status: "online", lastSeenAt: null, t3Version: "0.2.0", threebotVersion: null, laptop: false, route: "direct", paired: true, lastError: null },
  { environmentId: "env-eu", label: "EU Box", local: false, status: "online", lastSeenAt: null, t3Version: "0.2.0", threebotVersion: null, laptop: false, route: "direct", paired: true, lastError: null },
];
const KNOWN_MODEL = { instanceId: "local-codex", model: "old-model" };
const REMOTE_PROVIDERS = [{
  instanceId: "remote-codex", driver: "codex", displayName: "Codex", enabled: true, status: "ready",
  models: [{ slug: "gpt-6.1-sol", name: "GPT-6.1 Sol", isDefault: true }],
}];
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const choiceRequired = () => json({
  error: "Choose a model available on Air M5 to continue.",
  code: "MODEL_SELECTION_REQUIRED",
  targetEnvironmentId: "env-air",
  targetLabel: "Air M5",
}, 409);
const failoverOk = () => json({
  bot: { ...BOT, activeEnvironmentId: "env-air", environmentId: "env-air" },
  threadId: "t-air", projectId: "p-air", target: { environmentId: "env-air", label: "Air M5" },
});

type FailoverRequest = { url: string; method: string; body: any };
let failoverRequests: FailoverRequest[] = [];
let failoverResponses: Array<{ status: number; body: unknown }> = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  if (url === "/api/bots/ops/failover" && method === "POST") {
    failoverRequests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : {} });
    const next = failoverResponses.shift();
    if (!next) return json({ error: "unexpected failover call" }, 500);
    return json(next.body, next.status);
  }
  if (url === "/api/bots" || url === "/api/bot-identities") return json({ bots: [] });
  if (url.startsWith("/t3/environments/")) return json({}, 404);
  return json({});
}) as typeof fetch;

const remote = environmentT3("env-air");
remote.call = (async (tag: string) => {
  if (tag === "server.getConfig") return { providers: REMOTE_PROVIDERS };
  return {};
}) as typeof remote.call;
remote.stream = (() => ({ cancel() {}, done: Promise.resolve(), live: () => true })) as typeof remote.stream;

const flush = async () => {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};
const click = async (element: Element | undefined | null) => {
  assert.ok(element, "expected an interactive element");
  await act(async () => { (element as HTMLElement).click(); await flush(); });
};
const buttonByText = (scope: ParentNode, text: string) =>
  [...scope.querySelectorAll<HTMLElement>("button")].find((button) => button.textContent?.trim() === text);
const selectDestination = async (value: string) => {
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="Destination machine"]');
  assert.ok(select, "the destination select is present");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")?.set;
    if (setter) setter.call(select, value);
    else select.value = value;
    select.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
    await flush();
  });
};
const setKnownThreadModel = () => {
  useApp.setState({
    threads: { "environment:env-nas:thread-nas": { id: "thread-nas", modelSelection: KNOWN_MODEL } },
  } as any);
};
const pickRemoteModel = async (scope: ParentNode) => {
  const trigger = scope.querySelector<HTMLElement>(".model-trigger");
  assert.ok(trigger, "the inline model picker is present");
  await click(trigger);
  const row = [...document.querySelectorAll<HTMLElement>(".model-row")].find((element) => element.textContent?.includes("GPT-6.1 Sol"));
  assert.ok(row, "the target machine's ready model is listed");
  await click(row);
  const dismiss = document.querySelector<HTMLElement>("[data-bot-modal] .bot-modal-dismiss");
  if (dismiss) await click(dismiss);
};

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  failoverRequests = [];
  failoverResponses = [];
  window.localStorage.clear();
  useApp.setState({
    machines: MACHINES,
    bots: { ops: BOT },
    tasks: [],
    threadData: {},
    threads: {},
    projects: {},
    dialog: null,
    toast: null,
    providers: [],
    allProviders: [],
    providerModelPreferences: {},
    auth: "ready",
    connection: "closed",
    offline: false,
  } as any);
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

test("ChatBanners asks for a target model after MODEL_SELECTION_REQUIRED and retries with it", async () => {
  failoverResponses = [{ status: 409, body: JSON.parse(await choiceRequired().text()) }, { status: 200, body: JSON.parse(await failoverOk().text()) }];
  await act(async () => {
    root.render(h(ChatBanners, { bot: BOT as any, threadId: null, data: { loaded: true } as any, isChild: false, offline: false }));
    await flush();
  });
  const continueOnAir = buttonByText(host, "Continue on Air M5");
  assert.ok(continueOnAir, "the offline host banner offers failover");
  await click(continueOnAir);
  assert.equal(failoverRequests.length, 1);
  assert.equal(failoverRequests[0].body.targetEnvironmentId, "env-air");
  assert.equal(failoverRequests[0].body.modelSelection, undefined);

  assert.match(host.textContent ?? "", /Choose an available model on Air M5 to continue Ops\./);
  const prompt = host.querySelector<HTMLElement>('[role="status"]');
  assert.ok(prompt, "the inline model prompt is announced as a status");
  const trigger = host.querySelector<HTMLElement>(".model-trigger");
  assert.ok(trigger, "the existing ModelPicker is shown inline");
  assert.match(trigger.className, /min-h-11/, "the picker trigger meets the touch target size");
  assert.match(trigger.className, /min-w-0/, "the trigger can shrink at 390 px");
  const continueButton = buttonByText(host, "Continue");
  const cancelButton = buttonByText(host, "Cancel");
  assert.ok(continueButton, "Continue is offered");
  assert.ok(cancelButton, "Cancel is offered");
  assert.equal((continueButton as HTMLButtonElement).disabled, true, "Continue waits for a model choice");
  assert.match(continueButton!.className, /min-h-11/, "Continue meets the touch target size");
  assert.match(cancelButton!.className, /min-h-11/, "Cancel meets the touch target size");

  await pickRemoteModel(host);
  assert.match(host.textContent ?? "", /6\.1 Sol/);
  assert.equal((buttonByText(host, "Continue") as HTMLButtonElement).disabled, false, "Continue enables after picking a model");
  await click(buttonByText(host, "Continue"));
  assert.equal(failoverRequests.length, 2);
  assert.deepEqual(failoverRequests[1].body, {
    targetEnvironmentId: "env-air",
    modelSelection: { instanceId: "remote-codex", model: "gpt-6.1-sol", options: [] },
  });
  assert.doesNotMatch(host.textContent ?? "", /Choose an available model on Air M5/);
  assert.match(host.textContent ?? "", /Offline|offline|Continue on Air M5/, "the banner remains for the offline host");
});

test("ChatBanners cancels the model prompt without retrying failover", async () => {
  failoverResponses = [{ status: 409, body: JSON.parse(await choiceRequired().text()) }];
  await act(async () => {
    root.render(h(ChatBanners, { bot: BOT as any, threadId: null, data: { loaded: true } as any, isChild: false, offline: false }));
    await flush();
  });
  await click(buttonByText(host, "Continue on Air M5"));
  assert.match(host.textContent ?? "", /Choose an available model on Air M5/);
  await click(buttonByText(host, "Cancel"));
  assert.doesNotMatch(host.textContent ?? "", /Choose an available model on Air M5/);
  assert.equal(failoverRequests.length, 1, "Cancel does not retry");
});

test("BotMachineSection offers the target machine's inline model picker and retries with modelSelection", async () => {
  failoverResponses = [{ status: 409, body: JSON.parse(await choiceRequired().text()) }, { status: 200, body: JSON.parse(await failoverOk().text()) }];
  await act(async () => {
    root.render(h(BotMachineSection, { bot: BOT as any }));
    await flush();
  });
  const continueHere = buttonByText(host, "Continue here");
  assert.ok(continueHere, "the offline machine section offers failover");
  await click(continueHere);
  assert.equal(failoverRequests.length, 1);
  assert.equal(failoverRequests[0].body.targetEnvironmentId, "env-air");
  assert.equal(failoverRequests[0].body.modelSelection, undefined);

  assert.match(host.textContent ?? "", /Choose an available model on Air M5 to continue Ops\./);
  const prompt = host.querySelector<HTMLElement>('[role="status"]');
  assert.ok(prompt, "the inline model prompt is announced as a status");
  const trigger = host.querySelector<HTMLElement>(".model-trigger");
  assert.ok(trigger, "the target-scoped ModelPicker is shown");
  assert.match(trigger.className, /min-h-11/);
  assert.match(trigger.className, /max-w-full/);
  const continueButton = buttonByText(host, "Continue");
  const cancelButton = buttonByText(host, "Cancel");
  assert.ok(continueButton);
  assert.ok(cancelButton);
  assert.equal((continueButton as HTMLButtonElement).disabled, true, "Continue waits for a model choice");
  assert.match(continueButton!.className, /min-h-11/);
  assert.match(cancelButton!.className, /min-h-11/);

  await pickRemoteModel(host);
  assert.match(host.textContent ?? "", /6\.1 Sol/);
  assert.equal((buttonByText(host, "Continue") as HTMLButtonElement).disabled, false);
  await click(buttonByText(host, "Continue"));
  assert.equal(failoverRequests.length, 2);
  assert.deepEqual(failoverRequests[1].body, {
    targetEnvironmentId: "env-air",
    modelSelection: { instanceId: "remote-codex", model: "gpt-6.1-sol", options: [] },
  });
  assert.doesNotMatch(host.textContent ?? "", /Choose an available model on Air M5/);
});

test("BotMachineSection keeps MODEL_UNAVAILABLE_ON_TARGET inline and lets the user pick another model", async () => {
  const unavailable = {
    error: "SERVER_RAW_UNAVAILABLE",
    code: "MODEL_UNAVAILABLE_ON_TARGET",
    targetEnvironmentId: "env-air",
    targetLabel: "Air M5",
    requestedModel: "claude-opus-5-5",
  };
  failoverResponses = [{ status: 409, body: unavailable }, { status: 200, body: JSON.parse(await failoverOk().text()) }];
  await act(async () => {
    root.render(h(BotMachineSection, { bot: BOT as any }));
    await flush();
  });
  await click(buttonByText(host, "Continue here"));
  assert.match(host.textContent ?? "", /Choose an available model on Air M5 to continue Ops\./);
  const errorText = host.querySelector<HTMLElement>('[role="alert"]');
  assert.ok(errorText, "the localized model error is shown inline");
  assert.match(errorText!.textContent ?? "", /claude-opus-5-5 isn't available on Air M5\. Choose an available model\./);
  assert.doesNotMatch(host.textContent ?? "", /SERVER_RAW_UNAVAILABLE/);
  await pickRemoteModel(host);
  await click(buttonByText(host, "Continue"));
  assert.equal(failoverRequests.length, 2);
  assert.deepEqual(failoverRequests[1].body.modelSelection, { instanceId: "remote-codex", model: "gpt-6.1-sol", options: [] });
  assert.doesNotMatch(host.textContent ?? "", /Choose an available model on Air M5/);
});


test("BotMachineSection resets a model prompt when the destination machine changes", async () => {
  failoverResponses = [{ status: 409, body: JSON.parse(await choiceRequired().text()) }, { status: 200, body: JSON.parse(await failoverOk().text()) }];
  await act(async () => {
    root.render(h(BotMachineSection, { bot: BOT as any }));
    await flush();
  });
  await click(buttonByText(host, "Continue here"));
  assert.equal(failoverRequests[0].body.targetEnvironmentId, "env-air");
  assert.match(host.textContent ?? "", /Choose an available model on Air M5/);
  assert.ok(host.querySelector(".model-trigger"), "the prompt for the first target is shown");
  await selectDestination("env-eu");
  assert.doesNotMatch(host.textContent ?? "", /Choose an available model/);
  assert.ok(!host.querySelector(".model-trigger"), "the stale prompt from the previous target is gone");
  await click(buttonByText(host, "Continue here"));
  assert.equal(failoverRequests.length, 2);
  assert.deepEqual(failoverRequests[1].body, { targetEnvironmentId: "env-eu" }, "the retry targets the newly selected machine");
});

test("ChatBanners sends the Bot's known in-memory model first and opens the picker if unavailable on target", async () => {
  setKnownThreadModel();
  failoverResponses = [
    { status: 409, body: { error: "SERVER_RAW_UNAVAILABLE", code: "MODEL_UNAVAILABLE_ON_TARGET", targetEnvironmentId: "env-air", targetLabel: "Air M5", requestedModel: "old-model" } },
    { status: 200, body: JSON.parse(await failoverOk().text()) },
  ];
  await act(async () => {
    root.render(h(ChatBanners, { bot: BOT as any, threadId: null, data: { loaded: true } as any, isChild: false, offline: false }));
    await flush();
  });
  await click(buttonByText(host, "Continue on Air M5"));
  assert.equal(failoverRequests.length, 1);
  assert.deepEqual(failoverRequests[0].body, { targetEnvironmentId: "env-air", modelSelection: KNOWN_MODEL });
  assert.match(host.textContent ?? "", /old-model isn't available on Air M5\. Choose an available model\./);
  assert.doesNotMatch(host.textContent ?? "", /SERVER_RAW_UNAVAILABLE/);
  assert.ok(host.querySelector(".model-trigger"), "the target picker opens instead of substituting");
  const continueButton = buttonByText(host, "Continue");
  assert.ok(continueButton);
  assert.equal((continueButton as HTMLButtonElement).disabled, true, "the unavailable model is not preselected");
  await pickRemoteModel(host);
  await click(buttonByText(host, "Continue"));
  assert.equal(failoverRequests.length, 2);
  assert.deepEqual(failoverRequests[1].body, {
    targetEnvironmentId: "env-air",
    modelSelection: { instanceId: "remote-codex", model: "gpt-6.1-sol", options: [] },
  });
});

test("BotMachineSection sends the Bot's known in-memory model first and opens the picker if unavailable on target", async () => {
  setKnownThreadModel();
  failoverResponses = [
    { status: 409, body: { error: "SERVER_RAW_UNAVAILABLE", code: "MODEL_UNAVAILABLE_ON_TARGET", targetEnvironmentId: "env-air", targetLabel: "Air M5", requestedModel: "old-model" } },
  ];
  await act(async () => {
    root.render(h(BotMachineSection, { bot: BOT as any }));
    await flush();
  });
  await click(buttonByText(host, "Continue here"));
  assert.equal(failoverRequests.length, 1);
  assert.deepEqual(failoverRequests[0].body, { targetEnvironmentId: "env-air", modelSelection: KNOWN_MODEL });
  assert.match(host.textContent ?? "", /old-model isn't available on Air M5\. Choose an available model\./);
  assert.doesNotMatch(host.textContent ?? "", /SERVER_RAW_UNAVAILABLE/);
  assert.ok(host.querySelector(".model-trigger"), "the target picker opens");
  assert.equal((buttonByText(host, "Continue") as HTMLButtonElement).disabled, true);
});

test("ChatBanners shows a localized NO_READY_MODEL_ON_TARGET message without opening an empty picker", async () => {
  failoverResponses = [{ status: 409, body: { error: "SERVER_RAW_NO_READY", code: "NO_READY_MODEL_ON_TARGET", targetEnvironmentId: "env-air", targetLabel: "Air M5" } }];
  await act(async () => {
    root.render(h(ChatBanners, { bot: BOT as any, threadId: null, data: { loaded: true } as any, isChild: false, offline: false }));
    await flush();
  });
  await click(buttonByText(host, "Continue on Air M5"));
  assert.match(host.textContent ?? "", /No ready model is available on Air M5\. Sign in to a provider there before continuing\./);
  assert.doesNotMatch(host.textContent ?? "", /SERVER_RAW_NO_READY/);
  assert.ok(!host.querySelector(".model-trigger"), "no empty model picker is opened");
  assert.ok(host.querySelector('[role="alert"]'), "the localized error is announced");
});

test("BotMachineSection shows a localized NO_READY_MODEL_ON_TARGET message without opening an empty picker", async () => {
  failoverResponses = [{ status: 409, body: { error: "SERVER_RAW_NO_READY", code: "NO_READY_MODEL_ON_TARGET", targetEnvironmentId: "env-air", targetLabel: "Air M5" } }];
  await act(async () => {
    root.render(h(BotMachineSection, { bot: BOT as any }));
    await flush();
  });
  await click(buttonByText(host, "Continue here"));
  assert.match(host.textContent ?? "", /No ready model is available on Air M5\. Sign in to a provider there before continuing\./);
  assert.doesNotMatch(host.textContent ?? "", /SERVER_RAW_NO_READY/);
  assert.ok(!host.querySelector(".model-trigger"), "no empty model picker is opened");
  assert.ok(host.querySelector('[role="alert"]'), "the localized error is announced");
});


test("ChatBanners shows a localized TARGET_READ_FAILED message without opening an empty picker", async () => {
  failoverResponses = [{ status: 502, body: { error: "SERVER_RAW_READ_FAILED", code: "TARGET_READ_FAILED", targetEnvironmentId: "env-air", targetLabel: "Air M5" } }];
  await act(async () => {
    root.render(h(ChatBanners, { bot: BOT as any, threadId: null, data: { loaded: true } as any, isChild: false, offline: false }));
    await flush();
  });
  await click(buttonByText(host, "Continue on Air M5"));
  assert.match(host.textContent ?? "", /Couldn't read models or projects from Air M5\./);
  assert.doesNotMatch(host.textContent ?? "", /SERVER_RAW_READ_FAILED/);
  assert.ok(!host.querySelector(".model-trigger"), "no empty model picker is opened");
  assert.ok(host.querySelector('[role="alert"]'), "the localized error is announced");
});

test("BotMachineSection shows a localized TARGET_READ_FAILED message without opening an empty picker", async () => {
  failoverResponses = [{ status: 502, body: { error: "SERVER_RAW_READ_FAILED", code: "TARGET_READ_FAILED", targetEnvironmentId: "env-air", targetLabel: "Air M5" } }];
  await act(async () => {
    root.render(h(BotMachineSection, { bot: BOT as any }));
    await flush();
  });
  await click(buttonByText(host, "Continue here"));
  assert.match(host.textContent ?? "", /Couldn't read models or projects from Air M5\./);
  assert.doesNotMatch(host.textContent ?? "", /SERVER_RAW_READ_FAILED/);
  assert.ok(!host.querySelector(".model-trigger"), "no empty model picker is opened");
  assert.ok(host.querySelector('[role="alert"]'), "the localized error is announced");
});


test("ChatBanners sends the known Bot model and shows NO_READY_MODEL_ON_TARGET without opening a picker", async () => {
  setKnownThreadModel();
  failoverResponses = [{ status: 409, body: { error: "SERVER_RAW_NO_READY", code: "NO_READY_MODEL_ON_TARGET", targetEnvironmentId: "env-air", targetLabel: "Air M5" } }];
  await act(async () => {
    root.render(h(ChatBanners, { bot: BOT as any, threadId: null, data: { loaded: true } as any, isChild: false, offline: false }));
    await flush();
  });
  await click(buttonByText(host, "Continue on Air M5"));
  assert.deepEqual(failoverRequests[0].body, { targetEnvironmentId: "env-air", modelSelection: KNOWN_MODEL });
  assert.match(host.textContent ?? "", /No ready model is available on Air M5\. Sign in to a provider there before continuing\./);
  assert.ok(!host.querySelector(".model-trigger"), "no empty model picker is opened");
  assert.ok(host.querySelector('[role="alert"]'));
});

test("BotMachineSection still calls failover when only linked machines are online", async () => {
  useApp.setState({
    machines: [
      MACHINES[0],
      { ...MACHINES[1], environmentId: "env-linked", label: "Linked Box", route: "linked" },
    ],
  } as any);
  failoverResponses = [{ status: 409, body: { error: "No online direct machine is available for failover." } }];
  await act(async () => {
    root.render(h(BotMachineSection, { bot: BOT as any }));
    await flush();
  });
  await click(buttonByText(host, "Continue here"));
  assert.equal(failoverRequests.length, 1, "failover is attempted so the server error can surface as a toast");
  assert.deepEqual(failoverRequests[0].body, {});
});

test("the destination picker and Move share a 44px control shape", async () => {
  useApp.setState({ machines: MACHINES.map(machine => ({ ...machine, status: "online" })) });
  await act(async () => root.render(h(BotMachineSection, { bot: BOT })));
  const picker = host.querySelector<HTMLSelectElement>('select[aria-label="Destination machine"]');
  const move = buttonByText(host, "Move");
  assert.ok(picker && move);
  const style = document.createElement("style");
  style.textContent = await readBundledCss(new URL("../src/styles/layout.css", import.meta.url));
  host.append(style);
  for (const control of [picker, move]) {
    const css = getComputedStyle(control);
    assert.equal(css.height, "44px");
    assert.equal(css.borderRadius, "12px");
    assert.equal(css.borderTopWidth, "1px");
  }
});
