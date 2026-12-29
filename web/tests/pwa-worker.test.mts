import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { after, before, test } from "node:test";
import { build } from "vite";
import { gzipSync } from "node:zlib";
import { pwaPrecache } from "../plugins/pwaPrecache.ts";
import { iosStatusBarHtml, iosStatusBarWorker } from "../../server/ios-status-bar.mts";
import { isShareId, readShare, shareBase, shareMessage } from "../src/lib/shareTarget.ts";
import { fileURLToPath } from "node:url";

// Execute the produced worker, real Request/Response/digest and real HTTP asset
// fetches. CacheStorage and lifecycle dispatch are browser-boundary adapters;
// this proves cache/event behavior, not browser install UI, rendering or eviction.
const web = fileURLToPath(new URL("../", import.meta.url));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
let temporary, app, nested, update, later, sameLazy, origin, server;
let files, offline = false, failure, edgeTokens = 0;
// Stand-in bytes for a Bot's avatar or badge PNG, and the small copy a push carries.
const BOT_PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
const EMBEDDED = "data:image/webp;base64,UklGRg==";
const seen = [];
async function tree(directory) {
  const files = new Map();
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) for (const [name, bytes] of await tree(path.join(directory, entry.name))) files.set(entry.name + "/" + name, bytes);
    else files.set(entry.name, await readFile(path.join(directory, entry.name)));
  }
  return files;
}
function produced(directory, files) {
  const source = files.get("sw.js").toString();
  const manifest = JSON.parse(source.match(/^const BUILD = (\{.+\});$/m)[1]);
  return { directory, files, source, manifest };
}
/** The gateway rewriting the shell and worker for one iOS status bar style, as it does when serving them. */
function withStatusBar(build, style) {
  const files = new Map(build.files);
  files.set("index.html", Buffer.from(iosStatusBarHtml(files.get("index.html").toString(), style)));
  const source = iosStatusBarWorker(build.source, style);
  const manifest = JSON.parse(source.match(/^const BUILD = (\{.+\});$/m)[1]);
  return { ...build, files, source, manifest };
}
async function fixtureBuild(base, revision, lazy = revision) {
  const root = path.join(temporary, revision);
  await mkdir(root);
  await writeFile(path.join(root, "index.html"), '<!doctype html><html><head><title>Fixture</title></head><body><div id="root">' + revision + '</div><script type="module" src="./main.js"></script></body></html>' );
  await writeFile(path.join(root, "main.js"), 'import "./style.css"; window.loadDiagram = () => import("./lazy.js");');
  await writeFile(path.join(root, "lazy.js"), 'export const diagram = "' + lazy + '";');
  await writeFile(path.join(root, "style.css"), 'body { background: #121212; }');
  const outDir = path.join(root, "built");
  await build({ root, configFile: false, publicDir: path.join(web, "public"), base, plugins: [pwaPrecache()], logLevel: "silent", build: { outDir } });
  return produced(outDir, await tree(outDir));
}
before(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), "bot-pwa-worker-"));
  const outDir = path.join(temporary, "app");
  const chunkModules = new Map<string, string[]>();
  const normalizedWeb = web.replaceAll("\\", "/");
  await build({
    root: web,
    configFile: path.join(web, "vite.config.ts"),
    envDir: false,
    envPrefix: [],
    logLevel: "silent",
    build: { outDir, emptyOutDir: true },
    plugins: [{
      name: "capture-chunk-modules",
      generateBundle(_options, bundle) {
        for (const item of Object.values(bundle)) {
          if (item.type !== "chunk") continue;
          const mods = Object.entries(item.modules)
            .filter(([, info]) => info.renderedLength > 0)
            .map(([id]) => {
              const normalized = id.replaceAll("\\", "/");
              return normalized.startsWith(normalizedWeb) ? normalized.slice(normalizedWeb.length) : normalized;
            });
          chunkModules.set(item.fileName, mods);
        }
      },
    }],
  });
  app = { ...produced(outDir, await tree(outDir)), chunkModules };
  nested = await fixtureBuild("/nested/bot/", "nested-one");
  update = await fixtureBuild("/", "updated-two");
  later = await fixtureBuild("/", "updated-three");
  sameLazy = await fixtureBuild("/", "updated-four", "updated-two");
  server = http.createServer((request, response) => {
    seen.push(request.url);
    response.setHeader("Vary", "Origin"); // Vite preview varies even same-origin static responses.
    const filename = decodeURIComponent(request.url.slice(1));
    if (failure?.url === request.url) {
      if (failure.kind === "redirect") { response.writeHead(302, { location: "/cdn-cgi/access/login" }); response.end(); return; }
      if (failure.kind === "missing") { response.writeHead(404); response.end("missing"); return; }
      if (failure.kind === "edge-script") {
        const body = Buffer.from(files.get(filename)).toString().replace("</body>", `<script>window.__CF$cv$params={r:'${++edgeTokens}'}</script></body>`);
        response.writeHead(200, { "content-type": "text/html" }); response.end(body); return;
      }
      if (failure.kind === "flaky") {
        failure.drops = (failure.drops ?? 0) + 1;
        if (failure.drops <= 2) response.destroy(); else response.end(files.get(filename));
        return;
      }
      response.setHeader("content-type", "text/html"); response.end('<title>Cloudflare Access login</title>'); return;
    }
    // A Bot's notification images, as the gateway serves them.
    if (/^\/api\/bots\/[a-z0-9-]+\/(avatar|badge)\.png(\?|$)/.test(request.url)) { response.writeHead(200, { "content-type": "image/png" }); response.end(BOT_PNG); return; }
    const bytes = files?.get(filename);
    response.writeHead(bytes ? 200 : 404);
    response.end(bytes ?? "not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  await rm(temporary, { recursive: true, force: true });
});

function cacheStorage() {
  const stores = new Map();
  const key = (request) => typeof request === "string" ? request : request.url ?? request.href;
  return {
    stores,
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const data = stores.get(name);
      return {
        async put(request, response) {
          // Cache.put consumes the body and stores bytes, so repeated matches
          // get independent streams even when the response came from this cache.
          const body = await response.arrayBuffer();
          data.set(key(request), {
            request: request instanceof Request ? request.clone() : new Request(key(request)),
            body,
            status: response.status,
            headers: new Headers(response.headers),
          });
        },
        async match(request, options: CacheQueryOptions = {}) {
          const stored = data.get(key(request));
          if (!stored) return undefined;
          const query = request instanceof Request ? request : new Request(key(request));
          // Cache API Query Cache matches every response Vary field against the
          // stored request, unless explicitly disabled. URL-only maps hide this.
          if (!options.ignoreVary) {
            const vary = stored.headers.get("vary")?.split(",").map((name) => name.trim()).filter(Boolean) ?? [];
            if (vary.some((name) => name === "*" || query.headers.get(name) !== stored.request.headers.get(name))) return undefined;
          }
          return new Response(stored.body.slice(0), { status: stored.status, headers: stored.headers });
        },
        async keys() { return [...data.values()].map((stored) => stored.request); },
        async delete(request) { return data.delete(key(request)); },
      };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); },
  };
}
function worker(build, caches = cacheStorage()) {
  const listeners = new Map();
  let claimCalls = 0, skipCalls = 0;
  const navigated = [];
  const opened: string[] = [];
  const posted: { window: number; message: unknown }[] = [];
  const focusedWindows: number[] = [];
  const shown: { title: string; options: NotificationOptions }[] = [];
  // What the tray still holds: a notification replaces one with its tag, and close() removes it.
  const tray: { tag: string; title: string; body?: string; close(): void }[] = [];
  const self = {
    location: new URL(build.manifest.base + "sw.js", origin),
    clients: {
      async claim() { claimCalls++; },
      async matchAll() {
        return (build.openWindows ?? []).map((url, index) => ({
          url, focused: build.focusedWindow === index, visibilityState: build.visible ? "visible" : "hidden",
          async focus() { focusedWindows.push(index); },
          async navigate(target) { if (build.navigateFails) throw new Error("not controlled"); navigated.push(target); },
          // The page's answer to "threebot:open-link" (main.tsx): true, false, or none at all (an older build).
          ...(build.pageAnswers === undefined ? {} : {
            postMessage(message, [port]) {
              // The worker runs in its own realm: compare plain copies.
              posted.push({ window: index, message: JSON.parse(JSON.stringify(message)) });
              if (build.pageAnswers !== "silent") port.postMessage(build.pageAnswers);
            },
          }),
        }));
      },
      async openWindow(target: string) { opened.push(target); return null; },
    },
    registration: {
      async showNotification(title: string, options: NotificationOptions) {
        // A notice waits for its icon before it shows; a test can slow that down.
        if (build.showDelay) await new Promise((resolve) => setTimeout(resolve, build.showDelay));
        shown.push({ title, options });
        const tag = options.tag ?? "";
        const kept = tray.filter((notice) => notice.tag !== tag || !tag);
        tray.splice(0, tray.length, ...kept);
        const notice = { tag, title, body: options.body, data: options.data, close() { const index = tray.indexOf(notice); if (index >= 0) tray.splice(index, 1); } };
        tray.push(notice);
      },
      async getNotifications({ tag }: { tag?: string } = {}) {
        if (build.trayDelay) await new Promise((resolve) => setTimeout(resolve, build.trayDelay));
        return tray.filter((notice) => !tag || notice.tag === tag);
      },
    },
    skipWaiting() { skipCalls++; },
    addEventListener(name, listener) { listeners.set(name, listener); },
  };
  vm.runInNewContext(build.source, {
    self, caches, URL, Request, Response, Uint8Array, crypto: webcrypto, setTimeout, clearTimeout, AbortSignal, btoa, MessageChannel,
    fetch: async (request) => { if (offline) throw new TypeError("Network offline"); return fetch(request); },
  }, { filename: "produced-sw.js" });
  return {
    caches, navigated, opened, shown, tray, posted, focusedWindows, get claimCalls() { return claimCalls; }, get skipCalls() { return skipCalls; },
    async lifecycle(name) {
      const pending = [];
      listeners.get(name)({ waitUntil(promise) { pending.push(promise); } });
      await Promise.all(pending);
    },
    async click(data: unknown) {
      const pending: Promise<unknown>[] = [];
      listeners.get("notificationclick")({ notification: { data, close() {} }, waitUntil(promise: Promise<unknown>) { pending.push(promise); } });
      await Promise.all(pending);
    },
    async push(payload: unknown) {
      await this.pushStarted(payload);
      return shown.at(-1);
    },
    /** Dispatches a push and returns its waitUntil work without waiting for it. */
    pushStarted(payload: unknown) {
      const pending: Promise<unknown>[] = [];
      listeners.get("push")({ data: { json: () => payload }, waitUntil(promise: Promise<unknown>) { pending.push(promise); } });
      return Promise.all(pending);
    },
    async request(pathname: string, { method = "GET", navigate = false, headers, body }: { method?: string; navigate?: boolean; headers?: HeadersInit; body?: BodyInit | null } = {}) {
      const request = new Request(new URL(pathname, origin), { method, headers, body });
      if (navigate) Object.defineProperty(request, "mode", { value: "navigate" });
      let response;
      listeners.get("fetch")({ request, respondWith(promise) { response = promise; } });
      return response;
    },
  };
}
function serve(build) {
  files = new Map([...build.files].map(([name, bytes]) => [build.manifest.base.slice(1) + name, bytes]));
  seen.length = 0; offline = false; failure = undefined;
}
const coreEntries = (manifest) => manifest.entries.filter((entry) => !entry.optional);
const optionalEntries = (manifest) => manifest.entries.filter((entry) => entry.optional);

test("actual app build precaches core shell on install and caches optional assets on demand", async (t) => {
  serve(app);
  const emitted = [...app.files].filter(([name]) => name === "index.html" || name.startsWith("assets/"));
  for (const [name, bytes] of emitted) {
    const entry = app.manifest.entries.find((entry) => entry.url === "/" + name);
    assert.ok(entry, `${name} is indexed in manifest entries`);
    assert.equal(entry.sha256, digest(bytes), name + " digest matches final output");
  }
  const core = coreEntries(app.manifest);
  const optional = optionalEntries(app.manifest);
  assert.ok(core.length > 0 && optional.length > 0, "entries are partitioned into core and optional");
  assert.ok(optional.some((entry) => /mermaid|diagram|flowchart/i.test(entry.url)), "real lazy diagram engine is optional");
  assert.ok(optional.some((entry) => /pdf\.worker/.test(entry.url)), "the PDF worker is optional");
  // KaTeX's stylesheet loads with KaTeX, so its 19 fonts are cached when math first paints, not at install.
  const katexFonts = app.manifest.entries.filter((entry) => /\/KaTeX_[^/]+\.woff2$/.test(entry.url));
  assert.ok(katexFonts.length > 0, "the build still ships KaTeX's fonts");
  assert.deepEqual(katexFonts.filter((entry) => !entry.optional), [], "KaTeX fonts are optional, not core");
  assert.deepEqual([...app.files.keys()].filter((name) => /KaTeX_.*\.(woff|ttf)$/.test(name)), [], "only the woff2 copy of each font ships");
  assert.equal(app.manifest.entries.filter((entry) => /\/katex-[^/]+\.js$/.test(entry.url)).length, 1, "one KaTeX chunk, shared by math and diagrams");
  const cssOf = (entry) => app.files.get(decodeURIComponent(entry.url.slice(1))).toString();
  assert.equal(core.filter((entry) => entry.url.endsWith(".css")).some((entry) => cssOf(entry).includes("KaTeX_Main")), false, "the core stylesheets leave KaTeX's out");
  assert.ok(optional.some((entry) => entry.url.endsWith(".css") && cssOf(entry).includes("KaTeX_Main")), "KaTeX's stylesheet is an optional asset");
  // Count each static dependency once, compressed as its own response.
  const js = core.filter(entry => entry.url.endsWith(".js"));
  const bytes = js.reduce((sum, entry) => sum + gzipSync(app.files.get(decodeURIComponent(entry.url.slice(1)))).length, 0);
  assert.ok(bytes <= 512 * 1024, `Core JavaScript is ${bytes} gzip bytes. Keep it within 512 KiB.`);
  // Views most sessions never open stay out of the core shell and load on first use.
  // ModelPicker carries the provider logos; ToolCallGroup carries the tool-call parser (Settings → tool
  // activity); SideChatPanels, StarterRoutineDialog and HelpTip (with its help text) open on a click.
  for (const view of ["Details", "SkillsView", "ObjectAvatar", "ImageViewerModal", "RemoteThread", "Cards", "T3Cards", "ResourceSheet", "VoiceDock", "BotExchange", "ProfileManager", "McpServers", "RemoteAccessPane", "ImageAnnotatorModal", "HtmlRenderDialog", "WhatsNewDialog", "KeyboardShortcutsDialog", "MermaidDiagram", "GuestShareDialog", "conversationMarkdown", "ModelPicker", "ToolCallGroup", "SideChatPanels", "StarterRoutineDialog", "HelpTip"]) {
    const chunks = app.manifest.entries.filter((entry) => new RegExp(`/${view}-[^/]+\\.js$`).test(entry.url));
    assert.equal(chunks.length, 1, `${view} has its own chunk`);
    assert.equal(chunks[0].optional, true, `${view} is optional`);
  }
  // The chat has its own chunk, so the Bot list and the sign-in page don't wait for the transcript, the
  // composer and the Markdown parser. It still installs with the shell: a chat must open offline.
  const modulesOf = (url: string) => app.chunkModules.get(decodeURIComponent(url.slice(1))) ?? [];
  const chat = app.manifest.entries.filter((entry) => modulesOf(entry.url).includes("src/components/Chat.tsx"));
  assert.equal(chat.length, 1, "the chat has its own chunk");
  assert.equal(chat[0].optional, undefined, "the chat installs with the shell");
  const page = app.files.get("index.html").toString();
  const startup = js.filter((entry) => page.includes(entry.url));
  assert.ok(startup.some((entry) => modulesOf(entry.url).includes("src/main.tsx")), "the page names its entry chunk");
  for (const late of ["src/components/Chat.tsx", "src/components/ChatComposer.tsx", "src/components/RunControls.tsx", "src/components/RichMarkdown.tsx"]) {
    assert.equal(startup.some((entry) => modulesOf(entry.url).includes(late)), false, `${late} stays out of the startup scripts`);
  }
  assert.equal(startup.some((entry) => page.includes(entry.url) && app.files.get(decodeURIComponent(entry.url.slice(1))).toString().includes(`import"./${chat[0].url.split("/").pop()}"`)), false, "no startup script imports the chat statically");
  // What the chat imports statically has to install too, or an offline chat would fail on its first import.
  const coreUrls = new Set(core.map((entry) => entry.url));
  const missing = [...app.files.get(decodeURIComponent(chat[0].url.slice(1))).toString().matchAll(/(?:from|import)\s*["']\.\/([^"']+\.js)["']/g)].map((match) => `/assets/${match[1]}`).filter((url) => !coreUrls.has(url));
  assert.deepEqual(missing, [], "every chunk the chat imports is part of the core shell");
  // Moving the chat's stylesheets out of the shell would let them override threebot.css and the themes.
  const shellCss = core.filter((entry) => entry.url.endsWith(".css"));
  assert.equal(shellCss.length, 1, "one stylesheet, loaded with the page");
  assert.ok(page.includes(shellCss[0].url));
  const markdownExporter = optional.find((entry) => /\/conversationMarkdown-[^/]+\.js$/.test(entry.url));
  assert.ok(markdownExporter, "conversation Markdown exporter is a lazy chunk");
  assert.ok(app.files.get(decodeURIComponent(markdownExporter.url.slice(1))).toString().includes("text/markdown;charset=utf-8"), "Markdown download implementation lives in the lazy chunk");
  assert.equal(core.some((entry) => entry.url.endsWith(".js") && app.files.get(decodeURIComponent(entry.url.slice(1))).toString().includes("text/markdown;charset=utf-8")), false, "Markdown export adds zero bytes to core JavaScript");
  // Extracted dependencies must also stay out of every core JS chunk, not just their lazy entry views.
  const coreModules = new Set(js.flatMap((entry) => app.chunkModules.get(decodeURIComponent(entry.url.slice(1))) ?? []));
  assert.ok(coreModules.has("src/main.tsx"), "module attribution captured the core entry");
  for (const extracted of [
    "src/components/ModelPicker.tsx",
    "src/components/ProviderInstanceIcon.tsx",
    "src/components/ModelPickerAccount.tsx",
    "src/components/AddProviderButton.tsx",
    "src/lib/modelPicker.ts",
    "src/lib/useModelPickerData.ts",
    "src/components/ToolCallGroup.tsx",
    "src/lib/toolCalls.ts",
    "src/components/SideChatPanels.tsx",
    "src/components/HelpTip.tsx",
    "src/lib/helpTopics.ts",
    "src/lib/remoteSetup.ts",
    "src/components/StarterRoutineDialog.tsx",
    "src/lib/starterRoutines.ts",
    "src/lib/routines.ts",
    "src/components/ThreadFamily.tsx",
    "src/store/routineRuns.ts",
    "src/store/avatarDrawings.ts",
    "src/components/useAvatarDrawing.ts",
    "src/lib/avatarDrawing.ts",
    "src/lib/voiceChat.ts",
    "src/lib/usageApi.ts",
  ]) {
    assert.equal(coreModules.has(extracted), false, `${extracted} stays out of core JS`);
  }
  // Both avatar validators share their error text; only the current one installs with the shell.
  const validators = app.manifest.entries.filter((entry) => entry.url.endsWith(".js") && app.files.get(decodeURIComponent(entry.url.slice(1))).includes("leaves the safe area"));
  assert.deepEqual(validators.map((entry) => Boolean(entry.optional)).sort(), [false, true], "the 0.2 avatar validator is optional");
  // Core JS wraps dynamic imports of optional chunks with the retry helper so WebKit bug 327747 cannot poison retries.
  const coreEntryJs = js.map((entry) => app.files.get(decodeURIComponent(entry.url.slice(1))).toString()).join("\n");
  const retryHelperMatch = /function\s+([$\w]+)\([^)]*\)\{const u=new URL\(s,import\.meta\.url\)\.href;return globalThis\.__threebotRetryImport\?globalThis\.__threebotRetryImport\(/.exec(coreEntryJs);
  assert.ok(retryHelperMatch, "core entry defines the dynamic-import retry helper");
  const retryHelper = retryHelperMatch[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const view of ["ModelPicker", "ToolCallGroup", "SideChatPanels", "StarterRoutineDialog"]) {
    const chunkName = app.manifest.entries.find((entry) => new RegExp(`/${view}-[^/]+\\.js$`).test(entry.url))!.url.split("/").pop()!;
    const escapedChunk = chunkName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(coreEntryJs, new RegExp(`${retryHelper}\\((['"\`])\\.\\/${escapedChunk}\\1\\)`), `${view} dynamic import is wrapped with retry helper`);
  }
  // Vite's CSS preload maps and CSS-only chunk pruning must remain intact after the retry transform.
  for (const cssPrefix of ["ModelPicker-", "ToolCallGroup-", "katex-"]) {
    const cssEntry = optional.find((entry) => entry.url.endsWith(".css") && entry.url.includes(`/${cssPrefix}`));
    assert.ok(cssEntry, `${cssPrefix} stylesheet is emitted as an optional asset`);
    assert.equal(coreEntryJs.includes(cssEntry.url.slice(1)), true, `${cssPrefix} stylesheet stays referenced in Vite preload deps`);
  }
  const wrappedTargets = [...coreEntryJs.matchAll(new RegExp(`${retryHelper}\\((['"\`])\\.\\/([^'"\`]+)\\1\\)`, "g"))].map((match) => `assets/${match[2]}`);
  assert.ok(wrappedTargets.length > 0, "core entry wraps dynamic chunk imports");
  assert.deepEqual(wrappedTargets.filter((target) => !app.files.has(target)), [], "every wrapped dynamic import resolves to an emitted chunk (no pruned CSS-only chunks)");
  const runtime = worker(app);
  await runtime.lifecycle("install");
  assert.equal(runtime.claimCalls, 0, "installation must finish before activation claims pages");
  assert.equal(runtime.skipCalls, 1, "a verified update applies without waiting for every window to close");
  // The worker only installs core entries; lazy chunks stay unrequested.
  assert.deepEqual(seen.filter((url) => url !== "/").sort(), core.map((entry) => entry.url).sort());
  assert.equal(runtime.caches.stores.size, 1);
  assert.equal([...runtime.caches.stores.values()][0].size, core.length);
  await runtime.lifecycle("activate");
  assert.equal(runtime.claimCalls, 1);
  offline = true;
  const shell = await runtime.request("/?thread=example", { navigate: true });
  assert.deepEqual(Buffer.from(await shell.arrayBuffer()), app.files.get("index.html"));
  for (const entry of core) {
    const response = await runtime.request(entry.url);
    assert.equal(digest(Buffer.from(await response.arrayBuffer())), entry.sha256, `${entry.url} loads offline immediately`);
  }
  // Optional asset loads on demand when online, then becomes available offline.
  offline = false; seen.length = 0;
  const lazyEntry = optional.find((entry) => entry.url.endsWith(".js"));
  assert.ok(lazyEntry);
  const lazyOnline = await runtime.request(lazyEntry.url);
  assert.equal(digest(Buffer.from(await lazyOnline.arrayBuffer())), lazyEntry.sha256);
  assert.equal(seen.includes(lazyEntry.url), true);
  assert.equal([...runtime.caches.stores.values()][0].size, core.length + 1);
  offline = true; seen.length = 0;
  const lazyOffline = await runtime.request(lazyEntry.url);
  assert.equal(digest(Buffer.from(await lazyOffline.arrayBuffer())), lazyEntry.sha256);
  assert.equal(seen.length, 0, "subsequent load uses the stored cache without network");
  // Cache-busted `?retry=N` requests for optional JS chunks resolve to their canonical verified
  // entry and cache key, and propagate `?retry=N` to transitive optional static imports (never
  // core chunks) so WebKit bypasses poisoned module-map entries at every depth.
  const coreIndexFile = path.posix.basename(core.find((item) => /\/index-[^/]+\.js$/.test(item.url))!.url);
  for (const view of ["ModelPicker", "ToolCallGroup", "SideChatPanels", "HelpTip"]) {
    const entry = optional.find((item) => new RegExp(`/${view}-[^/]+\\.js$`).test(item.url))!;
    offline = false; seen.length = 0;
    const retriedOnline = await runtime.request(`${entry.url}?retry=1`);
    assert.ok(retriedOnline, `${view}?retry=1 is handled by the service worker`);
    const retriedBody = await retriedOnline.text();
    assert.equal(seen.includes(entry.url), true, `${view}?retry=1 fetches canonical URL`);
    assert.equal(retriedBody.includes(`${coreIndexFile}?retry=1`), false, `${view}?retry=1 keeps core chunk import canonical`);
    if (view === "SideChatPanels") {
      const helpTipFile = path.posix.basename(optional.find((item) => /\/HelpTip-[^/]+\.js$/.test(item.url))!.url);
      assert.ok(retriedBody.includes(`./${helpTipFile}?retry=1`), "SideChatPanels?retry=1 propagates ?retry=1 to HelpTip");
    }
    if (view === "HelpTip") {
      const iconFile = path.posix.basename(optional.find((item) => /\/circle-question-mark-[^/]+\.js$/.test(item.url))!.url);
      assert.ok(retriedBody.includes(`./${iconFile}?retry=1`), "HelpTip?retry=1 propagates ?retry=1 to circle-question-mark");
    }
    offline = true; seen.length = 0;
    const canonicalOffline = await runtime.request(entry.url);
    assert.ok(canonicalOffline, `${view} canonical URL is served from cache offline`);
    assert.equal(digest(Buffer.from(await canonicalOffline.arrayBuffer())), entry.sha256, `${view} cached canonical bytes remain unmodified and SHA-256 verified`);
    assert.equal(seen.length, 0);
    const retriedOffline = await runtime.request(`${entry.url}?retry=2`);
    assert.ok(retriedOffline, `${view}?retry=2 serves cached canonical entry offline`);
    const retriedOfflineBody = await retriedOffline.text();
    assert.equal(retriedOfflineBody.includes(`${coreIndexFile}?retry=2`), false, `${view}?retry=2 keeps core chunk import canonical`);
    if (view === "SideChatPanels") {
      const helpTipFile = path.posix.basename(optional.find((item) => /\/HelpTip-[^/]+\.js$/.test(item.url))!.url);
      assert.ok(retriedOfflineBody.includes(`./${helpTipFile}?retry=2`), "SideChatPanels?retry=2 propagates ?retry=2 offline");
    }
    assert.equal(seen.length, 0);
    assert.equal(await runtime.request(`${entry.url}?other=1`), undefined, "non-retry query params are not intercepted");
  }
  const total = app.manifest.entries.reduce((sum, entry) => sum + app.files.get(decodeURIComponent(entry.url.slice(1))).length, 0);
  const coreBytes = core.reduce((sum, entry) => sum + app.files.get(decodeURIComponent(entry.url.slice(1))).length, 0);
  t.diagnostic(`Total assets ${app.manifest.entries.length} (${total} bytes); Core precache ${core.length} files (${coreBytes} bytes); Optional ${optional.length} files.`);
});

test("API, T3, auth, cross-origin, unknown static and mutations never enter shell cache", async () => {
  serve(app);
  const runtime = worker(app);
  await runtime.lifecycle("install");
  offline = true;
  for (const pathname of ["/api", "/api/session", "/t3", "/t3/ws", "/cdn-cgi/access/login", "/login", "/logout", "/auth/callback", "/private.png", "https://external.invalid/assets/app.js"]) {
    assert.equal(await runtime.request(pathname), undefined, pathname);
    if (!pathname.includes("private.png") && !pathname.includes("external")) assert.equal(await runtime.request(pathname, { navigate: true }), undefined, pathname + " navigation");
  }
  assert.equal(await runtime.request("/", { method: "POST", navigate: true }), undefined);
  assert.equal(await runtime.request(coreEntries(app.manifest).find((entry) => entry.url.endsWith(".js")).url + "?private=token"), undefined);
  assert.equal([...runtime.caches.stores.values()][0].size, coreEntries(app.manifest).length);
});

test("SHA-verified static JS and CSS load offline even when request Origin differs from precaching", async () => {
  serve(app);
  const runtime = worker(app);
  await runtime.lifecycle("install"); await runtime.lifecycle("activate");
  const cache = await runtime.caches.open((await runtime.caches.keys())[0]);
  offline = true;
  for (const suffix of [".js", ".css"]) {
    const entry = coreEntries(app.manifest).find((entry) => entry.url.endsWith(suffix));
    assert.ok(entry);
    const query = new Request(origin + entry.url, { headers: { Origin: origin } });
    assert.equal(query.headers.get("origin"), origin, "the simulated fetch-event request actually carries Origin");
    assert.ok(await cache.match(origin + entry.url));
    assert.equal(await cache.match(query), undefined, "normal Cache matching respects Vary: Origin");
    assert.ok(await cache.match(query, { ignoreVary: true }));
    const response = await runtime.request(entry.url, { headers: { Origin: origin } });
    assert.equal(digest(Buffer.from(await response.arrayBuffer())), entry.sha256);
  }
});

for (const kind of ["missing", "redirect", "login-html"]) test(`first install rejects ${kind} asset and leaves prior caches intact`, async () => {
  serve(app);
  failure = { url: kind === "login-html" ? "/index.html" : coreEntries(app.manifest).find((entry) => entry.url.endsWith(".js")).url, kind };
  const caches = cacheStorage(); await caches.open("bot-shell-v7"); await caches.open("unrelated-app-cache");
  const runtime = worker(app, caches);
  await assert.rejects(runtime.lifecycle("install"));
  assert.deepEqual(await caches.keys(), ["bot-shell-v7", "unrelated-app-cache"]);
  assert.equal(runtime.claimCalls, 0);
  assert.equal(runtime.skipCalls, 0);
  assert.equal(seen.includes("/cdn-cgi/access/login"), false, "an Access redirect is never followed");
});

test("an edge rewriting the page per request cannot block an update", async () => {
  serve(app);
  failure = { url: "/index.html", kind: "edge-script" };
  const runtime = worker(app);
  await runtime.lifecycle("install");
  assert.equal(runtime.skipCalls, 1);
  assert.equal([...runtime.caches.stores.values()][0].size, coreEntries(app.manifest).length);
  offline = true;
  assert.match(await (await runtime.request("/", { navigate: true })).text(), /__CF\$cv\$params/);
});

test("a dropped connection retries the file instead of abandoning the update", async () => {
  serve(app);
  failure = { url: coreEntries(app.manifest).find((entry) => entry.url.endsWith(".js")).url, kind: "flaky" };
  const runtime = worker(app);
  await runtime.lifecycle("install");
  assert.equal(failure.drops, 3);
  assert.equal([...runtime.caches.stores.values()][0].size, coreEntries(app.manifest).length);
});

test("an interrupted install resumes without downloading verified files again", async () => {
  serve(app);
  const caches = cacheStorage();
  const key = "bot-shell2-" + encodeURIComponent(app.manifest.base) + "-" + app.manifest.revision;
  const core = coreEntries(app.manifest);
  const first = core[0];
  const cache = await caches.open(key);
  const second = core[1];
  await cache.put(new URL(first.url, origin), new Response(app.files.get(decodeURIComponent(first.url.slice(1)))));
  await cache.put(new URL(second.url, origin), new Response("interrupted entry"));
  await worker(app, caches).lifecycle("install");
  assert.equal(seen.includes(first.url), false);
  assert.equal(seen.includes(second.url), true);
  assert.equal(seen.filter((url) => url !== "/").length, core.length - 1);
});

test("activating an update reloads open windows once, and a first install does not", async () => {
  serve(app);
  const caches = cacheStorage();
  const first = worker({ ...app, openWindows: [`${origin}/`] }, caches);
  await first.lifecycle("install"); await first.lifecycle("activate");
  assert.deepEqual(first.navigated, []);
  serve(update);
  const next = worker({ ...update, openWindows: [`${origin}/?bot=main`] }, caches);
  await next.lifecycle("install"); await next.lifecycle("activate");
  assert.deepEqual(next.navigated, [`${origin}/?bot=main`]);
});

test("content revisions migrate only this app's caches on activation, leaving old shell usable while waiting", async () => {
  serve(app);
  const caches = cacheStorage();
  await caches.open("bot-shell-v7"); await caches.open("unrelated-app-cache"); await caches.open("bot-shell-%2Fnested%2Fbot%2F-retained");
  const old = worker(app, caches);
  await old.lifecycle("install"); await old.lifecycle("activate");
  const oldKey = (await caches.keys()).find((key) => key.endsWith(app.manifest.revision));
  assert.ok(oldKey);
  assert.equal((await caches.keys()).includes("bot-shell-v7"), false);
  assert.notEqual(app.manifest.revision, update.manifest.revision);
  serve(update);
  const next = worker(update, caches);
  const changed = coreEntries(update.manifest).filter((entry) => !coreEntries(app.manifest).some((old) => old.url === entry.url && old.sha256 === entry.sha256));
  failure = { url: changed.find((entry) => entry.url.endsWith(".js")).url, kind: "missing" };
  await assert.rejects(next.lifecycle("install"));
  assert.deepEqual(Buffer.from(await (await old.request("/", { navigate: true })).arrayBuffer()), app.files.get("index.html"));
  failure = undefined;
  seen.length = 0;
  await next.lifecycle("install");
  assert.deepEqual(seen.filter((url) => url !== "/").sort(), changed.map((entry) => entry.url).sort());
  assert.ok((await caches.keys()).includes(oldKey), "waiting update cannot delete active old shell");
  offline = true;
  assert.deepEqual(Buffer.from(await (await old.request("/", { navigate: true })).arrayBuffer()), app.files.get("index.html"));
  await next.lifecycle("activate");
  assert.deepEqual(Buffer.from(await (await next.request("/", { navigate: true })).arrayBuffer()), update.files.get("index.html"));
  assert.equal((await caches.keys()).includes(oldKey), true);
  assert.ok((await caches.keys()).includes("unrelated-app-cache"));
  assert.ok((await caches.keys()).includes("bot-shell-%2Fnested%2Fbot%2F-retained"));
});

test("an update after a rollback retains the last active shell", async () => {
  const caches = cacheStorage();
  for (const build of [app, update, app, later, app]) {
    serve(build);
    const runtime = worker(build, caches);
    await runtime.lifecycle("install"); await runtime.lifecycle("activate");
  }
  assert.deepEqual(seen.filter((url) => url !== "/"), [], "the rollback reuses every entry of the last active build");
});

test("changing the iOS status bar style replaces the precached shell, and switching back replaces it again", async () => {
  const translucent = withStatusBar(app, "black-translucent");
  assert.notEqual(translucent.manifest.revision, app.manifest.revision);
  const indexMarkers = (build) => build.manifest.entries.find((entry) => entry.url.endsWith("/index.html")).markers;
  assert.ok(indexMarkers(app).includes('name="apple-mobile-web-app-status-bar-style" content="default"'), "the built shell requires the default marker");
  assert.ok(indexMarkers(translucent).includes('name="apple-mobile-web-app-status-bar-style" content="black-translucent"'), "the rewritten worker requires the translucent marker");
  const caches = cacheStorage();
  serve(app);
  const first = worker(app, caches);
  await first.lifecycle("install"); await first.lifecycle("activate");
  offline = true;
  assert.match(await (await first.request("/", { navigate: true })).text(), /content="default"/);
  offline = false;
  // A different style cannot reuse the old cached index.html: the markers do not match, so it fetches the rewritten page.
  serve(translucent);
  const second = worker(translucent, caches);
  await second.lifecycle("install"); await second.lifecycle("activate");
  offline = true;
  assert.match(await (await second.request("/", { navigate: true })).text(), /content="black-translucent"/);
  offline = false;
  // Returning to default needs the same refresh in reverse.
  serve(app);
  const third = worker(app, caches);
  await third.lifecycle("install"); await third.lifecycle("activate");
  offline = true;
  assert.match(await (await third.request("/", { navigate: true })).text(), /content="default"/);
});

test("non-root base emits scoped manifest, cache and offline navigation without intercepting sibling apps", async () => {
  serve(nested);
  const manifest = JSON.parse(nested.files.get("manifest.webmanifest"));
  assert.equal(manifest.start_url, "/nested/bot/");
  assert.equal(manifest.scope, "/nested/bot/");
  assert.ok(manifest.icons.every((icon) => icon.src.startsWith("/nested/bot/")));
  assert.ok(nested.manifest.entries.every((entry) => entry.url.startsWith("/nested/bot/")));
  const runtime = worker(nested);
  await runtime.lifecycle("install"); await runtime.lifecycle("activate"); offline = true;
  assert.deepEqual(Buffer.from(await (await runtime.request("/nested/bot/thread", { navigate: true })).arrayBuffer()), nested.files.get("index.html"));
  assert.equal(await runtime.request("/nested/bot/api/session", { navigate: true }), undefined);
  assert.equal(await runtime.request("/nested/other/", { navigate: true }), undefined);
  assert.equal(await runtime.request("/", { navigate: true }), undefined);
});

test("unfetched optional assets fail gracefully when offline without crashing shell", async () => {
  serve(app);
  const runtime = worker(app);
  await runtime.lifecycle("install"); await runtime.lifecycle("activate");
  offline = true;
  const unvisited = optionalEntries(app.manifest).find((entry) => entry.url.endsWith(".js"));
  assert.ok(unvisited);
  await assert.rejects(runtime.request(unvisited.url));
  // Core navigation remains fully functional
  const shell = await runtime.request("/", { navigate: true });
  assert.deepEqual(Buffer.from(await shell.arrayBuffer()), app.files.get("index.html"));
});

test("an update serves a lazy chunk the previous shell cached on demand, and never other bytes under its name", async () => {
  serve(update);
  const caches = cacheStorage();
  const first = worker(update, caches);
  await first.lifecycle("install"); await first.lifecycle("activate");
  const lazy = optionalEntries(update.manifest).find((entry) => entry.url.endsWith(".js"));
  assert.ok(lazy);
  await (await first.request(lazy.url)).arrayBuffer();
  serve(sameLazy);
  assert.ok(optionalEntries(sameLazy.manifest).some((entry) => entry.url === lazy.url && entry.sha256 === lazy.sha256), "the chunk is unchanged across these builds");
  const next = worker(sameLazy, caches);
  await next.lifecycle("install"); await next.lifecycle("activate");
  offline = true;
  const reusedChunk = await next.request(lazy.url);
  assert.equal(digest(Buffer.from(await reusedChunk.arrayBuffer())), lazy.sha256, "first use offline after the update still loads");

  // Another release's bytes stored under this build's name are refused, offline and online.
  offline = false;
  serve(later);
  const tampered = cacheStorage();
  const laterLazy = optionalEntries(later.manifest).find((entry) => entry.url.endsWith(".js"));
  await (await tampered.open("bot-shell2-%2F-older")).put(new URL(laterLazy.url, origin).href, new Response('export const diagram = "older";'));
  const third = worker(later, tampered);
  await third.lifecycle("install"); await third.lifecycle("activate");
  offline = true;
  await assert.rejects(third.request(laterLazy.url));
  offline = false; seen.length = 0;
  const fresh = await third.request(laterLazy.url);
  assert.equal(digest(Buffer.from(await fresh.arrayBuffer())), laterLazy.sha256);
  assert.deepEqual(seen, [laterLazy.url]);
});

test("a push shows the Bot's icon, badge and timestamp", async () => {
  const runtime = worker(app);
  const notice = await runtime.push({
    title: "Alpha",
    body: "Waiting for you",
    tag: "waiting:alpha:thread-1",
    url: "/?bot=alpha&thread=thread-1",
    icon: "/api/bots/alpha/avatar.png",
    badge: "/api/bots/alpha/badge.png",
    timestamp: 1_700_000_000_000,
  });
  assert.ok(notice);
  const options = notice.options as NotificationOptions & { timestamp?: number };
  assert.equal(notice.title, "Alpha");
  assert.equal(options.body, "Waiting for you");
  assert.equal(options.tag, "waiting:alpha:thread-1");
  // Fetched once, then handed over as data, so Android never fetches it at display time.
  assert.equal(options.icon, `data:image/png;base64,${BOT_PNG.toString("base64")}`);
  assert.equal(options.badge, `data:image/png;base64,${BOT_PNG.toString("base64")}`);
  assert.equal(options.timestamp, 1_700_000_000_000);
  assert.equal((options.data as { url?: string }).url, "/?bot=alpha&thread=thread-1");
  assert.equal("renotify" in options, false, "a replacement stays quiet");

  const renotified = await runtime.push({
    title: "Alpha",
    body: "Waiting for you",
    tag: "waiting:alpha:thread-1",
    url: "/?bot=alpha&thread=thread-1&request=req-2",
    renotify: true,
    kind: "waiting",
  });
  assert.ok(renotified);
  assert.equal((renotified.options as NotificationOptions & { renotify?: boolean }).renotify, true, "a newly arrived waiting request sets renotify");
});

test("a delayed resolved push does not close or overwrite a newer waiting notice with the same tag", async () => {
  const runtime = worker(app);
  // Even if the newer wait's display timestamp is earlier than the old resolution's wall clock, monotonic sentAt orders them.
  await runtime.push({ title: "Alpha", body: "Waiting for you", tag: "waiting:alpha:thread-1", url: "/?bot=alpha&thread=thread-1&request=req-2", timestamp: 1_000, sentAt: 3_000, kind: "waiting", renotify: true });
  await runtime.push({ title: "Alpha", body: "Answered", tag: "waiting:alpha:thread-1", url: "/?bot=alpha&thread=thread-1", timestamp: 2_500, sentAt: 2_000, kind: "resolved", show: true });
  assert.deepEqual(runtime.tray.map((notice) => [notice.tag, notice.body]), [["waiting:alpha:thread-1", "Waiting for you"]]);
  // A resolution at or after the waiting notice's sentAt still closes it cleanly.
  await runtime.push({ title: "Alpha", body: "Answered", tag: "waiting:alpha:thread-1", url: "/?bot=alpha&thread=thread-1", timestamp: 4_000, sentAt: 4_000, kind: "resolved" });
  assert.deepEqual(runtime.tray.map((notice) => [notice.tag, notice.body]), [["waiting:alpha:thread-1", "Answered"]]);
});

test("a resolved push closes that conversation's notice and shows nothing", async () => {
  const runtime = worker(app);
  await runtime.push({ title: "Alpha", body: "A side chat is waiting for you", tag: "waiting:alpha:side-1", url: "/?bot=alpha&thread=side-1", kind: "waiting" });
  await runtime.push({ title: "Alpha", body: "A side chat is waiting for you", tag: "waiting:alpha:side-2", url: "/?bot=alpha&thread=side-2", kind: "waiting" });
  assert.deepEqual(runtime.tray.map((notice) => notice.tag), ["waiting:alpha:side-1", "waiting:alpha:side-2"], "two waiting side chats stay visible");
  await runtime.push({ title: "Alpha", body: "Answered", tag: "waiting:alpha:side-1", url: "/?bot=alpha&thread=side-1", kind: "resolved" });
  assert.equal(runtime.shown.length, 2, "nothing new is shown");
  assert.deepEqual(runtime.tray.map((notice) => notice.tag), ["waiting:alpha:side-2"]);
});

test("resolving the last notice with no window in view leaves a quiet Answered notice, not Chromium's own", async () => {
  const runtime = worker(app);
  await runtime.push({ title: "Alpha", body: "Waiting for you", tag: "waiting:alpha:main", url: "/?bot=alpha&thread=main", kind: "waiting" });
  await runtime.push({ title: "Alpha", body: "Answered", tag: "waiting:alpha:main", url: "/?bot=alpha&thread=main", icon: "/api/bots/alpha/avatar.png", kind: "resolved" });
  assert.deepEqual(runtime.tray.map((notice) => [notice.tag, notice.title]), [["waiting:alpha:main", "Alpha"]]);
  const quiet = runtime.shown.at(-1)!;
  assert.equal(quiet.options.body, "Answered");
  assert.equal(quiet.options.silent, true);
  assert.equal(quiet.options.icon, `data:image/png;base64,${BOT_PNG.toString("base64")}`, "still the Bot's own face");
});

test("a resolution that arrives while its waiting notice is still loading closes it afterwards", async () => {
  const runtime = worker({ ...app, showDelay: 30 });
  const waiting = runtime.pushStarted({ title: "Alpha", body: "Waiting for you", tag: "waiting:alpha:side-1", url: "/", icon: "/api/bots/alpha/avatar.png", kind: "waiting" });
  const resolved = runtime.pushStarted({ title: "Alpha", body: "Answered", tag: "waiting:alpha:side-1", url: "/", kind: "resolved" });
  await Promise.all([waiting, resolved]);
  // Out of order, the waiting notice would land last and stay; in turn, the answer has the last word.
  assert.deepEqual(runtime.tray.map((notice) => [notice.tag, notice.body]), [["waiting:alpha:side-1", "Answered"]]);
});

test("two resolutions at once leave one Answered notice, not one each", async () => {
  const runtime = worker({ ...app, trayDelay: 5, showDelay: 20 });
  await runtime.push({ title: "Alpha", body: "Waiting for you", tag: "waiting:alpha:side-1", url: "/", kind: "waiting" });
  await runtime.push({ title: "Alpha", body: "Waiting for you", tag: "waiting:alpha:side-2", url: "/", kind: "waiting" });
  await Promise.all([
    runtime.pushStarted({ title: "Alpha", body: "Answered", tag: "waiting:alpha:side-1", url: "/", kind: "resolved" }),
    runtime.pushStarted({ title: "Alpha", body: "Answered", tag: "waiting:alpha:side-2", url: "/", kind: "resolved" }),
  ]);
  assert.deepEqual(runtime.tray.map((notice) => notice.body), ["Answered"]);
});

test("Firefox's resolution always leaves a quiet notice, so it never spends push quota", async () => {
  const runtime = worker(app);
  await runtime.push({ title: "Alpha", body: "Waiting for you", tag: "waiting:alpha:side-1", url: "/", kind: "waiting" });
  await runtime.push({ title: "Alpha", body: "Waiting for you", tag: "waiting:alpha:side-2", url: "/", kind: "waiting" });
  await runtime.push({ title: "Alpha", body: "Answered", tag: "waiting:alpha:side-1", url: "/", kind: "resolved", show: true });
  assert.deepEqual(runtime.tray.map((notice) => [notice.tag, notice.title]), [["waiting:alpha:side-2", "Alpha"], ["waiting:alpha:side-1", "Alpha"]]);
  assert.equal(runtime.shown.at(-1)!.options.body, "Answered");
  assert.equal(runtime.shown.at(-1)!.options.silent, true);
});

test("resolving the last notice while a window is in view just closes it", async () => {
  const runtime = worker({ ...app, openWindows: ["http://127.0.0.1:4173/"], visible: true });
  await runtime.push({ title: "Alpha", body: "Waiting for you", tag: "waiting:alpha:main", url: "/", kind: "waiting" });
  await runtime.push({ title: "Alpha", body: "Answered", tag: "waiting:alpha:main", url: "/", kind: "resolved" });
  assert.deepEqual(runtime.tray, []);
  assert.equal(runtime.shown.length, 1);
});

test("offline with nothing cached, the push's own small copies show the Bot", async () => {
  const runtime = worker(app);
  offline = true;
  const notice = await runtime.push({ title: "Alpha", body: "Finished", tag: "alpha", url: "/", icon: "/api/bots/alpha/avatar.png?v=one", badge: "/api/bots/alpha/badge.png?v=one", iconData: EMBEDDED, badgeData: "data:image/png;base64,iVBORw==", kind: "finished" });
  offline = false;
  assert.equal(notice!.options.icon, EMBEDDED);
  assert.equal(notice!.options.badge, "data:image/png;base64,iVBORw==");
});

test("once fetched, a Bot's icon shows offline at full size, and a new look replaces the old one", async () => {
  const runtime = worker(app);
  await runtime.push({ title: "Alpha", body: "Finished", tag: "alpha", url: "/", icon: "/api/bots/alpha/avatar.png?v=one", iconData: EMBEDDED, kind: "finished" });
  offline = true;
  const cached = await runtime.push({ title: "Alpha", body: "Finished", tag: "alpha", url: "/", icon: "/api/bots/alpha/avatar.png?v=one", iconData: EMBEDDED, kind: "finished" });
  offline = false;
  assert.equal(cached!.options.icon, `data:image/png;base64,${BOT_PNG.toString("base64")}`);
  await runtime.push({ title: "Alpha", body: "Finished", tag: "alpha", url: "/", icon: "/api/bots/alpha/avatar.png?v=two", kind: "finished" });
  const icons = [...runtime.caches.stores.entries()].find(([name]) => name.startsWith("bot-icons-"))![1];
  assert.deepEqual([...icons.keys()].map((url) => new URL(url).search), ["?v=two"]);
});

test("a cache that can't be opened still shows the fetched image", async () => {
  const broken = cacheStorage();
  const runtime = worker(app, { ...broken, async open(name) { if (name.startsWith("bot-icons-")) throw new Error("quota"); return broken.open(name); } });
  const notice = await runtime.push({ title: "Alpha", body: "Finished", tag: "alpha", url: "/", icon: "/api/bots/alpha/avatar.png?v=one", iconData: EMBEDDED, kind: "finished" });
  assert.equal(notice!.options.icon, `data:image/png;base64,${BOT_PNG.toString("base64")}`);
});

test("a sign-in page instead of the image falls back to the push's own copy, and is not kept", async () => {
  const runtime = worker(app);
  failure = { url: "/api/bots/alpha/avatar.png?v=signed-out", kind: "login-html" };
  const notice = await runtime.push({ title: "Alpha", body: "Finished", tag: "alpha", url: "/", icon: "/api/bots/alpha/avatar.png?v=signed-out", iconData: EMBEDDED, kind: "finished" });
  failure = undefined;
  assert.equal(notice!.options.icon, EMBEDDED);
  const icons = [...runtime.caches.stores.entries()].find(([name]) => name.startsWith("bot-icons-"))?.[1];
  assert.equal(icons?.size ?? 0, 0);
});

test("a push with no icon keeps the app icon and drops malformed extras", async () => {
  const runtime = worker(app);
  const notice = await runtime.push({
    body: "Finished",
    timestamp: Number.NaN,
    badge: 42,
  });
  assert.ok(notice);
  const options = notice.options as NotificationOptions & { timestamp?: number };
  assert.equal(notice.title, "Threebot");
  assert.equal(options.tag, "threebot");
  assert.equal(options.icon, "/icon-192.png");
  assert.equal(options.timestamp, undefined);
  assert.equal(options.badge, undefined);
});

test("a notification click navigates the open window, and opens a new one when it cannot", async () => {
  const runtime = worker({ ...app, openWindows: [`${origin}/`] });
  await runtime.click({ url: "/?bot=alpha&thread=thread-1" });
  assert.deepEqual(runtime.navigated, [`${origin}/?bot=alpha&thread=thread-1`]);
  const failing = worker({ ...app, openWindows: [`${origin}/`], navigateFails: true });
  await failing.click({ url: "/?bot=beta" });
  assert.deepEqual(failing.opened, [`${origin}/?bot=beta`]);
});

test("cold: a notification click with no window open launches the app on the exact link", async () => {
  const runtime = worker({ ...app, openWindows: [] });
  await runtime.click({ url: "/?bot=alpha&thread=environment-thread&environment=mac-mini&request=request-1" });
  assert.deepEqual(runtime.opened, [`${origin}/?bot=alpha&thread=environment-thread&environment=mac-mini&request=request-1`]);
  assert.deepEqual(runtime.navigated, []);
});

test("warm: an open window goes to the link in place, without a reload", async () => {
  const runtime = worker({ ...app, openWindows: [`${origin}/?bot=beta`], pageAnswers: true });
  await runtime.click({ url: "/?bot=alpha&thread=side-1&request=request-1" });
  assert.deepEqual(runtime.posted, [{ window: 0, message: { type: "threebot:open-link", url: `${origin}/?bot=alpha&thread=side-1&request=request-1` } }]);
  assert.deepEqual(runtime.focusedWindows, [0]);
  assert.deepEqual([runtime.navigated, runtime.opened], [[], []], "nothing reloads or opens");
  // A room's notice takes the same path.
  await runtime.click({ url: "/?room=design" });
  assert.equal(runtime.posted.at(-1)?.message.url, `${origin}/?room=design`);
});

test("warm: the window last looked at gets the link, and one that can't open it in place is navigated", async () => {
  const runtime = worker({ ...app, openWindows: [`${origin}/`, `${origin}/?bot=beta`], focusedWindow: 1, pageAnswers: false });
  await runtime.click({ url: "/?bot=alpha" });
  assert.deepEqual(runtime.posted.map((entry) => entry.window), [1]);
  assert.deepEqual(runtime.navigated, [`${origin}/?bot=alpha`], "the page said no: the link loads instead");
  // An older page that never answers is navigated after a short wait, not left where it was.
  const silent = worker({ ...app, openWindows: [`${origin}/`], pageAnswers: "silent" });
  const started = Date.now();
  await silent.click({ url: "/?bot=alpha&thread=thread-1" });
  assert.deepEqual(silent.navigated, [`${origin}/?bot=alpha&thread=thread-1`]);
  assert.ok(Date.now() - started < 5_000);
});

// ---------- Web Share Target ----------
// The app's reader (web/src/lib/shareTarget.ts) reads back what the produced worker stored, so a
// change to either side of the handoff fails here.
const manifestOf = (build) => JSON.parse(new TextDecoder().decode(build.files.get("manifest.webmanifest")));

function shareIdOf(response) {
  assert.equal(response.status, 303, "the worker redirects a share into the app");
  const location = new URL(response.headers.get("location"));
  const id = location.searchParams.get("share");
  assert.ok(isShareId(id), "the redirect names a payload id");
  return { location, id };
}

test("the manifest advertises a POST share target at the app's own scope", () => {
  const root = manifestOf(app);
  assert.deepEqual(root.share_target, {
    action: "/share-target",
    method: "POST",
    enctype: "multipart/form-data",
    params: {
      title: "title",
      text: "text",
      url: "url",
      files: [{ name: "files", accept: root.share_target.params.files[0].accept }],
    },
  });
  assert.ok(root.share_target.params.files[0].accept.includes("image/*"));
  // A nested base keeps the action inside the worker's scope, where a POST reaches this worker.
  assert.equal(manifestOf(nested).share_target.action, "/nested/bot/share-target");
  assert.equal(manifestOf(nested).scope, "/nested/bot/");
});

test("a share target POST is stored for the app and opens it on ?share=<id>", async () => {
  serve(app);
  const runtime = worker(app);
  const form = new FormData();
  form.set("title", "A page");
  form.set("text", "Read this");
  form.set("url", "https://example.com/page");
  form.append("files", new File(["hello"], "note.txt", { type: "text/plain" }));
  form.append("files", new File(["hidden"], "../outside.txt", { type: "text/plain" }));
  const { location, id } = shareIdOf(await runtime.request("/share-target", { method: "POST", body: form, navigate: true }));
  assert.equal(location.pathname, "/");
  const read = await readShare(runtime.caches, shareBase(location.href), id);
  assert.equal(read.state, "ready");
  assert.equal(read.payload.title, "A page");
  assert.equal(read.payload.url, "https://example.com/page");
  assert.deepEqual(read.payload.files, [
    { name: "note.txt", mimeType: "text/plain", size: 5, stored: true },
    { name: "outside.txt", mimeType: "text/plain", size: 6, stored: true },
  ]);
  assert.ok(read.files[0] instanceof File, "the app gets a File back");
  assert.equal(await read.files[0].text(), "hello");
  assert.equal(shareMessage(read.payload), "A page\n\nRead this\n\nhttps://example.com/page");
});

test("a GET fallback and too many files still reach the app, the extra one flagged", async () => {
  serve(app);
  const runtime = worker(app);
  const query = shareIdOf(await runtime.request("/share-target?text=Hello%20there&url=https%3A%2F%2Fexample.com", { navigate: true }));
  const queryShare = await readShare(runtime.caches, shareBase(query.location.href), query.id);
  assert.equal(queryShare.state, "ready");
  assert.equal(queryShare.payload.text, "Hello there");
  assert.deepEqual(queryShare.payload.files, []);

  const form = new FormData();
  form.set("text", "A dozen files");
  for (let index = 0; index < 11; index++) form.append("files", new File(["bytes"], `row-${index}.txt`, { type: "text/plain" }));
  const many = shareIdOf(await runtime.request("/share-target", { method: "POST", body: form, navigate: true }));
  const manyShare = await readShare(runtime.caches, shareBase(many.location.href), many.id);
  assert.equal(manyShare.state, "ready");
  assert.equal(manyShare.payload.files.length, 11);
  assert.ok(manyShare.payload.files.slice(0, 10).every((file) => file.stored), "ten files come through");
  assert.deepEqual(manyShare.payload.files[10], { name: "row-10.txt", mimeType: "text/plain", size: 5, stored: false, reason: "too-many" }, "the row says why it stays behind");
  assert.equal((await readShare(runtime.caches, shareBase(query.location.href), query.id)).state, "unavailable", "only the newest handoff is kept");
});

test("an empty share opens the app without a payload, and an unreadable body is still a clean start", async () => {
  serve(app);
  const runtime = worker(app);
  const empty = await runtime.request("/share-target?other=1", { navigate: true });
  assert.equal(empty.status, 303);
  assert.equal(empty.headers.get("location"), `${origin}/`);
  const broken = await runtime.request("/share-target", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=nope" }, body: "not a form", navigate: true });
  assert.equal(broken.status, 303);
  assert.equal(broken.headers.get("location"), `${origin}/`);
});

test("a nested app scope stores a share under its own base", async () => {
  serve(nested);
  const runtime = worker(nested);
  const form = new FormData();
  form.set("text", "Nested");
  const { location, id } = shareIdOf(await runtime.request("/nested/bot/share-target", { method: "POST", body: form, navigate: true }));
  assert.equal(location.pathname, "/nested/bot/");
  const read = await readShare(runtime.caches, shareBase(location.href), id);
  assert.equal(read.state, "ready");
  assert.equal(read.payload.text, "Nested");
});

test("libraries keep their file names when only the app changes, so an update doesn't download them again", () => {
  // A chunk's name covers what it imports, so a library chunk that imports app code is renamed by every app change.
  const chunks = ([...app.chunkModules.keys()] as string[]).filter((name) => app.files.has(name));
  const imports = new Map(chunks.map((name) => [name, [...app.files.get(name).toString().matchAll(/(?:from|import)\s*["']\.\/([^"']+\.js)["']/g)].map((match) => `assets/${match[1]}`)]));
  const reaches = (name: string, seen = new Set<string>()): Set<string> => {
    if (!seen.has(name)) { seen.add(name); for (const next of imports.get(name) ?? []) reaches(next, seen); }
    return seen;
  };
  const isApp = (id: string) => !id.includes("node_modules/") && !id.startsWith("\0") && !id.includes("rolldown/runtime");
  const holding = (pattern: RegExp) => {
    const found = chunks.filter((name) => app.chunkModules.get(name).some((id) => pattern.test(id)));
    assert.ok(found.length > 0, `a chunk holds ${pattern}`);
    return found;
  };
  for (const library of [/node_modules\/react-dom\//, /node_modules\/micromark\//, /node_modules\/mermaid\//, /node_modules\/katex\//, /node_modules\/pdfjs-dist\/.*pdf\.mjs$/]) {
    for (const chunk of holding(library)) for (const reached of reaches(chunk)) {
      assert.deepEqual(app.chunkModules.get(reached).filter(isApp), [], `${chunk} depends on app code in ${reached}`);
    }
  }
  assert.equal(chunks.some((name) => app.chunkModules.get(name).some((id) => id.includes("/mdast-util-to-markdown/"))), false, "the unused Markdown writer stays out");
});
