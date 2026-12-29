import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk, isModule } from "./support.mts";
import { fileURLToPath } from "node:url";

// Real chat entries, React DOM, clipboard helper, signed-resource adapter and
// resource viewer. Only clipboard, RPC, HTTP and browser download are boundaries.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "https://chat-actions.test/", width: 390, height: 844, settings: { navigation: { disableChildFrameNavigation: true }, enableImageFileLoading: false } }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Text", "NodeFilter", "Event", "MouseEvent", "PointerEvent", "KeyboardEvent", "IntersectionObserver", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "history", "HTMLButtonElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "MutationObserver", "location", "DOMRect"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const matchMedia = window.matchMedia.bind(window);
window.matchMedia = (query) => matchMedia(query === "(max-width: 760px), (pointer: coarse)" ? "(max-width: 760px)" : query);
const actionStyle = document.createElement("style");
actionStyle.textContent = await readFile(new URL("../src/components/ChatMessageActions.css", import.meta.url), "utf8");
document.head.append(actionStyle);
const src = fileURLToPath(new URL("../src/", import.meta.url));
const chat = `${src}components/Chat.tsx`;
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "chat-actions-test", resolveId: (id) => id.endsWith("virtual:chat-actions-tests") ? "\0chat-actions-tests" : undefined,
    load: (id) => id === "\0chat-actions-tests" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { ChatActions, EntryView, AttachmentList } from ${JSON.stringify(chat)};
      export { Sidebar } from ${JSON.stringify(`${src}components/Sidebar.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { resetT3Features, t3Extensions } from ${JSON.stringify(`${src}lib/t3Extensions.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};
      export { resetAssetCopies } from ${JSON.stringify(`${src}lib/assetCopies.ts`)};
      export { resetCacheForTest } from ${JSON.stringify(`${src}lib/threadCache.ts`)};
      export { chatDraft } from ${JSON.stringify(`${src}lib/chatDrafts.ts`)};` : undefined,
    transform(code, id) {
      if (!isModule(id, chat)) return;
      const guest = 'import("./GuestShareDialog")';
      const guarded = code.replace(guest, `(globalThis.guestChunkAvailable() ? ${guest} : Promise.reject(new TypeError("Chunk unavailable")))`);
      return { code: `${guarded}\nexport { ChatActions, EntryView, AttachmentList };`, map: null };
    },
  }], ssr: { noExternal: true }, build: { ssr: "virtual:chat-actions-tests", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const entry = entryChunk(bundle);
assert.ok(entry);
const directory = await mkdtemp(join(tmpdir(), "bot-chat-actions-"));
const filename = join(directory, "components.mjs");
await writeFile(filename, entry.code);
const { createElement: h, act, createRoot, ChatActions, resetT3Features, t3Extensions, EntryView, AttachmentList, Sidebar, useApp, t3, resetAssetCopies, resetCacheForTest, chatDraft } = await import(pathToFileURL(filename).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true }); });

const bot = { slug: "example", name: "Example", mainThreadId: "main", workspaceRoot: "/workspace/example", shape: "blob", color: "gray" };
const file = { id: "file-example", type: "file", name: "report.pdf" };
const photo = { id: "photo-example", type: "image", name: "photo.png", previewUrl: "https://expired.example/old-thumbnail.png" };
let root, host, copied, copy, calls, rpc, fetches, fetchResponse, downloads, commands, dispatch;
const flush = () => new Promise((resolve) => setImmediate(resolve));
const defer = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const button = (label) => [...document.querySelectorAll("button")].find((element) => element.getAttribute("aria-label") === label || element.textContent.trim() === label);
const click = async (element) => { assert.ok(element, "control exists"); await act(async () => { element.click(); await flush(); }); };
const render = async (kind, text, attachments = [], threadId = "main", onCite = undefined) => act(async () => {
  root.render(h(EntryView, { entry: { kind, id: "message-example", at: "2026-01-01T00:00:00Z", text, attachments }, bot, threadId, accent: "monochrome", onOpenFile() {}, onCite }));
  await flush();
});
const renderAttachments = async (attachments) => act(async () => { root.render(h(AttachmentList, { attachments })); await flush(); });
const contextMenu = async (element) => {
  assert.ok(element, "message exists"); const event = new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 100 });
  await act(async () => element.dispatchEvent(event)); return event;
};
beforeEach(() => {
  window.happyDOM.setWindowSize({ width: 390, height: 844 });
  mock.restoreAll();
  // Nothing an earlier test kept may answer for this one: neither an object URL nor stored bytes.
  resetAssetCopies();
  resetCacheForTest();
  copied = []; calls = []; fetches = []; downloads = []; commands = [];
  dispatch = async () => ({ sequence: 1 });
  t3.dispatch = (command) => { commands.push(command); return dispatch(command); };
  copy = async (text) => { copied.push(text); };
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (text) => copy(text) } });
  rpc = async () => ({ relativeUrl: `/assets/current-${calls.length}` });
  t3.call = async (tag, payload) => { assert.equal(tag, "assets.createUrl"); calls.push({ tag, payload }); return rpc(tag, payload); };
  fetchResponse = () => new Response("Generic fixture contents", { status: 200 });
  globalThis.fetch = async (url) => { fetches.push(url); return fetchResponse(url); };
  mock.method(window.HTMLAnchorElement.prototype, "click", function () { downloads.push({ href: this.getAttribute("href"), name: this.download }); });
  useApp.setState({ bots: { example: bot }, historicalBots: {}, threads: {}, threadData: {}, toast: null });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); window.getSelection()?.removeAllRanges(); document.body.replaceChildren(); mock.restoreAll(); });

for (const kind of ["user", "bot"]) test(`${kind} message Copy uses its displayed text and confirms success`, async () => {
  const text = "  Original **formatting**\n\nSecond paragraph  \n";
  await render(kind, text); await click(button("Message actions")); await click(button("Copy message"));
  assert.deepEqual(copied, [kind === "user" ? text : "Original formatting\nSecond paragraph"]);
  assert.match(document.querySelector('[role="status"]').textContent, /Message copied/);
  assert.equal(document.activeElement, button("Message actions"));
});

test("a user message renders @Bot mentions as the bot chip", async () => {
  const max = { slug: "max", name: "Max", mainThreadId: "max-main", shape: "sphere", color: "teal" };
  useApp.setState({ bots: { example: bot, max } });
  await render("user", "Hola @Max, ping");
  const chips = [...document.querySelectorAll("button.bot-mention")];
  assert.equal(chips.length, 1);
  assert.equal(chips[0].getAttribute("aria-label"), "Open Max's chat");
  const bubble = host.querySelector('[data-message-body="plain"]');
  assert.equal(bubble.textContent, "Hola Max, ping");
  assert.doesNotMatch(bubble.textContent, /@Max/);
});

test("a user message does not turn @Maxine into a Max mention", async () => {
  const max = { slug: "max", name: "Max", mainThreadId: "max-main", shape: "sphere", color: "teal" };
  useApp.setState({ bots: { example: bot, max } });
  await render("user", "Hola @Maxine");
  assert.equal(document.querySelectorAll("button.bot-mention").length, 0);
  assert.match(host.textContent, /@Maxine/);
});

test("message context menu offers Copy and Escape restores focus without changing chat text", async () => {
  await render("bot", "A message to copy");
  const event = await contextMenu(host.querySelector(".bubble"));
  assert.equal(event.defaultPrevented, true);
  assert.ok(document.querySelector('[role="menu"]'));
  assert.equal(document.activeElement, button("Copy message"));
  await act(async () => window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  assert.equal(Boolean(document.querySelector('[role="menu"]')), false);
  assert.equal(document.activeElement, button("Message actions"));
  assert.match(host.textContent, /A message to copy/);
  assert.deepEqual(copied, []);
});

test("copy failures show a safe retry and do not claim success", async () => {
  copy = async () => { throw new Error("Private clipboard diagnostic"); };
  await render("bot", "Retry this message"); await click(button("Message actions")); await click(button("Copy message"));
  assert.match(document.querySelector('[role="alert"]').textContent, /Couldn't copy message.*Try again/);
  assert.doesNotMatch(document.body.textContent, /Private clipboard diagnostic|Message copied/);
  copy = async (text) => { copied.push(text); };
  await click(button("Copy message")); assert.deepEqual(copied, ["Retry this message"]);
  assert.match(document.querySelector('[role="status"]').textContent, /Message copied/);
});

test("same-turn copy clicks make one clipboard write and old completions cannot confirm changed text", async () => {
  const pending = defer(); copy = (text) => { copied.push(text); return pending.promise; };
  await render("bot", "Old text"); await click(button("Message actions"));
  const target = button("Copy message"); await act(async () => { target.click(); target.click(); });
  assert.deepEqual(copied, ["Old text"]);
  await render("bot", "Replacement text"); await act(async () => pending.resolve());
  assert.doesNotMatch(document.body.textContent, /Message copied/);
  copy = async (text) => { copied.push(text); };
  await click(button("Message actions")); await click(button("Copy message"));
  assert.deepEqual(copied, ["Old text", "Replacement text"]);
});

test("touch long-press opens Copy but scrolling cancels the gesture", async () => {
  await render("user", "Touch message"); const bubble = host.querySelector(".bubble");
  await longPress(bubble);
  assert.ok(button("Copy message"));
  await act(async () => window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" })));
  await act(async () => {
    touch("pointerdown", bubble, 20, 20);
    touch("pointermove", bubble, 20, 70);
    await new Promise((resolve) => setTimeout(resolve, 550));
  });
  assert.equal(Boolean(document.querySelector('[role="menu"]')), false);
  assert.deepEqual(copied, []);
});

test("interactive message links retain their own context menu", async () => {
  await render("bot", "[Original link](https://example.test/)");
  const event = await contextMenu(host.querySelector("a"));
  assert.equal(event.defaultPrevented, false);
  assert.equal(Boolean(document.querySelector('[role="menu"]')), false);
});

test("an attachment-only message offers file actions without an empty text-copy action", async () => {
  await render("user", "", [photo]);
  assert.equal(button("Message actions"), undefined);
  assert.ok(button("Open photo.png"));
  assert.ok(button("Download photo.png"));
  assert.deepEqual(copied, []);
});

for (const kind of ["user", "bot"]) test(`${kind} photo attachment opens a fresh signed preview and preserves the message`, async () => {
  await render(kind, "Keep this message mounted", [photo]);
  await click(button("Open photo.png"));
  assert.ok(document.querySelector('[role="dialog"]'));
  assert.equal(document.querySelector('[role="dialog"] img').getAttribute("src"), "/t3/assets/current-1");
  assert.deepEqual(calls[0].payload.resource, { _tag: "attachment", attachmentId: photo.id, disposition: "inline" });
  assert.deepEqual(fetches, [], "native media loads the signed URL without an extra JS prefetch");
  assert.match(host.textContent, /Keep this message mounted/);
  await click(button("Close"));
  assert.equal(Boolean(document.querySelector('[role="dialog"]')), false);
  assert.match(host.textContent, /Keep this message mounted/);
});

test("file attachments draw PDFs with pdf.js and report a file that isn't a PDF", async () => {
  await renderAttachments([file]); await click(button("Open report.pdf"));
  // pdf.js draws the PDF; a framed PDF stays blank in WebKit.
  assert.equal(Boolean(document.querySelector('[role="dialog"] iframe')), false);
  assert.deepEqual(fetches, ["/t3/assets/current-1"]);
  for (let tries = 0; tries < 50 && !document.querySelector('[role="alert"]'); tries++) await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.match(document.querySelector('[role="dialog"] [role="alert"]').textContent, /Couldn't open/);
  assert.equal(document.querySelector('[role="dialog"] a').getAttribute("href"), "/t3/assets/current-1", "the original file stays one click away");
});

test("attachment failures retry with a new signed URL and unsupported formats keep a real original-file action", async () => {
  let attempts = 0; fetchResponse = () => ++attempts === 1 ? new Response("Missing", { status: 404 }) : new Response("Binary fixture", { status: 200 });
  await renderAttachments([{ ...file, name: "archive.bin" }]); await click(button("Open archive.bin"));
  assert.match(document.querySelector('[role="alert"]').textContent, /Couldn't open/);
  await click(button("Retry"));
  assert.match(document.querySelector('[role="dialog"]').textContent, /Preview isn't available/);
  assert.equal(document.querySelector('[role="dialog"] a').getAttribute("href"), "/t3/assets/current-2");
  assert.equal(calls.length, 2);
});

test("Download uses the attachment disposition and handles signing failure with explicit retry", async () => {
  let attempts = 0; rpc = async () => { if (++attempts === 1) throw new Error("Private signing diagnostic"); return { relativeUrl: "/assets/fresh-download" }; };
  await renderAttachments([file]); await click(button("Download report.pdf"));
  assert.match(document.querySelector('[role="alert"]').textContent, /Couldn't download.*Try again/);
  assert.doesNotMatch(document.body.textContent, /Private signing diagnostic|Download started/);
  assert.deepEqual(downloads, []);
  await click(button("Download report.pdf"));
  assert.deepEqual(calls.map((call) => call.payload.resource), Array(2).fill({ _tag: "attachment", attachmentId: file.id, disposition: "attachment" }));
  assert.deepEqual(downloads, [{ href: "/t3/assets/fresh-download", name: file.name }]);
  assert.match(document.querySelector('[role="status"]').textContent, /Download started/);
});

for (const kind of ["user", "bot"]) for (const threadId of ["main", "child"]) test(`${kind} message marks its actual ${threadId} conversation unread with pending and success feedback`, async () => {
  const pending = defer(); dispatch = () => pending.promise;
  await render(kind, "Keep the original message", [], threadId); await click(button("Message actions"));
  const mark = button("Mark conversation as unread"); assert.ok(mark, "the real thread has an unread action");
  await act(async () => { mark.click(); mark.click(); });
  assert.deepEqual(commands, [{ type: "thread.mark-unread", threadId }]);
  assert.equal(mark.disabled, true);
  assert.match(document.querySelector('[role="status"]').textContent, /Marking conversation unread/);
  assert.deepEqual(useApp.getState().threads, {}, "command dispatch never invents a read watermark");
  await act(async () => pending.resolve({ sequence: 1 }));
  assert.equal(Boolean(document.querySelector('[role="menu"]')), false);
  assert.match(document.querySelector('[role="status"]').textContent, /Conversation marked as unread/);
  assert.match(host.textContent, /Keep the original message/);
  assert.equal(document.activeElement, button("Message actions"));
  assert.deepEqual(copied, []);
});

test("mark-unread failures retain the menu and offer an explicit safe retry", async () => {
  dispatch = async () => { throw new Error("Private transport diagnostic"); };
  await render("bot", "Retain this message"); await click(button("Message actions")); await click(button("Mark conversation as unread"));
  assert.match(document.querySelector('[role="alert"]').textContent, /Couldn't mark conversation as unread/);
  assert.doesNotMatch(document.body.textContent, /Private transport diagnostic|Conversation marked as unread/);
  dispatch = async () => ({ sequence: 2 });
  await click(button("Retry marking conversation as unread"));
  assert.deepEqual(commands, Array(2).fill({ type: "thread.mark-unread", threadId: "main" }));
  assert.match(document.querySelector('[role="status"]').textContent, /Conversation marked as unread/);
});

test("an old unread command cannot confirm success in a different owning thread", async () => {
  const pending = defer(); dispatch = () => pending.promise;
  await render("bot", "Same text"); await click(button("Message actions")); await click(button("Mark conversation as unread"));
  await render("bot", "Same text", [], "child"); await act(async () => pending.resolve({ sequence: 1 }));
  assert.doesNotMatch(document.body.textContent, /Conversation marked as unread/);
  dispatch = async () => ({ sequence: 2 });
  await click(button("Message actions")); await click(button("Mark conversation as unread"));
  assert.deepEqual(commands, [{ type: "thread.mark-unread", threadId: "main" }, { type: "thread.mark-unread", threadId: "child" }]);
  assert.match(document.querySelector('[role="status"]').textContent, /Conversation marked as unread/);
});

test("message menu keyboard navigation reaches Copy, Mark as unread and Select Text", async () => {
  await render("user", "Keyboard message"); await click(button("Message actions"));
  const key = async (value) => act(async () => document.activeElement.dispatchEvent(new window.KeyboardEvent("keydown", { key: value, bubbles: true })));
  const focused = () => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent.trim();
  await key("ArrowDown"); assert.equal(focused(), "Select Text");
  await key("Home"); assert.equal(focused(), "Mark conversation as unread");
  await key("End"); assert.equal(focused(), "Select Text");
  await key("ArrowUp"); assert.equal(focused(), "Copy message");
});

test("the existing sidebar reports a rejected unread command instead of swallowing it", async () => {
  dispatch = async () => { throw new Error("This conversation has no completed run to mark unread."); };
  await act(async () => root.render(h(Sidebar, { wide: true })));
  await contextMenu(host.querySelector(".bot-row")); await click(button("Mark as Unread"));
  assert.deepEqual(commands, [{ type: "thread.mark-unread", threadId: "main" }]);
  assert.equal(useApp.getState().toast, "This conversation has no completed run to mark unread.");
});

test("Copy reads rendered Markdown DOM, keeps visible labels and emits math once without tool controls", async () => {
  await render("bot", "# Heading\n\nA **bold** [visible link](https://example.test/) and `inline code`.\n\n```ts\nconst value = 1;\n  console.log(value);\n```\n\nMath $\\frac{3}{4}=0.75$.");
  await click(button("Copy code"));
  await act(async () => { host.querySelector("h1").textContent = "Actual rendered heading"; });
  await click(button("Message actions")); await click(button("Copy message"));
  const plain = copied[1];
  assert.match(plain, /^Actual rendered heading\n/);
  assert.match(plain, /A bold visible link and inline code\./);
  assert.match(plain, /const value = 1;/);
  assert.match(plain, /console\.log\(value\);/);
  assert.equal(plain.split("\\frac{3}{4}=0.75").length - 1, 1);
  assert.doesNotMatch(plain, /Copy code|Code copied|Copied|Mark as unread|Select Text|```|\*\*|https:\/\/example/);
  assert.equal(document.querySelector('[inert][aria-hidden="true"]'), null, "temporary copy DOM is removed");
});

test("Copy omits table filter toolbar and scroll hint while keeping table cells", async () => {
  await render("bot", "| Item | Price |\n| --- | --- |\n| Pear | $30 |\n| Apple | $10 |\n| Plum | $20 |\n| Fig | $5 |");
  await click(button("Message actions")); await click(button("Copy message"));
  const plain = copied.at(-1) ?? "";
  assert.match(plain, /Apple/);
  assert.match(plain, /\$10/);
  assert.doesNotMatch(plain, /4 \/ 4|Filter table|Scroll horizontally/);
});

test("Select Text selects the existing rendered message and leaves the browser context menu available", async () => {
  await render("bot", "# Selection heading\n\nSome **bold** text.");
  const body = host.querySelector("[data-message-body]");
  assert.notEqual(window.getComputedStyle(body).userSelect, "none", "mobile text remains selectable");
  await click(button("Message actions")); await click(button("Select Text"));
  const selection = window.getSelection();
  assert.equal(selection.isCollapsed, false);
  assert.equal(selection.getRangeAt(0).commonAncestorContainer === body, true);
  assert.match(selection.toString(), /Selection heading/); assert.match(selection.toString(), /Some bold text/);
  assert.equal(Boolean(document.querySelector('[role="menu"]')), false);
  assert.equal(host.querySelector(".chat-message-actions").getAttribute("data-selecting"), "true");
  assert.equal(window.getComputedStyle(body).userSelect, "text");
  assert.equal((await contextMenu(host.querySelector(".bubble"))).defaultPrevented, false);
  assert.match(document.querySelector('[role="status"]').textContent, /Message text selected/);
  await act(async () => window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  assert.equal(selection.rangeCount, 0);
  assert.equal(host.querySelector(".chat-message-actions").getAttribute("data-selecting"), "false");
  assert.equal(document.activeElement?.getAttribute("aria-label"), "Message actions");
});

test("browser Copy on an inline selection uses only selected rendered text", async () => {
  await render("bot", "Choose **this part** and leave the rest.");
  await click(button("Message actions")); await click(button("Select Text"));
  const selected = host.querySelector("strong"); const range = document.createRange(); range.selectNodeContents(selected);
  const selection = window.getSelection(); await act(async () => { selection.removeAllRanges(); selection.addRange(range); });
  const clipboardData = new window.DataTransfer();
  const event = new window.ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData });
  await act(async () => selected.dispatchEvent(event));
  assert.equal(event.defaultPrevented, true);
  assert.equal(clipboardData.getData("text/plain"), "this part");
  assert.deepEqual(copied, [], "native clipboard event has no extra full-message clipboard write");
});

// A mouse drag that starts in the message; the button counts even when it is released outside.
const drag = async (element) => act(async () => {
  element.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
  document.body.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true, pointerType: "mouse" }));
});
test("one selection bar appears for a selection inside a message and hands over only the selected text", async () => {
  const cited = [];
  await render("bot", "Choose **this part** and leave the rest.", [], "main", (text) => cited.push(text));
  assert.equal(Boolean(document.querySelector(".chat-selection-bar")), false);
  const selected = host.querySelector("strong"); const range = document.createRange(); range.selectNodeContents(selected);
  const selection = window.getSelection(); await act(async () => { selection.removeAllRanges(); selection.addRange(range); });
  await drag(selected);
  const bars = document.querySelectorAll(".chat-selection-bar");
  assert.equal(bars.length, 1, "one floating bar, never stacked");
  const bar = bars[0] as HTMLElement;
  assert.equal(bar.getAttribute("role"), "toolbar");
  assert.equal(bar.getAttribute("aria-label"), "Selection actions");
  assert.equal(Boolean(document.querySelector(".chat-message-cite, .chat-message-cite-bar, .chat-message-quote-direct")), false, "the old stacked bars are gone");
  assert.equal(bar.style.transform, "", "no hardcoded translate lift");
  await click(bar.querySelector(".chat-selection-cite"));
  assert.deepEqual(cited, ["this part"]);
  assert.equal(selection.rangeCount, 0); assert.equal(Boolean(document.querySelector(".chat-selection-bar")), false);
  await act(async () => { selection.removeAllRanges(); selection.addRange(range); });
  await drag(selected);
  assert.ok(document.querySelector(".chat-selection-bar"));
  await act(async () => window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  assert.equal(Boolean(document.querySelector(".chat-selection-bar")), false, "Escape dismisses the bar with the selection");
  assert.deepEqual(cited, ["this part"]);
});

test("a message without Cite offers no Cite button for its selection", async () => {
  await render("bot", "Choose **this part** and leave the rest.");
  const selected = host.querySelector("strong"); const range = document.createRange(); range.selectNodeContents(selected);
  const selection = window.getSelection(); await act(async () => { selection.removeAllRanges(); selection.addRange(range); });
  await drag(selected);
  assert.equal(Boolean(document.querySelector(".chat-selection-cite")), false);
  assert.equal(Boolean(document.querySelector(".chat-selection-bar")), false);
});

test("a selection bar with both actions keeps one toolbar on desktop and stays inside the viewport", async () => {
  window.happyDOM.setWindowSize({ width: 1200, height: 900 });
  const cited = [], replies = [];
  await act(async () => { root.render(h(EntryView, { entry: { kind: "bot", id: "message-example", at: "2026-01-01T00:00:00Z", text: "Choose **this part** and leave the rest.", attachments: [] }, bot, threadId: "main", accent: "monochrome", onOpenFile() {}, onCite: (text) => cited.push(text), onReply: (...args) => replies.push(args) })); await flush(); });
  const selected = host.querySelector("strong"); const range = document.createRange(); range.selectNodeContents(selected);
  // The selection sits at the bottom edge: the bar must flip above it instead of clipping off-screen.
  mock.method(window.Range.prototype, "getClientRects", () => [{ left: 900, right: 1100, top: 850, bottom: 880 }]);
  mock.method(window.Range.prototype, "getBoundingClientRect", () => ({ left: 900, right: 1100, top: 850, bottom: 880 }));
  const selection = window.getSelection(); await act(async () => { selection.removeAllRanges(); selection.addRange(range); });
  await drag(selected);
  const bars = document.querySelectorAll(".chat-selection-bar");
  assert.equal(bars.length, 1);
  const bar = bars[0] as HTMLElement;
  assert.equal(bar.getAttribute("data-mobile"), "false");
  assert.equal(Boolean(bar.querySelector(".chat-selection-preview")), false, "desktop stays compact");
  assert.equal(Boolean(bar.querySelector(".chat-selection-dismiss")), false);
  assert.ok(bar.querySelector(".chat-selection-reply")); assert.ok(bar.querySelector(".chat-selection-cite"));
  const top = Number.parseFloat(bar.style.top), left = Number.parseFloat(bar.style.left);
  assert.ok(top >= 4 && top + 42 <= 900, `bar stays inside the viewport vertically: ${top}`);
  assert.ok(left >= 8 && left + 250 <= 1200, `bar stays inside the viewport horizontally: ${left}`);
  const press = new window.PointerEvent("pointerdown", { bubbles: true, cancelable: true });
  await act(async () => bar.querySelector(".chat-selection-reply").dispatchEvent(press));
  assert.equal(press.defaultPrevented, true, "pressing a toolbar button never clears the selection first");
  await click(bar.querySelector(".chat-selection-reply"));
  assert.deepEqual(replies, [["this part", "message-example", true]]);
  assert.deepEqual(cited, []);
  assert.equal(selection.rangeCount, 0); assert.equal(Boolean(document.querySelector(".chat-selection-bar")), false);
});

// Layout the DOM can't do: where the finger lands in the text, and where the sentence sits.
const touchAt = (word, rects = [{ left: 0, right: 390, top: 0, bottom: 300 }]) => {
  const node = [...host.querySelectorAll("[data-message-body] *, [data-message-body]")].flatMap((element) => [...element.childNodes]).find((child) => child.nodeType === 3 && child.textContent.includes(word));
  assert.ok(node, `text "${word}" is rendered`);
  document.caretPositionFromPoint = () => ({ offsetNode: node, offset: node.textContent.indexOf(word), getClientRect: () => null });
  mock.method(window.Range.prototype, "getClientRects", () => rects);
  mock.method(window.Range.prototype, "getBoundingClientRect", () => ({ left: 12, right: 300, top: 100, bottom: 120 }));
  const buzz = []; Object.defineProperty(navigator, "vibrate", { configurable: true, value: (ms) => buzz.push(ms) });
  return buzz;
};
const touch = (type, element, x, y, pointerId = 1) => element.dispatchEvent(new window.PointerEvent(type, { bubbles: true, cancelable: true, pointerType: "touch", pointerId, isPrimary: pointerId === 1, clientX: x, clientY: y }));
const longPress = async (element, contextMenuFirst = false) => act(async () => {
  touch("pointerdown", element, 20, 20);
  if (contextMenuFirst) element.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
  await new Promise((resolve) => setTimeout(resolve, 550));
});
afterEach(() => { delete document.caretPositionFromPoint; delete navigator.vibrate; Reflect.deleteProperty(window, "visualViewport"); });

for (const contextMenuFirst of [false, true]) test(`a long press on a Bot reply selects the sentence and opens the menu under it, with Cite sentence first${contextMenuFirst ? " (contextmenu before the timer)" : ""}`, async () => {
  const cited = [];
  await render("bot", "First one here. Second **bold** part here. Third.", [], "main", (text) => cited.push(text));
  const buzz = touchAt("Second"); const bubble = host.querySelector(".bubble");
  await longPress(bubble, contextMenuFirst);
  assert.equal(window.getSelection().toString(), "Second bold part here.");
  assert.deepEqual(buzz, [10], "one short buzz per long press");
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  assert.equal(menu.getAttribute("data-mobile"), "false", "a popover under the sentence, not the bottom sheet");
  assert.equal(menu.style.top, "128px");
  assert.equal(menu.querySelector('[role="menuitem"]').textContent, "Cite sentence");
  assert.ok(button("Copy message"), "the usual items stay");
  const late = new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }); await act(async () => bubble.dispatchEvent(late));
  assert.equal(late.defaultPrevented, false, "the browser owns context actions over an active selection");
  await click(button("Cite sentence"));
  assert.deepEqual(cited, ["Second bold part here."]);
  assert.equal(Boolean(document.querySelector('[role="menu"]')), false); assert.equal(window.getSelection().rangeCount, 0);
});

test("a long-pressed sentence can be the reply, with its message as the origin", async () => {
  const replies = [];
  await act(async () => {
    root.render(h(EntryView, { entry: { kind: "bot", id: "message-example", at: "2026-01-01T00:00:00Z", text: "First one here. Second part here. Third.", attachments: [] }, bot, threadId: "main", accent: "monochrome", onOpenFile() {}, onCite() {}, onReply: (...args) => replies.push(args) }));
    await flush();
  });
  touchAt("Second");
  await longPress(host.querySelector(".bubble"));
  await click(button("Reply to selection"));
  assert.deepEqual(replies, [["Second part here.", "message-example", true]]);
  assert.equal(window.getSelection().rangeCount, 0);
});

test("an active selection is not replaced by another long press", async () => {
  await render("bot", "First sentence. Second sentence.", [], "main", () => {});
  touchAt("First");
  const bubble = host.querySelector(".bubble");
  await longPress(bubble);
  assert.equal(window.getSelection().toString(), "First sentence.");
  touchAt("Second");
  await longPress(bubble);
  assert.equal(window.getSelection().toString(), "First sentence.");
});

test("a long press near the composer opens the menu above the sentence, and one off the text keeps the sheet", async () => {
  await render("bot", "Only sentence.", [], "main", () => {});
  touchAt("Only"); mock.method(window.Range.prototype, "getBoundingClientRect", () => ({ left: 12, right: 300, top: 700, bottom: 720 }));
  await longPress(host.querySelector(".bubble"));
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  assert.equal(menu.style.top, ""); assert.ok(menu.style.bottom, "anchored above the sentence");
  await act(async () => window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" })));
  assert.equal(Boolean(document.querySelector('[role="menu"]')), false);
  window.getSelection().removeAllRanges();
  touchAt("Only", [{ left: 100, right: 200, top: 100, bottom: 120 }]);
  await longPress(host.querySelector(".bubble"));
  assert.equal(document.querySelector('[role="menu"]').getAttribute("data-mobile"), "true", "the press missed the text: today's sheet");
  assert.equal(button("Cite sentence"), undefined); assert.equal(window.getSelection().rangeCount, 0);
});

test("a short viewport keeps Cite within reach, even at the last character, and clears its menu with the selection", async () => {
  const viewport = Object.assign(new window.EventTarget(), { width: 390, height: 844, offsetLeft: 0, offsetTop: 0 });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  await render("bot", "Only sentence.", [], "main", () => {});
  touchAt("Only");
  const node = host.querySelector("p").firstChild;
  document.caretPositionFromPoint = () => ({ offsetNode: node, offset: node.textContent.length, getClientRect: () => null });
  mock.method(window.Range.prototype, "getBoundingClientRect", () => ({ left: 12, right: 300, top: 120, bottom: 145 }));
  await longPress(host.querySelector(".bubble"));
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  assert.equal(menu.style.top, "153px");
  assert.equal(menu.style.maxHeight, "683px");
  await act(async () => {
    viewport.height = 445;
    viewport.dispatchEvent(new window.Event("resize"));
  });
  assert.equal(menu.style.maxHeight, "284px");
  assert.equal(window.getSelection().toString(), "Only sentence.");
  assert.ok(button("Cite sentence"));
  await act(async () => { window.getSelection().removeAllRanges(); await flush(); });
  assert.equal(Boolean(document.querySelector('[role="menu"]')), false);
});

test("an active code selection retains native context actions", async () => {
  await render("bot", "Inline `snippet`.\n\n```\nconst value = 1;\n```", [], "main", () => {});
  await click(button("Message actions")); await click(button("Select Text"));
  const selected = window.getSelection().toString();
  await longPress(host.querySelector("pre code"));
  assert.equal(window.getSelection().toString(), selected);
  assert.equal(Boolean(document.querySelector('[role="menu"]')), false);
  assert.equal((await contextMenu(host.querySelector("pre code"))).defaultPrevented, false);
});

test("without a Reply handler, swiping a Bot reply to the right cites all of it; short or vertical moves don't", async () => {
  const cited = [];
  await render("bot", "Whole **reply** text.", [], "main", (text) => cited.push(text));
  const bubble = host.querySelector(".bubble"), wrapper = document.querySelector<HTMLElement>(".chat-message-actions");
  const swipe = async (points) => act(async () => { touch("pointerdown", bubble, 20, 20); for (const [x, y] of points) touch("pointermove", bubble, x, y); const [x, y] = points.at(-1); touch("pointerup", bubble, x, y); });
  await swipe([[40, 22], [70, 24]]);
  await swipe([[100, 24], [24, 24]]);
  assert.deepEqual(cited, []);
  await act(async () => { touch("pointerdown", bubble, 20, 20); touch("pointermove", bubble, 60, 22); touch("pointermove", bubble, 100, 24); });
  assert.equal(wrapper.style.transform, "translateX(72px)", "the reply follows the finger, up to a limit");
  await act(async () => touch("pointerup", bubble, 100, 24));
  assert.equal(wrapper.style.transform, "");
  assert.deepEqual(cited, ["Whole reply text."]);
  await swipe([[22, 40], [100, 44]]);
  assert.equal(cited.length, 1, "a vertical start is a scroll, not a swipe");
  await act(async () => { touch("pointerdown", bubble, 20, 20); touch("pointermove", bubble, 100, 24); touch("pointercancel", bubble, 100, 24); });
  assert.equal(cited.length, 1, "the browser taking the gesture cancels it"); assert.equal(wrapper.style.transform, "");
  await act(async () => {
    touch("pointerdown", bubble, 20, 20); touch("pointermove", bubble, 100, 24);
    touch("pointerdown", document.body, 30, 20, 2); touch("pointerup", bubble, 100, 24);
  });
  assert.equal(cited.length, 1, "a second finger outside the message cancels the swipe"); assert.equal(wrapper.style.transform, "");
  await render("user", "My own message.", [], "main", (text) => cited.push(text));
  const mine = host.querySelector(".bubble");
  await act(async () => { touch("pointerdown", mine, 20, 20); touch("pointermove", mine, 100, 22); touch("pointerup", mine, 100, 22); });
  assert.equal(cited.length, 1, "user messages don't swipe");
});

test("swiping a Bot reply to the right replies with all of it through the Reply chip, leaving the draft and its own text alone", async () => {
  const cited = [], draft = chatDraft(bot, "swipe");
  draft.setText("Half-typed answer");
  await act(async () => { draft.setReply({ text: "An older quoted message", threadId: "swipe", itemId: "message-older" }); });
  await act(async () => {
    root.render(h(EntryView, { entry: { kind: "bot", id: "message-example", at: "2026-01-01T00:00:00Z", text: "Whole **reply** text.\n\nA second paragraph.", attachments: [] }, bot, threadId: "swipe", accent: "monochrome", onOpenFile() {}, onCite: (text) => cited.push(text), onReply: (text, itemId, partial) => draft.setReply({ text, threadId: "swipe", itemId, ...(partial ? { replyPart: true } : {}) }) }));
    await flush();
  });
  const bubble = host.querySelector(".bubble");
  await act(async () => { touch("pointerdown", bubble, 20, 20); touch("pointermove", bubble, 60, 22); touch("pointermove", bubble, 100, 24); touch("pointerup", bubble, 100, 24); });
  const { text, replyTo } = draft.getSnapshot();
  assert.equal(replyTo.text, "Whole reply text.\nA second paragraph.", "the rendered message becomes the chip's quote");
  assert.equal(replyTo.itemId, "message-example", "the chip keeps the origin message");
  assert.equal(replyTo.threadId, "swipe");
  assert.equal(replyTo.replyPart, undefined, "the whole message is a quote, not a part");
  assert.equal(cited.length, 0, "Reply is used instead of Cite when both are offered");
  assert.equal(text, "Half-typed answer", "what was already typed in the composer stays");
  assert.equal(`${text}${replyTo.text}`.includes("> "), false, "nothing is dumped into the composer as a raw quote");
  await act(async () => { draft.setReply(null); draft.setText(""); });
  assert.equal(draft.getSnapshot().replyTo, null, "one tap on the chip's close drops it");
});

test("on phones one bar above the composer previews the selection with Reply, Cite and a dismiss", async () => {
  const cited = [], replies = [];
  const view = document.createElement("section"); view.className = "chat-view"; document.body.append(view); view.append(host);
  const composer = document.createElement("div"); composer.className = "composer-shell"; view.append(composer);
  mock.method(composer, "getBoundingClientRect", () => ({ left: 16, width: 358, top: 760, bottom: 820 }));
  await act(async () => { root.render(h(EntryView, { entry: { kind: "bot", id: "message-example", at: "2026-01-01T00:00:00Z", text: "Choose **this  part** and leave the rest.", attachments: [] }, bot, threadId: "main", accent: "monochrome", onOpenFile() {}, onCite: (text) => cited.push(text), onReply: (...args) => replies.push(args) })); await flush(); });
  const selected = host.querySelector("strong"); const range = document.createRange(); range.selectNodeContents(selected);
  const selection = window.getSelection(); await act(async () => { selection.removeAllRanges(); selection.addRange(range); });
  await drag(selected);
  const bars = document.querySelectorAll(".chat-selection-bar");
  assert.equal(bars.length, 1, "one bar: no separate Reply bar stacked on Cite");
  const bar = bars[0] as HTMLElement;
  assert.equal(bar.getAttribute("data-mobile"), "true");
  assert.equal(bar.querySelector(".chat-selection-preview").textContent, "this part");
  assert.equal(bar.style.left, "16px"); assert.equal(bar.style.width, "358px"); assert.equal(bar.style.bottom, `${document.documentElement.clientHeight - 760 + 6}px`);
  assert.ok(button("Reply to selection")); assert.ok(button("Cite"));
  const dismiss = bar.querySelector(".chat-selection-dismiss");
  assert.equal(dismiss.getAttribute("aria-label"), "Clear selection");
  await click(bar.querySelector(".chat-selection-reply"));
  assert.deepEqual(replies, [["this  part", "message-example", true]]);
  assert.equal(Boolean(document.querySelector(".chat-selection-bar")), false);
  // Select again and Cite from the same bar.
  await act(async () => { selection.removeAllRanges(); selection.addRange(range); });
  await drag(selected);
  await click(document.querySelector(".chat-selection-cite"));
  assert.equal(cited.length, 1); assert.match(cited[0], /^this +part$/); assert.equal(Boolean(document.querySelector(".chat-selection-bar")), false);
  // Dismiss leaves the text alone and clears the selection.
  await act(async () => { selection.removeAllRanges(); selection.addRange(range); });
  await drag(selected);
  await click(document.querySelector(".chat-selection-dismiss"));
  assert.equal(selection.rangeCount, 0); assert.equal(Boolean(document.querySelector(".chat-selection-bar")), false);
  assert.deepEqual(replies, [["this  part", "message-example", true]]);
});

test("native selection Copy also excludes code controls and duplicate KaTeX trees", async () => {
  await render("bot", "```js\nconst answer = 42;\n```\n\nAnswer $x^2$.");
  await click(button("Copy code"));
  await click(button("Message actions")); await click(button("Select Text"));
  const clipboardData = new window.DataTransfer();
  const event = new window.ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData });
  await act(async () => host.querySelector("[data-message-body]").dispatchEvent(event));
  const plain = clipboardData.getData("text/plain");
  assert.match(plain, /const answer = 42;/); assert.match(plain, /Answer x\^2\./);
  assert.doesNotMatch(plain, /Copied|Code copied|Copy code|Select Text/);
  assert.equal(plain.split("x^2").length - 1, 1);
});

test("mobile actions form a bottom sheet with supported groups and dismiss without click-through", async () => {
  await render("bot", "Mobile actions"); await click(button("Message actions"));
  const menu = document.querySelector('[role="menu"]');
  assert.equal(window.getComputedStyle(menu).bottom, "0px");
  assert.equal(window.getComputedStyle(menu).left, "0px");
  assert.equal(document.body.style.overflow, "hidden");
  assert.deepEqual([...menu.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent.trim()), ["Mark as unread", "Copy", "Select Text"]);
  assert.equal(menu.querySelectorAll('[role="group"]').length, 3);
  assert.equal(menu.querySelectorAll('[aria-label="Reactions"] button').length, 12);
  const backdrop = document.querySelector(".chat-message-action-backdrop");
  await act(async () => backdrop.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true })));
  assert.equal(Boolean(document.querySelector('[role="menu"]')), true, "the backdrop survives until its click consumes the gesture");
  await click(backdrop);
  assert.equal(Boolean(document.querySelector('[role="menu"]')), false);
  assert.equal(document.body.style.overflow, ""); assert.deepEqual(commands, []);
});

test("desktop keeps the anchored action menu and does not lock page scrolling", async () => {
  window.happyDOM.setWindowSize({ width: 1200, height: 900 });
  await render("bot", "Desktop actions"); await contextMenu(host.querySelector(".bubble"));
  const menu = document.querySelector('[role="menu"]');
  assert.equal(window.getComputedStyle(menu).left, "100px"); assert.equal(window.getComputedStyle(menu).top, "100px");
  assert.equal(window.getComputedStyle(button("Close message actions")).display, "none");
  assert.equal(document.body.style.overflow, "");
  await click(button("Copy message")); assert.deepEqual(copied, ["Desktop actions"]);
});

const replyEntry = (text, extra = {}) => ({ kind: "user", id: "origin-1", at: "2026-01-01T00:00:00Z", text, attachments: [], ...extra });
const openSheet = async () => {
  await click(button("Message actions")); await click(button("Quote part"));
  return document.querySelector<HTMLTextAreaElement>('[aria-label="Message text to select"]');
};

test("Reply to part opens focused on the message with one-tap sentence, paragraph and all picks", async () => {
  const replies = [];
  await act(async () => { root.render(h(EntryView, { entry: replyEntry("First sentence. Second sentence.\n\nOther paragraph."), bot, threadId: "main", accent: "monochrome", onOpenFile() {}, onReply: (...args) => replies.push(args) })); await flush(); });
  await click(button("Message actions")); await click(button("Quote part"));
  const dialog = document.querySelector('[role="dialog"]');
  const title = document.getElementById(dialog.getAttribute("aria-labelledby"));
  assert.equal(title.textContent, "Reply to part");
  assert.equal(document.querySelector(".quote-selection-instruction").textContent, "Select the text you want to reply to. Use touch handles, or Shift + arrow keys.");
  const field = document.querySelector<HTMLTextAreaElement>('[aria-label="Message text to select"]');
  assert.ok(field);
  assert.equal(document.activeElement, field, "the text control opens focused");
  assert.equal(field.getAttribute("inputmode"), "none", "a read-only selection surface never raises the virtual keyboard");
  assert.equal(field.getAttribute("aria-describedby"), document.querySelector(".quote-selection-instruction").id, "the instruction describes the control");
  const sheetCss = await readFile(new URL("../src/components/QuoteSelectionSheet.css", import.meta.url), "utf8");
  assert.match(sheetCss, /\.quote-selection-text \{[^}]*font-size: max\(16px, 1em\)/, "16px stops iOS Safari zooming the field");
  const quick = document.querySelector(".quote-selection-quick");
  assert.equal(quick.getAttribute("role"), "group");
  assert.equal(quick.getAttribute("aria-label"), "Quick selection");
  assert.deepEqual([...quick.querySelectorAll("button")].map((item) => item.textContent), ["Sentence", "Paragraph", "All"]);
  const choose = (label) => click([...quick.querySelectorAll("button")].find((item) => item.textContent === label));
  const confirm = button("Quote selection");
  assert.equal(confirm.disabled, true);
  await choose("Sentence");
  assert.equal(field.value.slice(field.selectionStart, field.selectionEnd), "First sentence.");
  assert.equal(document.querySelector(".quote-selection-preview").textContent, "First sentence.");
  assert.equal(confirm.disabled, false);
  assert.equal(confirm.hasAttribute("aria-describedby"), false, "the empty hint only describes a disabled confirm");
  await choose("Paragraph");
  assert.equal(field.value.slice(field.selectionStart, field.selectionEnd), "First sentence. Second sentence.");
  await choose("All");
  assert.equal(field.selectionStart, 0); assert.equal(field.selectionEnd, field.value.length);
  assert.equal(document.querySelector(".quote-selection-preview").textContent, "First sentence. Second sentence.\n\nOther paragraph.");
  await click(confirm);
  assert.deepEqual(replies, [["First sentence. Second sentence.\n\nOther paragraph.", "origin-1", true]]);
  assert.equal(Boolean(document.querySelector('[role="dialog"]')), false);
  assert.equal(document.activeElement, button("Message actions"), "confirming returns focus to the actions trigger");
});

test("Reply to part confirms with Cmd or Ctrl and Enter and returns focus on cancel", async () => {
  const replies = [];
  await act(async () => { root.render(h(EntryView, { entry: replyEntry("First sentence. Second sentence."), bot, threadId: "main", accent: "monochrome", onOpenFile() {}, onReply: (...args) => replies.push(args) })); await flush(); });
  let field = await openSheet();
  await click(button("Sentence"));
  await act(async () => { field.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true })); });
  assert.deepEqual(replies, [["First sentence.", "origin-1", true]]);
  assert.equal(Boolean(document.querySelector('[role="dialog"]')), false);
  assert.equal(document.activeElement, button("Message actions"));
  field = await openSheet();
  await click(button("All"));
  await act(async () => { field.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true })); await flush(); });
  assert.deepEqual(replies.at(-1), ["First sentence. Second sentence.", "origin-1", true]);
  field = await openSheet();
  await act(async () => field.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  assert.equal(Boolean(document.querySelector('[role="dialog"]')), true, "plain Enter cannot confirm an empty or unselected sheet");
  await click(button("Cancel"));
  assert.equal(Boolean(document.querySelector('[role="dialog"]')), false);
  assert.equal(document.activeElement, button("Message actions"), "cancelling returns focus to the actions trigger");
  assert.equal(replies.length, 2);
});

test("Reply to part preselects the message text the user already selected", async () => {
  const replies = [];
  await act(async () => { root.render(h(EntryView, { entry: replyEntry("First one here. Second **bold** part here. Third.", { kind: "bot" }), bot, threadId: "main", accent: "monochrome", onOpenFile() {}, onCite: () => {}, onReply: (...args) => replies.push(args) })); await flush(); });
  touchAt("Second");
  await longPress(host.querySelector(".bubble"));
  assert.equal(window.getSelection().toString(), "Second bold part here.");
  await click(button("Quote part"));
  const field = document.querySelector<HTMLTextAreaElement>('[aria-label="Message text to select"]');
  assert.equal(field.value.slice(field.selectionStart, field.selectionEnd), "Second bold part here.", "the sheet opens on the selection");
  assert.equal(document.querySelector(".quote-selection-preview").textContent, "Second bold part here.");
  assert.equal(button("Quote selection").disabled, false);
  await click(button("Quote selection"));
  assert.deepEqual(replies, [["Second bold part here.", "origin-1", true]]);
  assert.equal(document.activeElement, button("Message actions"));
});

test("Reply to part announces a settled character count and never narrates the visible preview", async () => {
  const replies = [];
  await act(async () => { root.render(h(EntryView, { entry: replyEntry("First sentence. Second sentence."), bot, threadId: "main", accent: "monochrome", onOpenFile() {}, onReply: (...args) => replies.push(args) })); await flush(); });
  const field = await openSheet();
  const preview = document.querySelector(".quote-selection-preview");
  assert.equal(preview.hasAttribute("aria-live"), false, "the visible preview stays quiet while a handle moves");
  const live = document.querySelector('.quote-selection-footer [aria-live="polite"]');
  assert.ok(live);
  assert.equal(live.className, "sr-only");
  await click(button("Sentence"));
  assert.equal(live.textContent, "", "the count waits for the selection to rest");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 500)); });
  assert.equal(live.textContent, "15 characters selected");
  await act(async () => { field.setSelectionRange(0, field.value.length); field.dispatchEvent(new window.KeyboardEvent("keyup", { bubbles: true })); });
  assert.equal(live.textContent, "15 characters selected", "a new drag does not interrupt the last announcement");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 500)); });
  assert.equal(live.textContent, `${field.value.length} characters selected`);
  await act(async () => { field.setSelectionRange(0, 0); field.dispatchEvent(new window.KeyboardEvent("keyup", { bubbles: true })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 500)); });
  assert.equal(live.textContent, "No text selected");
  const confirm = button("Quote selection");
  assert.equal(confirm.disabled, true);
  const hint = document.getElementById(confirm.getAttribute("aria-describedby"));
  assert.equal(hint.className, "sr-only");
  assert.equal(hint.textContent, "No text selected");
  assert.equal(preview.textContent, "No text selected");
});

test("a quoted reply chip keeps its visible quote as the accessible name and only reports a failed jump", async () => {
  const jumps = [];
  const quote = { text: "Quoted origin message", threadId: "origin-thread", itemId: "origin-1" };
  await act(async () => { root.render(h(EntryView, { entry: { kind: "user", id: "reply-1", at: "2026-01-01T00:00:00Z", text: "Answer", replyTo: quote, attachments: [] }, bot, threadId: "main", accent: "monochrome", onOpenFile() {}, onJump: (value) => jumps.push(value) })); await flush(); });
  const chip = host.querySelector("button.chat-reply-chip");
  assert.ok(chip);
  assert.equal(chip.textContent, "Quoted origin message");
  assert.equal(chip.hasAttribute("aria-label"), false, "the visible quote is the name, so speech input can say it");
  assert.equal(chip.getAttribute("aria-description"), "Jump to quoted message");
  await click(chip);
  assert.deepEqual(jumps, [quote]);
  assert.doesNotMatch(host.textContent, /Original message unavailable/, "nothing is unavailable until a jump fails");
  await act(async () => { root.render(h(EntryView, { entry: { kind: "user", id: "reply-1", at: "2026-01-01T00:00:00Z", text: "Answer", replyTo: "Legacy quote", attachments: [] }, bot, threadId: "main", accent: "monochrome", onOpenFile() {}, onJump: (value) => jumps.push(value) })); await flush(); });
  const legacy = host.querySelector(".chat-reply-chip");
  assert.equal(legacy.tagName, "P", "a quote without a stored origin is not a button");
  assert.equal(legacy.textContent, "Legacy quote");
  assert.doesNotMatch(host.textContent, /Original message unavailable/, "a non-clickable chip announces nothing");
});

test("an unavailable guest dialog leaves the chat intact and retries only when reopened", async (t) => {
  resetT3Features({ guestShare: "supported" });
  let attempts = 0;
  globalThis.guestChunkAvailable = () => ++attempts > 1;
  t.after(() => { delete globalThis.guestChunkAvailable; resetT3Features(); });
  const shares = mock.method(t3Extensions, "guestShares", async () => ({ supported: true, links: [] }));
  await act(async () => {
    root.render(h("div", null, h("textarea", { defaultValue: "Unsent" }),
      h(ChatActions, { bot, threadId: "main", topics: [], archived: false, offline: false })));
  });
  const draft = host.querySelector("textarea");
  const openMenu = () => click(host.querySelector(".chat-actions"));
  await openMenu();
  assert.equal(attempts, 0);
  const silence = mock.method(console, "error", () => {});
  try { await click(button("Share with a guest")); } finally { silence.mock.restore(); }
  assert.equal(attempts, 1);
  assert.equal(shares.mock.callCount(), 0);
  assert.match(useApp.getState().toast, /needs a connection/u);
  assert.equal(document.querySelector('[role="dialog"]'), null);

  await openMenu();
  await click(button("Share with a guest"));
  assert.equal(attempts, 2);
  assert.deepEqual(shares.mock.calls.map((call) => call.arguments[0]), ["main"]);
  assert.ok(button("Create link"));
  assert.equal(host.querySelector("textarea"), draft);
  assert.equal(draft.value, "Unsent");
  assert.deepEqual(commands, []);
  assert.deepEqual(fetches, []);
});
