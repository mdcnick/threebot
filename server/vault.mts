// The Vault: logins (and API tokens) and contact info shared by all Bots, encrypted at rest.
//
// File format (version 1), JSON:
//   {"format":"bot-vault","version":1,"cipher":"aes-256-gcm","iv":b64,"tag":b64,"data":b64}
// `data` decrypts (key = 32 raw bytes in the key file, AAD "bot-vault:v1") to
//   {"items":[...], "updatedAt": iso, "sources":{...}}
// Writes are atomic (temp file + fsync + rename) and serialized.
//
// Never log or return passwords from here except through get(id, {reveal:true}), exportCsv() and exportApple().
import { createCipheriv, createDecipheriv, randomBytes, randomInt, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

const FORMAT = "bot-vault";
const VERSION = 1;
const AAD = Buffer.from(`${FORMAT}:v${VERSION}`);

// botCanRead: an API token or key the Bots may read (vault_secret_file). Other passwords are only ever typed into pages.
export const LOGIN_FIELDS = ["title", "website", "websites", "username", "password", "hints", "botCanRead"];
export const CONTACT_FIELDS = ["title", "label", "name", "email", "emails", "phone", "phones", "street", "apt", "city", "state", "zip", "country", "kind", "hints"];
const CONTACT_KINDS = ["home", "work", "other"];
const MAX_FIELD = 4000;
const MAX_ITEMS = 10000;

export type VaultItemType = "login" | "contact";
/** A saved item as stored (decrypted). Records written by older versions may lack newer fields. */
/** Which upstream item a login was pulled from. Kept for matching only: redact() strips it. */
export interface VaultItemSource { provider: "1password"; vaultId: string; itemId: string }

export interface VaultItem {
  id: string;
  type: VaultItemType;
  source?: VaultItemSource;
  createdAt?: string;
  updatedAt?: string;
  title?: string;
  // login
  website?: string;
  websites?: string[];
  username?: string;
  password?: string;
  hints?: string;
  botCanRead?: boolean;
  // contact
  label?: string;
  name?: string;
  email?: string;
  emails?: string[];
  phone?: string;
  phones?: string[];
  street?: string;
  apt?: string;
  city?: string;
  state?: string;
  zip?: string;
  country?: string;
  kind?: string;
  [field: string]: unknown;
}
/** Item fields as the app, Bots or an import send them (a JSON body); normalize() checks every field it keeps. */
export type VaultInput = Record<string, any>;
export interface VaultEnvelope { format: string; version: number; cipher: string; iv: string; tag: string; data: string }
/**
 * A password manager the Vault pulls logins from. The token is a service-account credential: it is
 * stored in the same encrypted payload as the items and never leaves the server.
 */
export interface OnePasswordSource { token: string; vaultId: string; vaultName: string; lastPullAt: string | null }
interface VaultSourceState { onepassword?: OnePasswordSource }
/** What the app may see of a connected source: which vault, when it was last pulled, never the token. */
export interface SourceSummary { id: "1password"; vaultId: string; vaultName: string; lastPullAt: string | null }
/** New logins waiting to be imported into Apple Passwords. Only ids: the login itself stays in items. */
interface AppleQueue { on: boolean; ids: string[] }
export interface AppleWaiting { id: string; title: string; username: string; updatedAt: string; problem?: string }
export type AppleTarget = string | { id: string; updatedAt?: string };
interface VaultPayload { items?: unknown; updatedAt?: string; sources?: unknown; apple?: unknown }
type RepeatedField = "website" | "email" | "phone";
/** An item as the app list and Bots see it; logins also carry where they fill and whether a password is saved. */
export interface RedactedItem extends VaultItem { domain?: string; hasPassword?: boolean }

function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

// ---------- key ----------
export async function loadOrCreateKey(keyFile: string, { create = true }: { create?: boolean } = {}): Promise<Buffer> {
  try {
    const key = await fs.readFile(keyFile);
    if (key.length !== 32) throw httpError(500, "The vault key file is not a 32-byte key.");
    return key;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (!create) throw httpError(500, "The vault key file is missing, so the vault can't be opened. Restore it (VAULT_KEY_FILE).");
  await fs.mkdir(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  try {
    await fs.writeFile(keyFile, key, { mode: 0o600, flag: "wx" });
    return key;
  } catch (e) {
    // Another process created it first.
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return loadOrCreateKey(keyFile, { create: false });
    throw e;
  }
}

// ---------- encryption ----------
export function encrypt(key: Buffer, payload: unknown): VaultEnvelope {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(AAD);
  const data = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), "utf8")), cipher.final()]);
  return { format: FORMAT, version: VERSION, cipher: "aes-256-gcm", iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

export function decrypt(key: Buffer, envelope: VaultEnvelope | null | undefined): VaultPayload {
  if (envelope?.format !== FORMAT) throw httpError(500, "This file is not a Bot vault.");
  if (envelope.version !== VERSION || envelope.cipher !== "aes-256-gcm") throw httpError(500, `Unsupported vault version ${envelope.version}.`);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64"));
    decipher.setAAD(AAD);
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]);
    return JSON.parse(plain.toString("utf8"));
  } catch {
    // Don't echo anything from the plaintext or the key.
    throw httpError(500, "Couldn't decrypt the vault. The key file doesn't match the vault file, or the file is damaged.");
  }
}

export async function writeAtomic(file: string, text: string) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fh = await fs.open(tmp, "w", 0o600);
  try {
    await fh.writeFile(text);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmp, file);
}

// ---------- sites ----------
/** "https://www.GitHub.com/login" or "github.com" → URL, or null. */
export function parseSite(input: unknown): URL | null {
  const s = String(input ?? "").trim();
  if (!s) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (!u.hostname) return null;
    return u;
  } catch {
    return null;
  }
}

/** A URL's hostname without trailing dots. The lookbehind tries each run of dots once, so a host full of them stays fast. */
const hostName = (url: URL) => url.hostname.toLowerCase().replace(/(?<!\.)\.+$/, "");

/** The domain a login fills on: the website's hostname without a leading "www.". */
export function siteDomain(website: unknown): string {
  const u = parseSite(website);
  if (!u) return "";
  return hostName(u).replace(/^www\./, "");
}

/** Second-level names registries hand out to the public under a country code (co.uk, gov.uk, com.au). */
const REGISTRY_LABELS = new Set(["ac", "co", "com", "edu", "go", "gob", "gouv", "gov", "mil", "ne", "net", "nom", "or", "org"]);
/** Well-known domains where anyone can have a subdomain. Not every one there is: the Public Suffix List has thousands. */
const SHARED_DOMAINS = new Set([
  "asn.au", "gen.nz", "id.au", "ltd.uk", "me.uk", "nhs.uk", "plc.uk", "police.uk", "sch.uk",
  "appspot.com", "azurestaticapps.net", "azurewebsites.net", "blogspot.com", "cloudfront.net", "deno.dev", "duckdns.org", "firebaseapp.com",
  "fly.dev", "gitbook.io", "github.io", "gitlab.io", "glitch.me", "herokuapp.com", "myshopify.com", "netlify.app", "ngrok-free.app",
  "ngrok.app", "ngrok.io", "onrender.com", "pages.dev", "repl.co", "replit.app", "replit.dev", "run.app", "s3.amazonaws.com", "surge.sh",
  "trycloudflare.com", "tumblr.com", "up.railway.app", "vercel.app", "web.app", "webflow.io", "wixsite.com", "wordpress.com", "workers.dev",
]);

/**
 * Whether a domain's subdomains belong to other people, so a login saved for it fills on that host
 * alone. Dropping "www." gets there from a real site: www.gov.uk is saved as gov.uk, and www.com as com.
 */
export function sharedSuffix(domain: string): boolean {
  const labels = domain.split(".");
  // A bare name is a top-level domain, or a machine on this network. `*.localhost` is always this machine.
  if (labels.length === 1) return domain !== "localhost";
  return SHARED_DOMAINS.has(domain) || (labels.length === 2 && labels[1]!.length === 2 && REGISTRY_LABELS.has(labels[0]!));
}

/** Where a login saved for `domain` fills, in words. */
export const fillScope = (domain: string) => sharedSuffix(domain) ? `${domain} only, not its subdomains` : `${domain} and its subdomains`;

/**
 * Whether a page URL is the login's saved site or one of its subdomains.
 * Lookalikes (google.com.evil.io, accounts-google.com, xn--ggle-…) don't match.
 * A page served over plain http only matches a login saved with an explicit http:// address.
 */
export function matchesSite(pageUrl: unknown, website: unknown): boolean {
  const domain = siteDomain(website);
  if (!domain) return false;
  let page: URL;
  try {
    page = new URL(String(pageUrl ?? ""));
  } catch {
    return false;
  }
  if (page.protocol !== "https:" && page.protocol !== "http:") return false;
  if (page.protocol === "http:" && !/^http:\/\//i.test(String(website).trim())) return false;
  const host = hostName(page);
  if (host === domain || host === `www.${domain}`) return true;
  return !sharedSuffix(domain) && host.endsWith(`.${domain}`);
}

// ---------- items ----------
function clean(v: unknown, max = MAX_FIELD): string {
  if (v === undefined || v === null) return "";
  return String(v).slice(0, max);
}

function normalizeWebsite(w: unknown): string {
  const s = clean(w, 2000).trim();
  if (!s) return "";
  const u = parseSite(s);
  if (!u) return s;
  // Keep what the user typed, but give bare domains a scheme.
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`;
}

// Ordered values: first is primary. Scalar mirrors preserve existing records and callers.
const REPEATED = { website: 'websites', email: 'emails', phone: 'phones' } as const;
export function repeatedValues(item: VaultItem, field: RepeatedField): string[] {
  const values = item[REPEATED[field]];
  return Array.isArray(values) ? values : item[field] ? [item[field]] : [];
}
function normalizeRepeated(input: VaultInput, out: VaultItem, field: RepeatedField) {
  const plural = REPEATED[field];
  if (!(plural in input) && !(field in input)) return;
  let values: unknown[];
  if (plural in input) {
    if (!Array.isArray(input[plural]) || input[plural].length > 20 || input[plural].some(value => typeof value !== 'string' || value.length > MAX_FIELD)) {
      throw httpError(400, `${plural} must contain at most 20 text values.`);
    }
    values = input[plural];
  } else {
    // Older clients update the primary without silently discarding secondary values.
    values = [input[field], ...repeatedValues(out, field).slice(1)];
  }
  out[plural] = [...new Set(values.map(value => field === 'website' ? normalizeWebsite(value) : clean(value).trim()).filter(Boolean))];
  out[field] = out[plural][0] ?? '';
}

function normalize(input: VaultInput, existing: VaultItem | null = null): VaultItem {
  const type = existing?.type ?? input.type;
  if (type !== "login" && type !== "contact") throw httpError(400, "type must be login or contact");
  const fields = type === "login" ? LOGIN_FIELDS : CONTACT_FIELDS;
  const out: VaultItem = existing ? { ...existing } : { id: randomUUID(), type, createdAt: new Date().toISOString() };
  for (const f of fields) {
    if (!(f in input) || f in REPEATED || (Object.values(REPEATED) as readonly string[]).includes(f)) continue;
    if (f === "password") out.password = clean(input.password);
    else if (f === "botCanRead") out.botCanRead = input.botCanRead === true;
    else if (f === "kind") out.kind = CONTACT_KINDS.includes(input.kind) ? input.kind : "other";
    else out[f] = clean(input[f]).trim();
  }
  if (type === "login" && input.source && typeof input.source === "object") {
    const source = input.source as Partial<VaultItemSource>;
    if (source.provider === "1password" && typeof source.vaultId === "string" && typeof source.itemId === "string" && source.vaultId.length <= 200 && source.itemId.length <= 200) {
      out.source = { provider: "1password", vaultId: source.vaultId, itemId: source.itemId };
    }
  }
  for (const field of type === "login" ? ["website"] as const : ["email", "phone"] as const) normalizeRepeated(input, out, field);
  if (type === "login") {
    if (!out.website && !out.title) throw httpError(400, "A login needs a website or a title.");
    if (!out.title) out.title = siteDomain(out.website) || out.website;
  } else {
    out.kind ??= "home";
    if (!out.title) out.title = out.label || out.name || out.email || "Contact info";
  }
  const nowIso = new Date().toISOString();
  const prevMs = existing?.updatedAt ? Date.parse(existing.updatedAt) : Number.NaN;
  out.updatedAt = Number.isFinite(prevMs) && nowIso <= existing!.updatedAt!
    ? new Date(prevMs + 1).toISOString()
    : nowIso;
  return out;
}

/** Only the Vault handles the generated value. A site can limit length or allowed punctuation. */
function generatePassword(length: unknown = 20, symbols: unknown = "!@#$%*-_?"): string {
  if (typeof length !== "number" || !Number.isInteger(length) || length < 12 || length > 64) {
    throw httpError(400, "Choose a password length from 12 to 64.");
  }
  if (typeof symbols !== "string" || symbols.length > 32 || /[a-zA-Z0-9]|[^\x21-\x7e]/.test(symbols)) {
    throw httpError(400, "Use only ASCII punctuation for symbols or leave them empty.");
  }
  const groups = ["ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", "0123456789"];
  if (symbols) groups.push([...new Set(symbols)].join(""));
  const alphabet = groups.join("");
  const pick = (choices: string) => choices[randomInt(choices.length)]!;
  const chars = groups.map(pick);
  while (chars.length < length) chars.push(pick(alphabet));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join("");
}

/** What the app list and Bots may see: everything except the password. */
export function redact(item: VaultItem): RedactedItem {
  if (item.type !== "login") return { ...item };
  const { password, source: _source, ...rest } = item;
  return { ...rest, domain: siteDomain(item.website), hasPassword: Boolean(password) };
}

// ---------- CSV export ----------
function csvCell(v: unknown) {
  const s = String(v ?? "");
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function toCsv(rows: unknown[][]) {
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
export const LOGIN_CSV_HEADER = ["name", "url", "username", "password", "note"];
export const CONTACT_CSV_HEADER = ["label", "name", "email", "phone", "street", "apt", "city", "state", "zip", "country", "kind", "note"];

// ---------- sources ----------
/**
 * 1Password vault ids are opaque (26 characters on 1Password.com), but a leading "-" would reach the
 * `op` CLI as an option, so it is refused here as well as at the transport.
 */
export function cleanVaultId(v: unknown): string {
  const s = clean(v, 200).trim();
  if (!s) throw httpError(400, "Pick a 1Password vault first.");
  if (s.startsWith("-") || !/^[\w-]{1,64}$/.test(s)) throw httpError(400, "That isn't a 1Password vault id.");
  return s;
}

/**
 * A service-account token: no whitespace and no control characters. A NUL would make Node's execFile
 * throw with a message that quotes the value, so it is refused here before anything runs.
 */
export function cleanSourceToken(v: unknown): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s) throw httpError(400, "Paste a 1Password service-account token.");
  if (s.length > 2000 || /[\s\u0000-\u001f\u007f]/.test(s)) throw httpError(400, "That doesn't look like a service-account token. Copy it whole from 1Password and paste it again.");
  return s;
}

const cleanToken = cleanSourceToken;

function isoTimestamp(v: unknown): string | null {
  if (typeof v !== "string" || !v) return null;
  const time = Date.parse(v);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/** Reads the stored sources back; anything unrecognized is dropped rather than trusted. */
function readSources(raw: unknown): VaultSourceState {
  const source = (raw as VaultSourceState | null | undefined)?.onepassword;
  if (!source || typeof source.token !== "string" || !source.token) return {};
  return {
    onepassword: {
      token: source.token,
      vaultId: typeof source.vaultId === "string" ? source.vaultId : "",
      vaultName: typeof source.vaultName === "string" ? source.vaultName : "",
      lastPullAt: isoTimestamp(source.lastPullAt),
    },
  };
}

// ---------- the store ----------
/**
 * What a mutation hands back: the next item list, the sources to store beside it, and the caller's
 * result. Sources are only published once the write lands, so memory never runs ahead of the file.
 */
type Mutation<T> = { next: VaultItem[]; nextSources?: VaultSourceState; nextApple?: AppleQueue; /** A login that didn't exist before, to queue for Apple Passwords. */ created?: VaultItem; result: T };

function readApple(raw: unknown): AppleQueue {
  const apple = raw as Partial<AppleQueue> | null | undefined;
  return { on: apple?.on === true, ids: Array.isArray(apple?.ids) ? apple.ids.filter((id) => typeof id === "string") : [] };
}

function parseAppleTargets(targets: unknown): { id: string; updatedAt?: string }[] | null {
  if (!Array.isArray(targets)) return null;
  const parsed: { id: string; updatedAt?: string }[] = [];
  for (const entry of targets) {
    if (typeof entry === "string") {
      parsed.push({ id: entry });
    } else if (entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string") {
      const updatedAt = (entry as { updatedAt?: unknown }).updatedAt;
      if (updatedAt !== undefined && typeof updatedAt !== "string") return null;
      parsed.push(updatedAt !== undefined ? { id: (entry as { id: string }).id, updatedAt } : { id: (entry as { id: string }).id });
    } else {
      return null;
    }
  }
  return parsed;
}

/** Why Apple Passwords can't take this login, or undefined when it can. */
function appleProblem(item: VaultItem): string | undefined {
  if (item.botCanRead) return "API token";
  if (!siteDomain(item.website)) return "No website";
  if (!item.username) return "No username";
  if (!item.password) return "No password";
}

/**
 * Which saved login an imported one updates: the upstream item it came from first, then site and
 * username. A blank username on a shared host is how two API credentials look, so only a matching
 * title joins those.
 */
function matchLogin(all: VaultItem[], item: VaultItem): number {
  if (item.source) {
    const bySource = all.findIndex((x) => x.type === "login" && x.source?.provider === item.source!.provider && x.source.vaultId === item.source!.vaultId && x.source.itemId === item.source!.itemId);
    if (bySource !== -1) return bySource;
  }
  const domain = siteDomain(item.website);
  const sameSite = (x: VaultItem) => x.type === "login" && (domain ? repeatedValues(x, "website").some((site) => siteDomain(site) === domain) : !siteDomain(x.website));
  const username = item.username ?? "";
  if (!username) return all.findIndex((x) => sameSite(x) && (x.username ?? "") === "" && x.title === item.title);
  return all.findIndex((x) => sameSite(x) && (x.username ?? "") === username);
}

/** Adds imported items to `all` in place: a matching login is updated, an identical one is skipped. */
function importInto(all: VaultItem[], list: unknown[], replacePasswords: boolean) {
  let added = 0, updated = 0, skipped = 0;
  for (const raw of list.slice(0, MAX_ITEMS)) {
    let item: VaultItem;
    try {
      item = normalize({ ...(raw as VaultInput), type: (raw as { type?: unknown })?.type === "contact" ? "contact" : "login" });
    } catch {
      skipped++;
      continue;
    }
    if (item.type === "login") {
      const same = matchLogin(all, item);
      if (same !== -1) {
        const prev = all[same];
        if (replacePasswords && prev.botCanRead === true) {
          skipped++;
          continue;
        }
        // A pull says nothing about a password it doesn't carry; a field it holds empty is a clear.
        const password = replacePasswords ? ("password" in (raw as object) ? item.password ?? "" : prev.password ?? "") : item.password || prev.password || "";
        const websitesChanged = "websites" in (raw as object) && JSON.stringify(repeatedValues(prev, "website")) !== JSON.stringify(item.websites);
        const hintsChanged = Boolean(item.hints) && prev.hints !== item.hints;
        if ((prev.password ?? "") === password && !hintsChanged && !websitesChanged) skipped++;
        else {
          all[same] = normalize({ password, hints: item.hints || prev.hints, ...(websitesChanged ? { websites: (raw as { websites?: unknown }).websites } : {}) }, prev);
          updated++;
        }
        continue;
      }
    } else {
      const same = all.some((x) => x.type === "contact" && CONTACT_FIELDS.every((f) => f === "title" || (f === "emails" || f === "phones" ? JSON.stringify(repeatedValues(x, f === "emails" ? "email" : "phone")) === JSON.stringify(repeatedValues(item, f === "emails" ? "email" : "phone")) : JSON.stringify(x[f] ?? "") === JSON.stringify(item[f] ?? ""))));
      if (same) {
        skipped++;
        continue;
      }
    }
    all.push(item);
    added++;
  }
  return { added, updated, skipped };
}

export type Vault = ReturnType<typeof createVault>;
export function createVault({ file, keyFile }: { file: string; keyFile: string }) {
  let key: Buffer | null = null;
  let items: VaultItem[] | null = null;
  // Sources load and clear with items: a node-synced vault.enc must apply without a restart.
  let sources: VaultSourceState = {};
  let apple: AppleQueue = readApple(null);
  // Bumped whenever the saved source changes, so a pull in flight knows a disconnect beat it home.
  let sourceRevision = 0;
  let queue: Promise<unknown> = Promise.resolve();

  function summaryOf(state: VaultSourceState): SourceSummary | null {
    const source = state.onepassword;
    return source ? { id: "1password", vaultId: source.vaultId, vaultName: source.vaultName, lastPullAt: source.lastPullAt } : null;
  }
  const summary = () => summaryOf(sources);

  async function load(): Promise<VaultItem[]> {
    if (items) return items;
    let raw: string | null = null;
    try {
      raw = await fs.readFile(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    // A new key is only made for a new vault; an existing vault without its key stays locked.
    key ??= await loadOrCreateKey(keyFile, { create: raw === null });
    if (raw === null) {
      items = [];
      sources = {};
      apple = readApple(null);
      return items;
    }
    let envelope;
    try {
      envelope = JSON.parse(raw);
    } catch {
      throw httpError(500, "The vault file is damaged.");
    }
    const payload = decrypt(key, envelope);
    items = Array.isArray(payload.items) ? payload.items : [];
    sources = readSources(payload.sources);
    apple = readApple(payload.apple);
    return items;
  }

  async function save(next: VaultItem[], nextSources: VaultSourceState, nextApple: AppleQueue) {
    // load() always runs first (in mutate), so the key is set.
    const envelope = encrypt(key!, { items: next, ...(nextSources.onepassword ? { sources: nextSources } : {}), ...(nextApple.on || nextApple.ids.length ? { apple: nextApple } : {}), updatedAt: new Date().toISOString() });
    await writeAtomic(file, JSON.stringify(envelope) + "\n");
    // Published only after the file is written: a failed write leaves both as they were.
    items = next;
    if (nextSources !== sources) sourceRevision++;
    sources = nextSources;
    apple = nextApple;
  }

  /** Runs fn(items) → next items under a lock and persists the result. */
  function mutate<T>(fn: (items: VaultItem[]) => Mutation<T>): Promise<T> {
    const run = queue.then(async () => {
      const current = await load();
      const { next, nextSources, nextApple = apple, created, result } = await fn(current.slice());
      if (next.length > MAX_ITEMS) throw httpError(400, `The vault holds at most ${MAX_ITEMS} items.`);
      const queued = created?.type === "login" && nextApple.on ? { ...nextApple, ids: [...nextApple.ids, created.id] } : nextApple;
      await save(next, nextSources ?? sources, queued);
      return result;
    });
    queue = run.catch(() => {});
    return run;
  }

  async function find(id: string) {
    const all = await load();
    return all.find((i) => i.id === id) ?? null;
  }

  return {
    file,
    keyFile,
    async list() {
      return (await load()).map(redact);
    },
    /** The full item; the password only with reveal. */
    async get(id: string, { reveal = false }: { reveal?: boolean } = {}): Promise<VaultItem | null> {
      const item = await find(id);
      if (!item) return null;
      return reveal ? { ...item } : redact(item);
    },
    create(input?: VaultInput | null) {
      return mutate((all) => {
        const item = normalize(input ?? {});
        return { next: [...all, item], created: item, result: redact(item) };
      });
    },
    /** Create only. Check aliases and write inside the same queue, including when the app and a Bot race. */
    generateLogin(input: VaultInput) {
      return mutate((all) => {
        if (!input || Object.keys(input).some(key => !["website", "username", "title", "hints", "length", "symbols"].includes(key))) {
          throw httpError(400, "Generate a new website login using only site, username, title, hints and password rules.");
        }
        const { website, username, title, hints, length, symbols } = input;
        const site = typeof website === "string" && website.length <= 2000 ? parseSite(website) : null;
        if (!site || site.protocol !== "https:" || site.username || site.password || /[\\\s@?#]/.test(website.trim())) {
          throw httpError(400, "Enter an HTTPS website without credentials, a query or a fragment.");
        }
        if (typeof username !== "string" || !username.trim() || username.length > MAX_FIELD) {
          throw httpError(400, "Enter a username or email.");
        }
        const domain = siteDomain(site.origin);
        const user = username.trim().toLowerCase();
        if (all.some((x) => x.type === "login" && x.username?.toLowerCase() === user &&
          repeatedValues(x, "website").some((alias) => siteDomain(alias) === domain))) {
          throw httpError(409, "A login already exists for this site and username. Check the saved login in Vault.");
        }
        const item = normalize({ type: "login", website: site.origin, username, title, hints, botCanRead: false });
        item.password = generatePassword(length, symbols);
        return { next: [...all, item], created: item, result: redact(item) };
      });
    },
    update(id: string, patch?: VaultInput | null) {
      return mutate((all) => {
        const i = all.findIndex((x) => x.id === id);
        if (i === -1) throw httpError(404, "Not found");
        const { id: _i, type: _t, createdAt: _c, ...rest } = patch ?? {};
        all[i] = normalize(rest, all[i]);
        return { next: all, result: redact(all[i]) };
      });
    },
    remove(id: string) {
      return mutate((all) => {
        const next = all.filter((x) => x.id !== id);
        if (next.length === all.length) throw httpError(404, "Not found");
        const nextApple = apple.ids.includes(id) ? { ...apple, ids: apple.ids.filter((queued) => queued !== id) } : apple;
        return { next, nextApple, result: { ok: true } };
      });
    },
    /**
     * Saves a login a Bot collected with T3's secure card. A login with the same domain and username
     * is updated instead of duplicated.
     */
    saveLogin(input?: VaultInput | null) {
      return mutate((all) => {
        const item = normalize({ ...(input ?? {}), type: "login" });
        const domain = siteDomain(item.website);
        const i = all.findIndex((x) => x.type === "login" && domain && repeatedValues(x, "website").some(site => siteDomain(site) === domain) && (x.username ?? "") === (item.username ?? ""));
        if (i === -1) return { next: [...all, item], created: item, result: { item: redact(item), updated: false } };
        const patch: VaultInput = { ...input, ...("title" in (input ?? {}) ? {} : { title: all[i].title }) };
        // A password refresh through any already-saved site keeps the site's order.
        if (!("websites" in patch) && repeatedValues(all[i], "website").some(site => siteDomain(site) === domain)) delete patch.website;
        all[i] = normalize(patch, all[i]);
        return { next: all, result: { item: redact(all[i]), updated: true } };
      });
    },
    /**
     * Adds imported items. A login with the same domain and username as a saved one updates it
     * (password and hints); an identical one is skipped.
     *
     * `replacePasswords` is for a source pull: the incoming password is authoritative, so a password
     * cleared where the pull came from clears here too instead of keeping the old one, and a login a
     * Bot may read is left alone — swapping a readable token's secret for a pulled password would
     * make that password readable.
     */
    importItems(list: unknown, { replacePasswords = false }: { replacePasswords?: boolean } = {}) {
      if (!Array.isArray(list)) throw httpError(400, "items must be a list");
      return mutate((all) => ({ next: all, result: importInto(all, list, replacePasswords) }));
    },
    /**
     * A source pull: the items and the connection are committed in one write. `revision` is
     * sourceRevision() read before the pull started, so a disconnect or a token change that happened
     * while it ran is not undone by it — the items still land, the connection is left as it is.
     */
    commitPull({ items, token, revision, vaultId, vaultName, lastPullAt }: {
      items: unknown[]; token: string; revision: number; vaultId: string; vaultName: string; lastPullAt: string;
    }) {
      return mutate((all) => {
        const counts = importInto(all, items, true);
        if (revision !== sourceRevision) return { next: all, result: { counts, source: summary() } };
        const nextSources: VaultSourceState = { onepassword: { token: cleanToken(token), vaultId: cleanVaultId(vaultId), vaultName: clean(vaultName, 200).trim(), lastPullAt: isoTimestamp(lastPullAt) } };
        return { next: all, nextSources, result: { counts, source: summaryOf(nextSources) } };
      });
    },
    /** Changes whenever the saved source does, so a pull can tell whether a disconnect happened. */
    sourceRevision: () => sourceRevision,
    /** New logins waiting for Apple Passwords, each with the reason when it can't go. */
    async appleQueue(): Promise<{ on: boolean; waiting: AppleWaiting[] }> {
      const all = await load();
      const waiting = all.filter((x) => apple.ids.includes(x.id)).map((x) => {
        const problem = appleProblem(x);
        return { id: x.id, title: x.title ?? "", username: x.username ?? "", updatedAt: x.updatedAt ?? "", ...(problem ? { problem } : {}) };
      });
      return { on: apple.on, waiting };
    },
    /** Off stops adding new logins; the ones already waiting stay. */
    setApple(on: boolean) {
      return mutate((all) => ({ next: all, nextApple: { ...apple, on }, result: { ok: true } }));
    },
    /** Takes logins off the waiting list. One saved meanwhile isn't in `targets`, and one edited after download keeps waiting. */
    clearApple(targets: unknown) {
      const parsed = parseAppleTargets(targets);
      if (!parsed) throw httpError(400, "ids must be a list.");
      return mutate((all) => {
        const byId = new Map(all.map((item) => [item.id, item]));
        const clear = new Set<string>();
        for (const target of parsed) {
          if (target.updatedAt === undefined) {
            clear.add(target.id);
          } else {
            const current = byId.get(target.id);
            if (!current || (current.updatedAt ?? "") === target.updatedAt) clear.add(target.id);
          }
        }
        return { next: all, nextApple: { ...apple, ids: apple.ids.filter((id) => !clear.has(id)) }, result: { ok: true } };
      });
    },
    /** CSV with passwords, in Apple Passwords' format, of just the waiting logins asked for. */
    async exportApple(targets: unknown) {
      const parsed = parseAppleTargets(targets);
      if (!parsed || !parsed.length) throw httpError(409, "The waiting list changed. Try again.");
      const requested = new Map<string, string | undefined>();
      for (const target of parsed) {
        if (requested.has(target.id)) throw httpError(409, "The waiting list changed. Try again.");
        requested.set(target.id, target.updatedAt);
      }
      const all = await load();
      const picked = all.filter((x) => {
        if (!requested.has(x.id) || !apple.ids.includes(x.id) || appleProblem(x)) return false;
        const expectedUpdatedAt = requested.get(x.id);
        return expectedUpdatedAt === undefined || (x.updatedAt ?? "") === expectedUpdatedAt;
      });
      if (picked.length !== requested.size) throw httpError(409, "The waiting list changed. Try again.");
      return toCsv([["Title", "URL", "Username", "Password", "Notes", "OTPAuth"], ...picked.map((x) => [x.title, x.website, x.username, x.password, "", ""])]);
    },
    /** CSV with passwords: logins in Chrome's format, or contact info in the Bot format. */
    async exportCsv(type = "login") {
      const all = await load();
      if (type === "contact") {
        const contacts = all.filter(i => i.type === "contact");
        const repeated = contacts.some(item => repeatedValues(item, "email").length > 1 || repeatedValues(item, "phone").length > 1);
        return toCsv([[...CONTACT_CSV_HEADER, ...(repeated ? ["emails", "phones"] : [])], ...contacts.map(c => [c.label || c.title, c.name, c.email, c.phone, c.street, c.apt, c.city, c.state, c.zip, c.country, c.kind, c.hints, ...(repeated ? [JSON.stringify(repeatedValues(c, "email")), JSON.stringify(repeatedValues(c, "phone"))] : [])])]);
      }
      const logins = all.filter(i => i.type === "login");
      const repeated = logins.some(item => repeatedValues(item, "website").length > 1);
      return toCsv([[...LOGIN_CSV_HEADER, ...(repeated ? ["websites"] : [])], ...logins.map(l => [l.title, l.website, l.username, l.password, l.hints, ...(repeated ? [JSON.stringify(repeatedValues(l, "website"))] : [])])]);
    },
    /** The connected source as the app may see it (never the token). */
    async sources(): Promise<{ onepassword: SourceSummary | null }> {
      await load();
      return { onepassword: summary() };
    },
    /** The service-account token, for the 1Password transport only. Never sent to the app or a Bot. */
    async sourceToken(): Promise<string | null> {
      await load();
      return sources.onepassword?.token ?? null;
    },
    /** Saves the connection; a field left out keeps its saved value. */
    setSource(input: VaultInput = {}) {
      return mutate((all) => {
        const prev = sources.onepassword;
        const nextSources: VaultSourceState = {
          onepassword: {
            token: "token" in input ? cleanToken(input.token) : (prev?.token ?? cleanToken(undefined)),
            vaultId: "vaultId" in input ? cleanVaultId(input.vaultId) : prev?.vaultId ?? "",
            vaultName: "vaultName" in input ? clean(input.vaultName, 200).trim() : prev?.vaultName ?? "",
            lastPullAt: "lastPullAt" in input ? isoTimestamp(input.lastPullAt) : prev?.lastPullAt ?? null,
          },
        };
        return { next: all, nextSources, result: summaryOf(nextSources) };
      });
    },
    /** Disconnects the source and wipes its token from the vault file. */
    clearSource() {
      return mutate((all) => ({ next: all, nextSources: {}, result: { ok: true } }));
    },
    /** Drop cached vault items, sources & key so a synced vault.enc / .vault-key takes effect without restart. */
    reload() {
      const run = queue.then(async () => { items = null; sources = {}; apple = readApple(null); sourceRevision++; key = null; });
      queue = run.catch(() => {});
      return run;
    },
  };
}
