// OpenCode Go's allowance (5-hour, weekly and monthly) lives in the local OpenCode server, not in
// T3: `GET /api/experimental/usage/limits` returns it once the OpenCode Console workspace is signed
// in on this machine. Read it through the opencode CLI so no credential is touched here, and fold
// it into the provider rows the Usage dashboard already parses (like hub accounts).
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { isProviderConfig } from "../shared/usage.mts";

const execFileAsync = promisify(execFile);

/** The CLI request the reader makes; the server answers `{ location, data }`. */
export const OPENCODE_LIMITS_ARGS = ["api", "GET", "/api/experimental/usage/limits"] as const;
/** A dashboard read is cached this long: the meter moves slowly and the CLI costs a process. */
export const OPENCODE_LIMITS_CACHE_MS = 60_000;

/** The `opencode` CLI on PATH: `opencode.exe` or an npm shim on Windows, `opencode` everywhere else. */
export function findOpencode(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const names = platform === "win32" ? ["opencode.exe", "opencode.cmd", "opencode.bat", "opencode"] : ["opencode"];
  for (const entry of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
    const dir = entry.trim().replace(/^"|"$/g, "");
    if (!dir) continue;
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        if (statSync(file).isFile()) return file;
      } catch {
        // Not in this folder; keep looking.
      }
    }
  }
  return null;
}

/**
 * How to start the `opencode` CLI. Windows starts .cmd/.bat shims (what `npm install -g` leaves)
 * only through cmd.exe; the arguments stay a quoted array, never a shell string.
 */
export function opencodeCommand(
  args: string[],
  { env = process.env, platform = process.platform }: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  const bin = findOpencode(env, platform) ?? "opencode";
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(bin)) {
    const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
    // cmd.exe strips the outer pair it sees when the line starts with a quote, so the line carries one.
    return {
      command: env.ComSpec || env.COMSPEC || "cmd.exe",
      args: ["/d", "/s", "/c", `"${[bin, ...args].map(quote).join(" ")}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command: bin, args };
}

/** Run the CLI through the resolved command, so a Windows .cmd shim is reachable. */
function execOpencode(args: string[], options: { timeout: number; maxBuffer: number }) {
  const { command, args: argv, windowsVerbatimArguments } = opencodeCommand(args);
  return execFileAsync(command, argv, { ...options, windowsHide: true, windowsVerbatimArguments });
}


/** Run a command and resolve its stdout. Injected in tests; the default runs the opencode CLI. */
export type LimitsRunner = () => Promise<string>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const clampPercent = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(Math.min(100, Math.max(0, value)) * 100) / 100 : null;

const isoFromMs = (value: unknown): string | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : null;

const httpsUrl = (value: unknown): string | null => {
  if (typeof value !== "string" || !value.trim()) return null;
  try { return new URL(value.trim()).protocol === "https:" ? value.trim() : null; } catch { return null; }
};

/** The three allowance meters as dashboard windows; empty when nothing is signed in or reported. */
export function opencodeUsageRow(payload: unknown, checkedAt: string = new Date().toISOString()): Record<string, unknown> | null {
  const root = isRecord(payload) && isRecord(payload.data) ? payload.data : payload;
  if (!isRecord(root) || !isRecord(root.go)) return null;
  const go = root.go;
  const windows: Record<string, unknown>[] = [];
  for (const [id, label, kind] of [
    ["rolling", "5-hour", "session"],
    ["weekly", "Weekly", "weekly"],
    ["monthly", "Monthly", "monthly"],
  ] as const) {
    const meter = go[id];
    if (!isRecord(meter)) continue;
    const usedPercent = clampPercent(meter.percent);
    if (usedPercent === null) continue;
    windows.push({ id, label, kind, usedPercent, resetsAt: isoFromMs(meter.resetsAt) });
  }
  if (!windows.length) return null;
  const workspace = isRecord(root.workspace) ? root.workspace : null;
  const externalUrl = httpsUrl(workspace?.usageURL);
  return {
    // The same instance id as T3's OpenCode provider, so the dashboard merges them into one card.
    instanceId: "opencode",
    driver: "opencode",
    displayName: "OpenCode Go",
    // T3 has no reset button for this allowance; the Console page is the way to spend or check it.
    resetCreditReadOnly: true,
    usageLimits: {
      checkedAt,
      windows,
      ...(externalUrl ? { externalUsage: { url: externalUrl } } : {}),
    },
  };
}

/**
 * Add the OpenCode Go row to T3's provider config. An existing OpenCode provider (by instance id or
 * driver) takes the limits unless it already reports windows of its own; otherwise the row is added.
 * Anything that is not a config comes back as it is: adding the row would make a failed read look good.
 */
export function mergeOpencodeLimits(
  config: Record<string, unknown> | null,
  row: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!row || !isProviderConfig(config)) return config;
  const providers = [...config.providers];
  const isOpencode = (entry: unknown) => isRecord(entry) &&
    (entry.instanceId === "opencode" || entry.driver === "opencode");
  const index = providers.findIndex(isOpencode);
  if (index < 0) return { ...config, providers: [...providers, row] };
  const existing = providers[index];
  if (!isRecord(existing)) return config;
  const limits = isRecord(existing.usageLimits) ? existing.usageLimits : null;
  // T3's own windows win: this row only fills the gap it leaves.
  if (limits && Array.isArray(limits.windows) && limits.windows.length > 0) return config;
  providers[index] = {
    ...existing,
    displayName: typeof existing.displayName === "string" && existing.displayName.trim() ? existing.displayName : row.displayName,
    usageLimits: row.usageLimits,
    ...(existing.resetCreditReadOnly === undefined ? { resetCreditReadOnly: true } : {}),
  };
  return { ...config, providers };
}

/**
 * A cached reader for the OpenCode Go row. Never throws: without the CLI, a running OpenCode
 * server or a Console sign-in it resolves to null and the dashboard stays as it was. Concurrent
 * reads share one CLI run, and a slow run is waited on for at most `timeoutMs` (the caller's
 * answer stays intact) while it finishes in the background and fills the cache.
 */
export function createOpencodeLimitsReader({
  runner,
  cacheMs = OPENCODE_LIMITS_CACHE_MS,
  timeoutMs = 2_000,
  now = Date.now,
}: {
  runner?: LimitsRunner;
  cacheMs?: number;
  timeoutMs?: number;
  now?: () => number;
} = {}): () => Promise<Record<string, unknown> | null> {
  const run: LimitsRunner = runner ?? (async () => {
    // Only ask a service that is already running: `opencode api` would otherwise start one.
    const status = await execOpencode(["service", "status"], { timeout: 5_000, maxBuffer: 1 << 16 });
    if (!/^https?:\/\//m.test(status.stdout)) return "";
    const { stdout } = await execOpencode([...OPENCODE_LIMITS_ARGS], { timeout: 15_000, maxBuffer: 1 << 20 });
    return stdout;
  });
  let cached: { at: number; row: Record<string, unknown> | null } | null = null;
  let pending: Promise<Record<string, unknown> | null> | null = null;
  const read = async (): Promise<Record<string, unknown> | null> => {
    let row: Record<string, unknown> | null = null;
    try {
      const output = await run();
      const start = output.indexOf("{");
      row = opencodeUsageRow(start < 0 ? null : JSON.parse(output.slice(start)));
    } catch {
      // No CLI, no server, not signed in, or unreadable output: nothing to show.
      row = null;
    }
    cached = { at: now(), row };
    return row;
  };
  return async () => {
    const at = now();
    if (cached && at - cached.at < cacheMs) return cached.row;
    // One run at a time: a second read joins the one in flight instead of spawning another CLI.
    pending ??= read().finally(() => { pending = null; });
    if (timeoutMs <= 0) return pending;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The timer stays ref'd on purpose: with an unref'd one, Node 22 drains the loop and cancels
    // a pending test before the bound fires. The finally clears it, so it never outlives the race.
    const bounded = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
    try {
      return await Promise.race([pending, bounded]);
    } finally {
      clearTimeout(timer);
    }
  };
}
