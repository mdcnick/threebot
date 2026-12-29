import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { domWindow, entryChunk } from "./support.mts";

// The real Avatar in a DOM: an animation is one more image over the still, and each fallback drops it.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://avatar-animation.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "CustomEvent", "localStorage", "matchMedia", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle"]) Object.defineProperty(globalThis, key, { configurable: true, value: typeof window[key] === "function" ? window[key].bind(window) : window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await (await import("./support.mts")).buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "avatar-animation-render",
    resolveId: (id) => id.endsWith("virtual:avatar-animation-render") ? "\0avatar-animation-render" : undefined,
    load: (id) => id === "\0avatar-animation-render" ? `export { createElement, act } from "react"; export { createRoot } from "react-dom/client"; export { Avatar } from ${JSON.stringify(`${src}components/Avatar.tsx`)}; export { animationSizeError } from ${JSON.stringify(`${src}components/AvatarEditor.tsx`)};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:avatar-animation-render", write: false },
});
const dir = await mkdtemp(join(tmpdir(), "avatar-animation-render-"));
const file = join(dir, "entry.mjs"); await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, Avatar, animationSizeError } = await import(pathToFileURL(file).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(dir, { recursive: true, force: true }); });

const still = "/api/bots/alpha/avatar/" + "a".repeat(64) + ".png";
const animation = "/api/bots/alpha/avatar/" + "b".repeat(64) + ".webp";
const images = (host) => [...host.querySelectorAll("img")].map((img) => img.getAttribute("src"));

async function render(node) {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(node); });
  const shown = images(host);
  await act(async () => { root.unmount(); });
  host.remove();
  return shown;
}

test("a big enough avatar shows the animation over the still", async () => {
  assert.deepEqual(await render(h(Avatar, { picture: still, animation, size: 112 })), [still, animation]);
  assert.deepEqual(await render(h(Avatar, { picture: still, animation, size: 36 })), [still, animation]);
});

test("the still alone is shown when the avatar is small, still, or has no animation", async () => {
  assert.deepEqual(await render(h(Avatar, { picture: still, animation, size: 16 })), [still]);
  assert.deepEqual(await render(h(Avatar, { picture: still, animation, size: 112, still: true })), [still]);
  assert.deepEqual(await render(h(Avatar, { picture: still, size: 112 })), [still]);
});

test("reduced motion shows the still", async () => {
  const original = window.matchMedia;
  window.matchMedia = (query) => ({ ...original.call(window, query), matches: query.includes("prefers-reduced-motion"), addEventListener() {}, removeEventListener() {} });
  try {
    assert.deepEqual(await render(h(Avatar, { picture: still, animation, size: 112 })), [still]);
  } finally { window.matchMedia = original; }
});

test("an animation that cannot load leaves the still showing", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(h(Avatar, { picture: still, animation, size: 112 })); });
  const moving = [...host.querySelectorAll("img")].find((img) => img.getAttribute("src") === animation);
  assert.ok(moving, "the animation is attempted first");
  await act(async () => { moving.dispatchEvent(new window.Event("error")); });
  assert.deepEqual(images(host), [still], "offline or refused bytes fall back to the still");
  await act(async () => { root.unmount(); });
  host.remove();
});

test("an upload too large to keep moving says so, measured on the decoded bytes", () => {
  const dataUrl = (bytes: number) => `data:image/gif;base64,${Buffer.alloc(bytes).toString("base64")}`;
  const ten = 10 * 1024 * 1024;
  assert.equal(animationSizeError(dataUrl(ten)), null, "exactly 10 MB still fits");
  assert.equal(animationSizeError(dataUrl(ten - 1)), null);
  // The base64 text of 10 MB is ~13.3 MB, so counting characters would refuse this one.
  assert.equal(animationSizeError(dataUrl(ten + 1)), "Choose an animation smaller than 10 MB");
  assert.equal(animationSizeError(dataUrl(2 * ten)), "Choose an animation smaller than 10 MB");
  // The data URL's own prefix is not payload.
  assert.equal(animationSizeError("data:image/webp;base64," + Buffer.alloc(ten).toString("base64")), null);
});
