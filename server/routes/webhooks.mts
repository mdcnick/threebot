import { createRouter, type SendFn } from "./router.mts";
import { safeEqual } from "../safe-equal.mts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHmac, randomUUID } from "node:crypto";
import type { AuditInput, ThreebotDb } from "../db.mts";
import type { Bot } from "../main-bot.mts";
import type { EnvironmentPool } from "../environment-pool.mts";
import { readPayload, SLUG_RE } from "../gateway-http.mts";
import { parseScopedCredentials } from "./scoped-credentials.mts";

function formatPayload(raw: Buffer, fallbackEvent?: string) {
  const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Expected an object");
  const take = (key: string) => {
    if (typeof data[key] !== "string") return "";
    const value = data[key].trim();
    delete data[key];
    return value;
  };
  const source = take("source");
  const payloadEvent = take("event");
  const text = take("text");
  const body = take("body");
  const metadata = Object.keys(data).length ? JSON.stringify(data) : "";
  if (!source && !payloadEvent && !text && !body && !metadata) throw new Error("Empty payload");
  const event = payloadEvent || fallbackEvent?.trim() || null;
  const context = [source && `Source: ${source}`, event && `Event: ${event}`].filter(Boolean).join("\n");
  return { event, text: [context, text, body, metadata].filter(Boolean).join("\n\n") };
}

export function createWebhookRoutes({
  db, getBot, dispatch, webhookSecret, webhookToken, webhookSecrets, webhookTokens,
  authed,
  runRoutine,
  recordAudit,
  send,
}: {
  db: ThreebotDb;
  getBot: (slug: string) => Promise<Pick<Bot, "mainThreadId" | "activeEnvironmentId" | "environmentId"> | null>;
  dispatch: EnvironmentPool["dispatch"];
  webhookSecret?: string;
  webhookToken?: string;
  webhookSecrets?: string;
  webhookTokens?: string;
  authed: (req: IncomingMessage) => Promise<boolean>;
  runRoutine: (routineId: string) => Promise<unknown>;
  recordAudit: (entry: AuditInput) => void;
  send: SendFn;
}) {
  const router = createRouter();
  const scopedTokens = parseScopedCredentials(webhookTokens?.trim() ?? "");
  const scopedSecrets = parseScopedCredentials(webhookSecrets?.trim() ?? "");
  const useScopedTokens = Boolean(webhookTokens?.trim());
  const useScopedSecrets = Boolean(webhookSecrets?.trim());

  const pending = new Map<string, Promise<string | null>>();

  router.post(/^\/api\/webhooks\/bots\/(.*)$/, async ({ req, res, match, url }) => {
    let slug: string;
    try { slug = decodeURIComponent(match![1]); } catch { slug = ""; }
    if (!SLUG_RE.test(slug)) return send(res, 400, { error: "Invalid bot slug" });
    const audit = { action: "webhook.bot", botSlug: slug };
    const denied = () => {
      recordAudit({ ...audit, status: "denied" });
      return send(res, 401, { error: "unauthorized" });
    };
    const signature = req.headers["x-webhook-signature"];
    if (signature === undefined) {
      const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1]?.trim();
      const expectedToken = useScopedTokens ? scopedTokens.get(slug) : webhookToken;
      if (!(expectedToken && safeEqual(bearer, expectedToken)) && !(await authed(req))) return denied();
    }
    let hmac: ReturnType<typeof createHmac> | null = null;
    if (signature !== undefined) {
      const secret = useScopedSecrets ? scopedSecrets.get(slug) : webhookSecret;
      if (!secret || typeof signature !== "string" || !/^sha256=[a-fA-F0-9]{64}$/.test(signature)) return denied();
      hmac = createHmac("sha256", secret);
    }
    const raw = await readPayload(req);
    if (!raw) return send(res, 413, { error: "Payload exceeds 64 KiB" });
    if (hmac && typeof signature === "string") {
      const digest = hmac.update(raw).digest("hex");
      if (!safeEqual(signature.slice(7).toLowerCase(), digest)) return denied();
    }

    const key = String(req.headers["idempotency-key"] ?? "").trim();
    if (key.length > 256) return send(res, 400, { error: "Idempotency key exceeds 256 characters" });
    const mode = url.searchParams.get("mode") ?? req.headers["x-webhook-receipt-mode"] ?? "run";
    if (mode !== "post" && mode !== "run") return send(res, 400, { error: "Invalid receipt mode" });
    let payload;
    try {
      payload = formatPayload(raw, String(req.headers["x-webhook-event"] ?? ""));
    } catch {
      return send(res, 400, { error: "Expected a nonempty JSON object" });
    }

    const accepted = (duplicate: boolean, deliveryId: string, threadId: string, runId: string | null) =>
      send(res, 202, { accepted: true, duplicate, deliveryId, threadId,
        ...(mode === "run" && (!duplicate || runId !== null) ? { runId } : {}),
      }, { "cache-control": "no-store" });
    const previous = key && db.webhookDelivery(slug, key);
    if (previous && previous.status === "ok") {
      return accepted(true, previous.deliveryId, previous.threadId, previous.runId);
    }
    const bot = await getBot(slug);
    if (!bot?.mainThreadId) return send(res, 404, { error: "Bot or main thread not found" });
    const target = { deliveryId: randomUUID(), threadId: bot.mainThreadId };
    const claim = key ? db.claimWebhook({ ...target, slug, key, event: payload.event, mode }) : null;
    const { deliveryId, threadId } = claim ?? target;
    try {
      if (claim?.duplicate) {
        const runId = await (pending.get(deliveryId) ?? claim.runId);
        return accepted(true, deliveryId, threadId, runId);
      }
      const result = dispatch(bot.activeEnvironmentId ?? bot.environmentId ?? "local", {
        type: "message.dispatch", commandId: deliveryId, messageId: deliveryId, threadId,
        text: payload.text, attachments: [], createdBy: "agent", creationSource: "server",
        dispatchMode: { type: "queue_after_active" },
      }).then((receipt) => {
        const id = (receipt as { runId?: unknown } | null)?.runId;
        return typeof id === "string" ? id : null;
      });
      if (key) pending.set(deliveryId, result);
      const runId = await result;
      if (key) db.finishWebhook(deliveryId, runId, "ok");
      recordAudit({ ...audit, threadId, runId, status: "ok" });
      return accepted(false, deliveryId, threadId, runId);
    } catch {
      if (key && !claim?.duplicate) db.finishWebhook(deliveryId, null, "error");
      recordAudit({ ...audit, threadId, status: "error" });
      return send(res, 502, { error: "Could not dispatch webhook" });
    } finally {
      if (!claim?.duplicate) pending.delete(deliveryId);
    }
  });

  router.post(/^\/api\/webhooks\/([\w:%.-]{1,600})$/, async ({ req, res, match }) => {
    let routineId = match![1];
    let malformed = false;
    try { routineId = decodeURIComponent(routineId); } catch { malformed = true; }
    const header = String(req.headers.authorization ?? "");
    const bearer = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim() ?? "";
    const tokenOk = Boolean(webhookToken && bearer && safeEqual(bearer, webhookToken));
    if (!tokenOk && !(await authed(req))) {
      recordAudit({ action: "webhook.trigger", target: routineId, status: "denied" });
      return send(res, 401, { error: "unauthorized" });
    }
    if (malformed) {
      recordAudit({ action: "webhook.trigger", target: routineId, status: "error" });
      return send(res, 400, { error: "Invalid routine id" });
    }
    try {
      await runRoutine(routineId);
      recordAudit({ action: "webhook.trigger", target: routineId, status: "ok" });
      return send(res, 202, { ok: true, routineId }, { "cache-control": "no-store" });
    } catch (error) {
      recordAudit({ action: "webhook.trigger", target: routineId, status: "error" });
      return send(res, 502, { error: error instanceof Error ? error.message : "Couldn't trigger routine" });
    }
  });

  return {
    async handle(req: IncomingMessage, res: ServerResponse, url: URL) {
      // URL parsing can resolve dot segments to a different route.
      const path = req.url?.split("?")[0];
      if (req.method === "POST" && path?.startsWith("/api/webhooks/bots/") && path !== url.pathname) {
        send(res, 400, { error: "Invalid bot slug" });
        return true;
      }
      return router.handle(req, res, url);
    },
  };
}
