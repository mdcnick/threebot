// Machine-abstracted Bot placement, portable context snapshots, unplanned failover ("NAS is down
// -> continue on Air M5"), and epoch-based reconciliation when the home machine returns.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Bot, BotPatch } from "./main-bot.mts";
import type { Machine } from "./machines.mts";
import type { T3ThreadProjection } from "./t3-adapter.mts";

export type BotPlacementRole = "active" | "standby" | "moved_away" | "superseded";
export type BotPlacement = {
  environmentId: string;
  projectId: string;
  mainThreadId: string;
  role: BotPlacementRole;
  updatedAt: string;
};
export type BotPolicy = "pinned" | "portable";

export const CONTEXT_SNAPSHOT_FILE = path.join(".bot", "last-context.md");
const MAX_SNAPSHOT_CHARS = 16_000;
const MAX_ITEM_CHARS = 1_600;
const MAX_TURNS = 24;

/** Resolve where a Bot is currently active, preserving backwards compatibility with legacy `bot.json`. */
export function activeEnvironmentOf(bot: Pick<Bot, "environmentId" | "activeEnvironmentId" | "homeEnvironmentId">, localId?: string | null): string {
  const raw = typeof bot.activeEnvironmentId === "string" && bot.activeEnvironmentId
    ? bot.activeEnvironmentId
    : typeof bot.environmentId === "string" && bot.environmentId
      ? bot.environmentId
      : "local";
  return localId && raw === "local" ? localId : raw;
}

/** Pick the best online machine to fail over a portable Bot to when its active machine is unreachable. */
export function pickFailoverTarget(bot: Bot, machines: Machine[], localId?: string | null): Machine | null {
  if (bot.adopted || bot.policy === "pinned") return null;
  const activeEnv = activeEnvironmentOf(bot, localId);
  const eligible = machines.filter((m) =>
    m.status === "online"
    && (m.route === "local" || m.route === "direct")
    && m.environmentId !== activeEnv
    && !(activeEnv === "local" && m.local),
  );
  if (!eligible.length) return null;
  const preferred = Array.isArray(bot.fallbackOrder) ? (bot.fallbackOrder as string[]) : [];
  for (const id of preferred) {
    const match = eligible.find((m) => m.environmentId === id || (id === "local" && m.local));
    if (match) return match;
  }
  // Prefer always-on servers, then local machine, then any online direct peer.
  return eligible.find((m) => m.alwaysOn && !m.local) ?? eligible.find((m) => m.local) ?? eligible[0];
}

/** Record a planned move (T3 native `ThreadHandoff`) into `bot.json` placement state. */
export function recordMovePlacement(bot: Bot, move: {
  sourceEnvironmentId: string;
  targetEnvironmentId: string;
  targetProjectId: string;
  targetThreadId: string;
  at: string;
}): BotPatch {
  const existing = ((bot.placements && typeof bot.placements === "object" ? bot.placements : {}) as Record<string, BotPlacement>);
  const nextPlacements: Record<string, BotPlacement> = { ...existing };
  if (bot.projectId && bot.mainThreadId) {
    nextPlacements[move.sourceEnvironmentId] = {
      environmentId: move.sourceEnvironmentId,
      projectId: bot.projectId,
      mainThreadId: bot.mainThreadId,
      role: "moved_away",
      updatedAt: move.at,
    };
  }
  nextPlacements[move.targetEnvironmentId] = {
    environmentId: move.targetEnvironmentId,
    projectId: move.targetProjectId,
    mainThreadId: move.targetThreadId,
    role: "active",
    updatedAt: move.at,
  };
  const epoch = (typeof bot.placementEpoch === "number" ? bot.placementEpoch : 0) + 1;
  return {
    homeEnvironmentId: typeof bot.homeEnvironmentId === "string" ? bot.homeEnvironmentId : move.sourceEnvironmentId,
    activeEnvironmentId: move.targetEnvironmentId,
    projectId: move.targetProjectId,
    mainThreadId: move.targetThreadId,
    placementEpoch: epoch,
    placements: nextPlacements,
    updatedAt: move.at,
  };
}

/** Record an unplanned failover (original host offline) with a bumped epoch for later reconciliation. */
export function recordFailoverPlacement(bot: Bot, failover: {
  previousEnvironmentId: string;
  targetEnvironmentId: string;
  targetProjectId: string;
  targetThreadId: string;
  at: string;
}): BotPatch {
  const existing = ((bot.placements && typeof bot.placements === "object" ? bot.placements : {}) as Record<string, BotPlacement>);
  const nextPlacements: Record<string, BotPlacement> = { ...existing };
  if (bot.projectId && bot.mainThreadId) {
    nextPlacements[failover.previousEnvironmentId] = {
      environmentId: failover.previousEnvironmentId,
      projectId: bot.projectId,
      mainThreadId: bot.mainThreadId,
      role: "superseded",
      updatedAt: failover.at,
    };
  }
  nextPlacements[failover.targetEnvironmentId] = {
    environmentId: failover.targetEnvironmentId,
    projectId: failover.targetProjectId,
    mainThreadId: failover.targetThreadId,
    role: "active",
    updatedAt: failover.at,
  };
  const epoch = (typeof bot.placementEpoch === "number" ? bot.placementEpoch : 0) + 1;
  return {
    policy: bot.policy ?? "portable",
    homeEnvironmentId: typeof bot.homeEnvironmentId === "string" ? bot.homeEnvironmentId : failover.previousEnvironmentId,
    activeEnvironmentId: failover.targetEnvironmentId,
    projectId: failover.targetProjectId,
    mainThreadId: failover.targetThreadId,
    placementEpoch: epoch,
    placements: nextPlacements,
    updatedAt: failover.at,
  };
}

/**
 * Build a compact, portable conversation snapshot from a T3 thread projection (same budgeted
 * approach as T3's `portable-handoffs.md`) so any replica node can wake this Bot if its home dies.
 */
export function buildContextSnapshot(botName: string, projection: T3ThreadProjection | null | undefined, at = new Date().toISOString()): string {
  const rawItems = Array.isArray(projection?.turnItems) ? projection.turnItems : [];
  const rawMessages = Array.isArray(projection?.messages) ? projection.messages : [];
  type Entry = { role: "user" | "assistant"; text: string; at?: string };
  const entries: Entry[] = [];

  for (const item of rawItems as Array<Record<string, unknown>>) {
    const type = item?.type;
    if (type !== "user_message" && type !== "assistant_message") continue;
    const text = String(item.text ?? item.content ?? "").trim();
    if (!text) continue;
    entries.push({
      role: type === "user_message" ? "user" : "assistant",
      text: text.length > MAX_ITEM_CHARS ? text.slice(0, MAX_ITEM_CHARS - 1) + "…" : text,
      at: typeof item.updatedAt === "string" ? item.updatedAt : typeof item.startedAt === "string" ? item.startedAt : undefined,
    });
  }
  if (!entries.length) {
    for (const msg of rawMessages as Array<Record<string, unknown>>) {
      const role = msg?.role;
      if (role !== "user" && role !== "assistant") continue;
      const text = String(msg.text ?? "").trim();
      if (!text) continue;
      entries.push({
        role,
        text: text.length > MAX_ITEM_CHARS ? text.slice(0, MAX_ITEM_CHARS - 1) + "…" : text,
        at: typeof msg.createdAt === "string" ? msg.createdAt : undefined,
      });
    }
  }

  const tail = entries.slice(-MAX_TURNS);
  const header = [
    `# Portable conversation snapshot — ${botName}`,
    `Updated: ${at}`,
    `Messages included: ${tail.length} of ${entries.length}`,
    "",
  ].join("\n");

  const blocks: string[] = [];
  let budget = MAX_SNAPSHOT_CHARS - header.length;
  for (let i = tail.length - 1; i >= 0; i--) {
    const entry = tail[i];
    const label = entry.role === "user" ? "User" : botName;
    const block = `### ${label}${entry.at ? ` (${entry.at})` : ""}\n${entry.text}\n`;
    if (block.length > budget) break;
    budget -= block.length + 1;
    blocks.unshift(block);
  }
  return header + blocks.join("\n");
}

export async function writeContextSnapshot(botDir: string, content: string): Promise<string> {
  const file = path.join(botDir, CONTEXT_SNAPSHOT_FILE);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, "utf8");
  return file;
}

export async function readContextSnapshot(botDir: string): Promise<string | null> {
  try { return await readFile(path.join(botDir, CONTEXT_SNAPSHOT_FILE), "utf8"); }
  catch { return null; }
}

/** Build the portable continuation prompt used to wake a Bot on a failover machine. */
export function buildFailoverPrompt(bot: Bot, previousLabel: string, snapshot: string | null, userMessage?: string): string {
  const parts = [
    `[Threebot Failover] Your previous host (${previousLabel}) is currently offline, so you are continuing this conversation here.`,
    `Your workspace files, AGENTS.md, standing instructions, and memory/MEMORY.md are synced locally.`,
  ];
  if (snapshot) {
    parts.push("", "Recent conversation context from before the host went offline:", "---", snapshot.trim(), "---");
  }
  if (userMessage?.trim()) {
    parts.push("", "New message from the user:", userMessage.trim());
  } else {
    parts.push("", "Briefly acknowledge that you're back online on this machine and ready to continue.");
  }
  return parts.join("\n");
}

/**
 * Unplanned failover: ensures a project exists on the target online T3 environment, launches a
 * fresh thread seeded with the Bot's portable context snapshot, and bumps `placementEpoch`.
 */
export async function executeBotFailover({
  bot,
  targetEnvironmentId,
  previousLabel,
  targetWorkspaceRoot,
  modelSelection,
  runtimeMode = "full-access",
  userMessage,
  dispatchOnTarget,
  findOrCreateProject,
  saveBot,
  now = () => new Date().toISOString(),
  localId,
}: {
  bot: Bot;
  targetEnvironmentId: string;
  previousLabel: string;
  targetWorkspaceRoot: string;
  modelSelection: unknown;
  runtimeMode?: string;
  userMessage?: string;
  dispatchOnTarget: (command: object) => Promise<unknown>;
  findOrCreateProject: (workspaceRoot: string, title: string) => Promise<string>;
  saveBot: (slug: string, patch: BotPatch) => Promise<Bot>;
  now?: () => string;
  localId?: string | null;
}): Promise<{ bot: Bot; threadId: string; projectId: string }> {
  const previousEnv = activeEnvironmentOf(bot, localId);
  const snapshot = await readContextSnapshot(bot.workspaceRoot);
  const projectId = await findOrCreateProject(targetWorkspaceRoot, bot.name);
  const threadId = randomUUID();

  await dispatchOnTarget({
    type: "thread.launch",
    projectId,
    threadId,
    title: bot.name,
    modelSelection,
    runtimeMode,
    interactionMode: "default",
    workspaceStrategy: { type: "root" },
  });

  const prompt = buildFailoverPrompt(bot, previousLabel, snapshot, userMessage);
  await dispatchOnTarget({
    type: "message.dispatch",
    threadId,
    messageId: randomUUID(),
    text: prompt,
    attachments: [],
    createdBy: userMessage ? "user" : "agent",
    creationSource: "server",
    dispatchMode: { type: "queue_after_active" },
  });

  const patch = recordFailoverPlacement(bot, {
    previousEnvironmentId: previousEnv,
    targetEnvironmentId,
    targetProjectId: projectId,
    targetThreadId: threadId,
    at: now(),
  });
  const updated = await saveBot(bot.slug, patch);
  return { bot: updated, threadId, projectId };
}
