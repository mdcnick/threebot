import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import { fileURLToPath } from "node:url";

// Real attachment tiles, viewer, React DOM and signed-resource adapter. RPC,
// signed HTTP responses and browser downloads are the external boundaries.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "https://attachment-presentation.test/", settings: { navigation: { disableChildFrameNavigation: true }, enableImageFileLoading: false } }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "IntersectionObserver", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "history"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "attachment-presentation-test", resolveId: (id) => id.endsWith("virtual:attachment-presentation") ? "\0attachment-presentation" : undefined,
    load: (id) => id === "\0attachment-presentation" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { ChatAttachmentList } from ${JSON.stringify(src + "components/ChatAttachments.tsx")};
      export { useApp } from ${JSON.stringify(src + "store.ts")};
      export { t3, T3Client, environmentT3 } from ${JSON.stringify(src + "lib/t3.ts")};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:attachment-presentation", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const entry = entryChunk(bundle);
assert.ok(entry);
const directory = await mkdtemp(join(tmpdir(), "bot-attachment-presentation-"));
const filename = join(directory, "components.mjs"); await writeFile(filename, entry.code);
const { createElement: h, act, createRoot, ChatAttachmentList, useApp, t3, T3Client, environmentT3 } = await import(pathToFileURL(filename).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true }); });
let root, host, calls, downloads, fetches;
const flush = () => new Promise((resolve) => setImmediate(resolve));
const button = (label) => [...document.querySelectorAll("button")].find((element) => element.getAttribute("aria-label") === label || element.textContent.trim() === label);
const render = async (attachments) => act(async () => { root.render(h(ChatAttachmentList, { attachments })); await flush(); });
const click = async (label) => { const element = button(label); assert.ok(element, label + " exists"); await act(async () => { element.click(); await flush(); }); };
beforeEach(() => {
  calls = []; downloads = []; fetches = [];
  t3.call = async (tag, payload) => { assert.equal(tag, "assets.createUrl"); calls.push(payload.resource); return { relativeUrl: `/assets/current-${calls.length}` }; };
  globalThis.fetch = async (url) => { fetches.push(url); return new Response("name,value\nexample,1", { status: 200 }); };
  mock.method(window.HTMLAnchorElement.prototype, "click", function () { downloads.push({ href: this.getAttribute("href"), filename: this.download }); });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); mock.restoreAll(); });

test("CSV tile shows the full file name, compact size and a signed table preview", async () => {
  await render([{ id: "csv", type: "file", name: "sample.csv", mimeType: "text/csv", sizeBytes: 27 }]);
  const open = button("Open sample.csv");
  assert.equal(open.textContent, "sample.csv27B");
  assert.equal(open.title, "sample.csv");
  assert.equal(open.querySelector("[data-glyph]").getAttribute("data-glyph"), "sheet");
  assert.equal(button("Download sample.csv").title, "Download sample.csv");
  await click("Open sample.csv");
  assert.deepEqual([...document.querySelectorAll('[role="dialog"] td')].map((cell) => cell.textContent), ["example", "1"]);
  assert.deepEqual(calls, [{ _tag: "attachment", attachmentId: "csv", disposition: "inline" }]);
  assert.deepEqual(fetches, ["/t3/assets/current-1"]);
  assert.equal(document.querySelector('[role="dialog"] a').getAttribute("href"), "/t3/assets/current-1");
});

test("attachment downloads have independent, touch-sized targets without requiring hover", async () => {
  await render([{ id: "file", name: "notes.txt" }, { id: "image", name: "chart.png", type: "image" }]);
  for (const name of ["notes.txt", "chart.png"]) {
    const download = button("Download " + name);
    assert.ok(download.classList.contains("size-9"), "36px desktop target");
    assert.ok(download.classList.contains("pointer-coarse:size-11"), "44px touch target");
    assert.ok(download.classList.contains("hover:inset-ring"));
    assert.ok(download.classList.contains("focus-visible:outline-2"));
    assert.ok(download.classList.contains("focus-visible:outline-fg"));
    assert.ok(!download.closest(".opacity-0, .pointer-events-none"));
    assert.ok(download.parentElement === button("Open " + name).parentElement);
  }
});

test("the card glyph follows the file type: PDF, spreadsheet, document, slides and everything else", async () => {
  for (const [name, accent] of [["doc.pdf", "pdf"], ["table.xlsx", "sheet"], ["memo.docx", "doc"], ["deck.pptx", "slides"], ["archive.bin", "other"]]) {
    await render([{ id: "typed", name }]);
    assert.equal(button(`Open ${name}`).querySelector("[data-glyph]").getAttribute("data-glyph"), accent, name);
  }
});

test("file sizes include genuine zero and scale valid byte counts without invented metadata", async () => {
  for (const [bytes, detail] of [[0, "0B"], [1023, "1023B"], [1024, "1kB"], [1572864, "1.5MB"]]) {
    await render([{ id: "size", name: "archive.bin", sizeBytes: bytes }]);
    assert.equal(button("Open archive.bin").textContent, "archive.bin" + detail);
  }
  for (const invalid of [undefined, null, "27", -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await render([{ id: "size", name: "archive.bin", sizeBytes: invalid }]);
    assert.equal(button("Open archive.bin").textContent, "archive.binFile");
  }
});

test("extensionless image MIME survives thumbnail failure and opens the real image without inventing a filename", async () => {
  await render([{ id: "photo", type: "file", name: "holiday", mimeType: " Image/PNG ; charset=binary ", sizeBytes: 512 }]);
  const thumbnail = button("Open holiday").querySelector("img");
  assert.equal(thumbnail.getAttribute("src"), "/t3/assets/current-1");
  await act(async () => thumbnail.dispatchEvent(new window.Event("error")));
  assert.equal(button("Open holiday").textContent, "holiday512B");
  await click("Open holiday");
  const image = document.querySelector<HTMLImageElement>('[role="dialog"] img');
  assert.equal(image.getAttribute("src"), "/t3/assets/current-2");
  assert.equal(image.alt, "holiday");
  assert.deepEqual(calls.slice(0, 2), Array(2).fill({ _tag: "attachment", attachmentId: "photo", disposition: "inline" }));
  await click("Close"); await click("Download holiday");
  assert.deepEqual(calls[2], { _tag: "attachment", attachmentId: "photo", disposition: "attachment" });
  assert.deepEqual(downloads, [{ href: "/t3/assets/current-3", filename: "holiday" }]);
});

test("unknown formats and invalid MIME retain full accessible names and a working original-file action", async () => {
  const name = "really-long-name-".repeat(30) + ".mystery";
  await render([null, { id: "" }, { id: "unknown", name, mimeType: "image/not-a-supported-format", sizeBytes: "27" }]);
  const open = button("Open " + name);
  assert.equal(open.textContent, name + "File");
  assert.equal(open.title, name);
  assert.deepEqual(calls, [], "an unknown image MIME does not initiate thumbnail work");
  await click("Open " + name);
  assert.match(document.querySelector('[role="dialog"]').textContent, /Preview isn't available/);
  assert.deepEqual(calls, [{ _tag: "attachment", attachmentId: "unknown" }]);
  assert.equal(document.querySelector('[role="dialog"] a').getAttribute("href"), "/t3/assets/current-1");
  await click("Close");
  for (const mimeType of ["not a MIME", "text/x-unrecognized", "application/octet-stream"]) {
    await render([{ id: "bare", name: ".env", mimeType }]);
    assert.equal(button("Open .env").textContent, ".envFile");
  }
});

for (const [mimeType, selector] of [["application/pdf", null], ["video/mp4", "video"], ["text/plain", "pre"], ["text/html", "iframe"]]) {
  test(`extensionless ${mimeType} uses metadata for the actual resource viewer`, async () => {
    await render([{ id: "extensionless", name: "resource", mimeType, sizeBytes: 27 }]);
    assert.equal(button("Open resource").textContent, "resource27B");
    await click("Open resource");
    if (selector === null) {
      assert.equal(document.querySelector('[role="dialog"] iframe'), null, "pdf.js draws PDFs, not a frame");
      assert.deepEqual(calls, [{ _tag: "attachment", attachmentId: "extensionless", disposition: "inline" }]);
      return;
    }
    const preview = document.querySelector('[role="dialog"] ' + selector);
    assert.ok(preview);
    if (selector === "pre") assert.equal(preview.textContent, "name,value\nexample,1");
    else assert.equal(preview.getAttribute("src"), "/t3/assets/current-1");
    if (selector === "iframe") assert.equal(preview.getAttribute("sandbox"), "allow-scripts");
    assert.deepEqual(calls, [{ _tag: "attachment", attachmentId: "extensionless", disposition: "inline" }]);
  });
}

test("linked-machine photos use their own signer for the tile, full screen and download", async () => {
  mock.method(T3Client.prototype, "connect", () => {});
  const remote = environmentT3("nas");
  remote.call = t3.call;
  useApp.setState({ machines: [{ environmentId: "nas", route: "direct" }] });
  t3.call = () => { throw new Error("local transport must not be used"); };
  await act(async () => {
    root.render(h(ChatAttachmentList, { threadId: "environment:nas:chat", attachments: [{ id: "shared-id", name: "night.png", type: "image" }] }));
    await flush();
  });
  assert.equal(button("Open night.png").querySelector("img").getAttribute("src"), "/t3/environments/nas/assets/current-1");
  await click("Open night.png");
  assert.equal(document.querySelector('[role="dialog"] img').getAttribute("src"), "/t3/environments/nas/assets/current-2");
  await click("Close"); await click("Download night.png");
  assert.equal(downloads[0].href, "/t3/environments/nas/assets/current-3");
});
