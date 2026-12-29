import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { accountsFromBuckets, createUsageLedger, nextScanWatermark, providerForSourcePath, turnsFromProjection, usageDays, usageEntryFilter, type UsageEntry, type UsageProjection } from "./bot-usage.mts";

const NOW = Date.parse("2026-11-16T12:00:00Z");
const tokens = { inputTokens: 10, cachedInputTokens: 2, cacheCreationTokens: 1, outputTokens: 5, models: ["model-a"] };
const projection = (over: Partial<UsageProjection> = {}): UsageProjection => ({
  thread: { id: "th1" },
  providerTurns: [{ id: "t1", runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { ...tokens } }],
  messages: [{ id: "msg1", createdBy: "user" }],
  attempts: [{ id: "a1", runId: "r1" }],
  runs: [{ id: "r1", userMessageId: "msg1", modelSelection: { model: "fallback-model" } }],
  ...over,
});
const entry = (over: Partial<UsageEntry>): UsageEntry => ({ key: "th1:t1", day: "2026-11-16", bot: "scout", source: "you", model: "model-a", input: 10, cached: 2, cacheWrite: 1, output: 5, ...over });

async function ledgerHarness() {
  const dir = await mkdtemp(path.join(tmpdir(), "bot-usage-test-"));
  const file = path.join(dir, "usage", "ledger.json");
  const ledger = createUsageLedger({ file, now: () => NOW });
  return { dir, file, ledger, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("a turn run by the person, a routine or another Bot is classified so", () => {
  const [you] = turnsFromProjection(projection(), { bot: "scout", timeZone: "UTC" });
  assert.equal(you!.source, "you");
  const [routine] = turnsFromProjection(projection({ messages: [{ id: "msg1", scheduledTaskId: "task-1" }] }), { bot: "scout", timeZone: "UTC" });
  assert.equal(routine!.source, "routine");
  const [agent] = turnsFromProjection(projection({ messages: [{ id: "msg1", createdBy: "agent" }] }), { bot: "scout", timeZone: "UTC" });
  assert.equal(agent!.source, "bot");
  const [server] = turnsFromProjection(projection({ messages: [{ id: "msg1", creationSource: "server" }] }), { bot: "scout", timeZone: "UTC" });
  assert.equal(server!.source, "bot");
  // A run whose message is missing counts as the person's, not a Bot's.
  const [lost] = turnsFromProjection(projection({ runs: [] }), { bot: "scout", timeZone: "UTC" });
  assert.equal(lost!.source, "you");
});

test("a routine turn stays routine when T3's projection window drops its triggering message", () => {
  const scheduledMsgId = "scheduled-task-message:task-1:1733800000000:scheduled";
  const manualMsgId = "scheduled-task-message:scheduled-task:command:mcp:abc:1733800000000:manual";
  const webhookMsgId = "scheduled-task-message:task-1:webhook:delivery:relay:abc-123";

  for (const userMessageId of [scheduledMsgId, manualMsgId, webhookMsgId]) {
    const [entry] = turnsFromProjection(projection({
      messages: [],
      runs: [{ id: "r1", userMessageId, modelSelection: { model: "fallback-model" } }],
    }), { bot: "scout", timeZone: "UTC" });
    assert.equal(entry!.source, "routine", `expected routine for ${userMessageId}`);
  }

  // If the triggering message IS still present without scheduledTaskId, trust the message over its id shape.
  const [presentNonRoutine] = turnsFromProjection(projection({
    messages: [{ id: scheduledMsgId, createdBy: "user" }],
    runs: [{ id: "r1", userMessageId: scheduledMsgId, modelSelection: { model: "fallback-model" } }],
  }), { bot: "scout", timeZone: "UTC" });
  assert.equal(presentNonRoutine!.source, "you");

  // Empty scheduledTaskId is not treated as a routine.
  const [emptyTask] = turnsFromProjection(projection({
    messages: [{ id: "msg1", scheduledTaskId: "" }],
  }), { bot: "scout", timeZone: "UTC" });
  assert.equal(emptyTask!.source, "you");
});

test("re-scanning a thread after its triggering message or run ages out preserves routine/bot source and heals prior misattribution", async () => {
  const h = await ledgerHarness();
  try {
    // 1. A bot-triggered turn and a routine-triggered turn are recorded when their messages are in the window.
    const initial = turnsFromProjection({
      thread: { id: "th1" },
      attempts: [
        { id: "a1", runId: "r1" },
        { id: "a2", runId: "r2" },
      ],
      runs: [
        { id: "r1", userMessageId: "msg-bot" },
        { id: "r2", userMessageId: "scheduled-task-message:task-1:1733800000000:scheduled" },
      ],
      messages: [
        { id: "msg-bot", createdBy: "agent" },
        { id: "scheduled-task-message:task-1:1733800000000:scheduled", scheduledTaskId: "task-1" },
      ],
      providerTurns: [
        { id: "t-bot", runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { ...tokens } },
        { id: "t-routine", runAttemptId: "a2", completedAt: "2026-11-16T10:01:00Z", turnTokenUsage: { ...tokens } },
      ],
    }, { bot: "scout", timeZone: "UTC" });
    await h.ledger.add(initial);

    // 2. Later, both messages (and even r2's run) age out of T3's projection window.
    const agedOut = turnsFromProjection({
      thread: { id: "th1" },
      attempts: [{ id: "a1", runId: "r1" }],
      runs: [{ id: "r1", userMessageId: "msg-bot" }],
      messages: [],
      providerTurns: [
        { id: "t-bot", runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { ...tokens, outputTokens: 9 } },
        { id: "t-routine", runAttemptId: "a2", completedAt: "2026-11-16T10:01:00Z", turnTokenUsage: { inputTokens: 10, cachedInputTokens: 2, cacheCreationTokens: 1, outputTokens: 5 } },
      ],
    }, { bot: "scout", timeZone: "UTC" });
    assert.deepEqual(agedOut.map((e) => e.source), ["you", "you"]);
    assert.equal(agedOut[1]!.model, "unknown");
    await h.ledger.add(agedOut);

    // 3. A previously misclassified "you" routine entry heals to "routine" once re-scanned with run.userMessageId.
    await h.ledger.add([entry({ key: "th1:t-heal", source: "you" })]);
    const healed = turnsFromProjection(projection({
      messages: [],
      runs: [{ id: "r1", userMessageId: "scheduled-task-message:task-1:1733800000000:scheduled" }],
      providerTurns: [{ id: "t-heal", runAttemptId: "a1", completedAt: "2026-11-16T10:02:00Z", turnTokenUsage: { ...tokens } }],
    }), { bot: "scout", timeZone: "UTC" });
    await h.ledger.add(healed);

    // 4. An explicit user message present in the projection CAN correct a prior "routine" entry to "you".
    await h.ledger.add([entry({ key: "th1:t-confirmed-you", source: "routine" })]);
    const confirmedYou = turnsFromProjection(projection({
      messages: [{ id: "msg1", createdBy: "user" }],
      runs: [{ id: "r1", userMessageId: "msg1" }],
      providerTurns: [{ id: "t-confirmed-you", runAttemptId: "a1", completedAt: "2026-11-16T10:03:00Z", turnTokenUsage: { ...tokens } }],
    }), { bot: "scout", timeZone: "UTC" });
    await h.ledger.add(confirmedYou);

    const saved = await h.ledger.load();
    const byKey = new Map(saved.entries.map((e) => [e.key, e]));
    assert.equal(byKey.get("th1:t-bot")?.source, "bot");
    assert.equal(byKey.get("th1:t-bot")?.output, 9);
    assert.equal(byKey.get("th1:t-routine")?.source, "routine");
    assert.equal(byKey.get("th1:t-routine")?.model, "model-a");
    assert.equal(byKey.get("th1:t-heal")?.source, "routine");
    assert.equal(byKey.get("th1:t-confirmed-you")?.source, "you");
  } finally { await h.cleanup(); }
});

test("migrating a legacy 200-char truncated key preserves routine source only when the replay has no triggering message", async () => {
  const h = await ledgerHarness();
  try {
    const prefix = "x".repeat(200);
    const legacyUnresolvedKey = `th1:${prefix}`;
    const prefix2 = "y".repeat(200);
    const legacyConfirmedKey = `th1:${prefix2}`;
    await mkdir(path.dirname(h.file), { recursive: true });
    await writeFile(h.file, JSON.stringify({
      version: 1,
      since: "2026-11-15T00:00:00.000Z",
      entries: [
        entry({ key: legacyUnresolvedKey, bot: "scout", source: "routine", input: 7, cached: 2, cacheWrite: 1, output: 5 }),
        entry({ key: legacyConfirmedKey, bot: "scout", source: "routine", input: 7, cached: 2, cacheWrite: 1, output: 5 }),
      ],
    }));

    // Replay 1: long turn whose triggering message/run aged out -> supersedes legacy key while keeping "routine".
    const agedReplay = turnsFromProjection(projection({
      attempts: [],
      runs: [],
      messages: [],
      providerTurns: [{ id: `${prefix}a`, runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { ...tokens } }],
    }), { bot: "scout", timeZone: "UTC" });
    // Replay 2: long turn whose triggering message IS present as "user" -> supersedes legacy key and sets "you".
    const confirmedReplay = turnsFromProjection(projection({
      messages: [{ id: "msg1", createdBy: "user" }],
      runs: [{ id: "r1", userMessageId: "msg1" }],
      providerTurns: [{ id: `${prefix2}b`, runAttemptId: "a1", completedAt: "2026-11-16T10:01:00Z", turnTokenUsage: { ...tokens } }],
    }), { bot: "scout", timeZone: "UTC" });

    await h.ledger.add([...agedReplay, ...confirmedReplay]);
    const saved = await h.ledger.load();
    assert.equal(saved.entries.length, 2);
    const byKey = new Map(saved.entries.map((e) => [e.key, e]));
    assert.equal(byKey.has(legacyUnresolvedKey), false);
    assert.equal(byKey.has(legacyConfirmedKey), false);
    assert.equal(byKey.get(agedReplay[0]!.key)?.source, "routine");
    assert.equal(byKey.get(confirmedReplay[0]!.key)?.source, "you");
  } finally { await h.cleanup(); }
});

test("the turn's reported model wins, then the run's, then unknown", () => {
  assert.equal(turnsFromProjection(projection(), { bot: "s" })[0]!.model, "model-a");
  assert.equal(turnsFromProjection(projection({ providerTurns: [{ id: "t1", runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { ...tokens, models: ["m1", "m2"] } }] }), { bot: "s" })[0]!.model, "multiple");
  const noReport = turnsFromProjection(projection({ providerTurns: [{ id: "t1", runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { inputTokens: 1, outputTokens: 1 } }] }), { bot: "s" });
  assert.equal(noReport[0]!.model, "fallback-model");
  const noRun = turnsFromProjection(projection({ attempts: [], runs: [], providerTurns: [{ id: "t1", runAttemptId: "a9", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { inputTokens: 1, outputTokens: 1 } }] }), { bot: "s" });
  assert.equal(noRun[0]!.model, "unknown");
  // A junk model name is dropped and the run's model is used instead.
  const junk = turnsFromProjection(projection({ providerTurns: [{ id: "t1", runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { ...tokens, models: ["not a model!"] } }] }), { bot: "s" });
  assert.equal(junk[0]!.model, "fallback-model");
});

test("subagent usage rides on the turn's counts, junk ignored", () => {
  const withOther = turnsFromProjection(projection({ providerTurns: [{ id: "t1", runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { ...tokens, otherUsage: { inputTokens: 7, outputTokens: 3 } } }] }), { bot: "s" })[0]!;
  // inputTokens 10 include 2 cached and 1 cache write, so 7 are uncached; the subagent adds 7.
  assert.deepEqual([withOther.input, withOther.output], [14, 8]);
  assert.deepEqual([withOther.cached, withOther.cacheWrite], [2, 1]);
  const badOther = turnsFromProjection(projection({ providerTurns: [{ id: "t1", runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { ...tokens, otherUsage: { inputTokens: -4, outputTokens: "3" } } }] }), { bot: "s" })[0]!;
  assert.deepEqual([badOther.input, badOther.output], [7, 5]);
});

test("malformed turns and counts are ignored, not guessed", () => {
  const entries = turnsFromProjection(projection({
    providerTurns: [
      { id: "ok", runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { inputTokens: -5, outputTokens: "12", cachedInputTokens: 1.5, cacheCreationTokens: Number.NaN, models: ["model-a"] } },
      { id: "skipped-status", runAttemptId: "a1", completedAt: "2026-11-16T10:01:00Z", turnTokenUsage: { usageStatus: "unavailable", inputTokens: 99, models: ["model-a"] } },
      { id: "skipped-local", runAttemptId: "a1", completedAt: "2026-11-16T10:02:00Z", turnTokenUsage: { localCommand: true, inputTokens: 99, models: ["model-a"] } },
      { id: "skipped-date", runAttemptId: "a1", completedAt: "not a date", turnTokenUsage: { inputTokens: 99, models: ["model-a"] } },
      { id: "no-usage", runAttemptId: "a1", completedAt: "2026-11-16T10:03:00Z" },
    ],
  }), { bot: "scout", timeZone: "UTC" });
  assert.equal(entries.length, 1);
  assert.deepEqual([entries[0]!.input, entries[0]!.cached, entries[0]!.cacheWrite, entries[0]!.output], [0, 0, 0, 0]);
  assert.equal(entries[0]!.key, "th1:ok");
  assert.deepEqual(turnsFromProjection(projection({ thread: undefined }), { bot: "s" }), []);
  assert.deepEqual(turnsFromProjection(projection({ providerTurns: null }), { bot: "s" }), []);
  assert.deepEqual(turnsFromProjection(null, { bot: "s" }), []);
});

test("a turn is bucketed on the day it finished, in the reader's zone", () => {
  const p = projection({ providerTurns: [{ id: "t1", runAttemptId: "a1", completedAt: "2026-11-16T23:30:00Z", turnTokenUsage: { ...tokens } }] });
  assert.equal(turnsFromProjection(p, { bot: "s", timeZone: "Europe/Istanbul" })[0]!.day, "2026-11-17");
  assert.equal(turnsFromProjection(p, { bot: "s", timeZone: "UTC" })[0]!.day, "2026-11-16");
  // An unusable zone falls back to UTC rather than throwing.
  assert.equal(turnsFromProjection(p, { bot: "s", timeZone: "Not/AZone" })[0]!.day, "2026-11-16");
});

test("a second pass with the same turn replaces its entry instead of doubling it", async () => {
  const h = await ledgerHarness();
  try {
    await h.ledger.add([entry({})]);
    await h.ledger.add([entry({ input: 20, output: 9 })]);
    await h.ledger.save();
    const { rows } = await h.ledger.rows({ days: 7, timeZone: "UTC" });
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0]!.input, rows[0]!.output, rows[0]!.turns], [20, 9, 1]);
    const state = JSON.parse(await readFile(h.file, "utf8"));
    assert.deepEqual(state.entries.map((e: UsageEntry) => e.key), ["th1:t1"]);
  } finally { await h.cleanup(); }
});

test("entries older than 90 days are dropped", async () => {
  const h = await ledgerHarness();
  try {
    await h.ledger.add([entry({ key: "old", day: "2026-08-01" }), entry({ key: "kept", day: "2026-08-20" }), entry({ key: "fresh", day: "2026-11-16" })]);
    await h.ledger.save();
    const state = JSON.parse(await readFile(h.file, "utf8"));
    assert.deepEqual(state.entries.map((e: UsageEntry) => e.key).sort(), ["fresh", "kept"]);
    assert.match(state.since as string, /^2026-11-16T/);
  } finally { await h.cleanup(); }
});

test("rows aggregate per day, Bot, source and model over exactly 7 or 30 days", async () => {
  const h = await ledgerHarness();
  try {
    await h.ledger.add([
      entry({ key: "1", day: "2026-11-16", bot: "scout", source: "you", model: "model-a" }),
      entry({ key: "2", day: "2026-11-16", bot: "scout", source: "you", model: "model-a", input: 5, cached: 0, cacheWrite: 0, output: 0 }),
      entry({ key: "3", day: "2026-11-16", bot: "scout", source: "routine", model: "model-a" }),
      entry({ key: "4", day: "2026-11-15", bot: "scribe", source: "you", model: "model-b", output: 7 }),
      entry({ key: "5", day: "2026-11-09", bot: "scout", source: "you", model: "model-a" }),
    ]);
    const week = await h.ledger.rows({ days: 7, timeZone: "UTC" });
    assert.deepEqual([week.since, week.until, week.days[0], week.days.length], ["2026-11-10", "2026-11-16", "2026-11-10", 7]);
    assert.match(week.ledgerSince, /^2026-11-16T/);
    assert.equal(week.rows.length, 3);
    const mine = week.rows.find((row) => row.source === "you" && row.bot === "scout")!;
    assert.deepEqual([mine.day, mine.model, mine.input, mine.output, mine.turns], ["2026-11-16", "model-a", 15, 5, 2]);
    assert.deepEqual(week.rows.filter((row) => row.day === "2026-11-09").length, 0);
    const month = await h.ledger.rows({ days: 30, timeZone: "UTC" });
    assert.equal(month.days.length, 30);
    assert.equal(month.rows.length, 4);
    assert.equal((await h.ledger.rows({ days: 7, timeZone: "Europe/Istanbul" })).timeZone, "Europe/Istanbul");
    assert.equal(typeof (await h.ledger.rows({ days: 7, timeZone: "Not/AZone" })).timeZone, "string");
  } finally { await h.cleanup(); }
});

test("saved personal usage in an adopted project is excluded from totals", async () => {
  const h = await ledgerHarness();
  try {
    await h.ledger.add([
      entry({ key: "thread:personal:turn", output: 100 }),
      entry({ key: "thread:routine:turn", output: 7, source: "routine" }),
      entry({ key: "thread:unseen:turn", output: 3 }),
    ]);
    await h.ledger.save();
    const reopened = createUsageLedger({ file: h.file, now: () => NOW });
    const include = usageEntryFilter(new Map([["scout", "shared"]]), new Map([
      ["thread:personal", { projectId: "shared" }],
      ["thread:routine", { projectId: "shared", owner: "scout" }],
    ]));
    const { rows } = await reopened.rows({ days: 7, timeZone: "UTC", include });
    assert.deepEqual(rows.map((row) => [row.source, row.output]), [["routine", 7], ["you", 3]]);
    assert.equal((await reopened.load()).entries.length, 3);
  } finally { await h.cleanup(); }
});

test("the ledger file is written atomically, 0600, and reads back", async () => {
  const h = await ledgerHarness();
  try {
    await h.ledger.add([entry({})]);
    await h.ledger.save();
    // Windows has no POSIX modes; its file ACLs come from the user's profile directory.
    if (process.platform !== "win32") {
      assert.equal(((await stat(h.file)).mode & 0o777), 0o600);
      assert.equal((await stat(path.join(h.dir, "usage")).then((s) => s.mode & 0o777)), 0o700);
    }
    // Counts only: nothing but the entry fields is stored.
    const saved = JSON.parse(await readFile(h.file, "utf8"));
    assert.deepEqual(Object.keys(saved).sort(), ["entries", "since", "version"]);
    assert.deepEqual(Object.keys(saved.entries[0]).sort(), ["bot", "cacheWrite", "cached", "day", "input", "key", "model", "output", "source"]);
    const reopened = createUsageLedger({ file: h.file, now: () => NOW });
    const { rows } = await reopened.rows({ days: 7, timeZone: "UTC" });
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0]!.bot, rows[0]!.input, rows[0]!.turns], ["scout", 10, 1]);
  } finally { await h.cleanup(); }
});

test("a transient ledger read failure is retried before merging new turns", async (t) => {
  const h = await ledgerHarness();
  t.after(h.cleanup);
  await h.ledger.add([entry({ key: "old" })]);
  await h.ledger.save();
  const reopened = createUsageLedger({ file: h.file, now: () => NOW });
  const failure = Object.assign(new Error("temporary read failure"), { code: "EIO" });
  t.mock.method(fs, "readFile", async () => { throw failure; }, { times: 1 });
  const incoming = entry({ key: "new" });
  await assert.rejects(reopened.add([incoming]), { code: "EIO" });
  await reopened.add([incoming]);
  await reopened.save();
  const saved = await createUsageLedger({ file: h.file, now: () => NOW }).load();
  assert.deepEqual(saved.entries.map((item) => item.key), ["old", "new"]);
});

test("a failed backup leaves the damaged ledger in place for a retry", async (t) => {
  const h = await ledgerHarness();
  t.after(h.cleanup);
  const backup = `${h.file}.broken`;
  await mkdir(backup, { recursive: true });
  await writeFile(h.file, "{not json");
  await assert.rejects(h.ledger.add([entry({})]));
  assert.equal(await readFile(h.file, "utf8"), "{not json");
  await rm(backup, { recursive: true });
  await h.ledger.add([entry({})]);
  assert.equal(await readFile(backup, "utf8"), "{not json");
});

test("an unreadable ledger is kept aside, not overwritten", async () => {
  const h = await ledgerHarness();
  try {
    await mkdir(path.dirname(h.file), { recursive: true });
    await writeFile(h.file, "{not json");
    const ledger = createUsageLedger({ file: h.file, now: () => NOW });
    assert.deepEqual((await ledger.rows({ days: 7, timeZone: "UTC" })).rows, []);
    assert.equal(await readFile(`${h.file}.broken`, "utf8"), "{not json");
  } finally { await h.cleanup(); }
});

test("a ledger written with the old seen list still reads, and is saved without it", async () => {
  const h = await ledgerHarness();
  try {
    await mkdir(path.dirname(h.file), { recursive: true });
    await writeFile(h.file, JSON.stringify({ version: 1, since: "2026-11-15T00:00:00.000Z", seen: ["th1:t1"], entries: [entry({})] }));
    const ledger = createUsageLedger({ file: h.file, now: () => NOW });
    assert.equal((await ledger.rows({ days: 7, timeZone: "UTC" })).rows.length, 1);
    await ledger.save();
    assert.equal("seen" in JSON.parse(await readFile(h.file, "utf8")), false);
  } finally { await h.cleanup(); }
});

test("transcript roots map to provider labels, never to a path", () => {
  const home = "/home/u";
  assert.equal(providerForSourcePath("/home/u/.claude/projects/abc", home), "Claude");
  assert.equal(providerForSourcePath("/home/u/.claude-ngc/projects/abc", home), "Claude (ngc)");
  assert.equal(providerForSourcePath("/home/u/.codex/sessions/abc", home), "Codex");
  assert.equal(providerForSourcePath("/home/u/.codex/archived_sessions/abc", home), "Codex");
  assert.equal(providerForSourcePath("/home/u/.grok/sessions/abc", home), "Grok");
  assert.equal(providerForSourcePath("/home/u/.gemini/tmp/abc", home), null);
  assert.equal(providerForSourcePath("/etc/passwd", home), null);
  assert.equal(providerForSourcePath(42, home), null);
  for (const path of ["/home/u/.claude/projects/abc", "/home/u/.claude-ngc/projects/abc", "/home/u/.codex/sessions/abc", "/home/u/.grok/sessions/abc"]) {
    const label = providerForSourcePath(path, home)!;
    assert.ok(label && !label.includes("/") && !label.includes(home), `${label} is a label, not a path`);
  }

  const window = usageDays(7, "UTC", NOW);
  assert.deepEqual([window.since, window.until, window.days.length], ["2026-11-10", "2026-11-16", 7]);
});

test("usage-summary buckets become per-account totals without their paths", () => {
  const accounts = accountsFromBuckets([
    { sourcePath: "/home/u/.claude/projects/abc", totals: { uncachedInputTokens: 10, cachedInputTokens: 2, cacheCreationTokens: 1, outputTokens: 5 }, costUsd: 0.5, unpricedRecords: 2 },
    // Reasoning is already part of output, so it is not added again.
    { sourcePath: "/home/u/.claude/projects/def", totals: { uncachedInputTokens: 4, outputTokens: 1, reasoningTokens: 1 }, costUsd: 0.25 },
    { provider: "gemini", totals: { uncachedInputTokens: 3, outputTokens: 2 }, costUsd: -1 },
    { provider: "   ", totals: { uncachedInputTokens: 1 } },
    "junk",
  ], "/home/u");
  assert.deepEqual(accounts, [
    { account: "Claude", input: 14, cached: 2, cacheWrite: 1, output: 6, costUsd: 0.75, unpricedRecords: 2 },
    { account: "gemini", input: 3, cached: 0, cacheWrite: 0, output: 2, costUsd: 0, unpricedRecords: 0 },
    { account: "Unknown", input: 1, cached: 0, cacheWrite: 0, output: 0, costUsd: 0, unpricedRecords: 0 },
  ]);
  assert.ok(!JSON.stringify(accounts).includes("sourcePath") && !JSON.stringify(accounts).includes("/home/u"));
  assert.deepEqual(accountsFromBuckets(null), []);
});

test("the scan watermark stops below the oldest thread a pass didn't read", () => {
  assert.equal(nextScanWatermark(100, [{ updatedAt: 300, read: true }, { updatedAt: 200, read: true }]), 300);
  // A newer thread read fine must not carry the mark past an older one that failed or was over the cap.
  assert.equal(nextScanWatermark(100, [{ updatedAt: 300, read: true }, { updatedAt: 200, read: false }, { updatedAt: 150, read: true }]), 150);
  assert.equal(nextScanWatermark(100, [{ updatedAt: 200, read: true }, { updatedAt: 200, read: false }]), 199);
  assert.equal(nextScanWatermark(100, [{ updatedAt: 101, read: false }]), 100);
  assert.equal(nextScanWatermark(100, []), 100);
});

test("Windows transcript paths match the home and provider folders regardless of case", () => {
  const winHome = "C:\\Users\\u";
  assert.equal(providerForSourcePath("C:\\Users\\u\\.claude\\projects\\abc", winHome), "Claude");
  assert.equal(providerForSourcePath("C:\\Users\\u\\.claude-work\\projects\\abc", winHome), "Claude (work)");
  assert.equal(providerForSourcePath("c:\\users\\u\\.codex\\sessions\\abc", winHome), "Codex");
  assert.equal(providerForSourcePath("C:/Users/u/.grok/sessions/abc", winHome), "Grok");
  assert.equal(providerForSourcePath("c:\\users\\U\\.CLAUDE-Work\\Projects\\abc", winHome), "Claude (Work)");
  assert.equal(providerForSourcePath("\\\\Host\\Share\\USER\\.Codex\\ARCHIVED_SESSIONS\\abc", "\\\\host\\share\\user"), "Codex");
  assert.equal(providerForSourcePath("C:\\Users\\other\\.codex\\sessions\\abc", winHome), null);
});

test("usage buckets for the same Windows profile casing share an account", () => {
  const rows = accountsFromBuckets([
    { sourcePath: "C:\\Users\\u\\.CLAUDE-Work\\Projects\\a", totals: { outputTokens: 3 } },
    { sourcePath: "c:\\users\\U\\.claude-work\\projects\\b", totals: { outputTokens: 7 } },
  ], "C:\\Users\\u");
  assert.deepEqual(rows.map(({ account, output }) => ({ account, output })), [{ account: "Claude (Work)", output: 10 }]);
});

test("normal-length IDs up to 200 characters keep the exact threadId:turnId key format", () => {
  const threadId = "t".repeat(200);
  const turnId = "u".repeat(200);
  const [item] = turnsFromProjection(projection({
    thread: { id: threadId },
    providerTurns: [{ id: turnId, runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { ...tokens } }],
  }), { bot: "scout", timeZone: "UTC" });
  assert.equal(item!.key, `${threadId}:${turnId}`);
});

test("distinct turns sharing a 200-character prefix are both kept and repeat ingestion stays idempotent (#416)", async () => {
  const h = await ledgerHarness();
  try {
    const prefix = "x".repeat(200);
    const p = projection({
      providerTurns: [
        { id: `${prefix}a`, runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { inputTokens: 10, outputTokens: 4, models: ["model-a"] } },
        { id: `${prefix}b`, runAttemptId: "a1", completedAt: "2026-11-16T10:01:00Z", turnTokenUsage: { inputTokens: 20, outputTokens: 6, models: ["model-a"] } },
      ],
    });
    const first = turnsFromProjection(p, { bot: "scout", timeZone: "UTC" });
    assert.equal(first.length, 2);
    assert.notEqual(first[0]!.key, first[1]!.key);
    assert.ok(first.every((e) => e.key.length > 0 && e.key.length <= 500));

    await h.ledger.add(first);
    await h.ledger.save();
    // Re-ingesting the identical full IDs counts each turn once.
    await h.ledger.add(turnsFromProjection(p, { bot: "scout", timeZone: "UTC" }));
    await h.ledger.save();

    const { rows } = await h.ledger.rows({ days: 7, timeZone: "UTC" });
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0]!.turns, rows[0]!.input, rows[0]!.output], [2, 30, 10]);

    const saved = JSON.parse(await readFile(h.file, "utf8"));
    assert.equal(saved.entries.length, 2);
    for (const savedEntry of saved.entries) {
      assert.deepEqual(Object.keys(savedEntry).sort(), ["bot", "cacheWrite", "cached", "day", "input", "key", "model", "output", "source"]);
    }
  } finally { await h.cleanup(); }
});

test("long thread IDs sharing a 200-character prefix stay distinct and usageEntryFilter filters both short and long IDs with colons", async () => {
  const h = await ledgerHarness();
  try {
    const longPrefix = `ns:sub:${"t".repeat(193)}`;
    assert.equal(longPrefix.length, 200);
    const personalLongThread = `${longPrefix}:personal`;
    const ownedLongThread = `${longPrefix}:owned`;
    const personalShortColonThread = "thread:personal:short";
    const ownedShortColonThread = "thread:owned:short";
    const longTurnId = `${"q".repeat(200)}1`;

    const personalLong = turnsFromProjection(projection({
      thread: { id: personalLongThread },
      providerTurns: [{ id: "t1", runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { inputTokens: 100, outputTokens: 50, models: ["model-a"] } }],
    }), { bot: "scout", timeZone: "UTC" });
    const ownedLong = turnsFromProjection(projection({
      thread: { id: ownedLongThread },
      providerTurns: [{ id: "t1", runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { inputTokens: 12, outputTokens: 7, models: ["model-a"] } }],
    }), { bot: "scout", timeZone: "UTC" });
    // Short colon-containing thread ID with a >200-char turn ID (produces a hashed key).
    const personalShortHashed = turnsFromProjection(projection({
      thread: { id: personalShortColonThread },
      providerTurns: [{ id: longTurnId, runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { inputTokens: 200, outputTokens: 80, models: ["model-a"] } }],
    }), { bot: "scout", timeZone: "UTC" });
    const ownedShortHashed = turnsFromProjection(projection({
      thread: { id: ownedShortColonThread },
      providerTurns: [{ id: longTurnId, runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { inputTokens: 8, outputTokens: 3, models: ["model-a"] } }],
    }), { bot: "scout", timeZone: "UTC" });
    // Legacy unmigrated truncated entry for a unique personal long thread.
    const uniquePersonalLongThread = `${"p".repeat(200)}:only`;
    const legacyPersonalLong = entry({ key: `${uniquePersonalLongThread.slice(0, 200)}:t1`, output: 999 });
    // Legacy unmigrated truncated entry whose 200-char prefix is shared by both a personal and a bot-owned thread.
    const ambiguousLegacyLong = entry({ key: `${longPrefix}:legacy-ambiguous`, input: 1, cached: 0, cacheWrite: 0, output: 2 });

    assert.notEqual(personalLong[0]!.key, ownedLong[0]!.key);
    assert.notEqual(personalShortHashed[0]!.key, ownedShortHashed[0]!.key);

    await h.ledger.add([
      ...personalLong,
      ...ownedLong,
      ...personalShortHashed,
      ...ownedShortHashed,
      entry({ key: `${personalShortColonThread}:t1`, input: 500, cached: 0, cacheWrite: 0, output: 500 }),
      entry({ key: `${ownedShortColonThread}:t1`, input: 5, cached: 0, cacheWrite: 0, output: 4 }),
      legacyPersonalLong,
      ambiguousLegacyLong,
    ]);
    await h.ledger.save();

    const include = usageEntryFilter(new Map([["scout", "shared"]]), new Map([
      [personalLongThread, { projectId: "shared" }],
      [ownedLongThread, { projectId: "shared", owner: "scout" }],
      [personalShortColonThread, { projectId: "shared" }],
      [ownedShortColonThread, { projectId: "shared", owner: "scout" }],
      [uniquePersonalLongThread, { projectId: "shared" }],
    ]));
    const { rows } = await h.ledger.rows({ days: 7, timeZone: "UTC", include });
    assert.equal(rows.length, 1);
    // Included: ownedLong (12/7), ownedShortHashed (8/3), ownedShortColon (5/4), ambiguousLegacyLong (1/2).
    assert.deepEqual([rows[0]!.turns, rows[0]!.input, rows[0]!.output], [4, 26, 16]);
  } finally { await h.cleanup(); }
});

test("long attempt, run and message IDs sharing a 200-character prefix resolve distinct sources and fallback models", () => {
  const attemptPrefix = "a".repeat(200);
  const runPrefix = "r".repeat(200);
  const msgPrefix = "m".repeat(200);
  const entries = turnsFromProjection({
    thread: { id: "th1" },
    attempts: [
      { id: `${attemptPrefix}1`, runId: `${runPrefix}1` },
      { id: `${attemptPrefix}2`, runId: `${runPrefix}2` },
      { id: `${attemptPrefix}3`, runId: `${runPrefix}3` },
    ],
    runs: [
      { id: `${runPrefix}1`, userMessageId: `${msgPrefix}1`, modelSelection: { model: "model-routine" } },
      { id: `${runPrefix}2`, userMessageId: `${msgPrefix}2`, modelSelection: { model: "model-bot" } },
      { id: `${runPrefix}3`, userMessageId: `${msgPrefix}3`, modelSelection: { model: "model-you" } },
    ],
    messages: [
      { id: `${msgPrefix}1`, scheduledTaskId: "task-1" },
      { id: `${msgPrefix}2`, createdBy: "agent" },
      { id: `${msgPrefix}3`, createdBy: "user" },
    ],
    providerTurns: [
      { id: "t1", runAttemptId: `${attemptPrefix}1`, completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { inputTokens: 1, outputTokens: 1 } },
      { id: "t2", runAttemptId: `${attemptPrefix}2`, completedAt: "2026-11-16T10:01:00Z", turnTokenUsage: { inputTokens: 2, outputTokens: 2 } },
      { id: "t3", runAttemptId: `${attemptPrefix}3`, completedAt: "2026-11-16T10:02:00Z", turnTokenUsage: { inputTokens: 3, outputTokens: 3 } },
    ],
  }, { bot: "scout", timeZone: "UTC" });

  assert.deepEqual(
    entries.map(({ source, model }) => ({ source, model })),
    [
      { source: "routine", model: "model-routine" },
      { source: "bot", model: "model-bot" },
      { source: "you", model: "model-you" },
    ],
  );
});

test("missing turn.id uses untruncated attemptId + completedAt fallback without collisions", async () => {
  const h = await ledgerHarness();
  try {
    const attemptPrefix = "a".repeat(200);
    const p = projection({
      providerTurns: [
        { runAttemptId: `${attemptPrefix}1`, completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { inputTokens: 11, outputTokens: 2, models: ["model-a"] } },
        { runAttemptId: `${attemptPrefix}2`, completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { inputTokens: 13, outputTokens: 4, models: ["model-a"] } },
      ],
    });
    const entries = turnsFromProjection(p, { bot: "scout", timeZone: "UTC" });
    assert.equal(entries.length, 2);
    assert.notEqual(entries[0]!.key, entries[1]!.key);
    assert.ok(entries.every((e) => e.key.length <= 500));

    await h.ledger.add(entries);
    await h.ledger.add(turnsFromProjection(p, { bot: "scout", timeZone: "UTC" }));
    const { rows } = await h.ledger.rows({ days: 7, timeZone: "UTC" });
    assert.deepEqual([rows[0]!.turns, rows[0]!.input, rows[0]!.output], [2, 24, 6]);
  } finally { await h.cleanup(); }
});

test("replaying long IDs cleanly supersedes legacy truncated ledger keys without double-counting or dropping unrelated entries", async () => {
  const h = await ledgerHarness();
  try {
    const prefix = "x".repeat(200);
    const attemptPrefix = "a".repeat(200);
    const completedAt = "2026-11-16T10:00:00Z";
    const legacyTurnKey = `th1:${prefix}`;
    const legacyFallbackKey = `th1:${attemptPrefix}:${completedAt}`;

    // Seed an old ledger containing:
    // - one legacy truncated colliding key from turns prefix+'a' and prefix+'b'
    // - one legacy truncated fallback key (missing turn.id, attemptId > 200)
    // - an unrelated entry for another turn and another bot with a colliding legacy key
    await mkdir(path.dirname(h.file), { recursive: true });
    await writeFile(h.file, JSON.stringify({
      version: 1,
      since: "2026-11-15T00:00:00.000Z",
      entries: [
        entry({ key: legacyTurnKey, bot: "scout", input: 20, cached: 0, cacheWrite: 0, output: 6 }),
        entry({ key: legacyFallbackKey, bot: "scout", input: 15, cached: 0, cacheWrite: 0, output: 5 }),
        entry({ key: "th1:unrelated", bot: "scout", input: 3, cached: 0, cacheWrite: 0, output: 1 }),
        entry({ key: `${"z".repeat(200)}:t1`, bot: "other-bot", input: 7, cached: 0, cacheWrite: 0, output: 2 }),
      ],
    }));

    const replayedTurns = projection({
      providerTurns: [
        { id: `${prefix}a`, runAttemptId: "a1", completedAt, turnTokenUsage: { inputTokens: 10, outputTokens: 4, models: ["model-a"] } },
        { id: `${prefix}b`, runAttemptId: "a1", completedAt: "2026-11-16T10:01:00Z", turnTokenUsage: { inputTokens: 20, outputTokens: 6, models: ["model-a"] } },
        { runAttemptId: `${attemptPrefix}1`, completedAt, turnTokenUsage: { inputTokens: 15, outputTokens: 5, models: ["model-a"] } },
      ],
    });
    // A different bot whose long thread shares the 200-char prefix with other-bot's legacy entry.
    const scoutLongThread = turnsFromProjection(projection({
      thread: { id: `${"z".repeat(200)}scout` },
      providerTurns: [{ id: "t1", runAttemptId: "a1", completedAt, turnTokenUsage: { inputTokens: 4, outputTokens: 2, models: ["model-a"] } }],
    }), { bot: "scout", timeZone: "UTC" });

    await h.ledger.add([...turnsFromProjection(replayedTurns, { bot: "scout", timeZone: "UTC" }), ...scoutLongThread]);
    await h.ledger.save();
    // Subsequent replay remains idempotent.
    await h.ledger.add([...turnsFromProjection(replayedTurns, { bot: "scout", timeZone: "UTC" }), ...scoutLongThread]);
    await h.ledger.save();

    const saved = JSON.parse(await readFile(h.file, "utf8")) as { entries: UsageEntry[] };
    const keys = saved.entries.map((e) => e.key);
    assert.equal(keys.includes(legacyTurnKey), false);
    assert.equal(keys.includes(legacyFallbackKey), false);
    assert.equal(keys.includes("th1:unrelated"), true);
    assert.equal(keys.includes(`${"z".repeat(200)}:t1`), true);
    assert.equal(saved.entries.length, 6);

    const { rows } = await h.ledger.rows({ days: 7, timeZone: "UTC" });
    const scout = rows.find((r) => r.bot === "scout")!;
    const other = rows.find((r) => r.bot === "other-bot")!;
    // scout: prefix+'a' (10/4) + prefix+'b' (20/6) + fallback (15/5) + unrelated (3/1) + scoutLongThread (4/2) = 5 turns, 52/18.
    assert.deepEqual([scout.turns, scout.input, scout.output], [5, 52, 18]);
    assert.deepEqual([other.turns, other.input, other.output], [1, 7, 2]);
  } finally { await h.cleanup(); }
});

test("an exact 200-char turn coexists with a 201-char turn sharing its prefix across replays", async () => {
  const h = await ledgerHarness();
  try {
    const prefix = "x".repeat(200);
    // Persist ONLY the exact 200-char turn first, then reopen and ingest ONLY the 201-char turn.
    await h.ledger.add(turnsFromProjection(projection({
      providerTurns: [
        { id: prefix, runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { inputTokens: 5, outputTokens: 1, models: ["model-a"] } },
      ],
    }), { bot: "scout", timeZone: "UTC" }));
    await h.ledger.save();

    const reopened = createUsageLedger({ file: h.file, now: () => NOW });
    await reopened.add(turnsFromProjection(projection({
      providerTurns: [
        { id: `${prefix}a`, runAttemptId: "a1", completedAt: "2026-11-16T10:01:00Z", turnTokenUsage: { inputTokens: 9, outputTokens: 2, models: ["model-a"] } },
      ],
    }), { bot: "scout", timeZone: "UTC" }));
    // An expired (>90 days) incoming turn sharing the prefix must never delete a live legacy/200-char row.
    await reopened.add(turnsFromProjection(projection({
      providerTurns: [
        { id: `${prefix}old`, runAttemptId: "a1", completedAt: "2026-08-01T10:00:00Z", turnTokenUsage: { inputTokens: 5, outputTokens: 1, models: ["model-a"] } },
      ],
    }), { bot: "scout", timeZone: "UTC" }));
    await reopened.save();

    const { rows } = await reopened.rows({ days: 7, timeZone: "UTC" });
    assert.deepEqual([rows[0]!.turns, rows[0]!.input, rows[0]!.output], [2, 14, 3]);
  } finally { await h.cleanup(); }
});

test("replaying a legacy long-ID turn under a new bot owner replaces it without double-counting, while un-replayed siblings stay intact", async () => {
  const h = await ledgerHarness();
  try {
    const prefix = "x".repeat(200);
    const legacyKey = `th1:${prefix}`;
    await mkdir(path.dirname(h.file), { recursive: true });
    await writeFile(h.file, JSON.stringify({
      version: 1,
      since: "2026-11-15T00:00:00.000Z",
      entries: [entry({ key: legacyKey, bot: "scout", input: 20, cached: 0, cacheWrite: 0, output: 6 })],
    }));

    // Replaying only sibling prefix+'a' preserves legacy prefix+'b' until prefix+'b' itself is replayed.
    await h.ledger.add(turnsFromProjection(projection({
      providerTurns: [
        { id: `${prefix}a`, runAttemptId: "a1", completedAt: "2026-11-16T10:00:00Z", turnTokenUsage: { inputTokens: 10, outputTokens: 4, models: ["model-a"] } },
      ],
    }), { bot: "scribe", timeZone: "UTC" }));
    assert.equal((await h.ledger.load()).entries.some((e) => e.key === legacyKey), true);

    // Replaying prefix+'b' under the new owner replaces the legacy scout entry instead of double-counting.
    await h.ledger.add(turnsFromProjection(projection({
      providerTurns: [
        { id: `${prefix}b`, runAttemptId: "a1", completedAt: "2026-11-16T10:01:00Z", turnTokenUsage: { inputTokens: 20, outputTokens: 6, models: ["model-a"] } },
      ],
    }), { bot: "scribe", timeZone: "UTC" }));
    await h.ledger.save();

    const saved = JSON.parse(await readFile(h.file, "utf8"));
    assert.equal(saved.entries.length, 2);
    assert.equal(saved.entries.some((e: UsageEntry) => e.key === legacyKey), false);
    const { rows } = await h.ledger.rows({ days: 7, timeZone: "UTC" });
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0]!.bot, rows[0]!.turns, rows[0]!.input, rows[0]!.output], ["scribe", 2, 30, 10]);
  } finally { await h.cleanup(); }
});

test("hashed keys separate explicit turn.id from missing-id fallback, unpaired surrogates, and longer legacy filter prefixes", () => {
  const attemptId = "a".repeat(201);
  const completedAt = "2026-11-16T10:00:00Z";
  const [explicitTurn, fallbackTurn] = turnsFromProjection(projection({
    providerTurns: [
      { id: `${attemptId}:${completedAt}`, runAttemptId: attemptId, completedAt, turnTokenUsage: { inputTokens: 1, outputTokens: 1, models: ["model-a"] } },
      { runAttemptId: attemptId, completedAt, turnTokenUsage: { inputTokens: 2, outputTokens: 2, models: ["model-a"] } },
    ],
  }), { bot: "scout", timeZone: "UTC" });
  assert.notEqual(explicitTurn!.key, fallbackTurn!.key);

  const prefix = "s".repeat(200);
  const [surrogateA, surrogateB] = turnsFromProjection(projection({
    providerTurns: [
      { id: `${prefix}\uD800`, runAttemptId: "a1", completedAt, turnTokenUsage: { inputTokens: 1, outputTokens: 1, models: ["model-a"] } },
      { id: `${prefix}\uD801`, runAttemptId: "a1", completedAt, turnTokenUsage: { inputTokens: 2, outputTokens: 2, models: ["model-a"] } },
    ],
  }), { bot: "scout", timeZone: "UTC" });
  assert.notEqual(surrogateA!.key, surrogateB!.key);

  const threadSurrogateA = `${prefix}\uD800`;
  const threadSurrogateB = `${prefix}\uD801`;
  const [entryA] = turnsFromProjection(projection({ thread: { id: threadSurrogateA } }), { bot: "scout", timeZone: "UTC" });
  const [entryB] = turnsFromProjection(projection({ thread: { id: threadSurrogateB } }), { bot: "scout", timeZone: "UTC" });
  const personalLongWithNs = `ns:${"x".repeat(200)}`;
  const include = usageEntryFilter(new Map([["scout", "shared"]]), new Map([
    [threadSurrogateA, { projectId: "shared" }],
    [threadSurrogateB, { projectId: "shared", owner: "scout" }],
    ["ns", { projectId: "shared", owner: "scout" }],
    [personalLongWithNs, { projectId: "shared" }],
  ]));
  assert.equal(include(entryA!), false);
  assert.equal(include(entryB!), true);
  // A 200-char legacy prefix match beats a shorter "ns" thread match.
  assert.equal(include(entry({ key: `${personalLongWithNs.slice(0, 200)}:t1` })), false);
});
