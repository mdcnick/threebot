import type { Bot, ThreadShell } from "./types";

/**
 * One notification dot per Bot or thread, chosen from the three semantic states. The colour is a
 * presentation detail: every surface also puts these words in its accessible name.
 *
 * - needs_you (amber): a card waits on the user. Only answering it clears the dot.
 * - failed (coral): the turn failed or stopped with an error. Once seen it stays, dimmed.
 * - unread (ink): a reply has not been visibly opened.
 *
 * When several apply, needs_you wins over failed, and failed over unread.
 */
export type NotificationDotState = "needs_you" | "failed" | "unread";
export type NotificationDot = {
  state: NotificationDotState;
  /** Failed only: the user has looked since the failure. It dims but does not disappear. */
  seen: boolean;
};

export const DOT_LABEL: Readonly<Record<NotificationDotState, string>> = {
  needs_you: "needs your reply",
  failed: "failed",
  unread: "unread",
};

const WORKING_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/** Whether the spinner belongs on the row beside its dot. */
export function isThreadWorking(thread: ThreadShell | undefined): boolean {
  return !!thread && WORKING_STATUSES.has(thread.activityRunStatus ?? thread.status);
}

function unreadAt(thread: ThreadShell): string | null {
  // Older servers omit latestRunCompletedAt; then an assistant reply is the newest news.
  if (thread.latestRunCompletedAt !== undefined) return thread.latestRunCompletedAt;
  const last = thread.latestVisibleMessage;
  return last?.role === "assistant" ? last.updatedAt : null;
}

function failureAt(thread: ThreadShell): string | null {
  if (thread.status !== "failed" && thread.activityRunStatus !== "failed" && !thread.lastErrorClass) return null;
  return thread.latestRunCompletedAt ?? thread.latestRunStartedAt ?? thread.updatedAt;
}

const after = (stamp: string | null, visited: string | null | undefined) => !!stamp && (!visited || Date.parse(stamp) > Date.parse(visited));

/** The newest reply or failure, so a receipt retries on news but not when the user marks a chat unread. */
export function threadNewsAt(thread: ThreadShell | undefined): string | null {
  if (!thread) return null;
  const reply = unreadAt(thread), failure = failureAt(thread);
  if (!reply || !failure) return reply ?? failure;
  return Date.parse(failure) > Date.parse(reply) ? failure : reply;
}

export function threadNeedsRead(thread: ThreadShell | undefined): boolean {
  if (!thread || thread.archivedAt) return false;
  if (after(unreadAt(thread), thread.lastVisitedAt)) return true;
  return !isThreadWorking(thread) && after(failureAt(thread), thread.lastVisitedAt);
}

export type DotContext = {
  /** The chat is visibly on screen, so ink and coral's seen state are settled without a dot. */
  viewed?: boolean;
  /** A routine's quiet (pass) run: nothing to read, so no ink. Amber and coral still show. */
  quiet?: boolean;
};

const USER_FACING_KINDS = new Set([
  "user_input", "command", "file-change", "file_change", "file-read", "file_read",
  "permission", "mcp-elicitation", "mcp_elicitation", "approval", "secret", "auth_refresh",
]);
const isUserFacingShellRequest = (req: { kind?: unknown; status?: unknown; responseCapability?: { type?: unknown } | null } | null | undefined) =>
  !!req
  && (req.status === undefined || req.status === "pending")
  && req.responseCapability?.type !== "not_resumable"
  && (typeof req.kind !== "string" || !req.kind || USER_FACING_KINDS.has(req.kind));

/** The highest-priority dot a thread contributes, or null when it has nothing to say. */
export function threadDot(thread: ThreadShell | undefined, { viewed = false, quiet = false }: DotContext = {}): NotificationDot | null {
  if (!thread || thread.archivedAt) return null;
  if (
    isUserFacingShellRequest(thread.pendingRuntimeRequest)
    || (Array.isArray(thread.pendingRuntimeRequests) && thread.pendingRuntimeRequests.some(isUserFacingShellRequest))
    || (Array.isArray(thread.pendingQuestionRequestIds) && thread.pendingQuestionRequestIds.some((id) => typeof id === "string" && id.length > 0))
  ) return { state: "needs_you", seen: false };
  const working = isThreadWorking(thread);
  const failed = failureAt(thread);
  if (!working && failed) return { state: "failed", seen: viewed || !after(failed, thread.lastVisitedAt) };
  if (!viewed && !quiet && after(unreadAt(thread), thread.lastVisitedAt)) return { state: "unread", seen: false };
  return null;
}

/** Words for the row's accessible name. Never rely on the dot's colour. */
export function notificationStateWords(dot: NotificationDot | null | undefined, working: boolean): string {
  return [dot ? DOT_LABEL[dot.state] : null, working ? "working" : null].filter(Boolean).join(", ");
}

export function notificationStateSuffix(dot: NotificationDot | null | undefined, working: boolean): string {
  const words = notificationStateWords(dot, working);
  return words ? `, ${words}` : "";
}

/** The state a row's controls need, so the selector is decided once per render. */
export type ChatSurface = {
  selected: string | null;
  selectedThreadId: string | null;
  exchangeBotSlug: string | null;
  dialog: unknown;
  detailsOpen: boolean;
  page?: string | null;
};

/** The thread id inside a store key; lib/t3's threadTarget, kept here so this module stays dependency-free. */
const plainThreadId = (key: string) => { const match = /^environment:[^:]+:(.+)$/.exec(key); return match ? decodeURIComponent(match[1]) : key; };

export type ChatVisibility = { visible: boolean; narrow: boolean };

/**
 * Whether this Bot's chat (or one of its threads) is actually on screen. A hidden tab, a modal, a
 * narrow-screen Details drawer or another page all obscure it; a wide desktop Details panel does not.
 */
export function chatOnScreen(surface: ChatSurface, bot: Pick<Bot, "slug" | "mainThreadId">, threadId: string, { visible, narrow }: ChatVisibility): boolean {
  if (!visible || surface.dialog !== null || surface.page || surface.exchangeBotSlug) return false;
  if (surface.selected !== bot.slug && surface.selected !== `archived:${bot.mainThreadId}`) return false;
  if (narrow && surface.detailsOpen) return false;
  // A Bot on another machine keys its chat as environment + thread id; the main chat matches either form.
  if (surface.selectedThreadId) return surface.selectedThreadId === threadId;
  return !!bot.mainThreadId && plainThreadId(threadId) === bot.mainThreadId;
}
