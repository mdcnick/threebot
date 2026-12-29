import { api } from "../lib/api";
import { queueOutboxMessage, flushOutbox, outboxSnapshot } from "../lib/outbox";
import { checkDestination, dispatchMessage } from "../lib/messageDelivery";
import { isRetryableStatus, UploadError, uploadFileWithProgress, type UploadTaskContext } from "../lib/uploadQueue";
import { revokeAssetHandles } from "../lib/assetCopies";
import { deleteThreadSnapshots } from "../lib/fileSnapshots";
import { isWorkflowStep, listedThreads } from "../lib/workflowSteps";
import { chatOnScreen, threadNeedsRead } from "../lib/notificationDots";
import { MOBILE_LAYOUT_QUERY } from "../lib/layout";
import { hasLocalDraft } from "../lib/chatDrafts";
import { canStartSideChat, isArchivedBot, isDrawingJob, isSideChat, sideChatsOf, sideChatTitle } from "../lib/sideChats";
import {
  dispatchThread, environmentHttp, environmentPrefix, environmentT3, t3, t3http, threadClient, threadKey,
  threadTarget, uuid, type StreamHandle,
} from "../lib/t3";
import { threadGroupsSetting } from "../lib/threadGroups";
import { createStreamHub } from "../lib/streamHub";
import { forgetRecords, readView, ROOM_VIEW_BYTES, writeView } from "../lib/threadCache";
import { agentStatus, isProjectEnrichment } from "../lib/threadFamily";
import { parseProviderUsageLimits } from "../../../shared/usage.mts";
import { setLiveThreads, shellWithCard } from "../lib/t3Cards";
import { createTurnItemBatcher } from "../lib/turnItemBatch";
import type { Bot, Machine, ModelSelection, ProjectShell, Run, RuntimeRequest, Subagent, ThreadShell, TurnItem } from "../lib/types";
import { get, set, storeShared, useApp, type Attachment, type ThreadData } from "./context";
import { botMainThreadKey, botReferenceKey, schedulePreviews } from "./botsSlice";
import { chatBelow, readNavigation } from "../lib/navigation";
import { linkedOnly } from "./authSlice";
import { toast } from "./uiSlice";
import { emptyThread, formatOutgoingMessageText, mainThreadIds, normalizeThreadMeta, projectionItemsWithRetained, scopedShell } from "./threadHelpers";
import {
  clearThreadPendingRequests, closeAnsweredNotifications, closeThreadNotices, completionNotification,
  notifyIfNeeded, notifyRuntimeRequestUpdated, reconcileThreadStreamClosed, requestNotificationPermission,
  seedShellPendingRequests, seedThreadPendingRequests, setLiveNotificationThreads, watchedView,
} from "./threadNotifications";
import {
  acceptHandoffRequest, answerFeedbackRequest, answerLinkRequest, answerQuestion, answerSecret,
  assetUrl, declineHandoffRequest, dismissQuestion, listFiles, readFile, respondRequest,
  t3ThreadHref, threadHandoffOptions, threadPeerLinks,
} from "./threadRequests";

export { t3http, environmentT3, environmentHttp, threadClient, threadKey, threadTarget, scopedShell };
export { watchedView, completionNotification, requestNotificationPermission };
export {
  respondRequest, answerQuestion, dismissQuestion, answerSecret,
  threadPeerLinks, answerLinkRequest, threadHandoffOptions, acceptHandoffRequest,
  declineHandoffRequest, answerFeedbackRequest, t3ThreadHref, assetUrl, listFiles, readFile,
};

let shellSub: StreamHandle | null = null;
// One shell stream per directly paired machine, shared by the sidebar, Work and every Bot view.
const shellStreams = createStreamHub<{ archive: number }>();
const remoteShellKey = (environmentId: string) => `shell:${environmentId}`;
const remoteShellLive = (environmentId: string | undefined) => !!environmentId && shellStreams.has(remoteShellKey(environmentId));
const remoteShellLeases = new Map<string, () => void>();

/** Whether a directly paired machine's shell stream is up right now, so its stored shells are current. */
export function remoteShellStreaming(environmentId: string) {
  const entry = shellStreams.get(remoteShellKey(environmentId));
  return !!entry && entry.handle.live();
}

/** Maintain live shell subscriptions for every online directly paired remote T3 environment. */
export function syncRemoteShells(machines: Machine[] | null | undefined) {
  const activeDirect = new Set(
    (machines ?? [])
      .filter((m) => !m.local && m.route === "direct" && m.status === "online")
      .map((m) => m.environmentId),
  );
  // Stop streams for environments that went offline, unpaired, or disappeared.
  for (const [envId, release] of remoteShellLeases) {
    if (activeDirect.has(envId)) continue;
    remoteShellLeases.delete(envId);
    release();
  }
  for (const envId of activeDirect) {
    if (remoteShellLeases.has(envId)) continue;
    const lease = shellStreams.retain(remoteShellKey(envId), {
      client: environmentT3(envId),
      data: { archive: 0 },
      open: (entry) => openRemoteShell(envId, entry.data),
      reconnected: () => {
        void readThreadGroupsSetting(envId);
        const pending = new Set(outboxSnapshot().map(entry => entry.threadId));
        for (const id of pending) if (threadTarget(id).environmentId === envId) void flushPendingOutbox(id);
      },
    });
    remoteShellLeases.set(envId, lease.release);
    void readThreadGroupsSetting(envId);
  }
}

function openRemoteShell(envId: string, state: { archive: number }): StreamHandle {
  const client = environmentT3(envId);
  const scopeKey = (id: string) => threadKey({ environmentId: envId, threadId: id });
  // Side chats are selected by parent and child ID directly, including avatar jobs.
  const scoped = (thread: ThreadShell) => isSideChat(thread) ? scopedShell(thread, envId) : { ...thread, environmentId: envId };
  // Archived threads stay Work's done rows. Read after a snapshot or a removal; a newer read wins.
  const readArchive = () => {
    const generation = ++state.archive;
    void client.call<{ threads: ThreadShell[] }>("orchestration.getArchivedShellSnapshot", {}).then(({ threads }) => {
      if (generation !== state.archive || !remoteShellLive(envId)) return;
      const archived = listedThreads(threads ?? []).filter((thread) => !isDrawingJob(thread)).map((thread) => [scopeKey(thread.id), scoped(thread)] as const);
      // A thread live in the shell wins over an archive read that raced its unarchive.
      set((s) => {
        const fresh = archived.filter(([key]) => !s.threads[key] || s.threads[key].archivedAt);
        return { archivedThreads: { ...s.archivedThreads, ...Object.fromEntries(fresh) }, threads: { ...s.threads, ...Object.fromEntries(fresh) } };
      });
    }).catch(() => {});
  };
  return client.stream("orchestration.subscribeShell", { omitIdleSubagents: true }, (it) => {
    if (it.kind === "snapshot") {
      const snap = it.snapshot;
      const projEntries = ((snap.projects ?? []) as ProjectShell[]).map((p) => [scopeKey(p.id), { ...p, environmentId: envId }] as const);
      if (isProjectEnrichment(it)) {
        set((s) => ({ projects: { ...s.projects, ...Object.fromEntries(projEntries) } }));
        return;
      }
      const archived = listedThreads((snap.archivedThreads ?? []) as ThreadShell[]).map((t) => [scopeKey(t.id), scoped(t)] as const);
      const threadEntries = listedThreads(snap.threads as ThreadShell[]).map((t) => [scopeKey(t.id), scoped(t)] as const);
      set((s) => {
        // Authoritative for this machine's listed threads, as this machine's own snapshot is for its own:
        // a thread gone while disconnected leaves; archived, family and Bot main threads stay.
        const main = mainThreadIds(s);
        const kept = Object.entries(s.threads).filter(([id, thread]) => threadTarget(id).environmentId !== envId || thread.archivedAt || storeShared.familyThreadIds.has(id) || main.has(id));
        return {
          projects: { ...s.projects, ...Object.fromEntries(projEntries) },
          archivedThreads: { ...s.archivedThreads, ...Object.fromEntries(archived) },
          threads: { ...Object.fromEntries(kept), ...Object.fromEntries(archived), ...Object.fromEntries(threadEntries) },
        };
      });
      readArchive();
    } else if (it.kind === "project.updated") {
      set((s) => ({ projects: { ...s.projects, [scopeKey(it.project.id)]: { ...it.project, environmentId: envId } } }));
    } else if (it.kind === "project.removed") {
      set((s) => {
        const projects = { ...s.projects };
        delete projects[scopeKey(it.projectId)];
        return { projects };
      });
    } else if (it.kind === "thread.updated") {
      if (isWorkflowStep(it.thread)) return;
      const key = scopeKey(it.thread.id);
      const thread = scoped(it.thread);
      if (it.location === "archive") {
        set((s) => ({ archivedThreads: { ...s.archivedThreads, [key]: thread }, threads: { ...s.threads, [key]: thread } }));
        return;
      }
      set((s) => {
        const archivedThreads = { ...s.archivedThreads };
        delete archivedThreads[key];
        return { archivedThreads, threads: { ...s.threads, [key]: thread } };
      });
    } else if (it.kind === "thread.removed") {
      const key = scopeKey(it.threadId);
      set((s) => {
        const threads = { ...s.threads };
        delete threads[key];
        const archivedThreads = { ...s.archivedThreads };
        delete archivedThreads[key];
        return { threads, archivedThreads };
      });
      readArchive();
    }
  });
}

/**
 * Labs → Thread groups on one machine (no id: this one). A T3 Code without `server.getSettings` answers
 * with its config's settings; one without the setting reads as off. An unreachable machine keeps its value.
 */
export async function readThreadGroupsSetting(environmentId?: string) {
  const client = environmentT3(environmentId);
  const settings = await client.call<unknown>("server.getSettings", {})
    .catch(() => client.call<{ settings?: unknown }>("server.getConfig", {}).then((config) => config?.settings ?? null))
    .catch(() => undefined);
  if (settings === undefined) return;
  const key = environmentId ?? "local", on = threadGroupsSetting(settings);
  if (get().threadGroups[key] !== on) set((s) => ({ threadGroups: { ...s.threadGroups, [key]: on } }));
}

export function subscribeShell() {
  shellSub?.cancel();
  shellSub = t3.stream("orchestration.subscribeShell", { omitIdleSubagents: true }, (it) => {
    if (it.kind === "snapshot") {
      const snap = it.snapshot;
      if (isProjectEnrichment(it)) {
        set((s) => ({ projects: { ...s.projects, ...Object.fromEntries(snap.projects.map((p: ProjectShell) => [p.id, p])) } }));
        return;
      }
      const listed = listedThreads(snap.threads as ThreadShell[]);
      set((s) => {
        const main = mainThreadIds(s);
        return {
          projects: { ...s.projects, ...Object.fromEntries(snap.projects.map((p: ProjectShell) => [p.id, p])) },
          // This machine's snapshot says nothing about another machine's threads: a live remote shell stream's stay.
          threads: { ...Object.fromEntries(Object.entries(s.threads).filter(([id]) => remoteShellLive(threadTarget(id).environmentId) || storeShared.familyThreadIds.has(id) || main.has(id))), ...s.archivedThreads, ...Object.fromEntries(listed.map((t) => [t.id, t])) },
        };
      });
      seedShellPendingRequests(listed);
      schedulePreviews();
      closeAnsweredNotifications();
    } else if (it.kind === "project.updated") {
      set((s) => ({ projects: { ...s.projects, [it.project.id]: it.project } }));
    } else if (it.kind === "project.removed") {
      set((s) => {
        const projects = { ...s.projects };
        delete projects[it.projectId];
        return { projects };
      });
    } else if (it.kind === "thread.updated") {
      if (isWorkflowStep(it.thread)) return;
      if (it.location === "archive") {
        clearThreadPendingRequests(it.thread.id);
        closeThreadNotices(it.thread.id);
        queueMicrotask(closeAnsweredNotifications);
        set((s) => ({ archivedThreads: { ...s.archivedThreads, [it.thread.id]: it.thread }, threads: { ...s.threads, [it.thread.id]: it.thread } }));
        return;
      }
      const prev = get().threads[it.thread.id];
      set((s) => { const archivedThreads = { ...s.archivedThreads }; delete archivedThreads[it.thread.id]; return { archivedThreads, threads: { ...s.threads, [it.thread.id]: it.thread } }; });
      schedulePreviews();
      notifyIfNeeded(prev, it.thread);
    } else if (it.kind === "thread.removed") {
      forgetThreadCopy([it.threadId]);
      clearThreadPendingRequests(it.threadId);
      closeThreadNotices(it.threadId);
      queueMicrotask(closeAnsweredNotifications);
      set((s) => {
        const threads = { ...s.threads };
        delete threads[it.threadId];
        storeShared.familyThreadIds.delete(it.threadId);
        const archivedThreads = { ...s.archivedThreads }; delete archivedThreads[it.threadId];
        return { threads, archivedThreads };
      });
    }
  });
}

// ---------- reactions and voice call log ----------
// A hover's prefetch and the click that follows ask once between them.
const metaLoads = new Map<string, Promise<void>>();
export function loadThreadMeta(threadId: string): Promise<void> {
  if (threadTarget(threadId).environmentId) return Promise.resolve();
  const loading = metaLoads.get(threadId);
  if (loading) return loading;
  const load = readThreadMeta(threadId).finally(() => metaLoads.delete(threadId));
  metaLoads.set(threadId, load);
  return load;
}

async function readThreadMeta(threadId: string) {
  const meta = await api.threadMeta(threadId).catch(() => null);
  if (meta) set((s) => ({ threadMeta: { ...s.threadMeta, [threadId]: normalizeThreadMeta(meta) } }));
}

export async function toggleReaction(threadId: string, itemId: string, emoji: string) {
  if (threadTarget(threadId).environmentId) throw new Error("Reactions are not available on this linked machine");
  const meta = await api.toggleReaction(threadId, itemId, emoji);
  set((s) => ({ threadMeta: { ...s.threadMeta, [threadId]: normalizeThreadMeta(meta) } }));
}

export async function recordVoiceCall(threadId: string, seconds: number) {
  if (seconds < 10) return;
  if (threadTarget(threadId).environmentId) return;
  const meta = await api.addVoiceCall(threadId, seconds);
  set((s) => ({ threadMeta: { ...s.threadMeta, [threadId]: normalizeThreadMeta(meta) } }));
}

// ---------- thread subscriptions & local copy ----------
// One transcript stream per conversation, however many views hold it, through the shared hub.
// `quiet`: only a prefetch holds it, so a failure is nobody's to hear about.
const threadSubs = createStreamHub<{ bounded: boolean; quiet?: boolean }>();
const threadSequences = new Map<string, number>();
const completeThreads = new Set<string>();
const snapshotGenerations = new Map<string, number>();
const streamGenerations = new Map<string, number>();

// Streaming sends a turn-item.updated per token. They wait in the 1-frame batcher, merged by item id,
// and land in one store update per animation frame. Anything else that touches a thread flushes first,
// so a run's end, a snapshot or a request is never applied before the deltas that preceded it.
const itemBatcher = createTurnItemBatcher<TurnItem>({
  onFlush(batch) {
    set((s) => {
      const threadData = { ...s.threadData };
      for (const [threadId, items] of batch) {
        const data = threadData[threadId] ?? emptyThread();
        threadData[threadId] = { ...data, items: { ...data.items, ...Object.fromEntries(items) } };
      }
      return { threadData };
    });
    for (const [threadId] of batch) scheduleCache(threadId);
  },
});

function queueItem(threadId: string, item: TurnItem) {
  itemBatcher.queue(threadId, item.id, item);
}

/** Apply every queued turn-item update in one store update. Exported for tests. */
export function flushThreadItems() {
  itemBatcher.flush();
}

function patchThread(threadId: string, fn: (d: ThreadData) => ThreadData) {
  flushThreadItems();
  set((s) => ({ threadData: { ...s.threadData, [threadId]: fn(s.threadData[threadId] ?? emptyThread()) } }));
  scheduleCache(threadId);
}

function openThreadStream(threadId: string, bounded = true): StreamHandle {
  const target = threadTarget(threadId);
  const stream = (streamGenerations.get(threadId) ?? 0) + 1;
  streamGenerations.set(threadId, stream);
  if (bounded) storeShared.roomThreads.delete(threadId); else storeShared.roomThreads.add(threadId);
  if (target.environmentId) storeShared.familyThreadIds.add(threadId);
  const afterSequence = bounded || completeThreads.has(threadId) ? threadSequences.get(threadId) : undefined;
  const handle = threadClient(threadId).stream("orchestration.subscribeThread", { threadId: target.threadId, ...(bounded ? { acceptBoundedSnapshot: true, acceptCompactTurnItems: true } : {}), ...(afterSequence !== undefined ? { afterSequence } : {}), ...(!target.environmentId && get().runtimeFeatures.threadResumeCompletionMarker ? { requestCompletionMarker: true } : {}) }, (it) => {
    if (streamGenerations.get(threadId) !== stream) return;
    if (it.kind === "snapshot") {
      flushThreadItems();
      const p = it.projection;
      if (p.thread) p.thread = scopedShell(p.thread, target.environmentId);
      if (p.thread) set((s) => ({ threads: { ...s.threads, [p.thread.id]: { ...s.threads[p.thread.id], ...p.thread } } }));
      const { items, offWindowItemIds } = projectionItemsWithRetained(p);
      patchThread(threadId, () => ({
        items,
        runs: Object.fromEntries((p.runs ?? []).map((r: Run) => [r.id, r])),
        requests: Object.fromEntries((p.runtimeRequests ?? []).map((r: RuntimeRequest) => [r.id, r])),
        subagents: Object.fromEntries((p.subagents ?? []).map((agent: Subagent) => [agent.id, agent])),
        loaded: true,
        loadError: false,
        stale: false,
        streamClosed: false,
        historyCursor: it.hasMoreHistory ? it.historyCursor ?? null : null,
        hasMoreHistory: it.hasMoreHistory === true && typeof it.historyCursor === "string",
        ...(offWindowItemIds.length ? { offWindowItemIds } : {}),
      }));
      if (typeof it.snapshotSequence === "number") threadSequences.set(threadId, it.snapshotSequence);
      snapshotGenerations.set(threadId, (snapshotGenerations.get(threadId) ?? 0) + 1);
      if (it.hasMoreHistory === true) completeThreads.delete(threadId); else completeThreads.add(threadId);
      seedThreadPendingRequests(threadId, p.runtimeRequests);
      if (p.subagents?.length) void loadThreadFamily(threadId);
    } else if (it.kind === "synchronized") {
      patchThread(threadId, (d) => ({ ...d, loaded: true, loadError: false, stale: false, streamClosed: false }));
    } else if (it.kind === "event") {
      if (typeof it.sequence === "number" && it.sequence > (threadSequences.get(threadId) ?? -1)) threadSequences.set(threadId, it.sequence);
      const ev = it.event;
      if (ev.type === "turn-item.updated") queueItem(threadId, ev.payload);
      else if (ev.type === "run.created" || ev.type === "run.updated") patchThread(threadId, (d) => ({ ...d, runs: { ...d.runs, [ev.payload.id]: ev.payload } }));
      else if (ev.type === "runtime-request.updated") {
        patchThread(threadId, (d) => ({ ...d, requests: { ...d.requests, [ev.payload.id]: ev.payload } }));
        notifyRuntimeRequestUpdated(threadId, ev.payload);
      }
      else if (ev.type === "subagent.updated") {
        patchThread(threadId, (d) => {
          const next = { ...d.subagents?.[ev.payload.id], ...ev.payload };
          if (ev.payload.parked !== true) delete next.parked;
          return { ...d, subagents: { ...d.subagents, [ev.payload.id]: next } };
        });
        if (ev.payload.childThreadId) void loadThreadFamily(threadId);
      } else if (["thread.settled", "thread.unsettled", "thread.snoozed", "thread.unsnoozed"].includes(ev.type)) {
        flushThreadItems();
        set((s) => ({ threads: { ...s.threads, [threadId]: { ...s.threads[threadId], ...ev.payload, id: threadId } } }));
      }
    }
  });
  void hydrateThread(threadId, stream);
  return handle;
}

export function forgetThreadCopy(threadIds: string[]) {
  for (const threadId of threadIds) {
    storeShared.forgottenThreads.add(threadId);
    clearTimeout(storeShared.cacheTimers.get(threadId));
    storeShared.cacheTimers.delete(threadId);
  }
  void forgetRecords(threadIds.map((threadId) => `view:${threadId}`), { deleted: true }).then(revokeAssetHandles);
  set((s) => {
    const threadData = { ...s.threadData };
    for (const threadId of threadIds) if (threadData[threadId]?.stale) delete threadData[threadId];
    return { threadData };
  });
}

function scheduleCache(threadId: string) {
  if (storeShared.forgetting || storeShared.cacheTimers.has(threadId) || storeShared.forgottenThreads.has(threadId)) return;
  storeShared.cacheTimers.set(threadId, setTimeout(() => { storeShared.cacheTimers.delete(threadId); void saveThread(threadId); }, 1200));
}

async function saveThread(threadId: string) {
  if (storeShared.forgetting || storeShared.forgottenThreads.has(threadId)) return;
  if (threadTarget(threadId).environmentId) return;
  const data = get().threadData[threadId];
  if (!data?.loaded || data.stale) return;
  await writeView({
    v: 1, key: threadId, savedAt: Date.now(), thread: get().threads[threadId] ?? null,
    items: Object.values(data.items ?? {}), runs: Object.values(data.runs ?? {}),
    requests: Object.values(data.requests ?? {}), subagents: Object.values(data.subagents ?? {}),
    historyCursor: data.historyCursor ?? null, hasMoreHistory: data.hasMoreHistory === true,
    ...(data.offWindowItemIds?.length ? { offWindowItemIds: data.offWindowItemIds } : {}),
  }, storeShared.roomThreads.has(threadId) ? ROOM_VIEW_BYTES : undefined, storeShared.roomOfThread.has(threadId) ? `room:${storeShared.roomOfThread.get(threadId)}` : undefined);
}

export function flushCache() {
  if (storeShared.forgetting) return;
  flushThreadItems();
  for (const [threadId, timer] of storeShared.cacheTimers) {
    clearTimeout(timer);
    storeShared.cacheTimers.delete(threadId);
    void saveThread(threadId);
  }
}

async function hydrateThread(threadId: string, generation: number) {
  if (get().threadData[threadId]?.loaded) return;
  const view = await readView(threadId);
  if (!view) {
    if (streamGenerations.get(threadId) === generation) patchThread(threadId, (data) => data.loaded ? data : { ...data, copyChecked: true });
    return;
  }
  if (get().threadData[threadId]?.loaded || streamGenerations.get(threadId) !== generation || storeShared.forgottenThreads.has(threadId)) return;
  if (view.thread && !get().threads[view.thread.id]) set((s) => ({ threads: { ...s.threads, [view.thread!.id]: view.thread! } }));
  const offWindowItemIds = Array.isArray(view.offWindowItemIds)
    ? view.offWindowItemIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  patchThread(threadId, (data) => data.loaded ? data : {
    items: Object.fromEntries(view.items.flatMap((item) => item && typeof item.id === "string" ? [[item.id, item] as const] : [])),
    runs: Object.fromEntries(view.runs.flatMap((run) => run && typeof run.id === "string" ? [[run.id, run] as const] : [])),
    requests: Object.fromEntries(view.requests.flatMap((request) => request && typeof request.id === "string" ? [[request.id, request] as const] : [])),
    subagents: Object.fromEntries(view.subagents.flatMap((agent) => agent && typeof agent.id === "string" ? [[agent.id, agent] as const] : [])),
    loaded: true, stale: true, copyChecked: true, historyCursor: view.historyCursor, hasMoreHistory: view.hasMoreHistory,
    ...(offWindowItemIds.length ? { offWindowItemIds } : {}),
  });
}

const olderLoads = new Set<string>();
export async function loadOlderMessages(threadId: string): Promise<boolean> {
  const data = get().threadData[threadId];
  if (!data?.hasMoreHistory || !data.historyCursor || data.stale || olderLoads.has(threadId)) return false;
  olderLoads.add(threadId);
  const generation = snapshotGenerations.get(threadId);
  try {
    const target = threadTarget(threadId);
    const page = await environmentHttp<{ items?: { item: TurnItem }[]; nextCursor?: string | null; hasMoreHistory?: boolean }>(target.environmentId, `/api/orchestration/threads/${encodeURIComponent(target.threadId)}/history?cursor=${encodeURIComponent(data.historyCursor)}`);
    // The chat was reloaded meanwhile, so this page no longer fits. The next call gets the right one.
    if (snapshotGenerations.get(threadId) !== generation) return true;
    const older = Object.fromEntries((page.items ?? []).flatMap((row) => {
      const item = row?.item;
      return item && typeof item.id === "string" ? [[item.id, item]] : [];
    }));
    if (page.hasMoreHistory !== true) completeThreads.add(threadId);
    patchThread(threadId, (d) => {
      const remainingOffWindow = d.offWindowItemIds?.filter((id) => !(id in older));
      return {
        ...d,
        items: { ...older, ...d.items },
        historyCursor: page.nextCursor ?? null,
        hasMoreHistory: page.hasMoreHistory === true && typeof page.nextCursor === "string",
        ...(remainingOffWindow?.length ? { offWindowItemIds: remainingOffWindow } : { offWindowItemIds: undefined }),
      };
    });
    return Object.keys(older).length > 0;
  } catch (error) {
    toast(error instanceof Error ? error.message : "Couldn't load earlier messages");
    return false;
  } finally {
    olderLoads.delete(threadId);
  }
}

export function watchThread(threadId: string, bounded = true) {
  const environmentId = threadTarget(threadId).environmentId;
  const lease = threadSubs.retain(threadId, {
    client: threadClient(threadId),
    data: { bounded },
    open: (entry) => subscribedThread(threadId, entry.data.bounded),
    // This machine's streams are restored by resubscribeThreads once its session is back; another machine's on its reconnect.
    reconnect: !!environmentId,
  });
  const mine = lease.entry;
  if (!lease.fresh) {
    mine.data.quiet = false;
    if (mine.data.bounded && !bounded) {
      mine.data.bounded = false;
      threadSubs.reopen(threadId);
    }
  }
  return () => {
    // A failed prefetch's subscription is dropped and may be replaced: never release another one.
    const releasingLast = threadSubs.get(threadId) === mine && mine.refs <= 1;
    if (releasingLast) {
      flushThreadItems();
      if (get().threadData[threadId]?.loaded) patchThread(threadId, (d) => (d.streamClosed ? d : { ...d, streamClosed: true }));
    }
    lease.release();
    if (releasingLast) reconcileThreadStreamClosed(threadId);
  };
}

/** Whether a thread's stored projection is still backed by an open live stream (not disconnected or closed). */
export function isThreadProjectionFresh(threadId: string) {
  if (get().threadData[threadId]?.streamClosed) return false;
  const sub = threadSubs.get(threadId);
  if (!sub) return true;
  return typeof sub.handle.live === "function" ? sub.handle.live() : true;
}

// Hovering or touching a Bot opens its conversation stream early, so the click finds it painted.
// The early subscription is held briefly; an opened chat takes its own reference meanwhile.
export const PREFETCH_HOLD_MS = 15_000;
// A thread's loaded items say what waits only while its stream is open; after that, the gateway's preview does.
setLiveThreads((key) => threadSubs.has(key));
setLiveNotificationThreads((key) => {
  const sub = threadSubs.get(key);
  if (!sub) return false;
  return typeof sub.handle.live === "function" ? sub.handle.live() : true;
});

/** Warm a Bot's main conversation before it is opened. Returns whether a prefetch started. */
export function prefetchBotThread(bot: Pick<Bot, "mainThreadId" | "environmentId" | "activeEnvironmentId">): boolean {
  const key = botMainThreadKey(bot);
  const s = get();
  // An open subscription (a chat, or an earlier prefetch) is already warm; linked-only machines are not streamed.
  if (!key || s.offline || threadSubs.has(key) || linkedOnly(key)) return false;
  const release = watchThread(key);
  threadSubs.get(key)!.data.quiet = true;
  if (!s.threadMeta?.[key]) void loadThreadMeta(key);
  setTimeout(release, PREFETCH_HOLD_MS);
  return true;
}

function subscribedThread(threadId: string, bounded: boolean) {
  const handle = openThreadStream(threadId, bounded);
  void handle.done.then(
    () => {
      if (threadSubs.get(threadId)?.handle === handle) {
        if (get().threadData[threadId]?.loaded) patchThread(threadId, (d) => (d.streamClosed ? d : { ...d, streamClosed: true }));
        reconcileThreadStreamClosed(threadId);
      }
    },
    (error: unknown) => {
      const sub = threadSubs.get(threadId);
      if (sub?.handle !== handle) return;
      // Only a prefetch held it: forget it quietly, so opening the chat subscribes afresh.
      if (sub.data.quiet) {
        if (get().threadData[threadId]?.loaded) patchThread(threadId, (d) => (d.streamClosed ? d : { ...d, streamClosed: true }));
        threadSubs.drop(threadId);
        reconcileThreadStreamClosed(threadId);
        return;
      }
      // Still `loaded`: the chat shows what it has instead of a spinner that never ends.
      patchThread(threadId, (data) => ({ ...data, loaded: true, loadError: true, streamClosed: true }));
      reconcileThreadStreamClosed(threadId);
      toast(error instanceof Error ? error.message : "Couldn't read this conversation");
    },
  );
  return handle;
}

export function retryThread(threadId: string) {
  // The error stays until the new subscription syncs (which clears it) or fails again; what's loaded stays shown.
  threadSubs.reopen(threadId);
}

export function resubscribeThreads() {
  threadSubs.reopenDead((threadId) => !threadTarget(threadId).environmentId);
}

/** For tests and diagnostics: transcript and remote shell streams held through the shared hub. */
export function subscriptionStats() {
  return { threads: threadSubs.stats(), shells: shellStreams.stats(), threadKeys: threadSubs.keys(), shellKeys: shellStreams.keys() };
}

export function conversationStatus(threadId: string, s = get()) {
  const thread = shellWithCard(s, threadId);
  const parent = thread?.lineage.parentThreadId;
  const data = parent ? s.threadData[parent] : undefined;
  const agent = [...Object.values(data?.items ?? {}), ...Object.values(data?.subagents ?? {})]
    .filter((item) => item.childThreadId === threadId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  return agentStatus({ thread, fallback: agent?.status, updatedAt: agent?.updatedAt });
}

export function botThreadStatus(bot: Pick<Bot, "mainThreadId">, threadId: string, s = get()) {
  const status = conversationStatus(threadId, s);
  return status === "completed" && threadId === bot.mainThreadId && s.settings?.beta?.settleBotThreads === true ? "idle" : status;
}

export function selectThread(bot: Bot, threadId: string, fromSearch = false) {
  flushThreadItems();
  const mainKey = botMainThreadKey(bot);
  if (threadId === bot.mainThreadId && mainKey) threadId = mainKey;
  set({ selected: botReferenceKey(bot), selectedThreadId: threadId === mainKey ? null : threadId, exchangeBotSlug: null, page: null, projectItemId: null, ...(fromSearch ? { dialog: null, searchResultRevision: get().searchResultRevision + 1 } : {}) });
  if (linkedOnly(threadId)) return;
  // Opening a chat in a hidden tab or behind a modal is not reading it.
  if (chatIsOnScreen(bot, threadId)) visitThread(threadId).catch(() => {});
  loadThreadFamily(threadId);
}

let leaving = false;
/** True while a thread's own Back opens its parent, or a pick takes the open conversation's place: its history entry is replaced. */
export const leavingThread = () => leaving;
/**
 * A thread's own Back. Goes back when the thread was opened over its parent, over another Bot's chat (a
 * link can open a thread in a project another Bot owns), or, for a thread with no parent, over any chat.
 * Otherwise the parent, or the Bot's main chat, takes the thread's place: opened on top, its own Back
 * would return here.
 */
export function backToThread(bot: Bot, parentId: string | null) {
  const mainKey = botMainThreadKey(bot);
  const threadId = parentId === bot.mainThreadId || parentId === mainKey ? null : parentId;
  const below = chatBelow(history.state);
  if (below && (!parentId || below.slug !== botReferenceKey(bot) || below.threadId === threadId)) return history.back();
  const target = parentId ?? mainKey ?? bot.mainThreadId;
  if (!target) return;
  leaving = true;
  try { selectThread(bot, target); } finally { leaving = false; }
}

/**
 * Opens one of the Bot's conversations picked from a list of them. Going into one from the main chat is a
 * step Back undoes; moving between them, or back up, takes the entry's place. Otherwise Back on a phone would
 * lead from the main chat into the conversation just left, and never out to the list.
 */
export function switchThread(bot: Bot, threadId: string) {
  const target = threadId === bot.mainThreadId || threadId === botMainThreadKey(bot) ? null : threadId;
  const view = () => readNavigation(history.state)?.view;
  const open = chatBelow(history.state);
  // A window narrowed with the details open has no chat under them: then the pick takes their entry's place.
  if (view() === "overlay" && open?.slug === botReferenceKey(bot) && open.threadId === get().selectedThreadId) {
    // Picked in the details covering a phone's chat: close them first, then move as from the chat itself.
    window.addEventListener("popstate", () => { if (view() === "chat") switchThread(bot, threadId); }, { once: true });
    return history.back();
  }
  if (open?.slug === botReferenceKey(bot) && open.threadId === target) return history.back();
  if (view() === "chat" && !get().selectedThreadId) return selectThread(bot, threadId);
  leaving = true;
  try { selectThread(bot, threadId); } finally { leaving = false; }
}

function chatIsOnScreen(bot: Bot, threadId: string): boolean {
  // A modal the store does not track (a file viewer, a consent prompt) covers the chat too.
  if (typeof document !== "undefined" && document.querySelector('[aria-modal="true"]')) return false;
  const visible = typeof document === "undefined" || document.visibilityState === "visible";
  const narrow = typeof matchMedia === "function" && matchMedia(MOBILE_LAYOUT_QUERY).matches;
  return chatOnScreen(get(), bot, threadId, { visible, narrow });
}

function visitThread(threadId: string) {
  return dispatchThread({ type: "thread.visit", threadId, visitedAt: new Date().toISOString() });
}

export async function markThreadRead(threadId: string) {
  await visitThread(threadId);
  await reconcileThread(threadId);
}

/** Acknowledge the open chat only while it is visibly on screen; a hidden tab or a covering panel waits. */
export async function markVisibleThreadRead(): Promise<boolean> {
  const state = get();
  const selected = state.selected;
  const bot = selected
    ? state.bots[selected] ?? state.historicalBots[selected] ?? Object.values({ ...state.bots, ...state.historicalBots }).find((candidate) => `archived:${candidate.mainThreadId}` === selected)
    : undefined;
  const threadId = state.selectedThreadId ?? (bot ? botMainThreadKey(bot) : null);
  if (!bot || !threadId || !threadNeedsRead(state.threads[threadId]) || !chatIsOnScreen(bot, threadId)) return false;
  try {
    await markThreadRead(threadId);
    return true;
  } catch {
    return false;
  }
}

export async function markThreadUnread(threadId: string) {
  await dispatchThread({ type: "thread.mark-unread", threadId });
}

const familyLoads = new Map<string, Promise<void>>();
export function loadThreadFamily(threadId: string): Promise<void> {
  const pending = familyLoads.get(threadId);
  if (pending) return pending;
  const target = threadTarget(threadId);
  const before = get().threads;
  const request = threadClient(threadId).call<{ threads: ThreadShell[] }>("orchestration.getThreadFamily", { threadId: target.threadId }).then((family) => {
    family.threads = family.threads.map((thread) => scopedShell(thread, target.environmentId));
    for (const thread of family.threads) if (target.environmentId || thread.lineage.relationshipToParent === "subagent") storeShared.familyThreadIds.add(thread.id);
    set((s) => {
      const threads = { ...s.threads };
      for (const thread of family.threads) {
        const current = threads[thread.id];
        // Shell updates can carry a new request state with the same thread timestamp.
        if (current?.updatedAt > thread.updatedAt || (current !== before[thread.id] && (!current || current.updatedAt === thread.updatedAt))) continue;
        threads[thread.id] = thread;
      }
      return { threads };
    });
  }).catch(() => {}).finally(() => { familyLoads.delete(threadId); });
  familyLoads.set(threadId, request);
  return request;
}

export async function uploadAttachment(file: File, environmentId?: string, task?: UploadTaskContext): Promise<Attachment> {
  const type = file.type.startsWith("image/") ? "image" : "file";
  const meta = { type, name: file.name, mimeType: file.type || "application/octet-stream", sizeBytes: file.size } as const;
  const { attachmentId, relativeUrl } = await environmentT3(environmentId).call("attachments.createUploadUrl", meta, { timeoutMs: 30_000 });
  task?.signal.throwIfAborted();
  const url = environmentPrefix(environmentId) + relativeUrl;
  if (task && typeof XMLHttpRequest === "function") {
    await uploadFileWithProgress({ url, file, ...task, timeoutMs: 300_000 });
  } else {
    const res = await fetch(url, { method: "POST", body: file, headers: { "content-type": meta.mimeType }, signal: task?.signal });
    if (!res.ok) throw new UploadError(`Upload failed (${res.status})`, { status: res.status, retryable: isRetryableStatus(res.status) });
  }
  task?.signal.throwIfAborted();
  return { ...meta, id: attachmentId, ...(environmentId ? { environmentId } : {}), previewUrl: !task && type === "image" ? URL.createObjectURL(file) : undefined };
}

function offline() {
  return get().offline || (typeof navigator !== "undefined" && navigator.onLine === false);
}

export async function sendMessage(slug: string, text: string, attachments: Attachment[] = [], threadId: string | null | undefined = undefined, messageId = uuid(), fresh = false, replace?: (id: string) => void) {
  if (threadId === undefined) {
    const bot = get().bots[slug];
    threadId = bot && botMainThreadKey(bot);
  }
  if (!threadId) throw new Error("This Bot has no conversation yet");
  const entry = { id: messageId, threadId, text: formatOutgoingMessageText(text, get().threads[threadId]), attachments, fresh };
  if (offline() || outboxSnapshot().some(item => item.threadId === threadId)) {
    checkDestination(entry);
    queueOutboxMessage(entry);
    if (!offline()) void flushPendingOutbox(threadId);
    return;
  }
  const backup = await backupBeforeSend(threadId);
  await dispatchMessage(backup ? { ...entry, modelSelection: backup } : entry, replace);
}

/**
 * Settings → Models → Backup model, before the send fails: a local conversation whose account T3 reports
 * as used up goes out on the backup instead (the gateway still moves a turn that fails anyway).
 */
async function backupBeforeSend(threadId: string) {
  const state = get();
  const thread = state.threads[threadId];
  if (threadTarget(threadId).environmentId || !thread?.modelSelection || !state.fallbackModel) return null;
  // Only with a backup chosen: the rules load then, and stay out of the core shell.
  let exhausted: Set<string>;
  let rules: typeof import("../lib/modelFailover");
  try {
    rules = await import("../lib/modelFailover");
    exhausted = rules.exhaustedInstances(parseProviderUsageLimits({ providers: state.allProviders }), Date.now());
  } catch { return null; }
  const { failoverModelLabel, proactiveBackup } = rules;
  const backup = proactiveBackup(thread.modelSelection, state.fallbackModel, exhausted);
  if (backup) toast(`Sent on the backup model: ${failoverModelLabel(thread.modelSelection, state.providers)} is out of usage.`);
  return backup as ModelSelection | null;
}

export function flushPendingOutbox(threadId?: string) {
  return flushOutbox(dispatchMessage, () => get().connection === "open" && !offline(), threadId);
}

export async function interrupt(threadId: string) {
  const t = get().threads[threadId];
  const runId = t?.activeRunId ?? t?.latestRunId;
  if (runId) await dispatchThread({ type: "run.interrupt", threadId, runId });
}

export function canStartFresh(threadId: string | null, state = get()) {
  return !!threadId && state.runtimeFeatures.freshContext && !threadTarget(threadId).environmentId;
}

export async function forceStopThread(threadId: string, runId: string) {
  const result = await threadClient(threadId).call<{ outcome?: string; sharedWithThreadIds?: string[] }>("orchestration.forceStopThread", { threadId: threadTarget(threadId).threadId, runId });
  if (result?.outcome === "releasing") toast("Stopped. The agent is still shutting down.");
  else if (result?.outcome === "shared") toast("Stopped. The agent process kept running because other threads share it.");
}

export async function setThreadDone(threadId: string, done: boolean) {
  await dispatchThread({ type: done ? "thread.settle" : "thread.unsettle", threadId, ...(!done ? { reason: "user" } : {}) });
  await reconcileThread(threadId);
}
export async function snoozeThread(threadId: string, snoozedUntil: string | null) {
  if (snoozedUntil && (!Number.isFinite(Date.parse(snoozedUntil)) || Date.parse(snoozedUntil) <= Date.now())) throw new Error("Choose a future snooze time");
  await dispatchThread({ type: snoozedUntil ? "thread.snooze" : "thread.unsnooze", threadId, ...(snoozedUntil ? { snoozedUntil } : { reason: "user" }) });
  await reconcileThread(threadId);
}
async function reconcileThread(key: string) {
  const target = threadTarget(key);
  const projection = await threadClient(key).call<{ thread: ThreadShell }>("orchestration.getThreadProjection", { threadId: target.threadId });
  const thread = scopedShell(projection.thread, target.environmentId);
  set((s) => { const archivedThreads = { ...s.archivedThreads }; if (thread.archivedAt) archivedThreads[key] = thread; else delete archivedThreads[key]; return { archivedThreads, threads: { ...s.threads, [key]: thread } }; });
}
export async function archiveThread(threadId: string, archived: boolean) {
  await dispatchThread({ type: archived ? "thread.archive" : "thread.unarchive", threadId });
  await reconcileThread(threadId);
}
export async function loadArchivedThreads() {
  try {
    const snapshot = await t3.call<{ threads: ThreadShell[]; projects: ProjectShell[] }>("orchestration.getArchivedShellSnapshot", {});
    const archivedThreads = Object.fromEntries(listedThreads(snapshot.threads).filter((t) => !isDrawingJob(t)).map((t) => [t.id, t]));
    set((s) => ({ archiveError: null, archivedThreads: { ...Object.fromEntries(Object.entries(s.archivedThreads).filter(([id]) => !!threadTarget(id).environmentId)), ...archivedThreads }, threads: { ...Object.fromEntries(Object.entries(s.threads).filter(([id,t]) => !!threadTarget(id).environmentId || !t.archivedAt)), ...archivedThreads }, projects: { ...s.projects, ...Object.fromEntries(snapshot.projects.map((p) => [p.id, p])) } }));
  } catch (error) { set({ archiveError: error instanceof Error ? error.message : "Couldn't load archived conversations" }); }
}
export async function loadOlderDone() {
  if (!get().runtimeFeatures.shellOlderSettled) throw new Error("This T3 server does not support older done conversations");
  const page = await t3.call<{ threads: ThreadShell[] }>("orchestration.getOlderSettledThreads", { before: get().olderSettledCursor ?? { settledAt: new Date().toISOString() }, limit: 30 });
  const listed = listedThreads(page.threads);
  for (const t of listed) storeShared.familyThreadIds.add(t.id);
  const last = page.threads.at(-1);
  set((s) => ({ threads: { ...s.threads, ...Object.fromEntries(listed.map((t) => [t.id, t])) }, olderSettledCursor: last?.settledAt ? { settledAt: last.settledAt, threadId: last.id } : s.olderSettledCursor }));
  return page.threads.length;
}
export function threadArrives(threadId: string, timeoutMs = 10_000) {
  if (get().threads[threadId]) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const finish = (arrived: boolean) => { clearTimeout(timer); stop(); resolve(arrived); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const stop = useApp.subscribe((state) => { if (state.threads[threadId]) finish(true); });
  });
}

let sideChatStarting = false;
let sideChatGeneration = 0;
let sheetSideChatsParent: string | null = null;
let sideChatShownThreadId: string | null = null;
const sheetSideChats = new Set<string>();
const unusedSideChatForks = new Set<string>();
const deletingSideChatCounts = new Map<string, number>();

function setSideChatForkPending(threadId: string, pending: boolean) {
  set((s) => {
    if (pending) {
      if (s.pendingSideChatForks[threadId]) return s;
      return { pendingSideChatForks: { ...s.pendingSideChatForks, [threadId]: true } };
    }
    if (!s.pendingSideChatForks[threadId]) return s;
    const next = { ...s.pendingSideChatForks };
    delete next[threadId];
    return { pendingSideChatForks: next };
  });
}

function setSideChatDeleting(threadId: string, deleting: boolean) {
  if (deleting) {
    const count = (deletingSideChatCounts.get(threadId) ?? 0) + 1;
    deletingSideChatCounts.set(threadId, count);
    if (count === 1) {
      set((s) => (s.deletingSideChats[threadId] ? s : { deletingSideChats: { ...s.deletingSideChats, [threadId]: true } }));
    }
    return;
  }
  const prev = deletingSideChatCounts.get(threadId) ?? 0;
  if (prev <= 1) {
    deletingSideChatCounts.delete(threadId);
    set((s) => {
      if (!s.deletingSideChats[threadId]) return s;
      const next = { ...s.deletingSideChats };
      delete next[threadId];
      return { deletingSideChats: next };
    });
  } else {
    deletingSideChatCounts.set(threadId, prev - 1);
  }
}

function closeMobileDetails() {
  return typeof matchMedia === "function" && matchMedia(MOBILE_LAYOUT_QUERY).matches && get().detailsOpen
    ? { detailsOpen: false }
    : {};
}

function cleanupUnusedSideChats(threadIds: Iterable<string>) {
  for (const threadId of new Set(threadIds)) {
    if (!get().threads[threadId]) continue;
    if (get().deletingSideChats[threadId]) continue;
    if (hasLocalDraft(threadId)) continue;
    setSideChatDeleting(threadId, true);
    void dispatchThread({ type: "thread.delete", threadId, onlyIfUnused: true })
      .catch(() => {})
      .finally(() => setSideChatDeleting(threadId, false));
  }
}

export async function startSideChat(bot: Bot, parentThreadId: string, prompt = "") {
  if (sideChatStarting) return false;
  const initial = get();
  const parent = initial.threads[parentThreadId];
  if (!initial.runtimeFeatures.sideChats || !canStartSideChat(parent) || parent?.archivedAt || isArchivedBot(initial.bots, bot)) {
    toast("Side chats aren't available in this conversation");
    return false;
  }
  sideChatStarting = true;
  const startedGen = ++sideChatGeneration;
  const startSelected = initial.selected;
  const startThreadId = initial.selectedThreadId;
  const startPage = initial.page;
  const startRoom = initial.selectedRoom;
  const startExchange = initial.exchangeBotSlug;
  const startSideChat = initial.sideChat;
  const threadId = uuid();
  setSideChatForkPending(threadId, true);
  let promptSent = false;
  const parentStillActive = () => {
    const now = get();
    return now.selected === startSelected
      && now.selectedThreadId === startThreadId
      && now.page === startPage
      && now.selectedRoom === startRoom
      && now.exchangeBotSlug === startExchange
      && !now.threads[parentThreadId]?.archivedAt
      && !isArchivedBot(now.bots, bot);
  };
  const userTouchedSheetOnParent = () =>
    Boolean(get().threads[threadId])
    && parentStillActive()
    && get().sideChat?.parentThreadId === parentThreadId
    && sideChatGeneration !== startedGen;
  const shouldKeep = () =>
    promptSent
    || get().sideChat?.threadId === threadId
    || hasLocalDraft(threadId)
    || userTouchedSheetOnParent();
  const discard = () => {
    if (shouldKeep() || get().deletingSideChats[threadId]) return;
    setSideChatDeleting(threadId, true);
    void t3.dispatch({ type: "thread.delete", threadId, onlyIfUnused: true })
      .catch(() => {})
      .finally(() => setSideChatDeleting(threadId, false));
  };
  const sameContext = () =>
    sideChatGeneration === startedGen
    && parentStillActive()
    && get().sideChat === startSideChat;
  try {
    await t3.dispatch({ type: "thread.fork", createdBy: "user", creationSource: "web", sourceThreadId: parentThreadId, targetThreadId: threadId, sourcePoint: { type: "latest_stable" }, sideChat: true, title: sideChatTitle(prompt) }, { timeoutMs: 30_000 });
    if (!await threadArrives(threadId)) throw new Error("The side chat didn't reach this device. Try again.");
    if (prompt) {
      await sendMessage(bot.slug, prompt, [], threadId);
      promptSent = true;
    }
    if (!sameContext()) {
      if (userTouchedSheetOnParent() && sheetSideChatsParent === parentThreadId) sheetSideChats.add(threadId);
      if (!promptSent && shouldKeep()) unusedSideChatForks.add(threadId);
      if (!shouldKeep()) discard();
      return promptSent || get().sideChat?.threadId === threadId;
    }
    const previous = get().sideChat;
    if (!previous) {
      sheetSideChats.clear();
      sideChatShownThreadId = null;
    } else if (previous.parentThreadId !== parentThreadId) {
      const abandoned = [previous.threadId, ...(sheetSideChatsParent === previous.parentThreadId ? sheetSideChats : [])];
      sheetSideChats.clear();
      for (const id of abandoned) unusedSideChatForks.delete(id);
      if (sideChatShownThreadId === previous.threadId && get().threads[previous.threadId]) void markThreadRead(previous.threadId).catch(() => {});
      sideChatShownThreadId = null;
      cleanupUnusedSideChats(abandoned);
    } else if (previous.threadId !== threadId) {
      if (sideChatShownThreadId === previous.threadId && get().threads[previous.threadId]) void markThreadRead(previous.threadId).catch(() => {});
      sideChatShownThreadId = null;
      if (sheetSideChatsParent !== parentThreadId) sheetSideChats.clear();
      sheetSideChats.add(previous.threadId);
    }
    sheetSideChatsParent = parentThreadId;
    sheetSideChats.add(threadId);
    if (!promptSent) unusedSideChatForks.add(threadId);
    set({ sideChat: { parentThreadId, threadId }, ...closeMobileDetails() });
    return true;
  } catch (error) {
    if (userTouchedSheetOnParent() && sheetSideChatsParent === parentThreadId) sheetSideChats.add(threadId);
    if (!promptSent && shouldKeep()) unusedSideChatForks.add(threadId);
    discard();
    toast(error instanceof Error ? error.message : "Couldn't start a side chat");
    return false;
  } finally {
    setSideChatForkPending(threadId, false);
    sideChatStarting = false;
  }
}

/** Records whether the lazily loaded SideChatSheet is currently mounted in the DOM. */
export function setSideChatReady(ready: boolean) {
  if (get().sideChatReady !== ready) set({ sideChatReady: ready });
}

/** Records that SideChatSheet actually rendered `threadId`, sending its read receipt and enabling close/switch receipts. */
export function markSideChatShown(threadId: string) {
  const open = get().sideChat;
  if (!open || open.threadId !== threadId) return;
  sideChatShownThreadId = threadId;
  if (get().threads[threadId]) void markThreadRead(threadId).catch(() => {});
}

/** Opens a side chat, or switches tabs inside the open sheet without eagerly deleting the tab left behind. */
export function openSideChat(parentThreadId: string, threadId: string) {
  if (get().deletingSideChats[threadId]) return;
  ++sideChatGeneration;
  const previous = get().sideChat;
  if (!previous) {
    sheetSideChats.clear();
    sideChatShownThreadId = null;
  } else if (previous.parentThreadId !== parentThreadId) {
    const abandoned = [previous.threadId, ...(sheetSideChatsParent === previous.parentThreadId ? sheetSideChats : [])];
    sheetSideChats.clear();
    for (const id of abandoned) unusedSideChatForks.delete(id);
    if (sideChatShownThreadId === previous.threadId && get().threads[previous.threadId]) void markThreadRead(previous.threadId).catch(() => {});
    sideChatShownThreadId = null;
    cleanupUnusedSideChats(abandoned);
  } else if (previous.threadId !== threadId) {
    if (sideChatShownThreadId === previous.threadId && get().threads[previous.threadId]) void markThreadRead(previous.threadId).catch(() => {});
    sideChatShownThreadId = null;
    if (sheetSideChatsParent !== parentThreadId) sheetSideChats.clear();
    sheetSideChats.add(previous.threadId);
  }
  sheetSideChatsParent = parentThreadId;
  sheetSideChats.add(threadId);
  const keepReady = previous?.parentThreadId === parentThreadId && get().sideChatReady;
  // The read receipt waits for SideChatSheet to mount so a failed or cancelled chunk load never clears an unread reply.
  set({ sideChat: { parentThreadId, threadId }, sideChatReady: keepReady, ...closeMobileDetails() });
}

export function closeSideChat() {
  const open = get().sideChat;
  if (!open) return;
  ++sideChatGeneration;
  const wasShown = sideChatShownThreadId === open.threadId;
  sideChatShownThreadId = null;
  const candidates = [open.threadId, ...(sheetSideChatsParent === open.parentThreadId ? sheetSideChats : [])];
  sheetSideChatsParent = null;
  sheetSideChats.clear();
  for (const id of candidates) unusedSideChatForks.delete(id);
  set({ sideChat: null, sideChatReady: false });
  if (wasShown && get().threads[open.threadId]) void markThreadRead(open.threadId).catch(() => {});
  cleanupUnusedSideChats(candidates);
}

/** Clears a side-chat open before its sheet could mount (failed chunk load or Escape while loading). */
export function cancelSideChatOpen(threadId: string) {
  const open = get().sideChat;
  if (!open || open.threadId !== threadId) return;
  ++sideChatGeneration;
  if (sideChatShownThreadId === threadId) sideChatShownThreadId = null;
  const candidates = [open.threadId, ...(sheetSideChatsParent === open.parentThreadId ? sheetSideChats : [])];
  sheetSideChatsParent = null;
  sheetSideChats.clear();
  set({ sideChat: null, sideChatReady: false });
  // Clean up freshly forked empty `/side` threads so cancelling while loading never leaves orphans,
  // while leaving existing unread/active side chats untouched without read receipts or delete calls.
  const unused = candidates.filter((id) => unusedSideChatForks.delete(id));
  if (unused.length) cleanupUnusedSideChats(unused);
}

export async function bringBackSideChat(threadId: string, parentThreadId: string, runId: string) {
  const source = threadTarget(threadId), parent = threadTarget(parentThreadId);
  if (source.environmentId !== parent.environmentId) throw new Error("A side chat must belong to its parent’s machine");
  await threadClient(threadId).dispatch({ type: "thread.merge_back", createdBy: "user", creationSource: "web", sourceThreadId: source.threadId, targetThreadId: parent.threadId, sourcePoint: { type: "run", runId } });
}

export async function deleteSideChat(threadId: string) {
  setSideChatDeleting(threadId, true);
  try {
    await dispatchThread({ type: "thread.delete", threadId });
    forgetThreadCopy([threadId]);
    if (!threadTarget(threadId).environmentId) void deleteThreadSnapshots(threadId);
    sheetSideChats.delete(threadId);
    unusedSideChatForks.delete(threadId);
    const open = get().sideChat;
    if (open?.threadId === threadId) {
      ++sideChatGeneration;
      sideChatShownThreadId = null;
      const state = get();
      const next = sideChatsOf(state.threads, open.parentThreadId, state.deletingSideChats).find((chat) => chat.id !== threadId);
      if (next) {
        sheetSideChatsParent = open.parentThreadId;
        sheetSideChats.add(next.id);
        set({ sideChat: { parentThreadId: open.parentThreadId, threadId: next.id } });
      } else {
        sheetSideChatsParent = null;
        sheetSideChats.clear();
        set({ sideChat: null, sideChatReady: false });
      }
    }
  } finally {
    setSideChatDeleting(threadId, false);
  }
}

export async function navigateSearchHit(bot: Bot, hit: { threadId: string; messageId?: string; query: string }) {
  selectThread(bot, hit.threadId, true);
  const projection = await threadClient(hit.threadId).call<{ turnItems: TurnItem[]; visibleTurnItems?: { item: TurnItem }[] }>("orchestration.getThreadProjection", { threadId: threadTarget(hit.threadId).threadId });
  const current = () => get().selected === botReferenceKey(bot) && (get().selectedThreadId ?? bot.mainThreadId) === hit.threadId && get().dialog !== "search";
  if (!current()) return;
  const items = projection.visibleTurnItems?.map((row) => row.item) ?? projection.turnItems;
  let entryId = hit.messageId ? items.find((item) => item.id === hit.messageId || item.messageId === hit.messageId)?.id : undefined;
  if (!entryId && get().runtimeFeatures.threadFind) {
    const result = await threadClient(hit.threadId).call<{ match: { entryId: string } | null }>("orchestration.searchThread", { threadId: threadTarget(hit.threadId).threadId, query: hit.query });
    entryId = result.match?.entryId;
  }
  if (!entryId) { toast("Opened the conversation; this server did not identify the matching entry"); return; }
  const id = entryId;
  for (let wait = 0; wait < 100 && !get().threadData[hit.threadId]?.loaded; wait++) await new Promise((resolve) => setTimeout(resolve, 100));
  for (let page = 0; page < 50 && current() && !get().threadData[hit.threadId]?.items[id] && get().threadData[hit.threadId]?.hasMoreHistory; page++) {
    if (!(await loadOlderMessages(hit.threadId))) break;
  }
  const observer = new MutationObserver(reveal);
  const timer = setTimeout(() => { observer.disconnect(); toast("Opened the conversation; the matching entry could not be displayed"); }, 10000);
  function reveal() {
    if (!current()) { observer.disconnect(); clearTimeout(timer); return; }
    const entries = Array.from(document.querySelectorAll<HTMLElement>("[data-chat-entry]"));
    const element = entries.find((entry) => entry.dataset.chatEntry === id);
    if (element) {
      element.closest(".chat-scroller")?.dispatchEvent(new Event("chat-search-reveal"));
      const bubble = element.querySelector<HTMLElement>(".bubble");
      const target = bubble ?? (element.firstElementChild instanceof HTMLElement ? element.firstElementChild : element);
      target.scrollIntoView({ block: "center" });
      target.animate([{ backgroundColor: "var(--bg-active)" }, { backgroundColor: getComputedStyle(target).backgroundColor }], { duration: 1800 });
      observer.disconnect(); clearTimeout(timer);
    } else {
      const earlier = Array.from(document.querySelectorAll<HTMLButtonElement>(".chat-messages button")).find((button) => button.textContent === "Load earlier messages");
      earlier?.click();
    }
  }
  observer.observe(document.body, { childList: true, subtree: true });
  reveal();
}
