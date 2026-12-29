import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { createServer, get as httpGet, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import WebSocket, { WebSocketServer } from "ws";
import { startFakeT3 } from "../scripts/fixture-t3.mts";
import { addLocalProfile, addProfile, createProfileT3Guard, editProfile, profileConnections, readProfileStartupToken, readProfiles, renewProfileToken, startProfileGateways, withProfilesLock, writeBoundToken, writeExclusiveSync } from "./profiles.mts";
import { T3Client, environmentCheckFailure } from "./t3rpc.mts";
import { createVerifiedT3Agent, createVerifiedT3Dispatcher, parseHttpResponse, resolveBuiltinAgentConstructor } from "./verified-t3-connection.mts";

// This file's own range of managed T3 ports: other files and checkouts run at the same time and scan too.
process.env.THREEBOT_MANAGED_T3_FIRST_PORT ??= String(10_000 + (process.pid % 2_000) * 10);

type Seen = { path: string; credentialed: boolean };

async function fixtureRoot(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-verified-t3-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** An HTTP server answering as T3 environment `environmentId`, noting each request and the socket it came on. */
async function environmentServer(environmentId: string, port = 0, { chunked = false, close = false } = {}) {
  const seen: { path: string; authorization?: string; socket: Socket }[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    seen.push({ path: req.url!, authorization: req.headers.authorization, socket: req.socket });
    const body = req.url!.endsWith("/.well-known/t3/environment") ? JSON.stringify({ environmentId }) : JSON.stringify({ ok: true });
    if (close) res.setHeader("connection", "close");
    if (chunked) { res.writeHead(200, { "content-type": "application/json" }); res.write(body.slice(0, 5)); res.end(body.slice(5)); }
    else res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return {
    seen, port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

const credentialedFetch = (url: string, dispatcher?: unknown) =>
  fetch(url, { headers: { authorization: "Bearer profile-secret" }, ...(dispatcher ? { dispatcher } : {}) } as RequestInit);

test("parseHttpResponse reads a Content-Length or chunked response and refuses one it can't reuse", () => {
  const plain = Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
  assert.deepEqual({ ...parseHttpResponse(plain)!, headers: undefined }, { end: plain.length, status: 200, headers: undefined, body: Buffer.from("{}") });
  assert.equal(parseHttpResponse(plain.subarray(0, plain.length - 1)), null, "waits for the rest of the body");
  assert.equal(parseHttpResponse(Buffer.from("HTTP/1.1 200 OK\r\nContent-Le")), null, "waits for the rest of the head");
  const chunked = Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3;x=y\r\n{\"a\r\n4\r\n\":1}\r\n0\r\nTrailer: z\r\n\r\n");
  const parsed = parseHttpResponse(chunked)!;
  assert.equal(parsed.end, chunked.length);
  assert.equal(parsed.body.toString(), "{\"a\":1}");
  assert.equal(parseHttpResponse(chunked.subarray(0, chunked.length - 2)), null, "waits for the closing empty line");
  assert.throws(() => parseHttpResponse(Buffer.from("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}")), /closes the connection/);
  assert.throws(() => parseHttpResponse(Buffer.from("HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\n{}")), /closes the connection/);
  assert.ok(parseHttpResponse(Buffer.from("HTTP/1.0 200 OK\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\n{}")));
  assert.throws(() => parseHttpResponse(Buffer.from("HTTP/1.1 200 OK\r\n\r\n{}")), /no usable length/);
  assert.throws(() => parseHttpResponse(Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n\r\n")), /transfer encoding/);
  assert.throws(() => parseHttpResponse(Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 2\r\n\r\n2\r\n{}\r\n0\r\n\r\n")), /conflicting/);
  assert.throws(() => parseHttpResponse(Buffer.from("SSH-2.0-OpenSSH\r\n\r\n")), /not an HTTP/);
  assert.throws(() => parseHttpResponse(Buffer.from(`HTTP/1.1 200 OK\r\nContent-Length: ${128 * 1024}\r\n\r\n`)), /too large/);
  assert.throws(() => parseHttpResponse(Buffer.alloc(20 * 1024, 0x61)), /too large/);
  assert.throws(() => parseHttpResponse(Buffer.from(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0;${"x".repeat(100 * 1024)}`)), /too large/);
});

test("a verified connection proves its environment on the same socket that then carries the token", async (t) => {
  for (const chunked of [false, true]) {
    const server = await environmentServer("work", 0, { chunked });
    const dispatcher = createVerifiedT3Dispatcher(`http://127.0.0.1:${server.port}`, "work");
    t.after(async () => { await dispatcher.close(); await server.close(); });
    for (const path of ["/api/projects", "/api/other", "/api/third", "/api/fourth"]) {
      const response = await credentialedFetch(`http://127.0.0.1:${server.port}${path}`, dispatcher);
      assert.equal(response.status, 200);
      await response.arrayBuffer();
    }
    // undici may open a second connection; whichever socket carries the token asked first, and only once.
    const bySocket = new Map<Socket, string[]>();
    for (const entry of server.seen) bySocket.set(entry.socket, [...(bySocket.get(entry.socket) ?? []), `${entry.path} ${entry.authorization ?? "-"}`]);
    for (const requests of bySocket.values()) {
      assert.equal(requests[0], "/.well-known/t3/environment -", `chunked: ${chunked}: ${requests.join(", ")}`);
      assert.ok(requests.slice(1).every((request) => request.endsWith(" Bearer profile-secret")), `chunked: ${chunked}: ${requests.join(", ")}`);
    }
    assert.equal(server.seen.filter((entry) => entry.authorization).length, 4);
    assert.ok(server.seen.length - 4 < 4, "a verified socket is reused, not checked again for every request");
  }
});

test("a server that took the address after the environment check never receives the token", async (t) => {
  const root = await fixtureRoot(t);
  const original = await environmentServer("work");
  const port = original.port;
  const url = `http://127.0.0.1:${port}`;
  const guard = createProfileT3Guard(url, "work");
  const dispatcher = createVerifiedT3Dispatcher(url, "work");
  t.after(() => dispatcher.close());
  // The check passes against the real environment...
  assert.equal((await guard()).environmentId, "work");
  // ...and then another environment takes the address before the request goes out.
  await original.close();
  const replacement: Seen[] = [];
  const other = await startFakeT3(root, port, { environmentId: "someone-else", observeRequest: ({ path, credentialed }) => replacement.push({ path, credentialed }) });
  t.after(() => other.close());

  const refused = await credentialedFetch(`${url}/api/projects`, dispatcher).then(() => null, (error: unknown) => error);
  assert.ok(refused, "the request was refused");
  assert.equal(environmentCheckFailure(refused)?.status, 409);
  assert.deepEqual(replacement, [{ path: "/.well-known/t3/environment", credentialed: false }]);

  // Without the verified connection the same request does reach the newcomer: the window is real.
  const leaked = await credentialedFetch(`${url}/api/projects`);
  await leaked.arrayBuffer();
  assert.ok(replacement.some((entry) => entry.credentialed), "an unverified connection carries the token to whoever answers");
});

/** A minimal T3-like HTTP + WebSocket server that records every HTTP request and WS upgrade with its TCP socket. */
async function socketTrackingT3(identityForProbe: (probeIndex: number) => string) {
  let probes = 0;
  const events: { kind: "http" | "upgrade"; path: string; credentialed: boolean; socket: Socket }[] = [];
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    events.push({ kind: "http", path: url.pathname, credentialed: Boolean(req.headers.authorization), socket: req.socket });
    if (url.pathname === "/.well-known/t3/environment") {
      const body = JSON.stringify({ environmentId: identityForProbe(++probes), label: "Tracked T3", serverVersion: "fixture" });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
      return;
    }
    if (url.pathname === "/api/auth/session") {
      const body = JSON.stringify({ authenticated: true });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
      return;
    }
    if (url.pathname === "/api/auth/websocket-ticket/rpc") {
      const body = JSON.stringify({ ticket: "ticket-1" });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
      return;
    }
    const body = JSON.stringify({ ok: true });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
  });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    events.push({
      kind: "upgrade",
      path: url.pathname,
      credentialed: Boolean(req.headers.authorization) || url.searchParams.has("wsTicket"),
      socket: socket as Socket,
    });
    wss.handleUpgrade(req, socket, head, (ws) => { ws.on("message", () => {}); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    events,
    close: async () => {
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
    },
  };
}

test("T3Client signs in and opens its socket only over connections that reach its environment", async (t) => {
  const srv = await socketTrackingT3(() => "work");
  t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.port}`;
  const dispatcher = createVerifiedT3Dispatcher(url, "work");
  t.after(() => dispatcher.close());
  const client = new T3Client({ baseUrl: url, token: "fixture-only", dispatcher, timeoutMs: 5_000 });
  await client.connect();
  client.close();
  const upgrade = srv.events.find((entry) => entry.kind === "upgrade" && entry.path === "/ws");
  assert.ok(upgrade && upgrade.credentialed, "WebSocket upgrade reached the server");
  const wsSocketEvents = srv.events.filter((entry) => entry.socket === upgrade.socket);
  assert.equal(wsSocketEvents[0]?.kind, "http");
  assert.equal(wsSocketEvents[0]?.path, "/.well-known/t3/environment");
  assert.equal(wsSocketEvents[0]?.credentialed, false);
  assert.equal(wsSocketEvents.at(-1)?.kind, "upgrade", "the WebSocket upgrade rode the already-verified socket");

  // Ticket issuance succeeds on probe #1 ("work"), then the address changes hands before the WS opens (probe #2).
  const swapped = await socketTrackingT3((n) => (n === 1 ? "work" : "someone-else"));
  t.after(() => swapped.close());
  const swappedUrl = `http://127.0.0.1:${swapped.port}`;
  const swapDispatcher = createVerifiedT3Dispatcher(swappedUrl, "work");
  t.after(() => swapDispatcher.close());
  const refusedClient = new T3Client({ baseUrl: swappedUrl, token: "fixture-only", dispatcher: swapDispatcher, timeoutMs: 5_000 });
  await assert.rejects(
    refusedClient.connect(),
    (error: unknown) => environmentCheckFailure(error)?.status === 409,
    "WebSocket-only environment swap preserves the 409 verification failure",
  );
  assert.ok(swapped.events.some((entry) => entry.path === "/api/auth/websocket-ticket/rpc"), "ticket step completed first");
  assert.deepEqual(swapped.events.filter((entry) => entry.kind === "upgrade"), [], "the replacement never saw the WS upgrade or ticket");
});

test("setGlobalDispatcher verifies both plain fetch and Node global WebSocket on the same socket", async (t) => {
  const previous = getGlobalDispatcher();
  t.after(() => setGlobalDispatcher(previous));

  const srv = await socketTrackingT3(() => "work");
  t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.port}`;
  const dispatcher = createVerifiedT3Dispatcher(url, "work");
  t.after(() => dispatcher.close());
  setGlobalDispatcher(dispatcher);

  const response = await credentialedFetch(`${url}/api/projects`);
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  await new Promise<void>((resolve, reject) => {
    const ws = new globalThis.WebSocket(`ws://127.0.0.1:${srv.port}/ws?wsTicket=ticket-global`);
    ws.addEventListener("open", () => { ws.close(); resolve(); }, { once: true });
    ws.addEventListener("error", () => reject(new Error("global WebSocket failed to open")), { once: true });
  });
  const upgrade = srv.events.find((entry) => entry.kind === "upgrade" && entry.path === "/ws");
  assert.ok(upgrade, "global WebSocket opened");
  const wsSocketEvents = srv.events.filter((entry) => entry.socket === upgrade.socket);
  assert.equal(wsSocketEvents[0]?.path, "/.well-known/t3/environment");
  assert.equal(wsSocketEvents[0]?.credentialed, false);

  // Swap the global dispatcher to expect a different environment: neither plain fetch nor plain WebSocket sends credentials.
  const wrongSrv = await socketTrackingT3(() => "someone-else");
  t.after(() => wrongSrv.close());
  const wrongDispatcher = createVerifiedT3Dispatcher(`http://127.0.0.1:${wrongSrv.port}`, "work");
  t.after(() => wrongDispatcher.close());
  setGlobalDispatcher(wrongDispatcher);

  const refused = await credentialedFetch(`http://127.0.0.1:${wrongSrv.port}/api/projects`).then(() => null, (err: unknown) => err);
  assert.equal(environmentCheckFailure(refused)?.status, 409);
  await new Promise<void>((resolve, reject) => {
    const ws = new globalThis.WebSocket(`ws://127.0.0.1:${wrongSrv.port}/ws?wsTicket=leaked`);
    ws.addEventListener("open", () => { ws.close(); reject(new Error("global WebSocket opened on wrong environment")); }, { once: true });
    ws.addEventListener("error", () => resolve(), { once: true });
  });
  assert.deepEqual(wrongSrv.events.filter((entry) => entry.credentialed), []);
  assert.deepEqual(wrongSrv.events.filter((entry) => entry.kind === "upgrade"), []);
});

test("the ws proxies' agent opens an upgrade only after the socket proved its environment", async (t) => {
  const root = await fixtureRoot(t);
  const seen: Seen[] = [];
  const work = await startFakeT3(root, 0, { environmentId: "work", observeRequest: ({ path, credentialed }) => seen.push({ path, credentialed }) });
  t.after(() => work.close());
  const open = (port: number, agent: ReturnType<typeof createVerifiedT3Agent>) => new Promise<string>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?orchestrationProtocol=2`, { headers: { authorization: "Bearer fixture-only" }, agent });
    ws.once("open", () => { ws.close(); resolve("open"); });
    ws.once("unexpected-response", (_req, res) => { res.resume(); resolve(`HTTP ${res.statusCode}`); });
    ws.once("error", (error) => resolve((error as Error & { status?: number }).status === 409 ? "refused 409" : `error ${error.message}`));
  });
  assert.equal(await open(work.port, createVerifiedT3Agent(`http://127.0.0.1:${work.port}`, "work")), "open");
  assert.deepEqual(seen.slice(0, 2).map((entry) => entry.path), ["/.well-known/t3/environment", "/ws"]);

  const otherSeen: Seen[] = [];
  const other = await startFakeT3(root, 0, { environmentId: "someone-else", observeRequest: ({ path, credentialed }) => otherSeen.push({ path, credentialed }) });
  t.after(() => other.close());
  assert.equal(await open(other.port, createVerifiedT3Agent(`http://127.0.0.1:${other.port}`, "work")), "refused 409");
  assert.deepEqual(otherSeen, [{ path: "/.well-known/t3/environment", credentialed: false }]);
  // The agent belongs to one address: it never connects anywhere else.
  assert.match(await open(other.port, createVerifiedT3Agent(`http://127.0.0.1:${work.port}`, "work")), /^error /);
  assert.equal(otherSeen.length, 1);
});

test("the verified dispatcher leaves every other origin alone", async (t) => {
  const guarded = await environmentServer("work");
  const elsewhere = await environmentServer("not-a-t3");
  const dispatcher = createVerifiedT3Dispatcher(`http://127.0.0.1:${guarded.port}`, "work");
  t.after(async () => { await dispatcher.close(); await guarded.close(); await elsewhere.close(); });
  const response = await credentialedFetch(`http://127.0.0.1:${elsewhere.port}/api/projects`, dispatcher);
  await response.arrayBuffer();
  assert.deepEqual(elsewhere.seen.map((entry) => entry.path), ["/api/projects"], "no environment check on another origin");
  assert.deepEqual(guarded.seen, []);
});

test("an environment that closes the connection after answering is refused rather than trusted", async (t) => {
  const server = await environmentServer("work", 0, { close: true });
  const dispatcher = createVerifiedT3Dispatcher(`http://127.0.0.1:${server.port}`, "work");
  t.after(async () => { await dispatcher.close(); await server.close(); });
  const refused = await credentialedFetch(`http://127.0.0.1:${server.port}/api/projects`, dispatcher).then(() => null, (error: unknown) => error);
  assert.equal(environmentCheckFailure(refused)?.status, 503);
  assert.deepEqual(server.seen.map((entry) => entry.path), ["/.well-known/t3/environment"]);
});

test("connection failures to a guarded origin map to 503 unavailable while keeping the underlying cause", async (t) => {
  const closed = createNetServer();
  closed.listen(0, "127.0.0.1");
  await once(closed, "listening");
  const port = (closed.address() as AddressInfo).port;
  await new Promise<void>((resolve) => closed.close(() => resolve()));

  const dispatcher = createVerifiedT3Dispatcher(`http://127.0.0.1:${port}`, "work");
  t.after(() => dispatcher.close());
  const refused = await credentialedFetch(`http://127.0.0.1:${port}/api/projects`, dispatcher).then(() => null, (error: unknown) => error);
  const mapped = environmentCheckFailure(refused);
  assert.equal(mapped?.status, 503);
  assert.ok(mapped?.cause, "preserves the underlying connection error as cause");
});

test("profileConnections and renewProfileToken never leak tokens when the address changes hands after the descriptor check", async (t) => {
  const root = await fixtureRoot(t);
  const t3Personal = await startFakeT3(root, 0, { environmentId: "env-personal", tokens: ["tok-personal"] });
  t.after(() => t3Personal.close());

  // Probe #1 (initial addProfile / descriptor read) says "env-work"; once switched, later probes say "env-replacement".
  let switched = false;
  const swapped = await socketTrackingT3(() => (switched ? "env-replacement" : "env-work"));
  t.after(() => swapped.close());
  const workUrl = `http://127.0.0.1:${swapped.port}`;

  await addProfile({
    home: root,
    primaryPort: 42_000,
    primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
    primaryToken: "tok-personal",
    id: "work",
    name: "Work",
    port: 42_010,
    t3Url: workUrl,
    token: "tok-work-secret",
  });

  // Simulate TOCTOU: descriptor read #1 sees "env-work", then immediately the server flips to "env-replacement" before /api/auth/session.
  let probeCounter = 0;
  const toctouServer = await socketTrackingT3(() => (++probeCounter === 1 ? "env-work" : "env-replacement"));
  t.after(() => toctouServer.close());
  const toctouUrl = `http://127.0.0.1:${toctouServer.port}`;
  const connections = await profileConnections({
    home: root,
    profiles: [{ id: "work", name: "Work", port: 42_010, t3Url: toctouUrl, environmentId: "env-work" }],
    current: "personal",
    t3Url: `http://127.0.0.1:${t3Personal.port}`,
    token: "tok-personal",
  });
  assert.equal(connections.work?.status, "different-environment");
  assert.deepEqual(toctouServer.events.filter((entry) => entry.credentialed), [], "profileConnections sent no token to the replacement");

  // Same TOCTOU window between /api/auth/session (succeeds on socket 1) and unreadyProvidersFor (connects on socket 2).
  let diagProbes = 0;
  let diagSwapped = false;
  const diagSeen: { path: string; credentialed: boolean; afterSwap: boolean }[] = [];
  const diagServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    diagSeen.push({ path: url.pathname, credentialed: Boolean(req.headers.authorization), afterSwap: diagSwapped });
    if (url.pathname === "/.well-known/t3/environment") {
      const id = ++diagProbes <= 2 ? "env-work" : "env-replacement";
      const body = JSON.stringify({ environmentId: id, label: "Diag T3", serverVersion: "fixture" });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
      return;
    }
    if (url.pathname === "/api/auth/session") {
      diagSwapped = true;
      const body = JSON.stringify({ authenticated: true });
      // Force undici to open a new connection for unreadyProvidersFor so the swap is exercised on socket 2.
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body), connection: "close" }).end(body);
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "content-length": 2 }).end("{}");
  });
  diagServer.listen(0, "127.0.0.1");
  await once(diagServer, "listening");
  t.after(() => new Promise<void>((resolve) => { diagServer.close(() => resolve()); diagServer.closeAllConnections(); }));
  const diagResult = await profileConnections({
    home: root,
    profiles: [{ id: "work", name: "Work", port: 42_010, t3Url: `http://127.0.0.1:${(diagServer.address() as AddressInfo).port}`, environmentId: "env-work" }],
    current: "personal",
    t3Url: `http://127.0.0.1:${t3Personal.port}`,
    token: "tok-personal",
  });
  assert.equal(diagResult.work?.status, "different-environment", "confirmed 409 during provider diagnostics is not masked as connected");
  assert.deepEqual(diagSeen.filter((entry) => entry.afterSwap && entry.credentialed), [], "unreadyProvidersFor sent no token after the address changed hands");

  // And renewProfileToken also rejects when the address swaps between /api/auth/session and unreadyProvidersFor.
  diagProbes = 0;
  diagSwapped = false;
  const diagRenewHome = await fixtureRoot(t);
  await mkdir(path.join(diagRenewHome, "profiles", "work"), { recursive: true });
  await writeFile(path.join(diagRenewHome, "profiles.json"), JSON.stringify([
    { id: "work", name: "Work", port: 42_011, t3Url: `http://127.0.0.1:${(diagServer.address() as AddressInfo).port}`, environmentId: "env-work" },
  ]));
  await assert.rejects(
    renewProfileToken(diagRenewHome, 42_000, "work", "tok-diag-renew", "tok-personal"),
    /different T3 Code environment/,
  );

  // Same TOCTOU window on standalone renewProfileToken: descriptor read sees "env-work", then swaps before /api/auth/session.
  let renewProbes = 0;
  const renewServer = await socketTrackingT3(() => (++renewProbes === 1 ? "env-work" : "env-replacement"));
  t.after(() => renewServer.close());
  const renewHome = await fixtureRoot(t);
  await mkdir(path.join(renewHome, "profiles", "work"), { recursive: true });
  await writeFile(path.join(renewHome, "profiles.json"), JSON.stringify([
    { id: "work", name: "Work", port: 42_012, t3Url: `http://127.0.0.1:${renewServer.port}`, environmentId: "env-work" },
  ]));
  await assert.rejects(
    renewProfileToken(renewHome, 42_000, "work", "tok-renew-secret", "tok-personal"),
    /different T3 Code environment/,
  );
  assert.deepEqual(renewServer.events.filter((entry) => entry.credentialed), [], "renewProfileToken sent no token to the replacement");
});

test("addLocalProfile rejects managed provisioning when the address changes environment identity before sign-in", async (t) => {
  const root = await fixtureRoot(t);
  const t3Personal = await startFakeT3(root, 0, { environmentId: "managed-personal", tokens: ["tok-personal"] });
  t.after(() => t3Personal.close());

  // Fake t3 binary: reports "managed-original" during readiness + token issuance, then flips to "managed-impostor"
  // once `auth` has issued the token, recording whether any credentialed request ever arrived after the flip.
  const tokenLog = path.join(root, "impostor-creds.log");
  const fakeT3 = path.join(root, "fake-t3-swap.mjs");
  await writeFile(fakeT3, `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (args[0] === "serve") {
  const port = Number(flag("--port") || 4774);
  const baseDir = flag("--base-dir") || process.cwd();
  mkdirSync(baseDir, { recursive: true });
  const flipped = path.join(baseDir, "flipped");
  const server = createServer((req, res) => {
    const isFlipped = existsSync(flipped);
    if (isFlipped && req.headers.authorization) appendFileSync(${JSON.stringify(tokenLog)}, req.url + "\\n");
    if (req.url === "/.well-known/t3/environment") {
      const body = JSON.stringify({ environmentId: isFlipped ? "managed-impostor" : "managed-original", label: "Managed", serverVersion: "fixture" });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
      return;
    }
    const body = JSON.stringify({ authenticated: true });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
  });
  server.listen(port, "127.0.0.1");
  const shutdown = () => { server.close(() => process.exit(0)); server.closeAllConnections(); };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else if (args[0] === "auth") {
  const baseDir = flag("--base-dir") || process.cwd();
  writeFileSync(path.join(baseDir, "flipped"), "1");
  console.log("managed-issued-secret");
} else {
  process.exit(2);
}
`, "utf8");
  await chmod(fakeT3, 0o755);

  await assert.rejects(
    addLocalProfile({
      home: root,
      primaryPort: 42_100,
      primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
      primaryToken: "tok-personal",
      id: "swapped",
      name: "Swapped",
      color: undefined,
      avatar: undefined,
      managedT3: true,
      t3Bin: fakeT3,
    }),
    /different T3 Code environment/,
  );
  const leaked = await import("node:fs").then((fs) => fs.existsSync(tokenLog));
  assert.equal(leaked, false, "managed token never reached the impostor environment");
});

test("createVerifiedT3Agent bounds stalled TCP/TLS handshakes and destroys pending sockets on agent.destroy()", async (t) => {
  const accepted: Socket[] = [];
  const stall = createNetServer((socket) => { socket.resume(); accepted.push(socket); });
  stall.listen(0, "127.0.0.1");
  await once(stall, "listening");
  const port = (stall.address() as AddressInfo).port;
  t.after(async () => {
    for (const s of accepted) s.destroy();
    await new Promise<void>((resolve) => stall.close(() => resolve()));
  });

  // 1) A server that accepts TCP and stalls TLS handshake times out within the agent's budget.
  const timedAgent = createVerifiedT3Agent(`https://127.0.0.1:${port}`, "work", { timeoutMs: 150 });
  const started = Date.now();
  const timedErr = await new Promise<Error>((resolve) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, { agent: timedAgent });
    ws.once("error", resolve);
  });
  assert.ok(Date.now() - started < 3_000, "stalled TLS handshake timed out promptly");
  assert.equal(environmentCheckFailure(timedErr)?.status, 503);

  // 2) agent.destroy() immediately reclaims a pending stalled connection before its long timeout.
  const longAgent = createVerifiedT3Agent(`https://127.0.0.1:${port}`, "work", { timeoutMs: 30_000 });
  const beforeCount = accepted.length;
  const destroyStarted = Date.now();
  const destroyErrPromise = new Promise<Error>((resolve) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, { agent: longAgent });
    ws.once("error", resolve);
  });
  const deadline = Date.now() + 2_000;
  while (accepted.length <= beforeCount && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.ok(accepted.length > beforeCount, "stalled server accepted the pending socket");
  const serverSocket = accepted.at(-1)!;
  const serverClosed = once(serverSocket, "close");
  longAgent.destroy();
  const destroyErr = await destroyErrPromise;
  await serverClosed;
  assert.ok(Date.now() - destroyStarted < 3_000, "agent.destroy() aborted the stalled socket immediately");
  assert.equal(environmentCheckFailure(destroyErr)?.status, 503);
});

test("concurrent URL+token editProfile and profileConnections never send one environment's token to another", async (t) => {
  const root = await fixtureRoot(t);
  const t3Personal = await startFakeT3(root, 0, { environmentId: "env-p", tokens: ["tok-p"] });
  const seenByA: string[] = [];
  const seenByB: string[] = [];
  const t3A = await startFakeT3(root, 0, {
    environmentId: "env-a",
    tokens: ["tok-a"],
    observeRequest: (req) => { if (req.authorization) seenByA.push(req.authorization); },
  });
  const t3B = await startFakeT3(root, 0, {
    environmentId: "env-b",
    tokens: ["tok-b"],
    observeRequest: (req) => { if (req.authorization) seenByB.push(req.authorization); },
  });
  t.after(async () => { await Promise.all([t3Personal.close(), t3A.close(), t3B.close()]); });

  const primaryPort = 42_200;
  const urlA = `http://127.0.0.1:${t3A.port}`;
  const urlB = `http://127.0.0.1:${t3B.port}`;
  await addProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
    primaryToken: "tok-p",
    id: "work",
    name: "Work",
    port: 42_210,
    t3Url: urlA,
    token: "tok-a",
  });

  const editOpts = { primaryT3Url: `http://127.0.0.1:${t3Personal.port}`, primaryToken: "tok-p" };
  let running = true;
  const reader = (async () => {
    while (running) {
      await profileConnections({
        home: root,
        primaryPort,
        current: "personal",
        t3Url: `http://127.0.0.1:${t3Personal.port}`,
        token: "tok-p",
      });
    }
  })();
  try {
    for (let i = 0; i < 6; i++) {
      const toB = i % 2 === 0;
      await editProfile(root, primaryPort, "work", { t3Url: toB ? urlB : urlA, t3Token: toB ? "tok-b" : "tok-a" }, editOpts);
    }
  } finally {
    running = false;
    await reader;
  }
  assert.ok(!seenByA.some((auth) => auth.includes("tok-b")), `env-a saw tok-b: ${seenByA.join(", ")}`);
  assert.ok(!seenByB.some((auth) => auth.includes("tok-a")), `env-b saw tok-a: ${seenByB.join(", ")}`);
});

test("duplicate reload() calls shut a profile gateway down gracefully once instead of killing it immediately", async (t) => {
  const root = await fixtureRoot(t);
  const t3Personal = await startFakeT3(root, 0, { environmentId: "reload-personal", tokens: ["tok-p"] });
  const t3Work = await startFakeT3(root, 0, { environmentId: "reload-work", tokens: ["tok-w"] });
  t.after(async () => { await Promise.all([t3Personal.close(), t3Work.close()]); });

  const reserve = async () => {
    const s = createNetServer().listen(0, "127.0.0.1");
    await once(s, "listening");
    const port = (s.address() as AddressInfo).port;
    await new Promise<void>((r) => s.close(() => r()));
    return port;
  };
  const ports = (await Promise.all([reserve(), reserve(), reserve()])).sort((a, b) => a - b);
  const primaryPort = ports[0]!;
  const workPort = ports[2]!;
  await addProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
    primaryToken: "tok-p",
    id: "work",
    name: "Work",
    port: workPort,
    t3Url: `http://127.0.0.1:${t3Work.port}`,
    token: "tok-w",
  });

  const gatewayPath = fileURLToPath(new URL("./gateway.mjs", import.meta.url));
  const children = channel("child_process");
  let firstChild: ChildProcess | undefined;
  let killCalls = 0;
  let disconnectCalls = 0;
  let firstExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const onSpawn = (event: unknown) => {
    const child = (event as { process: ChildProcess }).process;
    child.once("spawn", () => {
      if (!child.spawnargs?.includes(gatewayPath) || firstChild) return;
      firstChild = child;
      const origKill = child.kill.bind(child);
      const origDisconnect = child.disconnect.bind(child);
      child.kill = ((...args: Parameters<typeof origKill>) => { killCalls++; return origKill(...args); }) as typeof child.kill;
      child.disconnect = (() => { disconnectCalls++; return origDisconnect(); }) as typeof child.disconnect;
      child.once("exit", (code, signal) => { firstExit = { code, signal }; });
    });
  };
  children.subscribe(onSpawn);
  t.after(() => children.unsubscribe(onSpawn));

  const mgr = startProfileGateways({
    home: root,
    profiles: [{ id: "work", name: "Work", port: workPort, t3Url: `http://127.0.0.1:${t3Work.port}`, environmentId: "reload-work" }],
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
    staticDir: root,
  });
  t.after(async () => { mgr.stop(); await mgr.stopAndWait("work"); });

  // Wait until the first child is listening and healthy (http.get preserves the profile Host header, which fetch ignores).
  const readyDeadline = Date.now() + 20_000;
  while (Date.now() < readyDeadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const req = httpGet({ hostname: "127.0.0.1", port: workPort, path: "/api/health", headers: { host: `work.threebot.localhost:${workPort}` } }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.once("error", () => resolve(false));
    });
    if (ok && firstChild) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(firstChild, "first profile gateway spawned");
  assert.ok(Date.now() < readyDeadline, "first profile gateway answered /api/health");

  // Back-to-back reload() (as happens on combined name + t3Token PATCH: sync() + reload()).
  mgr.reload("work");
  mgr.reload("work");

  const exitDeadline = Date.now() + 10_000;
  while (!firstExit && Date.now() < exitDeadline) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(firstExit, { code: 0, signal: null }, "gateway exited cleanly instead of being killed");
  assert.equal(disconnectCalls, 1, "disconnect() was called once, not twice");
  assert.equal(killCalls, 0, "duplicate reload() did not immediately kill() the gracefully shutting-down child");
});

test("profileConnections and renewProfileToken report different-environment when swap happens after WS ticket issuance", async (t) => {
  const root = await fixtureRoot(t);
  const t3Personal = await startFakeT3(root, 0, { environmentId: "ws-swap-personal", tokens: ["tok-p"] });
  t.after(() => t3Personal.close());

  // Probe #1 (descriptor) and #2 (verified HTTP socket for /api/auth/session + /api/auth/websocket-ticket/rpc)
  // report "env-work"; once ticket is issued, all subsequent probes (the WS socket) report "env-replacement".
  let swappedAfterTicket = false;
  const events: { kind: "http" | "upgrade"; path: string; credentialed: boolean }[] = [];
  const wss = new WebSocketServer({ noServer: true });
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    events.push({ kind: "http", path: url.pathname, credentialed: Boolean(req.headers.authorization) });
    if (url.pathname === "/.well-known/t3/environment") {
      const body = JSON.stringify({ environmentId: swappedAfterTicket ? "env-replacement" : "env-work", label: "Swap T3", serverVersion: "fixture" });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
      return;
    }
    if (url.pathname === "/api/auth/session") {
      const body = JSON.stringify({ authenticated: true });
      // Close pooled HTTP sockets so each step dials a fresh connection, simulating the old server exiting before the WS upgrade.
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body), connection: "close" }).end(body);
      return;
    }
    if (url.pathname === "/api/auth/websocket-ticket/rpc") {
      swappedAfterTicket = true;
      const body = JSON.stringify({ ticket: "ticket-ws-swap" });
      // Close the HTTP socket so the WS upgrade must dial a fresh connection (as when the old T3 exited and a replacement bound the port).
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body), connection: "close" }).end(body);
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "content-length": 2 }).end("{}");
  });
  srv.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    events.push({ kind: "upgrade", path: url.pathname, credentialed: true });
    wss.handleUpgrade(req, socket, head, (ws) => ws.close());
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const port = (srv.address() as AddressInfo).port;
  t.after(async () => {
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => { srv.close(() => r()); srv.closeAllConnections(); });
  });

  await mkdir(path.join(root, "profiles", "work"), { recursive: true });
  await writeFile(path.join(root, "profiles", "work", "t3-token"), "tok-work\n");
  const conns = await profileConnections({
    home: root,
    profiles: [{ id: "work", name: "Work", port: 42_310, t3Url: `http://127.0.0.1:${port}`, environmentId: "env-work" }],
    current: "personal",
    t3Url: `http://127.0.0.1:${t3Personal.port}`,
    token: "tok-p",
  });
  assert.equal(conns.work?.status, "different-environment", "WS-only 409 propagates through unreadyProvidersFor to profileConnections");
  assert.ok(events.some((e) => e.path === "/api/auth/websocket-ticket/rpc"), "swap occurred after WS ticket issuance");
  assert.deepEqual(events.filter((e) => e.kind === "upgrade"), [], "replacement never received the WS upgrade");

  // Same boundary on standalone renewProfileToken.
  swappedAfterTicket = false;
  events.length = 0;
  await mkdir(path.join(root, "profiles", "work"), { recursive: true });
  await writeFile(path.join(root, "profiles.json"), JSON.stringify([
    { id: "work", name: "Work", port: 42_310, t3Url: `http://127.0.0.1:${port}`, environmentId: "env-work" },
  ]));
  await assert.rejects(
    renewProfileToken(root, 42_300, "work", "tok-renew-ws-swap", "tok-p"),
    /different T3 Code environment/,
  );
  assert.ok(events.some((e) => e.path === "/api/auth/websocket-ticket/rpc"));
  assert.deepEqual(events.filter((e) => e.kind === "upgrade"), []);
});

test("secondary gateway startup validates its profile identity under lock and exits cleanly after a concurrent URL+token edit", async (t) => {
  const root = await fixtureRoot(t);
  const t3Personal = await startFakeT3(root, 0, { environmentId: "start-p", tokens: ["tok-p"] });
  const seenByA: string[] = [];
  const t3A = await startFakeT3(root, 0, {
    environmentId: "start-a",
    tokens: ["tok-a"],
    observeRequest: (req) => { if (req.authorization) seenByA.push(req.authorization); },
  });
  const t3B = await startFakeT3(root, 0, { environmentId: "start-b", tokens: ["tok-b"] });
  t.after(async () => { await Promise.all([t3Personal.close(), t3A.close(), t3B.close()]); });

  const primaryPort = 42_400;
  const workPort = 42_410;
  const urlA = `http://127.0.0.1:${t3A.port}`;
  const urlB = `http://127.0.0.1:${t3B.port}`;
  await addProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
    primaryToken: "tok-p",
    id: "work",
    name: "Work",
    port: workPort,
    t3Url: urlA,
    token: "tok-a",
  });
  seenByA.length = 0;

  // Move `work` to env-b / tok-b (simulating an edit that lands before a child spawned for env-a reads its token).
  await editProfile(root, primaryPort, "work", { t3Url: urlB, t3Token: "tok-b" }, {
    primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
    primaryToken: "tok-p",
  });

  assert.equal(await readProfileStartupToken(root, primaryPort, "work", urlA, "start-a"), null);
  assert.equal(await readProfileStartupToken(root, primaryPort, "work", urlB, "start-b"), "tok-b");

  // Spawn a real gateway.mjs child carrying the stale spawn env (env-a / urlA); it must exit cleanly and send nothing to t3A.
  const gatewayPath = fileURLToPath(new URL("./gateway.mjs", import.meta.url));
  const workDir = path.join(root, "profiles", "work");
  const child = spawn(process.execPath, [gatewayPath], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
    env: {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      THREEBOT_HOME: workDir,
      THREEBOT_PROFILE_ROOT: root,
      THREEBOT_PROFILE_ID: "work",
      THREEBOT_PROFILE_ROOT_PORT: String(primaryPort),
      HOST: "127.0.0.1",
      PORT: String(workPort),
      T3_URL: urlA,
      T3_TOKEN_FILE: path.join(workDir, "t3-token"),
      THREEBOT_PROFILE_ENVIRONMENT: "start-a",
      T3_SECRETS_DIR: path.join(workDir, "t3-secrets"),
      STATIC_DIR: root,
      APP_URL: `http://work.threebot.localhost:${workPort}`,
      BOT_MCP_URL: `http://127.0.0.1:${workPort}/mcp/bot`,
    },
  });
  const [code, signal] = await once(child, "exit");
  assert.equal(code, 0, "stale child exited cleanly before opening T3 connections");
  assert.equal(signal, null);
  assert.deepEqual(seenByA, [], "env-a never received env-b's token from a stale-starting child");
});

test("editProfile restores the previous token if saving profiles.json fails", async (t) => {
  const root = await fixtureRoot(t);
  const t3Personal = await startFakeT3(root, 0, { environmentId: "rb-p", tokens: ["tok-p"] });
  const t3A = await startFakeT3(root, 0, { environmentId: "rb-a", tokens: ["tok-a"] });
  const t3B = await startFakeT3(root, 0, { environmentId: "rb-b", tokens: ["tok-b"] });
  t.after(async () => { await Promise.all([t3Personal.close(), t3A.close(), t3B.close()]); });

  const primaryPort = 42_500;
  const urlA = `http://127.0.0.1:${t3A.port}`;
  const urlB = `http://127.0.0.1:${t3B.port}`;
  await addProfile({
    home: root,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
    primaryToken: "tok-p",
    id: "work",
    name: "Work",
    port: 42_510,
    t3Url: urlA,
    token: "tok-a",
  });

  // Block updateProfiles' temp file path with a directory so save() fails deterministically on all platforms.
  const blocker = path.join(root, `profiles.json.${process.pid}.tmp`);
  await mkdir(blocker);
  t.after(() => rm(blocker, { recursive: true, force: true }));

  await assert.rejects(
    editProfile(root, primaryPort, "work", { t3Url: urlB, t3Token: "tok-b" }, {
      primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
      primaryToken: "tok-p",
    }),
  );
  assert.equal(readProfiles(root, primaryPort)[0]?.t3Url, urlA, "profiles.json still points to the old URL");
  assert.equal((await readFile(path.join(root, "profiles", "work", "t3-token"), "utf8")).trim(), "tok-a", "previous token was restored after save() failed");
});

test("secondary diagnostics bind to startup currentEnvironmentId and reject edited disk config without sending credentials", async (t) => {
  const root = await fixtureRoot(t);
  const t3Personal = await startFakeT3(root, 0, { environmentId: "sec-p", tokens: ["tok-p"] });
  const seenByA: string[] = [];
  const seenByB: string[] = [];
  const t3A = await startFakeT3(root, 0, {
    environmentId: "sec-a",
    tokens: ["tok-a"],
    observeRequest: (req) => { if (req.authorization) seenByA.push(req.authorization); },
  });
  const t3B = await startFakeT3(root, 0, {
    environmentId: "sec-b",
    tokens: ["tok-b"],
    observeRequest: (req) => { if (req.authorization) seenByB.push(req.authorization); },
  });
  t.after(async () => { await Promise.all([t3Personal.close(), t3A.close(), t3B.close()]); });

  const primaryPort = 42_600;
  const urlA = `http://127.0.0.1:${t3A.port}`;
  const urlB = `http://127.0.0.1:${t3B.port}`;
  await addProfile({
    home: root, primaryPort, primaryT3Url: `http://127.0.0.1:${t3Personal.port}`, primaryToken: "tok-p",
    id: "work", name: "Work", port: 42_610, t3Url: urlA, token: "tok-a",
  });
  // Disk config moves `work` to env-b / urlB while the running secondary gateway still holds (urlA, tok-a, sec-a).
  await editProfile(root, primaryPort, "work", { t3Url: urlB, t3Token: "tok-b" }, {
    primaryT3Url: `http://127.0.0.1:${t3Personal.port}`, primaryToken: "tok-p",
  });
  seenByA.length = 0;
  seenByB.length = 0;

  const result = await profileConnections({
    home: root,
    primaryPort,
    current: "work",
    t3Url: urlA,
    token: "tok-a",
    currentEnvironmentId: "sec-a",
  });
  assert.equal(result.work?.status, "different-environment");
  assert.deepEqual(seenByA, [], "no token sent to old environment when disk config moved");
  assert.deepEqual(seenByB, [], "old token never sent to new environment");
});

test("interrupted edit leaving mismatched t3-token + t3-token.meta.json fails closed on startup and diagnostics", async (t) => {
  const root = await fixtureRoot(t);
  const t3Personal = await startFakeT3(root, 0, { environmentId: "crash-p", tokens: ["tok-p"] });
  const seenByA: string[] = [];
  const t3A = await startFakeT3(root, 0, {
    environmentId: "crash-a",
    tokens: ["tok-a", "tok-b"],
    observeRequest: (req) => { if (req.authorization) seenByA.push(req.authorization); },
  });
  t.after(async () => { await Promise.all([t3Personal.close(), t3A.close()]); });

  const primaryPort = 42_700;
  const urlA = `http://127.0.0.1:${t3A.port}`;
  await addProfile({
    home: root, primaryPort, primaryT3Url: `http://127.0.0.1:${t3Personal.port}`, primaryToken: "tok-p",
    id: "work", name: "Work", port: 42_710, t3Url: urlA, token: "tok-a",
  });
  seenByA.length = 0;

  // Simulate a hard crash after writeBoundToken("tok-b", "crash-b") and before profiles.json was saved:
  // profiles.json still says "crash-a", while t3-token + t3-token.meta.json belong to "crash-b".
  const { createHash } = await import("node:crypto");
  await writeFile(path.join(root, "profiles", "work", "t3-token.meta.json"), JSON.stringify({
    environmentId: "crash-b",
    sha256: createHash("sha256").update("tok-b").digest("hex"),
  }) + "\n");
  await writeFile(path.join(root, "profiles", "work", "t3-token"), "tok-b\n");

  assert.equal(await readProfileStartupToken(root, primaryPort, "work", urlA, "crash-a"), null, "startup fails closed on environment-binding mismatch");
  const conns = await profileConnections({
    home: root, primaryPort, current: "personal", t3Url: `http://127.0.0.1:${t3Personal.port}`, token: "tok-p",
  });
  assert.equal(conns.work?.status, "token-required", "diagnostics fails closed instead of sending tok-b to crash-a");
  assert.deepEqual(seenByA, [], "crash-a never received tok-b");
});

test("concurrent WebSocket handshakes on a shared verified dispatcher never bleed 409 failures across sockets", async (t) => {
  // Origin A swaps to a wrong environment after issuing a ticket (triggers 409).
  let swappedA = false;
  const srvA = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    if (url.pathname === "/.well-known/t3/environment") {
      const body = JSON.stringify({ environmentId: swappedA ? "impostor" : "env-a" });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
      return;
    }
    if (url.pathname === "/api/auth/websocket-ticket/rpc") {
      swappedA = true;
      const body = JSON.stringify({ ticket: "ticket-a" });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body), connection: "close" }).end(body);
      return;
    }
    res.writeHead(404).end();
  });
  srvA.listen(0, "127.0.0.1");
  await once(srvA, "listening");
  const portA = (srvA.address() as AddressInfo).port;
  t.after(() => new Promise<void>((r) => { srvA.close(() => r()); srvA.closeAllConnections(); }));

  // Origin B (unrelated origin sharing the same dispatcher) issues a ticket then rejects the WS upgrade with HTTP 401.
  const srvB = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    if (url.pathname === "/api/auth/websocket-ticket/rpc") {
      const body = JSON.stringify({ ticket: "ticket-b" });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body), connection: "close" }).end(body);
      return;
    }
    res.writeHead(404).end();
  });
  srvB.on("upgrade", (_req, socket) => {
    // Delay slightly so srvA's 409 fires while srvB's WS handshake is in flight.
    setTimeout(() => { socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); }, 50);
  });
  srvB.listen(0, "127.0.0.1");
  await once(srvB, "listening");
  const portB = (srvB.address() as AddressInfo).port;
  t.after(() => new Promise<void>((r) => { srvB.close(() => r()); srvB.closeAllConnections(); }));

  const sharedDispatcher = createVerifiedT3Dispatcher(`http://127.0.0.1:${portA}`, "env-a");
  t.after(() => sharedDispatcher.close());

  const clientA = new T3Client({ baseUrl: `http://127.0.0.1:${portA}`, token: "tok-a", dispatcher: sharedDispatcher, timeoutMs: 5_000 });
  const clientB = new T3Client({ baseUrl: `http://127.0.0.1:${portB}`, token: "tok-b", dispatcher: sharedDispatcher, timeoutMs: 5_000 });
  const [resA, resB] = await Promise.allSettled([clientA.connect(), clientB.connect()]);
  assert.equal(resA.status, "rejected");
  assert.equal(resB.status, "rejected");
  assert.equal(environmentCheckFailure(resA.reason)?.status, 409, "client A receives its own 409");
  assert.equal(environmentCheckFailure(resB.reason), undefined, "client B's ordinary handshake failure is NOT turned into a 409");
});

test("writeBoundToken rolls back t3-token.meta.json if the second rename (t3-token) fails", async (t) => {
  const root = await fixtureRoot(t);
  const t3Personal = await startFakeT3(root, 0, { environmentId: "wb-p", tokens: ["tok-p"] });
  const t3Work = await startFakeT3(root, 0, { environmentId: "wb-w", tokens: ["tok-old", "tok-new"] });
  t.after(async () => { await Promise.all([t3Personal.close(), t3Work.close()]); });

  const primaryPort = 42_800;
  const workUrl = `http://127.0.0.1:${t3Work.port}`;
  await addProfile({
    home: root, primaryPort, primaryT3Url: `http://127.0.0.1:${t3Personal.port}`, primaryToken: "tok-p",
    id: "work", name: "Work", port: 42_810, t3Url: workUrl, token: "tok-old",
  });
  const metaPath = path.join(root, "profiles", "work", "t3-token.meta.json");
  const originalMeta = await readFile(metaPath, "utf8");

  // Simulate metadata write succeeding and the second write (t3-token) failing with EPERM.
  let writes = 0;
  await assert.rejects(
    writeBoundToken(root, "work", "tok-new", "wb-w", async (file, content) => {
      writes++;
      if (file.endsWith("t3-token")) throw Object.assign(new Error("simulated rename failure"), { code: "EPERM" });
      await writeFile(file, content, { mode: 0o600 });
    }),
    /simulated rename failure/,
  );
  assert.ok(writes >= 3, "wrote new meta, failed on token, then restored original meta");
  assert.equal(await readFile(metaPath, "utf8"), originalMeta, "previous metadata binding was restored");
  assert.equal(await readProfileStartupToken(root, primaryPort, "work", workUrl, "wb-w"), "tok-old", "existing profile remains usable after failed token write");
});

test("multi-process stale-lock recovery maintains strict mutual exclusion across contending processes", async (t) => {
  const root = await fixtureRoot(t);
  const lockPath = path.join(root, "profiles.json.lock");
  const tracePath = path.join(root, "lock-trace.log");
  // Seed an aged legacy stale lock (no pid, mtime > 30s ago) so staleness never depends on a recyclable PID.
  const past = new Date(Date.now() - 120_000);
  await writeFile(lockPath, JSON.stringify({ token: "stale-owner", createdAt: past.getTime() }) + "\n");
  await utimes(lockPath, past, past);

  const profilesModuleUrl = new URL("./profiles.mts", import.meta.url).href;
  const workerScript = path.join(root, "lock-worker.mjs");
  await writeFile(workerScript, `
import { appendFileSync } from "node:fs";
import { withProfilesLock } from ${JSON.stringify(profilesModuleUrl)};
const [home, trace, id] = process.argv.slice(2);
await withProfilesLock(home, async () => {
  appendFileSync(trace, "ENTER " + id + "\\n");
  await new Promise((r) => setTimeout(r, 100));
  appendFileSync(trace, "EXIT " + id + "\\n");
}, { waitMs: 10_000 });
`, "utf8");

  const workers = Array.from({ length: 4 }, (_, i) =>
    spawn(process.execPath, [workerScript, root, tracePath, String(i)], { stdio: ["ignore", "pipe", "pipe"] }),
  );
  const results = await Promise.all(workers.map(async (child) => {
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const [code] = await once(child, "close");
    return { code, stderr };
  }));
  for (const r of results) assert.equal(r.code, 0, `worker exited with ${r.code}: ${r.stderr}`);

  const lines = (await readFile(tracePath, "utf8")).trim().split(/\r?\n/);
  assert.equal(lines.length, 8, "all 4 processes entered and exited");
  let depth = 0;
  let active = "";
  for (const line of lines) {
    const [verb, id] = line.split(" ");
    if (verb === "ENTER") {
      depth++;
      assert.equal(depth, 1, `concurrent entry detected in trace:\n${lines.join("\n")}`);
      active = id!;
    } else {
      assert.equal(verb, "EXIT");
      assert.equal(id, active, `interleaved exit detected in trace:\n${lines.join("\n")}`);
      depth--;
    }
  }
  assert.equal(depth, 0);
  const leftovers = (await readdir(root)).filter((name) => name === "profiles.json.lock" || name.includes(".recover"));
  assert.deepEqual(leftovers, [], `stale lock marker cleaned up: ${leftovers.join(", ")}`);
  // Also verify in-process export smoke check.
  await withProfilesLock(root, async () => {}, { waitMs: 1_000 });
});

test("withProfilesLock honors waitMs across processes, recovers original crash & recycled-PID markers, and preserves live legacy locks", async (t) => {
  const root = await fixtureRoot(t);
  const profilesModuleUrl = new URL("./profiles.mts", import.meta.url).href;

  // 1) Cross-process wait budget + fail-fast using explicit stdin release (no wall-clock race).
  const holdScript = path.join(root, "hold-lock.mjs");
  await writeFile(holdScript, `
import { withProfilesLock } from ${JSON.stringify(profilesModuleUrl)};
const [home] = process.argv.slice(2);
await withProfilesLock(home, async () => {
  process.stdout.write("LOCKED\\n");
  await new Promise((resolve) => {
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { if (chunk.includes("RELEASE")) resolve(); });
    process.stdin.once("end", resolve);
    process.stdin.resume();
  });
}, { waitMs: 10_000 });
`, "utf8");
  const holder = spawn(process.execPath, [holdScript, root], { stdio: ["pipe", "pipe", "pipe"] });
  const holderClosed = once(holder, "close");
  await new Promise<void>((resolve, reject) => {
    let out = "";
    holder.stdout.on("data", (c) => { out += String(c); if (out.includes("LOCKED")) resolve(); });
    holder.once("exit", (code) => reject(new Error(`holder exited early: ${code}`)));
  });
  await assert.rejects(withProfilesLock(root, async () => {}, { waitMs: 0 }), /Another profile change is being saved/);
  let waited = false;
  const waiting = withProfilesLock(root, async () => { waited = true; }, { waitMs: 10_000 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(waited, false, "contender is still waiting while holder owns the kernel lock");
  holder.stdin.end("RELEASE\n");
  await waiting;
  assert.equal(waited, true, "contender acquired immediately after holder released");
  await holderClosed;

  // 2) Hard crash (SIGKILL) while holding the lock: recover the ORIGINAL orphaned kernel-backed marker directly.
  const crasher = spawn(process.execPath, [holdScript, root], { stdio: ["pipe", "pipe", "pipe"] });
  const crasherClosed = once(crasher, "close");
  await new Promise<void>((resolve, reject) => {
    let out = "";
    crasher.stdout.on("data", (c) => { out += String(c); if (out.includes("LOCKED")) resolve(); });
    crasher.once("exit", (code) => reject(new Error(`crasher exited early: ${code}`)));
  });
  crasher.kill("SIGKILL");
  await crasherClosed;
  const marker = path.join(root, "profiles.json.lock");
  assert.equal(JSON.parse(await readFile(marker, "utf8")).kernel, true, "original crasher marker is kernel-backed");
  let recoveredCrash = false;
  await withProfilesLock(root, async () => { recoveredCrash = true; }, { waitMs: 2_000 });
  assert.equal(recoveredCrash, true, "next caller recovered the original orphaned crash marker directly");

  // 3) Simulated recycled PID on an orphaned kernel-backed marker (pid === our own live PID, fresh mtime):
  // still recovered immediately because the OS kernel lock is free.
  await writeFile(marker, JSON.stringify({ pid: process.pid, token: "crashed-recycled", kernel: true, createdAt: Date.now() }) + "\n");
  let recoveredRecycled = false;
  await withProfilesLock(root, async () => { recoveredRecycled = true; }, { waitMs: 0 });
  assert.equal(recoveredRecycled, true, "kernel-backed marker with a recycled live PID is still recovered under SQLite lock");

  // 4) Live external legacy profiles.json.lock (no `kernel: true`, current PID) blocks and is NOT unlinked.
  const liveBody = JSON.stringify({ pid: process.pid, token: "external-live", createdAt: Date.now() }) + "\n";
  await writeFile(marker, liveBody);
  await assert.rejects(withProfilesLock(root, async () => {}, { waitMs: 50 }), /Another profile change is being saved/);
  assert.equal(await readFile(marker, "utf8"), liveBody, "live external legacy lock marker was preserved untouched");
  await rm(marker, { force: true });

  // 5) Atomic marker publication via tmp + link leaves zero leftover temp files on normal or failed release,
  // and an interruption mid-write before link() never exposes a 0-byte/truncated profiles.json.lock.
  await withProfilesLock(root, async () => {
    const body = JSON.parse(await readFile(marker, "utf8")) as { kernel?: unknown; token?: unknown };
    assert.equal(body.kernel, true);
    assert.equal(typeof body.token, "string");
    const tmpFiles = (await readdir(root)).filter((name) => name.startsWith("profiles.json.lock.") && name.endsWith(".tmp"));
    assert.deepEqual(tmpFiles, [], "temporary link source is unlinked immediately after publishing lock marker");
  }, { waitMs: 1_000 });
  const afterFiles = (await readdir(root)).filter((name) => name.startsWith("profiles.json.lock"));
  assert.deepEqual(afterFiles, [], "no lock marker or temp files remain after lock release");

  // Deterministic mid-write interruption: simulate process abort after creating an empty/truncated temp file
  // before link() publishes profiles.json.lock. The real lock file must not exist and the next caller must
  // acquire immediately with waitMs: 0 (a direct writeFile(wx) would have left a 0-byte lock for 30s).
  let seenTmpPath = "";
  await assert.rejects(
    withProfilesLock(root, async () => { throw new Error("work should not run"); }, {
      waitMs: 0,
      publishMarkerTmp: async (tmpPath) => {
        seenTmpPath = tmpPath;
        await writeFile(tmpPath, "", { mode: 0o600 });
        throw new Error("simulated crash mid-write");
      },
    }),
    /simulated crash mid-write/,
  );
  assert.notEqual(seenTmpPath, marker, "marker content is staged in a separate temp path before link()");
  const afterInterrupt = (await readdir(root)).filter((name) => name.startsWith("profiles.json.lock"));
  assert.deepEqual(afterInterrupt, [], "interrupted write leaves neither profiles.json.lock nor temp files");
  // Even if SIGKILL left a stray 0-byte temp file behind, it must not block acquisition.
  const abandonedTmp = path.join(root, "profiles.json.lock.abandoned.tmp");
  await writeFile(abandonedTmp, "", { mode: 0o600 });
  let acquiredAfterInterrupt = false;
  await withProfilesLock(root, async () => { acquiredAfterInterrupt = true; }, { waitMs: 0 });
  assert.equal(acquiredAfterInterrupt, true, "caller acquires immediately after interrupted publication");
  await rm(abandonedTmp, { force: true });

  // 6) Fallback when hard links are unsupported (ENOTSUP): uses atomic no-replace O_CREAT|O_EXCL,
  // never overwrites a live legacy writer that races in right before fallback publication, and cleans up temp files.
  const unsupportedLink = async () => { throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" }); };
  await withProfilesLock(root, async () => {
    const body = JSON.parse(await readFile(marker, "utf8")) as { kernel?: unknown };
    assert.equal(body.kernel, true);
    const tmpFiles = (await readdir(root)).filter((name) => name.startsWith("profiles.json.lock.") && name.endsWith(".tmp"));
    assert.deepEqual(tmpFiles, [], "ENOTSUP fallback unlinks temp file after publication");
  }, { waitMs: 1_000, linkMarker: unsupportedLink });

  // Interleaving race: a live legacy writer races continuously in a separate OS process using O_CREAT|O_EXCL
  // while `withProfilesLock` runs in ENOTSUP fallback mode. Because the fallback uses atomic kernel O_CREAT|O_EXCL
  // (`writeExclusiveSync`) instead of `existsSync` + `rename`, it can never overwrite the live legacy lock.
  const existingFile = path.join(root, "exclusive-target.lock");
  await writeFile(existingFile, liveBody);
  assert.throws(() => writeExclusiveSync(existingFile, "overwrite\n"), (err: NodeJS.ErrnoException) => err.code === "EEXIST");
  assert.equal(await readFile(existingFile, "utf8"), liveBody, "writeExclusiveSync preserves existing file on EEXIST");
  await rm(existingFile, { force: true });

  const legacyRacerScript = path.join(root, "legacy-racer.mjs");
  await writeFile(legacyRacerScript, `
import { openSync, writeSync, closeSync, readFileSync, unlinkSync, constants } from "node:fs";
const [lockPath] = process.argv.slice(2);
const body = JSON.stringify({ pid: process.pid, token: "legacy-racer", createdAt: Date.now() }) + "\\n";
process.stdout.write("READY\\n");
const end = Date.now() + 300;
let held = 0;
while (Date.now() < end) {
  let fd;
  try {
    fd = openSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch (e) {
    if (e.code === "EEXIST" || (process.platform === "win32" && e.code === "EPERM")) continue;
    throw e;
  }
  writeSync(fd, body);
  closeSync(fd);
  held++;
  const observed = readFileSync(lockPath, "utf8");
  if (observed !== body) {
    process.stderr.write("OVERWRITTEN:" + observed);
    process.exit(2);
  }
  unlinkSync(lockPath);
}
process.stdout.write("HELD:" + held + "\\n");
`, "utf8");
  const racer = spawn(process.execPath, [legacyRacerScript, marker], { stdio: ["ignore", "pipe", "pipe"] });
  let racerOut = "";
  let racerErr = "";
  const racerReady = new Promise<void>((resolve, reject) => {
    racer.stdout.on("data", (c) => {
      racerOut += String(c);
      if (racerOut.includes("READY\n")) resolve();
    });
    racer.once("exit", (code) => reject(new Error(`legacy racer exited before READY (code=${code}): ${racerErr}`)));
  });
  racer.stderr.on("data", (c) => { racerErr += String(c); });
  const racerDone = once(racer, "close");
  await racerReady;
  const raceDeadline = Date.now() + 300;
  while (Date.now() < raceDeadline) {
    try {
      await withProfilesLock(root, async () => {
        const current = JSON.parse(await readFile(marker, "utf8")) as { kernel?: unknown };
        assert.equal(current.kernel, true, "fallback lock holder owns its own kernel marker");
      }, { waitMs: 0, linkMarker: unsupportedLink });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform === "win32" && code === "EPERM") continue;
      assert.match((error as Error).message, /Another profile change is being saved/);
    }
  }
  const [racerCode] = await racerDone;
  assert.equal(racerCode, 0, `legacy racer observed overwrite or error: ${racerErr}`);
  const heldMatch = /HELD:(\d+)/u.exec(racerOut);
  assert.ok(heldMatch && Number(heldMatch[1]) > 0, `legacy racer acquired lock at least once (got ${JSON.stringify(racerOut)})`);
  await rm(marker, { force: true });

  await assert.rejects(
    withProfilesLock(root, async () => {}, {
      waitMs: 0,
      linkMarker: unsupportedLink,
      publishMarkerTmp: async (tmpPath) => {
        await writeFile(tmpPath, "", { mode: 0o600 });
        throw new Error("simulated crash in ENOTSUP fallback");
      },
    }),
    /simulated crash in ENOTSUP fallback/,
  );
  assert.deepEqual(
    (await readdir(root)).filter((name) => name === "profiles.json.lock"),
    [],
    "interrupted staging in ENOTSUP fallback never creates profiles.json.lock",
  );
});

test("standalone cli.mjs without node_modules runs profile status --json with full same-socket verification", async (t) => {
  // Incompatible non-Agent dispatchers must fail closed rather than silently skipping `{ connect }`.
  class FakeProxyAgent { dispatch() {} }
  assert.equal(resolveBuiltinAgentConstructor(new FakeProxyAgent()), null);
  assert.equal(resolveBuiltinAgentConstructor({ dispatch() {} }), null);
  assert.equal(resolveBuiltinAgentConstructor(null), null);

  const root = await fixtureRoot(t);
  const standalone = path.join(root, "standalone");
  const serverDir = path.join(standalone, "server");
  await mkdir(serverDir, { recursive: true });
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const name of await readdir(here)) {
    if (/\.mjs$|\.mts$/u.test(name) && !name.endsWith(".test.mts")) {
      await copyFile(path.join(here, name), path.join(serverDir, name));
    }
  }
  await writeFile(path.join(standalone, "package.json"), JSON.stringify({ version: "0.0.0-test" }) + "\n");

  const home = path.join(root, "home");
  await mkdir(home, { recursive: true });
  const t3Personal = await startFakeT3(root, 0, { environmentId: "standalone-personal", tokens: ["tok-p"] });
  t.after(() => t3Personal.close());
  const t3Work = await startFakeT3(root, 0, { environmentId: "standalone-work", tokens: ["tok-w"] });
  t.after(() => t3Work.close());
  const freePort = async () => {
    const s = createNetServer().listen(0, "127.0.0.1");
    await once(s, "listening");
    const port = (s.address() as AddressInfo).port;
    await new Promise<void>((resolve) => s.close(() => resolve()));
    return port;
  };
  const ports = await Promise.all([freePort(), freePort(), freePort()]);
  const [primaryPort, , workPort] = ports.sort((a, b) => a - b) as [number, number, number];
  await addProfile({
    home,
    primaryPort,
    primaryT3Url: `http://127.0.0.1:${t3Personal.port}`,
    primaryToken: "tok-p",
    id: "work",
    name: "Work",
    port: workPort,
    t3Url: `http://127.0.0.1:${t3Work.port}`,
    token: "tok-w",
  });

  const runCli = (args: string[], { nodeArgs = [], extraEnv = {} }: { nodeArgs?: string[]; extraEnv?: Record<string, string> } = {}) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [...nodeArgs, path.join(serverDir, "cli.mjs"), ...args], {
        cwd: standalone,
        env: {
          PATH: process.env.PATH,
          SYSTEMROOT: process.env.SYSTEMROOT,
          HOME: home,
          USERPROFILE: home,
          THREEBOT_HOME: home,
          PORT: String(primaryPort),
          T3_URL: `http://127.0.0.1:${t3Personal.port}`,
          T3_TOKEN: "tok-p",
          ...extraEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.once("close", (code) => resolve({ code, stdout, stderr }));
    });

  // 1) Reachable profile succeeds without server/node_modules (no `undici` package present).
  const okRun = await runCli(["profile", "status", "--json"]);
  assert.equal(okRun.code, 0, `standalone profile status failed: ${okRun.stderr || okRun.stdout}`);
  const okBody = JSON.parse(okRun.stdout);
  assert.equal(okBody.personal.status, "connected");
  assert.equal(okBody.work.status, "connected");

  // 2) Address swap after the unauthenticated descriptor check must still be caught on the same socket
  // without sending `tok-w` to the replacement environment.
  let probeCount = 0;
  const swapSeen: Seen[] = [];
  const swapServer = createServer((req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0]!;
    swapSeen.push({ path: urlPath, credentialed: Boolean(req.headers.authorization) });
    if (urlPath === "/.well-known/t3/environment") {
      probeCount++;
      const envId = probeCount === 1 ? "standalone-work" : "standalone-impostor";
      res.writeHead(200, { "content-type": "application/json", connection: "keep-alive" });
      res.end(JSON.stringify({ environmentId: envId, label: "Swap", version: "1.0.0" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ authenticated: true }));
  });
  await new Promise<void>((resolve) => swapServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => { swapServer.closeAllConnections(); swapServer.close(() => resolve()); }));
  const swapPort = (swapServer.address() as AddressInfo).port;
  const profilesFile = path.join(home, "profiles.json");
  const manifest = JSON.parse(await readFile(profilesFile, "utf8")) as Array<{ id: string; t3Url: string }>;
  manifest[0]!.t3Url = `http://127.0.0.1:${swapPort}`;
  await writeFile(profilesFile, JSON.stringify(manifest, null, 2) + "\n");

  const swapRun = await runCli(["profile", "status", "--json"]);
  assert.equal(swapRun.code, 0, `standalone swap check failed: ${swapRun.stderr || swapRun.stdout}`);
  const swapBody = JSON.parse(swapRun.stdout);
  assert.equal(swapBody.work.status, "different-environment");
  assert.deepEqual(swapSeen.filter((e) => e.credentialed), [], "standalone CLI must never send credentials to a swapped environment");
  assert.deepEqual([...new Set(swapSeen.map((e) => e.path))], ["/.well-known/t3/environment"]);

  // 3) Under Node's `--use-env-proxy` + `HTTP_PROXY`, standalone verification must still extract the real
  // Agent (never constructing an `EnvHttpProxyAgent` that skips `{ connect }`), bypass the proxy, and block swaps.
  if (process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) {
    let workProxyHits = 0;
    const proxyAuths: string[] = [];
    const fakeProxy = createServer((req, res) => {
      if (String(req.url ?? "").includes(String(swapPort))) workProxyHits++;
      if (req.headers.authorization) proxyAuths.push(String(req.headers.authorization));
      res.writeHead(502, { "content-type": "text/plain", connection: "close" });
      res.end("proxy refused");
    });
    fakeProxy.on("connect", (req, sock) => {
      if (String(req.url ?? "").includes(String(swapPort))) workProxyHits++;
      sock.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    });
    await new Promise<void>((resolve) => fakeProxy.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => { fakeProxy.closeAllConnections(); fakeProxy.close(() => resolve()); }));
    const proxyPort = (fakeProxy.address() as AddressInfo).port;
    probeCount = 0;
    swapSeen.length = 0;
    const proxyRun = await runCli(["profile", "status", "--json"], {
      nodeArgs: ["--use-env-proxy"],
      extraEnv: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
    });
    assert.equal(proxyRun.code, 0, `standalone --use-env-proxy check failed: ${proxyRun.stderr || proxyRun.stdout}`);
    const proxyBody = JSON.parse(proxyRun.stdout);
    assert.equal(proxyBody.work.status, "different-environment");
    assert.equal(workProxyHits, 0, "verified T3 requests must not route through HTTP_PROXY or bypass same-socket verification");
    assert.equal(proxyAuths.some((a) => a.includes("tok-w")), false, "profile token must never be sent to HTTP_PROXY");
    assert.deepEqual(swapSeen.filter((e) => e.credentialed), [], "no credentialed request leaked under --use-env-proxy");
    assert.deepEqual([...new Set(swapSeen.map((e) => e.path))], ["/.well-known/t3/environment"]);
  }
});
