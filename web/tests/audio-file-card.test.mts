import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// The real file stack in React DOM. The audio element and T3's signing RPC are the external boundaries.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "https://audio-card.test/chat", settings: { navigation: { disableChildFrameNavigation: true }, enableImageFileLoading: false } }));
for (const key of ["window", "document", "navigator", "history", "location", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "IntersectionObserver", "localStorage", "requestAnimationFrame", "cancelAnimationFrame"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "audio-card-test", resolveId: (id) => id.endsWith("virtual:audio-card") ? "\0audio-card" : undefined,
    load: (id) => id === "\0audio-card" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { MessageFileStack } from ${JSON.stringify(src + "components/MessageFileStack.tsx")};
      export { BotBubble } from ${JSON.stringify(src + "components/Chat.tsx")};
      export { I18nProvider } from ${JSON.stringify(src + "i18n/index.tsx")};
      export { resetFileSnapshots } from ${JSON.stringify(src + "lib/fileSnapshots.ts")};
      export { WorkspaceFileContext } from ${JSON.stringify(src + "components/WorkspaceResource.tsx")};
      export { t3 } from ${JSON.stringify(src + "lib/t3.ts")};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:audio-card", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const directory = await mkdtemp(join(tmpdir(), "bot-audio-card-"));
const filename = join(directory, "audio.mjs"); await writeFile(filename, entryChunk(bundle).code);
const { createElement: h, act, createRoot, MessageFileStack, BotBubble, I18nProvider, resetFileSnapshots, WorkspaceFileContext, t3 } = await import(pathToFileURL(filename).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true }); });

const workspace = { workspaceRoot: "/workspace/bots/example", threadId: "main", openFile() {} };
const text = "[voice.mp3](library/voice.mp3)";
let root;
let host;
const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
const card = () => document.querySelector<HTMLElement>("[data-audio-card]");
const button = (label) => [...document.querySelectorAll("button")].find((element) => element.getAttribute("aria-label") === label);
const click = async (element) => { assert.ok(element, "control exists"); await act(async () => { element.click(); await flush(); }); };
const render = async (node) => act(async () => { root.render(node); await flush(); });
const audio = () => card()?.querySelector("audio");
const withDuration = async (seconds) => {
  const element = audio();
  Object.defineProperty(element, "duration", { configurable: true, value: seconds });
  await act(async () => { element.dispatchEvent(new window.Event("loadedmetadata")); await flush(); });
};

beforeEach(() => {
  t3.call = async (tag) => { assert.equal(tag, "assets.createUrl"); return { relativeUrl: "/assets/voice.mp3" }; };
  mock.method(globalThis, "fetch", async () => new Response(null, { status: 200, headers: { "content-length": "1946" } }));
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); await flush(); document.body.replaceChildren(); mock.restoreAll(); });

test("a shared sound has no nested buttons and exposes a labelled seek control in its own flex row", async () => {
  await render(h(WorkspaceFileContext, { value: workspace }, h(MessageFileStack, { text })));
  assert.ok(card());
  assert.equal(card().querySelectorAll("button button").length, 0, "buttons are siblings, never inside another button");
  assert.equal(card().querySelectorAll("input[type=range]").length, 1);
  const range = card().querySelector<HTMLInputElement>("input[type=range]");
  assert.match(range.getAttribute("aria-label"), /^Seek voice\.mp3/);
  assert.equal(range.disabled, true, "seeking waits for the duration");
  assert.ok(card().className.includes("max-w-full"));
  assert.ok(card().className.includes("min-w-0"));
  assert.ok(card().querySelector("[data-audio-controls]").className.includes("flex-wrap"));
  assert.ok(range.parentElement.className.includes("min-w-[96px]"));
  assert.ok(range.parentElement.className.includes("flex-1"));
  const play = button("Play voice.mp3");
  assert.ok(play, "Play works before metadata: iOS Safari may not preload it, and play() loads the file");
  assert.equal(play.disabled, false);
  assert.ok(play.className.includes("size-11"), "44px touch target");
  const rate = button("Playback speed");
  assert.ok(rate.className.includes("h-11") && rate.className.includes("w-11"), "44px touch target");
  assert.equal(card().querySelector("[aria-live]"), null, "nothing announces the elapsed time every second");
});

test("a document card keeps its download action beside the main button, not inside it", async () => {
  await render(h(WorkspaceFileContext, { value: workspace }, h(MessageFileStack, { text: "[report.pdf](library/report.pdf)" })));
  const open = button("Open report.pdf");
  assert.ok(open);
  assert.equal(open.querySelectorAll("button").length, 0);
  await click(open);
});

test("a loaded sound plays only on request, seeks from the keyboard, and never live-announces time", async () => {
  let plays = 0;
  await render(h(WorkspaceFileContext, { value: workspace }, h(MessageFileStack, { text })));
  await withDuration(125.6);
  assert.equal(plays, 0, "no autoplay");
  assert.match(card().textContent, /2:05/);
  assert.match(card().textContent, /1\.9kB/);
  const play = button("Play voice.mp3");
  assert.ok(play);
  assert.equal(play.disabled, false);
  const element = audio();
  Object.defineProperty(element, "play", { configurable: true, value: async () => { plays++; } });
  await click(play);
  assert.equal(plays, 1);
  assert.equal(card().querySelector("[aria-live]"), null);

  Object.defineProperty(element, "currentTime", { configurable: true, writable: true, value: 30 });
  await act(async () => { element.dispatchEvent(new window.Event("timeupdate")); await flush(); });
  assert.match(card().textContent, /0:30 \/ 2:05/);
  assert.equal(card().querySelector("[aria-live]"), null);

  const range = card().querySelector<HTMLInputElement>("input[type=range]");
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  setValue.call(range, "60");
  await act(async () => { range.dispatchEvent(new window.Event("input", { bubbles: true })); await flush(); });
  assert.equal(element.currentTime, 60);
  assert.match(card().textContent, /1:00 \/ 2:05/);
});

test("an unknown duration keeps playback usable without a seek bar, and a decode failure offers Retry", async () => {
  await render(h(WorkspaceFileContext, { value: workspace }, h(MessageFileStack, { text })));
  await withDuration(Number.NaN);
  const range = card().querySelector<HTMLInputElement>("input[type=range]");
  assert.equal(range.disabled, true);
  assert.match(range.getAttribute("aria-label"), /duration unknown/);
  assert.match(card().textContent, /1\.9kB/);
  assert.equal(button("Play voice.mp3").disabled, false);

  await act(async () => { audio().dispatchEvent(new window.Event("error")); await flush(); });
  assert.match(card().querySelector('[role="alert"]').textContent, /Couldn't play audio/);
  const retry = [...card().querySelectorAll("button")].find((element) => element.textContent === "Retry");
  await click(retry);
  assert.ok(!card().querySelector('[role="alert"]'), "Retry leaves the error state");
  assert.ok(button("Play voice.mp3"));
});

test("Retry signs the sound again, and a duration learned after metadata makes it seekable", async () => {
  let signed = 0;
  t3.call = async (tag) => { assert.equal(tag, "assets.createUrl"); signed++; return { relativeUrl: `/assets/voice.mp3?v=${signed}` }; };
  await render(h(WorkspaceFileContext, { value: workspace }, h(MessageFileStack, { text })));
  await withDuration(Number.POSITIVE_INFINITY);
  const range = () => card().querySelector<HTMLInputElement>("input[type=range]");
  assert.equal(range().disabled, true);
  Object.defineProperty(audio(), "duration", { configurable: true, value: 42 });
  await act(async () => { audio().dispatchEvent(new window.Event("durationchange")); await flush(); });
  assert.equal(range().disabled, false, "a stream that learns its length can seek");

  assert.equal(signed, 1);
  await act(async () => { audio().dispatchEvent(new window.Event("error")); await flush(); });
  await click([...card().querySelectorAll("button")].find((element) => element.textContent === "Retry"));
  assert.equal(signed, 2, "an expired URL is not reused");
  assert.match(audio().getAttribute("src"), /v=2$/);
});

test("a finished Bot message plays the snapshot it linked; a newer message gets its own; streaming and Library stay live", async () => {
  const posts: Array<Record<string, string>> = [];
  mock.restoreAll();
  resetFileSnapshots();
  mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    if (String(url) === "/api/file-snapshots" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, string>;
      posts.push(body);
      const id = (body.itemId === "m1" ? "a" : "b").repeat(64);
      return new Response(JSON.stringify({ snapshot: { id, name: "voice.mp3", size: 1946, mimeType: "audio/mpeg", sha256: id, url: `/api/file-snapshots/${id}/voice.mp3` } }), { status: 200 });
    }
    return new Response(null, { status: 200, headers: { "content-length": "1946" } });
  });
  const bubble = (itemId: string, streaming = false) => h(WorkspaceFileContext, { value: workspace }, h(BotBubble, { text, threadId: "main", itemId, streaming }));

  await render(bubble("m1"));
  assert.equal(audio().getAttribute("src"), `/api/file-snapshots/${"a".repeat(64)}/voice.mp3`);
  assert.deepEqual(posts.map((post) => [post.workspaceRoot, post.threadId, post.itemId, post.path]), [["/workspace/bots/example", "main", "m1", "library/voice.mp3"]]);

  await render(bubble("m2"));
  assert.equal(audio().getAttribute("src"), `/api/file-snapshots/${"b".repeat(64)}/voice.mp3`, "the revised file in a new message is not frozen to m1's copy");

  await act(async () => root.unmount()); root = createRoot(host);
  await render(bubble("m3", true));
  assert.equal(audio().getAttribute("src"), "/t3/assets/voice.mp3", "a message still streaming shows the live file");
  await render(h(WorkspaceFileContext, { value: workspace }, h(MessageFileStack, { text })));
  assert.equal(audio().getAttribute("src"), "/t3/assets/voice.mp3", "outside a message (Library, browser) the file stays live");
  assert.equal(posts.length, 2);
});

test("a sound whose snapshot is gone says so instead of loading forever", async () => {
  mock.restoreAll();
  resetFileSnapshots();
  mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => String(url) === "/api/file-snapshots" && init?.method === "POST"
    ? new Response(JSON.stringify({ error: "The saved snapshot is no longer available." }), { status: 410 })
    : new Response(null, { status: 200 }));
  await render(h(WorkspaceFileContext, { value: workspace }, h(BotBubble, { text, threadId: "main", itemId: "gone" })));
  assert.match(card().querySelector('[role="status"]').textContent, /no longer available/);
  assert.equal(button("Loading voice.mp3"), undefined, "no endless spinner");
});

test("a finished message captures every file it links, folded ones too, without signing live copies", async () => {
  const posts: string[] = [];
  let signed = 0;
  t3.call = async () => { signed++; return { relativeUrl: "/assets/live" }; };
  mock.restoreAll();
  resetFileSnapshots();
  mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    if (String(url) === "/api/file-snapshots" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, string>;
      posts.push(body.path);
      const id = String(posts.length).padStart(64, "0");
      return new Response(JSON.stringify({ snapshot: { id, name: body.path.split("/").at(-1), size: 10, mimeType: "application/pdf", sha256: id, url: `/api/file-snapshots/${id}/x.pdf` } }), { status: 200 });
    }
    return new Response(null, { status: 200 });
  });
  const many = Array.from({ length: 6 }, (_, index) => `[shot-${index}.png](library/shot-${index}.png)`).join("\n\n");
  await render(h(WorkspaceFileContext, { value: workspace }, h(BotBubble, { text: many, threadId: "main", itemId: "m9" })));
  assert.ok([...document.querySelectorAll("button")].some((element) => /more files/.test(element.getAttribute("aria-label") ?? "")), "some files are folded away");
  assert.deepEqual([...new Set(posts)].sort(), Array.from({ length: 6 }, (_, index) => `library/shot-${index}.png`).sort());
  assert.equal(signed, 0, "cards in a finished message never sign the live file");

  // A document card loads once it is seen; the render where it becomes visible must not sign either.
  const observer = Object.getOwnPropertyDescriptor(globalThis, "IntersectionObserver");
  Reflect.deleteProperty(globalThis, "IntersectionObserver");
  try {
    await render(h(WorkspaceFileContext, { value: workspace }, h(BotBubble, { text: "[report.pdf](library/report.pdf)", threadId: "main", itemId: "m10" })));
  } finally { if (observer) Object.defineProperty(globalThis, "IntersectionObserver", observer); }
  assert.ok(posts.includes("library/report.pdf"));
  assert.equal(signed, 0, "a card scrolling into view never signs the live file");
});

test("unavailable image and video tiles in MessageFileStack are disabled while a folded +N more tile stays enabled", async () => {
  const openFile = mock.fn();
  let signed = 0;
  t3.call = async () => { signed++; return { relativeUrl: "/assets/live" }; };
  mock.restoreAll();
  resetFileSnapshots();
  mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => String(url) === "/api/file-snapshots" && init?.method === "POST"
    ? new Response(null, { status: 410 })
    : new Response(null, { status: 200 }));
  const observer = Object.getOwnPropertyDescriptor(globalThis, "IntersectionObserver");
  Reflect.deleteProperty(globalThis, "IntersectionObserver");
  try {
    await render(h(WorkspaceFileContext, { value: { ...workspace, itemId: "gone-media", openFile } },
      h(MessageFileStack, { text: "[weekly.png](library/weekly.png)\n\n[demo.mp4](library/demo.mp4)" })));
    for (const name of ["weekly.png", "demo.mp4"]) {
      const tile = button(`${name}, Unavailable`);
      assert.ok(tile, `${name} has unavailable label`);
      assert.equal(tile.disabled, true);
      assert.ok(tile.classList.contains("border-dashed"));
      assert.match(tile.textContent, /Unavailable/);
      assert.equal(button(`Open ${name}`), undefined);
      await click(tile);
    }
    assert.equal(openFile.mock.callCount(), 0);
    assert.equal(signed, 0, "never falls back to live signing");

    // Folded media row: the last tile doubles as the "+N more" expander and stays enabled even on 410.
    const folded = [
      "[shot-0.png](library/shot-0.png)",
      "[shot-1.mp4](library/shot-1.mp4)",
      "[shot-2.png](library/shot-2.png)",
      "[shot-3.png](library/shot-3.png)",
      "[shot-4.mp4](library/shot-4.mp4)",
    ].join("\n\n");
    await render(h(WorkspaceFileContext, { value: { ...workspace, itemId: "gone-folded", openFile } },
      h(MessageFileStack, { text: folded })));
    assert.equal(button("shot-0.png, Unavailable")?.disabled, true);
    assert.equal(button("shot-1.mp4, Unavailable")?.disabled, true);
    const expander = button("Show 3 more files");
    assert.ok(expander, "folded +N more tile keeps its expander label");
    assert.equal(expander.disabled, false, "folded +N more tile stays clickable");
    assert.equal(expander.classList.contains("border-dashed"), false);
    assert.equal(expander.textContent, "+3", "expander overlay does not collide with Unavailable badge");

    await click(expander);
    assert.equal(button("Show 3 more files"), undefined);
    for (const name of ["shot-0.png", "shot-1.mp4", "shot-2.png", "shot-3.png", "shot-4.mp4"]) {
      const tile = button(`${name}, Unavailable`);
      assert.ok(tile, `${name} shows unavailable after expanding`);
      assert.equal(tile.disabled, true);
      assert.ok(tile.classList.contains("border-dashed"));
    }

    // Localized unavailable label follows the active locale.
    await render(h(I18nProvider, { initialLocale: "es", persist: false, syncDocument: false },
      h(WorkspaceFileContext, { value: { ...workspace, itemId: "gone-es", openFile } },
        h(MessageFileStack, { text: "[weekly.png](library/weekly.png)\n\n[notes.pdf](library/notes.pdf)" }))));
    await act(async () => { await flush(); });
    assert.equal(button("weekly.png, No disponible")?.disabled, true);
    assert.equal(button("notes.pdf, No disponible")?.disabled, true);
  } finally {
    if (observer) Object.defineProperty(globalThis, "IntersectionObserver", observer);
  }
});
