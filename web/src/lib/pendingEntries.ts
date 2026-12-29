// Which requests in a thread still wait for an answer. Kept apart from the cards that show them
// (components/RunControls.tsx): the sidebar counts these from the first paint, without the cards' code.
import { askedHere, cardState } from "./t3Cards";
import { buildEntries, type Entry } from "./transcript";
import { isUserFacingPendingRuntimeRequest, requestStatus, secretStatus } from "./runtimeRequests";
import { shellPendingRequestIds } from "./workOverview";
import { threadTarget } from "./t3";
import type { Bot, RuntimeRequest, ThreadShell, TurnItem } from "./types";

export type PendingThreadEntry =
  | Extract<Entry, { kind: "approval" }>
  | Extract<Entry, { kind: "question" }>
  | Extract<Entry, { kind: "secret" }>
  | Extract<Entry, { kind: "card" }>;

/** Canonical pending identifier for a rendered pending entry. */
export function pendingEntryRequestId(entry: PendingThreadEntry): string {
  if (entry.kind === "secret" || entry.kind === "card") return entry.item.id;
  return entry.request?.id ?? (typeof entry.item.requestId === "string" && entry.item.requestId ? entry.item.requestId : entry.item.id);
}

/**
 * The rows a waiting card can come from or depend on: requests, anything else that names a request (it claims
 * that request's record), and an Antigravity command, whose text its approval shows. The rest of a long
 * transcript doesn't change the answer, and this runs again on every streamed frame.
 */
const mattersToPending = (item: TurnItem) => (typeof item.type === "string" && item.type.endsWith("_request"))
  || (typeof item.requestId === "string" && item.requestId !== "")
  || (item.type === "command_execution" && item.nativeItemRef?.driver === "antigravity");

/** All currently pending interactive request entries for a thread, deduplicated in chronological order. */
export function pendingThreadEntries(
  items: readonly TurnItem[],
  requests: Record<string, RuntimeRequest>,
  bot: Bot,
  threadId: string,
): PendingThreadEntry[] {
  const targetThreadId = threadTarget(threadId).threadId;
  const entries = buildEntries(items.filter(mattersToPending), {
    bot,
    botsByThread: new Map(),
    tasks: [],
    requests,
    threadId: targetThreadId,
  });
  const pending: PendingThreadEntry[] = [];
  const seenKeys = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "secret") {
      if ((entry.item.threadId && !askedHere(entry.item, targetThreadId)) || secretStatus(entry.item) !== "pending") continue;
      const key = `secret:${entry.item.id}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      pending.push(entry);
      continue;
    }
    if (entry.kind === "card") {
      if (cardState(entry.item, askedHere(entry.item, targetThreadId)).kind !== "pending") continue;
      const key = `card:${entry.item.id}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      pending.push(entry);
      continue;
    }
    if (entry.kind === "approval" || entry.kind === "question") {
      if ((entry.item.threadId && !askedHere(entry.item, targetThreadId)) || requestStatus(entry.item, entry.request) !== "pending") continue;
      const canonicalId = entry.request?.id ?? (typeof entry.item.requestId === "string" && entry.item.requestId ? entry.item.requestId : entry.item.id);
      const key = `${entry.kind}:${canonicalId}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      pending.push(entry);
    }
  }
  return pending.sort((a, b) => (a.item.ordinal ?? 0) - (b.item.ordinal ?? 0) || a.id.localeCompare(b.id));
}

type PendingProjectionLike = { items: Record<string, TurnItem>; requests: Record<string, RuntimeRequest> };
const pendingEntriesCache = new WeakMap<Record<string, TurnItem>, WeakMap<Record<string, RuntimeRequest>, Map<string, PendingThreadEntry[]>>>();

/** Memoized pending entry extraction per `(items, requests, threadId)` so unrelated store updates don't rebuild the transcript. */
export function pendingThreadEntriesFor(data: PendingProjectionLike | undefined, bot: Bot, threadId: string): PendingThreadEntry[] {
  if (!data) return [];
  let byRequests = pendingEntriesCache.get(data.items);
  if (!byRequests) {
    byRequests = new WeakMap();
    pendingEntriesCache.set(data.items, byRequests);
  }
  let byThread = byRequests.get(data.requests);
  if (!byThread) {
    byThread = new Map();
    byRequests.set(data.requests, byThread);
  }
  const cacheKey = `${bot.slug}:${threadId}`;
  const cached = byThread.get(cacheKey);
  if (cached) return cached;
  const computed = pendingThreadEntries(Object.values(data.items), data.requests, bot, threadId);
  byThread.set(cacheKey, computed);
  return computed;
}

/** Reconcile all known pending user-facing IDs across shell, loaded runtime requests, and rendered entries. */
export function reconcilePendingRequestIds(
  shell: ThreadShell | undefined,
  data: (PendingProjectionLike & { loaded?: boolean; stale?: boolean }) | undefined,
  entries: readonly PendingThreadEntry[],
): Set<string> {
  const renderedIds = new Set<string>();
  const renderedItemRequestIds = new Set<string>();
  const ids = new Set<string>();
  for (const entry of entries) {
    const id = pendingEntryRequestId(entry);
    renderedIds.add(id);
    ids.add(id);
    if (entry.kind === "approval" || entry.kind === "question") {
      if (typeof entry.item.requestId === "string" && entry.item.requestId) renderedItemRequestIds.add(entry.item.requestId);
    }
  }
  const alreadyCovered = (id: string) => renderedIds.has(id) || renderedItemRequestIds.has(id);
  const requests = data?.loaded && !data.stale ? data.requests : undefined;
  if (requests) {
    for (const req of Object.values(requests)) {
      if (isUserFacingPendingRuntimeRequest(req) && req.id && !alreadyCovered(req.id)) ids.add(req.id);
    }
  }
  for (const id of shellPendingRequestIds(shell)) {
    // If loaded projection authoritatively resolved this runtime request, do not double-count it.
    if (requests && id in requests && !isUserFacingPendingRuntimeRequest(requests[id])) continue;
    if (!alreadyCovered(id)) ids.add(id);
  }
  return ids;
}
