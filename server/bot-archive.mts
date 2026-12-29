/** ZIP and file primitives for portable Bot archives. Never extract untrusted paths to disk. */
import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import * as yauzl from "yauzl";
import * as yazl from "yazl";
import { avatarColorPatch } from "../shared/avatar-color.mts";
import { avatarMaterial } from "../shared/avatar-material.mts";
import { readAvatarImage, decodeAvatarImage } from "./avatar-images.mts";
import { decodeAvatarAnimation, readAvatarAnimation } from "./avatar-animation.mts";
import { ownerText } from "./bot-template.mts";
import { sanitizeInstructions } from "./instructions.mts";
import { redactSecrets } from "../shared/secret-text.mts";
import type { Bot } from "./main-bot.mts";
import { objectAvatarPatch } from "./object-avatars.mts";

export const ARCHIVE_MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const ARCHIVE_MAX_ENTRIES = 5000;
export const ARCHIVE_MAX_BYTES = 100 * 1024 * 1024;
export const ARCHIVE_MAX_FILE_BYTES = 10 * 1024 * 1024;
const openZip = (buffer: Buffer) => new Promise<yauzl.ZipFile>((resolve, reject) => {
  yauzl.fromBuffer(buffer, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true }, (error, zip) => {
    if (error || !zip) reject(error ?? new Error("Cannot open ZIP.")); else resolve(zip);
  });
});

/** Reject unsafe paths on every platform, even if the archive was made on Windows. */
export function archivePath(name: string): string | null {
  const normalized = name.replaceAll("\\", "/");
  if (!normalized || normalized.startsWith("/") || /^[a-z]:/i.test(normalized) || normalized.includes("\0")) return null;
  const parts = normalized.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) return null;
  return parts.join("/");
}

/** Conservative exclusion rules also apply to files nested inside skills. */
export function excludedArchivePath(name: string): boolean {
  return name.split("/").some((part) => /^(?:\.git|node_modules|\.env.*)$/i.test(part)
    || /private.*key/i.test(part) || /\.(?:pem|key)$/i.test(part)
    || /(?:vault|token|secret|credential|password)/i.test(part)
    || /^(?:\.npmrc|\.netrc|\.pypirc|\.pgpass|id_(?:rsa|dsa|ecdsa|ed25519))$/i.test(part) || /\.(?:p12|pfx|keystore|jks)$/i.test(part));
}

/** Re-exported for the callers that already import it here; the rules live in shared/secret-text.mts. */
export const redactArchiveText = redactSecrets;

export async function readBotArchive(buffer: Buffer): Promise<Map<string, Buffer>> {
  if (buffer.length > ARCHIVE_MAX_BYTES) throw new Error("ZIP is too large.");
  const zip = await openZip(buffer);
  return await new Promise((resolve, reject) => {
    const files = new Map<string, Buffer>();
    let count = 0, total = 0, settled = false;
    const fail = (error: Error) => { if (!settled) { settled = true; zip.close(); reject(error); } };
    zip.on("error", fail);
    zip.on("end", () => { if (!settled) { settled = true; zip.close(); resolve(files); } });
    zip.on("entry", (entry: yauzl.Entry) => {
      count++;
      const directory = entry.fileName.endsWith("/");
      const name = archivePath(directory ? entry.fileName.slice(0, -1) : entry.fileName);
      const mode = entry.externalFileAttributes >>> 16;
      if (!name || (mode & 0o170000) === 0o120000 || excludedArchivePath(name)) return fail(new Error(`Unsupported ZIP entry: ${entry.fileName}`));
      if (count > ARCHIVE_MAX_ENTRIES || entry.uncompressedSize > ARCHIVE_MAX_FILE_BYTES || (total += entry.uncompressedSize) > ARCHIVE_MAX_BYTES) return fail(new Error("ZIP exceeds the entry or size limit."));
      if (files.has(name)) return fail(new Error(`Duplicate ZIP entry: ${name}`));
      if (directory) { zip.readEntry(); return; }
      zip.openReadStream(entry, (error, stream) => {
        if (error || !stream) return fail(error ?? new Error("Cannot read ZIP entry."));
        const chunks: Buffer[] = []; let bytes = 0;
        stream.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > entry.uncompressedSize || bytes > ARCHIVE_MAX_FILE_BYTES) { stream.destroy(); fail(new Error("ZIP entry is too large.")); } else chunks.push(chunk); });
        stream.on("error", fail);
        stream.on("end", () => { if (!settled) { files.set(name, Buffer.concat(chunks)); zip.readEntry(); } });
      });
    });
    zip.readEntry();
  });
}

export async function writeBotArchive(files: Map<string, Buffer>): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  let total = 0;
  if (files.size > ARCHIVE_MAX_ENTRIES) throw new Error("Too many archive entries.");
  for (const [name, data] of files) {
    if (archivePath(name) !== name || excludedArchivePath(name)) throw new Error(`Unsupported ZIP entry: ${name}`);
    if (data.length > ARCHIVE_MAX_FILE_BYTES || (total += data.length) > ARCHIVE_MAX_BYTES) throw new Error("Archive is too large.");
    zip.addBuffer(data, name);
  }
  zip.end();
  const chunks: Buffer[] = [];
  for await (const chunk of zip.outputStream as Readable) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** The folders each harness reads skills from; one list for export, import validation and restore. */
export const SKILL_ROOTS = [".agents/skills", ".claude/skills", ".codex/skills", ".pi/skills"] as const;

/** A Bot's canonical skills, projected into the harness folders; the manifest beside them is never exported. */
export const CANONICAL_SKILL_ROOT = ".bot/skills";
export const SKILLS_MANIFEST_PATH = `${CANONICAL_SKILL_ROOT}/.manifest.json`;

const SKILL_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Names Windows refuses whatever the extension, so a skill folder or file survives a restore there. */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/**
 * A canonical skill path, split into its slug and the files below it; null when Threebot must not ship or take it.
 * `.bot/skills` holds `<slug>/<file…>` and nothing else: a stray file, the manifest, a hidden file or a temporary
 * one would be refused on import, so none of them is ever written or read. The checks ignore case, because the
 * filesystem that mounts the restored folder may not (`.MANIFEST.json`, `foo.TMP`).
 */
function canonicalSkillPath(name: string): { slug: string; files: string[] } | null {
  const prefix = `${CANONICAL_SKILL_ROOT}/`;
  if (!name.startsWith(prefix)) return null;
  const [slug = "", ...files] = name.slice(prefix.length).split("/");
  if (!SKILL_SLUG.test(slug) || WINDOWS_RESERVED.test(slug)) return null;
  const clean = files.every((segment) => Boolean(segment) && segment !== "node_modules" && !segment.startsWith(".") && !segment.toLowerCase().endsWith(".tmp") && !WINDOWS_RESERVED.test(segment));
  return clean ? { slug, files } : null;
}

/** Whether an archive entry belongs to a skill folder, by the same rule export walks and import accepts. */
export function isSkillArchivePath(name: string): boolean {
  if (SKILL_ROOTS.some((root) => name.startsWith(`${root}/`) && name.length > root.length + 1)) return true;
  // The canonical folder travels as `.bot/skills/<slug>/<file…>`, never as the manifest or a bare file.
  return (canonicalSkillPath(name)?.files.length ?? 0) > 0;
}
const omitted = ["Chats and transcripts", "Other workspace files", "Other memory files", "Credentials, Vault and token files", ".env files and private keys", ".git and node_modules"];
const bad = (message: string) => Object.assign(new Error(message), { status: 400 });
type Report = { included: string[]; excluded: string[]; redacted: string[]; warnings: string[] };
export type ArchivePreview = { name: string; label: string; shape: string; color: string; material?: unknown; avatarDefinition?: unknown; avatarImage?: string; avatarAnimation?: string; instructions: string; memory: string; skills: string[]; report: Report };

/** Only explicit, portable fields travel; arbitrary Bot metadata may contain credentials or IDs. */
function portableBot(bot: Bot) {
  return { name: bot.name, label: bot.label, shape: bot.shape, color: bot.color, ...(bot.material ? { material: bot.material } : {}), ...(bot.avatarDefinition ? { avatarDefinition: bot.avatarDefinition } : {}) };
}

async function readLocalFile(root: string, relative: string): Promise<Buffer | null> {
  const canonicalRoot = await fs.realpath(root);
  const file = path.join(canonicalRoot, ...relative.split("/"));
  const equalPath = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  let handle;
  try {
    if (!equalPath(await fs.realpath(file), file)) throw bad(`Symbolic links are not exported: ${relative}`);
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = await handle.stat();
    const current = await fs.stat(file);
    if (!opened.isFile() || opened.size > ARCHIVE_MAX_FILE_BYTES || opened.ino !== current.ino || opened.dev !== current.dev || !equalPath(await fs.realpath(file), file)) throw bad(`Unsupported file: ${relative}`);
    const bytes = Buffer.alloc(opened.size); let offset = 0;
    while (offset < bytes.length) { const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset); if (!bytesRead) break; offset += bytesRead; }
    return bytes.subarray(0, offset);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  } finally { await handle?.close(); }
}

export async function exportBotArchive(bot: Bot, { managed = [], sharedSkills: extraSkills = [] }: { managed?: readonly { path: string; sha256: string }[]; sharedSkills?: readonly { slug: string; files: readonly { rel: string; bytes: Buffer }[] }[] } = {}) {
  const files = new Map<string, Buffer>();
  const report: Report = { included: [], excluded: [...omitted], redacted: [], warnings: ["Text is scanned for some recognizable secrets; review the archive before sharing."] };
  const exclude = (name: string) => report.excluded.push(redactArchiveText(name).text);
  const addText = (name: string, value: string) => {
    const cleaned = redactArchiveText(value);
    files.set(name, Buffer.from(cleaned.text));
    if (cleaned.redacted) report.redacted.push(name);
  };
  // Each value on its own, so masking one can't break the JSON around it.
  let identityRedacted = false;
  files.set(".bot/bot.json", Buffer.from(JSON.stringify(portableBot(bot), (key, value: unknown) => {
    if (typeof value !== "string") return value;
    const cleaned = redactArchiveText(value);
    if (cleaned.redacted) { identityRedacted = true; return cleaned.text; }
    // Its name can be what gives a value away (`"password": "…"`).
    if (!redactArchiveText(JSON.stringify({ [key]: value })).redacted) return value;
    identityRedacted = true;
    return "[REDACTED]";
  }, 2)));
  if (identityRedacted) report.redacted.push(".bot/bot.json");
  const instructionPath = bot.adopted ? ".bot/INSTRUCTIONS.md" : "AGENTS.md";
  const sourceInstructions = (await readLocalFile(bot.workspaceRoot, instructionPath))?.toString("utf8") ?? "";
  // A Bot's own AGENTS.md: only the owner's text, above the block (or below it in an older file).
  const instructions = bot.adopted ? sourceInstructions : ownerText(sourceInstructions) ?? sourceInstructions;
  if (instructions.length > 12000) throw bad("Instructions exceed the supported import limit.");
  addText("AGENTS.md", instructions);
  const memoryPath = bot.adopted ? ".bot/memory/MEMORY.md" : "memory/MEMORY.md";
  const memory = await readLocalFile(bot.workspaceRoot, memoryPath);
  const memoryText = memory?.toString("utf8") ?? "";
  if (memoryText.length > 1024 * 1024) throw bad("Memory exceeds the supported import limit.");
  addText("memory/MEMORY.md", memoryText);
  if (bot.avatarImage) {
    try { files.set("avatar.png", await readAvatarImage(bot, bot.avatarImage)); }
    catch { exclude("avatar.png (unavailable)"); }
  }
  if (bot.avatarAnimation) {
    try { files.set("avatar.webp", await readAvatarAnimation(bot, bot.avatarAnimation)); }
    catch { exclude("avatar.webp (unavailable)"); }
  }
  let seen = 0, scannedBytes = 0;
  const managedHashes = new Map(managed.map((entry) => [entry.path, entry.sha256]));
  const workspace = await fs.realpath(bot.workspaceRoot);
  const walk = async (rel: string): Promise<void> => {
    const abs = path.join(workspace, ...rel.split("/"));
    // Refuse a symlink at any level, including the configured skills root.
    let current = workspace;
    for (const part of rel.split("/")) {
      current = path.join(current, part);
      try { if ((await fs.lstat(current)).isSymbolicLink()) { exclude(`${rel} (symbolic link)`); return; } }
      catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
    }
    let entries;
    try { entries = await fs.readdir(abs, { withFileTypes: true }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
    for (const entry of entries) {
      const name = `${rel}/${entry.name}`;
      if (++seen > ARCHIVE_MAX_ENTRIES - 5) throw bad("Too many skill files to export.");
      // The manifest records this machine's copies; it travels nowhere, and no temporary file travels either.
      if (name === SKILLS_MANIFEST_PATH || name.endsWith(".tmp")) { exclude(name); continue; }
      // `.bot/skills` is `.bot/skills/<slug>/<file…>`: a stray or hidden file there would be refused on import,
      // so it stays behind here too. A folder is walked when it is, or may hold, one of them.
      if (name.startsWith(`${CANONICAL_SKILL_ROOT}/`) && !(entry.isDirectory() ? canonicalSkillPath(name) : isSkillArchivePath(name))) { exclude(name); continue; }
      if (!archivePath(name) || excludedArchivePath(name) || entry.isSymbolicLink() || redactArchiveText(name).redacted) { exclude(name); continue; }
      if (entry.isDirectory()) { await walk(name); continue; }
      if (!entry.isFile()) { exclude(name); continue; }
      const info = await fs.lstat(path.join(bot.workspaceRoot, ...name.split("/")));
      if (!info.isFile() || info.size > ARCHIVE_MAX_FILE_BYTES) { exclude(`${name} (unsupported or too large)`); continue; }
      scannedBytes += info.size;
      if (scannedBytes > ARCHIVE_MAX_BYTES - 1024 * 1024) throw bad("Skill files are too large to export.");
      let data: Buffer | null;
      try { data = await readLocalFile(workspace, name); }
      catch { exclude(`${name} (unavailable or symbolic link)`); continue; }
      if (!data) { exclude(`${name} (unavailable)`); continue; }
      // Opaque files cannot be scanned for secrets, so they are excluded.
      if (data.includes(0)) { exclude(`${name} (binary, not scanned)`); continue; }
      // A copy Threebot projected is the canonical skill again: exporting both would restore it twice.
      if (managedHashes.get(name) === createHash("sha256").update(data).digest("hex")) { exclude(`${name} (copy of ${CANONICAL_SKILL_ROOT} skill)`); continue; }
      addText(name, data.toString("utf8"));
    }
  };
  for (const root of [...SKILL_ROOTS, CANONICAL_SKILL_ROOT]) await walk(root);
  // Opt-in shared skills travel as canonical copies (`.bot/skills/<slug>/…`); a path the Bot already
  // exports — its own skill, or a managed projection — is never written twice, and the manifest never travels.
  for (const skill of extraSkills) {
    for (const file of skill.files) {
      const name = `${CANONICAL_SKILL_ROOT}/${skill.slug}/${file.rel}`;
      if (files.has(name)) continue;
      if (++seen > ARCHIVE_MAX_ENTRIES - 5) throw bad("Too many skill files to export.");
      if (name === SKILLS_MANIFEST_PATH || !isSkillArchivePath(name) || !archivePath(name) || excludedArchivePath(name) || redactArchiveText(name).redacted) { exclude(name); continue; }
      if (file.bytes.includes(0)) { exclude(`${name} (binary, not scanned)`); continue; }
      if (file.bytes.length > ARCHIVE_MAX_FILE_BYTES || scannedBytes + file.bytes.length > ARCHIVE_MAX_BYTES - 1024 * 1024) throw bad("Skill files are too large to export.");
      scannedBytes += file.bytes.length;
      addText(name, file.bytes.toString("utf8"));
    }
  }
  report.included = ["threebot-export.json", ...files.keys()];
  files.set("threebot-export.json", Buffer.from(JSON.stringify({ format: "threebot-bot-export", version: 1, report }, null, 2)));
  const bytes = await writeBotArchive(files);
  if (bytes.length > ARCHIVE_MAX_UPLOAD_BYTES) throw bad("The ZIP exceeds the 20 MB import limit.");
  return { bytes, report };
}

export async function validateBotArchive(bytes: Buffer): Promise<{ preview: ArchivePreview; files: Map<string, Buffer> }> {
  let files: Map<string, Buffer>;
  try { files = await readBotArchive(bytes); } catch (e) { throw bad(`Invalid ZIP: ${e instanceof Error ? e.message : "cannot read archive"}`); }
  const required = (name: string) => { const file = files.get(name); if (!file) throw bad(`Missing ${name}.`); return file; };
  const parse = (name: string) => { try { return JSON.parse(required(name).toString("utf8")); } catch { throw bad(`Invalid ${name}.`); } };
  const manifest = parse("threebot-export.json"), bot = parse(".bot/bot.json");
  if (manifest?.format !== "threebot-bot-export" || manifest?.version !== 1) throw bad("Unsupported Bot archive format or version.");
  if (!bot || typeof bot.name !== "string" || !bot.name.trim() || bot.name.length > 100 || typeof bot.label !== "string" || typeof bot.shape !== "string" || typeof bot.color !== "string") throw bad("Invalid Bot definition.");
  const appearance = objectAvatarPatch({ shape: bot.shape, color: avatarColorPatch(bot.color), avatarDefinition: bot.avatarDefinition });
  const paths = new Set<string>();
  for (const name of files.keys()) {
    const key = name.toLowerCase();
    if (paths.has(key)) throw bad(`Conflicting ZIP entry: ${name}`);
    paths.add(key);
  }
  for (const name of paths) {
    const parts = name.split("/");
    for (let i = 1; i < parts.length; i++) if (paths.has(parts.slice(0, i).join("/"))) throw bad(`Conflicting ZIP entry: ${name}`);
  }
  for (const name of files.keys()) {
    if (name === SKILLS_MANIFEST_PATH || name.endsWith(".tmp")) throw bad(`Unsupported ZIP entry: ${name}`);
    if (!["threebot-export.json", ".bot/bot.json", "AGENTS.md", "memory/MEMORY.md", "avatar.png", "avatar.webp"].includes(name) && !isSkillArchivePath(name)) throw bad(`Unsupported ZIP entry: ${name}`);
  }
  const rawInstructions = required("AGENTS.md").toString("utf8"), instructions = sanitizeInstructions(rawInstructions), memory = required("memory/MEMORY.md").toString("utf8");
  if (instructions.length > 12000 || memory.length > 1024 * 1024) throw bad("Instructions or memory exceed the supported limit.");
  const avatar = files.get("avatar.png");
  const avatarImage = avatar ? `data:image/png;base64,${avatar.toString("base64")}` : undefined;
  if (avatarImage) await decodeAvatarImage(avatarImage);
  // Archives written before animations existed simply have no avatar.webp; one without a still keeps neither.
  const animation = files.get("avatar.webp");
  const avatarAnimation = animation && avatarImage ? `data:image/webp;base64,${animation.toString("base64")}` : undefined;
  if (avatarAnimation) await decodeAvatarAnimation(avatarAnimation);
  const skillRoots: readonly string[] = [...SKILL_ROOTS, CANONICAL_SKILL_ROOT];
  const skills = [...new Set([...files.keys()].flatMap(name => skillRoots.flatMap(root => name.startsWith(`${root}/`) ? [`${root}/${name.slice(root.length + 1).split("/")[0]}`] : [])))].sort();
  const report: Report = { included: [...files.keys()].sort(), excluded: Array.isArray(manifest?.report?.excluded) ? manifest.report.excluded.filter((x: unknown) => typeof x === "string").slice(0, 5000) : [], redacted: Array.isArray(manifest?.report?.redacted) ? manifest.report.redacted.filter((x: unknown) => typeof x === "string").slice(0, 5000) : [], warnings: ["Archive contents are untrusted. Review instructions and skills before using this Bot."] };
  if (rawInstructions !== instructions) report.warnings.push("Some unsafe instruction markers or control characters were removed.");
  return { preview: { name: bot.name.trim(), label: bot.label, shape: appearance.shape as string, color: appearance.color, ...(bot.material !== undefined ? { material: avatarMaterial(bot.material) } : {}), avatarDefinition: appearance.avatarDefinition, avatarImage, ...(avatarAnimation ? { avatarAnimation } : {}), instructions, memory, skills, report }, files };
}

