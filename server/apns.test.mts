// APNs: provider token, request mapping, host selection and token pruning against a local HTTP/2
// server standing in for Apple, plus the /api/push/apns/* routes.
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import http2 from "node:http2";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { apnsConfigFromEnv, createApnsClient, loadApnsKey, validApnsToken, type ApnsConfig, type ApnsEnvironment } from "./apns.mts";
import { apnsRequest, createPushStore, pushTopic } from "./push.mts";
import { createPushRoutes } from "./routes/push.mts";
import { readBody, requireJson, send } from "./gateway-http.mts";

const TOKEN_A = "a".repeat(64);
const TOKEN_B = "b".repeat(64);
const TOKEN_C = "c".repeat(64);
const BUNDLE = "dev.threebot.mobile";

const p256 = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const pair = p256();
const config: ApnsConfig = { key: pair.privateKey, keyId: "KEY1234567", teamId: "TEAM123456", bundleId: BUNDLE };
const tempDir = () => mkdtemp(path.join(tmpdir(), "threebot-apns-"));
const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;

/** Whether an ES256 JWT is signed by this public key. */
function signedBy(jwt: string, publicKey: KeyObject): boolean {
  const [header, claims, signature] = jwt.split(".");
  return verify("sha256", Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature!, "base64url"));
}

type Seen = { host: ApnsEnvironment; headers: http2.IncomingHttpHeaders; body: Record<string, any> };
type Reply = { status: number; reason?: string };

/**
 * A stand-in for api.push.apple.com and api.sandbox.push.apple.com: one HTTP/2 server per host,
 * over TLS with a throwaway certificate when openssl is available, else cleartext HTTP/2.
 */
async function mockApple(reply: (seen: Seen) => Reply = () => ({ status: 200 })) {
  const dir = await tempDir();
  const keyFile = path.join(dir, "tls-key.pem");
  const certFile = path.join(dir, "tls-cert.pem");
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
    "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyFile, "-out", certFile], { stdio: "ignore" });
  const tls = made.status === 0 ? { key: await readFile(keyFile), cert: await readFile(certFile) } : null;
  const seen: Seen[] = [];
  const servers: http2.Http2Server[] = [];
  const sessions = new Set<http2.ServerHttp2Session>();
  const hosts = {} as Record<ApnsEnvironment, string>;
  for (const host of ["production", "sandbox"] as const) {
    const server = tls ? http2.createSecureServer(tls) : http2.createServer();
    server.on("session", (session: http2.ServerHttp2Session) => {
      sessions.add(session);
      session.on("close", () => sessions.delete(session));
    });
    server.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => {
        const entry = { host, headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") };
        seen.push(entry);
        const answer = reply(entry);
        stream.respond({ ":status": answer.status, "apns-id": `id-${seen.length}` });
        stream.end(answer.reason ? JSON.stringify({ reason: answer.reason }) : undefined);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    hosts[host] = `${tls ? "https" : "http"}://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  return {
    seen,
    hosts,
    tls: !!tls,
    connectOptions: tls ? { ca: tls.cert } : {},
    close: () => {
      for (const session of sessions) session.destroy();
      return Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    },
  };
}

test("device tokens are lowercase hex of 32 to 100 bytes", () => {
  assert.equal(validApnsToken(TOKEN_A), true);
  assert.equal(validApnsToken("ab".repeat(100)), true);
  assert.equal(validApnsToken("A".repeat(64)), false);
  assert.equal(validApnsToken("a".repeat(63)), false);
  assert.equal(validApnsToken("a".repeat(65)), false);
  assert.equal(validApnsToken("g".repeat(64)), false);
  assert.equal(validApnsToken(42), false);
});

test("the provider token is an ES256 JWT for the team and key, reused for 50 minutes", () => {
  let now = Date.parse("2026-12-01T00:00:00Z");
  const client = createApnsClient(config, { now: () => now });
  const first = client.providerToken();
  const [header, claims] = first.split(".");
  assert.deepEqual(decode(header!), { alg: "ES256", kid: "KEY1234567" });
  assert.deepEqual(decode(claims!), { iss: "TEAM123456", iat: Math.floor(now / 1000) });
  assert.equal(signedBy(first, pair.publicKey), true);
  // A raw r||s signature: 64 bytes for P-256, not DER.
  assert.equal(Buffer.from(first.split(".")[2]!, "base64url").length, 64);

  now += 49 * 60_000;
  assert.equal(client.providerToken(), first);
  now += 2 * 60_000;
  const second = client.providerToken();
  assert.notEqual(second, first);
  assert.equal(decode(second.split(".")[1]!).iat, Math.floor(now / 1000));
  assert.equal(signedBy(second, pair.publicKey), true);
});

test("only a P-256 private key loads, and the environment turns APNs on only when complete", async () => {
  assert.throws(() => loadApnsKey(generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey.export({ type: "pkcs8", format: "pem" })), /P-256/u);
  assert.throws(() => loadApnsKey(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" })), /P-256/u);

  const dir = await tempDir();
  const keyFile = path.join(dir, "AuthKey_KEY1234567.p8");
  const pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  await writeFile(keyFile, pem);
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);

  assert.equal(apnsConfigFromEnv({}, log), null);
  assert.equal(logs.length, 0, "unconfigured is not an error");
  assert.equal(apnsConfigFromEnv({ APNS_KEY_FILE: keyFile, APNS_KEY_ID: "KEY1234567" }, log), null);
  assert.match(logs.pop()!, /set all of/u);
  assert.equal(apnsConfigFromEnv({ APNS_KEY_FILE: keyFile, APNS_KEY_ID: "short", APNS_TEAM_ID: "TEAM123456", APNS_BUNDLE_ID: BUNDLE }, log), null);
  assert.match(logs.pop()!, /10 letters/u);
  assert.equal(apnsConfigFromEnv({ APNS_KEY_FILE: keyFile, APNS_KEY_ID: "KEY1234567", APNS_TEAM_ID: "TEAM123456", APNS_BUNDLE_ID: "nodots" }, log), null);
  assert.match(logs.pop()!, /bundle ID/u);
  assert.equal(apnsConfigFromEnv({ APNS_KEY_FILE: path.join(dir, "missing.p8"), APNS_KEY_ID: "KEY1234567", APNS_TEAM_ID: "TEAM123456", APNS_BUNDLE_ID: BUNDLE }, log), null);
  assert.match(logs.pop()!, /ENOENT/u);
  const broken = path.join(dir, "broken.p8");
  await writeFile(broken, "-----BEGIN PRIVATE KEY-----\nnot a key\n-----END PRIVATE KEY-----\n");
  assert.equal(apnsConfigFromEnv({ APNS_KEY_FILE: broken, APNS_KEY_ID: "KEY1234567", APNS_TEAM_ID: "TEAM123456", APNS_BUNDLE_ID: BUNDLE }, log), null);
  assert.doesNotMatch(logs.pop()!, /not a key/u, "a log line never quotes the key file");

  const loaded = apnsConfigFromEnv({ APNS_KEY_FILE: keyFile, APNS_KEY_ID: "KEY1234567", APNS_TEAM_ID: "TEAM123456", APNS_BUNDLE_ID: BUNDLE }, log);
  assert.ok(loaded);
  assert.equal(loaded.bundleId, BUNDLE);
  assert.equal(loaded.key.asymmetricKeyDetails?.namedCurve, "prime256v1");
  for (const line of logs) assert.ok(!line.includes(pem.split("\n")[1]!), "no log line carries key material");
});

test("an alert maps title, body, collapse id, thread id and routing fields", () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  const request = apnsRequest({ title: "Ada", body: "Done", tag: "waiting:ada:thread-1", url: "/?bot=ada&thread=thread-1", bot: "ada", thread: "thread-1", kind: "waiting", icon: "/x.png", iconData: "data:image/png;base64,AAAA" }, now);
  assert.deepEqual(request.headers, {
    "apns-push-type": "alert",
    "apns-priority": "10",
    "apns-expiration": String(now / 1000 + 3600),
    "apns-collapse-id": pushTopic("waiting:ada:thread-1"),
  });
  assert.deepEqual(JSON.parse(request.body), {
    aps: { alert: { title: "Ada", body: "Done" }, sound: "default", "mutable-content": 1, "thread-id": "bot:ada" },
    url: "/?bot=ada&thread=thread-1",
    bot: "ada",
    thread: "thread-1",
    // The short form, the same as the collapse id, so a resolution names exactly this notice.
    tag: pushTopic("waiting:ada:thread-1"),
    kind: "waiting",
    // The gateway's clock, the same one a resolution carries.
    sentAt: now,
    iconData: "data:image/png;base64,AAAA",
  });
  // A room groups by room, carries speaker identity when present, and omits iconData when absent.
  const room = JSON.parse(apnsRequest({ title: "Room", body: "Hi", tag: "room:r1", url: "/?room=r1", room: "r1", speaker: "bambi", speakerName: "Bambi" }).body);
  assert.equal(room.aps["thread-id"], "room:r1");
  assert.equal(room.aps["mutable-content"], 1);
  assert.equal(room.room, "r1");
  assert.equal(room.speaker, "bambi");
  assert.equal(room.speakerName, "Bambi");
  assert.equal("icon" in room || "iconData" in room, false);
});

test("a resolution is a background push with no alert, and a long text is clipped under 4 KB", () => {
  const resolved = apnsRequest({ title: "Ada", body: "Answered", tag: "waiting:ada:t", url: "/?bot=ada", bot: "ada", kind: "resolved" });
  assert.equal(resolved.headers["apns-push-type"], "background");
  assert.equal(resolved.headers["apns-priority"], "5");
  assert.equal(resolved.headers["apns-collapse-id"], undefined);
  const body = JSON.parse(resolved.body);
  assert.equal(typeof body.sentAt, "number");
  assert.deepEqual({ ...body, sentAt: 0 }, { aps: { "content-available": 1 }, bot: "ada", tag: pushTopic("waiting:ada:t"), kind: "resolved", sentAt: 0 });
  assert.equal(JSON.parse(apnsRequest({ title: "A", body: "B", tag: "t", url: "/", kind: "resolved" }, 1234).body).sentAt, 1234);

  const long = apnsRequest({ title: "T".repeat(3000), body: "B".repeat(3000), tag: "ada", url: "/", bot: "ada" });
  assert.ok(Buffer.byteLength(long.body) <= 4096);
  assert.equal([...JSON.parse(long.body).aps.alert.title].length, 80);

  // Oversized iconData is dropped while keeping full short alert text.
  const hugeIcon = apnsRequest({ title: "Ada", body: "Done", tag: "ada", url: "/?bot=ada", bot: "ada", iconData: "data:image/png;base64," + "A".repeat(5000) });
  assert.ok(Buffer.byteLength(hugeIcon.body) <= 4096);
  const hugeIconParsed = JSON.parse(hugeIcon.body);
  assert.equal("iconData" in hugeIconParsed, false);
  assert.equal(hugeIconParsed.aps.alert.body, "Done");

  // Multibyte emoji and CJK text plus oversized synthetic URL stay strictly under 4 KB.
  const multibyte = apnsRequest({ title: "🤖".repeat(1200), body: "日本語テスト".repeat(900), tag: "t".repeat(500), url: "/?q=" + "x".repeat(4500), bot: "ada" });
  assert.ok(Buffer.byteLength(multibyte.body) <= 4096);

  // iconData goes before any text is clipped: dropping it alone is enough here, so the long title stays whole.
  const longTitle = "Ada finished the nightly build and wrote up every failing test with a suggested fix for each one";
  const iconFirst = JSON.parse(apnsRequest({ title: longTitle, body: "Done", tag: "ada", url: "/?bot=ada", bot: "ada", iconData: "data:image/png;base64," + "A".repeat(3900) }).body);
  assert.equal("iconData" in iconFirst, false);
  assert.equal(iconFirst.aps.alert.title, longTitle);
});

test("an alert and its resolution share one short tag and stay within 4 KB, even for a 2,100-character thread id", () => {
  const thread = "t".repeat(2_100);
  const tag = `waiting:ada:${thread}`;
  const base = { title: "Ada", body: "Needs you", tag, url: `/?bot=ada&thread=${thread}`, bot: "ada", thread };
  for (const originHash of [undefined, "0123456789abcdef"]) {
    const alert = apnsRequest({ ...base, kind: "waiting", iconData: "data:image/png;base64," + "A".repeat(1500) }, 1_000, originHash);
    const resolved = apnsRequest({ ...base, kind: "resolved" }, 2_000, originHash);
    assert.ok(Buffer.byteLength(alert.body) <= 4096, "alert fits");
    assert.ok(Buffer.byteLength(resolved.body) <= 4096, "resolution fits");
    const alertBody = JSON.parse(alert.body);
    const resolvedBody = JSON.parse(resolved.body);
    assert.equal(alertBody.tag, pushTopic(tag));
    assert.equal(alert.headers["apns-collapse-id"], pushTopic(tag));
    assert.equal(resolvedBody.tag, alertBody.tag, "the resolution names the notice it removes");
    assert.ok(resolvedBody.tag.length <= 32);
    assert.equal(resolvedBody.kind, "resolved");
    assert.equal(resolvedBody.sentAt, 2_000);
    assert.equal(resolvedBody.originHash, originHash);
    assert.equal(alertBody.originHash, originHash);
  }
  // A thread id too long for any route: the resolution keeps only what the app needs.
  const huge = "h".repeat(5_000);
  const resolved = apnsRequest({ title: "Ada", body: "x", tag: `waiting:ada:${huge}`, url: "/", bot: "ada", thread: huge, kind: "resolved" }, 3_000, "0123456789abcdef");
  assert.ok(Buffer.byteLength(resolved.body) <= 4096);
  assert.deepEqual(JSON.parse(resolved.body), { aps: { "content-available": 1 }, tag: pushTopic(`waiting:ada:${huge}`), kind: "resolved", sentAt: 3_000, originHash: "0123456789abcdef" });
});

test("originHash rides on every alert and resolution, through compaction, and is left out when not given", () => {
  const originHash = "0123456789abcdef";
  const plain = JSON.parse(apnsRequest({ title: "Ada", body: "Done", tag: "ada", url: "/?bot=ada", bot: "ada" }, 0, originHash).body);
  assert.equal(plain.originHash, originHash);
  const resolved = JSON.parse(apnsRequest({ title: "Ada", body: "x", tag: "ada", url: "/", bot: "ada", kind: "resolved" }, 0, originHash).body);
  assert.equal(resolved.originHash, originHash);
  // Clipped text and compacted routing.
  const compacted = apnsRequest({ title: "T".repeat(3000), body: "B".repeat(3000), tag: "ada", url: "/?q=" + "x".repeat(3900), bot: "ada", iconData: "data:image/png;base64," + "A".repeat(5000) }, 0, originHash);
  assert.ok(Buffer.byteLength(compacted.body) <= 4096);
  const compactedBody = JSON.parse(compacted.body);
  // No url, so a tap rebuilds the Bot's route instead of opening "/".
  assert.equal("url" in compactedBody, false);
  assert.equal(compactedBody.bot, "ada");
  assert.equal(compactedBody.originHash, originHash);
  const compactedRoom = JSON.parse(apnsRequest({ title: "T".repeat(3000), body: "B".repeat(3000), tag: "r", url: "/?q=" + "x".repeat(3900), room: "standup", bot: "ada", thread: "t-1" }, 0, originHash).body);
  assert.equal("url" in compactedRoom, false);
  assert.equal(compactedRoom.room, "standup");
  assert.equal("thread" in compactedRoom, false);
  // The minimal fallback (routing that can't be compacted enough) keeps it too.
  const minimal = apnsRequest({ title: "A", body: "B", tag: "a", url: "/", bot: "ada", speaker: "bambi", room: "r".repeat(4100) }, 0, originHash);
  const minimalBody = JSON.parse(minimal.body);
  assert.ok(Buffer.byteLength(minimal.body) <= 4096);
  assert.equal(minimalBody.aps["mutable-content"], undefined, "this is the minimal fallback");
  assert.equal(minimalBody.originHash, originHash);
  assert.equal(minimalBody.sentAt, 0, "sentAt survives the minimal fallback");
  assert.equal(compactedBody.sentAt, 0, "and compaction");
  // Older apps register without one, and a malformed value is never sent.
  assert.equal("originHash" in JSON.parse(apnsRequest({ title: "A", body: "B", tag: "a", url: "/" }).body), false);
  assert.equal("originHash" in JSON.parse(apnsRequest({ title: "A", body: "B", tag: "a", url: "/" }, 0, "../../etc").body), false);
  assert.equal("originHash" in JSON.parse(apnsRequest({ title: "A", body: "B", tag: "a", url: "/", kind: "resolved" }).body), false);
});

test("the client picks the host by environment and sends Apple's headers", async (t) => {
  const apple = await mockApple();
  const client = createApnsClient(config, { hosts: apple.hosts, connectOptions: apple.connectOptions });
  t.after(async () => {
    client.close();
    await apple.close();
  });
  const request = apnsRequest({ title: "Ada", body: "Done", tag: "ada", url: "/?bot=ada", bot: "ada" });

  assert.deepEqual(await client.send({ token: TOKEN_A, environment: "production" }, request), { status: 200, apnsId: "id-1" });
  assert.equal((await client.send({ token: TOKEN_B, environment: "sandbox" }, request)).status, 200);
  assert.deepEqual(apple.seen.map((entry) => entry.host), ["production", "sandbox"]);
  const [first] = apple.seen;
  assert.equal(first!.headers[":method"], "POST");
  assert.equal(first!.headers[":path"], `/3/device/${TOKEN_A}`);
  assert.equal(first!.headers["apns-topic"], BUNDLE);
  assert.equal(first!.headers["apns-push-type"], "alert");
  assert.equal(first!.headers["apns-priority"], "10");
  assert.equal(first!.headers["apns-collapse-id"], "ada");
  const bearer = String(first!.headers.authorization);
  assert.match(bearer, /^bearer [\w-]+\.[\w-]+\.[\w-]+$/u);
  assert.equal(signedBy(bearer.slice("bearer ".length), pair.publicKey), true);
  // One connection and one token serve both pushes on a host.
  assert.equal(apple.seen[1]!.headers.authorization, first!.headers.authorization);
  assert.equal(first!.body.aps.alert.body, "Done");
  if (!apple.tls) t.diagnostic("openssl not found: the mock ran over cleartext HTTP/2");
});

test("an expired provider token is signed again and the push retried once", async (t) => {
  let calls = 0;
  const apple = await mockApple(() => (++calls === 1 ? { status: 403, reason: "ExpiredProviderToken" } : { status: 200 }));
  let now = Date.parse("2026-12-01T00:00:00Z");
  const client = createApnsClient(config, { hosts: apple.hosts, connectOptions: apple.connectOptions, now: () => (now += 1_000) });
  t.after(async () => {
    client.close();
    await apple.close();
  });
  const result = await client.send({ token: TOKEN_A, environment: "production" }, apnsRequest({ title: "A", body: "B", tag: "a", url: "/" }));
  assert.equal(result.status, 200);
  assert.equal(apple.seen.length, 2);
  assert.notEqual(apple.seen[0]!.headers.authorization, apple.seen[1]!.headers.authorization);
});

test("pushes refused together as expired share one new provider token", async (t) => {
  const seenTokens = new Set<string>();
  let first: string | undefined;
  // Apple calls the first token expired; any newer one is fine.
  const apple = await mockApple((seen) => {
    const jwt = String(seen.headers.authorization);
    seenTokens.add(jwt);
    first ??= jwt;
    return jwt === first ? { status: 403, reason: "ExpiredProviderToken" } : { status: 200 };
  });
  let now = Date.parse("2026-12-01T00:00:00Z");
  const client = createApnsClient(config, { hosts: apple.hosts, connectOptions: apple.connectOptions, now: () => (now += 1_000) });
  t.after(async () => {
    client.close();
    await apple.close();
  });
  const request = apnsRequest({ title: "A", body: "B", tag: "a", url: "/" });
  const results = await Promise.all([TOKEN_A, TOKEN_B, TOKEN_C].map((token) => client.send({ token, environment: "production" }, request)));
  assert.deepEqual(results.map((result) => result.status), [200, 200, 200]);
  assert.equal(seenTokens.size, 2, "one expired token, one replacement for all three retries");
});

test("a connection that stops answering is dropped, and the next push opens a new one", async (t) => {
  let stall = true;
  const streams: http2.ServerHttp2Stream[] = [];
  const sessions = new Set<http2.ServerHttp2Session>();
  const server = http2.createServer();
  let connections = 0;
  server.on("session", (session: http2.ServerHttp2Session) => {
    connections += 1;
    sessions.add(session);
    session.on("close", () => sessions.delete(session));
  });
  server.on("stream", (stream: http2.ServerHttp2Stream) => {
    streams.push(stream);
    stream.on("error", () => {});
    stream.resume();
    if (stall) return;
    stream.on("end", () => { stream.respond({ ":status": 200 }); stream.end(); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = createApnsClient(config, { hosts: { production: origin, sandbox: origin }, timeoutMs: 200 });
  t.after(async () => {
    client.close();
    for (const session of sessions) session.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  const request = apnsRequest({ title: "A", body: "B", tag: "a", url: "/" });
  await assert.rejects(client.send({ token: TOKEN_A, environment: "production" }, request), /did not answer/u);
  stall = false;
  assert.equal((await client.send({ token: TOKEN_A, environment: "production" }, request)).status, 200);
  assert.equal(connections, 2);
});

/** A cleartext HTTP/2 stand-in whose streams the test answers, stalls or resets itself. */
async function scriptedApple(onStream: (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => void) {
  const sessions = new Set<http2.ServerHttp2Session>();
  const server = http2.createServer();
  let connections = 0;
  server.on("session", (session: http2.ServerHttp2Session) => {
    connections += 1;
    sessions.add(session);
    session.on("close", () => sessions.delete(session));
  });
  server.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
    stream.on("error", () => {});
    stream.resume();
    onStream(stream, headers);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    sessions,
    connections: () => connections,
    close: async () => {
      for (const session of sessions) session.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("a push that times out cancels only its own stream: another on the same connection is still answered", async (t) => {
  let held: (() => void) | undefined;
  let heldArrived: () => void = () => {};
  const arrived = new Promise<void>((resolve) => { heldArrived = resolve; });
  const apple = await scriptedApple((stream, headers) => {
    const path = String(headers[":path"]);
    if (path.endsWith(TOKEN_A)) return; // never answered
    if (path.endsWith(TOKEN_B)) {
      stream.on("end", () => {
        held = () => { stream.respond({ ":status": 200 }); stream.end(); };
        heldArrived();
      });
      return;
    }
    stream.on("end", () => { stream.respond({ ":status": 200 }); stream.end(); });
  });
  const client = createApnsClient(config, { hosts: { production: apple.origin, sandbox: apple.origin }, timeoutMs: 300 });
  t.after(async () => {
    client.close();
    await apple.close();
  });
  const request = apnsRequest({ title: "A", body: "B", tag: "a", url: "/" });

  const stalled = client.send({ token: TOKEN_A, environment: "production" }, request);
  const stalledRejected = assert.rejects(stalled, /did not answer/u);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const sibling = client.send({ token: TOKEN_B, environment: "production" }, request);
  await arrived;
  await stalledRejected;
  // The connection is dropped for new pushes but kept open for the one still in flight.
  assert.equal(apple.sessions.size, 1);
  held!();
  assert.equal((await sibling).status, 200);
  assert.equal(apple.connections(), 1, "both pushes shared one connection");

  // With nothing left on it, the dropped connection closes instead of lingering.
  for (let waited = 0; apple.sessions.size > 0 && waited < 2_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(apple.sessions.size, 0, "the dropped connection closed");

  assert.equal((await client.send({ token: TOKEN_C, environment: "production" }, request)).status, 200);
  assert.equal(apple.connections(), 2, "the next push opened a new connection");
});

test("a stream reset before Apple's headers rejects instead of answering status 0", async (t) => {
  const apple = await scriptedApple((stream) => {
    stream.on("end", () => stream.close(http2.constants.NGHTTP2_NO_ERROR));
  });
  const client = createApnsClient(config, { hosts: { production: apple.origin, sandbox: apple.origin }, timeoutMs: 2_000 });
  t.after(async () => {
    client.close();
    await apple.close();
  });
  const request = apnsRequest({ title: "A", body: "B", tag: "a", url: "/" });
  await assert.rejects(client.send({ token: TOKEN_A, environment: "production" }, request), /closed without a response status/u);
});

test("a stalled Web Push service does not hold back the iPhones", async () => {
  const file = path.join(await tempDir(), "push.json");
  let releaseWeb!: () => void;
  const webDone = new Promise<void>((resolve) => { releaseWeb = resolve; });
  let apnsAt = 0;
  const store = createPushStore({
    file,
    sender: async () => { await webDone; },
    apns: { bundleId: BUNDLE, send: async () => { apnsAt = Date.now(); return { status: 200 }; } },
  });
  await store.subscribe({ endpoint: "https://push.example/sub/1", keys: { p256dh: "p256dh-value-1234567890", auth: "auth-value-1234" } });
  await store.registerApns({ token: TOKEN_A, environment: "production" });
  const sending = store.send({ title: "A", body: "B", tag: "a", url: "/", bot: "ada" });
  for (let i = 0; i < 100 && !apnsAt; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(apnsAt, "APNs went out while Web Push was still waiting");
  releaseWeb();
  assert.equal((await sending).sent, 2);
});

/** A push store wired to the mock Apple with a real client. */
async function storeWithApple(t: test.TestContext, reply?: (seen: Seen) => Reply, extra: { maskText?: (text: string) => string; now?: () => Date } = {}) {
  const apple = await mockApple(reply);
  const client = createApnsClient(config, { hosts: apple.hosts, connectOptions: apple.connectOptions });
  t.after(async () => {
    client.close();
    await apple.close();
  });
  const file = path.join(await tempDir(), "push.json");
  const webSent: string[] = [];
  const store = createPushStore({
    file,
    sender: async (_subscription, payload) => { webSent.push(payload); },
    apns: { bundleId: BUNDLE, send: client.send },
    ...extra,
  });
  return { apple, store, file, webSent };
}

test("a push fans out to Web Push and every iPhone, masked, and a test reaches only the iPhone that asked", async (t) => {
  const { apple, store, webSent } = await storeWithApple(t, undefined, { maskText: (text) => text.replaceAll("sk-secret", "[redacted]") });
  await store.subscribe({ endpoint: "https://push.example/sub/1", keys: { p256dh: "p256dh-value-1234567890", auth: "auth-value-1234" } });
  assert.deepEqual(await store.registerApns({ token: TOKEN_A, environment: "production", bundleId: BUNDLE }), { ok: true, devices: 1 });
  // Uppercase hex from an older client is the same token.
  assert.deepEqual(await store.registerApns({ token: TOKEN_B.toUpperCase(), environment: "sandbox" }), { ok: true, devices: 2 });
  assert.equal(await store.apnsDevices(), 2);

  const result = await store.send({ title: "Ada sk-secret", body: "key sk-secret", tag: "ada", url: "/?bot=ada", bot: "ada", kind: "finished" });
  assert.deepEqual(result, { sent: 3, removed: 0, watching: 0 });
  assert.equal(webSent.length, 1);
  assert.deepEqual(apple.seen.map((entry) => entry.host).sort(), ["production", "sandbox"]);
  for (const { body } of apple.seen) {
    assert.deepEqual(body.aps.alert, { title: "Ada [redacted]", body: "key [redacted]" });
    assert.equal(body.kind, "finished");
  }
  assert.doesNotMatch(webSent[0]!, /sk-secret/u);

  apple.seen.length = 0;
  const test = await store.send({ title: "Threebot", body: "Test", tag: "test:notification", url: "/" }, { apnsToken: TOKEN_B });
  assert.equal(test.sent, 1);
  assert.equal(webSent.length, 1, "a test for an iPhone sends no Web Push");
  assert.deepEqual(apple.seen.map((entry) => entry.headers[":path"]), [`/3/device/${TOKEN_B}`]);
  apple.seen.length = 0;
  await store.send({ title: "Threebot", body: "Test", tag: "test:notification", url: "/" }, { endpoint: "https://push.example/sub/1" });
  assert.equal(apple.seen.length, 0, "a browser test sends nothing to iPhones");
});

test("Apple's 410 Unregistered and 400 BadDeviceToken forget the token; other refusals keep it", async (t) => {
  const answers: Record<string, Reply> = {
    [TOKEN_A]: { status: 410, reason: "Unregistered" },
    [TOKEN_B]: { status: 400, reason: "BadDeviceToken" },
    [TOKEN_C]: { status: 429, reason: "TooManyRequests" },
  };
  const { store, file } = await storeWithApple(t, (seen) => answers[String(seen.headers[":path"]).split("/").pop()!]!);
  for (const token of [TOKEN_A, TOKEN_B, TOKEN_C]) await store.registerApns({ token, environment: "production" });
  const result = await store.send({ title: "Ada", body: "Done", tag: "ada", url: "/", bot: "ada" });
  // The first reason wins; a pruned token's reason counts, so a test can say why nothing arrived.
  assert.deepEqual(result, { sent: 0, removed: 2, watching: 0, error: "Unregistered" });
  assert.equal(await store.hasApns(TOKEN_A), false);
  assert.equal(await store.hasApns(TOKEN_B), false);
  assert.equal(await store.hasApns(TOKEN_C), true);
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(saved.apns.map((device: { token: string }) => device.token), [TOKEN_C]);
});

test("an iPhone that reports a Bot on screen is not sent that Bot's push until the claim lapses", async (t) => {
  let now = Date.parse("2026-12-01T00:00:00Z");
  const { apple, store } = await storeWithApple(t, undefined, { now: () => new Date(now) });
  await store.registerApns({ token: TOKEN_A, environment: "production" });
  await store.registerApns({ token: TOKEN_B, environment: "production" });
  assert.deepEqual(await store.apnsPresence(TOKEN_A, "ada"), { ok: true, watching: true });
  assert.equal((await store.apnsPresence(TOKEN_A, "bad bot!")).ok, false);
  assert.deepEqual(await store.apnsPresence(TOKEN_C, "ada"), { ok: true, watching: false }, "an unknown token claims nothing");

  const first = await store.send({ title: "Ada", body: "Done", tag: "ada", url: "/", bot: "ada" });
  assert.deepEqual(first, { sent: 1, removed: 0, watching: 1 });
  assert.deepEqual(apple.seen.map((entry) => entry.headers[":path"]), [`/3/device/${TOKEN_B}`]);
  // Another Bot still arrives; a resolution is never held back.
  assert.equal((await store.send({ title: "Bob", body: "Done", tag: "bob", url: "/", bot: "bob" })).sent, 2);
  assert.equal((await store.send({ title: "Ada", body: "Answered", tag: "waiting:ada:t", url: "/", bot: "ada", kind: "resolved" })).sent, 2);

  now += 31_000;
  assert.equal((await store.send({ title: "Ada", body: "Done", tag: "ada", url: "/", bot: "ada" })).sent, 2, "the claim lapsed");
  await store.apnsPresence(TOKEN_A, "ada");
  await store.apnsPresence(TOKEN_A, null);
  assert.equal((await store.send({ title: "Ada", body: "Done", tag: "ada", url: "/", bot: "ada" })).sent, 2, "looking away clears it");
});

test("without APNs configured, registration is refused and saved iPhones are kept but not sent to", async () => {
  const file = path.join(await tempDir(), "push.json");
  const store = createPushStore({ file, sender: async () => {} });
  assert.equal(store.apnsConfigured(), false);
  const refused = await store.registerApns({ token: TOKEN_A, environment: "production" });
  assert.equal(refused.ok, false);
  assert.equal("unconfigured" in refused && refused.unconfigured, true);
  await store.publicKey();
  assert.equal("apns" in JSON.parse(await readFile(file, "utf8")), false, "a Web Push-only gateway writes what it always wrote");

  // A gateway that had APNs and restarted without its key forgets no iPhone.
  const saved = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...saved, apns: [{ token: TOKEN_A, environment: "sandbox", createdAt: "2026-12-01T00:00:00.000Z" }, { token: "nope", environment: "sandbox" }] }));
  let calls = 0;
  const restarted = createPushStore({ file, sender: async () => {} });
  assert.equal(await restarted.apnsDevices(), 1);
  assert.deepEqual(await restarted.send({ title: "A", body: "B", tag: "a", url: "/" }), { sent: 0, removed: 0, watching: 0 });
  const configured = createPushStore({ file, sender: async () => {}, apns: { bundleId: BUNDLE, send: async () => { calls += 1; return { status: 200 }; } } });
  assert.equal(await configured.hasApns(TOKEN_A), true);
  assert.equal((await configured.send({ title: "A", body: "B", tag: "a", url: "/" })).sent, 1);
  assert.equal(calls, 1);
});

test("each iPhone's pushes carry the originHash it registered with; older apps get none", async (t) => {
  const { apple, store, file } = await storeWithApple(t);
  assert.deepEqual(await store.registerApns({ token: TOKEN_A, environment: "production", originHash: "0123456789abcdef" }), { ok: true, devices: 1 });
  assert.deepEqual(await store.registerApns({ token: TOKEN_B, environment: "production" }), { ok: true, devices: 2 });
  // A malformed value is refused, never quietly dropped: the app would get pushes it can't tie to this gateway.
  for (const originHash of ["NOT-A-HASH", "0123456789ABCDEF", "0123456789abcde", 42, null]) {
    const refused = await store.registerApns({ token: TOKEN_C, environment: "production", originHash });
    assert.equal(refused.ok, false, `originHash ${String(originHash)} is refused`);
    assert.match(!refused.ok ? refused.message : "", /originHash/u);
  }
  assert.equal(await store.hasApns(TOKEN_C), false, "a refused registration stores nothing");
  assert.deepEqual(await store.registerApns({ token: TOKEN_C, environment: "production" }), { ok: true, devices: 3 });
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(saved.apns.map((device: { token: string; originHash?: string }) => [device.token, device.originHash]), [[TOKEN_A, "0123456789abcdef"], [TOKEN_B, undefined], [TOKEN_C, undefined]]);

  // Kept across a restart.
  const restarted = createPushStore({ file, sender: async () => {}, apns: { bundleId: BUNDLE, send: async () => ({ status: 200 }) } });
  assert.equal(await restarted.apnsDevices(), 3);
  assert.equal(JSON.parse(await readFile(file, "utf8")).apns[0].originHash, "0123456789abcdef");

  const byToken = (path: string) => apple.seen.find((entry) => entry.headers[":path"] === path)!.body;
  await store.send({ title: "Ada", body: "Done", tag: "waiting:ada:t", url: "/?bot=ada", bot: "ada", kind: "waiting" });
  assert.equal(byToken(`/3/device/${TOKEN_A}`).originHash, "0123456789abcdef");
  assert.equal("originHash" in byToken(`/3/device/${TOKEN_B}`), false);
  assert.equal("originHash" in byToken(`/3/device/${TOKEN_C}`), false);
  apple.seen.length = 0;
  await store.send({ title: "Ada", body: "Answered", tag: "waiting:ada:t", url: "/?bot=ada", bot: "ada", kind: "resolved" });
  assert.equal(byToken(`/3/device/${TOKEN_A}`).originHash, "0123456789abcdef");
  assert.equal(byToken(`/3/device/${TOKEN_A}`).kind, "resolved");
  assert.equal("originHash" in byToken(`/3/device/${TOKEN_B}`), false);
  // Compacted under 4 KB, still bound to its gateway.
  apple.seen.length = 0;
  await store.send({ title: "T".repeat(3000), body: "B".repeat(3000), tag: "ada", url: "/?q=" + "x".repeat(3900), bot: "ada", iconData: "data:image/png;base64," + "A".repeat(5000) });
  const compacted = byToken(`/3/device/${TOKEN_A}`);
  assert.equal("url" in compacted, false);
  assert.equal(compacted.bot, "ada");
  assert.equal(compacted.originHash, "0123456789abcdef");
});

test("a room push masks a secret in speakerName on Web Push and APNs alike", async (t) => {
  const { apple, store, webSent } = await storeWithApple(t, undefined, { maskText: (text) => text.replaceAll("sk-secret-123", "[redacted]") });
  await store.subscribe({ endpoint: "https://push.example/sub/1", keys: { p256dh: "p256dh-value-1234567890", auth: "auth-value-1234" } });
  await store.registerApns({ token: TOKEN_A, environment: "production" });
  const result = await store.send({ title: "Room", body: "Hi", tag: "room:r1", url: "/?room=r1", room: "r1", speaker: "bambi", speakerName: "Bambi sk-secret-123" });
  assert.equal(result.sent, 2);
  assert.equal(webSent.length, 1);
  assert.doesNotMatch(webSent[0]!, /sk-secret-123/u);
  assert.equal(JSON.parse(webSent[0]!).speakerName, "Bambi [redacted]");
  assert.equal(apple.seen.length, 1);
  assert.equal(apple.seen[0]!.body.speakerName, "Bambi [redacted]");
  assert.doesNotMatch(JSON.stringify(apple.seen[0]!.body), /sk-secret-123/u);
});

test("registration checks the token, environment and app, and keeps the device cap", async () => {
  const file = path.join(await tempDir(), "push.json");
  const store = createPushStore({ file, sender: async () => {}, apns: { bundleId: BUNDLE, send: async () => ({ status: 200 }) } });
  assert.equal((await store.registerApns({ token: "xyz", environment: "production" })).ok, false);
  assert.equal((await store.registerApns({ token: TOKEN_A, environment: "development" })).ok, false);
  const wrongApp = await store.registerApns({ token: TOKEN_A, environment: "production", bundleId: "com.example.other" });
  assert.equal(wrongApp.ok, false);
  assert.match(!wrongApp.ok ? wrongApp.message : "", /dev\.threebot\.mobile/u);
  for (let i = 0; i < 20; i += 1) assert.equal((await store.registerApns({ token: i.toString(16).padStart(64, "0"), environment: "production" })).ok, true);
  assert.equal((await store.registerApns({ token: TOKEN_A, environment: "production" })).ok, false, "the 21st iPhone is refused");
  assert.equal((await store.registerApns({ token: "0".repeat(64), environment: "sandbox" })).ok, true, "re-registering a known token is not a new device");
  assert.deepEqual(await store.unregisterApns("0".repeat(64)), { ok: true, devices: 19 });
});

/** The push routes on a real HTTP server, with the gateway's own body and response helpers. */
async function routesServer(t: test.TestContext, store: ReturnType<typeof createPushStore>) {
  const routes = createPushRoutes({ pushStore: store, sendBotImage: async () => {}, send, readBody, requireJson });
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (!(await routes.handle(req, res, url))) send(res, 404, { error: "not found" });
    } catch (error) {
      send(res, (error as { status?: number }).status ?? 500, { error: (error as Error).message });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (route: string, body: unknown, type = "application/json") => {
    const response = await fetch(base + route, { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const get = async (route: string) => (await fetch(base + route)).json() as Promise<Record<string, unknown>>;
  return { post, get };
}

test("the /api/push/apns routes register, report, test, track presence and unregister", async (t) => {
  const { apple, store } = await storeWithApple(t);
  const { post, get } = await routesServer(t, store);

  assert.deepEqual(await get("/api/push"), { publicKey: await store.publicKey(), devices: 0, apnsConfigured: true, apnsDevices: 0 });
  assert.equal((await post("/api/push/apns/register", { token: TOKEN_A, environment: "production" }, "text/plain")).status, 415);
  assert.equal((await post("/api/push/apns/register", { token: "nope", environment: "production" })).status, 400);
  const badOrigin = await post("/api/push/apns/register", { token: TOKEN_A, environment: "sandbox", bundleId: BUNDLE, originHash: "../../etc" });
  assert.equal(badOrigin.status, 400, "a malformed originHash is refused, not dropped");
  assert.match(String(badOrigin.body.error), /originHash/u);
  assert.equal((await get(`/api/push?apnsToken=${TOKEN_A}`)).apnsRegistered, false);
  assert.deepEqual(await post("/api/push/apns/register", { token: TOKEN_A, environment: "sandbox", bundleId: BUNDLE, originHash: "fedcba9876543210" }), { status: 200, body: { ok: true, devices: 1 } });
  assert.equal((await get(`/api/push?apnsToken=${TOKEN_A.toUpperCase()}`)).apnsRegistered, true);
  assert.equal((await get(`/api/push?apnsToken=${TOKEN_B}`)).apnsRegistered, false);
  assert.equal((await get("/api/push")).apnsDevices, 1);

  assert.equal((await post("/api/push/apns/test", { token: TOKEN_B })).status, 400, "an unregistered token gets no test");
  const sent = await post("/api/push/apns/test", { token: TOKEN_A });
  assert.deepEqual(sent, { status: 200, body: { sent: 1, removed: 0, watching: 0 } });
  assert.equal(apple.seen.at(-1)!.host, "sandbox");
  assert.equal(apple.seen.at(-1)!.body.tag, pushTopic("test:notification"));
  assert.equal(apple.seen.at(-1)!.body.originHash, "fedcba9876543210", "the route stores the origin the app sent");

  assert.deepEqual(await post("/api/push/apns/presence", { token: TOKEN_A, bot: "ada" }), { status: 200, body: { ok: true, watching: true } });
  assert.equal((await post("/api/push/apns/presence", { token: TOKEN_A, bot: "../etc" })).status, 400);

  assert.deepEqual(await post("/api/push/apns/unregister", { token: TOKEN_A }), { status: 200, body: { ok: true, devices: 0 } });
  assert.equal((await get(`/api/push?apnsToken=${TOKEN_A}`)).apnsRegistered, false);
});

test("unregister and presence refuse a missing or malformed token before writing, and a valid unknown token is a no-op success", async (t) => {
  const { store, file } = await storeWithApple(t);
  const { post } = await routesServer(t, store);
  assert.equal((await post("/api/push/apns/register", { token: TOKEN_A, environment: "production" })).status, 200);
  // The store keeps its state in memory: with the file gone, any write would bring it back.
  await rm(file);
  const malformed: Record<string, unknown>[] = [{}, { token: 42 }, { token: "nope" }, { token: "a".repeat(63) }, { token: "g".repeat(64) }, { token: "ab".repeat(101) }];
  for (const route of ["/api/push/apns/unregister", "/api/push/apns/presence"]) {
    for (const body of malformed) {
      const answer = await post(route, { ...body, bot: "ada" });
      assert.equal(answer.status, 400, `${route} refuses ${JSON.stringify(body)}`);
      assert.match(String(answer.body.error), /APNs device token/u);
    }
  }
  await assert.rejects(readFile(file, "utf8"), { code: "ENOENT" }, "a refused token writes nothing");
  assert.equal(await store.hasApns(TOKEN_A), true, "the registered iPhone is untouched");

  // A valid token this gateway doesn't hold is already gone: success, as before.
  assert.deepEqual(await post("/api/push/apns/presence", { token: TOKEN_C, bot: "ada" }), { status: 200, body: { ok: true, watching: false } });
  assert.deepEqual(await post("/api/push/apns/unregister", { token: TOKEN_C }), { status: 200, body: { ok: true, devices: 1 } });
  assert.deepEqual(await post("/api/push/apns/unregister", { token: TOKEN_A.toUpperCase() }), { status: 200, body: { ok: true, devices: 0 } }, "the token is matched case-insensitively");
  assert.deepEqual(await post("/api/push/apns/unregister", { token: TOKEN_A }), { status: 200, body: { ok: true, devices: 0 } }, "unregistering twice is still fine");
});

test("apnsRegistered with apnsOriginHash needs the record to carry that address, so a legacy record registers again", async (t) => {
  const { apple, store } = await storeWithApple(t);
  const { post, get } = await routesServer(t, store);
  const originHash = "fedcba9876543210";
  // A record from before the app sent its address.
  assert.equal((await post("/api/push/apns/register", { token: TOKEN_A, environment: "production" })).status, 200);
  assert.equal((await get(`/api/push?apnsToken=${TOKEN_A}`)).apnsRegistered, true, "the token alone still matches");
  assert.equal((await get(`/api/push?apnsToken=${TOKEN_A}&apnsOriginHash=${originHash}`)).apnsRegistered, false, "no address on the record");
  // The app registers again with its address: the record gains it, still one device.
  assert.deepEqual(await post("/api/push/apns/register", { token: TOKEN_A, environment: "production", originHash }), { status: 200, body: { ok: true, devices: 1 } });
  assert.equal((await get(`/api/push?apnsToken=${TOKEN_A}&apnsOriginHash=${originHash}`)).apnsRegistered, true);
  // Another address of the same gateway, or a malformed one, does not match.
  assert.equal((await get(`/api/push?apnsToken=${TOKEN_A}&apnsOriginHash=0123456789abcdef`)).apnsRegistered, false);
  assert.equal((await get(`/api/push?apnsToken=${TOKEN_A}&apnsOriginHash=..%2Fetc`)).apnsRegistered, false);
  assert.equal(await store.hasApns(TOKEN_A, originHash), true);
  assert.equal(await store.hasApns(TOKEN_A, "0123456789abcdef"), false);
  // Pushes now carry the address the app registered from.
  await store.send({ title: "A", body: "B", tag: "a", url: "/" });
  assert.equal(apple.seen.at(-1)!.body.originHash, originHash);
});

test("a gateway without APNs answers 409 to registration, so the app offers the web app instead", async (t) => {
  const store = createPushStore({ file: path.join(await tempDir(), "push.json"), sender: async () => {} });
  const { post, get } = await routesServer(t, store);
  assert.equal((await get("/api/push")).apnsConfigured, false);
  const refused = await post("/api/push/apns/register", { token: TOKEN_A, environment: "production" });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.apnsConfigured, false);
});

test("iPhones are sent to at once, so a slow APNs holds a push for one wait, not one per device", async () => {
  const file = path.join(await tempDir(), "push.json");
  const delays: Record<string, number> = { [TOKEN_A]: 150, [TOKEN_B]: 100, [TOKEN_C]: 125 };
  let inFlight = 0;
  let mostInFlight = 0;
  const store = createPushStore({
    file,
    sender: async () => {},
    apns: {
      bundleId: BUNDLE,
      send: async (device) => {
        inFlight += 1;
        mostInFlight = Math.max(mostInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, delays[device.token]));
        inFlight -= 1;
        // The slowest device fails first in device order; a later, faster one fails too.
        if (device.token === TOKEN_A) return { status: 500, reason: "InternalServerError" };
        if (device.token === TOKEN_B) return { status: 410, reason: "Unregistered" };
        return { status: 200 };
      },
    },
  });
  for (const token of [TOKEN_A, TOKEN_B, TOKEN_C]) await store.registerApns({ token, environment: "production" });
  const result = await store.send({ title: "Ada", body: "Done", tag: "ada", url: "/", bot: "ada" });
  // Together means one wait, not three in a row. A clock would say so too, but not on a busy machine.
  assert.equal(mostInFlight, 3, "all three requests were in flight together");
  // Device order decides the reported error, not which answer came back first.
  assert.deepEqual(result, { sent: 1, removed: 1, watching: 0, error: "InternalServerError" });
  assert.equal(await store.hasApns(TOKEN_B), false);
  assert.equal(await store.hasApns(TOKEN_A), true);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).apns.map((device: { token: string }) => device.token), [TOKEN_A, TOKEN_C]);
});

test("a token registered again while its push is in flight survives that push's pruning", async () => {
  const file = path.join(await tempDir(), "push.json");
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const store = createPushStore({
    file,
    sender: async () => {},
    apns: {
      bundleId: BUNDLE,
      send: async (device) => {
        calls += 1;
        if (device.token === TOKEN_A) {
          await held;
          return { status: 410, reason: "Unregistered" };
        }
        return { status: 200 };
      },
    },
  });
  await store.registerApns({ token: TOKEN_A, environment: "production" });
  await store.registerApns({ token: TOKEN_B, environment: "production" });
  const sending = store.send({ title: "Ada", body: "Done", tag: "ada", url: "/", bot: "ada" });
  for (let i = 0; i < 200 && calls < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(calls, 2, "both requests are in flight together");
  // The app registers the same token again (a fresh record) before Apple's 410 for the old one lands.
  assert.deepEqual(await store.registerApns({ token: TOKEN_A, environment: "sandbox", originHash: "0123456789abcdef" }), { ok: true, devices: 2 });
  release();
  assert.deepEqual(await sending, { sent: 1, removed: 0, watching: 0, error: "Unregistered" });
  assert.equal(await store.hasApns(TOKEN_A, "0123456789abcdef"), true, "the new registration is kept");
  assert.equal(await store.apnsDevices(), 2);
});

test("an alert and its resolution carry the gateway's clock, whatever the clock it runs beside", async (t) => {
  // The gateway's clock is hours off the test machine's (and any phone's): sentAt follows the gateway.
  let gatewayNow = Date.now() - 5 * 3_600_000;
  const { apple, store } = await storeWithApple(t, undefined, { now: () => new Date(gatewayNow) });
  await store.registerApns({ token: TOKEN_A, environment: "production", originHash: "0123456789abcdef" });
  const alertAt = gatewayNow;
  await store.send({ title: "Ada", body: "Needs you", tag: "waiting:ada:t", url: "/?bot=ada&thread=t", bot: "ada", thread: "t", kind: "waiting" });
  gatewayNow += 2_000;
  await store.send({ title: "Ada", body: "Answered", tag: "waiting:ada:t", url: "/?bot=ada&thread=t", bot: "ada", thread: "t", kind: "resolved" });
  gatewayNow += 2_000;
  await store.send({ title: "Ada", body: "Needs you again", tag: "waiting:ada:t", url: "/?bot=ada&thread=t", bot: "ada", thread: "t", kind: "waiting" });
  const [alert, resolution, newer] = apple.seen.map((entry) => entry.body);
  assert.equal(alert!.sentAt, alertAt);
  assert.equal(resolution!.kind, "resolved");
  assert.equal(resolution!.sentAt, alertAt + 2_000);
  assert.equal(newer!.sentAt, alertAt + 4_000);
  // The same tag throughout, so the app compares these numbers and never its own clock.
  assert.equal(alert!.tag, resolution!.tag);
  assert.equal(newer!.tag, resolution!.tag);
  assert.ok(alert!.sentAt <= resolution!.sentAt && newer!.sentAt > resolution!.sentAt);
});

test("a registration whose locale lookup is slow never lands after a later unregister", async () => {
  const file = path.join(await tempDir(), "push.json");
  let lookups = 0;
  const store = createPushStore({
    file,
    sender: async () => {},
    // A slow lookup (the settings file on a busy disk): before the fix, registration awaited it first.
    locale: () => { lookups += 1; return new Promise((resolve) => setTimeout(() => resolve("en"), 50)); },
    apns: { bundleId: BUNDLE, send: async () => ({ status: 200 }) },
  });
  await store.publicKey();
  const registering = store.registerApns({ token: TOKEN_A, environment: "production" });
  const unregistered = await store.unregisterApns(TOKEN_A);
  assert.deepEqual(await registering, { ok: true, devices: 1 }, "the registration applied first");
  assert.deepEqual(unregistered, { ok: true, devices: 0 }, "then the unregister removed it");
  assert.equal(await store.hasApns(TOKEN_A), false, "the token stays gone");
  assert.equal(JSON.parse(await readFile(file, "utf8")).apns, undefined);
  assert.equal(lookups, 0, "a registration that succeeds never looks up the locale");
  // A refusal still speaks the configured language.
  const refused = await store.registerApns({ token: "nope", environment: "production" });
  assert.equal(refused.ok, false);
  assert.equal(lookups, 1);
});
