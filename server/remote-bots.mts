// Bots hosted on another machine: listing the T3 projects on every directly paired machine that could become
// Bots, creating a Bot's project and main thread on a chosen machine, and adopting a project that lives there.
// Everything talks to the machine's own T3 Code through the environment pool; nothing here touches local files,
// so the gateway decides where the Bot's record lives and wires these in.
import { randomUUID } from "node:crypto";
import type { T3Adapter } from "./t3-adapter.mts";
import type { Machine } from "./machines.mts";
import type { BotPatch } from "./main-bot.mts";
import type { BotPlacement, BotPolicy } from "./bot-placement.mts";
import { hasProviderReport, parseModelSelection, resolveTargetModel, sameTargetModel, type ModelSelection } from "./target-model.mts";
import type { T3ProviderSummary } from "./t3-setup.mts";

/** The part of the environment pool this needs (EnvironmentPool satisfies it). */
export type RemotePool = {
  adapter: (environmentId: string) => Pick<T3Adapter, "getShellSnapshot">;
  call: <T = unknown>(environmentId: string | null | undefined, tag: string, payload?: object, timeoutMs?: number) => Promise<T>;
  http?: <T = unknown>(environmentId: string | null | undefined, route: string, init?: RequestInit) => Promise<T>;
};

/** A thread a Bot made from a project could keep as its main conversation. */
export type AdoptableThread = { id: string; title: string; updatedAt: string | null };

/** One project that could become a Bot, as `/api/adoptable-projects` lists it. */
export type AdoptableProject = {
  id: string; title: string; workspaceRoot: string;
  /** "local", or the remote machine's T3 environmentId. */
  environmentId: string;
  /** The machine's name, for remote projects. */
  machineLabel?: string;
  archived: boolean; exists: boolean; git: boolean;
  /** Remote projects only: the threads it could keep (the app has no live view of another machine's threads). */
  threads?: AdoptableThread[];
};

/** A project some Bot already uses, on some machine. */
export type TakenProject = { environmentId: string; projectId: string };

type ShellProject = { id?: string; title?: string; workspaceRoot?: string; deletedAt?: string | null; archivedAt?: string | null; [key: string]: unknown };
type ShellThread = {
  id?: string; projectId?: string | null; title?: string | null; archivedAt?: string | null; deletedAt?: string | null; worktreePath?: string | null;
  updatedAt?: string | null; latestUserMessageAt?: string | null; lineage?: { parentThreadId?: string | null; sideChat?: unknown } | null;
};

const ID = /^[\w:.-]{1,256}$/;
const LIST_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 30_000;

const failure = (message: string, status = 409) => Object.assign(new Error(message), { status });

/** Read the target T3's provider report without assuming an old T3 (or minimal mock) lists providers. */
async function targetProviders(pool: RemotePool, environmentId: string): Promise<readonly T3ProviderSummary[] | undefined> {
  const cfg = await pool.call<{ providers?: T3ProviderSummary[] } | null>(environmentId, "server.getConfig", {}, LIST_TIMEOUT_MS);
  return hasProviderReport(cfg) ? cfg?.providers : undefined;
}
const strip = (p: string) => p.replace(/\/+$/, "");
const isLocal = (environmentId: string | null | undefined) => !environmentId || environmentId === "local";

/** The machines that can host a Bot: online, and reached directly (a bearer session there), not this one. */
export function remoteHosts(machines: Machine[]): Machine[] {
  return machines.filter((machine) => !machine.local && machine.route === "direct" && machine.status === "online");
}

/** The machine a Bot will be hosted on, or an error saying why it can't be. */
export function hostMachine(machines: Machine[], environmentId: string): Machine {
  if (!ID.test(environmentId)) throw failure("Invalid machine.", 400);
  const machine = machines.find((candidate) => candidate.environmentId === environmentId && !candidate.local);
  if (!machine) throw failure("That machine isn't paired with this Threebot.", 404);
  if (machine.route !== "direct") throw failure(`Pair ${machine.label} directly before hosting Bots there.`);
  if (machine.status !== "online") throw failure(`${machine.label} isn't online right now.`);
  return machine;
}

/**
 * Every project some Bot uses, on every machine it has a placement on. A Bot with no machine recorded is on
 * `localId` (or "local").
 */
export function takenProjects(bots: Array<{ environmentId?: unknown; activeEnvironmentId?: unknown; projectId?: unknown; placements?: unknown }>, localId?: string | null): TakenProject[] {
  const out: TakenProject[] = [];
  const env = (value: unknown) => (typeof value === "string" && value && value !== "local" ? value : localId || "local");
  for (const bot of bots) {
    if (typeof bot.projectId === "string" && bot.projectId) out.push({ environmentId: env(bot.activeEnvironmentId ?? bot.environmentId), projectId: bot.projectId });
    const placements = bot.placements && typeof bot.placements === "object" ? Object.values(bot.placements as Record<string, Partial<BotPlacement>>) : [];
    for (const placement of placements) {
      if (typeof placement?.projectId === "string" && placement.projectId) out.push({ environmentId: env(placement.environmentId), projectId: placement.projectId });
    }
  }
  return out;
}

/** The threads in a snapshot a Bot could keep: top-level, live, in the project's own folder, newest first. */
export function threadChoices(threads: ShellThread[], projectId: string, workspaceRoot: string, limit = 30): AdoptableThread[] {
  return threads
    .filter((thread) => thread.id && thread.projectId === projectId && !thread.archivedAt && !thread.deletedAt
      && (!thread.worktreePath || strip(thread.worktreePath) === strip(workspaceRoot))
      && !thread.lineage?.parentThreadId && !thread.lineage?.sideChat)
    .sort((a, b) => (b.latestUserMessageAt ?? b.updatedAt ?? "").localeCompare(a.latestUserMessageAt ?? a.updatedAt ?? ""))
    .slice(0, limit)
    .map((thread) => ({ id: thread.id!, title: thread.title || "Untitled thread", updatedAt: thread.latestUserMessageAt ?? thread.updatedAt ?? null }));
}

/** A machine's projects and threads: the shell snapshot, or `/api/projects` from T3 Code without one. */
async function machineShell(pool: RemotePool, environmentId: string, timeoutMs: number): Promise<{ projects: ShellProject[]; threads: ShellThread[] | null }> {
  try {
    const snapshot = await pool.adapter(environmentId).getShellSnapshot(false, timeoutMs);
    if (snapshot && Array.isArray(snapshot.projects)) return { projects: snapshot.projects, threads: Array.isArray(snapshot.threads) ? snapshot.threads : null };
  } catch (error) {
    if (!pool.http) throw error;
  }
  if (!pool.http) return { projects: [], threads: null };
  const listed = await pool.http<{ projects?: ShellProject[] }>(environmentId, "/api/projects", { signal: AbortSignal.timeout(timeoutMs) });
  return { projects: Array.isArray(listed?.projects) ? listed.projects : [], threads: null };
}

const liveProject = (project: ShellProject): project is ShellProject & { id: string; workspaceRoot: string } =>
  typeof project.id === "string" && Boolean(project.id) && typeof project.workspaceRoot === "string" && Boolean(project.workspaceRoot) && !project.deletedAt;

/**
 * The projects on every online, directly paired machine that could become Bots: not already used by a Bot
 * there. One machine that doesn't answer only drops its own projects (`onError` hears about it).
 */
export async function listRemoteAdoptableProjects({ machines, pool, existingAdopted, timeoutMs = LIST_TIMEOUT_MS, onError }: {
  machines: Machine[];
  pool: RemotePool;
  /** Projects some Bot already uses (see takenProjects). */
  existingAdopted: TakenProject[];
  timeoutMs?: number;
  onError?: (machine: Machine, error: unknown) => void;
}): Promise<AdoptableProject[]> {
  const taken = new Set(existingAdopted.map((entry) => `${entry.environmentId}\0${entry.projectId}`));
  const lists = await Promise.all(remoteHosts(machines).map(async (machine) => {
    try {
      const { projects, threads } = await machineShell(pool, machine.environmentId, timeoutMs);
      return projects.filter(liveProject).filter((project) => !taken.has(`${machine.environmentId}\0${project.id}`)).map((project): AdoptableProject => ({
        id: project.id,
        title: project.title || project.workspaceRoot.split("/").filter(Boolean).pop() || project.workspaceRoot,
        workspaceRoot: project.workspaceRoot,
        environmentId: machine.environmentId,
        machineLabel: machine.label,
        archived: Boolean(project.archivedAt),
        // T3 lists only projects it still has; the folder itself can't be checked from here.
        exists: true,
        git: Boolean(project.repositoryIdentity ?? project.gitRoot ?? project.isGitRepo),
        ...(threads ? { threads: threadChoices(threads, project.id, project.workspaceRoot) } : {}),
      }));
    } catch (error) {
      onError?.(machine, error);
      return [];
    }
  }));
  return lists.flat();
}

/** What a Bot hosted on another machine records about where it lives. */
export function remotePlacementPatch({ environmentId, projectId, mainThreadId, policy = "pinned", at = new Date().toISOString() }: {
  environmentId: string; projectId: string; mainThreadId: string; policy?: BotPolicy; at?: string;
}): BotPatch {
  const placement: BotPlacement = { environmentId, projectId, mainThreadId, role: "active", updatedAt: at };
  return {
    environmentId,
    homeEnvironmentId: environmentId,
    activeEnvironmentId: environmentId,
    policy,
    projectId,
    mainThreadId,
    placementEpoch: 1,
    placements: { [environmentId]: placement },
  };
}

/** Launches a main thread in the project's own folder on that machine. */
async function launchMainThread(pool: RemotePool, environmentId: string, { projectId, title, modelSelection, runtimeMode, threadId = randomUUID(), commandId = randomUUID() }: {
  projectId: string; title: string; modelSelection: ModelSelection | undefined; runtimeMode: string; threadId?: string; commandId?: string;
}) {
  if (!modelSelection) throw failure("Choose a model available on that machine to continue.");
  await pool.call(environmentId, "orchestration.launchThread", {
    commandId,
    threadId,
    projectId,
    title,
    modelSelection,
    runtimeMode,
    interactionMode: "default",
    workspaceStrategy: { type: "root" },
  }, CALL_TIMEOUT_MS);
  return threadId;
}

/**
 * Creates a Bot's T3 project (its folder made if missing) and launches its main thread on another machine,
 * the same calls the provisioner makes on this one. A project already at `workspaceRoot` there is reused.
 * `ids` lets a retry reuse the IDs of a launch T3 may have run.
 */
export async function createRemoteBotOnEnvironment({ pool, targetEnvironmentId, bot, modelSelection, runtimeMode = "auto", workspaceRoot, machines, ids = {} }: {
  pool: RemotePool;
  targetEnvironmentId: string;
  bot: { name: string };
  modelSelection?: unknown;
  runtimeMode?: string;
  /** The Bot's folder on the target machine. */
  workspaceRoot: string;
  /** When given, the target must be an online, directly paired machine. */
  machines?: Machine[];
  ids?: { projectId?: string; threadId?: string; projectCommandId?: string; threadCommandId?: string };
}): Promise<{ projectId: string; mainThreadId: string; createdProject: boolean }> {
  if (isLocal(targetEnvironmentId)) throw failure("Bots on this machine are made by the provisioner.", 400);
  if (machines) hostMachine(machines, targetEnvironmentId);
  if (!workspaceRoot || (!workspaceRoot.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(workspaceRoot))) throw failure("The Bot's folder must be an absolute path on that machine.", 400);
  const name = bot.name?.trim();
  if (!name) throw failure("Name the Bot.", 400);
  const requested = parseModelSelection(modelSelection);

  const [{ projects }, providers] = await Promise.all([
    machineShell(pool, targetEnvironmentId, LIST_TIMEOUT_MS),
    targetProviders(pool, targetEnvironmentId),
  ]);
  const existing = projects.filter(liveProject).find((project) => !project.archivedAt && strip(project.workspaceRoot) === strip(workspaceRoot));
  let existingDefaultValid = false;
  if (existing) {
    try {
      existingDefaultValid = parseModelSelection(existing.defaultModelSelection) !== undefined;
    } catch {
      existingDefaultValid = false;
    }
  }
  const model = resolveTargetModel({
    requested,
    existingProjectDefault: existing?.defaultModelSelection,
    providers,
    allowReadyFallback: true,
    targetEnvironmentId,
    targetLabel: machines?.find((machine) => machine.environmentId === targetEnvironmentId)?.label ?? targetEnvironmentId,
  });
  let projectId = existing?.id;
  if (!projectId) {
    projectId = ids.projectId ?? randomUUID();
    await pool.call(targetEnvironmentId, "projects.mutate", {
      type: "project.create",
      commandId: ids.projectCommandId ?? randomUUID(),
      projectId,
      title: name,
      workspaceRoot,
      createWorkspaceRootIfMissing: true,
      defaultModelSelection: model,
    }, CALL_TIMEOUT_MS);
  } else if (existing && (requested !== undefined || !existingDefaultValid) && !sameTargetModel(existing.defaultModelSelection, model)) {
    await pool.call(targetEnvironmentId, "projects.mutate", {
      type: "project.update",
      commandId: randomUUID(),
      projectId: existing.id,
      defaultModelSelection: model,
    }, CALL_TIMEOUT_MS);
  }
  const mainThreadId = await launchMainThread(pool, targetEnvironmentId, { projectId, title: name, modelSelection: model, runtimeMode, threadId: ids.threadId, commandId: ids.threadCommandId });
  return { projectId, mainThreadId, createdProject: !existing };
}

/** What the gateway records for a Bot made from a project on another machine. */
export type RemoteAdoption = {
  environmentId: string;
  machineLabel: string | null;
  project: { id: string; title: string; workspaceRoot: string };
  /** The kept thread, or the one launched for it. */
  mainThreadId: string;
  launched: boolean;
  /** bot.json fields: pinned to that machine and its placement. `environmentId` and `adopted` are derived by the
   *  Bot registry (from `activeEnvironmentId` and the adopted registry); they are included for callers that build
   *  the Bot's view without it. */
  patch: BotPatch;
};

/**
 * Makes a Bot of a T3 project on another machine: checks the project (and the thread to keep, if any) is
 * there and not a Bot already, launches a main thread when none is kept, and hands the Bot's metadata
 * (`environmentId`, `activeEnvironmentId`, `policy: "pinned"`) to `register`, which saves it.
 */
export async function adoptRemoteProject<T = RemoteAdoption>({ pool, environmentId, projectId, threadId, name, machines, existingAdopted = [], modelSelection, runtimeMode = "auto", register }: {
  pool: RemotePool;
  environmentId: string;
  projectId: string;
  threadId?: string | null;
  /** The Bot's name; the project's title when absent. */
  name?: string | null;
  machines?: Machine[];
  existingAdopted?: TakenProject[];
  modelSelection?: unknown;
  runtimeMode?: string;
  register?: (adoption: RemoteAdoption) => Promise<T>;
}): Promise<T | RemoteAdoption> {
  if (isLocal(environmentId)) throw failure("Projects on this machine are adopted locally.", 400);
  if (!ID.test(projectId)) throw failure("Invalid project.", 400);
  if (threadId && !ID.test(threadId)) throw failure("Invalid thread.", 400);
  const machine = machines ? hostMachine(machines, environmentId) : null;
  if (existingAdopted.some((entry) => entry.environmentId === environmentId && entry.projectId === projectId)) throw failure("That project is already a Bot.");
  const requested = parseModelSelection(modelSelection);

  const { projects, threads } = await machineShell(pool, environmentId, LIST_TIMEOUT_MS);
  const project = projects.filter(liveProject).find((candidate) => candidate.id === projectId);
  if (!project) throw failure("That T3 project isn't on that machine.", 404);

  if (threadId) {
    let thread: ShellThread | undefined = threads?.find((candidate) => candidate.id === threadId);
    if (!thread) {
      // T3 Code without a shell snapshot: ask for the one thread.
      const projection = await pool.call<{ thread?: ShellThread } | null>(environmentId, "orchestration.getThreadProjection", { threadId }, LIST_TIMEOUT_MS).catch(() => null);
      thread = projection?.thread ? { ...projection.thread, id: projection.thread.id ?? threadId } : undefined;
    }
    if (!thread || thread.projectId !== project.id || thread.deletedAt) throw failure("That thread isn't in this project.", 400);
    if (thread.worktreePath && strip(thread.worktreePath) !== strip(project.workspaceRoot)) {
      throw failure("That thread works in a separate worktree. Pick a thread in the project's own folder, or start a new conversation.", 400);
    }
  }

  const title = name?.trim() || project.title || project.workspaceRoot.split("/").filter(Boolean).pop() || project.workspaceRoot;
  let mainThreadId: string;
  if (threadId) {
    mainThreadId = threadId;
  } else {
    const providers = await targetProviders(pool, environmentId);
    const model = resolveTargetModel({
      requested,
      existingProjectDefault: project.defaultModelSelection,
      providers,
      allowReadyFallback: true,
      targetEnvironmentId: environmentId,
      targetLabel: machine?.label ?? environmentId,
    });
    mainThreadId = await launchMainThread(pool, environmentId, { projectId: project.id, title, modelSelection: model, runtimeMode });
  }
  const adoption: RemoteAdoption = {
    environmentId,
    machineLabel: machine?.label ?? null,
    project: { id: project.id, title: project.title || title, workspaceRoot: project.workspaceRoot },
    mainThreadId,
    launched: !threadId,
    patch: { ...remotePlacementPatch({ environmentId, projectId: project.id, mainThreadId, policy: "pinned" }), adopted: true, name: title },
  };
  return register ? register(adoption) : adoption;
}
