// Remote connections help (#403, #404): the "What's this?" HelpTip, the three-connection-types comparison and
// its "Recommended for you" pick, the guided setup's three flows with live checks, and the docs anchors they
// link to. Real React DOM and the real store; the gateway (fetch) is a stand-in that records what it was sent.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, afterEach, beforeEach, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } } as typeof MessageChannel;
const window = domWindow(new Window({ url: "http://remote.test", width: 1024, height: 768 }));
for (const key of ["window", "document", "navigator", "location", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "PointerEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key as keyof typeof window] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.HTMLElement.prototype.getClientRects = function (this: HTMLElement) { return (this.hidden ? [] : [{ width: 32, height: 32 }]) as unknown as DOMRectList; };
class NoSocket { readyState = 0; send() {} close() {} }
Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: NoSocket });

const src = fileURLToPath(new URL("../src/", import.meta.url));
const repo = fileURLToPath(new URL("../../", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "remote-setup-tests", resolveId: (id) => id.endsWith("virtual:remote-setup") ? "\0remote-setup" : undefined,
    load: (id) => id === "\0remote-setup" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { HelpTip, placePopover } from ${JSON.stringify(`${src}components/HelpTip.tsx`)};
      export { ConnectionTypes } from ${JSON.stringify(`${src}components/ConnectionTypes.tsx`)};
      export { RemoteSetupWizard } from ${JSON.stringify(`${src}components/RemoteSetupWizard.tsx`)};
      export { MachinesPane } from ${JSON.stringify(`${src}components/MachinesPane.tsx`)};
      export { RemoteAccessPane } from ${JSON.stringify(`${src}components/RemoteAccessPane.tsx`)};
      export { MobileDialog } from ${JSON.stringify(`${src}components/MobileDialog.tsx`)};
      export { Modal } from ${JSON.stringify(`${src}components/ui.tsx`)};
      export * as setup from ${JSON.stringify(`${src}lib/remoteSetup.ts`)};
      export { loadMachines, useApp } from ${JSON.stringify(`${src}store.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:remote-setup", write: false },
});
const temp = await mkdtemp(join(tmpdir(), "bot-remote-setup-tests-"));
const file = join(temp, "test.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, HelpTip, placePopover, ConnectionTypes, RemoteSetupWizard, MachinesPane, RemoteAccessPane, MobileDialog, Modal, setup, loadMachines, useApp } = await import(pathToFileURL(file).href);
const { REMOTE_DOCS, OTHER_DOCS, HELP, PAIRING_COMMAND } = setup;
after(async () => { for (const c of channels) { c.port1.close(); c.port2.close(); } await window.happyDOM.close(); await rm(temp, { recursive: true, force: true }); });

// ---------- the gateway ----------
type Sent = { method: string; url: string; body?: any };
let sent: Sent[] = [];
let gateway: (request: Sent) => unknown = () => ({});
globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
  const request: Sent = { method: init.method ?? "GET", url: String(input), ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) };
  sent.push(request);
  try { return new Response(JSON.stringify((await gateway(request)) ?? {}), { status: 200 }); }
  catch (error) { return new Response(JSON.stringify({ error: (error as Error).message }), { status: 409 }); }
}) as typeof fetch;
const writes = () => sent.filter((request) => request.method !== "GET").map((request) => [request.method, request.url, request.body]);

const machine = (environmentId: string, label: string, extra = {}) => ({ environmentId, label, local: false, status: "online", lastSeenAt: null, t3Version: "0.1.9", threebotVersion: null, laptop: false, route: "linked", paired: false, lastError: null, ...extra });
const mac = machine("env-mac", "Mac", { local: true, route: "local" });
const access = (tailscale: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  password: { set: false, fromEnv: false }, cloudflareAccess: null, landingOnly: false,
  tunnel: { enabled: false, url: null, error: null, available: true },
  tailscale: { installed: true, running: true, needsLogin: false, authUrl: null, dnsName: "mac.tail1.ts.net", https: true, login: "me@example.com", enabled: false, fromEnv: false, users: ["me@example.com"], ...tailscale },
  ...extra,
});
const onTailnet = { enabled: true, url: "https://mac.tail1.ts.net", serving: true };

let root: any, host: HTMLElement;
beforeEach(() => {
  sent = []; gateway = () => ({});
  useApp.setState({ bots: {}, machines: [mac], tasks: [], threadData: {}, settings: { codingWork: null } });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const render = async (element: unknown) => { await act(async () => root.render(element)); await settle(); await settle(); };
const click = async (element: Element | null | undefined) => { assert.ok(element, "the control is there"); await act(async () => (element as HTMLElement).click()); await settle(); await settle(); };
const byText = (selector: string, text: string) => [...document.querySelectorAll<HTMLElement>(selector)].find((element) => element.textContent?.trim() === text);
const labelled = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const type = async (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
});
const key = (name: string) => act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true }) as unknown as Event); });
const check = (id: string) => document.querySelector<HTMLElement>(`[data-check="${id}"]`);
const status = (id: string) => check(id)?.getAttribute("data-status");
const stepDocs = () => document.querySelector<HTMLAnchorElement>("[data-step-docs]");
const device = () => document.querySelector("[data-wizard-step] [data-device]")?.textContent;

// ---------- HelpTip ----------
test("HelpTip opens a labelled popover with plain-English help and a docs link, and Escape closes it and returns focus", async () => {
  await render(h("div", null, h("span", null, "Tailscale"), h(HelpTip, { topic: "tailscale" }), h("button", { type: "button" }, "Elsewhere")));
  const button = labelled("What's this? Tailscale") as HTMLButtonElement;
  assert.ok(button, "the ? button has an accessible name");
  assert.equal(button.getAttribute("aria-expanded"), "false");
  const controls = button.getAttribute("aria-controls")!;
  assert.ok(controls);
  assert.equal(document.getElementById(controls), null, "the popover isn't in the page while closed");
  assert.equal(host.textContent, "TailscaleElsewhere", "a closed HelpTip adds no text");

  await click(button);
  assert.equal(button.getAttribute("aria-expanded"), "true");
  assert.match(button.className, /min-w-7/, "the ? button has a comfortable desktop hit target");
  assert.match(button.className, /min-h-7/, "the ? button has a comfortable desktop hit height");
  assert.match(button.className, /before:-inset-2/, "the ? button expands its hit area for touch");
  const popover = document.getElementById(controls)!;
  assert.ok(popover, "aria-controls points at the open popover");
  assert.equal(popover.parentElement, document.body, "the popover portals to document.body so dialog transforms and overflow cannot clip it");
  assert.equal(popover.getAttribute("role"), "dialog");
  assert.equal(popover.getAttribute("tabindex"), "-1", "the popover is focusable");
  assert.equal(document.activeElement, popover, "opening focuses the popover");
  assert.match(popover.className, /overflow-y-auto/, "clamped popovers scroll cleanly");
  assert.equal(document.getElementById(popover.getAttribute("aria-labelledby")!)?.textContent, "Tailscale");
  assert.match(popover.textContent!, /free app that joins your own devices into a private network/);
  const link = popover.querySelector("a")!;
  assert.equal(link.getAttribute("href"), REMOTE_DOCS.phone);
  assert.equal(link.getAttribute("target"), "_blank");
  assert.equal(link.getAttribute("rel"), "noreferrer");
  assert.match(popover.style.position || "fixed", /fixed/);

  // Keyboard Tab from the popover moves to its link, and Shift+Tab moves back to the popover, then closes.
  await key("Tab");
  assert.equal(document.activeElement, link, "Tab moves focus from the popover to its docs link");
  await key("Escape");
  assert.equal(button.getAttribute("aria-expanded"), "false");
  assert.equal(document.getElementById(controls), null);
  assert.equal(document.activeElement, button, "focus returns to the ? button");
});

test("HelpTip without a link still focuses on open and closes cleanly on Tab or Escape", async () => {
  await render(h("div", null, h(HelpTip, { topic: "sideChat" }), h("button", { type: "button" }, "After")));
  const button = labelled("What's this? Side chat") as HTMLButtonElement;
  await click(button);
  const popover = document.getElementById(button.getAttribute("aria-controls")!)!;
  assert.equal(popover.querySelector("a"), null, "sideChat has no docs link");
  assert.equal(document.activeElement, popover, "focus lands on the popover even without a link");
  await key("Tab");
  assert.equal(button.getAttribute("aria-expanded"), "false", "Tab closes a linkless popover");
  assert.equal(document.activeElement, button);
});

test("HelpTip closes on a click outside (restoring focus on non-focusable clicks), toggles on its button, and offers a \"What's this?\" link variant", async () => {
  await render(h("div", null,
    h(HelpTip, { title: "Join code", href: REMOTE_DOCS.twoNodes, variant: "link" }, "A one-time code."),
    h("p", { id: "outside" }, "Outside"),
    h("button", { id: "other-btn", type: "button" }, "Other button"),
  ));
  const button = byText("button", "What's this?")!;
  assert.ok(button, "the link variant reads What's this?");
  await click(button);
  assert.match(document.body.textContent!, /A one-time code\./);
  await act(async () => {
    document.getElementById("outside")!.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true }) as unknown as Event);
    // Simulate Chrome's native mousedown default action blurring activeElement to document.body, followed by click.
    document.body.focus();
    document.getElementById("outside")!.dispatchEvent(new window.MouseEvent("click", { bubbles: true }) as unknown as Event);
  });
  assert.equal(button.getAttribute("aria-expanded"), "false", "a click elsewhere closes it");
  assert.equal(document.activeElement, button, "clicking a non-focusable area restores focus to the trigger even after native blur");

  await click(button);
  assert.equal(button.getAttribute("aria-expanded"), "true");
  const otherBtn = document.getElementById("other-btn") as HTMLButtonElement;
  await act(async () => {
    otherBtn.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true }) as unknown as Event);
    otherBtn.focus();
  });
  assert.equal(button.getAttribute("aria-expanded"), "false", "clicking another button closes it");
  assert.equal(document.activeElement, otherBtn, "clicking another focusable control leaves focus on that control");

  await click(button);
  assert.equal(button.getAttribute("aria-expanded"), "true");
  await click(button);
  assert.equal(button.getAttribute("aria-expanded"), "false", "the button toggles it closed");
});

test("Escape in a HelpTip inside a dialog closes only the popover", async () => {
  let closed = 0;
  await render(h(Modal, { title: "Settings", onClose: () => { closed += 1; } }, h(HelpTip, { topic: "nodeSync" })));
  await click(labelled("What's this? Threebot node sync & failover"));
  assert.match(document.body.textContent!, /Bot profiles, memory, context snapshots and the encrypted Vault/);
  await key("Escape");
  assert.equal(closed, 0, "the dialog stays open");
  assert.doesNotMatch(document.body.textContent!, /Bot profiles, memory, context snapshots/);
  await key("Escape");
  assert.equal(closed, 1, "the next Escape closes the dialog");
});

test("the popover stays inside the viewport (top, bottom, left, right, height) on desktop and phone screens", () => {
  const box = (left: number, top: number, width = 20, height = 20) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const assertInBounds = (res: ReturnType<typeof placePopover>, size: { width: number; height: number }, vp: { width: number; height: number }, note: string) => {
    const renderedHeight = Math.min(size.height, res.maxHeight);
    assert.ok(res.left >= 8, `${note}: left >= 8`);
    assert.ok(res.left + res.width <= vp.width - 8, `${note}: right <= viewport - 8`);
    assert.ok(res.top >= 8, `${note}: top >= 8`);
    assert.ok(res.top + renderedHeight <= vp.height - 8, `${note}: bottom (${res.top + renderedHeight}) <= viewport - 8 (${vp.height - 8})`);
  };

  const normal = placePopover(box(500, 100), { width: 320, height: 120 }, { width: 1024, height: 768 });
  assert.equal(normal.left, 350);
  assert.equal(normal.top, 126);
  assert.equal(normal.width, 320);
  assert.equal(normal.placement, "below");
  assertInBounds(normal, { width: 320, height: 120 }, { width: 1024, height: 768 }, "desktop normal");

  const bottom = placePopover(box(500, 700), { width: 320, height: 120 }, { width: 1024, height: 768 });
  assert.equal(bottom.placement, "above", "no room below: it opens above");
  assert.equal(bottom.top, 700 - 6 - 120);
  assertInBounds(bottom, { width: 320, height: 120 }, { width: 1024, height: 768 }, "near bottom");

  const edge = placePopover(box(1000, 100), { width: 320, height: 120 }, { width: 1024, height: 768 });
  assert.equal(edge.left, 1024 - 320 - 8, "clamped to the right edge");
  assertInBounds(edge, { width: 320, height: 120 }, { width: 1024, height: 768 }, "right edge");

  const phone = placePopover(box(10, 100), { width: 320, height: 120 }, { width: 320, height: 640 });
  assert.equal(phone.width, 304, "never wider than the phone screen");
  assert.equal(phone.left, 8);
  assertInBounds(phone, { width: 320, height: 120 }, { width: 320, height: 640 }, "phone");

  const tiny = placePopover(box(10, 10), { width: 300, height: 500 }, { width: 360, height: 400 });
  assertInBounds(tiny, { width: 300, height: 500 }, { width: 360, height: 400 }, "tall popover on short screen");

  const midShort = placePopover(box(150, 90), { width: 300, height: 300 }, { width: 360, height: 200 });
  assertInBounds(midShort, { width: 300, height: 300 }, { width: 360, height: 200 }, "mid-anchored tall popover on very short viewport");
});

test("every HelpTip topic is plain English with a docs link to an existing section", () => {
  for (const [id, topic] of Object.entries(HELP) as [string, { title: string; body: string; href?: string }][]) {
    assert.ok(topic.title.length > 2, `${id} has a title`);
    assert.ok(topic.body.length >= 80 && topic.body.length <= 420, `${id} has a short explanation (${topic.body.length})`);
    if (id !== "sideChat") assert.ok(topic.href?.startsWith("https://threebot.dev/docs/"), `${id} links to threebot.dev/docs`);
  }
});

// ---------- docs anchors ----------
test("every docs link points at a section that exists on threebot.dev/docs", () => {
  const urls = [...Object.values(REMOTE_DOCS), ...Object.values(OTHER_DOCS)] as string[];
  for (const url of urls) {
    const match = /^https:\/\/threebot\.dev\/docs\/([a-z0-9-]+)\/(?:#([a-z0-9-]+))?$/.exec(url);
    assert.ok(match, `${url} is a threebot.dev docs URL`);
    const page = readFileSync(`${repo}web/public/welcome/docs/${match[1]}/index.html`, "utf8");
    if (match[2]) assert.ok(page.includes(`id="${match[2]}"`), `${url} has a matching heading`);
  }
  const md = readFileSync(`${repo}docs/remote-connections.md`, "utf8");
  for (const heading of ["## The three connection types", "### 3. Threebot node sync and failover", "## Glossary", "## Walkthrough: your phone over Tailscale", "## Walkthrough: a Mac and a Windows PC", "## Walkthrough: two Threebot nodes", "## Troubleshooting", "### Threebot unreachable (HTTP 502)", "### Tailscale HTTPS certificates", "### Firewall and port checks", "### Relay vs. private address"]) {
    assert.ok(md.includes(heading), `the guide has "${heading}"`);
  }
  for (const term of ["**Tailscale.**", "**Cloudflare tunnel.**", "**Gateway.**", "**Node.**", "**Join code.**", "**Pairing code.**", "**Direct vs. linked route.**"]) assert.ok(md.includes(term), `the glossary defines ${term}`);
  for (const where of ["**On this computer**", "**On your phone:**", "**On your other computer**", "**On the primary**", "**On the joining computer**"]) assert.ok(md.includes(where), `the walkthroughs say ${where}`);
  assert.match(md, /outbound TCP 7844 \(HTTP\/2\)/, "documents Cloudflare HTTP/2 port 7844");
  assert.doesNotMatch(md, /Cloudflare links need outbound TCP 443/, "does not list port 443 for Cloudflare tunnel");
  assert.match(md, /\*\*Switch to\*\*[\s\S]*gateway itself is offline[\s\S]*\*\*Continue on\*\*[\s\S]*Node sync is not a prerequisite for \*\*Continue on\*\*/, "failover section distinctly explains Switch to vs Continue on");
  assert.doesNotMatch(md, /turn Tailscale off and on/i, "docs do not instruct turning Tailscale off and on (which clears shared failover Service)");
  assert.match(HELP.nodeSync.body, /Switch to[\s\S]*Continue on is separate/, "nodeSync HelpTip aligns on Switch to vs Continue on");
  // Every heading in remote-connections.md generates identical anchors on GitHub Markdown and threebot.dev.
  const ghSlug = (text: string) => text.toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s+/g, "-");
  const siteSlug = (text: string) => text.normalize("NFKD").replace(/[\u0300-\u036f]/gu, "").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
  for (const match of md.matchAll(/^#{2,4}\s+(.+)$/gm)) {
    assert.equal(ghSlug(match[1].trim()), siteSlug(match[1].trim()), `heading "${match[1].trim()}" has identical GitHub and threebot.dev anchors`);
  }
  // Every troubleshooting.md#anchor link resolves in generated HTML too.
  const troubleHtml = readFileSync(`${repo}web/public/welcome/docs/troubleshooting/index.html`, "utf8");
  for (const match of md.matchAll(/troubleshooting\.md#([a-z0-9-]+)/g)) {
    assert.ok(troubleHtml.includes(`id="${match[1]}"`), `troubleshooting.md#${match[1]} exists`);
  }
});

// ---------- the comparison and its recommendation ----------
const remoteOn = access(onTailnet);
test("Recommended for you follows live state", () => {
  const recommend = setup.recommendConnection;
  assert.equal(recommend({ access: access(), machines: [mac], cluster: null })?.kind, "remote", "nothing reaches this Threebot yet");
  assert.equal(recommend({ access: access({}, { tunnel: { enabled: true, url: "https://x.trycloudflare.com", error: null, available: true } }), machines: [mac], cluster: null })?.kind, "machines", "a Cloudflare link counts as remote access");
  assert.equal(recommend({ access: remoteOn, machines: [mac, machine("env-pc", "PC", { route: "direct", threebotStatus: "detected", threebotUrl: "https://pc.tail1.ts.net" })], cluster: { enabled: true, peers: [] } })?.kind, "nodes", "another Threebot that doesn't sync yet");
  assert.equal(recommend({ access: remoteOn, machines: [mac, machine("env-pc", "PC")], cluster: { enabled: true, peers: [] } })?.kind, "machines", "a linked computer that isn't direct");
  assert.equal(recommend({ access: remoteOn, machines: [mac], cluster: { enabled: true, peers: [] } })?.kind, "machines", "remote access is on and no other computer yet");
  assert.equal(recommend({ access: remoteOn, machines: [mac, machine("env-pc", "PC", { route: "direct", threebotStatus: "detected" })], cluster: { enabled: true, peers: [{ label: "PC", url: "https://pc", lastSyncedAt: null, lastError: null }] } }), null, "everything set up: no badge");
  assert.equal(recommend({ access: access({}, { cloudflareAccess: { emails: ["me@example.com"], url: null } }), machines: [mac], cluster: null })?.kind, "remote", "Cloudflare Access without a usable URL does not count as ready");
  assert.equal(recommend({ access: access({}, { cloudflareAccess: { emails: ["me@example.com"], url: "https://bot.example.com" } }), machines: [mac], cluster: null })?.kind, "machines", "Cloudflare Access with a usable URL counts as remote access");
  assert.equal(recommend({ access: access({}, { localOnly: true }), machines: [mac], cluster: null }), null, "non-Personal localOnly profile does not recommend remote access");
  assert.equal(recommend({ access: access({}, { localOnly: true }), machines: [mac, machine("env-pc", "PC")], cluster: { enabled: true, peers: [] } })?.kind, "machines", "non-Personal profile can still recommend machine linking");
  assert.equal(recommend({ access: null, machines: null, cluster: null }), null, "nothing known yet");
  assert.equal(recommend({ access: {} as any, machines: null, cluster: null }), null, "an unexpected answer is treated as unknown");
});

test("non-Personal (localOnly) profiles guide users to the Personal profile instead of offering a 403 remote setup", async () => {
  const localOnlyAccess = access({}, { localOnly: true });
  await render(h(ConnectionTypes, { access: localOnlyAccess, machines: [mac], cluster: null, onSetUp: () => {} }));
  const remoteCard = host.querySelector('[data-connection-type="remote"]')!;
  assert.equal(remoteCard.hasAttribute("data-recommended"), false);
  assert.equal(labelled("Set up Remote access"), null, "does not offer a Set up button that would 403");
  assert.match(remoteCard.textContent!, /Switch to the Personal profile/);

  await act(async () => root.unmount());
  root = createRoot(host);
  gateway = ({ url }) => url === "/api/access" ? localOnlyAccess : url === "/api/cluster/status" ? { enabled: true, peers: [] } : url.startsWith("/api/machines") ? { machines: [mac], linksSupported: true } : {};
  await render(h(RemoteSetupWizard, { onClose: () => {} }));
  const remoteGoal = document.querySelector<HTMLButtonElement>('[data-goal="remote"]')!;
  assert.equal(remoteGoal.disabled, true, "remote goal is disabled on localOnly profile");
  assert.match(remoteGoal.textContent!, /Personal profile/);
});

test("the comparison shows three scannable cards, badges the recommendation and starts its setup", async () => {
  const picked: string[] = [];
  await render(h(ConnectionTypes, { access: access(), machines: [mac], cluster: null, onSetUp: (kind: string) => picked.push(kind) }));
  const cards = [...host.querySelectorAll<HTMLElement>("[data-connection-type]")];
  assert.deepEqual(cards.map((card) => card.dataset.connectionType), ["remote", "machines", "nodes"]);
  for (const card of cards) {
    for (const term of ["What it is", "Use it when", "It needs", "You can"]) assert.match(card.textContent!, new RegExp(term));
  }
  assert.deepEqual(cards.map((card) => card.hasAttribute("data-recommended")), [true, false, false]);
  assert.match(cards[0].textContent!, /Recommended for you/);
  assert.match(cards[0].textContent!, /Nothing can open this Threebot from another device yet/);
  assert.deepEqual(cards.map((card) => card.querySelector("a")!.getAttribute("href")), [REMOTE_DOCS.remote, REMOTE_DOCS.machines, REMOTE_DOCS.nodes]);
  await click(labelled("Set up T3 machine linking"));
  assert.deepEqual(picked, ["machines"]);
});

// ---------- live checks ----------
test("live checks explain what went wrong and what to try", () => {
  const ids = (checks: { id: string; status: string }[]) => checks.map((c) => `${c.id}:${c.status}`);
  assert.deepEqual(ids(setup.tailscaleChecks(access({ installed: false }))), ["ts-installed:fail", "ts-running:pending", "ts-https:pending", "ts-serving:pending"]);
  const signedOut = setup.tailscaleChecks(access({ needsLogin: true }));
  assert.equal(signedOut[1].status, "fail");
  assert.match(signedOut[1].problem, /signed out/);
  const noHttps = setup.tailscaleChecks(access({ https: false }));
  assert.equal(noHttps[2].status, "fail");
  assert.match(noHttps[2].fix, /MagicDNS and HTTPS Certificates/);
  assert.equal(noHttps[2].docs, REMOTE_DOCS.https);
  assert.deepEqual(ids(setup.tailscaleChecks(remoteOn)), ["ts-installed:pass", "ts-running:pass", "ts-https:pass", "ts-serving:pass"]);
  assert.equal(setup.tailscaleChecks(access({ enabled: true, url: "https://mac.tail1.ts.net", serving: false }))[3].status, "fail");
  assert.equal(setup.tailscaleChecks(null, "HTTP 500")[0].status, "fail");
  assert.equal(setup.tailscaleChecks(remoteOn, "HTTP 500")[0].status, "fail", "a failed refresh never shows stale Done badges");

  const cfErr = setup.cloudflareChecks(access({}, { password: { set: true, fromEnv: false }, tunnel: { enabled: true, url: null, error: "dial failed", available: true } }));
  assert.equal(cfErr[1].status, "fail");
  assert.match(cfErr[1].fix, /TCP port 7844/, "Cloudflare failure guidance cites TCP port 7844");

  // phoneAddress strictly honors selected via even when Tailscale is also serving.
  const bothOn = access(onTailnet, { tunnel: { enabled: true, url: "https://cf.trycloudflare.com", error: null, available: true } });
  assert.deepEqual(setup.phoneAddress(bothOn, "cloudflare"), { url: "https://cf.trycloudflare.com", kind: "cloudflare" });
  assert.deepEqual(setup.phoneAddress(bothOn, "tailscale"), { url: "https://mac.tail1.ts.net", kind: "tailscale" });
  assert.equal(setup.phoneAddress(remoteOn, "cloudflare"), null, "does not fall back to Tailscale when Cloudflare was chosen");

  // Coherent per-machine linking checks: discovery-only Tailscale peer + asleep direct peer must NOT pass.
  const discoveredOnly = machine("env-ts", "Tailnet PC", { route: "none", status: "online", tailscaleHost: "pc.tail1.ts.net" });
  const asleepDirect = machine("env-asleep", "Asleep Mac", { route: "direct", status: "asleep", paired: true });
  const mixed = setup.machineLinkChecks([mac, discoveredOnly, asleepDirect]);
  assert.equal(mixed.find((c: any) => c.id === "peer-found")?.status, "pass");
  assert.equal(mixed.find((c: any) => c.id === "peer-online")?.status, "fail", "discovery-only Tailscale peer does not satisfy linked+online");
  assert.equal(mixed.find((c: any) => c.id === "peer-direct")?.status, "fail", "asleep direct peer does not satisfy online+direct");

  // Discovery-only Tailscale peer alone is distinguished from an expired T3 link.
  const discOnly = setup.machineLinkChecks([mac, discoveredOnly]);
  assert.equal(discOnly.find((c: any) => c.id === "peer-found")?.status, "pending");
  assert.match(discOnly.find((c: any) => c.id === "peer-found")?.detail, /Found on Tailscale/);
  assert.equal(setup.machineRouteLabel(discoveredOnly), "Found on Tailscale — link in T3 Code");
  const expiredLink = machine("env-exp", "Old PC", { route: "none", status: "expired" });
  const expChecks = setup.machineLinkChecks([mac, expiredLink]);
  assert.equal(expChecks.find((c: any) => c.id === "peer-found")?.status, "fail");
  assert.equal(setup.machineRouteLabel(expiredLink), "Link expired");

  const [gateway502] = setup.gatewayChecks([mac, machine("env-nas", "NAS", { threebotStatus: "unreachable", threebotHttpStatus: 502, threebotUnreachableUrl: "https://nas.tail1.ts.net:8443" })]);
  assert.equal(gateway502.status, "fail");
  assert.match(gateway502.problem, /NAS is online, but its Threebot gateway didn't answer \(HTTP 502\) at https:\/\/nas\.tail1\.ts\.net:8443/);
  assert.match(gateway502.problem, /forwards to a port where Threebot isn't running/);
  assert.match(gateway502.fix, /threebot status/);
  assert.equal(gateway502.docs, REMOTE_DOCS.http502);

  const [, publicAddress] = setup.nodeAddressChecks({ enabled: true, peers: [], primaryUrl: "https://gw.example", primaryUrlAccess: "public" });
  assert.equal(publicAddress.status, "fail");
  assert.match(publicAddress.fix, /THREEBOT_CLUSTER_PEER_ORIGINS/);
  assert.equal(setup.nodeAddressChecks({ enabled: false, peers: [] })[0].status, "fail");
  assert.equal(setup.nodeAddressChecks({ enabled: true, peers: [], primaryUrl: "https://nas.ts.net" }, "HTTP 503")[0].status, "fail", "cluster fetch error overrides stale Done");

  // Confirmed sync requires lastSyncedAt !== null and no lastError.
  const [unconfirmed] = setup.peerSyncChecks({ enabled: true, peers: [{ label: "NAS", url: "https://nas", lastSyncedAt: null, lastError: null }] });
  assert.equal(unconfirmed.status, "pending", "peer with null lastSyncedAt stays pending until sync completes");
  const [confirmed] = setup.peerSyncChecks({ enabled: true, peers: [{ label: "NAS", url: "https://nas", lastSyncedAt: "2026-12-15T11:00:00.000Z", lastError: null }] });
  assert.equal(confirmed.status, "pass");
  const [failing] = setup.peerSyncChecks({ enabled: true, peers: [{ label: "NAS", url: "https://nas", lastSyncedAt: null, lastError: "HTTP 502" }] });
  assert.equal(failing.status, "fail");
  assert.match(failing.problem, /Syncing with NAS failed: HTTP 502/);
  assert.equal(setup.peerSyncChecks({ enabled: true, peers: [{ label: "NAS", url: "https://nas", lastSyncedAt: "2026-12-15T11:00:00.000Z", lastError: null }] }, "HTTP 503")[0].status, "fail");
});

// ---------- the guided setup ----------
test("guided setup starts with the goal, badging the recommended one", async () => {
  gateway = ({ url }) => url === "/api/access" ? access() : url === "/api/cluster/status" ? { enabled: true, peers: [] } : url.startsWith("/api/machines") ? { machines: [mac], linksSupported: true } : {};
  await render(h(RemoteSetupWizard, { onClose: () => {} }));
  const dialog = document.querySelector('[role="dialog"]')!;
  assert.match(dialog.textContent!, /Guided setup/);
  assert.match(dialog.textContent!, /Step 1 · Pick your goal/);
  const goals = [...document.querySelectorAll<HTMLElement>("[data-goal]")];
  assert.deepEqual(goals.map((goal) => goal.textContent!.split(/Recommended for you|Remote access:|T3 machine linking:|Threebot node sync/)[0]), [
    "Open Threebot on my phone or another browser", "Connect another computer for coding & handoffs", "Sync Bots & failover across two Threebot computers",
  ]);
  assert.match(goals[0].textContent!, /Recommended for you/);
  await click(goals[1]);
  assert.equal(document.querySelector("[data-wizard-step]")!.getAttribute("data-wizard-step"), "machines-prepare");
  await click(byText("button", "Back"));
  assert.ok(document.querySelector('[data-goal="remote"]'), "Back returns to the goals");
});

test("phone setup: Tailscale checks fail with fixes, turn on from the guide, then the phone step shows the address to copy", async (t) => {
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  const writeText = t.mock.method(navigator.clipboard, "writeText", async (_value: string) => {});
  let state: any = access({ installed: false });
  gateway = ({ method, url }) => {
    if (url === "/api/access/tailscale" && method === "POST") state = access(onTailnet);
    if (url.startsWith("/api/access")) return state;
    if (url === "/api/cluster/status") return { enabled: true, peers: [] };
    if (url.startsWith("/api/machines")) return { machines: [mac], linksSupported: true };
    return {};
  };
  let closed = false;
  await render(h(RemoteSetupWizard, { initialGoal: "remote", onClose: () => { closed = true; } }));
  assert.equal(device(), "On this computer");
  assert.equal(status("ts-installed"), "fail");
  assert.match(check("ts-installed")!.textContent!, /Needs a fix/);
  assert.match(check("ts-installed")!.textContent!, /What went wrong: Tailscale isn't installed on this computer\./);
  assert.match(check("ts-installed")!.textContent!, /What to try: Download Tailscale/);
  assert.equal(byText("a", "Get Tailscale")?.getAttribute("href"), "https://tailscale.com/download");
  assert.equal(status("ts-https"), "pending");
  assert.equal(stepDocs()!.getAttribute("href"), REMOTE_DOCS.phone);

  state = access({ https: false });
  await click(byText("button", "Check again"));
  assert.equal(status("ts-installed"), "pass");
  assert.equal(status("ts-https"), "fail");
  assert.ok(byText("a", "Open Tailscale DNS settings"));

  state = access();
  await click(byText("button", "Check again"));
  assert.equal(status("ts-serving"), "pending");
  await click(byText("button", "Turn on Tailscale for Threebot"));
  assert.deepEqual(writes().at(-1), ["POST", "/api/access/tailscale", { on: true }]);
  assert.equal(status("ts-serving"), "pass");
  await click(labelled("Copy This computer's private address"));
  assert.deepEqual(writeText.mock.calls.at(-1)!.arguments, ["https://mac.tail1.ts.net"]);

  await click(byText("button", "Next"));
  assert.equal(device(), "On your phone");
  assert.equal(status("phone-address"), "pass");
  assert.ok(labelled("QR code for https://mac.tail1.ts.net"));
  assert.match(document.querySelector("[data-wizard-step]")!.textContent!, /Install Tailscale on your phone and sign in with the same account/);
  assert.ok(document.querySelector('[data-copy-value="Address to open on your phone"] [data-device="phone"]'));
  assert.equal(stepDocs()!.getAttribute("href"), REMOTE_DOCS.phone);
  await click(byText("button", "Done"));
  assert.equal(closed, true);
});

test("phone setup falls back to a Cloudflare link: password first, then the link", async () => {
  let state: any = access({ installed: false });
  gateway = ({ method, url, body }) => {
    if (url === "/api/access/password" && method === "PUT") state = { ...state, password: { set: Boolean(body.password), fromEnv: false } };
    if (url === "/api/access/tunnel" && method === "POST") state = { ...state, tunnel: { enabled: true, url: "https://quiet-river.trycloudflare.com", error: null, available: true } };
    if (url.startsWith("/api/access")) return state;
    if (url === "/api/cluster/status") return { enabled: true, peers: [] };
    if (url.startsWith("/api/machines")) return { machines: [mac], linksSupported: true };
    return {};
  };
  await render(h(RemoteSetupWizard, { initialGoal: "remote", onClose: () => {} }));
  await click(byText("button", "Use a Cloudflare link instead"));
  assert.equal(stepDocs()!.getAttribute("href"), REMOTE_DOCS.cloudflare);
  assert.equal(status("cf-password"), "pending");
  await type(labelled("Threebot password") as HTMLInputElement, "correct horse");
  await click(byText("button", "Save password"));
  assert.deepEqual(writes().at(-1), ["PUT", "/api/access/password", { password: "correct horse" }]);
  assert.equal(status("cf-password"), "pass");
  await click(byText("button", "Turn on Cloudflare link"));
  assert.deepEqual(writes().at(-1), ["POST", "/api/access/tunnel", { on: true }]);
  assert.equal(status("cf-link"), "pass");
  await click(byText("button", "Next"));
  assert.match(document.querySelector("[data-wizard-step]")!.textContent!, /Sign in with your Threebot password/);
  assert.match(document.querySelector("[data-wizard-step]")!.textContent!, /changes when Threebot restarts/);
});

test("machine linking: per-device steps, live link checks, one-click Connect, the pairing command and where coding work runs", async (t) => {
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  const writeText = t.mock.method(navigator.clipboard, "writeText", async (_value: string) => {});
  let peers: any[] = [];
  gateway = ({ method, url, body }) => {
    if (url === "/api/machines/env-pc/auto-pair") { peers = [machine("env-pc", "Windows PC", { route: "direct", paired: false })]; return { environmentId: "env-pc", baseUrl: "https://pc" }; }
    if (url.startsWith("/api/machines")) return { machines: [mac, ...peers], linksSupported: true };
    if (url === "/api/settings" && method === "PUT") return { codingWork: body.codingWork };
    if (url.startsWith("/api/access")) return access(onTailnet);
    if (url === "/api/cluster/status") return { enabled: true, peers: [] };
    return {};
  };
  await render(h(RemoteSetupWizard, { initialGoal: "machines", onClose: () => {} }));
  assert.equal(device(), "On your other computer");
  assert.match(document.querySelector("[data-wizard-step]")!.textContent!, /Install and open T3 Code/);
  assert.equal(stepDocs()!.getAttribute("href"), REMOTE_DOCS.macWindows);

  await click(byText("button", "Next"));
  assert.equal(device(), "On this computer");
  assert.match(document.querySelector("[data-wizard-step]")!.textContent!, /Settings → Connections → Linked environments/);
  assert.equal(status("peer-found"), "pending");
  peers = [machine("env-pc", "Windows PC", { status: "asleep", canAutoPair: true })];
  await click(byText("button", "Check again"));
  assert.equal(status("peer-found"), "pass");
  assert.equal(status("peer-online"), "fail");
  assert.match(check("peer-online")!.textContent!, /What to try: Wake the other computer/);
  peers = [machine("env-pc", "Windows PC", { canAutoPair: true })];
  await click(byText("button", "Check again"));
  assert.equal(status("peer-online"), "pass");

  await click(byText("button", "Next"));
  assert.equal(stepDocs()!.getAttribute("href"), REMOTE_DOCS.pairing);
  assert.equal(status("peer-direct"), "pending");
  assert.match(document.querySelector('[data-wizard-machine="env-pc"]')!.textContent!, /Through T3's link/);
  const command = document.querySelector<HTMLElement>('[data-copy-value="Command for a pairing code"]')!;
  assert.equal(command.querySelector("[data-device]")!.textContent, "On your other computer");
  assert.match(command.textContent!, new RegExp(PAIRING_COMMAND));
  await click(labelled("Copy Command for a pairing code"));
  assert.deepEqual(writeText.mock.calls.at(-1)!.arguments, [PAIRING_COMMAND]);
  await click(byText("button", "Connect"));
  assert.ok(writes().some(([method, path]) => method === "POST" && path === "/api/machines/env-pc/auto-pair"));
  await click(byText("button", "Check again"));
  assert.equal(status("peer-direct"), "pass");

  await click(byText("button", "Next"));
  assert.equal(status("coding-work"), "pending");
  await click(byText("button", "Use Windows PC for coding work"));
  assert.deepEqual(writes().at(-1), ["PUT", "/api/settings", { codingWork: { preferred: { environmentId: "env-pc", label: "Windows PC" }, fallback: { environmentId: "local", label: "This machine" } } }]);
  assert.equal(status("coding-work"), "pass");
  assert.ok(byText("button", "Done"), "the last step finishes the guide");
});

test("Cloudflare fallback honors selected via even when Tailscale is also serving, stays on step on failure, and retries directly with on: true", async () => {
  let state: any = access(onTailnet, {
    password: { set: true, fromEnv: false },
    tunnel: { enabled: false, url: null, error: null, available: true },
  });
  let tunnelAttempts = 0;
  gateway = ({ method, url, body }) => {
    if (url === "/api/access/tunnel" && method === "POST") {
      tunnelAttempts += 1;
      if (tunnelAttempts === 1) {
        state = { ...state, tunnel: { enabled: true, url: null, error: "cloudflared exited", available: true } };
        throw new Error("cloudflared exited");
      }
      state = { ...state, tunnel: { enabled: true, url: "https://fresh-link.trycloudflare.com", error: null, available: true } };
    }
    if (url.startsWith("/api/access")) return state;
    if (url === "/api/cluster/status") return { enabled: true, peers: [] };
    if (url.startsWith("/api/machines")) return { machines: [mac], linksSupported: true };
    return {};
  };
  await render(h(RemoteSetupWizard, { initialGoal: "remote", onClose: () => {} }));
  await click(byText("button", "Use a Cloudflare link instead"));
  await click(byText("button", "Turn on Cloudflare link"));
  // Startup failure keeps the Cloudflare step UI with Retry + TCP 7844 guidance (not a generic status-read error).
  assert.equal(status("cf-link"), "fail");
  assert.match(check("cf-link")!.textContent!, /TCP port 7844/);
  assert.ok(byText("button", "Retry Cloudflare link"), "Retry Cloudflare link button stays visible after startup failure");

  // Retry calls api.tunnel(true) directly — NEVER sends { on: false } first!
  await click(byText("button", "Retry Cloudflare link"));
  assert.deepEqual(writes().filter(([, path]) => path === "/api/access/tunnel"), [
    ["POST", "/api/access/tunnel", { on: true }],
    ["POST", "/api/access/tunnel", { on: true }],
  ]);
  assert.equal(status("cf-link"), "pass");

  await click(byText("button", "Next"));
  assert.equal(status("phone-address"), "pass");
  assert.ok(labelled("QR code for https://fresh-link.trycloudflare.com"), "phone step shows Cloudflare QR, not Tailscale");
  assert.equal(labelled("QR code for https://mac.tail1.ts.net"), null, "does not show Tailscale QR when Cloudflare was selected");
  assert.match(document.querySelector("[data-wizard-step]")!.textContent!, /Sign in with your Threebot password/);
  assert.doesNotMatch(document.querySelector("[data-wizard-step]")!.textContent!, /check Tailscale is on/);
});

test("landingOnly (PUBLIC_LANDING_ONLY) rejects quick-tunnel app QR and Tailscale repair calls on: true directly without disabling Tailscale Service", async () => {
  const landingOnlyState = access({ enabled: true, url: "https://mac.tail1.ts.net", serving: false }, {
    landingOnly: true,
    password: { set: true, fromEnv: false },
    tunnel: { enabled: true, url: "https://public.trycloudflare.com", error: null, available: true },
  });
  assert.equal(setup.remoteAccessOn(landingOnlyState), false, "landingOnly quick tunnel is not usable app access");
  assert.equal(setup.phoneAddress(landingOnlyState, "cloudflare"), null, "landingOnly quick tunnel produces no phone app address");
  assert.equal(setup.cloudflareChecks(landingOnlyState)[0].status, "fail");

  let state: any = landingOnlyState;
  gateway = ({ method, url }) => {
    if (url === "/api/access/tailscale" && method === "POST") {
      state = access(onTailnet, { landingOnly: true, password: { set: true, fromEnv: false }, tunnel: landingOnlyState.tunnel });
    }
    if (url.startsWith("/api/access")) return state;
    if (url === "/api/cluster/status") return { enabled: true, peers: [] };
    if (url.startsWith("/api/machines")) return { machines: [mac], linksSupported: true };
    return {};
  };
  await render(h(RemoteSetupWizard, { initialGoal: "remote", onClose: () => {} }));
  // Tailscale enabled but serving === false -> Repair calls POST /api/access/tailscale { on: true } directly (never on: false!).
  await click(byText("button", "Repair Tailscale link"));
  assert.deepEqual(writes().filter(([, path]) => path === "/api/access/tailscale"), [["POST", "/api/access/tailscale", { on: true }]]);
  assert.equal(status("ts-serving"), "pass");

  // Switching to Cloudflare under landingOnly shows PUBLIC_LANDING_ONLY failure and no QR code on the phone step.
  await click(byText("button", "Use a Cloudflare link instead"));
  assert.equal(status("cf-landing-only"), "fail");
  assert.equal(document.querySelector('[data-copy-value="This computer\'s public address"]'), null);
  await click(byText("button", "Next"));
  assert.equal(status("phone-address"), "fail");
  assert.equal(labelled("QR code for https://public.trycloudflare.com"), null, "never renders an app QR for landingOnly quick tunnel");
});

test("loadMachines ignores older out-of-order responses and never returns superseded stale data as fresh success", async () => {
  let resolveFirst!: (value: unknown) => void;
  let calls = 0;
  const newerPeer = machine("env-new", "Newer PC", { route: "linked" });
  const stalePeer = machine("env-old", "Stale PC", { route: "linked" });
  gateway = ({ url }) => {
    if (url.startsWith("/api/machines")) {
      calls += 1;
      if (calls === 1) return new Promise((resolve) => { resolveFirst = resolve; });
      if (calls === 2) return { machines: [mac, newerPeer], linksSupported: true };
      if (calls === 3) return new Promise((resolve) => { resolveFirst = resolve; });
      throw new Error("machines failed");
    }
    return {};
  };
  const firstPromise = loadMachines(true);
  await loadMachines(true);
  assert.deepEqual(useApp.getState().machines.map((m: any) => m.environmentId), ["env-mac", "env-new"]);
  resolveFirst({ machines: [mac, stalePeer], linksSupported: true });
  const firstResult = await firstPromise;
  assert.deepEqual(useApp.getState().machines.map((m: any) => m.environmentId), ["env-mac", "env-new"], "stale loadMachines response did not overwrite newer state");
  assert.deepEqual(firstResult.machines.map((m: any) => m.environmentId), ["env-mac", "env-new"], "superseded call returns the newer result, not stale data");

  // When a newer loadMachines call fails (returns null), the superseded call also returns null (never stale success).
  const supersededPromise = loadMachines(true);
  const failedResult = await loadMachines(true);
  assert.equal(failedResult, null);
  resolveFirst({ machines: [mac, stalePeer], linksSupported: true });
  assert.equal(await supersededPromise, null, "superseded call does not report stale success when newer call failed");

  // A non-fresh loadMachines(false) must never supersede an in-flight forced loadMachines(true) probe.
  let resolveFresh!: (value: unknown) => void;
  let cachedCalls = 0;
  gateway = ({ url }) => {
    if (url === "/api/machines?fresh=1") return new Promise((resolve) => { resolveFresh = resolve; });
    if (url === "/api/machines") { cachedCalls += 1; return { machines: [mac, stalePeer], linksSupported: true }; }
    return {};
  };
  const freshPromise = loadMachines(true);
  const cachedPromise = loadMachines(false);
  assert.equal(cachedCalls, 0, "loadMachines(false) reuses in-flight fresh probe instead of superseding it");
  resolveFresh({ machines: [mac, newerPeer], linksSupported: true });
  const [freshRes, cachedRes] = await Promise.all([freshPromise, cachedPromise]);
  assert.deepEqual(freshRes.machines.map((m: any) => m.environmentId), ["env-mac", "env-new"]);
  assert.deepEqual(cachedRes.machines.map((m: any) => m.environmentId), ["env-mac", "env-new"]);
});

test("mutation failure readback is ignored if a newer Check again already ran, and Cloudflare failure on phone step offers direct Retry", async () => {
  let resolveFailureReadback!: (value: unknown) => void;
  let resolveTunnelStart!: () => void;
  let accessCalls = 0;
  let tunnelCalls = 0;
  let state: any = access({}, { password: { set: true, fromEnv: false }, tunnel: { enabled: false, url: null, error: null, available: true } });
  gateway = ({ method, url }) => {
    if (url === "/api/access/tunnel" && method === "POST") {
      tunnelCalls += 1;
      if (tunnelCalls === 1) {
        return new Promise((_resolve, reject) => {
          resolveTunnelStart = () => {
            state = { ...state, tunnel: { enabled: true, url: null, error: "dial tcp:7844 refused", available: true } };
            reject(new Error("dial tcp:7844 refused"));
          };
        });
      }
      state = { ...state, tunnel: { enabled: true, url: "https://recovered.trycloudflare.com", error: null, available: true } };
      return state;
    }
    if (url === "/api/access") {
      accessCalls += 1;
      // Call #3 is the failure readback started right after tunnel call #1 rejects; delay it so Check again (#4) wins first.
      if (accessCalls === 3) return new Promise((resolve) => { resolveFailureReadback = resolve; });
      return state;
    }
    if (url === "/api/cluster/status") return { enabled: true, peers: [] };
    if (url.startsWith("/api/machines")) return { machines: [mac], linksSupported: true };
    return {};
  };
  await render(h(RemoteSetupWizard, { initialGoal: "remote", onClose: () => {} }));
  await click(byText("button", "Use a Cloudflare link instead"));
  // Start Cloudflare tunnel, then click Next onto the phone step before it fails.
  await act(async () => { (byText("button", "Turn on Cloudflare link") as HTMLElement).click(); });
  await click(byText("button", "Next"));
  // Now the tunnel start rejects while we're on the phone step!
  await act(async () => { resolveTunnelStart(); });
  await settle();
  assert.equal(status("phone-address"), "fail", "Cloudflare failure surfaces on the phone step");
  assert.match(check("phone-address")!.textContent!, /dial tcp:7844 refused/);
  assert.match(check("phone-address")!.textContent!, /TCP port 7844/);
  assert.ok(byText("button", "Retry Cloudflare link"), "direct Retry button is shown right on the phone step");

  // Simulate Check again (#4) failing status read -> known Cloudflare startup failure + TCP 7844 + Retry STAY visible!
  const prevGateway = gateway;
  gateway = (req) => req.url === "/api/access" ? (() => { throw new Error("status 503"); })() : prevGateway(req);
  await click(byText("button", "Check again"));
  assert.equal(status("phone-address"), "fail", "Cloudflare startup error stays visible even if status read fails");
  assert.match(check("phone-address")!.textContent!, /TCP port 7844/);
  assert.ok(byText("button", "Retry Cloudflare link"), "Retry Cloudflare link stays visible even when status read fails");
  gateway = prevGateway;

  // Simulate Check again succeeding with a healthy tunnel while the earlier failure readback (#3) is still delayed.
  state = { ...state, tunnel: { enabled: true, url: "https://healthy.trycloudflare.com", error: null, available: true } };
  await click(byText("button", "Check again"));
  assert.equal(status("phone-address"), "pass");
  assert.ok(labelled("QR code for https://healthy.trycloudflare.com"));
  // Delayed failure readback (#3) now resolves with stale failing state -> MUST be ignored!
  await act(async () => { resolveFailureReadback(access({}, { password: { set: true, fromEnv: false }, tunnel: { enabled: true, url: null, error: "stale error", available: true } })); });
  await settle();
  assert.equal(status("phone-address"), "pass", "stale failure readback cannot overwrite a newer passing Check again");
});

test("recheck races show Checking instead of stale Done, allow superseding a stalled check, and preserve mutations across Next", async () => {
  let resolveFirstAccess!: (value: unknown) => void;
  let resolveSecondAccess!: (value: unknown) => void;
  let accessCalls = 0;
  let failMachines = false;
  let failAccess = false;
  gateway = ({ url }) => {
    if (url === "/api/access") {
      accessCalls += 1;
      if (accessCalls === 1) return new Promise((resolve) => { resolveFirstAccess = resolve; });
      if (accessCalls === 2) return new Promise((resolve) => { resolveSecondAccess = resolve; });
      if (failAccess) throw new Error("gateway down");
      return access(onTailnet);
    }
    if (url === "/api/cluster/status") return { enabled: true, peers: [] };
    if (url.startsWith("/api/machines")) {
      if (failMachines) throw new Error("machines unavailable");
      return { machines: [mac], linksSupported: true };
    }
    return {};
  };
  await render(h(RemoteSetupWizard, { initialGoal: "remote", onClose: () => {} }));
  // Start a second refresh while the first is still in flight.
  await click(byText("button", "Next"));
  // Stale refresh #1 finishes while refresh #2 is still in flight -> must NOT clear checking or apply stale state!
  await act(async () => { resolveFirstAccess(access({ installed: false })); });
  await settle();
  const checkBtn = byText("button", "Checking…") as HTMLButtonElement | undefined;
  assert.ok(checkBtn, "stale refresh finishing early keeps Checking… while newer refresh is in flight");
  assert.equal(checkBtn.disabled, false, "Check again stays clickable so a stalled request can be superseded");
  assert.equal(status("access"), "pending", "in-flight recheck shows Checking… instead of stale Done/fail");

  // Supersede the stalled #2 check by clicking Checking… -> #3 succeeds immediately and clears checking!
  await click(checkBtn);
  assert.equal(status("phone-address"), "pass", "superseding a stalled check resolves cleanly");
  assert.ok(byText("button", "Check again"));
  // Late resolution of superseded #2 with stale state is ignored.
  await act(async () => { resolveSecondAccess(access({ installed: false })); });
  await settle();
  assert.equal(status("phone-address"), "pass", "superseded check cannot overwrite newer result");

  // Now fail api.access() on Check again — must replace stale Done with a Needs a fix error!
  failAccess = true;
  await click(byText("button", "Check again"));
  assert.equal(status("access"), "fail", "failed read replaces stale Done badge with error");
  assert.equal(check("phone-address"), null);

  // Failed loadMachines(true) shows a failing check rather than infinite Checking...
  failAccess = false;
  failMachines = true;
  await act(async () => { useApp.setState({ machines: null }); });
  await click(byText("button", "Back"));
  await click(byText("button", "Back"));
  await click(document.querySelector('[data-goal="machines"]'));
  await click(byText("button", "Next"));
  assert.equal(status("machines"), "fail", "failed machines fetch shows error instead of infinite Checking...");
});

test("advancing to Next during an active Tailscale mutation preserves its result and syncs cleanly", async () => {
  let resolveMutation!: (value: unknown) => void;
  let state: any = access();
  gateway = ({ method, url }) => {
    if (url === "/api/access/tailscale" && method === "POST") {
      return new Promise((resolve) => {
        resolveMutation = (next) => { state = next; resolve(next); };
      });
    }
    if (url.startsWith("/api/access")) return state;
    if (url === "/api/cluster/status") return { enabled: true, peers: [] };
    if (url.startsWith("/api/machines")) return { machines: [mac], linksSupported: true };
    return {};
  };
  await render(h(RemoteSetupWizard, { initialGoal: "remote", onClose: () => {} }));
  // Start Tailscale mutation (stays in flight).
  await act(async () => { (byText("button", "Turn on Tailscale for Threebot") as HTMLElement).click(); });
  // Advance to Next while mutation is still in flight (triggers passive step-change refresh returning pre-mutation state).
  await click(byText("button", "Next"));
  // Complete the mutation -> must NOT be discarded by the passive refresh!
  await act(async () => { resolveMutation(access(onTailnet)); });
  await settle();
  await settle();
  assert.equal(status("phone-address"), "pass", "mutation result survives advancing to Next");
  assert.ok(labelled("QR code for https://mac.tail1.ts.net"));
});

test("delayed clusterStatus cannot erase a newly generated join code, and a newer replaced expiresAt clears stale local code", async () => {
  const expiryA = new Date(Date.now() + 10 * 60_000).toISOString();
  const expiryB = new Date(Date.now() + 15 * 60_000).toISOString();
  let resolveDelayedStatus!: (value: unknown) => void;
  let statusCalls = 0;
  let cluster: any = { enabled: true, peers: [], primaryUrl: "https://nas.tail1.ts.net:8443", primaryUrlAccess: "private", activeJoinCode: null };
  gateway = ({ url }) => {
    if (url === "/api/cluster/status") {
      statusCalls += 1;
      if (statusCalls === 2) return new Promise((resolve) => { resolveDelayedStatus = resolve; });
      return cluster;
    }
    if (url === "/api/cluster/join-code") {
      cluster = { ...cluster, activeJoinCode: { expiresAt: expiryA } };
      return { code: "TB-FIRST1-111111-AAAAAA", expiresAt: expiryA, clusterId: "c1", primaryUrl: cluster.primaryUrl, primaryUrlAccess: "private" };
    }
    if (url.startsWith("/api/machines")) return { machines: [mac], linksSupported: true };
    if (url.startsWith("/api/access")) return access(onTailnet);
    return {};
  };
  await render(h(RemoteSetupWizard, { initialGoal: "nodes", onClose: () => {} }));
  // Moving to step 2 triggers clusterStatus call #2 (delayed, will return activeJoinCode: null).
  await click(byText("button", "Next"));
  // Generate join code while delayed status #2 is still in flight.
  await click(byText("button", "Generate join code"));
  assert.equal(status("join-code"), "pass");
  assert.match(document.querySelector('[data-copy-value="Join code"]')!.textContent!, /TB-FIRST1-111111-AAAAAA/);

  // Now delayed status #2 resolves with activeJoinCode: null -> must NOT erase our freshly generated code!
  await act(async () => { resolveDelayedStatus({ ...cluster, activeJoinCode: null }); });
  await settle();
  assert.equal(status("join-code"), "pass", "delayed clusterStatus cannot erase a newly generated join code");
  assert.match(document.querySelector('[data-copy-value="Join code"]')!.textContent!, /TB-FIRST1-111111-AAAAAA/);

  // A newer refresh sees another window replaced the join code (different expiresAt) -> clears stale local code!
  cluster = { ...cluster, activeJoinCode: { expiresAt: expiryB } };
  await click(byText("button", "Check again"));
  assert.equal(status("join-code"), "pending", "a replaced activeJoinCode expiresAt clears the stale local code");
  assert.equal(document.querySelector('[data-copy-value="Join code"]'), null);
});

test("node sync: private address check, join code with copyable values, cleared on redeem/expiry, HTTP 502 explained, and confirmed sync", async () => {
  const futureExpiry = new Date(Date.now() + 10 * 60_000).toISOString();
  let cluster: any = { enabled: true, peers: [], primaryUrl: "https://nas.tail1.ts.net:8443", primaryUrlAccess: "private", activeJoinCode: null };
  let others: any[] = [machine("env-lap", "Laptop", { threebotStatus: "unreachable", threebotHttpStatus: 502, threebotUnreachableUrl: "https://laptop.tail1.ts.net:8443" })];
  gateway = ({ url, body }) => {
    if (url === "/api/cluster/status") return cluster;
    if (url === "/api/cluster/join-code") {
      cluster = { ...cluster, activeJoinCode: { expiresAt: futureExpiry } };
      return { code: "TB-ABCDEF-123456-ZYXWVU", expiresAt: futureExpiry, clusterId: "c1", primaryUrl: cluster.primaryUrl, primaryUrlAccess: "private" };
    }
    if (url === "/api/cluster/join") {
      cluster = { ...cluster, activeJoinCode: null, peers: [{ id: "nas", label: "NAS", url: body.peerUrl, lastSyncedAt: null, lastError: null }] };
      return { clusterId: "c1", peer: { id: "nas", label: "NAS", url: body.peerUrl }, synced: { pulled: 3, pushed: 1 } };
    }
    if (url === "/api/cluster/sync") {
      cluster = { ...cluster, peers: [{ id: "nas", label: "NAS", url: "https://nas.tail1.ts.net:8443", lastSyncedAt: new Date().toISOString(), lastError: null }] };
      return { results: [{ peer: "nas", pulled: 1, pushed: 0 }] };
    }
    if (url.startsWith("/api/machines")) return { machines: [mac, ...others], linksSupported: true };
    if (url.startsWith("/api/access")) return access(onTailnet);
    return {};
  };
  await render(h(RemoteSetupWizard, { initialGoal: "nodes", onClose: () => {} }));
  assert.equal(device(), "On both computers");
  assert.equal(status("cluster"), "pass");
  assert.equal(status("node-address"), "pass");
  assert.equal(stepDocs()!.getAttribute("href"), REMOTE_DOCS.twoNodes);

  await click(byText("button", "Next"));
  assert.equal(device(), "On this computer (the primary)");
  assert.equal(status("gateway"), "fail");
  assert.match(check("gateway")!.textContent!, /Laptop is online, but its Threebot gateway didn't answer \(HTTP 502\)/);
  assert.equal(check("gateway")!.querySelector("a")!.getAttribute("href"), REMOTE_DOCS.http502);
  assert.equal(status("join-code"), "pending");
  await click(byText("button", "Generate join code"));
  assert.deepEqual(writes().at(-1), ["POST", "/api/cluster/join-code", {}]);
  assert.equal(status("join-code"), "pass");
  assert.match(document.querySelector('[data-copy-value="Join code"]')!.textContent!, /TB-ABCDEF-123456-ZYXWVU/);
  assert.match(document.querySelector('[data-copy-value="Primary node\'s address"]')!.textContent!, /nas\.tail1\.ts\.net:8443/);
  others = [machine("env-lap", "Laptop", { threebotStatus: "detected", threebotUrl: "https://laptop.tail1.ts.net:8443", threebotVersion: "0.1.57" })];
  await click(byText("button", "Check again"));
  assert.equal(status("gateway"), "pass");
  assert.equal(status("join-code"), "pass", "still active while server reports activeJoinCode");

  // Once redeemed/expired on the server (activeJoinCode: null), refresh clears the local join code.
  cluster = { ...cluster, activeJoinCode: null };
  await click(byText("button", "Check again"));
  assert.equal(status("join-code"), "pending", "expired/redeemed join code is cleared on refresh");
  assert.equal(document.querySelector('[data-copy-value="Join code"]'), null);

  await click(byText("button", "Next"));
  assert.equal(device(), "On your other computer");
  assert.equal(status("peer-sync"), "pending");
  assert.match(document.querySelector("[data-wizard-step]")!.textContent!, /Join from the computer whose Vault is still empty/);
  await click(byText("button", "Is this the computer that joins? Join from here"));
  await click(byText("button", "Laptop · https://laptop.tail1.ts.net:8443"));
  assert.equal((labelled("Primary node's address") as HTMLInputElement).value, "https://laptop.tail1.ts.net:8443");
  await type(labelled("Primary node's address") as HTMLInputElement, "https://nas.tail1.ts.net:8443");
  await type(labelled("Join code from the primary") as HTMLInputElement, "TB-ABCDEF-123456-ZYXWVU");
  await click(byText("button", "Join"));
  assert.deepEqual(writes().find(([, path]) => path === "/api/cluster/join"), ["POST", "/api/cluster/join", { peerUrl: "https://nas.tail1.ts.net:8443", code: "TB-ABCDEF-123456-ZYXWVU" }]);
  assert.equal(status("peer-sync"), "pending", "stays pending until lastSyncedAt is confirmed");
  await click(byText("button", "Sync now"));
  assert.equal(status("peer-sync"), "pass", "becomes Done once sync is confirmed");
});

test("node sync without a private address sends you to remote access first", async () => {
  gateway = ({ url }) => {
    if (url === "/api/cluster/status") return { enabled: true, peers: [], primaryUrl: null };
    if (url.startsWith("/api/machines")) return { machines: [mac], linksSupported: true };
    if (url.startsWith("/api/access")) return access();
    return {};
  };
  await render(h(RemoteSetupWizard, { initialGoal: "nodes", onClose: () => {} }));
  assert.equal(status("node-address"), "fail");
  assert.match(check("node-address")!.textContent!, /Turn on Tailscale in Settings → Remote access/);
  await click(byText("button", "Set up remote access first"));
  assert.equal(document.querySelector("[data-wizard-step]")!.getAttribute("data-wizard-step"), "remote-tailscale");
});

test("every step of every flow says which device and links to its section of the guide", async () => {
  gateway = ({ url }) => url === "/api/cluster/status" ? { enabled: true, peers: [] } : url.startsWith("/api/machines") ? { machines: [mac], linksSupported: true } : url.startsWith("/api/access") ? access() : {};
  for (const [goal, count] of [["remote", 2], ["machines", 4], ["nodes", 3]] as const) {
    await act(async () => root.unmount());
    root = createRoot(host);
    await render(h(RemoteSetupWizard, { initialGoal: goal, onClose: () => {} }));
    for (let index = 0; index < count; index += 1) {
      assert.match(device() ?? "", /^On (this computer|your other computer|your phone|both computers)/, `${goal} step ${index + 1} names its device`);
      assert.ok(stepDocs()!.getAttribute("href")!.startsWith(REMOTE_DOCS.guide), `${goal} step ${index + 1} links the guide`);
      assert.match(document.body.textContent!, new RegExp(`Step ${index + 2} of ${count + 1}`));
      if (index < count - 1) await click(byText("button", "Next"));
    }
  }
});

// ---------- the panes ----------
test("Settings → Machines shows the comparison, a Guided setup button and What's this? help", async () => {
  gateway = ({ url }) => {
    if (url.startsWith("/api/machines")) return { machines: [mac, machine("env-pc", "PC")], linksSupported: true };
    if (url === "/api/cluster/status") return { enabled: true, peers: [], primaryUrl: "https://mac.tail1.ts.net" };
    if (url.startsWith("/api/access")) return access(onTailnet);
    return {};
  };
  await render(h(MachinesPane, { save: async () => true }));
  for (const topic of ["machineLinking", "codingWork", "nodeSync", "route", "pairingCode"]) assert.ok(host.querySelector(`[data-help-topic="${topic}"]`), `${topic} help`);
  assert.equal(host.querySelector('[data-connection-type="machines"]')!.hasAttribute("data-recommended"), true, "a linked, not direct computer recommends linking");
  await click(labelled("Set up T3 machine linking"));
  assert.equal(document.querySelector("[data-wizard-step]")!.getAttribute("data-wizard-goal"), "machines");
  await click(labelled("Close"));
  assert.equal(document.querySelector("[data-wizard-step]"), null);
  await click(byText("button", "Guided setup"));
  assert.ok(document.querySelector('[data-wizard-goal="pick"]'));
  await click(byText("button", "Close"));
  await click(byText("button", "Join another node"));
  assert.match(host.querySelector("form")!.textContent!, /You’re on the computer that joins/);
  assert.match(host.querySelector("form")!.textContent!, /codes work once, for 10 minutes/);
});

test("Settings → Machines clears its local join code when clusterStatus reloads with null or replaced activeJoinCode", async () => {
  const expiryA = new Date(Date.now() + 10 * 60_000).toISOString();
  const expiryB = new Date(Date.now() + 15 * 60_000).toISOString();
  let clusterState: any = { enabled: true, peers: [], primaryUrl: "https://mac.tail1.ts.net", activeJoinCode: null };
  gateway = ({ url }) => {
    if (url.startsWith("/api/machines")) return { machines: [mac], linksSupported: true };
    if (url === "/api/cluster/status") return clusterState;
    if (url === "/api/cluster/join-code") {
      clusterState = { ...clusterState, activeJoinCode: { expiresAt: expiryA } };
      return { code: "TB-PANE11-222222-333333", expiresAt: expiryA, clusterId: "c1", primaryUrl: "https://mac.tail1.ts.net", primaryUrlAccess: "private" };
    }
    if (url.startsWith("/api/access")) return access(onTailnet);
    return {};
  };
  await render(h(MachinesPane, { save: async () => true }));
  await click(byText("button", "Generate join code"));
  assert.ok(host.textContent!.includes("TB-PANE11-222222-333333"));

  // Open and close Guided setup after another window replaced the join code -> reloadCluster clears stale local code!
  clusterState = { ...clusterState, activeJoinCode: { expiresAt: expiryB } };
  await click(byText("button", "Guided setup"));
  await click(byText("button", "Close"));
  assert.equal(host.textContent!.includes("TB-PANE11-222222-333333"), false, "replaced join code is cleared on clusterStatus reload");

  // Conversely, a delayed reloadCluster from closing Guided setup must NOT erase a join code generated right after!
  let resolveDelayedReload!: (value: unknown) => void;
  let statusCalls = 0;
  gateway = ({ url }) => {
    if (url.startsWith("/api/machines")) return { machines: [mac], linksSupported: true };
    if (url === "/api/cluster/status") {
      statusCalls += 1;
      if (statusCalls === 2) return new Promise((resolve) => { resolveDelayedReload = resolve; });
      return clusterState;
    }
    if (url === "/api/cluster/join-code") {
      clusterState = { ...clusterState, activeJoinCode: { expiresAt: expiryB } };
      return { code: "TB-FRESH9-999999-888888", expiresAt: expiryB, clusterId: "c1", primaryUrl: "https://mac.tail1.ts.net", primaryUrlAccess: "private" };
    }
    if (url.startsWith("/api/access")) return access(onTailnet);
    return {};
  };
  await click(byText("button", "Guided setup"));
  await click(byText("button", "Close"));
  await click(byText("button", "Generate join code"));
  assert.ok(host.textContent!.includes("TB-FRESH9-999999-888888"));
  await act(async () => { resolveDelayedReload({ ...clusterState, activeJoinCode: null }); });
  await settle();
  assert.ok(host.textContent!.includes("TB-FRESH9-999999-888888"), "delayed reloadCluster from closing wizard cannot wipe a freshly generated join code");
});

test("Settings → Remote access explains each option and opens the guided setup for phone access", async () => {
  gateway = ({ url }) => url.startsWith("/api/access") ? access(onTailnet) : url === "/api/cluster/status" ? { enabled: true, peers: [] } : url.startsWith("/api/machines") ? { machines: [mac], linksSupported: true } : {};
  await render(h(RemoteAccessPane));
  for (const topic of ["tailscale", "password", "cloudflareLink", "cloudflareAccess", "connectionTypes"]) assert.ok(host.querySelector(`[data-help-topic="${topic}"]`), `${topic} help`);
  assert.equal(byText("a", "Guide")?.getAttribute("href"), OTHER_DOCS.cloudflareAccess, "Cloudflare Access links the threebot.dev guide");
  await click(labelled("What's this? Cloudflare Access"));
  assert.equal(byText("a", "Read the guide")!.getAttribute("href"), OTHER_DOCS.cloudflareAccess);
  await click(byText("button", "Guided setup"));
  assert.equal(document.querySelector("[data-wizard-step]")!.getAttribute("data-wizard-step"), "remote-tailscale");
  await click(labelled("Close"));
  await click(byText("button", "Compare connection types"));
  assert.equal(useApp.getState().settingsPane, "machines");
});

test("Get Threebot for mobile says what it needs, where to find it, what happens next and what to do if it fails", async () => {
  gateway = () => access();
  useApp.setState({ dialog: "mobile" });
  await render(h(MobileDialog));
  const text = document.querySelector('[role="dialog"]')!.textContent!;
  assert.match(text, /Your phone needs an https address that reaches this computer/);
  assert.match(text, /Where: Both options are switched on in Settings → Remote access on this computer/);
  assert.match(text, /What happens next: Come back here and a QR code appears/);
  assert.match(text, /If it fails:/);
  assert.equal(byText("a", "step-by-step guide")!.getAttribute("href"), REMOTE_DOCS.phone);
  assert.ok(document.querySelector('[data-help-topic="tailscale"]'));
  assert.ok(document.querySelector('[data-help-topic="cloudflareLink"]'));
});

test("MachinesPane and PairControl render structured peer diagnostics inline without raw private IPs", async () => {
  const winDiagnostic = {
    url: "https://win-pc.tail1.ts.net:8443/api/cluster/manifest",
    addressFamily: "IPv4+IPv6" as const,
    category: "timeout" as const,
    errorCode: "UND_ERR_CONNECT_TIMEOUT",
    hint: "Check Windows Firewall / Tailscale Serve on the remote machine.",
  };
  const cfDiagnostic = {
    url: "https://win-pc.example.com/api/cluster/redeem",
    addressFamily: "IPv4" as const,
    category: "cloudflare_access" as const,
    httpStatus: 302,
    cloudflareAccess: true,
    redirectTarget: "https://team.cloudflareaccess.com",
  };
  const winTlsDiagnostic = {
    url: "https://win-pc.tail1.ts.net:8443/api/health",
    addressFamily: "IPv4+IPv6" as const,
    category: "tls" as const,
    errorCode: "ERR_TLS_CERT_ALTNAME_INVALID",
  };
  const winMachine = machine("env-win", "Windows PC", {
    threebotStatus: "unreachable",
    threebotUnreachableUrl: "https://win-pc.tail1.ts.net:8443",
    threebotError: "TLS handshake failed at https://win-pc.tail1.ts.net:8443/api/health (IPv4+IPv6, ERR_TLS_CERT_ALTNAME_INVALID).",
    threebotDiagnostic: winTlsDiagnostic,
  });
  gateway = ({ method, url }) => {
    if (url.startsWith("/api/machines") && method === "GET") return { machines: [mac, winMachine], linksSupported: true };
    if (url === "/api/cluster/status") {
      return {
        enabled: true,
        primaryUrl: "https://mac.tail1.ts.net:8443",
        primaryUrlAccess: "private",
        peers: [{
          id: "win",
          label: "Windows PC",
          url: "https://win-pc.tail1.ts.net:8443",
          lastSyncedAt: null,
          lastError: "Connection timed out at https://win-pc.tail1.ts.net:8443/api/cluster/manifest (IPv4+IPv6, UND_ERR_CONNECT_TIMEOUT).",
          lastDiagnostic: winDiagnostic,
        }],
      };
    }
    if (url === "/api/cluster/join") {
      return new Promise((_, reject) => reject(new Error("Cloudflare Access login required")));
    }
    if (url.startsWith("/api/access")) return access(onTailnet);
    return {};
  };

  // Override fetch for /api/cluster/join and /api/machines/env-win/pair so structured diagnostic JSON is returned
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const reqUrl = String(input);
    if (reqUrl === "/api/cluster/join") {
      return new Response(JSON.stringify({
        error: "Peer requests cannot follow redirects: Cloudflare Access login required at https://win-pc.example.com/api/cluster/redeem (HTTP 302 -> https://team.cloudflareaccess.com).",
        code: "CLOUDFLARE_ACCESS",
        diagnostic: cfDiagnostic,
      }), { status: 502 });
    }
    if (reqUrl === "/api/machines/env-win/pair") {
      return new Response(JSON.stringify({
        error: "Connection refused at https://win-pc.tail1.ts.net:8443/.well-known/t3/environment (IPv4+IPv6, ECONNREFUSED).",
        code: "ECONNREFUSED",
        diagnostic: {
          url: "https://win-pc.tail1.ts.net:8443/.well-known/t3/environment",
          addressFamily: "IPv4+IPv6",
          category: "connection_refused",
          errorCode: "ECONNREFUSED",
        },
      }), { status: 502 });
    }
    return prevFetch(input as any, init);
  }) as typeof fetch;

  try {
    await render(h(MachinesPane, { save: async () => true }));
    // Unreachable machine row displays TLS diagnostic + metadata chips
    const machineDiag = host.querySelector("[data-machine-diagnostic]")!;
    assert.ok(machineDiag);
    assert.match(machineDiag.textContent!, /TLS handshake failed/);
    assert.match(machineDiag.textContent!, /DNS: IPv4\+IPv6/);
    assert.match(machineDiag.textContent!, /ERR_TLS_CERT_ALTNAME_INVALID/);

    // Failing cluster peer row displays unwrapped diagnostic + metadata chips
    const peerError = host.querySelector("[data-peer-error]")!;
    assert.ok(peerError);
    assert.match(peerError.textContent!, /Connection timed out/);
    assert.match(peerError.textContent!, /UND_ERR_CONNECT_TIMEOUT/);
    assert.match(peerError.textContent!, /DNS: IPv4\+IPv6/);

    // Join form displays inline Cloudflare Access alert + metadata chips on failure
    await click(byText("button", "Join another node"));
    await type(labelled("Primary Threebot HTTPS address") as HTMLInputElement, "https://win-pc.example.com");
    await type(labelled("Join code") as HTMLInputElement, "TB-111111-222222-333333");
    await click(byText("button", "Join"));
    const joinAlert = host.querySelector('[role="alert"]')!;
    assert.ok(joinAlert);
    assert.match(joinAlert.textContent!, /Cloudflare Access/);
    assert.match(joinAlert.textContent!, /HTTP 302/);
    assert.match(joinAlert.textContent!, /Redirect → https:\/\/team\.cloudflareaccess\.com/);

    // PairControl displays inline connection_refused alert + metadata chips on failure, and clears on edit
    await click(byText("button", "Pair"));
    const pairInput = labelled("Pairing code from Windows PC") as HTMLInputElement;
    await type(pairInput, "TESTPAIRCODE");
    await click(host.querySelector('.pair-form button[type="submit"]'));
    const pairAlert = host.querySelector('.pair-form [role="alert"]')!;
    assert.ok(pairAlert);
    assert.match(pairAlert.textContent!, /Connection refused/);
    assert.match(pairAlert.textContent!, /ECONNREFUSED/);
    assert.match(pairAlert.textContent!, /DNS: IPv4\+IPv6/);
    await type(pairInput, "NEWCODE");
    assert.equal(host.querySelector('.pair-form [role="alert"]'), null, "editing pairing code clears stale error");

    // peerSyncChecks and gatewayChecks surface structured hints without duplicating hint text in problem and fix
    const [syncFail] = setup.peerSyncChecks({
      enabled: true,
      peers: [{ label: "Windows PC", url: "https://win-pc.tail1.ts.net:8443", lastSyncedAt: null, lastError: "Connection timed out", lastDiagnostic: winDiagnostic }],
    });
    assert.equal(syncFail.fix, winDiagnostic.hint);
    const tlsHint = "Check Tailscale HTTPS certificates.";
    const [gwFail] = setup.gatewayChecks([mac, {
      ...winMachine,
      threebotError: `TLS handshake failed at https://win-pc.tail1.ts.net:8443/api/health (IPv4+IPv6, ERR_TLS_CERT_ALTNAME_INVALID). ${tlsHint}`,
      threebotDiagnostic: { ...winTlsDiagnostic, hint: tlsHint },
    }]);
    assert.match(gwFail.problem!, /TLS handshake failed/);
    assert.equal(gwFail.problem!.includes(tlsHint), false, "hint is not repeated in problem");
    assert.match(gwFail.fix!, /Check Tailscale HTTPS certificates/);
    assert.match(gwFail.fix!, /threebot status/);
  } finally {
    globalThis.fetch = prevFetch;
  }
});
