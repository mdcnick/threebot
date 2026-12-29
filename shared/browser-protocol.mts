// Wire contract between the My Browser extension and the gateway, plus the pure URL policy.
// Zero runtime dependencies: the server, the extension's service worker and the tests all import this file.

export const BROWSER_PROTOCOL = 1 as const;
export const BROWSER_WS_PATH = "/api/browser-bridge/ws";

export const HELLO_TIMEOUT_MS = 5_000;
/** The extension pings this often; under Chrome's 30 s idle limit, so the exchange keeps its service worker awake. */
export const CLIENT_PING_MS = 20_000;
/** The gateway drops a socket that stayed silent this long (two missed pings and slack). */
export const SOCKET_SILENCE_MS = 50_000;
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
/** Applies to every frame before `welcome`, except `hello`. */
export const MAX_UNAUTHENTICATED_FRAME_BYTES = 16 * 1024;
/** `hello` carries every lease, so it has its own limit: enough for all of them at their largest. */
export const MAX_HELLO_FRAME_BYTES = 128 * 1024;
export const MAX_DEVICE_LEASES = 10;
/** The extension never reports more tabs in a lease, nor a longer origin: the gateway refuses the frame. */
export const MAX_LEASE_TABS = 20;
export const MAX_ORIGIN_CHARS = 512;

export const CLOSE = {
  SHUTDOWN: 1001,
  TOO_LARGE: 1009,
  TRY_LATER: 1013,
  /** Bad code, bad token, unknown device or no hello in time. Terminal: the extension must pair again. */
  AUTH_FAILED: 4401,
  /** The device was removed while connected. Terminal. */
  REVOKED: 4403,
  /** A newer socket of the same device took over. The extension must not reconnect by itself. */
  REPLACED: 4409,
  /** Unsupported protocol version or malformed frame. Terminal until the extension updates. */
  PROTOCOL: 4426,
} as const;

export type LeaseControl = "bot" | "human";
export type LeaseTab = { tabId: number; origin: string };

export type LeaseSnapshot = {
  leaseId: string;
  /** Written only by the extension. Goes up on Stop, take over, hand back and any change of control. */
  epoch: number;
  control: LeaseControl;
  tabGroupId: number;
  tabs: LeaseTab[];
};

export type LeaseEndReason =
  // Decided in the browser
  | "stopped" | "group_closed" | "tabs_gone" | "debugger_cancelled" | "browser_lost"
  // Decided by the gateway
  | "bot_closed" | "bot_not_allowed" | "device_revoked" | "expired" | "labs_off" | "open_failed" | "unknown_lease" | "epoch_regression";

export type BrowserAction =
  | { type: "click" | "hover"; ref: string }
  | { type: "type"; ref: string; text: string; clear?: boolean }
  | { type: "press"; ref?: string; key: string }
  | { type: "select"; ref: string; values: string[] }
  | { type: "scroll"; ref?: string; deltaX?: number; deltaY?: number }
  | { type: "navigate"; url: string };

/** What a Bot may ask for. Semantic on purpose: no CDP method, script or cookie ever crosses this wire. */
export type BrowserCommand =
  | { op: "open"; url: string; lease?: string; device?: string }
  | { op: "snapshot"; lease: string; tab?: number }
  | { op: "act"; lease: string; tab?: number; action: BrowserAction }
  | { op: "screenshot"; lease: string; tab?: number }
  | { op: "close"; lease: string; tab?: number };

/** The part the extension runs once the gateway has resolved the lease and the tab. */
export type WireCommand =
  | { op: "openTab"; url: string }
  | { op: "snapshot"; tabId: number }
  | { op: "act"; tabId: number; action: BrowserAction }
  | { op: "screenshot"; tabId: number }
  | { op: "closeTab"; tabId: number };

export type ClientFrame = { v: typeof BROWSER_PROTOCOL } & (
  | { type: "pair"; code: string; label: string }
  | { type: "hello"; deviceId: string; token: string; extensionVersion: string; leases: LeaseSnapshot[] }
  | { type: "ping" }
  | { type: "lease.update"; lease: LeaseSnapshot }
  | { type: "lease.ended"; leaseId: string; reason: LeaseEndReason }
  | { type: "result"; id: string; ok: true; lease: LeaseSnapshot; data?: unknown }
  | { type: "result"; id: string; ok: false; error: { code: BrowserErrorCode; message: string } }
);

export type ServerFrame = { v: typeof BROWSER_PROTOCOL } & (
  | { type: "paired"; deviceId: string; token: string }
  /** `leases`: the ids the gateway still honours. The extension ends every other lease it holds. */
  | { type: "welcome"; leases: string[]; blockedHosts: string[] }
  | { type: "pong" }
  /** Creates the tab group. The gateway picks `leaseId`, so a lost answer can still be closed by id. */
  | { type: "lease.open"; id: string; leaseId: string; bot: { slug: string; name: string }; url: string; deadlineMs: number }
  /** Terminal and idempotent, whatever the epoch. */
  | { type: "lease.close"; leaseId: string; reason: LeaseEndReason }
  | { type: "cmd"; id: string; leaseId: string; epoch: number; command: WireCommand; deadlineMs: number }
);

export type BrowserErrorCode =
  | "labs_off" | "bot_not_allowed" | "no_device" | "device_offline" | "multiple_devices"
  | "no_lease" | "lease_ended" | "lease_busy" | "too_many_leases" | "human_in_control" | "stale_epoch"
  | "snapshot_required" | "ambiguous_outcome" | "timeout"
  | "url_blocked" | "tab_not_in_lease" | "stale_ref" | "sensitive_field" | "refused_by_user"
  | "invalid_arguments" | "browser_error";

/** Safe to send again as is. `ambiguous_outcome` never is: the action may have happened. */
export const RETRYABLE: ReadonlySet<BrowserErrorCode> = new Set<BrowserErrorCode>(["device_offline", "lease_busy", "timeout"]);

export type BrowserResult =
  | { ok: true; lease: string; tab: number | null; origin: string | null; data?: unknown }
  | { ok: false; error: { code: BrowserErrorCode; message: string; retryable: boolean; reason?: LeaseEndReason; devices?: Array<{ id: string; label: string }> } };

/** `data` of a `result` for openTab, lease.open, act and snapshot. `text` is required for a snapshot only. */
export type PageData = { url?: string; title?: string; text?: string };
/** `data` of a `result` for a screenshot. */
export type ScreenshotData = { mimeType: "image/png" | "image/jpeg"; base64: string };

/** What a Bot may use right now. Answered by the gateway alone: nothing crosses the wire. */
export type BrowserStatus = {
  ok: true;
  browsers: Array<{ device: string; label: string; online: boolean }>;
  /** `origin` is null while the tab is somewhere the Bot may not read. */
  groups: Array<{ lease: string; device: string; control: LeaseControl; tabs: Array<{ tab: number; origin: string | null }> }>;
};

// ---------- URL policy (pure) ----------

export type UrlPolicy = {
  /** Hosts the user blocked; each one covers its subdomains. */
  blockedHosts: readonly string[];
  /** `host[:port]` under which Threebot or T3 Code answer (APP_URL, the Host the extension connected to…). */
  selfHosts: ReadonlySet<string>;
  /** Names and IPs of this machine, besides loopback. */
  localNames: ReadonlySet<string>;
  /** Ports of the gateway and T3 Code on this machine. */
  localPorts: ReadonlySet<number>;
};
export type UrlVerdict = { ok: true; origin: string; host: string } | { ok: false; reason: "invalid" | "scheme" | "credentials" | "self" | "blocked_host" };

/** Lower case, no brackets and no trailing dot: `Bank.com.` and `bank.com` are the same site. */
export function canonicalHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.+$/, "");
}

/** An IPv4-mapped address (`::ffff:c0a8:109`) is the same machine as `192.168.1.9`. */
function unmapIpv4(host: string): string {
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!mapped) return host;
  const high = parseInt(mapped[1]!, 16), low = parseInt(mapped[2]!, 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

function isLoopbackName(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || /^127\./.test(host) || host === "0.0.0.0"
    || host === "::1" || host === "::";
}

/** Only http(s) sites that are neither Threebot itself nor blocked by the user. Fails closed on anything it can't parse. */
export function checkUrl(raw: unknown, policy: UrlPolicy): UrlVerdict {
  let url: URL;
  try { url = new URL(String(raw)); } catch { return { ok: false, reason: "invalid" }; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: "scheme" };
  if (url.username || url.password) return { ok: false, reason: "credentials" };
  const host = canonicalHost(url.hostname);
  if (!host) return { ok: false, reason: "invalid" };
  const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  const withPort = url.port ? `${host}:${url.port}` : host;
  const address = unmapIpv4(host);
  if (policy.selfHosts.has(withPort) || policy.selfHosts.has(url.port ? `${address}:${url.port}` : address)) return { ok: false, reason: "self" };
  if ((isLoopbackName(address) || policy.localNames.has(address)) && policy.localPorts.has(port)) return { ok: false, reason: "self" };
  for (const entry of policy.blockedHosts) {
    const blocked = canonicalHost(entry);
    if (blocked && (address === blocked || host === blocked || host.endsWith(`.${blocked}`))) return { ok: false, reason: "blocked_host" };
  }
  return { ok: true, origin: url.origin, host };
}

export function isExtensionOrigin(origin: unknown): origin is string {
  return typeof origin === "string" && /^chrome-extension:\/\/[a-p]{32}$/.test(origin);
}
