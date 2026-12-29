import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, isModule } from "./support.mts";

// Issue #522: links in thread messages showed as plain text. A user's message drew no link at all, a
// linked thread drew its user messages raw, and Markdown with no link renderer of its own (a linked
// thread's replies, plans, room replies) drew an <a> styled exactly like the text around it. The real
// link parser, user-message text, Markdown, room reply and linked-thread views run in React DOM; the
// gateway read for a linked thread is the boundary.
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
    name: "message-links-test",
    resolveId: (id) => id.endsWith("virtual:message-links") ? "\0message-links" : undefined,
    load: (id) => id === "\0message-links" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { renderToStaticMarkup } from "react-dom/server";
      export { findMessageLinks, safeExternalHref, messagePieces, isInAppHref, EXTERNAL_LINK_REL } from ${JSON.stringify(src("lib/messageLinks.ts"))};
      export { UserMessageText } from ${JSON.stringify(src("components/UserMessageText.tsx"))};
      export { default as CitationText } from ${JSON.stringify(src("components/CitationText.tsx"))};
      export { RichMarkdown } from ${JSON.stringify(src("components/RichMarkdown.tsx"))};
      export { PlanMessage } from ${JSON.stringify(src("components/PlanMessage.tsx"))};
      export { RoomReplyMarkdown } from ${JSON.stringify(src("components/RoomView.tsx"))};
      export { RemoteThread } from ${JSON.stringify(src("components/RemoteThread.tsx"))};
      export { MessageContent } from ${JSON.stringify(chat)};
      export { api } from ${JSON.stringify(src("lib/api.ts"))};
      export { useApp } from ${JSON.stringify(src("store.ts"))};` : undefined,
    transform: (code, id) => isModule(id, chat) ? { code: code + "\nexport { MessageContent };", map: null } : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:message-links", write: false, rollupOptions: { output: { entryFileNames: "message-links.mjs", chunkFileNames: "[name]-[hash].mjs" } } },
});
const directory = await mkdtemp(join(tmpdir(), "bot-message-links-"));
for (const output of bundle.output) {
  const outPath = join(directory, output.fileName);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, output.type === "chunk" ? output.code : output.source);
}
const {
  createElement: h, act, createRoot, renderToStaticMarkup, findMessageLinks, safeExternalHref, messagePieces, isInAppHref, EXTERNAL_LINK_REL,
  UserMessageText, CitationText, RichMarkdown, PlanMessage, RoomReplyMarkdown, RemoteThread, MessageContent, api, useApp,
} = await import(pathToFileURL(join(directory, "message-links.mjs")).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true }); });

const bot = { slug: "example", workspaceRoot: "/workspace/bots/example", name: "Example", mainThreadId: "main", projectId: "project", shape: "blob", color: "teal" };
let root, host;
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 2)); };
const render = async (node) => act(async () => { root.render(node); await flush(); });
const anchors = () => [...host.querySelectorAll("a")].map((a) => ({ href: a.getAttribute("href"), text: a.textContent, target: a.getAttribute("target"), rel: a.getAttribute("rel"), className: a.getAttribute("class") }));
const labelsOf = (text: string) => findMessageLinks(text).map((link) => [link.label, link.href]);

beforeEach(() => {
  useApp.setState({ bots: { example: bot }, historicalBots: {}, machines: [] });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); mock.restoreAll(); });

test("only http(s) addresses with a host and no credentials, and mailto addresses, are safe destinations", () => {
  for (const safe of ["https://example.com", "http://example.com/a?b=c#d", "HTTPS://EXAMPLE.COM/X", "http://localhost:3000/path", "mailto:me@example.com", "mailto:me@example.com?subject=Hi"]) assert.equal(safeExternalHref(safe), safe, safe);
  assert.equal(safeExternalHref("//example.com/x"), "https://example.com/x", "a protocol-relative address opens over HTTPS");
  for (const unsafe of [
    "javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "java\tscript:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:msgbox(1)",
    "file:///etc/passwd", "ftp://example.com", "blob:https://example.com/x", "t3-citation://v1/x", "bot:example", "/etc/passwd", "./notes.md", "notes.md",
    "C:\\tmp\\a.png", "#notes", "?bot=x", "https://", "https:example.com", "https:/\\example.com", "https://bank.com@evil.example", "https://user:pass@example.com",
    "https://example.com/\u202Egnp.exe", "https://evil.example/\u2067moc.knab", "https://evil.example/\u2066x", "https://evil.example/\u2069x", "https://evil.example/\u061cx", "https://evil.example/\u200bx", "https://exa mple.com", "mailto:", "mailto:nobody", "mailto:<script>@x", "",
  ]) assert.equal(safeExternalHref(unsafe), null, unsafe);
  assert.equal(isInAppHref("?bot=x"), true);
  assert.equal(isInAppHref("/?item=abc"), true);
  assert.equal(isInAppHref("#notes"), true);
  assert.equal(isInAppHref("#"), false);
  assert.equal(isInAppHref("/etc/passwd"), false);
});

test("a message's Markdown links, autolinks and bare addresses are found with their labels", () => {
  assert.deepEqual(labelsOf("See [the docs](https://example.com/docs) and https://example.org/a."), [["the docs", "https://example.com/docs"], ["https://example.org/a", "https://example.org/a"]]);
  assert.deepEqual(labelsOf("Two: https://a.example/x https://b.example/y, and [c](https://c.example) [d](http://d.example)!"), [
    ["https://a.example/x", "https://a.example/x"], ["https://b.example/y", "https://b.example/y"], ["c", "https://c.example"], ["d", "http://d.example"],
  ]);
  assert.deepEqual(labelsOf("<https://example.com/auto> and <mailto:me@example.com>"), [["https://example.com/auto", "https://example.com/auto"], ["mailto:me@example.com", "mailto:me@example.com"]]);
  assert.deepEqual(labelsOf("[mail me](mailto:me@example.com) [titled](https://example.com \"Example\") [angle](<https://example.com/a b>) [angle](<https://example.com/ab>)"), [
    // An angle-bracket address with a space is no link; the address in it is still one, as written.
    ["mail me", "mailto:me@example.com"], ["titled", "https://example.com"], ["https://example.com/a", "https://example.com/a"], ["angle", "https://example.com/ab"],
  ]);
  assert.deepEqual(labelsOf("[](https://example.com/empty)"), [["https://example.com/empty", "https://example.com/empty"]], "an empty label shows the address");
  assert.deepEqual(labelsOf("[[nested] label](https://example.com/n)"), [["[nested] label", "https://example.com/n"]]);
  // A bare mail address or a mailto: without the link syntax is text.
  assert.deepEqual(labelsOf("write to me@example.com or mailto:me@example.com"), []);
});

test("balanced parentheses stay in an address and the sentence's punctuation does not", () => {
  const wiki = "https://en.wikipedia.org/wiki/Mercury_(planet)";
  assert.deepEqual(labelsOf(wiki), [[wiki, wiki]]);
  assert.deepEqual(labelsOf(`(see ${wiki})`), [[wiki, wiki]]);
  assert.deepEqual(labelsOf(`[Mercury](${wiki})`), [["Mercury", wiki]]);
  assert.deepEqual(labelsOf(`([Mercury](${wiki}))`), [["Mercury", wiki]]);
  for (const end of [".", ",", ")", ";", ":", "!", "?", "...", "?!", "\"", "'", "*", "_", "~", "]"]) assert.deepEqual(labelsOf(`Go to https://example.com/page${end}`), [["https://example.com/page", "https://example.com/page"]], end);
  assert.deepEqual(labelsOf("\"https://example.com/q\""), [["https://example.com/q", "https://example.com/q"]]);
  assert.deepEqual(labelsOf("_https://example.com/u_ and **https://example.com/b**"), [["https://example.com/u", "https://example.com/u"], ["https://example.com/b", "https://example.com/b"]]);
  assert.deepEqual(labelsOf("https://example.com/search?q=a&b=c#frag"), [["https://example.com/search?q=a&b=c#frag", "https://example.com/search?q=a&b=c#frag"]]);
  assert.deepEqual(labelsOf("[a](https://example.com/x_(y)_z) tail"), [["a", "https://example.com/x_(y)_z"]]);
});

test("unsafe or local destinations stay text, written exactly as sent", () => {
  for (const text of [
    "[x](javascript:alert(1))", "[x](JAVASCRIPT:alert(1))", "[x]( javascript:alert(1))", "[x](data:text/html;base64,PHNjcmlwdD4=)", "[x](vbscript:msgbox(1))",
    "[x](file:///etc/passwd)", "<javascript:alert(1)>", "<file:///etc/passwd>", "[x](/etc/passwd)", "[x](./notes.md)", "[x](C:\\tmp\\a.png)", "[x](#section)",
    "[x](t3-citation://v9/x?text=a)", "[x](https://bank.com@evil.example)", "https://bank.com@evil.example/login", "https://example.com/\u202Egnp.exe", "xhttps://example.com",
    "1https://example.com", "https://", "[label] (https://example.com/a b)", "https://evil.example/\u2067moc.knab", "[bank.com](https://evil.example/\u2066x)",
  ]) {
    const links = findMessageLinks(text);
    assert.ok(links.every((link) => /^(https?:\/\/|mailto:)/i.test(link.href) && !/@evil|[\u202a-\u202e\u2066-\u2069\u061c]|javascript/i.test(link.href)), text);
  }
  assert.deepEqual(labelsOf("[x](javascript:alert(1))"), []);
  assert.deepEqual(labelsOf("[x](/etc/passwd) and /home/me/secret.txt and C:\\Users\\me"), []);
  assert.deepEqual(labelsOf("[x](https://bank.com@evil.example)"), []);
});

test("code stays code: a Markdown link written as code is not one, a bare address in it keeps its text", () => {
  assert.deepEqual(labelsOf("```\n[x](https://example.com/fenced)\n```"), [["https://example.com/fenced", "https://example.com/fenced"]]);
  assert.deepEqual(labelsOf("`<https://example.com/code>`"), [["https://example.com/code", "https://example.com/code"]]);
  assert.deepEqual(labelsOf("\\[x](https://example.com/escaped)"), [["https://example.com/escaped", "https://example.com/escaped"]]);
  assert.deepEqual(labelsOf("![alt](https://example.com/x.png)"), [["https://example.com/x.png", "https://example.com/x.png"]], "an image keeps its syntax; its address is a link");
  assert.deepEqual(labelsOf("[`npm i`](https://example.com/npm)"), [["`npm i`", "https://example.com/npm"]]);
});

test("mentions next to and inside links: a link keeps its label, a mention beside it stays a mention", () => {
  const pieces = (text: string) => messagePieces(text, findMessageLinks(text), [...text.matchAll(/@Example|[^@]+|@/g)].map((match) => ({ text: match[0], mention: match[0] === "@Example" ? "Example" : undefined })))
    .map((piece) => [piece.kind, piece.text]);
  assert.deepEqual(pieces("@Example https://example.com/a"), [["mention", "@Example"], ["text", " "], ["link", "https://example.com/a"]]);
  assert.deepEqual(pieces("@Example:https://example.com/a!"), [["mention", "@Example"], ["text", ":"], ["link", "https://example.com/a"], ["text", "!"]]);
  assert.deepEqual(pieces("[@Example docs](https://example.com/d) @Example"), [["link", "@Example docs"], ["text", " "], ["mention", "@Example"]]);
  assert.deepEqual(pieces("https://example.com/@Example/post"), [["link", "https://example.com/@Example/post"]]);
});

test("a message crafted to be slow to read is read in bounded time, and its bare addresses still link", () => {
  const cases = [
    "[".repeat(100_000) + "https://example.com",
    "https://a.example " + "[x](".repeat(25_000),
    "https://a.example " + "a[b](c".repeat(20_000),
    "https://a.example " + "<".repeat(100_000),
    "https://a.example " + "<https://b.example/".repeat(10_000),
    "https://a.example " + "[x](https://b.example \"".repeat(10_000),
    ("https://a.com/" + ")".repeat(4000) + " ").repeat(25),
    "(".repeat(50_000) + "https://example.com/" + ")".repeat(4000),
  ];
  for (const text of cases) {
    const started = performance.now();
    const links = findMessageLinks(text);
    const took = performance.now() - started;
    assert.ok(took < 400, `${JSON.stringify(text.slice(0, 30))}… took ${Math.round(took)}ms`);
    assert.ok(links.length > 0, `a bare address still links in ${JSON.stringify(text.slice(0, 30))}…`);
  }
  assert.deepEqual(labelsOf("https://a.com/" + ")".repeat(4000)), [["https://a.com/", "https://a.com/"]]);
  const started = performance.now();
  assert.deepEqual(labelsOf("https://x.example/".repeat(10_000)), [], "an address longer than 4096 characters stays text");
  assert.deepEqual(labelsOf("https://a.com/" + "a".repeat(4082) + ".bbbb"), [], "no cut-off part of a too-long address links");
  assert.deepEqual(labelsOf("(https://example.com/" + ")".repeat(50_000)), [], "nor one cut off inside its closing brackets");
  assert.deepEqual(labelsOf("https://a.com/" + "a".repeat(5000) + "?u=https://b.example/x"), [], "nor an address nested in its tail");
  assert.deepEqual(labelsOf("https://x.example?".repeat(1000) + " https://next.example"), [["https://next.example", "https://next.example"]], "the next address after it still links");
  assert.deepEqual(labelsOf("[1, 2, 3] ".repeat(30_000) + "[ok](https://ok.example)").map(([label]) => label), ["ok"], "ordinary brackets in a long message don't use up the budget");
  assert.ok(performance.now() - started < 400);
  // Past the budget only Markdown syntax stops being read: a link early in the message still works.
  assert.deepEqual(labelsOf("[ok](https://ok.example) " + "[x](".repeat(60_000) + "x".repeat(4096) + " [late](https://late.example) https://bare.example").map(([label]) => label), ["ok", "https://late.example", "https://bare.example"]);
});

test("a user's message draws safe links as new-tab links and keeps every other character literal", async () => {
  const text = "Read [the guide](https://example.com/guide) or https://example.org/a.\n  Indented: <https://example.net/x>, [bad](javascript:alert(1)) <b>bold</b> /etc/passwd";
  await render(h("div", { className: "bubble whitespace-pre-wrap" }, h(UserMessageText, { text })));
  assert.deepEqual(anchors(), [
    { href: "https://example.com/guide", text: "the guide", target: "_blank", rel: "noopener noreferrer", className: "message-link" },
    { href: "https://example.org/a", text: "https://example.org/a", target: "_blank", rel: "noopener noreferrer", className: "message-link" },
    { href: "https://example.net/x", text: "https://example.net/x", target: "_blank", rel: "noopener noreferrer", className: "message-link" },
  ]);
  assert.equal(EXTERNAL_LINK_REL, "noopener noreferrer");
  assert.equal(host.querySelector("a").getAttribute("title"), "https://example.com/guide", "a labelled link names its destination");
  assert.equal(host.querySelectorAll("a")[1].getAttribute("title"), null);
  assert.equal(host.textContent, "Read the guide or https://example.org/a.\n  Indented: https://example.net/x, [bad](javascript:alert(1)) <b>bold</b> /etc/passwd");
  assert.equal(host.querySelector("b"), null, "no HTML from the message");
  assert.equal(host.querySelector("a[href^='javascript']"), null);
});

test("a message with no link or mention renders exactly as before", () => {
  assert.equal(renderToStaticMarkup(h(UserMessageText, { text: "plain <i>text</i>\nnext line" })), "plain &lt;i&gt;text&lt;/i&gt;\nnext line");
  assert.equal(renderToStaticMarkup(h(UserMessageText, { text: "[x](javascript:alert(1)) and [y](/etc/passwd)" })), "[x](javascript:alert(1)) and [y](/etc/passwd)");
});

test("a label is text, never markup, and a mention inside a label stays part of the link", async () => {
  await render(h(UserMessageText, { text: "[<img src=x onerror=alert(1)>](https://example.com/x) [@Example docs](https://example.com/d) @Example https://example.com/e" }));
  assert.equal(host.querySelector("img"), null);
  assert.deepEqual(anchors().map((a) => [a.text, a.href]), [["<img src=x onerror=alert(1)>", "https://example.com/x"], ["@Example docs", "https://example.com/d"], ["https://example.com/e", "https://example.com/e"]]);
  assert.equal(host.querySelectorAll(".bot-mention").length, 1, "the mention outside the link is a chip");
  assert.ok(!host.querySelector("a .bot-mention"));
});

test("a T3 Code quote and a link in the comment both render", () => {
  const cite = `t3-citation://v1/thread?text=${encodeURIComponent("quoted")}&comment=${encodeURIComponent("see https://example.com/c.")}`;
  const html = renderToStaticMarkup(h(CitationText, { text: `[quote](${cite}) and [docs](https://example.com/docs)`, muted: false, Text: UserMessageText, h }));
  assert.match(html, /<blockquote class="chat-citation"[^>]*>quoted<\/blockquote>/u);
  assert.match(html, /<a class="message-link" href="https:\/\/example.com\/docs" target="_blank" rel="noopener noreferrer"[^>]*>docs<\/a>/u);
  assert.doesNotMatch(html, /href="t3-citation/u);
});

test("a link in a Bot-coloured user bubble takes the bubble's text colour and an underline", async () => {
  const css = await readFile(src("styles/chat.css"), "utf8");
  const rule = (selector: string) => new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(css)?.[2] ?? "";
  assert.match(rule(".message-link"), /color:\s*inherit/u);
  assert.match(rule(".message-link"), /text-decoration-line:\s*underline/u);
  assert.match(rule(".md-link"), /text-decoration-line:\s*underline/u, "Markdown links are underlined: the accent is the text colour in several palettes");
  assert.match(css, /@media \(pointer: coarse\)\s*\{\s*a\.message-link, \.md a\.md-link:not\(\.inline-flex\) \{ padding-block: 4px; \}/u, "a larger tap target on touch screens");
  assert.match(css, /:is\(\.md-link, \.message-link\):focus-visible \{ outline: 2px solid currentColor;/u);
  const style = document.createElement("style");
  style.textContent = `.message-link {${rule(".message-link")}}`;
  document.head.append(style);
  await render(h("div", { "data-message-body": "plain", className: "bubble", style: { background: "#7c3aed", color: "#ffffff" } }, h(UserMessageText, { text: "Docs: https://example.com/a", muted: true })));
  const link = host.querySelector("a.message-link");
  assert.equal(link.getAttribute("style"), null, "no colour of its own");
  assert.equal(getComputedStyle(link).color, getComputedStyle(link.parentElement).color, "inherits the bubble's foreground");
  assert.match(getComputedStyle(link).textDecorationLine ?? getComputedStyle(link).textDecoration, /underline/u);
  style.remove();
});

test("Markdown with no link renderer of its own (plans, linked replies) draws safe links as links", async () => {
  await render(h("div", { className: "md" }, h(RichMarkdown, null, "[docs](https://example.com/docs) https://example.org/bare <https://example.net/auto> [mail](mailto:me@example.com) [js](javascript:alert(1)) [host](/etc/passwd) [rel](notes.md) [file](file:///etc/passwd) [creds](https://bank.com@evil.example) [anchor](#notes) [route](/?item=abcd1234) [remote](t3-thread://v2/env-1/thread-9) [local](t3-thread://v1/thread-1)")));
  assert.deepEqual(anchors(), [
    { href: "https://example.com/docs", text: "docs", target: "_blank", rel: "noopener noreferrer", className: "md-link" },
    { href: "https://example.org/bare", text: "https://example.org/bare", target: "_blank", rel: "noopener noreferrer", className: "md-link" },
    { href: "https://example.net/auto", text: "https://example.net/auto", target: "_blank", rel: "noopener noreferrer", className: "md-link" },
    { href: "mailto:me@example.com", text: "mail", target: "_blank", rel: "noopener noreferrer", className: "md-link" },
    { href: "#notes", text: "anchor", target: null, rel: null, className: "md-link" },
    { href: "/?item=abcd1234", text: "route", target: null, rel: null, className: "md-link" },
    { href: "/api/thread-link?environmentId=env-1&threadId=thread-9", text: "remote", target: "_blank", rel: "noopener noreferrer", className: "md-link" },
  ]);
  assert.match(host.textContent, /js host rel file creds anchor route remote local/u);
});

test("a plan's links are links", async () => {
  await render(h(PlanMessage, { plan: { kind: "proposed_plan", id: "p", markdown: "1. Read [the spec](https://example.com/spec)\n2. Check https://example.org/x" } }));
  assert.deepEqual(anchors().map((a) => [a.text, a.href, a.className, a.target]), [["the spec", "https://example.com/spec", "md-link", "_blank"], ["https://example.org/x", "https://example.org/x", "md-link", "_blank"]]);
});

test("a room reply's web and mail links open in a new tab, drawn as links", async () => {
  const member = { slug: "example", name: "Example", label: "", color: "teal", shape: "blob", avatarImage: null, threadId: "room-thread", status: "ready", model: null, runtimeMode: "full-access", lastTurnAt: null };
  await render(h(RoomReplyMarkdown, { roomId: "room-1", member, bots: [{ slug: "example", name: "Example" }] }, "[web](https://example.com/page) https://example.org/bare [mail](mailto:me@example.com) [js](javascript:alert(1)) [host](/etc/passwd) @Example"));
  assert.deepEqual(anchors(), [
    { href: "https://example.com/page", text: "web", target: "_blank", rel: "noopener noreferrer", className: "md-link" },
    { href: "https://example.org/bare", text: "https://example.org/bare", target: "_blank", rel: "noopener noreferrer", className: "md-link" },
    { href: "mailto:me@example.com", text: "mail", target: "_blank", rel: "noopener noreferrer", className: "md-link" },
  ]);
  assert.ok(host.querySelector(".bot-mention"));
});

test("a Bot's chat message keeps its links and refuses addresses that hide their host", async () => {
  await render(h("div", { className: "md" }, h(MessageContent, { text: "[docs](https://example.com/docs) [creds](https://bank.com@evil.example) [js](javascript:alert(1)) [anchor](#notes)" })));
  assert.deepEqual(anchors().map((a) => [a.text, a.href, a.target, a.rel]), [["docs", "https://example.com/docs", "_blank", "noopener noreferrer"], ["anchor", "#notes", null, null]]);
  assert.match(host.textContent, /creds js anchor/u);
});

test("a linked thread draws its user messages with links and mentions, and its replies' links as links", async () => {
  mock.method(api, "remoteThread", async () => ({
    machine: { environmentId: "env-1" },
    read: {
      thread: { threadId: "thread-1", title: "Remote", status: "idle", itemCount: 2, activeRunId: null, updatedAt: new Date().toISOString() },
      items: [
        { itemId: "u1", type: "user_message", position: 1, status: "completed", text: "@Example look at [the PR](https://github.com/o/r/pull/1) and https://example.com/a.\n[bad](javascript:alert(1))" },
        { itemId: "a1", type: "assistant_message", position: 2, status: "completed", text: "Done: [report](https://example.com/report), see https://example.org/x and [that thread](t3-thread://v1/other). [local](/etc/passwd)" },
      ],
    },
  }));
  await render(h(RemoteThread, { bot, threadId: "environment:env-1:thread-1" }));
  await act(async () => { await flush(); });
  const user = host.querySelector("[data-message-body='plain']");
  assert.ok(user, "the user message renders in a plain bubble");
  assert.match(user.className, /whitespace-pre-wrap/u);
  assert.deepEqual([...user.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href"), a.getAttribute("target"), a.getAttribute("rel"), a.className]), [
    ["the PR", "https://github.com/o/r/pull/1", "_blank", "noopener noreferrer", "message-link"],
    ["https://example.com/a", "https://example.com/a", "_blank", "noopener noreferrer", "message-link"],
  ]);
  assert.ok(user.querySelector(".bot-mention"), "a mention draws as its chip");
  assert.match(user.textContent, /\n\[bad\]\(javascript:alert\(1\)\)$/u);
  const reply = host.querySelector(".md.bubble");
  assert.deepEqual([...reply.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href"), a.getAttribute("target"), a.className]), [
    ["report", "https://example.com/report", "_blank", "md-link"],
    ["https://example.org/x", "https://example.org/x", "_blank", "md-link"],
    ["that thread", "?environment=env-1&thread=other", null, "md-link"],
  ]);
  assert.match(reply.textContent, /local/u);
});

test("a linked thread surfaces pending async questions on native peerLinks stream frames and on polling fallback", async () => {
  const OriginalEventSource = globalThis.EventSource;
  let lastSource: { emit: (type: string, data?: unknown) => void; fail: () => void; closed: boolean } | null = null;
  class FakeEventSource {
    listeners = new Map<string, Array<(ev: unknown) => void>>();
    onerror: (() => void) | null = null;
    closed = false;
    constructor(_url: string) {
      lastSource = {
        emit: (type: string, data?: unknown) => {
          for (const listener of this.listeners.get(type) ?? []) {
            listener(data === undefined ? {} : { data: JSON.stringify(data) });
          }
        },
        fail: () => { this.onerror?.(); },
        get closed() { return false; },
      };
    }
    addEventListener(type: string, listener: (ev: unknown) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    close() { this.closed = true; }
  }
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  try {
    useApp.setState({
      machines: [{
        environmentId: "env-1",
        label: "Remote Mac",
        local: false,
        status: "online",
        lastSeenAt: null,
        t3Version: null,
        threebotVersion: null,
        laptop: false,
        route: "linked",
        paired: false,
        lastError: null,
        canStreamLinked: true,
      }],
    });
    let pollThread: Record<string, unknown> = {
      threadId: "thread-1",
      title: "Remote",
      status: "running",
      itemCount: 1,
      activeRunId: "run-1",
      pendingRequestCount: 1,
      updatedAt: new Date().toISOString(),
    };
    mock.method(api, "remoteThread", async () => ({
      machine: { environmentId: "env-1" },
      read: {
        thread: pollThread,
        items: [{ itemId: "a1", type: "assistant_message", position: 1, status: "running", text: "Still working" }],
        nextPosition: null,
        hasMore: false,
      },
    }));
    await render(h(RemoteThread, { bot, threadId: "environment:env-1:thread-1" }));
    assert.ok(lastSource, "opens native linked thread EventSource");

    // 1. Native peerLinks.subscribeThread snapshot (`projection`) + live `event` frames (`turn-item.updated` & `runtime-request.updated`).
    await act(async () => {
      lastSource!.emit("hello");
      lastSource!.emit("item", {
        kind: "snapshot",
        projection: {
          thread: { id: "thread-1", title: "Remote", status: "running", activeRunId: "run-1", pendingRuntimeRequest: null, updatedAt: new Date().toISOString() },
          visibleTurnItems: [{ item: { id: "a1", type: "assistant_message", ordinal: 1, status: "running", text: "Working on task" } }],
          runtimeRequests: [],
        },
      });
    });
    assert.equal(host.querySelector("[data-linked-waiting]"), null);
    await act(async () => {
      lastSource!.emit("item", {
        kind: "event",
        event: {
          type: "turn-item.updated",
          payload: { id: "q1", threadId: "thread-1", type: "user_input_request", status: "completed", responseMode: "message", requestId: "req-1", ordinal: 2 },
        },
      });
      lastSource!.emit("item", {
        kind: "event",
        event: {
          type: "runtime-request.updated",
          payload: { id: "req-1", kind: "user_input", status: "pending", responseCapability: { type: "message" } },
        },
      });
    });
    const waiting = host.querySelector("[data-linked-waiting]");
    assert.ok(waiting, "native event frames surface pending async question");
    assert.match(waiting.textContent ?? "", /A question is waiting for your answer/);
    assert.match(waiting.textContent ?? "", /Answer in T3 Code/);

    // A thread.updated naming an automatic dynamic_tool_call must NOT wipe the visible pending question.
    await act(async () => {
      lastSource!.emit("item", {
        kind: "thread.updated",
        thread: { id: "thread-1", title: "Remote", status: "running", activeRunId: "run-1", pendingRuntimeRequest: { id: "req-tool", kind: "dynamic_tool_call" }, updatedAt: new Date().toISOString() },
      });
    });
    assert.ok(host.querySelector("[data-linked-waiting]"), "automatic dynamic_tool_call thread update preserves pending question");

    // Resolving via runtime-request.updated clears the prompt cleanly.
    await act(async () => {
      lastSource!.emit("item", {
        kind: "event",
        event: {
          type: "runtime-request.updated",
          payload: { id: "req-1", kind: "user_input", status: "resolved", responseCapability: { type: "message" } },
        },
      });
    });
    assert.equal(host.querySelector("[data-linked-waiting]"), null);

    // Automatic dynamic_tool_call runtime requests must NOT show "Answer in T3 Code".
    await act(async () => {
      lastSource!.emit("item", {
        kind: "event",
        event: {
          type: "runtime-request.updated",
          payload: { id: "req-tool", kind: "dynamic_tool_call", status: "pending" },
        },
      });
    });
    assert.equal(host.querySelector("[data-linked-waiting]"), null, "automatic dynamic_tool_call does not prompt user");

    // Legacy stream waiting item clears cleanly when thread.updated clears pendingRuntimeRequest,
    // and scrolling follows newly arrived waiting banners into view.
    const scroller = host.querySelector(".scroll-thin");
    assert.ok(scroller);
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 900 });
    scroller.scrollTop = 400;
    await act(async () => {
      lastSource!.emit("item", {
        kind: "turnItem.upserted",
        item: { id: "q-legacy", threadId: "thread-1", type: "user_input_request", status: "waiting", requestId: "req-legacy" },
      });
    });
    assert.ok(host.querySelector("[data-linked-waiting]"));
    assert.equal(scroller.scrollTop, 900, "scroller reveals newly arrived waiting banner");
    await act(async () => {
      lastSource!.emit("item", {
        kind: "thread.updated",
        thread: { id: "thread-1", title: "Remote", status: "running", activeRunId: "run-1", pendingRuntimeRequest: null, updatedAt: new Date().toISOString() },
      });
    });
    assert.equal(host.querySelector("[data-linked-waiting]"), null, "clearing pendingRuntimeRequest drops stale legacy waiting banner");

    // 2. Stream error falls back to polling: ambiguous running pendingRequestCount (empty
    // pendingQuestionRequestIds) does NOT falsely claim "Answer in T3 Code" for an automatic tool
    // call, while `pendingQuestionRequestIds` from T3's `t3_thread_read` does surface the handoff.
    pollThread = { ...pollThread, pendingQuestionRequestIds: [] };
    await act(async () => {
      lastSource!.fail();
      await flush();
    });
    assert.equal(host.querySelector("[data-linked-waiting]"), null, "ambiguous running pendingRequestCount does not prompt for automatic tool work");

    pollThread = { ...pollThread, pendingQuestionRequestIds: ["req-2"] };
    await act(async () => {
      root.render(h(RemoteThread, { bot, threadId: "environment:env-1:thread-2" }));
      await flush();
    });
    const fallbackWaiting = host.querySelector("[data-linked-waiting]");
    assert.ok(fallbackWaiting, "polling fallback surfaces pendingQuestionRequestIds while running");
    assert.match(fallbackWaiting.textContent ?? "", /Answer in T3 Code/);

    pollThread = { ...pollThread, pendingQuestionRequestIds: ["req-2", "req-3", "req-4"] };
    await act(async () => {
      root.render(h(RemoteThread, { bot, threadId: "environment:env-1:thread-3" }));
      await flush();
    });
    assert.match(host.querySelector("[data-linked-waiting]")?.textContent ?? "", /3 questions are waiting for your answer/);
  } finally {
    globalThis.EventSource = OriginalEventSource;
  }
});

test("a linked thread's draft stays with its thread, and a late send only clears what it sent", async () => {
  const originals = { read: api.readRemote, send: api.sendRemote };
  const sent: { threadId: string; text: string; finish: () => void }[] = [];
  api.readRemote = async () => ({ thread: null, items: [] });
  api.sendRemote = (_environmentId, threadId, text) => new Promise((resolve) => { sent.push({ threadId, text, finish: () => resolve({}) }); });
  const show = (id: string) => act(async () => { root.render(h(RemoteThread, { bot, threadId: `environment:env-1:${id}` })); await flush(); });
  const box = () => host.querySelector("form textarea") as HTMLTextAreaElement;
  const write = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(box(), value);
    box().dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  const submit = () => act(async () => { host.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
  try {
    await show("thread-1");
    await write("delete the staging copy");
    await show("thread-2");
    assert.equal(box().value, "", "text written for thread 1 must not be one Enter away from thread 2");
    await show("thread-1");
    assert.equal(box().value, "delete the staging copy", "and it is still there on the way back");

    await submit();
    await show("thread-2");
    await write("hello two");
    await submit();
    assert.deepEqual(sent.map(({ threadId, text }) => [threadId, text]), [["thread-1", "delete the staging copy"], ["thread-2", "hello two"]]);
    await write("hello two, and more");
    await act(async () => { sent[0].finish(); sent[1].finish(); await flush(); });
    assert.equal(box().value, "hello two, and more");
    await show("thread-1");
    assert.equal(box().value, "");
  } finally {
    api.readRemote = originals.read;
    api.sendRemote = originals.send;
  }
});
