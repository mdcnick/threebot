// Peer-to-peer Threebot state sync over HTTPS (Tailscale or paired peer URLs).
// Replicates portable Bot state (bot.json, AGENTS.md, memory/, library/, .bot/skills/, .bot/avatar-images/, last-context.md),
// .botapp/ shared JSON files, and vault.enc (encrypted ciphertext only!) between Threebot nodes so
// any online node (e.g. Air M5) can take over seamlessly if the NAS goes down.
// Conflict rule:
// - For `.bot/bot.json`: higher `placementEpoch` always wins, then `mtimeMs`. Machine-local T3 bindings
//   (`provisioningMain`, `provisioningBrief`, and `projectId`/`mainThreadId` for unplaced local Bots) stay
//   machine-local so peers never clobber each other's local T3 projects or trigger provisioner loops.
// - For `.botapp/main-bot.json`: a real selection (`{"slug": "<bot>"}`) outranks an empty `{"slug": null}`
//   from a freshly booted node; ties resolve by newer `mtimeMs`.
// - For all other files: different SHA-256 -> newer `mtimeMs` wins.
// There are no deletion tombstones, exactly as for memory/ and library/: removing a file on one node does
// not remove it on another, it simply stops being sent from here. Each node then projects the canonical
// skills it received into its own harness folders (bot-skills-sync.mts); the manifest never travels.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { link, lstat, mkdir, open, readdir, readFile, realpath, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { readAdopted } from "./adopted-bots.mts";
import { composeAgentsMd, ownerText, splitManaged } from "./bot-template.mts";
import type { Pinned } from "./external-fetch.mts";
import { withFileLock } from "./file-lock.mts";
import { pairedRoutesFile, readRoutes, safeOrigin } from "./machines.mts";
import {
  fetchPinnedPeer,
  formatPeerError,
  formatPeerHttpError,
  PeerRequestError,
  redactSensitiveText,
  resolvePeerAddresses,
  type PeerDiagnostic,
} from "./peer-network.mts";

export type ClusterPeer = {
  id: string;
  label: string;
  url: string;
  lastSyncedAt: string | null;
  lastError: string | null;
  lastDiagnostic?: PeerDiagnostic | null;
  requirePrivate?: boolean;
  /** True while an initial join bootstrap has not yet completed cleanly (retries prefer primary starter overrides). */
  pendingBootstrap?: boolean;
  /** Recorded when a fresh single-starter node begins bootstrap so retries after partial pulls still yield its starter Main Bot. */
  pendingStarterMain?: { slug: string; mtimeMs: number };
  /** Recorded when a node begins bootstrap with unmodified starter AGENTS.md files so unchanged starters yield on PUT. */
  pendingStarterAgents?: Record<string, number>;
  /** Bot slugs whose legacy starter `bot.json` was replaced on this peer while `AGENTS.md` override is still pending. */
  pendingLegacyAgentsSlugs?: string[];
  /** Last synced semantic portable hash (ignoring `updatedAt`) per Bot slug, used for 3-way merge against legacy binding writes. */
  syncedBotHashes?: Record<string, string>;
  /** Last synced portable `AGENTS.md` owner hash per Bot slug, used for 3-way merge against legacy managed-block regenerations. */
  syncedAgentsHashes?: Record<string, string>;
  /** Unprovisioned legacy `bot.json` sha256 deferred for one sync pass to avoid same-ms reservation races before pushing to stuck peers. */
  deferredLegacyUnprovisioned?: Record<string, string>;
};

export type ClusterConfig = {
  clusterId: string;
  clusterToken: string;
  selfId?: string;
  peers: ClusterPeer[];
  /**
   * Read-only conflict-resolution markers for untouched starter `AGENTS.md` files whose colliding starter
   * `bot.json` was replaced. Keeps the starter exception in conflict resolution without lowering the live
   * file's on-disk mtime (so a concurrent in-place edit can never be backdated).
   */
  supersededStarterAgents?: Record<string, { sha256: string; mtimeMs: number }>;
};

export type SyncFileEntry = {
  /** POSIX-style relative path under botsRoot (or "vault.enc" for the encrypted vault). */
  path: string;
  sha256: string;
  size: number;
  mtimeMs: number;
  /** For `.bot/bot.json`: monotonic placement epoch; for `.botapp/main-bot.json`: 1 for real slug vs 0 for null. */
  epoch?: number;
  /** For unplaced epoch-0 `.bot/bot.json`: parsed `createdAt` epoch ms to distinguish established bots from colliding starters. */
  originAt?: number;
  /** For unplaced epoch-0 `.bot/bot.json`: true when the record is an unconfigured starter (no label/avatar/skills). */
  starter?: boolean;
};

/** Wire capabilities advertised in `GET /api/cluster/manifest` and sent in `x-threebot-sync-capabilities`. */
export const SYNC_CAPABILITIES = {
  portableBotJson: true,
  portableAgentsMd: true,
} as const;

export type SyncClientCapabilities = {
  portableBotJson: boolean;
  portableAgentsMd: boolean;
};

export const SYNC_CAPABILITIES_HEADER = "x-threebot-sync-capabilities";
export const SYNC_CAPABILITIES_HEADER_VALUE = "portable-bot-json,portable-agents-md";

/** Parse `x-threebot-sync-capabilities` from an incoming peer request (absent on older peers like 0.1.62). */
export function parseSyncCapabilitiesHeader(value: string | string[] | undefined): SyncClientCapabilities {
  const raw = Array.isArray(value) ? value.join(",") : String(value ?? "");
  const tokens = new Set(raw.split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean));
  return {
    portableBotJson: tokens.has("portable-bot-json"),
    portableAgentsMd: tokens.has("portable-agents-md"),
  };
}

type JoinTicket = { code: string; expiresAt: number };
type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const MAX_SYNC_FILE_BYTES = 10 * 1024 * 1024; // 10 MB per replicated file
const JOIN_CODE_TTL_MS = 10 * 60_000;
const BOTAPP_SYNC_FILES = new Set([
  "main-bot.json",
  "settings.json",
  "shared-memory.md",
  "projects.json",
  "rooms.json",
  "routine-alerts.json",
  "push.json",
  "mcp-fleet.json",
]);
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const AVATAR_IMAGE_FILE = /^[a-f0-9]{64}\.(?:png|webp)$/;
const ALWAYS_LOCAL_BOT_FIELDS = ["provisioningMain", "provisioningBrief"] as const;
const WIRE_OMITTED_BOT_FIELDS = [...ALWAYS_LOCAL_BOT_FIELDS, "primary"] as const;
const UNPLACED_LOCAL_BOT_FIELDS = ["projectId", "mainThreadId"] as const;

const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });

function eqSecret(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function isAllowedSkillSegment(seg: string): boolean {
  return (
    Boolean(seg) &&
    seg !== "." &&
    seg !== ".." &&
    seg !== "node_modules" &&
    !seg.startsWith(".") &&
    !seg.endsWith(".") &&
    !seg.endsWith(" ") &&
    !seg.toLowerCase().endsWith(".tmp")
  );
}

/** Validate a relative sync path so peers can never escape botsRoot or touch host secrets. */
export function isAllowedSyncPath(rel: string): boolean {
  if (!rel || rel.startsWith("/") || rel.includes("\\") || rel.split("/").includes("..")) return false;
  if (rel === "vault.enc") return true;
  if (rel.startsWith(".botapp/skills/")) {
    // The shared library: `.botapp/skills/<slug>/<file…>`, real files only, by the same rules as a Bot's
    // canonical folder (valid slug, no dotfiles, temporaries, node_modules or Windows-reserved names).
    const parts = rel.slice(".botapp/skills/".length).split("/");
    if (parts.length < 2) return false;
    const [slug, ...files] = parts;
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(slug)) return false;
    return files.every(isAllowedSkillSegment);
  }
  if (rel.startsWith(".botapp/")) {
    const name = rel.slice(".botapp/".length);
    return !name.includes("/") && BOTAPP_SYNC_FILES.has(name);
  }
  // Portable Bot folder files: `<slug>/<subpath>`
  const parts = rel.split("/");
  if (parts.length < 2) return false;
  const [slug, ...rest] = parts;
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) return false;
  const sub = rest.join("/");
  if (sub === ".bot/bot.json" || sub === ".bot/last-context.md" || sub === "AGENTS.md") return true;
  // Custom Bot avatar media (stills, animated WebPs, Petdex sheets): hashed filenames directly under `.bot/avatar-images/`.
  if (rest.length === 3 && rest[0] === ".bot" && rest[1] === "avatar-images" && AVATAR_IMAGE_FILE.test(rest[2])) return true;
  // A Bot's canonical skills: real files only, never the manifest, a temporary file or a hidden one.
  // Each machine projects them itself (see bot-skills-sync.mts), so only the canonical folder travels.
  if (sub.startsWith(".bot/skills/")) {
    // `.bot/skills/<slug>/<file…>`: a stray file beside the skills, a folder name Windows would refuse and a
    // temporary file are all refused, whatever their case.
    if (rest.length < 4) return false;
    const slug = rest[2];
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(slug)) return false;
    return rest.slice(3).every(isAllowedSkillSegment);
  }
  if (sub.startsWith("memory/") || sub.startsWith("library/")) {
    return !sub.endsWith(".tmp") && !rest.some((seg) => seg === ".git" || seg === "node_modules" || seg === "" || seg === ".");
  }
  return false;
}

function isBotSkillSyncPath(rel: string): boolean {
  if (rel.startsWith(".botapp/skills/")) return true;
  const parts = rel.split("/");
  return parts.length >= 4 && parts[1] === ".bot" && parts[2] === "skills";
}

function isBotAvatarSyncPath(rel: string): boolean {
  return expectedAvatarDigest(rel) !== null;
}

function expectedAvatarDigest(rel: string): string | null {
  const parts = rel.split("/");
  if (parts.length !== 4 || parts[1] !== ".bot" || parts[2] !== "avatar-images") return null;
  const match = /^([a-f0-9]{64})\.(?:png|webp)$/.exec(parts[3]);
  return match ? match[1] : null;
}

function isBotJsonSyncPath(rel: string): boolean {
  const parts = rel.split("/");
  return parts.length === 3 && parts[1] === ".bot" && parts[2] === "bot.json";
}

function isBotAgentsMdSyncPath(rel: string): boolean {
  const parts = rel.split("/");
  return parts.length === 2 && SLUG_RE.test(parts[0]) && parts[1] === "AGENTS.md";
}

function requiresRealParents(rel: string): boolean {
  return isBotSkillSyncPath(rel) || isBotAvatarSyncPath(rel);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasExplicitPlacement(meta: Record<string, unknown>): boolean {
  return typeof meta.activeEnvironmentId === "string"
    && meta.activeEnvironmentId.length > 0
    && meta.activeEnvironmentId !== "local";
}

function parseOriginAt(meta: Record<string, unknown>): number | undefined {
  if (typeof meta.createdAt !== "string" || !meta.createdAt) return undefined;
  const ms = Date.parse(meta.createdAt);
  return Number.isFinite(ms) ? ms : undefined;
}

const WIZARD_STARTER_LABELS = new Set([
  "A helpful generalist",
  "Ein hilfreicher Allrounder",
  "Un asistente generalista útil",
  "Un généraliste polyvalent",
  "頼れる万能アシスタント",
  "다재다능한 만능 도우미",
  "Um generalista prestativo",
  "全能型日常助手",
]);

const WIZARD_STARTER_BASE_INSTRUCTIONS = "Help with whatever the user asks. Be clear and brief.";
const WIZARD_STARTER_AUTONOMY_BLOCKS = new Set([
  "## Permissions\n\nAsk before taking any action that changes something. Propose what you'd do and wait for a yes.",
  "## Permissions\n\nDo routine work without asking. Ask first before anything that spends money, signs in, shares personal data or speaks for the user.",
  "## Permissions\n\nAct on your own judgment and report what you did. Still never share secrets.",
]);

/** True when owner instructions are blank or match the unmodified FirstRunWizard default `Threebot` template. */
function isDefaultStarterInstructions(slug: string, owner: string): boolean {
  const trimmed = owner.trim();
  if (!trimmed) return true;
  if (slug !== "threebot") return false;
  if (trimmed === WIZARD_STARTER_BASE_INSTRUCTIONS) return true;
  if (!trimmed.startsWith(`${WIZARD_STARTER_BASE_INSTRUCTIONS}\n\n`)) return false;
  const suffix = trimmed.slice(WIZARD_STARTER_BASE_INSTRUCTIONS.length + 2).trim();
  return WIZARD_STARTER_AUTONOMY_BLOCKS.has(suffix);
}

/** True when an unplaced Bot looks like a blank first-boot starter or unmodified FirstRunWizard default `Threebot`. */
function isUnconfiguredStarterBot(slug: string, meta: Record<string, unknown>): boolean {
  if (hasExplicitPlacement(meta)) return false;
  if (typeof meta.name === "string" && meta.name.trim() && meta.name.trim().toLowerCase() !== slug.toLowerCase()) return false;
  const label = typeof meta.label === "string" ? meta.label.trim() : "";
  const shape = typeof meta.shape === "string" ? meta.shape : "";
  const color = typeof meta.color === "string" ? meta.color : "";
  const isBlankTemplate = label === "" && (shape === "" || shape === "sphere") && (color === "" || color === "teal");
  const isWizardDefaultThreebot = slug === "threebot"
    && WIZARD_STARTER_LABELS.has(label)
    && (shape === "t3" || shape === "ball" || shape === "sphere" || shape === "")
    && (color === "violet" || color === "teal" || color === "");
  if (!isBlankTemplate && !isWizardDefaultThreebot) return false;
  if (typeof meta.instructions === "string" && meta.instructions.trim() && !isDefaultStarterInstructions(slug, meta.instructions)) return false;
  if (typeof meta.material === "string" && meta.material && meta.material !== "flat") return false;
  if (typeof meta.section === "string" && meta.section) return false;
  if (meta.pinned === true || meta.hidden === true || meta.creator === true) return false;
  if (meta.notifications === false) return false;
  if (meta.codingWork !== undefined && meta.codingWork !== null) return false;
  if (meta.budget !== undefined && meta.budget !== null) return false;
  if (meta.executorApproval !== undefined && meta.executorApproval !== null) return false;
  if (meta.policy === "pinned") return false;
  if (Array.isArray(meta.fallbackOrder) && meta.fallbackOrder.length > 0) return false;
  if (meta.model && typeof meta.model === "object") return false;
  if (typeof meta.avatarImage === "string" && meta.avatarImage.length > 0) return false;
  if (typeof meta.avatarAnimation === "string" && meta.avatarAnimation.length > 0) return false;
  if (typeof meta.avatarPetdex === "string" && meta.avatarPetdex.length > 0) return false;
  if (meta.avatarDefinition && typeof meta.avatarDefinition === "object") return false;
  if (Array.isArray(meta.sharedSkills) && meta.sharedSkills.length > 0) return false;
  if (Array.isArray(meta.disabledSkills) && meta.disabledSkills.length > 0) return false;
  return true;
}

/** Deterministic key ordering so two nodes with the same portable fields hash to the exact same SHA-256. */
function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalizeJson(value[key]);
  }
  return out;
}

/**
 * Project `.bot/bot.json` into its portable wire representation:
 * - Always omits ephemeral local provisioning reservations (`provisioningMain`, `provisioningBrief`) and
 *   the derived `primary` mirror (`.botapp/main-bot.json` is the authoritative selection; omitting `primary`
 *   prevents ping-pong loops when one node has a local adopted Main Bot and another selects a portable Bot).
 * - When the Bot has no explicit non-local `activeEnvironmentId`, also omits machine-local `projectId`
 *   and `mainThreadId` so two nodes never overwrite each other's local T3 bindings or loop provisioning.
 */
function portableBotJson(rawBytes: Buffer, slug?: string, options?: { includePrimary?: boolean }): {
  bytes: Buffer;
  sha256: string;
  meta: Record<string, unknown> | null;
  epoch?: number;
  originAt?: number;
  starter?: boolean;
  explicitlyPlaced: boolean;
} {
  try {
    const parsed = JSON.parse(rawBytes.toString("utf8"));
    if (!isPlainObject(parsed)) {
      return { bytes: rawBytes, sha256: createHash("sha256").update(rawBytes).digest("hex"), meta: null, explicitlyPlaced: false };
    }
    const portable: Record<string, unknown> = { ...parsed };
    const omitFields = options?.includePrimary ? ALWAYS_LOCAL_BOT_FIELDS : WIRE_OMITTED_BOT_FIELDS;
    for (const key of omitFields) delete portable[key];
    // A node's own Main Bot cannot hold `creator: true`, so its `creator: false` is forced by local Main Bot
    // selection rather than an explicit user removal of Bot Creator. Omit forced `creator: false` on the wire
    // so label/metadata edits on this node never clear Bot Creator on a peer with an adopted Main Bot.
    if (!options?.includePrimary && parsed.primary === true && parsed.creator === false) {
      delete portable.creator;
    }
    const explicitlyPlaced = hasExplicitPlacement(portable);
    if (!explicitlyPlaced) {
      for (const key of UNPLACED_LOCAL_BOT_FIELDS) delete portable[key];
    }
    const bytes = Buffer.from(JSON.stringify(canonicalizeJson(portable), null, 2) + "\n");
    const epoch = typeof parsed.placementEpoch === "number" ? parsed.placementEpoch : undefined;
    const originAt = parseOriginAt(parsed);
    const starter = !explicitlyPlaced && (epoch ?? 0) === 0 && slug ? isUnconfiguredStarterBot(slug, parsed) : false;
    return { bytes, sha256: createHash("sha256").update(bytes).digest("hex"), meta: parsed, epoch, originAt, starter, explicitlyPlaced };
  } catch {
    return { bytes: rawBytes, sha256: createHash("sha256").update(rawBytes).digest("hex"), meta: null, explicitlyPlaced: false };
  }
}

/**
 * Merge a winning incoming `.bot/bot.json` with this machine's local T3 bindings:
 * - Unplaced incoming Bots never overwrite this node's local `projectId`/`mainThreadId` (even when sent by
 *   an older unpatched peer that still puts raw local IDs on the wire).
 * - Explicitly placed incoming Bots (`activeEnvironmentId` set, e.g. planned move or failover) carry their
 *   placement's `projectId`/`mainThreadId`, while still never importing foreign in-flight provisioning state.
 * - When `selfEnvironmentId` matches the Bot's `activeEnvironmentId` at the same `placementEpoch`, this host
 *   is the active owner of the placement and preserves its own live `projectId`/`mainThreadId`/`placements[self]`
 *   so a stale profile edit from another node can never roll back a recreated main thread.
 * - Preserves this node's local derived `primary` flag when updating an existing Bot so adopted-Main-Bot
 *   nodes never ping-pong `primary` flips with peers selecting a portable Main Bot.
 */
function placementUpdatedAtMs(placements: unknown, envId: string): number | null {
  if (!isPlainObject(placements) || !Object.hasOwn(placements, envId)) return null;
  const entry = placements[envId];
  if (!isPlainObject(entry) || typeof entry.updatedAt !== "string") return null;
  const ms = Date.parse(entry.updatedAt);
  return Number.isFinite(ms) ? ms : null;
}

function hasNewerLocalPlacementBinding(
  local: Record<string, unknown>,
  incoming: Record<string, unknown>,
): { newer: boolean; promotePlacement?: Record<string, unknown> } {
  if (!hasExplicitPlacement(local) || !hasExplicitPlacement(incoming)) return { newer: false };
  if (local.activeEnvironmentId !== incoming.activeEnvironmentId) return { newer: false };
  const localEpoch = typeof local.placementEpoch === "number" ? local.placementEpoch : 0;
  const incomingEpoch = typeof incoming.placementEpoch === "number" ? incoming.placementEpoch : 0;
  if (localEpoch !== incomingEpoch) return { newer: false };
  const activeEnv = String(local.activeEnvironmentId);
  const localPlacementMs = placementUpdatedAtMs(local.placements, activeEnv);
  const incomingPlacementMs = placementUpdatedAtMs(incoming.placements, activeEnv);
  if (localPlacementMs !== null && incomingPlacementMs !== null && localPlacementMs > incomingPlacementMs) {
    return { newer: true };
  }
  // Pre-upgrade v0.1.62 rebind: the old registry updated top-level `projectId`/`mainThreadId` without updating
  // `placements[activeEnv]`. When both copies share the same placement timestamp, `incoming` still holds that
  // original `(projectId, mainThreadId)`, and `local` has already rebound to a different non-null binding,
  // `local`'s binding is strictly newer than `incoming`'s stale initial binding.
  if (
    localPlacementMs !== null
    && incomingPlacementMs !== null
    && localPlacementMs === incomingPlacementMs
    && isPlainObject(local.placements)
    && isPlainObject(local.placements[activeEnv])
  ) {
    const lp = local.placements[activeEnv] as Record<string, unknown>;
    const lpProject = typeof lp.projectId === "string" ? lp.projectId : null;
    const lpThread = typeof lp.mainThreadId === "string" ? lp.mainThreadId : null;
    const incomingMatchesInitial =
      lpProject !== null
      && lpThread !== null
      && incoming.projectId === lpProject
      && incoming.mainThreadId === lpThread;
    const localHasRebound = Boolean(
      (typeof local.projectId === "string" && local.projectId && local.projectId !== lpProject)
      || (typeof local.mainThreadId === "string" && local.mainThreadId && local.mainThreadId !== lpThread),
    );
    if (incomingMatchesInitial && localHasRebound) {
      const promotePlacement =
        typeof local.projectId === "string" && local.projectId && typeof local.mainThreadId === "string" && local.mainThreadId
          ? {
              ...lp,
              environmentId: activeEnv,
              projectId: local.projectId,
              mainThreadId: local.mainThreadId,
              updatedAt: new Date(localPlacementMs + 1).toISOString(),
            }
          : undefined;
      return { newer: true, promotePlacement };
    }
  }
  return { newer: false };
}

function mergeIncomingBotJsonDetailed(
  localRawBytes: Buffer | null,
  incomingRawBytes: Buffer,
  options?: { selfEnvironmentId?: string | null },
): { bytes: Buffer; preservedActiveHostBinding: boolean } {
  let incoming: unknown;
  try { incoming = JSON.parse(incomingRawBytes.toString("utf8")); }
  catch { return { bytes: incomingRawBytes, preservedActiveHostBinding: false }; }
  if (!isPlainObject(incoming)) return { bytes: incomingRawBytes, preservedActiveHostBinding: false };

  let local: Record<string, unknown> | null = null;
  if (localRawBytes) {
    try {
      const parsedLocal = JSON.parse(localRawBytes.toString("utf8"));
      if (isPlainObject(parsedLocal)) local = parsedLocal;
    } catch {}
  }

  const merged: Record<string, unknown> = { ...incoming };
  for (const key of ALWAYS_LOCAL_BOT_FIELDS) delete merged[key];
  if (local) {
    if (Object.hasOwn(local, "primary")) merged.primary = local.primary;
    else delete merged.primary;
    if (!Object.hasOwn(incoming, "creator") && Object.hasOwn(local, "creator")) {
      merged.creator = local.creator;
    }
  }

  let preservedActiveHostBinding = false;
  if (hasExplicitPlacement(merged)) {
    if (local && local.activeEnvironmentId === merged.activeEnvironmentId) {
      const localEpoch = typeof local.placementEpoch === "number" ? local.placementEpoch : 0;
      const mergedEpoch = typeof merged.placementEpoch === "number" ? merged.placementEpoch : 0;
      const activeEnv = String(local.activeEnvironmentId);
      const selfEnvId = options?.selfEnvironmentId ?? null;
      const isActiveHostSameEpoch = Boolean(
        selfEnvId && selfEnvId !== "local" && localEpoch === mergedEpoch && activeEnv === selfEnvId,
      );
      const localBindingCheck = hasNewerLocalPlacementBinding(local, merged);
      if (isActiveHostSameEpoch || localBindingCheck.newer) {
        for (const key of ALWAYS_LOCAL_BOT_FIELDS) {
          if (Object.hasOwn(local, key)) merged[key] = local[key];
        }
        if (Object.hasOwn(local, "projectId")) merged.projectId = local.projectId;
        else delete merged.projectId;
        if (Object.hasOwn(local, "mainThreadId")) merged.mainThreadId = local.mainThreadId;
        else delete merged.mainThreadId;
        if (localBindingCheck.promotePlacement) {
          merged.placements = {
            ...(isPlainObject(merged.placements) ? merged.placements : {}),
            [activeEnv]: localBindingCheck.promotePlacement,
          };
        } else if (isPlainObject(local.placements) && Object.hasOwn(local.placements, activeEnv)) {
          merged.placements = {
            ...(isPlainObject(merged.placements) ? merged.placements : {}),
            [activeEnv]: local.placements[activeEnv],
          };
        }
        preservedActiveHostBinding = local.projectId !== incoming.projectId || local.mainThreadId !== incoming.mainThreadId;
      } else if (!merged.projectId || local.projectId === merged.projectId) {
        for (const key of ALWAYS_LOCAL_BOT_FIELDS) {
          if (Object.hasOwn(local, key)) merged[key] = local[key];
        }
        if (!merged.projectId && local.projectId) {
          merged.projectId = local.projectId;
          if (!merged.mainThreadId && local.mainThreadId) merged.mainThreadId = local.mainThreadId;
        }
      }
    }
  } else {
    for (const key of UNPLACED_LOCAL_BOT_FIELDS) delete merged[key];
    if (local && !hasExplicitPlacement(local)) {
      for (const key of [...UNPLACED_LOCAL_BOT_FIELDS, ...ALWAYS_LOCAL_BOT_FIELDS]) {
        if (Object.hasOwn(local, key)) merged[key] = local[key];
      }
    }
  }
  return { bytes: Buffer.from(JSON.stringify(merged, null, 2) + "\n"), preservedActiveHostBinding };
}

/** Smallest representable IEEE-754 float64 strictly greater than `ms` (~244ns at epoch ms), used as sub-ms CAS for legacy peers. */
function nextAfterMtimeMs(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 1;
  const buf = new ArrayBuffer(8);
  const f = new Float64Array(buf);
  const u = new BigUint64Array(buf);
  f[0] = ms;
  u[0] += 1n;
  return Number.isFinite(f[0]) && f[0] > ms ? f[0] : ms + 1;
}

/** Semantic portable profile hash of `bot.json` ignoring `updatedAt`, T3 bindings (`projectId`/`mainThreadId`/`placements`), and absent-vs-null/default fields. */
function portableBotSemanticSha(rawBytes: Buffer, slug: string): string | null {
  const portable = portableBotJson(rawBytes, slug);
  if (!portable.meta) return null;
  try {
    const parsed = JSON.parse(portable.bytes.toString("utf8"));
    if (!isPlainObject(parsed)) return null;
    delete parsed.updatedAt;
    delete parsed.projectId;
    delete parsed.mainThreadId;
    delete parsed.placements;
    const defaults: Record<string, unknown> = {
      label: "",
      shape: "sphere",
      color: "teal",
      material: "flat",
      pinned: false,
      hidden: false,
      notifications: true,
      policy: "auto",
    };
    for (const [key, val] of Object.entries(parsed)) {
      if (val === null || val === undefined) { delete parsed[key]; continue; }
      if (Object.hasOwn(defaults, key) && val === defaults[key]) { delete parsed[key]; continue; }
      if (Array.isArray(val) && val.length === 0 && (key === "sharedSkills" || key === "disabledSkills" || key === "fallbackOrder")) {
        delete parsed[key];
      }
    }
    return createHash("sha256").update(JSON.stringify(canonicalizeJson(parsed))).digest("hex");
  } catch {
    return null;
  }
}

/** Hash of portable bot.json ignoring `primary`/`creator` and `loadBots()` default-fill fields (detects reconcile-only rewrites during Stage 2). */
function portableBotShaWithoutPrimary(rawBytes: Buffer, slug: string): string | null {
  const portable = portableBotJson(rawBytes, slug);
  if (!portable.meta) return null;
  const copy: Record<string, unknown> = {
    label: "",
    shape: "sphere",
    color: "teal",
    section: null,
    pinned: false,
    hidden: false,
    notifications: true,
    ...portable.meta,
  };
  for (const key of ALWAYS_LOCAL_BOT_FIELDS) delete copy[key];
  if (!portable.explicitlyPlaced) {
    for (const key of UNPLACED_LOCAL_BOT_FIELDS) delete copy[key];
  }
  delete copy.primary;
  delete copy.creator;
  return createHash("sha256").update(JSON.stringify(canonicalizeJson(copy))).digest("hex");
}
/** Project `<slug>/AGENTS.md` to its portable owner instructions, omitting machine-local managed block IDs/paths. */
function portableAgentsMd(rawBytes: Buffer): { bytes: Buffer; sha256: string } {
  const text = rawBytes.toString("utf8");
  const owner = ownerText(text);
  const portableText = owner !== null ? (owner ? `${owner}\n` : "") : text;
  const bytes = Buffer.from(portableText, "utf8");
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** Apply incoming owner instructions to `<slug>/AGENTS.md` while keeping this machine's local managed block intact. */
function mergeIncomingAgentsMd(localRawBytes: Buffer | null, incomingRawBytes: Buffer): Buffer {
  const incomingText = incomingRawBytes.toString("utf8");
  const incomingOwner = ownerText(incomingText) ?? incomingText.replace(/\r?\n$/u, "");
  if (localRawBytes) {
    const localParts = splitManaged(localRawBytes.toString("utf8"));
    if (localParts) {
      return Buffer.from(composeAgentsMd(incomingOwner, localParts.managed), "utf8");
    }
  }
  return Buffer.from(incomingOwner ? `${incomingOwner}\n` : "", "utf8");
}

/** Validate `.botapp/main-bot.json` schema (`{"slug": null}` or `{"slug": "<valid-slug>"}`). */
function parseMainBotSelection(rawBytes: Buffer): { valid: true; slug: string | null } | { valid: false } {
  try {
    const parsed = JSON.parse(rawBytes.toString("utf8"));
    if (!isPlainObject(parsed)) return { valid: false };
    if (parsed.slug === null) return { valid: true, slug: null };
    if (typeof parsed.slug === "string" && SLUG_RE.test(parsed.slug)) return { valid: true, slug: parsed.slug };
    return { valid: false };
  } catch {
    return { valid: false };
  }
}

/** A valid Main Bot selection (`{"slug": "<valid-slug>"}`) outranks `{"slug": null}` from a fresh node. */
function mainBotSelectionEpoch(rawBytes: Buffer): number {
  const parsed = parseMainBotSelection(rawBytes);
  return parsed.valid && parsed.slug !== null ? 1 : 0;
}

/** Order synced files so avatar media lands first, non-hidden bots before `main-bot.json`, hidden bots next, and AGENTS.md last. */
function syncPathOrder(rel: string, hiddenBotPaths?: ReadonlySet<string>): number {
  if (isBotAvatarSyncPath(rel)) return 0;
  if (isBotJsonSyncPath(rel)) return hiddenBotPaths?.has(rel) ? 3 : 1;
  if (rel === ".botapp/main-bot.json") return 2;
  if (isBotAgentsMdSyncPath(rel)) return 4;
  return 1;
}

/** True when `slug` exists as a portable Bot inside `botsRoot` (as opposed to a machine-local adopted project). */
function isPortableBotSlug(botsRoot: string, slug: string): boolean {
  return SLUG_RE.test(slug) && existsSync(path.join(botsRoot, slug, ".bot", "bot.json"));
}

/** True when `botsRoot` contains any portable Bot other than `excludeSlug`. */
async function hasOtherPortableBots(botsRoot: string, excludeSlug: string): Promise<boolean> {
  const entries = await readdir(botsRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === excludeSlug || !SLUG_RE.test(entry.name)) continue;
    if (existsSync(path.join(botsRoot, entry.name, ".bot", "bot.json"))) return true;
  }
  return false;
}

/** True when `<slug>/AGENTS.md` has custom standing owner instructions (not blank or unmodified FirstRunWizard text). */
async function hasStandingInstructions(botsRoot: string, slug: string): Promise<boolean> {
  if (!SLUG_RE.test(slug)) return false;
  const raw = await readFile(path.join(botsRoot, slug, "AGENTS.md")).catch(() => null);
  if (!raw) return false;
  return !isDefaultStarterInstructions(slug, portableAgentsMd(raw).bytes.toString("utf8"));
}

/** True when `slug` is registered in `.botapp/adopted.json` on this machine (production `{ version, bots }` schema). */
async function isAdoptedBotSlug(botsRoot: string, slug: string): Promise<boolean> {
  if (!SLUG_RE.test(slug)) return false;
  try {
    const entries = await readAdopted(botsRoot);
    return entries.some((entry) => entry.slug === slug);
  } catch {
    return false;
  }
}

/** True only while every one of these folders, from `root` down, exists and is a real folder and not a link. */
async function realFolderChain(root: string, segments: readonly string[]): Promise<boolean> {
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    const info = await lstat(current).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return false;
  }
  return true;
}

/**
 * Creates the folders `rel` needs under `botsRoot`, refusing to write through a link: a peer sends a path, and a
 * link there would decide where the bytes land. Each level is checked as it is created, so a folder that appears
 * as a link in between stops the write instead of being followed.
 */
async function ensureSyncParents(botsRoot: string, rel: string): Promise<string> {
  const parts = rel.split("/");
  let current = botsRoot;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    const info = await lstat(current).catch(() => null);
    if (info?.isSymbolicLink()) throw failure("Refusing to write through a symbolic link.", 409);
    if (info && !info.isDirectory()) throw failure("Refusing to write over a file.", 409);
    if (!info) await mkdir(current);
  }
  const full = path.join(botsRoot, ...parts);
  const target = await lstat(full).catch(() => null);
  if (target?.isSymbolicLink() || (target && !target.isFile())) throw failure("Refusing to write over a symbolic link.", 409);
  return full;
}

function resolveSyncTarget(botsRoot: string, vaultFile: string, rel: string): string {
  if (rel === "vault.enc") return vaultFile;
  return path.join(botsRoot, ...rel.split("/"));
}

/** Set a file's mtime so `Math.floor(stat.mtimeMs)` matches `Math.floor(mtimeMs)` despite float-second rounding in libuv. */
async function isConfirmedAbsent(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT";
  }
}

const DISPLACED_AGENTS_RE = /^AGENTS\.md\..+\.displaced\.sync\.tmp$/;
const UNDO_DISPLACED_AGENTS_RE = /^AGENTS\.md\..+\.undo-([0-9a-f]{64})\.displaced\.sync\.tmp$/;
const MAX_AGENTS_HISTORY_FILES = 32;
let agentsHistorySeq = 0;

/**
 * Move a displaced `AGENTS.md` alias into `.bot/agents-history/` with a chronologically sortable
 * filename, then prune older entries so history stays bounded to `MAX_AGENTS_HISTORY_FILES`.
 */
async function archiveAgentsHistoryFile(botDir: string, srcPath: string): Promise<void> {
  const historyDir = path.join(botDir, ".bot", "agents-history");
  await mkdir(historyDir, { recursive: true, mode: 0o700 });
  agentsHistorySeq = (agentsHistorySeq + 1) % 1_000_000;
  const stamp = `${String(Date.now()).padStart(15, "0")}-${String(agentsHistorySeq).padStart(6, "0")}`;
  const historyName = `${stamp}-${process.pid}-${randomBytes(6).toString("hex")}.md`;
  await rename(srcPath, path.join(historyDir, historyName));
  const entries = (await readdir(historyDir).catch(() => [])).filter((name) => name.endsWith(".md"));
  if (entries.length > MAX_AGENTS_HISTORY_FILES) {
    entries.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    const stale = entries.slice(MAX_AGENTS_HISTORY_FILES).filter((name) => name !== historyName);
    await Promise.all(stale.map((name) => unlink(path.join(historyDir, name)).catch(() => {})));
  }
}

/**
 * Return true when `botDir` still contains an unrecovered `AGENTS.md.*.displaced.sync.tmp` file
 * (or conservatively true if `readdir` fails with a non-ENOENT error).
 */
export async function hasDisplacedAgentsMd(botDir: string): Promise<boolean> {
  try {
    const entries = await readdir(botDir);
    return entries.some((name) => DISPLACED_AGENTS_RE.test(name));
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ENOENT";
  }
}

/**
 * Recover an interrupted `AGENTS.md` replacement (`AGENTS.md.*.displaced.sync.tmp`) when `AGENTS.md`
 * is confirmed absent. Callers must hold `withFileLock(path.join(botDir, "AGENTS.md"))`.
 */
export async function recoverDisplacedAgentsMd(
  botDir: string,
  linkFn: (existingPath: string, newPath: string) => Promise<void> = link,
): Promise<boolean> {
  const agentsFile = path.join(botDir, "AGENTS.md");
  if (!(await isConfirmedAbsent(agentsFile))) return false;
  const entries = await readdir(botDir).catch(() => []);
  const displaced = entries.filter((name) => DISPLACED_AGENTS_RE.test(name));
  if (displaced.length === 0) return false;
  const withStats = (await Promise.all(
    displaced.map(async (name) => {
      const full = path.join(botDir, name);
      const info = await lstat(full).catch(() => null);
      if (!info?.isFile()) return null;
      const undoMatch = UNDO_DISPLACED_AGENTS_RE.exec(name);
      let priority = 1;
      if (undoMatch) {
        const current = await hashFile(full).catch(() => null);
        // An untouched peer payload moved aside during rollback ranks below real displaced saves
        // even when the peer's timestamp was ahead of the local clock.
        if (current && current.sha256 === undoMatch[1]) {
          priority = 0;
        }
      }
      return { full, priority, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
    }),
  )).filter((entry): entry is { full: string; priority: number; mtimeMs: number; ctimeMs: number } => entry !== null);
  if (withStats.length === 0) return false;
  withStats.sort((a, b) => (b.priority - a.priority) || (b.mtimeMs - a.mtimeMs) || (b.ctimeMs - a.ctimeMs));
  const newest = withStats[0];
  try {
    await linkFn(newest.full, agentsFile);
    // Archive the displaced aliases into `.bot/agents-history/` (and retain on disk if archiving fails)
    // rather than unlinking them, so any editor holding an open `r+` descriptor across a subsequent rewrite
    // never drops to nlink=0 and any earlier displaced version remains recoverable in history.
    for (const entry of withStats) {
      await archiveAgentsHistoryFile(botDir, entry.full).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Commit a replacement `AGENTS.md` without unlinking the previous inode, preserving any open `r+`
 * descriptor in `.bot/agents-history/` and rolling back safely if a concurrent writer edits the
 * displaced inode before or during publication. Callers must hold `withFileLock(targetPath)`.
 */
export async function commitAgentsMdPreservingInode(options: {
  targetPath: string;
  bytes: Buffer;
  expectedLocal: { sha256: string; mtimeMs: number } | null;
  preserveMtimeMs?: number;
  verifyTargetSafe?: () => Promise<void>;
  beforeCommit?: () => Promise<void>;
  linkImpl?: (existingPath: string, newPath: string) => Promise<void>;
}): Promise<boolean> {
  const { targetPath, bytes, expectedLocal, preserveMtimeMs, verifyTargetSafe, beforeCommit, linkImpl } = options;
  const tmp = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.sync.tmp`;
  const openFlags =
    constants.O_WRONLY
    | constants.O_CREAT
    | constants.O_EXCL
    | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tmp, openFlags, 0o600);
    await handle.writeFile(bytes);
    await handle.close();
    handle = undefined;
    if (preserveMtimeMs !== undefined && Number.isFinite(preserveMtimeMs) && preserveMtimeMs > 0) {
      const sec = (Math.floor(preserveMtimeMs) + 0.5) / 1000;
      await utimes(tmp, sec, sec);
    }
    if (verifyTargetSafe) await verifyTargetSafe();
    if (expectedLocal === null) {
      // Atomic no-replace publish via `link()`: if a concurrent writer creates `AGENTS.md` (of any size)
      // before commit, the kernel returns `EEXIST` without overwriting it.
      if (beforeCommit) await beforeCommit();
      try {
        await (linkImpl ?? link)(tmp, targetPath);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "EEXIST" || code === "EPERM" || code === "EXDEV" || code === "ENOTSUP" || code === "ENOSYS") {
          return false;
        }
        throw error;
      }
    }
    const latest = await hashFile(targetPath);
    if (!latest || latest.sha256 !== expectedLocal.sha256 || Math.floor(latest.mtimeMs) !== Math.floor(expectedLocal.mtimeMs)) {
      return false;
    }
    // Probe hard-link support BEFORE displacing the live `AGENTS.md` so an unsupported filesystem
    // (`ENOTSUP`/`EPERM`/`EXDEV`/`ENOSYS`) aborts cleanly without ever leaving `AGENTS.md` missing.
    const linkProbe = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.probe.sync.tmp`;
    try {
      await (linkImpl ?? link)(tmp, linkProbe);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EPERM" || code === "EXDEV" || code === "ENOTSUP" || code === "ENOSYS") {
        return false;
      }
      throw error;
    } finally {
      await unlink(linkProbe).catch(() => {});
    }
    if (beforeCommit) await beforeCommit();
    const aside = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.displaced.sync.tmp`;
    try {
      await rename(targetPath, aside);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
      throw error;
    }
    const displaced = await hashFile(aside).catch(() => null);
    const displacedUnchanged = Boolean(
      displaced && displaced.sha256 === expectedLocal.sha256 && Math.floor(displaced.mtimeMs) === Math.floor(expectedLocal.mtimeMs),
    );
    const botDir = path.dirname(targetPath);
    const preservePathForRecovery = (srcPath: string) => archiveAgentsHistoryFile(botDir, srcPath);
    const preserveDisplacedForRecovery = () => preservePathForRecovery(aside);
    const restoreAsideOrKeepForRecovery = async () => {
      try {
        await (linkImpl ?? link)(aside, targetPath);
      } catch (restoreErr) {
        if ((restoreErr as NodeJS.ErrnoException)?.code !== "EEXIST") {
          // Restoration failed and `targetPath` may still be absent (e.g. EIO): keep `aside`
          // at `*.displaced.sync.tmp` so `recoverDisplacedAgentsMd()` restores it once healthy.
          return;
        }
      }
      await preserveDisplacedForRecovery().catch(() => {});
    };
    if (!displacedUnchanged) {
      await restoreAsideOrKeepForRecovery();
      return false;
    }
    const tmpMeta = await lstat(tmp);
    const publishedSha256 = createHash("sha256").update(bytes).digest("hex");
    try {
      await (linkImpl ?? link)(tmp, targetPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        await preserveDisplacedForRecovery().catch(() => {});
        return false;
      }
      await restoreAsideOrKeepForRecovery();
      if (code === "EPERM" || code === "EXDEV" || code === "ENOTSUP" || code === "ENOSYS") {
        return false;
      }
      throw error;
    }
    // Check whether a writer holding an open `r+` descriptor modified the displaced inode during `link()`.
    const postPublish = await hashFile(aside).catch(() => null);
    const postPublishUnchanged = Boolean(
      postPublish && postPublish.sha256 === expectedLocal.sha256 && Math.floor(postPublish.mtimeMs) === Math.floor(expectedLocal.mtimeMs),
    );
    if (!postPublishUnchanged) {
      // Encode `publishedSha256` into the displaced undo filename so crash recovery distinguishes an
      // untouched peer/refresh payload (lower priority even with a future timestamp) from a real edit.
      const undoAside = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.undo-${publishedSha256}.displaced.sync.tmp`;
      let movedUndo = false;
      try {
        await rename(targetPath, undoAside);
        movedUndo = true;
      } catch {
        // `targetPath` vanished or rename failed: restore `aside` if absent, otherwise archive it.
      }
      if (movedUndo) {
        const [undoStat, undoHash] = await Promise.all([
          lstat(undoAside).catch(() => null),
          hashFile(undoAside).catch(() => null),
        ]);
        const undoIsUntouchedTmp = Boolean(
          undoStat
          && undoHash
          && undoStat.ino === tmpMeta.ino
          && undoHash.sha256 === publishedSha256
          && Math.floor(undoHash.mtimeMs) === Math.floor(tmpMeta.mtimeMs),
        );
        if (undoIsUntouchedTmp) {
          // Nobody touched `targetPath` yet: restore the owner's edited `aside` back to `AGENTS.md`
          // and archive `undoAside` into `.bot/agents-history/` so any late open-fd writer keeps nlink >= 1.
          await restoreAsideOrKeepForRecovery();
          await preservePathForRecovery(undoAside).catch(() => {});
        } else {
          // Another writer already modified or replaced `targetPath` after publication: restore that
          // newer save (`undoAside`) to `AGENTS.md` and archive `aside` into `.bot/agents-history/`.
          let restoredUndo = false;
          try {
            await (linkImpl ?? link)(undoAside, targetPath);
            restoredUndo = true;
          } catch (restoreErr) {
            if ((restoreErr as NodeJS.ErrnoException)?.code === "EEXIST") restoredUndo = true;
          }
          if (restoredUndo) {
            await preservePathForRecovery(undoAside).catch(() => {});
          }
          await preserveDisplacedForRecovery().catch(() => {});
        }
      } else {
        await restoreAsideOrKeepForRecovery();
      }
      return false;
    }
    // Preserve the displaced inode in `.bot/agents-history/` so any open `r+` descriptor retains nlink >= 1.
    await preserveDisplacedForRecovery().catch(() => {});
    return true;
  } finally {
    if (handle) await handle.close().catch(() => {});
    await unlink(tmp).catch(() => {});
  }
}

async function setFileMtimeMs(file: string, mtimeMs: number) {
  if (!Number.isFinite(mtimeMs) || mtimeMs <= 0) return;
  const sec = (Math.floor(mtimeMs) + 0.5) / 1000;
  await utimes(file, sec, sec);
}

/**
 * Validate and update a file's mtime through a single open file descriptor (`futimens`), so an atomic
 * rename by a concurrent writer can never have its replacement file's mtime modified.
 */
async function updateInodeMtimeIf(
  file: string,
  targetMtimeMs: number,
  check: (bytes: Buffer, mtimeMs: number) => Promise<boolean> | boolean,
): Promise<boolean> {
  if (!Number.isFinite(targetMtimeMs) || targetMtimeMs <= 0) return false;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, constants.O_RDWR);
    const [raw, info] = await Promise.all([handle.readFile(), handle.stat()]);
    if (!(await check(raw, info.mtimeMs))) return false;
    const sec = (Math.floor(targetMtimeMs) + 0.5) / 1000;
    try {
      await handle.utimes(sec, sec);
    } catch (error) {
      // Node 24's `--permission` model restricts fd-based `futimens` (`ERR_ACCESS_DENIED`); re-verify the live
      // pathname still resolves to the exact same inode before falling back to path-based `utimes()`.
      if ((error as NodeJS.ErrnoException)?.code !== "ERR_ACCESS_DENIED") throw error;
      const latest = await lstat(file).catch(() => null);
      if (!latest || latest.isSymbolicLink() || latest.ino !== info.ino || latest.dev !== info.dev) return false;
      await utimes(file, sec, sec);
    }
    return true;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Read a regular file without following symlinks, additionally verifying realpath containment when requested. */
async function hashFile(
  file: string,
  options?: { expectedRealPath?: string },
): Promise<{ sha256: string; size: number; mtimeMs: number; bytes: Buffer } | null> {
  if (options?.expectedRealPath) {
    const actual = await realpath(file).catch(() => null);
    if (!actual || actual !== options.expectedRealPath) return null;
    let handle;
    try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch { return null; }
    try {
      const info = await handle.stat();
      const there = await lstat(file).catch(() => null);
      const after = await realpath(file).catch(() => null);
      if (!there || there.isSymbolicLink() || after !== options.expectedRealPath) return null;
      if (info.ino !== there.ino || info.dev !== there.dev || !info.isFile() || info.size > MAX_SYNC_FILE_BYTES) return null;
      const bytes = Buffer.alloc(info.size);
      let read = 0;
      while (read < bytes.length) {
        const { bytesRead } = await handle.read(bytes, read, bytes.length - read, read);
        if (!bytesRead) break;
        read += bytesRead;
      }
      const slice = bytes.subarray(0, read);
      return {
        sha256: createHash("sha256").update(slice).digest("hex"),
        size: slice.length,
        mtimeMs: Math.floor(info.mtimeMs),
        bytes: slice,
      };
    } finally {
      await handle.close();
    }
  }
  const info = await lstat(file).catch(() => null);
  if (!info || !info.isFile() || info.isSymbolicLink() || info.size > MAX_SYNC_FILE_BYTES) return null;
  const bytes = await readFile(file);
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
    mtimeMs: Math.floor(info.mtimeMs),
    bytes,
  };
}

async function walkDir(dir: string, prefix: string, out: string[]) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isSymbolicLink() || entry.name.startsWith(".") || entry.name.endsWith(".tmp")) continue;
    const rel = `${prefix}/${entry.name}`;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walkDir(full, rel, out);
    else if (entry.isFile() && isAllowedSyncPath(rel)) out.push(rel);
  }
}

export function createNodeSync({
  botsRoot,
  appDir,
  vaultFile,
  vaultKeyFile,
  sessionSecretFile,
  onJoined,
  beforeManifest,
  applyFile,
  onApplied,
  localEnvironmentId,
  configuredRoutes,
  beforeCommit,
  linkImpl,
  fetcher,
  publicPeerOrigins = (process.env.THREEBOT_CLUSTER_PEER_ORIGINS ?? "").split(/[\s,]+/),
  now = Date.now,
}: {
  botsRoot: string;
  appDir: string;
  vaultFile: string;
  vaultKeyFile: string;
  sessionSecretFile: string;
  onJoined?: () => Promise<unknown>;
  beforeManifest?: () => Promise<unknown>;
  /** SQLite stores serialize compare, replacement, and cache reload with their local writers. */
  applyFile?: (path: string, write: () => Promise<boolean>) => Promise<boolean>;
  onApplied?: (paths: string[]) => Promise<unknown> | unknown;
  /** Local T3 environmentId so this host preserves its live bindings on placed Bots at the same epoch. */
  localEnvironmentId?: () => Promise<string | null | undefined>;
  /** Configured remote T3 routes (from T3_ENVIRONMENTS_FILE and machines/environments.json). */
  configuredRoutes?: () => Promise<Record<string, unknown>>;
  /** Optional test hook invoked immediately before the atomic commit syscall (`link`/`rename`). */
  beforeCommit?: (rel: string) => Promise<void>;
  /** Optional hard-link override for deterministic tests. */
  linkImpl?: (existingPath: string, newPath: string) => Promise<void>;
  fetcher?: FetchFn;
  publicPeerOrigins?: string[];
  now?: () => number;
}) {
  const configFile = path.join(appDir, "machines", "cluster.json");
  const configuredOrigins = new Set(publicPeerOrigins.map(safeOrigin).filter(Boolean));
  let ticket: JoinTicket | null = null;

  async function checkedPeer(origin: string, legacyOrPublic = false) {
    const url = new URL(origin);
    try {
      return await resolvePeerAddresses(url, { allowPublic: legacyOrPublic || configuredOrigins.has(origin), allowLoopback: true });
    } catch (error) {
      if (error instanceof PeerRequestError) throw error;
      throw formatPeerError(error, { url, purpose: "node-sync" });
    }
  }

  async function peerRequest(target: string, init: RequestInit, addresses: readonly Pinned[]): Promise<Response> {
    if (!fetcher) {
      return fetchPinnedPeer(new URL(target), init, addresses, { attemptTimeoutMs: 3000, purpose: "node-sync" });
    }
    let response: Response;
    try {
      response = await fetcher(target, init);
    } catch (error) {
      throw formatPeerError(error, { url: target, addresses, purpose: "node-sync" });
    }
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {});
      throw formatPeerHttpError({ url: target, response, addresses, purpose: "node-sync" });
    }
    return response;
  }

  async function readJsonOrPreview(response: Response, maxErrorBytes = 64 * 1024): Promise<{ json: any; preview: string }> {
    if (!response.ok) {
      const reader = response.body?.getReader();
      if (!reader) return { json: null, preview: "" };
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const remaining = maxErrorBytes - size;
          if (remaining <= 0) break;
          chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
          size += Math.min(value.byteLength, remaining);
          if (size >= maxErrorBytes) break;
        }
      } catch {
        // Best-effort error body read.
      } finally {
        await reader.cancel().catch(() => {});
      }
      const text = Buffer.concat(chunks).toString("utf8");
      const preview = text.slice(0, 4096);
      try { return { json: text ? JSON.parse(text) : null, preview }; }
      catch { return { json: null, preview }; }
    }
    const text = await response.text().catch(() => "");
    const preview = text.slice(0, 4096);
    if (!text) return { json: null, preview };
    try {
      return { json: JSON.parse(text), preview };
    } catch {
      return { json: null, preview };
    }
  }
  let cachedConfig: ClusterConfig | null = null;

  async function loadConfig(): Promise<ClusterConfig> {
    if (cachedConfig) return cachedConfig;
    const raw = await readFile(configFile, "utf8").catch(() => null);
    if (cachedConfig) return cachedConfig; // Another caller may have initialized it during the read.
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as ClusterConfig;
        if (parsed?.clusterId && parsed?.clusterToken) {
          cachedConfig = {
            clusterId: parsed.clusterId,
            clusterToken: parsed.clusterToken,
            ...(typeof parsed.selfId === "string" && parsed.selfId ? { selfId: parsed.selfId } : {}),
            peers: Array.isArray(parsed.peers) ? parsed.peers : [],
            ...(isPlainObject(parsed.supersededStarterAgents) ? { supersededStarterAgents: parsed.supersededStarterAgents } : {}),
          };
          return cachedConfig;
        }
      } catch {}
    }
    cachedConfig = { clusterId: randomBytes(12).toString("hex"), clusterToken: randomBytes(32).toString("hex"), peers: [] };
    await saveConfig(cachedConfig);
    return cachedConfig;
  }

  async function saveConfig(cfg: ClusterConfig) {
    cachedConfig = cfg;
    await mkdir(path.dirname(configFile), { recursive: true, mode: 0o700 });
    await withFileLock(configFile, async () => {
      const tmp = `${configFile}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
      await rename(tmp, configFile);
    });
  }

function normalizedHostName(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
}

function isConcreteEnvironmentId(peerId: string | null | undefined, peerUrl: string): boolean {
  if (!peerId) return false;
  const trimmed = peerId.trim();
  if (!trimmed || trimmed === "local" || trimmed.includes("://")) return false;
  const peerHost = normalizedHostName(URL.parse(peerUrl)?.hostname ?? "");
  if (peerHost && normalizedHostName(trimmed) === peerHost) return false;
  return true;
}

  async function loadConfiguredRoutes(): Promise<Record<string, unknown>> {
    const routes = configuredRoutes
      ? await configuredRoutes().catch(() => ({} as Record<string, unknown>))
      : await (async () => {
          const files = [process.env.T3_ENVIRONMENTS_FILE, pairedRoutesFile(appDir)].filter((f): f is string => Boolean(f));
          const sources = await Promise.all(files.map((file) => readRoutes(file).catch(() => ({}))));
          return sources.reduceRight<Record<string, unknown>>((acc, src) => Object.assign(acc, src), {});
        })();
    return isPlainObject(routes) ? routes : {};
  }

  async function loadKnownRemoteEnvironmentIds(cfg: ClusterConfig | null): Promise<Set<string>> {
    const known = new Set<string>();
    if (cfg) {
      for (const peer of cfg.peers) {
        if (isConcreteEnvironmentId(peer.id, peer.url)) known.add(peer.id);
      }
    }
    const routes = await loadConfiguredRoutes();
    for (const key of Object.keys(routes)) known.add(key);
    const cacheRaw = await readFile(path.join(appDir, "machines", "cache.json"), "utf8").catch(() => null);
    if (cacheRaw) {
      try {
        const parsed = JSON.parse(cacheRaw);
        if (isPlainObject(parsed)) {
          for (const key of Object.keys(parsed)) known.add(key);
        }
      } catch {}
    }
    return known;
  }

  async function resolveSelfEnvironmentId(senderEnvId?: string | null): Promise<string | null> {
    if (!localEnvironmentId) return null;
    const id = await localEnvironmentId().catch(() => null);
    if (id && id !== "local") {
      const cfg = await loadConfig().catch(() => null);
      if (cfg && cfg.selfId !== id) {
        cfg.selfId = id;
        await saveConfig(cfg).catch(() => {});
      }
      return id;
    }
    const cfg = await loadConfig().catch(() => null);
    const knownRemotes = await loadKnownRemoteEnvironmentIds(cfg);
    if (senderEnvId && senderEnvId !== "local") knownRemotes.add(senderEnvId);
    if (cfg?.selfId && cfg.selfId !== "local") {
      return knownRemotes.has(cfg.selfId) ? null : cfg.selfId;
    }
    return null;
  }

  async function snapshotLocalBotSemanticHashes(): Promise<{ bots: Record<string, string>; agents: Record<string, string> }> {
    const bots: Record<string, string> = {};
    const agents: Record<string, string> = {};
    const botDirs = await readdir(botsRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of botDirs) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || !SLUG_RE.test(entry.name)) continue;
      const raw = await readFile(path.join(botsRoot, entry.name, ".bot", "bot.json")).catch(() => null);
      if (raw) {
        const sha = portableBotSemanticSha(raw, entry.name);
        if (sha) bots[entry.name] = sha;
      }
      const agentsRaw = await readFile(path.join(botsRoot, entry.name, "AGENTS.md")).catch(() => null);
      if (agentsRaw) {
        agents[entry.name] = portableAgentsMd(agentsRaw).sha256;
      }
    }
    return { bots, agents };
  }

  async function verifyBearer(header: string | undefined): Promise<boolean> {
    if (!header?.startsWith("Bearer ")) return false;
    const cfg = await loadConfig();
    return eqSecret(header.slice(7).trim(), cfg.clusterToken);
  }

  /** Mint a one-time 10-minute join code to pair another Threebot node into this cluster. */
  async function createJoinCode(): Promise<{ code: string; expiresAt: string; clusterId: string }> {
    const cfg = await loadConfig();
    await resolveSelfEnvironmentId();
    const raw = randomBytes(9).toString("hex").toUpperCase();
    const code = `TB-${raw.slice(0, 6)}-${raw.slice(6, 12)}-${raw.slice(12, 18)}`;
    const expiresAt = now() + JOIN_CODE_TTL_MS;
    ticket = { code, expiresAt };
    return { code, expiresAt: new Date(expiresAt).toISOString(), clusterId: cfg.clusterId };
  }

  /** Redeem a join code from a joining peer, transferring cluster token + vault key + session secret. */
  async function redeemJoinCode(input: { code: string; id: string; label: string; url: string }) {
    const code = String(input?.code ?? "").trim();
    const issued = ticket;
    if (!issued || now() > issued.expiresAt || !eqSecret(code, issued.code)) {
      throw failure("Invalid or expired node join code.", 401);
    }
    const origin = safeOrigin(input.url);
    if (!origin) throw failure("Peer URL must be HTTPS or loopback HTTP.");
    await checkedPeer(origin);
    if (ticket !== issued || now() > issued.expiresAt) throw failure("Invalid or expired node join code.", 401);
    ticket = null; // One-time use
    const cfg = await loadConfig();
    await resolveSelfEnvironmentId();
    const initialHashes = await snapshotLocalBotSemanticHashes().catch(() => ({ bots: {}, agents: {} }));
    const peer: ClusterPeer = {
      id: String(input.id || origin),
      label: String(input.label || new URL(origin).hostname),
      url: origin,
      lastSyncedAt: null,
      lastError: null,
      requirePrivate: true,
      ...(Object.keys(initialHashes.bots).length > 0 ? { syncedBotHashes: initialHashes.bots } : {}),
      ...(Object.keys(initialHashes.agents).length > 0 ? { syncedAgentsHashes: initialHashes.agents } : {}),
    };
    cfg.peers = [...cfg.peers.filter((p) => p.url !== origin && p.id !== peer.id), peer];
    await saveConfig(cfg);
    const vaultKeyBase64 = existsSync(vaultKeyFile) ? (await readFile(vaultKeyFile)).toString("base64") : null;
    const sessionSecret = existsSync(sessionSecretFile) ? (await readFile(sessionSecretFile, "utf8")).trim() : null;
    return { clusterId: cfg.clusterId, clusterToken: cfg.clusterToken, vaultKeyBase64, sessionSecret };
  }

  /** Join an existing Threebot node using its one-time join code, bootstrapping Vault + session parity. */
  async function joinPeer({ peerUrl, code, self }: { peerUrl: string; code: string; self: { id: string; label: string; url: string } }) {
    const origin = safeOrigin(peerUrl);
    if (!origin) throw failure("Peer URL must be HTTPS or loopback HTTP.");
    const addresses = await checkedPeer(origin);
    const target = `${origin}/api/cluster/redeem`;
    const init: RequestInit = {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: code.trim(), ...self }),
    };
    const res = await peerRequest(target, init, addresses);
    const { json: body, preview } = await readJsonOrPreview(res);
    if (!res.ok || typeof body?.clusterToken !== "string") {
      const serverError = typeof body?.error === "string" ? body.error : undefined;
      throw formatPeerHttpError({
        url: target,
        response: res,
        addresses,
        purpose: "node-sync",
        bodyText: preview,
        serverError,
        prefix: "Peer refused join",
        invalidJson: res.ok && body === null,
      });
    }
    // Capture any automatic/starter snapshot BEFORE exposing the new `clusterToken` in `cfg`, so a primary
    // polling immediately after redemption cannot authenticate and replace starter state in between.
    let pendingStarterMain: { slug: string; mtimeMs: number } | undefined;
    const pendingStarterAgents: Record<string, number> = {};
    const preJoinList = await manifest().catch(() => []);
    const preJoinBots = preJoinList.filter((e) => isBotJsonSyncPath(e.path));
    const preJoinMainEntry = preJoinList.find((e) => e.path === ".botapp/main-bot.json");
    const preJoinMainRaw = preJoinMainEntry
      ? await readFile(resolveSyncTarget(botsRoot, vaultFile, ".botapp/main-bot.json")).catch(() => null)
      : null;
    const preJoinParsedMain = preJoinMainRaw ? parseMainBotSelection(preJoinMainRaw) : null;
    const preJoinStarterSlugs = new Set(preJoinBots.filter((e) => e.starter === true).map((e) => e.path.split("/")[0]));
    const preJoinExplicitMain = preJoinParsedMain?.valid && preJoinParsedMain.slug !== null
      ? await isExplicitMainSelection(preJoinParsedMain.slug)
      : false;
    if (
      preJoinMainEntry
      && preJoinParsedMain?.valid
      && preJoinParsedMain.slug !== null
      && !preJoinExplicitMain
      && (Math.floor(preJoinMainEntry.mtimeMs) <= 2 || preJoinStarterSlugs.has(preJoinParsedMain.slug))
    ) {
      pendingStarterMain = { slug: preJoinParsedMain.slug, mtimeMs: preJoinMainEntry.mtimeMs };
    }
    for (const starterSlug of preJoinStarterSlugs) {
      const agentsEntry = preJoinList.find((e) => e.path === `${starterSlug}/AGENTS.md`);
      if (agentsEntry) {
        const agentsRaw = await readFile(resolveSyncTarget(botsRoot, vaultFile, agentsEntry.path)).catch(() => null);
        if (agentsRaw && isDefaultStarterInstructions(starterSlug, portableAgentsMd(agentsRaw).bytes.toString("utf8"))) {
          pendingStarterAgents[starterSlug] = agentsEntry.mtimeMs;
        }
      }
    }
    const cfg = await loadConfig();
    if (self.id && self.id !== "local") cfg.selfId = self.id;
    const peer: ClusterPeer = {
      id: String(body.peerId ?? new URL(origin).hostname),
      label: String(body.peerLabel ?? new URL(origin).hostname),
      url: origin,
      lastSyncedAt: null,
      lastError: null,
      lastDiagnostic: null,
      requirePrivate: true,
      pendingBootstrap: true,
      ...(pendingStarterMain ? { pendingStarterMain } : {}),
      ...(Object.keys(pendingStarterAgents).length > 0 ? { pendingStarterAgents } : {}),
    };
    cfg.clusterId = String(body.clusterId ?? cfg.clusterId);
    cfg.clusterToken = body.clusterToken;
    cfg.peers = [...cfg.peers.filter((p) => p.url !== origin), peer];
    await saveConfig(cfg);

    // Bootstrap vault key when this node has no vault yet (or an empty one) so Vault survives failover.
    if (typeof body.vaultKeyBase64 === "string" && body.vaultKeyBase64 && !existsSync(vaultFile)) {
      await mkdir(path.dirname(vaultKeyFile), { recursive: true, mode: 0o700 });
      await writeFile(vaultKeyFile, Buffer.from(body.vaultKeyBase64, "base64"), { mode: 0o600 });
    }
    if (typeof body.sessionSecret === "string" && body.sessionSecret) {
      await mkdir(path.dirname(sessionSecretFile), { recursive: true });
      await writeFile(sessionSecretFile, body.sessionSecret, { mode: 0o600 });
    }
    await onJoined?.();
    // On initial join to a primary node, prefer the primary's files on equal-epoch conflicts so a freshly
    // booted joining node (starter bot, `{"slug": null}` main-bot.json, default settings) never overwrites
    // the primary's real data, while unique local bots and higher-epoch placements still push cleanly.
    const synced = await syncWithPeer(peer, { preferRemote: true }).catch(async (error) => {
      if (error instanceof PeerRequestError) {
        peer.lastError = error.message;
        peer.lastDiagnostic = error.diagnostic;
        await saveConfig(cfg).catch(() => {});
        return { pulled: 0, pushed: 0, error: error.message, diagnostic: error.diagnostic };
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      const message = /^fetch failed$/i.test(rawMessage.trim())
        ? formatPeerError(error, { url: `${origin}/api/cluster/manifest`, addresses, purpose: "node-sync" }).message
        : redactSensitiveText(rawMessage);
      peer.lastError = message;
      peer.lastDiagnostic = null;
      await saveConfig(cfg).catch(() => {});
      return { pulled: 0, pushed: 0, error: message };
    });
    return { clusterId: cfg.clusterId, peer, synced };
  }

  /** Build a manifest of all portable replicated files on this node. */
  async function manifest(options?: { clientCapabilities?: SyncClientCapabilities }): Promise<SyncFileEntry[]> {
    const clientCaps = options?.clientCapabilities ?? SYNC_CAPABILITIES;
    await beforeManifest?.();
    const relPaths: string[] = [];
    if (existsSync(vaultFile)) relPaths.push("vault.enc");
    for (const name of BOTAPP_SYNC_FILES) {
      const full = path.join(appDir, name);
      if (existsSync(full)) relPaths.push(`.botapp/${name}`);
    }
    const botDirs = await readdir(botsRoot, { withFileTypes: true }).catch(() => []);
    // The shared library travels with the app dir, under the same no-link walk as a Bot's canonical folder.
    if (await realFolderChain(appDir, ["skills"])) await walkDir(path.join(appDir, "skills"), ".botapp/skills", relPaths);
    for (const entry of botDirs) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(entry.name)) continue;
      const dir = path.join(botsRoot, entry.name);
      const botJson = path.join(dir, ".bot", "bot.json");
      if (!existsSync(botJson)) continue;
      relPaths.push(`${entry.name}/.bot/bot.json`);
      if (existsSync(path.join(dir, ".bot", "last-context.md"))) relPaths.push(`${entry.name}/.bot/last-context.md`);
      const agentsFile = path.join(dir, "AGENTS.md");
      if (!existsSync(agentsFile)) {
        await withFileLock(agentsFile, () => recoverDisplacedAgentsMd(dir, linkImpl)).catch(() => {});
      }
      if (existsSync(agentsFile)) relPaths.push(`${entry.name}/AGENTS.md`);
      if (await realFolderChain(dir, [".bot", "avatar-images"])) {
        const avatarEntries = await readdir(path.join(dir, ".bot", "avatar-images"), { withFileTypes: true }).catch(() => []);
        for (const avatarEntry of avatarEntries) {
          if (avatarEntry.isSymbolicLink() || !avatarEntry.isFile()) continue;
          const rel = `${entry.name}/.bot/avatar-images/${avatarEntry.name}`;
          if (isAllowedSyncPath(rel)) relPaths.push(rel);
        }
      }
      if (await realFolderChain(dir, ["memory"])) await walkDir(path.join(dir, "memory"), `${entry.name}/memory`, relPaths);
      if (await realFolderChain(dir, ["library"])) await walkDir(path.join(dir, "library"), `${entry.name}/library`, relPaths);
      // The canonical skills folder is a dotfile tree, so the walk starts at it by name; walkDir skips the
      // manifest and temporary files. A deleted skill has no tombstone: the copy just stops being sent. A link
      // anywhere on the way is not walked at all, so nothing outside the Bot is offered.
      if (await realFolderChain(dir, [".bot", "skills"])) await walkDir(path.join(dir, ".bot", "skills"), `${entry.name}/.bot/skills`, relPaths);
    }

    const entries: SyncFileEntry[] = [];
    const cfgForManifest = await loadConfig().catch(() => null);
    const realBotsRoot = await realpath(botsRoot).catch(() => null);
    for (const rel of relPaths) {
      const full = resolveSyncTarget(botsRoot, vaultFile, rel);
      const expectedRealPath = requiresRealParents(rel) && realBotsRoot ? path.join(realBotsRoot, ...rel.split("/")) : undefined;
      const hashed = await hashFile(full, expectedRealPath ? { expectedRealPath } : undefined);
      if (!hashed) continue;
      const avatarDigest = expectedAvatarDigest(rel);
      if (avatarDigest && hashed.sha256 !== avatarDigest) continue;
      if (isBotJsonSyncPath(rel)) {
        const slug = rel.split("/")[0];
        // Legacy peers (e.g. 0.1.62) do not sync `.botapp/main-bot.json`, so preserve `primary` for them on initial
        // bootstrap while patched peers omit `primary` to avoid adopted-Main-Bot ping-pong loops.
        const portable = portableBotJson(hashed.bytes, slug, { includePrimary: !clientCaps.portableBotJson });
        const starter = portable.starter ? !(await hasStandingInstructions(botsRoot, slug)) : false;
        // Legacy peers (e.g. 0.1.62) overwrite bot.json raw on pull (clobbering local projectId/mainThreadId on
        // unplaced bots and in-flight provisioningMain/provisioningBrief reservations on placed bots): advertise
        // `mtimeMs: 1` for all bot.json to legacy pullers so they still bootstrap missing bots (`!local`) and
        // receive higher-epoch failovers (`incomingEpoch > localEpoch`), while same-epoch edits are delivered via
        // sender-side merge in the patched peer's push loop.
        const advertisedMtimeMs = !clientCaps.portableBotJson ? 1 : hashed.mtimeMs;
        entries.push({
          path: rel,
          sha256: portable.sha256,
          size: portable.bytes.length,
          mtimeMs: advertisedMtimeMs,
          ...(portable.epoch !== undefined ? { epoch: portable.epoch } : {}),
          ...(portable.originAt !== undefined ? { originAt: portable.originAt } : {}),
          ...(portable.starter !== undefined ? { starter } : {}),
        });
        continue;
      }
      if (isBotAgentsMdSyncPath(rel)) {
        if (!clientCaps.portableAgentsMd) {
          // Legacy peers expect a full AGENTS.md on initial bootstrap and must not overwrite their local managed block later.
          entries.push({ path: rel, sha256: hashed.sha256, size: hashed.size, mtimeMs: 1 });
          continue;
        }
        const slug = rel.split("/")[0];
        const portable = portableAgentsMd(hashed.bytes);
        const advertisedMtimeMs = isSupersededStarterAgents(
          cfgForManifest,
          slug,
          portable.sha256,
          portable.bytes.toString("utf8"),
          hashed.mtimeMs,
        ) ? 1 : hashed.mtimeMs;
        entries.push({ path: rel, sha256: portable.sha256, size: portable.bytes.length, mtimeMs: advertisedMtimeMs });
        continue;
      }
      if (rel === ".botapp/main-bot.json") {
        const selection = parseMainBotSelection(hashed.bytes);
        if (!selection.valid) continue;
        // Adopted project Bots live outside `botsRoot` and take precedence over same-slug portable folders:
        // never export a selection pointing at an adopted or missing Bot.
        if (selection.slug !== null && (!isPortableBotSlug(botsRoot, selection.slug) || await isAdoptedBotSlug(botsRoot, selection.slug))) continue;
        // While a fresh single-starter node's initial join bootstrap has not yet completed, never export its
        // unchanged starter `main-bot.json` to peers (prevents a primary polling first after a 503 from switching
        // its Main Bot to the joiner's starter slug even when that slug does not exist on the primary).
        if (selection.slug !== null && options?.clientCapabilities) {
          const cfgNow = await loadConfig().catch(() => null);
          const isUnbootstrappedStarterMain = cfgNow?.peers.some(
            (p) => p.pendingStarterMain?.slug === selection.slug && Math.floor(p.pendingStarterMain.mtimeMs) === Math.floor(hashed.mtimeMs),
          );
          if (isUnbootstrappedStarterMain) continue;
        }
      }
      const epoch = rel === ".botapp/main-bot.json" ? mainBotSelectionEpoch(hashed.bytes) : undefined;
      entries.push({ path: rel, sha256: hashed.sha256, size: hashed.size, mtimeMs: hashed.mtimeMs, ...(epoch !== undefined ? { epoch } : {}) });
    }
    return entries;
  }

  async function readSyncFile(
    rel: string,
    options?: { clientCapabilities?: SyncClientCapabilities },
  ): Promise<{ bytes: Buffer; mtimeMs: number; sha256: string } | null> {
    const clientCaps = options?.clientCapabilities ?? SYNC_CAPABILITIES;
    if (!isAllowedSyncPath(rel)) throw failure("Forbidden sync path", 403);
    let expectedRealPath: string | undefined;
    if (requiresRealParents(rel)) {
      if (!(await realFolderChain(botsRoot, rel.split("/").slice(0, -1)))) return null;
      const realBotsRoot = await realpath(botsRoot).catch(() => null);
      if (!realBotsRoot) return null;
      expectedRealPath = path.join(realBotsRoot, ...rel.split("/"));
    }
    const full = resolveSyncTarget(botsRoot, vaultFile, rel);
    if (isBotAgentsMdSyncPath(rel) && !existsSync(full)) {
      await withFileLock(full, () => recoverDisplacedAgentsMd(path.dirname(full), linkImpl)).catch(() => {});
    }
    const hashed = await hashFile(full, expectedRealPath ? { expectedRealPath } : undefined);
    if (!hashed) return null;
    const avatarDigest = expectedAvatarDigest(rel);
    if (avatarDigest && hashed.sha256 !== avatarDigest) return null;
    if (isBotJsonSyncPath(rel)) {
      const portable = portableBotJson(hashed.bytes, rel.split("/")[0], { includePrimary: !clientCaps.portableBotJson });
      const mtimeMs = !clientCaps.portableBotJson ? 1 : hashed.mtimeMs;
      return { bytes: portable.bytes, mtimeMs, sha256: portable.sha256 };
    }
    if (isBotAgentsMdSyncPath(rel)) {
      if (!clientCaps.portableAgentsMd) {
        return { bytes: hashed.bytes, mtimeMs: 1, sha256: hashed.sha256 };
      }
      const slug = rel.split("/")[0];
      const portable = portableAgentsMd(hashed.bytes);
      const cfgNow = await loadConfig().catch(() => null);
      const mtimeMs = isSupersededStarterAgents(
        cfgNow,
        slug,
        portable.sha256,
        portable.bytes.toString("utf8"),
        hashed.mtimeMs,
      ) ? 1 : hashed.mtimeMs;
      return { bytes: portable.bytes, mtimeMs, sha256: portable.sha256 };
    }
    if (rel === ".botapp/main-bot.json") {
      const selection = parseMainBotSelection(hashed.bytes);
      if (!selection.valid) return null;
      if (selection.slug !== null && (!isPortableBotSlug(botsRoot, selection.slug) || await isAdoptedBotSlug(botsRoot, selection.slug))) return null;
      if (selection.slug !== null && options?.clientCapabilities) {
        const cfgNow = await loadConfig().catch(() => null);
        const isUnbootstrappedStarterMain = cfgNow?.peers.some(
          (p) => p.pendingStarterMain?.slug === selection.slug && Math.floor(p.pendingStarterMain.mtimeMs) === Math.floor(hashed.mtimeMs),
        );
        if (isUnbootstrappedStarterMain) return null;
      }
    }
    return { bytes: hashed.bytes, mtimeMs: hashed.mtimeMs, sha256: hashed.sha256 };
  }

  /** True when `local` is a blank first-boot starter colliding with a different Bot on the peer (never for placed or same-createdAt Bots). */
  function isCollidingStarterBot(
    local: Pick<SyncFileEntry, "epoch" | "originAt" | "starter">,
    remote: Pick<SyncFileEntry, "epoch" | "originAt" | "starter">,
  ): boolean {
    if ((local.epoch ?? 0) > 0 || local.starter !== true) return false;
    if (typeof local.originAt === "number" && typeof remote.originAt === "number") {
      if (local.originAt === remote.originAt) return false;
      return (remote.epoch ?? 0) > 0 || remote.starter === false || local.originAt > remote.originAt;
    }
    return true;
  }

  /** Decide whether an incoming file version should replace the local copy. */
  function incomingWins(
    local: SyncFileEntry | undefined,
    incoming: Pick<SyncFileEntry, "sha256" | "mtimeMs" | "epoch" | "originAt" | "starter">,
    options?: { preferIncomingOnTieEpoch?: boolean },
  ): boolean {
    if (!local) return true;
    if (local.sha256 === incoming.sha256) return false;
    const localEpoch = local.epoch ?? 0;
    const incomingEpoch = incoming.epoch ?? 0;
    if (incomingEpoch !== localEpoch) return incomingEpoch > localEpoch;
    // Protect an older unplaced Bot (epoch 0) from being overwritten by a newer blank starter Bot
    // created independently on a freshly booted node (including unpatched 0.1.62 joiners and default-looking
    // older Bots). Never applies to explicitly placed Bots, same-createdAt edits, or customized replacements.
    if (
      isBotJsonSyncPath(local.path)
      && localEpoch === 0
      && typeof local.originAt === "number"
      && typeof incoming.originAt === "number"
      && local.originAt !== incoming.originAt
    ) {
      if (incoming.starter === true && incoming.originAt > local.originAt) return false;
      if (local.starter === true && local.originAt > incoming.originAt) return true;
    }
    if (options?.preferIncomingOnTieEpoch) {
      if (local.path === ".botapp/main-bot.json" || isBotAgentsMdSyncPath(local.path)) {
        return true;
      }
      if (isBotJsonSyncPath(local.path)) {
        if (isCollidingStarterBot(local, incoming)) return true;
      }
    }
    // Concurrent writes on two machines may land in the same millisecond: break ties deterministically so peers converge.
    if (
      incoming.mtimeMs === local.mtimeMs
      && (local.path === ".botapp/rooms.json" || local.path === ".botapp/projects.json" || local.path === ".botapp/main-bot.json")
    ) {
      return incoming.sha256 > local.sha256;
    }
    return incoming.mtimeMs > local.mtimeMs;
  }

  async function isExplicitMainSelection(slug: string): Promise<boolean> {
    const raw = await readFile(path.join(appDir, ".main-bot-explicit.json"), "utf8").catch(() => null);
    if (!raw) return false;
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) && parsed.slug === slug;
    } catch {
      return false;
    }
  }

  function isSupersededStarterAgents(
    cfg: ClusterConfig | null,
    slug: string,
    portableSha256: string,
    ownerStr: string,
    mtimeMs: number,
  ): boolean {
    const marker = cfg?.supersededStarterAgents?.[slug];
    if (!marker) return false;
    return (
      isDefaultStarterInstructions(slug, ownerStr)
      && marker.sha256 === portableSha256
      && Math.floor(mtimeMs) === Math.floor(marker.mtimeMs)
    );
  }

  async function recordSupersededStarterAgents(
    slug: string,
    guard: { expectedMtimeMs?: number; maxMtimeMs?: number },
  ): Promise<boolean> {
    const agentsRel = `${slug}/AGENTS.md`;
    const agentsFull = resolveSyncTarget(botsRoot, vaultFile, agentsRel);
    return withFileLock(agentsFull, async () => {
      const hashed = await hashFile(agentsFull);
      if (!hashed) return false;
      const portable = portableAgentsMd(hashed.bytes);
      if (!isDefaultStarterInstructions(slug, portable.bytes.toString("utf8"))) return false;
      if (guard.expectedMtimeMs !== undefined && Math.floor(hashed.mtimeMs) !== Math.floor(guard.expectedMtimeMs)) return false;
      if (guard.maxMtimeMs !== undefined && Math.floor(hashed.mtimeMs) > Math.floor(guard.maxMtimeMs)) return false;
      const cfg = await loadConfig();
      cfg.supersededStarterAgents = {
        ...(cfg.supersededStarterAgents ?? {}),
        [slug]: { sha256: portable.sha256, mtimeMs: Math.floor(hashed.mtimeMs) },
      };
      await saveConfig(cfg);
      return true;
    }).catch(() => false);
  }

  async function alignLocalFileMtimeMs(rel: string, expectedSha256: string, targetMtimeMs: number): Promise<void> {
    const full = resolveSyncTarget(botsRoot, vaultFile, rel);
    const write = () =>
      updateInodeMtimeIf(full, targetMtimeMs, (raw, mtimeMs) => {
        const currentSha = isBotJsonSyncPath(rel)
          ? portableBotJson(raw, rel.split("/")[0]).sha256
          : isBotAgentsMdSyncPath(rel)
            ? portableAgentsMd(raw).sha256
            : createHash("sha256").update(raw).digest("hex");
        return currentSha === expectedSha256 && mtimeMs < targetMtimeMs;
      });
    await withFileLock(full, () => applyFile ? applyFile(rel, write) : write()).catch(() => {});
  }

  async function backdateStarterMainBot(
    slug: string,
    guard?: { expectedLocalMain?: { slug: string | null; mtimeMs: number }; exactMtimeMs?: number; allowWithOtherBots?: boolean },
  ): Promise<boolean> {
    const mainRel = ".botapp/main-bot.json";
    const mainFull = resolveSyncTarget(botsRoot, vaultFile, mainRel);
    const write = async (): Promise<boolean> => {
      // Run explicit-selection check, roster check, file validation, and fd-based mtime update inside the
      // Main Bot registry's writer queue (`applyFile`) so a concurrent `select()` can never be backdated.
      if (await isExplicitMainSelection(slug)) return false;
      if (!guard?.allowWithOtherBots && await hasOtherPortableBots(botsRoot, slug)) return false;
      if (guard?.expectedLocalMain && guard.expectedLocalMain.slug !== slug) return false;
      return updateInodeMtimeIf(mainFull, 1, (raw, mtimeMs) => {
        const parsed = parseMainBotSelection(raw);
        if (!parsed.valid || parsed.slug !== slug) return false;
        if (guard?.expectedLocalMain && Math.floor(mtimeMs) !== Math.floor(guard.expectedLocalMain.mtimeMs)) return false;
        if (guard?.exactMtimeMs !== undefined && Math.floor(mtimeMs) !== Math.floor(guard.exactMtimeMs)) return false;
        return true;
      });
    };
    return withFileLock(mainFull, () => applyFile ? applyFile(mainRel, write) : write()).catch(() => false);
  }

  async function unhideSelectedMainBot(slug: string, selectionMtimeMs: number): Promise<void> {
    const botRel = `${slug}/.bot/bot.json`;
    const botFull = resolveSyncTarget(botsRoot, vaultFile, botRel);
    const write = async (): Promise<boolean> => {
      // Re-verify inside the registry lock that `slug` is still the active Main Bot so a concurrent
      // local switch to another Bot + hide/creator update on `slug` can never be undone.
      const mainRaw = await readFile(resolveSyncTarget(botsRoot, vaultFile, ".botapp/main-bot.json")).catch(() => null);
      const parsedMain = mainRaw ? parseMainBotSelection(mainRaw) : null;
      if (!parsedMain?.valid || parsedMain.slug !== slug) return false;
      const [raw, info] = await Promise.all([readFile(botFull).catch(() => null), stat(botFull).catch(() => null)]);
      if (!raw || !info) return false;
      let parsed: unknown;
      try { parsed = JSON.parse(raw.toString("utf8")); }
      catch { return false; }
      if (!isPlainObject(parsed) || (parsed.hidden !== true && parsed.creator !== true)) return false;
      if (parsed.hidden === true) parsed.hidden = false;
      if (parsed.creator === true) parsed.creator = false;
      parsed.updatedAt = new Date().toISOString();
      const nextBytes = Buffer.from(JSON.stringify(parsed, null, 2) + "\n");
      const nextMtime = Math.max(Math.floor(info.mtimeMs), Math.floor(selectionMtimeMs)) + 1;
      const tmp = `${botFull}.${process.pid}.${randomBytes(6).toString("hex")}.sync.tmp`;
      let renamed = false;
      try {
        await writeFile(tmp, nextBytes, { flag: "wx", mode: 0o600 });
        await setFileMtimeMs(tmp, nextMtime);
        await rename(tmp, botFull);
        renamed = true;
      } finally {
        if (!renamed) await unlink(tmp).catch(() => {});
      }
      return true;
    };
    await withFileLock(botFull, () => applyFile ? applyFile(botRel, write) : write()).catch(() => {});
  }

  async function adoptPeerActiveHostBinding(
    rel: string,
    peerBytes: Buffer,
    expectedEpoch: number,
    expectedLocalBinding: { projectId: unknown; mainThreadId: unknown },
  ): Promise<boolean> {
    let incoming: unknown;
    try { incoming = JSON.parse(peerBytes.toString("utf8")); }
    catch { return false; }
    if (!isPlainObject(incoming) || !hasExplicitPlacement(incoming)) return false;
    const full = resolveSyncTarget(botsRoot, vaultFile, rel);
    const write = async (): Promise<boolean> => {
      const [raw, info] = await Promise.all([readFile(full).catch(() => null), stat(full).catch(() => null)]);
      if (!raw || !info) return false;
      let current: unknown;
      try { current = JSON.parse(raw.toString("utf8")); }
      catch { return false; }
      if (!isPlainObject(current) || !hasExplicitPlacement(current)) return false;
      const currentEpoch = typeof current.placementEpoch === "number" ? current.placementEpoch : 0;
      if (currentEpoch !== expectedEpoch || current.activeEnvironmentId !== incoming.activeEnvironmentId) return false;
      // Never overwrite a newer thread/project binding that a concurrent sync already installed while our PUT was in flight.
      if ((current.projectId ?? null) !== (expectedLocalBinding.projectId ?? null)
        || (current.mainThreadId ?? null) !== (expectedLocalBinding.mainThreadId ?? null)) {
        return false;
      }
      const activeEnv = String(incoming.activeEnvironmentId);
      const next: Record<string, unknown> = { ...current };
      let changed = false;
      if (Object.hasOwn(incoming, "projectId") && next.projectId !== incoming.projectId) {
        next.projectId = incoming.projectId;
        changed = true;
      }
      if (Object.hasOwn(incoming, "mainThreadId") && next.mainThreadId !== incoming.mainThreadId) {
        next.mainThreadId = incoming.mainThreadId;
        changed = true;
      }
      if (isPlainObject(incoming.placements) && Object.hasOwn(incoming.placements, activeEnv)) {
        const curPlacements = isPlainObject(next.placements) ? next.placements : {};
        const nextPlacement = incoming.placements[activeEnv];
        if (JSON.stringify(curPlacements[activeEnv]) !== JSON.stringify(nextPlacement)) {
          next.placements = { ...curPlacements, [activeEnv]: nextPlacement };
          changed = true;
        }
      }
      if (!changed) return false;
      const nextBytes = Buffer.from(JSON.stringify(next, null, 2) + "\n");
      const tmp = `${full}.${process.pid}.${randomBytes(6).toString("hex")}.sync.tmp`;
      let renamed = false;
      try {
        await writeFile(tmp, nextBytes, { flag: "wx", mode: 0o600 });
        await setFileMtimeMs(tmp, info.mtimeMs);
        await rename(tmp, full);
        renamed = true;
      } finally {
        if (!renamed) await unlink(tmp).catch(() => {});
      }
      return true;
    };
    return withFileLock(full, () => applyFile ? applyFile(rel, write) : write()).catch(() => false);
  }

  async function applyIncomingFile(
    rel: string,
    bytes: Buffer,
    mtimeMs: number,
    epoch?: number,
    options?: { incomingStarter?: boolean; clientCapabilities?: SyncClientCapabilities },
  ): Promise<boolean> {
    const applied = await applyIncomingFileLocked(rel, bytes, mtimeMs, epoch, options);
    // Notify after node-sync's file lock is released, so skill projections and cache invalidations never deadlock.
    if (applied) await onApplied?.([rel]);
    return applied;
  }

  async function applyIncomingFileLocked(
    rel: string,
    bytes: Buffer,
    mtimeMs: number,
    epoch?: number,
    options?: {
      preferIncomingOnTieEpoch?: boolean;
      preStage2Bot?: { shaWithoutPrimary: string; mtimeMs: number };
      incomingStarter?: boolean;
      expectedLocalMain?: { slug: string | null; mtimeMs: number };
      expectedLocalAgentsMtimeMs?: number;
      allowStarterMainBackdate?: boolean;
      clientCapabilities?: SyncClientCapabilities;
      knownPeerBaseBotHash?: string;
      knownPeerBaseAgentsHash?: string;
      allowLegacyEmptyAgents?: boolean;
      senderEnvironmentId?: string | null;
      onPreservedLocalProfile?: () => void;
    },
  ): Promise<boolean> {
    if (!isAllowedSyncPath(rel)) throw failure("Forbidden sync path", 403);
    if (bytes.length > MAX_SYNC_FILE_BYTES) throw failure("File exceeds sync size limit", 413);
    const full = resolveSyncTarget(botsRoot, vaultFile, rel);
    let replacedStarter: { slug: string; mtimeMs: number } | null = null;
    const write = () => writeIncomingFile(full, rel, bytes, mtimeMs, epoch, options, (info) => { replacedStarter = info; });
    const applied = await withFileLock(full, () => applyFile ? applyFile(rel, write) : write());
    if (applied && rel === ".botapp/main-bot.json") {
      // If a concurrent Main Bot switch selected a Bot that was hidden locally (e.g. A hid `beta` with a newer
      // label while B selected already-visible `beta`), unhide it immediately while preserving its newer fields
      // so both nodes converge without deadlocking on visibility vs selection.
      const parsedSel = parseMainBotSelection(bytes);
      if (parsedSel.valid && parsedSel.slug !== null) {
        await unhideSelectedMainBot(parsedSel.slug, mtimeMs);
      }
    }
    if (applied && replacedStarter) {
      const replaced = replacedStarter as { slug: string; mtimeMs: number };
      const cfgNow = options?.expectedLocalMain && options?.expectedLocalAgentsMtimeMs !== undefined
        ? null
        : await loadConfig().catch(() => null);
      // Whether replaced via pull or peer-initiated PUT during join bootstrap, record a read-only conflict-resolution
      // marker for the discarded starter's untouched AGENTS.md (matching exact pre-sync / pre-join snapshot without
      // lowering the live file's on-disk mtime, so concurrent in-place edits are never backdated).
      const pendingAgentsMtime = cfgNow?.peers.find((p) => p.pendingStarterAgents?.[replaced.slug] !== undefined)?.pendingStarterAgents?.[replaced.slug];
      await recordSupersededStarterAgents(
        replaced.slug,
        options?.expectedLocalAgentsMtimeMs !== undefined
          ? { expectedMtimeMs: options.expectedLocalAgentsMtimeMs }
          : pendingAgentsMtime !== undefined
            ? { expectedMtimeMs: pendingAgentsMtime }
            : { maxMtimeMs: replaced.mtimeMs },
      );
      let putStarterGuard: { expectedLocalMain?: { slug: string | null; mtimeMs: number }; exactMtimeMs?: number; allowWithOtherBots?: boolean };
      if (options?.expectedLocalMain) {
        putStarterGuard = { expectedLocalMain: options.expectedLocalMain, allowWithOtherBots: options.allowStarterMainBackdate };
      } else {
        const pendingMain = cfgNow?.peers.find((p) => p.pendingStarterMain?.slug === replaced.slug)?.pendingStarterMain;
        putStarterGuard = pendingMain
          ? { expectedLocalMain: pendingMain, allowWithOtherBots: true }
          : { exactMtimeMs: replaced.mtimeMs };
      }
      await backdateStarterMainBot(replaced.slug, putStarterGuard);
    }
    return applied;
  }

  async function writeIncomingFile(
    full: string,
    rel: string,
    bytes: Buffer,
    mtimeMs: number,
    epoch?: number,
    options?: {
      preferIncomingOnTieEpoch?: boolean;
      preStage2Bot?: { shaWithoutPrimary: string; mtimeMs: number };
      incomingStarter?: boolean;
      expectedLocalMain?: { slug: string | null; mtimeMs: number };
      clientCapabilities?: SyncClientCapabilities;
      knownPeerBaseBotHash?: string;
      knownPeerBaseAgentsHash?: string;
      allowLegacyEmptyAgents?: boolean;
      senderEnvironmentId?: string | null;
      onPreservedLocalProfile?: () => void;
    },
    onReplacedStarter?: (info: { slug: string; mtimeMs: number }) => void,
  ) {
    const isBotJson = isBotJsonSyncPath(rel);
    const isAgentsMd = isBotAgentsMdSyncPath(rel);
    const isMainBot = rel === ".botapp/main-bot.json";
    const avatarDigest = expectedAvatarDigest(rel);
    if (isAgentsMd && !existsSync(full)) {
      await recoverDisplacedAgentsMd(path.dirname(full), linkImpl).catch(() => {});
    }
    const local = await hashFile(full);
    // Distinguish confirmed ENOENT from an existing file that `hashFile()` skipped (e.g. > MAX_SYNC_FILE_BYTES),
    // and never install an incoming `AGENTS.md` while an unrecovered displaced local file still awaits recovery.
    if (!local && isAgentsMd && (!(await isConfirmedAbsent(full)) || await hasDisplacedAgentsMd(path.dirname(full)))) {
      return false;
    }

    if (isMainBot) {
      const incomingSelection = parseMainBotSelection(bytes);
      if (!incomingSelection.valid) {
        throw failure("Invalid main-bot.json payload.", 400);
      }
      if (local) {
        const localSelection = parseMainBotSelection(local.bytes);
        // Keep this machine's adopted project Main Bot untouched (adopted Bots take precedence over same-slug
        // portable folders in main-bot.mts and do not exist on peers).
        if (
          localSelection.valid
          && localSelection.slug !== null
          && await isAdoptedBotSlug(botsRoot, localSelection.slug)
        ) {
          return false;
        }
      }
      // Never install a Main Bot selection whose target Bot does not exist on this node yet: otherwise
      // `reconcile()` would persist a fallback with a fresh mtime and reject or reverse the real switch.
      if (incomingSelection.slug !== null && !isPortableBotSlug(botsRoot, incomingSelection.slug)) {
        throw failure("Main Bot selection target is not present on this node yet.", 409);
      }
    }

    let localEntry: SyncFileEntry | undefined;
    let incomingSha256: string;
    let incomingEpoch = epoch;
    let incomingOriginAt: number | undefined;
    let incomingStarter: boolean | undefined;

    let effectiveBytes = bytes;
    let effectiveMtimeMs = mtimeMs;
    let preserveLocalProfileWithIncomingBindings = false;
    if (isBotJson) {
      const slug = rel.split("/")[0];
      const localPortable = local ? portableBotJson(local.bytes, slug) : null;
      const incomingPortable = portableBotJson(bytes, slug);
      // Never hide this node's currently selected Main Bot on a same-epoch update that is newer than our
      // selection (a newer `main-bot.json` switch hasn't arrived yet -> 409). Higher-epoch moves/failovers
      // and older concurrent hides apply cleanly with `hidden: false`.
      // For `creator: true` targeting this node's currently selected Main Bot (e.g. a peer with an adopted
      // Main Bot assigning Bot Creator to this Bot), always reconcile locally to `creator: false` at `mtimeMs`
      // so neither failover nor same-epoch placement/metadata updates are blocked.
      if (incomingPortable.meta?.hidden === true || incomingPortable.meta?.creator === true) {
        const mainFull = resolveSyncTarget(botsRoot, vaultFile, ".botapp/main-bot.json");
        const [mainRaw, mainInfo] = await Promise.all([readFile(mainFull).catch(() => null), stat(mainFull).catch(() => null)]);
        const parsedMain = mainRaw ? parseMainBotSelection(mainRaw) : null;
        if (parsedMain?.valid && parsedMain.slug === slug) {
          const resolvedIncomingEpoch = incomingEpoch ?? incomingPortable.epoch ?? 0;
          const resolvedLocalEpoch = localPortable?.epoch ?? 0;
          const isHigherEpoch = resolvedIncomingEpoch > resolvedLocalEpoch;
          if (incomingPortable.meta?.hidden === true && !isHigherEpoch && (!mainInfo || mtimeMs >= mainInfo.mtimeMs)) {
            throw failure("Cannot hide the currently selected Main Bot before selection switches.", 409);
          }
          const reconciled = { ...incomingPortable.meta };
          if (reconciled.hidden === true) reconciled.hidden = false;
          if (reconciled.creator === true) reconciled.creator = false;
          effectiveBytes = Buffer.from(JSON.stringify(reconciled, null, 2) + "\n");
          const olderConcurrentHide = incomingPortable.meta?.hidden === true && !isHigherEpoch && Boolean(mainInfo && mtimeMs < mainInfo.mtimeMs);
          effectiveMtimeMs = olderConcurrentHide ? Math.floor(mainInfo!.mtimeMs) + 1 : mtimeMs;
        }
      }
      if (local && localPortable) {
        // If this hidden bot was deferred until after `main-bot.json` landed and a concurrent `reconcile()`
        // only flipped its `primary` flag in between (bumping mtime), compare against its pre-Stage-2 mtime.
        let effectiveLocalMtime = local.mtimeMs;
        if (options?.preStage2Bot && portableBotShaWithoutPrimary(local.bytes, slug) === options.preStage2Bot.shaWithoutPrimary) {
          effectiveLocalMtime = options.preStage2Bot.mtimeMs;
        }
        const localStarter = localPortable.starter ? !(await hasStandingInstructions(botsRoot, slug)) : false;
        localEntry = {
          path: rel,
          sha256: localPortable.sha256,
          size: localPortable.bytes.length,
          mtimeMs: effectiveLocalMtime,
          epoch: localPortable.epoch,
          originAt: localPortable.originAt,
          starter: localStarter,
        };
      }
      incomingSha256 = incomingPortable.sha256;
      if (incomingEpoch === undefined) incomingEpoch = incomingPortable.epoch;
      incomingOriginAt = incomingPortable.originAt;
      incomingStarter = options?.incomingStarter !== undefined ? options.incomingStarter : incomingPortable.starter;
      // When talking to an unpatched peer whose raw `bot.json` differs only in machine-local IDs, align
      // `mtimeMs` without rewriting bytes so future sync cycles converge with zero redundant transfers.
      if (local && localPortable && localPortable.sha256 === incomingPortable.sha256) {
        if ((mtimeMs > local.mtimeMs || options?.preferIncomingOnTieEpoch) && mtimeMs !== local.mtimeMs) {
          await updateInodeMtimeIf(full, mtimeMs, (raw, currentMtimeMs) =>
            portableBotJson(raw, slug).sha256 === incomingPortable.sha256 && Math.floor(currentMtimeMs) === Math.floor(local.mtimeMs),
          ).catch(() => {});
        }
        return false;
      }
      // 3-way merge guard for legacy unpatched peers (e.g. 0.1.62) whose provisioner bumps `updatedAt` + `mtimeMs`
      // on local-binding-only writes (such as recreating its main thread): if the incoming bot's semantic profile
      // fields still match the last-synced base while our local profile changed:
      // - For unplaced bots (epoch 0): reject the stale rollback so our local edit survives and pushes cleanly.
      // - For placed bots at the same activeEnvironmentId & placementEpoch: preserve our local profile fields
      //   while adopting the legacy host's updated T3 binding (`projectId`/`mainThreadId`/`placements`).
      const isLegacyBotSource = options?.clientCapabilities
        ? !options.clientCapabilities.portableBotJson
        : (!incomingPortable.explicitlyPlaced && Boolean(
          incomingPortable.meta && (
            Object.hasOwn(incomingPortable.meta, "projectId")
            || Object.hasOwn(incomingPortable.meta, "mainThreadId")
            || Object.hasOwn(incomingPortable.meta, "primary")
          ),
        ));
      if (isLegacyBotSource && local && localPortable) {
        const localSemSha = portableBotSemanticSha(local.bytes, slug);
        const incomingSemSha = portableBotSemanticSha(bytes, slug);
        if (localSemSha && incomingSemSha && localSemSha !== incomingSemSha) {
          let matchesKnownBase = options?.knownPeerBaseBotHash === incomingSemSha;
          if (!matchesKnownBase && options?.knownPeerBaseBotHash === undefined) {
            const cfgNow = await loadConfig().catch(() => null);
            matchesKnownBase = Boolean(cfgNow?.peers.some((p) => p.syncedBotHashes?.[slug] === incomingSemSha));
          }
          if (matchesKnownBase) {
            if (!localPortable.explicitlyPlaced && !incomingPortable.explicitlyPlaced && (localPortable.epoch ?? 0) === 0 && (incomingEpoch ?? 0) === 0) {
              return false;
            }
            if (
              localPortable.explicitlyPlaced
              && incomingPortable.explicitlyPlaced
              && localPortable.meta?.activeEnvironmentId === incomingPortable.meta?.activeEnvironmentId
              && (localPortable.epoch ?? 0) === (incomingEpoch ?? 0)
            ) {
              preserveLocalProfileWithIncomingBindings = true;
            }
          }
        }
      }
    } else if (isAgentsMd) {
      const slug = rel.split("/")[0];
      const localPortable = local ? portableAgentsMd(local.bytes) : null;
      const incomingPortable = portableAgentsMd(bytes);
      const isLegacyAgentsSource = options?.clientCapabilities
        ? !options.clientCapabilities.portableAgentsMd
        : splitManaged(bytes.toString("utf8")) !== null;
      // An unpatched legacy peer (e.g. 0.1.62) sends raw AGENTS.md containing a managed block; on blind PUTs or
      // colliding starters, never let its empty or unmodified wizard owner text wipe out established instructions here.
      // Intentional clears from established 0.1.62 bots are verified and applied via `allowLegacyEmptyAgents` on pull.
      if (
        !options?.allowLegacyEmptyAgents
        && localPortable
        && !isDefaultStarterInstructions(slug, localPortable.bytes.toString("utf8"))
        && isDefaultStarterInstructions(slug, incomingPortable.bytes.toString("utf8"))
        && splitManaged(bytes.toString("utf8")) !== null
      ) {
        return false;
      }
      // 3-way merge guard for legacy managed-block regenerations: if the incoming legacy AGENTS.md's owner text
      // still matches the last-synced base while our local owner text changed, reject the managed-only rewrite.
      if (isLegacyAgentsSource && local && localPortable && localPortable.sha256 !== incomingPortable.sha256) {
        let matchesKnownAgentsBase = options?.knownPeerBaseAgentsHash === incomingPortable.sha256;
        if (!matchesKnownAgentsBase && options?.knownPeerBaseAgentsHash === undefined) {
          const cfgNow = await loadConfig().catch(() => null);
          matchesKnownAgentsBase = Boolean(cfgNow?.peers.some((p) => p.syncedAgentsHashes?.[slug] === incomingPortable.sha256));
        }
        if (matchesKnownAgentsBase) return false;
      }
      if (local && localPortable) {
        const cfgForAgents = await loadConfig().catch(() => null);
        const localIsSupersededStarter = isSupersededStarterAgents(
          cfgForAgents,
          slug,
          localPortable.sha256,
          localPortable.bytes.toString("utf8"),
          local.mtimeMs,
        );
        localEntry = {
          path: rel,
          sha256: localPortable.sha256,
          size: localPortable.bytes.length,
          mtimeMs: localIsSupersededStarter ? 1 : local.mtimeMs,
        };
      }
      incomingSha256 = incomingPortable.sha256;
      if (local && localPortable && localPortable.sha256 === incomingPortable.sha256) {
        if ((mtimeMs > local.mtimeMs || options?.preferIncomingOnTieEpoch) && mtimeMs !== local.mtimeMs) {
          await updateInodeMtimeIf(full, mtimeMs, (raw, currentMtimeMs) =>
            portableAgentsMd(raw).sha256 === incomingPortable.sha256 && Math.floor(currentMtimeMs) === Math.floor(local.mtimeMs),
          ).catch(() => {});
        }
        return false;
      }
    } else {
      const localEpoch = local && isMainBot ? mainBotSelectionEpoch(local.bytes) : undefined;
      // A local avatar file whose bytes disagree with its filename digest is corrupt and must not block repair.
      const localCorruptAvatar = Boolean(local && avatarDigest && local.sha256 !== avatarDigest);
      if (local && !localCorruptAvatar) {
        localEntry = { path: rel, sha256: local.sha256, size: local.size, mtimeMs: local.mtimeMs, epoch: localEpoch };
      }
      incomingSha256 = createHash("sha256").update(bytes).digest("hex");
      if (avatarDigest && incomingSha256 !== avatarDigest) {
        throw failure("Avatar digest does not match filename.", 400);
      }
      if (isMainBot) incomingEpoch = mainBotSelectionEpoch(bytes);
    }

    let preferIncomingOnTieEpoch = options?.preferIncomingOnTieEpoch;
    if (isMainBot && !preferIncomingOnTieEpoch && local && local.mtimeMs > 1) {
      // If this node is still awaiting initial join bootstrap with its unchanged single-starter Main Bot,
      // yield to the primary's incoming Main Bot PUT (even if the primary polls first after a 503).
      const currentSelection = parseMainBotSelection(local.bytes);
      if (currentSelection.valid && currentSelection.slug !== null) {
        const cfgNow = await loadConfig().catch(() => null);
        const matchesPendingStarter = cfgNow?.peers.some(
          (p) => p.pendingStarterMain?.slug === currentSelection.slug && Math.floor(p.pendingStarterMain.mtimeMs) === Math.floor(local.mtimeMs),
        );
        if (matchesPendingStarter) preferIncomingOnTieEpoch = true;
      }
    }
    if (isMainBot && preferIncomingOnTieEpoch && local && local.mtimeMs > 1 && options?.expectedLocalMain) {
      // If a concurrent explicit `choose()` changed `main-bot.json` while this pull was in flight,
      // drop the pre-fetch starter override so normal mtime comparison preserves the newer user choice.
      const currentSelection = parseMainBotSelection(local.bytes);
      const currentSlug = currentSelection.valid ? currentSelection.slug : null;
      if (currentSlug !== options.expectedLocalMain.slug || Math.floor(local.mtimeMs) !== Math.floor(options.expectedLocalMain.mtimeMs)) {
        preferIncomingOnTieEpoch = false;
      }
    }
    if (isAgentsMd && preferIncomingOnTieEpoch && local) {
      // If the user saved custom instructions or explicitly cleared standing instructions while Stage 3 was
      // in flight (changing owner text or bumping mtime past the superseded starter marker), drop the starter
      // override so normal mtime wins.
      const localOwnerStr = portableAgentsMd(local.bytes).bytes.toString("utf8");
      if (!isDefaultStarterInstructions(rel.split("/")[0], localOwnerStr) || (localEntry && Math.floor(localEntry.mtimeMs) > 1)) {
        preferIncomingOnTieEpoch = false;
      }
    }

    const shouldWrite = incomingWins(
      localEntry,
      { sha256: incomingSha256, mtimeMs, epoch: incomingEpoch, originAt: incomingOriginAt, starter: incomingStarter },
      { preferIncomingOnTieEpoch },
    );
    if (!shouldWrite) return false;
    // For `.bot/skills/` and `.bot/avatar-images/`, never `mkdir`, write or rename through a link: a peer sends a
    // path, and a link there would decide where the bytes land. Other paths (vault, memory/, library/, …) keep
    // `mkdir` so bots that intentionally link `memory/` or `library/` keep syncing as before.
    let targetPath = full;
    let expectedRealParent: string | null = null;
    if (requiresRealParents(rel)) {
      await ensureSyncParents(botsRoot, rel);
      const realBotsRoot = await realpath(botsRoot);
      const realParent = await realpath(path.dirname(full));
      expectedRealParent = path.join(realBotsRoot, ...rel.split("/").slice(0, -1));
      if (realParent !== expectedRealParent) throw failure("Refusing to write through a symbolic link.", 409);
      targetPath = path.join(realParent, path.basename(full));
    } else {
      await mkdir(path.dirname(full), { recursive: true, mode: 0o700 });
    }
    let bytesToWrite: Buffer;
    if (isBotJson) {
      const selfEnvId = await resolveSelfEnvironmentId(options?.senderEnvironmentId);
      if (preserveLocalProfileWithIncomingBindings && local) {
        let localParsed: Record<string, unknown> | null = null;
        let incomingParsed: Record<string, unknown> | null = null;
        try {
          const lp = JSON.parse(local.bytes.toString("utf8"));
          const ip = JSON.parse(effectiveBytes.toString("utf8"));
          if (isPlainObject(lp)) localParsed = lp;
          if (isPlainObject(ip)) incomingParsed = ip;
        } catch {}
        if (!localParsed || !incomingParsed) return false;
        const isActiveHost = Boolean(selfEnvId && selfEnvId !== "local" && localParsed.activeEnvironmentId === selfEnvId);
        if (isActiveHost || hasNewerLocalPlacementBinding(localParsed, incomingParsed).newer) return false;
        const combined: Record<string, unknown> = { ...localParsed };
        let bindingChanged = false;
        if (Object.hasOwn(incomingParsed, "projectId") && combined.projectId !== incomingParsed.projectId) {
          combined.projectId = incomingParsed.projectId;
          bindingChanged = true;
        }
        if (Object.hasOwn(incomingParsed, "mainThreadId") && combined.mainThreadId !== incomingParsed.mainThreadId) {
          combined.mainThreadId = incomingParsed.mainThreadId;
          bindingChanged = true;
        }
        if (isPlainObject(incomingParsed.placements)) {
          const activeEnv = String(localParsed.activeEnvironmentId ?? "");
          if (activeEnv && Object.hasOwn(incomingParsed.placements, activeEnv)) {
            const curPlacements = isPlainObject(combined.placements) ? combined.placements : {};
            const nextPlacement = incomingParsed.placements[activeEnv];
            if (JSON.stringify(curPlacements[activeEnv]) !== JSON.stringify(nextPlacement)) {
              combined.placements = { ...curPlacements, [activeEnv]: nextPlacement };
              bindingChanged = true;
            }
          }
        }
        if (!bindingChanged) return false;
        bytesToWrite = Buffer.from(JSON.stringify(combined, null, 2) + "\n");
        effectiveMtimeMs = Math.max(Math.floor(mtimeMs), Math.floor(local.mtimeMs)) + 1;
        options?.onPreservedLocalProfile?.();
      } else {
        const merged = mergeIncomingBotJsonDetailed(local?.bytes ?? null, effectiveBytes, { selfEnvironmentId: selfEnvId });
        bytesToWrite = merged.bytes;
        if (merged.preservedActiveHostBinding) {
          // Active host kept its own live projectId/mainThreadId at this epoch while adopting a peer's newer
          // profile edit: bump mtime by +1ms so the merged profile + live binding propagates back cleanly.
          effectiveMtimeMs = Math.max(effectiveMtimeMs, Math.floor(mtimeMs) + 1);
        }
      }
    } else if (isAgentsMd) {
      bytesToWrite = mergeIncomingAgentsMd(local?.bytes ?? null, effectiveBytes);
    } else {
      bytesToWrite = effectiveBytes;
    }
    const verifyTargetSafe = expectedRealParent === null ? undefined : async () => {
      const realBotsRoot = await realpath(botsRoot);
      const parts = rel.split("/");
      const chainOk = await realFolderChain(realBotsRoot, parts.slice(0, -1));
      const realParent = await realpath(path.dirname(targetPath)).catch(() => null);
      const target = await lstat(targetPath).catch(() => null);
      if (!chainOk || realParent !== expectedRealParent || target?.isSymbolicLink() || (target && !target.isFile())) {
        throw failure("Refusing to write through a symbolic link.", 409);
      }
    };
    if (isAgentsMd) {
      const appliedAgents = await commitAgentsMdPreservingInode({
        targetPath,
        bytes: bytesToWrite,
        expectedLocal: local ? { sha256: local.sha256, mtimeMs: local.mtimeMs } : null,
        preserveMtimeMs: effectiveMtimeMs,
        verifyTargetSafe,
        beforeCommit: beforeCommit ? () => beforeCommit(rel) : undefined,
        linkImpl,
      });
      if (!appliedAgents) return false;
    } else {
      const tmp = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.sync.tmp`;
      const openFlags =
        constants.O_WRONLY
        | constants.O_CREAT
        | constants.O_EXCL
        | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      let committed = false;
      try {
        handle = await open(tmp, openFlags, 0o600);
        await handle.writeFile(bytesToWrite);
        await handle.close();
        handle = undefined;
        if (Number.isFinite(effectiveMtimeMs) && effectiveMtimeMs > 0) {
          const sec = (Math.floor(effectiveMtimeMs) + 0.5) / 1000;
          await utimes(tmp, sec, sec);
        }
        if (verifyTargetSafe) await verifyTargetSafe();
        if (beforeCommit) await beforeCommit(rel);
        await rename(tmp, targetPath);
        committed = true;
      } finally {
        if (handle) await handle.close().catch(() => {});
        if (!committed) await unlink(tmp).catch(() => {});
      }
    }
    if (isMainBot) {
      await unlink(path.join(appDir, ".main-bot-explicit.json")).catch(() => {});
    }
    if (isAgentsMd) {
      const slug = rel.split("/")[0];
      const cfgNow = await loadConfig().catch(() => null);
      if (cfgNow?.supersededStarterAgents?.[slug]) {
        delete cfgNow.supersededStarterAgents[slug];
        if (Object.keys(cfgNow.supersededStarterAgents).length === 0) delete cfgNow.supersededStarterAgents;
        await saveConfig(cfgNow).catch(() => {});
      }
    }
    if (
      isBotJson
      && local
      && localEntry
      && isCollidingStarterBot(localEntry, { epoch: incomingEpoch, originAt: incomingOriginAt, starter: incomingStarter })
    ) {
      onReplacedStarter?.({ slug: rel.split("/")[0], mtimeMs: local.mtimeMs });
    }
    // Keep 3-way base hashes fresh on single-peer blind PUTs so subsequent local edits recognize the peer's latest synced state.
    if (isBotJson && options?.knownPeerBaseBotHash === undefined && !preserveLocalProfileWithIncomingBindings) {
      const slug = rel.split("/")[0];
      const appliedSemSha = portableBotSemanticSha(bytesToWrite, slug);
      if (appliedSemSha) {
        const cfgNow = await loadConfig().catch(() => null);
        if (cfgNow && cfgNow.peers.length === 1) {
          cfgNow.peers[0].syncedBotHashes = { ...(cfgNow.peers[0].syncedBotHashes ?? {}), [slug]: appliedSemSha };
          await saveConfig(cfgNow).catch(() => {});
        }
      }
    } else if (isAgentsMd && options?.knownPeerBaseAgentsHash === undefined) {
      const slug = rel.split("/")[0];
      const appliedAgentsSha = portableAgentsMd(bytesToWrite).sha256;
      const cfgNow = await loadConfig().catch(() => null);
      if (cfgNow && cfgNow.peers.length === 1) {
        cfgNow.peers[0].syncedAgentsHashes = { ...(cfgNow.peers[0].syncedAgentsHashes ?? {}), [slug]: appliedAgentsSha };
        await saveConfig(cfgNow).catch(() => {});
      }
    }
    return true;
  }

  /** Bidirectional sync with one peer node: pulls newer files and pushes our newer files. */
  async function syncWithPeer(peer: ClusterPeer, options?: { preferRemote?: boolean }): Promise<{ pulled: number; pushed: number }> {
    const preferRemote = Boolean(options?.preferRemote || peer.pendingBootstrap);
    const cfg = await loadConfig();
    const localSyncEnvId = await resolveSelfEnvironmentId();
    const origin = safeOrigin(peer.url);
    if (!origin) throw failure("Peer URL must be HTTPS or loopback HTTP.");
    // Origins already paired before the private-destination check stay explicitly trusted.
    const addresses = await checkedPeer(origin, !peer.requirePrivate);
    const request = (pathname: string, init: RequestInit) => peerRequest(origin + pathname, init, addresses);
    const headers = {
      authorization: `Bearer ${cfg.clusterToken}`,
      [SYNC_CAPABILITIES_HEADER]: SYNC_CAPABILITIES_HEADER_VALUE,
    };
    const manifestUrl = origin + "/api/cluster/manifest";
    const manifestRes = await request("/api/cluster/manifest", { redirect: "error", signal: AbortSignal.timeout(15_000), headers });
    const { json: manifestBody, preview: manifestPreview } = await readJsonOrPreview(manifestRes);
    if (!manifestRes.ok || !manifestBody || typeof manifestBody !== "object" || !Array.isArray(manifestBody.files)) {
      const serverError = typeof manifestBody?.error === "string" ? manifestBody.error : undefined;
      throw formatPeerHttpError({
        url: manifestUrl,
        response: manifestRes,
        addresses,
        purpose: "node-sync",
        bodyText: manifestPreview,
        serverError,
        prefix: "Peer manifest failed",
        invalidJson: manifestRes.ok,
      });
    }
    const peerSupportsPortableBotJson = Boolean(manifestBody.capabilities?.portableBotJson);
    const peerSupportsPortableAgentsMd = Boolean(manifestBody.capabilities?.portableAgentsMd);
    const remoteManifestEnvId = typeof manifestBody.environmentId === "string" && manifestBody.environmentId.trim() && manifestBody.environmentId.trim() !== "local"
      ? manifestBody.environmentId.trim()
      : null;
    const peerSenderEnvId = remoteManifestEnvId ?? (isConcreteEnvironmentId(peer.id, peer.url) ? peer.id : null);
    const remoteList = manifestBody.files as SyncFileEntry[];
    const localList = await manifest();
    const localMap = new Map(localList.map((e) => [e.path, e]));
    const remoteMap = new Map(remoteList.map((e) => [e.path, e]));

    // Inspect local bot.json metadata for push ordering (hidden bots push after main-bot.json) and starter detection.
    const hiddenBotPaths = new Set<string>();
    const starterBotSlugs = new Set<string>();
    const localBotSlugs = new Set<string>();
    for (const local of localList) {
      if (!isBotJsonSyncPath(local.path)) continue;
      const slug = local.path.split("/")[0];
      localBotSlugs.add(slug);
      const raw = await readFile(resolveSyncTarget(botsRoot, vaultFile, local.path)).catch(() => null);
      if (!raw) continue;
      const portable = portableBotJson(raw, slug);
      if (portable.meta?.hidden === true || portable.meta?.creator === true) hiddenBotPaths.add(local.path);
      if (local.starter === true) starterBotSlugs.add(slug);
    }
    const isSingleStarterNode = localBotSlugs.size === 1 && starterBotSlugs.size === 1;

    const localMainEntry = localMap.get(".botapp/main-bot.json");
    const wasEmptySelection = !localMainEntry || (localMainEntry.epoch ?? 0) === 0;
    let localMainSlug: string | null = null;
    if (localMainEntry) {
      const mainRaw = await readFile(resolveSyncTarget(botsRoot, vaultFile, ".botapp/main-bot.json")).catch(() => null);
      if (mainRaw) {
        const parsedMain = parseMainBotSelection(mainRaw);
        if (parsedMain.valid) localMainSlug = parsedMain.slug;
      }
    }

    const sortedLocal = [...localList].sort((a, b) => syncPathOrder(a.path, hiddenBotPaths) - syncPathOrder(b.path, hiddenBotPaths));

    // Partition remote entries into 3 ordered pull stages:
    // 1. Avatars, non-hidden bot.json, memory, library, skills, other .botapp/* files (hidden bots deferred).
    // 2. `.botapp/main-bot.json`, followed immediately by any deferred hidden bots (only if main-bot.json succeeded).
    // 3. `<slug>/AGENTS.md` (so `replacedBotSlugs` is complete even when a replaced colliding bot was hidden).
    const stage1Remote = remoteList
      .filter((e) => e.path !== ".botapp/main-bot.json" && !isBotAgentsMdSyncPath(e.path))
      .sort((a, b) => syncPathOrder(a.path) - syncPathOrder(b.path));
    const remoteMainEntry = remoteMap.get(".botapp/main-bot.json");
    const stage3Remote = remoteList.filter((e) => isBotAgentsMdSyncPath(e.path));

    let pulled = 0;
    let pushed = 0;
    const appliedPaths: string[] = [];
    const appliedSet = new Set<string>();
    const replacedStarterSlugs = new Set<string>();
    const withheldBotSlugs = new Set<string>();
    const fetchedRemoteBytes = new Map<string, Buffer>();
    const legacyStarterOverrideSlugs = new Set<string>();
    const legacyBaseOverrideSlugs = new Set<string>();
    const legacyBaseAgentsOverrideSlugs = new Set<string>();
    const preservedLocalProfileSlugs = new Set<string>();
    const pendingLegacyAgents = new Set<string>(peer.pendingLegacyAgentsSlugs ?? []);
    const peerCapabilities: SyncClientCapabilities = {
      portableBotJson: peerSupportsPortableBotJson,
      portableAgentsMd: peerSupportsPortableAgentsMd,
    };
    const recordPeerSyncedBotHash = (slug: string, rawBytes: Buffer) => {
      const semSha = portableBotSemanticSha(rawBytes, slug);
      if (semSha) peer.syncedBotHashes = { ...(peer.syncedBotHashes ?? {}), [slug]: semSha };
    };
    const recordPeerSyncedAgentsHash = (slug: string, rawBytes: Buffer) => {
      peer.syncedAgentsHashes = { ...(peer.syncedAgentsHashes ?? {}), [slug]: portableAgentsMd(rawBytes).sha256 };
    };
    for (const local of localList) {
      const remote = remoteMap.get(local.path);
      if (!remote || remote.sha256 !== local.sha256) continue;
      if (isBotJsonSyncPath(local.path)) {
        const raw = await readFile(resolveSyncTarget(botsRoot, vaultFile, local.path)).catch(() => null);
        if (raw) recordPeerSyncedBotHash(local.path.split("/")[0], raw);
      } else if (isBotAgentsMdSyncPath(local.path)) {
        const raw = await readFile(resolveSyncTarget(botsRoot, vaultFile, local.path)).catch(() => null);
        if (raw) recordPeerSyncedAgentsHash(local.path.split("/")[0], raw);
      }
    }
    const deferredHiddenBots: Array<{
      remote: SyncFileEntry;
      bytes: Buffer;
      preferIncomingOnTieEpoch: boolean;
      preStage2Bot?: { shaWithoutPrimary: string; mtimeMs: number };
      incomingStarterOverride?: boolean;
    }> = [];
    let pulledLegacyPrimarySlug: string | null = null;
    let pulledLegacyPrimaryMtimeMs: number | null = null;
    let syncError: unknown;

    // Identify slugs where the remote peer holds a colliding blank starter (or is a fresh single-starter node
    // holding only one blank starter Bot while this node already has established Bots), so we never pull its
    // blank AGENTS.md or starter main-bot.json.
    const remoteStarterSlugs = new Set<string>();
    const remoteBotEntries = remoteList.filter((e) => isBotJsonSyncPath(e.path));
    for (const remote of remoteBotEntries) {
      const localEntry = localMap.get(remote.path);
      if (localEntry && isCollidingStarterBot(remote, localEntry)) {
        remoteStarterSlugs.add(remote.path.split("/")[0]);
      }
    }
    if (!preferRemote && !isSingleStarterNode && localBotSlugs.size > 0 && remoteBotEntries.length === 1 && remoteBotEntries[0].starter === true) {
      remoteStarterSlugs.add(remoteBotEntries[0].path.split("/")[0]);
    }

    const initialMainSnapshot = localMainEntry ? { slug: localMainSlug, mtimeMs: localMainEntry.mtimeMs } : { slug: null, mtimeMs: 0 };
    const matchesPendingStarterMain = Boolean(
      peer.pendingStarterMain
      && localMainEntry
      && localMainSlug === peer.pendingStarterMain.slug
      && Math.floor(localMainEntry.mtimeMs) === Math.floor(peer.pendingStarterMain.mtimeMs),
    );
    const isAutomaticMainSelection = Boolean(localMainEntry && localMainSlug !== null && Math.floor(localMainEntry.mtimeMs) <= 2);
    const isExplicitLocalMain = localMainSlug !== null ? await isExplicitMainSelection(localMainSlug) : false;
    const isStarterMainSelection = Boolean(
      localMainSlug !== null
      && !isExplicitLocalMain
      && (
        isAutomaticMainSelection
        || starterBotSlugs.has(localMainSlug)
        || matchesPendingStarterMain
      ),
    );
    if (
      preferRemote
      && localMainSlug !== null
      && localMainEntry
      && !isExplicitLocalMain
      && (isAutomaticMainSelection || starterBotSlugs.has(localMainSlug))
      && !peer.pendingStarterMain
    ) {
      peer.pendingStarterMain = { slug: localMainSlug, mtimeMs: localMainEntry.mtimeMs };
    }

    const recordPulledBotMeta = async (remote: SyncFileEntry, bytes: Buffer) => {
      if (!isBotJsonSyncPath(remote.path)) return;
      const slug = remote.path.split("/")[0];
      const localEntry = localMap.get(remote.path);
      if (localEntry && isCollidingStarterBot(localEntry, remote)) {
        replacedStarterSlugs.add(slug);
        const existingAgents = localMap.get(`${slug}/AGENTS.md`);
        if (await recordSupersededStarterAgents(slug, { expectedMtimeMs: existingAgents?.mtimeMs ?? 1 })) {
          if (existingAgents) existingAgents.mtimeMs = 1;
        }
        if (
          isStarterMainSelection
          && localMainSlug === slug
          && await backdateStarterMainBot(slug, { expectedLocalMain: initialMainSnapshot, allowWithOtherBots: matchesPendingStarterMain || isAutomaticMainSelection || starterBotSlugs.has(slug) })
          && localMainEntry
        ) {
          localMainEntry.mtimeMs = 1;
        }
      }
      if (preferRemote && !pulledLegacyPrimarySlug) {
        try {
          const parsed = JSON.parse(bytes.toString("utf8"));
          if (isPlainObject(parsed) && parsed.primary === true && parsed.hidden !== true) {
            pulledLegacyPrimarySlug = slug;
            pulledLegacyPrimaryMtimeMs = remote.mtimeMs;
          }
        } catch {}
      }
    };

    const fetchRemoteBytes = async (remote: SyncFileEntry, opts?: { bypassCache?: boolean }): Promise<Buffer | null> => {
      if (!opts?.bypassCache) {
        const cached = fetchedRemoteBytes.get(remote.path);
        if (cached) return cached;
      }
      const res = await request(`/api/cluster/file?path=${encodeURIComponent(remote.path)}`, { redirect: "error", signal: AbortSignal.timeout(20_000), headers });
      if (!res.ok) return null;
      const bytes = Buffer.from(await res.arrayBuffer());
      if (createHash("sha256").update(bytes).digest("hex") !== remote.sha256) return null;
      fetchedRemoteBytes.set(remote.path, bytes);
      return bytes;
    };

    const inferLegacyRemoteStarter = async (
      slug: string,
      bytes: Buffer,
    ): Promise<{ portable: ReturnType<typeof portableBotJson>; starter: boolean } | null> => {
      const portable = portableBotJson(bytes, slug);
      if (!portable.starter) return { portable, starter: false };
      const remoteAgents = remoteMap.get(`${slug}/AGENTS.md`);
      if (!remoteAgents) return { portable, starter: true };
      const agentsBytes = await fetchRemoteBytes(remoteAgents);
      if (!agentsBytes) return null;
      return { portable, starter: isDefaultStarterInstructions(slug, portableAgentsMd(agentsBytes).bytes.toString("utf8")) };
    };

    const applyFetched = async (
      remote: SyncFileEntry,
      bytes: Buffer,
      preferIncomingOnTieEpoch: boolean,
      preStage2Bot?: { shaWithoutPrimary: string; mtimeMs: number },
      incomingStarterOverride?: boolean,
      allowLegacyEmptyAgents?: boolean,
    ): Promise<"applied" | "skipped" | "failed"> => {
      try {
        const expectedLocalMain = (remote.path === ".botapp/main-bot.json" || isBotJsonSyncPath(remote.path))
          ? initialMainSnapshot
          : undefined;
        const expectedLocalAgentsMtimeMs = isBotJsonSyncPath(remote.path)
          ? (localMap.get(`${remote.path.split("/")[0]}/AGENTS.md`)?.mtimeMs ?? 1)
          : undefined;
        const resolvedIncomingStarter = incomingStarterOverride !== undefined ? incomingStarterOverride : remote.starter;
        const knownPeerBaseBotHash = isBotJsonSyncPath(remote.path)
          ? peer.syncedBotHashes?.[remote.path.split("/")[0]]
          : undefined;
        const knownPeerBaseAgentsHash = isBotAgentsMdSyncPath(remote.path)
          ? peer.syncedAgentsHashes?.[remote.path.split("/")[0]]
          : undefined;
        let preservedLocalProfile = false;
        const wrote = await applyIncomingFileLocked(remote.path, bytes, remote.mtimeMs, remote.epoch, {
          preferIncomingOnTieEpoch,
          preStage2Bot,
          clientCapabilities: peerCapabilities,
          ...(knownPeerBaseBotHash !== undefined ? { knownPeerBaseBotHash } : {}),
          ...(knownPeerBaseAgentsHash !== undefined ? { knownPeerBaseAgentsHash } : {}),
          ...(allowLegacyEmptyAgents ? { allowLegacyEmptyAgents: true } : {}),
          ...(resolvedIncomingStarter !== undefined ? { incomingStarter: resolvedIncomingStarter } : {}),
          ...(expectedLocalMain ? { expectedLocalMain } : {}),
          ...(expectedLocalAgentsMtimeMs !== undefined ? { expectedLocalAgentsMtimeMs } : {}),
          ...(matchesPendingStarterMain ? { allowStarterMainBackdate: true } : {}),
          ...(peerSenderEnvId ? { senderEnvironmentId: peerSenderEnvId } : {}),
          onPreservedLocalProfile: () => { preservedLocalProfile = true; },
        });
        if (wrote) {
          pulled++;
          appliedPaths.push(remote.path);
          if (preservedLocalProfile && isBotJsonSyncPath(remote.path)) {
            const slug = remote.path.split("/")[0];
            preservedLocalProfileSlugs.add(slug);
            legacyBaseOverrideSlugs.add(slug);
          } else {
            appliedSet.add(remote.path);
            if (isBotJsonSyncPath(remote.path)) {
              const slug = remote.path.split("/")[0];
              const writtenRaw = await readFile(resolveSyncTarget(botsRoot, vaultFile, remote.path)).catch(() => bytes);
              recordPeerSyncedBotHash(slug, writtenRaw);
            } else if (isBotAgentsMdSyncPath(remote.path)) {
              recordPeerSyncedAgentsHash(remote.path.split("/")[0], bytes);
            }
          }
          await recordPulledBotMeta(remote, bytes);
          return "applied";
        }
        return "skipped";
      } catch {
        return "failed";
      }
    };

    const pullAndApply = async (remote: SyncFileEntry, preferIncomingOnTieEpoch: boolean, deferHidden: boolean): Promise<"applied" | "skipped" | "failed"> => {
      if (!isAllowedSyncPath(remote.path)) return "skipped";
      if (!incomingWins(localMap.get(remote.path), remote, { preferIncomingOnTieEpoch })) return "skipped";
      const bytes = await fetchRemoteBytes(remote);
      if (!bytes) return "failed";
      let legacyInspection: { portable: ReturnType<typeof portableBotJson>; starter: boolean } | null = null;
      if (!peerSupportsPortableBotJson && remote.starter === undefined && isBotJsonSyncPath(remote.path)) {
        const slug = remote.path.split("/")[0];
        legacyInspection = await inferLegacyRemoteStarter(slug, bytes);
        if (!legacyInspection) return "failed";
      }
      let allowLegacyEmptyAgents = false;
      if (!peerSupportsPortableAgentsMd && isBotAgentsMdSyncPath(remote.path)) {
        const slug = remote.path.split("/")[0];
        const incomingAgents = portableAgentsMd(bytes);
        if (
          isDefaultStarterInstructions(slug, incomingAgents.bytes.toString("utf8"))
          && splitManaged(bytes.toString("utf8")) !== null
          && !pendingLegacyAgents.has(slug)
          && !remoteStarterSlugs.has(slug)
          && !legacyStarterOverrideSlugs.has(slug)
          && Boolean(peer.syncedAgentsHashes?.[slug])
          && peer.syncedAgentsHashes?.[slug] !== incomingAgents.sha256
        ) {
          const remoteBotEntry = remoteMap.get(`${slug}/.bot/bot.json`);
          if (remoteBotEntry) {
            const remoteBotBytes = await fetchRemoteBytes(remoteBotEntry);
            if (!remoteBotBytes) return "failed";
            const remoteBotPortable = portableBotJson(remoteBotBytes, slug);
            const enrichedRemoteBot: SyncFileEntry = {
              ...remoteBotEntry,
              epoch: remoteBotPortable.epoch,
              originAt: remoteBotPortable.originAt,
              starter: remoteBotPortable.starter,
            };
            const localBotEntry = localMap.get(`${slug}/.bot/bot.json`);
            if (localBotEntry && isCollidingStarterBot(enrichedRemoteBot, localBotEntry)) {
              legacyStarterOverrideSlugs.add(slug);
              remoteStarterSlugs.add(slug);
            } else {
              // Verified established legacy bot whose owner text actually changed to empty: allow intentional clear.
              allowLegacyEmptyAgents = true;
            }
          }
        }
      }
      if (deferHidden && isBotJsonSyncPath(remote.path) && remoteMainEntry) {
        try {
          const parsed = JSON.parse(bytes.toString("utf8"));
          if (isPlainObject(parsed) && (parsed.hidden === true || parsed.creator === true)) {
            const slug = remote.path.split("/")[0];
            const localEntry = localMap.get(remote.path);
            let preStage2Bot: { shaWithoutPrimary: string; mtimeMs: number } | undefined;
            if (localEntry) {
              const localRaw = await readFile(resolveSyncTarget(botsRoot, vaultFile, remote.path)).catch(() => null);
              const shaWithoutPrimary = localRaw ? portableBotShaWithoutPrimary(localRaw, slug) : null;
              if (shaWithoutPrimary) preStage2Bot = { shaWithoutPrimary, mtimeMs: localEntry.mtimeMs };
            }
            deferredHiddenBots.push({
              remote,
              bytes,
              preferIncomingOnTieEpoch,
              preStage2Bot,
              ...(legacyInspection ? { incomingStarterOverride: legacyInspection.starter } : {}),
            });
            return "skipped";
          }
        } catch {}
      }
      const outcome = await applyFetched(remote, bytes, preferIncomingOnTieEpoch, undefined, legacyInspection?.starter, allowLegacyEmptyAgents);
      if (outcome === "skipped" && !peerSupportsPortableAgentsMd && isBotAgentsMdSyncPath(remote.path)) {
        const slug = remote.path.split("/")[0];
        const localRaw = await readFile(resolveSyncTarget(botsRoot, vaultFile, remote.path)).catch(() => null);
        if (localRaw) {
          const localAgentsSha = portableAgentsMd(localRaw).sha256;
          const incomingAgentsSha = portableAgentsMd(bytes).sha256;
          if (localAgentsSha === incomingAgentsSha) {
            recordPeerSyncedAgentsHash(slug, localRaw);
          } else if (peer.syncedAgentsHashes?.[slug] === incomingAgentsSha) {
            legacyBaseAgentsOverrideSlugs.add(slug);
          }
        }
      }
      if (outcome === "skipped" && legacyInspection && isBotJsonSyncPath(remote.path)) {
        const slug = remote.path.split("/")[0];
        const localEntry = localMap.get(remote.path);
        const enrichedRemote: SyncFileEntry = {
          ...remote,
          epoch: legacyInspection.portable.epoch,
          originAt: legacyInspection.portable.originAt,
          starter: legacyInspection.starter,
        };
        if (localEntry && isCollidingStarterBot(enrichedRemote, localEntry)) {
          legacyStarterOverrideSlugs.add(slug);
          remoteStarterSlugs.add(slug);
        } else if (localEntry) {
          const localRaw = await readFile(resolveSyncTarget(botsRoot, vaultFile, remote.path)).catch(() => null);
          if (localRaw) {
            const localPortable = portableBotJson(localRaw, slug);
            if (localPortable.sha256 === legacyInspection.portable.sha256) {
              recordPeerSyncedBotHash(slug, localRaw);
            } else if (
              !localPortable.explicitlyPlaced
              && !legacyInspection.portable.explicitlyPlaced
              && (localEntry.epoch ?? 0) === 0
              && (legacyInspection.portable.epoch ?? 0) === 0
            ) {
              const localSemSha = portableBotSemanticSha(localRaw, slug);
              const incomingSemSha = portableBotSemanticSha(bytes, slug);
              if (localSemSha && incomingSemSha && localSemSha !== incomingSemSha && peer.syncedBotHashes?.[slug] === incomingSemSha) {
                legacyBaseOverrideSlugs.add(slug);
              }
            }
          }
        }
      }
      return outcome;
    };

    const currentDiskMainSlug = async (): Promise<string | null> => {
      const raw = await readFile(resolveSyncTarget(botsRoot, vaultFile, ".botapp/main-bot.json")).catch(() => null);
      if (!raw) return null;
      const parsed = parseMainBotSelection(raw);
      return parsed.valid ? parsed.slug : null;
    };

    try {
      // For an upgraded node in an existing legacy pair (where `v0.1.62` hashes raw bytes including its own
      // managed block / local bindings so `remote.sha256 !== local.sha256`), bootstrap missing 3-way base hashes
      // once when timestamps are equal so the very first post-upgrade edit is protected from legacy rewrites.
      if (!peerSupportsPortableBotJson || !peerSupportsPortableAgentsMd) {
        for (const local of localList) {
          const remote = remoteMap.get(local.path);
          if (!remote) continue;
          if (!peerSupportsPortableBotJson && isBotJsonSyncPath(local.path)) {
            const slug = local.path.split("/")[0];
            if (
              !peer.syncedBotHashes?.[slug]
              && (local.epoch ?? 0) === (remote.epoch ?? 0)
              && Math.floor(remote.mtimeMs) === Math.floor(local.mtimeMs)
            ) {
              const [localRaw, remoteBytes] = await Promise.all([
                readFile(resolveSyncTarget(botsRoot, vaultFile, local.path)).catch(() => null),
                fetchRemoteBytes(remote),
              ]);
              if (localRaw && remoteBytes) {
                const localSem = portableBotSemanticSha(localRaw, slug);
                const remoteSem = portableBotSemanticSha(remoteBytes, slug);
                if (localSem && localSem === remoteSem) recordPeerSyncedBotHash(slug, localRaw);
              }
            }
          } else if (!peerSupportsPortableAgentsMd && isBotAgentsMdSyncPath(local.path)) {
            const slug = local.path.split("/")[0];
            if (!peer.syncedAgentsHashes?.[slug] && Math.floor(remote.mtimeMs) === Math.floor(local.mtimeMs)) {
              const [localRaw, remoteBytes] = await Promise.all([
                readFile(resolveSyncTarget(botsRoot, vaultFile, local.path)).catch(() => null),
                fetchRemoteBytes(remote),
              ]);
              if (localRaw && remoteBytes && portableAgentsMd(localRaw).sha256 === portableAgentsMd(remoteBytes).sha256) {
                recordPeerSyncedAgentsHash(slug, localRaw);
              }
            }
          }
        }
      }

      // Pre-fetch `.botapp/main-bot.json` into memory before Stage 1 writes any `bot.json`, so a transient 404
      // on selection transfer is detected before an empty receiver could persist a bogus fallback selection.
      // Note: `{ slug: null }` (epoch 0) and missing `main-bot.json` already yield to epoch-1 selections without
      // `preferIncomingOnTieEpoch`, so an in-flight pull never overwrites a concurrent explicit `choose()`.
      let prefetchedMainBytes: Buffer | null = null;
      let selectionTransferFailed = false;
      const preferRemoteMainInitially = Boolean(remoteMainEntry && preferRemote && isStarterMainSelection);
      if (remoteMainEntry && incomingWins(localMainEntry, remoteMainEntry, { preferIncomingOnTieEpoch: preferRemoteMainInitially })) {
        prefetchedMainBytes = await fetchRemoteBytes(remoteMainEntry);
        if (!prefetchedMainBytes) selectionTransferFailed = true;
      }

      // Stage 1: pull avatars, non-hidden bots, skills, memory, library, and other .botapp/* files.
      // If an empty receiver failed to fetch the peer's real `main-bot.json`, skip pulling `bot.json` files
      // in this cycle so a concurrent `list()` cannot invent and persist a stale fallback Main Bot selection.
      const skipBotsUntilSelection = wasEmptySelection && selectionTransferFailed;
      for (const remote of stage1Remote) {
        if (skipBotsUntilSelection && isBotJsonSyncPath(remote.path)) {
          withheldBotSlugs.add(remote.path.split("/")[0]);
          continue;
        }
        const preferIncomingOnTieEpoch = preferRemote && isBotJsonSyncPath(remote.path);
        const outcome = await pullAndApply(remote, preferIncomingOnTieEpoch, true);
        if (outcome === "failed" && isBotJsonSyncPath(remote.path)) {
          withheldBotSlugs.add(remote.path.split("/")[0]);
        }
      }

      // Stage 2: apply `.botapp/main-bot.json` ONLY when its target Bot actually exists on disk (never install a
      // selection whose target bot.json failed to arrive!), then apply deferred hidden bots only when the active
      // on-disk selection is not that bot.
      if (remoteMainEntry && !selectionTransferFailed) {
        const preferRemoteMain = preferRemoteMainInitially || (
          isStarterMainSelection && localMainSlug !== null && replacedStarterSlugs.has(localMainSlug)
        );
        if (!prefetchedMainBytes && incomingWins(localMainEntry, remoteMainEntry, { preferIncomingOnTieEpoch: preferRemoteMain })) {
          prefetchedMainBytes = await fetchRemoteBytes(remoteMainEntry);
          if (!prefetchedMainBytes) selectionTransferFailed = true;
        }
        if (prefetchedMainBytes) {
          const parsedTarget = parseMainBotSelection(prefetchedMainBytes);
          if (parsedTarget.valid && parsedTarget.slug !== null && remoteStarterSlugs.has(parsedTarget.slug)) {
            // Ignore a peer's selection that points at its colliding blank starter Bot.
          } else if (!parsedTarget.valid || (parsedTarget.slug !== null && (withheldBotSlugs.has(parsedTarget.slug) || !isPortableBotSlug(botsRoot, parsedTarget.slug)))) {
            selectionTransferFailed = true;
          } else {
            const outcome = await applyFetched(remoteMainEntry, prefetchedMainBytes, preferRemoteMain);
            if (outcome === "failed") selectionTransferFailed = true;
          }
        }
      }

      const activeMainSlug = await currentDiskMainSlug();
      for (const { remote, bytes, preferIncomingOnTieEpoch, preStage2Bot, incomingStarterOverride } of deferredHiddenBots) {
        const slug = remote.path.split("/")[0];
        if (selectionTransferFailed || activeMainSlug === slug) {
          withheldBotSlugs.add(slug);
          continue;
        }
        const outcome = await applyFetched(remote, bytes, preferIncomingOnTieEpoch, preStage2Bot, incomingStarterOverride);
        if (outcome === "failed") withheldBotSlugs.add(slug);
      }

      // Stage 3: pull `<slug>/AGENTS.md` now that `replacedStarterSlugs` includes both visible and hidden colliding bots.
      let failedStarterAgents = false;
      for (const remote of stage3Remote) {
        const agentsSlug = remote.path.split("/")[0];
        if (withheldBotSlugs.has(agentsSlug) || remoteStarterSlugs.has(agentsSlug)) continue;
        if (!peerSupportsPortableAgentsMd && pendingLegacyAgents.has(agentsSlug)) {
          const remoteAgentsBytes = await fetchRemoteBytes(remote);
          if (!remoteAgentsBytes) continue;
          if (isDefaultStarterInstructions(agentsSlug, portableAgentsMd(remoteAgentsBytes).bytes.toString("utf8"))) continue;
          // The user wrote custom standing instructions on the legacy peer: cancel starter AGENTS override.
          pendingLegacyAgents.delete(agentsSlug);
        }
        const preferIncomingOnTieEpoch = replacedStarterSlugs.has(agentsSlug);
        const outcome = await pullAndApply(remote, preferIncomingOnTieEpoch, false);
        if (outcome === "failed" && replacedStarterSlugs.has(agentsSlug)) failedStarterAgents = true;
      }

      // Bootstrapping from an older peer (e.g. 0.1.62) that does not sync `.botapp/main-bot.json`: adopt the
      // primary bot advertised by the primary's pulled `bot.json` flags when this node had no real selection,
      // only selected its starter bot, or its selected bot was explicitly marked `primary: false` by the peer.
      let localMainMarkedNonPrimary = false;
      if (preferRemote && !remoteMainEntry && pulledLegacyPrimarySlug && localMainSlug && localMainSlug !== pulledLegacyPrimarySlug) {
        const raw = await readFile(resolveSyncTarget(botsRoot, vaultFile, `${localMainSlug}/.bot/bot.json`)).catch(() => null);
        if (raw) {
          try {
            const parsed = JSON.parse(raw.toString("utf8"));
            if (isPlainObject(parsed) && parsed.primary === false) localMainMarkedNonPrimary = true;
          } catch {}
        }
      }
      if (
        preferRemote
        && !remoteMainEntry
        && pulledLegacyPrimarySlug
        && (wasEmptySelection || localMainMarkedNonPrimary || isStarterMainSelection)
      ) {
        const synthesized = Buffer.from(JSON.stringify({ slug: pulledLegacyPrimarySlug }, null, 2) + "\n");
        const wrote = await applyIncomingFileLocked(
          ".botapp/main-bot.json",
          synthesized,
          pulledLegacyPrimaryMtimeMs ?? 1,
          1,
          { preferIncomingOnTieEpoch: true, expectedLocalMain: initialMainSnapshot },
        ).catch(() => false);
        if (wrote) {
          appliedPaths.push(".botapp/main-bot.json");
          appliedSet.add(".botapp/main-bot.json");
        }
      }

      // Push files where local wins.
      const failedPushedBotSlugs = new Set<string>();
      let failedMainBotPush = false;
      for (const local of sortedLocal) {
        if (appliedSet.has(local.path)) continue;
        // Legacy peers (e.g. 0.1.62) do not support `.botapp/main-bot.json` and always reject it with 403;
        // skip pushing it so `failedMainBotPush` never suppresses later hidden/creator `bot.json` pushes.
        if (local.path === ".botapp/main-bot.json" && !peerSupportsPortableBotJson) continue;
        if (local.path === ".botapp/main-bot.json" && localMainSlug !== null && failedPushedBotSlugs.has(localMainSlug)) {
          failedMainBotPush = true;
          continue;
        }
        // Defer pushing a `hidden: true` Bot if `.botapp/main-bot.json` failed to push in this pass so the
        // receiver cannot hide its still-selected Main Bot and let `reconcile()` unhide it with a fresh mtime.
        if (failedMainBotPush && hiddenBotPaths.has(local.path)) continue;
        const remote = remoteMap.get(local.path);
        const botSlug = isBotJsonSyncPath(local.path) || isBotAgentsMdSyncPath(local.path) ? local.path.split("/")[0] : null;
        const isLegacyBotMerge = Boolean(remote && !peerSupportsPortableBotJson && isBotJsonSyncPath(local.path));
        const isLegacyAgentsMerge = Boolean(remote && !peerSupportsPortableAgentsMd && isBotAgentsMdSyncPath(local.path));
        let isPendingLegacyAgents = Boolean(botSlug !== null && isLegacyAgentsMerge && pendingLegacyAgents.has(botSlug));
        let isLegacyStarterOverride = Boolean(
          botSlug !== null
          && (legacyStarterOverrideSlugs.has(botSlug) || isPendingLegacyAgents)
          && (isLegacyBotMerge || isLegacyAgentsMerge),
        );
        const isLegacyBaseOverride = Boolean(
          botSlug !== null
          && ((isLegacyBotMerge && legacyBaseOverrideSlugs.has(botSlug)) || (isLegacyAgentsMerge && legacyBaseAgentsOverrideSlugs.has(botSlug))),
        );
        let forceLegacyOverride = isLegacyStarterOverride || isLegacyBaseOverride;
        if (remote) {
          if (botSlug !== null && withheldBotSlugs.has(botSlug)) continue;
          if (isBotAgentsMdSyncPath(local.path) && botSlug !== null && replacedStarterSlugs.has(botSlug)) continue;
          if (local.path === ".botapp/main-bot.json" && selectionTransferFailed) {
            failedMainBotPush = true;
            continue;
          }
          if (preferRemote && local.path === ".botapp/main-bot.json" && (local.epoch ?? 0) <= (remote.epoch ?? 0)) {
            if (wasEmptySelection || isStarterMainSelection) {
              continue;
            }
          }
          if (preferRemote && isBotJsonSyncPath(local.path) && (local.epoch ?? 0) <= (remote.epoch ?? 0)) {
            if (isCollidingStarterBot(local, remote)) continue;
          }
          if (!forceLegacyOverride && !incomingWins(remote, local)) continue;
        }
        const readForLegacyNewBot = !remote && !peerSupportsPortableBotJson && isBotJsonSyncPath(local.path);
        const data = await readSyncFile(
          local.path,
          readForLegacyNewBot ? { clientCapabilities: { portableBotJson: false, portableAgentsMd: peerSupportsPortableAgentsMd } } : undefined,
        );
        if (!data || (!readForLegacyNewBot && !(botSlug !== null && preservedLocalProfileSlugs.has(botSlug)) && data.sha256 !== local.sha256)) {
          if (isBotJsonSyncPath(local.path)) failedPushedBotSlugs.add(local.path.split("/")[0]);
          if (local.path === ".botapp/main-bot.json") failedMainBotPush = true;
          continue;
        }
        // Re-check against the fresh on-disk mtime in case Stage 1/2 backdated an orphaned starter file.
        if (remote && !forceLegacyOverride && !incomingWins(remote, { ...local, mtimeMs: data.mtimeMs })) continue;

        let bytesToSend = data.bytes;
        let putMtimeMs = readForLegacyNewBot ? local.mtimeMs : data.mtimeMs;
        let adoptMergedLegacyLocally = false;
        let expectedLocalBindingForAdopt: { projectId: unknown; mainThreadId: unknown } | null = null;
        if (remote && (isLegacyBotMerge || isLegacyAgentsMerge)) {
          // Legacy peers (e.g. 0.1.62) overwrite incoming files raw without merging local bindings, in-flight
          // provisioning reservations, or AGENTS.md managed blocks. Always perform a fresh GET right before PUT
          // (verifying sha256 === remote.sha256) and merge our portable fields / owner text into it on the sender side.
          const legacyRaw = await fetchRemoteBytes(remote, { bypassCache: true });
          if (!legacyRaw) {
            if (isBotJsonSyncPath(local.path)) failedPushedBotSlugs.add(local.path.split("/")[0]);
            continue;
          }
          if (isPendingLegacyAgents && botSlug !== null && !isDefaultStarterInstructions(botSlug, portableAgentsMd(legacyRaw).bytes.toString("utf8"))) {
            pendingLegacyAgents.delete(botSlug);
            isPendingLegacyAgents = false;
            isLegacyStarterOverride = legacyStarterOverrideSlugs.has(botSlug);
            forceLegacyOverride = isLegacyStarterOverride || isLegacyBaseOverride;
            if (!forceLegacyOverride && !incomingWins(remote, { ...local, mtimeMs: data.mtimeMs })) continue;
          }
          if (isLegacyBotMerge && botSlug !== null && !legacyStarterOverrideSlugs.has(botSlug)) {
            const legacyInspection = await inferLegacyRemoteStarter(botSlug, legacyRaw);
            if (legacyInspection) {
              const enrichedRemote: SyncFileEntry = {
                ...remote,
                epoch: legacyInspection.portable.epoch,
                originAt: legacyInspection.portable.originAt,
                starter: legacyInspection.starter,
              };
              if (isCollidingStarterBot(enrichedRemote, local)) {
                legacyStarterOverrideSlugs.add(botSlug);
                isLegacyStarterOverride = true;
                forceLegacyOverride = true;
              }
            }
          }
          // Persist pending legacy starter AGENTS override BEFORE pushing the replacement bot.json so a 503
          // on the following AGENTS.md PUT still finishes replacing the blank starter AGENTS.md on retry.
          if (
            isLegacyBotMerge
            && botSlug !== null
            && legacyStarterOverrideSlugs.has(botSlug)
            && remoteMap.has(`${botSlug}/AGENTS.md`)
            && localMap.has(`${botSlug}/AGENTS.md`)
            && !pendingLegacyAgents.has(botSlug)
          ) {
            pendingLegacyAgents.add(botSlug);
            peer.pendingLegacyAgentsSlugs = [...pendingLegacyAgents];
            await saveConfig(cfg).catch(() => {});
          }
          if (isLegacyBotMerge) {
            const selfEnvId = await resolveSelfEnvironmentId();
            let parsedLegacy: Record<string, unknown> | null = null;
            let parsedLocal: Record<string, unknown> | null = null;
            try {
              const parsed = JSON.parse(legacyRaw.toString("utf8"));
              if (isPlainObject(parsed)) parsedLegacy = parsed;
            } catch {}
            try {
              const parsed = JSON.parse(data.bytes.toString("utf8"));
              if (isPlainObject(parsed)) parsedLocal = parsed;
            } catch {}
            // Because v0.1.62 floors file mtimes to integer milliseconds and lacks PUT compare-and-swap,
            // defer same-epoch profile pushes while v0.1.62 holds an active/pending provisioning state on a
            // bot it can provision — EXCEPT when no active reservation is held and our change updates `model`
            // or `instructions` (which may unblock a bot stuck failing provisioning on an unavailable model).
            if (parsedLegacy && (local.epoch ?? 0) === (remote.epoch ?? 0)) {
              const legacyCanProvision = !hasExplicitPlacement(parsedLegacy) || parsedLegacy.activeEnvironmentId !== selfEnvId;
              const hasActiveReservation = Boolean(parsedLegacy.provisioningMain || parsedLegacy.provisioningBrief);
              const hasPendingLaunchOrBrief = !isLegacyStarterOverride && (
                !parsedLegacy.mainThreadId
                || (typeof parsedLegacy.brief === "string" && parsedLegacy.brief.trim().length > 0)
                || (typeof parsedLegacy.pendingBrief === "string" && parsedLegacy.pendingBrief.trim().length > 0)
              );
              const unblocksLegacyProvisioning = Boolean(
                parsedLocal && (
                  JSON.stringify(canonicalizeJson(parsedLocal.model ?? null)) !== JSON.stringify(canonicalizeJson(parsedLegacy.model ?? null))
                  || JSON.stringify(canonicalizeJson(parsedLocal.instructions ?? null)) !== JSON.stringify(canonicalizeJson(parsedLegacy.instructions ?? null))
                ),
              );
              // Sender-side merge preserves any existing `provisioningMain`/`provisioningBrief` on `parsedLegacy`,
              // so a corrective `model`/`instructions` change can still push immediately to unblock a stuck launch.
              // For other edits on an unprovisioned legacy bot with no active reservation, defer for one sync pass
              // keyed by `remote.sha256` (avoiding same-ms reservation races while still delivering edits on retry
              // if the legacy peer is stuck and cannot finish provisioning).
              if (legacyCanProvision && !unblocksLegacyProvisioning) {
                if (hasActiveReservation) {
                  continue;
                }
                if (hasPendingLaunchOrBrief && botSlug !== null) {
                  if (peer.deferredLegacyUnprovisioned?.[botSlug] !== remote.sha256) {
                    peer.deferredLegacyUnprovisioned = { ...(peer.deferredLegacyUnprovisioned ?? {}), [botSlug]: remote.sha256 };
                    continue;
                  }
                  delete peer.deferredLegacyUnprovisioned[botSlug];
                  if (Object.keys(peer.deferredLegacyUnprovisioned).length === 0) delete peer.deferredLegacyUnprovisioned;
                }
              }
              if (botSlug !== null && peer.deferredLegacyUnprovisioned?.[botSlug]) {
                delete peer.deferredLegacyUnprovisioned[botSlug];
                if (Object.keys(peer.deferredLegacyUnprovisioned).length === 0) delete peer.deferredLegacyUnprovisioned;
              }
            }
            // If the legacy peer owns this placement at the same epoch, preserve the legacy host's live
            // `projectId`/`mainThreadId`/`placements[host]` so a replica's rename never rolls back its thread.
            // - When `peer.id` is a concrete environmentId, trust it directly (`recipientEnvId = peer.id`) and
            //   adopt any preserved live host binding back onto this replica.
            // - When `peer.id` is unknown (`"local"`, origin, or hostname-only), URL hostnames cannot reliably
            //   distinguish two addresses for the same machine (`127.0.0.1` vs `localhost`, Tailscale DNS vs IP)
            //   nor two instances sharing a hostname on different ports. Preserve the legacy peer's existing
            //   bindings in the PUT (protecting a legacy host) without adopting them locally (protecting a
            //   third host's live bindings on this node).
            const hasConcretePeerId = isConcreteEnvironmentId(peer.id, peer.url);
            let recipientEnvId: string | null = hasConcretePeerId ? peer.id : null;
            let allowAdoptLegacyBinding = hasConcretePeerId;
            if (!hasConcretePeerId && parsedLegacy && hasExplicitPlacement(parsedLegacy)) {
              const activeEnv = String(parsedLegacy.activeEnvironmentId);
              if (activeEnv !== selfEnvId) {
                recipientEnvId = activeEnv;
                allowAdoptLegacyBinding = false;
              }
            }
            const mergedLegacy = mergeIncomingBotJsonDetailed(legacyRaw, data.bytes, { selfEnvironmentId: recipientEnvId });
            bytesToSend = mergedLegacy.bytes;
            adoptMergedLegacyLocally = allowAdoptLegacyBinding && mergedLegacy.preservedActiveHostBinding;
            if (adoptMergedLegacyLocally && parsedLocal) {
              expectedLocalBindingForAdopt = { projectId: parsedLocal.projectId, mainThreadId: parsedLocal.mainThreadId };
            }
          } else {
            bytesToSend = mergeIncomingAgentsMd(legacyRaw, data.bytes);
          }
          if (createHash("sha256").update(bytesToSend).digest("hex") === remote.sha256) {
            if (isLegacyBotMerge && botSlug !== null) {
              if (adoptMergedLegacyLocally && expectedLocalBindingForAdopt) {
                const localAdopted = await adoptPeerActiveHostBinding(local.path, bytesToSend, local.epoch ?? 0, expectedLocalBindingForAdopt);
                if (localAdopted) appliedPaths.push(local.path);
              }
              recordPeerSyncedBotHash(botSlug, bytesToSend);
            }
            if (isLegacyAgentsMerge && botSlug !== null) {
              recordPeerSyncedAgentsHash(botSlug, data.bytes);
              pendingLegacyAgents.delete(botSlug);
            }
            continue;
          }
          // On same-epoch sender-merged PUTs to legacy peers, send the smallest IEEE-754 step strictly above
          // `remote.mtimeMs` (~244ns) so any newer millisecond write on the legacy peer rejects the stale PUT.
          putMtimeMs = (local.epoch ?? 0) > (remote.epoch ?? 0)
            ? data.mtimeMs
            : nextAfterMtimeMs(remote.mtimeMs);
        }
        const res = await request("/api/cluster/file", {
          method: "PUT",
          redirect: "error",
          signal: AbortSignal.timeout(20_000),
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({
            path: local.path,
            mtimeMs: putMtimeMs,
            epoch: local.epoch,
            ...(local.starter !== undefined ? { starter: local.starter } : {}),
            ...(localSyncEnvId ? { senderEnvironmentId: localSyncEnvId } : {}),
            contentBase64: bytesToSend.toString("base64"),
          }),
        });
        if (res.ok) {
          const putBody = await res.json().catch(() => null) as { applied?: boolean } | null;
          if (putBody && putBody.applied === false) {
            if (isBotJsonSyncPath(local.path)) failedPushedBotSlugs.add(local.path.split("/")[0]);
            if (local.path === ".botapp/main-bot.json") failedMainBotPush = true;
          } else {
            pushed++;
            if (isBotJsonSyncPath(local.path) && botSlug !== null) {
              if (adoptMergedLegacyLocally && expectedLocalBindingForAdopt) {
                // Patch ONLY the active host's live binding fields onto the current on-disk bot.json inside the
                // lock, and ONLY if local bindings have not already been advanced by a newer sync while PUT was in flight.
                const localAdopted = await adoptPeerActiveHostBinding(local.path, bytesToSend, local.epoch ?? 0, expectedLocalBindingForAdopt);
                if (localAdopted) appliedPaths.push(local.path);
              }
              recordPeerSyncedBotHash(botSlug, adoptMergedLegacyLocally ? bytesToSend : data.bytes);
            }
            if (isBotAgentsMdSyncPath(local.path) && botSlug !== null) {
              recordPeerSyncedAgentsHash(botSlug, data.bytes);
            }
            if (isLegacyAgentsMerge && botSlug !== null) pendingLegacyAgents.delete(botSlug);
            if (!adoptMergedLegacyLocally && (forceLegacyOverride || isLegacyBotMerge || isLegacyAgentsMerge) && putMtimeMs > data.mtimeMs) {
              await alignLocalFileMtimeMs(local.path, data.sha256, Math.floor(putMtimeMs) + 1);
            }
          }
        } else if (local.path === ".botapp/main-bot.json") {
          failedMainBotPush = true;
        } else if (isBotJsonSyncPath(local.path)) {
          failedPushedBotSlugs.add(local.path.split("/")[0]);
        }
      }

      for (const slug of [...pendingLegacyAgents]) {
        if (!localMap.has(`${slug}/AGENTS.md`) || !remoteMap.has(`${slug}/AGENTS.md`)) {
          pendingLegacyAgents.delete(slug);
        }
      }
      if (pendingLegacyAgents.size > 0) peer.pendingLegacyAgentsSlugs = [...pendingLegacyAgents];
      else delete peer.pendingLegacyAgentsSlugs;

      peer.lastSyncedAt = new Date(now()).toISOString();
      peer.lastError = null;
      peer.lastDiagnostic = null;
      // Clear pendingBootstrap only once critical bot/selection/starter-instruction bootstrap completed cleanly.
      if (peer.pendingStarterMain && (!selectionTransferFailed && (appliedSet.has(".botapp/main-bot.json") || !matchesPendingStarterMain))) {
        delete peer.pendingStarterMain;
      }
      if (peer.pendingBootstrap && !selectionTransferFailed && withheldBotSlugs.size === 0 && !failedStarterAgents) {
        delete peer.pendingBootstrap;
        delete peer.pendingStarterMain;
        delete peer.pendingStarterAgents;
      }
      await saveConfig(cfg);
      return { pulled, pushed };
    } catch (error) {
      syncError = error;
      throw error;
    } finally {
      // Always notify for committed pull writes, even if a later transfer or config save threw.
      if (appliedPaths.length) {
        try { await onApplied?.(appliedPaths); }
        catch (appliedError) {
          if (!syncError) throw appliedError;
          console.error("cluster sync onApplied", (appliedError as Error).message);
        }
      }
    }
  }

  /** Sync with every registered peer node (best-effort; unreachable peers record lastError and move on). */
  async function syncAll(): Promise<Array<{ peer: string; pulled: number; pushed: number; error?: string; diagnostic?: PeerDiagnostic }>> {
    const cfg = await loadConfig();
    const results: Array<{ peer: string; pulled: number; pushed: number; error?: string; diagnostic?: PeerDiagnostic }> = [];
    for (const peer of cfg.peers) {
      try {
        const res = await syncWithPeer(peer);
        results.push({ peer: peer.url, ...res });
      } catch (error) {
        if (error instanceof PeerRequestError) {
          peer.lastError = error.message;
          peer.lastDiagnostic = error.diagnostic;
          await saveConfig(cfg).catch(() => {});
          results.push({ peer: peer.url, pulled: 0, pushed: 0, error: peer.lastError, diagnostic: error.diagnostic });
          continue;
        }
        const rawMessage = error instanceof Error ? error.message : String(error);
        if (/^fetch failed$/i.test(rawMessage.trim())) {
          const formatted = formatPeerError(error, { url: peer.url, purpose: "node-sync" });
          peer.lastError = formatted.message;
          peer.lastDiagnostic = formatted.diagnostic;
          await saveConfig(cfg).catch(() => {});
          results.push({ peer: peer.url, pulled: 0, pushed: 0, error: peer.lastError, diagnostic: formatted.diagnostic });
          continue;
        }
        peer.lastError = redactSensitiveText(rawMessage);
        peer.lastDiagnostic = null;
        await saveConfig(cfg).catch(() => {});
        results.push({ peer: peer.url, pulled: 0, pushed: 0, error: peer.lastError });
      }
    }
    return results;
  }

  // Batch local writes, including changes made while a peer sync is in flight.
  let syncTimer: NodeJS.Timeout | undefined;
  let syncingChanges = false;
  let changesPending = false;
  function scheduleSync() {
    changesPending = true;
    if (syncTimer || syncingChanges) return;
    syncTimer = setTimeout(async () => {
      syncTimer = undefined;
      changesPending = false;
      syncingChanges = true;
      try { await syncAll(); }
      catch (error) { console.error("cluster sync", (error as Error).message); }
      finally {
        syncingChanges = false;
        if (changesPending) scheduleSync();
      }
    }, 2_000).unref();
  }

  async function status() {
    const cfg = await loadConfig();
    return {
      clusterId: cfg.clusterId,
      peers: cfg.peers,
      activeJoinCode: ticket && now() < ticket.expiresAt ? { expiresAt: new Date(ticket.expiresAt).toISOString() } : null,
    };
  }

  async function removePeer(urlOrId: string) {
    const cfg = await loadConfig();
    cfg.peers = cfg.peers.filter((p) => p.id !== urlOrId && p.url !== urlOrId);
    await saveConfig(cfg);
    return { peers: cfg.peers };
  }

  return {
    status,
    verifyBearer,
    createJoinCode,
    redeemJoinCode,
    joinPeer,
    manifest,
    readSyncFile,
    applyIncomingFile,
    syncWithPeer,
    syncAll,
    scheduleSync,
    removePeer,
    selfEnvironmentId: () => resolveSelfEnvironmentId(),
    stat: (rel: string) => stat(resolveSyncTarget(botsRoot, vaultFile, rel)),
  };
}

export type NodeSync = ReturnType<typeof createNodeSync>;
