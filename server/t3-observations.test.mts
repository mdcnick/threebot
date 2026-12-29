import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createEnvironmentPool } from "./environment-pool.mts";
import { createPushNotifier } from "./push.mts";
import { createRoutineHistoryRoutes } from "./routine-history.mts";
import { createInFlightCoalescer, createSharedT3Streams, isProjectEnrichmentSnapshot } from "./t3-observations.mts";
import type { T3Client } from "./t3rpc.mts";
import { createThreadPreviews } from "./thread-meta.mts";

type StreamEntry = {
  tag: string;
  payload: unknown;
  emit: (event: unknown) => void;
  finish: () => void;
  fail: (error: Error) => void;
  cancelled: boolean;
};

function createFakeT3Client() {
  const streams: StreamEntry[] = [];
  const calls: Array<{ tag: string; payload: Record<string, unknown> }> = [];
  const client = {
    ws: { readyState: WebSocket.OPEN as number },
    stream(tag: string, payload: unknown, onItem: (event: unknown) => void) {
      let resolveDone!: () => void;
      let rejectDone!: (error: unknown) => void;
      const done = new Promise<void>((resolve, reject) => {
        resolveDone = resolve;
        rejectDone = reject;
      });
      done.catch(() => {});
      const entry: StreamEntry = {
        tag,
        payload,
        emit: onItem,
        finish: () => resolveDone(),
        fail: (error) => rejectDone(error),
        cancelled: false,
      };
      streams.push(entry);
      return {
        done,
        cancel: () => {
          if (entry.cancelled) return;
          entry.cancelled = true;
          resolveDone();
        },
      };
    },
    callHandler: async (_tag: string, _payload: Record<string, unknown>): Promise<unknown> => ({}),
    async call(tag: string, payload: Record<string, unknown> = {}) {
      calls.push({ tag, payload });
      return client.callHandler(tag, payload);
    },
  };
  return {
    client: client as unknown as T3Client & { ws: { readyState: number } },
    raw: client,
    streams,
    calls,
    byTag: (tag: string) => streams.filter((entry) => entry.tag === tag),
  };
}

test("shared persistent streams dedupe push notifier and routine history and clean up on refcount 0", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-shared-streams-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const fake = createFakeT3Client();
  const task = {
    id: "task-1",
    title: "Daily check",
    projectId: "proj-1",
    threadId: "thread-own",
    threadMode: "continue",
    lastRunAt: "2026-12-01T10:00:00Z",
    lastRunStatus: "succeeded",
    runCount: 2,
    futureTaskField: "preserved",
  };
  const sharedStreams = createSharedT3Streams({ connect: async () => fake.client });
  const pool = createEnvironmentPool({
    localConnect: async () => fake.client,
    localDescriptor: async () => ({ environmentId: "env-local" }),
    localId: async () => "env-local",
    resolveEnvironment: async () => ({ baseUrl: "http://127.0.0.1:3773", token: "tok" }),
  });

  // Coalesced projection read gate shared by both push preview and routine history.
  const projectionResolvers: Array<() => void> = [];
  fake.raw.callHandler = () => new Promise((resolve) => {
    projectionResolvers.push(() => resolve({
      messages: [{ id: "scheduled-task-message:task-1:123:scheduled", scheduledTaskId: "task-1" }],
      runs: [{ id: "run-1", threadId: "thread-own", userMessageId: "scheduled-task-message:task-1:123:scheduled", requestedAt: "2026-12-01T10:00:00Z", startedAt: "2026-12-01T10:00:01Z", status: "completed" }],
      turnItems: [{ ordinal: 1, type: "assistant_message", runId: "run-1", text: "All green.", completedAt: "2026-12-01T10:00:05Z" }],
    }));
  });

  const previews = createThreadPreviews({
    projection: (threadId) => pool.observeThreadProjection("local", threadId),
    nameFor: async () => () => "Alpha",
  });
  const sentPushes: unknown[] = [];
  const notifier = createPushNotifier({
    connect: async () => fake.client,
    streams: sharedStreams,
    bots: async () => [{ slug: "alpha", name: "Alpha", projectId: "proj-1", mainThreadId: "main", notifications: true, hidden: false } as any],
    send: async (payload) => { sentPushes.push(payload); },
    preview: async (threadId, stamp) => (await previews({ [threadId]: stamp ?? "s" }).catch(() => null))?.[threadId] ?? null,
    routines: { alerts: async () => ({ alerts: { finished: true } }) },
    retryMs: 60_000,
    log: () => {},
  });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(fake.byTag("scheduledTasks.subscribe").length, 1);
  assert.equal(fake.byTag("orchestration.subscribeShell").length, 1);

  const taskSub = fake.byTag("scheduledTasks.subscribe")[0]!;
  const shellSub = fake.byTag("orchestration.subscribeShell")[0]!;
  taskSub.emit({ tasks: [task] });
  shellSub.emit({
    kind: "snapshot",
    snapshot: {
      threads: [{
        id: "thread-own",
        projectId: "proj-1",
        status: "running",
        activityRunStatus: "running",
        pendingRuntimeRequest: null,
        updatedAt: "2026-12-01T10:00:01Z",
        lineage: { rootThreadId: "thread-own", parentThreadId: null },
      }],
    },
  });

  // Opening routine history joins the ALREADY-OPEN upstream streams with zero duplicate subscriptions.
  const routes = createRoutineHistoryRoutes({
    rpc: async () => fake.client,
    streams: sharedStreams,
    readProjection: pool.observeThreadProjectionForClient,
    file: path.join(dir, "routine-history.json"),
  });
  const server = http.createServer(async (req, res) => {
    if (!(await routes.handle(req, res, new URL(req.url!, "http://localhost")))) {
      res.writeHead(404);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    notifier.stop();
    routes.close();
    sharedStreams.close();
    pool.closeAll();
    server.closeAllConnections();
    server.close();
  });

  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const initialRes = await fetch(`${base}/api/routine-history?task=task-1`);
  assert.equal(initialRes.status, 200);
  assert.equal(fake.byTag("scheduledTasks.subscribe").length, 1, "routine history must share the active task stream");
  assert.equal(fake.byTag("orchestration.subscribeShell").length, 1, "routine history must share the active shell stream");

  // Drain the initial backfill read started when routine history received the seeded shell snapshot.
  await t.waitFor(() => assert.equal(projectionResolvers.length, 1));
  projectionResolvers.shift()!();
  await new Promise((resolve) => setTimeout(resolve, 10));
  fake.calls.length = 0;

  // Now emit ONE thread.updated completion: BOTH push notifier (preview) and routine history (pump)
  // read orchestration.getThreadProjection concurrently, coalescing into ONE RPC call!
  shellSub.emit({
    kind: "thread.updated",
    thread: {
      id: "thread-own",
      projectId: "proj-1",
      status: "completed",
      activityRunStatus: "completed",
      pendingRuntimeRequest: null,
      latestRunStartedAt: "2026-12-01T10:00:00Z",
      updatedAt: "2026-12-01T10:00:05Z",
      lineage: { rootThreadId: "thread-own", parentThreadId: null },
    },
  });
  await t.waitFor(() => assert.equal(projectionResolvers.length, 1));
  // Yield a tick so both observers have entered observeThreadProjection.
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(
    fake.calls.filter((c) => c.tag === "orchestration.getThreadProjection").length,
    1,
    "concurrent push preview and routine history projection reads must coalesce into one RPC",
  );
  projectionResolvers.shift()!();
  await t.waitFor(() => assert.equal(sentPushes.length, 1));

  const afterRes = await fetch(`${base}/api/routine-history?task=task-1`);
  const afterJson = await afterRes.json();
  assert.equal(afterJson.rows.some((r: { source: string; status: string }) => r.source === "execution" && r.status === "completed"), true);

  // Closing routine history keeps push notifier's upstream streams alive.
  routes.close();
  assert.equal(taskSub.cancelled, false);
  assert.equal(shellSub.cancelled, false);

  // Stopping push notifier drops refcount to 0 and cancels both upstream streams.
  notifier.stop();
  assert.equal(taskSub.cancelled, true);
  assert.equal(shellSub.cancelled, true);
});

test("late joiner gets the latest folded state (never obsolete snapshot) and buffers the first live update in order", async () => {
  const fake = createFakeT3Client();
  const shared = createSharedT3Streams({ connect: async () => fake.client });

  const seenA: unknown[] = [];
  const subA = shared.subscribeShell((event) => seenA.push(event));
  await new Promise((resolve) => setImmediate(resolve));
  const upstream = fake.byTag("orchestration.subscribeShell")[0]!;

  // Initial snapshot -> update with newer field -> removal -> project-only enrichment snapshot.
  upstream.emit({
    kind: "snapshot",
    snapshot: {
      extraMeta: "v2",
      projects: [{ id: "p1", title: "Alpha" }],
      threads: [
        { id: "t1", status: "running", updatedAt: "u1" },
        { id: "t2", status: "idle", updatedAt: "u1" },
      ],
    },
  });
  upstream.emit({
    kind: "thread.updated",
    thread: { id: "t1", status: "waiting", updatedAt: "u2", newerField: { nested: true } },
  });
  upstream.emit({ kind: "thread.removed", threadId: "t2" });
  upstream.emit({
    kind: "snapshot",
    resolvedRepositoryIdentityRoots: { p1: "/repo" },
    snapshot: { projects: [{ id: "p1", title: "Alpha", root: "/repo" }], threads: [] },
  });

  // Subscriber B joins now, and a live update arrives synchronously BEFORE the replay microtask runs.
  const seenB: any[] = [];
  const subB = shared.subscribeShell((event) => seenB.push(event));
  upstream.emit({
    kind: "thread.updated",
    thread: { id: "t1", status: "completed", updatedAt: "u3", newerField: { nested: true } },
  });

  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(fake.byTag("orchestration.subscribeShell").length, 1);
  assert.equal(seenB.length, 2, "must deliver replay snapshot followed by the buffered first live update");
  assert.equal(seenB[0].kind, "snapshot");
  assert.equal(seenB[0].snapshot.extraMeta, "v2", "must preserve extra snapshot fields");
  assert.deepEqual(seenB[0].snapshot.threads, [
    { id: "t1", status: "waiting", updatedAt: "u2", newerField: { nested: true } },
  ], "replay must contain the latest folded state, never obsolete initial threads or removed threads");
  assert.deepEqual(seenB[1], {
    kind: "thread.updated",
    thread: { id: "t1", status: "completed", updatedAt: "u3", newerField: { nested: true } },
  }, "first live update arriving before replay microtask must not be dropped");

  // Same guarantee for scheduledTasks.subscribe: latest tasks + buffered live update in order.
  const taskSubA = shared.subscribeTasks(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  const taskUpstream = fake.byTag("scheduledTasks.subscribe")[0]!;
  taskUpstream.emit({ tasks: [{ id: "r1", lastRunStatus: "succeeded", lastRunInProgress: true, customFlag: 1 }], extraTasksMeta: true });
  taskUpstream.emit({ tasks: [{ id: "r1", lastRunStatus: "succeeded", lastRunQueued: true, lastRunInProgress: true, customFlag: 2 }], extraTasksMeta: true });

  const taskSeenB: any[] = [];
  const taskSubB = shared.subscribeTasks((event) => taskSeenB.push(event));
  taskUpstream.emit({ tasks: [{ id: "r1", lastRunStatus: "succeeded", lastRunInProgress: false, customFlag: 3 }], extraTasksMeta: true });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(fake.byTag("scheduledTasks.subscribe").length, 1);
  assert.equal(taskSeenB.length, 2);
  assert.equal(taskSeenB[0].tasks[0].lastRunStatus, "succeeded");
  assert.equal(taskSeenB[0].tasks[0].lastRunQueued, true);
  assert.equal(taskSeenB[0].tasks[0].lastRunInProgress, true);
  assert.equal(taskSeenB[0].tasks[0].customFlag, 2);
  assert.equal(taskSeenB[0].extraTasksMeta, true);
  assert.equal(taskSeenB[1].tasks[0].lastRunStatus, "succeeded");
  assert.equal(taskSeenB[1].tasks[0].lastRunInProgress, false);

  subA.cancel();
  subB.cancel();
  taskSubA.cancel();
  taskSubB.cancel();
  assert.equal(upstream.cancelled, true);
  assert.equal(taskUpstream.cancelled, true);
});

test("unknown newer shell or task events invalidate replay rather than replaying an obsolete snapshot", async () => {
  const fake = createFakeT3Client();
  const shared = createSharedT3Streams({ connect: async () => fake.client });

  const seenA: any[] = [];
  const subA = shared.subscribeShell((event) => seenA.push(event));
  await new Promise((resolve) => setImmediate(resolve));
  const upstream1 = fake.byTag("orchestration.subscribeShell")[0]!;
  upstream1.emit({ kind: "snapshot", snapshot: { threads: [{ id: "t1", status: "idle" }] } });
  assert.equal(shared.currentShellThreads(fake.client)?.length, 1);

  // Newer T3 emits an unrecognized shell event kind.
  const unknownEvent = { kind: "threads.bulkPatched", patch: [{ id: "t1", status: "running" }] };
  upstream1.emit(unknownEvent);
  assert.deepEqual(seenA.at(-1), unknownEvent, "live subscriber still receives unrecognized event verbatim");
  assert.equal(shared.currentShellThreads(fake.client), null, "must not expose potentially obsolete snapshot");

  // A late joiner opens a direct stream instead of receiving a potentially obsolete replay.
  const seenB: any[] = [];
  const subB = shared.subscribeShell((event) => seenB.push(event));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fake.byTag("orchestration.subscribeShell").length, 2);
  const direct = fake.byTag("orchestration.subscribeShell")[1]!;
  direct.emit({ kind: "snapshot", snapshot: { threads: [{ id: "t1", status: "running" }] } });
  assert.equal(seenB.length, 1);
  assert.equal(seenB[0].snapshot.threads[0].status, "running");

  // A subsequent authoritative snapshot on the shared stream restores replayability.
  upstream1.emit({ kind: "snapshot", snapshot: { threads: [{ id: "t1", status: "completed" }] } });
  assert.equal(shared.currentShellThreads(fake.client)?.[0]?.status, "completed");

  subB.cancel();
  assert.equal(direct.cancelled, true);
  assert.equal(upstream1.cancelled, false);
  subA.cancel();
  assert.equal(upstream1.cancelled, true);
});

test("cancellation before connect, cancellation during replay, closed sockets, and upstream task drop clean up cleanly", async () => {
  // 1. Cancel before async connect resolves -> never opens upstream stream.
  let releaseConnect!: () => void;
  const delayedFake = createFakeT3Client();
  const delayed = createSharedT3Streams({
    connect: () => new Promise((resolve) => { releaseConnect = () => resolve(delayedFake.client); }),
  });
  const early = delayed.subscribeShell(() => { throw new Error("must not receive events after cancel"); });
  early.cancel();
  releaseConnect();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(delayedFake.streams.length, 0, "cancelled subscriber before connect must not open an orphan stream");

  // 2. Cancel inside replay callback -> buffered live events are not delivered after cancel.
  const fake = createFakeT3Client();
  const shared = createSharedT3Streams({ connect: async () => fake.client });
  const keepAlive = shared.subscribeShell(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  const upstream = fake.byTag("orchestration.subscribeShell")[0]!;
  upstream.emit({ kind: "snapshot", snapshot: { threads: [{ id: "t1", status: "idle" }] } });

  const delivered: unknown[] = [];
  let lateHandle!: ReturnType<typeof shared.subscribeShell>;
  lateHandle = shared.subscribeShell((event) => {
    delivered.push(event);
    lateHandle.cancel();
  });
  upstream.emit({ kind: "thread.updated", thread: { id: "t1", status: "running" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(delivered.length, 1, "buffered event must not be delivered after cancel inside replay");

  // 3. Closed WebSocket prevents serving live snapshot or replaying from dying socket.
  fake.client.ws.readyState = WebSocket.CLOSED;
  assert.equal(shared.currentShellThreads(fake.client), null);

  keepAlive.cancel();
  assert.equal(upstream.cancelled, true);
});

test("upstream task stream drop tears down shared streams and lets push notifier reconnect without stale attribution", async () => {
  const fake = createFakeT3Client();
  const shared = createSharedT3Streams({ connect: async () => fake.client });
  const sent: unknown[] = [];
  const task = { id: "task-own", title: "Own", projectId: "proj", threadId: "own", threadMode: "continue" };

  const notifier = createPushNotifier({
    connect: async () => fake.client,
    streams: shared,
    bots: async () => [{ slug: "alpha", name: "Alpha", projectId: "proj", mainThreadId: "main", notifications: true, hidden: false } as any],
    send: async (payload) => { sent.push(payload); },
    preview: async () => ({ role: "assistant", text: "Report", at: "2026-12-01T10:00:05Z", routine: { taskId: "task-own", runId: "r1" } }),
    routines: { alerts: async () => ({ alerts: { finished: true } }) },
    retryMs: 15,
    log: () => {},
  });
  const running = notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fake.byTag("scheduledTasks.subscribe").length, 1);
  assert.equal(fake.byTag("orchestration.subscribeShell").length, 1);

  const firstTasks = fake.byTag("scheduledTasks.subscribe")[0]!;
  const firstShell = fake.byTag("orchestration.subscribeShell")[0]!;
  firstTasks.emit({ tasks: [task] });
  firstTasks.finish();

  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(firstShell.cancelled, true, "ending task stream must cancel paired shell subscription");

  // Wait for reconnect on retryMs.
  for (let i = 0; i < 100 && fake.byTag("scheduledTasks.subscribe").length < 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(fake.byTag("scheduledTasks.subscribe").length >= 2);
  assert.ok(fake.byTag("orchestration.subscribeShell").length >= 2);

  notifier.stop();
  await running;
  shared.close();
});

test("in-flight coalescer isolates clients, avoids cross-request cache, and evicts timed-out entries", async () => {
  const coalescer = createInFlightCoalescer();
  const clientA = { id: "a" };
  const clientB = { id: "b" };

  let callsA = 0;
  let callsB = 0;
  let releaseA!: (value: string) => void;
  let releaseB!: (value: string) => void;

  const p1 = coalescer.run({
    client: clientA,
    key: "projection:t1",
    load: () => { callsA++; return new Promise<string>((resolve) => { releaseA = resolve; }); },
  });
  const p2 = coalescer.run({
    client: clientA,
    key: "projection:t1",
    load: () => { callsA++; return Promise.resolve("should-not-run"); },
  });
  const pB = coalescer.run({
    client: clientB,
    key: "projection:t1",
    load: () => { callsB++; return new Promise<string>((resolve) => { releaseB = resolve; }); },
  });

  assert.equal(callsA, 1, "concurrent reads on same client coalesce");
  assert.equal(callsB, 1, "different client with same thread id stays isolated");
  releaseA("from-A");
  releaseB("from-B");
  assert.deepEqual(await Promise.all([p1, p2, pB]), ["from-A", "from-A", "from-B"]);

  // Sequential read after settlement must NOT return a stale cached result.
  const p3 = coalescer.run({
    client: clientA,
    key: "projection:t1",
    load: () => { callsA++; return Promise.resolve("fresh-A"); },
  });
  assert.equal(await p3, "fresh-A");
  assert.equal(callsA, 2);

  // If all waiters time out on a hung load, the hung entry is evicted so a retry starts fresh.
  let attempts = 0;
  await assert.rejects(
    coalescer.run({
      client: clientA,
      key: "projection:hung",
      timeoutMs: 20,
      load: () => { attempts++; return new Promise<string>(() => {}); },
    }),
    /T3 timed out/,
  );
  const retried = await coalescer.run({
    client: clientA,
    key: "projection:hung",
    timeoutMs: 500,
    load: () => { attempts++; return Promise.resolve("recovered"); },
  });
  assert.equal(retried, "recovered");
  assert.equal(attempts, 2);

  // Shorter timeout waiter timing out does not abort a concurrent longer timeout waiter.
  let resolveSlow!: (v: string) => void;
  let slowCalls = 0;
  const longWait = coalescer.run({
    client: clientA,
    key: "projection:slow",
    timeoutMs: 500,
    load: () => { slowCalls++; return new Promise<string>((resolve) => { resolveSlow = resolve; }); },
  });
  const shortWait = coalescer.run({
    client: clientA,
    key: "projection:slow",
    timeoutMs: 20,
    load: () => { slowCalls++; return Promise.resolve("unused"); },
  });
  assert.equal(slowCalls, 1);
  await assert.rejects(shortWait, /T3 timed out/);
  resolveSlow("completed-for-long");
  assert.equal(await longWait, "completed-for-long");
});

test("isProjectEnrichmentSnapshot distinguishes enrichment snapshots from authoritative snapshots", () => {
  assert.equal(isProjectEnrichmentSnapshot({ kind: "snapshot", resolvedRepositoryIdentityRoots: {}, snapshot: { threads: [] } }), true);
  assert.equal(isProjectEnrichmentSnapshot({ kind: "snapshot", resolvedRepositoryIdentityRoots: {}, snapshot: { threads: [], archivedThreads: [{ id: "a" }] } }), false);
  assert.equal(isProjectEnrichmentSnapshot({ kind: "snapshot", resolvedRepositoryIdentityRoots: {}, snapshot: { threads: [{ id: "t1" }] } }), false);
  assert.equal(isProjectEnrichmentSnapshot({ kind: "snapshot", snapshot: { threads: [] } }), false);
  assert.equal(isProjectEnrichmentSnapshot({ kind: "thread.updated", thread: { id: "t1" } }), false);
});

test("a failing live or replay reader leaves its peers running, and shutdown cancels fallback streams", async () => {
  const fake = createFakeT3Client();
  const shared = createSharedT3Streams({ connect: async () => fake.client });
  const broken = shared.subscribeTasks(() => { throw new Error("live failure"); });
  const seen: unknown[] = [];
  const healthy = shared.subscribeTasks(event => seen.push(event));
  await new Promise(resolve => setImmediate(resolve));
  const upstream = fake.byTag("scheduledTasks.subscribe")[0]!;
  upstream.emit({ tasks: [] });
  await assert.rejects(broken.done, /live failure/);
  const late = shared.subscribeTasks(() => { throw new Error("replay failure"); });
  await assert.rejects(late.done, /replay failure/);
  assert.equal(upstream.cancelled, false);
  upstream.emit({ kind: "future-format" });
  assert.equal(seen.length, 2);
  const fallback = shared.subscribeTasks(() => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fake.streams.length, 2);
  shared.close();
  assert.ok(fake.streams.every(stream => stream.cancelled));
  await Promise.all([healthy.done, fallback.done]);
});
