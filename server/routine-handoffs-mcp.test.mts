import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Bot } from "./main-bot.mts";
import { createRoutineHandoffStore, type DeliveryOutcome } from "./routine-handoffs.mts";
import {
  createRoutineHandoffTools,
  findHandoffBot,
  HANDOFF_LIST_LIMITS,
  ROUTINE_HANDOFF_TOOLS,
  type HandoffAudit,
  type HandoffBotRecord,
  type HandoffRoutineTask,
} from "./routine-handoffs-mcp.mts";
import { createRoutineHandoffRoutes } from "./routes/routine-handoffs.mts";
import { createBotTools } from "./vault-mcp.mts";
import { selectUniqueBotByThread } from "./gateway-services.mts";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const json = (result: ToolResult) => JSON.parse(result.content[0]!.text);

function fixture(t: import("node:test").TestContext, outcome: () => DeliveryOutcome = () => ({ state: "sent" })) {
  const state = { dir: "" };
  const bots: (HandoffBotRecord & Partial<Bot>)[] = [
    { slug: "scout", name: "Scout", mainThreadId: "thread-scout", environmentId: "local", projectId: "proj-shared", color: "teal", shape: "sphere" },
    { slug: "ledger", name: "Ledger", mainThreadId: "thread-ledger", environmentId: "local", projectId: "proj-shared", color: "amber", shape: "blob" },
    { slug: "nova", name: "Nova", mainThreadId: "thread-nova", environmentId: "local", color: "teal", shape: "sphere" },
    { slug: "atlas", name: "Atlas", mainThreadId: "thread-atlas", environmentId: "env-remote", color: "violet", shape: "star" },
    { slug: "quiet", name: "Quiet", mainThreadId: null, environmentId: "local", color: "teal", shape: "sphere" },
  ];
  const instances = new Map(bots.map((bot) => [bot.slug, `i-${bot.slug}`]));
  const tasks: HandoffRoutineTask[] = [
    { id: "routine-hourly", title: "Hourly inbox sweep", projectId: "proj-shared", threadId: "thread-scout" },
    { id: "nova-daily", title: "Nova daily", threadId: "thread-nova" },
    { id: "ledger-weekly", title: "Ledger weekly", projectId: "proj-shared", threadId: "thread-ledger" },
    { id: "atlas-daily", title: "Atlas daily", threadId: "thread-atlas" },
    { id: "shared-routine", title: "Shared", projectId: "proj-shared", threadId: null },
  ];
  const records: Record<string, { bot?: string }> = {};
  const routines = { fail: false, onList: () => {} };
  const deliveries: { sender: string; recipient: string; threadId: string; text: string; commandId: string }[] = [];
  const audits: HandoffAudit[] = [];
  const logs: string[] = [];
  return {
    bots,
    instances,
    tasks,
    records,
    routines,
    deliveries,
    audits,
    logs,
    state,
    async setup() {
      state.dir = await mkdtemp(path.join(tmpdir(), "routine-handoffs-mcp-"));
      t.after(() => rm(state.dir, { recursive: true, force: true }));
      const store = createRoutineHandoffStore({ dir: state.dir });
      const call = createRoutineHandoffTools({
        store,
        listBots: async () => bots,
        instanceOf: (slug) => instances.get(slug),
        // "env-gateway" is this gateway's own environment id, as a record may name it.
        hostedHere: async (bot) => ["local", "env-gateway"].includes(bot.activeEnvironmentId ?? bot.environmentId ?? "local"),
        listRoutines: async () => {
          routines.onList();
          if (routines.fail) throw new Error("T3 timed out");
          return tasks;
        },
        routineRecords: async () => records,
        knownSecret: (text) => text.includes("vault-saved-value-123"),
        deliver: async ({ sender, recipient, target, text, commandId }) => {
          deliveries.push({ sender: sender.slug, recipient: recipient.slug, threadId: target.threadId, text, commandId });
          return outcome();
        },
        audit: (entry) => audits.push(entry),
        log: (line) => logs.push(line),
      });
      return { store, call };
    },
  };
}

const botFor = async (threadId: unknown) => {
  const slug = ({ "thread-scout": "scout", "thread-ledger": "ledger", "thread-atlas": "atlas", "thread-nova": "nova" } as Record<string, string>)[String(threadId)];
  if (!slug) throw new Error("That threadId isn't a Bot's main conversation.");
  return { slug };
};
const as = (slug: string) => ({ botFor, auth: { botSlug: slug, legacy: false } });
const send = { threadId: "thread-scout", routineId: "routine-hourly", toBot: "Ledger", key: "invoice-1042", evidenceRev: "rev-1", message: "Is invoice 1042 approved?" };

test("the bot MCP server lists the handoff tools beside the others, list read-only", async (t) => {
  const f = fixture(t);
  const { call } = await f.setup();
  const tools = createBotTools({
    vault: {} as Parameters<typeof createBotTools>[0]["vault"],
    findBotByThread: async (threadId) => ({ "thread-scout": { slug: "scout" }, "thread-ledger": { slug: "ledger" } } as Record<string, { slug: string }>)[threadId] ?? null,
    listTabs: async () => [],
    typeIntoTab: async () => {},
    extra: { tools: ROUTINE_HANDOFF_TOOLS, call, instructions: "Routine handoffs." },
  });
  const list = await tools.handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const listed = (list!.result as { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] }).tools;
  assert.deepEqual(listed.filter((tool) => tool.name.startsWith("routine_handoff_")).map((tool) => tool.name).sort(), ["routine_handoff_list", "routine_handoff_reply", "routine_handoff_send"]);
  assert.equal(listed.find((tool) => tool.name === "routine_handoff_list")?.annotations?.readOnlyHint, true);

  // Over JSON-RPC with a Bot's own scoped bearer.
  const rpc = await tools.handleRpc(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "routine_handoff_send", arguments: send } },
    { botSlug: "scout", legacy: false },
  );
  const result = json(rpc!.result as ToolResult);
  assert.equal(result.action, "woke");
  // The legacy shared bearer is refused.
  const legacy = await tools.handleRpc(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "routine_handoff_list", arguments: { threadId: "thread-scout" } } },
    { botSlug: null, legacy: true },
  );
  assert.equal((legacy!.result as ToolResult).isError, true);
  assert.match((legacy!.result as ToolResult).content[0]!.text, /Bot's own MCP credentials/u);
});

test("send wakes, skips unchanged, records audit on both sides, and keeps caller text out of logs", async (t) => {
  const f = fixture(t);
  const { call } = await f.setup();
  const woke = json(await call("routine_handoff_send", send, as("scout")));
  assert.equal(woke.action, "woke");
  assert.equal(woke.woke, true);
  assert.equal(woke.handoff.originBotName, "Scout");
  assert.equal(woke.handoff.recipientBotName, "Ledger");
  assert.equal(woke.handoff.routineTitle, "Hourly inbox sweep", "T3's title wins over a caller-supplied one");
  assert.equal(woke.handoff.originInstance, undefined, "lifecycle ids stay internal");
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.deliveries[0]!.recipient, "ledger");
  assert.match(f.deliveries[0]!.text, /routine "Hourly inbox sweep" \(routine-hourly\)/u);

  const skipped = json(await call("routine_handoff_send", send, as("scout")));
  assert.equal(skipped.action, "skipped_unchanged");
  assert.equal(skipped.lastAsked, send.message);
  assert.equal(skipped.lastAnswer, null);
  assert.equal(f.deliveries.length, 1);

  const recorded = json(await call("routine_handoff_send", { ...send, evidenceRev: "rev-2", mode: "record_only", message: "Paid, no reply needed." }, as("scout")));
  assert.equal(recorded.action, "recorded");
  assert.equal(f.deliveries.length, 1);

  assert.deepEqual(f.audits.map((entry) => [entry.botSlug, entry.action, entry.target]), [
    ["scout", "routine.handoff.woke", "→ ledger"],
    ["ledger", "routine.handoff.received", "← scout"],
    ["scout", "routine.handoff.recorded", "→ ledger"],
    ["ledger", "routine.handoff.recorded", "← scout"],
  ], "an unchanged skip isn't audited (the handoff counts it)");
  // A repeated record-only revision is audited once.
  await call("routine_handoff_send", { ...send, evidenceRev: "rev-2", mode: "record_only", message: "Paid, no reply needed." }, as("scout"));
  assert.equal(f.audits.length, 4);
  assert.match(recorded.note, /will still wake it/u);
  for (const line of f.logs) {
    assert.doesNotMatch(line, /invoice|rev-|approved|Paid/u);
  }
});

test("a failed delivery is an error result and records nothing as delivered", async (t) => {
  let state: DeliveryOutcome = { state: "refused" };
  const f = fixture(t, () => state);
  const { call } = await f.setup();
  const failed = await call("routine_handoff_send", send, as("scout"));
  assert.equal(failed.isError, true);
  const body = json(failed);
  assert.equal(body.action, "not_delivered");
  assert.equal(body.reason, "refused");
  assert.equal(body.handoff.lastWokeRev, undefined);
  assert.match(body.error, /refused/u);
  assert.equal(f.audits[0]!.status, "error");
  state = { state: "sent" };
  assert.equal(json(await call("routine_handoff_send", send, as("scout"))).action, "woke", "the next run retries");
});

test("auth: unscoped, legacy and mismatched credentials are refused; toBot can't be self, unknown or threadless", async (t) => {
  const f = fixture(t);
  const { call } = await f.setup();
  assert.match((await call("routine_handoff_send", send, { botFor, auth: { botSlug: null, legacy: true } })).content[0]!.text, /own MCP credentials/u);
  assert.match((await call("routine_handoff_send", send, { botFor, auth: { botSlug: null, legacy: false } })).content[0]!.text, /own MCP credentials/u);
  assert.match((await call("routine_handoff_send", send, { botFor })).content[0]!.text, /own MCP credentials/u);
  assert.match((await call("routine_handoff_send", send, {})).content[0]!.text, /threadId/u);
  assert.match((await call("routine_handoff_send", send, as("ledger"))).content[0]!.text, /another Bot/u, "a Bot can't send with another Bot's thread");
  assert.match((await call("routine_handoff_send", { ...send, toBot: "scout" }, as("scout"))).content[0]!.text, /itself/u);
  assert.match((await call("routine_handoff_send", { ...send, toBot: "nobody" }, as("scout"))).content[0]!.text, /No single Bot/u);
  assert.match((await call("routine_handoff_send", { ...send, toBot: "quiet" }, as("scout"))).content[0]!.text, /no main conversation/u);
  assert.match((await call("routine_handoff_send", { ...send, toBot: "" }, as("scout"))).content[0]!.text, /toBot is required/u);
  assert.match((await call("routine_handoff_nope", send, as("scout"))).content[0]!.text, /Unknown tool/u);
  // A caller-supplied fromBot is ignored for sending: the sender is always the caller.
  const body = json(await call("routine_handoff_send", { ...send, fromBot: "atlas" }, as("scout")));
  assert.equal(body.handoff.originBotSlug, "scout");
  assert.equal(f.deliveries.length, 1);
});

test("#555: a second Bot record holding the caller's own main conversation is still the caller", async (t) => {
  const f = fixture(t);
  // An adopted copy or a reused folder that kept Scout's main thread on the same machine.
  f.bots.push({ slug: "scout-copy", name: "Scout copy", mainThreadId: "thread-scout", environmentId: "local", color: "teal", shape: "sphere" });
  const { call } = await f.setup();
  const refused = await call("routine_handoff_send", { ...send, toBot: "scout-copy" }, as("scout"));
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]!.text, /main conversation is this one: a Bot can't hand off to itself/u);
  // The same gateway, named by its environment id instead of "local".
  f.bots.push({ slug: "scout-gw", name: "Scout gateway", mainThreadId: "thread-scout", environmentId: "env-gateway", color: "teal", shape: "sphere" });
  assert.match((await call("routine_handoff_send", { ...send, toBot: "scout-gw" }, as("scout"))).content[0]!.text, /can't hand off to itself/u);
  assert.equal(f.deliveries.length, 0, "nothing was delivered to the caller's own chat");
  // The gateway's thread lookup refuses a thread two records claim before any tool runs.
  assert.throws(() => selectUniqueBotByThread(f.bots, "thread-scout"), /Multiple Bots are registered to the same main thread/u);
});

test("list returns only groups the caller sent or received; reply is the recipient's alone", async (t) => {
  const f = fixture(t);
  const { call } = await f.setup();
  const woke = json(await call("routine_handoff_send", send, as("scout")));
  await call("routine_handoff_send", { ...send, threadId: "thread-nova", toBot: "ledger", routineId: "nova-daily" }, as("nova"));

  const scoutList = json(await call("routine_handoff_list", { threadId: "thread-scout" }, as("scout")));
  assert.equal(scoutList.handoffs.length, 1, "Scout never sees Nova → Ledger");
  assert.equal(scoutList.handoffs[0].events, undefined);
  const withEvents = json(await call("routine_handoff_list", { threadId: "thread-scout", includeEvents: true }, as("scout")));
  assert.equal(withEvents.handoffs[0].events.length, 1);
  const ledgerIncoming = json(await call("routine_handoff_list", { threadId: "thread-ledger", role: "recipient" }, as("ledger")));
  assert.equal(ledgerIncoming.handoffs.length, 2);
  assert.equal(json(await call("routine_handoff_list", { threadId: "thread-ledger", role: "sender" }, as("ledger"))).handoffs.length, 0);
  assert.equal((await call("routine_handoff_list", { threadId: "thread-ledger", includeEvents: "yes" }, as("ledger"))).isError, true);

  // The sender, or a third Bot, can't answer.
  assert.match((await call("routine_handoff_reply", { threadId: "thread-scout", handoffId: woke.handoff.id, answer: "spoof" }, as("scout"))).content[0]!.text, /No handoff sent to you/u);
  assert.match((await call("routine_handoff_reply", { threadId: "thread-nova", handoffId: woke.handoff.id, answer: "spoof" }, as("nova"))).content[0]!.text, /No handoff sent to you/u);

  const answered = json(await call("routine_handoff_reply", { threadId: "thread-ledger", handoffId: woke.handoff.id, answer: "Approved by finance." }, as("ledger")));
  assert.equal(answered.answered, true);
  assert.equal(answered.handoff.lastAnswer, "Approved by finance.");
  const byName = json(await call("routine_handoff_reply", { threadId: "thread-ledger", fromBot: "Nova", routineId: "nova-daily", key: send.key, answer: "Done." }, as("ledger")));
  assert.equal(byName.handoff.originBotSlug, "nova");
  assert.ok(f.audits.some((entry) => entry.botSlug === "scout" && entry.action === "routine.handoff.answer"));

  // The sender's next skipped run sees the answer.
  const skipped = json(await call("routine_handoff_send", send, as("scout")));
  assert.equal(skipped.lastAnswer, "Approved by finance.");

  // A recreated recipient (new lifecycle id) no longer sees the old group.
  f.instances.set("ledger", "i-ledger-2");
  assert.equal(json(await call("routine_handoff_list", { threadId: "thread-ledger" }, as("ledger"))).handoffs.length, 0);
});

test("findHandoffBot matches a slug or a unique exact name", () => {
  const bots = [{ slug: "a", name: "Same" }, { slug: "b", name: "Same" }, { slug: "c", name: "Cleo" }];
  assert.equal(findHandoffBot(bots, "A")?.slug, "a");
  assert.equal(findHandoffBot(bots, "cleo")?.slug, "c");
  assert.equal(findHandoffBot(bots, "Same"), null);
  assert.equal(findHandoffBot(bots, " "), null);
});

test("GET /api/routine-handoffs answers by routine and by Bot with safe Bot metadata", async (t) => {
  const f = fixture(t);
  const { store, call } = await f.setup();
  await call("routine_handoff_send", send, as("scout"));
  await call("routine_handoff_send", { ...send, threadId: "thread-nova", routineId: "nova-daily" }, as("nova"));
  const routes = createRoutineHandoffRoutes({
    store,
    listBots: async () => f.bots.map((bot) => ({ ...bot, workspaceRoot: "/secret/path", vaultHint: "nope" }) as unknown as Bot),
    instanceOf: (slug) => f.instances.get(slug),
  });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    if (!(await routes.handle(req, res, url))) { res.writeHead(404); res.end(); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (query: string, init?: RequestInit) => {
    const res = await fetch(`${base}/api/routine-handoffs${query}`, init);
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  const byRoutine = await get("?routineId=routine-hourly");
  assert.equal(byRoutine.status, 200);
  assert.equal(byRoutine.body.handoffs.length, 1);
  assert.equal(byRoutine.body.handoffs[0].originInstance, undefined);
  assert.deepEqual(Object.keys(byRoutine.body.bots).sort(), ["ledger", "scout"]);
  assert.equal(byRoutine.body.bots.scout.name, "Scout");
  assert.equal(byRoutine.body.bots.scout.mainThreadId, "thread-scout");
  assert.equal(byRoutine.body.bots.scout.workspaceRoot, undefined, "no folders or settings leak");
  assert.equal(byRoutine.body.bots.scout.vaultHint, undefined);

  const byBot = await get("?bot=ledger");
  assert.equal(byBot.body.handoffs.length, 2, "both sides: Ledger received two");
  assert.equal((await get("?bot=ledger&routineId=nova-daily")).body.handoffs.length, 1);
  assert.equal((await get("?bot=ghost")).status, 404);
  assert.equal((await get("?bot=../x")).status, 400);
  assert.equal((await get("?routineId=bad/id")).status, 400);
  assert.equal((await get("")).status, 400);
  assert.equal((await get("?bot=ledger", { method: "POST" })).status, 405);

  // A deleted Bot's groups disappear from every answer.
  f.bots.splice(f.bots.findIndex((bot) => bot.slug === "nova"), 1);
  assert.equal((await get("?bot=ledger")).body.handoffs.length, 1);
});

test("both Bots must be hosted by this gateway: a remote sender or recipient is refused before anything is sent", async (t) => {
  const f = fixture(t);
  const { store, call } = await f.setup();
  const toRemote = await call("routine_handoff_send", { ...send, toBot: "atlas" }, as("scout"));
  assert.equal(toRemote.isError, true);
  assert.match(toRemote.content[0]!.text, /Atlas runs on another machine.*t3_thread_send/u);
  const fromRemote = await call("routine_handoff_send", { ...send, threadId: "thread-atlas", routineId: "atlas-daily", toBot: "ledger" }, as("atlas"));
  assert.equal(fromRemote.isError, true);
  assert.match(fromRemote.content[0]!.text, /another machine than this Threebot gateway.*t3_thread_send/u);
  assert.equal(f.deliveries.length, 0);
  assert.deepEqual(await store.all(), []);
  assert.match(ROUTINE_HANDOFF_TOOLS[0]!.description, /same Threebot gateway/u);
});

test("the routine must exist on this machine and be the sender's own", async (t) => {
  const f = fixture(t);
  const { store, call } = await f.setup();
  const missing = await call("routine_handoff_send", { ...send, routineId: "no-such-routine" }, as("scout"));
  assert.match(missing.content[0]!.text, /No routine with id no-such-routine/u);
  const foreign = await call("routine_handoff_send", { ...send, routineId: "ledger-weekly", toBot: "nova" }, as("scout"));
  assert.match(foreign.content[0]!.text, /isn't yours/u);
  const ambiguous = await call("routine_handoff_send", { ...send, routineId: "shared-routine" }, as("scout"));
  assert.match(ambiguous.content[0]!.text, /link it to you/u);
  f.routines.fail = true;
  assert.match((await call("routine_handoff_send", send, as("scout"))).content[0]!.text, /couldn't list routines/u);
  f.routines.fail = false;
  assert.equal(f.deliveries.length, 0);
  assert.deepEqual(await store.all(), [], "nothing is persisted for a routine that isn't the sender's");

  // The user's link settles an ambiguous routine, and the routine's machine is stored.
  f.records["shared-routine"] = { bot: "scout" };
  const linked = json(await call("routine_handoff_send", { ...send, routineId: "shared-routine" }, as("scout")));
  assert.equal(linked.action, "woke");
  assert.equal(linked.handoff.routineEnvironmentId, "local");
  assert.equal(linked.handoff.routineTitle, "Shared");
});

test("a Bot replaced while T3 is asked about the routine never gets the delivery", async (t) => {
  const f = fixture(t);
  const { call } = await f.setup();
  f.routines.onList = () => f.instances.set("ledger", "i-ledger-2");
  const result = await call("routine_handoff_send", send, as("scout"));
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /deleted or replaced/u);
  assert.equal(f.deliveries.length, 0);
});

test("known Vault secrets are refused in a send or a reply before anything is saved, audited or sent", async (t) => {
  const f = fixture(t);
  const { store, call } = await f.setup();
  const leaked = await call("routine_handoff_send", { ...send, message: "Log in with vault-saved-value-123" }, as("scout"));
  assert.equal(leaked.isError, true);
  assert.match(leaked.content[0]!.text, /Vault/u);
  assert.equal(f.deliveries.length, 0);
  assert.equal(f.audits.length, 0);
  assert.deepEqual(await store.all(), []);
  const woke = json(await call("routine_handoff_send", send, as("scout")));
  const reply = await call("routine_handoff_reply", { threadId: "thread-ledger", handoffId: woke.handoff.id, answer: "vault-saved-value-123" }, as("ledger"));
  assert.equal(reply.isError, true);
  assert.equal(f.audits.filter((entry) => entry.action.includes("answer")).length, 0);
});

test("an unconfirmed wake is retried with the same command id, audited once, and answered by request id", async (t) => {
  let outcome: DeliveryOutcome = { state: "unconfirmed" };
  const f = fixture(t, () => outcome);
  const { call } = await f.setup();
  const first = json(await call("routine_handoff_send", send, as("scout")));
  assert.equal(first.action, "not_delivered");
  assert.match(first.error, /Send again with the same evidenceRev/u);
  assert.equal(first.handoff.pendingDelivery.attempts, 1);
  assert.equal(first.handoff.pendingDelivery.commandId, undefined, "the command id stays internal");
  await call("routine_handoff_send", send, as("scout"));
  assert.equal(f.audits.filter((entry) => entry.action === "routine.handoff.not_delivered").length, 1, "retries aren't audited again");
  outcome = { state: "sent" };
  const woke = json(await call("routine_handoff_send", send, as("scout")));
  assert.equal(woke.action, "woke");
  assert.equal(woke.retried, true);
  assert.deepEqual(new Set(f.deliveries.map((entry) => entry.commandId)).size, 1);
  assert.equal(f.deliveries[0]!.threadId, "thread-ledger");
  assert.match(f.deliveries[0]!.text, new RegExp(`requestId "${woke.requestId}"`, "u"));

  const answered = json(await call("routine_handoff_reply", { threadId: "thread-ledger", handoffId: woke.handoff.id, requestId: woke.requestId, answer: "On it." }, as("ledger")));
  assert.equal(answered.requestId, woke.requestId);
  assert.equal(answered.latest, true);
  assert.equal(answered.handoff.answeredRequestId, woke.requestId);
  const skipped = json(await call("routine_handoff_send", send, as("scout")));
  assert.equal(skipped.answered, true);

  // A record-only update can't be answered.
  const recorded = json(await call("routine_handoff_send", { ...send, key: "fyi", mode: "record_only" }, as("scout")));
  const nothing = await call("routine_handoff_reply", { threadId: "thread-ledger", handoffId: recorded.handoff.id, answer: "ok" }, as("ledger"));
  assert.match(nothing.content[0]!.text, /Nothing to answer/u);
});

test("routine_handoff_list pages by count and by size", async (t) => {
  const f = fixture(t);
  const { call } = await f.setup();
  for (let index = 0; index < 25; index += 1) {
    await call("routine_handoff_send", { ...send, key: `item-${index}`, message: `${index} ${"m".repeat(2500)}`, mode: "record_only" }, as("scout"));
  }
  const first = json(await call("routine_handoff_list", { threadId: "thread-scout", limit: 5 }, as("scout")));
  assert.equal(first.handoffs.length, 5);
  assert.equal(first.total, 25);
  assert.equal(first.nextCursor, "o5");
  const byDefault = json(await call("routine_handoff_list", { threadId: "thread-scout" }, as("scout")));
  assert.ok(byDefault.handoffs.length <= HANDOFF_LIST_LIMITS.defaultLimit);
  assert.ok(Buffer.byteLength(JSON.stringify(byDefault.handoffs)) <= HANDOFF_LIST_LIMITS.maxBytes, "a page stays within its byte budget");
  assert.ok(byDefault.handoffs.length < 20, "big handoffs page early");
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = json(await call("routine_handoff_list", { threadId: "thread-scout", limit: 100, ...(cursor ? { cursor } : {}) }, as("scout")));
    for (const handoff of page.handoffs) seen.add(handoff.key);
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(seen.size, 25, "following nextCursor visits every handoff once");
  assert.equal((await call("routine_handoff_list", { threadId: "thread-scout", cursor: "garbage" }, as("scout"))).isError, true);
  assert.equal((await call("routine_handoff_list", { threadId: "thread-scout", limit: "all" }, as("scout"))).isError, true);
});

test("round 2 / P1: a recipient that moves or changes conversation while T3 is asked is never woken at the old one", async (t) => {
  const f = fixture(t);
  const { store, call } = await f.setup();
  const ledger = f.bots.find((bot) => bot.slug === "ledger")!;
  // Fails over to another machine (same incarnation) during listRoutines().
  f.routines.onList = () => { ledger.activeEnvironmentId = "env-remote"; };
  const movedAway = await call("routine_handoff_send", send, as("scout"));
  assert.equal(movedAway.isError, true);
  assert.match(movedAway.content[0]!.text, /moved to another machine or conversation/u);
  assert.equal(f.deliveries.length, 0);
  assert.deepEqual(await store.all(), []);

  // Back here, but with a new main conversation.
  delete ledger.activeEnvironmentId;
  f.routines.onList = () => { ledger.mainThreadId = "thread-ledger-new"; };
  const newThread = await call("routine_handoff_send", send, as("scout"));
  assert.match(newThread.content[0]!.text, /moved/u);
  assert.equal(f.deliveries.length, 0);

  // The sender moving away also stops the wake.
  const scout = f.bots.find((bot) => bot.slug === "scout")!;
  f.routines.onList = () => { scout.activeEnvironmentId = "env-remote"; };
  assert.match((await call("routine_handoff_send", { ...send, toBot: "nova" }, as("scout"))).content[0]!.text, /moved/u);
  assert.equal(f.deliveries.length, 0);

  // Nothing moving: delivered to the conversation as it is now.
  delete scout.activeEnvironmentId;
  f.routines.onList = () => {};
  assert.equal(json(await call("routine_handoff_send", send, as("scout"))).action, "woke");
  assert.equal(f.deliveries[0]!.threadId, "thread-ledger-new");
});

test("round 2 / P2: an unconfirmed wake's request id is only in the delivered message, and answering with it closes the handoff", async (t) => {
  let outcome: DeliveryOutcome = { state: "unconfirmed" };
  const f = fixture(t, () => outcome);
  const { call } = await f.setup();
  const failed = json(await call("routine_handoff_send", send, as("scout")));
  const r1 = /- Request: (r_[a-f0-9]{16})/u.exec(f.deliveries[0]!.text)![1]!;
  const visible = JSON.stringify([
    failed,
    json(await call("routine_handoff_list", { threadId: "thread-ledger", includeEvents: true }, as("ledger"))),
    json(await call("routine_handoff_list", { threadId: "thread-scout", includeEvents: true }, as("scout"))),
    f.audits,
  ]);
  assert.ok(!visible.includes(r1), "no tool result, list or audit reveals the unconfirmed request id");
  const answered = json(await call("routine_handoff_reply", { threadId: "thread-ledger", handoffId: failed.handoff.id, requestId: r1, answer: "Done." }, as("ledger")));
  assert.equal(answered.latest, true);
  assert.equal(answered.handoff.answeredRequestId, r1);
  assert.equal(answered.handoff.pendingDelivery, undefined);
  outcome = { state: "sent" };
  const skipped = json(await call("routine_handoff_send", send, as("scout")));
  assert.equal(skipped.action, "skipped_unchanged");
  assert.equal(skipped.answered, true);
  assert.equal(f.deliveries.length, 1, "T3 is never asked again");
});
