// The Bots' own MCP server ("bot"), served by the gateway at POST /mcp/bot (Streamable HTTP,
// plain JSON responses). Its tools let a Bot use the Vault without ever seeing a password:
// the gateway generates new website logins and types passwords into the Bot's browser tab itself.
// User-supplied secrets come in through
// T3's own secure card (request_secret, delivery "file"), so asking works in every T3 client;
// vault_save_login then moves the value from T3's file into the Vault.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP, SocketAddress } from "node:net";
import path from "node:path";
import { fromProxy } from "./auth-limiter.mts";
import { CONTACT_FIELDS, fillScope, repeatedValues, matchesSite, siteDomain, type Vault } from "./vault.mts";

/** Tool arguments as an MCP client sent them; each tool checks the fields it uses. */
type ToolArgs = Record<string, any>;
/** A JSON-RPC message from the wire, before validation. */
type RpcMessage = any;
export interface ToolResult { content: { type: "text"; text: string }[]; isError?: boolean }
export interface RpcResponse { jsonrpc: "2.0"; id: unknown; result?: unknown; error?: { code: number; message: string } }
/** A server-browser tab of a Bot. */
export interface BrowserTab { tabId: string; url: string; title?: string }
/** The parts of a Bot the tools use. */
export interface BotRef { slug: string; workspaceRoot?: string; dataDir?: string; adopted?: boolean; openTasksInstanceId?: string }
/** Where a thread sits in T3: the thread it was started from, and the top of its tree. */
export interface ThreadLineage { parentThreadId: string | null; rootThreadId: string | null }
/** The authenticated caller of the tool server: a Bot's own bearer, or the legacy shared bearer. */
export interface McpAuth { botSlug: string | null; legacy: boolean }
/** More tools served alongside the Vault's (the Projects board and memory). */
export interface ExtraTools {
  tools: ReadonlyArray<{ name: string }>;
  instructions?: string;
  call(name: string, args: ToolArgs, context: { botFor: (threadId: unknown) => Promise<BotRef>; auth: McpAuth }): unknown;
}
export interface BotToolsDeps {
  vault: Vault;
  findBotByThread: (threadId: string) => Promise<BotRef | null>;
  /** The main thread of the Bot a bearer belongs to, so a delegated thread's lineage is read on that Bot's machine. */
  mainThreadOf?: (slug: string) => Promise<string | null>;
  /** The server-browser tabs a thread owns. `via` is the Bot's main thread, which says which machine to ask. */
  listTabs: (threadId: string, via?: string) => Promise<BrowserTab[]>;
  /** `confirmPage` is asked once the tab is under control, right before the text goes in: false types nothing. */
  typeIntoTab: (input: { threadId: string; tabId: string; text: string; via?: string; confirmPage?: () => Promise<boolean> }) => Promise<unknown>;
  /**
   * A thread's lineage as T3 reports it, or null when T3 doesn't know the thread. Without it, only
   * a Bot's main thread can fill (its delegated threads can't prove they belong to it).
   */
  threadLineage?: (threadId: string, via?: string) => Promise<ThreadLineage | null>;
  secretsDir?: string | null;
  tokenDir?: string | null;
  log?: (line: string) => void;
  secretFileTtlMs?: number;
  /** How often tokenDir is swept for expired files, besides each file's own timer. Default: a quarter of the TTL, 1–10 min. */
  sweepIntervalMs?: number;
  /** Max logins one Bot may generate via vault_generate_login within generateLoginWindowMs. Default: 5 per rolling hour. */
  generateLoginLimit?: number;
  generateLoginWindowMs?: number;
  now?: () => number;
  extra?: ExtraTools | null | (() => ExtraTools | null | Promise<ExtraTools | null>);
}

export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SECRET_FILE_TTL_MS = 60 * 60 * 1000;
export const GENERATE_LOGIN_LIMIT = 5;
export const GENERATE_LOGIN_WINDOW_MS = 60 * 60 * 1000;
/** A half-written token file older than this is debris from a crash. */
const PARTIAL_FILE_MAX_AGE_MS = 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
/** `<bot slug>.<created, base 36 ms>.<32 hex>`: who it is for and when it expires come from the name, not from an mtime a Bot could touch. */
const TOKEN_FILE = /^([a-z0-9][a-z0-9-]{0,62})\.([0-9a-z]{1,11})\.[0-9a-f]{32}$/;
/** A Bot's slug as it appears in its token files' names (slugs already fit; anything else is folded to fit). */
const ownerTag = (slug: string) => slug.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+/, "").slice(0, 63) || "bot";
/** How far up a delegated thread may sit below the Bot's main thread (a task that delegates again). */
const MAX_LINEAGE_STEPS = 8;
const MAX_SECRET_BYTES = 16 * 1024;

const threadIdProp = { type: "string", description: "Your main T3 thread id (in your instructions)." };
const tabThreadIdProp = { type: "string", description: "Only for a tab opened in a thread your main one started (delegated task, side chat): that thread's id. It must descend from your main thread." };

export const TOOLS = [
  {
    name: "vault_list",
    title: "List Vault items",
    description:
      "The user's saved logins (id, title, website, username, hints; never passwords) and contact info. Check this first when a site needs signing in or a form needs the user's details.",
    inputSchema: { type: "object", properties: { type: { type: "string", enum: ["login", "contact"], description: "Only this kind of item." }, search: { type: "string", description: "Filter by site, title, username or name." } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "vault_fill_password",
    title: "Fill a Vault password",
    description:
      "Type a saved login's password into the focused field of your browser tab. First open the site's sign-in page and click into the password field. Only works on the login's website or its subdomains. Returns only whether it was filled, never the password. Take a fresh snapshot afterwards.",
    inputSchema: {
      type: "object",
      properties: { loginId: { type: "string", description: "The login's id from vault_list." }, threadId: threadIdProp, tabId: { type: "string", description: "Your browser tab id, if you have more than one open." }, tabThreadId: tabThreadIdProp },
      required: ["loginId", "threadId"],
    },
  },
  {
    name: "vault_fill_username",
    title: "Fill a Vault username",
    description: "Type a saved login's username into the focused field (same rules as vault_fill_password), or type it yourself from vault_list.",
    inputSchema: {
      type: "object",
      properties: { loginId: { type: "string" }, threadId: threadIdProp, tabId: { type: "string" }, tabThreadId: { type: "string", description: "As in vault_fill_password." } },
      required: ["loginId", "threadId"],
    },
  },
  {
    name: "vault_generate_login",
    title: "Generate and save a website login",
    description:
      "For a new account the user authorized, check vault_list first. Generate and save a password without seeing it. Never replaces an existing login or registers the account. Use the returned loginId with vault_fill_password on the signup page.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        threadId: threadIdProp,
        website: { type: "string", description: "The HTTPS signup origin, e.g. https://accounts.example.com." },
        username: { type: "string", description: "The new account's username or email." },
        title: { type: "string", description: "A short account name. Defaults to the site." },
        hints: { type: "string", description: "When to use this login." },
        length: { type: "integer", minimum: 12, maximum: 64, description: "Password length. Defaults to 20." },
        symbols: { type: "string", maxLength: 32, description: "Allowed ASCII punctuation. Defaults to !@#$%*-_? . Empty: letters and digits only." },
      },
      required: ["website", "username", "threadId"],
    },
  },
  {
    name: "vault_save_login",
    title: "Save a login to the Vault",
    description:
      "Save the user's password, API token or key to the Vault for every Bot. First ask for it with T3's request_secret, delivery \"file\"; then pass the file it returns here, without reading it. The file is moved into the Vault and deleted. A login with the same site and username is updated. Returns {saved:true, loginId}.",
    inputSchema: {
      type: "object",
      properties: {
        website: { type: "string", description: "The site or service address, e.g. https://github.com" },
        secretFile: { type: "string", description: "The file request_secret returned." },
        username: { type: "string", description: "The username or email, if any (ask in chat; it isn't secret)." },
        title: { type: "string", description: "A short name, e.g. \"Home Assistant token\". Defaults to the site." },
        hints: { type: "string", description: "When to use it." },
        apiToken: { type: "boolean", description: "true for an API token or key you read to call an API (vault_secret_file). false for website passwords: those are only filled into pages." },
        threadId: threadIdProp,
      },
      required: ["website", "secretFile", "threadId"],
    },
  },
  {
    name: "vault_secret_file",
    title: "Use a Vault API token",
    description:
      "Write a saved API token or key (apiToken) to a private file for an API call, e.g. TOKEN=\"$(cat <file>)\" curl -H \"Authorization: Bearer $TOKEN\" …. Never print it. The file is deleted after an hour; call again when needed. Website passwords can't be read; use vault_fill_password.",
    inputSchema: {
      type: "object",
      properties: { loginId: { type: "string", description: "The login's id from vault_list." }, threadId: threadIdProp },
      required: ["loginId", "threadId"],
    },
  },
  {
    name: "vault_save_contact",
    title: "Save contact info to the Vault",
    description: "Save contact info the user gave you in chat to the Vault, so every Bot can use it for forms. Check vault_list first to avoid a duplicate.",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string", description: "e.g. \"Home\" or \"Work\"" },
        name: { type: "string" },
        email: { type: "string" },
        emails: { type: "array", maxItems: 20, items: { type: "string" }, description: "Saved email addresses, primary first." },
        phone: { type: "string" },
        phones: { type: "array", maxItems: 20, items: { type: "string" }, description: "Saved phone numbers, primary first." },
        street: { type: "string" },
        apt: { type: "string" },
        city: { type: "string" },
        state: { type: "string" },
        zip: { type: "string" },
        country: { type: "string" },
        kind: { type: "string", enum: ["home", "work", "other"] },
        hints: { type: "string", description: "When to use it." },
        threadId: threadIdProp,
      },
      required: ["threadId"],
    },
  },
];

function toolError(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
function toolJson(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

/**
 * @param deps.vault          the store from createVault
 * @param deps.findBotByThread (threadId) => Promise<bot|null>
 * @param deps.listTabs       (threadId) => Promise<[{tabId, url, title}]> (server-browser tabs)
 * @param deps.typeIntoTab    ({threadId, tabId, text}) => Promise<void>
 * @param deps.secretsDir     where T3's request_secret (delivery "file") writes values; vault_save_login only reads from here
 * @param deps.tokenDir       private directory (0700) for vault_secret_file's files (0600, one per call, named for their Bot);
 *                            expired ones are swept on start, every few minutes and on their own timer
 * @param deps.log            (line) => void, never given secrets
 */
/**
 * `extra` adds more tools to the same server (the Projects board): { tools, call(name, args, { botFor }) },
 * or a function returning that or null, asked on every request, so a switched-off feature's tools are neither listed nor callable.
 */
export function createBotTools({ vault, findBotByThread, mainThreadOf, listTabs, typeIntoTab, threadLineage, secretsDir, tokenDir, log = () => {}, secretFileTtlMs = SECRET_FILE_TTL_MS, sweepIntervalMs, generateLoginLimit = GENERATE_LOGIN_LIMIT, generateLoginWindowMs = GENERATE_LOGIN_WINDOW_MS, now = () => Date.now(), extra: extraTools = null }: BotToolsDeps) {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const generatedByBot = new Map<string, number[]>();
  const removeLater = (file: string, ms: number) => {
    const timer = setTimeout(() => { timers.delete(timer); void fs.rm(file, { force: true }).catch(() => {}); }, Math.max(0, ms));
    timer.unref?.();
    timers.add(timer);
  };

  /**
   * Deletes token files that are past their TTL (by the time in their name), half-written files, and anything
   * else that isn't a token file. With `slug`, that Bot's files too, whatever their age. Returns how many went.
   * Files from an earlier run have no timer left, so the start-up sweep is what removes them; one still within
   * its TTL (a gateway restart in the middle of a Bot's command) gets a fresh timer instead.
   */
  async function sweepTokens({ slug = null, schedule = false }: { slug?: string | null; schedule?: boolean } = {}): Promise<number> {
    if (!tokenDir) return 0;
    let names: string[];
    try { names = await fs.readdir(tokenDir); } catch { return 0; }
    let removed = 0;
    const at = now();
    for (const name of names) {
      const file = path.join(tokenDir, name);
      const match = TOKEN_FILE.exec(name);
      let expiresIn = -1;
      if (match && (slug === null || match[1] !== ownerTag(slug))) {
        const created = Number.parseInt(match[2], 36);
        // A creation time slightly ahead (clock skew) counts from now; far ahead, the name can't be trusted: expired.
        expiresIn = Number.isFinite(created) && created <= at + CLOCK_SKEW_MS ? Math.min(created, at) + secretFileTtlMs - at : -1;
      } else if (!match && name.startsWith(".partial-")) {
        const st = await fs.lstat(file).catch(() => null);
        if (st && at - st.mtimeMs < PARTIAL_FILE_MAX_AGE_MS) continue; // a write in progress
      }
      if (expiresIn > 0) {
        if (schedule) removeLater(file, expiresIn);
        continue;
      }
      try { await fs.rm(file, { recursive: true, force: true }); removed += 1; } catch { /* gone, or busy: the next sweep */ }
    }
    return removed;
  }

  const ready = tokenDir
    ? (async () => {
        await fs.mkdir(tokenDir, { recursive: true, mode: 0o700 });
        // mode only applies when mkdir creates it: tighten a folder an older version or a user left open.
        await fs.chmod(tokenDir, 0o700).catch(() => {});
        const removed = await sweepTokens({ schedule: true });
        if (removed) log(`vault: removed ${removed} expired token file${removed === 1 ? "" : "s"}`);
      })().catch(() => {})
    : Promise.resolve();
  const sweepEvery = sweepIntervalMs ?? Math.min(10 * 60_000, Math.max(60_000, Math.floor(secretFileTtlMs / 4)));
  const sweeper = tokenDir ? setInterval(() => { void ready.then(() => sweepTokens()).catch(() => {}); }, sweepEvery) : null;
  sweeper?.unref?.();

  /** The value of a file T3 wrote for request_secret; anything outside secretsDir is refused. */
  async function readT3Secret(file: unknown) {
    if (!secretsDir) throw new Error("Saving secrets isn't set up on this server.");
    let real: string, root: string;
    try {
      [real, root] = await Promise.all([fs.realpath(String(file ?? "")), fs.realpath(secretsDir)]);
    } catch {
      throw new Error("That secret file doesn't exist. It may have expired (T3 deletes them after 24 hours); ask the user again with request_secret, delivery \"file\".");
    }
    if (path.dirname(real) !== root) throw new Error("secretFile must be the file request_secret returned.");
    const st = await fs.stat(real);
    if (!st.isFile() || st.size > MAX_SECRET_BYTES) throw new Error("That isn't a secret file from request_secret.");
    const value = (await fs.readFile(real, "utf8")).replace(/\r?\n$/, "");
    if (!value) throw new Error("That secret file is empty.");
    return { value, path: real };
  }

  async function botFor(threadId: unknown, auth: McpAuth = { botSlug: null, legacy: true }): Promise<BotRef> {
    if (typeof threadId !== "string" || !threadId) throw new Error("threadId is required: pass your main thread id from AGENTS.md.");
    const bot = await findBotByThread(threadId);
    if (!bot) throw new Error("That threadId isn't a Bot's main conversation. Pass your main thread id from AGENTS.md (or mainThreadId in .bot/bot.json).");
    if (auth.botSlug && bot.slug !== auth.botSlug) throw new Error("That threadId belongs to another Bot. Use your own main thread id from AGENTS.md.");
    return bot;
  }

  /** Whether T3 places `threadId` below `ancestor`: its tree's root, or a parent a few steps up. */
  async function descends(threadId: string, ancestor: string, via: string): Promise<boolean> {
    if (!threadLineage) return false;
    const seen = new Set<string>();
    let current = threadId;
    for (let step = 0; step < MAX_LINEAGE_STEPS && !seen.has(current); step += 1) {
      seen.add(current);
      const lineage = await threadLineage(current, via).catch(() => null);
      if (!lineage) return false;
      if (lineage.rootThreadId === ancestor || lineage.parentThreadId === ancestor) return true;
      if (!lineage.parentThreadId) return false;
      current = lineage.parentThreadId;
    }
    return false;
  }

  /**
   * The Bot that fills and the thread whose browser holds the tab. A Bot passes its main thread id;
   * a thread it delegated to may pass that, or its own id, and names its own thread as tabThreadId.
   * Any thread other than the main one must descend from it in T3, so another conversation's tab
   * (another Bot's, or one with no Bot) is never filled.
   */
  async function fillTarget(args: ToolArgs, auth: McpAuth): Promise<{ bot: BotRef; main: string; tabThread: string }> {
    const threadId = args.threadId;
    if (typeof threadId !== "string" || !threadId) throw new Error("threadId is required: pass your main thread id from AGENTS.md.");
    const named = typeof args.tabThreadId === "string" && args.tabThreadId ? args.tabThreadId : null;
    const lookupOwner = async (id: string): Promise<BotRef | null> => {
      try {
        return await findBotByThread(id);
      } catch {
        throw new Error("Couldn't verify which Bot owns that threadId. Check Bot registrations and pass your main thread id from AGENTS.md (or mainThreadId in .bot/bot.json).");
      }
    };
    let bot = await lookupOwner(threadId);
    let main = threadId;
    if (!bot && threadLineage && auth.botSlug && mainThreadOf) {
      // A delegated thread passed its own id. Start from the calling Bot's main thread: it says which
      // machine knows the thread, so a Bot active on another machine works too.
      let ownMain: string | null;
      try {
        ownMain = await mainThreadOf(auth.botSlug);
      } catch {
        throw new Error("Couldn't verify your Bot's main thread. Pass your main thread id from AGENTS.md (or mainThreadId in .bot/bot.json).");
      }
      const owner = typeof ownMain === "string" && ownMain ? await lookupOwner(ownMain) : null;
      if (owner && owner.slug === auth.botSlug && await descends(threadId, ownMain!, ownMain!)) { bot = owner; main = ownMain!; }
    } else if (!bot && threadLineage) {
      // Legacy shared bearer (no botSlug), or callers without mainThreadOf: resolve local lineage only,
      // and never probe another Bot's machine when a scoped botSlug is present.
      const lineage = await threadLineage(threadId).catch(() => null);
      for (const candidate of [lineage?.rootThreadId, lineage?.parentThreadId]) {
        if (!candidate || bot) continue;
        const owner = await lookupOwner(candidate);
        if (owner && (!auth.botSlug || owner.slug === auth.botSlug) && await descends(threadId, candidate, candidate)) { bot = owner; main = candidate; }
      }
    }
    if (!bot) throw new Error("That threadId isn't a Bot's main conversation or one it started. Pass your main thread id from AGENTS.md (or mainThreadId in .bot/bot.json).");
    if (auth.botSlug && bot.slug !== auth.botSlug) throw new Error("That threadId belongs to another Bot. Use your own main thread id from AGENTS.md.");
    const tabThread = named ?? threadId;
    if (tabThread !== main && !(await descends(tabThread, main, main))) {
      log(`vault: refused fill from thread ${tabThread}, not started by bot ${bot.slug}`);
      throw new Error("That thread isn't one your main conversation started, so it can't use your Vault. Pass your own thread id as tabThreadId.");
    }
    return { bot, main, tabThread };
  }

  async function fill(args: ToolArgs, field: "password" | "username", auth: McpAuth): Promise<ToolResult> {
    const { bot, main, tabThread } = await fillTarget(args, auth);
    const login = typeof args.loginId === "string" ? await vault.get(args.loginId, { reveal: true }) : null;
    if (!login || login.type !== "login") return toolError("No login with that id. Check vault_list.");
    const value = field === "password" ? login.password : login.username;
    if (!value) return toolError(`That login has no saved ${field}.`);
    const websites = repeatedValues(login, "website");
    const domain = websites.map(siteDomain).filter(Boolean).join(", ");
    if (!domain) return toolError("That login has no website saved, so it can't be filled anywhere. Ask the user to add the website in Settings › Vault.");

    const tabs = await listTabs(tabThread, main);
    let tab;
    if (args.tabId) {
      tab = tabs.find((t) => t.tabId === args.tabId);
      if (!tab) {
        return toolError(tabThread === main && threadLineage
          ? "That tab isn't open in your browser. If a thread you started (a delegated task or side chat) opened it, pass that thread's id as tabThreadId. Otherwise open the sign-in page with your browser tools first."
          : "That tab isn't open in your browser. Open the sign-in page with your browser tools first.");
      }
    } else if (tabs.length === 1) {
      tab = tabs[0];
    } else if (tabs.length === 0) {
      return toolError("You have no browser tab open. Open the site's sign-in page with your browser tools first.");
    } else {
      const onSite = tabs.filter((t) => websites.some(site => matchesSite(t.url, site)));
      if (onSite.length !== 1) return toolError(`You have several tabs open; pass tabId. Tabs: ${tabs.map((t) => `${t.tabId} (${hostOf(t.url)})`).join(", ")}`);
      tab = onSite[0];
    }
    if (!websites.some(site => matchesSite(tab.url, site))) {
      log(`vault: refused ${field} fill for login ${login.id} on ${hostOf(tab.url)} (saved for ${domain}), bot ${bot.slug}`);
      return toolError(
        `Refused: your tab is on ${hostOf(tab.url) || "an unknown page"}, but this login is saved for ${websites.map(siteDomain).filter(Boolean).map(fillScope).join(", ")}. ` +
          `A lookalike site could take the password. If this really is the same service, ask the user (question tool) to confirm and add this site to the login in Settings › Vault, or to sign in themselves with Take over.`,
      );
    }
    // The page can move on between the check above and the typing, so the tab is looked up again at that point.
    const confirmPage = async () => {
      const current = (await listTabs(tabThread, main)).find((t) => t.tabId === tab.tabId);
      return Boolean(current && websites.some((site) => matchesSite(current.url, site)));
    };
    await typeIntoTab({ threadId: tabThread, tabId: tab.tabId, text: value, via: main, confirmPage });
    log(`vault: filled ${field} for login ${login.id} on ${hostOf(tab.url)}, bot ${bot.slug}`);
    return toolJson({ filled: true, field, site: siteDomain(websites.find(site => matchesSite(tab.url, site))), tabId: tab.tabId });
  }

  async function callTool(name: string, args: ToolArgs = {}, auth: McpAuth = { botSlug: null, legacy: true }): Promise<ToolResult> {
    try {
      switch (name) {
        case "vault_list": {
          const all = await vault.list();
          const q = String(args.search ?? "").trim().toLowerCase();
          const items = all
            .filter((i) => !args.type || i.type === args.type)
            .filter((i) => !q || JSON.stringify(i).toLowerCase().includes(q))
            .map((i) =>
              i.type === "login"
                ? { id: i.id, type: "login", title: i.title, website: i.website, websites: repeatedValues(i, "website"), fillsOn: repeatedValues(i, "website").map(siteDomain).filter(Boolean).map(fillScope).join(", ") || null, username: i.username ?? "", hasPassword: i.hasPassword, apiToken: i.botCanRead === true, hints: i.hints ?? "" }
                : (({ createdAt: _c, updatedAt: _u, ...c }) => c)(i),
            );
          return toolJson({ items, note: items.length ? "Passwords are never shown. Fill them with vault_fill_password; read API tokens with vault_secret_file." : "Nothing saved. Use vault_generate_login for an authorized new signup. For user-supplied secrets use request_secret (delivery \"file\"), then vault_save_login." });
        }
        case "vault_fill_password":
          return await fill(args, "password", auth);
        case "vault_fill_username":
          return await fill(args, "username", auth);
        case "vault_generate_login": {
          const { threadId, ...input } = args;
          const bot = await botFor(threadId, auth);
          const key = auth.botSlug ?? bot.slug;
          const at = now();
          const cutoff = at - generateLoginWindowMs;
          const recent = (generatedByBot.get(key) ?? []).filter((ts) => ts > cutoff);
          if (recent.length >= generateLoginLimit) {
            if (recent.length) generatedByBot.set(key, recent);
            else generatedByBot.delete(key);
            log(`vault: rate-limited login generation, bot ${bot.slug}`);
            return toolError(`Rate limit reached: a Bot can generate at most ${generateLoginLimit} login${generateLoginLimit === 1 ? "" : "s"} per hour. Wait before generating another, or add it in Settings › Vault.`);
          }
          recent.push(at);
          generatedByBot.set(key, recent);
          let item;
          try {
            item = await vault.generateLogin(input);
          } catch (error) {
            const list = generatedByBot.get(key);
            if (list) {
              const idx = list.indexOf(at);
              if (idx !== -1) list.splice(idx, 1);
              if (list.length === 0) generatedByBot.delete(key);
            }
            throw error;
          }
          log(`vault: generated login ${item.id}, bot ${bot.slug}`);
          return toolJson({ saved: true, loginId: item.id, site: item.domain });
        }
        case "vault_save_login": {
          const bot = await botFor(args.threadId, auth);
          const website = String(args.website ?? "").trim();
          if (!siteDomain(website)) return toolError("website must be a site address like https://example.com");
          const secret = await readT3Secret(args.secretFile);
          const input: { website: string; username: string; password: string; botCanRead: boolean; title?: string; hints?: string } = { website, username: String(args.username ?? "").trim(), password: secret.value, botCanRead: args.apiToken === true };
          if (args.title) input.title = String(args.title);
          if (args.hints) input.hints = String(args.hints);
          const { item, updated } = await vault.saveLogin(input);
          await fs.rm(secret.path, { force: true }).catch(() => {});
          log(`vault: ${updated ? "updated" : "saved"} login ${item.id} for ${item.domain}${item.botCanRead ? " (api token)" : ""}, bot ${bot.slug}`);
          return toolJson({ saved: true, updated, loginId: item.id, site: item.domain, title: item.title, apiToken: item.botCanRead === true });
        }
        case "vault_secret_file": {
          const bot = await botFor(args.threadId, auth);
          const login = typeof args.loginId === "string" ? await vault.get(args.loginId, { reveal: true }) : null;
          if (!login || login.type !== "login") return toolError("No login with that id. Check vault_list.");
          if (login.botCanRead !== true) return toolError("That's a website password, which Bots never read. Fill it into the sign-in page with vault_fill_password. If it's really an API token, ask the user to turn on \"Bots can read this\" for it in Settings › Vault.");
          if (!login.password) return toolError("That login has no saved token.");
          if (!tokenDir) return toolError("Reading tokens isn't set up on this server.");
          await ready;
          await fs.mkdir(tokenDir, { recursive: true, mode: 0o700 });
          const file = path.join(tokenDir, `${ownerTag(bot.slug)}.${now().toString(36)}.${randomBytes(16).toString("hex")}`);
          // Written whole under a name no reader looks for, then renamed: a Bot never reads half a token.
          const partial = path.join(tokenDir, `.partial-${randomBytes(16).toString("hex")}`);
          try {
            await fs.writeFile(partial, login.password, { mode: 0o600, flag: "wx" });
            await fs.rename(partial, file);
          } catch (error) {
            await fs.rm(partial, { force: true }).catch(() => {});
            throw error;
          }
          removeLater(file, secretFileTtlMs);
          log(`vault: wrote token file for login ${login.id}, bot ${bot.slug}`);
          return toolJson({ file, site: siteDomain(login.website), expiresInMinutes: Math.round(secretFileTtlMs / 60000) });
        }
        case "vault_save_contact": {
          const bot = await botFor(args.threadId, auth);
          const fields = Object.fromEntries(CONTACT_FIELDS.filter((f) => f !== "title" && ((typeof args[f] === "string" && args[f].trim()) || ((f === "emails" || f === "phones") && f in args))).map((f) => [f, args[f]]));
          if (!fields.name && !fields.email && !fields.phone && !fields.emails?.length && !fields.phones?.length && !fields.street) return toolError("Give at least a name, email, phone or street.");
          const item = await vault.create({ ...fields, type: "contact" });
          log(`vault: saved contact ${item.id}, bot ${bot.slug}`);
          return toolJson({ saved: true, contactId: item.id, title: item.title });
        }
        default:
          return toolError(`Unknown tool ${name}`);
      }
    } catch (e) {
      // Errors from here never contain secrets: vault errors are generic and fill errors are ours.
      return toolError(String((e as { message?: unknown } | null | undefined)?.message ?? e));
    }
  }

  /** One JSON-RPC message → response object, or null for notifications. */
  async function handleRpc(msg: RpcMessage, auth: McpAuth = { botSlug: null, legacy: true }): Promise<RpcResponse | null> {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid request" } };
    }
    const isNotification = !("id" in msg);
    const reply = (result: unknown): RpcResponse | null => (isNotification ? null : { jsonrpc: "2.0", id: msg.id, result });
    const extra = typeof extraTools === "function" ? await extraTools() : extraTools;
    switch (msg.method) {
      case "initialize": {
        const asked = msg.params?.protocolVersion;
        return reply({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "bot", title: "Bot", version: "0.1.0" },
          instructions: "The user's Vault: saved logins, API tokens and contact info. Fill website passwords without seeing them with vault_fill_password. For an authorized new signup, check vault_list before vault_generate_login. For user-supplied secrets, use T3's request_secret (delivery \"file\"), then vault_save_login." + (extra?.instructions ? ` ${extra.instructions}` : ""),
        });
      }
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: [...TOOLS, ...(extra?.tools ?? [])] });
      case "tools/call": {
        const name = msg.params?.name;
        if (extra?.tools.some((t) => t.name === name)) {
          return reply(await extra.call(name, msg.params?.arguments ?? {}, { botFor: (threadId) => botFor(threadId, auth), auth }));
        }
        if (!TOOLS.some((t) => t.name === name)) return isNotification ? null : { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `Unknown tool: ${name}` } };
        return reply(await callTool(name, msg.params?.arguments ?? {}, auth));
      }
      default:
        if (isNotification || msg.method.startsWith("notifications/")) return null;
        return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
    }
  }

  /** Deletes every token file of a Bot (it was deleted), now rather than when they expire. */
  async function dropBotTokens(slug: string) {
    await ready;
    const removed = await sweepTokens({ slug });
    if (removed) log(`vault: removed ${removed} token file${removed === 1 ? "" : "s"} of deleted bot ${slug}`);
  }

  /** Stops the sweeper and the per-file timers (the files stay until the next start sweeps them). */
  function stop() {
    if (sweeper) clearInterval(sweeper);
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  }

  /** `ready` settles once tokenDir exists and the start-up sweep is done; await it before removing tokenDir's parent. */
  return { callTool, handleRpc, ready, sweepTokens, dropBotTokens, stop };
}
export type BotTools = ReturnType<typeof createBotTools>;

function hostOf(url: string) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/** Constant-time bearer check. */
export function bearerMatches(header: unknown, expected: string | null | undefined) {
  const m = /^Bearer\s+(.+)$/i.exec(String(header ?? ""));
  if (!m || !expected) return false;
  const a = Buffer.from(m[1].trim());
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** JSON-RPC messages one /mcp/bot request may batch; each runs after the one before it. */
export const MCP_MAX_BATCH = 16;

/** One spelling per address, IPv4-mapped ones as IPv4; "" for anything else, an address with a zone included. */
function normalizeIp(address: string): string {
  if (address.includes("%")) return "";
  switch (isIP(address)) {
    case 4: return address;
    case 6: return new SocketAddress({ address, family: "ipv6" }).address.replace(/^::ffff:(?=\d+\.)/, "");
    default: return "";
  }
}

/**
 * THREEBOT_BOT_MCP_ALLOWED_IPS: exact addresses, besides loopback, that may call /mcp/bot (T3 Code on a
 * container's host, say). No ranges and no wildcards; `ignored` holds the entries that aren't an address.
 */
export function parseMcpAllowedIps(value = ""): { ips: ReadonlySet<string>; ignored: string[] } {
  const entries = value.split(",").map((entry) => entry.trim()).filter(Boolean);
  const usable = (entry: string) => !["", "0.0.0.0", "::"].includes(normalizeIp(entry));
  return { ips: new Set(entries.filter(usable).map(normalizeIp)), ignored: entries.filter((entry) => !usable(entry)) };
}

/**
 * HTTP handler for /mcp/bot. Only local processes with the bearer may call it; requests that came
 * through a proxy or tunnel (which also arrive from 127.0.0.1) carry forwarding headers and are refused.
 * An address in `allowedIps` may call it too, but only with a Bot's own token, never the shared one.
 */
export async function handleMcpHttp(
  req: IncomingMessage,
  res: ServerResponse,
  { tools, resolveAuth, readBody, requireBot = false, allowedIps }: { tools: Pick<BotTools, "handleRpc">; resolveAuth: (token: string) => Promise<McpAuth | null>; readBody: (req: IncomingMessage, limit: number) => Promise<unknown>; /** Refuse the legacy shared bearer, which names no Bot. */ requireBot?: boolean; allowedIps?: ReadonlySet<string> },
) {
  const sendJson = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(body === undefined ? "" : JSON.stringify(body));
  };
  const remote = req.socket.remoteAddress ?? "";
  const local = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  if (fromProxy(req.headers) || (!local && !allowedIps?.has(normalizeIp(remote)))) return sendJson(403, { error: "The Bot tool server only accepts local requests." });
  const raw = /^Bearer\s+(.+)$/iu.exec(String(req.headers.authorization ?? ""))?.[1]?.trim();
  const auth = raw ? await resolveAuth(raw).catch(() => null) : null;
  if (!auth || (!local && (auth.legacy || !auth.botSlug))) return sendJson(401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
  if (requireBot && !auth.botSlug) return sendJson(403, { error: "This tool server needs the Bot's own token." });
  if (req.method !== "POST") return sendJson(405, { error: "Method not allowed" }, { allow: "POST" });

  let body: RpcMessage;
  try {
    body = await readBody(req, 1 << 20);
  } catch {
    return sendJson(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  const batch = Array.isArray(body);
  if (batch && (body as unknown[]).length === 0) return sendJson(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: empty batch" } });
  if (batch && (body as unknown[]).length > MCP_MAX_BATCH) {
    return sendJson(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: `Invalid Request: a batch may hold at most ${MCP_MAX_BATCH} messages` } });
  }
  // One message at a time: a batch can't fan out into many concurrent tool calls (deliveries, T3 reads).
  const responses: unknown[] = [];
  for (const message of (batch ? body : [body]) as RpcMessage[]) {
    if (res.destroyed) return;
    const response = await tools.handleRpc(message, auth);
    if (response) responses.push(response);
  }
  if (responses.length === 0) return sendJson(202, undefined);
  if (res.destroyed) return;
  return sendJson(200, batch ? responses : responses[0]);
}
