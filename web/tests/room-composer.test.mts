import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk, isModule } from "./support.mts";

// The real room composer, the real store call and the real HTTP boundary: only T3's upload RPC and
// the gateway's room API are answered by this test.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://room-composer.test", width: 390, height: 844 }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver", "ResizeObserver", "MutationObserver", "location"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
const matchMedia = window.matchMedia.bind(window);
window.matchMedia = (query) => matchMedia(query === "(max-width: 760px), (pointer: coarse)" ? "(max-width: 760px)" : query);

const src = fileURLToPath(new URL("../src/", import.meta.url));
const roomView = `${src}components/RoomView.tsx`;
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "room-composer-test",
    resolveId: (id) => id.endsWith("virtual:room-composer") ? "\0room-composer" : undefined,
    load: (id) => id === "\0room-composer" ? `
      export { createElement, act, StrictMode } from "react";
      export { createRoot } from "react-dom/client";
      export { RoomComposer, RoomView } from ${JSON.stringify(roomView)};
      export { Sidebar } from ${JSON.stringify(`${src}components/Sidebar.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3, T3Client } from ${JSON.stringify(`${src}lib/t3.ts`)};
      export { readRoomDraft } from ${JSON.stringify(`${src}lib/roomDrafts.ts`)};
      export { I18nProvider } from ${JSON.stringify(`${src}i18n/index.tsx`)};
      export { catalog as es } from ${JSON.stringify(fileURLToPath(new URL("../../shared/i18n/locales/es.mts", import.meta.url)))};` : undefined,
    transform: (code, id) => isModule(id, roomView) ? { code: `${code}\nexport { RoomComposer };`, map: null } : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:room-composer", write: false },
});
const entry = entryChunk(bundle);
assert.ok(entry);
const directory = await mkdtemp(join(tmpdir(), "bot-room-composer-"));
const filename = join(directory, "room.mjs");
await writeFile(filename, entry.code);
// One module instance: a second import would bring its own copy of React and break hooks.
const loaded = import(pathToFileURL(filename).href);
let runtime, root, host, requests, uploads, serial = 0;
const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;
const members = [
  { slug: "alpha", name: "Alpha", label: "", color: "teal", shape: "sphere", avatarImage: null, threadId: "thread-alpha", status: "ready", model: null, runtimeMode: "auto", lastTurnAt: null },
  { slug: "beta", name: "Beta", label: "", color: "violet", shape: "blob", avatarImage: null, threadId: "thread-beta", status: "ready", model: null, runtimeMode: "auto", lastTurnAt: null },
];
const props = { roomId: "room-1", members, mentionPolicy: "anywhere", lead: "alpha", defaultResponder: "lead", running: false, stopping: false, onStop() {} };

const deferred = <T = unknown,>() => { let resolve!: (value: T) => void; let reject!: (reason?: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const file = (name = "photo.png") => new window.File(["data"], name, { type: "image/png" });
const composerActions = () => host.querySelector('[aria-label="Composer actions"]');
const menuItem = (label) => [...host.querySelectorAll('[role="menuitem"]')].find((element) => element.textContent.trim() === label);
const pending = () => host.querySelectorAll(".chat-pending-attachment");
const send = () => host.querySelector('[aria-label="Send"]');
const textarea = () => host.querySelector("textarea");
const click = async (element) => runtime.act(async () => { element.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); });
const type = async (value) => runtime.act(async () => {
  const element = textarea();
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
  setter.call(element, value);
  element.dispatchEvent(new window.Event("input", { bubbles: true }));
});
const choose = async (name = "photo.png") => {
  await click(composerActions());
  await click(menuItem("Choose File"));
  const input = host.querySelector('input[aria-label="Files"]');
  const transfer = new window.DataTransfer(); transfer.items.add(file(name));
  await runtime.act(async () => { input.files = transfer.files; input.dispatchEvent(new window.Event("change", { bubbles: true })); });
};
const finishUpload = async (index = 0) => {
  const upload = uploads[index];
  await runtime.act(async () => upload.resolve(new Response("", { status: 200 })));
  await runtime.act(async () => {});
};

beforeEach(async () => {
  localStorage.clear();
  requests = []; uploads = [];
  // happy-dom's File is not a Node Blob, so the preview URL is stubbed like the chat tests do.
  URL.createObjectURL = () => `blob:room-${serial}-${uploads.length}`;
  URL.revokeObjectURL = () => {};
  runtime = await loaded;
  runtime.t3.stream = () => ({ cancel() {}, done: Promise.resolve(), live: () => false });
  runtime.t3.call = async (method, payload) => {
    if (method === "assets.createUrl") return { relativeUrl: `/assets/${payload.resource.attachmentId}` };
    assert.equal(method, "attachments.createUploadUrl");
    return { attachmentId: `uploaded-${payload.name}`, relativeUrl: `/upload/${payload.name}` };
  };
  globalThis.fetch = (input: any, init?: any): Promise<Response> => {
    const url = String(input);
    if (url.startsWith("/t3/upload/")) { const result = deferred<Response>(); uploads.push({ url, init, ...result }); return result.promise; }
    if (url.endsWith("/reset")) {
      const result = deferred<Response>();
      requests.push({ url: String(url), init, ...result });
      return result.promise;
    }
    // The gateway's other room routes are irrelevant here; a failed poll is what the store expects.
    if (!url.endsWith("/messages")) return Promise.resolve(new Response("{}", { status: 500 }));
    const result = deferred<Response>();
    requests.push({ url, init, ...result });
    return result.promise;
  };
  host = document.createElement("main");
  document.body.append(host);
  root = runtime.createRoot(host);
});
afterEach(async () => {
  // A send still on its way belongs to its room, not to the composer: don't leave one for the next test.
  await runtime.act(async () => { for (const request of requests) request.resolve(new Response("{}", { status: 500 })); });
  await runtime.act(async () => root.unmount()); document.body.replaceChildren(); });
after(async () => {
  URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke;
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close(); await rm(directory, { recursive: true });
});

const mount = async () => {
  const { RoomComposer } = await loaded;
  await runtime.act(async () => root.render(runtime.createElement(RoomComposer, props)));
};

test("a file dropped outside the room composer attaches to its draft", async () => {
  await mount();
  const drop = Object.assign(new window.Event("drop", { bubbles: true, cancelable: true }), {
    dataTransfer: { types: ["Files"], files: [file()] },
  });
  await runtime.act(async () => { host.dispatchEvent(drop); });
  assert.ok(drop.defaultPrevented);
  assert.equal(pending().length, 1);
  assert.equal(uploads.length, 1);
});

async function dropOnRoom() {
  const { useApp, createElement: h, Sidebar } = runtime;
  const room = { id: props.roomId, name: "Team", members, mode: "panel" };
  useApp.setState({ rooms: { [room.id]: room }, settings: { sections: [] }, sidebarCompact: true });
  await runtime.act(async () => root.render(h(Sidebar)));
  const row = host.querySelector('[data-drop-room="room-1"]');
  const drop = Object.assign(new window.Event("drop", { bubbles: true, cancelable: true }), {
    dataTransfer: { types: ["Files"], files: [file()] },
  });
  await runtime.act(async () => { row.dispatchEvent(drop); });
  assert.ok(drop.defaultPrevented);
  assert.equal(useApp.getState().selectedRoom, room.id);
  assert.equal(uploads.length, 0);
}

test("a Sidebar Room drop waits for its composer and focuses it once", async () => {
  const { useApp, createElement: h, StrictMode, RoomComposer } = runtime;
  await dropOnRoom();
  await runtime.act(async () => root.render(h(StrictMode, null, h(RoomComposer, props))));
  assert.equal(pending().length, 1);
  assert.equal(uploads.length, 1);
  assert.equal(document.activeElement, textarea());
  useApp.setState({ page: null, selectedRoom: null, sidebarCompact: false });
});

test("leaving a loading Room cancels its drop before a later visit", async () => {
  await dropOnRoom();
  await runtime.act(async () => runtime.useApp.setState({ page: null, selectedRoom: null, sidebarCompact: false }));
  await mount();
  assert.equal(pending().length, 0);
  assert.equal(uploads.length, 0);
});

test("a draft keeps a file whose upload was interrupted", async () => {
  localStorage.setItem("threebot.room.draft.room-1", JSON.stringify({
    text: "Hola",
    attachments: [],
    uploading: [{ type: "image", id: "u1", name: "foto.png", mimeType: "image/png", sizeBytes: 4 }],
  }));
  const draft = runtime.readRoomDraft("room-1");
  assert.equal(draft.text, "Hola");
  assert.equal(draft.uploading.length, 1);
  assert.equal(draft.uploading[0].name, "foto.png");
});

test("an empty composer has no attachment strip", async () => {
  await mount();
  assert.equal(host.querySelector(".composer-pending"), null, "the empty strip is not rendered");
  await choose();
  assert.ok(host.querySelector(".composer-pending"), "the strip appears with a pending file");
});

test("a file can be sent on its own, and the room message carries its metadata", async () => {
  await mount();
  assert.equal(send(), null, "no send button while there is nothing to send");
  await choose();
  assert.equal(pending().length, 1, "the chip shows while it uploads");
  assert.equal(send().disabled, true, "an unfinished upload cannot be sent");
  await finishUpload();
  assert.ok(send(), "a ready file offers Send without text");
  await click(send());
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/rooms/room-1/messages");
  assert.deepEqual(JSON.parse(requests[0].init.body), {
    text: "", mentions: [], replyTo: null,
    attachments: [{ type: "image", id: "uploaded-photo.png", name: "photo.png", mimeType: "image/png", sizeBytes: 4 }],
  });
  await runtime.act(async () => requests[0].resolve(Response.json({ turn: { id: "t1" } })));
  assert.equal(pending().length, 0, "the composer empties after the send");
  assert.equal(textarea().value, "");
});

test("start over sits in the composer menu, asks first and keeps the draft", async () => {
  await mount();
  await type("Hola");
  await choose();
  await finishUpload();
  await click(composerActions());
  await click(menuItem("Start over"));
  const confirm = host.querySelector('[role="group"][aria-label="Start over"]');
  assert.ok(confirm, "the confirmation replaces the menu");
  assert.match(confirm.textContent, /fresh session/);
  await click([...confirm.querySelectorAll("button")].find((button) => button.textContent.trim() === "Start over"));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/rooms/room-1/reset");
  assert.equal(requests[0].init.method, "POST");
  await runtime.act(async () => requests[0].resolve(Response.json({ room: { id: "room-1" } })));
  assert.equal(textarea().value, "Hola", "unsent text is not part of the conversation being cleared");
  assert.equal(pending().length, 1, "a chosen file is still there to send into the new session");
  assert.equal(host.querySelector('[role="group"][aria-label="Start over"]'), null);
});

test("the menu takes focus on its first item, moves with arrows and returns it to the plus", async () => {
  await mount();
  await click(composerActions());
  const items = () => [...host.querySelectorAll('[role="menuitem"]')];
  assert.equal(document.activeElement, items()[0], "a menu opens on its first item");
  await runtime.act(async () => {
    items()[0].dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  assert.equal(document.activeElement, items()[1], "ArrowDown moves to the next action");
  await runtime.act(async () => {
    items()[1].dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  assert.equal(host.querySelector('[role="menu"]'), null, "Escape closes the menu");
  assert.equal(document.activeElement, composerActions(), "and the plus holds focus again");
});

test("changing the room closes the composer menu", async () => {
  await mount();
  await click(composerActions());
  assert.ok(host.querySelector('[role="menu"]'));
  await runtime.act(async () => {
    const { RoomComposer } = await loaded;
    root.render(runtime.createElement(RoomComposer, { ...props, roomId: "room-2" }));
  });
  assert.equal(host.querySelector('[role="menu"]'), null, "the menu does not follow the composer to another room");
});

test("cancel on the reset question gives the plus its focus back", async () => {
  await mount();
  await click(composerActions());
  await click(menuItem("Start over"));
  const confirm = host.querySelector('[role="group"][aria-label="Start over"]');
  const cancel = [...confirm.querySelectorAll("button")].find((button) => button.textContent.trim() === "Cancel");
  assert.equal(document.activeElement, cancel, "the calm answer holds focus, not the reset");
  await click(cancel);
  assert.equal(host.querySelector('[role="group"][aria-label="Start over"]'), null);
  assert.equal(document.activeElement, composerActions());
});

test("a pending file is named in its picture and in its remove button", async () => {
  await mount();
  await choose("informe.pdf");
  assert.equal(host.querySelector(".chat-pending-attachment img").getAttribute("alt"), "informe.pdf");
  assert.equal(host.querySelector(".chat-pending-attachment button").getAttribute("aria-label"), "Remove informe.pdf");
});

test("a removed file is not sent, and text alone still sends", async () => {
  await mount();
  await choose();
  await finishUpload();
  await click(host.querySelector(".chat-pending-attachment button"));
  assert.equal(pending().length, 0);
  assert.equal(send(), null);
  await type("Hola");
  await click(send());
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(requests[0].init.body), { text: "Hola", mentions: [], replyTo: null, attachments: [] });
});

test("the draft keeps its text and its uploaded files across a remount", async () => {
  await mount();
  await type("Pendiente");
  await choose("informe.pdf");
  await finishUpload();
  await runtime.act(async () => root.unmount());
  host.replaceChildren();
  root = runtime.createRoot(host);
  await runtime.act(async () => root.render(runtime.createElement(
    runtime.StrictMode, null, runtime.createElement(runtime.RoomComposer, props),
  )));
  assert.equal(textarea().value, "Pendiente");
  assert.equal(pending().length, 1, "the file survives without its blob preview");
  await click(pending()[0].querySelector('button[aria-label^="Remove"]'));
  assert.equal(pending().length, 0, "the restored attachment can be removed after StrictMode replay");
});

test("unmounting releases ready and uploading attachment previews", async () => {
  const revoked: string[] = [];
  let created = 0;
  URL.createObjectURL = () => `blob:unmount-${++created}`;
  URL.revokeObjectURL = (url) => { revoked.push(url); };
  await mount();
  await choose("ready.png");
  await finishUpload();
  await choose("uploading.png");
  assert.equal(pending().length, 2);
  assert.deepEqual(revoked, ["blob:unmount-1"]);
  await runtime.act(async () => root.unmount());
  assert.deepEqual(revoked, ["blob:unmount-1", "blob:unmount-2", "blob:unmount-3"]);
  await finishUpload(1);
  assert.equal(uploads[1].init.signal.aborted, true);
  assert.equal(created, 3, "a late response cannot allocate a preview after cancellation");
  assert.deepEqual(revoked, ["blob:unmount-1", "blob:unmount-2", "blob:unmount-3"]);
});

test("clicking a translated everyone mention chip removes the canonical @everyone or @all token", async () => {
  await runtime.act(async () => root.render(runtime.createElement(
    runtime.I18nProvider,
    { initialLocale: "es", loaders: { es: async () => runtime.es }, persist: false, syncDocument: false },
    runtime.createElement(runtime.RoomComposer, props),
  )));
  await runtime.act(async () => {});

  await type("@everyone Please review");
  const everyoneChip = host.querySelector('button[aria-label="Quitar @Todos"]');
  assert.ok(everyoneChip, "expected Spanish recipient chip for @everyone");
  assert.equal(everyoneChip.textContent.trim(), "Todos");
  await click(everyoneChip);
  assert.equal(textarea().value, "Please review");
  assert.equal(host.querySelector('button[aria-label="Quitar @Todos"]'), null);

  await type("@all Please review");
  const allChip = host.querySelector('button[aria-label="Quitar @Todos"]');
  assert.ok(allChip, "expected Spanish recipient chip for @all");
  await click(allChip);
  assert.equal(textarea().value, "Please review");
  assert.equal(host.querySelector('button[aria-label="Quitar @Todos"]'), null);
});

test("a late room receipt only clears the submitted text and files, even after a double tap", async () => {
  await mount(); await type("First message"); await choose("first.png"); await finishUpload();
  const button = send();
  await runtime.act(async () => { button.click(); button.click(); });
  assert.equal(requests.length, 1);
  await type("Next message"); await choose("second.png"); await finishUpload(1);
  await runtime.act(async () => requests[0].resolve(Response.json({ turn: { id: "sent" } })));
  assert.equal(textarea().value, "Next message");
  assert.equal(pending().length, 1);
  assert.equal(pending()[0].querySelector("img").alt, "second.png");
  const persisted = runtime.readRoomDraft("room-1");
  assert.equal(persisted.text, "Next message");
  assert.deepEqual(persisted.attachments.map(item => item.name), ["second.png"]);
});

test("leaving a room mid-send and coming back can't send the message twice", async () => {
  await mount(); await type("Ship it"); await choose("first.png"); await finishUpload();
  await click(send());
  await runtime.act(async () => root.render(null));
  await mount();
  assert.equal(textarea().value, "Ship it", "the draft stays until the send is confirmed");
  assert.equal(send().disabled, true);
  await click(send());
  assert.equal(requests.length, 1);
  await runtime.act(async () => requests[0].resolve(Response.json({ turn: { id: "sent" } })));
  assert.equal(textarea().value, "");
  assert.equal(pending().length, 0);
  assert.equal(runtime.readRoomDraft("room-1").text, "");
});

test("a send that lands after coming back keeps what was typed since, and a failed one can be retried", async () => {
  await mount(); await type("First");
  await click(send());
  await runtime.act(async () => root.render(null));
  await mount(); await type("Second");
  await runtime.act(async () => requests[0].resolve(Response.json({ turn: { id: "sent" } })));
  assert.equal(textarea().value, "Second");
  assert.equal(send().disabled, false);

  await click(send());
  await runtime.act(async () => root.render(null));
  await mount();
  await runtime.act(async () => requests[1].resolve(new Response("{}", { status: 500 })));
  assert.equal(textarea().value, "Second");
  assert.equal(send().disabled, false);
  assert.ok(host.querySelector('[role="alert"]'), "the failure is shown to whoever came back");
});

test("re-entering a room under StrictMode does not get stuck if the in-flight send finishes between mount and effect", async () => {
  await mount(); await type("Strict race");
  await click(send());
  await runtime.act(async () => root.unmount());
  host.replaceChildren();
  root = runtime.createRoot(host);
  await runtime.act(async () => {
    root.render(runtime.createElement(runtime.StrictMode, null, runtime.createElement(runtime.RoomComposer, props)));
    requests[0].resolve(Response.json({ turn: { id: "sent" } }));
  });
  assert.equal(textarea().value, "");
  await type("After race");
  assert.equal(send().disabled, false);
});

test("a mixed room subscribes on each member's machine and renders the remote reply once", async (t) => {
  const { t3, T3Client, useApp, RoomView } = runtime;
  const at = "2026-01-01T00:00:00Z";
  const room = {
    id: "mixed", name: "Team", members, formerMembers: [{ ...members[1], slug: "gamma", threadId: "old", removed: true }],
    settings: { mode: "panel", lead: "alpha", defaultResponder: "everyone", mentionPolicy: "anywhere" },
    turns: [{ id: "turn", at, text: "Review", status: "done", runs: [{ slug: "beta", runId: "run", replyItemId: "reply", status: "replied" }] }],
  };
  const bots = { alpha: { ...members[0], environmentId: "local" }, beta: { ...members[1], environmentId: "local", activeEnvironmentId: "peer" } };
  const historicalBots = { archived: { slug: "gamma", environmentId: "peer" } };
  const machines = [{ environmentId: "peer", route: "direct" }, { environmentId: "other", route: "direct" }];
  useApp.setState({ bots, historicalBots, machines, selectedRoom: room.id, roomView: room, roomStale: false, roomGone: false, threadData: {} });
  const streams = new Map();
  t.mock.method(T3Client.prototype, "connect", () => {});
  const stream = function (this: { environmentId?: string }, tag, payload, receive) {
    assert.equal(tag, "orchestration.subscribeThread");
    assert.equal(payload.acceptBoundedSnapshot, undefined);
    const key = `${this.environmentId ?? "local"}/${payload.threadId}`;
    streams.set(key, receive);
    return { cancel() { streams.delete(key); }, done: new Promise(() => {}), live: () => true };
  };
  t.mock.method(T3Client.prototype, "stream", stream);
  t.mock.method(t3, "stream", stream);
  await runtime.act(async () => root.render(runtime.createElement(RoomView, { roomId: room.id })));
  assert.deepEqual([...streams.keys()].sort(), ["local/thread-alpha", "peer/old", "peer/thread-beta"]);
  const reply = { id: "reply", threadId: "thread-beta", runId: "run", type: "assistant_message", text: "Remote answer", status: "completed", ordinal: 1, updatedAt: at };
  await runtime.act(async () => streams.get("peer/thread-beta")({ kind: "snapshot", projection: { turnItems: [reply] } }));
  assert.equal(host.textContent.match(/Remote answer/g)?.length, 1);
  assert.equal(useApp.getState().roomView.members[1].threadId, "thread-beta", "the saved room keeps the wire ID");
  await runtime.act(async () => useApp.setState({ bots: { ...bots, beta: { ...bots.beta, activeEnvironmentId: "other" } } }));
  assert.deepEqual([...streams.keys()].sort(), ["local/thread-alpha", "other/thread-beta", "peer/old"]);
  assert.doesNotMatch(host.textContent, /Remote answer/, "moving the Bot stops reading its old thread data");
  await runtime.act(async () => useApp.setState({ machines: [{ environmentId: "peer", route: "linked" }, { environmentId: "other", route: "none" }] }));
  assert.deepEqual([...streams.keys()], ["local/thread-alpha"], "link-only and expired routes cannot stream directly");
});
