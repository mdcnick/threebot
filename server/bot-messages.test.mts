import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { createDatabase } from "./db.mts";
import { createBotMessageRoutes } from "./routes/bot-messages.mts";

function fixture(t: TestContext, format = "json", file = ":memory:", limits: { maxSessionsPerBot?: number; maxConcurrentWaits?: number } = {}) {
  const db = createDatabase(file);
  t.after(() => db.close());
  const a = randomUUID() + "=";
  const b = randomUUID();
  const fallback = randomUUID();
  const launches: object[] = [];
  const commands: object[] = [];
  const reads: string[] = [];
  const state = { owner: false, runId: "current" as string | null, projection: {} as object };
  const routes = createBotMessageRoutes({
    db, recordAudit: db.recordAudit, authed: async () => state.owner,
    tokens: format === "json" ? JSON.stringify({ a, b }) : format === "pairs" ? ` a=${a}, b=${b} ` : format,
    token: fallback, maxSessionsPerBot: limits.maxSessionsPerBot, maxConcurrentWaits: limits.maxConcurrentWaits,
    getBot: async slug => slug === "missing" ? null : {
      slug, projectId: "project", workspaceRoot: "/project", name: "Sample", mainThreadId: "main",
      environmentId: "local", activeEnvironmentId: "active",
    },
    launchDefaults: async () => ({}),
    environmentPool: {
      async call<T>(env: unknown, tag: string, payload?: object) {
        assert.equal(env, "active");
        const { threadId } = payload as { threadId: string };
        if (tag === "orchestration.launchThread") {
          launches.push(payload!);
          return {} as T;
        }
        assert.equal(tag, "orchestration.getThreadProjection");
        if (threadId === "main") return { thread: { modelSelection: { model: "sample" } } } as T;
        reads.push(threadId);
        return state.projection as T;
      },
      async dispatch(env, command) {
        assert.equal(env, "active");
        commands.push(command);
        return { runId: state.runId };
      },
    },
    send: (res, status, data, headers) => { Object.assign(res, { status, data, headers }); },
  });
  async function request(method: string, body: unknown, slug = "a", token = a, query = "") {
    const url = `/api/bots/${slug}/messages${query}`;
    const headers = token ? { authorization: "Bearer " + token } : {};
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    const req = Object.assign(Readable.from([Buffer.from(raw)]), { method, url, headers });
    const res = {} as ServerResponse & { status: number; data: Record<string, unknown>; headers?: Record<string, unknown> };
    assert.ok(await routes.handle(req as unknown as IncomingMessage, res, new URL(url, "http://localhost")));
    return res;
  }
  const post = (body: unknown = { message: "Hi" }, slug?: string, token?: string) => request("POST", body, slug, token);
  const get = (query: string, slug?: string, token?: string) => request("GET", "", slug, token, "?" + query);
  return { db, a, b, fallback, launches, commands, reads, state, post, get };
}

for (const format of ["json", "pairs"]) {
  test(`scope ${format} credentials to one bot and audit denials`, async t => {
    const { post, get, a, fallback, db, state } = fixture(t, format);
    assert.equal((await post()).status, 202);
    assert.equal((await post(undefined, "b", a)).status, 401);
    assert.equal((await get("sessionId=x", "b", a)).status, 401);
    for (const token of ["", randomUUID(), fallback]) assert.equal((await post(undefined, "a", token)).status, 401);
    assert.equal(db.listAudit().filter(row => row.action === "bot-api.message" && row.status === "denied").length, 5);
    state.owner = true;
    assert.equal((await post(undefined, "b", a)).status, 401);
    assert.equal((await post(undefined, "b", "")).status, 202);
  });
}

test("use the shared token only without a map", async t => {
  for (const format of ["", "{"]) {
    const { post, fallback } = fixture(t, format);
    assert.equal((await post(undefined, "a", fallback)).status, format ? 401 : 202);
  }
});

test("launch one thread and reuse it by either identifier", async t => {
  const { db, post, launches, commands } = fixture(t);
  const { status, data } = await post();
  const { sessionId, threadId } = data;
  assert.equal(status, 202);
  assert.ok(sessionId && threadId && threadId !== "main");
  assert.deepEqual(data, { ok: true, status: "running", threadId, sessionId, runId: "current" });
  assert.deepEqual(launches[0], {
    commandId: (launches[0] as { commandId: string }).commandId, threadId, projectId: "project", title: "Sample API",
    modelSelection: { model: "sample" }, runtimeMode: "approval-required", interactionMode: "default",
    workspaceStrategy: { type: "root" },
  });
  const { messageId } = commands[0] as { messageId: string };
  assert.ok(messageId);
  assert.deepEqual(commands[0], {
    type: "message.dispatch", commandId: messageId, messageId, threadId, text: "Hi", attachments: [],
    createdBy: "user", creationSource: "server", dispatchMode: { type: "queue_after_active" },
  });
  const row = db.listAudit()[0];
  assert.deepEqual([row.botSlug, row.threadId, row.runId, row.status, row.action], ["a", threadId, "current", "ok", "bot-api.message"]);
  for (const ref of [{ sessionId }, { thread: threadId }]) {
    assert.deepEqual((await post({ message: "Next", ...ref })).data, data);
  }
  assert.equal(launches.length, 1);
  assert.equal(commands.length, 3);
});

test("concurrent requests share the first launch", async t => {
  const { post, launches } = fixture(t);
  const send = () => post({ sessionId: "one", message: "Hi" });
  const [first, second] = await Promise.all([send(), send()]);
  assert.equal(first.data.threadId, second.data.threadId);
  assert.equal(launches.length, 1);
});

test("reject foreign, private, unknown, and conflicting identifiers", async t => {
  const { post, get, b, commands, reads, db } = fixture(t);
  const { data } = await post();
  db.insertBotApiSession({ botSlug: "b", sessionId: "private", threadId: "main", environmentId: "active" });
  for (const thread of [data.threadId, "other", "main"]) {
    assert.equal((await post({ thread, message: "Hi" }, "b", b)).status, 404);
    assert.equal((await get("thread=" + thread, "b", b)).status, 404);
  }
  assert.equal((await get("sessionId=" + data.sessionId, "b", b)).status, 404);
  assert.equal((await post({ message: "Hi", thread: data.threadId, sessionId: "other" })).status, 404);
  assert.equal(commands.length, 1);
  assert.deepEqual(reads, []);
});

test("wait for the current run and return only public message fields", async t => {
  const { post, get, state } = fixture(t);
  const createdAt = new Date().toISOString();
  state.projection = {
    runs: [{ id: "current", status: "completed" }],
    turnItems: [
      { id: "1", type: "user_message", text: "Hi", createdAt, attachments: [{}] },
      { id: "2", type: "assistant_message", runId: "current", status: "completed", text: "First", createdAt },
      { type: "tool_call", text: "internal" }, { type: "system", text: "internal" },
      { id: "3", type: "assistant_message", runId: "current", status: "completed", text: "Last", createdAt, metadata: {} },
    ],
  };
  const { data, status } = await post({ message: "Hi", wait: 1 });
  const { sessionId, threadId } = data;
  const result = { ok: true, status: "completed", sessionId, threadId, reply: "Last" };
  assert.equal(status, 200);
  assert.deepEqual(data, { ...result, runId: "current" });
  for (const query of ["thread=" + threadId, "sessionId=" + sessionId]) {
    const poll = await get(query);
    assert.equal(poll.status, 200);
    assert.deepEqual(poll.data, { ...result, messages: [
      { id: "1", role: "user", text: "Hi", createdAt },
      { id: "2", role: "assistant", text: "First", createdAt },
      { id: "3", role: "assistant", text: "Last", createdAt },
    ] });
  }
  state.projection = { runs: [{ id: "current", status: "failed" }] };
  assert.equal((await post({ message: "Next", sessionId, wait: true })).status, 502);
});

test("match the user message when the receipt omits the run ID", async t => {
  const { post, state, commands } = fixture(t);
  state.runId = null;
  state.projection = {
    get runs() {
      const { messageId } = commands[0] as { messageId: string };
      return [{ id: "previous", status: "failed" }, { id: "next", status: "completed", userMessageId: messageId }];
    },
    turnItems: [{ id: "reply", type: "assistant_message", runId: "next", status: "completed", text: "Done" }],
  };
  const { status, data } = await post({ message: "Hi", wait: true });
  assert.equal(status, 200);
  assert.equal(data.runId, "next");
  assert.equal(data.reply, "Done");
});

test("ignore a previous run and time out with a null reply", async t => {
  const { post, state } = fixture(t);
  state.projection = { runs: [{ id: "previous", status: "completed" }] };
  const { status, data } = await post({ message: "Hi", wait: "1", timeoutMs: 5 });
  assert.equal(status, 202);
  assert.deepEqual(data, { ok: true, status: "running", reply: null, sessionId: data.sessionId,
    threadId: data.threadId, runId: "current" });
});

test("validate paths, body size, identifiers, and bot existence", async t => {
  const { post, get, state } = fixture(t);
  for (const body of ["{", [], {}, { message: " " }, { message: 1 }]) assert.equal((await post(body)).status, 400);
  for (const slug of ["..", "%2e%2e", "BAD", "%"]) {
    assert.equal((await post(undefined, slug)).status, 400);
    assert.equal((await get("", slug)).status, 400);
  }
  assert.equal((await post("x".repeat(65537))).status, 413);
  assert.equal((await get("")).status, 400);
  state.owner = true;
  assert.equal((await post(undefined, "missing", "")).status, 404);
});


test("reject oversized and control-character identifiers while preserving exact valid values", async t => {
  const { post, get } = fixture(t);
  const long = "x".repeat(129);
  for (const value of [long, "bad\nid", "bad\x7fid"]) {
    assert.equal((await post({ message: "Hi", sessionId: value })).status, 400);
    assert.equal((await post({ message: "Hi", thread: value })).status, 400);
    assert.equal((await get("sessionId=" + encodeURIComponent(value))).status, 400);
    assert.equal((await get("thread=" + encodeURIComponent(value))).status, 400);
  }
  const boundary = "s".repeat(128);
  const created = await post({ message: "Hi", sessionId: boundary });
  assert.equal(created.status, 202);
  assert.equal(created.data.sessionId, boundary);
  assert.equal((await get("sessionId=" + boundary)).status, 200);
  const spaced = " spaced ";
  const spacedCreated = await post({ message: "Hi", sessionId: spaced });
  assert.equal(spacedCreated.status, 202);
  assert.equal(spacedCreated.data.sessionId, spaced);
  assert.equal((await get("sessionId=" + encodeURIComponent(spaced))).status, 200);
});

test("cap new sessions per bot without blocking existing sessions", async t => {
  const { post, get } = fixture(t, "json", ":memory:", { maxSessionsPerBot: 1 });
  assert.equal((await post({ message: "Hi", sessionId: "one" })).status, 202);
  assert.equal((await post({ message: "Again", sessionId: "one" })).status, 202);
  assert.equal((await get("sessionId=one")).status, 200);
  const denied = await post({ message: "Hi", sessionId: "two" });
  assert.equal(denied.status, 429);
  assert.equal(denied.headers?.["cache-control"], "no-store");
  assert.equal((await post({ message: "Again", sessionId: "one" })).status, 202);
});

test("count concurrent new launches toward the session cap", async t => {
  const { post, launches } = fixture(t, "json", ":memory:", { maxSessionsPerBot: 1 });
  const results = await Promise.all([
    post({ message: "Hi", sessionId: "one" }),
    post({ message: "Hi", sessionId: "two" }),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), [202, 429]);
  assert.equal(launches.length, 1);
});

test("cap concurrent waiting posts and release the slot", async t => {
  const { post, reads, state, commands, launches } = fixture(t, "json", ":memory:", { maxConcurrentWaits: 1 });
  state.projection = { runs: [{ id: "current", status: "running" }] };
  const waiting = post({ message: "Hi", sessionId: "wait-one", wait: true, timeoutMs: 1000 });
  for (let index = 0; index < 20 && reads.length === 0; index += 1) await sleep(5);
  assert.ok(reads.length > 0);
  const denied = await post({ message: "Hi", sessionId: "wait-two", wait: true, timeoutMs: 1000 });
  assert.equal(denied.status, 429);
  assert.equal(denied.headers?.["cache-control"], "no-store");
  assert.equal((await post({ message: "Hi", sessionId: "wait-one" })).status, 202);
  assert.equal((await waiting).status, 202);
  assert.equal(commands.length, 2);
  assert.equal(launches.length, 1);
  state.projection = {
    runs: [{ id: "current", status: "completed" }],
    turnItems: [{ id: "reply", type: "assistant_message", runId: "current", status: "completed", text: "Done" }],
  };
  const after = await post({ message: "Hi", sessionId: "wait-one", wait: true });
  assert.equal(after.status, 200);
  assert.equal(after.data.reply, "Done");
});

test("persist the session across a database reopen", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "bot-api-"));
  const file = path.join(dir, "threebot.db");
  const db = createDatabase(file);
  const row = db.insertBotApiSession({ botSlug: "a", sessionId: "one", threadId: "thread", environmentId: "active" });
  db.close();
  const reopened = createDatabase(file);
  t.after(() => { reopened.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(reopened.botApiSession("a", "one"), row);
  assert.deepEqual(reopened.botApiThread("a", "thread"), row);
  assert.equal(reopened.botApiThread("b", "thread"), undefined);
});
