// Several machines from one Threebot: the MCP pane's machine switcher and gateway sign-in, the shared
// failover URL in Remote access, and routines streamed from every paired machine. Real React DOM and the
// real store; the gateway (fetch) and T3 (WebSocket) are stand-ins that record what they were sent.
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://fleet.test" }));
for (const key of ["window", "document", "navigator", "location", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.HTMLElement.prototype.getClientRects = function (this: HTMLElement) { return (this.hidden ? [] : [{ width: 32, height: 32 }]) as unknown as DOMRectList; };

/** T3's socket: every request is kept, and the test answers as the server would. */
class FakeSocket {
  static OPEN = 1;
  static CLOSING = 2;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: any[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  url: string;
  constructor(url: string) { this.url = url; FakeSocket.all.push(this); }
  send(text: string) { this.sent.push(JSON.parse(text)); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  requests(tag: string) { return this.sent.filter((message) => message._tag === "Request" && message.tag === tag); }
  chunk(requestId: string, value: unknown) { this.onmessage?.({ data: JSON.stringify({ _tag: "Chunk", requestId, values: [value] }) }); }
  succeed(requestId: string, value: unknown) { this.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId, exit: { _tag: "Success", value } }) }); }
}
Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: FakeSocket });

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "fleet-tests", resolveId: (id) => id.endsWith("virtual:fleet") ? "\0fleet" : undefined,
    load: (id) => id === "\0fleet" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { AppsPane as McpServersPane } from ${JSON.stringify(`${src}components/AppsPane.tsx`)};
      export { MachinesPane } from ${JSON.stringify(`${src}components/MachinesPane.tsx`)};
      export { RemoteAccessPane } from ${JSON.stringify(`${src}components/RemoteAccessPane.tsx`)};
      export { useApp, subscribeTasks, syncRemoteTasks, setTaskEnabled, runTaskNow, deleteTask } from ${JSON.stringify(`${src}store.ts`)};
      export { changeRoutineEnabled } from ${JSON.stringify(`${src}lib/routines.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:fleet", write: false },
});
const temp = await mkdtemp(join(tmpdir(), "bot-fleet-tests-"));
const file = join(temp, "test.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, MachinesPane, McpServersPane, RemoteAccessPane, useApp, subscribeTasks, syncRemoteTasks, setTaskEnabled, runTaskNow, deleteTask, changeRoutineEnabled, t3 } = await import(pathToFileURL(file).href);
after(async () => { for (const c of channels) { c.port1.close(); c.port2.close(); } await window.happyDOM.close(); await rm(temp, { recursive: true, force: true }); });

// ---------- the gateway ----------
type Sent = { method: string; url: string; body?: any };
let sent: Sent[] = [];
let gateway: (request: Sent) => unknown = () => ({});
globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
  const request: Sent = { method: init.method ?? "GET", url: String(input), ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) };
  // The suggested connectors' logos are the same on every machine, read once per page: not this test's subject.
  if (request.url !== "/api/mcp/suggested/icons") sent.push(request);
  try { return new Response(JSON.stringify((await gateway(request)) ?? {}), { status: 200 }); }
  catch (error) { return new Response(JSON.stringify({ error: (error as Error).message }), { status: 409 }); }
}) as typeof fetch;
const writes = () => sent.filter((request) => request.method !== "GET").map((request) => [request.method, request.url, request.body]);

const machine = (environmentId: string, label: string, extra = {}) => ({ environmentId, label, local: false, status: "online", lastSeenAt: null, t3Version: null, threebotVersion: null, laptop: false, route: "direct", paired: true, lastError: null, ...extra });
const mac = machine("env-mac", "Air M5", { local: true, route: "local" });
const nas = machine("env-nas", "NAS");

let root, host;
beforeEach(() => {
  sent = []; gateway = () => ({});
  useApp.setState({ bots: {}, machines: [mac], tasks: [], threadData: {} });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const render = async (element: unknown) => { await act(async () => root.render(element)); await settle(); };
const click = async (element: Element | null | undefined) => { assert.ok(element, "the control is there"); await act(async () => (element as HTMLElement).click()); await settle(); };
const byText = (selector: string, text: string) => [...document.querySelectorAll<HTMLElement>(selector)].find((element) => element.textContent?.trim() === text);
const labelled = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const type = async (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
});

// ---------- Settings → Machines ----------
const inviteCode = "TB-ABCDEF-FEDCBA-123456";
const primaryUrl = "https://primary.tail.ts.net:9443";
const expiresAt = "2026-12-14T22:00:00.000Z";

test("Machines explains where to pair Threebot nodes and copies the generated address and code", async (t) => {
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  const writeText = t.mock.method(navigator.clipboard, "writeText", async (_value: string) => {});
  gateway = ({ url }) => {
    if (url === "/api/machines?fresh=1") return { machines: [mac], linksSupported: true };
    if (url === "/api/cluster/status") return { enabled: true, primaryUrl, peers: [] };
    if (url === "/api/cluster/join-code") return { code: inviteCode, expiresAt, primaryUrl, primaryUrlAccess: "private" };
    return {};
  };
  await render(h(MachinesPane, { save: async () => true }));
  assert.match(host.textContent, /T3 machine linking lets Bots run coding work and move threads/);
  assert.match(host.textContent, /Sync Bot profiles, memory, context snapshots and encrypted Vault between Threebot installations/);
  assert.match(host.textContent, /Generate a code on your primary Threebot node\. On the other machine, open Join another node/);
  await click(byText("button", "Generate join code"));
  assert.match(host.textContent, /This node’s private address/);
  assert.match(host.textContent, /primary\.tail\.ts\.net:9443/);
  assert.ok(host.textContent.includes(inviteCode));
  await click(byText("button", "Copy address"));
  await click(byText("button", "Copy code"));
  assert.deepEqual(writeText.mock.calls.map((call) => call.arguments), [[primaryUrl], [inviteCode]]);
});

test("Machines explains the required configuration when a join address is public", async () => {
  gateway = ({ url }) => {
    if (url === "/api/cluster/status") return { enabled: true, primaryUrl, peers: [] };
    if (url === "/api/cluster/join-code") return { code: inviteCode, expiresAt, primaryUrl: "https://gateway.example", primaryUrlAccess: "public" };
    if (url === "/api/machines?fresh=1") return { machines: [mac], linksSupported: true };
    return {};
  };
  await render(h(MachinesPane, { save: async () => true }));
  await click(byText("button", "Generate join code"));
  assert.match(host.textContent, /This node’s public address/);
  assert.match(host.textContent, /set THREEBOT_CLUSTER_PEER_ORIGINS on each node to the other node’s exact HTTPS origin/);
  assert.ok(byText("button", "Copy address"));
  assert.ok(byText("button", "Copy code"));
});

test("Machines keeps the join code visible when this node has no private address", async () => {
  gateway = ({ url }) => {
    if (url === "/api/cluster/status") return { enabled: true, primaryUrl, peers: [] };
    if (url === "/api/cluster/join-code") return { code: inviteCode, expiresAt, primaryUrl: null };
    if (url === "/api/machines?fresh=1") return { machines: [mac], linksSupported: true };
    return {};
  };
  await render(h(MachinesPane, { save: async () => true }));
  await click(byText("button", "Generate join code"));
  assert.match(host.textContent, /No private HTTPS address is configured for this node/);
  assert.equal(byText("button", "Copy address"), undefined);
  assert.ok(byText("button", "Copy code"));
});

test("Machines offers detected HTTPS origins and explains unreachable gateways, including on older Safari", async (t) => {
  const parse = Object.getOwnPropertyDescriptor(URL, "parse")!;
  Object.defineProperty(URL, "parse", { configurable: true, value: undefined });
  t.after(() => Object.defineProperty(URL, "parse", parse));
  const url = "https://windows.tail.ts.net:8443";
  const linked = [
    machine("env-win", "Windows", { threebotStatus: "detected", threebotUrl: url, threebotVersion: "0.1.53" }),
    machine("env-gone", "Gateway offline", { threebotStatus: "unreachable", threebotHttpStatus: 502,
      threebotUrl: "https://offline.tail.ts.net:9443", threebotUnreachableUrl: "https://offline.tail.ts.net:9443", threebotVersion: "0.1.53" }),
    machine("env-timeout", "Timed out", { threebotStatus: "unreachable" }),
    machine("env-missing", "Missing", { threebotStatus: "not_detected" }),
    machine("env-http", "HTTP only", { threebotStatus: "detected", threebotUrl: "http://plain.lan:3780" }),
  ];
  gateway = ({ url }) => {
    if (url === "/api/machines?fresh=1") return {
      machines: [mac, ...linked.map((peer) => ({ ...peer, route: "linked", paired: false }))], linksSupported: true,
    };
    if (url === "/api/cluster/status") return { enabled: true, peers: [] };
    if (url === "/api/cluster/join") throw new Error("Peer refused join");
    return {};
  };
  await render(h(MachinesPane, { save: async () => true }));
  const row = (id: string) => host.querySelector(`[data-machine="${id}"]`).textContent;
  assert.match(row("env-gone"), /Threebot unreachable \(HTTP 502\)/);
  assert.match(row("env-gone"), /restart Threebot or its background launcher and check the service and port/);
  assert.match(row("env-timeout"), /Threebot unreachable/);
  assert.match(row("env-missing"), /No Threebot detected/);
  await click(byText("button", "Join another node"));
  const input = labelled("Primary Threebot HTTPS address") as HTMLInputElement;
  assert.equal(input.value, "");
  const options = [...host.querySelectorAll("button[aria-pressed]")].map((button) => button.textContent);
  assert.deepEqual(options, [`Windows · ${url}`]);
  assert.match(host.querySelector("form").textContent, /Gateway offline · Threebot unreachable \(HTTP 502\) · https:\/\/offline\.tail\.ts\.net:9443/);
  await click(byText("button", `Windows · ${url}`));
  assert.equal(input.value, url);
  await type(input, "https://custom.lan:10443");
  await type(labelled("Join code") as HTMLInputElement, inviteCode);
  await click(byText("button", "Join"));
  assert.deepEqual(writes().find(([, path]) => path === "/api/cluster/join"), [
    "POST", "/api/cluster/join", { peerUrl: "https://custom.lan:10443", code: inviteCode },
  ]);
  assert.ok(labelled("Primary Threebot HTTPS address"));
});

// ---------- Settings → MCP servers ----------
const http = (url: string, enabled = true) => ({ enabled, url, headers: {} });
const lists = (): Record<string, any> => ({
  local: { supported: true, servers: { docs: http("https://docs.invalid/mcp") }, projects: {} },
  "env-nas": { supported: true, servers: { mail: http("https://mail.invalid/mcp"), wiki: http("https://wiki.invalid/mcp", false), files: { enabled: true, command: "npx", args: ["files"] } },
    projects: { "p-nas": { mail: { enabled: false } } },
    gateway: { supported: true, servers: [{ name: "mail", signedIn: false, signInRequired: true }, { name: "wiki", signedIn: true }] } },
});
function mcpGateway(store = lists()) {
  gateway = ({ method, url, body }) => {
    const target = new URL(url, "http://fleet.test");
    const list = store[target.searchParams.get("environmentId") ?? "local"];
    const server = /^\/api\/mcp\/servers\/([\w-]+)$/.exec(target.pathname)?.[1];
    if (target.pathname === "/api/mcp") { if (!list) throw new Error("That machine didn't answer"); return list; }
    if (server && method === "PUT") { list.servers[server] = { ...body, headers: {} }; return { servers: list.servers }; }
    if (server && method === "DELETE") { delete list.servers[server]; return { servers: list.servers }; }
    if (target.pathname === "/api/mcp/gateway") return list.gateway;
    const entry = list.gateway?.servers.find((candidate: { name: string }) => candidate.name === body?.name);
    if (target.pathname === "/api/mcp/gateway/start") return { authorizationUrl: "https://idp.invalid/authorize?state=1", signedInAt: null };
    if (target.pathname === "/api/mcp/gateway/complete") { entry.signedIn = true; return { signedInAt: "2026-01-01T00:00:00Z" }; }
    if (target.pathname === "/api/mcp/gateway/sign-out") { entry.signedIn = false; return { signedOut: true }; }
    return {};
  };
  return store;
}
const rows = () => [...document.querySelectorAll<HTMLElement>('[role="switch"]')].map((toggle) => document.getElementById(toggle.getAttribute("aria-labelledby") ?? "")?.firstChild?.textContent);

test("one machine shows its servers with no machine switcher", async () => {
  mcpGateway();
  await render(h(McpServersPane));
  assert.equal(document.querySelector('[role="radiogroup"][aria-label="Machine"]'), null);
  assert.deepEqual(rows(), ["docs"]);
  assert.deepEqual(sent.map((request) => request.url), ["/api/mcp", "/api/mcp/icons"], "the list, then its icons apart from it");
});

test("a second machine adds the switcher, and every change goes to the machine that is showing", async () => {
  const store = mcpGateway();
  useApp.setState({ machines: [mac, nas, machine("env-vps", "VPS", { status: "asleep" }), machine("env-old", "Old Mac", { route: "linked" })],
    bots: { home: { slug: "home", name: "Home", projectId: "p-home", mainThreadId: null }, away: { slug: "away", name: "Away", projectId: "p-nas", mainThreadId: null, environmentId: "env-nas" } } });
  await render(h(McpServersPane));
  const radios = () => [...document.querySelectorAll<HTMLElement>('[role="radiogroup"][aria-label="Machine"] [role="radio"]')];
  assert.deepEqual(radios().map((radio) => [radio.textContent, radio.getAttribute("aria-checked")]), [["Air M5 · this machine", "true"], ["NAS", "false"]], "only machines that can be changed from here");
  // Sync sits in the footer's More menu.
  await click(byText("button", "More"));
  assert.ok(byText('[role="menuitem"]', "Sync to other machines (1)"));
  await click(byText("button", "More"));

  await click(radios()[1]);
  assert.equal(radios()[1].getAttribute("aria-checked"), "true");
  assert.deepEqual(sent.slice(-2).map((request) => request.url).sort(), ["/api/mcp/icons?environmentId=env-nas", "/api/mcp?environmentId=env-nas"]);
  assert.deepEqual(rows(), ["files", "mail", "wiki"]);
  assert.ok(document.body.textContent!.includes("Available to Bots on NAS"));
  assert.ok(document.body.textContent!.includes("Off for Away"), "only the Bots on that machine count as exceptions");
  assert.equal(byText("button", "More"), undefined, "syncing, importing and copying are this machine's, so the menu stays with it");

  // Switch one off there.
  await click(document.querySelectorAll('[role="switch"]')[1]);
  assert.deepEqual(writes().at(-1), ["PUT", "/api/mcp/servers/mail?environmentId=env-nas", { enabled: false, url: "https://mail.invalid/mcp", headers: {} }]);
  assert.equal(store["env-nas"].servers.mail.enabled, false);
  assert.equal(store.local.servers.docs.enabled, true);

  // Add one there.
  await click(byText("button", "Add custom MCP…"));
  assert.ok(document.body.textContent!.includes("Add an MCP server on NAS"));
  await type(document.querySelector<HTMLInputElement>('input[placeholder="work-docs"]')!, "notes");
  await type(document.querySelector<HTMLInputElement>('input[placeholder="https://example.com/mcp"]')!, "https://notes.invalid/mcp");
  await click(byText("button", "Verify & save"));
  // The check is asked of the machine the server is for, which skips it there rather than probing from here.
  assert.deepEqual(writes().at(-2), ["POST", "/api/mcp/verify?environmentId=env-nas", { name: "notes", input: { enabled: true, url: "https://notes.invalid/mcp", headers: {} } }]);
  assert.deepEqual(writes().at(-1), ["PUT", "/api/mcp/servers/notes?environmentId=env-nas", { enabled: true, url: "https://notes.invalid/mcp", headers: {} }]);
  assert.deepEqual(rows(), ["files", "mail", "notes", "wiki"]);

  // Edit one there: only the Bot that machine hosts can be switched, and Remove deletes it there.
  await click(byText("span", "files")?.closest("button"));
  assert.ok(document.body.textContent!.includes("files on NAS"));
  assert.ok(byText("span", "Away"));
  assert.equal(byText("span", "Home"), undefined);
  await click(byText("button", "Remove"));
  assert.deepEqual(writes().at(-1), ["DELETE", "/api/mcp/servers/files?environmentId=env-nas", undefined]);
  assert.deepEqual(rows(), ["mail", "notes", "wiki"]);

  // Back to this machine: its own list, untouched.
  await click(radios()[0]);
  assert.deepEqual(rows(), ["docs"]);
  assert.deepEqual(sent.slice(-2).map((request) => request.url).sort(), ["/api/mcp", "/api/mcp/icons"]);
});

test("a paired machine that stops answering leaves the switcher, so this machine is one click away", async () => {
  mcpGateway({ local: lists().local });
  useApp.setState({ machines: [mac, nas] });
  await render(h(McpServersPane));
  await click(byText('[role="radio"]', "NAS"));
  assert.equal(document.querySelector('[role="alert"]')?.textContent, "That machine didn't answer");
  assert.ok(byText('[role="radio"]', "Air M5 · this machine"));
  // It went to sleep: the pane falls back to this machine by itself.
  await act(async () => useApp.setState({ machines: [mac, { ...nas, status: "asleep" }] }));
  await settle();
  assert.equal(document.querySelector('[role="radiogroup"]'), null);
  assert.deepEqual(rows(), ["docs"]);
});

test("Apps only offers sign-in for conversations owned by the selected machine, even with matching thread IDs", async () => {
  mcpGateway();
  const item = (server: string) => ({ id: "n", threadId: "same", providerThreadId: "p%3A1", type: "system_notice", mcpSignIn: { server }, updatedAt: "2026-01-01T10:00:00Z" });
  useApp.setState({ machines: [mac, nas], bots: {
    here: { slug: "here", name: "Here", mainThreadId: "same" },
    there: { slug: "there", name: "There", mainThreadId: "same", activeEnvironmentId: "env-nas" },
  }, threadData: { same: { items: { n: item("local-notes") } }, "environment:env-nas:same": { items: { n: item("remote-notes") } } } });
  const answer = gateway;
  gateway = (request) => request.url.includes("/sign-in/start") ? { authorizationUrl: "https://id.test/page" } : answer(request);
  await render(h(McpServersPane));
  assert.match(host.textContent, /local-notes/);
  assert.doesNotMatch(host.textContent, /remote-notes/);
  await click(byText('[role="radio"]', "NAS"));
  assert.match(host.textContent, /remote-notes/);
  assert.doesNotMatch(host.textContent, /local-notes/);
  await click(byText("button", "Sign in"));
  assert.deepEqual(writes(), [["POST", "/api/mcp/sign-in/start?environmentId=env-nas", { threadId: "same", providerThreadId: "p%3A1", server: "remote-notes" }]]);
  assert.ok(labelled("Address after approving"));
  await click(byText('[role="radio"]', "Air M5 · this machine"));
  assert.equal(document.querySelector('[role="dialog"]'), null);
});

test("the MCP Gateway signs a server in and out from its row, on the machine that is showing", async () => {
  const store = mcpGateway();
  useApp.setState({ machines: [mac, nas] });
  await render(h(McpServersPane));
  assert.equal(labelled("Sign in to docs"), null, "a T3 without the gateway offers no sign-in");
  await click(byText('[role="radio"]', "NAS"));
  assert.equal(labelled("Sign in to files"), null, "a server the gateway doesn't handle offers none");
  assert.ok(labelled("Sign out of wiki"));

  await click(labelled("Sign in to mail"));
  assert.deepEqual(writes().at(-1), ["POST", "/api/mcp/gateway/start?environmentId=env-nas", { name: "mail" }]);
  const link = byText("a", "Open sign-in page");
  assert.equal(link?.getAttribute("href"), "https://idp.invalid/authorize?state=1");
  // The approval lands on that machine's own localhost, so its address is pasted here.
  const callback = labelled("Address after approving") as HTMLInputElement;
  await type(callback, " http://localhost:4100/callback?code=abc ");
  await click(byText("button", "Finish sign-in"));
  assert.deepEqual(writes().at(-1), ["POST", "/api/mcp/gateway/complete?environmentId=env-nas", { name: "mail", callbackUrl: "http://localhost:4100/callback?code=abc" }]);
  assert.equal(byText("a", "Open sign-in page"), undefined, "the dialog closes");
  assert.ok(labelled("Sign out of mail"), "the row now offers Sign out");
  assert.equal(labelled("Sign in to mail"), null);

  await click(labelled("Sign out of wiki"));
  assert.deepEqual(writes().at(-1), ["POST", "/api/mcp/gateway/sign-out?environmentId=env-nas", { name: "wiki" }]);
  assert.equal(store["env-nas"].gateway.servers[1].signedIn, false);
  assert.ok(labelled("Sign in to wiki"));
});

test("a gateway sign-in that is already good finishes without a page", async () => {
  const store = lists();
  store.local.gateway = { supported: true, servers: [{ name: "docs", signedIn: false }] };
  mcpGateway(store);
  const answer = gateway;
  gateway = (request) => {
    if (request.url !== "/api/mcp/gateway/start") return answer(request);
    store.local.gateway.servers[0].signedIn = true;
    return { authorizationUrl: null, signedInAt: "2026-01-01T00:00:00Z" };
  };
  await render(h(McpServersPane));
  await click(labelled("Sign in to docs"));
  assert.deepEqual(writes(), [["POST", "/api/mcp/gateway/start", { name: "docs" }]]);
  assert.equal(byText("a", "Open sign-in page"), undefined);
  assert.ok(labelled("Sign out of docs"));
});

// ---------- Settings → Remote access ----------
const access = (service?: Record<string, unknown>, tailscale: Record<string, unknown> = {}) => ({
  password: { set: false, fromEnv: false }, cloudflareAccess: null, landingOnly: false,
  tunnel: { enabled: false, url: null, error: null, available: true },
  tailscale: { installed: true, running: true, needsLogin: false, authUrl: null, dnsName: "box.tail1.ts.net", https: true, login: "me@example.com", enabled: true, fromEnv: false, users: ["me@example.com"], url: "https://box.tail1.ts.net", serving: true,
    ...(service ? { service: { enabled: false, name: "svc:threebot", url: "https://threebot.tail1.ts.net", serving: false, approved: false, tagged: true, supported: true, ...service } } : {}), ...tailscale },
});
const serviceSwitch = () => labelled("Shared failover URL");

test("the shared failover URL is one switch under Tailscale, and says what Tailscale still needs", async () => {
  let state = access({});
  gateway = ({ method, url }) => {
    if (url === "/api/access/tailscale/service") state = access(method === "POST" ? { enabled: true, serving: true } : {});
    return state;
  };
  await render(h(RemoteAccessPane));
  assert.ok(document.body.textContent!.includes("Shared failover URL (Tailscale Service)"));
  assert.ok(document.body.textContent!.includes("Turn it on here and on your other machine, such as a NAS and a Mac"));
  assert.equal(serviceSwitch()!.getAttribute("aria-checked"), "false");

  await click(serviceSwitch());
  assert.deepEqual(writes().at(-1), ["POST", "/api/access/tailscale/service", {}]);
  assert.equal(serviceSwitch()!.getAttribute("aria-checked"), "true");
  assert.ok(byText("a", "https://threebot.tail1.ts.net"));
  assert.ok(document.body.textContent!.includes("approve this machine as a host"), "a host waits for approval in the admin console");
  assert.equal(byText("a", "Services")?.getAttribute("href"), "https://login.tailscale.com/admin/services");

  // Approved since: checking again says so.
  state = access({ enabled: true, serving: true, approved: true });
  await click(byText("button", "Check again"));
  assert.ok(document.body.textContent!.includes("the link keeps working when either one is off"));
  assert.equal(byText("a", "Services"), undefined);

  await click(serviceSwitch());
  assert.deepEqual(writes().at(-1), ["DELETE", "/api/access/tailscale/service", undefined]);
  assert.equal(serviceSwitch()!.getAttribute("aria-checked"), "false");
});

test("the shared failover URL waits for the Tailscale link, and shows Tailscale's refusal", async () => {
  // Tailscale is off, or the gateway is from before the shared URL: nothing to switch.
  for (const state of [access({}, { enabled: false, url: undefined }), access(), access({ supported: false })]) {
    gateway = () => state;
    await render(h(RemoteAccessPane));
    assert.equal(serviceSwitch(), null);
    await act(async () => root.unmount());
    root = createRoot(host);
  }
  const untagged = access({ tagged: false });
  gateway = ({ method }) => { if (method === "POST") throw new Error("Tailscale only lets tagged machines host a Service. Give this machine a tag in the Tailscale admin console first."); return untagged; };
  await render(h(RemoteAccessPane));
  assert.ok(document.body.textContent!.includes("Tag this machine in the Tailscale admin console first."));
  assert.equal(byText("a", "Machines")?.getAttribute("href"), "https://login.tailscale.com/admin/machines");
  await click(serviceSwitch());
  assert.match(document.querySelector('[role="alert"]')!.textContent!, /only lets tagged machines host a Service/);
  assert.equal(serviceSwitch()!.getAttribute("aria-checked"), "false");
});

test("Remote access shows tailscaled's error detail when Tailscale can't be reached, without cluttering healthy state", async () => {
  const detail = "failed to connect to local tailscaled: dial unix /var/run/tailscaled.socket: no such file or directory";
  gateway = () => access(undefined, { running: false, enabled: false, url: undefined, error: detail });
  await render(h(RemoteAccessPane));
  assert.ok(document.body.textContent!.includes("Couldn't reach Tailscale."));
  assert.ok(document.body.textContent!.includes(detail));

  // Without an error string, keep the plain not-running message.
  await act(async () => root.unmount());
  root = createRoot(host);
  gateway = () => access(undefined, { running: false, enabled: false, url: undefined, error: undefined });
  await render(h(RemoteAccessPane));
  assert.ok(document.body.textContent!.includes("Tailscale isn't running on this machine."));
  assert.equal(document.body.textContent!.includes(detail), false);

  // Healthy state ignores any stale error field.
  await act(async () => root.unmount());
  root = createRoot(host);
  gateway = () => access(undefined, { running: true, error: detail });
  await render(h(RemoteAccessPane));
  assert.equal(document.body.textContent!.includes(detail), false);
});

// ---------- routines on every machine ----------
const model = { instanceId: "provider", model: "example" };
const routine = (id: string, extra = {}) => ({ id, title: `Routine ${id}`, prompt: "Do it", enabled: true, schedule: { type: "interval", everyMs: 3_600_000 }, projectId: "project", threadId: null,
  workspaceStrategy: { type: "root" }, modelSelection: model, runtimeMode: "auto", interactionMode: "default", runCount: 0, ...extra });
const socketFor = (path: string) => FakeSocket.all.findLast((socket) => new URL(socket.url).pathname === path);
const tasks = () => useApp.getState().tasks.map((task: { id: string; environmentId?: string }) => `${task.environmentId ?? "local"}:${task.id}`);

test("routines come from every online paired machine, tagged with it, and each call goes to its own T3", async () => {
  // This machine's stream.
  t3.connect();
  const local = socketFor("/t3/ws")!;
  local.open();
  subscribeTasks();
  local.chunk(local.requests("scheduledTasks.subscribe").at(-1).id, { tasks: [routine("a")] });
  assert.deepEqual(tasks(), ["local:a"]);

  // Only the online, directly paired machine is asked.
  syncRemoteTasks([mac, nas, machine("env-vps", "VPS", { status: "asleep" }), machine("env-old", "Old Mac", { route: "linked" })]);
  await settle();
  assert.deepEqual(sent.map((request) => request.url), ["/t3/environments/env-nas/.well-known/t3/environment"]);
  const remote = socketFor("/t3/environments/env-nas/ws")!;
  assert.equal(FakeSocket.all.length, 2);
  remote.open();
  const stream = remote.requests("scheduledTasks.subscribe").at(-1);
  assert.ok(stream, "the machine's own T3 streams its routines");
  remote.chunk(stream.id, { tasks: [routine("n1"), routine("n2", { enabled: false })] });
  assert.deepEqual(tasks(), ["local:a", "env-nas:n1", "env-nas:n2"]);

  // This machine's list changes: the NAS's routines stay.
  local.chunk(local.requests("scheduledTasks.subscribe").at(-1).id, { tasks: [routine("a"), routine("b")] });
  assert.deepEqual(tasks(), ["local:a", "local:b", "env-nas:n1", "env-nas:n2"]);

  // Each action reaches the T3 that owns the routine, and only that one.
  void setTaskEnabled("n1", false);
  void runTaskNow("n2");
  void deleteTask("b");
  assert.deepEqual(remote.requests("scheduledTasks.setEnabled").map((request) => request.payload), [{ id: "n1", enabled: false }]);
  assert.deepEqual(remote.requests("scheduledTasks.runNow").map((request) => request.payload), [{ id: "n2" }]);
  assert.deepEqual(local.requests("scheduledTasks.delete").map((request) => request.payload), [{ id: "b" }]);
  assert.equal(local.requests("scheduledTasks.setEnabled").length + local.requests("scheduledTasks.runNow").length + remote.requests("scheduledTasks.delete").length, 0);

  // Details pauses and resumes through lib/routines: same routing, and T3's answer keeps the machine.
  const resumed = changeRoutineEnabled(useApp.getState().tasks.find((task: { id: string }) => task.id === "n2"), true);
  const call = remote.requests("scheduledTasks.setEnabled").at(-1);
  assert.deepEqual(call.payload, { id: "n2", enabled: true });
  remote.succeed(call.id, { task: routine("n2", { enabled: true }) });
  assert.equal((await resumed).environmentId, "env-nas");
  assert.deepEqual(useApp.getState().tasks.find((task: { id: string }) => task.id === "n2").enabled, true);
  assert.deepEqual(tasks(), ["local:a", "local:b", "env-nas:n1", "env-nas:n2"]);

  // The same machines again: no second stream.
  syncRemoteTasks([mac, nas]);
  assert.equal(remote.requests("scheduledTasks.subscribe").length, 1);

  // Asleep: its stream stops, its last list stays readable.
  syncRemoteTasks([mac, { ...nas, status: "asleep" }]);
  assert.deepEqual(tasks(), ["local:a", "local:b", "env-nas:n1", "env-nas:n2"]);
  remote.chunk(stream.id, { tasks: [] });
  assert.deepEqual(tasks(), ["local:a", "local:b", "env-nas:n1", "env-nas:n2"], "a cancelled stream changes nothing");

  // Back online: a fresh stream replaces that machine's list.
  syncRemoteTasks([mac, nas]);
  const again = remote.requests("scheduledTasks.subscribe").at(-1);
  assert.notEqual(again.id, stream.id);
  remote.chunk(again.id, { tasks: [routine("n3")] });
  assert.deepEqual(tasks(), ["local:a", "local:b", "env-nas:n3"]);

  // Unpaired: its routines go with it.
  syncRemoteTasks([mac]);
  assert.deepEqual(tasks(), ["local:a", "local:b"]);
});
