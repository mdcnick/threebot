// Routes for T3 Code's newer features: /api/t3/*. Each one is feature-detected (shared/t3-features.mts):
// against an older T3 a read answers `{ supported: false }` (the app hides the feature) and an action
// answers 501 with `{ unsupported: true, feature }` (the app shows its fallback). Bodies can carry secrets
// (an API key during a provider sign-in), so failures are answered here and never logged.
//
// Not wired yet: the gateway mounts `createT3ExtensionRoutes(...).handle` next to the other route modules.
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRouter, type RouteContext, type SendFn } from "./router.mts";
import { isFeatureUnsupported, type T3FeatureId } from "../../shared/t3-features.mts";
import { normalizeRoutineAdvanced, type RoutineProviderRef } from "../../shared/routine-advanced.mts";
import {
  cleanTags, isAuthFinished, providerCliFallback,
  type ProviderAuthSession, type ProviderAuthSessions, type T3ExtendedRpc,
} from "../t3-extended-rpc.mts";

const ID = "([\\w:.-]{1,200})";

export type T3ExtensionRoutesOptions = {
  rpc: T3ExtendedRpc;
  auth: ProviderAuthSessions;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
  /** The providers T3 lists, for checking a routine's fallback families. */
  providers?: () => Promise<RoutineProviderRef[]>;
  /** SSE keep-alive period. */
  heartbeatMs?: number;
};

const bad = (message: string, status = 400) => Object.assign(new Error(message), { status });

export function createT3ExtensionRoutes(options: T3ExtensionRoutesOptions) {
  const { rpc, auth, send, readBody, requireJson } = options;
  const heartbeatMs = options.heartbeatMs ?? 25_000;
  const router = createRouter();

  const safe = (handler: (ctx: RouteContext) => Promise<unknown>) => async (ctx: RouteContext) => {
    try { return send(ctx.res, 200, await handler(ctx), { "cache-control": "no-store" }); }
    catch (error) {
      if (isFeatureUnsupported(error)) return send(ctx.res, 501, { error: error.message, unsupported: true, feature: error.feature }, { "cache-control": "no-store" });
      const status = Number((error as { status?: number }).status) || 500;
      return send(ctx.res, status, { error: status === 500 ? "T3 Code couldn't do that right now." : String((error as Error).message) });
    }
  };
  /** A read: `{ supported: false }` instead of 501, so the app hides the feature without an error. */
  const read = <T,>(feature: T3FeatureId, key: string, work: (ctx: RouteContext) => Promise<T>) => safe(async (ctx) => {
    try { return { supported: true, [key]: await work(ctx) }; }
    catch (error) {
      if (isFeatureUnsupported(error)) return { supported: false, feature, [key]: null };
      throw error;
    }
  });
  const body = async (req: IncomingMessage, limit = 64 * 1024): Promise<Record<string, unknown>> => {
    requireJson(req);
    const value = await readBody(req, limit);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw bad("Send a JSON object.");
    return value as Record<string, unknown>;
  };
  const text = (value: unknown, name: string, max = 200) => {
    if (typeof value !== "string" || !value.trim() || value.length > max) throw bad(`Send ${name}.`);
    return value.trim();
  };

  router.get("/api/t3/features", safe(async ({ url }) => ({ features: await rpc.features({ probe: url.searchParams.get("probe") === "1" }) })));

  // ---------- P0: provider install & sign-in ----------
  router.get("/api/t3/providers/install", read("providerInstall", "providers", () => rpc.providerInstall.list()));
  router.post("/api/t3/providers/install", safe(async ({ req }) => {
    const provider = text((await body(req)).provider, "a provider", 60);
    try { return { supported: true, install: await rpc.providerInstall.start(provider) }; }
    catch (error) {
      if (isFeatureUnsupported(error)) return { supported: false, fallback: providerCliFallback(provider) };
      throw error;
    }
  }));
  router.get(new RegExp(`^/api/t3/providers/install/${ID}$`), safe(async ({ url, match }) =>
    ({ install: await rpc.providerInstall.status(match![1], url.searchParams.get("provider") ?? "") })));

  // `instanceId` picks the account (T3 provider instance) to sign in; without it the driver's default
  // instance is used. `local: true` says the browser runs on T3's machine, so the provider's localhost
  // callback can reach T3; anything else gets the paste-back flow, which works from any device.
  router.post("/api/t3/providers/auth/start", safe(async ({ req }) => {
    const value = await body(req);
    const provider = text(value.provider, "a provider", 60);
    const method = typeof value.method === "string" && /^[a-z-]{1,30}$/.test(value.method) ? value.method : undefined;
    const instanceId = typeof value.instanceId === "string" && value.instanceId.trim() ? text(value.instanceId, "an account", 64) : undefined;
    const methodId = typeof value.methodId === "string" && value.methodId.trim() ? text(value.methodId, "a sign-in method", 128) : undefined;
    try {
      return { supported: true, session: await auth.start({ provider, instanceId, method, methodId, callbackMode: value.local === true ? "server" : "client" }) };
    } catch (error) {
      if (isFeatureUnsupported(error)) return { supported: false, fallback: providerCliFallback(provider) };
      // T3 has sign-in, but not for this provider (or the account isn't set up there): the manual steps.
      if ((error as { manualSetup?: unknown }).manualSetup === true) return { supported: false, reason: "provider", message: String((error as Error).message), fallback: providerCliFallback(provider) };
      throw error;
    }
  }));
  router.get(new RegExp(`^/api/t3/providers/auth/${ID}$`), safe(async ({ match }) => {
    const session = auth.get(match![1]);
    if (!session) throw bad("That sign-in has ended. Start again.", 404);
    return { session };
  }));
  // `value` (a key, code or terminal line), `values` (named credentials) or `action` (accept/decline the browser step).
  router.post(new RegExp(`^/api/t3/providers/auth/${ID}/respond$`), safe(async ({ req, match }) => {
    const value = await body(req, 64 * 1024);
    return { session: await auth.respond(match![1], { value: value.value ?? (value.values || value.action ? undefined : ""), values: value.values, action: value.action }) };
  }));
  // `callbackUrl` (the address the page ended on, or a one-time code) and, from current apps, the
  // `interactionId` it was pasted for, so a paste for a step T3 has since replaced never reaches T3.
  router.post(new RegExp(`^/api/t3/providers/auth/${ID}/complete$`), safe(async ({ req, match }) => {
    const { callbackUrl, interactionId } = await body(req, 32 * 1024);
    return { session: await auth.complete(
      match![1],
      typeof callbackUrl === "string" && callbackUrl.trim() ? callbackUrl.trim() : undefined,
      typeof interactionId === "string" && interactionId ? interactionId : undefined,
    ) };
  }));
  router.post(new RegExp(`^/api/t3/providers/auth/${ID}/cancel$`), safe(async ({ match }) => ({ session: await auth.cancel(match![1]) })));
  // The live relay: every change to the sign-in as an SSE `auth` event, ending once it's finished.
  router.get(new RegExp(`^/api/t3/providers/auth/${ID}/events$`), ({ req, res, match }) => relayAuth(req, res, match![1]));

  function relayAuth(req: IncomingMessage, res: ServerResponse, id: string) {
    const current = auth.get(id);
    if (!current) return send(res, 404, { error: "That sign-in has ended. Start again." });
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform",
      connection: "keep-alive", "x-accel-buffering": "no", "x-content-type-options": "nosniff",
    });
    let stop = () => {};
    const beat = setInterval(() => { try { res.write(": keep-alive\n\n"); } catch { /* closing */ } }, heartbeatMs);
    beat.unref?.();
    const close = () => { clearInterval(beat); stop(); try { res.end(); } catch { /* ended */ } };
    const write = (session: ProviderAuthSession) => {
      try { res.write(`event: auth\ndata: ${JSON.stringify(session)}\n\n`); } catch { /* closing */ }
      if (isAuthFinished(session.status)) close();
    };
    stop = auth.listen(id, write);
    req.on("close", close);
    write(current);
  }

  // ---------- P0: T3 Labs MCP Gateway ----------
  router.get("/api/t3/mcp-gateway", safe(() => rpc.mcpGateway.status()));
  router.put("/api/t3/mcp-gateway", safe(async ({ req }) => {
    const enabled = (await body(req)).enabled;
    if (typeof enabled !== "boolean") throw bad("Send enabled: true or false.");
    return rpc.mcpGateway.setEnabled(enabled);
  }));

  // ---------- P0: routines ----------
  router.post("/api/t3/routines/advanced/check", safe(async ({ req }) => {
    const value = await body(req);
    const providers = options.providers ? await options.providers().catch(() => []) : [];
    const primary = value.primary && typeof value.primary === "object" ? value.primary as { instanceId?: unknown; model?: unknown } : null;
    return normalizeRoutineAdvanced(value, {
      providers,
      primary: primary && typeof primary.instanceId === "string" && typeof primary.model === "string" ? { instanceId: primary.instanceId, model: primary.model } : null,
    });
  }));

  // ---------- P0: ACP registry ----------
  router.get("/api/t3/acp-registry", read("acpRegistry", "providers", () => rpc.acpRegistry.list()));
  router.put(new RegExp(`^/api/t3/acp-registry/${ID}$`), safe(async ({ req, match }) => {
    const enabled = (await body(req)).enabled;
    if (typeof enabled !== "boolean") throw bad("Send enabled: true or false.");
    await rpc.acpRegistry.set(match![1], enabled);
    return { id: match![1], enabled };
  }));

  // ---------- P1: usage limits, MCP Apps ----------
  router.get("/api/t3/usage-limits", read("providerUsageLimits", "limits", () => rpc.usageLimits()));
  router.post(new RegExp(`^/api/t3/usage-limits/${ID}/reset-credit$`), safe(async ({ match }) => rpc.consumeResetCredit(match![1])));
  router.post(/^\/api\/t3\/mcp-apps\/(call-tool|read-resource|update-model-context)$/, safe(async ({ req, match }) => {
    const value = await body(req, 256 * 1024);
    const threadId = text(value.threadId, "a thread");
    const server = text(value.server, "a server", 48);
    if (match![1] === "call-tool") {
      const args = value.arguments && typeof value.arguments === "object" && !Array.isArray(value.arguments) ? value.arguments as Record<string, unknown> : {};
      return { result: await rpc.mcpApps.callTool({ threadId, server, tool: text(value.tool, "a tool", 128), arguments: args }) };
    }
    if (match![1] === "read-resource") return { result: await rpc.mcpApps.readResource({ threadId, server, uri: text(value.uri, "a resource", 2048) }) };
    return { result: await rpc.mcpApps.updateModelContext({ threadId, server, context: value.context ?? null }) };
  }));

  // ---------- P2 ----------
  router.get("/api/t3/guest-shares", read("guestShare", "links", ({ url }) => rpc.guestShare.list(url.searchParams.get("threadId") || undefined)));
  router.post("/api/t3/guest-shares", safe(async ({ req }) => {
    const value = await body(req);
    const mode = value.mode === "moderated" ? "moderated" : "read-only";
    return { link: await rpc.guestShare.create({ threadId: text(value.threadId, "a thread"), mode, hours: typeof value.hours === "number" ? value.hours : 24 }) };
  }));
  router.delete(new RegExp(`^/api/t3/guest-shares/${ID}$`), safe(async ({ match }) => { await rpc.guestShare.revoke(match![1]); return { revoked: true }; }));
  router.get("/api/t3/workflows", read("workflows", "workflows", ({ url }) => rpc.workflows.list(url.searchParams.get("threadId") || undefined)));
  router.get("/api/t3/speech-tuning", read("speechTuning", "tuning", () => rpc.speechTuning.get()));
  router.put("/api/t3/speech-tuning", safe(async ({ req }) => ({ tuning: await rpc.speechTuning.set(await body(req)) })));
  router.post(new RegExp(`^/api/t3/threads/${ID}/snooze$`), safe(async ({ req, match }) => {
    const until = (await body(req)).until ?? null;
    if (until !== null && (typeof until !== "string" || Number.isNaN(Date.parse(until)))) throw bad("Send until as a date, or null to snooze until you wake it.");
    await rpc.threads.snooze(match![1], until);
    return { snoozed: true, until };
  }));
  router.put(new RegExp(`^/api/t3/threads/${ID}/tags$`), safe(async ({ req, match }) => {
    const tags = (await body(req)).tags;
    if (!Array.isArray(tags)) throw bad("Send tags as a list.");
    const clean = cleanTags(tags);
    await rpc.threads.setTags(match![1], clean);
    return { tags: clean };
  }));
  router.get("/api/t3/host-resources", read("hostResources", "resources", () => rpc.hostResources()));

  return { handle: router.handle };
}
