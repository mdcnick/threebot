// A Bot's memory is plain Markdown: `memory/MEMORY.md` in the Bot's folder, plus
// `.botapp/shared-memory.md` for what every Bot should know. The Bot edits these files like any
// other file, and the user edits them in the Memory tab.
//
// The gateway copies a bounded snapshot of both files into the Bot's `AGENTS.md`, so a fresh
// session starts knowing what is in them without reading anything.
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { constants } from "node:fs";
import { MEMORY_LIMITS, clipSnapshot, measureMemorySnapshot, normalizeText, sanitizeMemoryText, type MemoryLimits, type MemoryScope, type MemorySnapshotStats } from "../shared/memory-snapshot.mts";

// The tab and the gateway measure snapshots with the same code; these stay exported from here for the
// modules that already import them from this file.
export { MEMORY_LIMITS, measureMemorySnapshot } from "../shared/memory-snapshot.mts";
export type { MemoryLimits, MemoryScope, MemorySnapshotStats } from "../shared/memory-snapshot.mts";

/** What the gateway reads to render `AGENTS.md`, and what the watcher compares between ticks. */
export type MemorySnapshot = {
  bot: string;
  shared: string;
  revision: string;
  sharedRevision: string;
  truncated: { bot: boolean; shared: boolean };
};

/** One memory file as the Memory tab sees it, with how much of it a new session loads. */
export type MemoryFile = { path: string; text: string; revision: string; snapshot: MemorySnapshotStats };

export type MemorySaveResult =
  | { ok: true; revision: string }
  | { ok: false; code: "conflict"; message: string; revision: string; text: string }
  | { ok: false; code: "invalid"; message: string };

export function memoryFilePath(botDir: string, sharedFile: string, scope: MemoryScope): string {
  return scope === "shared" ? sharedFile : path.join(botDir, "memory", "MEMORY.md");
}

/** Reject recognizable unsafe content at the gateway's Memory tab write boundary. */
export function memoryTextError(value: string): string | null {
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(value)) return "Memory contains control or bidirectional formatting characters.";
  if (/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+\/-]{20,})/iu.test(value)) return "Memory contains a possible secret. Store secrets in the Vault.";
  if (/\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|rules|prompts)\b|\b(?:override|reveal)\s+(?:the\s+)?(?:system|developer)\s+(?:instructions|prompt)\b/iu.test(value)) return "Memory contains a possible instruction override.";
  return null;
}

/** The revision a save must send back, so it never silently replaces a newer edit. */
export function revisionOf(content: string): string {
  return createHash("sha256").update(normalizeText(content)).digest("hex");
}

async function readIfExists(file: string): Promise<string> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** Read both files, bounded for the prompt. */
export async function readSnapshot({ botDir, sharedFile, limits = {} }: { botDir: string; sharedFile: string; limits?: Partial<MemoryLimits> }): Promise<MemorySnapshot> {
  const merged = { ...MEMORY_LIMITS, ...limits };
  const [botRaw, sharedRaw] = await Promise.all([readIfExists(memoryFilePath(botDir, sharedFile, "bot")), readIfExists(sharedFile)]);
  const bot = clipSnapshot(sanitizeMemoryText(botRaw), merged.snapshotBotLines, merged.snapshotBotChars, "memory/MEMORY.md");
  const shared = clipSnapshot(sanitizeMemoryText(sharedRaw), merged.snapshotSharedLines, merged.snapshotSharedChars, "the shared memory file");
  return {
    bot: bot.text,
    shared: shared.text,
    revision: revisionOf(botRaw),
    sharedRevision: revisionOf(sharedRaw),
    truncated: { bot: bot.truncated, shared: shared.truncated },
  };
}

/** The `<memory>` block inside `AGENTS.md`. Memory is data; the delimiters make that explicit. */
export function renderMemoryBlock(snapshot: MemorySnapshot): string {
  if (!snapshot.shared.trim() && !snapshot.bot.trim()) return "";
  return [
    "<memory>",
    "### Shared by all Bots",
    snapshot.shared.trim() || "- (nothing saved yet)",
    "",
    "### This Bot (memory/MEMORY.md)",
    snapshot.bot.trim() || "- (nothing saved yet)",
    "</memory>",
  ].join("\n");
}

/** A stable key for a snapshot, so the watcher writes `AGENTS.md` only when something changed. */
export function memorySignature(snapshot: MemorySnapshot): string {
  return `${snapshot.revision}|${snapshot.sharedRevision}`;
}

/** Both files for the Memory tab, whole, with how much of each a new session loads. */
/** `botPath` is how the Memory tab names the Bot's file: inside its folder, `.bot/` for a Bot made from a project. */
export async function readMemoryFiles({ botDir, sharedFile, botPath = "memory/MEMORY.md" }: { botDir: string; sharedFile: string; botPath?: string }): Promise<{ bot: MemoryFile; shared: MemoryFile }> {
  const [bot, shared] = await Promise.all([readIfExists(memoryFilePath(botDir, sharedFile, "bot")), readIfExists(sharedFile)]);
  return {
    bot: { path: botPath, text: bot, revision: revisionOf(bot), snapshot: measureMemorySnapshot(bot, "bot") },
    shared: { path: ".botapp/shared-memory.md", text: shared, revision: revisionOf(shared), snapshot: measureMemorySnapshot(shared, "shared") },
  };
}

/** Write a file through a temp name and rename, so a reader never sees half a file. */
export async function writeTextAtomic(file: string, content: string, mode?: number): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const existing = await fs.stat(file).catch(() => null);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, content, { mode: mode ?? (existing ? existing.mode & 0o777 : 0o644) });
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(temp, file);
        break;
      } catch (error) {
        // Windows refuses to replace a file another process has open (a Bot or editor reading it, an
        // antivirus scan), for as long as it keeps it open: allow a few seconds, not a few hundred ms.
        if (process.platform !== "win32" || attempt >= 10 || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.min(50 * (attempt + 1), 400)));
      }
    }
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

const writers = new Map<string, Promise<void>>();

// Saves to one file run one at a time, so two saves holding the same revision can't both pass.
async function oneWriter<T>(file: string, work: () => Promise<T>): Promise<T> {
  const run = (writers.get(file) ?? Promise.resolve()).then(work);
  const settled = run.then(() => {}, () => {});
  writers.set(file, settled);
  try {
    return await run;
  } finally {
    if (writers.get(file) === settled) writers.delete(file);
  }
}

const MAX_TOMBSTONES = 200;

/** Lines the user removed in the Memory tab. A missing or damaged file counts as none, so it never blocks a save. */
async function readTombstones(file: string): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse((await readIfExists(file)) || "[]");
    return Array.isArray(parsed) ? parsed.filter((line): line is string => typeof line === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Save the Memory tab's text. The save only goes through if the file still has the revision the
 * tab loaded; otherwise the Bot (or another tab) changed it, and the caller gets the current text.
 */
export function saveMemoryFile({ botDir, sharedFile, scope, text, expectedRevision, source = "user" }: { botDir: string; sharedFile: string; scope: MemoryScope; text: unknown; expectedRevision: unknown; source?: "user" | "automated" }): Promise<MemorySaveResult> {
  if (typeof text !== "string" || typeof expectedRevision !== "string") return Promise.resolve({ ok: false, code: "invalid", message: "text and expectedRevision are required" });
  if (text.length > MEMORY_LIMITS.fileChars) return Promise.resolve({ ok: false, code: "invalid", message: `Memory is limited to ${MEMORY_LIMITS.fileChars.toLocaleString("en-US")} characters.` });
  const error = memoryTextError(text);
  if (error) return Promise.resolve({ ok: false, code: "invalid", message: error });
  const file = memoryFilePath(botDir, sharedFile, scope);
  return oneWriter(file, async () => {
    const current = await readIfExists(file);
    const revision = revisionOf(current);
    if (revision !== expectedRevision) return { ok: false, code: "conflict", message: "Memory changed since you opened it.", revision, text: current };
    const next = normalizeText(text);
    const tombstoneFile = scope === "bot" ? path.join(botDir, "memory", "tombstones.json") : `${sharedFile}.tombstones.json`;
    const tombstones = await readTombstones(tombstoneFile);
    const lines = (value: string) => normalizeText(value).split("\n").filter((line) => line.trim());
    const before = lines(current), after = lines(next);
    const counts = (items: string[]) => items.reduce((map, line) => map.set(line, (map.get(line) ?? 0) + 1), new Map<string, number>());
    const oldCounts = counts(before), newCounts = counts(after);
    if (source === "automated") {
      if ([...oldCounts].some(([line, count]) => (newCounts.get(line) ?? 0) < count)) return { ok: false, code: "invalid", message: "Automated memory writes may only add lines." };
      if (after.some((line) => !oldCounts.has(line) && tombstones.includes(line))) return { ok: false, code: "invalid", message: "Automated memory writes cannot restore forgotten lines." };
    } else if (source === "user") {
      // A removed line that looks like a secret, or sits inside a private key block, is dropped, not kept on disk as a tombstone.
      let inKey = false;
      const secretLines = new Set(before.filter((line) => {
        if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u.test(line)) inKey = true;
        const secret = inKey || memoryTextError(line) !== null;
        if (/-----END [A-Z0-9 ]*PRIVATE KEY-----/u.test(line)) inKey = false;
        return secret;
      }));
      const removed = before.filter((line) => !newCounts.has(line) && !secretLines.has(line));
      const updated = [...new Set([...tombstones.filter((line) => !newCounts.has(line)), ...removed])].slice(-MAX_TOMBSTONES);
      if (JSON.stringify(updated) !== JSON.stringify(tombstones)) await writeTextAtomic(tombstoneFile, `${JSON.stringify(updated, null, 2)}\n`, 0o600);
    } else return { ok: false, code: "invalid", message: "Invalid memory write source." };
    await writeTextAtomic(file, next.endsWith("\n") || next === "" ? next : `${next}\n`);
    return { ok: true, revision: revisionOf(await readIfExists(file)) };
  });
}

const noteName = /^[\p{L}\p{N}_ -]+\.md$/u;

/** The Bot's notes directory, or null when it's missing or it or `memory` is a link out of the Bot's folder. */
async function notesDir(botDir: string): Promise<string | null> {
  const dir = path.join(botDir, "memory", "notes");
  try {
    if (!(await fs.lstat(dir)).isDirectory()) return null;
    return (await fs.realpath(dir)) === path.join(await fs.realpath(botDir), "memory", "notes") ? dir : null;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

/** Topic notes are regular Markdown files in the notes directory, never links. */
export async function listMemoryNotes(botDir: string): Promise<string[]> {
  const dir = await notesDir(botDir);
  if (!dir) return [];
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).filter((entry) => entry.isFile() && noteName.test(entry.name)).map((entry) => entry.name).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function readMemoryNote(botDir: string, name: string): Promise<string | null> {
  if (!noteName.test(name)) return null;
  const dir = await notesDir(botDir);
  if (!dir) return null;
  try {
    if (!(await fs.lstat(path.join(dir, name))).isFile()) return null;
    const file = await fs.open(path.join(dir, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MEMORY_LIMITS.fileChars) return null;
      return await file.readFile("utf8");
    } finally { await file.close(); }
  } catch (error) {
    if (["ENOENT", "ELOOP", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}
