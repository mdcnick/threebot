// Authentication routes: /api/login, /api/logout, /api/session.
import { TLSSocket } from "node:tls";
import type { IncomingMessage } from "node:http";
import { randomBytes } from "node:crypto";
import { createLoginLimiter, type LoginLimiter } from "../auth-limiter.mts";
import { tr } from "../i18n.mts";
import { safeEqual } from "../safe-equal.mts";
import { createRouter, type SendFn } from "./router.mts";

const DEVICE_COOKIE = "bot_device";
const DEVICE_MAX_AGE_S = 365 * 24 * 3600;
const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/;

export function createAuthRoutes({
  cookieName,
  makeSession,
  sign,
  passwordRequired,
  passwordMatches,
  authed,
  canLogin,
  onTailnet,
  hasAccess,
  readBody,
  send,
  isHttps,
  limiter = createLoginLimiter({ freeAttempts: 4 }),
  getLocale,
}: {
  cookieName: string;
  makeSession: () => string;
  sign: (value: string) => string;
  passwordRequired: () => Promise<boolean>;
  passwordMatches: (password: string) => Promise<boolean>;
  authed: (req: IncomingMessage) => Promise<boolean>;
  canLogin?: (req: IncomingMessage) => boolean;
  onTailnet?: (req: IncomingMessage) => boolean;
  hasAccess: boolean;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  send: SendFn;
  isHttps: (req: IncomingMessage) => boolean;
  /** Per-client exponential backoff login limiter (replaces hard 15-minute lockouts). */
  limiter?: LoginLimiter;
  /** Optional locale resolver for translated login errors (defaults to exact English strings). */
  getLocale?: (req?: IncomingMessage) => string | Promise<string>;
}) {
  function clientIp(req: IncomingMessage) {
    const peer = req.socket.remoteAddress ?? "?";
    // Only a proxy on this machine (cloudflared, tailscale serve) is trusted to say who the client is.
    // It appends the client it saw as the last hop; earlier entries come from the client and can be anything.
    if (!LOOPBACK.test(peer)) return peer;
    return String(req.headers["x-forwarded-for"] ?? "").split(",").pop()!.trim() || peer;
  }

  // A browser that has signed in before carries a signed device cookie, and its attempts are counted
  // on that device instead of the address. So someone sharing its address (behind the same proxy or
  // NAT) cannot lock it out, and the cookie can only be had by signing in.
  function deviceKey(req: IncomingMessage) {
    const raw = /(?:^|;\s*)bot_device=([^;]*)/.exec(req.headers.cookie ?? "")?.[1] ?? "";
    const i = raw.lastIndexOf(".");
    if (i < 0 || !raw.startsWith("d1.") || !safeEqual(raw.slice(i + 1), sign(`device.${raw.slice(0, i)}`))) return null;
    return `device:${raw.slice(0, i)}`;
  }

  function newDeviceCookie(secure: string) {
    const v = `d1.${randomBytes(16).toString("hex")}`;
    // Signed under its own prefix, so a device cookie never passes as a session (signed bare) or back.
    return `${DEVICE_COOKIE}=${v}.${sign(`device.${v}`)}; HttpOnly; SameSite=Lax; Path=/api/login; Max-Age=${DEVICE_MAX_AGE_S}${secure}`;
  }

  const router = createRouter();

  router.post("/api/login", async ({ req, res }) => {
    if (canLogin && !canLogin(req)) {
      return send(res, 401, { error: "login required" }, { "cache-control": "no-store" });
    }
    const ip = clientIp(req);
    const device = deviceKey(req);
    const key = device ?? ip;
    const state = limiter.check(key);
    const locale = getLocale ? await getLocale(req) : "en";
    if (!state.allowed) {
      const retryAfterSeconds = Math.max(1, state.retryAfterSeconds);
      const error = locale === "en"
        ? `Too many attempts. Try again in ${retryAfterSeconds}s.`
        : tr(locale, "gateway.error.rateLimited");
      return send(
        res,
        429,
        { error, retryAfterMs: state.retryAfterMs, retryAfterSeconds },
        { "retry-after": String(retryAfterSeconds), "cache-control": "no-store" },
      );
    }
    const { password } = await readBody(req, 4096);
    const ok = (!(req.socket instanceof TLSSocket) && !(await passwordRequired())) || (await passwordMatches(password));
    if (!ok) {
      const failure = limiter.recordFailure(key);
      console.warn(`failed login from ${ip}${device ? " (known device)" : ""}`);
      const error = locale === "en" ? "wrong password" : tr(locale, "gateway.error.loginWrongPassword");
      return send(
        res,
        401,
        { error, ...(failure.delayMs > 0 ? { retryAfterMs: failure.delayMs } : {}) },
        { "cache-control": "no-store" },
      );
    }
    limiter.recordSuccess(key);
    const secure = isHttps(req) ? "; Secure" : "";
    const session = `${cookieName}=${makeSession()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 3600}${secure}`;
    return send(res, 200, { ok: true }, { "set-cookie": device ? session : [session, newDeviceCookie(secure)] });
  });

  router.any("/api/session", async ({ req, res }) => {
    const needsPassword = await passwordRequired();
    // Cloudflare's login only helps requests that came through Cloudflare; on the tailnet port, this machine, or the LAN, use the password.
    const accessLogin = hasAccess && !onTailnet?.(req) && !(needsPassword && !req.headers["cf-ray"]);
    return send(res, 200, { authenticated: await authed(req), passwordRequired: needsPassword, accessLogin });
  });

  router.any("/api/logout", ({ res }) => {
    return send(res, 200, { ok: true }, { "set-cookie": `${cookieName}=; Path=/; Max-Age=0` });
  });

  return {
    handle: router.handle,
    clearAttempts: () => limiter.clear(),
  };
}
