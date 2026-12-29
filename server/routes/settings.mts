// Settings store + miscellaneous gateway settings/status/access/usage/telemetry/thread-meta/secret-reveal routes.
import { promises as fs } from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { BETA_DEFAULTS, betaSettings, patchBeta, settleBetaDefaults, type BetaSettings, type SavedSettings } from "../beta.mts";
import { EXTERNAL_MEMORY_DEFAULTS, externalMemorySettings, type ExternalMemorySettings } from "../../shared/external-memory.mts";
import { DEFAULT_IOS_STATUS_BAR_STYLE, isIosStatusBarStyle, normalizeIosStatusBarStyle, type IosStatusBarStyle } from "../../shared/ios-status-bar.mts";
import { normalizeBotBudget, type BotBudgetConfig, type BotSpendBudget } from "../bot-budget.mts";
import type { CodingWork } from "../bot-template.mts";
import { accountsFromBuckets, usageDays } from "../bot-usage.mts";
import { createUsageAccountsReader } from "../usage-accounts.mts";
import { applyChatPermissions } from "../chat-permissions.mts";
import type { AuditInput, ThreebotDb } from "../db.mts";
import { desktopPatch, type Desktop } from "../desktop.mts";
import { forViewer, viewerReach, type createDevServerScanner } from "../dev-servers.mts";
import { onTailnet } from "../exposure.mts";
import { isGithubFeedbackMode, normalizeGithubFeedbackMode, type GithubFeedbackMode } from "../github-feedback.mts";
import { withFileLock } from "../file-lock.mts";
import type { GatewayAuth } from "../gateway-auth.mts";
import { writeJson } from "../gateway-http.mts";
import { localeFromRequest, tr } from "../i18n.mts";
import { normalizeReleaseChannel, parseReleaseChannel, type ReleaseChannel } from "../release.mts";
import { sameOriginRequest } from "../request-origin.mts";
import type { GatewaySecretMasker } from "../secret-mask.mts";
import { normalizeDomain, type createSiteIcons } from "../site-icons.mts";
import type { createThreadMeta } from "../thread-meta.mts";
import type { WatchdogSignal } from "../watchdog.mts";
import { matchLocale } from "../../shared/i18n/locales.mts";
import {
  DEFAULT_THEME_PREFERENCES,
  normalizeThemePreferences,
  patchThemePreferences,
  type ThemePreferences,
} from "../../shared/theme-preferences.mts";
import { createRouter, type SendFn } from "./router.mts";

export type GatewaySettings = {
  userName: string;
  theme: string;
  palette: string;
  accent: string;
  timezone: string;
  autoReview: boolean;
  chatPermissions: boolean;
  rules: { alwaysAsk: string[]; allowWithoutAsking: string[] };
  sections: unknown[];
  defaultModel: unknown;
  avatarDrawingModel: unknown;
  beta: BetaSettings;
  codingWork: CodingWork | null;
  desktop: Desktop | null;
  starReminderDismissed: boolean;
  githubFeedback: GithubFeedbackMode;
  locale: string;
  themePreferences: ThemePreferences;
  updateChannel: ReleaseChannel;
  budgets: BotBudgetConfig | null;
  showToolActivity: boolean;
  /** Settings → Usage: limits above main chats and on mobile Home. */
  showChatLimits: boolean;
  /** Settings → Appearance: `apple-mobile-web-app-status-bar-style` served to iPhone Home Screen apps. */
  iosStatusBarStyle: IosStatusBarStyle;
  /** Opt-in external memory retain; `provider: "none"` is off, which is the default. */
  externalMemory: ExternalMemorySettings;
  [key: string]: unknown;
};

/** Settings → Machines → Where coding work runs, as stored: two machines by id, either may be empty. */
export function codingWorkPatch(value: unknown): CodingWork | null {
  if (value === null) return null;
  const machine = (raw: unknown) => {
    if (raw === null || raw === undefined) return null;
    const candidate = raw as { environmentId?: unknown; label?: unknown };
    if (typeof candidate.environmentId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(candidate.environmentId)) {
      throw Object.assign(new Error("Pick a linked machine"), { status: 400 });
    }
    return {
      environmentId: candidate.environmentId,
      label: String(candidate.label ?? "").replace(/[\r\n`*]/g, " ").trim().slice(0, 80) || "Linked machine",
    };
  };
  if (!value || typeof value !== "object") throw Object.assign(new Error("codingWork must be an object or null"), { status: 400 });
  const work = value as { preferred?: unknown; fallback?: unknown };
  return { preferred: machine(work.preferred), fallback: machine(work.fallback) };
}

function normalizeBudgetsPatch(value: unknown): BotBudgetConfig | null {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error("budgets must be an object or null"), { status: 400 });
  }
  const raw = value as { default?: unknown; bots?: unknown };
  const out: BotBudgetConfig = {};
  if ("default" in raw) {
    out.default = raw.default === null ? null : normalizeBotBudget(raw.default);
  }
  if ("bots" in raw) {
    if (raw.bots === null || raw.bots === undefined) {
      out.bots = {};
    } else if (typeof raw.bots === "object" && !Array.isArray(raw.bots)) {
      const bots: Record<string, BotSpendBudget | null> = {};
      for (const [slug, entry] of Object.entries(raw.bots as Record<string, unknown>)) {
        if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) {
          throw Object.assign(new Error(`Invalid bot slug in budgets: ${slug}`), { status: 400 });
        }
        bots[slug] = entry === null ? null : normalizeBotBudget(entry);
      }
      out.bots = bots;
    } else {
      throw Object.assign(new Error("budgets.bots must be an object"), { status: 400 });
    }
  }
  return out;
}

function normalizeLocalePatch(value: unknown): string {
  if (value === null || value === "" || value === "auto") return "auto";
  if (typeof value !== "string") throw Object.assign(new Error("locale must be a string"), { status: 400 });
  const matched = matchLocale(value);
  if (!matched) throw Object.assign(new Error(`Unsupported locale: ${value}`), { status: 400 });
  return matched;
}

export function createSettingsStore({
  appDir,
  projectsFile,
  defaultUpdateChannel,
  executorConfigured,
  secondaryProfile,
}: {
  appDir: string;
  projectsFile: string;
  defaultUpdateChannel: ReleaseChannel;
  executorConfigured: boolean;
  secondaryProfile: boolean;
}) {
  const settingsPath = path.join(appDir, "settings.json");

  const DEFAULT_SETTINGS: GatewaySettings = {
    userName: "",
    theme: "dark",
    palette: "amoled",
    accent: "bot",
    timezone: "",
    autoReview: true,
    // Requests relayed from the user's other chats and Bots carry their permission (see chat-permissions.mts).
    chatPermissions: true,
    rules: { alwaysAsk: [], allowWithoutAsking: [] },
    sections: [],
    defaultModel: null,
    avatarDrawingModel: null,
    beta: BETA_DEFAULTS,
    codingWork: null,
    desktop: null,
    // The web app's one-time "Star Threebot on GitHub" reminder, once starred or closed.
    starReminderDismissed: false,
    // Settings → General: Bot-suggested GitHub issues for Threebot ("ask" | "background" | "off").
    githubFeedback: "ask",
    locale: "en",
    themePreferences: normalizeThemePreferences(DEFAULT_THEME_PREFERENCES),
    updateChannel: defaultUpdateChannel,
    budgets: null,
    showToolActivity: false,
    showChatLimits: false,
    iosStatusBarStyle: DEFAULT_IOS_STATUS_BAR_STYLE,
    externalMemory: { ...EXTERNAL_MEMORY_DEFAULTS },
  };

  let cachedUpdateChannel: ReleaseChannel = defaultUpdateChannel;

  async function readSavedSettings(): Promise<(SavedSettings & Record<string, unknown>) | undefined> {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(settingsPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      return parsed as SavedSettings & Record<string, unknown>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error(`Threebot couldn't read ${settingsPath}, so it won't save over it. Fix or remove that file, then try again.`, { cause: error });
    }
  }

  function hydrate(saved: (SavedSettings & Record<string, unknown>) | undefined): GatewaySettings {
    const raw = saved ?? {};
    const channel = normalizeReleaseChannel(raw.updateChannel, defaultUpdateChannel);
    cachedUpdateChannel = channel;
    const rawLocale = typeof raw.locale === "string" ? raw.locale : "en";
    const locale = rawLocale === "auto" ? "auto" : (matchLocale(rawLocale) ?? "en");
    return {
      ...DEFAULT_SETTINGS,
      ...raw,
      beta: betaSettings(raw.beta),
      githubFeedback: normalizeGithubFeedbackMode(raw.githubFeedback),
      locale,
      iosStatusBarStyle: normalizeIosStatusBarStyle(raw.iosStatusBarStyle),
      themePreferences: normalizeThemePreferences(raw.themePreferences),
      updateChannel: channel,
      showChatLimits: raw.showChatLimits === true,
      budgets: raw.budgets && typeof raw.budgets === "object" && !Array.isArray(raw.budgets)
        ? (raw.budgets as BotBudgetConfig)
        : null,
      externalMemory: externalMemorySettings(raw.externalMemory),
    };
  }

  async function getSettings(): Promise<GatewaySettings> {
    return hydrate(await readSavedSettings());
  }

  /**
   * For reads that only show or use the settings: an unreadable settings.json falls back to the defaults, so the app
   * still opens and Bots still launch. Anything that saves settings, or writes files from them, uses getSettings and refuses.
   */
  async function settingsOrDefaults(): Promise<GatewaySettings> {
    try {
      return await getSettings();
    } catch {
      return hydrate(undefined);
    }
  }

  /** Keep the "chats can give permissions" block in each provider's global instructions in step with the switch (only when explicitly opted in via THREEBOT_ALLOW_GLOBAL_CONFIG=1). */
  async function syncChatPermissions(enabled: boolean) {
    if (process.env.THREEBOT_ALLOW_GLOBAL_CONFIG !== "1") return;
    for (const result of await applyChatPermissions(enabled !== false)) {
      if (result.error) console.error(`chat permissions: couldn't update ${result.file}: ${result.error}`);
      else if (result.changed) console.log(`chat permissions: ${enabled !== false ? "added to" : "removed from"} ${result.file}`);
    }
  }

  async function initStartupSettings() {
    let saved: (SavedSettings & Record<string, unknown>) | undefined;
    let readable = true;
    try {
      saved = await readSavedSettings();
    } catch (error) {
      readable = false;
      console.error("settings: leaving unreadable settings.json untouched", error);
    }
    const settled = readable ? await settleBetaDefaults(saved, { projectsFile, executorConfigured }) : null;
    if (settled) await writeJson(settingsPath, settled);

    try {
      const startupSettings = await getSettings();
      await syncChatPermissions(startupSettings.chatPermissions);
    } catch (error) {
      console.error("settings: couldn't read settings at startup; skipping chat-permission sync", error);
    }
  }

  async function setUpdateChannel(channelInput: unknown): Promise<ReleaseChannel> {
    let channel: ReleaseChannel;
    try {
      channel = parseReleaseChannel(channelInput);
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { status: 400 });
    }
    await withFileLock(settingsPath, async () => {
      const current = await getSettings();
      const next: GatewaySettings = { ...current, updateChannel: channel };
      await writeJson(settingsPath, next);
      cachedUpdateChannel = channel;
    });
    return channel;
  }

  async function resolveLocale(req?: IncomingMessage): Promise<string> {
    const settings = await settingsOrDefaults();
    return localeFromRequest(req, settings.locale);
  }

  return {
    settingsPath,
    readSavedSettings,
    getSettings,
    settingsOrDefaults,
    syncChatPermissions,
    initStartupSettings,
    setUpdateChannel,
    getUpdateChannel: (): ReleaseChannel => cachedUpdateChannel,
    resolveLocale,
    projectsOn: async () => (await settingsOrDefaults()).beta.projects,
    profilesOn: async () => secondaryProfile || (await settingsOrDefaults()).beta.profiles,
  };
}

export type SettingsStore = ReturnType<typeof createSettingsStore>;

export function createSettingsRoutes({
  settingsStore,
  auth,
  botsRoot,
  remoteOnly,
  hasLocalToken,
  executorPublicUrl,
  executorConfigured = false,
  watchdogNotices,
  db,
  recordAudit,
  devServers,
  telemetry,
  usagePass,
  t3rpc,
  withTimeout,
  siteIcons,
  threadPreviews,
  threadMeta,
  secretMasker,
  onProjectsDisabled,
  onSettleBotsEnabled,
  onProfilesToggled,
  onGithubFeedbackChanged,
  onAgentsMdChanged,
  isHttps,
  send,
  readBody,
  requireJson,
}: {
  settingsStore: SettingsStore;
  auth: GatewayAuth;
  botsRoot: string;
  remoteOnly: boolean;
  hasLocalToken: () => boolean;
  executorPublicUrl: () => Promise<string | null>;
  /** Whether this gateway has an Executor at all, on or off: Settings → Apps offers its switch only then. */
  executorConfigured?: boolean;
  watchdogNotices: Map<string, WatchdogSignal>;
  db: ThreebotDb;
  recordAudit: (entry: AuditInput) => void;
  devServers: ReturnType<typeof createDevServerScanner>;
  telemetry: {
    status: () => Promise<unknown>;
    setEnabled: (enabled: unknown) => Promise<unknown>;
    preview: () => Promise<unknown>;
    resetId: () => Promise<unknown>;
  };
  usagePass: {
    readonly lastPassAt: number;
    refresh: () => Promise<unknown>;
    rows: (opts: { days: number; timeZone: string }) => Promise<unknown>;
  };
  t3rpc: () => Promise<{ call: (tag: string, payload: Record<string, unknown>) => Promise<unknown> }>;
  withTimeout: <T>(promise: Promise<T>, ms: number, message: string) => Promise<T>;
  siteIcons: ReturnType<typeof createSiteIcons>;
  threadPreviews: (stamps: unknown) => Promise<unknown>;
  threadMeta: ReturnType<typeof createThreadMeta>;
  secretMasker: GatewaySecretMasker;
  onProjectsDisabled: () => void;
  onSettleBotsEnabled: () => void;
  onProfilesToggled: () => Promise<void>;
  onGithubFeedbackChanged?: (mode: GithubFeedbackMode) => void;
  onAgentsMdChanged: () => Promise<void>;
  isHttps: (req: IncomingMessage) => boolean;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
}) {
  const router = createRouter();

  router.get("/api/dev-servers", async ({ req, res }) => {
    return send(res, 200, forViewer(await devServers(), viewerReach(req, { tailnet: onTailnet(req, auth.exposure) })), { "cache-control": "no-store" });
  });

  router.any("/api/config", async ({ req, res }) => {
    return send(res, 200, {
      botsRoot,
      accessLogout: Boolean(process.env.CF_ACCESS_TEAM_DOMAIN) && !onTailnet(req, auth.exposure),
      executorUrl: await executorPublicUrl(),
      executorConfigured,
      // Bots are never sandboxed by Threebot, whatever THREEBOT_SANDBOX_MODE says (sandbox.mts).
      sandbox: "none",
      needsT3Setup: !remoteOnly && !hasLocalToken(),
    });
  });

  router.get("/api/watchdog", ({ res }) => {
    return send(res, 200, Object.fromEntries(watchdogNotices), { "cache-control": "no-store" });
  });

  router.get("/api/audit", ({ res, url }) => {
    const botSlug = url.searchParams.get("bot") ?? undefined;
    const limit = Number(url.searchParams.get("limit") ?? 100);
    const beforeId = url.searchParams.get("beforeId");
    return send(res, 200, { entries: db.listAudit({ botSlug, limit, beforeId: beforeId ? Number(beforeId) : undefined }) }, { "cache-control": "no-store" });
  });

  router.get("/api/access", async ({ res }) => {
    return send(res, 200, await auth.accessStatus());
  });

  router.put("/api/access/password", async ({ req, res }) => {
    const { password } = await readBody(req, 4096);
    await auth.remoteAccess.setPassword(password ?? null);
    // Everyone signs in again with the new password, open connections included; this browser gets a fresh session now.
    await auth.rotateSessionSecret();
    auth.dropUpgraded();
    const secure = isHttps(req) ? "; Secure" : "";
    return send(
      res,
      200,
      await auth.accessStatus(),
      password ? { "set-cookie": `${auth.cookieName}=${auth.makeSession()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 3600}${secure}` } : {},
    );
  });

  router.post("/api/access/tailscale", async ({ req, res }) => {
    const { on } = await readBody(req, 1024);
    if (on) await auth.remoteAccess.tailscaleOn(); else await auth.remoteAccess.tailscaleOff();
    return send(res, 200, await auth.accessStatus());
  });

  router.post("/api/access/tunnel", async ({ req, res }) => {
    const { on } = await readBody(req, 1024);
    if (on) await auth.remoteAccess.tunnelOn(); else await auth.remoteAccess.tunnelOff();
    return send(res, 200, await auth.accessStatus());
  });

  router.get("/api/telemetry", async ({ res }) => send(res, 200, await telemetry.status(), { "cache-control": "no-store" }));
  router.put("/api/telemetry", async ({ req, res }) => send(res, 200, await telemetry.setEnabled((await readBody(req)).enabled)));
  router.get("/api/telemetry/preview", async ({ res }) => send(res, 200, await telemetry.preview(), { "cache-control": "no-store" }));
  router.post("/api/telemetry/reset-id", async ({ res }) => send(res, 200, await telemetry.resetId()));

  const usageAccounts = createUsageAccountsReader({
    summary: async (params) => await withTimeout(
      (await withTimeout(t3rpc(), 10000, "T3 timed out")).call("server.getUsageSummary", params),
      15000,
      "T3 timed out",
    ) as { buckets?: unknown } | null,
    toAccounts: accountsFromBuckets,
  });

  router.any(/^\/api\/usage\/(bots|accounts)$/, async ({ req, res, url, path: p }) => {
    if (req.method !== "GET") return send(res, 405, { error: "method not allowed" });
    const days = Number(url.searchParams.get("days") ?? 7);
    if (days !== 7 && days !== 30) return send(res, 400, { error: "days must be 7 or 30" });
    const { timezone } = await settingsStore.settingsOrDefaults();
    const timeZone = timezone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (p === "/api/usage/bots") {
      // A pass older than two minutes may have missed recent turns. A full pass can take over a minute, so
      // wait at most 5 s for it and answer from the ledger as it stands; the pass keeps running and saves.
      if (Date.now() - usagePass.lastPassAt > 120_000) {
        await Promise.race([usagePass.refresh(), new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
      }
      return send(res, 200, await usagePass.rows({ days, timeZone }), { "cache-control": "no-store" });
    }
    const { since, until } = usageDays(days, timeZone);
    const answer = await usageAccounts.read({ since, until, timeZone });
    return send(res, answer.status, answer.body, answer.status === 200 ? { "cache-control": "no-store" } : {});
  });

  router.get("/api/settings", async ({ res }) => {
    return send(res, 200, await settingsStore.settingsOrDefaults(), { "cache-control": "private, no-cache" });
  });

  router.put("/api/settings", async ({ req, res }) => {
    const patch = await readBody(req);
    return await withFileLock(settingsStore.settingsPath, async () => {
      const current = await settingsStore.getSettings();
      const next: GatewaySettings = { ...current, ...patch };
      if ("beta" in patch) next.beta = patchBeta(current.beta, patch.beta);
      if ("codingWork" in patch) next.codingWork = codingWorkPatch(patch.codingWork);
      if ("desktop" in patch) next.desktop = desktopPatch(patch.desktop);
      if ("themePreferences" in patch) next.themePreferences = patchThemePreferences(current.themePreferences, patch.themePreferences);
      if ("locale" in patch) next.locale = normalizeLocalePatch(patch.locale);
      if ("updateChannel" in patch) {
        try {
          next.updateChannel = parseReleaseChannel(patch.updateChannel);
        } catch (error) {
          return send(res, 400, { error: error instanceof Error ? error.message : "Invalid updateChannel" });
        }
      }
      if ("budgets" in patch) next.budgets = normalizeBudgetsPatch(patch.budgets);
      // External memory has its own route: it validates the provider and restarts the retain worker.
      if ("externalMemory" in patch) return send(res, 400, { error: "Change external memory in the Memory tab." });
      if ("chatPermissions" in patch && typeof patch.chatPermissions !== "boolean") return send(res, 400, { error: "chatPermissions must be true or false" });
      if ("starReminderDismissed" in patch && typeof patch.starReminderDismissed !== "boolean") return send(res, 400, { error: "starReminderDismissed must be true or false" });
      if ("showToolActivity" in patch && typeof patch.showToolActivity !== "boolean") return send(res, 400, { error: "showToolActivity must be true or false" });
      if ("showChatLimits" in patch && typeof patch.showChatLimits !== "boolean") return send(res, 400, { error: "showChatLimits must be true or false" });
      if ("iosStatusBarStyle" in patch && !isIosStatusBarStyle(patch.iosStatusBarStyle)) return send(res, 400, { error: "iosStatusBarStyle must be default, black, or black-translucent" });
      if ("githubFeedback" in patch && !isGithubFeedbackMode(patch.githubFeedback)) return send(res, 400, { error: "githubFeedback must be ask, background, or off" });
      await writeJson(settingsStore.settingsPath, next);
      if ("updateChannel" in patch) {
        await settingsStore.getSettings().catch(() => {});
      }
      if (next.chatPermissions !== current.chatPermissions) await settingsStore.syncChatPermissions(next.chatPermissions);
      if (!next.beta.projects) onProjectsDisabled();
      if (next.beta.settleBotThreads && !current.beta.settleBotThreads) onSettleBotsEnabled();
      if (next.beta.profiles !== current.beta.profiles) await onProfilesToggled();
      if (next.githubFeedback !== current.githubFeedback) onGithubFeedbackChanged?.(next.githubFeedback);
      if ("rules" in patch || "userName" in patch || "timezone" in patch || "codingWork" in patch || "desktop" in patch || next.beta.projects !== current.beta.projects || next.beta.executor !== current.beta.executor || next.beta.myBrowser !== current.beta.myBrowser || next.githubFeedback !== current.githubFeedback) {
        await onAgentsMdChanged();
      }
      return send(res, 200, next);
    });
  });

  router.post("/api/secrets/reveal", async ({ req, res }) => {
    if (!sameOriginRequest(req, auth.originPolicy)) {
      return send(res, 403, { error: "cross-site request refused" }, { "cache-control": "no-store" });
    }
    requireJson(req);
    const body = await readBody(req, 4096);
    const token = typeof body?.token === "string" ? body.token.trim() : "";
    if (!token) {
      return send(res, 400, { error: "token is required" }, { "cache-control": "no-store" });
    }
    const ownerId = auth.sessionIdFromRequest(req) ?? undefined;
    const revealed = secretMasker.revealToken(token, ownerId ? { ownerId } : {}) ?? secretMasker.revealToken(token);
    if (!revealed) {
      const locale = await settingsStore.resolveLocale(req);
      return send(
        res,
        404,
        { error: locale === "en" ? "Reveal token not found or expired." : tr(locale, "gateway.error.notFound") },
        { "cache-control": "no-store" },
      );
    }
    recordAudit({
      action: "secret.reveal",
      target: revealed.label ?? null,
      status: "ok",
    });
    return send(res, 200, {
      secret: revealed.secret,
      ...(revealed.label ? { label: revealed.label } : {}),
    }, { "cache-control": "no-store" });
  });

  router.post("/api/thread-previews", async ({ req, res }) => {
    requireJson(req);
    return send(res, 200, { previews: await threadPreviews((await readBody(req))?.stamps) }, { "cache-control": "no-store" });
  });

  router.get("/api/site-icon", async ({ res, url }) => {
    if (!normalizeDomain(url.searchParams.get("domain"))) return send(res, 400, { error: "invalid domain" });
    const icon = await siteIcons.get(url.searchParams.get("domain"));
    if (!icon) return send(res, 404, { error: "no icon" }, { "cache-control": "private, max-age=86400" });
    return send(res, 200, icon.bytes, {
      "content-type": icon.type,
      "cache-control": "private, max-age=604800",
      "content-security-policy": "default-src 'none'",
      "x-content-type-options": "nosniff",
    });
  });

  router.get("/api/thread-meta", async ({ res, url }) => {
    // A missing thread id is refused by threadMeta.get's own check.
    return send(res, 200, await threadMeta.get(url.searchParams.get("thread") as string), { "cache-control": "no-store" });
  });

  router.post("/api/thread-meta/reactions", async ({ req, res }) => {
    requireJson(req);
    return send(res, 200, await threadMeta.toggleReaction(await readBody(req)));
  });

  router.post("/api/thread-meta/voice-calls", async ({ req, res }) => {
    requireJson(req);
    return send(res, 200, await threadMeta.addVoiceCall(await readBody(req)));
  });

  return { handle: router.handle, clearUsageAccounts: () => usageAccounts.clear() };
}
