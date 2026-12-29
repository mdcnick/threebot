// GET /api/usage/accounts: T3's per-account usage summary (`server.getUsageSummary`).
//
// T3 serves it only to a token with the `diagnostics:read` permission. A Threebot token issued before T3
// asked for it is refused with EnvironmentAuthorizationError on every call; that is a standing state, not
// an outage. So a refusal is logged once, answered as "unavailable" (200, no accounts) and not asked again
// for a while; other failures are logged at most once a minute and answered 502.
import { createThrottledLog, isTransientT3Error, t3AuthorizationError } from "./t3-transient.mts";

export type UsageAccountsAnswer = { status: number; body: Record<string, unknown> };
/** How long a refused token is not asked again. A new token (setup) or a restart asks at once. */
export const USAGE_ACCOUNTS_DENIED_TTL_MS = 10 * 60 * 1000;

export function createUsageAccountsReader<Accounts>({ summary, toAccounts, log = (line: string) => console.log(line), now = () => Date.now(), deniedTtlMs = USAGE_ACCOUNTS_DENIED_TTL_MS }: {
  summary: (params: { sinceDay: string; untilDay: string; timeZone: string; provisional: true }) => Promise<{ buckets?: unknown } | null>;
  toAccounts: (buckets: unknown) => Accounts;
  log?: (line: string) => void;
  now?: () => number;
  deniedTtlMs?: number;
}) {
  const throttled = createThrottledLog(log, { now });
  let denied: { at: number; permission: string | null } | null = null;
  const unavailable = (window: { since: string; until: string; timeZone: string }, permission: string | null): UsageAccountsAnswer => ({
    status: 200,
    body: { ...window, accounts: [], available: false, reason: "missing_permission", ...(permission ? { permission } : {}) },
  });

  return {
    /** Forget a refusal, e.g. after a new T3 token is saved. */
    clear() { denied = null; },
    async read(window: { since: string; until: string; timeZone: string }): Promise<UsageAccountsAnswer> {
      if (denied && now() - denied.at < deniedTtlMs) return unavailable(window, denied.permission);
      try {
        const result = await summary({ sinceDay: window.since, untilDay: window.until, timeZone: window.timeZone, provisional: true });
        if (denied) log("usage accounts: T3 now allows the usage summary");
        denied = null;
        throttled.recover("error", "usage accounts: T3 answers again");
        return { status: 200, body: { ...window, accounts: toAccounts(result?.buckets) } };
      } catch (error) {
        const refusal = t3AuthorizationError(error);
        if (refusal) {
          if (!denied) {
            log(`usage accounts: T3 refused the usage summary: Threebot's T3 token lacks the ${refusal.permission ?? "required"} permission. ` +
              `Per-account usage stays unavailable until the token has it; not asking again for ${Math.round(deniedTtlMs / 60_000)} min.`);
          }
          denied = { at: now(), permission: refusal.permission };
          return unavailable(window, refusal.permission);
        }
        // T3's error text can carry local paths; keep it in the log, not the response.
        throttled.warn("error", `usage accounts: ${isTransientT3Error(error) ? "T3 unreachable: " : ""}${String((error as Error)?.message ?? error)}`.slice(0, 200));
        return { status: 502, body: { error: "Usage summary unavailable. Try again in a moment." } };
      }
    },
  };
}
