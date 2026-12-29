import assert from "node:assert/strict";
import test from "node:test";
import { createPushNotifier } from "./push.mts";

// The gateway's T3 socket drops about once a minute (close 1006). These tests drive one notifier
// through drops and reconnects and check that what happened in the gap is announced exactly once.

const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "main", notifications: true, hidden: false };

type Thread = Record<string, unknown> & { id: string };

function main(status: string, extra: Partial<Thread> = {}): Thread {
  return { id: "main", projectId: "project", status, activityRunStatus: status, pendingRuntimeRequest: null, updatedAt: "2026-12-13T10:00:00.000Z", lineage: { rootThreadId: "main", parentThreadId: null }, ...extra };
}

function side(id: string, request: string | null, extra: Partial<Thread> = {}): Thread {
  return { id, projectId: "project", status: request ? "waiting" : "idle", pendingRuntimeRequest: request ? { id: request } : null, updatedAt: "2026-12-13T10:00:00.000Z", lineage: { parentThreadId: "main", sideChat: true }, ...extra };
}

async function until(check: () => boolean, label = "condition") {
  for (let i = 0; i < 400; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.fail(`timed out waiting for ${label}`);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** A T3 client whose shell stream can be dropped, and a clock the test moves. */
function harness(options: { retryMs?: number; maxRetryMs?: number; firstRetryMs?: number; stableConnectionMs?: number; random?: () => number } = {}) {
  let handler: ((event: unknown) => void) | null = null;
  let drop: ((error?: Error) => void) | null = null;
  let connects = 0;
  let clock = Date.parse("2026-12-13T10:00:00.000Z");
  const sent: any[] = [];
  const logs: string[] = [];
  const waits: number[] = [];
  const client = {
    stream(_tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      handler = onItem;
      let end!: () => void, fail!: (error: Error) => void;
      const done = new Promise<void>((resolve, reject) => { end = resolve; fail = reject; });
      drop = (error) => (error ? fail(error) : end());
      return { done, cancel() {} };
    },
  };
  const notifier = createPushNotifier({
    connect: async () => { connects += 1; return client as any; },
    bots: async () => [bot as any],
    send: async (payload) => { sent.push(payload); },
    retryMs: options.retryMs ?? 50,
    ...(options.maxRetryMs ? { maxRetryMs: options.maxRetryMs } : {}),
    firstRetryMs: options.firstRetryMs ?? 1,
    ...(options.stableConnectionMs !== undefined ? { stableConnectionMs: options.stableConnectionMs } : {}),
    random: options.random ?? (() => 0),
    now: () => new Date(clock),
    log: (line) => logs.push(line),
    onRetryWait: (ms) => waits.push(ms),
  });
  return {
    notifier,
    sent,
    logs,
    waits,
    connects: () => connects,
    advance(ms: number) { clock += ms; },
    at(ms = 0) { return new Date(clock + ms).toISOString(); },
    emit(event: unknown) { handler!(event); },
    snapshot(threads: Thread[]) { handler!({ kind: "snapshot", snapshot: { threads } }); },
    update(thread: Thread) { handler!({ kind: "thread.updated", thread }); },
    /** Ends the shell stream, then waits for the notifier to subscribe again. */
    async reconnect(error = new Error("socket closed 1006")) {
      const before = connects;
      drop!(error);
      await until(() => connects > before, "reconnect");
    },
  };
}

test("a request asked during the gap notifies once after the reconnect, and not again on a later snapshot", async () => {
  const t = harness();
  void t.notifier.start();
  await until(() => t.connects() === 1);
  t.snapshot([side("side-1", null), side("side-2", null)]);
  await t.reconnect();
  t.advance(400);
  // While the socket was down, side chat 1 asked for approval.
  t.snapshot([side("side-1", "r-1", { updatedAt: t.at() }), side("side-2", null)]);
  await until(() => t.sent.length === 1, "the missed waiting push");
  assert.deepEqual([t.sent[0].kind, t.sent[0].tag], ["waiting", "waiting:alpha:side-1"]);
  // The same state again (another drop, or T3 replaying its snapshot) is already announced.
  await t.reconnect();
  t.snapshot([side("side-1", "r-1", { updatedAt: t.at() }), side("side-2", null)]);
  t.snapshot([side("side-1", "r-1", { updatedAt: t.at() }), side("side-2", null)]);
  await settle();
  assert.equal(t.sent.length, 1, "no duplicate waiting push");
  t.notifier.stop();
});

test("a run that started and finished during the gap notifies finished once", async () => {
  const t = harness();
  void t.notifier.start();
  await until(() => t.connects() === 1);
  t.snapshot([main("completed", { latestRunStartedAt: "2026-12-13T09:00:00.000Z" })]);
  await t.reconnect();
  t.advance(300);
  // No "running" state was ever seen: the new run's start time says it happened in the gap.
  const finished = main("completed", { latestRunStartedAt: t.at(-100), updatedAt: t.at() });
  t.snapshot([finished]);
  await until(() => t.sent.length === 1, "the missed finished push");
  assert.equal(t.sent[0].kind, "finished");
  t.snapshot([finished]);
  await t.reconnect();
  t.snapshot([finished]);
  await settle();
  assert.equal(t.sent.length, 1, "no duplicate finished push");
  t.notifier.stop();
});

test("a run seen running before the drop that completed in the gap notifies finished once", async () => {
  const t = harness();
  void t.notifier.start();
  await until(() => t.connects() === 1);
  const started = "2026-12-13T09:59:00.000Z";
  t.snapshot([main("running", { latestRunStartedAt: started })]);
  await t.reconnect();
  t.snapshot([main("completed", { latestRunStartedAt: started })]);
  await until(() => t.sent.length === 1);
  assert.equal(t.sent[0].kind, "finished");
  await t.reconnect();
  t.snapshot([main("completed", { latestRunStartedAt: started })]);
  await settle();
  assert.equal(t.sent.length, 1);
  t.notifier.stop();
});

test("what was announced before the drop stays quiet after it, and an answer in the gap resolves it", async () => {
  const t = harness();
  void t.notifier.start();
  await until(() => t.connects() === 1);
  t.snapshot([side("side-1", null), main("completed", { latestRunStartedAt: "2026-12-13T09:00:00.000Z" })]);
  t.update(side("side-1", "r-1"));
  await until(() => t.sent.length === 1);
  await t.reconnect();
  // Same request still pending and the same old run: nothing new.
  t.snapshot([side("side-1", "r-1"), main("completed", { latestRunStartedAt: "2026-12-13T09:00:00.000Z" })]);
  await settle();
  assert.equal(t.sent.length, 1, "the pending request is not announced twice");
  await t.reconnect();
  // Answered and a second request asked, all in the gap: close the old notice, then announce the new one.
  t.snapshot([side("side-1", "r-2"), main("completed", { latestRunStartedAt: "2026-12-13T09:00:00.000Z" })]);
  await until(() => t.sent.length === 3);
  assert.deepEqual(t.sent.slice(1).map((p) => [p.kind, p.tag]), [["resolved", "waiting:alpha:side-1"], ["waiting", "waiting:alpha:side-1"]]);
  assert.match(t.sent[2].url, /request=r-2/);
  t.notifier.stop();
});

test("a thread first seen after a drop notifies only for what happened after the drop", async () => {
  const t = harness();
  void t.notifier.start();
  await until(() => t.connects() === 1);
  t.snapshot([]);
  const droppedAt = t.at();
  await t.reconnect();
  t.advance(500);
  t.snapshot([
    side("old-wait", "r-old", { updatedAt: "2026-12-13T08:00:00.000Z" }),
    side("new-wait", "r-new", { updatedAt: t.at() }),
    side("archived", "r-a", { updatedAt: t.at(), archivedAt: t.at() }),
    side("snoozed", "r-s", { updatedAt: t.at(), snoozedUntil: t.at(3_600_000) }),
  ]);
  await until(() => t.sent.length >= 1);
  await settle();
  assert.deepEqual(t.sent.map((p) => p.tag), ["waiting:alpha:new-wait"], `only the thread created after ${droppedAt} speaks`);
  t.notifier.stop();
});

test("the first snapshot of the process only seeds, even after a failed first connection", async () => {
  const t = harness();
  void t.notifier.start();
  await until(() => t.connects() === 1);
  await t.reconnect();
  t.snapshot([side("side-1", "r-1", { updatedAt: t.at() }), main("completed", { latestRunStartedAt: t.at() })]);
  await settle();
  assert.deepEqual(t.sent, [], "startup state is history, not news");
  t.notifier.stop();
});

test("the first retry after a drop is short and jittered, then backs off up to retryMs, and logs carry ISO times", async () => {
  let roll = 0.5;
  const t = harness({ firstRetryMs: 4, retryMs: 20, random: () => roll });
  void t.notifier.start();
  await until(() => t.connects() === 1);
  t.snapshot([]);
  await t.reconnect();
  assert.equal(t.waits[0], 6, "first retry: firstRetryMs plus up to 100% jitter");
  // Drops before any snapshot arrives count as failures and double the wait, capped at retryMs.
  roll = 0;
  await t.reconnect();
  await t.reconnect();
  await t.reconnect();
  assert.deepEqual(t.waits.slice(1), [8, 16, 20]);
  // A connection that stayed up past stableConnectionMs (10 s by default, on the test clock) was healthy: the next drop starts over.
  t.snapshot([]);
  t.advance(10_000);
  await t.reconnect();
  assert.equal(t.waits.at(-1), 4);
  const ended = t.logs.find((line) => line.includes("T3 shell stream ended: socket closed 1006"));
  assert.match(ended ?? "", /^push: T3 shell stream ended: socket closed 1006 \[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\]$/);
  // One line per outage, not one per retry (upstream's throttled log); the back line says what the gap held.
  assert.ok(!t.logs.some((line) => line.includes("reconnecting in")));
  assert.ok(t.logs.some((line) => /^push: T3 streams back( after \d+ failed reconnects?)?; 0 notices from a \d+ ms gap \[[^\]]+Z\]$/.test(line)), t.logs.join("\n"));
  t.notifier.stop();
});

test("a long outage backs off past retryMs up to maxRetryMs after the quick retries", async () => {
  const t = harness({ firstRetryMs: 1, retryMs: 4, maxRetryMs: 20 });
  void t.notifier.start();
  await until(() => t.connects() === 1);
  t.snapshot([]);
  for (let i = 0; i < 10; i += 1) await t.reconnect();
  assert.deepEqual(t.waits, [1, 2, 4, 4, 4, 4, 4, 8, 16, 20]);
  t.notifier.stop();
});

test("the default first retry is 250 to 500 ms, not the old flat 5 s", async () => {
  for (const [roll, expected] of [[0, 250], [0.999, 500]] as const) {
    const logs: string[] = [];
    let drop!: () => void;
    const notifier = createPushNotifier({
      connect: async () => ({ stream: (_tag: string, _payload: unknown) => ({ done: new Promise<void>((resolve) => { drop = resolve; }), cancel() {} }) }) as any,
      bots: async () => [],
      send: async () => {},
      random: () => roll,
      log: (line) => logs.push(line),
      onRetryWait: (ms) => logs.push(`reconnecting in ${ms} ms`),
    });
    void notifier.start();
    await until(() => !!drop);
    drop();
    await until(() => logs.some((line) => line.includes("reconnecting in")));
    assert.match(logs.find((line) => line.includes("reconnecting in"))!, new RegExp(`reconnecting in ${expected} ms`));
    notifier.stop();
  }
});

test("drops right after the snapshot keep backing off instead of retrying every 250 to 500 ms", async () => {
  const t = harness({ firstRetryMs: 1, retryMs: 4, maxRetryMs: 20 });
  void t.notifier.start();
  await until(() => t.connects() === 1);
  // A crash-looping T3: every connection sends its snapshot and drops at once.
  for (let i = 0; i < 10; i += 1) {
    t.snapshot([]);
    await t.reconnect();
  }
  assert.deepEqual(t.waits, [1, 2, 4, 4, 4, 4, 4, 8, 16, 20]);
  t.notifier.stop();
});

test("a connection that lasts past stableConnectionMs, or delivers a live event, resets to the quick retry", async () => {
  const t = harness({ firstRetryMs: 1, retryMs: 50, stableConnectionMs: 1_000 });
  void t.notifier.start();
  await until(() => t.connects() === 1);
  t.snapshot([]);
  await t.reconnect();
  t.snapshot([]);
  t.advance(999);
  await t.reconnect();
  assert.deepEqual(t.waits, [1, 2], "999 ms is not stable yet");
  t.snapshot([]);
  t.advance(1_000);
  await t.reconnect();
  assert.equal(t.waits.at(-1), 1, "a stable connection starts over");
  t.snapshot([]);
  await t.reconnect();
  assert.equal(t.waits.at(-1), 2);
  // A live update after the snapshot also proves the connection worked.
  t.snapshot([side("side-1", null)]);
  t.update(side("side-1", null, { updatedAt: t.at() }));
  await t.reconnect();
  assert.equal(t.waits.at(-1), 1, "a live event starts over");
  t.notifier.stop();
});

test("a half-open socket: a thread created in the silence before the close still notifies, once", async () => {
  const t = harness();
  void t.notifier.start();
  await until(() => t.connects() === 1);
  t.snapshot([side("known", "r-known", { updatedAt: t.at() })]);
  const lastEvent = t.at();
  // The socket goes quiet; T3 creates a thread 30 s later; the close only fires at 60 s.
  const created = t.at(30_000);
  t.advance(60_000);
  await t.reconnect();
  t.advance(400);
  t.snapshot([
    side("known", "r-known", { updatedAt: lastEvent }),
    side("old", "r-old", { updatedAt: t.at(-3_600_000) }),
    side("silent-gap", "r-new", { updatedAt: created }),
  ]);
  await until(() => t.sent.length >= 1, "the push for the thread created before the close");
  await settle();
  assert.deepEqual(t.sent.map((p) => p.tag), ["waiting:alpha:silent-gap"], "the known request and the old thread stay quiet");
  await t.reconnect();
  t.snapshot([
    side("known", "r-known", { updatedAt: lastEvent }),
    side("old", "r-old", { updatedAt: t.at(-3_600_000) }),
    side("silent-gap", "r-new", { updatedAt: created }),
  ]);
  await settle();
  assert.equal(t.sent.length, 1, "no duplicate after another drop");
  t.notifier.stop();
});

test("a reconnect changing primary from A to B while pendingRequestCount grows does not emit a premature resolved push", async () => {
  const t = harness();
  void t.notifier.start();
  await until(() => t.connects() === 1);
  t.snapshot([side("side-1", null)]);
  t.update(side("side-1", "r-1", { pendingRequestCount: 1 }));
  await until(() => t.sent.length === 1);
  await t.reconnect();
  t.snapshot([side("side-1", "r-2", { pendingRequestCount: 2 })]);
  await until(() => t.sent.length === 2);
  await settle();
  assert.deepEqual(t.sent.map((p) => [p.kind, p.tag, p.renotify]), [
    ["waiting", "waiting:alpha:side-1", undefined],
    ["waiting", "waiting:alpha:side-1", true],
  ]);
  assert.match(t.sent[1].url, /request=r-2/);
  t.notifier.stop();
});
