// The Instructions tab as the app sees it: the owner's part of a Bot's `AGENTS.md`,
// above the block Threebot manages. Saves carry the revision they started from, so they
// never silently replace an edit the Bot made in the meantime.

/** The parts of an instructions file a provider's cut can drop (see `InstructionsSizeWarning`). */
export type InstructionPart = "instructions" | "rules" | "guide" | "memory" | "project";

export type MemoryTrimBudget = { limitBytes: number; snapshotBytes: number; steps: [number, number][] };
export type DraftFileBudget = { baseBytes: number; memoryTrim?: MemoryTrimBudget };

/**
 * How the file's size follows from a draft: with the draft's bytes as the gateway saves it (`savedBytes`)
 * `n`, the file is `baseBytes + (n ? perTextBytes + n : 0)`, trimmed to Codex's 32 KiB memory budget when
 * `memoryTrim` / `files` is sent. A draft longer than `maxTextBytes` would push the safety rules past the
 * provider cut, unless it is no longer than the saved text.
 */
export type DraftBudget = {
  baseBytes: number;
  perTextBytes: number;
  maxTextBytes: number | null;
  memoryTrim?: MemoryTrimBudget;
  files?: DraftFileBudget[];
};

export type InstructionFile = {
  path: string;
  text: string;
  revision: string;
  bytes: number;
  totalBytes: number;
  /** The file `totalBytes` measures; an older gateway doesn't send it. */
  totalFile?: string;
  maxChars: number;
  warnAt: number;
  /** Where the shortest provider cut is, and the parts of the file past it; an older gateway sends neither. */
  cutAt?: number;
  clipped?: InstructionPart[];
  /** The draft arithmetic; an older gateway doesn't send it. */
  draft?: DraftBudget;
  maxTotalBytes: number | null;
  projectDocWarning?: { file: string; bytes: number; limitBytes: number };
  managed: boolean;
};

export type InstructionSaveResult =
  | { ok: true; revision: string; bytes: number; totalBytes: number }
  | { ok: false; code: "conflict"; message: string; revision: string; text: string }
  | { ok: false; code: "invalid"; message: string };

async function request<T>(path: string, init: RequestInit = {}, { allowConflict = false }: { allowConflict?: boolean } = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(path, { ...init, headers: init.body ? { "content-type": "application/json" } : undefined, cache: "no-store" });
  const body = await res.json().catch(() => ({}));
  // A save conflict is an answer the tab handles. A GET's 409 (an adopted Bot) is a failure:
  // treating it as a file would hand the component an object with no text and crash its render.
  if (!res.ok && !(allowConflict && res.status === 409)) throw Object.assign(new Error(body?.error ?? body?.message ?? `HTTP ${res.status}`), { body });
  return { status: res.status, body: body as T };
}

export const instructionsApi = {
  get: async (slug: string) => (await request<InstructionFile>(`/api/instructions?slug=${encodeURIComponent(slug)}`)).body,
  save: async (input: { slug: string; text: string; expectedRevision: string }) =>
    (await request<InstructionSaveResult>("/api/instructions", { method: "PUT", body: JSON.stringify(input) }, { allowConflict: true })).body,
};

// The gateway's markers, which it takes out of the owner's text (server/bot-template.mts).
const MARKERS = ["<!-- bot:managed:start -->", "<!-- bot:managed:end -->", "<!-- bot:rules:end -->"];
const MARKER_REMOVED = "[managed marker removed]";
const utf8 = (text: string) => new TextEncoder().encode(text).length;

/** The bytes the gateway writes for a draft: the same clean-up as its `sanitizeInstructions`, then trimmed. */
export function savedBytes(draft: string): number {
  let text = draft.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");
  for (const marker of MARKERS) text = text.replaceAll(marker, MARKER_REMOVED);
  return utf8(text.replaceAll("<memory>", "&lt;memory&gt;").replaceAll("</memory>", "&lt;/memory&gt;").trim());
}

function budgetedTotal(rawTotal: number, trim?: MemoryTrimBudget): number {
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

/**
 * The size of the instructions file once a draft is saved, the way the gateway puts it together: the blank
 * line before the managed block, or an adopted Bot's "Standing instructions" heading around the text, plus
 * exact memory-snapshot trimming when the gateway budgets the rendered file.
 */
export function draftSize(file: InstructionFile, draft: string): { totalBytes: number; overBy: number; rulesOverBy: number } {
  const bytes = savedBytes(draft);
  const budget = file.draft;
  // An older gateway: the old estimate.
  if (!budget) return { totalBytes: Math.max(0, file.totalBytes - file.bytes + utf8(draft)), overBy: 0, rulesOverBy: 0 };
  const delta = bytes ? budget.perTextBytes + bytes : 0;
  const totalBytes = budget.files?.length
    ? Math.max(...budget.files.map((entry) => budgetedTotal(entry.baseBytes + delta, entry.memoryTrim)))
    : budgetedTotal(budget.baseBytes + delta, budget.memoryTrim);
  if (budget.maxTextBytes === null) return { totalBytes, overBy: 0, rulesOverBy: 0 };
  // Past `maxTextBytes`; a save that makes it longer than the saved text is refused (`rulesOverBy`).
  const overBy = Math.max(0, bytes - budget.maxTextBytes);
  const allowed = Math.max(budget.maxTextBytes, savedBytes(file.text));
  return { totalBytes, overBy, rulesOverBy: Math.max(0, bytes - allowed) };
}

/** The short example the empty state and the editor placeholder show. Not written to the file. */
export const INSTRUCTIONS_EXAMPLE =
  "## What this Bot does\n- Review code changes and tell me what blocks a merge.\n\n## What this Bot doesn't do\n- Don't touch the billing settings.\n\n## How this Bot talks\n- Spanish, direct, technical.";
