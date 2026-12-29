import config from "../../../shared/avatar-config.json";
import type { MessageKey } from "../../../shared/i18n/types.mts";
import type { Bot, Subagent, ThreadShell, TurnItem } from "./types";

export type ThreadTarget =
  | { kind: "local"; threadId: string }
  | { kind: "remote"; threadId: string; environmentId: string; label: string };

/** T3 follows the real shell snapshot with a project-only one; its empty thread list is not the roster. */
export function isProjectEnrichment(item: { resolvedRepositoryIdentityRoots?: unknown; snapshot: { threads: unknown[]; archivedThreads?: unknown[] } }) {
  return item.resolvedRepositoryIdentityRoots !== undefined && !item.snapshot.threads.length && !item.snapshot.archivedThreads?.length;
}

export function sameTaskBot(a: Bot, b: Bot) {
  return a.slug === b.slug && a.mainThreadId === b.mainThreadId && a.name === b.name && a.shape === b.shape && a.color === b.color && a.material === b.material && a.avatarImage === b.avatarImage && a.avatarPetdex === b.avatarPetdex;
}

/** A run's ordinal, from the projection's runs or the T3 run id ("…:ordinal:N"). */
export function runOrdinal(runId: unknown, runs: Record<string, { ordinal?: number }> = {}): number | null {
  if (typeof runId !== "string") return null;
  const known = runs[runId]?.ordinal;
  if (typeof known === "number") return known;
  const parsed = /:ordinal:(\d+)$/.exec(runId)?.[1];
  return parsed ? Number(parsed) : null;
}

/**
 * The oldest run a partially loaded thread holds rows for, or null when the whole history is loaded.
 * Records from older runs (subagents, plans) belong to rows not loaded yet and must not show at the end.
 */
export function loadedRunFloor(
  items: readonly TurnItem[],
  runs: Record<string, { ordinal?: number }>,
  partial: boolean,
  excludeIds?: readonly string[] | ReadonlySet<string>,
): number | null {
  if (!partial) return null;
  const excluded = excludeIds ? (excludeIds instanceof Set ? excludeIds : new Set(excludeIds)) : null;
  let floor: number | null = null;
  for (const item of items) {
    if (excluded?.has(item.id)) continue;
    const ordinal = runOrdinal(item.runId, runs);
    if (ordinal !== null && (floor === null || ordinal < floor)) floor = ordinal;
  }
  return floor;
}

const taskItems = new WeakMap<object, TurnItem>();
/** Some native/delegated tasks have a projection record without a visible turn item. */
/**
 * Records without a row are placed where they started, after the last row that started before them, not at the end.
 * runFloor: in a partly loaded thread, records from older runs, or that started before the oldest loaded row, are left out.
 */
export function supplementSubagents(
  items: TurnItem[],
  agents: unknown[],
  threadId: string,
  runFloor: number | null = null,
  excludeIds?: readonly string[] | ReadonlySet<string>,
): TurnItem[] {
  if (!agents.length) return items;
  const excluded = excludeIds ? (excludeIds instanceof Set ? excludeIds : new Set(excludeIds)) : null;
  const represented = new Set(items.filter(item => item.type === "subagent").map(item => item.subagentId));
  // Usually every record has its row. The rows' times are only read and sorted for one that doesn't.
  let placed: { timeline: (readonly [number, number])[]; last: number } | undefined;
  const placement = () => placed ??= {
    timeline: items.flatMap(item => {
      if (excluded?.has(item.id)) return [];
      const at = Date.parse(item.startedAt ?? "");
      return Number.isFinite(at) ? [[at, item.ordinal] as const] : [];
    }).sort((a, b) => a[0] - b[0] || a[1] - b[1]),
    last: items.reduce((last, item) => Math.max(last, item.ordinal), 0),
  };
  const additions: TurnItem[] = [];
  for (const value of agents) {
    const agent = record(value);
    if (!agent || typeof agent.id !== "string" || typeof agent.status !== "string" || represented.has(agent.id) || !value || typeof value !== "object") continue;
    if (runFloor !== null && (runOrdinal(agent.runId) ?? Infinity) < runFloor) continue;
    const at = Date.parse(typeof agent.startedAt === "string" ? agent.startedAt : "");
    const { timeline, last } = placement();
    let ordinal = last + additions.length + 1;
    if (Number.isFinite(at) && timeline.length) {
      let before: number | null = null;
      for (const [time, rowOrdinal] of timeline) if (time <= at) before = rowOrdinal; else break;
      if (before === null && runFloor !== null) continue;
      ordinal = (before ?? timeline[0][1] - 1) + 0.5 + additions.length / 1000;
    }
    let item = taskItems.get(value);
    if (!item || item.ordinal !== ordinal) {
      item = { ...agent, id: `subagent-record:${agent.id}`, subagentId: agent.id, threadId, runId: typeof agent.runId === "string" ? agent.runId : null, ordinal, status: agent.status, parked: agent.parked === true ? true : undefined, title: typeof agent.title === "string" ? agent.title : null, type: "subagent", startedAt: typeof agent.startedAt === "string" ? agent.startedAt : null, completedAt: typeof agent.completedAt === "string" ? agent.completedAt : null, updatedAt: typeof agent.updatedAt === "string" ? agent.updatedAt : "", parentItemId: null };
      taskItems.set(value, item);
    }
    additions.push(item);
  }
  return additions.length ? [...items, ...additions] : items;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : null;
}

/** Remote delegates have no local childThreadId. Never open the parent in their place. */
export function subagentTarget(item: TurnItem): ThreadTarget | null {
  const remote = record(item.remoteChild);
  if (typeof remote?.threadId === "string" && typeof remote.environmentId === "string") {
    return { kind: "remote", threadId: remote.threadId, environmentId: remote.environmentId, label: typeof remote.label === "string" ? remote.label : "Another machine" };
  }
  return typeof item.childThreadId === "string" && item.childThreadId ? { kind: "local", threadId: item.childThreadId } : null;
}

export function threadLink(target: ThreadTarget) {
  return target.kind === "remote" ? `/api/thread-link?environmentId=${encodeURIComponent(target.environmentId)}&threadId=${encodeURIComponent(target.threadId)}` : `?thread=${encodeURIComponent(target.threadId)}`;
}

/** Display status for a subagent: parked `idle` subagents read as `"waiting"` without becoming live or cancellable. */
export function subagentDisplayStatus(status: string, parked?: boolean): string {
  return status === "idle" && parked === true ? "waiting" : status;
}

/** Display-label key for a status. */
export function subagentStatusKey(status: string): MessageKey {
  switch (status) {
    case "pending": case "preparing": case "queued": case "starting": case "running": return "common.working";
    case "waiting": return "common.waiting";
    case "completed": return "common.done";
    case "failed": return "common.failed";
    case "cancelled": return "common.cancelled";
    case "interrupted": return "common.stopped";
    case "rolled_back": return "threadFamily.statusRolledBack";
    case "idle": return "common.idle";
    default: return "threadFamily.statusUnknown";
  }
}

/** How many finished subagents Lineage shows before the disclosure. */
export const HISTORY_LIMIT = 3;

const HISTORY_STATUSES = new Set(["completed", "interrupted", "cancelled", "rolled_back"]);

/**
 * Terminal history is only these four states. Everything else — active work, waiting,
 * failed, idle (parked or not) and any future status — stays in the always-visible group.
 */
export function isHistoryStatus(status: string): boolean {
  return HISTORY_STATUSES.has(status);
}

/** The record a row shows: a live update at least as new as the item replaces it, parked included. */
export function effectiveSubagentRecord(item: TurnItem, update?: Subagent | null): TurnItem {
  return update && update.updatedAt >= item.updatedAt ? { ...item, ...update, parked: update.parked === true } : item;
}

/** The status a row shows for an effective record against its child's shell (already card-overlaid). */
export function effectiveSubagentStatus(agent: Pick<TurnItem, "status" | "updatedAt"> | undefined, thread?: ThreadShell): string {
  return agentStatus({ thread, fallback: agent?.status, updatedAt: agent?.updatedAt });
}

/** Stable React/sort identity for a task, scoped to its parent so a real row and its supplemented record share one key. */
export function subagentTaskKey(parentThreadId: string, item: { subagentId?: unknown; id: string }): string {
  const id = typeof item.subagentId === "string" && item.subagentId ? item.subagentId : item.id;
  return `${parentThreadId}:${id}`;
}

export type SubagentOrderEntry = {
  key: string;
  status: string;
  startedAt?: string | null;
  completedAt?: string | null;
  updatedAt?: string | null;
  ordinal?: number;
};

const validTime = (value?: string | null): number | null => {
  if (typeof value !== "string") return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
};

const compareKey = (a: SubagentOrderEntry, b: SubagentOrderEntry) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

function compareActive(a: SubagentOrderEntry, b: SubagentOrderEntry): number {
  // Never updatedAt: a progress event must not reorder rows that have no valid start.
  const at = validTime(a.startedAt);
  const bt = validTime(b.startedAt);
  if (at !== null && bt !== null && at !== bt) return at - bt;
  if (at !== null && bt === null) return -1;
  if (at === null && bt !== null) return 1;
  const ao = typeof a.ordinal === "number" ? a.ordinal : Infinity;
  const bo = typeof b.ordinal === "number" ? b.ordinal : Infinity;
  if (ao !== bo) return ao - bo;
  return compareKey(a, b);
}

function compareHistory(a: SubagentOrderEntry, b: SubagentOrderEntry): number {
  const ac = validTime(a.completedAt);
  const bc = validTime(b.completedAt);
  if (ac !== null && bc !== null && ac !== bc) return bc - ac;
  if (ac !== null && bc === null) return -1;
  if (ac === null && bc !== null) return 1;
  const au = validTime(a.updatedAt);
  const bu = validTime(b.updatedAt);
  if (au !== null && bu !== null && au !== bu) return bu - au;
  if (au !== null && bu === null) return -1;
  if (au === null && bu !== null) return 1;
  return compareKey(a, b);
}

/**
 * Splits entries into always-visible work (by start, so progress never reorders rows)
 * and history (most recently finished first). Neither store array nor input is mutated.
 */
export function orderSubagentEntries<T extends SubagentOrderEntry>(entries: readonly T[]): { active: T[]; history: T[] } {
  const active: T[] = [];
  const history: T[] = [];
  for (const entry of entries) (isHistoryStatus(entry.status) ? history : active).push(entry);
  active.sort(compareActive);
  history.sort(compareHistory);
  return { active, history };
}

/** Native children can have an idle shell and no runs even after completion.
 * Use their subagent record, and never let an older family read undo an event. */
const ACTIVE = ["pending", "preparing", "queued", "starting", "running", "waiting"];

export function agentStatus({ thread, fallback, updatedAt }: { thread?: ThreadShell; fallback?: string; updatedAt?: string } = {}) {
  if (!thread) return fallback ?? "unknown";
  if (thread.pendingRuntimeRequest) return "waiting";
  const status = thread.activityRunStatus ?? thread.status;
  const newer = updatedAt && updatedAt > thread.updatedAt;
  if (newer && fallback) return fallback;
  if (["pending", "preparing", "queued", "starting", "running", "waiting", "failed", "cancelled", "interrupted", "rolled_back"].includes(status)) return status;
  const settled = thread.settledOverride === "settled" || (thread.settledOverride === undefined && thread.settledAt);
  // A settled child can be sent new work (Claude's SendMessage); its shell stays settled while it runs.
  const restarted = fallback && ACTIVE.includes(fallback) && updatedAt && thread.settledAt && updatedAt > thread.settledAt;
  if (settled && !restarted) return "completed";
  if (status === "idle" && fallback) return fallback;
  return status;
}

function canonicalShape(shape: string) {
  const alias = Object.entries(config.shapeAliases).find(([name]) => name === shape)?.[1];
  return alias ?? (config.shapes.includes(shape) || config.specialShapes.some(avatar => avatar.id === shape) ? shape : "blob");
}

/** Stable across ordering, refreshes, and surfaces; every child differs from its parent. */
export function variantShape(parent: string, id: string) {
  const shapes = config.shapes.filter((shape) => shape !== canonicalShape(parent));
  let hash = 0;
  for (const char of id) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return shapes[hash % shapes.length];
}

/** A conversation with the Bot itself, main or topic (topicsOf's keys), keeps the Bot's own look; whatever it starts gets a variant. */
export function threadIdentity(bot: Bot, threadId: string, threads: Record<string, ThreadShell>, topics: ReadonlySet<string> = new Set()): Pick<Bot, "name" | "shape" | "color" | "avatarImage" | "avatarPetdex" | "avatarAnimation" | "material"> {
  const ancestors: string[] = [];
  const seen = new Set<string>();
  let current: string | null = threadId;
  const own = (id: string) => id === bot.mainThreadId || topics.has(id);
  while (current && !own(current) && !seen.has(current)) {
    seen.add(current);
    ancestors.unshift(current);
    current = threads[current]?.lineage.parentThreadId ?? null;
  }
  let shape = bot.shape;
  for (const id of ancestors) shape = variantShape(shape, id);
  return { name: threadId === bot.mainThreadId ? bot.name : threads[threadId]?.title || "Subagent", shape, color: bot.color, material: bot.material, ...(own(threadId) && bot.avatarImage ? { avatarImage: bot.avatarImage } : {}), ...(own(threadId) && bot.avatarPetdex ? { avatarPetdex: bot.avatarPetdex } : {}), ...(own(threadId) && bot.avatarAnimation ? { avatarAnimation: bot.avatarAnimation } : {}) };
}

export function localAncestors(threadId: string, threads: Record<string, ThreadShell>) {
  const result: ThreadShell[] = [];
  const seen = new Set([threadId]);
  let id = threads[threadId]?.lineage.parentThreadId;
  while (id && !seen.has(id)) {
    seen.add(id);
    const parent = threads[id];
    if (!parent) break;
    result.unshift(parent);
    id = parent.lineage.parentThreadId;
  }
  return result;
}
