// A Bot's standing instructions are the part of `AGENTS.md` outside the managed block: above it,
// or below it in files written before they moved up (the next rewrite moves them; see mergeManaged).
// Threebot owns the managed block; the owner owns the rest. This module reads and writes
// that part with a revision check, so neither side replaces the other's text silently.
import { createHash } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { adoptedInstructionsSection, locateManaged, MANAGED_END, MANAGED_START, MARKER_REMOVED, ownerBudgetBytes, ownerText, PROVIDER_CUT_BYTES, renderAgentsMd, replaceCustom, RULES_END, splitManaged } from "./bot-template.mts";
import { withFileLock } from "./file-lock.mts";
import { writeTextAtomic } from "./memory.mts";
import { recoverDisplacedAgentsMd } from "./node-sync.mts";
import { budgetedTotalBytes, budgetProjectInstructions, memorySnapshotTrimCurve, projectInstructionWarning, warnProjectInstructions, type CodexInstructionFile, type MemoryTrimBudget } from "./project-instructions.mts";

/** What the Instructions tab may write, and when it warns. */
export const INSTRUCTION_LIMITS = Object.freeze({
  // The owner's part is prose, not a dump of the repository. This is far past a job description.
  customChars: 12_000,
  // Some harnesses read only the start of a long instructions file (Antigravity stops at 24 KB,
  // Codex at 32 KB). The owner's text and the rules come first, so a cut drops the memory snapshot
  // at the end; warn with room to spare. The managed block itself is about 15–17 KB. Saves that
  // would push the rules themselves past the cut are refused (see `DraftBudget`).
  warnTotalBytes: 22_000,
  maxTotalBytes: 32_000,
});

/** The parts of an instructions file, for saying which of them a provider's cut would drop. */
export type InstructionPart = "instructions" | "rules" | "guide" | "memory" | "project";
const PART_ORDER: InstructionPart[] = ["instructions", "rules", "guide", "memory", "project"];

/**
 * How the file's size follows from a draft, so the editor shows the exact size before saving: with
 * the draft's bytes (sanitized and trimmed) `n`, the file is `baseBytes + (n ? perTextBytes + n : 0)`.
 * `perTextBytes` is the blank line before the managed block, or an adopted Bot's "Standing
 * instructions" heading and attribution. A draft over `maxTextBytes` would push Threebot's safety rules
 * past the first `PROVIDER_CUT_BYTES` of the file, so saving it is refused unless it is no longer
 * than the text already there (an older, longer file can still be shortened).
 */
export type DraftFileBudget = { baseBytes: number; memoryTrim?: MemoryTrimBudget };

export type DraftBudget = {
  baseBytes: number;
  perTextBytes: number;
  maxTextBytes: number | null;
  /** Exact memory-snapshot trimming curve when Codex's 32 KiB budget applies to the file. */
  memoryTrim?: MemoryTrimBudget;
  /** Per-file budgets for adopted Bots with multiple rendered files where one is memory-budgeted. */
  files?: DraftFileBudget[];
};

export type InstructionFile = {
  path: string;
  text: string;
  revision: string;
  /** Bytes of the owner's part. */
  bytes: number;
  /** Bytes of the whole `AGENTS.md` (an adopted Bot: of the largest file its instructions are copied into). */
  totalBytes: number;
  /** The file `totalBytes` measures, by name. */
  totalFile: string;
  maxChars: number;
  /** Past this many bytes, the tabs warn that a harness may cut the end of the file. */
  warnAt: number;
  /** Where the shortest provider cut is, in bytes, and the parts of `totalFile` past it. */
  cutAt: number;
  clipped: InstructionPart[];
  draft: DraftBudget;
  /** A hard save limit, only when the gateway doesn't budget the rendered file. */
  maxTotalBytes: number | null;
  projectDocWarning?: ReturnType<typeof projectInstructionWarning>;
  /** False when the file has no managed block yet; the gateway repairs it before reading. */
  managed: boolean;
};

export type InstructionSaveResult =
  | { ok: true; revision: string; bytes: number; totalBytes: number }
  | { ok: false; code: "conflict"; message: string; revision: string; text: string }
  | { ok: false; code: "invalid"; message: string };

const normalize = (value: string) => value.replace(/\r\n?/g, "\n");
const revisionOf = (content: string) => createHash("sha256").update(normalize(content)).digest("hex");

/** The custom text's limit, shared by the tab, creation and helper-Bot seeds. */
export function instructionTextError(text: string): string | null {
  return text.length > INSTRUCTION_LIMITS.customChars
    ? `Instructions are limited to ${INSTRUCTION_LIMITS.customChars.toLocaleString("en-US")} characters.`
    : null;
}

/** The whole file's limit, measured after the managed block and the owner's text are joined. */
export function instructionTotalError(totalBytes: number): string | null {
  return totalBytes > INSTRUCTION_LIMITS.maxTotalBytes
    ? `The file would be ${totalBytes.toLocaleString("en-US")} bytes; the limit is ${INSTRUCTION_LIMITS.maxTotalBytes.toLocaleString("en-US")}. Shorten the instructions.`
    : null;
}

/** The owner's text is plain prose. It can't close the managed block or the memory element. */
export function sanitizeInstructions(value: string): string {
  return normalize(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "")
    .replaceAll(MANAGED_START, MARKER_REMOVED)
    .replaceAll(MANAGED_END, MARKER_REMOVED)
    .replaceAll(RULES_END, MARKER_REMOVED)
    .replaceAll("<memory>", "&lt;memory&gt;")
    .replaceAll("</memory>", "&lt;/memory&gt;");
}

export async function readTextIfExists(file: string): Promise<string> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** The owner's text without the blank lines that separate it from the managed block. */
function customText(existing: string): { managed: boolean; text: string } {
  const text = ownerText(existing);
  return text === null ? { managed: false, text: "" } : { managed: true, text };
}

/**
 * Where a Bot keeps its standing instructions.
 * - A Bot in its own folder: the text above the managed block in its `AGENTS.md` (the "free zone").
 * - A Bot made from a project: `.bot/INSTRUCTIONS.md`, which the gateway copies into the managed
 *   block of `CLAUDE.local.md` and `AGENTS.override.md`, right after its rules. The text after those blocks is the user's
 *   own file content from before adoption, so this tab never writes there.
 */
export type InstructionsTarget = (
  | { kind: "agents"; botDir: string }
  | {
      kind: "adopted";
      botDir: string;
      renderedFiles: string[];
      /** Who the "Standing instructions" heading names. */
      userName?: string;
      /** Used when no rendered file exists on disk yet, so size/budget checks never fall back to 0. */
      renderFallback?: () => Promise<Array<{ file: string; content: string }>>;
    }
) & { projectDoc?: { slug: string; file: CodexInstructionFile; path: string } };

export const ADOPTED_INSTRUCTIONS = "INSTRUCTIONS.md";

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");
const STANDING_HEADING_RE = /\r?\n## Standing instructions\r?\n/gu;
const ADOPTED_ATTRIBUTION_RE = /^From [^\r\n]*, in `\.bot\/INSTRUCTIONS\.md`\./u;

/** Finds the first `## Standing instructions` heading in an adopted managed block's rules header. */
function findStandingHeading(content: string, start: number, rulesEnd: number): number {
  STANDING_HEADING_RE.lastIndex = start;
  let first = -1;
  let match: RegExpExecArray | null;
  while ((match = STANDING_HEADING_RE.exec(content)) !== null) {
    if (match.index >= rulesEnd) break;
    if (first === -1) first = match.index;
    const after = content.slice(match.index + match[0].length, rulesEnd);
    if (ADOPTED_ATTRIBUTION_RE.test(after)) return match.index;
  }
  return first;
}

const targetFile = (target: InstructionsTarget) => path.join(target.botDir, target.kind === "agents" ? "AGENTS.md" : ADOPTED_INSTRUCTIONS);

/** An adopted Bot's instructions, sanitized, for the managed block. Empty when there are none. */
export async function readAdoptedInstructions(botDir: string): Promise<string> {
  return sanitizeInstructions(await readTextIfExists(path.join(botDir, ADOPTED_INSTRUCTIONS))).trim();
}

type Rendered = { file: string; content: string; bytes: number };

async function readTextWithPresence(file: string): Promise<{ exists: boolean; content: string }> {
  try {
    return { exists: true, content: await fs.readFile(file, "utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, content: "" };
    throw error;
  }
}

/** The files a new session reads the instructions from, largest first (a Bot in its own folder: just `AGENTS.md`). */
async function renderedFiles(target: InstructionsTarget, existing: string): Promise<Rendered[]> {
  if (target.kind === "agents") return [{ file: "AGENTS.md", content: existing, bytes: byteLength(existing) }];
  const loaded = await Promise.all(target.renderedFiles.map(async (file) => {
    const { exists, content } = await readTextWithPresence(file);
    return { file: path.basename(file), content, bytes: byteLength(content), exists };
  }));
  let files: Rendered[];
  if (loaded.some((entry) => entry.exists)) {
    files = loaded.map(({ file, content, bytes }) => ({ file, content, bytes }));
  } else {
    const fallback = target.renderFallback ? await target.renderFallback() : [];
    if (fallback.length) {
      files = fallback.map(({ file, content }) => ({ file, content, bytes: byteLength(content) }));
    } else {
      // No rendered files on disk yet: synthesize an adopted block estimate instead of returning 0 bytes.
      const workspaceRoot = path.dirname(target.botDir);
      const name = path.basename(workspaceRoot) || "Bot";
      const instructions = await readAdoptedInstructions(target.botDir);
      const block = renderAgentsMd({
        bot: { name, slug: "bot", adopted: true, workspaceRoot },
        settings: { userName: target.userName },
        botsRoot: workspaceRoot,
        instructions,
      });
      const fallbackFile = target.renderedFiles.length ? path.basename(target.renderedFiles[0]) : "AGENTS.override.md";
      files = [{ file: fallbackFile, content: block, bytes: byteLength(block) }];
    }
  }
  files.sort((a, b) => b.bytes - a.bytes);
  return files;
}

/**
 * The parts of an instructions file that start or run past the first `PROVIDER_CUT_BYTES`, which is
 * all some harnesses read. A Bot's own text is "instructions": in `AGENTS.md` it is outside the managed
 * block, in an adopted Bot's files it is the "Standing instructions" section after the rules. Text
 * outside an adopted Bot's block, or the copy of the project's AGENTS.md in it, is "project".
 */
export function clippedParts(content: string, kind: InstructionsTarget["kind"]): InstructionPart[] {
  const cut = PROVIDER_CUT_BYTES;
  if (byteLength(content) <= cut) return [];
  const outside: InstructionPart = kind === "agents" ? "instructions" : "project";
  const at = locateManaged(content, undefined, { allowFencedTail: kind === "agents" });
  if (!at) return content.trim() ? [outside] : [];
  // Each part as [part, from, to], character offsets into `content`, in file order.
  const find = (needle: string, from = at.start) => {
    const index = content.indexOf(needle, from);
    return index === -1 || index >= at.end ? -1 : index;
  };
  const findRe = (pattern: RegExp, from = at.start): { index: number; length: number } | null => {
    const match = pattern.exec(content.slice(from, at.end));
    return match ? { index: from + match.index, length: match[0].length } : null;
  };
  const memoryStart = findRe(/\r?\n<memory>\r?\n/u);
  const memoryFrom = memoryStart ? memoryStart.index : -1;
  const memoryClose = memoryFrom === -1 ? null : findRe(/\r?\n<\/memory>/u, memoryFrom);
  const memoryTo = memoryClose ? memoryClose.index + memoryClose.length : -1;
  const projectStart = findRe(/\r?\n## This project's own instructions\r?\n/u, memoryTo === -1 ? at.start : memoryTo);
  const projectFrom = projectStart ? projectStart.index : -1;
  const rulesEnd = find(RULES_END);
  const guideTo = memoryFrom !== -1 ? memoryFrom : projectFrom !== -1 ? projectFrom : at.end;
  const parts: [InstructionPart, number, number][] = [[outside, 0, at.start]];
  if (rulesEnd === -1) parts.push(["rules", at.start, guideTo]);
  else {
    const section = kind === "adopted" ? findStandingHeading(content, at.start, rulesEnd) : -1;
    parts.push(["rules", at.start, section === -1 ? rulesEnd : section]);
    if (section !== -1) parts.push(["instructions", section, rulesEnd]);
    parts.push(["guide", rulesEnd, guideTo]);
  }
  if (memoryTo !== -1) parts.push(["memory", memoryFrom, memoryTo]);
  if (projectFrom !== -1) parts.push(["project", projectFrom, at.end]);
  parts.push([outside, at.end, content.length]);
  const clipped = new Set<InstructionPart>();
  for (const [part, from, to] of parts) {
    if (content.slice(from, to).trim() && byteLength(content.slice(0, to)) > cut) clipped.add(part);
  }
  return PART_ORDER.filter((part) => clipped.has(part));
}

/** The draft arithmetic for the editor and the save check (see `DraftBudget`). */
function draftBudget(target: InstructionsTarget, files: Rendered[]): DraftBudget {
  if (target.kind === "agents") {
    const managed = splitManaged(files[0].content)?.managed.trimEnd();
    if (!managed) return { baseBytes: files[0].bytes, perTextBytes: 2, maxTextBytes: null };
    const memoryTrim = target.projectDoc ? memorySnapshotTrimCurve(managed) : undefined;
    // A block from before the rules were marked is rewritten at the gateway's next start; until then, no check.
    return {
      baseBytes: byteLength(managed) + 1,
      perTextBytes: 2,
      maxTextBytes: managed.includes(RULES_END) ? ownerBudgetBytes(managed) : null,
      ...(memoryTrim ? { memoryTrim } : {}),
    };
  }
  const perTextBytes = byteLength(adoptedInstructionsSection(target.userName || "the user", "x")) - 1;
  let baseBytes = 0, maxTextBytes: number | null = null;
  const fileBudgets: DraftFileBudget[] = [];
  for (const { file, content, bytes } of files) {
    const at = locateManaged(content, undefined, { allowFencedTail: false });
    const rulesEnd = at ? content.indexOf(RULES_END, at.start) : -1;
    if (!at || rulesEnd === -1 || rulesEnd > at.end) {
      baseBytes = Math.max(baseBytes, bytes);
      fileBudgets.push({ baseBytes: bytes });
      continue;
    }
    const heading = findStandingHeading(content, at.start, rulesEnd);
    const sectionFrom = heading !== -1 ? heading : rulesEnd;
    const fileBase = bytes - byteLength(content.slice(sectionFrom, rulesEnd));
    baseBytes = Math.max(baseBytes, fileBase);
    const memoryTrim = target.projectDoc && file === target.projectDoc.file
      ? memorySnapshotTrimCurve(content.slice(at.start, at.end))
      : undefined;
    fileBudgets.push({ baseBytes: fileBase, ...(memoryTrim ? { memoryTrim } : {}) });
    const room = PROVIDER_CUT_BYTES - byteLength(content.slice(0, sectionFrom)) - perTextBytes - byteLength(RULES_END);
    maxTextBytes = maxTextBytes === null ? room : Math.min(maxTextBytes, room);
  }
  const hasTrim = fileBudgets.some((entry) => entry.memoryTrim);
  return {
    baseBytes,
    perTextBytes,
    maxTextBytes,
    ...(hasTrim
      ? fileBudgets.length === 1
        ? { memoryTrim: fileBudgets[0].memoryTrim }
        : { files: fileBudgets }
      : {}),
  };
}

/** Exact total byte size of the largest rendered instructions file for `textBytes` of standing instructions. */
export function draftTotal(budget: DraftBudget, textBytes: number): number {
  const delta = textBytes ? budget.perTextBytes + textBytes : 0;
  if (budget.files?.length) {
    return Math.max(...budget.files.map((entry) => budgetedTotalBytes(entry.baseBytes + delta, entry.memoryTrim)));
  }
  return budgetedTotalBytes(budget.baseBytes + delta, budget.memoryTrim);
}

/** Why a draft can't be saved because it would push the safety rules out of a provider's view, or null. */
function rulesBudgetError(budget: DraftBudget, file: string, nextBytes: number, beforeBytes: number): string | null {
  if (budget.maxTextBytes === null || nextBytes <= budget.maxTextBytes || nextBytes <= beforeBytes) return null;
  return `Instructions this long would push Threebot's safety rules past the first ${PROVIDER_CUT_BYTES / 1024} KB of ${file}, which is all some AI providers read. Shorten them by ${(nextBytes - Math.max(budget.maxTextBytes, beforeBytes)).toLocaleString("en-US")} bytes.`;
}

/** The size of the instructions file a new session reads, with the size the tabs warn at and what a cut would drop. */
export type InstructionSize = { file: string; bytes: number; warnAt: number; cutAt: number; clipped: InstructionPart[] };

const sizeOf = (target: InstructionsTarget, [largest]: Rendered[]): InstructionSize => ({
  file: largest.file,
  bytes: largest.bytes,
  warnAt: INSTRUCTION_LIMITS.warnTotalBytes,
  cutAt: PROVIDER_CUT_BYTES,
  clipped: clippedParts(largest.content, target.kind),
});

/** For the Memory tab: memory is copied into the same file, so it grows the file too. */
export async function readInstructionSize(target: InstructionsTarget): Promise<InstructionSize> {
  if (target.kind === "agents") {
    const file = targetFile(target);
    if (!existsSync(file)) await withFileLock(file, () => recoverDisplacedAgentsMd(target.botDir)).catch(() => {});
  }
  return sizeOf(target, await renderedFiles(target, target.kind === "agents" ? await readTextIfExists(targetFile(target)) : ""));
}

async function current(target: InstructionsTarget) {
  const existing = await readTextIfExists(targetFile(target));
  if (target.kind === "agents") return { existing, ...customText(existing) };
  return { existing, managed: true, text: normalize(existing) };
}

/** What the Instructions tab loads: the owner's text, its revision, and the file's size. */
export async function readInstructions(target: InstructionsTarget): Promise<InstructionFile> {
  if (target.kind === "agents") {
    const file = targetFile(target);
    if (!existsSync(file)) await withFileLock(file, () => recoverDisplacedAgentsMd(target.botDir)).catch(() => {});
  }
  const { existing, managed, text } = await current(target);
  const files = await renderedFiles(target, existing);
  const { file: totalFile, bytes: totalBytes, cutAt, clipped } = sizeOf(target, files);
  const projectDoc = target.projectDoc;
  const projectDocBytes = projectDoc
    ? target.kind === "agents"
      ? totalBytes
      : (files.find((entry) => entry.file === projectDoc.file)?.bytes ?? Buffer.byteLength(await readTextIfExists(projectDoc.path), "utf8"))
    : 0;
  const projectDocWarning = projectDoc && projectInstructionWarning(projectDoc.file, projectDocBytes);
  return {
    path: target.kind === "agents" ? "AGENTS.md" : `.bot/${ADOPTED_INSTRUCTIONS}`,
    text,
    revision: revisionOf(text),
    bytes: Buffer.byteLength(text, "utf8"),
    totalBytes,
    totalFile,
    maxChars: INSTRUCTION_LIMITS.customChars,
    warnAt: INSTRUCTION_LIMITS.warnTotalBytes,
    cutAt,
    clipped,
    draft: draftBudget(target, files),
    maxTotalBytes: projectDoc ? null : INSTRUCTION_LIMITS.maxTotalBytes,
    ...(projectDocWarning ? { projectDocWarning } : {}),
    managed,
  };
}

/**
 * Save the Instructions tab's text. The save only goes through if the owner's text still has
 * the revision the tab loaded; otherwise the Bot (or another tab) changed it, and the caller
 * gets the current text. The managed block is read from disk at save time.
 */
export function saveInstructions(target: InstructionsTarget, { text, expectedRevision }: {
  text: unknown; expectedRevision: unknown;
}): Promise<InstructionSaveResult> {
  if (typeof text !== "string" || typeof expectedRevision !== "string") {
    return Promise.resolve({ ok: false, code: "invalid", message: "text and expectedRevision are required" });
  }
  const textError = instructionTextError(text);
  if (textError) return Promise.resolve({ ok: false, code: "invalid", message: textError });
  const file = targetFile(target);
  return withFileLock(file, async () => {
    if (target.kind === "agents" && !existsSync(file)) {
      await recoverDisplacedAgentsMd(target.botDir).catch(() => {});
    }
    const { existing, managed, text: before } = await current(target);
    if (!managed) return { ok: false, code: "invalid", message: "The Bot's instructions file is missing its managed block. Reload the tab." };
    if (revisionOf(before) !== expectedRevision) {
      return { ok: false, code: "conflict", message: "The instructions changed since you opened them.", revision: revisionOf(before), text: before };
    }
    const next = sanitizeInstructions(text).trim();
    const files = await renderedFiles(target, existing);
    const budget = draftBudget(target, files);
    // Compare sanitized, trimmed text on both sides (matching the editor's `savedBytes`).
    const beforeBytes = byteLength(sanitizeInstructions(before).trim());
    const rulesError = rulesBudgetError(budget, files[0].file, byteLength(next), beforeBytes);
    if (rulesError) return { ok: false, code: "invalid", message: rulesError };
    let content = target.kind === "agents" ? replaceCustom(existing, next) : next ? `${next}\n` : "";
    if (target.projectDoc && target.kind === "agents") content = budgetProjectInstructions(content);
    // An adopted Bot's text lands inside other files; work out the largest one after the change.
    const totalBytes = target.kind === "agents" ? byteLength(content) : draftTotal(budget, byteLength(next));
    const totalError = target.projectDoc ? null : instructionTotalError(totalBytes);
    if (totalError) return { ok: false, code: "invalid", message: totalError };
    // Keep the temp-and-rename write, so a reader never sees half a file.
    await writeTextAtomic(file, content);
    if (target.projectDoc && target.kind === "agents") warnProjectInstructions(target.projectDoc.slug, target.projectDoc.file, totalBytes);
    // Return what is actually on disk: the separator and trailing newline are added here, and a
    // revision that disagreed with the next read would turn the next save into a false 409.
    const saved = target.kind === "agents" ? customText(content).text : content;
    return {
      ok: true,
      revision: revisionOf(saved),
      bytes: Buffer.byteLength(saved, "utf8"),
      totalBytes,
    };
  });
}
