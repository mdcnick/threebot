// Runs a routine's gate script once, on request from the editor's Test gate button, the way T3 runs it
// before a timed run: `/bin/sh -c <script>` (`cmd.exe /d /s /c <script>` on Windows) in a folder the
// gateway chose, never one the request named. It answers with the gate's verdict and a capped copy of
// what the script printed.
//
// Hygiene: the script gets no stdin, at most GATE_TEST_TIMEOUT_SECONDS (best-effort process-tree
// cleanup past that: POSIX process group kill, Windows taskkill /T plus a direct-orphan sweep and
// bounded grace timer; see killGateTree), GATE_TEST_OUTPUT_BYTES of each stream, and this gateway's
// environment without the gateway's own credentials.
import { spawn, type ChildProcess } from "node:child_process";
import { GATE_TEST_OUTPUT_BYTES, GATE_TEST_TIMEOUT_SECONDS, type GateTestResult } from "../shared/routine-advanced.mts";

/** The gateway's own credentials and config prefixes, matching server/mcp-verify.mts plus EXECUTOR_*. */
const GATEWAY_SECRET = /^(T3_|THREEBOT_|BOT_|EXECUTOR_|VAULT_|CF_ACCESS_|VAPID_)/iu;

/** Minimum tail bytes buffered past `maxBytes` so a secret straddling the cap is masked before cutting. */
const MASK_OVERLAP_BYTES = 1024;
/** Upper bound on tail overlap so even multi-KB PEM secrets are masked without unbounded buffering. */
const MAX_MASK_OVERLAP_BYTES = 64 * 1024;

/** The environment a test run gets: this process's, minus the gateway's credentials. */
export function gateTestEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => value !== undefined && !GATEWAY_SECRET.test(key)));
}

/** The shell and its arguments for a script, matching T3's gate runner. */
export function gateShell(script: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env) {
  // Node's own `shell: true` on Windows: cmd.exe /d /s /c "<script>", passed verbatim so /s strips just
  // the outer quotes and the script reaches cmd.exe as written.
  if (platform === "win32") return { command: env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${script}"`], verbatim: true };
  return { command: "/bin/sh", args: ["-c", script], verbatim: false };
}

/**
 * `bytes` without a multibyte UTF-8 character the cap cut short at its end, so the kept text never ends
 * in U+FFFD. A complete character, or bytes that were never valid UTF-8, are left as they are.
 */
export function trimPartialUtf8(bytes: Buffer): Buffer {
  // A character is at most 4 bytes: its lead byte is within the last 4.
  for (let back = 1; back <= Math.min(4, bytes.length); back++) {
    const byte = bytes[bytes.length - back];
    if ((byte & 0xc0) === 0x80) continue; // a continuation byte: keep looking for the lead
    const length = byte < 0x80 ? 1 : (byte & 0xe0) === 0xc0 ? 2 : (byte & 0xf0) === 0xe0 ? 3 : (byte & 0xf8) === 0xf0 ? 4 : 1;
    return length > back ? bytes.subarray(0, bytes.length - back) : bytes;
  }
  return bytes;
}

/** Keeps up to `limit + overlapBytes` of a stream, masks secrets, then cuts cleanly at `limit`. */
function capped(limit: number, overlapBytes = MASK_OVERLAP_BYTES) {
  const overlap = Number.isFinite(overlapBytes)
    ? Math.max(MASK_OVERLAP_BYTES, Math.min(MAX_MASK_OVERLAP_BYTES, Math.ceil(overlapBytes)))
    : MASK_OVERLAP_BYTES;
  const bufferLimit = limit + overlap;
  const chunks: Buffer[] = [];
  let kept = 0;
  let overflowed = false;
  return {
    push(chunk: Buffer) {
      if (kept >= bufferLimit) { if (chunk.length) overflowed = true; return; }
      const part = chunk.length > bufferLimit - kept ? chunk.subarray(0, bufferLimit - kept) : chunk;
      if (part.length < chunk.length) overflowed = true;
      chunks.push(part);
      kept += part.length;
    },
    finish(maskText: (text: string) => string): { text: string; truncated: boolean } {
      const raw = Buffer.concat(chunks);
      const decoded = (overflowed ? trimPartialUtf8(raw) : raw).toString("utf8");
      const masked = maskText(decoded);
      const bytes = Buffer.from(masked, "utf8");
      if (bytes.length <= limit) return { text: masked, truncated: overflowed };
      // A multibyte character cut at the cap is dropped whole rather than decoded as U+FFFD.
      return { text: trimPartialUtf8(bytes.subarray(0, limit)).toString("utf8"), truncated: true };
    },
  };
}

/** How a test kills what its shell started. Injected by tests. */
export type GateTreeKill = (target: {
  pid: number;
  shellExited: boolean;
  startedAt: Date;
  exitedAt?: Date;
  hasExited?: () => boolean;
  getExitedAt?: () => Date | undefined;
  onExit?: (callback: (at: Date) => void) => void;
}) => void;

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ESRCH";

/**
 * Kills everything a test's shell started, whether or not the shell itself is still running.
 *
 * POSIX: the shell was spawned detached, so it leads a process group that its descendants stay in
 * after it exits. Killing the group (`-pid`) reaches a background child that outlived the shell and
 * still holds the output pipes. A group that is already gone (ESRCH) is fine.
 *
 * Windows: `taskkill /T` walks the tree from the shell, which works only while cmd.exe is alive. Once
 * it has exited (or taskkill fails for any reason), the processes it started itself (`start /b ...`)
 * still carry its pid as their parent pid, so they are found by that and by having started after the
 * test did (a recycled pid's older processes never match), and each is killed with its own tree.
 * Windows keeps no link past a parent that has exited, so a detached grandchild whose own parent has
 * also exited can't be traced back to the test: it is left to finish, and runGateTest's grace timer
 * still answers and drops the pipes, so the editor never waits on it.
 */
export function killGateTree(
  { pid, shellExited, startedAt, exitedAt, hasExited, getExitedAt, onExit }: {
    pid: number;
    shellExited: boolean;
    startedAt: Date;
    exitedAt?: Date;
    hasExited?: () => boolean;
    getExitedAt?: () => Date | undefined;
    onExit?: (callback: (at: Date) => void) => void;
  },
  {
    platform = process.platform,
    killPid = process.kill,
    run = (command: string, args: string[]) => {
      const helper = spawn(command, args, { stdio: "ignore", windowsHide: true });
      helper.unref();
      return helper;
    },
  }: {
    platform?: NodeJS.Platform;
    killPid?: (pid: number, signal?: NodeJS.Signals | number) => boolean | void;
    run?: (command: string, args: string[]) => Pick<ChildProcess, "once">;
  } = {},
): void {
  if (platform !== "win32") {
    try { killPid(-pid, "SIGKILL"); } catch (error) {
      if (isMissing(error)) return;
      // Not a group leader after all (a spawn stub, a failed setsid): kill the shell itself.
      try { killPid(pid, "SIGKILL"); } catch { /* already gone */ }
    }
    return;
  }
  const sweep = (exited: boolean, boundExitedAt: Date | undefined) => {
    // Every orphan of the shell started between the test's start and the shell's exit, each with its own tree.
    // On Windows libuv holds the shell's process handle until right before emitting "exit", so the kernel
    // cannot recycle `pid` before `boundExitedAt`. Capping CreationDate at `boundExitedAt + 1 ms` (only the
    // sub-millisecond rounding margin between Date.now() and WMI's microsecond CreationDate) and strictly
    // before any live process that has already recycled `pid` prevents killing unrelated processes' children.
    // Uses [wmisearcher] directly instead of Get-CimInstance so PowerShell skips loading CimCmdlets,
    // and parses WMI's DMTF timestamp directly as UTC minus its signed minute offset (DST-safe).
    const since = startedAt.toISOString();
    const until = boundExitedAt ? new Date(boundExitedAt.getTime() + 1).toISOString() : "";
    const command = `$inv=[Globalization.CultureInfo]::InvariantCulture; `
      + `$utc=[Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal; `
      + `$parse={param($d) if($d -match '^(\\d{14}\\.\\d{6})([+-]\\d{3})$'){[datetime]::ParseExact($Matches[1],'yyyyMMddHHmmss.ffffff',$inv,$utc).AddMinutes(-[int]$Matches[2])}}; `
      + `$since=[datetime]::Parse('${since}',$inv,[Globalization.DateTimeStyles]::RoundtripKind); `
      + `$until=${until ? `[datetime]::Parse('${until}',$inv,[Globalization.DateTimeStyles]::RoundtripKind)` : "$null"}; `
      + `$reusedAt=$null; `
      + `if(${exited ? "$true" : "$false"}){$p=([wmisearcher]'SELECT CreationDate FROM Win32_Process WHERE ProcessId=${pid}').Get()|Select-Object -First 1; if($p){$reusedAt=& $parse $p.CreationDate}}; `
      + `([wmisearcher]'SELECT ProcessId,CreationDate FROM Win32_Process WHERE ParentProcessId=${pid}').Get() `
      + `| Where-Object { $t=& $parse $_.CreationDate; $t -and $t -ge $since -and (-not $until -or $t -le $until) -and (-not $reusedAt -or $t -lt $reusedAt) } `
      + `| ForEach-Object { taskkill.exe /PID $_.ProcessId /T /F | Out-Null }`;
    try {
      run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command]).once("error", () => {});
    } catch { /* nothing more to try: the grace timer answers */ }
  };
  if (shellExited) return sweep(true, getExitedAt?.() ?? exitedAt);
  const fallback = () => {
    // Re-check live exit state: if the shell exited while taskkill was running, never call killPid()
    // on a potentially recycled PID, and always bound the orphan sweep with exited=true + an exit timestamp.
    const nowExited = Boolean(hasExited?.());
    if (nowExited) return sweep(true, getExitedAt?.() ?? exitedAt ?? new Date());
    try { killPid(pid, "SIGKILL"); } catch { /* already gone */ }
    if (!onExit) return sweep(true, getExitedAt?.() ?? exitedAt ?? new Date());
    // Wait briefly for the shell's exit event so sweep() gets the exact exitedAt timestamp + recycled-PID check.
    let swept = false;
    const go = (at: Date) => {
      if (swept) return;
      swept = true;
      clearTimeout(bound);
      sweep(true, at);
    };
    const bound = setTimeout(() => go(getExitedAt?.() ?? new Date()), 500);
    bound.unref?.();
    onExit(go);
  };
  try {
    const killer = run("taskkill.exe", ["/PID", String(pid), "/T", "/F"]);
    killer.once("error", fallback);
    // taskkill failed (missing binary, or the shell exited right before it ran): kill the shell if still alive and sweep its orphans.
    killer.once("exit", (code: number | null) => { if (code !== 0) fallback(); });
  } catch { fallback(); }
}

export type GateTestOptions = {
  script: string;
  cwd: string;
  timeoutMs?: number;
  maxBytes?: number;
  env?: NodeJS.ProcessEnv;
  /** Hides known secrets in what the script printed before it leaves the gateway. */
  maskText?: (text: string) => string;
  /** Extra tail bytes buffered past `maxBytes` before masking (clamped between 1 KB and 64 KB). */
  maskOverlapBytes?: number;
  /** Stops the run early (the editor that asked went away); the process tree is killed as on a timeout. */
  signal?: AbortSignal;
  /** After a kill, how long to wait for the streams to close before answering anyway. */
  closeGraceMs?: number;
  platform?: NodeJS.Platform;
  spawnImpl?: typeof spawn;
  killTree?: GateTreeKill;
  now?: () => number;
};

export function runGateTest({
  script,
  cwd,
  timeoutMs = GATE_TEST_TIMEOUT_SECONDS * 1000,
  maxBytes = GATE_TEST_OUTPUT_BYTES,
  env = gateTestEnv(),
  maskText = (text) => text,
  maskOverlapBytes = MASK_OVERLAP_BYTES,
  signal,
  platform = process.platform,
  closeGraceMs = platform === "win32" ? 5_000 : 2_000,
  spawnImpl = spawn,
  killTree = (target) => killGateTree(target, { platform }),
  now = () => performance.now(),
}: GateTestOptions): Promise<GateTestResult> {
  const started = now();
  // A little before the shell starts, so Windows' orphan sweep matches everything it started.
  const startedAt = new Date(Date.now() - 1_000);
  const shell = gateShell(script, platform, env);
  const stdout = capped(maxBytes, maskOverlapBytes);
  const stderr = capped(maxBytes, maskOverlapBytes);
  return new Promise((resolve) => {
    let child: ChildProcess;
    let timedOut = false;
    let aborted = false;
    let finished = false;
    let killTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    const finish = (exitCode: number | null, signal: string | null, error?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(killTimer);
      clearTimeout(graceTimer);
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      const out = stdout.finish(maskText);
      const err = stderr.finish(maskText);
      const result: GateTestResult = {
        exitCode,
        signal,
        timedOut,
        durationMs: Math.max(0, Math.round(now() - started)),
        stdout: out.text,
        stderr: err.text,
        truncated: out.truncated || err.truncated,
        wouldRun: exitCode === 0 && !timedOut && !aborted && !error,
      };
      resolve(error ? { ...result, error } : result);
    };
    try {
      child = spawnImpl(shell.command, shell.args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: shell.verbatim,
        // On POSIX the shell leads its own process group, so a timeout can kill everything it started.
        detached: platform !== "win32",
      });
    } catch (error) {
      finish(null, null, (error as Error).message || "The shell could not start.");
      return;
    }
    let shellExitedAt: Date | undefined;
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", (error) => finish(null, null, error.message || "The shell could not start."));
    child.once("exit", () => { shellExitedAt = new Date(); });
    // "close" waits for every process holding the pipes, so a background child it left is counted too.
    child.once("close", (code, exitSignal) => finish(code, exitSignal));
    const kill = () => {
      if (finished || graceTimer) return;
      clearTimeout(killTimer);
      // Even when the shell has already exited: a background child it left can still hold the pipes.
      if (child.pid !== undefined) {
        const hasExited = () => child.exitCode !== null || child.signalCode !== null;
        const onExit = (callback: (at: Date) => void) => {
          if (shellExitedAt) callback(shellExitedAt);
          else child.once("exit", () => callback(shellExitedAt ?? new Date()));
        };
        try {
          killTree({
            pid: child.pid,
            shellExited: hasExited(),
            startedAt,
            exitedAt: shellExitedAt,
            hasExited,
            getExitedAt: () => shellExitedAt,
            onExit,
          });
        } catch { /* the grace timer answers */ }
      }
      // A grandchild that escaped the tree could hold the pipes open forever: answer anyway.
      graceTimer = setTimeout(() => finish(child.exitCode, child.signalCode), closeGraceMs);
    };
    killTimer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const onAbort = () => { aborted = true; kill(); };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}
