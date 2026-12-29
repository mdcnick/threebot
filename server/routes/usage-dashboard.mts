// Gateway HTTP routes for the normalized Usage Dashboard contract:
//   GET /api/usage/dashboard[?lab=all|anthropic|google|openai|xai|other&days=7&refresh=1]
//
// Combines local Bot usage rows (`server/bot-usage.mts`) with T3 Code's `providerUsageLimits`
// (and optional `server.getConfig()` provider metadata) plus `server.getUsageSummary` account
// totals, caching T3 reads briefly and degrading cleanly when limits or T3 RPCs are unavailable.
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { accountsFromBuckets, usageDays, type AccountUsage, type UsageRow } from "../bot-usage.mts";
import { t3AuthorizationError } from "../t3-transient.mts";
import { withTimeout } from "../timeout.mts";
import {
  buildUsageDashboard,
  parseLabFilter,
  type UsageBotMeta,
  type UsageDashboardResponse,
} from "../usage-dashboard.mts";
import type { SendFn } from "./router.mts";

export type UsageLedgerRowsSnapshot = {
  since: string;
  until: string;
  timeZone: string;
  ledgerSince: string;
  days: string[];
  rows: UsageRow[];
};

export type UsageDashboardRoutesDeps = {
  /** Reads aggregated local Bot usage rows (e.g. `usagePass.rows`). */
  readUsageRows: (options: { days: number; timeZone?: string }) => Promise<UsageLedgerRowsSnapshot>;
  /** Optional ledger refresh trigger (e.g. `usagePass.refresh`), bounded by a short wait. */
  refreshUsage?: () => Promise<unknown>;
  /** Last ledger refresh timestamp in ms (e.g. `() => usagePass.lastPassAt`). */
  getLastUsagePassAt?: () => number;
  /** Lists active Bots for display names and Threebot accent colors in `By Bot`. */
  listBots?: () => Promise<readonly UsageBotMeta[]>;
  /** Reads T3 `server.getProviderUsageLimits`, `server.getConfig`, or `{ limits, config }`. Failures degrade cleanly. */
  readProviderUsageLimits?: () => Promise<unknown>;
  /** Optional T3 `server.getConfig` reader for driver, external links, checkedAt, and unavailable providers when `readProviderUsageLimits` returns flat limits. */
  readProviderConfig?: () => Promise<unknown>;
  /** Optional T3 `server.getUsageSummary` call for USD cost estimates and all-account comparison. */
  readUsageSummary?: (params: {
    sinceDay: string;
    untilDay: string;
    timeZone: string;
    provisional?: boolean;
  }) => Promise<{ buckets?: unknown } | readonly AccountUsage[] | null>;
  /** Resolves user timezone preference (falls back to host timezone). */
  getTimeZone?: () => Promise<string | undefined>;
  /** Gateway JSON responder; falls back to a standalone JSON writer when omitted. */
  send?: SendFn;
  /** Clock override for deterministic tests. */
  now?: () => number;
  /** Where a refused usage summary is reported, once per refusal (default console.log). */
  log?: (line: string) => void;
  /** Short TTL cache for T3 RPC reads to avoid wasted network calls (default 30_000 ms; 0 disables). */
  cacheTtlMs?: number;
  /** Per-call timeout for optional T3 RPC calls (default 5_000 ms). */
  t3TimeoutMs?: number;
  /** Max time to wait for a stale ledger refresh before answering with current rows (default 5_000 ms). */
  refreshWaitMs?: number;
  /** Age threshold before triggering a ledger refresh (default 120_000 ms). */
  refreshStaleMs?: number;
};

const DASHBOARD_PATH = "/api/usage/dashboard";
/** How long a usage summary refused for a missing permission is not asked again. */
export const USAGE_SUMMARY_DENIED_TTL_MS = 10 * 60 * 1000;

function defaultSend(res: ServerResponse, status: number, body: unknown, headers: OutgoingHttpHeaders = {}): void {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  const isHead = (res.req?.method ?? "GET").toUpperCase() === "HEAD";
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": payload.length,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(isHead ? undefined : payload);
}

function parseDaysParam(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") return 7;
  if (!/^\d{1,3}$/.test(raw.trim())) return null;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) return null;
  return parsed;
}

function parseRefreshParam(raw: string | null): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

function normalizeAccounts(value: { buckets?: unknown } | readonly AccountUsage[] | null | undefined): {
  available: boolean;
  accounts: AccountUsage[];
} {
  if (value === null || value === undefined) return { available: false, accounts: [] };
  if (Array.isArray(value)) return { available: true, accounts: [...value] };
  if (typeof value === "object") {
    const buckets = "buckets" in value ? value.buckets : undefined;
    return { available: true, accounts: accountsFromBuckets(buckets) };
  }
  return { available: false, accounts: [] };
}

/**
 * Create composable HTTP routes for the normalized Usage Dashboard:
 * `GET /api/usage/dashboard?lab=all|anthropic|google|openai|xai|other&days=7[&refresh=1]`
 */
export function createUsageDashboardRoutes(deps: UsageDashboardRoutesDeps) {
  const send = deps.send ?? defaultSend;
  const now = deps.now ?? Date.now;
  const cacheTtlMs = Math.max(0, deps.cacheTtlMs ?? 30_000);
  const t3TimeoutMs = Math.max(250, deps.t3TimeoutMs ?? 5_000);
  const refreshWaitMs = Math.max(100, deps.refreshWaitMs ?? 5_000);
  const refreshStaleMs = Math.max(0, deps.refreshStaleMs ?? 120_000);
  const log = deps.log ?? ((line: string) => console.log(line));
  /**
   * When T3 last refused the usage summary for lack of a permission (EnvironmentAuthorizationError). That is a
   * standing property of the token, so it isn't asked again for a while; a user's refresh asks once.
   */
  let summaryDeniedAt: number | null = null;

  const summaryCache = new Map<string, { at: number; available: boolean; value: AccountUsage[] }>();
  const summaryInflight = new Map<string, Promise<{ available: boolean; accounts: AccountUsage[] }>>();

  // Keep the two upstream sources independent. A failed limits RPC must still
  // allow a config-only T3 to report its windows, and vice versa.
  function providerReader(read: (() => Promise<unknown>) | undefined, label: string) {
    let cached: { at: number; value: unknown } | undefined;
    let pending: Promise<unknown> | undefined;
    return {
      clear() { cached = pending = undefined; },
      read(force = false) {
        if (!read) return null;
        if (!force && pending) return pending;
        if (!force && cached && now() - cached.at < cacheTtlMs) return cached.value;
        if (force) cached = undefined;
        const task: Promise<unknown> = withTimeout(Promise.resolve().then(read), t3TimeoutMs, label)
          .then(value => {
            if (pending === task && cacheTtlMs > 0) cached = { at: now(), value };
            return value;
          })
          .catch(() => cached?.value ?? null)
          .finally(() => { if (pending === task) pending = undefined; });
        pending = task;
        return task;
      },
    };
  }
  const limits = providerReader(deps.readProviderUsageLimits, "T3 provider limits timed out");
  const config = providerReader(deps.readProviderConfig, "T3 provider config timed out");

  async function readCachedAccounts(
    sinceDay: string,
    untilDay: string,
    timeZone: string,
    forceRefresh = false,
  ): Promise<{ available: boolean; accounts: AccountUsage[] }> {
    if (!deps.readUsageSummary) return { available: false, accounts: [] };
    if (!forceRefresh && summaryDeniedAt !== null && now() - summaryDeniedAt < USAGE_SUMMARY_DENIED_TTL_MS) return { available: false, accounts: [] };
    const key = `${sinceDay}|${untilDay}|${timeZone}`;
    const current = now();
    const cached = summaryCache.get(key);
    if (!forceRefresh && cacheTtlMs > 0 && cached && current - cached.at < cacheTtlMs) {
      return { available: cached.available, accounts: cached.value };
    }
    const existing = !forceRefresh ? summaryInflight.get(key) : undefined;
    if (existing) return existing;
    const task = withTimeout(
      deps.readUsageSummary({ sinceDay, untilDay, timeZone, provisional: true }),
      t3TimeoutMs,
      "T3 usage summary timed out",
    )
      .then((raw) => {
        const result = normalizeAccounts(raw);
        summaryDeniedAt = null;
        if (summaryInflight.get(key) === task && cacheTtlMs > 0 && result.available) {
          summaryCache.set(key, { at: now(), available: true, value: result.accounts });
          if (summaryCache.size > 12) {
            const oldest = summaryCache.keys().next().value;
            if (oldest !== undefined) summaryCache.delete(oldest);
          }
        }
        return result;
      })
      .catch((error) => {
        const refusal = t3AuthorizationError(error);
        if (refusal) {
          if (summaryDeniedAt === null) log(`usage dashboard: T3 refused the usage summary: Threebot's T3 token lacks the ${refusal.permission ?? "required"} permission; showing usage without per-account totals.`);
          summaryDeniedAt = now();
          return { available: false, accounts: [] };
        }
        return cached ? { available: cached.available, accounts: cached.value } : { available: false, accounts: [] };
      })
      .finally(() => {
        if (summaryInflight.get(key) === task) summaryInflight.delete(key);
      });
    summaryInflight.set(key, task);
    return task;
  }

  async function buildPayload(options: {
    lab: ReturnType<typeof parseLabFilter>;
    days: number;
    refresh?: boolean;
  }): Promise<UsageDashboardResponse> {
    const lab = options.lab ?? "all";
    const requestedDays = options.days;
    const forceRefresh = options.refresh === true;
    if (forceRefresh) clearReads();

    // Trigger a bounded refresh if the ledger pass is stale, matching `/api/usage/bots`.
    if (deps.refreshUsage) {
      const lastPass = deps.getLastUsagePassAt?.() ?? 0;
      if (forceRefresh || now() - lastPass > refreshStaleMs) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          deps.refreshUsage().catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, refreshWaitMs);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
    }

    const rawZone = await deps.getTimeZone?.().catch(() => undefined);
    const timeZone = rawZone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;

    // Request 30 days from the in-memory ledger so a 7-day provider reset window (e.g. 8 inclusive
    // calendar dates Dec 8 – Dec 15) never clips its opening day before `buildUsageDashboard` slices it.
    const ledgerDays = requestedDays <= 30 ? 30 : requestedDays;
    const rolling = usageDays(requestedDays, timeZone, now());

    const [usageSnapshot, bots, providerUsageLimits, providerConfig, accountsResult] = await Promise.all([
      deps.readUsageRows({ days: ledgerDays, timeZone }),
      deps.listBots ? deps.listBots().catch(() => []) : Promise.resolve([]),
      limits.read(forceRefresh),
      config.read(forceRefresh),
      readCachedAccounts(rolling.since, rolling.until, timeZone, forceRefresh),
    ]);

    return buildUsageDashboard({
      rows: usageSnapshot.rows,
      providerUsageLimits,
      providerConfig,
      accounts: accountsResult.accounts,
      accountsAvailable: accountsResult.available,
      bots,
      lab,
      days: requestedDays,
      timeZone: usageSnapshot.timeZone || timeZone,
      ledgerSince: usageSnapshot.ledgerSince,
      now: now(),
      includeAllLabViews: true,
    });
  }

  function clearReads() {
    limits.clear();
    config.clear();
    summaryInflight.clear();
    summaryCache.clear();
  }
  /** Everything, a remembered refusal included: for a new T3 token. */
  function clearCache() {
    clearReads();
    summaryDeniedAt = null;
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const pathname = url.pathname;
    if (pathname !== DASHBOARD_PATH && pathname !== `${DASHBOARD_PATH}/`) return false;

    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      send(res, 405, { error: "Method not allowed" }, { allow: "GET, HEAD", "cache-control": "no-store" });
      return true;
    }

    const lab = parseLabFilter(url.searchParams.get("lab"));
    if (lab === null) {
      send(
        res,
        400,
        { error: "Invalid lab filter. Use all, anthropic, google, openai, xai, or other." },
        { "cache-control": "no-store" },
      );
      return true;
    }

    const days = parseDaysParam(url.searchParams.get("days"));
    if (days === null) {
      send(
        res,
        400,
        { error: "days must be a whole number between 1 and 90." },
        { "cache-control": "no-store" },
      );
      return true;
    }

    const refresh = parseRefreshParam(url.searchParams.get("refresh"));

    try {
      const payload = await buildPayload({ lab, days, refresh });
      send(res, 200, payload, { "cache-control": "no-store" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Couldn't build usage dashboard.";
      send(res, 500, { error: message.slice(0, 200) }, { "cache-control": "no-store" });
    }
    return true;
  }

  return {
    handle,
    buildPayload,
    clearCache,
  };
}

export type UsageDashboardRoutes = ReturnType<typeof createUsageDashboardRoutes>;
