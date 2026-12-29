import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import { run } from "./release.mts";
import { createAccessStore, createRemoteAccess, createTailscale, hashPassword, parseTailscaleStatus, pickServePort, serveOwner, serviceOwner, startQuickTunnel, tailnetUrl, tailscaleServiceName, tailscaleServiceUrl, tailscaleSocket, verifyPassword, type ServeConfig, type TailscaleControl, type TailscaleStatus } from "./remote-access.mts";
import { createTailscaleServiceRoutes } from "./routes/tailscale-service.mts";

type Opened = { opened?: unknown };

const running = { BackendState: "Running", Self: { DNSName: "box.tail1.ts.net.", UserID: 7, CapMap: { https: null } }, User: { 7: { LoginName: "Me@Example.com" } } };

test("Tailscale's status becomes the few facts the setup needs", () => {
  assert.deepEqual(parseTailscaleStatus(running), { state: "Running", running: true, needsLogin: false, authUrl: null, dnsName: "box.tail1.ts.net", https: true, login: "Me@Example.com", tagged: false, serviceHosts: [] });
  const out = parseTailscaleStatus({ BackendState: "NeedsLogin", AuthURL: "https://login.tailscale.com/a/x", Self: {} });
  assert.equal(out.needsLogin, true);
  assert.equal(out.authUrl, "https://login.tailscale.com/a/x");
  assert.equal(parseTailscaleStatus({ BackendState: "Running", Self: { CapMap: {} }, CertDomains: [] }).https, false);
});

test("TAILSCALE_SOCKET prepends --socket=<path> on every tailscale command when non-empty", async () => {
  assert.equal(tailscaleSocket({}), null);
  assert.equal(tailscaleSocket({ TAILSCALE_SOCKET: "   " }), null);
  assert.equal(tailscaleSocket({ TAILSCALE_SOCKET: "  /tmp/tailscaled.sock  " }), "/tmp/tailscaled.sock");

  const calls: string[][] = [];
  const fakeExec = (async (_cmd: string, args: string[]) => {
    calls.push(args);
    return args.includes("status") && !args.includes("serve") ? JSON.stringify(running) : "{}";
  }) as unknown as Parameters<typeof createTailscale>[0] extends { exec?: infer E } ? NonNullable<E> : never;

  const custom = createTailscale({ bin: "/opt/homebrew/bin/tailscale", socket: " /Users/me/.local/share/tailscale/tailscaled.sock ", exec: fakeExec });
  assert.equal((await custom.status()).running, true);
  await custom.peers();
  await custom.serveConfig();
  await custom.serve(443, "http://127.0.0.1:3781");
  await custom.unserve(443);
  await custom.serveService("threebot", 443, "http://127.0.0.1:3781");
  await custom.clearService("threebot");
  const flag = "--socket=/Users/me/.local/share/tailscale/tailscaled.sock";
  assert.deepEqual(calls, [
    [flag, "status", "--json"],
    [flag, "status", "--json"],
    [flag, "serve", "status", "--json"],
    [flag, "serve", "--bg", "--https=443", "http://127.0.0.1:3781"],
    [flag, "serve", "--https=443", "--set-path=/", "off"],
    [flag, "serve", "--bg", "--service=svc:threebot", "--https=443", "http://127.0.0.1:3781"],
    [flag, "serve", "clear", "svc:threebot"],
  ]);

  calls.length = 0;
  const blank = createTailscale({ bin: "/opt/homebrew/bin/tailscale", socket: "   ", exec: fakeExec });
  await blank.status();
  assert.deepEqual(calls, [["status", "--json"]]);

  const previous = process.env.TAILSCALE_SOCKET;
  try {
    process.env.TAILSCALE_SOCKET = " /var/tmp/ts.sock ";
    calls.length = 0;
    await createTailscale({ bin: "/opt/homebrew/bin/tailscale", exec: fakeExec }).status();
    assert.deepEqual(calls, [["--socket=/var/tmp/ts.sock", "status", "--json"]]);
  } finally {
    if (previous === undefined) delete process.env.TAILSCALE_SOCKET;
    else process.env.TAILSCALE_SOCKET = previous;
  }

  const failing = createTailscale({
    bin: "/opt/homebrew/bin/tailscale",
    socket: null,
    exec: (async () => {
      throw Object.assign(new Error("tailscale failed"), { stderr: "failed to connect to local tailscaled\n  dial unix /var/run/tailscaled.socket: connect: no such file or directory\n" });
    }) as typeof fakeExec,
  });
  assert.deepEqual(await failing.status(), {
    installed: true,
    running: false,
    state: "NotRunning",
    error: "failed to connect to local tailscaled dial unix /var/run/tailscaled.socket: connect: no such file or directory",
  });
});

test("Serve gets a free HTTPS port, and an existing route to this listener is reused", () => {
  const serve = { TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } }, Web: { "box:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8770" } } }, "box:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } } } } };
  assert.deepEqual(pickServePort(serve, "http://127.0.0.1:3781"), { port: 8444, ours: false });
  assert.deepEqual(pickServePort({}, "http://127.0.0.1:3781"), { port: 443, ours: false });
  const mine = { ...serve, Web: { ...serve.Web, "box:8444": { Handlers: { "/": { Proxy: "http://127.0.0.1:3781" } } } } };
  assert.deepEqual(pickServePort(mine, "http://127.0.0.1:3781"), { port: 8444, ours: true });
  assert.equal(serveOwner(mine, 8443), "http://127.0.0.1:3773");
  assert.equal(tailnetUrl("box.ts.net", 443), "https://box.ts.net");
  assert.equal(tailnetUrl("box.ts.net", 8444), "https://box.ts.net:8444");
});

test("passwords are stored as scrypt hashes and checked against them", async () => {
  const stored = await hashPassword("correct horse");
  assert.equal(JSON.stringify(stored).includes("correct horse"), false);
  assert.equal(await verifyPassword("correct horse", stored), true);
  assert.equal(await verifyPassword("correct hors", stored), false);
  assert.equal(await verifyPassword(undefined, stored), false);
});

type TunnelStart = (options: { localUrl: string; onExit: (code: number | null) => void }) => Promise<{ url: string; stop: () => unknown }>;

function setup({ tsStatus = { installed: true, ...parseTailscaleStatus(running) }, serveConfig = {}, envPassword = "", envTailnet = false, envUsers = [], serviceFailure = "", startTunnel }: { tsStatus?: TailscaleStatus; serveConfig?: ServeConfig; envPassword?: string; envTailnet?: boolean; envUsers?: string[]; serviceFailure?: string; startTunnel?: TunnelStart } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-access-"));
  const calls: unknown[][] = [];
  const exposure = { tailnetPort: envTailnet ? 3781 : 0, tailnetUsers: new Set<string>(envUsers) };
  const tailscale = {
    status: async () => tsStatus,
    serveConfig: async () => serveConfig,
    serve: async (port: number, url: string) => {
      calls.push(["serve", port, url]);
      serveConfig = { TCP: { [port]: { HTTPS: true } }, Web: { [`${tsStatus.dnsName}:${port}`]: { Handlers: { "/": { Proxy: url } } } }, ...(serveConfig.Services ? { Services: serveConfig.Services } : {}) };
    },
    unserve: async (port: number) => { calls.push(["unserve", port]); serveConfig = { ...(serveConfig.Services ? { Services: serveConfig.Services } : {}) }; },
    serveService: async (name: string, port: number, url: string) => {
      calls.push(["service", name, port, url]);
      if (serviceFailure) throw Object.assign(new Error("tailscale serve failed (1)"), { stderr: serviceFailure });
      serveConfig.Services = { ...serveConfig.Services, [name]: { TCP: { [port]: { HTTPS: true } }, Web: { [`${name.slice(4)}.tail1.ts.net:${port}`]: { Handlers: { "/": { Proxy: url } } } } } };
    },
    clearService: async (name: string) => { calls.push(["clear", name]); const { [name]: _gone, ...rest } = serveConfig.Services ?? {}; serveConfig.Services = rest; },
  };
  let stopped = 0;
  const access = createRemoteAccess({
    store: createAccessStore(path.join(dir, "access.json")), home: dir, localPort: 3780, urlFile: path.join(dir, "tunnel-url"), exposure, envPassword, envTailnet,
    openTailnet: async (port, users) => { calls.push(["open", port, users]); exposure.tailnetPort = port; },
    closeTailnet: async () => { calls.push(["close"]); exposure.tailnetPort = 0; },
    tailscale, tunnelBin: () => "/bin/cloudflared", installTunnelBin: async () => "/bin/cloudflared",
    startTunnel: startTunnel ?? (async ({ localUrl, onExit }) => { calls.push(["tunnel", localUrl]); return { url: "https://abc-def.trycloudflare.com", stop: () => { stopped++; onExit(0); } }; }),
    log: {},
  });
  return { dir, calls, access, exposure, tailscale, stopped: () => stopped };
}

/** A gateway starting again on the same data folder, with cloudflared's start under the test's control. */
function restarted(dir: string, startTunnel: TunnelStart) {
  const calls: unknown[][] = [];
  const access = createRemoteAccess({
    store: createAccessStore(path.join(dir, "access.json")), home: dir, localPort: 3780, urlFile: path.join(dir, "tunnel-url"),
    exposure: { tailnetPort: 0, tailnetUsers: new Set() },
    openTailnet: async (port, users) => { calls.push(["open", port, users]); }, closeTailnet: async () => { calls.push(["close"]); },
    tailscale: { status: async () => ({ installed: true }), serveConfig: async () => ({}) } as TailscaleControl,
    tunnelBin: () => "/bin/cloudflared", startTunnel, log: {},
  });
  return { access, calls };
}

/** Waits for something the tunnel does in the background, without guessing a delay. */
async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("the condition never held");
}

test("Tailscale turns on in one call: listener for the signed-in user, then Serve on a free port", async () => {
  const { calls, access } = setup();
  const { url } = await access.tailscaleOn();
  assert.equal(url, "https://box.tail1.ts.net");
  assert.deepEqual(calls, [["open", 3781, ["me@example.com"]], ["serve", 443, "http://127.0.0.1:3781"]]);
  const status = await access.status();
  assert.equal(status.tailscale.enabled, true);
  assert.equal(status.tailscale.serving, true);
  await access.tailscaleOff();
  assert.deepEqual(calls.slice(2), [["unserve", 443], ["close"]]);
  const off = (await access.status()).tailscale;
  assert.equal(off.url, undefined);
  assert.deepEqual(off.savedServe, { dnsName: "box.tail1.ts.net", httpsPort: 443 });
});

test("Tailscale explains what's missing instead of half setting up", async () => {
  for (const [tsStatus, code] of [[{ installed: false }, "not-installed"], [{ installed: true, running: false, needsLogin: true }, "needs-login"], [{ installed: true, running: true, https: false, login: "a@b" }, "https-off"]] satisfies [TailscaleStatus, string][]) {
    const { calls, access } = setup({ tsStatus });
    await assert.rejects(access.tailscaleOn(), (error) => (error as { code?: string }).code === code);
    assert.deepEqual(calls, []);
  }
});

test("an env-configured tailnet advertises the HTTPS route to its listener", async () => {
  const serveConfig = {
    TCP: { 443: { HTTPS: true }, 8080: {} },
    Web: {
      "box.tail1.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8000" } } },
      "box.tail1.ts.net:8080": { Handlers: { "/": { Proxy: "http://127.0.0.1:3781" } } },
    },
  };
  const { access: withoutHttps } = setup({ envTailnet: true, serveConfig });
  assert.equal((await withoutHttps.status()).tailscale.url, undefined);

  const foreground = { TCP: { 8443: { HTTPS: true } }, Web: {
    "box.tail1.ts.net:8443": { Handlers: { "/": { Proxy: "http://localhost:3781/" } } },
  } };
  const { access } = setup({ envTailnet: true, serveConfig: { ...serveConfig, Foreground: { session: foreground } } });
  assert.equal((await access.status()).tailscale.url, "https://box.tail1.ts.net:8443");

  const port80 = { TCP: { 443: { HTTPS: true } }, Web: {
    "box.tail1.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:80/" } } },
  } };
  const { access: onPort80, exposure } = setup({ envTailnet: true, serveConfig: port80 });
  exposure.tailnetPort = 80;
  assert.equal((await onPort80.status()).tailscale.url, "https://box.tail1.ts.net");
});

test("a saved Tailscale route needs a live listener, HTTPS certificates and an HTTPS handler", async () => {
  const tsStatus = { installed: true, ...parseTailscaleStatus(running) };
  const { access, exposure, tailscale } = setup({ tsStatus });
  await access.tailscaleOn();
  exposure.tailnetPort = 0;
  assert.equal((await access.status()).tailscale.serving, false);

  exposure.tailnetPort = 3781;
  tsStatus.https = false;
  assert.equal((await access.status()).tailscale.serving, false);

  tsStatus.https = true;
  const config = await tailscale.serveConfig();
  config.TCP = { 443: {} };
  assert.equal((await access.status()).tailscale.serving, false);

  tsStatus.running = false;
  const stopped = await access.status();
  assert.equal(stopped.tailscale.serving, false);
  assert.equal(stopped.tailscale.url, "https://box.tail1.ts.net");
});

test("a public Cloudflare link needs a password, and its address is left for `threebot tunnel status`", async () => {
  const { dir, calls, access, stopped } = setup();
  await assert.rejects(access.tunnelOn(), (error) => (error as { code?: string }).code === "needs-password");
  await assert.rejects(access.setPassword("short"), /at least 8/);
  await access.setPassword("long enough");
  assert.equal(await access.verify("long enough"), true);
  assert.equal((await access.tunnelOn()).url, "https://abc-def.trycloudflare.com");
  assert.deepEqual(calls, [["tunnel", "http://127.0.0.1:3780"]]);
  assert.equal(readFileSync(path.join(dir, "tunnel-url"), "utf8").trim(), "https://abc-def.trycloudflare.com");
  await assert.rejects(access.setPassword(null), /Turn off the Cloudflare link/);
  await access.tunnelOff();
  assert.equal(stopped(), 1);
  assert.equal((await access.status()).tunnel.error, null, "turning it off isn't reported as a failure");
  assert.equal(existsSync(path.join(dir, "tunnel-url")), false);
});

test("what was on comes back when the gateway starts", async () => {
  const first = setup();
  await first.access.setPassword("long enough");
  await first.access.tailscaleOn();
  await first.access.tunnelOn();
  const again = createRemoteAccess({
    store: createAccessStore(path.join(first.dir, "access.json")), home: first.dir, localPort: 3780, urlFile: path.join(first.dir, "tunnel-url"), exposure: { tailnetPort: 0, tailnetUsers: new Set() },
    openTailnet: async (port, users) => { (again as typeof again & Opened).opened = [port, users]; }, closeTailnet: async () => {},
    tailscale: { status: async () => ({ installed: true }), serveConfig: async () => ({}) } as TailscaleControl,
    tunnelBin: () => "/bin/cloudflared", startTunnel: async () => ({ url: "https://new.trycloudflare.com", stop() {} }), log: {},
  });
  await again.boot();
  assert.deepEqual((again as typeof again & Opened).opened, [3781, ["me@example.com"]]);
  assert.equal((await again.status()).tunnel.url, "https://new.trycloudflare.com");
  assert.equal((await again.status()).tunnel.error, null, "a healthy restart reports no failure");
  assert.equal(readFileSync(path.join(first.dir, "tunnel-url"), "utf8").trim(), "https://new.trycloudflare.com");
});

test("cloudflared dying before it registers takes the old link away and says why", async () => {
  const first = setup();
  await first.access.setPassword("long enough");
  await first.access.tunnelOn();
  const urlFile = path.join(first.dir, "tunnel-url");
  assert.equal(readFileSync(urlFile, "utf8").trim(), "https://abc-def.trycloudflare.com");

  const { access } = restarted(first.dir, async () => { throw new Error("cloudflared exited (1): failed to request quick Tunnel"); });
  await access.boot();
  assert.equal(existsSync(urlFile), false, "the expired link is not left where `threebot tunnel status` reads it");
  const status = await access.status();
  assert.equal(status.tunnel.url, null);
  assert.equal(status.tunnel.enabled, true, "it is still wanted, so the next start tries again");
  assert.match(status.tunnel.error ?? "", /cloudflared exited \(1\)/);
  // Kept on disk too, so a `threebot tunnel status` in another process reports the failure.
  const saved = await createAccessStore(path.join(first.dir, "access.json")).read();
  assert.match(saved.tunnel?.error ?? "", /cloudflared exited \(1\)/);
});

test("the previous link is not handed out while a new tunnel starts", async () => {
  const first = setup();
  await first.access.setPassword("long enough");
  await first.access.tunnelOn();
  const urlFile = path.join(first.dir, "tunnel-url");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { access } = restarted(first.dir, async () => { await gate; return { url: "https://fresh-otter-3.trycloudflare.com", stop() {} }; });

  const booting = access.boot();
  await until(() => !existsSync(urlFile));
  const starting = await access.status();
  assert.equal(starting.tunnel.url, null, "a link that is still being made is not served");
  assert.equal(starting.tunnel.error, null, "starting is not a failure");

  release();
  await booting;
  assert.equal((await access.status()).tunnel.url, "https://fresh-otter-3.trycloudflare.com");
  assert.equal(readFileSync(urlFile, "utf8").trim(), "https://fresh-otter-3.trycloudflare.com");
});

test("cloudflared dying after it started takes its link away", async () => {
  let exit!: (code: number | null) => void;
  const { dir, access } = setup({ startTunnel: async ({ onExit }) => { exit = onExit; return { url: "https://abc-def.trycloudflare.com", stop() {} }; } });
  await access.setPassword("long enough");
  await access.tunnelOn();
  const urlFile = path.join(dir, "tunnel-url");
  assert.ok(existsSync(urlFile));

  exit(1);
  await until(() => !existsSync(urlFile));
  const status = await access.status();
  assert.equal(status.tunnel.url, null);
  assert.match(status.tunnel.error ?? "", /stopped \(1\)/);
  const onDisk = () => {
    try { return JSON.parse(readFileSync(path.join(dir, "access.json"), "utf8")) as { tunnel?: { error?: string } }; } catch { return {}; }
  };
  await until(() => Boolean(onDisk().tunnel?.error));
  assert.match(onDisk().tunnel?.error ?? "", /stopped \(1\)/);

  // Turning the tunnel off clears the recorded error in memory as well as on disk.
  await access.tunnelOff();
  const afterOff = await access.status();
  assert.equal(afterOff.tunnel.enabled, false);
  assert.equal(afterOff.tunnel.error, null);
  assert.equal(onDisk().tunnel?.error, undefined);
});

test("failing to install cloudflared during boot still clears the stale link and records the error", async () => {
  const first = setup();
  await first.access.setPassword("long enough");
  await first.access.tunnelOn();
  const urlFile = path.join(first.dir, "tunnel-url");
  assert.ok(existsSync(urlFile));

  const access = createRemoteAccess({
    store: createAccessStore(path.join(first.dir, "access.json")), home: first.dir, localPort: 3780, urlFile,
    exposure: { tailnetPort: 0, tailnetUsers: new Set() },
    openTailnet: async () => {}, closeTailnet: async () => {},
    tailscale: { status: async () => ({ installed: true }), serveConfig: async () => ({}) } as TailscaleControl,
    tunnelBin: () => null,
    installTunnelBin: async () => { throw new Error("Couldn't download cloudflared (HTTP 503)"); },
    startTunnel: async () => ({ url: "https://never.trycloudflare.com", stop() {} }),
    log: {},
  });
  await access.boot();
  assert.equal(existsSync(urlFile), false, "the expired link is removed even when cloudflared fails to install");
  const status = await access.status();
  assert.equal(status.tunnel.enabled, true);
  assert.equal(status.tunnel.url, null);
  assert.match(status.tunnel.error ?? "", /HTTP 503/);
  const saved = await createAccessStore(path.join(first.dir, "access.json")).read();
  assert.match(saved.tunnel?.error ?? "", /HTTP 503/);
});

test("a failed first turn-on leaves the tunnel disabled so the user can retry or remove the password", async () => {
  const { dir, access } = setup({
    startTunnel: async () => { throw new Error("cloudflared exited (1): offline"); },
  });
  await access.setPassword("long enough");
  await assert.rejects(access.tunnelOn(), /cloudflared exited \(1\)/);
  const status = await access.status();
  assert.equal(status.tunnel.enabled, false);
  assert.equal(status.tunnel.url, null);
  assert.equal(status.tunnel.error, null);
  const saved = await createAccessStore(path.join(dir, "access.json")).read();
  assert.equal(Boolean(saved.tunnel?.enabled), false);
  await access.setPassword(null);
});

test("the env password wins and can't be changed from the app", async () => {
  const { access } = setup({ envPassword: "from-env" });
  assert.equal((await access.status()).password.fromEnv, true);
  await assert.rejects(access.setPassword("something else"), /BOT_PASSWORD/);
});

test("the quick tunnel's link is read from cloudflared's output", async () => {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean };
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => child.emit("exit", null);
  let exited = null;
  let spawnOptions: SpawnOptions | undefined;
  const started = startQuickTunnel({ bin: "cloudflared", localUrl: "http://127.0.0.1:3780", spawnImpl: (bin, args, options) => { assert.equal(bin, "cloudflared"); assert.deepEqual(args, ["tunnel", "--no-autoupdate", "--protocol", "http2", "--url", "http://127.0.0.1:3780"]); spawnOptions = options; return child; }, onExit: (code) => { exited = code; } });
  assert.equal(spawnOptions?.windowsHide, true);
  assert.deepEqual(spawnOptions?.stdio, ["ignore", "pipe", "pipe"]);
  child.stderr.emit("data", "INF Requesting new quick Tunnel on trycloudflare.com...\n");
  child.stderr.emit("data", "INF |  https://brave-otter-12.trycloudflare.com  |\n");
  let early = false;
  started.then(() => { early = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(early, false, "the link isn't handed out before a connection is registered");
  child.stderr.emit("data", "INF Registered tunnel connection connIndex=0 protocol=http2\n");
  const tunnel = await started;
  assert.equal(tunnel.url, "https://brave-otter-12.trycloudflare.com");
  tunnel.stop();
  assert.equal(exited, null);
});

test("a link cloudflared prints but never registers is a failure, not a link", async () => {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean };
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  let killed = false;
  child.kill = () => { killed = true; return true; };
  const started = startQuickTunnel({ bin: "cloudflared", localUrl: "http://127.0.0.1:3780", timeoutMs: 10, spawnImpl: () => child });
  child.stderr.emit("data", "INF |  https://quiet-otter-7.trycloudflare.com  |\n");
  await assert.rejects(started, /didn't hand out a link in time/);
  assert.equal(killed, true, "a cloudflared that never registers is stopped");
});

test("createTailscale routes status checks through run() with windowsHide: true", async () => {
  let captured: SpawnOptions | undefined;
  const fakeSpawn = ((_cmd: string, _args: readonly string[], options: SpawnOptions) => {
    captured = options;
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      child.stdout.emit("data", JSON.stringify(running));
      child.emit("close", 0);
    });
    return child as unknown as ChildProcess;
  }) as unknown as typeof import("node:child_process").spawn;

  const ts = createTailscale({
    bin: "tailscale.exe",
    socket: null,
    exec: (cmd, args, options) => run(cmd, args, options, fakeSpawn),
  });
  const status = await ts.status();
  assert.equal(status.running, true);
  assert.equal(captured?.windowsHide, true);
});

test("two quick clicks start one tunnel, and the password can't go while it starts", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-race-"));
  let starts = 0, live = 0, release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const access = createRemoteAccess({
    store: createAccessStore(path.join(dir, "access.json")), home: dir, localPort: 3780, exposure: { tailnetPort: 0, tailnetUsers: new Set() },
    openTailnet: async () => {}, closeTailnet: async () => {}, tailscale: { status: async () => ({ installed: false }), serveConfig: async () => ({}) } as TailscaleControl,
    tunnelBin: () => "/bin/cloudflared",
    startTunnel: async () => { starts++; live++; await gate; return { url: "https://one.trycloudflare.com", stop: () => { live--; } }; },
    log: {},
  });
  await access.setPassword("long enough");
  const first = access.tunnelOn(), second = access.tunnelOn();
  const removal = access.setPassword(null).then(() => "removed", (error) => error.message);
  release();
  await Promise.all([first, second]);
  assert.equal(starts, 1);
  assert.match(await removal, /Turn off the Cloudflare link/);
  await access.tunnelOff();
  assert.equal(live, 0, "no tunnel is left running");
});

// ---------- the shared failover URL (a Tailscale Service) ----------

const tagged = { ...running, Self: { ...running.Self, Tags: ["tag:threebot"] } };
const taggedStatus = (extra: Partial<TailscaleStatus> = {}): TailscaleStatus => ({ installed: true, ...parseTailscaleStatus(tagged), ...extra });

test("Tailscale's status says whether this machine may host a Service and which ones it is approved for", () => {
  assert.equal(parseTailscaleStatus(tagged).tagged, true);
  const approved = parseTailscaleStatus({ ...tagged, Self: { ...tagged.Self, CapMap: { https: null, "service-host": [{ "svc:threebot": ["100.100.1.2"], "svc:pending": [] }] } } });
  assert.deepEqual(approved.serviceHosts, ["svc:threebot"]);
  assert.deepEqual(parseTailscaleStatus({ ...tagged, Self: { ...tagged.Self, CapMap: { "service-host": null } } }).serviceHosts, []);
});

test("a Service is named svc:<label> and lives at <label>.<tailnet>", () => {
  assert.equal(tailscaleServiceName(), "svc:threebot");
  assert.equal(tailscaleServiceName("Home-Bots"), "svc:home-bots");
  assert.equal(tailscaleServiceName("svc:threebot"), "svc:threebot");
  for (const bad of ["", "svc:", "two.labels", "-lead", "has space", "a".repeat(64)]) assert.throws(() => tailscaleServiceName(bad), (error) => (error as { status?: number }).status === 400);
  assert.equal(tailscaleServiceUrl("svc:threebot", "box.tail1.ts.net."), "https://threebot.tail1.ts.net");
  assert.equal(tailscaleServiceUrl("svc:threebot", "box.tail1.ts.net", 8443), "https://threebot.tail1.ts.net:8443");
  assert.equal(tailscaleServiceUrl("svc:threebot", null), null);
  const serve = { Services: { "svc:threebot": { TCP: { 443: { HTTPS: true }, 80: {} }, Web: { "threebot.tail1.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3781" } } } } } } };
  assert.equal(serviceOwner(serve, "svc:threebot"), "http://127.0.0.1:3781");
  assert.equal(serviceOwner(serve, "svc:other"), null);
  assert.equal(serviceOwner(serve, "svc:threebot", 80), null, "only an HTTPS route counts");
});

test("the shared URL turns on in one call, on top of the Tailscale link, and reports what Tailscale still needs", async () => {
  const tsStatus = taggedStatus();
  const { dir, calls, access } = setup({ tsStatus });
  await assert.rejects(access.enableTailscaleService(), (error) => (error as { code?: string }).code === "tailscale-off");
  assert.deepEqual((await access.status()).tailscale.service, { enabled: false, name: "svc:threebot", url: "https://threebot.tail1.ts.net", serving: false, approved: false, tagged: true, supported: true });
  await access.tailscaleOn();
  assert.deepEqual(await access.enableTailscaleService(), { name: "svc:threebot", url: "https://threebot.tail1.ts.net" });
  assert.deepEqual(calls.slice(2), [["service", "svc:threebot", 443, "http://127.0.0.1:3781"]]);
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, "access.json"), "utf8")).tailscaleService, { enabled: true, name: "svc:threebot", httpsPort: 443, port: 3781 });
  assert.deepEqual((await access.status()).tailscale.service, { enabled: true, name: "svc:threebot", url: "https://threebot.tail1.ts.net", serving: true, approved: false, tagged: true, supported: true });
  // The machine's own link is untouched.
  assert.equal((await access.status()).tailscale.url, "https://box.tail1.ts.net");
  tsStatus.serviceHosts = ["svc:threebot"];
  assert.equal((await access.status()).tailscale.service.approved, true);

  await access.disableTailscaleService();
  assert.deepEqual(calls.at(-1), ["clear", "svc:threebot"]);
  tsStatus.running = false;
  tsStatus.dnsName = null;
  const stopped = (await access.status()).tailscale;
  assert.equal(stopped.savedServiceName, "svc:threebot");
  assert.equal(stopped.service.url, null);
  tsStatus.running = true;
  tsStatus.dnsName = "box.tail1.ts.net";
  const off = (await access.status()).tailscale;
  assert.equal(off.service.enabled, false);
  assert.equal(off.service.serving, false);
  assert.equal(off.serving, true, "the Tailscale link stays up");
});

test("the shared URL keeps a name of your own, and renaming it stops hosting the old one", async () => {
  const { calls, access } = setup({ tsStatus: taggedStatus() });
  await access.tailscaleOn();
  assert.equal((await access.enableTailscaleService("bots")).url, "https://bots.tail1.ts.net");
  // Off and on again with no name keeps the one chosen before.
  await access.disableTailscaleService();
  await access.enableTailscaleService();
  assert.equal((await access.status()).tailscale.service.name, "svc:bots");
  calls.length = 0;
  await access.enableTailscaleService("svc:threebot");
  assert.deepEqual(calls, [["clear", "svc:bots"], ["service", "svc:threebot", 443, "http://127.0.0.1:3781"]]);
  // Turning off a name that isn't the one hosted here changes nothing.
  await access.disableTailscaleService("bots");
  assert.equal(calls.length, 2);
  assert.equal((await access.status()).tailscale.service.enabled, true);
});

test("the shared URL explains what's missing instead of half setting up", async () => {
  // An untagged machine is refused before Tailscale is asked.
  const untagged = setup();
  await untagged.access.tailscaleOn();
  await assert.rejects(untagged.access.enableTailscaleService(), (error) => (error as { code?: string }).code === "needs-tag");
  // A tagged machine has no user of its own: without a person's login nobody could open the link.
  const nobody = setup({ tsStatus: taggedStatus({ login: "tagged-devices" }) });
  await nobody.access.tailscaleOn();
  await assert.rejects(nobody.access.enableTailscaleService(), (error) => (error as { code?: string }).code === "no-users");
  // Tailscale's own refusals come back in plain words.
  for (const [stderr, code] of [["service hosts must be tagged nodes", "needs-tag"], ["flag provided but not defined: -service", "too-old"]]) {
    const refused = setup({ tsStatus: { ...taggedStatus(), tagged: undefined }, serviceFailure: stderr });
    await refused.access.tailscaleOn();
    await assert.rejects(refused.access.enableTailscaleService(), (error) => (error as { code?: string }).code === code);
    assert.equal((await refused.access.status()).tailscale.service.enabled, false);
  }
  const other = setup({ tsStatus: taggedStatus(), serviceFailure: "something else\nno such service" });
  await other.access.tailscaleOn();
  await assert.rejects(other.access.enableTailscaleService(), /couldn't serve svc:threebot: no such service/);
  for (const { calls } of [untagged, nobody]) assert.equal(calls.some(([name]) => name === "service"), false);
});

test("a Service route somebody else made is never replaced or cleared", async () => {
  const theirs = { Services: { "svc:threebot": { TCP: { 443: { HTTPS: true } }, Web: { "threebot.tail1.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:9000" } } } } } } };
  const { calls, access } = setup({ tsStatus: taggedStatus(), serveConfig: theirs });
  await access.tailscaleOn();
  await assert.rejects(access.enableTailscaleService(), (error) => (error as { code?: string }).code === "in-use");
  await access.disableTailscaleService();
  assert.equal(calls.some(([name]) => name === "service" || name === "clear"), false);
  assert.equal((await access.status()).tailscale.service.serving, false);
});

test("turning Tailscale off stops hosting the shared URL, whose listener it closes", async () => {
  const { calls, access } = setup({ tsStatus: taggedStatus() });
  await access.tailscaleOn();
  await access.enableTailscaleService();
  calls.length = 0;
  await access.tailscaleOff();
  assert.deepEqual(calls, [["clear", "svc:threebot"], ["unserve", 443], ["close"]]);
  assert.equal((await access.status()).tailscale.service.enabled, false);
});

test("an env-configured tailnet hosts the shared URL for its TAILNET_USERS", async () => {
  const { calls, access } = setup({ tsStatus: taggedStatus({ login: "tagged-devices" }), envTailnet: true, envUsers: ["me@example.com"] });
  assert.equal((await access.enableTailscaleService()).url, "https://threebot.tail1.ts.net");
  assert.deepEqual(calls, [["service", "svc:threebot", 443, "http://127.0.0.1:3781"]]);
  assert.equal((await access.status()).tailscale.service.serving, true);
});

test("the shared URL's routes answer the full access status and refuse a profile that can't change it", async () => {
  const calls: unknown[][] = [];
  const sent: { status: number; body: unknown }[] = [];
  let reason: string | null = null;
  const routes = createTailscaleServiceRoutes({
    access: { enableTailscaleService: async (name) => { calls.push(["on", name]); }, disableTailscaleService: async (name) => { calls.push(["off", name]); } },
    status: async () => ({ tailscale: { service: { enabled: calls.at(-1)?.[0] === "on" } } }),
    send: (_res, status, body) => { sent.push({ status, body }); },
    readBody: async (req) => (req as IncomingMessage & { body?: unknown }).body ?? {},
    blocked: () => reason,
  });
  const call = (method: string, target: string, body?: unknown) => routes.handle({ method, body } as unknown as IncomingMessage, {} as ServerResponse, new URL(target, "http://x"));
  assert.equal(await call("POST", "/api/access/tailscale/service"), true);
  assert.equal(await call("POST", "/api/access/tailscale/service", { serviceName: " bots " }), true);
  assert.equal(await call("DELETE", "/api/access/tailscale/service?serviceName=bots"), true);
  assert.equal(await call("DELETE", "/api/access/tailscale/service"), true);
  assert.deepEqual(calls, [["on", undefined], ["on", "bots"], ["off", "bots"], ["off", undefined]]);
  assert.deepEqual(sent.map((answer) => answer.status), [200, 200, 200, 200]);
  assert.deepEqual(sent[1].body, { tailscale: { service: { enabled: true } } });
  assert.equal(await call("GET", "/api/access/tailscale/service"), false);
  assert.equal(await call("POST", "/api/access/tailscale"), false, "the Tailscale switch itself stays the gateway's");
  reason = "Remote access is only available for the Personal profile";
  await call("POST", "/api/access/tailscale/service");
  assert.deepEqual(sent.at(-1), { status: 403, body: { error: reason } });
  assert.equal(calls.length, 4);
});
