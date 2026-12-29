import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createManagedT3Supervisor,
  findT3Binary,
  pickManagedT3Port,
  profileChildEnv,
  provisionManagedT3,
  spawnCommand,
  terminateProcessTree,
  terminateProvisioningChildren,
} from "./profile-t3-manager.mts";

// This file's own range of managed T3 ports: other files and checkouts run at the same time and scan too.
process.env.THREEBOT_MANAGED_T3_FIRST_PORT ??= String(10_000 + (process.pid % 2_000) * 10);

async function writeFakeT3Script(dir: string, {
  environmentId = "managed-test-env",
  token = "managed-token-123",
  failAuth = false,
  neverReady = false,
  readyDelayMs = 0,
  exitWithStdout,
  recordEnv = false,
  ignoreSigterm = false,
  maxLifetimeMs = 0,
}: {
  environmentId?: string;
  token?: string;
  failAuth?: boolean;
  neverReady?: boolean;
  readyDelayMs?: number;
  exitWithStdout?: string;
  recordEnv?: boolean;
  ignoreSigterm?: boolean;
  /** Self-expiry for orphan-prone fakes, so cleanup never needs to signal a possibly reused PID. */
  maxLifetimeMs?: number;
} = {}) {
  const scriptPath = path.join(dir, "fake-t3.mjs");
  const source = `#!/usr/bin/env node
import http from "node:http";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
function flag(name) {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}
if (args.includes("--data-dir") || args.includes("--url")) {
  console.error("unexpected legacy flag:", args.join(" "));
  process.exit(2);
}

if (args[0] === "serve") {
  const port = Number(flag("--port") || 4774);
  const host = flag("--host") || "127.0.0.1";
  const baseDir = flag("--base-dir");
  if (!baseDir || !args.includes("--no-browser")) {
    console.error("serve requires --base-dir and --no-browser:", args.join(" "));
    process.exit(2);
  }
  if (${JSON.stringify(exitWithStdout ?? null)}) {
    process.stdout.write(${JSON.stringify(exitWithStdout ?? "")} + "\\n");
    process.exit(1);
  }
  mkdirSync(baseDir, { recursive: true });
  if (${JSON.stringify(maxLifetimeMs)} > 0) setTimeout(() => process.exit(0), ${JSON.stringify(maxLifetimeMs)}).unref();
  if (${JSON.stringify(recordEnv)}) {
    writeFileSync(path.join(baseDir, "env-serve.json"), JSON.stringify({
      T3_TOKEN: process.env.T3_TOKEN ?? null,
      EXECUTOR_TOKEN: process.env.EXECUTOR_TOKEN ?? null,
      BOT_PASSWORD: process.env.BOT_PASSWORD ?? null,
      PATH: Boolean(process.env.PATH),
    }));
  }

  const server = http.createServer((req, res) => {
    if (${JSON.stringify(neverReady)} && req.url === "/.well-known/t3/environment") {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not ready" }));
      return;
    }
    // Let a test restart land inside waitForT3Environment: answer ready only after a delay.
    if (${JSON.stringify(readyDelayMs)} > 0 && req.url === "/.well-known/t3/environment") {
      setTimeout(() => {
        if (server.listening) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ environmentId: ${JSON.stringify(environmentId)}, label: "Fake Managed T3", serverVersion: "1.0.0-test" }));
        }
      }, ${JSON.stringify(readyDelayMs)});
      return;
    }
    if (req.url === "/.well-known/t3/environment") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ environmentId: ${JSON.stringify(environmentId)}, label: "Fake Managed T3", serverVersion: "1.0.0-test" }));
      return;
    }
    if (req.url === "/api/auth/session") {
      const auth = req.headers.authorization;
      const ok = auth === "Bearer " + ${JSON.stringify(token)};
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify({ authenticated: ok }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(port, host, () => {
    appendFileSync(path.join(baseDir, "starts.log"), String(process.pid) + "\\n");
    writeFileSync(path.join(baseDir, "started"), String(process.pid));
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    server.closeAllConnections?.();
  };
  if (${JSON.stringify(ignoreSigterm)}) {
    process.on("SIGTERM", () => {});
  } else {
    process.on("SIGTERM", shutdown);
  }
  process.on("SIGINT", shutdown);
} else if (args[0] === "auth" && args[1] === "session" && args[2] === "issue") {
  if (${JSON.stringify(failAuth)}) {
    console.error("auth session issue failed (simulated)");
    process.exit(1);
  }
  const baseDir = flag("--base-dir");
  const ttl = flag("--ttl");
  if (!baseDir || !existsSync(baseDir) || !ttl || !args.includes("--token-only")) {
    console.error("auth session issue requires --base-dir, --ttl, and --token-only:", args.join(" "));
    process.exit(1);
  }
  if (${JSON.stringify(recordEnv)}) {
    writeFileSync(path.join(baseDir, "env-issue.json"), JSON.stringify({
      T3_TOKEN: process.env.T3_TOKEN ?? null,
      EXECUTOR_TOKEN: process.env.EXECUTOR_TOKEN ?? null,
      BOT_PASSWORD: process.env.BOT_PASSWORD ?? null,
      PATH: Boolean(process.env.PATH),
    }));
  }
  console.log(${JSON.stringify(token)});
} else {
  console.error("unknown command:", args.join(" "));
  process.exit(2);
}
`;
  await writeFile(scriptPath, source, "utf8");
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

async function waitFor(check: () => Promise<boolean> | boolean, message: string, intervalMs = 100) {
  const attempts = Math.max(60, Math.ceil(6_000 / intervalMs));
  for (let i = 0; i < attempts; i++) {
    if (await Promise.resolve(check()).catch(() => false)) return;
    await delay(intervalMs);
  }
  throw new Error(message);
}

test("findT3Binary honors THREEBOT_T3_BIN and PATH", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-find-t3-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fakeBin = path.join(root, "t3");
  await writeFile(fakeBin, "#!/bin/sh\n", "utf8");

  assert.equal(findT3Binary({ THREEBOT_T3_BIN: fakeBin, PATH: "" }), fakeBin);
  assert.equal(findT3Binary({ THREEBOT_T3_BIN: path.join(root, "missing"), PATH: root }), null);
  assert.equal(findT3Binary({ PATH: root }), fakeBin);
  assert.equal(findT3Binary({ PATH: "", HOME: root }), null);
});

test("provisionManagedT3 creates directories, starts t3 serve, and issues a working token", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-provision-t3-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const scriptPath = await writeFakeT3Script(root, { environmentId: "env-managed-1", token: "tok-managed-1" });
  const profileDir = path.join(root, "profiles", "work");
  const provisioned = await provisionManagedT3({ t3Bin: scriptPath, profileDir });

  try {
    assert.equal(provisioned.environmentId, "env-managed-1");
    assert.equal(provisioned.token, "tok-managed-1");
    assert.equal(provisioned.dataDir, path.join(profileDir, "t3-data"));
    assert.equal(provisioned.secretsDir, path.join(profileDir, "t3-data", "userdata", "secrets", "files"));
    assert.equal(provisioned.t3Url, `http://127.0.0.1:${provisioned.port}`);

    const sessionRes = await fetch(`${provisioned.t3Url}/api/auth/session`, {
      headers: { authorization: `Bearer ${provisioned.token}` },
    });
    assert.equal(sessionRes.status, 200);
    assert.deepEqual(await sessionRes.json(), { authenticated: true });
  } finally {
    await provisioned.stop();
  }

  // Port should be released after stop().
  await assert.rejects(fetch(`${provisioned.t3Url}/.well-known/t3/environment`));
});

test("createManagedT3Supervisor starts, restarts, and stops managed t3 serve", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-supervisor-t3-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const scriptPath = await writeFakeT3Script(root, { environmentId: "env-sup-1", token: "tok-sup-1" });
  const profileDir = path.join(root, "profiles", "sup");
  const port = await pickManagedT3Port();

  let readyCount = 0;
  const supervisor = createManagedT3Supervisor({
    t3Bin: scriptPath,
    profileId: "sup",
    profileDir,
    port,
    onReady: () => { readyCount += 1; },
  });

  t.after(() => supervisor.stop());

  supervisor.start();
  await waitFor(() => supervisor.status().running, "Managed T3 supervisor did not become running");
  assert.equal(supervisor.status().lastError, null);
  assert.equal(readyCount, 1);

  const pid1 = await readFile(path.join(profileDir, "t3-data", "started"), "utf8");
  supervisor.restart();
  await waitFor(async () => {
    const pid2 = await readFile(path.join(profileDir, "t3-data", "started"), "utf8").catch(() => "");
    return pid2 !== "" && pid2 !== pid1 && supervisor.status().running;
  }, "Managed T3 supervisor did not restart with a new PID");
  assert.equal(readyCount, 2);

  await supervisor.stop();
  assert.equal(supervisor.status().running, false);
});

test("pickManagedT3Port skips reserved and occupied ports", async (t) => {
  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
  const occupied = (blocker.address() as { port: number }).port;

  // Start the scan on the occupied port, with the two after it reserved.
  const firstPort = process.env.THREEBOT_MANAGED_T3_FIRST_PORT;
  t.after(() => { process.env.THREEBOT_MANAGED_T3_FIRST_PORT = firstPort; });
  process.env.THREEBOT_MANAGED_T3_FIRST_PORT = String(occupied);
  const picked = await pickManagedT3Port(new Set([occupied + 1, occupied + 2]));
  assert.ok(![occupied, occupied + 1, occupied + 2].includes(picked), `expected a free port outside the reserved set, got ${picked}`);
});

test("provisionManagedT3 rolls back t3-data when token issuance fails", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-provision-fail-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Ready to serve, but `auth session issue` exits non-zero.
  const scriptPath = await writeFakeT3Script(root, { environmentId: "env-fail", token: "tok-fail", failAuth: true });
  const profileDir = path.join(root, "profiles", "broken");
  await assert.rejects(provisionManagedT3({ t3Bin: scriptPath, profileDir }), /auth.*session|failed/i);
  assert.equal(existsSync(path.join(profileDir, "t3-data")), false, "partially initialized t3-data was left behind");
});

test("provisionManagedT3 rolls back t3-data when the child never becomes ready", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-provision-timeout-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const scriptPath = await writeFakeT3Script(root, { environmentId: "env-slow", token: "tok-slow", neverReady: true });
  const profileDir = path.join(root, "profiles", "slow");
  await assert.rejects(
    provisionManagedT3({ t3Bin: scriptPath, profileDir, readyTimeoutMs: 1_500 }),
    /did not become ready/,
  );
  assert.equal(existsSync(path.join(profileDir, "t3-data")), false, "partially initialized t3-data was left behind");
});

test("createManagedT3Supervisor terminate() stops the child synchronously", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-supervisor-terminate-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const scriptPath = await writeFakeT3Script(root, { environmentId: "env-term", token: "tok-term" });
  const profileDir = path.join(root, "profiles", "term");
  const port = await pickManagedT3Port();
  const supervisor = createManagedT3Supervisor({
    t3Bin: scriptPath,
    profileId: "term",
    profileDir,
    port,
  });
  t.after(() => supervisor.stop());

  supervisor.start();
  await waitFor(() => supervisor.status().running, "Managed T3 supervisor did not become running");
  supervisor.terminate();
  assert.equal(supervisor.status().running, false);
  await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`, { signal: AbortSignal.timeout(500) });
      return !res.ok;
    } catch {
      return true;
    }
  }, "Managed T3 child survived terminate()");
});

test("createManagedT3Supervisor restart() during startup leaves exactly one ready child", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-supervisor-restart-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Ready answers are delayed so the restart deterministically lands inside waitForT3Environment.
  const scriptPath = await writeFakeT3Script(root, { environmentId: "env-race", token: "tok-race", readyDelayMs: 600 });
  const profileDir = path.join(root, "profiles", "race");
  const port = await pickManagedT3Port();

  let readyCount = 0;
  const supervisor = createManagedT3Supervisor({
    t3Bin: scriptPath,
    profileId: "race",
    profileDir,
    port,
    onReady: () => { readyCount += 1; },
  });
  t.after(() => supervisor.stop());

  const startedPath = path.join(profileDir, "t3-data", "started");
  supervisor.start();
  // Synchronize deterministically on child #1 starting before issuing restarts during startup.
  await waitFor(
    async () => (await readFile(startedPath, "utf8").catch(() => "")).trim() !== "",
    "Initial managed T3 child did not start",
    25,
  );
  assert.equal(supervisor.status().running, false, "Initial child became ready before restart()");
  // Both restarts run while `starting` is true and must coalesce into a single replacement child.
  supervisor.restart();
  supervisor.restart();

  await waitFor(() => supervisor.status().running, "Supervisor did not become running after restart during startup");
  // Give any stray second child (or stale retry) time to appear.
  await delay(300);

  const starts = (await readFile(path.join(profileDir, "t3-data", "starts.log"), "utf8").catch(() => ""))
    .trim().split("\n").filter(Boolean);
  assert.equal(supervisor.status().running, true);
  assert.equal(supervisor.status().lastError, null);
  assert.equal(readyCount, 1, `expected one ready signal, got ${readyCount}`);
  // The initial child plus exactly one replacement: a second concurrent `t3 serve`
  // on the same port (or a stray kill of the newer child) would add more starts
  // or leave a dead final child.
  assert.equal(starts.length, 2, `expected exactly 2 child starts (initial + one restart), got ${starts.length}: ${starts.join(",")}`);
  const survivorPid = starts[starts.length - 1];
  assert.ok(survivorPid);
  // Only one child remains, and it answers on the managed port.
  const res = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`, { signal: AbortSignal.timeout(2000) });
  assert.equal(res.status, 200);
  assert.equal((await res.json() as { environmentId?: string }).environmentId, "env-race");
  await supervisor.stop();
});

test("spawnCommand wraps Windows .cmd/.bat shims via cmd.exe with quoted arguments", () => {
  const cmd = spawnCommand("C:\\Users\\Test User\\bin\\t3.cmd", ["serve", "--base-dir", "C:\\My Data\\t3-data"], "win32");
  assert.match(cmd.command, /cmd\.exe$/i);
  assert.equal(cmd.windowsVerbatimArguments, true);
  assert.deepEqual(cmd.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(cmd.args[3], '""C:\\Users\\Test User\\bin\\t3.cmd" "serve" "--base-dir" "C:\\My Data\\t3-data""');
});

test("profileChildEnv and managed T3 spawns strip T3_TOKEN and EXECUTOR_TOKEN", async (t) => {
  const filtered = profileChildEnv({
    PATH: "/usr/bin",
    HOME: "/tmp/home",
    THREEBOT_T3_BIN: "/usr/local/bin/t3",
    T3_TOKEN: "primary-t3-secret",
    T3_TOKEN_FILE: "/tmp/t3-token",
    EXECUTOR_TOKEN: "primary-executor-secret",
    EXECUTOR_TOKEN_FILE: "/tmp/exec-token",
    BOT_PASSWORD: "primary-password",
    BOT_MCP_TOKEN: "primary-mcp-token",
  });
  assert.equal(filtered.PATH, "/usr/bin");
  assert.equal(filtered.HOME, "/tmp/home");
  assert.equal(filtered.THREEBOT_T3_BIN, "/usr/local/bin/t3");
  assert.equal(filtered.T3_TOKEN, undefined);
  assert.equal(filtered.T3_TOKEN_FILE, undefined);
  assert.equal(filtered.EXECUTOR_TOKEN, undefined);
  assert.equal(filtered.EXECUTOR_TOKEN_FILE, undefined);
  assert.equal(filtered.BOT_PASSWORD, undefined);
  assert.equal(filtered.BOT_MCP_TOKEN, undefined);

  const root = await mkdtemp(path.join(tmpdir(), "threebot-env-strip-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const prevT3 = process.env.T3_TOKEN;
  const prevExec = process.env.EXECUTOR_TOKEN;
  const prevPass = process.env.BOT_PASSWORD;
  process.env.T3_TOKEN = "leaked-primary-t3-token";
  process.env.EXECUTOR_TOKEN = "leaked-primary-executor-token";
  process.env.BOT_PASSWORD = "leaked-primary-password";
  t.after(() => {
    if (prevT3 === undefined) delete process.env.T3_TOKEN; else process.env.T3_TOKEN = prevT3;
    if (prevExec === undefined) delete process.env.EXECUTOR_TOKEN; else process.env.EXECUTOR_TOKEN = prevExec;
    if (prevPass === undefined) delete process.env.BOT_PASSWORD; else process.env.BOT_PASSWORD = prevPass;
  });

  const scriptPath = await writeFakeT3Script(root, { environmentId: "env-clean", token: "tok-clean", recordEnv: true });
  const profileDir = path.join(root, "profiles", "clean");
  const provisioned = await provisionManagedT3({ t3Bin: scriptPath, profileDir });
  try {
    const serveEnv = JSON.parse(await readFile(path.join(provisioned.dataDir, "env-serve.json"), "utf8"));
    const issueEnv = JSON.parse(await readFile(path.join(provisioned.dataDir, "env-issue.json"), "utf8"));
    assert.deepEqual(serveEnv, { T3_TOKEN: null, EXECUTOR_TOKEN: null, BOT_PASSWORD: null, PATH: true });
    assert.deepEqual(issueEnv, { T3_TOKEN: null, EXECUTOR_TOKEN: null, BOT_PASSWORD: null, PATH: true });
  } finally {
    await provisioned.stop();
  }

  const supDir = path.join(root, "profiles", "clean-sup");
  const port = await pickManagedT3Port();
  const supervisor = createManagedT3Supervisor({
    t3Bin: scriptPath,
    profileId: "clean-sup",
    profileDir: supDir,
    port,
  });
  t.after(() => supervisor.stop());
  supervisor.start();
  await waitFor(() => supervisor.status().running, "Supervised T3 did not start");
  const supEnv = JSON.parse(await readFile(path.join(supDir, "t3-data", "env-serve.json"), "utf8"));
  assert.deepEqual(supEnv, { T3_TOKEN: null, EXECUTOR_TOKEN: null, BOT_PASSWORD: null, PATH: true });
  await supervisor.stop();
});

test("provisionManagedT3 handles spawn ENOENT/EACCES errors cleanly without crashing", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-spawn-err-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const missingDir = path.join(root, "profiles", "missing-bin");
  await assert.rejects(
    provisionManagedT3({ t3Bin: path.join(root, "definitely-missing-t3-bin"), profileDir: missingDir, readyTimeoutMs: 5_000 }),
    /ENOENT|Failed to start managed T3/i,
  );
  assert.equal(existsSync(path.join(missingDir, "t3-data")), false, "t3-data should be rolled back on ENOENT");

  if (process.platform !== "win32") {
    const nonExec = path.join(root, "no-exec-t3");
    await writeFile(nonExec, "#!/bin/sh\necho hi\n", "utf8");
    await chmod(nonExec, 0o600);
    const noExecDir = path.join(root, "profiles", "no-exec");
    await assert.rejects(
      provisionManagedT3({ t3Bin: nonExec, profileDir: noExecDir, readyTimeoutMs: 5_000 }),
      /EACCES|Failed to start managed T3/i,
    );
    assert.equal(existsSync(path.join(noExecDir, "t3-data")), false, "t3-data should be rolled back on EACCES");
  }
});

test("terminateProvisioningChildren stops an in-flight provisioning child and leaves zero orphans", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-prov-shutdown-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const scriptPath = await writeFakeT3Script(root, { neverReady: true });
  const profileDir = path.join(root, "profiles", "inflight");
  const startedPath = path.join(profileDir, "t3-data", "started");

  const provPromise = provisionManagedT3({ t3Bin: scriptPath, profileDir, readyTimeoutMs: 15_000 });
  await waitFor(async () => (await readFile(startedPath, "utf8").catch(() => "")).trim() !== "", "Provisioning child did not start", 25);
  const pid = Number((await readFile(startedPath, "utf8")).trim());
  assert.ok(Number.isInteger(pid) && pid > 0);

  terminateProvisioningChildren();

  await assert.rejects(provPromise, /exited before becoming ready/i);
  assert.equal(existsSync(path.join(profileDir, "t3-data")), false, "t3-data should be cleaned up after termination");
  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  }, "Provisioning child process survived terminateProvisioningChildren()", 25);
});

test("createManagedT3Supervisor repeat start() while running is a no-op and stop() leaves zero orphans", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-sup-idempotent-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const scriptPath = await writeFakeT3Script(root, { environmentId: "env-idem", token: "tok-idem" });
  const profileDir = path.join(root, "profiles", "idem");
  const port = await pickManagedT3Port();

  let readyCount = 0;
  const supervisor = createManagedT3Supervisor({
    t3Bin: scriptPath,
    profileId: "idem",
    profileDir,
    port,
    onReady: () => { readyCount += 1; },
  });
  t.after(() => supervisor.stop());

  supervisor.start();
  await waitFor(() => supervisor.status().running, "Supervisor did not become running");
  const pid1 = Number((await readFile(path.join(profileDir, "t3-data", "started"), "utf8")).trim());
  assert.ok(Number.isInteger(pid1) && pid1 > 0);

  // Repeat start() calls while already running must not spawn a second child or overwrite the tracked PID.
  supervisor.start();
  supervisor.start();
  await delay(250);

  const starts = (await readFile(path.join(profileDir, "t3-data", "starts.log"), "utf8")).trim().split("\n").filter(Boolean);
  assert.deepEqual(starts, [String(pid1)], `expected single child start, got: ${starts.join(",")}`);
  assert.equal(readyCount, 1);

  await supervisor.stop();
  assert.equal(supervisor.status().running, false);
  await waitFor(() => {
    try {
      process.kill(pid1, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  }, "Managed T3 child remained alive after stop()", 25);
});

test("terminateProcessTree uses taskkill /T /F on Windows and process-group kill with fallback on POSIX", () => {
  const winCalls: Array<{ args: string[]; sync: boolean }> = [];
  const winChild = { pid: 4242, exitCode: null, signalCode: null, kill: () => true };
  terminateProcessTree(winChild, "SIGTERM", {
    platform: "win32",
    sync: false,
    runTaskkill: (args, sync) => { winCalls.push({ args, sync }); },
  });
  terminateProcessTree(winChild, "SIGKILL", {
    platform: "win32",
    sync: true,
    runTaskkill: (args, sync) => { winCalls.push({ args, sync }); },
  });
  assert.deepEqual(winCalls, [
    { args: ["/PID", "4242", "/T", "/F"], sync: false },
    { args: ["/PID", "4242", "/T", "/F"], sync: true },
  ]);

  const posixKills: Array<{ pid: number; signal: NodeJS.Signals | number | undefined }> = [];
  let directKillSignal: NodeJS.Signals | number | undefined;
  const posixChild = {
    pid: 5150,
    exitCode: null,
    signalCode: null,
    kill: (sig?: NodeJS.Signals | number) => { directKillSignal = sig; return true; },
  };
  terminateProcessTree(posixChild, "SIGTERM", {
    platform: "linux",
    killPid: (pid, signal) => { posixKills.push({ pid, signal }); return true; },
  });
  assert.deepEqual(posixKills, [{ pid: -5150, signal: "SIGTERM" }]);
  assert.equal(directKillSignal, undefined);

  // Fallback to child.kill() when process-group signaling fails.
  terminateProcessTree(posixChild, "SIGKILL", {
    platform: "linux",
    killPid: () => { throw new Error("ESRCH"); },
  });
  assert.equal(directKillSignal, "SIGKILL");

  // Exited child is a no-op.
  let called = false;
  terminateProcessTree(
    { pid: 9999, exitCode: 0, signalCode: null, kill: () => { called = true; return true; } },
    "SIGTERM",
    { platform: "win32", runTaskkill: () => { called = true; } },
  );
  assert.equal(called, false);
});

test("provisionManagedT3 includes stdout tail in failure diagnostics when stderr is empty", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-prov-stdout-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const pinoLog = JSON.stringify({ level: 50, msg: "ServeError: EADDRINUSE address already in use" });
  const scriptPath = await writeFakeT3Script(root, { exitWithStdout: pinoLog });
  const profileDir = path.join(root, "profiles", "stdout-diag");

  await assert.rejects(
    provisionManagedT3({ t3Bin: scriptPath, profileDir }),
    /ServeError: EADDRINUSE address already in use/,
  );
  assert.equal(existsSync(path.join(profileDir, "t3-data")), false);
});

test("synchronous process.on(exit) cleanup kills SIGTERM-ignoring managed T3 children immediately", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-exit-sigkill-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const managerUrl = new URL("./profile-t3-manager.mts", import.meta.url).href;
  const fakeProvT3 = await writeFakeT3Script(root, { neverReady: true, ignoreSigterm: true, maxLifetimeMs: 60_000 });
  const fakeSupDir = path.join(root, "sup-bin");
  await chmod(fakeProvT3, 0o755);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(fakeSupDir, { recursive: true });
  const fakeSupT3 = await writeFakeT3Script(fakeSupDir, { environmentId: "env-trap", token: "tok-trap", ignoreSigterm: true, maxLifetimeMs: 60_000 });

  const runParentAndVerifyDead = async (mode: "provision" | "supervisor", profileDir: string, t3Bin: string) => {
    const port = await pickManagedT3Port();
    const runner = path.join(root, `parent-${mode}.mts`);
    const source = `
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createManagedT3Supervisor, provisionManagedT3 } from ${JSON.stringify(managerUrl)};

const profileDir = ${JSON.stringify(profileDir)};
const t3Bin = ${JSON.stringify(t3Bin)};
const port = ${JSON.stringify(port)};
const startedPath = path.join(profileDir, "t3-data", "started");

if (${JSON.stringify(mode)} === "provision") {
  void provisionManagedT3({ t3Bin, profileDir, port, readyTimeoutMs: 15_000 }).catch(() => {});
} else {
  const sup = createManagedT3Supervisor({ t3Bin, profileId: "exit-trap", profileDir, port });
  process.once("exit", () => sup.terminate("SIGKILL"));
  sup.start();
}

for (let i = 0; i < 200; i++) {
  const raw = await readFile(startedPath, "utf8").catch(() => "");
  if (raw.trim()) {
    process.stdout.write("CHILD_PID=" + raw.trim() + "\\n");
    process.exit(0);
  }
  await delay(25);
}
process.exit(2);
`;
    await writeFile(runner, source, "utf8");
    const parent = spawn(process.execPath, [runner], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    parent.stdout.on("data", (chunk) => { stdout += String(chunk); });
    parent.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const [code] = await once(parent, "close");
    assert.equal(code, 0, `parent-${mode} exited with ${code}: ${stderr}`);
    const match = /CHILD_PID=(\d+)/.exec(stdout);
    assert.ok(match, `parent-${mode} did not report CHILD_PID: ${stdout}`);
    const childPid = Number(match[1]);
    // No PID-based cleanup: the fake self-expires after 60s, so a stale (possibly reused) PID is never signalled.

    // The SIGTERM-ignoring child must be dead immediately after parent exit (not waiting on any timer).
    await waitFor(() => {
      try {
        process.kill(childPid, 0);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
      }
    }, `SIGTERM-ignoring ${mode} child (${childPid}) survived parent exit`, 20);
  };

  await runParentAndVerifyDead("provision", path.join(root, "profiles", "prov-trap"), fakeProvT3);
  await runParentAndVerifyDead("supervisor", path.join(root, "profiles", "sup-trap"), fakeSupT3);
});
