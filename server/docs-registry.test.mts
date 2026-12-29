import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BOT_DOCS_INSTRUCTIONS_SNIPPET,
  DOCS_MCP_TOOLS,
  createDocsExtraTools,
  createDocsTools,
  docsBotInstructionsSection,
} from "./docs-mcp.mts";
import { assertValidDocSlug, createDocsRegistry, isValidDocSlug } from "./docs-registry.mts";
import { createDocsRoutes } from "./routes/docs.mts";
import { createBotTools } from "./vault-mcp.mts";
import {
  checkDocsSync,
  extractFaq,
  firstSentence,
  guideJsonLd,
  INSTALL_BOX_HTML,
  formatReleaseDate,
  parseReleaseNotes,
  readReleaseEntries,
  renderDocPageHtml,
  renderRecentReleaseItems,
  renderShippedReleaseRows,
  replaceMarkedBlock,
  syncDocs,
  syncPageVersion,
  syncRoadmapCounts,
} from "../scripts/sync-docs.mts";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const textOf = (result: ToolResult) => result.content.map((part) => part.text).join("\n");

const TRAVERSAL_SLUGS = [
  "../package.json",
  "..\\package.json",
  "%2e%2e",
  "%2e%2e%2fpackage.json",
  "..%2fpackage.json",
  "mobile-ios/../../etc/passwd",
  "designs/mac-app",
  "mobile-ios.md",
  "MOBILE-IOS",
  "-leading-hyphen",
  "has space",
  "null\u0000byte",
  "",
];

async function httpFixture(t: TestContext, routes = createDocsRoutes()) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handled = await routes.handle(req, res, url);
    if (!handled) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unhandled" }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}`, port };
}

/** Raw TCP HTTP request so Node's fetch/URL cannot normalize `../` before hitting the route handler. */
async function rawHttpRequest(port: number, method: string, rawPath: string, headers: Record<string, string> = {}) {
  return await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: rawPath, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("docs registry lists, searches, and reads canonical v0.2 docs offline", async () => {
  const registry = createDocsRegistry();
  const list = await registry.list();
  const slugs = new Set(list.map((doc) => doc.slug));

  for (const required of [
    "mobile-ios",
    "mobile-android",
    "troubleshooting",
    "routines",
    "themes",
    "catalog-templates",
    "self-hosting",
    "mcp",
    "harnesses",
    "architecture",
    "cloudflare-access",
    "sandbox",
    "migrate-from-hermes",
  ]) {
    assert.ok(slugs.has(required), `expected canonical doc "${required}" to be indexed`);
  }

  // Internal design memos under docs/designs/ are excluded from the public/agent docs registry.
  assert.equal(slugs.has("mac-app"), false);
  assert.equal(slugs.has("bot-usage"), false);

  const ios = await registry.read("mobile-ios");
  assert.ok(ios);
  assert.equal(ios.slug, "mobile-ios");
  assert.equal(ios.title, "Mobile Setup — iOS");
  assert.equal(ios.category, "Mobile");
  assert.ok(ios.summary.length > 20);
  assert.ok(ios.headings.length >= 4);
  assert.match(ios.content, /Add to Home Screen/u);
  assert.match(ios.content, /16\.4/u);
  assert.match(ios.content, /PKCE/u);

  const android = await registry.read("mobile-android");
  assert.ok(android);
  assert.match(android.content, /WebAPK/u);
  assert.match(android.content, /Share Target/u);

  const troubleshooting = await registry.read("troubleshooting");
  assert.ok(troubleshooting);
  assert.match(troubleshooting.content, /zstd/u);
  assert.match(troubleshooting.content, /PowerShell 5\.1/u);
  assert.match(troubleshooting.content, /launchd/u);

  const iosSearch = await registry.search("iOS 16.4 Web Push Safari");
  assert.ok(iosSearch.length > 0);
  assert.equal(iosSearch[0].slug, "mobile-ios");
  assert.ok(iosSearch[0].score > 0);
  assert.ok(iosSearch[0].snippet.length > 0);

  const androidSearch = await registry.search("Android Chrome WebAPK Share Target");
  assert.equal(androidSearch[0]?.slug, "mobile-android");

  const gateSearch = await registry.search("Zero-Token Gate Scripts Fallback Model Chains");
  assert.equal(gateSearch[0]?.slug, "routines");

  const themeSearch = await registry.search("Open VSX custom CSS typography");
  assert.equal(themeSearch[0]?.slug, "themes");

  const catalogSearch = await registry.search("threebot-template-v2 threebot-catalog OpenClaw");
  assert.equal(catalogSearch[0]?.slug, "catalog-templates");

  const hermesSearch = await registry.search("migrate from Hermes SOUL.md profiles");
  assert.equal(hermesSearch[0]?.slug, "migrate-from-hermes");
  const hermes = await registry.read("migrate-from-hermes");
  assert.equal(hermes?.category, "Getting Started");
  assert.match(hermes?.content ?? "", /request_secret/);

  const troubleSearch = await registry.search("zstd PowerShell 5.1 rollback");
  assert.equal(troubleSearch[0]?.slug, "troubleshooting");

  assert.equal(await registry.read("nonexistent-doc"), null);
});

test("remote-connections is bundled, categorized, searchable and readable through threebot_docs", async () => {
  const registry = createDocsRegistry();
  const doc = await registry.read("remote-connections");
  assert.ok(doc, "docs/remote-connections.md is indexed");
  assert.equal(doc.title, "Remote connections: phone access, linked machines and node sync");
  assert.equal(doc.category, "Mobile");
  assert.ok(doc.summary.length >= 60 && doc.summary.length <= 200, "a short, complete summary");
  for (const heading of [
    "The three connection types", "Glossary", "Walkthrough: your phone over Tailscale", "Walkthrough: a Mac and a Windows PC",
    "Walkthrough: two Threebot nodes", "Troubleshooting", "Threebot unreachable (HTTP 502)", "Tailscale HTTPS certificates",
    "Firewall and port checks", "Relay vs. private address",
  ]) assert.ok(doc.headings.includes(heading), `has "${heading}"`);
  for (const term of ["**Tailscale.**", "**Cloudflare tunnel.**", "**Gateway.**", "**Node.**", "**Join code.**", "**Pairing code.**", "**Direct vs. linked route.**"]) {
    assert.ok(doc.content.includes(term), `the glossary defines ${term}`);
  }
  assert.match(doc.content, /t3 auth pairing create/u);
  assert.match(doc.content, /THREEBOT_CLUSTER_PEER_ORIGINS/u);

  for (const query of ["Threebot node sync failover join code", "direct vs linked route pairing code"]) {
    const hits = await registry.search(query);
    assert.equal(hits[0]?.slug, "remote-connections", `"${query}" finds the remote connections guide first`);
  }
  const unreachable = await registry.search("Threebot unreachable HTTP 502 gateway");
  assert.ok(unreachable.slice(0, 3).some((hit) => hit.slug === "remote-connections"), "the HTTP 502 fix is among the top results");
  // The existing guides still win their own searches.
  assert.equal((await registry.search("iOS 16.4 Web Push Safari"))[0]?.slug, "mobile-ios");

  const tools = createDocsTools();
  const listed = JSON.parse(textOf(await tools("threebot_docs", { action: "list" }) as ToolResult)) as { docs: Array<{ slug: string }> };
  assert.ok(listed.docs.some((entry) => entry.slug === "remote-connections"), "threebot_docs lists it");
  const searched = JSON.parse(textOf(await tools("threebot_docs", { action: "search", query: "join code node sync", limit: 3 }) as ToolResult)) as { results: Array<{ slug: string }> };
  assert.equal(searched.results[0]?.slug, "remote-connections", "threebot_docs search finds it");
  const read = JSON.parse(textOf(await tools("threebot_docs", { action: "read", slug: "remote-connections" }) as ToolResult)) as { slug: string; content: string };
  assert.equal(read.slug, "remote-connections");
  assert.match(read.content, /On your other computer/u);
  assert.match(BOT_DOCS_INSTRUCTIONS_SNIPPET, /node sync/u);

  // Linked from the guides people already land on.
  for (const guide of ["phone-access", "self-hosting", "troubleshooting"]) {
    assert.match((await registry.read(guide))?.content ?? "", /\(remote-connections\.md/u, `${guide} links the remote connections guide`);
  }
});

test("docs registry rejects path traversal slugs and symlinks", async (t) => {
  const registry = createDocsRegistry();
  for (const badSlug of TRAVERSAL_SLUGS) {
    assert.equal(isValidDocSlug(badSlug), false, `expected slug "${badSlug}" to be rejected`);
    assert.throws(() => assertValidDocSlug(badSlug), /Invalid doc slug/u);
    await assert.rejects(registry.read(badSlug), /Invalid doc slug/u);
  }

  // Symlinks pointing outside docsDir must never be indexed or read.
  const root = await mkdtemp(path.join(tmpdir(), "threebot-docs-symlink-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const docsDir = path.join(root, "docs");
  const outside = path.join(root, "outside");
  await mkdir(docsDir, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(docsDir, "safe-guide.md"), "# Safe Guide\n\nSafe local content.\n");
  await writeFile(path.join(outside, "secret.md"), "# Secret\n\nTOP_SECRET_VALUE\n");
  // Directory junctions work without elevated privileges on Windows; verify directories/junctions are ignored too.
  await symlink(outside, path.join(docsDir, "linked-dir.md"), process.platform === "win32" ? "junction" : "dir");
  try {
    await symlink(path.join(outside, "secret.md"), path.join(docsDir, "escape.md"));
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  }

  const customRegistry = createDocsRegistry({ docsDir });
  const docs = await customRegistry.list();
  assert.deepEqual(docs.map((doc) => doc.slug), ["safe-guide"]);
  assert.equal(await customRegistry.read("escape"), null);
  assert.equal(await customRegistry.read("linked-dir"), null);

  // Editing a doc on disk refreshes the registry automatically without restart.
  await new Promise((resolve) => setTimeout(resolve, 25));
  await writeFile(path.join(docsDir, "safe-guide.md"), "# Safe Guide\n\nUpdated offline content with unique-token-xyz.\n");
  const refreshed = await customRegistry.search("unique-token-xyz");
  assert.equal(refreshed.length, 1);
  assert.equal(refreshed[0].slug, "safe-guide");
});

test("gateway docs routes serve list, search, Markdown, JSON, and block traversal", async (t) => {
  const { baseUrl, port } = await httpFixture(t);

  const listRes = await fetch(`${baseUrl}/api/docs`);
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json() as { version: string; docs: Array<{ slug: string; title: string; summary: string; category: string; headings: string[] }> };
  assert.ok(listJson.version.length > 0);
  assert.ok(listJson.docs.some((doc) => doc.slug === "mobile-ios"));
  assert.ok(listJson.docs.some((doc) => doc.slug === "mobile-android"));
  assert.ok(listJson.docs.some((doc) => doc.slug === "troubleshooting"));

  const searchRes = await fetch(`${baseUrl}/api/docs?q=${encodeURIComponent("scheduledTaskGateScripts")}`);
  assert.equal(searchRes.status, 200);
  const searchJson = await searchRes.json() as { query: string; docs: Array<{ slug: string; score: number }> };
  assert.equal(searchJson.query, "scheduledTaskGateScripts");
  assert.equal(searchJson.docs[0]?.slug, "routines");
  assert.ok((searchJson.docs[0]?.score ?? 0) > 0);

  // Default GET /api/docs/:slug returns raw Markdown.
  const mdRes = await fetch(`${baseUrl}/api/docs/mobile-ios`, { headers: { accept: "*/*" } });
  assert.equal(mdRes.status, 200);
  assert.match(mdRes.headers.get("content-type") ?? "", /^text\/markdown/u);
  assert.equal(mdRes.headers.get("x-content-type-options"), "nosniff");
  const mdBody = await mdRes.text();
  assert.match(mdBody, /^# Mobile Setup — iOS/u);

  // `?format=json` returns structured JSON.
  const formatJsonRes = await fetch(`${baseUrl}/api/docs/mobile-android?format=json`);
  assert.equal(formatJsonRes.status, 200);
  const formatJson = await formatJsonRes.json() as { slug: string; title: string; summary: string; content: string };
  assert.equal(formatJson.slug, "mobile-android");
  assert.equal(formatJson.title, "Mobile Setup — Android");
  assert.match(formatJson.content, /WebAPK/u);

  // `Accept: application/json` returns structured JSON.
  const acceptJsonRes = await fetch(`${baseUrl}/api/docs/troubleshooting`, { headers: { accept: "application/json" } });
  assert.equal(acceptJsonRes.status, 200);
  const acceptJson = await acceptJsonRes.json() as { slug: string; content: string };
  assert.equal(acceptJson.slug, "troubleshooting");
  assert.match(acceptJson.content, /Troubleshooting/u);

  // Unknown valid slug -> 404.
  const notFound = await fetch(`${baseUrl}/api/docs/no-such-guide`);
  assert.equal(notFound.status, 404);

  // Non-GET/HEAD -> 405.
  const postRes = await fetch(`${baseUrl}/api/docs`, { method: "POST" });
  assert.equal(postRes.status, 405);
  assert.match(postRes.headers.get("allow") ?? "", /GET/u);

  // Traversal & invalid slugs via raw HTTP paths -> 400 (never 200 and never leaking files).
  for (const rawPath of [
    "/api/docs/../package.json",
    "/api/docs/%2e%2e",
    "/api/docs/%2e%2e/package.json",
    "/api/docs/..%2fpackage.json",
    "/api/docs/mobile-ios/../../package.json",
    "/api/docs/MOBILE-IOS",
    "/api/docs/mobile-ios.md",
  ]) {
    const resp = await rawHttpRequest(port, "GET", rawPath);
    assert.equal(resp.status, 400, `expected 400 for ${rawPath}, got ${resp.status}: ${resp.body}`);
    assert.doesNotMatch(resp.body, /"dependencies"|"devDependencies"/u);
  }
});

test("threebot_docs MCP tool integrates with bot MCP server and enforces bounded read-only access", async () => {
  const logs: string[] = [];
  const extra = createDocsExtraTools({ log: (line) => logs.push(line) });
  const tools = createBotTools({
    vault: {} as Parameters<typeof createBotTools>[0]["vault"],
    findBotByThread: async () => null,
    listTabs: async () => [],
    typeIntoTab: async () => {},
    extra,
  });

  const listedResp = await tools.handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const listed = (listedResp!.result as { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> }).tools;
  const docsTool = listed.find((tool) => tool.name === "threebot_docs");
  assert.ok(docsTool);
  assert.equal(docsTool.annotations?.readOnlyHint, true);
  assert.equal(DOCS_MCP_TOOLS[0]?.name, "threebot_docs");

  const initResp = await tools.handleRpc({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} });
  const initInstructions = (initResp!.result as { instructions: string }).instructions;
  assert.match(initInstructions, /threebot_docs/u);

  const auth = { botSlug: "helper", legacy: false };
  const call = async (args: Record<string, unknown>) => {
    const resp = await tools.handleRpc(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "threebot_docs", arguments: args } },
      auth,
    );
    return resp!.result as ToolResult;
  };

  // action: list
  const listRes = await call({ action: "list" });
  assert.notEqual(listRes.isError, true);
  const listData = JSON.parse(textOf(listRes)) as { count: number; docs: Array<{ slug: string; title: string }> };
  assert.ok(listData.count >= 12);
  assert.ok(listData.docs.some((doc) => doc.slug === "mobile-ios"));
  assert.ok(listData.docs.some((doc) => doc.slug === "troubleshooting"));

  // action: search
  const searchRes = await call({ action: "search", query: "Safari Add to Home Screen iOS", limit: 3 });
  assert.notEqual(searchRes.isError, true);
  const searchData = JSON.parse(textOf(searchRes)) as { results: Array<{ slug: string; score: number }> };
  assert.ok(searchData.results.length >= 1 && searchData.results.length <= 3);
  assert.equal(searchData.results[0].slug, "mobile-ios");

  // action: read (full + bounded maxChars truncation)
  const readRes = await call({ action: "read", slug: "routines" });
  assert.notEqual(readRes.isError, true);
  const readData = JSON.parse(textOf(readRes)) as { slug: string; content: string; truncated: boolean };
  assert.equal(readData.slug, "routines");
  assert.equal(readData.truncated, false);
  assert.match(readData.content, /Zero-Token Gate Scripts/u);
  assert.doesNotMatch(readData.content, /T3_GATE_STATE_FILE is required/u);

  const clippedRes = await call({ action: "read", slug: "troubleshooting", maxChars: 600 });
  assert.notEqual(clippedRes.isError, true);
  const clippedData = JSON.parse(textOf(clippedRes)) as { content: string; truncated: boolean };
  assert.equal(clippedData.truncated, true);
  assert.ok(clippedData.content.length < 700);
  assert.match(clippedData.content, /\[truncated at 600 characters\]/u);

  // Unknown slug -> isError: true
  const unknownSlug = await call({ action: "read", slug: "does-not-exist" });
  assert.equal(unknownSlug.isError, true);
  assert.match(textOf(unknownSlug), /No guide found/u);

  // Traversal slugs -> isError: true
  for (const badSlug of ["../package.json", "%2e%2e", "designs/mac-app"]) {
    const rejected = await call({ action: "read", slug: badSlug });
    assert.equal(rejected.isError, true);
    assert.match(textOf(rejected), /Invalid doc slug/u);
  }

  // Bad action / missing query -> isError: true
  const badAction = await call({ action: "delete", slug: "mobile-ios" });
  assert.equal(badAction.isError, true);
  const missingQuery = await call({ action: "search", query: "   " });
  assert.equal(missingQuery.isError, true);

  // Unknown tool name directly on call handler
  const rawHandler = createDocsTools();
  const wrongTool = await rawHandler("other_tool", { action: "list" });
  assert.equal(wrongTool.isError, true);
  assert.match(textOf(wrongTool), /Unknown tool/u);

  // Bot instructions helper snippet documents threebot_docs cleanly
  assert.equal(docsBotInstructionsSection(), BOT_DOCS_INSTRUCTIONS_SNIPPET);
  assert.match(BOT_DOCS_INSTRUCTIONS_SNIPPET, /threebot_docs/u);
  assert.match(BOT_DOCS_INSTRUCTIONS_SNIPPET, /Zero-Token Gate Scripts/u);
  assert.doesNotMatch(BOT_DOCS_INSTRUCTIONS_SNIPPET, /T3_GATE_STATE_FILE/u);
  assert.ok(logs.length >= 3);
});

test("anti-drift: web/public/welcome/llms.txt, llms-full.txt, and docs/ stay in sync with canonical docs/", async (t) => {
  const status = await checkDocsSync();
  assert.equal(
    status.ok,
    true,
    `Generated docs drifted from canonical docs/: ${status.drifted.join(", ")}. Run \`node scripts/sync-docs.mts\`.`,
  );

  // Verify the synced llms.txt and llms-full.txt on disk contain all new v0.2 guides.
  const llmsTxt = await readFile(path.join(REPO_ROOT, "web", "public", "welcome", "llms.txt"), "utf8");
  const llmsFullTxt = await readFile(path.join(REPO_ROOT, "web", "public", "welcome", "llms-full.txt"), "utf8");
  for (const slug of ["mobile-ios", "mobile-android", "troubleshooting", "routines", "themes", "catalog-templates"]) {
    assert.match(llmsTxt, new RegExp(`/docs/${slug}/`, "u"));
    assert.match(llmsFullTxt, new RegExp(`Slug: \`${slug}\``, "u"));
  }

  // Prove the anti-drift check catches drift and syncDocs() heals it in an isolated temp fixture.
  const root = await mkdtemp(path.join(tmpdir(), "threebot-docs-sync-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const docsDir = path.join(root, "docs");
  const welcomeDir = path.join(root, "welcome");
  await mkdir(docsDir, { recursive: true });
  await writeFile(path.join(docsDir, "sample-guide.md"), "# Sample Guide\n\nInitial summary line.\n\n## Details\n\nBody text.\n");

  await syncDocs({ docsDir, welcomeDir, version: "0.2.0" });
  assert.deepEqual(await checkDocsSync({ docsDir, welcomeDir, version: "0.2.0" }), { ok: true, drifted: [] });

  // Mutate canonical doc without re-syncing -> drift is detected across llms-full.txt and docs/sample-guide/index.html.
  await writeFile(path.join(docsDir, "sample-guide.md"), "# Sample Guide\n\nUpdated summary line.\n\n## Details\n\nChanged body.\n");
  const drifted = await checkDocsSync({ docsDir, welcomeDir, version: "0.2.0" });
  assert.equal(drifted.ok, false);
  assert.ok(drifted.drifted.includes("llms.txt"));
  assert.ok(drifted.drifted.includes("llms-full.txt"));
  assert.ok(drifted.drifted.includes("docs/sample-guide/index.html"));

  // Re-sync restores clean state.
  await syncDocs({ docsDir, welcomeDir, version: "0.2.0" });
  assert.deepEqual(await checkDocsSync({ docsDir, welcomeDir, version: "0.2.0" }), { ok: true, drifted: [] });
  // A welcome folder without the hand-written pages gets none of them: only generated files are written.
  await assert.rejects(readFile(path.join(welcomeDir, "roadmap", "index.html"), "utf8"));
  await assert.rejects(readFile(path.join(welcomeDir, "index.html"), "utf8"));
});

test("release notes become roadmap rows: headline and summary from the first highlight, or the optional comments", () => {
  const plain = parseReleaseNotes("0.3.1", "# Threebot v0.3.1\n\n- **Pick `models` faster.** Open the picker once. Then press a key. (#12)\n- **Second.** More.\n");
  assert.deepEqual(plain, { version: "0.3.1", date: null, headline: "Pick `models` faster", summary: "Open the picker once." });

  const curated = parseReleaseNotes(
    "0.3.2",
    "# Threebot v0.3.2\r\n<!-- date: 2026-12-13 -->\r\n<!-- headline: Drafts & <panels> -->\r\n<!-- summary: Review **drafts**, see [the guide](docs/routines.md) and <script>. -->\r\n\r\n- **Ignored.** Because the comments win.\r\n",
  );
  assert.deepEqual(curated, { version: "0.3.2", date: "2026-12-13", headline: "Drafts & <panels>", summary: "Review **drafts**, see [the guide](docs/routines.md) and <script>." });

  // Bad dates and malformed or empty notes still give a clean row instead of throwing.
  assert.equal(parseReleaseNotes("0.3.3", "<!-- date: 2026-02-30 -->\n- **Ok.** Fine.").date, null);
  assert.deepEqual(parseReleaseNotes("0.3.4", "# Threebot v0.3.4\n\n- not a highlight\n"), { version: "0.3.4", date: null, headline: "Threebot 0.3.4", summary: "" });
  assert.equal(formatReleaseDate("2026-01-05"), "Jan 5, 2026");
  // The first sentence never ends inside code, a link or an abbreviation.
  assert.equal(firstSentence("Use `a. B` here. Then more."), "Use `a. B` here.");
  assert.equal(firstSentence("Open [Settings. Apps](https://x.example/) now. Next."), "Open [Settings. Apps](https://x.example/) now.");
  assert.equal(firstSentence("Works with e.g. Foo and vs. Bar today. Next."), "Works with e.g. Foo and vs. Bar today.");
  assert.equal(firstSentence("No end here"), "No end here");
  // Comments count only on their own line in the header; an unclosed one swallows nothing.
  assert.equal(parseReleaseNotes("0.3.6", "# T\n<!-- date: 2026-12-01\n- **Label.** Detail. -->\n").date, null);
  assert.equal(parseReleaseNotes("0.3.6", "# T\n- **Label.** Detail.\n<!-- headline: Too late -->\n").headline, "Label");

  // Rendering escapes HTML, formats inline Markdown, makes guide links absolute and drops links that go nowhere.
  const rows = renderShippedReleaseRows([curated, plain], new Set(["routines"]));
  assert.ok(rows.indexOf("v0.3.2") < rows.indexOf("v0.3.1"), "rows keep the given (newest-first) order");
  assert.match(rows, /<time class="rm-date" datetime="2026-12-13">Dec 13, 2026<\/time>/u);
  assert.match(rows, /<span class="rm-date">Released<\/span>/u, "an undated release still renders");
  assert.match(rows, /<h3>Drafts &amp; &lt;panels&gt;<\/h3>/u);
  assert.match(rows, /Review <strong>drafts<\/strong>, see <a href="https:\/\/threebot\.dev\/docs\/routines\/" rel="noopener">the guide<\/a> and &lt;script&gt;\./u);
  assert.match(rows, /<h3>Pick <code>models<\/code> faster<\/h3>/u);
  assert.match(rows, /href="https:\/\/github\.com\/swk-tools\/threebot\/releases\/tag\/v0\.3\.1" rel="noopener">v0\.3\.1</u);
  assert.doesNotMatch(rows, /\*\*|`|<script>/u, "no raw Markdown or unescaped HTML");
  // Only http(s) links and known guides become links; anything else keeps its text.
  const links = renderShippedReleaseRows(
    [parseReleaseNotes("0.3.5", "<!-- summary: [a](missing.md) [b](../SECURITY.md) [c](//evil.example/x) [d](javascript:alert(1)) [e](https://x.example/) [f](routines.md#gates). -->\n- **L.** D.")],
    new Set(["routines"]),
  );
  assert.match(links, /<p>a b c d\) <a href="https:\/\/x\.example\/" rel="noopener">e<\/a> <a href="https:\/\/threebot\.dev\/docs\/routines\/#gates" rel="noopener">f<\/a>\.<\/p>/u);
  assert.doesNotMatch(links.match(/<p>[\s\S]*?<\/p>/u)?.[0] ?? "", /href="(?!https:\/\/)/u, "summary links are absolute https");

  const recent = renderRecentReleaseItems([curated, plain, plain, plain]);
  assert.equal(recent.match(/<li class="rm-mini">/gu)?.length, 3, "the landing page shows the three newest");
  assert.match(recent, /<b>Threebot 0\.3\.2 — Drafts &amp; &lt;panels&gt;<\/b>/u);
  assert.match(recent, /<p>Dec 13, 2026 · Review/u);
  assert.match(recent, /<p>Open the picker once\.<\/p>/u, "an undated release leaves the date out");
});

test("site helpers replace marked blocks, sync fallback versions and keep roadmap counts honest", () => {
  const page = "<ul>\n    <!-- sync:demo:start -->\n    <li>old</li>\n    <!-- sync:demo:end -->\n</ul>\n";
  const replaced = replaceMarkedBlock(page, "demo", "<li>a</li>\n<li>b</li>");
  assert.equal(replaced, "<ul>\n    <!-- sync:demo:start -->\n    <li>a</li>\n    <li>b</li>\n    <!-- sync:demo:end -->\n</ul>\n");
  assert.equal(replaceMarkedBlock(replaced, "demo", "<li>a</li>\n<li>b</li>"), replaced, "idempotent");
  assert.equal(replaceMarkedBlock(page, "demo", "$& $1 $$"), "<ul>\n    <!-- sync:demo:start -->\n    $& $1 $$\n    <!-- sync:demo:end -->\n</ul>\n", "no replacement patterns");
  assert.throws(() => replaceMarkedBlock("<ul></ul>", "demo", "x", "roadmap/index.html"), /roadmap\/index\.html is missing its <!-- sync:demo:start -->/u);

  const stale = [
    '"softwareVersion": "0.1.43",',
    "<b data-release-name>Threebot 0.1.43</b>",
    '<a href="https://github.com/swk-tools/threebot/releases/download/v0.1.43/Threebot-Setup-0.1.43.exe">',
    '<small class="ver">v0.1.43</small>',
    "releases/tag/v0.1.43",
  ].join("\n");
  const synced = syncPageVersion(stale, "0.2.0");
  assert.match(synced, /"softwareVersion": "0\.2\.0"/u);
  assert.match(synced, /Threebot 0\.2\.0<\/b>/u);
  assert.match(synced, /releases\/download\/v0\.2\.0\/Threebot-Setup-0\.2\.0\.exe/u);
  assert.match(synced, /<small class="ver">v0\.2\.0<\/small>/u);
  assert.match(synced, /releases\/tag\/v0\.1\.43/u, "release history links are left alone");
  assert.equal(syncPageVersion(stale, "0.2.0-nightly.1"), stale, "only plain X.Y.Z versions are written");

  const roadmap = '<b data-count-all>1</b><b data-count-upcoming>9</b><b data-count-shipped>0</b>\n<article class="rm-row" data-status="upcoming"></article>\n<article class="rm-row is-last" data-status="shipped"></article>\n<article data-status="shipped"></article>';
  assert.equal(syncRoadmapCounts(roadmap).split("\n")[0], "<b data-count-all>3</b><b data-count-upcoming>1</b><b data-count-shipped>2</b>");
});

test("anti-drift: the roadmap, landing page and site versions follow release-notes/ and package.json", async (t) => {
  // The real site: the newest release note is the first shipped row and the first recent release.
  const entries = await readReleaseEntries(path.join(REPO_ROOT, "release-notes"));
  assert.ok(entries.length >= 15);
  const latest = entries[0];
  const welcome = path.join(REPO_ROOT, "web", "public", "welcome");
  const roadmap = await readFile(path.join(welcome, "roadmap", "index.html"), "utf8");
  const landing = await readFile(path.join(welcome, "index.html"), "utf8");
  const firstShipped = roadmap.slice(roadmap.indexOf("<!-- sync:shipped-releases:start -->")).match(/releases\/tag\/v(\d+\.\d+\.\d+)/u)?.[1];
  assert.equal(firstShipped, latest.version);
  const firstRecent = landing.slice(landing.indexOf("<!-- sync:recent-releases:start -->")).match(/releases\/tag\/v(\d+\.\d+\.\d+)/u)?.[1];
  assert.equal(firstRecent, latest.version);
  // v0.1.41–v0.1.55 were backfilled from their GitHub release dates; later notes may leave the date out.
  for (const entry of entries.filter((e) => /^0\.1\.(4[1-9]|5[0-5])$/u.test(e.version))) {
    assert.ok(entry.date, `release-notes/v${entry.version}.md names its date (<!-- date: YYYY-MM-DD -->)`);
  }

  // An isolated site: syncing fills both blocks and the counts, check catches edits, and a re-sync heals them.
  const root = await mkdtemp(path.join(tmpdir(), "threebot-site-sync-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const docsDir = path.join(root, "docs");
  const welcomeDir = path.join(root, "welcome");
  const releaseNotesDir = path.join(root, "release-notes");
  await mkdir(docsDir, { recursive: true });
  await mkdir(path.join(welcomeDir, "roadmap"), { recursive: true });
  await mkdir(path.join(welcomeDir, "vs", "grok-bot"), { recursive: true });
  await mkdir(releaseNotesDir, { recursive: true });
  await writeFile(path.join(docsDir, "sample-guide.md"), "# Sample Guide\n\nSummary.\n");
  await writeFile(path.join(releaseNotesDir, "v0.2.9.md"), "# Threebot v0.2.9\n<!-- date: 2026-12-01 -->\n\n- **Older.** First.\n");
  await writeFile(path.join(releaseNotesDir, "v0.2.10.md"), "# Threebot v0.2.10\n<!-- date: 2026-12-02 -->\n\n- **Newer.** Second.\n");
  await writeFile(path.join(releaseNotesDir, "v0.3.0-nightly.1.md"), "- **Nightly.** Not a stable release.\n");
  await writeFile(path.join(releaseNotesDir, "README.md"), "not a release");
  const roadmapPage = [
    '"softwareVersion": "0.1.0"',
    "<span data-count-all>0</span><span data-count-upcoming>0</span><span data-count-shipped>0</span>",
    '<article class="rm-row is-first" data-status="upcoming"></article>',
    "    <!-- sync:shipped-releases:start -->",
    "    <!-- sync:shipped-releases:end -->",
    '<article class="rm-row is-last" data-status="shipped"><a href="https://github.com/swk-tools/threebot/releases/tag/v0.1.0">v0.1.0</a></article>',
    "",
  ].join("\r\n");
  await writeFile(path.join(welcomeDir, "roadmap", "index.html"), roadmapPage);
  await writeFile(path.join(welcomeDir, "index.html"), '<b data-release-name>Threebot 0.1.0</b>\n<ul>\n  <!-- sync:recent-releases:start -->\n  <!-- sync:recent-releases:end -->\n</ul>\n');
  await writeFile(path.join(welcomeDir, "vs", "grok-bot", "index.html"), '<small class="ver">v0.1.0</small>\n');
  await mkdir(path.join(welcomeDir, "vs", "new-rival"), { recursive: true });
  await writeFile(path.join(welcomeDir, "vs", "new-rival", "index.html"), '"softwareVersion": "0.1.0"\n');
  const options = { docsDir, welcomeDir, releaseNotesDir, version: "0.2.10" };

  const before = await checkDocsSync(options);
  assert.equal(before.ok, false);
  for (const page of ["roadmap/index.html", "index.html", "vs/grok-bot/index.html", "vs/new-rival/index.html"]) assert.ok(before.drifted.includes(page), `${page} drifted`);

  const { written } = await syncDocs(options);
  assert.ok(written.includes("roadmap/index.html") && written.includes("index.html") && written.includes("vs/grok-bot/index.html"));
  assert.ok(!written.includes("catalog/index.html"), "pages the site doesn't have are skipped");
  assert.deepEqual(await checkDocsSync(options), { ok: true, drifted: [] });

  const syncedRoadmap = await readFile(path.join(welcomeDir, "roadmap", "index.html"), "utf8");
  assert.ok(syncedRoadmap.indexOf("v0.2.10") < syncedRoadmap.indexOf("v0.2.9"), "newest first, by version not by name");
  assert.ok(syncedRoadmap.indexOf("v0.2.9") < syncedRoadmap.indexOf("releases/tag/v0.1.0"), "curated history stays below the synced rows");
  assert.doesNotMatch(syncedRoadmap, /nightly/u);
  assert.match(syncedRoadmap, /data-count-all>4<\/span><span data-count-upcoming>1<\/span><span data-count-shipped>3</u);
  assert.match(syncedRoadmap, /"softwareVersion": "0\.2\.10"/u);
  assert.match(await readFile(path.join(welcomeDir, "index.html"), "utf8"), /Threebot 0\.2\.10<\/b>[\s\S]*Threebot 0\.2\.10 — Newer[\s\S]*Threebot 0\.2\.9 — Older/u);
  assert.match(await readFile(path.join(welcomeDir, "vs", "grok-bot", "index.html"), "utf8"), /<small class="ver">v0\.2\.10<\/small>/u);

  // A new release note, a hand edit inside the block, or a version bump each count as drift.
  await writeFile(path.join(releaseNotesDir, "v0.2.11.md"), "# Threebot v0.2.11\n\n- **Newest.** Third.\n");
  assert.deepEqual((await checkDocsSync(options)).drifted.sort(), ["index.html", "roadmap/index.html"]);
  await syncDocs(options);
  await writeFile(path.join(welcomeDir, "roadmap", "index.html"), syncedRoadmap.replace("Second.", "Edited by hand."));
  assert.deepEqual((await checkDocsSync(options)).drifted, ["roadmap/index.html"]);
  await syncDocs(options);
  const bumped = { ...options, version: "0.2.11" };
  assert.ok((await checkDocsSync(bumped)).drifted.includes("vs/grok-bot/index.html"));
  await syncDocs(bumped);
  assert.deepEqual(await checkDocsSync(bumped), { ok: true, drifted: [] });

  // A page that lost its markers fails loudly instead of silently going stale.
  await writeFile(path.join(welcomeDir, "index.html"), "<ul></ul>\n");
  await assert.rejects(checkDocsSync(bumped), /index\.html is missing its <!-- sync:recent-releases:start -->/u);
});

test("the guides AGENTS.md points to for avatars, the Vault and connected apps are bundled and found", async () => {
  const registry = createDocsRegistry();
  for (const [slug, category, query, needle] of [
    ["bot-avatars", "Customization", "draw avatarDefinition body path eyes", "M L H V C S Q T A Z"],
    ["vault", "Self-Hosting & Security", "vault_fill_password sign in API token request_secret", "vault_secret_file"],
    ["connected-apps", "Extensions", "Google OAuth client oauthClients.register Executor", "Publish"],
  ] as const) {
    const doc = await registry.read(slug);
    assert.ok(doc, `${slug} is bundled`);
    assert.equal(doc.category, category);
    assert.ok(doc.content.includes(needle), `${slug} has the details AGENTS.md no longer carries`);
    assert.equal((await registry.search(query))[0]?.slug, slug, `"${query}" finds ${slug} first`);
  }
});

test("guide FAQs become plain-text FAQPage data, JSON-LD can't close its script, and the install box syncs only where marked", () => {
  const markdown = [
    "# Guide",
    "",
    "Intro.",
    "",
    "## FAQ",
    "",
    "### Does it use `freshSession`?",
    "",
    "Yes, see [Routines](routines.md). It **never** waits.",
    "",
    "```sh",
    "echo skipped",
    "```",
    "",
    "### Empty?",
    "",
    "## After",
    "",
    "### Not a question here",
    "",
    "Ignored.",
  ].join("\n");
  assert.deepEqual(extractFaq(markdown), [{ question: "Does it use freshSession?", answer: "Yes, see Routines. It never waits." }]);
  assert.deepEqual(extractFaq("# No FAQ\n\n### Q?\n\nA."), []);
  const doc = { slug: "x", title: "T </script><b>", summary: "S.", category: "C", headings: [], content: markdown, sourceFile: "docs/x.md", bytes: 1 };
  const data = guideJsonLd(doc) as { "@graph": Array<Record<string, unknown>> };
  assert.deepEqual(data["@graph"].map((node) => node["@type"]), ["TechArticle", "BreadcrumbList", "FAQPage"]);
  assert.equal(data["@graph"][0].url, "https://threebot.dev/docs/x/");
  const html = renderDocPageHtml(doc, [doc]);
  const ld = html.slice(html.indexOf('<script type="application/ld+json">'), html.indexOf("</script>") + 9);
  assert.ok(ld.includes("T \\u003c/script>\\u003cb>") && !ld.slice(0, -9).includes("</script>"), "a title can't end the JSON-LD block");
  assert.equal(JSON.parse(ld.slice(ld.indexOf("\n") + 1, -10))["@graph"][0].headline, "T </script><b>");
  const page = "<header>\n    <!-- sync:install-box:start -->\n    stale\n    <!-- sync:install-box:end -->\n</header>";
  const synced = replaceMarkedBlock(page, "install-box", INSTALL_BOX_HTML);
  assert.ok(synced.includes('    <aside class="ib" id="install-box" data-install-box') && !synced.includes("stale"));
  assert.ok(INSTALL_BOX_HTML.includes('href="https://github.com/swk-tools/threebot/releases/latest"') && INSTALL_BOX_HTML.includes('href="/#install"'));
});
