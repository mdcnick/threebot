import { promises as fs } from "node:fs";
import path from "node:path";
import { ADOPTED_DATA, adoptedRegistryFile, readAdopted, type AdoptedBot } from "./adopted-bots.mts";
import { avatarMaterial, type AvatarMaterialName } from "../shared/avatar-material.mts";

/**
 * How long after a change a file's stamp (inode, size, times) is not trusted to tell edits apart. Covers
 * coarse timestamp clocks: about 16 ms on Windows, 2 s on FAT drives and some network shares.
 */
export const RACY_STAMP_MS = 2_000;

/** A Bot as the app sees it: its `.bot/bot.json`, with defaults filled in, plus where its folder is. */
export interface Bot {
  slug: string; workspaceRoot: string; name: string; label: string; shape: string; color: string;
  material?: AvatarMaterialName;
  section: string | null; pinned: boolean; hidden: boolean; primary: boolean; creator: boolean; notifications: boolean;
  projectId: string | null; mainThreadId: string | null; createdAt: string; updatedAt?: string;
  /** Made from an existing T3 project: it lives in that project's folder, with its own things in `.bot/`. */
  adopted: boolean;
  /** The machine the Bot is currently active on ("local": this one, or a remote T3 environmentId). */
  environmentId: string;
  /** Portable placement metadata: where the Bot is homed, currently active, and its per-machine placements. */
  policy?: "pinned" | "portable";
  homeEnvironmentId?: string;
  activeEnvironmentId?: string;
  fallbackOrder?: string[];
  placementEpoch?: number;
  placements?: Record<string, { environmentId: string; projectId: string; mainThreadId: string; role: string; updatedAt: string }>;
  /** Where its memory/ and library/ are: the folder itself, or `<folder>/.bot` for an adopted Bot. */
  dataDir: string;
  /** How Executor answers app approval prompts for this Bot; absent keeps the configured URL's default. */
  executorApproval?: 'ask' | 'automatic';
  /** Slugs of shared-library skills (`.botapp/skills/<slug>/`) this Bot uses; sanitized on load/save. */
  sharedSkills?: string[];
  /** Slugs of its own skills (`.bot/skills/<slug>/`) this Bot keeps but does not load; sanitized on load/save. */
  disabledSkills?: string[];
  // Whatever else the Bot or the app keeps in bot.json (model, brief, avatarImage, ...).
  [key: string]: unknown;
}
/** Fields a caller asks to change. It comes from request bodies and provisioning, so nothing is assumed. */
export type BotPatch = { [key: string]: unknown };
/** Optimistic placement guard so an in-flight provisioner cannot overwrite a newer failover/move. */
export type BotExpectedPlacement = { environmentId: string; epoch: number; projectId?: string | null };
export type BotSaveOptions = { create?: boolean; expectedPlacement?: BotExpectedPlacement };

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Fields the registry works out from where the Bot lives; never written to bot.json. */
const DERIVED = ["slug", "workspaceRoot", "adopted", "environmentId", "dataDir"] as const;
const withoutDerived = (value: { [key: string]: unknown }) => Object.fromEntries(Object.entries(value).filter(([key]) => !(DERIVED as readonly string[]).includes(key)));
const failure = (message: string, status = 409) => Object.assign(new Error(message), { status });
/** Ephemeral in-flight provisioning reservations: always machine-local regardless of placement state. */
const RESERVATION_KEYS = new Set(["provisioningMain", "provisioningBrief"]);
/** Machine-local T3 binding fields for an unplaced local Bot: updating only these must not bump portable sync mtime. */
const LOCAL_BINDING_KEYS = new Set(["projectId", "mainThreadId", "provisioningMain", "provisioningBrief"]);
const hasExplicitPlacementMeta = (meta: Record<string, unknown> | undefined) =>
  typeof meta?.activeEnvironmentId === "string" && meta.activeEnvironmentId.length > 0 && meta.activeEnvironmentId !== "local";

const WINDOWS_RESERVED_SHARED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
/** Slugs a Bot keeps but does not load: the same rules as shared-library slugs, and one place to change them. */
export function sanitizeDisabledSkills(value: unknown): string[] {
  return sanitizeSharedSkills(value);
}

/** Shared-library slugs from bot.json or a patch: valid slugs only, deduplicated, order preserved. */
export function sanitizeSharedSkills(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !SLUG.test(entry) || WINDOWS_RESERVED_SHARED.test(entry)) continue;
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

// The parsed file is whatever JSON is on disk; callers check the fields they use.
async function readJson<T>(file: string, fallback: T): Promise<any> {
  try { return JSON.parse(await fs.readFile(file, "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback; throw error; }
}

/** Why a parsed bot.json can't be loaded as a Bot, or null when its known fields have usable types. */
function metadataProblem(meta: any): string | null {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return "metadata must be an object";
  for (const key of ["name", "label", "shape", "color", "createdAt", "updatedAt"]) {
    if (meta[key] !== undefined && typeof meta[key] !== "string") return `${key} must be a string`;
  }
  for (const key of ["section", "projectId", "mainThreadId"]) {
    if (meta[key] !== undefined && meta[key] !== null && typeof meta[key] !== "string") return `${key} must be a string or null`;
  }
  for (const key of ["pinned", "hidden", "primary", "creator", "notifications"]) {
    if (meta[key] !== undefined && typeof meta[key] !== "boolean") return `${key} must be a boolean`;
  }
  return null;
}

async function writeJson(file: string, value: unknown, options?: { preserveMtimeMs?: number }) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2) + "\n");
  if (typeof options?.preserveMtimeMs === "number" && Number.isFinite(options.preserveMtimeMs) && options.preserveMtimeMs > 0) {
    const sec = (Math.floor(options.preserveMtimeMs) + 0.5) / 1000;
    await fs.utimes(tmp, sec, sec).catch(() => {});
  }
  await fs.rename(tmp, file);
}

/** One writer owns the selection and its compatibility flags, including provisioning writes. */
export function createMainBotRegistry({
  botsRoot,
  onBotChanged = async () => {},
  onBeforeLocalBindingWrite,
  archivedProjects = async () => new Set<string>(),
  sanitizePersisted,
}: {
  botsRoot: string;
  onBotChanged?: (bot: Bot, options?: { localBindingOnly?: boolean }) => Promise<unknown>;
  /** Called synchronously before a local-binding-only `bot.json` write lands on disk (so fs watchers can filter it). */
  onBeforeLocalBindingWrite?: (slug: string) => void;
  archivedProjects?: () => Promise<ReadonlySet<string>>;
  /** Optional transform applied before writing `.bot/bot.json` (e.g. stripping gateway-owned policy fields). */
  sanitizePersisted?: (meta: Record<string, unknown>) => Record<string, unknown>;
}) {
  const selectionFile = path.join(botsRoot, ".botapp", "main-bot.json");
  const explicitSelectionFile = path.join(botsRoot, ".botapp", ".main-bot-explicit.json");
  let pending: Promise<unknown> = Promise.resolve();
  function exclusive<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  }
  // Adopted Bots by slug, as of the last load. Every operation loads first, so this is current.
  let adopted = new Map<string, AdoptedBot>();
  let unreadable = new Set<string>();
  const reportedUnreadable = new Set<string>();
  function directory(slug: unknown): string {
    if (typeof slug !== "string" || !SLUG.test(slug)) throw failure("bad slug", 400);
    return adopted.get(slug)?.path ?? path.join(botsRoot, slug);
  }
  const metadataFile = (slug: string) => path.join(directory(slug), ".bot", "bot.json");

  /**
   * The last load, and what the files it read looked like. Every read checks the stamps first (one
   * stat per file, in parallel), so a Bot editing its own bot.json, or anyone editing the folder, is
   * seen on the next call; writes through this registry drop it outright.
   */
  let snapshot: { bots: Bot[]; adopted: Map<string, AdoptedBot>; unreadable: Set<string>; stamps: Map<string, string> } | null = null;
  let generation = 0;
  function invalidate() {
    snapshot = null;
    generation++;
  }
  let racy = 0;
  const stampOf = async (file: string) => {
    try {
      const stat = await fs.stat(file, { bigint: true });
      // A file changed this recently can change again within the same timestamp tick (Windows
      // stamps from a clock that moves every ~16 ms) and keep this exact stamp at the same size. Such a stamp
      // never matches, so the file is read again until it has been still for a while.
      // A file dated well ahead (a synced copy from a machine whose clock runs fast) is judged by its stamp
      // alone, or it would never be cached until this clock caught up.
      const age = Date.now() - Number(stat.mtimeNs / 1_000_000n);
      if (age > -RACY_STAMP_MS && age < RACY_STAMP_MS) return `racy:${++racy}`;
      return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : `error:${(error as NodeJS.ErrnoException).code}`;
    }
  };
  const stampAll = async (files: Iterable<string>) => new Map(await Promise.all([...files].map(async (file) => [file, await stampOf(file)] as const)));
  async function current(stamps: Map<string, string>) {
    const now = await stampAll(stamps.keys());
    for (const [file, stamp] of stamps) if (now.get(file) !== stamp) return false;
    return true;
  }

  async function loadBots(): Promise<Bot[]> {
    // A watcher can drop the cache while the stamps are checked; then this load reads afresh.
    const cached = snapshot, started = generation;
    if (cached && await current(cached.stamps) && started === generation) {
      ({ adopted, unreadable } = cached);
      return structuredClone(cached.bots);
    }
    const loadStarted = generation;
    // Stamped before reading: an edit landing mid-load makes the next call reload, never stale.
    const fixed = [botsRoot, adoptedRegistryFile(botsRoot)];
    const before = await stampAll(fixed);
    adopted = new Map((await readAdopted(botsRoot)).map((entry) => [entry.slug, entry]));
    unreadable = new Set();
    const entries = await fs.readdir(botsRoot, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const slugs: { slug: string; entry: AdoptedBot | null }[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !SLUG.test(entry.name)) continue;
      // An adopted Bot owns its slug; a BOTS_ROOT folder with the same name waits until it's renamed.
      if (adopted.has(entry.name)) continue;
      slugs.push({ slug: entry.name, entry: null });
    }
    for (const entry of adopted.values()) if (SLUG.test(entry.slug)) slugs.push({ slug: entry.slug, entry });
    // A missing bot.json is stamped "missing", so a half-made Bot is picked up once it's written.
    // Folders are stamped too: an unreadable Bot whose (adopted) folder goes away must drop out.
    const [files, folders] = await Promise.all([stampAll(slugs.map(({ slug }) => metadataFile(slug))), stampAll(slugs.map(({ slug }) => directory(slug)))]);
    const stamps = new Map([...before, ...files]);
    const add = async (slug: string, entry: AdoptedBot | null): Promise<Bot | null> => {
      try {
        const file = metadataFile(slug);
        const meta = JSON.parse(await fs.readFile(file, "utf8"));
        const problem = metadataProblem(meta);
        if (problem) throw new Error(problem);
        const workspaceRoot = directory(slug);
        const createdAt = typeof meta.createdAt === "string" && meta.createdAt ? meta.createdAt : (await fs.stat(file)).birthtime.toISOString();
        reportedUnreadable.delete(slug);
        return {
          label: "", shape: "sphere", color: "teal", section: null, pinned: false,
          hidden: false, primary: false, notifications: true, projectId: null, mainThreadId: null,
          ...meta, name: typeof meta.name === "string" && meta.name.trim() ? meta.name : slug,
          ...(meta.sharedSkills !== undefined ? (sanitizeSharedSkills(meta.sharedSkills).length ? { sharedSkills: sanitizeSharedSkills(meta.sharedSkills) } : { sharedSkills: [] }) : {}),
          ...(meta.disabledSkills !== undefined ? { disabledSkills: sanitizeDisabledSkills(meta.disabledSkills) } : {}),
          ...(meta.material !== undefined ? { material: avatarMaterial(meta.material) } : {}),
          creator: meta.creator === true, createdAt,
          slug, workspaceRoot, adopted: Boolean(entry),
          environmentId: typeof meta.activeEnvironmentId === "string" && meta.activeEnvironmentId ? meta.activeEnvironmentId : (entry?.environmentId ?? "local"),
          dataDir: entry ? path.join(workspaceRoot, ADOPTED_DATA) : workspaceRoot,
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          try { await fs.access(directory(slug)); }
          catch (directoryError) {
            if ((directoryError as NodeJS.ErrnoException).code === "ENOENT") {
              reportedUnreadable.delete(slug);
              return null;
            }
          }
        }
        unreadable.add(slug);
        if (!reportedUnreadable.has(slug)) {
          reportedUnreadable.add(slug);
          console.error(`Skipping Bot ${slug}: unreadable metadata`);
        }
        return null;
      }
    };
    const bots = (await Promise.all(slugs.map(({ slug, entry }) => add(slug, entry)))).filter((bot): bot is Bot => bot !== null);
    bots.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.slug.localeCompare(b.slug));
    // Keep it only if nothing changed while it loaded: no write here, and the roots look as they did.
    for (const slug of unreadable) stamps.set(directory(slug), folders.get(directory(slug))!);
    const after = await stampAll(fixed);
    if (loadStarted === generation && fixed.every((file) => after.get(file) === before.get(file))) {
      snapshot = { bots: structuredClone(bots), adopted, unreadable, stamps };
    }
    return bots;
  }

  async function persistMetadata(bot: { slug: string; [key: string]: unknown }, options?: { preserveMtimeMs?: number }) {
    invalidate();
    const raw = withoutDerived(bot);
    const persisted = sanitizePersisted ? sanitizePersisted(raw) : raw;
    try { await writeJson(metadataFile(bot.slug), persisted, options); }
    finally { invalidate(); }
  }

  async function reconcile(preferredCreator?: string) {
    const bots = await loadBots();
    let selection: { slug: string | null } | null = null;
    try {
      const parsed = await readJson(selectionFile, null);
      if (
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
        && (parsed.slug === null || (typeof parsed.slug === "string" && SLUG.test(parsed.slug)))
      ) {
        selection = { slug: parsed.slug };
      }
    } catch {
      selection = null;
    }
    const selectionStat = selection !== null ? await fs.stat(selectionFile).catch(() => null) : null;
    // A persisted non-empty choice outranks every legacy/self-written primary flag.
    // A freshly booted node with `{"slug": null}` (or corrupt selection file) has not chosen a Main Bot yet,
    // so a synced `primary: true` flag is still honored instead of falling back to the first Bot in sort order.
    const visible = bots.filter((bot) => !bot.hidden);
    const selectedSlug = selection?.slug ?? null;
    const unavailableMain = selectedSlug !== null && unreadable.has(selectedSlug);
    const main = unavailableMain ? null : (selectedSlug ? bots.find((bot) => bot.slug === selectedSlug) : null)
      ?? (selectedSlug === null ? visible.find((bot) => bot.primary) : null)
      ?? visible[0] ?? bots[0] ?? null;
    const autoFallback = !main || !(selection === null && main.primary);
    const wroteSelection = !unavailableMain && (selection === null || selection.slug !== (main?.slug ?? null));
    if (wroteSelection) {
      // Automatic fallback selection uses mtimeMs = 1 so it never outranks a peer's created or explicit
      // selection arriving mid-sync. Legacy pre-main-bot.json migrations with `primary: true` keep real mtime.
      await writeJson(selectionFile, { slug: main?.slug ?? null }, autoFallback ? { preserveMtimeMs: 1 } : undefined);
      await fs.unlink(explicitSelectionFile).catch(() => {});
    }
    const provisionalMain = Boolean(
      main && ((wroteSelection && autoFallback) || (!wroteSelection && selectionStat && Math.floor(selectionStat.mtimeMs) <= 1)),
    );
    const candidates = bots.filter((bot) => bot.creator && !bot.hidden && bot.slug !== main?.slug);
    const archived = candidates.some((bot) => bot.projectId) ? await archivedProjects() : null;
    const eligible = candidates.filter((bot) => !bot.projectId || !archived?.has(bot.projectId));
    const creator = eligible.find((bot) => bot.slug === preferredCreator)
      ?? eligible.sort((a, b) => (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt))[0];
    for (const bot of bots) {
      const primary = bot.slug === main?.slug;
      const isCreator = bot.slug === creator?.slug;
      if (bot.primary !== primary || bot.creator !== isCreator || (primary && bot.hidden)) {
        // When `main` is only a provisional fallback (e.g. an empty joining node read by the provisioner before
        // `.botapp/main-bot.json` arrives), never persist destructive `creator: false` or `hidden: false` writes
        // onto disk with a fresh mtime that would sync back and erase the source's Creator/visibility state.
        const preserveProvisionalFields = provisionalMain && primary;
        const primaryMirrorOnly = (bot.primary !== primary && bot.creator === isCreator && !(primary && bot.hidden)) || preserveProvisionalFields;
        const prevStat = primaryMirrorOnly ? await fs.stat(metadataFile(bot.slug)).catch(() => null) : null;
        if (preserveProvisionalFields) {
          if (bot.primary !== primary) {
            onBeforeLocalBindingWrite?.(bot.slug);
            await persistMetadata({ ...bot, primary }, prevStat ? { preserveMtimeMs: prevStat.mtimeMs } : undefined);
            bot.primary = primary;
            bot.creator = isCreator;
            if (primary) bot.hidden = false;
            await onBotChanged(bot, { localBindingOnly: true });
          } else {
            bot.creator = isCreator;
            if (primary) bot.hidden = false;
          }
          continue;
        }
        bot.primary = primary;
        bot.creator = isCreator;
        if (primary) bot.hidden = false;
        if (primaryMirrorOnly) onBeforeLocalBindingWrite?.(bot.slug);
        await persistMetadata(bot, prevStat ? { preserveMtimeMs: prevStat.mtimeMs } : undefined);
        await onBotChanged(bot, primaryMirrorOnly ? { localBindingOnly: true } : undefined);
      }
    }
    return bots;
  }

  async function choose(slug: string, options?: { preserveMtimeMs?: number; explicit?: boolean }): Promise<Bot[]> {
    directory(slug);
    const bots = await reconcile();
    const target = bots.find((bot) => bot.slug === slug);
    if (!target) throw failure("Bot not found", 404);
    // Commit the authority first. A restart repairs flags if interrupted afterward.
    await writeJson(selectionFile, { slug }, options?.preserveMtimeMs ? { preserveMtimeMs: options.preserveMtimeMs } : undefined);
    if (options?.explicit === false) {
      await fs.unlink(explicitSelectionFile).catch(() => {});
    } else {
      await writeJson(explicitSelectionFile, { slug }).catch(() => {});
    }
    if (target.hidden) {
      target.hidden = false;
      await persistMetadata(target);
    }
    return reconcile();
  }

  // Callers that ask for the list together share one queued run; each gets its own copy. A run
  // that has started takes no more callers, and a write queued after it starts a new one, so a
  // caller never gets a list from before something it queued earlier.
  let queuedList: Promise<Bot[]> | null = null;
  function change<T>(operation: () => T | Promise<T>): Promise<T> {
    queuedList = null;
    return exclusive(operation);
  }
  function list() {
    if (!queuedList) {
      const run: Promise<Bot[]> = exclusive(() => {
        if (queuedList === run) queuedList = null;
        return reconcile();
      });
      queuedList = run;
    }
    return queuedList.then((bots) => structuredClone(bots));
  }

  return {
    roster: () => exclusive(loadBots),
    list,
    /** Forget the cached roster, e.g. when a watcher sees a Bot's files change. */
    invalidate,
    /** Serialize an external replacement (e.g. node-sync writing `main-bot.json` or `bot.json`) with local writers. */
    applyExternal: (write: () => Promise<boolean>) => change(async () => {
      const applied = await write();
      if (applied) invalidate();
      return applied;
    }),
    refreshInstructions: () => change(async () => {
      for (const bot of await reconcile()) await onBotChanged(bot);
    }),
    get: (slug: string) => exclusive(async () => {
      directory(slug);
      return (await reconcile()).find((bot) => bot.slug === slug) ?? null;
    }),
    select: (slug: string) => change(() => choose(slug)),
    save: (slug: string, patch: BotPatch, { create = false, expectedPlacement }: BotSaveOptions = {}) => change(async () => {
      directory(slug);
      const bots = await reconcile();
      const current = bots.find((bot) => bot.slug === slug);
      if (!current && !create) throw failure("Bot not found", 404);
      if (expectedPlacement && current) {
        const currentEnv = typeof current.activeEnvironmentId === "string" && current.activeEnvironmentId ? current.activeEnvironmentId : "local";
        const currentEpoch = typeof current.placementEpoch === "number" ? current.placementEpoch : 0;
        if (currentEnv !== expectedPlacement.environmentId || currentEpoch !== expectedPlacement.epoch) {
          throw failure("Bot placement changed while provisioning.", 409);
        }
        if (expectedPlacement.projectId !== undefined && (current.projectId ?? null) !== (expectedPlacement.projectId ?? null)) {
          throw failure("Bot project changed while provisioning.", 409);
        }
      }
      if ("primary" in patch && typeof patch.primary !== "boolean") throw failure("primary must be a boolean", 400);
      if ("creator" in patch && typeof patch.creator !== "boolean") throw failure("creator must be a boolean", 400);
      if (patch.creator === true && (current?.primary || patch.primary === true)) {
        throw failure("The Main Bot cannot be the Bot Creator.");
      }
      if ("hidden" in patch && typeof patch.hidden !== "boolean") throw failure("hidden must be a boolean", 400);
      if (current?.primary && (patch.hidden === true || patch.primary === false)) {
        throw failure("Choose another main Bot first.");
      }
      const { primary: requestedMain, ...clean } = withoutDerived(patch);
      if ("sharedSkills" in clean) {
        if (!Array.isArray(clean.sharedSkills)) throw failure("sharedSkills must be a list", 400);
        clean.sharedSkills = sanitizeSharedSkills(clean.sharedSkills);
      }
      if ("disabledSkills" in clean) {
        if (!Array.isArray(clean.disabledSkills)) throw failure("disabledSkills must be a list", 400);
        clean.disabledSkills = sanitizeDisabledSkills(clean.disabledSkills);
      }
      if ("material" in clean) clean.material = avatarMaterial(clean.material);
      const cleanKeys = Object.keys(clean);
      const isReservationOnly = Boolean(
        !create
        && current
        && requestedMain === undefined
        && cleanKeys.length > 0
        && cleanKeys.every((key) => RESERVATION_KEYS.has(key)),
      );
      const isLocalBindingOnly = isReservationOnly || Boolean(
        !create
        && current
        && requestedMain === undefined
        && !hasExplicitPlacementMeta(current)
        && !hasExplicitPlacementMeta(clean)
        && cleanKeys.length > 0
        && cleanKeys.every((key) =>
          LOCAL_BINDING_KEYS.has(key)
          || (key === "model" && clean.model === null && (current.model === undefined || current.model === null)),
        ),
      );
      if (isLocalBindingOnly) {
        const file = metadataFile(slug);
        const [prevStat, rawOnDisk] = await Promise.all([
          fs.stat(file).catch(() => null),
          readJson(file, null).catch(() => null),
        ]);
        const base = rawOnDisk && typeof rawOnDisk === "object" && !Array.isArray(rawOnDisk)
          ? { ...(rawOnDisk as Record<string, unknown>) }
          : { ...withoutDerived(current!) };
        for (const key of cleanKeys) {
          if (LOCAL_BINDING_KEYS.has(key)) base[key] = clean[key];
        }
        const problem = metadataProblem(withoutDerived(base));
        if (problem) throw failure(problem, 400);
        onBeforeLocalBindingWrite?.(slug);
        await persistMetadata({ ...base, slug }, prevStat ? { preserveMtimeMs: prevStat.mtimeMs } : undefined);
        const updated = await reconcile();
        const saved = updated.find((bot) => bot.slug === slug)!;
        await onBotChanged(saved, { localBindingOnly: true });
        return saved;
      }
      const rawBeforeSave = !create ? await readJson(metadataFile(slug), null).catch(() => null) : null;
      const diskBeforeSave = rawBeforeSave && typeof rawBeforeSave === "object" && !Array.isArray(rawBeforeSave)
        ? rawBeforeSave as Record<string, unknown>
        : null;
      const nowIso = new Date().toISOString();
      const next = { ...current, ...clean, slug, primary: current?.primary ?? false, updatedAt: nowIso };
      // When a placed Bot's project or main thread binding changes without an explicit `placements` patch,
      // keep `placements[activeEnvironmentId]` and its `updatedAt` timestamp in sync so peer sync can
      // distinguish newer binding updates from profile-only edits even while an active host is offline.
      const activeEnv = typeof next.activeEnvironmentId === "string" && next.activeEnvironmentId && next.activeEnvironmentId !== "local"
        ? next.activeEnvironmentId
        : null;
      const bindingChanged = Boolean(
        activeEnv
        && !("placements" in clean)
        && (
          ("projectId" in clean && clean.projectId !== current?.projectId)
          || ("mainThreadId" in clean && clean.mainThreadId !== current?.mainThreadId)
        ),
      );
      if (bindingChanged && activeEnv && next.projectId && next.mainThreadId) {
        const existingPlacements = next.placements && typeof next.placements === "object" && !Array.isArray(next.placements)
          ? { ...(next.placements as Record<string, Record<string, unknown>>) }
          : {};
        const prevEntry = existingPlacements[activeEnv] && typeof existingPlacements[activeEnv] === "object"
          ? existingPlacements[activeEnv]
          : {};
        existingPlacements[activeEnv] = {
          ...prevEntry,
          environmentId: activeEnv,
          projectId: next.projectId,
          mainThreadId: next.mainThreadId,
          role: typeof prevEntry.role === "string" ? prevEntry.role : "active",
          updatedAt: nowIso,
        };
        next.placements = existingPlacements as Bot["placements"];
      }
      // If `reconcile()` masked `creator` or `hidden` in memory for a provisional fallback Main Bot without
      // persisting it, an unrelated save (e.g. clearing `instructionsSeed`) must not flush those masked flags to disk.
      if (diskBeforeSave && requestedMain !== true) {
        if (!("creator" in clean) && typeof diskBeforeSave.creator === "boolean" && diskBeforeSave.creator !== current?.creator) {
          next.creator = diskBeforeSave.creator;
        }
        if (!("hidden" in clean) && typeof diskBeforeSave.hidden === "boolean" && diskBeforeSave.hidden !== current?.hidden) {
          next.hidden = diskBeforeSave.hidden;
        }
      }
      if (requestedMain === true) next.hidden = false;
      // A new still without a new sheet means the pet is gone, or the animation would disagree with the picture.
      const stored: Record<string, unknown> = { ...current };
      if (stored.avatarPetdex && "avatarImage" in clean && !("avatarPetdex" in clean) && clean.avatarImage !== stored.avatarImage) Object.assign(next, { avatarPetdex: null });
      // The same for the animation: a new still without a new animation would play over the wrong picture.
      if (stored.avatarAnimation && "avatarImage" in clean && !("avatarAnimation" in clean) && clean.avatarImage !== stored.avatarImage) Object.assign(next, { avatarAnimation: null });
      // The loader skips a record with the wrong field types, so never write one.
      const problem = metadataProblem(withoutDerived(next));
      if (problem) throw failure(problem, 400);
      await persistMetadata(next);
      // Creating the first Bot on a node establishes it as Main Bot at mtimeMs = 2 (outranking an empty replica's
      // automatic `reconcile()` fallback at mtimeMs = 1 while yielding to explicit `select()` choices and to a
      // primary's Main Bot during `joinPeer`, even if additional Bots are created locally before joining).
      const updated = requestedMain === true
        ? await choose(slug)
        : (create && bots.length === 0)
          ? await choose(slug, { preserveMtimeMs: 2, explicit: false })
          : await reconcile(patch.creator === true ? slug : undefined);
      // Just written, so the reload has it.
      const saved = updated.find((bot) => bot.slug === slug)!;
      await onBotChanged(saved);
      return saved;
    }),
    remove: (slug: string) => change(async () => {
      directory(slug);
      const bots = await reconcile();
      const current = bots.find((bot) => bot.slug === slug);
      if (!current) throw failure("Bot not found", 404);
      // Its folder is the user's project: it is never moved to the trash.
      if (current.adopted) throw failure("This Bot was made from a project. Turn it back into a plain project instead.");
      if (current.primary && bots.length > 1) throw failure("Choose another main Bot before deleting this Bot.");
      const trash = path.join(botsRoot, ".botapp", "trash");
      await fs.mkdir(trash, { recursive: true });
      if (current.creator) await persistMetadata({ ...current, creator: false });
      invalidate();
      await fs.rename(directory(slug), path.join(trash, `${slug}-${Date.now()}`));
      return reconcile();
    }),
    /**
     * Turns an adopted Bot back into a plain project: `undo` takes its files away and unregisters it,
     * while no other change to the Bots can run.
     */
    release: (slug: string, undo: (bot: Bot) => Promise<unknown>) => change(async () => {
      directory(slug);
      const bots = await reconcile();
      const current = bots.find((bot) => bot.slug === slug);
      if (!current) throw failure("Bot not found", 404);
      if (!current.adopted) throw failure("Only a Bot made from a project can be turned back into one.");
      if (current.primary && bots.length > 1) throw failure("Choose another main Bot first.");
      if (current.creator) await persistMetadata({ ...current, creator: false });
      invalidate();
      try { await undo(current); }
      finally { invalidate(); }
      return reconcile();
    }),
  };
}
