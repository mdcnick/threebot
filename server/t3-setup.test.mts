import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkT3Token, findT3, installT3, isHeadless, isLoopbackT3Url, issueT3Token, parseT3CliVersion, pickReadyModel, readT3CliVersion, serveArgsFor, setupT3, t3HealthOf, type T3SetupDeps } from "./t3-setup.mts";
import { createSetupRoutes } from "./routes/setup.mts";

test("findT3 checks PATH, ~/.t3/bin, and ~/.local/bin on Unix and Windows", () => {
  const unixFiles = new Set(["/home/u/.local/bin/t3"]);
  assert.equal(
    findT3({ platform: "linux", env: { PATH: "/usr/bin" }, home: "/home/u", exists: (f) => unixFiles.has(f) }),
    "/home/u/.local/bin/t3",
  );

  const winFiles = new Set(["C:\\Users\\u\\.local\\bin\\t3.cmd"]);
  assert.equal(
    findT3({ platform: "win32", env: { PATH: "C:\\Windows\\System32" }, home: "C:\\Users\\u", exists: (f) => winFiles.has(f) }),
    "C:\\Users\\u\\.local\\bin\\t3.cmd",
  );

  const bothWin = new Set(["C:\\Users\\u\\.t3\\bin\\t3.cmd", "C:\\Users\\u\\.local\\bin\\t3.cmd"]);
  assert.equal(
    findT3({ platform: "win32", env: { PATH: "" }, home: "C:\\Users\\u", exists: (f) => bothWin.has(f) }),
    "C:\\Users\\u\\.t3\\bin\\t3.cmd",
  );
});

test("isLoopbackT3Url accepts loopback hosts and rejects remote hosts", () => {
  assert.equal(isLoopbackT3Url("http://127.0.0.1:3773"), true);
  assert.equal(isLoopbackT3Url("http://localhost:3773"), true);
  assert.equal(isLoopbackT3Url("http://[::1]:3773"), true);
  assert.equal(isLoopbackT3Url("https://t3.example.com"), false);
  assert.equal(isLoopbackT3Url("not-a-url"), false);
});

test("pickReadyModel prefers Opus 5.5, then Sol, then first ready provider default model", () => {
  assert.equal(pickReadyModel([]), null);
  assert.equal(
    pickReadyModel([{ instanceId: "codex", enabled: false, status: "disabled", models: [{ slug: "gpt-6.1-sol" }] }]),
    null,
  );
  assert.deepEqual(
    pickReadyModel([
      { instanceId: "codex", enabled: true, status: "ready", models: [{ slug: "gpt-6.1-sol" }] },
      { instanceId: "claudeAgent", enabled: true, status: "ready", models: [{ slug: "claude-opus-5-5" }] },
    ]),
    { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "effort", value: "medium" }] },
  );
  assert.deepEqual(
    pickReadyModel([
      { instanceId: "antigravity", enabled: true, status: "ready", models: [{ slug: "gemini-4-neon" }, { slug: "gemini-4-hydrogen", isDefault: true }] },
    ]),
    { instanceId: "antigravity", model: "gemini-4-hydrogen" },
  );
});

test("setupT3 installs headless t3, starts its service, and writes a 0600 token file", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-t3-setup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, "t3-token");

  let installed = false;
  let started = false;
  const commands: string[] = [];
  const steps: string[] = [];

  const result = await setupT3({
    t3Url: "http://127.0.0.1:3773",
    tokenFile,
    onProgress: (step) => steps.push(step),
    deps: {
      platform: "linux",
      env: { PATH: "/usr/bin" },
      home: "/home/u",
      exists: (file) => installed && file === "/home/u/.local/bin/t3",
      fetchImpl: (async (url: string | URL | Request) => {
        const href = String(url);
        if (href.includes("install.sh")) return new Response("#!/bin/sh\necho ok\n", { status: 200 });
        if (href.endsWith("/.well-known/t3/environment")) {
          if (!started) throw new Error("ECONNREFUSED");
          return Response.json({ environmentId: "env-1", label: "Local", serverVersion: "0.1.16" });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
      runImpl: async (command, args) => {
        commands.push(`${command} ${args.join(" ")}`);
        if (command === "sh") {
          installed = true;
          return "Installed T3 Code";
        }
        if (args[0] === "service" && args[1] === "install") {
          started = true;
          return "Installed service";
        }
        if (args[0] === "auth" && args[1] === "session" && args[2] === "issue") {
          return "t3-test-token-123\n";
        }
        throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
      },
      sleep: async () => {},
    },
  });

  assert.equal(result.installed, true);
  assert.equal(result.started, true);
  assert.equal(result.version, "0.1.16");
  assert.equal(result.token, "t3-test-token-123");
  assert.equal((await readFile(tokenFile, "utf8")).trim(), "t3-test-token-123");
  assert.deepEqual(steps, ["checking", "installing", "starting", "token", "ready"]);
  assert.equal(commands.length, 3);
});

test("setup routes enforce loopback-only writes and activate the local token when complete", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-setup-route-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let token = "";
  const emitted: Array<{ needsT3: boolean; state: string }> = [];

  const sendResponse = () => {
    let status = 0;
    let body: unknown;
    const send = (_res: ServerResponse, code: number, payload: unknown, _headers?: OutgoingHttpHeaders) => {
      status = code;
      body = payload;
    };
    return { send, result: () => ({ status, body }) };
  };

  let localReq = false;
  const responder = sendResponse();
  const routes = createSetupRoutes({
    t3Url: "http://127.0.0.1:3773",
    tokenFile: path.join(dir, "t3-token"),
    hasLocalToken: () => Boolean(token),
    remoteOnly: false,
    secondaryProfile: false,
    isLocalRequest: () => localReq,
    activateToken: (next) => { token = next; },
    emitEvent: (data) => emitted.push({ needsT3: data.needsT3, state: data.task.state }),
    send: responder.send,
    platform: "linux",
    deps: {
      env: { PATH: "/usr/bin" },
      home: "/home/u",
      exists: (file) => file === "/home/u/.local/bin/t3",
      fetchImpl: (async () => Response.json({ environmentId: "env-1", label: "Local", serverVersion: "0.1.16" })) as typeof fetch,
      runImpl: async () => "activated-token\n",
      sleep: async () => {},
    },
  });

  // Remote caller cannot trigger local T3 installation/token issuance.
  await routes.handle({ method: "POST" } as IncomingMessage, {} as ServerResponse, new URL("http://x/api/setup/t3"));
  assert.equal(responder.result().status, 403);

  // Local caller starts setup and activates token asynchronously.
  localReq = true;
  await routes.handle({ method: "POST" } as IncomingMessage, {} as ServerResponse, new URL("http://x/api/setup/t3"));
  assert.equal(responder.result().status, 202);
  await routes.wait();
  assert.equal(token, "activated-token");
  assert.equal(emitted.at(-1)?.needsT3, false);
  assert.equal(emitted.at(-1)?.state, "done");

  await routes.handle({ method: "GET" } as IncomingMessage, {} as ServerResponse, new URL("http://x/api/setup"));
  const finalStatus = responder.result().body as { needsT3: boolean; t3Installed: boolean; t3Reachable: boolean };
  assert.equal(finalStatus.needsT3, false);
  assert.equal(finalStatus.t3Installed, true);
  assert.equal(finalStatus.t3Reachable, true);
});

/** A Linux box where `t3` is installed but stopped; `serveStarts` decides whether a detached `t3 serve` comes up. */
function stoppedT3({ serviceInstall, serveStarts }: { serviceInstall: "ok" | "fail"; serveStarts: boolean }) {
  let running = false;
  const commands: string[] = [];
  const spawned: Array<{ command: string; args: string[]; logFile: string }> = [];
  const deps: T3SetupDeps = {
    platform: "linux",
    env: { PATH: "/usr/bin" },
    home: "/home/u",
    exists: (file) => file === "/home/u/.local/bin/t3",
    fetchImpl: (async (url: string | URL | Request) => {
      if (String(url).endsWith("/.well-known/t3/environment") && running) {
        return Response.json({ environmentId: "env-1", label: "VPS", serverVersion: "0.1.16" });
      }
      throw new Error("ECONNREFUSED");
    }) as typeof fetch,
    runImpl: async (command, args) => {
      commands.push(`${command} ${args.join(" ")}`);
      if (args[0] === "service" && args[1] === "install") {
        if (serviceInstall === "fail") throw new Error("Failed to connect to bus: No medium found");
        running = true;
        return "Installed service";
      }
      if (args[0] === "auth" && args[1] === "session" && args[2] === "issue") return "offline-token\n";
      throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
    },
    spawnDetached: (command, args, { logFile }) => {
      spawned.push({ command, args, logFile });
      if (serveStarts) running = true;
    },
    sleep: async () => {},
    startWaitMs: 50,
  };
  return { deps, commands, spawned };
}

test("setupT3 falls back to a detached `t3 serve` when the service can't be installed (no user systemd)", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-t3-serve-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, "t3-token");
  const { deps, commands, spawned } = stoppedT3({ serviceInstall: "fail", serveStarts: true });

  const result = await setupT3({ t3Url: "http://127.0.0.1:3773", tokenFile, deps });

  assert.equal(result.method, "serve");
  assert.equal(result.started, true);
  assert.equal(result.reachable, true);
  assert.equal(result.warning, null);
  assert.deepEqual(spawned.map((s) => [s.command, s.args]), [["/home/u/.local/bin/t3", ["serve", "--no-browser", "--host", "127.0.0.1", "--port", "3773"]]]);
  assert.equal(spawned[0].logFile, path.join(dir, "logs", "t3-serve.log"));
  assert.ok(commands.includes("/home/u/.local/bin/t3 service install"));
  assert.equal((await readFile(tokenFile, "utf8")).trim(), "offline-token");
});

test("setupT3 still saves the token with a warning when T3 can't be started at all", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-t3-nostart-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, "t3-token");
  const steps: string[] = [];
  const { deps } = stoppedT3({ serviceInstall: "fail", serveStarts: false });

  const result = await setupT3({ t3Url: "http://127.0.0.1:3773", tokenFile, onProgress: (step) => steps.push(step), deps });

  assert.equal(result.reachable, false);
  assert.equal(result.started, false);
  assert.match(result.warning ?? "", /didn't start at http:\/\/127\.0\.0\.1:3773/);
  assert.match(result.warning ?? "", /No medium found/);
  assert.equal(result.token, "offline-token");
  assert.equal((await readFile(tokenFile, "utf8")).trim(), "offline-token");
  assert.deepEqual(steps, ["checking", "starting", "token", "ready"]);
});

test("setupT3 with startIfStopped=false never installs a T3 service (T3 Desktop / --no-start-t3)", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-t3-optout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { deps, commands, spawned } = stoppedT3({ serviceInstall: "ok", serveStarts: true });

  const result = await setupT3({ t3Url: "http://127.0.0.1:3773", tokenFile: path.join(dir, "t3-token"), startIfStopped: false, deps });

  assert.deepEqual(commands, ["/home/u/.local/bin/t3 auth session issue --ttl 365d --label threebot --token-only"]);
  assert.deepEqual(spawned, []);
  assert.equal(result.started, false);
  assert.match(result.warning ?? "", /t3 serve/);
  assert.equal(result.token, "offline-token");
});

test("serveArgsFor only uses flags `t3 serve --help` lists and binds where T3_URL points", () => {
  assert.deepEqual(serveArgsFor("http://localhost:4000"), ["serve", "--no-browser", "--host", "127.0.0.1", "--port", "4000"]);
  assert.deepEqual(serveArgsFor("http://[::1]:3773/"), ["serve", "--no-browser", "--host", "::1", "--port", "3773"]);
  assert.deepEqual(serveArgsFor("not a url"), ["serve", "--no-browser"]);
});

test("isHeadless is true only on Linux without a display server", () => {
  assert.equal(isHeadless({ platform: "linux", env: {} }), true);
  assert.equal(isHeadless({ platform: "linux", env: { DISPLAY: ":0" } }), false);
  assert.equal(isHeadless({ platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" } }), false);
  assert.equal(isHeadless({ platform: "darwin", env: {} }), false);
  assert.equal(isHeadless({ platform: "win32", env: {} }), false);
});

test("installT3 kills a stalled installer and fails instead of hanging", async () => {
  let killed = false;
  await assert.rejects(
    installT3({
      platform: "linux",
      env: { PATH: "/usr/bin" },
      home: "/home/u",
      exists: () => false,
      installTimeoutMs: 20,
      fetchImpl: (async () => new Response("#!/bin/sh\nsleep 9999\n", { status: 200 })) as typeof fetch,
      // Like run(): a stalled child only ends when the abort signal kills it.
      runImpl: (_command, _args, options = {}) => new Promise((_resolve, reject) => {
        assert.equal(options.killSignal, "SIGKILL");
        options.signal?.addEventListener("abort", () => { killed = true; reject(new Error("The operation was aborted")); });
      }),
    }),
    /didn't finish within 1 minute/,
  );
  assert.equal(killed, true);
});

test("issueT3Token tightens an existing token file to 0600", { skip: process.platform === "win32" && "POSIX permissions" }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-t3-chmod-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, "t3-token");
  await writeFile(tokenFile, "old\n");
  await chmod(tokenFile, 0o644);

  await issueT3Token("/usr/bin/t3", tokenFile, { runImpl: async () => "new-token\n" });

  assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);
  assert.equal((await readFile(tokenFile, "utf8")).trim(), "new-token");
});

test("setup route reports a saved token with a warning and whether the host is headless", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-setup-warning-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let token = "";
  let body: unknown;
  const { deps } = stoppedT3({ serviceInstall: "fail", serveStarts: false });
  const routes = createSetupRoutes({
    t3Url: "http://127.0.0.1:3773",
    tokenFile: path.join(dir, "t3-token"),
    hasLocalToken: () => Boolean(token),
    remoteOnly: false,
    secondaryProfile: false,
    isLocalRequest: () => true,
    activateToken: (next) => { token = next; },
    send: (_res, _code, payload) => { body = payload; },
    platform: "linux",
    deps,
  });

  await routes.handle({ method: "POST" } as IncomingMessage, {} as ServerResponse, new URL("http://x/api/setup/t3"));
  await routes.wait();
  await routes.handle({ method: "GET" } as IncomingMessage, {} as ServerResponse, new URL("http://x/api/setup"));
  const status = body as { needsT3: boolean; headless: boolean; task: { state: string; warning: string | null } };
  assert.equal(token, "offline-token");
  assert.equal(status.needsT3, false);
  assert.equal(status.headless, true);
  assert.equal(status.task.state, "done");
  assert.match(status.task.warning ?? "", /didn't start/);
});

test("install.ps1 is pure ASCII with no UTF-8 BOM and escapes backticks inside strings", async () => {
  const bytes = await readFile(fileURLToPath(new URL("../install.ps1", import.meta.url)));
  assert.notDeepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], "install.ps1 must not start with a UTF-8 BOM");
  assert.equal(bytes.findIndex((byte) => byte > 0x7f), -1, "install.ps1 must be ASCII so Windows PowerShell 5.1 reads it correctly");
  // In a double-quoted PowerShell string, `t is a tab: `threebot up` would print "<TAB>hreebot up".
  for (const line of bytes.toString("utf8").split(/\r?\n/)) {
    if (/^\s*Say\s+"/.test(line)) assert.doesNotMatch(line.replace(/``/g, ""), /`[0abefnrtuv]/, line);
  }
});

test("findT3 honors THREEBOT_T3_BIN and finds npm/Homebrew global installs a service PATH may miss", () => {
  const has = (...files: string[]) => (file: string) => files.includes(file);
  // An absolute override wins over everything else.
  assert.equal(findT3({ platform: "linux", env: { PATH: "/usr/bin", THREEBOT_T3_BIN: "/opt/t3/t3" }, home: "/home/u", exists: has("/opt/t3/t3", "/home/u/.local/bin/t3") }), "/opt/t3/t3");
  // A missing or script override falls through to the usual places.
  assert.equal(findT3({ platform: "linux", env: { PATH: "", THREEBOT_T3_BIN: "/gone/t3" }, home: "/home/u", exists: has("/home/u/.local/bin/t3") }), "/home/u/.local/bin/t3");
  assert.equal(findT3({ platform: "linux", env: { PATH: "", THREEBOT_T3_BIN: "/src/t3/bin.mjs" }, home: "/home/u", exists: has("/src/t3/bin.mjs", "/home/u/.local/bin/t3") }), "/home/u/.local/bin/t3");
  // Homebrew's prefix on Apple silicon, and /usr/local/bin, are searched even when a launchd/systemd PATH leaves them out.
  assert.equal(findT3({ platform: "darwin", env: { PATH: "/usr/bin:/bin" }, home: "/Users/u", exists: has("/opt/homebrew/bin/t3") }), "/opt/homebrew/bin/t3");
  assert.equal(findT3({ platform: "linux", env: { PATH: "/usr/bin" }, home: "/home/u", exists: has("/usr/local/bin/t3") }), "/usr/local/bin/t3");
  assert.equal(findT3({ platform: "linux", env: { PATH: "/usr/bin" }, home: "/home/u", exists: has("/opt/homebrew/bin/t3") }), null);
  // npm's global folder on Windows.
  assert.equal(
    findT3({ platform: "win32", env: { Path: "C:\\Windows", APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, home: "C:\\Users\\u", exists: has("C:\\Users\\u\\AppData\\Roaming\\npm\\t3.cmd") }),
    "C:\\Users\\u\\AppData\\Roaming\\npm\\t3.cmd",
  );
});

test("readT3CliVersion reads `t3 --version` and gives null when the CLI can't answer", async () => {
  assert.equal(parseT3CliVersion("t3 v0.1.17-nightly.20261216.6339\n"), "0.1.17-nightly.20261216.6339");
  assert.equal(parseT3CliVersion("0.1.16"), "0.1.16");
  assert.equal(parseT3CliVersion("command not found"), null);
  const calls: string[][] = [];
  assert.equal(await readT3CliVersion("/home/u/.local/bin/t3", { runImpl: async (_command, args) => { calls.push(args); return "t3 v0.1.17\n"; } }), "0.1.17");
  assert.deepEqual(calls, [["--version"]]);
  assert.equal(await readT3CliVersion("/home/u/.local/bin/t3", { runImpl: async () => { throw new Error("EACCES"); } }), null);
});

test("checkT3Token tells a turned-away token from a server that doesn't answer", async () => {
  const seen: Array<{ url: string; auth: string | null; method?: string }> = [];
  const answer = (status: number) => (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), method: init?.method });
    return new Response(status === 200 ? '{"ticket":"t"}' : "no", { status });
  }) as typeof fetch;
  assert.equal(await checkT3Token("http://127.0.0.1:3773/", "tok", { fetchImpl: answer(200) }), "accepted");
  assert.deepEqual(seen[0], { url: "http://127.0.0.1:3773/api/auth/websocket-ticket/rpc", auth: "Bearer tok", method: "POST" });
  assert.equal(await checkT3Token("http://127.0.0.1:3773", "tok", { fetchImpl: answer(401) }), "rejected");
  assert.equal(await checkT3Token("http://127.0.0.1:3773", "tok", { fetchImpl: answer(403) }), "rejected");
  assert.equal(await checkT3Token("http://127.0.0.1:3773", "tok", { fetchImpl: answer(502) }), "unreachable");
  assert.equal(await checkT3Token("http://127.0.0.1:3773", "tok", { fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch }), "unreachable");
  assert.equal(await checkT3Token("http://127.0.0.1:3773", "  ", { fetchImpl: answer(200) }), "rejected");
});

test("t3HealthOf names the one fix that applies", () => {
  const base = { remoteOnly: false, hasToken: true, installed: true, reachable: true, token: "accepted" as const };
  assert.equal(t3HealthOf(base), "ready");
  assert.equal(t3HealthOf({ ...base, token: null }), "ready");
  assert.equal(t3HealthOf({ ...base, remoteOnly: true, hasToken: false }), "remote-only");
  assert.equal(t3HealthOf({ ...base, hasToken: false }), "needs-setup");
  assert.equal(t3HealthOf({ ...base, reachable: false }), "not-running");
  assert.equal(t3HealthOf({ ...base, reachable: false, installed: false }), "not-installed");
  assert.equal(t3HealthOf({ ...base, token: "rejected" }), "token-rejected");
  // T3 Desktop without the CLI on PATH still counts as running.
  assert.equal(t3HealthOf({ ...base, installed: false }), "ready");
});

test("setup route reports a stopped T3 Code and a turned-away token, and reconnects instead of claiming success", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-setup-health-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let token = "stale-token";
  let running = false;
  let body: unknown;
  let code = 0;
  const issued: string[] = [];
  const routes = createSetupRoutes({
    t3Url: "http://127.0.0.1:3773",
    tokenFile: path.join(dir, "t3-token"),
    hasLocalToken: () => Boolean(token),
    localToken: () => token,
    remoteOnly: false,
    secondaryProfile: false,
    isLocalRequest: () => true,
    activateToken: (next) => { token = next; },
    send: (_res, status, payload) => { code = status; body = payload; },
    platform: "linux",
    deps: {
      env: { PATH: "/usr/bin" },
      home: "/home/u",
      exists: (file) => file === "/home/u/.local/bin/t3",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        if (!running) throw new Error("ECONNREFUSED");
        if (String(url).endsWith("/.well-known/t3/environment")) return Response.json({ environmentId: "env-1", label: "Local", serverVersion: "0.1.17" });
        // Only the freshly issued token is accepted.
        return new Response("", { status: new Headers(init?.headers).get("authorization") === "Bearer fresh-token" ? 200 : 401 });
      }) as typeof fetch,
      runImpl: async (_command, args) => {
        if (args[0] === "service") { running = true; return "ok"; }
        issued.push(args.join(" "));
        return "fresh-token\n";
      },
      sleep: async () => {},
    },
  });
  const status = async () => {
    await routes.handle({ method: "GET" } as IncomingMessage, {} as ServerResponse, new URL("http://x/api/setup"));
    return body as { t3Health: string; needsT3: boolean; t3Reachable: boolean };
  };

  // A token exists, but T3 Code is stopped: the app offers to start it.
  assert.equal((await status()).t3Health, "not-running");

  // T3 Code is back, but it no longer knows Threebot's token.
  running = true;
  const rejected = await status();
  assert.equal(rejected.t3Health, "token-rejected");
  assert.equal(rejected.needsT3, false);

  // "Connect" doesn't report success for a token T3 turns away: it issues a new one.
  await routes.handle({ method: "POST" } as IncomingMessage, {} as ServerResponse, new URL("http://x/api/setup/t3"));
  assert.equal(code, 202);
  await routes.wait();
  assert.equal(token, "fresh-token");
  assert.equal(issued.length, 1);
  assert.equal((await status()).t3Health, "ready");

  // Connected now: another click changes nothing.
  await routes.handle({ method: "POST" } as IncomingMessage, {} as ServerResponse, new URL("http://x/api/setup/t3"));
  assert.equal(code, 200);
  assert.equal(issued.length, 1);
});
