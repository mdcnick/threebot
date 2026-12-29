// T3 Code's MCP servers (settings `mcpServers` and each project's `projectSettingsOverrides[id].mcpServers`),
// read and written for the app. Secrets are write-only: the browser sends one as `{ secret }`, it goes to T3
// as a `sensitive` value (T3 moves it to its secret store), and every answer shows it only as `{ stored }`.
// See docs/mcp.md for the T3 contract this follows.

import { BROWSER_SERVER, isOurBrowserServer } from "./bot-mcp-t3.mts";
import { McpVerifyError, verifyMcpServer as probeMcpServer, type VerifyServer, type VerifyValue } from "./mcp-verify.mts";
import { safeMcpIcon } from "../shared/mcp-icon.mts";
import { readSignInComplete, readSignInStart } from "../shared/mcp-sign-in.mts";
import { isT3Timeout } from "./t3rpc.mts";
import { updateProjectSettingsEntry } from "./t3-project-settings.mts";

/** A value as the app sees it: plain text, or a secret it can only know is there. */
export type McpValue = string | { stored: boolean };
/** A value the app sends: plain text, a new secret, or "keep the stored one". */
export type McpValueInput = string | { secret: string } | { stored: true };

export type McpServerView = {
  enabled: boolean;
  command?: string; args?: string[]; env?: Record<string, McpValue>;
  url?: string; headers?: Record<string, McpValue>; oauth?: { clientId: string; clientSecret?: McpValue };
};
export type McpServerInput = {
  enabled?: boolean;
  command?: string; args?: string[]; env?: Record<string, McpValueInput>;
  url?: string; headers?: Record<string, McpValueInput>; oauth?: { clientId: string; clientSecret?: McpValueInput };
};

// T3's settings shapes (packages/contracts/src/agentTools.ts).
type T3Variable = { name: string; value: string; sensitive?: boolean; valueRedacted?: boolean };
type T3Transport =
  | { type: "stdio"; command: string; args?: string[]; env?: T3Variable[] }
  | { type: "http"; url: string; headers?: T3Variable[]; oauth?: { clientId: string; clientSecret?: Omit<T3Variable, "name"> } };
type T3Entry = { enabled?: boolean; transport?: T3Transport };
type T3Servers = Record<string, T3Entry>;

/** How long an icons request waits for each T3 answer (its icons, its settings): a list's icons are never worth more. */
const T3_ICONS_WAIT = 4000;

/**
 * A thread ID or provider thread ID as T3 Code hands it out: an opaque string, which current T3 Code
 * percent-encodes (`Codex:%3Athread%3A01H…`). T3 takes those as they are, so this does too.
 */
const THREAD_ID_CHARS = /^(?:[\w:.-]|%[0-9A-Fa-f]{2})+$/;
const isThreadId = (value: string) => value.length <= 256 && THREAD_ID_CHARS.test(value);
/** `work`, or undefined once `ms` pass (its timer never keeps the process up). */
const within = <T,>(work: Promise<T>, ms: number): Promise<T | undefined> => {
  // The timer holds the process open for as long as anything waits on it, and goes once the work answers.
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([work, new Promise<undefined>((resolve) => { timer = setTimeout(resolve, ms, undefined); })]).finally(() => clearTimeout(timer));
};

const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });

/** Expected T3 refusals need an action, not a bad-gateway response that a proxy can replace. */
function signInFailure(error: unknown, step: "start" | "complete") {
  const message = (error as Error)?.message;
  if (isT3Timeout(error) || message === "T3 timed out") return failure("T3 Code didn't answer in time.", 504);
  try {
    const parsed = JSON.parse(message);
    const detail = parsed?._tag === "ProviderMcpSignInError" && parsed.detail;
    // Keep T3's instructions, never an exception, callback address or credential.
    if (typeof detail === "string" && detail.length > 0 && detail.length <= 400 && !/[\r\n]|:\/\/|[?&=]|\bBearer\s/i.test(detail)) {
      if (detail.startsWith("The agent session has ended")) return failure(detail, 409);
      if (/^Start the sign-in .* again\.|\. Start again\.$/.test(detail)) return failure(detail, 410);
      return failure(detail, 422);
    }
  } catch { /* An untyped RPC error can contain the request. */ }
  return failure(step === "start" ? "Couldn't start the sign-in." : "Couldn't finish the sign-in.", 502);
}

/** T3's rule for a server name: every provider accepts it as a key and tool prefix. */
export function validServerName(name: string) {
  return /^[a-z][a-z0-9_-]{0,47}$/.test(name) && name !== "t3-code" && name !== "t3-code-direct";
}
function checkName(name: string) {
  if (name === "t3-code" || name === "t3-code-direct") throw failure(`"${name}" is reserved for T3 Code.`);
  if (!validServerName(name)) throw failure("Use lowercase letters, digits, - and _, starting with a letter (up to 48).");
}
const PROJECT_ID = /^[\w:.-]{1,256}$/;
function parseProjectId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !PROJECT_ID.test(value)) throw failure("Invalid project.");
  return value;
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

const isSecret = (variable: Omit<T3Variable, "name">) => variable.sensitive === true || variable.valueRedacted === true;
const viewValue = (variable: Omit<T3Variable, "name">): McpValue =>
  isSecret(variable) ? { stored: variable.valueRedacted === true || variable.value !== "" } : variable.value;
const viewValues = (variables: T3Variable[] = []) => Object.fromEntries(variables.map((variable) => [variable.name, viewValue(variable)]));

/** One server as the app shows it, the same shape T3's `t3_mcp_servers_read` gives. Never carries a secret. */
export function viewServer({ enabled = true, transport }: T3Entry): McpServerView {
  if (!transport) return { enabled };
  if (transport.type === "stdio") return { enabled, command: transport.command, args: [...(transport.args ?? [])], env: viewValues(transport.env) };
  return {
    enabled, url: transport.url, headers: viewValues(transport.headers),
    // A client secret is a secret even when it was typed into settings.json as plain text.
    ...(transport.oauth ? { oauth: { clientId: transport.oauth.clientId, ...(transport.oauth.clientSecret ? { clientSecret: { stored: transport.oauth.clientSecret.valueRedacted === true || transport.oauth.clientSecret.value !== "" } } : {}) } } : {}),
  };
}
export const viewServers = (servers: T3Servers = {}) => Object.fromEntries(Object.entries(servers).map(([name, entry]) => [name, viewServer(entry)]));

// A value typed into another machine's settings.json in plain text can still be a key. One whose name says it's a
// credential is shown as stored, unless it only names an environment variable (`${GITHUB_TOKEN}`).
const CREDENTIAL_NAME = /auth|token|key|secret|passw|cookie|session|credential|bearer/i;

/** Not a URL even with `http://` in front, so T3 refuses it before an agent sees it. */
const UNPARSEABLE_ADDRESS = "http://[";

/** A linked machine's answer from `t3_mcp_servers_read`, re-checked so nothing but `{ stored }` passes for a secret. */
export function sanitizeView(servers: unknown): Record<string, McpServerView> {
  const values = (record: unknown) => Object.fromEntries(Object.entries(record && typeof record === "object" ? record : {})
    .map(([name, value]) => [name, typeof value === "string" && (!CREDENTIAL_NAME.test(name) || !value || /^\$\{[^}]+\}$/.test(value.trim()))
      ? value
      : { stored: typeof value === "string" ? true : Boolean((value as { stored?: unknown })?.stored) }]));
  return Object.fromEntries(Object.entries(servers && typeof servers === "object" ? servers : {}).filter(([name]) => validServerName(name)).map(([name, raw]) => {
    const server = (raw ?? {}) as Record<string, any>;
    const view: McpServerView = { enabled: server.enabled !== false };
    if (typeof server.command === "string") Object.assign(view, { command: server.command, args: Array.isArray(server.args) ? server.args.map(String) : [], env: values(server.env) });
    else if (typeof server.url === "string") {
      Object.assign(view, { url: server.url, headers: values(server.headers) });
      if (typeof server.oauth?.clientId === "string") view.oauth = { clientId: server.oauth.clientId, ...(server.oauth.clientSecret !== undefined ? { clientSecret: { stored: typeof server.oauth.clientSecret === "string" ? server.oauth.clientSecret !== "" : Boolean(server.oauth.clientSecret?.stored) } } : {}) };
    }
    return [name, view];
  }));
}

/** T3's word on its own sign-in to a server for the Labs MCP Gateway (`McpGatewayServer.signIn`). */
export type GatewaySignIn = "signed-in" | "signed-out" | "no-sign-in" | "unreachable";
/** One server as T3's gateway lists it, with only the fields the app uses. `icon` is a checked image data URL. */
export type GatewayServerView = { name: string; signIn: GatewaySignIn; unavailable?: string; icon?: string };
const GATEWAY_SIGN_IN = new Set<unknown>(["signed-in", "signed-out", "no-sign-in", "unreachable"]);

/**
 * A `mcpGateway.servers` entry as the app gets it. T3's `signIn` stands; an older listing's `signedIn` /
 * `signedInAt` / `signInRequired` maps onto it. An icon that isn't an image data URL is dropped here, before
 * any browser sees it.
 */
export function viewGatewayServer(raw: unknown): GatewayServerView | null {
  if (!isRecord(raw) || typeof raw.name !== "string" || !validServerName(raw.name)) return null;
  const signIn: GatewaySignIn = GATEWAY_SIGN_IN.has(raw.signIn) ? raw.signIn as GatewaySignIn
    : raw.signedIn === true || (typeof raw.signedInAt === "string" && raw.signedInAt !== "") ? "signed-in"
    : raw.signInRequired === false ? "no-sign-in" : "signed-out";
  const icon = safeMcpIcon(raw.icon);
  return {
    name: raw.name, signIn,
    ...(typeof raw.unavailable === "string" && /^[a-z-]{1,32}$/.test(raw.unavailable) ? { unavailable: raw.unavailable } : {}),
    ...(icon ? { icon } : {}),
  };
}

/** `mcpGateway.serverIcons`' answer, keeping only valid names with image data URLs. */
export function viewServerIcons(raw: unknown): Record<string, string> {
  const icons = isRecord(raw) && isRecord(raw.icons) ? raw.icons : {};
  return Object.fromEntries(Object.entries(icons).flatMap(([name, value]) => {
    const icon = validServerName(name) ? safeMcpIcon(value) : undefined;
    return icon ? [[name, icon]] : [];
  }));
}

/** Every secret an input carries, so an error that echoes one can be cleaned. */
export function secretsIn(input: McpServerInput | null | undefined): string[] {
  const all = [...Object.values(input?.env ?? {}), ...Object.values(input?.headers ?? {}), ...(input?.oauth?.clientSecret !== undefined ? [input.oauth.clientSecret] : [])];
  return all.flatMap((value) => (typeof value === "string" ? (value && value === input?.oauth?.clientSecret ? [value] : []) : value && typeof value === "object" && "secret" in value && value.secret ? [value.secret] : []));
}

function toVariable(name: string, value: McpValueInput, stored: Set<string>): T3Variable {
  if (typeof value === "string") return { name, value, sensitive: false };
  if (value && typeof value === "object" && "secret" in value && typeof value.secret === "string" && value.secret) return { name, value: value.secret, sensitive: true };
  if (value && typeof value === "object" && "stored" in value && value.stored === true) {
    if (!stored.has(name)) throw failure(`No secret is stored for ${name}. Enter it again.`);
    return { name, value: "", sensitive: true, valueRedacted: true };
  }
  throw failure(`${name} needs a value.`);
}

/** The T3 settings entry for an input, checked as T3 checks it. `existing` says which secrets are stored. */
export function toT3Entry(input: McpServerInput, existing?: T3Entry): T3Entry {
  if (!isRecord(input)) throw failure("Give the server's command or URL.");
  if (input.args !== undefined && (!Array.isArray(input.args) || input.args.some((arg) => typeof arg !== "string"))) throw failure("Arguments must be a list of text.");
  for (const field of ["env", "headers"] as const) if (input[field] !== undefined && !isRecord(input[field])) throw failure(`${field === "env" ? "Environment variables" : "Headers"} must be name and value pairs.`);
  const command = typeof input.command === "string" ? input.command.trim() : "";
  const url = typeof input.url === "string" ? input.url.trim() : "";
  if (Boolean(command) === Boolean(url)) throw failure("Give either a command or a URL.");
  if (command && (input.headers || input.oauth)) throw failure("Headers and OAuth go with a URL.");
  if (url && (input.args || input.env)) throw failure("Arguments and environment variables go with a command.");
  if (url && !/^https?:\/\//i.test(url)) throw failure("The URL must start with http:// or https://.");
  const old = existing?.transport;
  const sameKind = old && (old.type === "stdio") === Boolean(command);
  const oldVariables = !sameKind ? [] : old.type === "stdio" ? old.env ?? [] : old.headers ?? [];
  const stored = new Set(oldVariables.filter((variable) => isSecret(variable) && (variable.valueRedacted || variable.value)).map((variable) => variable.name));
  const variables = Object.entries((command ? input.env : input.headers) ?? {}).map(([name, value]) => {
    if (!name.trim()) throw failure("A variable or header needs a name.");
    return toVariable(name.trim(), value, stored);
  });
  const enabled = input.enabled !== false;
  if (command) return { enabled, transport: { type: "stdio", command, args: [...(input.args ?? [])], env: variables } };
  let oauth;
  if (input.oauth) {
    const clientId = String(input.oauth.clientId ?? "").trim();
    if (!clientId) throw failure("The OAuth client needs its client ID.");
    const oldSecret = sameKind && old.type === "http" ? old.oauth?.clientSecret : undefined;
    // Typed plain, a client secret still goes to the secret store.
    const given = typeof input.oauth.clientSecret === "string" ? (input.oauth.clientSecret ? { secret: input.oauth.clientSecret } : undefined) : input.oauth.clientSecret;
    const secret = given === undefined ? undefined
      : toVariable("clientSecret", given, new Set(oldSecret && isSecret(oldSecret) && (oldSecret.valueRedacted || oldSecret.value) ? ["clientSecret"] : []));
    oauth = { clientId, ...(secret ? { clientSecret: { value: secret.value, sensitive: secret.sensitive, ...(secret.valueRedacted ? { valueRedacted: true } : {}) } } : {}) };
  }
  return { enabled, transport: { type: "http", url, headers: variables, ...(oauth ? { oauth } : {}) } };
}

type Rpc = (tag: string, payload: object) => Promise<any>;
type McpTool = (tool: string, args: Record<string, unknown>) => Promise<any>;

/** A T3 failure as the app may show it: T3's own message, with any secret the request carried taken out. */
function cleanError(error: unknown, secrets: string[], fallback: string) {
  // With a secret in the request, nothing T3 said is shown: it could repeat the secret in some other encoding.
  if (secrets.length) return failure(`${fallback}.`, 502);
  let message = String((error as Error)?.message ?? "");
  if (message.startsWith("defect:")) return failure(`${fallback}.`, 502);
  try { const parsed = JSON.parse(message); message = String(parsed?.message ?? parsed?.detail ?? ""); } catch { /* T3's text as it came */ }
  return failure(message && message.length < 400 ? `${fallback}: ${message}` : `${fallback}.`, 502);
}

/** A T3 transport as the verifier takes it. A redacted secret stays `{ stored }`, never a value. */
function verifyTransport(transport: T3Transport): VerifyServer {
  const values = (variables: T3Variable[] = []) => Object.fromEntries(variables.map((variable): [string, VerifyValue] => [variable.name,
    isSecret(variable) ? (variable.valueRedacted || !variable.value ? { stored: true } : { secret: variable.value }) : variable.value]));
  if (transport.type === "stdio") return { command: transport.command, args: [...(transport.args ?? [])], env: values(transport.env) };
  return { url: transport.url, headers: values(transport.headers) };
}

/** Each HTTP server's address by name: the environment's, then each project's own under names not taken. */
function httpAddresses(settings: any): Record<string, string> {
  const found: Record<string, string> = {};
  const add = (servers: unknown) => {
    for (const [name, entry] of Object.entries(isRecord(servers) ? servers : {})) {
      const transport = (entry as T3Entry | undefined)?.transport;
      if (validServerName(name) && !Object.hasOwn(found, name) && transport?.type === "http" && typeof transport.url === "string") found[name] = transport.url;
    }
  };
  add(settings?.mcpServers);
  for (const entry of Object.values(isRecord(settings?.projectSettingsOverrides) ? settings.projectSettingsOverrides : {})) add((entry as any)?.mcpServers);
  return found;
}

export function createMcpServers({ rpc, envRpc, mcpTool, directMachines, resolveIcons }: {
  rpc: Rpc;
  /** Icons for servers T3 shows none for (mcp-icons.mts), by name from `{ name: address }`. */
  resolveIcons?: (servers: Record<string, string>) => Promise<Record<string, string>>;
  /** Optional multi-environment RPC router (EnvironmentPool.call) so MCP settings & Labs MCP Gateway work on any paired machine. */
  envRpc?: (environmentId: string | null | undefined, tag: string, payload: object) => Promise<any>;
  mcpTool: McpTool;
  directMachines?: () => Promise<Array<{ environmentId: string; label: string; local: boolean; route: string; status: string }>>;
}) {
  const callRpc = async (environmentId: string | null | undefined, tag: string, payload: object) => {
    if (!environmentId || environmentId === "local") return rpc(tag, payload);
    if (!envRpc) throw failure("That machine isn't connected.", 503);
    return envRpc(environmentId, tag, payload);
  };

  async function signInStep(environmentId: string | null | undefined, method: "provider.mcpSignIn" | "mcpGateway.signIn", step: "start" | "complete", payload: object) {
    try {
      const result = await callRpc(environmentId, `${method}.${step}`, payload);
      return step === "start" ? readSignInStart(result) : readSignInComplete(result);
    } catch (error) {
      // The environment router can reject a missing or disconnected pairing before the RPC runs.
      const status = (error as { status?: number })?.status;
      if (environmentId && environmentId !== "local" && (status === 403 || status === 503)) {
        throw failure("Check the connection to this machine in Settings → Machines.", 503);
      }
      throw signInFailure(error, step);
    }
  }

  async function settings(environmentId?: string | null) {
    const value = await callRpc(environmentId, "server.getSettings", {}).catch(() => null) ?? (await callRpc(environmentId, "server.getConfig", {}).catch(() => null))?.settings;
    if (!value) throw failure("T3 Code didn't answer. Try again in a moment.", 503);
    return value;
  }
  // T3 Code before MCP server settings (late 2026) has no `mcpServers`; the app then shows nothing to manage.
  const supported = (value: any) => Boolean(value && typeof value.mcpServers === "object" && value.mcpServers);

/** The servers Threebot writes for each Bot itself: its own `bot` tools, and Executor's hosted apps (shown as Apps, never as an editable MCP row). */
const isInternalBotMcp = (name: string, entry: T3Entry | undefined) =>
  (name === "bot" && entry?.transport?.type === "http" && typeof entry.transport.url === "string" && entry.transport.url.endsWith("/mcp/bot"))
  || (name === "executor" && entry?.transport?.type === "http")
  || (name === BROWSER_SERVER && isOurBrowserServer(entry));
const viewProjectServers = (servers: T3Servers = {}) =>
  viewServers(Object.fromEntries(Object.entries(servers).filter(([name, entry]) => !isInternalBotMcp(name, entry))));

  async function list(environmentId?: string | null) {
    const value = await settings(environmentId);
    if (!supported(value)) return { supported: false, servers: {}, projects: {}, icons: {} };
    const projects = Object.fromEntries(Object.entries(value.projectSettingsOverrides ?? {})
      .flatMap(([id, entry]: [string, any]) => {
        const filtered = entry?.mcpServers ? viewProjectServers(entry.mcpServers) : {};
        return Object.keys(filtered).length ? [[id, filtered]] : [];
      }));
    const gateway = await gatewayServers(environmentId).catch(() => null);
    // The gateway's list carries each server's icon whether or not its Labs setting is on.
    const icons = Object.fromEntries((gateway?.servers ?? []).flatMap((server) => (server.icon ? [[server.name, server.icon]] : [])));
    return { supported: true, servers: viewServers(value.mcpServers), projects, icons, ...(gateway?.supported ? { gateway } : {}) };
  }

  // Writes read, change and send back whole entries, so one at a time keeps two saves from undoing each other.
  let writing: Promise<unknown> = Promise.resolve();
  const serial = <T,>(work: () => Promise<T>): Promise<T> => { const next = writing.then(work, work); writing = next.catch(() => {}); return next; };
  const own = (record: any, name: string): any => (isRecord(record) && Object.hasOwn(record, name) ? record[name] : undefined);

  const save = (name: string, input: McpServerInput | null, environmentId?: string | null) => serial(async () => {
    checkName(name);
    const value = await settings(environmentId);
    if (!supported(value)) throw failure("This T3 Code can't manage MCP servers. Update T3 Code first.", 409);
    const entry = input === null ? null : toT3Entry(input, own(value.mcpServers, name));
    let saved;
    try { saved = await callRpc(environmentId, "server.updateSettings", { patch: { mcpServers: { [name]: entry } } }); }
    catch (error) { throw cleanError(error, secretsIn(input), `T3 Code didn't save ${name}`); }
    return { supported: true, servers: viewServers(saved?.mcpServers ?? {}) };
  });

  /**
   * Check a proposed entry without saving it. A disabled server needs no handshake. The answer
   * never carries a secret; `auth-required` is a reachable HTTP server that needs its sign-in.
   */
  const verify = async (name: string, input: McpServerInput, projectId?: string, environmentId?: string | null) => {
    checkName(name);
    if (!isRecord(input)) throw failure("Give the server's command or URL.");
    if (projectId !== undefined && !/^[\w:.-]{1,256}$/.test(projectId)) throw failure("Invalid project.");
    const value = await settings(environmentId);
    if (!supported(value)) throw failure("This T3 Code can't manage MCP servers. Update T3 Code first.", 409);
    // Switching a server off is not a connection change: nothing to start.
    if (input.enabled === false && input.command === undefined && input.url === undefined) return { supported: true, skipped: true, status: "skipped" as const, transport: "none" as const, toolCount: 0 };
    // The handshake runs here, so a server for another machine (its own commands, its own network) isn't checked from this one.
    if (environmentId && environmentId !== "local" && !(await directMachines?.().catch(() => []))?.some((m) => m.environmentId === environmentId && m.local)) {
      toT3Entry(input, own(projectId ? own(value.projectSettingsOverrides, projectId)?.mcpServers : value.mcpServers, name));
      return { supported: true, skipped: true, status: "skipped" as const, transport: "none" as const, toolCount: 0, message: "This server runs on another machine, so it wasn't checked from here." };
    }
    const current = projectId ? own(value.projectSettingsOverrides, projectId)?.mcpServers : value.mcpServers;
    const entry = toT3Entry(input, own(current, name));
    if (entry.enabled === false) return { supported: true, skipped: true, status: "skipped" as const, transport: "none" as const, toolCount: 0 };
    try {
      const report = await probeMcpServer(verifyTransport(entry.transport!));
      return { supported: true, skipped: false, ...report };
    } catch (error) {
      if (error instanceof McpVerifyError) throw failure(error.message, error.status);
      throw failure("Couldn't verify the server.", 502);
    }
  };

  /** A project's entry: its own server (`command`/`url`), only `{ enabled }` to switch the environment's, or null to inherit. */
  const saveProject = (projectId: string, name: string, input: McpServerInput | null, environmentId?: string | null) => serial(async () => {
    checkName(name);
    if (!/^[\w:.-]{1,256}$/.test(projectId)) throw failure("Invalid project.");
    // Read and write in one turn for this machine's project, shared with the Bot's own servers and its skill switches.
    const result = await updateProjectSettingsEntry({
      call: (environment, tag, payload) => callRpc(environment, tag, payload),
      environmentId,
      projectId,
      writeFailure: (error) => cleanError(error, secretsIn(input), `T3 Code didn't save ${name}`),
      change: (value, current) => {
        if (!value) throw failure("T3 Code didn't answer. Try again in a moment.", 503);
        if (!supported(value)) throw failure("This T3 Code can't manage MCP servers. Update T3 Code first.", 409);
        let entry: T3Entry | null = null;
        if (input && (input.command !== undefined || input.url !== undefined)) entry = toT3Entry(input, own(current.mcpServers, name));
        else if (input) {
          if (input.args !== undefined || input.env !== undefined || input.headers !== undefined || input.oauth !== undefined) throw failure("Give a command or URL, or only enabled to switch the global server.");
          if (!own(value.mcpServers, name)) throw failure("There's no server by that name to switch.");
          entry = { enabled: input.enabled !== false };
        }
        const servers = { ...(current.mcpServers ?? {}) };
        if (entry) servers[name] = entry; else delete servers[name];
        // T3 replaces a project's whole entry, so the rest of it goes back as read (secrets stay redacted, which keeps them).
        return { write: true, entry: { ...current, mcpServers: servers } };
      },
    });
    return { supported: true, servers: viewProjectServers(result.saved?.projectSettingsOverrides?.[projectId]?.mcpServers ?? {}) };
  });

  /** What a project's (or thread's) sessions get. Null when this T3 Code can't say (`tools.list` is newer). */
  async function effective(target: { projectId?: string; threadId?: string }, environmentId?: string | null) {
    try {
      const value = await callRpc(environmentId, "tools.list", target);
      return Array.isArray(value?.mcpServers) ? value.mcpServers.map((server: any) => ({
        name: String(server.name), summary: String(server.summary ?? ""), definedBy: server.definedBy === "project" ? "project" : "settings",
        settingsEnabled: server.settingsEnabled !== false, enabled: server.enabled !== false,
      })) : null;
    } catch { return null; }
  }

  /** Read T3 Code's Labs MCP Gateway server sign-in states and icons (`mcpGateway.servers`). */
  async function gatewayServers(
    environmentId?: string | null,
    projectId?: string,
  ): Promise<{ supported: boolean; enabled?: boolean; projectId?: string; servers: GatewayServerView[] }> {
    const project = parseProjectId(projectId);
    try {
      const value = await callRpc(environmentId, "mcpGateway.servers", project !== undefined ? { projectId: project } : {});
      const list: unknown[] | null = Array.isArray(value?.servers) ? value.servers : Array.isArray(value) ? value : null;
      if (!list) return { supported: false, servers: [] };
      // An older T3 ignores `projectId` and lists the environment's servers; only show project rows when T3 names it.
      if (project !== undefined && value?.projectId !== project) return { supported: false, servers: [] };
      const servers = list.flatMap((entry) => viewGatewayServer(entry) ?? []);
      return {
        supported: true,
        ...(typeof value?.enabled === "boolean" ? { enabled: value.enabled } : {}),
        ...(project !== undefined ? { projectId: project } : {}),
        servers,
      };
    } catch {
      return { supported: false, servers: [] };
    }
  }

  /**
   * Each server's icon by name: T3's (`mcpGateway.serverIcons`, without the sign-in checks the gateway's list
   * makes), else one the gateway finds from the server's address. Its own request, so a list never waits on it.
   */
  async function icons(environmentId?: string | null): Promise<{ icons: Record<string, string> }> {
    const [fromT3, value] = await Promise.all([
      // T3 looks each server up the first time (seconds each): one that takes longer still caches them for the next ask.
      within(callRpc(environmentId, "mcpGateway.serverIcons", {}), T3_ICONS_WAIT).then(viewServerIcons, () => ({} as Record<string, string>)),
      within(settings(environmentId), T3_ICONS_WAIT).catch(() => null),
    ]);
    // T3's icon stands; the gateway looks up only the servers T3 found none for.
    const missing = Object.fromEntries(Object.entries(httpAddresses(value)).filter(([name]) => !fromT3[name]));
    const local = resolveIcons && Object.keys(missing).length ? await resolveIcons(missing).catch(() => ({})) : {};
    return { icons: { ...viewServerIcons({ icons: local }), ...fromT3 } };
  }

  /** Sign in or out of an HTTP MCP server centrally through T3 Code's Labs MCP Gateway. */
  async function gatewaySignIn(step: "start" | "complete" | "signOut", input: { name?: unknown; projectId?: unknown; callbackUrl?: unknown; environmentId?: string | null }) {
    const serverName = String(input?.name ?? "");
    checkName(serverName);
    const projectId = parseProjectId(input?.projectId);
    const envId = input?.environmentId;
    // T3 names the server `server` (McpGatewayServerInput); `name` stays for a T3 Code from before that.
    const target = { server: serverName, name: serverName, ...(projectId !== undefined ? { projectId } : {}) };
    if (step === "start") return signInStep(envId, "mcpGateway.signIn", step, target);
    if (step === "complete") {
      const callbackUrl = String(input?.callbackUrl ?? "").trim();
      if (!callbackUrl || callbackUrl.length > 16_384) throw failure("Paste the address the sign-in page ended on.");
      return signInStep(envId, "mcpGateway.signIn", step, { ...target, callbackUrl });
    }
    await callRpc(envId, "mcpGateway.signOut", target);
    return { signedOut: true };
  }

  /**
   * Read another machine's MCP servers: prefers direct T3 RPC when paired (writable: true),
   * falling back to T3's forwarded `t3_mcp_servers_read` tool (read-only).
   */
  async function linked(environmentId: string, projectId?: string) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(environmentId)) throw failure("Invalid machine.");
    if (envRpc) {
      const direct = await list(environmentId).catch(() => null);
      if (direct?.supported) {
        return {
          supported: true,
          writable: true,
          servers: projectId ? (direct.projects[projectId] ?? {}) : direct.servers,
          projects: direct.projects,
          icons: direct.icons,
          gateway: direct.gateway ?? null,
        };
      }
    }
    try {
      const value = await mcpTool("t3_mcp_servers_read", { environmentId, ...(projectId ? { projectId } : {}) });
      return { supported: true, servers: sanitizeView(value?.servers) };
    } catch (error) {
      const message = String((error as Error)?.message ?? "");
      if (/unknown tool|unavailable in local fixture/i.test(message)) return { supported: false, servers: {} };
      throw failure(message || "That machine didn't answer.", 502);
    }
  }

  /**
   * Sync global MCP server definitions from `sourceEnvironmentId` (default local) to all online
   * directly paired machines via each machine's `server.updateSettings`. Preserves existing stored
   * secrets on target machines; flags servers whose secrets must be entered on a target.
   */
  async function syncToFleet(input: { names?: string[]; sourceEnvironmentId?: string | null; targetEnvironmentIds?: string[] } = {}) {
    if (!envRpc || !directMachines) throw failure("Multi-machine MCP sync is not configured.", 409);
    const source = await settings(input.sourceEnvironmentId);
    if (!supported(source)) throw failure("The source T3 Code can't manage MCP servers.", 409);
    const allSource = (source.mcpServers ?? {}) as T3Servers;
    const selectedNames = (Array.isArray(input.names) && input.names.length ? input.names : Object.keys(allSource))
      .filter((n) => validServerName(n) && Object.hasOwn(allSource, n));
    const fleet = (await directMachines()).filter((m) =>
      m.status === "online"
      && (m.route === "direct" || m.route === "local")
      && m.environmentId !== (input.sourceEnvironmentId ?? "local")
      && !( (!input.sourceEnvironmentId || input.sourceEnvironmentId === "local") && m.local )
      && (!input.targetEnvironmentIds?.length || input.targetEnvironmentIds.includes(m.environmentId)),
    );
    const results: Array<{ environmentId: string; label: string; synced: string[]; needsSecrets: string[]; error?: string }> = [];
    for (const target of fleet) {
      try {
        const targetSettings = await settings(target.environmentId);
        if (!supported(targetSettings)) {
          results.push({ environmentId: target.environmentId, label: target.label, synced: [], needsSecrets: [], error: "T3 Code on this machine can't manage MCP servers." });
          continue;
        }
        const targetExisting = (targetSettings.mcpServers ?? {}) as T3Servers;
        const patch: Record<string, T3Entry> = {};
        const synced: string[] = [];
        const needsSecrets: string[] = [];
        for (const name of selectedNames) {
          const srcEntry = allSource[name];
          if (!srcEntry?.transport) continue;
          const prevTarget = own(targetExisting, name) as T3Entry | undefined;
          const prevVars = prevTarget?.transport?.type === srcEntry.transport.type
            ? (prevTarget.transport.type === "stdio" ? prevTarget.transport.env ?? [] : prevTarget.transport.headers ?? [])
            : [];
          const prevStored = new Set(prevVars.filter((v) => isSecret(v) && (v.valueRedacted || v.value)).map((v) => v.name));
          let missingSecret = false;
          const mapVars = (vars: T3Variable[] = []): T3Variable[] => vars.flatMap((v): T3Variable[] => {
            if (!isSecret(v)) return [{ name: v.name, value: v.value, sensitive: false }];
            if (prevStored.has(v.name)) return [{ name: v.name, value: "", sensitive: true, valueRedacted: true }];
            missingSecret = true;
            return [];
          });
          if (srcEntry.transport.type === "stdio") {
            patch[name] = { enabled: srcEntry.enabled !== false, transport: { type: "stdio", command: srcEntry.transport.command, args: [...(srcEntry.transport.args ?? [])], env: mapVars(srcEntry.transport.env) } };
          } else {
            const prevOauthSecret = prevTarget?.transport?.type === "http" ? prevTarget.transport.oauth?.clientSecret : undefined;
            let oauth: { clientId: string; clientSecret?: Omit<T3Variable, "name"> } | undefined;
            if (srcEntry.transport.oauth) {
              if (srcEntry.transport.oauth.clientSecret && prevOauthSecret && isSecret(prevOauthSecret)) {
                oauth = { clientId: srcEntry.transport.oauth.clientId, clientSecret: { value: "", sensitive: true, valueRedacted: true } };
              } else {
                if (srcEntry.transport.oauth.clientSecret) missingSecret = true;
                oauth = { clientId: srcEntry.transport.oauth.clientId };
              }
            }
            patch[name] = { enabled: srcEntry.enabled !== false, transport: { type: "http", url: srcEntry.transport.url, headers: mapVars(srcEntry.transport.headers), ...(oauth ? { oauth } : {}) } };
          }
          synced.push(name);
          if (missingSecret) needsSecrets.push(name);
        }
        if (synced.length) {
          await callRpc(target.environmentId, "server.updateSettings", { patch: { mcpServers: patch } });
        }
        results.push({ environmentId: target.environmentId, label: target.label, synced, needsSecrets });
      } catch (error) {
        results.push({ environmentId: target.environmentId, label: target.label, synced: [], needsSecrets: [], error: String((error as Error)?.message ?? "Sync failed") });
      }
    }
    return { results };
  }

  /**
   * T3's sign-in for an MCP server one of a thread's agent sessions asked about (Claude and Codex).
   * `check` asks whether the agent already finished it on its own callback page (a browser on the
   * agent's machine): T3's complete returns at once when it has, and otherwise refuses an address
   * that doesn't parse before it reaches the agent, so the check never disturbs a sign-in.
   */
  async function signIn(step: "start" | "complete" | "check", input: { threadId?: unknown; providerThreadId?: unknown; server?: unknown; callbackUrl?: unknown; environmentId?: string | null }) {
    const threadId = String(input?.threadId ?? ""), providerThreadId = String(input?.providerThreadId ?? ""), server = String(input?.server ?? "");
    if (!isThreadId(threadId) || !isThreadId(providerThreadId) || !server || server.length > 256) throw failure("Invalid sign-in.");
    const envId = input?.environmentId;
    const payload: Record<string, string> = { threadId, providerThreadId, server };
    if (step === "complete") {
      const callbackUrl = String(input?.callbackUrl ?? "").trim();
      if (!callbackUrl || callbackUrl.length > 16_384) throw failure("Paste the address the sign-in page ended on.");
      payload.callbackUrl = callbackUrl;
    }
    if (step === "check") {
      try {
        const result = await callRpc(envId, "provider.mcpSignIn.complete", { ...payload, callbackUrl: UNPARSEABLE_ADDRESS });
        return { signedIn: true, ...readSignInComplete(result) };
      } catch { return { signedIn: false, signedInAt: null }; }
    }
    return signInStep(envId, "provider.mcpSignIn", step, payload);
  }

  return { list, save, saveProject, verify, effective, linked, signIn, gatewayServers, icons, gatewaySignIn, syncToFleet };
}
export type McpServers = ReturnType<typeof createMcpServers>;
