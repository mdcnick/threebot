// Exponential slowdown login backoff limiter and THREEBOT_TRUST_LOCAL policy helpers.
// Replaces hard 15-minute IP lockouts with capped per-key exponential backoff
// (default: 0, 0, 0, 500ms, 1s, 2s, 4s, 8s, capped at 15s) so a misbehaving client
// cannot DoS-lock the owner's browser out of login.
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";

export const DEFAULT_FREE_ATTEMPTS = 3;
export const DEFAULT_BASE_DELAY_MS = 500;
export const DEFAULT_MAX_DELAY_MS = 15_000;
export const DEFAULT_DECAY_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_KEYS = 10_000;

export interface LoginLimiterOptions {
  /** Number of initial failed attempts with 0ms delay. Defaults to 3. */
  freeAttempts?: number;
  /** First non-zero backoff delay in ms (doubles each subsequent failure). Defaults to 500ms. */
  baseDelayMs?: number;
  /** Hard cap on backoff delay in ms. Defaults to 15_000ms (15s). */
  maxDelayMs?: number;
  /** Period of inactivity after which a key's failure count resets. Defaults to 15 minutes. */
  decayMs?: number;
  /** Maximum distinct keys tracked simultaneously to prevent unbounded memory growth. Defaults to 10_000. */
  maxKeys?: number;
  /** Injectable clock for deterministic unit tests. */
  now?: () => number;
  /** Injectable sleep implementation for `waitIfNeeded`. */
  sleep?: (ms: number) => Promise<void>;
}

export interface LoginLimitState {
  allowed: boolean;
  retryAfterMs: number;
  retryAfterSeconds: number;
  failures: number;
  nextAllowedAt: number;
}

export interface LoginFailureResult {
  failures: number;
  delayMs: number;
  nextAllowedAt: number;
}

interface LimiterEntry {
  failures: number;
  lastFailureAt: number;
  nextAllowedAt: number;
}

export interface LoginLimiter {
  delayFor(failures: number): number;
  check(key: string): LoginLimitState;
  recordFailure(key: string): LoginFailureResult;
  recordSuccess(key: string): void;
  waitIfNeeded(key: string): Promise<number>;
  inspect(key: string): LoginLimitState;
  prune(at?: number): number;
  clear(key?: string): void;
  size(): number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Create a per-key exponential backoff login limiter.
 * Default schedule after consecutive failures: 0, 0, 0, 500ms, 1s, 2s, 4s, 8s, 15s (capped).
 */
export function createLoginLimiter(options: LoginLimiterOptions = {}): LoginLimiter {
  const freeAttempts = Math.max(0, Math.floor(options.freeAttempts ?? DEFAULT_FREE_ATTEMPTS));
  const baseDelayMs = Math.max(1, Math.floor(options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS));
  const maxDelayMs = Math.max(baseDelayMs, Math.floor(options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS));
  const decayMs = Math.max(maxDelayMs, Math.floor(options.decayMs ?? DEFAULT_DECAY_MS));
  const maxKeys = Math.max(1, Math.floor(options.maxKeys ?? DEFAULT_MAX_KEYS));
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;

  const entries = new Map<string, LimiterEntry>();

  function delayFor(failures: number): number {
    if (!Number.isFinite(failures) || failures <= freeAttempts) return 0;
    const exponent = Math.min(30, Math.floor(failures - freeAttempts - 1));
    return Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
  }

  function prune(at = now()): number {
    let removed = 0;
    for (const [key, entry] of entries) {
      if (at - entry.lastFailureAt >= decayMs && at >= entry.nextAllowedAt) {
        entries.delete(key);
        removed++;
      }
    }
    while (entries.size > maxKeys) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
      removed++;
    }
    return removed;
  }

  function getActive(key: string, at: number): LimiterEntry | null {
    const entry = entries.get(key);
    if (!entry) return null;
    if (at - entry.lastFailureAt >= decayMs && at >= entry.nextAllowedAt) {
      entries.delete(key);
      return null;
    }
    return entry;
  }

  function check(key: string): LoginLimitState {
    const at = now();
    const entry = getActive(key, at);
    if (!entry) {
      return { allowed: true, retryAfterMs: 0, retryAfterSeconds: 0, failures: 0, nextAllowedAt: 0 };
    }
    const retryAfterMs = Math.max(0, entry.nextAllowedAt - at);
    return {
      allowed: retryAfterMs === 0,
      retryAfterMs,
      retryAfterSeconds: retryAfterMs > 0 ? Math.ceil(retryAfterMs / 1000) : 0,
      failures: entry.failures,
      nextAllowedAt: entry.nextAllowedAt,
    };
  }

  function recordFailure(key: string): LoginFailureResult {
    const at = now();
    prune(at);
    const existing = getActive(key, at);
    const failures = existing ? existing.failures + 1 : 1;
    const delayMs = delayFor(failures);
    const nextAllowedAt = at + delayMs;
    // Re-insert so Map iteration order tracks recency for bounded eviction.
    entries.delete(key);
    entries.set(key, { failures, lastFailureAt: at, nextAllowedAt });
    while (entries.size > maxKeys) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    return { failures, delayMs, nextAllowedAt };
  }

  function recordSuccess(key: string): void {
    entries.delete(key);
  }

  async function waitIfNeeded(key: string): Promise<number> {
    const state = check(key);
    if (state.allowed || state.retryAfterMs <= 0) return 0;
    await sleep(state.retryAfterMs);
    return state.retryAfterMs;
  }

  function clear(key?: string): void {
    if (key === undefined) entries.clear();
    else entries.delete(key);
  }

  function size(): number {
    prune();
    return entries.size;
  }

  return {
    delayFor,
    check,
    recordFailure,
    recordSuccess,
    waitIfNeeded,
    inspect: check,
    prune,
    clear,
    size,
  };
}

// ---------- THREEBOT_TRUST_LOCAL policy helpers ----------

const LOOPBACK_ADDR = /^(?:127(?:\.\d{1,3}){3}|::1|::ffff:127(?:\.\d{1,3}){3})$/i;
const PROXY_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
  "x-real-ip",
  "cf-ray",
  "cf-connecting-ip",
  "cf-access-jwt-assertion",
  "tailscale-user-login",
] as const;

export function isLoopbackAddress(address: string | null | undefined): boolean {
  if (typeof address !== "string") return false;
  return LOOPBACK_ADDR.test(address.trim());
}

export function isLoopbackHostHeader(hostHeader: string | string[] | undefined): boolean {
  if (hostHeader === undefined) return true;
  if (Array.isArray(hostHeader)) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return false;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return false;
    }
    const host = parsed.hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

export function hasProxyHeaders(headers: IncomingHttpHeaders): boolean {
  for (const name of PROXY_HEADERS) {
    const value = headers[name];
    if (typeof value === "string" && value.trim().length > 0) return true;
    if (Array.isArray(value) && value.some((item) => item.trim().length > 0)) return true;
  }
  return false;
}

/** Whether any proxy header is there at all, an empty one included: stricter than `hasProxyHeaders`, for tool servers no proxy may front. */
export function fromProxy(headers: IncomingHttpHeaders): boolean {
  return PROXY_HEADERS.some((name) => headers[name] !== undefined);
}

/**
 * True only when a request arrived directly over loopback without any proxy/tunnel
 * forwarding headers and with a loopback Host header (defending against DNS rebinding).
 */
export function isDirectLocalRequest(req: Pick<IncomingMessage, "headers" | "socket">): boolean {
  const remote = req.socket?.remoteAddress;
  if (!isLoopbackAddress(remote)) return false;
  if (hasProxyHeaders(req.headers)) return false;
  if (!isLoopbackHostHeader(req.headers.host)) return false;
  return true;
}

/**
 * Explicit opt-in check for `THREEBOT_TRUST_LOCAL` (defaults to false).
 * Accepts `"1"` or `"true"` (case-insensitive).
 */
export function trustLocalEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = (env.THREEBOT_TRUST_LOCAL ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export interface TrustLocalOptions {
  env?: Readonly<Record<string, string | undefined>>;
  /** Explicit override taking precedence over `env.THREEBOT_TRUST_LOCAL`. */
  trustLocal?: boolean;
}

/**
 * Policy gate for `THREEBOT_TRUST_LOCAL`: returns true ONLY when local trust is
 * explicitly enabled AND the request is a direct, unproxied loopback request.
 */
export function isTrustedLocalRequest(
  req: Pick<IncomingMessage, "headers" | "socket">,
  options: TrustLocalOptions = {},
): boolean {
  const enabled = options.trustLocal ?? trustLocalEnabled(options.env);
  if (!enabled) return false;
  return isDirectLocalRequest(req);
}
