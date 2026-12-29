import assert from "node:assert/strict";
import { test } from "node:test";
import { createT3Adapter } from "./t3-adapter.mts";
import { createEnvironmentPool } from "./environment-pool.mts";
import type { T3Client } from "./t3rpc.mts";

function fakeClient(label: string) {
  const calls: Array<{ tag: string; payload: object }> = [];
  let closed = false;
  const listeners: Record<string, Array<() => void>> = {};
  const client = {
    ws: {
      readyState: WebSocket.OPEN as number,
      addEventListener: (event: string, fn: () => void) => { (listeners[event] ??= []).push(fn); },
    },
    connect: async () => {},
    close: () => { closed = true; client.ws.readyState = WebSocket.CLOSED; listeners.close?.forEach((fn) => fn()); },
    call: async (tag: string, payload: object = {}) => { calls.push({ tag, payload }); return { from: label, tag, payload }; },
    dispatch: async (command: object) => { calls.push({ tag: "dispatch", payload: command }); return { ok: true, from: label }; },
    stream: (tag: string, payload: unknown, onItem: (item: unknown) => void) => {
      calls.push({ tag, payload: payload as object });
      onItem({ from: label, tag });
      return { done: Promise.resolve(), cancel: () => {} };
    },
  };
  return { client: client as unknown as T3Client, calls, isClosed: () => closed };
}

test("routes local and local environmentId to localConnect, and remote ids to isolated remote clients", async () => {
  const local = fakeClient("local");
  const remotes = new Map<string, ReturnType<typeof fakeClient>>();
  let created = 0;

  const pool = createEnvironmentPool({
    localConnect: async () => local.client,
    localDescriptor: async () => ({ environmentId: "env-local", capabilities: { peerLinks: true, linkClientPairing: true } }),
    localId: async () => "env-local",
    resolveEnvironment: async (id) => {
      if (!id) return { baseUrl: "http://127.0.0.1:3773", token: "tok-local" };
      if (id === "env-nas") return { baseUrl: "https://nas.ts.net", token: "tok-nas" };
      throw Object.assign(new Error("unknown env"), { status: 403 });
    },
    createClient: (target) => {
      created++;
      const f = fakeClient(target.baseUrl);
      remotes.set(target.baseUrl, f);
      return f.client;
    },
    fetcher: async (url) => {
      if (url.endsWith("/.well-known/t3/environment")) {
        return Response.json({ environmentId: "env-nas", capabilities: { threadImport: true, linkThreadStream: true } });
      }
      return Response.json({ ok: true, url });
    },
  });

  // Plain null, "local", and local environmentId all use the local client.
  assert.deepEqual(await pool.call(null, "ping", {}), { from: "local", tag: "ping", payload: {} });
  assert.deepEqual(await pool.call("local", "ping", {}), { from: "local", tag: "ping", payload: {} });
  assert.deepEqual(await pool.call("env-local", "ping", {}), { from: "local", tag: "ping", payload: {} });
  assert.equal(created, 0);

  // Remote calls reuse one connection per environment and detect remote capabilities independently.
  assert.deepEqual(await pool.call("env-nas", "server.getSettings", {}), { from: "https://nas.ts.net", tag: "server.getSettings", payload: {} });
  assert.deepEqual(await pool.call("env-nas", "threadHandoff.options", { threadId: "t1" }), { from: "https://nas.ts.net", tag: "threadHandoff.options", payload: { threadId: "t1" } });
  assert.equal(created, 1);

  const nasCaps = await pool.adapter("env-nas").capabilities();
  assert.equal(nasCaps.threadImport, true);
  assert.equal(nasCaps.linkThreadStream, true);

  // Invalidating closes the socket and forces a fresh connection on next call.
  pool.invalidate("env-nas");
  assert.equal(remotes.get("https://nas.ts.net")?.isClosed(), true);
  await pool.call("env-nas", "ping", {});
  assert.equal(created, 2);

  pool.closeAll();
});

test("unreachable local T3 does not block calls to an online remote environment", async () => {
  const pool = createEnvironmentPool({
    localConnect: async () => { throw new Error("local T3 down"); },
    localDescriptor: async () => null,
    localId: async () => null,
    resolveEnvironment: async (id) => {
      if (id === "env-m5") return { baseUrl: "https://m5.ts.net", token: "tok-m5" };
      throw new Error("local down");
    },
    createClient: (target) => fakeClient(target.baseUrl).client,
    fetcher: async () => Response.json({ environmentId: "env-m5" }),
  });

  await assert.rejects(pool.call("local", "ping", {}), /local T3 down/);
  assert.deepEqual(await pool.call("env-m5", "ping", {}), { from: "https://m5.ts.net", tag: "ping", payload: {} });
});

test("observeThreadProjection coalesces concurrent reads per machine/client without caching or affecting direct fresh calls", async () => {
  const local = fakeClient("local");
  const nas = fakeClient("nas");
  const pending = new Map<string, Array<(value: unknown) => void>>();
  let localProjCalls = 0;
  let nasProjCalls = 0;

  (local.client as any).call = (tag: string, payload: Record<string, unknown> = {}) => {
    local.calls.push({ tag, payload });
    if (tag === "orchestration.getThreadProjection") {
      const seq = ++localProjCalls;
      return new Promise((resolve) => {
        const key = `local:${payload.threadId}`;
        const list = pending.get(key) ?? [];
        list.push((v) => resolve(v ?? { env: "local", threadId: payload.threadId, seq }));
        pending.set(key, list);
      });
    }
    return Promise.resolve({ from: "local", tag, payload });
  };
  (nas.client as any).call = (tag: string, payload: Record<string, unknown> = {}) => {
    nas.calls.push({ tag, payload });
    if (tag === "orchestration.getThreadProjection") {
      const seq = ++nasProjCalls;
      return new Promise((resolve) => {
        const key = `nas:${payload.threadId}`;
        const list = pending.get(key) ?? [];
        list.push((v) => resolve(v ?? { env: "nas", threadId: payload.threadId, seq }));
        pending.set(key, list);
      });
    }
    return Promise.resolve({ from: "nas", tag, payload });
  };

  let created = 0;
  const pool = createEnvironmentPool({
    localConnect: async () => local.client,
    localDescriptor: async () => ({ environmentId: "env-local" }),
    localId: async () => "env-local",
    resolveEnvironment: async (id) => {
      if (id === "env-nas") return { baseUrl: "https://nas.ts.net", token: "tok-nas" };
      return { baseUrl: "http://127.0.0.1:3773", token: "tok-local" };
    },
    createClient: () => {
      created++;
      return created === 1 ? nas.client : fakeClient("nas-reconnected").client;
    },
  });

  // Concurrent local observers (via null, "local", and localId) coalesce into ONE call,
  // while remote machine with the SAME raw threadId stays completely isolated,
  // AND direct fresh call() / adapter().getThreadProjection() bypasses coalescing!
  const o1 = pool.observeThreadProjection("local", "same-id");
  const o2 = pool.observeThreadProjection("env-local", "same-id");
  const o3 = pool.observeThreadProjection(null, "same-id");
  const oNas = pool.observeThreadProjection("env-nas", "same-id");
  const freshDirect = pool.call("local", "orchestration.getThreadProjection", { threadId: "same-id" });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(localProjCalls, 2, "three concurrent local observers share 1 call + 1 direct fresh call = 2");
  assert.equal(nasProjCalls, 1, "remote machine with same raw threadId stays isolated");

  for (const resolvers of pending.values()) while (resolvers.length) resolvers.shift()!(undefined);
  const [r1, r2, r3, rNas, rFresh] = await Promise.all([o1, o2, o3, oNas, freshDirect]);
  assert.deepEqual(r1, { env: "local", threadId: "same-id", seq: 1 });
  assert.deepEqual(r2, r1);
  assert.deepEqual(r3, r1);
  assert.deepEqual(rNas, { env: "nas", threadId: "same-id", seq: 1 });
  assert.deepEqual(rFresh, { env: "local", threadId: "same-id", seq: 2 });

  // Sequential observer call after completion is NOT cached (fresh RPC).
  const oNext = pool.observeThreadProjection("local", "same-id");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(localProjCalls, 3);
  pending.get("local:same-id")!.shift()!(undefined);
  assert.deepEqual(await oNext, { env: "local", threadId: "same-id", seq: 3 });

  // Invalidating a remote machine isolates the new client cleanly.
  pool.invalidate("env-nas");
  const afterInvalidate = await pool.observeThreadProjection("env-nas", "same-id");
  assert.deepEqual(afterInvalidate, { from: "nas-reconnected", tag: "orchestration.getThreadProjection", payload: { threadId: "same-id" } });

  pool.closeAll();
});

test("active shell reads skip repository enrichment, release the stream and keep the archive RPC separate", async () => {
  const { client, calls } = fakeClient("remote");
  let releases = 0;
  client.stream = (tag, input, emit) => {
    assert.equal(tag, "orchestration.subscribeShell");
    assert.deepEqual(input, { omitIdleSubagents: true });
    emit({ kind: "snapshot", resolvedRepositoryIdentityRoots: {}, snapshot: { threads: [], projects: [] } });
    emit({ kind: "snapshot", snapshot: { threads: [{ id: "thread" }], projects: [{ id: "project" }] } });
    return { done: Promise.resolve(), cancel: () => { releases++; } };
  };
  const adapter = createT3Adapter({ connect: async () => client, descriptor: async () => null });
  assert.equal((await adapter.getShellSnapshot()).threads?.[0].id, "thread");
  assert.equal(releases, 1);
  await adapter.getShellSnapshot(true);
  assert.deepEqual(calls.map(call => call.tag), ["orchestration.getArchivedShellSnapshot"]);
  client.stream = () => ({ done: Promise.resolve(), cancel: () => { releases++; } });
  await assert.rejects(adapter.getShellSnapshot(), /ended.*before its snapshot/);
  client.stream = () => ({ done: new Promise(() => {}), cancel: () => { releases++; } });
  await assert.rejects(adapter.getShellSnapshot(false, 20), /Timed out/);
  assert.equal(releases, 3);
});

test("a machine unpaired while its socket is opening doesn't keep that socket, and the next call uses the new pairing", async () => {
  let token = "old-token";
  let release!: () => void;
  const opening = new Promise<void>((resolve) => { release = resolve; });
  const made: { token: string; fake: ReturnType<typeof fakeClient> }[] = [];
  const pool = createEnvironmentPool({
    localConnect: async () => { throw new Error("not local"); }, localDescriptor: async () => null, localId: async () => "env-local",
    resolveEnvironment: async () => ({ baseUrl: "https://nas.ts.net", token }),
    createClient: (target) => {
      const fake = fakeClient(target.token);
      if (!made.length) (fake.client as { connect: () => Promise<void> }).connect = () => opening;
      made.push({ token: target.token, fake });
      return fake.client;
    },
  });
  const first = pool.connect("env-nas");
  first.catch(() => {});
  while (!made.length) await new Promise((resolve) => setImmediate(resolve));
  pool.invalidate("env-nas");
  token = "new-token";
  release();
  await assert.rejects(first, /connection changed/);
  assert.equal(made[0].fake.isClosed(), true, "a socket signed in with the removed pairing must not stay open");
  assert.deepEqual(await pool.call("env-nas", "ping"), { from: "new-token", tag: "ping", payload: {} });
  pool.closeAll();
});

test("reading a machine's descriptor doesn't hide that its pairing changed", async () => {
  let token = "old-token";
  const made: ReturnType<typeof fakeClient>[] = [];
  const pool = createEnvironmentPool({
    localConnect: async () => { throw new Error("not local"); }, localDescriptor: async () => null, localId: async () => "env-local",
    resolveEnvironment: async () => ({ baseUrl: "https://nas.ts.net", token }),
    createClient: (target) => { const fake = fakeClient(target.token); made.push(fake); return fake.client; },
    fetcher: async () => Response.json({ environmentId: "env-nas" }),
  });
  await pool.call("env-nas", "ping");
  token = "new-token";
  await pool.descriptor("env-nas");
  assert.deepEqual(await pool.call("env-nas", "ping"), { from: "new-token", tag: "ping", payload: {} });
  assert.equal(made[0].isClosed(), true);
  pool.closeAll();
});

for (const paired of [false, true]) {
  test(`a call that looked a machine up before it was ${paired ? "paired again" : "unpaired"} never connects with the old token`, async () => {
    let answer: () => Promise<{ baseUrl: string; token: string }>;
    let release!: () => void;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    let asked = 0;
    const old = { baseUrl: "https://nas.ts.net", token: "old-token" };
    answer = async () => { await slow; return old; };
    const made: { token: string; fake: ReturnType<typeof fakeClient> }[] = [];
    const pool = createEnvironmentPool({
      localConnect: async () => { throw new Error("not local"); }, localDescriptor: async () => null, localId: async () => "env-local",
      resolveEnvironment: () => { asked++; return answer(); },
      createClient: (target) => { const fake = fakeClient(target.token); made.push({ token: target.token, fake }); return fake.client; },
      fetcher: async () => Response.json({ environmentId: "env-nas", label: "stale" }),
    });
    const early = pool.connect("env-nas");
    early.catch(() => {});
    const earlyDescriptor = pool.descriptor("env-nas").catch(() => null);
    while (asked < 2) await new Promise((resolve) => setImmediate(resolve));
    pool.invalidate("env-nas");
    answer = async () => {
      if (!paired) throw Object.assign(new Error("Unknown machine"), { status: 403 });
      return { ...old, token: "new-token" };
    };
    const later = paired ? await pool.connect("env-nas") : null;
    release();
    await earlyDescriptor;
    if (paired) assert.equal(await early, later, "both callers share the new connection");
    else await assert.rejects(early, { status: 403 });
    assert.deepEqual(made.map(({ token, fake }) => [token, fake.isClosed()]), paired ? [["new-token", false]] : []);
    pool.closeAll();
  });
}
