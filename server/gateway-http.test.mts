import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { sendRequestError } from "./gateway-http.mts";

type Logged = { level: "warn" | "error"; args: unknown[] };

/** One request through a server whose handler throws `err` (after writing headers when `partial`). */
async function failWith(err: unknown, { partial = false } = {}) {
  const logged: Logged[] = [];
  const log = {
    warn: (...args: unknown[]) => { logged.push({ level: "warn", args }); },
    error: (...args: unknown[]) => { logged.push({ level: "error", args }); },
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (partial) { res.writeHead(200, { "content-type": "text/plain" }); res.write("partial "); }
    sendRequestError(req, res, new URL(req.url!, "http://x").pathname, err, log);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/t3/environments/abc/.well-known/t3/environment`);
    return { status: response.status, body: await response.text(), logged };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const httpError = (message: string, status: number) => Object.assign(new Error(message), { status });

test("an expected 4xx HttpError is answered with its status and logged as one line, without a stack", async () => {
  const message = "This machine has no scoped gateway access. Link or authorize this environment.";
  const { status, body, logged } = await failWith(httpError(message, 403));
  assert.equal(status, 403);
  assert.deepEqual(JSON.parse(body), { error: message });
  assert.equal(logged.length, 1);
  assert.equal(logged[0].level, "warn");
  assert.deepEqual(logged[0].args, ["GET", "/t3/environments/abc/.well-known/t3/environment", 403, message]);
  const line = logged[0].args.map(String).join(" ");
  assert.ok(!line.includes("\n"), "a single line");
  assert.ok(!/\bat\s.+:\d+:\d+/u.test(line), "no stack frames");
});

test("a 4xx message spread over several lines still logs as one line", async () => {
  const { status, logged } = await failWith(httpError("first line\n    second line\r\nthird", 409));
  assert.equal(status, 409);
  assert.deepEqual(logged.map((entry) => entry.level), ["warn"]);
  assert.equal(logged[0].args[3], "first line second line third");
});

test("a 5xx HttpError keeps the full error, with its stack, in the log", async () => {
  const err = httpError("T3 Code is unavailable", 503);
  const { status, body, logged } = await failWith(err);
  assert.equal(status, 503);
  assert.deepEqual(JSON.parse(body), { error: "T3 Code is unavailable" });
  assert.equal(logged.length, 1);
  assert.equal(logged[0].level, "error");
  assert.equal(logged[0].args[2], err, "the error object itself, so console prints its stack");
  assert.match(String((logged[0].args[2] as Error).stack), /\n\s+at /u);
});

test("an unexpected error without a status is a 500 logged with its stack", async () => {
  const err = new TypeError("Cannot read properties of undefined");
  const { status, body, logged } = await failWith(err);
  assert.equal(status, 500);
  assert.deepEqual(JSON.parse(body), { error: "Cannot read properties of undefined" });
  assert.deepEqual(logged.map((entry) => entry.level), ["error"]);
  assert.equal(logged[0].args[2], err);
});

test("a status outside 4xx, or one that isn't a number, is never treated as expected", async () => {
  for (const status of [399, 500]) {
    const { logged } = await failWith(httpError("odd", status));
    assert.deepEqual(logged.map((entry) => entry.level), ["error"], `status ${status}`);
  }
  const { logged } = await failWith(Object.assign(new Error("text status"), { status: "404" }));
  assert.deepEqual(logged.map((entry) => entry.level), ["error"]);
});

test("after the headers went out, a failed request is ended rather than answered again", async () => {
  const { status, body, logged } = await failWith(httpError("gone", 404), { partial: true });
  assert.equal(status, 200);
  assert.equal(body, "partial ");
  assert.deepEqual(logged.map((entry) => entry.level), ["warn"]);
});
