import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

// enablePushNotifications in a page that has Notification but no Push API, like the Mac app's web view.
const globals = globalThis as Record<string, unknown>;
const saved = { window: globals.window, Notification: globals.Notification, navigator: globals.navigator, fetch: globals.fetch, localStorage: globals.localStorage };
afterEach(() => { for (const [key, value] of Object.entries(saved)) Object.defineProperty(globals, key, { value, configurable: true, writable: true }); });
const define = (key: string, value: unknown) => Object.defineProperty(globals, key, { value, configurable: true, writable: true });

function memoryStorage() {
  const items = new Map<string, string>();
  return { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key) };
}

/** A browser with one push subscription; `log` records the order of gateway calls and unsubscribes. */
function pushBrowser(gateway: (url: string) => Response, subscribing: Promise<void> = Promise.resolve()) {
  const log: string[] = [];
  let subscription: { endpoint: string; options: object; unsubscribe(): Promise<boolean>; toJSON(): object } | null = null;
  const make = () => ({ endpoint: "https://fcm.googleapis.com/wp/device", options: {}, async unsubscribe() { log.push("browser unsubscribe"); subscription = null; return true; }, toJSON() { return { endpoint: this.endpoint, keys: {} }; } });
  subscription = make();
  const registration = { pushManager: { async getSubscription() { return subscription; }, async subscribe() { await subscribing; log.push("browser subscribe"); subscription = make(); return subscription; } } };
  define("window", { PushManager: class {} });
  define("Notification", fakeNotification("granted", "granted"));
  define("localStorage", memoryStorage());
  define("navigator", { serviceWorker: { ready: Promise.resolve(registration), async getRegistration() { return registration; } } });
  define("fetch", async (url: string) => { log.push(`gateway ${url}`); return gateway(url); });
  return { log, get subscription() { return subscription; } };
}

function fakeNotification(permission: NotificationPermission, answer: NotificationPermission) {
  return { permission, requestPermission: async () => answer };
}

const { disablePushNotifications, enablePushNotifications, ensurePushSubscription, pushDeviceStatus, pushSubscriptionActive, pushTurnedOff, sendTestPush } = await import("../src/lib/push.ts");

test("granted permission counts as enabled when the Push API is missing", async () => {
  globals.window = {};
  globals.Notification = fakeNotification("default", "granted");
  assert.equal((await enablePushNotifications()).ok, true);
  globals.Notification = fakeNotification("granted", "granted");
  assert.equal((await enablePushNotifications()).ok, true);
});

test("refused or denied permission stays not enabled without the Push API", async () => {
  globals.window = {};
  globals.Notification = fakeNotification("default", "denied");
  const refused = await enablePushNotifications();
  assert.equal(refused.ok, false);
  assert.match(refused.reason ?? "", /not granted/i);
  globals.Notification = fakeNotification("denied", "granted");
  const blocked = await enablePushNotifications();
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason ?? "", /blocked/i);
});

test("with the Push API, enabling still needs a working subscription", async () => {
  globals.window = { PushManager: class {} };
  globals.Notification = fakeNotification("granted", "granted");
  // No service worker in this test, so the subscription cannot be made.
  const result = await enablePushNotifications();
  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", /cannot receive push/i);
});

test("a device knows when a live push subscription already delivers its notices", async () => {
  const browser = pushBrowser(() => Response.json({}));
  assert.equal(await pushSubscriptionActive(), true);
  await browser.subscription?.unsubscribe();
  assert.equal(await pushSubscriptionActive(), false);
  define("navigator", {});
  assert.equal(await pushSubscriptionActive(), false, "a browser without service workers or push has no subscription");
});

test("pushDeviceStatus reflects current browser permission and subscription support", async () => {
  globals.window = {};
  globals.Notification = { permission: "denied" };
  const deniedStatus = await pushDeviceStatus();
  assert.equal(deniedStatus.supported, false);
  assert.equal(deniedStatus.permission, "denied");
  assert.equal(deniedStatus.subscribed, false);
});

test("turning push off tells the gateway first, and a failed request keeps the subscription to retry", async () => {
  let fail = true;
  const browser = pushBrowser((url) => url === "/api/push/key" ? Response.json({ publicKey: "AQAB" }) : new Response("{}", { status: fail ? 502 : 200 }));
  const failed = await disablePushNotifications();
  assert.equal(failed.ok, false);
  assert.deepEqual(browser.log, ["gateway /api/push/unsubscribe"], "the browser keeps its subscription");
  assert.ok(browser.subscription);
  assert.equal((await pushDeviceStatus()).subscribed, true);
  fail = false;
  assert.equal((await disablePushNotifications()).ok, true);
  assert.deepEqual(browser.log.slice(1), ["gateway /api/push/unsubscribe", "browser unsubscribe"]);
  assert.equal((await pushDeviceStatus()).subscribed, false);
});

test("push stays off across a reload until Settings turns it on again", async () => {
  const browser = pushBrowser((url) => url === "/api/push/key" ? Response.json({ publicKey: "AQAB" }) : Response.json({ ok: true }));
  assert.equal((await disablePushNotifications()).ok, true);
  browser.log.length = 0;
  // What main.tsx runs on every load while the browser's permission is still granted.
  const quiet = await ensurePushSubscription();
  assert.equal(quiet.ok, false);
  assert.deepEqual(browser.log, [], "no new subscription is made or sent");
  assert.equal(pushTurnedOff(), true);
  assert.equal((await enablePushNotifications()).ok, true);
  assert.equal(pushTurnedOff(), false);
  assert.deepEqual(browser.log, ["gateway /api/push/key", "browser subscribe", "gateway /api/push/subscribe"]);
});

test("a subscription already in flight when push is turned off never reaches the gateway", async () => {
  let release!: () => void;
  const browser = pushBrowser((url) => url === "/api/push/key" ? Response.json({ publicKey: "AQAB" }) : Response.json({ ok: true }), new Promise<void>((resolve) => { release = resolve; }));
  await browser.subscription!.unsubscribe();
  browser.log.length = 0;
  const refresh = ensurePushSubscription();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const off = disablePushNotifications();
  release();
  assert.equal((await refresh).ok, false);
  assert.equal((await off).ok, true);
  assert.equal(browser.log.includes("gateway /api/push/subscribe"), false, `log: ${browser.log.join(", ")}`);
});

test("a subscription the browser rotates while push is turned off is removed too", async () => {
  const browser = pushBrowser((url) => url === "/api/push/key" ? Response.json({ publicKey: "AQAB" }) : Response.json({ ok: true }));
  const registration = await (globalThis as any).navigator.serviceWorker.getRegistration();
  const first = await registration.pushManager.getSubscription();
  // Off reads endpoint A; by its next look the browser has rotated to B (and the worker renewed it).
  let rotated: { endpoint: string; unsubscribe(): Promise<boolean> } | null = { endpoint: "https://fcm.googleapis.com/wp/rotated", async unsubscribe() { browser.log.push("browser unsubscribe rotated"); rotated = null; return true; } };
  let reads = 0;
  registration.pushManager.getSubscription = async () => (reads++ === 0 ? first : rotated);
  browser.log.length = 0;
  assert.equal((await disablePushNotifications()).ok, true);
  assert.deepEqual(browser.log, ["gateway /api/push/unsubscribe", "browser unsubscribe", "gateway /api/push/unsubscribe", "browser unsubscribe rotated"]);
});

test("the Settings test says why a push was not sent", async () => {
  const sent: unknown[] = [];
  const answer = async (body: unknown, status = 200) => {
    define("fetch", async (url: string, init: RequestInit) => { sent.push([url, JSON.parse(String(init.body))]); return Response.json(body, { status }); });
    return await sendTestPush("https://web.push.apple.com/device");
  };
  assert.deepEqual(await answer({ sent: 1, removed: 0, watching: 0 }), { ok: true });
  assert.deepEqual(sent, [["/api/push/test", { endpoint: "https://web.push.apple.com/device" }]], "only this device is named");
  assert.deepEqual(await answer({ sent: 0, removed: 0, watching: 0, error: "HTTP 403 (BadJwtToken)" }), { ok: false, reason: "The test was not sent: HTTP 403 (BadJwtToken)" });
  const gone = await answer({ sent: 0, removed: 1, watching: 0 });
  assert.equal(gone.removed, true, "only then does the pane read the switch again");
  assert.match(gone.reason ?? "", /subscription was removed/u);
  assert.deepEqual(await answer({ sent: 0, removed: 0, watching: 0 }), { ok: false, reason: "This device did not accept the test." });
  assert.deepEqual(await answer({ error: "This device has no push subscription." }, 400), { ok: false, reason: "This device has no push subscription." });
  define("fetch", async () => new Response("Bad gateway", { status: 502 }));
  assert.deepEqual(await sendTestPush("https://web.push.apple.com/device"), { ok: false, reason: "The gateway answered 502." });
  define("fetch", async () => { throw new TypeError("Load failed"); });
  assert.deepEqual(await sendTestPush("https://web.push.apple.com/device"), { ok: false, reason: "TypeError: Load failed" });
});

test("a subscription the push service called gone is dropped, so turning push on makes a new one", async () => {
  const browser = pushBrowser((url) => url === "/api/push/key" ? Response.json({ publicKey: "AQAB" }) : url === "/api/push/test" ? Response.json({ sent: 0, removed: 1, watching: 0 }) : Response.json({ ok: true }));
  const endpoint = browser.subscription!.endpoint;
  assert.equal((await sendTestPush(endpoint)).removed, true);
  assert.equal(browser.subscription, null, "the browser no longer holds the dead endpoint");
  assert.equal((await pushDeviceStatus()).subscribed, false);
  assert.equal((await enablePushNotifications()).ok, true);
  assert.deepEqual(browser.log, ["gateway /api/push/test", "browser unsubscribe", "gateway /api/push/key", "browser subscribe", "gateway /api/push/subscribe"]);
});

test("a subscription the browser rotated to while the test ran is kept", async () => {
  const browser = pushBrowser((url) => url === "/api/push/test" ? Response.json({ sent: 0, removed: 1, watching: 0 }) : Response.json({ ok: true }));
  // The test named the old endpoint; the browser already holds a newer one.
  assert.equal((await sendTestPush("https://fcm.googleapis.com/wp/old-device")).removed, true);
  assert.ok(browser.subscription);
  assert.deepEqual(browser.log, ["gateway /api/push/test"]);
});
