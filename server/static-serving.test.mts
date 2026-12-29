import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, stat, writeFile, utimes } from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { WebSocket, WebSocketServer } from "ws";
import { startTestGateway } from "../scripts/fixture-gateway.mts";

// The real gateway over a throwaway build: what matters here is the bytes and headers on the wire.
async function startGateway(t3Url = "http://127.0.0.1:1") {
  const bundle = Buffer.from("export const answer = 42;\n".repeat(6000));
  const tiny = Buffer.from("export const small = 1;\n");
  const png = Buffer.alloc(4096, 7);
  const mp4 = Buffer.alloc(4096, 9);
  const gateway = await startTestGateway(async (root) => {
    await mkdir(path.join(root, "dist/assets"), { recursive: true });
    await mkdir(path.join(root, "dist/media"), { recursive: true });
    await writeFile(path.join(root, "dist/index.html"), "<!doctype html><title>app</title>" + "x".repeat(2048));
    await writeFile(path.join(root, "dist/assets/big.js"), bundle);
    await writeFile(path.join(root, "dist/assets/tiny.js"), tiny);
    await writeFile(path.join(root, "dist/assets/logo.png"), png);
    await writeFile(path.join(root, "dist/media/clip.mp4"), mp4);
    await writeFile(path.join(root, "dist/media/clip.vtt"), "WEBVTT\n");
  }, {
    T3_URL: t3Url,
    TAILNET_PROXY_UID: process.platform === "linux" && typeof process.getuid === "function" ? String(process.getuid()) : "any",
  });
  return { ...gateway, bundle, tiny, png, mp4 };
}

test("a gateway that times out during startup releases its fixture before rejecting", async () => {
  let directory = "";
  await assert.rejects(startTestGateway(async (root) => {
    directory = root;
    await mkdir(path.join(root, "dist"));
  }, { TAILNET_PORT: "" }, 1), /fixture gateway did not start/);
  assert.ok(directory);
  await assert.rejects(stat(directory), { code: "ENOENT" });
});

const request = (port: number, urlPath: string, headers: Record<string, string> = {}, method = "GET") =>
  new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: urlPath, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });

describe("static responses are compressed for clients that ask", () => {
  let gateway: Awaited<ReturnType<typeof startGateway>>;
  before(async () => { gateway = await startGateway(); });
  after(() => gateway?.stop());

  test("brotli wins when the client accepts it, and the body still decodes byte for byte", async () => {
    const res = await request(gateway.port, "/assets/big.js", { "accept-encoding": "gzip, deflate, br" });
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-encoding"], "br");
    assert.equal(res.headers["vary"], "Accept-Encoding");
    assert.equal(Number(res.headers["content-length"]), res.body.length);
    assert.ok(res.body.length < gateway.bundle.length / 10, "the bundle must shrink hard");
    assert.deepEqual(brotliDecompressSync(res.body), gateway.bundle);
  });

  test("a gzip-only client gets gzip", async () => {
    const res = await request(gateway.port, "/assets/big.js", { "accept-encoding": "gzip" });
    assert.equal(res.headers["content-encoding"], "gzip");
    assert.deepEqual(gunzipSync(res.body), gateway.bundle);
  });

  test("no header means identity with a known length", async () => {
    const res = await request(gateway.port, "/assets/big.js");
    assert.equal(res.headers["content-encoding"], undefined);
    assert.equal(Number(res.headers["content-length"]), gateway.bundle.length);
    assert.deepEqual(res.body, gateway.bundle);
  });

  test("q=0 is a refusal, not an acceptance", async () => {
    const res = await request(gateway.port, "/assets/big.js", { "accept-encoding": "br;q=0, gzip" });
    assert.equal(res.headers["content-encoding"], "gzip");
  });

  test("explicit identity preference is honored and forbidden representations return 406", async () => {
    const identity = await request(gateway.port, "/assets/big.js", { "accept-encoding": "br;q=0.4, identity;q=0.9" });
    assert.equal(identity.status, 200);
    assert.equal(identity.headers.vary, "Accept-Encoding");
    assert.deepEqual(identity.body, gateway.bundle);
    for (const url of ["/assets/big.js", "/assets/logo.png"]) {
      assert.equal((await request(gateway.port, url, { "accept-encoding": "*;q=0" })).status, 406);
    }
  });

  test("images and tiny files are left alone", async () => {
    const png = await request(gateway.port, "/assets/logo.png", { "accept-encoding": "br, gzip" });
    assert.equal(png.headers["content-encoding"], undefined, "a PNG is already compressed");
    assert.equal(Number(png.headers["content-length"]), gateway.png.length);
    assert.equal(png.headers["vary"], "Accept-Encoding", "an identity refusal can still change the response");
    const tiny = await request(gateway.port, "/assets/tiny.js", { "accept-encoding": "br, gzip" });
    assert.equal(tiny.headers["content-encoding"], undefined, "below the floor the overhead wins");
  });

  test("video captions are served as WebVTT", async () => {
    const res = await request(gateway.port, "/media/clip.vtt");
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-type"], "text/vtt; charset=utf-8");
  });

  test("range requests stay uncompressed and byte-exact", async () => {
    const res = await request(gateway.port, "/media/clip.mp4", { "accept-encoding": "br, gzip", range: "bytes=100-199" });
    assert.equal(res.status, 206);
    assert.equal(res.headers["content-encoding"], undefined);
    assert.equal(res.body.length, 100);
    assert.deepEqual(res.body, gateway.mp4.subarray(100, 200));
  });

  test("If-Range cannot match without a validator and non-video ranges get a full response", async () => {
    const video = await request(gateway.port, "/media/clip.mp4", { range: "bytes=100-199", "if-range": '"other-build"' });
    assert.equal(video.status, 200);
    assert.equal(video.headers.etag, undefined);
    assert.deepEqual(video.body, gateway.mp4);
    const script = await request(gateway.port, "/assets/big.js", { "accept-encoding": "br", range: "bytes=100-199" });
    assert.equal(script.status, 200);
    assert.equal(script.headers.etag, undefined);
    assert.deepEqual(brotliDecompressSync(script.body), gateway.bundle);
  });

  test("HEAD reports the encoded length without a body", async () => {
    const get = await request(gateway.port, "/assets/big.js", { "accept-encoding": "br" });
    const head = await request(gateway.port, "/assets/big.js", { "accept-encoding": "br" }, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.headers["content-encoding"], "br");
    assert.equal(head.headers["content-length"], get.headers["content-length"]);
    assert.equal(head.body.length, 0);
  });

  test("the shell is compressed too, and a second request reuses the encoded bytes", async () => {
    const first = await request(gateway.port, "/", { "accept-encoding": "br" });
    const second = await request(gateway.port, "/", { "accept-encoding": "br" });
    assert.equal(first.headers["content-encoding"], "br");
    assert.match(brotliDecompressSync(first.body).toString("utf8"), /<title>app<\/title>/);
    assert.deepEqual(second.body, first.body);
  });

  test("a rebuilt file misses the encoded cache even at the same size", async () => {
    const file = path.join(gateway.root, "dist/assets/rebuilt.js");
    const v1 = Buffer.from("export const version = 'one';\n".repeat(200));
    const v2 = Buffer.from("export const version = 'two';\n".repeat(200));
    assert.equal(v1.length, v2.length);
    await writeFile(file, v1);
    await utimes(file, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    const first = await request(gateway.port, "/assets/rebuilt.js", { "accept-encoding": "br" });
    assert.deepEqual(brotliDecompressSync(first.body), v1);
    assert.deepEqual((await request(gateway.port, "/assets/rebuilt.js", { "accept-encoding": "br" })).body, first.body);
    await writeFile(file, v2);
    await utimes(file, new Date(1_700_000_100_000), new Date(1_700_000_100_000));
    assert.deepEqual(brotliDecompressSync((await request(gateway.port, "/assets/rebuilt.js", { "accept-encoding": "br" })).body), v2);
  });
});

describe("Bot lists are compressed and revalidate with an ETag", () => {
  let gateway: Awaited<ReturnType<typeof startGateway>>;
  const me = { "tailscale-user-login": "me@example.com", "x-forwarded-for": "100.64.0.2" };
  const writeBot = async (slug: string, meta: Record<string, unknown>) => {
    await mkdir(path.join(gateway.root, "bots", slug, ".bot"), { recursive: true });
    await writeFile(path.join(gateway.root, "bots", slug, ".bot", "bot.json"), JSON.stringify({ createdAt: `2026-01-01T00:00:${slug.slice(-2)}Z`, brief: "A generic helper. ".repeat(20), ...meta }));
  };
  before(async () => {
    gateway = await startGateway();
    for (let i = 10; i < 20; i++) await writeBot(`bot-${i}`, { name: `Bot ${i}` });
  });
  after(() => gateway?.stop());

  test("/api/bots is compressed, tagged, and a matching If-None-Match gets an empty 304", async () => {
    const first = await request(gateway.tailnet, "/api/bots", { ...me, "accept-encoding": "gzip, br" });
    assert.equal(first.status, 200);
    assert.equal(first.headers["content-encoding"], "br");
    assert.equal(first.headers.vary, "Accept-Encoding");
    assert.equal(first.headers["cache-control"], "private, no-cache");
    assert.equal(first.headers["x-content-type-options"], "nosniff");
    const { bots } = JSON.parse(brotliDecompressSync(first.body).toString());
    assert.equal(bots.length, 10);
    const etag = String(first.headers.etag);
    assert.match(etag, /^W\//);

    const again = await request(gateway.tailnet, "/api/bots", { ...me, "accept-encoding": "gzip, br", "if-none-match": etag });
    assert.equal(again.status, 304);
    assert.equal(again.body.length, 0);
    assert.equal(again.headers.etag, etag);
  });

  test("a Bot renaming itself on disk changes the tag and the next answer at once", async () => {
    const first = await request(gateway.tailnet, "/api/bots", me);
    const etag = String(first.headers.etag);
    await writeBot("bot-12", { name: "Renamed Twelve", avatarImage: "fresh.png" });
    const next = await request(gateway.tailnet, "/api/bots", { ...me, "if-none-match": etag });
    assert.equal(next.status, 200);
    assert.notEqual(next.headers.etag, etag);
    const renamed = JSON.parse(next.body.toString()).bots.find((bot: { slug: string }) => bot.slug === "bot-12");
    assert.equal(renamed.name, "Renamed Twelve");
    assert.equal(renamed.avatarImage, "fresh.png");
  });

  test("/api/settings revalidates, and logins are still required", async () => {
    const settings = await request(gateway.tailnet, "/api/settings", me);
    assert.equal(settings.status, 200);
    assert.equal(settings.headers["cache-control"], "private, no-cache");
    assert.equal((await request(gateway.tailnet, "/api/settings", { ...me, "if-none-match": String(settings.headers.etag) })).status, 304);
    assert.equal((await request(gateway.tailnet, "/api/bots", { "if-none-match": String(settings.headers.etag) })).status, 401);
  });
});

describe("chat data from T3 is compressed on its way to the browser", () => {
  const history = JSON.stringify(Array.from({ length: 2000 }, (_, i) => ({ id: `item-${i}`, text: "Generic message" })));
  const t3 = http.createServer((req, res) => {
    const events = req.url!.endsWith("/events");
    res.writeHead(200, { "content-type": events ? "text/event-stream" : "application/json", vary: "Origin" }).end(history);
  });
  const me = { "tailscale-user-login": "me@example.com", "x-forwarded-for": "100.64.0.2" };
  let gateway: Awaited<ReturnType<typeof startGateway>>;
  before(async () => {
    new WebSocketServer({ server: t3 }).on("connection", (client) => client.on("message", () => client.send(history)));
    t3.listen(0, "127.0.0.1");
    await once(t3, "listening");
    gateway = await startGateway(`http://127.0.0.1:${(t3.address() as net.AddressInfo).port}`);
  });
  after(async () => {
    try { await gateway?.stop(); }
    finally { t3.closeAllConnections(); t3.close(); }
  });

  test("a page of history is compressed, and event streams and files pass through", async () => {
    const page = await request(gateway.tailnet, "/t3/api/orchestration/threads/sample/history", { ...me, "accept-encoding": "gzip, br" });
    assert.equal(page.headers["content-encoding"], "br");
    assert.equal(page.headers.vary, "Origin, Accept-Encoding");
    assert.equal(brotliDecompressSync(page.body).toString(), history);
    const events = await request(gateway.tailnet, "/t3/api/orchestration/threads/sample/events", { ...me, "accept-encoding": "br" });
    assert.equal(events.headers["content-encoding"], undefined);
    assert.equal(events.body.toString(), history);
    const file = await request(gateway.tailnet, "/t3/api/assets/report.json", { ...me, "accept-encoding": "br" }, "HEAD");
    assert.equal(file.headers["content-length"], undefined, "a file card would show this length as the file's size");
  });

  test("a chat opens over a compressed WebSocket", async () => {
    const client = new WebSocket(`ws://127.0.0.1:${gateway.tailnet}/t3/ws`, { headers: me });
    // A socket that closes early fails here with its code, instead of leaving the test to wait for a message until it times out.
    const closed = once(client, "close").then(([code]) => { throw new Error(`the chat socket closed (${code}) before its message arrived`); });
    closed.catch(() => {});
    await Promise.race([once(client, "open"), closed]);
    const socket = (client as unknown as { _socket: net.Socket })._socket, start = socket.bytesRead;
    client.send("open");
    const [data] = await Promise.race([once(client, "message"), closed]);
    assert.equal(String(data), history);
    assert.ok(socket.bytesRead - start < history.length / 7);
    client.close();
  });
});
