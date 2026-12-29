import { deliverCommand, settleWorkReceipt, type MessageCommand } from "./messageDelivery";
export { messageCommand, type WorkAttachment } from "./messageDelivery";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { automatedMessage } from "./automatedMessage";
import { createStreamHub } from "./streamHub";
import { environmentT3, threadClient, threadKey, threadTarget, uuid, type StreamHandle } from "./t3";

// The v0.1.5 projection is returned directly by RPC, wrapped by the stream.
// Decode only fields used here; do not opt into compact/deduplicated bodies.
export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}
const rows = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string =>
  typeof value === "string" ? value : "";
const number = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
export type WorkRun = {
  id: string;
  status: string;
  ordinal: number;
  queuePosition: number | null;
  queueHeld: boolean;
  userMessageId: string;
};
export type WorkMessage = {
  id: string;
  text: string;
  attachments: { name: string }[];
  createdBy?: string;
  creationSource?: string;
  scheduledTaskId?: string;
  senderThreadId?: string;
};
export type PlanStep = { id: string; text: string; status: string };
export type WorkPlan = {
  id: string;
  status: string;
  detailInTurnItem?: boolean;
  runId?: string;
  updatedAt?: string;
  /** Internal monotonic turn version when this plan was last updated on the live stream. */
  turnVersion?: number;
} & (
  | { kind: "todo_list"; steps: PlanStep[]; explanation: string }
  | { kind: "proposed_plan"; markdown: string }
);
export type WorkGoal = {
  objective: string;
  status: string;
  tokensUsed: number | null;
  tokenBudget: number | null;
  timeUsedSeconds: number | null;
};
export type Checkpoint = {
  id: string;
  scopeId: string;
  status: string;
  turn: number | null;
  files: { path: string; additions: number; deletions: number }[];
};
export type WorkPR = {
  host: string;
  repository: string;
  number: number;
  url: string;
  title: string;
  state: string;
  draft: boolean;
  checks: string;
  review: string;
  watching: boolean;
  layers: { number: number; state: string; branch: string }[];
};
type GoalSource = {
  id: string;
  instance: string;
  driver: string;
  updatedAt: string;
  goal: WorkGoal | null;
  background: boolean;
};
export type WorkState = {
  loaded: boolean;
  error: boolean;
  runs: WorkRun[];
  messages: WorkMessage[];
  plans: WorkPlan[];
  checkpoints: Checkpoint[];
  goals: GoalSource[];
  instance: string;
  activeProviderThreadId: string;
  projectId: string;
  pullRequests: WorkPR[];
  /** The latest rollback that failed, matched to the command that asked for it. */
  rollbackFailure: { requestId: string; message: string } | null;
  background: boolean;
  children: { id: string; status: string; parked?: boolean }[];
  planTurnVersion: number;
};
export const emptyWorkState = (): WorkState => ({
  loaded: false,
  error: false,
  runs: [],
  messages: [],
  plans: [],
  checkpoints: [],
  goals: [],
  instance: "",
  activeProviderThreadId: "",
  projectId: "",
  pullRequests: [],
  rollbackFailure: null,
  background: false,
  children: [],
  planTurnVersion: 0,
});
const DONE_PLAN_STEP_STATUSES = new Set(["completed", "done"]);
const FINISHED_PLAN_STEP_STATUSES = new Set(["completed", "done", "skipped", "cancelled", "canceled"]);
const TERMINAL_PLAN_STATUSES = new Set(["completed", "done", "cancelled", "canceled"]);

export function isPlanStepDone(status: string): boolean {
  return DONE_PLAN_STEP_STATUSES.has(status.toLowerCase());
}

export function isPlanStepFinished(status: string): boolean {
  return FINISHED_PLAN_STEP_STATUSES.has(status.toLowerCase());
}

export function isPlanComplete(plan: WorkPlan): boolean {
  if (plan.kind !== "todo_list") return false;
  if (plan.steps.length === 0) return TERMINAL_PLAN_STATUSES.has(plan.status.toLowerCase());
  return plan.steps.every((step) => isPlanStepFinished(step.status));
}

export function latestPlanSnapshot(
  itemPlan: WorkPlan | null,
  artifactPlan: WorkPlan | undefined,
): WorkPlan | null {
  if (!artifactPlan) return itemPlan;
  if (!itemPlan) return artifactPlan;
  if (artifactPlan.updatedAt && itemPlan.updatedAt) {
    if (artifactPlan.updatedAt > itemPlan.updatedAt) return artifactPlan;
    if (itemPlan.updatedAt > artifactPlan.updatedAt) return itemPlan;
  }
  return !artifactPlan.detailInTurnItem ? artifactPlan : itemPlan;
}

export function decodePlan(value: unknown): WorkPlan | null {
  const r = record(value),
    id = text(r.planId) || text(r.id),
    kind = r.kind ?? r.type;
  if (!id) return null;
  const base = {
    id,
    status: text(r.status) || "unknown",
    detailInTurnItem: r.detailInTurnItem === true,
    ...(text(r.runId) ? { runId: text(r.runId) } : {}),
    ...(text(r.updatedAt) ? { updatedAt: text(r.updatedAt) } : {}),
  };
  if (kind === "proposed_plan" && typeof r.markdown === "string")
    return { ...base, kind, markdown: r.markdown };
  if (kind === "todo_list" && Array.isArray(r.steps))
    return {
      ...base,
      kind,
      explanation: text(r.explanation),
      steps: r.steps.flatMap((value) => {
        const s = record(value);
        return typeof s.id === "string" &&
          typeof s.text === "string" &&
          typeof s.status === "string"
          ? [{ id: s.id, text: s.text, status: s.status }]
          : [];
      }),
    };
  return null;
}
function decodeRun(value: unknown): WorkRun | null {
  const r = record(value);
  return typeof r.id === "string" && typeof r.status === "string"
    ? {
        id: r.id,
        status: r.status,
        ordinal: number(r.ordinal) ?? 0,
        queuePosition: number(r.queuePosition),
        queueHeld: r.queueHeld === true,
        userMessageId: text(r.userMessageId),
      }
    : null;
}
function decodeMessage(value: unknown): WorkMessage | null {
  const r = record(value);
  return typeof r.id === "string"
    ? {
        id: r.id,
        text: text(r.text),
        attachments: rows(r.attachments).map((a) => ({
          name: text(record(a).name) || "Attachment",
        })),
        createdBy: text(r.createdBy) || undefined,
        creationSource: text(r.creationSource) || undefined,
        scheduledTaskId: text(r.scheduledTaskId) || undefined,
        senderThreadId: text(r.senderThreadId) || undefined,
      }
    : null;
}
function decodeCheckpoint(value: unknown): Checkpoint | null {
  const r = record(value);
  if (typeof r.id !== "string" || typeof r.scopeId !== "string") return null;
  return {
    id: r.id,
    scopeId: r.scopeId,
    status: text(r.status),
    // v0.1.5 uses explicit null for the thread-start checkpoint (turn zero).
    // A missing field is different: that server has not supplied the range.
    turn: r.appRunOrdinal === null ? 0 : number(r.appRunOrdinal),
    files: rows(r.files).flatMap((value) => {
      const f = record(value);
      return typeof f.path === "string"
        ? [
            {
              path: f.path,
              additions: number(f.additions) ?? 0,
              deletions: number(f.deletions) ?? 0,
            },
          ]
        : [];
    }),
  };
}
function decodeRollbackFailure(value: unknown): WorkState["rollbackFailure"] {
  const r = record(value);
  const requestId = text(r.requestId);
  return requestId ? { requestId, message: text(r.message) } : null;
}
function decodeGoalSource(value: unknown): GoalSource | null {
  const r = record(value),
    g = record(r.goal);
  if (typeof r.id !== "string") return null;
  const goal =
    typeof g.objective === "string" && typeof g.status === "string"
      ? {
          objective: g.objective,
          status: g.status,
          tokensUsed: number(g.tokensUsed),
          tokenBudget: number(g.tokenBudget),
          timeUsedSeconds: number(g.timeUsedSeconds),
        }
      : null;
  return {
    id: r.id,
    driver: text(r.driver),
    instance: text(r.providerInstanceId),
    updatedAt: text(r.updatedAt),
    goal,
    background: rows(r.pendingBackgroundTasks).length > 0,
  };
}
export function decodePR(value: unknown): WorkPR | null {
  const r = record(value),
    s = record(r.snapshot),
    stack = record(r.stack),
    n = number(r.number);
  if (
    typeof r.host !== "string" ||
    typeof r.repository !== "string" ||
    !n ||
    typeof r.url !== "string" ||
    !/^https?:\/\//.test(r.url) ||
    r.source === "stack-dismissed"
  )
    return null;
  return {
    host: r.host,
    repository: r.repository,
    number: n,
    url: r.url,
    title: text(s.title),
    state: text(s.state) || "unknown",
    draft: s.isDraft === true,
    checks: text(s.checksState),
    review: text(s.reviewDecision),
    watching: r.watch != null,
    layers: rows(stack.layers).flatMap((value) => {
      const layer = record(value),
        num = number(layer.number);
      return num
        ? [
            {
              number: num,
              state: text(layer.state) || "unknown",
              branch: text(layer.headBranch),
            },
          ]
        : [];
    }),
  };
}
function decoded<T>(value: unknown, parse: (value: unknown) => T | null): T[] {
  return rows(value).flatMap((v) => {
    const parsed = parse(v);
    return parsed === null ? [] : [parsed];
  });
}
export function decodeWorkProjection(value: unknown, environmentId?: string): WorkState {
  const p = record(value),
    thread = record(p.thread);
  if (typeof thread.id !== "string" || !Array.isArray(p.runs))
    throw new Error("Conversation work unavailable");
  const sortedTurnItems = [...rows(p.turnItems)].sort((a, b) => {
    const ar = record(a),
      br = record(b);
    return (
      (number(ar.ordinal) ?? 0) - (number(br.ordinal) ?? 0) ||
      text(ar.startedAt).localeCompare(text(br.startedAt))
    );
  });
  const itemPlans = sortedTurnItems.flatMap((item) => {
    const plan = decodePlan(item);
    return plan ? [plan] : [];
  });
  const rawPlans = rows(p.plans);
  const plans = decoded(p.plans, decodePlan).map((plan) => {
    const raw = record(
      rawPlans.find(
        (value) => (text(record(value).planId) || text(record(value).id)) === plan.id,
      ),
    );
    const latestItem = itemPlans.findLast((item) => item.id === plan.id);
    if (!latestItem) return plan;
    if (raw.detailInTurnItem === true) return latestItem;
    if (latestItem.updatedAt && (!plan.updatedAt || latestItem.updatedAt > plan.updatedAt))
      return latestItem;
    return plan;
  });
  const children = decoded(p.subagents, decodeChild),
    goals = decoded(p.providerThreads, decodeGoalSource);
  return {
    loaded: true,
    error: false,
    runs: decoded(p.runs, decodeRun),
    messages: decoded(
      rows(p.messages).filter((value) => record(value).role === "user"),
      decodeMessage,
    ),
    plans,
    checkpoints: decoded(p.checkpoints, decodeCheckpoint),
    goals,
    instance: text(record(thread.modelSelection).instanceId),
    activeProviderThreadId: text(thread.activeProviderThreadId),
    projectId: text(thread.projectId) && threadKey({ threadId: text(thread.projectId), environmentId }),
    pullRequests: decoded(thread.pullRequests, decodePR),
    rollbackFailure: decodeRollbackFailure(thread.rollbackFailure),
    background:
      children.some((child) => childActive(child.status)) ||
      goals.some((source) => source.background),
    children,
    planTurnVersion: 0,
  };
}
const childActive = (status: string) =>
  ["pending", "running", "waiting"].includes(status);
function decodeChild(value: unknown) {
  const r = record(value);
  return typeof r.id === "string" && typeof r.status === "string"
    ? { id: r.id, status: r.status, ...(r.parked === true ? { parked: true } : {}) }
    : null;
}
function replace<T extends { id: string }>(values: T[], next: T | null): T[] {
  if (!next) return values;
  const current = values.find((value) => value.id === next.id);
  if (JSON.stringify(current) === JSON.stringify(next)) return values;
  return current
    ? values.map((value) => (value.id === next.id ? next : value))
    : [...values, next];
}
function upsertLatest<T extends { id: string }>(values: T[], next: T | null): T[] {
  if (!next) return values;
  const current = values.find((value) => value.id === next.id);
  if (
    current &&
    values[values.length - 1] === current &&
    JSON.stringify(current) === JSON.stringify(next)
  )
    return values;
  return [...values.filter((value) => value.id !== next.id), next];
}
function latestNonQueuedRun<T extends { id: string; status: string; ordinal: number }>(
  runs: readonly T[],
): T | undefined {
  let latest: T | undefined;
  for (const run of runs) {
    if (run.status === "queued") continue;
    if (!latest || run.ordinal >= latest.ordinal) latest = run;
  }
  return latest;
}
function isHumanWorkMessage(message: WorkMessage): boolean {
  return !message.scheduledTaskId && !message.senderThreadId && message.createdBy !== "agent";
}
/** Unrelated text/tool deltas keep the identical snapshot and do not render cards. */
export function reduceWorkEvent(state: WorkState, value: unknown): WorkState {
  const event = record(value),
    p = record(event.payload);
  let patch: Partial<WorkState> = {};
  switch (event.type) {
    case "run.created":
    case "run.updated": {
      const runs = replace(state.runs, decodeRun(p));
      const prevLatest = latestNonQueuedRun(state.runs);
      const nextLatest = latestNonQueuedRun(runs);
      const advancedTurn = Boolean(
        nextLatest &&
          nextLatest.id !== prevLatest?.id &&
          (!prevLatest || nextLatest.ordinal >= prevLatest.ordinal),
      );
      patch = {
        runs,
        ...(advancedTurn ? { planTurnVersion: state.planTurnVersion + 1 } : {}),
      };
      break;
    }
    case "message.updated": {
      // Only queued prompts belong to these cards; assistant streaming is ignored.
      if (p.role !== "user") return state;
      const decodedMessage = decodeMessage(p);
      const isNewHuman = Boolean(
        decodedMessage &&
          !state.messages.some((m) => m.id === decodedMessage.id) &&
          isHumanWorkMessage(decodedMessage),
      );
      patch = {
        messages: replace(state.messages, decodedMessage),
        ...(isNewHuman && !activeWork(state)
          ? { planTurnVersion: state.planTurnVersion + 1 }
          : {}),
      };
      break;
    }
    case "plan.updated": {
      const decodedPlan = decodePlan(p);
      const active = activeWork(state);
      const stamped = decodedPlan
        ? {
            ...decodedPlan,
            ...(!decodedPlan.runId && active ? { runId: active.id } : {}),
            turnVersion: state.planTurnVersion,
          }
        : null;
      patch = { plans: upsertLatest(state.plans, stamped) };
      break;
    }
    case "turn-item.updated": {
      if (p.type !== "todo_list" && p.type !== "proposed_plan") return state;
      const decodedPlan = decodePlan(p);
      if (!decodedPlan) return state;
      const active = activeWork(state);
      const stamped = {
        ...decodedPlan,
        ...(!decodedPlan.runId && active ? { runId: active.id } : {}),
        turnVersion: state.planTurnVersion,
      };
      patch = { plans: upsertLatest(state.plans, stamped) };
      break;
    }
    case "checkpoint.captured":
      patch = { checkpoints: replace(state.checkpoints, decodeCheckpoint(p)) };
      break;
    case "provider-thread.updated": {
      const next = decodeGoalSource(p),
        previous = state.goals.find((source) => source.id === next?.id);
      const goals =
        previous &&
        next &&
        JSON.stringify({ ...previous, updatedAt: "" }) ===
          JSON.stringify({ ...next, updatedAt: "" })
          ? state.goals
          : replace(state.goals, next);
      patch = {
        goals,
        background:
          state.children.some((child) => childActive(child.status)) ||
          goals.some((source) => source.background),
      };
      break;
    }
    case "subagent.updated": {
      const children = replace(state.children, decodeChild(p));
      patch = {
        children,
        background:
          children.some((child) => childActive(child.status)) ||
          state.goals.some((source) => source.background),
      };
      break;
    }
    case "thread.pull-request-link-updated": {
      const pr = decodePR(p);
      const previous = state.pullRequests.filter(
        (pr) =>
          !(
            pr.host === p.host &&
            pr.repository === p.repository &&
            pr.number === p.number
          ),
      );
      patch = { pullRequests: pr ? [...previous, pr] : previous };
      break;
    }
    default:
      if (
        typeof event.type === "string" &&
        event.type.startsWith("thread.") &&
        typeof p.id === "string"
      ) {
        if ("pullRequests" in p)
          patch.pullRequests = decoded(p.pullRequests, decodePR);
        if ("modelSelection" in p)
          patch.instance = text(record(p.modelSelection).instanceId);
        if ("activeProviderThreadId" in p)
          patch.activeProviderThreadId = text(p.activeProviderThreadId);
        if ("rollbackFailure" in p)
          patch.rollbackFailure = decodeRollbackFailure(p.rollbackFailure);
      } else return state;
  }
  return Object.entries(patch).every(
    ([key, value]) =>
      JSON.stringify(record(state)[key]) === JSON.stringify(value),
  )
    ? state
    : { ...state, ...patch };
}
export function queuedWork(state: WorkState) {
  return state.runs
    .filter((run) => run.status === "queued")
    .sort(
      (a, b) =>
        (a.queuePosition ?? Infinity) - (b.queuePosition ?? Infinity) ||
        a.ordinal - b.ordinal,
    )
    .map((run) => ({
      run,
      message:
        state.messages.find((message) => message.id === run.userMessageId) ??
        null,
    }));
}
export type QueuedSender = { kind: "routine" | "agent" | "server"; label: string; text: string };
/** Null for your own messages. Anything else folds to one line naming where it came from. */
export function queuedSender(
  message: WorkMessage | null,
  names: { routine: (id: string) => string | undefined; thread: (id: string) => string | undefined },
  /** The thread this queue belongs to (no machine prefix): a message it sent itself names this chat (#555). */
  selfThreadId?: string | null,
): QueuedSender | null {
  if (!message) return null;
  if (message.scheduledTaskId)
    return { kind: "routine", label: names.routine(message.scheduledTaskId) ?? "Routine", text: message.text };
  const automated = automatedMessage(message);
  if (automated) return { kind: "agent", label: automated.from, text: automated.text };
  if (message.senderThreadId || (message.createdBy === "agent" && message.creationSource !== "server")) {
    const prefix = /^From ([^:\n]{1,60}):\s*/.exec(message.text);
    if (selfThreadId && message.senderThreadId === selfThreadId) return { kind: "agent", label: "This chat", text: prefix ? message.text.slice(prefix[0].length) : message.text };
    const named = message.senderThreadId ? names.thread(message.senderThreadId) : undefined;
    return { kind: "agent", label: named ?? prefix?.[1] ?? "Another thread", text: prefix ? message.text.slice(prefix[0].length) : message.text };
  }
  return message.createdBy === "agent" ? { kind: "server", label: "T3 Code", text: message.text } : null;
}
export const activeWork = (state: WorkState) =>
  state.runs.findLast((run) =>
    ["preparing", "starting", "running", "waiting"].includes(run.status),
  );
export function activeFooterTodoPlan(
  state: WorkState,
  threadItems?: Record<
    string,
    {
      id: string;
      type: string;
      planId?: string;
      runId?: string | null;
      ordinal: number;
      startedAt?: string | null;
      updatedAt?: string;
      createdBy?: string;
      scheduledTaskId?: string;
      senderThreadId?: string;
      idleCompaction?: unknown;
    }
  >,
  threadRuns?: Record<string, { id: string; status: string; ordinal: number }>,
): WorkPlan | null {
  const latest = state.plans.findLast((plan) => plan.kind === "todo_list");
  if (!latest || isPlanComplete(latest)) return null;
  if ((latest.turnVersion ?? 0) < state.planTurnVersion) return null;
  const allRuns: Array<{ id: string; status: string; ordinal: number }> = [
    ...state.runs,
    ...(threadRuns ? Object.values(threadRuns) : []),
  ];
  const latestRun = latestNonQueuedRun(allRuns);
  if (latest.runId && latestRun && latest.runId !== latestRun.id) return null;
  if (threadItems) {
    const items = Object.values(threadItems);
    const latestUser = items
      .filter(
        (item) =>
          item.type === "user_message" &&
          !item.scheduledTaskId &&
          !item.senderThreadId &&
          item.createdBy !== "agent" &&
          typeof item.idleCompaction !== "string",
      )
      .sort((a, b) => b.ordinal - a.ordinal)[0];
    if (latestUser) {
      if (latest.runId && latestUser.runId && latestUser.runId !== latest.runId) return null;
      const latestMatchingItem = items
        .filter(
          (item) =>
            item.type === "todo_list" &&
            (item.planId === latest.id || item.id === latest.id),
        )
        .sort((a, b) => b.ordinal - a.ordinal)[0];
      const userAt = latestUser.startedAt ?? latestUser.updatedAt ?? "";
      if (latestMatchingItem && latestUser.ordinal > latestMatchingItem.ordinal) {
        if (!latest.updatedAt || !userAt || latest.updatedAt <= userAt) return null;
      }
      if (!latest.runId && !latestMatchingItem && latest.updatedAt && userAt && latest.updatedAt < userAt) {
        return null;
      }
    }
  }
  return latest;
}
export function checkpointReverted(
  state: WorkState,
  checkpoint: Checkpoint,
): boolean {
  const turn = checkpoint.turn;
  if (turn === null || state.rollbackFailure !== null) return false;
  const later = state.runs.filter(
    (run) => run.ordinal > turn && run.status !== "queued",
  );
  return later.length > 0 && later.every((run) => run.status === "rolled_back");
}
export function currentGoal(state: WorkState) {
  return (
    state.goals.find((source) => source.id === state.activeProviderThreadId) ??
    state.goals
      .filter((source) => source.instance === state.instance)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0] ??
    null
  );
}
export function goalControls(driver: string, goal: WorkGoal | null) {
  if (!goal || !["codex", "claudeAgent"].includes(driver)) return [];
  return driver === "codex"
    ? [
        ...(goal.status === "complete"
          ? []
          : [goal.status === "paused" ? "resume" : "pause"]),
        "clear",
      ]
    : ["clear"];
}

// Every conversation's work stream goes through one hub: views of one thread share a single stream,
// each transport gets one reconnect hook while it carries any, and the last view to leave cancels it.
const workStreams = createStreamHub<null>();
/** Conversations nobody views keep their last state for an instant reopen, up to this many. */
export const IDLE_RUNTIME_WORK = 8;
class RuntimeWork {
  private state = emptyWorkState();
  private listeners = new Set<() => void>();
  private release: (() => void) | null = null;
  private generation = 0;
  private revision = 0;
  constructor(readonly threadId: string) {}
  get viewed() { return this.listeners.size > 0; }
  getSnapshot = () => this.state;
  private update(state: WorkState) {
    if (state === this.state) return;
    this.revision++;
    this.state = state;
    this.listeners.forEach((fn) => fn());
  }
  refresh = async () => {
    const generation = this.generation;
    const revision = this.revision;
    const target = threadTarget(this.threadId);
    const projection = await environmentT3(target.environmentId).call<unknown>(
      "orchestration.getThreadProjection",
      { threadId: target.threadId },
    );
    if (generation === this.generation && revision === this.revision)
      this.update(decodeWorkProjection(projection, target.environmentId));
  };
  private open = (): StreamHandle => {
    const generation = ++this.generation;
    const target = threadTarget(this.threadId);
    const stream = environmentT3(target.environmentId).stream(
      "orchestration.subscribeThread",
      { threadId: target.threadId, requestCompletionMarker: true, acceptBoundedSnapshot: true },
      (value: unknown) => {
        if (generation !== this.generation) return;
        const r = record(value);
        try {
          if (r.kind === "snapshot")
            this.update(decodeWorkProjection(r.projection, target.environmentId));
          else if (r.kind === "event")
            this.update(reduceWorkEvent(this.state, r.event));
        } catch {
          this.update({ ...this.state, error: true });
        }
      },
    );
    void stream.done.catch(() => {
      if (generation === this.generation)
        this.update({ ...this.state, error: true });
    });
    return stream;
  };
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) {
      viewedWork(this);
      // The hub reopens a dead stream on reconnect; one queued before the socket opened is live and stays.
      this.release = workStreams.retain(`work:${this.threadId}`, { client: threadClient(this.threadId), data: null, open: this.open }).release;
    }
    return () => {
      if (!this.listeners.delete(listener) || this.listeners.size) return;
      ++this.generation;
      this.release?.();
      this.release = null;
      idleWork(this);
    };
  };
}
const work = new Map<string, RuntimeWork>();
export function runtimeWork(threadId: string) {
  let value = work.get(threadId);
  if (!value) {
    value = new RuntimeWork(threadId);
    work.set(threadId, value);
    trimIdleWork();
  }
  return value;
}
/** A viewed conversation is always the one `runtimeWork` returns, even if it was trimmed between render and commit. */
function viewedWork(value: RuntimeWork) {
  if (!work.has(value.threadId)) work.set(value.threadId, value);
}
/** The most recently left conversation is the last one trimmed. */
function idleWork(value: RuntimeWork) {
  if (work.get(value.threadId) !== value) return;
  work.delete(value.threadId);
  work.set(value.threadId, value);
  trimIdleWork();
}
function trimIdleWork() {
  let idle = 0;
  for (const value of work.values()) if (!value.viewed) idle++;
  for (const [threadId, value] of work) {
    if (idle <= IDLE_RUNTIME_WORK) break;
    if (value.viewed) continue;
    work.delete(threadId);
    idle--;
  }
}
/** For tests and diagnostics: retained conversations, live work streams, transports hooked for reconnect. */
export function runtimeWorkStats() {
  const streams = workStreams.stats();
  return { retained: work.size, viewed: [...work.values()].filter((value) => value.viewed).length, streams: streams.active, opened: streams.opened, reconnectHooks: streams.reconnectHooks };
}
export function useRuntimeWork(threadId: string) {
  const source = useMemo(() => runtimeWork(threadId), [threadId]);
  return useSyncExternalStore(
    source.subscribe,
    source.getSnapshot,
    source.getSnapshot,
  );
}
/** Keep the composer independent of individual events while its Stop button stays visible. */
export const runtimeBusy = (state: WorkState) => !!activeWork(state) || state.background;
export const useRuntimeBusy = (threadId: string | null) => useWorkValue(threadId, runtimeBusy, false);
const NO_CHECKPOINTS: Checkpoint[] = [];
const noSubscription = () => () => {};
function useWorkValue<T>(threadId: string | null, pick: (state: WorkState) => T, empty: T): T {
  const source = useMemo(() => (threadId ? runtimeWork(threadId) : null), [threadId]);
  const get = useCallback(() => (source ? pick(source.getSnapshot()) : empty), [source, pick, empty]);
  return useSyncExternalStore(source?.subscribe ?? noSubscription, get, get);
}
const pickCheckpoints = (state: WorkState) => state.checkpoints;
const pickInstance = (state: WorkState) => state.instance;
/** The thread's checkpoints; changes only when one is captured or the snapshot reloads. Null reads nothing. */
export const useRuntimeCheckpoints = (threadId: string | null): Checkpoint[] => useWorkValue(threadId, pickCheckpoints, NO_CHECKPOINTS);
/** The provider instance the conversation runs on, from T3's thread model selection. Null reads nothing. */
export const useRuntimeInstance = (threadId: string | null): string => useWorkValue(threadId, pickInstance, "");
export function useRuntimePlan(threadId: string, planId: string) {
  const source = useMemo(() => runtimeWork(threadId), [threadId]);
  const getPlan = useCallback(
    () => source.getSnapshot().plans.find((plan) => plan.id === planId),
    [source, planId],
  );
  return useSyncExternalStore(source.subscribe, getPlan, getPlan);
}
export type WorkCommand = { threadId: string; commandId?: string } & (
  | { type: "thread.stop"; stopDelegatedTasks: true }
  | { type: "subagent.stop"; runId: string; subagentId: string }
  | { type: "queue.resume" }
  | { type: "queued-run.cancel" | "queued-run.start"; runId: string }
  | { type: "queued-run.edit"; runId: string; text: string }
  | { type: "queued-run.reorder"; runId: string; beforeRunId: string | null }
  | {
      type: "queued-message.promote-to-steer";
      queuedRunId: string;
      targetRunId: string;
    }
  | {
      type: "checkpoint.rollback";
      scopeId: string;
      checkpointId: string;
      restoreFiles: boolean;
    }
  | MessageCommand
);
/** Retains command identity after ambiguous errors. A receipt never hides a card. */
export function useWorkCommand(version: string) {
  const [state, setState] = useState<
    "idle" | "sending" | "submitted" | "error"
  >("idle");
  const pending = useRef<{
    command: WorkCommand & { commandId: string };
    sending: boolean;
    onAccepted?: () => void;
  } | null>(null);
  useEffect(() => {
    pending.current = null;
    setState("idle");
  }, [version]);
  const send = async (
    command: WorkCommand,
    onAccepted?: () => void,
  ): Promise<boolean> => {
    if (pending.current?.sending || state === "submitted") return false;
    const request = pending.current ?? {
      command: { ...command, commandId: command.commandId ?? uuid() },
      sending: false,
      onAccepted,
    };
    pending.current = request;
    request.sending = true;
    setState("sending");
    try {
      await deliverCommand(request.command, next => {
        if (request.command.type === "message.dispatch") settleWorkReceipt(request.command, next.commandId);
        request.command = next;
      });
      if (request.command.type === "message.dispatch") settleWorkReceipt(request.command);
      if (pending.current === request) setState("submitted");
      request.onAccepted?.();
      // Stream remains authoritative; a direct read also catches events received before ACK.
      try {
        await runtimeWork(request.command.threadId).refresh();
      } catch {
        /* Keep waiting for the authoritative stream. */
      }
      return true;
    } catch {
      if (pending.current === request) setState("error");
      return false;
    } finally {
      request.sending = false;
    }
  };
  return {
    state,
    send,
    disabled: state === "sending" || state === "submitted",
    retry: () => {
      const request = pending.current;
      if (request) void send(request.command);
    },
  };
}
export async function readWorkDiff(
  threadId: string,
  checkpoint: Checkpoint,
  full = false,
): Promise<string> {
  if (checkpoint.status !== "ready" || checkpoint.turn === null)
    throw new Error("Checkpoint files unavailable");
  const toTurnCount = checkpoint.turn;
  const result = record(
    await threadClient(threadId).call<unknown>(
      full ? "orchestration.getFullThreadDiff" : "orchestration.getTurnDiff",
      {
        threadId: threadTarget(threadId).threadId,
        toTurnCount,
        ...(!full ? { fromTurnCount: Math.max(0, toTurnCount - 1) } : {}),
      },
    ),
  );
  if (typeof result.diff !== "string") throw new Error("Changes unavailable");
  return result.diff;
}
export async function readRollbackFiles(
  threadId: string,
  checkpoint: Checkpoint,
  toTurnCount: number,
): Promise<string[]> {
  if (checkpoint.turn === null) throw new Error("Checkpoint range unavailable");
  const result = record(
    await threadClient(threadId).call<unknown>("orchestration.getTurnDiff", {
      threadId: threadTarget(threadId).threadId,
      fromTurnCount: checkpoint.turn,
      toTurnCount,
    }),
  );
  if (typeof result.diff !== "string")
    throw new Error("Checkpoint preview unavailable");
  const headers = result.diff
    .split("\n")
    .filter((line) => line.startsWith("diff --git "));
  const paths = Array.from(
    result.diff.matchAll(/^diff --git a\/(.*?) b\/(.*)$/gm),
    (match) => match[2],
  );
  if (headers.length !== paths.length || (result.diff.trim() && !paths.length))
    throw new Error("Checkpoint paths unavailable");
  return [...new Set(paths)];
}
export async function readPR(projectKey: string, pr: WorkPR): Promise<WorkPR> {
  const { threadId: projectId, environmentId } = threadTarget(projectKey);
  const client = environmentT3(environmentId);
  const reference = {
    projectId,
    host: pr.host,
    repository: pr.repository,
    number: pr.number,
  };
  const [detail, checks] = await Promise.all([
    client.call<unknown>("pullRequests.detail", reference),
    client.call<unknown>("pullRequests.checks", reference),
  ]);
  const d = record(detail),
    statuses = new Set(
      rows(record(checks).checks).map((check) => text(record(check).status)),
    );
  // Same rollup as T3 Code's checksState; no reported checks stays unknown.
  return {
    ...pr,
    title: text(d.title) || pr.title,
    state: text(d.state) || pr.state,
    draft: typeof d.isDraft === "boolean" ? d.isDraft : pr.draft,
    checks:
      statuses.has("failure") || statuses.has("cancelled")
        ? "failing"
        : statuses.has("pending") || statuses.has("action-required")
          ? "pending"
          : statuses.has("success")
            ? "passing"
            : "",
  };
}
/** Merged or closed: nothing left to wait on. */
export const prDone = (pr: WorkPR) => /^(merged|closed)$/i.test(pr.state);
export type PRTone = "merged" | "open" | "draft" | "closed" | "unknown";
const PR_STATES: Record<string, [string, PRTone]> = {
  merged: ["Merged", "merged"],
  closed: ["Closed", "closed"],
  open: ["Open", "open"],
};
const PR_CHECKS: Record<string, string> = {
  passing: "Checks passing",
  failing: "Checks failing",
  pending: "Checks running",
};
/** What a PR chip says: "PR #11 · Merged", "PR #4 · Open · Checks failing". */
export function prStatus(pr: WorkPR): {
  label: string;
  tone: PRTone;
  checks: string;
} {
  const known = PR_STATES[pr.state.toLowerCase()];
  const [state, tone]: [string, PRTone] =
    known?.[1] === "open" && pr.draft ? ["Draft", "draft"] : (known ?? ["", "unknown"]);
  const checks =
    tone === "open" || tone === "draft" ? PR_CHECKS[pr.checks.toLowerCase()] ?? "" : "";
  return {
    label: [`PR #${pr.number}`, state, checks].filter(Boolean).join(" · "),
    tone,
    checks: checks ? pr.checks.toLowerCase() : "",
  };
}
