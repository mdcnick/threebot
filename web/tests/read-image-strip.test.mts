import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// Issue #586: the pictures a Bot reads with `read_file` show in its chat while "Show tool activity" is off,
// and no other tool call does. The real Chat, tool view, gallery and image viewer run in React DOM; T3's
// signing RPC, the browser's downloads and the intersection observer are the boundaries.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "https://bot.example/chat", settings: { navigation: { disableChildFrameNavigation: true }, enableImageFileLoading: false } }));
for (const key of ["window", "document", "navigator", "history", "location", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "PointerEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
/** Whether what is observed counts as on screen; `scrollIntoRange` brings waiting elements there. */
let onScreen = true;
const waiting = new Set<() => void>();
globalThis.IntersectionObserver = class {
  notify; report;
  constructor(notify) { this.notify = notify; }
  observe(target) { this.report = () => this.notify([{ target, isIntersecting: true }]); if (onScreen) queueMicrotask(this.report); else waiting.add(this.report); }
  unobserve() {}
  disconnect() { waiting.delete(this.report); }
} as unknown as typeof IntersectionObserver;

const src = (path: string) => JSON.stringify(fileURLToPath(new URL(`../src/${path}`, import.meta.url)));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "read-image-strip-test",
    resolveId: (id) => id.endsWith("virtual:read-images") ? "\0read-images" : undefined,
    load: (id) => id === "\0read-images" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { Chat } from ${src("components/Chat.tsx")};
      export { RoomView } from ${src("components/RoomView.tsx")};
      export { buildEntries } from ${src("lib/transcript.ts")};
      export { resetAssetCopies } from ${src("lib/assetCopies.ts")};
      export { useApp } from ${src("store.ts")};
      export { I18nProvider, SUPPORTED_LOCALES, loadLocaleCatalog } from ${src("i18n/index.tsx")};
      export { t3, T3Client, T3RpcError, environmentT3, threadKey } from ${src("lib/t3.ts")};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:read-images", write: false },
});
const directory = await mkdtemp(join(tmpdir(), "bot-read-images-"));
const file = join(directory, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, Chat, RoomView, buildEntries, resetAssetCopies, useApp, I18nProvider, SUPPORTED_LOCALES, loadLocaleCatalog, t3, T3Client, T3RpcError, environmentT3, threadKey } = await import(pathToFileURL(file).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true, force: true, maxRetries: 5 }); });

const AT = "2026-12-10T10:00:00.000Z";
const ROOT = "/home/me/bots/alpha";
const bot = {
  slug: "alpha", name: "Alpha", label: "", shape: "blob", color: "teal", workspaceRoot: ROOT, projectId: "project", mainThreadId: "main",
  section: null, pinned: false, hidden: false, primary: true, notifications: true, createdAt: AT,
};
let root, host: HTMLElement, signed: { machine: string; resource: Record<string, unknown> }[], fetched: string[], answer: (resource: Record<string, unknown>) => Promise<unknown>, ordinal = 0;

const item = (type: string, id: string, extra: Record<string, unknown> = {}) => ({ id, threadId: "main", runId: "run-1", ordinal: ++ordinal, status: "completed", title: null, type, startedAt: AT, completedAt: AT, updatedAt: AT, parentItemId: null, ...extra });
const user = (id = "ask", extra: Record<string, unknown> = {}) => item("user_message", id, { messageId: id, text: "Look at these", attachments: [], ...extra });
const says = (text: string, id = "reply", extra: Record<string, unknown> = {}) => item("assistant_message", id, { text, attachments: [], ...extra });
const read = (path: string, extra: Record<string, unknown> = {}) => item("dynamic_tool", `read-${path}-${ordinal}`, { toolName: "read_file", input: { path }, ...extra });
/** T3's item for an agent's own `Read`: it names the file it viewed. */
const viewed = (path: string) => read(path, { toolName: "Read", input: { file_path: path }, viewedImagePath: path, output: { content: [{ type: "image", mimeType: "image/png" }] } });
/** One of each call a chat hides. */
const noise = () => [
  item("command_execution", `cmd-${ordinal}`, { input: "git status", output: "clean" }),
  item("file_search", `find-${ordinal}`, { query: "shots", output: "found" }),
  item("web_search", `web-${ordinal}`, { query: "png" }),
  item("file_change", `edit-${ordinal}`, { fileName: `${ROOT}/src/a.ts`, diffStr: "+a" }),
  read(`${ROOT}/README.md`),
];
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 2)); };
const settle = () => act(flush);
const setUp = (items: Record<string, unknown>[], { on = false, threadId = "main", owner = bot as Record<string, unknown>, ...state }: Record<string, any> = {}) => useApp.setState({
  bots: { alpha: owner }, historicalBots: {}, machines: null, tasks: [], providers: [], offline: false, settings: { showToolActivity: on, accent: "bot", rules: {}, beta: {} },
  threads: { [threadId]: { id: threadId, projectId: "project", title: "Main", status: "completed", lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId }, createdAt: AT, updatedAt: AT } },
  threadData: { [threadId]: { loaded: true, items: Object.fromEntries(items.map((entry) => [entry.id, entry])), subagents: {}, runs: {}, requests: {} } }, ...state,
});
const open = async (items: Record<string, unknown>[], options: Record<string, any> = {}) => {
  await act(async () => { setUp(items, options); root.render(h(Chat, { bot: options.owner ?? bot, threadId: options.threadId ?? "main" })); await flush(); });
};
const tiles = () => [...host.querySelectorAll<HTMLButtonElement>("[data-read-image]")];
const labels = () => tiles().map((tile) => tile.getAttribute("aria-label"));
const paths = () => signed.map(({ resource }) => resource.path);
const click = (element: HTMLElement | undefined | null) => act(async () => { assert.ok(element, "the control exists"); element.click(); await flush(); });
const eight = (folder: string) => Array.from({ length: 8 }, (_, index) => `${folder}/shot-${index + 1}.png`);
const missing = () => new T3RpcError("Media file was not found.", { _tag: "Fail", error: { _tag: "AssetWorkspaceAssetNotFoundError" } });

beforeEach(() => {
  signed = []; fetched = []; ordinal = 0; onScreen = true; waiting.clear(); resetAssetCopies();
  answer = async () => ({ relativeUrl: `/assets/signed-${signed.length}` });
  const call = (machine: string) => async (tag: string, payload) => {
    if (tag !== "assets.createUrl") return {};
    signed.push({ machine, resource: payload.resource });
    return answer(payload.resource);
  };
  mock.method(t3, "call", call("local"));
  mock.method(t3, "stream", () => ({ cancel() {}, done: new Promise(() => {}), live: () => true }));
  mock.method(T3Client.prototype, "connect", () => {});
  const remote = environmentT3("other-machine");
  mock.method(remote, "call", call("other-machine"));
  mock.method(remote, "stream", () => ({ cancel() {}, done: new Promise(() => {}), live: () => true }));
  mock.method(globalThis, "fetch", async (url) => {
    if (!String(url).startsWith("/t3/")) return Response.json({});
    fetched.push(String(url));
    return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "content-type": "image/png" } });
  });
  history.replaceState({ view: "chat" }, "", "/chat");
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); await flush(); document.body.replaceChildren(); mock.restoreAll(); });

test("tool activity off: pictures read inside, outside and under `~/` show, and no other tool call does", async () => {
  await open([user(), ...noise(), read(`${ROOT}/charts/in.png`), ...noise(), viewed("/srv/other-repo/out.png"), read("~/shots/home.webp"), ...noise(), says("Done.")]);
  assert.deepEqual(labels(), ["Open image: in.png", "Open image: out.png", "Open image: home.webp"]);
  assert.deepEqual(signed.map(({ machine, resource }) => [machine, resource._tag, resource.path]), [
    ["local", "workspace-file", "charts/in.png"], ["local", "media-file", "/srv/other-repo/out.png"], ["local", "media-file", "~/shots/home.webp"],
  ]);
  assert.deepEqual(tiles().map((tile) => tile.querySelector("img")?.src.slice(0, 5)), ["blob:", "blob:", "blob:"]);
  assert.equal(new Set(tiles().map((tile) => tile.parentElement)).size, 1, "one strip: the hidden calls between the reads don't split it");
  assert.equal(host.querySelectorAll(".tool-call-group, [data-tool-group-pending]").length, 0);
  assert.doesNotMatch(host.textContent, /git status|README|a\.ts|Searched|Read /);
  assert.ok(tiles()[0].compareDocumentPosition(host.querySelector('[data-chat-entry="reply"]')) & Node.DOCUMENT_POSITION_FOLLOWING, "above the reply that follows them");
});

test("eight pictures fold into one row; the last tile shows the rest", async () => {
  await open([user(), ...eight("/srv/app/shots").map((path) => read(path)), says("All eight look right.")]);
  assert.deepEqual(labels(), ["Open image: shot-1.png", "Open image: shot-2.png", "Open image: shot-3.png", "Show 4 more images"]);
  assert.equal(tiles()[3].textContent, "+4");
  assert.equal(signed.length, 4, "the folded pictures are not signed yet");
  const last = tiles()[3];
  await click(last);
  assert.deepEqual(labels(), eight("").map((path) => `Open image: ${path.slice(1)}`));
  assert.equal(tiles()[3], last, "the tile in focus stays put");
  assert.equal(signed.length, 8);
  assert.equal(document.querySelectorAll(".image-viewer").length, 0, "unfolding opens no picture");
});

test("a workspace picture whose name hides or reorders text shows no tile and signs nothing", async () => {
  const spoofed = [`a.png\u202e.png`, `charts/a.png\u202e.png`, `${ROOT}/a.png\u202e.png`, `file://${ROOT}/a.png%E2%80%AE.png`, `a\u200b.png`, `${ROOT}/a\u2066.png`];
  await open([user(), ...spoofed.map((path) => read(path)), says("Done.")]);
  assert.deepEqual(labels(), []);
  assert.deepEqual([signed, fetched], [[], []]);
});

test("a tile opens the image viewer, which steps through the strip and signs the original afresh", async () => {
  await open([user(), read("/srv/a.png"), read(`${ROOT}/b.png`), says("Done.")]);
  await click(tiles()[0]);
  const viewer = () => document.querySelector<HTMLElement>(".image-viewer");
  assert.ok(viewer(), "the viewer opens");
  assert.equal(viewer().querySelector("img").getAttribute("alt"), "a.png");
  assert.deepEqual(signed.at(-1).resource, { _tag: "media-file", threadId: "main", path: "/srv/a.png" });
  await act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight" })); await flush(); });
  assert.equal(viewer().querySelector("img").getAttribute("alt"), "b.png");
  assert.deepEqual(signed.at(-1).resource, { _tag: "workspace-file", threadId: "main", path: "b.png" });
  assert.ok([...viewer().querySelectorAll("button")].some((button) => button.getAttribute("aria-label") === "Download"));
  await click(viewer().querySelector<HTMLElement>("[data-viewer-close]"));
  assert.equal(viewer(), null);
});

test("tool activity on: the pictures stay in their rows, and turning it off or on swaps the two", async () => {
  const items = [user(), ...noise(), ...eight("/srv/app").map((path) => read(path)), says("Done.")];
  await open(items, { on: true });
  await settle();
  assert.equal(host.querySelectorAll(".tool-call-group").length, 1);
  assert.equal(tiles().length, 0);
  assert.equal(signed.length, 0, "a closed row signs nothing");
  await act(async () => { useApp.setState({ settings: { ...useApp.getState().settings, showToolActivity: false } }); await flush(); });
  assert.equal(host.querySelectorAll(".tool-call-group").length, 0);
  assert.equal(tiles().length, 4);
  await act(async () => { useApp.setState({ settings: { ...useApp.getState().settings, showToolActivity: true } }); await flush(); });
  assert.equal(host.querySelectorAll(".tool-call-group").length, 1);
  assert.equal(tiles().length, 0);
});

test("nothing shows before the settings load, so a chat with tool activity on doesn't flash them", async () => {
  await open([user(), read("/srv/a.png"), says("Done.")], { settings: null });
  assert.equal(tiles().length, 0);
  assert.equal(signed.length, 0);
});

test("a picture the reply embeds is not repeated in the strip", async () => {
  await open([user(), read("/srv/a.png"), read(`${ROOT}/charts/b.png`), read("/srv/c.png"), says("Here:\n\n![A](/srv/a.png)\n\n![B](charts/b.png)")]);
  assert.deepEqual(labels(), ["Open image: c.png"]);
  assert.equal(host.querySelectorAll(".chat-inline-image img").length, 2);
  assert.deepEqual(paths().sort(), ["/srv/a.png", "/srv/c.png", "charts/b.png"], "each picture is asked for once");
});

test("a picture still being written in the reply leaves its thumbnail and an open viewer alone", async () => {
  const start = [user(), read("/srv/a.png")];
  const reply = says("Here:", "reply", { status: "running", streaming: true });
  await open([...start, reply]);
  await click(tiles()[0]);
  const viewer = document.querySelector(".image-viewer");
  assert.ok(viewer, "the viewer opens");
  const write = (text: string, extra: Record<string, unknown> = {}) => act(async () => { setUp([...start, { ...reply, text, ...extra }]); await flush(); });
  for (const text of ["![", "![The chart", "![The chart]", "![The chart](", "![The chart](/srv/a.png", "![The [new] chart](/srv/a.png", "![The chart](</srv/a.png>", '![The chart](/srv/a.png "Tit', '![The chart](/srv/a.png "Title"', "[![The chart](/srv/a.png", "Write `![The chart](/srv/a.png)"]) {
    await write(`Here:\n\n${text}`);
    assert.deepEqual(labels(), ["Open image: a.png"], text);
    assert.equal(document.querySelector(".image-viewer"), viewer, `the viewer stays open: ${text}`);
  }
  await write("Here:\n\n![The chart](/srv/a.png)", { status: "completed", streaming: false });
  assert.equal(tiles().length, 0, "the reply draws it now");
  assert.equal(host.querySelectorAll(".chat-inline-image img").length, 1);
});

test("a picture inside any code span leaves its thumbnail and an open viewer alone, while it is written and after", async () => {
  const start = [user(), read("/srv/a.png")];
  const reply = says("Use:", "reply", { status: "running", streaming: true });
  const drawn = () => host.querySelectorAll(".chat-inline-image img").length;
  for (const code of ["``![a](/srv/a.png)``", "``x ` ![a](/srv/a.png)``", "`foo\n![a](/srv/a.png)`", "``foo\n![a](/srv/a.png) ` bar\n``", "- `foo\n  ![a](/srv/a.png)`", "> `foo\n> ![a](/srv/a.png)`", "- `foo\n  2. ![a](/srv/a.png) [a](library/a.pdf)`", "- ```md\n  ![a](/srv/a.png)\n  ```", "> ```md\n> ![a](/srv/a.png)\n> ```", "`` `![a](/srv/a.png)` ``"]) {
    await open([...start, reply]);
    await click(tiles()[0]);
    const viewer = document.querySelector(".image-viewer");
    assert.ok(viewer, "the viewer opens");
    for (let end = code.indexOf("![a]"); end <= code.length; end++) {
      const written = code.slice(0, end);
      await act(async () => { setUp([...start, { ...reply, text: `Use:\n\n${written}` }]); await flush(); });
      assert.deepEqual(labels(), ["Open image: a.png"], JSON.stringify(written));
      assert.equal(document.querySelector(".image-viewer"), viewer, `the viewer stays open: ${JSON.stringify(written)}`);
      assert.equal(host.querySelectorAll("[data-glyph]").length, 0, `no file card: ${JSON.stringify(written)}`);
    }
    await act(async () => { setUp([...start, { ...reply, text: `Use:\n\n${code}`, status: "completed", streaming: false }]); await flush(); });
    assert.equal(drawn(), 0, `Markdown draws code: ${JSON.stringify(code)}`);
    assert.equal(host.querySelectorAll("[data-glyph]").length, 0, `no file card: ${JSON.stringify(code)}`);
    assert.deepEqual(labels(), ["Open image: a.png"], JSON.stringify(code));
    assert.equal(document.querySelector(".image-viewer"), viewer);
    await click(viewer.querySelector<HTMLElement>("[data-viewer-close]"));
  }
});

test("the thumbnail goes exactly when Markdown draws the picture, whatever backticks surround it", async () => {
  const picture = "![a](/srv/a.png)";
  for (const [text, draws] of [
    // A run closes only on one of its own length, and never past its block.
    [`\`\`x\` ${picture}`, true], [`\`x\`\` ${picture} \`\`\``, true], [`\`\`\`x\`\`\` ${picture}`, true], [`\`\`\`x\`\`\`\n${picture}`, true], [`\`one\` ${picture} \`two\``, true], [`\`one ${picture} two\``, false],
    [`\\\`x ${picture} \``, true], [`\\\\\`x ${picture} \``, false], [`\`x\\\` ${picture}`, true], [`\\\`\`x ${picture}\``, false],
    [`\`x\n\n${picture}\``, true], [`- \`x\n- ${picture}\``, true], [`1. \`x\n2. ${picture}\``, true], [`x \`y\n2. ${picture}\``, false],
    // Inside an item's paragraph, a number other than 1 is only its text.
    [`- \`x\n  2. ${picture} [a](library/a.pdf)\``, false], [`1. \`x\n   2. ${picture}\``, false], [`- \`x\n  1. ${picture} [a](library/a.pdf)\``, true], [`- \`x\n  - ${picture}\``, true], [`- \`x\n2. ${picture}\``, true],
    [`# \`x\n${picture}\``, true], [`\`x\n# ${picture}\``, true], [`\`x\n---\n${picture}\``, true], [`\`x\n> ${picture}\``, true],
    [`| \`x | ${picture} |\n| --- | --- |\n| y\` | z |`, true], [`| x |\n| --- |\n| \`${picture}\` |`, false],
    [`~~~\n${picture}\n~~~`, false], [`\`\`\`\`\n\`\`\`\n${picture}\n\`\`\`\`\n`, false], [`\`\`\`\nx\n\`\`\`\n${picture}`, true], [`> \`\`\`\n> x\n\n${picture}`, true], [`1. \`\`\`\n   x\n   \`\`\`\n2. ${picture}`, true],
  ] as const) {
    await open([user(), read("/srv/a.png"), says(text)]);
    assert.equal(host.querySelectorAll(".chat-inline-image img").length, draws ? 1 : 0, `Markdown: ${JSON.stringify(text)}`);
    assert.equal(tiles().length, draws ? 0 : 1, `the strip: ${JSON.stringify(text)}`);
    if (text.includes("a.pdf")) assert.equal(host.querySelectorAll('[data-glyph="pdf"]').length, draws ? 1 : 0, `the file card: ${JSON.stringify(text)}`);
  }
});

test("alt text with nested brackets shows the picture once", async () => {
  for (const alt of ["a [b [c]] d", "[[[deep]]]", "one \\] two", "see [1] and [2 [3]]"]) {
    await open([user(), read("/srv/a.png"), says(`![${alt}](/srv/a.png)`)]);
    assert.equal(host.querySelectorAll(".chat-inline-image img").length, 1, `the reply draws ${alt}`);
    assert.equal(tiles().length, 0, alt);
  }
});

const strips = (items: Record<string, unknown>[], workspaceRoot = ROOT) => buildEntries(items, { bot: { ...bot, workspaceRoot }, botsByThread: new Map(), tasks: [], requests: {}, readImages: true }).filter((entry) => entry.kind === "read-images");
const names = (items: Record<string, unknown>[], workspaceRoot?: string) => strips(items, workspaceRoot).flatMap((entry) => entry.images.map((image) => image.path ?? `output:${image.itemId}`));

test("every spelling of one file counts as that file", () => {
  const windows = "C:\\Users\\me\\bots\\alpha";
  for (const [path, markdown, workspaceRoot] of [
    ["/srv/my shot.png", "![x](/srv/my%20shot.png)"], ["/srv/my shot.png", "![x](</srv/my shot.png>)"], ["/srv/a.png", "![x](file:///srv/a.png)"], ["/srv/a.png", '![x](/srv/./b/../a.png "Title")'],
    ["/srv/a (1).png", "![x](</srv/a (1).png>)"], ["/srv/a(1).png", "![x](/srv/a(1).png)"], ["/srv/a_1.png", "![x](/srv/a\\_1.png)"], ["/srv/a.png", "![see [1]](/srv/a.png)"], ["/srv/a.png", "[![x](/srv/a.png)](https://example.com)"],
    ["/srv/a.png", "![a [b [c]] d](/srv/a.png)"], ["/srv/a.png", "![a \\] b](/srv/a.png)"], ["/srv/a.png", "![x]( /srv/a.png 'It\\'s' )"], ["/srv/a.png", "![x](/srv/a.png (Title))"], ["/srv/a((1)).png", "![x](/srv/a((1)).png)"], ["/srv/a.png", "![one](/srv/b.png) ![two](/srv/a.png)"],
    [`${ROOT}/charts/a.png`, "![x](charts/a.png)"], ["charts/a.png", `![x](${ROOT}/charts/a.png)`], ["./charts/a.png", "[The chart](charts/a.png)"],
    ["~/a.png", "![x](/home/me/a.png)"], ["/home/me/a.png", "![x](~/a.png)"], ["~/bots/alpha/a.png", "![x](a.png)"],
    ["C:\\Shots\\A.png", "![x](c:/shots/a.PNG)", windows], ["D:/Shots/a.png", "![x](D:\\Shots\\a.png)", windows], [`${windows}\\Charts\\a.png`, "![x](charts/A.png)", windows], ["~\\a.png", "![x](C:/Users/me/a.png)", windows],
  ]) assert.deepEqual(names([read(path), says(markdown)], workspaceRoot), [], `${path} in ${markdown}`);
  for (const [path, markdown, workspaceRoot] of [
    ["/srv/a.png", "![x](/srv/b/a.png)"], ["/srv/a.png", "![x](/srv/A.png)"], ["/srv/a.png", "![x](https://example.com/srv/a.png)"], ["~/a.png", "![x](/home/other/a.png)"], ["~/a.png", "![x](/srv/a.png)"],
    // Not drawn by the message: code, a link to a file outside the workspace, plain prose.
    ["/srv/a.png", "`![x](/srv/a.png)`"], ["/srv/a.png", "```md\n![x](/srv/a.png)\n```"], ["/srv/a.png", "[a](/srv/a.png)"], ["/srv/a.png", "See /srv/a.png."],
    // Not an image to Markdown: unfinished, unbalanced, escaped, only another image's alt text, or a link's address.
    ["/srv/a.png", "![x](/srv/a.png"], ["/srv/a.png", '![x](/srv/a.png "Title)'], ["/srv/a.png", "![x](/srv/a.png Title)"], ["/srv/a.png", "![x](</srv/a.png)"], ["/srv/a.png", "![x\n\ny](/srv/a.png)"], ["/srv/a.png", "![x [y](/srv/a.png)"],
    ["/srv/a.png", "\\![x](/srv/a.png)"], ["/srv/a.png", "!\\[x](/srv/a.png)"], ["/srv/a.png", "![![x](/srv/a.png)](/srv/b.png)"], ["/srv/a.png", "[x](![y](/srv/a.png))"],
    ["C:\\Shots\\a.png", "![x](D:/Shots/a.png)", windows],
  ]) assert.equal(names([read(path), says(markdown)], workspaceRoot).length, 1, `${path} beside ${markdown}`);
  assert.deepEqual(names([read("~/a.png")]), ["~/a.png"], "the home folder is only guessed to compare, never signed");
});

test("a viewed picture shows once however its input spells it, and a refused one not at all", () => {
  const view = (viewedImagePath: string, input: Record<string, unknown>) => read("", { toolName: "Read", input, viewedImagePath, output: { content: [{ type: "image", mimeType: "image/png" }] }, outputImages: [{ type: "image" }] });
  for (const input of [{ path: "~/a.png" }, { file_path: "~/a.png" }, { path: "/home/me/b/../a.png" }]) assert.deepEqual(names([view("/home/me/a.png", input)]), ["/home/me/a.png"], JSON.stringify(input));
  // Two calls, one file: the first spelling read is the one signed.
  assert.deepEqual(names([read("/home/me/a.png"), read("~/a.png"), view("/home/me/a.png", { path: "~/a.png" })]), ["/home/me/a.png"]);
  assert.deepEqual(names([read("~/a.png"), read("/home/me/a.png")]), ["~/a.png"]);
  assert.deepEqual(names([view("C:\\Shots\\A.png", { path: "c:/shots/a.png" }), read("c:/shots/a.PNG")], "C:\\Users\\me\\bots\\alpha"), ["C:\\Shots\\A.png"]);
  // Pi keeps the `@` it dropped from the viewed path in the input, which would name a file in the workspace.
  for (const input of [{ path: "@../other/a.png" }, { file_path: "@../other/a.png" }, { path: "charts/a.png" }]) assert.deepEqual(names([view("../other/a.png", input)]), [], JSON.stringify(input));
  assert.deepEqual(names([view("shots/a.png", { path: "@shots/a.png" })]), ["shots/a.png"]);
  assert.deepEqual(names([read("/srv/spinner.apng")]), ["/srv/spinner.apng"]);
});

test("one tile per file and turn; another turn, or a visible message, starts a new strip", () => {
  assert.deepEqual(names([read("/srv/a.png"), viewed("/srv/a.png"), read("/srv/./a.png"), says("Hm."), read("/srv/a.png")]), ["/srv/a.png"]);
  assert.deepEqual(strips([read("/srv/a.png"), says("Next.", "one"), read("/srv/b.png"), read("/srv/c.png")]).map((entry) => entry.images.length), [1, 2]);
  assert.deepEqual(names([read("/srv/a.png"), says("![A](/srv/a.png)", "later", { runId: "run-2" }), read("/srv/a.png", { runId: "run-2" }), read("/srv/a.png", { runId: "run-3" })]), ["/srv/a.png", "/srv/a.png"], "an embed only stands in for its own turn's read");
  // Items without a run belong to the turn their user message began.
  const loose = { runId: null };
  const first = [user("one", loose), read("/srv/a.png", loose), read("/srv/a.png", loose), says("Seen.", "seen", loose)];
  assert.deepEqual(strips([...first, user("two", loose), read("/srv/a.png", loose), says("Again.", "again", loose)]).map((entry) => entry.images.map((image) => image.path)), [["/srv/a.png"], ["/srv/a.png"]]);
  assert.deepEqual(names([...first, user("two", loose), read("/srv/a.png", loose), says("![A](/srv/a.png)", "again", loose)]), ["/srv/a.png"], "an embed stands in for its own turn's read only");
  assert.deepEqual(names([...first.map((entry) => ({ ...entry, runId: undefined })), user("two", { runId: undefined }), read("/srv/a.png", { runId: undefined })]), ["/srv/a.png", "/srv/a.png"]);
  // A checklist redrawn further down leaves nothing between two reads.
  const list = (id: string) => item("todo_list", id, { steps: [] });
  assert.deepEqual(strips([read("/srv/a.png"), list("one"), read("/srv/b.png"), list("two")]).map((entry) => entry.images.length), [2]);
  const [strip] = strips([read("/srv/a.png"), read("/srv/b.png")]);
  assert.match(strip.id, /^read-images-read-\/srv\/a\.png/, "the strip keeps its id as a live turn adds to it");
});

test("only a finished read of a picture a browser draws counts", () => {
  for (const entry of [
    read("/srv/a.png", { status: "running" }), read("/srv/a.png", { status: "failed" }), read("/srv/logo.svg"), read("/srv/a.heic"), read("/srv/notes.txt"), read("/srv/clip.mp4"), read("/srv"), read(""),
    read("~root/a.png"), read("~/../a.png"), read("../../../../../a.png"), read("//server/a.png"), read("\\\\server\\a.png"), read("https://example.com/a.png"), read("/srv/a.png\u0000.txt"), read("/srv/\u202egnp.png"), read("/srv/a.png", { input: null }),
    read("/srv/a.png", { toolName: "write_file" }), read("/srv/a.png", { toolName: "list_dir" }), item("command_execution", "cat", { input: "cat /srv/a.png" }), item("file_change", "made", { fileName: "/srv/a.png" }),
  ]) assert.deepEqual(names([entry]), [], JSON.stringify(entry));
  for (const extra of [{ toolName: "mcp__filesystem__read_file" }, { toolName: "view_file", input: { AbsolutePath: "/srv/a.png" } }, { input: JSON.stringify({ path: "/srv/a.png" }) }, { input: "/srv/a.png" }, { toolName: "view_image" }]) assert.deepEqual(names([read("/srv/a.png", extra)]), ["/srv/a.png"], JSON.stringify(extra));
  // A picture the item itself returned is drawn from T3's copy; a screenshot keeps its own card.
  assert.deepEqual(names([read("/srv/a.png", { id: "kept", outputImages: [{ type: "image" }] })]), ["output:kept"]);
  assert.deepEqual(names([item("dynamic_tool", "shot", { toolName: "preview_screenshot", viewedImagePath: "/srv/a.png", outputImages: [{ type: "image" }] })]), []);
  // Only a tool that reads or views a file, whatever picture T3 names on another tool's item.
  for (const toolName of ["write_file", "Write", "Edit", "generate_image", "Bash", "list_dir", "mcp__shots__take"]) assert.deepEqual(names([read("/srv/a.png", { toolName, viewedImagePath: "/srv/a.png" })]), [], toolName);
  for (const toolName of ["Read", "read", "read_file", "view_image", "view_file", "mcp__filesystem__read_file"]) assert.deepEqual(names([read("/srv/a.png", { toolName, viewedImagePath: "/srv/a.png" })]), ["/srv/a.png"], toolName);
  // The user's own attachment, read back from where T3 stores it.
  assert.deepEqual(names([user("ask", { attachments: [{ id: "main-1234", name: "mine.png" }] }), read("/home/me/.t3/attachments/main-1234.png"), read("/srv/b.png")]), ["/srv/b.png"]);
  // Without the option (Rooms, approval lists), nothing is added.
  assert.equal(buildEntries([read("/srv/a.png")], { bot, botsByThread: new Map(), tasks: [], requests: {} }).length, 0);
});

test("only the file T3 stored for an attachment is skipped, not another of the same name", () => {
  const mine = user("ask", { attachments: [{ id: "main-1234", name: "mine.png" }] });
  for (const path of ["/home/me/.t3/userdata/attachments/main-1234.png", "/home/me/.t3/dev/attachments/main-1234.png", "~/.t3/userdata/attachments/main-1234.png", "/data/t3/userdata/attachments/main-1234.png", "C:\\Users\\me\\.t3\\userdata\\attachments\\main-1234.png"]) assert.deepEqual(names([mine, read(path)]), [], path);
  for (const path of ["/srv/main-1234.png", `${ROOT}/main-1234.png`, "/srv/attachments/main-1234.png", "/home/me/.t3/userdata/attachments/old/main-1234.png", "/home/me/.t3/userdata/attachments/main-1234.old.png", "/home/me/.t3/userdata/attachments/main-12345.png"]) assert.equal(names([mine, read(path)]).length, 1, path);
});

test("a reply built to stall the Markdown scan does not", () => {
  const started = performance.now();
  for (const piece of ["![", "![[", "![[](", "![a](", "![[a]", "![a]((", "![a](<", "![a](b(", "](", "![a](   ", "[", "[a](", "[a](b ", '![a](b "', '[a](b "', "![a](b '", "![a](b (", "![a](b\\", "((", "`", "![a](b \\\""]) names([read("/srv/a.png"), says(piece.repeat(20_000))]);
  assert.ok(performance.now() - started < 3_000, `${performance.now() - started} ms`);
});

test("a machine that is only linked, unavailable or unknown shows no tiles and signs nothing", async () => {
  const threadId = threadKey({ environmentId: "other-machine", threadId: "main" });
  const items = [user(), read("/srv/a.png"), read("~/b.png"), read(`${ROOT}/c.png`), says("Done.")];
  for (const machines of [[{ environmentId: "other-machine", route: "linked" }], [{ environmentId: "other-machine", route: "none" }], [], null]) {
    await open(items, { threadId, machines, owner: { ...bot, environmentId: "other-machine" } });
    assert.match(host.textContent, /Done\./);
    assert.equal(tiles().length, 0, JSON.stringify(machines));
    assert.equal(signed.length, 0, JSON.stringify(machines));
  }
  await act(async () => { useApp.setState({ machines: [{ environmentId: "other-machine", route: "direct" }] }); await flush(); });
  assert.deepEqual(signed.map(({ machine, resource }) => [machine, resource._tag, resource.threadId, resource.path]), [
    ["other-machine", "media-file", "main", "/srv/a.png"], ["other-machine", "media-file", "main", "~/b.png"], ["other-machine", "workspace-file", "main", "c.png"],
  ]);
});

const UNSIGNED = [["linked", [{ environmentId: "other-machine", route: "linked" }]], ["none", [{ environmentId: "other-machine", route: "none" }]], ["not listed", []], ["not loaded", null]] as const;
const DIRECT = [{ environmentId: "other-machine", route: "direct" }];
const remoteThread = () => threadKey({ environmentId: "other-machine", threadId: "main" });
const remoteBot = { ...bot, environmentId: "other-machine" };
/** Every row of the chat's tool groups, opened. */
const expandRows = async () => {
  for (const group of host.querySelectorAll<HTMLElement>('.tool-group-trigger[aria-expanded="false"]')) await click(group);
  for (const row of host.querySelectorAll<HTMLElement>('.tool-row-trigger[aria-expanded="false"]')) await click(row);
  await settle();
};

test("the strip keeps showing the copies this device has while its machine can't sign, and asks for nothing", async () => {
  const items = [user(), read("/srv/a.png"), read(`${ROOT}/b.png`), says("Done.")];
  const show = (key: string, machines, shown = items) => act(async () => { setUp(shown, { threadId: remoteThread(), owner: remoteBot, machines }); root.render(h(Chat, { key, bot: remoteBot, threadId: remoteThread() })); await flush(); });
  await show("seen", DIRECT);
  assert.equal(signed.length, 2, "both were signed and kept while the machine was paired directly");
  // What is on screen stays as the route goes and comes back, the open viewer with it.
  const shown = tiles();
  await click(shown[0]);
  signed = [];
  const viewer = document.querySelector(".image-viewer");
  const picture = viewer.querySelector("img");
  assert.ok(picture);
  for (const machines of [null, DIRECT]) {
    await act(async () => { useApp.setState({ machines }); await flush(); });
    assert.ok(tiles().length === 2 && tiles().every((tile, index) => tile === shown[index]), "the same tiles");
    assert.ok(document.querySelector(".image-viewer") === viewer && viewer.querySelector("img") === picture, "the same picture in the same viewer");
  }
  await click(viewer.querySelector<HTMLElement>("[data-viewer-close]"));
  assert.deepEqual(signed, []);

  // A fresh page: the bytes are on this device, the object URLs are not.
  for (const [state, machines] of UNSIGNED) {
    resetAssetCopies();
    await show(state, machines, [...items.slice(0, -1), read("/srv/never-seen.png"), items.at(-1)]);
    await settle();
    assert.deepEqual(labels(), ["Open image: a.png", "Open image: b.png"], `${state}: a picture never kept leaves no tile`);
    for (const tile of tiles()) assert.match(tile.querySelector("img").src, /^blob:/, state);
    await click(tiles()[0]);
    assert.match(document.querySelector(".image-viewer img").getAttribute("src"), /^blob:/, state);
    await click(document.querySelector<HTMLElement>("[data-viewer-close]"));
    assert.deepEqual(signed, [], `${state}: zero signing calls`);
  }
  await act(async () => { useApp.setState({ machines: DIRECT }); await flush(); });
  assert.deepEqual(labels(), ["Open image: a.png", "Open image: b.png", "Open image: never-seen.png"]);
  assert.deepEqual(paths(), ["/srv/never-seen.png"], "only what was missing is signed");
});

test("a picture signed too late, once its machine stopped signing, is never fetched", async () => {
  let release;
  const held = new Promise<void>((resolve) => { release = resolve; });
  answer = async () => { await held; return { relativeUrl: "/assets/late" }; };
  for (const on of [false, true]) {
    signed = [];
    await act(async () => { setUp([user(), read("/srv/late.png"), says("Done.")], { on, threadId: remoteThread(), owner: remoteBot, machines: DIRECT }); root.render(h(Chat, { key: String(on), bot: remoteBot, threadId: remoteThread() })); await flush(); });
    if (on) await expandRows();
    assert.equal(signed.length, 1, `signing began, tool activity ${on}`);
    await act(async () => { useApp.setState({ machines: null }); await flush(); });
  }
  await act(async () => { release(); await flush(); });
  assert.deepEqual(fetched, []);
  assert.equal(signed.length, 1);
  assert.equal(host.querySelectorAll("img").length, 0);
});

test("an expanded tool row signs nothing for a machine that can't, in a chat or a side chat, and signs once it is direct", async () => {
  const items = [user(), read("/srv/row.png"), read(`${ROOT}/row.png`), read("/srv/kept.png", { id: "kept", outputImages: [{ type: "image" }] }), says("Done.")];
  for (const embedded of [false, true]) for (const [state, machines] of UNSIGNED) {
    await act(async () => { setUp(items, { on: true, threadId: remoteThread(), owner: remoteBot, machines }); root.render(h(Chat, { key: `${state} ${embedded}`, bot: remoteBot, threadId: remoteThread(), embedded })); await flush(); });
    await expandRows();
    assert.deepEqual(signed, [], `${state}, side chat: ${embedded}`);
    assert.equal(host.querySelectorAll(".tool-image-chip").length, 3, `${state}: each picture is named`);
  }
  await act(async () => { useApp.setState({ machines: DIRECT }); await flush(); });
  assert.deepEqual(signed.map(({ machine, resource }) => [machine, resource._tag]), [["other-machine", "media-file"], ["other-machine", "workspace-file"], ["other-machine", "tool-output-image"]]);
  assert.equal(host.querySelectorAll(".tool-image-thumb").length, 3);
});

test("Markdown pictures, linked files, attachments and screenshots sign nothing for a machine that can't, and sign once it is direct", async () => {
  const items = [
    user("ask", { attachments: [{ id: "att-1", type: "image", name: "mine.png", mimeType: "image/png" }] }),
    item("dynamic_tool", "shot", { toolName: "preview_screenshot", outputImages: [{ type: "image" }] }),
    says("![Outside](/srv/out.png)\n\n![Home](~/out.png)\n\n![Inside](charts/out.png)\n\n![Clip](/srv/out.mp4)\n\nSee [the plot](charts/e.png)."),
  ];
  for (const embedded of [false, true]) for (const [state, machines] of UNSIGNED) {
    await act(async () => { setUp(items, { threadId: remoteThread(), owner: remoteBot, machines }); root.render(h(Chat, { key: `${state} ${embedded}`, bot: remoteBot, threadId: remoteThread(), embedded })); await flush(); });
    await settle();
    assert.deepEqual(signed, [], `${state}, side chat: ${embedded}`);
    for (const alt of ["Outside", "Home", "Inside", "Clip"]) assert.ok(host.textContent.includes(alt), `${state}: ${alt} is its alt text`);
    assert.doesNotMatch(host.textContent, /Couldn't load|Retry/, state);
    // Opening one anyway fails here, without asking.
    await click(host.querySelector<HTMLElement>('[aria-label="Open the plot"]'));
    assert.deepEqual(signed, [], `${state}, side chat: ${embedded}`);
    await click(document.querySelector<HTMLElement>("[data-viewer-close]"));
  }
  await act(async () => { useApp.setState({ machines: DIRECT }); await flush(); });
  assert.deepEqual(signed.map(({ machine, resource }) => `${machine} ${resource._tag} ${resource.path ?? resource.attachmentId ?? resource.itemId}`).sort(), [
    "other-machine attachment att-1", "other-machine media-file /srv/out.mp4", "other-machine media-file /srv/out.png", "other-machine media-file ~/out.png",
    "other-machine tool-output-image shot", "other-machine workspace-file charts/e.png", "other-machine workspace-file charts/out.png",
  ]);
  assert.equal(host.querySelectorAll(".chat-inline-image img").length, 3);
  // Losing the direct route keeps what this device already has, still without asking.
  signed = [];
  await act(async () => { useApp.setState({ machines: null }); await flush(); });
  await settle();
  assert.equal(host.querySelectorAll(".chat-inline-image img").length, 3);
  assert.deepEqual(signed, []);
});

test("a picture or file opened before its machine can sign loads by itself once it is direct, and stays when the route goes", async () => {
  const items = [user(), says("See [the plot](charts/e.png) and [the notes](notes.md).")];
  mock.method(console, "error", () => {});
  mock.method(globalThis, "fetch", async (url) => {
    if (!String(url).startsWith("/t3/")) return Response.json({});
    fetched.push(String(url));
    return String(url).includes("notes") ? new Response("Read me first") : new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "content-type": "image/png" } });
  });
  answer = async (resource) => ({ relativeUrl: `/assets/${String(resource.path).split("/").at(-1)}` });
  const dialog = () => [...document.querySelectorAll<HTMLElement>("[data-bot-modal]")].at(-1);
  for (const [name, shows] of [
    ["the plot", () => /\/assets\/e\.png/.test(dialog()?.querySelector("img")?.getAttribute("src") ?? "")],
    ["the notes", () => /Read me first/.test(dialog()?.textContent ?? "")],
  ] as const) for (const [state, machines] of UNSIGNED) {
    signed = []; resetAssetCopies();
    await act(async () => { setUp(items, { threadId: remoteThread(), owner: remoteBot, machines }); root.render(h(Chat, { key: `${name} ${state}`, bot: remoteBot, threadId: remoteThread() })); await flush(); });
    await click(host.querySelector<HTMLElement>(`[aria-label="Open ${name}"]`));
    await settle();
    assert.match(dialog().querySelector('[role="alert"]').textContent, /Couldn't open/, `${name}, ${state}: nothing to show yet`);
    assert.deepEqual(signed, [], `${name}, ${state}`);
    await act(async () => { useApp.setState({ machines: DIRECT }); await flush(); });
    await settle();
    assert.ok(shows(), `${name}, ${state}: it loads without Retry`);
    assert.doesNotMatch(dialog().textContent, /Retry/);
    // What is on screen stays as the route comes and goes.
    const shown = dialog().querySelector("img, .chat-file-content");
    assert.ok(shown);
    for (const next of [null, DIRECT]) {
      await act(async () => { useApp.setState({ machines: next }); await flush(); });
      await settle();
      assert.ok(dialog().querySelector("img, .chat-file-content") === shown, `${name}, ${state}: still shown, not loaded again`);
    }
    await click(document.querySelector<HTMLElement>("[data-viewer-close], [data-bot-modal] [aria-label=\"Close\"]"));
  }
});

/** Downloads wait for `release`, then answer as `type`; each request is listed in `fetched`. */
const heldDownloads = (type: string) => {
  let release: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  mock.method(globalThis, "fetch", async (url) => {
    if (!String(url).startsWith("/t3/")) return Response.json({});
    fetched.push(String(url));
    await held;
    return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "content-type": type } });
  });
  return () => act(async () => { release(); await flush(); });
};
const downloads = (type: string) => mock.method(globalThis, "fetch", async (url) => {
  if (!String(url).startsWith("/t3/")) return Response.json({});
  fetched.push(String(url));
  return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "content-type": type } });
});
const showRemote = async (key: string, items: Record<string, unknown>[], machines, options: Record<string, unknown> = {}) => {
  await act(async () => { setUp(items, { threadId: remoteThread(), owner: remoteBot, machines, ...options }); root.render(h(Chat, { key, bot: remoteBot, threadId: remoteThread() })); await flush(); });
  await settle();
};
const route = async (machines) => { await act(async () => { useApp.setState({ machines }); await flush(); }); await settle(); };
/** What draws a picture this device doesn't keep (an animated PNG), by where it shows. */
const UNKEPT = [
  ["strip", false, () => [user(), read("/srv/unkept.apng"), says("Done.")], "[data-read-image] img"],
  ["tool row", true, () => [user(), read("/srv/unkept.apng"), says("Done.")], ".tool-image-thumb img"],
  ["screenshot", false, () => [user(), item("dynamic_tool", "unkept-shot", { toolName: "preview_screenshot", outputImages: [{ type: "image" }] }), says("Done.")], 'img[alt*="screen" i]'],
  ["attachment", false, () => [user("ask", { attachments: [{ id: "unkept-att", type: "image", name: "mine.apng", mimeType: "image/png" }] }), says("Done.")], ".chat-attachment-image"],
  ["Markdown image", false, () => [user(), says("![Moving](/srv/unkept.apng)")], ".chat-inline-image img"],
] as const;

test("a download that ends after its machine stopped signing is not asked for again, nor its signed address drawn", async () => {
  for (const [name, on, items, selector] of UNKEPT) for (const together of [false, true]) {
    signed = []; fetched = [];
    const release = heldDownloads("image/apng");
    await showRemote(`${name} ${together}`, items(), DIRECT, { settings: { showToolActivity: on, accent: "bot", rules: {}, beta: {} } });
    if (on) await expandRows();
    assert.equal(fetched.length, 1, `${name}: the download began`);
    // The route may go with the download still open, or in the same breath as its end, before React draws again.
    if (together) await act(async () => { useApp.setState({ machines: null }); await release(); await flush(); });
    else { await route(null); await release(); }
    await settle();
    assert.equal(fetched.length, 1, `${name}, ${together}: no second download`);
    assert.equal(signed.length, 1, `${name}, ${together}: nothing signed again`);
    assert.equal(host.querySelectorAll('img[src^="/t3/"]').length, 0, `${name}, ${together}: no signed address on the page`);
    assert.equal(host.querySelectorAll(selector).length, 0, `${name}, ${together}`);
    downloads("image/apng");
    await route(DIRECT);
    assert.equal(host.querySelectorAll(selector).length, 1, `${name}, ${together}: it loads once the machine signs again`);
  }
});

test("what is on screen stays when its machine stops signing, and isn't asked for again when it signs", async () => {
  downloads("image/apng");
  for (const [name, on, items, selector] of UNKEPT) {
    await showRemote(`stays ${name}`, items(), DIRECT, { settings: { showToolActivity: on, accent: "bot", rules: {}, beta: {} } });
    if (on) await expandRows();
    const picture = host.querySelector(selector);
    assert.ok(picture, `${name}: drawn`);
    const address = picture.getAttribute("src");
    signed = []; fetched = [];
    await route(null);
    assert.ok(host.querySelector(selector) === picture && picture.getAttribute("src") === address, `${name}: the same picture`);
    assert.deepEqual([signed, fetched], [[], []], name);
    await route(DIRECT);
    assert.ok(host.querySelector(selector) === picture && picture.getAttribute("src") === address, `${name}: still the same picture`);
    assert.deepEqual([signed, fetched], [[], []], name);
  }
});

test("a large attachment stays when its machine stops signing, and a download under way then fails instead of hanging", async () => {
  const items = [user("ask", { attachments: [{ id: "large-att", type: "image", name: "large.png", mimeType: "image/png", sizeBytes: 9_000_000 }] }), says("Done.")];
  await showRemote("large", items, DIRECT);
  const picture = host.querySelector(".chat-attachment-image");
  assert.match(picture.getAttribute("src"), /^\/t3\//, "too large to keep, so drawn from its signed address");
  let release: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  answer = async () => { await held; return { relativeUrl: "/assets/late" }; };
  await click(host.querySelector<HTMLElement>('[aria-label="Download large.png"]'));
  await route(null);
  assert.ok(host.querySelector(".chat-attachment-image") === picture, "the same picture is still drawn");
  await act(async () => { release(); await flush(); });
  assert.equal(host.querySelector<HTMLButtonElement>('[aria-label="Download large.png"]').disabled, false);
  assert.match(host.textContent, /Couldn't download/);
  assert.ok(host.querySelector(".chat-attachment-image") === picture, "the same picture is still drawn");
});

test("linked sounds, pictures, videos and file sizes stay when their machine stops signing; one that didn't arrive is signed again", async () => {
  let issued = 0;
  answer = async () => ({ relativeUrl: `/assets/fresh-${++issued}` });
  const items = [user(), says("[song](library/song.mp3), [plot](library/plot.png), [clip](library/clip.mp4) and [report](library/report.pdf)")];
  mock.method(globalThis, "fetch", async (url) => {
    if (!String(url).startsWith("/t3/")) return new Response(null, { status: 404 });
    fetched.push(String(url));
    return new Response(null, { status: 200, headers: { "content-length": "2048" } });
  });
  await showRemote("linked", items, DIRECT);
  const media = () => [...host.querySelectorAll("audio, [aria-label='Open plot'] img, [aria-label='Open clip'] video")];
  const before = media();
  const addresses = before.map((element) => element.getAttribute("src"));
  assert.equal(before.length, 3);
  assert.match(host.textContent, /2kB/);
  await act(async () => { before.find((element) => element.localName === "audio").dispatchEvent(new window.Event("loadedmetadata")); await flush(); });
  signed = []; fetched = [];
  const same = (message: string) => assert.ok(media().length === 3 && media().every((element, index) => element === before[index] && element.getAttribute("src") === addresses[index]), message);
  await route(null);
  same("the players and the picture stay");
  assert.match(host.textContent, /2kB/);
  assert.ok(host.querySelector<HTMLButtonElement>('[aria-label="Play song"]:not(:disabled)'), "the sound can still play");
  await route(DIRECT);
  same("and aren't loaded again");
  assert.deepEqual([signed, fetched], [[], []]);
  // The sound broke off with the route: it comes back by itself.
  await route(null);
  await act(async () => { host.querySelector("audio").dispatchEvent(new window.Event("error")); await flush(); });
  assert.match(host.textContent, /Couldn't play audio/);
  assert.deepEqual(signed, []);
  await route(DIRECT);
  assert.deepEqual(paths(), ["library/song.mp3"], "only the one that broke");
  assert.doesNotMatch(host.textContent, /Couldn't play audio/);
  assert.ok(host.querySelector('[aria-label="Play song"]:not(:disabled)'));
});

test("a file's size is not probed twice on a signed address once its machine stopped signing", async () => {
  let release: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  mock.method(globalThis, "fetch", async (url) => {
    if (!String(url).startsWith("/t3/")) return new Response(null, { status: 404 });
    fetched.push(String(url));
    await held;
    return new Response(null, { status: 200 });
  });
  await showRemote("sized", [user(), says("See [the budget](library/budget.pdf) for the numbers.")], DIRECT);
  assert.equal(fetched.length, 1);
  await act(async () => { useApp.setState({ machines: null }); release(); await flush(); });
  await settle();
  assert.equal(fetched.length, 1);
});

test("a file's size is asked for no further once every card showing it is gone, and still is for one that stays", async () => {
  const card = (id: string) => says(`See [the budget](library/${id.split("-")[0]}.pdf) for the numbers.`, id);
  for (const [name, before, after] of [["alone", ["alone-1"], []], ["shared", ["shared-1", "shared-2"], ["shared-2"]], ["both", ["both-1", "both-2"], []]] as const) {
    let release: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const requests: string[] = [];
    mock.method(globalThis, "fetch", async (url, init) => {
      if (!String(url).startsWith("/t3/")) return new Response(null, { status: 404 });
      requests.push(init?.method ?? `GET ${new Headers(init?.headers).get("range")}`);
      if (init?.method === "HEAD") { await held; return new Response(null, { status: 200 }); }
      return new Response("x", { status: 206, headers: { "content-range": "bytes 0-0/2048" } });
    });
    const cards = () => host.querySelectorAll('[data-glyph="pdf"]').length;
    await showRemote(name, [user(), ...before.map(card)], DIRECT);
    assert.equal(cards(), before.length, name);
    assert.deepEqual(requests, ["HEAD"], `${name}: the cards share one probe`);
    // The machine still signs: only the cards go.
    await showRemote(name, [user(), ...after.map(card)], DIRECT);
    assert.equal(cards(), after.length, name);
    await act(async () => { release(); await flush(); });
    await settle();
    assert.deepEqual(requests, after.length ? ["HEAD", "GET bytes=0-0"] : ["HEAD"], name);
    if (after.length) assert.match(host.textContent, /2kB/, "the card that stayed has its size");
  }
});

test("while its machine can't sign, a strip counts and folds only the copies this device kept", async () => {
  const shots = (folder: string, count: number, from = 1) => Array.from({ length: count }, (_, index) => read(`/srv/${folder}/kept-${index + from}.png`));
  const keep = async (folder: string, count: number) => {
    await showRemote(`keep ${folder}`, [user(), ...shots(folder, count), says("Done.")], DIRECT);
    if (count > 4) await click(tiles()[3]);
    assert.equal(tiles().length, count);
    resetAssetCopies(); signed = []; fetched = [];
  };
  for (const [count, shown, last] of [[4, 4, "Open image: kept-4.png"], [5, 4, "Show 1 more image"]] as const) for (const before of [1, count]) {
    // The one never seen is in the first row, where it would take a tile, or folded, where it would only be counted.
    const folder = `fold-${count}-${before}`;
    await keep(folder, count);
    const items = [user(), ...shots(folder, before), read(`/srv/${folder}/unseen.png`), ...shots(folder, count - before, before + 1), says("Done.")];
    await showRemote(`${folder} away`, items, null);
    assert.equal(tiles().length, shown);
    assert.equal(labels().at(-1), last);
    assert.equal(tiles().every((tile) => tile.querySelector("img")), true, "every tile has its picture");
    assert.deepEqual([signed, fetched], [[], []]);
    if (count === 5) {
      assert.equal(tiles()[3].textContent, "+1");
      await click(tiles()[3]);
      assert.deepEqual(labels(), [1, 2, 3, 4, 5].map((index) => `Open image: kept-${index}.png`), "as many as it said");
      assert.deepEqual(signed, []);
    }
    await route(DIRECT);
    if (count === 4) { assert.equal(labels().at(-1), "Show 1 more image", "all of them count again"); await click(tiles()[3]); }
    assert.deepEqual(paths(), [`/srv/${folder}/unseen.png`], "only the missing one is signed");
    assert.ok(labels().includes("Open image: unseen.png"));
    assert.equal(tiles().filter((tile) => tile.querySelector("img")).length, count + 1);
  }
});

test("a strip with nothing to show takes no room, on or off the screen, and appears once its machine signs", async () => {
  for (const near of [true, false]) {
    onScreen = near; waiting.clear(); signed = [];
    await showRemote(`empty ${near}`, [user(), read(`/srv/empty-${near}/a.png`), read(`/srv/empty-${near}/b.png`), says("Done.")], null);
    assert.equal(host.querySelectorAll(".grid-cols-4").length, 0, `near the screen: ${near}`);
    assert.equal(tiles().length, 0);
    assert.deepEqual(signed, []);
    await route(DIRECT);
    assert.equal(tiles().length, 2);
    if (!near) { assert.deepEqual(signed, [], "still only as it nears the screen"); await act(async () => { for (const report of [...waiting]) report(); await flush(); }); }
    assert.equal(signed.length, 2);
    assert.equal(tiles().filter((tile) => tile.querySelector("img")).length, 2);
  }
  // Still off the screen when the route went: no empty row is left behind either.
  onScreen = false; waiting.clear(); signed = [];
  await showRemote("empty later", [user(), read("/srv/empty-later/a.png"), says("Done.")], DIRECT);
  assert.equal(tiles().length, 1);
  await route(null);
  assert.equal(host.querySelectorAll(".grid-cols-4").length, 0);
  assert.deepEqual(signed, []);
});

test("the thumbnail goes exactly when Markdown draws the picture through a definition or a character reference", async () => {
  const long = "Some words to make this one bubble. ".repeat(30);
  for (const [text, draws, path = "/srv/a.png"] of [
    // Full, collapsed and shortcut references, whatever the case, spacing and place of the definition.
    ["[ref]: /srv/a.png\n![alt][ref]", true], ["[ref]: /srv/a.png\n![ref][]", true], ["[ref]: /srv/a.png\n![ref]", true], ["[Ref  One]: /srv/a.png\n![alt][ref one]", true],
    [`${long}\n\n![alt][ref]\n\n[ref]: /srv/a.png`, true], [`${long}\n\n![ref]\n\n> [ref]: </srv/a.png> "Title"`, true], [`${long}\n\n- ![ref][]\n\n[ref]:\n/srv/a.png\n'Two\nlines'`, true],
    ["[ref]: /srv/a.png\n[![alt][ref]](https://example.com)", true], ["[ref]: /srv/a.png\n![ref] (not a target)", true], ["[ref]: /srv/a.png\n![ref](not a target)", true], ["[ref]: /srv/a.png \"x\" y\n![ref]", false],
    ["[one]: /srv/b.png\n[ref]: /srv/a.png\n![ref] ![one]", true], ["[ref]: /srv/a.png\n[ref]: /srv/b.png\n![ref]", true], ["[ref]: /srv/b.png\n[ref]: /srv/a.png\n![ref]", false],
    ["[a\\]b]: /srv/a.png\n![a\\]b]", true], ["[ref]: /srv/a.png\n![one [two]][ref]", true],
    // Not a definition, or not a reference to it.
    ["![alt][ref]", false], ["![ref]", false], ["[ref]: /srv/a.png", false], ["[ref]: /srv/a.png\n[ref] and [alt][ref]", false], ["[ref]: /srv/a.png\n![alt][other]", false], ["[ref]: /srv/a.png\n![ref][other]", false],
    ["Words\n[ref]: /srv/a.png\n![ref]", false], ["[ref] : /srv/a.png\n![ref]", false], ["[ref]: /srv/a.png\n\\![ref]", false], ["[ref]: /srv/a.png\n![[ref]]", false], ["[ref]: /srv/a.png\n![![ref]](/srv/b.png)", false],
    ["[^ref]: /srv/a.png\n\n![^ref]", false], ["# [ref]: /srv/a.png\n![ref]", false], ["| [ref]: /srv/a.png |\n| --- |\n| ![ref] |", false],
    // A row's cells past the table's last column are dropped; an opening in a `(title)` is its text.
    ["| x |\n| --- |\n| y | ![x](/srv/a.png) |", false], ["| x | z |\n| --- | --- |\n| y | ![x](/srv/a.png) |", true], ["![x](/srv/a.png (one (two))", true], ["[ref]: /srv/b.png\n(![x](/srv/a.png)", false],
    // Code holds neither, and a code span in a label is not the words around it.
    ["```\n[ref]: /srv/a.png\n```\n![ref]", false], ["[ref]: /srv/a.png\n`![ref]`", false], ["[ref]: /srv/a.png\n```\n![ref]\n```", false], ["[a b]: /srv/a.png\n![a `x` b]", false],
    // A label is compared as written, code spans and all; a bracket in one still ends or spoils it as Markdown says.
    ["[`code`]: /srv/a.png\n![`code`]", true], ["[`code`]: /srv/a.png\n![`code`][]", true], ["[`code`]: /srv/a.png\n![alt][`code`]", true], ["[a `` `x `` b]: /srv/a.png\n![A  `` `X `` b]", true],
    ["[`code`]: /srv/a.png\n![code]", false], ["[`code`]: /srv/a.png\n![`other`]", false], ["[code]: /srv/a.png\n![`code`]", false], ["[`a\\]`]: /srv/a.png\n![`a\\]`]", true], ["[a]: /srv/a.png\n![`a]`]", false], ["[`a]: /srv/a.png\n![x][`a]`", true],
    ["[ref]: /srv/a.png\n![one `]` two][ref]", true], ["![x](/srv/a`b.png) `c`", true, "/srv/a`b.png"],
    // A finished reply's address that never closes is text after the reference.
    ["[ref]: /srv/a.png\n![ref](/srv/oth", true], ["[ref]: /srv/a.png\n![ref](/srv/oth and more", true], ["![alt](/srv/a.png", false],
    // Two short paragraphs are two bubbles, each Markdown of its own.
    ["![alt][ref]\n\n[ref]: /srv/a.png", false],
    // Character references, by name and by number, in every kind of destination; an escaped one is only text.
    ["![x](/srv/a&amp;b.png)", true, "/srv/a&b.png"], ["![x](/srv/a&#38;b.png)", true, "/srv/a&b.png"], ["![x](/srv/a&#x26;b.png)", true, "/srv/a&b.png"], ["![x](/srv/a&#X26;b.png)", true, "/srv/a&b.png"],
    ["![x](</srv/caf&eacute; &copy;.png>)", true, "/srv/caf\xe9 \xa9.png"], ["[ref]: /srv/a&amp;b.png\n![ref]", true, "/srv/a&b.png"], ["![x](/srv/a&lpar;1&rpar;.png)", true, "/srv/a(1).png"], ["![x](/srv/a&amp;amp;b.png)", true, "/srv/a&amp;b.png"],
    ["![x](/srv/a&b.png)", true, "/srv/a&b.png"], ["![x](/srv/a&nope;b.png)", true, "/srv/a&nope;b.png"], ["![x](/srv/a&notit;b.png)", true, "/srv/a&notit;b.png"], ["![x](/srv/a\\&amp;b.png)", true, "/srv/a&amp;b.png"], ["![x](/srv/a\\&amp;b.png)", false, "/srv/a&b.png"],
    ["![x](100%.png)", true, `${ROOT}/100%.png`],
  ] as [string, boolean, string?][]) {
    // A fresh page each time, so everything drawn is asked for.
    resetAssetCopies(); signed = [];
    await act(async () => { setUp([user(), read(path), says(text)]); root.render(h(Chat, { key: text, bot, threadId: "main" })); await flush(); });
    const drawn = [...host.querySelectorAll(".chat-inline-image img")].length;
    const wanted = signed.some(({ resource }) => resource.path === path || `${ROOT}/${resource.path}` === path);
    assert.ok(wanted, `asked for: ${JSON.stringify(text)}`);
    assert.equal(tiles().length, draws ? 0 : 1, `the strip: ${JSON.stringify(text)}`);
    if (draws) assert.ok(drawn >= 1, `Markdown: ${JSON.stringify(text)}`);
    else assert.equal(signed.filter(({ resource }) => resource.path === path).length, 1, `only the strip asks: ${JSON.stringify(text)}`);
  }
});

test("a linked picture whose address holds a character reference shows once, under the message", async () => {
  await open([user(), read(`${ROOT}/charts/a&b.png`), says("See [the chart](charts/a&amp;b.png) here.")]);
  assert.equal(tiles().length, 0);
  assert.equal(host.querySelectorAll('[aria-label="Open the chart"] img').length, 1);
  assert.deepEqual(paths(), ["charts/a&b.png"]);
});

test("a reference still being written leaves its thumbnail and an open viewer alone", async () => {
  const start = [user(), read("/srv/a.png")];
  const reply = says("Here:", "reply", { status: "running", streaming: true });
  await open([...start, reply]);
  await click(tiles()[0]);
  const viewer = document.querySelector(".image-viewer");
  assert.ok(viewer);
  const write = (text: string, extra: Record<string, unknown> = {}) => act(async () => { setUp([...start, { ...reply, text, ...extra }]); await flush(); });
  for (const text of ["![The chart][ref]\n[ref]: /srv/a.png", "[ref]: /srv/a.png\n![The chart][ref", "[ref]: /srv/a.png\n![ref"]) {
    for (let end = 1; end <= text.length; end++) {
      await write(text.slice(0, end));
      assert.deepEqual(labels(), ["Open image: a.png"], JSON.stringify(text.slice(0, end)));
      assert.ok(document.querySelector(".image-viewer") === viewer, JSON.stringify(text.slice(0, end)));
    }
  }
  await write("[ref]: /srv/a.png\n![The chart][ref]", { status: "completed", streaming: false });
  assert.equal(tiles().length, 0, "the reply draws it now");
  assert.equal(host.querySelectorAll(".chat-inline-image img").length, 1);
});

test("an address still being written is not a reference to its label's definition", async () => {
  const start = [user(), read("/srv/a.png")];
  const reply = says("[ref]: /srv/a.png\n", "reply", { status: "running", streaming: true });
  await open([...start, reply]);
  await click(tiles()[0]);
  const viewer = document.querySelector(".image-viewer");
  assert.ok(viewer);
  const write = (text: string, extra: Record<string, unknown> = {}) => act(async () => { setUp([...start, { ...reply, text: `[ref]: /srv/a.png\n${text}`, ...extra }]); await flush(); });
  const drawn = () => host.querySelectorAll(".chat-inline-image img").length;
  for (const text of ["![ref](", "![ref](/srv/oth", "![ref](/srv/oth(1", "![ref](/srv/oth \"A ti", "![ref](/srv/oth and more", "![ref](</srv/o th", "[x](/srv/oth ![ref]", "[![ref](/srv/oth", "`![ref]\n---", "> `![ref]\n-"]) {
    await write(text);
    assert.equal(drawn(), 0, `Markdown: ${text}`);
    assert.deepEqual(labels(), ["Open image: a.png"], text);
    assert.ok(document.querySelector(".image-viewer") === viewer, text);
  }
  // Before it on the line, on a line it can't go on to, or once it closes as no address, the reference is one.
  for (const text of ["![ref] ![ref](/srv/oth", "![ref](/srv/oth\nand more", "![ref](/srv/oth and more)", "![ref] (/srv/oth)", "[one [two]](/srv/oth ![ref]",
    // So does the line that ends its paragraph: a rule, an underline, a fence or a quote.
    ...["---", "***", "___", "- - -", "===", "```", "~~~md", "> "].map((next) => `![ref](/srv/oth\n${next}`), "> ![ref](/srv/oth\n> ---", "- ![ref](/srv/oth\n---", "`![ref]\n```",
    "\n[`a`]: /srv/a.png\n![`a`](/srv/oth\n---", "\n[`a`]: /srv/a.png\n![`a`](/srv/oth\n```"]) {
    await write(text);
    assert.equal(drawn(), 1, `Markdown: ${text}`);
    assert.equal(tiles().length, 0, text);
  }
  await write("![ref](/srv/other.png)");
  assert.deepEqual(labels(), ["Open image: a.png"], "the reply draws another picture");
  await write("![ref](/srv/oth", { status: "completed", streaming: false });
  assert.equal(drawn(), 1, "finished, it is the reference with text after it");
  assert.equal(tiles().length, 0);
});

test("a definition's address is read once, however many references name it", () => {
  const create = document.createElement.bind(document);
  for (const size of [16, 32, 64, 128]) {
    let decoded = 0;
    const counted = mock.method(document, "createElement", (tag: string) => { if (tag === "i") decoded++; return create(tag); });
    const address = `/srv/${"&copy;".repeat(size)}.png`;
    const reply = `[ref]: ${address}\n[ref]: ${address}\n${"![ref] ![x][ref] ![ref][] ".repeat(size)}`;
    assert.deepEqual(names([read(`/srv/${"\xa9".repeat(size)}.png`), read("/srv/b.png"), says(reply)]), ["/srv/b.png"], "the reply draws the first");
    assert.equal(decoded, size, `${size} character references in the address, ${size * 3} references to it`);
    counted.mock.restore();
  }
  // Nor is what it names compared again and again.
  const started = performance.now();
  names([read("/srv/a.png"), says(`[ref]: /srv/${"&amp;".repeat(10_000)}.png\n${"![ref]".repeat(10_000)}`)]);
  assert.ok(performance.now() - started < 1_000, `${performance.now() - started} ms`);
});

test("an address that several labels define is read once", () => {
  const create = document.createElement.bind(document);
  let decoded = 0;
  mock.method(document, "createElement", (tag: string) => { if (tag === "i") decoded++; return create(tag); });
  const reply = "[one]: /srv/&copy;.png\n[two]: /srv/&copy;.png\n![one] ![two] ![x](/srv/&copy;.png)";
  assert.deepEqual(names([read("/srv/\xa9.png"), read("/srv/b.png"), says(reply)]), ["/srv/b.png"]);
  assert.equal(decoded, 1);
});

test("a reply built to stall the reference scan does not", () => {
  const definitions = "[a]: /srv/b.png\n[`a`]: /srv/b.png\n";
  for (const piece of ["![`a`]", "![`a", "![a](`", "![a](b `", "`![a](", "``![a]`", "![a](b c", "![a]", "![a][", "![a][a]", "![a][]", "![", "[", "]", "][", "![[a]", "[a]: /srv/b.png\n", "[a]: b \"\n", "[a]: b (\n", "[a]:", "[a]: <", "[a]: b\n\"", "[a", "[a\\", "![a](b (", "![a](b '", "&amp;", "&", "&#", "![x](&amp;", "\\", "(", "![a](b    "]) {
    const text = piece.repeat(Math.ceil(100_000 / piece.length));
    for (const reply of [text, definitions + text, `${definitions}![${text}`, `[a]: ${text}`]) for (const streaming of [false, true]) {
      const started = performance.now();
      names([read("/srv/a.png"), says(reply, "reply", { streaming })]);
      assert.ok(performance.now() - started < 1_000, `${performance.now() - started} ms: ${JSON.stringify(reply.slice(0, 40))}`);
    }
  }
  const started = performance.now();
  names([read("/srv/a.png"), says(`![a](b${" ".repeat(100_000)}x`)]);
  assert.ok(performance.now() - started < 1_000, `${performance.now() - started} ms for a run of spaces`);
});

test("a file link with a very long name keeps its card", async () => {
  for (const length of [1000, 1001, 5000]) {
    const name = "n".repeat(length);
    await open([user(), says(`[${name}](library/report.pdf)`)]);
    assert.equal(host.textContent.split(name).length - 1, 1, `${length} characters`);
  }
});

test("pictures load only as they near the screen", async () => {
  onScreen = false;
  await open([user(), read("/srv/a.png"), says("Done.")]);
  assert.equal(tiles().length, 1);
  assert.equal(tiles()[0].disabled, true);
  assert.equal(signed.length, 0);
  await act(async () => { for (const report of [...waiting]) report(); await flush(); });
  assert.equal(signed.length, 1);
  assert.equal(tiles()[0].disabled, false);
});

test("a picture that can't be drawn leaves the strip, and a reconnect tries it again", async () => {
  const gone = new Set(["/srv/shot-1.png", "/srv/shot-2.png"]);
  answer = async (resource) => { if (gone.has(String(resource.path))) throw missing(); return { relativeUrl: `/assets/signed-${signed.length}` }; };
  await open([user(), ...eight("/srv").slice(0, 5).map((path) => read(path)), says("Done.")]);
  await settle();
  assert.deepEqual(labels(), ["Open image: shot-3.png", "Open image: shot-4.png", "Open image: shot-5.png"], "no dead tile, and nothing left to fold");
  gone.clear();
  await act(async () => { useApp.setState({ offline: true }); await flush(); });
  await act(async () => { useApp.setState({ offline: false }); await flush(); });
  assert.equal(labels()[0], "Open image: shot-1.png");
  assert.equal(tiles().length, 4);
});

test("a signed address off this gateway, or a download that isn't a raster picture, is never drawn", async () => {
  answer = async (resource) => ({ relativeUrl: resource.path === "/srv/forged.png" ? "/redirect?to=https://evil.example/x.png" : "/assets/b" });
  mock.method(globalThis, "fetch", async (url) => {
    fetched.push(String(url));
    return String(url).startsWith("/t3/") ? new Response("<svg/>", { status: 200, headers: { "content-type": "image/svg+xml" } }) : Response.json({});
  });
  await open([user(), read("/srv/forged.png"), read("/srv/vector.png"), says("Done.")]);
  await settle();
  assert.deepEqual(tiles().map((tile) => tile.outerHTML), []);
  assert.equal(host.querySelectorAll('img[src^="http"], img[src^="/t3/"]').length, 0);
  assert.equal(fetched.some((url) => /redirect|evil/.test(url)), false);
});

test("a room shows its members' replies only, and signs nothing for the files they read", async () => {
  const member = { slug: "alpha", name: "Alpha", label: "", color: "teal", shape: "blob", avatarImage: null, threadId: "main", status: "ready", model: null, runtimeMode: "full-access", lastTurnAt: AT };
  setUp([read("/srv/a.png"), says("Looks right.")], {
    selectedRoom: "room-1", roomStale: false,
    roomView: {
      id: "room-1", name: "Review", description: "", guidance: "", section: null, pinned: false, createdAt: AT, members: [member], formerMembers: [],
      settings: { mode: "panel", defaultResponder: "lead", lead: "alpha", model: "inherit", mentionPolicy: "anywhere", allowCrossMentions: true, maxWaves: 3, maxReplies: 10, memberTimeoutMin: 10, turnDeadlineMin: 20, notifications: true },
      turns: [{ id: "turn-1", at: AT, text: "Look", mentions: ["alpha"], replyTo: null, status: "done", runs: [{ slug: "alpha", runId: "run-1", replyItemId: "reply", status: "replied", at: AT }] }],
    },
  });
  await act(async () => { root.render(h(RoomView, { roomId: "room-1" })); await flush(); });
  assert.match(host.textContent, /Looks right\./);
  assert.equal(tiles().length, 0);
  assert.equal(signed.length, 0);
});

test("a side chat shows the pictures its Bot read, like any chat", async () => {
  setUp([user(), read("/srv/a.png"), says("Done.")]);
  await act(async () => { root.render(h(Chat, { bot, threadId: "main", embedded: true })); await flush(); });
  assert.deepEqual(labels(), ["Open image: a.png"]);
});

test("the tiles are named in the app's language", async () => {
  const english = await loadLocaleCatalog("en");
  for (const locale of SUPPORTED_LOCALES) {
    const catalog = await loadLocaleCatalog(locale);
    await act(async () => { setUp([user(), ...eight("/srv").map((path) => read(path)), says("Done.")]); root.render(h(I18nProvider, { key: locale, initialLocale: locale, persist: false, syncDocument: false }, h(Chat, { bot, threadId: "main" }))); await flush(); });
    assert.equal(labels()[0], catalog["chat.media.image.open"].replace("{name}", "shot-1.png"), locale);
    assert.match(labels()[3], /4/, locale);
    assert.doesNotMatch(labels()[3], /[{}#]/, locale);
    if (locale !== "en") for (const key of ["chat.media.image.open", "chat.media.image.showMore"]) assert.notEqual(catalog[key], english[key], `${locale} ${key}`);
  }
});
