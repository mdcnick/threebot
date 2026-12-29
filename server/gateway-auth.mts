// Gateway authentication, session cookies, Cloudflare Access, Tailnet listener lifecycle,
// exponential login backoff limiter, and THREEBOT_TRUST_LOCAL helpers.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import { TLSSocket } from "node:tls";
import http, { type IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { accessTokenFrom, createAccessVerifier } from "./access.mts";
import {
  createLoginLimiter,
  isDirectLocalRequest,
  isTrustedLocalRequest,
  trustLocalEnabled,
  type LoginLimiter,
} from "./auth-limiter.mts";
import { exposureConfig, onTailnet, tailnetUserAllowed } from "./exposure.mts";
import { createAccessStore, createRemoteAccess, createTailscale, remoteAppOrigin } from "./remote-access.mts";
import { hostnameOf, trustedHost, trustedHosts } from "./request-host.mts";
import { allowedOrigins } from "./request-origin.mts";
import { safeEqual } from "./safe-equal.mts";
import { createTailnetPeerVerifier } from "./tailnet-peer.mts";

export { createLoginLimiter, isDirectLocalRequest, isTrustedLocalRequest, trustLocalEnabled };

export const COOKIE = "bot_session";

export function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (!k) continue;
    const value = rest.join("=");
    // Cookies are shared by every port of a host, so another app's `100%` arrives here too. Keep it as it is.
    try { out[k] = decodeURIComponent(value); } catch { out[k] = value; }
  }
  return out;
}

export function isHttps(req: IncomingMessage): boolean {
  return req.headers["x-forwarded-proto"] === "https";
}

export interface GatewayAuthOptions {
  appDir: string;
  dataRoot: string;
  localPort: number;
  envPassword: string;
  appUrl: string;
  secondaryProfile: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  onSessionRotated?: () => void;
}

export async function createGatewayAuth({
  appDir,
  dataRoot,
  localPort,
  envPassword,
  appUrl,
  secondaryProfile,
  env = process.env,
  onSessionRotated,
}: GatewayAuthOptions) {
  const secretPath = path.join(appDir, "session-secret");
  if (!existsSync(secretPath)) await fs.writeFile(secretPath, randomBytes(32).toString("hex"), { mode: 0o600 });
  let sessionSecret = readFileSync(secretPath, "utf8").trim();

  function sign(value: string) {
    return createHmac("sha256", sessionSecret).update(value).digest("hex");
  }

  function makeSession() {
    const exp = Date.now() + 30 * 24 * 3600 * 1000;
    const v = `v1.${exp}`;
    return `${v}.${sign(v)}`;
  }

  function validSession(raw: string | undefined) {
    if (!raw) return false;
    const i = raw.lastIndexOf(".");
    const v = raw.slice(0, i);
    const sig = raw.slice(i + 1);
    const expected = sign(v);
    if (!safeEqual(sig, expected)) return false;
    return Number(v.split(".")[1]) > Date.now();
  }

  /** A new password signs everyone out: sessions from before it stop working. */
  async function rotateSessionSecret() {
    sessionSecret = randomBytes(32).toString("hex");
    await fs.writeFile(secretPath, sessionSecret, { mode: 0o600 });
    onSessionRotated?.();
  }

  async function reloadSessionSecret() {
    sessionSecret = (await fs.readFile(secretPath, "utf8")).trim();
    onSessionRotated?.();
  }

  // Requests that came through Cloudflare Access with a valid token for an allowed email skip the password.
  const accessEmails = (env.CF_ACCESS_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  const verifyAccess = createAccessVerifier({
    teamDomain: env.CF_ACCESS_TEAM_DOMAIN,
    aud: env.CF_ACCESS_AUD,
    emails: accessEmails,
  });

  const originPolicy = { allowed: allowedOrigins(env as NodeJS.ProcessEnv), allowLoopback: !verifyAccess && !secondaryProfile };
  const exposure = exposureConfig(env as NodeJS.ProcessEnv);
  // Ways in that carry no per-host credential also need a Host that DNS rebinding can't fake (request-host.mts).
  const hostsTrusted = trustedHosts(env);
  const refusedHosts = new Set<string>();
  function hostAllowed(req: IncomingMessage, tailnet = false): boolean {
    if (trustedHost(req, hostsTrusted, { tailnet })) return true;
    const name = hostnameOf(req.headers.host).slice(0, 120) || "(none)";
    if (refusedHosts.size < 50 && !refusedHosts.has(name)) {
      refusedHosts.add(name);
      console.warn(`refused sign-in-free access for host ${name}: add it to ALLOWED_HOSTS in .env if that's this machine`);
    }
    return false;
  }
  const tailnetPeer = createTailnetPeerVerifier({ env });
  const refusedTailnetReasons = new Set<string>();
  let warnedTailnetPassword = false;
  function tailnetRequestAllowed(req: IncomingMessage): boolean {
    if (!hostAllowed(req, true)) return false;
    if (!tailnetUserAllowed(req, exposure)) return false;
    const peer = tailnetPeer.verifyPeer(req);
    if (!peer.ok) {
      if (!refusedTailnetReasons.has(peer.reason)) {
        refusedTailnetReasons.add(peer.reason);
        console.warn(`refused tailnet request (${peer.reason}): requests on the tailnet listener must arrive through tailscale serve from another tailnet device`);
      }
      return false;
    }
    return true;
  }
  // TAILNET_PORT=0 with TAILNET_USERS takes any free port, as PORT=0 does; the startup line prints it.
  const envTailnet = exposure.tailnetPort > 0 || (env.TAILNET_PORT === "0" && exposure.tailnetUsers.size > 0);
  const loginLimiter: LoginLimiter = createLoginLimiter();

  let mainServer: http.Server | null = null;
  let tailnetServer: http.Server | null = null;

  // Open WebSockets outlive the cookie or listener that let them in, so access changes close them.
  // Upgrade requests arrive on the server's TCP sockets, so these are net.Sockets (closeTailnet reads localPort).
  const upgraded = new Set<Socket>();
  function dropUpgraded(match: (socket: Socket) => boolean = () => true) {
    for (const socket of upgraded) if (match(socket)) socket.destroy();
  }

  async function openTailnet(port: number, users: string[]) {
    // This port trusts the Tailscale-User-Login header, so only a local `tailscale serve` may reach it.
    if (!users.length) throw new Error("The Tailscale listener needs at least one allowed user");
    exposure.tailnetUsers = new Set(users.map((user) => String(user).toLowerCase()));
    if (tailnetServer && exposure.tailnetPort === port) return;
    await closeTailnet();
    const listener = http.createServer((req, res) => mainServer?.emit("request", req, res));
    listener.on("upgrade", (req, socket, head) => mainServer?.emit("upgrade", req, socket, head));
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(port, "127.0.0.1", resolve);
    });
    tailnetServer = listener;
    exposure.tailnetPort = (listener.address() as AddressInfo).port;
    console.log(`tailnet listener on 127.0.0.1:${exposure.tailnetPort}`);
    if (!tailnetPeer.enforcesPeerUid && !warnedTailnetPassword && !(await passwordRequired())) {
      warnedTailnetPassword = true;
      console.warn("tailnet listener: set a Threebot password (threebot password or Settings -> Remote access) to prevent other local processes from spoofing Tailscale headers on this OS");
    }
  }

  async function closeTailnet() {
    const listener = tailnetServer;
    const port = exposure.tailnetPort;
    tailnetServer = null;
    exposure.tailnetPort = 0;
    if (!listener) return;
    // closeAllConnections leaves upgraded sockets alone, and close() waits for them.
    dropUpgraded((socket) => socket.localPort === port);
    await new Promise<void>((resolve) => {
      listener.close(() => resolve());
      listener.closeAllConnections?.();
    });
  }

  const tailscale = createTailscale();
  const remoteAccess = createRemoteAccess({
    store: createAccessStore(path.join(appDir, "access.json")),
    home: dataRoot,
    localPort,
    urlFile: path.join(appDir, "tunnel-url"),
    exposure,
    envPassword,
    envTailnet,
    openTailnet,
    closeTailnet,
    tailscale,
  });

  const cloudflareAccess = verifyAccess
    ? { emails: accessEmails, url: exposure.landingOnly ? null : remoteAppOrigin(appUrl) }
    : null;
  const accessStatus = async () => ({
    ...(await remoteAccess.status()),
    cloudflareAccess,
    landingOnly: exposure.landingOnly,
    localOnly: secondaryProfile,
  });

  const passwordRequired = async () => Boolean(envPassword) || (await remoteAccess.hasPassword());
  async function passwordMatches(password: string) {
    if (envPassword) return safeEqual(password, envPassword);
    return remoteAccess.verify(password);
  }

  const publicPortClosed = (req: IncomingMessage) => exposure.landingOnly && !onTailnet(req, exposure);

  async function authed(req: IncomingMessage) {
    // A direct Wi-Fi client must always have a current password session, even during a settings change.
    if (req.socket instanceof TLSSocket) return (await passwordRequired()) && validSession(cookies(req)[COOKIE]);
    // Tailscale identity is the only way in on this port, and it counts nowhere else.
    // It also requires a trusted host (no DNS rebinding), a verified local tailscaled peer
    // with a non-self X-Forwarded-For, and—whenever a password is set—a valid session cookie.
    if (onTailnet(req, exposure)) {
      if (!tailnetRequestAllowed(req)) return false;
      if (await passwordRequired()) return validSession(cookies(req)[COOKIE]);
      return true;
    }
    // Explicit THREEBOT_TRUST_LOCAL opt-in: only unproxied direct loopback requests with a loopback Host.
    if (isTrustedLocalRequest(req, { env })) return true;
    const jar = cookies(req);
    if (verifyAccess) {
      const accessToken = accessTokenFrom(req, jar);
      if (accessToken && (await verifyAccess(accessToken))) return true;
    }
    if (await passwordRequired()) return validSession(jar[COOKIE]);
    // No password: Cloudflare Access is the only way in. Without Access configured either, it's an open dev setup.
    return !verifyAccess && hostAllowed(req);
  }

  function canLogin(req: IncomingMessage): boolean {
    if (onTailnet(req, exposure)) return tailnetRequestAllowed(req);
    return true;
  }

  /** Stable non-secret identifier for the authenticated browser/user session (e.g. OAuth PKCE callback binding). */
  function sessionIdFromRequest(req: IncomingMessage): string | null {
    if (onTailnet(req, exposure)) {
      const user = String(req.headers["tailscale-user-login"] ?? "").trim().toLowerCase();
      return user ? `tailnet:${user}` : null;
    }
    const jar = cookies(req);
    if (jar[COOKIE] && validSession(jar[COOKIE])) {
      return `session:${createHash("sha256").update(jar[COOKIE]).digest("hex").slice(0, 24)}`;
    }
    const accessToken = accessTokenFrom(req, jar);
    const tokenValue = Array.isArray(accessToken) ? accessToken[0] : accessToken;
    if (tokenValue) {
      return `access:${createHash("sha256").update(tokenValue).digest("hex").slice(0, 24)}`;
    }
    return null;
  }

  return {
    cookieName: COOKIE,
    secretPath,
    sign,
    makeSession,
    validSession,
    sessionIdFromRequest,
    rotateSessionSecret,
    reloadSessionSecret,
    loginLimiter,
    verifyAccess,
    hasAccess: Boolean(verifyAccess),
    accessEmails,
    cloudflareAccess,
    originPolicy,
    exposure,
    envTailnet,
    publicPortClosed,
    upgraded,
    dropUpgraded,
    openTailnet,
    closeTailnet,
    tailscale,
    remoteAccess,
    accessStatus,
    passwordRequired,
    passwordMatches,
    authed,
    canLogin,
    isOnTailnet: (req: IncomingMessage) => onTailnet(req, exposure),
    isTrustedLocal: (req: IncomingMessage) => isTrustedLocalRequest(req, { env }),
    attachServer(server: http.Server) {
      mainServer = server;
    },
    async bootTailnet() {
      if (envTailnet) {
        if (!exposure.tailnetUsers.size) throw new Error("TAILNET_PORT needs TAILNET_USERS");
        await openTailnet(exposure.tailnetPort, [...exposure.tailnetUsers]);
      }
    },
  };
}

export type GatewayAuth = Awaited<ReturnType<typeof createGatewayAuth>>;
