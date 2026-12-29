import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://bot-map.test" }));
for (const key of ["window", "document", "navigator", "localStorage", "HTMLElement", "Event", "ResizeObserver"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.fetch = async () => new Response("{}", { status: 404 });

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "bot-map-test",
    resolveId: (id) => id.endsWith("virtual:bot-map") ? "\0bot-map" : undefined,
    load: (id) => id === "\0bot-map" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { WorkPage } from ${JSON.stringify(join(src, "components/Work.tsx"))};
      export { t3 } from ${JSON.stringify(join(src, "lib/t3.ts"))};
      export { Sidebar } from ${JSON.stringify(join(src, "components/Sidebar.tsx"))};
      export { openBotMap, useApp, watchedView } from ${JSON.stringify(join(src, "store.ts"))};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:bot-map", write: false },
});
const directory = await mkdtemp(join(tmpdir(), "bot-map-test-"));
const file = join(directory, "sidebar.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, Sidebar, WorkPage, t3, openBotMap, useApp, watchedView } = await import(pathToFileURL(file).href);
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true });
});

test("Work opens Bot Map with Projects off or on, and links to the board when enabled", async () => {
  t3.call = async () => ({});
  const root = createRoot(document.body);
  try {
    for (const projects of [false, true]) {
      await act(async () => {
        useApp.setState({ settings: { sections: [], beta: { projects } }, settingsConfirmed: true, page: null });
        root.render(h(Sidebar));
      });
      assert.equal(document.querySelector('[aria-label="Bot Map"]'), null);
      await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Work"]')!.click());
      assert.equal(useApp.getState().page, "work");
      await act(async () => root.render(h(WorkPage)));
      const map = document.querySelector<HTMLButtonElement>('[aria-label="Bot Map"]');
      const board = document.querySelector<HTMLButtonElement>('[aria-label="Projects"]');
      assert.ok(map);
      assert.match(map.getAttribute("aria-description") ?? "", /^\d+ Bots?$/);
      assert.equal(!!board, projects);
      if (board) {
        await act(async () => board.click());
        assert.equal(useApp.getState().page, "projects");
      }
      await act(async () => map.click());
      assert.equal(useApp.getState().page, "map");
    }
  } finally {
    await act(async () => root.unmount());
  }
});

test("the Bot Map leaves the selected conversation eligible for notifications", (t) => {
  t.mock.getter(document, "visibilityState", () => "visible");
  t.mock.method(document, "hasFocus", () => true);
  useApp.setState({ page: null, selected: "alpha", selectedThreadId: "routine-thread" });
  assert.deepEqual(watchedView(), { bot: "alpha", room: null, thread: "routine-thread" });
  openBotMap();
  assert.deepEqual(watchedView(), { bot: null, room: null, thread: null });
});
