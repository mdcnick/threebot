// Opt-in external memory retain: the settings shape, the per-Bot switch, and the exact payload
// that leaves the machine. Shared by the gateway (which sends it) and the Memory tab (which shows
// the preview before anything is enabled), so both describe the same call.
import { embeddedIpv4 } from "./embedded-ipv4.mts";
import { redactSecrets } from "./secret-text.mts";

/** `none` is the default: no turn reads, no network calls, no change in behavior. */
export type ExternalMemoryProvider = "none" | "http-webhook" | "mcp";

export type ExternalMemorySettings = {
  provider: ExternalMemoryProvider;
  /** The webhook endpoint, or the MCP server's streamable-HTTP URL. */
  endpoint: string;
  /** mcp only: the tool that saves text. */
  tool: string;
  /** mcp only: the tool argument that receives the text. */
  textArgument: string;
  /** mcp only: the tool argument that receives this Bot's namespace, when the server takes one. */
  namespaceArgument: string | null;
  /** A Vault login whose password is sent as a bearer token. Never written to settings.json or logs. */
  credentialId: string | null;
  timeoutMs: number;
  /**
   * Bumped by the gateway whenever the destination changes, so an approval given before it can
   * never match again — not even if the settings are later edited back to the same values.
   */
  approvalEpoch?: number;
};

export const EXTERNAL_MEMORY_DEFAULTS: Readonly<ExternalMemorySettings> = Object.freeze({
  provider: "none", endpoint: "", tool: "", textArgument: "content", namespaceArgument: null, credentialId: null, timeoutMs: 5_000, approvalEpoch: 0,
});

/** The parts of the settings that decide where a turn goes (a timeout or token does not). */
export function retainDestinationKey(settings: ExternalMemorySettings): string {
  return JSON.stringify([settings.provider, settings.endpoint, settings.tool, settings.textArgument, settings.namespaceArgument]);
}

/** The per-Bot switch, kept in `.bot/bot.json` under `externalMemory`. */
export type ExternalMemoryBotConfig = {
  enabled?: boolean;
  autoRetain?: boolean;
  namespace?: string;
  /** The destination this Bot's owner last previewed and confirmed while it was on. */
  approval?: string;
  /**
   * When that approval was recorded. It outlives the worker's own state file, so restoring an older
   * copy of that file cannot re-open turns from before the Bot last opted in.
   */
  approvedAt?: string;
};

export const RETAIN_NAMESPACE = /^[\w.:@+-]{1,120}$/;
export const RETAIN_TIMEOUT_MS = { min: 500, max: 30_000 };
/** One message, one turn, and the whole request stay bounded: a memory write is a summary, not a transcript. */
export const RETAIN_LIMITS = Object.freeze({ messageChars: 6_000, turnChars: 16_000, messages: 24 });

export type RetainMessage = { role: "user" | "assistant"; text: string };

/** A turn shaped like a real one, so the preview shows what would actually be sent. */
export const RETAIN_SAMPLE_MESSAGES: readonly RetainMessage[] = Object.freeze([
  { role: "user", text: "Deploy the staging build and tell me what changed." },
  { role: "assistant", text: "Deployed build 1.4.2 to staging; the changelog lists three fixes and one migration." },
]);

/** What an enabled provider receives for one completed turn. */
export type RetainPayload = {
  version: 1;
  namespace: string;
  bot: { slug: string; name: string };
  threadId: string;
  runId: string;
  /** `threadId:runId`: the same turn is never sent twice. */
  turnId: string;
  occurredAt: string;
  messages: RetainMessage[];
  /** The same messages as one block, for providers that take a single string. */
  text: string;
};

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
// An invisible character inside `sk-…` or before it would hide it from the masking. Joiners and variation
// selectors build emoji and some scripts, so a run of them goes only where it touches no such text.
const HIDDEN_CHARS = /(?<=^|[\t\n\r -~])[\p{Default_Ignorable_Code_Point}\u2800\ufff9-\ufffb]+(?=[\t\n\r -~]|$)|[\u00ad\u200b\u2060-\u2064\ufeff]/gu;

/** Control, invisible and bidirectional formatting characters are dropped, then recognizable secrets are masked. */
export function sanitizeRetainText(value: string): string {
  return redactSecrets(value.replace(CONTROL_CHARS, "").replace(HIDDEN_CHARS, "")).text;
}

const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 1)}…` : value;

/** `User: …` / `Assistant: …`, or the names given. */
export function retainTextFromMessages(messages: readonly RetainMessage[]): string {
  return messages.map((message) => `${message.role === "user" ? "User" : "Assistant"}: ${message.text}`).join("\n\n");
}

/**
 * Shape one turn for a provider: messages are cleaned, bounded, and empty ones dropped; the newest
 * messages win when the turn is over the budget.
 */
export function buildRetainPayload({ bot, namespace, threadId, runId, occurredAt, messages }: {
  bot: { slug: string; name: string };
  namespace: string;
  threadId: string;
  runId: string;
  occurredAt: string;
  messages: readonly RetainMessage[];
}): RetainPayload {
  const cleaned = messages
    .map((message) => ({ role: message.role, text: sanitizeRetainText(message.text).trim() }))
    .filter((message) => message.text)
    .slice(-RETAIN_LIMITS.messages);
  let used = 0;
  const kept: RetainMessage[] = [];
  for (const message of cleaned.reverse()) {
    const text = clip(message.text, RETAIN_LIMITS.messageChars);
    if (used + text.length > RETAIN_LIMITS.turnChars) break;
    used += text.length;
    kept.unshift({ role: message.role, text });
  }
  return {
    version: 1, namespace, bot: { slug: bot.slug, name: bot.name }, threadId, runId, turnId: `${threadId}:${runId}`,
    occurredAt, messages: kept, text: retainTextFromMessages(kept),
  };
}

/**
 * What a Bot's owner agreed to: the provider, the endpoint, the mapping and the namespace — the
 * things that decide where a turn goes. A timeout or a Vault token is not part of it.
 */
export function retainDestinationFingerprint(settings: ExternalMemorySettings, namespace: string): string {
  return JSON.stringify([settings.provider, settings.endpoint, settings.tool, settings.textArgument, settings.namespaceArgument, namespace, settings.approvalEpoch ?? 0]);
}

/** A bot.json's `externalMemory`, with anything unusable dropped. */
export function externalMemoryBotConfig(raw: unknown): ExternalMemoryBotConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const value = raw as Record<string, unknown>;
  const out: ExternalMemoryBotConfig = {};
  if (typeof value.enabled === "boolean") out.enabled = value.enabled;
  if (typeof value.autoRetain === "boolean") out.autoRetain = value.autoRetain;
  if (typeof value.namespace === "string" && RETAIN_NAMESPACE.test(value.namespace.trim())) out.namespace = value.namespace.trim();
  if (typeof value.approval === "string" && value.approval.length <= 600) out.approval = value.approval;
  if (typeof value.approvedAt === "string" && Number.isFinite(Date.parse(value.approvedAt))) out.approvedAt = value.approvedAt;
  return out;
}

/** Retain runs only when the Bot says yes, and does not opt out of retaining. */
export function retainEnabled(config: ExternalMemoryBotConfig): boolean {
  return config.enabled === true && config.autoRetain !== false;
}

/** The namespace a Bot writes to. Each Bot's is explicit and never silently shared. */
export function botNamespace(slug: string, config: ExternalMemoryBotConfig): string {
  return config.namespace ?? `bot:${slug}`;
}

/** The other Bot that already writes to this namespace, if any: two Bots must never share one. */
export function namespaceConflict(bots: readonly { slug: string; externalMemory?: ExternalMemoryBotConfig }[], slug: string, namespace: string): string | null {
  for (const bot of bots) {
    if (bot.slug === slug) continue;
    if (!retainEnabled(bot.externalMemory ?? {})) continue;
    if (botNamespace(bot.slug, bot.externalMemory ?? {}) === namespace) return bot.slug;
  }
  return null;
}

/** Cloud metadata endpoints and the link-local range they live in are never a memory service. */
const BLOCKED_HOST = /^(?:metadata\.google\.internal|metadata\.goog|100\.100\.100\.200|169\.254\.170\.2|fd00:ec2::254|fd20:ce::254)$/;
const LINK_LOCAL = /^(?:169\.254\.|0(?:\.\d{1,3}){3}$|(?:22[4-9]|2[3-5]\d)(?:\.\d{1,3}){3}$|::$|fe[89a-f][0-9a-f]:|ff[0-9a-f]{2}:|::ffff:0:|64:ff9b:1:|2001:0?:)/;
/** This machine and private networks: fine when named as such, never through a 6to4, NAT64 or compatible IPv6 address. */
const PRIVATE_V4 = /^(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./;
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)$/;
/** A namespace in the server's own URL path, for servers that keep one bank per path (e.g. `/mcp/{namespace}/`). */
export const NAMESPACE_TOKEN = "{namespace}";

/** Why an endpoint may not be used, or null when it may. `{namespace}` is filled in before checking. */
export function endpointProblem(value: string): string | null {
  let url: URL;
  try { url = new URL(value.split(NAMESPACE_TOKEN).join("ns")); } catch { return "endpoint must be an http:// or https:// URL"; }
  if (!/^https?:$/.test(url.protocol)) return "endpoint must be an http:// or https:// URL";
  if (url.username || url.password) return "Put credentials in the Vault, not in the URL";
  const name = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const embedded = embeddedIpv4(name);
  const host = embedded?.address ?? name;
  if (BLOCKED_HOST.test(host) || LINK_LOCAL.test(host) || (embedded && !embedded.mapped && PRIVATE_V4.test(host))) return "That address is a link-local or metadata endpoint, which external memory never calls.";
  // Plain http only on this machine: anywhere else the text would travel in the clear.
  if (url.protocol === "http:" && !LOOPBACK.test(url.hostname.toLowerCase())) return "Use https:// for any endpoint that is not on this machine.";
  return null;
}

/** The URL a Bot's turns are actually sent to, with its namespace filled into a `{namespace}` template. */
export function retainEndpoint(endpoint: string, namespace: string): string {
  return endpoint.split(NAMESPACE_TOKEN).join(encodeURIComponent(namespace));
}

/** Whether the endpoint keeps each Bot apart on its own (a namespace in the path), so no argument is needed. */
export function endpointCarriesNamespace(endpoint: string): boolean {
  return endpoint.includes(NAMESPACE_TOKEN);
}

export type SettingsProblem = { message: string };

/** Validate a saved settings patch; the result replaces the `externalMemory` key. */
export function externalMemorySettingsPatch(patch: unknown): { settings: ExternalMemorySettings } | SettingsProblem {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return { message: "externalMemory must be an object" };
  const raw = patch as Record<string, unknown>;
  const provider = raw.provider;
  if (provider !== "none" && provider !== "http-webhook" && provider !== "mcp") return { message: "provider must be none, http-webhook or mcp" };
  const text = (value: unknown, name: string) => {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") throw new Error(`${name} must be a string`);
    return value.trim();
  };
  try {
    const endpointRaw = text(raw.endpoint, "endpoint");
    const tool = text(raw.tool, "tool");
    const textArgument = text(raw.textArgument, "textArgument") || "content";
    const namespaceRaw = raw.namespaceArgument === undefined || raw.namespaceArgument === null ? "" : text(raw.namespaceArgument, "namespaceArgument");
    const credentialId = raw.credentialId === undefined || raw.credentialId === null ? null : text(raw.credentialId, "credentialId") || null;
    const timeoutRaw = raw.timeoutMs === undefined || raw.timeoutMs === null ? EXTERNAL_MEMORY_DEFAULTS.timeoutMs : raw.timeoutMs;
    const epochRaw = typeof raw.approvalEpoch === "number" && Number.isInteger(raw.approvalEpoch) && raw.approvalEpoch >= 0 ? raw.approvalEpoch : EXTERNAL_MEMORY_DEFAULTS.approvalEpoch;
    if (typeof timeoutRaw !== "number" || !Number.isInteger(timeoutRaw) || timeoutRaw < RETAIN_TIMEOUT_MS.min || timeoutRaw > RETAIN_TIMEOUT_MS.max) {
      return { message: `timeoutMs must be a whole number between ${RETAIN_TIMEOUT_MS.min} and ${RETAIN_TIMEOUT_MS.max}` };
    }
    if (provider !== "none") {
      const problem = endpointProblem(endpointRaw);
      if (problem) return { message: problem };
      // Stored as typed, so a `{namespace}` template still applies per Bot at send time.
      const endpoint = endpointRaw;
      if (provider === "mcp" && (!tool || !/^[\w.:/-]{1,128}$/.test(tool))) return { message: "Pick the MCP tool that saves text" };
      if (provider === "mcp" && !/^[\w.:/-]{1,128}$/.test(textArgument)) return { message: "The text argument must be an argument name" };
      if (namespaceRaw && !/^[\w.:/-]{1,128}$/.test(namespaceRaw)) return { message: "The namespace argument must be an argument name" };
      return { settings: {
        provider, endpoint, tool: provider === "mcp" ? tool : "", textArgument, namespaceArgument: provider === "mcp" && namespaceRaw ? namespaceRaw : null,
        credentialId, timeoutMs: timeoutRaw, approvalEpoch: epochRaw,
      } };
    }
    // Off keeps no endpoint: nothing can be sent by a provider the user has not chosen.
    return { settings: { ...EXTERNAL_MEMORY_DEFAULTS, timeoutMs: timeoutRaw, credentialId, approvalEpoch: epochRaw } };
  } catch (error) {
    return { message: error instanceof Error ? error.message : "Invalid external memory settings" };
  }
}

/** Read settings saved by any version: unknown providers and unusable values fall back to off. */
export function externalMemorySettings(raw: unknown): ExternalMemorySettings {
  const parsed = externalMemorySettingsPatch(raw);
  return "settings" in parsed ? parsed.settings : { ...EXTERNAL_MEMORY_DEFAULTS };
}
