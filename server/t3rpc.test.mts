import assert from "node:assert/strict";
import { test } from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import type { WebSocket as WsSocket } from "ws";
import { createFramePartJoiner, createSharedT3Client, parseServerMessage, sanitizeSocketDetail, T3Client, T3TimeoutError } from "./t3rpc.mts";
import { createT3Adapter } from "./t3-adapter.mts";

test("a call on a closed socket fails instead of waiting forever", async () => {
  const client = new T3Client({ baseUrl: "http://127.0.0.1:1", token: "t" });
  const sent: string[] = [];
  // A closed WebSocket drops what is sent without throwing, as Node's does.
  client.ws = { readyState: WebSocket.CLOSED, send: (data: string) => { sent.push(data); } } as unknown as WebSocket;
  await assert.rejects(client.call("orchestration.getThreadProjection", { threadId: "T" }), /socket not open/u);
  assert.deepEqual(sent, []);
  assert.equal(client.pending.size, 0);
});

test("adapter call and dispatch deadlines remove pending entries on the underlying client", async () => {
  const client = new T3Client({ baseUrl: "http://127.0.0.1:1", token: "t" });
  client.ws = { readyState: WebSocket.OPEN, send: () => {} } as unknown as WebSocket;
  const adapter = createT3Adapter({ connect: async () => client, descriptor: async () => null });

  for (let i = 0; i < 6; i++) {
    await assert.rejects(
      adapter.call("orchestration.getThreadProjection", { threadId: `T-${i}` }, 25),
      T3TimeoutError,
    );
  }
  assert.equal(client.pending.size, 0);

  await assert.rejects(
    adapter.dispatch({ type: "thread.stop", threadId: "T" }, 25),
    T3TimeoutError,
  );
  assert.equal(client.pending.size, 0);
});

test("per-call timeout overrides client default for longer calls", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/api/auth/websocket-ticket/rpc" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ticket: "ok" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server, path: "/ws" });
  const timers: ReturnType<typeof setTimeout>[] = [];
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg._tag !== "Request") return;
      if (msg.tag === "slow.ok") {
        timers.push(setTimeout(() => {
          ws.send(JSON.stringify({ _tag: "Exit", requestId: msg.id, exit: { _tag: "Success", value: { ok: true } } }));
        }, 60));
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    wss.close();
    server.closeAllConnections();
    server.close();
  });

  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new T3Client({ baseUrl, token: "secret", timeoutMs: 5_000 });
  await client.connect();
  t.after(() => client.close());
  client.timeoutMs = 25;

  const result = await client.call("slow.ok", {}, 500);
  assert.deepEqual(result, { ok: true });
  assert.equal(client.pending.size, 0);
});

test("createSharedT3Client shares one in-flight connection, closes failed clients, and reconnects after close", async () => {
  let created = 0;
  let closedCount = 0;
  let shouldFail = false;

  const makeStub = () => {
    created++;
    const listeners: Array<() => void> = [];
    const ws = {
      readyState: WebSocket.CONNECTING as number,
      addEventListener: (event: string, fn: () => void) => {
        if (event === "close") listeners.push(fn);
      },
    };
    const stub = {
      ws,
      async connect() {
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (shouldFail) throw new Error("connect failed");
        ws.readyState = WebSocket.OPEN;
      },
      close() {
        closedCount++;
        ws.readyState = WebSocket.CLOSED;
      },
      emitClose() {
        ws.readyState = WebSocket.CLOSED;
        for (const fn of listeners.splice(0)) fn();
      },
    };
    return stub;
  };

  const stubs: ReturnType<typeof makeStub>[] = [];
  const connect = createSharedT3Client(() => {
    const stub = makeStub();
    stubs.push(stub);
    return stub as unknown as T3Client;
  });

  // Eight concurrent callers share a single client instance.
  const clients = await Promise.all(Array.from({ length: 8 }, () => connect()));
  assert.equal(created, 1);
  for (const c of clients) assert.equal(c, stubs[0]);

  // After socket close, a failed reconnect closes the failed client and clears in-flight state.
  stubs[0].emitClose();
  shouldFail = true;
  await Promise.all(Array.from({ length: 3 }, () => assert.rejects(connect(), /connect failed/u)));
  assert.equal(created, 2);
  assert.equal(closedCount, 1);

  // Subsequent callers recover cleanly with one new shared client.
  shouldFail = false;
  const recovered = await Promise.all(Array.from({ length: 4 }, () => connect()));
  assert.equal(created, 3);
  for (const c of recovered) assert.equal(c, stubs[2]);
});

test("a dropped socket fails pending calls with the close code and how long the socket lived", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/api/auth/websocket-ticket/rpc" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ticket: "ok" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server, path: "/ws" });
  // An abrupt end, as T3 does about once a minute: the client sees close code 1006.
  wss.on("connection", (ws) => { ws.on("message", (raw) => { if (JSON.parse(String(raw))._tag === "Request") ws.terminate(); }); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { wss.close(); server.closeAllConnections(); server.close(); });
  const client = new T3Client({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: "secret", timeoutMs: 5_000 });
  await client.connect();
  t.after(() => client.close());
  await assert.rejects(client.call("any.call", {}), /^Error: socket closed 1006 after \d+\.\d s$/u);
  assert.equal(client.pending.size, 0);
});

// T3 Code's frame parts (packages/shared/src/socketFrameParts.ts): every part but the last starts with a record
// separator and is at most 48 KiB of UTF-8 on the wire, never cut inside a surrogate pair.
const PART_BYTES = 48 * 1024;
const PART_PREFIX = "\u001e";
function splitAsT3(frame: string, partBytes = PART_BYTES): string[] {
  if (frame.length * 3 <= partBytes) return [frame];
  const parts: string[] = [];
  let start = 0;
  let bytes = PART_PREFIX.length;
  for (let index = 0; index < frame.length;) {
    const code = frame.charCodeAt(index);
    const next = frame.charCodeAt(index + 1);
    const pair = code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
    const size = pair ? 4 : code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    if (bytes + size > partBytes) {
      parts.push(PART_PREFIX + frame.slice(start, index));
      start = index;
      bytes = PART_PREFIX.length;
    }
    bytes += size;
    index += pair ? 2 : 1;
  }
  return [...parts, frame.slice(start)];
}

/** Each part fits on the wire, holds no half of a surrogate pair, and only the last lacks the prefix. */
function assertWellFormedParts(parts: string[]) {
  parts.forEach((part, i) => {
    assert.ok(Buffer.byteLength(part) <= PART_BYTES, `part ${i} is ${Buffer.byteLength(part)} bytes`);
    assert.equal(Buffer.from(part, "utf8").toString("utf8"), part, `part ${i} splits a surrogate pair`);
    assert.equal(part.startsWith(PART_PREFIX), i < parts.length - 1, `part ${i} prefix`);
  });
}

/** A T3 stand-in: hands out a ticket, records each socket URL, and lets the test drive each connection. */
async function fakeT3(
  t: { after: (fn: () => void) => void },
  onConnection: (ws: WsSocket, url: URL) => void,
  { perMessageDeflate = true, prefix = "" }: { perMessageDeflate?: boolean; prefix?: string } = {},
) {
  const requests: URL[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://t3");
    requests.push(url);
    if (url.pathname === `${prefix}/api/auth/websocket-ticket/rpc` && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ticket: "tkt-do-not-log" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server, path: `${prefix}/ws`, perMessageDeflate });
  const urls: URL[] = [];
  wss.on("connection", (ws, req) => {
    const url = new URL(req.url ?? "/", "http://t3");
    urls.push(url);
    onConnection(ws, url);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { wss.close(); server.closeAllConnections(); server.close(); });
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, urls, requests };
}

const onRequest = (ws: WsSocket, fn: (msg: { id: string; tag: string }) => void) =>
  ws.on("message", (raw) => { const msg = JSON.parse(String(raw)); if (msg._tag === "Request") fn(msg); });
const exitFrame = (id: string, value: unknown) => JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value } });

/** Connects a client to a fake T3 whose answer to every request is `answer`, and collects warnings. */
async function clientAgainst(
  t: Parameters<typeof fakeT3>[0] & { mock: { method: typeof import("node:test").mock.method } },
  answer: (ws: WsSocket, msg: { id: string; tag: string }) => void,
  options: { maxMessageChars?: number } = {},
) {
  const { baseUrl } = await fakeT3(t, (ws) => onRequest(ws, (msg) => answer(ws, msg)));
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args.join(" ")); });
  const client = new T3Client({ baseUrl, token: "secret", timeoutMs: 5_000, ...options });
  await client.connect();
  t.after(() => client.close());
  return { client, warnings };
}

test("the T3 splitter stand-in cuts on UTF-8 bytes and never inside a surrogate pair", () => {
  // Short enough that it cannot reach 48 KiB even at 3 bytes a unit: sent whole.
  assert.deepEqual(splitAsT3("x".repeat(PART_BYTES / 3)), ["x".repeat(PART_BYTES / 3)]);
  // 1 prefix byte + 49,147 ASCII + a 4-byte emoji fills a part exactly.
  const exact = splitAsT3("a".repeat(PART_BYTES - 5) + "😀" + "b".repeat(20_000));
  assert.equal(Buffer.byteLength(exact[0]), PART_BYTES);
  assert.ok(exact[0].endsWith("a😀"));
  assert.equal(exact[1], "b".repeat(20_000));
  // One more ASCII byte and the emoji no longer fits: it moves whole to the next part.
  const moved = splitAsT3("a".repeat(PART_BYTES - 2) + "😀" + "b".repeat(20_000));
  assert.equal(moved[0], PART_PREFIX + "a".repeat(PART_BYTES - 2));
  assert.equal(moved[1], "😀" + "b".repeat(20_000));
  for (const parts of [exact, moved]) assertWellFormedParts(parts);
});

test("frame part joiner rebuilds a message over 4 MiB from 48 KiB parts and passes whole frames through", () => {
  const joiner = createFramePartJoiner();
  assert.equal(joiner.push('{"_tag":"Pong"}'), '{"_tag":"Pong"}');
  const message = exitFrame("1", { threads: "x".repeat(5 * 1024 * 1024) });
  const parts = splitAsT3(message);
  assert.ok(parts.length > 100);
  assertWellFormedParts(parts);
  for (const part of parts.slice(0, -1)) assert.equal(joiner.push(part), null);
  assert.equal(joiner.push(parts.at(-1)!), message);
  assert.equal(joiner.pendingChars, 0);
  // A last part with nothing before it is an ordinary whole message.
  assert.equal(joiner.push('{"a":1}'), '{"a":1}');
});

test("frame part joiner rebuilds multibyte and emoji text exactly", () => {
  const joiner = createFramePartJoiner();
  const message = exitFrame("1", { text: "é中😀a🧑‍🚀".repeat(40_000) });
  const parts = splitAsT3(message);
  assert.ok(parts.length > 10);
  assertWellFormedParts(parts);
  let whole: string | null = null;
  for (const part of parts) whole = joiner.push(part);
  assert.equal(whole, message);
});

test("frame part joiner drops an oversized or abandoned message and keeps working", () => {
  const joiner = createFramePartJoiner(10);
  assert.equal(joiner.push("\u001e12345"), null);
  assert.throws(() => joiner.push("\u001e678901"), /exceeds 10 characters \(11 so far\)/u);
  assert.equal(joiner.pendingChars, 0);
  assert.throws(() => joiner.push("01234567890"), /exceeds 10/u);
  assert.equal(joiner.push("{}"), "{}");
  // A truncated message (parts, then the socket closes) is released by reset.
  assert.equal(joiner.push("\u001eabc"), null);
  assert.equal(joiner.pendingChars, 3);
  joiner.reset();
  assert.equal(joiner.pendingChars, 0);
  assert.equal(joiner.push("[1]"), "[1]");
});

test("frame part joiner rejects empty parts and messages with too many parts", () => {
  const joiner = createFramePartJoiner(1_000, 3);
  // A bare separator would grow the parts list without adding a character.
  assert.throws(() => joiner.push("\u001e"), /empty frame part/u);
  assert.equal(joiner.push("\u001ea"), null);
  assert.throws(() => joiner.push("\u001e"), /empty frame part/u);
  assert.equal(joiner.pendingParts, 0);
  // Three parts in all is the limit; a third part with a separator leaves no room for the last.
  assert.equal(joiner.push("\u001ea"), null);
  assert.equal(joiner.push("\u001eb"), null);
  assert.equal(joiner.push("c"), "abc");
  assert.equal(joiner.push("\u001ea"), null);
  assert.equal(joiner.push("\u001eb"), null);
  assert.throws(() => joiner.push("\u001ec"), /exceeds 3 parts/u);
  assert.equal(joiner.pendingParts, 0);
  // An empty last part ends the message.
  assert.equal(joiner.push("\u001e[1"), null);
  assert.equal(joiner.push("\u001e]"), null);
  assert.equal(joiner.push(""), "[1]");
});

test("sanitizeSocketDetail strips URLs, tickets, bearer tokens and cookies but keeps the cause", () => {
  const text = sanitizeSocketDetail(
    "connect to ws://127.0.0.1:3773/ws?wsTicket=abc123&x=1 failed, Authorization: Bearer sk-live-999 token=t0k ticket: \"tk2\"",
  );
  for (const secret of ["abc123", "sk-live-999", "t0k", "tk2", "127.0.0.1"]) assert.ok(!text.includes(secret), text);
  assert.match(text, /<url> failed, Authorization: Bearer <redacted> token=<redacted> ticket: "<redacted>"/u);
  assert.equal(sanitizeSocketDetail("x".repeat(500)).length, 300);

  const leaky = [
    "Cookie: t3_session=ck-one; theme=dark",
    "Set-Cookie: sid=ck-two; Path=/; HttpOnly",
    "cookie=ck-three",
    "https://user:pw-four@t3.example/ws",
    "access_token=at-five",
    "Basic dXNlcjpwYXNz",
    "connect ECONNREFUSED",
  ].join(" | ");
  const clean = sanitizeSocketDetail(leaky);
  for (const secret of ["ck-one", "dark", "ck-two", "ck-three", "pw-four", "user:", "t3.example", "at-five", "dXNlcjpwYXNz"]) {
    assert.ok(!clean.includes(secret), clean);
  }
  assert.equal(clean, "Cookie: <redacted> | Set-Cookie: <redacted> | cookie=<redacted> | <url> | access_token=<redacted> | Basic <redacted> | connect ECONNREFUSED");
  assert.equal(sanitizeSocketDetail("Max payload size exceeded"), "Max payload size exceeded");
});

test("parseServerMessage accepts T3's envelopes and refuses malformed ones", () => {
  assert.deepEqual(parseServerMessage({ _tag: "Exit", requestId: "7", exit: { _tag: "Success", value: 1 } }), { _tag: "Exit", requestId: "7", exit: { _tag: "Success", value: 1 } });
  assert.deepEqual(parseServerMessage({ _tag: "Chunk", requestId: 3, values: [] }), { _tag: "Chunk", requestId: "3", values: [] });
  assert.deepEqual(parseServerMessage({ _tag: "SomethingNew" }), { _tag: "Unknown" });
  for (const bad of [null, 1, "Exit", [], {}, { _tag: 5 }]) assert.throws(() => parseServerMessage(bad), /not an RPC envelope/u);
  for (const bad of [
    { _tag: "Exit", requestId: "1" },
    { _tag: "Exit", requestId: "1", exit: null },
    { _tag: "Exit", requestId: "1", exit: { _tag: "Maybe" } },
    { _tag: "Exit", exit: { _tag: "Success", value: 1 } },
    { _tag: "Chunk", requestId: "1" },
    { _tag: "Chunk", requestId: "1", values: {} },
    { _tag: "Chunk", requestId: {}, values: [] },
  ]) assert.throws(() => parseServerMessage(bad), /invalid (Exit|Chunk) message/u, JSON.stringify(bad));
});

test("the client asks for frame parts and receives a compressed snapshot over 4 MiB", async (t) => {
  const big = "y".repeat(6 * 1024 * 1024);
  const { baseUrl, urls } = await fakeT3(t, (ws, url) => onRequest(ws, (msg) => {
    const frame = exitFrame(msg.id, { big });
    for (const part of url.searchParams.has("frameParts") ? splitAsT3(frame) : [frame]) ws.send(part);
  }));
  const client = new T3Client({ baseUrl, token: "secret", timeoutMs: 10_000 });
  await client.connect();
  t.after(() => client.close());
  assert.equal(urls[0].searchParams.get("frameParts"), "1");
  const result = await client.call("orchestration.subscribeShell", {});
  assert.equal(result.big.length, big.length);
  assert.equal(client.frames.pendingChars, 0);
  // The socket stays up after the big message, where it used to drop with 1006.
  assert.equal(client.ws.readyState, WebSocket.OPEN);
});

test("emoji and multibyte text split across parts arrives intact", async (t) => {
  const text = "é中😀a🧑‍🚀".repeat(300_000);
  const { client } = await clientAgainst(t, (ws, msg) => { for (const part of splitAsT3(exitFrame(msg.id, { text }))) ws.send(part); });
  assert.equal((await client.call("any.call", {})).text, text);
  assert.equal(client.ws.readyState, WebSocket.OPEN);
});

test("a server without frame parts still works with whole messages", async (t) => {
  // Older T3 servers ignore the parameter and never prefix a frame.
  const { baseUrl } = await fakeT3(t, (ws) => onRequest(ws, (msg) => ws.send(exitFrame(msg.id, { ok: msg.tag }))), { perMessageDeflate: false });
  const client = new T3Client({ baseUrl, token: "secret", timeoutMs: 5_000 });
  await client.connect();
  t.after(() => client.close());
  assert.deepEqual(await client.call("server.getConfig", {}), { ok: "server.getConfig" });
  assert.deepEqual(await client.call("server.getConfig", {}), { ok: "server.getConfig" });
});

test("a base URL with a path, query and fragment still reaches the ticket and socket endpoints", async (t) => {
  const { baseUrl, urls, requests } = await fakeT3(t, (ws) => onRequest(ws, (msg) => ws.send(exitFrame(msg.id, true))), { prefix: "/t3" });
  const client = new T3Client({ baseUrl: `${baseUrl}/t3/?via=proxy#frag`, token: "secret", timeoutMs: 5_000 });
  await client.connect();
  t.after(() => client.close());
  assert.equal(requests[0].pathname, "/t3/api/auth/websocket-ticket/rpc");
  assert.equal(requests[0].searchParams.get("via"), "proxy");
  assert.equal(urls[0].pathname, "/t3/ws");
  assert.equal(urls[0].searchParams.get("via"), "proxy");
  assert.equal(urls[0].searchParams.get("frameParts"), "1");
  assert.equal(urls[0].searchParams.get("wsTicket"), "tkt-do-not-log");
  assert.equal(await client.call("any.call", {}), true);
});

test("a malformed joined message fails pending calls and closes the socket without crashing", async (t) => {
  const { client, warnings } = await clientAgainst(t, (ws) => { ws.send("\u001e{\"_tag\":\"Exit\","); ws.send("not json"); });
  const closed = once(client.ws, "close");
  await assert.rejects(client.call("any.call", {}), /^Error: T3 sent a message that is not JSON \(23 characters\)$/u);
  assert.equal(client.pending.size, 0);
  assert.equal(client.frames.pendingChars, 0);
  await closed;
  assert.ok(warnings.some((line) => line.includes("not JSON")));
});

for (const [name, frame, error] of [
  ["null", () => "null", /not an RPC envelope/u],
  ["an Exit without exit", (id: string) => JSON.stringify({ _tag: "Exit", requestId: id }), /invalid Exit message/u],
  ["a Chunk without values", (id: string) => JSON.stringify({ _tag: "Chunk", requestId: id }), /invalid Chunk message/u],
  // The good Exit in the batch must not settle the call before the bad entry is seen.
  ["a batch with one bad entry", (id: string) => `[${exitFrame(id, "early")},{"_tag":"Exit","requestId":"${id}","exit":7}]`, /invalid Exit message/u],
] as const) {
  test(`${name} from T3 fails the pending call and closes the socket instead of throwing`, async (t) => {
    const { client, warnings } = await clientAgainst(t, (ws, msg) => ws.send(frame(msg.id)));
    const closed = once(client.ws, "close");
    await assert.rejects(client.call("any.call", {}), error);
    assert.equal(client.pending.size, 0);
    await closed;
    assert.ok(warnings.some((line) => error.test(line)), warnings.join("\n"));
  });
}

test("repeated bare separators are refused instead of piling up parts", async (t) => {
  const { client } = await clientAgainst(t, (ws) => { for (let i = 0; i < 1_000; i++) ws.send("\u001e"); });
  const closed = once(client.ws, "close");
  await assert.rejects(client.call("any.call", {}), /^Error: T3 sent an empty frame part$/u);
  assert.equal(client.frames.pendingParts, 0);
  await closed;
});

test("binary frames arrive as ArrayBuffer and are held to the message size limit", async (t) => {
  const { client } = await clientAgainst(t, (ws, msg) => {
    ws.send(Buffer.from(exitFrame(msg.id, msg.tag === "big" ? "z".repeat(200) : "small")));
  }, { maxMessageChars: 100 });
  assert.equal(client.ws.binaryType, "arraybuffer");
  assert.equal(await client.call("small", {}), "small");
  const closed = once(client.ws, "close");
  await assert.rejects(client.call("big", {}), /^Error: T3 binary message exceeds 100 bytes \(\d+\)$/u);
  await closed;
});

test("a binary frame the client cannot read, or one inside a split message, closes the socket cleanly", async (t) => {
  // As Blob (binaryType changed after connect), the frame cannot be read in order.
  const blob = await clientAgainst(t, (ws, msg) => ws.send(Buffer.from(exitFrame(msg.id, 1))));
  blob.client.ws.binaryType = "blob";
  await assert.rejects(blob.client.call("any.call", {}), /^Error: T3 sent a binary frame this client cannot read \(Blob\)$/u);

  const mixed = await clientAgainst(t, (ws, msg) => { ws.send("\u001e{"); ws.send(Buffer.from(exitFrame(msg.id, 1))); });
  await assert.rejects(mixed.client.call("any.call", {}), /^Error: T3 sent a binary frame inside a split message$/u);
  assert.equal(mixed.client.frames.pendingParts, 0);

  const notUtf8 = await clientAgainst(t, (ws) => ws.send(Buffer.from([0x7b, 0xff, 0x7d])));
  await assert.rejects(notUtf8.client.call("any.call", {}), /^Error: T3 sent a binary message that is not UTF-8 \(3 bytes\)$/u);
});

test("a stream handler that throws ends only its stream; the socket stays up", async (t) => {
  const interrupts: string[] = [];
  const { baseUrl } = await fakeT3(t, (ws) => ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg._tag === "Interrupt") interrupts.push(msg.requestId);
    if (msg._tag !== "Request") return;
    if (msg.tag === "watch") ws.send(JSON.stringify({ _tag: "Chunk", requestId: msg.id, values: [1] }));
    else ws.send(exitFrame(msg.id, "still here"));
  }));
  t.mock.method(console, "warn", () => {});
  const client = new T3Client({ baseUrl, token: "secret", timeoutMs: 5_000 });
  await client.connect();
  t.after(() => client.close());
  const stream = client.stream("watch", {}, () => { throw new Error("consumer bug"); });
  await assert.rejects(stream.done, /^Error: consumer bug$/u);
  assert.equal(client.ws.readyState, WebSocket.OPEN);
  assert.equal(await client.call("other", {}), "still here");
  assert.deepEqual(interrupts, ["1"]);
});

test("parts cut off by a drop are released and a reconnect starts clean", async (t) => {
  let connections = 0;
  let firstSocket: WsSocket | undefined;
  const { baseUrl } = await fakeT3(t, (ws) => {
    const first = ++connections === 1;
    if (first) firstSocket = ws;
    onRequest(ws, (msg) => ws.send(first ? "\u001e" + "z".repeat(1000) : exitFrame(msg.id, { fresh: true })));
  });
  const connect = createSharedT3Client(() => new T3Client({ baseUrl, token: "secret", timeoutMs: 5_000 }));
  const first = await connect();
  // The client's own listener runs first, so once this fires the part is held.
  const partReceived = once(first.ws, "message");
  const pendingDuringCall = first.call("any.call", {});
  await partReceived;
  assert.equal(first.frames.pendingChars, 1000);
  firstSocket!.terminate();
  await assert.rejects(pendingDuringCall, /^Error: socket closed 1006 after \d+\.\d s$/u);
  assert.equal(first.frames.pendingChars, 0);
  const second = await connect();
  t.after(() => second.close());
  assert.notEqual(second, first);
  assert.deepEqual(await second.call("any.call", {}), { fresh: true });
});

test("a close reason carrying credentials is stripped from the error but keeps the cause", async (t) => {
  const reason = "Bearer sk-f1 ticket=tk-f2 token=to-f3 Cookie: sid=ck-f4 ws://u:pw-f5@h/x ECONNREFUSED";
  assert.ok(Buffer.byteLength(reason) <= 123);
  const { client } = await clientAgainst(t, (ws) => ws.close(4001, reason));
  const error = await client.call("any.call", {}).then(() => assert.fail("call should fail"), (e: Error) => e);
  for (const secret of ["sk-f1", "tk-f2", "to-f3", "ck-f4", "pw-f5", "u:", "ws://"]) assert.ok(!error.message.includes(secret), error.message);
  assert.match(error.message, /^socket closed 4001 Bearer <redacted> ticket=<redacted> token=<redacted> Cookie: <redacted> <url> ECONNREFUSED after \d+\.\d s$/u);
});

test("a socket error after open is logged without the ticket, token or URL", async (t) => {
  // A frame with a reserved opcode makes Node's WebSocket fail the connection after the open.
  const { baseUrl } = await fakeT3(t, (ws) => onRequest(ws, () => {
    (ws as unknown as { _socket: import("node:net").Socket })._socket.write(Buffer.from([0x83, 0x00]));
  }));
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args.join(" ")); });
  const client = new T3Client({ baseUrl, token: "secret-token-do-not-log", timeoutMs: 5_000 });
  await client.connect();
  t.after(() => client.close());
  // Also fire a post-open error event whose own detail carries credentials so redaction is exercised directly.
  const leaked = new Error('password="two words" cookie=first; other=second Bearer sk-post ticket=tk-post ws://u:pw@h/ws ECONNREFUSED');
  client.ws!.dispatchEvent(Object.assign(new Event("error"), { error: leaked, message: leaked.message }));
  const direct = warnings.find((w) => w.includes("ECONNREFUSED"));
  assert.ok(direct, warnings.join("\n"));
  for (const secret of ["two", "words", "first", "second", "sk-post", "tk-post", "pw@h", "ws://"]) assert.ok(!direct.includes(secret), direct);
  await assert.rejects(client.call("any.call", {}), /^Error: socket closed \d+/u);
  const line = warnings.find((w) => w.startsWith("[t3rpc] socket error after ") && w !== direct);
  assert.ok(line, warnings.join("\n"));
  for (const secret of ["tkt-do-not-log", "secret-token-do-not-log", "127.0.0.1", "ws://"]) assert.ok(!line.includes(secret), line);
});

test("sanitizeSocketDetail redacts quoted multi-word values and semicolon cookie chains", () => {
  const out = sanitizeSocketDetail('password="two words" secret=\'alpha beta\' cookie=first; other=second ECONNREFUSED');
  for (const secret of ["two", "words", "alpha", "beta", "first", "second"]) assert.ok(!out.includes(secret), out);
  assert.equal(out, 'password="<redacted>" secret=\'<redacted>\' cookie=<redacted> ECONNREFUSED');
});

test("sanitizeSocketDetail stays linear on an unclosed quote with repeated backslashes", () => {
  const escaped = sanitizeSocketDetail('password="a\\"b\\\\c" ECONNREFUSED');
  assert.equal(escaped, 'password="<redacted>" ECONNREFUSED');

  const adversarial = `password="${"\\".repeat(200)}`;
  const start = performance.now();
  const out = sanitizeSocketDetail(adversarial);
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 250, `sanitizeSocketDetail took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(out.length, adversarial.length);
});

test("T3Client.http preserves query parameters on path alongside baseUrl query", async (t) => {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url ?? "");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/prefix?base=1#frag`;
  const client = new T3Client({ baseUrl, token: "secret", timeoutMs: 5_000 });
  const body = await client.http("/api/items?foo=1&bar=two#ignored");
  assert.deepEqual(body, { ok: true });
  assert.deepEqual(seen, ["/prefix/api/items?base=1&foo=1&bar=two"]);
});

test("a stream handler throwing Object.create(null) rejects its stream without dropping other calls", async (t) => {
  const { client } = await clientAgainst(t, (ws, req) => {
    if (req.tag === "stream.nullproto") {
      ws.send(JSON.stringify([{ _tag: "Chunk", requestId: req.id, values: [1] }]));
    } else if (req.tag === "other.call") {
      ws.send(JSON.stringify([{ _tag: "Exit", requestId: req.id, exit: { _tag: "Success", value: { ok: true } } }]));
    }
  });
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args.join(" ")); });
  const thrown = Object.create(null) as Record<string, unknown>;
  const { done } = client.stream("stream.nullproto", {}, () => { throw thrown; });
  const err = await done.then(() => assert.fail("stream should reject"), (e: unknown) => e);
  assert.equal(err, thrown);
  assert.deepEqual(await client.call("other.call", {}), { ok: true });
});

test("a deeply nested Exit failure cause rejects cleanly without stack overflow", async (t) => {
  let nested: Record<string, unknown> = { _tag: "Fail", error: "leaf" };
  for (let i = 0; i < 200; i++) nested = { failures: [nested] };
  const { client } = await clientAgainst(t, (ws, req) => {
    if (req.tag === "deep.fail") {
      ws.send(JSON.stringify([{ _tag: "Exit", requestId: req.id, exit: { _tag: "Failure", cause: nested } }]));
    } else if (req.tag === "after.deep") {
      ws.send(JSON.stringify([{ _tag: "Exit", requestId: req.id, exit: { _tag: "Success", value: { ok: true } } }]));
    }
  });
  await assert.rejects(client.call("deep.fail", {}), /\[nested cause\]/u);
  assert.deepEqual(await client.call("after.deep", {}), { ok: true });
});

test("intentional close does not log a socket error when the peer drops TCP before finishing the close handshake", async (t) => {
  // Reproduces Node 24 undici #onSocketClose firing a bare TypeError ErrorEvent right before close 1006
  // when client.close() is followed immediately by peer shutdown (no WebSocket close frame returned).
  const { baseUrl } = await fakeT3(t, (ws) => {
    ws.on("message", (raw) => {
      if (JSON.parse(String(raw))._tag === "Eof") ws.terminate();
    });
  });
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args.join(" ")); });
  const client = new T3Client({ baseUrl, token: "secret", timeoutMs: 5_000 });
  await client.connect();
  t.after(() => client.close());
  const closed = once(client.ws, "close");
  client.close();
  // Also dispatch a synthetic bare TypeError error event on the closing socket so this asserts on Node 22 too.
  client.ws.dispatchEvent(Object.assign(new Event("error"), { error: new TypeError(), message: "" }));
  await closed;
  assert.deepEqual(warnings, []);
});

test("dropping a malformed message does not log a second socket error if the peer tears down TCP mid-close", async (t) => {
  const { baseUrl } = await fakeT3(t, (ws) => {
    // ws answers the client's close frame through close(): drop TCP there instead of finishing the handshake.
    ws.close = () => ws.terminate();
    onRequest(ws, () => ws.send("not json"));
  });
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args.join(" ")); });
  const client = new T3Client({ baseUrl, token: "secret", timeoutMs: 5_000 });
  await client.connect();
  t.after(() => client.close());
  const closed = once(client.ws, "close");
  await assert.rejects(client.call("any.call", {}), /not JSON/u);
  client.ws.dispatchEvent(Object.assign(new Event("error"), { error: new TypeError(), message: "" }));
  await closed;
  assert.equal(warnings.filter((line) => line.startsWith("[t3rpc] socket error")).length, 0, warnings.join("\n"));
  assert.equal(warnings.filter((line) => line.includes("not JSON")).length, 1, warnings.join("\n"));
});
