// Reads 1Password vaults through 1Password's own `op` CLI (opt-in, read-only).
//
// The service-account token reaches the child process through its environment only: never argv,
// never process.env, never a returned message or a log line. Every call is bounded (timeout and
// maxBuffer) and started with an argument array, never a shell.
import { execFile, type ExecFileException } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

/** Where to get the CLI when `op` isn't installed. */
export const ONEPASSWORD_CLI_URL = "https://developer.1password.com/docs/cli/get-started/";

const OP_TIMEOUT_MS = 20_000;
/** The whole pull, so a big vault can't hold the single-flight lock for an hour of 20 s calls. */
const PULL_DEADLINE_MS = 120_000;
const OP_MAX_BUFFER = 16 << 20;
/** Vault and item ids are opaque 1Password ids; nothing else is ever handed to the CLI. */
const ID_RE = /^[\w-]{1,64}$/;
/** A pull reads one item at a time, so a vault this big would spend the service account's read limit. */
const MAX_PULL_ITEMS = 500;
/** The categories a pull maps into Vault logins; anything else is counted and skipped. */
const IMPORTED_CATEGORIES = new Set(["LOGIN", "PASSWORD", "API_CREDENTIAL"]);

export interface OnePasswordVault { id: string; name: string }
export interface PulledLogin {
  type: "login"; title: string; websites: string[]; username: string; password?: string; hints: string; botCanRead: false;
  /** The item this came from, so a re-pull updates it and two items on one host stay apart. */
  source: { provider: "1password"; vaultId: string; itemId: string };
}
/** What a pull read: the logins to import, and how many items it left alone. */
export interface PullResult { items: PulledLogin[]; ignored: number }

export interface OpOptions {
  token: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
}

function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key ? env[key] : undefined;
}

/**
 * Whether a value can be handed to the CLI as a vault or item id. A leading "-" would read as an
 * option, and on Windows a `%NAME%` or `&` reaching a `.cmd` shim would be expanded by cmd.exe.
 */
export function isOpaqueId(value: unknown): value is string {
  return typeof value === "string" && ID_RE.test(value) && !value.startsWith("-");
}

/**
 * The `op` binary: `op.exe` or a package shim on Windows, `op` everywhere else. Only absolute
 * PATH entries count, and only a regular file, so a relative entry or a folder can never be the
 * thing that receives the token.
 */
export function findOp(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const names = platform === "win32" ? ["op.exe", "op.cmd", "op.bat", "op"] : ["op"];
  for (const entry of (envValue(env, "PATH") ?? "").split(path.delimiter)) {
    const dir = entry.trim().replace(/^"|"$/g, "");
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        if (!statSync(file).isFile()) continue;
        if (platform !== "win32") accessSync(file, constants.X_OK);
        return file;
      } catch {
        // A folder this process can't read is the same as a missing one.
      }
    }
  }
  return null;
}

/** The command processor, by an absolute path: a bare "cmd.exe" would be found through PATH. */
export function cmdShell(env: NodeJS.ProcessEnv = process.env): string {
  const comspec = envValue(env, "ComSpec");
  if (comspec && path.isAbsolute(comspec)) return comspec;
  const systemRoot = envValue(env, "SystemRoot") || envValue(env, "windir");
  const found = systemRoot ? path.join(systemRoot, "System32", "cmd.exe") : "";
  try {
    if (found && statSync(found).isFile()) return found;
  } catch {
    // Fall through to the name; cmd.exe is the one thing Windows always has on PATH.
  }
  return "cmd.exe";
}

/** Windows starts .cmd/.bat shims only through cmd.exe; the arguments stay a quoted array, never a shell string. */
export function opCommand(bin: string, args: string[], platform: NodeJS.Platform = process.platform): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(bin)) {
    const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
    // cmd.exe strips the outer pair it sees when the line starts with a quote, so the line carries one.
    return {
      command: cmdShell(),
      args: ["/d", "/s", "/c", `"${[bin, ...args].map(quote).join(" ")}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command: bin, args };
}

function notInstalled(): Error {
  return httpError(503, `1Password CLI (op) isn't installed on this machine, or isn't on PATH. Install it from ${ONEPASSWORD_CLI_URL}, then try again.`);
}

/**
 * Our own message for a failed call. `stderr` is only ever classified, never forwarded: it is the
 * CLI's text about a credential, and only three fixed messages come out of it.
 */
function opFailure(error: ExecFileException, stderr: string): Error {
  const code = (error as NodeJS.ErrnoException).code as string | number | undefined;
  if (code === "ENOENT") return notInstalled();
  if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return httpError(502, "That vault returned more data than one pull reads. Try pulling a smaller vault.");
  }
  if (error.killed || error.signal) {
    return httpError(504, "1Password CLI didn't answer in time. Try again, or pull a smaller vault.");
  }
  const said = `${stderr} ${error.stderr ?? ""}`;
  if (/\b401\b|unauthori[sz]ed|invalid (?:service )?(?:account )?token|token (?:is )?(?:invalid|expired|revoked)/i.test(said)) {
    return httpError(400, "1Password rejected this service-account token. Check it in 1Password (it may have expired or been revoked), then paste a current one.");
  }
  if (/\b429\b|rate.?limit|too many requests|read limit/i.test(said)) {
    return httpError(429, "1Password's read limit for this service account was reached. Wait for it to reset, then pull again.");
  }
  if (/no (?:item|vault)s? (?:found|match)|not found/i.test(said)) {
    return httpError(404, "1Password couldn't find that vault. List vaults again and pick one this token can read.");
  }
  return httpError(502, `1Password CLI failed${typeof code === "number" ? ` (exit ${code})` : ""}. Check that the token can read this vault, then try again.`);
}

/**
 * The child's environment: this process's own, minus every inherited `OP_*` key. An inherited
 * `OP_CONNECT_HOST`, `OP_CONNECT_TOKEN` or `OP_ACCOUNT` would send the call somewhere else.
 */
export function childEnv(env: NodeJS.ProcessEnv, token: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (/^OP_/i.test(key)) continue;
    out[key] = value;
  }
  out.OP_SERVICE_ACCOUNT_TOKEN = token;
  return out;
}

/**
 * A token that can be an environment value: no whitespace and no control characters. Checked here as
 * well as where it is stored, because this is the last place before it reaches a child process.
 */
function assertToken(token: string): void {
  if (!token || token.length > 2000 || /[\s\u0000-\u001f\u007f]/.test(token)) {
    throw httpError(400, "That doesn't look like a service-account token. Copy it whole from 1Password and paste it again.");
  }
}

async function runOp(args: string[], { token, env = process.env, platform = process.platform, timeoutMs = OP_TIMEOUT_MS }: OpOptions): Promise<string> {
  assertToken(token);
  const bin = findOp(env, platform);
  if (!bin) throw notInstalled();
  const child = opCommand(bin, args, platform);
  return await new Promise<string>((resolve, reject) => {
    try {
      execFile(
      child.command,
      child.args,
      {
        // The token is a child environment variable: not an argument, and never set on this process.
        env: childEnv(env, token),
        timeout: timeoutMs,
        maxBuffer: OP_MAX_BUFFER,
        windowsHide: true,
        encoding: "utf8",
        ...(child.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      },
        (error, stdout, stderr) => {
          if (error) reject(opFailure(error, String(stderr ?? "")));
          else resolve(String(stdout ?? ""));
        },
      );
    } catch {
      // execFile can throw synchronously (a NUL in an argument, for instance) with a message that
      // quotes its own arguments; ours says nothing about them.
      reject(httpError(502, "Couldn't start 1Password CLI on this machine. Check that it runs, then try again."));
    }
  });
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw httpError(502, `1Password CLI returned something Threebot couldn't read as ${what}. Check that "op" is up to date.`);
  }
}

/**
 * The vaults a token can read. `op vault list --format=json` gives ids and names only, so nothing
 * secret is ever fetched to fill the picker.
 */
export async function listVaults(options: OpOptions): Promise<OnePasswordVault[]> {
  const output = await runOp(["vault", "list", "--format=json"], options);
  const rows = parseJson(output, "a vault list");
  if (!Array.isArray(rows)) throw httpError(502, "1Password CLI returned an unexpected vault list.");
  return rows
    .filter((row): row is { id: string; name?: unknown } => Boolean(row) && typeof row === "object" && typeof (row as { id?: unknown }).id === "string")
    .map((row) => ({ id: row.id, name: typeof row.name === "string" && row.name ? row.name : row.id }));
}

type OpField = { id?: unknown; label?: unknown; purpose?: unknown; value?: unknown; type?: unknown };
type OpItem = {
  id?: unknown; title?: unknown; category?: unknown;
  urls?: Array<{ href?: unknown; primary?: unknown }>;
  fields?: OpField[];
};

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isConcealed(field: OpField): boolean {
  return text(field.type).toUpperCase() === "CONCEALED";
}

/**
 * A field of an item, by purpose first and then by id/label. `null` means the item carries no such
 * field at all, which a pull must tell apart from a field 1Password holds empty. Concealed fields
 * are only considered when asked for: they are secrets, and most of the mapped fields reach a Bot.
 */
function findField(fields: OpField[], purposes: string[], keys: string[], { concealed = false } = {}): string | null {
  const pool = fields.filter((field) => concealed || !isConcealed(field));
  const wanted = new Set(keys.map((key) => key.toLowerCase()));
  const named = (field: OpField) => wanted.has(text(field.label).toLowerCase()) || wanted.has(text(field.id).toLowerCase());
  const field = pool.find((entry) => purposes.some((purpose) => text(entry.purpose).toUpperCase() === purpose)) ?? pool.find(named);
  return field ? (typeof field.value === "string" ? field.value : "") : null;
}

/** A URL as a Bot may see it: no credentials in it, whatever the item carried. */
function safeUrl(value: unknown): string {
  const raw = text(value);
  if (!/^https?:\/\//i.test(raw)) return "";
  try {
    const url = new URL(raw);
    if (url.username || url.password) return `${url.protocol}//${url.host}${url.pathname}${url.search}`;
    return raw;
  } catch {
    return "";
  }
}

/** A URL field an API credential keeps its host in, when the item carries no urls[] of its own. */
function fieldUrls(fields: OpField[]): string[] {
  return fields
    .filter((field) => !isConcealed(field) && /^(?:hostname|url|website|server)$/i.test(text(field.label)) && /^https?:\/\//i.test(text(field.value)))
    .map((field) => safeUrl(field.value))
    .filter(Boolean);
}

/**
 * The item's URLs, primary first, without duplicates.
 *
 * A `vault_fill_password` trusts every site in `websites[]`, so only a Login's own urls[] count.
 * An API credential keeps its host in a field instead, and only when it carries no urls[].
 */
function websitesOf(item: OpItem, fields: OpField[], category: string): string[] {
  const urls = Array.isArray(item.urls) ? item.urls : [];
  const ordered = [...urls.filter((url) => url?.primary === true), ...urls.filter((url) => url?.primary !== true)];
  const fromUrls = ordered.map((url) => safeUrl(url?.href)).filter(Boolean);
  const values = fromUrls.length ? fromUrls : category === "API_CREDENTIAL" ? fieldUrls(fields) : [];
  return [...new Set(values)];
}

/**
 * One 1Password item as a Vault login. `botCanRead` stays false: a pulled website password is never
 * something a Bot may read.
 *
 * `password` is left out when the item maps no password field at all, and is `""` when the field is
 * there but empty — so a password cleared in 1Password clears here, and an item that never had one
 * clears nothing. The value is handed over exactly as stored: a password's own edges are its own.
 */
export function mapItem(item: OpItem, category = ""): PulledLogin | null {
  const fields = Array.isArray(item.fields) ? item.fields : [];
  const websites = websitesOf(item, fields, category);
  const title = text(item.title);
  if (!websites.length && !title) return null;
  // API credentials hold their secret in a field called "credential", with no purpose set.
  const password = findField(fields, ["PASSWORD"], ["password", "credential"], { concealed: true });
  return {
    type: "login",
    title,
    websites,
    username: findField(fields, ["USERNAME"], ["username", "user name"]) ?? "",
    ...(password === null ? {} : { password }),
    hints: findField(fields, ["NOTES"], ["notesPlain", "notes"]) ?? "",
    botCanRead: false,
    source: { provider: "1password", vaultId: "", itemId: "" },
  };
}

/** Reads one vault: every item it lists, one `op item get` each, mapped to Vault logins. */
export async function pullVault({ vaultId, deadlineMs = PULL_DEADLINE_MS, ...options }: OpOptions & { vaultId: string; deadlineMs?: number }): Promise<PullResult> {
  if (!isOpaqueId(vaultId)) throw httpError(400, "That isn't a 1Password vault id.");
  const endsAt = Date.now() + deadlineMs;
  /** Every call stays inside the pull's own deadline, not just its per-call timeout. */
  const run = (args: string[]) => {
    const left = endsAt - Date.now();
    if (left <= 0) throw httpError(504, "Pulling this vault took too long, so Threebot stopped. Try again, or pull a smaller vault.");
    return runOp(args, { ...options, timeoutMs: Math.min(options.timeoutMs ?? OP_TIMEOUT_MS, Math.max(1000, left)) });
  };
  const listed = parseJson(await run(["item", "list", "--vault", vaultId, "--format=json"]), "an item list");
  if (!Array.isArray(listed)) throw httpError(502, "1Password CLI returned an unexpected item list.");
  const candidates = listed.filter((row): row is OpItem & { id: string; category?: unknown } => Boolean(row) && typeof row === "object" && isOpaqueId((row as { id?: unknown }).id));
  const wanted = candidates.filter((row) => IMPORTED_CATEGORIES.has(text(row.category).toUpperCase()));
  if (wanted.length > MAX_PULL_ITEMS) {
    throw httpError(400, `That vault holds ${wanted.length} logins, more than one pull reads (${MAX_PULL_ITEMS}). Pick a smaller vault.`);
  }
  const items: PulledLogin[] = [];
  let ignored = listed.length - wanted.length;
  for (const row of wanted) {
    const item = parseJson(await run(["item", "get", row.id, "--vault", vaultId, "--format=json"]), "an item");
    const login = item && typeof item === "object" ? mapItem(item as OpItem, text(row.category).toUpperCase()) : null;
    if (login) items.push({ ...login, source: { provider: "1password", vaultId, itemId: row.id } });
    else ignored++;
  }
  return { items, ignored };
}
