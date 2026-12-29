import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { startFakeT3 } from "../scripts/fixture-t3.mts";
import { provisionManagedT3 } from "./profile-t3-manager.mts";
import {
  addLocalProfile,
  addProfile,
  editProfile,
  profileConnections,
  profileUrl,
  readProfiles,
  removeProfile,
  startProfileGateways,
} from "./profiles.mts";

// This file's own range of managed T3 ports: other files and checkouts run at the same time and scan too.
process.env.THREEBOT_MANAGED_T3_FIRST_PORT ??= String(10_000 + (process.pid % 2_000) * 10);

const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));

async function reservePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  return { port: (server.address() as AddressInfo).port, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

async function stop(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "close");
  child.kill();
  await closed;
}

function http(url: string, method = "GET", body?: object, headers: Record<string, string> = {}, timeoutMs = 10_000) {
  const target = new URL(url);
  return new Promise<{ status: number; body: any; cookie?: string }>((resolve, reject) => {
    // A connection of its own each time: a kept-alive one may belong to a gateway that has since been replaced.
    const req = request({ hostname: "127.0.0.1", port: target.port, path: target.pathname, method, agent: false,
      headers: { host: target.host, ...(body ? { "content-type": "application/json" } : {}), ...headers } }, res => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { data += chunk; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode!, body: JSON.parse(data), cookie: res.headers["set-cookie"]?.[0]?.split(";")[0] }); }
        catch (error) { reject(error); }
      });
    });
    req.on("error", (error: Error) => {
      if (error.message === "Gateway request timed out") return reject(error);
      reject(Object.assign(new Error(`${method} ${url}: ${error.message}`, { cause: error }), { code: (error as NodeJS.ErrnoException).code }));
    });
    // Endpoints like /api/profile-connections and DELETE /api/profiles/:id wait up to 2s on upstream/child
    // shutdown; keep enough headroom for slower Windows CI runners running server tests in parallel.
    req.setTimeout(timeoutMs, () => req.destroy(new Error("Gateway request timed out")));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function waitFor(check: () => Promise<boolean>, message: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await delay(100);
  }
  throw new Error(message);
}

test("profile CLI and managed gateways isolate settings, bots, rooms, Vault, T3 connections, and login", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-profiles-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Personal's token is its own, so any request carrying it to another environment is a leak.
  const PERSONAL_TOKEN = "fixture-personal";
  const seenByOthers: string[] = [];
  const watch = (request: { authorization?: string }) => { if (request.authorization) seenByOthers.push(request.authorization); };
  const t3Personal = await startFakeT3(root, 0, { environmentId: "test-personal", tokens: [PERSONAL_TOKEN] });
  let t3Work = await startFakeT3(root, 0, { environmentId: "test-work", observeRequest: watch });
  let personalOnline = true;
  const t3Lab = await startFakeT3(root, 0, { environmentId: "test-lab", observeRequest: watch });
  // Ports come out in order here; Work can't be Personal's next one, which Tailscale keeps.
  const reserved = await Promise.all([reservePort(), reservePort(), reservePort()]);
  await Promise.all(reserved.map(port => port.close()));
  // Three distinct ports in order: the lowest and highest are at least two apart.
  const [personal, , work] = reserved.sort((a, b) => a.port - b.port);
  const personalUrl = `http://127.0.0.1:${personal.port}`;
  const workUrl = `http://work.threebot.localhost:${work.port}`;
  const tokenPath = path.join(root, "input-token");
  await writeFile(tokenPath, "fixture-only\n");
  const env = {
    PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT,
    HOME: root, USERPROFILE: root, THREEBOT_HOME: root, PORT: String(personal.port),
    T3_URL: `http://127.0.0.1:${t3Personal.port}`, T3_TOKEN: PERSONAL_TOKEN,
    THREEBOT_TELEMETRY_URL: "http://127.0.0.1:9/v1/ping",
  };
  let gateway: ChildProcess | undefined;
  let logs = "";
  async function command(...args: string[]) {
    const child = spawn(process.execPath, [cli, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let output = "";
    child.stdout.on("data", chunk => { const s = String(chunk); stdout += s; output += s; });
    child.stderr.on("data", chunk => { output += String(chunk); });
    const [code] = await once(child, "close");
    return { code, stdout, output };
  }
  // How many gateways have started on this URL's port: each prints this line once it listens.
  const starts = (url: string) => logs.split(`bot gateway on http://127.0.0.1:${new URL(url).port} `).length - 1;
  // A restart is done once the new gateway says it listens. A health check alone can reach the old one
  // while it shuts down, and the next request then finds that process gone (read ECONNRESET).
  async function waitForStart(url: string, before: number, message: string) {
    await waitFor(async () => starts(url) > before && (await http(url + "/api/health")).status === 200, message);
  }
  async function start({ profiles = true } = {}) {
    const url = profiles ? workUrl : personalUrl;
    const before = starts(url);
    gateway = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
    gateway.stdout?.on("data", chunk => { logs += String(chunk); });
    gateway.stderr?.on("data", chunk => { logs += String(chunk); });
    await waitForStart(url, before, profiles ? "Work failed to start" : "Personal failed to start");
  }

  try {
    const add = (url: string) => command("profile", "add", "work", "--name", "Work", "--port", String(work.port), "--t3-url", url, "--t3-token-file", tokenPath);
    const sameEnvironment = await add(env.T3_URL);
    assert.equal(sameEnvironment.code, 1);
    assert.match(sameEnvironment.output, /different T3 Code environment/);
    // Personal's Tailscale listener defaults to the next port, so a profile can't take it.
    const tailnetPort = await command("profile", "add", "work", "--name", "Work", "--port", String(personal.port + 1), "--t3-url", `http://127.0.0.1:${t3Work.port}`, "--t3-token-file", tokenPath);
    assert.equal(tailnetPort.code, 1);
    assert.match(tailnetPort.output, /unused profile port/);
    const added = await add(`http://127.0.0.1:${t3Work.port}`);
    assert.equal(added.code, 0, added.output);
    assert.equal(readProfiles(root, personal.port)[0]?.environmentId, "test-work");
    const manifest = await readFile(path.join(root, "profiles.json"), "utf8");
    assert.ok(!manifest.includes("fixture-only"));
    const listed = await command("profile", "list", "--json");
    const entries = JSON.parse(listed.stdout);
    assert.deepEqual(entries.map((p: { name: string }) => p.name), ["Personal", "Work"]);

    // Settings → Labs → User profiles starts off: the default profile ignores profiles.json entirely.
    await start({ profiles: false });
    assert.equal((await http(personalUrl + "/api/settings")).body.beta.profiles, false);
    assert.equal((await http(personalUrl + "/api/profiles")).body, null);
    assert.equal((await http(personalUrl + "/api/profiles", "POST", { name: "Lab" }, { origin: personalUrl })).status, 404);
    assert.equal((await http(personalUrl + "/api/profiles/personal", "PATCH", { name: "Home" }, { origin: personalUrl })).status, 404);
    assert.equal((await http(personalUrl + "/api/profile-connections")).status, 404);
    await delay(1000);
    assert.equal(await http(workUrl + "/api/health").catch(() => null), null, "Work started with the beta switch off");
    assert.equal(existsSync(path.join(root, "personal-profile.json")), false);
    assert.equal(existsSync(path.join(root, "profiles", "work", "bots")), false);

    assert.equal((await http(personalUrl + "/api/settings", "PUT", { beta: { profiles: true } })).status, 200);
    await waitForStart(workUrl, 0, "Work didn't start when the beta switch went on");
    const personalProfiles = (await http(personalUrl + "/api/profiles")).body;
    assert.equal(personalProfiles.current, "personal");
    assert.deepEqual(personalProfiles.entries.map((p: { id: string; port?: number; t3Url?: string }) => ({ id: p.id, port: p.port, t3Url: p.t3Url })), [
      { id: "personal", port: personal.port, t3Url: undefined },
      { id: "work", port: work.port, t3Url: `http://127.0.0.1:${t3Work.port}` },
    ]);
    assert.deepEqual((await http(workUrl + "/api/profiles")).body, { current: "work", entries });
    assert.equal((await http(personalUrl + "/api/profiles", "GET", undefined, { "x-forwarded-for": "192.0.2.2" })).body, null);
    assert.equal((await http(`http://127.0.0.1:${work.port}/api/profiles`)).status, 403);
    assert.equal((await http(`http://127.0.0.1:${work.port}/mcp/bot`, "POST", {})).status, 401);
    assert.equal((await http(workUrl + "/api/access/tunnel", "POST", { on: true })).status, 403);
    assert.equal((await http(workUrl + "/api/settings", "PUT", { userName: "Unexpected" }, { origin: personalUrl })).status, 403);
    assert.equal((await http(personalUrl + "/t3/.well-known/t3/environment")).body.environmentId, "test-personal");
    assert.equal((await http(workUrl + "/t3/.well-known/t3/environment")).body.environmentId, "test-work");
    // There is no shared mode: a profile without its own T3 Code environment is refused.
    assert.equal((await http(personalUrl + "/api/profiles", "POST", { name: "Research" }, { origin: personalUrl })).status, 400);
    assert.equal(readProfiles(root, personal.port).length, 1);

    const labSecretsDir = path.join(root, "lab-secrets");
    const labSettings = { name: "Lab", color: "purple", avatar: "code", t3Url: `http://127.0.0.1:${t3Lab.port}`, token: "fixture-only", t3SecretsDir: labSecretsDir };
    assert.equal((await http(personalUrl + "/api/profiles", "POST", labSettings, { origin: workUrl })).status, 403);
    assert.equal((await http(personalUrl + "/api/profiles", "POST", labSettings, { origin: "http://localhost:9999" })).status, 403);
    assert.equal((await http(workUrl + "/api/profiles", "POST", labSettings)).status, 403);
    assert.equal((await http(personalUrl + "/api/profiles", "POST", { ...labSettings, t3SecretsDir: "relative/secrets" })).status, 400);
    assert.equal((await http(personalUrl + "/api/profiles", "POST", { ...labSettings, t3Url: env.T3_URL })).status, 400);
    // Personal's T3 Code leaves secret-card values in ~/.t3/userdata/secrets/files (HOME is root here).
    const personalSecrets = path.join(root, ".t3", "userdata", "secrets", "files");
    // The same folder through a symlink is the same folder.
    await mkdir(personalSecrets, { recursive: true });
    const linkedSecrets = path.join(root, "linked-secrets");
    await symlink(personalSecrets, linkedSecrets, process.platform === "win32" ? "junction" : "dir");
    for (const t3SecretsDir of [personalSecrets, path.join(personalSecrets, "nested"), path.join(root, ".t3"), linkedSecrets, path.join(linkedSecrets, "nested")]) {
      const refused = await http(personalUrl + "/api/profiles", "POST", { ...labSettings, t3SecretsDir }, { origin: personalUrl });
      assert.equal(refused.status, 400);
      assert.match(refused.body.error, /own T3 Code environment/);
    }
    // Pasting Personal's own token is refused before it's sent anywhere.
    const reused = await http(personalUrl + "/api/profiles", "POST", { ...labSettings, token: PERSONAL_TOKEN }, { origin: personalUrl });
    assert.equal(reused.status, 400);
    assert.match(reused.body.error, /own T3 Code environment/);
    const lab = await http(personalUrl + "/api/profiles", "POST", labSettings, { origin: personalUrl });
    assert.equal(lab.status, 201);
    const labEntry = lab.body.entries.find((p: { id: string }) => p.id === lab.body.created);
    assert.equal(labEntry.avatar, "code");
    assert.equal(labEntry.color, "purple");
    assert.equal(readProfiles(root, personal.port).find(p => p.id === "lab")?.t3SecretsDir, labSecretsDir);
    const labPort = Number(new URL(labEntry.url).port);
    assert.ok((labPort > personal.port + 1 && labPort <= personal.port + 205) || (personal.port > 65335 && labPort >= 3781));
    // The picked port stays bound from the moment it's picked until the new gateway listens on it.
    const squatter = createServer();
    const squatted = await new Promise<boolean>((resolve, reject) => {
      squatter.once("error", (error: NodeJS.ErrnoException) => error.code === "EADDRINUSE" ? resolve(false) : reject(error));
      squatter.listen(labPort, "127.0.0.1", () => resolve(true));
    });
    if (squatted) await new Promise(resolve => squatter.close(resolve));
    assert.equal(squatted, false, "another process could take the new profile's port before its gateway listened");
    // Meanwhile, an early request is answered or refused, never left hanging.
    const early = await http(labEntry.url + "/api/health").then(() => "answered", (error: Error) => error.message);
    assert.notEqual(early, "Gateway request timed out");
    await waitForStart(labEntry.url, 0, "New profile did not start");
    assert.equal((await http(labEntry.url + "/t3/.well-known/t3/environment")).body.environmentId, "test-lab");
    assert.equal((await http(labEntry.url + "/api/settings", "PUT", { userName: "Lab owner" })).status, 200);
    const details = await http(personalUrl + "/api/profile-connections");
    assert.equal(details.body.connections.personal.status, "connected");
    assert.equal(details.body.connections.lab.label, "Disposable local fixture (fake T3)");
    assert.equal(details.body.connections.lab.url, labSettings.t3Url);
    assert.equal(details.body.connections.lab.status, "connected");
    assert.equal(details.body.connections.lab.gateway, "available");
    assert.ok(!JSON.stringify(details.body).includes("fixture-only"));
    assert.ok(!JSON.stringify(details.body).includes(PERSONAL_TOKEN));
    assert.deepEqual(Object.keys((await http(labEntry.url + "/api/profile-connections")).body.connections), ["lab"]);
    assert.equal((await http(personalUrl + "/api/profile-connections", "GET", undefined, { "x-forwarded-for": "192.0.2.2" })).status, 403);
    const mismatched = await profileConnections({ home: root, profiles: [{ ...readProfiles(root, personal.port).find(p => p.id === "lab")!, t3Url: labSettings.t3Url, environmentId: "different" }],
      current: "personal", t3Url: env.T3_URL, token: env.T3_TOKEN });
    assert.equal(mismatched.lab?.status, "different-environment");
    const unused = await reservePort();
    await unused.close();
    const missingGateway = await profileConnections({ home: root,
      profiles: [{ ...readProfiles(root, personal.port).find(p => p.id === "lab")!, port: unused.port }],
      current: "personal", t3Url: env.T3_URL, token: env.T3_TOKEN });
    assert.deepEqual([missingGateway.lab?.status, missingGateway.lab?.gateway], ["connected", "unavailable"]);


    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { t3Token: "rejected" })).status, 400);
    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { t3Token: PERSONAL_TOKEN })).status, 400);
    const labTokenPath = path.join(root, "profiles", "lab", "t3-token");
    assert.equal((await readFile(labTokenPath, "utf8")).trim(), "fixture-only");
    assert.equal((await http(labEntry.url + "/api/profiles/lab", "PATCH", { t3Token: "fixture-renewed" })).status, 403);
    const labStarts = starts(labEntry.url);
    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { t3Token: "fixture-renewed" })).status, 200);
    assert.equal((await readFile(labTokenPath, "utf8")).trim(), "fixture-renewed");
    await waitForStart(labEntry.url, labStarts, "Profile did not restart on its renewed token");
    await waitFor(async () => (await http(labEntry.url + "/api/settings")).body.userName === "Lab owner", "Profile did not reconnect with its existing settings");
    assert.equal((await http(workUrl + "/api/health")).status, 200);

    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { name: "Research", color: "green", avatar: "star" })).status, 200);
    assert.equal((await http(labEntry.url + "/api/profiles")).body.entries.find((p: { id: string }) => p.id === "lab").name, "Research");
    const labRenewals = starts(labEntry.url);
    const editWithToken = await http(personalUrl + "/api/profiles/lab", "PATCH", { name: "Research Two", t3Token: "fixture-renewed-2" });
    assert.equal(editWithToken.status, 200);
    assert.equal((await readFile(labTokenPath, "utf8")).trim(), "fixture-renewed-2");
    await waitForStart(labEntry.url, labRenewals, "Lab did not restart after combined name+t3Token edit");
    await waitFor(async () => (await http(labEntry.url + "/api/profiles")).body.entries.find((p: { id: string }) => p.id === "lab").name === "Research Two", "Lab did not reload after combined name+t3Token edit");
    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { archived: true })).status, 200);
    await waitFor(async () => !(await http(labEntry.url + "/api/health").catch(() => null)), "Archived profile stayed open");
    assert.equal((await http(workUrl + "/api/profiles")).body.entries.find((p: { id: string }) => p.id === "lab").archived, true);
    assert.equal((await http(personalUrl + "/api/profile-connections")).body.connections.lab.status, "archived");
    const labRestores = starts(labEntry.url);
    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { archived: false })).status, 200);
    await waitForStart(labEntry.url, labRestores, "Restored profile did not start");
    assert.equal((await http(labEntry.url + "/api/settings")).body.userName, "Lab owner");
    assert.equal((await http(personalUrl + "/api/profiles/personal", "PATCH", { archived: true })).status, 400);
    const renamed = await http(personalUrl + "/api/profiles/personal", "PATCH", { name: "Home", avatar: "person" });
    assert.equal(renamed.body.entries[0].name, "Home");
    assert.equal((await http(workUrl + "/api/profiles")).body.entries[0].avatar, "person");

    const lockPath = path.join(root, "profiles.json.lock");
    await writeFile(lockPath, JSON.stringify({ createdAt: Date.now() - 60_000 }));
    const aged = new Date(Date.now() - 60_000);
    await utimes(lockPath, aged, aged);
    const recovered = await http(personalUrl + "/api/profiles/personal", "PATCH", { name: "Home Recovered" });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.entries[0].name, "Home Recovered");
    assert.equal(existsSync(lockPath), false);
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    const blocked = await http(personalUrl + "/api/profiles/personal", "PATCH", { name: "Blocked" });
    assert.equal(blocked.status, 400);
    assert.match(blocked.body.error, /Another profile change is being saved/);
    await rm(lockPath, { force: true });

    assert.equal((await http(personalUrl + "/api/settings", "PUT", { userName: "Personal owner" })).status, 200);
    assert.equal((await http(workUrl + "/api/settings", "PUT", { userName: "Work owner" })).status, 200);
    assert.equal((await http(personalUrl + "/api/bots", "POST", { name: "Personal Bot" })).status, 200);
    assert.equal((await http(workUrl + "/api/bots", "POST", { name: "Work Bot" })).status, 200);
    assert.deepEqual((await http(personalUrl + "/api/bots")).body.bots.map((b: { name: string }) => b.name), ["Personal Bot"]);
    assert.deepEqual((await http(workUrl + "/api/bots")).body.bots.map((b: { name: string }) => b.name), ["Work Bot"]);

    assert.equal((await http(workUrl + "/api/bots", "POST", { name: "Work Helper" })).status, 200);
    const workBots = (await http(workUrl + "/api/bots")).body.bots;
    const newRoom = await http(workUrl + "/api/rooms", "POST", {
      name: "Work Room", members: workBots.map((b: { slug: string }) => b.slug),
    });
    assert.equal(newRoom.status, 201);
    assert.equal((await http(workUrl + "/api/rooms")).body.rooms[0]?.name, "Work Room");
    assert.deepEqual((await http(personalUrl + "/api/rooms")).body.rooms, []);
    assert.equal((await http(workUrl + "/api/vault", "POST", { type: "contact", title: "Work Contact", name: "Fixture" })).status, 200);
    assert.equal((await http(workUrl + "/api/vault")).body.items[0]?.title, "Work Contact");
    assert.deepEqual((await http(personalUrl + "/api/vault")).body.items, []);

    const password = await http(workUrl + "/api/access/password", "PUT", { password: "fixture-work-password" });
    assert.equal(password.status, 200);
    assert.ok(password.cookie);
    assert.equal((await http(workUrl + "/api/bots")).status, 401);
    assert.equal((await http(workUrl + "/api/bots", "GET", undefined, { cookie: password.cookie })).status, 200);
    assert.equal((await http(personalUrl + "/api/bots")).status, 200);

    // Switching the beta off stops every other profile and keeps their data for later.
    assert.equal((await http(personalUrl + "/api/settings", "PUT", { beta: { profiles: false } })).status, 200);
    await waitFor(async () => !(await http(workUrl + "/api/health").catch(() => null)), "Work kept running with the beta switch off");
    assert.equal((await http(personalUrl + "/api/profiles")).body, null);
    const workReturns = starts(workUrl);
    assert.equal((await http(personalUrl + "/api/settings", "PUT", { beta: { profiles: true } })).status, 200);
    await waitForStart(workUrl, workReturns, "Work didn't come back with the beta switch on");
    // Off and straight back on: the old gateway exits before its replacement takes the port.
    const workStarts = starts(workUrl);
    assert.equal((await http(personalUrl + "/api/settings", "PUT", { beta: { profiles: false } })).status, 200);
    assert.equal((await http(personalUrl + "/api/settings", "PUT", { beta: { profiles: true } })).status, 200);
    await waitForStart(workUrl, workStarts, "Work didn't survive a quick off and on");
    assert.equal((await http(workUrl + "/api/settings", "GET", undefined, { cookie: password.cookie })).body.userName, "Work owner");

    await stop(gateway);
    await waitFor(async () => !(await http(workUrl + "/api/health").catch(() => null)), "Work survived the main gateway shutdown");
    await start();
    assert.equal((await http(personalUrl + "/api/settings")).body.userName, "Personal owner");
    assert.equal((await http(workUrl + "/api/settings", "GET", undefined, { cookie: password.cookie })).body.userName, "Work owner");
    assert.equal((await http(workUrl + "/api/rooms", "GET", undefined, { cookie: password.cookie })).body.rooms[0]?.name, "Work Room");
    assert.equal((await http(workUrl + "/api/vault", "GET", undefined, { cookie: password.cookie })).body.items[0]?.title, "Work Contact");

    // Regression: restart all gateways with the default T3 server down. Work still uses its own T3.
    await stop(gateway);
    await t3Personal.close();
    personalOnline = false;
    await start();
    const availability = (await http(personalUrl + "/api/profile-connections")).body.connections;
    assert.equal(availability.personal.status, "offline");
    assert.deepEqual([availability.work.status, availability.work.gateway], ["connected", "available"]);
    const workHeaders = { cookie: password.cookie };
    assert.equal((await http(workUrl + "/t3/.well-known/t3/environment", "GET", undefined, workHeaders)).body.environmentId, "test-work");

    // Regression: another environment appears at Work's address while its gateway stays running.
    const workPort = t3Work.port;
    await t3Work.close();
    const replacement: { path: string; credentialed: boolean }[] = [];
    t3Work = await startFakeT3(root, workPort, { environmentId: "replacement", observeRequest: request => replacement.push(request) });
    const status = (await http(personalUrl + "/api/profile-connections")).body.connections.work;
    assert.equal(status.status, "different-environment");
    assert.equal(status.gateway, "available");
    assert.equal((await http(workUrl + "/t3/api/auth/session", "GET", undefined, workHeaders)).status, 409);
    assert.equal((await http(workUrl + "/t3/api/auth/websocket-ticket/rpc", "POST", {}, workHeaders)).status, 409);
    assert.equal((await http(workUrl + "/api/adoptable-projects", "GET", undefined, workHeaders)).status, 409);
    const wsStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${work.port}/t3/ws`, { headers: { ...workHeaders, host: new URL(workUrl).host } });
      ws.once("error", reject);
      ws.once("unexpected-response", (_, response) => { response.resume(); resolve(response.statusCode!); });
      ws.once("open", () => { ws.close(); reject(new Error("Replacement environment accepted a WebSocket")); });
    });
    assert.equal(wsStatus, 409);
    assert.ok(replacement.length > 0);
    assert.deepEqual(replacement.filter(entry => entry.credentialed), []);
    assert.deepEqual([...new Set(replacement.map(entry => entry.path))], ["/.well-known/t3/environment"]);

    await t3Work.close();
    t3Work = await startFakeT3(root, workPort, { environmentId: "test-work", observeRequest: watch });
    assert.equal((await http(workUrl + "/t3/api/auth/session", "GET", undefined, workHeaders)).body.authenticated, true);
    assert.ok(seenByOthers.length > 0, "the other environments saw no credentialed requests");
    assert.ok(!seenByOthers.some(value => value.includes(PERSONAL_TOKEN)), "Personal's T3 token reached another profile's T3 Code");

    // Mutual t3SecretsDir overlap guard across additional profiles (cannot overlap Lab's secrets dir).
    const overlapExtra = await http(personalUrl + "/api/profiles", "POST", {
      name: "Overlap",
      t3Url: `http://127.0.0.1:${t3Lab.port}`,
      token: "fixture-only",
      t3SecretsDir: path.join(labSecretsDir, "nested"),
    }, { origin: personalUrl });
    assert.equal(overlapExtra.status, 400);
    assert.match(overlapExtra.body.error, /overlap/i);

    // Edit connection settings (port, t3SecretsDir) + manual restart + permanent DELETE for archived profile.
    const nextLabPortReserve = await reservePort();
    await nextLabPortReserve.close();
    const newLabSecretsDir = path.join(root, "lab-secrets-2");
    const editedLab = await http(personalUrl + "/api/profiles/lab", "PATCH", {
      port: nextLabPortReserve.port,
      t3SecretsDir: newLabSecretsDir,
    }, { origin: personalUrl });
    assert.equal(editedLab.status, 200);
    const updatedLabEntry = editedLab.body.entries.find((p: { id: string }) => p.id === "lab");
    assert.equal(updatedLabEntry.port, nextLabPortReserve.port);
    assert.equal(updatedLabEntry.t3SecretsDir, newLabSecretsDir);
    await waitForStart(updatedLabEntry.url, 0, "Lab did not restart on new port");

    const labRestarts = starts(updatedLabEntry.url);
    const restartedLab = await http(personalUrl + "/api/profiles/lab/restart", "POST", {}, { origin: personalUrl });
    assert.equal(restartedLab.status, 200);
    await waitForStart(updatedLabEntry.url, labRestarts, "Lab did not come back after manual restart");

    // Non-archived profile cannot be deleted.
    assert.equal((await http(personalUrl + "/api/profiles/lab", "DELETE", undefined, { origin: personalUrl })).status, 400);
    // Archive then permanently delete.
    assert.equal((await http(personalUrl + "/api/profiles/lab", "PATCH", { archived: true }, { origin: personalUrl })).status, 200);
    await waitFor(async () => !(await http(updatedLabEntry.url + "/api/health").catch(() => null)), "Archived Lab stayed open");
    const deletedLab = await http(personalUrl + "/api/profiles/lab", "DELETE", undefined, { origin: personalUrl });
    assert.equal(deletedLab.status, 200);
    assert.equal(deletedLab.body.entries.some((p: { id: string }) => p.id === "lab"), false);
    assert.equal(existsSync(path.join(root, "profiles", "lab")), false);

    // CLI subcommands (status, archive, restore, renew-token, remove) with SIGHUP hot reload.
    const cliStatus = await command("profile", "status", "--json");
    assert.equal(cliStatus.code, 0, cliStatus.output);
    const parsedCliStatus = JSON.parse(cliStatus.stdout);
    assert.equal(parsedCliStatus.work?.gateway, "available");

    const cliTokenFile = path.join(root, "cli-renew-token");
    await writeFile(cliTokenFile, "fixture-renewed\n");
    const cliRenew = await command("profile", "renew-token", "work", "--t3-token-file", cliTokenFile);
    assert.equal(cliRenew.code, 0, cliRenew.output);
    assert.equal((await readFile(path.join(root, "profiles", "work", "t3-token"), "utf8")).trim(), "fixture-renewed");
    // The CLI is done with the new token, so from here only Work's gateway sends it: SIGHUP must restart
    // that gateway on the renewed token, not leave it on the old one.
    if (process.platform !== "win32") {
      const sinceRenew = seenByOthers.length;
      await waitFor(async () => {
        await http(workUrl + "/t3/api/auth/session", "GET", undefined, workHeaders).catch(() => null);
        return seenByOthers.slice(sinceRenew).includes("Bearer fixture-renewed");
      }, "Work's gateway kept its old T3 token after CLI renew-token");
    }

    // Windows has no SIGHUP: the CLI says to restart, and here the API's sync stands in for that restart.
    const applyOnWindows = async (archived: boolean) => {
      if (process.platform !== "win32") return;
      assert.equal((await http(personalUrl + "/api/profiles/work", "PATCH", { archived }, { origin: personalUrl })).status, 200);
    };
    const cliArchive = await command("profile", "archive", "work");
    assert.equal(cliArchive.code, 0, cliArchive.output);
    await applyOnWindows(true);
    await waitFor(async () => !(await http(workUrl + "/api/health").catch(() => null)), "CLI archive did not stop Work");
    const workRestores = starts(workUrl);
    const cliRestore = await command("profile", "restore", "work");
    assert.equal(cliRestore.code, 0, cliRestore.output);
    await applyOnWindows(false);
    await waitForStart(workUrl, workRestores, "CLI restore did not restart Work");

    // Archived on disk but the running gateway never heard: its folder is still open, so it stays.
    await editProfile(root, personal.port, "work", { archived: true });
    await assert.rejects(removeProfile(root, personal.port, "work"), /still running/);
    assert.ok(existsSync(path.join(root, "profiles", "work")));

    assert.equal((await command("profile", "archive", "work")).code, 0);
    await applyOnWindows(true);
    await waitFor(async () => !(await http(workUrl + "/api/health").catch(() => null)), "CLI re-archive did not stop Work");
    // Only a running gateway can wait for Work's to stop, so while it runs the CLI defers to the app.
    const cliRemove = await command("profile", "remove", "work");
    assert.equal(cliRemove.code, 1);
    assert.match(cliRemove.output, /Manage profiles/);
    assert.ok(existsSync(path.join(root, "profiles", "work")));
    assert.equal((await http(personalUrl + "/api/profiles/work", "DELETE", undefined, { origin: personalUrl })).status, 200);
    assert.equal(readProfiles(root, personal.port).length, 0);
    assert.equal(existsSync(path.join(root, "profiles", "work")), false);

  } catch (error) {
    await delay(250);
    const diag = await http(personalUrl + "/api/profile-connections").then(r => r.body, (e: unknown) => `err: ${String(e)}`);
    t.diagnostic(`gateway exitCode=${gateway?.exitCode} signal=${gateway?.signalCode} connections=${JSON.stringify(diag)}`);
    t.diagnostic(logs);
    throw error;
  } finally {
    await stop(gateway);
    await Promise.all([personalOnline ? t3Personal.close() : undefined, t3Work.close(), t3Lab.close()]);
  }
});

test("editProfile updates t3Token alongside name, supports t3Url changes, and enforces secrets isolation", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-edit-token-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const t3Primary = await startFakeT3(root, 0, { environmentId: "env-p", tokens: ["tok-p"] });
  const t3Work = await startFakeT3(root, 0, { environmentId: "env-w", tokens: ["tok-old", "tok-new"] });
  const t3Alt = await startFakeT3(root, 0, { environmentId: "env-alt", tokens: ["tok-alt"] });
  t.after(async () => { await Promise.all([t3Primary.close(), t3Work.close(), t3Alt.close()]); });

  // editProfile never binds these; they only need to differ (primary + 1 is the reserved tailnet port).
  const primaryPort = 41_000, workPort = 41_010, otherPort = 41_020;

  const otherSecrets = path.join(root, "other-secrets");
  await addProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Primary.port}`,
    primaryToken: "tok-p",
    id: "other",
    name: "Other",
    port: otherPort,
    t3Url: `http://127.0.0.1:${t3Alt.port}`,
    token: "tok-alt",
    t3SecretsDir: otherSecrets,
  });

  await addProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Primary.port}`,
    primaryToken: "tok-p",
    id: "work",
    name: "Work",
    port: workPort,
    t3Url: `http://127.0.0.1:${t3Work.port}`,
    token: "tok-old",
  });

  const updated = await editProfile(
    root,
    primaryPort,
    "work",
    { name: "Renamed", t3Token: "tok-new" },
    { primaryT3Url: `http://127.0.0.1:${t3Primary.port}`, primaryToken: "tok-p" },
  );
  assert.equal(updated?.name, "Renamed");
  assert.equal(updated?.t3Url, `http://127.0.0.1:${t3Work.port}`);
  assert.equal((await readFile(path.join(root, "profiles", "work", "t3-token"), "utf8")).trim(), "tok-new");

  // A new T3 URL needs that environment's own token: the old one is never sent there.
  const seenByNext: string[] = [];
  const t3Next = await startFakeT3(root, 0, { environmentId: "env-next", tokens: ["tok-next", "tok-next-2"], observeRequest: request => {
    if (request.authorization) seenByNext.push(request.authorization);
  } });
  t.after(() => t3Next.close());
  const nextUrl = `http://127.0.0.1:${t3Next.port}`;
  const edit = { primaryT3Url: `http://127.0.0.1:${t3Primary.port}`, primaryToken: "tok-p" };
  await assert.rejects(editProfile(root, primaryPort, "work", { t3Url: nextUrl }, edit), /access token to change its URL/);
  assert.equal(seenByNext.length, 0);
  // The same address is no connection change and needs no token.
  await editProfile(root, primaryPort, "work", { t3Url: `http://127.0.0.1:${t3Work.port}/` }, edit);
  const moved = await editProfile(root, primaryPort, "work", { t3Url: nextUrl, t3Token: "tok-next" }, edit);
  assert.equal(moved?.t3Url, nextUrl);
  assert.equal(moved?.environmentId, "env-next");
  assert.equal((await readFile(path.join(root, "profiles", "work", "t3-token"), "utf8")).trim(), "tok-next");
  assert.ok(!seenByNext.some(value => value.includes("tok-new")), "the old token reached the new environment");

  // Cannot edit connection settings on personal profile.
  await assert.rejects(
    editProfile(root, primaryPort, "personal", { port: workPort + 1 }),
    /Cannot edit connection settings/,
  );

  // Cannot overlap another profile's t3SecretsDir.
  await assert.rejects(
    editProfile(root, primaryPort, "work", { t3SecretsDir: path.join(otherSecrets, "sub") }),
    /overlap/,
  );
  // Nor sit inside another profile's folder, which goes when that profile is removed.
  await assert.rejects(
    editProfile(root, primaryPort, "work", { t3SecretsDir: path.join(root, "profiles", "other", "secrets") }),
    /overlap/,
  );
  // A rejected edit keeps the token it had: the new one is written only with the rest.
  await assert.rejects(editProfile(root, primaryPort, "work", { name: "", t3Token: "tok-next-2" }, edit), /names must be/);
  assert.equal((await readFile(path.join(root, "profiles", "work", "t3-token"), "utf8")).trim(), "tok-next");
  // Another profile's environment is refused before anything is sent to it.
  const seenByAlt: string[] = [];
  const t3AltWatched = await startFakeT3(root, 0, { environmentId: "env-alt", tokens: ["tok-alt"], observeRequest: request => {
    if (request.authorization) seenByAlt.push(request.authorization);
  } });
  t.after(() => t3AltWatched.close());
  await assert.rejects(editProfile(root, primaryPort, "work", { t3Url: `http://127.0.0.1:${t3AltWatched.port}`, t3Token: "tok-alt" }, edit), /different T3 Code environment/);
  assert.deepEqual(seenByAlt, []);

  // Cannot remove non-archived profile.
  await assert.rejects(removeProfile(root, primaryPort, "work"), /Archive this profile/);
  await editProfile(root, primaryPort, "work", { archived: true });
  await removeProfile(root, primaryPort, "work");
  assert.equal(existsSync(path.join(root, "profiles", "work")), false);
  // Only that profile's own folder goes: the other profile and its custom secrets directory stay.
  await mkdir(otherSecrets, { recursive: true });
  assert.ok(existsSync(path.join(root, "profiles", "other")));
  assert.ok(existsSync(otherSecrets));
  assert.deepEqual((await readdir(path.join(root, "profiles"))).filter(name => name.startsWith(".removed-")), []);
  await assert.rejects(removeProfile(root, primaryPort, "personal"), /default profile cannot be removed/);
  await assert.rejects(removeProfile(root, primaryPort, "../other"), /Profile not found/);
});

test("addLocalProfile with an explicit id runs a managed T3 profile through start/archive/restore/delete", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-managed-profile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const primaryPortRes = await reservePort();
  const primaryPort = primaryPortRes.port;
  await primaryPortRes.close();
  const t3Personal = await startFakeT3(root, 0, { environmentId: "managed-test-personal", tokens: ["fixture-personal"] });
  t.after(() => t3Personal.close());

  // Fake `t3` binary using startFakeT3 so WebSocket auth + environmentId checks succeed.
  const fixtureT3Url = new URL("../scripts/fixture-t3.mts", import.meta.url).href;
  const fakeT3 = path.join(root, "fake-t3.mjs");
  await writeFile(fakeT3, `#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { startFakeT3 } from ${JSON.stringify(fixtureT3Url)};
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (args[0] === "serve") {
  const port = Number(flag("--port") || 4774);
  const baseDir = flag("--base-dir") || process.cwd();
  mkdirSync(baseDir, { recursive: true });
  const srv = await startFakeT3(baseDir, port, { environmentId: "managed-work-env", tokens: ["managed-token"] });
  const shutdown = () => srv.close().finally(() => process.exit(0));
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else if (args[0] === "auth") {
  console.log("managed-token");
} else {
  process.exit(2);
}
`, "utf8");
  await chmod(fakeT3, 0o755);

  // startProfileGateways discovers the binary itself; route it through the env override.
  const previousT3Bin = process.env.THREEBOT_T3_BIN;
  process.env.THREEBOT_T3_BIN = fakeT3;
  const restoreT3Bin = () => {
    if (previousT3Bin === undefined) delete process.env.THREEBOT_T3_BIN;
    else process.env.THREEBOT_T3_BIN = previousT3Bin;
  };
  t.after(restoreT3Bin);

  const profile = await addLocalProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
    primaryToken: "fixture-personal",
    id: "custom-id",
    name: "My Work",
    color: undefined,
    avatar: undefined,
    managedT3: true,
    t3Bin: fakeT3,
  });
  assert.equal(profile.id, "custom-id", "addLocalProfile ignored the requested id");
  assert.equal(profile.name, "My Work");
  assert.equal(profile.environmentId, "managed-work-env");
  assert.equal(profile.managedT3, true);
  assert.ok(profile.managedT3Port, "managed profile has no managedT3Port");
  assert.equal(profile.t3Url, `http://127.0.0.1:${profile.managedT3Port}`);
  assert.deepEqual(readProfiles(root, primaryPort).map(p => p.id), ["custom-id"]);
  assert.equal((await readFile(path.join(root, "profiles", "custom-id", "t3-token"), "utf8")).trim(), "managed-token");

  const url = profileUrl(profile);
  // A crash also closes the port. Verify both child exits, including the
  // restored gateway, without changing the supervisor's public interface.
  const exits: (number | null)[] = [];
  const children = channel("child_process");
  const gatewayPath = fileURLToPath(new URL("./gateway.mjs", import.meta.url));
  const observeChild = (event: unknown) => {
    const child = (event as { process: ChildProcess }).process;
    child.once("exit", code => {
      if (child.spawnargs.includes(gatewayPath)) exits.push(code);
    });
  };
  children.subscribe(observeChild);
  t.after(() => { children.unsubscribe(observeChild); });
  let mgr: ReturnType<typeof startProfileGateways> | undefined;
  try {
    mgr = startProfileGateways({
      home: root,
      profiles: [profile],
      primaryPort,
      primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
      staticDir: root,
    });
    // start: the managed t3 and its gateway both come up under the requested id.
    await waitFor(async () => (await http(url + "/api/health").catch(() => null))?.status === 200, "Managed profile gateway did not start");
    assert.equal(mgr.status()["custom-id"]?.managedT3?.running, true, "managed T3 supervisor is not running");
    const health = await http(url + "/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.body.profile, "custom-id");

    // archive: both the gateway and its managed T3 stop.
    await editProfile(root, primaryPort, "custom-id", { archived: true });
    mgr.sync(readProfiles(root, primaryPort));
    await waitFor(async () => !(await http(url + "/api/health").catch(() => null)), "Archived managed profile stayed open");
    await waitFor(async () => {
      try {
        const res = await fetch(`${profile.t3Url}/.well-known/t3/environment`, { signal: AbortSignal.timeout(500) });
        return !res.ok;
      } catch { return true; }
    }, "Managed T3 kept answering after archive");

    // restore: both come back.
    await editProfile(root, primaryPort, "custom-id", { archived: false });
    mgr.sync(readProfiles(root, primaryPort));
    await waitFor(async () => (await http(url + "/api/health").catch(() => null))?.status === 200, "Restored managed profile did not start");
    assert.equal(mgr.status()["custom-id"]?.managedT3?.running, true, "managed T3 supervisor did not restart on restore");

    // delete: archive again, tear the gateways down, then remove the profile folder.
    await editProfile(root, primaryPort, "custom-id", { archived: true });
    mgr.sync(readProfiles(root, primaryPort));
    await mgr.stopAndWait("custom-id");
    assert.deepEqual(exits, [0, 0], "both profile gateways shut down normally");
    await mgr.stop();
    mgr = undefined;
    await removeProfile(root, primaryPort, "custom-id");
    assert.deepEqual(readProfiles(root, primaryPort), []);
    assert.equal(existsSync(path.join(root, "profiles", "custom-id")), false);
  } finally {
    mgr?.stop();
    await rm(root, { recursive: true, force: true });
    await t3Personal.close();
  }
});

test("startProfileGateways records backoff crash diagnostics, supports restart, and resolves stopAndWait cleanly", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-gw-diag-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const portRes = await reservePort();
  const primaryPort = portRes.port;
  await portRes.close();
  const t3PortRes = await reservePort();
  const t3Port = t3PortRes.port;
  await t3PortRes.close();

  // Primary T3 URL equals profile T3 URL so start() immediately fails with a deterministic error.
  const sameT3Url = `http://127.0.0.1:${t3Port}`;
  const profPortRes = await reservePort();
  const profPort = profPortRes.port;
  await profPortRes.close();

  const mgr = startProfileGateways({
    home: root,
    profiles: [{
      id: "broken",
      name: "Broken",
      port: profPort,
      t3Url: sameT3Url,
      environmentId: "env-broken",
    }],
    primaryPort,
    primaryT3Url: sameT3Url,
    staticDir: root,
  });
  t.after(async () => {
    mgr.stop();
    await mgr.stopAndWait("sync-test");
  });

  await waitFor(async () => Boolean(mgr.status().broken?.gatewayError), "Gateway diagnostic error was not recorded");
  const diag = mgr.status().broken;
  assert.match(diag?.gatewayError ?? "", /same T3 environment/);
  assert.ok(typeof diag?.retryInMs === "number" && diag.retryInMs > 0 && diag.retryInMs <= 5000);

  const conns = await profileConnections({
    home: root,
    profiles: [{
      id: "broken",
      name: "Broken",
      port: profPort,
      t3Url: sameT3Url,
      environmentId: "env-broken",
    }],
    current: "personal",
    t3Url: sameT3Url,
    token: "",
    gatewayStatus: mgr.status(),
  });
  assert.equal(conns.broken?.gateway, "unavailable");
  assert.match(conns.broken?.gatewayError ?? "", /same T3 environment/);
  assert.ok(typeof conns.broken?.retryInMs === "number");

  mgr.restart("broken");
  await waitFor(async () => Boolean(mgr.status().broken?.gatewayError), "Gateway diagnostic did not re-populate after restart");

  await mgr.stopAndWait("broken");
  assert.equal(mgr.status().broken, undefined);
});

test("concurrent managed addLocalProfile calls never delete the winner's directory or token", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-concurrent-managed-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const primaryPortRes = await reservePort();
  const primaryPort = primaryPortRes.port;
  await primaryPortRes.close();
  const t3Personal = await startFakeT3(root, 0, { environmentId: "concurrent-personal", tokens: ["fixture-personal"] });
  t.after(() => t3Personal.close());

  const fixtureT3Url = new URL("../scripts/fixture-t3.mts", import.meta.url).href;
  const fakeT3Unique = path.join(root, "fake-t3-unique.mjs");
  await writeFile(fakeT3Unique, `#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import path from "node:path";
import { startFakeT3 } from ${JSON.stringify(fixtureT3Url)};
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (args[0] === "serve") {
  const port = Number(flag("--port") || 4774);
  const baseDir = flag("--base-dir") || process.cwd();
  const profileId = path.basename(path.dirname(baseDir));
  mkdirSync(baseDir, { recursive: true });
  const srv = await startFakeT3(baseDir, port, { environmentId: "env-" + profileId, tokens: ["tok-" + profileId] });
  const shutdown = () => srv.close().finally(() => process.exit(0));
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else if (args[0] === "auth") {
  const baseDir = flag("--base-dir") || process.cwd();
  const profileId = path.basename(path.dirname(baseDir));
  console.log("tok-" + profileId);
} else {
  process.exit(2);
}
`, "utf8");
  await chmod(fakeT3Unique, 0o755);

  // Case 1: Concurrent adds with the same explicit ID — loser must reject without removing winner's directory/token.
  const explicitResults = await Promise.allSettled([
    addLocalProfile({
      home: root, primaryPort, primaryT3Url: `http://127.0.0.1:${t3Personal.port}`, primaryToken: "fixture-personal",
      id: "work", name: "Work", color: undefined, avatar: undefined, managedT3: true, t3Bin: fakeT3Unique,
    }),
    addLocalProfile({
      home: root, primaryPort, primaryT3Url: `http://127.0.0.1:${t3Personal.port}`, primaryToken: "fixture-personal",
      id: "work", name: "Work", color: undefined, avatar: undefined, managedT3: true, t3Bin: fakeT3Unique,
    }),
  ]);
  const explicitFulfilled = explicitResults.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof addLocalProfile>>> => r.status === "fulfilled");
  const explicitRejected = explicitResults.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.equal(explicitFulfilled.length, 1, "expected exactly one winner for duplicate explicit id");
  assert.equal(explicitRejected.length, 1, "expected exactly one rejection for duplicate explicit id");
  assert.match(String(explicitRejected[0].reason), /already exists/i);
  assert.equal((await readFile(path.join(root, "profiles", "work", "t3-token"), "utf8")).trim(), "tok-work");
  assert.equal(existsSync(path.join(root, "profiles", "work", "t3-data")), true);

  // Case 2: Concurrent adds with the same derived name — atomic reservation allocates distinct slugs & ports.
  const derivedResults = await Promise.all([
    addLocalProfile({
      home: root, primaryPort, primaryT3Url: `http://127.0.0.1:${t3Personal.port}`, primaryToken: "fixture-personal",
      name: "Shared Team", color: undefined, avatar: undefined, managedT3: true, t3Bin: fakeT3Unique,
    }),
    addLocalProfile({
      home: root, primaryPort, primaryT3Url: `http://127.0.0.1:${t3Personal.port}`, primaryToken: "fixture-personal",
      name: "Shared Team", color: undefined, avatar: undefined, managedT3: true, t3Bin: fakeT3Unique,
    }),
  ]);
  const derivedIds = derivedResults.map(p => p.id).sort();
  assert.deepEqual(derivedIds, ["shared-team", "shared-team-2"]);
  assert.notEqual(derivedResults[0].managedT3Port, derivedResults[1].managedT3Port);
  for (const id of derivedIds) {
    assert.equal((await readFile(path.join(root, "profiles", id, "t3-token"), "utf8")).trim(), `tok-${id}`);
    assert.equal(existsSync(path.join(root, "profiles", id, "t3-data")), true);
  }

  // Case 3: Concurrent adds with the same derived name when loser fails in addProfile (duplicate environmentId) —
  // loser rolls back only its own directory and never touches the winner's directory or token.
  const fakeT3SameEnv = path.join(root, "fake-t3-same-env.mjs");
  await writeFile(fakeT3SameEnv, `#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { startFakeT3 } from ${JSON.stringify(fixtureT3Url)};
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (args[0] === "serve") {
  const port = Number(flag("--port") || 4774);
  const baseDir = flag("--base-dir") || process.cwd();
  mkdirSync(baseDir, { recursive: true });
  const srv = await startFakeT3(baseDir, port, { environmentId: "env-duplicate", tokens: ["tok-dup"] });
  const shutdown = () => srv.close().finally(() => process.exit(0));
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else if (args[0] === "auth") {
  console.log("tok-dup");
} else {
  process.exit(2);
}
`, "utf8");
  await chmod(fakeT3SameEnv, 0o755);

  const dupResults = await Promise.allSettled([
    addLocalProfile({
      home: root, primaryPort, primaryT3Url: `http://127.0.0.1:${t3Personal.port}`, primaryToken: "fixture-personal",
      name: "Dup Env", color: undefined, avatar: undefined, managedT3: true, t3Bin: fakeT3SameEnv,
    }),
    addLocalProfile({
      home: root, primaryPort, primaryT3Url: `http://127.0.0.1:${t3Personal.port}`, primaryToken: "fixture-personal",
      name: "Dup Env", color: undefined, avatar: undefined, managedT3: true, t3Bin: fakeT3SameEnv,
    }),
  ]);
  const dupWinner = dupResults.find((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof addLocalProfile>>> => r.status === "fulfilled");
  const dupLoser = dupResults.find((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.ok(dupWinner, "expected one winner");
  assert.ok(dupLoser, "expected one loser");
  const winnerId = dupWinner.value.id;
  const loserId = winnerId === "dup-env" ? "dup-env-2" : "dup-env";
  assert.equal((await readFile(path.join(root, "profiles", winnerId, "t3-token"), "utf8")).trim(), "tok-dup");
  assert.equal(existsSync(path.join(root, "profiles", winnerId, "t3-data")), true);
  assert.equal(existsSync(path.join(root, "profiles", loserId)), false, "loser directory should be rolled back");
});

test("startProfileGateways awaits prior managed T3 teardown in sync() and stops in-flight provisioning on stop()", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-sync-teardown-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const primaryPortRes = await reservePort();
  const primaryPort = primaryPortRes.port;
  await primaryPortRes.close();
  const t3Personal = await startFakeT3(root, 0, { environmentId: "teardown-personal", tokens: ["fixture-personal"] });
  t.after(() => t3Personal.close());

  // Fake `t3` that delays shutdown slightly on SIGTERM so an uncoordinated replacement would hit EADDRINUSE.
  const fixtureT3Url = new URL("../scripts/fixture-t3.mts", import.meta.url).href;
  const fakeT3SlowStop = path.join(root, "fake-t3-slow-stop.mjs");
  await writeFile(fakeT3SlowStop, `#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { startFakeT3 } from ${JSON.stringify(fixtureT3Url)};
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (args[0] === "serve") {
  const port = Number(flag("--port") || 4774);
  const baseDir = flag("--base-dir") || process.cwd();
  mkdirSync(baseDir, { recursive: true });
  const srv = await startFakeT3(baseDir, port, { environmentId: "env-slow-stop", tokens: ["tok-slow-stop"] });
  appendFileSync(path.join(baseDir, "events.log"), "start:" + process.pid + "\\n");
  writeFileSync(path.join(baseDir, "started"), String(process.pid));
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    setTimeout(() => {
      srv.close().finally(() => {
        appendFileSync(path.join(baseDir, "events.log"), "stop:" + process.pid + "\\n");
        process.exit(0);
      });
    }, 250);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else if (args[0] === "auth") {
  console.log("tok-slow-stop");
} else {
  process.exit(2);
}
`, "utf8");
  await chmod(fakeT3SlowStop, 0o755);

  const prevT3Bin = process.env.THREEBOT_T3_BIN;
  process.env.THREEBOT_T3_BIN = fakeT3SlowStop;
  t.after(() => {
    if (prevT3Bin === undefined) delete process.env.THREEBOT_T3_BIN;
    else process.env.THREEBOT_T3_BIN = prevT3Bin;
  });

  const profile = await addLocalProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
    primaryToken: "fixture-personal",
    id: "sync-test",
    name: "Sync Test",
    color: undefined,
    avatar: undefined,
    managedT3: true,
    t3Bin: fakeT3SlowStop,
  });

  const mgr = startProfileGateways({
    home: root,
    profiles: [profile],
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
    staticDir: root,
  });
  t.after(async () => {
    mgr.stop();
    await mgr.stopAndWait("sync-test");
  });

  await waitFor(async () => mgr.status()["sync-test"]?.managedT3?.running === true, "Initial managed T3 did not start");
  await waitFor(async () => (await http(profileUrl(profile) + "/api/health").catch(() => null))?.status === 200, "Initial managed gateway did not start");

  // Trigger a config change (new gateway port, SAME managedT3Port & t3-data): sync() stops the old
  // entry and immediately creates a replacement supervisor that must await prior teardown.
  const usedPorts = new Set([primaryPort, primaryPort + 1, profile.port, profile.managedT3Port]);
  let nextGatewayPort = 0;
  for (let i = 0; i < 10; i++) {
    const res = await reservePort();
    await res.close();
    if (!usedPorts.has(res.port)) { nextGatewayPort = res.port; break; }
  }
  assert.ok(nextGatewayPort > 0, "Could not allocate a distinct replacement gateway port");
  const updated = await editProfile(root, primaryPort, "sync-test", { port: nextGatewayPort });
  assert.ok(updated);
  mgr.sync(readProfiles(root, primaryPort));

  await waitFor(async () => (await http(profileUrl(updated) + "/api/health").catch(() => null))?.status === 200, "Replacement managed gateway did not start");
  await waitFor(async () => mgr.status()["sync-test"]?.managedT3?.running === true, "Replacement managed T3 did not start");
  assert.equal(mgr.status()["sync-test"]?.managedT3?.lastError, null, "Replacement managed T3 should not hit EADDRINUSE");

  // Verify the prior supervised T3 fully stopped before the replacement started.
  const events = (await readFile(path.join(root, "profiles", "sync-test", "t3-data", "events.log"), "utf8"))
    .trim().split("\n").filter(Boolean);
  if (process.platform === "win32") {
    // On Windows, terminateProcessTree() uses `taskkill /T /F`, so fake-t3's SIGTERM handler
    // does not write `stop:<pid>`. Verify three distinct start PIDs (provision, sup1, sup2)
    // and that sup1 exited cleanly while sup2 bound the same managedT3Port with lastError === null.
    const startPids = events.filter(e => e.startsWith("start:")).map(e => e.split(":")[1]);
    assert.ok(startPids.length >= 3 && new Set(startPids).size >= 3, `expected >= 3 distinct start PIDs (provision, sup1, sup2), got: ${events.join(", ")}`);
    const sup1Pid = Number(startPids[1]);
    await waitFor(async () => {
      try { process.kill(sup1Pid, 0); return false; }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    }, `Prior supervised T3 (${sup1Pid}) remained alive after sync()`);
  } else {
    // Events: [provision start, provision stop, sup1 start, sup1 stop, sup2 start]
    const sup1StartIdx = events.findIndex((e, i) => i >= 2 && e.startsWith("start:"));
    const sup1Pid = events[sup1StartIdx]?.split(":")[1];
    const sup1StopIdx = events.indexOf(`stop:${sup1Pid}`);
    const sup2StartIdx = events.findIndex((e, i) => i > sup1StartIdx && e.startsWith("start:"));
    assert.ok(sup1StopIdx > sup1StartIdx && sup2StartIdx > sup1StopIdx, `expected prior managed T3 to stop before replacement started, got: ${events.join(", ")}`);
  }

  // Also verify mgr.stop() stops an in-flight provisioning child.
  const fakeT3NeverReady = path.join(root, "fake-t3-never-ready.mjs");
  await writeFile(fakeT3NeverReady, `#!/usr/bin/env node
import http from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (args[0] === "serve") {
  const port = Number(flag("--port") || 4774);
  const baseDir = flag("--base-dir") || process.cwd();
  mkdirSync(baseDir, { recursive: true });
  // Self-expire well past the test window so cleanup never signals a possibly reused PID.
  setTimeout(() => process.exit(0), 60_000).unref();
  const srv = http.createServer((_req, res) => { res.writeHead(503); res.end(); });
  srv.listen(port, "127.0.0.1", () => writeFileSync(path.join(baseDir, "started"), String(process.pid)));
  const shutdown = () => { srv.close(() => process.exit(0)); srv.closeAllConnections?.(); };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
`, "utf8");
  await chmod(fakeT3NeverReady, 0o755);

  const inflightDir = path.join(root, "profiles", "inflight-stop");
  const inflightPromise = provisionManagedT3({ t3Bin: fakeT3NeverReady, profileDir: inflightDir, readyTimeoutMs: 15_000 });
  const startedPath = path.join(inflightDir, "t3-data", "started");
  await waitFor(async () => (await readFile(startedPath, "utf8").catch(() => "")).trim() !== "", "In-flight provisioning child did not start");
  const inflightPid = Number((await readFile(startedPath, "utf8")).trim());

  mgr.stop();

  await assert.rejects(inflightPromise, /exited before becoming ready/i);
  await mgr.stopAndWait("sync-test");
  await waitFor(async () => {
    try { process.kill(inflightPid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  }, "In-flight provisioning child survived mgr.stop()");
});

test("profileConnections reports enabled providers that are not ready, and fails open", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-provider-diag-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const t3 = await startFakeT3(root, 0, { environmentId: "env-diag", tokens: ["tok-diag"], providers: [
    { instanceId: "codex", displayName: "Codex", enabled: true, status: "ready" },
    { instanceId: "antigravity", displayName: "Antigravity", enabled: true, status: "needs-sign-in", message: "Sign in with Google to use Antigravity" },
    { instanceId: "claude", displayName: "Claude", enabled: false, status: "disabled" },
  ] });
  t.after(() => t3.close());

  const connections = await profileConnections({ home: root, profiles: [], current: "personal", t3Url: `http://127.0.0.1:${t3.port}`, token: "tok-diag" });
  assert.equal(connections.personal?.status, "connected");
  assert.deepEqual(connections.personal?.unreadyProviders, [
    { id: "antigravity", name: "Antigravity", status: "needs-sign-in", message: "Sign in with Google to use Antigravity" },
  ]);

  // A T3 nothing answers on reads as offline, with no provider diagnostics at all.
  const dead = await reservePort();
  await dead.close();
  const offline = await profileConnections({ home: root, profiles: [], current: "personal", t3Url: `http://127.0.0.1:${dead.port}`, token: "tok-diag" });
  assert.equal(offline.personal?.status, "offline");
  assert.equal(offline.personal?.unreadyProviders, undefined);
});

test("addProfile rejects existing/in-flight profile dirs and managed rollback preserves committed winners", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-cli-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reserved = await Promise.all([reservePort(), reservePort(), reservePort(), reservePort()]);
  await Promise.all(reserved.map(r => r.close()));
  const [primaryPort, , cliPort, winnerPort] = reserved.map(r => r.port).sort((a, b) => a - b);

  const t3Personal = await startFakeT3(root, 0, { environmentId: "race-personal", tokens: ["tok-personal"] });
  const t3Cli = await startFakeT3(root, 0, { environmentId: "race-cli-env", tokens: ["tok-cli"] });
  t.after(async () => { await Promise.all([t3Personal.close(), t3Cli.close()]); });

  const fakeT3NeverReady = path.join(root, "fake-t3-never-ready.mjs");
  await writeFile(fakeT3NeverReady, `#!/usr/bin/env node
import http from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (args[0] === "serve") {
  const port = Number(flag("--port") || 4774);
  const baseDir = flag("--base-dir") || process.cwd();
  mkdirSync(baseDir, { recursive: true });
  const srv = http.createServer((_req, res) => { res.writeHead(503); res.end(); });
  srv.listen(port, "127.0.0.1", () => writeFileSync(path.join(baseDir, "started"), String(process.pid)));
  const shutdown = () => { srv.close(() => process.exit(0)); srv.closeAllConnections?.(); };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
`, "utf8");
  await chmod(fakeT3NeverReady, 0o755);

  // Layer 1a: Concurrent addProfile() against an in-flight managed add must reject cleanly without touching the dir.
  const inflightManaged = addLocalProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
    primaryToken: "tok-personal",
    id: "work",
    name: "Work",
    color: undefined,
    avatar: undefined,
    managedT3: true,
    t3Bin: fakeT3NeverReady,
    readyTimeoutMs: 1_200,
  });
  const startedPath = path.join(root, "profiles", "work", "t3-data", "started");
  await waitFor(async () => (await readFile(startedPath, "utf8").catch(() => "")).trim() !== "", "Managed provisioning child did not start");

  await assert.rejects(
    addProfile({
      home: root,
      primaryPort,
      primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
      primaryToken: "tok-personal",
      id: "work",
      name: "Work CLI",
      port: cliPort,
      t3Url: `http://127.0.0.1:${t3Cli.port}`,
      token: "tok-cli",
    }),
    /already exists/i,
  );
  // Managed provisioning eventually times out and rolls back its own uncommitted directory.
  await assert.rejects(inflightManaged, /did not become ready/i);
  assert.equal(existsSync(path.join(root, "profiles", "work")), false);

  // Layer 1b: addProfile() on a pre-existing directory (e.g. another process's dir) rejects on EEXIST without deleting it.
  const preexistingDir = path.join(root, "profiles", "preexisting");
  await mkdir(preexistingDir, { recursive: true });
  await writeFile(path.join(preexistingDir, "keep.txt"), "keep", "utf8");
  await assert.rejects(
    addProfile({
      home: root,
      primaryPort,
      primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
      primaryToken: "tok-personal",
      id: "preexisting",
      name: "Preexisting",
      port: cliPort,
      t3Url: `http://127.0.0.1:${t3Cli.port}`,
      token: "tok-cli",
    }),
    /already exists/i,
  );
  assert.equal(await readFile(path.join(preexistingDir, "keep.txt"), "utf8"), "keep");

  // Layer 2: Even if another writer commits the profile into profiles.json before a failing managed add rolls back,
  // rollback checks profiles.json under the store lock and preserves the committed winner's directory and token.
  const committedManaged = addLocalProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
    primaryToken: "tok-personal",
    id: "winner",
    name: "Winner",
    color: undefined,
    avatar: undefined,
    managedT3: true,
    t3Bin: fakeT3NeverReady,
    readyTimeoutMs: 1_200,
  });
  const winnerStarted = path.join(root, "profiles", "winner", "t3-data", "started");
  await waitFor(async () => (await readFile(winnerStarted, "utf8").catch(() => "")).trim() !== "", "Winner provisioning child did not start");

  await writeFile(path.join(root, "profiles", "winner", "t3-token"), "cli-winner-token\n", { mode: 0o600 });
  await writeFile(path.join(root, "profiles.json"), JSON.stringify([{
    id: "winner",
    name: "Winner CLI",
    color: "slate",
    avatar: "initials",
    port: winnerPort,
    t3Url: `http://127.0.0.1:${t3Cli.port}`,
    environmentId: "race-cli-env",
  }], null, 2) + "\n", { mode: 0o600 });

  await assert.rejects(committedManaged, /did not become ready/i);
  assert.equal(existsSync(path.join(root, "profiles", "winner")), true, "managed rollback deleted a committed profile directory");
  assert.equal((await readFile(path.join(root, "profiles", "winner", "t3-token"), "utf8")).trim(), "cli-winner-token");
});
