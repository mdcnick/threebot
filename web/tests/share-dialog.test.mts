import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import postcss, { type Declaration, type Rule, type AtRule } from "postcss";
import { buildOnce, domWindow, entryChunk, readBundledCss } from "./support.mts";
import {
  MAX_SHARE_FILE_BYTES, SHARE_CACHE, safeShareLink, shareBase, shareFileIssue, shareIdFromSearch, shareKey, shareMessage, withoutShareParam,
  type SharePayload,
} from "../src/lib/shareTarget.ts";
import { SHARE_RECENT_KEY, readShareRecipients, recentShareBots, rememberShareRecipient } from "../src/lib/shareRecent.ts";

// The real ShareDialog, store, composer draft owner and React DOM; only the RPC, upload HTTP and
// Cache API boundaries are replaced. happy-dom has no layout, so CSS is checked by declaration.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://share.test/", width: 390, height: 844, settings: { device: { prefersReducedMotion: "reduce" } } }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "location", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "IntersectionObserver", "File"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.HTMLElement.prototype.getClientRects = function (this: HTMLElement) { return (this.hidden ? [] : [{ width: 32, height: 32 }]) as unknown as DOMRectList; };
const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;
URL.createObjectURL = () => "blob:share-test";
URL.revokeObjectURL = () => {};

type Stored = { body: ArrayBuffer; status: number; headers: Headers };
function memoryCacheStorage() {
  const stores = new Map<string, Map<string, Stored>>();
  const keyOf = (request) => typeof request === "string" ? request : request instanceof URL ? request.href : request.url;
  return {
    stores,
    async open(name: string) {
      if (!stores.has(name)) stores.set(name, new Map());
      const data = stores.get(name)!;
      return {
        async put(request, response: Response) {
          data.set(keyOf(request), { body: await response.arrayBuffer(), status: response.status, headers: new Headers(response.headers) });
        },
        async match(request) {
          const stored = data.get(keyOf(request));
          // A happy-dom response so the blob and the File the sheet builds share its DOM classes.
          return stored ? new window.Response(stored.body.slice(0), { status: stored.status, headers: stored.headers }) : undefined;
        },
        async delete(request) { return data.delete(keyOf(request)); },
        async keys() { return [...data.keys()].map((url) => new Request(url)); },
      };
    },
    async delete(name: string) { return stores.delete(name); },
    async keys() { return [...stores.keys()]; },
  };
}
const storage = memoryCacheStorage();
Object.defineProperty(globalThis, "caches", { configurable: true, value: storage });
const base = shareBase(window.location.href);

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "share-dialog-test",
    resolveId: (id) => id.endsWith("virtual:share-dialog") ? "\0share-dialog" : undefined,
    load: (id) => id === "\0share-dialog" ? `
      import { createElement } from "react";
      import { useApp } from ${JSON.stringify(`${src}store.ts`)};
      import { ShareDialog } from ${JSON.stringify(`${src}components/ShareDialog.tsx`)};
      export { createElement as h, act } from "react";
      export { createRoot } from "react-dom/client";
      export { ShareDialog };
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { chatDraft } from ${JSON.stringify(`${src}lib/chatDrafts.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};
      export function ShareHost() {
        const dialog = useApp((state) => state.dialog);
        return dialog && typeof dialog === "object" && dialog.kind === "share"
          ? createElement(ShareDialog, { shareId: dialog.id })
          : null;
      }` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:share-dialog", write: false },
});
const entry = entryChunk(bundle);
assert.ok(entry);
const directory = await mkdtemp(join(tmpdir(), "bot-share-dialog-"));
const filename = join(directory, "entry.mjs");
await writeFile(filename, entry.code);
const { h, act, createRoot, ShareHost, useApp, chatDraft, t3 } = await import(pathToFileURL(filename).href);

const SHARE_ID = "6f1d4e2a-3b5c-4d7e-8f90-1a2b3c4d5e6f";
const MISSING_ID = "11111111-1111-4111-8111-111111111111";
const bot = (slug, name, day) => ({
  slug, workspaceRoot: `/bots/${slug}`, name, label: `${name} Bot`, shape: "sphere", color: "teal", section: null,
  pinned: false, hidden: false, primary: false, creator: false, notifications: true, projectId: `project-${slug}`,
  mainThreadId: `thread-${slug}`, createdAt: `2026-01-0${day}T00:00:00Z`, updatedAt: `2026-01-0${day}T00:00:00Z`,
});
const alpha = bot("alpha", "Alpha", 1), beta = bot("beta", "Beta", 2), gamma = bot("gamma", "Gamma", 3), delta = bot("delta", "Delta", 4);
const bots = () => ({ alpha, beta, gamma, delta });
const payload = (over: Partial<SharePayload> = {}): SharePayload => ({
  v: 1, id: SHARE_ID, receivedAt: new Date().toISOString(), title: "A page", text: "Worth reading",
  url: "https://example.com/page", files: [], ...over,
});
const deferred = () => Promise.withResolvers<unknown>();
const settle = async () => { await act(async () => { await new Promise((resolve) => setImmediate(resolve)); }); };
let root, host, commands, fetchCalls;

async function seed(value: SharePayload, files: (ArrayBuffer | null)[] = []) {
  const cache = await storage.open(SHARE_CACHE);
  await cache.put(shareKey(base, value.id), new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } }));
  for (const [index, bytes] of files.entries()) if (bytes) await cache.put(shareKey(base, value.id, index), new Response(bytes, { headers: { "content-type": "application/octet-stream" } }));
}
const click = async (element) => { assert.ok(element, "control exists"); await act(async () => element.click()); };
const button = (text: string, scope: ParentNode = document) => [...scope.querySelectorAll("button")].find((element) => element.textContent.trim() === text);
const labeled = <T extends Element = HTMLElement,>(label: string, scope: ParentNode = document) => scope.querySelector<T>(`[aria-label="${label}"]`);
const rows = () => [...document.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")];
const row = (name: string) => rows().find((element) => element.textContent.trim().startsWith(name));
const nameOf = (element: Element) => element.querySelector(".min-w-0 > span")?.textContent ?? element.textContent.trim();
const selected = () => [...new Set(rows().filter((element) => element.getAttribute("aria-pressed") === "true").map(nameOf))];
const typeInto = async (element: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  const prototype = element.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new window.Event("input", { bubbles: true }));
});
const key = async (element: Element, value: string) => act(async () => element.dispatchEvent(new window.KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true })));
const open = async (id = SHARE_ID) => {
  await act(async () => { useApp.setState({ dialog: { kind: "share", id } }); });
  await settle();
};

beforeEach(async () => {
  localStorage.clear(); storage.stores.clear(); commands = []; fetchCalls = [];
  useApp.setState({
    bots: bots(), historicalBots: {}, threads: {}, selected: null, selectedThreadId: null, dialog: null, toast: null,
    offline: false, connection: "open", projects: {}, providers: [],
  });
  t3.dispatch = async (command) => { commands.push(command); return { sequence: commands.length }; };
  t3.call = async () => { throw new Error("Unexpected RPC"); };
  globalThis.fetch = async (url) => { fetchCalls.push(url); throw new Error("Unexpected fetch"); };
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(h(ShareHost)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
after(async () => {
  URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke;
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true });
});

test("share route parsing accepts only a worker id and drops it from the query", () => {
  assert.equal(shareIdFromSearch(`?share=${SHARE_ID}`), SHARE_ID);
  assert.equal(shareIdFromSearch("?share=not-an-id"), null);
  assert.equal(shareIdFromSearch("?bot=alpha"), null);
  assert.equal(withoutShareParam(`bot=alpha&share=${SHARE_ID}`), "bot=alpha");
  assert.equal(withoutShareParam(""), "");
  // Nothing is said twice: a title that starts the text is not repeated, nor is a link in the text.
  assert.equal(shareMessage({ title: "Example", text: "Example", url: "" }), "Example");
  assert.equal(shareMessage({ title: "Example", text: "Example — read this", url: "" }), "Example — read this");
  assert.equal(shareMessage({ title: "Example", text: "Example — read this https://x.test", url: "https://x.test" }), "Example — read this https://x.test");
  assert.equal(shareMessage({ title: "", text: "", url: "" }, "  A note  "), "A note");
  assert.equal(safeShareLink("https://example.com/page"), "https://example.com/page");
  assert.equal(safeShareLink("javascript:alert(1)"), null);
});

test("recent Bots are the last shared-to first, then the roster's recency, never hidden", () => {
  const roster = { ...bots(), hidden: { ...beta, slug: "hidden", hidden: true } };
  const threads = { "thread-alpha": { lastVisitedAt: "2026-01-09T00:00:00Z" } };
  const recent = recentShareBots({ bots: roster, threads, recipients: ["gamma", "alpha"] });
  assert.deepEqual(recent.map((item) => item.slug), ["gamma", "alpha", "delta"]);
  assert.ok(!recentShareBots({ bots: roster, threads, recipients: [] }).some((item) => item.slug === "hidden"));
  assert.equal(recentShareBots({ bots: roster, threads, recipients: ["missing"] }).length, 3);
  let written = "";
  const storage: { getItem: () => string | null; setItem: (key: string, value: string) => void } = {
    getItem: () => JSON.stringify(["alpha", "beta"]),
    setItem: (_key, value) => { written = value; },
  };
  assert.deepEqual(rememberShareRecipient("gamma", storage), ["gamma", "alpha", "beta"]);
  assert.deepEqual(JSON.parse(written), ["gamma", "alpha", "beta"]);
  assert.deepEqual(rememberShareRecipient("beta", storage), ["beta", "alpha"]);
  assert.deepEqual(readShareRecipients({ getItem: () => JSON.stringify(["a", "a", 7, "b", "c", "d"]) }), ["a", "b", "c"]);
});

test("the sheet previews a share in order and preselects the most recent Bot without hiding the rest", async () => {
  localStorage.setItem(SHARE_RECENT_KEY, JSON.stringify(["gamma"]));
  await seed(payload());
  await open();
  const text = document.body.textContent ?? "";
  assert.ok(text.includes("Share to a Bot"));
  assert.ok(text.indexOf("A page") < text.indexOf("Recent"), "the preview comes before the Bots");
  assert.ok(text.indexOf("Recent") < text.indexOf("All Bots"), "Recent comes before the full roster");
  assert.ok(text.indexOf("All Bots") < text.indexOf("Send to Gamma"), "the action is last");
  assert.deepEqual(selected(), ["Gamma"], "the most recently shared-to Bot is preselected");
  assert.equal(row("Alpha")?.getAttribute("aria-pressed"), "false");
  assert.ok(labeled("Search Bots"), "the roster has an accessible search field");
  assert.ok(labeled("Add a note"));
});

test("Send reaches a non-recent Bot directly and leaves that Bot's composer draft untouched", async () => {
  localStorage.setItem(SHARE_RECENT_KEY, JSON.stringify(["gamma", "delta", "beta"]));
  await seed(payload());
  await open();
  const draft = chatDraft(alpha, alpha.mainThreadId);
  draft.setText("Half-written thought");
  await click(row("Alpha"));
  assert.deepEqual(selected(), ["Alpha"]);
  await typeInto(labeled<HTMLTextAreaElement>("Add a note"), "Look at this");
  await click(button("Send to Alpha"));
  await settle(); await settle();
  assert.equal(commands.length, 1);
  const command = commands[0];
  assert.equal(command.type, "message.dispatch");
  assert.equal(command.threadId, "thread-alpha");
  assert.equal(command.commandId, SHARE_ID, "the payload id is the send nonce");
  assert.match(command.text, /^Look at this\n\n/);
  assert.match(command.text, /Worth reading/);
  assert.match(command.text, /https:\/\/example\.com\/page/);
  assert.equal(draft.getSnapshot().text, "Half-written thought");
  assert.equal(localStorage.getItem("bot.draft.alpha"), "Half-written thought");
  assert.equal(useApp.getState().dialog, null, "the sheet closes after Send");
  assert.deepEqual(JSON.parse(localStorage.getItem(SHARE_RECENT_KEY)!), ["alpha", "gamma", "delta"]);
  assert.deepEqual(await (await storage.open(SHARE_CACHE)).keys(), [], "the handoff is cleared once sent");
});

test("search shows every Bot, says when none match, and a non-recent pick is still selectable", async () => {
  await seed(payload());
  await open();
  const search = labeled<HTMLInputElement>("Search Bots");
  assert.equal(rows().length, 7, "Recent shortcuts and the full roster are both listed");
  await typeInto(search, "del");
  assert.equal(rows().length, 1);
  assert.equal(row("Delta")?.getAttribute("aria-pressed"), "true", "the newest Bot is preselected");
  await typeInto(search, "nothing like this");
  assert.match(document.body.textContent ?? "", /No Bots match/);
  assert.equal(rows().length, 0);
  await typeInto(search, "");
  assert.equal(rows().length, 7);
  await click(row("Alpha"));
  assert.deepEqual(selected(), ["Alpha"]);
});

test("a failed send keeps the share and its nonce, and Send cannot run twice while in flight", async () => {
  localStorage.setItem(SHARE_RECENT_KEY, JSON.stringify(["alpha"]));
  await seed(payload());
  const attempts = [];
  t3.dispatch = (command) => { commands.push(command); const next = deferred(); attempts.push(next); return next.promise; };
  await open();
  await click(button("Send to Alpha"));
  const send = button("Send to Alpha") as HTMLButtonElement;
  assert.equal(send.disabled, true, "Send is disabled while sending");
  await act(async () => send.click());
  assert.equal(commands.length, 1, "a second click while in flight is ignored");
  await act(async () => attempts[0].reject(new Error("Offline")));
  await settle();
  assert.match(document.body.textContent ?? "", /Offline/, "the reason is shown");
  assert.ok(document.body.textContent?.includes("A page"), "the share is still there to retry");
  assert.deepEqual(JSON.parse(localStorage.getItem(SHARE_RECENT_KEY)!), ["alpha"], "a failure does not become a recent");
  assert.equal((button("Send to Alpha") as HTMLButtonElement).disabled, false);
  await click(button("Send to Alpha"));
  assert.equal(commands.length, 2);
  assert.equal(commands[1].commandId, commands[0].commandId, "a retry is the same message");
  await act(async () => attempts[1].resolve({ sequence: 2 }));
  await settle(); await settle();
  assert.equal(useApp.getState().dialog, null);
  assert.deepEqual(JSON.parse(localStorage.getItem(SHARE_RECENT_KEY)!), ["alpha"]);
});

test("an unsupported or unreadable file is flagged, and only the readable file is uploaded and sent", async () => {
  await seed(payload({ files: [
    { name: "photo.png", mimeType: "image/png", size: 3, stored: true },
    { name: "huge.bin", mimeType: "application/octet-stream", size: MAX_SHARE_FILE_BYTES + 1, stored: false, reason: "too-large" },
    { name: "gone.txt", mimeType: "text/plain", size: 10, stored: true },
  ] }), [new Uint8Array([1, 2, 3]).buffer, null, null]);
  await open();
  assert.match(document.body.textContent ?? "", /Larger than 100 MB/);
  assert.match(document.body.textContent ?? "", /Couldn't read this file/);
  t3.call = async (method, params) => {
    assert.equal(method, "attachments.createUploadUrl");
    return { attachmentId: `upload-${params.name}`, relativeUrl: `/upload/${params.name}` };
  };
  globalThis.fetch = async (url) => { fetchCalls.push(url); return Response.json({}); };
  await click(row("Alpha"));
  await click(button("Send to Alpha"));
  await settle(); await settle();
  assert.equal(fetchCalls.length, 1, "only the readable file is uploaded");
  assert.deepEqual(commands[0].attachments, [{ type: "image", id: "upload-photo.png", name: "photo.png", mimeType: "image/png", sizeBytes: 3 }]);
  assert.equal(shareFileIssue({ name: "huge.bin", mimeType: "application/octet-stream", size: 1, stored: false, reason: "too-many" }), "Only 10 files at a time");
});

test("a missing share says so, and a cache failure offers a working retry", async () => {
  await open(MISSING_ID);
  assert.match(document.body.textContent ?? "", /This share is no longer available\./);

  const realOpen = storage.open;
  let fail = true;
  await seed(payload({ title: "Recovered" }));
  storage.open = async (name) => {
    if (fail) { fail = false; throw new Error("storage unavailable"); }
    return realOpen(name);
  };
  await open();
  assert.match(document.body.textContent ?? "", /Couldn't open this share\./);
  await click(button("Try again"));
  await settle();
  assert.match(document.body.textContent ?? "", /Recovered/);
  storage.open = realOpen;
});

test("Escape closes the sheet and focus returns to where it was", async () => {
  await seed(payload());
  const outside = document.createElement("button");
  outside.textContent = "Outside";
  document.body.append(outside);
  outside.focus();
  assert.equal(document.activeElement, outside);
  await open();
  assert.notEqual(document.activeElement, outside, "the sheet takes focus");
  await key(labeled("Close"), "Escape");
  await settle();
  assert.equal(useApp.getState().dialog, null);
  assert.equal(document.activeElement, outside, "focus is restored to the opener");
  outside.remove();
});

test("with no Bots the sheet offers to make one, and hidden Bots are never choices", async () => {
  await seed(payload());
  await act(async () => { useApp.setState({ bots: { ...bots(), delta: { ...delta, hidden: true } } }); });
  await open();
  assert.equal(rows().some((element) => element.textContent.includes("Delta")), false);

  await act(async () => { useApp.setState({ bots: {} }); });
  await settle();
  assert.match(document.body.textContent ?? "", /No Bots yet\./);
  assert.ok(!labeled("Search Bots"), "there is nothing to search");
  await click(button("Create a Bot"));
  assert.equal(useApp.getState().dialog, "new-bot");
});

test("the sheet's CSS keeps 44px targets, a sticky safe-area footer and reduced motion", async () => {
  const text = await readFile(new URL("../src/components/share-sheet.css", import.meta.url), "utf8");
  assert.doesNotMatch(text, /#[0-9a-f]{3,8}\b/i, "colours come from theme tokens");
  const sheet = postcss.parse(text);
  const rule = (selector: string) => sheet.nodes.find((node): node is Rule => node.type === "rule" && node.selector === selector);
  const decl = (selector: string, property: string) => rule(selector)?.nodes.find((node): node is Declaration => node.type === "decl" && node.prop === property)?.value;
  assert.equal(decl(".share-sheet .bot-modal-dismiss", "width"), "44px");
  assert.equal(decl(".share-sheet .bot-modal-dismiss", "height"), "44px");
  assert.equal(decl(".share-sheet .share-send", "height"), "44px");
  assert.equal(decl(".share-sheet .share-body", "overflow-y"), "auto", "the body scrolls inside the bounded sheet");
  assert.match(decl(".share-sheet .share-footer", "padding") ?? "", /env\(safe-area-inset-bottom\)/);
  const media = (params: string) => sheet.nodes.find((node): node is AtRule => node.type === "atrule" && node.name === "media" && node.params === params);
  const mobile = media("(max-width: 760px), (pointer: coarse) and (max-width: 1024px)");
  assert.ok(mobile, "the phone sheet is bounded and its action grows");
  assert.ok(mobile.nodes.some((node): node is Rule => node.type === "rule" && node.selector === ".share-sheet .share-send" && node.nodes.some((child) => child.type === "decl" && child.prop === "height" && child.value === "48px")));
  assert.ok(sheet.nodes.some((node): node is AtRule => node.type === "atrule" && node.name === "media" && node.params === "(prefers-reduced-motion: reduce)"));
});

test("the sheet's foreground tokens keep 4.5:1 on Light, Dark and Graphite surfaces", async () => {
  const text = await readBundledCss(new URL("../src/index.css", import.meta.url));
  const sheet = postcss.parse(text);
  const custom = new Map<string, Map<string, string>>();
  for (const node of sheet.nodes) {
    if (node.type !== "rule") continue;
    for (const selector of node.selectors) {
      if (selector !== ":root" && selector !== ".dark" && selector !== '.dark[data-palette="graphite"]') continue;
      const values = custom.get(selector) ?? new Map<string, string>();
      node.walkDecls((declaration) => { if (declaration.prop.startsWith("--")) values.set(declaration.prop, declaration.value.trim()); });
      custom.set(selector, values);
    }
  }
  const root = custom.get(":root");
  const dark = custom.get(".dark");
  const graphite = custom.get('.dark[data-palette="graphite"]');
  assert.ok(root && dark && graphite);
  const parse = (value: string) => {
    const match = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(value);
    assert.ok(match, `${value} is a hex colour`);
    const [r, g, b] = [0, 2, 4].map((index) => parseInt(match![1].slice(index, index + 2), 16) / 255);
    return [r, g, b, match![2] ? parseInt(match![2], 16) / 255 : 1] as const;
  };
  const composite = (foreground: readonly number[], background: readonly number[]) => foreground.slice(0, 3).map((value, index) => value * foreground[3] + background[index] * (1 - foreground[3]));
  const luminance = (colour: readonly number[]) => {
    const linear = colour.map((value) => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  };
  const ratio = (a: readonly number[], b: readonly number[]) => {
    const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (light + 0.05) / (dark + 0.05);
  };
  for (const [name, merged] of [["Light", root], ["Dark", new Map([...root, ...dark])], ["Graphite", new Map([...root, ...dark, ...graphite])]] as const) {
    const surface = parse(merged.get("--bg-elevated")!);
    const card = composite(parse(merged.get("--bg-card")!), surface);
    for (const token of ["--fg", "--fg-muted"]) {
      const foreground = composite(parse(merged.get(token)!), surface);
      assert.ok(ratio(foreground, surface) >= 4.5, `${name} ${token} on the sheet: ${ratio(foreground, surface).toFixed(2)}`);
      assert.ok(ratio(foreground, card) >= 4.5, `${name} ${token} on the preview: ${ratio(foreground, card).toFixed(2)}`);
    }
  }
  // The message the preview showed is still what Send posts.
  assert.equal(shareMessage(payload()), "A page\n\nWorth reading\n\nhttps://example.com/page");
});
