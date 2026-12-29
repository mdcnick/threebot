import { botScopedKey, isSettled } from "./botThreads";
import type { RoomSummary } from "./rooms";
import { ROUTINE_THREAD_PREFIX } from "./routineAlerts";
import { isDrawingJob, isSideChat } from "./sideChats";
import { threadKey, threadTarget } from "./t3";
import type { Bot, ScheduledTask, ThreadShell } from "./types";
import { isWorkflowStep } from "./workflowSteps";

// A topic is one more conversation with a Bot: an ordinary top-level T3 thread in the Bot's own project,
// beside its main chat. Threebot stores nothing about it; the shell says it all,
// except for a routine's run the user replied to, which the gateway recognizes (`routineCandidates`).

export type Topic = {
  /** The store's key: on a paired machine the shell's own id may lack the machine. */
  key: string;
  thread: ThreadShell;
  /** Settled in T3. */
  closed: boolean;
  /** When something last happened in it; opening it doesn't count. */
  at: string;
};

type Threads = Record<string, ThreadShell>;
type TopicBot = Pick<Bot, "adopted" | "projectId" | "mainThreadId" | "workspaceRoot" | "environmentId" | "activeEnvironmentId" | "placements">;

const folder = (path: string) => path.replace(/[\\/]+$/, "");
const environmentOf = (bot: TopicBot) => threadTarget(botScopedKey(bot, bot.projectId ?? "")).environmentId;
const hostKey = (environmentId: string | undefined, threadId: string) => threadKey({ threadId, environmentId: environmentId === "local" ? undefined : environmentId });

/** The same rule T3 Code uses: messages arrived, and none was written by a person (a routine, another Bot, a room). */
const onlyAutomation = (thread: ThreadShell) => thread.latestUserMessageAt
  ? thread.latestUserAuthoredMessageAt === null
  : thread.createdBy === "agent" || thread.createdBy === "system";

/** Whether this thread is one of the Bot's topics, as far as its shell can tell. */
export function isTopicThread(bot: TopicBot, key: string, thread: ThreadShell | undefined): thread is ThreadShell {
  if (!thread || bot.adopted || !bot.projectId || !bot.mainThreadId || thread.projectId !== bot.projectId) return false;
  if (threadTarget(key).environmentId !== environmentOf(bot) || key === botScopedKey(bot, bot.mainThreadId)) return false;
  // Where the Bot lived before, its main conversation was a main conversation too.
  if (Object.values(bot.placements ?? {}).some((place) => hostKey(place.environmentId, place.mainThreadId) === key)) return false;
  if (thread.archivedAt || thread.delegatedFrom || thread.lineage?.relationshipToParent === "subagent" || isSideChat(thread) || isWorkflowStep(thread)) return false;
  if (isDrawingJob(thread) || threadTarget(key).threadId.startsWith(ROUTINE_THREAD_PREFIX)) return false;
  // Moved to another machine: T3 takes no more work here.
  if ((thread.handoff as { state?: unknown } | null | undefined)?.state === "departed") return false;
  // A worktree of its own is another folder: it has neither the Bot's memory nor its files.
  if (thread.worktreePath && folder(thread.worktreePath) !== folder(bot.workspaceRoot)) return false;
  return !onlyAutomation(thread);
}

/**
 * Topics that may be a routine's run the user replied to: bound to a routine, or named like one, as T3 names
 * the threads it starts. Neither proves it (a routine can run in a topic), so the gateway reads their first run.
 */
export function mayBeRoutineRun(key: string, thread: ThreadShell, tasks: readonly ScheduledTask[]) {
  const { environmentId, threadId } = threadTarget(key);
  return !!thread.latestRunId && tasks.some((task) => task.projectId === thread.projectId
    && threadTarget(hostKey(task.environmentId, threadId)).environmentId === environmentId
    && (task.threadId === threadId || task.title === thread.title));
}

const activityAt = (thread: ThreadShell) => [thread.latestUserMessageAt, thread.latestRunCompletedAt, thread.latestRunStartedAt]
  .reduce<string>((latest, at) => at && at > latest ? at : latest, thread.createdAt);

/**
 * The Bot's topics, open ones first and newest first within each, and the ones whose first run the gateway still
 * has to look at (held back until it answers). `origins`: whether a routine started the thread; null when the gateway couldn't say, which keeps it listed.
 * `settlesQuiet` (Labs → Settle Bot threads) settles every quiet thread, so settled says nothing about a topic then.
 * `mains`: every Bot's main conversation, since two Bots can share a project and each keeps its own.
 */
export function botTopics(bot: TopicBot, { threads, tasks, rooms, origins, settlesQuiet = false, mains }: {
  threads: Threads; tasks: readonly ScheduledTask[]; rooms: Record<string, Pick<RoomSummary, "threadIds">>; origins: Readonly<Record<string, boolean | null>>; settlesQuiet?: boolean; mains?: ReadonlySet<string>;
}): { topics: Topic[]; unchecked: string[] } {
  if (bot.adopted || !bot.projectId) return { topics: [], unchecked: [] };
  const roomThreads = new Set(Object.values(rooms).flatMap((room) => room.threadIds ?? []));
  const topics: Topic[] = [], unchecked: string[] = [];
  for (const [key, thread] of Object.entries(threads)) {
    if (!isTopicThread(bot, key, thread) || mains?.has(key) || roomThreads.has(threadTarget(key).threadId)) continue;
    // What the gateway already said stands, also after its routine is renamed or deleted.
    const started = origins[key];
    if (started) continue;
    if (mayBeRoutineRun(key, thread, tasks)) {
      if (started == null) unchecked.push(key);
      if (started === undefined) continue;
    }
    topics.push({ key, thread, closed: !settlesQuiet && isSettled(thread), at: activityAt(thread) });
  }
  return { topics: topics.sort((a, b) => Number(a.closed) - Number(b.closed) || b.at.localeCompare(a.at) || a.key.localeCompare(b.key)), unchecked };
}
