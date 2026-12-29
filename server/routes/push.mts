// Push HTTP routes. Web Push: /api/push, /api/push/key, /api/push/test, /api/push/subscribe,
// /api/push/presence, /api/push/unsubscribe, and APP_BADGE_URL. The native iPhone app (APNs):
// /api/push/apns/register, /api/push/apns/unregister, /api/push/apns/presence, /api/push/apns/test.
import type { IncomingMessage, ServerResponse } from "node:http";
import { APP_BADGE_URL, appBadgePng } from "../bot-icons.mts";
import { tr } from "../i18n.mts";
import type { PushPayload } from "../push.mts";
import { createRouter, type SendFn } from "./router.mts";

export type PushStoreLike = {
  publicKey: () => Promise<string>;
  devices: () => Promise<number>;
  has: (endpoint: unknown) => Promise<boolean>;
  send: (message: PushPayload, options?: { endpoint?: string; apnsToken?: string }) => Promise<{ sent: number; removed: number; watching: number; error?: string }>;
  subscribe: (value: unknown, origin?: unknown, replaces?: string) => Promise<{ ok: true; subscriptions: number } | { ok: false; message: string; off?: true }>;
  presence: (endpoint: unknown, bot: unknown, room?: unknown, thread?: unknown) => Promise<{ ok: true; watching: boolean } | { ok: false; message: string }>;
  unsubscribe: (endpoint: unknown) => Promise<{ ok: true; subscriptions: number }>;
  apnsConfigured: () => boolean;
  apnsDevices: () => Promise<number>;
  hasApns: (token: unknown, originHash?: unknown) => Promise<boolean>;
  registerApns: (value: unknown) => Promise<{ ok: true; devices: number } | { ok: false; message: string; unconfigured?: true }>;
  unregisterApns: (token: unknown) => Promise<{ ok: true; devices: number } | { ok: false; message: string }>;
  apnsPresence: (token: unknown, bot: unknown, room?: unknown, thread?: unknown) => Promise<{ ok: true; watching: boolean } | { ok: false; message: string }>;
};

export function createPushRoutes({
  pushStore,
  sendBotImage,
  getLocale,
  send,
  readBody,
  requireJson,
}: {
  pushStore: PushStoreLike;
  sendBotImage: (res: ServerResponse, image: Promise<Buffer | { png: Buffer; fallback: boolean }>) => Promise<void>;
  getLocale?: (req?: IncomingMessage) => string | Promise<string>;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
}) {
  const router = createRouter();

  router.get("/api/push", async ({ res, url }) => {
    // With ?endpoint=, also whether the gateway holds this device's subscription (it may have refused it).
    // With ?apnsToken=, the same for the iPhone app, and with &apnsOriginHash= only when the record
    // also names that address (a record without it reads as not registered, so the app registers
    // again). apnsConfigured tells the app whether to offer push.
    const endpoint = url.searchParams.get("endpoint");
    const apnsToken = url.searchParams.get("apnsToken");
    const apnsOriginHash = url.searchParams.get("apnsOriginHash") ?? undefined;
    return send(res, 200, {
      publicKey: await pushStore.publicKey(),
      devices: await pushStore.devices(),
      ...(endpoint ? { registered: await pushStore.has(endpoint) } : {}),
      apnsConfigured: pushStore.apnsConfigured(),
      apnsDevices: await pushStore.apnsDevices(),
      ...(apnsToken ? { apnsRegistered: await pushStore.hasApns(apnsToken.toLowerCase(), apnsOriginHash) } : {}),
    }, { "cache-control": "no-store" });
  });

  router.get(APP_BADGE_URL, async ({ res }) => {
    return await sendBotImage(res, appBadgePng());
  });

  router.get("/api/push/key", async ({ res }) => {
    return send(res, 200, { publicKey: await pushStore.publicKey() }, { "cache-control": "no-store" });
  });

  const testPayload = async (req: IncomingMessage): Promise<PushPayload> => {
    const locale = getLocale ? await Promise.resolve(getLocale(req)).catch(() => "en") : "en";
    return {
      title: locale === "en" ? "Threebot" : tr(locale, "push.test.title"),
      body: locale === "en" ? "Test notification" : tr(locale, "push.test.body"),
      tag: "test:notification",
      url: "/",
      icon: "/icon-192.png",
      timestamp: Date.now(),
    };
  };

  router.post("/api/push/test", async ({ req, res }) => {
    // Only the device that asks: the pane sends its own endpoint, and nothing is broadcast.
    requireJson(req);
    const endpoint = (await readBody(req))?.endpoint;
    if (typeof endpoint !== "string" || !endpoint) {
      return send(res, 400, { error: "This device has no push subscription." });
    }
    const result = await pushStore.send(await testPayload(req), { endpoint });
    return send(res, 200, result, { "cache-control": "no-store" });
  });

  router.post("/api/push/apns/register", async ({ req, res }) => {
    requireJson(req);
    const result = await pushStore.registerApns(await readBody(req));
    // 409 tells the app this gateway has no APNs key, so it offers the Home Screen web app instead.
    if (!result.ok) return send(res, result.unconfigured ? 409 : 400, { error: result.message, ...(result.unconfigured ? { apnsConfigured: false } : {}) });
    return send(res, 200, result, { "cache-control": "no-store" });
  });

  router.post("/api/push/apns/unregister", async ({ req, res }) => {
    requireJson(req);
    // A malformed token is refused; a valid one this gateway doesn't hold is already gone (200).
    const result = await pushStore.unregisterApns((await readBody(req))?.token);
    if (!result.ok) return send(res, 400, { error: result.message });
    return send(res, 200, result, { "cache-control": "no-store" });
  });

  router.post("/api/push/apns/presence", async ({ req, res }) => {
    requireJson(req);
    const body = await readBody(req);
    const result = await pushStore.apnsPresence(body?.token, body?.bot, body?.room, body?.thread);
    if (!result.ok) return send(res, 400, { error: result.message });
    return send(res, 200, result, { "cache-control": "no-store" });
  });

  router.post("/api/push/apns/test", async ({ req, res }) => {
    // Only the iPhone that asks, and only a token this gateway holds.
    requireJson(req);
    const token = (await readBody(req))?.token;
    if (typeof token !== "string" || !(await pushStore.hasApns(token.toLowerCase()))) {
      return send(res, 400, { error: "This iPhone is not registered for notifications." });
    }
    const result = await pushStore.send(await testPayload(req), { apnsToken: token.toLowerCase() });
    return send(res, 200, result, { "cache-control": "no-store" });
  });

  router.post("/api/push/subscribe", async ({ req, res }) => {
    requireJson(req);
    const body = await readBody(req);
    // The worker renewing a rotated subscription names the one it replaces: if that device turned
    // push off (the gateway forgot it), the renewal is refused instead of quietly turning it back on.
    const result = await pushStore.subscribe(body?.subscription, req.headers.origin, typeof body?.replaces === "string" ? body.replaces : undefined);
    if (!result.ok) return send(res, "off" in result ? 409 : 400, { error: result.message });
    return send(res, 200, result, { "cache-control": "no-store" });
  });

  router.post("/api/push/presence", async ({ req, res }) => {
    requireJson(req);
    const body = await readBody(req);
    const result = await pushStore.presence(body?.endpoint, body?.bot, body?.room, body?.thread);
    if (!result.ok) return send(res, 400, { error: result.message });
    return send(res, 200, result, { "cache-control": "no-store" });
  });

  router.post("/api/push/unsubscribe", async ({ req, res }) => {
    requireJson(req);
    return send(res, 200, await pushStore.unsubscribe((await readBody(req))?.endpoint), { "cache-control": "no-store" });
  });

  return { handle: router.handle };
}
