/**
 * Helpers for the gentle stale-version nudge shown when an install is 5+ releases behind.
 * Kept React-free so tests can exercise version math and dismissal persistence directly.
 */

export const STALE_UPDATE_THRESHOLD = 5;
export const STALE_UPDATE_DISMISSED_KEY = "threebot.staleUpdateDismissed";

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (typeof raw !== "string") return null;
  const match = SEMVER.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  return { major, minor, patch, prerelease: match[4] ?? null };
}

/**
 * How many releases behind `current` is compared to `latest`:
 * - Same major & minor: `Math.max(0, latestPatch - currentPatch)` (e.g. `0.1.35` -> `0.1.56` = `21`).
 * - Behind by a major or minor version (e.g. `0.1.55` -> `0.2.0`): `Infinity` (always >= threshold).
 * - Equal, ahead, or invalid version strings (including `0.1.56-nightly.*` vs `0.1.55`): `0`.
 */
export function releasesBehind(current: string | null | undefined, latest: string | null | undefined): number {
  const cur = parseSemver(current);
  const lat = parseSemver(latest);
  if (!cur || !lat) return 0;

  if (lat.major !== cur.major) return lat.major > cur.major ? Number.POSITIVE_INFINITY : 0;
  if (lat.minor !== cur.minor) return lat.minor > cur.minor ? Number.POSITIVE_INFINITY : 0;
  if (lat.patch <= cur.patch) return 0;
  const diff = lat.patch - cur.patch;
  // A prerelease (e.g. 0.1.55-nightly.*) precedes its final patch release (0.1.55), so a stable
  // 0.1.50 install is 4 releases behind 0.1.55-nightly.*, not 5.
  return !cur.prerelease && lat.prerelease ? Math.max(0, diff - 1) : diff;
}

export function isStaleUpdate(current: string | null | undefined, latest: string | null | undefined): boolean {
  return releasesBehind(current, latest) >= STALE_UPDATE_THRESHOLD;
}

function normalizeVersionKey(version: string | null | undefined): string {
  return typeof version === "string" ? version.trim().replace(/^v/i, "") : "";
}

function defaultStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function readDismissedStaleVersion(
  storage: Pick<Storage, "getItem"> | null | undefined = defaultStorage(),
): string | null {
  try {
    const value = normalizeVersionKey(storage?.getItem(STALE_UPDATE_DISMISSED_KEY));
    return value || null;
  } catch {
    return null;
  }
}

export function dismissStaleVersion(
  version: string,
  storage: Pick<Storage, "setItem"> | null | undefined = defaultStorage(),
): void {
  const clean = normalizeVersionKey(version);
  if (!clean) return;
  try {
    storage?.setItem(STALE_UPDATE_DISMISSED_KEY, clean);
  } catch {
    // Ignore private-mode / quota failures.
  }
}

export function isStaleVersionDismissed(
  version: string | null | undefined,
  storage: Pick<Storage, "getItem"> | null | undefined = defaultStorage(),
): boolean {
  const clean = normalizeVersionKey(version);
  if (!clean) return false;
  return readDismissedStaleVersion(storage) === clean;
}
