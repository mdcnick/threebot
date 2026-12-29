import assert from "node:assert/strict";
import { test } from "node:test";
import { createUsageAccountsReader, USAGE_ACCOUNTS_DENIED_TTL_MS } from "./usage-accounts.mts";
import { createThrottledLog, isTransientT3Error, neverSentToT3, t3AuthorizationError } from "./t3-transient.mts";

const window = { since: "2026-12-08", until: "2026-12-14", timeZone: "UTC" };
// What T3Client.call rejects with for the production log line: describeCause's JSON as message, the Cause as `cause`.
const refusal = () => {
  const error = { _tag: "EnvironmentAuthorizationError", message: "The authenticated token is missing required scope: diagnostics:read.", requiredScope: "orchestration:read", requiredPermission: "diagnostics:read" };
  return Object.assign(new Error(JSON.stringify(error)), { cause: [{ _tag: "Fail", error }] });
};

function reader(answer: () => Promise<{ buckets?: unknown } | null>) {
  let clock = 1_800_000_000_000;
  const logs: string[] = [];
  let calls = 0;
  const r = createUsageAccountsReader({
    summary: async () => { calls++; return answer(); },
    toAccounts: (buckets) => (Array.isArray(buckets) ? buckets : []),
    log: (line) => logs.push(line),
    now: () => clock,
  });
  return { r, logs, calls: () => calls, advance: (ms: number) => { clock += ms; } };
}

test("a token without diagnostics:read gets a clean unavailable answer, logged once, not re-asked every poll", async () => {
  let allowed = false;
  const h = reader(async () => { if (!allowed) throw refusal(); return { buckets: [{ account: "Claude" }] }; });
  for (let i = 0; i < 30; i++) {
    const answer = await h.r.read(window);
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body, { ...window, accounts: [], available: false, reason: "missing_permission", permission: "diagnostics:read" });
    h.advance(10_000);
  }
  assert.equal(h.calls(), 1, "T3 is asked once per window, not once per poll");
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0]!, /lacks the diagnostics:read permission/);
  assert.doesNotMatch(h.logs[0]!, /\{/, "a readable line, not T3's raw JSON");
  // Still refused after the window: asked again, but not logged again.
  h.advance(USAGE_ACCOUNTS_DENIED_TTL_MS);
  await h.r.read(window);
  assert.equal(h.calls(), 2);
  assert.equal(h.logs.length, 1);
  // Granted later: answered normally once the window is up, and said once.
  allowed = true;
  h.advance(USAGE_ACCOUNTS_DENIED_TTL_MS);
  const ok = await h.r.read(window);
  assert.deepEqual(ok, { status: 200, body: { ...window, accounts: [{ account: "Claude" }] } });
  assert.match(h.logs.at(-1)!, /now allows/);
  // A new token clears a standing refusal at once.
  allowed = false;
  h.advance(USAGE_ACCOUNTS_DENIED_TTL_MS);
  await h.r.read(window);
  allowed = true;
  h.r.clear();
  assert.equal((await h.r.read(window)).body.available, undefined);
});

test("other failures answer 502 and are logged at most once a minute", async () => {
  const h = reader(async () => { throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } }); });
  for (let i = 0; i < 12; i++) {
    const answer = await h.r.read(window);
    assert.equal(answer.status, 502);
    assert.deepEqual(answer.body, { error: "Usage summary unavailable. Try again in a moment." });
    h.advance(5_000);
  }
  assert.equal(h.calls(), 12, "an outage is retried, unlike a refusal");
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0]!, /usage accounts: T3 unreachable: fetch failed/);
  h.advance(5_000);
  await h.r.read(window);
  assert.equal(h.logs.length, 2);
  assert.match(h.logs[1]!, /\(11 more since the last report\)/);
});

test("T3 error classifiers: authorization, transient, and never-sent", () => {
  assert.deepEqual(t3AuthorizationError(refusal()), { permission: "diagnostics:read" });
  assert.deepEqual(t3AuthorizationError(new Error('usage accounts: {"_tag":"EnvironmentAuthorizationError","requiredPermission":"diagnostics:read"')), { permission: "diagnostics:read" });
  assert.equal(t3AuthorizationError(new Error("socket not open")), null);
  assert.equal(t3AuthorizationError(Object.assign(new Error("x"), { cause: [{ _tag: "Fail", error: { _tag: "OrchestratorCommandRejectedError" } }] })), null);

  for (const error of [
    new Error("socket not open"), new Error("socket closed 1006 "), new Error("HTTP 503 /api/projects"),
    Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3773"), { code: "ECONNREFUSED" }) }),
    Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }),
    Object.assign(new Error("T3 did not answer x in 5 ms"), { name: "T3TimeoutError" }),
  ]) assert.equal(isTransientT3Error(error), true, String(error.message));
  for (const error of [refusal(), new Error("Invalid request"), new Error("HTTP 404 /api/projects"), null]) assert.equal(isTransientT3Error(error), false);

  assert.equal(neverSentToT3(new Error("socket not open")), true);
  assert.equal(neverSentToT3(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })), true);
  assert.equal(neverSentToT3(new Error("socket closed 1006 ")), false, "a dropped socket may have delivered the command");
  assert.equal(neverSentToT3(Object.assign(new Error("T3 did not answer"), { name: "T3TimeoutError" })), false);
});

test("the throttled log reports the first failure, holds repeats for a window, and reports recovery only after a failure", () => {
  let clock = 0;
  const lines: string[] = [];
  const log = createThrottledLog((line) => lines.push(line), { windowMs: 60_000, now: () => clock });
  log.recover("t3", "back");
  assert.deepEqual(lines, [], "no recovery line without a failure");
  log.warn("t3", "down");
  for (let i = 0; i < 5; i++) { clock += 5_000; log.warn("t3", "down"); }
  assert.deepEqual(lines, ["down"]);
  assert.equal(log.failing("t3"), true);
  clock += 60_000;
  log.warn("t3", "down");
  assert.deepEqual(lines, ["down", "down (5 more since the last report)"]);
  log.recover("t3", "back");
  assert.deepEqual(lines.at(-1), "back");
  assert.equal(log.failing("t3"), false);
});

test("an answer from T3 is never transient, whatever its text says", () => {
  const answered = Object.assign(new Error('{"_tag":"ProviderError","message":"upstream timed out"}'), { cause: [{ _tag: "Fail", error: { _tag: "ProviderError" } }] });
  assert.equal(isTransientT3Error(answered), false);
});

test("a shutdown interruption is transient, and a failed socket upgrade is transient and never sent", async () => {
  const { isInterruptOnly } = await import("./t3-transient.mts");
  const { refused } = await import("./model-failover.mts");
  const interrupted = Object.assign(new Error("interrupted"), { cause: [{ _tag: "Interrupt", fiberId: 1 }] });
  assert.equal(isInterruptOnly(interrupted.cause), true);
  assert.equal(isTransientT3Error(interrupted), true);
  assert.equal(refused(interrupted), false, "an interrupted dispatch may have run: not a refusal");
  const mixed = Object.assign(new Error("x"), { cause: [{ _tag: "Interrupt" }, { _tag: "Fail", error: { _tag: "OrchestratorCommandRejectedError" } }] });
  assert.equal(isTransientT3Error(mixed), false);
  assert.equal(refused(mixed), true);
  const upgrade = Object.assign(new Error("T3 socket failed to open"), { name: "T3SocketError", code: "ECONNREFUSED" });
  assert.equal(isTransientT3Error(upgrade), true);
  assert.equal(neverSentToT3(upgrade), true);
});

test("T3Client.connect names a refused socket upgrade so callers treat it as T3 not being up", async () => {
  const { createServer } = await import("node:http");
  const { T3Client } = await import("./t3rpc.mts");
  // Answers the ticket, refuses the upgrade with 503 (T3 still starting).
  const server = createServer((req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ticket: "t" })); });
  server.on("upgrade", (_req, socket) => { socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  try {
    const client = new T3Client({ baseUrl: `http://127.0.0.1:${port}`, token: "x", timeoutMs: 3000 });
    const error = await client.connect().then(() => null, (e: unknown) => e);
    client.close();
    assert.ok(error instanceof Error);
    assert.match((error as Error).message, /^T3 socket failed to open/);
    assert.equal(isTransientT3Error(error), true);
    assert.equal(neverSentToT3(error), true);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
