// T3 Code reads CLIProxyAPI hub quotas itself and publishes them on its config stream as
// `usageLimitSources`. Reading that stream (opt-in, no extra provider poll) is how the usage
// dashboard learns about hub accounts, which never appear in `providers[]`.
import { createHash } from "node:crypto";
import { isProviderConfig } from "../shared/usage.mts";
import { firstStreamValue } from "./t3-adapter.mts";
import type { T3Client } from "./t3rpc.mts";

/** Ask for hub sources, skip keybindings and per-workspace state the dashboard never reads. */
const STREAM_INPUT = { usageLimitSources: true, omitKeybindings: true, workspaceSnapshotsOnDemand: true };
/** How long a cold dashboard read waits for the snapshot and the sources frame that may follow it. */
export const HUB_CONFIG_WAIT_MS = 2_000;
/** Prefix for the synthetic provider ids hub rows carry, so they never collide with a real instance. */
const ROW_PREFIX = "hub-";
/** One plain line for a failed source: T3's own error can quote the hub URL or its key. */
export const HUB_SOURCE_FAILED_NOTE = "Hub usage limits weren't available for this read; showing native provider rows only.";

export type HubReaderOptions = {
  /** Bound on the config stream phase (snapshot plus the follow-up sources frame). */
  timeoutMs?: number;
  /** Bound on the `server.getConfig` fallback when the stream is unavailable or empty. */
  fallbackTimeoutMs?: number;
  /** Called at most once per read, when a source arrived with an error. */
  onSourceFailed?: () => void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A stable, opaque row id: the same hub account keeps its row, and no identifier leaves the server. */
export function hubRowId(sourceId: unknown, driver: string, accountId: string): string {
  const key = JSON.stringify([typeof sourceId === "string" ? sourceId : "", driver, accountId]);
  return `${ROW_PREFIX}${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}

/** T3's driver ids as the app spells them (the same names as `web/src/lib/skillsApi.ts`). */
const DRIVER_LABELS: Record<string, string> = {
  codex: "Codex",
  claudeAgent: "Claude",
  claude: "Claude",
  cursor: "Cursor",
  pi: "Pi",
  antigravity: "Antigravity",
  gemini: "Gemini",
};

function driverLabel(driver: string): string {
  return DRIVER_LABELS[driver] ?? driver.charAt(0).toUpperCase() + driver.slice(1);
}

/**
 * Map `usageLimitSources[].accounts[]` to synthetic provider rows the dashboard already parses:
 * `usageLimits` goes through untouched (windows, checkedAt, resetCredits, unavailable), while the
 * account's id, email and workspace never do. `kind: "http"` sources are a separate follow-up.
 */
export function hubAccountRows(
  sources: readonly unknown[],
  onSourceFailed?: () => void,
): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let noted = false;
  const noteFailedSource = () => {
    if (noted) return;
    noted = true;
    onSourceFailed?.();
  };
  const hubs = (Array.isArray(sources) ? sources : [])
    .filter((source) => isRecord(source) && source.kind === "cliproxy" && !(typeof source.error === "string" && source.error.trim()));
  // Two hubs, or two accounts on one hub, can read exactly the same; the source's own label is the
  // only non-identifying hint when there is more than one hub to tell apart.
  const showSourceLabel = hubs.length > 1;

  for (const source of Array.isArray(sources) ? sources : []) {
    if (!isRecord(source) || source.kind !== "cliproxy") continue;
    // The source's error text can carry a hub URL or credential detail; drop it instead of echoing it.
    if (typeof source.error === "string" && source.error.trim()) {
      noteFailedSource();
      continue;
    }
    const sourceLabel = showSourceLabel && typeof source.label === "string" ? source.label.trim() : "";
    const accounts = Array.isArray(source.accounts) ? source.accounts : [];
    for (const account of accounts) {
      if (!isRecord(account)) continue;
      const accountId = typeof account.id === "string" ? account.id.trim() : "";
      const driver = typeof account.driver === "string" ? account.driver.trim() : "";
      const limits = isRecord(account.usageLimits) ? account.usageLimits : null;
      if (!accountId || !driver || !limits) continue;
      const id = hubRowId(source.id, driver, accountId);
      if (seen.has(id)) continue;
      seen.add(id);
      const checkedAt = typeof limits.checkedAt === "string" ? limits.checkedAt : source.checkedAt;
      const plan = typeof account.plan === "string" ? account.plan.trim() : "";
      // T3 publishes no external usage page for hub accounts, and its own link must not be forwarded.
      const { externalUsage: _external, ...hubLimits } = limits;
      rows.push({
        instanceId: id,
        driver,
        displayName: ["CLIProxyAPI", sourceLabel, driverLabel(driver), plan].filter(Boolean).join(" · "),
        // T3 wants `{ sourceId, accountId, creditId }` to spend one; show the count, not a button.
        resetCreditReadOnly: true,
        usageLimits: { ...hubLimits, ...(typeof checkedAt === "string" ? { checkedAt } : {}) },
      });
    }
  }

  // Rows the dashboard can't tell apart would collapse into one card, so number only the ones that repeat.
  const counts = new Map<string, number>();
  for (const row of rows) {
    const name = String(row.displayName);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const used = new Map<string, number>();
  for (const row of rows) {
    const name = String(row.displayName);
    if ((counts.get(name) ?? 0) < 2) continue;
    const next = (used.get(name) ?? 0) + 1;
    used.set(name, next);
    row.displayName = `${name} ${next}`;
  }
  return rows;
}

/**
 * Read T3's config for the dashboard, with hub accounts appended as extra provider rows.
 * Resolves on a snapshot that already carries `usageLimitSources`, otherwise on the first
 * `usageLimitSourcesUpdated` frame, and always falls back to plain config on older T3 or a timeout.
 */
export async function readConfigWithHubLimits(
  client: Pick<T3Client, "stream" | "call">,
  options: HubReaderOptions = {},
): Promise<Record<string, unknown> | null> {
  const timeoutMs = options.timeoutMs ?? HUB_CONFIG_WAIT_MS;
  const fallbackTimeoutMs = options.fallbackTimeoutMs ?? 5_000;
  let snapshot: Record<string, unknown> | null = null;

  const withHubRows = (config: Record<string, unknown>, sources: readonly unknown[]) => {
    // The raw sources carry account ids and hub error text; only the mapped rows go on.
    const { usageLimitSources: _sources, ...rest } = config;
    // A snapshot with no provider list is a bad answer: giving it one here would make a failed read look good.
    if (!isProviderConfig(rest)) return rest;
    const rows = hubAccountRows(sources, options.onSourceFailed);
    return { ...rest, providers: [...rest.providers, ...rows] };
  };

  try {
    return await firstStreamValue(client, "subscribeServerConfig", STREAM_INPUT, (frame: unknown) => {
      if (!isRecord(frame)) return undefined;
      if (frame.type === "snapshot" && isRecord(frame.config)) {
        snapshot = frame.config;
        // A snapshot that already carries the sources needs no follow-up frame.
        if (Array.isArray(frame.config.usageLimitSources)) return withHubRows(frame.config, frame.config.usageLimitSources);
        return undefined;
      }
      if (frame.type !== "usageLimitSourcesUpdated" || !isRecord(frame.payload) || !snapshot) return undefined;
      const sources = frame.payload.sources;
      return Array.isArray(sources) ? withHubRows(snapshot, sources) : undefined;
    }, timeoutMs);
  } catch {
    // T3 without the stream, a hub that never answered, or a stream that ended early: keep today's dashboard.
    if (snapshot) return snapshot;
    try {
      return (await client.call("server.getConfig", {}, fallbackTimeoutMs)) as Record<string, unknown> | null;
    } catch {
      return null;
    }
  }
}
