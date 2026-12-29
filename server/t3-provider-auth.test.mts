// Provider sign-in against T3 Code 0.1.15's instance-based contract, with synthetic T3 replies
// (scripts/fixture-t3-provider-auth.mts): start, waiting interactions, replies, completion, cancellation,
// isolation between flows and accounts, safe failures, and the routes the app calls.
import assert from "node:assert/strict";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import {
  cleanTerminalOutput, createProviderAuthSessions, createT3ExtendedRpc, providerSetupErrorDetail, readT3AuthState, safeAuthMessage,
  type ProviderAuthSession, type T3Call,
} from "./t3-extended-rpc.mts";
import { createT3ExtensionRoutes } from "./routes/t3-extensions.mts";
import { createFakeT3ProviderAuth, setupError } from "../scripts/fixture-t3-provider-auth.mts";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const SECRET = "sk-proj-0123456789abcdefghijklmnopqrstuvwxyz";

function setup(options: Parameters<typeof createFakeT3ProviderAuth>[0] = {}) {
  const fake = createFakeT3ProviderAuth(options);
  const rpc = createT3ExtendedRpc({ call: fake.call, stream: fake.stream });
  const auth = createProviderAuthSessions({ rpc });
  return { fake, rpc, auth };
}
const lastSent = (fake: ReturnType<typeof createFakeT3ProviderAuth>, tag: string) => [...fake.sent].reverse().find(([sentTag]) => sentTag === tag)?.[1];

test("T3 0.1.15 has no provider.install.list: sign-in still works, and starts on the chosen account", async () => {
  const { fake, rpc, auth } = setup({ methods: { codex_work: [{ id: "chatgpt", name: "ChatGPT", description: null, type: "agent" }, { id: "apiKey", name: "API key", description: null, type: "credentials" }] } });
  const features = await rpc.features({ probe: true });
  assert.equal(features.providerInstall, "unsupported");
  assert.notEqual(features.providerAuth, "unsupported", "a missing install list says nothing about sign-in");

  const session = await auth.start({ provider: "codex", instanceId: "codex_work", methodId: "apiKey", callbackMode: "client" });
  assert.deepEqual(lastSent(fake, "provider.auth.start"), { instanceId: "codex_work", provider: "codex", methodId: "apiKey", callbackMode: "client" });
  assert.equal(session.instanceId, "codex_work");
  assert.equal(session.provider, "codex");
  assert.equal(session.step?.kind, "progress", "phase starting reads as pending");
  assert.deepEqual(session.methods.map((method) => method.id), ["chatgpt", "apiKey"]);
  assert.deepEqual(lastSent(fake, "provider.auth.subscribe"), { instanceId: "codex_work" });
  assert.equal(rpc.cache.get("providerAuth"), "supported");
});

test("a credentials interaction: the values go to T3 as a ProviderAuthResponse, never back to the app", async () => {
  const { fake, auth } = setup();
  const session = await auth.start({ provider: "opencode", instanceId: "opencode" });
  const heard: string[] = [];
  auth.listen(session.id, (next) => heard.push(next.status));
  fake.interact("opencode", { type: "credentials", id: "creds-1", fields: [{ name: "apiKey", label: "API key", secret: true }, { name: "org", label: "Organization", secret: false }] });
  assert.equal(auth.get(session.id)?.status, "waiting");
  assert.deepEqual(auth.get(session.id)?.step, { kind: "credentials", fields: [{ name: "apiKey", label: "API key", secret: true }, { name: "org", label: "Organization", secret: false }] });

  await assert.rejects(auth.respond(session.id, { values: { apiKey: "  " } }), /Fill in/);
  const done = await auth.respond(session.id, { values: { apiKey: SECRET, org: "acme", ignored: "x" } });
  assert.deepEqual(lastSent(fake, "provider.auth.respond"), {
    instanceId: "opencode", flowId: "flow-1", interactionId: "creds-1", response: { type: "credentials", values: { apiKey: SECRET, org: "acme" } },
  });
  assert.equal(done.status, "signed-in");
  assert.deepEqual(heard, ["waiting", "verifying", "verifying", "signed-in"], "sent, then T3 checking, then done");
  assert.doesNotMatch(JSON.stringify(auth.get(session.id)), new RegExp(SECRET));
  await tick();
  assert.equal(fake.cancelledStreams, 1, "a finished sign-in stops T3's subscription");
});

test("a browser interaction: consent, then the pasted callback, then T3's stream completes it", async () => {
  const { fake, auth } = setup();
  const session = await auth.start({ provider: "claudeAgent", instanceId: "claudeAgent" });
  fake.interact("claudeAgent", { type: "browser", id: "browser-1", url: "https://claude.example.test/oauth?state=s", requiresConsent: true, acceptsCallback: true });
  assert.deepEqual(auth.get(session.id)?.step, { kind: "oauth", authorizationUrl: "https://claude.example.test/oauth?state=s", pasteCallback: true, interactionId: "browser-1", consent: true, auto: true });

  await assert.rejects(auth.respond(session.id, "a pasted value"), /continues on the provider's page/);
  const accepted = await auth.respond(session.id, { action: "accept" });
  assert.equal(accepted.status, "waiting", "consent doesn't end the step");
  assert.deepEqual(lastSent(fake, "provider.auth.respond")?.response, { type: "browser", action: "accept" });

  await assert.rejects(auth.complete(session.id), /Paste the address/);
  const verifying = await auth.complete(session.id, "http://localhost:54545/callback?code=one-time");
  assert.deepEqual(lastSent(fake, "provider.auth.complete"), { instanceId: "claudeAgent", flowId: "flow-1", callbackUrl: "http://localhost:54545/callback?code=one-time" });
  assert.equal(verifying.status, "verifying");
  fake.succeed("claudeAgent", "me@example.test");
  assert.deepEqual([auth.get(session.id)?.status, auth.get(session.id)?.step], ["signed-in", { kind: "done", account: "me@example.test" }]);
});

test("T3 0.1.17 callbackKind \"code\": the step asks for a code, and the pasted code goes to T3 as callbackUrl, never back", async () => {
  const CODE = "oneTimeCode0123456789abcdefghijklmnop#state-xyz";
  const { fake, auth } = setup();
  const session = await auth.start({ provider: "claudeAgent", instanceId: "claudeAgent", callbackMode: "client" });
  fake.interact("claudeAgent", { type: "browser", id: "browser-1", url: "https://claude.example.test/oauth?state=s", requiresConsent: false, acceptsCallback: true, callbackKind: "code" });
  assert.deepEqual(auth.get(session.id)?.step, { kind: "oauth", authorizationUrl: "https://claude.example.test/oauth?state=s", pasteCallback: true, callbackKind: "code", interactionId: "browser-1", consent: false, auto: true });

  await assert.rejects(auth.complete(session.id), (error: Error) => error.message === "Paste the code from the sign-in page.");
  await assert.rejects(auth.complete(session.id, "   "), (error: Error) => error.message === "Paste the code from the sign-in page.");
  await assert.rejects(auth.complete(session.id, "x".repeat(16_385)), (error: Error) => error.message === "Paste the code from the sign-in page.");
  assert.equal(fake.sent.filter(([tag]) => tag === "provider.auth.complete").length, 0, "nothing reaches T3 without a code");

  const verifying = await auth.complete(session.id, `  ${CODE}  `);
  assert.deepEqual(lastSent(fake, "provider.auth.complete"), { instanceId: "claudeAgent", flowId: "flow-1", callbackUrl: CODE });
  assert.equal(verifying.status, "verifying");
  assert.doesNotMatch(JSON.stringify(verifying), /oneTimeCode/);
  fake.succeed("claudeAgent", "me@example.test");
  assert.equal(auth.get(session.id)?.status, "signed-in");
  assert.doesNotMatch(JSON.stringify(auth.get(session.id)), /oneTimeCode/);
});

const CODE_REJECTED = "T3 Code didn't accept that. Check it and try again.";
const codeStep = (id: string) => ({ type: "browser" as const, id, url: "https://claude.example.test/oauth", requiresConsent: false, acceptsCallback: true, callbackKind: "code" as const });
/** A fake T3 whose `provider.auth.complete` does what the test says instead. */
function setupComplete(onComplete: (fake: ReturnType<typeof createFakeT3ProviderAuth>, callbackUrl: string) => unknown) {
  const fake = createFakeT3ProviderAuth();
  const rpc = createT3ExtendedRpc({
    call: async (tag, payload) => tag === "provider.auth.complete" ? onComplete(fake, (payload as { callbackUrl: string }).callbackUrl) : fake.call(tag, payload),
    stream: fake.stream,
  });
  return { fake, auth: createProviderAuthSessions({ rpc }) };
}

test("callbackKind \"code\": a thrown rejection shows fixed text, whether or not T3's words repeat the code", async () => {
  const { fake, auth } = setupComplete((_fake, code) => { throw setupError("claudeAgent", "complete", `Invalid code ${code.slice(0, 7)}`); });
  for (const [interaction, code] of [["b1", "oneTimeCode0123456789abcdefghijklmnop#state-xyz"], ["b2", "Zq81x#st4te"]]) {
    const session = await auth.start({ provider: "claudeAgent", instanceId: "claudeAgent" });
    fake.interact("claudeAgent", codeStep(interaction));
    const rejected = await auth.complete(session.id, code);
    assert.deepEqual([rejected.status, rejected.error], ["failed", CODE_REJECTED]);
    assert.doesNotMatch(JSON.stringify(rejected), /oneTime|Zq81x|st4te|Invalid/);
  }
  // A URL paste on a flow that never took a code keeps T3's (link-scrubbed) detail, as before.
  const url = await auth.start({ provider: "claudeAgent", instanceId: "claudeWork" });
  fake.interact("claudeWork", { ...codeStep("u1"), callbackKind: "url" });
  assert.equal((await auth.complete(url.id, "http://localhost:1/cb?code=abc")).error, "Invalid code http://");
});

test("callbackKind \"code\": a failed state returned by complete, or streamed later, shows fixed text", async () => {
  const returned = setupComplete((fake) => ({ ...fake.state("claudeAgent"), phase: "failed", interaction: null, message: "Invalid code Zq81x#st4te" }));
  const direct = await returned.auth.start({ provider: "claudeAgent", instanceId: "claudeAgent" });
  returned.fake.interact("claudeAgent", codeStep("b1"));
  const failed = await returned.auth.complete(direct.id, "Zq81x#st4te");
  assert.deepEqual([failed.status, failed.error, failed.step], ["failed", CODE_REJECTED, { kind: "error", message: CODE_REJECTED }]);
  assert.doesNotMatch(JSON.stringify(failed), /Zq81x|st4te/);

  const { fake, auth } = setupComplete((fake) => fake.publish("claudeAgent", { phase: "verifying", interaction: null, message: "Checking Zq81x#st4te" }));
  const streamed = await auth.start({ provider: "claudeAgent", instanceId: "claudeAgent" });
  fake.interact("claudeAgent", codeStep("b2"));
  const verifying = await auth.complete(streamed.id, "Zq81x#st4te");
  assert.deepEqual([verifying.status, verifying.step], ["verifying", { kind: "progress", message: "Checking the sign-in…" }]);
  fake.fail("claudeAgent", "Token exchange failed for Zq81x#st4te");
  assert.deepEqual([auth.get(streamed.id)?.status, auth.get(streamed.id)?.error], ["failed", CODE_REJECTED]);
  assert.doesNotMatch(JSON.stringify(auth.get(streamed.id)), /Zq81x|st4te/);
});

test("callbackKind \"code\": once a code is sent, the flow keeps fixed text even after T3 asks for something else", async () => {
  const { fake, auth } = setup();
  const session = await auth.start({ provider: "claudeAgent", instanceId: "claudeAgent" });
  fake.interact("claudeAgent", codeStep("b1"));
  assert.equal((await auth.complete(session.id, "Zq81x#st4te")).status, "verifying");
  fake.interact("claudeAgent", { type: "credentials", id: "c1", fields: [{ name: "apiKey", label: "API key", secret: true }] });
  assert.equal(auth.get(session.id)?.step?.kind, "credentials", "the next interaction still shows");
  fake.interact("claudeAgent", { ...codeStep("u1"), callbackKind: "url" });
  fake.fail("claudeAgent", "Token exchange failed for Zq81x#st4te");
  assert.equal(auth.get(session.id)?.error, CODE_REJECTED);
  assert.doesNotMatch(JSON.stringify(auth.get(session.id)), /Zq81x|st4te/);

  // A flow that never took a code keeps T3's words.
  const other = await auth.start({ provider: "codex", instanceId: "codex" });
  fake.fail("codex", "Your plan doesn't include Codex.");
  assert.equal(auth.get(other.id)?.error, "Your plan doesn't include Codex.");
});

test("callbackKind \"code\": later address completions and consent rejections in that flow show fixed text too", async () => {
  const completions = new Map<string, number>();
  const fake = createFakeT3ProviderAuth();
  const rpc = createT3ExtendedRpc({
    call: async (tag, payload) => {
      const instanceId = (payload as { instanceId: string }).instanceId;
      if (tag === "provider.auth.complete") {
        completions.set(instanceId, (completions.get(instanceId) ?? 0) + 1);
        if (completions.get(instanceId)! > 1) throw setupError(instanceId, "complete", "Code Zq81x#st4te was already used");
      }
      if (tag === "provider.auth.respond") throw setupError("claudeAgent", "respond", "Consent refused for Zq81x#st4te");
      return fake.call(tag, payload);
    },
    stream: fake.stream,
  });
  const auth = createProviderAuthSessions({ rpc });
  const viaUrl = await auth.start({ provider: "claudeAgent", instanceId: "claudeAgent" });
  fake.interact("claudeAgent", codeStep("b1"));
  assert.equal((await auth.complete(viaUrl.id, "Zq81x#st4te")).status, "verifying");
  fake.interact("claudeAgent", { ...codeStep("u1"), callbackKind: "url" });
  const urlFailed = await auth.complete(viaUrl.id, "http://localhost:1/cb?code=new");
  assert.deepEqual([urlFailed.status, urlFailed.error], ["failed", CODE_REJECTED]);
  assert.doesNotMatch(JSON.stringify(urlFailed), /Zq81x|st4te/);

  const viaConsent = await auth.start({ provider: "claudeAgent", instanceId: "claudeWork" });
  fake.interact("claudeWork", codeStep("b2"));
  assert.equal((await auth.complete(viaConsent.id, "Zq81x#st4te")).status, "verifying");
  fake.interact("claudeWork", { type: "browser", id: "b3", url: "https://claude.example.test/again", requiresConsent: true });
  const consentFailed = await auth.respond(viaConsent.id, { action: "accept" });
  assert.deepEqual([consentFailed.status, consentFailed.error], ["failed", CODE_REJECTED]);
  assert.doesNotMatch(JSON.stringify(consentFailed), /Zq81x|st4te/);

  // Consent on a flow that never took a code keeps T3's words.
  const plain = await auth.start({ provider: "codex", instanceId: "codex" });
  fake.interact("codex", { type: "browser", id: "b4", url: "https://auth.example.test/go", requiresConsent: true });
  assert.equal((await auth.respond(plain.id, { action: "accept" })).error, "Consent refused for Zq81x#st4te");
});

test("callbackKind \"code\": a new session re-attached to the same T3 flow keeps the fixed text", async () => {
  const { fake, auth } = setup();
  const first = await auth.start({ provider: "claudeAgent", instanceId: "claudeAgent" });
  fake.interact("claudeAgent", codeStep("b1"));
  assert.equal((await auth.complete(first.id, "Zq81x#st4te")).status, "verifying");
  // T3 keeps one live flow per account: starting again hands back flow-1 to a fresh session here.
  const second = await auth.start({ provider: "claudeAgent", instanceId: "claudeAgent" });
  assert.notEqual(second.id, first.id);
  assert.equal(lastSent(fake, "provider.auth.subscribe")?.instanceId, "claudeAgent");
  fake.fail("claudeAgent", "Token exchange failed for Zq81x#st4te");
  assert.deepEqual([auth.get(second.id)?.status, auth.get(second.id)?.error], ["failed", CODE_REJECTED]);
  assert.doesNotMatch(JSON.stringify(auth.get(second.id)), /Zq81x|st4te/);
  // The next flow on the account (T3 gives it a new id, flow-2) shows T3's words again.
  const third = await auth.start({ provider: "claudeAgent", instanceId: "claudeAgent" });
  assert.equal(lastSent(fake, "provider.auth.subscribe")?.instanceId, "claudeAgent");
  assert.equal(fake.state("claudeAgent").flowId, "flow-2");
  fake.fail("claudeAgent", "Your plan doesn't include Claude Code.");
  assert.equal(auth.get(third.id)?.error, "Your plan doesn't include Claude Code.");
});

test("callbackKind \"code\": a terminal failure that lands while start() re-attaches is replayed with fixed text", async () => {
  const fake = createFakeT3ProviderAuth();
  let race = false;
  const rpc = createT3ExtendedRpc({
    call: async (tag, payload) => {
      const reply = await fake.call(tag, payload);
      // T3 hands back the live flow-1, then fails it before that reply reaches Threebot.
      if (tag === "provider.auth.start" && race) fake.fail("claudeAgent", "Token exchange failed for Zq81x#st4te");
      return reply;
    },
    stream: fake.stream,
  });
  const auth = createProviderAuthSessions({ rpc });
  const first = await auth.start({ provider: "claudeAgent", instanceId: "claudeAgent" });
  fake.interact("claudeAgent", codeStep("b1"));
  assert.equal((await auth.complete(first.id, "Zq81x#st4te")).status, "verifying");
  race = true;
  const second = await auth.start({ provider: "claudeAgent", instanceId: "claudeAgent" });
  race = false;
  assert.equal(auth.get(first.id)?.error, CODE_REJECTED, "the old session saw the failure first");
  await tick(); // the new subscription opens with the failed state
  assert.deepEqual([auth.get(second.id)?.status, auth.get(second.id)?.error], ["failed", CODE_REJECTED]);
  assert.doesNotMatch(JSON.stringify([auth.get(first.id), auth.get(second.id)]), /Zq81x|st4te/);
});

test("a paste for a browser step T3 has since replaced never reaches T3", async (t) => {
  const { fake, rpc, auth } = setup();
  const session = await auth.start({ provider: "claudeAgent", instanceId: "claudeAgent" });
  fake.interact("claudeAgent", codeStep("b1"));
  fake.interact("claudeAgent", { ...codeStep("u1"), callbackKind: "url" }); // before the app's poll
  await assert.rejects(auth.complete(session.id, "Zq81x#st4te", "b1"), (error: Error & { status?: number }) =>
    error.status === 409 && error.message === "The sign-in page changed. Check it and paste again.");
  assert.equal(fake.sent.filter(([tag]) => tag === "provider.auth.complete").length, 0, "nothing reaches T3");
  const still = auth.get(session.id)!;
  assert.deepEqual([still.status, (still.step as { interactionId?: string }).interactionId, still.error], ["waiting", "u1", null], "the session waits on the new step");
  assert.doesNotMatch(JSON.stringify(still), /Zq81x|st4te/);

  // Over the route: the same 409, with fixed words; a paste for the current step goes through.
  const routes = createT3ExtensionRoutes({ rpc, auth, send, readBody, requireJson: () => {} });
  const base = await serve(t, routes.handle);
  const stale = await post(base, `/api/t3/providers/auth/${session.id}/complete`, { callbackUrl: "Zq81x#st4te", interactionId: "b1" });
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: "The sign-in page changed. Check it and paste again." });
  assert.equal(fake.sent.filter(([tag]) => tag === "provider.auth.complete").length, 0);
  const current = await (await post(base, `/api/t3/providers/auth/${session.id}/complete`, { callbackUrl: "http://localhost:1/cb?code=x", interactionId: "u1" })).json();
  assert.equal(current.session.status, "verifying");
  assert.deepEqual(lastSent(fake, "provider.auth.complete"), { instanceId: "claudeAgent", flowId: "flow-1", callbackUrl: "http://localhost:1/cb?code=x" });
});

test("a replacement browser interaction with the same page and kind is a new step", async () => {
  const { fake, auth } = setup();
  const session = await auth.start({ provider: "claudeAgent", instanceId: "claudeAgent" });
  fake.interact("claudeAgent", codeStep("b1"));
  const heard: Array<string | undefined> = [];
  auth.listen(session.id, (next) => heard.push((next.step as { interactionId?: string } | null)?.interactionId));
  fake.interact("claudeAgent", codeStep("b1"));
  assert.deepEqual(heard, [], "T3 repeating the same interaction is no change");
  fake.interact("claudeAgent", codeStep("b2"));
  assert.deepEqual(heard, ["b2"]);
  assert.equal((auth.get(session.id)?.step as { interactionId?: string }).interactionId, "b2");
});

test("callbackKind: \"url\" and no callbackKind keep the address prompt; an unknown kind takes no paste at all", async () => {
  const { fake, auth } = setup();
  const url = await auth.start({ provider: "claudeAgent", instanceId: "claudeAgent" });
  fake.interact("claudeAgent", { ...codeStep("u"), callbackKind: "url" });
  assert.equal((auth.get(url.id)?.step as { callbackKind?: string }).callbackKind, "url");
  await assert.rejects(auth.complete(url.id), (error: Error) => error.message === "Paste the address the sign-in page ended on.");
  fake.interact("claudeAgent", { type: "browser", id: "o", url: "https://claude.example.test/oauth", requiresConsent: false, acceptsCallback: true });
  const step = auth.get(url.id)?.step;
  assert.deepEqual(step, { kind: "oauth", authorizationUrl: "https://claude.example.test/oauth", pasteCallback: true, interactionId: "o", consent: false, auto: true });
  assert.equal(Object.hasOwn(step!, "callbackKind"), false, "no callbackKind key for an older T3");
  await assert.rejects(auth.complete(url.id), (error: Error) => error.message === "Paste the address the sign-in page ended on.");

  // A future kind could be any credential: no paste field, and nothing goes to T3's complete.
  fake.publish("claudeAgent", { interaction: { type: "browser", id: "f", url: "https://claude.example.test/oauth", requiresConsent: false, acceptsCallback: true, callbackKind: "pigeon" } as never });
  assert.deepEqual(auth.get(url.id)?.step, { kind: "oauth", authorizationUrl: "https://claude.example.test/oauth", pasteCallback: false, interactionId: "f", consent: false, auto: true });
  await assert.rejects(auth.complete(url.id, "whatever"), (error: Error & { status?: number }) => error.status === 409 && /finishes on its own/.test(error.message));
  assert.equal(fake.sent.filter(([tag]) => tag === "provider.auth.complete").length, 0);
  const state = readT3AuthState({ instanceId: "c", phase: "waiting", flowId: "f", interaction: { type: "browser", id: "i", url: "https://x.example.test/", requiresConsent: false, acceptsCallback: true, callbackKind: "pigeon" } });
  assert.equal(state?.interaction?.acceptsCallback, false);
});

test("device codes and links T3 finishes by itself take no completion; terminal lines go to T3 with Enter", async () => {
  const { fake, auth } = setup();
  const device = await auth.start({ provider: "codex", instanceId: "codex" });
  fake.interact("codex", { type: "deviceCode", id: "device-1", url: "https://auth.example.test/device", userCode: "ABCD-EFGH" });
  assert.deepEqual(auth.get(device.id)?.step, { kind: "device-code", userCode: "ABCD-EFGH", verificationUri: "https://auth.example.test/device", expiresAt: "2030-01-01T00:00:00.000Z", auto: true });
  await assert.rejects(auth.complete(device.id, "http://localhost/cb"), /finishes on its own/);
  fake.interact("codex", { type: "browser", id: "browser-2", url: "https://auth.example.test/go", requiresConsent: false });
  assert.equal((auth.get(device.id)?.step as { pasteCallback?: boolean }).pasteCallback, false);
  // A waiting state with only `authorizationUrl` names no interaction: T3 would refuse `interactionId: ""`.
  fake.publish("codex", { interaction: null });
  assert.equal(auth.get(device.id)?.step?.kind, "oauth");
  const sentBefore = fake.sent.length;
  await assert.rejects(auth.respond(device.id, { action: "accept" }), /continues on the provider's page/);
  assert.equal(fake.sent.length, sentBefore, "nothing reaches T3");
  fake.succeed("codex");
  assert.equal(auth.get(device.id)?.status, "signed-in");

  const terminal = await auth.start({ provider: "cursor", instanceId: "cursor" });
  fake.interact("cursor", { type: "terminal", id: "terminal", output: "\u001b[1mSign in\u001b[0m at https://cursor.example.test/login?c=1\r\nPaste code: ", outputOffset: 60 });
  assert.deepEqual(auth.get(terminal.id)?.step, { kind: "terminal", output: "Sign in at https://cursor.example.test/login?c=1\nPaste code: ", url: "https://cursor.example.test/login?c=1" });
  const after = await auth.respond(terminal.id, "123456");
  assert.deepEqual(lastSent(fake, "provider.auth.respond")?.response, { type: "terminal", data: "123456\r" });
  assert.equal(after.status, "waiting");
  assert.match((after.step as { output: string }).output, /Paste code: 123456\n$/);
  assert.equal((await auth.respond(terminal.id, "")).status, "waiting", "a bare Enter is a reply too");
});

test("cancellation from Threebot goes to T3's flow; a cancellation at T3 ends the session here", async () => {
  const { fake, auth } = setup();
  const first = await auth.start({ provider: "codex", instanceId: "codex" });
  fake.interact("codex", { type: "deviceCode", id: "d", url: "https://auth.example.test/d", userCode: "X" });
  assert.equal((await auth.cancel(first.id)).status, "cancelled");
  assert.deepEqual(lastSent(fake, "provider.auth.cancel"), { instanceId: "codex", flowId: "flow-1" });

  const second = await auth.start({ provider: "codex", instanceId: "codex" });
  assert.notEqual(auth.get(second.id)?.status, "cancelled");
  fake.publish("codex", { phase: "cancelled", interaction: null, message: "Sign-in cancelled." });
  assert.equal(auth.get(second.id)?.status, "cancelled");
  await assert.rejects(auth.respond(second.id, "x"), /isn't waiting/);
});

test("state stays isolated: another flow on the instance, another account, and a restarted sign-in", async () => {
  const { fake, auth } = setup();
  const codex = await auth.start({ provider: "codex", instanceId: "codex_personal" });
  const claude = await auth.start({ provider: "claudeAgent", instanceId: "claudeAgent" });
  fake.interact("claudeAgent", { type: "credentials", id: "c", fields: [{ name: "apiKey", label: "Key", secret: true }] });
  assert.equal(auth.get(claude.id)?.status, "waiting");
  assert.equal(auth.get(codex.id)?.step?.kind, "progress", "the other account's interaction never reaches this session");

  const before = auth.get(codex.id);
  fake.otherFlow("codex_personal");
  assert.equal(auth.get(codex.id), before, "a state for someone else's flow is dropped");

  // A new sign-in for the same account replaces the open one here; T3 keeps its single flow.
  fake.publish("codex_personal", { flowId: "flow-1", phase: "waiting", interaction: { type: "deviceCode", id: "d", url: "https://auth.example.test/d", userCode: "Q" } });
  const again = await auth.start({ provider: "codex", instanceId: "codex_personal" });
  assert.equal(auth.get(codex.id)?.status, "cancelled");
  assert.equal(again.step?.kind, "device-code");
  assert.equal(fake.sent.filter(([tag]) => tag === "provider.auth.cancel").length, 0, "replacing here doesn't cancel at T3");
  assert.equal(auth.get(claude.id)?.status, "waiting", "the other account is untouched");
});

test("failures stay safe: no links, codes or keys reach the app, and a provider without sign-in asks for manual setup", async () => {
  const { fake, auth } = setup({
    noSignIn: ["antigravity"],
    onRespond: (instanceId) => { throw setupError(instanceId, "respond", `Key ${SECRET} was rejected`); },
  });
  const session = await auth.start({ provider: "codex", instanceId: "codex" });
  fake.fail("codex", `Token exchange failed for https://auth.example.test/cb?code=${SECRET}`);
  const failed = auth.get(session.id)!;
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "Token exchange failed for [link]");

  const keyed = await auth.start({ provider: "opencode", instanceId: "opencode" });
  fake.interact("opencode", { type: "credentials", id: "c", fields: [{ name: "apiKey", label: "Key", secret: true }] });
  const rejected = await auth.respond(keyed.id, { values: { apiKey: SECRET } });
  assert.equal(rejected.error, "T3 Code didn't accept that. Check it and try again.");
  assert.doesNotMatch(JSON.stringify(rejected), new RegExp(SECRET));

  await assert.rejects(auth.start({ provider: "antigravity", instanceId: "antigravity" }), (error: Error & { status?: number; manualSetup?: boolean }) =>
    error.status === 409 && error.manualSetup === true && error.message === "This provider does not support sign-in in T3 Code.");
  await assert.rejects(auth.start({ provider: "codex", instanceId: "../etc" }), /Choose a provider account/);
  await assert.rejects(auth.start({ provider: "codex", instanceId: "codex2", methodId: "nope" }), (error: Error & { manualSetup?: boolean }) => error.manualSetup === false);

  assert.equal(safeAuthMessage(`bad\u0000 ${"a".repeat(40)} http://x.test/y`), "bad [hidden] [link]");
  assert.equal(providerSetupErrorDetail(setupError("codex", "start", "Provider setup is already in progress.")), "Provider setup is already in progress.");
  assert.equal(providerSetupErrorDetail(new Error("socket closed")), null);
  assert.equal(cleanTerminalOutput("a\u001b]0;title\u0007b\u001b[2Kc\rd"), "abc\nd");
});

test("losing T3's subscription ends a current sign-in instead of leaving it waiting", async () => {
  const fake = createFakeT3ProviderAuth();
  let drop: (error: Error) => void = () => {};
  const rpc = createT3ExtendedRpc({
    call: fake.call,
    stream: async () => ({ done: new Promise((_resolve, reject) => { drop = reject; }), cancel() {} }),
  });
  const auth = createProviderAuthSessions({ rpc });
  const session = await auth.start({ provider: "codex", instanceId: "codex" });
  drop(new Error("socket closed 1006"));
  await tick();
  assert.deepEqual([auth.get(session.id)?.status, auth.get(session.id)?.error], ["failed", "Lost contact with T3 Code. Start again."]);
});

test("T3's state is checked: unsafe links, unknown methods and foreign shapes are dropped", () => {
  const state = readT3AuthState({
    instanceId: "codex", phase: "waiting", flowId: "f", authorizationUrl: "javascript:alert(1)", expiresAt: null, message: null,
    methods: [{ id: "a", name: "A", description: null, type: "agent" }, { id: "b", name: "B", description: null, type: "telepathy" }],
    interaction: { type: "browser", id: "i", url: "javascript:alert(1)", requiresConsent: false },
  });
  assert.equal(state?.interaction, null);
  assert.equal(state?.step?.kind, "progress");
  assert.deepEqual(state?.methods.map((method) => method.id), ["a"]);
  assert.equal(readT3AuthState({ sessionId: "t3-1", step: { kind: "done" } }), null, "the older shape isn't mistaken for a state");
  assert.equal(readT3AuthState({ instanceId: "codex", phase: "exploded", flowId: "f" }), null);
});

// ---------- routes over a real socket ----------

async function serve(t: TestContext, handle: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    try { if (!(await handle(req, res, url))) { res.writeHead(404); res.end(); } }
    catch (error) { res.writeHead(500); res.end(String(error)); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string | number | string[] | undefined> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};
async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}
const post = (base: string, path: string, body: unknown = {}) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("routes: Add provider on T3 0.1.15 picks the account, relays the interaction over SSE, and finishes", async (t) => {
  const { fake, rpc, auth } = setup();
  const routes = createT3ExtensionRoutes({ rpc, auth, send, readBody, requireJson: () => {}, heartbeatMs: 60_000 });
  const base = await serve(t, routes.handle);
  await fetch(base + "/api/t3/features?probe=1");

  const started = await (await post(base, "/api/t3/providers/auth/start", { provider: "codex", instanceId: "codex_work", local: true })).json();
  assert.equal(started.supported, true);
  assert.equal(started.session.instanceId, "codex_work");
  assert.equal(lastSent(fake, "provider.auth.start")?.callbackMode, "server", "a browser on T3's machine gets T3's own callback");

  const events = await fetch(`${base}/api/t3/providers/auth/${started.session.id}/events`);
  const reader = events.body!.getReader();
  const seen: ProviderAuthSession[] = [];
  const reading = (async () => {
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += new TextDecoder().decode(value);
      for (const match of buffer.matchAll(/data: (.+)\n/g)) seen.push(JSON.parse(match[1]));
      buffer = buffer.slice(buffer.lastIndexOf("\n\n") + 2);
    }
  })();
  await tick();
  fake.interact("codex_work", { type: "credentials", id: "c1", fields: [{ name: "apiKey", label: "OpenAI API key", secret: true }] });
  const answered = await (await post(base, `/api/t3/providers/auth/${started.session.id}/respond`, { values: { apiKey: SECRET } })).json();
  assert.equal(answered.session.status, "signed-in");
  await reading;
  assert.deepEqual(seen.map((session) => session.status), ["verifying", "waiting", "verifying", "verifying", "signed-in"]);
  assert.doesNotMatch(JSON.stringify(seen), new RegExp(SECRET));

  // The default (remote browser) gets the paste-back flow.
  await post(base, "/api/t3/providers/auth/start", { provider: "claudeAgent" });
  assert.deepEqual(lastSent(fake, "provider.auth.start"), { instanceId: "claudeAgent", provider: "claudeAgent", callbackMode: "client" });
});

test("routes: a provider T3 can't sign in to gets the manual steps, and other setup errors stay readable", async (t) => {
  const { rpc, auth } = setup({ noSignIn: ["cursor"] });
  const routes = createT3ExtensionRoutes({ rpc, auth, send, readBody, requireJson: () => {} });
  const base = await serve(t, routes.handle);
  const manual = await (await post(base, "/api/t3/providers/auth/start", { provider: "cursor" })).json();
  assert.equal(manual.supported, false);
  assert.equal(manual.reason, "provider");
  assert.equal(manual.fallback.signIn, "cursor-agent login");
  const unknownMethod = await post(base, "/api/t3/providers/auth/start", { provider: "codex", methodId: "missing" });
  assert.equal(unknownMethod.status, 409);
  assert.deepEqual(await unknownMethod.json(), { error: "The provider did not advertise this sign-in method." });
});

test("routes: an older T3 (no provider.auth.*) still gets the CLI fallback", async (t) => {
  const call: T3Call = async () => { throw Object.assign(new Error("method not found"), { code: -32601 }); };
  const rpc = createT3ExtendedRpc({ call });
  const routes = createT3ExtensionRoutes({ rpc, auth: createProviderAuthSessions({ rpc }), send, readBody, requireJson: () => {} });
  const base = await serve(t, routes.handle);
  const start = await (await post(base, "/api/t3/providers/auth/start", { provider: "codex", instanceId: "codex" })).json();
  assert.deepEqual([start.supported, start.reason, start.fallback.signIn], [false, undefined, "codex login"]);
});
