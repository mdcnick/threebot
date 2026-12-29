import type { IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";
import { hostname } from "node:os";

// DNS rebinding: a website can point its own name at 127.0.0.1, and the browser then treats this
// gateway as part of that site. The page reads every answer and sends any header it likes, Origin
// and Tailscale-User-Login included. Credentials a browser keeps per host (the session cookie, the
// Cloudflare Access cookie) don't travel to the attacker's name, so they still hold. The two ways in
// that need no such credential, the open setup without a password and the tailnet port's identity
// header, must also see a Host that a stranger's DNS can't answer for.

/** Names besides IP addresses and localhost that may reach the gateway without a password. */
export function trustedHosts(env: Readonly<Record<string, string | undefined>> = process.env, machine = hostname()): Set<string> {
  const names = new Set<string>();
  const add = (value: string | undefined) => {
    const name = hostnameOf(value);
    if (name) names.add(name);
  };
  const addUrl = (value: string | undefined) => {
    try {
      add(new URL(String(value)).host);
    } catch {}
  };
  for (const entry of String(env.ALLOWED_HOSTS ?? "").split(",")) add(entry.trim());
  for (const origin of String(env.ALLOWED_ORIGINS ?? "").split(",")) if (origin.trim()) addUrl(origin.trim());
  if (env.APP_URL) addUrl(env.APP_URL);
  if (machine) {
    add(machine);
    const shortName = machine.split(".")[0];
    if (shortName) add(`${shortName}.local`);
  }
  return names;
}

/** The lower-case hostname of a Host header value (no port, no brackets, no trailing dot), or "". */
export function hostnameOf(host: unknown): string {
  if (typeof host !== "string") return "";
  const trimmed = host.trim();
  if (!trimmed || /[\s/@\\?#]/.test(trimmed)) return "";
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return "";
    return parsed.hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  } catch {
    return "";
  }
}

/**
 * True when the request names this machine in a way DNS rebinding can't fake: an IP address,
 * localhost, a trusted name, or on the tailnet port a Tailscale (*.ts.net) name.
 */
export function trustedHost(
  req: { headers: IncomingHttpHeaders },
  trusted: ReadonlySet<string>,
  { tailnet = false }: { tailnet?: boolean } = {},
): boolean {
  const name = hostnameOf(req.headers.host);
  if (!name) return false;
  if (isIP(name) || name === "localhost" || (name.length > 10 && !name.startsWith(".") && name.endsWith(".localhost")) || trusted.has(name)) {
    return true;
  }
  return tailnet && name.length > 7 && !name.startsWith(".") && name.endsWith(".ts.net");
}
