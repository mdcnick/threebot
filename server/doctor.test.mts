import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { collectDoctorFacts, doctorReport, evaluateDoctor, formatDoctor, nodeAtLeast, parseMeminfo, parseOsRelease, sshTargetFrom, type DoctorFacts } from "./doctor.mts";
import { sandboxWarning } from "./sandbox.mts";
import { serviceSpec } from "./service.mts";

const GiB = 1024 ** 3;

/** A healthy 8 GiB Ubuntu VPS with everything running; tests change one thing at a time. */
function facts(patch: Partial<DoctorFacts> = {}): DoctorFacts {
  const base: DoctorFacts = {
    platform: "linux", osName: "Ubuntu 24.04.1 LTS", arch: "x64",
    totalMem: 8 * GiB, swapTotal: 2 * GiB, nodeVersion: "v24.11.0",
    home: "/home/me/.threebot", diskFree: 40 * GiB, diskTotal: 80 * GiB,
    gatewayLog: { file: "/home/me/.threebot/logs/gateway.log", bytes: 1024 * 1024 },
    service: { supported: true, installed: true, scope: "user", file: "/home/me/.config/systemd/user/threebot.service", active: "active", systemd: true },
    linger: { user: "me", state: "yes" },
    gateway: { running: true, version: "0.1.55", url: "http://127.0.0.1:3780" },
    t3: { url: "http://127.0.0.1:3773", binary: "/home/me/.local/bin/t3", loopback: true, reachable: true, version: "0.1.9" },
    access: { host: "127.0.0.1", password: true, cfAccess: false, tailscale: true, tunnel: false, tunnelUrl: null, tunnelError: null },
    bridge: { path: "/home/me/.threebot/runtime/current/server/threebot-mcp-bridge.mjs", exists: true, antigravity: false },
    headless: true, sshTarget: "me@203.0.113.7", port: 3780,
  };
  return { ...base, ...patch };
}
const check = (f: DoctorFacts, id: string) => evaluateDoctor(f).find((c) => c.id === id)!;

test("a healthy server passes every check", () => {
  const report = doctorReport(evaluateDoctor(facts()));
  assert.equal(report.ok, true);
  assert.deepEqual(report.checks.map((c) => [c.id, c.status]), [
    ["memory", "ok"], ["disk", "ok"], ["node", "ok"], ["service", "ok"], ["t3", "ok"], ["access", "ok"], ["bridge", "ok"],
  ]);
  assert.match(formatDoctor(report), /Everything looks good\.$/);
});

test("2 GiB of RAM with no swap is a warning with the commands to add swap", () => {
  const memory = check(facts({ totalMem: 2 * GiB, swapTotal: 0 }), "memory");
  assert.equal(memory.status, "warn");
  assert.match(memory.summary, /no swap/);
  assert.ok(memory.fix?.some((line) => line.includes("fallocate -l 2G /swapfile")));
  assert.equal(check(facts({ totalMem: 2 * GiB, swapTotal: 1 * GiB }), "memory").status, "ok");
  assert.equal(check(facts({ totalMem: 4 * GiB, swapTotal: 0 }), "memory").status, "info");
  // macOS reports no swap figure, and is never warned about it.
  assert.equal(check(facts({ platform: "darwin", totalMem: 2 * GiB, swapTotal: null }), "memory").status, "ok");
});

test("low disk is a warning, almost none a failure, and an oversized log says how to empty it", () => {
  assert.equal(check(facts({ diskFree: 1 * GiB }), "disk").status, "warn");
  assert.equal(check(facts({ diskFree: 100 * 1024 * 1024 }), "disk").status, "fail");
  const bigLog = check(facts({ gatewayLog: { file: "/home/me/.threebot/logs/gateway.log", bytes: 500 * 1024 * 1024 } }), "disk");
  assert.equal(bigLog.status, "warn");
  assert.ok(bigLog.fix?.some((line) => line.startsWith(": > /home/me/.threebot/logs/gateway.log")));
});

test("Node older than 22.18 fails", () => {
  assert.equal(check(facts({ nodeVersion: "v22.17.1" }), "node").status, "fail");
  assert.equal(check(facts({ nodeVersion: "v22.18.0" }), "node").status, "ok");
  assert.equal(nodeAtLeast("v23.0.0"), true);
  assert.equal(nodeAtLeast("v20.19.5"), false);
});

test("linger off on a user service warns with the exact loginctl command", () => {
  const service = check(facts({ linger: { user: "me", state: "no" } }), "service");
  assert.equal(service.status, "warn");
  assert.ok(service.details?.includes("Linger for me: no"));
  assert.deepEqual(service.fix, ["sudo loginctl enable-linger me"]);
});

test("a failed unit fails with how to read its logs, and a root system unit says journalctl", () => {
  const user = check(facts({ service: { ...facts().service, active: "failed" } }), "service");
  assert.equal(user.status, "fail");
  assert.ok(user.fix?.some((line) => line.startsWith("tail -n 50")));
  const system = check(facts({ service: { ...facts().service, scope: "system", file: "/etc/systemd/system/threebot.service", active: "failed" }, linger: { user: "root", state: "yes" } }), "service");
  assert.match(system.summary, /systemd system unit/);
  assert.ok(system.fix?.includes("journalctl -u threebot.service -n 50 --no-pager"));
});

test("a non-root check on a box with root's system unit says so instead of 'not installed'", () => {
  const elsewhere = check(facts({ service: { ...facts().service, installed: false, active: null, systemUnitElsewhere: true }, linger: null }), "service");
  assert.equal(elsewhere.status, "info");
  assert.match(elsewhere.summary, /root's system unit/);
});

test("no service installed warns; no systemd (a container) points at --no-service", () => {
  assert.deepEqual(check(facts({ service: { ...facts().service, installed: false, active: null } }), "service").fix, ["threebot up"]);
  const container = check(facts({ service: { ...facts().service, installed: false, active: null, systemd: false }, linger: null }), "service");
  assert.equal(container.status, "info");
  assert.match(container.fix?.[0] ?? "", /--no-service/);
});

test("T3 Code not answering fails, with an install hint when there is no t3", () => {
  const missing = check(facts({ t3: { ...facts().t3, reachable: false, binary: null } }), "t3");
  assert.equal(missing.status, "fail");
  assert.match(missing.fix?.[0] ?? "", /threebot up/);
  assert.match(check(facts({ t3: { ...facts().t3, reachable: false } }), "t3").fix?.[0] ?? "", /t3 service install/);
});

test("an exposed listener or a public tunnel without a password fails", () => {
  assert.equal(check(facts({ access: { ...facts().access, host: "0.0.0.0", password: false } }), "access").status, "fail");
  assert.equal(check(facts({ access: { ...facts().access, host: "0.0.0.0", password: false, cfAccess: true } }), "access").status, "ok");
  assert.equal(check(facts({ access: { ...facts().access, tailscale: false, tunnel: true, password: false } }), "access").status, "fail");
  const ok = check(facts({ access: { ...facts().access, tailscale: false, tunnel: true, tunnelUrl: "https://a-b.trycloudflare.com" } }), "access");
  assert.equal(ok.status, "ok");
  assert.match(ok.summary, /https:\/\/a-b\.trycloudflare\.com/);
});

test("a headless loopback-only server gets the SSH forward and remote-access commands", () => {
  const access = check(facts({ access: { ...facts().access, tailscale: false } }), "access");
  assert.equal(access.status, "info");
  assert.ok(access.fix?.includes("ssh -L 3780:127.0.0.1:3780 me@203.0.113.7   # from your computer, then open http://127.0.0.1:3780"));
  assert.ok(access.fix?.some((line) => line.startsWith("threebot up --tunnel")));
});

test("a missing bridge fails the report", () => {
  const report = doctorReport(evaluateDoctor(facts({ bridge: { ...facts().bridge, exists: false } })));
  assert.equal(report.ok, false);
  assert.match(formatDoctor(report), /1 problem and 0 warnings\./);
});

test("parsers read /proc/meminfo, /etc/os-release and SSH_CONNECTION", () => {
  assert.deepEqual(parseMeminfo("MemTotal:        2014520 kB\nMemFree: 1 kB\nSwapTotal:             0 kB\n"), { total: 2014520 * 1024, swap: 0 });
  assert.deepEqual(parseMeminfo(""), { total: null, swap: null });
  assert.equal(parseOsRelease('NAME="Ubuntu"\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n'), "Ubuntu 24.04.1 LTS");
  assert.equal(sshTargetFrom({ SSH_CONNECTION: "198.51.100.2 51234 203.0.113.7 22" }, "root"), "root@203.0.113.7");
  assert.equal(sshTargetFrom({ SSH_CONNECTION: "2001:db8::2 51234 2001:db8::1 22" }, "me"), "me@[2001:db8::1]");
  assert.equal(sshTargetFrom({ SSH_CONNECTION: "x y $(evil) 22" }, "me"), null);
  // A NAT'd cloud VM sees its private address: the laptop needs the public one.
  assert.equal(sshTargetFrom({ SSH_CONNECTION: "198.51.100.2 51234 10.0.1.5 22" }, "ubuntu"), "ubuntu@<your-server>");
  assert.equal(sshTargetFrom({ SSH_CONNECTION: "198.51.100.2 51234 172.31.4.9 22" }, "ubuntu"), "ubuntu@<your-server>");
  assert.equal(sshTargetFrom({ SSH_CONNECTION: "198.51.100.2 51234 100.72.1.1 22" }, "ubuntu"), "ubuntu@<your-server>");
  assert.equal(sshTargetFrom({ SSH_CONNECTION: "198.51.100.2 51234 172.32.0.1 22" }, "ubuntu"), "ubuntu@172.32.0.1");
  assert.equal(sshTargetFrom({}, "me"), null);
});

test("collecting facts only reads: loginctl, systemctl and HTTP are asked, nothing is written", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "tb-doctor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, ".threebot");
  const appDir = path.join(home, "bots", ".botapp");
  await mkdir(appDir, { recursive: true });
  await writeFile(path.join(appDir, "access.json"), JSON.stringify({ password: { salt: "s", hash: "h" }, tunnel: { enabled: true } }));
  await writeFile(path.join(appDir, "tunnel-url"), "https://x-y.trycloudflare.com\n");
  const calls: string[] = [];
  const result = await collectDoctorFacts({
    home, port: 3780, t3Url: "http://127.0.0.1:3773", host: "127.0.0.1",
    spec: serviceSpec({ node: "/usr/bin/node", cli: path.join(root, "cli.mjs"), home, nodeArgs: [] }),
    appDir, bridgePath: path.join(root, "missing-bridge.mjs"), botPasswordSet: false, cfAccess: false, user: "me",
    platform: process.platform, env: { HOME: root, GEMINI_HOME: path.join(root, ".gemini") },
    exec: async (command, args) => { calls.push([command, ...args].join(" ")); return "no\n"; },
    health: async () => ({ ok: true, version: "9.9.9" }),
    probe: async () => ({ reachable: false, environmentId: null, label: null, version: null }),
  });
  assert.equal(result.access.password, true);
  assert.equal(result.access.tunnel, true);
  assert.equal(result.access.tunnelUrl, "https://x-y.trycloudflare.com");
  assert.equal(result.gateway.version, "9.9.9");
  assert.equal(result.bridge.exists, false);
  assert.ok(calls.every((call) => /^(loginctl show-user|systemctl (--user )?is-active)/.test(call)), calls.join("; "));
});

test("a sandbox setting that does nothing is a warning, and only shows when set", () => {
  assert.equal(check(facts(), "sandbox"), undefined);
  const sandbox = check(facts({ sandboxWarning: sandboxWarning({ THREEBOT_SANDBOX_MODE: "docker" }) }), "sandbox");
  assert.equal(sandbox.status, "warn");
  assert.match(sandbox.summary, /NOT SANDBOXED: THREEBOT_SANDBOX_MODE=docker/);
});
