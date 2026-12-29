// Canonical skills for a Bot, and the copies its harnesses read.
//
// A Bot's own skills live in `.bot/skills/<slug>/`: `SKILL.md` plus whatever files it needs beside it.
// Harnesses don't read that folder, so the gateway projects every canonical file into the folders they do
// read (`.agents/skills` for Codex, Pi and Antigravity; `.claude/skills` for Claude Code) as real copies,
// never links. `.bot/skills/.manifest.json` says which copies Threebot wrote, with the SHA-256 it wrote, so:
// - a copy the manifest doesn't list belongs to the user and is never touched;
// - a listed copy whose bytes changed was edited by hand: it is left alone and reported;
// - only a listed copy that still matches its hash is replaced, or deleted when its canonical file is gone.
//
// The manifest is never exported and never replicated: each machine builds its own copies.
//
// Symlinks, junctions and special files are refused at every level (as in `bot-skills.mts`): a skill folder
// that resolves outside the Bot, or a FIFO that would block a read, is treated as a broken skill. There is a
// known time-of-check/time-of-use window on every platform Node runs on (only Linux exposes `openat2` with
// `RESOLVE_BENEATH`, and Node doesn't): the mitigations here are re-checking identity after opening, matching
// `(ino, dev)`, and never following a link component in the first place.
import { constants, promises as fs } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { excludePattern, excludePatterns, runGit, writeExcludeBlock, type AdoptedBot, type Git } from "./adopted-bots.mts";
import { CANONICAL_SKILL_ROOT, SKILL_ROOTS, SKILLS_MANIFEST_PATH } from "./bot-archive.mts";
import { parseSkillFrontmatter } from "./bot-skills.mts";
import { withFileLock } from "./file-lock.mts";

/** The folders the gateway projects canonical skills into. Each is read by at least one harness. */
export const PROJECTION_ROOTS = [".agents/skills", ".claude/skills"] as const;
export type ProjectionRoot = (typeof PROJECTION_ROOTS)[number];

/** What one canonical skill's copy in one harness folder looks like right now. */
export type SkillTargetStatus = "synced" | "pending" | "unmanaged" | "modified" | "git-tracked" | "symlink";

export const SYNC_MAX_DEPTH = 8;
export const SYNC_MAX_FILES_PER_SKILL = 50;
export const SYNC_MAX_FILES = 500;
export const SYNC_MAX_FILE_BYTES = 512 * 1024;
export const SYNC_MAX_SKILL_BYTES = 2 * 1024 * 1024;
export const SKILL_MANIFEST_VERSION = 1;
/** Where the shared library lives inside the app dir (`.botapp/skills/<slug>/`). */
export const SHARED_SKILL_FOLDER = "skills";
/** Lock for the shared library: acquired before any Bot's `skillsLock` whenever `.botapp/skills/` is read. */
export const sharedSkillsLock = (appDir: string) => path.join(appDir, SHARED_SKILL_FOLDER);
/** A manifest holds one line per projected copy: far below this, so a bigger one is not a manifest at all. */
const MANIFEST_MAX_BYTES = 512 * 1024;

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Names Windows refuses whatever the extension (CON, NUL, COM1…), so a skill folder survives a copy there. */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
/** Characters no filesystem here keeps intact in a name. */
const UNSAFE_CHARACTERS = /[<>:"|?*\x00-\x1f\x7f]/;

const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** A skill folder's name: lowercase, no separators, and never a name Windows reserves. */
export function isSkillSlug(value: string): boolean {
  return SLUG.test(value) && !WINDOWS_RESERVED.test(value);
}

/**
 * Why one path segment can't be part of a canonical skill, or null when it can. Dotfiles are refused too:
 * a skill ships the files its SKILL.md names, and `.manifest.json`/`.tmp`/`.git` are never skill content.
 */
function segmentProblem(segment: string): string | null {
  if (!segment) return "empty segment";
  if (segment === "." || segment === "..") return "traversal";
  if (segment.startsWith(".")) return "hidden file";
  if (segment.toLowerCase().endsWith(".tmp")) return "temporary file";
  if (UNSAFE_CHARACTERS.test(segment)) return "unsafe character";
  if (segment.endsWith(".") || segment.endsWith(" ")) return "trailing dot or space";
  if (WINDOWS_RESERVED.test(segment)) return "name reserved by Windows";
  if (segment === "node_modules") return "node_modules";
  return null;
}

/** The segments of a workspace-relative path, or why it can't be one. */
function relativeSegments(relative: string): { segments: string[] } | { problem: string } {
  if (!relative || relative.startsWith("/") || relative.includes("\\") || /^[a-z]:/i.test(relative)) return { problem: "absolute path" };
  const segments = relative.split("/");
  if (segments.length > SYNC_MAX_DEPTH + 4) return { problem: "too deep" };
  for (const segment of segments) {
    const problem = segmentProblem(segment);
    if (problem) return { problem };
  }
  return { segments };
}

/** The same check for a path inside one skill, which may not climb out of it. */
function skillRelativeSegments(relative: string): { segments: string[] } | { problem: string } {
  const checked = relativeSegments(relative);
  if ("problem" in checked) return checked;
  if (checked.segments.length > SYNC_MAX_DEPTH) return { problem: "too deep" };
  return checked;
}

/** A projected copy's path, split into the folder it lives in and the file it is; null when it is not one. */
function projectionPath(dest: string): { root: ProjectionRoot; slug: string; rel: string } | null {
  const root = PROJECTION_ROOTS.find((candidate) => dest.startsWith(`${candidate}/`));
  if (!root) return null;
  const [slug, ...file] = dest.slice(root.length + 1).split("/");
  if (!slug || file.length === 0 || !isSkillSlug(slug)) return null;
  if ("problem" in skillRelativeSegments(file.join("/"))) return null;
  return { root, slug, rel: file.join("/") };
}

/** The folders Threebot may have created and may remove again: the two roots it projects into, nothing else. */
const CREATED_ROOTS = [".agents", ".claude"] as const;

/**
 * Whether a folder on the manifest's `createdDirs` list is one Threebot has any business removing: a projection
 * root, its `skills` folder, one skill folder inside it and that skill's own subfolders. Anything else — `.bot`,
 * `.agents/other`, a folder above the projection root — is refused, so a hand-edited manifest can't aim a
 * removal at the rest of the Bot.
 */
function createdDirProblem(dir: string): boolean {
  if (!dir || dir.startsWith("/") || dir.includes("\\") || /^[a-z]:/i.test(dir)) return true;
  const parts = dir.split("/");
  if (!(CREATED_ROOTS as readonly string[]).includes(parts[0])) return true;
  // A projection root itself (`.agents`) or its `skills` folder.
  if (parts.length === 1) return false;
  if (parts.length === 2) return parts[1] !== "skills";
  // `.agents/skills/<slug>` and what `ensureParents` makes under it: three segments plus the skill's own path.
  if (!isSkillSlug(parts[2]) || parts.length > SYNC_MAX_DEPTH + 2) return true;
  return parts.slice(3).some((segment) => Boolean(segmentProblem(segment)));
}

// ---------- the manifest ----------

/**
 * One file of the canonical folder, and the hash it was last seen with. `createdByThreebot` is false for a file
 * the user already had (a skill folder they shared): Threebot tracks it, but it is never its to delete.
 */
export type SkillProjection = { slug: string; targetRoot: ProjectionRoot; sha256: string; createdByThreebot: boolean; source: "bot" | "shared" };
export type SkillManifest = { version: 1 | 2; projections: Record<string, SkillProjection>; createdDirs: string[] };

export const emptyManifest = (): SkillManifest => ({ version: SKILL_MANIFEST_VERSION, projections: {}, createdDirs: [] });
export const manifestFile = (workspaceRoot: string) => path.join(workspaceRoot, ...SKILLS_MANIFEST_PATH.split("/"));
/** The lock one Bot's skills share: sync, adoption, reception from a peer and de-adoption run one at a time. */
export const skillsLock = (workspaceRoot: string) => path.join(workspaceRoot, ...CANONICAL_SKILL_ROOT.split("/"));

const SHA256 = /^[0-9a-f]{64}$/;

/** A parsed manifest, or null: an unknown version or an unsafe path makes every write unsafe. */
export function validateManifest(value: unknown): SkillManifest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as { version?: unknown; projections?: unknown; createdDirs?: unknown };
  if (raw.version !== 1 && raw.version !== 2) return null;
  const version = raw.version as 1 | 2;
  if (!raw.projections || typeof raw.projections !== "object" || Array.isArray(raw.projections)) return null;
  const projections: Record<string, SkillProjection> = {};
  for (const [dest, entry] of Object.entries(raw.projections as Record<string, unknown>)) {
    const parsed = projectionPath(dest);
    if (!parsed) return null;
    const projection = entry as Partial<SkillProjection> | null;
    if (!projection || typeof projection !== "object") return null;
    if (projection.slug !== parsed.slug || projection.targetRoot !== parsed.root) return null;
    if (typeof projection.createdByThreebot !== "boolean") return null;
    if (typeof projection.sha256 !== "string" || !SHA256.test(projection.sha256)) return null;
    // v1 defaults the source to the Bot's own skill; v2 requires an explicit, valid one. Unknown sources fail closed.
    let source: "bot" | "shared";
    if (projection.source === undefined) {
      if (version === 2) return null;
      source = "bot";
    } else if (projection.source === "bot" || projection.source === "shared") source = projection.source;
    else return null;
    projections[dest] = { slug: parsed.slug, targetRoot: parsed.root, sha256: projection.sha256, createdByThreebot: projection.createdByThreebot, source };
  }
  const createdDirs: string[] = [];
  if (raw.createdDirs !== undefined) {
    if (!Array.isArray(raw.createdDirs)) return null;
    for (const dir of raw.createdDirs) {
      // Only the folders Threebot has any business removing: never memory, library or anything else.
      if (typeof dir !== "string" || createdDirProblem(dir)) return null;
      if (!createdDirs.includes(dir)) createdDirs.push(dir);
    }
  }
  return { version, projections, createdDirs };
}

async function readManifest(workspaceRoot: string): Promise<{ manifest: SkillManifest; error: boolean }> {
  let state: PathState;
  try { state = await inspectPath(workspaceRoot, SKILLS_MANIFEST_PATH); }
  catch { return { manifest: emptyManifest(), error: true }; }
  // No manifest is a Bot whose skills were never projected; anything else in its place is not a manifest.
  if (state.kind === "missing") return { manifest: emptyManifest(), error: false };
  if (state.kind !== "file") return { manifest: emptyManifest(), error: true };
  const bytes = await readRegularFile(state.abs, MANIFEST_MAX_BYTES);
  if (!bytes) return { manifest: emptyManifest(), error: true };
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString("utf8")); } catch { return { manifest: emptyManifest(), error: true }; }
  const manifest = validateManifest(parsed);
  return manifest ? { manifest, error: false } : { manifest: emptyManifest(), error: true };
}

/** Windows briefly refuses to replace a file another process holds, as in `gateway.mts`'s `writeJson`. */
async function renameWithRetry(from: string, to: string) {
  for (let attempt = 1; ; attempt++) {
    try { await fs.rename(from, to); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || attempt >= 10 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
    }
  }
}

/** Replaces a file in one step: a reader sees the old bytes or the new ones, never half of either. */
async function writeFileAtomic(file: string, bytes: Buffer | string, mode = 0o644) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temp, bytes, { flag: "wx", mode });
    await renameWithRetry(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/** The manifest as it is written: sorted, so an unchanged one compares equal to the file on disk. */
function serializeManifest(manifest: SkillManifest): string {
  const projections = Object.fromEntries(Object.entries(manifest.projections).sort(([a], [b]) => a.localeCompare(b)));
  const createdDirs = [...new Set(manifest.createdDirs)].sort();
  // Downgrade-safe: v1 while every copy is the Bot's own, v2 as soon as a shared copy is recorded.
  const version = Object.values(projections).some((entry) => entry.source === "shared") ? 2 : 1;
  return `${JSON.stringify({ version, projections, createdDirs }, null, 2)}\n`;
}

async function writeManifest(workspaceRoot: string, manifest: SkillManifest) {
  // Never persist a manifest this gateway would refuse to read back: the copies it lists would be orphaned.
  const validated = validateManifest(manifest);
  if (!validated) throw failure("Threebot won't write a skill manifest it couldn't read back.", 409);
  await ensureParents(workspaceRoot, SKILLS_MANIFEST_PATH, new Set());
  const state = await inspectPath(workspaceRoot, SKILLS_MANIFEST_PATH);
  // A link, a folder or a special file where the manifest goes is somebody else's; nothing is written through it.
  if (state.kind !== "missing" && state.kind !== "file") throw failure("Threebot won't write its skill manifest where something else is.", 409);
  await writeFileAtomic(manifestFile(workspaceRoot), serializeManifest(validated));
}

// ---------- reading what is on disk ----------

type PathState =
  | { kind: "missing" }
  | { kind: "symlink"; at: string }
  | { kind: "blocked"; at: string }
  | { kind: "dir" }
  | { kind: "file"; abs: string };

/**
 * What a workspace-relative path is right now, checking every component on the way: a link anywhere in the
 * path is reported before anything is read or written through it.
 */
async function inspectPath(workspaceRoot: string, relative: string): Promise<PathState> {
  const parts = relative.split("/");
  let current = workspaceRoot;
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    let info;
    try { info = await fs.lstat(current); }
    catch (error) { if (isMissing(error)) return { kind: "missing" }; throw error; }
    const at = parts.slice(0, index + 1).join("/");
    if (info.isSymbolicLink()) return { kind: "symlink", at };
    const last = index === parts.length - 1;
    // A folder where a file is expected is a conflict, not this file with another name.
    if (last) return info.isFile() ? { kind: "file", abs: current } : info.isDirectory() ? { kind: "dir" } : { kind: "blocked", at };
    if (!info.isDirectory()) return { kind: "blocked", at };
  }
  return { kind: "missing" };
}

/**
 * The bytes of a regular file, or null when it is anything else: a link, a folder, a FIFO or a device. The
 * opened handle is checked against the name afterwards, so a file swapped in between is refused too.
 */
async function readRegularFile(abs: string, maxBytes = SYNC_MAX_FILE_BYTES): Promise<Buffer | null> {
  let handle: fs.FileHandle | undefined;
  try {
    const before = await fs.lstat(abs);
    if (!before.isFile()) return null;
    handle = await fs.open(abs, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > maxBytes) return null;
    const after = await fs.lstat(abs);
    if (!after.isFile() || after.ino !== opened.ino || after.dev !== opened.dev) return null;
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return bytes.subarray(0, offset);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  } finally { await handle?.close().catch(() => {}); }
}

export type CanonicalFile = { rel: string; bytes: Buffer; sha256: string; size: number };
export type CanonicalSkill = { slug: string; title: string; description: string; files: CanonicalFile[] };

type SkillRead = { skill: CanonicalSkill } | { problem: "unsafe" };

/**
 * Every file of one skill folder, refusing anything a copy could not reproduce safely: a link at any level, a
 * name the target filesystem would fold or refuse, a special file, or more bytes or files than the limits.
 */
async function readSkillFolder(workspaceRoot: string, folder: string, slug: string): Promise<SkillRead> {
  const base = `${folder}/${slug}`;
  const start = await inspectPath(workspaceRoot, base);
  if (start.kind !== "dir") return { problem: "unsafe" };
  const files: CanonicalFile[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  const walk = async (relative: string, depth: number): Promise<boolean> => {
    // `depth` is how many folders sit between `<slug>` and this one, so a file here has `depth + 1` segments.
    const abs = path.join(workspaceRoot, ...relative.split("/"));
    let entries;
    try { entries = await fs.readdir(abs, { withFileTypes: true }); }
    catch { return false; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      // Skip OS clutter, git placeholders and leftover atomic-write temps (matching export and node-sync).
      if (entry.name.startsWith(".") || entry.name.toLowerCase().endsWith(".tmp")) continue;
      const childRel = `${relative}/${entry.name}`;
      const problem = segmentProblem(entry.name);
      if (problem) return false;
      // Two names that one filesystem keeps apart and another folds into one cannot be projected faithfully.
      const folded = childRel.slice(base.length + 1).normalize("NFC").toLowerCase();
      if (seen.has(folded)) return false;
      seen.add(folded);
      if (entry.isSymbolicLink()) return false;
      if (entry.isDirectory()) {
        // One more folder would put every file inside it past the same limit `skillRelativeSegments` enforces.
        if (depth + 1 >= SYNC_MAX_DEPTH) return false;
        if (!(await walk(childRel, depth + 1))) return false;
        continue;
      }
      if (!entry.isFile()) return false;
      // `d1/…/d7/f.md` is 8 segments: the deepest a projected copy's path may be.
      if (depth >= SYNC_MAX_DEPTH) return false;
      if (files.length >= SYNC_MAX_FILES_PER_SKILL) return false;
      const state = await inspectPath(workspaceRoot, childRel);
      if (state.kind !== "file") return false;
      const bytes = await readRegularFile(state.abs);
      if (!bytes) return false;
      totalBytes += bytes.length;
      if (bytes.length > SYNC_MAX_FILE_BYTES || totalBytes > SYNC_MAX_SKILL_BYTES) return false;
      files.push({ rel: childRel.slice(base.length + 1), bytes, sha256: digest(bytes), size: bytes.length });
    }
    return true;
  };
  if (!(await walk(base, 0))) return { problem: "unsafe" };
  const skillFile = files.find((file) => file.rel === "SKILL.md");
  // A folder without a SKILL.md is not a skill any harness would load.
  if (!skillFile) return { problem: "unsafe" };
  const declared = parseSkillFrontmatter(skillFile.bytes.toString("utf8"));
  return { skill: { slug, title: declared.name ?? slug, description: declared.description ?? "", files } };
}

type EffectiveSkill = CanonicalSkill & { source: "bot" | "shared" };

type CanonicalRead = {
  workspaceRoot: string;
  skills: CanonicalSkill[];
  /** Slugs whose folder could not be read safely: never projected, never cleaned up. */
  problems: Set<string>;
  manifest: SkillManifest;
  manifestError: boolean;
  incomplete: boolean;
  sharedSkills: CanonicalSkill[];
  sharedProblems: Set<string>;
  /** Every valid slug folder seen in the library, readable or not. */
  sharedPresent: Set<string>;
  sharedIncomplete: boolean;
  /** Slugs this Bot enables from the library (sanitized: valid, deduplicated). */
  enabledShared: Set<string>;
  /** Slugs this Bot's owner turned off: Threebot owns the copies, so it simply leaves them out. */
  disabled: Set<string>;
  appDir: string | null;
};

const sanitizeSlugs = (values: readonly string[] | undefined): Set<string> => new Set((values ?? []).filter((value) => typeof value === "string" && isSkillSlug(value)));
const BOT_METADATA_PATH = ".bot/bot.json";

/**
 * Reads the Bot's persisted skill settings directly from `.bot/bot.json` under the projection locks
 * without re-entering the `mainBots` registry lock. Returns null when no readable `.bot/bot.json`
 * exists (e.g. direct unit tests), so callers fall back to their own arguments.
 */
async function readPersistedSkillSettings(workspaceRoot: string): Promise<{ shared: Set<string>; disabled: Set<string> } | null> {
  let state: PathState;
  try { state = await inspectPath(workspaceRoot, BOT_METADATA_PATH); }
  catch { return null; }
  if (state.kind !== "file") return null;
  const bytes = await readRegularFile(state.abs, MANIFEST_MAX_BYTES).catch(() => null);
  if (!bytes) return null;
  try {
    const parsed = JSON.parse(bytes.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const meta = parsed as { sharedSkills?: unknown; disabledSkills?: unknown };
    return {
      shared: sanitizeSlugs(Array.isArray(meta.sharedSkills) ? meta.sharedSkills : undefined),
      disabled: sanitizeSlugs(Array.isArray(meta.disabledSkills) ? meta.disabledSkills : undefined),
    };
  } catch {
    return null;
  }
}

export type SharedLibraryRead = { skills: CanonicalSkill[]; problems: Set<string>; present: Set<string>; incomplete: boolean };

/** Every readable skill in `.botapp/skills/`, by the exact rules a Bot's own folder is read with. */
export async function readSharedLibrary(appDir: string): Promise<SharedLibraryRead> {
  const read: SharedLibraryRead = { skills: [], problems: new Set(), present: new Set(), incomplete: false };
  let dirState: PathState;
  try { dirState = await inspectPath(appDir, SHARED_SKILL_FOLDER); }
  catch { read.incomplete = true; return read; }
  if (dirState.kind === "missing") return read;
  if (dirState.kind !== "dir") { read.incomplete = true; return read; }
  let entries;
  try { entries = await fs.readdir(path.join(appDir, SHARED_SKILL_FOLDER), { withFileTypes: true }); }
  catch { read.incomplete = true; return read; }
  let total = 0;
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".") || entry.name.endsWith(".tmp")) continue;
    if (!isSkillSlug(entry.name)) { read.incomplete = true; continue; }
    read.present.add(entry.name);
    if (entry.isSymbolicLink() || !entry.isDirectory()) { read.incomplete = true; read.problems.add(entry.name); continue; }
    if (total >= SYNC_MAX_FILES) { read.incomplete = true; break; }
    const result = await readSkillFolder(appDir, SHARED_SKILL_FOLDER, entry.name);
    if ("problem" in result) { read.incomplete = true; read.problems.add(entry.name); continue; }
    total += result.skill.files.length;
    if (total > SYNC_MAX_FILES) { read.incomplete = true; read.problems.add(entry.name); break; }
    read.skills.push(result.skill);
  }
  return read;
}

async function readCanonical(workspaceRoot: string, appDir?: string | null, sharedSlugs?: readonly string[], disabledSlugs?: readonly string[]): Promise<CanonicalRead> {
  const [{ manifest, error: manifestError }, persisted] = await Promise.all([
    readManifest(workspaceRoot),
    readPersistedSkillSettings(workspaceRoot),
  ]);
  const read: CanonicalRead = {
    workspaceRoot, skills: [], problems: new Set(), manifest, manifestError, incomplete: false,
    sharedSkills: [], sharedProblems: new Set(), sharedPresent: new Set(), sharedIncomplete: false,
    enabledShared: persisted?.shared ?? sanitizeSlugs(sharedSlugs),
    disabled: persisted?.disabled ?? sanitizeSlugs(disabledSlugs), appDir: appDir ?? null,
  };
  const finish = async (value: CanonicalRead) => {
    if (appDir) {
      const shared = await readSharedLibrary(appDir);
      value.sharedSkills = shared.skills;
      value.sharedProblems = shared.problems;
      value.sharedPresent = shared.present;
      value.sharedIncomplete = shared.incomplete;
    }
    return value;
  };
  let dirState: PathState;
  try { dirState = await inspectPath(workspaceRoot, CANONICAL_SKILL_ROOT); }
  catch { read.incomplete = true; return finish(read); }
  if (dirState.kind === "missing") return finish(read);
  if (dirState.kind !== "dir") { read.incomplete = true; return finish(read); }
  const skillsDir = path.join(workspaceRoot, ...CANONICAL_SKILL_ROOT.split("/"));
  let entries;
  try { entries = await fs.readdir(skillsDir, { withFileTypes: true }); }
  catch { read.incomplete = true; return finish(read); }
  let total = 0;
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === path.basename(SKILLS_MANIFEST_PATH) || entry.name.startsWith(".") || entry.name.endsWith(".tmp")) continue;
    if (!isSkillSlug(entry.name)) { read.incomplete = true; continue; }
    if (entry.isSymbolicLink() || !entry.isDirectory()) { read.incomplete = true; read.problems.add(entry.name); continue; }
    if (total >= SYNC_MAX_FILES) { read.incomplete = true; break; }
    const result = await readSkillFolder(workspaceRoot, CANONICAL_SKILL_ROOT, entry.name);
    if ("problem" in result) { read.incomplete = true; read.problems.add(entry.name); continue; }
    total += result.skill.files.length;
    if (total > SYNC_MAX_FILES) { read.incomplete = true; read.problems.add(entry.name); break; }
    read.skills.push(result.skill);
  }
  return finish(read);
}

/** The Bot's own readable skills plus the enabled, readable, non-overridden shared ones it has not turned off. */
function effectiveSkills(read: CanonicalRead): EffectiveSkill[] {
  const own = new Set([...read.skills.map((skill) => skill.slug), ...read.problems]);
  const shared = read.sharedSkills
    .filter((skill) => read.enabledShared.has(skill.slug) && !own.has(skill.slug) && !read.disabled.has(skill.slug))
    .map((skill) => ({ ...skill, source: "shared" as const }));
  return [
    ...read.skills.filter((skill) => !read.disabled.has(skill.slug)).map((skill) => ({ ...skill, source: "bot" as const })),
    ...shared,
  ];
}

async function canonicalWorkspace(workspaceRoot: string): Promise<string | null> {
  try {
    const resolved = await fs.realpath(workspaceRoot);
    return (await fs.stat(resolved)).isDirectory() ? resolved : null;
  } catch { return null; }
}

// ---------- status ----------

export type SkillTargetState = { root: ProjectionRoot; destination: string; status: SkillTargetStatus; replaceableSymlink?: boolean };
export type CanonicalSkillState = { slug: string; title: string; description: string; targets: SkillTargetState[]; source?: "bot" | "shared"; disabled?: boolean };
export type SharedSkillAvailability = "available" | "missing" | "unreadable";
export type SharedSkillState = {
  slug: string; title: string; description: string; enabled: boolean;
  availability: SharedSkillAvailability; overriddenByBot: boolean; targets: SkillTargetState[];
  /** Filled in by the routes, which know every Bot; the sync layer alone cannot name other Bots. */
  usedBy?: { slug: string; name: string }[];
};
export type SharedLibrarySkill = { slug: string; title: string; description: string; usedBy: { slug: string; name: string }[]; usageCount: number };
export type ManagedSkillPath = { path: string; sha256: string };
export type BotSkillsSyncState = {
  canonical: CanonicalSkillState[];
  manifestError: boolean;
  /** Some skill folder could not be read at all, so an empty answer may not be the whole story. */
  incomplete: boolean;
  shared: SharedSkillState[];
  sharedIncomplete: boolean;
  /** Copies Threebot still verifies as its own: the archive uses them to avoid exporting them twice. */
  managedPaths: ManagedSkillPath[];
};
export type SyncSummary = { written: number; unchanged: number; deleted: number; conflicts: number };
export type BotSkillsSyncResult = BotSkillsSyncState & { summary: SyncSummary };

type Tracked = (relative: string) => boolean;

/** `managedSha256` is set whenever the on-disk copy still matches the manifest (synced or awaiting an update). */
type FileCheck = { status: SkillTargetStatus; destination: string; managedSha256?: string; replaceable?: boolean };
const SYNCED: FileCheck = { status: "synced", destination: "" };

/** Where one canonical file stands in one harness folder, deciding with the manifest and git's own answer. */
async function checkProjection(
  workspaceRoot: string,
  root: ProjectionRoot,
  slug: string,
  file: CanonicalFile,
  manifest: SkillManifest,
  tracked: Tracked,
): Promise<FileCheck> {
  const dest = `${root}/${slug}/${file.rel}`;
  const state = await inspectPath(workspaceRoot, dest);
  if (state.kind === "blocked" || state.kind === "dir") return { status: "unmanaged", destination: `${root}/${slug}` };
  // Git first: a tracked symlink is reported as git-tracked and never offered for replacement.
  if (tracked(dest)) return { status: "git-tracked", destination: dest };
  // The exact path that is a link, which may be a folder above the file itself. Only a link at the exact
  // skill folder (`<root>/<slug>`) is replaceable; a parent link, a link inside the skill, or a folder
  // with any git-tracked path under it is not.
  if (state.kind === "symlink") {
    if (state.at === `${root}/${slug}` && tracked(state.at)) return { status: "git-tracked", destination: state.at };
    return { status: "symlink", destination: state.at, replaceable: state.at === `${root}/${slug}` };
  }
  if (state.kind !== "file") return { status: "pending", destination: `${root}/${slug}` };
  const managed = manifest.projections[dest];
  // A file Threebot never wrote belongs to the user, even when its name matches.
  if (!managed) return { status: "unmanaged", destination: `${root}/${slug}` };
  const bytes = await readRegularFile(state.abs, SYNC_MAX_FILE_BYTES);
  if (!bytes) return { status: "modified", destination: dest };
  const current = digest(bytes);
  if (current !== managed.sha256) return { status: "modified", destination: dest };
  // Still our unmodified copy: up to date when it matches the canonical bytes, or pending an update otherwise.
  return current === file.sha256
    ? { ...SYNCED, managedSha256: current }
    : { status: "pending", destination: `${root}/${slug}`, managedSha256: current };
}

/** The order a skill's problems are reported in: the first one is the one that stops the copy. */
const SEVERITY: SkillTargetStatus[] = ["symlink", "git-tracked", "unmanaged", "modified", "pending", "synced"];

function worst(checks: FileCheck[]): FileCheck {
  for (const status of SEVERITY) {
    const found = checks.find((check) => check.status === status);
    if (found) return found;
  }
  return SYNCED;
}

async function skillState(skill: CanonicalSkill, workspaceRoot: string, manifest: SkillManifest, tracked: Tracked, disabled = false): Promise<{ state: CanonicalSkillState; synced: ManagedSkillPath[] }> {
  const targets: SkillTargetState[] = [];
  const synced: ManagedSkillPath[] = [];
  for (const root of PROJECTION_ROOTS) {
    const checks = await Promise.all(skill.files.map((file) => checkProjection(workspaceRoot, root, skill.slug, file, manifest, tracked)));
    let found = worst(checks);
    // A tracked file under a symlink reports as git-tracked, never as a replaceable symlink.
    if (found.status === "symlink" && checks.some((check) => check.status === "git-tracked")) found = checks.find((check) => check.status === "git-tracked") ?? found;
    const replaceable = Boolean(found.replaceable) && !checks.some((check) => check.status === "git-tracked");
    targets.push({ root, destination: found.status === "synced" ? `${root}/${skill.slug}` : found.destination, status: found.status, ...(replaceable ? { replaceableSymlink: true } : {}) });
    // Verified once, while checking: a copy Threebot wrote whose bytes still match the manifest.
    for (const [index, check] of checks.entries()) {
      if (check.managedSha256) synced.push({ path: `${root}/${skill.slug}/${skill.files[index].rel}`, sha256: check.managedSha256 });
    }
  }
  return { state: { slug: skill.slug, title: skill.title, description: skill.description, targets, ...(disabled ? { disabled: true } : {}) }, synced };
}

function problemState(skill: { slug: string; title: string; description: string }): CanonicalSkillState {
  return {
    slug: skill.slug,
    title: skill.title,
    description: skill.description,
    targets: PROJECTION_ROOTS.map((root) => ({ root, destination: `${root}/${skill.slug}`, status: "pending" as const })),
  };
}

async function trackedLookup(workspaceRoot: string, adopted: AdoptedBot | null | undefined, hasPaths: boolean, git: Git = runGit): Promise<Tracked> {
  const repo = adopted?.git;
  if (!repo || !hasPaths) return () => false;
  let out: string;
  try {
    // Query only the two constant projection roots once (never one pathspec per skill file, which hits Windows ENAMETOOLONG).
    out = await git(workspaceRoot, ["ls-files", "-z", "--", ...PROJECTION_ROOTS.map((root) => `:(literal)${root}`)]);
  } catch (error) {
    // Without git's answer, a write could land on a tracked file: refuse instead of guessing.
    throw failure(`Couldn't ask git which skill files this project tracks: ${(error as Error).message}`, 409);
  }
  const trackedFiles = new Set(out.split("\0").filter(Boolean));
  const trackedAncestors = new Set<string>();
  for (const file of trackedFiles) {
    let slash = file.indexOf("/");
    while (slash !== -1) {
      trackedAncestors.add(file.slice(0, slash));
      slash = file.indexOf("/", slash + 1);
    }
  }
  return (relative) => {
    if (trackedFiles.has(relative) || trackedAncestors.has(relative)) return true;
    let slash = relative.indexOf("/");
    while (slash !== -1) {
      if (trackedFiles.has(relative.slice(0, slash))) return true;
      slash = relative.indexOf("/", slash + 1);
    }
    return false;
  };
}

async function collectState(read: CanonicalRead, tracked: Tracked): Promise<BotSkillsSyncState> {
  const canonical: CanonicalSkillState[] = [];
  const managedPaths: ManagedSkillPath[] = [];
  for (const skill of read.skills) {
    const checked = await skillState(skill, read.workspaceRoot, read.manifest, tracked, read.disabled.has(skill.slug));
    canonical.push(checked.state);
    managedPaths.push(...checked.synced);
  }
  for (const slug of [...read.problems].sort()) canonical.push(problemState({ slug, title: slug, description: "" }));
  canonical.sort((a, b) => a.slug.localeCompare(b.slug));
  // Managed copies of enabled shared skills count for export too, but only when they are the effective copy.
  const ownSlugs = new Set([...read.skills.map((skill) => skill.slug), ...read.problems]);
  for (const skill of effectiveSkills(read).filter((entry) => entry.source === "shared")) {
    const checked = await skillState(skill, read.workspaceRoot, read.manifest, tracked);
    managedPaths.push(...checked.synced);
  }
  const shared: SharedSkillState[] = [];
  const sharedSlugs = [...new Set([...read.sharedPresent, ...read.enabledShared])].sort();
  for (const slug of sharedSlugs) {
    const readable = read.sharedSkills.find((skill) => skill.slug === slug);
    const overriddenByBot = ownSlugs.has(slug);
    const enabled = read.enabledShared.has(slug);
    const availability: SharedSkillAvailability = readable ? "available" : read.sharedProblems.has(slug) ? "unreadable" : "missing";
    let targets: SkillTargetState[];
    if (enabled && readable && !overriddenByBot) {
      targets = (await skillState(readable, read.workspaceRoot, read.manifest, tracked)).state.targets;
    } else {
      targets = PROJECTION_ROOTS.map((root) => ({ root, destination: `${root}/${slug}`, status: "pending" as const }));
    }
    shared.push({ slug, title: readable?.title ?? slug, description: readable?.description ?? "", enabled, availability, overriddenByBot, targets });
  }
  return {
    canonical,
    manifestError: read.manifestError,
    incomplete: read.incomplete,
    shared,
    sharedIncomplete: read.sharedIncomplete,
    managedPaths: read.manifestError ? [] : managedPaths.sort((a, b) => a.path.localeCompare(b.path)),
  };
}

/** Lock order (strict DAG): shared library before the Bot's own skills lock, never the reverse. */
async function withSharedThenSkills<T>(appDir: string | null | undefined, workspace: string, work: () => Promise<T>): Promise<T> {
  if (!appDir) return withFileLock(skillsLock(workspace), work);
  return withFileLock(sharedSkillsLock(appDir), () => withFileLock(skillsLock(workspace), work));
}

/**
 * What the Bot's canonical skills look like right now, in the canonical folder and in both harness folders.
 * Reads only: opening the Skills page never writes to the disk.
 */
export async function inspectBotSkillsSync({ workspaceRoot, adopted, git, appDir, sharedSlugs, disabledSlugs }: {
  workspaceRoot: string;
  adopted?: AdoptedBot | null;
  git?: Git;
  appDir?: string | null;
  sharedSlugs?: readonly string[];
  disabledSlugs?: readonly string[];
}): Promise<BotSkillsSyncState> {
  const workspace = await canonicalWorkspace(workspaceRoot);
  if (!workspace) return { canonical: [], manifestError: false, incomplete: true, shared: [], sharedIncomplete: Boolean(appDir), managedPaths: [] };
  const run = async () => {
    const read = await readCanonical(workspace, appDir, sharedSlugs, disabledSlugs);
    if (read.manifestError) {
      const state = await collectState({ ...read, manifest: emptyManifest() }, () => false);
      return { ...state, manifestError: true, managedPaths: [] };
    }
    const hasPaths = read.skills.length > 0 || effectiveSkills(read).length > 0 || Object.keys(read.manifest.projections).length > 0;
    const tracked = await trackedLookup(workspace, adopted, hasPaths, git);
    return collectState(read, tracked);
  };
  return appDir ? withFileLock(sharedSkillsLock(appDir), run) : run();
}

// ---------- syncing ----------

type Plan = { file: CanonicalFile; root: ProjectionRoot; dest: string; expectedSha256: string | null };

/** Creates the folders a destination needs, recording the ones Threebot made so they can be removed again. */
async function ensureParents(workspaceRoot: string, dest: string, createdDirs: Set<string>) {
  const parts = dest.split("/").slice(0, -1);
  let current = workspaceRoot;
  let relative = "";
  for (const part of parts) {
    current = path.join(current, part);
    relative = relative ? `${relative}/${part}` : part;
    let info;
    try { info = await fs.lstat(current); }
    catch (error) { if (!isMissing(error)) throw error; info = null; }
    if (info?.isSymbolicLink()) throw failure(`${relative} is a symbolic link.`, 409);
    if (info && !info.isDirectory()) throw failure(`${relative} is not a folder.`, 409);
    if (!info) {
      await fs.mkdir(current);
      createdDirs.add(relative);
    }
  }
}

/** Removes only the folders Threebot created, deepest first, and only while they stay empty. */
async function pruneCreatedDirs(workspaceRoot: string, dirs: Iterable<string>): Promise<string[]> {
  const deepestFirst = [...new Set(dirs)].sort((a, b) => b.split("/").length - a.split("/").length || b.localeCompare(a));
  const kept: string[] = [];
  for (const dir of deepestFirst) {
    // Never `rmdir` through a link: the folder it points at is somebody else's, and may not be empty.
    if ((await inspectPath(workspaceRoot, dir)).kind !== "dir") { kept.push(dir); continue; }
    try { await fs.rmdir(path.join(workspaceRoot, ...dir.split("/"))); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      // Not empty (the user put something there), or not ours to remove right now: keep it on the list.
      kept.push(dir);
    }
  }
  return kept.sort();
}

type RunOptions = { workspaceRoot: string; adopted?: AdoptedBot | null; git?: Git; appDir?: string | null; sharedSlugs?: readonly string[]; disabledSlugs?: readonly string[] };

/** The sync itself, called with the Bot's skills lock already held (and the shared lock before it, when appDir is given). */
async function runSync({ workspaceRoot, adopted, git, appDir, sharedSlugs, disabledSlugs }: RunOptions): Promise<BotSkillsSyncResult> {
  const read = await readCanonical(workspaceRoot, appDir, sharedSlugs, disabledSlugs);
  const summary: SyncSummary = { written: 0, unchanged: 0, deleted: 0, conflicts: 0 };
  // A manifest that can't be read is never rewritten: the copies on disk are left exactly as they are.
  if (read.manifestError) {
    const state = await collectState(read, () => false);
    return { ...state, manifestError: true, managedPaths: [], summary };
  }
  const manifest = read.manifest;
  const tracked = await trackedLookup(workspaceRoot, adopted, effectiveSkills(read).length > 0 || Object.keys(manifest.projections).length > 0, git);
  const createdDirs = new Set(manifest.createdDirs);
  // Every destination a readable skill still wants: a copy that is not written here is never treated as obsolete.
  const live = new Set<string>();
  let persisted = serializeManifest(manifest);

  const effective = effectiveSkills(read);
  for (const skill of effective) {
    const plans: Plan[] = [];
    for (const root of PROJECTION_ROOTS) {
      for (const file of skill.files) {
        const dest = `${root}/${skill.slug}/${file.rel}`;
        const check = await checkProjection(workspaceRoot, root, skill.slug, file, manifest, tracked);
        live.add(dest);
        // A copy that is already right, or one the user edited, is not written again.
        if (check.status === "synced") {
          summary.unchanged++;
          const managed = manifest.projections[dest];
          // The Bot's own skill now overrides a shared copy (or the reverse): the bytes are right, the source flips.
          if (managed && managed.source !== skill.source) manifest.projections[dest] = { ...managed, source: skill.source };
          continue;
        }
        if (check.status !== "pending") { summary.conflicts++; continue; }
        plans.push({ file, root, dest, expectedSha256: check.managedSha256 ?? null });
      }
    }
    for (const plan of plans) {
      await ensureParents(workspaceRoot, plan.dest, createdDirs);
      const currentState = await inspectPath(workspaceRoot, plan.dest);
      const previous = manifest.projections[plan.dest];
      if (plan.expectedSha256 === null) {
        // Re-checked under the lock: anything that appeared in between is the user's, not ours to replace.
        if (currentState.kind !== "missing") { summary.conflicts++; continue; }
      } else {
        // An outdated copy Threebot wrote: replace it only if it is still that exact regular file.
        if (currentState.kind !== "file") { summary.conflicts++; continue; }
        const currentBytes = await readRegularFile(currentState.abs, SYNC_MAX_FILE_BYTES);
        if (!currentBytes || digest(currentBytes) !== plan.expectedSha256) { summary.conflicts++; continue; }
      }
      await writeFileAtomic(path.join(workspaceRoot, ...plan.dest.split("/")), plan.file.bytes);
      manifest.projections[plan.dest] = {
        slug: skill.slug,
        targetRoot: plan.root,
        sha256: plan.file.sha256,
        source: skill.source,
        // A file Threebot creates is its own; one it only updates keeps the ownership it already had.
        createdByThreebot: plan.expectedSha256 === null ? true : previous?.createdByThreebot ?? true,
      };
      summary.written++;
      // Right now, not after the whole skill: an interrupted sync never leaves a file it wrote unowned.
      const current = serializeManifest({ ...manifest, createdDirs: [...createdDirs] });
      if (current !== persisted) { await writeManifest(workspaceRoot, { ...manifest, createdDirs: [...createdDirs] }); persisted = current; }
    }
  }

  // Obsolete copies: the canonical file or the whole skill is gone. Only what Threebot wrote and nothing
  // changed since is deleted; a skill that couldn't be read is left alone with everything it projected, and
  // an inventory this sync couldn't read whole (`incomplete`) removes nothing at all.
  const unreadable = new Set([...read.problems, ...read.sharedProblems]);
  const inventoryIncomplete = read.incomplete || read.sharedIncomplete;
  for (const dest of inventoryIncomplete ? [] : Object.keys(manifest.projections).sort()) {
    const projection = manifest.projections[dest];
    if (live.has(dest) || unreadable.has(projection.slug)) continue;
    // A file the user already had: Threebot stops tracking it, and leaves it exactly where it is.
    if (!projection.createdByThreebot) { delete manifest.projections[dest]; continue; }
    const state = await inspectPath(workspaceRoot, dest);
    // Nothing left to delete, or somebody else's file or folder took the path: the entry is just stale.
    if (state.kind !== "symlink" && state.kind !== "file") { delete manifest.projections[dest]; continue; }
    if (state.kind === "symlink") { summary.conflicts++; continue; }
    if (tracked(dest)) { summary.conflicts++; continue; }
    const bytes = await readRegularFile(state.abs);
    if (!bytes || digest(bytes) !== projection.sha256) { summary.conflicts++; continue; }
    await fs.rm(state.abs, { force: true });
    delete manifest.projections[dest];
    summary.deleted++;
  }

  const remainingDirs = await pruneCreatedDirs(workspaceRoot, createdDirs);
  const settled = serializeManifest({ ...manifest, createdDirs: remainingDirs });
  // A Bot whose skills were never projected gets no manifest, and no `.bot/skills` folder, from a sync.
  if (settled !== persisted) await writeManifest(workspaceRoot, { ...manifest, createdDirs: remainingDirs });
  if (adopted?.git) await writeSkillExcludes(adopted, manifest);
  return { ...(await collectState(read, tracked)), summary, manifestError: false };
}

/** The Bot's exclude block with adoption's patterns plus one exact pattern per copy Threebot itself wrote. */
async function writeSkillExcludes(entry: AdoptedBot, manifest: SkillManifest) {
  const git = entry.git;
  if (!git) return;
  // A file the user already had is not Threebot's to hide from their `git status`.
  const owned = Object.entries(manifest.projections).filter(([, projection]) => projection.createdByThreebot).map(([dest]) => dest);
  const patterns = [...excludePatterns(entry), ...owned.sort().map((dest) => excludePattern(git.prefix, dest))];
  // `writeExcludeBlock` serializes on the exclude file itself: adoption may be rewriting its block meanwhile.
  await writeExcludeBlock(git.exclude, entry.slug, patterns);
}

/** Projects the Bot's canonical skills into both harness folders, and removes the copies it still owns. */
export async function syncBotSkills(options: RunOptions): Promise<BotSkillsSyncResult> {
  const workspace = await canonicalWorkspace(options.workspaceRoot);
  if (!workspace) return { canonical: [], manifestError: false, incomplete: true, shared: [], sharedIncomplete: Boolean(options.appDir), managedPaths: [], summary: { written: 0, unchanged: 0, deleted: 0, conflicts: 0 } };
  return withSharedThenSkills(options.appDir, workspace, () => runSync({ ...options, workspaceRoot: workspace }));
}

// ---------- sharing one harness skill with the others ----------

/** The skill folder copy adopted into `.bot/skills`, and where it now stands. */
export type AdoptedSkill = { slug: string; sourceFolder: string; targets: SkillTargetState[] };

/**
 * Copies one skill out of a harness folder into the Bot's canonical folder, so every harness reads it, and
 * projects it to the other folder.
 *
 * When the source folder is one Threebot projects into and every source file is a plain file the project
 * doesn't track, those files are recorded in the manifest with the hashes just read: the folder the user
 * copied from is then seen as a managed copy instead of an unmanaged duplicate. Nothing there is rewritten,
 * and a file in the other folder that Threebot doesn't own is left untouched and reported.
 */
export async function adoptSkillToCanonical({ workspaceRoot, sourceFolder, slug, adopted, git, appDir, sharedSlugs }: RunOptions & { sourceFolder: string; slug: string }): Promise<BotSkillsSyncResult & { adopted: AdoptedSkill }> {
  const workspace = await canonicalWorkspace(workspaceRoot);
  if (!workspace) throw failure("This Bot's folder is not available on this machine.", 409);
  if (!(SKILL_ROOTS as readonly string[]).includes(sourceFolder)) throw failure("Choose a skill folder Threebot can read.");
  if (!isSkillSlug(slug)) throw failure("Choose a skill name of lowercase letters, numbers and dashes.");
  return withSharedThenSkills(appDir, workspace, async () => {
    const existing = await inspectPath(workspace, `${CANONICAL_SKILL_ROOT}/${slug}`);
    if (existing.kind !== "missing") throw failure(`This Bot already has its own skill named ${slug}.`, 409);
    const { manifest, error: manifestError } = await readManifest(workspace);
    // Fail closed: recording ownership in a manifest this gateway can't read would rewrite the user's file.
    if (manifestError) throw failure("Threebot can't read this Bot's skill manifest, so it won't change its skills.", 409);
    const sourceState = await inspectPath(workspace, `${sourceFolder}/${slug}`);
    if (sourceState.kind === "symlink") throw failure(`${sourceFolder}/${slug} is a symbolic link, so Threebot won't copy it.`, 409);
    if (sourceState.kind !== "dir") throw failure(`There is no skill folder at ${sourceFolder}/${slug}.`, 409);
    const source = await readSkillFolder(workspace, sourceFolder, slug);
    if ("problem" in source) throw failure(`${sourceFolder}/${slug} has files Threebot can't copy safely.`, 409);
    const inProjectionRoot = (PROJECTION_ROOTS as readonly string[]).includes(sourceFolder);
    const tracked = await trackedLookup(workspace, adopted, inProjectionRoot && source.skill.files.length > 0, git);

    try {
      for (const file of source.skill.files) {
        const dest = `${CANONICAL_SKILL_ROOT}/${slug}/${file.rel}`;
        // Its own folder is Threebot's: `createdDirs` only tracks folder removal in the harness folders.
        await ensureParents(workspace, dest, new Set());
        await writeFileAtomic(path.join(workspace, ...dest.split("/")), file.bytes);
      }
    } catch (error) {
      // Nothing half-copied is left behind: the canonical folder is Threebot's, and it made this one.
      await fs.rm(path.join(workspace, ...CANONICAL_SKILL_ROOT.split("/"), slug), { recursive: true, force: true }).catch(() => {});
      throw error;
    }

    // The folder the user shared from becomes one of the managed copies, untouched and already up to date.
    if (inProjectionRoot) {
      const eligible = source.skill.files.every((file) => !tracked(`${sourceFolder}/${slug}/${file.rel}`));
      if (eligible) {
        for (const file of source.skill.files) {
          manifest.projections[`${sourceFolder}/${slug}/${file.rel}`] = {
            slug,
            targetRoot: sourceFolder as ProjectionRoot,
            sha256: file.sha256,
            source: "bot",
            // They were here before Threebot: kept up to date, but never deleted on its behalf.
            createdByThreebot: false,
          };
        }
        await writeManifest(workspace, manifest);
      }
    }

    const result = await runSync({ workspaceRoot: workspace, adopted, git, appDir, sharedSlugs });
    const state = result.canonical.find((skill) => skill.slug === slug);
    return {
      ...result,
      adopted: {
        slug,
        sourceFolder,
        // The copies Threebot changed folders for: saying "both" would be a guess about the provider.
        targets: state?.targets ?? PROJECTION_ROOTS.map((root) => ({ root, destination: `${root}/${slug}`, status: "pending" as const })),
      },
    };
  });
}

// ---------- writing one skill folder ----------

/** One file beside a skill's `SKILL.md`, at its path inside the skill folder (`references/guide.md`). */
export type SkillFolderFile = { path: string; text: string };

/** A free folder name in `parent`: `foo_bar` and `foo-bar` both become `foo-bar`, the second as `foo-bar-2`. */
async function freeSkillName(workspaceRoot: string, parent: string, base: string): Promise<string> {
  const parentState = await inspectPath(workspaceRoot, parent);
  if (parentState.kind === "symlink") throw failure(`${parentState.at} is a symbolic link.`, 409);
  if (parentState.kind === "blocked") throw failure(`${parentState.at} is not a folder.`, 409);
  if (parentState.kind === "file") throw failure(`${parent} is not a folder.`, 409);
  if (parentState.kind === "missing") return base;
  const taken = async (name: string) => {
    const candidate = `${parent}/${name}`;
    const state = await inspectPath(workspaceRoot, candidate);
    if (state.kind === "missing") return false;
    // A blocker in the parent path affects every suffix equally; fail instead of retrying forever.
    if (state.kind === "symlink" && state.at !== candidate) throw failure(`${state.at} is a symbolic link.`, 409);
    if (state.kind === "blocked" && state.at !== candidate) throw failure(`${state.at} is not a folder.`, 409);
    return true;
  };
  if (!(await taken(base))) return base;
  for (let n = 2; ; n++) {
    const stem = base.slice(0, Math.max(1, 62 - String(n).length)).replace(/[-_. ]+$/, "");
    const name = `${stem || "skill"}-${n}`;
    if (!(await taken(name))) return name;
  }
}

/**
 * Writes one skill into a Bot's own space: `SKILL.md` and the files that come beside it, as plain files (`0644`,
 * never executable) in a free folder under `parent`. If any write fails halfway, the folder this call made is
 * removed and the error rethrown, so a Bot never keeps half a skill. Nothing is projected here: the caller syncs
 * once, when the Bot is whole, instead of once per skill.
 */
export async function writeCanonicalSkill(options: {
  workspaceRoot: string;
  /** `.bot/skills` for a canonical slug, `.agents/skills` for a name that can't be one. */
  parent: string;
  name: string;
  text: string;
  files?: readonly SkillFolderFile[];
}): Promise<{ folder: string }> {
  const workspace = await canonicalWorkspace(options.workspaceRoot);
  if (!workspace) throw failure("This Bot's folder is not available on this machine.", 409);
  if (options.parent !== CANONICAL_SKILL_ROOT && !(SKILL_ROOTS as readonly string[]).includes(options.parent)) {
    throw failure(`A skill goes in ${CANONICAL_SKILL_ROOT} or one of ${SKILL_ROOTS.join(", ")}.`);
  }
  if (segmentProblem(options.name)) throw failure(`A skill can't be written at ${options.name}.`);
  // Nothing here may climb out of the skill's folder: the same segments a projected copy is read with.
  for (const file of options.files ?? []) {
    if ("problem" in skillRelativeSegments(file.path)) throw failure(`A skill file can't be written at ${file.path}.`);
  }
  return withFileLock(skillsLock(workspace), async () => {
    const folder = `${options.parent}/${await freeSkillName(workspace, options.parent, options.name)}`;
    const named: Array<readonly [string, string]> = [["SKILL.md", options.text], ...(options.files ?? []).map((file) => [file.path, file.text] as const)];
    try {
      for (const [relative, text] of named) {
        const dest = `${folder}/${relative}`;
        await ensureParents(workspace, dest, new Set());
        await writeFileAtomic(path.join(workspace, ...dest.split("/")), text);
      }
    } catch (problem) {
      // Only the folder this call made: the name was free under the lock, so nothing else lives there.
      await fs.rm(path.join(workspace, ...folder.split("/")), { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
      throw problem;
    }
    return { folder };
  });
}

// ---------- replacing a blocking symlink at the exact skill folder ----------

/**
 * Replaces the symlink sitting exactly at `<root>/<slug>` with the managed copy Threebot projects there.
 * Only that link is removed (`unlink`, never a recursive remove, never resolving its target): the folder it
 * pointed at is untouched. Parent folders must be real folders, the destination must not be tracked by Git,
 * and the skill must be a readable canonical skill or an enabled, available, non-overridden shared one.
 */
export async function replaceSkillSymlink({ workspaceRoot, appDir, root, slug, sharedSlugs, adopted, git }: RunOptions & { root: string; slug: string }): Promise<BotSkillsSyncResult> {
  if (!(PROJECTION_ROOTS as readonly string[]).includes(root)) throw failure("Choose a skill folder Threebot projects into.", 400);
  if (!isSkillSlug(slug)) throw failure("Choose a skill name of lowercase letters, numbers and dashes.", 400);
  const workspace = await canonicalWorkspace(workspaceRoot);
  if (!workspace) throw failure("This Bot's folder is not available on this machine.", 409);
  return withSharedThenSkills(appDir, workspace, async () => {
    const read = await readCanonical(workspace, appDir, sharedSlugs);
    if (read.manifestError) throw failure("Threebot can't read this Bot's skill manifest, so it won't replace the link.", 409);
    if (!effectiveSkills(read).some((skill) => skill.slug === slug)) {
      throw failure(`Only a skill this Bot owns or uses from the shared library can replace ${root}/${slug}.`, 409);
    }
    const targetAbs = path.join(workspace, ...`${root}/${slug}`.split("/"));
    // Every parent segment must be a real folder and the exact destination must be a link; re-checked
    // immediately before unlinking so a concurrent swap across the Git check is refused.
    const verifyTargetLink = async () => {
      let current = workspace;
      let relative = "";
      for (const part of root.split("/")) {
        current = path.join(current, part);
        relative = relative ? `${relative}/${part}` : part;
        let info;
        try { info = await fs.lstat(current); }
        catch { throw failure(`${relative} is not a folder Threebot can write into.`, 409); }
        if (info.isSymbolicLink()) throw failure(`${relative} is a symbolic link. Threebot won't replace a parent link.`, 409);
        if (!info.isDirectory()) throw failure(`${relative} is not a folder.`, 409);
      }
      let targetInfo;
      try { targetInfo = await fs.lstat(targetAbs); }
      catch { throw failure(`${root}/${slug} is not a symbolic link Threebot can replace.`, 409); }
      if (!targetInfo.isSymbolicLink()) throw failure(`${root}/${slug} is not a symbolic link.`, 409);
      return { dev: targetInfo.dev, ino: targetInfo.ino };
    };
    const before = await verifyTargetLink();
    // Git is asked before anything is removed: a tracked link stays exactly where it is.
    let tracked: Tracked;
    try { tracked = await trackedLookup(workspace, adopted, true, git); }
    catch (error) { throw failure(error instanceof Error ? error.message : "Couldn't ask git which skill files this project tracks.", 409); }
    if (tracked(`${root}/${slug}`)) throw failure(`${root}/${slug} is tracked by Git. It was left unchanged.`, 409);
    const after = await verifyTargetLink();
    if (after.dev !== before.dev || after.ino !== before.ino) {
      throw failure(`${root}/${slug} changed before Threebot could replace it.`, 409);
    }
    try { await fs.unlink(targetAbs); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform === "win32" && ["EPERM", "EISDIR", "EACCES"].includes(code ?? "")) await fs.rmdir(targetAbs);
      else throw error;
    }
    return runSync({ workspaceRoot: workspace, adopted, git, appDir, sharedSlugs });
  });
}

// ---------- the shared library ----------

/** Copies one canonical skill into `.botapp/skills/<slug>/`; refuses when the library already holds that slug. */
export async function promoteBotSkillToShared({ workspaceRoot, appDir, slug }: { workspaceRoot: string; appDir: string; slug: string }): Promise<{ slug: string; title: string; description: string }> {
  if (!isSkillSlug(slug)) throw failure("Choose a skill name of lowercase letters, numbers and dashes.", 400);
  const workspace = await canonicalWorkspace(workspaceRoot);
  if (!workspace) throw failure("This Bot's folder is not available on this machine.", 409);
  return withSharedThenSkills(appDir, workspace, async () => {
    const existing = await inspectPath(appDir, `${SHARED_SKILL_FOLDER}/${slug}`);
    if (existing.kind !== "missing") throw failure(`The shared library already has a skill named ${slug}.`, 409);
    const source = await readSkillFolder(workspace, CANONICAL_SKILL_ROOT, slug);
    if ("problem" in source) throw failure(`This Bot has no readable skill named ${slug} to add to the shared library.`, 409);
    try {
      for (const file of source.skill.files) {
        const dest = `${SHARED_SKILL_FOLDER}/${slug}/${file.rel}`;
        await ensureParents(appDir, dest, new Set());
        await writeFileAtomic(path.join(appDir, ...dest.split("/")), file.bytes);
      }
    } catch (error) {
      await fs.rm(path.join(appDir, SHARED_SKILL_FOLDER, slug), { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    return { slug, title: source.skill.title, description: source.skill.description };
  });
}

/**
 * Removes one shared-library skill while holding the shared lock, then runs `reconcile` (still under that
 * lock) so each local Bot drops the copies it projected from it, one by one. `syncBot` re-projects one Bot
 * under its own `skillsLock` while keeping `appDir` wired, so every *other* shared skill the Bot uses stays
 * projected and untouched. Bots keep their `sharedSkills` entry: the skill simply reports as missing until it returns.
 */
export async function deleteSharedSkill<T>(options: {
  appDir: string;
  slug: string;
  reconcile?: (syncBot: (opts: Omit<RunOptions, "appDir">) => Promise<BotSkillsSyncResult>) => Promise<T>;
}): Promise<{ removed: true; cleanup: T | null }> {
  const { appDir, slug, reconcile } = options;
  if (!isSkillSlug(slug)) throw failure("Choose a skill name of lowercase letters, numbers and dashes.", 400);
  return withFileLock(sharedSkillsLock(appDir), async () => {
    const state = await inspectPath(appDir, `${SHARED_SKILL_FOLDER}/${slug}`);
    if (state.kind === "missing") throw failure(`The shared library has no skill named ${slug}.`, 404);
    if (state.kind !== "dir") throw failure(`${SHARED_SKILL_FOLDER}/${slug} is not a folder Threebot manages.`, 409);
    await fs.rm(path.join(appDir, SHARED_SKILL_FOLDER, slug), { recursive: true, force: true });
    const syncUnderSharedLock = async (opts: Omit<RunOptions, "appDir">): Promise<BotSkillsSyncResult> => {
      const workspace = await canonicalWorkspace(opts.workspaceRoot);
      if (!workspace) return { canonical: [], manifestError: false, incomplete: true, shared: [], sharedIncomplete: true, managedPaths: [], summary: { written: 0, unchanged: 0, deleted: 0, conflicts: 0 } };
      return withFileLock(skillsLock(workspace), () => runSync({ ...opts, appDir, workspaceRoot: workspace }));
    };
    const cleanup = reconcile ? await reconcile(syncUnderSharedLock) : null;
    return { removed: true as const, cleanup };
  });
}

/** The files an export may copy in as `.bot/skills/<slug>/`: enabled, available, and not the Bot's own. */
export async function sharedSkillsForExport({ appDir, workspaceRoot, sharedSlugs }: { appDir: string; workspaceRoot: string; sharedSlugs?: readonly string[] }): Promise<{ slug: string; files: { rel: string; bytes: Buffer }[] }[]> {
  const workspace = await canonicalWorkspace(workspaceRoot);
  if (!workspace) return [];
  return withFileLock(sharedSkillsLock(appDir), async () => {
    const read = await readCanonical(workspace, appDir, sharedSlugs);
    const own = new Set([...read.skills.map((skill) => skill.slug), ...read.problems]);
    return read.sharedSkills
      .filter((skill) => read.enabledShared.has(skill.slug) && !own.has(skill.slug))
      .map((skill) => ({ slug: skill.slug, files: skill.files.map((file) => ({ rel: file.rel, bytes: file.bytes })) }));
  });
}

// ---------- turning back into a plain project ----------

/** What de-adoption took away, and what it found edited and left alone. */
export type SkillCleanup = { removed: string[]; preserved: string[]; manifestError: boolean };

/**
 * Removes the copies Threebot projected for an adopted project, and only those: a copy edited by hand, a
 * tracked one, or anything the manifest doesn't list stays where it is.
 */
export async function cleanupAdoptedSkills({ entry, git, appDir }: { entry: AdoptedBot; git?: Git; appDir?: string | null }): Promise<SkillCleanup> {
  const workspace = await canonicalWorkspace(entry.path);
  if (!workspace) return { removed: [], preserved: [], manifestError: false };
  return withSharedThenSkills(appDir, workspace, async () => {
    const { manifest, error } = await readManifest(workspace);
    if (error) return { removed: [], preserved: [], manifestError: true };
    const destinations = Object.keys(manifest.projections);
    if (destinations.length === 0) return { removed: [], preserved: [], manifestError: false };
    const before = serializeManifest(manifest);
    const tracked = await trackedLookup(workspace, entry, destinations.length > 0, git);
    const removed: string[] = [];
    const preserved: string[] = [];
    for (const dest of destinations.sort()) {
      const projection = manifest.projections[dest];
      // A file the user already had stays with them; only the tracking entry goes.
      if (!projection.createdByThreebot) { preserved.push(dest); delete manifest.projections[dest]; continue; }
      const state = await inspectPath(workspace, dest);
      if (state.kind !== "file") { delete manifest.projections[dest]; continue; }
      if (tracked(dest)) { preserved.push(dest); continue; }
      const bytes = await readRegularFile(state.abs);
      if (!bytes || digest(bytes) !== projection.sha256) { preserved.push(dest); continue; }
      await fs.rm(state.abs, { force: true });
      delete manifest.projections[dest];
      removed.push(dest);
    }
    const remainingDirs = await pruneCreatedDirs(workspace, manifest.createdDirs);
    const settled = serializeManifest({ ...manifest, createdDirs: remainingDirs });
    if (settled !== before) await writeManifest(workspace, { ...manifest, createdDirs: remainingDirs });
    return { removed, preserved, manifestError: false };
  });
}
