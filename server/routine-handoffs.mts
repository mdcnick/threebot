// Routine Bot handoffs: a gateway-owned ledger of structured requests one Bot's routine sends to
// another Bot, grouped by (originating Bot, routine, item key, recipient Bot).
//
// An hourly routine runs in a fresh session each time, so on its own it can't tell that it already
// asked another Bot the same question an hour ago. Every `t3_thread_send` starts a model turn in
// the recipient, and because each run succeeds on its own, the repetition is invisible. The ledger
// remembers, per group, what was asked last, what the answer was, and which evidence revision last
// woke the recipient. The sender then skips an unchanged ask (`wake_if_changed`) or logs a
// record-only update without waking anyone (`record_only`), and the Routines screen shows all of it.
//
// Two revisions are kept apart on purpose: `lastWokeRev` is the evidence the recipient was actually
// woken for (T3 accepted the message), `lastRecordedRev` is the evidence of the last record-only
// update. Only the first decides whether a wake is "unchanged"; a recorded update never stands in for
// a wake the recipient never got.
//
// A wake is a two-step operation: a `pendingDelivery` (a fresh random T3 command id, the request id,
// the target and the exact text) is saved before the message is dispatched, and the outcome is
// committed after. A retry of an unconfirmed wake for the same evidence re-sends that exact payload
// with that command id, so T3 (which keeps one receipt per command id) can't deliver it twice; a new
// wake always gets a new id. The ledger keeps headroom so the commit after a delivery always fits.
//
// One JSON file (`<dir>/ledger.json`) inside the gateway's open-tasks state directory, which is
// already kept outside BOTS_ROOT and every adopted Bot folder. Writes are atomic (exclusive temp
// file + rename) and serialized per file; a send is also serialized per group across the delivery.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import { redactSecrets } from "../shared/secret-text.mts";
import { withFileLock } from "./file-lock.mts";

export const HANDOFF_MODES = ["wake_if_changed", "record_only", "force_wake"] as const;
export type HandoffMode = (typeof HANDOFF_MODES)[number];
export const HANDOFF_EVENT_KINDS = ["woke", "skipped_unchanged", "record_only", "answered", "failed"] as const;
export type HandoffEventKind = (typeof HANDOFF_EVENT_KINDS)[number];
export const HANDOFF_ROLES = ["sender", "recipient", "all"] as const;
export type HandoffRole = (typeof HANDOFF_ROLES)[number];
export type DeliveryFailure = "refused" | "unconfirmed";

/** Limits: small enough that the whole ledger stays a few hundred KB, big enough for a real request. */
export const HANDOFF_LIMITS = {
  key: 120,
  evidenceRev: 128,
  message: 3000,
  changeSummary: 400,
  answer: 2000,
  routineTitle: 160,
  botName: 80,
  /** Characters of a request or answer an event keeps for the timeline. */
  eventText: 240,
  /** Characters of a delivered message (request plus context). */
  deliveredText: 12_000,
  /** Groups kept in total; the least recently updated go first. */
  maxGroups: 300,
  /** Events kept per group, newest last (a ring). */
  maxEvents: 40,
  /** Events a group keeps when the ledger must make room. */
  compactEvents: 5,
  maxFileBytes: 4 * 1024 * 1024,
} as const;

const BOT_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/u;
/** T3's own routine id shape (as routine-progress.mts). */
const ROUTINE_ID = /^[\w:%.-]{1,600}$/u;
const KEY = /^[A-Za-z0-9][A-Za-z0-9._:/#@+-]{0,119}$/u;
const EVIDENCE_REV = /^[A-Za-z0-9][A-Za-z0-9._:/+=@#-]{0,127}$/u;
const HANDOFF_ID = /^h_[a-f0-9]{20}$/u;
const REQUEST_ID = /^r_[a-f0-9]{16}$/u;
const COMMAND_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const ENVIRONMENT_ID = /^[\w:.-]{1,256}$/u;
const INSTANCE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
/** Control characters other than tab and newline. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
/** Anything that could start a new line or hide in one: every control character and the Unicode separators. */
const LINE_BREAKING = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/gu;
const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

export type HandoffEvent = {
  at: string;
  kind: HandoffEventKind;
  evidenceRev?: string;
  /** The wake a `woke`, `failed` or `answered` event belongs to. */
  requestId?: string;
  /** Why a `failed` event wasn't delivered. */
  reason?: DeliveryFailure;
  /** A short preview: the request, the update or the answer. */
  text?: string;
  changeSummary?: string;
};

export type HandoffCounts = Record<HandoffEventKind, number>;

/** A wake saved before it is dispatched; its command id is reused until T3 confirms or refuses it. */
export type PendingDelivery = {
  commandId: string;
  requestId: string;
  evidenceRev: string;
  threadId: string;
  environmentId: string;
  /** The exact text dispatched, so a retry sends the same payload. */
  text: string;
  message: string;
  changeSummary?: string;
  createdAt: string;
  attempts: number;
};

export type HandoffGroup = {
  id: string;
  originBotSlug: string;
  recipientBotSlug: string;
  /** Lifecycle ids of the two Bots when the group was made: a deleted and recreated slug never inherits it. */
  originInstance?: string;
  recipientInstance?: string;
  routineId: string;
  routineTitle?: string;
  /** The machine the routine was verified on (its owner's). */
  routineEnvironmentId?: string;
  key: string;
  /** The last request that woke the recipient: what, when, which evidence, and its request id. */
  lastAsked?: string;
  lastAskedAt?: string;
  lastWokeRev?: string;
  lastWokeAt?: string;
  latestRequestId?: string;
  /** The last record-only update (it didn't wake the recipient). */
  lastRecorded?: string;
  lastRecordedAt?: string;
  lastRecordedRev?: string;
  /** The recipient's last recorded answer, when, and which request and evidence it answered. */
  lastAnswer?: string;
  lastAnsweredAt?: string;
  answeredRequestId?: string;
  answeredEvidenceRev?: string;
  /** The newest evidence revision either woken for or recorded; for display only. */
  lastEvidenceRev?: string;
  lastChangeSummary?: string;
  lastUpdatedAt: string;
  /** Why the last wake attempt wasn't delivered, until a later one is. */
  lastFailure?: { at: string; evidenceRev: string; reason: DeliveryFailure };
  pendingDelivery?: PendingDelivery;
  counts: HandoffCounts;
  events: HandoffEvent[];
  createdAt: string;
};

type LedgerFile = { version: 1; groups: HandoffGroup[] };

export class HandoffValidationError extends Error {
  readonly status = 400 as const;
  constructor(message: string) {
    super(message);
    this.name = "HandoffValidationError";
  }
}

export class HandoffNotFoundError extends Error {
  readonly status = 404 as const;
  constructor(message: string) {
    super(message);
    this.name = "HandoffNotFoundError";
  }
}

// ---------- validation ----------

/** Extra checks on caller text: `knownSecret` is the gateway's check for saved Vault secrets. */
export type TextGuard = { knownSecret?: (text: string) => boolean };

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string") throw new HandoffValidationError(`${label} is required.`);
  return value;
}

export function safeHandoffBotSlug(value: unknown, label = "Bot slug"): string {
  if (typeof value !== "string" || !BOT_SLUG.test(value)) throw new HandoffValidationError(`Invalid ${label}.`);
  return value;
}

export function safeHandoffRoutineId(value: unknown): string {
  if (typeof value !== "string" || !ROUTINE_ID.test(value)) {
    throw new HandoffValidationError("routineId must be the routine's id from list_scheduled_tasks.");
  }
  return value;
}

export function safeHandoffKey(value: unknown, guard: TextGuard = {}): string {
  const raw = requireString(value, "key").trim();
  if (!KEY.test(raw)) {
    throw new HandoffValidationError(`key must be 1–${HANDOFF_LIMITS.key} characters: letters, digits and . _ : / # @ + - (for example "invoice-1042" or "pr/418").`);
  }
  assertNoSecret(raw, "key", guard);
  return raw;
}

export function safeEvidenceRev(value: unknown, guard: TextGuard = {}): string {
  const raw = requireString(value, "evidenceRev").trim();
  if (!EVIDENCE_REV.test(raw)) {
    throw new HandoffValidationError(`evidenceRev must be 1–${HANDOFF_LIMITS.evidenceRev} characters (a hash, version, ISO time or id): letters, digits and . _ : / + = @ # -.`);
  }
  assertNoSecret(raw, "evidenceRev", guard);
  return raw;
}

export function safeHandoffId(value: unknown): string {
  if (typeof value !== "string" || !HANDOFF_ID.test(value.trim())) throw new HandoffValidationError("Invalid handoffId.");
  return value.trim();
}

export function safeRequestId(value: unknown): string {
  if (typeof value !== "string" || !REQUEST_ID.test(value.trim())) throw new HandoffValidationError("Invalid requestId: pass the r_… id from the handoff message.");
  return value.trim();
}

export function safeHandoffMode(value: unknown): HandoffMode {
  if (value === undefined || value === null || value === "") return "wake_if_changed";
  if (typeof value === "string" && (HANDOFF_MODES as readonly string[]).includes(value)) return value as HandoffMode;
  throw new HandoffValidationError(`mode must be one of ${HANDOFF_MODES.join(", ")}.`);
}

export function safeHandoffRole(value: unknown): HandoffRole {
  if (value === undefined || value === null || value === "") return "all";
  if (typeof value === "string" && (HANDOFF_ROLES as readonly string[]).includes(value)) return value as HandoffRole;
  throw new HandoffValidationError(`role must be one of ${HANDOFF_ROLES.join(", ")}.`);
}

function assertNoSecret(value: string, label: string, guard: TextGuard): void {
  if (redactSecrets(value).redacted || guard.knownSecret?.(value)) {
    throw new HandoffValidationError(`${label} looks like it contains a password, key or token. Keep secrets in the Vault, never in a handoff.`);
  }
}

/** Plain text: no control characters besides newlines and tabs, trimmed, bounded, never a secret. */
export function safeHandoffText(
  value: unknown,
  label: string,
  max: number,
  { multiline = true, required = true, guard = {} }: { multiline?: boolean; required?: boolean; guard?: TextGuard } = {},
): string {
  if (value === undefined || value === null) {
    if (required) throw new HandoffValidationError(`${label} is required.`);
    return "";
  }
  if (typeof value !== "string") throw new HandoffValidationError(`${label} must be a string.`);
  if (CONTROL.test(value)) throw new HandoffValidationError(`${label} contains a control character. Send plain text only.`);
  let text = value.replace(/\r\n?/gu, "\n");
  text = multiline ? text.replace(/[ \t]+\n/gu, "\n").replace(/\n{3,}/gu, "\n\n").trim() : text.replace(/\s+/gu, " ").trim();
  if (required && !text) throw new HandoffValidationError(`${label} is required.`);
  if (text.length > max) throw new HandoffValidationError(`${label} is ${text.length} characters; the limit is ${max}. Keep it concise.`);
  assertNoSecret(text, label, guard);
  return text;
}

/**
 * Text from elsewhere (a Bot's name from its folder, a routine title from T3) on one line: every
 * control character and line separator becomes a space, so it can never start a forged line.
 */
export function inlineText(value: string, max: number): string {
  const flat = value.replace(LINE_BREAKING, " ").replace(/\s+/gu, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** The stable id of a group: the same four parts always name the same group. */
export function handoffGroupId(originBotSlug: string, routineId: string, key: string, recipientBotSlug: string): string {
  const digest = createHash("sha256").update(JSON.stringify([originBotSlug, routineId, key, recipientBotSlug])).digest("hex");
  return `h_${digest.slice(0, 20)}`;
}

const newRequestId = () => `r_${randomBytes(8).toString("hex")}`;

function preview(text: string, max: number = HANDOFF_LIMITS.eventText): string {
  return inlineText(text, max);
}

function emptyCounts(): HandoffCounts {
  return { woke: 0, skipped_unchanged: 0, record_only: 0, answered: 0, failed: 0 };
}

// ---------- stored-shape checks (lenient reads: a malformed group is dropped, never trusted) ----------

const isIso = (value: unknown): value is string => typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));
const optionalText = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.length <= max && !CONTROL.test(value) ? value : undefined;
const isRev = (value: unknown): value is string => typeof value === "string" && EVIDENCE_REV.test(value);
const isRequestId = (value: unknown): value is string => typeof value === "string" && REQUEST_ID.test(value);
const isReason = (value: unknown): value is DeliveryFailure => value === "refused" || value === "unconfirmed";

function cleanPending(raw: unknown): PendingDelivery | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const p = raw as Record<string, unknown>;
  if (typeof p.commandId !== "string" || !COMMAND_ID.test(p.commandId) || !isRequestId(p.requestId) || !isRev(p.evidenceRev)) return undefined;
  if (typeof p.threadId !== "string" || !ENVIRONMENT_ID.test(p.threadId) || typeof p.environmentId !== "string" || !ENVIRONMENT_ID.test(p.environmentId)) return undefined;
  const text = optionalText(p.text, HANDOFF_LIMITS.deliveredText);
  const message = optionalText(p.message, HANDOFF_LIMITS.message);
  if (!text || !message || !isIso(p.createdAt)) return undefined;
  const attempts = typeof p.attempts === "number" && Number.isSafeInteger(p.attempts) && p.attempts >= 0 ? p.attempts : 0;
  const pending: PendingDelivery = { commandId: p.commandId, requestId: p.requestId, evidenceRev: p.evidenceRev, threadId: p.threadId, environmentId: p.environmentId, text, message, createdAt: p.createdAt, attempts };
  const change = optionalText(p.changeSummary, HANDOFF_LIMITS.changeSummary);
  if (change) pending.changeSummary = change;
  return pending;
}

function cleanStoredGroup(raw: unknown): HandoffGroup | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const g = raw as Record<string, unknown>;
  if (typeof g.id !== "string" || !HANDOFF_ID.test(g.id)) return null;
  if (typeof g.originBotSlug !== "string" || !BOT_SLUG.test(g.originBotSlug)) return null;
  if (typeof g.recipientBotSlug !== "string" || !BOT_SLUG.test(g.recipientBotSlug)) return null;
  if (typeof g.routineId !== "string" || !ROUTINE_ID.test(g.routineId)) return null;
  if (typeof g.key !== "string" || !KEY.test(g.key)) return null;
  if (g.id !== handoffGroupId(g.originBotSlug, g.routineId, g.key, g.recipientBotSlug)) return null;
  if (!isIso(g.createdAt) || !isIso(g.lastUpdatedAt)) return null;
  const counts = emptyCounts();
  if (g.counts && typeof g.counts === "object") {
    for (const kind of HANDOFF_EVENT_KINDS) {
      const n = (g.counts as Record<string, unknown>)[kind];
      if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) counts[kind] = n;
    }
  }
  const events: HandoffEvent[] = [];
  if (Array.isArray(g.events)) {
    for (const item of g.events.slice(-HANDOFF_LIMITS.maxEvents)) {
      if (!item || typeof item !== "object") continue;
      const e = item as Record<string, unknown>;
      if (!isIso(e.at) || typeof e.kind !== "string" || !(HANDOFF_EVENT_KINDS as readonly string[]).includes(e.kind)) continue;
      const event: HandoffEvent = { at: e.at, kind: e.kind as HandoffEventKind };
      if (isRev(e.evidenceRev)) event.evidenceRev = e.evidenceRev;
      if (isRequestId(e.requestId)) event.requestId = e.requestId;
      if (isReason(e.reason)) event.reason = e.reason;
      const text = optionalText(e.text, HANDOFF_LIMITS.eventText);
      if (text) event.text = text;
      const change = optionalText(e.changeSummary, HANDOFF_LIMITS.changeSummary);
      if (change) event.changeSummary = change;
      events.push(event);
    }
  }
  const group: HandoffGroup = {
    id: g.id,
    originBotSlug: g.originBotSlug,
    recipientBotSlug: g.recipientBotSlug,
    routineId: g.routineId,
    key: g.key,
    lastUpdatedAt: g.lastUpdatedAt,
    createdAt: g.createdAt,
    counts,
    events,
  };
  if (typeof g.originInstance === "string" && INSTANCE.test(g.originInstance)) group.originInstance = g.originInstance;
  if (typeof g.recipientInstance === "string" && INSTANCE.test(g.recipientInstance)) group.recipientInstance = g.recipientInstance;
  if (typeof g.routineEnvironmentId === "string" && ENVIRONMENT_ID.test(g.routineEnvironmentId)) group.routineEnvironmentId = g.routineEnvironmentId;
  const title = optionalText(g.routineTitle, HANDOFF_LIMITS.routineTitle);
  if (title) group.routineTitle = inlineText(title, HANDOFF_LIMITS.routineTitle);
  const texts: [keyof HandoffGroup, number][] = [
    ["lastAsked", HANDOFF_LIMITS.message],
    ["lastRecorded", HANDOFF_LIMITS.message],
    ["lastAnswer", HANDOFF_LIMITS.answer],
    ["lastChangeSummary", HANDOFF_LIMITS.changeSummary],
  ];
  for (const [field, max] of texts) {
    const value = optionalText(g[field], max);
    if (value !== undefined) (group as Record<string, unknown>)[field] = value;
  }
  for (const field of ["lastAskedAt", "lastRecordedAt", "lastAnsweredAt", "lastWokeAt"] as const) {
    if (isIso(g[field])) group[field] = g[field] as string;
  }
  for (const field of ["lastWokeRev", "lastRecordedRev", "lastEvidenceRev", "answeredEvidenceRev"] as const) {
    if (isRev(g[field])) group[field] = g[field] as string;
  }
  for (const field of ["latestRequestId", "answeredRequestId"] as const) {
    if (isRequestId(g[field])) group[field] = g[field] as string;
  }
  const failure = g.lastFailure as Record<string, unknown> | undefined;
  if (failure && isIso(failure.at) && isRev(failure.evidenceRev) && isReason(failure.reason)) {
    group.lastFailure = { at: failure.at, evidenceRev: failure.evidenceRev, reason: failure.reason };
  }
  const pending = cleanPending(g.pendingDelivery);
  if (pending) group.pendingDelivery = pending;
  return group;
}

/**
 * A group as it may leave the gateway: no lifecycle ids, no command id or dispatched text, and no
 * request id of a wake that isn't confirmed: only a recipient that got the message knows it, and it
 * is what lets that recipient answer (see replyRoutineHandoff).
 */
export function publicHandoff(group: HandoffGroup) {
  const { originInstance: _o, recipientInstance: _r, pendingDelivery, events, ...rest } = group;
  return {
    ...rest,
    events: events.map(({ requestId, ...event }) => (event.kind === "failed" ? event : { ...event, ...(requestId ? { requestId } : {}) })),
    ...(pendingDelivery ? { pendingDelivery: { evidenceRev: pendingDelivery.evidenceRev, createdAt: pendingDelivery.createdAt, attempts: pendingDelivery.attempts } } : {}),
  };
}
export type PublicHandoff = ReturnType<typeof publicHandoff>;

// ---------- the store ----------

export type HandoffStore = ReturnType<typeof createRoutineHandoffStore>;

/**
 * The ledger file under `dir`. `dir` must be gateway-owned (see gateway.mts): never inside
 * BOTS_ROOT or a Bot's folder, where a Bot could rewrite its own history.
 */
export function createRoutineHandoffStore({
  dir,
  now = () => Date.now(),
  log = (_line: string) => {},
  onChange = () => {},
  maxFileBytes = HANDOFF_LIMITS.maxFileBytes,
  maxGroups = HANDOFF_LIMITS.maxGroups,
}: {
  dir: string;
  now?: () => number;
  log?: (line: string) => void;
  /** Called after every write, so the app can refresh what it shows. */
  onChange?: () => void;
  maxFileBytes?: number;
  maxGroups?: number;
}) {
  const resolvedDir = path.resolve(dir);
  const file = path.join(resolvedDir, "ledger.json");
  /** Room kept free before a dispatch, so committing its outcome never runs out of space. */
  const headroom = Math.min(64 * 1024, Math.floor(maxFileBytes / 8));

  /** Monotonic ISO times, so two events in the same millisecond still sort in the order they happened. */
  let lastStamp = 0;
  function stamp(): string {
    const at = Math.max(now(), lastStamp + 1);
    lastStamp = at;
    return new Date(at).toISOString();
  }

  async function readRaw(): Promise<{ kind: "ok" | "missing"; groups: HandoffGroup[] } | { kind: "unreadable"; reason: string }> {
    const dirStat = await fs.lstat(resolvedDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!dirStat) return { kind: "missing", groups: [] };
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error("The routine handoffs folder isn't a regular directory.");
    let fh: fs.FileHandle;
    try {
      if (NOFOLLOW === 0) {
        const stat = await fs.lstat(file);
        if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("The routine handoffs ledger isn't a regular file.");
      }
      fh = await fs.open(file, fsConstants.O_RDONLY | NOFOLLOW);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { kind: "missing", groups: [] };
      if (code === "ELOOP") throw new Error("The routine handoffs ledger isn't a regular file.");
      throw error;
    }
    let text: string;
    try {
      const stat = await fh.stat();
      if (!stat.isFile()) throw new Error("The routine handoffs ledger isn't a regular file.");
      if (stat.size > maxFileBytes) return { kind: "unreadable", reason: "too large" };
      text = await fh.readFile("utf8");
    } finally {
      await fh.close().catch(() => {});
    }
    if (Buffer.byteLength(text, "utf8") > maxFileBytes) return { kind: "unreadable", reason: "too large" };
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return { kind: "unreadable", reason: "invalid JSON" }; }
    const obj = parsed as Partial<LedgerFile> | null;
    if (!obj || typeof obj !== "object" || obj.version !== 1 || !Array.isArray(obj.groups)) return { kind: "unreadable", reason: "unrecognized structure" };
    const seen = new Set<string>();
    const groups: HandoffGroup[] = [];
    for (const raw of obj.groups) {
      const group = cleanStoredGroup(raw);
      if (!group || seen.has(group.id)) continue;
      seen.add(group.id);
      groups.push(group);
    }
    return { kind: "ok", groups };
  }

  const serialize = (groups: HandoffGroup[]) => `${JSON.stringify({ version: 1, groups } satisfies LedgerFile)}\n`;
  const byteSize = (groups: HandoffGroup[]) => Buffer.byteLength(serialize(groups), "utf8");
  const age = (group: HandoffGroup) => Date.parse(group.lastUpdatedAt);

  /**
   * Make the groups fit `budget` bytes: trim the timelines of the least recently updated groups first
   * (revisions, the last request and answer, and pending deliveries are never touched), then drop the
   * least recently updated groups that have no delivery in flight. `keep` is never dropped. With
   * `lastResort` (committing a delivery's outcome) timelines may then shrink to their newest event.
   */
  function fit(groups: HandoffGroup[], keep: ReadonlySet<string>, budget: number, lastResort = false): HandoffGroup[] {
    let kept = [...groups].sort((a, b) => age(b) - age(a));
    const evictable = () => kept.filter((group) => !keep.has(group.id) && !group.pendingDelivery).sort((a, b) => age(a) - age(b));
    while (kept.length > maxGroups) {
      const oldest = evictable()[0];
      if (!oldest) break;
      kept = kept.filter((group) => group !== oldest);
    }
    let size = byteSize(kept);
    while (size > budget) {
      const long = [...kept].filter((group) => group.events.length > HANDOFF_LIMITS.compactEvents).sort((a, b) => age(a) - age(b))[0];
      if (long) {
        kept = kept.map((group) => (group === long ? { ...group, events: group.events.slice(-HANDOFF_LIMITS.compactEvents) } : group));
      } else {
        const oldest = evictable()[0];
        const trimmable = lastResort ? [...kept].filter((group) => group.events.length > 1).sort((a, b) => age(a) - age(b))[0] : undefined;
        if (oldest) kept = kept.filter((group) => group !== oldest);
        else if (trimmable) kept = kept.map((group) => (group === trimmable ? { ...group, events: group.events.slice(-1) } : group));
        else throw new Error("The routine handoffs ledger is full.");
      }
      size = byteSize(kept);
    }
    return kept;
  }

  async function writeRaw(groups: HandoffGroup[]): Promise<void> {
    const text = serialize(groups);
    if (Buffer.byteLength(text, "utf8") > maxFileBytes) throw new Error("The routine handoffs ledger is full.");
    await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 });
    const dirStat = await fs.lstat(resolvedDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error("The routine handoffs folder isn't a regular directory.");
    const target = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (target && (target.isSymbolicLink() || !target.isFile())) throw new Error("The routine handoffs ledger isn't a regular file.");
    const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      const fh = await fs.open(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW, 0o600);
      try {
        await fh.writeFile(text, "utf8");
        await fh.sync().catch(() => {});
      } finally {
        await fh.close().catch(() => {});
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

  /** Every group (lenient: a missing, corrupt or oversized ledger reads as empty). */
  async function all(): Promise<HandoffGroup[]> {
    const read = await readRaw();
    return read.kind === "unreadable" ? [] : read.groups;
  }

  /**
   * Read-modify-write under the ledger's lock. A corrupt ledger is moved aside (never silently
   * overwritten). `reserve` keeps headroom free: every write except committing a delivery's outcome
   * passes it, so only those commits may use the whole budget (and trim timelines to their newest
   * event as a last resort), and a delivery that reached T3 can always be recorded.
   */
  async function mutate<T>(
    change: (groups: HandoffGroup[]) => { groups: HandoffGroup[]; result: T; keep?: string[] } | null,
    { reserve = false }: { reserve?: boolean } = {},
  ): Promise<T | null> {
    const result = await withFileLock(file, async () => {
      const read = await readRaw();
      let groups: HandoffGroup[] = [];
      if (read.kind === "unreadable") {
        const aside = `${file}.corrupt-${Date.now()}`;
        await fs.rename(file, aside).catch(() => {});
        log(`routine-handoffs: the ledger was unreadable (${read.reason}); moved it aside and started a new one`);
      } else {
        groups = read.groups;
      }
      const next = change(groups);
      if (!next) return { changed: false as const, value: null };
      await writeRaw(fit(next.groups, new Set(next.keep ?? []), reserve ? maxFileBytes - headroom : maxFileBytes, !reserve));
      return { changed: true as const, value: next.result };
    });
    if (result.changed) {
      try { onChange(); } catch { /* a listener never breaks a write */ }
    }
    return result.value;
  }

  /** One group's decision and delivery run one at a time, so two runs can't both wake for the same evidence. */
  function withGroupLock<T>(groupId: string, work: () => Promise<T>): Promise<T> {
    return withFileLock(`${file}#${groupId}`, work);
  }

  function pushEvent(group: HandoffGroup, event: HandoffEvent): void {
    group.events = [...group.events, event].slice(-HANDOFF_LIMITS.maxEvents);
    group.counts = { ...group.counts, [event.kind]: (group.counts[event.kind] ?? 0) + 1 };
    group.lastUpdatedAt = event.at;
  }

  /** Remove every group a Bot is part of (it was deleted). Returns how many were removed. */
  async function forgetBot(slug: string): Promise<number> {
    const safe = safeHandoffBotSlug(slug);
    const removed = await mutate((groups) => {
      const kept = groups.filter((group) => group.originBotSlug !== safe && group.recipientBotSlug !== safe);
      return kept.length === groups.length ? null : { groups: kept, result: groups.length - kept.length };
    });
    return removed ?? 0;
  }

  return { file, dir: resolvedDir, all, mutate, withGroupLock, pushEvent, stamp, forgetBot };
}

// ---------- operations ----------

/** A Bot as a handoff sees it: who it is, and which incarnation of the slug. */
export type HandoffBot = { slug: string; name: string; instance?: string };

/** Whether a stored group still belongs to the Bots that hold these slugs now. */
export function groupMatchesBots(group: HandoffGroup, origin: HandoffBot | null | undefined, recipient: HandoffBot | null | undefined): boolean {
  if (!origin || !recipient) return false;
  if (group.originInstance && origin.instance && group.originInstance !== origin.instance) return false;
  if (group.recipientInstance && recipient.instance && group.recipientInstance !== recipient.instance) return false;
  return true;
}

export type DeliveryOutcome = { state: "sent" } | { state: DeliveryFailure; error?: string };

export type SendHandoffInput = {
  routineId: unknown;
  routineTitle?: unknown;
  routineEnvironmentId?: string;
  key: unknown;
  evidenceRev: unknown;
  message: unknown;
  changeSummary?: unknown;
  mode?: unknown;
};

export type SendHandoffResult =
  | { action: "recorded"; woke: false; repeated?: boolean; handoff: HandoffGroup }
  | { action: "skipped_unchanged"; woke: false; lastAsked: string | null; lastAskedAt: string | null; lastAnswer: string | null; lastAnsweredAt: string | null; handoff: HandoffGroup }
  | { action: "woke"; woke: true; requestId: string; retried: boolean; priorContextIncluded: boolean; handoff: HandoffGroup }
  | { action: "not_delivered"; woke: false; reason: DeliveryFailure; requestId: string; handoff: HandoffGroup };

/** Where the recipient's main conversation is, for this delivery. */
export type DeliveryTarget = { threadId: string; environmentId: string };

function newGroup(id: string, origin: HandoffBot, recipient: HandoffBot, routineId: string, key: string, at: string): HandoffGroup {
  return {
    id,
    originBotSlug: origin.slug,
    recipientBotSlug: recipient.slug,
    ...(origin.instance ? { originInstance: origin.instance } : {}),
    ...(recipient.instance ? { recipientInstance: recipient.instance } : {}),
    routineId,
    key,
    lastUpdatedAt: at,
    counts: emptyCounts(),
    events: [],
    createdAt: at,
  };
}

const formatAt = (iso: string) => iso.replace(/\.\d{3}Z$/u, "Z").replace("T", " ");
/** Quoted on one line: a caller's text can never start a line of the envelope. */
const quoted = (text: string, max: number) => JSON.stringify(preview(text, max));

/**
 * The message a woken recipient reads. The request is a block quote (every line starts with "> "),
 * and everything else is one-line, sanitized metadata inside `[Routine handoff]` … `[/Routine handoff]`,
 * so neither the request, a Bot's name nor a routine title can forge a line of the envelope.
 */
export function buildHandoffMessage({
  origin,
  routineId,
  routineTitle,
  key,
  evidenceRev,
  changeSummary,
  message,
  previous,
  handoffId,
  requestId,
}: {
  origin: HandoffBot;
  routineId: string;
  routineTitle?: string;
  key: string;
  evidenceRev: string;
  changeSummary?: string;
  message: string;
  previous: HandoffGroup | null;
  handoffId: string;
  requestId: string;
}): string {
  const name = inlineText(origin.name, HANDOFF_LIMITS.botName) || origin.slug;
  const routine = routineTitle ? `${quoted(routineTitle, HANDOFF_LIMITS.routineTitle)} (${routineId})` : routineId;
  const lines = [
    `From ${name}: routine handoff about item ${key}.`,
    "",
    ...message.split("\n").map((line) => (line ? `> ${line}` : ">")),
    "",
    "[Routine handoff]",
    `- From: ${name} (${origin.slug}) · routine ${routine} · key ${key}`,
    `- Request: ${requestId} · evidence ${evidenceRev}${previous?.lastWokeRev && previous.lastWokeRev !== evidenceRev ? ` (last woke you for ${previous.lastWokeRev})` : ""}`,
  ];
  if (previous?.lastAsked && previous.lastAskedAt) lines.push(`- Asked last time (${formatAt(previous.lastAskedAt)}): ${quoted(previous.lastAsked, 400)}`);
  else lines.push("- Asked last time: nothing (first request for this item).");
  if (previous?.lastRecorded && previous.lastRecordedAt && (!previous.lastAskedAt || previous.lastRecordedAt > previous.lastAskedAt)) {
    lines.push(`- Recorded since, without waking you (${formatAt(previous.lastRecordedAt)}${previous.lastRecordedRev ? `, evidence ${previous.lastRecordedRev}` : ""}): ${quoted(previous.lastRecorded, 300)}`);
  }
  if (previous?.lastAnswer && previous.lastAnsweredAt) lines.push(`- Your previous answer (${formatAt(previous.lastAnsweredAt)}${previous.answeredRequestId ? `, to ${previous.answeredRequestId}` : ""}): ${quoted(previous.lastAnswer, 400)}`);
  else if (previous?.lastAsked) lines.push("- Your previous answer: none recorded.");
  lines.push(`- What changed: ${changeSummary ? quoted(changeSummary, HANDOFF_LIMITS.changeSummary) : previous ? "not stated." : "new request."}`);
  lines.push(`- Answer: when you've handled it, call routine_handoff_reply with your main threadId, handoffId "${handoffId}" and requestId "${requestId}", and a one-line answer, so later runs read it instead of asking again.`);
  lines.push("[/Routine handoff]");
  return lines.join("\n");
}

export type SendOptions = TextGuard & {
  /**
   * Both Bots are still the incarnations checked (not deleted or replaced). Synchronous, because it is
   * also checked inside the ledger's lock just before every write: a Bot deleted meanwhile has had its
   * groups forgotten, and they must never be written back (a pending wake would never be evicted).
   */
  stillCurrent?: () => boolean;
  /**
   * The recipient can still be woken at this target: both Bots still run here, and the recipient's
   * conversation and machine are unchanged (a Bot can move without a new incarnation). Checked after
   * every wait, before the pending wake is saved and again right before dispatch.
   */
  stillDeliverable?: () => Promise<boolean>;
};

/**
 * Send (or record, or skip) one routine handoff. `deliver` posts the text to `target` with the given
 * command id and reports whether T3 accepted it. The pending wake is saved before dispatch; only an
 * accepted delivery records the new evidence as woken, so a failed or unconfirmed one is retried.
 */
export async function sendRoutineHandoff(
  store: HandoffStore,
  { origin, recipient, target }: { origin: HandoffBot; recipient: HandoffBot; target: DeliveryTarget },
  input: SendHandoffInput,
  deliver: (text: string, commandId: string) => Promise<DeliveryOutcome>,
  options: SendOptions = {},
): Promise<SendHandoffResult> {
  const guard: TextGuard = { knownSecret: options.knownSecret };
  const originSlug = safeHandoffBotSlug(origin.slug, "sender");
  const recipientSlug = safeHandoffBotSlug(recipient.slug, "recipient");
  if (originSlug === recipientSlug) throw new HandoffValidationError("A Bot can't hand off to itself. Name another Bot in toBot.");
  const routineId = safeHandoffRoutineId(input.routineId);
  const key = safeHandoffKey(input.key, guard);
  const evidenceRev = safeEvidenceRev(input.evidenceRev, guard);
  const mode = safeHandoffMode(input.mode);
  const message = safeHandoffText(input.message, "message", HANDOFF_LIMITS.message, { guard });
  const changeSummary = safeHandoffText(input.changeSummary, "changeSummary", HANDOFF_LIMITS.changeSummary, { multiline: false, required: false, guard }) || undefined;
  const rawTitle = safeHandoffText(input.routineTitle, "routineTitle", 4 * HANDOFF_LIMITS.routineTitle, { multiline: false, required: false, guard });
  const routineTitle = rawTitle ? inlineText(rawTitle, HANDOFF_LIMITS.routineTitle) : undefined;
  if (!ENVIRONMENT_ID.test(target.threadId) || !ENVIRONMENT_ID.test(target.environmentId)) throw new HandoffValidationError("The recipient has no conversation to deliver to.");
  const id = handoffGroupId(originSlug, routineId, key, recipientSlug);
  const current = () => options.stillCurrent?.() ?? true;
  const deliverable = async () => (options.stillDeliverable ? options.stillDeliverable().catch(() => false) : true);
  const moved = () => new HandoffNotFoundError("The other Bot moved to another machine or conversation while this was being sent. Nothing was sent; send again.");

  return store.withGroupLock(id, async () => {
    const stored = (await store.all()).find((group) => group.id === id) ?? null;
    // A group left by an earlier Bot with one of these slugs is not this pair's history.
    const existing = stored && groupMatchesBots(stored, origin, recipient) ? stored : null;
    const start = () => {
      const at = store.stamp();
      const group = existing ? structuredClone(existing) : newGroup(id, origin, recipient, routineId, key, at);
      if (!existing) {
        // A replaced Bot's leftovers don't carry over.
        if (origin.instance) group.originInstance = origin.instance;
        if (recipient.instance) group.recipientInstance = recipient.instance;
      }
      if (routineTitle) group.routineTitle = routineTitle;
      if (input.routineEnvironmentId) group.routineEnvironmentId = input.routineEnvironmentId;
      return { group, at };
    };
    // Every write but a delivery's outcome keeps headroom free (see the store's `mutate`).
    const save = async (group: HandoffGroup, { commit = false } = {}) => {
      // A Bot deleted meanwhile had its groups forgotten: never write them back for the old incarnation.
      // Checked again under the ledger's lock, where a deletion can't slip in between check and write.
      if (!current()) return group;
      await store.mutate(
        (groups) => (current() ? { groups: [...groups.filter((entry) => entry.id !== id), group], result: true, keep: [id] } : null),
        { reserve: !commit },
      );
      return group;
    };

    if (mode === "record_only") {
      const { group, at } = start();
      const repeated = group.lastRecordedRev === evidenceRev;
      group.lastRecorded = message;
      group.lastRecordedAt = at;
      group.lastRecordedRev = evidenceRev;
      group.lastEvidenceRev = evidenceRev;
      if (changeSummary) group.lastChangeSummary = changeSummary;
      store.pushEvent(group, { at, kind: "record_only", evidenceRev, text: preview(message), ...(changeSummary ? { changeSummary } : {}) });
      return { action: "recorded", woke: false, ...(repeated ? { repeated } : {}), handoff: await save(group) };
    }

    const sameTarget = (pending: PendingDelivery) => pending.threadId === target.threadId && pending.environmentId === target.environmentId;
    const retry = existing?.pendingDelivery && existing.pendingDelivery.evidenceRev === evidenceRev && sameTarget(existing.pendingDelivery)
      ? existing.pendingDelivery
      : null;

    // Unchanged means: the recipient was already woken for this evidence, and nothing for it is still unconfirmed.
    if (mode === "wake_if_changed" && !retry && existing?.lastWokeRev === evidenceRev) {
      const { group, at } = start();
      store.pushEvent(group, { at, kind: "skipped_unchanged", evidenceRev, ...(changeSummary ? { changeSummary } : {}) });
      const handoff = await save(group);
      return {
        action: "skipped_unchanged",
        woke: false,
        lastAsked: handoff.lastAsked ?? null,
        lastAskedAt: handoff.lastAskedAt ?? null,
        lastAnswer: handoff.lastAnswer ?? null,
        lastAnsweredAt: handoff.lastAnsweredAt ?? null,
        handoff,
      };
    }

    // The wake: reuse the unconfirmed one for this evidence (same command id, same payload), or start a new one.
    if (!current()) throw new HandoffNotFoundError("One of these Bots was just deleted or replaced. Nothing was sent.");
    if (!(await deliverable())) throw moved();
    const { group: before } = start();
    const pending: PendingDelivery = retry
      ? { ...retry, attempts: retry.attempts + 1 }
      : (() => {
        const requestId = newRequestId();
        const text = buildHandoffMessage({ origin, routineId, routineTitle: before.routineTitle, key, evidenceRev, changeSummary, message, previous: existing, handoffId: id, requestId });
        if (text.length > HANDOFF_LIMITS.deliveredText) throw new HandoffValidationError("This handoff is too long to deliver. Shorten the message.");
        return { commandId: randomUUID(), requestId, evidenceRev, threadId: target.threadId, environmentId: target.environmentId, text, message, ...(changeSummary ? { changeSummary } : {}), createdAt: store.stamp(), attempts: 1 };
      })();
    before.pendingDelivery = pending;
    // Saved with headroom kept free, so the outcome below always fits.
    await save(before);
    if (!current()) throw new HandoffNotFoundError("One of these Bots was just deleted or replaced. Nothing was sent.");
    if (!(await deliverable())) {
      // Never dispatched: a new wake is withdrawn; a retried one stays as it was.
      if (retry) before.pendingDelivery = retry;
      else delete before.pendingDelivery;
      await save(before);
      throw moved();
    }

    let outcome: DeliveryOutcome;
    try {
      outcome = await deliver(pending.text, pending.commandId);
    } catch (error) {
      outcome = { state: "unconfirmed", error: error instanceof Error ? error.message : String(error) };
    }
    const at = store.stamp();
    const group = before;
    if (outcome.state === "sent") {
      group.lastAsked = pending.message;
      group.lastAskedAt = at;
      group.lastWokeRev = pending.evidenceRev;
      group.lastWokeAt = at;
      group.latestRequestId = pending.requestId;
      group.lastEvidenceRev = pending.evidenceRev;
      if (pending.changeSummary) group.lastChangeSummary = pending.changeSummary;
      else delete group.lastChangeSummary;
      delete group.pendingDelivery;
      delete group.lastFailure;
      store.pushEvent(group, { at, kind: "woke", evidenceRev: pending.evidenceRev, requestId: pending.requestId, text: preview(pending.message), ...(pending.changeSummary ? { changeSummary: pending.changeSummary } : {}) });
      return { action: "woke", woke: true, requestId: pending.requestId, retried: Boolean(retry), priorContextIncluded: Boolean(existing?.lastAsked || existing?.lastAnswer || existing?.lastRecorded), handoff: await save(group, { commit: true }) };
    }
    // Not delivered: the woken revision stays what it was. A refusal is final for this command id (a
    // later send starts a new one); an unconfirmed send keeps its pending wake so a retry reuses it.
    if (outcome.state === "refused") delete group.pendingDelivery;
    group.lastFailure = { at, evidenceRev: pending.evidenceRev, reason: outcome.state };
    store.pushEvent(group, { at, kind: "failed", evidenceRev: pending.evidenceRev, requestId: pending.requestId, reason: outcome.state });
    return { action: "not_delivered", woke: false, reason: outcome.state, requestId: pending.requestId, handoff: await save(group, { commit: true }) };
  });
}

export type ReplyHandoffInput = {
  handoffId?: unknown;
  fromBot?: unknown;
  routineId?: unknown;
  key?: unknown;
  requestId?: unknown;
  answer: unknown;
  evidenceRev?: unknown;
};

/**
 * Record the recipient's answer to one wake (`requestId`, by default the latest). Only the group's
 * recipient may answer: anyone else (the sender included) gets the same "not found" as for a group
 * that doesn't exist, so ids can't be probed. A record-only update has no request and can't be answered.
 * A late answer to an older request is kept in the timeline but never covers the latest one.
 *
 * An answer to the unconfirmed wake's request id proves T3 delivered it (the id is only in the
 * delivered message, never in any list): the wake is recorded as woken and answered in one write, so
 * a lost receipt can't leave the handoff waiting for an answer T3 will never re-deliver.
 */
export async function replyRoutineHandoff(
  store: HandoffStore,
  recipient: HandoffBot,
  input: ReplyHandoffInput,
  resolveSender: (fromBot: string) => HandoffBot | null,
  isLive: (group: HandoffGroup) => boolean = () => true,
  guard: TextGuard = {},
): Promise<HandoffGroup> {
  const recipientSlug = safeHandoffBotSlug(recipient.slug, "recipient");
  const answer = safeHandoffText(input.answer, "answer", HANDOFF_LIMITS.answer, { guard });
  const requestId = input.requestId === undefined || input.requestId === null || input.requestId === "" ? null : safeRequestId(input.requestId);
  const claimedRev = input.evidenceRev === undefined || input.evidenceRev === null || input.evidenceRev === "" ? null : safeEvidenceRev(input.evidenceRev, guard);
  let id: string;
  if (input.handoffId !== undefined && input.handoffId !== null && input.handoffId !== "") {
    id = safeHandoffId(input.handoffId);
  } else {
    if (typeof input.fromBot !== "string" || !input.fromBot.trim()) throw new HandoffValidationError("Pass handoffId, or fromBot with routineId and key.");
    const sender = resolveSender(input.fromBot.trim());
    if (!sender) throw new HandoffNotFoundError(`No Bot named "${preview(input.fromBot, 60)}".`);
    id = handoffGroupId(sender.slug, safeHandoffRoutineId(input.routineId), safeHandoffKey(input.key, guard), recipientSlug);
  }
  return store.withGroupLock(id, async () => {
    let failure: Error | null = null;
    const updated = await store.mutate((groups) => {
      const found = groups.find((group) => group.id === id);
      if (!found || found.recipientBotSlug !== recipientSlug || !isLive(found)) return null;
      if (found.recipientInstance && recipient.instance && found.recipientInstance !== recipient.instance) return null;
      const group = structuredClone(found);
      const at = store.stamp();
      const pending = group.pendingDelivery;
      if (requestId && pending && pending.requestId === requestId) {
        group.lastAsked = pending.message;
        group.lastAskedAt = at;
        group.lastWokeRev = pending.evidenceRev;
        group.lastWokeAt = at;
        group.latestRequestId = pending.requestId;
        group.lastEvidenceRev = pending.evidenceRev;
        if (pending.changeSummary) group.lastChangeSummary = pending.changeSummary;
        else delete group.lastChangeSummary;
        delete group.pendingDelivery;
        delete group.lastFailure;
        store.pushEvent(group, { at, kind: "woke", evidenceRev: pending.evidenceRev, requestId: pending.requestId, text: preview(pending.message), ...(pending.changeSummary ? { changeSummary: pending.changeSummary } : {}) });
      }
      const target = requestId ?? group.latestRequestId;
      if (!target) {
        failure = new HandoffNotFoundError("Nothing to answer: no request in this handoff has woken you (record-only updates need no answer).");
        return null;
      }
      const answeredRev = target === group.latestRequestId
        ? group.lastWokeRev
        : group.events.find((event) => event.kind === "woke" && event.requestId === target)?.evidenceRev;
      if (!answeredRev) {
        failure = new HandoffNotFoundError("That requestId isn't one of this handoff's recent requests. Use the requestId from the message.");
        return null;
      }
      if (claimedRev && claimedRev !== answeredRev) {
        failure = new HandoffValidationError(`Request ${target} was about evidence ${answeredRev}, not ${claimedRev}.`);
        return null;
      }
      // A late answer to an older request never makes the latest one look answered.
      const supersededByLatest = target !== group.latestRequestId && group.answeredRequestId === group.latestRequestId;
      if (!supersededByLatest) {
        group.lastAnswer = answer;
        group.lastAnsweredAt = at;
        group.answeredRequestId = target;
        group.answeredEvidenceRev = answeredRev;
      }
      store.pushEvent(group, { at, kind: "answered", evidenceRev: answeredRev, requestId: target, text: preview(answer) });
      return { groups: [...groups.filter((entry) => entry.id !== id), group], result: group, keep: [id] };
    }, { reserve: true });
    if (failure) throw failure;
    if (!updated) throw new HandoffNotFoundError("No handoff sent to you matches that. Check routine_handoff_list with role \"recipient\".");
    return updated;
  });
}

export type ListHandoffsFilter = { role?: unknown; routineId?: unknown; key?: unknown };

/** Groups involving `botSlug` (as sender, recipient or either), newest first. */
export async function listRoutineHandoffs(
  store: HandoffStore,
  botSlug: string,
  filter: ListHandoffsFilter,
  isLive: (group: HandoffGroup) => boolean = () => true,
): Promise<HandoffGroup[]> {
  const slug = safeHandoffBotSlug(botSlug);
  const role = safeHandoffRole(filter.role);
  const routineId = filter.routineId === undefined || filter.routineId === null || filter.routineId === "" ? null : safeHandoffRoutineId(filter.routineId);
  const key = filter.key === undefined || filter.key === null || filter.key === "" ? null : safeHandoffKey(filter.key);
  return (await store.all())
    .filter((group) =>
      (role === "sender" ? group.originBotSlug === slug : role === "recipient" ? group.recipientBotSlug === slug : group.originBotSlug === slug || group.recipientBotSlug === slug)
      && (!routineId || group.routineId === routineId)
      && (!key || group.key === key)
      && isLive(group))
    .sort((a, b) => Date.parse(b.lastUpdatedAt) - Date.parse(a.lastUpdatedAt));
}

/** Groups for one routine (any sender), newest first. */
export async function routineHandoffsFor(store: HandoffStore, routineId: string, isLive: (group: HandoffGroup) => boolean = () => true): Promise<HandoffGroup[]> {
  const id = safeHandoffRoutineId(routineId);
  return (await store.all())
    .filter((group) => group.routineId === id && isLive(group))
    .sort((a, b) => Date.parse(b.lastUpdatedAt) - Date.parse(a.lastUpdatedAt));
}
