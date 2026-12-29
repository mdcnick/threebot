import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createDatabase } from "./db.mts";
import { externalDelivery, type ExternalDelivery } from "./draft-delivery.mts";
import type { Bot } from "./main-bot.mts";
import { createReviewedActions } from "./reviewed-actions.mts";
import { createReviewRoutes, reviewTools } from "./routes/reviewed-actions.mts";
import { composerLink, parseDraft, type Conversation, type ReviewedAction } from "../shared/reviewed-actions.mts";

const source = { threadId: "home", environmentId: "local" };
const to = { name: "Kit", slug: "kit", environmentId: "local", threadId: "work" };
const draft = { kind: "bot" as const, to, text: "Check this" };
const email = { kind: "email" as const, to: "a@example.org", cc: "b@example.org, c@example.org", subject: "Proof", text: "Received" };
const env = { THREEBOT_RESEND_API_KEY: "test", THREEBOT_MAIL_FROM: "sender@example.org" };

function setup(t: TestContext, external: ExternalDelivery = externalDelivery({}), failing: boolean | ((command: object) => unknown) = false) {
  const outage: { failing: boolean | ((command: object) => unknown) } = { failing };
  const db = createDatabase(":memory:");
  t.after(() => db.close());
  const bots = [to, { name: "Home", slug: "home", ...source }].map(({ threadId, ...b }) => ({ ...b, mainThreadId: threadId } as Bot));
  const delivered: Array<{ environmentId?: string | null; command: object }> = [];
  const changes: Conversation[] = [];
  let time = Date.now();
  const options = { db, now: () => time, listBots: async () => bots, external, changed: (action: ReviewedAction) => changes.push(action.source),
    pool: {
      keyOf: async (id?: string | null) => id || "local",
      dispatch: async (environmentId: string | null | undefined, command: object) => {
        delivered.push({ environmentId, command });
        if (typeof outage.failing === "function") return outage.failing(command);
        if (outage.failing) throw new Error("Lost confirmation");
        return { sequence: delivered.length };
      },
    },
  };
  return { actions: createReviewedActions(options), bots, delivered, changes, options, outage, advance: () => { time += 130_000; } };
}

test("one reviewed revision reaches exactly the chosen Bot, once across devices", async t => {
  const { actions, delivered, changes, options } = setup(t);
  const a = await actions.create(source, "m", draft);
  const laptop = createReviewedActions(options);
  assert.deepEqual(laptop.list(source).actions, [a]);
  assert.equal((await laptop.create(source, "m", draft)).id, a.id);
  const revised = await actions.decide(source, a.id, 1, "edit", { ...draft, text: "Final text" });
  await assert.rejects(laptop.decide(source, a.id, 1, "send"), { status: 409 });
  await assert.rejects(laptop.decide(source, a.id, 2, "send", draft), { status: 409 });
  await assert.rejects(laptop.decide({ ...source, environmentId: "another" }, a.id, 2, "send"), { status: 404 });
  assert.equal(delivered.length, 0);
  const results = await Promise.allSettled([laptop.decide(source, a.id, revised.revision, "send"), actions.decide(source, a.id, 2, "send")]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.deepEqual(delivered, [{ environmentId: "local", command: { type: "message.dispatch", threadId: "work", senderThreadId: "home",
    commandId: a.id, messageId: a.id, text: "Final text", createdBy: "user", creationSource: "web",
    deliveryIntent: "auto", dispatchMode: { type: "queue_after_active" }, attachments: [] } }]);
  assert.equal(laptop.list(source).actions[0].receiptId, a.id);
  assert.deepEqual(changes, [source, source, source, source]);
});

test("a move cannot redirect approval, even with colliding IDs on different machines", async t => {
  const { actions, bots, delivered } = setup(t);
  const a = await actions.create(source, "m", draft);
  bots[0].activeEnvironmentId = "studio";
  await assert.rejects(actions.decide(source, a.id, 1, "send"), { status: 409 });
  assert.equal(delivered.length, 0);
  const b = await actions.decide(source, a.id, 1, "edit", { ...draft, to: { ...to, environmentId: "studio" } });
  await actions.decide(source, a.id, b.revision, "send");
  assert.equal(delivered[0].environmentId, "studio");
  assert.ok(!("senderThreadId" in delivered[0].command));
});

test("a Bot can propose only in its own chat, and declining a proposal sends nothing", async t => {
  const { actions, delivered } = setup(t);
  const tool = reviewTools(actions);
  const context = { botFor: async () => ({ slug: "home" }), auth: { botSlug: "home", legacy: false } };
  const propose = (threadId: string) => Promise.resolve(tool.call("threebot_propose_message", { threadId, ...draft, to: "kit" }, context));
  await assert.rejects(propose("work"));
  await propose("home");
  await propose("home");
  const { actions: items } = actions.list(source);
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].content, draft);
  await actions.decide(source, items[0].id, 1, "decline");
  await assert.rejects(actions.decide(source, items[0].id, 1, "send"), { status: 409 });
  assert.equal(delivered.length, 0);
});

test("proposals of every Bot wait in one list until each is settled, without the message", async t => {
  const { actions, options, outage, advance } = setup(t);
  const kit = { threadId: "work", environmentId: "local" };
  const toHome = { kind: "bot" as const, to: { name: "Home", slug: "home", ...source }, text: "Reply" };
  await actions.create(source, "m", draft);
  assert.deepEqual(actions.proposals(), [], "a draft the owner saved from a message is not a proposal");
  const first = await actions.create(source, null, draft);
  advance();
  const second = await actions.create(kit, null, toHome);
  advance();
  const mail = await actions.create(kit, null, email);
  const row = (a: ReviewedAction, to: string, state = "draft") => ({ id: a.id, source: a.source, state, to, createdAt: a.createdAt });
  const laptop = createReviewedActions(options);
  assert.deepEqual(laptop.proposals(), [row(first, "Kit"), row(second, "Home"), row(mail, "a@example.org")]);

  await actions.decide(kit, mail.id, 1, "decline");
  // Refused by T3: nothing was sent, and the owner can still edit or decline it.
  outage.failing = () => { throw Object.assign(new Error("gone"), { name: "ProjectionStoreThreadNotFoundError" }); };
  await actions.decide(kit, second.id, 1, "send");
  assert.deepEqual(laptop.proposals(), [row(first, "Kit"), row(second, "Home", "failed")]);
  // A send under way still waits for its outcome, so nothing clears early.
  let deliver = (_: unknown) => {};
  outage.failing = () => new Promise(resolve => { deliver = resolve; });
  const sending = actions.decide(source, first.id, 1, "send");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(laptop.proposals().find(d => d.id === first.id)?.state, "sending");
  deliver({ sequence: 1 });
  await sending;
  assert.deepEqual(laptop.proposals().map(d => d.id), [second.id]);
});

test("a proposal whose send was cut off by a restart leaves the list as unconfirmed", async t => {
  const { actions, options, changes, advance, delivered } = setup(t);
  const a = await actions.create(source, null, draft);
  options.db.raw.prepare("UPDATE reviewed_actions SET state='sending', data=json_set(data,'$.state','sending') WHERE id=?").run(a.id);
  const restarted = createReviewedActions(options);
  assert.equal(restarted.proposals()[0].state, "sending");
  advance();
  changes.length = 0;
  assert.deepEqual(restarted.proposals(), []);
  assert.deepEqual(changes, [source], "other devices and the push hear about it");
  assert.equal(actions.list(source).actions[0].state, "unknown");
  assert.equal(delivered.length, 0);
});

test("an ambiguous result never retries automatically; only the owner retries a Bot handoff, with the same command", async t => {
  const { actions, delivered, options, outage, advance } = setup(t, undefined, true);
  const a = await actions.create(source, "m", draft);
  const result = await actions.decide(source, a.id, 1, "send");
  assert.equal(result.state, "unknown");
  const restarted = createReviewedActions(options);
  options.db.raw.prepare("UPDATE reviewed_actions SET state='sending', data=json_set(data,'$.state','sending') WHERE id=?").run(a.id);
  advance();
  const [stale] = restarted.list(source).actions;
  assert.equal(stale.state, "unknown");
  assert.equal(delivered.length, 1);
  await assert.rejects(restarted.decide(source, a.id, result.revision, "send"), { status: 409 });
  outage.failing = false;
  const retried = await restarted.decide(source, a.id, stale.revision, "send");
  assert.equal(retried.state, "sent");
  // T3 deduplicates on commandId: a second dispatch of the same command can't make a second message.
  assert.deepEqual(delivered.map(d => d.command), [delivered[0].command, delivered[0].command]);
  assert.equal((delivered[1].command as { commandId: string }).commandId, a.id);
  await assert.rejects(restarted.decide(source, a.id, retried.revision, "send"), { status: 409 });
});

test("an unconfirmed email or SMS stays final", async t => {
  const { actions } = setup(t, externalDelivery(env, async () => { throw new Error("socket closed"); }));
  const a = await actions.create(source, "m", email);
  const result = await actions.decide(source, a.id, 1, "send");
  assert.equal(result.state, "unknown");
  await assert.rejects(actions.decide(source, a.id, result.revision, "send"), { status: 409 });
  await assert.rejects(actions.decide(source, a.id, result.revision, "edit", email), { status: 409 });
});

test("a Bot hears why its proposal was refused", async t => {
  const { actions, bots } = setup(t);
  const tool = reviewTools(actions);
  const context = { botFor: async () => ({ slug: "home" }), auth: { botSlug: "home", legacy: false } };
  const propose = (args: object) => Promise.resolve(tool.call("threebot_propose_message", { threadId: "home", text: "Hi", ...args }, context));
  await assert.rejects(propose({ kind: "bot", to: "home" }), /your own chat/);
  await assert.rejects(propose({ kind: "bot", to: "nobody" }), /No visible Bot/);
  // #555: another Bot record that still holds this chat is this chat too, never another Bot.
  bots.push({ name: "Home copy", slug: "home-copy", environmentId: "local", mainThreadId: "home" } as Bot);
  await assert.rejects(propose({ kind: "bot", to: "home-copy" }), /your own chat/);
  await assert.rejects(propose({ kind: "email", to: "not-an-address" }), /subject and valid addresses/);
  assert.equal(actions.list(source).actions.length, 0);
});

test("the approved email includes CC, uses the configured sender, and requires a provider receipt", async t => {
  let count = 0;
  const { actions } = setup(t, externalDelivery(env, async (url, opts) => {
    count++;
    assert.equal(url, "https://api.resend.com/emails");
    assert.deepEqual(JSON.parse(String(opts?.body)), { from: env.THREEBOT_MAIL_FROM, subject: "Proof", text: "Received",
      to: ["a@example.org"], cc: ["b@example.org", "c@example.org"] });
    assert.ok(new Headers(opts?.headers).get("idempotency-key"));
    return Response.json({ id: "email-id" });
  }));
  const a = await actions.create(source, "m", email);
  assert.equal(count, 0);
  const result = await actions.decide(source, a.id, 1, "send");
  assert.equal(result.receiptId, "email-id");
  assert.equal(count, 1);
  assert.doesNotMatch(JSON.stringify(actions.list(source)), /THREEBOT_RESEND_API_KEY/);
});

test("a provider refusal requires a fresh review, a missing receipt stays uncertain", async t => {
  let calls = 0;
  const { actions } = setup(t, externalDelivery(env, async () => ++calls === 1 ? new Response("", { status: 422 }) : Response.json({})));
  const a = await actions.create(source, "m", email);
  const failed = await actions.decide(source, a.id, 1, "send");
  assert.equal(failed.state, "failed");
  await assert.rejects(actions.decide(source, a.id, failed.revision, "send"));
  const edited = await actions.decide(source, a.id, failed.revision, "edit", email);
  assert.equal((await actions.decide(source, a.id, edited.revision, "send")).state, "unknown");
});

test("SMS goes only to the reviewed phone number and sends plain text", async t => {
  const sms = { kind: "sms", to: "+12025550123", text: "See you at 12 & thanks" };
  const { actions } = setup(t, externalDelivery({ THREEBOT_TWILIO_ACCOUNT_SID: "AC" + "1".repeat(32),
    THREEBOT_TWILIO_AUTH_TOKEN: "test", THREEBOT_SMS_FROM: "+12025550111" }, async (_, options) => {
    const body = new URLSearchParams(String(options?.body));
    assert.deepEqual(Object.fromEntries(body), { To: sms.to, From: "+12025550111", Body: sms.text });
    return Response.json({ sid: "sms-id" }, { status: 201 });
  }));
  const a = await actions.create(source, "m", sms);
  assert.equal((await actions.decide(source, a.id, 1, "send")).receiptId, "sms-id");
});

test("unconfigured external delivery only prepares a composer link and never says sent", async t => {
  const { actions } = setup(t);
  const d = { ...email, text: "Hi &bcc=invalid@example.org" };
  const a = await actions.create(source, "m", d);
  const pending = await actions.decide(source, a.id, 1, "send");
  assert.equal(pending.state, "external");
  assert.ok(!pending.receiptId);
  const link = new URL(composerLink(d));
  assert.equal(link.searchParams.get("body"), d.text);
  assert.ok(!link.searchParams.has("bcc"));
  assert.equal(parseDraft({ ...d, cc: "foo@site.org\nBcc: other@site.org" }), null);
  assert.equal(parseDraft({ ...d, to: "x@site.org?bcc=foo@site.org" }), null);
  assert.equal(parseDraft({ kind: "sms", to: "1&body=hidden", text: "Hello" }), null);
});

test("a Bot handoff never claims sent without a T3 sequence receipt, and retries with the same commandId", async t => {
  const replies: unknown[] = [undefined, {}, { sequence: -1 }, { sequence: "2" }, { sequence: 7 }];
  const { actions, delivered } = setup(t, undefined, () => replies.shift());
  const a = await actions.create(source, "m", draft);
  let current = await actions.decide(source, a.id, a.revision, "send");
  for (let i = 0; i < 4; i++) {
    assert.equal(current.state, "unknown");
    assert.equal(current.receiptId, undefined);
    current = await actions.decide(source, a.id, current.revision, "send");
  }
  assert.equal(current.state, "sent");
  assert.equal(current.receiptId, a.id);
  assert.equal(delivered.length, 5);
  assert.ok(delivered.every(d => (d.command as { commandId: string }).commandId === a.id));
});

test("a deleted, missing or archived thread fails truthfully and editing rotates to a fresh commandId", async t => {
  const rpcError = (cause: unknown) => Object.assign(new Error("rpc failure"), {
    cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError", cause } }],
  });
  const { actions, delivered, outage, options } = setup(t, undefined, () => {
    throw rpcError({ name: "OrchestratorDispatchError", cause: "Thread work is deleted." });
  });
  const a = await actions.create(source, "m", draft);
  const deleted = await actions.decide(source, a.id, a.revision, "send");
  assert.equal(deleted.state, "failed");
  assert.equal(deleted.receiptId, undefined);
  await assert.rejects(actions.decide(source, a.id, deleted.revision, "send"), { status: 409 });

  // Editing a refused draft rotates to a fresh commandId so T3 won't replay the old rejected receipt.
  const revised = await actions.decide(source, a.id, deleted.revision, "edit", draft);
  assert.equal(revised.state, "draft");
  outage.failing = true;
  const unconfirmed = await actions.decide(source, a.id, revised.revision, "send");
  assert.equal(unconfirmed.state, "unknown");
  const secondId = (delivered[1].command as { commandId: string }).commandId;
  assert.notEqual(secondId, a.id);
  assert.equal((delivered[1].command as { messageId: string }).messageId, secondId);

  // A fresh instance must read the rotated ID from the saved action before retrying.
  outage.failing = false;
  const sent = await createReviewedActions(options).decide(source, a.id, unconfirmed.revision, "send");
  assert.equal(sent.state, "sent");
  assert.equal(sent.receiptId, secondId);
  assert.equal((delivered[2].command as { commandId: string }).commandId, secondId);

  // Missing thread, archived thread, disabled provider and previously-rejected retries fail truthfully;
  // ambiguous OrchestratorDispatchError stays unknown.
  const b = await actions.create(source, "m2", draft);
  outage.failing = () => { throw rpcError({ name: "OrchestratorProjectionError", cause: { name: "ProjectionStoreThreadNotFoundError" } }); };
  const missing = await actions.decide(source, b.id, b.revision, "send");
  assert.equal(missing.state, "failed");

  const editedB = await actions.decide(source, b.id, missing.revision, "edit", draft);
  outage.failing = () => { throw rpcError({ name: "OrchestratorDispatchError", cause: "Post-commit write error" }); };
  const ambiguous = await actions.decide(source, b.id, editedB.revision, "send");
  assert.equal(ambiguous.state, "unknown");

  // If T3 actually recorded a rejected receipt before the connection dropped, retrying reveals "failed".
  outage.failing = () => { throw new Error("previously rejected", { cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError", cause: { name: "OrchestratorCommandPreviouslyRejectedError" } } }] }); };
  const revealed = await actions.decide(source, b.id, ambiguous.revision, "send");
  assert.equal(revealed.state, "failed");
});

test("a list that can't be read says so without quoting a message", async () => {
  const answers: unknown[][] = [];
  const actions = { proposals() { throw new SyntaxError('Unexpected token in {"text":"The private part"'); } } as unknown as ReturnType<typeof createReviewedActions>;
  const routes = createReviewRoutes({ actions, send: (_res, ...answer) => { answers.push(answer); }, readBody: async () => null, requireJson() {} });
  const url = new URL("http://threebot.test/api/reviewed-actions/pending");
  assert.ok(await routes.handle({ method: "GET" } as never, {} as never, url));
  assert.deepEqual(answers, [[500, { error: "Could not update this draft." }, { "cache-control": "no-store" }]]);
});
