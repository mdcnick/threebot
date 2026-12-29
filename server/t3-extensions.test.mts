import assert from "node:assert/strict";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import {
  T3FeatureUnsupportedError, createT3FeatureCache, isFeatureUnsupported, isMethodNotFound, readFeatureMap,
} from "../shared/t3-features.mts";
import {
  GATE_SCRIPT_EXAMPLE, GATE_TIMEOUT_SECONDS, MAX_FALLBACK_MODELS, normalizeFallbackModels, normalizeGate, normalizeRoutineAdvanced,
} from "../shared/routine-advanced.mts";
import { providerDriverDisplayName } from "../shared/usage.mts";
import {
  cleanTags, createProviderAuthSessions, createT3ExtendedRpc, providerAuthTransition, providerCliFallback, readAuthStep, readUsageLimit, safeUrl,
  type ProviderAuthSession, type ProviderAuthStep, type T3Call,
} from "./t3-extended-rpc.mts";
import { createT3ExtensionRoutes } from "./routes/t3-extensions.mts";
import { createReadAloudRoutes, readTimings } from "./routes/read-aloud.mts";

const notFound = () => Object.assign(new Error("method not found"), { code: -32601 });
/** How Effect RPC reports an unknown tag through server/t3rpc.mts: a defect in the cause. */
const effectUnknownTag = () => Object.assign(new Error('defect: "Unknown request tag: provider.install.list"'), { cause: [{ _tag: "Die", defect: "Unknown request tag: provider.install.list" }] });

test("method-not-found is recognised in JSON-RPC, Effect RPC and plain words, and nothing else is", () => {
  assert.equal(isMethodNotFound({ code: -32601, message: "x" }), true);
  assert.equal(isMethodNotFound({ jsonrpc: "2.0", error: { code: -32601, message: "Method not found" } }), true);
  assert.equal(isMethodNotFound(effectUnknownTag()), true);
  assert.equal(isMethodNotFound({ cause: [{ _tag: "Die", defect: "Unknown request tag: x" }] }), true);
  assert.equal(isMethodNotFound(new Error("unknown rpc server.getHostResources")), true);
  assert.equal(isMethodNotFound({ status: 501 }), true);
  // Answers from a T3 that has the method.
  assert.equal(isMethodNotFound(new Error("thread not found")), false);
  assert.equal(isMethodNotFound(new Error("T3 timed out")), false);
  assert.equal(isMethodNotFound(null), false);
  assert.equal(isMethodNotFound({ cause: { cause: { cause: { cause: { cause: { cause: { cause: { cause: "method not found" } } } } } } } }), false, "deep chains stop");
});

test("a -32601 is cached: the feature reads unsupported, T3 isn't asked again until it expires, and other errors pass", async () => {
  let clock = 0;
  const cache = createT3FeatureCache({ now: () => clock, unsupportedTtlMs: 1000 });
  let calls = 0;
  const work = async () => { calls++; throw notFound(); };
  await assert.rejects(cache.guard("hostResources", work), (error: unknown) => isFeatureUnsupported(error) && error.feature === "hostResources");
  await assert.rejects(cache.guard("hostResources", work), T3FeatureUnsupportedError);
  assert.equal(calls, 1, "the second ask never reaches T3");
  assert.equal(cache.get("hostResources"), "unsupported");
  clock = 1001;
  assert.equal(cache.get("hostResources"), "unknown", "T3 may have updated: ask again");
  assert.equal(await cache.guard("hostResources", async () => "ok"), "ok");
  assert.equal(cache.get("hostResources"), "supported");
  await assert.rejects(cache.guard("workflows", async () => { throw new Error("database busy"); }), /database busy/);
  assert.equal(cache.get("workflows"), "unknown", "a failure inside T3 says nothing about support");
  // A feature that ships with another follows it until it's used itself.
  cache.set("providerUsageLimits", "unsupported");
  assert.equal(cache.get("consumeResetCredit"), "unsupported");
  cache.fromDescriptor({ consumeResetCredit: true, guestShare: "yes", routineGateScript: true });
  assert.equal(cache.get("consumeResetCredit"), "unsupported", "a cached refusal outranks a descriptor's claim");
  // Sign-in doesn't follow the install list: T3 Code 0.1.15 has provider.auth.* without provider.install.list.
  cache.set("providerInstall", "unsupported");
  assert.equal(cache.get("providerAuth"), "unknown");
  assert.equal(cache.get("guestShare"), "unknown", "only `true` declares a feature");
  assert.equal(cache.get("routineGateScript"), "unknown", "T3 advertises scheduledTaskGateScripts, not routineGateScript");
  cache.fromDescriptor({ scheduledTaskGateScripts: true });
  assert.equal(cache.get("routineGateScript"), "supported", "scheduledTaskGateScripts capability activates gate scripts");
  assert.deepEqual(readFeatureMap({ hostResources: "supported", workflows: "bogus" }).workflows, "unknown");
});

test("features({ probe }) asks each probe once, in parallel, and an older T3 just reads unsupported", async () => {
  const asked: string[] = [];
  const newer = new Set(["mcpGateway.servers", "server.getHostResources"]);
  const call: T3Call = async (tag) => { asked.push(tag); if (newer.has(tag)) return {}; throw effectUnknownTag(); };
  const rpc = createT3ExtendedRpc({ call, descriptor: async () => ({ mcpApps: true }) });
  const features = await rpc.features({ probe: true });
  assert.equal(features.mcpGateway, "supported");
  assert.equal(features.hostResources, "supported");
  assert.equal(features.providerInstall, "unsupported");
  assert.equal(features.providerAuth, "unknown", "not implied by providerInstall: detected on first use");
  assert.equal(features.mcpApps, "supported", "declared by the descriptor");
  assert.equal(features.threadTags, "unknown", "no probe: detected on first use");
  const count = asked.length;
  await rpc.features({ probe: true });
  assert.equal(asked.length, count, "nothing is probed twice while cached");
  // Every call against the older T3 now fails the same quiet way.
  await assert.rejects(rpc.providerInstall.list(), T3FeatureUnsupportedError);
  assert.equal(asked.length, count);
});

test("the provider auth state machine moves forward only and stops once finished", () => {
  const start: ProviderAuthSession = { id: "s", provider: "codex", instanceId: "codex", status: "starting", step: null, error: null, methods: [], updatedAt: 0 };
  const key: ProviderAuthStep = { kind: "api-key", label: "OpenAI API key", helpUrl: null };
  assert.equal(providerAuthTransition(start, { type: "respond" }), start, "nothing was asked yet");
  const waiting = providerAuthTransition(start, { type: "step", step: key }, 1);
  assert.equal(waiting.status, "waiting");
  const verifying = providerAuthTransition(waiting, { type: "respond" }, 2);
  assert.equal(verifying.status, "verifying");
  const done = providerAuthTransition(verifying, { type: "step", step: { kind: "done", account: "me@example.test" } }, 3);
  assert.equal(done.status, "signed-in");
  assert.equal(providerAuthTransition(done, { type: "cancel" }), done, "a finished sign-in never changes");
  assert.equal(providerAuthTransition(done, { type: "fail", message: "x" }), done);
  const device = providerAuthTransition(start, { type: "step", step: { kind: "device-code", userCode: "ABCD-1234", verificationUri: "https://example.test/device", expiresAt: null } });
  assert.equal(providerAuthTransition(device, { type: "respond" }), device, "a device code is answered at the provider, not here");
  assert.equal(providerAuthTransition(device, { type: "complete" }).status, "verifying");
  const failed = providerAuthTransition(device, { type: "step", step: { kind: "error", message: "Code expired" } });
  assert.deepEqual([failed.status, failed.error], ["failed", "Code expired"]);
  assert.equal(providerAuthTransition(waiting, { type: "cancel" }).status, "cancelled");
});

test("auth steps from T3 are checked: unsafe links and unknown kinds are dropped", () => {
  assert.equal(readAuthStep({ kind: "oauth", authorizationUrl: "javascript:alert(1)" }), null);
  assert.deepEqual(readAuthStep({ type: "device_code", userCode: "X", verificationUri: "https://example.test/d" }), { kind: "device-code", userCode: "X", verificationUri: "https://example.test/d", expiresAt: null });
  assert.equal(readAuthStep({ kind: "telepathy" }), null);
  assert.equal(safeUrl("data:text/html,hi"), null);
  assert.equal(readUsageLimit({ instanceId: "codex", used: 50, limit: 200, resetsAt: "nope", resetCredits: 2.7 })?.fraction, 0.25);
  assert.equal(readUsageLimit({ instanceId: "codex", resetsAt: "nope" })?.resetsAt, null);
  assert.deepEqual(cleanTags([" Bug Fix ", "bug-fix", "ok!", "", ...Array.from({ length: 20 }, (_, i) => `t${i}`)]).slice(0, 3), ["bug-fix", "ok", "t0"]);
  assert.equal(cleanTags(Array.from({ length: 20 }, (_, i) => `t${i}`)).length, 12);
  assert.equal(providerCliFallback("codex").signIn, "codex login");
  assert.equal(providerCliFallback("muse").install, null);
});

test("auth sessions relay T3's steps, keep the key out of every answer, and cancel at T3", async () => {
  const sent: Array<[string, Record<string, unknown>]> = [];
  const relay: { push?: (item: unknown) => void } = {};
  let cancelled = 0;
  const SECRET = "sk-test-secret-value";
  const call: T3Call = async (tag, payload) => {
    sent.push([tag, payload as Record<string, unknown>]);
    if (tag === "provider.auth.start") return { sessionId: "t3-1", step: { kind: "api-key", label: "API key" } };
    if (tag === "provider.auth.respond") throw new Error(`Invalid key ${SECRET}`);
    return {};
  };
  const rpc = createT3ExtendedRpc({ call, stream: async (_tag, _payload, onItem) => { relay.push = onItem; return { done: Promise.resolve(), cancel: () => { cancelled++; } }; } });
  const auth = createProviderAuthSessions({ rpc });
  const session = await auth.start("codex");
  assert.equal(session.status, "waiting");
  const heard: string[] = [];
  auth.listen(session.id, (next) => heard.push(next.status));
  const failed = await auth.respond(session.id, SECRET);
  assert.equal(failed.status, "failed");
  assert.doesNotMatch(JSON.stringify(failed), new RegExp(SECRET), "T3's echo of the key never reaches the app");
  assert.deepEqual(heard, ["verifying", "failed"]);
  assert.equal(cancelled, 1, "a finished sign-in stops T3's stream");

  // A second sign-in finishes through T3's stream.
  const next = await auth.start("codex");
  assert.ok(relay.push);
  relay.push!({ step: { kind: "progress", message: "Checking key" } });
  assert.equal(auth.get(next.id)?.status, "verifying");
  relay.push!({ kind: "done", account: "me" });
  assert.equal(auth.get(next.id)?.status, "signed-in");
  await assert.rejects(auth.respond("missing", "x"), /ended/);

  const third = await auth.start("codex");
  assert.equal((await auth.cancel(third.id)).status, "cancelled");
  assert.ok(sent.some(([tag, payload]) => tag === "provider.auth.cancel" && payload.sessionId === "t3-1"));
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
const requireJson = () => {};
const post = (base: string, path: string, body: unknown = {}) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("routes: an older T3 gets the CLI fallback for sign-in, a hidden feature for reads, and 501 for actions", async (t) => {
  const call: T3Call = async () => { throw effectUnknownTag(); };
  const rpc = createT3ExtendedRpc({ call });
  const routes = createT3ExtensionRoutes({ rpc, auth: createProviderAuthSessions({ rpc }), send, readBody, requireJson });
  const base = await serve(t, routes.handle);
  const start = await (await post(base, "/api/t3/providers/auth/start", { provider: "claudeAgent" })).json();
  assert.equal(start.supported, false);
  assert.equal(start.fallback.install, "npm install -g @anthropic-ai/claude-code");
  const limits = await (await fetch(base + "/api/t3/usage-limits")).json();
  assert.deepEqual(limits, { supported: false, feature: "providerUsageLimits", limits: null });
  const share = await post(base, "/api/t3/guest-shares", { threadId: "thread-1" });
  assert.equal(share.status, 501);
  assert.equal((await share.json()).unsupported, true);
  const gateway = await (await fetch(base + "/api/t3/mcp-gateway")).json();
  assert.deepEqual(gateway, { supported: false, enabled: false });
  const features = await (await fetch(base + "/api/t3/features")).json();
  assert.equal(features.features.providerAuth, "unsupported");
});

test("routes: a newer T3 relays the sign-in over SSE until it's done, and enables the MCP Gateway", async (t) => {
  const relay: { push?: (item: unknown) => void } = {};
  const settings: unknown[] = [];
  const call: T3Call = async (tag, payload) => {
    if (tag === "provider.auth.start") return { sessionId: "t3-9", step: { kind: "oauth", authorizationUrl: "https://auth.example.test/approve" } };
    if (tag === "provider.auth.complete") return { step: { kind: "progress", message: "Finishing" } };
    if (tag === "server.updateSettings") { settings.push(payload); return {}; }
    if (tag === "mcpGateway.servers") return { enabled: false, servers: [] };
    return {};
  };
  const rpc = createT3ExtendedRpc({ call, stream: async (_tag, _payload, onItem) => { relay.push = onItem; return { done: Promise.resolve(), cancel() {} }; } });
  const routes = createT3ExtensionRoutes({ rpc, auth: createProviderAuthSessions({ rpc }), send, readBody, requireJson, heartbeatMs: 60_000 });
  const base = await serve(t, routes.handle);
  const { session } = await (await post(base, "/api/t3/providers/auth/start", { provider: "claudeAgent", method: "oauth" })).json();
  assert.equal(session.step.authorizationUrl, "https://auth.example.test/approve");

  const events = await fetch(`${base}/api/t3/providers/auth/${session.id}/events`);
  assert.equal(events.headers.get("content-type"), "text/event-stream; charset=utf-8");
  const reader = events.body!.getReader();
  const statuses: string[] = [];
  const reading = (async () => {
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += new TextDecoder().decode(value);
      for (const match of buffer.matchAll(/data: (.+)\n/g)) statuses.push(JSON.parse(match[1]).status);
      buffer = buffer.slice(buffer.lastIndexOf("\n\n") + 2);
    }
  })();
  const completed = await (await post(base, `/api/t3/providers/auth/${session.id}/complete`, { callbackUrl: "http://localhost:1455/cb?code=x" })).json();
  assert.equal(completed.session.status, "verifying");
  relay.push!({ kind: "done", account: "me" });
  await reading;
  // complete → verifying, then T3's progress step, then done; the stream ends once the sign-in is finished.
  assert.deepEqual(statuses, ["waiting", "verifying", "verifying", "signed-in"]);

  assert.deepEqual(await (await fetch(base + "/api/t3/mcp-gateway")).json(), { supported: true, enabled: false });
  const enabled = await fetch(base + "/api/t3/mcp-gateway", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true }) });
  assert.deepEqual(await enabled.json(), { enabled: true });
  assert.deepEqual(settings, [{ patch: { mcpGatewayEnabled: true } }]);
});

test("routine fallback chains: deduped, capped at 6 models and 3 provider families, never the routine's own model", () => {
  const providers = [{ instanceId: "codex", driver: "codex" }, { instanceId: "codex-work", driver: "codex" }, { instanceId: "claude", driver: "claudeAgent" }, { instanceId: "gem", driver: "antigravity" }, { instanceId: "cur", driver: "cursor" }];
  const primary = { instanceId: "claude", model: "opus" };
  const chain = normalizeFallbackModels([
    { instanceId: "claude", model: "opus" }, { instanceId: "codex", model: "gpt" }, { instanceId: " codex ", model: "gpt " },
    { instanceId: "codex-work", model: "gpt" }, { instanceId: "gem", model: "neon" }, { instanceId: "", model: "x" },
  ], { primary, providers });
  assert.deepEqual(chain.value.map((ref) => `${ref.instanceId}/${ref.model}`), ["codex/gpt", "codex-work/gpt", "gem/neon"]);
  assert.deepEqual(chain.errors, ["Each fallback model needs a provider and a model."]);
  const tooMany = normalizeFallbackModels(Array.from({ length: 7 }, (_, i) => ({ instanceId: "codex", model: `m${i}` })), { providers });
  assert.deepEqual(tooMany.errors, [`Choose up to ${MAX_FALLBACK_MODELS} fallback models.`]);
  const families = normalizeFallbackModels([{ instanceId: "codex", model: "a" }, { instanceId: "claude", model: "b" }, { instanceId: "gem", model: "c" }, { instanceId: "cur", model: "d" }], { providers });
  assert.match(families.errors.join(), /up to 3 providers/);
  assert.equal(normalizeFallbackModels([{ instanceId: "codex", model: "a" }, { instanceId: "codex-work", model: "b" }], { providers }).errors.length, 0, "two accounts of one driver are one family");
  assert.deepEqual(normalizeFallbackModels("nope").errors, ["Fallback models must be a list."]);
});

test("gate scripts: validated and aligned with T3 Code wire contract", () => {
  assert.equal(GATE_TIMEOUT_SECONDS, 60);
  assert.deepEqual(normalizeGate("  \n "), { gateScript: null, errors: [] });
  assert.equal(normalizeGate("  exit 1\r\n  ").gateScript, "exit 1");
  assert.match(normalizeGate("a\u0000b").errors.join(), /NUL/);
  assert.match(normalizeGate("x".repeat(17 * 1024)).errors.join(), /16 KB/);
  assert.match(normalizeGate(42).errors.join(), /text/);
  assert.equal(GATE_SCRIPT_EXAMPLE.includes("T3_GATE_STATE_FILE"), false);
  assert.deepEqual(normalizeGate(GATE_SCRIPT_EXAMPLE).errors, []);
  const all = normalizeRoutineAdvanced({ fallbackModels: [{ instanceId: "codex", model: "gpt" }], gateScript: GATE_SCRIPT_EXAMPLE, gateTimeoutSeconds: 20 });
  assert.deepEqual([all.errors, all.value.fallbackModels.length, all.value.gateScript, "gateTimeoutSeconds" in all.value], [[], 1, GATE_SCRIPT_EXAMPLE, false]);
});

test("the routine check route validates against T3's providers", async (t) => {
  const rpc = createT3ExtendedRpc({ call: async () => ({}) });
  const routes = createT3ExtensionRoutes({ rpc, auth: createProviderAuthSessions({ rpc }), send, readBody, requireJson, providers: async () => [{ instanceId: "a", driver: "x" }, { instanceId: "b", driver: "y" }, { instanceId: "c", driver: "z" }, { instanceId: "d", driver: "w" }] });
  const base = await serve(t, routes.handle);
  const result = await (await post(base, "/api/t3/routines/advanced/check", { primary: { instanceId: "a", model: "m" }, fallbackModels: ["a", "b", "c", "d"].map((instanceId) => ({ instanceId, model: "m" })), gateTimeoutSeconds: 5 })).json();
  assert.equal(result.value.fallbackModels.length, 3, "the routine's own model is dropped");
  assert.deepEqual(result.errors, []);
});

test("read aloud: T3's voice with timings when it has one, the browser's otherwise", async (t) => {
  const audio = Buffer.from("ID3-fake-mp3").toString("base64");
  let mode: "json" | "audio" | "missing" = "json";
  let asked = 0;
  const rpc = createT3ExtendedRpc({
    call: async () => ({}),
    http: async (path) => {
      asked++;
      assert.equal(path, "/api/voice/synthesis/audio");
      if (mode === "missing") return new Response("not found", { status: 404 });
      if (mode === "audio") return new Response(Buffer.from("ID3"), { headers: { "content-type": "audio/mpeg" } });
      return Response.json({ audio, mimeType: "audio/mpeg", paragraphs: [{ start: 0, end: 1.5, text: "Hello there.", offset: 0 }], words: [{ start: 0.6, end: 1.2, text: "there", offset: 6 }, { start: 0, end: 0.5, text: "Hello", offset: 0 }, { start: 2, end: 1 }] });
    },
  });
  const routes = createReadAloudRoutes({ synthesize: rpc.synthesize, supported: () => rpc.cache.get("readAloud") !== "unsupported", send, readBody, requireJson });
  const base = await serve(t, routes.handle);
  const native = await (await post(base, "/api/read-aloud", { text: "Hello there." })).json();
  assert.equal(native.engine, "t3");
  assert.equal(native.audio, audio);
  assert.deepEqual(native.words.map((word: { text: string }) => word.text), ["Hello", "there"], "sorted, malformed timings dropped");
  const voiceAlias = await (await post(base, "/api/voice/read-aloud", { text: "Hello there." })).json();
  assert.equal(voiceAlias.engine, "t3");
  assert.equal(voiceAlias.audio, audio);
  mode = "audio";
  const bare = await (await post(base, "/api/read-aloud", { text: "Hi" })).json();
  assert.deepEqual([bare.engine, bare.mimeType, bare.words], ["t3", "audio/mpeg", []]);
  mode = "missing";
  assert.deepEqual(await (await post(base, "/api/read-aloud", { text: "Hi" })).json(), { engine: "browser", reason: "unsupported" });
  const before = asked;
  assert.deepEqual(await (await post(base, "/api/read-aloud", { text: "Hi again" })).json(), { engine: "browser", reason: "unsupported" });
  assert.equal(asked, before, "a T3 without synthesis isn't asked again");
  assert.equal((await post(base, "/api/read-aloud", { text: "" })).status, 400);
  assert.equal((await post(base, "/api/read-aloud", { text: "x".repeat(20_001) })).status, 413);
  assert.deepEqual(readTimings([{ start: -1, end: 2 }, null, { startSeconds: 1, endSeconds: 2, charOffset: 4 }]), [{ start: 1, end: 2, text: "", offset: 4 }]);
});

test("acpRegistry.list caches Missing key schema defects as unsupported and /api/t3/acp-registry answers 200 supported: false", async (t) => {
  let calls = 0;
  const call: T3Call = async (tag) => {
    calls++;
    assert.equal(tag, "server.listAcpRegistryProviders");
    throw Object.assign(new Error('defect: "Missing key at providers"'), {
      cause: [{ _tag: "Die", defect: "Missing key" }],
    });
  };
  const rpc = createT3ExtendedRpc({ call });
  await assert.rejects(rpc.acpRegistry.list(), (error: unknown) => isFeatureUnsupported(error) && error.feature === "acpRegistry");
  assert.equal(rpc.cache.get("acpRegistry"), "unsupported");
  assert.equal(calls, 1);

  const routes = createT3ExtensionRoutes({ rpc, auth: createProviderAuthSessions({ rpc }), send, readBody, requireJson });
  const base = await serve(t, routes.handle);
  const res = await fetch(base + "/api/t3/acp-registry");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { supported: false, feature: "acpRegistry", providers: null });
  assert.equal(calls, 1, "cached unsupported state avoids calling T3 again");
  assert.equal(providerDriverDisplayName("acpRegistry"), "ACP Registry");
});
