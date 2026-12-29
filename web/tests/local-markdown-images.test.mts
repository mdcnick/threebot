import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, isModule } from "./support.mts";

// Issue #517: a Bot's Markdown image naming a picture by absolute host path (`/tmp/x.png`,
// `file:///tmp/x.png`, `C:\x.png`) draws through T3's signed media-file grant, as T3 Code does, while
// links to host paths stay plain text. Issue #586 adds videos and sounds, `~/` paths, and the images a
// tool read outside the workspace, through the same grant. The real chat Markdown, image, gallery and viewer run in React DOM;
// T3's signing RPC, the snapshot endpoint and the browser's downloads are the boundaries.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "https://bot.example/chat", settings: { navigation: { disableChildFrameNavigation: true }, enableImageFileLoading: false } }));
for (const key of ["window", "document", "navigator", "history", "location", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "PointerEvent", "IntersectionObserver", "ResizeObserver", "localStorage", "requestAnimationFrame", "cancelAnimationFrame"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const src = (path: string) => fileURLToPath(new URL(`../src/${path}`, import.meta.url));
const chat = src("components/Chat.tsx");
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "local-markdown-images-test",
    resolveId: (id) => id.endsWith("virtual:local-images") ? "\0local-images" : undefined,
    load: (id) => id === "\0local-images" ? `
      export { createElement, act, useEffect } from "react";
      export { createRoot } from "react-dom/client";
      export { hostMediaPath, localMediaPath, keepsLocalImageSrc, workspaceLinkPath } from ${JSON.stringify(src("lib/workspaceLinks.ts"))};
      export { isPermanentAssetError, workspaceAssetUrl } from ${JSON.stringify(src("lib/workspaceAssets.ts"))};
      export { assetKey, resetAssetCopies } from ${JSON.stringify(src("lib/assetCopies.ts"))};
      export { resetFileSnapshots } from ${JSON.stringify(src("lib/fileSnapshots.ts"))};
      export { MessageImages } from ${JSON.stringify(src("components/ImageViewer.tsx"))};
      export { WorkspaceFileContext, WorkspaceMessageImage } from ${JSON.stringify(src("components/WorkspaceResource.tsx"))};
      export { RichMarkdown } from ${JSON.stringify(src("components/RichMarkdown.tsx"))};
      export { RoomReplyMarkdown, RoomView } from ${JSON.stringify(src("components/RoomView.tsx"))};
      export { ChatToolCallGroup, MessageContent, ReportScope } from ${JSON.stringify(chat)};
      export * as toolActivity from ${JSON.stringify(src("components/ToolCallGroup.tsx"))};
      export { useApp } from ${JSON.stringify(src("store.ts"))};
      export { I18nProvider, SUPPORTED_LOCALES, loadLocaleCatalog } from ${JSON.stringify(src("i18n/index.tsx"))};
      export { t3, T3Client, T3RpcError, environmentT3, threadKey } from ${JSON.stringify(src("lib/t3.ts"))};` : undefined,
    transform: (code, id) => isModule(id, chat) ? { code: code + "\nexport { ChatToolCallGroup, MessageContent, ReportScope };", map: null } : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:local-images", write: false, rollupOptions: { output: { entryFileNames: "local-images.mjs", chunkFileNames: "[name]-[hash].mjs" } } },
});
const directory = await mkdtemp(join(tmpdir(), "bot-local-images-"));
for (const output of bundle.output) {
  const outPath = join(directory, output.fileName);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, output.type === "chunk" ? output.code : output.source);
}
const loaded = await import(pathToFileURL(join(directory, "local-images.mjs")).href);
const {
  createElement: h, act, useEffect, createRoot, hostMediaPath, ChatToolCallGroup, toolActivity, localMediaPath, keepsLocalImageSrc, workspaceLinkPath, isPermanentAssetError, workspaceAssetUrl, assetKey, resetAssetCopies,
  resetFileSnapshots, ReportScope, MessageImages, WorkspaceFileContext, WorkspaceMessageImage, RichMarkdown, RoomReplyMarkdown, RoomView, I18nProvider, SUPPORTED_LOCALES, loadLocaleCatalog, MessageContent, useApp, t3, T3Client, T3RpcError, environmentT3, threadKey,
} = loaded;
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true }); });

const rootPath = "/workspace/bots/example";
const bot = { slug: "example", workspaceRoot: rootPath, name: "Example", mainThreadId: "main", projectId: "project", shape: "blob", color: "teal" };
let root, host, calls, fetches, downloads, rpc, snapshotResponse;
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 2)); };
const render = async (node) => act(async () => { root.render(node); await flush(); });
const buttonByLabel = (label: string) => [...document.querySelectorAll("button")].find((element) => element.getAttribute("aria-label") === label);
const buttonByText = (text: string) => [...document.querySelectorAll("button")].find((element) => element.textContent === text);
const click = async (element) => { assert.ok(element, "the control exists"); await act(async () => { element.click(); await flush(); }); };
const viewer = () => document.querySelector<HTMLElement>(".image-viewer");
const signings = () => calls.filter((call) => call.tag === "assets.createUrl").map((call) => call.payload.resource);
/** One Bot message in the chat, as `BotBubble` draws it: its workspace scope, gallery and Markdown. */
const message = (text: string, scope: Record<string, unknown> = {}) => h(WorkspaceFileContext, { value: { workspaceRoot: rootPath, threadId: "main", openFile() {}, ...scope } }, h(MessageImages, null, h(MessageContent, { text })));
// A DOM node in a failed assertion would be inspected in full: the tests compare counts and strings instead.
const notFound = () => new T3RpcError("Media file was not found.", { _tag: "Fail", error: { _tag: "AssetWorkspaceAssetNotFoundError", resource: {}, checkedPath: "/tmp/gone.png" } });

beforeEach(() => {
  calls = []; fetches = []; downloads = [];
  resetAssetCopies(); resetFileSnapshots();
  rpc = async () => ({ relativeUrl: `/assets/signed-${calls.length}` });
  snapshotResponse = () => new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  mock.method(t3, "call", async (tag, payload) => { calls.push({ tag, payload }); return rpc(tag, payload); });
  mock.method(t3, "stream", () => ({ cancel() {}, done: Promise.resolve(), live: () => false }));
  // A signed picture's bytes: not a raster this device keeps, so the signed URL itself is drawn.
  mock.method(globalThis, "fetch", async (url, init) => {
    fetches.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
    return String(url) === "/api/file-snapshots" ? snapshotResponse() : new Response("<svg/>", { status: 200, headers: { "content-type": "image/svg+xml" } });
  });
  mock.method(window.HTMLAnchorElement.prototype, "click", function () { downloads.push({ href: this.getAttribute("href"), filename: this.download }); });
  useApp.setState({ bots: { example: bot }, historicalBots: {}, threads: {}, threadData: {}, machines: null });
  history.replaceState({ view: "chat" }, "", "/chat");
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); await flush(); document.body.replaceChildren(); mock.restoreAll(); });

test("localMediaPath reads absolute and home host media in every form T3 Code draws", () => {
  for (const [source, expected] of [
    ["/tmp/overview.png", "/tmp/overview.png"],
    ["/tmp/report/Shot.JPG", "/tmp/report/Shot.JPG"],
    ["/tmp/my%20shot.png", "/tmp/my shot.png"],
    ["/tmp/shot.png#zoom", "/tmp/shot.png"],
    ["/tmp/a/../b/./shot.webp", "/tmp/b/shot.webp"],
    ["/tmp/%C3%BC.gif", "/tmp/\u00fc.gif"],
    ["file:///tmp/my%20shot.png#frag", "/tmp/my shot.png"],
    ["file://localhost/tmp/shot.png", "/tmp/shot.png"],
    ["C:%5CUsers%5Cme%5Cshot.png", "C:\\Users\\me\\shot.png"],
    ["C:\\Users\\me\\shot.png", "C:\\Users\\me\\shot.png"],
    ["c:/Users/me/my%20shot.avif", "C:\\Users\\me\\my shot.avif"],
    ["D:%5CShots%5C..%5Cfinal.png#top", "D:\\final.png"],
    ["file:///C:/Users/me/shot.png", "C:\\Users\\me\\shot.png"],
    ["file:///C:%5CUsers%5Cme%5Cmy%20shot.png", "C:\\Users\\me\\my shot.png"],
    // Markdown leaves a `%` that starts no escape as written; only whole escapes decode.
    ["/tmp/50%off.png", "/tmp/50%off.png"],
    ["/tmp/%broken.png", "/tmp/%broken.png"],
    ["/tmp/100%25.png", "/tmp/100%.png"],
    // Videos and sounds, which T3 previews through the same grant.
    ["/tmp/clip.mp4", "/tmp/clip.mp4"],
    ["file:///tmp/my%20clip.WEBM#t=3", "/tmp/my clip.WEBM"],
    ["C:%5CClips%5Cdemo.mp4", "C:\\Clips\\demo.mp4"],
    ["/tmp/voice.mp3", "/tmp/voice.mp3"],
    // Every other picture name T3 previews: Chrome on Windows saves JPEGs as .jfif, phones shoot .heif.
    ["/tmp/photo.jfif", "/tmp/photo.jfif"],
    ["~/Pictures/IMG_1.HEIF", "~/Pictures/IMG_1.HEIF"],
    ["C:%5CShots%5Cweb.JFIF", "C:\\Shots\\web.JFIF"],
    ["file:///tmp/spinner.apng", "/tmp/spinner.apng"],
    // The home folder stays `~`: the T3 that signs the file expands it, on its own machine.
    ["~/shot.png", "~/shot.png"],
    ["~/Downloads/my%20clip.mp4#t=3", "~/Downloads/my clip.mp4"],
    ["~/a/../b/./shot.webp", "~/b/shot.webp"],
    ["~%5CDownloads%5Cshot.png", "~/Downloads/shot.png"],
    ["~\\Downloads/shot.png", "~/Downloads/shot.png"],
  ]) assert.equal(localMediaPath(source), expected, source);
});

test("localMediaPath refuses anything that isn't local media by absolute or home path", () => {
  for (const source of [
    // Not pictures, or not by absolute path.
    "/etc/passwd", "/tmp/notes.txt", "/tmp/page.html", "/tmp/shot.png.exe", "/tmp/shot.svg.html", "/tmp/clip.mp4.sh", "/tmp/", "/", "",
    "shot.png", "./shot.png", "../shot.png", "charts/weekly.png", "C:shot.png",
    // Another user's home, a climb out of this one (raw or encoded), a network path or data stream under it, not media.
    "~root/shot.png", "~root%2Fshot.png", "~", "~/", "~shot.png", "~/../shot.png", "~/a/../../shot.png", "~/%2e%2e/shot.png", "~/a%2F..%2F..%2Fshot.png", "~%5C..%5Cshot.png",
    "~//server/share/shot.png", "~%5C%5Cserver%5Cshot.png", "~/shot.png:stream.png", "~/.. /shot.png", "~/.ssh/id_rsa", "~/notes.txt", "~/clip.mp4?x=1", "~/sh%00ot.png", "~/a%252e.png", "%7E/shot.png", "~%2Fshot.png", "file:~/shot.png",
    // Other hosts and other schemes.
    "file://host/tmp/shot.png", "file://192.168.1.2/tmp/shot.png", "file://user@/tmp/shot.png", "//server/share/shot.png", "%2F%2Fserver/share/shot.png",
    "\\\\server\\share\\shot.png", "%5C%5Cserver%5Cshare%5Cshot.png", "https://example.com/shot.png", "http://example.com/shot.png", "data:image/png;base64,AAAA",
    "blob:https://bot.example/1234", "javascript:alert(1)//.png", "t3-thread:abc.png", "bot:example.png",
    // Queries, control characters, double or broken encodings, escapes above the root, data streams.
    "/tmp/shot.png?size=2", "file:///tmp/shot.png?size=2", "/tmp/sh%3Fot.png", "/tmp/sh\u0000ot.png", "/tmp/sh%00ot.png", "/tmp/sh%0aot.png", "/tmp/sh\u007fot.png",
    "/tmp/a%252e.png", "/tmp/%ff.png", "/../shot.png", "/tmp/../../shot.png", "C:\\..\\shot.png", "C:%5C..%5C..%5Cshot.png", "C:\\Users\\me\\x:stream.png",
    "C:\\\\server\\shot.png", "/tmp/back\\slash.png", "/tmp/back%5Cslash.png",
    // C1 controls, line separators and bidirectional overrides, raw or encoded.
    "/tmp/a\u0085b.png", "/tmp/%C2%85b.png", "/tmp/\u202Egnp.png", "/tmp/%E2%80%AEgnp.png", "/tmp/a\u2028b.png", "file:///tmp/%E2%81%A6x.png", "/tmp/a\u200bb.png", "/tmp/%E2%80%8Fx.png", "/tmp/\ufeffx.png",
    // Absolute only as written: not after decoding, and not a file URL relative to nothing.
    "%2Ftmp%2Fx.png", "C%3A%5Cx.png", "file:tmp/x.png", "file:C:/x.png",
  ]) assert.equal(localMediaPath(source), null, JSON.stringify(source));
});

test("only an image's src keeps a host path: never a link's href", () => {
  assert.equal(keepsLocalImageSrc("/tmp/shot.png", "src", "img"), true);
  assert.equal(keepsLocalImageSrc("file:///tmp/shot.png", "src", "img"), true);
  assert.equal(keepsLocalImageSrc("C:%5Cshot.png", "src", "img"), true);
  assert.equal(keepsLocalImageSrc("~/clip.mp4", "src", "img"), true);
  assert.equal(keepsLocalImageSrc("/tmp/shot.png", "href", "a"), false);
  assert.equal(keepsLocalImageSrc("~/clip.mp4", "href", "a"), false);
  assert.equal(keepsLocalImageSrc("file:///tmp/shot.png", "href", "a"), false);
  assert.equal(keepsLocalImageSrc("/tmp/shot.png", "src", "video"), false);
  assert.equal(keepsLocalImageSrc("/etc/passwd", "src", "img"), false);
  // The workspace resolver itself is unchanged: host paths outside the workspace are not workspace files.
  assert.equal(workspaceLinkPath("/tmp/shot.png", rootPath), null);
  assert.equal(workspaceLinkPath("C:\\Users\\me\\shot.png", rootPath), null);
  assert.equal(workspaceLinkPath(`${rootPath}/charts/weekly.png`, rootPath), "charts/weekly.png");
});

test("permanent T3 asset refusals are told apart from failures a retry may fix", () => {
  assert.equal(isPermanentAssetError(notFound()), true);
  assert.equal(isPermanentAssetError(new T3RpcError("x", { _tag: "Fail", error: { _tag: "AssetPreviewTypeValidationError" } })), true);
  assert.equal(isPermanentAssetError(new T3RpcError("x", { _tag: "Sequential", left: { _tag: "Interrupt" }, right: { _tag: "Fail", error: { _tag: "AssetWorkspacePathValidationError" } } })), true);
  assert.equal(isPermanentAssetError(new T3RpcError("x", [{ _tag: "Fail", error: { _tag: "AssetWorkspaceAssetNotFoundError" } }])), true);
  assert.equal(isPermanentAssetError(new T3RpcError("x", { reasons: [{ _tag: "Fail", error: { _tag: "AssetWorkspaceAssetNotFoundError" } }] })), true);
  for (const error of [new T3RpcError("connection lost"), new Error("Signing timed out"), new T3RpcError("x", { _tag: "Fail", error: { _tag: "AssetWorkspaceAssetInspectionError" } }), new T3RpcError("x", { _tag: "Die", defect: "boom" }), null, undefined, "AssetWorkspaceAssetNotFoundError"]) {
    assert.equal(isPermanentAssetError(error), false, String(error));
  }
  const loop: Record<string, unknown> = { _tag: "Fail" }; loop.error = loop;
  assert.equal(isPermanentAssetError(loop), false, "a cyclic cause ends");
});

test("host pictures have their own kept-copy key, and are re-signed like workspace files", () => {
  assert.equal(assetKey({ _tag: "media-file", threadId: "main", path: "/tmp/shot.png" }, "main"), "media:main:/tmp/shot.png");
  assert.notEqual(assetKey({ _tag: "media-file", threadId: "main", path: "/tmp/shot.png" }), assetKey({ _tag: "workspace-file", threadId: "main", path: "/tmp/shot.png" }));
});

test("a host picture is signed by its own thread's machine, with the raw thread id", async () => {
  mock.method(T3Client.prototype, "connect", () => {});
  const remote = environmentT3("fixture-remote");
  const signed = [];
  mock.method(remote, "call", async (tag, payload) => { signed.push({ tag, payload }); return { relativeUrl: "/api/assets/fixture?token=a" }; });
  const threadId = threadKey({ environmentId: "fixture-remote", threadId: "same-id" });
  useApp.setState({ machines: [{ environmentId: "fixture-remote", route: "direct" }] });
  assert.equal(await workspaceAssetUrl({ _tag: "media-file", threadId, path: "C:\\Shots\\a.png" }, "main"), "/t3/environments/fixture-remote/api/assets/fixture?token=a");
  assert.deepEqual(signed, [{ tag: "assets.createUrl", payload: { resource: { _tag: "media-file", threadId: "same-id", path: "C:\\Shots\\a.png" } } }]);
  assert.equal(calls.length, 0, "never the local T3");
});

test("an absolute host picture renders inline through media-file and opens in the viewer", async () => {
  await render(message("Here it is:\n\n![Overview](/tmp/report/overview.png)", { itemId: "reply-1" }));
  assert.deepEqual(signings(), [{ _tag: "media-file", threadId: "main", path: "/tmp/report/overview.png" }]);
  assert.equal(fetches.some((entry) => entry.url === "/api/file-snapshots"), false, "outside the workspace there is no message snapshot to ask for");
  const thumbnail = buttonByLabel("Open image: Overview");
  assert.ok(thumbnail, "drawn as a tappable thumbnail, not alt text");
  assert.equal(thumbnail.querySelector("img").getAttribute("src"), "/t3/assets/signed-1");
  assert.equal(thumbnail.querySelector("img").alt, "Overview");

  await click(thumbnail);
  assert.equal(viewer()?.getAttribute("role"), "dialog");
  assert.equal(viewer().querySelector(".image-viewer-caption").textContent, "Overview");
  assert.deepEqual(signings().at(-1), { _tag: "media-file", threadId: "main", path: "/tmp/report/overview.png" }, "the viewer signs it afresh");
  assert.equal(viewer().querySelector("img").getAttribute("src"), `/t3/assets/signed-${signings().length}`);
  await click(buttonByLabel("Download"));
  assert.deepEqual(downloads, [{ href: `/t3/assets/signed-${signings().length}`, filename: "overview.png" }]);
});

test("file:// URLs, encoded spaces, fragments and Windows drive paths all reach T3 as plain host paths", async () => {
  await render(message([
    "![Spaced](file:///tmp/my%20shots/shot%201.png#zoom)",
    "![Bare](</tmp/my shots/bare.png>)",
    "![Win](C:\\Users\\me\\Pictures\\win.png)",
    "![Slash](c:/Users/me/Pictures/slash.jpg)",
    "![Url](file:///C:/Users/me/Pictures/url.webp)",
  ].join("\n\n")));
  assert.deepEqual(signings().map((resource) => resource.path).sort(), [
    "/tmp/my shots/bare.png", "/tmp/my shots/shot 1.png", "C:\\Users\\me\\Pictures\\slash.jpg", "C:\\Users\\me\\Pictures\\url.webp", "C:\\Users\\me\\Pictures\\win.png",
  ]);
  assert.ok(signings().every((resource) => resource._tag === "media-file" && resource.threadId === "main"));
  for (const alt of ["Spaced", "Bare", "Win", "Slash", "Url"]) assert.ok(buttonByLabel(`Open image: ${alt}`), alt);
  // The gallery moves between them in message order.
  await click(buttonByLabel("Open image: Win"));
  assert.equal(viewer().querySelector(".image-viewer-count").textContent, "3 / 5");
});

test("links to host paths stay plain text, pictures or not, and sign nothing", async () => {
  await render(message("See [the shot](/tmp/foo.png), [passwd](/etc/passwd), [url](file:///tmp/foo.png) and [win](C:\\tmp\\foo.png)."));
  assert.equal(host.querySelectorAll("a").length, 0, "no link to a host path");
  assert.equal(host.querySelectorAll("img").length, 0);
  for (const text of ["the shot", "passwd", "url", "win"]) assert.ok(!buttonByText(text), `${text} is not a control`);
  assert.match(host.textContent, /See the shot, passwd, url and win\./);
  assert.equal(calls.length, 0);
});

test("refused image sources show their alt text and never reach T3", async () => {
  await render(message("![Secrets](/etc/passwd) ![Key](~/.ssh/id_rsa) ![Climb](~/../other/shot.png) ![Other host](file://nas/tmp/shot.png) ![Control](/tmp/a%00b.png) ![Query](/tmp/shot.png?x=1) ![Escape](/../shot.png) ![Stream](C:\\x:y.png)"));
  assert.equal(host.querySelectorAll("img").length, 0);
  assert.equal(calls.length, 0);
  for (const alt of ["Secrets", "Key", "Climb", "Other host", "Control", "Query", "Escape", "Stream"]) assert.ok([...host.querySelectorAll("span")].some((span) => span.textContent === alt), alt);
});

test("an image inside the workspace keeps its message snapshot; one outside it signs live", async () => {
  snapshotResponse = () => new Response(JSON.stringify({ snapshot: { id: "s1", name: "weekly.png", size: 3, mimeType: "image/png", sha256: "x", url: "/api/file-snapshots/s1" } }), { status: 200 });
  await render(message(`![Weekly](${rootPath}/charts/weekly.png) and ![Elsewhere](/tmp/elsewhere.png)`, { itemId: "reply-1" }));
  assert.deepEqual(fetches.filter((entry) => entry.url === "/api/file-snapshots").map((entry) => entry.body), [{ workspaceRoot: rootPath, threadId: "main", itemId: "reply-1", path: "charts/weekly.png" }]);
  assert.equal(buttonByLabel("Open image: Weekly").querySelector("img").getAttribute("src"), "/api/file-snapshots/s1");
  assert.deepEqual(signings(), [{ _tag: "media-file", threadId: "main", path: "/tmp/elsewhere.png" }], "only the outside picture is signed");
  await click(buttonByLabel("Open image: Weekly"));
  assert.equal(viewer().querySelector("img").getAttribute("src"), "/api/file-snapshots/s1", "the viewer shows the snapshot the message linked");
});

test("an expired image snapshot identifies the missing picture without offering Open or Retry", async () => {
  snapshotResponse = () => new Response(null, { status: 410 });
  await render(message("![Weekly chart](charts/weekly.png)", { itemId: "gone" }));
  const status = host.querySelector('[role="status"]');
  assert.match(status.textContent, /weekly\.png/);
  assert.match(status.textContent, /Saved image unavailable/);
  assert.ok(status.querySelector('svg[aria-hidden="true"]'));
  assert.match(status.textContent, /Weekly chart/);
  assert.ok(!host.querySelector("button, img"));
  assert.deepEqual(signings(), [], "never substitute the live image");
});

test("a workspace image without a message scope still signs workspace-file, as before", async () => {
  await render(message(`![Weekly](file://${rootPath}/charts/weekly.png)`));
  assert.deepEqual(signings(), [{ _tag: "workspace-file", threadId: "main", path: "charts/weekly.png" }]);
});

test("a host picture T3 refuses for good says so once, without a retry loop", async () => {
  rpc = async () => { throw notFound(); };
  await render(message("![Overview](/tmp/gone.png)"));
  const status = host.querySelector('[role="status"]');
  assert.equal(status.textContent, "Image unavailable: Overview");
  assert.equal(status.getAttribute("title"), "/tmp/gone.png");
  assert.ok(!buttonByText("Retry"), "nothing to retry");
  await act(async () => { await flush(); await flush(); });
  assert.equal(signings().length, 1, "asked once");
});

test("a failure a retry may fix offers Retry, which signs again and draws the picture", async () => {
  rpc = async () => { throw new T3RpcError("connection lost"); };
  await render(message("![Overview](/tmp/flaky.png)"));
  assert.match(host.textContent, /Couldn't load image/);
  rpc = async () => ({ relativeUrl: "/assets/recovered" });
  await click(buttonByText("Retry"));
  assert.equal(buttonByLabel("Open image: Overview").querySelector("img").getAttribute("src"), "/t3/assets/recovered");
  assert.equal(signings().length, 2);
});

test("a picture that fails to decode offers Retry instead of reloading itself", async () => {
  await render(message("![Overview](/tmp/broken.png)"));
  const image = host.querySelector("img");
  await act(async () => { image.dispatchEvent(new window.Event("error")); await flush(); });
  assert.ok(buttonByText("Retry"));
  assert.equal(signings().length, 1, "no automatic re-sign");
  await click(buttonByText("Retry"));
  assert.equal(signings().length, 2);
  assert.ok(host.querySelector("img"));
});

test("with no thread to sign through, a host picture is its alt text", async () => {
  await render(message("![Overview](/tmp/overview.png)", { threadId: null }));
  assert.equal(host.querySelectorAll("img").length, 0);
  assert.equal(host.textContent, "Overview");
  assert.equal(calls.length, 0);
});

test("a linked thread (no workspace scope) shows host pictures as alt text and web pictures in the viewer", async () => {
  // RemoteThread's Markdown: T3's link can't sign files, and a host path is never requested from this app.
  await render(h(MessageImages, null, h(RichMarkdown, { components: { img: WorkspaceMessageImage } }, "![Local](/tmp/x.png) ![Web](https://example.com/web.png)")));
  assert.equal(host.querySelectorAll("img").length, 1);
  assert.equal(buttonByLabel("Open image: Web").querySelector("img").getAttribute("src"), "https://example.com/web.png");
  assert.ok([...host.querySelectorAll("span")].some((span) => span.textContent === "Local"));
  assert.equal(calls.length, 0);
});

test("a room reply draws its member's pictures from that member's room thread; links stay as before", async () => {
  const member = { slug: "example", name: "Example", label: "", color: "teal", shape: "blob", avatarImage: null, threadId: "room-thread", status: "ready", model: null, runtimeMode: "full-access", lastTurnAt: null };
  await render(h(RoomReplyMarkdown, { roomId: "room-1", member, bots: [{ slug: "example", name: "Example" }] }, `![Host](/tmp/host.png) ![Inside](${rootPath}/charts/inside.png) ![Url](file:///tmp/url.png) [link](file:///tmp/link.png) [shot](/tmp/foo.png) [passwd](/etc/passwd) [inside](${rootPath}/notes.md) [win](C:\\tmp\\a.png) [web](https://example.com/page) [mail](mailto:me@example.com) [section](#notes) [task](/?item=abcd1234) [thread](t3-thread://v1/other) @Example`));
  assert.deepEqual(signings().sort((a, b) => a.path.localeCompare(b.path)), [
    { _tag: "media-file", threadId: "room-thread", path: "/tmp/host.png" },
    { _tag: "media-file", threadId: "room-thread", path: "/tmp/url.png" },
    { _tag: "workspace-file", threadId: "room-thread", path: "charts/inside.png" },
  ]);
  for (const alt of ["Host", "Inside", "Url"]) assert.ok(buttonByLabel(`Open image: ${alt}`), alt);
  assert.deepEqual([...host.querySelectorAll("a")].map((anchor) => anchor.getAttribute("href")), ["https://example.com/page", "mailto:me@example.com", "#notes", "/?item=abcd1234", "t3-thread://v1/other"], "host and workspace paths are text, not links into this app; web, mail, anchor, app and thread links stay links");
  assert.match(host.textContent, /link shot passwd inside win web mail section task thread/);
  assert.ok(host.querySelector(".bot-mention"), "Bot mentions still draw as chips");
  await click(buttonByLabel("Open image: Host"));
  assert.equal(viewer().querySelector(".image-viewer-count").textContent, "1 / 3", "one gallery per reply");
});

test("a room member with no thread yet shows pictures as alt text", async () => {
  const member = { slug: "example", name: "Example", label: "", color: "teal", shape: "blob", avatarImage: null, threadId: null, status: "pending", model: null, runtimeMode: "full-access", lastTurnAt: null };
  await render(h(RoomReplyMarkdown, { roomId: "room-1", member, bots: [] }, "![Host](/tmp/host.png)"));
  assert.equal(host.querySelectorAll("img").length, 0);
  assert.equal(calls.length, 0);
});

test("the viewer says a host picture T3 refuses for good is gone, with no retry", async () => {
  await render(message("![Overview](/tmp/overview.png)"));
  rpc = async () => { throw notFound(); };
  await click(buttonByLabel("Open image: Overview"));
  assert.match(viewer().querySelector('[role="alert"]').textContent, /This image isn't available/);
  assert.ok(!viewer().querySelector(".image-viewer-retry"), "nothing to retry");
});

test("a report from another machine signs its pictures there and resolves no paths against this workspace", async () => {
  mock.method(T3Client.prototype, "connect", () => {});
  const remote = environmentT3("fixture-remote");
  const signed = [];
  mock.method(remote, "call", async (tag, payload) => { signed.push(payload.resource); return { relativeUrl: "/api/assets/remote" }; });
  await act(async () => { useApp.setState({ machines: [{ environmentId: "fixture-remote", route: "direct" }] }); });
  let opened = null;
  await render(h(WorkspaceFileContext, { value: { workspaceRoot: rootPath, threadId: "main", openFile: (path) => { opened = path; } } },
    h(ReportScope, { sender: { threadId: "worker", environmentId: "fixture-remote" } }, h(MessageImages, null, h(MessageContent, { text: `![Shot](/tmp/shot.png) [Notes](${rootPath}/notes.md)` })))));
  assert.deepEqual(signed, [{ _tag: "media-file", threadId: "worker", path: "/tmp/shot.png" }]);
  assert.equal(calls.length, 0, "never this machine");
  assert.equal(buttonByLabel("Open image: Shot").querySelector("img").getAttribute("src"), "/t3/environments/fixture-remote/api/assets/remote");
  assert.ok(!buttonByText("Notes"), "this Bot's workspace path is not that machine's file");
  assert.equal(opened, null);
});

test("on a Windows host, a picture inside the workspace keeps its message snapshot; one outside it signs live", async () => {
  snapshotResponse = () => new Response(JSON.stringify({ snapshot: { id: "s1", name: "weekly.png", size: 3, mimeType: "image/png", sha256: "x", url: "/api/file-snapshots/s1" } }), { status: 200 });
  const workspaceRoot = "C:\\Users\\me\\bot";
  await render(message("![Chart](C:\\Users\\me\\bot\\charts\\weekly.png) and ![Sibling](C:\\Users\\me\\bot2\\charts\\weekly.png)", { workspaceRoot, itemId: "reply-1" }));
  assert.deepEqual(fetches.filter((entry) => entry.url === "/api/file-snapshots").map((entry) => entry.body), [{ workspaceRoot, threadId: "main", itemId: "reply-1", path: "charts/weekly.png" }]);
  assert.equal(buttonByLabel("Open image: Chart").querySelector("img").getAttribute("src"), "/api/file-snapshots/s1");
  assert.deepEqual(signings(), [{ _tag: "media-file", threadId: "main", path: "C:\\Users\\me\\bot2\\charts\\weekly.png" }], "a sibling folder is not the workspace");
});

test("a report from a machine reached only through T3's link shows its pictures as alt text", async () => {
  for (const route of ["linked", "none", undefined]) {
    await act(async () => { useApp.setState({ machines: route ? [{ environmentId: "fixture-linked", route }] : null }); });
    await render(h(WorkspaceFileContext, { value: { workspaceRoot: rootPath, threadId: "main", openFile() {} } },
      h(ReportScope, { sender: { threadId: "worker", environmentId: "fixture-linked" } }, h(MessageImages, null, h(MessageContent, { text: "![Shot](/tmp/shot.png)" })))));
    assert.equal(host.querySelectorAll("img").length, 0, String(route));
    assert.equal(host.textContent, "Shot", String(route));
  }
  assert.equal(calls.length, 0);
});

test("an open report from another machine keeps its picture, sound and video when the route goes, and signs nothing until it is back", async () => {
  mock.method(globalThis, "fetch", async () => new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "content-type": "image/png" } }));
  mock.method(T3Client.prototype, "connect", () => {});
  const remote = environmentT3("fixture-remote");
  let signed = [], refused = "/tmp/late.png";
  mock.method(remote, "call", async (tag, payload) => {
    if (tag !== "assets.createUrl") return {};
    signed.push(payload.resource);
    if (payload.resource.path === refused) throw new Error("Busy");
    return { relativeUrl: `/api/assets${payload.resource.path}` };
  });
  const direct = [{ environmentId: "fixture-remote", route: "direct" }];
  const route = (machines) => act(async () => { useApp.setState({ machines }); await flush(); });
  const report = (key: string) => render(h(WorkspaceFileContext, { value: { workspaceRoot: rootPath, threadId: "main", openFile() {} } },
    h(ReportScope, { key, sender: { threadId: "report-thread", environmentId: "fixture-remote" } }, h(MessageImages, null, h(MessageContent, { text: "![Shot](/tmp/report.png) ![Voice](/tmp/report.mp3) ![Clip](/tmp/report.mp4) ![Late](/tmp/late.png)" })))));
  const media = () => [...host.querySelectorAll('.chat-inline-image img, audio, video')];
  await route(direct);
  await report("open");
  const before = media(), addresses = before.map((element) => element.getAttribute("src"));
  assert.deepEqual(before.map((element) => element.localName), ["img", "audio", "video"]);
  assert.match(addresses[0], /^blob:/, "the picture is kept");
  signed = []; refused = "";
  for (const machines of [null, [], [{ environmentId: "fixture-remote", route: "none" }], [{ environmentId: "fixture-remote", route: "linked" }]]) {
    await route(machines);
    assert.ok(media().length === 3 && media().every((element, index) => element === before[index] && element.getAttribute("src") === addresses[index]), `the same elements: ${JSON.stringify(machines)}`);
    assert.ok(!buttonByText("Retry"), "no retry that can't pass");
    assert.deepEqual(signed, []);
  }
  // Opened again without the route, it draws the copy this device kept.
  resetAssetCopies();
  await report("again");
  assert.deepEqual(media().map((element) => element.localName), ["img"]);
  assert.match(media()[0].getAttribute("src"), /^blob:/);
  for (const alt of ["Voice", "Clip", "Late"]) assert.ok([...host.querySelectorAll("span")].some((span) => span.textContent === alt), `${alt} is its alt text`);
  assert.deepEqual(signed, []);
  // What was missing arrives by itself once the machine signs again.
  await route(direct);
  assert.deepEqual(media().map((element) => element.localName), ["img", "audio", "video", "img"]);
  assert.ok(["/tmp/report.mp3", "/tmp/report.mp4", "/tmp/late.png"].every((path) => signed.some((resource) => resource.path === path)));
  assert.ok(signed.every((resource) => resource.threadId === "report-thread"));
  assert.equal(calls.length, 0, "never this machine");
});

test("a picture, sound and video in a report or a room stay as they are when their machine signs again, and only what is missing loads", async () => {
  mock.method(globalThis, "fetch", async () => new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "content-type": "image/png" } }));
  mock.method(T3Client.prototype, "connect", () => {});
  let signed = [], refused = "";
  mock.method(environmentT3("fixture-remote"), "call", async (tag, payload) => {
    if (tag !== "assets.createUrl") return {};
    signed.push(payload.resource.path);
    if (payload.resource.path === refused) throw new Error("Busy");
    // A new address every time, so one signed again would show.
    return { relativeUrl: `/api/assets/${signed.length}${payload.resource.path}` };
  });
  const route = (name: string) => act(async () => { useApp.setState({ machines: [{ environmentId: "fixture-remote", route: name }] }); await flush(); });
  const media = () => [...host.querySelectorAll(".chat-inline-image img, audio, video")];
  const member = { slug: "example", name: "Example", label: "", color: "teal", shape: "blob", avatarImage: null, threadId: threadKey({ environmentId: "fixture-remote", threadId: "stays" }), status: "ready", model: null, runtimeMode: "full-access", lastTurnAt: null };
  for (const [place, show] of [
    ["report", (key: string, text: string) => h(WorkspaceFileContext, { value: { workspaceRoot: rootPath, threadId: "main", openFile() {} } }, h(ReportScope, { key, sender: { threadId: "stays", environmentId: "fixture-remote" } }, h(MessageImages, null, h(MessageContent, { text }))))],
    ["room", (key: string, text: string) => h(RoomReplyMarkdown, { key, roomId: "room-stays", member, bots: [] }, text)],
  ] as const) {
    const text = `![Shot](/tmp/${place}.png) ![Voice](/tmp/${place}.mp3) ![Clip](/tmp/${place}.mp4) ![Late](/tmp/${place}-late.png)`;
    refused = `/tmp/${place}-late.png`;
    await route("direct");
    await render(show(place, text));
    const before = media(), addresses = before.map((element) => element.getAttribute("src"));
    assert.deepEqual(before.map((element) => element.localName), ["img", "audio", "video"], place);
    const same = (message: string) => assert.ok(before.every((element, index) => element === media()[index] && element.getAttribute("src") === addresses[index]), `${place}: ${message}`);
    signed = [];
    await route("linked");
    same("they stay when the route goes");
    refused = "";
    await route("direct");
    same("and when it is back");
    assert.deepEqual(signed, [`/tmp/${place}-late.png`], `${place}: only the missing one is signed`);
    assert.deepEqual(media().map((element) => element.localName), ["img", "audio", "video", "img"], place);

    // One that broke meanwhile is missing too.
    signed = [];
    await route("linked");
    await act(async () => { before[1].dispatchEvent(new window.Event("error")); await flush(); });
    assert.equal(media().length, 3, `${place}: the sound broke`);
    await route("direct");
    assert.deepEqual(signed, [`/tmp/${place}.mp3`], place);
    assert.ok(media().length === 4 && media()[0] === before[0] && media()[2] === before[2], place);

    // A copy this device kept, drawn while the machine couldn't sign, stays as well.
    await route("linked");
    resetAssetCopies();
    await render(show(`${place} again`, text));
    const copy = media()[0];
    assert.match(copy.getAttribute("src"), /^blob:/);
    signed = [];
    await route("direct");
    assert.ok(media()[0] === copy, place);
    assert.deepEqual(signed.sort(), [`/tmp/${place}.mp3`, `/tmp/${place}.mp4`], place);
  }
  assert.equal(calls.length, 0, "never this machine");
});

test("a report from this machine keeps the conversation's workspace scope", async () => {
  let opened = null;
  await render(h(WorkspaceFileContext, { value: { workspaceRoot: rootPath, threadId: "main", openFile: (path) => { opened = path; } } },
    h(ReportScope, { sender: null }, h(MessageImages, null, h(MessageContent, { text: `![Shot](/tmp/shot.png) [Notes](${rootPath}/notes.md)` })))));
  assert.deepEqual(signings(), [{ _tag: "media-file", threadId: "main", path: "/tmp/shot.png" }]);
  await click(buttonByText("Notes"));
  assert.equal(opened, "notes.md");
});

test("a literal host path keeps the characters Markdown would decode, under the same rules", () => {
  assert.equal(hostMediaPath("/tmp/my#shot%20?.png"), "/tmp/my#shot%20?.png");
  assert.equal(hostMediaPath("~/my#shot%20.png"), "~/my#shot%20.png");
  assert.equal(hostMediaPath("c:/Shots/a.png"), "C:\\Shots\\a.png");
  // T3's WORKSPACE_IMAGE_PREVIEW_EXTENSIONS, whole: it serves the file for a viewed image of any of them.
  for (const extension of ["apng", "avif", "bmp", "gif", "ico", "heic", "heif", "jfif", "jpeg", "jpg", "png", "svg", "tif", "tiff", "webp"]) assert.equal(hostMediaPath(`/tmp/a.${extension}`), `/tmp/a.${extension}`, extension);
  for (const path of ["~root/a.png", "~/../a.png", "~%5Ca.png", "/../a.png", "//server/a.png", "\\\\server\\a.png", "/tmp/a\u0000.png", "/tmp/\u202Egnp.png", "a.png", "../a.png", "/etc/passwd", "~/.ssh/id_rsa"]) assert.equal(hostMediaPath(path), null, JSON.stringify(path));
});

test("a home picture is signed as `~/`, even in a workspace, and links to the home folder are not", async () => {
  await render(message("![One](~/shots/one.png) and ![Two](~\\shots\\two.png)\n\n[key](~/.ssh/id_rsa)", { itemId: "reply-1" }));
  assert.deepEqual(signings(), [{ _tag: "media-file", threadId: "main", path: "~/shots/one.png" }, { _tag: "media-file", threadId: "main", path: "~/shots/two.png" }]);
  assert.equal(fetches.some((entry) => entry.url === "/api/file-snapshots"), false, "never looked up as a workspace file");
  for (const alt of ["One", "Two"]) assert.ok(buttonByLabel(`Open image: ${alt}`), alt);
});

test("videos and sounds draw a player that streams the signed URL, outside the workspace or home", async () => {
  await render(message("![Demo](/tmp/demo.mp4)\n\n![Screen](~/Movies/screen.webm)\n\n![Voice](file:///tmp/voice.mp3)\n\n![Shot](/tmp/shot.png)"));
  assert.deepEqual(signings().map((resource) => [resource._tag, resource.path]).sort(), [["media-file", "/tmp/demo.mp4"], ["media-file", "/tmp/shot.png"], ["media-file", "/tmp/voice.mp3"], ["media-file", "~/Movies/screen.webm"]]);
  const videos = [...host.querySelectorAll("video")];
  assert.deepEqual(videos.map((video) => video.getAttribute("aria-label")), ["Demo", "Screen"]);
  for (const video of videos) {
    assert.match(video.getAttribute("src"), /^\/t3\/assets\/signed-\d$/);
    assert.ok(video.hasAttribute("controls") && video.hasAttribute("playsinline"));
    assert.equal(video.getAttribute("preload"), "metadata");
    assert.ok(!video.hasAttribute("autoplay"));
  }
  assert.equal(host.querySelectorAll("audio[controls]").length, 1);
  assert.equal(fetches.length, 1, "only the picture is fetched to keep; a player asks for the ranges it needs");
  // The picture viewer moves between pictures only.
  await click(buttonByLabel("Open image: Shot"));
  assert.equal(viewer().querySelector(".image-viewer-count").textContent, "");
});

test("a workspace video plays its message snapshot, or the media-file grant without one", async () => {
  snapshotResponse = () => new Response(JSON.stringify({ snapshot: { id: "s1", name: "demo.mp4", size: 3, mimeType: "video/mp4", sha256: "x", url: "/api/file-snapshots/s1" } }), { status: 200 });
  await render(message("![Demo](library/demo.mp4)", { itemId: "reply-1" }));
  assert.equal(host.querySelector("video")?.getAttribute("src"), "/api/file-snapshots/s1");
  assert.equal(calls.length, 0);
  await render(message("![Demo](library/demo.mp4)"));
  assert.deepEqual(signings(), [{ _tag: "media-file", threadId: "main", path: "library/demo.mp4" }]);
});

test("a video whose signed URL expired offers Retry with a fresh one; one T3 refuses says so", async () => {
  await render(message("![Demo](/tmp/demo.mp4)"));
  await act(async () => { host.querySelector("video").dispatchEvent(new window.Event("error")); await flush(); });
  assert.match(host.textContent, /Couldn't load video/);
  await click(buttonByText("Retry"));
  assert.equal(host.querySelector("video").getAttribute("src"), "/t3/assets/signed-2");
  rpc = async () => { throw notFound(); };
  await render(message("![Gone](~/gone.webm)"));
  assert.equal(host.querySelector('[role="status"]').textContent, "Video unavailable: Gone");
  assert.ok(!buttonByText("Retry"));
});

/**
 * A browser's `canPlayType`: Chrome's own answers, where its HEVC decoder is missing (that depends on the machine),
 * with `differs` for another browser. Any other type or parameter gets "", so a parameter passed on by mistake shows.
 */
const browser = (differs: Record<string, string> = {}) => (type: string) => ({
  "video/ogg": "maybe", "video/ogg; codecs=theora": "", "video/ogg; codecs=theora, vorbis": "", "video/ogg; codecs=opus": "probably",
  "audio/ogg": "maybe", "audio/ogg; codecs=opus": "probably", "audio/ogg; codecs=speex": "",
  "video/mp4": "maybe", "video/mp4; codecs=avc1.42E01E, mp4a.40.2": "probably", "video/mp4; codecs=hev1.1.6.L93.B0": "",
  "video/quicktime": "", "video/quicktime; codecs=avc1.42E01E": "", ...differs,
} as Record<string, string>)[type.replaceAll('"', "")] ?? "";
const chrome = browser();
const playsTheora = browser({ "video/ogg; codecs=theora": "probably", "video/ogg; codecs=theora, vorbis": "probably" });
const playsNoOgg = browser({ "video/ogg": "", "video/ogg; codecs=opus": "", "audio/ogg": "", "audio/ogg; codecs=opus": "" });
/**
 * A player failing as browsers report it. MEDIA_ERR_SRC_NOT_SUPPORTED (4) covers a codec the browser lacks and
 * also a 403, 404 or 5xx, so `answer` is what the file's URL answers when it is asked again: a status with no
 * file, or a response. `canPlay` is what the browser says of a type.
 */
const playerFails = async (code: number, answer?: number | (() => Response | Promise<Response>), canPlay = chrome) => {
  const player = host.querySelector("video, audio");
  const reloads = mock.method(player, "load", () => {});
  Object.defineProperty(player, "error", { configurable: true, value: { code } });
  mock.method(player, "canPlayType", canPlay);
  if (answer !== undefined) mock.method(globalThis, "fetch", async (url, init) => {
    fetches.push({ url: String(url), range: new Headers(init?.headers).get("range"), signal: init?.signal });
    return typeof answer === "function" ? answer() : new Response("{}", { status: answer, headers: { "content-type": "application/json" } });
  });
  await act(async () => { player.dispatchEvent(new window.Event("error")); await flush(); });
  return reloads.mock.callCount();
};
/** The file's URL answering a one-byte range with its first byte, or (200) with a whole body. */
const serves = (type: string, status = 206) => () => new Response("x", { status, headers: { "content-type": type } });
/** The same for a file with nothing in it, which has no first byte. */
const servesEmpty = (type: string, size = 0) => () => new Response(null, { status: 416, headers: { "content-type": type, "content-range": `bytes */${size}` } });

test("a file this browser can't play says so, with no Retry and nothing signed again", async () => {
  for (const [file, code, answer, canPlay, says] of [
    // Chrome's "maybe" to video/ogg is for the container: it has no Theora.
    ["clip.ogv", 4, serves("video/ogg"), chrome, "video"],
    ["named.ogv", 4, serves('video/ogg; codecs="theora, vorbis"'), chrome, "video"],
    // A proxy that drops the range still sends the file.
    ["whole.ogv", 4, serves("video/ogg", 200), chrome, "video"],
    // A codec named with a type the browser otherwise plays, among other parameters and in any case.
    ["speex.ogg", 4, serves("audio/ogg; codecs=speex"), chrome, "audio"],
    ["hevc.mp4", 4, serves('video/mp4; codecs="hev1.1.6.L93.B0"'), chrome, "video"],
    ["odd.mp4", 4, serves('Video/MP4;name="a \\"b\\"; codecs=avc1.42E01E, mp4a.40.2" ;CODECS="hev1.1.6.L93.B0"; charset=binary'), chrome, "video"],
    // Spaces and tabs around the "=", and a usable name after one that isn't.
    ["spaced.ogg", 4, serves("audio/ogg; CoDeCs = speex"), chrome, "audio"],
    ["tabbed.mp4", 4, serves('video/mp4; name = "a; b"; codecs\t=\t"hev1.1.6.L93.B0"'), chrome, "video"],
    ["second.mp4", 4, serves('video/mp4; codecs="avc1\\"bad"; codecs=hev1.1.6.L93.B0'), chrome, "video"],
    // Spaces or tabs after a value aren't part of it, nor are spaces inside its quotes.
    ["padded.ogg", 4, serves("audio/ogg; codecs=speex ; foo=bar"), chrome, "audio"],
    ["padded-tab.ogg", 4, serves("audio/ogg; codecs=speex\t; foo=bar"), chrome, "audio"],
    ["padded-quotes.ogg", 4, serves('audio/ogg; codecs=" speex " \t; foo=bar'), chrome, "audio"],
    ["after-junk.ogg", 4, serves('audio/ogg; codecs="opus"junk; codecs=speex'), chrome, "audio"],
    // Punctuation is no codec, so the name after it is the one asked about.
    ["after-comma.ogg", 4, serves("audio/ogg; codecs=,; codecs=speex"), chrome, "audio"],
    ["after-equals.ogg", 4, serves("audio/ogg; codecs==opus; codecs=speex"), chrome, "audio"],
    ["after-quoted-comma.ogg", 4, serves('audio/ogg; codecs=","; codecs=speex'), chrome, "audio"],
    ["after-list.ogg", 4, serves("audio/ogg; codecs=opus,vorbis; codecs=speex"), chrome, "audio"],
    // A browser without Ogg says so of the bare type, also when the codecs can't be read.
    ["unread.ogv", 4, serves('video/ogg; codecs="bad\\"val"'), playsNoOgg, "video"],
    ["none.ogv", 4, serves("video/ogg"), playsNoOgg, "video"],
    ["bare.opus", 4, serves("audio/ogg"), playsNoOgg, "audio"],
    ["voice.opus", 4, serves("audio/ogg; codecs=opus"), playsNoOgg, "audio"],
    // Bytes that don't decode, and a file with none, whatever the browser says of the type.
    ["broken.mp4", 3, serves("video/mp4"), chrome, "video"],
    ["broken.mov", 3, serves("video/quicktime"), chrome, "video"],
    ["empty.mp4", 4, servesEmpty("video/mp4"), chrome, "video"],
  ] as const) {
    calls = []; fetches = [];
    await render(h("div", { key: file }, message(`![Demo](/tmp/${file})`)));
    assert.equal(await playerFails(code, answer, canPlay), 1, `${file}: loaded once more, in case the failure was a passing one`);
    assert.equal(host.querySelectorAll("video, audio").length, 1, `${file}: the player stays for that`);
    assert.equal(host.querySelectorAll('[role="status"]').length, 0, file);
    assert.equal(await playerFails(code, answer, canPlay), 0, file);
    assert.equal(host.querySelector('[role="status"]')?.textContent, `This browser can't play this ${says}: Demo`, file);
    assert.equal(host.querySelectorAll("button, video, audio").length, 0, `${file}: no Retry`);
    assert.equal(signings().length, 1, `${file}: signed once`);
    assert.deepEqual(fetches.map(({ url, range }) => [url, range]), [["/t3/assets/signed-1", "bytes=0-0"], ["/t3/assets/signed-1", "bytes=0-0"]], `${file}: asked for one byte, never the file`);
  }
});

test("a file this browser may be able to play says it didn't and keeps Retry, as its connection may have dropped twice", async () => {
  for (const [file, answer, canPlay = chrome, says = "video"] of [
    ["demo.mp4", serves("video/mp4")],
    ["whole.mp4", serves("video/mp4", 200)],
    ["named.mp4", serves('video/mp4; codecs="avc1.42E01E, mp4a.40.2"')],
    // Only codecs are asked about: a browser may refuse a type for a parameter it doesn't know.
    ["charset.mp4", serves("video/mp4; charset=binary")],
    ["name.mp4", serves('video/mp4; name="clip.mp4"')],
    ["quoted.mp4", serves('video/mp4; name="a; codecs=hev1.1.6.L93.B0"')],
    ["blank.mp4", serves('video/mp4; codecs=""')],
    // Text in another parameter's quotes is never a codec, whatever its spacing, escapes or name.
    ["spaced-name.mp4", serves('video/mp4; name= "a; codecs=bar"')],
    ["tabbed-name.mp4", serves('video/mp4; name\t=\t"a; codecs=bar"')],
    ["escaped-name.mp4", serves('video/mp4; name="a\\"; codecs=bar"')],
    ["odd-name.mp4", serves('video/mp4; file name="a; codecs=bar; b"')],
    // A malformed name is skipped, not repaired into one to ask about.
    ["escaped.mp4", serves('video/mp4; codecs="avc1\\"bad"')],
    ["stray.mp4", serves('video/mp4; codecs=avc1"bad')],
    ["unclosed.mp4", serves('video/mp4; codecs="hev1')],
    ["tab.mp4", serves('video/mp4; codecs="hev1.1.6.L93.B0,\tmp4a.40.2"')],
    ["semicolon.mp4", serves('video/mp4; codecs="hev1; mp4a.40.2"')],
    // Codecs that can't be read don't make an Ogg video Theora: only one served without any is taken for it.
    ["escaped.ogv", serves('video/ogg; codecs="bad\\"val"')],
    ["blank.ogv", serves('video/ogg; codecs=""')],
    ["spaces.ogv", serves('video/ogg; codecs="  "')],
    ["no-value.ogv", serves("video/ogg; codecs=")],
    ["no-equals.ogv", serves("video/ogg; codecs; foo=bar")],
    ["junk.ogv", serves('video/ogg; codecs="theora"junk')],
    // Text after the closing quote, or a tab or other odd character inside, makes a value malformed.
    ["junk.ogg", serves('audio/ogg; codecs="speex"junk'), chrome, "audio"],
    ["junk-spaced.ogg", serves('audio/ogg; codecs="speex" junk; foo=bar'), chrome, "audio"],
    ["tabs.ogg", serves('audio/ogg; codecs="\tspeex\t"'), chrome, "audio"],
    ["nbsp.ogg", serves('audio/ogg; codecs="\xa0speex\xa0"'), chrome, "audio"],
    // So does a space or tab within an unquoted one.
    ["words.ogg", serves("audio/ogg; codecs=speex junk"), chrome, "audio"],
    ["words-tab.ogg", serves("audio/ogg; codecs=speex\tjunk; foo=bar"), chrome, "audio"],
    // Punctuation is no codec, nor is a list that isn't quoted or has an entry missing.
    ["comma.ogg", serves("audio/ogg; codecs=,; codecs=opus"), chrome, "audio"],
    ["equals.ogg", serves("audio/ogg; codecs==opus; codecs=opus"), chrome, "audio"],
    ["quoted-comma.ogg", serves('audio/ogg; codecs=","; codecs=opus'), chrome, "audio"],
    ["bare-list.ogv", serves("video/ogg; codecs=avc1,mp4a")],
    ["comma-last.ogg", serves('audio/ogg; codecs="opus,"'), chrome, "audio"],
    ["comma-first.ogg", serves('audio/ogg; codecs=",opus"'), chrome, "audio"],
    ["comma-twice.ogg", serves('audio/ogg; codecs="opus,,vorbis"'), chrome, "audio"],
    ["quoted-equals.ogg", serves('audio/ogg; codecs="=opus"'), chrome, "audio"],
    ["comma.ogv", serves('video/ogg; codecs=","')],
    // The first of two counts.
    ["twice.mp4", serves('video/mp4; codecs="avc1.42E01E, mp4a.40.2"; codecs=hev1.1.6.L93.B0')],
    // Theora in a browser that decodes it, and an Ogg video that names a codec Chrome has.
    ["clip.ogv", serves("video/ogg"), playsTheora],
    ["named.ogv", serves('video/ogg; codecs="theora, vorbis"'), playsTheora],
    ["opus.ogv", serves("video/ogg; codecs=opus")],
    ["spaced.ogv", serves('video/ogg; codecs = "opus"')],
    // An Ogg sound may be one Chrome plays.
    ["bare.opus", serves("audio/ogg"), chrome, "audio"],
    ["voice.opus", serves("audio/ogg; codecs=opus"), chrome, "audio"],
    // Chrome's empty answer for QuickTime, which it gives for the .mov files it plays too.
    ["clip.mov", serves("video/quicktime")],
    ["whole.mov", serves("video/quicktime", 200)],
    ["named.mov", serves('video/quicktime; codecs="avc1.42E01E"')],
    // No media type, so the browser's empty answer says nothing about the file.
    ["untyped.mp4", serves("application/octet-stream")],
  ] as [string, () => Response, typeof chrome?, string?][]) {
    calls = []; fetches = [];
    await render(h("div", { key: file }, message(`![Demo](/tmp/${file})`)));
    assert.equal(await playerFails(4, answer, canPlay), 1, file);
    assert.equal(await playerFails(4, answer, canPlay), 0, file);
    assert.equal(host.querySelector('[role="status"]')?.textContent, `This browser can't play this ${says}: Demo Retry`, file);
    assert.equal(signings().length, 1, `${file}: nothing is signed until asked`);
    await click(buttonByText("Retry"));
    assert.equal(host.querySelector("video, audio")?.getAttribute("src"), "/t3/assets/signed-2", `${file}: a fresh URL recovers it`);
    assert.equal(host.querySelectorAll('[role="status"]').length, 0, file);
  }
});

test("a player that failed because its file wasn't served offers Retry, and plays once signed again", async () => {
  const offline = () => Promise.reject(new TypeError("Failed to fetch"));
  for (const [label, code, answer] of [
    ["403", 4, 403], ["404", 4, 404], ["410", 3, 410], ["503", 4, 503], ["offline", 4, offline], ["network", 2, undefined],
    // Pages some proxy put in the file's place, even for the range.
    ["a page", 4, serves("text/html; charset=utf-8", 200)], ["a page's first byte", 4, serves("text/html")], ["JSON", 3, serves("application/json")],
    ["text", 4, serves("text/plain", 200)], ["XHTML", 4, serves("application/xhtml+xml", 200)],
    // A range refused for a file that isn't empty.
    ["416", 4, servesEmpty("video/mp4", 9)],
  ] as const) {
    calls = []; fetches = [];
    await render(h("div", { key: label }, message("![Demo](/tmp/demo.mp4)")));
    assert.equal(await playerFails(code, answer), 0, label);
    assert.match(host.querySelector('[role="status"]').textContent, /^Couldn't load video\. Retry$/, label);
    assert.equal(fetches.length, answer === undefined ? 0 : 1, label);
    await click(buttonByText("Retry"));
    assert.equal(host.querySelector("video").getAttribute("src"), "/t3/assets/signed-2", label);
    assert.equal(host.querySelectorAll('[role="status"]').length, 0, label);
  }
  // The fresh URL is judged afresh: served, loaded again, and only then called unplayable.
  assert.equal(await playerFails(4, serves("video/mp4")), 1);
  assert.equal(await playerFails(4, 503), 0);
  assert.ok(buttonByText("Retry"), "a URL that expired by the second load still offers Retry");
});

test("a failed player's check ends with the player, or when its machine stops signing", async () => {
  const never = () => new Promise<Response>(() => {});
  const show = (canSign: boolean) => render(message("![Demo](/tmp/demo.mov)", { canSign }));
  await show(true);
  await playerFails(4, never);
  assert.equal(host.querySelectorAll("video").length, 1, "the player stays while its file is checked");
  await show(false);
  assert.equal(fetches.at(-1).signal.aborted, true);
  assert.equal(host.textContent, "Demo", "its alt text, as for any file that can't be signed now");
  // Signing again starts over.
  await show(true);
  assert.equal(host.querySelector("video").getAttribute("src"), "/t3/assets/signed-2");
  await playerFails(4, never);
  await render(null);
  assert.equal(fetches.at(-1).signal.aborted, true, "nobody is left to check for");
  await show(true);
  await playerFails(4, never);
  const checks = fetches.length;
  await render(message("![Other](/tmp/other.mov)"));
  assert.equal(fetches.at(-1).signal.aborted, true, "another file took its place");
  assert.equal(fetches.length, checks, "and the old one isn't checked again");
  assert.equal(host.querySelector("video").getAttribute("aria-label"), "Other");

  // One that loaded after its second try keeps playing when the machine stops signing.
  await show(true);
  assert.equal(await playerFails(4, serves("video/quicktime")), 1);
  const asked = fetches.length;
  await show(false);
  assert.equal(host.querySelectorAll("video").length, 1);
  assert.equal(fetches.length, asked);
});

test("a file this browser can't play stays called that while its machine can't sign and once it can again, signed no more", async () => {
  mock.method(T3Client.prototype, "connect", () => {});
  let signed = [];
  mock.method(environmentT3("fixture-remote"), "call", async (tag, payload) => {
    if (tag !== "assets.createUrl") return {};
    signed.push(payload.resource.path);
    return { relativeUrl: `/api/assets/${signed.length}${payload.resource.path}` };
  });
  const route = (name: string) => act(async () => { useApp.setState({ machines: [{ environmentId: "fixture-remote", route: name }] }); await flush(); });
  const show = (file: string) => render(h(WorkspaceFileContext, { value: { workspaceRoot: rootPath, threadId: "main", openFile() {} } },
    h(ReportScope, { sender: { threadId: "worker", environmentId: "fixture-remote" } }, h(MessageImages, null, h(MessageContent, { text: `![Demo](/tmp/${file})` })))));
  const status = () => host.querySelector('[role="status"]')?.textContent;
  for (const [file, type, kind, retry] of [
    ["clip.ogv", "video/ogg", "video", ""],
    ["speex.ogg", "audio/ogg; codecs=speex", "audio", ""],
    ["hevc.mp4", 'video/mp4; codecs="hev1.1.6.L93.B0"', "video", ""],
    // This one may play on a second try, which can't pass while its machine doesn't sign.
    ["demo.mp4", "video/mp4", "video", " Retry"],
  ] as const) {
    await route("direct");
    signed = [];
    await show(file);
    await playerFails(4, serves(type));
    await playerFails(4, serves(type));
    const says = `This browser can't play this ${kind}: Demo`;
    assert.equal(status(), says + retry, file);
    const asked = fetches.length;
    for (const name of ["linked", "direct", "none", "direct"]) {
      await route(name);
      assert.equal(status(), says + (name === "direct" ? retry : ""), `${file}: ${name}`);
      assert.equal(host.querySelectorAll("video, audio").length, 0, `${file}: ${name}`);
    }
    assert.deepEqual(signed, [`/tmp/${file}`], `${file}: signed once`);
    assert.equal(fetches.length, asked, `${file}: and not checked again`);

    // Another file in its place starts over, though it came while the machine couldn't sign.
    await route("linked");
    await show(`other-${file}`);
    assert.equal(status(), undefined, file);
    await route("direct");
    assert.deepEqual(signed, [`/tmp/${file}`, `/tmp/other-${file}`], file);
    assert.equal(host.querySelectorAll("video, audio").length, 1, file);
    assert.equal(status(), undefined, file);
  }
  assert.equal(calls.length, 0, "never this machine");
});

test("a player's check stops with its machine's route: a late answer loads and decides nothing, and the file is signed again once it can be", async () => {
  mock.method(T3Client.prototype, "connect", () => {});
  let signed = 0;
  mock.method(environmentT3("fixture-remote"), "call", async (tag) => (tag === "assets.createUrl" ? { relativeUrl: `/api/assets/${++signed}` } : {}));
  const machines = (name: string) => useApp.setState({ machines: [{ environmentId: "fixture-remote", route: name }] });
  const route = (name: string) => act(async () => { machines(name); await flush(); });
  const source = () => host.querySelector("video")?.getAttribute("src");
  await route("direct");
  await render(h(WorkspaceFileContext, { value: { workspaceRoot: rootPath, threadId: "main", openFile() {} } },
    h(ReportScope, { sender: { threadId: "worker", environmentId: "fixture-remote" } }, h(MessageImages, null, h(MessageContent, { text: "![Demo](/tmp/demo.ogv)" })))));

  // The route goes while the one-byte request is out, and its answer comes after.
  let answer;
  await playerFails(4, () => new Promise<Response>((resolve) => { answer = resolve; }));
  const reloads = mock.method(host.querySelector("video"), "load", () => {});
  assert.equal(fetches.at(-1).signal.aborted, false);
  await route("linked");
  assert.equal(fetches.at(-1).signal.aborted, true, "the request ends with the route");
  await act(async () => { answer(serves("video/ogg")()); await flush(); });
  assert.equal(reloads.mock.callCount(), 0);
  assert.equal(host.textContent, "Demo", "its alt text");
  assert.equal(signed, 1);
  await route("direct");
  assert.equal(source(), "/t3/environments/fixture-remote/api/assets/2", "undecided, so it is signed again");

  // The route goes just as the answer comes, before anything is drawn again.
  assert.equal(await playerFails(4, () => {
    const response = serves("video/ogg")(), type = response.headers.get("content-type");
    mock.method(response.headers, "get", () => { queueMicrotask(() => machines("linked")); return type; });
    return response;
  }), 0, "not loaded again");
  assert.equal(host.textContent, "Demo");
  await route("direct");
  assert.equal(source(), "/t3/environments/fixture-remote/api/assets/3");

  // One that fails while its machine can't sign isn't checked at all.
  await route("linked");
  const asked = fetches.length;
  assert.equal(await playerFails(4, serves("video/ogg")), 0);
  assert.equal(fetches.length, asked);
  assert.equal(host.textContent, "Demo");
  await route("direct");
  assert.equal(source(), "/t3/environments/fixture-remote/api/assets/4");
  assert.equal(host.querySelectorAll('[role="status"]').length, 0);
});

test("a player left behind never decides for the one that took its place", async () => {
  const show = (file: string, extra: unknown = null) => render(h("div", null, message(`![${file}](/tmp/${file})`), extra));
  const source = () => host.querySelector("video")?.getAttribute("src");

  // Shown, failed, left while it is checked, and shown again: its old URL, expired by now, is not asked again.
  await show("a.mp4");
  await playerFails(4, () => new Promise<Response>(() => {}));
  assert.equal(fetches.at(-1)?.url, "/t3/assets/signed-1");
  await show("b.mp4");
  mock.method(globalThis, "fetch", async (url) => { fetches.push({ url: String(url) }); return new Response("{}", { status: 403 }); });
  const asked = fetches.length;
  await show("a.mp4");
  assert.equal(fetches.length, asked, "nothing is asked for the new player, which hasn't failed");
  assert.equal(source(), "/t3/assets/signed-3");
  assert.equal(host.querySelectorAll('[role="status"]').length, 0);

  // The new player gets its own second try.
  assert.equal(await playerFails(4, serves("video/mp4")), 1);
  assert.equal(fetches.at(-1).url, "/t3/assets/signed-3");
  assert.equal(source(), "/t3/assets/signed-3");

  // Another file's load has begun, but the old player is still in the page when it fails, by any error.
  let next = 4;
  for (const [file, code] of [["c.mp4", 2], ["d.mp4", 4]] as const) {
    const old = host.querySelector("video");
    let failed = 0;
    const Late = () => { useEffect(() => { if (!old.isConnected) return; failed++; Object.defineProperty(old, "error", { configurable: true, value: { code } }); old.dispatchEvent(new window.Event("error")); }, []); return null; };
    const before = fetches.length;
    await show(file, h(Late, { key: file }));
    assert.equal(failed, 1, `${file}: the old player failed after the new load began`);
    assert.equal(fetches.length, before, `${file}: and is not checked`);
    assert.equal(source(), `/t3/assets/signed-${next++}`, file);
    assert.equal(host.querySelectorAll('[role="status"]').length, 0, file);
    assert.notEqual(host.querySelector("video"), old, `${file}: a player of its own`);
  }
});

test("another machine's `~/` is expanded there, never here; a linked thread asks for nothing", async () => {
  mock.method(T3Client.prototype, "connect", () => {});
  const remote = environmentT3("fixture-remote");
  const signed = [];
  mock.method(remote, "call", async (tag, payload) => { signed.push(payload.resource); return { relativeUrl: "/api/assets/remote" }; });
  const report = async (route: string) => {
    await act(async () => { useApp.setState({ machines: [{ environmentId: "fixture-remote", route }] }); });
    return render(h(WorkspaceFileContext, { value: { workspaceRoot: rootPath, threadId: "main", openFile() {} } },
      // Opened anew each time: one already on screen keeps its player.
      h(ReportScope, { key: route, sender: { threadId: "worker", environmentId: "fixture-remote" } }, h(MessageImages, null, h(MessageContent, { text: "![Demo](~/demo.mp4)" })))));
  };
  await report("direct");
  assert.deepEqual(signed, [{ _tag: "media-file", threadId: "worker", path: "~/demo.mp4" }]);
  assert.equal(host.querySelector("video").getAttribute("src"), "/t3/environments/fixture-remote/api/assets/remote");
  await report("linked");
  assert.equal(host.querySelectorAll("video").length, 0);
  assert.equal(host.textContent, "Demo");
  assert.equal(signed.length, 1);
  assert.equal(calls.length, 0, "never this machine");
});

test("a room reply plays its member's home video", async () => {
  const member = { slug: "example", name: "Example", label: "", color: "teal", shape: "blob", avatarImage: null, threadId: "room-thread", status: "ready", model: null, runtimeMode: "full-access", lastTurnAt: null };
  await render(h(RoomReplyMarkdown, { roomId: "room-1", member, bots: [] }, "![Demo](~%5Cdemo.webm)"));
  assert.deepEqual(signings(), [{ _tag: "media-file", threadId: "room-thread", path: "~/demo.webm" }]);
  assert.ok(host.querySelector("video"));
});

test("images a tool read outside the workspace draw through media-file, on the thread's own machine", async () => {
  const png = () => new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "content-type": "image/png" } });
  mock.method(globalThis, "fetch", async (url) => { fetches.push({ url: String(url) }); return png(); });
  mock.method(T3Client.prototype, "connect", () => {});
  const remote = environmentT3("fixture-remote");
  const signed = [];
  mock.method(remote, "call", async (tag, payload) => { signed.push(payload.resource); return { relativeUrl: "/api/assets/remote/a.png" }; });
  // T3's `read` item: it names the file it viewed and serves no output image for it.
  const read = (id: string, path: string) => toolActivity.toToolCallSummary({ id, type: "dynamic_tool", status: "completed", ordinal: 1, runId: "run", toolName: "Read", viewedImagePath: path, input: { path }, output: { content: [{ type: "image", mimeType: "image/png" }] } }, rootPath);
  const row = async (threadId: string, call) => {
    await render(h(ChatToolCallGroup, { key: call.id, view: toolActivity, threadId, onOpenFile() {}, entry: { kind: "tool-group", id: `group-${call.id}`, runId: "run", calls: [call] } }));
    await click(host.querySelector(".tool-group-trigger"));
    const trigger = host.querySelector(".tool-row-trigger");
    if (trigger.getAttribute("aria-expanded") !== "true") await click(trigger);
    await act(async () => { await flush(); await flush(); });
  };
  await row("main", read("a", "/other-repo/shots/a.png"));
  assert.deepEqual(signings(), [{ _tag: "media-file", threadId: "main", path: "/other-repo/shots/a.png" }]);
  assert.equal(host.querySelectorAll(".tool-image-thumb-img").length, 1, "drawn");
  assert.equal(host.querySelectorAll(".tool-image-chip").length, 0, "with no dead placeholder for an output image T3 does not serve");

  await act(async () => useApp.setState({ machines: [{ environmentId: "fixture-remote", route: "direct" }] }));
  await row(threadKey({ environmentId: "fixture-remote", threadId: "same-id" }), read("b", "~/shots/b.png"));
  assert.deepEqual(signed, [{ _tag: "media-file", threadId: "same-id", path: "~/shots/b.png" }]);
  assert.equal(signings().length, 1, "never this machine");

  // Pi drops the `@` of a path it was given: the input must not sign the file the viewed path was refused for.
  const before = signings().length;
  const refused = toolActivity.toToolCallSummary({ id: "d", type: "dynamic_tool", status: "completed", ordinal: 1, runId: "run", toolName: "Read", viewedImagePath: "../other/a.png", input: { path: "@../other/a.png" }, output: { content: [{ type: "image", mimeType: "image/png" }] } }, rootPath);
  await row("main", refused);
  assert.equal(host.querySelectorAll(".tool-image-thumb-img, .tool-image-chip").length, 0, "a refused path has no thumbnail");
  assert.equal(signings().length, before, "and signs nothing");

  rpc = async () => { throw notFound(); };
  await row("main", read("c", "/other-repo/gone.png"));
  assert.equal(host.querySelectorAll(".tool-image-thumb-img").length, 0);
  assert.equal(host.querySelector(".tool-image-chip").tagName, "SPAN", "a file outside the workspace has no sheet to open");
});

test("a room's saved replies ask no linked-only or unavailable machine to sign, and sign once it is direct", async () => {
  mock.method(T3Client.prototype, "connect", () => {});
  const remote = environmentT3("fixture-remote");
  const signed = [];
  mock.method(remote, "call", async (tag, payload) => { if (tag === "assets.createUrl") signed.push(payload.resource); return { relativeUrl: "/api/assets/remote" }; });
  mock.method(remote, "stream", () => ({ cancel() {}, done: Promise.resolve(), live: () => false }));
  const at = "2026-01-01T00:00:00Z";
  const text = `![Host](/tmp/host.png) ![Home](~/photo.jfif) ![Clip](/tmp/clip.mp4) ![Inside](${rootPath}/charts/inside.png)`;
  const member = { slug: "example", name: "Example", label: "", color: "teal", shape: "blob", avatarImage: null, threadId: "room-thread", status: "ready", model: null, runtimeMode: "full-access", lastTurnAt: at };
  const room = {
    id: "room-1", name: "Review", description: "", guidance: "", section: null, pinned: false, createdAt: at, members: [member], formerMembers: [],
    settings: { mode: "panel", defaultResponder: "lead", lead: "example", model: "inherit", mentionPolicy: "anywhere", allowCrossMentions: true, maxWaves: 3, maxReplies: 10, memberTimeoutMin: 10, turnDeadlineMin: 20, notifications: true },
    turns: [{ id: "turn-1", at, text: "Look", mentions: ["example"], replyTo: null, status: "done", runs: [{ slug: "example", runId: "run-1", replyItemId: "reply-1", status: "replied", at }] }],
  };
  // The member's thread as this device saved it: `roomLines` draws its reply whether or not the machine answers.
  const open = async (label: string, machines, environmentId?: string) => {
    const key = environmentId ? threadKey({ environmentId, threadId: "room-thread" }) : "room-thread";
    const reply = { id: "reply-1", threadId: "room-thread", runId: "run-1", type: "assistant_message", status: "completed", text, ordinal: 2, updatedAt: at };
    // Close the room before: the new state is for the next one to open with.
    await render(null);
    useApp.setState({
      bots: { example: { ...bot, ...(environmentId ? { environmentId } : {}) } }, machines, selectedRoom: "room-1", roomView: room, roomStale: true,
      threadData: { [key]: { stale: true, items: { "reply-1": reply }, runs: {}, requests: {}, subagents: {} } },
    });
    await render(h(RoomView, { key: label, roomId: "room-1" }));
    assert.match(host.textContent, /Look/, `${label}: the room is open`);
  };
  for (const [label, machines] of [
    ["linked", [{ environmentId: "fixture-remote", route: "linked" }]], ["none", [{ environmentId: "fixture-remote", route: "none" }]], ["not listed", []], ["not loaded", null],
  ] as const) {
    await open(label, machines, "fixture-remote");
    assert.equal(signed.length + signings().length, 0, `${label}: zero signing calls`);
    assert.equal(host.querySelectorAll("video, .chat-inline-image, [aria-label^='Open image']").length, 0, label);
    for (const alt of ["Host", "Home", "Clip", "Inside"]) assert.ok([...host.querySelectorAll("span")].some((span) => span.textContent === alt), `${label}: ${alt} is its alt text`);
  }
  // Paired directly while the room is open: the same reply now draws, from that machine only.
  await act(async () => { useApp.setState({ machines: [{ environmentId: "fixture-remote", route: "direct" }] }); await flush(); });
  assert.deepEqual(signed.map((resource) => [resource._tag, resource.threadId, resource.path]).sort((a, b) => a[2].localeCompare(b[2])), [
    ["media-file", "room-thread", "/tmp/clip.mp4"], ["media-file", "room-thread", "/tmp/host.png"], ["media-file", "room-thread", "~/photo.jfif"], ["workspace-file", "room-thread", "charts/inside.png"],
  ].sort((a, b) => a[2].localeCompare(b[2])));
  assert.equal(signings().length, 0, "never this machine");
  // A member on this machine needs no machine list.
  await open("local", null);
  assert.equal(signings().length, 4);
  assert.equal(signed.length, 4);
});

test("a room draws the pictures this device kept while its member's machine can't sign, and asks for nothing", async () => {
  mock.method(globalThis, "fetch", async () => new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "content-type": "image/png" } }));
  mock.method(T3Client.prototype, "connect", () => {});
  const remote = environmentT3("fixture-remote");
  const signed = [];
  mock.method(remote, "call", async (tag, payload) => { if (tag === "assets.createUrl") signed.push(payload.resource); return { relativeUrl: "/api/assets/remote" }; });
  const member = { slug: "example", name: "Example", label: "", color: "teal", shape: "blob", avatarImage: null, threadId: threadKey({ environmentId: "fixture-remote", threadId: "kept-thread" }), status: "ready", model: null, runtimeMode: "full-access", lastTurnAt: null };
  const kept = `![Host](/tmp/kept.png) ![Inside](${rootPath}/charts/kept.png)`;
  const reply = async (label: string, machines, text: string) => {
    await act(async () => { useApp.setState({ machines }); });
    await render(h(RoomReplyMarkdown, { key: label, roomId: "room-kept", member, bots: [] }, text));
    await act(async () => { await flush(); });
  };
  const source = (alt: string) => buttonByLabel(`Open image: ${alt}`)?.querySelector("img").getAttribute("src");
  const direct = [{ environmentId: "fixture-remote", route: "direct" }];
  await reply("seen", direct, kept);
  assert.equal(signed.length, 2, "both were signed and kept while the machine was paired directly");

  // A fresh page: the bytes are on this device, the object URLs are not.
  for (const [label, machines] of [
    ["not loaded", null], ["not listed", []], ["none", [{ environmentId: "fixture-remote", route: "none" }]], ["linked", [{ environmentId: "fixture-remote", route: "linked" }]],
  ] as const) {
    resetAssetCopies();
    await reply(label, machines, `${kept} ![New](/tmp/never-seen.png) ![Clip](/tmp/clip.mp4)`);
    for (const alt of ["Host", "Inside"]) assert.match(source(alt) ?? "", /^blob:/, `${label}: ${alt} draws from this device`);
    for (const alt of ["New", "Clip"]) assert.ok([...host.querySelectorAll("span")].some((span) => span.textContent === alt), `${label}: ${alt} was never kept, so it is its alt text`);
    assert.equal(host.querySelectorAll('[role="status"], video').length, 0, `${label}: nothing loads or offers a retry`);
    assert.equal(signed.length + signings().length, 2, `${label}: zero signing calls`);
  }

  // The viewer opens the kept copy, and its original can't be had until the machine signs again.
  await click(buttonByLabel("Open image: Host"));
  assert.match(viewer().querySelector("img").getAttribute("src"), /^blob:/);
  await click(buttonByLabel("Download"));
  assert.match(viewer().querySelector(".image-viewer-caption").textContent, /Couldn't get the original/);
  assert.deepEqual(downloads, []);
  assert.equal(signed.length + signings().length, 2, "the viewer signs nothing either");

  // Paired directly again, with the room and its viewer still open.
  const opened = viewer().querySelector("img");
  await act(async () => { useApp.setState({ machines: direct }); await flush(); });
  assert.deepEqual(signed.slice(2).map((resource) => resource.path).sort(), ["/tmp/clip.mp4", "/tmp/kept.png", "/tmp/never-seen.png"], "what was missing is signed, and the open picture afresh");
  assert.ok(signed.every((resource) => resource.threadId === "kept-thread"));
  for (const alt of ["Host", "Inside", "New"]) assert.match(source(alt) ?? "", /^blob:/, alt);
  assert.ok(host.querySelector("video"));
  assert.equal(viewer().querySelector("img").getAttribute("src"), "/t3/environments/fixture-remote/api/assets/remote");
  assert.ok(viewer().querySelector("img") === opened, "in place, with no loading note between");
  await click(buttonByLabel("Download"));
  assert.equal(downloads.length, 1);
  assert.equal(signings().length, 0, "never this machine");

  // Kept bytes that no longer decode are its alt text, not a retry that can't pass.
  await reply("broken", null, kept);
  await act(async () => { buttonByLabel("Open image: Inside").querySelector("img").dispatchEvent(new window.Event("error")); await flush(); });
  assert.equal(source("Inside"), undefined);
  assert.ok(!buttonByText("Retry"));
  assert.match(source("Host") ?? "", /^blob:/);
});

/** Holds the next answers of a boundary until `release` lets them through. */
const gate = () => { let release; const open = new Promise<void>((resolve) => { release = resolve; }); return { open, release: () => act(async () => { release(); await flush(); }) }; };
const busy = () => new Response("Busy", { status: 503 });

test("inline media signs nothing when its machine stops signing during the snapshot lookup, on load or Retry", async () => {
  for (const [file, player] of [["charts/late.png", false], ["clips/late.mp4", true]] as const) {
    calls = [];
    const show = (canSign: boolean) => render(h("div", { key: file }, message(`![Late](${rootPath}/${file})`, { itemId: "reply-1", canSign })));
    const isAlt = () => [...host.querySelectorAll("span")].some((span) => span.textContent === "Late") && !host.querySelector('[role="status"]');
    let lookup = gate();
    snapshotResponse = () => lookup.open.then(busy);
    await show(true);
    await show(false);
    await lookup.release();
    assert.equal(signings().length, 0, `${file}: zero signing calls on load`);
    assert.ok(isAlt(), `${file}: its alt text`);

    // The machine signs again but the file fails; its Retry is caught by the same change.
    rpc = async () => { throw new T3RpcError("connection lost"); };
    await show(true);
    assert.equal(signings().length, 1, file);
    lookup = gate();
    await click(buttonByText("Retry"));
    await show(false);
    await lookup.release();
    assert.equal(signings().length, 1, `${file}: zero signing calls on Retry`);
    assert.ok(isAlt(), file);

    // Back for good: it draws, and stays on screen when the machine stops signing after that.
    rpc = async () => ({ relativeUrl: "/assets/late" });
    await show(true);
    const source = () => host.querySelector(player ? "video" : "img")?.getAttribute("src");
    assert.equal(source(), "/t3/assets/late");
    await show(false);
    assert.equal(source(), "/t3/assets/late", `${file}: what is on screen stays`);
    assert.equal(signings().length, 2, file);

    // Removed from the page during the lookup: nobody is left to sign for.
    lookup = gate();
    await render(null);
    await show(true);
    await render(null);
    await lookup.release();
    assert.equal(signings().length, 2, `${file}: zero signing calls once gone`);
  }
});

test("an inline picture signed too late is never fetched, on load, Retry or once gone", async () => {
  const signedFetches = () => fetches.filter(({ url }) => url !== "/api/file-snapshots").map(({ url }) => url);
  for (const [label, source, scope] of [["workspace", `${rootPath}/charts/late.png`, { itemId: "reply-1" }], ["host", "/tmp/late.png", {}]] as const) {
    calls = []; fetches = [];
    const show = (canSign: boolean) => render(h("div", { key: label }, message(`![Late](${source})`, { ...scope, canSign })));
    const isAlt = () => [...host.querySelectorAll("span")].some((span) => span.textContent === "Late") && !host.querySelector('[role="status"]');
    const holdSigning = () => { const held = gate(); rpc = async () => { await held.open; return { relativeUrl: "/assets/late" }; }; return held; };

    let signing = holdSigning();
    await show(true);
    assert.equal(signings().length, 1, `${label}: signing began on load`);
    await show(false);
    await signing.release();
    assert.deepEqual(signedFetches(), [], `${label}: zero fetches on load`);
    assert.ok(isAlt(), `${label}: its alt text, not an error`);

    rpc = async () => { throw new T3RpcError("connection lost"); };
    await show(true);
    signing = holdSigning();
    await click(buttonByText("Retry"));
    assert.equal(signings().length, 3, `${label}: signing began on Retry`);
    await show(false);
    await signing.release();
    assert.deepEqual(signedFetches(), [], `${label}: zero fetches on Retry`);
    assert.ok(isAlt(), `${label}: its alt text after Retry`);

    // Replaced by a newer load while signing: only the newer one fetches.
    signing = holdSigning();
    await show(true);
    await show(false);
    rpc = async () => ({ relativeUrl: "/assets/new" });
    await show(true);
    await signing.release();
    assert.deepEqual(signedFetches(), ["/t3/assets/new"], `${label}: the replaced load fetches nothing`);
    assert.equal(host.querySelector("img").getAttribute("src"), "/t3/assets/new");

    fetches = [];
    await render(null);
    signing = holdSigning();
    await show(true);
    assert.equal(signings().length, 6, `${label}: signing began before it went`);
    await render(null);
    await signing.release();
    assert.deepEqual(signedFetches(), [], `${label}: zero fetches once gone`);
  }
});

test("Open original closes its blank tab at once when nobody waits for a stalled lookup any more", async () => {
  const show = (canSign: boolean) => render(message(`![Late](${rootPath}/charts/late.png) ![Next](/tmp/next.png)`, { itemId: "reply-1", canSign }));
  let tabs = [];
  let blocked = false;
  mock.method(window, "open", (url) => {
    const tab = { url, opener: window, location: { href: "" }, closed: false, close() { this.closed = true; } };
    tabs.push(tab);
    return blocked ? null : tab;
  });
  const state = () => tabs.map((tab) => [tab.closed, tab.location.href]);
  const saved = () => new Response(JSON.stringify({ snapshot: { id: "s", name: "late.png", size: 1, mimeType: "image/png", sha256: "0", url: "/api/file-snapshots/s" } }), { status: 200 });
  const ways = {
    "closing the viewer": () => click(buttonByLabel("Close")),
    "leaving the page": () => render(null),
    "the next picture": () => click(buttonByLabel("Next image")),
    "the machine ceasing to sign": () => show(false),
  };
  for (const during of ["lookup", "signing"]) for (const [way, leave] of Object.entries(ways)) for (blocked of [false, true]) {
    const label = `${way} during ${during}${blocked ? ", tab blocked" : ""}`;
    tabs = []; resetFileSnapshots();
    snapshotResponse = busy;
    rpc = async () => ({ relativeUrl: "/assets/late" });
    await render(null);
    await show(true);
    await click(buttonByLabel("Open image: Late"));
    const held = gate();
    if (during === "lookup") snapshotResponse = () => held.open.then(saved);
    else rpc = async () => { await held.open; return { relativeUrl: "/assets/late" }; };
    await click(buttonByLabel("Open original"));
    assert.deepEqual(state(), [[false, ""]], `${label}: a blank tab waits`);

    await leave();
    // The lookup is still stalled here.
    if (!blocked) assert.deepEqual(state(), [[true, ""]], `${label}: closed at once`);
    const caption = viewer()?.querySelector(".image-viewer-caption").textContent;
    if (way === "the machine ceasing to sign") assert.match(caption, /Couldn't get the original/, label);
    if (way === "the next picture") assert.equal(caption, "Next", label);

    // Even a good answer opens nothing by then.
    await held.release();
    assert.deepEqual(state(), [[!blocked, ""]], `${label}: nothing opens later`);
    assert.equal(viewer()?.querySelector(".image-viewer-caption").textContent, caption, label);
  }

  // A tab that got its picture is the user's: closing the viewer leaves it open.
  tabs = []; blocked = false;
  rpc = async () => ({ relativeUrl: "/assets/late" });
  snapshotResponse = busy;
  await render(null);
  await show(true);
  await click(buttonByLabel("Open image: Late"));
  await click(buttonByLabel("Open original"));
  await render(null);
  assert.deepEqual(state(), [[false, "/t3/assets/late"]]);
});

test("the viewer signs and downloads nothing when its machine stops signing during a lookup", async () => {
  const show = (canSign: boolean) => render(message(`![Late](${rootPath}/charts/late.png) ![Next](/tmp/next.png)`, { itemId: "reply-1", canSign }));
  const tabs = [];
  mock.method(window, "open", () => { const tab = { opener: window, location: { href: "" }, closed: false, close() { this.closed = true; } }; tabs.push(tab); return tab; });
  const caption = () => viewer().querySelector(".image-viewer-caption").textContent;
  snapshotResponse = busy;
  await show(true);
  assert.equal(signings().length, 2, "both thumbnails");

  // Opening it, and its Retry.
  let lookup = gate();
  snapshotResponse = () => lookup.open.then(busy);
  await click(buttonByLabel("Open image: Late"));
  await show(false);
  await lookup.release();
  assert.equal(signings().length, 2, "zero signing calls on open");
  assert.match(viewer().querySelector('[role="alert"]').textContent, /Couldn't open this image/);
  rpc = async () => { throw new T3RpcError("connection lost"); };
  snapshotResponse = busy;
  await show(true);
  let signed = signings().length;
  lookup = gate();
  snapshotResponse = () => lookup.open.then(busy);
  await act(async () => { viewer().querySelector<HTMLElement>(".image-viewer-retry").click(); await flush(); });
  await show(false);
  await lookup.release();
  assert.equal(signings().length, signed, "zero signing calls on Retry");

  // With the picture on screen: Download and Open original, during the snapshot lookup and during the signing itself.
  rpc = async () => ({ relativeUrl: "/assets/late" });
  snapshotResponse = busy;
  for (const label of ["Download", "Open original"]) for (const during of ["lookup", "signing"]) {
    await show(true);
    signed = signings().length;
    const held = gate();
    if (during === "lookup") snapshotResponse = () => held.open.then(busy);
    else rpc = async () => { await held.open; return { relativeUrl: "/assets/late" }; };
    await click(buttonByLabel(label));
    await show(false);
    await held.release();
    assert.equal(signings().length - signed, during === "lookup" ? 0 : 1, `${label} during ${during}`);
    assert.deepEqual(downloads, [], `${label} during ${during}: nothing downloads`);
    assert.match(caption(), /Couldn't get the original/);
    assert.equal(viewer().querySelector("img").getAttribute("src"), "/t3/assets/late", "the picture stays on screen");
    snapshotResponse = busy;
    rpc = async () => ({ relativeUrl: "/assets/late" });
  }
  assert.deepEqual(tabs.map((tab) => [tab.closed, tab.location.href]), [[true, ""], [true, ""]], "the tabs opened for it close empty");

  // A failure that lands after moving on isn't the next picture's caption.
  await show(true);
  lookup = gate();
  snapshotResponse = () => lookup.open.then(busy);
  await click(buttonByLabel("Download"));
  await click(buttonByLabel("Next image"));
  await show(false);
  await lookup.release();
  assert.equal(caption(), "Next");

  // Closed during the lookup: a machine nobody watches any more is asked for nothing.
  await show(true);
  await click(buttonByLabel("Previous image"));
  signed = signings().length;
  lookup = gate();
  await click(buttonByLabel("Download"));
  await render(null);
  await lookup.release();
  assert.equal(signings().length, signed, "zero signing calls once closed");
  assert.deepEqual(downloads, []);
});

test("a picture, video or sound says it is loading, failed, refused, gone or unplayable in the app's language", async () => {
  const kinds = [["image", "a.png"], ["video", "b.mp4"], ["audio", "c.mp3"]];
  const text = kinds.map(([, file]) => `![](library/${file})`).join("\n\n");
  const hostText = kinds.map(([, file]) => `![](/tmp/${file})`).join("\n\n");
  const english = await loadLocaleCatalog("en");
  for (const locale of SUPPORTED_LOCALES) {
    const catalog = await loadLocaleCatalog(locale);
    const shows = async (
      state: string,
      body: string,
      scope = {},
      params = (value: string, _file: string, _kind: string) => value,
      keyFor = (kind: string) => `chat.media.${kind}.${state}`,
    ) => {
      await render(h(I18nProvider, { key: `${locale}-${state}`, initialLocale: locale, persist: false, syncDocument: false }, message(body, scope)));
      await act(async () => { await flush(); });
      assert.deepEqual([...host.querySelectorAll('[role="status"]')].map((status) => status.textContent), kinds.map(([kind, file]) => params(catalog[keyFor(kind)], file, kind)), `${locale} ${state}`);
      if (locale !== "en") for (const [kind] of kinds) assert.notEqual(catalog[keyFor(kind)], english[keyFor(kind)], `${locale} ${kind} ${state} is translated`);
    };
    rpc = () => new Promise(() => {});
    await shows("loading", hostText);
    rpc = async () => { throw new T3RpcError("connection lost"); };
    await shows("loadError", hostText, {}, (value) => `${value} ${catalog["common.retry"]}`);
    rpc = async () => { throw notFound(); };
    await shows("unavailable", hostText, {}, (value, file) => value.replace("{name}", file));
    snapshotResponse = () => new Response("{}", { status: 410 });
    await shows(
      "snapshotUnavailable",
      text,
      { itemId: "reply-1" },
      (value, file, kind) => (kind === "image" ? `${file}${value}` : value),
      (kind) => (kind === "image" ? "chat.media.image.savedUnavailable" : `chat.media.${kind}.snapshotUnavailable`),
    );
    for (const [kind, file] of kinds.slice(1)) {
      rpc = async () => ({ relativeUrl: "/assets/signed" });
      await render(h(I18nProvider, { key: `${locale}-${kind}-unsupported`, initialLocale: locale, persist: false, syncDocument: false }, message(`![](/tmp/${file})`)));
      await playerFails(3, serves(`${kind}/mp4`));
      await playerFails(3, serves(`${kind}/mp4`));
      const key = `chat.media.${kind}.unsupported`;
      assert.equal(host.querySelector('[role="status"]').textContent, catalog[key].replace("{name}", file), `${locale} ${kind}`);
      if (locale !== "en") assert.notEqual(catalog[key], english[key], `${locale} ${kind} is translated`);
    }
  }
});
