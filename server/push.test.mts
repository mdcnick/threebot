import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateVAPIDKeys, WebPushError } from "web-push";
import { createPushNotifier, createPushStore, pushFailureReason, pushTopic, usableSubject, webPushTopic, type PushPreview } from "./push.mts";
import { isSilentRoutinePass } from "../shared/routine-pass.mts";
import type { ReviewedAction } from "../shared/reviewed-actions.mts";
import { latestPreview } from "./thread-meta.mts";

const keys = generateVAPIDKeys();
/** Pushes render their Bot's embedded icon first, so wait for them rather than for one tick. */
const until = async (check: () => boolean) => { for (let i = 0; i < 400 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5)); };
const subscription = {
  endpoint: "https://push.example/sub/1",
  keys: { p256dh: "p256dh-value-1234567890", auth: "auth-value-1234" },
};

test("push subscriptions dedupe, unsubscribe and remove a gone endpoint", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const sent: string[] = [];
  const store = createPushStore({
    file,
    generateKeys: () => keys,
    sender: async (_subscription, payload) => { sent.push(payload); },
  });
  assert.equal(await store.publicKey(), keys.publicKey);
  assert.equal((await store.subscribe(subscription)).ok, true);
  assert.equal((await store.subscribe(subscription)).ok, true);
  assert.equal((await store.subscribe({ endpoint: "not a url", keys: subscription.keys })).ok, false);
  assert.equal(await store.devices(), 1);
  const result = await store.send({ title: "Bot", body: "Finished", tag: "bot", url: "/?bot=bot", bot: "bot" });
  assert.equal(result.sent, 1);
  assert.match(sent[0]!, /"body":"Finished"/u);

  const gone = createPushStore({
    file,
    generateKeys: () => keys,
    sender: async () => { throw new WebPushError("gone", 410, {} as any, "", subscription.endpoint); },
  });
  await gone.subscribe(subscription);
  const removed = await gone.send({ title: "Bot", body: "Finished", tag: "bot", url: "/", bot: "bot" });
  assert.equal(removed.removed, 1);
  assert.equal((await gone.unsubscribe(subscription.endpoint)).subscriptions, 0);
  assert.equal(await gone.devices(), 0);
});

test("a refused push reports the push service's status and its reason", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const refused = (body: string) => new WebPushError("Received unexpected response code", 403, {}, body, subscription.endpoint);
  const logged: string[] = [];
  const realError = console.error;
  console.error = (...args) => { logged.push(args.map(String).join(" ")); };
  try {
    const store = createPushStore({ file, generateKeys: () => keys, sender: async () => { throw refused('{"reason":"BadJwtToken"}'); } });
    await store.subscribe(subscription);
    const result = await store.send({ title: "Threebot", body: "Test notification", tag: "test:notification", url: "/" }, { endpoint: subscription.endpoint });
    assert.deepEqual({ sent: result.sent, error: result.error }, { sent: 0, error: "HTTP 403 (BadJwtToken)" });
    assert.deepEqual(logged, ["push: send failed HTTP 403 (BadJwtToken)"]);
    assert.equal(await store.devices(), 1, "a refusal is not a gone device: the subscription stays");
  } finally {
    console.error = realError;
  }
  assert.equal(pushFailureReason(refused('{"code":401,"errno":109,"message":"Request did not validate"}')), "HTTP 403 (Request did not validate)");
  assert.equal(pushFailureReason(refused("invalid JWT provided\n")), "HTTP 403 (invalid JWT provided)");
  // Another site's answer: markup, an empty body and JSON without a reason add nothing to the status.
  for (const body of ["<html><title>Forbidden</title></html>", "", "{}", "null", '{"reason":"<b>no</b>"}', '{"reason":42}']) {
    assert.equal(pushFailureReason(refused(body)), "HTTP 403", body);
  }
  assert.equal(pushFailureReason(refused(JSON.stringify({ reason: "x ".repeat(200) }))).length, "HTTP 403 ()".length + 120);
  assert.equal(pushFailureReason(refused("x".repeat(5000))), "HTTP 403", "an oversized answer is not read");
  // Nothing that could forge a log line or leak a subscription: control characters, links and token-like runs go.
  assert.equal(pushFailureReason(refused(JSON.stringify({ reason: "line\none\u0085two\u2028three\u2029four\u202Efive" }))), "HTTP 403 (line one two three four five)");
  assert.equal(pushFailureReason(refused(`No such subscription: ${subscription.endpoint}?token=abc`)), "HTTP 403 (No such subscription: [link])");
  assert.equal(pushFailureReason(refused(JSON.stringify({ message: `bad token ${"A1b2".repeat(10)}` }))), "HTTP 403 (bad token [hidden])");
  assert.equal(pushFailureReason(new Error("connect ETIMEDOUT")), "connect ETIMEDOUT");

  // A gone subscription is removed, not reported: the body of its answer changes nothing.
  const gone = createPushStore({ file, generateKeys: () => keys, sender: async () => { throw new WebPushError("gone", 410, {}, '{"reason":"Unregistered"}', subscription.endpoint); } });
  const removed = await gone.send({ title: "Threebot", body: "Test notification", tag: "test:notification", url: "/" }, { endpoint: subscription.endpoint });
  assert.deepEqual(removed, { sent: 0, removed: 1, watching: 0 });
});

test("each push carries an RFC 8030 topic every push service takes: a hash of its tag", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const topics: Array<string | undefined> = [];
  const store = createPushStore({
    file,
    generateKeys: () => keys,
    sender: async (_subscription, _payload, options) => { topics.push(options?.topic); },
  });
  assert.equal((await store.subscribe(subscription)).ok, true);
  await store.send({ title: "Bot", body: "Finished", tag: "alpha", url: "/?bot=alpha", bot: "alpha" });
  await store.send({ title: "Bot", body: "Waiting", tag: "waiting:alpha:thread-1", url: "/?bot=alpha&thread=thread-1", bot: "alpha" });
  await store.send({ title: "Bot", body: "Waiting", tag: "waiting:alpha:thread-1", url: "/?bot=alpha&thread=thread-1", bot: "alpha", kind: "resolved" });
  assert.deepEqual(topics, [webPushTopic("alpha"), webPushTopic("waiting:alpha:thread-1"), webPushTopic("waiting:alpha:thread-1")]);
  assert.notEqual(topics[0], topics[1]);
  // Apple answers 400 BadWebPushTopic to a topic that can't be base64url, as "alpha" itself (4n + 1 characters) can't.
  for (const tag of ["a", "ab", "bot", "beta", "alpha", "canonical", "a".repeat(40)]) assert.match(webPushTopic(tag), /^[A-Za-z0-9_-]{32}$/u, tag);
  // The native app matches a resolution to its notice by the short tag, which stays as it was.
  assert.equal(pushTopic("alpha"), "alpha");
  assert.equal(pushTopic("a".repeat(40)).length, 32);
});

test("a targeted send reaches only the endpoint that asked", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const delivered: string[] = [];
  const store = createPushStore({
    file,
    generateKeys: () => keys,
    sender: async (target) => { delivered.push(target.endpoint); },
  });
  const other = { ...subscription, endpoint: "https://fcm.googleapis.com/wp/other" };
  assert.equal((await store.subscribe(subscription)).ok, true);
  assert.equal((await store.subscribe(other)).ok, true);
  const payload = { title: "Threebot", body: "Test notification", tag: "test:notification", url: "/" };
  assert.equal((await store.send(payload, { endpoint: subscription.endpoint })).sent, 1);
  assert.deepEqual(delivered, [subscription.endpoint]);
  assert.equal((await store.send(payload, { endpoint: "https://fcm.googleapis.com/wp/missing" })).sent, 0);
  assert.deepEqual(delivered, [subscription.endpoint]);
  assert.equal((await store.send(payload)).sent, 2);
  assert.deepEqual(delivered, [subscription.endpoint, subscription.endpoint, other.endpoint]);
});

test("the notifier ignores the first snapshot and pushes completions and requests", async () => {
  let handler: any = null;
  let cancelled = false;
  const client = {
    stream(_tag: string, _payload: unknown, onItem: (event: any) => void) {
      handler = onItem;
      return { done: new Promise<void>(() => {}), cancel: () => { cancelled = true; } };
    },
  };
  const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "thread-1", notifications: true, hidden: false };
  const sent: any[] = [];
  const notifier = createPushNotifier({
    connect: async () => client as any,
    bots: async () => [bot as any],
    send: async (payload) => { sent.push(payload); },
    retryMs: 60_000,
    log: () => {},
  });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(handler);
  handler!({ kind: "snapshot", snapshot: { threads: [{ id: "thread-1", projectId: "project", status: "running", activityRunStatus: "running", pendingRuntimeRequest: null }] } });
  handler!({ kind: "thread.updated", thread: { id: "thread-1", projectId: "project", status: "completed", activityRunStatus: "completed", pendingRuntimeRequest: null, updatedAt: "2026-11-10T10:00:00.000Z" } });
  await until(() => sent.length === 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body, "Finished");
  handler!({ kind: "thread.updated", thread: { id: "thread-1", projectId: "project", status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "request-1" } } });
  await until(() => sent.length === 2);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].body, "Waiting for you");
  assert.equal(sent[0].tag, "alpha");
  assert.match(sent[0].icon, /^\/api\/bots\/alpha\/avatar\.png\?v=[\w-]{12}$/);
  assert.match(sent[0].badge, /^\/api\/bots\/alpha\/badge\.png\?v=[\w-]{12}$/);
  // The push itself carries small copies, for a device that can't fetch at display time.
  assert.match(sent[0].iconData, /^data:image\/webp;base64,/);
  assert.match(sent[0].badgeData, /^data:image\/png;base64,/);
  assert.ok(Buffer.byteLength(JSON.stringify(sent[0])) < 3_500, "fits a push service's 4 KB limit");
  assert.equal(typeof sent[0].timestamp, "number");
  assert.equal(sent[1].tag, "waiting:alpha:thread-1");
  // The notice opens the conversation on the card that asks.
  assert.equal(sent[1].url, "/?bot=alpha&thread=thread-1&request=request-1");
  assert.equal(sent[1].kind, "waiting");
  // Answered (here or on another device): every device closes that conversation's notice.
  handler!({ kind: "thread.updated", thread: { id: "thread-1", projectId: "project", status: "running", activityRunStatus: "running", pendingRuntimeRequest: null } });
  await until(() => sent.length === 3);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].kind, "resolved");
  assert.equal(sent[2].tag, sent[1].tag, "the same tag, and so the same push topic, as the waiting notice");
  notifier.stop();
  assert.equal(cancelled, true);
});

test("a resolved push skips Safari, and asks Firefox to leave a quiet notice", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const delivered: Array<{ endpoint: string; urgency?: string; topic?: string; show?: boolean }> = [];
  const store = createPushStore({ file, generateKeys: () => keys, sender: async (target, payload, options) => { delivered.push({ endpoint: target.endpoint, urgency: options?.urgency, topic: options?.topic, show: JSON.parse(payload).show }); } });
  const apple = { ...subscription, endpoint: "https://web.push.apple.com/device" };
  const mozilla = { ...subscription, endpoint: "https://updates.push.services.mozilla.com/wpush/v2/device" };
  for (const item of [subscription, apple, mozilla]) assert.equal((await store.subscribe(item)).ok, true);
  const tag = "waiting:alpha:thread-1";
  assert.equal((await store.send({ title: "Alpha", body: "Waiting for you", tag, url: "/", bot: "alpha", kind: "waiting" })).sent, 3);
  delivered.length = 0;
  assert.equal((await store.send({ title: "Alpha", body: "Answered", tag, url: "/", bot: "alpha", kind: "resolved" })).sent, 2);
  assert.deepEqual(delivered, [
    { endpoint: subscription.endpoint, urgency: "normal", topic: webPushTopic(tag), show: undefined },
    { endpoint: mozilla.endpoint, urgency: "normal", topic: webPushTopic(tag), show: true },
  ]);
  assert.equal(await store.devices(), 3, "skipped devices keep their subscription");
});

test("disabled Bots and a first thread update do not notify", async () => {
  let handler: any = null;
  const notifier = createPushNotifier({
    connect: async () => ({ stream: (_tag: string, _payload: unknown, onItem: (event: any) => void) => { handler = onItem; return { done: new Promise<void>(() => {}), cancel() {} }; } }) as any,
    bots: async () => [{ slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "thread-1", notifications: false, hidden: false } as any],
    send: async () => { throw new Error("should not send"); },
    retryMs: 60_000,
    log: () => {},
  });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  handler!({ kind: "thread.updated", thread: { id: "thread-1", projectId: "project", status: "completed", activityRunStatus: "completed" } });
  handler!({ kind: "snapshot", snapshot: { threads: [] } });
  handler!({ kind: "thread.updated", thread: { id: "thread-1", projectId: "project", status: "completed", activityRunStatus: "completed" } });
  await new Promise((resolve) => setImmediate(resolve));
  notifier.stop();
});

const payload = (bot: string) => ({ title: bot, body: "Finished", tag: bot, url: `/?bot=${bot}`, bot });
const second = { endpoint: "https://push.example/sub/2", keys: subscription.keys };

test("a device that has the Bot open is not sent that Bot's push, until it looks away or goes quiet", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const sent: string[] = [];
  let clock = Date.parse("2026-11-10T10:00:00.000Z");
  const store = createPushStore({
    file,
    generateKeys: () => keys,
    now: () => new Date(clock),
    sender: async (target) => { sent.push(target.endpoint); },
  });
  await store.subscribe(subscription);
  await store.subscribe(second);

  assert.deepEqual(await store.presence(subscription.endpoint, "alpha"), { ok: true, watching: true });
  assert.deepEqual(await store.send(payload("alpha")), { sent: 1, removed: 0, watching: 1 });
  assert.deepEqual(sent.splice(0), [second.endpoint]);
  // Another Bot's push still reaches the device that is watching alpha.
  assert.equal((await store.send(payload("beta"))).sent, 2);
  sent.length = 0;

  // The page went away without saying so: the claim lapses on its own.
  clock += 31_000;
  assert.equal((await store.send(payload("alpha"))).sent, 2);
  sent.length = 0;

  await store.presence(subscription.endpoint, "alpha");
  await store.presence(subscription.endpoint, null);
  assert.equal((await store.send(payload("alpha"))).sent, 2);

  // Only a subscribed device can claim to be watching.
  assert.deepEqual(await store.presence("https://push.example/unknown", "alpha"), { ok: true, watching: false });
});

test("a room push is held back on the device that has that room open", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const sent: string[] = [];
  const store = createPushStore({
    file,
    generateKeys: () => keys,
    sender: async (target) => { sent.push(target.endpoint); },
  });
  await store.subscribe(subscription);
  await store.subscribe(second);
  const roomPush = (room: string) => ({
    title: "#Design review",
    body: "Max answered",
    tag: `/?room=${room}`,
    url: `/?room=${room}`,
    room,
  });

  assert.deepEqual(await store.presence(subscription.endpoint, null, "room-1"), { ok: true, watching: true });
  assert.deepEqual(await store.send(roomPush("room-1")), { sent: 1, removed: 0, watching: 1 });
  assert.deepEqual(sent.splice(0), [second.endpoint]);
  // Another room, and a Bot, still reach the device that is looking at room-1.
  assert.equal((await store.send(roomPush("room-2"))).sent, 2);
  sent.length = 0;
  assert.equal((await store.send(payload("alpha"))).sent, 2);
  sent.length = 0;

  // Saying it is looking at a Bot, or at nothing, moves the claim off the room.
  await store.presence(subscription.endpoint, "alpha", null);
  assert.equal((await store.send(roomPush("room-1"))).sent, 2);
  await store.presence(subscription.endpoint, null, null);
  assert.equal((await store.send(roomPush("room-1"))).sent, 2);
  sent.length = 0;

  // Switching from a Bot to a room moves the claim the other way: the Bot's push gets through.
  await store.presence(subscription.endpoint, "alpha", null);
  await store.presence(subscription.endpoint, null, "room-1");
  assert.equal((await store.send(payload("alpha"))).sent, 2);
  assert.deepEqual(await store.send(roomPush("room-1")), { sent: 1, removed: 0, watching: 1 });
});

test("a malformed presence report is refused and leaves the claim alone", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const store = createPushStore({ file, generateKeys: () => keys, sender: async () => {} });
  await store.subscribe(subscription);
  // An older page sends only the Bot, and the page's archived references are Bot references too.
  assert.deepEqual(await store.presence(subscription.endpoint, "archived:2f3c-9a"), { ok: true, watching: true });
  assert.deepEqual(await store.presence(subscription.endpoint, "alpha"), { ok: true, watching: true });
  for (const [bot, room] of [[42, null], [{}, null], ["a".repeat(201), null], ["../alpha", null], [null, 7], [null, "room/1"], ["alpha", "x".repeat(65)]]) {
    assert.equal((await store.presence(subscription.endpoint, bot, room)).ok, false, JSON.stringify([bot, room]));
  }
  assert.equal((await store.send(payload("alpha"))).watching, 1);
});

test("pushes are signed with a contact Apple accepts", async () => {
  assert.equal(usableSubject("mailto:threebot@localhost"), null);
  assert.equal(usableSubject("http://bot.example.com"), null);
  assert.equal(usableSubject("https://localhost:8443"), null);
  assert.equal(usableSubject("https://nas.local"), null);
  assert.equal(usableSubject("https://192.168.1.20"), null);
  assert.equal(usableSubject("mailto: <me@example.com>"), null);
  assert.equal(usableSubject("mailto:me@example.com"), "mailto:me@example.com");
  assert.equal(usableSubject("https://bot.example.com/some/path"), "https://bot.example.com");

  const subjects: (string | undefined)[] = [];
  const make = async (options: { subject?: string; appUrl?: string }) => createPushStore({
    file: path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json"),
    generateKeys: () => keys,
    sender: async (_target, _payload, sendOptions) => { subjects.push(sendOptions?.vapidDetails?.subject); },
    // Empty, not undefined: undefined would take VAPID_SUBJECT and APP_URL from whoever runs the tests.
    subject: "",
    appUrl: "",
    ...options,
  });

  // Nothing configured: the address the browser subscribed from, kept across restarts.
  const learned = await make({});
  await learned.subscribe(subscription, "http://localhost:5173");
  await learned.send(payload("alpha"));
  await learned.subscribe(subscription, "https://bot.example.com");
  await learned.send(payload("alpha"));
  // A local address is no contact, so the last resort signs: one Apple takes, unlike the localhost one it answers 403 BadJwtToken to.
  assert.ok(usableSubject(subjects[0]));
  assert.deepEqual(subjects.splice(0), ["https://threebot.dev", "https://bot.example.com"]);

  const withAppUrl = await make({ appUrl: "https://app.example.com/" });
  await withAppUrl.subscribe(subscription, "https://bot.example.com");
  await withAppUrl.send(payload("alpha"));
  const configured = await make({ subject: "mailto:owner@example.com", appUrl: "https://app.example.com" });
  await configured.subscribe(subscription, "https://bot.example.com");
  await configured.send(payload("alpha"));
  assert.deepEqual(subjects.splice(0), ["https://app.example.com", "mailto:owner@example.com"]);
});

/** A notifier fed by hand, with one Bot whose main conversation is thread "main". */
async function notifierWith(preview?: (threadId: string, stamp: string | null) => Promise<PushPreview | null>) {
  let handler: (event: any) => void = () => {};
  const sent: any[] = [];
  const notifier = createPushNotifier({
    connect: async () => ({ stream: (_tag: string, _payload: unknown, onItem: (event: any) => void) => { handler = onItem; return { done: new Promise<void>(() => {}), cancel() {} }; } }) as any,
    bots: async () => [{ slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "main", notifications: true, hidden: false } as any],
    send: async (item) => { sent.push(item); },
    preview,
    retryMs: 60_000,
    log: () => {},
    now: () => new Date("2026-11-10T10:00:00.000Z"),
  });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const thread = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ id, projectId: "project", status, activityRunStatus: status, pendingRuntimeRequest: null, lineage: { rootThreadId: id, parentThreadId: null }, ...extra });
  /** Run a thread from running to `status` and report what was pushed. */
  const finish = async (id: string, status: string, extra: Record<string, unknown> = {}) => {
    sent.length = 0;
    handler({ kind: "thread.updated", thread: thread(id, "running", { ...extra, pendingRuntimeRequest: null }) });
    handler({ kind: "thread.updated", thread: thread(id, "running", { ...extra, pendingRuntimeRequest: null }) });
    handler({ kind: "thread.updated", thread: thread(id, status, extra) });
    await settle();
    return sent.map((item) => item.body);
  };
  return { notifier, finish };
}

test("only the main conversation and a waiting side chat push, as on the page", async () => {
  // This notifier has no routine records (`routines` omitted): the Bot-only path, unchanged. The
  // per-routine defaults and opt-ins are covered by the routineNotifier tests below.
  const { notifier, finish } = await notifierWith();
  const child = (extra: Record<string, unknown> = {}) => ({ lineage: { rootThreadId: "main", parentThreadId: "main", ...extra } });

  assert.deepEqual(await finish("main", "completed"), ["Finished"]);
  // A routine's own thread, and a subagent of the main conversation, are in the Bot's project too.
  assert.deepEqual(await finish("routine-thread", "completed"), []);
  assert.deepEqual(await finish("subagent", "completed", child({ relationshipToParent: "subagent" })), []);
  assert.deepEqual(await finish("subagent", "waiting", { ...child({ relationshipToParent: "subagent" }), pendingRuntimeRequest: { id: "r" } }), []);
  // A side chat only speaks up when it needs the user.
  assert.deepEqual(await finish("side", "completed", child({ sideChat: true })), []);
  assert.deepEqual(await finish("side", "waiting", { ...child({ sideChat: true }), pendingRuntimeRequest: { id: "r" } }), ["A side chat is waiting for you"]);
  // Snoozed until later: quiet. A snooze that has passed: back to normal.
  assert.deepEqual(await finish("main", "completed", { snoozedUntil: "2026-11-10T12:00:00.000Z" }), []);
  assert.deepEqual(await finish("main", "completed", { snoozedUntil: "2026-11-10T09:00:00.000Z" }), ["Finished"]);
  notifier.stop();
});

test("a proposed draft pushes once, names the recipient only, and closes when it is settled", async () => {
  const sent: any[] = [];
  const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "main", notifications: true, hidden: false };
  let handler: (event: any) => void = () => {};
  const notifier = createPushNotifier({
    connect: async () => ({ stream: (_tag: string, _payload: unknown, onItem: (event: any) => void) => { handler = onItem; return { done: new Promise<void>(() => {}), cancel() {} }; } }) as any,
    bots: async () => [bot as any],
    // A slow push service: a resolution must still wait for the push it answers.
    send: async (item) => { await new Promise((resolve) => setTimeout(resolve, item.kind === "waiting" ? 20 : 0)); sent.push(item); },
    retryMs: 60_000, log: () => {}, now: () => new Date("2026-11-10T10:00:00.000Z"),
  });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  const action = (id: string, state: ReviewedAction["state"], revision: number, extra: Partial<ReviewedAction> = {}): ReviewedAction => ({
    id, source: { threadId: "main", environmentId: "local" }, itemId: null, revision, state, sender: "threebot",
    content: { kind: "bot", to: { slug: "kit", name: "Kit", threadId: "work", environmentId: "local" }, text: "The private part" },
    createdAt: "2026-11-10T10:00:00.000Z", updatedAt: "2026-11-10T10:00:00.000Z", ...extra,
  });
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 60));

  notifier.draft(action("one", "draft", 1));
  notifier.draft(action("two", "draft", 1));
  for (const [state, revision] of [["draft", 2], ["sending", 3], ["failed", 4], ["draft", 5], ["sending", 6], ["sent", 7]] as const) notifier.draft(action("one", state, revision));
  await until(() => sent.length === 3);
  assert.deepEqual(sent.filter((item) => item.tag === "draft:one").map(({ title, body, kind, url }) => ({ title, body, kind, url })), [
    { title: "Alpha", body: "Message to Kit is waiting for your review", kind: "waiting", url: "/?bot=alpha" },
    { title: "Alpha", body: "Sent", kind: "resolved", url: "/?bot=alpha" },
  ]);
  // Presence compares the Bot's own view, so a device reading that chat is not sent it.
  const other = sent.find((item) => item.tag === "draft:two");
  assert.deepEqual([other.bot, other.thread, other.room], ["alpha", undefined, undefined]);
  assert.ok(!JSON.stringify(sent).includes("private part"));

  // A draft the owner saved from a message needs no notice.
  sent.length = 0;
  notifier.draft(action("own", "draft", 1, { itemId: "m" }));
  notifier.draft(action("own", "sent", 3, { itemId: "m" }));
  // Muted and hidden Bots and a snoozed chat stay quiet, and leave no closing notice behind either.
  for (const [id, patch] of [["muted", { notifications: false }], ["hidden", { hidden: true }]] as const) {
    Object.assign(bot, patch);
    notifier.draft(action(id, "draft", 1));
    notifier.draft(action(id, "declined", 2));
    await quiet();
    Object.assign(bot, { notifications: true, hidden: false });
  }
  const snooze = (snoozedUntil: string | null) => handler({ kind: "thread.updated", thread: { id: "main", projectId: "project", status: "idle", pendingRuntimeRequest: null, snoozedUntil } });
  snooze("2026-11-10T12:00:00.000Z");
  notifier.draft(action("snoozed", "draft", 1));
  await quiet();
  snooze(null);
  assert.equal(sent.length, 0);

  // Muted, or in a new conversation, after it was announced: the notice still closes.
  notifier.draft(action("late", "draft", 1));
  await until(() => sent.length === 1);
  Object.assign(bot, { notifications: false, mainThreadId: "moved" });
  notifier.draft(action("late", "declined", 2));
  await until(() => sent.length === 2);
  assert.deepEqual(sent.map((item) => [item.tag, item.kind, item.body]), [["draft:late", "waiting", "Message to Kit is waiting for your review"], ["draft:late", "resolved", "Declined"]]);
  notifier.stop();
});

test("a known secret in a draft's recipient is masked before the name is cut", async () => {
  const secret = "key-0123456789@example.org";
  const sent: any[] = [];
  const notifier = createPushNotifier({
    connect: async () => { throw new Error("offline"); }, send: async (item) => { sent.push(item); }, log: () => {},
    bots: async () => [{ slug: "alpha", name: "Alpha", mainThreadId: "main", notifications: true, hidden: false } as any],
    maskText: (text) => text.replaceAll(secret, "***"),
  });
  notifier.draft({ id: "mail", source: { threadId: "main", environmentId: "local" }, itemId: null, revision: 1, state: "draft", sender: null,
    content: { kind: "email", to: `${"a".repeat(56)}@example.org, ${secret}`, cc: "", subject: "News", text: "Hello" }, createdAt: "2026-11-10T10:00:00.000Z", updatedAt: "2026-11-10T10:00:00.000Z" });
  await until(() => sent.length === 1);
  assert.ok(!sent[0].body.includes("key-"), sent[0].body);
});

test("a completion push quotes only this run's own reply", async () => {
  let next: PushPreview | null = null;
  const { notifier, finish } = await notifierWith(async () => next);
  const run = { latestRunStartedAt: "2026-11-10T09:59:00.000Z" };

  next = { role: "assistant", text: "  The review is ready.  ", at: "2026-11-10T09:59:30.000Z" };
  assert.deepEqual(await finish("main", "completed", run), ["The review is ready."]);
  // The newest item is the user's own prompt: the run wrote nothing to quote.
  next = { role: "user", text: "Review the PR please", at: "2026-11-10T09:59:30.000Z" };
  assert.deepEqual(await finish("main", "completed", run), ["Finished"]);
  // A reply from before this run started.
  next = { role: "assistant", text: "Yesterday's answer", at: "2026-11-09T18:00:00.000Z" };
  assert.deepEqual(await finish("main", "completed", run), ["Finished"]);
  next = null;
  assert.deepEqual(await finish("main", "completed", run), ["Finished"]);
  notifier.stop();
});

test("an endpoint unsubscribed while a send is in flight stays removed", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const other = { ...subscription, endpoint: "https://push.example/sub/2" };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const store = createPushStore({
    file,
    generateKeys: () => keys,
    sender: async (target) => {
      if (target.endpoint === subscription.endpoint) { await gate; return; }
      throw new WebPushError("gone", 410, {}, "", target.endpoint);
    },
  });
  assert.equal((await store.subscribe(subscription)).ok, true);
  assert.equal((await store.subscribe(other)).ok, true);
  const sending = store.send({ title: "Bot", body: "Waiting", tag: "bot", url: "/", bot: "bot" });
  await new Promise((resolve) => setImmediate(resolve));
  await store.unsubscribe(subscription.endpoint);
  release();
  assert.equal((await sending).removed, 1);
  assert.equal(await store.devices(), 0, "neither the gone endpoint nor the unsubscribed one comes back");
  const reloaded = createPushStore({ file, generateKeys: () => keys, sender: async () => {} });
  assert.equal(await reloaded.devices(), 0, "and that is what was saved");
});

test("a muted Bot's request still resolves, and a reconnect resolves what was answered in the gap", async () => {
  let handler: any = null;
  const client = { stream(_tag: string, _payload: unknown, onItem: (event: any) => void) { handler = onItem; return { done: new Promise<void>(() => {}), cancel() {} }; } };
  const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "thread-1", notifications: true, hidden: false };
  const sent: any[] = [];
  const notifier = createPushNotifier({ connect: async () => client as any, bots: async () => [bot as any], send: async (payload) => { sent.push(payload); }, retryMs: 60_000, log: () => {} });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  const side = (id: string, pending: boolean) => ({ id, projectId: "project", status: pending ? "waiting" : "running", pendingRuntimeRequest: pending ? { id: `r-${id}` } : null, lineage: { parentThreadId: "thread-1", sideChat: true } });
  handler!({ kind: "snapshot", snapshot: { threads: [side("side-1", false), side("side-2", false)] } });
  handler!({ kind: "thread.updated", thread: side("side-1", true) });
  handler!({ kind: "thread.updated", thread: side("side-2", true) });
  await until(() => sent.length === 2);
  assert.deepEqual(sent.map((p) => [p.kind, p.tag]), [["waiting", "waiting:alpha:side-1"], ["waiting", "waiting:alpha:side-2"]]);
  // A side chat's notice opens that side chat, on the card that asks, not the Bot's main chat.
  assert.deepEqual(sent.map((p) => [p.url, p.thread]), [["/?bot=alpha&thread=side-1&request=r-side-1", "side-1"], ["/?bot=alpha&thread=side-2&request=r-side-2", "side-2"]]);
  bot.notifications = false;
  handler!({ kind: "thread.updated", thread: side("side-1", false) });
  await until(() => sent.length === 3);
  assert.deepEqual(sent.at(-1).kind === "resolved" && sent.at(-1).tag, "waiting:alpha:side-1", "muting the Bot later does not strand its notice");
  // The stream drops; side chat 2 is answered meanwhile; the new snapshot says so.
  handler!({ kind: "snapshot", snapshot: { threads: [side("side-2", false)] } });
  await until(() => sent.length === 4);
  assert.deepEqual([sent.at(-1).kind, sent.at(-1).tag], ["resolved", "waiting:alpha:side-2"]);
  assert.equal(sent.length, 4);
  notifier.stop();
});

test("a device that registers again during a send still gets it, and a late 410 removes only the old record", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const other = { ...subscription, endpoint: "https://push.example/sub/2" };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const delivered: string[] = [];
  let first = true;
  const store = createPushStore({
    file,
    generateKeys: () => keys,
    sender: async (target) => {
      if (target.endpoint === other.endpoint && first) { first = false; await gate; throw new WebPushError("gone", 410, {}, "", target.endpoint); }
      delivered.push(target.endpoint);
    },
  });
  assert.equal((await store.subscribe(other)).ok, true);
  assert.equal((await store.subscribe(subscription)).ok, true);
  const sending = store.send({ title: "Bot", body: "Waiting", tag: "bot", url: "/", bot: "bot" });
  await new Promise((resolve) => setImmediate(resolve));
  // Both devices register again while the first send is still waiting on the push service.
  assert.equal((await store.subscribe(other)).ok, true);
  assert.equal((await store.subscribe(subscription)).ok, true);
  release();
  await sending;
  assert.ok(delivered.includes(subscription.endpoint), "the re-registered device still receives the push");
  assert.equal(await store.devices(), 2, "the fresh registration of the failed endpoint is kept");
});

test("a removed thread that was waiting resolves its notice", async () => {
  let handler: any = null;
  const client = { stream(_tag: string, _payload: unknown, onItem: (event: any) => void) { handler = onItem; return { done: new Promise<void>(() => {}), cancel() {} }; } };
  const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "thread-1", notifications: true, hidden: false };
  const sent: any[] = [];
  const notifier = createPushNotifier({ connect: async () => client as any, bots: async () => [bot as any], send: async (payload) => { sent.push(payload); }, retryMs: 60_000, log: () => {} });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  const side = { id: "side-1", projectId: "project", status: "waiting", pendingRuntimeRequest: { id: "r" }, lineage: { parentThreadId: "thread-1", sideChat: true } };
  handler!({ kind: "snapshot", snapshot: { threads: [side] } });
  // A project-only enrichment snapshot is not the roster and must not forget the waiting thread.
  handler!({ kind: "snapshot", resolvedRepositoryIdentityRoots: {}, snapshot: { projects: [], threads: [] } });
  handler!({ kind: "thread.removed", threadId: "side-1" });
  await until(() => sent.length === 1);
  assert.deepEqual(sent.map((p) => [p.kind, p.tag]), [["resolved", "waiting:alpha:side-1"]]);
  notifier.stop();
});

test("a rotated subscription renews in one step, and never after push was turned off, also across a restart", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const store = createPushStore({ file, generateKeys: () => keys, sender: async () => {} });
  const rotated = { ...subscription, endpoint: "https://push.example/sub/rotated" };
  // Renewal first, then off (the page now holds the rotated endpoint and removes that one).
  assert.equal((await store.subscribe(subscription)).ok, true);
  assert.equal((await store.subscribe(rotated, undefined, subscription.endpoint)).ok, true);
  assert.deepEqual([await store.has(subscription.endpoint), await store.has(rotated.endpoint)], [false, true], "swapped in one step");
  await store.unsubscribe(rotated.endpoint);
  // Off first, then a late renewal of the endpoint that was turned off.
  assert.equal((await store.subscribe(subscription)).ok, true);
  await store.unsubscribe(subscription.endpoint);
  const late = await store.subscribe(rotated, undefined, subscription.endpoint);
  assert.equal(late.ok, false);
  assert.equal("off" in late && late.off, true);
  const restarted = createPushStore({ file, generateKeys: () => keys, sender: async () => {} });
  assert.equal(await restarted.devices(), 0, "still off after a restart");
});

/** A notifier with T3's task subscription, a Bot, and per-routine records from a plain object. */
async function routineNotifier({
  tasks,
  records = {},
  preview,
  bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "main", notifications: true, hidden: false },
}: {
  tasks: any[];
  records?: Record<string, any>;
  preview?: (threadId: string, stamp: string | null) => Promise<PushPreview | null>;
  bot?: any;
}) {
  let shell: (event: any) => void = () => {};
  let taskEvent: (event: any) => void = () => {};
  const sent: any[] = [];
  const notifier = createPushNotifier({
    connect: async () => ({
      stream(tag: string, _payload: unknown, onItem: (event: any) => void) {
        if (tag === "scheduledTasks.subscribe") { taskEvent = onItem; queueMicrotask(() => onItem({ tasks })); }
        else shell = onItem;
        return { done: new Promise<void>(() => {}), cancel() {} };
      },
    }) as any,
    bots: async () => [bot],
    send: async (item) => { sent.push(item); },
    preview,
    routines: { alerts: async (taskId) => records[taskId] ?? null },
    retryMs: 60_000,
    log: () => {},
    now: () => new Date("2026-11-10T10:00:00.000Z"),
  });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const thread = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ id, projectId: "project", status, activityRunStatus: status, pendingRuntimeRequest: null, updatedAt: `2026-11-10T09:59:${status === "running" ? "00" : "30"}.000Z`, lineage: { rootThreadId: id, parentThreadId: null }, ...extra });
  const last = () => { const item = sent.at(-1); sent.length = 0; return item; };
  const finish = async (id: string, status: string, extra: Record<string, unknown> = {}) => {
    shell({ kind: "thread.updated", thread: thread(id, "running", { ...extra, pendingRuntimeRequest: null }) });
    shell({ kind: "thread.updated", thread: thread(id, "running", { ...extra, pendingRuntimeRequest: null }) });
    shell({ kind: "thread.updated", thread: thread(id, status, extra) });
    await settle();
    return last();
  };
  const wait = async (id: string, extra: Record<string, unknown> = {}) => {
    shell({ kind: "thread.updated", thread: thread(id, "running", { ...extra, pendingRuntimeRequest: null }) });
    shell({ kind: "thread.updated", thread: thread(id, "waiting", { ...extra, pendingRuntimeRequest: { id: `request-${id}` } }) });
    await settle();
    return last();
  };
  const answer = async (id: string, extra: Record<string, unknown> = {}) => {
    shell({ kind: "thread.updated", thread: thread(id, "completed", { ...extra, pendingRuntimeRequest: null }) });
    await settle();
    const items = [...sent]; sent.length = 0; return items;
  };
  const snapshot = async (threads: any[]) => { shell({ kind: "snapshot", snapshot: { threads } }); await settle(); };
  const updateTasks = async (next: any[]) => { taskEvent({ tasks: next }); await settle(); };
  return { notifier, finish, wait, answer, snapshot, updateTasks, sent, thread };
}

const routineTasks = [
  { id: "task-chat", title: "Chat check", projectId: "project", threadId: "main", threadMode: "fresh_session" },
  { id: "task-own", title: "Own check", projectId: "project", threadId: "own", threadMode: "continue" },
  { id: "task-new", title: "New check", projectId: "project", threadId: null, threadMode: "new_thread" },
];

test("routines keep yesterday's defaults: the chat speaks, its own and new threads stay silent", async () => {
  const { notifier, finish, wait } = await routineNotifier({
    tasks: routineTasks,
    preview: async (threadId) => ({ role: "assistant", text: "All good", at: "2026-11-10T09:59:30.000Z", ...(threadId === "main" ? { routine: { taskId: "task-chat", runId: "r" } } : {}) }),
  });
  const chat = await finish("main", "completed");
  assert.equal(chat.title, "Alpha · Chat check");
  assert.equal(chat.tag, "routine:task-chat");
  assert.equal(chat.thread, undefined, "a run in the Bot's chat is held back by the Bot's own presence key");
  assert.equal(chat.url, "/?bot=alpha&thread=main");
  assert.equal(chat.body, "All good");
  // Own and new-thread runs were silent before and stay silent without an explicit choice.
  assert.equal(await finish("own", "completed"), undefined);
  assert.equal(await finish("own", "failed"), undefined);
  assert.equal(await wait("own"), undefined);
  assert.equal(await finish("new", "completed"), undefined);
  // A normal thread in the same project stays quiet too.
  assert.equal(await finish("user-thread", "completed"), undefined);
  notifier.stop();
});

test("an opted-in own-thread routine notifies finished, failed and waiting with its own tag and exact link", async () => {
  const preview = async () => ({ role: "assistant", text: "  The report is ready.  ", at: "2026-11-10T09:59:30.000Z", routine: { taskId: "task-own", runId: "run-own" } });
  const { notifier, finish, wait, answer } = await routineNotifier({
    tasks: routineTasks,
    records: { "task-own": { alerts: { finished: true, failed: true, waiting: true } } },
    preview,
  });
  const finished = await finish("own", "completed");
  assert.deepEqual([finished.title, finished.body, finished.tag, finished.kind, finished.thread, finished.bot], ["Alpha · Own check", "The report is ready.", "routine:task-own", "finished", "own", "alpha"]);
  assert.equal(finished.url, "/?bot=alpha&thread=own");
  const failed = await finish("own", "failed");
  assert.deepEqual([failed.title, failed.body, failed.kind, failed.tag], ["Alpha · Own check", "The run failed", "failed", "routine:task-own"]);
  const waiting = await wait("own");
  assert.deepEqual([waiting.title, waiting.body, waiting.kind, waiting.tag], ["Alpha · Own check", "Needs attention", "waiting", "waiting:alpha:own"]);
  assert.match(waiting.url, /^\/\?bot=alpha&thread=own&request=[\w:.-]+$/, "a routine's wait opens on its request card");
  const resolved = await answer("own");
  assert.deepEqual(resolved.map((item) => [item.kind, item.tag]), [["resolved", "waiting:alpha:own"], ["finished", "routine:task-own"]]);
  notifier.stop();
});

test("a routine that ends in (pass) sends no notice, while a status line still reports", async () => {
  let replies: Record<string, string> = { main: "Nothing new in the inbox. (pass)", own: "(PASS)" };
  const { notifier, finish, wait } = await routineNotifier({
    tasks: routineTasks,
    records: { "task-own": { alerts: { finished: true, waiting: true } } },
    preview: async (threadId) => ({
      role: "assistant",
      text: replies[threadId] ?? "",
      at: "2026-11-10T09:59:30.000Z",
      // As thread-meta marks it from the full reply.
      ...(isSilentRoutinePass(replies[threadId] ?? "") ? { pass: true as const } : {}),
      routine: threadId === "main" ? { taskId: "task-chat", runId: "run-chat" } : { taskId: "task-own", runId: "run-own" },
    }),
  });
  assert.equal(await finish("main", "completed"), undefined, "a chat routine's quiet pass is not a notice");
  assert.equal(await finish("own", "completed"), undefined, "an opted-in own-thread quiet pass is not a notice either");
  // A wait is still a request for the user, whatever the last reply said.
  const waiting = await wait("own");
  assert.equal(waiting.kind, "waiting");
  // A status line that merely contains the word is a real report and still speaks.
  replies = { main: "Nightly checks:\n- lint (pass)", own: "" };
  const report = await finish("main", "completed");
  assert.equal(report.body, "Nightly checks:\n- lint (pass)");
  assert.equal(report.kind, "finished");
  notifier.stop();
});

test("a new-thread routine needs T3's scheduledTaskId evidence and never fires for a subagent or workflow step", async () => {
  let next: PushPreview | null = { role: "assistant", text: "Fresh report", at: "2026-11-10T09:59:30.000Z", routine: { taskId: "task-new", runId: "run-7" } };
  const { notifier, finish } = await routineNotifier({
    tasks: routineTasks,
    records: { "task-new": { alerts: { finished: true } } },
    preview: async () => next,
  });
  const fresh = await finish("fresh", "completed");
  assert.deepEqual([fresh.title, fresh.body, fresh.tag, fresh.thread], ["Alpha · New check", "Fresh report", "routine:task-new", "fresh"]);
  // No evidence: a normal thread is not attributed to the routine even when its alert is on.
  next = { role: "assistant", text: "Manual reply", at: "2026-11-10T09:59:30.000Z" };
  assert.equal(await finish("normal", "completed"), undefined);
  // A subagent carries no routine message; the preview's old evidence must not label it either.
  next = { role: "assistant", text: "Subagent reply", at: "2026-11-10T09:59:30.000Z", routine: { taskId: "task-new", runId: "run-8" } };
  assert.equal(await finish("child", "completed", { lineage: { rootThreadId: "own", parentThreadId: "own", relationshipToParent: "subagent" } }), undefined);
  // A T3 workflow step names no parent, but it lives inside its run, never as the routine's result.
  assert.equal(await finish("step", "completed", { lineage: { rootThreadId: "step", parentThreadId: null, relationshipToParent: null, workflowStep: true } }), undefined);
  notifier.stop();
});

test("a main-chat routine can be muted, and a failure can be opted into without touching other runs", async () => {
  const { notifier, finish } = await routineNotifier({
    tasks: routineTasks,
    records: { "task-chat": { alerts: { finished: false, failed: true } } },
    preview: async () => ({ role: "assistant", text: "All good", at: "2026-11-10T09:59:30.000Z", routine: { taskId: "task-chat", runId: "r" } }),
  });
  assert.equal(await finish("main", "completed"), undefined, "finished is off for this routine");
  const failed = await finish("main", "failed");
  assert.deepEqual([failed.title, failed.body, failed.kind], ["Alpha · Chat check", "The run failed", "failed"]);
  // A manual run in the same chat is not that routine: the Bot's own completion still speaks.
  const manual = await routineNotifier({ tasks: routineTasks, preview: async () => ({ role: "assistant", text: "Manual", at: "2026-11-10T09:59:30.000Z" }) });
  const other = await manual.finish("main", "completed");
  assert.deepEqual([other.title, other.body, other.tag], ["Alpha", "Manual", "alpha"]);
  manual.notifier.stop();
  notifier.stop();
});

test("a muted Bot never gets a routine push, but its waiting notice still closes", async () => {
  const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "main", notifications: false, hidden: false };
  const { notifier, wait, answer } = await routineNotifier({
    tasks: routineTasks,
    records: { "task-own": { alerts: { waiting: true } } },
    bot,
    preview: async () => ({ role: "assistant", text: "Waiting reply", at: "2026-11-10T09:59:30.000Z", routine: { taskId: "task-own", runId: "run-own" } }),
  });
  assert.equal(await wait("own"), undefined);
  // The wait began while the Bot was muted; answering still closes anything a previous notice left.
  const resolved = await answer("own");
  assert.deepEqual(resolved.map((item) => [item.kind, item.tag]), [["resolved", "waiting:alpha:own"]]);
  notifier.stop();
});

test("presence can name one conversation, so another thread's notice still arrives", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const delivered: string[] = [];
  const store = createPushStore({ file, generateKeys: () => keys, sender: async (target) => { delivered.push(target.endpoint); } });
  assert.equal((await store.subscribe(subscription)).ok, true);
  assert.equal((await store.presence(subscription.endpoint, "alpha", null, "own")).ok, true);
  // Reading the routine's own thread suppresses its notice there...
  assert.equal((await store.send({ title: "Alpha · Own", body: "Finished", tag: "routine:t", url: "/?bot=alpha&thread=own", bot: "alpha", thread: "own" })).watching, 1);
  // ...but the Bot's chat finishing elsewhere is still delivered.
  assert.equal((await store.send({ title: "Alpha", body: "Finished", tag: "alpha", url: "/?bot=alpha", bot: "alpha" })).sent, 1);
  assert.deepEqual(delivered, [subscription.endpoint]);
  // A malformed conversation id is a refusal, not a silent "looked away".
  assert.equal((await store.presence(subscription.endpoint, "alpha", null, "bad thread")).ok, false);
});


test("a manual turn in a routine's own thread is never a routine result", async () => {
  const { notifier, finish, wait } = await routineNotifier({
    tasks: routineTasks,
    records: { "task-own": { alerts: { finished: true, failed: true, waiting: true } } },
    // The newest run is the user's own turn: T3's projection has no scheduledTaskId on it.
    preview: async () => ({ role: "assistant", text: "Manual reply", at: "2026-11-10T09:59:30.000Z" }),
  });
  assert.equal(await finish("own", "completed"), undefined);
  assert.equal(await finish("own", "failed"), undefined);
  assert.equal(await wait("own"), undefined);
  notifier.stop();
});

test("a new-thread wait recovered from a snapshot closes when answered, without replaying it", async () => {
  const { notifier, snapshot, answer, thread } = await routineNotifier({
    tasks: routineTasks,
    records: { "task-new": { alerts: { waiting: true } } },
    preview: async () => ({ role: "assistant", text: "Waiting reply", at: "2026-11-10T09:59:30.000Z", routine: { taskId: "task-new", runId: "run-new" } }),
  });
  await snapshot([thread("run-new", "waiting", { pendingRuntimeRequest: { id: "approval" } })]);
  const resolved = await answer("run-new");
  assert.deepEqual(resolved.map((item) => [item.kind, item.tag]), [["resolved", "waiting:alpha:run-new"]]);
  notifier.stop();
});

test("the task stream reconnects and forgets its routines when it ends", async () => {
  let shell: (event: any) => void = () => {};
  let endTask: (() => void) | null = null;
  let taskSubscriptions = 0, shellSubscriptions = 0, connects = 0;
  const task = { id: "task-own", title: "Own check", projectId: "project", threadId: "own", threadMode: "continue" };
  const client = {
    stream(tag: string, _payload: unknown, onItem: (event: any) => void) {
      if (tag === "scheduledTasks.subscribe") {
        taskSubscriptions += 1;
        queueMicrotask(() => onItem({ tasks: [task] }));
        return { done: new Promise<void>((resolve) => { endTask = resolve; }), cancel() {} };
      }
      shellSubscriptions += 1; shell = onItem;
      return { done: new Promise<void>(() => {}), cancel() {} };
    },
  };
  const sent: any[] = [];
  const notifier = createPushNotifier({
    connect: async () => { connects += 1; return client as any; },
    bots: async () => [{ slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "main", notifications: true, hidden: false } as any],
    send: async (payload) => { sent.push(payload); },
    preview: async () => ({ role: "assistant", text: "Report", at: "2026-11-10T09:59:30.000Z", routine: { taskId: "task-own", runId: "run" } }),
    routines: { alerts: async () => ({ alerts: { finished: true } }) },
    retryMs: 10,
    log: () => {},
  });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([taskSubscriptions, shellSubscriptions], [1, 1]);
  endTask!();
  await new Promise((resolve) => setTimeout(resolve, 5));
  // Before the next task snapshot, an old map must not attribute a manual completion.
  const event = (status: string) => ({ kind: "thread.updated", thread: { id: "own", projectId: "project", status, activityRunStatus: status, pendingRuntimeRequest: null, updatedAt: "2026-11-10T09:59:30.000Z", lineage: { rootThreadId: "own", parentThreadId: null } } });
  shell(event("running"));
  shell(event("completed"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, [], "the ended task stream must not leave a stale attribution map");
  for (let i = 0; i < 200 && (taskSubscriptions < 2 || shellSubscriptions < 2); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(connects >= 2 && taskSubscriptions >= 2 && shellSubscriptions >= 2, `expected a reconnect, got ${connects}/${taskSubscriptions}/${shellSubscriptions}`);
  notifier.stop();
});


test("an opted-in dispatch failure comes from the task snapshot, without inventing a conversation", async () => {
  const base = { ...routineTasks.find((task) => task.id === "task-new")!, lastRunAt: "2026-11-10T09:00:00.000Z", lastRunStatus: "succeeded" };
  const { notifier, updateTasks, sent } = await routineNotifier({
    tasks: [base],
    records: { "task-new": { alerts: { failed: true } } },
  });
  await updateTasks([{ ...base, lastRunAt: "2026-11-10T10:00:00.000Z", lastRunStatus: "failed" }]);
  assert.equal(sent.length, 1);
  const push = sent[0];
  assert.deepEqual([push.title, push.body, push.tag, push.kind], ["Alpha · New check", "The run could not be dispatched.", "routine:task-new", "failed"]);
  assert.equal(push.thread, undefined, "a dispatch that never started a thread must not link one");
  assert.equal(push.url, "/?bot=alpha");
  // A first snapshot with an already-failed task is history, not a fresh event.
  const seeded = await routineNotifier({ tasks: [{ ...base, lastRunStatus: "failed" }], records: { "task-new": { alerts: { failed: true } } } });
  assert.deepEqual(seeded.sent, []);
  seeded.notifier.stop();
  notifier.stop();
});

test("a dispatch failure stays quiet without the per-routine opt-in or an owner", async () => {
  const base = { ...routineTasks.find((task) => task.id === "task-new")!, lastRunAt: "2026-11-10T09:00:00.000Z", lastRunStatus: "succeeded" };
  const off = await routineNotifier({ tasks: [base], records: {} });
  await off.updateTasks([{ ...base, lastRunAt: "2026-11-10T10:00:00.000Z", lastRunStatus: "failed" }]);
  assert.deepEqual(off.sent, []);
  off.notifier.stop();
  const adopted = { slug: "alpha", name: "Alpha", projectId: "user-repo", mainThreadId: "main", notifications: true, hidden: false, adopted: true };
  const noOwner = await routineNotifier({ tasks: [{ ...base, projectId: "user-repo" }], records: { "task-new": { alerts: { failed: true } } }, bot: adopted });
  await noOwner.updateTasks([{ ...base, projectId: "user-repo", lastRunAt: "2026-11-10T10:00:00.000Z", lastRunStatus: "failed" }]);
  assert.deepEqual(noOwner.sent, [], "an adopted project with one Bot is not ownership");
  noOwner.notifier.stop();
});

test("a run that ends on a T3 move or feedback card pushes as waiting, on that card", async () => {
  let next: PushPreview | null = null;
  const { notifier, finish } = await notifierWith(async () => next);
  const run = { latestRunStartedAt: "2026-11-10T09:59:00.000Z" };
  next = { role: "assistant", text: "Shall I move?", at: "2026-11-10T09:59:30.000Z", pendingCard: { id: "handoff-1", type: "handoff_request" } };
  assert.deepEqual(await finish("main", "completed", run), ["Waiting for you"]);
  // A failed run says it failed, whatever card it left.
  next = { role: "assistant", text: "Shall I move?", at: "2026-11-10T09:59:30.000Z", pendingCard: { id: "handoff-1", type: "handoff_request" } };
  assert.notDeepEqual(await finish("main", "failed", run), ["Waiting for you"]);
  next = { role: "assistant", text: "Done.", at: "2026-11-10T09:59:30.000Z" };
  assert.deepEqual(await finish("main", "completed", run), ["Done."]);
  // A side chat that ends on a card speaks; one that just finishes stays quiet.
  const side = { ...run, lineage: { rootThreadId: "main", parentThreadId: "main", sideChat: true } };
  next = { role: "assistant", text: "Report?", at: "2026-11-10T09:59:30.000Z", pendingCard: { id: "feedback-1", type: "feedback_request" } };
  assert.deepEqual(await finish("side", "completed", side), ["A side chat is waiting for you"]);
  next = { role: "assistant", text: "Done.", at: "2026-11-10T09:59:30.000Z" };
  assert.deepEqual(await finish("side", "completed", side), []);
  notifier.stop();
});

test("a routine with only its waiting alert on still hears about a run that ended on a card", async () => {
  const { notifier, finish } = await routineNotifier({
    tasks: routineTasks,
    records: { "task-own": { alerts: { waiting: true } } },
    preview: async () => ({ role: "assistant", text: "Shall I move?", at: "2026-11-10T09:59:30.000Z", routine: { taskId: "task-own", runId: "run-own" }, pendingCard: { id: "handoff-1", type: "handoff_request" } }),
  });
  const waiting = await finish("own", "completed");
  assert.deepEqual([waiting?.title, waiting?.kind, waiting?.tag], ["Alpha · Own check", "waiting", "waiting:alpha:own"]);
  notifier.stop();
});

test("long routine runs past the projection message window preserve routine attribution, (pass) suppression, and failure alerts", async () => {
  const colonTask = "scheduled-task:command:mcp:550e8400-e29b-41d4-a716-446655440000:schedule-task:nightly";
  const tasks = [
    { id: colonTask, title: "Nightly sweep", projectId: "project", threadId: "main", threadMode: "fresh_session" },
  ];
  let projection: Parameters<typeof latestPreview>[0] = null;
  const { notifier, finish } = await routineNotifier({
    tasks,
    records: { [colonTask]: { alerts: { finished: true, failed: true } } },
    preview: async () => latestPreview(projection),
  });

  // 1. Long run (>75 items) whose triggering message dropped out of projection.messages still tags the routine push.
  projection = {
    turnItems: [{ ordinal: 120, type: "assistant_message", text: "Found 2 items.", completedAt: "2026-11-10T09:59:30.000Z" }],
    messages: [],
    runs: [{ id: "run-1", userMessageId: `scheduled-task-message:${colonTask}:1733800000000:scheduled`, requestedAt: "2026-11-10T09:59:00.000Z" }],
  };
  const finished = await finish("main", "completed");
  assert.deepEqual([finished?.title, finished?.body, finished?.tag], ["Alpha · Nightly sweep", "Found 2 items.", `routine:${colonTask}`]);

  // 2. Long run ending in (pass) stays suppressed instead of falling back to the Bot's plain push.
  projection = {
    turnItems: [{ ordinal: 125, type: "assistant_message", text: "All quiet.\n(pass)", completedAt: "2026-11-10T09:59:30.000Z" }],
    messages: [],
    runs: [{ id: "run-2", userMessageId: `scheduled-task-message:${colonTask}:1733800000000:manual`, requestedAt: "2026-11-10T09:59:00.000Z" }],
  };
  assert.equal(await finish("main", "completed"), undefined, "a long (pass) run must not fall back to the Bot's plain push");

  // 3. Long failed run still fires the routine's failed alert.
  projection = {
    turnItems: [{ ordinal: 130, type: "assistant_message", text: "Working...", completedAt: "2026-11-10T09:59:20.000Z" }],
    messages: [],
    runs: [{ id: "run-3", userMessageId: `scheduled-task-message:${colonTask}:webhook:delivery:relay:abc-123`, requestedAt: "2026-11-10T09:59:00.000Z" }],
  };
  const failed = await finish("main", "failed");
  assert.deepEqual([failed?.title, failed?.body, failed?.kind, failed?.tag], ["Alpha · Nightly sweep", "The run failed", "failed", `routine:${colonTask}`]);

  notifier.stop();
});

test("a T3 restart: the shell stream resubscribes once at a time, backs off, logs one line each way, and resolves what was answered in the gap", async () => {
  const logs: string[] = [];
  let failing = 0;
  let subscriptions = 0, live = 0, mostLive = 0;
  let handler: ((event: any) => void) | null = null;
  let end: ((error?: Error) => void) | null = null;
  const refused = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3773"), { code: "ECONNREFUSED" }) });
  const streams = {
    subscribeShell(onItem: (event: any) => void) {
      subscriptions += 1;
      if (failing > 0) { failing -= 1; return { done: Promise.reject(refused()), cancel() {} }; }
      live += 1; mostLive = Math.max(mostLive, live);
      let cancelled = false;
      handler = onItem;
      const done = new Promise<void>((resolve, reject) => { end = (error) => (error ? reject(error) : resolve()); });
      return { done, cancel() { if (!cancelled) { cancelled = true; live -= 1; } } };
    },
    subscribeTasks() { throw new Error("no routines in this test"); },
  };
  const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "thread-1", notifications: true, hidden: false };
  const sent: any[] = [];
  const notifier = createPushNotifier({
    connect: async () => { throw new Error("streams are shared"); }, streams: streams as any,
    bots: async () => [bot as any], send: async (payload) => { sent.push(payload); }, retryMs: 5, maxRetryMs: 20, log: (line) => logs.push(line),
  });
  void notifier.start();
  await until(() => handler !== null);
  const main = (pending: boolean) => ({ id: "thread-1", projectId: "project", status: pending ? "waiting" : "running", pendingRuntimeRequest: pending ? { id: "r-1" } : null, lineage: { parentThreadId: null } });
  handler!({ kind: "snapshot", snapshot: { threads: [main(false)] } });
  handler!({ kind: "thread.updated", thread: main(true) });
  await until(() => sent.length === 1);
  assert.equal(sent[0].kind, "waiting");

  // T3 restarts: the stream drops and the next six subscriptions are refused while it starts again.
  failing = 6;
  const before = subscriptions;
  handler = null;
  end!(new Error("socket closed 1006 "));
  await until(() => handler !== null);
  assert.equal(subscriptions - before, 7, "six refused tries, then one that works");
  assert.equal(mostLive, 1, "never two live subscriptions: the old one is cancelled before the next");
  assert.equal(live, 1);
  // The request was answered during the gap: the new snapshot closes its notice.
  handler!({ kind: "snapshot", snapshot: { threads: [main(false)] } });
  await until(() => sent.length === 2);
  assert.deepEqual([sent[1].kind, sent[1].tag], ["resolved", "waiting:alpha:thread-1"]);
  // One line when it went away, one when it came back: not one per retry.
  const t3Lines = logs.filter((line) => line.includes("T3"));
  assert.equal(t3Lines.length, 2, t3Lines.join("\n"));
  assert.match(t3Lines[0]!, /push: T3 shell stream ended: socket closed/);
  assert.match(t3Lines[1]!, /push: T3 streams back after 6 failed reconnects/);
  notifier.stop();
  assert.equal(live, 0);
});

test("a live second pending request while already waiting sends a renotified waiting push without duplicate spam or premature resolve", async () => {
  let handler: ((event: any) => void) | null = null;
  const client = {
    stream(_tag: string, _payload: unknown, onItem: (event: any) => void) {
      handler = onItem;
      return { done: new Promise<void>(() => {}), cancel() {} };
    },
  };
  const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "thread-1", notifications: true, hidden: false };
  const sent: any[] = [];
  const notifier = createPushNotifier({
    connect: async () => client as any,
    bots: async () => [bot as any],
    send: async (payload) => { sent.push(payload); },
    retryMs: 60_000,
    log: () => {},
  });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  const thread = (extra: Record<string, unknown> = {}) => ({
    id: "thread-1", projectId: "project", status: "waiting", activityRunStatus: "waiting",
    pendingRuntimeRequest: null, updatedAt: "2026-11-10T10:00:00.000Z", lineage: { parentThreadId: null }, ...extra,
  });

  // Seed initial idle state.
  handler!({ kind: "snapshot", snapshot: { threads: [thread({ status: "running", activityRunStatus: "running" })] } });

  // 1. First pending request A arrives.
  handler!({ kind: "thread.updated", thread: thread({ pendingRuntimeRequest: { id: "req-a" } }) });
  await until(() => sent.length === 1);
  assert.equal(sent[0].kind, "waiting");
  assert.equal(sent[0].url, "/?bot=alpha&thread=thread-1&request=req-a");
  assert.equal(sent[0].renotify, undefined);

  // 2. Unrelated update with same request A does not spam.
  handler!({ kind: "thread.updated", thread: thread({ pendingRuntimeRequest: { id: "req-a" }, updatedAt: "2026-11-10T10:00:10.000Z" }) });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sent.length, 1);

  // 3. Live A -> B transition sends a fresh waiting push with renotify: true (and no spurious resolved push).
  handler!({ kind: "thread.updated", thread: thread({ pendingRuntimeRequest: { id: "req-b" }, updatedAt: "2026-11-10T10:00:20.000Z" }) });
  await until(() => sent.length === 2);
  assert.equal(sent[1].kind, "waiting");
  assert.equal(sent[1].tag, "waiting:alpha:thread-1");
  assert.equal(sent[1].url, "/?bot=alpha&thread=thread-1&request=req-b");
  assert.equal(sent[1].renotify, true);

  // 4. Answering B while already-announced A remains pending does not falsely re-announce A or resolve.
  handler!({ kind: "thread.updated", thread: thread({ pendingRuntimeRequest: { id: "req-a" }, updatedAt: "2026-11-10T10:00:30.000Z" }) });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sent.length, 2);

  // 5. Answering A clears the thread's waiting notice with a single resolved push.
  handler!({ kind: "thread.updated", thread: thread({ status: "running", activityRunStatus: "running", pendingRuntimeRequest: null, updatedAt: "2026-11-10T10:00:40.000Z" }) });
  await until(() => sent.length === 3);
  assert.equal(sent[2].kind, "resolved");
  assert.equal(sent[2].tag, "waiting:alpha:thread-1");

  notifier.stop();
});

test("pendingQuestionRequestIds and pendingRequestCount transitions notify for newly arrived questions without automatic tool-call spam", async () => {
  let handler: ((event: any) => void) | null = null;
  const client = {
    stream(_tag: string, _payload: unknown, onItem: (event: any) => void) {
      handler = onItem;
      return { done: new Promise<void>(() => {}), cancel() {} };
    },
  };
  const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "thread-1", notifications: true, hidden: false };
  const sent: any[] = [];
  let previewProjection: Parameters<typeof latestPreview>[0] = null;
  const notifier = createPushNotifier({
    connect: async () => client as any,
    bots: async () => [bot as any],
    send: async (payload) => { sent.push(payload); },
    preview: async () => latestPreview(previewProjection),
    retryMs: 60_000,
    log: () => {},
  });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  const thread = (extra: Record<string, unknown> = {}) => ({
    id: "thread-1", projectId: "project", status: "running", activityRunStatus: "running",
    pendingRuntimeRequest: null, updatedAt: "2026-11-10T10:00:00.000Z", lineage: { parentThreadId: null }, ...extra,
  });

  // Seed thread already waiting on q-1 at startup (no notification).
  handler!({ kind: "snapshot", snapshot: { threads: [thread({ pendingRuntimeRequest: { id: "q-1" }, pendingQuestionRequestIds: ["q-1"], pendingRequestCount: 1 })] } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sent.length, 0);

  // 1. A second question q-2 arrives in pendingQuestionRequestIds while pendingRuntimeRequest stays q-1.
  handler!({ kind: "thread.updated", thread: thread({ pendingRuntimeRequest: { id: "q-1" }, pendingQuestionRequestIds: ["q-1", "q-2"], pendingRequestCount: 2, updatedAt: "2026-11-10T10:00:10.000Z" }) });
  await until(() => sent.length === 1);
  assert.equal(sent[0].kind, "waiting");
  assert.equal(sent[0].url, "/?bot=alpha&thread=thread-1&request=q-2");
  assert.equal(sent[0].renotify, true);

  // 2. An automatic dynamic_tool_call bumps pendingRequestCount 2 -> 3 while projection only has q-1 & q-2 -> no spam.
  previewProjection = {
    turnItems: [{ ordinal: 1, type: "assistant_message", text: "Working" }],
    runtimeRequests: [
      { id: "q-1", kind: "user_input", status: "pending", responseCapability: { type: "message" } },
      { id: "q-2", kind: "user_input", status: "pending", responseCapability: { type: "message" } },
      { id: "tool-1", kind: "dynamic_tool_call", status: "pending" },
      { id: "dead-1", kind: "user_input", status: "pending", responseCapability: { type: "not_resumable" } },
    ],
  };
  handler!({ kind: "thread.updated", thread: thread({ pendingRuntimeRequest: { id: "q-1" }, pendingQuestionRequestIds: ["q-1", "q-2"], pendingRequestCount: 3, updatedAt: "2026-11-10T10:00:20.000Z" }) });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(sent.length, 1, "automatic dynamic_tool_call does not trigger a waiting push");

  // 3. A genuine third user-facing request q-3 bumps pendingRequestCount 3 -> 4 (detected via preview pendingRequestIds).
  previewProjection = {
    turnItems: [{ ordinal: 1, type: "assistant_message", text: "Working" }],
    runtimeRequests: [
      { id: "q-1", kind: "user_input", status: "pending", responseCapability: { type: "message" } },
      { id: "q-2", kind: "user_input", status: "pending", responseCapability: { type: "message" } },
      { id: "q-3", kind: "user_input", status: "pending", responseCapability: { type: "message" } },
    ],
  };
  handler!({ kind: "thread.updated", thread: thread({ pendingRuntimeRequest: { id: "q-1" }, pendingQuestionRequestIds: ["q-1", "q-2"], pendingRequestCount: 4, updatedAt: "2026-11-10T10:00:30.000Z" }) });
  await until(() => sent.length === 2);
  assert.equal(sent[1].kind, "waiting");
  assert.equal(sent[1].url, "/?bot=alpha&thread=thread-1&request=q-3");
  assert.equal(sent[1].renotify, true);

  // 4. Answering q-1 while q-2 and q-3 remain does not resolve or re-announce.
  handler!({ kind: "thread.updated", thread: thread({ pendingRuntimeRequest: { id: "q-2" }, pendingQuestionRequestIds: ["q-2", "q-3"], pendingRequestCount: 2, updatedAt: "2026-11-10T10:00:40.000Z" }) });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sent.length, 2);

  // 5. Answering all remaining questions resolves once.
  handler!({ kind: "thread.updated", thread: thread({ pendingRuntimeRequest: null, pendingQuestionRequestIds: [], pendingRequestCount: 0, updatedAt: "2026-11-10T10:00:50.000Z" }) });
  await until(() => sent.length === 3);
  assert.equal(sent[2].kind, "resolved");
  assert.equal(sent[2].tag, "waiting:alpha:thread-1");
  assert.equal(typeof sent[2].timestamp, "number");

  notifier.stop();
});

test("gateway seeds multi-request startup waits, detects live-only questions via preview, skips stale reads after resolve, and avoids premature resolve", async () => {
  let handler: ((event: any) => void) | null = null;
  const client = {
    stream(_tag: string, _payload: unknown, onItem: (event: any) => void) {
      handler = onItem;
      return { done: new Promise<void>(() => {}), cancel() {} };
    },
  };
  const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "thread-1", notifications: true, hidden: false };
  const sent: any[] = [];
  let previewProjection: Parameters<typeof latestPreview>[0] = null;
  let releasePreview: (() => void) | null = null;
  const notifier = createPushNotifier({
    connect: async () => client as any,
    bots: async () => [bot as any],
    send: async (payload) => { sent.push(payload); },
    preview: async () => {
      if (releasePreview) await new Promise<void>((resolve) => { const done = releasePreview!; releasePreview = null; done(); resolve(); });
      return latestPreview(previewProjection);
    },
    retryMs: 60_000,
    log: () => {},
  });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  const thread = (extra: Record<string, unknown> = {}) => ({
    id: "thread-1", projectId: "project", status: "running", activityRunStatus: "running",
    pendingRuntimeRequest: null, updatedAt: "2026-11-10T10:00:00.000Z", lineage: { parentThreadId: null }, ...extra,
  });

  // Startup has primary q-1 with pendingRequestCount: 2 (q-1 and q-2 already waiting, even with no message items in projection).
  previewProjection = {
    turnItems: [],
    runtimeRequests: [
      { id: "q-1", kind: "user_input", status: "pending", responseCapability: { type: "message" } },
      { id: "q-2", kind: "user_input", status: "pending", responseCapability: { type: "message" } },
    ],
  };
  assert.deepEqual(latestPreview(previewProjection)?.pendingRequestIds, ["q-1", "q-2"], "preview preserves pendingRequestIds without transcript rows");
  handler!({ kind: "snapshot", snapshot: { threads: [thread({ pendingRuntimeRequest: { id: "q-1" }, pendingRequestCount: 2 })] } });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(sent.length, 0);

  // Automatic tool call bumps count 2 -> 3: old q-2 was seeded at startup and must NOT replay!
  handler!({ kind: "thread.updated", thread: thread({ pendingRuntimeRequest: { id: "q-1" }, pendingRequestCount: 3, updatedAt: "2026-11-10T10:00:10.000Z" }) });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(sent.length, 0, "startup-seeded q-2 is not replayed on later count bump");

  // Live-only q-3 arrives while shell keeps primary q-1 and same count, bumping updatedAt -> discovered via preview!
  previewProjection = {
    turnItems: [],
    runtimeRequests: [
      { id: "q-1", kind: "user_input", status: "pending", responseCapability: { type: "message" } },
      { id: "q-2", kind: "user_input", status: "pending", responseCapability: { type: "message" } },
      { id: "q-3", kind: "user_input", status: "pending", responseCapability: { type: "message" } },
    ],
  };
  handler!({ kind: "thread.updated", thread: thread({ pendingRuntimeRequest: { id: "q-1" }, pendingRequestCount: 3, updatedAt: "2026-11-10T10:00:20.000Z" }) });
  await until(() => sent.length === 1);
  assert.equal(sent[0].kind, "waiting");
  assert.equal(sent[0].url, "/?bot=alpha&thread=thread-1&request=q-3");
  assert.equal(sent[0].renotify, true);

  // Clearing primary while pendingRequestCount: 1 remains reconciles with preview and does NOT prematurely resolve.
  previewProjection = {
    turnItems: [],
    runtimeRequests: [{ id: "q-3", kind: "user_input", status: "pending", responseCapability: { type: "message" } }],
  };
  handler!({ kind: "thread.updated", thread: thread({ pendingRuntimeRequest: null, pendingRequestCount: 1, updatedAt: "2026-11-10T10:00:30.000Z" }) });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(sent.length, 1, "does not prematurely resolve while q-3 still waits");

  // Once count drops to 0 after primary was already cleared, the tracked projection wait resolves cleanly.
  handler!({ kind: "thread.updated", thread: thread({ pendingRuntimeRequest: null, pendingRequestCount: 0, updatedAt: "2026-11-10T10:00:35.000Z" }) });
  await until(() => sent.length === 2);
  assert.equal(sent[1].kind, "resolved");
  assert.ok(typeof sent[1].sentAt === "number" && typeof sent[0].sentAt === "number" && sent[1].sentAt > sent[0].sentAt, "resolved carries a strictly newer monotonic sentAt than the waiting push");

  // Non-user-facing dynamic_tool_call in pendingRuntimeRequests does not notify.
  handler!({ kind: "thread.updated", thread: thread({ pendingRuntimeRequest: { id: "q-3" }, pendingRuntimeRequests: [{ id: "q-3", kind: "user_input" }, { id: "tool-1", kind: "dynamic_tool_call" }], updatedAt: "2026-11-10T10:00:40.000Z" }) });
  await until(() => sent.length === 3);
  assert.equal(sent[2].url, "/?bot=alpha&thread=thread-1&request=q-3");
  // Updating with only tool-1 added does not re-notify.
  handler!({ kind: "thread.updated", thread: thread({ pendingRuntimeRequest: { id: "q-3" }, pendingRuntimeRequests: [{ id: "q-3", kind: "user_input" }, { id: "tool-2", kind: "dynamic_tool_call" }], updatedAt: "2026-11-10T10:00:45.000Z" }) });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(sent.length, 3);

  // Removing a thread whose wait survives via projection tracking (after primary cleared) still resolves its push.
  previewProjection = {
    turnItems: [],
    runtimeRequests: [{ id: "q-3", kind: "user_input", status: "pending", responseCapability: { type: "message" } }],
  };
  handler!({ kind: "thread.updated", thread: thread({ pendingRuntimeRequest: null, pendingRequestCount: 1, updatedAt: "2026-11-10T10:00:50.000Z" }) });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(sent.length, 3);
  handler!({ kind: "thread.removed", threadId: "thread-1" });
  await until(() => sent.length === 4);
  assert.equal(sent[3].kind, "resolved");

  notifier.stop();
});

/** A notifier on one Bot's thread. `read` answers the projection reads; `emit` is T3's shell stream. */
async function pushRig(t: { after(fn: () => void): void }, read: () => Promise<PushPreview | null>, hold: (kind: string) => Promise<void> | undefined = () => undefined) {
  let emit!: (event: any) => void;
  const client = { stream(_tag: string, _payload: unknown, onItem: (event: any) => void) { emit = onItem; return { done: new Promise<void>(() => {}), cancel() {} }; } };
  const sent: string[] = [];
  const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "thread-1", notifications: true, hidden: false };
  const notifier = createPushNotifier({ connect: async () => client as any, bots: async () => [bot as any], send: async (payload) => { sent.push(payload.kind ?? ""); await hold(payload.kind ?? ""); }, preview: read, retryMs: 60_000, log: () => {} });
  void notifier.start();
  t.after(() => notifier.stop());
  const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
  await settle();
  let updates = 0;
  const thread = (extra: Record<string, unknown> = {}) => ({
    id: "thread-1", projectId: "project", status: "running", activityRunStatus: "running", pendingRuntimeRequest: null, pendingRequestCount: 0,
    lineage: { parentThreadId: null }, latestRunStartedAt: "2026-12-25T09:59:00.000Z", updatedAt: new Date(Date.UTC(2026, 11, 25, 10, 0, updates++)).toISOString(), ...extra,
  });
  return {
    sent, settle, bot,
    open: (extra: Record<string, unknown>) => emit({ kind: "snapshot", snapshot: { threads: [thread(extra)] } }),
    update: (extra: Record<string, unknown>) => emit({ kind: "thread.updated", thread: thread(extra) }),
  };
}
const projected = (pendingRequestIds: string[]): PushPreview => ({ role: "assistant", text: "All done", at: "2026-12-25T10:30:00.000Z", pendingRequestIds } as PushPreview);

test("a question answered while its thread was being read is not announced as waiting", async (t) => {
  let finishRead!: () => void;
  const reading = new Promise<void>((resolve) => { finishRead = resolve; });
  const push = await pushRig(t, async () => { await reading; return projected(["q-2"]); });
  push.open({ pendingRuntimeRequest: { id: "q-1", kind: "user_input" }, pendingRequestCount: 2 });
  push.update({ pendingRequestCount: 1 }); // q-1 answered; the read that would find q-2 starts
  await push.settle();
  push.update({ pendingRequestCount: 0 }); // q-2 answered before that read returns
  finishRead();
  await push.settle();
  assert.deepEqual(push.sent, ["resolved"]);
  push.update({});
  await push.settle();
  assert.deepEqual(push.sent, ["resolved"], "and the answered question is not tracked again");
});

test("an answered request without an id still closes its notice when the thread moves on mid-read", async (t) => {
  let finishRead!: () => void;
  const reading = new Promise<void>((resolve) => { finishRead = resolve; });
  const push = await pushRig(t, async () => { await reading; return projected([]); });
  push.open({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { kind: "user_input" }, pendingRequestCount: 2 });
  push.update({ pendingRequestCount: 1 });
  await push.settle();
  push.update({ pendingRequestCount: 0 });
  finishRead();
  await push.settle();
  assert.deepEqual(push.sent, ["resolved"]);
});

test("a run that ends as its question is answered is announced though T3 still counts a request", async (t) => {
  const waiting = { status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "q-1", kind: "user_input" }, pendingRequestCount: 2 };
  const completed = { status: "completed", activityRunStatus: "completed", pendingRequestCount: 1 };
  const answered = await pushRig(t, async () => projected([]));
  answered.open(waiting);
  answered.update(completed);
  await answered.settle();
  assert.deepEqual(answered.sent, ["resolved", "finished"]);

  const asking = await pushRig(t, async () => projected(["q-2"]));
  asking.open(waiting);
  asking.update(completed);
  await asking.settle();
  assert.deepEqual(asking.sent, ["waiting"], "a question still open is what matters, not the finished run");

  const unread = await pushRig(t, async () => null);
  unread.open(waiting);
  unread.update(completed);
  await unread.settle();
  assert.deepEqual(unread.sent, [], "a failed read can't tell, so nothing is claimed");
});

test("the finished notice comes after a resolve queued while the thread was being read", async (t) => {
  let finishRead!: () => void;
  const reading = new Promise<void>((resolve) => { finishRead = resolve; });
  const push = await pushRig(t, async () => { await reading; return projected([]); });
  push.open({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "q-1", kind: "user_input" }, pendingRequestCount: 2 });
  push.update({ status: "completed", activityRunStatus: "completed", pendingRequestCount: 1 });
  await push.settle();
  push.update({ status: "completed", activityRunStatus: "completed", pendingRequestCount: 0 });
  finishRead();
  await push.settle();
  assert.deepEqual(push.sent, ["resolved", "finished"]);
});

test("answering all requests while the waiting push is still in flight emits only one resolved push", async (t) => {
  let emit!: (event: any) => void;
  const client = { stream(_tag: string, _payload: unknown, onItem: (event: any) => void) { emit = onItem; return { done: new Promise<void>(() => {}), cancel() {} }; } };
  const sent: string[] = [];
  let releaseWaiting!: () => void;
  const waitingInFlight = new Promise<void>((resolve) => { releaseWaiting = resolve; });
  const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "thread-1", notifications: true, hidden: false };
  const notifier = createPushNotifier({
    connect: async () => client as any,
    bots: async () => [bot as any],
    send: async (payload) => {
      sent.push(payload.kind ?? "");
      if (payload.kind === "waiting") await waitingInFlight;
    },
    preview: async () => projected([]),
    retryMs: 60_000,
    log: () => {},
  });
  void notifier.start();
  t.after(() => notifier.stop());
  const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
  await settle();
  let updates = 0;
  const thread = (extra: Record<string, unknown> = {}) => ({
    id: "thread-1", projectId: "project", status: "running", activityRunStatus: "running", pendingRuntimeRequest: null, pendingRequestCount: 0,
    lineage: { parentThreadId: null }, latestRunStartedAt: "2026-12-25T09:59:00.000Z", updatedAt: new Date(Date.UTC(2026, 11, 25, 10, 0, updates++)).toISOString(), ...extra,
  });
  emit({ kind: "snapshot", snapshot: { threads: [thread()] } });
  emit({ kind: "thread.updated", thread: thread({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "q-1", kind: "user_input" }, pendingRequestCount: 2 }) });
  await until(() => sent.length === 1);
  // Both remaining questions are answered before the HTTP waiting push finishes.
  emit({ kind: "thread.updated", thread: thread({ pendingRequestCount: 1 }) });
  emit({ kind: "thread.updated", thread: thread({ pendingRequestCount: 0 }) });
  releaseWaiting();
  await settle();
  assert.deepEqual(sent, ["waiting", "resolved"]);
});

test("an answered question closes its notice though an earlier read had already found nothing open", async (t) => {
  const waiting = { status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "q-1", kind: "user_input" }, pendingRequestCount: 1 };
  const completed = { status: "completed", activityRunStatus: "completed" };
  for (const second of [projected([]), null]) {
    const reads: Array<(value: PushPreview | null) => void> = [];
    const push = await pushRig(t, () => new Promise((resolve) => { reads.push(resolve); }));
    push.open(waiting);
    push.update(waiting); // still waiting: the first read starts
    await until(() => reads.length === 1);
    push.update({ ...completed, pendingRequestCount: 1 });
    reads[0](projected([]));
    await until(() => reads.length === 2);
    if (!second) { reads[1](null); await push.settle(); }
    push.update({ ...completed, pendingRequestCount: 0 });
    reads[1](second);
    await until(() => push.sent.includes("resolved"));
    reads[2]?.(projected([]));
    await push.settle();
    assert.equal(push.sent.filter((kind) => kind === "resolved").length, 1);
  }
});

test("two updates that both report the answered run close its notice once", async (t) => {
  let finishRead!: () => void;
  const reading = new Promise<void>((resolve) => { finishRead = resolve; });
  const push = await pushRig(t, async () => { await reading; return projected([]); });
  const completed = { status: "completed", activityRunStatus: "completed", pendingRequestCount: 1 };
  push.open({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "q-1", kind: "user_input" }, pendingRequestCount: 2 });
  push.update(completed);
  push.update(completed);
  finishRead();
  await push.settle();
  assert.deepEqual(push.sent, ["resolved", "finished"]);
  // The next question is a new notice, with a close of its own.
  push.update({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "q-2", kind: "user_input" }, pendingRequestCount: 1 });
  push.update({});
  await push.settle();
  assert.deepEqual(push.sent, ["resolved", "finished", "waiting", "resolved"]);
});

test("a finished run is not announced over a question asked while its notice was closing", async (t) => {
  let closed!: () => void;
  const closing = new Promise<void>((resolve) => { closed = resolve; });
  const push = await pushRig(t, async () => projected([]), (kind) => kind === "resolved" ? closing : undefined);
  push.open({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "q-1", kind: "user_input" }, pendingRequestCount: 2 });
  push.update({ status: "completed", activityRunStatus: "completed", pendingRequestCount: 1 });
  await until(() => push.sent.length === 1);
  push.update({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "q-2", kind: "user_input" }, pendingRequestCount: 1 });
  closed();
  await push.settle();
  assert.deepEqual(push.sent, ["resolved", "waiting"]);
});

test("a finished run that ends on a card keeps its notice when another update arrived during the read", async (t) => {
  const completed = { status: "completed", activityRunStatus: "completed" };
  for (const pendingRequestCount of [0, 1]) {
    let finishRead!: () => void;
    const reading = new Promise<void>((resolve) => { finishRead = resolve; });
    const push = await pushRig(t, async () => { await reading; return { ...projected([]), pendingCard: { id: "card-1", type: "feedback" } } as PushPreview; });
    push.open({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "q-1", kind: "user_input" }, pendingRequestCount: 2 });
    push.update({ ...completed, pendingRequestCount: 1 });
    await push.settle();
    push.update({ ...completed, pendingRequestCount });
    finishRead();
    await push.settle();
    assert.deepEqual(push.sent, ["resolved", "waiting"]);
  }
});

test("a question that was never announced sends no second close", async (t) => {
  const push = await pushRig(t, async () => projected([]));
  const waiting = (id: string) => ({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id, kind: "user_input" }, pendingRequestCount: 1 });
  push.open({});
  push.update(waiting("q-1"));
  push.update({});
  await push.settle();
  push.bot.notifications = false;
  push.update(waiting("q-2"));
  push.update({});
  await push.settle();
  assert.deepEqual(push.sent, ["waiting", "resolved"]);
});

test("a run archived while its notice was closing is not announced as finished", async (t) => {
  let closed!: () => void;
  const closing = new Promise<void>((resolve) => { closed = resolve; });
  const push = await pushRig(t, async () => projected([]), () => closing);
  push.open({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "q-1", kind: "user_input" }, pendingRequestCount: 2 });
  push.update({ status: "completed", activityRunStatus: "completed", pendingRequestCount: 1 });
  await until(() => push.sent.length === 1);
  push.update({ status: "completed", activityRunStatus: "completed", archivedAt: "2026-12-25T10:00:00.000Z" });
  closed();
  await push.settle();
  assert.deepEqual(push.sent, ["resolved"]);
});

test("a question still closes when an older read untracked it and its own read failed", async (t) => {
  const reads: Array<(value: PushPreview | null) => void> = [];
  const push = await pushRig(t, () => reads.length < 3 ? new Promise((resolve) => { reads.push(resolve); }) : Promise.resolve(projected([])));
  const waiting = (id: string, pendingRequestCount: number) => ({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id, kind: "user_input" }, pendingRequestCount });
  const completed = { status: "completed", activityRunStatus: "completed" };
  push.open(waiting("q-1", 1));
  push.update({ pendingRequestCount: 1 });
  push.update({ ...completed, pendingRequestCount: 1 });
  await until(() => reads.length === 1);
  reads[0](projected([]));
  // The second update's read is still out while the next question is asked and answered.
  push.update(waiting("q-2", 2));
  push.update({ pendingRequestCount: 1 });
  await until(() => reads.length === 2);
  reads[1](projected([]));
  await until(() => reads.length === 3);
  reads[2](null);
  await push.settle();
  push.update({ ...completed, pendingRequestCount: 0 });
  await push.settle();
  assert.deepEqual(push.sent, ["resolved", "waiting", "resolved", "finished"], "and the run is announced only once its question is closed");
  // Nothing of that lingers: a later question T3 gives no id for is still announced.
  push.update({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { kind: "user_input" }, pendingRequestCount: 1 });
  await push.settle();
  assert.equal(push.sent.at(-1), "waiting");
});

test("a question without an id is announced after an earlier one's read failed", async (t) => {
  const push = await pushRig(t, async () => null);
  const waiting = { status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { kind: "user_input" }, pendingRequestCount: 1 };
  push.open({});
  push.update(waiting);
  push.update({ pendingRequestCount: 1 });
  await push.settle();
  push.update(waiting);
  await push.settle();
  assert.deepEqual(push.sent, ["waiting", "waiting"]);
});

test("a finished run is not announced over a question only its thread's read showed", async (t) => {
  const reads: Array<(value: PushPreview | null) => void> = [];
  const push = await pushRig(t, () => reads.length < 2 ? new Promise((resolve) => { reads.push(resolve); }) : Promise.resolve(projected(["q-2"])));
  const completed = { status: "completed", activityRunStatus: "completed", pendingRequestCount: 1 };
  push.open({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "q-1", kind: "user_input" }, pendingRequestCount: 2 });
  push.update(completed);
  push.update(completed);
  await until(() => reads.length === 1);
  reads[0](projected([]));
  await until(() => reads.length === 2);
  reads[1](projected(["q-2"]));
  await push.settle();
  assert.deepEqual(push.sent, ["resolved", "waiting"]);
});

test("a thread missing from a reconnect snapshot is not closed twice", async (t) => {
  const reads: Array<(value: PushPreview | null) => void> = [];
  const push = await pushRig(t, () => new Promise((resolve) => { reads.push(resolve); }));
  push.open({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "q-1", kind: "user_input" }, pendingRequestCount: 2 });
  push.update({ pendingRequestCount: 1 });
  push.update({ pendingRequestCount: 1 });
  await until(() => reads.length === 1);
  reads[0](projected([]));
  await until(() => reads.length === 2);
  push.open({ id: "thread-2" });
  reads[1](projected([]));
  await push.settle();
  assert.deepEqual(push.sent, ["resolved"]);
});

test("an update that changes nothing leaves the card a run ended on open", async (t) => {
  const push = await pushRig(t, async () => ({ ...projected([]), pendingCard: { id: "card-1", type: "feedback" } } as PushPreview));
  const completed = { status: "completed", activityRunStatus: "completed" };
  push.open({});
  push.update(completed);
  push.update(completed);
  await push.settle();
  push.update(completed);
  await push.settle();
  assert.deepEqual(push.sent, ["waiting"]);
});

test("a push service that ignores even the socket timeout is given up on", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "push-handshake-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const webKeys = generateVAPIDKeys();
  const store = createPushStore({ file: path.join(directory, "push.json"), generateKeys: () => webKeys, webTimeoutMs: 20, sender: (target) => target.endpoint === subscription.endpoint ? new Promise(() => {}) : Promise.resolve() });
  await store.subscribe(subscription);
  await store.subscribe(second);
  const result = await Promise.race([store.send({ title: "Alpha", body: "Done", tag: "t", url: "/", kind: "finished" } as any), new Promise((resolve) => setTimeout(resolve, 1_000, "held up"))]) as { sent: number };
  assert.equal(result.sent, 1);
});

test("a push service that never answers doesn't hold up the next device", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "push-stalled-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keys = generateVAPIDKeys();
  // web-push has no time limit of its own; this stands in for its `timeout` option.
  const store = createPushStore({ file: path.join(directory, "push.json"), generateKeys: () => keys, sender: (target, _payload, options) =>
    target.endpoint.endsWith("/stalled") ? new Promise((_, reject) => { if (options?.timeout) setImmediate(() => reject(new Error("Socket timeout"))); }) : Promise.resolve() });
  const device = (name: string) => ({ endpoint: `https://push.example.com/${name}`, keys: { p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url"), auth: Buffer.alloc(16, 2).toString("base64url") } });
  await store.subscribe(device("stalled"));
  await store.subscribe(device("healthy"));
  const result = await Promise.race([store.send({ title: "Alpha", body: "Done", tag: "t", url: "/", kind: "finished" } as any), new Promise((resolve) => setTimeout(resolve, 500, "held up"))]) as { sent: number };
  assert.equal(result.sent, 1);
});
