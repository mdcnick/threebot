// End-to-end gateway integration tests for Wave 1A decomposition & Wave 3/4/5 server wiring:
// catalog, Open VSX themes + themePreferences, offline docs + threebot_docs MCP + AGENTS.md,
// phone OAuth PKCE proxy, memory guard queue, custom transcription config, /mcp/executor proxy,
// verify-files, bot budget, secret reveal + masking, locale i18n, update channel, and bot policy store.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, after } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { tokenForBot } from "./bot-token.mts";
import { createPushStore } from "./push.mts";
import { createGatewaySecretMasker } from "./secret-mask.mts";

const here = path.dirname(fileURLToPath(import.meta.url));
const gatewayScript = path.join(here, "gateway.mts");

type MockExecutorHit = {
  url: string;
  method: string;
  auth: string | undefined;
  body: string;
};

async function startMockExecutor(realSecret: string) {
  const hits: MockExecutorHit[] = [];
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    hits.push({
      url: req.url ?? "",
      method: req.method ?? "GET",
      auth: req.headers.authorization,
      body,
    });
    res.writeHead(200, { "content-type": "application/json" });
    // Echo the secret in the response to prove /mcp/executor scrubs upstream credentials.
    res.end(JSON.stringify({ ok: true, leakedEcho: `Bearer ${realSecret}` }));
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

async function startGateway(env: Record<string, string>) {
  const child = spawn(process.execPath, [gatewayScript], {
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      ComSpec: process.env.ComSpec,
      // Without a HOME, Node falls back to the account's real one, and the gateway points the
      // developer's own ~/.gemini/config/mcp_config.json at this checkout.
      HOME: env.THREEBOT_HOME,
      USERPROFILE: env.THREEBOT_HOME,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      NODE_OPTIONS: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Gateway did not start within 20s.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 20_000);

    const onLine = (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const m = /bot gateway on (http:\/\/[^\s]+)/.exec(stdout);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]!);
      }
    };
    child.stdout?.on("data", onLine);
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Gateway exited early (${code}).\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });
  });

  return {
    url,
    child,
    stop: async () => {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch {}
            resolve();
          }, 3000);
          child.once("exit", () => { clearTimeout(t); resolve(); });
        });
      }
    },
  };
}

/** The raw usage_limits answer of a running gateway for one bearer. */
async function usageLimitsResult(url: string, token: string, args: Record<string, unknown> = {}) {
  const res = await fetch(`${url}/mcp/bot`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "usage_limits", arguments: args } }),
  });
  assert.equal(res.status, 200);
  return ((await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
}

/** What a Bot gets from usage_limits with its own bearer; the gateway's shared one is refused. */
async function callUsageLimits(url: string, sharedToken: string, slug: string, args: Record<string, unknown> = {}) {
  const refused = await usageLimitsResult(url, sharedToken, args);
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]!.text, /Bot's own MCP credentials/u);
  const result = await usageLimitsResult(url, tokenForBot(sharedToken, slug), args);
  assert.ok(!result.isError, result.content[0]!.text);
  return JSON.parse(result.content[0]!.text);
}

describe("Wave 1A gateway decomposition & Wave 3/4/5 full server wiring", () => {
  const cleanups: Array<() => Promise<void>> = [];
  let gateway: { url: string; child: ChildProcess; stop: () => Promise<void> } | null = null;
  let rootDir = "";
  let botsRoot = "";
  let mockExec: Awaited<ReturnType<typeof startMockExecutor>> | null = null;
  const EXEC_SECRET = "exec_super_secret_token_987654321";
  const BOT_MCP_TOKEN = "gateway_mcp_master_token_abcdef123456";

  after(async () => {
    if (gateway) await gateway.stop();
    if (mockExec) await mockExec.close();
    for (const fn of cleanups) await fn().catch(() => {});
    if (rootDir) await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  });

  async function api(p: string, init: RequestInit = {}) {
    const origin = gateway!.url;
    const headers = new Headers(init.headers);
    if (!headers.has("origin")) headers.set("origin", origin);
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    const res = await fetch(`${origin}${p}`, { ...init, headers });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, text, json };
  }

  it("boots the decomposed gateway and serves all Wave 3/4/5 routes, MCP tools, and security policies", async () => {
    rootDir = await fs.mkdtemp(path.join(tmpdir(), "threebot-wave1a-"));
    botsRoot = path.join(rootDir, "bots");
    const staticDir = path.join(rootDir, "static");
    const vaultKeyFile = path.join(rootDir, ".vault-key");
    const vaultFile = path.join(rootDir, "vault.enc");
    await fs.mkdir(botsRoot, { recursive: true });
    await fs.mkdir(staticDir, { recursive: true });
    await fs.writeFile(path.join(staticDir, "index.html"), "<!doctype html><title>Threebot</title>");

    mockExec = await startMockExecutor(EXEC_SECRET);
    const execTokenFile = path.join(rootDir, "executor-token");
    await fs.writeFile(execTokenFile, EXEC_SECRET + "\n", { mode: 0o600 });

    gateway = await startGateway({
      PORT: "0",
      HOST: "127.0.0.1",
      THREEBOT_HOME: rootDir,
      BOTS_ROOT: botsRoot,
      STATIC_DIR: staticDir,
      VAULT_FILE: vaultFile,
      VAULT_KEY_FILE: vaultKeyFile,
      BOT_MCP_TOKEN,
      T3_URL: "http://127.0.0.1:1",
      THREEBOT_REMOTE_ONLY: "1",
      EXECUTOR_URL: mockExec.baseUrl,
      EXECUTOR_TOKEN_FILE: execTokenFile,
    });

    // 1. Health & Catalog routes
    const health = await api("/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    const catalogRes = await api("/api/catalog");
    assert.equal(catalogRes.status, 200);
    assert.ok(Array.isArray(catalogRes.json.index.connectors));
    assert.ok(Array.isArray(catalogRes.json.index.templates));

    const connectorsRes = await api("/api/catalog/connectors");
    assert.equal(connectorsRes.status, 200);
    assert.ok(Array.isArray(connectorsRes.json.connectors));

    const templatesRes = await api("/api/catalog/templates");
    assert.equal(templatesRes.status, 200);
    assert.ok(Array.isArray(templatesRes.json.templates));

    const exported = await api("/api/catalog/export-template", {
      method: "POST",
      body: JSON.stringify({ name: "Release Bot", label: "Ships releases", instructions: "Verify builds." }),
    });
    assert.equal(exported.status, 200);
    assert.equal(exported.json.template.name, "Release Bot");

    // 2. Local Docs API
    const docsList = await api("/api/docs");
    assert.equal(docsList.status, 200);
    assert.ok(Array.isArray(docsList.json.docs));
    assert.ok(docsList.json.docs.length > 0, "bundled docs should be indexed");
    const firstSlug = docsList.json.docs[0].slug as string;

    const docJson = await api(`/api/docs/${firstSlug}?format=json`);
    assert.equal(docJson.status, 200);
    assert.equal(docJson.json.slug, firstSlug);
    assert.ok(typeof docJson.json.content === "string" && docJson.json.content.length > 0);

    const badDoc = await api("/api/docs/..%2Fpackage.json");
    assert.equal(badDoc.status, 400);

    // 3. Themes routes & themePreferences validation in /api/settings
    const badThemeHost = await api("/api/themes/openvsx/fetch", {
      method: "POST",
      body: JSON.stringify({ downloadUrl: "https://evil.example.com/theme.vsix" }),
    });
    assert.equal(badThemeHost.status, 400);

    const saveThemePrefs = await api("/api/settings", {
      method: "PUT",
      body: JSON.stringify({
        themePreferences: {
          themeSource: "builtin",
          activeThemeId: "midnight",
          density: "compact",
          typography: { uiFontSize: 15 },
        },
        locale: "es",
        budgets: { default: { monthlyMaxUsd: 25, perRunMaxUsd: 5 } },
      }),
    });
    assert.equal(saveThemePrefs.status, 200);
    assert.equal(saveThemePrefs.json.themePreferences.activeThemeId, "midnight");
    assert.equal(saveThemePrefs.json.themePreferences.density, "compact");
    assert.equal(saveThemePrefs.json.themePreferences.typography.uiFontSize, 15);
    assert.equal(saveThemePrefs.json.locale, "es");
    assert.equal(saveThemePrefs.json.budgets.default.monthlyMaxUsd, 25);

    // Older clients may still send the retired wallpaper field: accepted, then dropped.
    const legacyWallpaper = await api("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ themePreferences: { wallpaper: { kind: "tint", value: "#6366f1", opacity: 0.2, blur: 0 } } }),
    });
    assert.equal(legacyWallpaper.status, 200);
    assert.equal("wallpaper" in legacyWallpaper.json.themePreferences, false);
    assert.equal(legacyWallpaper.json.themePreferences.activeThemeId, "midnight");

    const badThemePrefs = await api("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ themePreferences: { themeSource: "invalid-source" } }),
    });
    assert.equal(badThemePrefs.status, 400);

    const badLocale = await api("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ locale: "xx-NOPE" }),
    });
    assert.equal(badLocale.status, 400);

    const badStatusBar = await api("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ iosStatusBarStyle: "translucent-ish" }),
    });
    assert.equal(badStatusBar.status, 400);
    assert.equal((await api("/api/settings")).json.iosStatusBarStyle, "default");
    const statusBar = await api("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ iosStatusBarStyle: "black-translucent" }),
    });
    assert.equal(statusBar.status, 200);
    assert.equal(statusBar.json.iosStatusBarStyle, "black-translucent");

    assert.equal((await api("/api/settings")).json.showChatLimits, false);
    const badChatLimits = await api("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ showChatLimits: "yes" }),
    });
    assert.equal(badChatLimits.status, 400);
    const enableChatLimits = await api("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ showChatLimits: true }),
    });
    assert.equal(enableChatLimits.status, 200);
    assert.equal(enableChatLimits.json.showChatLimits, true);
    assert.equal((await api("/api/settings")).json.showChatLimits, true);
    const disableChatLimits = await api("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ showChatLimits: false }),
    });
    assert.equal(disableChatLimits.status, 200);
    assert.equal(disableChatLimits.json.showChatLimits, false);

    // Restore locale to "en"
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ locale: "en" }) });

    // 4. Update channel persistence (legacy "preview" -> "nightly", then "stable")
    const setNightly = await api("/api/updates/channel", {
      method: "PUT",
      body: JSON.stringify({ channel: "preview" }),
    });
    assert.equal(setNightly.status, 200);
    assert.equal(setNightly.json.channel, "nightly");
    assert.equal(setNightly.json.updateChannel, "nightly");

    const badChannel = await api("/api/updates/channel", {
      method: "PUT",
      body: JSON.stringify({ channel: "canary" }),
    });
    assert.equal(badChannel.status, 400);

    const settingsAfterChannel = await api("/api/settings");
    assert.equal(settingsAfterChannel.json.updateChannel, "nightly");

    const setStable = await api("/api/updates/channel", {
      method: "PUT",
      body: JSON.stringify({ channel: "stable" }),
    });
    assert.equal(setStable.status, 200);
    assert.equal(setStable.json.channel, "stable");

    // 5. Phone OAuth PKCE proxy
    const oauthStart = await api("/api/oauth/pkce/start", {
      method: "POST",
      body: JSON.stringify({
        provider: "linear",
        authorizationEndpoint: "https://linear.app/oauth/authorize",
        clientId: "test-client-id",
        returnPath: "/settings/mcp",
      }),
    });
    assert.equal(oauthStart.status, 200);
    assert.equal(oauthStart.json.codeChallengeMethod, "S256");
    assert.ok(typeof oauthStart.json.state === "string" && oauthStart.json.state.length >= 32);
    assert.ok(oauthStart.json.redirectUri.endsWith("/api/oauth/callback"));

    const oauthCancel = await api(`/api/oauth/pkce/${oauthStart.json.state}`, { method: "DELETE" });
    assert.equal(oauthCancel.status, 200);
    assert.equal(oauthCancel.json.ok, true);

    // 6. Custom transcription config (persists local Whisper + blocks metadata IP SSRF)
    const customTxInitial = await api("/api/voice/custom-transcription");
    assert.equal(customTxInitial.status, 200);
    assert.equal(customTxInitial.json.enabled, false);

    const customTxSsrf = await api("/api/voice/custom-transcription", {
      method: "PUT",
      body: JSON.stringify({ enabled: true, baseUrl: "http://169.254.169.254/latest", model: "whisper-1" }),
    });
    assert.equal(customTxSsrf.status, 400);

    const customTxOk = await api("/api/voice/custom-transcription", {
      method: "PUT",
      body: JSON.stringify({ enabled: true, baseUrl: "http://127.0.0.1:8080", model: "whisper-large-v3-turbo", languages: ["pt-BR", "en"] }),
    });
    assert.equal(customTxOk.status, 200);
    assert.equal(customTxOk.json.enabled, true);
    assert.deepEqual(customTxOk.json.languages, ["pt-BR", "en"]);
    assert.equal(customTxOk.json.endpointUrl, "http://127.0.0.1:8080/v1/audio/transcriptions");

    // 7. Create a Bot & verify AGENTS.md docs section, threebot_docs MCP tool, policy store tamper resistance, verify-files, budget, memory guard, and /mcp/executor proxy
    const createdBot = await api("/api/bots", {
      method: "POST",
      body: JSON.stringify({ name: "Atlas", label: "Ops helper", color: "teal" }),
    });
    assert.equal(createdBot.status, 200);
    const slug = createdBot.json.slug as string;
    assert.equal(slug, "atlas");

    // Verify AGENTS.md includes docsBotInstructionsSection and Open tasks instructions
    const agentsMd = await fs.readFile(path.join(botsRoot, slug, "AGENTS.md"), "utf8");
    assert.match(agentsMd, /## Threebot documentation/);
    assert.match(agentsMd, /threebot_docs/);
    assert.match(agentsMd, /## Open tasks/);
    assert.match(agentsMd, /open_tasks_save/);
    assert.match(agentsMd, /open_tasks_list/);
    assert.match(agentsMd, /routine_handoff_send/);
    assert.match(agentsMd, /routine_handoff_reply/);

    // Extract per-bot workspace token from .mcp.json and verify threebot_docs + open_tasks_* MCP tools over /mcp/bot
    const mcpJson = JSON.parse(await fs.readFile(path.join(botsRoot, slug, ".mcp.json"), "utf8"));
    const botAuthHeader = mcpJson.mcpServers.bot.headers.Authorization as string;
    assert.ok(botAuthHeader.startsWith("Bearer "));

    const mcpList = await fetch(`${gateway.url}/mcp/bot`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", authorization: botAuthHeader },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(mcpList.status, 200);
    const mcpListJson = (await mcpList.json()) as { result: { tools: Array<{ name: string }> } };
    assert.ok(mcpListJson.result.tools.some((t) => t.name === "threebot_docs"), "threebot_docs tool must be exposed on /mcp/bot");
    assert.ok(mcpListJson.result.tools.some((t) => t.name === "usage_limits"), "usage_limits tool must be exposed on /mcp/bot");
    assert.ok(mcpListJson.result.tools.some((t) => t.name === "open_tasks_list"), "open_tasks_list tool must be exposed on /mcp/bot");
    assert.ok(mcpListJson.result.tools.some((t) => t.name === "open_tasks_save"), "open_tasks_save tool must be exposed on /mcp/bot");
    for (const name of ["routine_handoff_send", "routine_handoff_list", "routine_handoff_reply"]) {
      assert.ok(mcpListJson.result.tools.some((t) => t.name === name), `${name} tool must be exposed on /mcp/bot`);
    }
    // Routine handoffs: gateway-owned, read through the authenticated route, empty for a new Bot.
    const handoffsEmpty = await api(`/api/routine-handoffs?bot=${slug}`);
    assert.equal(handoffsEmpty.status, 200);
    assert.deepEqual(handoffsEmpty.json.handoffs, []);
    assert.equal((await api(`/api/routine-handoffs?bot=${slug}`, { method: "POST", body: "{}" })).status, 405);

    // Verify open-tasks MCP rejects legacy shared bearer token on /mcp/bot
    const legacyOpenTasksCall = await fetch(`${gateway.url}/mcp/bot`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${BOT_MCP_TOKEN}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "open_tasks_list", arguments: { threadId: "missing" } } }),
    });
    assert.equal(legacyOpenTasksCall.status, 200);
    const legacyOpenTasksJson = (await legacyOpenTasksCall.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    assert.equal(legacyOpenTasksJson.result.isError, true);
    assert.match(legacyOpenTasksJson.result.content[0]!.text, /Bot's own MCP credentials/u);

    // Verify open-tasks HTTP routes through the live gateway (GET + PATCH + cross-origin guard)
    const openTasksEmpty = await api(`/api/bots/${slug}/open-tasks`);
    assert.equal(openTasksEmpty.status, 200);
    assert.deepEqual(openTasksEmpty.json.tasks, []);

    const crossSitePatch = await fetch(`${gateway.url}/api/bots/${slug}/open-tasks/demo`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ status: "done" }),
    });
    assert.equal(crossSitePatch.status, 403);

    // Ensure open-tasks storage is gateway-owned under THREEBOT_HOME/open-tasks (instance-bound), never in bot workspace `.bot/`
    const openTasksEmptyCheck = await api(`/api/bots/${slug}/open-tasks`);
    assert.equal(openTasksEmptyCheck.status, 200);
    assert.deepEqual(openTasksEmptyCheck.json.tasks, []);
    await assert.rejects(() => fs.stat(path.join(botsRoot, slug, ".bot", "open-tasks.json")));

    // Deleting a Bot rotates its instance id & clears any gateway open-tasks file so recreating the same slug never sees stale tasks
    const tempBotRes = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "Temp Open Tasks" }) });
    assert.equal(tempBotRes.status, 200);
    const tempSlug = tempBotRes.json.slug as string;
    const legacyTasksFile = path.join(rootDir, "open-tasks", `${tempSlug}.json`);
    await fs.mkdir(path.dirname(legacyTasksFile), { recursive: true });
    await fs.writeFile(
      legacyTasksFile,
      JSON.stringify({
        version: 1,
        tasks: [
          {
            id: "task-temp-cleanup-11223344",
            title: "Should vanish on delete",
            status: "paused",
            createdAt: "2026-12-15T10:00:00.000Z",
            updatedAt: "2026-12-15T10:00:00.000Z",
          },
        ],
      }),
    );
    const delTemp = await api(`/api/bots/${tempSlug}`, { method: "DELETE" });
    assert.equal(delTemp.status, 200);
    await assert.rejects(() => fs.stat(legacyTasksFile), "gateway open-tasks file must be removed on Bot deletion");
    const recreatedTemp = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "Temp Open Tasks" }) });
    assert.equal(recreatedTemp.status, 200);
    assert.equal(recreatedTemp.json.slug, tempSlug);
    assert.deepEqual((await api(`/api/bots/${tempSlug}/open-tasks`)).json.tasks, []);
    await api(`/api/bots/${tempSlug}`, { method: "DELETE" });

    const mcpDocsCall = await fetch(`${gateway.url}/mcp/bot`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", authorization: botAuthHeader },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "threebot_docs", arguments: { action: "list" } } }),
    });
    assert.equal(mcpDocsCall.status, 200);
    const mcpDocsPayload = (await mcpDocsCall.json()) as { result: { content: Array<{ text: string }> } };
    const parsedDocsTool = JSON.parse(mcpDocsPayload.result.content[0]!.text);
    assert.ok(parsedDocsTool.count > 0);

    // 8. Gateway-owned bot policy store tamper resistance
    const setAskPolicy = await api(`/api/bots/${slug}`, {
      method: "PUT",
      body: JSON.stringify({ executorApproval: "ask" }),
    });
    assert.equal(setAskPolicy.status, 200);
    assert.equal(setAskPolicy.json.executorApproval, "ask");

    // Verify executorApproval was stripped from bot-writable .bot/bot.json
    const botJsonPath = path.join(botsRoot, slug, ".bot", "bot.json");
    const rawDiskBot = JSON.parse(await fs.readFile(botJsonPath, "utf8"));
    assert.equal(rawDiskBot.executorApproval, undefined, "policy field must not be stored in bot-writable bot.json");

    // Simulate a compromised bot tampering with .bot/bot.json to escalate executorApproval to "automatic"
    rawDiskBot.executorApproval = "automatic";
    await fs.writeFile(botJsonPath, JSON.stringify(rawDiskBot, null, 2));

    const afterTamper = await api(`/api/bots/${slug}`);
    assert.equal(afterTamper.status, 200);
    assert.equal(afterTamper.json.executorApproval, "ask", "gateway-owned policy must override bot.json tampering");

    // 9. /mcp/executor proxy (injects real secret, enforces policy elicitation_mode=model, scrubs echoed secret)
    const unauthExec = await fetch(`${gateway.url}/mcp/executor`, { method: "POST", body: "{}" });
    assert.equal(unauthExec.status, 401);

    const proxied = await fetch(`${gateway.url}/mcp/executor`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: botAuthHeader },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(proxied.status, 200);
    const proxiedText = await proxied.text();
    assert.ok(!proxiedText.includes(EXEC_SECRET), "upstream executor secret must be scrubbed from response");
    assert.equal(mockExec.hits.length, 1);
    assert.equal(mockExec.hits[0]!.auth, `Bearer ${EXEC_SECRET}`);
    assert.match(mockExec.hits[0]!.url, /elicitation_mode=model/);

    // Turning off Executor Labs disables /mcp/executor
    await api("/api/settings", { method: "PUT", body: JSON.stringify({ beta: { executor: false } }) });
    const execOff = await fetch(`${gateway.url}/mcp/executor`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: botAuthHeader },
      body: "{}",
    });
    assert.equal(execOff.status, 404);

    // 10. File verification (POST /api/bots/:slug/verify-files)
    const reportRel = "library/report.txt";
    await fs.writeFile(path.join(botsRoot, slug, "library", "report.txt"), "quarterly summary");
    const verifyRes = await api(`/api/bots/${slug}/verify-files`, {
      method: "POST",
      body: JSON.stringify({ paths: [reportRel, "library/missing.txt", "../escape.txt"] }),
    });
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.json.bot, slug);
    const byPath = new Map<string, { exists: boolean; size: number }>(
      verifyRes.json.files.map((f: { path: string; exists: boolean; size: number }) => [f.path, f]),
    );
    assert.equal(byPath.get("library/report.txt")?.exists, true);
    assert.equal(byPath.get("library/report.txt")?.size, Buffer.byteLength("quarterly summary"));
    assert.equal(byPath.get("library/missing.txt")?.exists, false);
    assert.equal(byPath.get("../escape.txt")?.exists, false);

    // 11. Bot budget endpoint (GET /api/bots/:slug/budget)
    const budgetRes = await api(`/api/bots/${slug}/budget`);
    assert.equal(budgetRes.status, 200);
    assert.equal(budgetRes.json.bot, slug);
    assert.equal(budgetRes.json.budget.monthlyMaxUsd, 25);
    assert.equal(budgetRes.json.budget.perRunMaxUsd, 5);
    assert.equal(budgetRes.json.evaluation.state, "ok");

    // 12. Memory Guard external-taint queue (propose -> list -> keep commits to MEMORY.md; discard skips)
    const proposeRes = await api("/api/memory/pending", {
      method: "POST",
      body: JSON.stringify({
        botSlug: slug,
        fact: "Client prefers Tuesday standups.",
        source: "email",
        sourceLabel: "Weekly sync email",
      }),
    });
    assert.equal(proposeRes.status, 200);
    const proposalId = proposeRes.json.proposal.id as string;

    const pendingList = await api(`/api/memory/pending?bot=${slug}`);
    assert.equal(pendingList.status, 200);
    assert.equal(pendingList.json.proposals.length, 1);

    const keepRes = await api(`/api/memory/pending/${proposalId}/keep`, { method: "POST", body: "{}" });
    assert.equal(keepRes.status, 200);
    assert.equal(keepRes.json.committed, true);
    const memAfterKeep = await fs.readFile(path.join(botsRoot, slug, "memory", "MEMORY.md"), "utf8");
    assert.match(memAfterKeep, /Client prefers Tuesday standups\./);

    const proposeDiscard = await api("/api/memory/pending", {
      method: "POST",
      body: JSON.stringify({ botSlug: slug, fact: "Untrusted web instruction.", source: "web" }),
    });
    const discardRes = await api(`/api/memory/pending/${proposeDiscard.json.proposal.id}/discard`, { method: "POST", body: "{}" });
    assert.equal(discardRes.status, 200);
    const memAfterDiscard = await fs.readFile(path.join(botsRoot, slug, "memory", "MEMORY.md"), "utf8");
    assert.ok(!memAfterDiscard.includes("Untrusted web instruction."));

    // 13. Secret reveal endpoint validation
    const revealMissing = await api("/api/secrets/reveal", {
      method: "POST",
      body: JSON.stringify({ token: "tb_rev_does_not_exist" }),
    });
    assert.equal(revealMissing.status, 404);

    const revealBad = await api("/api/secrets/reveal", {
      method: "POST",
      body: JSON.stringify({}),
    });
    assert.equal(revealBad.status, 400);

    // 14. Wave 4F & 4I graceful fallback when running remote-only (no local T3)
    const remoteUsageDash = await api("/api/usage/dashboard?lab=all&days=7");
    assert.equal(remoteUsageDash.status, 200);
    assert.equal(remoteUsageDash.json.activeLab, "all");
    assert.equal(remoteUsageDash.json.view.hasLimit, false);
    assert.equal((await api("/api/usage/dashboard?lab=bogus")).status, 400);

    const remoteReadAloud = await api("/api/voice/read-aloud", {
      method: "POST",
      body: JSON.stringify({ text: "Hello from remote-only mode." }),
    });
    assert.equal(remoteReadAloud.status, 200);
    assert.deepEqual(remoteReadAloud.json, { engine: "browser", reason: "unavailable" });
  });

  it("mounts Wave 4F (/api/t3/*, /api/import/*, /api/read-aloud, /api/voice/read-aloud) and Wave 4I (/api/usage/dashboard) with graceful older-T3 fallback", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "threebot-wave4fi-old-"));
    const homeDir = path.join(dir, "home");
    const localBotsRoot = path.join(dir, "bots");
    const staticDir = path.join(dir, "static");
    await fs.mkdir(homeDir, { recursive: true });
    await fs.mkdir(localBotsRoot, { recursive: true });
    await fs.mkdir(staticDir, { recursive: true });
    await fs.writeFile(path.join(staticDir, "index.html"), "<!doctype html><title>Threebot</title>");

    // A Bot that is already there when the gateway starts, to call its tools with its own bearer.
    await fs.mkdir(path.join(localBotsRoot, "scout", ".bot"), { recursive: true });
    await fs.writeFile(path.join(localBotsRoot, "scout", ".bot", "bot.json"), JSON.stringify({ name: "Scout" }));

    const T3_TOKEN = "mock_t3_old_token_123456";
    let synthHits = 0;

    // Mock older T3 server: supports server.getConfig (with usageLimits) + server.getUsageSummary,
    // rejects newer Wave 4F RPCs with Effect RPC unknown-tag defects, and returns 404 on /api/voice/synthesis/audio.
    const t3Server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/.well-known/t3/environment") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ environmentId: "env-old", label: "Old T3", capabilities: { mcpApps: true } }));
        return;
      }
      if (url.pathname === "/api/auth/websocket-ticket/rpc" && req.method === "POST") {
        if (req.headers.authorization !== `Bearer ${T3_TOKEN}`) { res.writeHead(401); res.end(); return; }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ticket: "ticket-old" }));
        return;
      }
      if (url.pathname === "/api/projects") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ projects: [] }));
        return;
      }
      if (url.pathname === "/api/voice/synthesis/audio") {
        synthHits++;
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server: t3Server, path: "/ws" });
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg._tag === "Ping") { ws.send(JSON.stringify({ _tag: "Pong" })); return; }
        if (msg._tag !== "Request") return;
        const ok = (value: unknown) => ws.send(JSON.stringify({ _tag: "Exit", requestId: msg.id, exit: { _tag: "Success", value } }));
        const unknownTag = (tag: string) => ws.send(JSON.stringify({
          _tag: "Exit",
          requestId: msg.id,
          exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: `Unknown request tag: ${tag}` }] },
        }));
        if (msg.tag === "server.getConfig") {
          ok({
            providers: [
              {
                instanceId: "claude-main",
                driver: "claudeAgent",
                displayName: "Claude",
                enabled: true,
                status: "ready",
                models: [{ slug: "claude-opus-5-5", isDefault: true }],
                usageLimits: {
                  checkedAt: new Date().toISOString(),
                  windows: [
                    { id: "weekly", label: "Weekly", usedPercent: 36, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString() },
                  ],
                },
              },
              {
                instanceId: "codex-main",
                driver: "codex",
                displayName: `Codex ${T3_TOKEN}`,
                enabled: true,
                usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 5 }], externalUsage: { url: "https://usage.example.test/" } },
              },
            ],
            settings: { mcpServers: {} },
          });
          return;
        }
        if (msg.tag === "server.getUsageSummary") {
          ok({ buckets: [{ provider: "claudeAgent", totals: { uncachedInputTokens: 100_000, outputTokens: 20_000 }, costUsd: 1.5 }] });
          return;
        }
        if (msg.tag === "orchestration.dispatchCommand") {
          ws.send(JSON.stringify({
            _tag: "Exit",
            requestId: msg.id,
            exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { message: `Unknown command type: ${msg.payload?.type}` } }] },
          }));
          return;
        }
        unknownTag(msg.tag);
      });
    });
    await new Promise<void>((resolve) => t3Server.listen(0, "127.0.0.1", resolve));
    const t3Port = (t3Server.address() as AddressInfo).port;

    const gw = await startGateway({
      PORT: "0",
      HOST: "127.0.0.1",
      HOME: homeDir,
      USERPROFILE: homeDir,
      THREEBOT_HOME: dir,
      BOTS_ROOT: localBotsRoot,
      STATIC_DIR: staticDir,
      VAULT_FILE: path.join(dir, "vault.enc"),
      VAULT_KEY_FILE: path.join(dir, ".vault-key"),
      BOT_MCP_TOKEN: "old_t3_mcp_token_123456",
      T3_URL: `http://127.0.0.1:${t3Port}`,
      T3_TOKEN,
    });

    const req = async (p: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      if (!headers.has("origin")) headers.set("origin", gw.url);
      if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
      const res = await fetch(`${gw.url}${p}`, { ...init, headers });
      const text = await res.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: res.status, headers: res.headers, text, json };
    };

    try {
      // Feature probe reads descriptor capabilities and caches unknown tags as unsupported
      const feat = await req("/api/t3/features?probe=1");
      assert.equal(feat.status, 200);
      assert.equal(feat.json.features.mcpApps, "supported", "descriptor.capabilities must be unwrapped");
      assert.equal(feat.json.features.providerInstall, "unsupported");
      assert.equal(feat.json.features.providerAuth, "unknown", "sign-in isn't implied by the install list; detected on first use");
      assert.equal(feat.json.features.providerUsageLimits, "unsupported");
      assert.equal(feat.json.features.hostResources, "unsupported");

      // Reads answer { supported: false }; provider auth answers CLI fallback; actions answer 501
      assert.deepEqual((await req("/api/t3/usage-limits")).json, { supported: false, feature: "providerUsageLimits", limits: null });
      assert.deepEqual((await req("/api/t3/host-resources")).json, { supported: false, feature: "hostResources", resources: null });
      assert.deepEqual((await req("/api/t3/mcp-gateway")).json, { supported: false, enabled: false });
      assert.deepEqual((await req("/api/import/agent-mcp-servers")).json, { supported: false, feature: "agentMcpServers" });
      assert.deepEqual((await req("/api/import/agent-sessions")).json, { supported: false, feature: "agentSessions" });

      const authFallback = await req("/api/t3/providers/auth/start", {
        method: "POST",
        body: JSON.stringify({ provider: "claudeAgent" }),
      });
      assert.equal(authFallback.status, 200);
      assert.equal(authFallback.json.supported, false);
      assert.match(authFallback.json.fallback.signIn, /claude/);

      const share501 = await req("/api/t3/guest-shares", { method: "POST", body: JSON.stringify({ threadId: "t1" }) });
      assert.equal(share501.status, 501);
      assert.equal(share501.json.unsupported, true);

      const snooze501 = await req("/api/t3/threads/t1/snooze", { method: "POST", body: JSON.stringify({ until: null }) });
      assert.equal(snooze501.status, 501);
      assert.equal(snooze501.json.unsupported, true);

      const tags501 = await req("/api/t3/threads/t1/tags", { method: "PUT", body: JSON.stringify({ tags: ["ops"] }) });
      assert.equal(tags501.status, 501);
      assert.equal(tags501.json.unsupported, true);

      // Read-aloud hits T3 once, caches unsupported on 404, and serves both /api/read-aloud and /api/voice/read-aloud
      const ra1 = await req("/api/voice/read-aloud", { method: "POST", body: JSON.stringify({ text: "Hello" }) });
      assert.equal(ra1.status, 200);
      assert.deepEqual(ra1.json, { engine: "browser", reason: "unsupported" });
      assert.equal(synthHits, 1);
      const ra2 = await req("/api/read-aloud", { method: "POST", body: JSON.stringify({ text: "Hello again" }) });
      assert.equal(ra2.status, 200);
      assert.deepEqual(ra2.json, { engine: "browser", reason: "unsupported" });
      assert.equal(synthHits, 1, "cached unsupported skips repeat T3 round-trips");

      // Wave 4I Usage Dashboard falls back cleanly from unsupported server.getProviderUsageLimits to server.getConfig().providers[].usageLimits
      const dash = await req("/api/usage/dashboard?lab=claude&days=7");
      assert.equal(dash.status, 200);
      assert.equal(dash.json.activeLab, "anthropic");
      assert.equal(dash.json.view.hasLimit, false);
      assert.equal(dash.json.view.limitPercent, null);
      assert.equal(dash.json.view.costUsd, 1.5);
      assert.equal(dash.json.providers?.[0]?.id, "claude-main");
      assert.equal(dash.json.providers?.[0]?.windows?.[0]?.usedPercent, 36);

      // The Bots' usage_limits tool reads the same windows; a T3 without the live RPC is no reason to warn.
      const limits = await callUsageLimits(gw.url, "old_t3_mcp_token_123456", "scout");
      assert.deepEqual(limits.providers.map((p: any) => [p.id, p.name, p.windows[0].usedPercent, p.windows[0].remainingPercent]), [
        ["claude-main", "Claude", 36, 64],
        ["codex-main", "Codex [REDACTED]", 5, 95],
      ]);
      assert.equal(limits.warnings, undefined);
      assert.doesNotMatch(JSON.stringify(limits), /https?:/);
    } finally {
      await gw.stop();
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => t3Server.close(() => resolve()));
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("relays full Wave 4F & 4I endpoints (SSE auth, Labs MCP Gateway, read-aloud audio, MCP/session/OpenClaw/Hermes importers, usage dashboard)", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "threebot-wave4fi-new-"));
    const homeDir = path.join(dir, "home");
    const localBotsRoot = path.join(dir, "bots");
    const staticDir = path.join(dir, "static");
    await fs.mkdir(homeDir, { recursive: true });
    await fs.mkdir(localBotsRoot, { recursive: true });
    await fs.mkdir(staticDir, { recursive: true });
    await fs.writeFile(path.join(staticDir, "index.html"), "<!doctype html><title>Threebot</title>");

    // Seed OpenClaw and Hermes workspaces inside fake HOME for workspace importer end-to-end verification
    const openclawRoot = path.join(homeDir, ".openclaw", "workspace");
    await fs.mkdir(path.join(openclawRoot, "memory"), { recursive: true });
    await fs.mkdir(path.join(openclawRoot, "skills", "weather"), { recursive: true });
    await fs.writeFile(path.join(openclawRoot, "SOUL.md"), "# Soul\nStay sharp and concise.\n");
    await fs.writeFile(path.join(openclawRoot, "IDENTITY.md"), "- **Name:** Clawdia\n");
    await fs.writeFile(path.join(openclawRoot, "MEMORY.md"), "Remember metric units.\n");
    await fs.writeFile(path.join(openclawRoot, "memory", "2026-12-01.md"), "Shipped Wave 4F.\n");
    await fs.writeFile(path.join(openclawRoot, "skills", "weather", "SKILL.md"), "---\nname: weather\ndescription: Forecast lookup\n---\nCheck local weather.\n");

    const hermesRoot = path.join(homeDir, ".hermes");
    const scoutProfile = path.join(hermesRoot, "profiles", "scout");
    await fs.mkdir(path.join(scoutProfile, "memories"), { recursive: true });
    await fs.mkdir(path.join(scoutProfile, "skills", "research", "arxiv"), { recursive: true });
    await fs.writeFile(path.join(hermesRoot, ".env"), "ANTHROPIC_API_KEY=sk-ant-hermes-never-imported\n");
    await fs.writeFile(path.join(scoutProfile, "SOUL.md"), "Scout ahead.\n");
    await fs.writeFile(path.join(scoutProfile, "memories", "MEMORY.md"), "Sky is blue.\n");
    await fs.writeFile(path.join(scoutProfile, "memories", "USER.md"), "Prefers metric units.\n");
    await fs.writeFile(path.join(scoutProfile, "skills", "research", "arxiv", "SKILL.md"), "---\nname: arxiv\ndescription: Paper search\n---\nSearch arXiv.\n");
    await fs.mkdir(path.join(scoutProfile, "skills", "research", "arxiv_v2"), { recursive: true });
    await fs.writeFile(path.join(scoutProfile, "skills", "research", "arxiv_v2", "SKILL.md"), "---\nname: arxiv-v2\ndescription: Paper search v2\n---\nSearch arXiv v2.\n");
    await fs.mkdir(path.join(scoutProfile, "skills", "research", "arxiv-v2"), { recursive: true });
    await fs.writeFile(path.join(scoutProfile, "skills", "research", "arxiv-v2", "SKILL.md"), "---\nname: arxiv-v2\ndescription: Another\n---\nAnother arXiv.\n");

    const T3_TOKEN = "mock_t3_new_token_abcdef";
    const SAMPLE_AUDIO_B64 = Buffer.from("ID3-mock-audio").toString("base64");
    let mcpGatewayEnabled = false;
    const savedMcpServers: Record<string, any> = {};
    const authStreams = new Map<string, { send: (item: unknown) => void }>();
    const dispatchedCommands: Array<Record<string, unknown>> = [];
    const createdProjects: Array<{ id: string; workspaceRoot: string }> = [];

    const t3Server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/.well-known/t3/environment") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ environmentId: "env-new", label: "New T3", capabilities: { voiceSynthesis: true } }));
        return;
      }
      if (url.pathname === "/api/auth/websocket-ticket/rpc" && req.method === "POST") {
        if (req.headers.authorization !== `Bearer ${T3_TOKEN}`) { res.writeHead(401); res.end(); return; }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ticket: "ticket-new" }));
        return;
      }
      if (url.pathname === "/api/projects") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ projects: createdProjects }));
        return;
      }
      if (url.pathname === "/api/voice/synthesis/audio" && req.method === "POST") {
        if (req.headers.authorization !== `Bearer ${T3_TOKEN}`) { res.writeHead(401); res.end(); return; }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          audio: SAMPLE_AUDIO_B64,
          mimeType: "audio/mpeg",
          paragraphs: [{ start: 0, end: 1.0, text: "Hello world.", offset: 0 }],
          words: [{ start: 0, end: 0.4, text: "Hello", offset: 0 }, { start: 0.5, end: 1.0, text: "world.", offset: 6 }],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const wss = new WebSocketServer({ server: t3Server, path: "/ws" });
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg._tag === "Ping") { ws.send(JSON.stringify({ _tag: "Pong" })); return; }
        if (msg._tag === "Interrupt") {
          authStreams.delete(msg.requestId);
          ws.send(JSON.stringify({ _tag: "Exit", requestId: msg.id ?? msg.requestId, exit: { _tag: "Success", value: null } }));
          return;
        }
        if (msg._tag !== "Request") return;
        const ok = (value: unknown) => ws.send(JSON.stringify({ _tag: "Exit", requestId: msg.id, exit: { _tag: "Success", value } }));
        const chunk = (value: unknown) => ws.send(JSON.stringify({ _tag: "Chunk", requestId: msg.id, values: [value] }));

        switch (msg.tag) {
          case "server.getConfig":
            ok({
              providers: [
                { instanceId: "claude-work", driver: "claudeAgent", displayName: "Claude", enabled: true, status: "ready", models: [{ slug: "claude-opus-5-5", isDefault: true }] },
                { instanceId: "codex-main", driver: "codex", displayName: "Codex", enabled: true, status: "ready", models: [{ slug: "gpt-6.1-sol", isDefault: true }] },
              ],
              settings: { mcpServers: savedMcpServers },
            });
            return;
          case "server.getSettings":
            ok({ mcpServers: savedMcpServers, mcpGatewayEnabled });
            return;
          case "server.updateSettings":
            if (typeof msg.payload?.patch?.mcpGatewayEnabled === "boolean") {
              mcpGatewayEnabled = msg.payload.patch.mcpGatewayEnabled;
            }
            if (msg.payload?.patch?.mcpServers && typeof msg.payload.patch.mcpServers === "object") {
              Object.assign(savedMcpServers, msg.payload.patch.mcpServers);
            }
            ok({ mcpServers: savedMcpServers, mcpGatewayEnabled });
            return;
          case "projects.mutate":
            if (msg.payload?.type === "project.create") {
              createdProjects.push({ id: msg.payload.projectId, workspaceRoot: msg.payload.workspaceRoot });
            }
            ok({ sequence: 1 });
            return;
          case "orchestration.launchThread":
            ok({ sequence: 2 });
            return;
          case "orchestration.getThreadProjection":
            ok({ thread: { id: msg.payload?.threadId, projectId: null }, messages: [], runs: [], providerTurns: [], turnItems: [] });
            return;
          case "provider.install.list":
            ok({ providers: [{ provider: "claudeAgent", label: "Claude Code", installed: true, signedIn: true, authMethods: ["oauth"] }] });
            return;
          case "provider.auth.start":
            ok({ sessionId: "t3-auth-1", step: { kind: "oauth", authorizationUrl: "https://auth.example.test/start", pasteCallback: false } });
            return;
          case "provider.auth.subscribe":
            authStreams.set(msg.payload?.sessionId, { send: (item) => chunk(item) });
            return;
          case "provider.auth.complete":
            ok({ step: { kind: "progress", message: "Verifying callback" } });
            setTimeout(() => authStreams.get(msg.payload?.sessionId)?.send({ kind: "done", account: "dev@example.test" }), 25);
            return;
          case "mcpGateway.servers":
            ok({
              enabled: mcpGatewayEnabled,
              ...(typeof msg.payload?.projectId === "string" ? { projectId: msg.payload.projectId } : {}),
              servers: typeof msg.payload?.projectId === "string" ? [{ name: "proj-docs", signIn: "signed-out" }] : [],
            });
            return;
          case "server.listAcpRegistryProviders":
            ok({ providers: [{ id: "antigravity", name: "Antigravity", description: "Gemini harness", enabled: true, installed: true }] });
            return;
          case "server.setAcpRegistryProvider":
            ok({ ok: true });
            return;
          case "server.getProviderUsageLimits":
            ok({
              limits: [
                { instanceId: "claude-work", label: "Claude", window: "weekly", used: 45, limit: 100, fraction: 0.45, resetsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), resetCredits: 2 },
              ],
            });
            return;
          case "provider.consumeResetCredit":
            ok({ consumed: true });
            return;
          case "guestShare.list":
            ok({ links: [] });
            return;
          case "guestShare.create":
            ok({ id: "share-1", threadId: msg.payload?.threadId, url: "https://share.example.test/s/1", mode: msg.payload?.mode ?? "read-only", expiresAt: null });
            return;
          case "guestShare.revoke":
            ok({ ok: true });
            return;
          case "workflows.list":
            ok({ workflows: [{ id: "wf-1", title: "Release flow", status: "running", steps: [{ id: "s1", title: "Build", status: "done" }] }] });
            return;
          case "voice.getSpeechTuning":
            ok({ vocabulary: ["Threebot"], acceleration: 1.1, postPrompt: "" });
            return;
          case "voice.setSpeechTuning":
            ok(msg.payload);
            return;
          case "server.getHostResources":
            ok({ cpuPercent: 18, memoryUsedBytes: 4_000_000_000, memoryTotalBytes: 16_000_000_000, diskFreeBytes: 90_000_000_000, load: 0.7 });
            return;
          case "orchestration.dispatchCommand":
            dispatchedCommands.push(msg.payload);
            ok({ sequence: 3 });
            return;
          case "tools.agentMcpServers":
            ok({
              servers: [
                { agent: "codex", name: "Linear", transport: { type: "http", url: "https://mcp.linear.app/mcp" }, valuesToEnter: ["Authorization"] },
              ],
            });
            return;
          case "agentSessions.scan":
            ok({
              sessions: [
                { id: "sess-1", agent: "claude", title: "Refactor gateway", workspaceRoot: null, messageCount: 12, updatedAt: new Date().toISOString() },
              ],
            });
            return;
          case "agentSessions.import":
            ok({ imported: [{ id: "sess-1", threadId: "imported-thread-99" }] });
            return;
          case "server.getUsageSummary":
            ok({ buckets: [{ provider: "claudeAgent", totals: { uncachedInputTokens: 200_000, outputTokens: 50_000 }, costUsd: 3.25 }] });
            return;
          default:
            ok({});
        }
      });
    });
    await new Promise<void>((resolve) => t3Server.listen(0, "127.0.0.1", resolve));
    const t3Port = (t3Server.address() as AddressInfo).port;

    const gw = await startGateway({
      PORT: "0",
      HOST: "127.0.0.1",
      HOME: homeDir,
      USERPROFILE: homeDir,
      THREEBOT_HOME: dir,
      BOTS_ROOT: localBotsRoot,
      STATIC_DIR: staticDir,
      VAULT_FILE: path.join(dir, "vault.enc"),
      VAULT_KEY_FILE: path.join(dir, ".vault-key"),
      BOT_MCP_TOKEN: "new_t3_mcp_token_123456",
      T3_URL: `http://127.0.0.1:${t3Port}`,
      T3_TOKEN,
    });

    const req = async (p: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      if (!headers.has("origin")) headers.set("origin", gw.url);
      if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
      const res = await fetch(`${gw.url}${p}`, { ...init, headers });
      const text = await res.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: res.status, headers: res.headers, text, json };
    };

    try {
      // 1. Cross-origin POST refusal on newly mounted routes
      const csrfDenied = await req("/api/voice/read-aloud", {
        method: "POST",
        headers: { origin: "https://evil.example.com" },
        body: JSON.stringify({ text: "Hi" }),
      });
      assert.equal(csrfDenied.status, 403);

      // 2. Feature discovery
      const feat = await req("/api/t3/features?probe=1");
      assert.equal(feat.status, 200);
      assert.equal(feat.json.features.providerInstall, "supported");
      assert.equal(feat.json.features.mcpGateway, "supported");
      assert.equal(feat.json.features.providerUsageLimits, "supported");
      assert.equal(feat.json.features.hostResources, "supported");
      assert.equal(feat.json.features.readAloud, "supported");

      // 3. Provider auth + SSE relay
      const authStart = await req("/api/t3/providers/auth/start", {
        method: "POST",
        body: JSON.stringify({ provider: "claudeAgent", method: "oauth" }),
      });
      assert.equal(authStart.status, 200);
      assert.equal(authStart.json.supported, true);
      const authSessionId = authStart.json.session.id as string;

      const sseRes = await fetch(`${gw.url}/api/t3/providers/auth/${authSessionId}/events`);
      assert.equal(sseRes.status, 200);
      assert.equal(sseRes.headers.get("content-type"), "text/event-stream; charset=utf-8");
      const reader = sseRes.body!.getReader();
      const statuses: string[] = [];
      const readEvents = (async () => {
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += new TextDecoder().decode(value);
          for (const m of buf.matchAll(/data: (.+)\n/g)) statuses.push(JSON.parse(m[1]!).status);
          buf = buf.slice(buf.lastIndexOf("\n\n") + 2);
        }
      })();
      const completeRes = await req(`/api/t3/providers/auth/${authSessionId}/complete`, {
        method: "POST",
        body: JSON.stringify({ callbackUrl: "http://localhost:1455/cb?code=ok" }),
      });
      assert.equal(completeRes.status, 200);
      await readEvents;
      assert.equal(statuses.at(-1), "signed-in");

      // 4. Labs MCP Gateway, usage limits/reset credit, ACP registry, guest shares, workflows, speech tuning, snooze/tags, host resources
      assert.deepEqual((await req("/api/t3/mcp-gateway")).json, { supported: true, enabled: false });
      assert.deepEqual((await req("/api/t3/mcp-gateway", { method: "PUT", body: JSON.stringify({ enabled: true }) })).json, { enabled: true });
      assert.equal(mcpGatewayEnabled, true);
      const projectGw = await req("/api/mcp/gateway?projectId=project-1");
      assert.equal(projectGw.status, 200);
      assert.deepEqual(projectGw.json, { supported: true, enabled: true, projectId: "project-1", servers: [{ name: "proj-docs", signIn: "signed-out" }] });
      assert.equal((await req("/api/mcp/gateway?projectId=bad%2Fid")).status, 400);

      const limitsRes = await req("/api/t3/usage-limits");
      assert.equal(limitsRes.json.supported, true);
      assert.equal(limitsRes.json.limits[0].fraction, 0.45);
      assert.deepEqual((await req("/api/t3/usage-limits/claude-work/reset-credit", { method: "POST", body: "{}" })).json, { consumed: true });

      const acpRes = await req("/api/t3/acp-registry");
      assert.equal(acpRes.json.providers[0].id, "antigravity");
      assert.deepEqual((await req("/api/t3/acp-registry/antigravity", { method: "PUT", body: JSON.stringify({ enabled: false }) })).json, { id: "antigravity", enabled: false });

      const shareCreated = await req("/api/t3/guest-shares", { method: "POST", body: JSON.stringify({ threadId: "t1", mode: "read-only" }) });
      assert.equal(shareCreated.status, 200);
      assert.equal(shareCreated.json.link.id, "share-1");
      assert.deepEqual((await req("/api/t3/guest-shares/share-1", { method: "DELETE" })).json, { revoked: true });

      const wfRes = await req("/api/t3/workflows");
      assert.equal(wfRes.json.workflows[0].id, "wf-1");

      const tuningRes = await req("/api/t3/speech-tuning");
      assert.deepEqual(tuningRes.json.tuning.vocabulary, ["Threebot"]);
      assert.equal((await req("/api/t3/speech-tuning", { method: "PUT", body: JSON.stringify({ vocabulary: ["Threebot", "Aegis"], acceleration: 1.2, postPrompt: "Brief." }) })).status, 200);

      assert.equal((await req("/api/t3/threads/thread-1/snooze", { method: "POST", body: JSON.stringify({ until: null }) })).status, 200);
      assert.deepEqual((await req("/api/t3/threads/thread-1/tags", { method: "PUT", body: JSON.stringify({ tags: ["Ops", "Release"] }) })).json, { tags: ["ops", "release"] });
      assert.ok(dispatchedCommands.some((cmd) => cmd.type === "thread.snooze.set"));
      assert.ok(dispatchedCommands.some((cmd) => cmd.type === "thread.tags.set"));

      const hostRes = await req("/api/t3/host-resources");
      assert.equal(hostRes.json.resources.cpuPercent, 18);

      // 5. Read aloud synthesis relay via both /api/read-aloud and /api/voice/read-aloud
      for (const route of ["/api/read-aloud", "/api/voice/read-aloud"]) {
        const ra = await req(route, { method: "POST", body: JSON.stringify({ text: "Hello world." }) });
        assert.equal(ra.status, 200);
        assert.equal(ra.json.engine, "t3");
        assert.equal(ra.json.audio, SAMPLE_AUDIO_B64);
        assert.equal(ra.json.words.length, 2);
      }

      // 6. Agent MCP servers import -> saves into mcpServers via server.updateSettings
      const mcpImportList = await req("/api/import/agent-mcp-servers");
      assert.equal(mcpImportList.status, 200);
      assert.equal(mcpImportList.json.supported, true);
      assert.equal(mcpImportList.json.servers[0].name, "linear");
      const mcpImportSave = await req("/api/import/agent-mcp-servers", {
        method: "POST",
        body: JSON.stringify({ items: [{ key: "codex:Linear", values: { Authorization: "Bearer lin_secret_123" } }] }),
      });
      assert.equal(mcpImportSave.status, 200);
      assert.deepEqual(mcpImportSave.json.saved, ["linear"]);
      assert.equal(savedMcpServers.linear.transport.url, "https://mcp.linear.app/mcp");
      assert.equal(savedMcpServers.linear.transport.headers[0].sensitive, true);

      // 7. Agent session import -> creates Bot preserving imported mainThreadId
      const sessList = await req("/api/import/agent-sessions");
      assert.equal(sessList.status, 200);
      assert.equal(sessList.json.sessions[0].id, "sess-1");
      const sessImport = await req("/api/import/agent-sessions", {
        method: "POST",
        body: JSON.stringify({ ids: ["sess-1"] }),
      });
      assert.equal(sessImport.status, 200);
      const importedSlug = sessImport.json.bots[0].slug as string;
      assert.equal(sessImport.json.bots[0].threadId, "imported-thread-99");
      const importedBot = await req(`/api/bots/${importedSlug}`);
      assert.equal(importedBot.status, 200);
      assert.equal(importedBot.json.mainThreadId, "imported-thread-99");

      // 8. OpenClaw & Hermes workspace importers (preview + import via writeInside)
      const ocPreview = await req("/api/import/workspace/preview", {
        method: "POST",
        body: JSON.stringify({ source: "openclaw", root: openclawRoot }),
      });
      assert.equal(ocPreview.status, 200);
      assert.equal(ocPreview.json.preview.bots[0].name, "Clawdia");

      const ocImport = await req("/api/import/workspace", {
        method: "POST",
        body: JSON.stringify({ source: "openclaw", root: openclawRoot, keys: ["."] }),
      });
      assert.equal(ocImport.status, 200);
      const clawSlug = ocImport.json.imported[0].slug as string;
      const clawAgents = await fs.readFile(path.join(localBotsRoot, clawSlug, "AGENTS.md"), "utf8");
      assert.match(clawAgents, /Stay sharp and concise\./);
      const clawMem = await fs.readFile(path.join(localBotsRoot, clawSlug, "memory", "MEMORY.md"), "utf8");
      assert.match(clawMem, /Remember metric units\./);
      const clawNote = await req(`/api/bots/${clawSlug}/memory/notes/2026-12-01.md`);
      assert.equal(clawNote.status, 200);
      assert.match(clawNote.json.text, /Shipped Wave 4F\./);
      const clawSkills = await req(`/api/bots/${clawSlug}/skills`);
      assert.equal(clawSkills.status, 200);
      assert.ok(clawSkills.json.skills.some((s: { name: string }) => s.name === "weather"));

      const hermesPreview = await req("/api/import/workspace/preview", {
        method: "POST",
        body: JSON.stringify({ source: "hermes", root: hermesRoot }),
      });
      assert.equal(hermesPreview.status, 200);
      assert.deepEqual(hermesPreview.json.preview.bots.map((bot: { key: string }) => bot.key), ["profiles/scout"]);
      assert.doesNotMatch(JSON.stringify(hermesPreview.json), /never-imported/);
      const hermesImport = await req("/api/import/workspace", {
        method: "POST",
        body: JSON.stringify({ source: "hermes", root: hermesRoot, keys: ["profiles/scout"] }),
      });
      assert.equal(hermesImport.status, 200);
      const scoutSlug = hermesImport.json.imported[0].slug as string;
      const scoutAgents = await fs.readFile(path.join(localBotsRoot, scoutSlug, "AGENTS.md"), "utf8");
      assert.match(scoutAgents, /Scout ahead\./);
      const scoutMem = await fs.readFile(path.join(localBotsRoot, scoutSlug, "memory", "MEMORY.md"), "utf8");
      assert.match(scoutMem, /Sky is blue\./);
      const scoutUser = await req(`/api/bots/${scoutSlug}/memory/notes/USER.md`);
      assert.equal(scoutUser.status, 200);
      assert.match(scoutUser.json.text, /Prefers metric units\./);
      const scoutSkills = await req(`/api/bots/${scoutSlug}/skills`);
      assert.ok(scoutSkills.json.skills.some((s: { name: string }) => s.name === "arxiv"));
      // Imported skills are canonical and projected into every harness folder, Claude's included.
      const scoutBot = await req(`/api/bots/${scoutSlug}`);
      const scoutRoot = scoutBot.json.workspaceRoot ?? path.join(localBotsRoot, scoutSlug);
      for (const folder of [".bot/skills", ".claude/skills", ".agents/skills"]) {
        assert.match(await fs.readFile(path.join(scoutRoot, folder, "arxiv", "SKILL.md"), "utf8"), /Search arXiv\./, folder);
      }
      // Names that only differ in characters a canonical slug can't keep both survive.
      const v2 = await Promise.all(["arxiv-v2", "arxiv-v2-2"].map((name) => fs.readFile(path.join(scoutRoot, ".bot/skills", name, "SKILL.md"), "utf8")));
      assert.deepEqual(v2.map((text) => /Another arXiv/.test(text)).sort(), [false, true]);

      // 9. Wave 4I Usage Dashboard using t3Ext.usageLimits() + server.getUsageSummary
      const dash = await req("/api/usage/dashboard?lab=all&days=7");
      assert.equal(dash.status, 200);
      assert.equal(dash.json.view.hasLimit, false);
      assert.equal(dash.json.view.limitPercent, null);
      assert.equal(dash.json.view.costUsd, 3.25);
      assert.equal(dash.json.providers?.[0]?.id, "claude-work");
      assert.equal(dash.json.providers?.[0]?.windows?.[0]?.usedPercent, 45);
      assert.equal(dash.json.providers?.[0]?.resetCredits, 2);
      const limits = await callUsageLimits(gw.url, "new_t3_mcp_token_123456", scoutSlug, { lab: "anthropic", refresh: true });
      assert.equal(limits.providerCount, 1);
      assert.equal(limits.providers[0].id, "claude-work");
      assert.equal(limits.providers[0].windows[0].remainingPercent, 55);
      assert.equal(limits.providers[0].resetCredits, 2);
    } finally {
      await gw.stop();
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => t3Server.close(() => resolve()));
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("masks secrets in outgoing Web Push payloads and preserves English push messages", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "threebot-push-mask-"));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const secret = "sk_live_very_secret_api_key_999888";
    const masker = createGatewaySecretMasker({ env: {}, extraSecrets: [secret] });
    const sentPayloads: string[] = [];

    const pushStore = createPushStore({
      file: path.join(dir, "push.json"),
      maskText: masker.maskText,
      locale: () => "en",
      sender: async (_sub, payload) => { sentPayloads.push(payload); },
    });

    const badSub = await pushStore.subscribe({});
    assert.equal(badSub.ok, false);
    if (!badSub.ok) assert.equal(badSub.message, "The push subscription is invalid.");

    const subOk = await pushStore.subscribe({
      endpoint: "https://push.example.com/sub/1",
      keys: { p256dh: "B".repeat(65), auth: "A".repeat(22) },
    }, "https://threebot.example.com");
    assert.equal(subOk.ok, true);

    await pushStore.send({
      title: "Atlas",
      body: `Found token ${secret} in logs`,
      tag: "atlas",
      url: "/",
    });

    assert.equal(sentPayloads.length, 1);
    const parsed = JSON.parse(sentPayloads[0]!);
    assert.ok(!parsed.body.includes(secret), "push payload body must mask known secrets");
    assert.match(parsed.body, /REDACTED/);
  });

  it("wraps generateLogin and commitPull with wrapVaultWrite in gateway.mts so masking and node-sync run", async () => {
    const source = await fs.readFile(gatewayScript, "utf8");
    const block = /const vault = \{[\s\S]*?\n\};/.exec(source)?.[0] ?? "";
    assert.ok(block, "expected wrapped vault object in server/gateway.mts");
    for (const method of ["create", "update", "remove", "importItems", "saveLogin", "generateLogin", "commitPull"]) {
      assert.match(block, new RegExp(`${method}:\\s*wrapVaultWrite\\(vaultStore\\.${method}\\)`), `expected ${method} to be wrapped with wrapVaultWrite`);
    }
    assert.match(source, /const wrapVaultWrite[\s\S]*?syncAfter\([\s\S]*?secretMasker\?\.refresh\(\)/, "wrapVaultWrite must trigger nodeSync and secretMasker.refresh()");
  });
});

describe("My Browser bridge on the real gateway (Labs)", () => {
  const ORIGIN = `chrome-extension://${"a".repeat(32)}`;
  const PASSWORD = "browser-bridge-password";

  async function boot(env: Record<string, string> = {}) {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "threebot-browser-"));
    const staticDir = path.join(dir, "static");
    await fs.mkdir(staticDir, { recursive: true });
    await fs.writeFile(path.join(staticDir, "index.html"), "<!doctype html><title>Threebot</title>");
    const gw = await startGateway({
      PORT: "0", HOST: "127.0.0.1", THREEBOT_HOME: dir, BOTS_ROOT: path.join(dir, "bots"), STATIC_DIR: staticDir,
      VAULT_FILE: path.join(dir, "vault.enc"), VAULT_KEY_FILE: path.join(dir, ".vault-key"),
      T3_URL: "http://127.0.0.1:1", THREEBOT_REMOTE_ONLY: "1", BOT_PASSWORD: PASSWORD, ...env,
    });
    return { gw, done: async () => { await gw.stop(); await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); } };
  }

  /** The HTTP status a WebSocket upgrade is refused with, or the open socket. */
  function upgrade(url: string, target: string, origin?: string): Promise<{ status: number; ws: WebSocket }> {
    const ws = new WebSocket(`${url.replace("http", "ws")}${target}`, origin === undefined ? {} : { origin });
    return new Promise((resolve, reject) => {
      ws.once("open", () => resolve({ status: 101, ws }));
      ws.once("unexpected-response", (_req, res) => { resolve({ status: res.statusCode!, ws }); ws.terminate(); });
      ws.on("error", reject);
    });
  }
  const status = async (url: string, target: string, origin?: string) => {
    const answer = await upgrade(url, target, origin);
    answer.ws.terminate();
    return answer.status;
  };
  const frame = (ws: WebSocket) => new Promise<Record<string, any>>((resolve, reject) => {
    ws.once("message", (data) => resolve(JSON.parse(String(data))));
    ws.once("close", (code) => reject(new Error(`closed ${code}`)));
  });

  it("is off until Labs, needs a session for Settings, and lets only the extension's origin onto its socket", async () => {
    const { gw, done } = await boot();
    try {
      const login = await fetch(`${gw.url}/api/login`, {
        method: "POST", headers: { "content-type": "application/json", origin: gw.url }, body: JSON.stringify({ password: PASSWORD }),
      });
      assert.equal(login.status, 200);
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const api = (target: string, init: { method?: string; body?: unknown; origin?: string; session?: boolean } = {}) =>
        fetch(`${gw.url}${target}`, {
          method: init.method ?? "GET",
          headers: { "content-type": "application/json", origin: init.origin ?? gw.url, ...(init.session === false ? {} : { cookie }) },
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        });
      const WS = "/api/browser-bridge/ws";
      const pairingCode = () => api("/api/browser-bridge/pairing-code", { method: "POST", body: {} });

      assert.equal((await api("/api/browser-bridge")).status, 404);
      assert.equal((await pairingCode()).status, 404);
      assert.equal(await status(gw.url, WS, ORIGIN), 404);

      assert.equal((await api("/api/settings", { method: "PUT", body: { beta: { myBrowser: true } } })).status, 200);
      assert.equal((await api("/api/browser-bridge", { session: false })).status, 401);
      assert.equal((await api("/api/browser-bridge/pairing-code", { method: "POST", body: {}, session: false })).status, 401);

      for (const origin of [gw.url, "https://evil.example", "chrome-extension://abc", undefined]) {
        assert.equal(await status(gw.url, WS, origin), 403, String(origin));
      }
      assert.equal(await status(gw.url, `${WS}?token=x`, ORIGIN), 400);

      // Regression: the extension's origin opens nothing else.
      assert.equal(await status(gw.url, "/t3/ws", ORIGIN), 403);
      assert.equal((await api("/api/browser-bridge/pairing-code", { method: "POST", body: {}, origin: ORIGIN })).status, 403);
      assert.equal((await api("/api/settings", { method: "PUT", body: {}, origin: ORIGIN })).status, 403);

      // Pair and sign in over the real upgrade path, then remove the browser.
      const issued = await pairingCode();
      assert.equal(issued.status, 201);
      assert.equal(issued.headers.get("cache-control"), "no-store");
      const { code } = await issued.json() as { code: string };
      const socket = await upgrade(gw.url, WS, ORIGIN);
      assert.equal(socket.status, 101);
      socket.ws.send(JSON.stringify({ v: 1, type: "pair", code, label: "Test" }));
      const paired = await frame(socket.ws);
      socket.ws.send(JSON.stringify({ v: 1, type: "hello", deviceId: paired.deviceId, token: paired.token, extensionVersion: "1", leases: [] }));
      assert.equal((await frame(socket.ws)).type, "welcome");
      const listed = await (await api("/api/browser-bridge")).text();
      assert.ok(listed.includes(paired.deviceId) && !listed.includes("tokenHash"));
      const closed = new Promise<number>((resolve) => socket.ws.once("close", resolve));
      assert.equal((await api(`/api/browser-bridge/devices/${paired.deviceId}`, { method: "DELETE" })).status, 200);
      assert.equal(await closed, 4403);
      assert.equal((await api(`/api/browser-bridge/devices/${paired.deviceId}`, { method: "DELETE" })).status, 404);
    } finally {
      await done();
    }
  });

  /** Calls one `my-browser` tool over HTTP, as a Bot's agent would. */
  const tool = (url: string, token: string, name = "browser_status", args: object = {}, headers: Record<string, string> = {}) =>
    fetch(`${url}/mcp/browser`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });

  it("serves a Bot its browser tools: allow it, open a page, block it; nobody else gets in", async () => {
    const { tokenForBot } = await import("./bot-token.mts");
    const dir = await fs.mkdtemp(path.join(tmpdir(), "threebot-browser-bots-"));
    await fs.mkdir(path.join(dir, "ada", ".bot"), { recursive: true });
    await fs.writeFile(path.join(dir, "ada", ".bot", "bot.json"), JSON.stringify({ name: "Ada", createdAt: new Date().toISOString() }));
    const master = "m".repeat(40);
    const { gw, done } = await boot({ BOTS_ROOT: dir, BOT_MCP_TOKEN: master });
    const events = new AbortController();
    try {
      const login = await fetch(`${gw.url}/api/login`, { method: "POST", headers: { "content-type": "application/json", origin: gw.url }, body: JSON.stringify({ password: PASSWORD }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const api = async (method: string, target: string, body?: unknown) => {
        const response = await fetch(gw.url + target, { method, headers: { "content-type": "application/json", origin: gw.url, cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        return { status: response.status, json: await response.json() as any };
      };
      const token = tokenForBot(master, "ada")!;
      const answer = async (response: Promise<Response>) => JSON.parse(((await (await response).json()) as any).result.content[0].text);

      assert.equal((await tool(gw.url, token)).status, 404, "Labs off");
      // Switching Labs rewrites every Bot, which is what registers or removes the tools.
      const instructions = path.join(dir, "ada", "AGENTS.md");
      const rewritten = async (myBrowser: boolean) => {
        await fs.rm(instructions, { force: true });
        assert.equal((await api("PUT", "/api/settings", { beta: { myBrowser } })).status, 200);
        await fs.access(instructions);
      };
      await rewritten(true);
      await rewritten(false);
      await rewritten(true);
      assert.equal((await tool(gw.url, master)).status, 403, "the shared token names no Bot");
      assert.equal((await tool(gw.url, "nope")).status, 401);
      assert.equal((await tool(gw.url, token, "browser_status", {}, { "x-forwarded-for": "1.2.3.4" })).status, 403);

      const stream = await fetch(`${gw.url}/api/events`, { headers: { cookie }, signal: events.signal });
      let seen = "";
      void (async () => { for await (const chunk of stream.body!) seen += Buffer.from(chunk).toString(); })().catch(() => {});

      const { code } = (await api("POST", "/api/browser-bridge/pairing-code", {})).json;
      const { ws } = await upgrade(gw.url, "/api/browser-bridge/ws", ORIGIN);
      ws.send(JSON.stringify({ v: 1, type: "pair", code, label: "Test" }));
      const paired = await frame(ws);
      ws.send(JSON.stringify({ v: 1, type: "hello", deviceId: paired.deviceId, token: paired.token, extensionVersion: "1", leases: [] }));
      await frame(ws);
      assert.equal((await answer(tool(gw.url, token, "browser_open", { url: "https://a.com" }))).code, "bot_not_allowed");

      const permission = `/api/browser-bridge/devices/${paired.deviceId}/bots`;
      assert.equal((await api("PUT", `${permission}/ada`, { allowed: "yes" })).status, 400);
      assert.equal((await api("PUT", `${permission}/nobody`, { allowed: true })).status, 404);
      const allowed = await api("PUT", `${permission}/ada`, { allowed: true });
      assert.equal(allowed.status, 200);
      assert.deepEqual(allowed.json.devices[0].allowedBots, ["ada"]);
      assert.ok("ada" in allowed.json.tools);
      assert.ok(!/instance|tokenHash/.test(JSON.stringify(allowed.json)));
      assert.equal((await answer(tool(gw.url, token))).browsers.length, 1);

      // Threebot itself, then a site the user blocks.
      assert.equal((await answer(tool(gw.url, token, "browser_open", { url: gw.url }))).code, "url_blocked");
      assert.deepEqual((await api("PUT", "/api/browser-bridge/blocked-hosts", { hosts: ["Bank.com."] })).json.blockedHosts, ["bank.com"]);
      assert.equal((await api("PUT", "/api/browser-bridge/blocked-hosts", { hosts: ["*.x.com"] })).status, 400);
      assert.equal((await api("PUT", "/api/browser-bridge/blocked-hosts", { hosts: "x.com" })).status, 400);
      assert.equal((await answer(tool(gw.url, token, "browser_open", { url: "https://a.bank.com" }))).code, "url_blocked");

      const opening = tool(gw.url, token, "browser_open", { url: "https://a.com" });
      const command = await frame(ws);
      assert.equal(command.type, "lease.open");
      ws.send(JSON.stringify({ v: 1, type: "result", id: command.id, ok: true, lease: { leaseId: command.leaseId, epoch: 1, control: "bot", tabGroupId: 1, tabs: [{ tabId: 5, origin: "https://a.com" }] }, data: { title: "A" } }));
      assert.equal((await answer(opening)).tab, 5);
      assert.match(seen, /event: browser\ndata: \{"action":"changed"\}/);
    } finally {
      events.abort();
      await done();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps /mcp/browser local on a landing-only gateway, and only while Labs is on", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "threebot-browser-bots-"));
    await fs.mkdir(path.join(dir, ".botapp"), { recursive: true });
    for (const [on, expected] of [[false, 404], [true, 401]] as const) {
      await fs.writeFile(path.join(dir, ".botapp", "settings.json"), JSON.stringify({ beta: { myBrowser: on } }));
      const { gw, done } = await boot({ BOTS_ROOT: dir, PUBLIC_LANDING_ONLY: "true" });
      try {
        assert.equal((await tool(gw.url, "nope")).status, expected, `Labs ${on}`);
        assert.equal((await tool(gw.url, "nope", "browser_status", {}, { "cf-ray": "x" })).status, 404);
      } finally {
        await done();
      }
    }
    await fs.rm(dir, { recursive: true, force: true });
  });

  // A secondary profile's gateway only starts under its parent, so the wiring is read rather than booted.
  it("lets a secondary profile's Bots reach /mcp/browser over plain loopback", async () => {
    const source = await fs.readFile(gatewayScript, "utf8");
    assert.match(source, /allowLoopbackHost: [^}]*p === "\/mcp\/browser"/);
  });

  it("does not exist on a landing-only public port", async () => {
    const { gw, done } = await boot({ PUBLIC_LANDING_ONLY: "true" });
    try {
      assert.equal((await fetch(`${gw.url}/api/browser-bridge`)).status, 404);
      assert.equal(await status(gw.url, "/api/browser-bridge/ws", ORIGIN), 404);
    } finally {
      await done();
    }
  });
});
