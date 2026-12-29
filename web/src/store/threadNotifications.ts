import { botBadge, notificationContent, notificationTarget, threadRoute, waitingThread } from "../lib/notification";
import { appRouteUrl } from "../../../shared/deep-link.mts";
import { enablePushNotifications, pushSubscriptionActive, pushTurnedOff } from "../lib/push";
import { effectiveAlerts, routineOwner, routinePlace, routineTag } from "../lib/routineAlerts";
import { isUserFacingPendingRuntimeRequest } from "../lib/runtimeRequests";
import { isSideChat } from "../lib/sideChats";
import { threadTarget } from "../lib/t3";
import { pendingCardFor, shellWithCard, withPendingCard } from "../lib/t3Cards";
import type { Bot, RuntimeRequest, ScheduledTask, ThreadPreview, ThreadShell } from "../lib/types";
import { shellPendingRequestIds } from "../lib/workOverview";
import { get, set } from "./context";
import { isSnoozed, previewForThread, refreshPreviews } from "./botsSlice";
import { openAppLink } from "./authSlice";
import { select } from "./uiSlice";
import { ACTIVE_RUN_STATUSES, taskMode } from "./threadHelpers";

const LEGACY_WAITING = new Set(["Waiting for you", "A side chat is waiting for you"]);
const MAX_SEEN_PENDING_PER_THREAD = 64;
const pageNotices = new Map<string, Notification>();
/** Pending request IDs already seen/announced for each waiting thread, pruned on authoritative updates and cleared when all resolve. */
const seenPendingRequests = new Map<string, Set<string>>();
/** Unidentified count-only alerts fired while a thread had no live stream; consumed when concrete IDs arrive. */
const unidentifiedAlertedCounts = new Map<string, number>();
/** Monotonic per-thread generation so an older async waiting notice never overwrites a newer one or a resolution. */
const waitingNoticeVersions = new Map<string, number>();

let liveNotificationThread: (key: string) => boolean = () => true;
/** The store says which threads have an open, live projection stream so stale cached requests aren't counted as live. */
export function setLiveNotificationThreads(isLive: (key: string) => boolean) {
  liveNotificationThread = isLive;
}

function bumpWaitingVersion(threadId: string): number {
  const next = (waitingNoticeVersions.get(threadId) ?? 0) + 1;
  waitingNoticeVersions.set(threadId, next);
  return next;
}

function boundSeenSet(set: Set<string>, keep?: ReadonlySet<string>) {
  while (set.size > MAX_SEEN_PENDING_PER_THREAD) {
    let evicted = false;
    for (const id of set) {
      if (!keep?.has(id)) {
        set.delete(id);
        evicted = true;
        break;
      }
    }
    if (!evicted) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }
}

function isUserFacingPendingRequest(request: RuntimeRequest | null | undefined): request is RuntimeRequest {
  return !!request && request.status === "pending" && isUserFacingPendingRuntimeRequest(request);
}

function hasPendingShellRequest(thread: ThreadShell | undefined): boolean {
  if (!thread || thread.archivedAt) return false;
  return isUserFacingPendingRuntimeRequest(thread.pendingRuntimeRequest) || shellPendingRequestIds(thread).length > 0;
}

function hasLiveProjection(state: ReturnType<typeof get>, threadId: string): boolean {
  const data = state.threadData[threadId];
  return Boolean(data?.loaded && !data.stale && liveNotificationThread(threadId));
}

function livePendingRequestIds(state: ReturnType<typeof get>, threadId: string): string[] {
  if (!hasLiveProjection(state, threadId)) return [];
  const data = state.threadData[threadId]!;
  const ids: string[] = [];
  for (const request of Object.values(data.requests ?? {})) {
    if (isUserFacingPendingRequest(request) && request.id && !ids.includes(request.id)) ids.push(request.id);
  }
  return ids;
}

function hasNonRunningPendingCount(thread: ThreadShell | undefined): boolean {
  if (!thread || thread.archivedAt || typeof thread.pendingRequestCount !== "number" || thread.pendingRequestCount <= 0) return false;
  const status = thread.activityRunStatus ?? thread.status;
  return !(ACTIVE_RUN_STATUSES as readonly string[]).includes(status) || status === "waiting";
}

function threadHasPending(state: ReturnType<typeof get>, threadId: string, thread = shellWithCard(state, threadId)): boolean {
  if (!thread || thread.archivedAt) return false;
  if (hasPendingShellRequest(thread)) return true;
  if (hasLiveProjection(state, threadId)) return livePendingRequestIds(state, threadId).length > 0;
  return hasNonRunningPendingCount(thread);
}

/** Seed already-pending requests from an authoritative shell snapshot so startup/reconnect doesn't re-announce them. */
export function seedShellPendingRequests(threads: readonly ThreadShell[]) {
  const state = get();
  const present = new Set<string>();
  for (const thread of threads) {
    present.add(thread.id);
    const ids = shellPendingRequestIds(thread);
    const live = livePendingRequestIds(state, thread.id);
    if (ids.length || live.length) {
      const seen = seenPendingRequests.get(thread.id) ?? new Set<string>();
      for (const id of ids) seen.add(id);
      for (const id of live) seen.add(id);
      boundSeenSet(seen, new Set([...ids, ...live]));
      seenPendingRequests.set(thread.id, seen);
    } else {
      seenPendingRequests.delete(thread.id);
    }
  }
  for (const id of [...seenPendingRequests.keys()]) {
    if (!present.has(id) && !state.threads[id]) {
      seenPendingRequests.delete(id);
      unidentifiedAlertedCounts.delete(id);
      waitingNoticeVersions.delete(id);
    }
  }
}

/**
 * Reconcile pending request tracking from a thread projection snapshot without firing notifications on open.
 * An authoritative empty snapshot also clears any live-only waiting notice that is no longer pending.
 */
export function seedThreadPendingRequests(threadId: string, requests: readonly RuntimeRequest[] | undefined) {
  const state = get();
  const thread = state.threads[threadId];
  const pending = (requests ?? []).filter(isUserFacingPendingRequest).map((request) => request.id).filter(Boolean);
  const shellIds = shellPendingRequestIds(thread);
  const authoritativeActive = new Set([...shellIds, ...pending]);
  unidentifiedAlertedCounts.delete(threadId);
  if (authoritativeActive.size === 0 && !hasPendingShellRequest(thread)) {
    seenPendingRequests.delete(threadId);
    bumpWaitingVersion(threadId);
    closeAnsweredNotifications();
    return;
  }
  seenPendingRequests.set(threadId, authoritativeActive);
  boundSeenSet(authoritativeActive);
}

/** Reconcile notices when a live thread stream ends or drops so live-only waits don't stay orphaned. */
export function reconcileThreadStreamClosed(threadId: string) {
  const state = get();
  if (!threadHasPending(state, threadId)) {
    seenPendingRequests.delete(threadId);
    unidentifiedAlertedCounts.delete(threadId);
    bumpWaitingVersion(threadId);
    closeAnsweredNotifications();
  }
}

/** Forget pending request tracking for a removed or archived thread. */
export function clearThreadPendingRequests(threadId: string) {
  seenPendingRequests.delete(threadId);
  unidentifiedAlertedCounts.delete(threadId);
  bumpWaitingVersion(threadId);
}

// Runs that ended on a T3 card only a one-off preview saw (a thread not open here): their notice stays
// until that thread runs again, since nothing else here can tell the card was answered.
const cardWaits = new Map<string, string | null>();
const waitsOnCard = (id: string) => {
  const thread = get().threads[id];
  return !!thread && cardWaits.has(id) && cardWaits.get(id) === (thread.latestRunId ?? null) && !thread.activeRunId;
};

export function watchedView(): { bot: string | null; room: string | null; thread: string | null } {
  if (document.visibilityState !== "visible" || !document.hasFocus()) return { bot: null, room: null, thread: null };
  const state = get();
  if (state.page === "room" && state.selectedRoom) return { bot: null, room: state.selectedRoom, thread: null };
  if (state.page) return { bot: null, room: null, thread: null };
  return { bot: state.selected, room: null, thread: state.selectedThreadId };
}

function watchingThread(bot: Bot, threadId: string): boolean {
  const view = watchedView();
  return view.bot === bot.slug && (view.thread ?? bot.mainThreadId) === threadId;
}

function botByThread(thread: ThreadShell): Bot | null {
  const side = isSideChat(thread);
  const mainThreadId = side ? thread.lineage.parentThreadId : thread.id;
  return mainThreadId ? Object.values(get().bots).find((bot) => bot.mainThreadId === mainThreadId) ?? null : null;
}

function boundRoutine(threadId: string, bots: Bot[]): { task: ScheduledTask; bot: Bot } | null {
  const state = get();
  const candidates = state.tasks.filter((task) => task.threadId === threadId && taskMode(task) !== "new_thread");
  if (candidates.length !== 1) return null;
  const task = candidates[0];
  const owner = routineOwner(task, bots, state.routineAlerts);
  if (owner.kind !== "bot" || owner.bot.hidden) return null;
  return { task, bot: owner.bot };
}

function previewRoutine(preview: ThreadPreview | null | undefined, bots: Bot[], projectId: string | null | undefined): { task: ScheduledTask; bot: Bot } | null {
  if (!preview?.routine?.taskId) return null;
  const state = get();
  const task = state.tasks.find((entry) => entry.id === preview.routine!.taskId);
  if (!task || (task.projectId && projectId && task.projectId !== projectId)) return null;
  const owner = routineOwner(task, bots, state.routineAlerts);
  if (owner.kind !== "bot" || owner.bot.hidden) return null;
  return { task, bot: owner.bot };
}

function terminalInterested(thread: ThreadShell, failed: boolean): boolean {
  const state = get();
  const bots = Object.values(state.bots);
  const bound = boundRoutine(thread.id, bots);
  if (bound) {
    const place = routinePlace(bound.task, bound.bot);
    const alerts = effectiveAlerts(state.routineAlerts[bound.task.id], place);
    // A run that ends on a T3 card waits on the user: a waiting alert needs the finish looked at too.
    return failed ? alerts.failed : place === "chat" || alerts.finished || alerts.waiting;
  }
  const owner = botByThread(thread);
  const chatTasks = owner ? state.tasks.filter((task) => task.threadId === owner.mainThreadId) : [];
  if (chatTasks.some((task) => effectiveAlerts(state.routineAlerts[task.id], "chat")[failed ? "failed" : "finished"])) return true;
  if (!owner && state.tasks.some((task) => task.threadId === thread.id && taskMode(task) !== "new_thread"
    && effectiveAlerts(state.routineAlerts[task.id], "own")[failed ? "failed" : "finished"])) return true;
  if (owner) return !failed;
  return state.tasks.some((task) => task.projectId === thread.projectId && taskMode(task) === "new_thread"
    && effectiveAlerts(state.routineAlerts[task.id], "new")[failed ? "failed" : "finished"]);
}

/** Notify on live `runtime-request.updated` stream events, catching second pending requests even if the shell kept the first id. */
export function notifyRuntimeRequestUpdated(threadId: string, request: RuntimeRequest | undefined) {
  if (!request || typeof request.id !== "string" || !request.id) return;
  if (threadTarget(threadId).environmentId) return;
  const requestId = request.id;
  const state = get();
  const thread = state.threads[threadId];
  if (isUserFacingPendingRequest(request)) {
    const shellIds = shellPendingRequestIds(thread);
    let seen = seenPendingRequests.get(threadId);
    const wasAlreadyWaiting = (seen?.size ?? 0) > 0 || shellIds.length > 0 || hasPendingShellRequest(thread);
    if (!seen) {
      seen = new Set(shellIds);
      seenPendingRequests.set(threadId, seen);
    } else {
      for (const id of shellIds) seen.add(id);
    }
    if (seen.has(requestId)) return;
    seen.add(requestId);
    boundSeenSet(seen, new Set([...shellIds, ...livePendingRequestIds(state, threadId), requestId]));
    // Consume an earlier count-only alert fired while this thread's stream was unavailable instead of duplicating.
    const credited = unidentifiedAlertedCounts.get(threadId) ?? 0;
    if (credited > 0) {
      if (credited <= 1) unidentifiedAlertedCounts.delete(threadId);
      else unidentifiedAlertedCounts.set(threadId, credited - 1);
      return;
    }
    if (!thread || thread.archivedAt || isSnoozed(thread) || thread.lineage.relationshipToParent === "subagent") return;
    void waitingNotification(thread, { requestId, renotify: wasAlreadyWaiting }).catch(() => {});
    return;
  }
  // Prune resolved ID once the shell no longer names it so long waits stay bounded.
  const shellIds = shellPendingRequestIds(thread);
  if (!shellIds.includes(requestId)) seenPendingRequests.get(threadId)?.delete(requestId);
  if (!threadHasPending(state, threadId)) {
    seenPendingRequests.delete(threadId);
    unidentifiedAlertedCounts.delete(threadId);
    bumpWaitingVersion(threadId);
    closeAnsweredNotifications();
  }
}

export function notifyIfNeeded(prev: ThreadShell | undefined, next: ThreadShell) {
  if (!prev) {
    const ids = shellPendingRequestIds(next);
    if (ids.length) seenPendingRequests.set(next.id, new Set(ids));
    return;
  }
  const state = get();
  const beforeIds = shellPendingRequestIds(prev);
  const nextIds = shellPendingRequestIds(next);
  const hadPending = hasPendingShellRequest(prev) || hasNonRunningPendingCount(prev) || (seenPendingRequests.get(next.id)?.size ?? 0) > 0;
  const hasPending = hasPendingShellRequest(next);
  const liveProjection = hasLiveProjection(state, next.id);
  const livePending = liveProjection ? livePendingRequestIds(state, next.id) : [];
  const stillWaiting = hasPending || (!next.archivedAt && (liveProjection ? livePending.length > 0 : hasNonRunningPendingCount(next)));

  let seen = seenPendingRequests.get(next.id);
  if (hadPending && beforeIds.length > 0) {
    if (!seen) {
      seen = new Set(beforeIds);
      seenPendingRequests.set(next.id, seen);
    } else {
      for (const id of beforeIds) seen.add(id);
    }
  }

  if (hadPending && !stillWaiting) {
    seenPendingRequests.delete(next.id);
    unidentifiedAlertedCounts.delete(next.id);
    bumpWaitingVersion(next.id);
    closeAnsweredNotifications();
  }
  if (next.archivedAt) {
    seenPendingRequests.delete(next.id);
    unidentifiedAlertedCounts.delete(next.id);
    bumpWaitingVersion(next.id);
    return;
  }

  const allKnownPending = [...new Set([...nextIds, ...livePending])];
  const newIds = hasPending ? allKnownPending.filter((id) => !seen?.has(id)) : [];
  const nextCount = typeof next.pendingRequestCount === "number" ? next.pendingRequestCount : null;
  const completeShellList = Array.isArray(next.pendingRuntimeRequests) && (nextCount === null || nextCount <= nextIds.length);
  if (hasPending && allKnownPending.length > 0) {
    if (liveProjection || completeShellList) {
      // Prune resolved IDs when we have an authoritative list of what still waits.
      seen = new Set(allKnownPending);
      seenPendingRequests.set(next.id, seen);
    } else {
      if (!seen) {
        seen = new Set();
        seenPendingRequests.set(next.id, seen);
      }
      for (const id of allKnownPending) seen.add(id);
    }
    boundSeenSet(seen, new Set(allKnownPending));
  }
  if (isSnoozed(next) || next.lineage.relationshipToParent === "subagent") return;

  const beforeCount = typeof prev.pendingRequestCount === "number" ? prev.pendingRequestCount : Math.max(1, beforeIds.length);
  const nowStatus = next.activityRunStatus ?? next.status;
  // If pendingRequestCount dropped, trim any count-only alert credits that exceed remaining unidentified requests.
  if (nextCount !== null) {
    const excess = Math.max(0, nextCount - allKnownPending.length);
    const currentCredit = unidentifiedAlertedCounts.get(next.id) ?? 0;
    if (currentCredit > excess) {
      if (excess <= 0) unidentifiedAlertedCounts.delete(next.id);
      else unidentifiedAlertedCounts.set(next.id, excess);
    }
  }
  // Consume earlier count-only alerts if newly surfaced concrete IDs correspond to them.
  let uncreditedNewIds = newIds;
  if (uncreditedNewIds.length > 0) {
    const credited = unidentifiedAlertedCounts.get(next.id) ?? 0;
    if (credited > 0) {
      const consume = Math.min(credited, uncreditedNewIds.length);
      if (credited - consume <= 0) unidentifiedAlertedCounts.delete(next.id);
      else unidentifiedAlertedCounts.set(next.id, credited - consume);
      uncreditedNewIds = uncreditedNewIds.slice(consume);
    }
  }
  const seenFloor = (seen?.size ?? 0) + (unidentifiedAlertedCounts.get(next.id) ?? 0);
  // When a live thread stream is active, runtime-request.updated carries exact IDs; skip blind count-only alerts to avoid duplicates.
  const countDelta = !liveProjection && hadPending && hasPending && newIds.length === 0
    && nextCount !== null && nextCount > Math.max(beforeCount, seenFloor)
    && (!(ACTIVE_RUN_STATUSES as readonly string[]).includes(nowStatus) || nowStatus === "waiting")
    ? nextCount - Math.max(beforeCount, seenFloor)
    : 0;

  const hasUnseen = allKnownPending.length > 0 ? uncreditedNewIds.length > 0 : !hadPending;
  if (hasPending && (hasUnseen || countDelta > 0)) {
    if (countDelta > 0) {
      unidentifiedAlertedCounts.set(next.id, (unidentifiedAlertedCounts.get(next.id) ?? 0) + countDelta);
    }
    const targetRequestId = uncreditedNewIds.at(-1) ?? allKnownPending.at(-1) ?? next.pendingRuntimeRequest?.id;
    void waitingNotification(next, { requestId: targetRequestId, renotify: hadPending }).catch(() => {});
    return;
  }
  const side = isSideChat(next);
  const terminal = !side && (ACTIVE_RUN_STATUSES as readonly string[]).includes(prev.activityRunStatus ?? prev.status) && (next.status === "completed" || next.status === "failed");
  if (terminal && terminalInterested(next, next.status === "failed")) void completionNotification(next).catch(() => {});
}

async function waitingNotification(thread: ThreadShell, options: { requestId?: string; renotify?: boolean } = {}) {
  const version = bumpWaitingVersion(thread.id);
  const bots = Object.values(get().bots);
  const bound = boundRoutine(thread.id, bots);
  const boundPlace = bound ? routinePlace(bound.task, bound.bot) : null;
  const newThreadInterest = get().tasks.some((task) => task.projectId === thread.projectId && taskMode(task) === "new_thread"
    && get().routineAlerts[task.id]?.alerts?.waiting === true);
  const explicitWaiting = get().tasks.some((task) => task.threadId === thread.id && taskMode(task) !== "new_thread"
    && typeof get().routineAlerts[task.id]?.alerts?.waiting === "boolean");
  const preview = boundPlace === "chat" || newThreadInterest || explicitWaiting ? await previewForThread(thread) : undefined;
  if (waitingNoticeVersions.get(thread.id) !== version) return;
  const routine = previewRoutine(preview, bots, thread.projectId);
  const requestId = options.requestId ?? shellPendingRequestIds(thread)[0] ?? thread.pendingRuntimeRequest?.id;
  if (routine) {
    if (routine.bot.notifications === false) return;
    const alerts = effectiveAlerts(get().routineAlerts[routine.task.id], routinePlace(routine.task, routine.bot));
    if (!alerts.waiting || watchingThread(routine.bot, thread.id)) return;
    return notifyRoutine(routine.bot, routine.task, "waiting", thread.id, "Needs attention", requestId, options.renotify, version);
  }
  const owner = botByThread(thread);
  if (!owner || owner.notifications === false || owner.hidden || watchingThread(owner, thread.id)) return;
  return notify(owner, isSideChat(thread) ? "A side chat is waiting for you" : "Waiting for you", "waiting", thread.id, requestId, options.renotify, version);
}

export function closeAnsweredNotifications() {
  const waits = (state: ReturnType<typeof get>, id: string, thread?: ThreadShell) => threadHasPending(state, id, thread);
  void closeNotifications((tag, body) => {
    const state = get();
    const { threads, bots } = state;
    const id = waitingThread(tag);
    if (id !== null) return !!threads[id] && !waits(state, id, shellWithCard(state, id)) && !waitsOnCard(id);
    const bot = Object.values(bots).find((b) => b.slug === tag);
    if (!bot || !LEGACY_WAITING.has(body)) return false;
    return !Object.values(threads).some((thread) => waits(state, thread.id, thread) && (thread.id === bot.mainThreadId || (isSideChat(thread) && thread.lineage.parentThreadId === bot.mainThreadId)));
  });
}

export async function completionNotification(completed: ThreadShell) {
  const isMain = Object.values(get().bots).some((bot) => bot.mainThreadId === completed.id);
  const preview = isMain ? (await refreshPreviews())[completed.id] : await previewForThread(completed);
  const bots = Object.values(get().bots);
  const routine = previewRoutine(preview, bots, completed.projectId);
  const failed = completed.status === "failed";
  const runStarted = completed.latestRunStartedAt ?? completed.latestRunRequestedAt ?? completed.latestUserMessageAt;
  const fresh = preview?.role === "assistant" && preview.at && (!runStarted || preview.at >= runStarted);
  const current = get().threads[completed.id];
  if (current && current.latestRunId !== completed.latestRunId) return;
  // The run ended on a T3 move or feedback card: that waits on the user, as an approval would.
  const card = !failed ? pendingCardFor(get(), completed.id) ?? preview?.pendingCard ?? null : null;
  if (card && !current?.pendingRuntimeRequest) {
    cardWaits.set(completed.id, completed.latestRunId ?? null);
    return waitingNotification(withPendingCard(completed, card));
  }
  if (routine) {
    // Record the quiet run before any alert switch: a muted routine still must not mark the Bot unread.
    const quiet = !failed && fresh && preview?.pass === true;
    if (quiet && completed.latestRunId) set((s) => ({ quietRuns: { ...s.quietRuns, [completed.id]: completed.latestRunId! } }));
    if (routine.bot.notifications === false) return;
    const alerts = effectiveAlerts(get().routineAlerts[routine.task.id], routinePlace(routine.task, routine.bot));
    if ((failed && !alerts.failed) || (!failed && !alerts.finished)) return;
    if (quiet) return;
    if (watchingThread(routine.bot, completed.id)) return;
    const body = failed ? "The run failed" : fresh ? preview.text.slice(0, 140) : "Finished";
    return notifyRoutine(routine.bot, routine.task, failed ? "failed" : "finished", completed.id, body);
  }
  const bot = botByThread(completed);
  if (!bot || failed || bot.notifications === false || bot.hidden || watchingThread(bot, completed.id)) return;
  return notify(bot, fresh ? preview.text.slice(0, 140) : "Finished", "finished", completed.id);
}

async function notify(bot: Bot, body: string, kind: "finished" | "waiting", threadId: string, request?: string, renotify?: boolean, version?: number) {
  const target = notificationTarget(bot.slug, kind, threadId, request);
  return showNotice(bot, threadId, kind, bot.name, body, target, renotify, version);
}

async function notifyRoutine(bot: Bot, task: ScheduledTask, kind: "finished" | "waiting" | "failed", threadId: string, body: string, request?: string, renotify?: boolean, version?: number) {
  const target = kind === "waiting" ? notificationTarget(bot.slug, "waiting", threadId, request ?? shellWithCard(get(), threadId)?.pendingRuntimeRequest?.id) : { tag: routineTag(task.id), url: appRouteUrl({ bot: bot.slug, ...threadRoute(threadId) }) };
  return showNotice(bot, threadId, kind, `${bot.name} · ${task.title}`, body, target, renotify, version);
}

async function showNotice(bot: Bot, threadId: string, kind: "finished" | "waiting" | "failed", title: string, body: string, target: { tag: string; url: string }, renotify?: boolean, version?: number) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const superseded = () => kind === "waiting" && version !== undefined && waitingNoticeVersions.get(threadId) !== version;
  if (superseded()) return;
  const { title: shownTitle, options } = notificationContent({
    title, body, tag: target.tag, url: target.url,
    icon: `/api/bots/${encodeURIComponent(bot.slug)}/avatar.png`,
    badge: botBadge(bot),
    timestamp: Date.now(),
    ...(renotify ? { renotify: true } : {}),
  });
  const stale = () => {
    const state = get();
    const thread = shellWithCard(state, threadId);
    return kind === "waiting" && ((!threadHasPending(state, threadId, thread) && !waitsOnCard(threadId)) || !!thread?.archivedAt);
  };
  const registration = await navigator.serviceWorker?.getRegistration();
  if (superseded()) return;
  // A live push subscription means the gateway notifies this device through the worker. A page
  // notice here would be a second copy on browsers that ignore the tag (iOS Safari stacks both).
  if (await pushSubscriptionActive(registration)) return;
  if (superseded()) return;
  if (registration) {
    await registration.showNotification(shownTitle, options);
    if (stale()) void closeNotifications((tag) => tag === target.tag);
    return;
  }
  const notification = new Notification(shownTitle, options);
  pageNotices.get(target.tag)?.close();
  pageNotices.set(target.tag, notification);
  notification.onclose = () => { if (pageNotices.get(target.tag) === notification) pageNotices.delete(target.tag); };
  notification.onclick = () => {
    window.focus();
    // The same link a push opens, request card included.
    if (!openAppLink(target.url)) select(bot.slug);
    notification.close();
  };
  if (stale()) notification.close();
}

async function closeNotifications(match: (tag: string, body: string) => boolean) {
  try {
    const registration = typeof navigator === "undefined" ? undefined : await navigator.serviceWorker?.getRegistration();
    for (const [tag, notification] of pageNotices) if (match(tag, notification.body)) notification.close();
    if (!registration?.getNotifications) return;
    for (const notification of await registration.getNotifications()) if (match(notification.tag, notification.body)) notification.close();
  } catch { /* A closed or unsupported notification is not an error worth showing. */ }
}

export const closeThreadNotices = (threadId: string) => void closeNotifications((tag) => waitingThread(tag) === threadId);

export function requestNotificationPermission() {
  if (pushTurnedOff()) return;
  void enablePushNotifications();
}
