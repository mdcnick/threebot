// Serves the Threebot app, authenticates its clients, and connects Bots to their T3 environments.
import { randomBytes } from "node:crypto";
import { existsSync, promises as fs, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { isAvatarColor } from "../shared/avatar-color.mts";
import { normalizeIosStatusBarStyle } from "../shared/ios-status-bar.mts";
import { iosStatusBarHtml, iosStatusBarWorker } from "./ios-status-bar.mts";
import { readAdopted } from "./adopted-bots.mts";
import { AVATAR_BODY_LIMIT, readAvatarImage } from "./avatar-images.mts";
import { readAvatarAnimation } from "./avatar-animation.mts";
import { busyBotThreads } from "./auto-update.mts";
import { createBotEnvironments } from "./bot-environments.mts";
import { botBadgePng, botFace } from "./bot-icons.mts";
import { archivedBotIdentities } from "./bot-identities.mts";
import { inspectBotSkillsSync, isSkillSlug, sharedSkillsLock, skillsLock, syncBotSkills, writeCanonicalSkill } from "./bot-skills-sync.mts";
import { createBotWorkspace } from "./bot-workspace.mts";
import type { Bot } from "./main-bot.mts";
import { sanitizeSharedSkills } from "./main-bot.mts";
import { createCatalogService } from "./catalog.mts";
import { createDatabase, type AuditInput } from "./db.mts";
import { createDevServerScanner } from "./dev-servers.mts";
import { createEnvironmentPool } from "./environment-pool.mts";
import { createEnvironmentRouter, environmentPath } from "./environment-routes.mts";
import { executorConfiguration } from "./executor-config.mts";
import { landingPath } from "./exposure.mts";
import { createFileSnapshots } from "./file-snapshots.mts";
import { withFileLock } from "./file-lock.mts";
import { writeInside } from "./fs-safe.mts";
import { createGatewayAuth, isHttps } from "./gateway-auth.mts";
import { createGatewayCluster, createGatewayNodeSync } from "./gateway-cluster.mts";
import { createStaticServer, readBody, readIfExists, readRaw, requireJson, send, sendBotImage, sendRequestError, writeJson } from "./gateway-http.mts";
import { createGatewayMcpServices, createGatewayMonitors } from "./gateway-services.mts";
import { createFeedbackService, createFeedbackTools } from "./github-feedback.mts";
import { createShippedIssuesSource } from "./shipped-issues.mts";
import { agentLabel, safeFileName, validateSkillFiles } from "./importers.mts";
import { INSTRUCTION_LIMITS, sanitizeInstructions, saveInstructions } from "./instructions.mts";
import { pairedRoutesFile, readRoutes } from "./machines.mts";
import { readConfigWithHubLimits, HUB_SOURCE_FAILED_NOTE } from "./hub-usage.mts";
import { createOpencodeLimitsReader, mergeOpencodeLimits } from "./opencode-usage.mts";
import { createMcpIcons } from "./mcp-icons.mts";
import { createMcpServers } from "./mcp-servers.mts";
import { aliasLocalEnvironment } from "./t3-project-settings.mts";
import { createMcpTokenBroker } from "./mcp-token-broker.mts";
import { listMemoryNotes, readMemoryFiles, readMemoryNote } from "./memory.mts";
import { commitProposalToMemory, createMemoryGuardRoutes, createPendingMemoryStore } from "./memory-guard.mts";
import { memoryTidyPrompt, setMemoryTidy } from "./memory-tidy.mts";
import { createPreviewBroker } from "./preview-broker.mts";
import { createProfileT3Guard, isLocalProfileRequest, readProfileStartupToken, readProfiles } from "./profiles.mts";
import { setGlobalDispatcher } from "undici";
import { createVerifiedT3Agent, createVerifiedT3Dispatcher } from "./verified-t3-connection.mts";
import { createProjects } from "./projects.mts";
import { createProjectRoutes } from "./projects-routes.mts";
import { startProvisioner } from "./provisioner.mts";
import { apnsConfigFromEnv, createApnsClient } from "./apns.mts";
import { createPushNotifier, createPushStore, type PushPayload } from "./push.mts";
import { channelFor, currentVersion, installedRuntime } from "./release.mts";
import { listRemoteAdoptableProjects, takenProjects } from "./remote-bots.mts";
import { sameOriginRequest } from "./request-origin.mts";
import { createRooms } from "./rooms.mts";
import { createRoutineAlertRoutes, createRoutinePrefs } from "./routine-alerts.mts";
import { createRoutineHistoryRoutes } from "./routine-history.mts";
import { createRoutineFallbackRoutes, createRoutineFallbacks } from "./routine-fallbacks.mts";
import { createFailoverStore, createModelFailover, createModelFailoverRoutes } from "./model-failover.mts";
import { createExternalMemoryWorker } from "./external-memory.mts";
import { createExternalMemoryRoutes } from "./routes/external-memory.mts";
import { createAuthRoutes } from "./routes/auth.mts";
import { createBotSkillsRoutes } from "./routes/bot-skills.mts";
import { createBotRoutes } from "./routes/bots.mts";
import { createCatalogRoutes } from "./routes/catalog.mts";
import { createDocsRoutes } from "./routes/docs.mts";
import { createEventStream } from "./routes/events.mts";
import { createExecutorRoutes } from "./routes/executor.mts";
import { createFeedbackRoutes } from "./routes/feedback.mts";
import { createFileSnapshotRoutes } from "./routes/files.mts";
import { createImportRoutes } from "./routes/importers.mts";
import { createClusterPeerRoutes, createMachineRoutes } from "./routes/machines.mts";
import { createMcpRoutes } from "./routes/mcp.mts";
import { createOAuthProxyRoutes } from "./routes/oauth-proxy.mts";
import { resolveOpenTasksDir } from "./open-tasks.mts";
import { createOpenTasksRoutes } from "./routes/open-tasks.mts";
import { createProfileRoutes } from "./routes/profiles.mts";
import { createReviewedActions } from "./reviewed-actions.mts";
import { createReviewRoutes, reviewTools } from "./routes/reviewed-actions.mts";
import { createPushRoutes } from "./routes/push.mts";
import { createReadAloudRoutes } from "./routes/read-aloud.mts";
import { createGatewayRooms } from "./routes/rooms.mts";
import { createRoutineProgressRoutes } from "./routes/routine-progress.mts";
import { createRoutineGateTestRoutes } from "./routes/routine-gate-test.mts";
import { createRoutineHandoffRoutes } from "./routes/routine-handoffs.mts";
import { createRoutineHandoffStore } from "./routine-handoffs.mts";
import type { HttpError } from "./routes/router.mts";
import { codingWorkPatch, createSettingsRoutes, createSettingsStore } from "./routes/settings.mts";
import { createSetupRoutes } from "./routes/setup.mts";
import { createT3ExtensionRoutes } from "./routes/t3-extensions.mts";
import { createTailscaleServiceRoutes } from "./routes/tailscale-service.mts";
import { createThemeRoutes } from "./routes/themes.mts";
import { createUpdateRoutes } from "./routes/updates.mts";
import { createUsageDashboardRoutes } from "./routes/usage-dashboard.mts";
import { createVaultRoutes } from "./routes/vault.mts";
import { createVoiceRoutes } from "./routes/voice.mts";
import { createBotMessageRoutes } from "./routes/bot-messages.mts";
import { createWebhookRoutes } from "./routes/webhooks.mts";
import { sandboxWarning } from "./sandbox.mts";
import { createGatewaySecretMasker, createServerRevealStore } from "./secret-mask.mts";
import { createSiteIcons } from "./site-icons.mts";
import { createT3Adapter } from "./t3-adapter.mts";
import { createSharedT3Streams } from "./t3-observations.mts";
import { createProviderAuthSessions, createT3ExtendedRpc } from "./t3-extended-rpc.mts";
import { proxyT3, upgradeT3 } from "./t3-proxy.mts";
import { findT3, readT3CliVersion } from "./t3-setup.mts";
import { createSharedT3Client, T3Client } from "./t3rpc.mts";
import { createThreadLinkResolver } from "./thread-link.mts";
import { createThreadMeta, createThreadPreviews } from "./thread-meta.mts";
import { withTimeout } from "./timeout.mts";
import { createUsageLimitsExtraTools } from "./usage-limits-mcp.mts";
import { createVault } from "./vault.mts";
import { startLogRotation } from "./log-rotate.mts";
import { handleMcpHttp, parseMcpAllowedIps } from "./vault-mcp.mts";
import { BROWSER_WS_PATH } from "../shared/browser-protocol.mts";
import { createBrowserBridge, createSelfPolicy, browserToolsAllowed } from "./browser-bridge.mts";
import { createBrowserTools } from "./browser-mcp.mts";
import { createBrowserBridgeRoutes } from "./routes/browser-bridge.mts";

const here = path.dirname(fileURLToPath(import.meta.url));
const resolveThreadLink = createThreadLinkResolver();
const dataRoot = process.env.THREEBOT_HOME ?? path.join(homedir(), ".threebot");
const cfg = {
  port: Number(process.env.PORT ?? 3780),
  host: process.env.HOST ?? "127.0.0.1",
  t3Url: (process.env.T3_URL ?? "http://127.0.0.1:3773").replace(/\/$/, ""),
  botsRoot: process.env.BOTS_ROOT ?? path.join(dataRoot, "bots"),
  staticDir: process.env.STATIC_DIR ?? path.join(here, "..", "web", "dist"),
  password: process.env.BOT_PASSWORD ?? "",
  vaultFile: process.env.VAULT_FILE ?? path.join(dataRoot, "vault.enc"),
  vaultKeyFile: process.env.VAULT_KEY_FILE ?? path.join(dataRoot, ".vault-key"),
  t3SecretsDir: process.env.T3_SECRETS_DIR ?? path.join(homedir(), ".t3", "userdata", "secrets", "files"),
  botMcpUrl: "",
};

function listenerFromParent() {
  if (!process.connected) process.exit(0);
  return new Promise<NetServer>((resolve, reject) => {
    const onMessage = (message: { type?: unknown } | null, handle: unknown) => {
      if (message?.type !== "threebot:listener") return;
      process.off("message", onMessage);
      process.off("disconnect", onGone);
      if (!handle) return reject(new Error("The default gateway sent no listener for this profile's port"));
      const listener = handle as NetServer;
      listener.on("connection", (socket) => socket.destroy());
      process.send?.({ type: "threebot:listener!" });
      resolve(listener);
    };
    const onGone = () => exitSafelyOnDisconnect();
    process.on("message", onMessage);
    process.once("disconnect", onGone);
    process.send!({ type: "threebot:listener?" });
  });
}

function exitSafelyOnDisconnect() {
  if (process.platform === "win32") {
    // Let libuv finish closing the IPC channel before exiting; forcing process.exit()
    // synchronously inside "disconnect" can abort the process on Windows. Keep the
    // short timer ref'd during top-level startup so Node doesn't drain with an
    // unsettled top-level await warning before process.exit(0) runs.
    process.exitCode = 0;
    setTimeout(() => process.exit(0), 100);
    return;
  }
  process.exit(0);
}

const anyPort = process.env.THREEBOT_LISTENER === "parent"
  ? await listenerFromParent()
  : cfg.port === 0 ? createNetServer() : undefined;
if (anyPort && !anyPort.listening) {
  await new Promise<void>((resolve, reject) => { anyPort.once("error", reject); anyPort.listen(0, cfg.host, resolve); });
}
if (anyPort) cfg.port = (anyPort.address() as AddressInfo).port;

const profileId = process.env.THREEBOT_PROFILE_ID ?? "personal";
const secondaryProfile = profileId !== "personal";
let disconnectedEarly = false;
let deferDisconnectExit = false;
let onProfileDisconnect: () => void = () => {
  disconnectedEarly = true;
  if (!deferDisconnectExit) exitSafelyOnDisconnect();
};
if (secondaryProfile) {
  if (!process.connected) process.exit(0);
  process.once("disconnect", () => onProfileDisconnect());
}
const profileRoot = secondaryProfile ? process.env.THREEBOT_PROFILE_ROOT! : dataRoot;
const profileRootPort = secondaryProfile ? Number(process.env.THREEBOT_PROFILE_ROOT_PORT) : cfg.port;
const checkProfileT3 = secondaryProfile
  ? createProfileT3Guard(cfg.t3Url, process.env.THREEBOT_PROFILE_ENVIRONMENT ?? "")
  : undefined;
// checkProfileT3 answers with a clear 409 or 503, but a check and the request after it are separate
// connections. So in a profile's gateway every connection to its T3 Code, for fetch and Node's WebSocket
// (the global dispatcher) and for the `ws` proxies (profileT3Agent), first proves on that same socket that
// it reaches this profile's environment; its token never goes to a server that took the address since.
const profileT3Agent = secondaryProfile
  ? createVerifiedT3Agent(cfg.t3Url, process.env.THREEBOT_PROFILE_ENVIRONMENT ?? "")
  : undefined;
const profileT3Dispatcher = secondaryProfile
  ? createVerifiedT3Dispatcher(cfg.t3Url, process.env.THREEBOT_PROFILE_ENVIRONMENT ?? "")
  : undefined;
if (profileT3Dispatcher) setGlobalDispatcher(profileT3Dispatcher);

const executorConfig = executorConfiguration();
cfg.botMcpUrl = (process.env.BOT_MCP_URL ?? `http://127.0.0.1:${cfg.port}/mcp/bot`).replace(/\/$/, "");
const tokenPath = process.env.T3_TOKEN_FILE
  ?? (existsSync(path.join(dataRoot, "t3-token")) ? path.join(dataRoot, "t3-token") : path.join(here, ".t3-token"));
const setupTokenFile = process.env.T3_TOKEN_FILE ?? path.join(dataRoot, "t3-token");
let localToken = secondaryProfile
  ? (process.env.T3_TOKEN ?? "").trim()
  : (process.env.T3_TOKEN ?? readIfExists(tokenPath) ?? "").trim();
if (secondaryProfile && !localToken) {
  // Validate the profile's URL and environmentId against profiles.json under the store lock and read its
  // matching token atomically, so a concurrent URL+token edit never starts a child with mismatched credentials.
  // Defer disconnect exit until the lock's finally releases the marker and closes SQLite cleanly.
  deferDisconnectExit = true;
  let startupToken: string | null;
  try {
    startupToken = await readProfileStartupToken(
      profileRoot,
      profileRootPort,
      profileId,
      cfg.t3Url,
      process.env.THREEBOT_PROFILE_ENVIRONMENT ?? "",
    );
  } finally {
    deferDisconnectExit = false;
  }
  if (disconnectedEarly || startupToken === null) {
    anyPort?.close();
    profileT3Agent?.destroy();
    void profileT3Dispatcher?.destroy().catch(() => {});
    if (disconnectedEarly) {
      exitSafelyOnDisconnect();
      await new Promise<never>(() => {});
    }
    process.exit(0);
  }
  localToken = startupToken;
}

const appDir = path.join(cfg.botsRoot, ".botapp");
const routeFiles = [process.env.T3_ENVIRONMENTS_FILE, pairedRoutesFile(appDir)].filter((file): file is string => Boolean(file));
async function configuredRoutes() {
  const sources = await Promise.all(routeFiles.map((file) => readRoutes(file).catch(() => ({}))));
  return sources.reduceRight<Awaited<ReturnType<typeof readRoutes>>>((routes, source) => Object.assign(routes, source), {});
}
const remoteOnly = process.env.THREEBOT_REMOTE_ONLY === "1" || (!localToken && Object.keys(await configuredRoutes()).length > 0);
if (!localToken && !remoteOnly && secondaryProfile) {
  console.error("No T3 token: set T3_TOKEN or T3_TOKEN_FILE");
  process.exit(1);
}
await fs.mkdir(appDir, { recursive: true });

function requireLocalT3() {
  if (remoteOnly) throw Object.assign(new Error("Local T3 is disabled in remote-only mode."), { status: 503 });
  if (!localToken) throw Object.assign(new Error("T3 Code isn't connected yet. Complete setup in Threebot or run `threebot up`."), { status: 503, code: "t3_setup_required" });
}

let localIdentity: { id: string | null; at: number } | null = null;
const localDescriptor = async () => {
  if (remoteOnly) return null;
  if (checkProfileT3) return checkProfileT3();
  const response = await fetch(cfg.t3Url + "/.well-known/t3/environment", { signal: AbortSignal.timeout(5000) });
  return response.ok ? response.json() : null;
};
async function localEnvironmentId() {
  if (localIdentity && Date.now() - localIdentity.at < 60_000) return localIdentity.id;
  const descriptor = await localDescriptor().catch(() => null);
  const id = typeof descriptor?.environmentId === "string" ? descriptor.environmentId : null;
  if (id) localIdentity = { id, at: Date.now() };
  // Project settings writes for this machine queue together whichever of its names they use.
  aliasLocalEnvironment(id);
  return id;
}

const connectLocalT3 = createSharedT3Client(() => new T3Client({
  baseUrl: cfg.t3Url, token: localToken, clientLabel: "bot-gateway-vault", beforeRequest: checkProfileT3, timeoutMs: 15_000,
}));
async function t3rpc() { requireLocalT3(); return connectLocalT3(); }
const projectsClient = new T3Client({ baseUrl: cfg.t3Url, token: localToken, beforeRequest: checkProfileT3 });
const localTarget = { baseUrl: cfg.t3Url, get token() { return localToken; }, ...(profileT3Agent ? { agent: profileT3Agent } : {}) };
const environmentRouter = createEnvironmentRouter({ local: localTarget, localId: localEnvironmentId, file: routeFiles });
async function resolveEnvironment(environmentId: string | null | undefined) {
  if (!environmentId || environmentId === localIdentity?.id) {
    requireLocalT3();
    if (checkProfileT3) await checkProfileT3();
  }
  return environmentRouter(environmentId);
}
const t3Adapter = createT3Adapter({ connect: t3rpc, descriptor: localDescriptor });
async function t3Http(reqPath: string, init: RequestInit = {}): Promise<Response> {
  requireLocalT3();
  if (!reqPath.startsWith("/") || reqPath.startsWith("//")) {
    throw Object.assign(new Error("Invalid T3 HTTP path"), { status: 400 });
  }
  if (checkProfileT3) await checkProfileT3();
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${localToken}`);
  return fetch(cfg.t3Url + reqPath, {
    ...init,
    redirect: "error",
    signal: init.signal ?? AbortSignal.timeout(30_000),
    headers,
  });
}
const t3Ext = createT3ExtendedRpc({
  call: (tag, payload, timeoutMs) => t3Adapter.call(tag, payload, timeoutMs),
  stream: (tag, payload, onItem) => t3Adapter.stream(tag, payload, onItem),
  http: t3Http,
  descriptor: async () => {
    const desc = await localDescriptor().catch(() => null);
    return desc && typeof desc === "object" && "capabilities" in desc && desc.capabilities && typeof desc.capabilities === "object"
      ? (desc.capabilities as Record<string, unknown>)
      : null;
  },
});
const providerAuth = createProviderAuthSessions({ rpc: t3Ext });
const environmentPool = createEnvironmentPool({ localConnect: t3rpc, localDescriptor, localId: localEnvironmentId, resolveEnvironment });
const localStreams = createSharedT3Streams({ connect: t3rpc });

const appUrl = (process.env.APP_URL ?? "").replace(/\/$/, "");
const version = currentVersion();
const selfUpdating = installedRuntime() && process.env.THREEBOT_SERVICE === "1";

// ---------- auth, sync, vault, secret masking & persistence ----------
const auth = await createGatewayAuth({
  appDir, dataRoot, localPort: cfg.port, envPassword: cfg.password, appUrl, secondaryProfile,
  onSessionRotated: () => { void secretMasker?.refresh().catch(() => {}); },
});

const botMcpTokenPath = path.join(path.dirname(cfg.vaultKeyFile), ".bot-mcp-token");
let botMcpToken = (process.env.BOT_MCP_TOKEN ?? readIfExists(botMcpTokenPath) ?? "").trim();
if (!botMcpToken) {
  botMcpToken = randomBytes(32).toString("hex");
  await fs.mkdir(path.dirname(botMcpTokenPath), { recursive: true });
  await fs.writeFile(botMcpTokenPath, botMcpToken + "\n", { mode: 0o600 });
}
const mcpTokenBroker = createMcpTokenBroker();

const events = createEventStream();
const db = createDatabase(path.join(appDir, "threebot.db"));
db.migrateFromJson(appDir);
const recordAudit = (entry: AuditInput) => {
  try { db.recordAudit(entry); } catch (error) { console.error("audit log", (error as Error).message); }
};
const sandboxIgnored = sandboxWarning();
if (sandboxIgnored) console.warn(sandboxIgnored);
const projectsFile = path.join(appDir, "projects.json");

let lastKnownLocalEnvId: string | null = null;
const { nodeSync, syncAfter } = createGatewayNodeSync({
  botsRoot: cfg.botsRoot, appDir, vaultFile: cfg.vaultFile, vaultKeyFile: cfg.vaultKeyFile, sessionSecretFile: auth.secretPath,
  localEnvironmentId: remoteOnly ? undefined : async () => {
    const id = await localEnvironmentId().catch(() => null);
    if (id && id !== "local") lastKnownLocalEnvId = id;
    return id ?? lastKnownLocalEnvId;
  },
  configuredRoutes,
  onJoined: async () => { await auth.reloadSessionSecret(); await vault.reload(); void secretMasker?.refresh().catch(() => {}); },
  beforeManifest: () => Promise.all([rooms.flushSnapshot(), projects.flushSnapshot()]),
  applyFile: async (rel, write) => {
    if (rel === ".botapp/projects.json") return projects.reload(write);
    if (rel === ".botapp/rooms.json") { const applied = await rooms.reload(write); if (applied) events.emit("rooms"); return applied; }
    if (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) {
      return botWorkspace.mainBots.applyExternal(write);
    }
    // A canonical or shared skill file lands under the lock a projection takes, so a sync on this machine never
    // reads it half written. Projection runs in `onApplied` once node-sync's file lock is released and the whole
    // sync batch (including `main-bot.json` and `bot.json`) has settled, so mid-sync `reconcile()` never races.
    const isSharedSkill = rel.startsWith(".botapp/skills/");
    const skillSlug = rel.includes("/.bot/skills/") ? rel.split("/")[0] : null;
    const applied = isSharedSkill
      ? await withFileLock(sharedSkillsLock(appDir), write)
      : skillSlug
        ? await withFileLock(skillsLock(path.join(cfg.botsRoot, skillSlug)), write)
        : await write();
    if (!applied) return false;
    if (rel === "vault.enc") { await vault.reload().catch(() => {}); void secretMasker?.refresh().catch(() => {}); }
    return true;
  },
  // Runs after node-sync has released its file lock and (for syncWithPeer) after the full pull batch has landed.
  // Uses `rosterBots()` (read-only load without mutating `reconcile()`) so individual `PUT /api/cluster/file`
  // deliveries of `bot.json` + `main-bot.json` cannot prematurely unhide a demoted main bot between requests.
  onApplied: async (paths) => {
    const botMetaChanged = paths.some((rel) => rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json"));
    if (botMetaChanged) botWorkspace.mainBots.invalidate();
    const shouldEmitBots = botMetaChanged || paths.some((rel) =>
      rel.endsWith("/AGENTS.md")
      || rel.includes("/memory/")
      || rel.includes("/.bot/avatar-images/"),
    );
    if (shouldEmitBots) events.emit("bots", { action: "synced" });
    const sharedSlugs = new Set(paths.flatMap((rel) => rel.startsWith(".botapp/skills/") ? [rel.slice(".botapp/skills/".length).split("/")[0]] : []));
    const botSlugs = new Set(paths.flatMap((rel) => (rel.endsWith("/.bot/bot.json") || rel.includes("/.bot/skills/")) ? [rel.split("/")[0]] : []));
    const agentsSlugs = new Set(paths.flatMap((rel) => (rel.endsWith("/AGENTS.md") || rel.endsWith("/.bot/bot.json")) ? [rel.split("/")[0]] : []));
    if (sharedSlugs.size === 0 && botSlugs.size === 0 && agentsSlugs.size === 0) return;
    const bots = await botWorkspace.rosterBots().catch(() => []);
    if (agentsSlugs.size > 0) {
      const settings = await settingsStore.settingsOrDefaults().catch(() => null);
      if (settings) {
        for (const bot of bots) {
          if (!agentsSlugs.has(bot.slug)) continue;
          await botWorkspace.writeAgentsMd(bot, settings).catch((error) => console.error(`agents: refreshing ${bot.slug}'s synced AGENTS.md failed`, error));
        }
      }
    }
    if (sharedSlugs.size === 0 && botSlugs.size === 0) return;
    for (const bot of bots) {
      const usesChangedShared = sharedSlugs.size > 0 && sanitizeSharedSkills(bot.sharedSkills).some((slug) => sharedSlugs.has(slug));
      if (!usesChangedShared && !botSlugs.has(bot.slug)) continue;
      await projectBotSkills(bot).catch((error) => console.error(`skills: projecting ${bot.slug}'s synced skills failed`, error));
    }
  },
});
// Eagerly persist local T3 environmentId into cluster.json at startup so subsequent T3 outages still know `selfId`.
if (!remoteOnly) void nodeSync.selfEnvironmentId().catch(() => {});

const vaultStore = createVault({ file: cfg.vaultFile, keyFile: cfg.vaultKeyFile });
const wrapVaultWrite = <Args extends unknown[], Result>(fn: (...args: Args) => Promise<Result>) =>
  syncAfter(async (...args: Args) => { const result = await fn(...args); void secretMasker?.refresh().catch(() => {}); return result; });
const vault = {
  ...vaultStore,
  create: wrapVaultWrite(vaultStore.create), update: wrapVaultWrite(vaultStore.update),
  remove: wrapVaultWrite(vaultStore.remove), importItems: wrapVaultWrite(vaultStore.importItems), saveLogin: wrapVaultWrite(vaultStore.saveLogin),
  generateLogin: wrapVaultWrite(vaultStore.generateLogin), commitPull: wrapVaultWrite(vaultStore.commitPull),
  setApple: syncAfter(vaultStore.setApple), clearApple: syncAfter(vaultStore.clearApple),
};

const revealStore = createServerRevealStore();
const secretMasker = createGatewaySecretMasker({
  vault,
  tokenFiles: [auth.secretPath, botMcpTokenPath, setupTokenFile, process.env.EXECUTOR_TOKEN_FILE],
  extraSecrets: [botMcpToken, cfg.password, localToken],
  revealStore,
});
void secretMasker.refresh().catch(() => {});

const settingsStore = createSettingsStore({
  appDir, projectsFile, defaultUpdateChannel: channelFor(version), executorConfigured: Boolean(executorConfig.profile), secondaryProfile,
});
await settingsStore.initStartupSettings();

const projects = createProjects({ file: projectsFile, db, onChange: nodeSync.scheduleSync });
const rooms = createRooms({ file: path.join(appDir, "rooms.json"), onChange: () => { events.emit("rooms"); nodeSync.scheduleSync(); }, db });
const siteIcons = createSiteIcons({ dir: path.join(appDir, "site-icons") });
const threadMeta = createThreadMeta({ file: path.join(appDir, "thread-meta.json") });
const routinePrefs = createRoutinePrefs({ file: path.join(appDir, "routine-alerts.json") });
// Fallback chains T3 Code doesn't store yet, and the record of every failover (see model-failover.mts).
const routineFallbacks = createRoutineFallbacks({ file: path.join(appDir, "routine-fallbacks.json") });
const failoverStore = createFailoverStore({ file: path.join(appDir, "model-failover.json") });
// Native iPhone push is on only when all four APNS_* variables are set and the key loads.
const apnsConfig = apnsConfigFromEnv();
const apnsClient = apnsConfig ? createApnsClient(apnsConfig) : null;
if (apnsConfig) console.log(`apns: sending to the iPhone app ${apnsConfig.bundleId}`);
const pushStore = createPushStore({
  file: path.join(appDir, "push.json"), maskText: secretMasker.maskText, locale: () => settingsStore.resolveLocale(),
  apns: apnsConfig && apnsClient ? { bundleId: apnsConfig.bundleId, send: apnsClient.send } : null,
});

// ---------- executor, bot workspaces, environments & cluster ----------
async function executorLabOn(): Promise<boolean> {
  try { return (await settingsStore.getSettings()).beta.executor; } catch { return true; }
}
const executorRoutes = createExecutorRoutes({ executorConfig, executorLabOn, send, readBody });

const fileSnapshots = createFileSnapshots({
  root: path.join(appDir, "file-snapshots"),
  workspaces: async () => (await botWorkspace.listBots()).map((bot) => bot.workspaceRoot),
  log: (message, error) => console.error(message, error ?? ""),
});

const existingAdoptedDirs = (await readAdopted(cfg.botsRoot).catch(() => [])).map((entry) => entry.path);
const openTasksDir = resolveOpenTasksDir(cfg.botsRoot, cfg.vaultKeyFile, dataRoot, existingAdoptedDirs);
// Routine Bot handoffs (routine-handoffs.mts) live inside the same gateway-owned folder, outside every Bot's.
const routineHandoffs = createRoutineHandoffStore({
  dir: path.join(openTasksDir, "routine-handoffs"), log: (line) => console.log(line), onChange: () => events.emit("routine-handoffs"),
});

// ---------- My Browser (Labs) ----------
// Before the Bot workspace, which asks it who has the tools; what it needs from later on it reads when used.
async function browserLabOn(): Promise<boolean> {
  try { return (await settingsStore.getSettings()).beta.myBrowser; } catch { return false; }
}
const otherProfiles = () => {
  try { return readProfiles(profileRoot, profileRootPort); } catch { return []; }
};
const browserBridge = createBrowserBridge({
  file: path.join(appDir, "browser-devices.json"), labOn: browserLabOn, recordAudit,
  onChange: () => events.emit("browser", { action: "changed" }),
  self: createSelfPolicy({
    urls: () => [appUrl, cfg.t3Url, ...auth.originPolicy.allowed, ...otherProfiles().map((profile) => profile.t3Url)],
    ports: () => {
      const address = server.address();
      const t3Ports = [cfg.t3Url, ...otherProfiles().map((profile) => profile.t3Url)].map((url) => Number(URL.parse(url)?.port));
      return [...t3Ports, cfg.port, typeof address === "object" && address ? address.port : 0, auth.exposure.tailnetPort,
        profileRootPort, ...otherProfiles().map((profile) => profile.port), 3773];
    },
    remote: async () => {
      const { tailscale, tunnel } = await auth.remoteAccess.status();
      return {
        urls: [tailscale.url, tailscale.service.url, tunnel.url].filter((url): url is string => Boolean(url)),
        names: tailscale.dnsName ? [tailscale.dnsName] : [],
      };
    },
  }),
});
let provisioner: ReturnType<typeof startProvisioner> | null = null;
const botWorkspace = createBotWorkspace({
  here, dataRoot, botsRoot: cfg.botsRoot, appDir, port: cfg.port, botMcpUrl: cfg.botMcpUrl, botMcpToken,
  vaultKeyFile: cfg.vaultKeyFile, openTasksDir, forgetRoutineHandoffs: routineHandoffs.forgetBot, db, events, executorConfig, executorLabOn, environmentPool, projectsClient,
  browserAllowed: (slug) => browserToolsAllowed(
    () => settingsStore.getSettings(),
    () => browserBridge.botAllowed({ slug, instance: botWorkspace.openTasksInstanceId(slug) }),
  ),
  onBrowserTools: () => events.emit("browser", { action: "changed" }),
  fileSnapshots, mcpTokenBroker, requireLocalT3, localEnvironmentId,
  shellThreads: (omitIdleSubagents, environmentId) => botEnvs.shellThreads(omitIdleSubagents, environmentId, { fresh: true }),
  listMachines: (opts) => cluster.machines.list(opts),
  getSettings: settingsStore.getSettings, settingsOrDefaults: settingsStore.settingsOrDefaults,
  scheduleSync: nodeSync.scheduleSync, recordAudit, runProvisionerNow: () => provisioner?.runNow(),
});

const botEnvs = createBotEnvironments({
  pool: environmentPool, listBots: botWorkspace.listBots, rooms, localEnvironmentId, remoteOnly,
  settleEnabled: async () => (await settingsStore.settingsOrDefaults()).beta.settleBotThreads,
  localStreams,
});

const environmentForThread = (threadId: string) => botEnvs.environmentForRoomPayload({ threadId });
const { listServerTabs, typeIntoTab, threadLineage } = createPreviewBroker({ environmentForThread, environmentPool, resolveEnvironment });

const cluster = createGatewayCluster({
  appDir, t3Url: cfg.t3Url, port: cfg.port, version, appUrl, landingOnly: auth.exposure.landingOnly, secondaryProfile, remoteOnly,
  getLocalToken: () => localToken, requireLocalT3, checkProfileT3, localDescriptor, localEnvironmentId,
  t3Adapter, environmentPool, tailscalePeers: () => (secondaryProfile ? Promise.resolve([]) : auth.tailscale.peers()),
  configuredRoutes, getBot: botWorkspace.getBot, listBots: botWorkspace.listBots, saveBot: botWorkspace.saveBot,
  botWorkOn: botEnvs.botWorkOn, environmentForThread, remoteAccessStatus: () => auth.remoteAccess.status(),
  settingsOrDefaults: settingsStore.settingsOrDefaults, nodeSync, events, recordAudit,
});

// ---------- monitors, updates, MCP services & routes ----------
const devServers = createDevServerScanner(botWorkspace.listBots);
const updateRoutes = createUpdateRoutes({
  appDir, dataRoot, version, selfUpdating, secondaryProfile,
  getUpdateChannel: settingsStore.getUpdateChannel, setUpdateChannel: settingsStore.setUpdateChannel,
  busyThreads: async () => busyBotThreads(await botEnvs.shellThreads(true, "local", { fresh: true }), await botWorkspace.listBots()),
  send, readBody, requireJson,
});
const monitors = createGatewayMonitors({
  appDir, version, remoteOnly, hasLocalToken: () => Boolean(localToken), t3rpc, environmentPool, botWorkspace,
  rooms, settingsStore, botsByEnvironment: botEnvs.botsByEnvironment, shellThreads: botEnvs.shellThreads,
  usageRoutines: botEnvs.usageRoutines, autoUpdateStatus: () => updateRoutes.autoUpdate.status(),
  t3VersionFallbacks: [
    async () => (await localDescriptor().catch(() => null))?.serverVersion,
    async () => { const bin = remoteOnly ? null : findT3(); return bin ? readT3CliVersion(bin) : null; },
  ],
});
monitors.startTimers();

const threadPreviews = createThreadPreviews({
  projection: botEnvs.previewProjection,
  localEnvironmentId,
  nameFor: async () => {
    // By machine and thread: a bare thread id names a Bot only on the machine it runs on (#555). The id
    // this machine last confirmed stands in while a probe fails.
    const local = (await localEnvironmentId().catch(() => null)) ?? localIdentity?.id ?? null;
    const machine = (env: string | null | undefined) => !env || env === "local" || env === local ? "local" : env;
    const names = new Map((await botWorkspace.listBots()).map((bot) => [`${machine(bot.activeEnvironmentId ?? bot.environmentId)}\n${bot.mainThreadId}`, bot.name]));
    return (threadId, environmentId) => names.get(`${machine(environmentId)}\n${threadId}`) ?? null;
  },
});

const feedbackService = createFeedbackService({
  db,
  getMode: async () => (await settingsStore.settingsOrDefaults()).githubFeedback,
  async setMode(mode) {
    await withFileLock(settingsStore.settingsPath, async () => {
      const current = await settingsStore.getSettings();
      if (current.githubFeedback === mode) return;
      await writeJson(settingsStore.settingsPath, { ...current, githubFeedback: mode });
      if (mode === "off") db.dismissAllPendingFeedback();
      await botWorkspace.refreshAllAgentsMd();
    });
    events.emit("feedback", { action: "mode", mode });
  },
  version,
  getChannel: settingsStore.getUpdateChannel,
  // Offline: the manifest bundled with this release (or built from a development checkout's git history).
  shippedIssues: createShippedIssuesSource({ serverDir: here, version, log: (line) => console.log(line) }),
  // The updater's answer (cached unless a check is due), for "Includes your report #N" in Settings → Updates;
  // the feedback service waits on it for at most 1.5s.
  getUpdateStatus: () => updateRoutes.checkUpdates(),
  onChange: (event) => events.emit("feedback", event),
  recordAudit,
});
// Notice reports whose fix shipped in this version as soon as the gateway starts (no GitHub call).
setTimeout(() => void feedbackService.reconcileShipped(), 5_000).unref();
const feedbackTools = createFeedbackTools({ service: feedbackService, log: (line) => console.log(line) });
const feedbackRoutes = createFeedbackRoutes({ service: feedbackService, send, readBody, requireJson });
const actions = createReviewedActions({
  db, pool: environmentPool, listBots: botWorkspace.listBots,
  changed: (action) => { events.emit("drafts", action.source); pushNotifier.draft(action); },
});
const reviewRoutes = createReviewRoutes({ actions, send, readBody, requireJson });

// Provider limits, read by the Usage dashboard and the Bots' usage_limits tool.
// One quiet line per ten minutes: a broken hub must not fill the log on every read.
let hubSourceNoteAt = 0;
const noteHubSourceFailure = () => {
  if (Date.now() - hubSourceNoteAt < 10 * 60_000) return;
  hubSourceNoteAt = Date.now();
  console.log(HUB_SOURCE_FAILED_NOTE);
};
// New T3 versions expose live windows separately. Config also carries provider
// metadata and is the source of limits on versions without that RPC.
const readProviderUsageLimits = async () => remoteOnly || !localToken ? null : t3Ext.usageLimits();
// OpenCode Go's allowance comes from the local OpenCode server, cached; null when it can't answer.
const readOpencodeLimits = createOpencodeLimitsReader();
// Config plus T3's own hub account limits (read from the opt-in config stream, never polled here)
// and OpenCode Go's allowance (its own server, cached and bounded, never allowed to fail either reader).
const readProviderConfig = async () => {
  if (remoteOnly || !localToken) return null;
  const client = await withTimeout(t3rpc(), 5_000, "T3 timed out");
  // In parallel and bounded: the OpenCode read must never eat the caller's timeout for the config.
  const [config, opencodeRow] = await Promise.all([
    readConfigWithHubLimits(client, { onSourceFailed: noteHubSourceFailure }),
    readOpencodeLimits().catch(() => null),
  ]);
  return mergeOpencodeLimits(config, opencodeRow);
};
const usageTimeZone = async () => (await settingsStore.settingsOrDefaults()).timezone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
const usageLimitsTools = createUsageLimitsExtraTools({
  readProviderUsageLimits, readProviderConfig, maskText: secretMasker.maskText, getTimeZone: usageTimeZone, log: (line) => console.log(line),
});

const { docsRegistry, botTools, executorProxyRoutes } = createGatewayMcpServices({
  appDir, openTasksDir, routineHandoffs, environmentPool, localEnvironmentId,
  listRoutines: () => botEnvs.usageRoutines("local", { timeoutMs: 5_000 }),
  routineRecords: () => routinePrefs.all(),
  knownSecret: (text) => secretMasker.maskText(text) !== text,
  appUrl, version, t3SecretsDir: cfg.t3SecretsDir, vaultKeyFile: cfg.vaultKeyFile, vault, projects,
  settingsStore, botWorkspace, executorConfig, mcpTokenBroker, listServerTabs, typeIntoTab, threadLineage, feedbackTools, draftTools: reviewTools(actions), usageLimitsTools, recordAudit,
});

const iosStatusBarStyle = async () => normalizeIosStatusBarStyle((await settingsStore.settingsOrDefaults()).iosStatusBarStyle);
// The build of the version this one replaced, kept by the updater, for pages still on its shell.
const previousStaticDir = process.env.PREVIOUS_STATIC_DIR ?? path.join(dataRoot, "runtime", "previous", "web", "dist");
const serveStatic = createStaticServer(cfg.staticDir, {
  indexHtml: async (html) => iosStatusBarHtml(html, await iosStatusBarStyle()),
  serviceWorker: async (source) => iosStatusBarWorker(source, await iosStatusBarStyle()),
}, previousStaticDir);
const checkOrigin = (req: http.IncomingMessage) => sameOriginRequest(req, auth.originPolicy);
const launchDefaults = async () => {
  const settings = await settingsStore.settingsOrDefaults();
  return { runtimeMode: settings.autoReview === false ? "full-access" : "auto", model: settings.defaultModel ?? undefined };
};

const authRoutes = createAuthRoutes({
  cookieName: auth.cookieName, makeSession: auth.makeSession, sign: auth.sign,
  passwordRequired: auth.passwordRequired, passwordMatches: auth.passwordMatches,
  authed: auth.authed, canLogin: auth.canLogin, onTailnet: auth.isOnTailnet,
  hasAccess: auth.hasAccess, readBody, send, isHttps,
  limiter: auth.loginLimiter, getLocale: settingsStore.resolveLocale,
});
const webhookRoutes = createWebhookRoutes({
  webhookSecret: process.env.THREEBOT_WEBHOOK_SECRET || undefined,
  webhookSecrets: process.env.THREEBOT_WEBHOOK_SECRETS,
  db, getBot: botWorkspace.getBot, dispatch: environmentPool.dispatch,
  webhookToken: process.env.THREEBOT_WEBHOOK_TOKEN?.trim() || undefined,
  webhookTokens: process.env.THREEBOT_WEBHOOK_TOKENS,
  authed: auth.authed, runRoutine: (id) => t3Adapter.call("scheduledTasks.runNow", { id }), recordAudit, send,
});
const botMessageRoutes = createBotMessageRoutes({
  db, getBot: botWorkspace.getBot, environmentPool, launchDefaults,
  tokens: process.env.THREEBOT_BOT_API_TOKENS, token: process.env.THREEBOT_BOT_API_TOKEN,
  authed: auth.authed, recordAudit, send,
});
const clusterPeerRoutes = createClusterPeerRoutes({
  nodeSync, recordAudit,
  selfLabel: async () => { const d = await localDescriptor().catch(() => null); return { id: d?.environmentId ?? "local", label: d?.label ?? "Threebot" }; },
  send, readBody, requireJson,
});
const machineRoutes = createMachineRoutes({
  machines: cluster.machines, machineFor: cluster.machineFor, readLinkedThread: cluster.readLinkedThread,
  streamLinkedThread: async (environmentId, threadId, onItem) => {
    const caps = await t3Adapter.capabilities().catch(() => null);
    return caps?.linkThreadStream ? t3Adapter.subscribeLinkedThread({ environmentId, threadId, acceptCompactTurnItems: true }, onItem) : null;
  },
  t3McpCall: (tool, args) => cluster.t3Mcp.call(tool, args), resolveEnvironment, resolveThreadLink,
  handoff: cluster.handoffService, failoverBot: cluster.handleFailoverBot, snapshotBot: cluster.captureBotSnapshot,
  nodeSync, selfNodeInfo: cluster.selfNodeInfo, recordAudit, events, send, readBody, requireJson,
});
const tailscaleServiceRoutes = createTailscaleServiceRoutes({
  access: auth.remoteAccess, status: auth.accessStatus, send, readBody,
  blocked: () => (secondaryProfile ? "Remote access is only available for the Personal profile" : null),
});
const mcpServers = createMcpServers({
  rpc: async (tag, payload) => withTimeout((await withTimeout(t3rpc(), 10_000, "T3 timed out")).call(tag, payload), 15_000, "T3 timed out"),
  envRpc: (environmentId, tag, payload) => environmentPool.call(environmentId, tag, payload, 15_000),
  mcpTool: (tool, args) => cluster.t3Mcp.call(tool, args),
  directMachines: async () => (await cluster.machines.list()).machines,
  resolveIcons: createMcpIcons({ siteIcons }),
});
const mcpRoutes = createMcpRoutes({
  mcp: mcpServers,
  events, send, readBody, requireJson,
});
const profileRoutes = createProfileRoutes({
  profileId, secondaryProfile,
  profileEnvironmentId: secondaryProfile ? (process.env.THREEBOT_PROFILE_ENVIRONMENT ?? "") : undefined,
  profileRoot, profileRootPort, dataRoot, port: cfg.port, t3Url: cfg.t3Url,
  t3SecretsDir: cfg.t3SecretsDir, staticDir: cfg.staticDir, getLocalToken: () => localToken,
  getTailnetPort: () => auth.exposure.tailnetPort, profilesOn: settingsStore.profilesOn,
  profilesEnabled: async () => (await settingsStore.settingsOrDefaults()).beta.profiles,
  allowedOrigins: auth.originPolicy.allowed, send, readBody, requireJson,
});
const voiceRoutes = createVoiceRoutes({
  vaultKeyFile: cfg.vaultKeyFile, authed: auth.authed, checkOrigin, send, readBody, readRaw, requireJson,
});
const readAloudRoutes = createReadAloudRoutes({
  synthesize: t3Ext.synthesize,
  supported: () => t3Ext.cache.get("readAloud") !== "unsupported",
  send, readBody, requireJson,
});
const t3ExtensionRoutes = createT3ExtensionRoutes({
  rpc: t3Ext,
  auth: providerAuth,
  send, readBody, requireJson,
  providers: async () => {
    const config = await t3Adapter.call<{ providers?: Array<{ instanceId?: unknown; driver?: unknown }> }>("server.getConfig", {}, 5_000).catch(() => null);
    if (!Array.isArray(config?.providers)) return [];
    return config.providers.flatMap((provider) =>
      typeof provider?.instanceId === "string" && provider.instanceId
        ? [{ instanceId: provider.instanceId, ...(typeof provider.driver === "string" ? { driver: provider.driver } : {}) }]
        : [],
    );
  },
});
const importRoutes = createImportRoutes({
  rpc: t3Ext,
  mcpNames: async () => {
    const listed = await mcpServers.list().catch(() => null);
    return listed?.servers ? Object.keys(listed.servers) : [];
  },
  saveMcp: async (name, input) => {
    const result = await mcpServers.save(name, input);
    events.emit("mcp", { action: "changed", scope: "environment" });
    return result;
  },
  adoptSession: async ({ threadId, title, agent }) => {
    const proj = await t3Adapter.getThreadProjection(threadId).catch(() => null);
    const projectId = typeof proj?.thread?.projectId === "string" && proj.thread.projectId ? proj.thread.projectId : null;
    const botName = title.trim().slice(0, 60) || "Imported session";
    const label = `Imported from ${agentLabel(agent)}`;
    if (projectId) {
      try {
        const adopted = await botWorkspace.adoptProject({ projectId, threadId, name: botName, label });
        if ("slug" in adopted && typeof adopted.slug === "string") {
          events.emit("bots", { action: "adopted", slug: adopted.slug });
          return { slug: adopted.slug };
        }
      } catch {
        // Fall back to a dedicated Bot folder if the project is already a Bot, unavailable on disk, or in a worktree.
      }
    }
    const created = await botWorkspace.withBotCreateLock(() =>
      botWorkspace.createBotUnlocked(
        { name: botName, label },
        async (bot) => {
          await botWorkspace.saveBot(bot.slug, { mainThreadId: threadId });
        },
      ),
    );
    events.emit("bots", { action: "created", slug: created.slug });
    return { slug: created.slug };
  },
  workspace: {
    createBot: async ({ name, instructions, color, source }) => {
      const trimmed = sanitizeInstructions(instructions).trim();
      const validColor = isAvatarColor(color) ? color : undefined;
      const label = source === "openclaw" ? "Imported from OpenClaw" : "Imported from Hermes";
      const inlineInstructions = trimmed && trimmed.length <= INSTRUCTION_LIMITS.customChars ? trimmed : "";
      let created;
      if (inlineInstructions) {
        try {
          created = await botWorkspace.createBot({ name, label, ...(validColor ? { color: validColor } : {}), instructions: inlineInstructions });
        } catch (error) {
          if ((error as HttpError)?.status !== 400) throw error;
          created = await botWorkspace.createBot({ name, label, ...(validColor ? { color: validColor } : {}) });
          await writeInside(created.dataDir, "memory/notes/imported-instructions.md", `${trimmed}\n`);
        }
      } else {
        created = await botWorkspace.createBot({ name, label, ...(validColor ? { color: validColor } : {}) });
        if (trimmed) {
          await writeInside(created.dataDir, "memory/notes/imported-instructions.md", `${trimmed}\n`);
        }
      }
      events.emit("bots", { action: "created", slug: created.slug });
      nodeSync.scheduleSync();
      return { slug: created.slug };
    },
    writeMemory: async (slug, file) => {
      const bot = await botWorkspace.getBot(slug);
      if (!bot) throw Object.assign(new Error("Bot not found"), { status: 404 });
      const safeName = safeFileName(file.name, ".md");
      const isMain = safeName.toLowerCase() === "memory.md";
      const noteFile = safeName.replace(/\.md$/i, "").replace(/\./g, "-") + ".md";
      await writeInside(bot.dataDir, isMain ? "memory/MEMORY.md" : `memory/notes/${noteFile}`, file.text);
      if (isMain) {
        await botWorkspace.writeAgentsMd(bot, await settingsStore.settingsOrDefaults()).catch(() => {});
      }
      nodeSync.scheduleSync();
    },
    writeSkill: async (slug, skill) => {
      const bot = await botWorkspace.getBot(slug);
      if (!bot) throw Object.assign(new Error("Bot not found"), { status: 404 });
      const safeName = safeFileName(skill.name, "");
      const files = skill.files ?? [];
      // Checked before anything touches the disk: a folder the sync would refuse leaves a skill no harness reads.
      validateSkillFiles(files, Buffer.byteLength(skill.text));
      // The canonical folder, projected into every harness's own (Claude included); a name that can't be a
      // canonical slug keeps the old place, where Codex, Pi and Antigravity still read it. A half-written skill
      // is rolled back by the writer, so the Bot either keeps the whole folder or none of it.
      const canonical = safeName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63);
      await writeCanonicalSkill({
        workspaceRoot: bot.workspaceRoot,
        parent: isSkillSlug(canonical) ? ".bot/skills" : ".agents/skills",
        name: isSkillSlug(canonical) ? canonical : safeName,
        text: skill.text,
        files,
      });
      nodeSync.scheduleSync();
    },
    afterBotImported: async (slug) => {
      const bot = await botWorkspace.getBot(slug);
      if (!bot) return;
      // Once per Bot, outside the skills lock: one projection of its whole folder instead of one per skill.
      await projectBotSkills(bot);
      nodeSync.scheduleSync();
    },
  },
  send, readBody, requireJson,
});
const usageDashboardRoutes = createUsageDashboardRoutes({
  readUsageRows: (opts) => monitors.usagePass.rows(opts),
  refreshUsage: () => monitors.usagePass.refresh(),
  getLastUsagePassAt: () => monitors.usagePass.lastPassAt,
  listBots: () => botWorkspace.mainBots.list(),
  readProviderUsageLimits, readProviderConfig,
  readUsageSummary: async (params) => {
    if (remoteOnly || !localToken) return null;
    const client = await withTimeout(t3rpc(), 5_000, "T3 timed out");
    return withTimeout(client.call("server.getUsageSummary", params, 5_000), 5_000, "T3 timed out") as Promise<{ buckets?: unknown } | null>;
  },
  getTimeZone: usageTimeZone,
  send,
});
const projectRoutes = createProjectRoutes({
  projects, send, readBody, requireJson, enabled: settingsStore.projectsOn, log: (line) => console.log(line), checkOrigin,
});
const gatewayRooms = createGatewayRooms({
  rooms, environmentPool, environmentForRoomPayload: botEnvs.environmentForRoomPayload,
  listBots: botWorkspace.listBots, getBot: botWorkspace.getBot, launchDefaults,
  sendPush: (payload) => pushStore.send(payload), maskText: secretMasker.maskText, send, readBody, requireJson, checkOrigin,
});
const vaultRoutes = createVaultRoutes({ vault, send, readBody, requireJson });
const pushRoutes = createPushRoutes({ pushStore, sendBotImage, getLocale: settingsStore.resolveLocale, send, readBody, requireJson });
const routineHistoryRoutes = createRoutineHistoryRoutes({
  rpc: t3rpc, streams: localStreams, readProjection: environmentPool.observeThreadProjectionForClient,
  file: path.join(appDir, "routine-history.json"), db, maskObject: secretMasker.maskObject,
});
// External memory retain: idle until a provider is chosen and a Bot opts in (see external-memory.mts).
const externalMemory = createExternalMemoryWorker({
  rpc: t3rpc, streams: localStreams, readProjection: environmentPool.observeThreadProjectionForClient,
  getSettings: () => settingsStore.getSettings(), listBots: botWorkspace.listBots, vault,
  file: path.join(appDir, "external-memory.json"),
});
const externalMemoryRoutes = createExternalMemoryRoutes({
  settingsStore, listBots: botWorkspace.listBots, getBot: botWorkspace.getBot, saveBot: botWorkspace.saveBot, vault,
  worker: externalMemory, send, readBody, requireJson,
});
const routineFallbackRoutes = createRoutineFallbackRoutes({ store: routineFallbacks, readBody });
const modelFailoverRoutes = createModelFailoverRoutes({ store: failoverStore });
const routineAlertRoutes = createRoutineAlertRoutes({ store: routinePrefs, botExists: async (slug) => (await botWorkspace.getBot(slug)) !== null, readBody });
/** This machine's T3 routines, fresh, with the fields the progress and gate test routes check. */
const localRoutineTasks = async () => (await botEnvs.usageRoutines("local", { fresh: true, timeoutMs: 5_000 }))
  .filter((task): task is typeof task & { id: string } => typeof task?.id === "string")
  .map(({ id, projectId, threadId, lastRunStatus, lastRunQueued, lastRunInProgress, workspaceStrategy }) => ({
    id,
    projectId,
    threadId,
    lastRunStatus,
    ...(typeof lastRunQueued === "boolean" ? { lastRunQueued } : {}),
    ...(typeof lastRunInProgress === "boolean" ? { lastRunInProgress } : {}),
    ...(workspaceStrategy && typeof workspaceStrategy === "object" && !Array.isArray(workspaceStrategy)
      ? { workspaceStrategy: workspaceStrategy as { type?: string; worktreePath?: string | null } }
      : {}),
  }));
const routineProgressRoutes = createRoutineProgressRoutes({
  getBot: botWorkspace.getBot, listBots: botWorkspace.listBots, records: () => routinePrefs.all(),
  listTasks: localRoutineTasks, localEnvironmentId, readBody,
});
const routineGateTestRoutes = createRoutineGateTestRoutes({
  getBot: botWorkspace.getBot, listBots: botWorkspace.listBots, records: () => routinePrefs.all(),
  listTasks: localRoutineTasks, localEnvironmentId, readBody, requireJson, maskText: secretMasker.maskText,
  maskOverlapBytes: () => Math.max(1024, secretMasker.maxSecretLength),
  // Shell threads carry worktreePath: a bound routine's gate runs in its thread's worktree.
  listThreads: () => botEnvs.shellThreads(false, "local", { fresh: true, timeoutMs: 5_000 }),
});
const routineHandoffRoutes = createRoutineHandoffRoutes({
  store: routineHandoffs, listBots: botWorkspace.listBots, instanceOf: botWorkspace.openTasksInstanceId,
});
const openTasksRoutes = createOpenTasksRoutes({
  stateDir: openTasksDir,
  getBot: botWorkspace.getBot,
  getInstanceId: botWorkspace.openTasksInstanceId,
  localEnvironmentId,
  readBody,
  requireJson,
});
const catalogRoutes = createCatalogRoutes({ catalog: createCatalogService(), send, readBody, requireJson });
const themeRoutes = createThemeRoutes({ send, readBody, requireJson });
const docsRoutes = createDocsRoutes({ registry: docsRegistry, version, send });
const oauthProxyRoutes = createOAuthProxyRoutes({
  authed: auth.authed, send, readBody, requireJson, isHttps,
  allowedOrigins: auth.originPolicy.allowed, allowLoopback: auth.originPolicy.allowLoopback, sessionId: auth.sessionIdFromRequest,
});
const pendingMemory = createPendingMemoryStore({ file: path.join(appDir, "pending-memory.json") });
const memoryGuardRoutes = createMemoryGuardRoutes({
  store: pendingMemory,
  commitProposal: async (proposal) => {
    const bot = await botWorkspace.getBot(proposal.botSlug);
    if (!bot) throw Object.assign(new Error("Bot not found"), { status: 404 });
    await commitProposalToMemory({ proposal, botDir: bot.dataDir, sharedFile: path.join(appDir, "shared-memory.md") });
    nodeSync.scheduleSync();
  },
  send, readBody, requireJson, authed: auth.authed, checkOrigin,
});
const fileSnapshotRoutes = createFileSnapshotRoutes({ snapshots: fileSnapshots, send, readBody, requireJson });
/** The adoption record of a Bot made from a project: it also says which git repo its excludes go to. */
const adoptedEntry = async (slug: string) => (await readAdopted(cfg.botsRoot)).find((entry) => entry.slug === slug) ?? null;
/**
 * Projects a Bot's canonical skills into the harness folders of this machine. Best effort where it is called
 * from a path that must not fail: a broken manifest is reported by the Skills page, not by a sync log.
 */
const projectBotSkills = async (bot: Bot) => {
  const hostedOn = bot.activeEnvironmentId ?? bot.environmentId ?? "local";
  if (hostedOn !== "local" && hostedOn !== (await localEnvironmentId().catch(() => null))) return;
  await syncBotSkills({ workspaceRoot: bot.workspaceRoot, adopted: await adoptedEntry(bot.slug), appDir, sharedSlugs: sanitizeSharedSkills(bot.sharedSkills) });
};
const botSkillsRoutes = createBotSkillsRoutes({
  getBot: botWorkspace.getBot,
  runsHere: async (bot) => {
    const hostedOn = bot.activeEnvironmentId ?? bot.environmentId ?? "local";
    return hostedOn === "local" || hostedOn === (await localEnvironmentId().catch(() => null));
  },
  adoptedEntry,
  appDir,
  listBots: botWorkspace.listBots,
  saveBot: botWorkspace.saveBot,
  onSync: nodeSync.scheduleSync,
  // Inherited skill switches go to the Bot's own T3 project on this machine (T3 Code 0.1.14+).
  t3Settings: (environmentId, tag, payload) => environmentPool.call(environmentId, tag, payload, 10_000),
  localEnvironmentId,
  readBody,
  requireJson,
  send,
});
const botRoutes = createBotRoutes({
  appDir, listBots: botWorkspace.listBots, getBot: botWorkspace.getBot, saveBot: botWorkspace.saveBot,
  createBot: botWorkspace.createBot, selectMainBot: botWorkspace.selectMainBot, removeBot: async (slug: string) => {
    const bots = await botWorkspace.removeBot(slug);
    // Its Vault token files go with it, not an hour later.
    await botTools.dropBotTokens(slug).catch(() => {});
    return bots;
  },
  archivedBotIdentities, adoptableProjects: botWorkspace.adoptableProjects,
  remoteAdoptableProjects: async () => {
    const [{ machines: list }, bots, localId] = await Promise.all([cluster.machines.list({ maxAge: 5_000 }), botWorkspace.listBots(), localEnvironmentId().catch(() => null)]);
    return listRemoteAdoptableProjects({ machines: list, pool: environmentPool, existingAdopted: takenProjects(bots, localId) });
  },
  adoptProject: botWorkspace.adoptProject, releaseAdopted: botWorkspace.releaseAdopted,
  readAvatarImage, readAvatarAnimation, sendBotImage, botFace, botBadgePng, avatarBodyLimit: AVATAR_BODY_LIMIT, codingWorkPatch,
  readMemoryFiles, listMemoryNotes, readMemoryNote, saveMemoryFile: botWorkspace.saveMemoryFile,
  memoryTidyPrompt, setMemoryTidy, loadInstructions: botWorkspace.loadInstructions,
  instructionsTarget: botWorkspace.instructionsTarget, saveInstructions: syncAfter(saveInstructions),
  writeAgentsMd: botWorkspace.writeAgentsMd, getSettings: settingsStore.getSettings, t3rpc, withTimeout,
  botMapRead: () => monitors.botMap.read(), events, send, readBody, readRaw, requireJson,
  rotateWorkspaceToken: botWorkspace.rotateWorkspaceToken, localEnvironmentId,
  withBotCreateLock: botWorkspace.withBotCreateLock, createBotUnlocked: botWorkspace.createBotUnlocked,
  getBudgetConfig: async () => (await settingsStore.settingsOrDefaults()).budgets,
  getUsageRows: (opts) => monitors.usagePass.rows(opts),
  getTimeZone: async () => (await settingsStore.settingsOrDefaults()).timezone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone,
  managedSkillPaths: async (bot) => (await inspectBotSkillsSync({ workspaceRoot: bot.workspaceRoot, adopted: await adoptedEntry(bot.slug), appDir, sharedSlugs: sanitizeSharedSkills(bot.sharedSkills) }).catch(() => null))?.managedPaths ?? [],
  projectBotSkills,
});

let settling = false;
const settleBots = () => {
  if (settling || (!remoteOnly && !localToken)) return;
  settling = true;
  void botEnvs.settleBotThreads().catch((error) => console.error("[settle]", (error as Error).message ?? error)).finally(() => { settling = false; });
};
const settingsRoutes = createSettingsRoutes({
  settingsStore, auth, botsRoot: cfg.botsRoot, remoteOnly,
  hasLocalToken: () => Boolean(localToken),
  executorPublicUrl: async () => (executorConfig.profile?.credential && (await executorLabOn()) ? executorConfig.profile.publicUrl : null),
  executorConfigured: Boolean(executorConfig.profile),
  watchdogNotices: monitors.watchdogNotices, db, recordAudit, devServers, telemetry: monitors.telemetry,
  usagePass: monitors.usagePass, t3rpc, withTimeout, siteIcons, threadPreviews, threadMeta, secretMasker,
  onProjectsDisabled: () => projectRoutes.closeStreams(), onSettleBotsEnabled: settleBots,
  onProfilesToggled: () => profileRoutes.syncProfileGateways(),
  onGithubFeedbackChanged: (mode) => {
    if (mode === "off") db.dismissAllPendingFeedback();
    events.emit("feedback", { action: "mode", mode });
  },
  onAgentsMdChanged: botWorkspace.refreshAllAgentsMd,
  isHttps, send, readBody, requireJson,
});

// ---------- local T3 lifecycle & push notifier ----------
const createLocalProvisioner = () => startProvisioner({
  t3Url: cfg.t3Url, token: localToken, beforeRequest: checkProfileT3,
  listBots: async () => (await botWorkspace.listBots()).filter((bot) => !botWorkspace.importingSlugs.has(bot.slug)),
  saveBot: botWorkspace.saveBot, getSettings: settingsStore.settingsOrDefaults,
  writeInstructions: botWorkspace.writeBotInstructions,
  syncAdoptedThread: botWorkspace.syncAdoptedThreadInstructions,
  localEnvironmentId,
});
provisioner = !remoteOnly && localToken ? createLocalProvisioner() : null;

const pushNotifier = createPushNotifier({
  connect: t3rpc, streams: localStreams, bots: botWorkspace.listBots, send: (payload: PushPayload) => pushStore.send(payload),
  preview: async (threadId, stamp) => (await threadPreviews({ [threadId]: stamp ?? new Date().toISOString() }).catch(() => null))?.[threadId] ?? null,
  routines: { alerts: (taskId) => routinePrefs.get(taskId) },
  maskText: secretMasker.maskText, locale: () => settingsStore.resolveLocale(),
});
// Moves a Bot turn or routine run that failed on capacity to its backup model (Settings → Models, or the routine's chain).
const modelFailover = createModelFailover({
  streams: localStreams, rpc: t3rpc, bots: botWorkspace.listBots, store: failoverStore,
  routineChain: (taskId) => routineFallbacks.get(taskId), maskText: secretMasker.maskText,
  onEvent: (event) => events.emit("failover", { threadId: event.threadId, taskId: event.taskId }),
  onTasksDeleted: (taskIds) => { void routineFallbacks.prune(taskIds).catch((error) => console.error("routine fallbacks:", (error as Error).message)); },
});
let pushNotifierStarted = false;
function activateLocalT3(nextToken: string) {
  const trimmed = nextToken.trim();
  if (!trimmed) return;
  localToken = trimmed;
  projectsClient.token = trimmed;
  localIdentity = null;
  t3Ext.cache.clear();
  usageDashboardRoutes.clearCache();
  usageLimitsTools.clearCache();
  settingsRoutes.clearUsageAccounts();
  secretMasker.addSecret(trimmed);
  if (!remoteOnly) { provisioner?.stop(); provisioner = createLocalProvisioner(); }
  if (!remoteOnly && !pushNotifierStarted) { pushNotifierStarted = true; pushNotifier.start(); modelFailover.start(); }
  events.emit("machines", { action: "connected" });
  void monitors.scanWatchdog();
}
if (!remoteOnly && localToken) { pushNotifierStarted = true; pushNotifier.start(); modelFailover.start(); }
const setupRoutes = createSetupRoutes({
  t3Url: cfg.t3Url, tokenFile: setupTokenFile, hasLocalToken: () => Boolean(localToken), localToken: () => localToken,
  remoteOnly, secondaryProfile, isLocalRequest: (req) => isLocalProfileRequest(req, profileId, cfg.port),
  activateToken: activateLocalT3, emitEvent: (data) => events.emit("setup", data), send, getLocale: settingsStore.resolveLocale,
});

const browserBot = async (slug: string) => {
  const bot = await botWorkspace.getBot(slug);
  return bot ? { slug, instance: botWorkspace.openTasksInstanceId(slug), name: bot.name } : null;
};
const browserBridgeRoutes = createBrowserBridgeRoutes({
  bridge: browserBridge, labOn: browserLabOn, canLogin: auth.canLogin, send, requireJson, readBody,
  botRef: browserBot, instanceOf: botWorkspace.openTasksInstanceId, toolsState: botWorkspace.browserToolsState, syncTools: botWorkspace.syncBrowserTools,
});
const browserTools = createBrowserTools({ bridge: browserBridge, botRef: browserBot });
const browserMcp = (req: http.IncomingMessage, res: http.ServerResponse) =>
  handleMcpHttp(req, res, { tools: browserTools, resolveAuth: botWorkspace.resolveMcpAuth, readBody, requireBot: true });

// Opt-in, for T3 Code on a container's host: exact addresses, besides loopback, that may call /mcp/bot. My Browser stays loopback-only.
const botMcpAllowed = parseMcpAllowedIps(process.env.THREEBOT_BOT_MCP_ALLOWED_IPS);
if (botMcpAllowed.ignored.length) console.warn(`THREEBOT_BOT_MCP_ALLOWED_IPS takes exact IP addresses; ignored ${botMcpAllowed.ignored.length} other entr${botMcpAllowed.ignored.length === 1 ? "y" : "ies"}`);
const botMcp = (req: http.IncomingMessage, res: http.ServerResponse) =>
  handleMcpHttp(req, res, { tools: botTools, resolveAuth: botWorkspace.resolveMcpAuth, readBody, allowedIps: botMcpAllowed.ips });

// ---------- HTTP server & WebSocket upgrades ----------
const authenticatedHandlers = [
  machineRoutes.handle, tailscaleServiceRoutes.handle, mcpRoutes.handle, setupRoutes.handle, feedbackRoutes.handle,
  reviewRoutes.handle,
  profileRoutes.handle, executorRoutes.handle, updateRoutes.handle, voiceRoutes.handle,
  readAloudRoutes.handle, t3ExtensionRoutes.handle, importRoutes.handle, usageDashboardRoutes.handle,
  settingsRoutes.handle, vaultRoutes.handle, pushRoutes.handle, routineHistoryRoutes.handle, externalMemoryRoutes.handle,
  routineAlertRoutes.handle, routineFallbackRoutes.handle, modelFailoverRoutes.handle, routineProgressRoutes.handle, routineGateTestRoutes.handle, routineHandoffRoutes.handle, openTasksRoutes.handle, projectRoutes.handle, gatewayRooms.handle,
  catalogRoutes.handle, themeRoutes.handle, docsRoutes.handle, oauthProxyRoutes.handle,
  memoryGuardRoutes.handle, fileSnapshotRoutes.handle, botSkillsRoutes.handle, botRoutes.handle, browserBridgeRoutes.handle,
];

const server = http.createServer(async (req, res) => {
  // Not `new URL`: it throws on a path such as `//`, and a rejection here would stop the gateway for everyone.
  const url = URL.parse(req.url!, "http://x");
  if (!url) return send(res, 400, "bad request");
  const p = url.pathname;
  try {
    if (secondaryProfile && !isLocalProfileRequest(req, profileId, cfg.port, { allowLoopbackHost: p === "/mcp/bot" || p === "/mcp/browser" || p === "/mcp/executor" })) {
      return send(res, 403, { error: "This profile is only available on this device" });
    }
    if (secondaryProfile && /^\/api\/access\/(tailscale|tunnel)$/.test(p)) {
      return send(res, 403, { error: "Remote access is only available for the Personal profile" });
    }
    const landingAsset = /^\/welcome\/(img|fonts)\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(p);
    if (/^\/welcome(\/|\\|%2f|%5c)/i.test(p) && p !== "/welcome/" && !landingAsset) return send(res, 404, "not found");
    if (landingAsset && !existsSync(path.join(cfg.staticDir, p))) return send(res, 404, "not found");
    if (p === "/api/health" && req.method === "GET") {
      return send(res, 200, { ok: true, version, ...(secondaryProfile ? { profile: profileId } : {}) });
    }
    if (auth.publicPortClosed(req)) {
      if (p === "/mcp/bot" && !req.headers["cf-ray"]) return await botMcp(req, res);
      if (p === "/mcp/browser" && !req.headers["cf-ray"] && (await browserLabOn())) return await browserMcp(req, res);
      if ((p === "/mcp/executor" || p === "/mcp/executor/") && !req.headers["cf-ray"] && (await executorLabOn())) {
        if (await executorProxyRoutes.handle(req, res, url)) return;
      }
      if (!["GET", "HEAD"].includes(req.method!) || !landingPath(p)) return send(res, 404, "not found");
      return await serveStatic(req, res, p === "/" ? "/welcome/" : p);
    }
    if (p === "/api/cluster/redeem" || p === "/api/cluster/manifest" || p === "/api/cluster/file") {
      if (await clusterPeerRoutes.handle(req, res, url)) return;
    }
    if ((p.startsWith("/api/") || p.startsWith("/t3/")) && !["GET", "HEAD"].includes(req.method!) && !checkOrigin(req)) {
      return send(res, 403, { error: "cross-site request refused" });
    }
    if (await authRoutes.handle(req, res, url)) return;
    if (await botMessageRoutes.handle(req, res, url)) return;
    if (await webhookRoutes.handle(req, res, url)) return;
    if (p === "/mcp/bot") return await botMcp(req, res);
    if (p === "/mcp/browser") {
      if (!(await browserLabOn())) return send(res, 404, { error: "My Browser is a Labs feature that is turned off." });
      return await browserMcp(req, res);
    }
    if (p === "/mcp/executor" || p === "/mcp/executor/") {
      if (!(await executorLabOn())) return send(res, 404, { error: "Executor is a Labs feature. Turn it on in Settings → Labs." });
      if (await executorProxyRoutes.handle(req, res, url)) return;
    }
    if (p.startsWith("/api/") || p.startsWith("/t3/")) {
      if (!(await auth.authed(req))) return send(res, 401, { error: "login required" });
    }
    if (p === "/api/events" && req.method === "GET") { events.handle(req, res); return; }
    if (p.startsWith("/t3/")) {
      const route = environmentPath(p);
      return await proxyT3(req, res, route.path + url.search, await resolveEnvironment(route.environmentId));
    }
    for (const handle of authenticatedHandlers) {
      if (await handle(req, res, url)) return;
    }
    if (p.startsWith("/api/")) return send(res, 404, { error: "not found" });
    return await serveStatic(req, res, p);
  } catch (err) {
    sendRequestError(req, res, p, err);
  }
});
auth.attachServer(server);

async function handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer) {
  // Node takes its own error listener off an upgraded socket. Without one, a phone that drops its connection while
  // the checks below are awaited would stop the gateway.
  socket.on("error", () => socket.destroy());
  auth.upgraded.add(socket as Socket);
  socket.once("close", () => auth.upgraded.delete(socket as Socket));
  if (auth.publicPortClosed(req) || (secondaryProfile && !isLocalProfileRequest(req, profileId, cfg.port))) {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    return socket.destroy();
  }
  const url = URL.parse(req.url!, "http://x");
  if (!url) {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    return socket.destroy();
  }
  // Ahead of the same-origin check: the extension's origin is never this app's, and it carries its own token.
  if (url.pathname === BROWSER_WS_PATH) return browserBridgeRoutes.upgrade(req, socket, head);
  if (!checkOrigin(req)) {
    console.warn(`refused cross-site WebSocket from ${String(req.headers.origin ?? "unknown").slice(0, 120)}`);
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return socket.destroy();
  }
  if (url.pathname === "/api/voice/cloud/live") return voiceRoutes.liveDictationUpgrade(req, socket, head, url);
  return upgradeT3(req, socket, head, url, { authed: auth.authed, resolveEnvironment });
}
// Nothing awaits an event listener: a rejection that got out of here would stop the gateway.
server.on("upgrade", (req, socket, head) => {
  handleUpgrade(req, socket, head).catch((error) => { console.error("WebSocket upgrade failed", error); socket.destroy(); });
});

// ---------- startup & shutdown ----------
const keepActive = () => {
  if (!remoteOnly && !localToken) return;
  void botEnvs.keepBotThreadsActive().catch((error) => console.error("[auto-settle]", (error as Error).message ?? error));
};
const maintenanceTimers = [
  setTimeout(keepActive, 5_000),
  setInterval(keepActive, 3_600_000),
  setTimeout(settleBots, 5_000),
  setInterval(settleBots, 60_000),
];
for (const timer of maintenanceTimers) timer.unref();
// gateway.log, update.log and t3-serve.log only ever grow; keep each to 10 MiB plus three copies, so a
// small VPS disk never fills up. Profiles share the main gateway's logs folder, so only it rotates.
if (!secondaryProfile) startLogRotation(path.join(dataRoot, "logs"));

botWorkspace.refreshAllAgentsMd().catch((e) => console.error("refreshing AGENTS.md failed", e));
botWorkspace.startMemoryWatcher();
cluster.startMachineMonitor();

// Canonical skills are reconciled once, a few seconds after boot, so a Bot whose copies were deleted — or that
// received its `.bot/skills` from a peer while this gateway was off — starts whole. It is best effort and never
// blocks startup: each Bot is projected on its own, a failure is logged, and the rest carry on.
const projectLocalBotSkills = async () => {
  for (const bot of await botWorkspace.listBots().catch(() => [])) {
    await projectBotSkills(bot).catch((error) => console.error(`skills: projecting ${bot.slug}'s skills failed`, error));
  }
};
setTimeout(() => void projectLocalBotSkills(), 3_000).unref();

await auth.bootTailnet();
if (!secondaryProfile) auth.remoteAccess.boot().catch((e) => console.error("remote access", e));

const closeMacWiFi = !secondaryProfile && process.platform === "darwin" && process.env.THREEBOT_MAC_HOST === "1"
  ? (await import("./mac-wifi.mts")).macHostControl(server, dataRoot, auth.passwordRequired, stopGateway)
  : undefined;
const pidFile = path.join(dataRoot, "gateway.pid");
let stopping = false;
function stopGateway() {
  if (stopping) return;
  stopping = true;
  closeMacWiFi?.();
  browserBridge.close();
  server.close();
  server.closeAllConnections();
  for (const socket of auth.upgraded) socket.destroy();
  pushNotifier.stop();
  modelFailover.stop();
  routineHistoryRoutes.close();
  localStreams.close();
  monitors.stopTimers();
  for (const timer of maintenanceTimers) clearTimeout(timer);
  provisioner?.stop();
  profileRoutes.stop();
  environmentPool.closeAll();
  events.closeAll();
  auth.remoteAccess.stop();
  profileT3Agent?.destroy();
  void profileT3Dispatcher?.destroy().catch(() => {});
  try { db.close(); } catch {}
  if (!secondaryProfile) {
    try { if (readFileSync(pidFile, "utf8").trim() === String(process.pid)) unlinkSync(pidFile); } catch {}
  }
  if (secondaryProfile && process.platform === "win32") {
    // Let libuv finish closing the IPC channel and pending I/O. Forcing exit
    // inside "disconnect" can abort the process on Windows. The parent allows 2s.
    process.exitCode = 0;
    setTimeout(() => process.exit(0), 1_000).unref();
    return;
  }
  process.exit(0);
}
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, stopGateway);
if (!secondaryProfile && process.platform !== "win32") {
  process.on("SIGHUP", () => { profileRoutes.syncProfileGateways().catch((error) => console.error("Could not reload Threebot profiles:", error)); });
}
onProfileDisconnect = stopGateway;
if (disconnectedEarly) {
  stopGateway();
  await new Promise<never>(() => {});
}

await updateRoutes.boot();
if (!secondaryProfile) monitors.telemetry.start();
// Idle unless a provider is configured and a Bot opted in; it never backfills history.
void externalMemory.refresh().catch((error) => console.error("external memory:", error instanceof Error ? error.message : error));

const onListening = () => {
  console.log(`bot gateway on http://${cfg.host}:${cfg.port} → T3 ${cfg.t3Url}, bots in ${cfg.botsRoot}`);
  profileRoutes.syncProfileGateways().catch((error) => console.error("Could not start Threebot profiles:", error));
  if (!secondaryProfile) { try { writeFileSync(pidFile, String(process.pid)); } catch { /* best effort */ } }
};
if (anyPort) server.listen(anyPort, onListening);
else server.listen(cfg.port, cfg.host, onListening);
void gatewayRooms.recover().catch((err) => console.error("[rooms]", (err as Error).message));
