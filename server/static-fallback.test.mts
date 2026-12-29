import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createStaticServer } from "./gateway-http.mts";

const shell = `<!doctype html><html><body><div id="root">threebot app</div></body></html>`;

test("a missing file does not come back as the app shell, while app routes still do", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "static-fallback-"));
  await writeFile(path.join(dir, "index.html"), shell);
  await writeFile(path.join(dir, "app.js"), "export const app = 1;\n");
  const serve = createStaticServer(dir);
  const server = http.createServer((req, res) => void serve(req, res, req.url ?? "/"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    // A page's own relative link to a file that isn't there: a link to a Bot's workspace file.
    for (const missing of ["/library/threebot-header.html", "/notes.md", "/assets/gone.js"]) {
      const res = await fetch(`${base}${missing}`);
      assert.equal(res.status, 404, missing);
      assert.equal(await res.text(), "not found", missing);
    }
    // Routes still boot the app: the root, a legacy path, and the sign-in route.
    for (const route of ["/", "/some/route", "/login"]) {
      const res = await fetch(`${base}${route}`);
      assert.equal(res.status, 200, route);
      assert.equal(await res.text(), shell, route);
    }
    // A file that exists is served as itself.
    assert.equal(await (await fetch(`${base}/app.js`)).text(), "export const app = 1;\n");
    assert.equal(await (await fetch(`${base}/index.html`)).text(), shell);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("a trailing slash on a file request is still not the shell", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "static-fallback-"));
  await writeFile(path.join(dir, "index.html"), shell);
  const serve = createStaticServer(dir);
  const server = http.createServer((req, res) => void serve(req, res, req.url ?? "/"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${base}/library/threebot-header.html/`)).status, 404);
    assert.equal((await fetch(`${base}/library/`)).status, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
