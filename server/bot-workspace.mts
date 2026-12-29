// Bot workspace lifecycle: registry + gateway-owned policy store, MCP config writers,
// AGENTS.md rendering, instructions read/write, Codex trust, memory watcher with owner-lock
// guard, and Bot creation / adoption / release / removal.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, promises as fs, watch } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { cleanupAdoptedSkills } from "./bot-skills-sync.mts";
import {
  BRIDGE_CONFIG,
  CLAUDE_FILE,
  CODEX_FILE,
  CONFIG_FILES,
  LOCAL_ENVIRONMENT,
  T3_MANAGED_MCP_FILE,
  archiveAdoptedData,
  claimAdoptedMirrors,
  excludePatterns,
  gitRepo,
  inspectAllowedMirrorDir,
  mergeJsonFile,
  planAdoption,
  projectAgentsMd,
  readAdopted,
  registerAdopted,
  resolveAllowedMirrorDir,
  samePath,
  syncMirrorExcludes,
  trackedPaths,
  undoAdoptionFiles,
  undoMirrorDir,
  unregisterAdopted,
  updateAdopted,
  withProjectAgents,
  within,
  writeExcludeBlock,
  writeMirrorFileSafe,
  type AdoptedBot,
  type AdoptedFile,
  type AdoptedMirror,
  type AdoptedMirrorFile,
  type VerifiedMirrorDir,
} from "./adopted-bots.mts";
import { avatarColorPatch } from "../shared/avatar-color.mts";
import { avatarImagePatch, decodeAvatarImage, storeAvatarImage, storeAvatarMedia } from "./avatar-images.mts";
import { avatarAnimationPatch, decodeAvatarAnimation } from "./avatar-animation.mts";
import { avatarPetdexPatch, decodePetdexSheet } from "./avatar-petdex.mts";
import { ensureBotGitRepo } from "./bot-git.mts";
import { BROWSER_MCP_PATH, clearBotMcpViaT3, probeT3McpSupport, syncBotMcpViaT3 } from "./bot-mcp-t3.mts";
import {
  applyBotPolicy,
  createBotPolicyStore,
  splitBotPatch,
  stripBotPolicyFields,
  type BotPolicyStore,
} from "./bot-policy.mts";
import { locateManaged, mergeManaged, ownerText, renderAgentsMd, splitManaged, type TemplateSettings } from "./bot-template.mts";
import { tokenForBot, tokenMatches } from "./bot-token.mts";
import type { AuditInput, ThreebotDb } from "./db.mts";
import type { EnvironmentPool } from "./environment-pool.mts";
import { executorMcpDefinition, type ExecutorConfiguration, type ExecutorProfile } from "./executor-config.mts";
import { withFileLock } from "./file-lock.mts";
import { commitAgentsMdPreservingInode, hasDisplacedAgentsMd, recoverDisplacedAgentsMd } from "./node-sync.mts";
import type { FileSnapshots } from "./file-snapshots.mts";
import { assertInside, isPathInside, writeInside } from "./fs-safe.mts";
import { readJson, SLUG_RE, slugify } from "./gateway-http.mts";
import { BRIDGE_FILE, pruneT3AntigravityBridge, syncT3AntigravityBridge } from "./harness-bridge.mts";
import {
  ADOPTED_INSTRUCTIONS,
  instructionTextError,
  readAdoptedInstructions,
  readInstructions,
  readTextIfExists,
  sanitizeInstructions,
  saveInstructions,
  type InstructionsTarget,
} from "./instructions.mts";
import { createMainBotRegistry, type Bot, type BotPatch, type BotSaveOptions } from "./main-bot.mts";
import type { Machine } from "./machines.mts";
import type { McpTokenBroker } from "./mcp-token-broker.mts";
import {
  memoryFilePath,
  memorySignature,
  readSnapshot,
  saveMemoryFile,
  type MemorySaveResult,
  type MemorySnapshot,
} from "./memory.mts";
import { extractOwnerLockedLines, guardMemoryWrite } from "./memory-guard.mts";
import { isAllowedSyncPath } from "./node-sync.mts";
import { objectAvatarPatch } from "./object-avatars.mts";
import { deleteBotOpenTasks, pathsOverlap, realpathDeepest, resolveOpenTasksDir } from "./open-tasks.mts";
import { budgetProjectInstructions, warnProjectInstructions, type CodexInstructionFile } from "./project-instructions.mts";
import {
  adoptRemoteProject,
  createRemoteBotOnEnvironment,
  remotePlacementPatch,
  takenProjects,
} from "./remote-bots.mts";
import { executorProxyMcpDefinition } from "./routes/executor-proxy.mts";
import type { EventStream } from "./routes/events.mts";
import { stableNode } from "./service.mts";
import type { T3Client } from "./t3rpc.mts";
import type { BotThread } from "./auto-update.mts";
import type { McpAuth } from "./vault-mcp.mts";

/** A new Bot as the app posts it. objectAvatarPatch and decodeAvatarImage check the avatar fields. */
export type NewBot = {
  name?: string;
  label?: string;
  shape?: string;
  color?: string;
  material?: unknown;
  avatarDefinition?: unknown;
  avatarImage?: unknown;
  avatarPetdex?: unknown;
  avatarAnimation?: unknown;
  avatarCrop?: unknown;
  section?: string | null;
  pinned?: unknown;
  primary?: unknown;
  model?: unknown;
  instructions?: string;
  [key: string]: unknown;
};

export type AdoptRequest = NewBot & { projectId?: unknown; threadId?: unknown; environmentId?: unknown };
export type McpServer = { type: string; url: string | undefined; headers: Record<string, string> };
/** Whether the caller already resolved an adopted Bot's active thread directory from T3. */
export type ActiveWorktreeOption =
  | { resolved: true; path: string | null }
  | { resolved: false };
/** A T3 project as /api/projects lists it; only the fields used here. */
export type T3ProjectRow = { id: string; title?: string; workspaceRoot?: string; deletedAt?: string | null; archivedAt?: string | null };

/** A palette name or any hex spelling, stored as a name or "#rrggbb"; anything else is a 400. */
const colorPatch = <T extends { color?: unknown }>(patch: T): T =>
  patch && patch.color !== undefined ? { ...patch, color: avatarColorPatch(patch.color) } : patch;

function resolvePolicyFile(botsRoot: string, vaultKeyFile: string, dataRoot: string): string {
  const candidates = [path.dirname(vaultKeyFile), dataRoot, path.dirname(path.resolve(botsRoot))];
  for (const dir of candidates) {
    if (!isPathInside(botsRoot, dir, { allowRoot: true })) {
      return path.join(dir, "bot-policies.json");
    }
  }
  return path.join(path.dirname(path.resolve(botsRoot)), ".threebot-bot-policies.json");
}

/** Whether an allowed Bot really has the My Browser tools: only T3 Code with MCP settings, on this machine, can hand them out. */
export type BrowserToolsState = "pending" | "ready" | "unsupported" | "conflict" | "remote" | "failed";

export interface BotWorkspaceDeps {
  here: string;
  dataRoot: string;
  botsRoot: string;
  appDir: string;
  port: number;
  botMcpUrl: string;
  botMcpToken: string;
  vaultKeyFile: string;
  openTasksDir?: string;
  /** Drops the routine handoffs a slug took part in, when that slug's Bot is deleted, released or made anew. */
  forgetRoutineHandoffs?: (slug: string) => Promise<unknown>;
  db: ThreebotDb;
  events: EventStream;
  executorConfig: ExecutorConfiguration;
  executorLabOn: () => Promise<boolean>;
  /** Whether the Bot gets the My Browser server; null when that can't be told, and what T3 has stays. */
  browserAllowed?: (slug: string) => Promise<boolean | null>;
  /** A Bot's `browserToolsState` changed. */
  onBrowserTools?: () => void;
  environmentPool: EnvironmentPool;
  projectsClient: T3Client;
  fileSnapshots: FileSnapshots;
  mcpTokenBroker: McpTokenBroker;
  requireLocalT3: () => void;
  localEnvironmentId: () => Promise<string | null>;
  shellThreads: (omitIdleSubagents?: boolean, environmentId?: string) => Promise<BotThread[]>;
  listMachines: (opts?: { maxAge?: number }) => Promise<{ machines: Machine[]; linksSupported: boolean }>;
  getSettings: () => Promise<TemplateSettings & { autoReview?: boolean; defaultModel?: unknown }>;
  settingsOrDefaults: () => Promise<TemplateSettings & { autoReview?: boolean; defaultModel?: unknown }>;
  scheduleSync: () => void;
  recordAudit: (entry: AuditInput) => void;
  runProvisionerNow: () => Promise<unknown> | void;
}

export function createBotWorkspace(deps: BotWorkspaceDeps) {
  const {
    here,
    dataRoot,
    botsRoot,
    appDir,
    port,
    botMcpUrl,
    botMcpToken,
    vaultKeyFile,
    openTasksDir,
    forgetRoutineHandoffs,
    db,
    events,
    executorConfig,
    executorLabOn,
    browserAllowed,
    onBrowserTools,
    environmentPool,
    projectsClient,
    fileSnapshots,
    mcpTokenBroker,
    requireLocalT3,
    localEnvironmentId,
    shellThreads,
    listMachines,
    getSettings,
    settingsOrDefaults,
    scheduleSync,
    recordAudit,
    runProvisionerNow,
  } = deps;

  // Gateway-owned policy store outside botsRoot so a bot editing `.bot/bot.json` cannot escalate permissions.
  const policyFile = resolvePolicyFile(botsRoot, vaultKeyFile, dataRoot);
  const underNodePermissions = Boolean((process as { permission?: unknown }).permission);
  const policyStore: BotPolicyStore = createBotPolicyStore({
    file: policyFile,
    botsRoot,
    fsync: !underNodePermissions,
  });
  const effectiveOpenTasksDir = openTasksDir ?? resolveOpenTasksDir(botsRoot, vaultKeyFile, dataRoot);
  const openTasksInstanceFallback = new Map<string, string>();
  const openTasksInstanceMetaKey = (slug: string) => `bot:open-tasks-instance:${slug}`;

  function readStoredOpenTasksInstanceId(slug: string): string | null {
    const stored = typeof db.getMeta === "function" ? db.getMeta(openTasksInstanceMetaKey(slug)) : null;
    if (stored && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(stored)) return stored;
    return openTasksInstanceFallback.get(slug) ?? null;
  }

  function rotateOpenTasksInstanceId(slug: string): string {
    const id = randomBytes(8).toString("hex");
    openTasksInstanceFallback.set(slug, id);
    if (typeof db.setMeta === "function") db.setMeta(openTasksInstanceMetaKey(slug), id);
    return id;
  }

  function openTasksInstanceId(slug: string): string {
    return readStoredOpenTasksInstanceId(slug) ?? rotateOpenTasksInstanceId(slug);
  }

  async function cleanupBotOpenTasksFiles(slug: string, priorInstanceId: string | null): Promise<void> {
    // Best-effort cleanup: instance rotation already isolates new Bots, so an unusual or legacy
    // filesystem error must never abort Bot deletion/release before MCP token revocation.
    if (priorInstanceId) {
      try {
        await deleteBotOpenTasks(effectiveOpenTasksDir, slug, priorInstanceId);
      } catch (error) {
        console.warn(`[open-tasks] Failed to clean up open tasks for ${slug}:`, error instanceof Error ? error.message : error);
      }
    }
    try {
      await deleteBotOpenTasks(effectiveOpenTasksDir, slug);
    } catch (error) {
      console.warn(`[open-tasks] Failed to clean up legacy open tasks for ${slug}:`, error instanceof Error ? error.message : error);
    }
    // The same lifecycle points end the slug's routine handoffs (the instance check already hides them).
    try {
      await forgetRoutineHandoffs?.(slug);
    } catch (error) {
      console.warn(`[routine-handoffs] Failed to clean up handoffs for ${slug}:`, error instanceof Error ? error.message : error);
    }
  }

  function botDir(slug: string) {
    if (!SLUG_RE.test(slug)) throw Object.assign(new Error("bad slug"), { status: 400 });
    return path.join(botsRoot, slug);
  }

  async function withBotPolicy(bot: Bot): Promise<Bot> {
    try {
      const resolved = await policyStore.resolveForBot(bot.slug, bot);
      if (resolved.tamperedFields.length > 0) {
        console.warn(`[policy] Ignored bot-edited policy fields on ${bot.slug}: ${resolved.tamperedFields.join(", ")}`);
        recordAudit({
          botSlug: bot.slug,
          action: "bot.policy.tamper",
          status: "denied",
          details: { fields: resolved.tamperedFields },
        });
      }
      return applyBotPolicy(bot, resolved.policy);
    } catch (error) {
      console.error(`[policy] Failed to resolve policy for ${bot.slug}:`, error instanceof Error ? error.message : error);
      // Fail closed on protected fields if policy verification fails.
      return applyBotPolicy(bot, null);
    }
  }

  let archivedProjectsCache: { ids: ReadonlySet<string>; expiresAt: number } | undefined;

  async function t3Projects(timeout = 15_000): Promise<T3ProjectRow[]> {
    requireLocalT3();
    const { projects } = await projectsClient.http("/api/projects", { signal: AbortSignal.timeout(timeout) });
    return (projects ?? []).filter((project: T3ProjectRow) => project.id && project.workspaceRoot && !project.deletedAt);
  }

  const localOnlyWriteAt = new Map<string, number>();
  const markLocalOnlyWrite = (rel: string) => { localOnlyWriteAt.set(rel, Date.now()); };

  const mainBots = createMainBotRegistry({
    botsRoot,
    sanitizePersisted: stripBotPolicyFields,
    onBeforeLocalBindingWrite: (slug) => { markLocalOnlyWrite(`${slug}/.bot/bot.json`); },
    archivedProjects: async () => {
      if (archivedProjectsCache && Date.now() < archivedProjectsCache.expiresAt) return archivedProjectsCache.ids;
      try {
        const projects = await t3Projects(2_000);
        const ids = new Set(projects.filter((project) => project.archivedAt).map((project) => project.id));
        archivedProjectsCache = { ids, expiresAt: Date.now() + 30_000 };
        return ids;
      } catch {
        return new Set<string>();
      }
    },
    onBotChanged: async (bot, options) => {
      if (options?.localBindingOnly) {
        markLocalOnlyWrite(`${bot.slug}/.bot/bot.json`);
      } else {
        scheduleSync();
      }
      try {
        await writeAgentsMd(await withBotPolicy(bot), await getSettings());
      } catch (error) {
        // The gateway is stopping and has closed its database (a Windows profile gateway runs on for a
        // moment after that); the next start writes the instructions again.
        if (db.raw?.isOpen === false && (error as NodeJS.ErrnoException | null)?.code === "ERR_INVALID_STATE") return;
        console.error("refreshing Bot instructions failed", error);
      }
    },
  });

  const getBot = async (slug: string): Promise<Bot | null> => {
    const bot = await mainBots.get(slug);
    return bot ? withBotPolicy(bot) : null;
  };

  const listBots = async (): Promise<Bot[]> => {
    const bots = await mainBots.list();
    return Promise.all(bots.map(withBotPolicy));
  };

  const rosterBots = async (): Promise<Bot[]> => {
    const bots = await mainBots.roster();
    return Promise.all(bots.map(withBotPolicy));
  };

  const saveBot = async (slug: string, patch: BotPatch, options?: BotSaveOptions): Promise<Bot> => {
    const bot = await getBot(slug);
    if (!bot) throw Object.assign(new Error("Bot not found"), { status: 404 });
    const { metadataPatch, policyPatch, hasPolicyChanges } = splitBotPatch(patch);
    if (hasPolicyChanges) {
      await policyStore.set(slug, policyPatch);
    }
    const normalized = objectAvatarPatch(colorPatch(metadataPatch));
    const saved = await mainBots.save(slug, await avatarAnimationPatch(bot, await avatarPetdexPatch(bot, await avatarImagePatch(bot, normalized))), options);
    const effective = await withBotPolicy(saved);
    events.emit("bots", { action: "updated", slug });
    return effective;
  };

  // Codex only reads a project's .codex/config.toml when the project is trusted in its global config.
  const codexGlobalConfig = path.join(process.env.CODEX_HOME ?? path.join(homedir(), ".codex"), "config.toml");
  const codexTrustLines = (dir: string) => `[projects.${JSON.stringify(dir)}]\ntrust_level = "trusted"\n`;

  /** Trusts a Bot folder in Codex's global config when THREEBOT_ALLOW_GLOBAL_CONFIG=1 is set. */
  async function trustInCodex(dir: string) {
    if (process.env.THREEBOT_ALLOW_GLOBAL_CONFIG !== "1") return false;
    const existing = await fs.readFile(codexGlobalConfig, "utf8").catch(() => "");
    const header = `[projects.${JSON.stringify(dir)}]`;
    if (existing.includes(header)) return false;
    const prefix = existing
      ? (existing.endsWith("\n") ? existing : existing + "\n") + "\n"
      : "# Bot folders are trusted so Codex loads each Bot's own .codex/config.toml (Executor MCP).\n";
    await fs.mkdir(path.dirname(codexGlobalConfig), { recursive: true });
    await fs.writeFile(codexGlobalConfig, `${prefix}${codexTrustLines(dir)}`, { mode: 0o600 });
    return true;
  }

  /** Takes back the trust entry adoption added, exactly as it was written. */
  async function untrustInCodex(dir: string) {
    const existing = await fs.readFile(codexGlobalConfig, "utf8").catch(() => null);
    const lines = codexTrustLines(dir);
    if (existing === null || !existing.includes(lines)) return;
    await fs.writeFile(codexGlobalConfig, existing.replace(`\n${lines}`, "").replace(lines, ""), { mode: 0o600 });
  }

  // Harnesses cache workspace MCP headers. Keep them valid across rewrites and restarts until an explicit rotation.
  const workspaceTokenKey = (slug: string) => `mcp:workspace_token:${slug}`;
  function workspaceToken(slug: string) {
    const generation = db.getMeta(workspaceTokenKey(slug));
    return tokenForBot(botMcpToken, generation === null ? slug : `${slug}:${generation}`);
  }

  /**
   * A deleted or released Bot's workspace bearer must never become valid again when its slug is reused:
   * a fresh generation retires it. A Bot made later with the slug gets a bearer from this generation.
   */
  function retireWorkspaceToken(slug: string) {
    if (typeof db.setMeta === "function") db.setMeta(workspaceTokenKey(slug), randomUUID());
  }

  /** Accept a Bot's brokered token, workspace bearer, or the legacy shared bearer. */
  async function resolveMcpAuth(raw: string): Promise<McpAuth | null> {
    const brokered = mcpTokenBroker.verify(raw);
    if (brokered) return { botSlug: brokered.botSlug, legacy: false };
    if (tokenMatches(raw, botMcpToken)) return { botSlug: null, legacy: true };
    for (const bot of await listBots()) {
      if (tokenMatches(raw, workspaceToken(bot.slug))) return { botSlug: bot.slug, legacy: false };
    }
    return null;
  }

  // Antigravity reads MCP servers from its profile's mcp_config.json. When local T3 Code supports
  // per-project `mcpServers` (`managedByT3: true`), T3 injects `bot` and `executor` directly into
  // Antigravity ACP sessions, so we skip installing the duplicate `threebot` stdio bridge and prune
  // any previous Threebot-installed entry from strictly T3-owned regular profile files (leaving
  // symlinked `~/.gemini/config/mcp_config.json` intact while refreshing any pre-existing Threebot
  // bridge path there so upgrades run the deduplicating bridge). On older T3 Code we keep
  // installing the bridge.
  const antigravityNode = stableNode();
  let antigravityBridge = Promise.resolve();
  let localT3McpSupported: boolean | null = null;
  const failedLocalT3Syncs = new Set<string>();
  const botsWithExtraBridgeServers = new Set<string>();

  function resolveT3StateDir(): string | null {
    if (process.env.T3_STATE_DIR) return process.env.T3_STATE_DIR;
    // Secondary profile gateways only touch their own T3_STATE_DIR (never the primary ~/.t3/userdata).
    if (process.env.THREEBOT_PROFILE_ID) return null;
    return path.join(homedir(), ".t3", "userdata");
  }

  function reconcileAntigravityBridge(mode: "install" | "prune") {
    antigravityBridge = antigravityBridge.then(async () => {
      const t3StateDir = resolveT3StateDir();
      if (!t3StateDir) return;
      const bridgePath = path.join(here, BRIDGE_FILE);
      if (mode === "prune") {
        const { removed, refreshed, failed } = await pruneT3AntigravityBridge({
          t3StateDir,
          bridgePath,
          command: antigravityNode,
        });
        for (const file of removed) console.log(`[antigravity] Removed duplicate Bot tools bridge from ${file}`);
        for (const file of refreshed) console.log(`[antigravity] Updated Bot tools bridge in ${file}`);
        for (const file of failed) console.warn(`[antigravity] Couldn't update Antigravity profile ${file}`);
        return;
      }
      const { changed, failed } = await syncT3AntigravityBridge({
        t3StateDir,
        bridgePath,
        command: antigravityNode,
      });
      for (const file of changed) console.log(`[antigravity] Bot tools bridge set in ${file}`);
      for (const file of failed) console.warn(`[antigravity] Couldn't set the Bot tools bridge in ${file}`);
    }).catch((error) => console.warn("[antigravity] Bridge sync failed:", error instanceof Error ? error.message : error));
    return antigravityBridge;
  }

  /** Whether the Bot's `.mcp.json` defines any HTTP MCP servers not covered by `managedNames`. */
  async function hasExtraBridgeServers(dir: string, managedNames: ReadonlySet<string>): Promise<boolean> {
    const raw = await readJson(path.join(dir, ".mcp.json"), null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const mcpServers = (raw as { mcpServers?: unknown }).mcpServers;
    if (!mcpServers || typeof mcpServers !== "object" || Array.isArray(mcpServers)) return false;
    for (const [name, value] of Object.entries(mcpServers as Record<string, unknown>)) {
      if (managedNames.has(name)) continue;
      if (value && typeof value === "object" && !Array.isArray(value) && typeof (value as { url?: unknown }).url === "string") {
        return true;
      }
    }
    return false;
  }

  async function writeT3ManagedMcpMarker(dir: string, managedServers: string[] | null) {
    try {
      if (managedServers && managedServers.length > 0) {
        const sorted = [...managedServers].sort();
        const target = await writeInside(dir, T3_MANAGED_MCP_FILE, `${JSON.stringify({ managedServers: sorted }, null, 2)}\n`, { mode: 0o600 });
        await fs.chmod(target, 0o600).catch(() => {});
      } else {
        const target = await assertInside(dir, T3_MANAGED_MCP_FILE, { allowRoot: false, rejectSymlinks: true, mustExist: true });
        const info = await fs.lstat(target);
        if (info.isFile()) await fs.unlink(target);
      }
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === "ENOENT") return;
      console.warn(`[antigravity] Couldn't update ${T3_MANAGED_MCP_FILE} in ${dir}:`, error instanceof Error ? error.message : error);
    }
  }

  const browserTools = new Map<string, BrowserToolsState>();
  function setBrowserTools(slug: string, state: BrowserToolsState | null) {
    if ((browserTools.get(slug) ?? null) === state) return;
    if (state) browserTools.set(slug, state); else browserTools.delete(slug);
    onBrowserTools?.();
  }
  const botMcpFingerprints = new Map<string, string>();
  /** Server names Threebot registered in T3 per projectId (survives failed rotation clearing `.bot/mcp-t3.json`). */
  const registeredT3ServersByProject = new Map<string, Set<string>>();
  const useExecutorProxyInWorkspace = () => process.env.THREEBOT_EXECUTOR_PROXY === "1";

  async function writeMcpConfig(
    dir: string,
    slug: string,
    adoption?: AdoptedBot,
    executorApproval?: Bot["executorApproval"],
    t3Target?: { environmentId?: string | null; projectId?: string | null },
  ) {
    const localId = await localEnvironmentId?.().catch(() => null) ?? null;
    const isRemote = Boolean(
      t3Target?.environmentId
      && t3Target.environmentId !== "local"
      && t3Target.environmentId !== localId,
    );
    const botToken = workspaceToken(slug);
    const servers: Record<string, McpServer> = {
      bot: { type: "http", url: botMcpUrl, headers: { Authorization: `Bearer ${botToken}` } },
    };
    // Executor is a Labs feature: Bots get it only while its switch is on. An unreadable settings.json keeps
    // what a configured Executor gave before, so a passing read error never drops an existing user's apps.
    if (await executorLabOn()) {
      try {
        const elicitationMode = executorApproval === "automatic" ? "automatic" : executorApproval === "ask" ? "model" : undefined;
        const direct = executorMcpDefinition(executorConfig.profile, { elicitationMode });
        if (direct) {
          servers.executor = useExecutorProxyInWorkspace()
            ? executorProxyMcpDefinition({
                proxyUrl: `http://127.0.0.1:${port}/mcp/executor`,
                token: botToken,
              })
            : direct;
        }
      } catch {
        console.error("Executor credential unavailable; managed Executor MCP is disabled.");
      }
    }
    // My Browser never goes into `servers`: those are also written to dotfiles, and this one only lives in T3.
    const browserOn = await browserAllowed?.(slug).catch(() => null) ?? null;
    // Without a T3 project yet there is nothing to have failed: the provisioner's next pass registers it.
    let browserState: BrowserToolsState = isRemote ? "remote" : t3Target?.projectId ? "failed" : "pending";
    // Sync into T3 Code's own projectSettingsOverrides when a projectId is known (works locally & remotely).
    let t3SyncOutcome: "managed" | "unsupported" | "unavailable" = "unavailable";
    const t3Key = t3Target?.projectId ? `${t3Target.environmentId ?? "local"}:${t3Target.projectId}` : null;
    if (t3Target?.projectId && botMcpUrl && typeof environmentPool?.call === "function") {
      const execDef = servers.executor?.url
        ? { type: servers.executor.type, url: servers.executor.url, headers: servers.executor.headers }
        : null;
      const synced = await syncBotMcpViaT3({
        pool: environmentPool,
        environmentId: t3Target.environmentId ?? "local",
        projectId: t3Target.projectId,
        botMcpUrl,
        botToken,
        executor: execDef,
        // The address is this machine's loopback, so another machine's entry is not ours to add or remove.
        browser: isRemote || browserOn === null ? undefined
          : browserOn ? { type: "http", url: new URL(BROWSER_MCP_PATH, botMcpUrl).href, headers: { Authorization: `Bearer ${botToken}` } } : null,
        previousFingerprint: botMcpFingerprints.get(t3Key!),
      }).catch(() => ({ managedByT3: false as const }));
      if (synced.managedByT3) {
        botMcpFingerprints.set(t3Key!, synced.fingerprint);
        let known = registeredT3ServersByProject.get(t3Target.projectId);
        if (!known) {
          known = new Set<string>();
          registeredT3ServersByProject.set(t3Target.projectId, known);
        }
        for (const name of Object.keys(servers)) known.add(name);
        t3SyncOutcome = "managed";
        if (!isRemote) browserState = synced.browserConflict ? "conflict" : "ready";
        if (!isRemote) localT3McpSupported = true;
      } else if (!isRemote) {
        const supported = await probeT3McpSupport({ pool: environmentPool, environmentId: "local" });
        if (supported === false) {
          localT3McpSupported = false;
          t3SyncOutcome = "unsupported";
          botMcpFingerprints.delete(t3Key!);
        } else if (supported === true) {
          localT3McpSupported = true;
          t3SyncOutcome = "unavailable";
        }
      }
    } else if (!isRemote) {
      if (typeof environmentPool?.call === "function") {
        const supported = await probeT3McpSupport({ pool: environmentPool, environmentId: "local" });
        if (supported !== null) localT3McpSupported = supported;
      } else {
        localT3McpSupported = false;
      }
    }
    if (t3SyncOutcome === "unsupported") browserState = "unsupported";
    if (browserOn !== null) setBrowserTools(slug, browserOn ? browserState : null);
    if (isRemote && t3SyncOutcome === "managed") {
      return Boolean(servers.executor);
    }
    if (!isRemote) {
      // Adopted projects with a skipped/tracked `.mcp.json` may define their own `executor` server
      // while Executor Labs is off; regular Bots always let Threebot own both `bot` and `executor`.
      const managedByGateway = adoption ? new Set(Object.keys(servers)) : new Set(["bot", "executor"]);
      if (await hasExtraBridgeServers(dir, managedByGateway)) botsWithExtraBridgeServers.add(slug);
      else botsWithExtraBridgeServers.delete(slug);

      if (t3SyncOutcome === "managed") {
        failedLocalT3Syncs.delete(slug);
        if (botsWithExtraBridgeServers.size > 0) {
          await reconcileAntigravityBridge("install");
        } else if (failedLocalT3Syncs.size === 0) {
          await reconcileAntigravityBridge("prune");
        }
        await writeT3ManagedMcpMarker(dir, Object.keys(servers));
      } else if (t3SyncOutcome === "unsupported") {
        failedLocalT3Syncs.delete(slug);
        await reconcileAntigravityBridge("install");
        await writeT3ManagedMcpMarker(dir, null);
      } else if (t3Target?.projectId) {
        if (localT3McpSupported === true) {
          // Modern T3 answered settings, but saving this Bot's MCP servers failed: keep or restore
          // the bridge fallback for this Bot (already-synced Bots suppress duplicates via `.bot/mcp-t3.json`).
          failedLocalT3Syncs.add(slug);
          if (!(t3Key && botMcpFingerprints.has(t3Key))) {
            await reconcileAntigravityBridge("install");
            await writeT3ManagedMcpMarker(dir, null);
          }
        } else if (localT3McpSupported === false) {
          await reconcileAntigravityBridge("install");
          await writeT3ManagedMcpMarker(dir, null);
        }
        // When localT3McpSupported === null (cold start during a T3 RPC outage), leave existing
        // Antigravity profiles and `.bot/mcp-t3.json` untouched until T3 answers.
      } else {
        // Pre-provisioned Bot (no projectId yet) or direct test call without t3Target.
        if (localT3McpSupported === false) {
          await reconcileAntigravityBridge("install");
        }
        await writeT3ManagedMcpMarker(dir, null);
      }
      if (t3SyncOutcome === "managed" && process.env.THREEBOT_T3_ONLY_MCP === "1") {
        return Boolean(servers.executor);
      }
    }
    if (adoption) return writeAdoptedMcpConfig(adoption, servers);

    const mcpPath = path.join(dir, ".mcp.json");
    const mcp = (await readJson(mcpPath, {})) ?? {};
    mcp.mcpServers = { ...(mcp.mcpServers ?? {}) };
    delete mcp.mcpServers.executor;
    for (const [name, definition] of Object.entries(servers)) mcp.mcpServers[name] = definition;
    await writeInside(dir, ".mcp.json", JSON.stringify(mcp, null, 2) + "\n", { mode: 0o600 });
    await fs.chmod(mcpPath, 0o600).catch(() => {});

    let toml = "# Written by the Bot gateway. bot = the Vault and other Bot tools; executor = connected apps.\n";
    for (const [name, s] of Object.entries(servers)) {
      const headers = Object.entries(s.headers).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`).join(", ");
      toml += `[mcp_servers.${name}]\nurl = ${JSON.stringify(s.url)}\nhttp_headers = { ${headers} }\n`;
    }
    await writeInside(dir, ".codex/config.toml", toml, { mode: 0o600 });
    await fs.chmod(path.join(dir, ".codex", "config.toml"), 0o600).catch(() => {});
    await trustInCodex(dir);

    const claudeSettings = path.join(dir, ".claude", "settings.json");
    const cs = (await readJson(claudeSettings, {})) ?? {};
    cs.enableAllProjectMcpServers = true;
    await writeInside(dir, ".claude/settings.json", JSON.stringify(cs, null, 2) + "\n");

    // Pi reads project MCP servers from .pi/mcp.json once the project is trusted.
    // T3 launches a Bot in its own folder, so this keeps the per-Bot bearer local to it.
    const piPath = path.join(dir, ".pi", "mcp.json");
    const pi = (await readJson(piPath, {})) ?? {};
    pi.mcpServers = { ...(pi.mcpServers ?? {}) };
    delete pi.mcpServers.executor;
    for (const [name, definition] of Object.entries(servers)) {
      if (!definition.url) continue;
      pi.mcpServers[name] = {
        type: "streamable-http",
        url: definition.url,
        headers: definition.headers,
        description: name === "bot" ? "Threebot Vault and Projects tools." : "The user's connected apps.",
      };
    }
    await writeInside(dir, ".pi/mcp.json", JSON.stringify(pi, null, 2) + "\n", { mode: 0o600 });
    await fs.chmod(piPath, 0o600).catch(() => {});
    return Boolean(servers.executor);
  }

  /**
   * The same tool-server configs for a Bot made from a project, written only where adoption's plan
   * allows: never a file git tracks, and only the Bot's own keys in a file the user already had.
   * Claude's switch goes in `.claude/settings.local.json`, the untracked twin of settings.json.
   */
  async function writeAdoptedMcpConfig(adoption: AdoptedBot, servers: Record<string, McpServer>) {
    const dir = adoption.path;
    const plan = (file: string) => adoption.files.find((entry) => entry.path === file) ?? { path: file, mode: "skipped" as const };
    const before = JSON.stringify(adoption.files) + adoption.codexTrust;
    const write = async (file: string, values: Record<string, unknown>, remove: readonly string[] = []) => {
      const entry = plan(file);
      if (entry.mode === "skipped") return false;
      await mergeJsonFile(path.join(dir, file), values, entry as AdoptedFile, remove);
      return true;
    };
    const named = (prefix: string, map: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(map).map(([name, value]) => [`${prefix}.${name}`, value]));
    await writeInside(dir, BRIDGE_CONFIG, JSON.stringify({ mcpServers: servers }, null, 2) + "\n", { mode: 0o600 });
    const piServers = Object.fromEntries(
      Object.entries(servers)
        .filter(([, s]) => s.url)
        .map(([name, s]) => [name, {
          type: "streamable-http",
          url: s.url,
          headers: s.headers,
          description: name === "bot" ? "Threebot Vault and Projects tools." : "The user's connected apps.",
        }]),
    );
    await write(CONFIG_FILES.mcp, named("mcpServers", servers), servers.executor ? [] : ["mcpServers.executor"]);
    await write(CONFIG_FILES.claude, { enableAllProjectMcpServers: true });
    await write(CONFIG_FILES.pi, named("mcpServers", piServers), piServers.executor ? [] : ["mcpServers.executor"]);
    if (plan(CONFIG_FILES.codex).mode === "created") {
      let toml = "# Written by the Bot gateway. bot = the Vault and other Bot tools; executor = connected apps.\n";
      for (const [name, s] of Object.entries(servers)) {
        const headers = Object.entries(s.headers).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`).join(", ");
        toml += `[mcp_servers.${name}]\nurl = ${JSON.stringify(s.url)}\nhttp_headers = { ${headers} }\n`;
      }
      await writeInside(dir, CONFIG_FILES.codex, toml, { mode: 0o600 });
      if (await trustInCodex(dir)) adoption.codexTrust = true;
    }
    if (JSON.stringify(adoption.files) + adoption.codexTrust !== before) await updateAdopted(botsRoot, adoption);
    return Boolean(servers.executor);
  }

  // Adopted Bots being turned back into plain projects: nothing may write their files meanwhile.
  const releasing = new Set<string>();
  // Adopted Bots whose last mirror sync or stale-mirror cleanup hit a transient error and must retry.
  const mirrorRetryNeeded = new Set<string>();
  const adoptedLock = (slug: string) => `adopted:${slug}`;

  async function writeAgentsMd(
    bot: Bot,
    settings: TemplateSettings,
    snapshot?: MemorySnapshot,
    options?: { activeWorktree?: ActiveWorktreeOption },
  ) {
    // One writer per AGENTS.md: the memory watcher, a settings save and the Instructions tab all
    // read-merge-write this file, and an unlocked stale merge would silently restore old custom text.
    // An adopted Bot's files share one lock with its release, so a rewrite that started before the
    // release can't put CLAUDE.local.md or AGENTS.override.md back after the release removed them.
    if (bot.adopted) return withFileLock(adoptedLock(bot.slug), () => writeAgentsMdInner(bot, settings, snapshot, options));
    return withFileLock(path.join(bot.workspaceRoot, "AGENTS.md"), () => writeAgentsMdInner(bot, settings, snapshot, options));
  }

  async function writeAgentsMdInner(
    bot: Bot,
    settings: TemplateSettings,
    snapshot?: MemorySnapshot,
    options?: { activeWorktree?: ActiveWorktreeOption },
  ) {
    if (releasing.has(bot.slug)) return;
    const adoption = bot.adopted ? (await readAdopted(botsRoot)).find((entry) => entry.slug === bot.slug) : undefined;
    if (bot.adopted && !adoption) return;
    const dir = bot.workspaceRoot;
    const executorReady = await writeMcpConfig(dir, bot.slug, adoption, bot.executorApproval, {
      environmentId: bot.activeEnvironmentId ?? bot.environmentId,
      projectId: bot.projectId,
    });
    // Executor is only ready with a profile; skippedApps is only set on a Cloud profile.
    const executor = executorReady
      ? {
          kind: executorConfig.profile!.kind,
          publicUrl: executorConfig.profile!.publicUrl,
          organization: executorConfig.profile!.organization,
          skippedApps: (executorConfig.profile as ExecutorProfile & { skippedApps?: string[] }).skippedApps ?? [],
        }
      : null;
    const memory = snapshot ?? await readSnapshot({ botDir: bot.dataDir, sharedFile: path.join(botsRoot, ".botapp", "shared-memory.md") });
    const instructions = adoption ? await readAdoptedInstructions(bot.dataDir) : null;
    const block = renderAgentsMd({ bot, settings, botsRoot, executor, memory, instructions });
    if (adoption) return writeAdoptedInstructions(adoption, bot, block, options?.activeWorktree);
    const file = path.join(dir, "AGENTS.md");
    if (!existsSync(file)) {
      await recoverDisplacedAgentsMd(dir).catch(() => {});
      // Never synthesize a blank `AGENTS.md` over an absent slot while an unrecovered displaced file
      // still awaits recovery (e.g. transient filesystem EIO on `link()`).
      if (!existsSync(file) && await hasDisplacedAgentsMd(dir)) return;
    }
    let prevBuf: Buffer | null = null;
    let prevStat: Awaited<ReturnType<typeof fs.stat>> | null = null;
    try {
      const fh = await fs.open(file, "r");
      try {
        [prevBuf, prevStat] = await Promise.all([fh.readFile(), fh.stat()]);
      } finally {
        await fh.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const existing = prevBuf ? prevBuf.toString("utf8") : "";
    // The owner's standing instructions go above the block (and move there from below it in older files).
    const rendered = budgetProjectInstructions(mergeManaged(existing, block, { ownerFirst: true }));
    if (prevStat && existing === rendered) {
      const claude = path.join(dir, "CLAUDE.md");
      if (!existsSync(claude)) await fs.symlink("AGENTS.md", claude).catch(() => {});
      return;
    }
    const existingOwner = prevStat ? (ownerText(existing) ?? existing.replace(/\r?\n$/u, "")).trim() : "";
    const renderedOwner = (ownerText(rendered) ?? "").trim();
    const freshEmptyManaged = !prevStat && renderedOwner === "";
    const managedOnly = Boolean(prevStat && existingOwner === renderedOwner);
    if (managedOnly || freshEmptyManaged) markLocalOnlyWrite(`${bot.slug}/AGENTS.md`);
    // Regenerating the machine-local managed block without changing owner text must not bump sync mtime.
    // A freshly synthesized empty managed block (no owner text yet) uses mtimeMs = 1 so it never outranks
    // real standing instructions arriving from a peer via PUT or after a transient 404.
    // Route managed-block updates through the same inode-preserving commit path as node sync so an editor
    // holding an open `r+` descriptor across a post-sync or startup refresh never writes to an unlinked inode.
    const preserveMtimeMs = managedOnly && prevStat ? prevStat.mtimeMs : freshEmptyManaged ? 1 : undefined;
    await assertInside(dir, "AGENTS.md");
    await commitAgentsMdPreservingInode({
      targetPath: file,
      bytes: Buffer.from(rendered, "utf8"),
      expectedLocal: prevBuf && prevStat
        ? { sha256: createHash("sha256").update(prevBuf).digest("hex"), mtimeMs: prevStat.mtimeMs }
        : null,
      preserveMtimeMs,
      verifyTargetSafe: async () => {
        await assertInside(dir, "AGENTS.md");
      },
    });
    warnProjectInstructions(bot.slug, "AGENTS.md", Buffer.byteLength(rendered, "utf8"));
    const claude = path.join(dir, "CLAUDE.md");
    if (!existsSync(claude)) await fs.symlink("AGENTS.md", claude).catch(() => {});
  }

  async function writeProjectInstructions(dir: string, name: CodexInstructionFile, slug: string, content: string, preserveMtimeMs?: number) {
    const rendered = budgetProjectInstructions(content);
    await writeInside(dir, name, rendered, preserveMtimeMs !== undefined ? { preserveMtimeMs } : undefined);
    warnProjectInstructions(slug, name, Buffer.byteLength(rendered, "utf8"));
  }

  async function resolveActiveWorktree(bot: Bot, provided?: ActiveWorktreeOption): Promise<ActiveWorktreeOption> {
    if (provided) return provided;
    if (!bot.mainThreadId) return { resolved: true, path: null };
    if (typeof shellThreads !== "function") return { resolved: false };
    const threads = await shellThreads(false).catch(() => null);
    if (!Array.isArray(threads)) return { resolved: false };
    const thread = threads.find((candidate) => candidate.id === bot.mainThreadId) as (BotThread & { worktreePath?: string | null }) | undefined;
    if (!thread) return { resolved: false };
    const wt = typeof thread.worktreePath === "string" && thread.worktreePath.trim() ? thread.worktreePath : null;
    return { resolved: true, path: wt };
  }

  async function isMirrorClaimedByAnotherBot(dir: string, selfSlug: string, allAdopted: readonly AdoptedBot[]) {
    if (isPathInside(botsRoot, dir, { allowRoot: true })) return true;
    for (const other of allAdopted) {
      if (other.slug === selfSlug) continue;
      const otherReal = await fs.realpath(other.path).catch(() => other.path);
      if (samePath(other.path, dir) || samePath(otherReal, dir)) return true;
      if ((other.mirrors ?? []).some((mirror) => samePath(mirror.dir, dir))) return true;
    }
    return false;
  }

  /**
   * Syncs an adopted Bot's managed instructions to its active thread directory (e.g. a Scratch per-thread
   * subfolder or linked git worktree) right after T3 launches or binds its main thread.
   * Throws when a requested child dir/worktree could not be verified or mirrored cleanly so the
   * provisioner holds the first brief until instructions are on disk.
   */
  async function syncAdoptedThreadInstructions(bot: Bot, worktreePath: string | null | undefined) {
    if (!bot.adopted) return;
    const settings = await settingsOrDefaults();
    if (worktreePath === undefined) {
      await writeAgentsMd(bot, settings);
      if (mirrorRetryNeeded.has(bot.slug)) {
        throw Object.assign(new Error(`Could not finish syncing mirrored instructions for ${bot.slug}`), { status: 503 });
      }
      return;
    }
    const normalizedPath = typeof worktreePath === "string" && worktreePath.trim() ? worktreePath : null;
    if (normalizedPath) {
      const realRoot = await fs.realpath(bot.workspaceRoot).catch(() => bot.workspaceRoot);
      const realCandidate = await fs.realpath(normalizedPath).catch(() => null);
      if (!realCandidate) {
        throw Object.assign(new Error(`Thread workspace directory does not exist yet: ${normalizedPath}`), { status: 503 });
      }
      if (!samePath(realCandidate, realRoot)) {
        // Only check readiness when it is a separate path; unrelated paths are safely ignored rather than retried forever.
        await writeAgentsMd(bot, settings, undefined, { activeWorktree: { resolved: true, path: normalizedPath } });
        if (mirrorRetryNeeded.has(bot.slug)) {
          throw Object.assign(new Error(`Could not finish syncing mirrored instructions for ${bot.slug}`), { status: 503 });
        }
        return;
      }
    }
    await writeAgentsMd(bot, settings, undefined, { activeWorktree: { resolved: true, path: normalizedPath } });
    if (mirrorRetryNeeded.has(bot.slug)) {
      throw Object.assign(new Error(`Could not finish syncing mirrored instructions for ${bot.slug}`), { status: 503 });
    }
  }

  /**
   * A Bot made from a project reads its instructions from files git doesn't track: Claude from
   * CLAUDE.local.md (beside the project's CLAUDE.md), Codex from AGENTS.override.md (instead of the
   * project's AGENTS.md, whose text is copied in when the override is the Bot's own file).
   * When the Bot's main thread runs in a child directory or linked git worktree, the same managed files
   * are mirrored there (with clean git excludes and full cleanup on release).
   */
  async function writeAdoptedInstructions(
    adoption: AdoptedBot,
    bot: Bot,
    block: string,
    providedWorktree?: ActiveWorktreeOption,
  ) {
    const rootAgentsMd = await projectAgentsMd(adoption.path);
    for (const name of [CLAUDE_FILE, CODEX_FILE]) {
      const entry = adoption.files.find((file) => file.path === name);
      if (!entry || entry.mode === "skipped") continue;
      const file = path.join(adoption.path, name);
      const text = name === CODEX_FILE && entry.mode === "created" ? withProjectAgents(block, rootAgentsMd) : block;
      const content = mergeManaged(await readTextIfExists(file), text);
      if (name === CODEX_FILE) await writeProjectInstructions(adoption.path, name, adoption.slug, content);
      else await writeInside(adoption.path, name, content);
    }

    const active = await resolveActiveWorktree(bot, providedWorktree);
    const previousMirrors = adoption.mirrors ?? [];
    const previousExcludes = previousMirrors
      .map((mirror) => mirror.git?.exclude)
      .filter((exclude): exclude is string => Boolean(exclude));

    let needsRetry = false;
    let targetVerified: VerifiedMirrorDir | null = null;
    if (active.resolved && active.path) {
      try {
        targetVerified = await inspectAllowedMirrorDir(adoption.path, active.path);
      } catch (error) {
        console.warn(`[adopted-mirror] couldn't verify ${active.path} for ${adoption.slug}:`, error instanceof Error ? error.message : error);
        needsRetry = true;
      }
    }

    const retainedStaleMirrors: AdoptedMirror[] = [];
    const verifiedToSync: VerifiedMirrorDir[] = [];

    if (active.resolved) {
      for (const oldMirror of previousMirrors) {
        if (targetVerified && samePath(oldMirror.dir, targetVerified.dir)) continue;
        // If verifying the active target failed transiently, don't tear down existing mirrors yet.
        if (needsRetry) {
          retainedStaleMirrors.push(oldMirror);
          continue;
        }
        const result = await undoMirrorDir(adoption.path, oldMirror).catch((error) => {
          console.warn(`[adopted-mirror] cleaning stale mirror ${oldMirror.dir} failed:`, error instanceof Error ? error.message : error);
          return { cleaned: false };
        });
        if (!result.cleaned) {
          // Retain record + exclude rules until cleanup succeeds or the directory is confirmed absent.
          retainedStaleMirrors.push(oldMirror);
          needsRetry = true;
        }
      }
      if (targetVerified) verifiedToSync.push(targetVerified);
    } else {
      for (const oldMirror of previousMirrors) {
        let verified: VerifiedMirrorDir | null = null;
        try {
          verified = await inspectAllowedMirrorDir(adoption.path, oldMirror.dir);
        } catch {
          retainedStaleMirrors.push(oldMirror);
          needsRetry = true;
          continue;
        }
        if (verified && !verifiedToSync.some((entry) => samePath(entry.dir, verified.dir))) {
          verifiedToSync.push(verified);
        }
      }
    }

    const activeMirrors: Array<{ mirror: AdoptedMirror; verified: VerifiedMirrorDir }> = [];
    const keptExistingMirrors: AdoptedMirror[] = [];
    for (const verified of verifiedToSync) {
      const mirrorDir = verified.dir;
      const existingMirror = previousMirrors.find((mirror) => samePath(mirror.dir, mirrorDir));
      let mirrorGit: AdoptedBot["git"];
      try {
        mirrorGit = await gitRepo(mirrorDir);
      } catch (error) {
        console.warn(`[adopted-mirror] skipping ${mirrorDir}: ${error instanceof Error ? error.message : error}`);
        if (existingMirror) keptExistingMirrors.push(existingMirror);
        needsRetry = true;
        continue;
      }
      let tracked = new Set<string>();
      if (mirrorGit) {
        try {
          tracked = await trackedPaths(mirrorDir, [CLAUDE_FILE, CODEX_FILE]);
        } catch (error) {
          console.warn(`[adopted-mirror] skipping ${mirrorDir}: couldn't check tracked files: ${error instanceof Error ? error.message : error}`);
          if (existingMirror) keptExistingMirrors.push(existingMirror);
          needsRetry = true;
          continue;
        }
      }
      const mirrorFiles: AdoptedMirrorFile[] = [];
      for (const name of [CLAUDE_FILE, CODEX_FILE] as const) {
        const rootEntry = adoption.files.find((file) => file.path === name);
        if (!rootEntry || rootEntry.mode === "skipped" || tracked.has(name)) {
          mirrorFiles.push({ path: name, mode: "skipped" });
          continue;
        }
        const stat = await fs.lstat(path.join(mirrorDir, name)).catch((error) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw error;
        });
        if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
          mirrorFiles.push({ path: name, mode: "skipped" });
          continue;
        }
        const prevFile = existingMirror?.files.find((file) => file.path === name);
        const mode: AdoptedMirrorFile["mode"] = prevFile && prevFile.mode !== "skipped"
          ? prevFile.mode
          : stat ? "merged" : "created";
        mirrorFiles.push({ path: name, mode });
      }
      activeMirrors.push({ mirror: { dir: mirrorDir, git: mirrorGit, files: mirrorFiles }, verified });
    }

    const candidateMirrors: AdoptedMirror[] = [
      ...activeMirrors.map((entry) => entry.mirror),
      ...keptExistingMirrors,
      ...retainedStaleMirrors,
    ];

    // Atomically enforce cross-bot destination exclusivity and persist under the adopted.json lock.
    const { claimed: nextMirrors, conflicts } = await claimAdoptedMirrors(botsRoot, adoption.slug, candidateMirrors);
    if (conflicts.length) {
      for (const conflict of conflicts) {
        console.warn(`[adopted-mirror] skipping ${conflict} for ${adoption.slug}: destination belongs to another Bot`);
      }
      needsRetry = true;
    }
    if (nextMirrors.length) adoption.mirrors = nextMirrors;
    else delete adoption.mirrors;

    // Write/update git exclude blocks BEFORE creating or updating mirrored files so `git status` never flickers dirty.
    await syncMirrorExcludes(adoption.slug, nextMirrors, previousExcludes);

    const claimedDirs = new Set(nextMirrors.map((mirror) => path.resolve(mirror.dir)));
    for (const { mirror, verified } of activeMirrors) {
      if (!claimedDirs.has(path.resolve(mirror.dir))) continue;
      const mirrorAgentsMd = (await projectAgentsMd(mirror.dir)) || rootAgentsMd;
      for (const fileEntry of mirror.files) {
        if (fileEntry.mode === "skipped") continue;
        const full = path.join(mirror.dir, fileEntry.path);
        const text = fileEntry.path === CODEX_FILE && fileEntry.mode === "created"
          ? withProjectAgents(block, mirrorAgentsMd)
          : block;
        const content = mergeManaged(await readTextIfExists(full), text);
        try {
          if (fileEntry.path === CODEX_FILE) {
            const rendered = budgetProjectInstructions(content);
            await writeMirrorFileSafe(verified, fileEntry.path, rendered);
            warnProjectInstructions(adoption.slug, fileEntry.path, Buffer.byteLength(rendered, "utf8"));
          } else {
            await writeMirrorFileSafe(verified, fileEntry.path, content);
          }
        } catch (error) {
          needsRetry = true;
          mirrorRetryNeeded.add(adoption.slug);
          throw error;
        }
      }
    }

    if (needsRetry) mirrorRetryNeeded.add(adoption.slug);
    else mirrorRetryNeeded.delete(adoption.slug);
  }

  async function resolvedExecutorForInstructions() {
    if (!(await executorLabOn())) return null;
    try {
      if (!executorConfig.profile || !executorMcpDefinition(executorConfig.profile)) return null;
      return {
        kind: executorConfig.profile.kind,
        publicUrl: executorConfig.profile.publicUrl,
        organization: executorConfig.profile.organization,
        skippedApps: (executorConfig.profile as ExecutorProfile & { skippedApps?: string[] }).skippedApps ?? [],
      };
    } catch {
      return null;
    }
  }

  /** Renders an adopted Bot's instruction files in memory when neither exists on disk yet. */
  async function renderAdoptedFallback(bot: Bot): Promise<Array<{ file: string; content: string }>> {
    const [settings, executor, memory, instructions, adoption] = await Promise.all([
      getSettings(),
      resolvedExecutorForInstructions(),
      readSnapshot({ botDir: bot.dataDir, sharedFile: path.join(botsRoot, ".botapp", "shared-memory.md") }),
      readAdoptedInstructions(bot.dataDir),
      readAdopted(botsRoot).then((entries) => entries.find((entry) => entry.slug === bot.slug)),
    ]);
    const block = renderAgentsMd({ bot, settings, botsRoot, executor, memory, instructions });
    const files: Array<{ file: string; content: string }> = [];
    for (const name of [CLAUDE_FILE, CODEX_FILE]) {
      const entry = adoption?.files.find((file) => file.path === name);
      if (adoption && (!entry || entry.mode === "skipped")) continue;
      const includeProject = name === CODEX_FILE && (!entry || entry.mode === "created");
      const text = includeProject ? withProjectAgents(block, await projectAgentsMd(bot.workspaceRoot)) : block;
      const content = name === CODEX_FILE ? budgetProjectInstructions(text) : text;
      files.push({ file: name, content });
    }
    return files;
  }

  /** Where the Instructions tab reads and writes a Bot's standing instructions (see instructions.mts). */
  function instructionsTarget(bot: Bot, userName?: string): InstructionsTarget {
    const file: CodexInstructionFile = bot.adopted ? CODEX_FILE : "AGENTS.md";
    const projectDoc = { slug: bot.slug, file, path: path.join(bot.workspaceRoot, file) };
    if (!bot.adopted) return { kind: "agents", botDir: bot.dataDir, projectDoc };
    return {
      kind: "adopted",
      botDir: bot.dataDir,
      projectDoc,
      renderedFiles: [CLAUDE_FILE, CODEX_FILE].map((name) => path.join(bot.workspaceRoot, name)),
      userName,
      renderFallback: () => renderAdoptedFallback(bot),
    };
  }

  /** The tab's view of a Bot's instructions; a free zone without its managed block is repaired first. */
  async function loadInstructions(bot: Bot) {
    // An adopted Bot's section heading names the user, and the editor's size estimate counts it.
    const settings = bot.adopted ? await getSettings() : null;
    const target = instructionsTarget(bot, settings?.userName);
    const file = await readInstructions(target);
    const adoptedNeedsRender = bot.adopted && (
      file.draft.maxTextBytes === null
      || !(existsSync(path.join(bot.workspaceRoot, CLAUDE_FILE)) && existsSync(path.join(bot.workspaceRoot, CODEX_FILE)))
    );
    if (file.managed && !adoptedNeedsRender) return file;
    await writeAgentsMd(bot, settings ?? await getSettings());
    return readInstructions(target);
  }

  /**
   * Seeds a Bot's standing instructions when it is created (the dialog, or a helper's bot.json),
   * through the same checked save as the Instructions tab. A rejected text throws with status 400;
   * anything else (a concurrent edit) is worth another try.
   */
  async function writeBotInstructions(bot: Bot, text: string) {
    const current = await loadInstructions(bot);
    const settings = bot.adopted ? await getSettings() : null;
    const result = await saveInstructions(instructionsTarget(bot, settings?.userName), { text, expectedRevision: current.revision });
    if (!result.ok) throw Object.assign(new Error(result.message), { status: result.code === "invalid" ? 400 : 409 });
    if (settings) await writeAgentsMd(bot, settings);
  }

  // Authoritative memory content snapshots for enforcing `<!-- yours -->` owner locks across bot edits.
  const lastKnownMemory = new Map<string, string>();
  const sharedMemoryFile = path.join(appDir, "shared-memory.md");

  /**
   * Guarded memory save: enforces `<!-- yours -->` owner locks via `guardMemoryWrite` on automated/bot
   * writes and records user edits as the authoritative baseline for the disk watcher.
   */
  async function guardedSaveMemoryFile(opts: {
    botDir: string;
    sharedFile: string;
    scope: "shared" | "bot";
    text: unknown;
    expectedRevision: unknown;
    source?: "user" | "automated";
  }): Promise<MemorySaveResult> {
    const file = memoryFilePath(opts.botDir, opts.sharedFile, opts.scope);
    if (opts.source === "automated" && typeof opts.text === "string") {
      const previousContent = await fs.readFile(file, "utf8").catch(() => "");
      const guarded = guardMemoryWrite({ previousContent, nextContent: opts.text, actor: "bot", mode: "reject" });
      if (!guarded.ok) {
        return { ok: false, code: "invalid", message: guarded.error };
      }
    }
    const result = await saveMemoryFile(opts);
    if (result.ok) {
      const latest = await fs.readFile(file, "utf8").catch(() => "");
      lastKnownMemory.set(file, latest);
      scheduleSync();
    }
    return result;
  }

  /** Check a memory file for direct-disk tampering with `<!-- yours -->` owner locks and restore locked lines. */
  async function reconcileOwnerLocksOnDisk(root: string, relPath: string, slug: string): Promise<void> {
    const full = path.join(root, relPath);
    const current = await fs.readFile(full, "utf8").catch(() => null);
    if (current === null) return;
    const previous = lastKnownMemory.get(full);
    if (previous === undefined) {
      lastKnownMemory.set(full, current);
      return;
    }
    if (previous === current) return;
    if (extractOwnerLockedLines(previous).length > 0) {
      const guarded = guardMemoryWrite({ previousContent: previous, nextContent: current, actor: "bot", mode: "reinject" });
      if (guarded.ok && guarded.violations.length > 0) {
        await writeInside(root, relPath, guarded.content);
        lastKnownMemory.set(full, guarded.content);
        console.warn(`[memory-guard] Restored ${guarded.violations.length} owner-locked line(s) in ${slug}/${relPath}`);
        recordAudit({
          botSlug: slug,
          action: "memory.owner_lock.restore",
          target: relPath,
          status: "ok",
          details: { repaired: true, count: guarded.violations.length },
        });
        return;
      }
    }
    lastKnownMemory.set(full, current);
  }

  /** Rewrites a Bot's instructions when its memory changed, so a fresh session sees the new snapshot. */
  function startMemoryWatcher() {
    const seen = new Map<string, string>();
    let busy = false;
    let pending = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const reconcile = async () => {
      if (busy) {
        pending = true;
        return;
      }
      busy = true;
      try {
        await reconcileOwnerLocksOnDisk(appDir, "shared-memory.md", "shared").catch(() => {});
        const [bots, settings] = await Promise.all([rosterBots(), getSettings()]);
        let threadsById: Map<string, string | null> | null = null;
        if (bots.some((bot) => bot.adopted && bot.mainThreadId) && typeof shellThreads === "function") {
          const threads = await shellThreads(false).catch(() => null);
          if (Array.isArray(threads)) {
            threadsById = new Map(
              threads.map((thread) => {
                const wt = (thread as BotThread & { worktreePath?: string | null }).worktreePath;
                return [thread.id, typeof wt === "string" && wt.trim() ? wt : null] as const;
              }),
            );
          }
        }
        const adoptedRecords = bots.some((bot) => bot.adopted) ? await readAdopted(botsRoot).catch(() => []) : [];
        const adoptedBySlug = new Map(adoptedRecords.map((entry) => [entry.slug, entry]));
        const mirrorFileKind = async (dir: string, name: string) => {
          const full = path.join(dir, name);
          const stat = await fs.lstat(full).catch(() => null);
          if (!stat) return "missing";
          if (stat.isSymbolicLink()) return "symlink";
          if (!stat.isFile()) return "other";
          const text = await readTextIfExists(full).catch(() => "");
          return locateManaged(text, undefined, { allowFencedTail: false }) ? "managed" : "unmanaged";
        };
        const mirrorSignaturePart = async (bot: Bot, activeWorktree: ActiveWorktreeOption) => {
          if (!bot.adopted) return "";
          const activePath = activeWorktree.resolved ? (activeWorktree.path ?? "") : "";
          const mirrorDir = activePath ? await resolveAllowedMirrorDir(bot.workspaceRoot, activePath) : null;
          if (!mirrorDir) return `|wt:${activePath}`;
          const [claudeKind, codexKind, mirrorAgents] = await Promise.all([
            mirrorFileKind(mirrorDir, CLAUDE_FILE),
            mirrorFileKind(mirrorDir, CODEX_FILE),
            projectAgentsMd(mirrorDir).catch(() => ""),
          ]);
          const recordedMirror = adoptedBySlug.get(bot.slug)?.mirrors?.find((m) => samePath(m.dir, mirrorDir));
          let skippedTracked = "";
          if (recordedMirror?.files.some((f) => f.mode === "skipped")) {
            const currentGit = await gitRepo(mirrorDir).catch(() => undefined);
            if (currentGit === undefined) skippedTracked = "?";
            else if (currentGit) {
              const trackedNow = await trackedPaths(mirrorDir, [CLAUDE_FILE, CODEX_FILE]).catch(() => null);
              skippedTracked = trackedNow ? [...trackedNow].sort().join(",") : "?";
            }
          }
          return `|wt:${mirrorDir}|c:${claudeKind}|x:${codexKind}|t:${skippedTracked}|a:${mirrorAgents}`;
        };
        for (const bot of bots) {
          try {
            await reconcileOwnerLocksOnDisk(bot.dataDir, "memory/MEMORY.md", bot.slug).catch(() => {});
            const snapshot = await readSnapshot({ botDir: bot.dataDir, sharedFile: sharedMemoryFile });
            const activeWorktree: ActiveWorktreeOption = !bot.adopted || !bot.mainThreadId
              ? { resolved: true, path: null }
              : threadsById && threadsById.has(bot.mainThreadId)
                ? { resolved: true, path: threadsById.get(bot.mainThreadId) ?? null }
                : { resolved: false };
            // Standing instructions change the room left for memory, even if memory itself didn't change.
            const agentsPath = path.join(bot.workspaceRoot, bot.adopted ? CODEX_FILE : "AGENTS.md");
            if (!bot.adopted && !existsSync(agentsPath)) {
              await withFileLock(agentsPath, () => recoverDisplacedAgentsMd(bot.workspaceRoot)).catch(() => {});
            }
            const agents = await readTextIfExists(agentsPath);
            const parts = splitManaged(agents);
            const custom = parts ? `${parts.prefix}${parts.custom}` : agents;
            const buildSignature = async () => memorySignature(snapshot) + (bot.adopted
              ? createHash("sha256")
                  .update(custom)
                  .update(await projectAgentsMd(bot.workspaceRoot))
                  .update(await readTextIfExists(path.join(bot.dataDir, ADOPTED_INSTRUCTIONS)))
                  .update(await mirrorSignaturePart(bot, activeWorktree))
                  .digest("hex")
              : createHash("sha256").update(custom).digest("hex"));
            const signature = await buildSignature();
            if (!mirrorRetryNeeded.has(bot.slug) && seen.get(bot.slug) === signature) continue;
            await writeAgentsMd(bot, settings, snapshot, { activeWorktree });
            if (mirrorRetryNeeded.has(bot.slug)) seen.delete(bot.slug);
            else seen.set(bot.slug, await buildSignature());
          } catch (error) {
            if (db.raw?.isOpen === false && (error as NodeJS.ErrnoException | null)?.code === "ERR_INVALID_STATE") return;
            console.error(`refreshing ${bot.slug}'s memory snapshot failed`, error);
          }
        }
      } catch (error) {
        if (db.raw?.isOpen === false && (error as NodeJS.ErrnoException | null)?.code === "ERR_INVALID_STATE") return;
        console.error("refreshing memory snapshots failed", error);
      } finally {
        busy = false;
        if (pending) {
          pending = false;
          void reconcile();
        }
      }
    };

    const schedule = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void reconcile();
      }, 250);
      debounceTimer.unref?.();
    };

    let watching = false;
    // On Windows a recursive watch holds directory handles, so moving a Bot to trash can fail.
    if (process.platform !== "win32") {
      try {
        // Out of inotify instances (Linux allows 128 per user by default), a plain watch throws but a recursive one says nothing.
        watch(botsRoot, () => {}).close();
        const rootWatcher = watch(botsRoot, { recursive: true }, (_event, filename) => {
          const normalized = filename ? String(filename).replace(/\\/g, "/") : "";
          // The roster cache checks file stamps on every read anyway; this just drops it sooner.
          if (!normalized || /(?:^|\/)(?:bot\.json|adopted\.json|main-bot\.json)$/.test(normalized)) mainBots.invalidate();
          if (normalized && (normalized === ".botapp/shared-memory.md" || normalized === ".botapp/main-bot.json" || (!normalized.startsWith(".botapp/") && isAllowedSyncPath(normalized)))) {
            if (Date.now() - (localOnlyWriteAt.get(normalized) ?? 0) >= 1_500) scheduleSync();
          }
          if (!normalized || /(?:memory|AGENTS\.override\.md|AGENTS\.md|INSTRUCTIONS\.md|shared-memory\.md)/i.test(normalized)) {
            schedule();
          }
        });
        rootWatcher.on("error", () => {
          watching = false;
          rootWatcher.close();
        });
        rootWatcher.unref();
        watching = true;
      } catch {
        // Recursive notifications are unavailable on some filesystems.
      }
    }

    // Reconcile adopted projects outside botsRoot or missed notifications. Startup already refreshes every Bot.
    // Once a minute while watching, every 3 s while not.
    let ticks = 0;
    const fallback = setInterval(() => {
      if (!watching || ++ticks % 20 === 0) void reconcile();
    }, 3_000);
    fallback.unref();
  }

  const importingSlugs = new Set<string>();
  let botCreateQueue: Promise<unknown> = Promise.resolve();
  function withBotCreateLock<T>(fn: () => Promise<T>): Promise<T> {
    const result = botCreateQueue.then(fn);
    botCreateQueue = result.catch(() => {});
    return result;
  }

  /** A slug no Bot uses yet: not a folder in BOTS_ROOT, and not a Bot made from a project. */
  async function freeSlug(name: string) {
    const base = slugify(name);
    const adopted = new Set((await readAdopted(botsRoot)).map((entry) => entry.slug));
    let slug = base;
    let n = 2;
    while (existsSync(path.join(botsRoot, slug)) || adopted.has(slug)) slug = `${base}-${n++}`;
    return slug;
  }

  async function createBot(input: NewBot) {
    return withBotCreateLock(() => createBotUnlocked(input));
  }

  async function createBotUnlocked(input: NewBot, seed?: (bot: Bot) => Promise<void>) {
    const { metadataPatch, policyPatch, hasPolicyChanges } = splitBotPatch(input);
    const cleaned = objectAvatarPatch(colorPatch(metadataPatch as NewBot));
    // Validate before the folder exists: a too-long seed must not leave an orphan Bot behind.
    if (typeof cleaned.instructions === "string" && cleaned.instructions.trim()) {
      const textError = instructionTextError(cleaned.instructions) ?? instructionTextError(sanitizeInstructions(cleaned.instructions).trim());
      if (textError) throw Object.assign(new Error(textError), { status: 400 });
    }
    // Its AGENTS.md is written from the settings: an unreadable settings.json fails here, before the Bot exists.
    await getSettings();
    const picture = cleaned.avatarImage == null ? null : await decodeAvatarImage(cleaned.avatarImage);
    const petdex = cleaned.avatarPetdex == null ? null : await decodePetdexSheet(cleaned.avatarPetdex);
    const animation = cleaned.avatarAnimation == null ? null : await decodeAvatarAnimation(cleaned.avatarAnimation, cleaned.avatarCrop);
    if (petdex && !picture) throw Object.assign(new Error("A Petdex pet needs its still picture"), { status: 400 });
    if (animation && !picture) throw Object.assign(new Error("An animated avatar needs its still picture"), { status: 400 });
    const slug = await freeSlug(cleaned.name ?? "bot");
    const dir = botDir(slug);
    const previousMain = cleaned.primary ? (await mainBots.list()).find((entry) => entry.primary)?.slug ?? null : null;
    await fs.mkdir(botsRoot, { recursive: true });
    await fs.mkdir(dir);
    importingSlugs.add(slug);
    let policyWritten = false;
    let createdInRegistry = false;
    let createdBot: Bot;
    try {
      await fs.mkdir(path.join(dir, "memory"), { recursive: true });
      await fs.mkdir(path.join(dir, "library"), { recursive: true });
      const mem = path.join(dir, "memory", "MEMORY.md");
      if (!existsSync(mem)) await writeInside(dir, "memory/MEMORY.md", `# ${cleaned.name} memory\n\n`);
      const log = path.join(dir, "memory", "log.md");
      if (!existsSync(log)) await writeInside(dir, "memory/log.md", `# Work log\n\n`);
      if (!existsSync(sharedMemoryFile)) await writeInside(appDir, "shared-memory.md", "# Shared facts (all Bots)\n\n");
      const priorInstanceId = readStoredOpenTasksInstanceId(slug);
      rotateOpenTasksInstanceId(slug);
      await cleanupBotOpenTasksFiles(slug, priorInstanceId);
      if (hasPolicyChanges) {
        await policyStore.set(slug, policyPatch);
        policyWritten = true;
      }
      createdInRegistry = true;
      const savedBot = await mainBots.save(slug, {
        name: cleaned.name,
        label: cleaned.label ?? "",
        shape: cleaned.shape ?? "sphere",
        color: cleaned.color ?? "teal",
        ...(cleaned.material !== undefined ? { material: cleaned.material } : {}),
        ...(cleaned.avatarDefinition ? { avatarDefinition: cleaned.avatarDefinition } : {}),
        ...(petdex ? { avatarPetdex: await storeAvatarImage({ workspaceRoot: dir, slug }, petdex) } : {}),
        ...(picture ? { avatarImage: await storeAvatarImage({ workspaceRoot: dir, slug }, picture) } : {}),
        ...(animation ? { avatarAnimation: await storeAvatarMedia({ workspaceRoot: dir, slug }, "webp", animation) } : {}),
        section: cleaned.section ?? null,
        pinned: Boolean(cleaned.pinned),
        hidden: false,
        primary: Boolean(cleaned.primary),
        notifications: true,
        projectId: null,
        mainThreadId: null,
        model: cleaned.model ?? null,
        createdAt: new Date().toISOString(),
      }, { create: true });
      const bot = await withBotPolicy(savedBot);
      // The Bot's folder and managed block exist now; seed the owner's part before T3 starts a session.
      if (typeof cleaned.instructions === "string" && cleaned.instructions.trim()) await writeBotInstructions(bot, cleaned.instructions);
      // Make the Bot folder a Git repo with an initial commit so T3's native ThreadHandoff works out of the box.
      await ensureBotGitRepo(dir).catch(() => {});
      const targetEnv = typeof (cleaned as { environmentId?: unknown }).environmentId === "string"
        ? String((cleaned as { environmentId?: unknown }).environmentId).trim()
        : "";
      const localId = await localEnvironmentId().catch(() => null);
      if (targetEnv && targetEnv !== "local" && targetEnv !== localId) {
        const { machines: list } = await listMachines({ maxAge: 5_000 });
        const settings = await settingsOrDefaults();
        const runtimeMode = settings.autoReview === false ? "full-access" : "auto";
        const remote = await createRemoteBotOnEnvironment({
          pool: environmentPool,
          targetEnvironmentId: targetEnv,
          bot: { name: bot.name },
          modelSelection: bot.model,
          runtimeMode,
          workspaceRoot: dir,
          machines: list,
        });
        const updated = await saveBot(slug, remotePlacementPatch({
          environmentId: targetEnv,
          projectId: remote.projectId,
          mainThreadId: remote.mainThreadId,
          policy: "portable",
        }));
        await writeMcpConfig(dir, slug, undefined, updated.executorApproval, { environmentId: targetEnv, projectId: remote.projectId }).catch(() => {});
        importingSlugs.delete(slug);
        return updated;
      }
      // Skills and memory land before the provisioner sees the Bot, so T3 never starts on a half-copied skill.
      if (seed) await seed(bot);
      createdBot = bot;
      importingSlugs.delete(slug);
    } catch (error) {
      // Roll back completely: the reservation holds until the folder is actually gone, so nothing picks up a half-created Bot.
      let dirRemoved = false;
      try {
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
        dirRemoved = !existsSync(dir);
        if (policyWritten) await policyStore.remove(slug).catch(() => {});
        await untrustInCodex(dir).catch(() => {});
        if (createdInRegistry) {
          mainBots.invalidate();
          const currentMain = await readJson(path.join(botsRoot, ".botapp", "main-bot.json"), null);
          if (previousMain && currentMain?.slug === slug) await mainBots.select(previousMain).catch(() => {});
          else await mainBots.list().catch(() => {});
        }
      } finally {
        if (dirRemoved) importingSlugs.delete(slug);
      }
      throw error;
    }
    await runProvisionerNow();
    return (await getBot(slug)) ?? createdBot;
  }

  /** This machine's T3 projects that could become Bots: not already a Bot, and not inside the Bots folder. */
  async function adoptableProjects() {
    const [projects, bots] = await Promise.all([t3Projects(), listBots()]);
    const taken = (project: T3ProjectRow) =>
      bots.some((bot) => bot.projectId === project.id || samePath(bot.workspaceRoot, project.workspaceRoot!))
      || within(botsRoot, project.workspaceRoot!);
    return Promise.all(projects.filter((project) => !taken(project)).map(async (project) => ({
      id: project.id,
      title: project.title ?? path.basename(project.workspaceRoot!),
      workspaceRoot: project.workspaceRoot!,
      environmentId: LOCAL_ENVIRONMENT,
      archived: Boolean(project.archivedAt),
      exists: existsSync(project.workspaceRoot!),
      git: await gitRepo(project.workspaceRoot!).then((repo) => Boolean(repo), () => false),
    })));
  }

  /**
   * Makes a Bot of an existing T3 project, in place: the Bot works in the project's folder and reuses
   * its T3 project, and either one of its threads (history included) or a new one as its main thread.
   */
  async function adoptProject(rawInput: AdoptRequest) {
    const { metadataPatch, policyPatch, hasPolicyChanges } = splitBotPatch(rawInput);
    let input = metadataPatch as AdoptRequest;
    const projectId = typeof input.projectId === "string" ? input.projectId : "";
    const threadId = typeof input.threadId === "string" && input.threadId ? input.threadId : null;
    const requestedEnv = typeof input.environmentId === "string" ? input.environmentId.trim() : "";
    const localId = await localEnvironmentId().catch(() => null);
    if (requestedEnv && requestedEnv !== "local" && requestedEnv !== localId) {
      input = objectAvatarPatch(colorPatch(input));
      const picture = input.avatarImage == null ? null : await decodeAvatarImage(input.avatarImage);
      const petdex = input.avatarPetdex == null ? null : await decodePetdexSheet(input.avatarPetdex);
      const animation = input.avatarAnimation == null ? null : await decodeAvatarAnimation(input.avatarAnimation, input.avatarCrop);
      if (petdex && !picture) throw Object.assign(new Error("A Petdex pet needs its still picture"), { status: 400 });
      if (animation && !picture) throw Object.assign(new Error("An animated avatar needs its still picture"), { status: 400 });
      const [{ machines: list }, bots, settings] = await Promise.all([listMachines({ maxAge: 5_000 }), listBots(), settingsOrDefaults()]);
      const runtimeMode = settings.autoReview === false ? "full-access" : "auto";
      return adoptRemoteProject({
        pool: environmentPool,
        environmentId: requestedEnv,
        projectId,
        threadId,
        name: typeof input.name === "string" ? input.name : undefined,
        machines: list,
        existingAdopted: takenProjects(bots, localId),
        modelSelection: input.model,
        runtimeMode,
        register: async (adoption) => {
          const slug = await freeSlug(adoption.project.title);
          const dir = botDir(slug);
          await fs.mkdir(path.join(dir, "memory"), { recursive: true });
          await fs.mkdir(path.join(dir, "library"), { recursive: true });
          await writeInside(dir, "memory/MEMORY.md", `# ${adoption.project.title} memory\n\n`);
          const priorInstanceId = readStoredOpenTasksInstanceId(slug);
          rotateOpenTasksInstanceId(slug);
          await cleanupBotOpenTasksFiles(slug, priorInstanceId);
          if (hasPolicyChanges) await policyStore.set(slug, policyPatch);
          const saved = await withBotPolicy(await mainBots.save(slug, {
            ...adoption.patch,
            label: input.label ?? "",
            shape: input.shape ?? "sphere",
            color: input.color ?? "teal",
            ...(input.material !== undefined ? { material: input.material } : {}),
            ...(input.avatarDefinition ? { avatarDefinition: input.avatarDefinition } : {}),
            ...(petdex ? { avatarPetdex: await storeAvatarImage({ workspaceRoot: dir, slug }, petdex) } : {}),
            ...(picture ? { avatarImage: await storeAvatarImage({ workspaceRoot: dir, slug }, picture) } : {}),
            ...(animation ? { avatarAnimation: await storeAvatarMedia({ workspaceRoot: dir, slug }, "webp", animation) } : {}),
            section: input.section ?? null,
            pinned: Boolean(input.pinned),
            hidden: false,
            primary: Boolean(input.primary),
            notifications: true,
            model: input.model ?? null,
            createdAt: new Date().toISOString(),
          }, { create: true }));
          await writeMcpConfig(dir, slug, undefined, saved.executorApproval, { environmentId: requestedEnv, projectId: adoption.project.id }).catch(() => {});
          scheduleSync();
          return saved;
        },
      });
    }
    const project = (await t3Projects()).find((candidate) => candidate.id === projectId);
    if (!project) throw Object.assign(new Error("That T3 project isn't on this machine."), { status: 404 });
    const dir = project.workspaceRoot!;
    const bots = await listBots();
    if (bots.some((bot) => bot.projectId === project.id || samePath(bot.workspaceRoot, dir))) {
      throw Object.assign(new Error("That project is already a Bot."), { status: 409 });
    }
    if (within(botsRoot, dir)) throw Object.assign(new Error("Projects in the Bots folder are Bots already."), { status: 409 });
    const [realDir, realOpenTasksDir] = await Promise.all([
      realpathDeepest(dir),
      realpathDeepest(effectiveOpenTasksDir),
    ]);
    if (pathsOverlap(dir, effectiveOpenTasksDir) || pathsOverlap(realDir, realOpenTasksDir)) {
      throw Object.assign(
        new Error("That folder overlaps Threebot's internal open-tasks storage and can't be adopted as a Bot."),
        { status: 409 },
      );
    }
    if (!(await fs.stat(dir).then((stat) => stat.isDirectory(), () => false))) {
      throw Object.assign(new Error("That project's folder isn't on this machine."), { status: 409 });
    }
    let adoptedThreadWorktree: string | null = null;
    if (threadId) {
      const thread = (await shellThreads(false)).find((candidate) => candidate.id === threadId) as (BotThread & { worktreePath?: string | null }) | undefined;
      if (!thread || thread.projectId !== project.id) throw Object.assign(new Error("That thread isn't in this project."), { status: 400 });
      if (thread.worktreePath && !samePath(thread.worktreePath, dir)) {
        const realWorktree = await fs.realpath(thread.worktreePath).catch(() => null);
        if (!realWorktree || !samePath(realWorktree, realDir)) {
          const allowedMirror = await resolveAllowedMirrorDir(dir, thread.worktreePath);
          if (!allowedMirror) {
            throw Object.assign(new Error("That thread works in a separate worktree. Pick a thread in the project's own folder, or start a new conversation."), { status: 400 });
          }
          if (await isMirrorClaimedByAnotherBot(allowedMirror, "", await readAdopted(botsRoot))) {
            throw Object.assign(new Error("That thread's directory is already used by another Bot. Pick another thread or start a new conversation."), { status: 409 });
          }
          adoptedThreadWorktree = allowedMirror;
        }
      }
    }
    input = objectAvatarPatch(colorPatch(input));
    const picture = input.avatarImage == null ? null : await decodeAvatarImage(input.avatarImage);
    const petdex = input.avatarPetdex == null ? null : await decodePetdexSheet(input.avatarPetdex);
    const animation = input.avatarAnimation == null ? null : await decodeAvatarAnimation(input.avatarAnimation, input.avatarCrop);
    if (petdex && !picture) throw Object.assign(new Error("A Petdex pet needs its still picture"), { status: 400 });
    if (animation && !picture) throw Object.assign(new Error("An animated avatar needs its still picture"), { status: 400 });
    const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : (project.title ?? path.basename(dir));
    const slug = await freeSlug(name);
    const git = await gitRepo(dir);
    const { files, createdDirs } = await planAdoption(dir, git);
    const entry: AdoptedBot = { slug, path: dir, environmentId: LOCAL_ENVIRONMENT, projectId: project.id, adoptedAt: new Date().toISOString(), git, files, createdDirs, codexTrust: false };
    // Git ignores the Bot's files before the first one exists, so `git status` never shows them.
    if (git) await writeExcludeBlock(git.exclude, slug, excludePatterns(entry));
    try {
      const data = path.join(dir, ".bot");
      await fs.mkdir(path.join(data, "memory"), { recursive: true });
      await fs.mkdir(path.join(data, "library"), { recursive: true });
      await writeInside(data, "memory/MEMORY.md", `# ${name} memory\n\n`);
      await writeInside(data, "memory/log.md", `# Work log\n\n`);
      if (!existsSync(sharedMemoryFile)) await writeInside(appDir, "shared-memory.md", "# Shared facts (all Bots)\n\n");
      await registerAdopted(botsRoot, entry);
      const priorInstanceId = readStoredOpenTasksInstanceId(slug);
      rotateOpenTasksInstanceId(slug);
      await cleanupBotOpenTasksFiles(slug, priorInstanceId);
      if (hasPolicyChanges) await policyStore.set(slug, policyPatch);
      const savedAdopted = await mainBots.save(slug, {
        name,
        label: input.label ?? "",
        shape: input.shape ?? "sphere",
        color: input.color ?? "teal",
        ...(input.material !== undefined ? { material: input.material } : {}),
        ...(input.avatarDefinition ? { avatarDefinition: input.avatarDefinition } : {}),
        ...(petdex ? { avatarPetdex: await storeAvatarImage({ workspaceRoot: dir, slug }, petdex) } : {}),
        ...(picture ? { avatarImage: await storeAvatarImage({ workspaceRoot: dir, slug }, picture) } : {}),
        ...(animation ? { avatarAnimation: await storeAvatarMedia({ workspaceRoot: dir, slug }, "webp", animation) } : {}),
        section: input.section ?? null,
        pinned: Boolean(input.pinned),
        hidden: false,
        primary: Boolean(input.primary),
        notifications: true,
        projectId: project.id,
        mainThreadId: threadId,
        model: input.model ?? null,
        createdAt: new Date().toISOString(),
      }, { create: true });
      if (adoptedThreadWorktree) {
        await writeAgentsMd(await withBotPolicy(savedAdopted), await settingsOrDefaults(), undefined, {
          activeWorktree: { resolved: true, path: adoptedThreadWorktree },
        });
      }
    } catch (error) {
      // Leave the project as it was found, including any mirrors already persisted.
      const latest = (await readAdopted(botsRoot).catch(() => [])).find((candidate) => candidate.slug === slug) ?? entry;
      await undoAdoption(latest).catch((undoError) => console.error(`undoing ${slug}'s adoption failed`, undoError));
      await fs.rm(path.join(dir, ".bot"), { recursive: true, force: true });
      throw error;
    }
    console.log(`bots: made ${slug} from the project at ${dir}${threadId ? " with its existing thread" : ""}`);
    await runProvisionerNow();
    return (await getBot(slug))!;
  }

  /** Everything but the archive: the Bot's files and exclude lines, Codex trust, and its registry entry. */
  async function undoAdoption(entry: AdoptedBot) {
    // The copies Threebot projected are taken away first: `.bot/` is archived next, and the copies outlive it.
    await cleanupAdoptedSkills({ entry }).catch((error) => console.error(`removing ${entry.slug}'s skill copies failed`, error));
    await undoAdoptionFiles(entry);
    if (entry.codexTrust) await untrustInCodex(entry.path);
    await unregisterAdopted(botsRoot, entry.slug);
  }

  function forgetBotMcpTracking(slug: string, projectId?: string | null) {
    setBrowserTools(slug, null);
    failedLocalT3Syncs.delete(slug);
    botsWithExtraBridgeServers.delete(slug);
    if (projectId) {
      for (const key of [...botMcpFingerprints.keys()]) {
        if (key.endsWith(`:${projectId}`)) botMcpFingerprints.delete(key);
      }
    }
  }

  /** Reads the server names Threebot previously recorded in `.bot/mcp-t3.json`, symlink-safely. */
  async function readT3ManagedMcpMarker(dir: string): Promise<string[] | null> {
    try {
      const target = await assertInside(dir, T3_MANAGED_MCP_FILE, { allowRoot: false, rejectSymlinks: true, mustExist: true });
      const info = await fs.lstat(target);
      if (!info.isFile()) return null;
      const parsed = JSON.parse(await fs.readFile(target, "utf8")) as { managedServers?: unknown };
      if (!Array.isArray(parsed?.managedServers)) return null;
      const names = parsed.managedServers.filter((name): name is string => typeof name === "string" && name.length > 0);
      return names.length > 0 ? names : null;
    } catch {
      return null;
    }
  }

  /**
   * "Turn back into a plain project": the project, its T3 project and its threads stay as they are; the
   * Bot's files go, and its profile, memory and library are archived under .botapp/adopted-archive/.
   */
  async function releaseAdopted(slug: string) {
    let archive: string | null = null;
    let releasedProject: { environmentId: string | undefined; projectId: string; servers: string[] } | null = null;
    const bots = await mainBots.release(slug, async (bot) => {
      releasing.add(slug);
      try {
        await withFileLock(adoptedLock(slug), async () => {
          // Read the adoption record INSIDE adoptedLock so any in-flight mirror sync that just finished
          // persisting a new mirror is included in cleanup.
          const entry = (await readAdopted(botsRoot)).find((candidate) => candidate.slug === bot.slug);
          if (!entry) throw Object.assign(new Error("Bot not found"), { status: 404 });
          const targetProjectId = bot.projectId ?? entry.projectId;
          // Capture the exact T3-managed server names (both from `.bot/mcp-t3.json` and any
          // servers registered earlier in this process before a failed rotation) so release cleans
          // up Threebot's entries without deleting unrelated user-owned servers.
          const registeredServers = new Set<string>([
            ...(await readT3ManagedMcpMarker(entry.path) ?? []),
            ...(targetProjectId ? (registeredT3ServersByProject.get(targetProjectId) ?? []) : []),
          ]);
          // Before `.bot/` is archived: the projected copies are Threebot's, and the manifest that names them
          // travels with the archive. A copy edited by hand is left where it is.
          const skills = await cleanupAdoptedSkills({ entry }).catch((error) => {
            console.error(`skills: cleaning ${slug}'s projected copies failed`, error);
            return null;
          });
          if (skills?.preserved.length) console.log(`skills: ${slug} keeps ${skills.preserved.length} skill files that were changed by hand`);
          await undoAdoptionFiles(entry, undefined, { strictMirrors: true });
          if (entry.codexTrust) await untrustInCodex(entry.path);
          archive = await archiveAdoptedData(botsRoot, entry);
          await unregisterAdopted(botsRoot, entry.slug);
          mirrorRetryNeeded.delete(slug);
          const priorInstanceId = readStoredOpenTasksInstanceId(slug);
          rotateOpenTasksInstanceId(slug);
          retireWorkspaceToken(slug);
          await policyStore.remove(slug).catch(() => {});
          await cleanupBotOpenTasksFiles(slug, priorInstanceId);
          forgetBotMcpTracking(slug, targetProjectId);
          if (targetProjectId) {
            registeredT3ServersByProject.delete(targetProjectId);
            releasedProject = {
              environmentId: bot.activeEnvironmentId ?? bot.environmentId,
              projectId: targetProjectId,
              servers: [...registeredServers],
            };
          }
        });
      } finally {
        releasing.delete(slug);
      }
    });
    if (releasedProject && typeof environmentPool?.call === "function") {
      const { environmentId, projectId, servers } = releasedProject;
      await clearBotMcpViaT3({
        pool: environmentPool,
        environmentId,
        projectId,
        servers,
        matchBotUrl: botMcpUrl || undefined,
      }).catch((error) => {
        console.warn(`[mcp] Couldn't clear T3 MCP servers for released project ${projectId}:`, error instanceof Error ? error.message : error);
      });
    }
    console.log(`bots: ${slug} is a plain project again${archive ? `; its memory and library are in ${archive}` : ""}`);
    scheduleSync();
    return { bots: await Promise.all(bots.map(withBotPolicy)), archive };
  }

  async function removeBot(slug: string) {
    const existing = await getBot(slug).catch(() => null);
    const priorInstanceId = readStoredOpenTasksInstanceId(slug);
    const bots = await mainBots.remove(slug);
    rotateOpenTasksInstanceId(slug);
    retireWorkspaceToken(slug);
    await policyStore.remove(slug).catch(() => {});
    await cleanupBotOpenTasksFiles(slug, priorInstanceId);
    mcpTokenBroker.revokeBot(slug);
    forgetBotMcpTracking(slug, existing?.projectId);
    if (existing?.projectId) registeredT3ServersByProject.delete(existing.projectId);
    if (existing?.projectId) {
      void clearBotMcpViaT3({
        pool: environmentPool,
        environmentId: existing.activeEnvironmentId ?? existing.environmentId,
        projectId: existing.projectId,
      }).catch(() => {});
    }
    if (existing?.workspaceRoot) {
      void fileSnapshots.deleteByWorkspace(existing.workspaceRoot).catch(() => {});
    }
    scheduleSync();
    return Promise.all(bots.map(withBotPolicy));
  }

  async function rotateWorkspaceToken(slug: string) {
    const bot = await getBot(slug);
    if (!bot) return null;
    // Read the settings first: an unreadable settings.json must not leave the workspace holding a revoked token.
    const settings = await getSettings();
    db.setMeta(workspaceTokenKey(bot.slug), randomUUID());
    const revokedBroker = mcpTokenBroker.revokeBot(bot.slug);
    // Invalidate cached T3 sync state for the revoked token so a failed T3 write during rotation
    // restores the Antigravity bridge fallback instead of keeping a stale marker pointing at T3.
    forgetBotMcpTracking(bot.slug, bot.projectId);
    await writeAgentsMd(bot, settings);
    // If T3 was unreachable during rotation (including cold-start outages), ensure the rotated token
    // reaches Antigravity via the stdio bridge rather than leaving a stale T3 marker on disk.
    const localId = await localEnvironmentId?.().catch(() => null) ?? null;
    const envId = bot.activeEnvironmentId ?? bot.environmentId;
    const isLocal = !envId || envId === "local" || (localId !== null && envId === localId);
    const syncedAfterRotate = Boolean(bot.projectId && [...botMcpFingerprints.keys()].some((k) => k.endsWith(`:${bot.projectId}`)));
    if (isLocal && !syncedAfterRotate) {
      if (bot.projectId) failedLocalT3Syncs.add(bot.slug);
      await reconcileAntigravityBridge("install");
      await writeT3ManagedMcpMarker(bot.workspaceRoot, null);
    }
    recordAudit({ botSlug: bot.slug, action: "mcp.token.rotate", status: "ok" });
    return { ok: true, revoked: 1 + revokedBroker };
  }

  /** Registers or removes one Bot's My Browser server after its permission changed. */
  async function syncBrowserTools(slug: string) {
    const bot = await getBot(slug);
    if (!bot) return setBrowserTools(slug, null);
    const allowed = await browserAllowed?.(slug);
    if (allowed) setBrowserTools(slug, "pending");
    try {
      await writeAgentsMd(bot, await getSettings());
    } catch (error) {
      // Otherwise it would say it is still setting up, with no way to retry.
      if (allowed) setBrowserTools(slug, "failed");
      throw error;
    }
  }

  async function refreshAllAgentsMd() {
    await mainBots.refreshInstructions();
  }

  return {
    mainBots,
    policyStore,
    openTasksInstanceId,
    getBot,
    listBots,
    rosterBots,
    saveBot,
    selectMainBot: async (slug: string) => {
      const bots = await mainBots.select(slug);
      scheduleSync();
      return Promise.all(bots.map(withBotPolicy));
    },
    removeBot,
    botDir,
    freeSlug,
    importingSlugs,
    withBotCreateLock,
    createBot,
    createBotUnlocked,
    t3Projects,
    adoptableProjects,
    adoptProject,
    releaseAdopted,
    writeMcpConfig,
    writeAgentsMd,
    syncAdoptedThreadInstructions,
    refreshAllAgentsMd,
    syncBrowserTools,
    browserToolsState: (slug: string) => browserTools.get(slug) ?? null,
    instructionsTarget,
    loadInstructions,
    writeBotInstructions,
    saveMemoryFile: guardedSaveMemoryFile,
    startMemoryWatcher,
    workspaceTokenKey,
    workspaceToken,
    resolveMcpAuth,
    rotateWorkspaceToken,
  };
}

export type BotWorkspace = ReturnType<typeof createBotWorkspace>;
