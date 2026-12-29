// Bring tools and Bots over from other agents:
//
// - MCP servers your agents already use (Claude, Codex, Cursor, Grok Build, OpenCode), as T3 lists them in
//   `tools.agentMcpServers`. Each becomes a plan: a free name, the values the user must type, the `${ENV}`
//   names it reads, and a warning for the deprecated SSE transport.
// - OpenClaw workspaces (`SOUL.md` → instructions, `MEMORY.md` and `memory/` → memory, `skills/` → skills) and
//   Hermes Agent homes (`~/.hermes` plus every `~/.hermes/profiles/<name>`: `SOUL.md`, memories and skills),
//   read from disk with a preview first.
//
// The filesystem readers are careful: the folder must sit under an allowed root (the home folder by default),
// every link is skipped (a link can point anywhere), each file is re-checked to be inside the folder after
// resolving, and sizes and counts are capped. Files that usually hold secrets (`.env`, `auth.json`, `*.db`,
// `credentials*`, keys) are never read, wherever they sit. A skill is its whole folder, `SKILL.md` and the
// references/scripts beside it, under the same caps a canonical skill folder is projected with. Nothing is
// written until the user picks what to import.
//
// Two passes: first every selected Bot reads its instructions, memory and `SKILL.md`; only then do the support
// files of the skill folders come in. A Bot later in the list therefore never loses its `SKILL.md` to the
// hundreds of files a catalogue-like skill of an earlier Bot would spend the budget on.

import { createHash } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import { lstat, open, readdir, realpath, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SYNC_MAX_DEPTH, SYNC_MAX_FILES_PER_SKILL, SYNC_MAX_SKILL_BYTES } from "./bot-skills-sync.mts";
import { validServerName, type McpServerInput, type McpValueInput } from "./mcp-servers.mts";
import type { AgentMcpServerImport } from "./t3-extended-rpc.mts";

// ---------- MCP servers from other agents ----------

const RESERVED_NAMES = new Set(["t3-code", "t3-code-direct", "bot"]);

/**
 * A server name T3 accepts that no existing server has: lowercase letters, digits, - and _, starting with a
 * letter, up to 48 characters, with `-2`, `-3`, … added until it's free.
 */
export function suggestMcpServerName(raw: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  let base = raw.toLowerCase().normalize("NFKD").replace(/[^\x00-\x7f]/g, "").replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+/g, "-").replace(/-$/, "");
  if (!base) base = "mcp";
  base = base.slice(0, 48);
  const free = (name: string) => validServerName(name) && !used.has(name) && !RESERVED_NAMES.has(name);
  if (free(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const suffix = `-${n}`;
    const name = base.slice(0, 48 - suffix.length).replace(/-$/, "") + suffix;
    if (free(name)) return name;
  }
  throw new Error("No free server name.");
}

export type AgentMcpImportPlan = {
  key: string;
  agent: string;
  originalName: string;
  /** The name it would be saved under: free among existing servers and the other plans. */
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  valuesToEnter: string[];
  envReferences: string[];
  warnings: string[];
};

const AGENT_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex", cursor: "Cursor", grok: "Grok Build", opencode: "OpenCode" };
export const agentLabel = (agent: string) => AGENT_LABELS[agent] ?? agent;

/** Plans for each server found, named so none collides with an existing server or another plan. */
export function planAgentMcpImports(found: readonly AgentMcpServerImport[], existingNames: Iterable<string>): AgentMcpImportPlan[] {
  const taken = new Set(existingNames);
  const seen = new Set<string>();
  const plans: AgentMcpImportPlan[] = [];
  for (const server of found) {
    // The same server in two agents (same command or address) is offered once.
    const identity = server.transport === "stdio" ? `stdio:${server.command} ${(server.args ?? []).join(" ")}` : `http:${server.url}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    const name = suggestMcpServerName(server.name, taken);
    taken.add(name);
    const warnings: string[] = [];
    if (server.transport === "sse") warnings.push("This server uses the deprecated SSE transport. It's imported as HTTP; if it doesn't connect, ask its maker for the Streamable HTTP address.");
    if (server.envReferences.length) warnings.push(`Reads ${server.envReferences.map((env) => `\${${env}}`).join(", ")} from the environment T3 Code runs in.`);
    plans.push({
      key: `${server.agent}:${server.name}`, agent: server.agent, originalName: server.name, name,
      transport: server.transport === "stdio" ? "stdio" : "http",
      ...(server.command ? { command: server.command } : {}), ...(server.args ? { args: server.args } : {}), ...(server.url ? { url: server.url } : {}),
      valuesToEnter: server.valuesToEnter, envReferences: server.envReferences, warnings,
    });
  }
  return plans;
}

/**
 * The server to save for a plan. Each value the user typed goes in as a secret (env for stdio, headers for
 * HTTP); a value left empty is an error, since the server wouldn't start without it.
 */
export function planToServerInput(plan: AgentMcpImportPlan, values: Record<string, unknown> = {}): McpServerInput {
  const entered: Record<string, McpValueInput> = {};
  for (const name of plan.valuesToEnter) {
    const value = values[name];
    if (typeof value !== "string" || !value.trim()) throw Object.assign(new Error(`Enter ${name} for ${plan.name}.`), { status: 400 });
    entered[name] = { secret: value.trim() };
  }
  if (plan.transport === "stdio") return { enabled: true, command: plan.command ?? "", args: plan.args ?? [], env: entered };
  return { enabled: true, url: plan.url ?? "", headers: entered };
}

// ---------- OpenClaw & Hermes workspaces ----------

export type WorkspaceSource = "openclaw" | "hermes";
export type ImportedFile = { name: string; text: string };
/** One file beside a skill's `SKILL.md`, at its path inside the skill folder (`"scripts/build.py"`). */
export type ImportedSkillFile = { path: string; text: string };
/** A memory file, with the opaque key its row in the preview carries. */
export type ImportedMemoryFile = ImportedFile & { key: string; /** Every key a row groups: identical copies Hermes keeps in two places. */ keys?: string[] };
/** A skill is its `SKILL.md` and, for a skill folder, every file that ships with it. */
export type ImportedSkill = ImportedFile & { key: string; files?: ImportedSkillFile[] };
/** The same skill as it is written: the key is only the browser's way of naming it. */
export type WritableSkill = ImportedFile & { files?: ImportedSkillFile[] };
export type ImportSkip = { path: string; reason: "link" | "outside" | "too-large" | "unsupported" | "limit" | "unreadable" | "secret" };

/**
 * What to import from one category (skills or memory) of one Bot. `all` keeps everything except the listed
 * keys; `only` keeps just the listed ones, so an empty list keeps nothing. Both carry keys, never paths:
 * the importer always discovers the files again and compares keys, it never turns one back into a path.
 */
export type CategorySelection = { mode: "all"; exclude: string[] } | { mode: "only"; include: string[] };
export type BotSelection = { botKey: string; skills?: CategorySelection; memory?: CategorySelection };

/** A key names one entry inside a Bot; the path it hashes never travels back to the server. */
export const SKILL_KEY = /^s_[A-Za-z0-9_-]{43}$/;
export const MEMORY_KEY = /^m_[A-Za-z0-9_-]{43}$/;
const keyOfPath = (kind: "skill" | "memory", relativePath: string) =>
  `${kind === "skill" ? "s" : "m"}_${createHash("sha256").update(`${kind}\0${relativePath}`).digest("base64url")}`;
/** `s_…` for `skills/<name>/SKILL.md`, its path relative to the Bot's own folder, with `/` separators. */
export const skillKey = (relativePath: string) => keyOfPath("skill", relativePath);
/** `m_…` for `MEMORY.md`, `memories/MEMORY.md`, `memory/notes.md`… */
export const memoryKey = (relativePath: string) => keyOfPath("memory", relativePath);

/** What the browser is sent of one memory file: a bounded, sanitized fragment, never the whole text. */
export type PreviewMemoryItem = { key: string; keys?: string[]; name: string; preview: string; truncated: boolean; bytes: number };
/** What the browser is sent of one skill: what a row shows, and never the text of `SKILL.md` or its files. */
export type PreviewSkillItem = { key: string; name: string; description: string; supportFileCount: number; files?: Array<{ path: string }> };

/** The preview caps: enough to read a header, never a reason to send megabytes to the browser. */
export const PREVIEW_LIMITS = {
  memoryChars: 1024, instructionsChars: 1024, skillNameChars: 120, skillDescriptionChars: 300,
  /** Preview text of every memory file in one answer, added up. */
  memoryBytes: 256 * 1024,
} as const;

export type ImportedBotDraft = {
  /** Stable within one preview: the bot's folder relative to the root. */
  key: string;
  name: string;
  instructions: string;
  memory: ImportedMemoryFile[];
  skills: ImportedSkill[];
  /** Support files that come along with this Bot's skills, and how many of them were left out. */
  skillFiles: number;
  color: string | null;
  /** Files this Bot had that the preview left out, and how many of them were memory, skills or skill files. */
  skipped: ImportSkip[];
  skippedTruncated?: boolean;
  skippedMemory: number;
  skippedSkills: number;
  skippedSkillFiles: number;
  /** Entries the user left out, told apart from what the import couldn't read. */
  excludedSkills?: number;
  excludedMemory?: number;
  /** Parts of this Bot the budget kept from the preview, so the dialog can offer to read it alone. */
  incomplete?: { bot?: boolean; skills?: boolean; memory?: boolean };
};
/** Keys found for each Bot, so a selection that no longer matches the disk is caught before anything is written. */
export type DiscoveredKeys = Map<string, { skills: Set<string>; memory: Set<string> }>;
export type WorkspacePreview = {
  source: WorkspaceSource; root: string; bots: ImportedBotDraft[]; skipped: ImportSkip[]; skippedTruncated?: boolean;
  /** Never sent to the browser: it only exists to check selections on import. */
  discovered?: DiscoveredKeys;
};
/** Only read the Bots (and the entries) picked for an import, so the budget isn't spent on the rest. */
export type WorkspaceOptions = { keys?: readonly string[]; selections?: readonly BotSelection[] };

export const IMPORT_LIMITS = {
  fileBytes: 256 * 1024, totalBytes: 4 * 1024 * 1024, files: 400, bots: 50, skipped: 500,
  // A skill folder is read under the very caps its projection enforces (`bot-skills-sync.mts`): read past them,
  // the folder would be written and then refused by the sync, so a Bot would keep a skill no harness reads.
  skillDepth: SYNC_MAX_DEPTH, skillFiles: SYNC_MAX_FILES_PER_SKILL, skillBytes: SYNC_MAX_SKILL_BYTES,
  // Files one skill folder may list before the importer stops looking. A folder a script filled with hundreds of
  // thousands of entries costs the same as one with a couple of thousand, and 49 of them come over anyway.
  skillScan: 2000,
} as const;
const TEXT_FILE = /\.(md|markdown|txt|json)$/i;
/** Text, code, configuration and templates a skill may ship beside its `SKILL.md`; anything else stays behind. */
const SKILL_SUPPORT_FILE = /\.(md|markdown|txt|rst|py|sh|bash|zsh|js|mjs|cjs|ts|mts|cts|rb|go|rs|ps1|bat|cmd|sql|json|jsonl|yaml|yml|toml|ini|cfg|csv|tsv|xml|html|htm|css|svg|j2|jinja|jinja2|tmpl)$/i;
/** Names that usually hold keys, tokens or databases: never read, only reported, so they can go to the Vault. */
const SECRET_FILE = /^(?:\.env(?:\..*)?|.*\.env|auth\.json|state\.db.*|credentials.*|secrets?\.(?:json|ya?ml|toml|ini|cfg|txt|env)|tokens?\.(?:json|ya?ml|toml|ini|txt)|.*\.(?:db|db-wal|db-shm|sqlite\d?|sqlite\d?-.*|key|pem|p12|pfx|crt|keystore))$/i;
export const isSecretFileName = (name: string) => SECRET_FILE.test(name);

/** A character before a mention: `a.py` inside `data.py` is another file, `./scripts/a.py` names this one. */
const MENTION_BEFORE = /[a-z0-9_.-]/;
/** A character after it: `z.pyc` doesn't mention `z.py`, while `z.py.` at the end of a sentence is fine. */
const MENTION_AFTER = /[a-z0-9_-]/;

/**
 * Whether `lowerText` mentions `lowerNeedle` as a whole token: the paths and names a `SKILL.md` talks about.
 * `indexOf` in a loop, so no `SKILL.md` can make this expensive, with a boundary check on each side so `a.py`
 * is never found inside `data.py`. Both sides come in lowercased: a skill's text is folded once, not per file.
 */
function mentionsToken(lowerText: string, lowerNeedle: string): boolean {
  if (!lowerNeedle) return false;
  for (let at = lowerText.indexOf(lowerNeedle); at !== -1; at = lowerText.indexOf(lowerNeedle, at + 1)) {
    if (!MENTION_BEFORE.test(lowerText[at - 1] ?? "") && !MENTION_AFTER.test(lowerText[at + lowerNeedle.length] ?? "")) return true;
  }
  return false;
}

export function defaultWorkspaceRoot(source: WorkspaceSource, home = os.homedir()) {
  return source === "openclaw" ? path.join(home, ".openclaw", "workspace") : path.join(home, ".hermes");
}

const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });
const inside = (root: string, target: string) => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** What a file left out would have been, so a Bot's counts never take a secret or an image for either. */
type SkipRead = "memory" | "skill" | "skill-file";
type SkipNote = { skip: ImportSkip; read: SkipRead | null; owner: string | null };
/** Skips one Bot had that the retained list had no room for: its counts stay exact anyway. */
type DroppedSkips = { total: number; memory: number; skills: number; skillFiles: number; limit: number; limitMemory: number; limitSkills: number };
const noSkips = (): DroppedSkips => ({ total: 0, memory: 0, skills: 0, skillFiles: 0, limit: 0, limitMemory: 0, limitSkills: 0 });
/** One strict UTF-8 decoder for every read: a byte sequence that isn't text is not imported as if it were. */
const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** A skill found in a workspace, where it sits so its support files can be read afterwards, and its key. */
type FoundSkill = { key: string; name: string; text: string; sourceDir: string | null };

/** What one Bot's selection keeps of one category; `null` keeps everything. */
type Picks = { skills: CategorySelection | null; memory: CategorySelection | null };
const keepsKey = (selection: CategorySelection | null, key: string) =>
  !selection || (selection.mode === "all" ? !selection.exclude.includes(key) : selection.include.includes(key));
const namesKey = (selection: CategorySelection | null, key: string) =>
  Boolean(selection) && (selection!.mode === "all" ? selection!.exclude.includes(key) : selection!.include.includes(key));

/** A reader bound to one real folder that refuses links and anything that resolves outside it. */
async function openRoot(rawRoot: string, allowedRoots: readonly string[]) {
  if (typeof rawRoot !== "string" || !path.isAbsolute(rawRoot)) throw failure("Choose a folder by its full path.");
  let root: string;
  try { root = await realpath(path.resolve(rawRoot)); } catch { throw failure("That folder doesn't exist.", 404); }
  const info = await lstat(root);
  if (!info.isDirectory()) throw failure("That isn't a folder.");
  const allowed = await Promise.all(allowedRoots.map((candidate) => realpath(candidate).catch(() => path.resolve(candidate))));
  if (!allowed.some((candidate) => inside(candidate, root))) throw failure("Import only from folders in your home folder.", 403);

  const notes: SkipNote[] = [];
  const noted = new Set<string>();
  const dropped = new Map<string, DroppedSkips>();
  // Who is being read right now. A Bot's skips can't be told apart by their position in `notes`: the support
  // files of one Bot are read after the instructions, memory and `SKILL.md` of the next one.
  let owner: string | null = null;
  // What the Bot being read keeps: set before each Bot, reset to everything for the reads that follow.
  let picks: Picks = { skills: null, memory: null };
  // Every key found for each Bot (whether kept or not), and the entries its selection left out.
  const discovered = new Map<string, { skills: Set<string>; memory: Set<string> }>();
  const excluded = new Map<string, { skills: number; memory: number }>();
  let files = 0, bytes = 0;
  const rel = (target: string) => path.relative(root, target).split(path.sep).join("/") || ".";
  const discoveredFor = (key: string) => {
    let entry = discovered.get(key);
    if (!entry) { entry = { skills: new Set(), memory: new Set() }; discovered.set(key, entry); }
    return entry;
  };
  const excludedFor = (key: string) => {
    let entry = excluded.get(key);
    if (!entry) { entry = { skills: 0, memory: 0 }; excluded.set(key, entry); }
    return entry;
  };
  const droppedFor = (key: string) => {
    let entry = dropped.get(key);
    if (!entry) { entry = noSkips(); dropped.set(key, entry); }
    return entry;
  };

  /** Report an entry left out, once, at most `IMPORT_LIMITS.skipped` times for the whole preview. */
  function note(target: string, reason: ImportSkip["reason"], read: SkipRead | null = null) {
    const skip: ImportSkip = { path: rel(target), reason };
    const key = `${skip.path}\u0000${reason}`;
    if (noted.has(key)) return;
    if (notes.length >= IMPORT_LIMITS.skipped) {
      const lost = droppedFor(owner ?? "");
      lost.total++;
      if (read === "memory") lost.memory++;
      if (read === "skill") lost.skills++;
      if (read === "skill-file") lost.skillFiles++;
      if (reason === "limit") {
        lost.limit++;
        if (read === "memory") lost.limitMemory++;
        if (read === "skill") lost.limitSkills++;
      }
      return;
    }
    noted.add(key);
    notes.push({ skip, read, owner });
  }

  /**
   * Whether `target` (a path built from the root and directory entries) is a real entry inside the root.
   * `pattern` is the kind of file the caller takes, and `room` is what a skill has left for it, if anything.
   */
  async function check(target: string, kind: "file" | "dir", read: SkipRead | null = null, pattern: RegExp = TEXT_FILE, room?: number): Promise<boolean> {
    // A folder is never one memory file, one skill or one of its files, whatever it was reached for.
    const counted = kind === "file" ? read : null;
    let stats;
    try { stats = await lstat(target); } catch { return false; }
    if (stats.isSymbolicLink()) { note(target, "link", counted); return false; }
    // A folder above could have been swapped for a link: the resolved path must still be inside.
    let real: string;
    try { real = await realpath(target); } catch { note(target, "unreadable", counted); return false; }
    if (!inside(root, real)) { note(target, "outside", counted); return false; }
    if (kind === "dir") return stats.isDirectory();
    if (!stats.isFile()) return false;
    if (isSecretFileName(path.basename(target))) { note(target, "secret"); return false; }
    if (!pattern.test(target)) { note(target, "unsupported"); return false; }
    if (stats.size > IMPORT_LIMITS.fileBytes) { note(target, "too-large", counted); return false; }
    if (room !== undefined && stats.size > room) { note(target, "limit", counted); return false; }
    if (files >= IMPORT_LIMITS.files || bytes + stats.size > IMPORT_LIMITS.totalBytes) { note(target, "limit", counted); return false; }
    return true;
  }

  /**
   * A file's text. The handle refuses a link swapped in since the check above, and the name is checked against
   * the open handle afterwards (Node has no `openat2` / `RESOLVE_BENEATH` on any platform, so this is the same
   * mitigation `bot-skills-sync.mts` uses: re-check identity after opening, matching `(ino, dev)`). The bytes
   * must decode as UTF-8 and hold no NUL at all, so a binary wearing a `.py` or `.txt` name never comes over.
   * The read is bounded by the per-file cap and what's left of the whole budget, so a file that grew in between
   * can't get past either.
   */
  async function text(target: string, read: SkipRead | null = null, pattern: RegExp = TEXT_FILE, room?: number): Promise<string | null> {
    if (!(await check(target, "file", read, pattern, room))) return null;
    let handle: FileHandle | null = null;
    try {
      handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const stats = await handle.stat();
      if (!stats.isFile()) return null;
      const named = await lstat(target).catch(() => null);
      const real = await realpath(target).catch(() => null);
      if (named?.isSymbolicLink()) { note(target, "link", read); return null; }
      if (!named || !real || !inside(root, real)) { note(target, "unreadable", read); return null; }
      if (stats.ino > 0 && named.ino !== stats.ino) { note(target, "unreadable", read); return null; }
      if (stats.dev > 0 && named.dev !== stats.dev) { note(target, "unreadable", read); return null; }
      if (stats.size > IMPORT_LIMITS.fileBytes) { note(target, "too-large", read); return null; }
      if (room !== undefined && stats.size > room) { note(target, "limit", read); return null; }
      const roomLeft = room === undefined ? IMPORT_LIMITS.fileBytes : Math.max(0, room);
      const budget = Math.min(IMPORT_LIMITS.fileBytes, roomLeft, Math.max(0, IMPORT_LIMITS.totalBytes - bytes));
      const buffer = Buffer.alloc(budget + 1);
      let length = 0;
      while (length < buffer.length) {
        const chunk = await handle.read(buffer, length, buffer.length - length, null);
        if (!chunk.bytesRead) break;
        length += chunk.bytesRead;
      }
      if (length > budget) { note(target, length > IMPORT_LIMITS.fileBytes ? "too-large" : "limit", read); return null; }
      const raw = buffer.subarray(0, length);
      // A binary wearing a text name is not an eligible file left out: it is not text at all.
      if (raw.includes(0)) { note(target, "unsupported"); return null; }
      let decoded: string;
      try { decoded = UTF8.decode(raw); } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        note(target, "unsupported");
        return null;
      }
      files++; bytes += length;
      return decoded.replace(/\r\n/g, "\n");
    } catch (error) {
      note(target, (error as NodeJS.ErrnoException).code === "ELOOP" ? "link" : "unreadable", read);
      return null;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  /** Entry names in a folder inside the root, sorted; `keep` leaves out the entries not asked for. */
  async function entries(dir: string, keep?: (name: string) => boolean): Promise<{ files: string[]; dirs: string[] }> {
    if (!(await check(dir, "dir"))) return { files: [], dirs: [] };
    const out = { files: [] as string[], dirs: [] as string[] };
    let listing: Dirent[];
    try { listing = await readdir(dir, { withFileTypes: true }); } catch { return out; }
    for (const entry of listing.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".")) continue;
      if (keep && !keep(entry.name)) continue;
      if (entry.isSymbolicLink()) { note(path.join(dir, entry.name), "link"); continue; }
      if (entry.isDirectory()) out.dirs.push(entry.name);
      else if (entry.isFile()) out.files.push(entry.name);
    }
    return out;
  }

  /**
   * An entry found under `botDir`, by its key relative to the Bot's own folder. A key the selection names is
   * checked to still exist (nothing is read: the user left it out), so a preview that no longer matches the
   * disk is caught before anything is written. A key left out of the selection costs no read, no support-file
   * walk, no slot of the file or byte budget and no skip: it is a decision, not something that went wrong.
   */
  async function wants(kind: "skill" | "memory", target: string, botDir: string): Promise<{ key: string; wanted: boolean; exists: boolean }> {
    const key = keyOfPath(kind, path.relative(botDir, target).split(path.sep).join("/"));
    const selection = kind === "skill" ? picks.skills : picks.memory;
    const wanted = keepsKey(selection, key);
    const named = namesKey(selection, key);
    // A left-out entry costs no read, only a check that a regular file is really there: symlinks and folders
    // are never counted as discovered entries, and a key whose file went away is caught before anything is imported.
    if (named || !wanted) {
      const info = await lstat(target).catch(() => null);
      if (!info?.isFile()) return { key, wanted: false, exists: false };
    }
    const seen = discoveredFor(owner ?? "");
    (kind === "skill" ? seen.skills : seen.memory).add(key);
    if (!wanted) excludedFor(owner ?? "")[kind === "skill" ? "skills" : "memory"] += 1;
    return { key, wanted, exists: true };
  }

  /** Every Markdown file in a folder (one level), as memory or skill files. */
  async function markdownIn(dir: string, botDir: string, read: SkipRead = "memory"): Promise<ImportedMemoryFile[]> {
    const { files: names } = await entries(dir);
    const out: ImportedMemoryFile[] = [];
    for (const name of names) {
      const target = path.join(dir, name);
      if (isSecretFileName(name)) { note(target, "secret"); continue; }
      if (!/\.(md|markdown|txt)$/i.test(name)) { note(target, "unsupported"); continue; }
      const { key, wanted } = await wants("memory", target, botDir);
      if (!wanted) continue;
      const value = await text(target, read);
      if (value !== null) out.push({ key, name, text: value });
    }
    return out;
  }

  /** One named memory file at the Bot's own level (`MEMORY.md`, `USER.md`), when the selection keeps it. */
  async function memoryNamed(botDir: string, name: string): Promise<ImportedMemoryFile | null> {
    const target = path.join(botDir, name);
    const { key, wanted } = await wants("memory", target, botDir);
    if (!wanted) return null;
    const value = await text(target, "memory");
    return value === null ? null : { key, name, text: value };
  }

  /** Skills: `skills/<name>/SKILL.md`, or a loose `skills/<name>.md`. */
  async function skillsIn(dir: string, botDir: string, read: SkipRead = "skill"): Promise<FoundSkill[]> {
    const { files: loose, dirs } = await entries(dir);
    const out: FoundSkill[] = [];
    for (const name of dirs) {
      const target = path.join(dir, name, "SKILL.md");
      const { key, wanted } = await wants("skill", target, botDir);
      if (!wanted) continue;
      const value = await text(target, read);
      if (value !== null) out.push({ key, name, text: value, sourceDir: path.join(dir, name) });
    }
    for (const name of loose.filter((n) => /\.md$/i.test(n))) {
      const target = path.join(dir, name);
      if (isSecretFileName(name)) { note(target, "secret"); continue; }
      const { key, wanted } = await wants("skill", target, botDir);
      if (!wanted) continue;
      const value = await text(target, read);
      if (value !== null) out.push({ key, name: name.replace(/\.md$/i, ""), text: value, sourceDir: null });
    }
    return out;
  }

  /**
   * Hermes skills: `skills/<name>/SKILL.md` and loose `skills/<name>.md` as above, plus the category folders
   * Hermes groups them in, `skills/<category>/<name>/SKILL.md` (one level). A name seen twice gets its category.
   */
  async function nestedSkillsIn(dir: string, botDir: string, read: SkipRead = "skill"): Promise<FoundSkill[]> {
    const { files: loose, dirs } = await entries(dir);
    const out: FoundSkill[] = [];
    const taken = new Set<string>();
    const add = (name: string, found: FoundSkill, category?: string) => {
      let unique = name;
      if (taken.has(unique.toLowerCase()) && category) unique = `${category}-${name}`;
      for (let n = 2; taken.has(unique.toLowerCase()); n++) unique = `${name}-${n}`;
      taken.add(unique.toLowerCase());
      out.push({ ...found, name: unique });
    };
    for (const name of dirs) {
      const own = path.join(dir, name, "SKILL.md");
      const direct = await wants("skill", own, botDir);
      if (!direct.wanted && direct.exists) continue;
      if (direct.wanted) {
        const value = await text(own, read);
        if (value !== null) { add(name, { key: direct.key, name, text: value, sourceDir: path.join(dir, name) }); continue; }
      }
      // Not this folder's own SKILL.md: Hermes' category folders hold their skills one level down, and each of
      // them is left out by its own key, never by the folder's.
      for (const inner of (await entries(path.join(dir, name))).dirs) {
        const target = path.join(dir, name, inner, "SKILL.md");
        const { key, wanted } = await wants("skill", target, botDir);
        if (!wanted) continue;
        const value = await text(target, read);
        if (value !== null) add(inner, { key, name: inner, text: value, sourceDir: path.join(dir, name, inner) }, name);
      }
    }
    for (const name of loose.filter((n) => /\.md$/i.test(n))) {
      const target = path.join(dir, name);
      if (isSecretFileName(name)) { note(target, "secret"); continue; }
      const { key, wanted } = await wants("skill", target, botDir);
      if (!wanted) continue;
      const value = await text(target, read);
      if (value !== null) add(name.replace(/\.md$/i, ""), { key, name: name.replace(/\.md$/i, ""), text: value, sourceDir: null });
    }
    return out;
  }

  /**
   * The files that come beside a skill's `SKILL.md`: `references/`, `scripts/`, `templates/`… as text, code and
   * configuration. Anything a projected copy couldn't take is left out and reported: a link, a secret, a binary
   * or an image, a folder that would fold into another name, a path deeper than the projection reads, or one
   * past the file and byte caps a canonical skill is held to (`SYNC_MAX_*`). Only `SKILL.md` itself is skipped
   * without a word: it was read in the first pass.
   *
   * The folder is listed before any body is read, so a skill with more files than the caps allow keeps the ones
   * its `SKILL.md` mentions: by their path first, then by their name, then the rest, alphabetical in each group.
   * Its text is the `SKILL.md` read in the first pass.
   */
  async function skillFilesIn(dir: string, skillText: string, skillTextBytes: number): Promise<ImportedSkillFile[]> {
    const out: ImportedSkillFile[] = [];
    // Two paths that one filesystem keeps apart and another folds into one can't be projected faithfully.
    const taken = new Set<string>(["skill.md"]);
    const folders = new Set<string>();
    type Candidate = { target: string; relative: string; name: string; index: number };
    const candidates: Candidate[] = [];
    let full = false;
    const walk = async (folder: string, prefix: string, depth: number): Promise<void> => {
      // `depth` is how many folders sit between the skill and this one, so a file here has `depth + 1` segments.
      const listed = await entries(folder);
      for (const name of listed.files) {
        if (full) return;
        const target = path.join(folder, name);
        const relative = prefix ? `${prefix}/${name}` : name;
        if (!prefix && name === "SKILL.md") continue;
        const folded = relative.normalize("NFC").toLowerCase();
        if (name.toLowerCase() === "skill.md") { note(target, "unsupported"); continue; }
        const problem = skillSegmentProblem(name);
        if (problem) { note(target, "unsupported"); continue; }
        if (depth + 1 > IMPORT_LIMITS.skillDepth) { note(target, "unsupported"); continue; }
        if (taken.has(folded) || folders.has(folded)) { note(target, "unsupported"); continue; }
        if (isSecretFileName(name)) { note(target, "secret"); continue; }
        if (!SKILL_SUPPORT_FILE.test(name)) { note(target, "unsupported"); continue; }
        // Listing a folder is cheap; reading every body in a folder of a million entries is not.
        if (candidates.length >= IMPORT_LIMITS.skillScan) { note(target, "limit", "skill-file"); full = true; return; }
        taken.add(folded);
        candidates.push({ target, relative, name, index: candidates.length });
      }
      for (const name of listed.dirs) {
        if (full) return;
        const target = path.join(folder, name);
        const relative = prefix ? `${prefix}/${name}` : name;
        // A folder is not a skill file: it is reported once and never counted as one.
        const folded = relative.normalize("NFC").toLowerCase();
        if (skillSegmentProblem(name) || taken.has(folded) || folders.has(folded)) { note(target, "unsupported"); continue; }
        if (depth + 1 >= IMPORT_LIMITS.skillDepth) { note(target, "unsupported"); continue; }
        folders.add(folded);
        await walk(target, relative, depth + 1);
      }
    };
    await walk(dir, "", 0);

    // What `SKILL.md` talks about is what a Bot will reach for, so it is read first. The sort is stable within a
    // group: the alphabetical order the folder was listed in is kept, so the same skill imports the same way.
    const lower = skillText.toLowerCase();
    const ordered = candidates
      .map((candidate) => ({
        ...candidate,
        priority: mentionsToken(lower, candidate.relative.toLowerCase()) ? 0
          : mentionsToken(lower, candidate.name.toLowerCase()) ? 1 : 2,
      }))
      .sort((a, b) => a.priority - b.priority || a.index - b.index);

    let count = 1, skillBytes = skillTextBytes;
    for (const candidate of ordered) {
      if (count >= IMPORT_LIMITS.skillFiles) { note(candidate.target, "limit", "skill-file"); continue; }
      // A file that turns out to be a binary or too large takes no slot: the next one gets its chance.
      const value = await text(candidate.target, "skill-file", SKILL_SUPPORT_FILE, IMPORT_LIMITS.skillBytes - skillBytes);
      if (value === null) continue;
      const size = Buffer.byteLength(value);
      if (skillBytes + size > IMPORT_LIMITS.skillBytes) { note(candidate.target, "limit", "skill-file"); continue; }
      count++; skillBytes += size;
      out.push({ path: candidate.relative, text: value });
    }
    // `skill.files` reads like the folder it came from, whatever order the files had to be read in.
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Pass 2 for one Bot: the support files of each skill folder, in the order its skills were found. */
  async function withSkillFiles(found: readonly FoundSkill[]): Promise<ImportedSkill[]> {
    const skills: ImportedSkill[] = found.map((skill) => ({ key: skill.key, name: skill.name, text: skill.text }));
    for (const [index, skill] of found.entries()) {
      if (!skill.sourceDir) continue;
      const files = await skillFilesIn(skill.sourceDir, skill.text, Buffer.byteLength(skill.text));
      if (files.length) skills[index].files = files;
    }
    return skills;
  }

  /** Everything noted for one owner, whether or not the retained skip list had room for it. */
  function forOwner(key: string | null) {
    const mine = notes.filter((entry) => entry.owner === key);
    const lost = dropped.get(key ?? "") ?? noSkips();
    const left = excluded.get(key ?? "") ?? { skills: 0, memory: 0 };
    return {
      skipped: mine.map((entry) => entry.skip),
      skippedMemory: mine.filter((entry) => entry.read === "memory").length + lost.memory,
      skippedSkills: mine.filter((entry) => entry.read === "skill").length + lost.skills,
      skippedSkillFiles: mine.filter((entry) => entry.read === "skill-file").length + lost.skillFiles,
      truncated: lost.total > 0,
      hitLimit: mine.some((entry) => entry.skip.reason === "limit") || lost.limit > 0,
      // A limit only in one category says which part of this Bot the preview couldn't show.
      limitMemory: mine.some((entry) => entry.skip.reason === "limit" && entry.read === "memory") || lost.limitMemory > 0,
      limitSkills: mine.some((entry) => entry.skip.reason === "limit" && entry.read === "skill") || lost.limitSkills > 0,
      excludedSkills: left.skills,
      excludedMemory: left.memory,
    };
  }

  return {
    root, rel, note, text, entries, markdownIn, memoryNamed, skillsIn, nestedSkillsIn, skillFilesIn, withSkillFiles, forOwner,
    /** Who the next read belongs to: a Bot's skips are its own, even when they arrive in two passes. */
    own: (key: string | null) => { owner = key; },
    /** What the next Bot keeps; `null` on either side keeps everything. */
    pick: (skills: CategorySelection | null, memory: CategorySelection | null) => { picks = { skills, memory }; },
    /** Everything found for each Bot, kept and left out alike. */
    discovered: () => discovered,
    skips: () => notes.map((entry) => entry.skip),
    /** Whether at least one skip was dropped because the retained list was full. */
    truncated: () => [...dropped.values()].some((entry) => entry.total > 0),
  };
}

/** A name from `IDENTITY.md` (`Name: …` or a `# heading`), else the fallback. */
export function nameFromIdentity(identity: string | null, fallback: string): string {
  if (identity) {
    const field = /^\s*[-*]?\s*\**name\**\s*:\s*\**(.+?)\**\s*$/im.exec(identity);
    const heading = /^#\s+(.+)$/m.exec(identity);
    const name = (field?.[1] ?? heading?.[1] ?? "").trim();
    if (name && name.length <= 60) return name;
  }
  return fallback;
}

const join = (...parts: Array<string | null | undefined>) => parts.map((part) => part?.trim()).filter(Boolean).join("\n\n");

/** The parts of a Bot the preview couldn't read, only the ones that happened. */
const incompleteParts = (bot: boolean, skills: boolean, memory: boolean) =>
  bot || skills || memory
    ? { ...(bot ? { bot: true } : {}), ...(skills ? { skills: true } : {}), ...(memory ? { memory: true } : {}) }
    : undefined;

/** An OpenClaw workspace is one Bot: its soul is the instructions, its memory and skills come along. */
export async function previewOpenClaw(rawRoot: string, allowedRoots: readonly string[] = [os.homedir()], options?: WorkspaceOptions): Promise<WorkspacePreview> {
  const fs = await openRoot(rawRoot, allowedRoots);
  // The workspace is the one Bot: when it wasn't picked, there is nothing to read.
  if (options?.keys && !options.keys.includes(".")) return { source: "openclaw", root: fs.root, bots: [], skipped: [] };
  const selection = new Map((options?.selections ?? []).map((picked) => [picked.botKey, picked])).get(".");
  fs.own(".");
  fs.pick(selection?.skills ?? null, selection?.memory ?? null);
  const at = (name: string) => path.join(fs.root, name);
  const soul = await fs.text(at("SOUL.md"));
  const agents = await fs.text(at("AGENTS.md"));
  const identity = await fs.text(at("IDENTITY.md"));
  const user = await fs.text(at("USER.md"));
  const memoryFile = await fs.memoryNamed(fs.root, "MEMORY.md");
  const memory = [...(memoryFile !== null ? [memoryFile] : []), ...(await fs.markdownIn(at("memory"), fs.root))];
  const found = await fs.skillsIn(at("skills"), fs.root);
  // The skills' own files come after everything the Bot needs to be a Bot, all of it under the same budget.
  const skills = await fs.withSkillFiles(found);
  const instructions = join(soul, agents, user ? `## About the user\n\n${user}` : null);
  const own = fs.forOwner(".");
  const incomplete = incompleteParts(own.hitLimit && !instructions && !memory.length && !skills.length, own.limitSkills, own.limitMemory);
  const bots: ImportedBotDraft[] = instructions || memory.length || skills.length || own.excludedSkills || own.excludedMemory
    ? [{
      key: ".", name: nameFromIdentity(identity, "OpenClaw"), instructions, memory, skills, color: null,
      skillFiles: skills.reduce((total, skill) => total + (skill.files?.length ?? 0), 0),
      skipped: own.skipped, skippedMemory: own.skippedMemory, skippedSkills: own.skippedSkills, skippedSkillFiles: own.skippedSkillFiles,
      ...(own.truncated ? { skippedTruncated: true } : {}),
      ...(own.excludedSkills ? { excludedSkills: own.excludedSkills } : {}),
      ...(own.excludedMemory ? { excludedMemory: own.excludedMemory } : {}),
      ...(incomplete ? { incomplete } : {}),
    }]
    : [];
  return { source: "openclaw", root: fs.root, bots, skipped: fs.skips(), ...(fs.truncated() ? { skippedTruncated: true } : {}), discovered: fs.discovered() };
}

/**
 * Hermes Agent keeps one agent per home: `~/.hermes` itself, and each profile under `~/.hermes/profiles/<name>/`
 * (same layout). Each one with something to bring becomes a Bot: `SOUL.md` (plus `IDENTITY.md` / `PERSONA.md`)
 * is its instructions; `memories/` (current Hermes), a root `MEMORY.md` / `USER.md` (older Hermes) and `memory/`
 * are its memory, each file once; `skills/` (with Hermes' category folders) are its skills. The folder picked can
 * also be one profile. `.env`, `auth.json`, `config.yaml`, `state.db` and the like are never read.
 *
 * Every picked agent is read in two passes, the whole list at a time: instructions, memory and `SKILL.md` first,
 * the files beside each `SKILL.md` after that. A profile with a catalogue-like skill can't spend the budget the
 * next profile needs for its own `SKILL.md`.
 */
export async function previewHermes(rawRoot: string, allowedRoots: readonly string[] = [os.homedir()], options?: WorkspaceOptions): Promise<WorkspacePreview> {
  const fs = await openRoot(rawRoot, allowedRoots);
  const waiting: Array<{ draft: ImportedBotDraft; found: FoundSkill[]; skills: ImportedSkill[] }> = [];
  // Only the picked profiles are read, so the file budget isn't spent on the ones left out of the import.
  const wanted = options?.keys ? new Set(options.keys) : null;
  const selections = new Map((options?.selections ?? []).map((picked) => [picked.botKey, picked]));

  async function hermesBot(dir: string, fallbackName: string): Promise<ImportedBotDraft | null> {
    const key = fs.rel(dir);
    fs.own(key);
    const selection = selections.get(key);
    fs.pick(selection?.skills ?? null, selection?.memory ?? null);
    const at = (...parts: string[]) => path.join(dir, ...parts);
    const soul = await fs.text(at("SOUL.md"));
    const identity = await fs.text(at("IDENTITY.md"));
    const persona = await fs.text(at("PERSONA.md"));
    const memory: ImportedMemoryFile[] = [];
    const texts = new Map<string, Map<string, ImportedMemoryFile>>();
    const names = new Set<string>();
    const addMemory = (file: ImportedMemoryFile, from: string) => {
      // The same file kept in two places (Hermes moved MEMORY.md / USER.md into memories/): each text once,
      // and a different copy is kept beside it under a free name instead of overwriting it. A row that groups
      // identical copies carries every key it was found under, so unchecking it leaves none of them behind.
      const seen = texts.get(file.name.toLowerCase()) ?? new Map<string, ImportedMemoryFile>();
      texts.set(file.name.toLowerCase(), seen);
      const same = seen.get(file.text.trim());
      if (same) { same.keys = [...(same.keys ?? [same.key]), file.key]; return; }
      let name = file.name;
      for (let n = 1; names.has(name.toLowerCase()); n++) name = file.name.replace(/(\.[^.]+)?$/, (ext) => `-${from}${n > 1 ? `-${n}` : ""}${ext}`);
      names.add(name.toLowerCase());
      const entry = { ...file, name };
      memory.push(entry);
      seen.set(file.text.trim(), entry);
    };
    for (const file of await fs.markdownIn(at("memories"), dir)) addMemory(file, "memories");
    for (const name of ["MEMORY.md", "USER.md"]) {
      const file = await fs.memoryNamed(dir, name);
      if (file !== null) addMemory(file, "root");
    }
    for (const file of await fs.markdownIn(at("memory"), dir)) addMemory(file, "memory");
    const found = await fs.nestedSkillsIn(at("skills"), dir);
    const skills: ImportedSkill[] = found.map((skill) => ({ key: skill.key, name: skill.name, text: skill.text }));
    const instructions = join(soul, identity ? `## Identity\n\n${identity}` : null, persona ? `## Persona\n\n${persona}` : null);
    const own = fs.forOwner(key);
    const draft = (instructions: string, memory: ImportedMemoryFile[], skills: ImportedSkill[]): ImportedBotDraft => ({
      key, name: nameFromIdentity(identity, fallbackName.slice(0, 60)), instructions, memory, skills, color: null,
      // Filled in after the second pass: the support files of this Bot arrive after the next one's `SKILL.md`.
      skillFiles: 0, skipped: own.skipped, skippedMemory: own.skippedMemory, skippedSkills: own.skippedSkills,
      skippedSkillFiles: own.skippedSkillFiles, ...(own.truncated ? { skippedTruncated: true } : {}),
      ...(own.excludedSkills ? { excludedSkills: own.excludedSkills } : {}),
      ...(own.excludedMemory ? { excludedMemory: own.excludedMemory } : {}),
    });
    fs.own(null);
    fs.pick(null, null);
    let result: ImportedBotDraft | null = null;
    if (instructions || memory.length || skills.length || own.excludedSkills || own.excludedMemory) result = draft(instructions, memory, skills);
    // A profile the budget emptied is still offered, emptied: picked alone, it gets the whole budget.
    else if (own.hitLimit) result = draft("", [], []);
    if (result) waiting.push({ draft: result, found, skills });
    return result;
  }

  // The home itself: "Hermes", or the profile's name when the folder picked is one profile. Picking the
  // `profiles` folder itself imports each profile in it.
  const pickedProfiles = path.basename(fs.root) === "profiles";
  if (!pickedProfiles && (!wanted || wanted.has("."))) await hermesBot(fs.root, path.basename(path.dirname(fs.root)) === "profiles" ? path.basename(fs.root) : "Hermes");
  const profiles = pickedProfiles ? fs.root : path.join(fs.root, "profiles");
  const readsProfiles = pickedProfiles || !wanted || [...wanted].some((key) => key.startsWith("profiles/"));
  if (readsProfiles) {
    // A profile left out of the import isn't even looked at: it spends no budget and leaves no skip behind.
    const picked = (name: string) => !wanted || wanted.has(fs.rel(path.join(profiles, name)));
    for (const name of (await fs.entries(profiles, picked)).dirs) {
      if (waiting.length >= IMPORT_LIMITS.bots) { fs.note(path.join(profiles, name), "limit"); continue; }
      await hermesBot(path.join(profiles, name), name);
    }
  }

  // Second pass: only now, with every picked Bot's instructions, memory and `SKILL.md` already in hand, do the
  // files beside each `SKILL.md` come in.
  for (const bot of waiting) {
    fs.own(bot.draft.key);
    for (const [index, skill] of bot.found.entries()) {
      if (!skill.sourceDir) continue;
      const files = await fs.skillFilesIn(skill.sourceDir, skill.text, Buffer.byteLength(skill.text));
      if (files.length) bot.skills[index].files = files;
    }
    fs.own(null);
  }
  // Counts are read after both passes: a Bot's skips are its own, wherever in the list they were noted.
  for (const bot of waiting) {
    const own = fs.forOwner(bot.draft.key);
    bot.draft.skillFiles = bot.skills.reduce((total, skill) => total + (skill.files?.length ?? 0), 0);
    bot.draft.skipped = own.skipped;
    bot.draft.skippedMemory = own.skippedMemory;
    bot.draft.skippedSkills = own.skippedSkills;
    bot.draft.skippedSkillFiles = own.skippedSkillFiles;
    if (own.truncated) bot.draft.skippedTruncated = true;
    else delete bot.draft.skippedTruncated;
    if (own.excludedSkills) bot.draft.excludedSkills = own.excludedSkills;
    else delete bot.draft.excludedSkills;
    if (own.excludedMemory) bot.draft.excludedMemory = own.excludedMemory;
    else delete bot.draft.excludedMemory;
    const incomplete = incompleteParts(own.hitLimit && !bot.draft.instructions && !bot.draft.memory.length && !bot.draft.skills.length, own.limitSkills, own.limitMemory);
    if (incomplete) bot.draft.incomplete = incomplete;
    else delete bot.draft.incomplete;
  }
  const bots = waiting.map((bot) => bot.draft);
  return { source: "hermes", root: fs.root, bots, skipped: fs.skips(), ...(fs.truncated() ? { skippedTruncated: true } : {}), discovered: fs.discovered() };
}

export function previewWorkspace(source: WorkspaceSource, root?: string, allowedRoots?: readonly string[], options?: WorkspaceOptions) {
  const typed = root?.trim();
  // `~/…` as people type it: the gateway's home folder.
  const target = !typed ? defaultWorkspaceRoot(source) : typed === "~" || /^~[\\/]/.test(typed) ? path.join(os.homedir(), typed.slice(1)) : typed;
  return source === "openclaw" ? previewOpenClaw(target, allowedRoots, options) : previewHermes(target, allowedRoots, options);
}

/** What the gateway does with each picked Bot. Injected, so this module never knows the Bot store. */
export type WorkspaceImportTarget = {
  createBot: (input: { name: string; instructions: string; color: string | null; source: WorkspaceSource }) => Promise<{ slug: string }>;
  writeMemory: (slug: string, file: ImportedFile) => Promise<void>;
  writeSkill: (slug: string, skill: WritableSkill) => Promise<void>;
  /** Called once per Bot, after every memory and skill file is in place: the moment to project its skills. */
  afterBotImported?: (slug: string) => Promise<void>;
};

/**
 * What one import did, Bot by Bot: what came over with its counts, what it left out, which Bots weren't made,
 * and which failed with the message a person can act on.
 */
export type ImportedBotResult = {
  key: string;
  slug: string;
  name: string;
  instructions: boolean;
  memory: number;
  skills: number;
  /** Support files that came with this Bot's skills, and how many of them were left out. */
  skillFiles: number;
  skippedMemory: number;
  skippedSkills: number;
  skippedSkillFiles: number;
  skipped: ImportSkip[];
  skippedTruncated?: boolean;
  /** Entries the user left out on purpose: never mixed with what the import couldn't read. */
  excludedSkills?: number;
  excludedMemory?: number;
};
export type NotImportedBotResult = {
  key: string;
  name: string;
  reason: "limit" | "link" | "empty" | "not-found" | "nothing-selected";
  skipped: ImportSkip[];
  skippedTruncated?: boolean;
};
export type FailedBotResult = { key: string; name: string; slug?: string; error: string };
export type WorkspaceImportResult = {
  imported: ImportedBotResult[];
  notImported: NotImportedBotResult[];
  failed: FailedBotResult[];
  skipped: ImportSkip[];
  skippedTruncated?: boolean;
};

/**
 * Refuses a selection that no longer matches the disk. Every key it names must be an entry this read found, so a
 * preview that went stale (a skill renamed, a memory deleted) is caught here, before the first Bot is created:
 * nothing is half-imported behind a 409. A key the preview never showed, or one the budget kept from being found,
 * lands here too, and looking again is the answer either way.
 */
function staleSelection(selections: ReadonlyMap<string, BotSelection>, discovered: DiscoveredKeys | undefined): void {
  for (const [botKey, selection] of selections) {
    const found = discovered?.get(botKey);
    for (const [category, keys] of [
      ["skills", selection.skills] as const,
      ["memory", selection.memory] as const,
    ]) {
      if (!keys) continue;
      for (const key of keys.mode === "all" ? keys.exclude : keys.include) {
        if (!found?.[category].has(key)) {
          throw failure("This preview is out of date. Look at the folder again, then choose what to import.", 409);
        }
      }
    }
  }
}

/**
 * Import the picked Bots. The preview is read again here (never taken from the browser), and only for those
 * keys, so the budget covers what's being imported instead of every Bot on the disk, and what lands is exactly
 * what's on disk now, under the same checks. File names are reduced to a safe base name.
 *
 * A selection is checked against what is really there before anything is created: every key it names must be an
 * entry this read found, or the answer is a 409 asking to look again, with no half-made Bots behind it. An entry
 * left out costs no read and no budget, and is never reported as skipped.
 *
 * A Bot with nothing to bring is never created: it's reported as not imported, with the skips behind it. One
 * Bot that fails to save doesn't take the others down with it.
 */
export async function importWorkspace(
  input: { source: WorkspaceSource; root?: string; keys: readonly string[]; allowedRoots?: readonly string[]; selections?: readonly BotSelection[] },
  target: WorkspaceImportTarget,
): Promise<WorkspaceImportResult> {
  // One key, one Bot: the same key may arrive twice.
  const keys = [...new Set(input.keys)];
  const selections = new Map((input.selections ?? []).map((selection) => [selection.botKey, selection]));
  const preview = await previewWorkspace(input.source, input.root, input.allowedRoots, { keys, ...(selections.size ? { selections: [...selections.values()] } : {}) });
  staleSelection(selections, preview.discovered);
  const drafts = new Map(preview.bots.map((bot) => [bot.key, bot]));
  const imported: ImportedBotResult[] = [];
  const notImported: NotImportedBotResult[] = [];
  const failed: FailedBotResult[] = [];
  for (const key of keys) {
    const draft = drafts.get(key);
    if (!draft || (!draft.instructions && !draft.memory.length && !draft.skills.length)) {
      const ownsSkip = (skip: ImportSkip) => key === "."
        ? (input.source === "openclaw" || (skip.path !== "profiles" && !skip.path.startsWith("profiles/")))
        : (skip.path === key || skip.path.startsWith(`${key}/`));
      const skipped = draft?.skipped ?? preview.skipped.filter(ownsSkip);
      const left = (draft?.excludedSkills ?? 0) + (draft?.excludedMemory ?? 0);
      const skippedKept = (draft?.skippedMemory ?? 0) + (draft?.skippedSkills ?? 0);
      const reason: NotImportedBotResult["reason"] = left && !skippedKept ? "nothing-selected"
        : skipped.some((skip) => skip.path === key && skip.reason === "link") ? "link"
          : (skipped.some((skip) => skip.reason === "limit") || (draft && !left)) ? "limit"
            : skipped.length ? "empty" : "not-found";
      notImported.push({
        key, name: draft?.name ?? (key === "." ? (input.source === "hermes" ? "Hermes" : "OpenClaw") : path.basename(key)), reason, skipped,
        ...(draft?.skippedTruncated ? { skippedTruncated: true } : {}),
      });
      continue;
    }
    let slug: string | undefined;
    try {
      slug = (await target.createBot({ name: draft.name, instructions: draft.instructions, color: draft.color, source: input.source })).slug;
      for (const file of draft.memory) await target.writeMemory(slug, { name: safeFileName(file.name, ".md"), text: file.text });
      for (const skill of draft.skills) {
        await target.writeSkill(slug, { name: safeFileName(skill.name, ""), text: skill.text, ...(skill.files?.length ? { files: skill.files } : {}) });
      }
      // Once per Bot, with every file in place: projecting after each of fifty skills would be fifty projections.
      await target.afterBotImported?.(slug);
      imported.push({
        key, slug, name: draft.name, instructions: Boolean(draft.instructions), memory: draft.memory.length, skills: draft.skills.length,
        skillFiles: draft.skillFiles, skippedMemory: draft.skippedMemory, skippedSkills: draft.skippedSkills,
        skippedSkillFiles: draft.skippedSkillFiles, skipped: draft.skipped,
        ...(draft.skippedTruncated ? { skippedTruncated: true } : {}),
        ...(draft.excludedSkills ? { excludedSkills: draft.excludedSkills } : {}),
        ...(draft.excludedMemory ? { excludedMemory: draft.excludedMemory } : {}),
      });
    } catch (problem) {
      // What a person can act on (a name already taken, say) is said as it is; anything else is a bug here.
      const status = Number((problem as { status?: number }).status);
      const error = status >= 400 && status < 500 ? String((problem as Error).message) : slug ? "Couldn't save all files for this Bot." : "Couldn't create this Bot.";
      failed.push({ key, name: draft.name, ...(slug ? { slug } : {}), error });
    }
  }
  return { imported, notImported, failed, skipped: preview.skipped, ...(preview.skippedTruncated ? { skippedTruncated: true } : {}) };
}

/** A base name with no folders, dots in front or odd characters; `ext` is added when missing. */
export function safeFileName(name: string, ext: string): string {
  const base = path.basename(name.replace(/\\/g, "/")).replace(/^\.+/, "").replace(/[^\w.-]+/g, "-").slice(0, 80) || "imported";
  return ext && !base.toLowerCase().endsWith(ext) ? base + ext : base;
}

/** Names Windows refuses whatever the extension (CON, NUL, COM1…), so a skill folder survives a copy there. */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
/** Characters no filesystem here keeps intact in a name. */
const UNSAFE_CHARACTERS = /[<>:"|?*\x00-\x1f\x7f]/;

/**
 * Why one segment of a skill file path can't be part of a canonical skill folder, or null when it can. The same
 * rules `bot-skills-sync.mts` reads a folder with: a file it would refuse makes the sync refuse the whole skill.
 * A dotfile is refused too: `.tmp`, `.git` and `.manifest.json` are never skill content.
 */
function skillSegmentProblem(segment: string): string | null {
  if (!segment) return "an empty segment";
  if (segment === "." || segment === "..") return "a relative segment";
  if (segment.startsWith(".")) return "a hidden name";
  if (segment.toLowerCase().endsWith(".tmp")) return "a temporary name";
  if (UNSAFE_CHARACTERS.test(segment)) return "an unsafe character";
  if (segment.endsWith(".") || segment.endsWith(" ")) return "a trailing dot or space";
  if (WINDOWS_RESERVED.test(segment)) return "a name Windows reserves";
  if (segment === "node_modules" || segment === "__pycache__") return `a ${segment} folder`;
  return null;
}

/**
 * Checks the files that come with one skill before anything is written: each path relative, deep enough for the
 * projection, made of names every filesystem here keeps apart, and the whole folder inside the caps a canonical
 * skill is read under (`SYNC_MAX_FILES_PER_SKILL`, `SYNC_MAX_SKILL_BYTES`). A skill the sync would refuse is
 * refused here instead, with a message a person can act on.
 */
export function validateSkillFiles(files: readonly ImportedSkillFile[], skillTextBytes: number): void {
  if (!Number.isFinite(skillTextBytes) || skillTextBytes < 0) throw failure("That skill's SKILL.md has no readable size.");
  if (1 + files.length > IMPORT_LIMITS.skillFiles) throw failure(`A skill can have up to ${IMPORT_LIMITS.skillFiles - 1} files beside its SKILL.md.`);
  const taken = new Set<string>();
  const folders = new Set<string>();
  let total = skillTextBytes;
  if (total > IMPORT_LIMITS.skillBytes) throw failure(`That skill is bigger than the ${IMPORT_LIMITS.skillBytes / (1024 * 1024)} MB a skill may be.`);
  for (const file of files) {
    const relative = typeof file?.path === "string" ? file.path : "";
    if (!relative || relative.startsWith("/") || relative.includes("\\") || /^[a-z]:/i.test(relative)) throw failure(`A skill file needs a path inside its skill: ${relative || "(none)"}.`);
    const segments = relative.split("/");
    if (segments.length > IMPORT_LIMITS.skillDepth) throw failure(`${relative} sits deeper than the ${IMPORT_LIMITS.skillDepth} folders a skill may have.`);
    for (const segment of segments) {
      const problem = skillSegmentProblem(segment);
      if (problem) throw failure(`${relative} has ${problem}, so it can't be part of a skill.`);
    }
    const folded = relative.normalize("NFC").toLowerCase();
    if (folded === "skill.md") throw failure(`${relative} would take the place of the skill's SKILL.md.`);
    if (taken.has(folded) || folders.has(folded)) throw failure(`Two files of that skill would land on ${relative}.`);
    // A file where another file's folder sits is a conflict the projection refuses, whichever came first.
    for (let depth = 1; depth < segments.length; depth++) {
      const parent = segments.slice(0, depth).join("/").normalize("NFC").toLowerCase();
      if (taken.has(parent)) throw failure(`${segments.slice(0, depth).join("/")} is both a file and a folder in that skill.`);
      folders.add(parent);
    }
    taken.add(folded);
    const bytes = Buffer.byteLength(typeof file.text === "string" ? file.text : "");
    if (bytes > IMPORT_LIMITS.fileBytes) throw failure(`${relative} is bigger than the ${IMPORT_LIMITS.fileBytes / 1024} KB a skill file may be.`);
    total += bytes;
    if (total > IMPORT_LIMITS.skillBytes) throw failure(`That skill is bigger than the ${IMPORT_LIMITS.skillBytes / (1024 * 1024)} MB a skill may be.`);
  }
}
