// Verifies Cloudflare Access tokens (Cf-Access-Jwt-Assertion header or CF_Authorization cookie).
// A valid token for an allowed email lets a request skip the app password.
//
// The team's signing keys come from /cdn-cgi/access/certs and are cached for an hour. A refresh is shared by
// every request that needs it; once the hour is up, requests keep verifying against the held keys while it
// runs, and one that fails (a timeout, a 5xx) keeps them, retrying after a short backoff, so a blip at
// Cloudflare doesn't sign everyone out. It still
// fails closed when no key was ever loaded, when the held keys are too old, and when a token names a key
// this verifier doesn't hold and the refresh for it fails.
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { createThrottledLog } from "./t3-transient.mts";

/** Keys younger than this are used without asking Cloudflare. */
export const ACCESS_KEYS_TTL_MS = 60 * 60 * 1000;
/** After a failed refresh, how long the held keys are used before asking again. */
export const ACCESS_REFRESH_BACKOFF_MS = 60 * 1000;
/** With no keys at all, how long a failed first load waits before the next try (requests fail closed meanwhile). */
export const ACCESS_COLD_BACKOFF_MS = 5 * 1000;
/** Held keys older than this are no longer trusted, even when Cloudflare can't be reached. */
export const ACCESS_KEYS_MAX_STALE_MS = 24 * 60 * 60 * 1000;
/** An unknown `kid` asks Cloudflare at most this often. */
const UNKNOWN_KID_INTERVAL_MS = 30 * 1000;

export function createAccessVerifier({ teamDomain, aud, emails, fetchImpl = fetch, now = () => Date.now(), log = (line: string) => console.error(line), timeoutMs = 5000 }: {
  teamDomain?: string; aud?: string; emails?: string[];
  fetchImpl?: (url: string, init: RequestInit) => Promise<{ ok: boolean; status?: number; json(): Promise<any> }>;
  now?: () => number;
  log?: (line: string) => void;
  timeoutMs?: number;
}) {
  if (!teamDomain || !aud || !emails?.length) return null;
  const issuer = `https://${teamDomain}`;
  const certsUrl = `${issuer}/cdn-cgi/access/certs`;
  const allowed = new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean));
  let keys = new Map<string, KeyObject>();
  /** When `keys` was last loaded; 0 before the first success. */
  let fetchedAt = 0;
  /** When the last refresh attempt started (success or not), and when the last one failed. */
  let attemptedAt = 0;
  let failedAt = 0;
  let inflight: Promise<void> | null = null;
  // Failures are logged at most once a minute, whatever the backoff (a cold start retries every 5 s).
  const quiet = createThrottledLog(log, { now });

  /** One refresh at a time: concurrent requests wait on the same fetch. */
  function refresh(): Promise<void> {
    if (inflight) return inflight;
    attemptedAt = now();
    const task = (async () => {
      try {
        const res = await fetchImpl(certsUrl, { signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) throw new Error(`Access certs ${res.status}`);
        const body = await res.json();
        const next = new Map<string, KeyObject>();
        // One key this Node can't import must not throw away the rest.
        for (const jwk of Array.isArray(body?.keys) ? body.keys : []) {
          if (!jwk?.kid) continue;
          try { next.set(jwk.kid, createPublicKey({ key: jwk, format: "jwk" })); } catch { /* skipped */ }
        }
        if (!next.size) throw new Error("Access certs had no keys");
        quiet.recover("certs", "[access] certs loaded again");
        keys = next;
        fetchedAt = now();
        failedAt = 0;
      } catch (error) {
        failedAt = now();
        // One line per failed fetch; the backoff below keeps that to at most one a minute.
        const usable = keys.size && !tooStale();
        quiet.warn("certs", `[access] could not load certs: ${(error as Error).message}${usable ? `; using the keys from ${Math.round((now() - fetchedAt) / 60_000)} min ago, retrying in ${ACCESS_REFRESH_BACKOFF_MS / 1000} s` : ""}`);
        throw error;
      }
    })().finally(() => { if (inflight === task) inflight = null; });
    inflight = task;
    return task;
  }

  const tooStale = () => now() - fetchedAt > ACCESS_KEYS_MAX_STALE_MS;
  const backingOff = (ms: number) => failedAt > 0 && now() - failedAt < ms;

  /** Makes sure keys are loaded for `kid`. Throws only when a request must fail closed. */
  async function ensureKeys(kid: string) {
    const fresh = keys.size > 0 && now() - fetchedAt < ACCESS_KEYS_TTL_MS;
    if (!fresh) {
      if (!keys.size || tooStale()) {
        // Nothing usable held: this request depends on the fetch.
        if (backingOff(ACCESS_COLD_BACKOFF_MS) && !inflight) throw new Error("Access certs unavailable");
        await refresh();
      } else if (!backingOff(ACCESS_REFRESH_BACKOFF_MS)) {
        // Scheduled refresh with good keys in hand: refresh in the background and answer from the held
        // keys now (stale-while-revalidate); a failure keeps them and backs off.
        void refresh().catch(() => {});
      }
    }
    if (keys.has(kid)) return;
    // A kid this verifier doesn't hold (a key rotation, or a forged header): ask again, but not too often.
    if (now() - attemptedAt < UNKNOWN_KID_INTERVAL_MS && !inflight) return;
    await refresh();
  }

  const b64 = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

  /** Returns the verified email, or null. */
  return async function verifyAccessToken(token: unknown): Promise<string | null> {
    if (typeof token !== "string" || token.length > 8192) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    let header, claims;
    try {
      header = JSON.parse(b64(parts[0]).toString("utf8"));
      claims = JSON.parse(b64(parts[1]).toString("utf8"));
    } catch {
      return null;
    }
    if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) return null;
    try {
      await ensureKeys(header.kid);
    } catch {
      return null; // logged by refresh (or held back by its backoff)
    }
    if (tooStale()) return null;
    const key = keys.get(header.kid);
    if (!key) return null;
    const ok = verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, b64(parts[2]));
    if (!ok) return null;
    const t = Math.floor(now() / 1000);
    const audOk = Array.isArray(claims.aud) ? claims.aud.includes(aud) : claims.aud === aud;
    if (!audOk || claims.iss !== issuer) return null;
    if (typeof claims.exp !== "number" || claims.exp + 30 < t) return null;
    if (typeof claims.nbf === "number" && claims.nbf - 30 > t) return null;
    const email = String(claims.email ?? "").toLowerCase();
    return allowed.has(email) ? email : null;
  };
}

export function accessTokenFrom(req: IncomingMessage, cookies: Record<string, string | undefined>) {
  return req.headers["cf-access-jwt-assertion"] || cookies.CF_Authorization || null;
}
