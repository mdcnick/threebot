// A fetch for the two external-memory transports that resolves the host once, refuses addresses a
// memory service can never legitimately live at, and connects to the address it checked — so a name
// that resolves public first and private a moment later (DNS rebinding) never reaches the network.
// Redirects are errors, like the MCP client's own requests.
import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import { Agent } from "undici";
import { embeddedIpv4, subnets, tunnelledIpv4 } from "./ip-address.mts";

/** Cloud metadata services by name; the addresses they answer on are in NEVER. */
const METADATA_NAMES = new Set(["metadata.google.internal", "metadata.goog"]);

type Ranges = [string, number][];
/** Address ranges, judged by value rather than spelling: `::ffff:a9fe:a9fe` is 169.254.169.254. */
const ranges = (v4: Ranges, v6: Ranges) => {
  const lists = { ipv4: subnets("ipv4", v4), ipv6: subnets("ipv6", v6) };
  return (address: string): boolean => {
    const ip = address.replace(/%.*$/u, "");
    const family = net.isIP(ip);
    if (!family) return false;
    const type = family === 4 ? "ipv4" : "ipv6";
    if (lists[type].check(ip, type)) return true;
    const embedded = embeddedIpv4(ip);
    return embedded !== null && lists.ipv4.check(embedded, "ipv4");
  };
};
/**
 * Link-local, "this host" (0.0.0.0 and ::, which connect to this machine), multicast, cloud metadata, and the
 * IPv6 ranges that wrap an IPv4 address nothing here can read out (Teredo, translated and local NAT64).
 * 100.64.0.0/10 and 198.18.0.0/15 stay allowed: a tailnet's memory service has the first, and some proxies
 * answer every name from the second.
 */
const isNever = ranges(
  [["169.254.0.0", 16], ["0.0.0.0", 8], ["224.0.0.0", 3], ["100.100.100.200", 32]],
  [["fe80::", 10], ["fec0::", 10], ["::", 128], ["ff00::", 8], ["fd00:ec2::254", 128], ["fd20:ce::254", 128],
    ["2001::", 32], ["::ffff:0:0:0", 96], ["64:ff9b:1::", 48]],
);
const isLoopback = ranges([["127.0.0.0", 8]], [["::1", 128]]);
const isPrivate = ranges([["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16]], [["fc00::", 7]]);

/**
 * An address external memory may connect to at all. Link-local and metadata never; private only when named
 * as such, not through a 6to4, NAT64 or compatible IPv6 address.
 */
export function blockedAddress(address: string): boolean {
  const value = address.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/u, "");
  if (METADATA_NAMES.has(value) || isNever(value)) return true;
  const tunnelled = tunnelledIpv4(value);
  return tunnelled !== null && (isLoopback(tunnelled) || isPrivate(tunnelled));
}

/** A host name that must resolve to public addresses only. Link-local and metadata never. */
export function blockedResolvedAddress(address: string): boolean {
  return blockedAddress(address) || isLoopback(address) || isPrivate(address);
}

export type Pinned = { address: string; family: number };
export type RequestPinnedOptions = {
  /** Per-family connect attempt timeout for dual-stack Happy Eyeballs (default 2000ms). */
  attemptTimeoutMs?: number;
};

/** Deduplicate pinned addresses and prefer IPv4 before IPv6 while preserving dual-stack fallback. */
export function orderPinnedAddresses(addresses: readonly Pinned[]): Pinned[] {
  const seen = new Set<string>();
  const ipv4: Pinned[] = [];
  const ipv6: Pinned[] = [];
  const other: Pinned[] = [];
  for (const entry of addresses) {
    const key = `${entry.family}:${entry.address.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (entry.family === 4) ipv4.push(entry);
    else if (entry.family === 6) ipv6.push(entry);
    else other.push(entry);
  }
  return [...ipv4, ...ipv6, ...other];
}

/** The address to connect to, checked first. Throws a fixed message, never the address. */
export async function pinAddress(url: URL): Promise<Pinned> {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  // Refuse metadata names before DNS: a resolver can answer them with a public or benchmark address.
  if (blockedAddress(host)) throw new Error("That address is a link-local or metadata endpoint.");
  if (net.isIP(host)) {
    return { address: host, family: net.isIP(host) };
  }
  let addresses: { address: string; family: number }[];
  try {
    addresses = await dnsLookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error("Couldn't resolve that address.");
  }
  if (!addresses.length) throw new Error("Couldn't resolve that address.");
  // `localhost` is this machine by definition; any other name must stay on the public internet.
  const loopbackName = host === "localhost";
  if (addresses.some((entry) => blockedResolvedAddress(entry.address) && !(loopbackName && isLoopback(entry.address)))) {
    throw new Error("That address resolves to a private or link-local network.");
  }
  const chosen = addresses.find((entry) => entry.family === 4) ?? addresses[0];
  return { address: chosen.address, family: chosen.family };
}

/** A fetch-shaped call that pins the checked address and never follows redirects. */
export async function pinnedFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
  if (!/^https?:$/.test(url.protocol)) throw new Error("Only http:// and https:// endpoints are supported.");
  const bareHost = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (url.protocol === "http:" && !(bareHost === "localhost" || isLoopback(bareHost))) throw new Error("Plain http is only for an endpoint on this machine.");
  return requestPinned(url, init, [await pinAddress(url)]);
}

/** Issue an HTTP request to vetted addresses while preserving the original host and TLS identity. */
export async function requestPinned(
  url: URL,
  init: RequestInit,
  addresses: readonly Pinned[],
  pinnedOptions: RequestPinnedOptions = {},
): Promise<Response> {
  // Prefer IPv4 first on dual-stack peers (e.g. Tailscale MagicDNS returning both IPv4 and ULA IPv6)
  // while keeping every vetted address available for Happy Eyeballs fallback, and use a generous
  // attempt timeout so Tailscale DERP / WireGuard handshakes are not aborted at Node's 250ms default.
  const ordered = orderPinnedAddresses(addresses);
  const rawAttempt = pinnedOptions.attemptTimeoutMs;
  const attemptTimeoutMs = typeof rawAttempt === "number" && Number.isFinite(rawAttempt)
    ? Math.max(250, Math.min(10_000, Math.round(rawAttempt)))
    : 2000;
  // A fresh dispatcher only dials checked addresses, so DNS changes and pooled connections
  // cannot bypass the pin. The original origin still supplies the HTTP Host and TLS name.
  const dispatcher = new Agent({
    connect: {
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: attemptTimeoutMs,
      lookup: (_hostname, options, callback) => {
        const matches = ordered.filter(({ family }) => !options.family || family === options.family);
        if (matches.length === 0) {
          const err = Object.assign(new Error("No vetted address for the requested family."), { code: "ENOTFOUND" });
          if (options.all) (callback as unknown as (error: Error | null, addresses: Pinned[]) => void)(err, []);
          else callback(err, "", 0);
          return;
        }
        if (options.all) {
          (callback as unknown as (error: null, addresses: Pinned[]) => void)(null, matches);
        } else {
          const first = matches[0];
          callback(null, first.address, first.family);
        }
      },
    },
  });
  const options = { ...init, dispatcher, redirect: "manual" as const };
  try {
    const response = await fetch(url, options);
    if (response.status < 200 || response.status > 599) throw new Error("Peer returned an unsupported HTTP status.");
    // Graceful close keeps the response readable until Fetch finishes or cancels it.
    void dispatcher.close().catch(() => {});
    return response;
  } catch (error) {
    void dispatcher.destroy().catch(() => {});
    throw error;
  }
}
