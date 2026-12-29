// Settings → Machines: every machine T3 links or Tailscale finds, how the gateway reaches each one,
// and zero-code direct pairing via T3's `peerLinks.pairClient` (T3 0.1.15+, `linkClientPairing`).
// Routes:
// - "local": this gateway's own T3 Code.
// - "direct": a bearer session on that machine (auto-paired via T3's link, manually paired, or from
//   T3_ENVIRONMENTS_FILE). Carries live threads, files, MCP management, handoffs, and Bot hosting.
// - "linked": through the local T3, which streams threads (`linkThreadStream`) or forwards MCP calls.
// - "none": link expired, or discovered on Tailscale without a link/direct session yet.
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import type { Pinned } from "./external-fetch.mts";
import { withFileLock } from "./file-lock.mts";
import { writeTextAtomic } from "./memory.mts";
import type { T3PairClientResult } from "./t3-adapter.mts";
import { TAILSCALE_SERVE_HTTPS_PORTS, tailnetUrl, type TailscalePeer } from "./remote-access.mts";
import {
  addressFamilyOf,
  fetchPinnedPeer,
  formatPeerError,
  formatPeerHttpError,
  isCloudflareAccessResponse,
  isPrivatePeerAddress,
  PeerRequestError,
  resolvePeerAddresses,
  safeDiagnosticUrl,
  type PeerDiagnostic,
} from "./peer-network.mts";
import { withTimeout } from "./timeout.mts";

export type MachineStatus = "online" | "asleep" | "unreachable" | "expired";
export type MachineRoute = "local" | "direct" | "linked" | "none";
export type ThreebotStatus = "detected" | "unreachable" | "not_detected" | "unknown";
export type Machine = {
  environmentId: string; label: string; local: boolean; status: MachineStatus; lastSeenAt: string | null;
  t3Version: string | null; threebotVersion: string | null; laptop: boolean; route: MachineRoute; paired: boolean;
  lastError: string | null;
  /** Measured by T3 Code: false marks a machine that sleeps often (e.g. laptop). */
  alwaysOn?: boolean;
  /** Peer link access level ("full-access", "auto", …) when known from T3. */
  access?: string | null;
  /** True when Threebot can auto-upgrade this peer to a direct route via T3's `peerLinks.pairClient`. */
  canAutoPair?: boolean;
  /** True when local T3 can stream linked threads live via `peerLinks.subscribeThread`. */
  canStreamLinked?: boolean;
  /** True when the remote T3 accepts native `threadHandoff` imports (`capabilities.threadImport`). */
  canHandoff?: boolean;
  /** True when this T3 advertises scheduled-task gate scripts (`capabilities.scheduledTaskGateScripts`). */
  scheduledTaskGateScripts?: boolean;
  /** Reachable Threebot gateway URL on that machine (HTTPS on Tailnet or HTTP :3780). */
  threebotUrl?: string | null;
  threebotStatus?: ThreebotStatus;
  threebotHttpStatus?: number;
  /** Address that returned an error, or the last address that answered as Threebot. */
  threebotUnreachableUrl?: string;
  /** Human-readable diagnostic message when Threebot is unreachable (never raw private IPs or credentials). */
  threebotError?: string;
  /** Structured transport/TLS/Cloudflare/HTTP diagnostic when Threebot is unreachable. */
  threebotDiagnostic?: PeerDiagnostic;
  /** Tailscale MagicDNS hostname when this machine is on the same tailnet. */
  tailscaleHost?: string | null;
};
/** One of T3's peer links, as peerLinks.list reports it; only the fields used here. */
export type PeerLink = {
  environmentId: string; label: string; urls: string[];
  status: "reachable" | "unreachable" | "expired";
  access?: string;
  lastReachedAt: string | null; lastError: string | null;
};
export type Descriptor = {
  environmentId?: string; label?: string; serverVersion?: string; alwaysOn?: boolean;
  platform?: { machine?: string }; capabilities?: Record<string, unknown>;
};
type Cached = {
  label?: string; t3Version?: string | null; threebotVersion?: string | null; threebotUrl?: string | null;
  laptop?: boolean; alwaysOn?: boolean; canHandoff?: boolean; scheduledTaskGateScripts?: boolean; tailscaleHost?: string | null;
  lastSeenAt?: string | null; probedAt?: number;
  describedOrigins?: string; descriptorLabel?: string; confirmedHosts?: string[];
  identities?: Record<string, string>;
  tailnetAliases?: Record<string, string>;
  tailnetPeerIds?: Record<string, string>;
  pendingTailnetAliases?: string[];
  selectedTailnetPeer?: { host: string; id: string };
  health?: { status: ThreebotStatus; url?: string; httpStatus?: number; error?: string; diagnostic?: PeerDiagnostic; checkedAt: number; candidates: string };
};
type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type HealthResult = { origin: string; complete: boolean; version?: string; httpStatus?: number; error?: string; diagnostic?: PeerDiagnostic };
type DiscoveryResponse = { complete: boolean; budgetExhausted: boolean; status?: number; data?: unknown; error?: string; diagnostic?: PeerDiagnostic };
type DescriptorResult = Pick<DiscoveryResponse, "complete" | "budgetExhausted"> & { descriptor: Descriptor | null };

const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const PROBE_EVERY = 10 * 60_000;
const RETRY_HEALTH_AFTER = 15_000;
const THREEBOT_PORT = 3780;
const MAX_LINK_ORIGINS = 8;
const MAX_HEALTH_ORIGINS = 24;
const DISCOVERY_BUDGET = 12_000;
const DISCOVERY_CONCURRENCY = 32;
const MAX_DISCOVERY_BODY = 64 * 1024;
const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });
const normalizedHost = (host: string) => host.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
const isRelayHost = (host: string) => host === "t3coderelay.com" || host.endsWith(".t3coderelay.com");
const isTailnetHost = (host: string) => /^(?:[a-z0-9-]+\.)+ts\.net$/.test(host);
const isLocalHost = (host: string) => host === "localhost" || host.endsWith(".localhost") || /^127\./.test(host) ||
  host === "::1" || host === "0.0.0.0" || host === "::" || host.startsWith("::ffff:");

function connectionRefused(error: unknown) {
  if (error instanceof PeerRequestError) return error.allConnectionRefused;
  const cause = error instanceof Error ? error.cause ?? error : error;
  const failures = cause instanceof AggregateError ? cause.errors : [cause];
  return failures.length > 0 && failures.every((failure) => (failure as NodeJS.ErrnoException)?.code === "ECONNREFUSED");
}

function isPrivateHost(host: string) {
  return isIP(host) ? isPrivatePeerAddress(host)
    : isTailnetHost(host) || /\.(?:local|lan|home\.arpa)$/.test(host) || /^[a-z0-9][a-z0-9-]*$/.test(host);
}

/** A machine's address the gateway may send a credential to: HTTPS, or HTTP on this machine. */
export function safeOrigin(raw: string): string | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) return null;
  return url.origin;
}

/** A credential-safe HTTPS origin on another machine, suitable for handing to a node operator. */
export function remoteNodeOrigin(raw: string): string | null {
  const origin = safeOrigin(raw);
  if (!origin?.startsWith("https:")) return null;
  const host = normalizedHost(new URL(origin).hostname);
  return isLocalHost(host) || isRelayHost(host) ? null : origin;
}

function linkOrigins(urls: string[]): URL[] {
  const origins = new Map<string, URL>();
  for (const raw of urls) {
    const url = URL.parse(raw);
    if (!url || url.username || url.password || url.search || url.hash) continue;
    const host = normalizedHost(url.hostname);
    // Linked addresses may include public T3 HTTPS endpoints. Limit plain HTTP to the private network.
    if (/^169\.254\.|^fe[89ab][0-9a-f]:/.test(host)) continue;
    if (isLocalHost(host)) {
      // T3 supports separate installations on the same host. Their exact address is useful for
      // T3 metadata, but never expands into gateway health probes or join suggestions.
      if (!["127.0.0.1", "localhost", "::1"].includes(host) || !safeOrigin(raw)) continue;
    } else if (url.protocol !== "https:" && url.protocol !== "http:") continue;
    origins.set(url.origin, new URL(url.origin));
    if (origins.size >= MAX_LINK_ORIGINS) break;
  }
  return [...origins.values()];
}

function matchingPeer(peers: TailscalePeer[], origins: URL[], cachedHost: string | null | undefined, names: Array<string | undefined>) {
  const hosts = new Set(origins.map((url) => normalizedHost(url.hostname)));
  const direct = peers.filter((peer) => [peer.dnsName, ...peer.ips].some((value) => hosts.has(normalizedHost(value))));
  if (direct.length) return direct.length === 1 ? direct[0] : undefined;
  const cached = peers.find((peer) => normalizedHost(peer.dnsName) === cachedHost);
  if (cached) return cached;

  const keys = new Set([
    ...names.filter((name): name is string => Boolean(name)).map((name) => normalizedHost(name.trim())),
    ...[...hosts].filter((host) => !isIP(host) && !isRelayHost(host)).map((host) => host.split(".")[0]),
  ]);
  const named = peers.filter((peer) => keys.has(normalizedHost(peer.dnsName)) ||
    keys.has(normalizedHost(peer.hostName)) || keys.has(normalizedHost(peer.dnsName).split(".")[0]));
  return named.length === 1 ? named[0] : undefined;
}

function peerHosts(peer: TailscalePeer) {
  return [peer.dnsName, peer.hostName, ...peer.ips].map(normalizedHost);
}

function serveOrigins(host: string) {
  return TAILSCALE_SERVE_HTTPS_PORTS.map((port) => new URL(tailnetUrl(host, port)));
}

function threebotFields(entry: Cached): Pick<Machine, "threebotVersion" | "threebotUrl" | "threebotStatus" | "threebotHttpStatus" | "threebotUnreachableUrl" | "threebotError" | "threebotDiagnostic"> {
  const status = entry.health?.status ?? (entry.threebotUrl || entry.threebotVersion ? "unreachable" : "not_detected");
  return {
    threebotStatus: status,
    threebotVersion: entry.threebotVersion ?? null,
    threebotUrl: entry.threebotUrl ?? null,
    threebotHttpStatus: entry.health?.httpStatus,
    threebotUnreachableUrl: status === "unreachable" ? entry.health?.url ?? entry.threebotUrl ?? undefined : undefined,
    threebotError: status === "unreachable" ? entry.health?.error : undefined,
    threebotDiagnostic: status === "unreachable" ? entry.health?.diagnostic : undefined,
  };
}

function forgetWrongHosts(entry: Cached, wrong: Set<string>) {
  const isWrong = (url: string | null | undefined) => {
    const parsed = URL.parse(url ?? "");
    return parsed && wrong.has(normalizedHost(parsed.hostname));
  };
  if (entry.tailscaleHost && wrong.has(normalizedHost(entry.tailscaleHost))) delete entry.tailscaleHost;
  if (isWrong(entry.threebotUrl)) {
    delete entry.threebotUrl;
    delete entry.threebotVersion;
    delete entry.health;
  } else if (isWrong(entry.health?.url)) {
    delete entry.health;
  }
}

/** T3 only says reachable or not. A laptop or `alwaysOn: false` machine that stops answering is asleep. */
export function machineStatus(link: Pick<PeerLink, "status">, laptop: boolean, alwaysOn?: boolean): MachineStatus {
  return link.status === "reachable" ? "online" : link.status === "expired" ? "expired" : (laptop || alwaysOn === false) ? "asleep" : "unreachable";
}

/** The routes file paired machines are written to; T3_ENVIRONMENTS_FILE's entries win over it. */
export function pairedRoutesFile(appDir: string) { return path.join(appDir, "machines", "environments.json"); }

export function createMachines({ appDir, t3Url, version, localDescriptor, listLinks, pairClient, routeFiles, tailscalePeers, onRoutesChanged, fetcher: testFetch, now = Date.now }: {
  appDir: string; t3Url: string; version: string;
  localDescriptor: () => Promise<Descriptor | null>;
  /** null: this T3 has no links (older than 0.1.9, or the token can't read them). */
  listLinks: () => Promise<PeerLink[] | null>;
  /** Ask local T3 to mint a short-lived one-time pairing credential for a full-access peer link. */
  pairClient?: (environmentId: string) => Promise<T3PairClientResult>;
  /** The direct routes, by environment, from every routes file. */
  routeFiles: () => Promise<Record<string, { baseUrl: string }>>;
  /** Optional Tailscale peer list from `tailscale status --json` for zero-config mesh discovery. */
  tailscalePeers?: () => Promise<TailscalePeer[]>;
  /** Invoked after pairing or unpairing so callers can invalidate cached sockets. */
  onRoutesChanged?: (environmentId: string) => void;
  fetcher?: Fetch; now?: () => number;
}) {
  const cacheFile = path.join(appDir, "machines", "cache.json");
  const routesFile = pairedRoutesFile(appDir);
  /** Call it under the routes file's lock: several machines can pair at once, and the gateway reads this file while it starts. */
  const saveRoutes = (routes: Routes) => writeTextAtomic(routesFile, JSON.stringify(routes, null, 2) + "\n", 0o600);
  let cache: Record<string, Cached> | null = null;
  let last: { at: number; pending: boolean; refreshHealth: boolean; value: ReturnType<typeof discover> } | null = null;

  const loadCache = async (): Promise<Record<string, Cached>> => cache ??= await readFile(cacheFile, "utf8").then((text) => JSON.parse(text) as Record<string, Cached>).catch((): Record<string, Cached> => ({}));
  const saveCache = async () => { await mkdir(path.dirname(cacheFile), { recursive: true }); await writeFile(cacheFile, JSON.stringify(cache) + "\n", { mode: 0o600 }); };
  let activeRequests = 0;
  const pendingRequests: Array<() => void> = [];
  let deferredPeers = new Set<string>();
  let deferredSources = new Set<string>();
  let nextSource = 0;

  async function readCappedText(
    response: Response,
    maxBytes: number,
    signal?: AbortSignal,
    onReader?: (reader: ReadableStreamDefaultReader<Uint8Array> | undefined) => void,
    truncate = false,
  ): Promise<string | null> {
    const reader = response.body?.getReader();
    onReader?.(reader);
    if (!reader) return "";
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (size + value.byteLength > maxBytes) {
          if (!truncate) return null;
          const remaining = maxBytes - size;
          if (remaining > 0) chunks.push(value.subarray(0, remaining));
          break;
        }
        size += value.byteLength;
        chunks.push(value);
      }
      signal?.throwIfAborted();
      return Buffer.concat(chunks).toString("utf8");
    } finally {
      await reader.cancel().catch(() => {});
      onReader?.(undefined);
    }
  }

  async function discoveryRequest(url: URL, deadline: AbortSignal, ms: number, policy: { allowPublic?: boolean; allowLoopback?: boolean } = {}): Promise<DiscoveryResponse> {
    if (activeRequests >= DISCOVERY_CONCURRENCY) {
      await new Promise<void>((resume) => pendingRequests.push(resume));
    } else {
      activeRequests++;
    }
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(ms)]);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let addresses: Pinned[] | undefined;
    let stop = () => {};
    const aborted = new Promise<null>((resolve) => {
      stop = () => {
        void reader?.cancel().catch(() => {});
        resolve(null);
      };
    });
    signal.addEventListener("abort", stop, { once: true });
    try {
      signal.throwIfAborted();
      const init: RequestInit = { redirect: "error", signal };
      const attemptTimeoutMs = Math.min(1500, Math.max(500, Math.floor(ms * 0.6)));
      const request = testFetch
        ? testFetch(url.href, init)
        : resolvePeerAddresses(url, { ...policy, lookupTimeoutMs: Math.min(1500, ms) }).then((resolved) => {
          addresses = resolved;
          return fetchPinnedPeer(url, init, resolved, { attemptTimeoutMs, purpose: "health" });
        });
      const read = request.then(async (response) => {
        if (signal.aborted) {
          await response.body?.cancel().catch(() => {});
          return { status: response.status };
        }
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel().catch(() => {});
          const formatted = formatPeerHttpError({ url, response, addresses, purpose: "health" });
          return { status: response.status, error: formatted.message, diagnostic: formatted.diagnostic };
        }
        if (!response.ok) {
          let preview = "";
          if (response.status === 401 || response.status === 403 || response.status === 530) {
            preview = await readCappedText(response, Math.min(2048, MAX_DISCOVERY_BODY), signal, (r) => { reader = r; }, true).catch(() => "") ?? "";
          } else {
            await response.body?.cancel().catch(() => {});
          }
          const formatted = formatPeerHttpError({ url, response, addresses, purpose: "health", bodyText: preview });
          return { status: response.status, error: formatted.message, diagnostic: formatted.diagnostic };
        }
        const text = await readCappedText(response, MAX_DISCOVERY_BODY, signal, (r) => { reader = r; }, false);
        if (text === null) return { status: response.status };
        try { return { status: response.status, data: JSON.parse(text) as unknown }; }
        catch {
          if (isCloudflareAccessResponse(response, text.slice(0, 2048))) {
            const formatted = formatPeerHttpError({ url, response, addresses, purpose: "health", bodyText: text.slice(0, 2048) });
            return { status: response.status, error: formatted.message, diagnostic: formatted.diagnostic };
          }
          return { status: response.status };
        }
      });
      const result = await Promise.race([read, aborted]);
      if (result) {
        return {
          ...result,
          complete: !signal.aborted || result.data !== undefined || (result.status !== undefined && result.status >= 400),
          budgetExhausted: deadline.aborted,
        };
      }
      const timeoutError = formatPeerError(new DOMException("The operation was aborted due to timeout", "TimeoutError"), { url, addresses, purpose: "health" });
      return {
        complete: false,
        budgetExhausted: deadline.aborted,
        error: timeoutError.message,
        diagnostic: timeoutError.diagnostic,
      };
    } catch (error) {
      const formatted = formatPeerError(error, { url, addresses, purpose: "health" });
      // A refused connection is a definitive absence of a listener. A deadline expiring (or a
      // DNS, TLS or transport failure) says nothing about the identity behind that address.
      return {
        complete: !signal.aborted && connectionRefused(error),
        budgetExhausted: deadline.aborted,
        error: formatted.message,
        diagnostic: formatted.diagnostic,
      };
    } finally {
      signal.removeEventListener("abort", stop);
      const next = pendingRequests.shift();
      if (next) next();
      else activeRequests--;
    }
  }

  async function describe(url: URL, deadline: AbortSignal, ms: number, configured = false): Promise<DescriptorResult> {
    const target = new URL("/.well-known/t3/environment", url);
    const response = await discoveryRequest(target, deadline, ms, {
      allowPublic: url.protocol === "https:" && !isTailnetHost(normalizedHost(url.hostname)) &&
        (configured || !isPrivateHost(normalizedHost(url.hostname))),
      allowLoopback: Boolean(safeOrigin(url.href)),
    });
    const descriptor = response.data && typeof response.data === "object" ? response.data as Descriptor : null;
    return { descriptor, complete: response.complete, budgetExhausted: response.budgetExhausted };
  }

  /** Probe exact HTTPS origins first, then known Serve ports, then the legacy private HTTP port. */
  async function probeThreebot(entry: Cached, origins: URL[], deadline: AbortSignal, { tailnetHost, configured, online = true, refresh = false, identityPending = false, pendingOrigins }: {
    tailnetHost?: string | null; configured?: URL | null; online?: boolean; refresh?: boolean; identityPending?: boolean;
    pendingOrigins?: ReadonlySet<string>;
  } = {}) {
    const privateOrigins = origins.filter((url) => {
      const host = normalizedHost(url.hostname);
      return !isLocalHost(host) && !isRelayHost(host) && (isPrivateHost(host) ||
        (!isIP(host) && (entry.confirmedHosts?.includes(host) || host === configured?.hostname)));
    });
    const tailnetHosts = new Set<string>();
    if (tailnetHost && isTailnetHost(tailnetHost)) tailnetHosts.add(tailnetHost);
    for (const url of privateOrigins) {
      const host = normalizedHost(url.hostname);
      if (isTailnetHost(host)) tailnetHosts.add(host);
    }
    const httpHosts = new Set([...privateOrigins.map((url) => url.hostname), ...tailnetHosts]);
    const cachedUrl = URL.parse(entry.threebotUrl ?? "");
    const cachedOrigin = cachedUrl && (httpHosts.has(cachedUrl.hostname) || configured?.hostname === cachedUrl.hostname)
      ? remoteNodeOrigin(cachedUrl.href) : null;
    const https = [...new Set([
      ...[...privateOrigins, ...(configured ? [configured] : [])].map((url) => remoteNodeOrigin(url.href))
        .filter((origin): origin is string => origin !== null),
      ...[...tailnetHosts].flatMap((host) => TAILSCALE_SERVE_HTTPS_PORTS.map((port) => tailnetUrl(host, port))),
      ...(cachedOrigin ? [cachedOrigin] : []),
    ])].filter((origin) => !pendingOrigins?.has(origin)).slice(0, MAX_HEALTH_ORIGINS - MAX_LINK_ORIGINS);
    const http = [...httpHosts].map((host) => `http://${host}:${THREEBOT_PORT}`)
      .filter((origin) => !pendingOrigins?.has(origin)).slice(0, MAX_LINK_ORIGINS);
    const candidates = [online, identityPending, entry.selectedTailnetPeer?.id, ...https, ...http].join(" ");
    const checkedAt = now();
    const previous = entry.health;
    if (!refresh && previous?.status !== "unknown" && previous?.candidates === candidates && checkedAt - previous.checkedAt <
      (previous.status === "detected" ? PROBE_EVERY : RETRY_HEALTH_AFTER)) return;

    async function check(origin: string): Promise<HealthResult> {
      const response = await discoveryRequest(new URL("/api/health", origin), deadline, 2000);
      if (response.status !== undefined && response.status >= 500) {
        return { origin, complete: response.complete, httpStatus: response.status, error: response.error, diagnostic: response.diagnostic };
      }
      const health = response.data as { ok?: boolean; version?: string } | null | undefined;
      const version = health?.ok === true && typeof health.version === "string" ? health.version : undefined;
      return {
        origin,
        complete: response.complete,
        version,
        ...(!version && response.diagnostic ? { error: response.error, diagnostic: response.diagnostic } : {}),
      };
    }

    const results = await Promise.all(https.map(check));
    if (!results.some((result) => result.version)) results.push(...await Promise.all(http.map(check)));
    const detected = results.find((result) => result.version);
    if (detected) {
      entry.threebotVersion = detected.version;
      entry.threebotUrl = detected.origin;
      entry.health = { status: "detected", checkedAt, candidates };
      return;
    }
    const error = results.find((result) => result.origin === entry.threebotUrl && result.httpStatus !== undefined)
      ?? results.find((result) => result.httpStatus !== undefined);
    const known = previous?.status === "unreachable" || entry.threebotUrl || entry.threebotVersion;
    const incomplete = deadline.aborted || identityPending || results.some((result) => !result.complete);
    const status = error || known ? "unreachable" : incomplete ? "unknown" : "not_detected";
    const unreachableUrl = error?.origin ?? previous?.url ?? entry.threebotUrl ?? undefined;
    const bestDiagnostic = status === "unreachable"
      ? (unreachableUrl ? results.find((result) => result.origin === unreachableUrl && result.diagnostic) : undefined)
        ?? (error?.diagnostic ? error : undefined)
        ?? (!unreachableUrl
          ? results.find((result) => result.diagnostic && (result.diagnostic.category === "cloudflare_access" || result.diagnostic.category === "tls" || result.diagnostic.category === "redirect"))
            ?? results.find((result) => result.diagnostic && result.diagnostic.category !== "connection_refused" && result.diagnostic.httpStatus !== 404)
          : undefined)
      : undefined;
    entry.health = {
      status,
      url: error?.origin ?? previous?.url ?? (!entry.threebotUrl ? bestDiagnostic?.origin : undefined),
      httpStatus: error?.httpStatus,
      ...(bestDiagnostic?.error ? { error: bestDiagnostic.error, diagnostic: bestDiagnostic.diagnostic } : {}),
      checkedAt,
      candidates,
    };
  }

  function rememberDescriptor(entry: Cached, descriptor: Descriptor) {
    entry.t3Version = descriptor.serverVersion ?? null;
    entry.laptop = descriptor.platform?.machine === "laptop";
    if (typeof descriptor.alwaysOn === "boolean") entry.alwaysOn = descriptor.alwaysOn;
    entry.canHandoff = descriptor.capabilities?.threadImport === true;
    entry.scheduledTaskGateScripts = descriptor.capabilities?.scheduledTaskGateScripts === true;
  }

  /** T3 metadata can come from the relay. The Threebot check uses its own list of private addresses. */
  function needsLinkMetadata(entry: Cached, origins: URL[], refresh: boolean) {
    return refresh || entry.describedOrigins !== origins.map((url) => url.origin).join(" ") ||
      entry.probedAt === undefined || now() - entry.probedAt >= PROBE_EVERY;
  }

  async function probeLink(entry: Cached, link: PeerLink, origins: URL[], metadata: (url: URL) => Promise<DescriptorResult>, refresh: boolean) {
    if (!needsLinkMetadata(entry, origins, refresh)) return;
    const results = await Promise.all(origins.map((url) => metadata(url)));
    if (results.every(({ complete }) => complete)) {
      entry.probedAt = now();
      entry.describedOrigins = origins.map((url) => url.origin).join(" ");
    }
    const descriptor = results.find(({ descriptor }) => descriptor?.environmentId === link.environmentId)?.descriptor;
    if (descriptor) {
      entry.descriptorLabel = descriptor.label;
      rememberDescriptor(entry, descriptor);
    }
  }

  async function discover(refresh: boolean) {
    const deadline = AbortSignal.timeout(DISCOVERY_BUDGET);
    const [descriptor, links, routes, tsPeers] = await Promise.all([
      withTimeout(localDescriptor(), 4000, "Local descriptor timed out").catch(() => null),
      withTimeout(listLinks(), 4000, "T3 links timed out").catch(() => null),
      withTimeout(routeFiles(), 4000, "Machine routes timed out").catch((): Record<string, { baseUrl: string }> => ({})),
      tailscalePeers ? withTimeout(tailscalePeers(), 4000, "Tailscale peers timed out").catch((): TailscalePeer[] => []) : Promise.resolve([] as TailscalePeer[]),
    ]);
    const store = await loadCache();
    const localCaps = descriptor?.capabilities ?? {};
    const localCanPairClient = localCaps.linkClientPairing === true && Boolean(pairClient);
    const localCanStreamLinked = localCaps.linkThreadStream === true;
    const local: Machine = {
      environmentId: descriptor?.environmentId ?? "local", label: descriptor?.label ?? "This machine", local: true, status: descriptor ? "online" : "unreachable",
      lastSeenAt: descriptor ? new Date(now()).toISOString() : null, t3Version: descriptor?.serverVersion ?? null,
      threebotVersion: version, threebotStatus: "detected",
      laptop: descriptor?.platform?.machine === "laptop", route: "local", paired: false, lastError: descriptor ? null : `T3 Code doesn't answer at ${t3Url}`,
      alwaysOn: typeof descriptor?.alwaysOn === "boolean" ? descriptor.alwaysOn : descriptor?.platform?.machine !== "laptop",
      canHandoff: localCaps.threadImport === true,
      scheduledTaskGateScripts: localCaps.scheduledTaskGateScripts === true,
    };
    const paired = new Set(Object.keys(await readRoutes(routesFile).catch((): Routes => ({}))));
    const machines: Machine[] = [local];
    const seen = new Set([local.environmentId]);
    const peers = tsPeers.filter((peer) => isTailnetHost(normalizedHost(peer.dnsName)));
    type Source = {
      id: string; entry: Cached; origins: URL[]; configured: URL | null; link?: PeerLink; directOnline?: boolean;
      aliases: Map<string, string>; pendingAliases: Set<string>; extraOrigins: URL[];
    };
    const sources: Source[] = [];

    for (const link of links ?? []) {
      if (!ID.test(link.environmentId) || seen.has(link.environmentId)) continue;
      seen.add(link.environmentId);
      const configured = URL.parse(routes[link.environmentId]?.baseUrl ?? "");
      const origins = linkOrigins([...(configured ? [configured.href] : []), ...(link.urls ?? [])]);
      sources.push({ id: link.environmentId, link, configured, origins, entry: store[link.environmentId] ??= {}, aliases: new Map(), pendingAliases: new Set(), extraOrigins: [] });
    }
    for (const [id, route] of Object.entries(routes)) {
      if (!ID.test(id) || seen.has(id)) continue;
      seen.add(id);
      const configured = URL.parse(route.baseUrl);
      const origins = configured ? linkOrigins([configured.href]) : [];
      sources.push({ id, configured, origins, entry: store[id] ??= {}, aliases: new Map(), pendingAliases: new Set(), extraOrigins: [] });
    }

    // Exact linked Tailnet addresses can expand into health checks on the supported Serve ports
    // even if the Tailscale roster is unavailable. Verify identities on those same ports.
    const aliasCandidates = new Map<string, Set<string>>();
    function registerAlias(host: string, canonical: string) {
      const candidates = aliasCandidates.get(host) ?? new Set<string>();
      candidates.add(canonical);
      aliasCandidates.set(host, candidates);
    }
    for (const peer of peers) {
      for (const alias of peerHosts(peer)) registerAlias(alias, normalizedHost(peer.dnsName));
    }
    const peerIds = new Map(peers.map((peer) => [normalizedHost(peer.dnsName), peer.id]));
    function rememberTailnetHost(entry: Cached, host: string) {
      entry.tailscaleHost = host;
      const peerId = peerIds.get(host);
      if (peerId) entry.selectedTailnetPeer = { host, id: peerId };
      else if (entry.selectedTailnetPeer?.host !== host) delete entry.selectedTailnetPeer;
    }
    const rosterAliases = new Set(aliasCandidates.keys());
    for (const { origins, entry } of sources) {
      for (const url of origins) {
        const host = normalizedHost(url.hostname);
        const canonical = entry.tailnetAliases?.[host];
        if (!rosterAliases.has(host) && canonical && isTailnetHost(canonical)) registerAlias(host, canonical);
      }
    }
    for (const source of sources) {
      const { entry, origins, aliases, pendingAliases } = source;
      const peerIdsByAlias: Record<string, string> = {};
      const invalidateIdentities = new Set<string>();
      const selectedPeer = entry.selectedTailnetPeer;
      if (selectedPeer && peerIds.has(selectedPeer.host) && peerIds.get(selectedPeer.host) !== selectedPeer.id) {
        // Relay-only links have no direct Tailnet URL. Keep the former peer ID until the
        // replacement identifies itself, even when both peers used the same MagicDNS name.
        pendingAliases.add(selectedPeer.host);
        invalidateIdentities.add(selectedPeer.host);
      }
      for (const url of origins) {
        const host = normalizedHost(url.hostname);
        const reported = aliasCandidates.get(host);
        const canonical = isTailnetHost(host) ? host : reported?.size === 1 ? [...reported][0] : undefined;
        const previous = entry.tailnetAliases?.[host];
        const changed = rosterAliases.has(host) && previous !== canonical && Boolean(previous || entry.identities?.[url.origin]);
        const peerId = canonical ? peerIds.get(canonical) : undefined;
        const previousPeerId = entry.tailnetPeerIds?.[host];
        if (canonical && peerId && previousPeerId && peerId !== previousPeerId) {
          pendingAliases.add(host);
          invalidateIdentities.add(canonical);
        }
        if (changed || entry.pendingTailnetAliases?.includes(host)) pendingAliases.add(host);
        if (canonical && isTailnetHost(canonical)) {
          aliases.set(host, canonical);
          registerAlias(host, canonical);
          const knownPeerId = peerId ?? (previous === canonical ? previousPeerId : undefined);
          if (knownPeerId) peerIdsByAlias[host] = knownPeerId;
        }
      }
      if (pendingAliases.size) {
        // A descriptor cached for a previous roster mapping cannot prove who owns the address now.
        delete entry.probedAt;
        const identities = entry.identities ?? {};
        for (const origin of Object.keys(identities)) {
          const host = normalizedHost(URL.parse(origin)?.hostname ?? "");
          if (pendingAliases.has(host) || invalidateIdentities.has(host)) delete identities[origin];
        }
        forgetWrongHosts(entry, invalidateIdentities);
      }
      entry.tailnetAliases = Object.fromEntries(aliases);
      entry.tailnetPeerIds = peerIdsByAlias;
      source.extraOrigins = [...new Set(aliases.values())].flatMap(serveOrigins);
      const remembered = URL.parse(entry.threebotUrl ?? "");
      if (remembered && [...aliases.values()].includes(normalizedHost(remembered.hostname)) && remoteNodeOrigin(remembered.href)) {
        source.extraOrigins.push(remembered);
      }
    }
    function physicalHost(host: string) {
      const candidates = aliasCandidates.get(host);
      return !isTailnetHost(host) && candidates?.size === 1 ? [...candidates][0] : host;
    }
    function verifiedPeerAliases(peer: TailscalePeer) {
      const canonical = normalizedHost(peer.dnsName);
      return peerHosts(peer).filter((host) => host === canonical ||
        (aliasCandidates.get(host)?.size === 1 && physicalHost(host) === canonical));
    }

    // Gather T3 identities before assigning gateway addresses. A relay or a user-visible name can
    // suggest a match, but any explicit conflicting identity takes precedence across the roster.
    const metadataDeadline = AbortSignal.any([deadline, AbortSignal.timeout(3200)]);
    const observations = new Map<string, Map<string, Descriptor>>();
    const currentIdentities = new Map<string, Set<string>>();
    const requests = new Map<string, Promise<DescriptorResult>>();
    const resultsByOrigin = new Map<string, DescriptorResult>();
    const incompleteHosts = new Set<string>();
    const deferredHosts = new Set<string>();
    function observe(rawHost: string, id: string, descriptor: Descriptor) {
      const host = physicalHost(rawHost);
      const identities = observations.get(host) ?? new Map<string, Descriptor>();
      identities.set(id, descriptor);
      observations.set(host, identities);
    }

    function metadata(url: URL, configured = false) {
      const existing = requests.get(url.origin);
      if (existing) return existing;
      const request = describe(url, metadataDeadline, 2500, configured).then((result) => {
        const remote = result.descriptor;
        const host = physicalHost(normalizedHost(url.hostname));
        resultsByOrigin.set(url.origin, result);
        if (!result.complete) incompleteHosts.add(host);
        if (result.budgetExhausted) deferredHosts.add(host);
        if (remote?.environmentId && ID.test(remote.environmentId)) {
          observe(host, remote.environmentId, remote);
          const exactHost = normalizedHost(url.hostname);
          const current = currentIdentities.get(exactHost) ?? new Set<string>();
          current.add(remote.environmentId);
          currentIdentities.set(exactHost, current);
        }
        return result;
      });
      requests.set(url.origin, request);
      return request;
    }
    function peerFor(source: Source) {
      const { entry, origins, link } = source;
      const host = entry.selectedTailnetPeer?.host ?? entry.tailscaleHost;
      const cachedHost = host ? normalizedHost(host) : null;
      return matchingPeer(peers, origins, cachedHost, [link?.label, entry.descriptorLabel]);
    }

    // Check named and explicitly linked peers before unrelated devices. Rotate past peers that got
    // their whole scan last time so each pass can make progress on a large tailnet.
    const referenced = new Set<string>();
    for (const source of sources) {
      const match = peerFor(source);
      if (match) referenced.add(normalizedHost(match.dnsName));
      const hosts = new Set(source.origins.map((url) => normalizedHost(url.hostname)));
      for (const peer of peers) {
        if (verifiedPeerAliases(peer).some((host) => hosts.has(host))) referenced.add(normalizedHost(peer.dnsName));
      }
    }
    const onlinePeers = peers.filter((peer) => peer.online).sort((a, b) =>
      Number(deferredPeers.has(normalizedHost(b.dnsName))) - Number(deferredPeers.has(normalizedHost(a.dnsName))));
    function peerOrigins(peer: TailscalePeer) {
      const host = normalizedHost(peer.dnsName);
      const remembered = sources.flatMap(({ entry }) => {
        const url = URL.parse(entry.threebotUrl ?? "");
        return url && normalizedHost(url.hostname) === host && remoteNodeOrigin(url.href) ? [url] : [];
      });
      return [...serveOrigins(host), ...remembered];
    }
    function linkMetadataOrigins({ link, entry, origins }: Source) {
      if (!link) return [];
      // Private linked origins can identify a gateway even when the T3 relay is offline.
      if (link.status === "reachable") return origins;
      return origins.filter((url) => {
        const host = normalizedHost(url.hostname);
        return !isRelayHost(host) && (isPrivateHost(host) || entry.confirmedHosts?.includes(host));
      });
    }
    async function probeSource(source: Source) {
      const { id, entry, configured, link } = source;
      const direct = configured && metadata(configured, true);
      const extras = Promise.all(source.extraOrigins.map((url) => metadata(url)));
      if (link) await probeLink(entry, link, linkMetadataOrigins(source), metadata, refresh);
      if (configured && direct) {
        const { descriptor: remote } = await direct;
        if (remote?.environmentId === id) {
          source.directOnline = true;
          rememberDescriptor(entry, remote);
          entry.label = remote.label;
          entry.alwaysOn ??= !entry.laptop;
        }
      }
      await extras;
    }
    const offset = sources.length ? nextSource++ % sources.length : 0;
    const prioritySources = [...sources.slice(offset), ...sources.slice(0, offset)].sort((a, b) =>
      Number(deferredSources.has(b.id)) - Number(deferredSources.has(a.id)) ||
      Number(b.entry.health?.status === "unknown") - Number(a.entry.health?.status === "unknown"));
    const peerTargets = onlinePeers.filter((peer) => referenced.has(normalizedHost(peer.dnsName))).flatMap(peerOrigins);
    const sourcePlans = prioritySources.map((source) => {
      const origins = linkMetadataOrigins(source);
      return [
        ...(source.configured ? [{ url: source.configured, configured: true }] : []),
        ...(needsLinkMetadata(source.entry, origins, refresh) ? origins.map((url) => ({ url, configured: false })) : []),
        ...source.extraOrigins.map((url) => ({ url, configured: false })),
      ];
    });
    const sourceTargets: (typeof sourcePlans)[number] = [];
    for (let index = 0; index < Math.max(0, ...sourcePlans.map((plan) => plan.length)); index++) {
      for (const plan of sourcePlans) if (plan[index]) sourceTargets.push(plan[index]);
    }
    // Interleave individual addresses from different sources before any large list can fill all
    // the available requests. A small peer's full Serve check can then finish on the same scan.
    for (let index = 0; index < Math.max(sourceTargets.length, peerTargets.length); index++) {
      const peer = peerTargets[index];
      const source = sourceTargets[index];
      if (peer) void metadata(peer);
      if (source) void metadata(source.url, source.configured);
    }
    await Promise.all([
      ...prioritySources.map(probeSource),
      ...onlinePeers.flatMap(peerOrigins).map((url) => metadata(url)),
    ]);

    // Keep positive identity observations per origin. A successful descriptor at one port cannot
    // erase a conflicting identity previously seen on another port whose descriptor is cached.
    for (const { id, entry, origins, configured, extraOrigins, pendingAliases } of sources) {
      const confirmed = new Set<string>();
      const remembered: Record<string, string> = {};
      for (const url of origins) {
        if (resultsByOrigin.get(url.origin)?.descriptor?.environmentId !== id) continue;
        const host = normalizedHost(url.hostname);
        pendingAliases.delete(host);
        if (isIP(host) && rosterAliases.has(host)) pendingAliases.delete(physicalHost(host));
      }
      for (const host of pendingAliases) {
        if (currentIdentities.get(host)?.has(id)) pendingAliases.delete(host);
      }
      entry.pendingTailnetAliases = pendingAliases.size ? [...pendingAliases] : undefined;
      for (const url of [...origins, ...extraOrigins, ...(configured ? [configured] : [])]) {
        const current = resultsByOrigin.get(url.origin)?.descriptor;
        const environmentId = current?.environmentId ?? entry.identities?.[url.origin];
        if (!environmentId || !ID.test(environmentId)) continue;
        const host = normalizedHost(url.hostname);
        remembered[url.origin] = environmentId;
        if (!observations.get(physicalHost(host))?.has(environmentId)) observe(host, environmentId, { environmentId });
        if (environmentId === id) confirmed.add(host);
      }
      entry.identities = remembered;
      entry.confirmedHosts = [...confirmed];
    }

    // A peer's identity scan includes the exact link URLs using its IPs and other aliases as
    // well as its MagicDNS name. An unresolved check on either keeps every alias out of pairing.
    const incompletePeers = new Set(peers.filter((peer) =>
      verifiedPeerAliases(peer).some((host) => incompleteHosts.has(physicalHost(host)))).map((peer) => normalizedHost(peer.dnsName)));
    deferredPeers = new Set(peers.filter((peer) =>
      verifiedPeerAliases(peer).some((host) => deferredHosts.has(physicalHost(host)))).map((peer) => normalizedHost(peer.dnsName)));
    deferredSources = new Set(sources.filter(({ origins, extraOrigins, configured }) =>
      [...origins, ...extraOrigins, ...(configured ? [configured] : [])].some((url) =>
        deferredHosts.has(physicalHost(normalizedHost(url.hostname))))).map(({ id }) => id));

    const peerIdentities = new Map(peers.map((peer) => [
      normalizedHost(peer.dnsName),
      new Map(verifiedPeerAliases(peer).flatMap((host) => [...(observations.get(physicalHost(host)) ?? [])])),
    ]));
    const owners = new Map<string, string | null>();
    for (const peer of peers) {
      const host = normalizedHost(peer.dnsName);
      if (incompletePeers.has(host)) continue;
      const identities = peerIdentities.get(host)!;
      if (identities.size) {
        owners.set(host, identities.size === 1 ? identities.keys().next().value! : null);
        continue;
      }
      const aliases = verifiedPeerAliases(peer);
      const claims = sources.filter(({ origins, pendingAliases }) => origins.some((url) => {
        const host = normalizedHost(url.hostname);
        return aliases.includes(host) && !pendingAliases.has(host);
      }));
      if (claims.length) owners.set(host, claims.length === 1 ? claims[0].id : null);
    }

    // A name or cached peer can fill in a relay-only link when neither the peer's descriptor nor
    // an exact link address gives its identity. Ambiguous names do not claim a peer.
    const claims = new Map<string, string[]>();
    for (const source of sources) {
      if (source.pendingAliases.size || [...owners.values()].includes(source.id)) continue;
      const peer = peerFor(source);
      if (!peer?.online) continue;
      if (source.entry.selectedTailnetPeer && source.entry.selectedTailnetPeer.id !== peer.id) continue;
      const host = normalizedHost(peer.dnsName);
      if (incompletePeers.has(host) || owners.has(host)) continue;
      claims.set(host, [...(claims.get(host) ?? []), source.id]);
    }
    for (const [host, ids] of claims) owners.set(host, ids.length === 1 ? ids[0] : null);

    const pendingOrigins = new Set([...resultsByOrigin].filter(([, result]) => !result.complete).map(([origin]) => origin));
    const pendingLinkedHosts = new Set(sources.flatMap(({ origins, configured }) =>
      [...origins, ...(configured ? [configured] : [])].filter((url) => pendingOrigins.has(url.origin))
        .map((url) => physicalHost(normalizedHost(url.hostname)))));
    const gatewayChecks: Array<{ priority: number; run: () => Promise<void> }> = [];
    function checkGateway(machine: Machine, entry: Cached, origins: URL[], configured: URL | null, tailnetHost: string | null | undefined, identityPending = false) {
      gatewayChecks.push({
        priority: entry.health?.status === "unknown" ? 0 : 1,
        run: async () => {
          await probeThreebot(entry, origins, deadline, { tailnetHost, configured, online: machine.status === "online", refresh, identityPending, pendingOrigins });
          Object.assign(machine, threebotFields(entry));
        },
      });
    }

    const waitingPeers = peers.filter((peer) => incompletePeers.has(normalizedHost(peer.dnsName)));
    const waitingHosts = new Set(waitingPeers.flatMap(verifiedPeerAliases));
    const waiting = (host: string) => incompleteHosts.has(physicalHost(host)) || waitingHosts.has(host) ||
      waitingHosts.has(physicalHost(host)) || (aliasCandidates.get(host)?.size ?? 0) > 1;
    for (const source of sources) {
      const { id, entry, origins, configured, link, pendingAliases } = source;
      const wrong = new Set(pendingAliases);
      for (const [host, identities] of observations) {
        if (identities.size > 1 || !identities.has(id)) wrong.add(host);
      }
      for (const peer of peers) {
        const owner = owners.get(normalizedHost(peer.dnsName));
        if (owner !== undefined && owner !== id) for (const alias of verifiedPeerAliases(peer)) wrong.add(alias);
      }
      for (const alias of aliasCandidates.keys()) {
        if (wrong.has(physicalHost(alias))) wrong.add(alias);
      }
      forgetWrongHosts(entry, wrong);
      // When all explicit routes on a host have answered, a matching descriptor establishes
      // ownership even if a separate Serve port times out. That port stays out of health probes.
      // A pending linked alias still blocks the entire host, as does any known conflict.
      const verifiedLinkedHosts = new Set<string>();
      for (const url of origins) {
        const host = normalizedHost(url.hostname);
        const canonical = physicalHost(host);
        const result = resultsByOrigin.get(url.origin);
        const identity = result ? result.descriptor?.environmentId : entry.identities?.[url.origin];
        if (identity !== id || wrong.has(host) || pendingLinkedHosts.has(canonical) || (aliasCandidates.get(host)?.size ?? 0) > 1) continue;
        verifiedLinkedHosts.add(host);
        // The roster ties a unique Tailnet IP to its MagicDNS host. With only a cached alias
        // or a short name that could resolve on the LAN, require a current MagicDNS descriptor.
        if ((isIP(host) && rosterAliases.has(host)) || currentIdentities.get(canonical)?.has(id)) verifiedLinkedHosts.add(canonical);
      }
      const waitingForHost = (host: string) => waiting(host) && !verifiedLinkedHosts.has(host);
      const waitingForIdentity = (url: URL) => waitingForHost(normalizedHost(url.hostname));
      const usable = origins.filter((url) => !wrong.has(normalizedHost(url.hostname)) && !waitingForIdentity(url));
      const routeUrl = configured && !wrong.has(normalizedHost(configured.hostname)) && !waitingForIdentity(configured) ? configured : null;
      const verified = new Set(peers.map((peer) => normalizedHost(peer.dnsName)).filter((host) => owners.get(host) === id && !wrong.has(host)));
      const linkedTailnet = usable.map((url) => {
        const host = normalizedHost(url.hostname);
        if (isTailnetHost(host)) return host;
        const canonical = physicalHost(host);
        return isTailnetHost(canonical) && !waitingForHost(canonical) &&
          (verifiedLinkedHosts.has(canonical) || verified.has(canonical) || currentIdentities.get(canonical)?.has(id)) ? canonical : undefined;
      }).find((host) => host !== undefined);
      const tailnetHost = linkedTailnet ?? (verified.size === 1 ? [...verified][0] : undefined);
      if (tailnetHost) rememberTailnetHost(entry, tailnetHost);
      // The peer scan can supply metadata even when the link URL only reaches the relay.
      const peerDescriptor = tailnetHost && peerIdentities.get(tailnetHost)?.get(id);
      if (peerDescriptor && (!link || !entry.t3Version)) rememberDescriptor(entry, peerDescriptor);

      const online = link ? link.status === "reachable" : source.directOnline === true;
      if (online) entry.lastSeenAt = new Date(now()).toISOString();
      if (link) entry.label = link.label;
      const isDirect = Boolean(configured || paired.has(id));
      const route = isDirect || !link ? "direct" : link.status === "expired" ? "none" : "linked";
      const status = link ? machineStatus(link, entry.laptop === true, entry.alwaysOn) :
        online ? "online" : entry.laptop || entry.alwaysOn === false ? "asleep" : "unreachable";
      const lastSeenAt = [entry.lastSeenAt, link?.lastReachedAt].filter((value): value is string => typeof value === "string").sort().at(-1) ?? null;
      const machine: Machine = {
        environmentId: id, label: entry.label || (link ? "Linked machine" : id), local: false,
        status, lastSeenAt, t3Version: entry.t3Version ?? null, ...threebotFields(entry),
        laptop: entry.laptop === true, alwaysOn: entry.alwaysOn ?? !entry.laptop,
        route, paired: paired.has(id), lastError: link ? link.lastError : online ? null : "Doesn't answer at its configured address",
        access: link?.access ?? null,
        canAutoPair: localCanPairClient && route === "linked" && online && (!link?.access || link.access === "full-access"),
        canStreamLinked: localCanStreamLinked && route === "linked" && online,
        canHandoff: entry.canHandoff === true, scheduledTaskGateScripts: entry.scheduledTaskGateScripts === true,
        tailscaleHost: entry.tailscaleHost && !waitingForHost(normalizedHost(entry.tailscaleHost)) ? entry.tailscaleHost : null,
      };
      machines.push(machine);
      const peer = peerFor(source);
      const identityPending = pendingAliases.size > 0 || origins.some((url) => waiting(normalizedHost(url.hostname))) ||
        Boolean(peer && incompletePeers.has(normalizedHost(peer.dnsName)));
      checkGateway(machine, entry, usable, routeUrl, tailnetHost, identityPending);
    }

    // Add each remaining online peer with a verified T3 identity once, sharing the same probe budget.
    for (const peer of peers) {
      const host = normalizedHost(peer.dnsName);
      const id = owners.get(host);
      const remote = id && peerIdentities.get(host)?.get(id);
      if (!peer.online || !id || !remote || seen.has(id)) continue;
      seen.add(id);
      const entry = store[id] ??= {};
      rememberDescriptor(entry, remote);
      entry.label = remote.label ?? peer.hostName;
      entry.alwaysOn ??= !entry.laptop;
      entry.lastSeenAt = new Date(now()).toISOString();
      rememberTailnetHost(entry, host);
      const machine: Machine = {
        environmentId: id, label: entry.label, local: false,
        status: "online", lastSeenAt: entry.lastSeenAt, t3Version: entry.t3Version ?? null,
        ...threebotFields(entry), laptop: entry.laptop === true, alwaysOn: entry.alwaysOn ?? !entry.laptop,
        route: "none", paired: false, lastError: null,
        canHandoff: entry.canHandoff === true, scheduledTaskGateScripts: entry.scheduledTaskGateScripts === true, tailscaleHost: host,
      };
      machines.push(machine);
      checkGateway(machine, entry, [], null, host);
    }
    await Promise.all(gatewayChecks.sort((a, b) => a.priority - b.priority).map(({ run }) => run()));
    await saveCache().catch(() => {});
    return { machines, linksSupported: links !== null, links: links ?? [] };
  }

  /** Every machine; answers from a look at most `maxAge` old so the app and the monitor share one. */
  function list({ maxAge = 15_000, refreshHealth = false }: { maxAge?: number; refreshHealth?: boolean } = {}): ReturnType<typeof discover> {
    if (refreshHealth && last?.pending && !last.refreshHealth) {
      return last.value.catch(() => null).then(() => list({ maxAge, refreshHealth }));
    }
    if (!last || (!last.pending && (refreshHealth || now() - last.at > maxAge))) {
      const request = { at: now(), pending: true, refreshHealth, value: discover(refreshHealth) };
      last = request;
      void request.value.then(() => { request.pending = false; }, () => { if (last === request) last = null; });
    }
    return last.value;
  }

  async function pairRequest(targetUrl: URL, init: RequestInit): Promise<{ response: Response; addresses?: Pinned[] }> {
    if (!testFetch) {
      const host = normalizedHost(targetUrl.hostname);
      const addresses = await resolvePeerAddresses(targetUrl, {
        allowPublic: targetUrl.protocol === "https:" && !isTailnetHost(host) && !isPrivateHost(host),
        allowLoopback: Boolean(safeOrigin(targetUrl.href)),
      });
      const response = await fetchPinnedPeer(targetUrl, init, addresses, { attemptTimeoutMs: 3000, purpose: "t3-pair" });
      return { response, addresses };
    }
    let response: Response;
    try {
      response = await testFetch(targetUrl.href, init);
    } catch (error) {
      throw formatPeerError(error, { url: targetUrl, purpose: "t3-pair" });
    }
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {});
      throw formatPeerHttpError({ url: targetUrl, response, purpose: "t3-pair" });
    }
    return { response };
  }

  async function readPairJson(response: Response): Promise<{ json: any; preview: string }> {
    const text = await readCappedText(response, MAX_DISCOVERY_BODY, undefined, undefined, true).catch(() => "") ?? "";
    const preview = text.slice(0, 4096);
    if (!text) return { json: null, preview };
    try {
      return { json: JSON.parse(text), preview };
    } catch {
      return { json: null, preview };
    }
  }

  /**
   * Swap a one-time pairing code from the other machine for a session there (T3's own token
   * exchange), and route that machine directly from now on.
   */
  async function pair(environmentId: string, code: string, explicitUrl?: string | string[]) {
    if (!ID.test(environmentId)) throw failure("Invalid machine");
    const pairing = String(code ?? "").trim();
    if (!pairing || pairing.length > 512 || /\s/.test(pairing)) throw failure("Enter the pairing code from the other machine");
    const { links, machines } = await list({ maxAge: 0 });
    const known = machines.find((m) => m.environmentId === environmentId);
    const explicitList = Array.isArray(explicitUrl) ? explicitUrl : explicitUrl ? [explicitUrl] : [];
    const candidates = explicitList.length
      ? explicitList
      : [
          ...(links.find((link) => link.environmentId === environmentId)?.urls ?? []),
          ...(known?.tailscaleHost ? serveOrigins(known.tailscaleHost).map((url) => url.origin) : []),
        ];
    const origins = [...new Set(candidates.map(safeOrigin).filter((origin): origin is string => Boolean(origin)))];
    if (!origins.length) throw failure("Threebot doesn't know a secure address for this machine. Enter its HTTPS address.");
    const errorScore = (err: Error, verifiedMachine = false): number => {
      if (verifiedMachine) return 6;
      if (err instanceof PeerRequestError) {
        const cat = err.diagnostic.category;
        if (cat === "cloudflare_access" || cat === "tls" || cat === "redirect") return 5;
        if (cat === "http_status" || cat === "invalid_response") return 4;
        if (cat === "timeout" || cat === "dns" || cat === "network") return 3;
        if (cat === "connection_refused") return 2;
        return 1;
      }
      return 4;
    };
    let lastError: Error = failure("The machine didn't answer.", 502);
    let lastScore = 0;
    const recordError = (err: Error, verifiedMachine = false) => {
      const score = errorScore(err, verifiedMachine);
      if (score > lastScore) {
        lastError = err;
        lastScore = score;
      }
    };

    // Probe unauthenticated descriptors in parallel so multiple Tailscale Serve ports never stack
    // sequentially into ~55s failure delays, then send the secret pairing code only to verified origins.
    const probes = await Promise.all(origins.map(async (origin) => {
      const descriptorUrl = new URL("/.well-known/t3/environment", origin);
      let descResult: { response: Response; addresses?: Pinned[] };
      try {
        descResult = await pairRequest(descriptorUrl, { redirect: "error", signal: AbortSignal.timeout(8000) });
      } catch (error) {
        return {
          origin,
          verified: false as const,
          error: error instanceof Error ? error : formatPeerError(error, { url: descriptorUrl, purpose: "t3-pair" }),
        };
      }
      const { json: descriptor, preview: descPreview } = await readPairJson(descResult.response);
      if (!descResult.response.ok || !descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) {
        return {
          origin,
          verified: false as const,
          error: formatPeerHttpError({
            url: descriptorUrl,
            response: descResult.response,
            addresses: descResult.addresses,
            purpose: "t3-pair",
            bodyText: descPreview,
            invalidJson: descResult.response.ok,
          }),
        };
      }
      const remoteId = (descriptor as Descriptor).environmentId;
      if (typeof remoteId !== "string" || !remoteId) {
        const safeUrl = safeDiagnosticUrl(descriptorUrl);
        const addressFamily = addressFamilyOf(descResult.addresses);
        const hint = "Another service (such as Threebot or another Tailscale Serve route) may be using this port instead of T3 Code.";
        return {
          origin,
          verified: false as const,
          error: new PeerRequestError(
            `That address (${safeUrl}) did not answer as T3 Code (missing environmentId). ${hint}`,
            {
              status: 502,
              code: "INVALID_RESPONSE",
              diagnostic: {
                url: safeUrl,
                ...(addressFamily ? { addressFamily } : {}),
                category: "invalid_response",
                httpStatus: descResult.response.status,
                hint,
              },
            },
          ),
        };
      }
      if (remoteId !== environmentId) {
        return {
          origin,
          verified: false as const,
          error: failure(`That address (${safeDiagnosticUrl(descriptorUrl)}) answers as a different machine.`, 502),
        };
      }
      return { origin, verified: true as const };
    }));

    for (const probe of probes) {
      if (!probe.verified) {
        recordError(probe.error);
        continue;
      }
      const { origin } = probe;
      const tokenUrl = new URL("/oauth/token", origin);
      let tokenResult: { response: Response; addresses?: Pinned[] };
      try {
        tokenResult = await pairRequest(tokenUrl, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
            subject_token: pairing,
            subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
            requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
            client_label: "Threebot",
            client_device_type: "bot",
          }),
        });
      } catch (error) {
        recordError(error instanceof Error ? error : formatPeerError(error, { url: tokenUrl, purpose: "t3-pair" }), true);
        continue;
      }
      const { json: issued, preview: tokenPreview } = await readPairJson(tokenResult.response);
      if (typeof issued?.access_token !== "string" || !issued.access_token || /[\r\n]/.test(issued.access_token)) {
        if (!tokenResult.response.ok && isCloudflareAccessResponse(tokenResult.response, tokenPreview)) {
          recordError(formatPeerHttpError({
            url: tokenUrl,
            response: tokenResult.response,
            addresses: tokenResult.addresses,
            purpose: "t3-pair",
            bodyText: tokenPreview,
            prefix: "The machine didn't accept the pairing code",
          }), true);
          continue;
        }
        if (tokenResult.response.status === 400 || tokenResult.response.status === 401) {
          recordError(failure("That pairing code didn't work. Codes are used once and expire quickly; make a new one.", 502), true);
          break;
        }
        recordError(formatPeerHttpError({
          url: tokenUrl,
          response: tokenResult.response,
          addresses: tokenResult.addresses,
          purpose: "t3-pair",
          bodyText: tokenPreview,
          prefix: "The machine didn't accept the pairing code",
          invalidJson: tokenResult.response.ok,
        }), true);
        continue;
      }
      const tokenFile = path.join(path.dirname(routesFile), `${environmentId}.token`);
      await mkdir(path.dirname(routesFile), { recursive: true, mode: 0o700 });
      const token = issued.access_token;
      await withFileLock(routesFile, async () => {
        await writeTextAtomic(tokenFile, token + "\n", 0o600);
        const routes = await readRoutes(routesFile).catch((): Routes => ({}));
        routes[environmentId] = { baseUrl: origin, tokenFile };
        await saveRoutes(routes);
      });
      last = null;
      onRoutesChanged?.(environmentId);
      return { environmentId, baseUrl: origin };
    }
    throw lastError;
  }

  /**
   * Zero-code pairing using T3 Code's `peerLinks.pairClient`: asks the local T3 to mint a
   * one-time 3-minute pairing credential from the linked machine, then exchanges it for a direct
   * bearer session. Works for any online full-access peer whose T3 advertises `linkClientPairing`.
   */
  async function autoPair(environmentId: string) {
    if (!ID.test(environmentId)) throw failure("Invalid machine");
    if (!pairClient) throw failure("This T3 Code doesn't support automatic pairing over peer links.", 409);
    const result = await pairClient(environmentId);
    if (result.type !== "credential") {
      const reasons: Record<string, string> = {
        link_access: "Automatic pairing requires a Full access link in T3 Code. Pair with a manual code instead.",
        version: "That machine's T3 Code doesn't support automatic pairing yet. Update T3 Code or pair with a manual code.",
        refused: "That machine refused automatic pairing. Pair with a manual code instead.",
        unreachable: "That machine isn't reachable right now.",
      };
      throw failure(reasons[result.reason] ?? "Couldn't pair automatically.", result.reason === "unreachable" ? 503 : 409);
    }
    return pair(environmentId, result.credential, result.urls);
  }

  /** Best-effort background upgrade: auto-pair every online full-access linked peer not yet direct. */
  async function autoPairEligible(): Promise<Array<{ environmentId: string; baseUrl: string }>> {
    if (!pairClient) return [];
    const { machines } = await list({ maxAge: 0 });
    const eligible = machines.filter((m) => !m.local && m.canAutoPair && m.route === "linked" && m.status === "online");
    const paired: Array<{ environmentId: string; baseUrl: string }> = [];
    for (const machine of eligible) {
      try { paired.push(await autoPair(machine.environmentId)); } catch { /* leave as linked */ }
    }
    return paired;
  }

  async function unpair(environmentId: string) {
    if (!ID.test(environmentId)) throw failure("Invalid machine");
    const removed = await withFileLock(routesFile, async () => {
      const routes = await readRoutes(routesFile).catch((): Routes => ({}));
      if (!routes[environmentId]) return false;
      delete routes[environmentId];
      await saveRoutes(routes);
      await rm(path.join(path.dirname(routesFile), `${environmentId}.token`), { force: true });
      return true;
    });
    if (!removed) return { environmentId, paired: false };
    last = null;
    onRoutesChanged?.(environmentId);
    return { environmentId, paired: false };
  }

  return { list, pair, autoPair, autoPairEligible, unpair };
}
export type Machines = ReturnType<typeof createMachines>;

/** A routes file's entries; a file that isn't there has none. */
type Routes = Record<string, { baseUrl: string; tokenFile: string }>;
export async function readRoutes(file: string): Promise<Routes> {
  const stat = await lstat(file).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  if (!stat) return {};
  const routes = JSON.parse(await readFile(file, "utf8"));
  return routes && typeof routes === "object" ? routes : {};
}
