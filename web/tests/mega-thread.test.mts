import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compare, percentile, table } from "../../scripts/bench/stats.mts";
import { bot, random, roster, transcript } from "../../scripts/bench/fixtures.mts";
import { buildOnce, entryChunk } from "./support.mts";

// What keeps long conversations and big rosters quick (scripts/bench measures it), and that the answers
// stay the ones the plain way of working them out gives.
globalThis.localStorage = { getItem: () => null, setItem() {} } as unknown as Storage;
globalThis.location = new URL("http://mega-thread.test/") as unknown as Location;
globalThis.window = { setInterval() {}, clearInterval() {}, setTimeout: () => 0, addEventListener() {} } as unknown as typeof window;
globalThis.document = { addEventListener() {}, visibilityState: "visible" } as unknown as Document;
const events = new Map<string, () => void>();
globalThis.EventSource = class { addEventListener(type: string, listener: () => void) { events.set(type, listener); } close() {} } as unknown as typeof EventSource;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const from = (names: string, file: string) => `export { ${names} } from ${JSON.stringify(src + file)};`;
const bundle = await buildOnce({
  configFile: false, logLevel: "silent",
  plugins: [{
    name: "mega-thread",
    resolveId: (id) => id.endsWith("virtual:mega-thread") ? "\0mega-thread" : undefined,
    load: (id) => id === "\0mega-thread" ? [
      from("buildEntries", "lib/transcript.ts"), from("pendingThreadEntries", "lib/pendingEntries.ts"), from("supplementSubagents", "lib/threadFamily.ts"),
      from("startsDay", "lib/messageTime.ts"), from("askedHere, cardState", "lib/t3Cards.ts"), from("requestStatus, secretStatus", "lib/runtimeRequests.ts"),
      from("useApp, boot, updateBot", "store.ts"), from("subscribeShell", "store/threadsSlice.ts"), from("t3", "lib/t3.ts"), from("api", "lib/api.ts"),
    ].join("\n") : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:mega-thread", write: false },
});
const app = await import(`data:text/javascript;base64,${Buffer.from(entryChunk(bundle).code).toString("base64")}`);

const item = (ordinal: number, type: string, fields: Record<string, unknown> = {}) => ({ id: `i${ordinal}`, threadId: bot.mainThreadId, runId: "run-1", ordinal, type, status: "completed", title: null, startedAt: "2026-06-01T08:00:00Z", completedAt: null, updatedAt: "2026-06-01T08:00:00Z", parentItemId: null, ...fields });
const build = (items: unknown[], more = {}) => app.buildEntries(items, { bot, botsByThread: new Map(), tasks: [], requests: {}, threadId: bot.mainThreadId, ...more });
const page = (ordinal: number, path: string, attachmentId: string) => item(ordinal, "dynamic_tool", { toolName: "html_render", input: JSON.stringify({ path }), output: { htmlRender: { attachmentId } } });

test("a page drawn again replaces its own card, also after a checklist above it moved down", () => {
  const entries = build([
    item(1, "user_message", { messageId: "m", text: "go" }),
    item(2, "todo_list", { planId: "p" }),
    page(3, "/w/a.html", "a1"), page(4, "/w/b.html", "b1"),
    item(5, "todo_list", { planId: "p", items: ["moved"] }),
    page(6, "/w/./a.html", "a2"), page(7, "/w/b.html", "b2"), page(8, "/w/a.html", "a3"),
  ]).filter((entry) => entry.kind !== "date");
  assert.deepEqual(entries.map((entry) => [entry.kind, entry.id, entry.attachmentId]), [["user", "i1", undefined], ["page", "i3", "a3"], ["page", "i4", "b2"], ["plan", "i2", undefined]]);
  assert.deepEqual(entries.at(-1).item.items, ["moved"]);
});

test("a checklist without a plan id replaces the newest one of its run, whichever plan that was", () => {
  const plans = build([
    item(1, "user_message", { messageId: "m", text: "go" }),
    item(2, "todo_list", { planId: "a" }), item(3, "todo_list", { planId: "b" }),
    item(4, "todo_list", { planId: "b", runId: "run-2" }),
    item(5, "todo_list", { planId: null }),
    item(6, "todo_list", { planId: null, runId: null }), item(7, "todo_list", { planId: null, runId: null }),
  ]).filter((entry) => entry.kind === "plan");
  assert.deepEqual(plans.map((entry) => [entry.id, entry.item.id]), [["i3", "i4"], ["i2", "i5"], ["i6", "i6"], ["i7", "i7"]]);
});

test("waiting cards are the ones the whole transcript gives", () => {
  const kinds = ["approval_request", "user_input_request", "secret_request", "link_request", "handoff_request", "future_request", "command_execution", "assistant_message", "dynamic_tool", "run_interrupt_request"];
  let found = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const next = random(seed), pick = <T,>(values: T[]) => values[Math.floor(next() * values.length)]!;
    const requests = Object.fromEntries(["r1", "codex:r2", "r3", "r4"].map((id) => [id, { id, kind: pick(["command", "user_input"]), status: pick(["pending", "pending", "resolved"]) }]));
    const items = Array.from({ length: 40 }, (_, i) => item(Math.floor(i / 2), pick(kinds), {
      id: `s${i}`, status: pick(["pending", "running", "completed", "cancelled"]), requestId: pick([undefined, "", "r1", "r2", "codex:r2", "r3", "r4"]),
      runId: pick(["run-1", "run-2"]), threadId: pick([bot.mainThreadId, bot.mainThreadId, "another-thread"]), requestKind: "command", title: "Ran command", prompt: "Ran command", input: `echo ${i}`, text: "hello",
      nativeItemRef: { driver: pick(["antigravity", "codex"]), nativeId: pick(["n1", "n2", "n3", "n4", "n5"]) },
      secretStatus: "pending", linkStatus: pick(["pending", "done"]), handoffStatus: "pending",
    }));
    const wanted: any[] = [];
    const seen = new Set<string>();
    for (const entry of build(items, { requests })) {
      const own = entry.item && app.askedHere(entry.item, bot.mainThreadId);
      const waiting = entry.kind === "secret" ? own && app.secretStatus(entry.item) === "pending"
        : entry.kind === "card" ? app.cardState(entry.item, own).kind === "pending"
          : (entry.kind === "approval" || entry.kind === "question") && own && app.requestStatus(entry.item, entry.request) === "pending";
      const key = `${entry.kind}:${entry.kind === "approval" || entry.kind === "question" ? entry.request?.id ?? (entry.item.requestId || entry.item.id) : entry.item?.id}`;
      if (!waiting || seen.has(key)) continue;
      seen.add(key);
      wanted.push(entry);
    }
    wanted.sort((a, b) => a.item.ordinal - b.item.ordinal || a.id.localeCompare(b.id));
    assert.deepEqual(app.pendingThreadEntries(items, requests, bot, bot.mainThreadId), wanted, `seed ${seed}`);
    found += wanted.length;
  }
  assert.ok(found > 200, "the generated conversations have cards to find");
});

test("a frame leaves alone what it doesn't need: large tool outputs, message text and placed subagents' times", () => {
  const untouched = (field: string, fields: Record<string, unknown>) => Object.defineProperty(fields, field, { enumerable: true, get() { throw new Error(`${field} was read`); } });
  const source = untouched("output", item(1, "dynamic_tool", { toolName: "read_file", input: JSON.stringify({ path: "src/a.ts" }) }));
  assert.deepEqual(build([source], { readImages: true }), []);
  const reply = untouched("text", item(2, "assistant_message"));
  assert.deepEqual(app.pendingThreadEntries([reply], {}, bot, bot.mainThreadId), []);
  const row = untouched("startedAt", item(3, "subagent", { subagentId: "agent" }));
  const rows = [row];
  assert.equal(app.supplementSubagents(rows, [{ id: "agent", status: "completed" }], bot.mainThreadId), rows);
  assert.equal(app.supplementSubagents(rows, [], bot.mainThreadId), rows);
});

test("a subagent without a row still lands where it started", () => {
  const rows = [item(10, "assistant_message", { startedAt: "2026-06-01T08:00:00Z" }), item(20, "assistant_message", { startedAt: "2026-06-01T10:00:00Z" })];
  const added = (agents: unknown[]) => app.supplementSubagents(rows, agents, bot.mainThreadId).slice(2).map((row) => row.ordinal);
  assert.deepEqual(added([{ id: "a", status: "completed", startedAt: "2026-06-01T09:00:00Z" }, { id: "b", status: "completed" }]), [10.5, 22]);
});

test("a new day is a new date, not only a new day of the month", () => {
  assert.equal(app.startsDay("2026-06-01T12:00:00", "2026-06-01T00:00:00"), false);
  assert.equal(app.startsDay("2026-07-01T12:00:00", "2026-06-01T12:00:00"), true);
  assert.equal(app.startsDay("2027-06-01T12:00:00", "2026-06-01T12:00:00"), true);
  assert.equal(app.startsDay("not a date", "2026-06-01T12:00:00"), false);
  assert.equal(app.startsDay("2026-06-01T12:00:00", "not a date"), true);
});

const streams = new Map<string, (it: unknown) => void>();
app.t3.onState = app.t3.onReconnect = () => () => {};
app.t3.connect = () => {};
app.t3.call = async () => ({ providers: [], threads: [] });
app.t3.stream = (tag: string, _payload: unknown, receive: (it: unknown) => void) => { streams.set(tag, receive); return { cancel() {}, done: new Promise(() => {}), live: () => true }; };
globalThis.fetch = async () => Response.json([]);
const answers: ((bots: unknown[]) => void)[] = [];
let asked = 0;
Object.assign(app.api, { session: async () => ({ authenticated: true }), config: async () => ({}), settings: async () => ({}), threadPreviews: async () => ({}), bots: async () => [], botIdentities: async () => [] });
await app.boot();
app.api.bots = () => { asked++; return new Promise((resolve) => answers.push(resolve)); };
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };

test("a run of Bot changes reads the roster at once, then once more for the rest", async () => {
  for (let i = 0; i < 10; i++) events.get("bots")!();
  assert.equal(asked, 1, "the first change doesn't wait");
  answers.shift()!([{ ...bot, name: "Old" }]);
  await settle();
  assert.equal(asked, 2, "the nine that came during the read share one after it");
  answers.shift()!([{ ...bot, name: "New" }]);
  await settle();
  assert.equal(app.useApp.getState().bots.alpha.name, "New");
  assert.equal(asked, 2);
  events.get("bots")!();
  assert.equal(asked, 3, "a later change reads at once again");
  answers.shift()!([bot]);
  await settle();
});

test("a shared roster read retries a transient failure once", async () => {
  const original = app.api.bots;
  try {
    for (const recover of [true, false]) {
      let reads = 0;
      app.api.bots = async () => {
        reads++;
        if (reads === 1) return [bot];
        if (reads === 2 || !recover) throw new Error("503");
        return [{ ...bot, name: "Recovered" }];
      };
      for (let i = 0; i < 5; i++) events.get("bots")!();
      await settle();
      assert.equal(reads, 3);
      assert.equal(app.useApp.getState().bots.alpha.name, recover ? "Recovered" : bot.name);
    }
  } finally { app.api.bots = original; }
});

test("a roster read stuck on a dead link holds the next change back a second, not until it times out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  asked = 0;
  events.get("bots")!();
  events.get("bots")!();
  t.mock.timers.tick(999);
  assert.equal(asked, 1);
  t.mock.timers.tick(1);
  assert.equal(asked, 2);
  const [stuck, fresh] = answers.splice(0);
  fresh!([{ ...bot, name: "Fresh" }]);
  await settle();
  stuck!([{ ...bot, name: "Stale" }]);
  await settle();
  assert.equal(app.useApp.getState().bots.alpha.name, "Fresh", "the late answer doesn't replace the newer one");
  assert.equal(asked, 2);
});

test("a change read during a local edit that fails shows once the edit is over", async () => {
  const renamed = [{ ...bot, name: "Renamed elsewhere" }];
  const name = () => app.useApp.getState().bots.alpha.name;
  for (const trailingReadEndsFirst of [true, false]) {
    app.useApp.setState({ bots: { alpha: { ...bot, name: "Before" } } });
    asked = 0;
    events.get("bots")!();
    events.get("bots")!();
    let fail!: (error: Error) => void;
    app.api.saveBot = () => new Promise((_, reject) => { fail = reject; });
    const edit = assert.rejects(app.updateBot("alpha", { label: "Mine" }), /offline/);
    await settle();
    answers.shift()!([{ ...bot, name: "Before" }]);
    await settle();
    assert.equal(asked, 2, "the second change is read after the first");
    if (trailingReadEndsFirst) {
      answers.shift()!(renamed);
      await settle();
      assert.equal(name(), "Before", "nothing replaces the roster under an edit");
    }
    fail(new Error("offline"));
    await edit;
    await settle();
    while (answers.length) { answers.shift()!(renamed); await settle(); }
    assert.equal(name(), "Renamed elsewhere");
    assert.ok(asked <= 4, `${asked} reads`);
  }
});

test("a shell snapshot looks the Bots' chats up once, and keeps them", () => {
  app.subscribeShell();
  const { bots, shells } = roster(5, 60);
  let reads = 0;
  const byId = Object.fromEntries(shells.map((shell) => [shell.id, shell]));
  app.useApp.setState({ threads: byId, archivedThreads: {}, bots: new Proxy(Object.fromEntries(bots.map((entry) => [entry.slug, entry])), { ownKeys(target) { reads++; return Reflect.ownKeys(target); } }) });
  let duringUpdate = -1;
  const stop = app.useApp.subscribe(() => { if (duringUpdate < 0) duringUpdate = reads; });
  streams.get("orchestration.subscribeShell")!({ kind: "snapshot", snapshot: { projects: [], threads: shells.slice(50) } });
  stop();
  assert.equal(duringUpdate, 1);
  assert.deepEqual(Object.keys(app.useApp.getState().threads).sort(), [...shells.slice(0, 5), ...shells.slice(50)].map(({ id }) => id).sort());
});

test("the benchmark's conversation has the size asked for and doesn't change between runs", () => {
  const first = transcript(500);
  assert.ok(Object.keys(first.items).length >= 500 && Object.keys(first.items).length < 530);
  assert.deepEqual(transcript(500), first);
  assert.ok(build(Object.values(first.items)).length > 0);
});

test("the benchmark reports measured values, and in how many rounds this version was quicker", () => {
  assert.equal(percentile([5, 1, 3], 0.5), 3);
  assert.equal(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 0.95), 95);
  const rows = compare(new Map([["frame", { unit: "ms", versions: { base: [[10, 12], [10, 10]], this: [[5, 6], [11, 11]] } }]]));
  assert.deepEqual(rows, [{ name: "frame", unit: "ms", count: 4, rounds: 2, now: { median: 6, p95: 11 }, base: { median: 10, p95: 12 }, wins: 1 }]);
  assert.match(table(rows, true), /\| frame \| ms \| 10\.00 \| 6\.00 \| −40\.0% \| 12\.00 \| 11\.00 \| −8\.3% \| 1\/2 \|/);
});
