import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// "+ Add provider" against T3 Code 0.1.15's instance-based sign-in, through a gateway that answers with
// synthetic sessions: the chosen account is the one started, each interaction (credentials, terminal,
// browser consent) answers in T3's shape, a failed sign-in offers T3's other methods, and a provider T3
// can't sign in to shows the manual steps.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://add-provider.test" }));
for (const key of ["window", "document", "navigator", "localStorage", "HTMLElement", "HTMLInputElement", "Event", "ResizeObserver", "IntersectionObserver", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** `gate`: the reply waits for it, to stand in for a slow request. */
type Reply = { status?: number; body: unknown; gate?: Promise<void> };
const calls: Array<{ path: string; body: Record<string, unknown> | null }> = [];
/** What the gateway answers next, per path. */
let script: Record<string, Reply[]> = {};
/** The sign-in as the gateway last answered it (the app polls it without EventSource). */
let current: unknown = null;
const session = (status: string, step: unknown, extra: Record<string, unknown> = {}) =>
  ({ id: "auth-1", provider: "codex", instanceId: "codex_work", status, step, error: null, methods: [], updatedAt: 1, ...extra });
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input);
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  calls.push({ path, body });
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  const next = script[path]?.shift();
  if (next?.gate) await next.gate;
  if (next) {
    const answer = next.body as { session?: unknown };
    if (answer?.session) current = answer.session;
    return json(next.body, next.status ?? 200);
  }
  if (path.startsWith("/api/t3/features")) return json({ features: {} });
  if (path === "/api/t3/providers/auth/auth-1" && current) return json({ session: current });
  return json({}, 404);
};
const opened: Array<{ href: string; closed: boolean }> = [];
window.open = (() => { const tab = { opener: {}, closed: false, location: { href: "" }, close() { tab.closed = true; } }; opened.push({ get href() { return tab.location.href; }, get closed() { return tab.closed; } }); return tab; }) as never;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "add-provider-test",
    resolveId: (id) => id.endsWith("virtual:add-provider") ? "\0add-provider" : undefined,
    load: (id) => id === "\0add-provider" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { AddProviderButton, signInInstanceFor } from ${JSON.stringify(join(src, "components/AddProviderButton.tsx"))};
      export { resetT3Features } from ${JSON.stringify(join(src, "lib/t3Extensions.ts"))};
      export { useApp } from ${JSON.stringify(join(src, "store.ts"))};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:add-provider", write: false },
});
const directory = await mkdtemp(join(tmpdir(), "add-provider-test-"));
const file = join(directory, "add-provider.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, AddProviderButton, signInInstanceFor, resetT3Features, useApp } = await import(pathToFileURL(file).href);
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true });
});

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const button = (label: string | RegExp) => {
  const found = [...document.querySelectorAll("button")].find((candidate) => typeof label === "string" ? candidate.textContent?.trim() === label || candidate.getAttribute("aria-label") === label : label.test(candidate.textContent ?? ""));
  assert.ok(found, `a button "${label}"`);
  return found as HTMLButtonElement;
};
const input = (label: string) => {
  const found = document.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement | null;
  assert.ok(found, `an input "${label}"`);
  return found;
};
const click = (target: Element) => act(async () => { (target as HTMLElement).click(); await flush(); });
const type = (field: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new window.Event("input", { bubbles: true }));
  await flush();
});
const submit = (field: HTMLInputElement) => act(async () => { field.form!.requestSubmit(); await flush(); });
const bodyOf = (path: string) => [...calls].reverse().find((call) => call.path === path)?.body;
const START = "/api/t3/providers/auth/start";
const RESPOND = "/api/t3/providers/auth/auth-1/respond";

const workCodex = { instanceId: "codex_work", driver: "codex", displayName: "Codex (work)", enabled: true, status: "error", models: [] };
async function openFor(instanceId?: string) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root.render(h(AddProviderButton, instanceId ? { instanceId } : {})); await flush(); });
  await click(button("Add provider"));
  return root;
}

beforeEach(() => {
  calls.length = 0;
  opened.length = 0;
  script = {};
  current = null;
  resetT3Features();
  const ready = { ...workCodex, instanceId: "codex", displayName: "Codex", status: "ready" };
  useApp.setState({ providers: [ready], allProviders: [workCodex, ready] });
  document.body.innerHTML = "";
});

test("the account a card signs in to: one needing sign-in first, then any enabled one, then the driver's default", () => {
  const providers = [
    { instanceId: "codex", driver: "codex", enabled: true, status: "ready" },
    { instanceId: "codex_work", driver: "codex", enabled: true, status: "error" },
    { instanceId: "claude_off", driver: "claudeAgent", enabled: false, status: "disabled" },
  ];
  assert.equal(signInInstanceFor("codex", providers), "codex_work");
  assert.equal(signInInstanceFor("claudeAgent", providers), "claude_off");
  assert.equal(signInInstanceFor("cursor", providers), undefined, "the gateway then uses T3's default instance");
});

test("first-run sign-in targets the configured account even before any account is ready", async () => {
  useApp.setState({ providers: [], allProviders: [workCodex] });
  script[START] = [{ body: { supported: true, session: session("signed-in", { kind: "done", account: null }) } }];
  const root = await openFor();
  try {
    const connect = document.querySelector('[data-provider="codex"] button');
    assert.ok(connect);
    await click(connect);
    assert.deepEqual(bodyOf(START), { provider: "codex", instanceId: "codex_work", local: false });
  } finally { await act(async () => root.unmount()); }
});

test("an account from the picker signs in through credentials, a terminal reply and browser consent", async () => {
  script[START] = [{ body: { supported: true, session: session("waiting", { kind: "credentials", fields: [{ name: "apiKey", label: "OpenAI API key", secret: true }, { name: "org", label: "Organization", secret: false }] }) } }];
  script[RESPOND] = [
    { body: { session: session("waiting", { kind: "terminal", output: "Open https://auth.example.test/x\nPaste code: ", url: "https://auth.example.test/x" }) } },
    { body: { session: session("waiting", { kind: "oauth", authorizationUrl: "https://auth.example.test/approve", pasteCallback: false, consent: true, auto: true }) } },
    { body: { session: session("signed-in", { kind: "done", account: null }) } },
  ];
  const root = await openFor("codex_work");
  try {
    assert.ok(document.querySelector('[data-provider="codex"]'), "one card, for that account");
    assert.match(document.body.textContent!, /Codex \(work\)/);
    await click(button("Connect Codex (work)"));
    assert.deepEqual(bodyOf(START), { provider: "codex", instanceId: "codex_work", local: false });

    const key = input("OpenAI API key");
    assert.equal(key.type, "password");
    assert.equal(input("Organization").type, "text");
    await type(key, "sk-test");
    await type(input("Organization"), "acme");
    await submit(key);
    assert.deepEqual(bodyOf(RESPOND), { values: { apiKey: "sk-test", org: "acme" } });

    assert.match(document.querySelector("[data-auth-step=terminal] pre")!.textContent!, /Paste code:/);
    const reply = input("Reply to the sign-in");
    await type(reply, "1234");
    await submit(reply);
    assert.deepEqual(bodyOf(RESPOND), { value: "1234" });

    assert.ok(document.body.textContent!.includes("Finish on the provider's page. This updates on its own."), "no 'I've signed in' for a step T3 finishes itself");
    assert.ok(![...document.querySelectorAll("button")].some((candidate) => candidate.textContent === "I've signed in"));
    await click(button(/Open the sign-in page/));
    assert.deepEqual(bodyOf(RESPOND), { action: "accept" });
    assert.deepEqual(opened.map((tab) => [tab.href, tab.closed]), [["https://auth.example.test/approve", false]], "the tab is reserved before consent, then loads the page");
    assert.match(document.querySelector('[data-provider="codex"]')!.textContent!, /Connected/);
  } finally { await act(async () => root.unmount()); }
});

test("a pasted one-time code (callbackKind \"code\") is a masked input sent as callbackUrl; the address prompt stays for \"url\" and older T3", async () => {
  const COMPLETE = "/api/t3/providers/auth/auth-1/complete";
  const oauth = (extra: Record<string, unknown>) => ({ kind: "oauth", authorizationUrl: "https://claude.example.test/oauth", pasteCallback: true, consent: false, auto: true, ...extra });
  script[START] = [
    { body: { supported: true, session: session("waiting", oauth({ callbackKind: "code" })) } },
    { body: { supported: true, session: session("waiting", oauth({ callbackKind: "url" })) } },
    { body: { supported: true, session: session("waiting", oauth({})) } },
  ];
  script[COMPLETE] = [{ body: { session: session("verifying", { kind: "progress", message: "Checking the sign-in…" }) } }];
  script["/api/t3/providers/auth/auth-1/cancel"] = Array.from({ length: 3 }, () => ({ body: { session: session("cancelled", null) } }));
  const root = await openFor("codex_work");
  try {
    await click(button("Connect Codex (work)"));
    const code = input("Paste the code");
    assert.equal(code.type, "password");
    assert.equal(code.getAttribute("autocomplete"), "off");
    assert.equal(code.getAttribute("spellcheck"), "false");
    assert.equal(code.placeholder, "Paste the code");
    assert.equal(document.querySelector('input[aria-label="Address the sign-in page ended on"]'), null);
    await type(code, "  abc123#state  ");
    await submit(code);
    assert.deepEqual(bodyOf(COMPLETE), { callbackUrl: "abc123#state" });
    await click(button("Cancel"));

    for (const label of ["url", "omitted"]) {
      await click(button(/Try again|Connect/));
      const address = input("Address the sign-in page ended on");
      assert.equal(address.type, "text", `${label}: the address isn't masked`);
      assert.equal(address.placeholder, "Paste the address you ended on");
      assert.equal(document.querySelector('input[aria-label="Paste the code"]'), null);
      await click(button("Cancel"));
    }
  } finally { await act(async () => root.unmount()); }
});

test("a pasted code never lingers: cleared on submit, a rejected submit shows fixed text, and a new step or cancel starts empty", async () => {
  const COMPLETE = "/api/t3/providers/auth/auth-1/complete";
  const CANCEL = "/api/t3/providers/auth/auth-1/cancel";
  const oauth = (extra: Record<string, unknown>) => ({ kind: "oauth", authorizationUrl: "https://claude.example.test/oauth", pasteCallback: true, consent: false, auto: true, ...extra });
  const poll = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 2200)); await flush(); });
  script[START] = [
    { body: { supported: true, session: session("waiting", oauth({ callbackKind: "code", interactionId: "b1" })) } },
    { body: { supported: true, session: session("waiting", oauth({ callbackKind: "code", interactionId: "b1" })) } },
  ];
  script[COMPLETE] = [{ status: 400, body: { error: "Invalid code Zq81x#st4te" } }];
  script[CANCEL] = [{ body: { session: session("cancelled", null) } }];
  const root = await openFor("codex_work");
  try {
    await click(button("Connect Codex (work)"));
    await type(input("Paste the code"), "Zq81x#st4te");
    // The code field is uncontrolled: what was typed is in the input only, not in the DOM's markup.
    assert.equal(input("Paste the code").value, "Zq81x#st4te");
    assert.doesNotMatch(document.body.innerHTML, /Zq81x|st4te/);
    assert.equal(button("Finish").disabled, false);
    await submit(input("Paste the code"));
    assert.deepEqual(bodyOf(COMPLETE), { callbackUrl: "Zq81x#st4te", interactionId: "b1" }, "the paste names the step it was for");
    assert.equal(document.querySelector("[role=alert]")?.textContent, "That didn't work. Check the code and try again.");
    assert.doesNotMatch(document.body.innerHTML, /Zq81x|st4te/, "neither the code nor the gateway's words about it");
    await poll(); // the sign-in is still waiting at T3: its step comes back, empty
    assert.equal(input("Paste the code").value, "");
    assert.equal(button("Finish").disabled, true);

    // T3 replaces the interaction with one for the same page and kind: a fresh, empty field.
    await type(input("Paste the code"), "Zq81x");
    current = session("waiting", oauth({ callbackKind: "code", interactionId: "b2" }));
    await poll();
    assert.equal(input("Paste the code").value, "");

    // T3 moves on to an address while a code is half typed: the address field starts empty.
    await type(input("Paste the code"), "Zq81x");
    current = session("waiting", oauth({ callbackKind: "url" }));
    await poll();
    const address = input("Address the sign-in page ended on");
    assert.deepEqual([address.type, address.value], ["text", ""]);
    assert.equal(document.querySelector('input[aria-label="Paste the code"]'), null);

    // A new sign-in page (same kind) is a new paste-back too.
    await type(address, "http://localhost:1/cb?code=old");
    current = session("waiting", oauth({ callbackKind: "url", authorizationUrl: "https://claude.example.test/oauth?again=1" }));
    await poll();
    assert.equal(input("Address the sign-in page ended on").value, "");

    // Cancelling drops what was typed; the next sign-in starts empty.
    await type(input("Address the sign-in page ended on"), "http://localhost:1/cb?code=abc");
    await click(button("Cancel"));
    await click(button(/Try again/));
    assert.equal(input("Paste the code").value, "");
  } finally { await act(async () => root.unmount()); }
});

test("a paste for a step T3 has replaced (409) shows the new step at once, empty, with no error", async () => {
  const COMPLETE = "/api/t3/providers/auth/auth-1/complete";
  const oauth = (extra: Record<string, unknown>) => ({ kind: "oauth", authorizationUrl: "https://claude.example.test/oauth", pasteCallback: true, consent: false, auto: true, ...extra });
  script[START] = [{ body: { supported: true, session: session("waiting", oauth({ callbackKind: "code", interactionId: "b1" })) } }];
  script[COMPLETE] = [{ status: 409, body: { error: "The sign-in page changed. Check it and paste again." } }];
  const root = await openFor("codex_work");
  try {
    await click(button("Connect Codex (work)"));
    current = session("waiting", oauth({ callbackKind: "url", interactionId: "u1" })); // the gateway moved on; this page hasn't polled yet
    await type(input("Paste the code"), "Zq81x#st4te");
    await submit(input("Paste the code"));
    assert.deepEqual(bodyOf(COMPLETE), { callbackUrl: "Zq81x#st4te", interactionId: "b1" });
    assert.equal(document.querySelector("[role=alert]"), null);
    assert.equal(input("Address the sign-in page ended on").value, "");
    assert.doesNotMatch(document.body.innerHTML, /Zq81x|st4te/);
  } finally { await act(async () => root.unmount()); }
});

test("a late read after a 409 can't undo a newer finished sign-in", async () => {
  const COMPLETE = "/api/t3/providers/auth/auth-1/complete";
  const GET = "/api/t3/providers/auth/auth-1";
  const oauth = (extra: Record<string, unknown>) => ({ kind: "oauth", authorizationUrl: "https://claude.example.test/oauth", pasteCallback: true, consent: false, auto: true, ...extra });
  script[START] = [{ body: { supported: true, session: session("waiting", oauth({ callbackKind: "code", interactionId: "b1" })) } }];
  const root = await openFor("codex_work");
  try {
    await click(button("Connect Codex (work)"));
    let release: () => void = () => {};
    // The refresh after the 409 is slow, and what it read (a waiting step, even stamped later) is out of date by the time it lands.
    script[GET] = [{ body: { session: session("waiting", oauth({ callbackKind: "url", interactionId: "u1" }), { updatedAt: 99 }) }, gate: new Promise<void>((resolve) => { release = resolve; }) }];
    script[COMPLETE] = [{ status: 409, body: { error: "The sign-in page changed. Check it and paste again." } }];
    await type(input("Paste the code"), "Zq81x#st4te");
    await submit(input("Paste the code"));
    // Meanwhile the live updates finish the sign-in.
    current = session("signed-in", { kind: "done", account: null }, { updatedAt: 3 });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2200)); await flush(); });
    assert.match(document.querySelector('[data-provider="codex"]')!.textContent!, /Connected/);
    await act(async () => { release(); await flush(); });
    assert.match(document.querySelector('[data-provider="codex"]')!.textContent!, /Connected/, "still connected after the late read");
    assert.equal(document.querySelector('input[aria-label="Address the sign-in page ended on"]'), null);
  } finally { await act(async () => root.unmount()); }
});

test("a late failed read after a 409 can't undo a newer finished sign-in either", async () => {
  const COMPLETE = "/api/t3/providers/auth/auth-1/complete";
  const GET = "/api/t3/providers/auth/auth-1";
  const oauth = (extra: Record<string, unknown>) => ({ kind: "oauth", authorizationUrl: "https://claude.example.test/oauth", pasteCallback: true, consent: false, auto: true, ...extra });
  script[START] = [{ body: { supported: true, session: session("waiting", oauth({ callbackKind: "code", interactionId: "b1" })) } }];
  const root = await openFor("codex_work");
  try {
    await click(button("Connect Codex (work)"));
    let release: () => void = () => {};
    script[GET] = [{ status: 503, body: { error: "T3 Code couldn't do that right now." }, gate: new Promise<void>((resolve) => { release = resolve; }) }];
    script[COMPLETE] = [{ status: 409, body: { error: "The sign-in page changed. Check it and paste again." } }];
    await type(input("Paste the code"), "Zq81x#st4te");
    await submit(input("Paste the code"));
    current = session("signed-in", { kind: "done", account: null }, { updatedAt: 3 });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2200)); await flush(); });
    const card = () => document.querySelector('[data-provider="codex"]')!;
    assert.match(card().textContent!, /Connected/);
    await act(async () => { release(); await flush(); });
    assert.match(card().textContent!, /Connected/, "still connected after the late failure");
    assert.equal(card().querySelector("[role=alert]"), null);
    assert.ok(![...card().querySelectorAll("button")].some((candidate) => candidate.textContent === "Try again"));
  } finally { await act(async () => root.unmount()); }
});

test("a late failed read after a 409 can't hide the new step the live updates brought", async () => {
  const COMPLETE = "/api/t3/providers/auth/auth-1/complete";
  const GET = "/api/t3/providers/auth/auth-1";
  const oauth = (extra: Record<string, unknown>) => ({ kind: "oauth", authorizationUrl: "https://claude.example.test/oauth", pasteCallback: true, consent: false, auto: true, ...extra });
  script[START] = [{ body: { supported: true, session: session("waiting", oauth({ callbackKind: "code", interactionId: "b1" })) } }];
  const root = await openFor("codex_work");
  try {
    await click(button("Connect Codex (work)"));
    let release: () => void = () => {};
    script[GET] = [{ status: 503, body: { error: "T3 Code couldn't do that right now." }, gate: new Promise<void>((resolve) => { release = resolve; }) }];
    script[COMPLETE] = [{ status: 409, body: { error: "The sign-in page changed. Check it and paste again." } }];
    await type(input("Paste the code"), "Zq81x#st4te");
    await submit(input("Paste the code"));
    // The live updates bring the replacement step (same session, still waiting).
    current = session("waiting", oauth({ callbackKind: "url", interactionId: "u1" }), { updatedAt: 2 });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2200)); await flush(); });
    assert.equal(input("Address the sign-in page ended on").value, "");
    await act(async () => { release(); await flush(); });
    const card = document.querySelector('[data-provider="codex"]')!;
    assert.ok(card.querySelector('input[aria-label="Address the sign-in page ended on"]'), "the new step stays");
    assert.equal(card.querySelector("[role=alert]"), null);
    assert.ok(![...card.querySelectorAll("button")].some((candidate) => candidate.textContent === "Try again"));
  } finally { await act(async () => root.unmount()); }
});

test("an identical update while a submit is open doesn't hide that submit's failure", async () => {
  const COMPLETE = "/api/t3/providers/auth/auth-1/complete";
  const oauth = (extra: Record<string, unknown>) => ({ kind: "oauth", authorizationUrl: "https://claude.example.test/oauth", pasteCallback: true, consent: false, auto: true, ...extra });
  script[START] = [{ body: { supported: true, session: session("waiting", oauth({ callbackKind: "code", interactionId: "b1" })) } }];
  const root = await openFor("codex_work");
  try {
    await click(button("Connect Codex (work)"));
    let release: () => void = () => {};
    script[COMPLETE] = [{ status: 400, body: { error: "Invalid code" }, gate: new Promise<void>((resolve) => { release = resolve; }) }];
    await type(input("Paste the code"), "Zq81x#st4te");
    await submit(input("Paste the code"));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2200)); await flush(); }); // a poll repeats the same step
    await act(async () => { release(); await flush(); });
    assert.equal(document.querySelector("[role=alert]")?.textContent, "That didn't work. Check the code and try again.");
  } finally { await act(async () => root.unmount()); }
});

test("a failed sign-in offers T3's other methods, and a provider T3 can't sign in to shows the manual steps", async () => {
  const methods = [{ id: "chatgpt", name: "ChatGPT", type: "agent" }, { id: "apiKey", name: "API key", type: "credentials" }];
  script[START] = [
    { body: { supported: true, session: session("failed", { kind: "error", message: "Sign-in expired. Start again." }, { error: "Sign-in expired. Start again.", methods }) } },
    { body: { supported: false, reason: "provider", message: "This provider does not support sign-in in T3 Code.", fallback: { provider: "codex", install: "npm install -g @openai/codex", signIn: "codex login", note: "Run these on the machine T3 Code runs on, then restart T3 Code." } } },
  ];
  const root = await openFor("codex_work");
  await click(button("Connect Codex (work)"));
  assert.match(document.body.textContent!, /Sign-in expired/);
  await click(button("Sign in with API key"));
  assert.deepEqual(bodyOf(START), { provider: "codex", instanceId: "codex_work", methodId: "apiKey", local: false });
  const fallback = document.querySelector("[data-fallback=cli]")!;
  assert.match(fallback.textContent!, /T3 Code can't sign in to this provider from here/);
  assert.match(fallback.textContent!, /codex login/);
  await act(async () => root.unmount());
});

test("ProviderAccountList merges dynamic T3 providers, isolates acpRegistry instances, and auto-expands when other accounts are ready", async () => {
  const devin = { instanceId: "acpRegistry_devin", driver: "acpRegistry", displayName: "Devin", enabled: true, status: "ready", models: [{ slug: "devin-1", name: "Devin" }] };
  const otherAcp = { instanceId: "acpRegistry_other", driver: "acpRegistry", displayName: "Other ACP", enabled: true, status: "unavailable", models: [] };
  const fx = { instanceId: "fx", driver: "fx", displayName: "Fx", enabled: true, status: "ready", models: [{ slug: "fx-1", name: "Fx 1" }] };
  const muse = { instanceId: "muse", driver: "muse", displayName: "Muse", enabled: true, status: "unavailable", models: [] };
  useApp.setState({ providers: [devin, fx], allProviders: [devin, otherAcp, fx, muse] });
  script[START] = [{ body: { supported: true, session: session("signed-in", { kind: "done", account: null }, { provider: "acpRegistry", instanceId: "acpRegistry_other" }) } }];

  const root = await openFor();
  try {
    const toggle = button(/Other accounts/);
    assert.equal(toggle.getAttribute("aria-expanded"), "true", "auto-expands when otherReadyCount > 0");
    assert.match(toggle.textContent!, /2 connected/, "counts ready Devin and Fx in otherReadyCount");

    const devinCard = document.querySelector('[data-provider="acpRegistry"][data-instance-id="acpRegistry_devin"]')!;
    const otherAcpCard = document.querySelector('[data-provider="acpRegistry"][data-instance-id="acpRegistry_other"]')!;
    const fxCard = document.querySelector('[data-provider="fx"]')!;
    const museCard = document.querySelector('[data-provider="muse"]')!;
    assert.ok(devinCard && otherAcpCard && fxCard && museCard, "renders dynamic acpRegistry, fx, and muse rows");
    assert.match(devinCard.textContent!, /Devin/);
    assert.match(devinCard.textContent!, /Connected/);
    assert.match(fxCard.textContent!, /Fx/);
    assert.match(fxCard.textContent!, /Connected/);
    assert.match(museCard.textContent!, /Muse/);
    assert.doesNotMatch(museCard.textContent!, /Connected/);

    // Per-instance isolation: ready acpRegistry_devin must NOT mark acpRegistry_other as connected.
    assert.doesNotMatch(otherAcpCard.textContent!, /Connected/);
    const connectOther = otherAcpCard.querySelector("button")!;
    assert.ok(connectOther);
    await click(connectOther);
    assert.deepEqual(bodyOf(START), { provider: "acpRegistry", instanceId: "acpRegistry_other", local: false });
  } finally { await act(async () => root.unmount()); }
});
