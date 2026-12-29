import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const window = domWindow(new Window({ url: "http://thread-notifications.test" }));
for (const key of ["window", "document", "navigator", "localStorage", "location"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
document.hasFocus = () => false;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  plugins: [{
    name: "thread-notifications-test",
    resolveId: (id) => (id.endsWith("virtual:thread-notifications") ? "\0thread-notifications" : undefined),
    load: (id) => (id === "\0thread-notifications"
      ? `export * from ${JSON.stringify(src + "store.ts")};
         export { notifyIfNeeded, notifyRuntimeRequestUpdated, seedShellPendingRequests, seedThreadPendingRequests, clearThreadPendingRequests, setLiveNotificationThreads } from ${JSON.stringify(src + "store/threadNotifications.ts")};
         export { t3 } from ${JSON.stringify(src + "lib/t3.ts")};`
      : undefined),
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:thread-notifications", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const dir = await mkdtemp(path.join(tmpdir(), "bot-thread-notifications-"));
await writeFile(path.join(dir, "entry.mjs"), entryChunk(bundle).code);
const {
  useApp,
  watchThread,
  t3,
  notifyIfNeeded,
  notifyRuntimeRequestUpdated,
  seedShellPendingRequests,
  clearThreadPendingRequests,
  setLiveNotificationThreads,
} = await import(pathToFileURL(path.join(dir, "entry.mjs")).href);

after(async () => {
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

const bot = {
  slug: "sample",
  name: "Sample",
  projectId: "project",
  mainThreadId: "main",
  shape: "blob",
  color: "blue",
  createdAt: "2026-01-01",
  workspaceRoot: "/fixture",
  notifications: true,
  hidden: false,
};

const baseShell = (overrides: Record<string, unknown> = {}) => ({
  id: "main",
  projectId: "project",
  title: "Conversation",
  status: "running",
  activityRunStatus: "running",
  activeRunId: "run-1",
  latestRunId: "run-1",
  pendingRuntimeRequest: null,
  archivedAt: null,
  snoozedUntil: null,
  lastVisitedAt: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  modelSelection: { instanceId: "x", model: "x" },
  runtimeMode: "auto",
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "main" },
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  ...overrides,
});

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

let shown: Array<{ title: string; options: Record<string, unknown>; closed: boolean }> = [];

beforeEach(() => {
  shown = [];
  clearThreadPendingRequests("main");
  setLiveNotificationThreads(() => true);
  delete (navigator as unknown as Record<string, unknown>).serviceWorker;
  globalThis.Notification = class {
    static permission = "granted";
    body: string;
    tag: string;
    record: { title: string; options: Record<string, unknown>; closed: boolean };
    onclose: (() => void) | null = null;
    constructor(title: string, options: Record<string, unknown> = {}) {
      this.body = String(options.body ?? "");
      this.tag = String(options.tag ?? "");
      this.record = { title, options, closed: false };
      shown.push(this.record);
    }
    close() {
      this.record.closed = true;
      this.onclose?.();
    }
  } as unknown as typeof Notification;
  useApp.setState({
    bots: { sample: bot },
    threads: { main: baseShell() },
    threadData: {},
    tasks: [],
    routineAlerts: {},
    previews: {},
    quietRuns: {},
    selected: null,
    selectedThreadId: null,
    page: null,
  });
});

test("live A -> B pending request triggers a renotified alert, ignores unchanged updates, avoids re-announcing older A, and closes when all resolve", async () => {
  const idle = baseShell({ pendingRuntimeRequest: null });
  const waitA = baseShell({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "req-a", kind: "user_input", blocking: false } });
  const waitB = baseShell({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "req-b", kind: "user_input", blocking: false }, updatedAt: "2026-01-01T00:01:00Z" });
  const backToA = baseShell({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "req-a", kind: "user_input", blocking: false }, updatedAt: "2026-01-01T00:02:00Z" });
  const done = baseShell({ status: "running", activityRunStatus: "running", pendingRuntimeRequest: null, updatedAt: "2026-01-01T00:03:00Z" });

  // 1. First request A arrives.
  useApp.setState({ threads: { main: waitA } });
  notifyIfNeeded(idle, waitA);
  await flush();
  assert.equal(shown.length, 1);
  assert.equal(shown[0].options.tag, "waiting:sample:main");
  assert.equal((shown[0].options.data as { url?: string }).url, "/?bot=sample&thread=main&request=req-a");
  assert.equal("renotify" in shown[0].options, false);
  assert.equal(shown[0].closed, false);

  // 2. Unrelated thread.updated with same A pending does not spam.
  const sameA = baseShell({ ...waitA, updatedAt: "2026-01-01T00:00:30Z" });
  useApp.setState({ threads: { main: sameA } });
  notifyIfNeeded(waitA, sameA);
  await flush();
  assert.equal(shown.length, 1);

  // 3. Second request B arrives while thread is already waiting -> renotifies for B!
  useApp.setState({ threads: { main: waitB } });
  notifyIfNeeded(sameA, waitB);
  await flush();
  assert.equal(shown.length, 2);
  assert.equal(shown[1].options.tag, "waiting:sample:main");
  assert.equal((shown[1].options.data as { url?: string }).url, "/?bot=sample&thread=main&request=req-b");
  assert.equal(shown[1].options.renotify, true);
  assert.equal(shown[1].closed, false);

  // 4. Answering B while already-announced A remains does not falsely re-announce A or close the notice.
  useApp.setState({ threads: { main: backToA } });
  notifyIfNeeded(waitB, backToA);
  await flush();
  assert.equal(shown.length, 2);
  assert.equal(shown[1].closed, false);

  // 5. Answering A clears the waiting notice cleanly.
  useApp.setState({ threads: { main: done } });
  notifyIfNeeded(backToA, done);
  await flush();
  assert.equal(shown.length, 2);
  assert.equal(shown[1].closed, true);
});

test("additional pending question via pendingQuestionRequestIds notifies while first stays pendingRuntimeRequest", async () => {
  const wait1 = baseShell({ pendingRuntimeRequest: { id: "q-1", kind: "user_input", blocking: false }, pendingQuestionRequestIds: ["q-1"] });
  const wait2 = baseShell({ pendingRuntimeRequest: { id: "q-1", kind: "user_input", blocking: false }, pendingQuestionRequestIds: ["q-1", "q-2"], updatedAt: "2026-01-01T00:01:00Z" });
  const wait2Unchanged = baseShell({ ...wait2, updatedAt: "2026-01-01T00:01:30Z" });
  const only2 = baseShell({ pendingRuntimeRequest: { id: "q-2", kind: "user_input", blocking: false }, pendingQuestionRequestIds: ["q-2"], updatedAt: "2026-01-01T00:02:00Z" });

  seedShellPendingRequests([wait1]);
  useApp.setState({ threads: { main: wait2 } });
  notifyIfNeeded(wait1, wait2);
  await flush();
  assert.equal(shown.length, 1);
  assert.equal((shown[0].options.data as { url?: string }).url, "/?bot=sample&thread=main&request=q-2");
  assert.equal(shown[0].options.renotify, true);

  // Unchanged multi-question update does not spam.
  useApp.setState({ threads: { main: wait2Unchanged } });
  notifyIfNeeded(wait2, wait2Unchanged);
  await flush();
  assert.equal(shown.length, 1);

  // Answering q-1 while q-2 stays pending does not re-announce q-2 or close the notice.
  useApp.setState({ threads: { main: only2 } });
  notifyIfNeeded(wait2Unchanged, only2);
  await flush();
  assert.equal(shown.length, 1);
  assert.equal(shown[0].closed, false);
});

test("live runtime-request.updated notifies for a second pending question even when shell keeps the first id, and deduplicates with shell updates", async () => {
  let receiveThreadEvent: ((event: unknown) => void) | null = null;
  t3.stream = (_tag: string, _payload: unknown, onItem: (event: unknown) => void) => {
    receiveThreadEvent = onItem;
    return { cancel() {}, done: new Promise(() => {}), live: () => true };
  };
  const wait1 = baseShell({ pendingRuntimeRequest: { id: "q-1", kind: "user_input", blocking: false } });
  useApp.setState({ threads: { main: wait1 } });
  const stop = watchThread("main");
  try {
    assert.ok(receiveThreadEvent);
    // Initial snapshot seeds q-1 without notifying.
    receiveThreadEvent!({
      kind: "snapshot",
      snapshotSequence: 1,
      projection: {
        thread: wait1,
        visibleTurnItems: [],
        runs: [],
        runtimeRequests: [{ id: "q-1", kind: "user_input", status: "pending", responseCapability: { type: "message" } }],
        subagents: [],
      },
    });
    await flush();
    assert.equal(shown.length, 0);

    // Automatic dynamic_tool_call request does not notify.
    receiveThreadEvent!({
      kind: "event",
      sequence: 2,
      event: { type: "runtime-request.updated", payload: { id: "tool-1", kind: "dynamic_tool_call", status: "pending" } },
    });
    await flush();
    assert.equal(shown.length, 0);

    // Live second pending question q-2 arrives while shell still only names q-1!
    receiveThreadEvent!({
      kind: "event",
      sequence: 3,
      event: { type: "runtime-request.updated", payload: { id: "q-2", kind: "user_input", status: "pending", responseCapability: { type: "message" } } },
    });
    await flush();
    assert.equal(shown.length, 1);
    assert.equal((shown[0].options.data as { url?: string }).url, "/?bot=sample&thread=main&request=q-2");
    assert.equal(shown[0].options.renotify, true);

    // A later shell thread.updated naming q-2 does NOT send a duplicate notification.
    const shellQ2 = baseShell({ pendingRuntimeRequest: { id: "q-2", kind: "user_input", blocking: false }, updatedAt: "2026-01-01T00:01:00Z" });
    useApp.setState({ threads: { main: shellQ2 } });
    notifyIfNeeded(wait1, shellQ2);
    await flush();
    assert.equal(shown.length, 1);

    // Resolving q-1 while q-2 is still pending keeps the notice open.
    receiveThreadEvent!({
      kind: "event",
      sequence: 4,
      event: { type: "runtime-request.updated", payload: { id: "q-1", kind: "user_input", status: "resolved", responseCapability: { type: "message" } } },
    });
    await flush();
    assert.equal(shown[0].closed, false);

    // Resolving q-2 and clearing shell closes the notice cleanly.
    const cleared = baseShell({ pendingRuntimeRequest: null, updatedAt: "2026-01-01T00:02:00Z" });
    useApp.setState({ threads: { main: cleared } });
    receiveThreadEvent!({
      kind: "event",
      sequence: 5,
      event: { type: "runtime-request.updated", payload: { id: "q-2", kind: "user_input", status: "resolved", responseCapability: { type: "message" } } },
    });
    await flush();
    assert.equal(shown[0].closed, true);
  } finally {
    stop();
  }
});

test("runtime-request.updated arriving before shell thread.updated notifies once without duplicating on the follow-up shell update", async () => {
  const idle = baseShell({ pendingRuntimeRequest: null });
  const req1 = { id: "req-first", kind: "user_input", status: "pending" as const, responseCapability: { type: "message" } };
  useApp.setState({
    threads: { main: idle },
    threadData: { main: { loaded: true, stale: false, items: {}, runs: {}, requests: { "req-first": req1 }, subagents: {} } },
  });
  notifyRuntimeRequestUpdated("main", req1);
  await flush();
  assert.equal(shown.length, 1);
  assert.equal((shown[0].options.data as { url?: string }).url, "/?bot=sample&thread=main&request=req-first");
  assert.equal("renotify" in shown[0].options, false);
  assert.equal(shown[0].closed, false, "live pending request prevents stale check from closing the notice");

  const withShellReq = baseShell({ pendingRuntimeRequest: { id: "req-first", kind: "user_input", blocking: false } });
  useApp.setState({ threads: { main: withShellReq } });
  notifyIfNeeded(idle, withShellReq);
  await flush();
  assert.equal(shown.length, 1, "follow-up shell update for the same request does not duplicate");
});

test("count update plus live runtime-request.updated does not duplicate, empty snapshot closes live-only notice, and dynamic_tool_call in shell array is ignored", async () => {
  let receiveThreadEvent: ((event: unknown) => void) | null = null;
  t3.stream = (_tag: string, _payload: unknown, onItem: (event: unknown) => void) => {
    receiveThreadEvent = onItem;
    return { cancel() {}, done: new Promise(() => {}), live: () => true };
  };
  const waitA = baseShell({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "req-a", kind: "user_input", blocking: false }, pendingRequestCount: 1 });
  useApp.setState({ threads: { main: waitA } });
  const stop = watchThread("main");
  try {
    receiveThreadEvent!({
      kind: "snapshot",
      snapshotSequence: 1,
      projection: {
        thread: waitA,
        visibleTurnItems: [],
        runs: [],
        runtimeRequests: [{ id: "req-a", kind: "user_input", status: "pending", responseCapability: { type: "message" } }],
        subagents: [],
      },
    });
    await flush();
    assert.equal(shown.length, 0);

    // Count bumps 1 -> 2 while live stream is active, followed by live event for req-b: exactly one alert (for req-b).
    const countTwo = baseShell({ ...waitA, pendingRequestCount: 2, updatedAt: "2026-01-01T00:01:00Z" });
    useApp.setState({ threads: { main: countTwo } });
    notifyIfNeeded(waitA, countTwo);
    receiveThreadEvent!({
      kind: "event",
      sequence: 2,
      event: { type: "runtime-request.updated", payload: { id: "req-b", kind: "user_input", status: "pending", responseCapability: { type: "message" } } },
    });
    await flush();
    assert.equal(shown.length, 1);
    assert.equal((shown[0].options.data as { url?: string }).url, "/?bot=sample&thread=main&request=req-b");

    // Non-user-facing dynamic_tool_call in pendingRuntimeRequests does not alert.
    const withTool = baseShell({
      ...countTwo,
      pendingRuntimeRequests: [
        { id: "req-a", kind: "user_input", blocking: false },
        { id: "tool-1", kind: "dynamic_tool_call", blocking: false },
      ],
      updatedAt: "2026-01-01T00:01:30Z",
    });
    useApp.setState({ threads: { main: withTool } });
    notifyIfNeeded(countTwo, withTool);
    await flush();
    assert.equal(shown.length, 1);

    // An empty replacement projection snapshot with cleared shell closes the live-only notice cleanly.
    const clearedShell = baseShell({ status: "running", activityRunStatus: "running", pendingRuntimeRequest: null, pendingRequestCount: 0, updatedAt: "2026-01-01T00:02:00Z" });
    useApp.setState({ threads: { main: clearedShell } });
    receiveThreadEvent!({
      kind: "snapshot",
      snapshotSequence: 3,
      projection: {
        thread: clearedShell,
        visibleTurnItems: [],
        runs: [],
        runtimeRequests: [],
        subagents: [],
      },
    });
    await flush();
    assert.equal(shown[0].closed, true, "empty replacement snapshot closes the surviving live-only notice");
  } finally {
    stop();
  }
});

test("count bump while stream is closed does not duplicate when stream resumes with concrete id, and positive count keeps notice open", async () => {
  setLiveNotificationThreads(() => false);
  const wait1 = baseShell({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "req-a", kind: "user_input", blocking: false }, pendingRequestCount: 1 });
  const wait2 = baseShell({ ...wait1, pendingRequestCount: 2, updatedAt: "2026-01-01T00:01:00Z" });
  const clearedPrimaryStillCounting = baseShell({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: null, pendingRequestCount: 1, updatedAt: "2026-01-01T00:02:00Z" });
  const allCleared = baseShell({ status: "running", activityRunStatus: "running", pendingRuntimeRequest: null, pendingRequestCount: 0, updatedAt: "2026-01-01T00:03:00Z" });

  seedShellPendingRequests([wait1]);
  useApp.setState({ threads: { main: wait2 } });
  notifyIfNeeded(wait1, wait2);
  await flush();
  assert.equal(shown.length, 1, "count bump alerts while stream is unavailable");

  // Stream resumes and delivers req-b: consumes the credited count-only alert instead of duplicating.
  setLiveNotificationThreads(() => true);
  useApp.setState({
    threads: { main: wait2 },
    threadData: { main: { loaded: true, stale: false, items: {}, runs: {}, requests: { "req-a": { id: "req-a", kind: "user_input", status: "pending" }, "req-b": { id: "req-b", kind: "user_input", status: "pending" } }, subagents: {} } },
  });
  notifyRuntimeRequestUpdated("main", { id: "req-b", kind: "user_input", status: "pending", responseCapability: { type: "message" } });
  await flush();
  assert.equal(shown.length, 1, "resumed stream does not duplicate earlier count-only alert");

  // With no live stream, clearing primary while pendingRequestCount remains 1 keeps notice open until count drops to 0.
  setLiveNotificationThreads(() => false);
  useApp.setState({ threads: { main: clearedPrimaryStillCounting } });
  notifyIfNeeded(wait2, clearedPrimaryStillCounting);
  await flush();
  assert.equal(shown[0].closed, false, "positive waiting count prevents early close");
  useApp.setState({ threads: { main: allCleared } });
  notifyIfNeeded(clearedPrimaryStillCounting, allCleared);
  await flush();
  assert.equal(shown[0].closed, true, "clearing count to 0 closes the notice");

  // If a count-only alert fires for B while stream is closed, then B resolves (count drops 2 -> 1),
  // a subsequent explicit request C is NOT swallowed by B's stale credit.
  clearThreadPendingRequests("main");
  shown.length = 0;
  setLiveNotificationThreads(() => false);
  const backToOne = baseShell({ ...wait1, pendingRequestCount: 1, updatedAt: "2026-01-01T00:04:00Z" });
  const explicitC = baseShell({ ...wait1, pendingRuntimeRequest: { id: "req-c", kind: "user_input", blocking: false }, pendingRequestCount: 2, updatedAt: "2026-01-01T00:05:00Z" });
  seedShellPendingRequests([wait1]);
  useApp.setState({ threads: { main: wait2 } });
  notifyIfNeeded(wait1, wait2);
  await flush();
  assert.equal(shown.length, 1);
  useApp.setState({ threads: { main: backToOne } });
  notifyIfNeeded(wait2, backToOne);
  useApp.setState({ threads: { main: explicitC } });
  notifyIfNeeded(backToOne, explicitC);
  await flush();
  assert.equal(shown.length, 2, "stale count credit was trimmed when count dropped, so explicit C alerts");
  assert.equal((shown[1].options.data as { url?: string }).url, "/?bot=sample&thread=main&request=req-c");
});
