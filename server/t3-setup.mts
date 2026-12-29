// On-demand T3 Code discovery, headless installation, service startup, and token issuance.
// Reuses T3 Code's official standalone installer (https://t3.codes/install.sh | install.ps1),
// which unpacks into ~/.t3/runtime/versions/<version> with no Node/npm dependency.
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { promises as fs } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { run } from "./release.mts";

export const T3_INSTALL_SH_URL = "https://t3.codes/install.sh";
export const T3_INSTALL_PS1_URL = "https://t3.codes/install.ps1";
/** A stalled installer download must not leave setup "running" forever. */
export const T3_INSTALL_TIMEOUT_MS = 5 * 60_000;

export type T3ProbeResult =
  | { reachable: true; environmentId: string | null; label: string | null; version: string | null }
  | { reachable: false; environmentId: null; label: null; version: null };

export type T3SetupStep = "checking" | "installing" | "starting" | "token" | "ready";

export type T3SetupDeps = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (file: string) => boolean;
  fetchImpl?: typeof fetch;
  runImpl?: typeof run;
  sleep?: (ms: number) => Promise<void>;
  /** Override for tests or mirrors. */
  installScriptUrl?: string;
  installTimeoutMs?: number;
  /** Starts `t3 serve` detached when the background service can't be installed (containers, no user systemd). */
  spawnDetached?: (command: string, args: string[], options: { env: NodeJS.ProcessEnv; logFile: string }) => void;
  /** How long to wait for T3 to answer after starting it. */
  startWaitMs?: number;
  /** Where a detached `t3 serve` writes its output. */
  serveLogFile?: string;
  /** True when this machine has no graphical desktop (headless Linux, SSH-only VPS, containers). */
  headless?: boolean;
};

/** True on Linux without a display server: a VPS, container or SSH-only box where nobody can click through a desktop sign-in. */
export function isHeadless({ platform = process.platform, env = process.env }: Pick<T3SetupDeps, "platform" | "env"> = {}): boolean {
  return platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

export type T3ProviderSummary = {
  instanceId?: unknown;
  enabled?: unknown;
  status?: unknown;
  models?: Array<{ slug?: unknown; isDefault?: unknown }>;
};

export type ModelSelection = {
  instanceId: string;
  model: string;
  options?: Array<{ id: string; value: string | boolean }>;
};

const PREFERRED_MODELS: ModelSelection[] = [
  { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "effort", value: "medium" }] },
  { instanceId: "codex", model: "gpt-6.1-sol" },
];

/** Pick a working model from T3's configured providers, preferring Opus 5.5, then Sol, then the first ready provider. */
export function pickReadyModel(providers: readonly T3ProviderSummary[] | null | undefined): ModelSelection | null {
  if (!Array.isArray(providers) || providers.length === 0) return null;
  const ready = providers.filter(
    (provider): provider is { instanceId: string; enabled: true; status: "ready"; models: Array<{ slug?: unknown; isDefault?: unknown }> } =>
      Boolean(provider)
      && typeof provider.instanceId === "string"
      && provider.instanceId.length > 0
      && provider.enabled === true
      && provider.status === "ready"
      && Array.isArray(provider.models)
      && provider.models.some((model: { slug?: unknown } | null | undefined) => typeof model?.slug === "string" && model.slug.length > 0),
  );
  if (ready.length === 0) return null;
  for (const preferred of PREFERRED_MODELS) {
    const match = ready.find((provider) =>
      provider.instanceId === preferred.instanceId
      && provider.models.some((model) => model?.slug === preferred.model),
    );
    if (match) return preferred;
  }
  const first = ready[0];
  const validModels = first.models.filter((model): model is { slug: string; isDefault?: unknown } => typeof model?.slug === "string" && model.slug.length > 0);
  const chosen = validModels.find((model) => model.isDefault === true) ?? validModels[0];
  return chosen ? { instanceId: first.instanceId, model: chosen.slug } : null;
}

/** True when t3Url points at this machine (loopback), where local install and service start make sense. */
export function isLoopbackT3Url(t3Url: string): boolean {
  try {
    const parsed = new URL(t3Url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/**
 * Locate the `t3` CLI: `THREEBOT_T3_BIN` when it names a file, then PATH, T3 Desktop's ~/.t3/bin, the
 * standalone installer's ~/.local/bin, and where npm and Homebrew put global commands. Those last ones
 * matter when Threebot runs from a launcher or service whose PATH is shorter than the user's shell's.
 */
export function findT3({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  exists = existsSync,
}: Pick<T3SetupDeps, "platform" | "env" | "home" | "exists"> = {}): string | null {
  const names = platform === "win32" ? ["t3.cmd", "t3.exe", "t3.ps1", "t3"] : ["t3"];
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const override = env.THREEBOT_T3_BIN?.trim();
  // A script override (a dev checkout's bin.mjs) needs `node` in front; only profile-t3-manager starts those.
  if (override && pathApi.isAbsolute(override) && !/\.(?:mjs|cjs|js|mts)$/i.test(override)) {
    try {
      if (exists(override)) return override;
    } catch {
      // An unreadable override falls through to the usual places.
    }
  }
  const delimiter = platform === "win32" ? ";" : ":";
  const pathDirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
  const globalDirs = platform === "win32"
    ? (env.APPDATA ? [pathApi.join(env.APPDATA, "npm")] : [])
    : [...(platform === "darwin" ? ["/opt/homebrew/bin"] : []), "/usr/local/bin"];
  const fallbackDirs = [
    ...(env.T3CODE_INSTALL_BIN_DIR ? [env.T3CODE_INSTALL_BIN_DIR] : []),
    pathApi.join(env.T3CODE_HOME || pathApi.join(home, ".t3"), "bin"),
    pathApi.join(home, ".local", "bin"),
    ...globalDirs,
  ];
  const seen = new Set<string>();
  for (const dir of [...pathDirs, ...fallbackDirs]) {
    const key = platform === "win32" ? dir.toLowerCase() : dir;
    if (!dir || seen.has(key)) continue;
    seen.add(key);
    for (const name of names) {
      const candidate = pathApi.join(dir, name);
      try {
        if (exists(candidate)) return candidate;
      } catch {
        // Sandboxed or restricted PATH directories must not break discovery.
      }
    }
  }
  return null;
}

/** Check whether a T3 Code server answers at `t3Url` (unauthenticated discovery endpoint). */
export async function probeT3(
  t3Url: string,
  { fetchImpl = fetch, timeoutMs = 3_000 }: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<T3ProbeResult> {
  const base = t3Url.replace(/\/$/, "");
  try {
    const res = await fetchImpl(`${base}/.well-known/t3/environment`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { reachable: false, environmentId: null, label: null, version: null };
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return {
      reachable: true,
      environmentId: typeof body?.environmentId === "string" ? body.environmentId : null,
      label: typeof body?.label === "string" ? body.label : null,
      version: typeof body?.serverVersion === "string" ? body.serverVersion : null,
    };
  } catch {
    return { reachable: false, environmentId: null, label: null, version: null };
  }
}

/** A `t3 --version` answer ("t3 v0.1.17-nightly.20261216.6339") as a bare version, or null. */
export function parseT3CliVersion(output: string): string | null {
  const match = /(?:^|\s)v?(\d{1,4}\.\d{1,4}\.\d{1,6}(?:[-+][0-9A-Za-z.-]{1,48})?)(?=\s|$)/.exec(output.trim());
  return match ? match[1] : null;
}

/**
 * The installed CLI's version, read without T3 Code running (`t3 --version`), or null. Lets Threebot tell
 * "installed but stopped" from "not installed" when the server doesn't answer.
 */
export async function readT3CliVersion(
  t3Path: string,
  { runImpl = run, env = process.env, timeoutMs = 5_000 }: Pick<T3SetupDeps, "runImpl" | "env"> & { timeoutMs?: number } = {},
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const output = await runImpl(t3Path, ["--version"], { env: { ...env, NO_COLOR: "1", TERM: "dumb" }, signal: controller.signal, killSignal: "SIGKILL" });
    return parseT3CliVersion(output);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export type T3TokenCheck = "accepted" | "rejected" | "unreachable";

/**
 * Whether T3 Code at `t3Url` accepts Threebot's saved session token. A token T3 no longer knows (T3 was
 * reinstalled, its auth data reset, the session revoked or expired) answers 401/403: the server is running
 * but Threebot can't use it until a new token is issued. Anything else that fails is "unreachable".
 */
export async function checkT3Token(
  t3Url: string,
  token: string,
  { fetchImpl = fetch, timeoutMs = 3_000 }: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<T3TokenCheck> {
  if (!token.trim()) return "rejected";
  const base = t3Url.replace(/\/$/, "");
  try {
    // The same call every Threebot connection starts with; it mints a one-off ticket and changes nothing else.
    const res = await fetchImpl(`${base}/api/auth/websocket-ticket/rpc`, {
      method: "POST",
      headers: { authorization: `Bearer ${token.trim()}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel().catch(() => {});
    if (res.ok) return "accepted";
    return res.status === 401 || res.status === 403 ? "rejected" : "unreachable";
  } catch {
    return "unreachable";
  }
}

/**
 * Where the local T3 Code connection stands, most actionable first:
 * - `needs-setup`: Threebot has no T3 token yet (the first-run setup screen covers it)
 * - `not-installed`: a token exists but no `t3` here and nothing answers
 * - `not-running`: `t3` is installed (or was) but its server doesn't answer
 * - `token-rejected`: T3 Code runs but no longer accepts Threebot's token
 * - `ready`: connected
 * `remote-only` installs use T3 Code on other machines and have nothing to fix here.
 */
export type T3Health = "ready" | "needs-setup" | "not-installed" | "not-running" | "token-rejected" | "remote-only";

export function t3HealthOf({ remoteOnly, hasToken, installed, reachable, token }: {
  remoteOnly: boolean; hasToken: boolean; installed: boolean; reachable: boolean; token: T3TokenCheck | null;
}): T3Health {
  if (remoteOnly) return "remote-only";
  if (!hasToken) return "needs-setup";
  if (!reachable) return installed ? "not-running" : "not-installed";
  return token === "rejected" ? "token-rejected" : "ready";
}

/** Download and run T3 Code's official standalone CLI installer, returning the installed `t3` binary path. */
export async function installT3(deps: T3SetupDeps = {}): Promise<string> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const home = deps.home ?? homedir();
  const exists = deps.exists ?? existsSync;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const runImpl = deps.runImpl ?? run;

  const scriptUrl = deps.installScriptUrl ?? (platform === "win32" ? T3_INSTALL_PS1_URL : T3_INSTALL_SH_URL);
  const res = await fetchImpl(scriptUrl, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Couldn't download the T3 Code installer (HTTP ${res.status}).`);
  const script = await res.text();
  if (!script.trim()) throw new Error("The T3 Code installer download was empty.");

  const dir = await fs.mkdtemp(path.join(tmpdir(), "threebot-t3-install-"));
  const file = path.join(dir, platform === "win32" ? "install-t3.ps1" : "install-t3.sh");
  const childEnv: NodeJS.ProcessEnv = { ...env, NO_COLOR: "1", TERM: "dumb" };
  const timeoutMs = deps.installTimeoutMs ?? T3_INSTALL_TIMEOUT_MS;
  // Aborting kills the installer and rejects right away, even if a grandchild (curl) still holds its output open.
  // Use AbortController + setTimeout (cleared in finally) instead of AbortSignal.timeout, which is unref'd on Node 22.
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await fs.writeFile(file, script, { mode: 0o700 });
    // The deadline belongs to the installer. A slow file write must not consume
    // its budget or abort before the child can attach its signal listener.
    timer = setTimeout(() => controller.abort(), timeoutMs);
    const options = { env: childEnv, signal, killSignal: "SIGKILL" as const };
    if (platform === "win32") {
      await runImpl("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], options);
    } else {
      await runImpl("sh", [file], options);
    }
  } catch (error) {
    if (signal.aborted) {
      const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
      throw new Error(`The T3 Code installer didn't finish within ${minutes} minute${minutes === 1 ? "" : "s"}. Check this machine's internet connection and try again, or install it yourself from https://t3.codes.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  const installed = findT3({ platform, env, home, exists });
  if (!installed) {
    throw new Error("T3 Code finished installing, but the `t3` command wasn't found. Add ~/.local/bin to your PATH and try again.");
  }
  return installed;
}

/** `t3 serve` flags that make it listen where `t3Url` points (only flags `t3 serve --help` lists). */
export function serveArgsFor(t3Url: string): string[] {
  const args = ["serve", "--no-browser"];
  try {
    const parsed = new URL(t3Url);
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    args.push("--host", host === "localhost" ? "127.0.0.1" : host);
    if (parsed.port) args.push("--port", parsed.port);
  } catch {
    // Unparseable URLs keep T3's own defaults.
  }
  return args;
}

/** Start a command that outlives this process, with its output in `logFile`. */
export function spawnDetached(command: string, args: string[], { env, logFile }: { env: NodeJS.ProcessEnv; logFile: string }): void {
  mkdirSync(path.dirname(logFile), { recursive: true });
  const out = openSync(logFile, "a");
  try {
    // Windows starts .cmd launchers (T3 Desktop's t3.cmd) only through cmd.exe.
    const viaCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
    const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
    const child = viaCmd
      ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${[command, ...args].map(quote).join(" ")}"`], {
        detached: true, stdio: ["ignore", out, out], env, cwd: homedir(), windowsHide: true, windowsVerbatimArguments: true,
      })
      : spawn(command, args, { detached: true, stdio: ["ignore", out, out], env, cwd: homedir(), windowsHide: true });
    // A missing binary surfaces as an unreachable T3 below, not as an unhandled error that ends the gateway.
    child.on("error", () => {});
    child.unref();
  } finally {
    closeSync(out);
  }
}

export type StartT3Result = T3ProbeResult & { started: boolean; method: "already-running" | "service" | "serve" };

/**
 * Ensure T3 Code is running locally. Installs its user background service; where that isn't possible
 * (Docker, a VPS without user systemd or D-Bus), starts a detached `t3 serve` instead.
 */
export async function startT3Service(
  t3Path: string,
  t3Url: string,
  {
    runImpl = run,
    fetchImpl = fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    waitMs = 25_000,
    pollMs = 1_000,
    env = process.env,
    spawnDetached: spawnImpl = spawnDetached,
    serveLogFile = path.join(tmpdir(), "threebot-t3-serve.log"),
  }: Pick<T3SetupDeps, "runImpl" | "fetchImpl" | "sleep" | "env" | "spawnDetached" | "serveLogFile"> & { waitMs?: number; pollMs?: number } = {},
): Promise<StartT3Result> {
  const initial = await probeT3(t3Url, { fetchImpl });
  if (initial.reachable) return { ...initial, started: false, method: "already-running" };
  const childEnv = { ...env, NO_COLOR: "1", TERM: "dumb" };

  const waitUntilReachable = async () => {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const probed = await probeT3(t3Url, { fetchImpl });
      if (probed.reachable) return probed;
      await sleep(pollMs);
    }
    return null;
  };

  let serviceError: unknown = null;
  try {
    await runImpl(t3Path, ["service", "install"], { env: childEnv });
  } catch (error) {
    serviceError = error;
  }
  if (!serviceError) {
    const probed = await waitUntilReachable();
    if (probed) return { ...probed, started: true, method: "service" };
    // The service installed but is slow or broken; a second server here would fight it for the port.
    throw new Error(`T3 Code's background service was installed but didn't answer at ${t3Url}. Check it with \`t3 service status\`, or open the T3 Code desktop app.`);
  }

  // No working user service manager (Docker, a VPS without user systemd or D-Bus): run `t3 serve` in the background for now.
  let serveError: unknown = null;
  try {
    spawnImpl(t3Path, serveArgsFor(t3Url), { env: childEnv, logFile: serveLogFile });
  } catch (error) {
    serveError = error;
  }
  if (!serveError) {
    const probed = await waitUntilReachable();
    if (probed) return { ...probed, started: true, method: "serve" };
  }

  const reasons = [serviceError, serveError].filter((e): e is Error => e instanceof Error).map((e) => e.message);
  const reason = reasons.length ? ` (${reasons.join("; ")})` : "";
  throw new Error(`T3 Code didn't start at ${t3Url}${reason}. Start it with \`t3 serve\` (output so far: ${serveLogFile}) or open the T3 Code desktop app.`);
}

/** Ask the local `t3` CLI for a long-lived Threebot session token and write it with 0600 permissions. */
export async function issueT3Token(
  t3Path: string,
  tokenFile: string,
  { runImpl = run, env = process.env }: Pick<T3SetupDeps, "runImpl" | "env"> = {},
): Promise<string> {
  const raw = await runImpl(t3Path, ["auth", "session", "issue", "--ttl", "365d", "--label", "threebot", "--token-only"], {
    env: { ...env, NO_COLOR: "1", TERM: "dumb" },
  });
  const token = raw.trim();
  if (!token) throw new Error("`t3` didn't return a session token.");
  await fs.mkdir(path.dirname(tokenFile), { recursive: true });
  await fs.writeFile(tokenFile, token + "\n", { mode: 0o600 });
  // `mode` only applies when the file is created; tighten a token file an older setup left readable.
  await fs.chmod(tokenFile, 0o600).catch(() => {});
  return token;
}

export type SetupT3Result = {
  t3Path: string;
  token: string;
  installed: boolean;
  started: boolean;
  /** How T3 was started on this run, if it was. */
  method: StartT3Result["method"] | null;
  /** Whether T3 Code answered at the end of setup. */
  reachable: boolean;
  version: string | null;
  /** Set when the token was saved but T3 Code isn't running yet. */
  warning: string | null;
};

/**
 * Full guided setup for a local T3 Code backend:
 * 1. Find `t3` (or download & install it if missing and `installIfMissing` is true)
 * 2. Start T3 if `t3Url` is local, not answering, and `startIfStopped` is true: its background
 *    service, else a detached `t3 serve` (containers and VPSes without user systemd)
 * 3. Issue a Threebot session token and save it to `tokenFile`. `t3 auth session issue` works
 *    while T3 is stopped, so a failed start still saves the token and reports a warning.
 */
export async function setupT3({
  t3Url,
  tokenFile,
  installIfMissing = true,
  startIfStopped = true,
  onProgress = () => {},
  deps = {},
}: {
  t3Url: string;
  tokenFile: string;
  installIfMissing?: boolean;
  /** False for people who run T3 Desktop or their own `t3 serve` and don't want a T3 background service. */
  startIfStopped?: boolean;
  onProgress?: (step: T3SetupStep, message: string) => void;
  deps?: T3SetupDeps;
}): Promise<SetupT3Result> {
  onProgress("checking", "Checking for T3 Code…");
  let t3Path = findT3(deps);
  let installed = false;
  if (!t3Path) {
    if (!installIfMissing) {
      throw new Error("T3 Code isn't installed. Install it from https://t3.codes or rerun without --no-install-t3.");
    }
    if (!isLoopbackT3Url(t3Url)) {
      throw new Error(`T3 Code isn't installed locally and T3_URL (${t3Url}) is remote. Set T3_TOKEN_FILE or point T3_URL at this machine.`);
    }
    onProgress("installing", "Downloading and installing T3 Code…");
    t3Path = await installT3(deps);
    installed = true;
  }

  let started = false;
  let method: SetupT3Result["method"] = null;
  let warning: string | null = null;
  const probed = await probeT3(t3Url, { fetchImpl: deps.fetchImpl });
  let reachable = probed.reachable;
  let version = probed.version;
  if (!reachable && isLoopbackT3Url(t3Url)) {
    if (startIfStopped) {
      onProgress("starting", "Starting the T3 Code background service…");
      try {
        const result = await startT3Service(t3Path, t3Url, {
          ...deps,
          waitMs: deps.startWaitMs,
          serveLogFile: deps.serveLogFile ?? path.join(path.dirname(tokenFile), "logs", "t3-serve.log"),
        });
        started = result.started;
        method = result.method;
        reachable = result.reachable;
        version = result.version;
      } catch (error) {
        warning = error instanceof Error ? error.message : String(error);
      }
    } else {
      warning = `T3 Code doesn't answer at ${t3Url}. Open the T3 Code desktop app or run \`t3 serve\` before creating Bots.`;
    }
  }

  onProgress("token", "Connecting Threebot to T3 Code…");
  let token: string;
  try {
    token = await issueT3Token(t3Path, tokenFile, deps);
  } catch (error) {
    if (!warning) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${warning} Threebot also couldn't get a T3 token: ${message}`);
  }
  onProgress("ready", warning ? "Saved the T3 token. T3 Code isn't running yet." : "Connected to T3 Code.");
  return { t3Path, token, installed, started, method, reachable, version, warning };
}
