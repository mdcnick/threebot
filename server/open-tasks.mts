// Lightweight, bounded per-Bot open-tasks store in a gateway-owned state directory
// (`<stateDir>/<botSlug>.json`, outside Bot-writable workspaces).
// Keeps active and paused multi-step tasks outside the model's context window so a topic change
// or detour pauses the original task with its last verified result and exact next step instead of
// dropping it. Atomic writes (unique exclusive temp file + rename), bounded FileHandle reads with
// O_NOFOLLOW | O_NONBLOCK (POSIX), closed-ID tombstones, strict write-path validation, secret
// scanning, and bounded size/counts keep the store small, durable, and safe.
import { randomBytes } from "node:crypto";
import { constants as fsConstants, promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import { withFileLock } from "./file-lock.mts";
import { isPathInside } from "./fs-safe.mts";

export const OPEN_TASK_STATUSES = ["active", "paused", "done", "cancelled"] as const;
export type OpenTaskStatus = (typeof OPEN_TASK_STATUSES)[number];

/** Maximum number of active + paused tasks stored for one Bot. */
export const OPEN_TASKS_MAX_OPEN = 20;
/** Maximum number of recently closed (done/cancelled) task bodies retained for history. */
export const OPEN_TASKS_MAX_CLOSED = 10;
/** Maximum number of recently closed task ID tombstones retained to block stale recreations. */
export const OPEN_TASKS_MAX_CLOSED_IDS = 200;
/** Default retention window for closed task bodies before pruning from the displayed list (14 days). */
export const OPEN_TASKS_CLOSED_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** Maximum characters for a task title. */
export const OPEN_TASK_TITLE_MAX = 160;
/** Maximum characters for `lastVerified` and `nextStep`. */
export const OPEN_TASK_FIELD_MAX = 400;
/** Hard byte limit for a serialized per-Bot open-tasks JSON file (read and write). */
export const OPEN_TASKS_MAX_FILE_BYTES = 128 * 1024;

const BOT_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const INSTANCE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const OPEN_TASK_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
/** POSIX O_NOFOLLOW flag; 0 on platforms where it is unavailable (e.g. Windows). */
const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
/** POSIX O_NONBLOCK flag; 0 on platforms where it is unavailable (e.g. Windows). */
const NONBLOCK = fsConstants.O_NONBLOCK ?? 0;

// High-confidence secret shapes (same guardrails as routine-progress.mts).
const SECRETS: { pattern: RegExp; label: string }[] = [
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u, label: "a private key" },
  { pattern: /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/u, label: "an API key" },
  { pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/u, label: "an API key" },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/u, label: "a GitHub token" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/u, label: "a GitHub token" },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/u, label: "an AWS access key" },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/u, label: "a Slack token" },
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/u, label: "a signed token" },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/iu, label: "a bearer token" },
  { pattern: /\b(?:password|passwd|api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*["']?[A-Za-z0-9_./+=~-]{12,}["']?/iu, label: "a password or key" },
];

export type OpenTask = {
  id: string;
  title: string;
  status: OpenTaskStatus;
  lastVerified?: string;
  nextStep?: string;
  createdAt: string;
  updatedAt: string;
};

export type UpsertOpenTaskInput = {
  id?: unknown;
  title?: unknown;
  status?: unknown;
  lastVerified?: unknown;
  nextStep?: unknown;
  /** Must be explicitly true to transition a done/cancelled task back to active/paused. */
  reopen?: unknown;
};

export type PatchOpenTaskInput = {
  status?: unknown;
  title?: unknown;
  lastVerified?: unknown;
  nextStep?: unknown;
  /** Must be explicitly true to transition a done/cancelled task back to active/paused. */
  reopen?: unknown;
  /** Optional optimistic concurrency guard: rejects with 409 if the stored task's `updatedAt` differs. */
  expectedUpdatedAt?: unknown;
};

type StoredOpenTasksFile = {
  version: 1;
  tasks: OpenTask[];
  closedIds?: Record<string, string>;
};

export class OpenTaskValidationError extends Error {
  readonly status = 400 as const;
  constructor(message: string) {
    super(message);
    this.name = "OpenTaskValidationError";
  }
}

export type OpenTaskConflictCode = "closed_task" | "stale_task";

export class OpenTaskConflictError extends Error {
  readonly status = 409 as const;
  readonly code: OpenTaskConflictCode;
  constructor(message: string, code: OpenTaskConflictCode = "closed_task") {
    super(message);
    this.name = "OpenTaskConflictError";
    this.code = code;
  }
}

export class OpenTaskStorageError extends Error {
  readonly status = 500 as const;
  constructor(message: string) {
    super(message);
    this.name = "OpenTaskStorageError";
  }
}

export function isOpenTaskStatus(value: unknown): value is OpenTaskStatus {
  return typeof value === "string" && (OPEN_TASK_STATUSES as readonly string[]).includes(value);
}

export function isOpenStatus(status: OpenTaskStatus): boolean {
  return status === "active" || status === "paused";
}

function matchesSecret(value: string): { pattern: RegExp; label: string } | undefined {
  return SECRETS.find(({ pattern }) => pattern.test(value));
}

function assertNoSecret(value: string, label: string): void {
  const secret = matchesSecret(value);
  if (secret) {
    throw new OpenTaskValidationError(
      `${label} looks like it contains ${secret.label}. Keep passwords, keys and tokens in the Vault, never in open tasks.`,
    );
  }
}

/** Validates a Bot slug before addressing `<stateDir>/<botSlug>.json`. */
export function safeOpenTasksBotSlug(value: unknown): string {
  if (typeof value !== "string" || !BOT_SLUG.test(value)) {
    throw new OpenTaskValidationError("Invalid bot slug.");
  }
  return value;
}

/** Validates an optional per-Bot instance id bound to the Bot's gateway-owned store filename. */
export function safeOpenTasksInstanceId(value: unknown): string {
  if (typeof value !== "string" || !INSTANCE_ID.test(value)) {
    throw new OpenTaskValidationError("Invalid bot instance id.");
  }
  return value;
}

/**
 * Walks up from `targetPath` to the deepest ancestor that exists on disk, resolves its canonical
 * realpath, and re-appends the remaining non-existent trailing segments. Catches symlink aliases
 * in existing parent directories even before `targetPath` itself exists on disk.
 */
export function realpathDeepestSync(targetPath: string): string {
  let current = path.resolve(targetPath);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return tail.length > 0 ? path.join(current, ...tail.reverse()) : current;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return tail.length > 0 ? path.join(current, ...tail.reverse()) : current;
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/** Async counterpart of `realpathDeepestSync`. */
export async function realpathDeepest(targetPath: string): Promise<string> {
  let current = path.resolve(targetPath);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = await fs.realpath(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return tail.length > 0 ? path.join(current, ...tail.reverse()) : current;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return tail.length > 0 ? path.join(current, ...tail.reverse()) : current;
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/** Returns true if either path is identical to or nested inside the other. */
export function pathsOverlap(a: string, b: string): boolean {
  return (
    isPathInside(a, b, { allowRoot: true }) ||
    isPathInside(b, a, { allowRoot: true })
  );
}

/**
 * Resolves the gateway-owned open-tasks state directory outside `botsRoot` and any excluded
 * directories (such as adopted Bot workspaces). Checks overlap against the final candidate
 * directory itself (both lexically and via `realpathDeepestSync`), so `BOTS_ROOT=<THREEBOT_HOME>/open-tasks`
 * or symlinked parent aliases are caught even before `open-tasks/` exists on disk.
 */
export function resolveOpenTasksDir(
  botsRoot: string,
  vaultKeyFile: string,
  dataRoot: string,
  excludedDirs: readonly string[] = [],
): string {
  const blocked = [botsRoot, ...excludedDirs]
    .filter(Boolean)
    .map((dir) => ({ raw: dir, real: realpathDeepestSync(dir) }));
  const overlapsBlocked = (candidate: string) => {
    const realCandidate = realpathDeepestSync(candidate);
    return blocked.some(
      ({ raw, real }) => pathsOverlap(candidate, raw) || pathsOverlap(realCandidate, real),
    );
  };

  const baseDirs = [path.dirname(vaultKeyFile), dataRoot, path.dirname(path.resolve(botsRoot))];
  const candidates: string[] = [];
  for (const dir of baseDirs) {
    candidates.push(path.join(dir, "open-tasks"));
    candidates.push(path.join(dir, ".threebot-open-tasks"));
  }
  candidates.push(path.join(path.dirname(path.resolve(botsRoot)), ".threebot-open-tasks-state"));

  for (const candidate of candidates) {
    if (!overlapsBlocked(candidate)) return candidate;
  }
  throw new OpenTaskStorageError(
    "Unable to place gateway open-tasks storage outside BOTS_ROOT and Bot workspaces.",
  );
}

/**
 * Verifies that `stateDir` does not overlap a Bot's writable workspace (checked both lexically
 * and via `realpathDeepest` so symlinked parent aliases are caught even before `stateDir` exists).
 */
export async function assertSafeOpenTasksDir(
  stateDir: string,
  botWorkspaceRoot?: string | null,
): Promise<void> {
  if (!botWorkspaceRoot) return;
  if (pathsOverlap(stateDir, botWorkspaceRoot)) {
    throw new OpenTaskStorageError("Open-tasks storage overlaps the Bot's workspace.");
  }
  const [realState, realWorkspace] = await Promise.all([
    realpathDeepest(stateDir),
    realpathDeepest(botWorkspaceRoot),
  ]);
  if (pathsOverlap(realState, realWorkspace)) {
    throw new OpenTaskStorageError("Open-tasks storage overlaps the Bot's workspace.");
  }
}

/**
 * Validates an explicit task id: screens raw caller input for control characters and secrets
 * BEFORE normalizing to a lowercase ASCII slug (1–64 chars, never path separators or traversal).
 */
export function safeOpenTaskId(value: unknown): string {
  if (typeof value !== "string") throw new OpenTaskValidationError("Task id must be a string.");
  if (CONTROL.test(value)) {
    throw new OpenTaskValidationError("Task id contains a control character. Use plain ASCII characters.");
  }
  assertNoSecret(value, "Task id");
  const trimmed = value.trim().toLowerCase();
  if (!OPEN_TASK_ID.test(trimmed)) {
    throw new OpenTaskValidationError("Task id must be 1–64 lowercase letters, digits, hyphens, or underscores.");
  }
  return trimmed;
}

/**
 * Generates a readable, collision-resistant task id from a task title.
 * Always prefixes with `task-` and avoids accidental secret-prefix shapes (e.g. `sk-`, `xoxb-`)
 * so an auto-generated id can never trip `safeOpenTaskId`'s secret guard.
 */
export function generateOpenTaskId(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 36)
    .replace(/-+$/u, "");
  const suffix = randomBytes(4).toString("hex");
  let candidate = base ? `task-${base}-${suffix}` : `task-${suffix}`;
  if (matchesSecret(candidate)) {
    const safeBase = base.replace(/(^|-)(sk|xox[baprs])-/gu, "$1$2_");
    candidate = safeBase ? `task-${safeBase}-${suffix}` : `task-${suffix}`;
  }
  if (matchesSecret(candidate) || !OPEN_TASK_ID.test(candidate)) {
    return `task-${randomBytes(6).toString("hex")}`;
  }
  return candidate;
}

/**
 * The gateway-owned open-tasks JSON file for `botSlug` (optionally scoped to a specific Bot
 * `instanceId` as `<botSlug>.<instanceId>.json`) inside `stateDir`.
 */
export function openTasksFile(stateDir: string, botSlug: string, instanceId?: string): string {
  const safeSlug = safeOpenTasksBotSlug(botSlug);
  const safeInstance = instanceId !== undefined ? safeOpenTasksInstanceId(instanceId) : null;
  const resolvedDir = path.resolve(stateDir);
  const fileName = safeInstance ? `${safeSlug}.${safeInstance}.json` : `${safeSlug}.json`;
  const file = path.join(resolvedDir, fileName);
  if (path.dirname(file) !== resolvedDir) {
    throw new OpenTaskStorageError("Invalid open tasks path.");
  }
  return file;
}

/** Verifies `stateDir` is a real directory (not a symlink). */
async function verifyStateDir(stateDir: string): Promise<void> {
  const resolvedDir = path.resolve(stateDir);
  const stat = await fs.lstat(resolvedDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new OpenTaskStorageError("The open-tasks folder isn't a regular directory.");
  }
}

function assertSafeText(value: string, label: string, maxChars: number): string {
  if (CONTROL.test(value)) {
    throw new OpenTaskValidationError(`${label} contains a control character. Save plain text only.`);
  }
  const normalized = value.replace(/\r\n?/gu, "\n").replace(/\s+/gu, " ").trim();
  assertNoSecret(normalized, label);
  if (normalized.length > maxChars) {
    throw new OpenTaskValidationError(`${label} is ${normalized.length} characters; the limit is ${maxChars}. Keep it concise.`);
  }
  return normalized;
}

function parseTitle(value: unknown): string {
  if (typeof value !== "string") throw new OpenTaskValidationError("title is required.");
  const clean = assertSafeText(value, "title", OPEN_TASK_TITLE_MAX);
  if (!clean) throw new OpenTaskValidationError("title is required.");
  return clean;
}

function parseOptionalNote(value: unknown, label: "lastVerified" | "nextStep"): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return "";
  if (typeof value !== "string") throw new OpenTaskValidationError(`${label} must be a string.`);
  return assertSafeText(value, label, OPEN_TASK_FIELD_MAX);
}

function parseReopen(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new OpenTaskValidationError("reopen must be a boolean.");
  return value;
}

const STATUS_RANK: Record<OpenTaskStatus, number> = {
  active: 0,
  paused: 1,
  done: 2,
  cancelled: 3,
};

/** Sorts open tasks (`active` then `paused`, newest `updatedAt` first), followed by closed tasks newest first. */
export function sortOpenTasks(tasks: readonly OpenTask[]): OpenTask[] {
  return [...tasks].sort((a, b) => {
    const rankDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (rankDiff !== 0) return rankDiff;
    const timeDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Keeps all active and paused tasks and prunes stale/excess `done` and `cancelled` entries so the
 * JSON file stays compact.
 */
export function pruneOldClosedTasks(
  tasks: readonly OpenTask[],
  {
    maxClosed = OPEN_TASKS_MAX_CLOSED,
    maxAgeMs = OPEN_TASKS_CLOSED_MAX_AGE_MS,
    now = Date.now(),
  }: { maxClosed?: number; maxAgeMs?: number; now?: number } = {},
): OpenTask[] {
  const open: OpenTask[] = [];
  const closed: OpenTask[] = [];
  for (const task of tasks) {
    if (isOpenStatus(task.status)) open.push(task);
    else closed.push(task);
  }
  const cutoff = now - Math.max(0, maxAgeMs);
  const keptClosed = closed
    .filter((task) => {
      const updated = Date.parse(task.updatedAt);
      return Number.isFinite(updated) ? updated >= cutoff : false;
    })
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, Math.max(0, maxClosed));
  return sortOpenTasks([...open, ...keptClosed]);
}

/**
 * Keeps at most `maxEntries` recently closed task ID tombstones (evicting only the oldest once
 * the cap is exceeded, or optionally past `maxAgeMs` when explicitly supplied) so stale saves
 * cannot recreate a closed task even after its body is pruned beyond `OPEN_TASKS_MAX_CLOSED`.
 */
export function pruneClosedIds(
  closedIds: Readonly<Record<string, string>>,
  {
    maxEntries = OPEN_TASKS_MAX_CLOSED_IDS,
    maxAgeMs,
    now = Date.now(),
  }: { maxEntries?: number; maxAgeMs?: number; now?: number } = {},
): Record<string, string> {
  const cutoff = maxAgeMs !== undefined ? now - Math.max(0, maxAgeMs) : null;
  const kept = Object.entries(closedIds)
    .filter(([id, closedAt]) => {
      if (!OPEN_TASK_ID.test(id)) return false;
      const ts = Date.parse(closedAt);
      if (!Number.isFinite(ts)) return false;
      return cutoff === null ? true : ts >= cutoff;
    })
    .sort(([idA, atA], [idB, atB]) => {
      const diff = Date.parse(atB) - Date.parse(atA);
      if (Number.isFinite(diff) && diff !== 0) return diff;
      return idA.localeCompare(idB);
    })
    .slice(0, Math.max(0, maxEntries));
  const out = Object.create(null) as Record<string, string>;
  for (const [id, closedAt] of kept) {
    out[id] = closedAt;
  }
  return out;
}

function validateStoredEntry(raw: unknown): OpenTask | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.id !== "string" || !OPEN_TASK_ID.test(rec.id)) return null;
  if (typeof rec.title !== "string" || CONTROL.test(rec.title)) return null;
  if (!isOpenTaskStatus(rec.status)) return null;
  const normalizedTitle = rec.title.replace(/\r\n?/gu, "\n").replace(/\s+/gu, " ").trim();
  if (!normalizedTitle || normalizedTitle.length > OPEN_TASK_TITLE_MAX) return null;
  if (typeof rec.createdAt !== "string" || Number.isNaN(Date.parse(rec.createdAt))) return null;
  if (typeof rec.updatedAt !== "string" || Number.isNaN(Date.parse(rec.updatedAt))) return null;

  const entry: OpenTask = {
    id: rec.id,
    title: normalizedTitle,
    status: rec.status,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };

  if (rec.lastVerified !== undefined) {
    if (typeof rec.lastVerified !== "string" || CONTROL.test(rec.lastVerified)) return null;
    const clean = rec.lastVerified.replace(/\r\n?/gu, "\n").replace(/\s+/gu, " ").trim();
    if (clean.length > OPEN_TASK_FIELD_MAX) return null;
    if (clean) entry.lastVerified = clean;
  }
  if (rec.nextStep !== undefined) {
    if (typeof rec.nextStep !== "string" || CONTROL.test(rec.nextStep)) return null;
    const clean = rec.nextStep.replace(/\r\n?/gu, "\n").replace(/\s+/gu, " ").trim();
    if (clean.length > OPEN_TASK_FIELD_MAX) return null;
    if (clean) entry.nextStep = clean;
  }
  return entry;
}

function parseStoredClosedIds(raw: unknown, strict: boolean): Record<string, string> | null {
  const empty = Object.create(null) as Record<string, string>;
  if (raw === undefined) return empty;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return strict ? null : empty;
  }
  const out = Object.create(null) as Record<string, string>;
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!OPEN_TASK_ID.test(id) || typeof value !== "string" || Number.isNaN(Date.parse(value))) {
      if (strict) return null;
      continue;
    }
    out[id] = value;
  }
  return out;
}

type ReadTasksResult =
  | { kind: "missing"; tasks: OpenTask[]; closedIds: Record<string, string> }
  | { kind: "ok"; tasks: OpenTask[]; closedIds: Record<string, string> }
  | { kind: "unreadable"; reason: string };

/**
 * Bounded FileHandle read: reads at most `maxFileBytes + 1` bytes in a loop so a growing file
 * can never exceed the memory cap.
 */
async function readBoundedFileHandle(
  fh: fs.FileHandle,
  maxFileBytes: number,
): Promise<{ kind: "ok"; text: string } | { kind: "unreadable"; reason: string }> {
  const limit = maxFileBytes + 1;
  const buf = Buffer.allocUnsafe(limit);
  let offset = 0;
  while (offset < limit) {
    const { bytesRead } = await fh.read(buf, offset, limit - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  if (offset === 0) {
    return { kind: "unreadable", reason: "Existing open-tasks file is empty." };
  }
  if (offset > maxFileBytes) {
    return { kind: "unreadable", reason: `Existing open-tasks file exceeds the ${maxFileBytes}-byte limit.` };
  }
  return { kind: "ok", text: buf.subarray(0, offset).toString("utf8") };
}

/**
 * Opens `<stateDir>/<botSlug>.json` directly via a FileHandle (`O_NOFOLLOW | O_NONBLOCK` on POSIX),
 * checks `fh.stat().isFile()` on the opened descriptor before performing a bounded read loop, and
 * distinguishes `ENOENT` from corrupt/oversized/malformed files so writers never silently overwrite
 * or discard data.
 */
async function readRawTasks(
  stateDir: string,
  botSlug: string,
  {
    maxFileBytes = OPEN_TASKS_MAX_FILE_BYTES,
    strict = false,
    instanceId,
  }: { maxFileBytes?: number; strict?: boolean; instanceId?: string } = {},
): Promise<ReadTasksResult> {
  const file = openTasksFile(stateDir, botSlug, instanceId);
  const emptyClosedIds = () => Object.create(null) as Record<string, string>;
  try {
    await verifyStateDir(stateDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing", tasks: [], closedIds: emptyClosedIds() };
    }
    throw error;
  }

  // On platforms without O_NOFOLLOW (Windows), check lstat before opening.
  if (NOFOLLOW === 0) {
    const lstat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!lstat) return { kind: "missing", tasks: [], closedIds: emptyClosedIds() };
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new OpenTaskStorageError("The open-tasks file isn't a regular file.");
    }
  }

  let fh: fs.FileHandle;
  try {
    fh = await fs.open(file, fsConstants.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "missing", tasks: [], closedIds: emptyClosedIds() };
    if (code === "ELOOP" || code === "EISDIR") {
      throw new OpenTaskStorageError("The open-tasks file isn't a regular file.");
    }
    throw error;
  }

  let text: string;
  try {
    const stat = await fh.stat();
    if (!stat.isFile()) {
      throw new OpenTaskStorageError("The open-tasks file isn't a regular file.");
    }
    if (stat.size > maxFileBytes) {
      return { kind: "unreadable", reason: `Existing open-tasks file exceeds the ${maxFileBytes}-byte limit.` };
    }
    if (stat.size === 0) {
      return { kind: "unreadable", reason: "Existing open-tasks file is empty." };
    }
    const read = await readBoundedFileHandle(fh, maxFileBytes);
    if (read.kind === "unreadable") return read;
    text = read.text;
  } finally {
    await fh.close().catch(() => {});
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "unreadable", reason: "Existing open-tasks file contains invalid JSON." };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "unreadable", reason: "Existing open-tasks file has an unrecognized structure." };
  }
  const obj = parsed as { version?: unknown; tasks?: unknown; closedIds?: unknown };
  if (obj.version !== 1 || !Array.isArray(obj.tasks)) {
    return { kind: "unreadable", reason: "Existing open-tasks file has an unrecognized structure." };
  }

  const closedIds = parseStoredClosedIds(obj.closedIds, strict);
  if (!closedIds) {
    return { kind: "unreadable", reason: "Existing open-tasks file contains malformed closed-task tombstones." };
  }

  const seen = new Set<string>();
  const tasks: OpenTask[] = [];
  for (const item of obj.tasks) {
    const clean = validateStoredEntry(item);
    if (!clean) {
      if (strict) {
        return { kind: "unreadable", reason: "Existing open-tasks file contains malformed task records." };
      }
      continue;
    }
    if (seen.has(clean.id)) {
      if (strict) {
        return { kind: "unreadable", reason: "Existing open-tasks file contains duplicate task ids." };
      }
      continue;
    }
    seen.add(clean.id);
    tasks.push(clean);
  }
  return { kind: "ok", tasks: sortOpenTasks(tasks), closedIds };
}

async function writeRawTasks(
  stateDir: string,
  botSlug: string,
  tasks: readonly OpenTask[],
  closedIds: Readonly<Record<string, string>>,
  maxFileBytes = OPEN_TASKS_MAX_FILE_BYTES,
  instanceId?: string,
): Promise<void> {
  const payload: StoredOpenTasksFile = Object.keys(closedIds).length > 0
    ? { version: 1, tasks: [...tasks], closedIds: { ...closedIds } }
    : { version: 1, tasks: [...tasks] };
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > maxFileBytes) {
    throw new OpenTaskValidationError(
      `Open-tasks data is ${bytes} bytes; the limit is ${maxFileBytes} bytes. Shorten or close older tasks first.`,
    );
  }

  const file = openTasksFile(stateDir, botSlug, instanceId);
  const resolvedDir = path.dirname(file);
  const dirStat = await fs.lstat(resolvedDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (dirStat && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) {
    throw new OpenTaskStorageError("The open-tasks folder isn't a regular directory.");
  }
  await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 });
  await verifyStateDir(resolvedDir);

  // Refuse replacing a non-regular destination (e.g. symlink placed at <botSlug>.json).
  const targetStat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (targetStat && (targetStat.isSymbolicLink() || !targetStat.isFile())) {
    throw new OpenTaskStorageError("The open-tasks file isn't a regular file.");
  }

  const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    const fh = await fs.open(
      temporary,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW,
      0o600,
    );
    try {
      await fh.writeFile(text, "utf8");
      await fh.sync().catch(() => {});
    } finally {
      await fh.close().catch(() => {});
    }
    // Re-verify directory and target right before commit.
    await verifyStateDir(resolvedDir);
    const recheckTarget = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (recheckTarget && (recheckTarget.isSymbolicLink() || !recheckTarget.isFile())) {
      throw new OpenTaskStorageError("The open-tasks file isn't a regular file.");
    }
    for (let attempt = 1; ; attempt++) {
      try {
        await fs.rename(temporary, file);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== "win32" || attempt >= 10 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
        await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
      }
    }
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

function nextMonotonicTimestamp(nowMs: number, previousIso?: string): string {
  const prevMs = previousIso ? Date.parse(previousIso) : Number.NaN;
  const nextMs = Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs;
  return new Date(nextMs).toISOString();
}

function buildNextClosedIds(
  priorClosedIds: Readonly<Record<string, string>>,
  tasks: readonly OpenTask[],
  nowMs: number,
): Record<string, string> {
  const merged = Object.create(null) as Record<string, string>;
  for (const [id, closedAt] of Object.entries(priorClosedIds)) {
    merged[id] = closedAt;
  }
  for (const task of tasks) {
    if (isOpenStatus(task.status)) {
      delete merged[task.id];
    } else {
      merged[task.id] = task.updatedAt;
    }
  }
  return pruneClosedIds(merged, { now: nowMs });
}

/**
 * Deletes a Bot's gateway-owned open-tasks file (e.g. when deleting/releasing a Bot or before
 * initializing a fresh Bot with a reused slug). Returns true if a file was removed.
 * Non-ENOENT errors propagate cleanly to the caller.
 */
export async function deleteBotOpenTasks(
  stateDir: string,
  botSlug: string,
  instanceId?: string,
): Promise<boolean> {
  const safeSlug = safeOpenTasksBotSlug(botSlug);
  const file = openTasksFile(stateDir, safeSlug, instanceId);
  return withFileLock(file, async () => {
    try {
      await verifyStateDir(stateDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat) return false;
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new OpenTaskStorageError("The open-tasks file isn't a regular file.");
    }
    await fs.unlink(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    return true;
  });
}

/**
 * Read a Bot's open tasks (active and paused by default; pass `includeClosed: true` for recent
 * closed entries filtered by the 14-day retention window). Returns `[]` safely if the file is
 * missing, corrupt, or oversized.
 */
export async function readOpenTasks(
  stateDir: string,
  botSlug: string,
  {
    includeClosed = false,
    now = Date.now(),
    instanceId,
  }: { includeClosed?: boolean; now?: number; instanceId?: string } = {},
): Promise<OpenTask[]> {
  const read = await readRawTasks(stateDir, botSlug, { strict: false, instanceId });
  if (read.kind !== "ok") return [];
  if (!includeClosed) return read.tasks.filter((task) => isOpenStatus(task.status));
  return pruneOldClosedTasks(read.tasks, { now });
}

/** Create or update an open task in the gateway-owned `<stateDir>/<botSlug>[.<instanceId>].json` store. */
export async function upsertOpenTask(
  stateDir: string,
  botSlug: string,
  input: UpsertOpenTaskInput,
  {
    now = () => Date.now(),
    maxFileBytes = OPEN_TASKS_MAX_FILE_BYTES,
    instanceId,
    verifyInstance,
  }: {
    now?: () => number;
    maxFileBytes?: number;
    instanceId?: string;
    verifyInstance?: () => boolean | Promise<boolean>;
  } = {},
): Promise<{ task: OpenTask; created: boolean; tasks: OpenTask[] }> {
  const safeSlug = safeOpenTasksBotSlug(botSlug);
  const safeInstance = instanceId !== undefined ? safeOpenTasksInstanceId(instanceId) : undefined;
  if (!input || typeof input !== "object") throw new OpenTaskValidationError("Task input must be an object.");
  const explicitId = input.id !== undefined && input.id !== null && input.id !== "" ? safeOpenTaskId(input.id) : null;
  if (input.status !== undefined && !isOpenTaskStatus(input.status)) {
    throw new OpenTaskValidationError(`status must be one of: ${OPEN_TASK_STATUSES.join(", ")}.`);
  }
  const reopen = parseReopen(input.reopen);
  const parsedLastVerified = parseOptionalNote(input.lastVerified, "lastVerified");
  const parsedNextStep = parseOptionalNote(input.nextStep, "nextStep");

  return withFileLock(openTasksFile(stateDir, safeSlug, safeInstance), async () => {
    if (verifyInstance && !(await verifyInstance())) {
      throw new OpenTaskConflictError("This Bot was deleted or replaced; refusing to save open tasks.", "stale_task");
    }
    const read = await readRawTasks(stateDir, safeSlug, { maxFileBytes, strict: true, instanceId: safeInstance });
    if (read.kind === "unreadable") {
      throw new OpenTaskStorageError(`${read.reason} Refusing to overwrite open tasks.`);
    }
    const nowMs = now();
    const existing = read.tasks;
    const activeClosedIds = pruneClosedIds(read.closedIds, { now: nowMs });
    const index = explicitId ? existing.findIndex((item) => item.id === explicitId) : -1;
    const current = index >= 0 ? existing[index]! : null;

    const title = input.title !== undefined
      ? parseTitle(input.title)
      : current
        ? current.title
        : parseTitle(input.title);
    const requestedStatus = input.status as OpenTaskStatus | undefined;
    const status: OpenTaskStatus = requestedStatus ?? current?.status ?? "active";

    // Prevent stale updates from silently reopening or recreating a task that was already closed,
    // even if its closed task body was pruned beyond OPEN_TASKS_MAX_CLOSED.
    if (current && !isOpenStatus(current.status) && isOpenStatus(status) && !reopen) {
      throw new OpenTaskConflictError(
        `Task "${current.id}" is already ${current.status}. Pass reopen: true to reopen a closed task.`,
      );
    }
    if (!current && explicitId && Object.hasOwn(activeClosedIds, explicitId) && !reopen) {
      throw new OpenTaskConflictError(
        `Task "${explicitId}" was already closed. Pass reopen: true to reopen a closed task.`,
      );
    }

    const stamp = nextMonotonicTimestamp(nowMs, current?.updatedAt);

    let id = explicitId;
    if (!id) {
      for (let tries = 0; tries < 5; tries++) {
        const candidate = generateOpenTaskId(title);
        if (!existing.some((item) => item.id === candidate) && !Object.hasOwn(activeClosedIds, candidate)) {
          id = candidate;
          break;
        }
      }
      if (!id) id = `task-${randomBytes(8).toString("hex")}`;
    }

    const nextTask: OpenTask = {
      id,
      title,
      status,
      createdAt: current?.createdAt ?? stamp,
      updatedAt: stamp,
    };
    const lastVerified = parsedLastVerified !== undefined ? parsedLastVerified : current?.lastVerified;
    const nextStep = parsedNextStep !== undefined ? parsedNextStep : current?.nextStep;
    if (lastVerified) nextTask.lastVerified = lastVerified;
    if (nextStep) nextTask.nextStep = nextStep;

    const nextList = current
      ? existing.map((item, i) => (i === index ? nextTask : item))
      : [...existing, nextTask];

    const openCount = nextList.filter((item) => isOpenStatus(item.status)).length;
    if (openCount > OPEN_TASKS_MAX_OPEN) {
      throw new OpenTaskValidationError(
        `Too many open tasks (limit is ${OPEN_TASKS_MAX_OPEN}). Mark finished or obsolete tasks done or cancelled first.`,
      );
    }

    const nextClosedIds = buildNextClosedIds(activeClosedIds, nextList, nowMs);
    const pruned = pruneOldClosedTasks(nextList, { now: nowMs });
    await writeRawTasks(stateDir, safeSlug, pruned, nextClosedIds, maxFileBytes, safeInstance);
    return {
      task: nextTask,
      created: !current,
      tasks: pruned.filter((item) => isOpenStatus(item.status)),
    };
  });
}

/** Update an existing task's status (and optionally title, lastVerified, nextStep). Returns null if the task id doesn't exist. */
export async function patchOpenTask(
  stateDir: string,
  botSlug: string,
  id: unknown,
  patch: PatchOpenTaskInput,
  {
    now = () => Date.now(),
    maxFileBytes = OPEN_TASKS_MAX_FILE_BYTES,
    instanceId,
    verifyInstance,
  }: {
    now?: () => number;
    maxFileBytes?: number;
    instanceId?: string;
    verifyInstance?: () => boolean | Promise<boolean>;
  } = {},
): Promise<{ task: OpenTask; tasks: OpenTask[] } | null> {
  const safeSlug = safeOpenTasksBotSlug(botSlug);
  const safeInstance = instanceId !== undefined ? safeOpenTasksInstanceId(instanceId) : undefined;
  const safeId = safeOpenTaskId(id);
  if (!patch || typeof patch !== "object") throw new OpenTaskValidationError("Patch must be an object.");
  const hasAny = patch.status !== undefined || patch.title !== undefined || patch.lastVerified !== undefined || patch.nextStep !== undefined;
  if (!hasAny) throw new OpenTaskValidationError("Provide at least one field to update (status, title, lastVerified, or nextStep).");
  if (patch.status !== undefined && !isOpenTaskStatus(patch.status)) {
    throw new OpenTaskValidationError(`status must be one of: ${OPEN_TASK_STATUSES.join(", ")}.`);
  }
  const requestedStatus = patch.status as OpenTaskStatus | undefined;
  const reopen = parseReopen(patch.reopen);
  let expectedUpdatedAt: string | undefined;
  if (patch.expectedUpdatedAt !== undefined) {
    if (
      typeof patch.expectedUpdatedAt !== "string" ||
      !patch.expectedUpdatedAt.trim() ||
      Number.isNaN(Date.parse(patch.expectedUpdatedAt))
    ) {
      throw new OpenTaskValidationError("expectedUpdatedAt must be a valid timestamp string.");
    }
    expectedUpdatedAt = patch.expectedUpdatedAt;
  }
  const parsedTitle = patch.title !== undefined ? parseTitle(patch.title) : undefined;
  const parsedLastVerified = parseOptionalNote(patch.lastVerified, "lastVerified");
  const parsedNextStep = parseOptionalNote(patch.nextStep, "nextStep");

  return withFileLock(openTasksFile(stateDir, safeSlug, safeInstance), async () => {
    if (verifyInstance && !(await verifyInstance())) {
      throw new OpenTaskConflictError("This Bot was deleted or replaced; refusing to update open tasks.", "stale_task");
    }
    const read = await readRawTasks(stateDir, safeSlug, { maxFileBytes, strict: true, instanceId: safeInstance });
    if (read.kind === "unreadable") {
      throw new OpenTaskStorageError(`${read.reason} Refusing to overwrite open tasks.`);
    }
    const nowMs = now();
    const existing = read.tasks;
    const activeClosedIds = pruneClosedIds(read.closedIds, { now: nowMs });
    const index = existing.findIndex((item) => item.id === safeId);
    if (index === -1) {
      if (Object.hasOwn(activeClosedIds, safeId) && !reopen) {
        throw new OpenTaskConflictError(
          `Task "${safeId}" was already closed. Pass reopen: true to reopen a closed task.`,
        );
      }
      return null;
    }
    const current = existing[index]!;
    if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) {
      throw new OpenTaskConflictError(
        `Task "${current.id}" was updated more recently. Refresh and try again.`,
        "stale_task",
      );
    }
    const status: OpenTaskStatus = requestedStatus ?? current.status;

    if (!isOpenStatus(current.status) && isOpenStatus(status) && !reopen) {
      throw new OpenTaskConflictError(
        `Task "${current.id}" is already ${current.status}. Pass reopen: true to reopen a closed task.`,
      );
    }

    const nextTask: OpenTask = {
      id: current.id,
      title: parsedTitle ?? current.title,
      status,
      createdAt: current.createdAt,
      updatedAt: nextMonotonicTimestamp(nowMs, current.updatedAt),
    };
    const lastVerified = parsedLastVerified !== undefined ? parsedLastVerified : current.lastVerified;
    const nextStep = parsedNextStep !== undefined ? parsedNextStep : current.nextStep;
    if (lastVerified) nextTask.lastVerified = lastVerified;
    if (nextStep) nextTask.nextStep = nextStep;

    const nextList = existing.map((item, i) => (i === index ? nextTask : item));
    const openCount = nextList.filter((item) => isOpenStatus(item.status)).length;
    if (openCount > OPEN_TASKS_MAX_OPEN) {
      throw new OpenTaskValidationError(
        `Too many open tasks (limit is ${OPEN_TASKS_MAX_OPEN}). Mark finished or obsolete tasks done or cancelled first.`,
      );
    }

    const nextClosedIds = buildNextClosedIds(activeClosedIds, nextList, nowMs);
    const pruned = pruneOldClosedTasks(nextList, { now: nowMs });
    await writeRawTasks(stateDir, safeSlug, pruned, nextClosedIds, maxFileBytes, safeInstance);
    return {
      task: nextTask,
      tasks: pruned.filter((item) => isOpenStatus(item.status)),
    };
  });
}

/** Convenience helper to transition a single task's status. Returns null if not found. */
export async function updateOpenTaskStatus(
  stateDir: string,
  botSlug: string,
  id: unknown,
  status: OpenTaskStatus,
  options?: { now?: () => number; reopen?: boolean; expectedUpdatedAt?: string; instanceId?: string },
): Promise<OpenTask | null> {
  const result = await patchOpenTask(
    stateDir,
    botSlug,
    id,
    { status, reopen: options?.reopen, expectedUpdatedAt: options?.expectedUpdatedAt },
    options,
  );
  return result?.task ?? null;
}
