import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { connect } from "node:net";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Bot } from "./main-bot.mts";
import type { RoutineRecord } from "./routine-alerts.mts";
import { GATE_TEST_OUTPUT_BYTES, MAX_GATE_SCRIPT_BYTES, gateScriptWrapping, type GateTestResult } from "../shared/routine-advanced.mts";
import { gateShell, gateTestEnv, killGateTree, runGateTest, trimPartialUtf8 } from "./routine-gate-test.mts";
import {
  AMBIGUOUS_GATE_TEST,
  BUSY_GATE_TEST,
  MISSING_THREAD_GATE_TEST,
  REMOTE_GATE_TEST,
  createRoutineGateTestRoutes,
  type GateTestRoutineTask,
  type GateTestThread,
} from "./routes/routine-gate-test.mts";

async function folder(t: TestContext, beforeRemove: (() => Promise<void>)[] = []): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "routine-gate-test-"));
  // Node runs t.after hooks in registration order, so process cleanups run here before the folder
  // (which holds the pid file and, on POSIX, the liveness socket) is removed.
  t.after(async () => {
    for (const cleanup of beforeRemove) await cleanup();
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

/** A command that runs a Node script file, quoted the same way for /bin/sh and cmd.exe. */
async function nodeScript(directory: string, name: string, source: string) {
  const file = path.join(directory, name);
  await writeFile(file, source);
  return `"${process.execPath}" "${file}"`;
}

/**
 * A long-running Node script that proves it is still running by answering on its own named pipe (a Unix
 * socket on POSIX). A pid can't prove that: Windows hands a freed pid to the next process within moments,
 * so polling `process.kill(pid, 0)` can see the process die and then find a stranger "alive" under its
 * pid (and a cleanup that kills by pid would kill that stranger). The pipe goes with the process.
 */
async function lingeringProcess(directory: string, name: string) {
  const endpoint = process.platform === "win32"
    ? `\\\\.\\pipe\\threebot-gate-test-${process.pid}-${randomUUID()}`
    : path.join(directory, `${name}.sock`);
  const pidFile = path.join(directory, `${name}.pid`);
  const file = path.join(directory, `${name}.cjs`);
  // The pid is written once the pipe listens, so a test that has read it can trust what the pipe says.
  // Sending "STOP" over the pipe tells this specific process to exit without ever looking up a recyclable pid.
  await writeFile(file, `const fs = require("node:fs");
const server = require("node:net").createServer((socket) => {
  socket.on("data", (chunk) => {
    if (String(chunk).includes("STOP")) { server.close(); process.exit(0); }
  });
});
server.listen(${JSON.stringify(endpoint)}, () => fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)));
setInterval(() => {}, 1000);`);
  /** Whether this very process still runs. A probe that hangs counts as running. */
  const running = () => new Promise<boolean>((resolve) => {
    const socket = connect(endpoint);
    socket.setTimeout(2_000, () => { socket.destroy(); resolve(true); });
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
  });
  const pid = async () => Number(await readFile(pidFile, "utf8"));
  /** Waits up to `timeoutMs` for the process to be gone; true once it is. */
  const gone = async (timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    while (await running()) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return true;
  };
  /** Test cleanup: stops this specific process over its own pipe, never via a recyclable pid. */
  const cleanup = async () => {
    await new Promise<void>((resolve) => {
      const socket = connect(endpoint);
      socket.setTimeout(1_000, () => { socket.destroy(); resolve(); });
      socket.once("connect", () => { socket.end("STOP", () => resolve()); });
      socket.once("error", () => resolve());
    });
    await gone(2_000);
  };
  return { file, command: `"${process.execPath}" "${file}"`, pid, running, gone, cleanup };
}

// ---------- the Markdown warning ----------

test("gateScriptWrapping flags a ``` fence and a command wrapped whole in backticks", () => {
  assert.equal(gateScriptWrapping("```sh\ntest -f x\n```"), "fence");
  assert.equal(gateScriptWrapping("```\nexit 0\n```"), "fence");
  assert.equal(gateScriptWrapping("set -e\n  ```\nexit 0"), "fence", "a fence line anywhere, even indented");
  assert.equal(gateScriptWrapping("`test -n \"$(git status --porcelain)\"`"), "inline");
  assert.equal(gateScriptWrapping("  ``exit 1``  "), "inline", "double backticks and surrounding space");
  assert.equal(gateScriptWrapping("`date`"), "inline", "a lone substitution is almost always a pasted code span");
});

test("gateScriptWrapping leaves valid shell alone, backtick substitution included", () => {
  for (const script of [
    "echo `date`",
    "test \"`git rev-parse HEAD`\" != \"$(cat .bot/last)\"",
    "`which node` --version && `which git` --version",
    "echo '```' > notes.md",
    "test -n \"$(git status --porcelain)\"",
    "exit 0",
    "",
    "   ",
  ]) assert.equal(gateScriptWrapping(script), null, script);
  assert.equal(gateScriptWrapping(null), null);
  assert.equal(gateScriptWrapping(undefined), null);
});

// ---------- the runner ----------

test("gateShell matches T3's gate runner on each platform", () => {
  assert.deepEqual(gateShell("exit 1", "linux"), { command: "/bin/sh", args: ["-c", "exit 1"], verbatim: false });
  assert.deepEqual(gateShell("exit 1", "darwin"), { command: "/bin/sh", args: ["-c", "exit 1"], verbatim: false });
  assert.deepEqual(gateShell("exit 1", "win32", { ComSpec: "C:\\Windows\\system32\\cmd.exe" }), { command: "C:\\Windows\\system32\\cmd.exe", args: ["/d", "/s", "/c", "\"exit 1\""], verbatim: true });
  assert.equal(gateShell("exit 1", "win32", {}).command, "cmd.exe");
});

test("gateTestEnv keeps the user's environment and drops the gateway's credentials", () => {
  const env = gateTestEnv({
    PATH: "/bin",
    HOME: "/home/a",
    GH_TOKEN: "user-owned",
    T3_TOKEN: "x",
    T3_TOKEN_FILE: "x",
    T3_SECRETS_DIR: "x",
    BOT_PASSWORD: "x",
    BOT_MCP_TOKEN: "x",
    EXECUTOR_TOKEN: "x",
    EXECUTOR_TOKEN_FILE: "x",
    THREEBOT_WEBHOOK_TOKEN: "x",
    VAULT_FILE: "x",
    VAULT_KEY_FILE: "x",
    CF_ACCESS_AUD: "x",
    VAPID_PRIVATE_KEY: "x",
    t3_token: "x",
  });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/home/a", GH_TOKEN: "user-owned" });
});

test("exit 0 would run the Bot; a non-zero exit would skip it", async (t) => {
  const cwd = await folder(t);
  const pass = await runGateTest({ script: "exit 0", cwd });
  assert.equal(pass.exitCode, 0);
  assert.equal(pass.wouldRun, true);
  assert.equal(pass.timedOut, false);
  assert.equal(pass.truncated, false);
  assert.equal(pass.error, undefined);
  assert.ok(Number.isInteger(pass.durationMs) && pass.durationMs >= 0);

  const skip = await runGateTest({ script: "exit 3", cwd });
  assert.equal(skip.exitCode, 3);
  assert.equal(skip.wouldRun, false);
  assert.equal(skip.timedOut, false);
});

test("the script runs in the folder it was given, with its output kept and masked", async (t) => {
  const cwd = await folder(t);
  const script = await nodeScript(cwd, "where.cjs", "process.stdout.write(process.cwd()); process.stderr.write('token sk-secret here');");
  const result = await runGateTest({ script, cwd, maskText: (text) => text.replaceAll("sk-secret", "[hidden]") });
  assert.equal(result.exitCode, 0);
  assert.equal(await realpath(result.stdout), await realpath(cwd));
  assert.equal(result.stderr, "token [hidden] here");
});

test("stdout and stderr are capped separately and marked truncated", async (t) => {
  const cwd = await folder(t);
  const script = await nodeScript(cwd, "loud.cjs", "process.stdout.write('a'.repeat(20000)); process.stderr.write('b'.repeat(20000));");
  const result = await runGateTest({ script, cwd });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "a".repeat(GATE_TEST_OUTPUT_BYTES));
  assert.equal(result.stderr, "b".repeat(GATE_TEST_OUTPUT_BYTES));
  assert.equal(result.truncated, true);

  const small = await runGateTest({ script, cwd, maxBytes: 64 * 1024 });
  assert.equal(small.stdout.length, 20000);
  assert.equal(small.truncated, false);
});

test("a secret straddling the output cap is masked before truncating", async (t) => {
  const cwd = await folder(t);
  const secret = "sk-straddle-9876543210";
  const script = await nodeScript(cwd, "straddle.cjs", `process.stdout.write("a".repeat(20) + ${JSON.stringify(secret)} + "z".repeat(2048));`);
  const result = await runGateTest({ script, cwd, maxBytes: 26, maskText: (text) => text.replaceAll(secret, "[hidden]") });
  assert.equal(result.exitCode, 0);
  assert.equal(result.truncated, true);
  assert.equal(result.stdout, "a".repeat(20) + "[hidde");
  assert.ok(!result.stdout.includes("sk-"), "secret prefix must not leak across the byte cut");

  // Secrets longer than the 1 KB default overlap (e.g., PEM keys) stay masked when maskOverlapBytes tracks them.
  const longSecret = `-----BEGIN KEY-----${"K".repeat(1800)}-----END KEY-----`;
  const longScript = await nodeScript(cwd, "long-straddle.cjs", `process.stdout.write("b".repeat(20) + ${JSON.stringify(longSecret)} + "z".repeat(2048));`);
  const longResult = await runGateTest({
    script: longScript,
    cwd,
    maxBytes: 28,
    maskOverlapBytes: longSecret.length,
    maskText: (text) => text.replaceAll(longSecret, "[REDACTED]"),
  });
  assert.equal(longResult.exitCode, 0);
  assert.equal(longResult.truncated, true);
  assert.equal(longResult.stdout, "b".repeat(20) + "[REDACTE");
  assert.ok(!longResult.stdout.includes("BEGIN KEY"), "multi-KB secret prefix must not leak when overlap covers maxSecretLength");
});

test("masked expansion and invalid UTF-8 output still honor the final byte cap", async (t) => {
  const cwd = await folder(t);
  const expandScript = await nodeScript(cwd, "expand.cjs", `process.stdout.write("a".repeat(20) + "sec");`);
  const expanded = await runGateTest({
    script: expandScript,
    cwd,
    maxBytes: 23,
    maskText: (text) => text.replaceAll("sec", "[REDACTED]"),
  });
  assert.equal(expanded.exitCode, 0);
  assert.equal(expanded.truncated, true);
  assert.ok(Buffer.byteLength(expanded.stdout, "utf8") <= 23, "masked expansion cannot exceed maxBytes");
  assert.equal(expanded.stdout, "a".repeat(20) + "[RE");

  const invalidScript = await nodeScript(cwd, "invalid-utf8.cjs", `process.stdout.write(Buffer.alloc(16, 0xff));`);
  const invalid = await runGateTest({ script: invalidScript, cwd, maxBytes: 16 });
  assert.equal(invalid.exitCode, 0);
  assert.equal(invalid.truncated, true);
  assert.ok(Buffer.byteLength(invalid.stdout, "utf8") <= 16, "replacement chars from invalid UTF-8 cannot exceed maxBytes");
});

test("trimPartialUtf8 drops only a multibyte character the cap cut short", () => {
  const euro = Buffer.from("a\u20ac", "utf8"); // a + 3 bytes
  assert.deepEqual(trimPartialUtf8(euro.subarray(0, 2)), Buffer.from("a"));
  assert.deepEqual(trimPartialUtf8(euro.subarray(0, 3)), Buffer.from("a"));
  assert.deepEqual(trimPartialUtf8(euro), euro, "a complete character stays");
  const emoji = Buffer.from("b\u{1F600}", "utf8"); // b + 4 bytes
  for (let cut = 2; cut < emoji.length; cut++) assert.deepEqual(trimPartialUtf8(emoji.subarray(0, cut)), Buffer.from("b"), `cut at ${cut}`);
  assert.deepEqual(trimPartialUtf8(emoji), emoji);
  assert.deepEqual(trimPartialUtf8(Buffer.from("plain")), Buffer.from("plain"));
  assert.deepEqual(trimPartialUtf8(Buffer.from([0x61, 0xff])), Buffer.from([0x61, 0xff]), "bytes that were never UTF-8 are left alone");
  assert.deepEqual(trimPartialUtf8(Buffer.alloc(0)), Buffer.alloc(0));
});

test("output cut inside a multibyte character never ends in U+FFFD", async (t) => {
  const cwd = await folder(t);
  // "x" then "\u20ac" (3 bytes) repeated: a 5-byte cap lands inside the second euro sign.
  const script = await nodeScript(cwd, "euro.cjs", "process.stdout.write('x' + '\\u20ac'.repeat(10)); process.stderr.write('\\u{1F600}'.repeat(3));");
  const result = await runGateTest({ script, cwd, maxBytes: 5 });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "x\u20ac");
  assert.equal(result.stderr, "\u{1F600}");
  assert.equal(result.truncated, true);
  assert.ok(!result.stdout.includes("\uFFFD") && !result.stderr.includes("\uFFFD"));
});

test("killGateTree kills the POSIX process group even after the shell exited", () => {
  const kills: [number, unknown][] = [];
  killGateTree({ pid: 4242, shellExited: true, startedAt: new Date() }, { platform: "linux", killPid: (pid, signal) => { kills.push([pid, signal]); return true; } });
  assert.deepEqual(kills, [[-4242, "SIGKILL"]], "the group, not the exited leader alone");

  const gone: [number, unknown][] = [];
  killGateTree({ pid: 7, shellExited: true, startedAt: new Date() }, {
    platform: "darwin",
    killPid: (pid, signal) => { gone.push([pid, signal]); throw Object.assign(new Error("no such process"), { code: "ESRCH" }); },
  });
  assert.deepEqual(gone, [[-7, "SIGKILL"]], "a group that is already gone is fine");

  const fallback: number[] = [];
  killGateTree({ pid: 9, shellExited: false, startedAt: new Date() }, {
    platform: "linux",
    killPid: (pid) => { fallback.push(pid); if (pid < 0) throw Object.assign(new Error("not permitted"), { code: "EPERM" }); return true; },
  });
  assert.deepEqual(fallback, [-9, 9], "not a group leader: the shell itself");
});

test("killGateTree on Windows uses taskkill /T while the shell lives and sweeps its orphans once it exited", () => {
  const started = new Date("2026-12-18T12:00:00.000Z");
  const runs: { command: string; args: string[]; helper: EventEmitter }[] = [];
  const run = (command: string, args: string[]) => { const helper = new EventEmitter(); runs.push({ command, args, helper }); return helper as never; };

  killGateTree({ pid: 321, shellExited: false, startedAt: started }, { platform: "win32", run });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].command, "taskkill.exe");
  assert.deepEqual(runs[0].args, ["/PID", "321", "/T", "/F"]);
  runs[0].helper.emit("exit", 0);
  assert.equal(runs.length, 1, "a tree taskkill reached needs no sweep");
  // The shell exited or taskkill failed: fall back to direct shell kill + orphan sweep.
  const directKills: number[] = [];
  killGateTree(
    { pid: 321, shellExited: false, startedAt: started },
    { platform: "win32", run, killPid: (target) => { directKills.push(target); } },
  );
  runs[1].helper.emit("exit", 128);
  assert.deepEqual(directKills, [321], "retries direct kill on the shell when taskkill fails");
  assert.equal(runs.length, 3);
  assert.equal(runs[2].command, "powershell.exe");

  const exited = new Date("2026-12-18T12:00:01.000Z");
  killGateTree({ pid: 654, shellExited: true, startedAt: started, exitedAt: exited }, { platform: "win32", run });
  const sweep = runs.at(-1)!;
  assert.equal(sweep.command, "powershell.exe");
  const command = sweep.args.at(-1)!;
  assert.match(command, /ParentProcessId=654/u);
  assert.match(command, /ProcessId=654/u, "checks if a new process has already recycled the exited shell's pid");
  assert.match(command, /2026-12-18T12:00:00\.000Z/u, "only processes started since the test began");
  assert.match(command, /2026-12-18T12:00:01\.001Z/u, "only processes started before the shell exited (+1ms rounding)");
  assert.match(command, /taskkill\.exe \/PID \$_\.ProcessId \/T \/F/u);

  // If the shell exits while taskkill is running, the fallback must NOT call killPid on a potentially recycled PID
  // and must bound the sweep using the live exit timestamp + recycled-PID check.
  let shellHasExited = false;
  let shellExitTime: Date | undefined;
  const fallbackKills: number[] = [];
  killGateTree(
    { pid: 987, shellExited: false, startedAt: started, hasExited: () => shellHasExited, getExitedAt: () => shellExitTime },
    { platform: "win32", run, killPid: (target) => { fallbackKills.push(target); } },
  );
  const taskkillRun = runs.at(-1)!;
  shellHasExited = true;
  shellExitTime = new Date("2026-12-18T12:00:02.000Z");
  taskkillRun.helper.emit("exit", 128);
  assert.deepEqual(fallbackKills, [], "does not call killPid after the shell already exited");
  const racedSweep = runs.at(-1)!;
  assert.equal(racedSweep.command, "powershell.exe");
  const racedCmd = racedSweep.args.at(-1)!;
  assert.match(racedCmd, /if\(\$true\)/u, "enables recycled-PID check when shell exited before fallback");
  assert.match(racedCmd, /2026-12-18T12:00:02\.001Z/u, "bounds fallback sweep by live exit time");

  // If the shell is still alive when taskkill fails, fallback kills it and defers the sweep until onExit supplies the exit time.
  let notifyExit: ((at: Date) => void) | undefined;
  const deferredKills: number[] = [];
  const beforeDeferred = runs.length;
  killGateTree(
    {
      pid: 777,
      shellExited: false,
      startedAt: started,
      hasExited: () => false,
      onExit: (cb) => { notifyExit = cb; },
    },
    { platform: "win32", run, killPid: (target) => { deferredKills.push(target); } },
  );
  runs[beforeDeferred].helper.emit("exit", 128);
  assert.deepEqual(deferredKills, [777], "kills the live shell");
  assert.equal(runs.length, beforeDeferred + 1, "waits for onExit before launching PowerShell sweep");
  assert.ok(notifyExit, "registered onExit listener");
  notifyExit(new Date("2026-12-18T12:00:03.000Z"));
  assert.equal(runs.length, beforeDeferred + 2, "launches sweep once shell exit supplies its timestamp");
  const deferredCmd = runs.at(-1)!.args.at(-1)!;
  assert.match(deferredCmd, /if\(\$true\)/u, "deferred sweep enables recycled-PID check");
  assert.match(deferredCmd, /2026-12-18T12:00:03\.001Z/u, "deferred sweep uses the exact exit timestamp");
});

test("a background child that outlives the shell is killed at the timeout", async (t) => {
  const cleanups: (() => Promise<void>)[] = [];
  const cwd = await folder(t, cleanups);
  const lingering = await lingeringProcess(cwd, "lingering");
  cleanups.push(lingering.cleanup);
  // The shell starts the child in the background and exits at once; the child keeps the output pipes.
  const script = process.platform === "win32"
    ? `start /b "" "${process.execPath}" "${lingering.file}"`
    : `"${process.execPath}" "${lingering.file}" &`;
  const started = Date.now();
  const result = await runGateTest({ script, cwd, timeoutMs: 2_000 });
  const elapsed = Date.now() - started;
  assert.ok(await lingering.pid() > 0, "the background child started");
  assert.equal(result.timedOut, true);
  assert.equal(result.wouldRun, false);
  // Finishes inside the real production grace window with extra headroom for slow Windows CI runners.
  assert.ok(elapsed < (process.platform === "win32" ? 12_000 : 4_500), `answered ${elapsed} ms after starting`);
  // On saturated Windows CI runners, cold-starting PowerShell for the detached orphan sweep can outlast
  // closeGraceMs; poll up to 30s on win32 (exiting immediately once the process is gone).
  assert.equal(await lingering.gone(process.platform === "win32" ? 30_000 : 2_000), true, "the background child is gone");
});

test("a timeout kills the whole process tree and would not run the Bot", async (t) => {
  const cleanups: (() => Promise<void>)[] = [];
  const cwd = await folder(t, cleanups);
  const grandchild = await lingeringProcess(cwd, "grandchild");
  cleanups.push(grandchild.cleanup);
  const script = await nodeScript(cwd, "parent.cjs", `
    const { spawn } = require("node:child_process");
    spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(grandchild.file)}], { stdio: "inherit" });
    setInterval(() => {}, 1000);
  `);
  const started = Date.now();
  const result = await runGateTest({ script, cwd, timeoutMs: 3_000 });
  assert.equal(result.timedOut, true);
  assert.equal(result.wouldRun, false);
  assert.ok(Date.now() - started < 10_000, "answers soon after the timeout");
  assert.ok(await grandchild.pid() > 0, "the grandchild started before the timeout");
  // taskkill and process-group kills land within moments; poll briefly rather than race them.
  assert.equal(await grandchild.gone(process.platform === "win32" ? 10_000 : 2_000), true, "no orphan is left running");
});

test("an abort stops the script early and kills its tree", async (t) => {
  const cleanups: (() => Promise<void>)[] = [];
  const cwd = await folder(t, cleanups);
  const slow = await lingeringProcess(cwd, "slow");
  cleanups.push(slow.cleanup);
  const stop = new AbortController();
  const started = Date.now();
  const pending = runGateTest({ script: slow.command, cwd, timeoutMs: 20_000, signal: stop.signal });
  let pid = 0;
  for (let i = 0; i < 100; i++) {
    pid = await slow.pid().catch(() => 0);
    if (pid > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.ok(pid > 0, "the slow script started before abort");
  stop.abort();
  const result = await pending;
  assert.ok(Date.now() - started < 10_000, "stopped well before the timeout");
  assert.equal(result.timedOut, false);
  assert.equal(result.wouldRun, false);
  assert.equal(await slow.gone(process.platform === "win32" ? 10_000 : 2_000), true, "the aborted script process is gone");
});

test("a shell that can't start reports why and would not run", async (t) => {
  const cwd = path.join(await folder(t), "missing");
  const result = await runGateTest({ script: "exit 0", cwd });
  assert.equal(result.exitCode, null);
  assert.equal(result.wouldRun, false);
  assert.equal(result.timedOut, false);
  assert.ok(result.error && result.error.length > 0);
});

// ---------- the route ----------

type TestBot = Pick<Bot, "slug" | "workspaceRoot" | "environmentId" | "projectId" | "mainThreadId" | "adopted"> & { activeEnvironmentId?: string };

const botOf = (slug: string, workspaceRoot: string, patch: Partial<TestBot> = {}): TestBot => ({
  slug, workspaceRoot, environmentId: "local", projectId: "project", mainThreadId: `thread-${slug}`, adopted: false, ...patch,
});

const request = (method = "POST", contentType = "application/json") => ({ method, url: "/", headers: { "content-type": contentType }, on: () => {} }) as unknown as IncomingMessage;
const response = () => {
  const result = { status: 0, body: "", headers: {} as Record<string, string> };
  return Object.assign(result, {
    writableFinished: false,
    once() { return result; },
    off() { return result; },
    setHeader() {},
    writeHead: (status: number, headers?: Record<string, string>) => { result.status = status; Object.assign(result.headers, headers); return result; },
    end: (body: string) => { result.body = body; },
  }) as unknown as ServerResponse & { status: number; body: string; headers: Record<string, string> };
};
const url = (slug: string, routineId: string) => new URL(`/api/bots/${slug}/routines/${encodeURIComponent(routineId)}/test-gate`, "http://x");
const requireJson = (req: IncomingMessage) => {
  if (!/^application\/json\b/iu.test(String(req.headers["content-type"] ?? ""))) throw Object.assign(new Error("content-type"), { status: 415 });
};

const ok = (patch: Partial<GateTestResult> = {}): GateTestResult => ({ exitCode: 0, signal: null, timedOut: false, durationMs: 5, stdout: "", stderr: "", truncated: false, wouldRun: true, ...patch });

function routesFor({ bots, tasks, threads = [], records = {}, localId = "local", body = { script: "exit 0" }, runGate, maskOverlapBytes }: {
  bots: TestBot[];
  tasks: GateTestRoutineTask[];
  threads?: GateTestThread[];
  records?: Record<string, RoutineRecord>;
  localId?: string | null;
  body?: unknown;
  runGate?: (options: { script: string; cwd: string; signal: AbortSignal; maskOverlapBytes?: number }) => Promise<GateTestResult>;
  maskOverlapBytes?: () => number;
}) {
  const runs: { script: string; cwd: string; maskOverlapBytes?: number }[] = [];
  const routes = createRoutineGateTestRoutes({
    getBot: async (slug) => (bots.find((bot) => bot.slug === slug) ?? null) as Bot | null,
    listBots: async () => bots as Bot[],
    records: async () => records,
    listTasks: async () => tasks,
    listThreads: async () => threads,
    localEnvironmentId: async () => localId,
    readBody: async () => body,
    requireJson,
    ...(maskOverlapBytes ? { maskOverlapBytes } : {}),
    runGate: async (options) => {
      runs.push({ script: options.script, cwd: options.cwd, ...(options.maskOverlapBytes !== undefined ? { maskOverlapBytes: options.maskOverlapBytes } : {}) });
      return runGate ? runGate(options) : ok();
    },
  });
  return { routes, runs };
}

const task = (patch: Partial<GateTestRoutineTask> = {}): GateTestRoutineTask => ({ id: "task-1", projectId: "project", threadId: null, ...patch });

test("POST runs the script in the Bot's own folder and returns the verdict", async (t) => {
  const directory = await folder(t);
  const { routes, runs } = routesFor({ bots: [botOf("lab", directory)], tasks: [task()], body: { script: "  exit 0\r\n", cwd: "/etc" } });
  const res = response();
  assert.equal(await routes.handle(request(), res, url("lab", "task-1")), true);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), ok());
  assert.deepEqual(runs, [{ script: "exit 0", cwd: directory }], "trimmed script; a cwd in the body is ignored");
  assert.match(res.headers["cache-control"], /no-store/u);
});

test("POST matches T3 cwd resolution for bound threads, missing bound threads, and unbound existing_worktree", async (t) => {
  const workspaceRoot = await folder(t);
  const worktreePath = path.join(await folder(t), "wt");
  await mkdir(worktreePath);
  const strategyWorktree = path.join(await folder(t), "existing-wt");
  await mkdir(strategyWorktree);
  const bot = botOf("lab", workspaceRoot);
  const ranIn = async (patch: Partial<GateTestRoutineTask>, threads: GateTestThread[]) => {
    const { routes, runs } = routesFor({ bots: [bot], tasks: [task(patch)], threads, body: { script: "exit 0", cwd: "/etc" } });
    const res = response();
    await routes.handle(request(), res, url("lab", "task-1"));
    assert.equal(res.status, 200);
    return runs[0]?.cwd;
  };
  const bound = { threadId: "thread-wt" };
  assert.equal(await ranIn(bound, [{ id: "thread-wt", projectId: "project", worktreePath }]), worktreePath, "the bound thread's worktree");
  assert.equal(await ranIn(bound, [{ id: "thread-wt", projectId: "project", worktreePath: null }]), workspaceRoot, "a thread in the project folder");
  assert.equal(await ranIn({ threadId: null }, [{ id: "thread-wt", projectId: "project", worktreePath }]), workspaceRoot, "an unbound routine");
  assert.equal(await ranIn(bound, [{ id: "thread-wt", projectId: "other-project", worktreePath }]), workspaceRoot, "a thread in another project");
  assert.equal(await ranIn(bound, [{ id: "thread-wt", projectId: "project", worktreePath: path.join(worktreePath, "gone") }]), workspaceRoot, "a worktree that isn't on disk");
  assert.equal(await ranIn(bound, [{ id: "thread-wt", projectId: "project", worktreePath: "." }]), workspaceRoot, "a relative worktree path is ignored");

  // Unbound routine with workspaceStrategy existing_worktree uses that worktree when absolute and on disk.
  assert.equal(
    await ranIn({ threadId: null, workspaceStrategy: { type: "existing_worktree", worktreePath: strategyWorktree } }, []),
    strategyWorktree,
    "unbound existing_worktree uses strategy worktreePath",
  );
  assert.equal(
    await ranIn({ threadId: null, workspaceStrategy: { type: "existing_worktree", worktreePath: path.join(strategyWorktree, "missing") } }, []),
    workspaceRoot,
    "unbound existing_worktree falls back to Bot folder when worktree is missing on disk",
  );
  assert.equal(
    await ranIn({ threadId: null, workspaceStrategy: { type: "existing_worktree", worktreePath: "." } }, []),
    workspaceRoot,
    "unbound existing_worktree ignores relative worktreePath",
  );
  assert.equal(
    await ranIn({ threadId: null, workspaceStrategy: { type: "root", worktreePath: strategyWorktree } }, []),
    workspaceRoot,
    "non-existing_worktree strategy stays in Bot folder",
  );
  assert.equal(
    await ranIn({ threadId: "thread-wt", workspaceStrategy: { type: "existing_worktree", worktreePath: strategyWorktree } }, [{ id: "thread-wt", projectId: "project", worktreePath }]),
    worktreePath,
    "bound routine prefers its thread worktree over workspaceStrategy",
  );

  // Bound routine whose thread T3 no longer lists fails closed instead of falling back to the Bot folder.
  const missingThread = routesFor({ bots: [bot], tasks: [task(bound)], threads: [] });
  const missingThreadRes = response();
  await missingThread.routes.handle(request(), missingThreadRes, url("lab", "task-1"));
  assert.equal(missingThreadRes.status, 409, "missing bound thread fails closed");
  assert.deepEqual(JSON.parse(missingThreadRes.body), { code: "missing_thread", error: MISSING_THREAD_GATE_TEST });
  assert.equal(missingThread.runs.length, 0);

  // Dynamic maskOverlapBytes getter is forwarded to runGate.
  const withOverlap = routesFor({ bots: [bot], tasks: [task()], maskOverlapBytes: () => 4096 });
  const overlapRes = response();
  await withOverlap.routes.handle(request(), overlapRes, url("lab", "task-1"));
  assert.equal(overlapRes.status, 200);
  assert.equal(withOverlap.runs[0]?.maskOverlapBytes, 4096);

  // Two null/missing project IDs must never match as the same project.
  const noProjectBot = botOf("lab", workspaceRoot, { projectId: null as unknown as string });
  const noProj = routesFor({
    bots: [noProjectBot],
    tasks: [task({ threadId: "thread-wt", projectId: undefined })],
    threads: [{ id: "thread-wt", projectId: null, worktreePath }],
    records: { "task-1": { bot: "lab", alerts: {} } },
  });
  const noProjRes = response();
  await noProj.routes.handle(request(), noProjRes, url("lab", "task-1"));
  assert.equal(noProjRes.status, 200);
  assert.equal(noProj.runs[0]?.cwd, workspaceRoot, "null project IDs never match");

  const routes = createRoutineGateTestRoutes({
    getBot: async () => bot as Bot, listBots: async () => [bot] as Bot[], records: async () => ({}),
    listTasks: async () => [task(bound)], listThreads: async () => { throw new Error("offline"); },
    localEnvironmentId: async () => "local", readBody: async () => ({ script: "exit 0" }), requireJson,
    runGate: async () => { throw new Error("must not run"); },
  });
  const offline = response();
  await routes.handle(request(), offline, url("lab", "task-1"));
  assert.equal(offline.status, 503, "never guesses a folder when T3's thread list is unavailable");
});

test("POST end to end: exit 0 would run, exit 1 would skip", async (t) => {
  const directory = await folder(t);
  for (const [script, exitCode, wouldRun] of [["exit 0", 0, true], ["exit 1", 1, false]] as const) {
    const routes = createRoutineGateTestRoutes({
      getBot: async () => botOf("lab", directory) as Bot,
      listBots: async () => [botOf("lab", directory)] as Bot[],
      records: async () => ({}),
      listTasks: async () => [task()],
      listThreads: async () => [],
      localEnvironmentId: async () => "local",
      readBody: async () => ({ script }),
      requireJson,
    });
    const res = response();
    await routes.handle(request(), res, url("lab", "task-1"));
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body) as GateTestResult;
    assert.equal(body.exitCode, exitCode);
    assert.equal(body.wouldRun, wouldRun);
    assert.equal(body.timedOut, false);
  }
});

test("POST refuses an empty, NUL-bearing, oversized or non-text script without running it", async (t) => {
  const directory = await folder(t);
  for (const [body, pattern] of [
    [{ script: "" }, /Enter a gate script/u],
    [{ script: "  \n " }, /Enter a gate script/u],
    [{}, /Enter a gate script/u],
    [{ script: 42 }, /Enter a gate script/u],
    [{ script: "exit\u00000" }, /NUL/u],
    [{ script: "x".repeat(MAX_GATE_SCRIPT_BYTES + 1) }, /16 KB/u],
    [[], /JSON object/u],
  ] as const) {
    const { routes, runs } = routesFor({ bots: [botOf("lab", directory)], tasks: [task()], body });
    const res = response();
    await routes.handle(request(), res, url("lab", "task-1"));
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 40));
    assert.match(JSON.parse(res.body).error, pattern);
    assert.equal(runs.length, 0);
  }
});

test("POST only, JSON only, and a valid routine id", async (t) => {
  const directory = await folder(t);
  const { routes, runs } = routesFor({ bots: [botOf("lab", directory)], tasks: [task()] });
  const get = response();
  await routes.handle(request("GET"), get, url("lab", "task-1"));
  assert.equal(get.status, 405);
  assert.equal(get.headers.allow, "POST");
  const form = response();
  await routes.handle(request("POST", "application/x-www-form-urlencoded"), form, url("lab", "task-1"));
  assert.equal(form.status, 415);
  const bad = response();
  await routes.handle(request(), bad, new URL("/api/bots/lab/routines/a%20b/test-gate", "http://x"));
  assert.equal(bad.status, 400);
  assert.equal(await routes.handle(request(), response(), new URL("/api/bots/lab/routines/task-1/progress", "http://x")), false);
  assert.equal(runs.length, 0);
});

test("POST refuses an unknown Bot, a Bot on another machine and a routine this machine doesn't list", async (t) => {
  const directory = await folder(t);
  const unknown = routesFor({ bots: [botOf("lab", directory)], tasks: [task()] });
  const missingBot = response();
  await unknown.routes.handle(request(), missingBot, url("ghost", "task-1"));
  assert.equal(missingBot.status, 404);

  const remote = routesFor({ bots: [botOf("lab", directory, { environmentId: "env-mac" })], tasks: [task()], localId: "env-pc" });
  const away = response();
  await remote.routes.handle(request(), away, url("lab", "task-1"));
  assert.equal(away.status, 409);
  assert.deepEqual(JSON.parse(away.body), { code: "remote", error: REMOTE_GATE_TEST });

  const moved = routesFor({ bots: [botOf("lab", directory, { activeEnvironmentId: "env-mac" })], tasks: [task()], localId: "env-pc" });
  const movedRes = response();
  await moved.routes.handle(request(), movedRes, url("lab", "task-1"));
  assert.equal(movedRes.status, 409, "a Bot currently active on another machine");

  const here = routesFor({ bots: [botOf("lab", directory, { environmentId: "env-pc" })], tasks: [task()], localId: "env-pc" });
  const hereRes = response();
  await here.routes.handle(request(), hereRes, url("lab", "task-1"));
  assert.equal(hereRes.status, 200, "this machine named by its own id is local");

  // Another machine's routine never appears in this machine's T3 list.
  const elsewhere = routesFor({ bots: [botOf("lab", directory)], tasks: [task({ id: "task-2" })] });
  const notListed = response();
  await elsewhere.routes.handle(request(), notListed, url("lab", "task-1"));
  assert.equal(notListed.status, 404);

  for (const r of [unknown, remote, moved, elsewhere]) assert.equal(r.runs.length, 0);
});

test("POST refuses another Bot's routine and an ambiguous one", async (t) => {
  const directory = await folder(t);
  const other = await folder(t);
  const theirs = routesFor({
    bots: [botOf("lab", directory), botOf("ops", other, { projectId: "ops-project" })],
    tasks: [task({ projectId: "ops-project" })],
  });
  const res = response();
  await theirs.routes.handle(request(), res, url("lab", "task-1"));
  assert.equal(res.status, 404);
  assert.equal(theirs.runs.length, 0);

  const shared = routesFor({ bots: [botOf("lab", directory), botOf("ops", other)], tasks: [task()] });
  const ambiguous = response();
  await shared.routes.handle(request(), ambiguous, url("lab", "task-1"));
  assert.equal(ambiguous.status, 409);
  assert.deepEqual(JSON.parse(ambiguous.body), { code: "ambiguous", error: AMBIGUOUS_GATE_TEST });
  assert.equal(shared.runs.length, 0);
});

test("POST answers 409 when the Bot's folder is gone and 503 when T3's list is unavailable", async (t) => {
  const directory = await folder(t);
  const gone = routesFor({ bots: [botOf("lab", path.join(directory, "missing"))], tasks: [task()] });
  const res = response();
  await gone.routes.handle(request(), res, url("lab", "task-1"));
  assert.equal(res.status, 409);
  assert.equal(JSON.parse(res.body).code, "missing_folder");

  const routes = createRoutineGateTestRoutes({
    getBot: async () => botOf("lab", directory) as Bot, listBots: async () => [], records: async () => ({}),
    listTasks: async () => { throw new Error("offline"); }, listThreads: async () => [], localEnvironmentId: async () => "local", readBody: async () => ({ script: "exit 0" }), requireJson,
  });
  const offline = response();
  await routes.handle(request(), offline, url("lab", "task-1"));
  assert.equal(offline.status, 503);
});

test("POST stops the script when the client goes away", async (t) => {
  const directory = await folder(t);
  let seen: AbortSignal | undefined;
  const { routes } = routesFor({
    bots: [botOf("lab", directory)], tasks: [task()],
    runGate: (options) => new Promise((resolve) => {
      seen = options.signal;
      options.signal.addEventListener("abort", () => resolve(ok({ exitCode: null, wouldRun: false })), { once: true });
    }),
  });
  const listeners: (() => void)[] = [];
  const res = Object.assign(response(), { once: (_event: string, listener: () => void) => { listeners.push(listener); } });
  const pending = routes.handle(request(), res, url("lab", "task-1"));
  // The route checks the Bot's folder on disk before it runs anything.
  for (let i = 0; i < 100 && !seen; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(seen?.aborted, false);
  for (const listener of listeners) listener();
  await pending;
  assert.equal(seen?.aborted, true);
});

test("POST never starts the script when the client went away during a lookup", async (t) => {
  const directory = await folder(t);
  let release!: () => void;
  const listing = new Promise<void>((resolve) => { release = resolve; });
  let asked = false;
  const runs: string[] = [];
  const routes = createRoutineGateTestRoutes({
    getBot: async () => botOf("lab", directory) as Bot, listBots: async () => [botOf("lab", directory)] as Bot[], records: async () => ({}),
    listTasks: async () => { asked = true; await listing; return [task()]; },
    listThreads: async () => [],
    localEnvironmentId: async () => "local", readBody: async () => ({ script: "exit 0" }), requireJson,
    runGate: async (options) => { runs.push(options.script); return ok(); },
  });
  const listeners: (() => void)[] = [];
  const res = Object.assign(response(), { once: (_event: string, listener: () => void) => { listeners.push(listener); } });
  const pending = routes.handle(request(), res, url("lab", "task-1"));
  for (let i = 0; i < 100 && !asked; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(asked, true, "the route is waiting on T3's routine list");
  assert.ok(listeners.length > 0, "and already watching the response");
  for (const listener of listeners) listener();
  release();
  assert.equal(await pending, true);
  assert.deepEqual(runs, [], "nothing ran for an editor that is gone");
  assert.notEqual(res.status, 200);

  // The slot is free: the next request runs.
  const next = response();
  await routes.handle(request(), next, url("lab", "task-1"));
  assert.equal(next.status, 200);
  assert.equal(runs.length, 1);
});

test("POST runs one test per Bot at a time", async (t) => {
  const directory = await folder(t);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { routes, runs } = routesFor({ bots: [botOf("lab", directory)], tasks: [task()], runGate: async () => { await gate; return ok(); } });
  const first = response();
  const pending = routes.handle(request(), first, url("lab", "task-1"));
  for (let i = 0; i < 100 && !runs.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(runs.length, 1, "the first test is running");
  const second = response();
  await routes.handle(request(), second, url("lab", "task-1"));
  assert.equal(second.status, 429);
  assert.deepEqual(JSON.parse(second.body), { code: "busy", error: BUSY_GATE_TEST });
  release();
  await pending;
  assert.equal(first.status, 200);
  const third = response();
  await routes.handle(request(), third, url("lab", "task-1"));
  assert.equal(third.status, 200, "free again once the first finished");
  assert.equal(runs.length, 2);
});
