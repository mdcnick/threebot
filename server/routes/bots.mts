// Bot routes: /api/bots*, /api/bot-identities, /api/adoptable-projects, /api/main-bot, /api/memory*, /api/instructions, /api/bot-map.
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { createRouter, type SendFn } from "./router.mts";
import type { EventStream } from "./events.mts";
import type { Bot, BotPatch } from "../main-bot.mts";
import {
  ARCHIVE_MAX_UPLOAD_BYTES,
  exportBotArchive,
  isSkillArchivePath,
  validateBotArchive,
} from "../bot-archive.mts";
import type { ManagedSkillPath } from "../bot-skills-sync.mts";
import { sharedSkillsForExport } from "../bot-skills-sync.mts";
import { sanitizeSharedSkills } from "../main-bot.mts";
import {
  evaluateBotSpendBudget,
  monthKeyIn,
  normalizeBotBudget,
  resolveBotBudget,
  type BotBudgetConfig,
  type BotSpendBudget,
} from "../bot-budget.mts";
import type { TemplateSettings } from "../bot-template.mts";
import type { UsageRow } from "../bot-usage.mts";
import { verifyWorkspaceFiles } from "../file-verify.mts";
import { writeInside } from "../fs-safe.mts";
import { readInstructionSize, type InstructionsTarget } from "../instructions.mts";
import type { MemoryTidyFrequency } from "../memory-tidy.mts";

const ENVIRONMENT_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const badRequest = (message: string) => Object.assign(new Error(message), { status: 400 });

/** A machine named in a request: undefined when none is named, "local" for this one, or a valid environmentId. */
export function environmentParam(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "local") return "local";
  if (typeof value !== "string" || !ENVIRONMENT_ID.test(value)) throw badRequest("Invalid machine.");
  return value;
}

/** The request body with its `environmentId` checked: kept for another machine, dropped for this one. */
function withEnvironment(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const { environmentId: raw, ...rest } = body as Record<string, unknown>;
  const environmentId = environmentParam(raw);
  return environmentId && environmentId !== "local" ? { ...rest, environmentId } : rest;
}

export function createBotRoutes({
  appDir,
  listBots,
  getBot,
  saveBot,
  createBot,
  selectMainBot,
  removeBot,
  archivedBotIdentities,
  adoptableProjects,
  remoteAdoptableProjects,
  adoptProject,
  releaseAdopted,
  readAvatarImage,
  readAvatarAnimation,
  sendBotImage,
  botFace,
  botBadgePng,
  avatarBodyLimit,
  codingWorkPatch,
  readMemoryFiles,
  listMemoryNotes,
  readMemoryNote,
  saveMemoryFile,
  memoryTidyPrompt,
  setMemoryTidy,
  loadInstructions,
  instructionsTarget,
  saveInstructions,
  writeAgentsMd,
  getSettings,
  t3rpc,
  withTimeout,
  botMapRead,
  events,
  send,
  readBody,
  readRaw,
  requireJson,
  rotateWorkspaceToken,
  localEnvironmentId,
  withBotCreateLock,
  createBotUnlocked,
  getBudgetConfig,
  getUsageRows,
  getTimeZone,
  managedSkillPaths,
  projectBotSkills,
}: {
  appDir: string;
  listBots: () => Promise<Bot[]>;
  getBot: (slug: string) => Promise<Bot | null>;
  saveBot: (slug: string, patch: BotPatch) => Promise<Bot>;
  createBot: (input: any) => Promise<Bot>;
  selectMainBot: (slug: string) => Promise<Bot[]>;
  removeBot: (slug: string) => Promise<Bot[]>;
  archivedBotIdentities: (trashDir: string) => Promise<Array<{ slug: string; workspaceRoot: string; [key: string]: any }>>;
  adoptableProjects: () => Promise<unknown[]>;
  /** Projects on other online, directly paired machines (see remote-bots.mts); absent lists only this machine's. */
  remoteAdoptableProjects?: () => Promise<unknown[]>;
  adoptProject: (input: any) => Promise<unknown>;
  releaseAdopted: (slug: string) => Promise<unknown>;
  readAvatarImage: (bot: Bot, urlPath: string) => Promise<Buffer>;
  readAvatarAnimation: (bot: Bot, urlPath: string) => Promise<Buffer>;
  sendBotImage: (res: ServerResponse, image: Promise<Buffer | { png: Buffer; fallback: boolean }>) => Promise<void>;
  botFace: (bot: Bot) => Promise<Buffer | { png: Buffer; fallback: boolean }>;
  botBadgePng: (bot: Bot) => Promise<Buffer | { png: Buffer; fallback: boolean }>;
  avatarBodyLimit: number;
  codingWorkPatch: (value: unknown) => any;
  readMemoryFiles: (opts: { botDir: string; sharedFile: string; botPath?: string }) => Promise<Record<string, unknown>>;
  listMemoryNotes: (botDir: string) => Promise<string[]>;
  readMemoryNote: (botDir: string, name: string) => Promise<string | null>;
  saveMemoryFile: (opts: { botDir: string; sharedFile: string; scope: "shared" | "bot"; text: unknown; expectedRevision: unknown; source?: "user" | "automated" }) => Promise<{ ok: boolean; code?: string; [key: string]: unknown }>;
  memoryTidyPrompt: (bot: Bot) => string;
  setMemoryTidy: (opts: { client: any; bot: Bot; frequency: MemoryTidyFrequency; modelSelection: unknown }) => Promise<{ task?: { id: string } | null }>;
  loadInstructions: (bot: Bot) => Promise<{ revision: string; [key: string]: unknown }>;
  instructionsTarget: (bot: Bot, userName?: string) => InstructionsTarget;
  saveInstructions: (target: InstructionsTarget, opts: { text: unknown; expectedRevision: unknown }) => Promise<{ ok: boolean; code?: string; [key: string]: unknown }>;
  writeAgentsMd: (bot: Bot, settings: TemplateSettings) => Promise<void>;
  getSettings: () => Promise<TemplateSettings>;
  t3rpc: () => Promise<any>;
  withTimeout: <T>(promise: Promise<T>, ms: number, message: string) => Promise<T>;
  botMapRead: () => Promise<unknown>;
  events: EventStream;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  readRaw?: (req: IncomingMessage, limit: number) => Promise<Buffer>;
  requireJson: (req: IncomingMessage) => void;
  rotateWorkspaceToken?: (slug: string) => Promise<{ ok: boolean; revoked: number } | null>;
  localEnvironmentId?: () => Promise<string | null>;
  withBotCreateLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  createBotUnlocked?: (input: any, seed?: (bot: Bot) => Promise<void>) => Promise<Bot>;
  getBudgetConfig?: () => Promise<BotBudgetConfig | null | undefined>;
  getUsageRows?: (opts: { days: number; timeZone: string }) => Promise<{ rows: UsageRow[] }>;
  getTimeZone?: () => Promise<string>;
  /** Verified Threebot-managed skill copies, excluded from ZIP exports so canonical skills travel once. */
  managedSkillPaths?: (bot: Bot) => Promise<ManagedSkillPath[]>;
  /** Projects imported canonical skills into harness folders before the new Bot starts. */
  projectBotSkills?: (bot: Bot) => Promise<void>;
}) {
  const router = createRouter();

  router.put("/api/main-bot", async ({ req, res }) => {
    requireJson(req);
    const body = await readBody(req);
    const bots = await selectMainBot(body?.slug);
    events.emit("bots", { action: "main-bot" });
    return send(res, 200, { bots }, { "cache-control": "no-store" });
  });

  router.get("/api/bot-map", async ({ res }) => {
    return send(res, 200, await botMapRead(), { "cache-control": "no-store" });
  });

  router.get("/api/bots", async ({ res }) => {
    return send(res, 200, { bots: await listBots() }, { "cache-control": "private, no-cache" });
  });

  router.get("/api/memory", async ({ res, url }) => {
    const bot = await getBot(url.searchParams.get("slug") ?? "");
    if (!bot) return send(res, 404, { error: "Bot not found" });
    const files = await readMemoryFiles({ botDir: bot.dataDir, sharedFile: path.join(appDir, "shared-memory.md"), botPath: bot.adopted ? ".bot/memory/MEMORY.md" : undefined });
    // Memory is copied into the instructions file, so the tab warns when that file grows long enough to be cut.
    const instructionsSize = await readInstructionSize(instructionsTarget(bot)).catch(() => null);
    return send(res, 200, { ...files, tidyPrompt: memoryTidyPrompt(bot), ...(instructionsSize ? { instructionsSize } : {}) }, { "cache-control": "no-store" });
  });

  router.get(/^\/api\/bots\/([^/]+)\/memory\/notes(?:\/([^/]+))?$/u, async ({ res, match }) => {
    let slug: string, name: string | undefined;
    try { slug = decodeURIComponent(match![1]); name = match![2] === undefined ? undefined : decodeURIComponent(match![2]); }
    catch { return send(res, 400, { error: "Invalid path" }); }
    const bot = await getBot(slug);
    if (!bot) return send(res, 404, { error: "Bot not found" });
    if (name === undefined) return send(res, 200, { notes: await listMemoryNotes(bot.dataDir) }, { "cache-control": "private, no-cache" });
    const text = await readMemoryNote(bot.dataDir, name);
    if (text === null) return send(res, 404, { error: "Note not found" });
    return send(res, 200, { name, text }, { "cache-control": "private, no-cache" });
  });

  router.post("/api/memory/tidy", async ({ req, res }) => {
    requireJson(req);
    const body = await readBody(req, 4096);
    const bot = await getBot(String(body?.slug ?? ""));
    if (!bot) return send(res, 404, { error: "Bot not found" });
    const frequency = body?.frequency;
    if (frequency !== "off" && frequency !== "weekly" && frequency !== "nightly") return send(res, 400, { error: "frequency must be off, weekly or nightly" });
    if (bot.environmentId !== "local") return send(res, 409, { error: "Memory tidy is only available for Bots on this machine." });
    if (!bot.projectId || !bot.mainThreadId) return send(res, 409, { error: "This Bot needs a main conversation first." });
    const client = await withTimeout(t3rpc(), 10_000, "T3 timed out");
    const projection = await withTimeout(client.call("orchestration.getThreadProjection", { threadId: bot.mainThreadId }), 15_000, "T3 timed out") as { thread?: { modelSelection?: unknown } } | null;
    const modelSelection = projection?.thread?.modelSelection ?? bot.model;
    if (!modelSelection) return send(res, 409, { error: "Pick a model for this Bot first." });
    const result = await setMemoryTidy({ client, bot, frequency: frequency as MemoryTidyFrequency, modelSelection });
    if (result.task && result.task.id !== bot.memoryTidyRoutineId) {
      await saveBot(bot.slug, { memoryTidyRoutineId: result.task.id });
      events.emit("bots", { action: "updated", slug: bot.slug });
    }
    return send(res, 200, { frequency, task: result.task }, { "cache-control": "no-store" });
  });

  router.get("/api/instructions", async ({ res, url }) => {
    const bot = await getBot(url.searchParams.get("slug") ?? "");
    if (!bot) return send(res, 404, { error: "Bot not found" });
    return send(res, 200, await loadInstructions(bot), { "cache-control": "no-store" });
  });

  router.put("/api/instructions", async ({ req, res }) => {
    requireJson(req);
    const body = await readBody(req);
    const bot = await getBot(String(body?.slug ?? ""));
    if (!bot) return send(res, 404, { error: "Bot not found" });
    await loadInstructions(bot);
    // An adopted Bot's text is copied into its managed files, which are written from the settings: read them before saving.
    const settings = bot.adopted ? await getSettings() : null;
    const result = await saveInstructions(instructionsTarget(bot, settings?.userName), { text: body?.text, expectedRevision: body?.expectedRevision });
    // Write the managed files now, not on the next watcher tick.
    if (result.ok && settings) await writeAgentsMd(bot, settings);
    return send(res, result.ok ? 200 : result.code === "conflict" ? 409 : 400, result, { "cache-control": "no-store" });
  });

  router.put("/api/memory", async ({ req, res }) => {
    requireJson(req);
    const body = await readBody(req);
    const bot = await getBot(String(body?.slug ?? ""));
    if (!bot) return send(res, 404, { error: "Bot not found" });
    const result = await saveMemoryFile({
      botDir: bot.dataDir,
      sharedFile: path.join(appDir, "shared-memory.md"),
      scope: body?.scope === "shared" ? "shared" : "bot",
      text: body?.text,
      expectedRevision: body?.expectedRevision,
      source: "user",
    });
    return send(res, result.ok ? 200 : result.code === "conflict" ? 409 : 400, result, { "cache-control": "no-store" });
  });

  router.get("/api/bot-identities", async ({ res }) => {
    return send(res, 200, { bots: await archivedBotIdentities(path.join(appDir, "trash")) }, { "cache-control": "private, no-cache" });
  });

  router.post("/api/bots", async ({ req, res }) => {
    requireJson(req);
    const created = await createBot(withEnvironment(await readBody(req, avatarBodyLimit)));
    events.emit("bots", { action: "created", slug: created.slug });
    return send(res, 200, created);
  });

  router.get("/api/adoptable-projects", async ({ res, url }) => {
    const only = environmentParam(url.searchParams.get("environmentId"));
    // One machine failing must not hide the others: this machine's error only surfaces when nothing else answered.
    const [local, remote] = await Promise.allSettled([
      only && only !== "local" ? Promise.resolve([]) : adoptableProjects(),
      !remoteAdoptableProjects || only === "local" ? Promise.resolve([]) : remoteAdoptableProjects(),
    ]);
    if (local.status === "rejected" && (remote.status === "rejected" || remote.value.length === 0)) throw local.reason;
    const all = [...(local.status === "fulfilled" ? local.value : []), ...(remote.status === "fulfilled" ? remote.value : [])];
    const projects = only ? all.filter((project) => ((project as { environmentId?: string }).environmentId ?? "local") === only) : all;
    return send(res, 200, { projects }, { "cache-control": "no-store" });
  });

  router.post("/api/bots/adopt", async ({ req, res }) => {
    requireJson(req);
    const adopted = await adoptProject(withEnvironment(await readBody(req, avatarBodyLimit)));
    events.emit("bots", { action: "adopted" });
    return send(res, 200, adopted);
  });

  if (rotateWorkspaceToken) {
    router.post(/^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/mcp-token\/revoke$/, async ({ res, match }) => {
      const result = await rotateWorkspaceToken(match![1]);
      if (!result) return send(res, 404, { error: "Bot not found" });
      return send(res, 200, result, { "cache-control": "no-store" });
    });
  }

  router.get(/^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/export$/, async ({ res, match, url }) => {
    const bot = await getBot(match![1]);
    if (!bot) return send(res, 404, { error: "Bot not found" });
    // A Bot hosted on another machine keeps its files there; a copy from here would be stale.
    const hostedOn = bot.environmentId ?? "local";
    const localId = localEnvironmentId ? await localEnvironmentId().catch(() => null) : null;
    if (hostedOn !== "local" && hostedOn !== localId) {
      return send(res, 409, { error: "Export this Bot from the machine that hosts it." });
    }
    // A copy Threebot projected is the canonical skill again, so it is not exported twice.
    const managed = managedSkillPaths ? await managedSkillPaths(bot).catch(() => []) : [];
    // Opt-in only: enabled, available, non-overridden shared skills ride along as canonical copies.
    const sharedSkills = url.searchParams.get("includeSharedSkills") === "1" && appDir
      ? await sharedSkillsForExport({ appDir, workspaceRoot: bot.workspaceRoot, sharedSlugs: sanitizeSharedSkills(bot.sharedSkills) }).catch(() => [])
      : [];
    const archive = await exportBotArchive(bot, { managed, sharedSkills });
    return send(res, 200, archive.bytes, {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="${bot.slug}.zip"`,
      "cache-control": "no-store",
    });
  });

  if (readRaw && withBotCreateLock && createBotUnlocked) {
    const handleImport = async ({ req, res, url, path: p }: { req: IncomingMessage; res: ServerResponse; url: URL; path: string }) => {
      if (!/^application\/zip\b/i.test(String(req.headers["content-type"] ?? ""))) {
        return send(res, 415, { error: "Choose a ZIP file." });
      }
      const { preview, files } = await validateBotArchive(await readRaw(req, ARCHIVE_MAX_UPLOAD_BYTES));
      const suggest = async (requested: string) => {
        const taken = new Set((await listBots()).map((bot) => bot.name.toLocaleLowerCase()));
        let name = requested;
        let n = 2;
        while (taken.has(name.toLocaleLowerCase())) {
          const suffix = ` ${n++}`;
          name = requested.slice(0, 100 - suffix.length).trimEnd() + suffix;
        }
        return name;
      };
      if (p.endsWith("/preview")) return send(res, 200, { ...preview, name: await suggest(preview.name) }, { "cache-control": "no-store" });
      const requested = (url.searchParams.get("name") ?? preview.name).trim();
      if (!requested || requested.length > 100) return send(res, 400, { error: "Enter a Bot name of at most 100 characters." });
      const created = await withBotCreateLock(async () => createBotUnlocked({
        name: await suggest(requested),
        label: preview.label,
        shape: preview.shape,
        color: preview.color,
        material: preview.material,
        avatarDefinition: preview.avatarDefinition,
        avatarImage: preview.avatarImage,
        avatarAnimation: preview.avatarAnimation,
        instructions: preview.instructions,
      }, async (bot) => {
        await writeInside(bot.workspaceRoot, "memory/MEMORY.md", Buffer.from(preview.memory), { mode: 0o600 });
        for (const [name, data] of files) {
          if (isSkillArchivePath(name)) {
            await writeInside(bot.workspaceRoot, name, data, { mode: 0o600 });
          }
        }
        // The canonical skills are projected before the Bot starts, so its providers read them on first load.
        if (projectBotSkills) {
          await projectBotSkills(bot).catch((error) => console.error(`skills: projecting ${bot.slug}'s imported skills failed`, error));
        }
      }));
      events.emit("bots", { action: "created", slug: created.slug });
      if (!created.mainThreadId) preview.report.warnings.push("The Bot was created, but its conversation has not started. Check the T3 connection.");
      return send(res, 200, { bot: created, report: preview.report }, { "cache-control": "no-store" });
    };
    router.post("/api/bots/import/preview", handleImport);
    router.post("/api/bots/import", handleImport);
  }

  router.post(/^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/verify-files$/, async ({ req, res, match }) => {
    requireJson(req);
    const bot = await getBot(match![1]);
    if (!bot) return send(res, 404, { error: "Bot not found" });
    const body = await readBody(req, 64 * 1024);
    const rawPaths = Array.isArray(body?.paths) ? body.paths : Array.isArray(body?.files) ? body.files : null;
    if (!rawPaths) {
      return send(res, 400, { error: "paths must be an array of file paths" }, { "cache-control": "no-store" });
    }
    const paths = rawPaths.filter((item: unknown): item is string => typeof item === "string");
    const files = await verifyWorkspaceFiles(bot.workspaceRoot, paths);
    return send(res, 200, { bot: bot.slug, files }, { "cache-control": "no-store" });
  });

  router.get(/^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/budget$/, async ({ res, match }) => {
    const bot = await getBot(match![1]);
    if (!bot) return send(res, 404, { error: "Bot not found" });
    const timeZone = (getTimeZone ? await getTimeZone().catch(() => "") : "")
      || Intl.DateTimeFormat().resolvedOptions().timeZone;
    const month = monthKeyIn(timeZone);
    const config = getBudgetConfig ? await getBudgetConfig().catch(() => null) : null;
    const botOverride = normalizeBotBudget((bot as Bot & { budget?: unknown }).budget);
    const budget: BotSpendBudget | null = botOverride ?? resolveBotBudget(bot.slug, config);

    let monthlyTokens = 0;
    let runs = 0;
    if (getUsageRows) {
      const ledger = await getUsageRows({ days: 30, timeZone }).catch(() => ({ rows: [] as UsageRow[] }));
      for (const row of ledger.rows) {
        if (row.bot !== bot.slug || !row.day.startsWith(month)) continue;
        monthlyTokens += row.input + row.cached + row.cacheWrite + row.output;
        runs += row.turns;
      }
    }
    const monthlyUsd = 0;
    const evaluation = evaluateBotSpendBudget(
      { monthlyUsd, monthlyTokens, runUsd: 0, runTokens: 0 },
      budget,
    );
    return send(res, 200, {
      bot: bot.slug,
      month,
      timeZone,
      budget,
      usage: { month, costUsd: monthlyUsd, tokens: monthlyTokens, runs },
      evaluation,
    }, { "cache-control": "no-store" });
  });

  router.post(/^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/release$/, async ({ req, res, match }) => {
    requireJson(req);
    const released = await releaseAdopted(match![1]);
    events.emit("bots", { action: "released", slug: match![1] });
    return send(res, 200, released, { "cache-control": "no-store" });
  });

  // The still and the animation it was made from: one hashed name, one folder, two content types.
  router.get(/^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/avatar\/([a-f0-9]{64})\.(png|webp)$/, async ({ res, path: p, match }) => {
    const webp = match![3] === "webp";
    const read = webp ? readAvatarAnimation : readAvatarImage;
    const candidates = [await getBot(match![1]), ...await archivedBotIdentities(path.join(appDir, "trash"))].filter((b): b is NonNullable<typeof b> => b?.slug === match![1]);
    for (const bot of candidates) {
      try {
        return send(res, 200, await read(bot as Parameters<typeof readAvatarImage>[0], p), { "content-type": webp ? "image/webp" : "image/png", "content-security-policy": "default-src 'none'", "cache-control": "private, max-age=31536000, immutable" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return send(res, 404, { error: "not found" });
  });

  router.get(/^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/avatar\.png$/, async ({ res, match }) => {
    const bot = await getBot(match![1]);
    return bot ? await sendBotImage(res, botFace(bot)) : send(res, 404, { error: "not found" });
  });

  router.get(/^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/badge\.png$/, async ({ res, match }) => {
    const bot = await getBot(match![1]);
    return bot ? await sendBotImage(res, botBadgePng(bot)) : send(res, 404, { error: "not found" });
  });

  router.get(/^\/api\/bots\/([^/]+)$/, async ({ res, match }) => {
    const b = await getBot(match![1]);
    return b ? send(res, 200, b) : send(res, 404, { error: "not found" });
  });

  router.put(/^\/api\/bots\/([^/]+)$/, async ({ req, res, match }) => {
    requireJson(req);
    const patch = await readBody(req, avatarBodyLimit);
    if (patch && typeof patch === "object" && "codingWork" in patch) patch.codingWork = codingWorkPatch(patch.codingWork);
    const updated = await saveBot(match![1], patch);
    events.emit("bots", { action: "updated", slug: match![1] });
    return send(res, 200, updated);
  });

  router.delete(/^\/api\/bots\/([^/]+)$/, async ({ res, match }) => {
    const bots = await removeBot(match![1]);
    events.emit("bots", { action: "deleted", slug: match![1] });
    return send(res, 200, { ok: true, bots });
  });

  return { handle: router.handle };
}
