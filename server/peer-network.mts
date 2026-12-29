// Machines discovery and node sync deliberately allow private peers. Resolve once and connect
// to a vetted address, keeping the original HTTPS name for certificate verification.
// Also provides credential-free, private-IP-free transport/TLS/Cloudflare/HTTP diagnostics so
// bare "fetch failed" errors never surface to users or logs.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { PeerAddressFamily, PeerDiagnostic, PeerDiagnosticCategory } from "../shared/peer-diagnostics.mts";
import { blockedAddress, requestPinned, type Pinned, type RequestPinnedOptions } from "./external-fetch.mts";
import { isPublicAddress } from "./ip-address.mts";
import { withTimeout } from "./timeout.mts";

export type { PeerAddressFamily, PeerDiagnostic, PeerDiagnosticCategory };

type Policy = { allowPublic?: boolean; allowLoopback?: boolean; lookupTimeoutMs?: number };
type Lookup = (host: string) => Promise<Pinned[]>;
export type PeerPurpose = "node-sync" | "t3-pair" | "health";
export type FetchPinnedPeerOptions = RequestPinnedOptions & { purpose?: PeerPurpose };

const DEFAULT_LOOKUP_TIMEOUT_MS = 3000;
const MAX_SERVER_ERROR_CHARS = 240;
const TAILNET_HOST_RE = /^(?:[a-z0-9-]+\.)+ts\.net$/i;

const PRIVATE_V4_RE = /\b(?:10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2})\b/g;
const PRIVATE_MAPPED_V6_RE = /\[?::ffff:(?:10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2})\]?/gi;
const HEX_MAPPED_V6_RE = /\[?::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]?/gi;
const PRIVATE_V6_RE = /\[?(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):[0-9a-f:]+(?:%[^\s\]/)]+)?\]?/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const JOIN_CODE_RE = /\bTB-[A-Z0-9]{4,}(?:-[A-Z0-9]{4,})*\b/gi;
const URL_USERINFO_RE = /(https?:\/\/)[^/\s@]+@/gi;
const SECRET_PARAM_RE = /([?&](?:token|code|key|secret|password|auth|access_token|subject_token|refresh_token|id_token|client_secret|api_key|apikey)=)[^&\s]+/gi;

const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_FAIL", "EAI_NODATA", "DNS_TIMEOUT"]);
const TIMEOUT_CODES = new Set([
  "ETIMEDOUT",
  "ERR_SOCKET_CONNECTION_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ABORT_ERR",
]);
const TLS_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "HOSTNAME_MISMATCH",
]);
const RESET_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_DESTROYED",
]);
const UNREACHABLE_CODES = new Set([
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
]);
const NETWORK_CODES = new Set([...RESET_CODES, ...UNREACHABLE_CODES]);

export function isPrivatePeerAddress(address: string) {
  const family = isIP(address);
  if (!family || blockedAddress(address)) return false;
  if (family === 6) return /^f[cd]/i.test(address);
  const [a, b] = address.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

function decodeHexMappedIpv4(hiHex: string, loHex: string): string {
  const hi = Number.parseInt(hiHex, 16);
  const lo = Number.parseInt(loHex, 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isPrivateOrReservedIp(address: string): boolean {
  const bare = address.toLowerCase().replace(/^\[|\]$/g, "");
  const family = isIP(bare);
  if (!family) return false;
  if (isPrivatePeerAddress(bare) || blockedAddress(bare)) return true;
  if (bare.startsWith("::ffff:")) {
    const mapped = bare.slice(7);
    if (isIP(mapped) === 4) return isPrivatePeerAddress(mapped) || blockedAddress(mapped);
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch) {
      const ipv4 = decodeHexMappedIpv4(hexMatch[1], hexMatch[2]);
      return isPrivatePeerAddress(ipv4) || blockedAddress(ipv4);
    }
  }
  return false;
}

/** Scrub raw private/reserved IP literals, bearer tokens, join codes, and URL credentials from diagnostic text. */
export function redactSensitiveText(text: string): string {
  return text
    .replace(URL_USERINFO_RE, "$1<redacted>@")
    .replace(BEARER_RE, "Bearer <redacted>")
    .replace(JOIN_CODE_RE, "<redacted-join-code>")
    .replace(SECRET_PARAM_RE, "$1<redacted>")
    .replace(PRIVATE_MAPPED_V6_RE, "<private-ipv6>")
    .replace(HEX_MAPPED_V6_RE, (match, hi: string, lo: string) => {
      const ipv4 = decodeHexMappedIpv4(hi, lo);
      return isPrivateOrReservedIp(ipv4) ? "<private-ipv6>" : match;
    })
    .replace(PRIVATE_V4_RE, "<private-ipv4>")
    .replace(PRIVATE_V6_RE, "<private-ipv6>");
}

function sanitizeHost(hostname: string): string {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isPrivateOrReservedIp(bare)) {
    return isIP(bare) === 6 ? "<private-ipv6>" : "<private-ipv4>";
  }
  return hostname;
}

/** Format a failing URL with origin + pathname only — no credentials, query, fragment, or raw private IPs. */
export function safeDiagnosticUrl(raw: string | URL): string {
  const parsed = raw instanceof URL ? raw : URL.parse(raw);
  if (!parsed) return redactSensitiveText(String(raw)).split(/[?#]/)[0] || "<invalid-url>";
  const host = sanitizeHost(parsed.hostname);
  const port = parsed.port ? `:${parsed.port}` : "";
  return `${parsed.protocol}//${host}${port}${parsed.pathname}`;
}

/** Format a 3xx redirect Location as scheme + sanitized host/port only (never query/tokens/private IPs). */
export function safeRedirectTarget(location: string | null | undefined, baseUrl: string | URL): string | undefined {
  if (!location) return undefined;
  const parsed = URL.parse(location, baseUrl);
  if (!parsed || !/^https?:$/.test(parsed.protocol)) return undefined;
  const host = sanitizeHost(parsed.hostname);
  const port = parsed.port ? `:${parsed.port}` : "";
  return `${parsed.protocol}//${host}${port}`;
}

/** Summarize the IP address family attempted without exposing any raw IP addresses. */
export function addressFamilyOf(addresses: readonly Pinned[] | undefined): PeerAddressFamily | undefined {
  if (!addresses?.length) return undefined;
  let has4 = false;
  let has6 = false;
  for (const entry of addresses) {
    if (entry.family === 4) has4 = true;
    else if (entry.family === 6) has6 = true;
  }
  if (has4 && has6) return "IPv4+IPv6";
  if (has4) return "IPv4";
  if (has6) return "IPv6";
  return undefined;
}

function familyFromSet(families: ReadonlySet<4 | 6>): PeerAddressFamily | undefined {
  const has4 = families.has(4);
  const has6 = families.has(6);
  if (has4 && has6) return "IPv4+IPv6";
  if (has4) return "IPv4";
  if (has6) return "IPv6";
  return undefined;
}

/** Detect whether an HTTP response was intercepted by Cloudflare Access (login redirect or Access/challenge block). */
export function isCloudflareAccessResponse(response: Response, bodyPreview = ""): boolean {
  const location = response.headers.get("location");
  if (response.status >= 300 && response.status < 400 && location) {
    const parsed = URL.parse(location, "https://peer.invalid");
    const host = parsed?.hostname.toLowerCase() ?? "";
    const pathname = parsed?.pathname.toLowerCase() ?? "";
    if (host === "cloudflareaccess.com" || host.endsWith(".cloudflareaccess.com") || pathname.includes("/cdn-cgi/access/")) {
      return true;
    }
  }
  const cfMitigated = response.headers.get("cf-mitigated");
  const cfAccess = response.headers.get("cf-access-domain") || response.headers.get("cf-access-authenticated-user-email");
  if (cfMitigated || cfAccess) return true;

  const cfRay = response.headers.get("cf-ray");
  const cfServer = /cloudflare/i.test(response.headers.get("server") ?? "");
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const isJson = contentType.includes("application/json");
  const hasAccessEndpoint = /cloudflareaccess\.com|\/cdn-cgi\/access\//i.test(bodyPreview);
  const hasAccessOrChallengeTitle = /<title>[^<]*(?:cloudflare\s+access|sign\s+in[^<]*cloudflare|just\s+a\s+moment|attention\s+required)/i.test(bodyPreview);

  if ((response.status === 401 || response.status === 403 || response.status === 530) && (cfRay || cfServer) && !isJson) {
    return hasAccessEndpoint || hasAccessOrChallengeTitle;
  }
  if (hasAccessEndpoint && !isJson) return true;
  return false;
}

export class PeerRequestError extends Error {
  status: number;
  code?: string;
  diagnostic: PeerDiagnostic;
  /** True only when every underlying socket attempt definitively failed with ECONNREFUSED. */
  allConnectionRefused: boolean;

  constructor(
    message: string,
    {
      status = 502,
      code,
      diagnostic,
      allConnectionRefused = false,
    }: {
      status?: number;
      code?: string;
      diagnostic: PeerDiagnostic;
      allConnectionRefused?: boolean;
    },
  ) {
    // Deliberately omit attaching raw socket/undici errors as `cause` so server logs
    // (`console.error(err)`) never dump raw private IP addresses from Node's AggregateError.
    super(message);
    this.name = "PeerRequestError";
    this.status = status;
    this.code = code ?? diagnostic.errorCode;
    this.diagnostic = diagnostic;
    this.allConnectionRefused = allConnectionRefused;
  }
}

function isTailnetUrl(raw: string | URL): boolean {
  const parsed = raw instanceof URL ? raw : URL.parse(raw);
  const host = parsed?.hostname.toLowerCase().replace(/\.$/, "") ?? "";
  return TAILNET_HOST_RE.test(host);
}

type HintKind = "refused" | "timeout" | "reset" | "unreachable" | "network" | "not_found" | "gateway" | "invalid" | "tls";

function serviceHint(url: string | URL, purpose: PeerPurpose, kind: HintKind): string {
  const tailnet = isTailnetUrl(url);
  if (kind === "reset") {
    return "The peer or an intermediary closed the connection unexpectedly. Check that the peer service is healthy and no proxy or firewall is resetting connections.";
  }
  if (kind === "unreachable") {
    return tailnet
      ? "The host or tailnet route is unreachable. Check Tailscale status and routing on both machines (the peer may be offline or missing an IPv4/IPv6 route)."
      : "The host or network route is unreachable. Check network connectivity and routing between both machines.";
  }
  if (kind === "network") {
    return tailnet
      ? "Verify Tailscale connectivity and check that the peer service is running on the expected host and port."
      : "Verify network connectivity and check that the peer service is running on the expected host and port.";
  }
  if (purpose === "t3-pair") {
    if (kind === "refused") {
      return tailnet
        ? "Nothing answered on that HTTPS port. Other Tailscale services (such as Parsec or SSH) use different ports than T3 Code — check T3 Code's Tailscale Serve port on that machine."
        : "Nothing answered on that port. Verify T3 Code is running and listening on that address.";
    }
    if (kind === "timeout") {
      return tailnet
        ? "Check that the remote machine is awake, Windows Firewall allows Tailscale, and T3 Code's Serve port matches this URL."
        : "Check that the remote machine is awake and no firewall is dropping connections to that port.";
    }
    if (kind === "not_found" || kind === "invalid") {
      return "Another service (such as Threebot or another Tailscale Serve route) may be using this port instead of T3 Code.";
    }
    if (kind === "gateway") {
      return "The reverse proxy or Tailscale Serve answered, but T3 Code on that machine did not respond.";
    }
    return "Check Tailscale HTTPS certificates or the TLS certificate configured for this hostname.";
  }

  // node-sync or health
  if (kind === "refused") {
    return tailnet
      ? "Nothing answered on that port. Other Tailscale services (such as Parsec, SSH, or T3 Code) use different ports than the Threebot node HTTPS endpoint (typically 443, 8443, 8444, 8445, or 9443) — check Threebot's address in Remote access on that machine."
      : "Nothing answered on that port. Verify Threebot is running and its HTTPS/Serve address matches this URL.";
  }
  if (kind === "timeout") {
    return tailnet
      ? "Check Windows Firewall / Tailscale Serve on the remote machine and confirm the URL port matches Threebot's Tailscale Serve port (other Tailscale services like Parsec may still work while Threebot's port is blocked or unbound)."
      : "Check that the remote machine is awake, Threebot is running, and no firewall is dropping packets on that port.";
  }
  if (kind === "not_found") {
    return tailnet
      ? "Another service on that Tailscale host (such as T3 Code or another Serve route) may be using this port instead of the Threebot node endpoint (/api/cluster/*)."
      : "That host answered, but not as a Threebot node (/api/cluster/*). Check the port and URL.";
  }
  if (kind === "gateway") {
    return "Tailscale Serve or the reverse proxy answered, but Threebot on that machine did not respond. Restart Threebot there and verify Tailscale Serve points to its port.";
  }
  if (kind === "invalid") {
    return "That URL returned a non-JSON page (such as a login screen or another web app) instead of the Threebot node API. Check the port and ensure no auth proxy is intercepting it.";
  }
  return "Check Tailscale HTTPS certificates or the TLS certificate for this hostname, and ensure the port serves HTTPS.";
}

type UnwrappedError = {
  codes: string[];
  families: Set<4 | 6>;
  allRefused: boolean;
  hasTlsCode: boolean;
  hasDnsCode: boolean;
  hasTimeoutCode: boolean;
  hasRefusedCode: boolean;
  hasResetCode: boolean;
  hasUnreachableCode: boolean;
  isTimeoutByNameOrMsg: boolean;
  isTlsByMsg: boolean;
  isDnsByMsg: boolean;
  unsupportedStatus: boolean;
  nonGenericMessage?: string;
};

function isTlsCode(code: string): boolean {
  return TLS_CODES.has(code) || code.startsWith("ERR_TLS_") || code.startsWith("ERR_SSL_");
}

function unwrapPeerError(root: unknown): UnwrappedError {
  const seen = new Set<unknown>();
  const codes: string[] = [];
  const codeSet = new Set<string>();
  const families = new Set<4 | 6>();
  const leafCodes: string[] = [];
  let hasTlsCode = false;
  let hasDnsCode = false;
  let hasTimeoutCode = false;
  let hasRefusedCode = false;
  let hasResetCode = false;
  let hasUnreachableCode = false;
  let isTimeoutByNameOrMsg = false;
  let isTlsByMsg = false;
  let isDnsByMsg = false;
  let unsupportedStatus = false;
  let nonGenericMessage: string | undefined;

  const pushCode = (code: unknown) => {
    if (typeof code !== "string" || !code.trim()) return;
    const norm = code.trim();
    if (!codeSet.has(norm)) {
      codeSet.add(norm);
      codes.push(norm);
    }
    if (DNS_CODES.has(norm)) hasDnsCode = true;
    if (TIMEOUT_CODES.has(norm)) hasTimeoutCode = true;
    if (isTlsCode(norm)) hasTlsCode = true;
    if (norm === "ECONNREFUSED") hasRefusedCode = true;
    if (RESET_CODES.has(norm)) hasResetCode = true;
    if (UNREACHABLE_CODES.has(norm)) hasUnreachableCode = true;
  };

  const walk = (node: unknown, depth: number) => {
    if (!node || typeof node !== "object" || seen.has(node) || depth > 8) return;
    seen.add(node);

    const err = node as Error & { code?: unknown; address?: unknown; errors?: unknown[]; cause?: unknown };
    const code = typeof err.code === "string" && err.code.trim() ? err.code.trim() : undefined;
    if (code) pushCode(code);

    if (typeof err.address === "string") {
      const fam = isIP(err.address);
      if (fam === 4 || fam === 6) families.add(fam);
    }

    const name = typeof err.name === "string" ? err.name : "";
    const msg = typeof err.message === "string" ? err.message.trim() : "";
    const hasChildren = (Array.isArray(err.errors) && err.errors.length > 0) || Boolean(err.cause);

    if (name === "TimeoutError" || name === "AbortError" || /\btimed?\s*out\b/i.test(msg)) {
      isTimeoutByNameOrMsg = true;
    }
    if (/unsupported HTTP status/i.test(msg)) {
      unsupportedStatus = true;
    }
    if (/getaddrinfo|Peer address lookup timed out/i.test(msg)) {
      isDnsByMsg = true;
    }
    // Only infer TLS from free-text error messages on leaf errors that carry no error code,
    // so hostnames like "tls.example.com" in ENOTFOUND errors are never misclassified as TLS.
    if (!hasChildren && !code && /certificate|altnames|self[- ]signed|wrong version number|\btls\b|\bssl\b|handshake/i.test(msg)) {
      isTlsByMsg = true;
    }
    if (!code && /\bECONNREFUSED\b/.test(msg)) {
      pushCode("ECONNREFUSED");
    }
    if (!code && /\b(ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|ERR_SOCKET_CONNECTION_TIMEOUT)\b/.test(msg)) {
      const match = /\b(ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|ERR_SOCKET_CONNECTION_TIMEOUT)\b/.exec(msg);
      if (match) pushCode(match[1]);
    }

    if (!hasChildren && code) {
      leafCodes.push(code);
    }

    if (msg && !/^fetch failed$/i.test(msg) && !nonGenericMessage && !hasChildren) {
      nonGenericMessage = redactSensitiveText(msg).replace(/\.+$/, "");
    }

    if (Array.isArray(err.errors)) {
      for (const child of err.errors) walk(child, depth + 1);
    }
    if (err.cause) walk(err.cause, depth + 1);
  };

  walk(root, 0);
  if (!nonGenericMessage && root instanceof Error) {
    const msg = root.message.trim();
    if (msg && !/^fetch failed$/i.test(msg)) nonGenericMessage = redactSensitiveText(msg).replace(/\.+$/, "");
  }

  return {
    codes,
    families,
    allRefused: leafCodes.length > 0 && leafCodes.every((code) => code === "ECONNREFUSED"),
    hasTlsCode,
    hasDnsCode,
    hasTimeoutCode,
    hasRefusedCode,
    hasResetCode,
    hasUnreachableCode,
    isTimeoutByNameOrMsg,
    isTlsByMsg,
    isDnsByMsg,
    unsupportedStatus,
    nonGenericMessage,
  };
}

function detailTag(parts: Array<string | undefined>): string {
  const filtered = parts.filter((value): value is string => Boolean(value));
  return filtered.length ? ` (${filtered.join(", ")})` : "";
}

/**
 * Convert any thrown peer transport/DNS/TLS/timeout error into a PeerRequestError with a clear,
 * credential-free, private-IP-free message and structured diagnostic metadata. Never returns bare "fetch failed".
 */
export function formatPeerError(
  error: unknown,
  {
    url,
    addresses,
    purpose = "node-sync",
  }: {
    url: string | URL;
    addresses?: readonly Pinned[];
    purpose?: PeerPurpose;
  },
): PeerRequestError {
  if (error instanceof PeerRequestError) return error;

  const safeUrl = safeDiagnosticUrl(url);
  const unwrapped = unwrapPeerError(error);
  const combinedFamilies = new Set<4 | 6>(unwrapped.families);
  for (const entry of addresses ?? []) {
    if (entry.family === 4 || entry.family === 6) combinedFamilies.add(entry.family);
  }
  const addressFamily = familyFromSet(combinedFamilies) ?? addressFamilyOf(addresses);

  if (unwrapped.unsupportedStatus) {
    const diagnostic: PeerDiagnostic = {
      url: safeUrl,
      ...(addressFamily ? { addressFamily } : {}),
      category: "invalid_response",
    };
    return new PeerRequestError(
      `Peer returned an unsupported HTTP status at ${safeUrl}${detailTag([addressFamily])}.`,
      { status: 502, diagnostic },
    );
  }

  // Classify on explicit error codes first, before free-text message heuristics.
  const isDns = unwrapped.hasDnsCode || (!unwrapped.hasTlsCode && !unwrapped.hasTimeoutCode && !unwrapped.hasRefusedCode && unwrapped.isDnsByMsg);
  const isTls = unwrapped.hasTlsCode || (!isDns && unwrapped.isTlsByMsg);
  const isTimeout = unwrapped.hasTimeoutCode || unwrapped.isTimeoutByNameOrMsg;

  if (isTls) {
    const errorCode = unwrapped.codes.find(isTlsCode) ?? unwrapped.codes[0];
    const hint = errorCode === "ERR_SSL_WRONG_VERSION_NUMBER"
      ? "The server on that port did not speak HTTPS/TLS — check whether plain HTTP or another service is listening on that port."
      : errorCode === "ERR_TLS_CERT_ALTNAME_INVALID"
        ? "TLS certificate hostname mismatch — use the machine's Tailscale MagicDNS hostname rather than an alias or IP address."
        : serviceHint(url, purpose, "tls");
    const diagnostic: PeerDiagnostic = {
      url: safeUrl,
      ...(addressFamily ? { addressFamily } : {}),
      category: "tls",
      ...(errorCode ? { errorCode } : {}),
      hint,
    };
    const label = errorCode === "ERR_TLS_CERT_ALTNAME_INVALID" ? "TLS certificate hostname mismatch" : "TLS handshake failed";
    return new PeerRequestError(
      `${label} at ${safeUrl}${detailTag([addressFamily, errorCode])}. ${hint}`,
      { status: 502, code: errorCode, diagnostic },
    );
  }

  if (isDns) {
    const errorCode = unwrapped.codes.find((code) => DNS_CODES.has(code)) ?? (isTimeout ? "DNS_TIMEOUT" : unwrapped.codes[0]);
    const hint = isTailnetUrl(url)
      ? "Check Tailscale MagicDNS and verify this hostname resolves on this machine."
      : "Verify the hostname resolves on this network.";
    const diagnostic: PeerDiagnostic = {
      url: safeUrl,
      ...(addressFamily ? { addressFamily } : {}),
      category: "dns",
      ...(errorCode ? { errorCode } : {}),
      hint,
    };
    const label = errorCode === "DNS_TIMEOUT" ? "DNS lookup timed out" : "DNS lookup failed";
    return new PeerRequestError(
      `${label} for ${safeUrl}${detailTag([errorCode])}. ${hint}`,
      { status: errorCode === "DNS_TIMEOUT" ? 504 : 502, code: errorCode, diagnostic },
    );
  }

  if (isTimeout) {
    const errorCode = unwrapped.codes.find((code) => TIMEOUT_CODES.has(code)) ?? unwrapped.codes[0] ?? "ETIMEDOUT";
    const hint = serviceHint(url, purpose, "timeout");
    const diagnostic: PeerDiagnostic = {
      url: safeUrl,
      ...(addressFamily ? { addressFamily } : {}),
      category: "timeout",
      errorCode,
      hint,
    };
    return new PeerRequestError(
      `Connection timed out at ${safeUrl}${detailTag([addressFamily, errorCode])}. ${hint}`,
      { status: 504, code: errorCode, diagnostic },
    );
  }

  if (unwrapped.hasRefusedCode) {
    const errorCode = "ECONNREFUSED";
    const hint = serviceHint(url, purpose, "refused");
    const diagnostic: PeerDiagnostic = {
      url: safeUrl,
      ...(addressFamily ? { addressFamily } : {}),
      category: "connection_refused",
      errorCode,
      hint,
    };
    return new PeerRequestError(
      `Connection refused at ${safeUrl}${detailTag([addressFamily, errorCode])}. ${hint}`,
      { status: 502, code: errorCode, diagnostic, allConnectionRefused: unwrapped.allRefused },
    );
  }

  const errorCode = unwrapped.codes.find((code) => NETWORK_CODES.has(code)) ?? unwrapped.codes[0];
  const hintKind: HintKind = unwrapped.hasResetCode
    ? "reset"
    : unwrapped.hasUnreachableCode
      ? "unreachable"
      : "network";
  const hint = serviceHint(url, purpose, hintKind);
  const diagnostic: PeerDiagnostic = {
    url: safeUrl,
    ...(addressFamily ? { addressFamily } : {}),
    category: "network",
    ...(errorCode ? { errorCode } : {}),
    hint,
  };
  const extra = !errorCode && unwrapped.nonGenericMessage ? `: ${unwrapped.nonGenericMessage}` : "";
  return new PeerRequestError(
    `Network error reaching ${safeUrl}${detailTag([addressFamily, errorCode])}${extra}. ${hint}`,
    { status: 502, code: errorCode, diagnostic },
  );
}

/**
 * Format a failed or unexpected HTTP response from a peer (including Cloudflare Access 302/403,
 * blocked redirects, 404 endpoint mismatches, 502/503 proxy errors, auth failures, and non-JSON pages).
 * Upstream peer HTTP errors map to gateway 502 so clients never mistake a peer 401 for local session expiry.
 */
export function formatPeerHttpError({
  url,
  response,
  addresses,
  purpose = "node-sync",
  bodyText = "",
  serverError,
  prefix,
  invalidJson = false,
}: {
  url: string | URL;
  response: Response;
  addresses?: readonly Pinned[];
  purpose?: PeerPurpose;
  bodyText?: string;
  serverError?: string;
  prefix?: string;
  invalidJson?: boolean;
}): PeerRequestError {
  const safeUrl = safeDiagnosticUrl(url);
  const addressFamily = addressFamilyOf(addresses);
  const httpStatus = response.status;
  const cfAccess = isCloudflareAccessResponse(response, bodyText);
  const redirectTarget = httpStatus >= 300 && httpStatus < 400
    ? safeRedirectTarget(response.headers.get("location"), url)
    : undefined;

  if (httpStatus >= 300 && httpStatus < 400) {
    if (cfAccess) {
      const hint = "Cloudflare Access intercepted this request with a login redirect. Use the node's direct private Tailscale HTTPS address instead of a Cloudflare Access hostname.";
      const diagnostic: PeerDiagnostic = {
        url: safeUrl,
        ...(addressFamily ? { addressFamily } : {}),
        category: "cloudflare_access",
        httpStatus,
        cloudflareAccess: true,
        ...(redirectTarget ? { redirectTarget } : {}),
        hint,
      };
      const targetPart = redirectTarget ? ` -> ${redirectTarget}` : "";
      return new PeerRequestError(
        `Peer requests cannot follow redirects: Cloudflare Access login required at ${safeUrl} (HTTP ${httpStatus}${targetPart}${addressFamily ? `, ${addressFamily}` : ""}). ${hint}`,
        { status: 502, code: "CLOUDFLARE_ACCESS", diagnostic },
      );
    }
    const hint = "Check that the URL points directly to the Threebot endpoint without a reverse-proxy redirect.";
    const diagnostic: PeerDiagnostic = {
      url: safeUrl,
      ...(addressFamily ? { addressFamily } : {}),
      category: "redirect",
      httpStatus,
      ...(redirectTarget ? { redirectTarget } : {}),
      hint,
    };
    const targetPart = redirectTarget ? ` -> ${redirectTarget}` : "";
    return new PeerRequestError(
      `Peer requests cannot follow redirects (HTTP ${httpStatus} at ${safeUrl}${targetPart}${addressFamily ? `, ${addressFamily}` : ""}). ${hint}`,
      { status: 502, code: "REDIRECT_BLOCKED", diagnostic },
    );
  }

  if (cfAccess) {
    const hint = "Cloudflare Access blocked this request. Use the node's direct private Tailscale HTTPS address instead of a Cloudflare Access hostname.";
    const diagnostic: PeerDiagnostic = {
      url: safeUrl,
      ...(addressFamily ? { addressFamily } : {}),
      category: "cloudflare_access",
      httpStatus,
      cloudflareAccess: true,
      hint,
    };
    const lead = prefix ? `${prefix}: Cloudflare Access blocked ${safeUrl}` : `Cloudflare Access blocked ${safeUrl}`;
    return new PeerRequestError(
      `${lead} (HTTP ${httpStatus}${addressFamily ? `, ${addressFamily}` : ""}). ${hint}`,
      { status: 502, code: "CLOUDFLARE_ACCESS", diagnostic },
    );
  }

  if (invalidJson && response.ok) {
    const hint = serviceHint(url, purpose, "invalid");
    const diagnostic: PeerDiagnostic = {
      url: safeUrl,
      ...(addressFamily ? { addressFamily } : {}),
      category: "invalid_response",
      httpStatus,
      hint,
    };
    const lead = prefix ? `${prefix}: unexpected non-JSON response at ${safeUrl}` : `Unexpected non-JSON response at ${safeUrl}`;
    return new PeerRequestError(
      `${lead} (HTTP ${httpStatus}${addressFamily ? `, ${addressFamily}` : ""}). ${hint}`,
      { status: 502, code: "INVALID_RESPONSE", diagnostic },
    );
  }

  if (httpStatus === 404) {
    const hint = serviceHint(url, purpose, "not_found");
    const diagnostic: PeerDiagnostic = {
      url: safeUrl,
      ...(addressFamily ? { addressFamily } : {}),
      category: "http_status",
      httpStatus,
      hint,
    };
    const lead = prefix ? `${prefix}: endpoint not found at ${safeUrl}` : `Peer endpoint not found at ${safeUrl}`;
    return new PeerRequestError(
      `${lead} (HTTP 404${addressFamily ? `, ${addressFamily}` : ""}). ${hint}`,
      { status: 502, diagnostic },
    );
  }

  if (httpStatus === 502 || httpStatus === 503 || httpStatus === 504) {
    const hint = serviceHint(url, purpose, "gateway");
    const diagnostic: PeerDiagnostic = {
      url: safeUrl,
      ...(addressFamily ? { addressFamily } : {}),
      category: "http_status",
      httpStatus,
      hint,
    };
    const lead = prefix ? `${prefix}: peer gateway error at ${safeUrl}` : `Peer gateway error at ${safeUrl}`;
    return new PeerRequestError(
      `${lead} (HTTP ${httpStatus}${addressFamily ? `, ${addressFamily}` : ""}). ${hint}`,
      { status: 502, diagnostic },
    );
  }

  const safeServerError = serverError
    ? redactSensitiveText(serverError.trim()).slice(0, MAX_SERVER_ERROR_CHARS)
    : undefined;
  const diagnostic: PeerDiagnostic = {
    url: safeUrl,
    ...(addressFamily ? { addressFamily } : {}),
    category: "http_status",
    httpStatus,
  };
  const statusTag = `HTTP ${httpStatus}${addressFamily ? `, ${addressFamily}` : ""}`;
  if (safeServerError) {
    const message = prefix && !safeServerError.toLowerCase().includes(prefix.toLowerCase())
      ? `${prefix} (${statusTag} at ${safeUrl}): ${safeServerError}`
      : `${safeServerError} (${statusTag} at ${safeUrl})`;
    return new PeerRequestError(message, { status: 502, diagnostic });
  }
  const lead = prefix ?? "Peer request failed";
  return new PeerRequestError(
    `${lead} (${statusTag} at ${safeUrl}).`,
    { status: 502, diagnostic },
  );
}

const defaultLookup: Lookup = (host) => lookup(host, { all: true });

export async function resolvePeerAddresses(
  url: URL,
  { allowPublic, allowLoopback, lookupTimeoutMs = DEFAULT_LOOKUP_TIMEOUT_MS }: Policy = {},
  resolve: Lookup = defaultLookup,
): Promise<Pinned[]> {
  const safeUrl = safeDiagnosticUrl(url);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const family = isIP(host);
  const loopback = allowLoopback && ["localhost", "127.0.0.1", "::1"].includes(host);
  if (blockedAddress(host)) {
    throw new PeerRequestError(`Peer address is reserved (${safeUrl}).`, {
      status: 400,
      code: "PEER_ADDRESS_RESERVED",
      diagnostic: { url: safeUrl, category: "policy", errorCode: "PEER_ADDRESS_RESERVED" },
    });
  }
  let addresses: Pinned[];
  if (family) {
    addresses = [{ address: host, family }];
  } else {
    try {
      addresses = await withTimeout(resolve(host), lookupTimeoutMs, "Peer address lookup timed out.");
    } catch (error) {
      const timedOut = error instanceof Error && /Peer address lookup timed out/i.test(error.message);
      const errCode = (error as NodeJS.ErrnoException)?.code ?? (timedOut ? "DNS_TIMEOUT" : undefined);
      const hint = isTailnetUrl(url)
        ? "Check Tailscale MagicDNS and verify this hostname resolves on this machine."
        : "Verify the hostname resolves on this network.";
      throw new PeerRequestError(
        `${timedOut ? "Peer address lookup timed out" : "DNS lookup failed"} for ${safeUrl}${detailTag([errCode])}. ${hint}`,
        {
          status: timedOut ? 504 : 502,
          code: errCode,
          diagnostic: { url: safeUrl, category: "dns", ...(errCode ? { errorCode: errCode } : {}), hint },
        },
      );
    }
  }
  const allowed = (address: string) => !blockedAddress(address) && (
    (loopback && (address === "127.0.0.1" || address === "::1")) ||
    (!loopback && (isPrivatePeerAddress(address) || (allowPublic && !address.includes("::ffff:") && isPublicAddress(address))))
  );
  if (!addresses.length || !addresses.every(({ address }) => allowed(address))) {
    const addressFamily = addressFamilyOf(addresses);
    throw new PeerRequestError(
      `The peer must resolve to a private network address or use an explicitly configured origin (${safeUrl}${addressFamily ? `, ${addressFamily}` : ""}).`,
      {
        status: 400,
        code: "PEER_ADDRESS_DISALLOWED",
        diagnostic: {
          url: safeUrl,
          ...(addressFamily ? { addressFamily } : {}),
          category: "policy",
          errorCode: "PEER_ADDRESS_DISALLOWED",
          hint: "Use the machine's private Tailscale or LAN HTTPS address, or explicitly allow its origin via THREEBOT_CLUSTER_PEER_ORIGINS.",
        },
      },
    );
  }
  return addresses;
}

/** No redirect may redirect a health probe or credential to a different address. */
export async function fetchPinnedPeer(
  url: URL,
  init: RequestInit,
  addresses: readonly Pinned[],
  options: FetchPinnedPeerOptions = {},
): Promise<Response> {
  try {
    init.signal?.throwIfAborted();
  } catch (error) {
    throw formatPeerError(error, { url, addresses, purpose: options.purpose });
  }
  let response: Response;
  try {
    response = await requestPinned(url, init, addresses, { attemptTimeoutMs: options.attemptTimeoutMs });
  } catch (error) {
    throw formatPeerError(error, { url, addresses, purpose: options.purpose });
  }
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => {});
    throw formatPeerHttpError({ url, response, addresses, purpose: options.purpose });
  }
  return response;
}
