// T3 Code's live provider usage limits as a read-only tool on the Bots' own MCP server ("bot").
// Serves the same windows as the Usage dashboard (`server/routes/usage-dashboard.mts`): T3's live limits
// merged with its provider config, reduced to an explicit list of fields. Raw config, account links and
// upstream error text never reach a Bot.
import { redactSecrets } from "../shared/secret-text.mts";
import { isFeatureUnsupported } from "../shared/t3-features.mts";
import {
  isProviderConfig,
  mergeProviderUsageWithConfig,
  parseLabFilter,
  parseProviderUsageLimits,
  type ParsedProviderLimit,
  type ProviderLimitWindow,
  type UsageLabFilter,
} from "../shared/usage.mts";
import { withTimeout } from "./timeout.mts";
import type { ExtraTools, McpAuth, ToolResult } from "./vault-mcp.mts";

export const USAGE_LIMITS_CACHE_TTL_MS = 15_000;
/** A refresh this soon after another one repeats its result, even a failure, so a Bot in a loop cannot hammer T3. */
export const USAGE_LIMITS_REFRESH_FLOOR_MS = 3_000;
export const USAGE_LIMITS_TIMEOUT_MS = 5_000;
const LABS = ["all", "anthropic", "openai", "google", "xai", "other"] as const satisfies readonly UsageLabFilter[];
/** Longest text shown to a Bot, and the longest that is looked at to produce it. */
const MAX_TEXT_CHARS = 200;
export const USAGE_LIMITS_MAX_SOURCE_CHARS = 2_000;
/** The only reasons T3's contract has. Even one odd word could be a host name, so anything else is "unknown". */
const UNAVAILABLE_REASONS: readonly string[] = ["unsupported", "probeFailed"];
const READ_FAILED = "Couldn't read usage limits from T3 Code right now. Try again shortly.";

/** Short MCP server instructions appended to `initialize` alongside the other built-in tools. */
export const USAGE_LIMITS_MCP_INSTRUCTIONS =
  "Also T3 Code's live provider usage limits (usage_limits, read-only): percent used, percent remaining and reset times for Claude, Codex, Antigravity and other connected accounts. Use it instead of provider CLIs or websites.";

export const USAGE_LIMITS_MCP_TOOLS = [
  {
    name: "usage_limits",
    title: "Read provider usage limits",
    description:
      "Read the usage limits T3 Code reports for the connected provider accounts (Claude, Codex, Antigravity and others). Each window has usedPercent, remainingPercent and resetsAt. Times are UTC; timeZone is the user's. checkedAt is when T3 last checked that provider. A window whose resetsAt has passed has already reset, so its percentages are out of date. unavailableReason, when there is one, is unsupported, probeFailed or unknown. warnings appears only when T3's live limits or provider config could not be read; CLIProxyAPI hub and OpenCode Go limits that did not arrive in time are left out without one. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        lab: { type: "string", enum: [...LABS], description: "Only providers of this AI lab. Defaults to all." },
        refresh: { type: "boolean", description: `Skip this tool's short cache and ask T3 again. Within ${USAGE_LIMITS_REFRESH_FLOOR_MS / 1000} seconds of the last refresh it repeats that refresh's result, even a failed one. Defaults to false.` },
      },
    },
    annotations: { readOnlyHint: true },
  },
];

export type UsageLimitsToolsDeps = {
  /** T3 `server.getProviderUsageLimits`; null when this gateway has no local T3. */
  readProviderUsageLimits: () => Promise<unknown>;
  /** T3 config with provider metadata, and the only source of limits on T3 versions without the live RPC. */
  readProviderConfig: () => Promise<unknown>;
  /** Masks every secret the gateway knows (saved Vault secrets, tokens). */
  maskText: (text: string) => string;
  /** The user's timezone preference (falls back to the host's). */
  getTimeZone?: () => Promise<string | undefined>;
  /** Bound on each read (default 5_000 ms). */
  timeoutMs?: number;
  /** Clock override for deterministic tests. */
  now?: () => number;
  log?: (line: string) => void;
};

/** `value` is null when there is nothing usable; `failed` is false when T3 simply doesn't offer this source. */
type SourceRead = { at: number; value: object | null; failed: boolean };

const toolJson = (value: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const toolError = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** The parser keeps valid timestamps as T3 or a hub wrote them, offset included; Bots always get UTC. */
const utc = (iso: string | null): string | null => (iso === null ? null : new Date(iso).toISOString());

/** A scheme, or a domain followed by a path, query, fragment or port. Tested on one word at a time. */
const LINK = /:\/\/|[a-z]\.[a-z]{2,}(?:[/?#]|:\d)/i;

function hideContact(word: string): string {
  if (LINK.test(word)) return "[link]";
  const at = word.indexOf("@");
  return at > 0 && word.indexOf(".", at + 2) > 0 ? "[email]" : word;
}

/**
 * Upstream text a Bot or the log may see: one short line without known or recognizable secrets, links or
 * emails. Text over the source limit is withheld whole: a cut could split a secret so that nothing
 * recognizes its first half, and the limit keeps every pattern below cheap.
 */
function cleanText(text: string, maskText: (text: string) => string): string {
  if (text.length > USAGE_LIMITS_MAX_SOURCE_CHARS) return "[too long to show]";
  return redactSecrets(maskText(text)).text
    .split(/\s+/)
    .filter(Boolean)
    .map(hideContact)
    .join(" ")
    .slice(0, MAX_TEXT_CHARS);
}

export function createUsageLimitsTools(deps: UsageLimitsToolsDeps) {
  const timeoutMs = deps.timeoutMs ?? USAGE_LIMITS_TIMEOUT_MS;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((_line: string) => {});
  const clean = (text: string) => cleanText(text, deps.maskText);

  let latest = -Infinity;
  /** How often the clock was seen going back, so a refresh can tell whether that happened while it ran. */
  let setbacks = 0;
  /** The time. When the clock was set back, answers from "the future" go first, or they would look new for too long. */
  function clock(): number {
    const time = now();
    if (time < latest) {
      setbacks++;
      limitsReader.dropCached();
      configReader.dropCached();
      if (lastRefresh?.doneAt !== undefined) lastRefresh = undefined;
    }
    latest = time;
    return time;
  }

  // One reader per source, so a failed or slow read never blocks the other. Only real answers are
  // cached, and ordinary calls join a read under way. A refresh always starts its own: an ordinary read
  // may have started before whatever the Bot wants to see.
  function sourceReader(read: () => Promise<unknown>, label: string, usable: (value: object) => boolean = () => true) {
    let cached: SourceRead | undefined;
    let pending: Promise<SourceRead> | undefined;
    return {
      dropCached() { cached = undefined; },
      clear() { cached = pending = undefined; },
      read(refresh: boolean): Promise<SourceRead> {
        if (!refresh && pending) return pending;
        const time = clock();
        if (!refresh && cached && time - cached.at < USAGE_LIMITS_CACHE_TTL_MS) return Promise.resolve(cached);
        // Gone even if the refresh fails: the next call must not bring the older numbers back as current.
        if (refresh) cached = undefined;
        const task: Promise<SourceRead> = withTimeout(Promise.resolve().then(read), timeoutMs, "timed out")
          .then((value) => {
            // Both readers resolve to null when T3 is not connected, and config also when T3 could not be read.
            if (typeof value !== "object" || value === null) throw new Error("no data");
            if (!usable(value)) throw new Error("unexpected answer");
            const result = { at: clock(), value, failed: false };
            // A slower, older read must not replace what a refresh or a new T3 token already superseded.
            if (pending === task) cached = result;
            return result;
          })
          .catch((error: unknown) => {
            // An older T3 without this RPC is not a failure: its config carries the limits.
            const failed = !isFeatureUnsupported(error);
            if (failed) log(`usage_limits: ${label} failed: ${clean(error instanceof Error ? error.message : String(error))}`);
            return { at: clock(), value: null, failed };
          })
          .finally(() => { if (pending === task) pending = undefined; });
        pending = task;
        return task;
      },
    };
  }
  const limitsReader = sourceReader(deps.readProviderUsageLimits, "live limits read");
  const configReader = sourceReader(deps.readProviderConfig, "provider config read", isProviderConfig);
  const readSources = (refresh: boolean) => Promise.all([limitsReader.read(refresh), configReader.read(refresh)]);

  async function readTimeZone(): Promise<string> {
    const zone = deps.getTimeZone
      ? await withTimeout(Promise.resolve().then(deps.getTimeZone), timeoutMs, "timed out").catch(() => undefined)
      : undefined;
    return zone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  /** Everything one answer is made of. */
  const readAll = (refresh: boolean) => Promise.all([readSources(refresh), readTimeZone()]);

  // The last refresh, timezone included, kept apart from the source caches because it counts even when it
  // failed: that is when a Bot is most likely to retry in a loop. `doneAt` is unset while it is under way.
  let lastRefresh: { answer: ReturnType<typeof readAll>; doneAt?: number } | undefined;

  /** Asks T3 again, or repeats the last refresh while it is under way or finished less than the floor ago. */
  function refreshAll(): ReturnType<typeof readAll> {
    const time = clock();
    if (lastRefresh && (lastRefresh.doneAt === undefined || time - lastRefresh.doneAt < USAGE_LIMITS_REFRESH_FLOOR_MS)) return lastRefresh.answer;
    const setbacksBefore = setbacks;
    const attempt: NonNullable<typeof lastRefresh> = {
      answer: readAll(true).finally(() => {
        const doneAt = clock();
        // When the clock went back meanwhile, a source may carry a time still to come: never repeat that.
        if (setbacks === setbacksBefore) attempt.doneAt = doneAt;
        else if (lastRefresh === attempt) lastRefresh = undefined;
      }),
    };
    lastRefresh = attempt;
    return attempt.answer;
  }

  const windowView = (win: ProviderLimitWindow) => ({
    id: clean(win.id),
    label: clean(win.label),
    kind: win.kind,
    usedPercent: win.usedPercent,
    remainingPercent: Math.round((100 - win.usedPercent) * 100) / 100,
    resetsAt: utc(win.resetsAt),
    startsAt: utc(win.startsAt),
    windowDays: win.windowDays,
  });

  const reasonView = (reason: string) => (UNAVAILABLE_REASONS.includes(reason) ? reason : "unknown");

  // Field by field on purpose: anything the parser learns to carry later stays private until added here.
  const providerView = (provider: ParsedProviderLimit) => ({
    id: clean(provider.id),
    name: clean(provider.name),
    lab: provider.lab,
    driver: clean(provider.driver),
    checkedAt: utc(provider.checkedAt),
    unavailable: provider.unavailable,
    unavailableReason: provider.unavailableReason ? reasonView(provider.unavailableReason) : null,
    resetCredits: provider.resetCredits,
    // The parser keeps only percentages from 0 to 100; JSON would turn anything non-finite into null.
    windows: provider.windows.filter((win) => Number.isFinite(win.usedPercent)).map(windowView),
  });

  async function call(name: string, args: unknown = {}, context: { auth?: McpAuth } = {}): Promise<ToolResult> {
    if (name !== "usage_limits") return toolError(`Unknown tool ${name}`);
    // The legacy shared bearer remains only for Vault/Projects, as for memory_search and open_tasks.
    if (!context.auth || context.auth.legacy || !context.auth.botSlug) return toolError("usage_limits requires a Bot's own MCP credentials.");
    if (typeof args !== "object" || args === null || Array.isArray(args)) return toolError("arguments must be an object.");
    const input = args as Record<string, unknown>;
    const lab = parseLabFilter(input.lab);
    if (lab === null) return toolError(`lab must be one of: ${LABS.join(", ")}.`);
    const refresh = input.refresh ?? false;
    if (typeof refresh !== "boolean") return toolError("refresh must be true or false.");

    try {
      const [[limits, config], timeZone] = await (refresh ? refreshAll() : readAll(false));
      const providers = mergeProviderUsageWithConfig(parseProviderUsageLimits(limits.value), config.value);
      // An empty list would read as "no limits", so say when it only means that nothing could be read.
      const sources = [limits, config].filter((source) => source.value !== null);
      if (sources.length === 0 || (providers.length === 0 && (limits.failed || config.failed))) return toolError(READ_FAILED);

      const shown = providers.filter((provider) => lab === "all" || provider.lab === lab).map(providerView);
      const warnings = [
        ...(limits.failed ? ["Live limits could not be read; showing what T3's provider config last recorded."] : []),
        ...(config.failed ? ["Provider config could not be read; some accounts, names or windows may be missing."] : []),
      ];
      log(`usage_limits: ${context.auth.botSlug} read ${shown.length} provider(s) (${lab})`);
      return toolJson({
        // The older of the two reads, so a cached half never looks newer than it is.
        updatedAt: new Date(Math.min(...sources.map((source) => source.at))).toISOString(),
        timeZone,
        lab,
        providerCount: shown.length,
        providers: shown,
        ...(warnings.length ? { warnings } : {}),
      });
    } catch (error) {
      log(`usage_limits: failed: ${error instanceof Error ? error.name : "unknown error"}`);
      return toolError(READ_FAILED);
    }
  }

  /** Forget everything read so far, the last refresh included: for a new T3 token. */
  function clearCache() {
    lastRefresh = undefined;
    limitsReader.clear();
    configReader.clear();
  }

  return { call, clearCache };
}

/** Ready-to-wire `ExtraTools` bundle for `createGatewayMcpServices`. */
export function createUsageLimitsExtraTools(deps: UsageLimitsToolsDeps): ExtraTools & { clearCache: () => void } {
  return {
    tools: USAGE_LIMITS_MCP_TOOLS,
    instructions: USAGE_LIMITS_MCP_INSTRUCTIONS,
    ...createUsageLimitsTools(deps),
  };
}
