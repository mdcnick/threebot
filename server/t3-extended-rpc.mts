// T3 Code's newer RPCs, each behind feature detection (shared/t3-features.mts), with answers checked before
// the app sees them. Against an older T3 every method fails with `T3FeatureUnsupportedError` once, quietly,
// and then without asking T3 again until the cache expires. Routes turn that error into a fallback answer.
//
// Transport: the same Effect RPC calls `T3Client.call` / `T3Adapter.call` make (server/t3rpc.mts). Nothing here
// opens a socket; the gateway passes its own `call`, `stream` and `http`.

import { randomUUID } from "node:crypto";
import {
  T3FeatureUnsupportedError, T3_FEATURES, T3_FEATURE_IDS, createT3FeatureCache, isMethodNotFound,
  type T3FeatureCache, type T3FeatureId, type T3FeatureMap,
} from "../shared/t3-features.mts";

export type T3Call = (tag: string, payload: object, timeoutMs?: number) => Promise<unknown>;
export type T3StreamHandle = { done: Promise<unknown>; cancel: () => void };
export type T3Stream = (tag: string, payload: object, onItem: (item: unknown) => void) => Promise<T3StreamHandle>;
/** Authenticated HTTP to T3 (`/api/...`), answering the raw response so audio can stream through. */
export type T3Http = (path: string, init?: RequestInit) => Promise<Response>;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown, max = 500) => typeof value === "string" ? value.slice(0, max) : "";
const optStr = (value: unknown, max = 500) => typeof value === "string" && value ? value.slice(0, max) : null;
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
const list = (value: unknown, key: string): unknown[] =>
  Array.isArray(value) ? value : isRecord(value) && Array.isArray(value[key]) ? value[key] as unknown[] : [];
const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });

/** An address a browser may open: http(s) only, so a `javascript:` URL from anywhere never reaches a link. */
export function safeUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 8192) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch { return null; }
}

// ---------- provider auth ----------

/**
 * One thing the sign-in asks of the user. `auto` marks a step T3 finishes by itself (current T3 Code polls
 * the provider), so the app shows no "I've signed in" button; `consent` asks the app to accept the browser
 * interaction before it opens the page. `callbackKind` says what a `pasteCallback` step takes back: the
 * address the sign-in page ended on (`"url"`, the default when absent) or a one-time code (`"code"`, e.g.
 * Claude signed in remotely on T3 Code 0.1.17+). Either way it goes to T3 as `callbackUrl`. `interactionId`
 * is T3's id for the browser interaction, so a replacement with the same page reads as a new step.
 */
export type ProviderAuthStep =
  | { kind: "oauth"; authorizationUrl: string; pasteCallback: boolean; callbackKind?: "url" | "code"; interactionId?: string; consent?: boolean; auto?: true }
  | { kind: "device-code"; userCode: string; verificationUri: string; expiresAt: string | null; auto?: true }
  | { kind: "api-key"; label: string; helpUrl: string | null }
  | { kind: "credentials"; fields: Array<{ name: string; label: string; secret: boolean }> }
  | { kind: "terminal"; output: string; url: string | null }
  | { kind: "progress"; message: string }
  | { kind: "done"; account: string | null }
  | { kind: "error"; message: string };

/**
 * Text from T3 or a provider that is about to reach the app or a log: links, long token-like runs and
 * control characters are taken out, so a failure can never echo a code, callback URL or key.
 */
export function safeAuthMessage(value: unknown, max = 300): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/https?:\/\/\S+/gi, "[link]")
    .replace(/[A-Za-z0-9._~+/=-]{32,}/g, "[hidden]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, max);
}

/** A sign-in terminal's transcript as plain text: escape sequences out, the last few thousand characters kept. */
export function cleanTerminalOutput(value: unknown, max = 4000): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .slice(-max);
}

/** One step as T3 sends it, checked. Unknown kinds and unsafe links read as null. */
export function readAuthStep(raw: unknown): ProviderAuthStep | null {
  if (!isRecord(raw)) return null;
  const kind = String(raw.kind ?? raw.type ?? raw._tag ?? "").replace(/_/g, "-").toLowerCase();
  if (kind === "oauth" || kind === "browser") {
    const authorizationUrl = safeUrl(raw.authorizationUrl ?? raw.url);
    return authorizationUrl ? { kind: "oauth", authorizationUrl, pasteCallback: raw.pasteCallback === true } : null;
  }
  if (kind === "device-code" || kind === "devicecode") {
    const verificationUri = safeUrl(raw.verificationUri ?? raw.verificationUrl ?? raw.url);
    const userCode = str(raw.userCode, 64);
    return verificationUri && userCode ? { kind: "device-code", userCode, verificationUri, expiresAt: optStr(raw.expiresAt, 64) } : null;
  }
  if (kind === "api-key" || kind === "apikey") return { kind: "api-key", label: str(raw.label, 120) || "API key", helpUrl: safeUrl(raw.helpUrl) };
  if (kind === "progress" || kind === "pending") return { kind: "progress", message: str(raw.message, 300) || "Checking…" };
  if (kind === "done" || kind === "completed" || kind === "signed-in") return { kind: "done", account: optStr(raw.account, 200) };
  if (kind === "error" || kind === "failed") return { kind: "error", message: safeAuthMessage(raw.message) || "The sign-in didn't finish." };
  return null;
}

// T3 Code 0.1.15+ (`packages/contracts/src/providerSetup.ts`): sign-in is per provider *instance*. `start`
// answers a `ProviderAuthState` with a `phase` and a `flowId`; what the user must do arrives as an
// `interaction` (usually over `provider.auth.subscribe`), and `respond`/`complete`/`cancel` name the
// instance, flow and interaction. The older shape (`sessionId` + `step`) is still read for earlier builds.

export type T3AuthPhase = "idle" | "starting" | "waiting" | "verifying" | "succeeded" | "failed" | "cancelled";
const T3_AUTH_PHASES = new Set<string>(["idle", "starting", "waiting", "verifying", "succeeded", "failed", "cancelled"]);
export type ProviderAuthMethodView = { id: string; name: string; type: "agent" | "terminal" | "credentials" };
/** What Threebot keeps of T3's current interaction: enough to answer it, nothing the user typed. */
export type ProviderAuthInteractionRef = { id: string; type: "browser" | "deviceCode" | "terminal" | "credentials"; fields: string[]; acceptsCallback: boolean };
export type T3AuthStateView = {
  instanceId: string;
  flowId: string | null;
  phase: T3AuthPhase;
  step: ProviderAuthStep | null;
  interaction: ProviderAuthInteractionRef | null;
  methods: ProviderAuthMethodView[];
};
export type ProviderAuthReply =
  | { shape: "legacy"; sessionId: string | null; step: ProviderAuthStep | null }
  | { shape: "instance"; state: T3AuthStateView };
export type ProviderAuthStartInput = { provider: string; instanceId?: string; method?: string; methodId?: string; callbackMode?: "server" | "client" };
/** Which sign-in at T3 a call is about. */
export type ProviderAuthTarget =
  | { shape: "legacy"; sessionId: string }
  | { shape: "instance"; instanceId: string; flowId: string; interactionId?: string };
/** An answer to T3's current interaction, in `ProviderAuthResponse` form. */
export type ProviderAuthAnswer =
  | { type: "browser"; action: "accept" | "decline" }
  | { type: "terminal"; data: string }
  | { type: "credentials"; values: Record<string, string> };

/** Whether an answer is T3's instance-based `ProviderAuthState` rather than the older step shape. */
export const isT3AuthState = (raw: unknown): raw is Record<string, unknown> =>
  isRecord(raw) && typeof raw.phase === "string" && T3_AUTH_PHASES.has(raw.phase) && ("flowId" in raw || "instanceId" in raw);

const setupId = (value: unknown) => {
  const id = typeof value === "string" ? value.trim() : "";
  return id && id.length <= 128 ? id : null;
};

function readInteraction(raw: unknown, expiresAt: string | null): { ref: ProviderAuthInteractionRef; step: ProviderAuthStep } | null {
  if (!isRecord(raw)) return null;
  const id = setupId(raw.id);
  if (!id) return null;
  if (raw.type === "browser") {
    const authorizationUrl = safeUrl(raw.url);
    if (!authorizationUrl) return null;
    // T3 Code 0.1.17+: what the user pastes back. Older builds send nothing, and the step stays as it was.
    const callbackKind = raw.callbackKind === "code" ? "code" : raw.callbackKind === "url" ? "url" : undefined;
    // A kind this Threebot doesn't know could be any credential: it never lands in a plain address field.
    const acceptsCallback = raw.acceptsCallback === true && (raw.callbackKind === undefined || callbackKind !== undefined);
    return {
      ref: { id, type: "browser", fields: [], acceptsCallback },
      step: { kind: "oauth", authorizationUrl, pasteCallback: acceptsCallback, ...(callbackKind ? { callbackKind } : {}), interactionId: id, consent: raw.requiresConsent === true, auto: true },
    };
  }
  if (raw.type === "deviceCode") {
    const verificationUri = safeUrl(raw.url);
    const userCode = str(raw.userCode, 256).trim();
    if (!verificationUri || !userCode) return null;
    return { ref: { id, type: "deviceCode", fields: [], acceptsCallback: false }, step: { kind: "device-code", userCode, verificationUri, expiresAt, auto: true } };
  }
  if (raw.type === "terminal") {
    const text = typeof raw.output === "string" ? raw.output : "";
    const output = cleanTerminalOutput(text);
    const url = safeUrl(output.match(/https?:\/\/[^\s"'<>]+/i)?.[0]);
    return { ref: { id, type: "terminal", fields: [], acceptsCallback: false }, step: { kind: "terminal", output, url } };
  }
  if (raw.type === "credentials") {
    const fields = list(raw.fields, "fields").flatMap((field) => {
      if (!isRecord(field)) return [];
      const name = setupId(field.name);
      return name ? [{ name, label: str(field.label, 120).trim() || name, secret: field.secret !== false }] : [];
    }).slice(0, 16);
    if (!fields.length) return null;
    return { ref: { id, type: "credentials", fields: fields.map((field) => field.name), acceptsCallback: false }, step: { kind: "credentials", fields } };
  }
  return null;
}

/** T3's `ProviderAuthState`, checked and turned into the step the app renders. Null when it isn't one. */
export function readT3AuthState(raw: unknown, instanceId = ""): T3AuthStateView | null {
  if (!isT3AuthState(raw)) return null;
  const phase = raw.phase as T3AuthPhase;
  const methods = list(raw.methods, "methods").flatMap((method): ProviderAuthMethodView[] => {
    if (!isRecord(method)) return [];
    const id = setupId(method.id);
    const type = method.type === "agent" || method.type === "terminal" || method.type === "credentials" ? method.type : null;
    return id && type ? [{ id, name: str(method.name, 120).trim() || id, type }] : [];
  }).slice(0, 32);
  const expiresAt = optStr(raw.expiresAt, 64);
  const interaction = phase === "waiting" ? readInteraction(raw.interaction, expiresAt) : null;
  const message = safeAuthMessage(raw.message);
  let step: ProviderAuthStep | null = null;
  if (phase === "succeeded") {
    // Name the account only when T3 lists exactly one: with several, the newest isn't marked.
    const emails = list(raw.methods, "methods").flatMap((method) => isRecord(method) && typeof method.accountEmail === "string" && method.accountEmail ? [method.accountEmail.slice(0, 200)] : []);
    step = { kind: "done", account: emails.length === 1 ? emails[0] : null };
  } else if (phase === "failed") step = { kind: "error", message: message || "The sign-in didn't finish." };
  else if (phase === "starting") step = { kind: "progress", message: message || "Starting sign-in…" };
  else if (phase === "verifying") step = { kind: "progress", message: message || "Checking the sign-in…" };
  else if (phase === "waiting") {
    const url = safeUrl(raw.authorizationUrl);
    step = interaction?.step
      ?? (url ? { kind: "oauth", authorizationUrl: url, pasteCallback: false, auto: true } : { kind: "progress", message: message || "Waiting for the provider…" });
  }
  return {
    instanceId: setupId(raw.instanceId) ?? instanceId,
    flowId: setupId(raw.flowId),
    phase,
    step,
    interaction: interaction?.ref ?? null,
    methods,
  };
}

/**
 * The text of T3's `ProviderSetupError` inside an RPC failure (its `detail` is safe by contract, and
 * cleaned again here), or null for any other failure.
 */
export function providerSetupErrorDetail(error: unknown, depth = 0): string | null {
  if (depth > 6 || !error || typeof error !== "object") return null;
  if (Array.isArray(error)) {
    for (const item of error) { const found = providerSetupErrorDetail(item, depth + 1); if (found) return found; }
    return null;
  }
  const record = error as Record<string, unknown>;
  if (record._tag === "ProviderSetupError" && typeof record.detail === "string") return safeAuthMessage(record.detail) || null;
  for (const key of ["cause", "error", "defect"] as const) {
    const found = providerSetupErrorDetail(record[key], depth + 1);
    if (found) return found;
  }
  if (depth === 0 && error instanceof Error) {
    // server/t3rpc.mts puts a failed cause in the message as JSON.
    const match = /"_tag":"ProviderSetupError"[^}]*"detail":"((?:[^"\\]|\\.)*)"/.exec(error.message) ?? /"detail":"((?:[^"\\]|\\.)*)"[^}]*"_tag":"ProviderSetupError"/.exec(error.message);
    if (match) { try { return safeAuthMessage(JSON.parse(`"${match[1]}"`)) || null; } catch { return null; } }
  }
  return null;
}

export type ProviderAuthStatus = "starting" | "waiting" | "verifying" | "signed-in" | "failed" | "cancelled";
export type ProviderAuthSession = {
  id: string;
  provider: string;
  /** The T3 provider instance (account) this sign-in is for. Equals `provider` on an older T3. */
  instanceId: string;
  status: ProviderAuthStatus;
  step: ProviderAuthStep | null;
  error: string | null;
  /** Sign-in methods T3 offers for this instance, so the app can retry with another one. */
  methods: ProviderAuthMethodView[];
  updatedAt: number;
};
export type ProviderAuthEvent =
  | { type: "step"; step: ProviderAuthStep }
  /** `keepWaiting`: the answer doesn't end the step (terminal input, browser consent). */
  | { type: "respond"; keepWaiting?: boolean }
  | { type: "complete" }
  | { type: "fail"; message: string }
  | { type: "cancel" };

const TERMINAL = new Set<ProviderAuthStatus>(["signed-in", "failed", "cancelled"]);
export const isAuthFinished = (status: ProviderAuthStatus) => TERMINAL.has(status);

/**
 * The sign-in state machine. A finished session never changes again; an event that doesn't fit the
 * current state (say, a response before T3 asked for anything) leaves it as it is.
 */
export function providerAuthTransition(session: ProviderAuthSession, event: ProviderAuthEvent, at: number = Date.now()): ProviderAuthSession {
  if (TERMINAL.has(session.status)) return session;
  const next = (patch: Partial<ProviderAuthSession>): ProviderAuthSession => ({ ...session, ...patch, updatedAt: at });
  switch (event.type) {
    case "step": {
      const { step } = event;
      if (step.kind === "done") return next({ status: "signed-in", step, error: null });
      if (step.kind === "error") return next({ status: "failed", step, error: step.message });
      if (step.kind === "progress") return next({ status: "verifying", step });
      return next({ status: "waiting", step, error: null });
    }
    case "respond": {
      const kind = session.step?.kind;
      if (session.status !== "waiting" || !(kind === "api-key" || kind === "oauth" || kind === "credentials" || kind === "terminal")) return session;
      return next({ status: event.keepWaiting ? "waiting" : "verifying" });
    }
    case "complete":
      return session.status === "waiting" || session.status === "verifying" ? next({ status: "verifying" }) : session;
    case "fail":
      return next({ status: "failed", error: event.message.slice(0, 300) || "The sign-in didn't finish." });
    case "cancel":
      return next({ status: "cancelled" });
  }
}

/** How to install and sign in by hand, for a T3 Code without `provider.install.*` / `provider.auth.*`. */
export type ProviderCliFallback = { provider: string; install: string | null; signIn: string | null; note: string };
const CLI_FALLBACKS: Record<string, { install: string; signIn: string }> = {
  claudeAgent: { install: "npm install -g @anthropic-ai/claude-code", signIn: "claude /login" },
  codex: { install: "npm install -g @openai/codex", signIn: "codex login" },
  cursor: { install: "curl https://cursor.com/install -fsS | bash", signIn: "cursor-agent login" },
  opencode: { install: "npm install -g opencode-ai", signIn: "opencode auth login" },
};
export function providerCliFallback(provider: string): ProviderCliFallback {
  const known = CLI_FALLBACKS[provider];
  return known
    ? { provider, ...known, note: "Run these on the machine T3 Code runs on, then restart T3 Code." }
    : { provider, install: null, signIn: null, note: "Install and sign in from T3 Code → Settings → Providers." };
}

// ---------- answers ----------

export type InstallableProvider = { provider: string; label: string; installed: boolean; signedIn: boolean; authMethods: string[] };
export type ProviderInstallState = { id: string; provider: string; status: "running" | "done" | "failed"; message: string | null };
export type AgentMcpServerImport = {
  /** Where T3 found it: claude, codex, cursor, grok, opencode, … */
  agent: string;
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  url?: string;
  /** Values the user must type before importing (T3 never reads another agent's secrets). */
  valuesToEnter: string[];
  /** `${ENV}` names the definition reads from the environment. */
  envReferences: string[];
};
export type AgentSession = { id: string; agent: string; title: string; workspaceRoot: string | null; messageCount: number; updatedAt: string | null };
export type AcpRegistryProvider = { id: string; name: string; description: string; enabled: boolean; installed: boolean };
export type ProviderUsageLimit = {
  instanceId: string;
  label: string;
  window: string;
  used: number | null;
  limit: number | null;
  /** 0..1 */
  fraction: number | null;
  resetsAt: string | null;
  resetCredits: number;
};
export type GuestShareLink = { id: string; threadId: string; url: string; mode: "read-only" | "moderated"; expiresAt: string | null };
export type WorkflowStep = { id: string; title: string; status: string; hook: string | null };
export type WorkflowView = { id: string; title: string; status: string; progress: number | null; steps: WorkflowStep[] };
export type SpeechTuning = { vocabulary: string[]; acceleration: number; postPrompt: string };
export type HostResources = { cpuPercent: number | null; memoryUsedBytes: number | null; memoryTotalBytes: number | null; diskFreeBytes: number | null; load: number | null };

const ENV_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
export function envReferences(...values: unknown[]): string[] {
  const names = new Set<string>();
  const visit = (value: unknown) => {
    if (typeof value === "string") for (const match of value.matchAll(ENV_REFERENCE)) names.add(match[1]);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (isRecord(value)) Object.values(value).forEach(visit);
  };
  values.forEach(visit);
  return [...names].sort();
}

export function readAgentMcpServer(raw: unknown): AgentMcpServerImport | null {
  if (!isRecord(raw)) return null;
  const name = str(raw.name, 120);
  const agent = str(raw.agent ?? raw.source, 40).toLowerCase();
  if (!name || !agent) return null;
  const transportRaw = isRecord(raw.transport) ? raw.transport : raw;
  const type = String(transportRaw.type ?? (transportRaw.command ? "stdio" : "http")).toLowerCase();
  const transport: AgentMcpServerImport["transport"] = type === "stdio" ? "stdio" : type === "sse" ? "sse" : "http";
  const command = optStr(transportRaw.command, 500) ?? undefined;
  const args = Array.isArray(transportRaw.args) ? transportRaw.args.map((arg) => String(arg).slice(0, 500)).slice(0, 64) : undefined;
  const url = transport === "stdio" ? undefined : safeUrl(transportRaw.url) ?? undefined;
  if (transport === "stdio" ? !command : !url) return null;
  const valuesToEnter = Array.isArray(raw.valuesToEnter) ? raw.valuesToEnter.map((value) => str(value, 120)).filter(Boolean).slice(0, 32) : [];
  return {
    agent, name, transport, ...(command ? { command } : {}), ...(args ? { args } : {}), ...(url ? { url } : {}),
    valuesToEnter, envReferences: envReferences(transportRaw.env, transportRaw.headers, args, url),
  };
}

export function readUsageLimit(raw: unknown): ProviderUsageLimit | null {
  if (!isRecord(raw)) return null;
  const instanceId = str(raw.instanceId ?? raw.provider, 120);
  if (!instanceId) return null;
  const used = num(raw.used), limit = num(raw.limit);
  const given = num(raw.fraction ?? raw.usedFraction);
  const fraction = given !== null ? Math.min(1, Math.max(0, given)) : used !== null && limit ? Math.min(1, Math.max(0, used / limit)) : null;
  const resetsAt = optStr(raw.resetsAt, 64);
  return {
    instanceId, label: str(raw.label ?? raw.displayName, 120) || instanceId, window: str(raw.window, 60) || "usage",
    used, limit, fraction, resetsAt: resetsAt && !Number.isNaN(Date.parse(resetsAt)) ? resetsAt : null,
    resetCredits: Math.max(0, Math.floor(num(raw.resetCredits) ?? 0)),
  };
}

function readWorkflow(raw: unknown): WorkflowView | null {
  if (!isRecord(raw) || !str(raw.id)) return null;
  const steps = list(raw.steps, "steps").flatMap((step, index): WorkflowStep[] => isRecord(step)
    ? [{ id: str(step.id, 120) || String(index), title: str(step.title ?? step.name, 200) || `Step ${index + 1}`, status: str(step.status, 40) || "pending", hook: optStr(step.hook ?? step.hookStatus, 60) }]
    : []);
  const done = steps.filter((step) => step.status === "completed" || step.status === "done").length;
  const progress = num(raw.progress) ?? (steps.length ? done / steps.length : null);
  return { id: str(raw.id, 120), title: str(raw.title ?? raw.name, 200) || "Workflow", status: str(raw.status, 40) || "running", progress: progress === null ? null : Math.min(1, Math.max(0, progress)), steps };
}

function readSpeechTuning(raw: unknown): SpeechTuning {
  const source = isRecord(raw) ? isRecord(raw.tuning) ? raw.tuning : raw : {};
  const acceleration = num(source.acceleration);
  return {
    vocabulary: Array.isArray(source.vocabulary) ? source.vocabulary.map((word) => str(word, 80).trim()).filter(Boolean).slice(0, 200) : [],
    acceleration: acceleration === null ? 1 : Math.min(2, Math.max(0.5, acceleration)),
    postPrompt: str(source.postPrompt, 2000),
  };
}

/** Speech tuning as the user typed it, cleaned for T3. */
export function cleanSpeechTuning(raw: unknown): SpeechTuning {
  const tuning = readSpeechTuning(raw);
  return { ...tuning, vocabulary: [...new Set(tuning.vocabulary)] };
}

// ---------- the client ----------

export type T3ExtendedRpcOptions = {
  call: T3Call;
  stream?: T3Stream;
  http?: T3Http;
  /** T3's environment descriptor capabilities, when known. */
  descriptor?: () => Promise<Record<string, unknown> | null | undefined>;
  cache?: T3FeatureCache;
  /** How long a feature probe waits before reading as "unknown". */
  probeTimeoutMs?: number;
};

export function createT3ExtendedRpc(options: T3ExtendedRpcOptions) {
  const { call, stream, http } = options;
  const cache = options.cache ?? createT3FeatureCache();
  const probeTimeoutMs = options.probeTimeoutMs ?? 4000;
  const guarded = <T,>(feature: T3FeatureId, tag: string, payload: object = {}, timeoutMs = 15_000) =>
    cache.guard(feature, () => call(tag, payload, timeoutMs)) as Promise<T>;

  /** A dispatched command an older T3 doesn't know answers with a schema error, not a missing method. */
  const dispatchGuarded = (feature: T3FeatureId, command: Record<string, unknown>) => cache.guard(feature, async () => {
    try { return await call("orchestration.dispatchCommand", { commandId: randomUUID(), ...command }); }
    catch (error) {
      if (/unknown command|unsupported command|invalid command type|Expected .*"type"/i.test(String((error as Error)?.message ?? ""))) throw Object.assign(new Error("method not found"), { code: -32601 });
      throw error;
    }
  });

  /** Every feature's state. With `probe`, asks T3 about each unknown feature that has a read-only probe. */
  async function features(input: { probe?: boolean } = {}): Promise<T3FeatureMap> {
    if (options.descriptor) cache.fromDescriptor(await options.descriptor().catch(() => null));
    if (input.probe) {
      await Promise.all(T3_FEATURE_IDS.map(async (id) => {
        const probe = T3_FEATURES[id].probe;
        if (!probe || cache.get(id) !== "unknown") return;
        await cache.guard(id, () => call(probe, {}, probeTimeoutMs)).catch(() => undefined);
      }));
    }
    return cache.snapshot();
  }

  // P0: provider install & auth
  const providerInstall = {
    async list(): Promise<InstallableProvider[]> {
      const value = await guarded<unknown>("providerInstall", "provider.install.list");
      return list(value, "providers").flatMap((raw): InstallableProvider[] => isRecord(raw) && str(raw.provider ?? raw.driver)
        ? [{ provider: str(raw.provider ?? raw.driver, 60), label: str(raw.label ?? raw.displayName, 120) || str(raw.provider ?? raw.driver, 60), installed: raw.installed === true, signedIn: raw.signedIn === true, authMethods: Array.isArray(raw.authMethods) ? raw.authMethods.map((m) => str(m, 30)).filter(Boolean) : [] }]
        : []);
    },
    async start(provider: string): Promise<ProviderInstallState> {
      const value = await guarded<unknown>("providerInstall", "provider.install.start", { provider }, 60_000);
      return readInstallState(value, provider);
    },
    async status(id: string, provider: string): Promise<ProviderInstallState> {
      return readInstallState(await guarded<unknown>("providerInstall", "provider.install.status", { id }), provider);
    },
  };

  /** Either answer shape, read: T3's instance state when it has a phase, else the older step. */
  const readReply = (value: unknown, instanceId: string): ProviderAuthReply => {
    const state = readT3AuthState(value, instanceId);
    if (state) return { shape: "instance", state };
    const record = isRecord(value) ? value : {};
    return { shape: "legacy", sessionId: optStr(record.sessionId ?? record.id, 200), step: readAuthStep(record.step ?? record) };
  };
  const targetPayload = (target: ProviderAuthTarget) =>
    target.shape === "instance" ? { instanceId: target.instanceId, flowId: target.flowId } : { sessionId: target.sessionId };

  const providerAuth = {
    /**
     * Starts a sign-in. Sends both the current fields (`instanceId`, `methodId`, `callbackMode`) and the
     * older ones (`provider`, `method`); each T3 build reads its own and ignores the rest.
     */
    async start(input: ProviderAuthStartInput): Promise<ProviderAuthReply> {
      const instanceId = input.instanceId || input.provider;
      const value = await guarded<unknown>("providerAuth", "provider.auth.start", {
        instanceId,
        provider: input.provider,
        ...(input.methodId ? { methodId: input.methodId } : {}),
        ...(input.method ? { method: input.method } : {}),
        ...(input.callbackMode ? { callbackMode: input.callbackMode } : {}),
      }, 30_000);
      return readReply(value, instanceId);
    },
    async respond(target: ProviderAuthTarget, answer: ProviderAuthAnswer): Promise<ProviderAuthReply> {
      const payload = target.shape === "instance"
        ? { instanceId: target.instanceId, flowId: target.flowId, interactionId: target.interactionId ?? "", response: answer }
        : { sessionId: target.sessionId, value: answer.type === "credentials" ? Object.values(answer.values)[0] ?? "" : answer.type === "terminal" ? answer.data : "" };
      return readReply(await guarded<unknown>("providerAuth", "provider.auth.respond", payload, 30_000), target.shape === "instance" ? target.instanceId : "");
    },
    async complete(target: ProviderAuthTarget, callbackUrl?: string): Promise<ProviderAuthReply> {
      const answer = await guarded<unknown>("providerAuth", "provider.auth.complete", { ...targetPayload(target), ...(callbackUrl ? { callbackUrl } : {}) }, 30_000);
      return readReply(answer, target.shape === "instance" ? target.instanceId : "");
    },
    async cancel(target: ProviderAuthTarget): Promise<void> {
      await guarded("providerAuth", "provider.auth.cancel", targetPayload(target));
    },
    /**
     * T3's live updates, or null when this transport can't stream. Current T3 streams every state of the
     * instance; the caller keeps only its own flow.
     */
    async subscribe(target: ProviderAuthTarget, onReply: (reply: ProviderAuthReply) => void): Promise<T3StreamHandle | null> {
      if (!stream || cache.get("providerAuth") === "unsupported") return null;
      const payload = target.shape === "instance" ? { instanceId: target.instanceId } : { sessionId: target.sessionId };
      return stream("provider.auth.subscribe", payload, (item) => {
        const reply = readReply(item, target.shape === "instance" ? target.instanceId : "");
        if (reply.shape === "instance" || reply.step) onReply(reply);
      }).catch(() => null);
    },
  };

  // P0: T3 Labs MCP Gateway
  const mcpGateway = {
    async status(): Promise<{ supported: boolean; enabled: boolean }> {
      try {
        const value = await guarded<unknown>("mcpGateway", "mcpGateway.servers");
        return { supported: true, enabled: isRecord(value) && typeof value.enabled === "boolean" ? value.enabled : true };
      } catch (error) {
        if (error instanceof T3FeatureUnsupportedError) return { supported: false, enabled: false };
        throw error;
      }
    },
    async setEnabled(enabled: boolean): Promise<{ enabled: boolean }> {
      if (cache.get("mcpGateway") === "unsupported") throw new T3FeatureUnsupportedError("mcpGateway");
      await call("server.updateSettings", { patch: { mcpGatewayEnabled: enabled } });
      return { enabled };
    },
  };

  // P0: importers backed by T3
  const agentMcpServers = async (): Promise<AgentMcpServerImport[]> =>
    list(await guarded<unknown>("agentMcpServers", "tools.agentMcpServers", {}, 20_000), "servers").flatMap((raw) => readAgentMcpServer(raw) ?? []);

  const agentSessions = {
    async scan(): Promise<AgentSession[]> {
      const value = await guarded<unknown>("agentSessions", "agentSessions.scan", {}, 60_000);
      return list(value, "sessions").flatMap((raw): AgentSession[] => isRecord(raw) && str(raw.id) && str(raw.agent)
        ? [{ id: str(raw.id, 200), agent: str(raw.agent, 40), title: str(raw.title, 200) || "Untitled session", workspaceRoot: optStr(raw.workspaceRoot ?? raw.cwd, 1000), messageCount: Math.max(0, Math.floor(num(raw.messageCount) ?? 0)), updatedAt: optStr(raw.updatedAt, 64) }]
        : []);
    },
    async import(ids: string[]): Promise<{ imported: Array<{ id: string; threadId: string }> }> {
      const value = await guarded<unknown>("agentSessions", "agentSessions.import", { ids }, 120_000);
      return { imported: list(value, "imported").flatMap((raw) => isRecord(raw) && str(raw.id) && str(raw.threadId) ? [{ id: str(raw.id, 200), threadId: str(raw.threadId, 200) }] : []) };
    },
  };

  const hasMissingKeyDefect = (error: unknown, depth = 0): boolean => {
    if (depth > 6 || error === null || error === undefined) return false;
    if (typeof error === "string") return /Missing key/i.test(error);
    if (Array.isArray(error)) return error.some((item) => hasMissingKeyDefect(item, depth + 1));
    if (typeof error !== "object") return false;
    const record = error as Record<string, unknown>;
    if (typeof record.message === "string" && /Missing key/i.test(record.message)) return true;
    for (const key of ["error", "cause", "defect", "body"] as const) {
      if (key in record && hasMissingKeyDefect(record[key], depth + 1)) return true;
    }
    return false;
  };

  const acpRegistry = {
    async list(): Promise<AcpRegistryProvider[]> {
      let value: unknown;
      try {
        value = await guarded<unknown>("acpRegistry", "server.listAcpRegistryProviders");
      } catch (error) {
        if (hasMissingKeyDefect(error)) {
          cache.set("acpRegistry", "unsupported");
          throw new T3FeatureUnsupportedError("acpRegistry");
        }
        throw error;
      }
      return list(value, "providers").flatMap((raw): AcpRegistryProvider[] => isRecord(raw) && str(raw.id)
        ? [{ id: str(raw.id, 120), name: str(raw.name, 120) || str(raw.id, 120), description: str(raw.description, 500), enabled: raw.enabled === true, installed: raw.installed === true }]
        : []);
    },
    async set(id: string, enabled: boolean): Promise<void> {
      await guarded("acpRegistry", "server.setAcpRegistryProvider", { id, enabled }, 60_000);
    },
  };

  // P1
  const usageLimits = async (): Promise<ProviderUsageLimit[]> => {
    const value = await guarded<unknown>("providerUsageLimits", "server.getProviderUsageLimits");
    const raw = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.limits) ? value.limits : null;
    if (raw === null) throw failure("T3 returned no usage limits", 502);
    return raw.flatMap((item) => readUsageLimit(item) ?? []);
  };
  const consumeResetCredit = async (instanceId: string): Promise<{ consumed: boolean }> => {
    const value = await guarded<unknown>("consumeResetCredit", "provider.consumeResetCredit", { instanceId });
    return { consumed: !isRecord(value) || value.consumed !== false };
  };

  const mcpApps = {
    callTool: (input: { threadId: string; server: string; tool: string; arguments: Record<string, unknown> }) =>
      guarded<unknown>("mcpApps", "mcpApps.callTool", input, 60_000),
    readResource: (input: { threadId: string; server: string; uri: string }) => guarded<unknown>("mcpApps", "mcpApps.readResource", input),
    updateModelContext: (input: { threadId: string; server: string; context: unknown }) => guarded<unknown>("mcpApps", "mcpApps.updateModelContext", input),
  };

  /** T3's own voice synthesis, or null when this T3 has none (the app reads aloud in the browser). */
  async function synthesize(input: { text: string; voice?: string; timings?: boolean }): Promise<Response | null> {
    if (!http || cache.get("readAloud") === "unsupported") return null;
    try {
      const res = await http("/api/voice/synthesis/audio", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: input.text, ...(input.voice ? { voice: input.voice } : {}), timings: input.timings !== false }) });
      if (res.status === 404 || res.status === 405 || res.status === 501) { cache.set("readAloud", "unsupported"); return null; }
      if (!res.ok) return null;
      cache.set("readAloud", "supported");
      return res;
    } catch (error) {
      if (isMethodNotFound(error)) cache.set("readAloud", "unsupported");
      return null;
    }
  }

  // P2
  const guestShare = {
    async create(input: { threadId: string; mode: "read-only" | "moderated"; hours?: number }): Promise<GuestShareLink> {
      const hours = Math.min(24, Math.max(1, Math.floor(input.hours ?? 24)));
      const value = await guarded<unknown>("guestShare", "guestShare.create", { threadId: input.threadId, mode: input.mode, expiresInHours: hours });
      const link = readGuestShare(value, input.threadId);
      if (!link) throw failure("T3 Code didn't return a share link.", 502);
      return link;
    },
    async list(threadId?: string): Promise<GuestShareLink[]> {
      return list(await guarded<unknown>("guestShare", "guestShare.list", threadId ? { threadId } : {}), "links").flatMap((raw) => readGuestShare(raw, threadId ?? "") ?? []);
    },
    async revoke(id: string): Promise<void> { await guarded("guestShare", "guestShare.revoke", { id }); },
  };

  const workflows = {
    async list(threadId?: string): Promise<WorkflowView[]> {
      return list(await guarded<unknown>("workflows", "workflows.list", threadId ? { threadId } : {}), "workflows").flatMap((raw) => readWorkflow(raw) ?? []);
    },
  };

  const speechTuning = {
    get: async (): Promise<SpeechTuning> => readSpeechTuning(await guarded<unknown>("speechTuning", "voice.getSpeechTuning")),
    set: async (tuning: unknown): Promise<SpeechTuning> => {
      const clean = cleanSpeechTuning(tuning);
      await guarded("speechTuning", "voice.setSpeechTuning", clean);
      return clean;
    },
  };

  const threads = {
    /** `until: null` snoozes until the user wakes the thread. */
    snooze: (threadId: string, until: string | null) => dispatchGuarded("threadSnooze", { type: "thread.snooze.set", threadId, until }),
    setTags: (threadId: string, tags: string[]) => dispatchGuarded("threadTags", { type: "thread.tags.set", threadId, tags: cleanTags(tags) }),
  };

  async function hostResources(): Promise<HostResources> {
    const value = await guarded<unknown>("hostResources", "server.getHostResources", {}, 8000);
    const record = isRecord(value) ? value : {};
    const memory = isRecord(record.memory) ? record.memory : {};
    return {
      cpuPercent: num(record.cpuPercent ?? (isRecord(record.cpu) ? record.cpu.percent : undefined)),
      memoryUsedBytes: num(record.memoryUsedBytes ?? memory.used),
      memoryTotalBytes: num(record.memoryTotalBytes ?? memory.total),
      diskFreeBytes: num(record.diskFreeBytes ?? (isRecord(record.disk) ? record.disk.free : undefined)),
      load: num(record.load ?? (Array.isArray(record.loadAverage) ? record.loadAverage[0] : undefined)),
    };
  }

  return {
    cache, features, providerInstall, providerAuth, mcpGateway, agentMcpServers, agentSessions, acpRegistry,
    usageLimits, consumeResetCredit, mcpApps, synthesize, guestShare, workflows, speechTuning, threads, hostResources,
  };
}
export type T3ExtendedRpc = ReturnType<typeof createT3ExtendedRpc>;

function readInstallState(value: unknown, provider: string): ProviderInstallState {
  const record = isRecord(value) ? value : {};
  const status = record.status === "done" || record.status === "failed" ? record.status : "running";
  return { id: str(record.id ?? record.installId, 200) || randomUUID(), provider, status, message: optStr(record.message, 500) };
}

function readGuestShare(raw: unknown, threadId: string): GuestShareLink | null {
  if (!isRecord(raw)) return null;
  const url = safeUrl(raw.url);
  if (!url || !str(raw.id)) return null;
  return { id: str(raw.id, 200), threadId: str(raw.threadId, 200) || threadId, url, mode: raw.mode === "moderated" ? "moderated" : "read-only", expiresAt: optStr(raw.expiresAt, 64) };
}

/** Tags as T3 stores them: trimmed, lowercase, unique, up to 12 of up to 32 characters. */
export function cleanTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const out = new Set<string>();
  for (const tag of tags) {
    const clean = String(tag).trim().toLowerCase().replace(/\s+/g, "-").replace(/[^\p{L}\p{N}_-]/gu, "").slice(0, 32);
    if (clean) out.add(clean);
    if (out.size >= 12) break;
  }
  return [...out];
}


// ---------- provider auth sessions (server side) ----------

export type ProviderAuthListener = (session: ProviderAuthSession) => void;
/** What the app sends to answer a step: a typed value, named credential values, or a browser decision. */
export type ProviderAuthUserAnswer = string | { value?: unknown; values?: unknown; action?: unknown };

const INSTANCE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const METHOD_ID = /^[\w.:@-]{1,128}$/;
const MANUAL_SETUP = /does not support sign-in|no longer available/i;
/** What the app shows when a pasted one-time code didn't work: fixed, so it can never repeat the code. */
const CODE_REJECTED = "T3 Code didn't accept that. Check it and try again.";

/**
 * In-browser provider sign-ins the gateway is relaying. Each session follows `providerAuthTransition`;
 * listeners (the SSE relay) hear every change. A secret the user types (an API key) goes to T3 and is
 * never stored here, logged or sent back.
 *
 * Isolation: each session keeps its own T3 handle (an instance and flow on current T3, a session id on
 * older builds). T3 streams every state of an instance, so updates for another flow are dropped, and a
 * new sign-in for the same instance replaces the old session here instead of sharing it.
 */
export function createProviderAuthSessions(input: {
  rpc: Pick<T3ExtendedRpc, "providerAuth">;
  now?: () => number;
  /** A finished session is forgotten after this long. */
  ttlMs?: number;
  maxSessions?: number;
}) {
  const { rpc } = input;
  const now = input.now ?? Date.now;
  const ttlMs = input.ttlMs ?? 15 * 60_000;
  const maxSessions = input.maxSessions ?? 20;
  /**
   * One session here: what the app sees, which T3 sign-in it follows, who listens, and T3's subscription.
   */
  type Entry = { session: ProviderAuthSession; target: ProviderAuthTarget | null; listeners: Set<ProviderAuthListener>; stream: T3StreamHandle | null };
  const sessions = new Map<string, Entry>();
  /**
   * T3 flows (`instanceId` + `flowId`) a one-time code went to. For the rest of such a flow, whatever T3
   * asks next and whichever session here is attached to it (`start` can re-attach to a live flow, and its
   * subscription replays the flow's last state, a final failure included), T3's failure and progress words
   * are replaced with fixed text, since they could repeat the code. Kept after the flow ends (T3 gives
   * every flow a new id), bounded, oldest first.
   */
  const codeFlows = new Set<string>();
  const flowKey = (target: ProviderAuthTarget | null) => target?.shape === "instance" ? `${target.instanceId}\u0000${target.flowId}` : null;
  const codeSent = (entry: Entry) => { const key = flowKey(entry.target); return key !== null && codeFlows.has(key); };
  function markCodeSent(entry: Entry) {
    const key = flowKey(entry.target);
    if (key === null) return;
    codeFlows.delete(key);
    codeFlows.add(key);
    while (codeFlows.size > 256) codeFlows.delete(codeFlows.values().next().value!);
  }

  function sweep() {
    for (const [id, entry] of sessions) {
      if (now() - entry.session.updatedAt > ttlMs) { entry.stream?.cancel(); sessions.delete(id); }
    }
  }

  function entryOf(id: string) {
    const entry = sessions.get(id);
    if (!entry) throw failure("That sign-in has ended. Start again.", 404);
    return entry;
  }

  function publish(entry: Entry, next: ProviderAuthSession) {
    entry.session = next;
    for (const listener of entry.listeners) { try { listener(next); } catch { /* a closed stream */ } }
    if (isAuthFinished(next.status)) { entry.stream?.cancel(); entry.stream = null; }
  }

  function apply(id: string, event: ProviderAuthEvent): ProviderAuthSession {
    const entry = entryOf(id);
    const before = entry.session;
    const next = providerAuthTransition(before, event, now());
    if (next === before) return before;
    // T3 repeats its state (a subscription opens with it): an identical step is no change.
    if (event.type === "step" && next.status === before.status && next.error === before.error && JSON.stringify(event.step) === JSON.stringify(before.step)) return before;
    publish(entry, next);
    return next;
  }

  /** One answer from T3, either shape, applied to the session it belongs to. */
  function applyReply(id: string, reply: ProviderAuthReply): ProviderAuthSession {
    const entry = entryOf(id);
    if (reply.shape === "legacy") return reply.step ? apply(id, { type: "step", step: reply.step }) : entry.session;
    const { state } = reply;
    const target = entry.target;
    if (target?.shape !== "instance" || state.flowId !== target.flowId) return entry.session;
    entry.target = { ...target, interactionId: state.interaction?.id };
    if (state.methods.length && JSON.stringify(state.methods) !== JSON.stringify(entry.session.methods) && !isAuthFinished(entry.session.status)) {
      entry.session = { ...entry.session, methods: state.methods };
    }
    if (state.phase === "cancelled") return apply(id, { type: "cancel" });
    let step = state.step;
    if (codeSent(entry)) {
      if (state.phase === "failed" || step?.kind === "error") step = { kind: "error", message: CODE_REJECTED };
      else if (step?.kind === "progress") step = { kind: "progress", message: "Checking the sign-in…" };
    }
    return step ? apply(id, { type: "step", step }) : entry.session;
  }

  /** Text for a failed call: T3's setup detail when it is safe to show, else `fallback`. */
  const failText = (error: unknown, fallback: string) =>
    error instanceof T3FeatureUnsupportedError ? error.message : providerSetupErrorDetail(error) ?? fallback;

  async function start(request: string | ProviderAuthStartInput, legacyMethod?: string): Promise<ProviderAuthSession> {
    sweep();
    const ask: ProviderAuthStartInput = typeof request === "string" ? { provider: request, ...(legacyMethod ? { method: legacyMethod } : {}) } : request;
    const provider = ask.provider;
    if (typeof provider !== "string" || !/^[A-Za-z][\w.-]{0,59}$/.test(provider)) throw failure("Choose a provider.");
    const instanceId = ask.instanceId || provider;
    if (!INSTANCE_ID.test(instanceId)) throw failure("Choose a provider account.");
    if (ask.methodId !== undefined && !METHOD_ID.test(ask.methodId)) throw failure("Choose a sign-in method.");
    const open = [...sessions.values()].filter((entry) => !isAuthFinished(entry.session.status) && entry.session.instanceId !== instanceId).length;
    if (open >= maxSessions || sessions.size >= maxSessions * 2) throw failure("Too many sign-ins are open. Finish or cancel one first.", 429);

    let reply: ProviderAuthReply;
    try {
      reply = await rpc.providerAuth.start({ ...ask, instanceId });
    } catch (error) {
      if (error instanceof T3FeatureUnsupportedError) throw error;
      const detail = providerSetupErrorDetail(error);
      if (detail) throw Object.assign(failure(detail, 409), { manualSetup: MANUAL_SETUP.test(detail) });
      throw error;
    }
    let target: ProviderAuthTarget | null = null;
    if (reply.shape === "instance") {
      const flowId = reply.state.flowId;
      if (!flowId) {
        const message = reply.state.step?.kind === "error" ? reply.state.step.message : "T3 Code didn't start the sign-in. Try again.";
        throw failure(message, 502);
      }
      target = { shape: "instance", instanceId: reply.state.instanceId || instanceId, flowId, interactionId: reply.state.interaction?.id };
    } else if (reply.sessionId) target = { shape: "legacy", sessionId: reply.sessionId };

    // One sign-in per account here: an older one for the same instance is replaced, not shared.
    for (const [otherId, other] of sessions) {
      if (other.session.instanceId === instanceId && !isAuthFinished(other.session.status)) apply(otherId, { type: "cancel" });
    }

    const id = randomUUID();
    sessions.set(id, {
      session: { id, provider, instanceId, status: "starting", step: null, error: null, methods: [], updatedAt: now() },
      target, listeners: new Set(), stream: null,
    });
    applyReply(id, reply);
    if (target) {
      const handle = await rpc.providerAuth.subscribe(target, (next) => { if (sessions.has(id)) applyReply(id, next); });
      const entry = sessions.get(id);
      if (handle) {
        if (!entry || isAuthFinished(entry.session.status)) handle.cancel();
        else {
          entry.stream = handle;
          // On current T3 the stream is the only way updates arrive: losing it ends the sign-in.
          if (target.shape === "instance") {
            void Promise.resolve(handle.done).catch(() => {
              const live = sessions.get(id);
              if (live && live.stream === handle && !isAuthFinished(live.session.status)) apply(id, { type: "fail", message: "Lost contact with T3 Code. Start again." });
            });
          }
        }
      }
    }
    return entryOf(id).session;
  }

  async function respond(id: string, given: ProviderAuthUserAnswer): Promise<ProviderAuthSession> {
    const entry = entryOf(id);
    const target = entry.target;
    if (!target) throw failure("This sign-in doesn't take an answer.");
    const raw = typeof given === "string" ? { value: given } : given ?? {};
    const step = entry.session.step;
    if (entry.session.status !== "waiting" || !step) throw failure("This sign-in isn't waiting for an answer.", 409);
    // T3 answers name an interaction (a non-empty id); a page with none just finishes by itself.
    if (target.shape === "instance" && !target.interactionId) throw failure("This sign-in continues on the provider's page.", 409);

    let answer: ProviderAuthAnswer;
    let keepWaiting = false;
    let quiet = true; // T3's words could echo what was typed
    if (step.kind === "oauth" && target.shape === "instance") {
      if (raw.action !== "accept" && raw.action !== "decline") throw failure("This sign-in continues on the provider's page.", 409);
      answer = { type: "browser", action: raw.action };
      keepWaiting = raw.action === "accept";
      quiet = false;
    } else if (step.kind === "terminal") {
      if (typeof raw.value !== "string" || raw.value.length > 4000) throw failure("Type a shorter reply.");
      answer = { type: "terminal", data: `${raw.value}\r` };
      keepWaiting = true;
    } else if (step.kind === "credentials") {
      const values: Record<string, string> = {};
      const fields = step.fields.map((field) => field.name);
      if (raw.values && typeof raw.values === "object" && !Array.isArray(raw.values)) {
        for (const [name, value] of Object.entries(raw.values as Record<string, unknown>)) {
          if (!fields.includes(name)) continue;
          if (typeof value !== "string" || value.length > 16_384) throw failure("Check what you entered.");
          values[name] = value;
        }
      } else if (typeof raw.value === "string" && fields.length === 1 && raw.value.length <= 16_384) {
        values[fields[0]] = raw.value;
      }
      if (!Object.values(values).some((value) => value.trim())) throw failure("Fill in the details to continue.");
      answer = { type: "credentials", values };
    } else {
      // The older api-key (and oauth) step: one pasted value.
      if (typeof raw.value !== "string" || !raw.value.trim() || raw.value.length > 8192) throw failure("Paste the key or code.");
      answer = { type: "credentials", values: { value: raw.value.trim() } };
    }

    const before = entry.session;
    const after = apply(id, { type: "respond", keepWaiting });
    if (after === before) throw failure("This sign-in isn't waiting for an answer.", 409);
    try {
      return applyReply(id, await rpc.providerAuth.respond(entry.target ?? target, answer));
    } catch (error) {
      return apply(id, {
        type: "fail",
        message: error instanceof T3FeatureUnsupportedError ? error.message
          : quiet || codeSent(entry) ? CODE_REJECTED : failText(error, "The sign-in didn't finish. Try again."),
      });
    }
  }

  /**
   * Finishes a browser sign-in with what the user pasted (an address or a one-time code, sent to T3 as
   * `callbackUrl`). `interactionId` names the step the paste was for: if T3 has moved on to another one,
   * nothing reaches T3 and the session is left as it is, so the app can show the new step.
   */
  async function complete(id: string, callbackUrl?: string, interactionId?: string): Promise<ProviderAuthSession> {
    const entry = entryOf(id);
    if (isAuthFinished(entry.session.status)) return entry.session;
    const target = entry.target;
    if (!target) throw failure("This sign-in can't be completed from here.");
    if (interactionId !== undefined && (target.shape !== "instance" || target.interactionId !== interactionId)) {
      throw failure("The sign-in page changed. Check it and paste again.", 409);
    }
    const current = entry.session.step;
    // Never echo what was pasted: a one-time code or callback URL is a credential.
    const codeKind = current?.kind === "oauth" && current.callbackKind === "code";
    const pasteHint = codeKind ? "Paste the code from the sign-in page." : "Paste the address the sign-in page ended on.";
    if (callbackUrl !== undefined && (typeof callbackUrl !== "string" || callbackUrl.length > 16_384)) throw failure(pasteHint);
    if (target.shape === "instance") {
      if (entry.session.status !== "waiting" || current?.kind !== "oauth" || !current.pasteCallback) throw failure("This sign-in finishes on its own once you're done on the provider's page.", 409);
      if (!callbackUrl?.trim()) throw failure(pasteHint);
    }
    // Marked before anything reaches T3, so a failure streamed in while the call is open is covered too.
    if (codeKind) markCodeSent(entry);
    const before = entry.session;
    if (apply(id, { type: "complete" }) === before) throw failure("This sign-in isn't waiting.", 409);
    const pasted = callbackUrl?.trim() || undefined;
    try {
      return applyReply(id, await rpc.providerAuth.complete(entry.target ?? target, pasted));
    } catch (error) {
      // A one-time code can survive safeAuthMessage (short, or cut by T3), so T3's words never follow one.
      const message = (codeKind || codeSent(entry)) && !(error instanceof T3FeatureUnsupportedError) ? CODE_REJECTED : failText(error, "The sign-in didn't finish. Try again.");
      return apply(id, { type: "fail", message });
    }
  }

  async function cancel(id: string): Promise<ProviderAuthSession> {
    const entry = entryOf(id);
    if (!isAuthFinished(entry.session.status) && entry.target) await rpc.providerAuth.cancel(entry.target).catch(() => undefined);
    return apply(id, { type: "cancel" });
  }

  function listen(id: string, listener: ProviderAuthListener): () => void {
    const entry = entryOf(id);
    entry.listeners.add(listener);
    return () => { entry.listeners.delete(listener); };
  }

  return { start, respond, complete, cancel, listen, get: (id: string) => sessions.get(id)?.session ?? null, size: () => sessions.size };
}
export type ProviderAuthSessions = ReturnType<typeof createProviderAuthSessions>;
