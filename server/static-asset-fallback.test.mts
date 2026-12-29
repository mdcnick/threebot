import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createStaticServer } from "./gateway-http.mts";

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "static-fallback-"));
  const current = path.join(root, "current");
  const previous = path.join(root, "previous");
  await mkdir(path.join(current, "assets"), { recursive: true });
  await mkdir(path.join(previous, "assets"), { recursive: true });
  await writeFile(path.join(current, "index.html"), "<!doctype html><title>current</title>");
  await writeFile(path.join(current, "assets/app.js"), "export const app = 'current';\n");
  await writeFile(path.join(previous, "assets/old.js"), "export const old = 'previous';\n");
  await writeFile(path.join(previous, "secret.txt"), "not for this release\n");
  return { root, current, previous };
}

const request = (port: number, urlPath: string, method = "GET") =>
  new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: urlPath, method }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end();
  });

async function serve(fallback: string | null) {
  const { root, current, previous } = await fixture();
  const handler = createStaticServer(current, {}, fallback ? previous : null);
  const server = http.createServer((req, res) => void handler(req, res, req.url ?? "/"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { port, root, close: async () => { await new Promise<void>((resolve) => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); } };
}

test("a chunk from the previous release is still served, with the immutable asset cache", async () => {
  const gateway = await serve("fallback");
  try {
    const old = await request(gateway.port, "/assets/old.js");
    assert.equal(old.status, 200);
    assert.equal(old.body, "export const old = 'previous';\n");
    assert.equal(old.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.equal(old.headers["content-type"], "text/javascript");
    const current = await request(gateway.port, "/assets/app.js");
    assert.equal(current.body, "export const app = 'current';\n");
    const head = await request(gateway.port, "/assets/old.js", "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
  } finally { await gateway.close(); }
});

test("only /assets/ falls back: the previous release's other files stay unreachable", async () => {
  const gateway = await serve("fallback");
  try {
    assert.equal((await request(gateway.port, "/secret.txt")).status, 404);
    // The client's path is normalized before the check, so traversal cannot reach it either.
    assert.equal((await request(gateway.port, "/assets/../secret.txt")).status, 404);
    assert.equal((await request(gateway.port, "/assets/%2e%2e/secret.txt")).status, 404);
    assert.equal((await request(gateway.port, "/assets/missing.js")).status, 404);
    const route = await request(gateway.port, "/some/route");
    assert.equal(route.status, 200);
    assert.match(route.body, /<title>current<\/title>/);
  } finally { await gateway.close(); }
});

test("without a previous release the fallback is off", async () => {
  const gateway = await serve(null);
  try {
    assert.equal((await request(gateway.port, "/assets/old.js")).status, 404);
    assert.equal((await request(gateway.port, "/assets/app.js")).status, 200);
  } finally { await gateway.close(); }
});
