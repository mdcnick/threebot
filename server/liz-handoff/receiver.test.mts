import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { receiver } from "./receiver.mts";

for (const [path, source, event, prefix, secret] of [
  ["call-saved", "liz-voice", "liz.call.saved", "liz_call_", "voice"],
  ["sms-caught", "liz-sms", "liz.sms.caught", "liz_sms_", "sms"],
]) {
  test(path + " validates credentials, routes once per key, and translates receipts", async t => {
    const key = prefix + "a".repeat(64);
    const historical = prefix + "b".repeat(64);
    const calls: Request[] = [];
    const app = receiver({
      THREEBOT_WEBHOOK_TOKEN: "gateway", LIZ_HANDOFF_VOICE_WEBHOOK_SECRET: "voice",
      LIZ_HANDOFF_SMS_WEBHOOK_SECRET: "sms",
    }, new Set([historical]), async (url, init) => {
      calls.push(new Request(url, init));
      if (calls.length === 1) return new Response("", { status: 503 });
      if (calls.length === 2) return Response.json({}, { status: 202 });
      return Response.json({ accepted: true, deliveryId: "internal", duplicate: calls.length > 3 }, { status: 202 });
    });
    t.after(() => { app.close(); });
    app.listen(0, "127.0.0.1");
    await once(app, "listening");
    const address = app.address();
    assert(address && typeof address !== "string");
    const post = (extra = {}) => fetch("http://127.0.0.1:" + address.port + "/liz/" + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + secret, "Idempotency-Key": key, "X-Webhook-Event": event, ...extra },
      body: JSON.stringify({ source, text: "sample", body: "sample" }),
    });
    assert.equal((await post({ Authorization: "Bearer wrong" })).status, 401);
    assert.equal((await post({ "X-Webhook-Event": "wrong" })).status, 400);
    assert.equal((await post({ "Idempotency-Key": "wrong" })).status, 400);
    const duplicate = { accepted: true, duplicate: true, deliveryId: historical, runId: "post" };
    assert.deepEqual(await (await post({ "Idempotency-Key": historical })).json(), duplicate);
    assert.equal(calls.length, 0);
    assert.equal((await post()).status, 502);
    assert.equal((await post()).status, 502);
    const result = await post();
    assert.equal(result.status, 202);
    assert.deepEqual(await result.json(), { accepted: true, duplicate: false, deliveryId: key });
    assert.deepEqual(await (await post()).json(), { ...duplicate, deliveryId: key });
    for (const call of calls) {
      assert.equal(call.url, "http://threebot:3780/api/webhooks/bots/bernies-heating-a-c-client-coordinator?mode=post");
      assert.equal(call.headers.get("authorization"), "Bearer gateway");
      assert.equal(call.headers.get("idempotency-key"), key);
      const payload = await call.json();
      assert.equal(payload.event, event);
      assert.equal(payload.source, source);
      assert.equal(payload.text.split("sample").length, 2);
    }
  });
}
