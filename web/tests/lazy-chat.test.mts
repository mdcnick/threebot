import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk, isModule } from "./support.mts";

// The real LazyChat, with the chat's chunk coming from the test so it can be slow or missing.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://lazy-chat.test" }));
for (const key of ["window", "document", "navigator", "localStorage", "location", "HTMLElement", "Element", "Node", "Event", "MouseEvent"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "lazy-chat-tests",
    resolveId: (id) => id.replaceAll("\\", "/").endsWith("virtual:lazy-chat") ? "\0lazy-chat" : undefined,
    load: (id) => id === "\0lazy-chat" ? `export { createElement, act, useEffect } from "react"; export { createRoot } from "react-dom/client"; export { I18nProvider } from ${JSON.stringify(`${src}i18n/index.tsx`)}; export { LazyChat, preloadChat } from ${JSON.stringify(`${src}components/LazyChat.tsx`)};` : undefined,
    transform: (code, id) => isModule(id, `${src}components/LazyChat.tsx`) ? code.replace('import("./Chat")', "globalThis.loadChatChunk()") : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:lazy-chat", write: false },
});
const dir = await mkdtemp(join(tmpdir(), "lazy-chat-test-"));
const code = entryChunk(bundle).code;
let copy = 0;
/** A fresh copy of the module per test: what loaded is kept for the page's lifetime. */
async function load() {
  const file = join(dir, `entry-${copy++}.mjs`);
  await writeFile(file, code);
  return await import(pathToFileURL(file).href);
}
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(dir, { recursive: true, force: true }); });
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const bot = { slug: "roka", name: "Roka" };

test("a chat opened while its chunk loads keeps a way back, then mounts once; a later chat paints in its first frame", async (t) => {
  const { createElement: h, act, useEffect, createRoot, I18nProvider, LazyChat, preloadChat } = await load();
  let arrive!: (module: unknown) => void, loads = 0, mounts = 0, backs = 0;
  globalThis.loadChatChunk = () => { loads++; return new Promise((resolve) => { arrive = resolve; }); };
  const Chat = ({ bot }: { bot: { slug: string } }) => { useEffect(() => { mounts++; }, []); return h("p", { id: "chat" }, bot.slug); };
  const host = document.body.appendChild(document.createElement("main"));
  const root = createRoot(host);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  const page = (slug: string) => h(I18nProvider, { initialLocale: "en", persist: false }, h(LazyChat, { key: slug, bot: { ...bot, slug }, threadId: "main", onBack: () => backs++ }));
  preloadChat();
  await act(async () => { root.render(page("one")); });
  assert.equal(host.querySelector(".chat-view")?.getAttribute("aria-busy"), "true", "the chat's place is held");
  host.querySelector<HTMLButtonElement>("button")!.click();
  assert.equal(backs, 1, "Back works before the chat arrives");
  await act(async () => { arrive({ Chat }); await settle(); });
  assert.equal(host.querySelector("#chat")?.textContent, "one");
  await act(async () => { root.render(page("one")); });
  assert.deepEqual([loads, mounts], [1, 1], "a preloaded chunk is used, and the open chat is never remounted");
  // Without awaiting: no placeholder between two chats.
  act(() => { root.render(page("two")); });
  assert.equal(host.querySelector("#chat")?.textContent, "two", "a loaded chat renders in the same frame");
  assert.equal(host.querySelector("[aria-busy]"), null);
});

test("a chat chunk that can't load offline says so and offers a reload, without reloading by itself", async (t) => {
  const { createElement: h, act, createRoot, I18nProvider, LazyChat } = await load();
  let loads = 0, reloads = 0;
  globalThis.loadChatChunk = async () => { loads++; throw new TypeError("Failed to fetch dynamically imported module: /assets/chat.js"); };
  Object.defineProperty(window.navigator, "onLine", { configurable: true, value: false });
  t.mock.method(window.location, "reload", () => { reloads++; });
  const host = document.body.appendChild(document.createElement("main"));
  const root = createRoot(host);
  const originalError = console.error; console.error = () => {};
  t.after(async () => { console.error = originalError; await act(async () => root.unmount()); host.remove(); Reflect.deleteProperty(window.navigator, "onLine"); });
  const page = h(I18nProvider, { initialLocale: "en", persist: false }, h(LazyChat, { bot, threadId: "main", onBack: () => {} }));
  await act(async () => { root.render(page); await settle(); });
  assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /needs a connection/);
  assert.equal(reloads, 0, "offline, a reload could lose the app itself");
  assert.equal(loads, 1, "the chunk is not requested again under a second URL");
  assert.equal(host.querySelectorAll("button").length, 2, "Back and Reload");
  host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
  assert.equal(reloads, 1);
});
