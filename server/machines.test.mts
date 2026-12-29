import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createMachines, machineStatus, pairedRoutesFile, safeOrigin, type PeerLink } from "./machines.mts";
import { createEnvironmentRouter } from "./environment-routes.mts";
import { PeerRequestError } from "./peer-network.mts";
import { createMachineRoutes } from "./routes/machines.mts";

const LOCAL = { environmentId: "this-mac", label: "Air M5", serverVersion: "0.1.9", platform: { machine: "laptop" }, capabilities: { peerLinks: true } };
const link = (environmentId: string, label: string, status: PeerLink["status"], urls = [`https://${environmentId}.ts.net`]): PeerLink =>
  ({ environmentId, label, urls, status, lastReachedAt: "2026-11-10T08:00:00.000Z", lastError: null });

/** Each machine's unauthenticated descriptor, plus a Threebot health check on the NAS. */
function network(descriptors: Record<string, object>, health: Record<string, string> = {}) {
  const asked: string[] = [];
  const fetcher = async (url: string, init: RequestInit) => {
    asked.push(url);
    const u = new URL(url);
    if (u.pathname === "/.well-known/t3/environment" && descriptors[u.origin]) return Response.json(descriptors[u.origin]);
    const version = health[u.origin] ?? health[u.hostname];
    if (u.pathname === "/api/health" && version) return Response.json({ ok: true, version });
    if (u.pathname === "/oauth/token" && init.method === "POST") {
      const body = new URLSearchParams(String(init.body));
      assert.equal(body.get("grant_type"), "urn:ietf:params:oauth:grant-type:token-exchange");
      return body.get("subject_token") === "GOODCODE" ? Response.json({ access_token: "peer-session", token_type: "Bearer", expires_in: 3600 }) : new Response("{}", { status: 401 });
    }
    return new Response("nope", { status: 404 });
  };
  return { asked, fetcher };
}

test("linked machines come from T3 with status, versions and how the gateway reaches them; this machine is first", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "machines-"));
  try {
    const net = network({ "https://nas.ts.net": { environmentId: "nas", serverVersion: "0.1.9-nas", platform: { machine: "server" } } }, { "nas.ts.net": "0.1.6" });
    let links = [link("nas", "truenas", "reachable"), link("m4", "Pro M4", "unreachable", [
      "https://m4.t3coderelay.com", "https://m4.ts.net",
    ]), link("old", "Old box", "expired")];
    let now = Date.parse("2026-11-11T12:00:00.000Z");
    const machines = createMachines({ appDir: root, t3Url: "http://127.0.0.1:3773", version: "0.1.7", fetcher: net.fetcher, now: () => now,
      localDescriptor: async () => LOCAL, listLinks: async () => links, routeFiles: async () => ({}) });
    const first = await machines.list();
    assert.deepEqual(first.machines.map((m) => [m.label, m.status, m.route]), [["Air M5", "online", "local"], ["truenas", "online", "linked"], ["Pro M4", "unreachable", "linked"], ["Old box", "expired", "none"]]);
    assert.equal(first.linksSupported, true);
    const nas = first.machines[1];
    assert.equal(nas.t3Version, "0.1.9-nas");
    assert.equal(nas.threebotVersion, "0.1.6");
    assert.equal(nas.lastSeenAt, "2026-11-11T12:00:00.000Z");
    assert.equal(first.machines[0].threebotVersion, "0.1.7");
    // The failed relay is skipped. Its alternate private address can still host Threebot.
    assert.ok(!net.asked.some((url) => url.includes("m4.t3coderelay.com")));
    // A laptop T3 has seen answer, then stop answering, reads as asleep; the last-seen time stays.
    links = [link("m5", "Air M5 (2)", "reachable", ["https://m5.ts.net"])];
    const laptop = network({ "https://m5.ts.net": { environmentId: "m5", serverVersion: "0.1.9", platform: { machine: "laptop" } } });
    const again = createMachines({ appDir: root, t3Url: "x", version: "0.1.7", fetcher: laptop.fetcher, now: () => now, localDescriptor: async () => LOCAL, listLinks: async () => links, routeFiles: async () => ({}) });
    assert.equal((await again.list({ maxAge: 0 })).machines[1].status, "online");
    now += 3600_000;
    links = [link("m5", "Air M5 (2)", "unreachable", ["https://m5.ts.net"])];
    const asleep = (await again.list({ maxAge: 0 })).machines[1];
    assert.equal(asleep.status, "asleep");
    assert.equal(asleep.lastSeenAt, "2026-11-11T12:00:00.000Z");
  } finally { await rm(root, { recursive: true }); }
});

test("an older T3 without links falls back to the hand-written routes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "machines-"));
  try {
    const net = network({ "https://peer.test": { environmentId: "peer", label: "Peer", serverVersion: "0.1.5" } });
    const machines = createMachines({ appDir: root, t3Url: "x", version: "0.1.7", fetcher: net.fetcher,
      localDescriptor: async () => ({ ...LOCAL, capabilities: {} }), listLinks: async () => null, routeFiles: async () => ({ peer: { baseUrl: "https://peer.test" } }) });
    const { machines: list, linksSupported } = await machines.list();
    assert.equal(linksSupported, false);
    assert.deepEqual(list.map((m) => [m.environmentId, m.status, m.route, m.t3Version]), [["this-mac", "online", "local", "0.1.9"], ["peer", "online", "direct", "0.1.5"]]);
  } finally { await rm(root, { recursive: true }); }
});

test("pairing swaps a one-time code for a private direct route the environment router then uses", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "machines-"));
  try {
    const net = network({ "https://nas.ts.net": { environmentId: "nas" } });
    const machines = createMachines({ appDir: root, t3Url: "x", version: "0.1.7", fetcher: net.fetcher,
      localDescriptor: async () => LOCAL, listLinks: async () => [link("nas", "truenas", "reachable", ["http://nas.lan:3773", "https://nas.ts.net"])], routeFiles: async () => ({}) });
    await assert.rejects(machines.pair("nas", "BADCODE"), /pairing code didn't work/);
    assert.deepEqual(await machines.pair("nas", "GOODCODE"), { environmentId: "nas", baseUrl: "https://nas.ts.net" });
    // The plain-HTTP LAN address never gets the code.
    assert.ok(!net.asked.some((url) => url.startsWith("http://nas.lan") && url.endsWith("/oauth/token")));
    assert.ok(net.asked.includes("https://nas.ts.net/oauth/token"));
    const routes = JSON.parse(await readFile(pairedRoutesFile(root), "utf8"));
    assert.equal(routes.nas.baseUrl, "https://nas.ts.net");
    if (process.platform !== "win32") {
      assert.equal((await stat(routes.nas.tokenFile)).mode & 0o777, 0o600);
      assert.equal((await stat(pairedRoutesFile(root))).mode & 0o777, 0o600);
    }
    const router = createEnvironmentRouter({ file: [undefined, pairedRoutesFile(root)], fetcher: net.fetcher });
    assert.deepEqual(await router("nas"), { baseUrl: "https://nas.ts.net", token: "peer-session" });
    assert.equal((await machines.list({ maxAge: 0 })).machines[1].route, "direct");
    await machines.unpair("nas");
    await assert.rejects(router("nas"), { status: 403 });
    await assert.rejects(machines.pair("nas", "has space"), /pairing code/);
  } finally { await rm(root, { recursive: true }); }
});

test("machines paired or unpaired at the same time all keep their own route", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "machines-"));
  try {
    const ids = ["nas", "m4", "m5", "win", "vps", "pi"];
    const net = network(Object.fromEntries([...ids, "old"].map((id) => [`https://${id}.ts.net`, { environmentId: id }])));
    const machines = createMachines({ appDir: root, t3Url: "x", version: "0.1.7", fetcher: net.fetcher, localDescriptor: async () => LOCAL,
      listLinks: async () => [...ids, "old"].map((id) => link(id, id, "reachable", [`https://${id}.ts.net`])), routeFiles: async () => ({}) });
    await machines.pair("old", "GOODCODE");
    // The background upgrade pairs every linked machine while the user pairs one and removes another by hand.
    await Promise.all([...ids.map((id) => machines.pair(id, "GOODCODE")), machines.unpair("old")]);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(pairedRoutesFile(root), "utf8"))).sort(), [...ids].sort());
  } finally { await rm(root, { recursive: true }); }
});

test("status words and credential-safe addresses", () => {
  assert.equal(machineStatus({ status: "unreachable" }, false), "unreachable");
  assert.equal(machineStatus({ status: "unreachable" }, true), "asleep");
  assert.equal(machineStatus({ status: "unreachable" }, false, false), "asleep");
  assert.equal(machineStatus({ status: "expired" }, true), "expired");
  assert.equal(safeOrigin("https://nas.ts.net/"), "https://nas.ts.net");
  assert.equal(safeOrigin("http://127.0.0.1:3773"), "http://127.0.0.1:3773");
  for (const unsafe of ["http://nas.lan", "https://u:p@nas", "https://nas?x=1", "nope"]) assert.equal(safeOrigin(unsafe), null);
});

test("autoPair uses T3 peerLinks.pairClient to upgrade a full-access peer to direct with zero manual code", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "machines-auto-"));
  try {
    const net = network({
      "https://nas.ts.net": { environmentId: "nas", serverVersion: "0.1.15", alwaysOn: true, platform: { machine: "server" }, capabilities: { threadImport: true } },
    }, { "nas.ts.net": "0.1.35" });
    const changed: string[] = [];
    const machines = createMachines({
      appDir: root, t3Url: "http://127.0.0.1:3773", version: "0.1.35", fetcher: net.fetcher,
      localDescriptor: async () => ({ ...LOCAL, capabilities: { peerLinks: true, linkClientPairing: true, linkThreadStream: true } }),
      listLinks: async () => [{ ...link("nas", "truenas", "reachable"), access: "full-access" }],
      pairClient: async (envId) => ({ type: "credential", environmentId: envId, label: "truenas", urls: ["https://nas.ts.net"], credential: "GOODCODE", expiresAt: "2027-01-01T00:00:00.000Z" }),
      routeFiles: async () => ({}),
      onRoutesChanged: (id) => changed.push(id),
    });
    const before = await machines.list({ maxAge: 0 });
    assert.equal(before.machines[1].canAutoPair, true);
    assert.equal(before.machines[1].canStreamLinked, true);
    assert.equal(before.machines[1].canHandoff, true);
    const upgraded = await machines.autoPairEligible();
    assert.deepEqual(upgraded, [{ environmentId: "nas", baseUrl: "https://nas.ts.net" }]);
    assert.deepEqual(changed, ["nas"]);
    const after = await machines.list({ maxAge: 0 });
    assert.equal(after.machines[1].route, "direct");
    assert.equal(after.machines[1].paired, true);
  } finally { await rm(root, { recursive: true }); }
});

test("Tailscale peer discovery finds online tailnet T3 and Threebot hosts automatically", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "machines-ts-"));
  try {
    const net = network({
      "https://vps.tail.ts.net": { environmentId: "vps-1", label: "VPS", serverVersion: "0.1.15", alwaysOn: true, platform: { machine: "server" }, capabilities: { threadImport: true } },
    }, { "http://vps.tail.ts.net:3780": "0.1.35" });
    const machines = createMachines({
      appDir: root, t3Url: "http://127.0.0.1:3773", version: "0.1.35", fetcher: net.fetcher,
      localDescriptor: async () => LOCAL,
      listLinks: async () => [],
      routeFiles: async () => ({}),
      tailscalePeers: async () => [
        { id: "p1", hostName: "vps", dnsName: "vps.tail.ts.net", online: true, os: "linux", ips: ["100.64.0.2"], lastSeen: null },
        { id: "p2", hostName: "offline-box", dnsName: "off.tail.ts.net", online: false, os: "linux", ips: ["100.64.0.3"], lastSeen: null },
      ],
    });
    const { machines: list } = await machines.list({ maxAge: 0 });
    assert.equal(list.length, 2);
    assert.equal(list[1].environmentId, "vps-1");
    assert.equal(list[1].label, "VPS");
    assert.equal(list[1].tailscaleHost, "vps.tail.ts.net");
    assert.equal(list[1].threebotVersion, "0.1.35");
    assert.equal(list[1].threebotUrl, "http://vps.tail.ts.net:3780");
    assert.equal(list[1].canHandoff, true);
  } finally { await rm(root, { recursive: true }); }
});

const relay = "https://example.t3coderelay.com";
const windowsHost = "windows.tail.ts.net";
const windows = { environmentId: "win", label: "Windows", serverVersion: "0.1.53" };
const windowsPeer = { id: "p-win", hostName: "windows", dnsName: windowsHost, online: true, os: "windows", ips: ["100.64.0.20"], lastSeen: null };
const windowsDiscovery = { t3Url: "x", version: "0.1.56", localDescriptor: async () => LOCAL, routeFiles: async () => ({}) };

test("a relay descriptor leaves other linked origins available for the gateway health probe", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-relay-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const url = `https://${windowsHost}:10443`;
  const net = network({ [relay]: windows }, { [url]: "0.1.53", [`http://${windowsHost}:3780`]: "0.1.52" });
  const fetcher: typeof net.fetcher = (address, init) => {
    assert.equal(init.redirect, "error");
    assert.equal(init.headers, undefined);
    return net.fetcher(address, init);
  };
  const machines = createMachines({ ...windowsDiscovery, appDir, fetcher, listLinks: async () => [
    link("win", "Windows", "reachable", [relay, url, "https://public.example:1234", "https://169.254.169.254",
      "https://user:pass@bad.tail.ts.net", "https://localhost", "https://unrelated.tail.ts.net?token=123", "file:///tmp"]),
  ] });

  const [, machine] = (await machines.list()).machines;
  assert.equal(machine.t3Version, "0.1.53");
  assert.equal(machine.threebotStatus, "detected");
  assert.equal(machine.threebotVersion, "0.1.53");
  assert.equal(machine.threebotUrl, url);
  assert.ok(net.asked.includes(relay + "/.well-known/t3/environment"));
  assert.ok(net.asked.includes(url + "/api/health"));
  assert.ok(!net.asked.some((address) => address.endsWith("/api/health") && new URL(address).hostname !== windowsHost));
  assert.ok(!net.asked.includes(`http://${windowsHost}:3780/api/health`));
});

test("relay and LAN links find the corresponding Tailscale peer without duplicating the machine", async (t) => {
  const cases = [
    { name: "tailnet IP in link", urls: [relay, "http://100.64.0.20:3773"], label: "Desktop" },
    { name: "LAN hostname in link", urls: [relay, "http://windows.home.arpa:3773"], label: "Desktop" },
    { name: "MagicDNS name in label", urls: [relay], label: windowsHost },
    { name: "remote descriptor label", urls: [relay], label: "Desktop", descriptorLabel: "WINDOWS" },
    { name: "cached peer", urls: [relay], label: "Desktop", cached: true },
    { name: "matching environment ID on tailnet", urls: [relay], label: "Desktop", peerDescriptor: true },
  ];
  for (const { name, urls, label, descriptorLabel, cached, peerDescriptor } of cases) {
    await t.test(name, async (t) => {
      const appDir = await mkdtemp(path.join(tmpdir(), "machines-tailnet-"));
      t.after(() => rm(appDir, { recursive: true, force: true }));
      if (cached) {
        await mkdir(path.join(appDir, "machines"));
        await writeFile(path.join(appDir, "machines", "cache.json"), JSON.stringify({ win: { tailscaleHost: windowsHost } }));
      }
      const url = `https://${windowsHost}:9443`;
      const net = network({ [relay]: { ...windows, label: descriptorLabel }, ...(peerDescriptor ? { [`https://${windowsHost}`]: windows } : {}) }, { [url]: "0.1.53" });
      const machines = createMachines({ ...windowsDiscovery, appDir, fetcher: net.fetcher,
        tailscalePeers: async () => [windowsPeer], listLinks: async () => [link("win", label, "reachable", urls)],
      });

      const { machines: list } = await machines.list();
      assert.equal(list.length, 2);
      assert.equal(list[1].environmentId, "win");
      assert.equal(list[1].tailscaleHost, windowsHost);
      assert.equal(list[1].threebotUrl, url);
    });
  }
});

test("gateway 5xx responses are reported with their HTTP status while T3 stays reachable", async (t) => {
  for (const status of [502, 503, 504, 404]) {
    await t.test(`HTTP ${status}`, async (t) => {
      const appDir = await mkdtemp(path.join(tmpdir(), "machines-http-"));
      t.after(() => rm(appDir, { recursive: true, force: true }));
      const url = `https://${windowsHost}:8443`;
      const net = network({ [relay]: windows });
      const machines = createMachines({ ...windowsDiscovery, appDir,
        listLinks: async () => [link("win", "Windows", "reachable", [relay, url])],
        fetcher: (address, init) => address === url + "/api/health"
          ? Promise.resolve(new Response(null, { status }))
          : net.fetcher(address, init),
      });
      const [, machine] = (await machines.list()).machines;
      assert.equal(machine.status, "online");
      assert.equal(machine.threebotStatus, status >= 500 ? "unreachable" : "not_detected");
      assert.equal(machine.threebotHttpStatus, status >= 500 ? status : undefined);
      assert.equal(machine.threebotUnreachableUrl, status >= 500 ? url : undefined);
      assert.equal(machine.threebotUrl, null);
      assert.equal(machine.threebotVersion, null);
    });
  }
});

test("a gateway known from an older cache remains unreachable while offline and is rediscovered on recovery", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-known-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  await mkdir(path.join(appDir, "machines"));
  const url = `https://${windowsHost}:10443`;
  await writeFile(path.join(appDir, "machines", "cache.json"), JSON.stringify({ win: {
    tailscaleHost: windowsHost, threebotUrl: url, threebotVersion: "0.1.53",
  } }));
  let healthy = false;
  let clock = 0;
  const net = network({ [relay]: windows });
  const machines = createMachines({ ...windowsDiscovery, appDir, now: () => clock,
    tailscalePeers: async () => [windowsPeer], listLinks: async () => [link("win", "Windows", "reachable", [relay])],
    fetcher: async (address, init) => {
      if (!address.endsWith("/api/health")) return net.fetcher(address, init);
      if (healthy && address === url + "/api/health") return Response.json({ ok: true, version: "0.1.54" });
      throw new DOMException("Timed out", "TimeoutError");
    },
  });
  const [, offline] = (await machines.list()).machines;
  assert.equal(offline.threebotStatus, "unreachable");
  assert.equal(offline.threebotHttpStatus, undefined);
  assert.equal(offline.threebotUnreachableUrl, url);
  assert.equal(offline.threebotUrl, url);
  assert.equal(offline.threebotVersion, "0.1.53");

  clock += 16_000;
  healthy = true;
  const [, recovered] = (await machines.list()).machines;
  assert.equal(recovered.threebotStatus, "detected");
  assert.equal(recovered.threebotUrl, url);
  assert.equal(recovered.threebotVersion, "0.1.54");
  assert.equal(recovered.threebotUnreachableUrl, undefined);
});

test("a conflicting descriptor blocks that host from the link and leaves it discoverable under its own ID", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-identity-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const origin = `https://${windowsHost}`;
  const url = `${origin}:8443`;
  const net = network({ [relay]: windows, [origin]: { environmentId: "other", label: "Other Threebot" } }, { [url]: "0.1.56" });
  const machines = createMachines({ ...windowsDiscovery, appDir, fetcher: net.fetcher,
    tailscalePeers: async () => [windowsPeer], listLinks: async () => [link("win", "Windows", "reachable", [relay, origin])],
  });
  const [, linked, other] = (await machines.list()).machines;
  assert.equal(linked.environmentId, "win");
  assert.equal(linked.threebotStatus, "not_detected");
  assert.equal(linked.threebotUrl, null);
  assert.equal(linked.tailscaleHost, null);
  assert.equal(other.environmentId, "other");
  assert.equal(other.threebotUrl, url);
});

test("the legacy T3 descriptor on a private DNS name still supplies version and handoff", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-lan-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  for (const host of ["windows.home.arpa", "private.corp.example"]) {
    const origin = `http://${host}:3773`;
    const health = `http://${host}:3780`;
    const net = network({ [origin]: { ...windows, capabilities: { threadImport: true } } }, { [health]: "0.1.53" });
    const machines = createMachines({ ...windowsDiscovery, appDir, fetcher: net.fetcher,
      listLinks: async () => [link("win", "Windows", "reachable", [origin])],
    });
    const [, machine] = (await machines.list()).machines;
    assert.equal(machine.t3Version, "0.1.53");
    assert.equal(machine.canHandoff, true);
    assert.equal(machine.threebotUrl, health);
  }
});

test("a non-default T3 Serve descriptor owns the gateway ahead of a similarly named relay link", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-peer-owner-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const differentRelay = "https://different.t3coderelay.com";
  const t3 = `https://${windowsHost}:8443`;
  const gateway = `https://${windowsHost}:9443`;
  const net = network({ [relay]: { environmentId: "lookalike" }, [differentRelay]: windows, [t3]: windows }, { [gateway]: "0.1.53" });
  const machines = createMachines({ ...windowsDiscovery, appDir, fetcher: net.fetcher,
    tailscalePeers: async () => [windowsPeer], listLinks: async () => [
      link("lookalike", "Windows", "reachable", [relay, `http://${windowsPeer.ips[0]}:3773`]),
      link("win", "Desk", "reachable", [differentRelay]),
    ],
  });
  const [, lookalike, actual] = (await machines.list()).machines;
  assert.equal(lookalike.environmentId, "lookalike");
  assert.equal(lookalike.threebotUrl, null);
  assert.equal(lookalike.tailscaleHost, null);
  assert.equal(actual.environmentId, "win");
  assert.equal(actual.threebotUrl, gateway);
});

test("a shared short name cannot establish either Tailnet peer's identity", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-ambiguous-short-name-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const first = { ...windowsPeer, hostName: "desk", dnsName: "desk.tail.ts.net", ips: ["100.64.1.1"] };
  const second = { ...windowsPeer, id: "p-second", hostName: "desk", dnsName: "desk-1.tail.ts.net", ips: ["100.64.1.2"] };
  const short = "http://desk:3773";
  const exact = "https://desk-1.tail.ts.net:9443";
  const gateway = "https://desk-1.tail.ts.net:8443";
  const other = "https://desk.tail.ts.net:8443";
  const net = network({ [short]: windows, [exact]: windows }, { [gateway]: "0.1.53", [other]: "0.1.56" });
  let peers = [first, second];
  const machines = createMachines({ ...windowsDiscovery, appDir, fetcher: net.fetcher,
    tailscalePeers: async () => peers, listLinks: async () => [link("win", "Desk", "reachable", [short, exact])],
  });
  for (const roster of [[first, second], [second, first]]) {
    peers = roster;
    const [, machine] = (await machines.list({ refreshHealth: true })).machines;
    assert.equal(machine.threebotUrl, gateway);
    assert.equal(machine.tailscaleHost, second.dnsName);
  }
});

test("a relay-only name match remains ambiguous when another peer is offline or owned", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-roster-name-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const first = { ...windowsPeer, hostName: "desk", dnsName: "desk.tail.ts.net", ips: ["100.64.1.1"] };
  const second = { ...windowsPeer, id: "p-second", hostName: "desk", dnsName: "desk-1.tail.ts.net", ips: ["100.64.1.2"] };
  const other = "https://desk-1.tail.ts.net:8443";
  const net = network({ [relay]: windows, "https://desk.tail.ts.net:9443": { environmentId: "other" } }, { [other]: "0.1.56" });
  let online = false;
  const machines = createMachines({ ...windowsDiscovery, appDir, fetcher: net.fetcher,
    tailscalePeers: async () => [{ ...first, online }, second],
    listLinks: async () => [link("win", "Desk", "reachable", [relay])],
  });
  assert.equal((await machines.list()).machines[1].threebotUrl, null);
  online = true;
  assert.equal((await machines.list({ refreshHealth: true })).machines[1].threebotUrl, null);
  assert.ok(!net.asked.includes(other + "/api/health"));
});

test("a direct route with conflicting T3 identity cannot regain its gateway URL via a verified Tailnet peer", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-direct-owner-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const wrong = "https://another.home.arpa:8443";
  const correct = `https://${windowsHost}:9443`;
  const net = network({ [wrong]: { environmentId: "other" }, [`https://${windowsHost}:8445`]: windows }, { [wrong]: "0.1.56", [correct]: "0.1.53" });
  const machines = createMachines({ ...windowsDiscovery, appDir, fetcher: net.fetcher,
    tailscalePeers: async () => [windowsPeer], listLinks: async () => [link("win", "Windows", "unreachable", [relay])],
    routeFiles: async () => ({ win: { baseUrl: wrong } }),
  });
  const [, win] = (await machines.list()).machines;
  assert.equal(win.route, "direct");
  assert.equal(win.threebotUrl, correct);
  assert.ok(net.asked.includes(wrong + "/.well-known/t3/environment"));
  assert.ok(!net.asked.includes(wrong + "/api/health"));
});

test("incomplete peer metadata preserves completed matches and defers ambiguous addresses", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-metadata-budget-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const slowPeers = Array.from({ length: 8 }, (_, index) => ({
    ...windowsPeer, id: `p-slow-${index}`, hostName: `slow-${index}`, dnsName: `slow-${index}.tail.ts.net`, ips: [`100.64.1.${index + 10}`],
  }));
  const late = { ...windowsPeer, id: "p-late", hostName: "late", dnsName: "late.tail.ts.net", ips: ["100.64.0.70"] };
  const lateT3 = `https://${late.dnsName}:9443`;
  const lateGateway = `https://${late.dnsName}:8443`;
  const windowsGateway = `https://${windowsHost}:8443`;
  const net = network({ [lateT3]: { environmentId: "real" }, [relay]: windows }, { [lateGateway]: "0.1.55", [windowsGateway]: "0.1.53" });
  const links = [
    link("win", "Windows", "reachable", [relay]),
    ...slowPeers.map((peer) => link(peer.hostName, peer.hostName, "reachable", [`https://${peer.dnsName}`])),
    link("lookalike", "Unrelated link", "reachable", [`http://${late.ips[0]}:3773`]),
    link("real", "Actual late peer", "reachable", ["https://real.t3coderelay.com"]),
  ];
  const machines = createMachines({ ...windowsDiscovery, appDir, listLinks: async () => links,
    tailscalePeers: async () => [windowsPeer, ...slowPeers, late],
    fetcher: async (url, init) => {
      if (url.endsWith("/.well-known/t3/environment")) {
        if (new URL(url).hostname.startsWith("slow-")) await delay(5000, undefined, { signal: init.signal ?? undefined });
        if (url.startsWith(lateT3 + "/")) await delay(1000, undefined, { signal: init.signal ?? undefined });
      }
      return net.fetcher(url, init);
    },
  });
  const first = (await machines.list()).machines;
  assert.equal(first.find((machine) => machine.environmentId === "win")?.threebotUrl, windowsGateway);
  assert.equal(first.find((machine) => machine.environmentId === "lookalike")?.threebotStatus, "unknown");
  assert.ok(!net.asked.includes(lateGateway + "/api/health"));
  const next = (await machines.list({ refreshHealth: true })).machines;
  assert.equal(next.find((machine) => machine.environmentId === "lookalike")?.threebotUrl, null);
  assert.equal(next.find((machine) => machine.environmentId === "real")?.threebotUrl, lateGateway);
});

test("a single timed-out Serve port cannot validate a relay-only name match", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-port-timeout-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const late = `https://${windowsHost}:9443`;
  const gateway = `https://${windowsHost}:8443`;
  const net = network({ [relay]: { environmentId: "lookalike" }, [late]: windows }, { [gateway]: "0.1.53" });
  let slow = true;
  const machines = createMachines({ ...windowsDiscovery, appDir,
    tailscalePeers: async () => [windowsPeer], listLinks: async () => [link("lookalike", "Windows", "reachable", [relay])],
    fetcher: async (url, init) => {
      if (slow && url === late + "/.well-known/t3/environment") await delay(2700, undefined, { signal: init.signal ?? undefined });
      return net.fetcher(url, init);
    },
  });
  assert.equal((await machines.list()).machines[1].threebotStatus, "unknown");
  assert.ok(!net.asked.includes(gateway + "/api/health"));
  slow = false;
  const [, lookalike, actual] = (await machines.list({ refreshHealth: true })).machines;
  assert.equal(lookalike.threebotUrl, null);
  assert.equal(actual.environmentId, "win");
  assert.equal(actual.threebotUrl, gateway);
});

test("a pending Tailscale IP descriptor prevents claiming the peer through MagicDNS", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-alias-timeout-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const alias = `http://${windowsPeer.ips[0]}:3773`;
  const gateway = `https://${windowsHost}:8443`;
  const busy = Array.from({ length: 33 }, (_, index) =>
    link(`busy-${index}`, `Busy ${index}`, "reachable", [`http://busy-${index}.home.arpa:3773`]));
  const links = [...busy, link("lookalike", "Unrelated link", "reachable", [alias])];
  const net = network({ [alias]: windows }, { [gateway]: "0.1.53" });
  const machines = createMachines({ ...windowsDiscovery, appDir,
    tailscalePeers: async () => [windowsPeer], listLinks: async () => links,
    fetcher: async (url, init) => {
      if (new URL(url).hostname.startsWith("busy-")) await delay(5000, undefined, { signal: init.signal ?? undefined });
      if (url === alias + "/.well-known/t3/environment") await delay(1000, undefined, { signal: init.signal ?? undefined });
      return net.fetcher(url, init);
    },
  });
  const { machines: list } = await machines.list();
  assert.equal(net.asked.filter((url) => new URL(url).hostname === windowsHost && url.endsWith("/.well-known/t3/environment")).length, 5);
  assert.equal(list.at(-1)?.threebotStatus, "unknown");
  assert.ok(!net.asked.includes(gateway + "/api/health"));
});

test("a matching configured descriptor cannot clear a cached conflict on another port", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-cached-conflict-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const configured = "https://desk.home.arpa:8443";
  const alternate = "https://desk.home.arpa:9443";
  const descriptors = { [configured]: windows, [alternate]: { ...windows, environmentId: "other" } };
  const net = network(descriptors, { [alternate]: "0.1.53" });
  let time = 0;
  const machines = createMachines({ ...windowsDiscovery, appDir, fetcher: net.fetcher, now: () => time,
    listLinks: async () => [link("win", "Windows", "reachable", [alternate])],
    routeFiles: async () => ({ win: { baseUrl: configured } }),
  });
  assert.equal((await machines.list()).machines[1].threebotUrl, null);
  time += 16_000;
  assert.equal((await machines.list({ maxAge: 0 })).machines[1].threebotUrl, null);
  assert.equal(net.asked.filter((url) => url === alternate + "/.well-known/t3/environment").length, 1);
  assert.ok(!net.asked.includes(alternate + "/api/health"));
  descriptors[alternate] = windows;
  assert.equal((await machines.list({ refreshHealth: true })).machines[1].threebotUrl, alternate);
});

test("losing the Tailscale roster cannot erase an identity conflict found on a Serve port", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-missing-roster-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const t3 = `https://${windowsHost}:8443`;
  const other = `https://${windowsHost}:9443`;
  const descriptors: Record<string, object> = { [t3]: windows, [other]: { environmentId: "other" } };
  const net = network(descriptors, { [other]: "0.1.53" });
  let hasRoster = true;
  const machines = createMachines({ ...windowsDiscovery, appDir, fetcher: net.fetcher,
    tailscalePeers: async () => { if (!hasRoster) throw new Error("Tailscale is unavailable"); return [windowsPeer]; },
    listLinks: async () => [link("win", "Windows", "reachable", [t3])],
  });
  assert.equal((await machines.list()).machines[1].threebotUrl, null);
  hasRoster = false;
  delete descriptors[other];
  assert.equal((await machines.list({ refreshHealth: true })).machines[1].threebotUrl, null);
  assert.equal(net.asked.filter((url) => url === other + "/.well-known/t3/environment").length, 2);
  assert.ok(!net.asked.includes(other + "/api/health"));
});

test("cached Tailnet aliases reconcile identity across rows after the roster is lost", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-cross-alias-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const t3 = `https://${windowsHost}:8443`;
  const address = `http://${windowsPeer.ips[0]}:3773`;
  const gateway = `https://${windowsHost}:9443`;
  const net = network({ [t3]: windows, [address]: { environmentId: "other" } }, { [gateway]: "0.1.53" });
  let hasRoster = true;
  const machines = createMachines({ ...windowsDiscovery, appDir, fetcher: net.fetcher,
    tailscalePeers: async () => { if (!hasRoster) throw new Error("Tailscale is unavailable"); return [windowsPeer]; },
    listLinks: async () => [link("win", "Windows", "reachable", [t3]), link("other", "Other", "reachable", [address])],
  });
  assert.ok((await machines.list()).machines.slice(1).every((machine) => machine.threebotUrl === null));
  hasRoster = false;
  assert.ok((await machines.list({ refreshHealth: true })).machines.slice(1).every((machine) => machine.threebotUrl === null));
  assert.ok(!net.asked.includes(gateway + "/api/health"));
});

test("a verified cached MagicDNS alias keeps an IP-linked gateway available without the roster", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-cached-magicdns-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const t3 = `https://${windowsHost}:8443`;
  const address = `http://${windowsPeer.ips[0]}:3773`;
  const gateway = `https://${windowsHost}:9443`;
  const descriptors: Record<string, typeof windows> = { [t3]: windows, [address]: windows };
  const net = network(descriptors, { [gateway]: "0.1.53" });
  let hasRoster = true;
  const machines = createMachines({ ...windowsDiscovery, appDir, fetcher: net.fetcher,
    tailscalePeers: async () => { if (!hasRoster) throw new Error("Tailscale is unavailable"); return [windowsPeer]; },
    listLinks: async () => [link("win", "Windows", "reachable", [address])],
  });
  assert.equal((await machines.list()).machines[1].threebotUrl, gateway);
  hasRoster = false;
  const [, machine] = (await machines.list({ refreshHealth: true })).machines;
  assert.equal(machine.threebotStatus, "detected");
  assert.equal(machine.threebotUrl, gateway);
  net.asked.length = 0;
  delete descriptors[t3]; // The previous association alone cannot verify the MagicDNS route.
  const [, unverified] = (await machines.list({ refreshHealth: true })).machines;
  assert.equal(unverified.threebotStatus, "unreachable");
  assert.ok(!net.asked.includes(gateway + "/api/health"));
});

test("a reassigned Tailnet IP must verify its T3 identity again before revealing its gateway", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-reassigned-ip-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const ip = `http://${windowsPeer.ips[0]}:3773`;
  const originalGateway = `https://${windowsHost}:8443`;
  const replacement = { ...windowsPeer, id: "p-replacement", hostName: "replacement", dnsName: "replacement.tail.ts.net" };
  const replacementGateway = `https://${replacement.dnsName}:8443`;
  const pendingPort = `https://${replacement.dnsName}:8444/.well-known/t3/environment`;
  const descriptors: Record<string, typeof windows> = { [ip]: windows };
  const net = network(descriptors, { [originalGateway]: "0.1.53", [replacementGateway]: "0.1.56" });
  let rosterPeer = windowsPeer;
  let now = 100_000;
  let timeout = true;
  const opts = { ...windowsDiscovery, appDir, now: () => now,
    tailscalePeers: async () => [rosterPeer], listLinks: async () => [link("win", "Windows", "reachable", [ip])],
    fetcher: async (url: string, init: RequestInit) => {
      if (timeout && url === pendingPort) await delay(5000, undefined, { signal: init.signal ?? undefined });
      return net.fetcher(url, init);
    },
  };
  const machines = createMachines(opts);
  assert.equal((await machines.list()).machines[1].threebotUrl, originalGateway);

  rosterPeer = replacement;
  delete descriptors[ip];
  now += 16_000;
  net.asked.length = 0;
  const [, waiting] = (await machines.list()).machines;
  assert.ok(net.asked.includes(ip + "/.well-known/t3/environment"));
  assert.equal(waiting.threebotStatus, "unreachable");
  assert.ok(!net.asked.includes(replacementGateway + "/api/health"));

  timeout = false;
  const restarted = createMachines(opts);
  assert.equal((await restarted.list()).machines[1].threebotStatus, "unreachable");
  assert.ok(!net.asked.includes(replacementGateway + "/api/health"));

  descriptors[ip] = windows;
  now += 16_000;
  assert.equal((await restarted.list()).machines[1].threebotUrl, replacementGateway);

  // A new peer can also take over the same MagicDNS name.
  rosterPeer = { ...replacement, id: "p-reusing-name" };
  delete descriptors[ip];
  now += 16_000;
  net.asked.length = 0;
  assert.equal((await restarted.list()).machines[1].threebotUrl, null);
  assert.ok(!net.asked.includes(replacementGateway + "/api/health"));
});

test("a relay-only link revalidates the gateway when another peer takes over its MagicDNS name", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-relay-peer-reassignment-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const gateway = `https://${windowsHost}:8443`;
  const t3 = `https://${windowsHost}:9443`;
  const descriptors: Record<string, typeof windows> = { [relay]: windows };
  const replacementGateway = "https://another-windows.tail.ts.net:8443";
  const net = network(descriptors, { [gateway]: "0.1.53", [replacementGateway]: "0.1.56" });
  let rosterPeer = windowsPeer;
  let now = 100_000;
  const opts = { ...windowsDiscovery, appDir, now: () => now, fetcher: net.fetcher,
    tailscalePeers: async () => [rosterPeer], listLinks: async () => [link("win", "Windows", "reachable", [relay])],
  };
  const machines = createMachines(opts);
  assert.equal((await machines.list()).machines[1].threebotUrl, gateway);
  rosterPeer = { ...windowsPeer, id: "p-reusing-magicdns" };
  now += 16_000;
  net.asked.length = 0;
  const [, waiting] = (await machines.list()).machines;
  assert.equal(waiting.threebotStatus, "unknown");
  assert.equal(waiting.threebotUrl, null);
  assert.ok(!net.asked.includes(gateway + "/api/health"));

  const restarted = createMachines(opts);
  assert.equal((await restarted.list()).machines[1].threebotUrl, null);
  assert.ok(!net.asked.includes(gateway + "/api/health"));

  descriptors[t3] = windows;
  now += 16_000;
  const [, recovered] = (await restarted.list()).machines;
  assert.equal(recovered.threebotStatus, "detected");
  assert.equal(recovered.threebotUrl, gateway);
  assert.ok(net.asked.includes(gateway + "/api/health"));

  rosterPeer = { ...windowsPeer, id: "p-another-windows", dnsName: "another-windows.tail.ts.net" };
  now += 16_000;
  assert.equal((await restarted.list()).machines[1].threebotStatus, "unreachable");
  assert.ok(!net.asked.includes(replacementGateway + "/api/health"));
});

test("a roster-only peer rechecks Threebot health after re-enrolling under the same name", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-roster-reenrollment-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const t3 = `https://${windowsHost}:9443`;
  const gateway = `https://${windowsHost}:8443`;
  const net = network({ [t3]: windows }, { [gateway]: "0.1.53" });
  let rosterPeer = windowsPeer;
  let now = 100_000;
  let checks = 0;
  const machines = createMachines({ ...windowsDiscovery, appDir, now: () => now,
    tailscalePeers: async () => [rosterPeer], listLinks: async () => [],
    fetcher: async (url, init) => {
      if (url === gateway + "/api/health") {
        checks++;
        if (rosterPeer.id !== windowsPeer.id) return new Response(null, { status: 502 });
      }
      return net.fetcher(url, init);
    },
  });
  assert.equal((await machines.list()).machines[1].threebotStatus, "detected");
  assert.equal(checks, 1);
  now += 16_000;
  assert.equal((await machines.list()).machines[1].threebotStatus, "detected");
  assert.equal(checks, 1);

  rosterPeer = { ...windowsPeer, id: "p-reenrolled" };
  now += 16_000;
  const [, offline] = (await machines.list()).machines;
  assert.equal(checks, 2);
  assert.equal(offline.threebotStatus, "unreachable");
  assert.equal(offline.threebotHttpStatus, 502);
  assert.equal(offline.threebotUrl, gateway);
});

test("a known gateway remains unreachable during a Serve metadata timeout", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-known-serve-timeout-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const t3 = `https://${windowsHost}:9443`;
  const gateway = `https://${windowsHost}:8443`;
  const net = network({ [t3]: windows }, { [gateway]: "0.1.53" });
  let healthy = true;
  const machines = createMachines({ ...windowsDiscovery, appDir,
    tailscalePeers: async () => [windowsPeer], listLinks: async () => [link("win", "Windows", "reachable", [t3])],
    fetcher: async (url, init) => {
      if (!healthy && url.startsWith(gateway + "/")) await delay(5000, undefined, { signal: init.signal ?? undefined });
      return net.fetcher(url, init);
    },
  });
  assert.equal((await machines.list()).machines[1].threebotStatus, "detected");
  healthy = false;
  const [, unreachable] = (await machines.list({ refreshHealth: true })).machines;
  assert.equal(unreachable.status, "online");
  assert.equal(unreachable.threebotStatus, "unreachable");
  assert.equal(unreachable.threebotUnreachableUrl, gateway);
  assert.equal(unreachable.threebotHttpStatus, undefined);
});

for (const [addressType, t3] of [["MagicDNS", `https://${windowsHost}:9443`], ["Tailnet IP", `http://${windowsPeer.ips[0]}:3773`]]) {
  test(`a confirmed ${addressType} link keeps its healthy gateway when an optional Serve port times out`, async (t) => {
    const appDir = await mkdtemp(path.join(tmpdir(), "machines-optional-serve-timeout-"));
    t.after(() => rm(appDir, { recursive: true, force: true }));
    const gateway = `https://${windowsHost}:8443`;
    const pending = `https://${windowsHost}:8444`;
    const net = network({ [t3]: windows }, { [gateway]: "0.1.53", [pending]: "0.1.56" });
    const machines = createMachines({ ...windowsDiscovery, appDir,
      tailscalePeers: async () => [windowsPeer], listLinks: async () => [link("win", "Windows", "reachable", [t3])],
      fetcher: async (url, init) => {
        if (url === pending + "/.well-known/t3/environment") await delay(5000, undefined, { signal: init.signal ?? undefined });
        return net.fetcher(url, init);
      },
    });
    for (const refreshHealth of [false, true]) {
      net.asked.length = 0;
      const [, machine] = (await machines.list({ refreshHealth })).machines;
      assert.equal(machine.threebotStatus, "detected");
      assert.equal(machine.threebotUrl, gateway);
      assert.ok(net.asked.includes(gateway + "/api/health"));
      assert.ok(!net.asked.includes(pending + "/api/health"));
    }
  });
}

test("a first health timeout is unknown until health checks can finish", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-health-timeout-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const t3 = `https://${windowsHost}:9443`;
  const gateway = `https://${windowsHost}:8443`;
  const net = network({ [t3]: windows });
  let timeout = true;
  const machines = createMachines({ ...windowsDiscovery, appDir,
    listLinks: async () => [link("win", "Windows", "reachable", [t3])],
    fetcher: async (url, init) => {
      if (timeout && url === gateway + "/api/health") await delay(5000, undefined, { signal: init.signal ?? undefined });
      return net.fetcher(url, init);
    },
  });
  const [, waiting] = (await machines.list()).machines;
  assert.equal(waiting.status, "online");
  assert.equal(waiting.threebotStatus, "unknown");
  timeout = false;
  assert.equal((await machines.list({ refreshHealth: true })).machines[1].threebotStatus, "not_detected");
});

test("referenced peer metadata starts alongside a full queue of linked addresses", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-referenced-budget-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const busy = Array.from({ length: 32 }, (_, index) =>
    link(`busy-${index}`, `Busy ${index}`, "reachable", [`http://busy-${index}.home.arpa:3773`]));
  const t3 = `https://${windowsHost}:9443`;
  const gateway = `https://${windowsHost}:8443`;
  const net = network({ [relay]: windows, [t3]: windows }, { [gateway]: "0.1.53" });
  const machines = createMachines({ ...windowsDiscovery, appDir,
    tailscalePeers: async () => [windowsPeer], listLinks: async () => [...busy, link("win", "Windows", "reachable", [relay])],
    fetcher: async (url, init) => {
      if (new URL(url).hostname.startsWith("busy-")) await delay(5000, undefined, { signal: init.signal ?? undefined });
      if (url === t3 + "/.well-known/t3/environment") await delay(1000, undefined, { signal: init.signal ?? undefined });
      return net.fetcher(url, init);
    },
  });
  for (const refreshHealth of [false, true]) {
    const { machines: list } = await machines.list({ refreshHealth });
    assert.equal(list.at(-1)?.threebotUrl, gateway);
  }
});

test("exact Serve checks are shared across sources without the Tailscale roster", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-direct-serve-budget-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const t3 = `https://${windowsHost}:9443`;
  const gateway = `https://${windowsHost}:8443`;
  const busy = link("busy", "Busy", "reachable",
    Array.from({ length: 8 }, (_, index) => `https://busy-${index}.tail.ts.net`));
  const net = network({ [t3]: windows }, { [gateway]: "0.1.53" });
  const machines = createMachines({ ...windowsDiscovery, appDir,
    listLinks: async () => [busy, link("win", "Windows", "reachable", [t3])],
    fetcher: async (url, init) => {
      if (new URL(url).hostname.startsWith("busy-")) await delay(5000, undefined, { signal: init.signal ?? undefined });
      if (url === t3 + "/.well-known/t3/environment") await delay(1000, undefined, { signal: init.signal ?? undefined });
      return net.fetcher(url, init);
    },
  });
  assert.equal((await machines.list()).machines.at(-1)?.threebotUrl, gateway);
  assert.equal((await machines.list({ refreshHealth: true })).machines.at(-1)?.threebotUrl, gateway);
});

test("discovery holds request slots until health response bodies finish", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-probe-body-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const links = Array.from({ length: 10 }, (_, index) => link(`peer-${index}`, `Peer ${index}`, "reachable"));
  let activeBodies = 0;
  let peakBodies = 0;
  const body = new TextEncoder().encode(JSON.stringify({ ok: true, version: "0.1.53" }));
  const machines = createMachines({ ...windowsDiscovery, appDir, listLinks: async () => links, fetcher: async (address) => {
    if (!address.endsWith("/api/health")) return new Response(null, { status: 404 });
    let timer: ReturnType<typeof setTimeout>;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        activeBodies++;
        peakBodies = Math.max(peakBodies, activeBodies);
        timer = setTimeout(() => { activeBodies--; controller.enqueue(body); controller.close(); }, 20);
      },
      cancel() { clearTimeout(timer); activeBodies--; },
    }));
  } });
  assert.ok((await machines.list()).machines.every((machine) => machine.threebotStatus === "detected"));
  assert.ok(peakBodies <= 32, `saw ${peakBodies} concurrent response bodies`);
  assert.equal(activeBodies, 0);
});

test("slow linked gateways cannot serialize all health checks ahead of a healthy later row", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-probe-concurrency-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const links = Array.from({ length: 6 }, (_, index) => link(`slow-${index}`, `Slow ${index}`, "reachable"));
  links.push(link("win", "Windows", "reachable", [`https://${windowsHost}`]));
  let release = () => {};
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let notify = (_started: boolean) => {};
  const started = new Promise<boolean>((resolve) => { notify = resolve; });
  const net = network({}, { [`https://${windowsHost}`]: "0.1.53" });
  const machines = createMachines({ ...windowsDiscovery, appDir, listLinks: async () => links,
    fetcher: async (url, init) => {
      if (url.endsWith("/api/health") && new URL(url).hostname.startsWith("slow-")) await blocked;
      if (url === `https://${windowsHost}/api/health`) notify(true);
      return net.fetcher(url, init);
    },
  });
  const discovery = machines.list();
  const timeout = setTimeout(() => notify(false), 1500);
  const reachedHealthy = await started;
  clearTimeout(timeout);
  release();
  const result = await discovery;
  assert.equal(reachedHealthy, true);
  assert.equal(result.machines.at(-1)?.threebotStatus, "detected");
});

test("a match with an offline T3 link can detect Threebot and retains outage evidence through a later timeout", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-health-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const url = `https://${windowsHost}:8443`;
  let health: number | null = 502;
  const net = network({});
  const machines = createMachines({ ...windowsDiscovery, appDir,
    tailscalePeers: async () => [windowsPeer], listLinks: async () => [link("win", "Windows", "unreachable", [relay])],
    fetcher: async (address, init) => {
      if (address !== url + "/api/health") return net.fetcher(address, init);
      if (health === null) throw new DOMException("Timed out", "TimeoutError");
      return health === 200 ? Response.json({ ok: true, version: "0.1.53" }) : new Response(null, { status: health });
    },
  });
  const [, error] = (await machines.list()).machines;
  assert.equal(error.threebotHttpStatus, 502);
  health = null;
  const [, missing] = (await machines.list({ refreshHealth: true })).machines;
  assert.equal(missing.threebotStatus, "unreachable");
  assert.equal(missing.threebotUnreachableUrl, url);
  assert.equal(missing.threebotHttpStatus, undefined);
  health = 200;
  const [, recovered] = (await machines.list({ refreshHealth: true })).machines;
  assert.equal(recovered.status, "unreachable");
  assert.equal(recovered.threebotStatus, "detected");
  assert.equal(recovered.threebotUrl, url);
});

test("fresh health waits for an ordinary lookup then checks Threebot again", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-fresh-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const url = `https://${windowsHost}:8443`;
  const net = network({ [relay]: windows }, { [url]: "0.1.53" });
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const links = [link("win", "Windows", "reachable", [relay, url])];
  let calls = 0;
  let time = 0;
  let down = false;
  const machines = createMachines({ ...windowsDiscovery, appDir, now: () => time,
    listLinks: async () => { if (++calls === 2) await gate; return links; },
    fetcher: async (address, init) => down && address === url + "/api/health"
      ? new Response(null, { status: 502 }) : net.fetcher(address, init),
  });
  await machines.list();
  down = true;
  time++;
  const ordinary = machines.list({ maxAge: 0 });
  const fresh = machines.list({ refreshHealth: true });
  release();
  assert.equal((await ordinary).machines[1].threebotStatus, "detected");
  assert.equal((await fresh).machines[1].threebotStatus, "unreachable");
  assert.equal(calls, 3);
});

test("pair surfaces transport, TLS, and Cloudflare Access diagnostics instead of wrong-machine and falls back across Tailscale Serve ports", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-pair-diag-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const secretCode = "PAIRING-SECRET-TOKEN-999";

  // 1. Transport error during descriptor fetch reports specific timeout diagnostic, not "different machine"
  const timeoutMachines = createMachines({
    ...windowsDiscovery,
    appDir,
    listLinks: async () => [link("win", "Windows", "reachable", [`https://${windowsHost}:8443`])],
    fetcher: async (url) => {
      if (url === `https://${windowsHost}:8443/.well-known/t3/environment`) {
        throw new TypeError("fetch failed", {
          cause: new AggregateError([
            Object.assign(new Error("connect ETIMEDOUT 100.72.10.11:8443"), { code: "ETIMEDOUT", address: "100.72.10.11" }),
            Object.assign(new Error("connect ENETUNREACH fd7a:115c:a1e0::10:8443"), { code: "ENETUNREACH", address: "fd7a:115c:a1e0::10" }),
          ]),
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  await assert.rejects(timeoutMachines.pair("win", secretCode), (err: unknown) => {
    assert.ok(err instanceof PeerRequestError);
    assert.equal(err.diagnostic.category, "timeout");
    assert.equal(err.diagnostic.addressFamily, "IPv4+IPv6");
    assert.equal(err.diagnostic.errorCode, "ETIMEDOUT");
    assert.doesNotMatch(err.message, /different machine/i);
    assert.doesNotMatch(err.message, /100\.72\.10\.11|fd7a:115c:a1e0::10|PAIRING-SECRET-TOKEN-999/);
    return true;
  });

  // 2. Cloudflare Access 302 during token exchange surfaces cloudflare_access and never leaks code
  const cfMachines = createMachines({
    ...windowsDiscovery,
    appDir,
    listLinks: async () => [link("win", "Windows", "reachable", [`https://${windowsHost}:8443`])],
    fetcher: async (url) => {
      if (url === `https://${windowsHost}:8443/.well-known/t3/environment`) return Response.json(windows);
      if (url === `https://${windowsHost}:8443/oauth/token`) {
        return new Response(null, { status: 302, headers: { location: "https://org.cloudflareaccess.com/cdn-cgi/access/login/t3?token=abc" } });
      }
      return new Response(null, { status: 404 });
    },
  });
  await assert.rejects(cfMachines.pair("win", secretCode), (err: unknown) => {
    assert.ok(err instanceof PeerRequestError);
    assert.equal(err.diagnostic.category, "cloudflare_access");
    assert.equal(err.diagnostic.cloudflareAccess, true);
    assert.equal(err.diagnostic.httpStatus, 302);
    assert.equal(err.diagnostic.redirectTarget, "https://org.cloudflareaccess.com");
    assert.doesNotMatch(err.message, /PAIRING-SECRET-TOKEN-999/);
    return true;
  });

  // 3. When T3 Code lives on Tailscale Serve port :8443 instead of :443, pair discovers and pairs it via tailscaleHost
  const serve8443 = `https://${windowsHost}:8443`;
  const serveNet = network({ [serve8443]: windows });
  const serveMachines = createMachines({
    ...windowsDiscovery,
    appDir,
    tailscalePeers: async () => [windowsPeer],
    listLinks: async () => [link("win", "Windows", "reachable", [])],
    fetcher: serveNet.fetcher,
  });
  assert.deepEqual(await serveMachines.pair("win", "GOODCODE"), { environmentId: "win", baseUrl: serve8443 });

  // 4. 404 or non-T3 JSON (missing environmentId) on :443 wins over ECONNREFUSED on other Serve ports
  const refused = () => new TypeError("fetch failed", {
    cause: Object.assign(new Error("connect ECONNREFUSED 100.72.10.11:9443"), { code: "ECONNREFUSED", address: "100.72.10.11" }),
  });
  const wrongJsonMachines = createMachines({
    ...windowsDiscovery,
    appDir,
    tailscalePeers: async () => [windowsPeer],
    listLinks: async () => [link("win", "Windows", "reachable", [])],
    fetcher: async (url) => {
      if (url === `https://${windowsHost}/.well-known/t3/environment`) return Response.json({ ok: true, version: "0.1.61" });
      throw refused();
    },
  });
  await assert.rejects(wrongJsonMachines.pair("win", secretCode), (err: unknown) => {
    assert.ok(err instanceof PeerRequestError);
    assert.equal(err.diagnostic.category, "invalid_response");
    assert.match(err.message, /did not answer as T3 Code/i);
    assert.doesNotMatch(err.message, /different machine/i);
    return true;
  });

  const notFoundMachines = createMachines({
    ...windowsDiscovery,
    appDir,
    tailscalePeers: async () => [windowsPeer],
    listLinks: async () => [link("win", "Windows", "reachable", [])],
    fetcher: async (url) => {
      if (url === `https://${windowsHost}/.well-known/t3/environment`) return new Response("not found", { status: 404 });
      throw refused();
    },
  });
  await assert.rejects(notFoundMachines.pair("win", secretCode), (err: unknown) => {
    assert.ok(err instanceof PeerRequestError);
    assert.equal(err.diagnostic.category, "http_status");
    assert.equal(err.diagnostic.httpStatus, 404);
    assert.match(err.message, /Another service/i);
    return true;
  });

  // 5. Genuine wrong environmentId on :443 wins over ECONNREFUSED on later Serve ports
  const differentMachines = createMachines({
    ...windowsDiscovery,
    appDir,
    listLinks: async () => [link("win", "Windows", "reachable", [`https://${windowsHost}`, `https://${windowsHost}:9443`])],
    fetcher: async (url) => {
      if (url === `https://${windowsHost}/.well-known/t3/environment`) return Response.json({ environmentId: "other-box" });
      throw refused();
    },
  });
  await assert.rejects(differentMachines.pair("win", secretCode), /answers as a different machine/i);

  // 6. autoPair with relay-first URLs stops after a verified 401 token rejection instead of re-sending the one-time code
  const tokenPosts: string[] = [];
  const autoPairReject = createMachines({
    ...windowsDiscovery,
    appDir,
    listLinks: async () => [{ ...link("win", "Windows", "reachable", [relay, `https://${windowsHost}`]), access: "full-access" }],
    pairClient: async () => ({
      type: "credential",
      environmentId: "win",
      label: "Windows",
      urls: [relay, `https://${windowsHost}`],
      credential: "EXPIRED-CODE",
      expiresAt: "2027-01-01T00:00:00.000Z",
    }),
    fetcher: async (url) => {
      if (url.endsWith("/.well-known/t3/environment")) return Response.json(windows);
      if (url.endsWith("/oauth/token")) {
        tokenPosts.push(url);
        return new Response("{}", { status: 401 });
      }
      return new Response(null, { status: 404 });
    },
  });
  await assert.rejects(autoPairReject.autoPair("win"), /pairing code didn't work/i);
  assert.deepEqual(tokenPosts, [`${relay}/oauth/token`]);
});

test("discovery bounds 403 error preview reads instead of buffering unbounded response bodies", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-403-cap-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const gateway = `https://${windowsHost}:8443`;
  const net = network({ [relay]: windows }, { [gateway]: "0.1.61" });
  let mode: "ok" | "big-403" = "ok";
  let chunksPulled = 0;
  let cancelled = false;
  const machines = createMachines({
    ...windowsDiscovery,
    appDir,
    tailscalePeers: async () => [windowsPeer],
    listLinks: async () => [link("win", "Windows", "reachable", [relay, gateway])],
    fetcher: async (url, init) => {
      if (mode === "big-403" && url === `${gateway}/api/health`) {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            chunksPulled++;
            controller.enqueue(new Uint8Array(4096).fill(65));
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(stream, { status: 403, headers: { "content-type": "text/html", "cf-mitigated": "challenge" } });
      }
      return net.fetcher(url, init);
    },
  });
  assert.equal((await machines.list()).machines[1].threebotStatus, "detected");
  mode = "big-403";
  const [, unreachable] = (await machines.list({ refreshHealth: true })).machines;
  assert.equal(unreachable.threebotStatus, "unreachable");
  assert.equal(unreachable.threebotDiagnostic?.category, "cloudflare_access");
  assert.ok(chunksPulled <= 2, `expected capped preview read, pulled ${chunksPulled} chunks`);
  assert.equal(cancelled, true, "stream cancelled after preview cap");
});

test("probeThreebot attaches structured diagnostics to unreachable gateways and clears them on recovery", async (t) => {
  const appDir = await mkdtemp(path.join(tmpdir(), "machines-health-diag-"));
  t.after(() => rm(appDir, { recursive: true, force: true }));
  const gateway = `https://${windowsHost}:8443`;
  const net = network({ [relay]: windows }, { [gateway]: "0.1.61" });
  let mode: "ok" | "tls" | "502" = "ok";
  const machines = createMachines({
    ...windowsDiscovery,
    appDir,
    tailscalePeers: async () => [windowsPeer],
    listLinks: async () => [link("win", "Windows", "reachable", [relay, gateway])],
    fetcher: async (url, init) => {
      if (url === `${gateway}/api/health`) {
        if (mode === "tls") {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("self-signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }),
          });
        }
        if (mode === "502") return new Response(null, { status: 502 });
      }
      return net.fetcher(url, init);
    },
  });
  const [, healthy] = (await machines.list()).machines;
  assert.equal(healthy.threebotStatus, "detected");
  assert.equal(healthy.threebotError, undefined);
  assert.equal(healthy.threebotDiagnostic, undefined);

  mode = "tls";
  const [, tlsDown] = (await machines.list({ refreshHealth: true })).machines;
  assert.equal(tlsDown.threebotStatus, "unreachable");
  assert.equal(tlsDown.threebotDiagnostic?.category, "tls");
  assert.equal(tlsDown.threebotDiagnostic?.errorCode, "DEPTH_ZERO_SELF_SIGNED_CERT");
  assert.match(tlsDown.threebotError ?? "", /TLS handshake failed/);

  mode = "502";
  const [, badGw] = (await machines.list({ refreshHealth: true })).machines;
  assert.equal(badGw.threebotStatus, "unreachable");
  assert.equal(badGw.threebotHttpStatus, 502);
  assert.equal(badGw.threebotDiagnostic?.category, "http_status");
  assert.equal(badGw.threebotDiagnostic?.httpStatus, 502);

  mode = "ok";
  const [, recovered] = (await machines.list({ refreshHealth: true })).machines;
  assert.equal(recovered.threebotStatus, "detected");
  assert.equal(recovered.threebotError, undefined);
  assert.equal(recovered.threebotDiagnostic, undefined);
});

test("leaving a linked thread while its stream is still opening ends the stream", async (t) => {
  let opening!: () => void, open!: () => void, cancelled!: () => void;
  const asked = new Promise<void>((resolve) => { opening = resolve; });
  const ready = new Promise<void>((resolve) => { open = resolve; });
  const ended = new Promise<string>((resolve) => { cancelled = () => resolve("cancelled"); });
  const routes = createMachineRoutes({
    machineFor: async () => ({ route: "linked", status: "online", label: "NAS" }),
    streamLinkedThread: async () => { opening(); await ready; return { done: new Promise(() => {}), cancel: () => cancelled() }; },
  } as unknown as Parameters<typeof createMachineRoutes>[0]);
  let closed!: () => void;
  const gone = new Promise<void>((resolve) => { closed = resolve; });
  const server = http.createServer((req, res) => { res.on("close", closed); void routes.handle(req, res, new URL(req.url!, "http://x")); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const request = http.get({ port: (server.address() as AddressInfo).port, path: "/api/machines/nas/threads/thread/stream" });
  request.on("error", () => {});
  await asked;
  request.destroy();
  await gone;
  open();
  assert.equal(await Promise.race([ended, delay(1_000, "still open")]), "cancelled");
});

test("leaving a linked thread while resolving the machine never opens or leaks the stream", async (t) => {
  let looking!: () => void, resolved!: () => void;
  const looked = new Promise<void>((resolve) => { looking = resolve; });
  const ready = new Promise<void>((resolve) => { resolved = resolve; });
  let opened = false;
  const routes = createMachineRoutes({
    machineFor: async () => { looking(); await ready; return { route: "linked", status: "online", label: "NAS" }; },
    streamLinkedThread: async () => { opened = true; return { done: new Promise(() => {}), cancel: () => {} }; },
  } as unknown as Parameters<typeof createMachineRoutes>[0]);
  let closed!: () => void;
  const gone = new Promise<void>((resolve) => { closed = resolve; });
  const server = http.createServer((req, res) => { res.on("close", closed); void routes.handle(req, res, new URL(req.url!, "http://x")); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const request = http.get({ port: (server.address() as AddressInfo).port, path: "/api/machines/nas/threads/thread/stream" });
  request.on("error", () => {});
  await looked;
  request.destroy();
  await gone;
  resolved();
  await delay(50);
  assert.equal(opened, false);
});
