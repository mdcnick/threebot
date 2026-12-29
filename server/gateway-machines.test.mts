import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { gatewayInvocation } from "../scripts/fixture.mts";
import { startFakeT3 } from "../scripts/fixture-t3.mts";
import { createDatabase } from "./db.mts";
import { primaryNodeAddress } from "./gateway-cluster.mts";
import { createRooms } from "./rooms.mts";
import { T3Client } from "./t3rpc.mts";
import { withTimeout } from "./timeout.mts";
import { createVault } from "./vault.mts";

async function home(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "threebot-machines-")));
  t.after(() => rm(root, { force: true, recursive: true, maxRetries: 10, retryDelay: 50 }));
  await mkdir(path.join(root, "bots/.botapp/machines"), { recursive: true });
  await writeFile(path.join(root, "bots/.botapp/settings.json"), JSON.stringify({ beta: { projects: true, settleBotThreads: true } }));
  return root;
}

async function start(root: string, extra: Record<string, string> = {}) {
  const { command, args, env } = gatewayInvocation(root, 0, 1);
  const child = spawn(command, args, { env: { ...env, T3_TOKEN: "", ...extra }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stderr.on("data", (chunk) => { log += chunk; });
  const closed = once(child, "close");
  const stop = async () => {
    const running = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null;
    try {
      if (running()) child.kill();
      try {
        await withTimeout(closed, 5000, "Gateway fixture did not close");
      } catch (error) {
        if (!running()) throw error;
        child.kill("SIGKILL");
        await withTimeout(closed, 5000, "Gateway fixture did not close after SIGKILL");
      }
    } finally {
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
    }
  };
  const listening = new Promise<string>((resolve) => {
    child.stdout.on("data", (chunk) => {
      log += chunk;
      const match = /bot gateway on (http:\/\/[^ ]+)/.exec(log);
      if (match) resolve(match[1]);
    });
  });
  let url: string;
  try {
    url = await withTimeout(Promise.race([
      listening, closed.then(() => { throw new Error("Gateway fixture exited before listening"); }),
    ]), 10_000, "Gateway fixture did not start listening");
  } catch (error) {
    // Even startup failures must release the pipes and filesystem handles before home() runs.
    await stop().catch(() => {});
    throw new Error(log || "Could not start the gateway fixture", { cause: error });
  }
  async function request(route: string, method = "GET", data?: unknown) {
    const response = await fetch(url + route, {
      method, headers: { "content-type": "application/json", connection: "close" }, signal: AbortSignal.timeout(10_000),
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const body = await response.json();
    assert.ok(response.ok, `${method} ${route} returned ${response.status}: ${JSON.stringify(body)}`);
    return body;
  }
  return { url, request, stop };
}

async function eventually(check: () => Promise<boolean>) {
  const until = Date.now() + 15_000;
  do { if (await check()) return; await delay(100); } while (Date.now() < until);
  assert.fail("Timed out waiting for the peer");
}

test("tokenless startup enters setup mode without routes and remote-only mode with a hand-configured route", async (t) => {
  const root = await home(t);
  const setupNode = await start(root);
  try {
    assert.equal((await setupNode.request("/api/health")).ok, true);
    assert.equal((await setupNode.request("/api/config")).needsT3Setup, true);
    assert.equal((await setupNode.request("/api/setup")).needsT3, true);
    assert.equal((await setupNode.request("/api/setup")).remoteOnly, false);
    assert.equal((await fetch(setupNode.url + "/t3/api/projects")).status, 503);
  } finally {
    await setupNode.stop();
  }
  const routes = path.join(root, "environments.json");
  await writeFile(routes, JSON.stringify({ offline: { baseUrl: "http://127.0.0.1:1", tokenFile: path.join(root, "peer-token") } }), { mode: 0o600 });
  const node = await start(root, { T3_ENVIRONMENTS_FILE: routes });
  try {
    assert.equal((await node.request("/api/health")).ok, true);
    assert.equal((await node.request("/api/config")).needsT3Setup, false);
    assert.equal((await node.request("/api/setup")).remoteOnly, true);
  } finally { await node.stop(); }
});

test("a gateway without a local token reads and maintains Bots on their paired T3", async (t) => {
  const root = await home(t);
  const fake = await startFakeT3(root, 0, { scenario: "latest-t3", environmentId: "paired" });
  let rpc: T3Client | undefined;
  let node: Awaited<ReturnType<typeof start>> | undefined;
  try {
    const tokenFile = path.join(root, "peer-token");
    const baseUrl = `http://127.0.0.1:${fake.port}`;
    await writeFile(tokenFile, "fixture-only", { mode: 0o600 });
    await writeFile(path.join(root, "bots/.botapp/machines/environments.json"), JSON.stringify({ paired: { baseUrl, tokenFile }, offline: { baseUrl: "http://127.0.0.1:1", tokenFile } }), { mode: 0o600 });
    for (const [slug, env] of [["alpha", "paired"], ["beta", "offline"]]) {
      const dir = path.join(root, "bots", slug, ".bot");
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "bot.json"), JSON.stringify({
        name: slug, mainThreadId: `thread-${slug}`, projectId: `project-${slug}`, activeEnvironmentId: env,
      }));
    }
    rpc = new T3Client({ baseUrl, token: "fixture-only", timeoutMs: 2000 });
    node = await start(root);
    assert.equal((await fetch(node.url + "/t3/api/projects")).status, 503);
    const previews = await node.request("/api/thread-previews", "POST", { stamps: { "thread-alpha": "test", "thread-alpha-child": "test", "thread-beta": "test" } });
    assert.ok(previews.previews["thread-alpha"]?.text);
    assert.ok(previews.previews["thread-alpha-child"]?.text);
    assert.equal(previews.previews["thread-beta"], undefined);
    const usage = await node.request("/api/usage/bots");
    assert.deepEqual(usage.rows.map((row: { bot: string; turns: number }) => [row.bot, row.turns]), [["alpha", 3]]);
    await rpc.connect();
    const thread = async (id: string) => (await rpc!.call("orchestration.getThreadProjection", { threadId: id })).thread;
    await eventually(async () => {
      const alpha = await thread("thread-alpha");
      return !!alpha.autoSettleDisabledAt && alpha.settledOverride === "settled";
    });
    // Both thread IDs exist on the paired server. Only Alpha belongs to it.
    assert.equal((await thread("thread-beta")).autoSettleDisabledAt, null);
    assert.equal((await thread("thread-beta")).settledOverride, null);
  } finally {
    rpc?.close();
    await Promise.allSettled([node?.stop(), fake.close()]);
  }
});

for (const [access, primaryUrl] of [["private", "https://192.168.10.11:9443"], ["public", "https://1.1.1.1:9443"]]) {
  test(`cluster status and join-code advertise the configured ${access} HTTPS origin`, async (t) => {
    const root = await home(t);
    const node = await start(root, { APP_URL: primaryUrl + "/app/" });
    try {
      const status = await node.request("/api/cluster/status");
      assert.equal(status.enabled, true);
      assert.deepEqual(status.peers, []);
      assert.equal(status.primaryUrl, primaryUrl);
      assert.equal(status.primaryUrlAccess, access);
      assert.equal(status.activeJoinCode, null);
      const invite = await node.request("/api/cluster/join-code", "POST");
      assert.equal(invite.primaryUrl, primaryUrl);
      assert.equal(invite.primaryUrlAccess, access);
      assert.equal(invite.clusterId, status.clusterId);
      assert.match(invite.code, /^TB-(?:[A-F0-9]{6}-){2}[A-F0-9]{6}$/);
      assert.deepEqual((await node.request("/api/cluster/status")).activeJoinCode, { expiresAt: invite.expiresAt });
    } finally {
      // Close SQLite and the child process before home() removes the fixture on Windows.
      await node.stop();
    }
  });
}

test("the node address uses active per-machine Serve and rejects a shared or inactive address", () => {
  const url = "https://primary.tail.ts.net:9443";
  const shared = "https://threebot.tail.ts.net";
  const service = { url: shared, name: "svc:threebot", enabled: true };
  assert.equal(primaryNodeAddress({ tailscale: { url, service, serving: true } }, shared), url);
  assert.equal(primaryNodeAddress({ tailscale: { url, service, serving: false } }, shared + "/"), null);
  assert.equal(primaryNodeAddress({ tailscale: { url, service, serving: false } }, "https://threebot.tail.ts.net."), null);
  assert.equal(primaryNodeAddress({ tailscale: { url, service, serving: false } }, "https://primary.tail.ts.net.:9443"), null);
  assert.equal(primaryNodeAddress({ tailscale: { service: { name: "svc:threebot", enabled: true } } }, shared), null);
  assert.equal(primaryNodeAddress({ tailscale: { enabled: true, running: false } }, "https://primary.tail.ts.net.:9443"), null);
  assert.equal(primaryNodeAddress({ tailscale: { fromEnv: true, running: true, dnsName: "primary.tail.ts.net" } }, url), null);
  const disabled = { tailscale: { enabled: false, running: true, savedServe: { dnsName: "primary.tail.ts.net", httpsPort: 9443 } } };
  assert.equal(primaryNodeAddress(disabled, "https://primary.tail.ts.net.:9443"), null);
  assert.equal(primaryNodeAddress(disabled, "https://primary.tail.ts.net:8443"), "https://primary.tail.ts.net:8443");
  const stopped = { tailscale: { running: false, savedServiceName: "svc:threebot", service: { enabled: false, url: null } } };
  assert.equal(primaryNodeAddress(stopped, "https://threebot.tail.ts.net."), null);
  assert.equal(primaryNodeAddress({ tailscale: { running: true, service: { enabled: false, url: shared } } }, shared), null);
  assert.equal(primaryNodeAddress({ tailscale: { running: false, service: { name: "svc:threebot", enabled: false, url: null } } }, shared), null);
  assert.equal(primaryNodeAddress({ tailscale: { url, service, serving: false } }, "https://private.gateway.example"), "https://private.gateway.example");
});

test("cluster peers import SQLite snapshots live, debounce local writes and retain them after restart", async (t) => {
  const leftHome = await home(t), rightHome = await home(t);
  const appDir = path.join(leftHome, "bots/.botapp");
  const db = createDatabase(path.join(appDir, "threebot.db"));
  const rooms = createRooms({ db, file: path.join(appDir, "rooms.json") });
  const room = await rooms.create({ name: "Original room", members: [] });
  db.close();
  // Node's --permission model forbids FileHandle.sync() on non-macOS fixtures (see scripts/fixture.mts).
  // Seed the Vault from the test process there so join-time key bootstrap and encrypted sync still run everywhere.
  const canGatewayVaultWrite = process.platform === "darwin";
  if (!canGatewayVaultWrite) {
    const { env: leftEnv } = gatewayInvocation(leftHome, 0, 1);
    const seedVault = createVault({ file: leftEnv.VAULT_FILE, keyFile: leftEnv.VAULT_KEY_FILE });
    await seedVault.create({ type: "login", website: "https://example.invalid", username: "fixture" });
  }
  const left = await start(leftHome, { THREEBOT_REMOTE_ONLY: "1" });
  try {
    let right = await start(rightHome, { THREEBOT_REMOTE_ONLY: "1" });
    try {
    // Prime the recipient's caches before it receives anything.
    assert.deepEqual((await right.request("/api/rooms")).rooms, []);
    assert.deepEqual((await right.request("/api/projects")).items, []);
    const { items: [item] } = await left.request("/api/projects/items", "POST", { items: [{ kind: "note", title: "Original note" }] });
    if (canGatewayVaultWrite) {
      await left.request("/api/vault", "POST", { type: "login", website: "https://example.invalid", username: "fixture" });
    }
    assert.equal((await left.request("/api/vault")).items[0].username, "fixture");
    assert.equal((await left.request("/api/cluster/status")).primaryUrl, null);
    const { code, primaryUrl } = await left.request("/api/cluster/join-code", "POST");
    assert.equal(primaryUrl, null);
    await right.request("/api/cluster/join", "POST", { peerUrl: left.url, code });
    assert.equal((await right.request("/api/projects")).items[0].title, "Original note");
    assert.equal((await right.request("/api/rooms")).rooms[0].name, "Original room");
    assert.equal((await right.request("/api/vault")).items[0].username, "fixture");
    const audit = (await right.request("/api/audit")).entries;
    assert.equal(audit[0].action, "cluster.join");
    assert.equal((await left.request("/api/audit")).entries[0].action, "cluster.join");
    assert.ok(!JSON.stringify(audit).includes(code));
    const file = path.join(appDir, "projects.json");
    const first = await stat(file);
    await left.request("/api/cluster/sync", "POST");
    assert.equal((await stat(file)).mtimeMs, first.mtimeMs);
    assert.equal(JSON.parse(await readFile(file, "utf8")).items[item.id].title, "Original note");

    await left.request(`/api/rooms/${room.id}`, "PATCH", { name: "Renamed room" });
    await left.request("/api/projects/delete", "POST", { ids: [item.id] });
    await eventually(async () => (await right.request("/api/projects")).items.length === 0 &&
      (await right.request("/api/rooms")).rooms[0].name === "Renamed room");
    if (canGatewayVaultWrite) {
      const login = (await right.request("/api/vault")).items[0];
      await right.request(`/api/vault/${login.id}`, "PUT", { username: "updated on peer" });
      await eventually(async () => (await left.request("/api/vault")).items[0].username === "updated on peer");
    }
    await left.request("/api/bots", "POST", { name: "Scout", label: "Cluster Bot" });
    await eventually(async () => (await right.request("/api/bots")).bots.some((bot: { label: string }) => bot.label === "Cluster Bot"));
    await right.stop();
    right = await start(rightHome, { THREEBOT_REMOTE_ONLY: "1" });
    assert.deepEqual((await right.request("/api/projects")).items, []);
    assert.equal((await right.request("/api/rooms")).rooms[0].name, "Renamed room");
    } finally { await right.stop(); }
  } finally { await left.stop(); }
});
