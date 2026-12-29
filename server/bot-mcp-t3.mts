// A Bot's own tool servers (`bot`, and `executor` when it is configured), registered in T3 Code's settings
// instead of written to dotfiles in the Bot's folder. T3 Code with MCP server settings (late 2026) keeps them
// in `projectSettingsOverrides[projectId].mcpServers`, moves the `Authorization` header to its secret store
// (`sensitive: true`), and hands them to the sessions of the harnesses it drives: Claude, Codex, Grok, OpenCode
// and ACP agents. Pi is not one of them: it reads `.pi/mcp.json`, which the gateway keeps writing for Pi Bots.
// The settings path also works for a Bot on another machine, where the gateway can't write files at all.
//
// Older T3 Code has no `mcpServers` setting: `syncBotMcpViaT3` then answers `{ managedByT3: false }` and the
// caller keeps writing `.mcp.json` / `.codex/config.toml` as before.
import { createHash } from "node:crypto";
import { readT3Settings, updateProjectSettingsEntry } from "./t3-project-settings.mts";

/** The part of the environment pool this needs (EnvironmentPool satisfies it). */
export type SettingsPool = {
  call: <T = unknown>(environmentId: string | null | undefined, tag: string, payload?: object, timeoutMs?: number) => Promise<T>;
};

/** An HTTP MCP server as the gateway writes it into `.mcp.json` (see executorMcpDefinition). */
export type HttpMcpDefinition = { type?: string; url: string; headers?: Record<string, string> };

/** The names the Bot's own servers use; the user's other project servers are never touched. */
export const BOT_SERVER = "bot";
export const EXECUTOR_SERVER = "executor";
export const BROWSER_SERVER = "my-browser";
export const BROWSER_MCP_PATH = "/mcp/browser";

/** Headers whose value is a credential and so goes to T3's secret store. */
const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|x-api-key|api-key)$|token|secret|key/i;
const PROJECT_ID = /^[\w:.-]{1,256}$/;

type T3Variable = { name: string; value: string; sensitive?: boolean; valueRedacted?: boolean };
type T3Entry = { enabled?: boolean; transport?: { type: string; url?: string; headers?: T3Variable[]; [key: string]: unknown } };

const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });
const isRecord = (value: unknown): value is Record<string, any> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Whether this T3 Code's settings carry MCP servers (T3 Code before late 2026 doesn't). */
export function supportsMcpSettings(settings: unknown): boolean {
  return isRecord(settings) && isRecord(settings.mcpServers);
}

/**
 * Probes whether T3 Code on `environmentId` supports per-project MCP server settings.
 * Returns `true` when supported, `false` when T3 answered without `mcpServers`, or `null` when unreachable.
 */
export async function probeT3McpSupport({
  pool,
  environmentId,
  timeoutMs = 5_000,
}: {
  pool: SettingsPool;
  environmentId: string | null | undefined;
  timeoutMs?: number;
}): Promise<boolean | null> {
  const settings = await readT3Settings(
    (environment, tag, payload) => pool.call(environment, tag, payload, timeoutMs),
    environmentId,
  ).catch(() => null);
  if (!settings) return null;
  return supportsMcpSettings(settings);
}

/**
 * Whether an entry is the My Browser server a gateway registered: loopback and our path, whatever the port, so
 * one from before the port changed still counts. The name alone proves nothing: it may be the user's own server.
 */
export function isOurBrowserServer(entry: unknown): boolean {
  const transport = isRecord(entry) && isRecord(entry.transport) ? entry.transport : null;
  const url = transport?.type === "http" && typeof transport.url === "string" ? URL.parse(transport.url) : null;
  return url?.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.pathname === BROWSER_MCP_PATH;
}

/** The T3 settings entry for one HTTP server, with every credential header marked sensitive. */
export function t3HttpEntry(definition: HttpMcpDefinition): T3Entry {
  const headers = Object.entries(definition.headers ?? {}).map(([name, value]) => ({ name, value: String(value), sensitive: SECRET_HEADER.test(name) }));
  return { enabled: true, transport: { type: "http", url: definition.url, headers } };
}

/**
 * A digest of what would be registered, secrets included, so a caller can skip a write that changes nothing.
 * T3 never gives a stored secret back, so reading its settings can't tell whether a token rotated.
 */
export function botMcpFingerprint(servers: Record<string, HttpMcpDefinition | null>): string {
  const sorted = Object.keys(servers).sort().map((name) => [name, servers[name] ? { url: servers[name]!.url, headers: Object.entries(servers[name]!.headers ?? {}).sort(([a], [b]) => a.localeCompare(b)) } : null]);
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

export type SyncBotMcpResult =
  | { managedByT3: false }
  /** `browserConflict`: the project already has a `my-browser` that isn't ours, so it was left alone. */
  | { managedByT3: true; changed: boolean; fingerprint: string; browserConflict?: true };

/**
 * Registers the Bot's `bot` server (and `executor`, or removes a stale one when it isn't configured) in its
 * T3 project's settings on `environmentId`. Returns `{ managedByT3: false }` when that T3 Code can't hold MCP
 * servers, or can't be read: the caller then writes the legacy dotfiles.
 *
 * `previousFingerprint`: the fingerprint a previous sync returned. When it matches, and T3 still has both
 * entries, nothing is written.
 */
export async function syncBotMcpViaT3({
  pool,
  environmentId,
  projectId,
  botMcpUrl,
  botToken,
  executor,
  browser,
  previousFingerprint,
  timeoutMs = 15_000,
}: {
  pool: SettingsPool;
  environmentId: string | null | undefined;
  projectId: string;
  botMcpUrl: string;
  botToken: string;
  /** The Executor server definition, or null/undefined when Executor isn't configured (any old one is removed). */
  executor?: HttpMcpDefinition | null;
  /** My Browser: a definition registers it, null removes ours, undefined leaves whatever is there. */
  browser?: HttpMcpDefinition | null;
  previousFingerprint?: string | null;
  timeoutMs?: number;
}): Promise<SyncBotMcpResult> {
  if (!PROJECT_ID.test(projectId)) throw failure("Invalid project.");
  if (!/^https?:\/\//i.test(botMcpUrl)) throw failure("The Bot tools URL must start with http:// or https://.");
  if (!botToken) throw failure("The Bot needs a token for its tools.");
  const desired: Record<string, HttpMcpDefinition | null> = {
    [BOT_SERVER]: { type: "http", url: botMcpUrl, headers: { Authorization: `Bearer ${botToken}` } },
    [EXECUTOR_SERVER]: executor ?? null,
  };
  // Only a Bot with My Browser has it in its digest: everyone else's stays as it was.
  const fingerprint = botMcpFingerprint(browser ? { ...desired, [BROWSER_SERVER]: browser } : desired);
  // Read and write in one turn for this project, so a skill or MCP switch saved meanwhile isn't sent back stale.
  const result = await updateProjectSettingsEntry<SyncBotMcpResult>({
    call: (environment, tag, payload) => pool.call(environment, tag, payload, timeoutMs),
    environmentId,
    projectId,
    // Never echo T3's message: it could repeat the token the request carried.
    writeFailure: "T3 Code didn't save the Bot's tools.",
    change: (settings, current) => {
      if (!supportsMcpSettings(settings)) return { write: false, value: { managedByT3: false } };
      const servers: Record<string, T3Entry> = { ...(isRecord(current.mcpServers) ? current.mcpServers : {}) };
      const registered = (name: string) => {
        const entry = servers[name];
        return Boolean(entry && entry.transport?.type === "http" && entry.transport.url === desired[name]?.url);
      };
      const existing = servers[BROWSER_SERVER];
      const ours = isOurBrowserServer(existing);
      const conflict = Boolean(browser && existing && !ours);
      const flag = conflict ? { browserConflict: true as const } : {};
      const browserDone = conflict || (browser ? existing?.transport?.url === browser.url : browser === undefined || !ours);
      const upToDate = previousFingerprint === fingerprint && browserDone
        && registered(BOT_SERVER)
        && (desired[EXECUTOR_SERVER] ? registered(EXECUTOR_SERVER) : !(EXECUTOR_SERVER in servers));
      if (upToDate) return { write: false, value: { managedByT3: true, changed: false, fingerprint, ...flag } };
      for (const [name, definition] of Object.entries(desired)) {
        if (definition) servers[name] = t3HttpEntry(definition);
        else delete servers[name];
      }
      if (browser && !conflict) servers[BROWSER_SERVER] = t3HttpEntry(browser);
      else if (browser === null && ours) delete servers[BROWSER_SERVER];
      // T3 replaces a project's whole entry, so the rest of it goes back as read (redacted secrets stay stored).
      return { write: true, entry: { ...current, mcpServers: servers }, value: { managedByT3: true, changed: true, fingerprint, ...flag } };
    },
  });
  return result.value!;
}

/**
 * Takes the Bot's own servers out of its T3 project's settings (when the Bot is deleted or turned back into a
 * plain project). Returns false when that T3 Code has no MCP settings, so there was nothing to remove there.
 *
 * When `servers` is provided, only those named Threebot servers are removed. When `matchBotUrl` is provided
 * alongside an empty/omitted `servers` list, `bot` is still removed if its configured HTTP URL matches
 * `matchBotUrl` (so a previously registered Threebot server is cleaned up without risking user-owned entries).
 */
export async function clearBotMcpViaT3({
  pool,
  environmentId,
  projectId,
  servers: targetServers,
  matchBotUrl,
  timeoutMs = 15_000,
}: {
  pool: SettingsPool;
  environmentId: string | null | undefined;
  projectId: string;
  servers?: readonly string[];
  matchBotUrl?: string;
  timeoutMs?: number;
}): Promise<boolean> {
  if (!PROJECT_ID.test(projectId)) throw failure("Invalid project.");
  const explicit = targetServers !== undefined
    ? targetServers.filter((name) => name === BOT_SERVER || name === EXECUTOR_SERVER)
    : [BOT_SERVER, EXECUTOR_SERVER];
  if (explicit.length === 0 && !matchBotUrl) return true;
  const result = await updateProjectSettingsEntry<boolean>({
    call: (environment, tag, payload) => pool.call(environment, tag, payload, timeoutMs),
    environmentId,
    projectId,
    writeFailure: "T3 Code didn't remove the Bot's tools.",
    change: (settings, current) => {
      if (!supportsMcpSettings(settings)) return { write: false, value: false };
      if (!isRecord(current.mcpServers)) return { write: false, value: true };
      const toRemove = new Set(explicit);
      if (matchBotUrl) {
        const botEntry = current.mcpServers[BOT_SERVER] as T3Entry | undefined;
        const matchesOurBot = botEntry?.transport?.type === "http" && botEntry.transport.url === matchBotUrl;
        if (matchesOurBot) toRemove.add(BOT_SERVER);
        else toRemove.delete(BOT_SERVER);
      }
      if (isOurBrowserServer(current.mcpServers[BROWSER_SERVER])) toRemove.add(BROWSER_SERVER);
      if (![...toRemove].some((name) => name in current.mcpServers)) return { write: false, value: true };
      const servers = { ...current.mcpServers };
      for (const name of toRemove) delete servers[name];
      return { write: true, entry: { ...current, mcpServers: servers }, value: true };
    },
  });
  return result.value!;
}
