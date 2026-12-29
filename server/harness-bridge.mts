// Install the Antigravity host bridge. Antigravity reads MCP servers only from
// $GEMINI_HOME/config/mcp_config.json. The CLI writes ~/.gemini's; the gateway keeps the entry in
// each T3 Antigravity profile, which T3 uses as GEMINI_HOME. The entry holds no token.
import { existsSync, promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isPathInside } from "./fs-safe.mts";

export type HarnessBridgeOptions = {
  home?: string;
  env?: NodeJS.ProcessEnv;
  bridgePath: string;
  now?: Date;
  /** Write this file instead of the one under GEMINI_HOME. */
  configPath?: string;
  /** The Node that runs the bridge. Defaults to `node` on PATH. */
  command?: string;
};

export type HarnessBridgeStatus = {
  configPath: string;
  bridgePath: string;
  configExists: boolean;
  bridgeExists: boolean;
  installed: boolean;
  otherServers: string[];
  /** The `command` the installed entry runs the bridge with; null until the bridge is installed. */
  command: string | null;
  /** Whether that command still resolves, the way the OS would look it up. */
  commandResolves: boolean;
};

/**
 * The bridge file every harness config points at: plain JavaScript, so each per-Bot process skips
 * Node's TypeScript stripper (threebot-mcp-bridge.mts only re-exports it for older configs).
 */
export const BRIDGE_FILE = "threebot-mcp-bridge.mjs";

type McpConfig = { mcpServers?: Record<string, unknown>; [key: string]: unknown };

function geminiHome(home: string | undefined, env: NodeJS.ProcessEnv): string {
  if (home !== undefined) return path.join(home, ".gemini");
  return env.GEMINI_HOME ?? path.join(homedir(), ".gemini");
}

export function antigravityConfigPath({ home, env = process.env }: { home?: string; env?: NodeJS.ProcessEnv } = {}): string {
  return path.join(geminiHome(home, env), "config", "mcp_config.json");
}

async function readConfig(file: string): Promise<McpConfig> {
  let raw = "";
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { mcpServers: {} };
    throw error;
  }
  if (!raw.trim()) return { mcpServers: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error(`${file} is not valid JSON; fix it before installing the bridge.`), { status: 1 });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error(`${file} must contain a JSON object.`), { status: 1 });
  }
  const config = parsed as McpConfig;
  if (config.mcpServers !== undefined && (!config.mcpServers || typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers))) {
    throw Object.assign(new Error(`${file}: mcpServers must be an object.`), { status: 1 });
  }
  return { ...config, mcpServers: config.mcpServers ?? {} };
}

async function writeConfig(file: string, config: McpConfig, now: Date): Promise<string | null> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  let backup: string | null = null;
  if (existsSync(file)) {
    backup = `${file}.bak-threebot-${now.toISOString().replace(/[:.]/gu, "-")}`;
    await fs.copyFile(file, backup);
  }
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temp, file);
  await fs.chmod(file, 0o600).catch(() => {});
  return backup;
}

/** On Windows a bare name is found through PATHEXT, so `node` matches `node.exe`. */
function candidateNames(command: string, env: NodeJS.ProcessEnv): string[] {
  if (process.platform !== "win32" || path.extname(command)) return [command];
  const extensions = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  return [command, ...extensions.flatMap((extension) => [command + extension.toLowerCase(), command + extension.toUpperCase()])];
}

const looksLikePath = (command: string): boolean => command.includes("/") || command.includes("\\");

/**
 * Whether Antigravity would still find the command: an absolute path is checked directly, a bare
 * name on PATH, and a relative path either as given or against the config's own directory.
 */
export function bridgeCommandResolves(command: string, { env = process.env, configPath }: { env?: NodeJS.ProcessEnv; configPath?: string } = {}): boolean {
  if (looksLikePath(command)) {
    if (existsSync(command)) return true;
    return !path.isAbsolute(command) && configPath !== undefined && existsSync(path.resolve(path.dirname(configPath), command));
  }
  const pathEnv = env.PATH ?? env.Path ?? "";
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    if (candidateNames(command, env).some((name) => existsSync(path.join(dir, name)))) return true;
  }
  return false;
}

function configuredCommand(config: McpConfig): string | null {
  const entry = config.mcpServers?.threebot;
  if (!entry || typeof entry !== "object") return null;
  const command = (entry as { command?: unknown }).command;
  return typeof command === "string" && command.trim() ? command : null;
}

export async function antigravityBridgeStatus(options: HarnessBridgeOptions): Promise<HarnessBridgeStatus> {
  const configPath = options.configPath ?? antigravityConfigPath({ home: options.home, env: options.env });
  const config = await readConfig(configPath);
  const servers = Object.keys(config.mcpServers ?? {});
  const command = configuredCommand(config);
  return {
    configPath,
    bridgePath: options.bridgePath,
    configExists: existsSync(configPath),
    bridgeExists: existsSync(options.bridgePath),
    installed: servers.includes("threebot"),
    otherServers: servers.filter((name) => name !== "threebot"),
    command,
    commandResolves: command !== null && bridgeCommandResolves(command, { env: options.env, configPath }),
  };
}

export const BRIDGE_COMMAND_MISSING = 'Status: installed, but the command no longer exists — run "threebot bridge install" to point it at this node.';

/** The lines `threebot bridge status` prints below the paths; a stale command replaces the plain status line. */
export function antigravityBridgeStatusLines(status: HarnessBridgeStatus): string[] {
  const lines: string[] = [];
  if (status.command !== null) lines.push(`Command: ${status.command}`);
  if (status.command !== null && !status.commandResolves) lines.push(BRIDGE_COMMAND_MISSING);
  else lines.push(`Status: ${status.installed ? "installed" : "not installed"}${status.bridgeExists ? "" : " (bridge file missing)"}`);
  return lines;
}

export async function installAntigravityBridge(options: HarnessBridgeOptions): Promise<{ changed: boolean; status: HarnessBridgeStatus; backup: string | null }> {
  const now = options.now ?? new Date();
  const configPath = options.configPath ?? antigravityConfigPath({ home: options.home, env: options.env });
  const config = await readConfig(configPath);
  const servers = { ...(config.mcpServers ?? {}) };
  const nextServer = { command: options.command ?? "node", args: [options.bridgePath] };
  const changed = JSON.stringify(servers.threebot) !== JSON.stringify(nextServer);
  if (!changed) return { changed: false, status: await antigravityBridgeStatus(options), backup: null };
  servers.threebot = nextServer;
  const backup = await writeConfig(configPath, { ...config, mcpServers: servers }, now);
  return { changed: true, status: await antigravityBridgeStatus(options), backup };
}

export async function uninstallAntigravityBridge(options: HarnessBridgeOptions): Promise<{ changed: boolean; status: HarnessBridgeStatus; backup: string | null }> {
  const now = options.now ?? new Date();
  const configPath = options.configPath ?? antigravityConfigPath({ home: options.home, env: options.env });
  const config = await readConfig(configPath);
  const servers = { ...(config.mcpServers ?? {}) };
  if (!Object.hasOwn(servers, "threebot")) return { changed: false, status: await antigravityBridgeStatus(options), backup: null };
  delete servers.threebot;
  const backup = await writeConfig(configPath, { ...config, mcpServers: servers }, now);
  return { changed: true, status: await antigravityBridgeStatus(options), backup };
}

/**
 * The mcp_config.json each T3 Antigravity instance reads. T3 sets GEMINI_HOME to a private profile,
 * <t3 state>/providers/antigravity/<instance>/. Newer T3 links its config file to ~/.gemini's; a
 * link is followed, and a missing or empty file gets that same link when ~/.gemini has the file.
 */
export async function t3AntigravityConfigPaths(t3StateDir: string, userHome = homedir(), failed?: string[]): Promise<string[]> {
  const root = path.join(t3StateDir, "providers", "antigravity");
  const instances = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const userConfig = path.join(userHome, ".gemini", "config", "mcp_config.json");
  const paths = new Set<string>();
  for (const instance of instances) {
    if (!instance.isDirectory()) continue;
    const file = path.join(root, instance.name, "config", "mcp_config.json");
    try {
      const info = await fs.lstat(file).catch(() => null);
      if (info?.isSymbolicLink()) {
        paths.add(await fs.realpath(file));
        continue;
      }
      const empty = !info || (info.isFile() && !(await fs.readFile(file, "utf8")).trim());
      // T3 copies instead of linking on Windows, where file symlinks need elevation.
      if (empty && process.platform !== "win32" && existsSync(userConfig)) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        if (info) await fs.unlink(file);
        await fs.symlink(userConfig, file);
        paths.add(await fs.realpath(userConfig));
        continue;
      }
      if (!info || info.isFile()) paths.add(file);
    } catch {
      failed?.push(file);
    }
  }
  return [...paths].sort();
}

const BRIDGE_BASENAME = /(?:^|[/\\])threebot-mcp-bridge\.m[jt]s$/u;

/**
 * Whether an `mcpServers.threebot` entry is Threebot's own stdio bridge invocation
 * (`{ command, args: [".../threebot-mcp-bridge.mjs" | ".mts"] }` with no extra custom keys).
 */
export function isThreebotBridgeEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const record = entry as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "command" && key !== "args")) return false;
  if (typeof record.command !== "string" || !record.command.trim()) return false;
  if (!Array.isArray(record.args) || record.args.length !== 1) return false;
  return typeof record.args[0] === "string" && BRIDGE_BASENAME.test(record.args[0]);
}

export type PruneT3AntigravityResult = {
  /** All modified files (both removed from T3-owned profiles and refreshed in shared configs). */
  changed: string[];
  /** T3-owned regular profile files from which Threebot's duplicate bridge entry was removed. */
  removed: string[];
  /** Shared/symlinked configs where an existing Threebot bridge entry was updated to the current release. */
  refreshed: string[];
  failed: string[];
};

/**
 * Removes Threebot's stdio bridge entry from strictly T3-owned (non-symlinked, non-escaped)
 * Antigravity profile configs when T3 Code injects Bot MCP servers directly (`managedByT3: true`).
 *
 * When a profile's `config` directory or `mcp_config.json` is symlinked (or junctioned) to a shared
 * config such as `~/.gemini/config/mcp_config.json`, `threebot` is NEVER removed (preserving
 * standalone Antigravity CLI), and if absent it is never added; if a recognized Threebot bridge
 * entry already exists there (for example pointing at an older release's bridge), it is updated in
 * place to `bridgePath`/`command` so upgrades run the deduplicating `.mjs` bridge.
 */
export async function pruneT3AntigravityBridge(options: {
  t3StateDir: string;
  bridgePath?: string;
  command?: string;
  userHome?: string;
  now?: Date;
}): Promise<PruneT3AntigravityResult> {
  const removed: string[] = [];
  const refreshed: string[] = [];
  const failed: string[] = [];
  const now = options.now ?? new Date();
  const root = path.join(options.t3StateDir, "providers", "antigravity");
  const instances = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const realRoot = await fs.realpath(root).catch(() => null);

  const pruneTargets = new Map<string, string>();
  const sharedTargets = new Set<string>();
  const recordShared = async (file: string) => {
    try {
      const real = await fs.realpath(file);
      sharedTargets.add(real);
    } catch {
      // Dangling symlink or missing target: leave alone.
    }
  };

  // Pass 1: inventory all profiles before mutating any file so a shared/symlinked target is never
  // pruned even if another profile points at the same canonical file.
  if (realRoot) {
    for (const instance of instances) {
      if (!instance.isDirectory() || instance.isSymbolicLink()) continue;
      const instanceDir = path.join(root, instance.name);
      const configDir = path.join(instanceDir, "config");
      const file = path.join(configDir, "mcp_config.json");

      let configDirInfo: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        configDirInfo = await fs.lstat(configDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        failed.push(file);
        continue;
      }
      if (configDirInfo.isSymbolicLink()) {
        await recordShared(file);
        continue;
      }
      if (!configDirInfo.isDirectory()) continue;

      let fileInfo: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        fileInfo = await fs.lstat(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        failed.push(file);
        continue;
      }
      if (fileInfo.isSymbolicLink()) {
        await recordShared(file);
        continue;
      }
      if (!fileInfo.isFile()) continue;

      // Catch Windows directory junctions or any parent symlink that resolves outside `root`.
      const realFile = await fs.realpath(file).catch(() => null);
      if (!realFile) {
        failed.push(file);
        continue;
      }
      if (!isPathInside(realRoot, realFile, { allowRoot: false })) {
        sharedTargets.add(realFile);
        continue;
      }
      if (!pruneTargets.has(realFile)) pruneTargets.set(realFile, file);
    }
  }

  // Match syncT3AntigravityBridge: when no T3 profile links to ~/.gemini/config/mcp_config.json
  // yet, only touch it if it still carries the legacy `.mts` bridge entry so it moves to `.mjs`.
  const userConfig = path.join(options.userHome ?? homedir(), ".gemini", "config", "mcp_config.json");
  const legacyUserBridge = await readConfig(userConfig).then((config) => {
    if (!isThreebotBridgeEntry(config.mcpServers?.threebot)) return false;
    const first = (config.mcpServers?.threebot as { args?: unknown[] }).args?.[0];
    return typeof first === "string" && first.endsWith("threebot-mcp-bridge.mts");
  }, () => false);
  if (legacyUserBridge) {
    await recordShared(userConfig);
  }

  for (const target of sharedTargets) pruneTargets.delete(target);

  // Pass 2: prune strictly T3-owned regular profile configs.
  for (const file of [...pruneTargets.values()].sort()) {
    try {
      const config = await readConfig(file);
      if (!isThreebotBridgeEntry(config.mcpServers?.threebot)) continue;
      const servers = { ...(config.mcpServers ?? {}) };
      delete servers.threebot;
      await writeConfig(file, { ...config, mcpServers: servers }, now);
      removed.push(file);
    } catch {
      failed.push(file);
    }
  }

  // Pass 3: upgrade any pre-existing recognized Threebot bridge entry in shared/symlinked configs
  // (e.g. ~/.gemini/config/mcp_config.json) so it never keeps launching an older release's bridge.
  if (options.bridgePath && options.command) {
    const nextServer = { command: options.command, args: [options.bridgePath] };
    for (const target of [...sharedTargets].sort()) {
      try {
        const config = await readConfig(target);
        if (!isThreebotBridgeEntry(config.mcpServers?.threebot)) continue;
        if (JSON.stringify(config.mcpServers?.threebot) === JSON.stringify(nextServer)) continue;
        const servers = { ...(config.mcpServers ?? {}), threebot: nextServer };
        await writeConfig(target, { ...config, mcpServers: servers }, now);
        refreshed.push(target);
      } catch {
        failed.push(target);
      }
    }
  }

  removed.sort();
  refreshed.sort();
  failed.sort();
  const changed = [...new Set([...removed, ...refreshed])].sort();
  return { changed, removed, refreshed, failed };
}

/**
 * Whether an existing `mcpServers.threebot` entry belongs to a user's own unrelated server rather
 * than Threebot's stdio bridge (so automatic sync must not overwrite it).
 */
function isCustomNonThreebotEntry(entry: unknown): boolean {
  if (entry === undefined) return false;
  if (isThreebotBridgeEntry(entry)) return false;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return true;
  const record = entry as Record<string, unknown>;
  // Legacy incomplete `{ command: ".../node" }` stubs with no `args` and no extra keys are safe to heal,
  // whereas any custom zero-arg non-Node server binary must be preserved untouched.
  const keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === "command" && typeof record.command === "string") {
    const base = path.basename(record.command.replace(/\\/gu, "/"));
    if (/^node(?:\.exe)?$/iu.test(base)) return false;
  }
  return true;
}

/**
 * Puts the bridge in every T3 Antigravity profile. Idempotent; a file it can't parse or an
 * unrelated custom `threebot` server is left alone. ~/.gemini's own config is only touched when
 * `threebot bridge install` put an entry there that still runs the old TypeScript bridge, so that
 * one moves to the lighter .mjs too.
 */
export async function syncT3AntigravityBridge(options: { t3StateDir: string; bridgePath: string; command: string; userHome?: string; now?: Date }): Promise<{ changed: string[]; failed: string[] }> {
  const changed: string[] = [];
  const failed: string[] = [];
  const paths = await t3AntigravityConfigPaths(options.t3StateDir, options.userHome, failed);
  const userConfig = path.join(options.userHome ?? homedir(), ".gemini", "config", "mcp_config.json");
  const legacy = await readConfig(userConfig).then((config) => {
    const entry = config.mcpServers?.threebot as { args?: unknown } | undefined;
    const first = Array.isArray(entry?.args) ? entry.args[0] : null;
    return typeof first === "string" && first.endsWith("threebot-mcp-bridge.mts");
  }, () => false);
  if (legacy) {
    const real = await fs.realpath(userConfig).catch(() => userConfig);
    if (!paths.includes(real)) paths.push(real);
  }
  for (const configPath of paths) {
    try {
      const existing = await readConfig(configPath);
      if (isCustomNonThreebotEntry(existing.mcpServers?.threebot)) continue;
      const result = await installAntigravityBridge({ configPath, bridgePath: options.bridgePath, command: options.command, now: options.now });
      if (result.changed) changed.push(configPath);
    } catch {
      failed.push(configPath);
    }
  }
  return { changed, failed };
}
