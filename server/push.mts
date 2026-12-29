// Web Push for the installed PWA and APNs for the native iPhone app: VAPID keys, browser
// subscriptions and iPhone device tokens live in one JSON file, and the gateway watches T3's thread
// shell for finished or waiting Bots. A push only says which Bot and a short preview; the actual
// conversation stays in T3.
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { generateVAPIDKeys, sendNotification, WebPushError } from "web-push";
import type { Bot } from "./main-bot.mts";
import type { T3Client } from "./t3rpc.mts";
import { isProjectEnrichmentSnapshot, type SharedT3Streams, type StreamHandleLike } from "./t3-observations.mts";
import { botIdentity } from "./bot-icons.mts";
import { tr } from "./i18n.mts";
import { effectiveAlerts, routineOwner, routinePlace, routineTag, type RoutineRecord } from "./routine-alerts.mts";
import { appRouteUrl } from "../shared/deep-link.mts";
import { draftRecipient, draftTag, type ReviewedAction } from "../shared/reviewed-actions.mts";
import { createThrottledLog } from "./t3-transient.mts";
import { singleFlight } from "./single-flight.mts";
import { apnsTokenGone, validApnsToken, type ApnsDevice, type ApnsEnvironment, type ApnsRequest, type ApnsResult } from "./apns.mts";

const MAX_SUBSCRIPTIONS = 20;
const MAX_ENDPOINT = 2_048;
// A device that is looking at a Bot says so every few seconds; the claim lapses on its own if the
// page goes away without saying goodbye.
const WATCHING_MS = 30_000;
// The contact that signs a push when no address of this install is known, as on a page opened at
// http://localhost. Apple refuses a localhost one (403 BadJwtToken), so it is the project's site.
const FALLBACK_SUBJECT = "https://threebot.dev";

export type PushSubscriptionRecord = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: string;
};

/** An iPhone running the native app, registered with its APNs device token. */
export type ApnsDeviceRecord = {
  token: string;
  /** Which APNs host the token belongs to: Debug builds get sandbox tokens. */
  environment: ApnsEnvironment;
  /** The gateway address the app registered from (see ORIGIN_HASH); older apps send none. */
  originHash?: string;
  createdAt: string;
};

type PushState = {
  vapid: { publicKey: string; privateKey: string };
  subscriptions: PushSubscriptionRecord[];
  /** Left out of the file while empty, so a Web Push-only gateway writes what it always wrote. */
  apns?: ApnsDeviceRecord[];
  /** The app's own address, learned from the browser that subscribed. Signs pushes when nothing is configured. */
  origin?: string;
};

export type PushPayload = {
  title: string;
  body: string;
  tag: string;
  url: string;
  /** The Bot this push is about. A room push leaves it out and sets `room` instead. */
  bot?: string;
  /** The room this push is about. A room push is held back on the device looking at that room. */
  room?: string;
  /** The speaking Bot slug inside a room push, so native notifications identify the speaker. */
  speaker?: string;
  /** Display name of the speaking Bot inside a room push. */
  speakerName?: string;
  /** The conversation this push is about, when it is not the Bot's chat. Presence is compared per thread. */
  thread?: string;
  /** The Bot's picture or drawn avatar, served by the gateway. */
  icon?: string;
  /** Android's monochrome status-bar icon: the Bot's silhouette, or Threebot's for a photo. */
  badge?: string;
  /** Small data: copies of icon and badge, shown when the device can't fetch them (offline, signed out). */
  iconData?: string;
  badgeData?: string;
  /** When the event happened, for clients that show it. */
  timestamp?: number;
  /** Monotonic gateway send timestamp so delayed resolutions never close a newer waiting notice. */
  sentAt?: number;
  /** "resolved" closes the notification with this tag instead of showing one (see quietClose). */
  kind?: "finished" | "waiting" | "failed" | "resolved";
  /** Re-alert an existing notification with the same tag (e.g. a new request arrived while waiting). */
  renotify?: boolean;
};

// What a presence report may name: a Bot reference as the page keeps it (a slug, or
// `archived:<thread id>`), a room id and a conversation. Anything else is a malformed report.
const BOT_VIEW = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,199}$/;
const ROOM_VIEW = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const THREAD_VIEW = /^[A-Za-z0-9][A-Za-z0-9:_.%-]{0,299}$/;

/**
 * What a device says it is looking at, as one key: a room, a conversation, or the Bot's chat. null
 * means nothing (looked away); undefined means the report is malformed. All of it arrives from the
 * page, so it is untrusted text and is compared, never used as a path. A room wins over a thread,
 * and a thread over the Bot's chat: a notice about another conversation must still arrive while the
 * user reads the Bot's main one.
 */
function viewKey(bot: unknown, room: unknown, thread: unknown): string | null | undefined {
  const absent = (value: unknown) => value === undefined || value === null || value === "";
  if (!absent(room) && !(typeof room === "string" && ROOM_VIEW.test(room))) return undefined;
  if (!absent(bot) && !(typeof bot === "string" && BOT_VIEW.test(bot))) return undefined;
  if (!absent(thread) && !(typeof thread === "string" && THREAD_VIEW.test(thread))) return undefined;
  if (typeof room === "string" && room) return `room:${room}`;
  if (typeof thread === "string" && thread) return `thread:${thread}`;
  return typeof bot === "string" && bot ? `bot:${bot}` : null;
}

type VapidDetails = { subject: string; publicKey: string; privateKey: string };
/** web-push waits forever by default, and one silent push service would hold up every device after it. */
const WEB_PUSH_TIMEOUT_MS = 10_000;
/** Ends a wait the socket's own timeout doesn't cover in one go, such as a stalled TLS handshake. */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("The push service did not answer in time")), ms); })]);
  } finally { clearTimeout(timer); }
}
type Sender = (subscription: PushSubscription, payload: string, options?: { TTL?: number; timeout?: number; urgency?: string; vapidDetails?: VapidDetails; topic?: string }) => Promise<unknown>;

function record(value: unknown): PushSubscriptionRecord | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (typeof candidate.endpoint !== "string" || candidate.endpoint.length > MAX_ENDPOINT) return null;
  let url: URL;
  try { url = new URL(candidate.endpoint); } catch { return null; }
  // Web Push endpoints are HTTPS. Allow the localhost form only for a browser test server.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname))) return null;
  if (typeof candidate.keys?.p256dh !== "string" || typeof candidate.keys?.auth !== "string") return null;
  if (candidate.keys.p256dh.length < 16 || candidate.keys.p256dh.length > 512 || candidate.keys.auth.length < 8 || candidate.keys.auth.length > 256) return null;
  return { endpoint: candidate.endpoint, keys: { p256dh: candidate.keys.p256dh, auth: candidate.keys.auth }, createdAt: "" };
}

/**
 * Which gateway address an iPhone registered from: the first 16 hex characters of the SHA-256 of
 * the address, as the app's avatar cache names it (`active-origin.txt`). Pushes carry it back so
 * the app never shows another gateway's avatar on this one's notice, nor opens or clears a notice
 * that came from another gateway.
 */
const ORIGIN_HASH = /^[0-9a-f]{16}$/u;

function apnsRecord(value: unknown): ApnsDeviceRecord | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as { token?: unknown; environment?: unknown; originHash?: unknown; createdAt?: unknown };
  if (!validApnsToken(candidate.token)) return null;
  if (candidate.environment !== "production" && candidate.environment !== "sandbox") return null;
  // A malformed origin is dropped, as from an older app: the device then gets pushes without one.
  const originHash = typeof candidate.originHash === "string" && ORIGIN_HASH.test(candidate.originHash) ? candidate.originHash : undefined;
  return { token: candidate.token, environment: candidate.environment, ...(originHash ? { originHash } : {}), createdAt: typeof candidate.createdAt === "string" ? candidate.createdAt : "" };
}

/** Presence and the send loop key every device the same way: a Web Push endpoint, or `apns:<token>`. */
const apnsKey = (token: string) => `apns:${token}`;

/**
 * Why a push was not delivered: the push service's status and, when its answer names one, its
 * reason, such as Apple's `{"reason":"BadJwtToken"}`. Goes to the log and to the Settings test.
 */
export function pushFailureReason(failure: unknown): string {
  if (!(failure instanceof WebPushError)) return failure instanceof Error ? failure.message : String(failure);
  const reason = serviceReason(failure.body);
  return reason ? `HTTP ${failure.statusCode} (${reason})` : `HTTP ${failure.statusCode}`;
}

/**
 * The `reason` or `message` of a JSON answer, or a plain-text answer. Another site's words on their
 * way to the log and the app: no markup, links, long token-like runs or control characters (a push
 * service must not be able to echo a subscription URL there, RFC 8030 section 8.5), and one short line.
 */
function serviceReason(body: unknown): string {
  if (typeof body !== "string" || body.length > 4096) return "";
  let text: unknown = body;
  try {
    const parsed = JSON.parse(body) as { reason?: unknown; message?: unknown } | null;
    text = parsed?.reason ?? parsed?.message;
  } catch { /* not JSON: the body itself */ }
  if (typeof text !== "string" || text.includes("<")) return "";
  return text
    .replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/https?:\/\/\S+/giu, "[link]")
    .replace(/[A-Za-z0-9._~+/=-]{32,}/gu, "[hidden]")
    .replace(/\s{2,}/gu, " ")
    .trim()
    .slice(0, 120);
}

/**
 * A contact a push service will accept: a mailto: or https: address on a real domain. Apple answers
 * 403 BadJwtToken to localhost, .local and bare host names, so those are not usable.
 */
export function usableSubject(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim();
  let host: string;
  if (/^mailto:/iu.test(text)) {
    const address = text.slice("mailto:".length);
    if (/[\s<>]/u.test(address) || address.split("@").length !== 2) return null;
    host = address.split("@")[1]!.toLowerCase();
  } else {
    let url: URL;
    try { url = new URL(text); } catch { return null; }
    if (url.protocol !== "https:") return null;
    host = url.hostname.toLowerCase();
  }
  if (!host.includes(".") || host === "localhost" || host.endsWith(".local") || host.endsWith(".localhost") || /^[\d.]+$/u.test(host) || host.includes(":")) return null;
  return /^mailto:/iu.test(text) ? text : new URL(text).origin;
}

// Push services take about 4 KB of payload; encryption adds about 100 bytes. The small embedded
// images go first when a message would not fit (the full-size URLs remain).
const MAX_PAYLOAD = 3_500;
const clipText = (text: string, length: number) => [...text].length > length ? [...text].slice(0, length - 1).join("") + "…" : text;
export function fitPayload(payload: PushPayload): PushPayload {
  const fits = (candidate: PushPayload) => Buffer.byteLength(JSON.stringify(candidate)) <= MAX_PAYLOAD;
  // Text gives way first, so the Bot's face stays; then the embedded images; then the text again.
  let fitted = fits(payload) ? payload : { ...payload, title: clipText(payload.title, 80), body: clipText(payload.body, 80) };
  for (const field of ["iconData", "badgeData"] as const) {
    if (fits(fitted)) return fitted;
    const { [field]: _dropped, ...rest } = fitted;
    fitted = rest;
  }
  return fits(fitted) ? fitted : { ...fitted, title: clipText(fitted.title, 24), body: clipText(fitted.body, 24) };
}

const hashedTag = (tag: string) => createHash("sha256").update(tag).digest("base64url").slice(0, 32);

/** The tag in the short form APNs collapses on and the native app matches: itself when it fits, else its hash. */
export function pushTopic(tag: string): string {
  return /^[A-Za-z0-9_-]{1,32}$/.test(tag) ? tag : hashedTag(tag);
}

/**
 * RFC 8030 Topic: while a device is offline, its push service keeps only the latest message with
 * this topic, so it wakes up with one notice instead of a burst. Always the tag's hash: Apple takes
 * only a topic that decodes as base64url and answers 400 BadWebPushTopic to the rest, such as any
 * text of 4n + 1 characters, so a Bot with a five or nine letter slug never notified Safari.
 */
export function webPushTopic(tag: string): string {
  return hashedTag(tag);
}

/**
 * Whether this push service may get a "resolved" push. Safari revokes a subscription after a few
 * pushes that show nothing and ignores tags (a replacement would stack), so a Safari device keeps the
 * stale notice until the app opens and clears it.
 */
export function quietClose(endpoint: string): boolean {
  try { return !/(^|\.)push\.apple\.com$/u.test(new URL(endpoint).hostname); } catch { return false; }
}

/** Firefox spends a quota on a push that shows nothing, so there a resolution always leaves a quiet notice. */
function mustShow(endpoint: string): boolean {
  try { return /(^|\.)push\.services\.mozilla\.com$/u.test(new URL(endpoint).hostname); } catch { return false; }
}

// APNs refuses a payload over 4 KB. Alerts carry text, routing, and an optional compact iconData fallback for the iOS Notification Service Extension.
const MAX_APNS_PAYLOAD = 4_096;
const APNS_TTL_S = 3_600;

/**
 * The APNs request for a push. A notice is an alert that replaces the earlier one with the same
 * tag (apns-collapse-id). "resolved" has nothing to show: iOS can't take back a
 * delivered notice from an alert push, and an empty alert would show a blank banner. So it goes as a
 * background push that wakes the app, which then removes the notice with that tag. iOS may delay or
 * drop background pushes (and never delivers them after a force quit), so a stale notice can stay
 * until the app opens, as on Safari.
 *
 * Both kinds carry the tag in its short form (pushTopic, the collapse id), so a resolution always
 * names the notice it takes back, and both stay within Apple's 4 KB. `originHash` is the address
 * the device registered from, when it sent one. Both also carry `sentAt` (`nowMs`, the gateway's
 * clock): the app compares a resolution's against the notice's own, so a phone clock hours ahead of
 * or behind the gateway's never keeps an older notice or takes back a newer one.
 */
export function apnsRequest(payload: PushPayload, nowMs = Date.now(), originHash?: string): ApnsRequest {
  const expiration = String(Math.floor(nowMs / 1000) + APNS_TTL_S);
  const tag = pushTopic(payload.tag);
  const origin = originHash && ORIGIN_HASH.test(originHash) ? { originHash } : {};
  const fits = (json: string) => Buffer.byteLength(json) <= MAX_APNS_PAYLOAD;
  if (payload.kind === "resolved") {
    // `sentAt`: iOS may hold a background push for a while. The app removes only notices delivered
    // before this, so a late resolution never takes back a newer request in the same conversation.
    // The app needs only kind, tag and sentAt; the route goes first when the payload is too big.
    const body = (route: boolean) => JSON.stringify({
      aps: { "content-available": 1 },
      ...(route && payload.bot ? { bot: payload.bot } : {}),
      ...(route && payload.room ? { room: payload.room } : {}),
      ...(route && payload.thread ? { thread: payload.thread } : {}),
      tag,
      kind: "resolved",
      sentAt: nowMs,
      ...origin,
    });
    const full = body(true);
    return {
      headers: { "apns-push-type": "background", "apns-priority": "5", "apns-expiration": expiration },
      body: fits(full) ? full : body(false),
    };
  }
  const threadId = payload.room ? `room:${payload.room}` : payload.bot ? `bot:${payload.bot}` : undefined;
  const body = (title: string, text: string, includeIconData: boolean, compactRoute = false) => JSON.stringify({
    aps: {
      alert: { title, body: text },
      sound: "default",
      "mutable-content": 1,
      ...(threadId ? { "thread-id": threadId } : {}),
    },
    // Compacted: no url, so the app rebuilds the Bot or room route from what is left.
    ...(!compactRoute && payload.url ? { url: payload.url } : {}),
    ...(payload.bot ? { bot: payload.bot } : {}),
    ...(payload.room ? { room: payload.room } : {}),
    ...(!compactRoute && payload.thread ? { thread: payload.thread } : {}),
    tag,
    ...(!compactRoute && payload.speaker ? { speaker: payload.speaker } : {}),
    ...(!compactRoute && payload.speakerName ? { speakerName: payload.speakerName } : {}),
    ...(payload.kind ? { kind: payload.kind } : {}),
    sentAt: nowMs,
    ...origin,
    ...(includeIconData && payload.iconData ? { iconData: payload.iconData } : {}),
  });
  // Over 4 KB: the embedded iconData goes first (the app's own avatar cache usually has the face),
  // then the text is clipped, then the routing is compacted to the Bot or room.
  let json = body(payload.title, payload.body, true);
  for (const [length, compactRoute] of [
    [null, false],
    [80, false],
    [24, false],
    [24, true],
  ] as Array<[number | null, boolean]>) {
    if (fits(json)) break;
    json = body(
      length === null ? payload.title : clipText(payload.title, length),
      length === null ? payload.body : clipText(payload.body, length),
      false,
      compactRoute,
    );
  }
  if (!fits(json)) {
    json = JSON.stringify({
      aps: { alert: { title: clipText(payload.title, 24), body: clipText(payload.body, 24) }, sound: "default" },
      url: "/",
      tag,
      sentAt: nowMs,
      ...origin,
    });
  }
  return {
    headers: { "apns-push-type": "alert", "apns-priority": "10", "apns-expiration": expiration, "apns-collapse-id": tag },
    body: json,
  };
}

/** What the push store needs from APNs: the app it sends for, and a sender (createApnsClient's). */
export type ApnsSender = { bundleId: string; send: (device: ApnsDevice, request: ApnsRequest) => Promise<ApnsResult> };

/** VAPID keys and push subscriptions. The private key never leaves this file or the server. */
export function createPushStore({
  file,
  subject = process.env.VAPID_SUBJECT,
  appUrl = process.env.APP_URL,
  sender = sendNotification as unknown as Sender,
  generateKeys = generateVAPIDKeys,
  now = () => new Date(),
  maskText,
  locale,
  apns = null,
  webTimeoutMs = WEB_PUSH_TIMEOUT_MS,
}: {
  file: string;
  /** VAPID_SUBJECT. Used as given when set; otherwise the app's own address signs the push, or the project's site when that is local. */
  subject?: string;
  appUrl?: string;
  sender?: Sender;
  generateKeys?: () => { publicKey: string; privateKey: string };
  now?: () => Date;
  /** Optional full-surface secret masker applied to outgoing push titles and bodies. */
  maskText?: (text: string) => string;
  /** Optional locale resolver for translated error notices (defaults to `"en"`). */
  locale?: () => string | null | undefined | Promise<string | null | undefined>;
  /** APNs for the native iPhone app; null (the default) when it is not configured. */
  apns?: ApnsSender | null;
  /** The longest one browser's push service may hold up the next. */
  webTimeoutMs?: number;
}) {
  let state: PushState | null = null;
  let writes = Promise.resolve();
  const watching = new Map<string, { view: string; until: number }>();
  const resolveLocale = async (): Promise<string> => (locale ? (await Promise.resolve(locale()).catch(() => "en")) ?? "en" : "en");
  // iPhone registrations and unregistrations apply one at a time, in the order they came in, so an
  // older registration can never land after a later unregister and bring the token back.
  let apnsMutations: Promise<unknown> = Promise.resolve();
  function apnsMutation<T>(change: () => Promise<T>): Promise<T> {
    const result = apnsMutations.catch(() => {}).then(change);
    apnsMutations = result;
    return result;
  }

  // Concurrent first reads share one, so two can't each make their own keys.
  const load = singleFlight(readState);
  async function readState(): Promise<PushState> {
    if (state) return state;
    let parsed: Partial<PushState> | null = null;
    try { parsed = JSON.parse(await fs.readFile(file, "utf8")) as Partial<PushState>; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("push: couldn't read its store", error);
    }
    const keys = parsed?.vapid && typeof parsed.vapid.publicKey === "string" && typeof parsed.vapid.privateKey === "string"
      ? parsed.vapid : generateKeys();
    const subscriptions = Array.isArray(parsed?.subscriptions)
      ? parsed.subscriptions.map(record).filter((item): item is PushSubscriptionRecord => item !== null).map((item) => ({ ...item, createdAt: item.createdAt || now().toISOString() })).slice(0, MAX_SUBSCRIPTIONS)
      : [];
    const origin = usableSubject(parsed?.origin);
    // Kept even while APNs is unconfigured, so a gateway restarted without its key forgets no iPhone.
    const devices = Array.isArray(parsed?.apns)
      ? parsed.apns.map(apnsRecord).filter((item): item is ApnsDeviceRecord => item !== null).map((item) => ({ ...item, createdAt: item.createdAt || now().toISOString() })).slice(0, MAX_SUBSCRIPTIONS)
      : [];
    state = { vapid: keys, subscriptions, ...(origin ? { origin } : {}), ...(devices.length ? { apns: devices } : {}) };
    await save();
    return state;
  }

  function save(): Promise<void> {
    writes = writes.catch(() => {}).then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const snapshot = state && !state.apns?.length ? (({ apns: _empty, ...rest }) => rest)(state) : state;
      await fs.writeFile(`${file}.tmp`, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
      await fs.rename(`${file}.tmp`, file);
    });
    return writes;
  }

  return {
    async publicKey(): Promise<string> {
      return (await load()).vapid.publicKey;
    },

    /** How many browsers/devices have a subscription. */
    async devices(): Promise<number> {
      return (await load()).subscriptions.length;
    },

    /** Whether this exact endpoint is subscribed here (a refused registration is not). */
    async has(endpoint: unknown): Promise<boolean> {
      return typeof endpoint === "string" && (await load()).subscriptions.some((subscription) => subscription.endpoint === endpoint);
    },

    /**
     * `replaces`: the worker renewing a rotated subscription. The check and the swap happen in one
     * step: if that endpoint is gone (the device turned push off), the renewal is refused.
     */
    async subscribe(value: unknown, origin?: unknown, replaces?: string): Promise<{ ok: true; subscriptions: number } | { ok: false; message: string; off?: true }> {
      const item = record(value);
      if (!item) return { ok: false, message: tr(await resolveLocale(), "gateway.error.pushInvalidSubscription") };
      const current = await load();
      if (replaces !== undefined && !current.subscriptions.some((subscription) => subscription.endpoint === replaces)) {
        return { ok: false, message: tr(await resolveLocale(), "gateway.error.pushOffOnDevice"), off: true };
      }
      const from = usableSubject(origin);
      if (from) current.origin = from;
      const others = current.subscriptions.filter((subscription) => subscription.endpoint !== item.endpoint && subscription.endpoint !== replaces);
      if (others.length >= MAX_SUBSCRIPTIONS) {
        return { ok: false, message: tr(await resolveLocale(), "gateway.error.pushMaxDevices") };
      }
      if (replaces !== undefined && replaces !== item.endpoint) watching.delete(replaces);
      current.subscriptions = [...others, { ...item, createdAt: now().toISOString() }];
      await save();
      return { ok: true, subscriptions: current.subscriptions.length };
    },

    async unsubscribe(endpoint: unknown): Promise<{ ok: true; subscriptions: number }> {
      const current = await load();
      if (typeof endpoint === "string") {
        current.subscriptions = current.subscriptions.filter((subscription) => subscription.endpoint !== endpoint);
        watching.delete(endpoint);
      }
      await save();
      return { ok: true, subscriptions: current.subscriptions.length };
    },

    /**
     * A device says which room, conversation or Bot's chat it has open and in focus, or nothing
     * when it looks away. A push about that same thing is not sent to that device: the browser
     * must show every push it receives (Safari drops a subscription after three it didn't show),
     * so what is already on screen isn't sent. A room wins over a thread, and a thread over the Bot.
     */
    async presence(endpoint: unknown, bot: unknown, room: unknown = null, thread: unknown = null): Promise<{ ok: true; watching: boolean } | { ok: false; message: string }> {
      const view = viewKey(bot, room, thread);
      if (view === undefined) return { ok: false, message: tr(await resolveLocale(), "gateway.error.pushInvalidPresence") };
      const current = await load();
      if (typeof endpoint !== "string" || !current.subscriptions.some((subscription) => subscription.endpoint === endpoint)) return { ok: true, watching: false };
      if (!view) {
        watching.delete(endpoint);
        return { ok: true, watching: false };
      }
      watching.set(endpoint, { view, until: now().getTime() + WATCHING_MS });
      return { ok: true, watching: true };
    },

    /** Whether this gateway can send to the iPhone app (APNS_* are set and the key loaded). */
    apnsConfigured(): boolean {
      return apns !== null;
    },

    /** How many iPhones have registered the native app. */
    async apnsDevices(): Promise<number> {
      return (await load()).apns?.length ?? 0;
    },

    /**
     * Whether this gateway holds the token. With `originHash`, only when the record also carries that
     * same address: a record from before the app sent one, or from another address of this gateway,
     * answers false, so the app registers again and the record gains the address its pushes need.
     */
    async hasApns(token: unknown, originHash?: unknown): Promise<boolean> {
      if (!validApnsToken(token)) return false;
      if (originHash !== undefined && (typeof originHash !== "string" || !ORIGIN_HASH.test(originHash))) return false;
      return !!(await load()).apns?.some((device) => device.token === token && (originHash === undefined || device.originHash === originHash));
    },

    /**
     * The iPhone app registers its device token. The app names its bundle ID so a build signed for
     * another app ID is refused with a clear reason instead of failing at Apple (DeviceTokenNotForTopic).
     */
    async registerApns(value: unknown): Promise<{ ok: true; devices: number } | { ok: false; message: string; unconfigured?: true }> {
      // The locale is looked up only for a refusal, outside the queue: a slow lookup must never hold
      // a registration back until after an unregister that came later.
      type Refusal = { key: Parameters<typeof tr>[1]; vars?: Parameters<typeof tr>[2]; unconfigured?: true };
      const outcome = await apnsMutation(async (): Promise<{ ok: true; devices: number } | Refusal> => {
        if (!apns) return { key: "gateway.error.apnsUnconfigured", unconfigured: true };
        const body = (value && typeof value === "object" ? value : {}) as { token?: unknown; environment?: unknown; bundleId?: unknown; originHash?: unknown };
        const item = apnsRecord({ token: typeof body.token === "string" ? body.token.toLowerCase() : body.token, environment: body.environment });
        if (!item) return { key: "gateway.error.apnsInvalidToken" };
        // Optional (older apps send none), but never quietly dropped when it is malformed: the
        // device would then get pushes its app can't tie to this gateway.
        if (body.originHash !== undefined && (typeof body.originHash !== "string" || !ORIGIN_HASH.test(body.originHash))) {
          return { key: "gateway.error.apnsInvalidOrigin" };
        }
        if (body.bundleId !== undefined && body.bundleId !== apns.bundleId) {
          return { key: "gateway.error.apnsWrongApp", vars: { bundleId: apns.bundleId } };
        }
        const current = await load();
        const others = (current.apns ?? []).filter((device) => device.token !== item.token);
        if (others.length >= MAX_SUBSCRIPTIONS) return { key: "gateway.error.pushMaxDevices" };
        const originHash = typeof body.originHash === "string" ? { originHash: body.originHash } : {};
        current.apns = [...others, { ...item, ...originHash, createdAt: now().toISOString() }];
        await save();
        return { ok: true, devices: current.apns.length };
      });
      if ("ok" in outcome) return outcome;
      return { ok: false, message: tr(await resolveLocale(), outcome.key, outcome.vars), ...(outcome.unconfigured ? { unconfigured: true as const } : {}) };
    },

    /**
     * The iPhone app stops getting this gateway's pushes. A malformed or missing token is refused
     * before anything is written; a valid token this gateway doesn't hold is already gone, so that
     * succeeds too.
     */
    async unregisterApns(token: unknown): Promise<{ ok: true; devices: number } | { ok: false; message: string }> {
      const lower = typeof token === "string" ? token.toLowerCase() : token;
      if (!validApnsToken(lower)) return { ok: false, message: tr(await resolveLocale(), "gateway.error.apnsInvalidToken") };
      return apnsMutation(async () => {
        const current = await load();
        current.apns = (current.apns ?? []).filter((device) => device.token !== lower);
        watching.delete(apnsKey(lower));
        await save();
        return { ok: true as const, devices: current.apns?.length ?? 0 };
      });
    },

    /** The iPhone app's presence report: the same rule as a browser's, keyed by its device token. */
    async apnsPresence(token: unknown, bot: unknown, room: unknown = null, thread: unknown = null): Promise<{ ok: true; watching: boolean } | { ok: false; message: string }> {
      const lower = typeof token === "string" ? token.toLowerCase() : token;
      if (!validApnsToken(lower)) return { ok: false, message: tr(await resolveLocale(), "gateway.error.apnsInvalidToken") };
      const view = viewKey(bot, room, thread);
      if (view === undefined) return { ok: false, message: tr(await resolveLocale(), "gateway.error.pushInvalidPresence") };
      if (!(await load()).apns?.some((device) => device.token === lower)) return { ok: true, watching: false };
      if (!view) {
        watching.delete(apnsKey(lower));
        return { ok: true, watching: false };
      }
      watching.set(apnsKey(lower), { view, until: now().getTime() + WATCHING_MS });
      return { ok: true, watching: true };
    },

    /**
     * Fans a push out to every Web Push subscription and every iPhone. `endpoint` or `apnsToken`
     * names the one device a Settings test is for; nothing else is sent then. `error` carries the
     * first failure reason (such as APNs's BadDeviceToken) so the test can show it.
     */
    async send(message: PushPayload, options?: { endpoint?: string; apnsToken?: string }): Promise<{ sent: number; removed: number; watching: number; error?: string }> {
      const masked: PushPayload = maskText
        ? { ...message, title: maskText(message.title), body: maskText(message.body), ...(message.speakerName ? { speakerName: maskText(message.speakerName) } : {}) }
        : message;
      const payload = fitPayload(masked);
      const current = await load();
      const none: { sent: number; removed: number; watching: number; error?: string } = { sent: 0, removed: 0, watching: 0 };
      // Side by side: a browser push service that stalls must not hold back the iPhones, or the reverse.
      const [web, iphone] = await Promise.all([
        options?.apnsToken ? none : sendWeb(current, payload, options?.endpoint),
        options?.endpoint ? none : sendApns(current, masked, options?.apnsToken),
      ]);
      const error = web.error ?? iphone.error;
      return { sent: web.sent + iphone.sent, removed: web.removed + iphone.removed, watching: web.watching + iphone.watching, ...(error ? { error } : {}) };
    },
  };

  /** Whether a device has this push's room, conversation or Bot on screen; a lapsed claim is dropped. */
  function onScreen(key: string, payload: PushPayload, time: number): boolean {
    // A push is about one thing: a room, a conversation, or a Bot. With none there is nothing to hold back.
    const target = payload.room ? `room:${payload.room}` : payload.thread ? `thread:${payload.thread}` : payload.bot ? `bot:${payload.bot}` : null;
    const seen = watching.get(key);
    if (seen && seen.until <= time) {
      watching.delete(key);
      return false;
    }
    // A resolution is not held back: a device that just looked away may still show the notice.
    return !!target && seen?.view === target && payload.kind !== "resolved";
  }

  async function sendWeb(current: PushState, payload: PushPayload, onlyEndpoint?: string): Promise<{ sent: number; removed: number; watching: number; error?: string }> {
    if (!current.subscriptions.length) return { sent: 0, removed: 0, watching: 0 };
    // The app's own address when nothing is configured, or the project's when even that is local.
    const vapidDetails = { subject: subject?.trim() || usableSubject(appUrl) || current.origin || FALLBACK_SUBJECT, publicKey: current.vapid.publicKey, privateKey: current.vapid.privateKey };
    let sent = 0;
    let skipped = 0;
    let error: string | undefined;
    // Sends await the network: the live list may change meanwhile (an unsubscribe, a new device),
    // so iterate a copy, skip what was removed, and prune only the endpoints that are gone.
    const gone = new Set<PushSubscriptionRecord>();
    const time = now().getTime();
    for (const { endpoint } of [...current.subscriptions]) {
      // The record as it is now: removed meanwhile (skip it), or replaced by a fresh registration.
      const subscription = current.subscriptions.find((record) => record.endpoint === endpoint);
      if (!subscription) continue;
      // The Settings test names the device that asked; every other subscription stays untouched.
      if (onlyEndpoint && subscription.endpoint !== onlyEndpoint) continue;
      if (payload.kind === "resolved" && !quietClose(subscription.endpoint)) continue;
      if (onScreen(subscription.endpoint, payload, time)) {
        skipped += 1;
        continue;
      }
      try {
        // The same topic as the "waiting" push it answers: a device that was offline gets only this one.
        await within(webTimeoutMs, sender(subscription as unknown as PushSubscription, JSON.stringify(payload.kind === "resolved" && mustShow(subscription.endpoint) ? { ...payload, show: true } : payload), { TTL: 3_600, timeout: webTimeoutMs, urgency: payload.kind === "resolved" ? "normal" : "high", vapidDetails, topic: webPushTopic(payload.tag) }));
        sent += 1;
      } catch (failure) {
        const status = failure instanceof WebPushError ? failure.statusCode : 0;
        if (status === 404 || status === 410) {
          gone.add(subscription);
        } else {
          const reason = pushFailureReason(failure);
          error ??= reason;
          console.error("push: send failed", reason);
        }
      }
    }
    if (gone.size > 0) {
      // Only the records that failed: a registration made since then is a new, working one.
      current.subscriptions = current.subscriptions.filter((subscription) => !gone.has(subscription));
      // Presence goes with the endpoint, unless the device registered it again meanwhile.
      for (const { endpoint } of gone) if (!current.subscriptions.some((record) => record.endpoint === endpoint)) watching.delete(endpoint);
      await save();
    }
    return { sent, removed: gone.size, watching: skipped, ...(error ? { error } : {}) };
  }

  /**
   * The same for iPhones, but every request goes out at once: each waits up to APNs's own timeout,
   * so an outage with 20 iPhones holds the caller (a room turn, say) for one timeout, not twenty.
   * Apple's 410 Unregistered or 400 BadDeviceToken forgets the token. The first error is reported in
   * device order, and the gone tokens are pruned once, after every request has settled.
   */
  async function sendApns(current: PushState, payload: PushPayload, onlyToken?: string): Promise<{ sent: number; removed: number; watching: number; error?: string }> {
    if (!apns || !current.apns?.length) return { sent: 0, removed: 0, watching: 0 };
    const client = apns;
    const time = now().getTime();
    // One request per gateway address the iPhones registered from: each carries its own originHash.
    const requests = new Map<string, ApnsRequest>();
    const requestFor = (originHash = "") => {
      let request = requests.get(originHash);
      if (!request) requests.set(originHash, request = apnsRequest(payload, time, originHash || undefined));
      return request;
    };
    let skipped = 0;
    const targets: ApnsDeviceRecord[] = [];
    for (const device of current.apns) {
      if (onlyToken && device.token !== onlyToken.toLowerCase()) continue;
      if (onScreen(apnsKey(device.token), payload, time)) {
        skipped += 1;
        continue;
      }
      targets.push(device);
    }
    const results = await Promise.allSettled(targets.map(async (device) => client.send(device, requestFor(device.originHash))));
    const gone = new Set<ApnsDeviceRecord>();
    let sent = 0;
    let error: string | undefined;
    results.forEach((outcome, index) => {
      const device = targets[index]!;
      if (outcome.status === "rejected") {
        const message = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        error ??= message;
        console.error("push: APNs send failed", message);
        return;
      }
      const result = outcome.value;
      if (result.status === 200) sent += 1;
      else if (apnsTokenGone(result)) {
        // Forgotten, and the reason kept: a Settings test then says why nothing arrived.
        gone.add(device);
        error ??= result.reason ?? `HTTP ${result.status}`;
      } else {
        error ??= result.reason ?? `HTTP ${result.status}`;
        console.error("push: APNs refused", result.status, result.reason ?? "");
      }
    });
    let removed = 0;
    if (gone.size > 0) {
      // Only the records that failed: a token registered again meanwhile is a new record and stays.
      const before = current.apns ?? [];
      const kept = before.filter((device) => !gone.has(device));
      removed = before.length - kept.length;
      if (removed > 0) {
        current.apns = kept;
        for (const { token } of gone) if (!current.apns.some((record) => record.token === token)) watching.delete(apnsKey(token));
        await save();
      }
    }
    return { sent, removed, watching: skipped, ...(error ? { error } : {}) };
  }
}

type ShellThread = {
  id: string;
  projectId?: string | null;
  status: string;
  activityRunStatus?: string | null;
  pendingRuntimeRequest?: unknown;
  pendingRuntimeRequests?: unknown;
  pendingQuestionRequestIds?: unknown;
  pendingRequestCount?: unknown;
  archivedAt?: string | null;
  snoozedUntil?: string | null;
  lineage?: { rootThreadId?: string | null; parentThreadId?: string | null; relationshipToParent?: string | null; sideChat?: boolean; workflowStep?: boolean } | null;
  latestRunStartedAt?: string | null;
  latestRunRequestedAt?: string | null;
  latestUserMessageAt?: string | null;
  updatedAt?: string | null;
};

/** The newest visible item of a thread, as the app's own preview reports it. */
export type PushPreview = { role: string; text: string; at: string | null; routine?: { taskId: string; runId: string }; pass?: true; pendingCard?: { id: string; type: string }; pendingRequestIds?: string[] };

/** What became of a draft that no longer waits, in the words its card uses; null while it still does. */
function draftOutcome({ state, content }: ReviewedAction) {
  switch (state) {
    case "sent": return content.kind === "bot" ? "draft.sent" : "draft.accepted";
    case "declined": return "draft.declined";
    case "external": return "draft.external";
    case "unknown": return "draft.unknown";
    default: return null;
  }
}

/** What the gateway's task subscription says about a routine, as far as alerts read it. */
type RoutineTask = { id: string; title: string; projectId?: string | null; threadId?: string | null; threadMode?: string | null; lastRunAt?: string | null; lastRunStatus?: string | null; lastRunQueued?: boolean; lastRunInProgress?: boolean };
type RoutineMatch = { task: RoutineTask; bot: Bot; place: "chat" | "own" | "new"; alerts: ReturnType<typeof effectiveAlerts> };
type TaskEvent = { tasks?: RoutineTask[] };

type ShellEvent = {
  kind: string;
  resolvedRepositoryIdentityRoots?: unknown;
  snapshot?: { threads?: ShellThread[] };
  thread?: ShellThread;
  threadId?: string;
  location?: string;
};

const ACTIVE = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const MAX_ANNOUNCED_PENDING_PER_THREAD = 64;
const USER_FACING_REQUEST_KINDS = new Set([
  "user_input",
  "command",
  "file-change",
  "file_change",
  "file-read",
  "file_read",
  "permission",
  "mcp-elicitation",
  "mcp_elicitation",
  "approval",
  "secret",
  "auth_refresh",
]);

function isUserFacingPendingShellRequest(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const req = value as { kind?: unknown; status?: unknown; responseCapability?: { type?: unknown } | null };
  if (req.status !== undefined && req.status !== "pending") return false;
  if (req.responseCapability?.type === "not_resumable") return false;
  return typeof req.kind !== "string" || !req.kind || USER_FACING_REQUEST_KINDS.has(req.kind);
}

/** The request a waiting thread asks about, so its notice opens on that card. */
function pendingRequestId(thread: ShellThread): string | null {
  const request = thread.pendingRuntimeRequest;
  if (!isUserFacingPendingShellRequest(request)) return null;
  return typeof request === "object" && request !== null && "id" in request && typeof request.id === "string" && request.id ? request.id : null;
}

/** All user-facing pending request ids reported by a shell thread, deduplicated in order. */
function pendingRequestIds(thread: ShellThread | undefined): string[] {
  if (!thread || thread.archivedAt) return [];
  const ids: string[] = [];
  const add = (id: unknown) => {
    if (typeof id === "string" && id && !ids.includes(id)) ids.push(id);
  };
  add(pendingRequestId(thread));
  if (Array.isArray(thread.pendingRuntimeRequests)) {
    for (const item of thread.pendingRuntimeRequests) {
      if (isUserFacingPendingShellRequest(item) && "id" in (item as object)) add((item as { id?: unknown }).id);
    }
  }
  if (Array.isArray(thread.pendingQuestionRequestIds)) {
    for (const id of thread.pendingQuestionRequestIds) add(id);
  }
  return ids;
}

function hasPendingRequest(thread: ShellThread | undefined): boolean {
  if (!thread || thread.archivedAt) return false;
  return isUserFacingPendingShellRequest(thread.pendingRuntimeRequest) || pendingRequestIds(thread).length > 0;
}

function boundPendingSet(set: Set<string>, keep?: ReadonlySet<string>) {
  while (set.size > MAX_ANNOUNCED_PENDING_PER_THREAD) {
    let evicted = false;
    for (const id of set) {
      if (!keep?.has(id)) {
        set.delete(id);
        evicted = true;
        break;
      }
    }
    if (!evicted) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }
}

/**
 * A notification that needs the user belongs to one conversation. A completion stays one per Bot:
 * three finished runs leave one updated notification, not three.
 */
export function waitingTag(slug: string, threadId: string): string {
  return `waiting:${slug}:${threadId}`;
}

/**
 * Watch T3's shell stream and turn transitions into pushes. The first snapshot only seeds state.
 * The rules are the page's own (notifyIfNeeded in web/src/store.ts), so a phone hears what the open
 * app would have said: a Bot's main conversation finishing or asking for the user, a side chat
 * asking for the user, and a routine when its per-routine alert says so. Subagents and snoozed
 * threads stay quiet. With `routines`, a second subscription carries T3's tasks (the only
 * scheduler) so a run can be attributed to its routine without polling or reading every thread.
 */
export function createPushNotifier({
  connect,
  streams,
  bots,
  send,
  preview,
  routines,
  maskText,
  locale,
  retryMs = 5_000,
  maxRetryMs = 60_000,
  firstRetryMs = 250,
  stableConnectionMs = 10_000,
  random = Math.random,
  onRetryWait,
  log = (line: string) => console.log(line),
  now = () => new Date(),
}: {
  connect: () => Promise<T3Client>;
  /** Optional shared persistent local T3 streams (shared with routine history). */
  streams?: Pick<SharedT3Streams, "subscribeShell" | "subscribeTasks">;
  bots: () => Promise<Bot[]>;
  send: (payload: PushPayload) => Promise<unknown>;
  preview?: (threadId: string, stamp: string | null) => Promise<PushPreview | null>;
  /** Routine records from the gateway's store. Without it, routines stay on the old Bot-only path. */
  routines?: { alerts: (taskId: string) => Promise<RoutineRecord | null> };
  /** Optional full-surface secret masker applied to reply previews before truncation. */
  maskText?: (text: string) => string;
  /** Optional locale resolver for localized push copy (defaults to `"en"`). */
  locale?: () => string | null | undefined | Promise<string | null | undefined>;
  /** The quick retries after a drop are capped here; while T3 stays away they slow down to `maxRetryMs`. */
  retryMs?: number;
  maxRetryMs?: number;
  /** The first wait after a drop, before jitter (250 to 500 ms by default); it doubles per failed try. */
  firstRetryMs?: number;
  /**
   * A connection that lived this long after its snapshot, or delivered a live event, was healthy:
   * the next drop starts the quick retries over. One that drops right after its snapshot keeps
   * backing off, so a crash-looping T3 is not hit every 250 to 500 ms.
   */
  stableConnectionMs?: number;
  random?: () => number;
  /** Told each reconnect wait, which the log no longer lists one by one. */
  onRetryWait?: (ms: number) => void;
  log?: (line: string) => void;
  now?: () => Date;
}) {
  const streamLog = createThrottledLog(log, { now: () => now().getTime() });
  /** Reconnects since the streams last carried an event. */
  let failures = 0;
  const resolveLocale = async (): Promise<string> => (locale ? (await Promise.resolve(locale()).catch(() => "en")) ?? "en" : "en");
  const previous = new Map<string, ShellThread>();
  /** Pending request IDs already seen/announced per waiting thread, cleared once all resolve. */
  const announcedPending = new Map<string, Set<string>>();
  /** Threads whose last notice was a sent `resolved`: closing them again is a no-op until they wait again. */
  const closedNotices = new Set<string>();
  /** Threads whose last notice was a sent question (not a card, which the shell never reports). */
  const openQuestions = new Set<string>();
  const noteWaiting = (threadId: string, card: boolean) => {
    closedNotices.delete(threadId);
    if (card) openQuestions.delete(threadId);
    else openQuestions.add(threadId);
  };
  /** A thread that is gone keeps its notice state until the work already queued for it has used it. */
  const forgetNotice = (threadId: string) => inOrder(threadId, async () => {
    if (previous.has(threadId)) return;
    closedNotices.delete(threadId);
    openQuestions.delete(threadId);
  });
  /** Tasks from T3's own subscription; empty until it answers, so no routine is invented. */
  let routineTasks: RoutineTask[] = [];
  /** The last routine notice per conversation, so an answer can close it after the wait is gone. */
  const routineThreads = new Map<string, { bot: string; title: string }>();
  /** The last task dispatch state; a failed dispatch is only news when it changes here. */
  const taskStates = new Map<string, string>();
  let stopped = false;
  let stream: StreamHandleLike | null = null;
  let taskStream: StreamHandleLike | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wakeRetry: (() => void) | null = null;
  let started: Promise<void> | null = null;
  /** When the streams last dropped; the next snapshot catches up on what changed since. Null on the first connection. */
  let droppedAt: number | null = null;
  /** A snapshot arrived since the process started (so there is a baseline to catch up against). */
  let seeded = false;
  /** What the first snapshot after a drop caught up on, for the line that says the streams are back. */
  let gap: { ms: number; notices: number } | null = null;
  /** Retries since a connection was last healthy (see stableConnectionMs); the first after a drop waits the shortest. */
  let retries = 0;
  /** When the last shell event arrived. A half-open socket goes quiet well before it closes. */
  let lastEventAt: number | null = null;
  const QUICK_RETRIES = 6;
  const stamp = () => now().toISOString();
  let lastNoticeClock = 0;
  const nextNoticeAt = () => (lastNoticeClock = Math.max(now().getTime(), lastNoticeClock + 1));

  const sideChat = (thread: ShellThread) => thread.lineage?.sideChat === true;
  const childThread = (thread: ShellThread) => sideChat(thread) || !!thread.lineage?.parentThreadId || thread.lineage?.relationshipToParent === "subagent" || thread.lineage?.workflowStep === true;
  const taskMode = (task: RoutineTask) => task.threadMode ?? (task.threadId === null ? "new_thread" : "continue");

  /** The Bot a thread notifies for. `any`: also a hidden or muted Bot, whose earlier notice still needs clearing. */
  async function ownerFor(thread: ShellThread, any = false): Promise<Bot | null> {
    const mainThreadId = sideChat(thread) ? thread.lineage?.parentThreadId : thread.id;
    if (!mainThreadId) return null;
    return (await bots()).find((bot) => (any || (!bot.hidden && bot.notifications !== false)) && bot.mainThreadId === mainThreadId) ?? null;
  }

  /** Tasks T3 bound to this exact conversation. A new-thread task has no thread until it runs. */
  const boundTasks = (thread: ShellThread) => routineTasks.filter((task) => task.threadId === thread.id && taskMode(task) !== "new_thread");

  /** Whether any routine could own this thread: bound to it, or a new thread in its project. */
  const routineCandidate = (thread: ShellThread) => boundTasks(thread).length > 0
    || routineTasks.some((task) => taskMode(task) === "new_thread" && task.projectId === thread.projectId);

  /**
   * Whether a waiting request needs a projection read to know if a routine owns it. Only an
   * explicit preference can change what this feature does, so an untouched install pays nothing.
   */
  async function needsWaitingEvidence(thread: ShellThread): Promise<boolean> {
    if (!routines) return false;
    for (const task of boundTasks(thread)) {
      const record = await routines.alerts(task.id).catch(() => null);
      if (record?.alerts && typeof record.alerts.waiting === "boolean") return true;
    }
    for (const task of routineTasks.filter((task) => taskMode(task) === "new_thread" && task.projectId === thread.projectId)) {
      const record = await routines.alerts(task.id).catch(() => null);
      if (record?.alerts?.waiting === true) return true;
    }
    return false;
  }

  /**
   * The routine that owns a run, or null. An explicit link wins; a single bound task is proof;
   * a new-thread run must carry T3's own `scheduledTaskId` evidence. Subagents never qualify.
   */
  async function routineFor(thread: ShellThread, evidence: PushPreview["routine"] | null, any = false): Promise<RoutineMatch | null> {
    if (!routines || childThread(thread)) return null;
    const evidenceTask = evidence ? routineTasks.find((entry) => entry.id === evidence.taskId) ?? null : null;
    // Only T3's scheduledTaskId evidence ties the run to a routine. A task bound to the thread is
    // not proof: the user can chat in that conversation themselves, and that turn is not a result.
    if (!evidenceTask) return null;
    // A task from another project is not evidence for this conversation, whatever the projection says.
    if (evidenceTask.projectId && thread.projectId && evidenceTask.projectId !== thread.projectId) return null;
    const record = await routines.alerts(evidenceTask.id).catch(() => null);
    const owner = routineOwner(evidenceTask, await bots(), record);
    if (!owner || owner === "ambiguous") return null;
    if (owner.hidden && !any) return null;
    const place = routinePlace(evidenceTask, owner);
    return { task: evidenceTask, bot: owner, place, alerts: effectiveAlerts(record, place) };
  }

  function completionBody(thread: ShellThread, value: PushPreview | null): string | null {
    if (!value?.role || value.role !== "assistant" || !value.text.trim() || !value.at) return null;
    const runStarted = thread.latestRunStartedAt ?? thread.latestRunRequestedAt ?? thread.latestUserMessageAt;
    if (runStarted && value.at < runStarted) return null;
    const raw = value.text.trim();
    const safe = maskText ? maskText(raw) : raw;
    return safe.slice(0, 140);
  }

  async function sendRoutine(routine: RoutineMatch, thread: ShellThread, kind: "finished" | "waiting" | "failed", value?: PushPreview | null, options: { requestId?: string | null; renotify?: boolean; card?: boolean } = {}): Promise<void> {
    if (routine.bot.notifications === false) return;
    const loc = await resolveLocale();
    const waiting = kind === "waiting";
    const body = waiting
      ? tr(loc, "push.routine.needsAttention")
      : kind === "failed"
        ? tr(loc, "push.routine.failed")
        : completionBody(thread, value ?? null) ?? tr(loc, "push.routine.finished");
    routineThreads.set(thread.id, { bot: routine.bot.slug, title: routine.task.title });
    if (routineThreads.size > 200) routineThreads.delete(routineThreads.keys().next().value!);
    // Presence names a conversation. A run in the Bot's chat is the Bot's own view, not a thread key.
    const threadView = thread.id === routine.bot.mainThreadId ? undefined : thread.id;
    const targetRequestId = waiting ? (options.requestId ?? pendingRequestId(thread) ?? pendingRequestIds(thread)[0] ?? null) : null;
    if (waiting) noteWaiting(thread.id, !!options.card);
    await send({
      // The Bot and the routine, so a lock-screen notice says which one needs the user.
      title: tr(loc, "push.routine.title", { bot: routine.bot.name, routine: routine.task.title }),
      body,
      tag: waiting ? waitingTag(routine.bot.slug, thread.id) : routineTag(routine.task.id),
      url: appRouteUrl({ bot: routine.bot.slug, thread: thread.id, request: targetRequestId }),
      bot: routine.bot.slug,
      ...(threadView ? { thread: threadView } : {}),
      ...await botIdentity(routine.bot),
      timestamp: Date.parse(thread.updatedAt ?? "") || Date.now(),
      ...(waiting ? { sentAt: nextNoticeAt() } : {}),
      kind,
      ...(waiting && options.renotify ? { renotify: true } : {}),
    });
    log(`push: ${kind} ${routine.bot.slug} ${routine.task.id}`);
  }

  // One conversation's pushes go out in order: a "resolved" must reach the push service after the
  // "waiting" it answers, since both share a Topic and the later one replaces the earlier.
  const queues = new Map<string, Promise<void>>();
  function inOrder(threadId: string, work: () => Promise<void>) {
    const run = (queues.get(threadId) ?? Promise.resolve()).then(work).catch((error) => log(`push: ${(error as Error).message}`));
    queues.set(threadId, run);
    void run.finally(() => { if (queues.get(threadId) === run) queues.delete(threadId); });
  }

  /**
   * Whether a finished run needs a projection read: for the reply body of a Bot completion, to
   * attribute a chat routine, or to read an own/new-thread routine whose finished alert is on.
   * A normal thread in a project that merely has routines pays nothing.
   */
  async function finishedPreviewWanted(thread: ShellThread, owner: Bot | null): Promise<boolean> {
    if (!routines) return !!owner;
    const bound = boundTasks(thread);
    if (owner && bound.some((task) => task.threadId === owner.mainThreadId)) return true;
    for (const task of bound) {
      const record = await routines.alerts(task.id).catch(() => null);
      const own = effectiveAlerts(record, "own");
      // A run that ends on a T3 move or feedback card waits on the user: a waiting alert reads the finish too.
      if (own.finished || own.waiting) return true;
    }
    for (const task of routineTasks.filter((task) => taskMode(task) === "new_thread" && task.projectId === thread.projectId)) {
      const record = await routines.alerts(task.id).catch(() => null);
      const fresh = effectiveAlerts(record, "new");
      if (fresh.finished || fresh.waiting) return true;
    }
    return !!owner;
  }

  /** A task update that says the dispatch itself failed; only an explicit per-routine opt-in speaks. */
  async function notifyDispatchFailed(task: RoutineTask) {
    if (!routines || task.lastRunStatus !== "failed") return;
    const record = await routines.alerts(task.id).catch(() => null);
    const owner = routineOwner(task, await bots(), record);
    if (!owner || owner === "ambiguous" || owner.hidden || owner.notifications === false) return;
    if (!effectiveAlerts(record, routinePlace(task, owner)).failed) return;
    const loc = await resolveLocale();
    const threadView = task.threadId && task.threadId !== owner.mainThreadId ? task.threadId : undefined;
    await send({
      title: tr(loc, "push.routine.title", { bot: owner.name, routine: task.title }),
      body: tr(loc, "push.routine.dispatchFailed"),
      tag: routineTag(task.id),
      url: appRouteUrl({ bot: owner.slug, thread: task.threadId }),
      bot: owner.slug,
      ...(threadView ? { thread: threadView } : {}),
      ...await botIdentity(owner),
      timestamp: Date.parse(task.lastRunAt ?? "") || Date.now(),
      kind: "failed",
    });
    log(`push: dispatch_failed ${owner.slug} ${task.id}`);
  }

  async function notify(thread: ShellThread, kind: "finished" | "waiting", options: { requestId?: string | null; renotify?: boolean } = {}) {
    const owner = await ownerFor(thread);
    // Only a finished run needs the reply for its body; a wait needs the projection only when an
    // explicit routine preference could change the answer. No polling: previews are cached by stamp.
    const value = preview && (kind === "waiting" ? await needsWaitingEvidence(thread) : await finishedPreviewWanted(thread, owner))
      ? await preview(thread.id, thread.updatedAt ?? null).catch(() => null)
      : null;
    const routine = await routineFor(thread, value?.routine ?? null);
    // A run that ended on a T3 move or feedback card waits on the user, though T3's shell doesn't say so.
    const card = kind === "finished" ? value?.pendingCard ?? null : null;
    if (card) {
      kind = "waiting";
      thread = { ...thread, pendingRuntimeRequest: { id: card.id, kind: "user_input", blocking: false } };
    } else if (kind === "finished" && sideChat(thread)) return;
    if (routine) {
      if (!routine.alerts[kind]) return;
      // A quiet pass has no body worth a notice: the routine's history keeps the run.
      if (kind === "finished" && value?.pass === true) {
        log(`push: silent pass ${routine.bot.slug} ${routine.task.id}`);
        return;
      }
      return sendRoutine(routine, thread, kind, value, { ...options, card: !!card });
    }
    if (!owner) return;
    const loc = await resolveLocale();
    const body = kind === "finished"
      ? completionBody(thread, value) ?? tr(loc, "push.bot.finished")
      : sideChat(thread) ? tr(loc, "push.bot.sideChatWaiting") : tr(loc, "push.bot.waiting");
    const waiting = kind === "waiting";
    const targetRequestId = waiting ? (options.requestId ?? pendingRequestId(thread) ?? pendingRequestIds(thread)[0] ?? null) : null;
    if (waiting) noteWaiting(thread.id, !!card);
    await send({
      title: owner.name,
      body,
      tag: waiting ? waitingTag(owner.slug, thread.id) : owner.slug,
      // A wait opens its conversation on the card that asks; a completion opens the Bot's chat.
      url: waiting ? appRouteUrl({ bot: owner.slug, thread: thread.id, request: targetRequestId }) : appRouteUrl({ bot: owner.slug }),
      bot: owner.slug,
      // A side chat is a conversation of its own; the Bot's chat is the Bot's view.
      ...(waiting && thread.id !== owner.mainThreadId ? { thread: thread.id } : {}),
      ...await botIdentity(owner),
      timestamp: Date.parse(thread.updatedAt ?? "") || Date.now(),
      ...(waiting ? { sentAt: nextNoticeAt() } : {}),
      kind,
      ...(waiting && options.renotify ? { renotify: true } : {}),
    });
    log(`push: ${kind} ${owner.slug}`);
  }

  /** Seed all currently pending user-facing request IDs from a projection at startup without alerting. */
  async function seedPendingFromPreview(startupThread: ShellThread) {
    if (!preview) return;
    // If a live update already superseded the startup shell, let that update's path handle it instead of swallowing new IDs.
    if (previous.get(startupThread.id) !== startupThread) return;
    if (!hasPendingRequest(startupThread)) return;
    if (!(await ownerFor(startupThread)) && !routineCandidate(startupThread)) return;
    const value = await preview(startupThread.id, startupThread.updatedAt ?? null).catch(() => null);
    if (previous.get(startupThread.id) !== startupThread) return;
    if (!Array.isArray(value?.pendingRequestIds)) return;
    const previewIds = value.pendingRequestIds.filter((id): id is string => typeof id === "string" && id.length > 0);
    const seen = announcedPending.get(startupThread.id) ?? new Set(pendingRequestIds(startupThread));
    for (const id of previewIds) seen.add(id);
    boundPendingSet(seen, new Set(pendingRequestIds(startupThread)));
    announcedPending.set(startupThread.id, seen);
  }

  /**
   * When a waiting thread updates without exposing new IDs directly on the shell (higher
   * `pendingRequestCount` or a moved `updatedAt`), check the stamp-cached projection preview so
   * genuine newly arrived user requests notify while automatic tool calls stay quiet.
   */
  async function notifyIfNewPendingFromPreview(thread: ShellThread, fallbackOnMissing: boolean) {
    const beforeRead = previous.get(thread.id);
    if (!beforeRead || (!hasPendingRequest(beforeRead) && !(announcedPending.get(thread.id)?.size)) || beforeRead.archivedAt) return;
    if (beforeRead.snoozedUntil && Date.parse(beforeRead.snoozedUntil) > now().getTime()) return;
    // Skip threads that cannot notify anyway so unrelated threads never trigger projection reads.
    if (!(await ownerFor(beforeRead)) && !routineCandidate(beforeRead)) return;
    const value = preview ? await preview(thread.id, thread.updatedAt ?? null).catch(() => null) : null;
    // Revalidate after the async read: the thread may have resolved, archived, or been removed meanwhile.
    const latest = previous.get(thread.id);
    if (!latest || (!hasPendingRequest(latest) && !(announcedPending.get(thread.id)?.size)) || latest.archivedAt) return;
    if (latest.snoozedUntil && Date.parse(latest.snoozedUntil) > now().getTime()) return;
    if (Array.isArray(value?.pendingRequestIds)) {
      const previewIds = value.pendingRequestIds.filter((id): id is string => typeof id === "string" && id.length > 0);
      const currentShellIds = pendingRequestIds(latest);
      const prior = announcedPending.get(thread.id) ?? new Set(currentShellIds);
      const unseen = previewIds.filter((id) => !prior.has(id));
      // Prune resolved IDs using the authoritative projection set while keeping current shell IDs, capped to 64.
      const reconciled = new Set([...currentShellIds, ...previewIds]);
      boundPendingSet(reconciled, new Set(currentShellIds));
      if (reconciled.size > 0) announcedPending.set(thread.id, reconciled);
      // A wait the shell has since cleared stays tracked: the update that cleared it still has to close its notice.
      else if (hasPendingRequest(latest)) announcedPending.delete(thread.id);
      if (!unseen.length) return;
      await notify(latest, "waiting", { requestId: unseen.at(-1)!, renotify: true });
      return;
    }
    if (fallbackOnMissing) {
      await notify(latest, "waiting", { requestId: pendingRequestId(latest), renotify: true });
    }
  }

  /**
   * When the shell cleared its primary request while still reporting a positive `pendingRequestCount`,
   * verify via projection preview whether any user-facing request remains before emitting `resolved`.
   * Returns whether nothing is waiting any more.
   */
  async function reconcilePendingOrResolve(thread: ShellThread): Promise<boolean> {
    const value = preview ? await preview(thread.id, thread.updatedAt ?? null).catch(() => null) : null;
    const latest = previous.get(thread.id);
    if (!latest) {
      announcedPending.delete(thread.id);
      await resolve(thread);
      return false;
    }
    if (latest.archivedAt) {
      announcedPending.delete(thread.id);
      await resolve(latest);
      return false;
    }
    if (hasPendingRequest(latest)) return false;
    const latestCount = typeof latest.pendingRequestCount === "number" ? latest.pendingRequestCount : 0;
    if (latest !== thread && latestCount === 0) {
      // Everything was answered during the read, so what it found is out of date.
      announcedPending.delete(thread.id);
      await resolve(latest);
      return true;
    }
    if (Array.isArray(value?.pendingRequestIds)) {
      const previewIds = value.pendingRequestIds.filter((id): id is string => typeof id === "string" && id.length > 0);
      if (previewIds.length > 0) {
        const prior = announcedPending.get(thread.id) ?? new Set<string>();
        const unseen = previewIds.filter((id) => !prior.has(id));
        const kept = new Set(previewIds);
        boundPendingSet(kept);
        announcedPending.set(thread.id, kept);
        if (unseen.length > 0 && !(latest.snoozedUntil && Date.parse(latest.snoozedUntil) > now().getTime())) {
          await notify(latest, "waiting", { requestId: unseen.at(-1)!, renotify: true });
        }
        return false;
      }
      // Authoritative empty projection set: safe to resolve.
      announcedPending.delete(thread.id);
      await resolve(latest);
      return true;
    }
    // Preview read failed/unavailable while a positive count still indicates a possible wait: keep waiting instead of falsely resolving.
    if (latestCount > 0) return false;
    announcedPending.delete(thread.id);
    await resolve(latest);
    return true;
  }

  /** A routine run ended in a provider failure; only an explicit per-routine choice speaks up. */
  async function notifyFailed(thread: ShellThread) {
    if (!routines || !routineCandidate(thread)) return;
    const bound = boundTasks(thread);
    let wanted = false;
    for (const task of bound) {
      const record = await routines.alerts(task.id).catch(() => null);
      if (effectiveAlerts(record, "own").failed) { wanted = true; break; }
    }
    if (!wanted) for (const task of routineTasks.filter((task) => taskMode(task) === "new_thread" && task.projectId === thread.projectId)) {
      const record = await routines.alerts(task.id).catch(() => null);
      if (effectiveAlerts(record, "new").failed) { wanted = true; break; }
    }
    if (!wanted) return;
    const value = preview ? await preview(thread.id, thread.updatedAt ?? null).catch(() => null) : null;
    const routine = await routineFor(thread, value?.routine ?? null);
    if (!routine || !routine.alerts.failed) return;
    await sendRoutine(routine, thread, "failed", value);
  }

  /** The request was answered, here or on another device: close its notification everywhere. */
  async function resolve(thread: ShellThread) {
    if (closedNotices.has(thread.id)) return;
    const cached = routineThreads.get(thread.id);
    // A restarted process has no tag cache. The run's own message still names the routine, so one
    // focused projection read recovers the exact tag; a manual turn yields no routine and no notice.
    const routine = !cached && routines && routineCandidate(thread) && preview
      ? await preview(thread.id, thread.updatedAt ?? null).catch(() => null).then((value) => routineFor(thread, value?.routine ?? null, true))
      : null;
    const slug = cached?.bot ?? routine?.bot.slug;
    if (!slug) {
      const owner = await ownerFor(thread, true);
      if (!owner) return;
      await resolveNotice(owner, thread);
      return;
    }
    const owner = (await bots()).find((bot) => bot.slug === slug);
    if (!owner) return;
    routineThreads.delete(thread.id);
    await resolveNotice(owner, thread, cached?.title ?? routine?.task.title);
  }

  async function resolveNotice(owner: Bot, thread: ShellThread, routineTitle?: string) {
    const loc = await resolveLocale();
    await send({
      // An older worker shows this instead of closing it, so it still reads correctly.
      title: routineTitle ? tr(loc, "push.routine.title", { bot: owner.name, routine: routineTitle }) : owner.name,
      body: tr(loc, "push.resolved.answered"),
      tag: waitingTag(owner.slug, thread.id),
      url: appRouteUrl({ bot: owner.slug, thread: thread.id }),
      bot: owner.slug,
      ...(thread.id !== owner.mainThreadId ? { thread: thread.id } : {}),
      // The "Answered" a browser may be left with is still this Bot's.
      ...await botIdentity(owner),
      timestamp: now().getTime(),
      sentAt: nextNoticeAt(),
      kind: "resolved",
    });
    closedNotices.add(thread.id);
    openQuestions.delete(thread.id);
    log(`push: resolved ${owner.slug}`);
  }

  /** The Bot each open draft was announced for: its notice still closes if that Bot is muted or moves. */
  const announcedDrafts = new Map<string, Bot>();

  /**
   * A reviewed draft was saved. One a Bot just proposed waits on the user wherever the Bot was called
   * from, so it is announced by the same rules as a request; one that no longer waits closes that
   * notice. An edit, a send under way or a refused one changes nothing.
   */
  function draft(action: ReviewedAction) {
    if (action.itemId !== null) return;
    const proposed = action.state === "draft" && action.revision === 1;
    const outcome = draftOutcome(action);
    if (!proposed && !outcome) return;
    inOrder(draftTag(action.id), async () => {
      const { threadId, environmentId } = action.source;
      const announced = announcedDrafts.get(action.id);
      const bot = announced ?? (await bots()).find((candidate) => candidate.mainThreadId === threadId);
      if (!bot) return;
      // Closing a notice can leave one behind (see quietClose), so a Bot that stayed quiet closes nothing.
      const snoozedUntil = environmentId === "local" ? previous.get(threadId)?.snoozedUntil : null;
      if (!announced && (bot.hidden || bot.notifications === false || (snoozedUntil && Date.parse(snoozedUntil) > now().getTime()))) return;
      if (outcome) announcedDrafts.delete(action.id);
      else announcedDrafts.set(action.id, bot);
      const loc = await resolveLocale();
      const to = draftRecipient(action.content);
      await send({
        title: bot.name,
        // Who it goes to, never what it says: this shows on a lock screen. Masked before it is cut, as a reply is.
        body: outcome ? tr(loc, outcome) : tr(loc, "push.draft.waiting", { to: clipText(maskText ? maskText(to) : to, 80) }),
        tag: draftTag(action.id),
        url: appRouteUrl({ bot: bot.slug }),
        bot: bot.slug,
        ...await botIdentity(bot),
        timestamp: Date.parse(action.updatedAt) || Date.now(),
        kind: outcome ? "resolved" : "waiting",
      });
      log(`push: draft ${outcome ? "resolved" : "waiting"} ${bot.slug}`);
    });
  }

  function handle(event: ShellEvent) {
    // A project-only enrichment snapshot (no threads) is not the roster: it must not reset it.
    if (isProjectEnrichmentSnapshot(event)) return;
    if (event.kind === "snapshot") {
      // After a reconnect, the snapshot is compared with what this process last saw, by the same
      // rules as a live update: a request answered in the gap is resolved, and a request or a
      // finished run that landed in the gap is announced once. What was already announced before
      // the drop is in `previous`, so it doesn't fire again. A thread missing from the snapshot may
      // only be omitted, so only threads that are present count.
      const since = droppedAt;
      droppedAt = null;
      seeded = true;
      let caughtUp = 0;
      const startupPreviewSeeds: ShellThread[] = [];
      for (const thread of event.snapshot?.threads ?? []) {
        if (typeof thread?.id !== "string") continue;
        const before = previous.get(thread.id);
        if (before) caughtUp += transition(before, thread, undefined, since !== null);
        else if (since !== null) caughtUp += arrived(thread, since);
        else {
          const ids = pendingRequestIds(thread);
          if (ids.length) {
            announcedPending.set(thread.id, new Set(ids));
            if (preview && typeof thread.pendingRequestCount === "number" && thread.pendingRequestCount > ids.length) {
              startupPreviewSeeds.push(thread);
            }
          } else {
            announcedPending.delete(thread.id);
          }
        }
      }
      previous.clear();
      for (const thread of event.snapshot?.threads ?? []) if (typeof thread?.id === "string") previous.set(thread.id, thread);
      for (const id of [...announcedPending.keys()]) if (!previous.has(id)) announcedPending.delete(id);
      for (const id of [...closedNotices, ...openQuestions]) if (!previous.has(id)) forgetNotice(id);
      for (const thread of startupPreviewSeeds) inOrder(thread.id, () => seedPendingFromPreview(thread));
      if (since !== null) gap = { ms: now().getTime() - since, notices: caughtUp };
      return;
    }
    if (event.kind === "thread.removed" && typeof event.threadId === "string") {
      const before = previous.get(event.threadId);
      const hadTracked = (announcedPending.get(event.threadId)?.size ?? 0) > 0;
      previous.delete(event.threadId);
      announcedPending.delete(event.threadId);
      if (before && !before.archivedAt && (hasPendingRequest(before) || hadTracked)) {
        inOrder(before.id, () => resolve(before));
      }
      forgetNotice(event.threadId);
      return;
    }
    if (event.kind !== "thread.updated" || !event.thread || typeof event.thread.id !== "string") return;
    const next = event.thread;
    const before = previous.get(next.id);
    previous.set(next.id, next);
    if (!before) {
      const ids = pendingRequestIds(next);
      if (ids.length) announcedPending.set(next.id, new Set(ids));
      return;
    }
    transition(before, next, event.location);
  }

  /**
   * What one thread's change means: resolve, waiting, finished or failed. `catchUp` is a snapshot
   * after a reconnect, where a whole run may have started and finished in the gap: a newer run that
   * has completed counts as finished even though no "running" state was seen. Returns how many
   * notices it queued.
   */
  function transition(before: ShellThread, next: ShellThread, location?: string, catchUp = false): number {
    let queued = 0;
    const archived = location === "archive" || !!next.archivedAt;
    const beforeIds = pendingRequestIds(before);
    const nextIds = archived ? [] : pendingRequestIds(next);
    const trackedPending = (announcedPending.get(next.id)?.size ?? 0) > 0;
    const hadPending = hasPendingRequest(before) || (!before.archivedAt && trackedPending);
    const hasPending = !archived && hasPendingRequest(next);

    let seen = announcedPending.get(next.id);
    if (hadPending && beforeIds.length > 0) {
      if (!seen) {
        seen = new Set(beforeIds);
        announcedPending.set(next.id, seen);
      } else {
        for (const id of beforeIds) seen.add(id);
      }
    }

    const newIds = hasPending ? nextIds.filter((id) => !seen?.has(id)) : [];
    const anyBeforeStillPending = beforeIds.length > 0 && beforeIds.some((id) => nextIds.includes(id));
    const nextCount = typeof next.pendingRequestCount === "number" ? next.pendingRequestCount : null;
    const morePendingThanShellIds = nextCount !== null && nextCount > nextIds.length;
    // In a gap, one request can be answered and the next one asked: close the old notice first
    // only when no earlier request can still be waiting behind a multi-request count.
    const catchUpReplaced = catchUp && hadPending && hasPending && !anyBeforeStillPending && !morePendingThanShellIds && newIds.length > 0;
    const nowStatus = next.activityRunStatus ?? next.status;
    const snoozed = !!next.snoozedUntil && Date.parse(next.snoozedUntil) > now().getTime();
    const ranAgain = catchUp && !!next.latestRunStartedAt && next.latestRunStartedAt !== before.latestRunStartedAt;
    const wasActive = ACTIVE.has(before.activityRunStatus ?? before.status) || ranAgain;

    // Before the archive and snooze guards: an answered (or archived) request's notice is stale either way.
    if (hadPending && (!hasPending || archived || catchUpReplaced)) {
      if (!hasPending && !archived && nextCount !== null && nextCount > 0) {
        if (preview) {
          inOrder(next.id, async () => {
            // The run may have ended in this same update. That is news only once nothing is waiting.
            if (!(await reconcilePendingOrResolve(next)) || !wasActive || snoozed) return;
            // Queued, not awaited: a close queued during the read must go first, or it would close the card this run may end on.
            inOrder(next.id, async () => {
              // What happened to the thread since matters more than the run that ended.
              const latest = previous.get(next.id);
              if (!latest || latest.archivedAt || hasPendingRequest(latest) || announcedPending.get(next.id)?.size || openQuestions.has(next.id)) return;
              if (latest.snoozedUntil && Date.parse(latest.snoozedUntil) > now().getTime()) return;
              if (nowStatus === "completed") await notify(next, "finished");
              else if (nowStatus === "failed" && !sideChat(next)) await notifyFailed(next);
            });
          });
          queued += 1;
          return queued;
        }
        if (!ACTIVE.has(nowStatus) || nowStatus === "waiting") return queued;
      }
      if (!hasPending || archived) announcedPending.delete(next.id);
      else announcedPending.set(next.id, new Set(nextIds));
      inOrder(next.id, () => resolve(next));
      queued += 1;
    }
    else if (!hasPending && !(nextCount ?? 0) && (openQuestions.has(next.id) || queues.has(next.id))) {
      // Nothing is waiting, though no request is tracked: an older read may have untracked a question whose
      // notice was still on its way. Whatever question notice is open by then is out of date.
      inOrder(next.id, async () => {
        const latest = previous.get(next.id);
        if (openQuestions.has(next.id) && !(latest && hasPendingRequest(latest)) && !announcedPending.get(next.id)?.size) await resolve(next);
      });
    }
    if (archived) return queued;
    // Only a full `pendingRuntimeRequests` array matching `pendingRequestCount` is complete for all request types;
    // `pendingQuestionRequestIds` only enumerates questions and must never evict non-question or projection-only waits.
    const completeShellList = Array.isArray(next.pendingRuntimeRequests) && (nextCount === null || nextCount <= nextIds.length);
    if (hasPending && nextIds.length > 0) {
      if (!seen || catchUpReplaced || completeShellList) {
        seen = new Set(nextIds);
        announcedPending.set(next.id, seen);
      } else {
        for (const id of nextIds) seen.add(id);
      }
      boundPendingSet(seen, new Set(nextIds));
    }
    if (snoozed) return queued;
    const hasUnseen = nextIds.length > 0 ? newIds.length > 0 : !hadPending;
    if (hasPending && (hasUnseen || catchUpReplaced)) {
      const targetRequestId = newIds.at(-1) ?? nextIds.at(-1) ?? pendingRequestId(next);
      const renotify = hadPending && !catchUpReplaced;
      inOrder(next.id, () => notify(next, "waiting", { requestId: targetRequestId, renotify }));
    } else if (hadPending && hasPending) {
      const beforeCount = typeof before.pendingRequestCount === "number" ? before.pendingRequestCount : Math.max(1, beforeIds.length);
      const countIncreased = nextCount !== null && nextCount > beforeCount;
      const updatedWhileWaiting = !completeShellList && !!next.updatedAt && next.updatedAt !== before.updatedAt;
      if (!countIncreased && !updatedWhileWaiting) return queued;
      const canTrustCountWithoutPreview = countIncreased && (!ACTIVE.has(nowStatus) || nowStatus === "waiting");
      if (preview) {
        inOrder(next.id, () => notifyIfNewPendingFromPreview(next, canTrustCountWithoutPreview));
      } else if (canTrustCountWithoutPreview) {
        inOrder(next.id, () => notify(next, "waiting", { requestId: pendingRequestId(next), renotify: true }));
      } else {
        return queued;
      }
    } else if (wasActive && nowStatus === "completed" && !hasPending) {
      // A side chat speaks only if it ended on a card (notify checks).
      inOrder(next.id, () => notify(next, "finished"));
    } else if (!sideChat(next) && wasActive && nowStatus === "failed") {
      inOrder(next.id, () => notifyFailed(next));
    } else {
      return queued;
    }
    return queued + 1;
  }

  /**
   * A thread this process had not seen, in the first snapshot after a drop: one created in the gap.
   * It is announced only for what happened after the drop (a request, or a run that started and
   * finished), so an old thread the snapshot merely hadn't listed before stays quiet.
   */
  function arrived(thread: ShellThread, since: number): number {
    if (thread.archivedAt || (thread.snoozedUntil && Date.parse(thread.snoozedUntil) > now().getTime())) return 0;
    const after = (value: string | null | undefined) => !!value && Date.parse(value) >= since;
    const nowStatus = thread.activityRunStatus ?? thread.status;
    const ids = pendingRequestIds(thread);
    if (ids.length) announcedPending.set(thread.id, new Set(ids));
    if (hasPendingRequest(thread) && after(thread.updatedAt)) {
      inOrder(thread.id, () => notify(thread, "waiting", { requestId: ids.at(-1) ?? pendingRequestId(thread) }));
      return 1;
    }
    if (nowStatus === "completed" && after(thread.latestRunStartedAt ?? thread.latestRunRequestedAt)) {
      inOrder(thread.id, () => notify(thread, "finished"));
      return 1;
    }
    return 0;
  }

  async function run() {
    while (!stopped) {
      let delivered = false;
      /** When this connection's snapshot arrived, and whether a live event followed it. */
      let connectedAt: number | null = null;
      let live = false;
      try {
        const client = streams ? null : await connect();
        if (stopped) break;
        // A reconnect may land on a different T3: until its task snapshot arrives, guessing a
        // routine from the previous one would attribute someone else's run.
        routineTasks = [];
        // The first snapshot of a connection seeds dispatch state; a failure from before this
        // process watched is history, not a fresh alert.
        taskStates.clear();
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const wake = () => { if (!settled) { settled = true; resolve(); } };
          const fail = (error: unknown) => { if (!settled) { settled = true; reject(error); } };
          if (routines) {
            const onTaskEvent = (event: unknown) => {
              const tasks = (event as TaskEvent)?.tasks;
              if (!Array.isArray(tasks)) return;
              const nextStates = new Map<string, string>();
              for (const task of tasks) {
                const signature = `${task.lastRunAt ?? ""}:${task.lastRunStatus ?? ""}`;
                const before = taskStates.get(task.id);
                if (before !== undefined && task.lastRunStatus === "failed" && before !== signature) {
                  inOrder(`task:${task.id}`, () => notifyDispatchFailed(task));
                }
                nextStates.set(task.id, signature);
              }
              taskStates.clear();
              for (const [id, signature] of nextStates) taskStates.set(id, signature);
              routineTasks = tasks;
            };
            // T3 stays the only scheduler. The snapshot is small and only changes on a task edit.
            taskStream = streams
              ? streams.subscribeTasks(onTaskEvent)
              : client!.stream("scheduledTasks.subscribe", {}, onTaskEvent);
            // If this half of the connection ends, the map is stale immediately. Reconnect both
            // streams: an alert attributed from the old snapshot could name the wrong routine.
            taskStream.done.then(() => {
              routineTasks = [];
              if (!stopped && !settled) streamLog.warn("streams", `push: T3 task stream ended; reconnecting [${stamp()}]`);
              try { stream?.cancel(); } catch {}
              wake();
            }, (error) => {
              routineTasks = [];
              if (!stopped && !settled) streamLog.warn("streams", `push: T3 task stream ended: ${(error as Error).message} [${stamp()}]`);
              try { stream?.cancel(); } catch {}
              fail(error);
            });
          }
          const onShellEvent = (event: unknown) => {
            lastEventAt = now().getTime();
            if (delivered) {
              if ((event as ShellEvent)?.kind !== "snapshot") live = true;
              handle(event as ShellEvent);
              return;
            }
            delivered = true;
            connectedAt = lastEventAt;
            // The first event is the snapshot: catch up on the gap first, so the line below can say what it found.
            gap = null;
            handle(event as ShellEvent);
            const caught = gap as { ms: number; notices: number } | null;
            const found = caught ? `; ${caught.notices} notice${caught.notices === 1 ? "" : "s"} from a ${caught.ms} ms gap` : "";
            // A working stream again: say so once if the outage was reported, and reconnect promptly next time.
            const reported = streamLog.failing("streams");
            streamLog.recover("streams", `push: T3 streams back${failures ? ` after ${failures} failed reconnect${failures === 1 ? "" : "s"}` : ""}${found} [${stamp()}]`);
            if (!reported && caught?.notices) log(`push: T3 streams back${found} [${stamp()}]`);
            failures = 0;
          };
          stream = streams
            ? streams.subscribeShell(onShellEvent)
            : client!.stream("orchestration.subscribeShell", { omitIdleSubagents: true }, onShellEvent);
          stream.done.then(wake, fail);
        });
      } catch (error) {
        if (!stopped) streamLog.warn("streams", `push: T3 shell stream ended: ${(error as Error).message} [${stamp()}]`);
      } finally {
        routineTasks = [];
        try { stream?.cancel(); } catch {}
        stream = null;
        try { taskStream?.cancel(); } catch {}
        taskStream = null;
      }
      if (stopped) break;
      if (!delivered) failures += 1;
      // The gap starts at the first drop; a failed retry doesn't move it. Before the first snapshot
      // there is nothing to catch up against. A half-open socket can sit silent for a while before
      // the close arrives, so the gap starts a little before the last event when that is earlier;
      // a thread created in that silence is then still new, and one already seen is in `previous`.
      if (seeded && droppedAt === null) {
        const at = now().getTime();
        droppedAt = lastEventAt === null ? at : Math.min(at, lastEventAt - 5_000);
      }
      // T3 drops idle sockets (about once a minute), so the first retry is quick: 250 to 500 ms,
      // doubling per failed try up to retryMs, with jitter to keep several gateways off the same
      // instant. A restart takes 5 to 15 s; past that, a longer outage backs off up to maxRetryMs.
      // Only a healthy connection starts the quick retries over: one that lived past
      // stableConnectionMs (an idle drop about a minute in) or delivered a live event. A drop right
      // after the snapshot keeps the backoff growing.
      if (connectedAt !== null && (live || now().getTime() - connectedAt >= stableConnectionMs)) retries = 0;
      const delay = retries <= QUICK_RETRIES
        ? Math.round(Math.min(retryMs, firstRetryMs * 2 ** retries * (1 + random())))
        : Math.min(maxRetryMs, retryMs * 2 ** (retries - QUICK_RETRIES));
      retries += 1;
      onRetryWait?.(delay);
      await new Promise<void>((resolve) => {
        wakeRetry = resolve;
        timer = setTimeout(() => { timer = null; wakeRetry = null; resolve(); }, delay);
        timer.unref?.();
      });
    }
  }

  return {
    draft,
    start() {
      if (!started) started = run();
      return started;
    },
    stop() {
      stopped = true;
      try { stream?.cancel(); } catch {}
      try { taskStream?.cancel(); } catch {}
      if (timer) { clearTimeout(timer); timer = null; }
      wakeRetry?.();
      wakeRetry = null;
    },
  };
}
