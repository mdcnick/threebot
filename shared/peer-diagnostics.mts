export type PeerAddressFamily = "IPv4" | "IPv6" | "IPv4+IPv6";

export type PeerDiagnosticCategory =
  | "dns"
  | "policy"
  | "connection_refused"
  | "timeout"
  | "tls"
  | "cloudflare_access"
  | "redirect"
  | "network"
  | "http_status"
  | "invalid_response";

/** Safe, credential-free and private-IP-free diagnostic details for a failed peer/node request. */
export type PeerDiagnostic = {
  /** Failing URL (origin + pathname only, stripped of credentials, query, fragment, and raw private IPs). */
  url: string;
  /** DNS/address family attempted, when known (never raw private IP addresses). */
  addressFamily?: PeerAddressFamily;
  /** Failure classification. */
  category: PeerDiagnosticCategory;
  /** Underlying Node/OpenSSL/undici error code, when available (e.g. ECONNREFUSED, UND_ERR_CONNECT_TIMEOUT). */
  errorCode?: string;
  /** HTTP status code when the peer or an intermediary proxy answered. */
  httpStatus?: number;
  /** True when Cloudflare Access intercepted the request (302 login redirect or 403 block/challenge). */
  cloudflareAccess?: boolean;
  /** Sanitized redirect target origin (scheme + host/port only, never path/query/tokens or private IP). */
  redirectTarget?: string;
  /** Actionable guidance for resolving the failure (e.g. endpoint/port mismatch vs other Tailscale services). */
  hint?: string;
};

const CATEGORIES = new Set<string>([
  "dns",
  "policy",
  "connection_refused",
  "timeout",
  "tls",
  "cloudflare_access",
  "redirect",
  "network",
  "http_status",
  "invalid_response",
]);

export function isPeerDiagnostic(value: unknown): value is PeerDiagnostic {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.url === "string" && typeof candidate.category === "string" && CATEGORIES.has(candidate.category);
}
