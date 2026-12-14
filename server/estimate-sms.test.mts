import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { estimateServer, lizSender } from "./estimate-sms.mts";

const token = "a".repeat(64);
const path = "/api/crm/estimate-sms";
const estimate = {
  to: "+12025550123",
  purpose: "estimate",
  body: "Estimate https://hooks.berniesheating.com/estimate/" + "a".repeat(43),
  idempotencyKey: "job:1",
};
const payment = {
  ...estimate,
  purpose: "estimate_payment",
  body: "Pay https://www.paypal.com/invoice/p/#ABC?x=1&y=2",
  idempotencyKey: "job:2",
};
function setup(post: typeof fetch) {
  const db = new DatabaseSync(":memory:");
  const server = estimateServer(token, db, lizSender("fake", post));
  return (data: unknown, url = path, ip = "10.234.35.3", auth = token) =>
    new Promise<{ status: number; value: any }>((resolve) => {
      const req = Object.assign(
        Readable.from([Buffer.from(JSON.stringify(data))]),
        {
          socket: { remoteAddress: ip },
          method: "POST",
          url,
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + auth,
          },
        },
      );
      let status = 0;
      server.emit(
        "request",
        req as any,
        {
          writeHead(code: number) {
            status = code;
            return this;
          },
          end(str: string) {
            resolve({ status, value: JSON.parse(str) });
          },
        } as any,
      );
    });
}
test("Check access and links before dispatch", async () => {
  let calls = 0;
  const request = setup(async () => {
    calls++;
    throw Error();
  });
  assert.equal((await request(estimate, path, "192.0.2.1")).status, 403);
  assert.equal((await request(estimate, path, undefined, "bad")).status, 401);
  for (const data of [estimate, payment])
    assert.deepEqual((await request(data, path + "/dry-run")).value, {
      ok: true,
      dryRun: true,
    });
  for (const data of [
    { ...estimate, body: estimate.body + "x" },
    { ...payment, body: payment.body.replace(".com/", ".com.evil/") },
    { ...payment, body: payment.body.replace("https", "http") },
    { ...estimate, body: payment.body },
    { ...estimate, body: estimate.body + " " + payment.body },
    { ...estimate, purpose: "send_sms" },
    { ...estimate, dryRun: true },
    { ...estimate, to: "123" },
  ])
    assert.equal((await request(data)).status, 400);
  assert.equal(calls, 0);
});
test("Send only the exact Liz payload and replay receipts", async () => {
  for (const field of ["messageSid", "messageId", "providerMessageId"]) {
    let calls = 0;
    const request = setup(async (url, opts) => {
      const data = calls++ ? payment : estimate;
      assert.equal(url, "http://liz:7860/api/sms/outbound");
      assert.equal(opts?.method, "POST");
      assert.equal(opts?.redirect, "error");
      assert.equal(
        new Headers(opts.headers).get("authorization"),
        "Bearer fake",
      );
      const out = JSON.parse(String(opts.body));
      assert.match(out.idempotencyKey, /^[a-f0-9-]{36}$/);
      assert.deepEqual(out, {
        to: data.to,
        body: data.body,
        purpose: "send_sms",
        idempotencyKey: out.idempotencyKey,
        suppressAutoReplyWindowMinutes: 30,
      });
      return Response.json(
        { [field]: "receipt" },
        { status: calls === 1 ? 200 : 201 },
      );
    });
    for (const data of [estimate, payment]) {
      const first = await request(data);
      assert.deepEqual(first, {
        status: 200,
        value: { ok: true, providerMessageId: "receipt" },
      });
      assert.deepEqual(await request(data), first);
    }
    assert.equal(
      (await request({ ...estimate, to: "+12025550124" })).status,
      409,
    );
    assert.equal(calls, 2);
  }
});
test("Reject suppression and uncertain results without another dispatch", async () => {
  for (const status of [409, 200, 302, 500, 201, 0]) {
    let calls = 0;
    const request = setup(async () => {
      calls++;
      if (!status) throw Error();
      return Response.json(
        status === 200 ? { error: true, messageId: "id" } : {},
        { status },
      );
    });
    const [a, b] = await Promise.all([request(estimate), request(estimate)]);
    assert.deepEqual(
      [a.status, b.status].sort(),
      status === 409 ? [409, 409] : [409, 502],
    );
    assert.equal(
      (await request(estimate)).value.error,
      status === 409 ? "recipient_suppressed" : "delivery_unconfirmed",
    );
    assert.equal(calls, 1);
  }
});
