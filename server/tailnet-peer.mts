// Verify that requests arriving on the loopback Tailscale listener actually came through
// `tailscale serve` from another device on the tailnet, rather than from a local process
// forging `Tailscale-User-Login` (or bouncing through `https://<machine>.ts.net` on itself).
import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { isIP, type Socket } from "node:net";
import { endianness, networkInterfaces } from "node:os";

const ESTABLISHED_STATE = "01";
const SELF_IP_TTL_MS = 30_000;

export function normalizeIp(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let ip = raw.trim().toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  const zone = ip.indexOf("%");
  if (zone >= 0) ip = ip.slice(0, zone);
  return isIP(ip) ? ip : "";
}

export function isLoopbackIp(ip: string): boolean {
  const norm = normalizeIp(ip);
  if (!norm) return false;
  return norm === "::1" || norm.startsWith("127.");
}

/** Rightmost valid IP in X-Forwarded-For, which `tailscale serve` appends for the remote peer. */
export function forwardedClientIp(header: string | string[] | undefined): string {
  const value = Array.isArray(header) ? header[header.length - 1] : header;
  if (typeof value !== "string" || !value.trim()) return "";
  const last = value.split(",").pop()?.trim() ?? "";
  return normalizeIp(last);
}

/** Collect every IP address assigned to this machine's network interfaces. */
export function localInterfaceIps(
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): Set<string> {
  const ips = new Set<string>();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      const norm = normalizeIp(entry.address);
      if (norm) ips.add(norm);
    }
  }
  return ips;
}

/** Encode an IPv4 address + port into the hex format used by Linux `/proc/net/tcp`. */
export function encodeProcIpv4(ip: string, port: number, le = endianness() === "LE"): string | null {
  const norm = normalizeIp(ip);
  if (isIP(norm) !== 4 || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const octets = norm.split(".").map((n) => Number(n));
  const ordered = le ? octets.reverse() : octets;
  const ipHex = ordered.map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  const portHex = port.toString(16).padStart(4, "0").toUpperCase();
  return `${ipHex}:${portHex}`;
}

/** Expand an IPv6 address (including IPv4-mapped) to 16 raw bytes. */
function ipv6Bytes(ip: string): number[] | null {
  const norm = normalizeIp(ip);
  if (isIP(norm) === 4) {
    const octets = norm.split(".").map(Number);
    return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...octets];
  }
  if (isIP(norm) !== 6) return null;
  let working = norm;
  const lastColon = working.lastIndexOf(":");
  if (working.includes(".") && lastColon >= 0) {
    const tail = working.slice(lastColon + 1);
    if (isIP(tail) !== 4) return null;
    const [a, b, c, d] = tail.split(".").map(Number);
    working = `${working.slice(0, lastColon)}:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  const out: number[] = [];
  for (const g of groups) {
    const v = Number.parseInt(g, 16);
    if (!Number.isFinite(v) || v < 0 || v > 0xffff) return null;
    out.push((v >> 8) & 0xff, v & 0xff);
  }
  return out;
}

/** Encode an IPv6 (or IPv4-mapped) address + port into Linux `/proc/net/tcp6` hex format. */
export function encodeProcIpv6(ip: string, port: number, le = endianness() === "LE"): string | null {
  const bytes = ipv6Bytes(ip);
  if (!bytes || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const parts: string[] = [];
  for (let word = 0; word < 4; word++) {
    const slice = bytes.slice(word * 4, word * 4 + 4);
    const ordered = le ? slice.reverse() : slice;
    parts.push(ordered.map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase());
  }
  const portHex = port.toString(16).padStart(4, "0").toUpperCase();
  return `${parts.join("")}:${portHex}`;
}

/**
 * Look up the owning UID of an established local client TCP socket in a `/proc/net/tcp{,6}` table.
 * Rejects non-ESTABLISHED states and inode 0 (TIME_WAIT / orphaned sockets report uid 0, inode 0).
 */
export function lookupProcTcpUid(table: string, clientEndpoint: string, serverEndpoint: string): number | null {
  const lines = table.split("\n");
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    // Columns: sl local_address rem_address st tx:rx tr:tm->when retrnsmt uid timeout inode
    if (cols.length < 10) continue;
    if (cols[1] !== clientEndpoint || cols[2] !== serverEndpoint) continue;
    if (cols[3] !== ESTABLISHED_STATE) continue;
    const inode = cols[9];
    if (!inode || inode === "0") continue;
    const uid = Number(cols[7]);
    if (Number.isInteger(uid) && uid >= 0) return uid;
  }
  return null;
}

/** Parse `TAILNET_PROXY_UID`: default `0` (tailscaled on Linux), a non-negative UID, or `"any"`. */
export function parseTailnetProxyUid(raw: string | undefined): number | "any" {
  const trimmed = String(raw ?? "").trim().toLowerCase();
  if (!trimmed) return 0;
  if (trimmed === "any") return "any";
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return 0;
}

export interface TailnetPeerVerifierOptions {
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  readProcFile?: (filePath: string) => string;
  getLocalIps?: () => Set<string>;
  now?: () => number;
}

export function createTailnetPeerVerifier({
  env = process.env,
  platform = process.platform,
  readProcFile = (filePath) => readFileSync(filePath, "utf8"),
  getLocalIps = () => localInterfaceIps(),
  now = () => Date.now(),
}: TailnetPeerVerifierOptions = {}) {
  const expectedUid = parseTailnetProxyUid(env.TAILNET_PROXY_UID);
  const socketAllowed = new WeakMap<Socket, boolean>();
  let cachedIps: Set<string> | null = null;
  let cachedAt = 0;

  function selfIps(): Set<string> {
    const t = now();
    if (!cachedIps || t - cachedAt >= SELF_IP_TTL_MS) {
      cachedIps = getLocalIps();
      cachedAt = t;
    }
    return cachedIps;
  }

  function verifyLinuxSocketUid(socket: Socket): boolean {
    const cached = socketAllowed.get(socket);
    if (cached !== undefined) return cached;

    const clientIp = normalizeIp(socket.remoteAddress);
    const serverIp = normalizeIp(socket.localAddress);
    const clientPort = socket.remotePort ?? 0;
    const serverPort = socket.localPort ?? 0;
    let uid: number | null = null;

    if (clientIp && serverIp && clientPort > 0 && serverPort > 0) {
      if (isIP(clientIp) === 4 && isIP(serverIp) === 4) {
        const c4 = encodeProcIpv4(clientIp, clientPort);
        const s4 = encodeProcIpv4(serverIp, serverPort);
        if (c4 && s4) {
          try {
            uid = lookupProcTcpUid(readProcFile("/proc/net/tcp"), c4, s4);
          } catch {}
        }
      }
      if (uid === null) {
        const c6 = encodeProcIpv6(clientIp, clientPort);
        const s6 = encodeProcIpv6(serverIp, serverPort);
        if (c6 && s6) {
          try {
            uid = lookupProcTcpUid(readProcFile("/proc/net/tcp6"), c6, s6);
          } catch {}
        }
      }
    }

    const ok = uid !== null && uid === expectedUid;
    socketAllowed.set(socket, ok);
    return ok;
  }

  function verifyPeer(req: Pick<IncomingMessage, "headers" | "socket">): { ok: true } | { ok: false; reason: string } {
    // 1. Require X-Forwarded-For from a remote tailnet peer (not missing, loopback, or this machine's own IP).
    //    This blocks both direct loopback callers that omit X-Forwarded-For and local processes bouncing
    //    through `https://<machine>.ts.net` so `tailscale serve` stamps the owner's login.
    const forwarded = forwardedClientIp(req.headers["x-forwarded-for"]);
    if (!forwarded) return { ok: false, reason: "missing-forwarded-ip" };
    if (isLoopbackIp(forwarded) || selfIps().has(forwarded)) {
      return { ok: false, reason: "local-forwarded-ip" };
    }

    // 2. On Linux, verify via /proc/net/tcp{,6} that the loopback connection belongs to tailscaled's UID.
    if (platform === "linux" && expectedUid !== "any") {
      if (!verifyLinuxSocketUid(req.socket)) {
        return { ok: false, reason: "peer-uid-mismatch" };
      }
    }

    return { ok: true };
  }

  return {
    verifyPeer,
    enforcesPeerUid: platform === "linux" && expectedUid !== "any",
    expectedUid,
  };
}
