// My Browser bridge: the module against a simulated extension over real WebSockets, with an injected clock.
// Gateway-level cases (Labs routes, origins, landing-only, sessions) are in gateway-wiring.test.mts.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import { BROWSER_WS_PATH, checkUrl, isExtensionOrigin, type BrowserCommand, type BrowserResult, type LeaseSnapshot, type UrlPolicy } from "../shared/browser-protocol.mts";
import { browserToolsAllowed, createBrowserBridge, createSelfPolicy, type BridgeTiming, type BrowserBotRef } from "./browser-bridge.mts";
import type { AuditInput } from "./db.mts";
import { withFileLock } from "./file-lock.mts";
import { createBrowserBridgeRoutes } from "./routes/browser-bridge.mts";

const ORIGIN = `chrome-extension://${"a".repeat(32)}`;
const ADA: BrowserBotRef = { slug: "ada", instance: "i1", name: "Ada" };
const BOB: BrowserBotRef = { slug: "bob", instance: "i2", name: "Bob" };

type Frame = Record<string, any>;

/** What the browser extension would do, one frame at a time. */
class Extension {
  ws: WebSocket;
  frames: Frame[] = [];
  closed: Promise<number>;
  #waiting: Array<() => void> = [];
  constructor(port: number, origin = ORIGIN) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}${BROWSER_WS_PATH}`, { origin });
    this.ws.on("message", (data) => { this.frames.push(JSON.parse(String(data))); this.#waiting.splice(0).forEach((wake) => wake()); });
    this.ws.on("error", () => {});
    this.closed = new Promise((resolve) => this.ws.on("close", (code) => resolve(code)));
  }
  opened() { return new Promise<void>((resolve, reject) => { this.ws.once("open", () => resolve()); this.ws.once("error", reject); }); }
  send(frame: Frame) { this.ws.send(JSON.stringify({ v: 1, ...frame })); }
  async next(type: string): Promise<Frame> {
    for (;;) {
      const index = this.frames.findIndex((frame) => frame.type === type);
      if (index >= 0) return this.frames.splice(index, 1)[0]!;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${type} frame`)), 3_000);
        this.#waiting.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  }
  /** Waits until everything sent before has been handled by the gateway. */
  async settled() { this.send({ type: "ping" }); await this.next("pong"); }
  answer(command: Frame, lease: LeaseSnapshot, data?: unknown) { this.send({ type: "result", id: command.id, ok: true, lease, data }); }
}

const snapshotOf = (leaseId: string, over: Partial<LeaseSnapshot> = {}): LeaseSnapshot =>
  ({ leaseId, epoch: 1, control: "bot", tabGroupId: 7, tabs: [{ tabId: 1, origin: "https://site.example" }], ...over });

async function setup(t: TestContext, { timing = {}, file }: { timing?: Partial<BridgeTiming>; file?: string } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "browser-bridge-"));
  const clock = { at: Date.parse("2026-01-01T00:00:00Z") };
  const labs = { on: true, gate: Promise.resolve() };
  const audit: AuditInput[] = [];
  const registry = file ?? path.join(dir, "browser-devices.json");
  const bridge = createBrowserBridge({
    file: registry, labOn: async () => { await labs.gate; return labs.on; }, recordAudit: (entry) => audit.push(entry), now: () => clock.at,
    self: () => ({ selfHosts: new Set(["bots.example.com"]), localNames: new Set(), localPorts: new Set([3780]) }),
    // Short enough that a test expecting a refusal fails fast if the command is sent instead.
    timing: { sweepMs: 10, commandMs: 2_000, openMs: 2_000, graceMs: 100, ...timing },
  });
  const routes = createBrowserBridgeRoutes({ bridge, labOn: async () => labs.on, canLogin: () => true, send: () => {}, requireJson: () => {}, readBody: async () => null, botRef: async () => null, instanceOf: () => "", toolsState: () => null, syncTools: async () => {} });
  const server = http.createServer();
  server.on("upgrade", (req, socket, head) => void routes.upgrade(req, socket, head));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const extensions: Extension[] = [];
  t.after(async () => {
    bridge.close();
    for (const extension of extensions) extension.ws.terminate();
    server.closeAllConnections();
    server.close();
    // A `lastSeenAt` write still queued would recreate the folder after it is removed.
    await withFileLock(registry, async () => {});
    await rm(dir, { recursive: true, force: true });
  });

  async function connect(origin = ORIGIN) {
    const extension = new Extension(port, origin);
    extensions.push(extension);
    await extension.opened();
    return extension;
  }
  async function pair(origin = ORIGIN) {
    const extension = await connect(origin);
    extension.send({ type: "pair", code: bridge.createPairingCode().code, label: "Brave · Linux" });
    const { deviceId, token } = await extension.next("paired");
    return { extension, deviceId: deviceId as string, token: token as string };
  }
  const hello = async (extension: Extension, device: { deviceId: string; token: string }, leases: LeaseSnapshot[] = []) => {
    extension.send({ type: "hello", deviceId: device.deviceId, token: device.token, extensionVersion: "0.1.0", leases });
    return extension.next("welcome");
  };
  /** A paired, connected browser that lets `bots` use it. */
  async function browser(bots: BrowserBotRef[] = [ADA], origin = ORIGIN) {
    const device = await pair(origin);
    await hello(device.extension, device);
    for (const bot of bots) await bridge.setBotAllowed(device.deviceId, bot, true);
    return device;
  }
  async function open(extension: Extension, bot = ADA, tabs?: LeaseSnapshot["tabs"], url = "https://site.example/page") {
    const running = bridge.run(bot, { op: "open", url });
    const command = await extension.next("lease.open");
    extension.answer(command, snapshotOf(command.leaseId, tabs ? { tabs } : {}));
    const result = await running;
    assert.ok(result.ok, JSON.stringify(result));
    return command.leaseId as string;
  }
  /** Runs a command and answers it as a well-behaved extension would. */
  async function run(extension: Extension, command: BrowserCommand & { lease: string }, snapshot = snapshotOf(command.lease), bot = ADA) {
    const running = bridge.run(bot, command);
    extension.answer(await extension.next("cmd"), snapshot, "data");
    return running;
  }
  return { dir, registry, bridge, clock, labs, audit, port, connect, pair, hello, browser, open, run };
}

const code = (result: BrowserResult) => (result.ok ? "ok" : result.error.code);
const snap = (lease: string): BrowserCommand & { lease: string } => ({ op: "snapshot", lease });
const click = (lease: string): BrowserCommand & { lease: string } => ({ op: "act", lease, action: { type: "click", ref: "e1" } });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("1: Labs off refuses the next command, ends leases and cuts sockets on the sweep", async (t) => {
  const ctx = await setup(t);
  const { extension } = await ctx.browser();
  const lease = await ctx.open(extension);
  ctx.labs.on = false;
  assert.equal(code(await ctx.bridge.run(ADA, snap(lease))), "labs_off");
  assert.equal(await extension.closed, 1001);
  assert.equal((await extension.next("lease.close")).reason, "labs_off");
  ctx.labs.on = true;
  assert.equal(code(await ctx.bridge.run(ADA, snap(lease))), "lease_ended");
});

test("6: a pairing code is single use, expires, is replaced and burns on the fifth failure", async (t) => {
  const ctx = await setup(t);
  const attempt = async (pairingCode: string) => {
    const extension = await ctx.connect();
    extension.send({ type: "pair", code: pairingCode, label: "x" });
    return Promise.race([extension.next("paired").then(() => "paired"), extension.closed]);
  };
  const first = ctx.bridge.createPairingCode().code;
  assert.match(first, /^[2-9A-HJ-NP-Z]{5}-[2-9A-HJ-NP-Z]{5}$/);
  assert.equal(await attempt(first.toLowerCase().replace("-", " ")), "paired");
  assert.equal(await attempt(first), 4401, "used");

  const expired = ctx.bridge.createPairingCode().code;
  ctx.clock.at += 10 * 60_000;
  assert.equal(await attempt(expired), 4401, "expired");

  const replaced = ctx.bridge.createPairingCode().code;
  const current = ctx.bridge.createPairingCode().code;
  assert.equal(await attempt(replaced), 4401, "replaced");
  assert.equal(await attempt(current), "paired");

  const burned = ctx.bridge.createPairingCode().code;
  for (let i = 0; i < 5; i++) assert.equal(await attempt("AAAAA-AAAAA"), 4401);
  assert.equal(await attempt(burned), 4401, "burned");
  assert.equal(ctx.bridge.overview().pairing, null);

  const twice = ctx.bridge.createPairingCode().code;
  const before = ctx.bridge.overview().devices.length;
  const results = await Promise.all([attempt(twice), attempt(twice)]);
  assert.deepEqual(results.sort(), [4401, "paired"]);
  assert.equal(ctx.bridge.overview().devices.length, before + 1);
});

test("7: the registry is private and holds neither the token nor the code", async (t) => {
  const ctx = await setup(t);
  const { code: pairingCode } = ctx.bridge.createPairingCode();
  const extension = await ctx.connect();
  extension.send({ type: "pair", code: pairingCode, label: "  Bra\u0007ve\u202e " + "x".repeat(80) });
  const { token } = await extension.next("paired");
  const text = await readFile(ctx.registry, "utf8");
  for (const secret of [token, pairingCode, pairingCode.replace("-", "")]) assert.ok(!text.includes(secret));
  const [device] = JSON.parse(text).devices;
  assert.equal(device.extensionOrigin, ORIGIN);
  assert.equal(device.label, ("Brave " + "x".repeat(80)).slice(0, 60));
  assert.deepEqual(device.allowedBots, []);
  if (process.platform !== "win32") assert.equal((await stat(ctx.registry)).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(ctx.bridge.overview().devices[0]!).sort(), ["allowedBots", "createdAt", "id", "label", "lastSeenAt", "online"]);
});

test("8: a file it doesn't know makes the bridge unavailable and is left byte for byte", async (t) => {
  const embedV3 = JSON.stringify([{ id: "old", origin: ORIGIN }]);
  for (const contents of ["{ not json", "", JSON.stringify({ version: 2, devices: [], blockedHosts: [] }), JSON.stringify({ version: 1, devices: [{}], blockedHosts: [] }), embedV3]) {
    const dir = await mkdtemp(path.join(tmpdir(), "browser-bad-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "browser-devices.json");
    await writeFile(file, contents);
    const ctx = await setup(t, { file });
    const unavailable = (error: { status?: number }) => error.status === 503;
    assert.throws(() => ctx.bridge.overview(), unavailable);
    assert.throws(() => ctx.bridge.createPairingCode(), unavailable);
    await assert.rejects(ctx.bridge.revokeDevice("dev_x"), unavailable);
    await assert.rejects(ctx.bridge.setBotAllowed("dev_x", ADA, true), unavailable);
    await assert.rejects(ctx.bridge.setBlockedHosts(["a.com"]), unavailable);
    await assert.rejects(ctx.connect(), /503/);
    assert.equal(code(await ctx.bridge.run(ADA, { op: "open", url: "https://a.com" })), "browser_error");
    assert.equal(await readFile(file, "utf8"), contents);
  }
});

test("10: a bad token, an unknown device and another origin get the same answer", async (t) => {
  const ctx = await setup(t);
  const device = await ctx.pair();
  const tries = [
    { origin: ORIGIN, deviceId: device.deviceId, token: "wrong" },
    { origin: ORIGIN, deviceId: "dev_0000000000000000", token: device.token },
    { origin: `chrome-extension://${"b".repeat(32)}`, deviceId: device.deviceId, token: device.token },
  ];
  for (const { origin, deviceId, token } of tries) {
    const extension = await ctx.connect(origin);
    extension.send({ type: "hello", deviceId, token, extensionVersion: "1", leases: [] });
    // Races the welcome so that letting it in fails instead of waiting for ever.
    assert.equal(await Promise.race([extension.closed, extension.next("welcome").then(() => "welcomed")]), 4401);
    assert.deepEqual(extension.frames, []);
  }
});

test("11: hello deadline, frame size, bad frames, versions and the 17th waiting socket", async (t) => {
  const ctx = await setup(t, { timing: { helloMs: 100 } });
  assert.equal(await (await ctx.connect()).closed, 4401, "no hello");
  const big = await ctx.connect();
  big.send({ type: "pair", code: "x", label: "y".repeat(17 * 1024) });
  assert.equal(await big.closed, 1009);
  for (const raw of ["not json", JSON.stringify({ v: 2, type: "hello" }), JSON.stringify({ v: 1, type: "ping" }), JSON.stringify({ v: 1, type: "nope" })]) {
    const extension = await ctx.connect();
    extension.ws.send(raw);
    assert.equal(await extension.closed, 4426, raw);
  }
  // Only `hello` may be larger than 16 KiB before `welcome`, and it has its own cap.
  const huge = await ctx.connect();
  huge.send({ type: "hello", deviceId: "d", token: "t", extensionVersion: "y".repeat(129 * 1024), leases: [] });
  assert.equal(await huge.closed, 1009);
  const slow = await setup(t);
  const waiting = [];
  for (let i = 0; i < 16; i++) waiting.push(await slow.connect());
  // The 17th is let in and the oldest one goes: strangers can't hold the door shut.
  const newcomer = await slow.connect();
  await waiting[0]!.closed;
  assert.equal(waiting[1]!.ws.readyState, WebSocket.OPEN);
  assert.equal(newcomer.ws.readyState, WebSocket.OPEN);
  await slow.browser();
});

test("12: revoking cuts the socket and leases, and the token stays dead after a restart", async (t) => {
  const ctx = await setup(t);
  const device = await ctx.browser();
  const lease = await ctx.open(device.extension);
  assert.equal(await ctx.bridge.revokeDevice(device.deviceId), true);
  assert.equal(await device.extension.closed, 4403);
  assert.equal(code(await ctx.bridge.run(ADA, snap(lease))), "lease_ended");
  assert.equal(await ctx.bridge.revokeDevice(device.deviceId), false);
  const restarted = await setup(t, { file: ctx.registry });
  const again = await restarted.connect();
  again.send({ type: "hello", deviceId: device.deviceId, token: device.token, extensionVersion: "1", leases: [] });
  assert.equal(await again.closed, 4401);
});

// Read-only folders don't stop writes on Windows or for root.
test("12: a revocation that can't be saved still keeps the browser out", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const ctx = await setup(t);
  const device = await ctx.browser();
  await sleep(30);
  await chmod(ctx.dir, 0o500);
  try {
    await assert.rejects(ctx.bridge.revokeDevice(device.deviceId), (error: Error & { status?: number }) => error.status === 500 && /after a restart/.test(error.message));
    assert.equal(await device.extension.closed, 4403);
    const again = await ctx.connect();
    again.send({ type: "hello", deviceId: device.deviceId, token: device.token, extensionVersion: "1", leases: [] });
    // Races the welcome so that letting it in fails instead of waiting for ever.
    assert.equal(await Promise.race([again.closed, again.next("welcome").then(() => "welcomed")]), 4401);
    assert.deepEqual(ctx.bridge.overview().devices, []);
  } finally {
    await chmod(ctx.dir, 0o700);
  }
});

test("13: a second socket replaces the first, whose late close changes nothing", async (t) => {
  const ctx = await setup(t);
  const device = await ctx.browser();
  const lease = await ctx.open(device.extension);
  const second = await ctx.connect();
  const welcome = await ctx.hello(second, device, [snapshotOf(lease)]);
  assert.deepEqual(welcome.leases, [lease]);
  assert.equal(await device.extension.closed, 4409);
  await sleep(30);
  assert.equal(ctx.bridge.overview().devices[0]!.online, true);
  assert.equal(code(await ctx.run(second, snap(lease))), "ok");
});

test("14: only an allowed Bot opens; losing permission ends its leases; a new Bot with the slug has none", async (t) => {
  const ctx = await setup(t);
  const device = await ctx.browser([]);
  assert.equal(code(await ctx.bridge.run(ADA, { op: "open", url: "https://a.com" })), "bot_not_allowed");
  await ctx.bridge.setBotAllowed(device.deviceId, ADA, true);
  const lease = await ctx.open(device.extension);
  const reborn = { ...ADA, instance: "i9" };
  assert.equal(code(await ctx.bridge.run(reborn, { op: "open", url: "https://a.com" })), "bot_not_allowed");
  assert.equal(code(await ctx.bridge.run(reborn, snap(lease))), "no_lease");
  await ctx.bridge.setBotAllowed(device.deviceId, ADA, false);
  assert.equal((await device.extension.next("lease.close")).reason, "bot_not_allowed");
  const after = await ctx.bridge.run(ADA, snap(lease));
  assert.ok(!after.ok && after.error.code === "lease_ended" && after.error.reason === "bot_not_allowed");
});

test("15: another Bot's lease looks exactly like one that doesn't exist, ended or not", async (t) => {
  const ctx = await setup(t);
  const { extension } = await ctx.browser([ADA, BOB]);
  const lease = await ctx.open(extension);
  assert.deepEqual(await ctx.bridge.run(BOB, snap(lease)), await ctx.bridge.run(BOB, snap("nothing")));
  assert.ok((await ctx.bridge.run(ADA, { op: "close", lease })).ok);
  assert.deepEqual(await ctx.bridge.run(BOB, snap(lease)), await ctx.bridge.run(BOB, snap("nothing")));
});

test("16: a tab outside the lease, or already in another lease, is refused", async (t) => {
  const ctx = await setup(t);
  const { extension } = await ctx.browser([ADA, BOB]);
  const mine = await ctx.open(extension);
  assert.equal(code(await ctx.bridge.run(ADA, { op: "snapshot", lease: mine, tab: 99 })), "tab_not_in_lease");
  const other = await ctx.open(extension, BOB, [{ tabId: 2, origin: "https://site.example" }]);
  extension.send({ type: "lease.update", lease: snapshotOf(other, { tabs: [{ tabId: 2, origin: "https://site.example" }, { tabId: 1, origin: "https://site.example" }] }) });
  await extension.settled();
  assert.equal(code(await ctx.bridge.run(BOB, { op: "snapshot", lease: other, tab: 1 })), "tab_not_in_lease");
});

test("17: stop or take over while a command runs drops the late result", async (t) => {
  const ctx = await setup(t);
  const { extension } = await ctx.browser();
  let tabId = 0;
  for (const [interrupt, expected] of [
    [(lease: string) => ({ type: "lease.ended", leaseId: lease, reason: "stopped" }), "lease_ended"],
    [(lease: string) => ({ type: "lease.update", lease: snapshotOf(lease, { epoch: 2, control: "human" }) }), "human_in_control"],
    [(lease: string) => ({ type: "lease.update", lease: snapshotOf(lease, { epoch: 3 }) }), "stale_epoch"],
  ] as const) {
    const tabs = [{ tabId: ++tabId, origin: "https://site.example" }];
    const lease = await ctx.open(extension, ADA, tabs);
    const running = ctx.bridge.run(ADA, snap(lease));
    const command = await extension.next("cmd");
    assert.equal(command.epoch, 1);
    extension.send(interrupt(lease));
    extension.answer(command, snapshotOf(lease, { tabs }), "secret page");
    const result = await running;
    assert.equal(code(result), expected);
    assert.ok(!JSON.stringify(result).includes("secret page"));
    await ctx.bridge.run(ADA, { op: "close", lease });
  }
});

test("18 and 21: taking control blocks the Bot, also when it happened offline; handing back needs a snapshot", async (t) => {
  const ctx = await setup(t);
  const device = await ctx.browser();
  const lease = await ctx.open(device.extension);
  assert.equal(code(await ctx.run(device.extension, snap(lease))), "ok");
  device.extension.ws.close();
  await device.extension.closed;
  await sleep(30);
  assert.equal(code(await ctx.bridge.run(ADA, snap(lease))), "device_offline");
  const again = await ctx.connect();
  await ctx.hello(again, device, [snapshotOf(lease, { epoch: 2, control: "human" })]);
  assert.equal(code(await ctx.bridge.run(ADA, click(lease))), "human_in_control");
  again.send({ type: "lease.update", lease: snapshotOf(lease, { epoch: 3 }) });
  await again.settled();
  assert.equal(code(await ctx.bridge.run(ADA, click(lease))), "snapshot_required");
  assert.equal(code(await ctx.run(again, snap(lease), snapshotOf(lease, { epoch: 3 }))), "ok");
  assert.equal(code(await ctx.run(again, click(lease), snapshotOf(lease, { epoch: 3 }))), "ok");
});

test("19: an older epoch is ignored and an ended lease never comes back", async (t) => {
  const ctx = await setup(t);
  const device = await ctx.browser();
  const lease = await ctx.open(device.extension);
  device.extension.send({ type: "lease.update", lease: snapshotOf(lease, { epoch: 0, control: "human", tabs: [] }) });
  await device.extension.settled();
  assert.equal(code(await ctx.run(device.extension, snap(lease))), "ok");
  device.extension.send({ type: "lease.ended", leaseId: lease, reason: "group_closed" });
  device.extension.send({ type: "lease.update", lease: snapshotOf(lease, { epoch: 9 }) });
  assert.equal((await device.extension.next("lease.close")).reason, "group_closed");
  const again = await ctx.connect();
  assert.deepEqual((await ctx.hello(again, device, [snapshotOf(lease, { epoch: 9 })])).leases, []);
  const result = await ctx.bridge.run(ADA, snap(lease));
  assert.ok(!result.ok && result.error.code === "lease_ended" && result.error.reason === "group_closed");
});

test("20: reconciliation on hello: missing, epoch gone back, adopted and unknown", async (t) => {
  const ctx = await setup(t);
  const device = await ctx.browser();
  const missing = await ctx.open(device.extension, ADA, [{ tabId: 1, origin: "https://site.example" }]);
  const regressed = await ctx.open(device.extension, ADA, [{ tabId: 2, origin: "https://site.example" }]);
  const adopted = await ctx.open(device.extension, ADA, [{ tabId: 3, origin: "https://site.example" }]);
  const again = await ctx.connect();
  const welcome = await ctx.hello(again, device, [
    snapshotOf(regressed, { epoch: 0 }),
    snapshotOf(adopted, { epoch: 4, tabGroupId: 12, tabs: [{ tabId: 30, origin: "https://site.example" }] }),
    snapshotOf("unknown-lease"),
  ]);
  assert.deepEqual(welcome.leases, [adopted]);
  const reason = async (lease: string) => { const result = await ctx.bridge.run(ADA, snap(lease)); return !result.ok && result.error.reason; };
  assert.equal(await reason(missing), "browser_lost");
  assert.equal(await reason(regressed), "epoch_regression");
  assert.equal(code(await ctx.bridge.run(ADA, snap("unknown-lease"))), "no_lease");
  assert.equal(code(await ctx.bridge.run(ADA, click(adopted))), "snapshot_required");
  const result = await ctx.run(again, { op: "snapshot", lease: adopted, tab: 30 }, snapshotOf(adopted, { epoch: 4, tabs: [{ tabId: 30, origin: "https://site.example" }] }));
  assert.ok(result.ok && result.tab === 30);
});

test("22: an unanswered or cut action is ambiguous and not retryable; a snapshot is", async (t) => {
  const ctx = await setup(t, { timing: { commandMs: 60, graceMs: 20 } });
  const device = await ctx.browser();
  const lease = await ctx.open(device.extension);
  assert.equal(code(await ctx.run(device.extension, snap(lease))), "ok");
  const act = await ctx.bridge.run(ADA, click(lease));
  assert.ok(!act.ok && act.error.code === "ambiguous_outcome" && !act.error.retryable);
  assert.equal(code(await ctx.bridge.run(ADA, click(lease))), "snapshot_required");
  const read = await ctx.bridge.run(ADA, snap(lease));
  assert.ok(!read.ok && read.error.code === "timeout" && read.error.retryable);

  const running = ctx.bridge.run(ADA, snap(lease));
  await device.extension.next("cmd");
  assert.equal(code(await ctx.bridge.run(ADA, snap(lease))), "lease_busy");
  device.extension.ws.terminate();
  const cut = await running;
  assert.ok(!cut.ok && cut.error.code === "device_offline" && cut.error.retryable);
});

test("23: an unanswered open closes the group, and a late answer revives nothing", async (t) => {
  const ctx = await setup(t, { timing: { openMs: 60, graceMs: 20 } });
  const { extension } = await ctx.browser();
  const running = ctx.bridge.run(ADA, { op: "open", url: "https://a.com" });
  const command = await extension.next("lease.open");
  assert.equal(code(await running), "timeout");
  assert.equal((await extension.next("lease.close")).leaseId, command.leaseId);
  extension.answer(command, snapshotOf(command.leaseId));
  extension.send({ type: "lease.update", lease: snapshotOf(command.leaseId) });
  assert.equal((await extension.next("lease.close")).reason, "open_failed");
  assert.equal(code(await ctx.bridge.run(ADA, snap(command.leaseId))), "lease_ended");
});

const policy: UrlPolicy = { blockedHosts: ["bank.com"], selfHosts: new Set(["box.tail1.ts.net", "bots.example.com"]), localNames: new Set(["192.168.1.9", "nas.local"]), localPorts: new Set([3780, 3773]) };
const reason = (url: string) => { const verdict = checkUrl(url, policy); return verdict.ok ? "ok" : verdict.reason; };

test("24: only http and https without credentials", () => {
  for (const url of ["chrome://settings", `chrome-extension://${"a".repeat(32)}/x`, "file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "view-source:https://a.com", "blob:https://a.com/x", "about:blank", "devtools://x", "ftp://a.com"]) assert.equal(reason(url), "scheme", url);
  assert.equal(reason("nope"), "invalid");
  assert.equal(reason("https://user:pw@a.com/"), "credentials");
});

test("24: Threebot and T3 Code are never a target, however loopback is spelled", () => {
  for (const host of ["127.0.0.1", "127.1", "2130706433", "0x7f000001", "127.8.9.1", "localhost", "LOCALHOST.", "work.localhost", "[::1]", "[::ffff:127.0.0.1]", "[::ffff:192.168.1.9]", "0.0.0.0", "[::]", "192.168.1.9", "nas.local"]) assert.equal(reason(`http://${host}:3780/`), "self", host);
  assert.equal(reason("http://127.0.0.1:3773/"), "self");
  assert.equal(reason("https://box.tail1.ts.net/?page=settings"), "self");
  assert.equal(reason("https://box.tail1.ts.net./"), "self");
  assert.equal(reason("https://bots.example.com:443/"), "self");
  assert.equal(checkUrl("https://[::ffff:203.0.113.5]:8443/", { ...policy, selfHosts: new Set(["203.0.113.5:8443"]) }).ok, false);
  assert.equal(reason("http://localhost:5173/"), "ok");
  assert.equal(reason("https://box.tail1.ts.net:5173/"), "ok");
});

test("24: a blocked host covers subdomains and the trailing dot, not lookalikes; extension origins", () => {
  for (const url of ["https://bank.com/", "https://www.bank.com/", "https://BANK.com./"]) assert.equal(reason(url), "blocked_host", url);
  assert.equal(reason("https://notbank.com/"), "ok");
  assert.equal(isExtensionOrigin(ORIGIN), true);
  for (const origin of [undefined, "null", "https://a.com", `chrome-extension://${"a".repeat(31)}`, `chrome-extension://${"z".repeat(32)}`, `${ORIGIN}/`]) assert.equal(isExtensionOrigin(origin), false);
});

test("24: the gateway's own addresses include the public ones it has to ask for", async () => {
  const self = createSelfPolicy({
    urls: () => ["https://bots.example.com", "http://127.0.0.1:3773", ""], ports: () => [3780, 0, 3773], env: { ALLOWED_HOSTS: "nas.lan" },
    remote: async () => ({ urls: ["https://box.tail1.ts.net:8443"], names: ["box.tail1.ts.net", "fd7a:0:0::1"] }),
  });
  const found = { blockedHosts: [], ...await self() };
  for (const url of ["https://bots.example.com", "https://box.tail1.ts.net:8443", "http://box.tail1.ts.net:3780", "http://nas.lan:3780", "http://[fd7a::1]:3773"]) {
    assert.deepEqual(checkUrl(url, found), { ok: false, reason: "self" }, url);
  }
  assert.equal(found.localPorts.has(0), false);
});

test("24: Tailscale's name stays protected while its CLI answers nothing", async () => {
  let at = 0, up = true;
  const self = createSelfPolicy({
    urls: () => [], ports: () => [3780], env: {}, now: () => at,
    remote: async () => (up ? { urls: ["https://box.t.ts.net"], names: ["box.t.ts.net"] } : { urls: [], names: [] }),
  });
  const verdict = async () => checkUrl("https://box.t.ts.net", { blockedHosts: [], ...await self() }).ok;
  assert.equal(await verdict(), false);
  up = false;
  at += 31_000;
  assert.equal(await verdict(), false);
});

test("24: the Bot can't open a blocked or own address, and a tab that navigates there stops being readable", async (t) => {
  const ctx = await setup(t);
  const device = await ctx.browser();
  await ctx.bridge.setBlockedHosts(["Bank.example.", "bücher.de"]);
  // The address the extension came in by is Threebot too.
  for (const url of ["https://bank.example", "https://xn--bcher-kva.de", "https://bots.example.com", `http://localhost:3780`, `http://127.0.0.1:${ctx.port}`, "file:///etc/passwd"]) {
    assert.equal(code(await ctx.bridge.run(ADA, { op: "open", url })), "url_blocked", url);
  }
  await assert.rejects(ctx.bridge.setBlockedHosts(["a.com/path"]), (error: { status?: number }) => error.status === 400);
  const lease = await ctx.open(device.extension);
  assert.equal(code(await ctx.bridge.run(ADA, { op: "act", lease, action: { type: "navigate", url: "https://bank.example" } })), "url_blocked");
  // Redirected mid-command: the data is dropped.
  const blocked = snapshotOf(lease, { tabs: [{ tabId: 1, origin: "https://bank.example" }] });
  const redirected = await ctx.run(device.extension, snap(lease), blocked);
  assert.equal(code(redirected), "url_blocked");
  assert.ok(!JSON.stringify(redirected).includes("data"));
  assert.equal(code(await ctx.bridge.run(ADA, snap(lease))), "url_blocked");
  // A redirect while opening closes the group.
  const running = ctx.bridge.run(ADA, { op: "open", url: "https://ok.example" });
  const command = await device.extension.next("lease.open");
  device.extension.answer(command, snapshotOf(command.leaseId, { tabs: [{ tabId: 5, origin: "https://www.bank.example" }] }));
  assert.equal(code(await running), "url_blocked");
  assert.equal((await device.extension.next("lease.close")).leaseId, command.leaseId);
});

test("25: with two allowed browsers, open asks which one", async (t) => {
  const ctx = await setup(t);
  const first = await ctx.browser();
  const second = await ctx.browser();
  const result = await ctx.bridge.run(ADA, { op: "open", url: "https://a.com" });
  assert.ok(!result.ok && result.error.code === "multiple_devices");
  assert.deepEqual(result.error.devices!.map((device) => device.id), [first.deviceId, second.deviceId]);
  const running = ctx.bridge.run(ADA, { op: "open", url: "https://a.com", device: second.deviceId });
  const command = await second.extension.next("lease.open");
  second.extension.answer(command, snapshotOf(command.leaseId));
  assert.ok((await running).ok);
});

test("26: the audit log never holds content, and repeated rejections are one row", async (t) => {
  const ctx = await setup(t);
  const device = await ctx.browser();
  const lease = await ctx.open(device.extension, ADA, undefined, "https://site.example/SENTINEL-path?q=SENTINEL-query");
  await ctx.run(device.extension, snap(lease));
  const running = ctx.bridge.run(ADA, { op: "act", lease, action: { type: "type", ref: "SENTINEL-ref", text: "SENTINEL-text" } });
  const command = await device.extension.next("cmd");
  device.extension.send({ type: "result", id: command.id, ok: false, error: { code: "browser_error", message: "SENTINEL-error" } });
  assert.equal(code(await running), "browser_error");
  await ctx.bridge.run(ADA, { op: "open", url: "https://SENTINEL-user:SENTINEL-pw@a.com/SENTINEL" });
  await ctx.bridge.run(ADA, { op: "snapshot", lease: "SENTINEL-lease" });
  for (let i = 0; i < 100; i++) {
    const bad = await ctx.connect();
    bad.send({ type: "hello", deviceId: device.deviceId, token: "SENTINEL-token", extensionVersion: "1", leases: [] });
    await bad.closed;
  }
  ctx.clock.at += 60_000;
  device.extension.send({ type: "ping" });
  await sleep(50);
  const rows = JSON.stringify(ctx.audit);
  assert.ok(!rows.includes("SENTINEL"), rows);
  assert.ok(!rows.includes(device.token));
  const rejections = ctx.audit.filter((row) => row.action === "browser.rejected");
  assert.deepEqual(rejections.map((row) => row.details), [{ reason: "bad_token", count: 100 }]);
  const act = ctx.audit.find((row) => row.action === "browser.act")!;
  assert.equal(act.status, "error");
  assert.equal(act.target, "site.example");
  assert.deepEqual(Object.keys(act.details!).sort(), ["code", "device", "lease", "ms", "verb"]);
  assert.equal(String(act.details!.lease), lease.slice(0, 8));
  assert.deepEqual([...new Set(ctx.audit.map((row) => row.action))].sort(), ["browser.act", "browser.bot_allowed", "browser.open", "browser.paired", "browser.pairing_code", "browser.rejected", "browser.snapshot"]);
});

test("leases expire after 30 idle minutes, but not while a connected person holds control", async (t) => {
  const ctx = await setup(t, { timing: { silenceMs: Number.MAX_SAFE_INTEGER } });
  const { extension } = await ctx.browser();
  const idle = await ctx.open(extension, ADA, [{ tabId: 1, origin: "https://site.example" }]);
  const held = await ctx.open(extension, ADA, [{ tabId: 2, origin: "https://site.example" }]);
  extension.send({ type: "lease.update", lease: snapshotOf(held, { epoch: 2, control: "human" }) });
  await extension.settled();
  ctx.clock.at += 31 * 60_000;
  assert.equal((await extension.next("lease.close")).reason, "expired");
  assert.equal(code(await ctx.bridge.run(ADA, snap(idle))), "lease_ended");
  assert.equal(code(await ctx.bridge.run(ADA, snap(held))), "human_in_control");
});

test("a silent socket is dropped, tabs can be added and closed, and malformed commands are refused", async (t) => {
  const ctx = await setup(t);
  const { extension, deviceId } = await ctx.browser();
  const lease = await ctx.open(extension);
  for (const command of [{ op: "eval", lease }, { op: "act", lease, action: { type: "eval", ref: "e1" } }, { op: "open" }, { op: "snapshot", lease, tab: -1 }, null]) {
    assert.equal(code(await ctx.bridge.run(ADA, command as BrowserCommand)), "invalid_arguments");
  }
  const two = [{ tabId: 1, origin: "https://site.example" }, { tabId: 2, origin: "https://b.example" }];
  const added = await ctx.run(extension, { op: "open", url: "https://b.example", lease }, snapshotOf(lease, { tabs: two }));
  assert.ok(added.ok && added.tab === 2);
  assert.equal(code(await ctx.bridge.run(ADA, snap(lease))), "invalid_arguments", "which tab?");
  const closed = await ctx.run(extension, { op: "close", lease, tab: 2 }, snapshotOf(lease));
  assert.ok(closed.ok && closed.tab === 2);
  ctx.clock.at += 50_000;
  await extension.closed;
  assert.equal(ctx.bridge.overview().devices.find((device) => device.id === deviceId)!.online, false);
});

const BANK = "https://bank.example";
const tabList = (...ids: number[]) => ids.map((tabId) => ({ tabId, origin: "https://site.example" }));

test("data read on a blocked site is dropped even when the tab has moved on by the time it's answered", async (t) => {
  const ctx = await setup(t);
  const { extension } = await ctx.browser();
  await ctx.bridge.setBlockedHosts(["bank.example"]);
  const bank = [{ tabId: 1, origin: BANK }];
  /** Answers `command` from the bank, then moves the tab away before the gateway looks at the answer. */
  const race = async (command: Frame, running: Promise<BrowserResult>) => {
    let release!: () => void;
    ctx.labs.gate = new Promise<void>((resolve) => { release = resolve; });
    extension.answer(command, snapshotOf(command.leaseId, { tabs: bank }), "BANK BALANCE");
    extension.send({ type: "lease.update", lease: snapshotOf(command.leaseId) });
    await extension.settled();
    release();
    const result = await running;
    assert.equal(code(result), "url_blocked");
    assert.ok(!JSON.stringify(result).includes("BANK"));
  };
  const lease = await ctx.open(extension);
  const reading = ctx.bridge.run(ADA, snap(lease));
  await race(await extension.next("cmd"), reading);
  await ctx.bridge.run(ADA, { op: "close", lease });
  const opening = ctx.bridge.run(ADA, { op: "open", url: "https://site.example" });
  await race(await extension.next("lease.open"), opening);
});

test("the answer names the origin the data was read from, not where the tab went next", async (t) => {
  const ctx = await setup(t);
  const { extension } = await ctx.browser();
  const lease = await ctx.open(extension);
  let release!: () => void;
  const running = ctx.bridge.run(ADA, snap(lease));
  const command = await extension.next("cmd");
  ctx.labs.gate = new Promise<void>((resolve) => { release = resolve; });
  extension.answer(command, snapshotOf(lease), "page");
  extension.send({ type: "lease.update", lease: snapshotOf(lease, { tabs: [{ tabId: 1, origin: "https://next.example" }] }) });
  await extension.settled();
  release();
  const result = await running;
  assert.ok(result.ok && result.origin === "https://site.example" && result.data === "page");
});

test("a snapshot unlocks only its own tab, after a change of hands and after an ambiguous action", async (t) => {
  const ctx = await setup(t, { timing: { commandMs: 200 } });
  const { extension } = await ctx.browser();
  const tabs = tabList(1, 2);
  const lease = await ctx.open(extension, ADA, tabs);
  const same = snapshotOf(lease, { epoch: 3, tabs });
  extension.send({ type: "lease.update", lease: snapshotOf(lease, { epoch: 2, control: "human", tabs }) });
  extension.send({ type: "lease.update", lease: same });
  await extension.settled();
  const press = (tab: number): BrowserCommand & { lease: string } => ({ op: "act", lease, tab, action: { type: "press", key: "Enter" } });
  const look = (tab: number) => ctx.run(extension, { op: "snapshot", lease, tab }, same);
  assert.equal(code(await look(2)), "ok");
  assert.equal(code(await ctx.bridge.run(ADA, press(1))), "snapshot_required");
  assert.equal(code(await look(1)), "ok");
  assert.equal(code(await ctx.bridge.run(ADA, press(1))), "ambiguous_outcome");
  extension.frames.length = 0;
  assert.equal(code(await look(2)), "ok");
  assert.equal(code(await ctx.bridge.run(ADA, press(1))), "snapshot_required");
  assert.equal(code(await ctx.run(extension, press(2), same)), "ok", "tab 2 was looked at and nothing happened to it");
});

test("a reconnect with every lease and tab the limits allow is accepted; an eleventh lease is not opened", async (t) => {
  const ctx = await setup(t);
  const device = await ctx.browser();
  const snapshots: LeaseSnapshot[] = [];
  for (let i = 0; i < 10; i++) {
    const tabs = Array.from({ length: 20 }, (_, n) => ({ tabId: 1_834_560_000 + i * 20 + n, origin: `https://${"a".repeat(512 - "https://.example".length)}.example` }));
    const lease = await ctx.open(device.extension, ADA, tabs);
    snapshots.push(snapshotOf(lease, { tabs }));
  }
  assert.equal(code(await ctx.bridge.run(ADA, { op: "open", url: "https://a.com" })), "too_many_leases");
  assert.equal(code(await ctx.bridge.run(ADA, { op: "open", url: "https://a.com", lease: snapshots[0]!.leaseId })), "invalid_arguments", "20 tabs");
  assert.ok(JSON.stringify(snapshots).length > 100 * 1024);
  const again = await ctx.connect();
  assert.equal((await ctx.hello(again, device, snapshots)).leases.length, 10);
  again.send({ type: "lease.update", lease: snapshotOf(snapshots[0]!.leaseId, { tabs: tabList(...Array.from({ length: 21 }, (_, n) => n)) }) });
  assert.equal(await again.closed, 4426, "21 tabs");
});

test("at most 20 browsers are paired", async (t) => {
  const ctx = await setup(t);
  const device = (i: number) => ({ id: `dev_${i}`, label: "x", extensionOrigin: ORIGIN, tokenHash: "h", createdAt: "2026-01-01T00:00:00.000Z", lastSeenAt: null, allowedBots: [] });
  const write = (count: number) => writeFile(ctx.registry, JSON.stringify({ version: 1, devices: Array.from({ length: count }, (_, i) => device(i)), blockedHosts: [] }));
  await write(19);
  const { code: pairingCode } = ctx.bridge.createPairingCode();
  await write(20);
  assert.throws(() => ctx.bridge.createPairingCode(), (error: { status?: number }) => error.status === 409);
  const extension = await ctx.connect();
  extension.send({ type: "pair", code: pairingCode, label: "x" });
  assert.equal(await extension.closed, 1013);
  assert.equal(ctx.bridge.overview().devices.length, 20);
});

test("after a reconnect with the same epoch, acting needs a new snapshot", async (t) => {
  const ctx = await setup(t);
  const device = await ctx.browser();
  const lease = await ctx.open(device.extension);
  assert.equal(code(await ctx.run(device.extension, snap(lease))), "ok");
  const again = await ctx.connect();
  await ctx.hello(again, device, [snapshotOf(lease)]);
  assert.equal(code(await ctx.bridge.run(ADA, click(lease))), "snapshot_required");
});

test("data from an open whose control changed hands while it ran is dropped, and the group stands", async (t) => {
  const ctx = await setup(t);
  const { extension } = await ctx.browser();
  const running = ctx.bridge.run(ADA, { op: "open", url: "https://site.example" });
  const command = await extension.next("lease.open");
  extension.send({ type: "lease.update", lease: snapshotOf(command.leaseId, { epoch: 2, control: "human" }) });
  extension.send({ type: "lease.update", lease: snapshotOf(command.leaseId, { epoch: 3 }) });
  extension.answer(command, snapshotOf(command.leaseId, { epoch: 3 }), "STALE");
  const result = await running;
  assert.ok(result.ok && result.lease === command.leaseId);
  assert.ok(!JSON.stringify(result).includes("STALE"));
});

test("control doesn't come back to the Bot without a new epoch", async (t) => {
  const ctx = await setup(t);
  const { extension } = await ctx.browser();
  const lease = await ctx.open(extension);
  extension.send({ type: "lease.update", lease: snapshotOf(lease, { epoch: 2, control: "human" }) });
  extension.send({ type: "lease.update", lease: snapshotOf(lease, { epoch: 2 }) });
  await extension.settled();
  assert.equal(code(await ctx.bridge.run(ADA, snap(lease))), "human_in_control");
});

test("a wildcard is refused, and revoking cuts the socket even when the registry can't be read", async (t) => {
  const ctx = await setup(t);
  const device = await ctx.browser();
  await assert.rejects(ctx.bridge.setBlockedHosts(["*.bank.example"]), (error: { status?: number }) => error.status === 400);
  const lease = await ctx.open(device.extension);
  await sleep(30);
  await writeFile(ctx.registry, "{ broken");
  await assert.rejects(ctx.bridge.revokeDevice(device.deviceId), (error: { status?: number }) => error.status === 503);
  assert.equal(await device.extension.closed, 4403);
  assert.equal(code(await ctx.bridge.run(ADA, snap(lease))), "lease_ended");
  assert.equal(await readFile(ctx.registry, "utf8"), "{ broken");
});

test("a tab moved between groups while offline ends up in its new one", async (t) => {
  const ctx = await setup(t);
  const device = await ctx.browser();
  const first = await ctx.open(device.extension, ADA, tabList(1));
  const second = await ctx.open(device.extension, ADA, tabList(2, 3));
  const again = await ctx.connect();
  await ctx.hello(again, device, [snapshotOf(first, { tabs: tabList(1, 3) }), snapshotOf(second, { tabs: tabList(2) })]);
  assert.equal(code(await ctx.run(again, { op: "snapshot", lease: first, tab: 3 }, snapshotOf(first, { tabs: tabList(1, 3) }))), "ok");
});

test("pair and hello recheck Labs on an already-upgraded socket", async (t) => {
  // Long sweep so the close must come from pair()/hello() itself, not the housekeeping timer.
  const ctx = await setup(t, { timing: { sweepMs: 60_000 } });
  const { code: pairCode } = ctx.bridge.createPairingCode();
  const pairingSocket = await ctx.connect();
  ctx.labs.on = false;
  pairingSocket.send({ type: "pair", code: pairCode, label: "Brave" });
  assert.equal(await pairingSocket.closed, 1001);
  assert.deepEqual(ctx.bridge.overview().devices, []);

  ctx.labs.on = true;
  const device = await ctx.browser();
  const helloSocket = await ctx.connect();
  ctx.labs.on = false;
  helloSocket.send({ type: "hello", deviceId: device.deviceId, token: device.token, extensionVersion: "0.1.0", leases: [] });
  assert.equal(await helloSocket.closed, 1001);
});

test("dropping the socket while pairing persists rolls back the device instead of stranding an orphan", async (t) => {
  const ctx = await setup(t, { timing: { sweepMs: 60_000 } });
  const { code: pairCode } = ctx.bridge.createPairingCode();
  const socket = await ctx.connect();
  // Hold the registry lock deterministically so pair() is waiting on persistence when the socket drops.
  let lockAcquired!: () => void;
  const acquired = new Promise<void>((resolve) => { lockAcquired = resolve; });
  let releaseLock!: () => void;
  const held = withFileLock(ctx.registry, () => {
    lockAcquired();
    return new Promise<void>((resolve) => { releaseLock = resolve; });
  });
  await acquired;
  socket.send({ type: "pair", code: pairCode, label: "Dropped" });
  await sleep(30);
  socket.ws.terminate();
  await socket.closed;
  releaseLock();
  await held;
  // Wait for pair()'s queued mutate() (and any rollback write) to finish before asserting.
  await withFileLock(ctx.registry, async () => {});
  const deadline = Date.now() + 2_000;
  while (ctx.bridge.overview().devices.length > 0 && Date.now() < deadline) await sleep(20);
  assert.deepEqual(ctx.bridge.overview().devices, []);
  assert.equal(ctx.audit.some((entry) => entry.action === "browser.paired"), false);
});

test("a snapshot answered as the browser reconnects doesn't unlock acting on the new connection", async (t) => {
  const ctx = await setup(t);
  const device = await ctx.browser();
  const lease = await ctx.open(device.extension);
  const again = await ctx.connect();
  const running = ctx.bridge.run(ADA, snap(lease));
  const command = await device.extension.next("cmd");
  let release!: () => void;
  ctx.labs.gate = new Promise<void>((resolve) => { release = resolve; });
  device.extension.answer(command, snapshotOf(lease), "page");
  await device.extension.settled();
  // Let the new hello()'s labOn() proceed while the answered snapshot stays paused on `release`.
  ctx.labs.gate = Promise.resolve();
  await ctx.hello(again, device, [snapshotOf(lease)]);
  release();
  await running;
  assert.equal(code(await ctx.bridge.run(ADA, click(lease))), "snapshot_required");
});

test("a tab that left its group and came back needs a new snapshot", async (t) => {
  const ctx = await setup(t);
  const { extension } = await ctx.browser();
  const tabs = tabList(1, 2);
  const lease = await ctx.open(extension, ADA, tabs);
  const both = snapshotOf(lease, { tabs });
  assert.equal(code(await ctx.run(extension, { op: "snapshot", lease, tab: 1 }, both)), "ok");
  extension.send({ type: "lease.update", lease: snapshotOf(lease, { tabs: tabList(2) }) });
  extension.send({ type: "lease.update", lease: both });
  await extension.settled();
  assert.equal(code(await ctx.bridge.run(ADA, { op: "act", lease, tab: 1, action: { type: "press", key: "Enter" } })), "snapshot_required");
});

test("a tab that moved on to a blocked site while being read gives nothing back", async (t) => {
  const ctx = await setup(t);
  const { extension } = await ctx.browser();
  await ctx.bridge.setBlockedHosts(["bank.example"]);
  const lease = await ctx.open(extension);
  let release!: () => void;
  const running = ctx.bridge.run(ADA, snap(lease));
  const command = await extension.next("cmd");
  ctx.labs.gate = new Promise<void>((resolve) => { release = resolve; });
  // Read on an allowed site; by the time it is looked at, the live tab is on a blocked one.
  extension.answer(command, snapshotOf(lease), "BANK");
  extension.send({ type: "lease.update", lease: snapshotOf(lease, { tabs: [{ tabId: 1, origin: "https://bank.example" }] }) });
  await extension.settled();
  release();
  const result = await running;
  assert.equal(code(result), "url_blocked");
  assert.ok(!JSON.stringify(result).includes("BANK"));
});

test("the ts.net address stays Threebot's when only its serve status can't be read", async () => {
  let at = 0, urls = ["https://box.t.ts.net", "https://gone.trycloudflare.com"];
  const self = createSelfPolicy({ urls: () => [], ports: () => [3780], env: {}, now: () => at, remote: async () => ({ urls, names: ["box.t.ts.net"] }) });
  const own = async (url: string) => !checkUrl(url, { blockedHosts: [], ...await self() }).ok;
  assert.equal(await own("https://box.t.ts.net"), true);
  urls = [];
  at += 31_000;
  assert.equal(await own("https://box.t.ts.net"), true);
  assert.equal(await own("https://gone.trycloudflare.com"), false, "an address that is no longer a known name is dropped");
});

test("status shows only the Bot's own browsers and groups, and hides a blocked address", async (t) => {
  const ctx = await setup(t);
  const ada = await ctx.browser([ADA]);
  const bobs = await ctx.browser([BOB]);
  const lease = await ctx.open(ada.extension);
  await ctx.open(bobs.extension, BOB);
  const before = ctx.audit.length;
  const status = await ctx.bridge.status(ADA);
  assert.ok(status.ok);
  assert.deepEqual(status.browsers, [{ device: ada.deviceId, label: "Brave · Linux", online: true }]);
  assert.deepEqual(status.groups, [{ lease, device: ada.deviceId, control: "bot", tabs: [{ tab: 1, origin: "https://site.example" }] }]);
  await ctx.bridge.setBlockedHosts(["site.example"]);
  const hidden = await ctx.bridge.status(ADA);
  assert.ok(hidden.ok && hidden.groups[0]!.tabs[0]!.origin === null);
  assert.equal(ctx.audit.length, before + 1, "only the blocking is audited");
  ctx.labs.on = false;
  const off = await ctx.bridge.status(ADA);
  assert.ok(!off.ok && off.error.code === "labs_off");
});

test("permissions change one Bot at a time: nothing is overwritten and only its leases end", async (t) => {
  const ctx = await setup(t);
  const device = await ctx.browser([]);
  await Promise.all([ctx.bridge.setBotAllowed(device.deviceId, ADA, true), ctx.bridge.setBotAllowed(device.deviceId, BOB, true)]);
  assert.deepEqual(ctx.bridge.overview().devices[0]!.allowedBots.map((bot) => bot.slug).sort(), ["ada", "bob"]);
  const adas = await ctx.open(device.extension, ADA);
  const bobs = await ctx.open(device.extension, BOB, [{ tabId: 2, origin: "https://site.example" }]);
  await ctx.bridge.setBotAllowed(device.deviceId, ADA, false);
  assert.equal((await device.extension.next("lease.close")).leaseId, adas);
  assert.equal(code(await ctx.run(device.extension, snap(bobs), snapshotOf(bobs, { tabs: [{ tabId: 2, origin: "https://site.example" }] }), BOB)), "ok");
  // A new Bot with an old slug replaces the old permission instead of adding to it.
  await ctx.bridge.setBotAllowed(device.deviceId, { ...BOB, instance: "i9" }, true);
  assert.deepEqual(ctx.bridge.overview().devices[0]!.allowedBots, [{ slug: "bob", instance: "i9" }]);
  assert.equal(await ctx.bridge.setBotAllowed("dev_missing", ADA, true), false);
});

test("whether a Bot has a browser is unknown while the registry can't be read", async (t) => {
  const ctx = await setup(t);
  await ctx.browser([ADA]);
  assert.equal(ctx.bridge.botAllowed(ADA), true);
  assert.equal(ctx.bridge.botAllowed(BOB), false);
  await sleep(30);
  await writeFile(ctx.registry, "{ broken");
  assert.equal(ctx.bridge.botAllowed(ADA), null);
});

test("removing a browser resyncs the tools of the Bots that could use it", async (t) => {
  const ctx = await setup(t);
  const { deviceId } = await ctx.browser([ADA]);
  const synced: string[] = [];
  const routes = createBrowserBridgeRoutes({
    bridge: ctx.bridge, labOn: async () => true, canLogin: () => true, send: () => {}, requireJson: () => {}, readBody: async () => null,
    botRef: async () => null, instanceOf: () => ADA.instance, toolsState: () => null, syncTools: async (slug) => void synced.push(slug),
  });
  const target = `/api/browser-bridge/devices/${deviceId}`;
  await routes.handle({ method: "DELETE" } as http.IncomingMessage, {} as http.ServerResponse, new URL(target, "http://localhost"));
  assert.deepEqual(synced, [ADA.slug]);
});

test("a site name that would block nothing is refused", async (t) => {
  const ctx = await setup(t);
  for (const typed of [".bank.example", "bank.example,shop.example", "bank.example;", "bank..example", "%2A.bank.example"]) {
    await assert.rejects(ctx.bridge.setBlockedHosts([typed]), { status: 400 }, typed);
  }
  await ctx.bridge.setBlockedHosts(["Bank.com.", "bank.example:80", "bänk.example", "[::1]", "10.0.0.1", "my_host"]);
  assert.deepEqual(ctx.bridge.overview().blockedHosts, ["bank.com", "bank.example", "xn--bnk-qla.example", "::1", "10.0.0.1", "my_host"]);
});

test("status keeps two Bots on one browser apart", async (t) => {
  const ctx = await setup(t);
  const { extension } = await ctx.browser([ADA, BOB]);
  const mine = await ctx.open(extension, ADA);
  const running = ctx.bridge.run(BOB, { op: "open", url: "https://site.example" });
  const command = await extension.next("lease.open");
  extension.answer(command, snapshotOf(command.leaseId, { tabGroupId: 8, tabs: [{ tabId: 2, origin: "https://site.example" }] }));
  assert.ok((await running).ok);
  for (const [bot, lease] of [[ADA, mine], [BOB, command.leaseId]] as const) {
    const status = await ctx.bridge.status(bot);
    assert.ok(status.ok);
    assert.deepEqual(status.groups.map((group) => group.lease), [lease]);
  }
});

test("a new group that moved to a blocked address before the answer is read is given up", async (t) => {
  const ctx = await setup(t);
  const { extension } = await ctx.browser();
  await ctx.bridge.setBlockedHosts(["blocked.example"]);
  const running = ctx.bridge.run(ADA, { op: "open", url: "https://site.example" });
  const command = await extension.next("lease.open");
  let release!: () => void;
  ctx.labs.gate = new Promise<void>((resolve) => { release = resolve; });
  extension.answer(command, snapshotOf(command.leaseId), "data");
  extension.send({ type: "lease.update", lease: snapshotOf(command.leaseId, { tabs: [{ tabId: 1, origin: "https://blocked.example" }] }) });
  await extension.settled();
  ctx.labs.gate = Promise.resolve();
  release();
  assert.equal(code(await running), "url_blocked");
});

test("changing a permission resyncs that Bot's tools", async (t) => {
  const ctx = await setup(t);
  const { deviceId } = await ctx.browser([]);
  const synced: string[] = [];
  const routes = createBrowserBridgeRoutes({
    bridge: ctx.bridge, labOn: async () => true, canLogin: () => true, send: () => {}, requireJson: () => {}, readBody: async () => ({ allowed: true }),
    botRef: async () => ADA, instanceOf: () => ADA.instance, toolsState: () => null, syncTools: async (slug) => void synced.push(slug),
  });
  const target = `/api/browser-bridge/devices/${deviceId}/bots/${ADA.slug}`;
  await routes.handle({ method: "PUT" } as http.IncomingMessage, {} as http.ServerResponse, new URL(target, "http://localhost"));
  assert.deepEqual(synced, [ADA.slug]);
});

test("a browser whose removal can't be saved still resyncs its Bots", async () => {
  const synced: string[] = [];
  const bridge = {
    overview: () => ({ devices: [{ id: "d1", allowedBots: [ADA] }], blockedHosts: [], pairing: null }),
    revokeDevice: async () => { throw new Error("disk full"); },
  } as unknown as Parameters<typeof createBrowserBridgeRoutes>[0]["bridge"];
  const routes = createBrowserBridgeRoutes({
    bridge, labOn: async () => true, canLogin: () => true, send: () => {}, requireJson: () => {}, readBody: async () => null,
    botRef: async () => null, instanceOf: () => ADA.instance, toolsState: () => null, syncTools: async (slug) => void synced.push(slug),
  });
  await routes.handle({ method: "DELETE" } as http.IncomingMessage, {} as http.ServerResponse, new URL("http://localhost/api/browser-bridge/devices/d1")).catch(() => {});
  assert.deepEqual(synced, [ADA.slug]);
});

test("settings that can't be read are not Labs off", async () => {
  const read = (myBrowser: boolean) => async () => ({ beta: { myBrowser } });
  assert.equal(await browserToolsAllowed(async () => { throw new Error("unreadable"); }, () => true), null);
  assert.equal(await browserToolsAllowed(read(false), () => true), false);
  assert.equal(await browserToolsAllowed(read(true), () => true), true);
  assert.equal(await browserToolsAllowed(read(true), () => null), null);
});
