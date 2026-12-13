// Serves the Threebot app, authenticates its clients, and connects Bots to their T3 environments.
import { randomBytes } from "node:crypto";
import { existsSync, promises as fs, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isAvatarColor } from "../shared/avatar-color.mts";
import { readAdopted } from "./adopted-bots.mts";
import { AVATAR_BODY_LIMIT, readAvatarImage } from "./avatar-images.mts";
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
import { createStaticServer, readBody, readIfExists, readRaw, requireJson, send, sendBotImage, writeJson } from "./gateway-http.mts";
import { createGatewayMcpServices, createGatewayMonitors } from "./gateway-services.mts";
import { createFeedbackService, createFeedbackTools } from "./github-feedback.mts";
import { agentLabel, safeFileName, validateSkillFiles } from "./importers.mts";
import { INSTRUCTION_LIMITS, sanitizeInstructions, saveInstructions } from "./instructions.mts";
import { pairedRoutesFile, readRoutes } from "./machines.mts";
import { createMcpIcons } from "./mcp-icons.mts";
import { createMcpServers } from "./mcp-servers.mts";
import { aliasLocalEnvironment } from "./t3-project-settings.mts";
import { createMcpTokenBroker } from "./mcp-token-broker.mts";
import { listMemoryNotes, readMemoryFiles, readMemoryNote } from "./memory.mts";
import { commitProposalToMemory, createMemoryGuardRoutes, createPendingMemoryStore } from "./memory-guard.mts";
import { memoryTidyPrompt, setMemoryTidy } from "./memory-tidy.mts";
import { createPreviewBroker } from "./preview-broker.mts";
import { createProfileT3Guard, isLocalProfileRequest } from "./profiles.mts";
import { createProjects } from "./projects.mts";
import { createProjectRoutes } from "./projects-routes.mts";
import { startProvisioner } from "./provisioner.mts";
import { createPushNotifier, createPushStore, type PushPayload } from "./push.mts";
import { channelFor, currentVersion, installedRuntime } from "./release.mts";
import { listRemoteAdoptableProjects, takenProjects } from "./remote-bots.mts";
import { sameOriginRequest } from "./request-origin.mts";
import { createRooms } from "./rooms.mts";
import { createRoutineAlertRoutes, createRoutinePrefs } from "./routine-alerts.mts";
import { createRoutineHistoryRoutes } from "./routine-history.mts";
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
import { createProfileRoutes } from "./routes/profiles.mts";
import { createReviewedActions } from "./reviewed-actions.mts";
import { createReviewRoutes, reviewTools } from "./routes/reviewed-actions.mts";
import { createPushRoutes } from "./routes/push.mts";
import { createReadAloudRoutes } from "./routes/read-aloud.mts";
import { createGatewayRooms } from "./routes/rooms.mts";
import { createRoutineProgressRoutes } from "./routes/routine-progress.mts";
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
import { sandboxConfig } from "./sandbox.mts";
import { createGatewaySecretMasker, createServerRevealStore } from "./secret-mask.mts";
import { createSiteIcons } from "./site-icons.mts";
import { createT3Adapter } from "./t3-adapter.mts";
import { createSharedT3Streams } from "./t3-observations.mts";
import { createProviderAuthSessions, createT3ExtendedRpc } from "./t3-extended-rpc.mts";
import { proxyT3, upgradeT3 } from "./t3-proxy.mts";
import { createSharedT3Client, T3Client } from "./t3rpc.mts";
import { createThreadLinkResolver } from "./thread-link.mts";
import { createThreadMeta, createThreadPreviews } from "./thread-meta.mts";
import { withTimeout } from "./timeout.mts";
import { createVault } from "./vault.mts";
import { handleMcpHttp, parseMcpAllowedIps } from "./vault-mcp.mts";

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
    const onGone = () => process.exit(0);
    process.on("message", onMessage);
    process.once("disconnect", onGone);
    process.send!({ type: "threebot:listener?" });
  });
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
let onProfileDisconnect: () => void = () => process.exit(0);
if (secondaryProfile) {
  if (!process.connected) process.exit(0);
  process.once("disconnect", () => onProfileDisconnect());
}
const profileRoot = secondaryProfile ? process.env.THREEBOT_PROFILE_ROOT! : dataRoot;
const profileRootPort = secondaryProfile ? Number(process.env.THREEBOT_PROFILE_ROOT_PORT) : cfg.port;
const checkProfileT3 = secondaryProfile
  ? createProfileT3Guard(cfg.t3Url, process.env.THREEBOT_PROFILE_ENVIRONMENT ?? "")
  : undefined;

const executorConfig = executorConfiguration();
cfg.botMcpUrl = (process.env.BOT_MCP_URL ?? `http://127.0.0.1:${cfg.port}/mcp/bot`).replace(/\/$/, "");
const tokenPath = process.env.T3_TOKEN_FILE
  ?? (existsSync(path.join(dataRoot, "t3-token")) ? path.join(dataRoot, "t3-token") : path.join(here, ".t3-token"));
const setupTokenFile = process.env.T3_TOKEN_FILE ?? path.join(dataRoot, "t3-token");
let localToken = (process.env.T3_TOKEN ?? readIfExists(tokenPath) ?? "").trim();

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
const localTarget = { baseUrl: cfg.t3Url, get token() { return localToken; } };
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
const sandbox = sandboxConfig();
const projectsFile = path.join(appDir, "projects.json");

const { nodeSync, syncAfter } = createGatewayNodeSync({
  botsRoot: cfg.botsRoot, appDir, vaultFile: cfg.vaultFile, vaultKeyFile: cfg.vaultKeyFile, sessionSecretFile: auth.secretPath,
  onJoined: async () => { await auth.reloadSessionSecret(); await vault.reload(); void secretMasker?.refresh().catch(() => {}); },
  beforeManifest: () => Promise.all([rooms.flushSnapshot(), projects.flushSnapshot()]),
  applyFile: async (rel, write) => {
    if (rel === ".botapp/projects.json") return projects.reload(write);
    if (rel === ".botapp/rooms.json") { const applied = await rooms.reload(write); if (applied) events.emit("rooms"); return applied; }
    // A canonical or shared skill file lands under the lock a projection takes, so a sync on this machine never
    // reads it half written. The lock is released before projecting: `syncBotSkills` takes that very same one.
    const isSharedSkill = rel.startsWith(".botapp/skills/");
    const skillSlug = rel.includes("/.bot/skills/") ? rel.split("/")[0] : null;
    const skillBot = skillSlug ? await botWorkspace.getBot(skillSlug).catch(() => null) : null;
    const applied = isSharedSkill
      ? await withFileLock(sharedSkillsLock(appDir), write)
      : skillSlug
        ? await withFileLock(skillsLock(skillBot?.workspaceRoot ?? path.join(cfg.botsRoot, skillSlug)), write)
        : await write();
    if (!applied) return false;
    if (rel === "vault.enc") { await vault.reload().catch(() => {}); void secretMasker?.refresh().catch(() => {}); }
    if (rel.endsWith("bot.json") || rel.endsWith("AGENTS.md") || rel.includes("/memory/")) events.emit("bots", { action: "synced" });
    // A canonical skill that arrived from a peer is projected on this machine too: the manifest never travels,
    // so each node writes its own copies. Both a pulled file and `PUT /api/cluster/file` land here.
    if (skillBot) await projectBotSkills(skillBot).catch((error) => console.error(`skills: projecting ${skillBot.slug}'s synced skills failed`, error));
    return true;
  },
  // A shared-library file or Bot metadata that arrived from a peer re-projects only the affected Bots. This runs
  // after node-sync has released its file lock, so `syncBotSkills` (shared lock → skills lock) cannot deadlock it.
  onApplied: async (paths) => {
    const sharedSlugs = new Set(paths.flatMap((rel) => rel.startsWith(".botapp/skills/") ? [rel.slice(".botapp/skills/".length).split("/")[0]] : []));
    const botSlugs = new Set(paths.flatMap((rel) => rel.endsWith("/.bot/bot.json") ? [rel.split("/")[0]] : []));
    if (sharedSlugs.size === 0 && botSlugs.size === 0) return;
    for (const bot of await botWorkspace.listBots().catch(() => [])) {
      const usesChangedShared = sharedSlugs.size > 0 && sanitizeSharedSkills(bot.sharedSkills).some((slug) => sharedSlugs.has(slug));
      if (!usesChangedShared && !botSlugs.has(bot.slug)) continue;
      await projectBotSkills(bot).catch((error) => console.error(`skills: projecting ${bot.slug}'s shared skills failed`, error));
    }
  },
});

const vaultStore = createVault({ file: cfg.vaultFile, keyFile: cfg.vaultKeyFile });
const wrapVaultWrite = <Args extends unknown[], Result>(fn: (...args: Args) => Promise<Result>) =>
  syncAfter(async (...args: Args) => { const result = await fn(...args); void secretMasker?.refresh().catch(() => {}); return result; });
const vault = {
  ...vaultStore,
  create: wrapVaultWrite(vaultStore.create), update: wrapVaultWrite(vaultStore.update),
  remove: wrapVaultWrite(vaultStore.remove), importItems: wrapVaultWrite(vaultStore.importItems), saveLogin: wrapVaultWrite(vaultStore.saveLogin),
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
const pushStore = createPushStore({ file: path.join(appDir, "push.json"), maskText: secretMasker.maskText, locale: () => settingsStore.resolveLocale() });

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

let provisioner: ReturnType<typeof startProvisioner> | null = null;
const botWorkspace = createBotWorkspace({
  here, dataRoot, botsRoot: cfg.botsRoot, appDir, port: cfg.port, botMcpUrl: cfg.botMcpUrl, botMcpToken,
  vaultKeyFile: cfg.vaultKeyFile, db, events, executorConfig, executorLabOn, environmentPool, projectsClient,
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
const { listServerTabs, typeIntoTab } = createPreviewBroker({ environmentForThread, environmentPool, resolveEnvironment });

const cluster = createGatewayCluster({
  appDir, t3Url: cfg.t3Url, port: cfg.port, version, appUrl, secondaryProfile, remoteOnly,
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
});
monitors.startTimers();

const threadPreviews = createThreadPreviews({
  projection: botEnvs.previewProjection,
  nameFor: async () => {
    const names = new Map((await botWorkspace.listBots()).map((bot) => [bot.mainThreadId, bot.name]));
    return (threadId) => names.get(threadId) ?? null;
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
  onChange: (event) => events.emit("feedback", event),
  recordAudit,
});
const feedbackTools = createFeedbackTools({ service: feedbackService, log: (line) => console.log(line) });
const feedbackRoutes = createFeedbackRoutes({ service: feedbackService, send, readBody, requireJson });
const actions = createReviewedActions({
  db, pool: environmentPool, listBots: botWorkspace.listBots, changed: (source) => events.emit("drafts", source),
});
const reviewRoutes = createReviewRoutes({ actions, send, readBody, requireJson });

const { docsRegistry, botTools, executorProxyRoutes } = createGatewayMcpServices({
  appDir, appUrl, version, t3SecretsDir: cfg.t3SecretsDir, vaultKeyFile: cfg.vaultKeyFile, vault, projects,
  settingsStore, botWorkspace, executorConfig, mcpTokenBroker, listServerTabs, typeIntoTab, feedbackTools, draftTools: reviewTools(actions), recordAudit,
});

const botMcpHttp = {
  tools: botTools, resolveAuth: botWorkspace.resolveMcpAuth, readBody,
  allowedIps: parseMcpAllowedIps(process.env.THREEBOT_BOT_MCP_ALLOWED_IPS),
};

const serveStatic = createStaticServer(cfg.staticDir);
const checkOrigin = (req: http.IncomingMessage) => sameOriginRequest(req, auth.originPolicy);
const launchDefaults = async () => {
  const settings = await settingsStore.settingsOrDefaults();
  return { runtimeMode: settings.autoReview === false ? "full-access" : "auto", model: settings.defaultModel ?? undefined };
};

const authRoutes = createAuthRoutes({
  cookieName: auth.cookieName, makeSession: auth.makeSession, sign: auth.sign,
  passwordRequired: auth.passwordRequired, passwordMatches: auth.passwordMatches,
  authed: auth.authed, hasAccess: auth.hasAccess, readBody, send, isHttps,
  limiter: auth.loginLimiter, getLocale: settingsStore.resolveLocale,
});
const webhookRoutes = createWebhookRoutes({
  webhookSecret: process.env.THREEBOT_WEBHOOK_SECRET || undefined,
  db, getBot: botWorkspace.getBot, dispatch: environmentPool.dispatch,
  webhookToken: process.env.THREEBOT_WEBHOOK_TOKEN?.trim() || undefined,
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
  profileId, secondaryProfile, profileRoot, profileRootPort, dataRoot, port: cfg.port, t3Url: cfg.t3Url,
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
  // New T3 versions expose live windows separately. Config also carries provider
  // metadata and is the source of limits on versions without that RPC.
  readProviderUsageLimits: async () => remoteOnly || !localToken ? null : t3Ext.usageLimits(),
  readProviderConfig: async () => {
    if (remoteOnly || !localToken) return null;
    const client = await withTimeout(t3rpc(), 5_000, "T3 timed out");
    return withTimeout(client.call("server.getConfig", {}, 5_000), 5_000, "T3 timed out");
  },
  readUsageSummary: async (params) => {
    if (remoteOnly || !localToken) return null;
    const client = await withTimeout(t3rpc(), 5_000, "T3 timed out");
    return withTimeout(client.call("server.getUsageSummary", params, 5_000), 5_000, "T3 timed out") as Promise<{ buckets?: unknown } | null>;
  },
  getTimeZone: async () => (await settingsStore.settingsOrDefaults()).timezone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone,
  send,
});
const projectRoutes = createProjectRoutes({
  projects, send, readBody, requireJson, enabled: settingsStore.projectsOn, log: (line) => console.log(line), checkOrigin,
});
const gatewayRooms = createGatewayRooms({
  rooms, environmentPool, environmentForRoomPayload: botEnvs.environmentForRoomPayload,
  listBots: botWorkspace.listBots, getBot: botWorkspace.getBot, launchDefaults,
  freshContext: async () => (await localDescriptor().catch(() => null))?.capabilities?.freshContext === true,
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
const routineAlertRoutes = createRoutineAlertRoutes({ store: routinePrefs, botExists: async (slug) => (await botWorkspace.getBot(slug)) !== null, readBody });
const routineProgressRoutes = createRoutineProgressRoutes({
  getBot: botWorkspace.getBot, listBots: botWorkspace.listBots, records: () => routinePrefs.all(),
  listTasks: async () => (await botEnvs.usageRoutines("local", { fresh: true, timeoutMs: 5_000 }))
    .filter((task): task is typeof task & { id: string } => typeof task?.id === "string")
    .map(({ id, projectId, threadId, lastRunStatus }) => ({ id, projectId, threadId, lastRunStatus })),
  localEnvironmentId, readBody,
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
  createBot: botWorkspace.createBot, selectMainBot: botWorkspace.selectMainBot, removeBot: botWorkspace.removeBot,
  archivedBotIdentities, adoptableProjects: botWorkspace.adoptableProjects,
  remoteAdoptableProjects: async () => {
    const [{ machines: list }, bots, localId] = await Promise.all([cluster.machines.list({ maxAge: 5_000 }), botWorkspace.listBots(), localEnvironmentId().catch(() => null)]);
    return listRemoteAdoptableProjects({ machines: list, pool: environmentPool, existingAdopted: takenProjects(bots, localId) });
  },
  adoptProject: botWorkspace.adoptProject, releaseAdopted: botWorkspace.releaseAdopted,
  readAvatarImage, sendBotImage, botFace, botBadgePng, avatarBodyLimit: AVATAR_BODY_LIMIT, codingWorkPatch,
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
  settingsStore, auth, botsRoot: cfg.botsRoot, sandboxMode: sandbox.mode, remoteOnly,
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
  writeInstructions: botWorkspace.writeBotInstructions, localEnvironmentId,
});
provisioner = !remoteOnly && localToken ? createLocalProvisioner() : null;

const pushNotifier = createPushNotifier({
  connect: t3rpc, streams: localStreams, bots: botWorkspace.listBots, send: (payload: PushPayload) => pushStore.send(payload),
  preview: async (threadId, stamp) => (await threadPreviews({ [threadId]: stamp ?? new Date().toISOString() }).catch(() => null))?.[threadId] ?? null,
  routines: { alerts: (taskId) => routinePrefs.get(taskId) },
  maskText: secretMasker.maskText, locale: () => settingsStore.resolveLocale(),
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
  secretMasker.addSecret(trimmed);
  if (!remoteOnly) { provisioner?.stop(); provisioner = createLocalProvisioner(); }
  if (!remoteOnly && !pushNotifierStarted) { pushNotifierStarted = true; pushNotifier.start(); }
  events.emit("machines", { action: "connected" });
  void monitors.scanWatchdog();
}
if (!remoteOnly && localToken) { pushNotifierStarted = true; pushNotifier.start(); }
const setupRoutes = createSetupRoutes({
  t3Url: cfg.t3Url, tokenFile: setupTokenFile, hasLocalToken: () => Boolean(localToken),
  remoteOnly, secondaryProfile, isLocalRequest: (req) => isLocalProfileRequest(req, profileId, cfg.port),
  activateToken: activateLocalT3, emitEvent: (data) => events.emit("setup", data), send, getLocale: settingsStore.resolveLocale,
});

// ---------- HTTP server & WebSocket upgrades ----------
const authenticatedHandlers = [
  machineRoutes.handle, tailscaleServiceRoutes.handle, mcpRoutes.handle, setupRoutes.handle, feedbackRoutes.handle,
  reviewRoutes.handle,
  profileRoutes.handle, executorRoutes.handle, updateRoutes.handle, voiceRoutes.handle,
  readAloudRoutes.handle, t3ExtensionRoutes.handle, importRoutes.handle, usageDashboardRoutes.handle,
  settingsRoutes.handle, vaultRoutes.handle, pushRoutes.handle, routineHistoryRoutes.handle, externalMemoryRoutes.handle,
  routineAlertRoutes.handle, routineProgressRoutes.handle, projectRoutes.handle, gatewayRooms.handle,
  catalogRoutes.handle, themeRoutes.handle, docsRoutes.handle, oauthProxyRoutes.handle,
  memoryGuardRoutes.handle, fileSnapshotRoutes.handle, botSkillsRoutes.handle, botRoutes.handle,
];

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url!, "http://x");
  const p = url.pathname;
  try {
    if (secondaryProfile && !isLocalProfileRequest(req, profileId, cfg.port, { allowLoopbackHost: p === "/mcp/bot" || p === "/mcp/executor" })) {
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
      if (p === "/mcp/bot" && !req.headers["cf-ray"]) return await handleMcpHttp(req, res, botMcpHttp);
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
    if (p === "/mcp/bot") return await handleMcpHttp(req, res, botMcpHttp);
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
    console.error(req.method, p, err);
    if (!res.headersSent) {
      send(res, (err as HttpError).status ?? 500, {
        error: String((err as HttpError).message ?? err),
        ...((err as HttpError).status && (err as HttpError).code ? { code: (err as HttpError).code } : {}),
      });
    } else {
      res.end();
    }
  }
});
auth.attachServer(server);

server.on("upgrade", async (req, socket, head) => {
  auth.upgraded.add(socket as Socket);
  socket.once("close", () => auth.upgraded.delete(socket as Socket));
  if (auth.publicPortClosed(req) || (secondaryProfile && !isLocalProfileRequest(req, profileId, cfg.port))) {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    return socket.destroy();
  }
  if (!checkOrigin(req)) {
    console.warn(`refused cross-site WebSocket from ${String(req.headers.origin ?? "unknown").slice(0, 120)}`);
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return socket.destroy();
  }
  const url = new URL(req.url!, "http://x");
  if (url.pathname === "/api/voice/cloud/live") return voiceRoutes.liveDictationUpgrade(req, socket, head, url);
  return upgradeT3(req, socket, head, url, { authed: auth.authed, resolveEnvironment });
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

const pidFile = path.join(dataRoot, "gateway.pid");
let stopping = false;
function stopGateway() {
  if (stopping) return;
  stopping = true;
  server.close();
  server.closeAllConnections();
  for (const socket of auth.upgraded) socket.destroy();
  pushNotifier.stop();
  routineHistoryRoutes.close();
  localStreams.close();
  monitors.stopTimers();
  for (const timer of maintenanceTimers) clearTimeout(timer);
  provisioner?.stop();
  profileRoutes.stop();
  environmentPool.closeAll();
  events.closeAll();
  auth.remoteAccess.stop();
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
