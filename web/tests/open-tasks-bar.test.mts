import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
};

const window = domWindow(new Window({ url: "http://open-tasks.test" }));
for (const key of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "localStorage",
  "requestAnimationFrame",
  "cancelAnimationFrame",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  root: webRoot,
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "open-tasks-bar-tests",
      resolveId: (id) => (id.endsWith("virtual:open-tasks-bar") ? "\0open-tasks-bar" : undefined),
      load: (id) =>
        id === "\0open-tasks-bar"
          ? `export { createElement, act, StrictMode } from 'react';
             export { createRoot } from 'react-dom/client';
             export { I18nProvider } from ${JSON.stringify(src + "i18n/index.tsx")};
             export { default as esCatalog } from ${JSON.stringify(join(webRoot, "../shared/i18n/locales/es.mts"))};
             export { clearOutbox, discardOutboxMessage, flushOutbox, queueOutboxMessage } from ${JSON.stringify(src + "lib/outbox.ts")};
             export { OpenTasksBar, buildResumePrompt, openTasksSaveSignature } from ${JSON.stringify(src + "components/OpenTasksBar.tsx")};`
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: {
    ssr: "virtual:open-tasks-bar",
    write: false,
    rollupOptions: { output: { codeSplitting: false } },
  },
});

const temp = await mkdtemp(join(tmpdir(), "bot-open-tasks-bar-tests-"));
const file = join(temp, "test.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, StrictMode, createRoot, I18nProvider, esCatalog, clearOutbox, discardOutboxMessage, flushOutbox, queueOutboxMessage, OpenTasksBar, buildResumePrompt, openTasksSaveSignature } = await import(
  pathToFileURL(file).href
);

after(async () => {
  for (const c of channels) {
    c.port1.close();
    c.port2.close();
  }
  await window.happyDOM.close();
  await rm(temp, { recursive: true, force: true });
});

type MockTask = {
  id: string;
  title: string;
  status: "active" | "paused" | "done" | "cancelled";
  lastVerified?: string;
  nextStep?: string;
  createdAt: string;
  updatedAt: string;
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let root: ReturnType<typeof createRoot>;
let host: HTMLElement;
let serverTasks: MockTask[];
let requests: Array<{ url: string; method: string; body?: unknown }>;
let events: string[];
let resumed: Array<{ prompt: string; taskId: string; messageId: string }>;
let notices: string[];
let onResumeImpl: (prompt: string, task: MockTask, messageId: string) => Promise<"delivered" | "queued" | void>;
let getInterceptor: ((url: string, init: RequestInit) => Promise<Response> | null) | null;
let patchInterceptor: ((id: string, body: Record<string, unknown> | undefined) => Promise<Response> | null) | null;

const samplePaused: MockTask = {
  id: "migrate-auth",
  title: "Migrate OAuth callback",
  status: "paused",
  lastVerified: "Updated staging env vars",
  nextStep: "Run callback integration suite",
  createdAt: "2026-12-15T09:00:00.000Z",
  updatedAt: "2026-12-15T09:30:00.000Z",
};

const sampleActive: MockTask = {
  id: "draft-notes",
  title: "Draft changelog",
  status: "active",
  lastVerified: "Collected merged PRs",
  nextStep: "Group highlights by area",
  createdAt: "2026-12-15T09:40:00.000Z",
  updatedAt: "2026-12-15T09:45:00.000Z",
};

beforeEach(() => {
  clearOutbox();
  serverTasks = [];
  requests = [];
  events = [];
  resumed = [];
  notices = [];
  getInterceptor = null;
  patchInterceptor = null;
  onResumeImpl = async (prompt, task, messageId) => {
    events.push(`send:${task.id}`);
    resumed.push({ prompt, taskId: task.id, messageId });
  };
  globalThis.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, body });

    if (url === "/api/bots/atlas/open-tasks" && method === "GET") {
      if (getInterceptor) {
        const custom = getInterceptor(url, init);
        if (custom) return custom;
      }
      return json({ tasks: serverTasks.filter((t) => t.status === "active" || t.status === "paused") });
    }
    const patchMatch = /^\/api\/bots\/atlas\/open-tasks\/([^/]+)$/u.exec(url);
    if (patchMatch && method === "PATCH") {
      const id = decodeURIComponent(patchMatch[1]!);
      events.push(`patch:${id}:${body?.status ?? ""}`);
      if (patchInterceptor) {
        const custom = patchInterceptor(id, body);
        if (custom) return custom;
      }
      const index = serverTasks.findIndex((t) => t.id === id);
      if (index === -1) return json({ error: "Task not found" }, 404);
      if (body?.expectedUpdatedAt && serverTasks[index]!.updatedAt !== body.expectedUpdatedAt) {
        return json({ code: "stale_task", error: "Task was updated more recently." }, 409);
      }
      const { expectedUpdatedAt: _expected, ...patchFields } = body ?? {};
      const updated: MockTask = { ...serverTasks[index]!, ...patchFields, updatedAt: "2026-12-15T10:00:00.000Z" };
      serverTasks = serverTasks.map((t, i) => (i === index ? updated : t));
      return json({ task: updated, tasks: serverTasks.filter((t) => t.status === "active" || t.status === "paused") });
    }
    return json({ error: "not found" }, 404);
  };
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

const render = async (
  props: Partial<{ botSlug: string; working: boolean; offline: boolean; queued: boolean; saveSignal: string }> = {},
  options?: { i18n?: { locale: string; catalog: Record<string, string> }; strict?: boolean },
) =>
  act(async () => {
    const bar = h(OpenTasksBar, {
      botSlug: "atlas",
      working: false,
      offline: false,
      queued: false,
      saveSignal: "",
      onResume: (prompt: string, task: MockTask, messageId: string) => onResumeImpl(prompt, task, messageId),
      onNotify: (msg: string) => notices.push(msg),
      ...props,
    });
    const wrappedI18n = options?.i18n
      ? h(
          I18nProvider,
          {
            initialLocale: options.i18n.locale,
            loaders: { [options.i18n.locale]: async () => ({ default: options.i18n!.catalog }) },
            persist: false,
            syncDocument: false,
          },
          bar,
        )
      : bar;
    root.render(options?.strict ? h(StrictMode, null, wrappedI18n) : wrappedI18n);
  });

const buttons = (label: string) =>
  [...host.querySelectorAll("button")].filter((el) => el.textContent?.trim() === label);

test("renders nothing when the Bot has no open tasks", async () => {
  serverTasks = [];
  await render({ working: false });
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null);
  assert.equal(host.textContent?.trim(), "");
});

test("loads tasks reliably under React Strict Mode even after initial mount cleanup aborts the first GET", async () => {
  serverTasks = [samplePaused];
  let abortedCount = 0;
  let completedCount = 0;
  getInterceptor = (_url, init) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init.signal;
      const finish = () => {
        if (signal?.aborted) {
          abortedCount += 1;
          reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          return;
        }
        completedCount += 1;
        resolve(json({ tasks: serverTasks }));
      };
      if (signal) {
        signal.addEventListener("abort", () => {
          abortedCount += 1;
          reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
        });
      }
      queueMicrotask(finish);
    });

  await render({ working: false }, { strict: true });

  assert.ok(abortedCount >= 1, "Strict Mode cleanup should abort mount 1's in-flight GET");
  assert.ok(completedCount >= 1, "remount effect must still issue and complete the initial GET");
  assert.ok(host.querySelector("[data-open-tasks-bar]"), "OpenTasksBar must render tasks under Strict Mode");
  assert.match(host.textContent ?? "", /Migrate OAuth callback/);
});

test("does not refetch when a turn starts, collapses while working, and refreshes + expands when the turn finishes", async () => {
  serverTasks = [samplePaused];
  await render({ working: false });
  assert.equal(requests.filter((r) => r.method === "GET").length, 1);
  assert.equal(host.querySelector("[data-open-tasks-bar]")?.getAttribute("data-open-tasks-bar"), "expanded");

  // Starting a turn (!working -> working) collapses cleanly without an extra GET
  await render({ working: true });
  assert.equal(requests.filter((r) => r.method === "GET").length, 1);
  assert.equal(host.querySelector("[data-open-tasks-bar]")?.getAttribute("data-open-tasks-bar"), "collapsed");
  assert.match(host.textContent ?? "", /Migrate OAuth callback/);
  assert.equal(buttons("Resume").length, 0);

  // Turn finishes (working -> !working) -> refreshes and expands automatically
  await render({ working: false });
  assert.equal(requests.filter((r) => r.method === "GET").length, 2);
  assert.equal(host.querySelector("[data-open-tasks-bar]")?.getAttribute("data-open-tasks-bar"), "expanded");
  assert.match(host.textContent ?? "", /Paused/);
  assert.match(host.textContent ?? "", /Updated staging env vars/);
  assert.match(host.textContent ?? "", /Run callback integration suite/);
  assert.equal(buttons("Resume").length, 1);
  assert.equal(buttons("Done").length, 1);
  assert.equal(buttons("Dismiss").length, 1);
});

test("refreshes when open_tasks_save completes in transcript (saveSignal changes)", async () => {
  serverTasks = [];
  await render({ working: false, saveSignal: "" });
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null);

  serverTasks = [samplePaused];
  await render({ working: false, saveSignal: "item-1:2026-12-15T09:30:00.000Z" });
  assert.ok(host.querySelector("[data-open-tasks-bar]"));
  assert.match(host.textContent ?? "", /Migrate OAuth callback/);

  const sig = openTasksSaveSignature([
    { id: "a", toolName: "mcp__bot__open_tasks_save", status: "running", completedAt: null, updatedAt: "t1" },
    { id: "b", toolName: "mcp__bot__open_tasks_save", status: "completed", completedAt: "t2", updatedAt: "t2" },
    { id: "c", toolName: "mcp__bot__open_tasks_list", status: "completed", completedAt: "t3", updatedAt: "t3" },
  ]);
  assert.equal(sig, "b:t2");
});

test("Resume pre-checks fresh status, reuses messageId on send retry, and skips re-sending if chat succeeded but PATCH failed", async () => {
  serverTasks = [samplePaused];
  await render({ working: false });

  // 1. First attempt fails during chat send -> no PATCH, task stays paused, error shown
  const seenIds: string[] = [];
  onResumeImpl = async (_prompt, _task, messageId) => {
    seenIds.push(messageId);
    throw new Error("Gateway timeout");
  };
  await act(async () => {
    buttons("Resume")[0]!.click();
  });

  assert.equal(requests.filter((r) => r.method === "PATCH").length, 0, "must not flip task active when send fails");
  assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /Gateway timeout/);
  assert.match(host.textContent ?? "", /Paused/);

  // 2. Second attempt: chat send SUCCEEDS with same messageId, but PATCH fails (500) -> receipt kept with delivered: true!
  onResumeImpl = async (prompt, task, messageId) => {
    seenIds.push(messageId);
    events.push(`send:${task.id}`);
    resumed.push({ prompt, taskId: task.id, messageId });
  };
  patchInterceptor = () => Promise.resolve(json({ error: "Temporary storage glitch" }, 500));
  await act(async () => {
    buttons("Resume")[0]!.click();
  });

  assert.equal(seenIds.length, 2);
  assert.equal(seenIds[0], seenIds[1], "retry after send failure must reuse exact same idempotency messageId");
  assert.equal(resumed.length, 1);
  assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /Temporary storage glitch/);
  assert.match(host.textContent ?? "", /Paused/);

  // 3. Before retrying PATCH, a background GET refreshes the task -> receipt keyed by task.id MUST still skip re-sending!
  //    And PATCH sends pre-dispatch expectedUpdatedAt: when server has NOT changed updatedAt, PATCH succeeds.
  await render({ working: false, saveSignal: "item-refresh-before-retry:t9" });

  patchInterceptor = null;
  await act(async () => {
    buttons("Resume")[0]!.click();
  });

  assert.equal(resumed.length, 1, "must NOT double-send chat prompt when delivery receipt is already marked delivered");
  assert.deepEqual(events, ["send:migrate-auth", "patch:migrate-auth:active", "patch:migrate-auth:active"]);
  assert.equal(
    (requests.filter((r) => r.method === "PATCH").at(-1)?.body as { expectedUpdatedAt?: string } | undefined)?.expectedUpdatedAt,
    samplePaused.updatedAt,
  );
  assert.equal(resumed[0]?.prompt, buildResumePrompt(samplePaused));
  assert.match(host.textContent ?? "", /In progress/);
});

test("Resume passes pre-dispatch expectedUpdatedAt so a newer pause saved after dispatch is never overwritten", async () => {
  serverTasks = [samplePaused];
  await render({ working: false });

  // During chat dispatch, the Bot saves a newer paused checkpoint (advancing updatedAt)
  onResumeImpl = async (prompt, task, messageId) => {
    resumed.push({ prompt, taskId: task.id, messageId });
    serverTasks = [{ ...samplePaused, status: "paused", nextStep: "Newer pause saved after dispatch", updatedAt: "2026-12-15T10:05:00.000Z" }];
  };

  await act(async () => {
    buttons("Resume")[0]!.click();
  });

  // Server returned 409 stale_task because updatedAt changed -> UI refreshed and preserved newer pause!
  assert.equal(serverTasks[0]?.status, "paused");
  assert.match(host.textContent ?? "", /Newer pause saved after dispatch/);
  assert.match(host.textContent ?? "", /Paused/);
});

test("Resume handles outbox-queued prompts: completes PATCH automatically on delivery and drops receipt on failure/discard", async () => {
  serverTasks = [samplePaused];
  await render({ working: false });

  // Case A: sendMessage queues the prompt locally in outbox -> stays paused, then flushOutbox delivers -> auto PATCHes to active!
  onResumeImpl = async (prompt, task, messageId) => {
    queueOutboxMessage({ id: messageId, threadId: "thread-1", text: prompt, attachments: [], fresh: false });
    resumed.push({ prompt, taskId: task.id, messageId });
  };
  await act(async () => {
    buttons("Resume")[0]!.click();
  });

  assert.equal(resumed.length, 1);
  assert.equal(requests.filter((r) => r.method === "PATCH").length, 0, "must not flip task active while prompt is still queued");
  assert.match(host.textContent ?? "", /Paused/);
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /Migrate OAuth callback.*queued/u);

  // Now outbox flushes and delivers the queued message -> OpenTasksBar auto-completes PATCH to active!
  await act(async () => {
    await flushOutbox(async () => {}, () => true, "thread-1");
    await Promise.resolve();
  });
  assert.equal(requests.filter((r) => r.method === "PATCH").length, 1, "must automatically PATCH active once outbox delivers");
  assert.match(host.textContent ?? "", /In progress/);

  // Case B: queued prompt transiently fails in outbox -> stays paused, then Retry succeeds -> STILL settles PATCH to active!
  clearOutbox();
  notices = [];
  serverTasks = [{ ...samplePaused, status: "paused", updatedAt: "2026-12-15T10:10:00.000Z" }];
  await render({ working: false, saveSignal: "item-reset-queued-fail:t10" });
  const patchesBeforeFail = requests.filter((r) => r.method === "PATCH").length;
  await act(async () => {
    buttons("Resume")[0]!.click();
  });
  // First flush fails transiently -> must NOT flip task active yet
  await act(async () => {
    await flushOutbox(async () => { throw new Error("Still unreachable"); }, () => true, "thread-1");
    await Promise.resolve();
  });
  assert.equal(requests.filter((r) => r.method === "PATCH").length, patchesBeforeFail, "failed outbox message must not flip task active");
  assert.match(host.textContent ?? "", /Paused/);

  // User retries outbox flush -> succeeds -> settlement was kept alive and now completes PATCH to active!
  await act(async () => {
    await flushOutbox(async () => {}, () => true, "thread-1");
    await Promise.resolve();
  });
  assert.equal(requests.filter((r) => r.method === "PATCH").length, patchesBeforeFail + 1, "retrying a failed outbox message must still settle PATCH to active");
  assert.match(host.textContent ?? "", /In progress/);

  // Case C: queued prompt survives Bot switch / unmount -> outbox delivery STILL completes PATCH for original Bot!
  clearOutbox();
  notices = [];
  serverTasks = [{ ...samplePaused, status: "paused", updatedAt: "2026-12-15T10:15:00.000Z" }];
  await render({ working: false, saveSignal: "item-reset-switch:t11" });
  const patchesBeforeSwitch = requests.filter((r) => r.method === "PATCH").length;
  await act(async () => {
    buttons("Resume")[0]!.click();
  });
  // Switch to another Bot before outbox drains
  await render({ botSlug: "beta", working: false });
  await act(async () => {
    await flushOutbox(async () => {}, () => true, "thread-1");
    await Promise.resolve();
  });
  assert.equal(requests.filter((r) => r.method === "PATCH").length, patchesBeforeSwitch + 1, "queued Resume must still PATCH original Bot after Bot switch");
  assert.equal(requests.filter((r) => r.method === "PATCH").at(-1)?.url, "/api/bots/atlas/open-tasks/migrate-auth");
  assert.equal(serverTasks[0]?.status, "active");

  // Case D: queued prompt is explicitly discarded by user -> drops settlement, does NOT PATCH
  clearOutbox();
  notices = [];
  serverTasks = [{ ...samplePaused, status: "paused", updatedAt: "2026-12-15T10:20:00.000Z" }];
  await render({ botSlug: "atlas", working: false });
  const patchesBeforeDiscard = requests.filter((r) => r.method === "PATCH").length;
  let queuedId = "";
  onResumeImpl = async (prompt, task, messageId) => {
    queuedId = messageId;
    queueOutboxMessage({ id: messageId, threadId: "thread-1", text: prompt, attachments: [], fresh: false });
    resumed.push({ prompt, taskId: task.id, messageId });
  };
  await act(async () => {
    buttons("Resume")[0]!.click();
  });
  await act(async () => {
    discardOutboxMessage(queuedId);
    await Promise.resolve();
  });
  assert.equal(requests.filter((r) => r.method === "PATCH").length, patchesBeforeDiscard, "discarded outbox message must not flip task active");

  // Case E: outbox delivers, outbox-triggered PATCH fails transiently (500) -> delivered receipt is preserved so clicking Resume retries ONLY the PATCH!
  clearOutbox();
  notices = [];
  serverTasks = [{ ...samplePaused, status: "paused", updatedAt: "2026-12-15T10:25:00.000Z" }];
  await render({ botSlug: "atlas", working: false, saveSignal: "item-reset-outbox-500:t12" });
  const sendsBeforeTransient = resumed.length;
  onResumeImpl = async (prompt, task, messageId) => {
    queueOutboxMessage({ id: messageId, threadId: "thread-1", text: prompt, attachments: [], fresh: false });
    resumed.push({ prompt, taskId: task.id, messageId });
  };
  await act(async () => {
    buttons("Resume")[0]!.click();
  });
  assert.equal(resumed.length, sendsBeforeTransient + 1);
  // Outbox delivers, but the automatic PATCH fails transiently with 500
  patchInterceptor = () => Promise.resolve(json({ error: "Transient 500" }, 500));
  await act(async () => {
    await flushOutbox(async () => {}, () => true, "thread-1");
    await Promise.resolve();
  });
  assert.match(host.textContent ?? "", /Paused/);
  // Now user clicks Resume again -> MUST skip re-sending prompt and retry ONLY the PATCH!
  patchInterceptor = null;
  await act(async () => {
    buttons("Resume")[0]!.click();
  });
  assert.equal(resumed.length, sendsBeforeTransient + 1, "must NOT re-send prompt after outbox delivery + transient PATCH 500");
  assert.match(host.textContent ?? "", /In progress/);

  // Case F: late outbox-triggered Resume PATCH response must NOT overwrite a newer Done mutation!
  clearOutbox();
  notices = [];
  serverTasks = [{ ...samplePaused, status: "paused", updatedAt: "2026-12-15T10:30:00.000Z" }];
  await render({ botSlug: "atlas", working: false, saveSignal: "item-reset-stale-outbox-patch:t13" });
  await act(async () => {
    buttons("Resume")[0]!.click();
  });
  let resolveOutboxPatch!: (res: Response) => void;
  patchInterceptor = (_id, body) => {
    if (body?.status === "active") {
      return new Promise<Response>((resolve) => {
        resolveOutboxPatch = resolve;
      });
    }
    return null;
  };
  // Outbox delivers -> starts slow outbox-triggered PATCH (active)
  await act(async () => {
    await flushOutbox(async () => {}, () => true, "thread-1");
    await Promise.resolve();
  });
  // While outbox PATCH is still in flight, user clicks Done -> succeeds and empties bar!
  await act(async () => {
    buttons("Done")[0]!.click();
  });
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null);
  // Now the late outbox-triggered Resume PATCH resolves with stale active task -> generation guard MUST drop it!
  patchInterceptor = null;
  await act(async () => {
    resolveOutboxPatch(json({ task: { ...samplePaused, status: "active" }, tasks: [{ ...samplePaused, status: "active" }] }));
    await Promise.resolve();
  });
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null, "late outbox-triggered PATCH must not overwrite newer Done");
});

test("Resume aborts without dispatching chat work if fresh pre-check shows the task was already closed", async () => {
  serverTasks = [samplePaused];
  await render({ working: false });
  assert.ok(host.querySelector("[data-open-tasks-bar]"));

  // Another client / Bot marks the task done on the server before user clicks Resume
  serverTasks = [{ ...samplePaused, status: "done" }];

  await act(async () => {
    buttons("Resume")[0]!.click();
  });

  assert.equal(resumed.length, 0, "must not dispatch chat prompt for an already-closed task");
  assert.equal(requests.filter((r) => r.method === "PATCH").length, 0, "must not PATCH an already-closed task");
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null, "local list must refresh to drop closed task");
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /Migrate OAuth callback.*already closed/u);
});

test("disables Resume while the thread has pending outbox messages (queued: true)", async () => {
  serverTasks = [samplePaused];
  await render({ working: false, queued: true });

  const resumeBtn = buttons("Resume")[0] as HTMLButtonElement | undefined;
  assert.ok(resumeBtn);
  assert.equal(resumeBtn!.disabled, true, "Resume must be disabled while thread has queued outbox messages");
  await act(async () => {
    resumeBtn!.click();
  });
  assert.equal(resumed.length, 0);
  assert.equal(requests.filter((r) => r.method === "PATCH").length, 0);
});

test("discards late GETs started before OR during an in-flight PATCH so stale GETs never overwrite newer PATCHes", async () => {
  serverTasks = [samplePaused];
  await render({ working: false });
  assert.ok(host.querySelector("[data-open-tasks-bar]"));

  // Case A: GET starts BEFORE PATCH and resolves AFTER PATCH
  let resolveSlowGet!: (res: Response) => void;
  getInterceptor = () =>
    new Promise<Response>((resolve) => {
      resolveSlowGet = resolve;
    });
  await render({ working: false, saveSignal: "item-slow:t1" });
  getInterceptor = null;

  await act(async () => {
    buttons("Done")[0]!.click();
  });
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null);

  await act(async () => {
    resolveSlowGet(json({ tasks: [samplePaused] }));
    await Promise.resolve();
  });
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null, "GET started before PATCH must not resurrect completed task");

  // Case B: A refresh (e.g. concurrent MCP open_tasks_save adding sampleActive) arrives DURING an in-flight PATCH:
  // It is deferred while PATCH runs and immediately runs ONE fresh GET after PATCH finishes so concurrent saves are never lost!
  serverTasks = [samplePaused];
  await render({ working: false, saveSignal: "item-reset:t2" });
  assert.ok(host.querySelector("[data-open-tasks-bar]"));

  let resolvePatch!: (res: Response) => void;
  patchInterceptor = () =>
    new Promise<Response>((resolve) => {
      resolvePatch = resolve;
    });

  // Start Done PATCH (stays pending)
  await act(async () => {
    buttons("Done")[0]!.click();
  });

  const getsBeforeConcurrentSave = requests.filter((r) => r.method === "GET").length;

  // While PATCH is in flight, a concurrent MCP save adds sampleActive and bumps saveSignal
  serverTasks = [{ ...samplePaused, status: "done" }, sampleActive];
  await render({ working: false, saveSignal: "item-during-patch:t3" });

  // No racing GET should fire while PATCH is still in flight
  assert.equal(requests.filter((r) => r.method === "GET").length, getsBeforeConcurrentSave);

  // PATCH finishes with pre-MCP-save response (`tasks: []`), then deferred refresh fires immediately and loads sampleActive!
  patchInterceptor = null;
  await act(async () => {
    resolvePatch(json({ task: { ...samplePaused, status: "done" }, tasks: [] }));
    await Promise.resolve();
  });

  assert.equal(requests.filter((r) => r.method === "GET").length, getsBeforeConcurrentSave + 1, "must run one fresh GET after PATCH completes");
  assert.ok(host.querySelector("[data-open-tasks-bar]"), "concurrent MCP save must appear after PATCH finishes");
  assert.match(host.textContent ?? "", /Draft changelog/);
  assert.ok(!(host.textContent ?? "").includes("Migrate OAuth callback"));

  // Case C: Aborted GET on failed PATCH still triggers a fresh GET afterward
  serverTasks = [samplePaused];
  await render({ working: false, saveSignal: "item-case-c:t4" });
  getInterceptor = () => new Promise<Response>(() => {});
  await render({ working: false, saveSignal: "item-aborted-by-failed-patch:t5" });
  getInterceptor = null;
  const getsBeforeFailedPatch = requests.filter((r) => r.method === "GET").length;
  patchInterceptor = () => Promise.resolve(json({ error: "Server busy" }, 500));
  serverTasks = [samplePaused, sampleActive];
  await act(async () => {
    buttons("Done")[0]!.click();
  });
  patchInterceptor = null;
  assert.equal(requests.filter((r) => r.method === "GET").length, getsBeforeFailedPatch + 1, "failed PATCH that aborted an in-flight GET must trigger a fresh GET");

  // Case D: Reconnecting (offline: true -> false) while a PATCH is in flight must not skip deferred refresh due to stale offline closure
  serverTasks = [samplePaused];
  await render({ working: false, offline: true, saveSignal: "item-offline-patch:t6" });
  let resolveOfflinePatch!: (res: Response) => void;
  patchInterceptor = () => new Promise<Response>((resolve) => { resolveOfflinePatch = resolve; });
  await act(async () => {
    buttons("Done")[0]!.click();
  });
  const getsBeforeReconnect = requests.filter((r) => r.method === "GET").length;
  // Reconnect while PATCH is still in flight -> cameOnline defers refresh until PATCH settles
  serverTasks = [sampleActive];
  await render({ working: false, offline: false, saveSignal: "item-offline-patch:t6" });
  assert.equal(requests.filter((r) => r.method === "GET").length, getsBeforeReconnect);
  patchInterceptor = null;
  await act(async () => {
    resolveOfflinePatch(json({ error: "Timed out before reconnect" }, 503));
    await Promise.resolve();
  });
  assert.equal(requests.filter((r) => r.method === "GET").length, getsBeforeReconnect + 1, "reconnecting during PATCH must run deferred fresh GET using live offlineRef");
  assert.match(host.textContent ?? "", /Draft changelog/);
});

test("Done and Dismiss update via PATCH immediately without sending a chat message", async () => {
  serverTasks = [samplePaused];
  await render({ working: false });

  await act(async () => {
    buttons("Done")[0]!.click();
  });
  assert.deepEqual(requests.find((r) => r.method === "PATCH")?.body, { status: "done" });
  assert.equal(resumed.length, 0);
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null);

  // Dismiss marks cancelled
  serverTasks = [sampleActive];
  await render({ working: false, saveSignal: "item-2:t2" });
  await act(async () => {
    buttons("Dismiss")[0]!.click();
  });
  assert.deepEqual(requests.filter((r) => r.method === "PATCH").at(-1)?.body, { status: "cancelled" });
  assert.equal(resumed.length, 0);
  assert.equal(host.querySelector("[data-open-tasks-bar]"), null);
});

test("supports multiple open tasks with paused-first priority, bounded scroll container, and i18n copy", async () => {
  serverTasks = [sampleActive, samplePaused];
  await render({ working: false });

  assert.match(host.textContent ?? "", /Migrate OAuth callback/);
  assert.ok(!(host.textContent ?? "").includes("Draft changelog"));

  const expandBtn = [...host.querySelectorAll("button")].find((el) => el.textContent?.includes("+1 more open task"));
  assert.ok(expandBtn, "expected expand toggle for second open task");
  assert.equal(expandBtn!.getAttribute("aria-expanded"), "false");

  await act(async () => {
    expandBtn!.click();
  });

  const extra = host.querySelector("[data-open-tasks-extra]");
  assert.ok(extra, "expected expanded list container");
  assert.match(extra!.className, /max-h-\[40vh\]/);
  assert.match(extra!.className, /overflow-y-auto/);
  assert.match(host.textContent ?? "", /Draft changelog/);
  assert.match(host.textContent ?? "", /In progress/);
  assert.equal(buttons("Done").length, 2);

  // Completing the second task leaves only the top task and removes the expand toggle
  await act(async () => {
    buttons("Done")[1]!.click();
  });
  assert.ok(!(host.textContent ?? "").includes("Draft changelog"));
  assert.match(host.textContent ?? "", /Migrate OAuth callback/);
  assert.equal(host.querySelector("[data-open-tasks-extra]"), null);

  // Verify i18n wiring renders localized labels via useT()
  await render({ working: false }, { i18n: { locale: "es", catalog: esCatalog } });
  assert.equal(host.querySelector("[data-open-tasks-bar]")?.getAttribute("aria-label"), "Tareas abiertas");
  assert.equal(host.querySelector("[data-open-tasks-heading]")?.textContent, "Tareas abiertas");
  assert.match(host.textContent ?? "", /En pausa/);
  assert.equal(buttons("Reanudar").length, 1);
  assert.equal(buttons("Hecho").length, 1);
  assert.equal(buttons("Descartar").length, 1);
});

test("uses responsive wrapping layout, visible heading in collapsed/expanded states, and wrap-friendly titles", async () => {
  serverTasks = [samplePaused, sampleActive];
  await render({ working: false });

  assert.equal(host.querySelector("[data-open-tasks-heading]")?.textContent, "Open tasks");

  const row = host.querySelector("[data-open-task-id='migrate-auth']");
  assert.ok(row, "expected top task row");
  const infoCol = row!.firstElementChild;
  assert.ok(infoCol, "expected info column");
  assert.match(infoCol!.className, /min-w-\[min\(100%,14rem\)\]/);
  assert.match(infoCol!.className, /flex-\[1_1_14rem\]/);

  const title = row!.querySelector("[data-open-task-title]");
  assert.ok(title, "expected task title element");
  assert.doesNotMatch(title!.className, /\btruncate\b/);
  assert.match(title!.className, /\bbreak-words\b/);

  const actions = row!.querySelector("[data-open-task-actions]");
  assert.ok(actions, "expected actions group");
  assert.match(actions!.className, /\bflex-wrap\b/);
  assert.match(actions!.className, /\bmax-w-full\b/);

  // Collapsed state keeps the visible heading and provides a >=28px target for Show
  await render({ working: true });
  assert.equal(host.querySelector("[data-open-tasks-bar]")?.getAttribute("data-open-tasks-bar"), "collapsed");
  assert.equal(host.querySelector("[data-open-tasks-heading]")?.textContent, "Open tasks");
  const showBtn = buttons("Show")[0];
  assert.ok(showBtn, "expected Show toggle while collapsed");
  assert.match(showBtn!.className, /\bmin-h-7\b/);
});
