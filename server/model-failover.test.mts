import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  chooseFailover, classifyRunFailure, exhaustedInstances, MAX_FAILOVER_HOPS, modelKey, readFailoverModel, runHadSideEffects,
  type FailoverEvent,
} from "../shared/model-failover.mts";
import { createFailoverStore, createModelFailover, createModelFailoverRoutes, refused } from "./model-failover.mts";
import { T3TimeoutError } from "./t3rpc.mts";
import { isWindowExhausted } from "../shared/usage.mts";

const CODEX = { instanceId: "codex", model: "gpt-6.1-sol" };
const CLAUDE = { instanceId: "claude", model: "claude-opus-5-5" };
const GEMINI = { instanceId: "gemini", model: "gemini-3-pro" };

test("only capacity failures are retried: usage, rate limits, overload and outages", () => {
  assert.equal(classifyRunFailure({ class: "usage_limit", message: "You've hit your usage limit" }), "usage_limit");
  assert.equal(classifyRunFailure({ class: "provider_error", message: "You've hit your usage limit. Upgrade or try again later." }), "usage_limit");
  assert.equal(classifyRunFailure({ class: "provider_error", message: "insufficient_quota: You exceeded your current quota" }), "usage_limit");
  assert.equal(classifyRunFailure({ class: "provider_error", message: "429 Too Many Requests" }), "rate_limit");
  assert.equal(classifyRunFailure({ class: "unknown", message: "rate_limit_error: slow down" }), "rate_limit");
  assert.equal(classifyRunFailure({ class: "provider_error", message: "Overloaded" }), "overloaded");
  assert.equal(classifyRunFailure({ class: "provider_error", message: "529 overloaded_error" }), "overloaded");
  assert.equal(classifyRunFailure({ class: "transport_error", message: "503 Service Unavailable" }), "outage");
  assert.equal(classifyRunFailure({ class: "transport_error", message: "socket hang up" }), "outage");
  assert.equal(classifyRunFailure({ class: "transport_error", message: "weird", retryable: true }), "outage");
  // Never retried: a refused permission, a bad request, the user's own stop, or anything unrecognized.
  assert.equal(classifyRunFailure({ class: "validation_error", message: "429 in the prompt text" }), null);
  assert.equal(classifyRunFailure({ class: "permission_error", message: "rate limit" }), null);
  assert.equal(classifyRunFailure({ class: "provider_error", message: "Request aborted: cancelled by user (429)" }), null);
  assert.equal(classifyRunFailure({ class: "provider_error", message: "context length exceeded" }), null);
  assert.equal(classifyRunFailure({ class: "transport_error", message: "weird", retryable: false }), null);
  assert.equal(classifyRunFailure(null), null);
  // A number that is not a status is not a capacity failure.
  assert.equal(classifyRunFailure({ class: "unknown", message: "Request has 500 tools, max 128" }), null);
  assert.equal(classifyRunFailure({ class: "unknown", message: "File is 502 KB" }), null);
  assert.equal(classifyRunFailure({ class: "unknown", message: "HTTP 503 from upstream" }), "outage");
  assert.equal(classifyRunFailure({ class: "unknown", message: "status: 429" }), "rate_limit");
});

test("the backup is never the failed model, a tried one, an exhausted account, or the same out-of-usage account", () => {
  assert.equal(chooseFailover({ failed: CODEX, reason: "usage_limit", candidates: [CLAUDE] }).pick, CLAUDE);
  assert.deepEqual(chooseFailover({ failed: CODEX, reason: "usage_limit", candidates: [CODEX] }).skipped.map((s) => s.why), ["same_model"]);
  const sameAccount = { instanceId: "codex", model: "gpt-6.1-luna" };
  assert.equal(chooseFailover({ failed: CODEX, reason: "usage_limit", candidates: [sameAccount] }).pick, null);
  assert.equal(chooseFailover({ failed: CODEX, reason: "rate_limit", candidates: [sameAccount] }).pick, sameAccount, "another model on a rate-limited account may still answer");
  const result = chooseFailover({ failed: CODEX, reason: "outage", candidates: [CLAUDE, GEMINI, CODEX], tried: [modelKey(CLAUDE)], exhausted: new Set(["gemini"]) });
  assert.equal(result.pick, null);
  assert.deepEqual(result.skipped.map((s) => s.why), ["tried", "exhausted", "same_model"]);
});

test("exhausted accounts come from T3's usage windows; an unknown or reset window is not exhaustion", () => {
  const now = Date.parse("2026-12-14T10:00:00Z");
  const window = (usedPercent: number, resetsAt: string | null) => ({ id: "w", label: "Weekly", kind: "weekly" as const, usedPercent, resetsAt, startsAt: null, windowDays: 7 });
  const provider = (id: string, windows: ReturnType<typeof window>[], unavailable = false) => ({ id, name: id, driver: id, lab: "other" as const, windows, checkedAt: null, unavailable, resetCredits: null, externalUrl: null });
  const out = exhaustedInstances([
    provider("codex", [window(100, "2026-12-15T00:00:00Z")]),
    provider("claude", [window(100, "2026-12-13T00:00:00Z")]),
    provider("gemini", [window(99, null)]),
    provider("pi", [window(100, null)], true),
  ], now);
  assert.deepEqual([...out], ["codex"]);
});

test("isWindowExhausted matches the legacy exhaustedInstances predicate on all finite inputs", () => {
  const now = Date.parse("2026-12-14T10:00:00Z");
  const atNow = "2026-12-14T10:00:00Z";
  const legacyExhausted = (window: { usedPercent: number; resetsAt: string | null }) =>
    window.usedPercent >= 100 && (!window.resetsAt || !(Date.parse(window.resetsAt) <= now));
  const win = (usedPercent: number, resetsAt: string | null) => ({ id: "w", label: "Weekly", kind: "weekly" as const, usedPercent, resetsAt, startsAt: null, windowDays: 7 });
  const provider = (id: string, windows: ReturnType<typeof win>[], unavailable = false) => ({ id, name: id, driver: id, lab: "other" as const, windows, checkedAt: null, unavailable, resetCredits: null, externalUrl: null });
  const cases: Array<[number, string | null, boolean]> = [
    [99.6, "2026-12-15T00:00:00Z", false],
    [99.9, "2026-12-15T00:00:00Z", false],
    [99.9, null, false],
    [100, "2026-12-15T00:00:00Z", true],
    [100, atNow, false],
    [100, "2026-12-13T00:00:00Z", false],
    [100, null, true],
    [100, "not-a-date", true],
    [101, "2026-12-15T00:00:00Z", true],
    [0, "2026-12-15T00:00:00Z", false],
    [Number.NaN, "2026-12-15T00:00:00Z", false],
  ];
  for (const [usedPercent, resetsAt, expected] of cases) {
    const window = win(usedPercent, resetsAt);
    assert.equal(legacyExhausted(window), expected, `legacy oracle usedPercent=${usedPercent} resetsAt=${resetsAt}`);
    assert.equal(isWindowExhausted(window, now), expected, `usedPercent=${usedPercent} resetsAt=${resetsAt}`);
    assert.equal(exhaustedInstances([provider("inst", [window])], now).has("inst"), expected, `instances usedPercent=${usedPercent} resetsAt=${resetsAt}`);
  }
  // Non-finite Infinity is guarded as not exhausted (parseProviderUsageLimits already drops non-finite values).
  assert.equal(isWindowExhausted(win(Number.POSITIVE_INFINITY, "2026-12-15T00:00:00Z"), now), false);
  // An unavailable provider is unknown, not exhausted, even when its window reads 100%.
  const unavailableWindow = win(100, "2026-12-15T00:00:00Z");
  assert.equal(isWindowExhausted(unavailableWindow, now), true);
  assert.equal(exhaustedInstances([provider("inst", [unavailableWindow], true)], now).has("inst"), false);
});

test("a run with a command, file change or tool call has side effects; messages and reasoning don't", () => {
  assert.equal(runHadSideEffects([{ runId: "r1", type: "user_message" }, { runId: "r1", type: "reasoning" }, { runId: "r1", type: "error" }], "r1"), false);
  assert.equal(runHadSideEffects([{ runId: "r1", type: "command_execution" }], "r1"), true);
  assert.equal(runHadSideEffects([{ runId: "r2", type: "file_change" }], "r1"), false, "another run's work is not this run's");
  assert.equal(runHadSideEffects([{ runId: "r1", type: "some_future_tool" }], "r1"), true, "an unknown kind counts as a side effect");
  assert.deepEqual(readFailoverModel({ instanceId: " codex ", model: "m", options: [{ id: "effort", value: "high" }, { bad: 1 }] }), { instanceId: "codex", model: "m", options: [{ id: "effort", value: "high" }] });
  assert.equal(readFailoverModel({ instanceId: "", model: "m" }), null);
});

// ---------- the watcher, against a scripted T3 ----------

type Run = { id: string; status: string; ordinal: number; userMessageId: string; modelSelection: unknown; manualContinuationOfRunId?: string };
type Projection = { thread: { modelSelection: unknown; archivedAt: null }; runs: Run[]; turnItems: Record<string, unknown>[]; messages: Record<string, unknown>[]; runtimeRequests: unknown[] };

function scripted({ backup = CLAUDE as unknown, limits = [] as unknown[] } = {}) {
  let shellListener: ((event: unknown) => void) | null = null;
  let taskListener: ((event: unknown) => void) | null = null;
  const projections = new Map<string, Projection>();
  const dispatched: Record<string, any>[] = [];
  let refuse: (command: Record<string, any>) => boolean = () => false;
  let stall: (command: Record<string, any>) => boolean = () => false;
  const rejected = new Set<string>();
  const never = () => new Promise<void>(() => {});
  const streams = {
    subscribeShell: (onItem: (event: unknown) => void) => { shellListener = onItem; return { done: never(), cancel() {} }; },
    subscribeTasks: (onItem: (event: unknown) => void) => { taskListener = onItem; return { done: never(), cancel() {} }; },
  };
  const client = {
    async call(tag: string, payload: Record<string, any>) {
      if (tag === "orchestration.getThreadProjection") return structuredClone(projections.get(payload.threadId) ?? null);
      if (tag === "server.getConfig") return { settings: { fallbackModelSelection: backup }, providers: limits };
      if (tag === "orchestration.dispatchCommand") {
        // Like T3: a refusal is an answer (an Exit cause), and an id it refused once is refused again.
        if (rejected.has(payload.commandId)) throw Object.assign(new Error("previously rejected"), { cause: { _tag: "Fail", error: { _tag: "OrchestratorCommandPreviouslyRejectedError" } } });
        if (stall(payload)) throw new T3TimeoutError("T3 did not answer orchestration.dispatchCommand in 30000 ms");
        if (refuse(payload)) { rejected.add(payload.commandId); throw Object.assign(new Error("This thread can no longer be resumed from that run."), { cause: { _tag: "Fail", error: { _tag: "OrchestrationCommandInvariantError" } } }); }
        dispatched.push(payload);
        return { sequence: dispatched.length };
      }
      throw new Error(`unexpected ${tag}`);
    },
  };
  return {
    streams, client, projections, dispatched,
    refuseWhen(fn: (command: Record<string, any>) => boolean) { refuse = fn; },
    /** T3 takes the command but doesn't answer in time. */
    stallWhen(fn: (command: Record<string, any>) => boolean) { stall = (command) => { if (!fn(command)) return false; dispatched.push(command); return true; }; },
    shell(event: unknown) { shellListener?.(event); },
    tasks(list: unknown[]) { taskListener?.({ tasks: list }); },
  };
}

const thread = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ id, projectId: "p-alpha", status, activityRunStatus: status, modelSelection: CODEX, archivedAt: null, lineage: { parentThreadId: null }, ...extra });
const failedRun = (id: string, ordinal: number, userMessageId: string, model: unknown = CODEX, extra: Partial<Run> = {}): Run => ({ id, status: "failed", ordinal, userMessageId, modelSelection: model, ...extra });
const errorItem = (runId: string, failure: Record<string, unknown>) => ({ runId, type: "error", status: "failed", failure });

async function harness(options: Parameters<typeof scripted>[0] & { chains?: Record<string, typeof CODEX[]> } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "failover-"));
  const t3 = scripted(options);
  const events: FailoverEvent[] = [];
  const deleted: string[][] = [];
  const store = createFailoverStore({ file: path.join(dir, "model-failover.json"), log: () => {} });
  const failover = createModelFailover({
    streams: t3.streams, rpc: async () => t3.client, store, log: () => {},
    bots: async () => [{ slug: "alpha", projectId: "p-alpha", mainThreadId: "main" }],
    routineChain: async (taskId) => options.chains?.[taskId] ?? [],
    onEvent: (event) => events.push(event),
    onTasksDeleted: (ids) => deleted.push(ids),
  });
  void failover.start();
  await new Promise((resolve) => setImmediate(resolve));
  t3.shell({ kind: "snapshot", snapshot: { threads: [thread("main", "running"), thread("routine-thread", "running"), thread("user-thread", "running", { projectId: "p-user" })] } });
  const fail = async (id: string, projection: Projection) => {
    t3.projections.set(id, projection);
    t3.shell({ kind: "thread.updated", thread: thread(id, "failed", { lastErrorClass: "provider_error" }) });
    await failover.idle(id);
    t3.shell({ kind: "thread.updated", thread: thread(id, "running") });
  };
  return { dir, t3, events, deleted, store, failover, fail, cleanup: async () => { failover.stop(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); } };
}

test("a Bot turn that hits its usage limit continues on the backup model, once", async () => {
  const h = await harness();
  try {
    const projection: Projection = { thread: { modelSelection: CODEX, archivedAt: null }, runs: [failedRun("r1", 1, "m1")], turnItems: [{ runId: "r1", type: "command_execution", status: "completed" }, errorItem("r1", { class: "usage_limit", message: "You've hit your usage limit." })], messages: [{ id: "m1", text: "Ship it" }], runtimeRequests: [] };
    await h.fail("main", projection);
    assert.equal(h.t3.dispatched.length, 1);
    const command = h.t3.dispatched[0];
    // T3's own continuation, not a second copy of the message: the command the run already ran is not repeated.
    assert.equal(command.type, "message.dispatch");
    assert.equal(command.manualContinuationOfRunId, "r1");
    assert.deepEqual(command.modelSelection, CLAUDE);
    assert.deepEqual(command.dispatchMode, { type: "start_immediately" });
    assert.equal(command.createdBy, "agent");
    assert.equal(h.events.length, 1);
    assert.deepEqual({ outcome: h.events[0].outcome, mode: h.events[0].mode, reason: h.events[0].reason, bot: h.events[0].bot, hop: h.events[0].hop, result: h.events[0].result }, { outcome: "retried", mode: "continue", reason: "usage_limit", bot: "alpha", hop: 1, result: "pending" });

    // A replayed failure of the same run is not retried twice.
    await h.fail("main", projection);
    assert.equal(h.t3.dispatched.length, 1);

    // The backup failed too: the Settings backup is one hop, so the turn stays failed and says so.
    projection.runs.push(failedRun("r2", 2, command.messageId, CLAUDE, { manualContinuationOfRunId: "r1" }));
    projection.turnItems.push(errorItem("r2", { class: "usage_limit", message: "Claude API rate limit reached." }));
    await h.fail("main", projection);
    assert.equal(h.t3.dispatched.length, 1, "no loop");
    assert.equal(h.events.at(-1)?.skip, "cap");
    assert.equal(h.events.at(-2)?.result, "failed", "the first retry is recorded as failed");

    const saved = JSON.parse(await readFile(path.join(h.dir, "model-failover.json"), "utf8"));
    assert.equal(saved.events.length, 2);
    assert.equal(saved.handled.includes("r1") && saved.handled.includes("r2"), true);
  } finally { await h.cleanup(); }
});

test("a retry that completes is recorded as succeeded", async () => {
  const h = await harness();
  try {
    const projection: Projection = { thread: { modelSelection: CODEX, archivedAt: null }, runs: [failedRun("r1", 1, "m1")], turnItems: [errorItem("r1", { class: "usage_limit", message: "limit" })], messages: [{ id: "m1", text: "hi" }], runtimeRequests: [] };
    await h.fail("main", projection);
    projection.runs.push({ id: "r2", status: "completed", ordinal: 2, userMessageId: h.t3.dispatched[0].messageId, modelSelection: CLAUDE, manualContinuationOfRunId: "r1" });
    h.t3.shell({ kind: "thread.updated", thread: thread("main", "completed") });
    await h.failover.idle("main");
    assert.equal(h.events.at(-1)?.result, "succeeded");
  } finally { await h.cleanup(); }
});

test("a non-capacity failure, a user's stop, a backup equal to the failed model and a user's own thread are left alone", async () => {
  const h = await harness({ backup: CODEX });
  try {
    await h.fail("main", { thread: { modelSelection: CODEX, archivedAt: null }, runs: [failedRun("v1", 1, "m1")], turnItems: [errorItem("v1", { class: "validation_error", message: "Invalid request" })], messages: [], runtimeRequests: [] });
    await h.fail("main", { thread: { modelSelection: CODEX, archivedAt: null }, runs: [failedRun("v2", 2, "m2")], turnItems: [errorItem("v2", { class: "provider_error", message: "aborted: cancelled by user" })], messages: [], runtimeRequests: [] });
    assert.equal(h.events.length, 0, "nothing to say about a failure that isn't capacity");
    await h.fail("main", { thread: { modelSelection: CODEX, archivedAt: null }, runs: [failedRun("v3", 3, "m3")], turnItems: [errorItem("v3", { class: "usage_limit", message: "limit" })], messages: [], runtimeRequests: [] });
    assert.equal(h.t3.dispatched.length, 0);
    assert.equal(h.events.at(-1)?.skip, "no_candidate", "the backup is the model that failed");
    await h.fail("user-thread", { thread: { modelSelection: CLAUDE, archivedAt: null }, runs: [failedRun("u1", 1, "m1", CLAUDE)], turnItems: [errorItem("u1", { class: "usage_limit", message: "limit" })], messages: [], runtimeRequests: [] });
    assert.equal(h.events.filter((event) => event.threadId === "user-thread").length, 0, "a thread no Bot owns is not Threebot's to retry");
  } finally { await h.cleanup(); }
});

test("a rate-limited turn is sent again on the backup only when it had no side effects", async () => {
  const h = await harness();
  try {
    await h.fail("main", { thread: { modelSelection: CODEX, archivedAt: null }, runs: [failedRun("a1", 1, "m1")], turnItems: [errorItem("a1", { class: "provider_error", message: "429 rate_limit" })], messages: [{ id: "m1", text: "Summarize the inbox", attachments: [{ type: "image", id: "f1", name: "a.png", mimeType: "image/png", sizeBytes: 3 }] }], runtimeRequests: [] });
    const resend = h.t3.dispatched[0];
    assert.equal(resend.text, "Summarize the inbox");
    assert.equal(resend.manualContinuationOfRunId, undefined);
    assert.deepEqual(resend.attachments, [{ type: "image", id: "f1", name: "a.png", mimeType: "image/png", sizeBytes: 3 }]);
    assert.deepEqual(resend.modelSelection, CLAUDE);
    assert.equal(h.events.at(-1)?.mode, "resend");

    await h.fail("main", { thread: { modelSelection: CODEX, archivedAt: null }, runs: [failedRun("b1", 1, "m2")], turnItems: [{ runId: "b1", type: "file_change", status: "completed" }, errorItem("b1", { class: "provider_error", message: "Overloaded" })], messages: [{ id: "m2", text: "Edit the file" }], runtimeRequests: [] });
    assert.equal(h.t3.dispatched.length, 1, "a run that changed a file is not sent twice");
    assert.equal(h.events.at(-1)?.skip, "side_effects");
  } finally { await h.cleanup(); }
});

test("when T3 refuses to resume a usage-limited run, a clean run is sent again instead", async () => {
  const h = await harness();
  try {
    h.t3.refuseWhen((command) => command.manualContinuationOfRunId !== undefined);
    await h.fail("main", { thread: { modelSelection: CODEX, archivedAt: null }, runs: [failedRun("c1", 1, "m1")], turnItems: [errorItem("c1", { class: "usage_limit", message: "limit" })], messages: [{ id: "m1", text: "Hello" }], runtimeRequests: [] });
    assert.equal(h.t3.dispatched.length, 1);
    assert.equal(h.t3.dispatched[0].text, "Hello");
    assert.notEqual(h.t3.dispatched[0].commandId, undefined);
    assert.equal(h.t3.dispatched[0].commandId, h.t3.dispatched[0].messageId, "the resend has its own id, not the refused one");
    assert.equal(h.events.at(-1)?.mode, "resend");
  } finally { await h.cleanup(); }
});

test("no answer from T3 is not a refusal: the retry counts as sent and nothing is sent again", async () => {
  const h = await harness({ chains: { "task-1": [CLAUDE] } });
  try {
    h.t3.stallWhen(() => true);
    await h.fail("main", { thread: { modelSelection: CODEX, archivedAt: null }, runs: [failedRun("s1", 1, "m1")], turnItems: [errorItem("s1", { class: "usage_limit", message: "limit" })], messages: [{ id: "m1", text: "Hello" }], runtimeRequests: [] });
    assert.equal(h.t3.dispatched.length, 1, "a continuation T3 may have taken is not followed by a resend");
    assert.deepEqual({ outcome: h.events.at(-1)?.outcome, mode: h.events.at(-1)?.mode, result: h.events.at(-1)?.result }, { outcome: "retried", mode: "continue", result: "pending" });

    h.t3.tasks([{ id: "task-1", projectId: "p-alpha", threadId: "routine-thread" }]);
    const trigger = "scheduled-task-message:task-1:1765700000000:scheduled";
    await h.fail("routine-thread", { thread: { modelSelection: CODEX, archivedAt: null }, runs: [failedRun("s2", 1, trigger)], turnItems: [errorItem("s2", { class: "provider_error", message: "Overloaded" })], messages: [{ id: trigger, text: "Digest", scheduledTaskId: "task-1" }], runtimeRequests: [] });
    assert.equal(h.t3.dispatched.length, 2, "a routine resend T3 may have taken is not sent a second time without its routine");
    assert.equal(h.t3.dispatched[1].scheduledTaskId, "task-1");
    assert.equal(refused(new T3TimeoutError("x")), false);
    assert.equal(refused(new Error("socket closed 1006")), false);
  } finally { await h.cleanup(); }
});

test("a T3 that refuses the routine id gets the retry as a plain message, under a new id", async () => {
  const h = await harness({ chains: { "task-1": [CLAUDE] } });
  try {
    h.t3.refuseWhen((command) => command.scheduledTaskId !== undefined);
    h.t3.tasks([{ id: "task-1", projectId: "p-alpha", threadId: "routine-thread" }]);
    const trigger = "scheduled-task-message:task-1:1765700000000:scheduled";
    await h.fail("routine-thread", { thread: { modelSelection: CODEX, archivedAt: null }, runs: [failedRun("p1", 1, trigger)], turnItems: [errorItem("p1", { class: "provider_error", message: "Overloaded" })], messages: [{ id: trigger, text: "Digest", scheduledTaskId: "task-1" }], runtimeRequests: [] });
    assert.equal(h.t3.dispatched.length, 1);
    assert.equal(h.t3.dispatched[0].scheduledTaskId, undefined);
    assert.equal(h.events.at(-1)?.mode, "resend");
  } finally { await h.cleanup(); }
});

test("a retry the user stopped gets no verdict, and every open retry on the thread is settled", async () => {
  const h = await harness();
  try {
    const projection: Projection = { thread: { modelSelection: CODEX, archivedAt: null }, runs: [failedRun("x1", 1, "m1")], turnItems: [errorItem("x1", { class: "usage_limit", message: "limit" })], messages: [{ id: "m1", text: "hi" }], runtimeRequests: [] };
    await h.fail("main", projection);
    const state = await h.store.load();
    // An older retry that ended while the gateway was away.
    state.events.unshift({ ...state.events[0], id: "older", runId: "x0", retryMessageId: "old-msg" });
    projection.runs.unshift({ id: "x0b", status: "completed", ordinal: 0, userMessageId: "old-msg", modelSelection: CLAUDE });
    projection.runs.push({ id: "x2", status: "cancelled", ordinal: 2, userMessageId: h.t3.dispatched[0].messageId, modelSelection: CLAUDE, manualContinuationOfRunId: "x1" });
    h.t3.shell({ kind: "thread.updated", thread: thread("main", "cancelled") });
    await h.failover.idle("main");
    const after = (await h.store.load()).events;
    assert.equal(after.find((event) => event.id === "older")?.result, "succeeded");
    assert.equal(after.at(-1)?.result, null, "stopped by the user: neither succeeded nor failed");
  } finally { await h.cleanup(); }
});

test("an exhausted backup account is skipped", async () => {
  const limits = [{ instanceId: "claude", displayName: "Claude", driver: "claudeAgent", usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 100, resetsAt: "2099-01-01T00:00:00Z" }] } }];
  const h = await harness({ limits });
  try {
    await h.fail("main", { thread: { modelSelection: CODEX, archivedAt: null }, runs: [failedRun("e1", 1, "m1")], turnItems: [errorItem("e1", { class: "usage_limit", message: "limit" })], messages: [], runtimeRequests: [] });
    assert.equal(h.t3.dispatched.length, 0);
    assert.equal(h.events.at(-1)?.skip, "no_candidate");
  } finally { await h.cleanup(); }
});

test("a routine run walks its own fallback chain, one model per failure, and stops at the end", async () => {
  const h = await harness({ chains: { "task-1": [CLAUDE, GEMINI] } });
  try {
    h.t3.tasks([{ id: "task-1", projectId: "p-alpha", threadId: "routine-thread" }]);
    const trigger = "scheduled-task-message:task-1:1765700000000:scheduled";
    const projection: Projection = { thread: { modelSelection: CODEX, archivedAt: null }, runs: [failedRun("t1", 1, trigger)], turnItems: [errorItem("t1", { class: "provider_error", message: "503 Service Unavailable" })], messages: [{ id: trigger, text: "Daily digest", scheduledTaskId: "task-1" }], runtimeRequests: [] };
    await h.fail("routine-thread", projection);
    const first = h.t3.dispatched[0];
    assert.deepEqual(first.modelSelection, CLAUDE);
    assert.equal(first.scheduledTaskId, "task-1", "the retry is still the routine's run");
    assert.equal(h.events.at(-1)?.source, "routine");
    assert.equal(h.events.at(-1)?.taskId, "task-1");

    projection.runs.push(failedRun("t2", 2, first.messageId, CLAUDE));
    projection.messages.push({ id: first.messageId, text: "Daily digest", scheduledTaskId: "task-1" });
    projection.turnItems.push(errorItem("t2", { class: "provider_error", message: "Overloaded" }));
    await h.fail("routine-thread", projection);
    const second = h.t3.dispatched[1];
    assert.deepEqual(second.modelSelection, GEMINI, "the next model in the chain");
    assert.equal(h.events.at(-1)?.hop, 2);

    projection.runs.push(failedRun("t3", 3, second.messageId, GEMINI));
    projection.messages.push({ id: second.messageId, text: "Daily digest", scheduledTaskId: "task-1" });
    projection.turnItems.push(errorItem("t3", { class: "provider_error", message: "Overloaded" }));
    await h.fail("routine-thread", projection);
    assert.equal(h.t3.dispatched.length, 2, "the chain is used up: no third retry");
    assert.equal(h.events.at(-1)?.skip, "cap");
    assert.ok(MAX_FAILOVER_HOPS >= 2);
  } finally { await h.cleanup(); }
});

test("a routine whose chain T3 keeps and runs itself is left to T3", async () => {
  const h = await harness({ chains: { "task-2": [GEMINI] } });
  try {
    h.t3.tasks([{ id: "task-2", projectId: "p-alpha", threadId: "routine-thread", fallbackModels: [CLAUDE] }]);
    const trigger = "scheduled-task-message:task-2:1765700000000:manual";
    await h.fail("routine-thread", { thread: { modelSelection: CODEX, archivedAt: null }, runs: [failedRun("n1", 1, trigger)], turnItems: [errorItem("n1", { class: "usage_limit", message: "limit" })], messages: [{ id: trigger, text: "x", scheduledTaskId: "task-2" }], runtimeRequests: [] });
    assert.equal(h.t3.dispatched.length, 0, "no second retry next to T3's own");
    assert.equal(h.events.length, 0);
  } finally { await h.cleanup(); }
});

test("a task T3 stops listing is reported as deleted; the first snapshot only seeds", async () => {
  const h = await harness();
  try {
    h.t3.tasks([{ id: "a" }, { id: "b" }]);
    assert.deepEqual(h.deleted, []);
    h.t3.tasks([{ id: "a" }]);
    assert.deepEqual(h.deleted, [["b"]]);
  } finally { await h.cleanup(); }
});

test("the events route filters by thread and task, newest first, without internal ids", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "failover-route-"));
  try {
    const store = createFailoverStore({ file: path.join(dir, "f.json") });
    const state = await store.load();
    const base = { at: "2026-12-14T10:00:00Z", runId: "r", reason: "usage_limit", error: null, from: CODEX, to: CLAUDE, source: "backup", hop: 1, mode: "continue", outcome: "retried", result: "pending", bot: "alpha" } as const;
    state.events.push({ ...base, id: "1", threadId: "main", taskId: null, retryMessageId: "secret" }, { ...base, id: "2", threadId: "main", taskId: "task-1" }, { ...base, id: "3", threadId: "other", taskId: null });
    await store.save();
    const routes = createModelFailoverRoutes({ store });
    const call = async (query: string) => {
      let status = 0; let body = "";
      const res = { setHeader() {}, writeHead(code: number) { status = code; }, end(text: string) { body = text; } } as any;
      assert.equal(await routes.handle({ method: "GET" } as any, res, new URL(`http://x/api/model-failover${query}`)), true);
      return { status, body: JSON.parse(body) };
    };
    const byThread = await call("?thread=main");
    assert.deepEqual(byThread.body.events.map((event: FailoverEvent) => event.id), ["2", "1"]);
    assert.equal("retryMessageId" in byThread.body.events[1], false);
    assert.deepEqual((await call("?task=task-1")).body.events.map((event: FailoverEvent) => event.id), ["2"]);
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); }
});

// ---------- T3 restarts while failover works ----------

async function bouncing(failures: Record<string, Error[]>) {
  const dir = await mkdtemp(path.join(tmpdir(), "failover-bounce-"));
  const t3 = scripted();
  const logs: string[] = [];
  const events: FailoverEvent[] = [];
  const calls: string[] = [];
  // T3 is away for the next few calls of each kind (a restart), then answers as usual.
  const client = {
    async call(tag: string, payload: Record<string, any>, timeoutMs?: number) {
      calls.push(tag);
      const next = failures[tag]?.shift();
      if (next) throw next;
      return t3.client.call(tag, payload);
    },
  };
  const store = createFailoverStore({ file: path.join(dir, "model-failover.json"), log: () => {} });
  const failover = createModelFailover({
    streams: t3.streams, rpc: async () => client, store, log: (line) => logs.push(line),
    bots: async () => [{ slug: "alpha", projectId: "p-alpha", mainThreadId: "main" }],
    routineChain: async () => [], onEvent: (event) => events.push(event),
    handleRetryDelaysMs: [10, 10, 10],
  });
  void failover.start();
  await new Promise((resolve) => setImmediate(resolve));
  t3.shell({ kind: "snapshot", snapshot: { threads: [thread("main", "running")] } });
  const usageLimited: Projection = { thread: { modelSelection: CODEX, archivedAt: null }, runs: [failedRun("r1", 1, "m1")], turnItems: [errorItem("r1", { class: "usage_limit", message: "limit" })], messages: [{ id: "m1", text: "hi" }], runtimeRequests: [] };
  t3.projections.set("main", usageLimited);
  const settled = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5)); };
  return { dir, t3, logs, events, calls, store, failover, settled, cleanup: async () => { failover.stop(); await failover.idle("main"); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); } };
}

const notOpen = () => new Error("socket not open");

test("a backup choice T3 couldn't give during a restart is asked again, not cached as 'no backup'", async () => {
  const h = await bouncing({ "server.getConfig": [notOpen(), notOpen()] });
  try {
    h.t3.shell({ kind: "thread.updated", thread: thread("main", "failed", { lastErrorClass: "usage_limit" }) });
    await h.settled(() => h.events.length > 0);
    assert.equal(h.t3.dispatched.length, 1, "moved to the backup once T3 answered");
    assert.deepEqual(h.t3.dispatched[0].modelSelection, CLAUDE);
    assert.equal(h.calls.filter((tag) => tag === "server.getConfig").length, 3);
    assert.equal(h.events.length, 1);
    assert.equal(h.logs.filter((line) => line.includes("T3 unreachable")).length, 1, `one line for the outage, not one per try: ${h.logs.join(" | ")}`);
  } finally { await h.cleanup(); }
});

test("a retry that never reached T3 (its socket was closed) is not counted as sent, and goes out once T3 is back", async () => {
  const h = await bouncing({ "orchestration.dispatchCommand": [notOpen()] });
  try {
    h.t3.shell({ kind: "thread.updated", thread: thread("main", "failed", { lastErrorClass: "usage_limit" }) });
    await h.settled(() => h.events.length > 0);
    assert.equal(h.t3.dispatched.length, 1);
    assert.equal(h.t3.dispatched[0].manualContinuationOfRunId, "r1");
    assert.equal(h.events.length, 1, "one decision, recorded once");
    assert.equal(h.events[0]!.outcome, "retried");
    assert.ok(!h.logs.some((line) => /counted as sent/.test(line)), "a closed socket is not 'no answer'");
    const saved = JSON.parse(await readFile(path.join(h.dir, "model-failover.json"), "utf8"));
    assert.deepEqual(saved.handled, ["r1"]);
  } finally { await h.cleanup(); }
});

test("a T3 that stays away is given up on after the last retry, leaving the run unhandled for the next snapshot", async () => {
  const h = await bouncing({ "orchestration.getThreadProjection": [notOpen(), notOpen(), notOpen(), notOpen(), notOpen()] });
  try {
    h.t3.shell({ kind: "thread.updated", thread: thread("main", "failed", { lastErrorClass: "usage_limit" }) });
    await h.settled(() => h.logs.some((line) => line.includes("gave up")));
    assert.equal(h.calls.filter((tag) => tag === "orchestration.getThreadProjection").length, 4, "the first try and three retries");
    assert.equal(h.t3.dispatched.length, 0);
    // The reconnect's snapshot still catches the fresh failure up.
    h.t3.shell({ kind: "snapshot", snapshot: { threads: [thread("main", "failed", { latestRunCompletedAt: new Date().toISOString() })] } });
    await h.settled(() => h.events.length > 0);
    assert.equal(h.t3.dispatched.length, 1);
  } finally { await h.cleanup(); }
});

test("the failover streams resubscribe one at a time across a T3 restart and log one line each way", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "failover-streams-"));
  const logs: string[] = [];
  let failing = 0, live = 0, mostLive = 0, shellSubscriptions = 0;
  let shell: ((event: unknown) => void) | null = null;
  let end: ((error: Error) => void) | null = null;
  const refusedConnect = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  const handle = (onEnd?: (fail: (error: Error) => void) => void) => {
    live += 1; mostLive = Math.max(mostLive, live);
    let cancelled = false;
    const done = new Promise<void>((_resolve, reject) => onEnd?.(reject));
    done.catch(() => {});
    return { done, cancel() { if (!cancelled) { cancelled = true; live -= 1; } } };
  };
  const streams = {
    subscribeShell(onItem: (event: unknown) => void) {
      shellSubscriptions += 1;
      if (failing > 0) { failing -= 1; return { done: Promise.reject(refusedConnect()), cancel() {} }; }
      shell = onItem;
      return handle((fail) => { end = fail; });
    },
    subscribeTasks() { return handle(); },
  };
  const store = createFailoverStore({ file: path.join(dir, "model-failover.json"), log: () => {} });
  const failover = createModelFailover({
    streams: streams as any, rpc: async () => ({ call: async () => null }), store, log: (line) => logs.push(line),
    bots: async () => [], routineChain: async () => [], retryMs: 5, maxRetryMs: 20,
  });
  try {
    void failover.start();
    await new Promise((resolve) => setImmediate(resolve));
    shell!({ kind: "snapshot", snapshot: { threads: [] } });
    assert.equal(live, 2, "one shell and one task subscription");
    failing = 5;
    shell = null;
    end!(new Error("socket closed 1006 "));
    for (let i = 0; i < 200 && !shell; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(shellSubscriptions, 7, "the first, five refused, and the one that works");
    assert.ok(mostLive <= 2, "no subscription left behind across reconnects");
    shell!({ kind: "snapshot", snapshot: { threads: [] } });
    assert.equal(logs.length, 2, logs.join("\n"));
    assert.match(logs[0]!, /model failover: T3 stream ended: socket closed/);
    assert.match(logs[1]!, /model failover: T3 streams back after 5 failed reconnects/);
  } finally {
    failover.stop();
    assert.equal(live, 0);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test("a config read interrupted by T3 shutting down is retried, not cached as 'no backup'", async () => {
  const interrupted = () => Object.assign(new Error("interrupted"), { cause: [{ _tag: "Interrupt" }] });
  const h = await bouncing({ "server.getConfig": [interrupted()] });
  try {
    h.t3.shell({ kind: "thread.updated", thread: thread("main", "failed", { lastErrorClass: "usage_limit" }) });
    await h.settled(() => h.events.length > 0);
    assert.equal(h.t3.dispatched.length, 1);
  } finally { await h.cleanup(); }
});
