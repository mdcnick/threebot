import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { T3Client } from "./t3rpc.mts";
import { createDatabase } from "./db.mts";
import { createWebhookRoutes } from "./routes/webhooks.mts";

const route = "/api/webhooks/bots/sample";
const body = '{"text":"Hello"}';

function fixture(t: TestContext, file = ":memory:", scoped: { tokens?: string; secrets?: string } = {}) {
  const db = createDatabase(file);
  t.after(() => db.close());
  const secret = randomUUID();
  const token = randomUUID();
  const bearer = { authorization: `Bearer ${token}` };
  const calls: Array<{ env: unknown; tag: string; command: object }> = [];
  const routines: string[] = [];
  const state = { owner: false, fail: false, result: {} as object, wait: Promise.resolve() };
  const routes = createWebhookRoutes({
    db, webhookToken: token, webhookSecret: secret,
    webhookTokens: scoped.tokens, webhookSecrets: scoped.secrets,
    authed: async () => state.owner,
    runRoutine: async (id) => routines.push(id),
    recordAudit: db.recordAudit,
    getBot: async (slug) => slug === "missing" ? null : {
      mainThreadId: slug === "empty" ? null : `thread-${slug}`,
      activeEnvironmentId: "active", environmentId: "original",
    },
    dispatch: async (env, command) => {
      const client = new T3Client({ baseUrl: "http://localhost", token: "" });
      client.call = async (tag, payload = {}) => {
        calls.push({ env, tag, command: payload });
        await state.wait;
        if (state.fail) throw new Error("Dispatch failed");
        return state.result;
      };
      return client.dispatch(command);
    },
    send: (res, status, data, headers) => { Object.assign(res, { status, data, headers }); },
  });
  async function post(url = route, raw = body, headers: Record<string, string> = bearer) {
    const req = Object.assign(Readable.from([Buffer.from(raw)]), { method: "POST", url, headers });
    const res = {} as ServerResponse & { status: number; data: Record<string, unknown>; headers?: Record<string, unknown> };
    assert.ok(await routes.handle(req as unknown as IncomingMessage, res, new URL(url, "http://localhost")));
    return res;
  }
  return { db, post, calls, routines, bearer, secret, state };
}

test("routine webhooks retain the original response and authentication", async (t) => {
  const { post, routines } = fixture(t);
  const url = "/api/webhooks/task%3A1";
  assert.equal((await post(url, "", {})).status, 401);
  const res = await post(url, "");
  assert.equal(res.status, 202);
  assert.deepEqual(res.data, { ok: true, routineId: "task:1" });
  assert.deepEqual(routines, ["task:1"]);
});

test("bearer auth forwards only payload fields to the active environment", async (t) => {
  const { post, calls, bearer, db, state } = fixture(t);
  state.result = { runId: "run" };
  const res = await post(route, JSON.stringify({
    text: "Hello", body: "Details", source: "test", attributes: { count: 2 },
  }), { ...bearer, "x-webhook-event": "update" });
  assert.equal(res.status, 202);
  const { deliveryId } = res.data;
  assert.ok(deliveryId);
  assert.deepEqual(res.data, { accepted: true, duplicate: false, deliveryId, threadId: "thread-sample", runId: "run" });
  assert.deepEqual(calls, [{ env: "active", tag: "orchestration.dispatchCommand", command: {
    type: "message.dispatch", commandId: deliveryId, messageId: deliveryId, threadId: "thread-sample",
    text: 'Source: test\nEvent: update\n\nHello\n\nDetails\n\n{"attributes":{"count":2}}',
    attachments: [], createdBy: "agent", creationSource: "server", dispatchMode: { type: "queue_after_active" },
  } }]);
  const { action, botSlug, threadId, runId, status } = db.listAudit()[0];
  assert.deepEqual([action, botSlug, threadId, runId, status], ["webhook.bot", "sample", "thread-sample", "run", "ok"]);
});

test("signatures cover exact bytes and override both bearer and owner access", async (t) => {
  const { post, calls, secret, bearer, db, state } = fixture(t);
  const raw = ' { "event": "café" }\n';
  const signed = { "x-webhook-signature": "sha256=" + createHmac("sha256", secret).update(raw).digest("hex") };
  assert.equal((await post(route, raw, {})).status, 401);
  assert.equal((await post(route, raw, signed)).status, 202);
  state.owner = true;
  assert.equal((await post(route, raw.trim(), { ...signed, ...bearer })).status, 401);
  assert.equal((await post(route, raw, { "x-webhook-signature": "" })).status, 401);
  assert.equal((await post(route, raw, {})).status, 202);
  assert.equal(calls.length, 2);
  assert.equal(db.listAudit().filter((row) => row.status === "denied" && row.action === "webhook.bot").length, 3);
});

test("invalid requests and missing bot threads never dispatch", async (t) => {
  const { post, calls, bearer } = fixture(t);
  for (const raw of ["", "{", "null", "[]", "1", "{}", '{"text":" "}']) {
    assert.equal((await post(route, raw)).status, 400);
  }
  for (const slug of ["Bad", "a_b", "%", "..", "%2e%2e/task", "a%2fb", "a".repeat(64)]) {
    assert.equal((await post("/api/webhooks/bots/" + slug)).status, 400);
  }
  for (const slug of ["missing", "empty"]) assert.equal((await post("/api/webhooks/bots/" + slug)).status, 404);
  assert.equal((await post(route + "?mode=other")).status, 400);
  assert.equal((await post(route, body, { ...bearer, "idempotency-key": "a".repeat(257) })).status, 400);
  assert.equal((await post(route, body.padEnd(65537))).status, 413);
  assert.equal(calls.length, 0);
  assert.equal((await post(route, body.padEnd(65536))).status, 202);
});

test("concurrent retries share a receipt and each bot has its own key scope", async (t) => {
  const { post, bearer, state, calls } = fixture(t);
  const headers = { ...bearer, "idempotency-key": " key " };
  state.result = { runId: "run" };
  state.wait = new Promise((resolve) => setImmediate(resolve));
  const results = await Promise.all([post(route + "?mode=post", body, headers), post(route + "?mode=run", body, headers)]);
  assert.equal(calls.length, 1);
  const deliveryId = results[0].data.deliveryId;
  const common = { accepted: true, threadId: "thread-sample", deliveryId };
  assert.deepEqual(results[0].data, { ...common, duplicate: false });
  assert.deepEqual(results[1].data, { ...common, duplicate: true, runId: "run" });
  const replay = await post(route, body, { ...headers, "idempotency-key": "key", "x-webhook-receipt-mode": "post" });
  assert.equal(replay.status, 202);
  assert.deepEqual(replay.data, { ...common, duplicate: true });
  await post(route + "-other", body, headers);
  assert.equal(calls.length, 2);
});

test("SQLite preserves receipts across reopen when T3 returns only a sequence", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "webhooks-"));
  const file = path.join(dir, "test.db");
  let deliveryId: unknown;
  try {
    await t.test("accept", async (child) => {
      const { post, bearer, state } = fixture(child, file);
      state.result = { sequence: 1 };
      const res = await post(route, body, { ...bearer, "idempotency-key": "key" });
      deliveryId = res.data.deliveryId;
      assert.equal(res.data.runId, null);
    });
    await t.test("replay", async (child) => {
      const { post, bearer, calls } = fixture(child, file);
      const res = await post(route, body, { ...bearer, "idempotency-key": "key" });
      assert.deepEqual(res.data, { accepted: true, duplicate: true, deliveryId, threadId: "thread-sample" });
      assert.equal(calls.length, 0);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retry after a dispatch error reuses the T3 command ID", async (t) => {
  const { post, bearer, state, calls } = fixture(t);
  const headers = { ...bearer, "idempotency-key": "key" };
  state.fail = true;
  assert.equal((await post(route, body, headers)).status, 502);
  state.fail = false;
  assert.equal((await post(route, body, headers)).status, 202);
  assert.deepEqual(calls[0], calls[1]);
});


test("blank scoped credential maps keep the shared fallbacks", async (t) => {
  const { post, bearer, secret } = fixture(t, ":memory:", { tokens: " \t", secrets: " \n" });
  assert.equal((await post(route, body, bearer)).status, 202);
  const raw = '{"text":"signed blank fallback"}';
  const signature = "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
  assert.equal((await post(route, raw, { "x-webhook-signature": signature })).status, 202);
});

test("scoped bearer tokens authorize only their bot while routine webhooks keep the shared token", async (t) => {
  const sampleToken = randomUUID();
  const otherToken = randomUUID();
  const { post, bearer, calls, routines, state } = fixture(t, ":memory:", {
    tokens: ` sample=${sampleToken}, other=${otherToken} `,
  });
  assert.equal((await post(route, body, { authorization: `Bearer ${sampleToken}` })).status, 202);
  assert.equal((await post(route, body, bearer)).status, 401);
  assert.equal((await post(route, body, { authorization: `Bearer ${otherToken}` })).status, 401);
  assert.equal((await post("/api/webhooks/bots/other", body, { authorization: `Bearer ${otherToken}` })).status, 202);
  state.owner = true;
  assert.equal((await post(route, body, {})).status, 202);
  assert.equal((await post("/api/webhooks/task%3Ascoped", "", bearer)).status, 202);
  assert.deepEqual(routines, ["task:scoped"]);
  assert.equal(calls.length, 3);
});

test("a malformed scoped token map never enables the shared bot token", async (t) => {
  const { post, bearer, calls, routines } = fixture(t, ":memory:", { tokens: "{" });
  assert.equal((await post(route, body, bearer)).status, 401);
  assert.equal((await post("/api/webhooks/task%3Amalformed", "", bearer)).status, 202);
  assert.deepEqual(routines, ["task:malformed"]);
  assert.equal(calls.length, 0);
});

test("scoped HMAC secrets authorize exact raw bytes only for their bot", async (t) => {
  const sampleSecret = randomUUID();
  const otherSecret = randomUUID();
  const { post, secret, calls } = fixture(t, ":memory:", {
    secrets: JSON.stringify({ sample: sampleSecret, other: otherSecret }),
  });
  const raw = '{"text":"signed"}\n';
  const sign = (key: string, value = raw) => "sha256=" + createHmac("sha256", key).update(value).digest("hex");
  assert.equal((await post(route, raw, { "x-webhook-signature": sign(sampleSecret) })).status, 202);
  assert.equal((await post("/api/webhooks/bots/other", raw, { "x-webhook-signature": sign(otherSecret) })).status, 202);
  assert.equal((await post(route, raw, { "x-webhook-signature": sign(otherSecret) })).status, 401);
  assert.equal((await post(route, raw, { "x-webhook-signature": sign(secret) })).status, 401);
  assert.equal((await post(route, raw, { "x-webhook-signature": sign(sampleSecret, raw.trim()) })).status, 401);
  assert.equal(calls.length, 2);
});

test("signature format and scoped secret existence are checked before reading the body", async (t) => {
  const sampleSecret = randomUUID();
  const scopedFixture = fixture(t, ":memory:", { secrets: `sample=${sampleSecret}` });
  const oversized = body.padEnd(65537);
  assert.equal((await scopedFixture.post(route, oversized, { "x-webhook-signature": "sha256=zz" })).status, 401);

  const malformedFixture = fixture(t, ":memory:", { secrets: "{" });
  const sharedDigest = createHmac("sha256", malformedFixture.secret).update(oversized).digest("hex");
  assert.equal((await malformedFixture.post(route, oversized, { "x-webhook-signature": "sha256=" + sharedDigest })).status, 401);
});
