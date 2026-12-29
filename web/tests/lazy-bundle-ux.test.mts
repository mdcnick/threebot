import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { retryDynamicImport } from "../plugins/retryDynamicImport.ts";
import { buildOnce, domWindow, entryChunk, isModule } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
};
const window = domWindow(new Window({ url: "https://lazy-ux.test" }));
for (const key of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "PointerEvent",
  "KeyboardEvent",
  "localStorage",
  "location",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IntersectionObserver",
  "MutationObserver",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

type Gate = { next: () => Promise<void> };
const gates: Record<string, Gate | undefined> = {};
(globalThis as any).__lazyGates = gates;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "lazy-bundle-ux-tests",
      enforce: "pre",
      resolveId: (id) => (id.endsWith("virtual:lazy-bundle-ux") ? "\0lazy-bundle-ux" : undefined),
      transform: (code, id) => {
        if (isModule(id, src + "lib/toolActivity.ts")) {
          return code
            .replace(
              'const importToolActivityChunk = () => import("../components/ToolCallGroup");',
              'const importToolActivityChunk = () => ((globalThis.__lazyGates.toolActivity ? globalThis.__lazyGates.toolActivity.next() : Promise.resolve()).then(() => import("../components/ToolCallGroup")));',
            )
            .replace(
              "export const TOOL_ACTIVITY_PAINT_WAIT_MS = 150;",
              "export const TOOL_ACTIVITY_PAINT_WAIT_MS = 150; const getWaitMs = () => globalThis.__toolActivityWaitMs ?? TOOL_ACTIVITY_PAINT_WAIT_MS; const getRetryMs = () => globalThis.__toolActivityRetryMs ?? TOOL_ACTIVITY_RETRY_BASE_MS;",
            )
            .replace(
              "}, TOOL_ACTIVITY_PAINT_WAIT_MS);",
              "}, getWaitMs());",
            )
            .replace(
              "TOOL_ACTIVITY_RETRY_BASE_MS * 2 ** Math.min(attempt, 4)",
              "getRetryMs() * 2 ** Math.min(attempt, 4)",
            ) + "\nexport function __resetToolActivity() { loaded = null; pending = null; }\n";
        }
        if (isModule(id, src + "components/SideChat.tsx")) {
          return code.replace(
            'import("./SideChatPanels")',
            '((globalThis.__lazyGates.sideChatPanels ? globalThis.__lazyGates.sideChatPanels.next() : Promise.resolve()).then(() => import("./SideChatPanels")))',
          );
        }
        if (isModule(id, src + "components/Chat.tsx")) {
          return code.replace(
            'import("./SideChatPanels")',
            '((globalThis.__lazyGates.sideChatSheet ? globalThis.__lazyGates.sideChatSheet.next() : Promise.resolve()).then(() => import("./SideChatPanels")))',
          );
        }
        if (isModule(id, src + "components/QuickstartCard.tsx")) {
          return code.replace(
            'import("./StarterRoutineDialog")',
            '((globalThis.__lazyGates.starterRoutine ? globalThis.__lazyGates.starterRoutine.next() : Promise.resolve()).then(() => import("./StarterRoutineDialog")))',
          );
        }
        if (isModule(id, src + "components/optionalView.tsx")) {
          return code.replace(
            "let current = fresh();",
            "let current = fresh(); (globalThis.__optionalViewResets ??= []).push(() => { current = fresh(); });",
          );
        }
        if (isModule(id, src + "components/ChatBanners.tsx")) {
          return code.replace(
            'import("./ModelPicker")',
            '((globalThis.__lazyGates.modelPicker ? globalThis.__lazyGates.modelPicker.next() : Promise.resolve()).then(() => import("./ModelPicker")))',
          );
        }
      },
      load: (id) =>
        id === "\0lazy-bundle-ux"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export { Chat } from ${JSON.stringify(src + "components/Chat.tsx")};
            export { ChatBanners } from ${JSON.stringify(src + "components/ChatBanners.tsx")};
            export { SideChatsButton, SideChatPill } from ${JSON.stringify(src + "components/SideChat.tsx")};
            export { QuickstartCard } from ${JSON.stringify(src + "components/QuickstartCard.tsx")};
            export { StarterRoutineDialog } from ${JSON.stringify(src + "components/StarterRoutineDialog.tsx")};
            export { ComposerActions } from ${JSON.stringify(src + "components/ComposerActions.tsx")};
            export { Modal } from ${JSON.stringify(src + "components/ui.tsx")};
            export { useToolActivity, __resetToolActivity } from ${JSON.stringify(src + "lib/toolActivity.ts")};
            export { useDoubleEsc } from ${JSON.stringify(src + "lib/doubleEsc.ts")};
            export { installChunkRetry, resetChunkRetry, retryChunkImport } from ${JSON.stringify(src + "lib/chunkRetry.ts")};
            export { I18nProvider } from ${JSON.stringify(src + "i18n/index.tsx")};
            export { api } from ${JSON.stringify(src + "lib/api.ts")};
            export { t3 } from ${JSON.stringify(src + "lib/t3.ts")};
            export { useApp, openSideChat, closeSideChat, cancelSideChatOpen, startSideChat, saveSettings, openExchange } from ${JSON.stringify(src + "store.ts")};`
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: { ssr: "virtual:lazy-bundle-ux", write: false, rollupOptions: { output: { codeSplitting: false } } },
});

const dir = await mkdtemp(join(tmpdir(), "lazy-bundle-ux-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const {
  createElement: h,
  act,
  createRoot,
  Chat,
  ChatBanners,
  SideChatsButton,
  SideChatPill,
  QuickstartCard,
  StarterRoutineDialog,
  ComposerActions,
  Modal,
  useToolActivity,
  useDoubleEsc,
  __resetToolActivity,
  installChunkRetry,
  resetChunkRetry,
  retryChunkImport,
  I18nProvider,
  api,
  t3,
  useApp,
  openSideChat,
  closeSideChat,
  cancelSideChatOpen,
  startSideChat,
  saveSettings,
  openExchange,
} = await import(pathToFileURL(file).href);

after(async () => {
  for (const c of channels) { c.port1.close(); c.port2.close(); }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

const at = "2026-12-01T10:00:00.000Z";
const later = "2026-12-01T11:00:00.000Z";
const bot = { slug: "roka", name: "Roka", projectId: "project", mainThreadId: "main", workspaceRoot: "/repo", shape: "blob", color: "blue", createdAt: new Date().toISOString() };
const shell = (id: string, extra: Record<string, unknown> = {}) => ({
  id, projectId: "project", title: id, status: "idle", activeRunId: null, latestRunId: null,
  pendingRuntimeRequest: null, archivedAt: null, lastVisitedAt: null, latestRunCompletedAt: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id }, createdAt: at, updatedAt: at, ...extra,
});
const side = (id: string, extra: Record<string, unknown> = {}) =>
  shell(id, { lineage: { parentThreadId: "main", relationshipToParent: "fork", rootThreadId: "main", sideChat: true }, ...extra });

let roots: { unmount: () => void }[] = [];
const settle = () => act(async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)); });
/** Waits for what a timer brings, however busy the machine is; the assertion after it says what was missing. */
async function until(done: () => boolean) {
  for (const end = Date.now() + 5_000; !done() && Date.now() < end;) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
}
async function render(node: unknown) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push(root);
  await act(async () => { root.render(h(I18nProvider, { initialLocale: "en", persist: false }, node)); });
  return container;
}

beforeEach(() => {
  for (const key of Object.keys(gates)) delete gates[key];
  delete (globalThis as { __toolActivityWaitMs?: number }).__toolActivityWaitMs;
  delete (globalThis as { __toolActivityRetryMs?: number }).__toolActivityRetryMs;
  for (const reset of (globalThis as { __optionalViewResets?: (() => void)[] }).__optionalViewResets ?? []) reset();
  __resetToolActivity();
  window.localStorage.clear();
  mock.method(t3, "dispatch", async () => ({ sequence: 1 }));
  mock.method(t3, "call", async () => ({}));
  mock.method(t3, "stream", () => ({ cancel: () => {}, done: new Promise(() => {}) }));
  useApp.setState({
    runtimeFeatures: { sideChats: true },
    selected: "roka",
    selectedThreadId: null,
    page: null,
    selectedRoom: null,
    exchangeBotSlug: null,
    detailsOpen: false,
    deletingSideChats: {},
    pendingSideChatForks: {},
    settings: { showToolActivity: false },
    tasks: [],
    tasksLoaded: true,
    providers: [{ instanceId: "codex", driver: "codex", displayName: "Codex", ready: true, models: [] }],
    providersLoaded: true,
    needsT3Setup: false,
    machines: [],
    projects: {},
    threads: { main: shell("main") },
    threadData: {},
    bots: { roka: bot },
    historicalBots: {},
    sideChat: null,
    sideChatReady: false,
  });
});

afterEach(async () => {
  for (const root of roots) await act(async () => { root.unmount(); });
  roots = [];
  document.body.innerHTML = "";
  mock.restoreAll();
});

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("failed side-chat sheet load preserves unread reply and pill without recording thread.visit", async () => {
  const commands: { type: string; threadId?: string }[] = [];
  mock.method(t3, "dispatch", async (command: { type: string; threadId?: string }) => {
    commands.push(command);
    return { sequence: 1 };
  });
  gates.sideChatSheet = { next: () => Promise.reject(new Error("offline chunk")) };
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-1": side("side-1", { title: "Quick check", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  const container = await render(h(Chat, { bot, threadId: "main" }));
  const pill = container.querySelector<HTMLButtonElement>(".side-chat-pill");
  assert.ok(pill, "unread side-chat reply pill is visible");

  await act(async () => { pill.click(); });
  await settle();

  assert.equal(useApp.getState().sideChat, null, "failed load clears sideChat state");
  assert.equal(commands.some((c) => c.type === "thread.visit" && c.threadId === "side-1"), false, "no thread.visit sent on failed open");
  assert.equal(commands.some((c) => c.type === "thread.delete" && c.threadId === "side-1"), false, "no cleanup delete sent on failed open");
  assert.ok(container.querySelector(".side-chat-pill"), "unread reply pill stays visible after failed load");

  // Direct unit check on cancelSideChatOpen as well.
  openSideChat("main", "side-1");
  cancelSideChatOpen("side-1");
  assert.equal(useApp.getState().sideChat, null);
  assert.equal(commands.some((c) => c.type === "thread.visit" && c.threadId === "side-1"), false);

  // Once the chunk succeeds and SideChatSheet mounts, thread.visit IS recorded.
  delete gates.sideChatSheet;
  await act(async () => { container.querySelector<HTMLButtonElement>(".side-chat-pill")!.click(); });
  await settle();
  assert.equal(commands.some((c) => c.type === "thread.visit" && c.threadId === "side-1"), true, "thread.visit is sent once SideChatSheet mounts");
});

test("side-chat popover hides aria-expanded/aria-controls while loading and cancels on Escape or outside click", async () => {
  const firstLoad = deferred();
  gates.sideChatPanels = { next: () => firstLoad.promise };
  useApp.setState({
    threads: {
      main: shell("main"),
      a: side("a", { latestRunCompletedAt: later }),
      b: side("b", { latestRunCompletedAt: later }),
    },
  });

  const container = await render(
    h("div", {},
      h(SideChatsButton, { bot, threadId: "main" }),
      h(SideChatPill, { bot, parentThreadId: "main" }),
      h("button", { id: "other", type: "button" }, "Other"),
    ),
  );
  const trigger = container.querySelector<HTMLButtonElement>(".side-chats-trigger")!;
  const pill = container.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  const other = container.querySelector<HTMLButtonElement>("#other")!;

  // Open header trigger while chunk is pending: aria-expanded must remain false and aria-controls unset.
  await act(async () => { trigger.click(); });
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(trigger.getAttribute("aria-controls"), null);
  assert.equal(trigger.getAttribute("aria-busy"), "true");

  // Dismiss via Escape while loading.
  await act(async () => {
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  assert.equal(trigger.getAttribute("aria-busy"), null);

  // Open pill popover while chunk is still pending, then click outside onto #other.
  await act(async () => { pill.click(); });
  assert.equal(pill.getAttribute("aria-expanded"), "false");
  assert.equal(pill.getAttribute("aria-controls"), null);
  other.focus();
  await act(async () => {
    other.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
  });

  // Resolve the chunk: neither cancelled popover may mount or steal focus from #other.
  firstLoad.resolve();
  await settle();
  assert.equal(document.querySelector(".side-chats-popover"), null, "cancelled popovers stay closed once chunk resolves");
  assert.equal(document.activeElement, other, "late chunk never steals focus");
});

test("QuickstartCard cancels StarterRoutineDialog while loading on Escape before modal takes focus", async () => {
  const load = deferred();
  gates.starterRoutine = { next: () => load.promise };
  const container = await render(
    h("div", {},
      h(QuickstartCard, { dismissed: false }),
      h("button", { id: "elsewhere", type: "button" }, "Elsewhere"),
    ),
  );
  const addBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Add a routine"))!;
  assert.ok(addBtn);
  const elsewhere = container.querySelector<HTMLButtonElement>("#elsewhere")!;

  await act(async () => { addBtn.click(); });
  await act(async () => {
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  elsewhere.focus();
  load.resolve();
  await settle();

  assert.equal(document.querySelector('[role="dialog"]'), null, "cancelled starter routine modal does not mount after chunk resolves");
  assert.equal(document.activeElement, elsewhere);
});

test("ChatBanners failover picker offers inline Retry that recovers without resubmitting failover", async () => {
  let failoverCalls = 0;
  mock.method(api, "failoverBot", async () => {
    failoverCalls++;
    throw Object.assign(new Error("Choose a model"), {
      code: "MODEL_SELECTION_REQUIRED",
      targetEnvironmentId: "remote-1",
      targetLabel: "Studio",
    });
  });
  let pickerLoads = 0;
  gates.modelPicker = {
    next: () => {
      pickerLoads++;
      return pickerLoads === 1 ? Promise.reject(new Error("offline chunk")) : Promise.resolve();
    },
  };
  useApp.setState({
    machines: [
      { environmentId: "local", label: "Mac", local: true, status: "offline", route: "local" },
      { environmentId: "remote-1", label: "Studio", local: false, status: "online", route: "direct" },
    ],
  });

  const container = await render(h(ChatBanners, { bot, threadId: "main", data: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} }, isChild: false, offline: false }));
  const continueBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Continue on Studio"))!;
  await act(async () => { continueBtn.click(); });
  await settle();

  assert.equal(failoverCalls, 1);
  const retryBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Retry")!;
  assert.ok(retryBtn, "inline Retry button shown on picker chunk failure");

  await act(async () => { retryBtn.click(); });
  await settle();

  assert.equal(failoverCalls, 1, "Retry remounts picker without resubmitting failover");
  assert.equal(pickerLoads, 2, "picker chunk was retried");
  assert.ok(container.querySelector(".model-trigger"), "ModelPicker rendered after inline retry");
});

test("saved tool activity falls back to messages when offline and loads tool rows on reconnect", async () => {
  const firstAttempt = deferred();
  const secondAttempt = deferred();
  let calls = 0;
  gates.toolActivity = {
    next: () => {
      calls++;
      return calls === 1 ? firstAttempt.promise : secondAttempt.promise;
    },
  };

  useApp.setState({
    settings: { showToolActivity: true },
    threadData: {
      main: {
        loaded: true,
        items: {
          "m-1": { id: "m-1", type: "assistant_message", ordinal: 1, text: "Checking file", startedAt: at, updatedAt: at, status: "completed" },
          "t-1": { id: "t-1", type: "dynamic_tool", ordinal: 2, toolName: "read_file", status: "completed", input: { path: "/repo/a.ts" }, startedAt: at, updatedAt: at },
          "m-2": { id: "m-2", type: "assistant_message", ordinal: 3, text: "All done", startedAt: at, updatedAt: at, status: "completed" },
        },
        runs: {},
        requests: {},
        subagents: {},
      },
    },
  });

  const container = await render(h(Chat, { bot, threadId: "main" }));
  assert.equal(container.querySelectorAll(".chat-entry").length, 0, "initial populated paint waits for tool activity chunk");

  // Attempt 1 rejects while offline (no online event yet): fallback paints date + 2 messages cleanly.
  firstAttempt.reject(new Error("offline"));
  await settle();
  assert.equal(container.querySelectorAll(".chat-entry").length, 3, "fallback paints date + messages when chunk fails offline");
  assert.equal(container.textContent?.includes("Read 1 file"), false, "tool rows stay absent until chunk loads");

  // Reconnect fires later: retry starts, resolves, and tool rows appear.
  await act(async () => { window.dispatchEvent(new window.Event("online")); });
  await settle();
  assert.equal(calls, 2, "online event after rejection retries tool activity chunk");
  // Notice: while retry runs, already-painted messages stay visible (not blanked out by spinner).
  assert.equal(container.querySelectorAll(".chat-entry").length, 3, "already-painted messages stay visible during retry");

  secondAttempt.resolve();
  await settle();
  assert.equal(container.querySelectorAll(".chat-entry").length, 4, "tool-call group appears once retry resolves");
  assert.ok(container.textContent?.includes("Read 1 file"));
});

test("saved tool activity holds first populated paint until chunk settles and retries when online fires mid-flight", async () => {
  // 1) online firing during an in-flight failure triggers an immediate retry and succeeds on attempt 2.
  const firstAttempt = deferred();
  const secondAttempt = deferred();
  let calls = 0;
  gates.toolActivity = {
    next: () => {
      calls++;
      return calls === 1 ? firstAttempt.promise : secondAttempt.promise;
    },
  };

  useApp.setState({
    settings: { showToolActivity: true },
    threadData: {
      main: {
        loaded: true,
        items: {
          "m-1": { id: "m-1", type: "assistant_message", ordinal: 1, text: "Checking file", startedAt: at, updatedAt: at, status: "completed" },
          "t-1": { id: "t-1", type: "dynamic_tool", ordinal: 2, toolName: "read_file", status: "completed", input: { path: "/repo/a.ts" }, startedAt: at, updatedAt: at },
          "m-2": { id: "m-2", type: "assistant_message", ordinal: 3, text: "All done", startedAt: at, updatedAt: at, status: "completed" },
        },
        runs: {},
        requests: {},
        subagents: {},
      },
    },
  });

  const container = await render(h(Chat, { bot, threadId: "main" }));

  // While toolActivity is pending on initial load, messages must NOT paint before tool groups (no flash).
  assert.equal(container.querySelectorAll(".chat-entry").length, 0, "initial populated paint waits for tool activity chunk");

  // Reconnect event fires WHILE attempt 1 is still in flight, then attempt 1 rejects!
  await act(async () => { window.dispatchEvent(new window.Event("online")); });
  firstAttempt.reject(new Error("stale offline fetch"));
  await settle();

  assert.equal(calls, 2, "reconnect during in-flight load immediately retries once attempt 1 rejects");
  assert.equal(container.querySelectorAll(".chat-entry").length, 0, "still holding first paint while immediate retry is in flight");

  // Attempt 2 resolves: messages AND tool group paint together in one shot!
  secondAttempt.resolve();
  await settle();

  const entries = container.querySelectorAll(".chat-entry");
  assert.equal(entries.length, 4, "date, messages, and tool-call group paint together with zero flash");
  assert.ok(container.textContent?.includes("Read 1 file"), "tool-call group is present on first populated paint");
  assert.ok(useToolActivity, "hook exported");
});

test("closing or switching a pending side chat before its sheet mounts never sends thread.visit", async () => {
  const commands: { type: string; threadId?: string }[] = [];
  mock.method(t3, "dispatch", async (command: { type: string; threadId?: string }) => {
    commands.push(command);
    return { sequence: 1 };
  });
  const pendingSheet = deferred();
  gates.sideChatSheet = { next: () => pendingSheet.promise };
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-1": side("side-1", { title: "Unread 1", latestRunCompletedAt: later }),
      "side-2": side("side-2", { title: "Unread 2", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  const container = await render(h(Chat, { bot, threadId: "main" }));

  // Open side-1 while SideChatSheet chunk is pending, then close via closeSideChat() (e.g. sidebar file drop).
  await act(async () => { openSideChat("main", "side-1"); });
  await act(async () => { closeSideChat(); });
  await settle();

  assert.equal(useApp.getState().sideChat, null);
  assert.equal(commands.some((c) => c.type === "thread.visit" && c.threadId === "side-1"), false, "closing pending side chat does not clear unread reply");
  assert.ok(container.querySelector(".side-chat-pill"), "unread pill remains visible");

  // Open side-1 (still pending), then switch to side-2 before the sheet ever mounted for side-1.
  await act(async () => { openSideChat("main", "side-1"); });
  await act(async () => { openSideChat("main", "side-2"); });
  assert.equal(commands.some((c) => c.type === "thread.visit" && c.threadId === "side-1"), false, "switching away from unmounted side chat does not send thread.visit");

  // Resolve the chunk: SideChatSheet mounts for side-2 and sends thread.visit for side-2 only.
  pendingSheet.resolve();
  await settle();
  assert.equal(commands.some((c) => c.type === "thread.visit" && c.threadId === "side-1"), false, "side-1 stays unread");
  assert.equal(commands.filter((c) => c.type === "thread.visit" && c.threadId === "side-2").length, 1, "side-2 acknowledged on mount");

  // Closing after mount sends the close read receipt for side-2.
  await act(async () => { closeSideChat(); });
  assert.equal(commands.filter((c) => c.type === "thread.visit" && c.threadId === "side-2").length, 2, "closing a mounted side chat sends thread.visit");
});

test("switching to a new thread within the same bot during a reconnect retry holds its first paint", async () => {
  const firstAttempt = deferred();
  const secondAttempt = deferred();
  let calls = 0;
  gates.toolActivity = {
    next: () => {
      calls++;
      return calls === 1 ? firstAttempt.promise : secondAttempt.promise;
    },
  };
  const threadWithTool = (text: string) => ({
    loaded: true,
    items: {
      "m-1": { id: "m-1", type: "assistant_message", ordinal: 1, text, startedAt: at, updatedAt: at, status: "completed" },
      "t-1": { id: "t-1", type: "dynamic_tool", ordinal: 2, toolName: "read_file", status: "completed", input: { path: "/repo/a.ts" }, startedAt: at, updatedAt: at },
      "m-2": { id: "m-2", type: "assistant_message", ordinal: 3, text: "Done", startedAt: at, updatedAt: at, status: "completed" },
    },
    runs: {},
    requests: {},
    subagents: {},
  });

  useApp.setState({
    settings: { showToolActivity: true },
    threads: { main: shell("main"), second: shell("second") },
    threadData: { main: threadWithTool("First thread"), second: threadWithTool("Second thread") },
  });

  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push(root);
  const renderThread = (threadId: string) =>
    act(async () => { root.render(h(I18nProvider, { initialLocale: "en", persist: false }, h(Chat, { bot, threadId }))); });

  await renderThread("main");
  // Attempt 1 fails offline -> main falls back to messages only (date + 2 messages).
  firstAttempt.reject(new Error("offline"));
  await settle();
  assert.equal(container.querySelectorAll(".chat-entry").length, 3);

  // Reconnect triggers attempt 2: main stays visible while retry is in flight.
  await act(async () => { window.dispatchEvent(new window.Event("online")); });
  await settle();
  assert.equal(calls, 2);
  assert.equal(container.querySelectorAll(".chat-entry").length, 3, "already-painted main thread stays visible during retry");

  // Switch to `second` within the same bot while attempt 2 is still pending: must hold first paint!
  await renderThread("second");
  assert.equal(container.querySelectorAll(".chat-entry").length, 0, "new thread waits for in-flight reconnect retry instead of flashing without tool rows");

  // Retry resolves: `second` paints once with messages and tool group together.
  secondAttempt.resolve();
  await settle();
  assert.equal(container.querySelectorAll(".chat-entry").length, 4, "new thread paints messages and tool group together");
  assert.ok(container.textContent?.includes("Second thread"));
  assert.ok(container.textContent?.includes("Read 1 file"));
});

test("running commands and non-grouped tool items never block saved transcript paint", async () => {
  const load = deferred();
  gates.toolActivity = { next: () => load.promise };
  useApp.setState({
    settings: { showToolActivity: true },
    threadData: {
      main: {
        loaded: true,
        items: {
          "m-1": { id: "m-1", type: "assistant_message", ordinal: 1, text: "Working on it", startedAt: at, updatedAt: at, status: "completed" },
          "cmd-1": { id: "cmd-1", type: "command_execution", ordinal: 2, command: "npm test", status: "running", startedAt: at, updatedAt: at },
          "mem-1": { id: "mem-1", type: "file_change", ordinal: 3, fileName: "/repo/memory/notes.md", status: "completed", startedAt: at, updatedAt: at },
        },
        runs: {},
        requests: {},
        subagents: {},
      },
    },
  });

  const container = await render(h(Chat, { bot, threadId: "main" }));
  // Saved message + memory event + date separator must paint immediately while toolActivity is pending.
  assert.equal(container.querySelectorAll(".chat-entry").length, 3, "running command and memory update do not block initial transcript paint");
  assert.ok(container.textContent?.includes("Working on it"));

  // Resolving the optional chunk adds zero tool groups.
  load.resolve();
  await settle();
  assert.equal(container.querySelectorAll(".chat-entry").length, 3, "resolving chunk adds zero grouped rows");
  assert.equal(container.querySelectorAll(".tool-call-group").length, 0);
});

test("emitted dynamic chunk retries with a fresh ?retry=N URL to recover from a cached module failure", async () => {
  resetChunkRetry();
  const outDir = await mkdtemp(join(tmpdir(), "emitted-chunk-retry-"));
  const previousHandler = (globalThis as { __threebotRetryImport?: unknown }).__threebotRetryImport;
  try {
    // Emit a real multi-chunk Vite bundle where Entry dynamically imports LazyPanel,
    // and LazyPanel has a real static sibling dependency chunk (SharedDep).
    const emitted = await buildOnce({
      configFile: false,
      logLevel: "silent",
      plugins: [
        {
          name: "emitted-chunk-retry-fixture",
          resolveId: (id) => (id.startsWith("virtual:retry-") ? "\0" + id : undefined),
          load: (id) => {
            if (id === "\0virtual:retry-entry") {
              return `export const loadPanel = () => import("virtual:retry-panel");`;
            }
            if (id === "\0virtual:retry-panel") {
              return `import { token } from "virtual:retry-dep"; export const panelValue = "panel:" + token;`;
            }
            if (id === "\0virtual:retry-dep") {
              return `export const token = "recovered-ok";`;
            }
          },
        },
        retryDynamicImport(),
      ],
      build: {
        write: false,
        modulePreload: false,
        rollupOptions: {
          preserveEntrySignatures: "exports-only",
          input: "virtual:retry-entry",
          output: {
            manualChunks: (id) => (id === "\0virtual:retry-dep" ? "shared-dep" : undefined),
          },
        },
      },
    });

    const outputs = (Array.isArray(emitted) ? emitted : [emitted]).flatMap((item) => ("output" in item ? item.output : []));
    const chunks = outputs.filter((item) => item.type === "chunk");
    const entry = chunks.find((chunk) => chunk.isEntry)!;
    const panel = chunks.find((chunk) => chunk.fileName.includes("retry-panel"))!;
    const dep = chunks.find((chunk) => chunk.fileName.includes("shared-dep"))!;
    assert.ok(entry && panel && dep, "emitted entry, lazy panel, and static dependency chunks");
    assert.match(entry.code, /globalThis\.__threebotRetryImport/, "emitted entry wraps dynamic import with retry helper");
    assert.ok(panel.imports.includes(dep.fileName), "emitted lazy panel statically imports the sibling dependency chunk");

    for (const chunk of chunks) {
      const target = join(outDir, chunk.fileName);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, chunk.code);
    }

    // Simulate WebKit bug 327747: once the canonical URL fails because a static dependency is
    // unavailable, subsequent calls to the canonical loader keep rejecting permanently, while a
    // fresh ?retry=N specifier imports the real emitted chunk from disk.
    const poisonedCanonical = new Set<string>();
    const retriedUrls: string[] = [];
    (globalThis as { __threebotRetryImport?: unknown }).__threebotRetryImport = <T,>(
      specifier: string,
      baseUrl: string,
      load: () => Promise<T>,
    ) => {
      const key = new URL(specifier, baseUrl).href;
      const guardedLoad = () => {
        if (poisonedCanonical.has(key)) {
          return Promise.reject(new TypeError("Cached WebKit module failure for " + key));
        }
        return load().catch((error: unknown) => {
          poisonedCanonical.add(key);
          throw error;
        });
      };
      return retryChunkImport(specifier, baseUrl, guardedLoad, (url) => {
        retriedUrls.push(url);
        return import(url);
      });
    };

    const entryMod = await import(pathToFileURL(join(outDir, entry.fileName)).href);

    // Hide the real static dependency chunk on disk so attempt 1 fails with a real missing static dep.
    const depPath = join(outDir, dep.fileName);
    const hiddenPath = depPath + ".offline";
    await rename(depPath, hiddenPath);

    await assert.rejects(() => entryMod.loadPanel(), /Cannot find module|ERR_MODULE_NOT_FOUND/);
    assert.equal(poisonedCanonical.size, 1, "canonical URL is now poisoned after static dependency failure");

    // Restore the static dependency chunk on disk and retry through the emitted entry chunk.
    await rename(hiddenPath, depPath);
    const recovered = await entryMod.loadPanel();
    assert.equal(recovered.panelValue, "panel:recovered-ok", "retry recovered the real emitted chunk with its static dependency");
    assert.equal(retriedUrls.length, 1);
    assert.match(retriedUrls[0]!, /\?retry=1$/, "retry used a fresh ?retry=1 module specifier");

    // Subsequent calls return the recovered module without touching the poisoned canonical URL.
    const cached = await entryMod.loadPanel();
    assert.equal(cached, recovered);
    assert.equal(retriedUrls.length, 1);
  } finally {
    if (previousHandler === undefined) delete (globalThis as { __threebotRetryImport?: unknown }).__threebotRetryImport;
    else (globalThis as { __threebotRetryImport?: unknown }).__threebotRetryImport = previousHandler;
    installChunkRetry();
    resetChunkRetry();
    await rm(outDir, { recursive: true, force: true });
  }
});

test("slow or stalled tool-activity download shows messages promptly with in-place tool-group slots that hydrate without inserting rows", async () => {
  const stalled = deferred();
  gates.toolActivity = { next: () => stalled.promise };
  (globalThis as { __toolActivityWaitMs?: number }).__toolActivityWaitMs = 600; // Longer than a busy machine takes to render, so the check before it is safe.
  useApp.setState({
    settings: { showToolActivity: true },
    threadData: {
      main: {
        loaded: true,
        items: {
          "m-1": { id: "m-1", type: "assistant_message", ordinal: 1, text: "Local history", startedAt: at, updatedAt: at, status: "completed" },
          "t-1": { id: "t-1", type: "dynamic_tool", ordinal: 2, toolName: "read_file", status: "completed", input: { path: "/repo/a.ts" }, startedAt: at, updatedAt: at },
          "m-2": { id: "m-2", type: "assistant_message", ordinal: 3, text: "Still readable", startedAt: at, updatedAt: at, status: "completed" },
        },
        runs: {},
        requests: {},
        subagents: {},
      },
    },
  });

  const container = await render(h(Chat, { bot, threadId: "main" }));
  assert.equal(container.querySelectorAll(".chat-entry").length, 0, "initially waits within the brief paint window");

  // Once the brief wait expires, messages paint with an in-place tool-group slot so no rows are inserted later.
  await until(() => container.querySelectorAll(".chat-entry").length > 0);
  await settle();
  const pendingIds = Array.from(container.querySelectorAll<HTMLElement>(".chat-entry")).map((el) => el.dataset.chatEntry);
  assert.equal(pendingIds.length, 4, "renders date, messages, and reserved tool-group slot");
  assert.ok(container.querySelector('[data-tool-group-pending="true"]'), "reserved tool-group slot is rendered in place");
  assert.ok(container.textContent?.includes("Local history"));
  assert.ok(container.textContent?.includes("1 tool call"));

  // When the slow chunk resolves, the slot hydrates in place with the exact same entry IDs and order.
  stalled.resolve();
  await settle();
  const hydratedIds = Array.from(container.querySelectorAll<HTMLElement>(".chat-entry")).map((el) => el.dataset.chatEntry);
  assert.deepEqual(hydratedIds, pendingIds, "hydrating tool rows preserves exact entry count, IDs, and order without inserting rows");
  assert.equal(container.querySelector('[data-tool-group-pending="true"]'), null);
  assert.ok(container.textContent?.includes("Read 1 file"));
});

test("slow tool-activity hydration still surfaces all-failed and mixed error details automatically while omitting fade-up", async () => {
  const stalled = deferred();
  gates.toolActivity = { next: () => stalled.promise };
  (globalThis as { __toolActivityWaitMs?: number }).__toolActivityWaitMs = 30;
  useApp.setState({
    settings: { showToolActivity: true },
    threadData: {
      main: {
        loaded: true,
        items: {
          "m-1": { id: "m-1", type: "assistant_message", ordinal: 1, text: "Running check", startedAt: at, updatedAt: at, status: "completed" },
          "f-1": { id: "f-1", type: "command_execution", ordinal: 2, command: "npm test", status: "failed", exitCode: 1, stderr: "boom", startedAt: at, updatedAt: at },
          "m-2": { id: "m-2", type: "assistant_message", ordinal: 3, text: "Retrying", startedAt: at, updatedAt: at, status: "completed" },
          "f-2": { id: "f-2", type: "command_execution", ordinal: 4, command: "npm run lint", status: "failed", exitCode: 1, stderr: "lint err", startedAt: at, updatedAt: at },
          "ok-1": { id: "ok-1", type: "dynamic_tool", ordinal: 5, toolName: "read_file", status: "completed", input: { path: "/repo/a.ts" }, startedAt: at, updatedAt: at },
          "m-3": { id: "m-3", type: "assistant_message", ordinal: 6, text: "Done", startedAt: at, updatedAt: at, status: "completed" },
        },
        runs: {},
        requests: {},
        subagents: {},
      },
    },
  });

  const container = await render(h(Chat, { bot, threadId: "main" }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  await settle();
  const pendingIds = Array.from(container.querySelectorAll<HTMLElement>(".chat-entry")).map((el) => el.dataset.chatEntry);
  assert.equal(container.querySelectorAll('[data-tool-group-pending="true"]').length, 2);

  stalled.resolve();
  await settle();
  const hydratedIds = Array.from(container.querySelectorAll<HTMLElement>(".chat-entry")).map((el) => el.dataset.chatEntry);
  assert.deepEqual(hydratedIds, pendingIds);
  // All-failed group expands automatically and mixed group surfaces its error surface immediately
  // (matching origin/main UX), while placeholder-hydrated groups omit the opacity-0 fade-up class.
  const groups = Array.from(container.querySelectorAll<HTMLElement>(".tool-call-group"));
  assert.equal(groups.length, 2);
  assert.ok(groups.every((el) => !el.classList.contains("fade-up")), "hydrated groups omit fade-up");
  const triggers = Array.from(container.querySelectorAll<HTMLButtonElement>(".tool-group-trigger"));
  assert.equal(triggers[0]!.getAttribute("aria-expanded"), "true", "all-failed group opens automatically after slow load");
  assert.equal(triggers[1]!.getAttribute("aria-expanded"), "false", "mixed group keeps completed calls collapsed");
  assert.ok(container.querySelector(".tool-error-surface"), "mixed group surfaces failed call automatically after slow load");
  assert.ok(container.querySelector(".tool-group-list"), "all-failed group shows its failed call details immediately");
  assert.equal(container.querySelectorAll('[data-error-count="1"]').length, 2, "red failure badges remain visible on both triggers");

  // Clicking the mixed group's trigger expands its completed call cleanly alongside the surfaced error.
  await act(async () => { triggers[1]!.click(); });
  assert.equal(triggers[1]!.getAttribute("aria-expanded"), "true");
});

test("placeholder-hydrated groups still surface later live failures, localize placeholders, and don't suppress hidden earlier groups", async () => {
  const stalled = deferred();
  gates.toolActivity = { next: () => stalled.promise };
  (globalThis as { __toolActivityWaitMs?: number }).__toolActivityWaitMs = 30;
  // Build enough messages so an older failed tool group starts hidden behind "Load earlier"
  // while the visible latest tool group paints as a localized placeholder.
  const items: Record<string, any> = {
    "old-fail": { id: "old-fail", type: "command_execution", ordinal: 1, runId: "r-old", command: "npm run lint", status: "failed", exitCode: 1, stderr: "old boom", startedAt: at, updatedAt: at },
  };
  for (let i = 0; i < 24; i++) {
    items[`msg-${i}`] = { id: `msg-${i}`, type: "assistant_message", ordinal: i + 2, text: `Mensaje ${i}`, startedAt: at, updatedAt: at, status: "completed" };
  }
  items["ok-1"] = { id: "ok-1", type: "dynamic_tool", ordinal: 30, runId: "r-live", toolName: "read_file", status: "completed", input: { path: "/repo/a.ts" }, startedAt: at, updatedAt: at };
  useApp.setState({
    settings: { showToolActivity: true },
    threadData: {
      main: {
        loaded: true,
        items,
        runs: {},
        requests: {},
        subagents: {},
      },
    },
  });

  // Render in Spanish so the slow-load placeholder must use `chat.tools.count` localization.
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(h(I18nProvider, { initialLocale: "es", persist: false }, h(Chat, { bot, threadId: "main" })));
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  await settle();
  const placeholder = container.querySelector('[data-tool-group-pending="true"]');
  assert.ok(placeholder, "localized placeholder rendered");
  assert.ok(placeholder.textContent?.includes("1 llamada a herramienta"), `expected Spanish tool count, got: ${placeholder.textContent}`);

  // Hydrate the visible OK group in place.
  stalled.resolve();
  await settle();
  assert.equal(container.querySelector(".tool-error-surface"), null);

  // Now a new live failure arrives in the hydrated group: it MUST surface immediately, not stay suppressed.
  await act(async () => {
    useApp.setState((s: { threadData: Record<string, any> }) => ({
      threadData: {
        ...s.threadData,
        main: {
          ...s.threadData.main,
          items: {
            ...s.threadData.main.items,
            "f-live": { id: "f-live", type: "command_execution", ordinal: 31, runId: "r-live", command: "npm test", status: "failed", exitCode: 1, stderr: "boom", startedAt: at, updatedAt: at },
          },
        },
      },
    }));
  });
  await settle();
  assert.ok(container.querySelector(".tool-error-surface"), "live failure arriving after placeholder hydration surfaces immediately");

  // Reveal older messages hidden behind "Load earlier": the older failed group never painted as
  // a placeholder, so it MUST open expanded immediately rather than staying collapsed.
  const loadEarlierBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Cargar") || b.textContent?.includes("earlier"));
  assert.ok(loadEarlierBtn, "load earlier button is present");
  await act(async () => { loadEarlierBtn.click(); });
  await settle();
  const olderGroupTrigger = container.querySelector<HTMLButtonElement>('[data-tool-group-status="error"] .tool-group-trigger');
  assert.ok(olderGroupTrigger, "older failed tool group rendered");
  assert.equal(olderGroupTrigger.getAttribute("aria-expanded"), "true", "older failed group that never painted as a placeholder opens normally");
});

test("pending and late-mounting lazy views (popover, sheet, starter routine) yield focus and Escape to an active Modal", async () => {
  const pendingSheet = deferred();
  const pendingPopover = deferred();
  const pendingStarter = deferred();
  gates.sideChatSheet = { next: () => pendingSheet.promise };
  gates.sideChatPanels = { next: () => pendingPopover.promise };
  gates.starterRoutine = { next: () => pendingStarter.promise };
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-1": side("side-1", { title: "Unread 1", latestRunCompletedAt: later }),
      "side-2": side("side-2", { title: "Unread 2", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  let modalClosed = 0;
  function Harness({ showModal }: { showModal: boolean }) {
    return h("div", {},
      h(Chat, { bot, threadId: "main" }),
      h(SideChatsButton, { bot, threadId: "main" }),
      h(QuickstartCard, { dismissed: false }),
      showModal ? h(Modal, { title: "Search", onClose: () => { modalClosed++; } }, h("input", { id: "search-input", type: "text" })) : null,
    );
  }

  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push(root);
  const draw = (showModal: boolean) =>
    act(async () => { root.render(h(I18nProvider, { initialLocale: "en", persist: false }, h(Harness, { showModal }))); });

  await draw(false);
  // Start pending side-chat sheet, side-chat popover, AND starter routine dialog.
  await act(async () => { openSideChat("main", "side-1"); });
  const trigger = container.querySelector<HTMLButtonElement>(".side-chats-trigger")!;
  await act(async () => { trigger.click(); });
  const addRoutineBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Add a routine"))!;
  assert.ok(addRoutineBtn);
  await act(async () => { addRoutineBtn.click(); });
  assert.equal(useApp.getState().sideChat?.threadId, "side-1");
  assert.equal(trigger.getAttribute("aria-busy"), "true");

  // Open an active Modal on top (e.g. Ctrl/Cmd+K Search) and focus its input.
  await draw(true);
  const searchInput = document.querySelector<HTMLInputElement>("#search-input")!;
  searchInput.focus();
  assert.equal(document.activeElement, searchInput);

  // Resolve BOTH the popover chunk AND the starter routine dialog chunk WHILE Search Modal is open.
  pendingPopover.resolve();
  pendingStarter.resolve();
  await settle();
  assert.equal(document.activeElement, searchInput, "late-mounting popover and starter routine dialog never steal focus from active Modal");
  assert.equal(document.querySelector(".side-chats-popover"), null, "late-mounting popover dismisses itself under active Modal");
  assert.equal(document.querySelectorAll("[data-bot-modal]").length, 1, "late-mounting StarterRoutineDialog does not stack a second Modal above Search");

  // Dispatch Escape on the focused input inside Modal (exercising document capture AND window bubble).
  await act(async () => {
    searchInput.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  assert.equal(modalClosed, 1, "active Modal receives Escape and closes");
  assert.equal(useApp.getState().sideChat?.threadId, "side-1", "pending side chat did not swallow Escape from Modal");

  // Once the Modal is gone, Escape cancels the pending side chat cleanly.
  await draw(false);
  await act(async () => {
    document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  assert.equal(useApp.getState().sideChat, null, "with no Modal open, Escape cancels the pending side chat");
});

test("cancelling a pending empty /side fork with Escape cleans up the unused fork without leaving it listed", async () => {
  const commands: { type: string; threadId?: string; targetThreadId?: string; onlyIfUnused?: boolean }[] = [];
  mock.method(t3, "dispatch", async (command: { type: string; threadId?: string; targetThreadId?: string; onlyIfUnused?: boolean }) => {
    commands.push(command);
    if (command.type === "thread.fork" && command.targetThreadId) {
      const id = command.targetThreadId;
      useApp.setState((s: { threads: Record<string, unknown> }) => ({
        threads: { ...s.threads, [id]: side(id, { title: "Side chat" }) },
      }));
    }
    return { sequence: 1 };
  });
  const pendingSheet = deferred();
  gates.sideChatSheet = { next: () => pendingSheet.promise };
  useApp.setState({
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  await render(h(Chat, { bot, threadId: "main" }));

  // Start an empty `/side` fork (no prompt): sheet chunk is still pending.
  await act(async () => {
    const started = await startSideChat(bot, "main", "");
    assert.equal(started, true);
  });
  const emptyForkId = useApp.getState().sideChat?.threadId;
  assert.ok(emptyForkId, "empty fork is pending open");

  // Press Escape while SideChatSheet chunk is loading -> PendingCancel cancels open AND cleans up empty fork.
  await act(async () => {
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();

  assert.equal(useApp.getState().sideChat, null);
  assert.equal(
    commands.some((c) => c.type === "thread.delete" && c.threadId === emptyForkId && c.onlyIfUnused === true),
    true,
    "cancelling a pending empty /side fork deletes the unused fork",
  );
  assert.equal(
    commands.some((c) => c.type === "thread.visit" && c.threadId === emptyForkId),
    false,
    "cancelling before sheet mounts never sends thread.visit",
  );

  // Starting `/side` WITH a prompt and pressing Escape while loading must NOT delete the prompted fork.
  await act(async () => {
    const started = await startSideChat(bot, "main", "why clamp?");
    assert.equal(started, true);
  });
  const promptedForkId = useApp.getState().sideChat?.threadId;
  assert.ok(promptedForkId);
  await act(async () => {
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  assert.equal(
    commands.some((c) => c.type === "thread.delete" && c.threadId === promptedForkId),
    false,
    "cancelling a pending prompted /side fork never deletes the active fork",
  );

  // Start an empty `/side`, then open an existing unread side chat on the same parent while
  // the fork RPC is still in flight; pressing Escape while pending must clean up the empty fork
  // without deleting or acknowledging the existing unread side chat.
  let finishFork!: () => void;
  let delayedForkId = "";
  mock.restoreAll();
  const delayedCommands: { type: string; threadId?: string; targetThreadId?: string; onlyIfUnused?: boolean }[] = [];
  mock.method(t3, "dispatch", async (command: { type: string; threadId?: string; targetThreadId?: string; onlyIfUnused?: boolean }) => {
    delayedCommands.push(command);
    if (command.type === "thread.fork" && command.targetThreadId) {
      delayedForkId = command.targetThreadId;
      await new Promise<void>((resolve) => { finishFork = resolve; });
      useApp.setState((s: { threads: Record<string, unknown> }) => ({
        threads: { ...s.threads, [delayedForkId]: side(delayedForkId, { title: "Side chat" }) },
      }));
    }
    return { sequence: 1 };
  });
  useApp.setState((s: { threads: Record<string, unknown> }) => ({
    threads: { ...s.threads, existing: side("existing", { title: "Unread", latestRunCompletedAt: later }) },
  }));
  const pendingStart = startSideChat(bot, "main", "");
  await settle();
  await act(async () => { openSideChat("main", "existing"); });
  finishFork();
  await act(async () => { await pendingStart; });
  await act(async () => {
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  assert.equal(useApp.getState().sideChat, null);
  assert.equal(
    delayedCommands.some((c) => c.type === "thread.delete" && c.threadId === delayedForkId && c.onlyIfUnused === true),
    true,
    "changed-context empty fork retained in sheetSideChats is cleaned up on pending cancel",
  );
  assert.equal(
    delayedCommands.some((c) => c.type === "thread.delete" && c.threadId === "existing"),
    false,
    "existing unread side chat is not deleted on pending cancel",
  );
  assert.equal(
    delayedCommands.some((c) => c.type === "thread.visit" && c.threadId === "existing"),
    false,
    "existing unread side chat stays unread on pending cancel",
  );
});

test("retryDynamicImport alters chunk filename hashes when toggled or updated so immutable assets stay consistent", async () => {
  const buildWith = async (plugins: unknown[]) => {
    const out = await buildOnce({
      configFile: false,
      logLevel: "silent",
      plugins: [
        {
          name: "hash-fixture",
          resolveId: (id) => (id === "virtual:h-entry" || id === "virtual:h-lazy" ? "\0" + id : undefined),
          load: (id) =>
            id === "\0virtual:h-entry"
              ? 'export const go = () => import("virtual:h-lazy");'
              : id === "\0virtual:h-lazy"
                ? 'export const ok = 1;'
                : undefined,
        },
        ...(plugins as []),
      ],
      build: {
        write: false,
        modulePreload: false,
        rollupOptions: { preserveEntrySignatures: "exports-only", input: "virtual:h-entry" },
      },
    });
    const chunks = (Array.isArray(out) ? out : [out]).flatMap((item) => ("output" in item ? item.output : [])).filter((item) => item.type === "chunk");
    return {
      entry: chunks.find((chunk) => chunk.isEntry)!.fileName,
      lazy: chunks.find((chunk) => !chunk.isEntry)!.fileName,
    };
  };

  const withoutPlugin = await buildWith([]);
  const withPlugin = await buildWith([retryDynamicImport()]);
  const withUpdatedSeed = await buildWith([retryDynamicImport({ hashSeed: "v2" })]);

  assert.notEqual(withPlugin.entry, withoutPlugin.entry, "enabling retryDynamicImport changes the rewritten chunk's immutable filename hash");
  assert.notEqual(withUpdatedSeed.entry, withPlugin.entry, "updating retryDynamicImport changes the rewritten chunk's immutable filename hash");
  assert.equal(withPlugin.lazy, withoutPlugin.lazy, "chunks without dynamic imports keep their hash unchanged");
});

test("Escape while a lazy side-chat sheet is loading cancels the sheet and disarms an armed parent double-Escape stop", async () => {
  const pendingSheet = deferred();
  gates.sideChatSheet = { next: () => pendingSheet.promise };
  useApp.setState({
    threads: {
      main: shell("main", { status: "running", activeRunId: "run-1" }),
      "side-1": side("side-1", { title: "Unread side chat", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  let stopCount = 0;
  let lastArmed = false;
  function Harness() {
    lastArmed = useDoubleEsc({ threadId: "main", running: true, onStop: () => { stopCount++; } });
    return h("div", {},
      h(Chat, { bot, threadId: "main" }),
      h(SideChatPill, { bot, threadId: "main" }),
    );
  }

  const container = await render(h(Harness));
  const pill = container.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  assert.ok(pill, "unread side-chat pill rendered");
  pill.focus();

  // 1) First Escape arms the parent run's double-Escape Stop.
  await act(async () => {
    pill.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  assert.equal(lastArmed, true, "first Escape armed double-Escape stop");
  assert.equal(stopCount, 0);

  // 2) Open the unread side chat while the sheet chunk stays pending.
  await act(async () => { pill.click(); });
  await settle();
  assert.equal(useApp.getState().sideChat?.threadId, "side-1");

  // 3) Press Escape within the 1s double-Escape window while SideChatPanels is still loading:
  // must cancel the pending sheet and disarm double-Escape without stopping the parent run.
  const escapeTarget = () => (pill.isConnected ? pill : document.body);
  await act(async () => {
    escapeTarget().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  assert.equal(stopCount, 0, "Escape cancelled the pending sheet instead of stopping the parent run");
  assert.equal(useApp.getState().sideChat, null, "pending side-chat sheet was cancelled");
  assert.equal(lastArmed, false, "armed double-Escape stop was disarmed when pending sheet consumed Escape");

  // 4) A follow-up Escape inside the original 1s window starts fresh (arms instead of stopping).
  await act(async () => {
    escapeTarget().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  assert.equal(stopCount, 0, "follow-up Escape after pending cancel arms fresh rather than stopping");
  assert.equal(lastArmed, true);

  pendingSheet.resolve();
  await settle();
});

test("slow tool-activity failure after placeholders paint keeps slots in place and hydrates cleanly on reconnect", async () => {
  const firstAttempt = deferred();
  const secondAttempt = deferred();
  let calls = 0;
  gates.toolActivity = {
    next: () => (++calls === 1 ? firstAttempt.promise : secondAttempt.promise),
  };
  (globalThis as { __toolActivityWaitMs?: number }).__toolActivityWaitMs = 30;
  useApp.setState({
    settings: { showToolActivity: true },
    threadData: {
      main: {
        loaded: true,
        items: {
          "m-1": { id: "m-1", type: "assistant_message", ordinal: 1, text: "Before tool", startedAt: at, updatedAt: at, status: "completed" },
          "c-1": { id: "c-1", type: "command_execution", ordinal: 2, runId: "r-1", command: "ls -la", status: "completed", exitCode: 0, stdout: "ok", startedAt: at, updatedAt: at },
          "m-2": { id: "m-2", type: "assistant_message", ordinal: 3, text: "After tool", startedAt: at, updatedAt: at, status: "completed" },
        },
        runs: {},
        requests: {},
        subagents: {},
      },
    },
  });

  const container = await render(h(Chat, { bot, threadId: "main" }));
  // Wait past the 30ms paint hold so the placeholder paints between the two messages.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  await settle();

  const orderOf = () =>
    Array.from(container.querySelectorAll<HTMLElement>("[data-chat-entry]")).map((el) => el.getAttribute("data-chat-entry"));
  const initialOrder = orderOf();
  assert.ok(container.querySelector('[data-tool-group-pending="true"]'), "loading placeholder painted between messages");
  assert.equal(initialOrder.filter((id) => id === "m-1" || id === "m-2" || id === "tool-group-c-1").length, 3);

  // Now fail the slow chunk request: the already-painted slot MUST stay in place (no shift up)
  // while stopping its spinner (offline state).
  firstAttempt.reject(new Error("network drop"));
  await settle();
  const offlineSlot = container.querySelector('[data-tool-group-pending="offline"]');
  assert.ok(offlineSlot, "already-painted placeholder stays in place in offline state after slow failure");
  assert.equal(offlineSlot.getAttribute("aria-busy"), null, "offline placeholder stops announcing busy");
  assert.deepEqual(orderOf(), initialOrder, "message order and slot count stay identical on slow failure");

  // Reconnect: retry resumes in the exact same slot and hydrates into the real tool group without shifting.
  await act(async () => { window.dispatchEvent(new window.Event("online")); });
  await settle();
  assert.ok(container.querySelector('[data-tool-group-pending="true"]'), "reconnect resumes loading spinner in the same slot");
  assert.deepEqual(orderOf(), initialOrder);

  secondAttempt.resolve();
  await settle();
  assert.equal(container.querySelector("[data-tool-group-pending]"), null);
  assert.ok(container.querySelector('[data-tool-group="tool-group-c-1"]'), "hydrated real tool group in the exact same slot");
  assert.deepEqual(orderOf(), initialOrder, "entry order remains unchanged across slow -> fail -> reconnect -> hydrate");
});

test("Escape on a focused composer + menu closes the menu instead of cancelling a pending side-chat sheet", async () => {
  const pendingSheet = deferred();
  gates.sideChatSheet = { next: () => pendingSheet.promise };
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-1": side("side-1", { title: "Unread side chat", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  const container = await render(
    h("div", {},
      h(Chat, { bot, threadId: "main" }),
      h(ComposerActions, {
        mobile: false,
        onFiles: () => {},
        actions: [{ label: "Start side chat", icon: () => null, onSelect: () => {} }],
      }),
    ),
  );

  // Open the unread side chat while SideChatPanels is pending.
  await act(async () => { openSideChat("main", "side-1"); });
  await settle();
  assert.equal(useApp.getState().sideChat?.threadId, "side-1");

  // Open the composer's + menu and verify a menu item has focus.
  const plusBtn = container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
  assert.ok(plusBtn, "composer + button rendered");
  await act(async () => { plusBtn.click(); });
  const menu = container.querySelector<HTMLElement>('[role="menu"]');
  assert.ok(menu, "composer + menu opened");
  const menuItem = menu.querySelector<HTMLElement>('[role="menuitem"]')!;
  assert.ok(menuItem, "composer menu item rendered");
  menuItem.focus();

  // First Escape closes the focused menu while leaving the pending side chat open.
  await act(async () => {
    menuItem.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  assert.equal(container.querySelector('[role="menu"]'), null, "Escape closed the composer + menu");
  assert.equal(useApp.getState().sideChat?.threadId, "side-1", "pending side chat stays open when Escape closes the menu");

  // Second Escape (now with no menu open) cancels the pending side chat.
  await act(async () => {
    plusBtn.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  assert.equal(useApp.getState().sideChat, null, "subsequent Escape cancels the pending side chat");

  pendingSheet.resolve();
  await settle();
});

test("transient tool-activity asset failure while browser stays online retries on focus and bounded backoff", async () => {
  // 1) Window focus retries immediately after a transient 503 without needing an online event.
  let calls = 0;
  gates.toolActivity = {
    next: () => (++calls === 1 ? Promise.reject(new Error("503 Service Unavailable")) : Promise.resolve()),
  };
  useApp.setState({
    settings: { showToolActivity: true },
    threadData: {
      main: {
        loaded: true,
        items: {
          "m-1": { id: "m-1", type: "assistant_message", ordinal: 1, text: "Checked repo", startedAt: at, updatedAt: at, status: "completed" },
          "c-1": { id: "c-1", type: "command_execution", ordinal: 2, runId: "r-1", command: "git status", status: "completed", exitCode: 0, stdout: "clean", startedAt: at, updatedAt: at },
        },
        runs: {},
        requests: {},
        subagents: {},
      },
    },
  });

  const container = await render(h(Chat, { bot, threadId: "main" }));
  await settle();
  assert.equal(calls, 1);
  assert.equal(container.querySelector('[data-tool-group="tool-group-c-1"]'), null, "initial 503 leaves tool group absent");

  // Browser never went offline; window regains focus after asset recovers.
  await act(async () => { window.dispatchEvent(new window.Event("focus")); });
  await settle();
  assert.equal(calls, 2, "window focus retried transient asset failure while online");
  assert.ok(container.querySelector('[data-tool-group="tool-group-c-1"]'), "tool group rendered after focus retry");

  // 2) Bounded automatic backoff also recovers without any focus or online event.
  for (const root of roots) await act(async () => { root.unmount(); });
  roots = [];
  document.body.innerHTML = "";
  __resetToolActivity();
  calls = 0;
  (globalThis as { __toolActivityRetryMs?: number }).__toolActivityRetryMs = 600; // Longer than a busy machine takes to render, so the checks before it are safe.
  gates.toolActivity = {
    next: () => (++calls === 1 ? Promise.reject(new Error("503 Service Unavailable")) : Promise.resolve()),
  };

  const container2 = await render(h(Chat, { bot, threadId: "main" }));
  await settle();
  assert.equal(calls, 1);
  assert.equal(container2.querySelector('[data-tool-group="tool-group-c-1"]'), null);

  await until(() => calls > 1);
  await settle();
  assert.equal(calls, 2, "bounded backoff timer retried transient asset failure automatically");
  assert.ok(container2.querySelector('[data-tool-group="tool-group-c-1"]'), "tool group rendered after backoff retry");
});

test("late-mounting SideChatsPopover yields focus and Escape to an open composer + menu", async () => {
  const pendingPopover = deferred();
  gates.sideChatPanels = { next: () => pendingPopover.promise };
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-1": side("side-1", { title: "Side thread", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  const container = await render(
    h("div", {},
      h(SideChatsButton, { bot, threadId: "main" }),
      h(ComposerActions, {
        mobile: false,
        onFiles: () => {},
        actions: [{ label: "Start side chat", icon: () => null, onSelect: () => {} }],
      }),
    ),
  );

  // Start loading the side-chat popover via keyboard/click.
  const sideBtn = container.querySelector<HTMLButtonElement>(".side-chats-trigger")!;
  await act(async () => { sideBtn.click(); });
  assert.equal(sideBtn.getAttribute("aria-busy"), "true");

  // Before the SideChatPanels chunk resolves, open the composer + menu and focus its first item.
  const plusBtn = container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
  await act(async () => { plusBtn.click(); });
  const menu = container.querySelector<HTMLElement>('[role="menu"]');
  assert.ok(menu, "composer + menu opened");
  const menuItem = menu.querySelector<HTMLElement>('[role="menuitem"]')!;
  assert.ok(menuItem);
  menuItem.focus();
  assert.equal(document.activeElement, menuItem);

  // Now resolve the delayed SideChatPanels chunk while the composer + menu is open.
  pendingPopover.resolve();
  await settle();
  assert.equal(document.querySelector(".side-chats-popover"), null, "late-mounting SideChatsPopover dismisses itself under open composer menu");
  assert.equal(document.activeElement, menuItem, "late-mounting SideChatsPopover never steals focus from composer menu");

  // Escape closes the composer + menu cleanly.
  await act(async () => {
    menuItem.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  assert.equal(container.querySelector('[role="menu"]'), null, "Escape closed the composer + menu");
});

test("retryChunkImport recovers across transitive poisoned static dependencies (Panel -> HelpTip -> Icon) without a service worker", async () => {
  resetChunkRetry();
  const base = "https://lazy-ux.test/assets/index-core.js";
  const panelUrl = "https://lazy-ux.test/assets/SideChatPanels-aaa.js";
  const helpUrl = "https://lazy-ux.test/assets/HelpTip-bbb.js";
  const iconUrl = "https://lazy-ux.test/assets/circle-question-mark-ccc.js";

  const sources: Record<string, string> = {
    [panelUrl]: `import { core } from "./index-core.js"; import { tip } from "./HelpTip-bbb.js"; export const value = core + ":" + tip;`,
    [helpUrl]: `import { icon } from "./circle-question-mark-ccc.js"; export const tip = "help(" + icon + ")";`,
    [iconUrl]: `export const icon = "qmark";`,
  };
  let iconAvailable = false;

  // Mock fetch and Blob URLs to model a no-SW browser where WebKit keeps Panel, HelpTip, and Icon
  // poisoned under their canonical URLs after Icon fails once.
  const origFetch = globalThis.fetch;
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  const blobSources = new Map<string, string>();
  const revoked: string[] = [];
  let blobSeq = 0;

  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    if (url === iconUrl && !iconAvailable) return new Response("unavailable", { status: 503 });
    const body = sources[url];
    if (!body) return new Response("not found", { status: 404 });
    return new Response(body, { status: 200, headers: { "content-type": "text/javascript" } });
  }) as typeof fetch;
  URL.createObjectURL = ((blob: Blob) => {
    const id = `blob:https://lazy-ux.test/${++blobSeq}`;
    // Store synchronously via Blob.prototype.text when evaluated below.
    blobSources.set(id, blob as unknown as string);
    return id;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = ((id: string) => { revoked.push(id); }) as typeof URL.revokeObjectURL;

  try {
    // Attempt 1: icon is down -> WebKit poisons Panel, HelpTip, and Icon in its module map.
    await assert.rejects(
      () => retryChunkImport("./SideChatPanels-aaa.js", base, () => Promise.reject(new TypeError("503 icon"))),
      /503 icon/,
    );

    // Asset recovers, but in WebKit without SW a plain `?retry=1` on Panel still hits poisoned HelpTip.
    iconAvailable = true;
    const importedUrls: string[] = [];
    const result = await retryChunkImport(
      "./SideChatPanels-aaa.js",
      base,
      () => Promise.reject(new TypeError("canonical Panel poisoned")),
      async (url: string) => {
        importedUrls.push(url);
        if (url.includes("?retry=")) {
          throw new TypeError("WebKit transitive HelpTip-bbb.js still poisoned");
        }
        assert.ok(url.startsWith("blob:"), `expected Blob graph fallback URL, got ${url}`);
        // Verify the entire transitive optional subgraph was rewritten to Blob URLs while
        // index-core.js stayed canonical (never duplicated).
        const panelBlob = blobSources.get(url) as unknown as Blob;
        const panelText = await panelBlob.text();
        assert.ok(panelText.includes(`"${base}"`), "core chunk import stayed canonical");
        const helpMatch = panelText.match(/"(blob:[^"]+)"/);
        assert.ok(helpMatch, "Panel imports HelpTip via fresh Blob URL");
        const helpText = await (blobSources.get(helpMatch[1]) as unknown as Blob).text();
        const iconMatch = helpText.match(/"(blob:[^"]+)"/);
        assert.ok(iconMatch, "HelpTip imports Icon via fresh Blob URL");
        const iconText = await (blobSources.get(iconMatch[1]) as unknown as Blob).text();
        assert.ok(iconText.includes("qmark"));
        return { recovered: true };
      },
    );

    assert.deepEqual(result, { recovered: true });
    assert.equal(importedUrls.length, 2, "tried ?retry=1 first, then fell back to Blob subgraph");
    assert.equal(revoked.length, 3, "revoked all 3 temporary Blob URLs after import settled");
  } finally {
    globalThis.fetch = origFetch;
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
    resetChunkRetry();
  }
});

test("emitted retryDynamicImport helper resolves relative dynamic imports against import.meta.url so Blob-recovered chunks load nested lazy tabs on first open", async () => {
  const out = await buildOnce({
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "blob-nested-lazy-fixture",
        resolveId: (id) => (id === "virtual:details" || id === "virtual:library" ? "\0" + id : undefined),
        load: (id) =>
          id === "\0virtual:details"
            ? 'export const openLibrary = () => import("virtual:library");'
            : id === "\0virtual:library"
              ? 'export const tab = "library";'
              : undefined,
      },
      retryDynamicImport(),
    ],
    build: {
      write: false,
      modulePreload: false,
      rollupOptions: { preserveEntrySignatures: "exports-only", input: "virtual:details" },
    },
  });
  const chunks = (Array.isArray(out) ? out : [out]).flatMap((item) => ("output" in item ? item.output : [])).filter((item) => item.type === "chunk");
  const detailsChunk = chunks.find((c) => c.isEntry)!;
  const libraryChunk = chunks.find((c) => !c.isEntry)!;

  // Model loadViaBlobGraph rewriting import.meta.url to the real origin chunk URL while running
  // inside a blob: context. Verify the helper resolves `u = new URL(s, import.meta.url).href`
  // before calling import(u), so the very first open receives the absolute origin URL.
  const originDetailsUrl = `https://lazy-ux.test/${detailsChunk.fileName}`;
  const expectedLibraryUrl = `https://lazy-ux.test/${libraryChunk.fileName}`;
  const blobCode = detailsChunk.code.replace(/\bimport\.meta\.url\b/g, JSON.stringify(originDetailsUrl));
  assert.ok(blobCode.includes("new URL(s,"), "emitted helper resolves specifier against import.meta.url");
  assert.ok(blobCode.includes("()=>import(u)"), "first import uses resolved absolute URL rather than relative specifier");

  // Execute the emitted helper body directly with a captured import() to verify exact URL resolution.
  const helperMatch = blobCode.match(/function\s+(__tb\w*)\(s\)\{([\s\S]+?)\}\s*$/);
  assert.ok(helperMatch, "emitted retry helper function found");
  const seenImports: string[] = [];
  const fakeImport = (url: string) => { seenImports.push(url); return Promise.resolve({ tab: "library" }); };
  const helperBody = helperMatch[2].replace(/import\(u\)/g, "__fakeImport(u)");
  const runHelper = new Function("s", "__fakeImport", helperBody) as (s: string, imp: typeof fakeImport) => Promise<unknown>;
  const relSpec = "./" + libraryChunk.fileName.split("/").pop()!;
  const prevHandler = globalThis.__threebotRetryImport;
  globalThis.__threebotRetryImport = undefined;
  try {
    await runHelper(relSpec, fakeImport);
    assert.deepEqual(seenImports, [expectedLibraryUrl], "first nested lazy tab import resolves against origin URL even from Blob");
  } finally {
    globalThis.__threebotRetryImport = prevHandler;
  }
});

test("late-mounting SideChatSheet defers thread.visit while covered by a blocking modal and acknowledges once visible", async () => {
  const visits: Array<{ type: string; threadId?: string }> = [];
  mock.method(t3, "dispatch", async (command: { type: string; threadId?: string }) => {
    visits.push(command);
    return { sequence: 1 };
  });
  const pendingSheet = deferred();
  gates.sideChatSheet = { next: () => pendingSheet.promise };
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-1": side("side-1", { title: "Unread side chat", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  function Harness({ showModal }: { showModal: boolean }) {
    return h("div", {},
      h(Chat, { bot, threadId: "main" }),
      showModal ? h(Modal, { title: "Search", onClose: () => {} }, h("input", { type: "text" })) : null,
    );
  }

  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push(root);
  const draw = (showModal: boolean) =>
    act(async () => { root.render(h(I18nProvider, { initialLocale: "en", persist: false }, h(Harness, { showModal }))); });

  await draw(false);
  await act(async () => { openSideChat("main", "side-1"); });
  // A blocking modal opens before the SideChatPanels chunk resolves.
  await draw(true);

  // Release the sheet chunk while the modal still covers it: must NOT dispatch thread.visit yet.
  pendingSheet.resolve();
  await settle();
  assert.equal(
    visits.some((c) => c.type === "thread.visit" && c.threadId === "side-1"),
    false,
    "sheet covered by an active modal does not mark the unseen reply as read",
  );

  // Close the modal: once the sheet is uncovered and visible, thread.visit dispatches.
  await draw(false);
  await settle();
  assert.equal(
    visits.some((c) => c.type === "thread.visit" && c.threadId === "side-1"),
    true,
    "sheet dispatches thread.visit once the covering modal closes",
  );
});

test("old tool calls hidden behind Load earlier never delay the initial transcript paint", async () => {
  const delayed = deferred();
  gates.toolActivity = { next: () => delayed.promise };
  const items: Record<string, any> = {
    "old-cmd": { id: "old-cmd", type: "command_execution", ordinal: 1, runId: "r-old", command: "ls", status: "completed", exitCode: 0, stdout: "ok", startedAt: at, updatedAt: at },
  };
  for (let i = 0; i < 40; i++) {
    items[`m-${i}`] = { id: `m-${i}`, type: "assistant_message", ordinal: i + 2, text: `Message ${i}`, startedAt: at, updatedAt: at, status: "completed" };
  }
  useApp.setState({
    settings: { showToolActivity: true },
    threads: { main: shell("main"), "long-thread": shell("long-thread") },
    threadData: {
      "long-thread": { loaded: true, items, runs: {}, requests: {}, subagents: {} },
    },
  });

  // Render while the tool-activity chunk is still pending (inside the 150ms paint hold window):
  // the 20 visible latest messages MUST paint immediately instead of waiting on an off-screen tool call.
  const container = await render(h(Chat, { bot, threadId: "long-thread" }));
  assert.equal(container.querySelectorAll(".chat-entry").length, 20, "latest 20 messages paint immediately without waiting on hidden earlier tool call");
  assert.equal(container.querySelector("[data-tool-group-pending]"), null, "no placeholder painted in the visible window");

  delayed.resolve();
  await settle();
  assert.equal(container.querySelectorAll(".chat-entry").length, 20, "resolving tool chunk keeps the visible 20 messages stable");
});

test("late-mounting SideChatSheet defers thread.visit for native <dialog open> and background tabs until visible", async () => {
  const visits: Array<{ type: string; threadId?: string }> = [];
  mock.method(t3, "dispatch", async (command: { type: string; threadId?: string }) => {
    visits.push(command);
    return { sequence: 1 };
  });

  // 1) Native <dialog open> (e.g. HtmlRenderDialog) covering the sheet.
  const pendingSheet1 = deferred();
  gates.sideChatSheet = { next: () => pendingSheet1.promise };
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-native": side("side-native", { title: "Native dialog test", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  await render(h(Chat, { bot, threadId: "main" }));
  await act(async () => { openSideChat("main", "side-native"); });
  const nativeDialog = document.body.appendChild(document.createElement("dialog"));
  nativeDialog.setAttribute("open", "");

  pendingSheet1.resolve();
  await settle();
  assert.equal(
    visits.some((c) => c.type === "thread.visit" && c.threadId === "side-native"),
    false,
    "native <dialog open> prevents premature thread.visit",
  );

  await act(async () => { nativeDialog.removeAttribute("open"); });
  await settle();
  assert.equal(
    visits.some((c) => c.type === "thread.visit" && c.threadId === "side-native"),
    true,
    "closing native <dialog open> dispatches thread.visit",
  );
  nativeDialog.remove();

  // 2) Hidden/background tab while sheet resolves.
  for (const root of roots) await act(async () => { root.unmount(); });
  roots = [];
  document.body.innerHTML = "";
  for (const reset of (globalThis as { __optionalViewResets?: (() => void)[] }).__optionalViewResets ?? []) reset();
  visits.length = 0;

  const pendingSheet2 = deferred();
  gates.sideChatSheet = { next: () => pendingSheet2.promise };
  useApp.setState({
    sideChat: null,
    sideChatReady: false,
    threads: {
      main: shell("main"),
      "side-hidden": side("side-hidden", { title: "Background tab test", latestRunCompletedAt: later }),
    },
  });

  let visibility: DocumentVisibilityState = "visible";
  const origVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  try {
    await render(h(Chat, { bot, threadId: "main" }));
    await act(async () => { openSideChat("main", "side-hidden"); });
    visibility = "hidden";
    pendingSheet2.resolve();
    await settle();
    assert.equal(
      visits.some((c) => c.type === "thread.visit" && c.threadId === "side-hidden"),
      false,
      "background tab prevents premature thread.visit",
    );

    visibility = "visible";
    await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); });
    await settle();
    assert.equal(
      visits.some((c) => c.type === "thread.visit" && c.threadId === "side-hidden"),
      true,
      "returning to visible tab dispatches thread.visit",
    );
  } finally {
    if (origVisibility) Object.defineProperty(document, "visibilityState", origVisibility);
    else delete (document as { visibilityState?: unknown }).visibilityState;
  }
});

test("revisited grown transcript holds paint for a tool group inside the expanded window and hydrates without fade-up flash", async () => {
  const items: Record<string, any> = {};
  for (let i = 0; i < 40; i++) {
    items[`m-${i}`] = { id: `m-${i}`, type: "assistant_message", ordinal: i + 1, text: `Msg ${i}`, startedAt: at, updatedAt: at, status: "completed" };
  }
  useApp.setState({
    settings: { showToolActivity: false },
    threads: { main: shell("main"), "revisit-thread": shell("revisit-thread") },
    threadData: {
      "revisit-thread": { loaded: true, items, runs: {}, requests: {}, subagents: {} },
    },
  });

  // 1) Visit with tool activity off so chatScroll records entryCount = 41, visibleCount = 20.
  const firstContainer = await render(h(Chat, { bot, threadId: "revisit-thread" }));
  assert.equal(firstContainer.querySelectorAll(".chat-entry").length, 20);
  for (const root of roots) await act(async () => { root.unmount(); });
  roots = [];
  document.body.innerHTML = "";

  // 2) Reopen with tool activity enabled and a tool call sitting right at row 21 from the bottom.
  const delayed = deferred();
  gates.toolActivity = { next: () => delayed.promise };
  (globalThis as { __toolActivityWaitMs?: number }).__toolActivityWaitMs = 600;
  const withTool: Record<string, any> = {};
  for (let i = 0; i < 20; i++) withTool[`m-${i}`] = items[`m-${i}`];
  withTool["c-21"] = { id: "c-21", type: "command_execution", ordinal: 21, runId: "r-21", command: "npm test", status: "completed", exitCode: 0, stdout: "ok", startedAt: at, updatedAt: at };
  for (let i = 20; i < 40; i++) withTool[`m-${i}`] = { ...items[`m-${i}`], ordinal: i + 2 };
  useApp.setState({
    settings: { showToolActivity: true },
    threadData: {
      "revisit-thread": { loaded: true, items: withTool, runs: {}, requests: {}, subagents: {} },
    },
  });

  const container = await render(h(Chat, { bot, threadId: "revisit-thread" }));
  // Inside the hold window, row 21 IS inside the expanded visible window (21 entries), so paint holds!
  assert.equal(container.querySelectorAll(".chat-entry").length, 0, "revisited expanded window holds paint for tool group at row 21");

  // Wait past it so the placeholder paints, then hydrate and verify no opacity-0 fade-up class flashes.
  await until(() => container.querySelectorAll(".chat-entry").length > 0);
  await settle();
  assert.ok(container.querySelector('[data-tool-group-pending="true"]'), "placeholder painted at row 21 after hold expires");

  delayed.resolve();
  await settle();
  const hydrated = container.querySelector('[data-tool-group="tool-group-c-21"]');
  assert.ok(hydrated, "tool group hydrated in place");
  assert.equal(hydrated.classList.contains("fade-up"), false, "placeholder-hydrated tool group omits fade-up opacity-0 animation");
});

test("proposed plan in transcript does not flash in the chat footer during initial tool-activity paint hold", async () => {
  const delayed = deferred();
  gates.toolActivity = { next: () => delayed.promise };
  useApp.setState({
    settings: { showToolActivity: true },
    threads: { main: shell("main") },
    threadData: {
      main: {
        loaded: true,
        items: {
          "c-1": { id: "c-1", type: "command_execution", ordinal: 1, runId: "r-1", command: "npm test", status: "completed", exitCode: 0, stdout: "ok", startedAt: at, updatedAt: at },
          "p-1": { id: "p-1", type: "proposed_plan", ordinal: 2, runId: "r-1", planId: "plan-42", markdown: "# Plan\n- Ship it", status: "completed", startedAt: at, updatedAt: at },
        },
        runs: {},
        requests: {},
        subagents: {},
        work: {
          plans: [{ id: "plan-42", planId: "plan-42", markdown: "# Plan\n- Ship it", status: "proposed", updatedAt: at }],
          tasks: [],
          subagents: [],
          changedFiles: [],
          openRequests: [],
        },
      },
    },
  });

  // During the 150ms paint hold, the transcript is held, AND ConversationWork in the footer
  // must STILL know plan-42 belongs to the transcript so it never flashes in the footer.
  const container = await render(h(Chat, { bot, threadId: "main" }));
  assert.equal(container.querySelectorAll(".chat-entry").length, 0, "transcript is held during brief paint wait");
  assert.equal(container.textContent?.includes("Ship it"), false, "proposed plan does not flash in footer during paint hold");

  delayed.resolve();
  await settle();
  assert.ok(container.textContent?.includes("Ship it"), "proposed plan renders in transcript once tool chunk resolves");
});

test("late-mounting SideChatSheet defers thread.visit while covered by a mobile Details [data-popover] overlay", async () => {
  const visits: Array<{ type: string; threadId?: string }> = [];
  mock.method(t3, "dispatch", async (command: { type: string; threadId?: string }) => {
    visits.push(command);
    return { sequence: 1 };
  });
  const pendingSheet = deferred();
  gates.sideChatSheet = { next: () => pendingSheet.promise };
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-details": side("side-details", { title: "Mobile details test", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  await render(h(Chat, { bot, threadId: "main" }));
  await act(async () => { openSideChat("main", "side-details"); });
  const detailsOverlay = document.body.appendChild(document.createElement("div"));
  detailsOverlay.setAttribute("data-popover", "true");

  pendingSheet.resolve();
  await settle();
  assert.equal(
    visits.some((c) => c.type === "thread.visit" && c.threadId === "side-details"),
    false,
    "mobile Details [data-popover] overlay prevents premature thread.visit",
  );

  await act(async () => { detailsOverlay.remove(); });
  await settle();
  assert.equal(
    visits.some((c) => c.type === "thread.visit" && c.threadId === "side-details"),
    true,
    "closing mobile Details overlay dispatches thread.visit",
  );
});

test("opening another dialog like Keyboard Shortcuts preserves an already-loaded StarterRoutineDialog form", async () => {
  useApp.setState({
    dialog: null,
    tasks: [],
    tasksLoaded: true,
    bots: { roka: bot },
    machines: [],
  });

  const container = await render(h(QuickstartCard, { dismissed: false }));
  const addRoutineBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Add a routine"))!;
  assert.ok(addRoutineBtn);
  await act(async () => { addRoutineBtn.click(); });
  await settle();

  // Select the "Daily news digest" starter routine and enter a topic.
  const digestRadio = document.querySelector<HTMLButtonElement>('[data-starter-routine="news-digest"]');
  assert.ok(digestRadio, "Daily news digest radio rendered");
  await act(async () => { digestRadio.click(); });
  const topicInput = document.querySelector<HTMLInputElement>('input[type="text"], input:not([type])');
  assert.ok(topicInput, "topic input rendered for news digest");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(topicInput, "WebKit performance");
    topicInput.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  assert.equal(topicInput.value, "WebKit performance");

  // Open Keyboard Shortcuts (or any app dialog) while StarterRoutineDialog is already mounted.
  await act(async () => { useApp.setState({ dialog: "shortcuts" }); });
  await settle();
  assert.ok(document.querySelector('[data-starter-routine="news-digest"]'), "mounted StarterRoutineDialog stays mounted under utility dialog");

  // Close Keyboard Shortcuts: selected template and topic must remain intact.
  await act(async () => { useApp.setState({ dialog: null }); });
  await settle();
  assert.equal(document.querySelector('[data-starter-routine="news-digest"]')?.getAttribute("aria-checked"), "true");
  assert.equal(document.querySelector<HTMLInputElement>('input[type="text"], input:not([type])')?.value, "WebKit performance");
});

test("failed tool-activity download retains existing placeholder slots without inserting new placeholders for later groups", async () => {
  const firstAttempt = deferred();
  const secondAttempt = deferred();
  let calls = 0;
  gates.toolActivity = {
    next: () => (++calls === 1 ? firstAttempt.promise : secondAttempt.promise),
  };
  (globalThis as { __toolActivityWaitMs?: number }).__toolActivityWaitMs = 30;
  useApp.setState({
    settings: { showToolActivity: true },
    threadData: {
      main: {
        loaded: true,
        items: {
          "m-1": { id: "m-1", type: "assistant_message", ordinal: 1, text: "Step 1", startedAt: at, updatedAt: at, status: "completed" },
          "c-1": { id: "c-1", type: "command_execution", ordinal: 2, runId: "r-1", command: "ls", status: "completed", exitCode: 0, stdout: "ok", startedAt: at, updatedAt: at },
          "m-2": { id: "m-2", type: "assistant_message", ordinal: 3, text: "Step 2", startedAt: at, updatedAt: at, status: "completed" },
        },
        runs: {},
        requests: {},
        subagents: {},
      },
    },
  });

  const container = await render(h(Chat, { bot, threadId: "main" }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  await settle();
  assert.equal(container.querySelectorAll("[data-tool-group-pending]").length, 1, "initial slow placeholder painted");

  // Fail the download: the existing placeholder stays in offline state.
  firstAttempt.reject(new Error("503"));
  await settle();
  assert.equal(container.querySelectorAll('[data-tool-group-pending="offline"]').length, 1);

  // Now a NEW tool call completes in a separate later group while still failed:
  // must NOT insert a second non-interactive placeholder row.
  await act(async () => {
    useApp.setState((s: { threadData: Record<string, any> }) => ({
      threadData: {
        ...s.threadData,
        main: {
          ...s.threadData.main,
          items: {
            ...s.threadData.main.items,
            "c-2": { id: "c-2", type: "command_execution", ordinal: 4, runId: "r-2", command: "git status", status: "completed", exitCode: 0, stdout: "clean", startedAt: at, updatedAt: at },
            "m-3": { id: "m-3", type: "assistant_message", ordinal: 5, text: "Step 3", startedAt: at, updatedAt: at, status: "completed" },
          },
        },
      },
    }));
  });
  await settle();
  assert.equal(container.querySelectorAll("[data-tool-group-pending]").length, 1, "only the already-painted placeholder stays; no new placeholder is inserted while failed");
  assert.ok(container.querySelector('[data-chat-entry="tool-group-c-1"]'));
  assert.equal(container.querySelector('[data-chat-entry="tool-group-c-2"]'), null);

  // Trigger a retry while the retry request is STILL pending: slot 1 resumes its spinner in place,
  // and the later group c-2 MUST still not insert a second placeholder until the module resolves.
  await act(async () => { window.dispatchEvent(new window.Event("focus")); });
  await settle();
  assert.equal(calls, 2, "window focus started the retry");
  assert.equal(container.querySelectorAll("[data-tool-group-pending]").length, 1, "in-flight retry still keeps only the 1 original placeholder slot");
  assert.equal(container.querySelectorAll('[data-tool-group-pending="true"]').length, 1, "original slot resumes loading spinner during retry");
  assert.equal(container.querySelector('[data-chat-entry="tool-group-c-2"]'), null, "later group does not insert a placeholder while retry is pending");

  // Once the retry resolves, BOTH groups render as real interactive tool groups.
  secondAttempt.resolve();
  await settle();
  assert.equal(container.querySelectorAll("[data-tool-group-pending]").length, 0);
  assert.ok(container.querySelector('[data-tool-group="tool-group-c-1"]'));
  assert.ok(container.querySelector('[data-tool-group="tool-group-c-2"]'));
});

test("synchronous StarterRoutineDialog (mobile Details -> Routines) still opens over the mobile Details [data-popover] drawer", async () => {
  const detailsDrawer = document.body.appendChild(document.createElement("div"));
  detailsDrawer.setAttribute("data-popover", "true");
  let closed = false;
  useApp.setState({
    dialog: null,
    bots: { roka: bot },
    machines: [],
  });

  await render(h(StarterRoutineDialog, { initialBot: bot.slug, title: "Start a routine", onClose: () => { closed = true; } }));
  await settle();
  assert.equal(closed, false, "synchronous StarterRoutineDialog from mobile Details does not dismiss itself");
  assert.ok(document.querySelector('[data-starter-routine]'), "StarterRoutineDialog renders over mobile Details drawer");
  detailsDrawer.remove();
});

test("opening and closing Keyboard Shortcuts never sends a second thread.visit for an already-acknowledged side chat", async () => {
  const visits: Array<{ type: string; threadId?: string }> = [];
  mock.method(t3, "dispatch", async (command: { type: string; threadId?: string }) => {
    visits.push(command);
    return { sequence: 1 };
  });
  useApp.setState({
    dialog: null,
    threads: {
      main: shell("main"),
      "side-once": side("side-once", { title: "Ack once", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  await render(h(Chat, { bot, threadId: "main" }));
  await act(async () => { openSideChat("main", "side-once"); });
  await settle();
  assert.equal(
    visits.filter((c) => c.type === "thread.visit" && c.threadId === "side-once").length,
    1,
    "initial sheet open sends exactly one thread.visit",
  );

  // User manually marks the side chat unread, then opens and closes Keyboard Shortcuts.
  await act(async () => { useApp.setState({ dialog: "shortcuts" }); });
  await settle();
  await act(async () => { useApp.setState({ dialog: null }); });
  await settle();
  assert.equal(
    visits.filter((c) => c.type === "thread.visit" && c.threadId === "side-once").length,
    1,
    "opening and closing a dialog does not re-send thread.visit and clear manual unread state",
  );
});

test("Escape cancels the most recently opened pending lazy view first (LIFO order)", async () => {
  const pendingSheet = deferred();
  const pendingStarter = deferred();
  gates.sideChatSheet = { next: () => pendingSheet.promise };
  gates.starterRoutine = { next: () => pendingStarter.promise };
  useApp.setState({
    dialog: null,
    tasks: [],
    tasksLoaded: true,
    bots: { roka: bot },
    machines: [],
    threads: {
      main: shell("main"),
      "side-lifo": side("side-lifo", { title: "LIFO test", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  const container = await render(
    h("div", {},
      h(Chat, { bot, threadId: "main" }),
      h(SideChatPill, { bot, threadId: "main" }),
      h(QuickstartCard, { dismissed: false }),
    ),
  );

  // 1) Open unread side chat from pill (first pending view).
  const pill = container.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  await act(async () => { pill.click(); });
  await settle();
  assert.equal(useApp.getState().sideChat?.threadId, "side-lifo");

  // 2) Click "Add a routine" (second, more recent pending view).
  const addRoutineBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Add a routine"))!;
  assert.ok(addRoutineBtn);
  await act(async () => { addRoutineBtn.click(); });
  await settle();

  // 3) First Escape cancels "Add a routine" while keeping the earlier side chat pending.
  await act(async () => {
    document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  assert.equal(useApp.getState().sideChat?.threadId, "side-lifo", "first Escape keeps the earlier pending side chat open");

  // Resolve starter routine chunk: it must NOT open because the first Escape cancelled it.
  pendingStarter.resolve();
  await settle();
  assert.equal(document.querySelector('[data-starter-routine]'), null, "cancelled StarterRoutineDialog does not mount when its chunk resolves");

  // 4) Second Escape now cancels the remaining pending side chat.
  await act(async () => {
    document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  assert.equal(useApp.getState().sideChat, null, "second Escape cancels the remaining pending side chat");

  pendingSheet.resolve();
  await settle();
});

test("replacing a pending side chat moves the new side chat to the top of the LIFO Escape stack", async () => {
  const pendingSheet = deferred();
  const pendingStarter = deferred();
  gates.sideChatSheet = { next: () => pendingSheet.promise };
  gates.starterRoutine = { next: () => pendingStarter.promise };
  useApp.setState({
    dialog: null,
    tasks: [],
    tasksLoaded: true,
    bots: { roka: bot },
    machines: [],
    threads: {
      main: shell("main"),
      "side-a": side("side-a", { title: "Side A", latestRunCompletedAt: later }),
      "side-b": side("side-b", { title: "Side B", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  const container = await render(
    h("div", {},
      h(Chat, { bot, threadId: "main" }),
      h(QuickstartCard, { dismissed: false }),
    ),
  );

  // 1) Open side chat A (pending).
  await act(async () => { openSideChat("main", "side-a"); });
  await settle();
  // 2) Open Add a routine (pending, above A).
  const addRoutineBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Add a routine"))!;
  await act(async () => { addRoutineBtn.click(); });
  await settle();
  // 3) Replace pending side chat A with side chat B (now most recent, above Add a routine).
  await act(async () => { openSideChat("main", "side-b"); });
  await settle();
  assert.equal(useApp.getState().sideChat?.threadId, "side-b");

  // First Escape MUST cancel side chat B (not Add a routine).
  await act(async () => {
    document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  assert.equal(useApp.getState().sideChat, null, "Escape cancelled the newly opened side chat B first");

  // Resolving Add a routine confirms it was NOT cancelled by the first Escape.
  pendingStarter.resolve();
  await settle();
  assert.ok(document.querySelector('[data-starter-routine]'), "StarterRoutineDialog stayed pending and mounted after B was cancelled");

  pendingSheet.resolve();
  await settle();
});

test("switching from A to B while covered and deleting B re-acknowledges A when the sheet is uncovered", async () => {
  const visits: Array<{ type: string; threadId?: string }> = [];
  mock.method(t3, "dispatch", async (command: { type: string; threadId?: string }) => {
    visits.push(command);
    return { sequence: 1 };
  });
  useApp.setState({
    dialog: null,
    threads: {
      main: shell("main"),
      "side-a": side("side-a", { title: "Side A", latestRunCompletedAt: later }),
      "side-b": side("side-b", { title: "Side B", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  await render(h(Chat, { bot, threadId: "main" }));
  // 1) Open A while visible -> acknowledges A once.
  await act(async () => { openSideChat("main", "side-a"); });
  await settle();
  assert.equal(visits.filter((c) => c.type === "thread.visit" && c.threadId === "side-a").length, 1);

  // 2) Cover the sheet with a modal, switch to B (sending A's departure visit), then delete B so the sheet falls back to A.
  await act(async () => { useApp.setState({ dialog: "shortcuts" }); });
  await act(async () => { openSideChat("main", "side-b"); });
  await settle();
  assert.equal(visits.filter((c) => c.type === "thread.visit" && c.threadId === "side-b").length, 0);
  const visitsForABeforeReturn = visits.filter((c) => c.type === "thread.visit" && c.threadId === "side-a").length;

  // Delete B from another client: SideChatSheet switches back to surviving tab A while still covered.
  await act(async () => {
    useApp.setState((s: { threads: Record<string, any> }) => {
      const { "side-b": _removed, ...rest } = s.threads;
      return { threads: rest };
    });
  });
  await settle();
  assert.equal(useApp.getState().sideChat?.threadId, "side-a");
  assert.equal(
    visits.filter((c) => c.type === "thread.visit" && c.threadId === "side-a").length,
    visitsForABeforeReturn,
    "still covered -> no return visit yet",
  );

  // 3) Uncover the sheet: A MUST send a fresh thread.visit now that it is visible again.
  await act(async () => { useApp.setState({ dialog: null }); });
  await settle();
  assert.equal(
    visits.filter((c) => c.type === "thread.visit" && c.threadId === "side-a").length,
    visitsForABeforeReturn + 1,
    "returning to A after B was deleted while covered sends thread.visit once uncovered",
  );
});

test("enabling showToolActivity via saveSettings preloads the tool-activity chunk even outside a chat", async () => {
  let loads = 0;
  gates.toolActivity = {
    next: () => { loads++; return Promise.resolve(); },
  };
  mock.method(api, "saveSettings", async (patch: Record<string, unknown>) => ({
    ...useApp.getState().settings,
    ...patch,
  }));

  assert.equal(loads, 0);
  await saveSettings({ showToolActivity: true });
  await settle();
  assert.equal(loads, 1, "saveSettings({ showToolActivity: true }) immediately preloads ToolCallGroup");
});

test("SideChatSheet displayed above Bot Exchange sends thread.visit and owns Escape without closing the exchange behind it", async () => {
  const visits: Array<{ type: string; threadId?: string }> = [];
  mock.method(t3, "dispatch", async (command: { type: string; threadId?: string }) => {
    visits.push(command);
    return { sequence: 1 };
  });
  const peer = { ...bot, slug: "peer", name: "Peer", mainThreadId: "peer-main" };
  useApp.setState({
    dialog: null,
    bots: { roka: bot, peer },
    exchangeBotSlug: "peer",
    threads: {
      main: shell("main"),
      "peer-main": shell("peer-main"),
      "side-over-ex": side("side-over-ex", { title: "Above exchange", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
      "peer-main": { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  await render(h(Chat, { bot, threadId: "main" }));
  await settle();
  assert.ok(document.querySelector(".bot-exchange"), "Bot Exchange mounted");

  // Open an unread side chat while Bot Exchange is mounted behind it.
  await act(async () => { openSideChat("main", "side-over-ex"); });
  await settle();
  assert.equal(
    visits.some((c) => c.type === "thread.visit" && c.threadId === "side-over-ex"),
    true,
    "SideChatSheet displayed above Bot Exchange sends thread.visit immediately",
  );

  // Pressing Escape inside the sheet closes the side chat sheet and leaves Bot Exchange open behind it.
  const sheet = document.querySelector<HTMLElement>(".side-chat-sheet")!;
  assert.ok(sheet);
  await act(async () => {
    sheet.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  assert.equal(useApp.getState().sideChat, null, "Escape closed SideChatSheet");
  assert.equal(useApp.getState().exchangeBotSlug, "peer", "Bot Exchange behind the sheet stayed open");
});

test("Bot Exchange still closes on Escape when another Bot's unmounted sideChat remains in store", async () => {
  const botB = { ...bot, slug: "beta", name: "Beta", mainThreadId: "beta-main" };
  const peer = { ...bot, slug: "peer", name: "Peer", mainThreadId: "peer-main" };
  useApp.setState({
    dialog: null,
    selected: "beta",
    bots: { roka: bot, beta: botB, peer },
    exchangeBotSlug: "peer",
    // Bot A ("main") still has a sideChat in store, but Bot B ("beta-main") is active with Bot Exchange open.
    sideChat: { parentThreadId: "main", threadId: "side-a" },
    threads: {
      main: shell("main"),
      "side-a": side("side-a", { title: "Bot A side chat" }),
      "beta-main": shell("beta-main"),
      "peer-main": shell("peer-main"),
    },
    threadData: {
      "beta-main": { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
      "peer-main": { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  await render(h(Chat, { bot: botB, threadId: "beta-main" }));
  await settle();
  const exchange = document.querySelector<HTMLElement>(".bot-exchange")!;
  assert.ok(exchange, "Bot B's exchange mounted");
  assert.equal(document.querySelector(".side-chat-sheet"), null, "Bot A's side chat is not mounted");

  await act(async () => {
    exchange.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  assert.equal(useApp.getState().exchangeBotSlug, null, "Escape closed Bot B's exchange even with Bot A's sideChat in store");
});

test("mounted SideChatSheet yields Escape to a pending StarterRoutineDialog loading on top", async () => {
  const pendingStarter = deferred();
  gates.starterRoutine = { next: () => pendingStarter.promise };
  useApp.setState({
    dialog: null,
    tasks: [],
    tasksLoaded: true,
    bots: { roka: bot },
    machines: [],
    threads: {
      main: shell("main"),
      "side-mounted": side("side-mounted", { title: "Mounted sheet" }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  const container = await render(
    h("div", {},
      h(Chat, { bot, threadId: "main" }),
      h(QuickstartCard, { dismissed: false }),
    ),
  );

  // 1) Open and fully mount SideChatSheet first.
  await act(async () => { openSideChat("main", "side-mounted"); });
  await settle();
  assert.ok(document.querySelector(".side-chat-sheet"), "SideChatSheet is mounted");

  // 2) Click "Add a routine" while its lazy chunk stays pending.
  const addRoutineBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Add a routine"))!;
  assert.ok(addRoutineBtn);
  await act(async () => { addRoutineBtn.click(); });
  await settle();

  // 3) First Escape cancels the loading StarterRoutineDialog and leaves SideChatSheet open.
  await act(async () => {
    document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  assert.equal(useApp.getState().sideChat?.threadId, "side-mounted", "SideChatSheet stays open when Escape cancels pending routine dialog");

  pendingStarter.resolve();
  await settle();
  assert.equal(document.querySelector('[data-starter-routine]'), null, "cancelled StarterRoutineDialog does not mount");

  // 4) Second Escape now closes SideChatSheet cleanly.
  await act(async () => {
    document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  assert.equal(useApp.getState().sideChat, null, "second Escape closes SideChatSheet");
});

test("Bot Exchange closes on Escape on a secondary conversation even when the same Bot's main thread has an unmounted sideChat in store", async () => {
  const peer = { ...bot, slug: "peer", name: "Peer", mainThreadId: "peer-main" };
  useApp.setState({
    dialog: null,
    selected: "roka",
    bots: { roka: bot, peer },
    exchangeBotSlug: "peer",
    // Same Bot's main thread ("main") has sideChat in store, while user is viewing a secondary thread ("branch-2").
    sideChat: { parentThreadId: "main", threadId: "side-main" },
    threads: {
      main: shell("main"),
      "side-main": side("side-main", { title: "Main side chat" }),
      "branch-2": shell("branch-2"),
      "peer-main": shell("peer-main"),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
      "branch-2": { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
      "peer-main": { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  await render(h(Chat, { bot, threadId: "branch-2" }));
  await settle();
  const exchange = document.querySelector<HTMLElement>(".bot-exchange")!;
  assert.ok(exchange, "Bot Exchange mounted on secondary conversation");
  assert.equal(document.querySelector(".side-chat-sheet"), null, "main thread's side chat is not mounted");

  await act(async () => {
    exchange.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  assert.equal(useApp.getState().exchangeBotSlug, null, "Escape closed Bot Exchange on secondary conversation");
});

test("cold-opening SideChatsButton and SideChatPill retains focus in the popover, while tabbing away cancels before focus theft", async () => {
  // 1) Cold open of header SideChatsButton keeping focus on trigger: popover stays open and focuses first button.
  const pendingHeader = deferred();
  gates.sideChatPanels = { next: () => pendingHeader.promise };
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-1": side("side-1", { title: "Side 1", latestRunCompletedAt: later }),
      "side-2": side("side-2", { title: "Side 2", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  const container = await render(
    h("div", {},
      h(SideChatsButton, { bot, threadId: "main" }),
      h("textarea", { id: "composer-input" }),
    ),
  );
  const sideBtn = container.querySelector<HTMLButtonElement>(".side-chats-trigger")!;
  sideBtn.focus();
  await act(async () => { sideBtn.click(); });
  assert.equal(sideBtn.getAttribute("aria-busy"), "true");

  pendingHeader.resolve();
  await settle();
  const headerPopover = document.querySelector<HTMLElement>(".side-chats-popover");
  assert.ok(headerPopover, "cold header open keeps SideChatsPopover open after autofocus");
  assert.equal(sideBtn.getAttribute("aria-expanded"), "true", "cold header open sets aria-expanded=true");
  assert.ok(headerPopover.contains(document.activeElement), "focus lands on first button inside SideChatsPopover");

  // 2) Cold open of multi-unread SideChatPill keeping focus on pill: popover stays open and focuses first button.
  for (const root of roots) await act(async () => { root.unmount(); });
  roots = [];
  document.body.innerHTML = "";
  for (const reset of (globalThis as { __optionalViewResets?: (() => void)[] }).__optionalViewResets ?? []) reset();
  const pendingPill = deferred();
  gates.sideChatPanels = { next: () => pendingPill.promise };

  const pillContainer = await render(h(SideChatPill, { bot, parentThreadId: "main" }));
  const pill = pillContainer.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  assert.ok(pill);
  pill.focus();
  await act(async () => { pill.click(); });
  assert.equal(pill.getAttribute("aria-busy"), "true");

  pendingPill.resolve();
  await settle();
  const pillPopover = document.querySelector<HTMLElement>(".side-chats-popover");
  assert.ok(pillPopover, "cold pill open keeps SideChatsPopover open after autofocus");
  assert.equal(pill.getAttribute("aria-expanded"), "true", "cold pill open sets aria-expanded=true");
  assert.ok(pillPopover.contains(document.activeElement), "focus lands inside pill SideChatsPopover");

  // 3) Tabbing focus away to composer while pending cancels the popover before it can steal focus.
  for (const root of roots) await act(async () => { root.unmount(); });
  roots = [];
  document.body.innerHTML = "";
  for (const reset of (globalThis as { __optionalViewResets?: (() => void)[] }).__optionalViewResets ?? []) reset();
  const pendingTabAway = deferred();
  gates.sideChatPanels = { next: () => pendingTabAway.promise };

  const tabContainer = await render(
    h("div", {},
      h(SideChatsButton, { bot, threadId: "main" }),
      h("textarea", { id: "composer-input" }),
    ),
  );
  const sideBtn2 = tabContainer.querySelector<HTMLButtonElement>(".side-chats-trigger")!;
  const composer = tabContainer.querySelector<HTMLTextAreaElement>("#composer-input")!;
  sideBtn2.focus();
  await act(async () => { sideBtn2.click(); });
  assert.equal(sideBtn2.getAttribute("aria-busy"), "true");

  await act(async () => {
    composer.focus();
    composer.dispatchEvent(new window.FocusEvent("focusin", { bubbles: true }));
  });
  await settle();
  assert.equal(sideBtn2.getAttribute("aria-busy"), null, "moving focus away cancelled the pending popover");

  pendingTabAway.resolve();
  await settle();
  assert.equal(document.querySelector(".side-chats-popover"), null, "cancelled popover does not mount");
  assert.equal(document.activeElement, composer, "focus remains in the composer");
});

test("cold-opening a single unread SideChatPill keeps the pill mounted, busy, and focused until the sheet mounts or Escape cancels", async () => {
  const pendingSheet = deferred();
  gates.sideChatSheet = { next: () => pendingSheet.promise };
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-single": side("side-single", { title: "Unread single", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  const container = await render(
    h("div", {},
      h(Chat, { bot, threadId: "main" }),
      h(SideChatPill, { bot, threadId: "main", parentThreadId: "main" }),
    ),
  );
  const pill = container.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  assert.ok(pill);
  pill.focus();
  assert.equal(document.activeElement, pill);

  // Activate the single unread pill while SideChatPanels is delayed: pill stays mounted, busy, and focused.
  await act(async () => { pill.click(); });
  await settle();
  assert.equal(pill.isConnected, true, "pill stays mounted while SideChatSheet chunk is loading");
  assert.equal(pill.getAttribute("aria-busy"), "true", "pill announces aria-busy while sheet chunk is loading");
  assert.equal(document.activeElement, pill, "keyboard focus stays on the pill instead of dropping to document.body");

  // Pressing Escape cancels cleanly without losing focus from the pill.
  await act(async () => {
    pill.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  assert.equal(useApp.getState().sideChat, null, "Escape cancelled the pending side chat");
  assert.equal(pill.getAttribute("aria-busy"), null, "aria-busy cleared after cancel");
  assert.equal(document.activeElement, pill, "focus stays right on the pill after cancel");

  // Reopen and let the chunk resolve: once SideChatSheet mounts, the pill hides.
  await act(async () => { pill.click(); });
  await settle();
  assert.equal(pill.getAttribute("aria-busy"), "true");
  pendingSheet.resolve();
  await settle();
  assert.ok(document.querySelector(".side-chat-sheet"), "SideChatSheet mounted");
  assert.equal(container.querySelector(".side-chat-pill"), null, "pill hides once SideChatSheet is ready");
});

test("cold SideChatSheet resolving while parent composer + menu is open does not steal focus from the menu", async () => {
  const pendingSheet = deferred();
  gates.sideChatSheet = { next: () => pendingSheet.promise };
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-focus": side("side-focus", { title: "Focus check", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
      "side-focus": { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  const container = await render(h(Chat, { bot, threadId: "main" }));
  const pill = container.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  assert.ok(pill);
  await act(async () => { pill.click(); });
  await settle();

  // Open parent composer's + menu and focus a menu item while SideChatSheet is still loading.
  const plusBtn = container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
  assert.ok(plusBtn, "parent composer + button rendered");
  await act(async () => { plusBtn.click(); });
  const menu = container.querySelector<HTMLElement>('[role="menu"]');
  assert.ok(menu, "parent composer + menu opened");
  const menuItem = menu.querySelector<HTMLElement>('[role="menuitem"]')!;
  assert.ok(menuItem);
  menuItem.focus();
  assert.equal(document.activeElement, menuItem);

  // Resolve SideChatSheet: embedded composer autofocus MUST NOT steal focus from the open menu.
  pendingSheet.resolve();
  await settle();
  assert.ok(document.querySelector(".side-chat-sheet"), "SideChatSheet mounted");
  assert.equal(document.activeElement, menuItem, "focus stays on the composer menu item instead of jumping to the side-chat textarea");
});

test("pre-snapshot voice-call history row is never blanked when snapshot with completed command arrives during tool-activity hold", async () => {
  const delayed = deferred();
  gates.toolActivity = { next: () => delayed.promise };
  useApp.setState({
    settings: { showToolActivity: true },
    threads: { main: shell("main") },
    threadMeta: {
      main: { voiceCalls: [{ id: "vc-1", startedAt: at, endedAt: later, durationSeconds: 12, turns: 1 }] },
    },
    threadData: {
      main: { loaded: false, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  // 1) Pre-snapshot voice call row renders immediately before threadData.loaded becomes true.
  const container = await render(h(Chat, { bot, threadId: "main" }));
  assert.ok(container.querySelectorAll(".chat-entry").length >= 1, "voice-call history row rendered before snapshot");

  // 2) Thread snapshot arrives containing a completed command while the tool chunk is still pending:
  // the already-rendered voice-call row MUST NOT disappear behind a blank paint hold.
  await act(async () => {
    useApp.setState({
      threadData: {
        main: {
          loaded: true,
          items: {
            "c-1": { id: "c-1", type: "command_execution", ordinal: 1, runId: "r-1", command: "ls", status: "completed", exitCode: 0, stdout: "ok", startedAt: at, updatedAt: at },
          },
          runs: {},
          requests: {},
          subagents: {},
        },
      },
    });
  });
  await settle();
  assert.ok(container.querySelectorAll(".chat-entry").length >= 2, "pre-rendered voice-call row stays visible alongside pending tool slot");

  delayed.resolve();
  await settle();
  assert.ok(container.querySelector('[data-tool-group="tool-group-c-1"]'), "tool group hydrates cleanly");
});

test("cold side-chat sheet does not steal focus from an active parent-chat draft", async () => {
  const pending = deferred();
  gates.sideChatSheet = { next: () => pending.promise };
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-draft": side("side-draft", { title: "Draft check", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
      "side-draft": { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  const container = await render(h(Chat, { bot, threadId: "main" }));
  const pill = container.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  assert.ok(pill);
  await act(async () => { pill.focus(); pill.click(); });
  await settle();

  const parentTa = container.querySelector<HTMLTextAreaElement>(".composer-controls textarea")!;
  assert.ok(parentTa, "parent composer textarea rendered");
  await act(async () => {
    parentTa.focus();
    parentTa.value = "parent draft";
    parentTa.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  assert.equal(document.activeElement, parentTa);

  // Resolve SideChatPanels: embedded side-chat composer MUST NOT steal focus from the parent composer.
  pending.resolve();
  await settle();
  const sheet = document.querySelector<HTMLElement>(".side-chat-sheet");
  assert.ok(sheet, "SideChatSheet mounted");
  const sideTa = sheet.querySelector<HTMLTextAreaElement>(".composer-controls textarea")!;
  assert.ok(sideTa, "embedded side-chat composer rendered");
  assert.equal(document.activeElement, parentTa, "focus stays in the parent composer when the user started drafting while the sheet loaded");
  assert.notEqual(document.activeElement, sideTa);
});

test("untouched cold side-chat open still moves focus into the side-chat composer once loaded", async () => {
  const pending = deferred();
  gates.sideChatSheet = { next: () => pending.promise };
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-clean": side("side-clean", { title: "Clean open", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
      "side-clean": { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  const container = await render(h(Chat, { bot, threadId: "main" }));
  const pill = container.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  assert.ok(pill);
  await act(async () => { pill.focus(); pill.click(); });
  await settle();

  pending.resolve();
  await settle();
  const sheet = document.querySelector<HTMLElement>(".side-chat-sheet");
  assert.ok(sheet, "SideChatSheet mounted on untouched cold open");
  const sideTa = sheet.querySelector<HTMLTextAreaElement>(".composer-controls textarea")!;
  assert.ok(sideTa);
  assert.equal(document.activeElement, sideTa, "untouched cold open still moves focus into the side-chat composer");
});

test("cold side-chat open still hands focus to the side-chat composer when focus returns to the disappearing pill", async () => {
  const pending = deferred();
  gates.sideChatSheet = { next: () => pending.promise };
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-return": side("side-return", { title: "Return focus", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
      "side-return": { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  const container = await render(h(Chat, { bot, threadId: "main" }));
  const pill = container.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  assert.ok(pill);
  await act(async () => { pill.focus(); pill.click(); });
  await settle();

  // Move focus away to the parent composer (and even simulate a modal opening/closing), then return focus to the pill.
  const parentTa = container.querySelector<HTMLTextAreaElement>(".composer-controls textarea")!;
  await act(async () => { parentTa.focus(); });
  assert.equal(document.activeElement, parentTa);
  await act(async () => { pill.focus(); });
  assert.equal(document.activeElement, pill);

  // When SideChatSheet mounts and removes the pill, focus must hand off to the embedded composer rather than document.body.
  pending.resolve();
  await settle();
  const sheet = document.querySelector<HTMLElement>(".side-chat-sheet");
  assert.ok(sheet, "SideChatSheet mounted");
  const sideTa = sheet.querySelector<HTMLTextAreaElement>(".composer-controls textarea")!;
  assert.ok(sideTa);
  assert.equal(document.activeElement, sideTa, "focus hands off from the disappearing pill to the side-chat composer");
});

test("closing a modal after a cold side-chat sheet mounts hands focus to the side-chat composer when the modal's pill target disappeared, while keeping restored focus on a connected parent composer", async () => {
  // 1) Modal opened from the focused unread pill while SideChatSheet is loading:
  // sheet mounts under the modal (removing the pill), then modal closes -> focus lands in side-chat composer, not body.
  const pending1 = deferred();
  gates.sideChatSheet = { next: () => pending1.promise };
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-modal-pill": side("side-modal-pill", { title: "Modal pill", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
      "side-modal-pill": { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  function Harness() {
    const dialog = useApp((s) => s.dialog);
    return h(
      "div",
      null,
      h(Chat, { bot, threadId: "main" }),
      dialog === "shortcuts" ? h(Modal, { title: "Keyboard shortcuts", onClose: () => useApp.setState({ dialog: null }) }, h("button", { type: "button" }, "Shortcut")) : null,
    );
  }

  const container = await render(h(Harness));
  const pill = container.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  assert.ok(pill);
  await act(async () => { pill.focus(); pill.click(); });
  await settle();
  assert.equal(document.activeElement, pill);

  // Open Keyboard Shortcuts while the sheet chunk is still pending (Modal captures pill as previousFocus).
  await act(async () => { useApp.setState({ dialog: "shortcuts" }); });
  await settle();
  assert.ok(document.querySelector("[data-bot-modal]"), "Keyboard Shortcuts modal mounted");

  // Resolve SideChatSheet while covered by the modal: pill unmounts, modal keeps focus.
  pending1.resolve();
  await settle();
  const sheet = document.querySelector<HTMLElement>(".side-chat-sheet");
  assert.ok(sheet, "SideChatSheet mounted behind modal");
  assert.equal(pill.isConnected, false, "pill unmounted once SideChatSheet mounted");

  // Close the modal: its saved pill target is disconnected, so focus hands off to the side-chat composer.
  await act(async () => { useApp.setState({ dialog: null }); });
  await settle();
  const sideTa = sheet.querySelector<HTMLTextAreaElement>(".composer-controls textarea")!;
  assert.ok(sideTa);
  assert.equal(document.activeElement, sideTa, "focus hands off to side-chat composer instead of falling to document.body");
});

test("closing a modal opened from the parent composer while a cold side-chat sheet mounts preserves restored focus in the parent composer", async () => {
  const pending = deferred();
  gates.sideChatSheet = { next: () => pending.promise };
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-modal-parent": side("side-modal-parent", { title: "Modal parent", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
      "side-modal-parent": { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  function Harness() {
    const dialog = useApp((s) => s.dialog);
    return h(
      "div",
      null,
      h(Chat, { bot, threadId: "main" }),
      dialog === "shortcuts" ? h(Modal, { title: "Keyboard shortcuts", onClose: () => useApp.setState({ dialog: null }) }, h("button", { type: "button" }, "Shortcut")) : null,
    );
  }

  const container = await render(h(Harness));
  const pill = container.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  await act(async () => { pill.focus(); pill.click(); });
  await settle();

  // Move focus to parent composer, then open Keyboard Shortcuts (Modal captures parentTa as previousFocus).
  const parentTa = container.querySelector<HTMLTextAreaElement>(".composer-controls textarea")!;
  await act(async () => { parentTa.focus(); });
  assert.equal(document.activeElement, parentTa);
  await act(async () => { useApp.setState({ dialog: "shortcuts" }); });
  await settle();

  // Sheet mounts behind modal, then modal closes and restores focus to parentTa.
  pending.resolve();
  await settle();
  await act(async () => { useApp.setState({ dialog: null }); });
  await settle();
  assert.equal(document.activeElement, parentTa, "restored focus stays in the parent composer instead of jumping to the side-chat sheet");
});

test("closing a mounted side-chat sheet with Escape disarms an armed parent double-Escape Stop", async () => {
  let stops = 0;
  function ArmedParent() {
    useDoubleEsc(true, () => { stops += 1; }, true);
    return h(Chat, { bot, threadId: "main" });
  }
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-esc": side("side-esc", { title: "Esc sheet", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
      "side-esc": { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  const container = await render(h(ArmedParent));
  const pill = container.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  assert.ok(pill);

  // 1) Press Escape on the running parent chat to arm double-Escape Stop.
  await act(async () => {
    pill.focus();
    pill.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  assert.equal(stops, 0, "first Escape only arms Stop");

  // 2) Open the cached side chat, then press Escape to close the mounted sheet.
  await act(async () => { pill.click(); });
  await settle();
  assert.ok(document.querySelector(".side-chat-sheet"), "SideChatSheet mounted");
  await act(async () => {
    document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  assert.equal(document.querySelector(".side-chat-sheet"), null, "Escape closed the mounted side-chat sheet");
  assert.equal(stops, 0, "closing the sheet did not trigger parent Stop");

  // 3) Press Escape once more within the 1-second window: parent Stop must be disarmed, so this only re-arms it.
  await act(async () => {
    document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  assert.equal(stops, 0, "second Escape after closing the sheet must NOT stop the parent run");
});

test("Escape during IME composition does not cancel a loading side-chat sheet", async () => {
  const pending = deferred();
  gates.sideChatSheet = { next: () => pending.promise };
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-ime": side("side-ime", { title: "IME check", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
      "side-ime": { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  const container = await render(h(Chat, { bot, threadId: "main" }));
  const pill = container.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  await act(async () => { pill.focus(); pill.click(); });
  await settle();
  assert.equal(useApp.getState().sideChat?.threadId, "side-ime");

  const parentTa = container.querySelector<HTMLTextAreaElement>(".composer-controls textarea")!;
  await act(async () => {
    parentTa.focus();
    parentTa.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }));
  });
  await settle();
  assert.equal(useApp.getState().sideChat?.threadId, "side-ime", "composing Escape must not cancel the pending side chat");

  pending.resolve();
  await settle();
  assert.ok(document.querySelector(".side-chat-sheet"), "SideChatSheet still mounts after composing Escape");
});

test("opening and closing Keyboard Shortcuts from a mounted SideChatsPopover preserves the popover and restores focus to its row", async () => {
  useApp.setState({
    dialog: null,
    threads: {
      main: shell("main"),
      "side-pop": side("side-pop", { title: "Popover row", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
      "side-pop": { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  function Harness() {
    const dialog = useApp((s) => s.dialog);
    return h(
      "div",
      null,
      h(SideChatsButton, { bot, threadId: "main" }),
      dialog === "shortcuts" ? h(Modal, { title: "Keyboard shortcuts", onClose: () => useApp.setState({ dialog: null }) }, h("button", { type: "button" }, "Shortcut")) : null,
    );
  }

  const container = await render(h(Harness));
  const trigger = container.querySelector<HTMLButtonElement>(".side-chats-trigger")!;
  await act(async () => { trigger.click(); });
  await settle();

  const row = document.querySelector<HTMLButtonElement>(".side-chat-row")!;
  assert.ok(row, "mounted SideChatsPopover row rendered");
  await act(async () => { row.focus(); });
  assert.equal(document.activeElement, row);

  // Open Keyboard Shortcuts while the row is focused, then close via the dialog's Close button.
  await act(async () => { useApp.setState({ dialog: "shortcuts" }); });
  await settle();
  const closeBtn = document.querySelector<HTMLButtonElement>(".bot-modal-dismiss")!;
  assert.ok(closeBtn, "Keyboard Shortcuts Close button rendered");
  await act(async () => { closeBtn.focus(); closeBtn.click(); });
  await settle();

  assert.equal(row.isConnected, true, "mounted popover stays connected across the Keyboard Shortcuts dialog");
  assert.equal(document.activeElement, row, "focus returns to the focused popover row instead of document.body");
});

test("legacy IME Escape (keyCode 229, isComposing false) neither cancels a loading side chat nor stops a running parent", async () => {
  const pending = deferred();
  gates.sideChatSheet = { next: () => pending.promise };
  let stops = 0;
  function RunningParent() {
    useDoubleEsc(true, () => { stops += 1; }, true);
    return h(Chat, { bot, threadId: "main" });
  }
  useApp.setState({
    threads: {
      main: shell("main"),
      "side-ime-229": side("side-ime-229", { title: "IME 229", latestRunCompletedAt: later }),
    },
    threadData: {
      main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
      "side-ime-229": { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} },
    },
  });

  const container = await render(h(RunningParent));
  const pill = container.querySelector<HTMLButtonElement>(".side-chat-pill")!;
  await act(async () => { pill.focus(); pill.click(); });
  await settle();

  const parentTa = container.querySelector<HTMLTextAreaElement>(".composer-controls textarea")!;
  await act(async () => {
    parentTa.focus();
    for (let i = 0; i < 2; i += 1) {
      const ev = new window.KeyboardEvent("keydown", { key: "Escape", isComposing: false, bubbles: true, cancelable: true });
      Object.defineProperty(ev, "keyCode", { value: 229 });
      parentTa.dispatchEvent(ev);
    }
  });
  await settle();
  assert.equal(stops, 0, "legacy IME keyCode 229 Escape must never arm or invoke parent Stop");
  assert.equal(useApp.getState().sideChat?.threadId, "side-ime-229", "pending side chat remains open");
  pending.resolve();
  await settle();
});

test("Export as Markdown during the 150ms tool-activity first-paint hold still exports the loaded conversation", async () => {
  const delayed = deferred();
  gates.toolActivity = { next: () => delayed.promise };
  useApp.setState({
    settings: { showToolActivity: true },
    threads: { main: shell("main") },
    threadData: {
      main: {
        loaded: true,
        items: {
          "u-1": { id: "u-1", type: "user_message", ordinal: 1, runId: "r-1", text: "Export me please", createdAt: at, updatedAt: at },
          "c-1": { id: "c-1", type: "command_execution", ordinal: 2, runId: "r-1", command: "ls", status: "completed", exitCode: 0, stdout: "ok", startedAt: at, updatedAt: at },
          "b-1": { id: "b-1", type: "assistant_message", ordinal: 3, runId: "r-1", text: "Here is the full reply", createdAt: later, updatedAt: later },
        },
        runs: {},
        requests: {},
        subagents: {},
      },
    },
  });

  const exportedBlobs: Blob[] = [];
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = (blob: Blob) => { exportedBlobs.push(blob); return "blob:markdown-test"; };
  URL.revokeObjectURL = () => {};
  try {
    const container = await render(h(Chat, { bot, threadId: "main" }));
    // Confirm we are inside the initial 150ms first-paint hold (transcript rows are still held).
    assert.equal(container.querySelectorAll(".chat-entry").length, 0, "transcript is inside initial paint hold");

    const actionsBtn = container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    assert.ok(actionsBtn, "ChatActions trigger rendered");
    await act(async () => { actionsBtn.click(); });
    await settle();

    const exportItem = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((el) => /markdown/i.test(el.textContent ?? ""));
    assert.ok(exportItem, "Export as Markdown menu item rendered");
    await act(async () => { exportItem.click(); });
    await settle();

    assert.equal(exportedBlobs.length, 1, "Markdown export triggered a Blob download");
    const markdown = await exportedBlobs[0].text();
    assert.match(markdown, /Export me please/, "exported Markdown includes the loaded user message");
    assert.match(markdown, /Here is the full reply/, "exported Markdown includes the loaded assistant reply");
  } finally {
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    delayed.resolve();
    await settle();
  }
});

test("retrying the failover ModelPicker restores focus to Retry on repeat failure, moves focus to the trigger on recovery, and respects focus moved elsewhere", async () => {
  mock.method(api, "failoverBot", async () => {
    throw Object.assign(new Error("Choose a model"), {
      code: "MODEL_SELECTION_REQUIRED",
      targetEnvironmentId: "remote-1",
      targetLabel: "Studio",
    });
  });
  let attempt = 0;
  const thirdAttempt = deferred();
  gates.modelPicker = {
    next: () => {
      attempt += 1;
      if (attempt <= 2) return Promise.reject(new Error("offline chunk"));
      return thirdAttempt.promise;
    },
  };
  useApp.setState({
    machines: [
      { environmentId: "local", label: "Mac", local: true, status: "offline", route: "local" },
      { environmentId: "remote-1", label: "Studio", local: false, status: "online", route: "direct" },
    ],
  });

  const container = await render(h(
    "div",
    null,
    h(ChatBanners, { bot, threadId: "main", data: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} }, isChild: false, offline: false }),
    h("button", { id: "outside-control", type: "button" }, "Elsewhere"),
  ));
  const continueBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Continue on Studio"))!;
  await act(async () => { continueBtn.click(); });
  await settle();

  // 1) First retry fails again -> focus restores to the new Retry button instead of document.body.
  const retry1 = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Retry")!;
  assert.ok(retry1);
  await act(async () => { retry1.focus(); retry1.click(); });
  await settle();
  const retry2 = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Retry")!;
  assert.ok(retry2);
  assert.equal(document.activeElement, retry2, "repeat retry failure restores focus to Retry");

  // 2) Second retry succeeds while user waits -> focus moves to the ModelPicker trigger button.
  await act(async () => { retry2.focus(); retry2.click(); });
  await settle();
  thirdAttempt.resolve();
  await settle();
  const trigger = container.querySelector<HTMLButtonElement>(".model-trigger")!;
  assert.ok(trigger, "ModelPicker trigger rendered on recovery");
  assert.equal(document.activeElement, trigger, "successful retry moves focus to the ModelPicker trigger");

  // 3) If the user moves focus elsewhere while retry is pending, settling must not steal focus.
  const pendingRetry = deferred();
  let phase2 = 0;
  gates.modelPicker = {
    next: () => {
      phase2 += 1;
      return phase2 === 1 ? Promise.reject(new Error("offline chunk")) : pendingRetry.promise;
    },
  };
  for (const r of (globalThis as any).__optionalViewResets ?? []) r();
  const cancelBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Cancel")!;
  await act(async () => { cancelBtn.click(); });
  await act(async () => { continueBtn.click(); });
  await settle();
  const retry3 = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Retry")!;
  assert.ok(retry3);
  await act(async () => { retry3.focus(); retry3.click(); });
  await settle();

  const outside = container.querySelector<HTMLButtonElement>("#outside-control")!;
  await act(async () => { outside.focus(); });
  assert.equal(document.activeElement, outside);
  pendingRetry.resolve();
  await settle();
  assert.ok(container.querySelector(".model-trigger"));
  assert.equal(document.activeElement, outside, "retry recovery does not steal focus moved elsewhere while loading");
});

test("retrying the failover ModelPicker while Keyboard Shortcuts opens defers focus handoff until the dialog closes", async () => {
  mock.method(api, "failoverBot", async () => {
    throw Object.assign(new Error("Choose a model"), {
      code: "MODEL_SELECTION_REQUIRED",
      targetEnvironmentId: "remote-1",
      targetLabel: "Studio",
    });
  });
  let attempt = 0;
  const secondAttempt = deferred();
  gates.modelPicker = {
    next: () => {
      attempt += 1;
      return attempt === 1 ? Promise.reject(new Error("offline chunk")) : secondAttempt.promise;
    },
  };
  useApp.setState({
    dialog: null,
    machines: [
      { environmentId: "local", label: "Mac", local: true, status: "offline", route: "local" },
      { environmentId: "remote-1", label: "Studio", local: false, status: "online", route: "direct" },
    ],
  });

  function Harness() {
    const dialog = useApp((s) => s.dialog);
    return h(
      "div",
      null,
      h(ChatBanners, { bot, threadId: "main", data: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} }, isChild: false, offline: false }),
      dialog === "shortcuts" ? h(Modal, { title: "Keyboard shortcuts", onClose: () => useApp.setState({ dialog: null }) }, h("button", { type: "button" }, "Shortcut")) : null,
    );
  }

  const container = await render(h(Harness));
  const continueBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Continue on Studio"))!;
  await act(async () => { continueBtn.click(); });
  await settle();

  // Focus Retry and activate it, then open Keyboard Shortcuts while the picker chunk is loading.
  const retryBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Retry")!;
  assert.ok(retryBtn);
  await act(async () => { retryBtn.focus(); retryBtn.click(); });
  await settle();
  await act(async () => { useApp.setState({ dialog: "shortcuts" }); });
  await settle();
  assert.ok(document.querySelector("[data-bot-modal]"), "Keyboard Shortcuts mounted");

  // Resolve ModelPicker while covered by Keyboard Shortcuts, then close Keyboard Shortcuts.
  secondAttempt.resolve();
  await settle();
  const trigger = container.querySelector<HTMLButtonElement>(".model-trigger")!;
  assert.ok(trigger, "ModelPicker mounted behind dialog");
  assert.notEqual(document.activeElement, trigger, "picker does not steal focus while dialog is open");

  await act(async () => { useApp.setState({ dialog: null }); });
  await settle();
  assert.equal(document.activeElement, trigger, "focus hands off to ModelPicker trigger once Keyboard Shortcuts closes");
});

test("#555: an exchange never opens with the Bot itself or another record holding its chat", () => {
  const before = useApp.getState();
  try {
    const copy = { ...bot, slug: "roka-copy", name: "Roka copy" };
    const peer = { ...bot, slug: "ada", name: "Ada", mainThreadId: "ada-main" };
    const remoteCopy = { ...bot, slug: "roka-mac", name: "Roka on Mac", environmentId: "env-mac" };
    useApp.setState({ bots: { roka: bot, "roka-copy": copy, ada: peer, "roka-mac": remoteCopy }, historicalBots: {}, selected: "roka", exchangeBotSlug: null });
    openExchange("roka");
    assert.equal(useApp.getState().exchangeBotSlug, null, "not with itself");
    openExchange("roka-copy");
    assert.equal(useApp.getState().exchangeBotSlug, null, "not with a record that holds its own chat");
    openExchange("roka-mac");
    assert.equal(useApp.getState().exchangeBotSlug, "roka-mac", "the same thread id on another machine is another chat");
    openExchange("ada");
    assert.equal(useApp.getState().exchangeBotSlug, "ada");
  } finally {
    useApp.setState({ bots: before.bots, historicalBots: before.historicalBots, selected: before.selected, exchangeBotSlug: before.exchangeBotSlug });
  }
});

test("#555: an open exchange whose other Bot record comes to hold this chat closes, so the chat isn't covered", async () => {
  const peer = { ...bot, slug: "ada", name: "Ada", mainThreadId: "ada-main" };
  useApp.setState({
    bots: { roka: bot, ada: peer }, historicalBots: {}, selected: "roka", exchangeBotSlug: "ada",
    threads: { main: shell("main") }, threadData: { main: { loaded: true, items: {}, runs: {}, requests: {}, subagents: {} } },
  });
  await render(h(Chat, { bot, threadId: "main" }));
  await settle();
  assert.equal(useApp.getState().exchangeBotSlug, "ada", "a real peer stays open");
  // Bot metadata refreshes: Ada's record now names Roka's own chat.
  await act(async () => { useApp.setState({ bots: { roka: bot, ada: { ...peer, mainThreadId: "main" } } }); });
  await settle();
  assert.equal(useApp.getState().exchangeBotSlug, null);
});
