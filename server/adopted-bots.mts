// Bots made from an existing T3 project ("adopted" Bots). The Bot works in the project's own folder
// and reuses its T3 project, so nothing it adds may show up in the project's git history:
// - its profile, memory and library live in `<project>/.bot/`;
// - its instructions go in files the providers read but git doesn't track: `CLAUDE.local.md` (Claude)
//   and `AGENTS.override.md` (Codex, which reads it instead of the folder's AGENTS.md, so that file's
//   text is copied in);
// - every file it adds is listed in the repo's `.git/info/exclude`, never in `.gitignore`.
// The tracked CLAUDE.md, AGENTS.md and .gitignore are never written.
//
// `.botapp/adopted.json` lists the adopted folders, so discovery finds Bots outside BOTS_ROOT. Each entry
// remembers what adoption added, so "Turn back into a plain project" can take exactly that away again.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { locateManaged, MANAGED_END, MANAGED_START } from "./bot-template.mts";
import { assertInside } from "./fs-safe.mts";
import { withFileLock } from "./file-lock.mts";
import { isPathInside, writeInside } from "./fs-safe.mts";

/** Which machine the folder is on. Only this machine for now; the field is there for adopting elsewhere later. */
export const LOCAL_ENVIRONMENT = "local";
export const ADOPTED_REGISTRY = "adopted.json";
export const ADOPTED_ARCHIVE = "adopted-archive";

/** What adoption did to one file, relative to the project folder. */
export type AdoptedFile = {
  path: string;
  /** created: the Bot's own file. merged: the user's file with the Bot's part added. skipped: left alone (tracked by git, or not ours to replace). */
  mode: "created" | "merged" | "skipped";
  /** JSON files: the top-level keys (or `mcpServers.<name>`) adoption added, so undo removes only those. */
  keys?: string[];
  /** JSON files: the user's own values adoption replaced, by the same key names, so undo puts them back. */
  originals?: Record<string, unknown>;
};

/** One instruction file mirrored into an adopted Bot's active thread child dir or git worktree. */
export type AdoptedMirrorFile = {
  path: typeof CLAUDE_FILE | typeof CODEX_FILE;
  mode: "created" | "merged" | "skipped";
};

/** Mirrored instructions written into a subdirectory or linked git worktree for an adopted Bot's main thread. */
export type AdoptedMirror = {
  /** Canonical directory path where instructions were mirrored. */
  dir: string;
  /** The repo's exclude file and this folder's path inside the repo; null when not in a git repo. */
  git: { exclude: string; prefix: string } | null;
  files: AdoptedMirrorFile[];
};

export type AdoptedBot = {
  slug: string;
  /** The project folder, as T3 knows it. */
  path: string;
  environmentId: string;
  projectId: string;
  adoptedAt: string;
  /** The repo's exclude file and this folder's path inside the repo; null when the folder isn't in a git repo. */
  git: { exclude: string; prefix: string } | null;
  files: AdoptedFile[];
  /** Folders adoption made (like `.codex`), removed again if empty. */
  createdDirs: string[];
  /** Whether adoption added this folder to Codex's trusted projects. */
  codexTrust: boolean;
  /** Active thread child dirs or git worktrees where instructions were mirrored, so undo cleans them up too. */
  mirrors?: AdoptedMirror[];
};

const failure = (message: string, status = 409) => Object.assign(new Error(message), { status });

// ---------- registry ----------

export function adoptedRegistryFile(botsRoot: string) {
  return path.join(botsRoot, ".botapp", ADOPTED_REGISTRY);
}

function normalizeMirrors(value: unknown): AdoptedMirror[] {
  if (!Array.isArray(value)) return [];
  const out: AdoptedMirror[] = [];
  for (const item of value) {
    const raw = item as Partial<AdoptedMirror> | null;
    if (!raw || typeof raw !== "object" || typeof raw.dir !== "string" || !path.isAbsolute(raw.dir) || raw.dir.includes("\0")) continue;
    const rawGit = raw.git as { exclude?: unknown; prefix?: unknown } | null | undefined;
    const git = rawGit && typeof rawGit === "object" && typeof rawGit.exclude === "string" && path.isAbsolute(rawGit.exclude) && typeof rawGit.prefix === "string"
      ? { exclude: rawGit.exclude, prefix: rawGit.prefix }
      : null;
    const files: AdoptedMirrorFile[] = [];
    if (Array.isArray(raw.files)) {
      for (const file of raw.files) {
        const f = file as Partial<AdoptedMirrorFile> | null;
        if (!f || (f.path !== CLAUDE_FILE && f.path !== CODEX_FILE)) continue;
        if (f.mode !== "created" && f.mode !== "merged" && f.mode !== "skipped") continue;
        files.push({ path: f.path, mode: f.mode });
      }
    }
    out.push({ dir: raw.dir, git, files });
  }
  return out;
}

/** The adopted Bots on record. An unreadable file is an error, never an empty list: that would hide Bots. */
export async function readAdopted(botsRoot: string): Promise<AdoptedBot[]> {
  let text: string;
  try { text = await fs.readFile(adoptedRegistryFile(botsRoot), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const parsed = JSON.parse(text);
  const list: unknown[] = Array.isArray(parsed?.bots) ? parsed.bots : [];
  return list.filter((entry): entry is AdoptedBot => {
    const e = entry as Partial<AdoptedBot> | null;
    return Boolean(e && typeof e.slug === "string" && typeof e.path === "string" && path.isAbsolute(e.path));
  }).map((entry) => {
    const mirrors = normalizeMirrors(entry.mirrors);
    const { mirrors: _ignored, ...rest } = entry;
    return {
      ...rest,
      environmentId: entry.environmentId || LOCAL_ENVIRONMENT,
      files: entry.files ?? [],
      createdDirs: entry.createdDirs ?? [],
      codexTrust: Boolean(entry.codexTrust),
      git: entry.git ?? null,
      ...(mirrors.length ? { mirrors } : {}),
    };
  });
}

async function writeAdopted(botsRoot: string, bots: AdoptedBot[]) {
  const file = adoptedRegistryFile(botsRoot);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify({ version: 1, bots }, null, 2) + "\n");
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function registerAdopted(botsRoot: string, entry: AdoptedBot) {
  await withFileLock(adoptedRegistryFile(botsRoot), async () => {
    const bots = await readAdopted(botsRoot);
    const realEntry = await fs.realpath(entry.path).catch(() => entry.path);
    for (const bot of bots) {
      if (bot.slug === entry.slug) throw failure("That project is already a Bot.");
      const realBot = await fs.realpath(bot.path).catch(() => bot.path);
      if (samePath(bot.path, entry.path) || samePath(realBot, realEntry)) {
        throw failure("That project is already a Bot.");
      }
      if ((bot.mirrors ?? []).some((mirror) => samePath(mirror.dir, entry.path) || samePath(mirror.dir, realEntry))) {
        throw failure("That folder is currently in use as a mirrored workspace for another Bot.");
      }
    }
    await writeAdopted(botsRoot, [...bots, entry]);
  });
}

export async function unregisterAdopted(botsRoot: string, slug: string) {
  await withFileLock(adoptedRegistryFile(botsRoot), async () => {
    await writeAdopted(botsRoot, (await readAdopted(botsRoot)).filter((bot) => bot.slug !== slug));
  });
}

export function samePath(a: string, b: string) {
  return path.resolve(a).replace(/\/+$/, "") === path.resolve(b).replace(/\/+$/, "");
}

/** Whether `child` is `parent` or inside it. */
export function within(parent: string, child: string) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

// ---------- git ----------

export type Git = (cwd: string, args: string[]) => Promise<string>;
/** Runs the machine's git. Errors carry git's exit code, or ENOENT when git isn't installed. */
export const runGit: Git = (cwd, args) => new Promise((resolve, reject) => {
  execFile("git", ["-C", cwd, ...args], { timeout: 15_000, maxBuffer: 8 << 20, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }, (error, stdout) => error ? reject(error) : resolve(stdout));
});

/** The repo around `dir`: its exclude file and `dir`'s path inside it. Null when `dir` isn't in a git repo. */
export async function gitRepo(dir: string, git: Git = runGit): Promise<AdoptedBot["git"]> {
  let out: string;
  try { out = await git(dir, ["rev-parse", "--show-toplevel", "--git-path", "info/exclude"]); }
  catch (error) {
    const e = error as Error & { code?: unknown };
    // Only treat a failure as "no repo" when there is genuinely no `.git` marker up the tree.
    // A missing git binary, dubious-ownership error, or broken `.git` repo must fail closed.
    if (!(await hasGitMarker(dir))) return null;
    throw failure(e.code === "ENOENT" ? "This project is a git repo, but git isn't installed on this machine." : `Couldn't read this project's git repo: ${e.message}`);
  }
  const [top, exclude] = out.split("\n").map((line) => line.trim());
  if (!top || !exclude) throw failure("Couldn't read this project's git repo.");
  const real = await fs.realpath(dir);
  const prefix = path.relative(await fs.realpath(top), real).split(path.sep).join("/");
  if (prefix.startsWith("..")) throw failure("Couldn't place this project inside its git repo.");
  return { exclude: path.resolve(dir, exclude), prefix };
}

async function hasGitMarker(dir: string) {
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    if (existsSync(path.join(current, ".git"))) return true;
    if (path.dirname(current) === current) return false;
  }
}

/** The given paths (relative to `dir`) that git tracks; a folder counts when anything inside it is tracked. */
export async function trackedPaths(dir: string, paths: string[], git: Git = runGit): Promise<Set<string>> {
  const out = await git(dir, ["ls-files", "-z", "--", ...paths.map((p) => `:(literal)${p}`)]);
  const tracked = out.split("\0").filter(Boolean);
  return new Set(paths.filter((p) => tracked.some((file) => file === p || file.startsWith(p.endsWith("/") ? p : `${p}/`))));
}

const EXCLUDE_START = (slug: string) => `# threebot:${slug}:start (added when this folder became a Bot; removed when it stops being one)`;
const EXCLUDE_END = (slug: string) => `# threebot:${slug}:end`;
/** Separate exclude block key for mirrored thread dirs so skill sync and mirror sync never clobber each other. */
export const mirrorExcludeKey = (slug: string) => `${slug}:mirrors`;

/** The worktree root and shared git common dir for `dir`, or null when `dir` is not in a git repo. Throws on transient git failures inside a repo. */
async function gitWorktreeInfo(dir: string, git: Git = runGit): Promise<{ toplevel: string; commonDir: string } | null> {
  let out: string;
  try {
    out = await git(dir, ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-common-dir"]);
  } catch (error) {
    if (!(await hasGitMarker(dir))) return null;
    throw error;
  }
  const [inside, top, common] = out.split("\n").map((line) => line.trim());
  if (inside !== "true" || !top || !common) return null;
  const [toplevel, commonDir] = await Promise.all([
    fs.realpath(path.resolve(dir, top)),
    fs.realpath(path.resolve(dir, common)),
  ]);
  return { toplevel, commonDir };
}

/** Verified mirror destination bound to its directory identity to guard against TOCTOU swaps. */
export type VerifiedMirrorDir = {
  dir: string;
  realAdoption: string;
  kind: "subdir" | "worktree";
  dev: number;
  ino: number;
};

/**
 * Verifies that `candidateDir` is an existing directory safe to mirror an adopted Bot's instructions into:
 * either a legitimate subdirectory of `adoptionPath` (outside `.bot/` and `.git/`), or a separate git
 * worktree sharing the same git repository (`--git-common-dir` matching `adoptionPath`, scoped to the
 * adopted package's relative path in a monorepo). Returns verified path + directory identity, or null.
 */
export async function inspectAllowedMirrorDir(
  adoptionPath: string,
  candidateDir: string,
  git: Git = runGit,
): Promise<VerifiedMirrorDir | null> {
  if (typeof candidateDir !== "string" || !candidateDir.trim() || candidateDir.includes("\0") || !path.isAbsolute(candidateDir)) {
    return null;
  }
  if (typeof adoptionPath !== "string" || !adoptionPath.trim() || adoptionPath.includes("\0") || !path.isAbsolute(adoptionPath)) {
    return null;
  }
  let realAdoption: string;
  let realCandidate: string;
  let dirStat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    const [adoptionStat, candidateStat] = await Promise.all([fs.stat(adoptionPath), fs.stat(candidateDir)]);
    if (!adoptionStat.isDirectory() || !candidateStat.isDirectory()) return null;
    [realAdoption, realCandidate] = await Promise.all([fs.realpath(adoptionPath), fs.realpath(candidateDir)]);
    dirStat = await fs.lstat(realCandidate);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
  } catch {
    return null;
  }
  if (samePath(realAdoption, realCandidate)) return null;
  // 1. Subdirectory of the adopted project itself (e.g., Scratch per-thread folder), excluding internal metadata dirs.
  if (isPathInside(realAdoption, realCandidate, { allowRoot: false })) {
    if (isPathInside(path.join(realAdoption, ADOPTED_DATA), realCandidate, { allowRoot: true })) return null;
    if (isPathInside(path.join(realAdoption, ".git"), realCandidate, { allowRoot: true })) return null;
    return { dir: realCandidate, realAdoption, kind: "subdir", dev: dirStat.dev, ino: dirStat.ino };
  }
  // 2. Separate git worktree of the exact same git repository (matching --git-common-dir, distinct worktree root).
  // For a monorepo subproject (`adoptionRel !== ""`), scope mirrors to that same subproject path inside the worktree.
  const [adoptionGit, candidateGit] = await Promise.all([
    gitWorktreeInfo(realAdoption, git),
    gitWorktreeInfo(realCandidate, git),
  ]);
  if (
    adoptionGit && candidateGit
    && samePath(adoptionGit.commonDir, candidateGit.commonDir)
    && !samePath(adoptionGit.toplevel, candidateGit.toplevel)
  ) {
    const adoptionRel = path.relative(adoptionGit.toplevel, realAdoption);
    if (adoptionRel) {
      const expectedScope = path.join(candidateGit.toplevel, adoptionRel);
      if (!isPathInside(expectedScope, realCandidate, { allowRoot: true })) return null;
    }
    return { dir: realCandidate, realAdoption, kind: "worktree", dev: dirStat.dev, ino: dirStat.ino };
  }
  return null;
}

/**
 * Verifies that `candidateDir` is an existing directory safe to mirror an adopted Bot's instructions into,
 * returning its canonical realpath or null if it is the root itself, missing, disallowed, or unreadable.
 */
export async function resolveAllowedMirrorDir(
  adoptionPath: string,
  candidateDir: string,
  git: Git = runGit,
): Promise<string | null> {
  try {
    return (await inspectAllowedMirrorDir(adoptionPath, candidateDir, git))?.dir ?? null;
  } catch {
    return null;
  }
}

/** Re-verifies that a mirror directory's realpath and (dev, ino) identity have not been swapped. */
export async function assertMirrorDirUnchanged(verified: VerifiedMirrorDir) {
  const stat = await fs.lstat(verified.dir);
  if (stat.isSymbolicLink() || !stat.isDirectory() || stat.dev !== verified.dev || stat.ino !== verified.ino) {
    throw failure(`Mirror directory ${verified.dir} changed before write/cleanup.`, 409);
  }
}

/** Atomically writes a mirrored instruction file, anchoring subdirectories to `realAdoption` to block symlink swaps. */
export async function writeMirrorFileSafe(
  verified: VerifiedMirrorDir,
  name: typeof CLAUDE_FILE | typeof CODEX_FILE,
  content: string,
) {
  await assertMirrorDirUnchanged(verified);
  if (verified.kind === "subdir") {
    const rel = path.relative(verified.realAdoption, path.join(verified.dir, name));
    await writeInside(verified.realAdoption, rel, content, { createDirs: false });
  } else {
    await writeInside(verified.dir, name, content, { createDirs: false });
  }
}

/** Updates `.git/info/exclude` blocks for mirrored thread dirs and clears stale blocks from removed exclude files. */
export async function syncMirrorExcludes(
  slug: string,
  mirrors: readonly AdoptedMirror[],
  previousExcludeFiles: Iterable<string> = [],
) {
  const key = mirrorExcludeKey(slug);
  const grouped = new Map<string, Set<string>>();
  for (const mirror of mirrors) {
    if (!mirror.git) continue;
    for (const file of mirror.files) {
      if (file.mode === "skipped") continue;
      let set = grouped.get(mirror.git.exclude);
      if (!set) {
        set = new Set<string>();
        grouped.set(mirror.git.exclude, set);
      }
      set.add(excludePattern(mirror.git.prefix, file.path));
    }
  }
  for (const [excludeFile, patterns] of grouped) {
    await writeExcludeBlock(excludeFile, key, [...patterns].sort());
  }
  const stale = new Set<string>();
  for (const excludeFile of previousExcludeFiles) {
    if (excludeFile && !grouped.has(excludeFile)) stale.add(excludeFile);
  }
  for (const excludeFile of stale) {
    await removeExcludeBlock(excludeFile, key);
  }
}

/** One exclude pattern for a path inside the repo, anchored and with git's special characters escaped. */
export function excludePattern(prefix: string, relative: string) {
  const full = [prefix, relative].filter(Boolean).join("/");
  return "/" + full.replace(/[\\*?[\]!#]/g, (c) => `\\${c}`).replace(/ $/, "\\ ");
}

/**
 * Adds (or replaces) this Bot's block in the exclude file. One writer per exclude file: adoption, a skill sync
 * and the release all rewrite this block, and the last writer must not drop another's lines.
 */
export async function writeExcludeBlock(exclude: string, slug: string, patterns: string[]) {
  await withFileLock(exclude, async () => {
    const current = await fs.readFile(exclude, "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error; });
    const base = removeBlock(current, slug);
    const block = [EXCLUDE_START(slug), ...patterns, EXCLUDE_END(slug)].join("\n") + "\n";
    await fs.mkdir(path.dirname(exclude), { recursive: true });
    await fs.writeFile(exclude, (base && !base.endsWith("\n") ? base + "\n" : base) + block);
  });
}

export async function removeExcludeBlock(exclude: string, slug: string) {
  await withFileLock(exclude, async () => {
    const current = await fs.readFile(exclude, "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    if (current === null) return;
    const next = removeBlock(current, slug);
    if (next !== current) await fs.writeFile(exclude, next);
  });
}

function removeBlock(text: string, slug: string) {
  const start = text.indexOf(EXCLUDE_START(slug));
  if (start === -1) return text;
  const endMarker = EXCLUDE_END(slug);
  const end = text.indexOf(endMarker, start);
  if (end === -1) return text;
  let after = end + endMarker.length;
  if (text[after] === "\n") after++;
  return text.slice(0, start) + text.slice(after);
}

// ---------- the files adoption adds ----------

/** Where an adopted Bot's own things live, relative to the project folder. */
export const ADOPTED_DATA = ".bot";
export const CLAUDE_FILE = "CLAUDE.local.md";
export const CODEX_FILE = "AGENTS.override.md";
/** The provider config files the gateway writes for every Bot (its tool server), with the adopted names. */
export const CONFIG_FILES = { mcp: ".mcp.json", claude: ".claude/settings.local.json", codex: ".codex/config.toml", pi: ".pi/mcp.json" } as const;
/**
 * The Bot's own tool servers, for the stdio bridge (Antigravity). Always written, because `.bot/` is never
 * tracked, so the bridge finds them even when the repo tracks `.mcp.json` and adoption skipped it.
 */
export const BRIDGE_CONFIG = `${ADOPTED_DATA}/mcp.json`;
/**
 * Server names synced into T3 Code's per-project MCP settings for this Bot (contains no secrets).
 * The Antigravity stdio bridge reads it inside T3 sessions to skip servers T3 already injects.
 */
export const T3_MANAGED_MCP_FILE = `${ADOPTED_DATA}/mcp-t3.json`;

/**
 * Decides, before anything is written, what adoption may do to each file. Instruction files the
 * Bot can't work without must be free; tool-server configs that git tracks, or a Codex config that
 * isn't ours to replace, are skipped (that provider then runs without the Bot's own tools).
 */
export async function planAdoption(dir: string, repo: AdoptedBot["git"], git: Git = runGit) {
  const all = [ADOPTED_DATA, CLAUDE_FILE, CODEX_FILE, ...Object.values(CONFIG_FILES)];
  const tracked = repo ? await trackedPaths(dir, all, git) : new Set<string>();
  for (const required of [ADOPTED_DATA, CLAUDE_FILE, CODEX_FILE]) {
    if (tracked.has(required)) throw failure(`This project's git repo tracks ${required}, which the Bot needs for itself.`);
  }
  if (existsSync(path.join(dir, ADOPTED_DATA))) throw failure(`This project already has a ${ADOPTED_DATA} folder.`);
  const files: AdoptedFile[] = [];
  for (const file of [CLAUDE_FILE, CODEX_FILE, ...Object.values(CONFIG_FILES)]) {
    const exists = existsSync(path.join(dir, file));
    const mode: AdoptedFile["mode"] = tracked.has(file) ? "skipped" : !exists ? "created" : file === CONFIG_FILES.codex ? "skipped" : "merged";
    files.push({ path: file, mode });
  }
  const createdDirs = [".claude", ".codex", ".pi"].filter((folder) => !existsSync(path.join(dir, folder)) && files.some((f) => f.mode !== "skipped" && f.path.startsWith(`${folder}/`)));
  return { files, createdDirs };
}

/** The exclude patterns for what adoption adds: the Bot's folder and every file it writes or merges into. */
export function excludePatterns(entry: Pick<AdoptedBot, "files" | "git">) {
  if (!entry.git) return [];
  return [`${ADOPTED_DATA}/`, ...entry.files.filter((f) => f.mode !== "skipped").map((f) => f.path)].map((file) => excludePattern(entry.git!.prefix, file));
}

/** The repo's own AGENTS.md, for Codex, which reads AGENTS.override.md instead of it. */
export async function projectAgentsMd(dir: string) {
  let text: string;
  try { text = await fs.readFile(path.join(dir, "AGENTS.md"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    text = "";
  }
  return text.replaceAll(MANAGED_START, "").replaceAll(MANAGED_END, "").trim();
}

/** The managed block with the project's AGENTS.md copied in, so Codex still follows the repo's own rules. */
export function withProjectAgents(block: string, agents: string) {
  if (!agents) return block;
  const copy = `\n## This project's own instructions\nCopied from the project's AGENTS.md, which Codex doesn't read while this file exists. Follow them for work in this project.\n\n${agents}\n`;
  return block.replace(MANAGED_END, `${copy}${MANAGED_END}`);
}

/** Takes the managed block back out of a file it was merged into, leaving the user's text as it was. */
export function stripManaged(text: string) {
  // Only the block Threebot wrote: a marker quoted in the project's own notes (in a code fence, or mid-line) stays.
  const at = locateManaged(text, undefined, { allowFencedTail: false });
  if (!at) return text;
  let after = at.end;
  // mergeManaged put the block, its newline and a blank line in front of the user's text.
  for (let i = 0; i < 2; i++) {
    if (text.startsWith("\r\n", after)) after += 2;
    else if (text[after] === "\n") after += 1;
    else break;
  }
  return text.slice(0, at.start) + text.slice(after);
}

/**
 * Writes a JSON config, recording which keys were the Bot's, for a file adoption may have merged into.
 * `set` lists dotted keys (only `a` or `a.b`) and their values. `remove` lists dotted keys to drop
 * (for `created` files, or keys adoption added to a `merged` file) or restore to their pre-adoption
 * value (when adoption replaced a user's key in a `merged` file), keeping ownership records in step.
 */
export async function mergeJsonFile(file: string, set: Record<string, unknown>, entry: AdoptedFile, remove: readonly string[] = []) {
  if (entry.mode === "skipped") return;
  const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
  const parsed = await fs.readFile(file, "utf8").then(JSON.parse).catch((error) => { if (error.code === "ENOENT") return {}; throw error; });
  const current: Record<string, unknown> = isObject(parsed) ? parsed : {};
  const keys = new Set(entry.keys ?? []);
  const originals = { ...entry.originals };
  for (const [key, value] of Object.entries(set)) {
    const [top, sub] = key.split(".");
    const holder = sub ? (isObject(current[top]) ? current[top] : (current[top] = {})) : current;
    const name = sub ?? top;
    // The first time adoption writes a key, remember whether it was the user's, and what it held.
    if (entry.mode === "merged" && !keys.has(key) && !Object.hasOwn(originals, key)) {
      if (Object.hasOwn(holder, name)) originals[key] = holder[name]; else keys.add(key);
    }
    holder[name] = value;
  }
  const deleteKey = (top: string, sub?: string) => {
    if (sub) {
      if (isObject(current[top])) {
        delete current[top][sub];
        if (Object.keys(current[top]).length === 0) delete current[top];
      }
    } else delete current[top];
  };
  for (const key of remove) {
    if (Object.hasOwn(set, key)) continue;
    const [top, sub] = key.split(".");
    if (entry.mode === "created") {
      deleteKey(top, sub);
    } else if (entry.mode === "merged") {
      if (Object.hasOwn(originals, key)) {
        if (sub) (isObject(current[top]) ? current[top] : (current[top] = {}))[sub] = originals[key];
        else current[top] = originals[key];
        delete originals[key];
        keys.delete(key);
      } else if (keys.has(key)) {
        deleteKey(top, sub);
        keys.delete(key);
      }
    }
  }
  if (entry.mode === "merged") {
    entry.keys = [...keys];
    if (Object.keys(originals).length) entry.originals = originals;
    else delete entry.originals;
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(`${file}.tmp`, JSON.stringify(current, null, 2) + "\n", { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
}

/** Removes the keys adoption added to a user's JSON file, and puts back the values it replaced. */
async function unmergeJsonFile(file: string, keys: string[], originals: Record<string, unknown> = {}) {
  const current = await fs.readFile(file, "utf8").then(JSON.parse).catch(() => null);
  if (!current || typeof current !== "object") return;
  for (const key of keys) {
    const [top, sub] = key.split(".");
    if (sub) {
      if (current[top] && typeof current[top] === "object") {
        delete current[top][sub];
        if (Object.keys(current[top]).length === 0) delete current[top];
      }
    } else delete current[top];
  }
  for (const [key, value] of Object.entries(originals)) {
    const [top, sub] = key.split(".");
    if (sub) (current[top] && typeof current[top] === "object" ? current[top] : (current[top] = {}))[sub] = value;
    else current[top] = value;
  }
  await fs.writeFile(file, JSON.stringify(current, null, 2) + "\n");
}

/** Removes a regular file strictly inside `root`, refusing symlinks so a linked `.bot/` can't delete external files. */
async function removeInsideFile(root: string, relPath: string): Promise<void> {
  try {
    const target = await assertInside(root, relPath, { allowRoot: false, rejectSymlinks: true, mustExist: true });
    const info = await fs.lstat(target);
    if (info.isFile()) await fs.unlink(target);
  } catch {
    // Missing, directory, or symlink escape: leave alone.
  }
}

/**
 * Removes or unmerges mirrored instruction files in one child dir or worktree.
 * Re-checks containment, directory identity, current git tracking state, and managed-block ownership
 * so user edits, user replacements, and newly git-tracked files are never deleted.
 * Returns `{ cleaned: true }` when cleanup succeeded or the directory is gone, and `{ cleaned: false }`
 * when a transient or safety error prevented verifying/cleaning the directory (so callers retain records).
 */
export async function undoMirrorDir(
  adoptionPath: string,
  mirror: AdoptedMirror,
  git: Git = runGit,
): Promise<{ cleaned: boolean }> {
  const dirExists = await fs.lstat(mirror.dir).then(() => true, (error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return null;
  });
  if (dirExists === false) return { cleaned: true };
  if (dirExists === null) return { cleaned: false };

  let verified: VerifiedMirrorDir | null;
  try {
    verified = await inspectAllowedMirrorDir(adoptionPath, mirror.dir, git);
  } catch {
    return { cleaned: false };
  }
  if (!verified) return { cleaned: false };

  // Always inspect current git state (a non-git folder may have been initialized into a repo later).
  let currentGit: AdoptedBot["git"];
  try {
    currentGit = await gitRepo(verified.dir, git);
  } catch {
    return { cleaned: false };
  }
  let tracked = new Set<string>();
  if (currentGit) {
    try {
      tracked = await trackedPaths(verified.dir, [CLAUDE_FILE, CODEX_FILE], git);
    } catch {
      // Fail closed if git can't answer whether a mirrored file is currently tracked.
      return { cleaned: false };
    }
  }

  let allCleaned = true;
  for (const file of mirror.files) {
    if (file.path !== CLAUDE_FILE && file.path !== CODEX_FILE) continue;
    if (file.mode === "skipped" || tracked.has(file.path)) continue;
    let handle: fs.FileHandle | undefined;
    try {
      await assertMirrorDirUnchanged(verified);
      const full = path.join(verified.dir, file.path);
      const beforeStat = await fs.lstat(full).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      });
      if (!beforeStat || beforeStat.isSymbolicLink() || !beforeStat.isFile()) continue;
      const openFlags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
      handle = await fs.open(full, openFlags);
      const openedStat = await handle.stat();
      if (!openedStat.isFile() || openedStat.dev !== beforeStat.dev || openedStat.ino !== beforeStat.ino) {
        allCleaned = false;
        continue;
      }
      const text = await handle.readFile({ encoding: "utf8" });
      await handle.close();
      handle = undefined;
      // Only touch files that actually contain Threebot's managed block; a user replacement stays untouched.
      if (!locateManaged(text, undefined, { allowFencedTail: false })) continue;
      const rest = stripManaged(text);
      await assertMirrorDirUnchanged(verified);
      const afterStat = await fs.lstat(full).catch(() => null);
      if (!afterStat || afterStat.isSymbolicLink() || !afterStat.isFile() || afterStat.dev !== beforeStat.dev || afterStat.ino !== beforeStat.ino) {
        allCleaned = false;
        continue;
      }
      if (file.mode === "created" && rest.trim() === "") {
        await fs.rm(full, { force: true });
      } else if (rest !== text) {
        // Preserves user-authored notes in both `merged` files and `created` files the user later edited.
        await writeMirrorFileSafe(verified, file.path, rest);
      }
    } catch {
      allCleaned = false;
    } finally {
      await handle?.close().catch(() => {});
    }
  }
  return { cleaned: allCleaned };
}

/**
 * Takes away everything adoption added to the project folder, except `.bot/` (the caller archives it):
 * the Bot's files, its part of merged files, its folders if they are empty, mirrored thread files, and its exclude lines.
 * Cleans mirrored directories first; when `strictMirrors` is true (used by release), aborts before touching
 * root files or exclude blocks if any mirror directory could not be verified/cleaned.
 */
export async function undoAdoptionFiles(
  entry: AdoptedBot,
  git: Git = runGit,
  options: { strictMirrors?: boolean } = {},
) {
  const uncleanedMirrors: AdoptedMirror[] = [];
  for (const mirror of entry.mirrors ?? []) {
    const result = await undoMirrorDir(entry.path, mirror, git);
    if (!result.cleaned) uncleanedMirrors.push(mirror);
  }
  if (options.strictMirrors && uncleanedMirrors.length > 0) {
    throw failure(
      `Couldn't verify or clean mirrored instructions in ${uncleanedMirrors.map((m) => m.dir).join(", ")}. Release was stopped so nothing is left exposed in git; try again once git and disk access recover.`,
      409,
    );
  }
  for (const file of entry.files) {
    const full = path.join(entry.path, file.path);
    if (file.mode === "created") await fs.rm(full, { force: true });
    else if (file.mode === "merged") {
      if (file.path.endsWith(".md")) {
        const text = await fs.readFile(full, "utf8").catch(() => null);
        if (text !== null) {
          const rest = stripManaged(text);
          if (rest !== text) await fs.writeFile(full, rest);
        }
      } else if (file.keys?.length || file.originals) await unmergeJsonFile(full, file.keys ?? [], file.originals);
    }
  }
  // It holds the Bot's bearer, which must not end up in the archive.
  for (const file of [BRIDGE_CONFIG, `${BRIDGE_CONFIG}.tmp`, T3_MANAGED_MCP_FILE, `${T3_MANAGED_MCP_FILE}.tmp`]) {
    await removeInsideFile(entry.path, file);
  }
  for (const folder of entry.createdDirs) await fs.rmdir(path.join(entry.path, folder)).catch(() => {});
  if (entry.git) await removeExcludeBlock(entry.git.exclude, entry.slug);
  const allMirrorExcludes = new Set<string>();
  if (entry.git) allMirrorExcludes.add(entry.git.exclude);
  for (const mirror of entry.mirrors ?? []) {
    if (mirror.git) allMirrorExcludes.add(mirror.git.exclude);
  }
  // Keep `:mirrors` excludes for any uncleaned mirrors so they never leak into `git status`; remove all others.
  await syncMirrorExcludes(entry.slug, uncleanedMirrors, allMirrorExcludes);
}

/** Moves the Bot's own folder (profile, memory, library) to `.botapp/adopted-archive/`, never deleting it. */
export async function archiveAdoptedData(botsRoot: string, entry: AdoptedBot, now = Date.now()) {
  const from = path.join(entry.path, ADOPTED_DATA);
  if (!existsSync(from)) return null;
  const to = path.join(botsRoot, ".botapp", ADOPTED_ARCHIVE, `${entry.slug}-${now}`);
  await fs.mkdir(path.dirname(to), { recursive: true });
  try { await fs.rename(from, to); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await fs.cp(from, to, { recursive: true, errorOnExist: true });
    await fs.rm(from, { recursive: true, force: true });
  }
  await fs.writeFile(path.join(to, "adopted-from.json"), JSON.stringify({ path: entry.path, environmentId: entry.environmentId, projectId: entry.projectId, adoptedAt: entry.adoptedAt, releasedAt: new Date(now).toISOString() }, null, 2) + "\n");
  return to;
}

export async function updateAdopted(botsRoot: string, entry: AdoptedBot) {
  await withFileLock(adoptedRegistryFile(botsRoot), async () => {
    const bots = await readAdopted(botsRoot);
    await writeAdopted(botsRoot, bots.map((bot) => bot.slug === entry.slug ? entry : bot));
  });
}

/**
 * Atomically checks mirror destination exclusivity across all adopted Bots and persists `nextMirrors`
 * under the `adopted.json` registry lock, preventing concurrent Bots from claiming the same directory.
 */
export async function claimAdoptedMirrors(
  botsRoot: string,
  slug: string,
  nextMirrors: AdoptedMirror[],
): Promise<{ claimed: AdoptedMirror[]; conflicts: string[] }> {
  return withFileLock(adoptedRegistryFile(botsRoot), async () => {
    const bots = await readAdopted(botsRoot);
    const others = bots.filter((bot) => bot.slug !== slug);
    const otherPaths = new Set<string>();
    for (const other of others) {
      otherPaths.add(path.resolve(other.path));
      const realOther = await fs.realpath(other.path).catch(() => null);
      if (realOther) otherPaths.add(path.resolve(realOther));
      for (const mirror of other.mirrors ?? []) otherPaths.add(path.resolve(mirror.dir));
    }
    const isTaken = (dir: string) => {
      if (isPathInside(botsRoot, dir, { allowRoot: true })) return true;
      for (const taken of otherPaths) {
        if (samePath(taken, dir)) return true;
      }
      return false;
    };
    const claimed: AdoptedMirror[] = [];
    const conflicts: string[] = [];
    for (const mirror of nextMirrors) {
      if (isTaken(mirror.dir)) conflicts.push(mirror.dir);
      else claimed.push(mirror);
    }
    const updated = bots.map((bot) => {
      if (bot.slug !== slug) return bot;
      const next = { ...bot };
      if (claimed.length) next.mirrors = claimed;
      else delete next.mirrors;
      return next;
    });
    if (JSON.stringify(updated) !== JSON.stringify(bots)) {
      await writeAdopted(botsRoot, updated);
    }
    return { claimed, conflicts };
  });
}
