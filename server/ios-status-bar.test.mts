import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createStaticServer } from "./gateway-http.mts";
import { iosStatusBarHtml, iosStatusBarWorker } from "./ios-status-bar.mts";
import { isIosStatusBarStyle, normalizeIosStatusBarStyle } from "../shared/ios-status-bar.mts";

const html = `<!doctype html><html><head><meta name="apple-mobile-web-app-status-bar-style" content="default" /><meta name="threebot-shell" content="abc"></head></html>`;
const build = { revision: "0123456789abcdef01234567", base: "/", entries: [{ url: "/index.html", sha256: "x", markers: ['name="apple-mobile-web-app-status-bar-style" content="default"'] }] };
const worker = `self.addEventListener("install", () => {});\nconst BUILD = ${JSON.stringify(build)};`;
const manifestOf = (source: string) => JSON.parse(/^const BUILD = (\{.+\});$/m.exec(source)![1]);

test("the iOS status bar style replaces only the meta content", () => {
  assert.match(iosStatusBarHtml(html, "black-translucent"), /name="apple-mobile-web-app-status-bar-style" content="black-translucent"/);
  assert.match(iosStatusBarHtml(html, "black"), /content="black"/);
  assert.match(iosStatusBarHtml(html, "default"), /content="default"/);
  assert.equal(iosStatusBarHtml(html, "black-translucent").includes(`name="threebot-shell" content="abc"`), true, "the shell marker stays intact");
  assert.equal(iosStatusBarHtml("<html><head></head></html>", "black-translucent"), "<html><head></head></html>", "pages without the meta are left alone");
});

test("a non-default status bar style changes the served service worker revision so installed PWAs refresh their shell", () => {
  assert.equal(iosStatusBarWorker(worker, "default"), worker);
  const translucent = iosStatusBarWorker(worker, "black-translucent");
  assert.notEqual(translucent, worker);
  assert.match(translucent, /"revision":"[0-9a-f]{24}"/);
  assert.notEqual(manifestOf(translucent).revision, build.revision);
  assert.deepEqual(manifestOf(translucent).entries[0].markers, ['name="apple-mobile-web-app-status-bar-style" content="black-translucent"'], "the precached shell marker carries the new style");
  assert.notEqual(translucent, iosStatusBarWorker(worker, "black"));
  assert.deepEqual(manifestOf(iosStatusBarWorker(worker, "black")).entries[0].markers, ['name="apple-mobile-web-app-status-bar-style" content="black"']);
  assert.equal(iosStatusBarWorker(worker, "black-translucent"), translucent, "the same style always serves the same worker bytes");
  assert.equal(iosStatusBarWorker("no build here", "black-translucent"), "no build here");
});

test("only the supported status bar styles are accepted", () => {
  assert.equal(isIosStatusBarStyle("black-translucent"), true);
  assert.equal(isIosStatusBarStyle("white"), false);
  assert.equal(normalizeIosStatusBarStyle("black"), "black");
  assert.equal(normalizeIosStatusBarStyle("nonsense"), "default");
  assert.equal(normalizeIosStatusBarStyle(undefined), "default");
});

test("the gateway's static server serves the rewritten shell, the worker, and untouched assets", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ios-status-bar-"));
  await writeFile(path.join(dir, "index.html"), html);
  await writeFile(path.join(dir, "sw.js"), worker);
  await writeFile(path.join(dir, "app.js"), "export const untouched = 1;\n");
  const serve = createStaticServer(dir, {
    indexHtml: (source) => iosStatusBarHtml(source, "black-translucent"),
    serviceWorker: (source) => iosStatusBarWorker(source, "black-translucent"),
  });
  const server = http.createServer((req, res) => void serve(req, res, req.url ?? "/"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const shell = await fetch(`${base}/`);
    assert.equal(shell.status, 200);
    const page = await shell.text();
    assert.match(page, /content="black-translucent"/);
    assert.match(page, /name="threebot-shell" content="abc"/);
    // A direct /index.html request is the same app shell.
    assert.match(await (await fetch(`${base}/index.html`)).text(), /content="black-translucent"/);
    // /route-name also falls back to the shell and gets the same meta.
    assert.match(await (await fetch(`${base}/some/route`)).text(), /content="black-translucent"/);
    const workerBody = await (await fetch(`${base}/sw.js`)).text();
    assert.match(workerBody, /\/\/ ios-status-bar:black-translucent/);
    assert.doesNotMatch(workerBody, /"revision":"0123456789abcdef01234567"/);
    assert.deepEqual(manifestOf(workerBody).entries[0].markers, ['name="apple-mobile-web-app-status-bar-style" content="black-translucent"']);
    assert.equal(await (await fetch(`${base}/app.js`)).text(), "export const untouched = 1;\n");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
