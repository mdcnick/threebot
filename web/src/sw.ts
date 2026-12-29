// The PWA service worker. plugins/pwaPrecache.ts compiles it to /sw.js and embeds the exact
// build revisions in place of BOT_BUILD_PRECACHE, so it never installs a partial core shell. Lazy
// chunks it names (diagrams, PDF, highlighting) are cached on first use, checked against the same hashes.
// API, T3, login and Cloudflare traffic stay online.

/** A file of this build: its bytes' SHA-256, or for index.html the asset URLs it must load. `optional` waits for first use. */
type PrecacheEntry = { url: string; sha256: string; markers?: string[]; optional?: boolean };
type Build = { revision: string; base: string; entries: PrecacheEntry[] };

declare const self: ServiceWorkerGlobalScope;
declare const BOT_BUILD_PRECACHE: Build | null;

const BUILD = BOT_BUILD_PRECACHE;
if (!BUILD) throw new Error("Build the PWA before registering its service worker.");
const SCOPE = new URL(BUILD.base, self.location.origin);
const scopeKey = encodeURIComponent(SCOPE.pathname) + "-";
const LEGACY_PREFIX = "bot-shell-" + scopeKey;
// Previous releases delete everything under their own prefix during activation.
const CACHE_PREFIX = "bot-shell2-" + scopeKey;
const SHELL = CACHE_PREFIX + BUILD.revision;
const SHELL_STATE = "bot-shell-state-" + scopeKey;
const INDEX = new URL("index.html", SCOPE).href;
const STATIC = new Map(BUILD.entries.map((entry) => [new URL(entry.url, self.location.origin).href, entry]));
const CORE = BUILD.entries.filter((entry) => !entry.optional);
const MATCH = { ignoreVary: true };
const isShell = (key: string) => key.startsWith(CACHE_PREFIX) || key.startsWith(LEGACY_PREFIX);

// One dropped connection must not cost a phone the whole update.
async function retrying(entry: PrecacheEntry, attempts = 3): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try { return await verifiedResponse(entry); }
    catch (error) {
      if (attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 400));
    }
  }
}

/** Whether these bytes are the ones this build names: the page by what it loads, everything else by hash. */
async function matches(entry: PrecacheEntry, response: Response): Promise<boolean> {
  if (response.status !== 200) return false;
  if (entry.markers) {
    const html = await response.clone().text();
    return entry.markers.length > 0 && entry.markers.every((marker) => html.includes(marker));
  }
  const digest = await crypto.subtle.digest("SHA-256", await response.clone().arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("") === entry.sha256;
}

async function verifiedResponse(entry: PrecacheEntry, cache: RequestCache = "reload"): Promise<Response> {
  const request = new Request(new URL(entry.url, self.location.origin), {
    credentials: "same-origin", cache, redirect: "error", ...(cache === "only-if-cached" ? { mode: "same-origin" as const } : {}),
  });
  const response = await fetch(request);
  if (!response.ok || response.redirected || response.type !== "basic" || response.url !== request.url) {
    throw new Error("PWA static asset unavailable.");
  }
  if (!(await matches(entry, response))) throw new Error(entry.markers ? "PWA page is not this build." : "PWA static asset revision changed.");
  return response;
}

/**
 * The previous revision's cache may already hold this file: it kept its name, and the name is the
 * content hash, so an unchanged chunk is copied instead of downloaded again. The copy is still
 * checked — a half-written or evicted cache must never put old bytes into a new shell. `ignoreVary`
 * because the gateway marks the bundle `Vary: Accept-Encoding` and this worker always stores the
 * encoding the browser picked.
 */
async function reused(entry: PrecacheEntry, url: URL, previous: readonly Cache[]): Promise<Response | null> {
  for (const cache of previous) {
    const hit = await cache.match(url.href, MATCH);
    if (!hit) continue;
    try {
      if (await matches(entry, hit)) return hit;
    } catch { /* an unreadable copy is a miss */ }
  }
  return null;
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    try {
      // A file that kept its name kept its bytes, so an update costs what changed instead of the
      // whole shell. The previous revision's cache is still readable: activate deletes it later.
      const previous = await Promise.all((await caches.keys())
        .filter((key) => key !== SHELL && isShell(key))
        .map((key) => caches.open(key)));
      // Install the core shell immediately; optional modules (diagrams, pdf, highlight)
      // download on demand at runtime and are cached then.
      let next = 0;
      const results = await Promise.allSettled(Array.from({ length: Math.min(6, CORE.length) }, async () => {
        while (next < CORE.length) {
          const entry = CORE[next++];
          const url = new URL(entry.url, self.location.origin);
          const kept = await reused(entry, url, [cache, ...previous]);
          await cache.put(url.href, kept ?? await retrying(entry));
        }
      }));
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    } catch (error) {
      await caches.delete(SHELL);
      throw error;
    }
    // An installed PWA can stay open indefinitely, so a verified update applies now.
    self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    const previous = keys.filter((key) => key !== SHELL && key.startsWith(CACHE_PREFIX));
    const legacy = keys.filter((key) => key.startsWith(LEGACY_PREFIX));
    // Reusing a shell on rollback keeps its original insertion order. Remember
    // the last activated shell so a subsequent update retains the right one.
    const state = await caches.open(SHELL_STATE);
    const lastActive = await (await state.match(SCOPE.href))?.text();
    const predecessor = lastActive && previous.includes(lastActive) ? lastActive : previous.at(-1);
    await state.put(SCOPE.href, new Response(SHELL));
    const obsolete = SCOPE.pathname === "/" ? keys.filter((key) => /^bot-shell-v\d+$/.test(key)) : [];
    const replaced = previous.filter((key) => key !== predecessor);
    await Promise.all([...replaced, ...legacy.slice(0, -1), ...obsolete].map((key) => caches.delete(key)));
    await self.clients.claim();
    if (!predecessor && !legacy.length && !obsolete.length) return;
    // Start the reload without waiting for it, since its fetch waits for activation.
    const windows = await self.clients.matchAll({ type: "window" });
    for (const client of windows) void client.navigate(client.url).catch(() => {});
  })());
});

// ---------- Web Share Target ----------
// Another app's share arrives as POST /share-target (multipart, from manifest.webmanifest) or as
// a GET with the same fields in its query. The payload and any files wait in the Cache API under
// this worker's scope, and the app opens on /?share=<id>; it reads them back through
// web/src/lib/shareTarget.ts. The worker is a classic script with no imports, so the cache name,
// the key shape and the payload shape are the contract between the two files.
const SHARE_ROUTE = "share-target";
const SHARE_CACHE = "bot-share-target";
const SHARE_KEY = "__threebot-share__/";
const SHARE_MAX_FILES = 10;
const SHARE_MAX_BYTES = 100 * 1024 * 1024;
const SHARE_MAX_TEXT = 40_000;
const SHARE_IDS = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SharedFile = { name: string; mimeType: string; size: number; stored: boolean; reason?: "too-large" | "too-many" | "unreadable" };
type SharedPayload = { v: 1; id: string; receivedAt: string; title: string; text: string; url: string; files: SharedFile[] };
type IncomingShare = { title: string; text: string; url: string; files: File[] };

const shareKey = (id: string, fileIndex?: number) => `${SCOPE.href}${SHARE_KEY}${id}${fileIndex === undefined ? "" : `/${fileIndex}`}`;
const shareText = (value: unknown) => typeof value === "string" ? value.slice(0, SHARE_MAX_TEXT).trim() : "";

function shareFile(value: unknown): value is File {
  return typeof value === "object" && value !== null && "name" in value && "size" in value
    && typeof (value as unknown as Blob).arrayBuffer === "function";
}

function fromShareForm(form: FormData): IncomingShare | null {
  const title = shareText(form.get("title"));
  const text = shareText(form.get("text"));
  const url = shareText(form.get("url"));
  const files = form.getAll("files").filter(shareFile);
  if (!title && !text && !url && files.length === 0) return null;
  return { title, text, url, files };
}

function fromShareQuery(params: URLSearchParams): IncomingShare | null {
  const title = shareText(params.get("title"));
  const text = shareText(params.get("text"));
  const url = shareText(params.get("url"));
  return title || text || url ? { title, text, url, files: [] } : null;
}

function newShareId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Keep one handoff in the Cache API: metadata first class, each file's bytes beside it. */
async function storeSharedContent(id: string, share: IncomingShare): Promise<void> {
  const cache = await caches.open(SHARE_CACHE);
  // Only this cache holds shares, and only the newest one is still worth opening.
  for (const request of await cache.keys()) await cache.delete(request);
  const files: SharedFile[] = [];
  for (const [index, file] of share.files.slice(0, 20).entries()) {
    // A shared name is a name, never a path: the preview and the upload both show only it.
    const name = (file.name.split(/[\\/]/).pop() ?? "").slice(0, 200);
    const meta: SharedFile = {
      name: name || "file",
      mimeType: (file.type || "application/octet-stream").slice(0, 120),
      size: Number.isFinite(file.size) ? file.size : 0,
      stored: false,
    };
    if (index >= SHARE_MAX_FILES) meta.reason = "too-many";
    else if (meta.size > SHARE_MAX_BYTES) meta.reason = "too-large";
    else {
      try {
        await cache.put(shareKey(id, index), new Response(file, { headers: { "content-type": meta.mimeType } }));
        meta.stored = true;
      } catch { meta.reason = "unreadable"; }
    }
    files.push(meta);
  }
  const payload: SharedPayload = { v: 1, id, receivedAt: new Date().toISOString(), title: share.title, text: share.text, url: share.url, files };
  await cache.put(shareKey(id), new Response(JSON.stringify(payload), { headers: { "content-type": "application/json" } }));
}

/** Store the share, then open the app on it. A payload nothing could be read from opens the app as usual. */
async function receiveSharedContent(request: Request): Promise<Response> {
  let incoming: IncomingShare | null = null;
  try {
    incoming = request.method === "POST" ? fromShareForm(await request.formData()) : fromShareQuery(new URL(request.url).searchParams);
  } catch { /* An unreadable body is no share. */ }
  if (!incoming) return Response.redirect(SCOPE.href, 303);
  const id = newShareId();
  if (!SHARE_IDS.test(id)) return Response.redirect(SCOPE.href, 303);
  try {
    await storeSharedContent(id, incoming);
  } catch {
    return Response.redirect(SCOPE.href, 303);
  }
  const target = new URL(SCOPE.href);
  target.searchParams.set("share", id);
  return Response.redirect(target.href, 303);
}

const STATIC_IMPORT = /(?<![.$\w])(from|import)\s*(["'])(\.\/[^"'?#]+\.js)\2/g;

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== SCOPE.origin || !url.pathname.startsWith(SCOPE.pathname)) return;
  const route = url.pathname.slice(SCOPE.pathname.length);
  if (route === SHARE_ROUTE && request.mode === "navigate" && (request.method === "POST" || request.method === "GET")) {
    event.respondWith(receiveSharedContent(request));
    return;
  }
  if (request.method !== "GET") return;
  if (/^(api|t3|cdn-cgi|login|logout|auth|welcome)(\/|$)/i.test(route)) return;
  if (request.mode === "navigate") {
    // An evicted page falls back to the original navigation, including any login redirect.
    event.respondWith(caches.open(SHELL).then(async (cache) => (await cache.match(INDEX, MATCH)) || fetch(request)));
    return;
  }
  const isChunkRetry = url.pathname.endsWith(".js") && /^\?retry=\d+$/.test(url.search);
  const key = isChunkRetry ? `${url.origin}${url.pathname}` : url.href;
  const entry = STATIC.get(key);
  if (!entry) return;
  // An evicted or on-demand entry may be served from the network only if it belongs to this worker.
  event.respondWith(caches.open(SHELL).then(async (cache) => {
    const cached = await cache.match(key, MATCH);
    let response = cached;
    if (!response) {
      const previous = await Promise.all((await caches.keys())
        .filter((k) => k !== SHELL && isShell(k))
        .map((k) => caches.open(k)));
      // A chunk the page loaded before this worker controlled it may sit in the HTTP cache: offline,
      // that copy (checked like any other) is the only one there is.
      response = await reused(entry, isChunkRetry ? new URL(key) : url, previous)
        ?? await verifiedResponse(entry, "only-if-cached").catch(() => verifiedResponse(entry));
      try {
        await cache.put(key, response.clone());
      } catch { /* Quota exceeded or cache write failure must not break the current view */ }
    }
    // Propagate ?retry=N to transitive optional static imports (never core chunks) so WebKit
    // builds affected by bug 327747 bypass poisoned module-map entries at every depth.
    if (isChunkRetry) {
      const text = await response.text();
      const rewritten = text.replace(STATIC_IMPORT, (full, kw: string, quote: string, rel: string) => {
        const target = new URL(rel, key).href;
        return STATIC.get(target)?.optional ? `${kw}${quote}${rel}${url.search}${quote}` : full;
      });
      const contentType = response.headers.get("content-type") || "text/javascript; charset=utf-8";
      return new Response(rewritten, { status: response.status, statusText: response.statusText, headers: { "content-type": contentType } });
    }
    return response;
  }));
});

// A Bot's icon and badge, as the notification gets them: the full-size image from this cache, or
// fetched (same origin, with the session cookie) and kept here, or the small copy the push carries.
// Always a data: image, so Android never fetches at display time, where it may be offline or signed
// out and would draw a letter instead. Kept apart from the shell caches, which updates replace.
const ICONS = "bot-icons-" + scopeKey;
async function imageData(url: unknown, embedded: unknown): Promise<string | undefined> {
  const fallback = typeof embedded === "string" && embedded.startsWith("data:image/") ? embedded : undefined;
  if (typeof url !== "string" || !url.startsWith("/")) return fallback;
  try {
    const key = new URL(url, SCOPE).href;
    // The cache only helps: a storage failure must not cost an image the network can give.
    const cache = await caches.open(ICONS).catch(() => undefined);
    let response = await cache?.match(key).catch(() => undefined);
    if (!response) {
      const fresh = await fetch(key, { credentials: "same-origin", signal: AbortSignal.timeout(4_000) }).catch(() => null);
      // A sign-in page answers with HTML: only an image is used.
      if (fresh?.ok && fresh.headers.get("content-type")?.startsWith("image/")) {
        // A drawn stand-in for a picture the gateway couldn't read is shown, not kept under the picture's URL.
        if (cache && !fresh.headers.has("x-threebot-fallback")) {
          try {
            await cache.put(key, fresh.clone());
            const path = new URL(key).pathname;
            for (const old of await cache.keys()) if (old.url !== key && new URL(old.url).pathname === path) await cache.delete(old);
          } catch { /* shown anyway; kept next time */ }
        }
        response = fresh;
      }
    }
    if (!response) return fallback;
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = "";
    for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    return `data:${response.headers.get("content-type") ?? "image/png"};base64,${btoa(binary)}`;
  } catch {
    return fallback;
  }
}

// One notice's operations run in arrival order: a "resolved" push must not finish before the
// "waiting" one it answers is shown (showing waits for the icon to load).
const noticeTurns = new Map<string, Promise<unknown>>();
function inTurn(tag: string, operation: () => Promise<unknown>): Promise<unknown> {
  const run = (noticeTurns.get(tag) ?? Promise.resolve()).then(operation, operation);
  noticeTurns.set(tag, run);
  void run.finally(() => { if (noticeTurns.get(tag) === run) noticeTurns.delete(tag); }).catch(() => {});
  return run;
}

self.addEventListener("push", (event) => {
  // Payload shape comes from server/push.mts. Every push is shown: browsers require it, and Safari
  // drops a subscription after three pushes that showed nothing. The gateway is the one that holds
  // back a push about the Bot or room this device has open (lib/push.ts reports that). The tag is the one
  // the page's own notification uses, so the two replace each other instead of stacking. The worker
  // is a classic script with no imports, so the option guards are repeated from lib/notification.ts.
  let payload: {
    title?: unknown; body?: unknown; tag?: unknown; url?: unknown;
    icon?: unknown; badge?: unknown; timestamp?: unknown; sentAt?: unknown; kind?: unknown; show?: unknown;
    renotify?: unknown;
    iconData?: unknown; badgeData?: unknown;
  } = {};
  try { payload = event.data?.json() ?? {}; } catch { /* A push without JSON still gets a generic notification. */ }
  const tag = typeof payload.tag === "string" && payload.tag ? payload.tag : "threebot";
  const title = typeof payload.title === "string" && payload.title ? payload.title : "Threebot";
  const timestamp = typeof payload.timestamp === "number" && Number.isFinite(payload.timestamp) ? payload.timestamp : undefined;
  const sentAt = typeof payload.sentAt === "number" && Number.isFinite(payload.sentAt) ? payload.sentAt : timestamp;
  const data = { url: typeof payload.url === "string" ? payload.url : "./", ...(sentAt !== undefined ? { sentAt } : {}) };
  // The Bot's own images (a push from an older gateway has none: the app's icon, as before).
  const images = async () => {
    const [icon, badge] = await Promise.all([imageData(payload.icon, payload.iconData), imageData(payload.badge, payload.badgeData)]);
    return { icon: icon ?? "/icon-192.png", ...(badge ? { badge } : {}) };
  };
  // A request answered here or elsewhere: close its notice (the gateway sends no Safari device this).
  // Chromium shows its own "updated in the background" notice when a push leaves nothing on screen,
  // and Firefox spends a quota on such a push (the gateway sets `show` there), so in those cases the
  // answered notice is replaced, quietly, by one that says so.
  if (payload.kind === "resolved") {
    // After this notice's own turn, resolutions also go one at a time, so two at once can't both
    // find an empty tray and each leave an "Answered".
    event.waitUntil(inTurn(tag, () => inTurn("\u0000resolutions", async () => {
      let newerPresent = false;
      for (const notification of await self.registration.getNotifications({ tag })) {
        const shownAt = typeof notification.data?.sentAt === "number" && Number.isFinite(notification.data.sentAt)
          ? notification.data.sentAt
          : typeof notification.data?.timestamp === "number" && Number.isFinite(notification.data.timestamp)
            ? notification.data.timestamp
            : undefined;
        // A delayed resolution must never close or overwrite a newer waiting notice with the same tag.
        if (sentAt !== undefined && shownAt !== undefined && shownAt > sentAt) {
          newerPresent = true;
          continue;
        }
        notification.close();
      }
      if (newerPresent) return;
      if (payload.show !== true) {
        if ((await self.registration.getNotifications()).length) return;
        const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        if (windows.some((client) => client.visibilityState === "visible")) return;
      }
      await self.registration.showNotification(title, { body: typeof payload.body === "string" ? payload.body : "Answered", tag, silent: true, data, ...await images() });
    })));
    return;
  }
  // The worker's DOM lib predates `timestamp` and `renotify`; the browser supports them.
  const options: NotificationOptions & { timestamp?: number; renotify?: boolean } = {
    body: typeof payload.body === "string" ? payload.body : "Finished",
    tag,
    data,
  };
  if (timestamp !== undefined) options.timestamp = timestamp;
  if (payload.renotify === true) options.renotify = true;
  event.waitUntil(inTurn(tag, async () => self.registration.showNotification(title, { ...options, ...await images() })));
});


self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil((async () => {
    const subscription = event.newSubscription;
    // Only a renewal of a subscription the gateway knows: one turned off stays off (the gateway
    // refuses it), and without the old one the page registers again on its next open.
    const replaces = event.oldSubscription?.endpoint;
    if (!subscription || !replaces) return;
    await fetch("/api/push/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subscription: subscription.toJSON(), replaces }),
    }).catch(() => {});
  })());
});

// A notice's link opens in a window that is already showing the app, in place: the page answers
// "threebot:open-link" (main.tsx) and goes there without reloading, which keeps its drafts, scroll
// and connection. A page that can't (an older build, still signing in, a link to something it hasn't
// loaded) answers false or not at all, and the window is navigated to the link instead.
const OPEN_LINK_TIMEOUT_MS = 1_500;
function openInPlace(client: WindowClient, url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const done = (opened: boolean) => { clearTimeout(timer); channel.port1.close(); resolve(opened); };
    const timer = setTimeout(() => done(false), OPEN_LINK_TIMEOUT_MS);
    channel.port1.onmessage = (event) => done(event.data === true);
    try { client.postMessage({ type: "threebot:open-link", url }, [channel.port2]); } catch { done(false); }
  });
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const target = new URL(event.notification.data?.url ?? "./", SCOPE).href;
    const windows = (await self.clients.matchAll({ type: "window", includeUncontrolled: true })).filter((client) => client.url.startsWith(SCOPE.href));
    // The window the person was last looking at, when there are several.
    const open = windows.find((client) => client.focused) ?? windows.find((client) => client.visibilityState === "visible") ?? windows[0];
    if (!open) return self.clients.openWindow(target);
    await open.focus().catch(() => {});
    if (await openInPlace(open, target)) return;
    try {
      await open.navigate(target);
    } catch {
      // A window the worker no longer controls cannot be navigated; open a new one instead.
      return self.clients.openWindow(target);
    }
  })());
});
