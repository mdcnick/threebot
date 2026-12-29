// My Browser (Labs) in the app: Settings → Machines and a Bot's details, against a simulated gateway.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
} as unknown as typeof MessageChannel;
const window = domWindow(new Window({ url: "https://my-browser.test/", width: 1280, height: 860 }));
for (const key of ["window", "document", "navigator", "location", "history", "localStorage", "HTMLElement", "HTMLInputElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "MutationObserver", "ResizeObserver", "IntersectionObserver", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key as keyof typeof window] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.matchMedia = window.matchMedia.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' }, ssr: { noExternal: true },
  plugins: [{
    name: "my-browser-test",
    resolveId: (id) => (id.endsWith("virtual:my-browser") ? "\0my-browser" : undefined),
    load: (id) => id === "\0my-browser" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { SettingsDialog } from ${JSON.stringify(`${src}components/SettingsDialog.tsx`)};
      export { Details } from ${JSON.stringify(`${src}components/Details.tsx`)};
      export { notifyBrowserBridge } from ${JSON.stringify(`${src}store/events.ts`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined,
  }],
  build: { ssr: "virtual:my-browser", write: false },
});
const directory = await mkdtemp(join(tmpdir(), "my-browser-test-"));
const file = join(directory, "my-browser.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, SettingsDialog, Details, notifyBrowserBridge, useApp, t3 } = await import(pathToFileURL(file).href);
t3.call = async () => ({});
t3.stream = () => ({ cancel() {}, done: new Promise(() => {}) });
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true });
});

type Device = { id: string; label: string; createdAt: string; lastSeenAt: string | null; online: boolean; allowedBots: string[] };
const device = (over: Partial<Device> = {}): Device => ({ id: "dev_1", label: "Brave · Linux", createdAt: "2026-01-01T00:00:00Z", lastSeenAt: null, online: true, allowedBots: [], ...over });
let view: { devices: Device[]; blockedHosts: string[]; pairing: { expiresAt: string } | null; tools: Record<string, string> };
let requests: Array<{ method: string; url: string; body?: any }>;
/** An answer the next matching request gets instead of the default. */
let refuse: ((method: string, url: string) => Response | null) | null;
let codes = 0;
globalThis.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input), method = init.method ?? "GET";
  const body = init.body ? JSON.parse(String(init.body)) : undefined;
  if (!url.startsWith("/api/browser-bridge")) return Response.json({ error: "not found" }, { status: 404 });
  requests.push({ method, url, body });
  const refused = refuse?.(method, url);
  if (refused) return refused;
  if (url.endsWith("/pairing-code")) {
    const expiresAt = new Date(Date.now() + 600_000 + ++codes).toISOString();
    view.pairing = { expiresAt };
    return Response.json({ code: `ABCDE-FGHJ${codes}`, expiresAt }, { status: 201 });
  }
  if (method === "DELETE") {
    view.devices = view.devices.filter((entry) => !url.endsWith(entry.id));
    return Response.json({ ok: true });
  }
  const bot = /devices\/([^/]+)\/bots\/([^/]+)$/.exec(url);
  if (bot) {
    for (const entry of view.devices) if (entry.id === bot[1]) entry.allowedBots = body.allowed ? [bot[2]!] : [];
    view.tools = body.allowed ? { [bot[2]!]: view.tools[bot[2]!] ?? "pending" } : {};
  }
  if (url.endsWith("/blocked-hosts")) view.blockedHosts = body.hosts;
  return Response.json(structuredClone(view));
};

const bot = { slug: "lab", name: "Lab Bot", shape: "sphere", color: "teal", mainThreadId: "thread-main", projectId: null, workspaceRoot: "/tmp/lab" };
const settings = (myBrowser: boolean) => ({ userName: "Person", theme: "system", accent: "bot", timezone: "", autoReview: true, rules: { alwaysAsk: [], allowWithoutAsking: [] }, sections: [], defaultModel: null, beta: { projects: false, myBrowser } });
let root: any;

const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const run = (work: () => unknown = () => {}) => act(async () => { await work(); await flush(); });
beforeEach(() => {
  view = { devices: [], blockedHosts: [], pairing: null, tools: {} };
  requests = [];
  refuse = null;
  document.body.replaceChildren();
  useApp.setState({ settings: settings(true), settingsPane: "machines", bots: { lab: bot }, threads: {}, threadData: {}, tasks: [], providers: [], connection: "open", detailsOpen: true, detailsTab: "computer", dialog: null, machines: [] });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => run(() => root.unmount()));
const openSettings = () => run(() => root.render(h(SettingsDialog)));
const openDetails = () => run(() => root.render(h(Details, { bot, threadId: null })));

const text = () => document.body.textContent ?? "";
const button = (label: string) => {
  // The last one: a dialog on top is portaled after what it covers.
  const found = [...document.querySelectorAll("button")].reverse().find((entry) => entry.getAttribute("aria-label") === label || entry.textContent?.trim() === label);
  assert.ok(found, `a button "${label}"`);
  return found as HTMLButtonElement;
};
const click = (label: string) => run(() => button(label).click());
const changed = () => run(() => notifyBrowserBridge());
const toggle = () => document.querySelector('[role="switch"][aria-label="Let Lab Bot use Brave · Linux"]') as HTMLButtonElement;

test("with Labs off nothing is mounted or asked for, and Labs has no switch for it", async () => {
  useApp.setState({ settings: settings(false) });
  await openSettings();
  await run(() => useApp.setState({ settingsPane: "beta" }));
  assert.ok(!text().includes("My Browser"));
  await run(() => root.unmount());
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await openDetails();
  assert.ok(!document.querySelector("[data-my-browser]"));
  assert.deepEqual(requests, []);
});

test("Labs on still shows no switch for it in Labs", async () => {
  useApp.setState({ settingsPane: "beta" });
  await openSettings();
  assert.ok(!text().includes("My Browser"));
});

test("pairing shows the address and code, then the browser that used it", async () => {
  await openSettings();
  assert.ok(text().includes("No browser paired yet."));
  await click("Pair a browser");
  assert.ok(text().includes("https://my-browser.test"));
  assert.ok(text().includes("ABCDE-FGHJ1"));
  assert.ok(!JSON.stringify(localStorage).includes("ABCDE"));
  view.devices = [device()];
  view.pairing = null;
  await changed();
  assert.ok(text().includes("Brave · Linux is paired."));
  assert.ok(!text().includes("ABCDE"));
});

test("a spent or expired code says so and a new one can be asked for", async () => {
  codes = 0;
  await openSettings();
  await click("Pair a browser");
  view.pairing = null;
  await changed();
  assert.ok(text().includes("This code no longer works."));
  await click("New code");
  assert.ok(text().includes("ABCDE-FGHJ2"));
  assert.ok(!text().includes("This code no longer works."));
});

test("a code isn't called spent when the list couldn't be read", async () => {
  await openSettings();
  refuse = (method) => (method === "GET" ? Response.json({ error: "Busy." }, { status: 503 }) : null);
  await click("Pair a browser");
  assert.ok(text().includes("ABCDE-FGHJ"));
  assert.ok(!text().includes("This code no longer works."));
});

test("removing a browser asks first", async () => {
  view.devices = [device({ online: false, allowedBots: ["lab"] })];
  await openSettings();
  assert.ok(text().includes("Not connected yet · 1 Bot can use it"));
  await click("Remove Brave · Linux");
  assert.ok(text().includes("It disconnects now"));
  await click("Cancel");
  assert.ok(!requests.some((request) => request.method === "DELETE"));
  await click("Remove Brave · Linux");
  await click("Remove");
  assert.deepEqual(requests.filter((request) => request.method === "DELETE").map((request) => request.url), ["/api/browser-bridge/devices/dev_1"]);
  assert.ok(text().includes("No browser paired yet."));
});

test("blocked sites send the whole list, and a refused name stays typed with the reason", async () => {
  view.blockedHosts = ["bank.example"];
  await openSettings();
  const field = () => document.querySelector('input[aria-label="Site to block"]') as HTMLInputElement;
  const submit = async (value: string) => {
    await run(() => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(field(), value);
      field().dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await run(() => field().form!.requestSubmit());
  };
  refuse = (method) => (method === "PUT" ? Response.json({ error: "Give site names such as example.com." }, { status: 400 }) : null);
  await submit("a.com/path");
  assert.equal(field().value, "a.com/path");
  assert.equal(field().getAttribute("aria-invalid"), "true");
  assert.ok(text().includes("Give site names such as example.com."));
  refuse = null;
  await submit("mail.example");
  assert.deepEqual(requests.at(-1)!.body, { hosts: ["bank.example", "mail.example"] });
  assert.equal(field().value, "");
  button("Unblock bank.example").focus();
  await click("Unblock bank.example");
  assert.deepEqual(requests.at(-1)!.body, { hosts: ["mail.example"] });
  assert.ok(document.activeElement === field(), "the focus isn't lost with the row");
});

test("a Bot's switch is off by default, saves one permission and goes back when that fails", async () => {
  view.devices = [device()];
  await openDetails();
  assert.equal(toggle().getAttribute("aria-checked"), "false");
  refuse = (method) => (method === "PUT" ? Response.json({ error: "Nope." }, { status: 503 }) : null);
  await run(() => toggle().click());
  assert.equal(toggle().getAttribute("aria-checked"), "false");
  assert.ok(text().includes("Nope."));
  refuse = null;
  await run(() => toggle().click());
  assert.deepEqual(requests.at(-1), { method: "PUT", url: "/api/browser-bridge/devices/dev_1/bots/lab", body: { allowed: true } });
  assert.equal(toggle().getAttribute("aria-checked"), "true");
  assert.ok(!text().includes("Nope."));
  assert.ok(text().includes("Setting up the tools…"));
});

test("each tools state is said, and only a failure or a conflict can be retried", async () => {
  view.devices = [device({ allowedBots: ["lab"] })];
  view.tools = { lab: "pending" };
  await openDetails();
  for (const [state, words, retry] of [
    ["ready", "next session", false], ["unsupported", "Update T3 Code.", false], ["conflict", "another MCP server named my-browser", true],
    ["remote", "another machine", false], ["failed", "didn't save the tools", true],
  ] as const) {
    view.tools = { lab: state };
    await changed();
    assert.ok(text().includes(words), state);
    assert.equal([...document.querySelectorAll("[data-my-browser] button")].some((entry) => entry.textContent === "Retry"), retry, state);
  }
  const before = requests.length;
  await click("Retry");
  assert.deepEqual(requests[before]!.body, { allowed: true });
});

test("with no browser it offers to pair one, and a gateway without My Browser shows nothing", async () => {
  await openDetails();
  assert.ok(text().includes("No browser paired yet."));
  await click("Pair a browser");
  assert.equal(useApp.getState().settingsPane, "machines");
  refuse = () => Response.json({ error: "off" }, { status: 404 });
  await changed();
  assert.ok(!document.querySelector("[data-my-browser]"));
});
