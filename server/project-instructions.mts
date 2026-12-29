import { splitManaged } from "./bot-template.mts";

export const CODEX_PROJECT_DOC_MAX_BYTES = 32 * 1024;
export type CodexInstructionFile = "AGENTS.md" | "AGENTS.override.md";

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");
const shortened = "(Snapshot shortened; read the memory files for the rest.)";
const memoryEnd = `${shortened}\n</memory>`;
const MEMORY_SNAPSHOT_RE = /^<memory>\r?\n### Shared by all Bots\r?\n[\s\S]*?^<\/memory>\r?$/mu;

/**
 * Exact trimming curve for a file's `<memory>` snapshot when `budgetProjectInstructions` caps it
 * at `limitBytes`. Each step `[minAvailable, keptBytes]` is the minimum remaining budget needed
 * for the shortened snapshot to occupy `keptBytes` bytes; below the first step it is dropped (0).
 */
export type MemoryTrimBudget = { limitBytes: number; snapshotBytes: number; steps: [number, number][] };

function trimKeptLines(lines: string[]): string[] {
  const kept = [...lines];
  while (kept.at(-1) === "" || kept.at(-1)?.startsWith("### ")) kept.pop();
  return kept;
}

/** Precomputes the exact byte-length curve of `budgetProjectInstructions` for a managed block. */
export function memorySnapshotTrimCurve(managed: string, limit = CODEX_PROJECT_DOC_MAX_BYTES): MemoryTrimBudget | undefined {
  const snapshot = MEMORY_SNAPSHOT_RE.exec(managed);
  if (!snapshot) return undefined;
  const snapshotBytes = byteLength(snapshot[0]);
  const lines = snapshot[0].split(/\r?\n/u).slice(0, -1);
  const steps: [number, number][] = [];
  let used = byteLength(memoryEnd);
  let lastKeptBytes = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === shortened) break;
    used += byteLength(line) + 1;
    const kept = trimKeptLines(lines.slice(0, i + 1));
    const keptBytes = kept.length > 1 ? byteLength([...kept, memoryEnd].join("\n")) : 0;
    if (keptBytes > lastKeptBytes) {
      steps.push([used, keptBytes]);
      lastKeptBytes = keptBytes;
    }
  }
  return { limitBytes: limit, snapshotBytes, steps };
}

/** Exact file byte length after `budgetProjectInstructions` trims the memory snapshot, if needed. */
export function budgetedTotalBytes(rawTotal: number, trim?: MemoryTrimBudget): number {
  if (!trim || rawTotal <= trim.limitBytes) return rawTotal;
  const fixedBytes = rawTotal - trim.snapshotBytes;
  const available = trim.limitBytes - fixedBytes;
  let replacementBytes = 0;
  for (const [minAvailable, keptBytes] of trim.steps) {
    if (minAvailable <= available) replacementBytes = keptBytes;
    else break;
  }
  return fixedBytes + replacementBytes;
}

/** Keep the whole document except for the generated snapshot, whose tail holds Bot memory, then shared memory. */
export function budgetProjectInstructions(content: string, limit = CODEX_PROJECT_DOC_MAX_BYTES): string {
  const bytes = byteLength(content);
  if (bytes <= limit) return content;
  const parts = splitManaged(content);
  if (!parts) return content;
  const snapshot = MEMORY_SNAPSHOT_RE.exec(parts.managed);
  if (!snapshot) return content;

  const from = parts.prefix.length + snapshot.index;
  const to = from + snapshot[0].length;
  const available = limit - (bytes - byteLength(snapshot[0]));
  const lines = snapshot[0].split(/\r?\n/u).slice(0, -1);
  const kept: string[] = [];
  let remaining = available - byteLength(memoryEnd);
  for (const line of lines) {
    const size = byteLength(line) + 1;
    if (line === shortened || size > remaining) break;
    kept.push(line);
    remaining -= size;
  }
  const trimmed = trimKeptLines(kept);
  const replacement = trimmed.length > 1 ? [...trimmed, memoryEnd].join("\n") : "";
  return content.slice(0, from) + replacement + content.slice(to);
}

export function projectInstructionWarning(file: CodexInstructionFile, bytes: number) {
  return bytes > CODEX_PROJECT_DOC_MAX_BYTES ? { file, bytes, limitBytes: CODEX_PROJECT_DOC_MAX_BYTES } : null;
}

export function warnProjectInstructions(slug: string, file: CodexInstructionFile, bytes: number) {
  const warning = projectInstructionWarning(file, bytes);
  if (warning) console.warn(`[instructions] ${slug}/${file}: ${bytes} bytes; Codex may truncate at its default ${warning.limitBytes}-byte project instruction limit.`);
}
