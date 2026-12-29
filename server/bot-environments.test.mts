import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createBotEnvironments } from "./bot-environments.mts";
import { createEnvironmentPool } from "./environment-pool.mts";
import { createGatewayMonitors } from "./gateway-services.mts";
import { createMainBotRegistry } from "./main-bot.mts";
import { createSharedT3Streams } from "./t3-observations.mts";
import { createThreadPreviews } from "./thread-meta.mts";
import type { T3Client } from "./t3rpc.mts";

function makeClient(label: string) {
  const streams: Array<{ tag: string; payload: unknown; emit: (ev: unknown) => void; cancelled: boolean }> = [];
  const calls: Array<{ tag: string; payload: Record<string, unknown> }> = [];
  const listeners: Record<string, Array<() => void>> = {};
  let callImpl: (tag: string, payload: Record<string, unknown>) => Promise<unknown> = async (tag, payload) => ({ from: label, tag, payload });
  let streamImpl: ((entry: { tag: string; payload: unknown; emit: (ev: unknown) => void }) => void) | null = null;
  const client = {
    ws: {
      readyState: WebSocket.OPEN as number,
      addEventListener: (event: string, fn: () => void) => { (listeners[event] ??= []).push(fn); },
    },
    connect: async () => {},
    close: () => { client.ws.readyState = WebSocket.CLOSED; listeners.close?.forEach((fn) => fn()); },
    call: (tag: string, payload: Record<string, unknown> = {}) => { calls.push({ tag, payload }); return callImpl(tag, payload); },
    dispatch: async (command: object) => ({ ok: true, command }),
    stream: (tag: string, payload: unknown, onItem: (item: unknown) => void) => {
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => { resolveDone = resolve; });
      const entry = { tag, payload, emit: onItem, cancelled: false };
      streams.push(entry);
      streamImpl?.(entry);
      return {
        done,
        cancel: () => { entry.cancelled = true; resolveDone(); },
      };
    },
  };
  return {
    client: client as unknown as T3Client,
    streams,
    calls,
    setCallImpl(fn: typeof callImpl) { callImpl = fn; },
    setStreamImpl(fn: typeof streamImpl) { streamImpl = fn; },
  };
}

test("botEnvs reuses live local streams when authoritative, skips enrichment, and keeps omitIdleSubagents=false, fresh, and remote reads isolated", async () => {
  const local = makeClient("local");
  const remote = makeClient("nas");
  let activeLocal = local;

  const pool = createEnvironmentPool({
    localConnect: async () => activeLocal.client,
    localDescriptor: async () => ({ environmentId: "env-local" }),
    localId: async () => "env-local",
    resolveEnvironment: async (id) => {
      if (id === "env-nas") return { baseUrl: "https://nas.ts.net", token: "tok-nas" };
      return { baseUrl: "http://127.0.0.1:3773", token: "tok-local" };
    },
    createClient: () => remote.client,
  });

  const localStreams = createSharedT3Streams({ connect: async () => activeLocal.client });
  const envs = createBotEnvironments({
    pool,
    localStreams,
    listBots: async () => [
      { slug: "alpha", name: "Alpha", projectId: "proj-local", mainThreadId: "main-local", environmentId: "local" } as any,
      { slug: "beta", name: "Beta", projectId: "proj-nas", mainThreadId: "main-nas", environmentId: "env-nas" } as any,
    ],
    rooms: { list: async () => [] },
    localEnvironmentId: async () => "env-local",
    remoteOnly: false,
    settleEnabled: async () => true,
  });

  // Start persistent local streams (as pushNotifier does) and feed authoritative snapshots.
  const keepShell = localStreams.subscribeShell(() => {});
  const keepTasks = localStreams.subscribeTasks(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  const liveShell = local.streams.find((s) => s.tag === "orchestration.subscribeShell")!;
  const liveTasks = local.streams.find((s) => s.tag === "scheduledTasks.subscribe")!;
  liveShell.emit({ kind: "snapshot", snapshot: { threads: [{ id: "t-live", projectId: "proj-local", status: "idle" }] } });
  liveTasks.emit({ tasks: [{ id: "task-live", projectId: "proj-local", threadId: "main-local", lastRunStatus: "succeeded" }] });

  // 1. Background shellThreads(true, "local") & usageRoutines("local") reuse live streams with zero extra subscriptions.
  assert.deepEqual(await envs.shellThreads(true, "local"), [{ id: "t-live", projectId: "proj-local", status: "idle" }]);
  assert.deepEqual(await envs.shellThreads(true, "env-local"), [{ id: "t-live", projectId: "proj-local", status: "idle" }]);
  assert.deepEqual(await envs.usageRoutines("local"), [{ id: "task-live", projectId: "proj-local", threadId: "main-local", lastRunStatus: "succeeded" }]);
  assert.equal(local.streams.length, 2, "must reuse active live streams without opening throwaway subscriptions");

  // 2. Fresh reads bypass live stream and open a dedicated subscribe-first stream, skipping enrichment snapshots.
  local.setStreamImpl((entry) => {
    if (entry.tag === "orchestration.subscribeShell") {
      queueMicrotask(() => {
        entry.emit({ kind: "snapshot", resolvedRepositoryIdentityRoots: {}, snapshot: { threads: [] } });
        entry.emit({ kind: "snapshot", snapshot: { threads: [{ id: "t-fresh", projectId: "proj-local", status: "running" }] } });
      });
    } else if (entry.tag === "scheduledTasks.subscribe") {
      queueMicrotask(() => entry.emit({ tasks: [{ id: "task-fresh", projectId: "proj-local", lastRunStatus: "running" }] }));
    }
  });
  const freshThreads = await envs.shellThreads(true, "local", { fresh: true });
  assert.deepEqual(freshThreads, [{ id: "t-fresh", projectId: "proj-local", status: "running" }]);
  assert.equal(local.streams.at(-1)!.cancelled, true, "throwaway stream must be cancelled cleanly");

  const freshTasks = await envs.usageRoutines("local", { fresh: true });
  assert.equal(freshTasks[0]!.lastRunStatus, "running");
  assert.equal(local.streams.at(-1)!.cancelled, true);

  // 3. omitIdleSubagents=false NEVER reuses the omitIdleSubagents=true live stream, and coalesces concurrent calls.
  const beforeFullCount = local.streams.length;
  let releaseFull!: () => void;
  local.setStreamImpl((entry) => {
    if (entry.tag === "orchestration.subscribeShell" && (entry.payload as { omitIdleSubagents?: boolean }).omitIdleSubagents === false) {
      releaseFull = () => entry.emit({
        kind: "snapshot",
        snapshot: { threads: [{ id: "t-with-idle-subagent", projectId: "proj-local", status: "idle" }] },
      });
    }
  });
  const [full1, full2] = await Promise.all([
    envs.shellThreads(false, "local"),
    envs.shellThreads(false, "local"),
    new Promise<void>((resolve) => setImmediate(() => { releaseFull(); resolve(); })),
  ]);
  assert.equal(local.streams.length, beforeFullCount + 1, "concurrent shellThreads(false) reads coalesce into one subscription");
  assert.deepEqual(full1, full2);
  assert.equal(full1[0]!.id, "t-with-idle-subagent");

  // 4. Remote machine NEVER reads localStreams and coalesces concurrent previewProjection shell lookups on its own client.
  let releaseRemoteShell!: () => void;
  remote.setStreamImpl((entry) => {
    if (entry.tag === "orchestration.subscribeShell") {
      releaseRemoteShell = () => entry.emit({
        kind: "snapshot",
        snapshot: {
          threads: [
            { id: "side-1", projectId: "proj-nas", status: "idle" },
            { id: "side-2", projectId: "proj-nas", status: "idle" },
          ],
        },
      });
    }
  });
  local.setCallImpl(async () => null);
  remote.setCallImpl(async (_tag, payload) => ({ turnItems: [{ ordinal: 1, text: `remote:${payload.threadId}` }] }));
  const pSide1 = envs.previewProjection("side-1");
  const pSide2 = envs.previewProjection("side-2");
  await new Promise((resolve) => setTimeout(resolve, 15));
  releaseRemoteShell();
  const [res1, res2] = await Promise.all([pSide1, pSide2]);
  assert.equal(remote.streams.filter((s) => s.tag === "orchestration.subscribeShell").length, 1, "concurrent side-chat previews share one remote shell read");
  assert.equal((res1 as any).turnItems[0].text, "remote:side-1");
  assert.equal((res2 as any).turnItems[0].text, "remote:side-2");

  // 5. Reconnected local client never reads live snapshot from the previous client instance.
  const reconnectedLocal = makeClient("local-2");
  reconnectedLocal.setStreamImpl((entry) => {
    if (entry.tag === "scheduledTasks.subscribe") {
      queueMicrotask(() => entry.emit({ tasks: [{ id: "task-reconnected", projectId: "proj-local" }] }));
    }
  });
  activeLocal = reconnectedLocal;
  const afterReconnect = await envs.usageRoutines("local");
  assert.equal(afterReconnect[0]!.id, "task-reconnected");

  keepShell.cancel();
  keepTasks.cancel();
  localStreams.close();
  pool.closeAll();
});

test("botWorkOn and gateway monitors coalesce concurrent background projections per machine without cross-machine collision", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-monitors-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));

  const local = makeClient("local");
  const remote = makeClient("nas");
  const pendingLocal: Array<() => void> = [];
  const pendingRemote: Array<() => void> = [];

  local.setCallImpl((tag, payload) => {
    if (tag === "orchestration.getThreadProjection") {
      return new Promise((resolve) => {
        pendingLocal.push(() => resolve({
          thread: { id: payload.threadId },
          subagents: [{ status: "running", title: "Remote job", remoteChild: { environmentId: "env-offline", threadId: "r-1", title: "Remote job" } }],
          runs: [],
          turnItems: [],
          providerTurns: [],
        }));
      });
    }
    return Promise.resolve({});
  });
  remote.setCallImpl((tag, payload) => {
    if (tag === "orchestration.getThreadProjection") {
      return new Promise((resolve) => {
        pendingRemote.push(() => resolve({
          thread: { id: payload.threadId },
          subagents: [],
          runs: [],
          turnItems: [],
          providerTurns: [],
        }));
      });
    }
    return Promise.resolve({});
  });
  local.setStreamImpl((entry) => {
    if (entry.tag === "orchestration.subscribeShell") {
      queueMicrotask(() => entry.emit({
        kind: "snapshot",
        snapshot: {
          threads: [{ id: "shared-raw-id", projectId: "proj-local", status: "running", activityRunStatus: "running", updatedAt: new Date().toISOString() }],
        },
      }));
    } else if (entry.tag === "scheduledTasks.subscribe") {
      queueMicrotask(() => entry.emit({ tasks: [] }));
    }
  });
  remote.setStreamImpl((entry) => {
    if (entry.tag === "orchestration.subscribeShell") {
      queueMicrotask(() => entry.emit({
        kind: "snapshot",
        snapshot: {
          threads: [{ id: "shared-raw-id", projectId: "proj-nas", status: "running", updatedAt: new Date().toISOString() }],
        },
      }));
    } else if (entry.tag === "scheduledTasks.subscribe") {
      queueMicrotask(() => entry.emit({ tasks: [] }));
    }
  });

  const pool = createEnvironmentPool({
    localConnect: async () => local.client,
    localDescriptor: async () => ({ environmentId: "env-local" }),
    localId: async () => "env-local",
    resolveEnvironment: async (id) => id === "env-nas"
      ? { baseUrl: "https://nas.ts.net", token: "tok-nas" }
      : { baseUrl: "http://127.0.0.1:3773", token: "tok-local" },
    createClient: () => remote.client,
  });

  const bots = [
    { slug: "alpha", name: "Alpha", projectId: "proj-local", mainThreadId: "shared-raw-id", environmentId: "local" } as any,
    { slug: "beta", name: "Beta", projectId: "proj-nas", mainThreadId: "shared-raw-id", environmentId: "env-nas" } as any,
  ];
  const rooms = { list: async () => [] } as any;
  const envs = createBotEnvironments({
    pool,
    listBots: async () => bots,
    rooms,
    localEnvironmentId: async () => "env-local",
    remoteOnly: false,
    settleEnabled: async () => false,
  });

  const monitors = createGatewayMonitors({
    appDir: dir,
    version: "0.1.49",
    remoteOnly: false,
    hasLocalToken: () => true,
    t3rpc: async () => local.client,
    environmentPool: pool,
    botWorkspace: { listBots: async () => bots, rosterBots: async () => bots } as any,
    rooms,
    settingsStore: { settingsOrDefaults: async () => ({ timezone: "UTC", beta: { projects: false } }) } as any,
    botsByEnvironment: envs.botsByEnvironment,
    shellThreads: envs.shellThreads,
    usageRoutines: envs.usageRoutines,
    autoUpdateStatus: async () => ({ auto: false }),
  });

  // Launch botWorkOn + scanWatchdog + usagePass.refresh concurrently!
  // Local "shared-raw-id" is requested by all three, remote "shared-raw-id" by botWorkOn + usagePass.
  const workPromise = envs.botWorkOn("env-offline");
  const watchdogPromise = monitors.scanWatchdog();
  const usagePromise = monitors.usagePass.refresh();

  await t.waitFor(() => {
    assert.equal(pendingLocal.length, 1);
    assert.equal(pendingRemote.length, 1);
  });
  await new Promise((resolve) => setTimeout(resolve, 15));

  assert.equal(
    local.calls.filter((c) => c.tag === "orchestration.getThreadProjection").length,
    1,
    "botWorkOn, scanWatchdog, and usagePass must coalesce into one local projection read",
  );
  assert.equal(
    remote.calls.filter((c) => c.tag === "orchestration.getThreadProjection").length,
    1,
    "remote botWorkOn and usagePass must coalesce into one remote projection read, isolated from local",
  );

  pendingLocal.shift()!();
  pendingRemote.shift()!();
  const [work] = await Promise.all([workPromise, watchdogPromise, usagePromise]);
  assert.deepEqual(work, [{ slug: "alpha", mainThreadId: "shared-raw-id", threads: [{ threadId: "r-1", title: "Remote job" }] }]);

  monitors.startTimers();
  monitors.stopTimers();
  pool.closeAll();
});

type EnvironmentOptions = Parameters<typeof createBotEnvironments>[0];
/** Previews over a real Bot registry, with one Bot on env-a and one on env-b. `hold` stalls the next roster read after it took its list. */
async function previewsOverRegistry(t: TestContext) {
  const botsRoot = await mkdtemp(path.join(tmpdir(), "preview-moves-"));
  t.after(() => rm(botsRoot, { recursive: true, force: true }));
  for (const [slug, activeEnvironmentId] of [["mover", "env-a"], ["other", "env-b"]]) {
    await mkdir(path.join(botsRoot, slug!, ".bot"), { recursive: true });
    await writeFile(path.join(botsRoot, slug!, ".bot", "bot.json"), JSON.stringify({ name: slug, createdAt: "2026-01-01T00:00:00Z", mainThreadId: `thread-${slug}`, activeEnvironmentId }));
  }
  const registry = createMainBotRegistry({ botsRoot });
  await registry.list();
  let gate: Promise<void> | null = null;
  const envs = createBotEnvironments({
    pool: { observeThreadProjection: async (env: string) => ({
      turnItems: [{ id: "reply", ordinal: 1, type: "assistant_message", text: `Reply from ${env}` }],
      runtimeRequests: env === "env-b" ? [{ id: "approve-on-b", kind: "command", status: "pending" }] : [],
    }) } as unknown as EnvironmentOptions["pool"],
    listBots: async () => {
      const held = gate;
      gate = null;
      const bots = await registry.list();
      await held;
      return bots;
    },
    rooms: { list: async () => [] }, localEnvironmentId: async () => null, remoteOnly: false, settleEnabled: async () => false,
  });
  return {
    registry,
    previews: createThreadPreviews({ projection: envs.previewProjection, nameFor: async () => () => null }),
    hold() {
      let release!: () => void;
      gate = new Promise((resolve) => { release = resolve; });
      return release;
    },
  };
}

test("a Bot moved while a preview is read shows its new machine's reply and approval", async (t) => {
  const { registry, previews, hold } = await previewsOverRegistry(t);
  const release = hold();
  const inFlight = previews({ "thread-mover": "before" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const moved = registry.save("mover", { activeEnvironmentId: "env-b" });
  const next = previews({ "thread-mover": "after" });
  await moved;
  release();
  await inFlight;
  for (const answer of [await next, await previews({ "thread-mover": "after" })]) {
    assert.equal(answer["thread-mover"]?.text, "Reply from env-b");
    assert.deepEqual(answer["thread-mover"]?.pendingRequestIds, ["approve-on-b"]);
  }
});

test("a roster read that stalls doesn't hold up other previews", { timeout: 5_000 }, async (t) => {
  const { previews, hold } = await previewsOverRegistry(t);
  const release = hold();
  const stalled = previews({ "thread-mover": "1" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await previews({ "thread-other": "1" }))["thread-other"]?.text, "Reply from env-b");
  release();
  assert.equal((await stalled)["thread-mover"]?.text, "Reply from env-a");
});
