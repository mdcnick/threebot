// Cluster sync, linked machines, T3 ThreadHandoff, Bot failover, context snapshots,
// and background outage monitoring extracted from server/gateway.mts.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { ensureBotGitRepo } from "./bot-git.mts";
import {
  activeEnvironmentOf,
  buildContextSnapshot,
  executeBotFailover,
  pickFailoverTarget,
  writeContextSnapshot,
} from "./bot-placement.mts";
import type { AuditInput } from "./db.mts";
import type { EnvironmentPool } from "./environment-pool.mts";
import { createHandoffService } from "./handoff.mts";
import { createOutageAlerts, type BotWork } from "./machine-alerts.mts";
import { createMachines, remoteNodeOrigin, type Machine, type PeerLink } from "./machines.mts";
import type { Bot, BotPatch } from "./main-bot.mts";
import { createNodeSync, type NodeSync } from "./node-sync.mts";
import type { TailscalePeer } from "./remote-access.mts";
import type { EventStream } from "./routes/events.mts";
import type { T3Adapter } from "./t3-adapter.mts";
import { createT3Mcp } from "./t3-mcp.mts";
import { hasProviderReport, parseModelSelection, resolveTargetModel, sameTargetModel, type ModelSelection } from "./target-model.mts";
import type { T3ProviderSummary } from "./t3-setup.mts";
import type { readRoutes } from "./machines.mts";

export interface ClusterNodeSyncDeps {
  botsRoot: string;
  appDir: string;
  vaultFile: string;
  vaultKeyFile: string;
  sessionSecretFile: string;
  onJoined: () => Promise<void>;
  beforeManifest: () => Promise<unknown>;
  applyFile: (rel: string, write: () => Promise<boolean>) => Promise<boolean>;
  /** Called with applied paths after node-sync's file lock is released (e.g. re-projecting shared skills). */
  onApplied?: (paths: string[]) => Promise<unknown> | unknown;
  /** Local T3 environmentId so this host preserves its live bindings on placed Bots at the same epoch. */
  localEnvironmentId?: () => Promise<string | null | undefined>;
  /** Configured remote T3 routes so offline upgrade fallback never treats a paired remote host as local. */
  configuredRoutes?: () => Promise<Record<string, unknown>>;
}

type NodeRemoteAccess = { tailscale?: {
  url?: string | null;
  serving?: boolean;
  dnsName?: string | null;
  enabled?: boolean;
  fromEnv?: boolean;
  running?: boolean;
  savedServe?: { httpsPort: number; dnsName: string | null };
  savedServiceName?: string;
  service?: { url?: string | null; name?: string; enabled?: boolean };
} } | null;

export function primaryNodeAddress(access: NodeRemoteAccess, appUrl: string) {
  const tailscale = access?.tailscale;
  const serveUrl = tailscale?.serving ? remoteNodeOrigin(tailscale.url ?? "") : null;
  if (serveUrl) return serveUrl;

  const configuredUrl = remoteNodeOrigin(appUrl);
  if (!configuredUrl) return null;
  const { hostname, port } = new URL(configuredUrl);
  const host = hostname.replace(/\.$/, "");
  const sameAddress = (other: string | null | undefined) => {
    const origin = remoteNodeOrigin(other ?? "");
    if (!origin) return false;
    const url = new URL(origin);
    return url.hostname.replace(/\.$/, "") === host && url.port === port;
  };
  if (sameAddress(tailscale?.url)) return null; // Serve reports this exact route as inactive.
  const savedServe = tailscale?.savedServe;
  if (savedServe && host.endsWith(".ts.net") && Number(port || 443) === savedServe.httpsPort &&
    (!savedServe.dnsName || host === savedServe.dnsName.toLowerCase().replace(/\.$/, ""))) return null;
  if ((tailscale?.enabled || tailscale?.fromEnv) && host.endsWith(".ts.net")) {
    const localHost = tailscale.dnsName?.toLowerCase().replace(/\.$/, "");
    // A stopped daemon may report neither its name nor a Serve URL. The configured tailnet
    // address still cannot be used to redeem tickets on this node.
    if (tailscale.running !== true && (!localHost || localHost === host)) return null;
    if (tailscale.fromEnv && host === localHost && !tailscale.url) return null;
  }
  // A shared Service can send redemption to a gateway other than the one that minted the ticket.
  const service = tailscale?.service;
  const serviceName = tailscale?.savedServiceName ?? service?.name;
  const sharedName = serviceName?.replace(/^svc:/, "");
  const shared = sameAddress(service?.url) ||
    (sharedName && host.endsWith(".ts.net") && host.split(".")[0] === sharedName);
  return shared ? null : configuredUrl;
}

export function createGatewayNodeSync(deps: ClusterNodeSyncDeps) {
  const nodeSync: NodeSync = createNodeSync({
    botsRoot: deps.botsRoot,
    appDir: deps.appDir,
    vaultFile: deps.vaultFile,
    vaultKeyFile: deps.vaultKeyFile,
    sessionSecretFile: deps.sessionSecretFile,
    onJoined: deps.onJoined,
    beforeManifest: deps.beforeManifest,
    applyFile: deps.applyFile,
    onApplied: deps.onApplied,
    localEnvironmentId: deps.localEnvironmentId,
    configuredRoutes: deps.configuredRoutes,
  });

  function syncAfter<Args extends unknown[], Result>(change: (...args: Args) => Promise<Result>) {
    return async (...args: Args) => {
      const result = await change(...args);
      nodeSync.scheduleSync();
      return result;
    };
  }

  return { nodeSync, syncAfter };
}

export interface GatewayClusterDeps {
  appDir: string;
  t3Url: string;
  port: number;
  version: string;
  appUrl: string;
  landingOnly: boolean;
  secondaryProfile: boolean;
  remoteOnly: boolean;
  getLocalToken: () => string;
  requireLocalT3: () => void;
  checkProfileT3?: () => Promise<unknown>;
  localDescriptor: () => Promise<{ environmentId?: string; label?: string; [key: string]: unknown } | null>;
  localEnvironmentId: () => Promise<string | null>;
  t3Adapter: T3Adapter;
  environmentPool: EnvironmentPool;
  tailscalePeers: () => Promise<TailscalePeer[]>;
  configuredRoutes: () => Promise<Awaited<ReturnType<typeof readRoutes>>>;
  getBot: (slug: string) => Promise<Bot | null>;
  listBots: () => Promise<Bot[]>;
  saveBot: (slug: string, patch: BotPatch) => Promise<Bot>;
  botWorkOn: (environmentId: string) => Promise<BotWork[]>;
  environmentForThread: (threadId: string) => Promise<string | null>;
  remoteAccessStatus: () => Promise<NodeRemoteAccess>;
  settingsOrDefaults: () => Promise<{ autoReview?: boolean; defaultModel?: unknown; locale?: string }>;
  nodeSync: NodeSync;
  events: EventStream;
  recordAudit: (entry: AuditInput) => void;
}

export function createGatewayCluster(deps: GatewayClusterDeps) {
  const {
    appDir,
    t3Url,
    port,
    version,
    appUrl,
    landingOnly,
    secondaryProfile,
    remoteOnly,
    getLocalToken,
    requireLocalT3,
    checkProfileT3,
    localDescriptor,
    localEnvironmentId,
    t3Adapter,
    environmentPool,
    tailscalePeers,
    configuredRoutes,
    getBot,
    listBots,
    saveBot,
    botWorkOn,
    environmentForThread,
    remoteAccessStatus,
    settingsOrDefaults,
    nodeSync,
    events,
    recordAudit,
  } = deps;

  const machines = createMachines({
    appDir,
    t3Url,
    version,
    localDescriptor,
    // Feature-detected: T3 older than 0.1.9 has no links, and Threebot keeps only its direct routes.
    async listLinks() {
      return t3Adapter.listPeerLinks<PeerLink>();
    },
    async pairClient(environmentId) {
      return t3Adapter.pairClient(environmentId);
    },
    tailscalePeers: () => (secondaryProfile ? Promise.resolve([]) : tailscalePeers()),
    onRoutesChanged: (environmentId) => environmentPool.invalidate(environmentId),
    routeFiles: configuredRoutes,
  });

  const handoffService = createHandoffService({
    pool: environmentPool,
    getBot,
    saveBot,
    localEnvironmentId,
  });

  async function selfNodeInfo(): Promise<{ id: string; label: string; url: string }> {
    const [desc, access] = await Promise.all([
      localDescriptor().catch(() => null),
      secondaryProfile ? null : remoteAccessStatus().catch(() => null),
    ]);
    const url = primaryNodeAddress(access, !secondaryProfile && !landingOnly ? appUrl : "") ?? `http://127.0.0.1:${port}`;
    return { id: desc?.environmentId ?? "local", label: desc?.label ?? "Threebot", url };
  }

  async function captureBotSnapshot(slug: string) {
    const bot = await getBot(slug);
    if (!bot) throw Object.assign(new Error("Bot not found"), { status: 404 });
    if (!bot.mainThreadId) return { ok: false, reason: "no main thread" };
    const envId = activeEnvironmentOf(bot, await localEnvironmentId().catch(() => null));
    const projection = await environmentPool.adapter(envId).getThreadProjection(bot.mainThreadId);
    const content = buildContextSnapshot(bot.name, projection);
    await writeContextSnapshot(bot.workspaceRoot, content);
    return { ok: true, bytes: content.length };
  }

  async function handleFailoverBot(slug: string, input: { targetEnvironmentId?: string; userMessage?: string; modelSelection?: unknown }) {
    const bot = await getBot(slug);
    if (!bot) throw Object.assign(new Error("Bot not found"), { status: 404 });
    if (bot.adopted) throw Object.assign(new Error("Adopted project Bots are pinned to their host machine."), { status: 409 });
    const requested = parseModelSelection(input.modelSelection);
    const localId = await localEnvironmentId().catch(() => null);
    const { machines: allMachines } = await machines.list({ maxAge: 5_000 });
    const target = input.targetEnvironmentId
      ? allMachines.find((m) => m.environmentId === input.targetEnvironmentId && m.status === "online" && (m.route === "local" || m.route === "direct"))
      : pickFailoverTarget(bot, allMachines, localId);
    if (!target) throw Object.assign(new Error("No online direct machine is available for failover."), { status: 409 });
    const prevEnvId = activeEnvironmentOf(bot, localId);
    const prevLabel = allMachines.find((m) => m.environmentId === prevEnvId)?.label ?? prevEnvId;
    const settings = await settingsOrDefaults();
    const targetAdapter = environmentPool.adapter(target.local ? "local" : target.environmentId);
    // Read the target's config and projects before creating or launching anything.
    const [cfg, snap] = await Promise.all([
      targetAdapter.call<{ providers?: T3ProviderSummary[] }>("server.getConfig", {}),
      targetAdapter.getShellSnapshot(false),
    ]).catch((cause) => {
      throw Object.assign(new Error(`Couldn't read models or projects from ${target.label}.`), {
        status: 502,
        code: "TARGET_READ_FAILED",
        targetEnvironmentId: target.environmentId,
        targetLabel: target.label,
        cause,
      });
    });
    const providers = hasProviderReport(cfg) ? cfg.providers : undefined;
    const existing = (snap.projects ?? []).find((p) => p.workspaceRoot === bot.workspaceRoot && !p.archivedAt);
    // A pending Bot model (not launched yet) is the user's latest explicit choice and outranks an old project default.
    let pending: ModelSelection | undefined;
    if (!requested && bot.model !== undefined && bot.model !== null) {
      try {
        pending = parseModelSelection(bot.model);
      } catch {
        pending = undefined;
      }
    }
    const modelSelection = resolveTargetModel({
      requested: requested ?? pending,
      existingProjectDefault: existing?.defaultModelSelection,
      providers,
      allowReadyFallback: false,
      targetEnvironmentId: target.environmentId,
      targetLabel: target.label,
    });
    const runtimeMode = settings.autoReview === false ? "full-access" : "auto";
    await ensureBotGitRepo(bot.workspaceRoot).catch(() => {});
    if (existing && !sameTargetModel(existing.defaultModelSelection, modelSelection)) {
      await targetAdapter.call("projects.mutate", {
        type: "project.update",
        commandId: randomUUID(),
        projectId: existing.id,
        defaultModelSelection: modelSelection,
      });
    }
    const result = await executeBotFailover({
      bot,
      targetEnvironmentId: target.environmentId,
      previousLabel: prevLabel,
      targetWorkspaceRoot: bot.workspaceRoot,
      modelSelection,
      runtimeMode,
      userMessage: input.userMessage,
      localId,
      dispatchOnTarget: (cmd) => targetAdapter.dispatch(cmd),
      findOrCreateProject: async (workspaceRoot, title) => {
        if (existing) return existing.id;
        const projectId = randomUUID();
        await targetAdapter.call("projects.mutate", {
          type: "project.create",
          commandId: randomUUID(),
          projectId,
          title,
          workspaceRoot,
          createWorkspaceRootIfMissing: true,
          defaultModelSelection: modelSelection,
        });
        return projectId;
      },
      saveBot,
    });
    recordAudit({ action: "bot.failover", botSlug: slug, threadId: result.threadId, target: target.environmentId, details: { previousEnvironmentId: prevEnvId } });
    // Push updated placementEpoch to online cluster peers immediately.
    void nodeSync.syncAll().catch(() => {});
    return { ...result, target: { environmentId: target.environmentId, label: target.label } };
  }

  const t3Mcp = createT3Mcp({
    baseUrl: t3Url,
    token: getLocalToken,
    file: path.join(appDir, "machines", "t3-mcp.json"),
    fetcher: async (url, init) => {
      requireLocalT3();
      await checkProfileT3?.();
      return fetch(url, init);
    },
  });

  async function machineFor(environmentId: string): Promise<Machine> {
    const machine = (await machines.list()).machines.find((candidate) => candidate.environmentId === environmentId && !candidate.local);
    if (!machine) throw Object.assign(new Error("That machine isn't linked to this T3 Code."), { status: 404 });
    return machine;
  }

  /** A remote thread read through T3's link: its latest messages, or the ones after `after`. */
  async function readLinkedThread(environmentId: string, threadId: string, after: number | null) {
    const read = (cursor: { afterPosition?: number; beforePosition?: number } = {}) =>
      t3Mcp.call("t3_thread_read", { environmentId, threadId, view: "messages", limit: 100, maxCharsPerItem: 20000, runLimit: 1, ...cursor });
    if (after !== null) return read({ afterPosition: after });
    // T3 Code that reads backward answers with the newest messages that fit, and says so with `earlierPosition`.
    // Older versions ignore `beforePosition` (or refuse it) and read forward from the oldest.
    const newest = await read({ beforePosition: 2 ** 31 - 1 }).catch(() => null);
    if (newest && typeof newest === "object" && "earlierPosition" in newest) return newest;
    // No position yet: find the end, then read the tail of the conversation.
    const head = newest ?? await read();
    const count = Number(head?.thread?.itemCount) || 0;
    return count > 200 && head?.hasMore ? read({ afterPosition: count - 200 }) : head;
  }

  const outageAlerts = createOutageAlerts({
    file: path.join(appDir, "machines", "outages.json"),
    log: (line) => console.log(line),
    locale: async () => (await settingsOrDefaults()).locale,
    post: async (mainThreadId, text) => environmentPool.dispatch(await environmentForThread(mainThreadId), {
      type: "message.dispatch",
      threadId: mainThreadId,
      messageId: randomUUID(),
      text,
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      dispatchMode: { type: "queue_after_active" },
    }),
  });

  function startMachineMonitor() {
    let busy = false;
    const tick = async () => {
      if (busy || (!remoteOnly && !getLocalToken())) return;
      busy = true;
      try {
        await outageAlerts.observe((await machines.list({ maxAge: 0 })).machines, botWorkOn);
      } catch (error) {
        console.error("machines: monitor", (error as Error).message);
      } finally {
        busy = false;
      }
    };
    // THREEBOT_MACHINE_POLL_MS is for the disposable fixture; a minute is plenty for real outages.
    const every = Math.max(500, Number(process.env.THREEBOT_MACHINE_POLL_MS) || 60_000);
    setInterval(tick, every).unref();
    setTimeout(tick, Math.min(every, 5_000)).unref();
    // Auto-upgrade full-access T3 peer links to direct routes when T3 advertises `linkClientPairing`.
    if (!secondaryProfile) {
      setTimeout(() => {
        void machines.autoPairEligible().then((upgraded) => {
          if (upgraded.length) {
            console.log(`machines: auto-paired ${upgraded.map((u) => u.environmentId).join(", ")} via T3 peer links`);
            events.emit("machines", { action: "paired" });
          }
        }).catch(() => {});
      }, 8_000).unref();
      // Periodically snapshot portable Bot context and sync cluster peers for unplanned failover readiness.
      const syncTick = async () => {
        const bots = await listBots().catch(() => []);
        for (const bot of bots) {
          if (bot.adopted || !bot.mainThreadId) continue;
          await captureBotSnapshot(bot.slug).catch(() => {});
        }
        await nodeSync.syncAll().catch(() => {});
      };
      setInterval(() => { void syncTick(); }, 5 * 60_000).unref();
    }
  }

  return {
    machines,
    handoffService,
    t3Mcp,
    selfNodeInfo,
    captureBotSnapshot,
    handleFailoverBot,
    machineFor,
    readLinkedThread,
    outageAlerts,
    startMachineMonitor,
  };
}

export type GatewayCluster = ReturnType<typeof createGatewayCluster>;
