import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { test } from "node:test";
import { createDatabase } from "./db.mts";
import { createWebhookRoutes } from "./routes/webhooks.mts";

async function trigger(id: string, { token = "", signedIn = false } = {}) {
  const ran: string[] = [];
  const audit: unknown[] = [];
  let answer: { status: number; body: unknown } | undefined;
  const db = createDatabase(":memory:");
  const { handle } = createWebhookRoutes({
    db,
    getBot: async () => null,
    dispatch: async () => null,
    webhookToken: "hook-token",
    authed: async () => signedIn,
    runRoutine: async (routineId) => { ran.push(routineId); },
    recordAudit: (entry) => { audit.push(entry); },
    send: (_res, status, body) => { answer = { status, body }; },
  });
  const req = { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {} } as IncomingMessage;
  assert.equal(await handle(req, {} as ServerResponse, new URL(`/api/webhooks/${id}`, "http://x")), true);
  db.close();
  return { ...answer, ran, audit };
}

test("a webhook runs the routine its encoded id names", async () => {
  assert.deepEqual(await trigger("task%3Aa%2Fb", { token: "hook-token" }), {
    status: 202,
    body: { ok: true, routineId: "task:a/b" },
    ran: ["task:a/b"],
    audit: [{ action: "webhook.trigger", target: "task:a/b", status: "ok" }],
  });
});

test("a webhook id with malformed percent-encoding gets a 400 and runs nothing", async () => {
  for (const id of ["%", "task%3", "task%zz", "%ff"]) {
    for (const caller of [{ token: "hook-token" }, { signedIn: true }]) {
      assert.deepEqual(await trigger(id, caller), {
        status: 400,
        body: { error: "Invalid routine id" },
        ran: [],
        audit: [{ action: "webhook.trigger", target: id, status: "error" }],
      }, id);
    }
  }
});

test("a caller without access gets a 401 whether or not the webhook id decodes", async () => {
  for (const [id, target] of [["task%3Aa", "task:a"], ["task%zz", "task%zz"]]) {
    assert.deepEqual(await trigger(id, { token: "wrong" }), {
      status: 401,
      body: { error: "unauthorized" },
      ran: [],
      audit: [{ action: "webhook.trigger", target, status: "denied" }],
    }, id);
  }
});
