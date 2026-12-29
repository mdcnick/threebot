import { isCustomColor } from "../../../shared/avatar-color.mts";
import { api } from "../lib/api";
import { botMainThreadKey, botScopedKey, isSettled } from "../lib/botThreads";
import { pendingCardFor, withPendingCard } from "../lib/t3Cards";
import { rememberColor } from "../lib/recentColors";
import { availableSections } from "../lib/sections";
import { modelSelectionsEqual, type BotModelSyncEntry, type BotModelWriteResult } from "../lib/botModel";
import { isTimeoutError } from "../../../shared/t3-features.mts";
import { loadRoutineAlerts } from "../lib/routineAlerts";
import { loadToolActivity } from "../lib/toolActivity";
import { keepTasksOf, mergeTasks } from "../lib/remoteTasks";
import { dispatchThread, environmentT3, t3, threadClient, threadTarget, uuid, type StreamHandle } from "../lib/t3";
import type { Bot, Machine, ModelSelection, ProjectShell, ScheduledTask, Settings, ThreadPreview, ThreadShell } from "../lib/types";
import { deadline, GATEWAY_PATIENCE_MS, get, keepBoot, PREVIEWS_KEY, set, storeShared, type BotStatus, type State } from "./context";
import { signedOut } from "./authSlice";
import { forgetThreadCopy } from "./threadsSlice";
import { select } from "./uiSlice";

// ---------- routine alerts & runs ----------
/** Per-routine records from the gateway. A failure leaves the cached copy and the legacy rules in place. */
export async function refreshRoutineAlerts(): Promise<void> {
  const routineAlerts = await loadRoutineAlerts().catch(() => null);
  if (routineAlerts) set({ routineAlerts });
}

// Answers can arrive out of order: one asked before the list on screen must not replace it.
let botsAsked = 0;
let botsShown = 0;
// The newest answer dropped under a local edit. Unless the edit showed a newer list, it is read again after it.
let botsDropped = 0;
export function refreshBots(): Promise<void> {
  return readBots(false);
}
async function readBots(retry: boolean): Promise<void> {
  const asked = ++botsAsked;
  const revision = storeShared.botsRevision;
  const [bots, historical] = await Promise.all([api.bots(deadline(GATEWAY_PATIENCE_MS)).catch(() => null), api.botIdentities(deadline(GATEWAY_PATIENCE_MS)).catch(() => null)]);
  if (!bots) {
    const session = await api.session().catch(() => null);
    if (session && !session.authenticated) signedOut(session);
    // A single failed read can hide a whole burst. A newer read or edit already supersedes it.
    else if (retry && asked === botsAsked && !missedEvent) return readBots(false);
    return;
  }
  if (asked < botsShown) return;
  if (storeShared.pendingBotMutations) { botsDropped = Math.max(botsDropped, asked); return; }
  if (revision !== storeShared.botsRevision) return readBots(retry);
  botsShown = asked;
  set({ bots: Object.fromEntries(bots.map((b) => [b.slug, b])) });
  if (historical) set({ historicalBots: Object.fromEntries(historical.map((b) => [`archived:${b.mainThreadId}`, b])) });
  keepBoot({ botsRoot: get().botsRoot, executorUrl: get().executorUrl, settings: get().settings, bots, historical: historical ?? Object.values(get().historicalBots) });
}

let eventRead = false;
let missedEvent = false;
/**
 * The gateway said its Bots changed. Changes come in runs (a sync, a reorder), and one read answers all that
 * came before it: the first event reads at once, and those during that read share one more after it. A read
 * held up by a slow link holds that next one back a second at most.
 */
export function refreshBotsAfterEvent() {
  if (eventRead) { missedEvent = true; return; }
  eventRead = true;
  let done = false;
  const next = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    eventRead = false;
    if (!missedEvent) return;
    missedEvent = false;
    refreshBotsAfterEvent();
  };
  const timer = setTimeout(next, 1_000);
  void readBots(true).then(next, next);
}

// ---------- roster previews & tasks ----------
let previewTimer: ReturnType<typeof setTimeout> | undefined;
export function schedulePreviews() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => void refreshPreviews(), 400);
}

export async function refreshPreviews() {
  const { bots, threads } = get();
  const stamps = Object.fromEntries(Object.values(bots).flatMap((bot) => {
    const thread = bot.mainThreadId ? threads[bot.mainThreadId] : undefined;
    return thread ? [[thread.id, thread.updatedAt]] : [];
  }));
  if (!Object.keys(stamps).length) return {};
  const previews = await api.threadPreviews(stamps).catch(() => null);
  if (!previews) return {};
  const current = Object.fromEntries(Object.entries(previews).filter(([id]) => get().threads[id]?.updatedAt === stamps[id]));
  set((s) => ({ previews: { ...s.previews, ...current } }));
  try { localStorage.setItem(PREVIEWS_KEY, JSON.stringify(get().previews)); }
  catch { /* The cache only speeds up the next launch. */ }
  return current;
}

const focusedPreviewReads = new Map<string, Promise<ThreadPreview | null>>();
export async function previewForThread(thread: ThreadShell): Promise<ThreadPreview | null> {
  const stamp = thread.updatedAt || thread.latestRunCompletedAt || thread.latestRunStartedAt || new Date().toISOString();
  if (!thread.id) return null;
  const key = `${thread.id}:${stamp}`;
  const pending = focusedPreviewReads.get(key);
  if (pending) return pending;
  let read!: Promise<ThreadPreview | null>;
  read = api.threadPreviews({ [thread.id]: stamp })
    .then((previews) => previews[thread.id] ?? null)
    .catch(() => null)
    .finally(() => { if (focusedPreviewReads.get(key) === read) focusedPreviewReads.delete(key); });
  focusedPreviewReads.set(key, read);
  return read;
}

const originReads = new Set<string>();
/**
 * Reads which of these threads a routine started, from the gateway's previews: T3's shell doesn't say. A thread's
 * first run never changes, so each is read once; one the gateway couldn't tell is asked again on the next call.
 */
export async function loadRoutineOrigins(keys: readonly string[]) {
  const wanted = keys.filter((key) => get().routineOrigins[key] == null && !originReads.has(key));
  for (const key of wanted) originReads.add(key);
  for (let start = 0; start < wanted.length; start += 50) {
    const batch = wanted.slice(start, start + 50);
    const previews = await api.threadPreviews(Object.fromEntries(batch.map((key) => [threadTarget(key).threadId, get().threads[key]?.updatedAt ?? ""]))).catch(() => null);
    for (const key of batch) originReads.delete(key);
    set((s) => ({ routineOrigins: { ...s.routineOrigins, ...Object.fromEntries(batch.map((key) => {
      const preview = previews?.[threadTarget(key).threadId];
      return [key, preview ? !!preview.routineOrigin : null];
    })) } }));
  }
}

let taskSub: StreamHandle | null = null;
/** This machine's routines. The ones paired machines sent stay in the list (syncRemoteTasks keeps those). */
export function subscribeTasks() {
  taskSub?.cancel();
  taskSub = t3.stream("scheduledTasks.subscribe", {}, (it) => set((s) => ({ tasks: mergeTasks(s.tasks, undefined, it.tasks ?? []), tasksLoaded: true })));
}

type RemoteTaskSub = { handle: StreamHandle | null; cleanup: () => void };
const remoteTaskSubs = new Map<string, RemoteTaskSub>();
/**
 * Routines on every online, directly paired machine, through that machine's own T3 and tagged with its
 * `environmentId`. A machine that goes offline keeps its last list; one that is no longer paired takes
 * its routines with it. Called with each fresh list of machines.
 */
export function syncRemoteTasks(machines: Machine[] | null | undefined) {
  const direct = (machines ?? []).filter((machine) => !machine.local && machine.route === "direct");
  const online = new Set(direct.filter((machine) => machine.status === "online").map((machine) => machine.environmentId));
  for (const [envId, sub] of remoteTaskSubs) {
    if (online.has(envId)) continue;
    remoteTaskSubs.delete(envId);
    sub.handle?.cancel();
    sub.cleanup();
  }
  const kept = keepTasksOf(get().tasks, new Set(direct.map((machine) => machine.environmentId)));
  if (kept !== get().tasks) set({ tasks: kept });
  for (const envId of online) {
    if (remoteTaskSubs.has(envId)) continue;
    const client = environmentT3(envId);
    const open = () => {
      sub.handle?.cancel();
      sub.handle = client.stream("scheduledTasks.subscribe", {}, (it) => {
        // A stream cancelled above can still deliver what was already on the wire.
        if (remoteTaskSubs.get(envId) === sub) set((s) => ({ tasks: mergeTasks(s.tasks, envId, it.tasks ?? []) }));
      });
    };
    // The first connect already sends the stream below; only a socket that replaced it needs a new one.
    const sub: RemoteTaskSub = { handle: null, cleanup: client.onReconnect(() => { if (remoteTaskSubs.get(envId) === sub && !sub.handle?.live()) open(); }) };
    remoteTaskSubs.set(envId, sub);
    open();
  }
}

/** The T3 that owns a routine: a paired machine's routine never goes to this machine's T3. */
const taskClient = (id: string) => environmentT3(get().tasks.find((task: ScheduledTask) => task.id === id)?.environmentId);

export async function setTaskEnabled(id: string, enabled: boolean) {
  await taskClient(id).call("scheduledTasks.setEnabled", { id, enabled });
}

export async function runTaskNow(id: string) {
  await taskClient(id).call("scheduledTasks.runNow", { id });
}

export async function deleteTask(id: string) {
  const local = !get().tasks.find((task: ScheduledTask) => task.id === id)?.environmentId;
  await taskClient(id).call("scheduledTasks.delete", { id });
  // This machine's routine may have a fallback chain on the gateway; it goes with the routine.
  if (local) {
    await import("../lib/routineChains").then((chains) => chains.deleteGatewayRoutineChain(id), () => undefined);
    set((s) => { const { [id]: _gone, ...rest } = s.routineChains; return { routineChains: rest }; });
  }
}

// ---------- selectors ----------
/** The active thread key for a Bot, scoped to its active environment when hosted on another machine. */
export { botMainThreadKey, isSettled };

export function botProject(bot: Bot, s = get()) {
  return bot.projectId ? s.projects[botScopedKey(bot, bot.projectId)] : undefined;
}

export function mainThread(bot: Bot, s = get()) {
  const key = botMainThreadKey(bot);
  if (!key) return undefined;
  const thread = s.threads[key];
  return withPendingCard(thread, thread ? pendingCardFor(s, key) : null);
}

export function botReferenceKey(bot: Bot) {
  return get().bots[bot.slug]?.mainThreadId === bot.mainThreadId ? bot.slug : `archived:${bot.mainThreadId}`;
}

export function isSnoozed(thread: ThreadShell | undefined, now = Date.now()) { return !!thread?.snoozedUntil && Date.parse(thread.snoozedUntil) > now; }

/**
 * A routine run that ended with a quiet (pass) must not paint the Bot unread. The notifier records
 * the run it saw; the preview, which carries the routine's run, covers a reload that never saw a
 * transition. A manual (pass) with no routine dispatch behind it is not one, and a failed run never is.
 */
export function quietRoutinePass(thread: ThreadShell, s: Pick<State, "quietRuns" | "previews"> = get()): boolean {
  if (thread.status === "failed" || thread.lastErrorClass) return false;
  if (s.quietRuns[thread.id] && s.quietRuns[thread.id] === thread.latestRunId) return true;
  const preview = s.previews[thread.id];
  return preview?.role === "assistant" && preview.pass === true && !!preview.routine?.runId && preview.routine.runId === thread.latestRunId;
}

export function botStatus(bot: Bot, s = get()): BotStatus {
  const t = mainThread(bot, s);
  if (!t) return "new";
  if (t.pendingRuntimeRequest) return "waiting";
  if (["preparing", "queued", "starting", "running", "waiting"].includes(t.activityRunStatus ?? t.status)) return "working";
  if (quietRoutinePass(t, s)) return "idle";
  const last = t.latestVisibleMessage;
  const unreadAt = t.latestRunCompletedAt === undefined ? (last?.role === "assistant" ? last.updatedAt : null) : t.latestRunCompletedAt;
  if (unreadAt && (!t.lastVisitedAt || unreadAt > t.lastVisitedAt) && s.selected !== bot.slug) return "unread";
  if (isSettled(t) && s.settings?.beta?.settleBotThreads !== true) return t.status === "failed" ? "failed" : "done";
  if (t.status === "failed" || t.lastErrorClass) return "failed";
  return "idle";
}

// The user's T3 defaults: Claude Opus 5.5 at medium effort, then GPT-6.1 Sol.
const PREFERRED_MODEL: ModelSelection = { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "effort", value: "medium" }] };
const FALLBACK_MODEL: ModelSelection = { instanceId: "codex", model: "gpt-6.1-sol" };

export function defaultModel(s = get()): ModelSelection | null {
  if (s.settings?.defaultModel) return s.settings.defaultModel;
  if (s.providers.length === 0) return null;
  const available = (sel: ModelSelection) => s.providers.some((p) => p.instanceId === sel.instanceId && p.models.some((m) => m.slug === sel.model));
  if (s.t3DefaultModel && available(s.t3DefaultModel)) return s.t3DefaultModel;
  if (available(PREFERRED_MODEL)) return PREFERRED_MODEL;
  if (available(FALLBACK_MODEL)) return FALLBACK_MODEL;
  const first = s.providers.find((p) => p.models.length > 0);
  return first ? { instanceId: first.instanceId, model: (first.models.find((m) => m.isDefault) ?? first.models[0]).slug } : null;
}

export function runtimeMode(s = get()) {
  return s.settings?.autoReview === false ? "full-access" : "auto";
}

export function archivedInT3(bot: Bot, projects: Record<string, ProjectShell>) {
  return !bot.primary && !!bot.projectId && !!projects[botScopedKey(bot, bot.projectId)]?.archivedAt;
}

export async function unarchiveBotProject(bot: Bot) {
  if (!bot.projectId) return;
  const key = botScopedKey(bot, bot.projectId);
  await threadClient(key).call("projects.mutate", { type: "project.update", commandId: uuid(), projectId: bot.projectId, archived: false });
  set((s) => {
    const project = s.projects[key];
    return project ? { projects: { ...s.projects, [key]: { ...project, archivedAt: null } } } : {};
  });
}

// ---------- bot mutations ----------
let botMutations: Promise<unknown> = Promise.resolve();
let mutationAsked = 0;
/** Only within an edit: its list answers every read asked before the edit started. */
function publishBots(bots: Bot[]) {
  botsShown = Math.max(botsShown, mutationAsked);
  const next = Object.fromEntries(bots.map((bot) => [bot.slug, bot]));
  const live = new Set(bots.map((bot) => botModelKey(bot)));
  set((s) => {
    const keys = Object.keys(s.botModelSync);
    if (keys.every((key) => live.has(key))) return { bots: next };
    return { bots: next, botModelSync: Object.fromEntries(Object.entries(s.botModelSync).filter(([key]) => live.has(key))) };
  });
}
function mutateBots<T>(operation: () => Promise<T>): Promise<T> {
  storeShared.botsRevision++;
  storeShared.pendingBotMutations++;
  const result = botMutations.then(() => { mutationAsked = ++botsAsked; return operation(); }).finally(() => {
    storeShared.pendingBotMutations--;
    storeShared.botsRevision++;
    if (storeShared.pendingBotMutations || botsDropped <= botsShown) return;
    botsDropped = 0;
    void refreshBots();
  });
  botMutations = result.catch(() => {});
  return result;
}

/** `environmentId`: the machine to host the Bot on; absent (or "local") is this one. */
export async function createBot(input: { name: string; label?: string; instructions?: string; shape: string; color: string; material?: Bot["material"]; avatarImage?: string | null; avatarPetdex?: string | null; avatarAnimation?: string | null; avatarCrop?: unknown; avatarDefinition?: unknown; model?: ModelSelection | null; section?: string | null; primary?: boolean; environmentId?: string | null }) {
  const model = input.model ?? defaultModel();
  if (!model) throw new Error("No agent provider is ready on T3");
  const bot = await mutateBots(async () => {
    const { environmentId, ...rest } = input;
    const created = await api.createBot({ ...rest, section: input.section ?? null, model, ...(environmentId && environmentId !== "local" ? { environmentId } : {}) });
    if (isCustomColor(input.color)) rememberColor(input.color);
    publishBots(await api.bots());
    if (!created.mainThreadId) throw new Error("The Bot was created but T3 didn't start its conversation");
    return created;
  });
  select(bot.slug);
  return bot;
}

export function setMainBot(slug: string) {
  return mutateBots(async () => {
    const { bots } = await api.setMainBot(slug);
    publishBots(bots);
  });
}

export function updateBot(slug: string, patch: Partial<Bot>) {
  return mutateBots(async () => {
    const bot = get().bots[slug];
    if (!bot) return;
    await api.saveBot(slug, patch);
    if (isCustomColor(patch.color)) rememberColor(patch.color);
    publishBots(await api.bots());
    if (patch.name && bot.projectId && !bot.adopted) {
      await threadClient(botScopedKey(bot, bot.projectId)).call("projects.mutate", { type: "project.update", commandId: uuid(), projectId: bot.projectId, title: patch.name }).catch(() => {});
    }
  });
}

/** `environmentId`: the machine the project is on; absent (or "local") is this one. */
export async function adoptProject(input: { projectId: string; threadId: string | null; name: string; shape: string; color: string; material?: Bot["material"]; avatarImage?: string | null; avatarPetdex?: string | null; avatarAnimation?: string | null; avatarCrop?: unknown; avatarDefinition?: unknown; primary?: boolean; environmentId?: string | null }) {
  const model = defaultModel();
  const bot = await mutateBots(async () => {
    const { environmentId, ...rest } = input;
    const created = await api.adoptProject({ ...rest, section: null, model, ...(environmentId && environmentId !== "local" ? { environmentId } : {}) });
    if (isCustomColor(input.color)) rememberColor(input.color);
    publishBots(await api.bots());
    if (!created.mainThreadId) throw new Error("The Bot was made but T3 didn't start its conversation");
    return created;
  });
  select(bot.slug);
  return bot;
}

export function releaseBot(slug: string) {
  return mutateBots(async () => {
    const { bots, archive } = await api.releaseBot(slug);
    publishBots(bots);
    set((s) => ({ selected: s.selected === slug ? null : s.selected, selectedThreadId: s.selected === slug ? null : s.selectedThreadId, exchangeBotSlug: s.exchangeBotSlug === slug ? null : s.exchangeBotSlug }));
    return archive;
  });
}

export function deleteBot(slug: string) {
  return mutateBots(async () => {
    const bot = get().bots[slug];
    if (!bot) return;
    if (bot.adopted) throw new Error("This Bot was made from a project. Turn it back into a plain project instead.");
    const { bots } = await api.deleteBot(slug);
    publishBots(bots);
    keepBoot({ botsRoot: get().botsRoot, executorUrl: get().executorUrl, settings: get().settings, bots, historical: Object.values(get().historicalBots) });
    const main = botMainThreadKey(bot);
    const project = bot.projectId && botScopedKey(bot, bot.projectId);
    const copies = new Set(main ? [main] : []);
    if (project) {
      const owner = threadTarget(project).environmentId;
      for (const [key, thread] of Object.entries(get().threads)) {
        if (thread.projectId === bot.projectId && threadTarget(key).environmentId === owner) copies.add(key);
      }
    }
    forgetThreadCopy([...copies]);
    set((s) => ({ selected: s.selected === slug ? null : s.selected, selectedThreadId: s.selected === slug ? null : s.selectedThreadId, exchangeBotSlug: s.exchangeBotSlug === slug ? null : s.exchangeBotSlug }));
    if (bot.mainThreadId) set((s) => ({ historicalBots: { ...s.historicalBots, [`archived:${bot.mainThreadId}`]: { ...bot, hidden: true, pinned: false, primary: false, creator: false, notifications: false } } }));
    if (main) await dispatchThread({ type: "thread.stop", threadId: main }).catch(() => {});
    if (project) await threadClient(project).call("projects.mutate", { type: "project.delete", commandId: uuid(), projectId: bot.projectId, force: true }).catch((e) => console.warn(e));
  });
}

const botModelQueues = new Map<string, Promise<void>>();
const MODEL_WRITE_ERROR = "Couldn't change the model";
const BOT_MODEL_WRITE_TIMEOUT_MS = 15_000;

export function botModelKey(bot: Pick<Bot, "slug" | "projectId" | "environmentId" | "activeEnvironmentId">) {
  return bot.projectId ? botScopedKey(bot, bot.projectId) : `bot:${bot.slug}`;
}
function botModelClient(bot: Bot) {
  return threadClient(bot.projectId ? botScopedKey(bot, bot.projectId) : botScopedKey(bot, bot.mainThreadId ?? bot.slug));
}
/** One model write at a time per Bot, so Details, search, composer and failover never race. */
function queueBotModelWrite<T>(botKey: string, operation: () => Promise<T>): Promise<T> {
  const previous = botModelQueues.get(botKey) ?? Promise.resolve();
  const result = previous.then(operation);
  const settled = result.then(() => undefined, () => undefined);
  botModelQueues.set(botKey, settled);
  void settled.then(() => { if (botModelQueues.get(botKey) === settled) botModelQueues.delete(botKey); });
  return result;
}
function setBotModelSync(botKey: string, entry: BotModelSyncEntry | null) {
  set((s) => {
    const botModelSync = { ...s.botModelSync };
    if (entry) botModelSync[botKey] = entry;
    else delete botModelSync[botKey];
    return { botModelSync };
  });
}
function partialOf(botKey: string) {
  return get().botModelSync[botKey]?.partial ?? null;
}
function beginBotModelSync(botKey: string, slug: string, target: BotModelSyncEntry["target"]) {
  const existing = get().botModelSync[botKey];
  if (existing?.busy) return;
  setBotModelSync(botKey, { botKey, slug, busy: true, target, partial: existing?.partial ?? null });
}
function finishBotModelSync(botKey: string, slug: string, partial: BotModelSyncEntry["partial"]) {
  setBotModelSync(botKey, partial ? { botKey, slug, busy: false, target: null, partial } : null);
}
function modelWriteError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return MODEL_WRITE_ERROR;
}
function modelStepStatus(error: unknown): "failed" | "uncertain" {
  return isTimeoutError(error) ? "uncertain" : "failed";
}
function failedModelWrite(requested: ModelSelection, error: string): BotModelWriteResult {
  return { status: "failed", requested, project: "not-attempted", mainThread: "not-attempted", retryTarget: null, error };
}

/** Updates only the default for new threads. */
export async function setBotDefaultModel(slug: string, model: ModelSelection): Promise<BotModelWriteResult> {
  const initial = get().bots[slug];
  if (!initial) return failedModelWrite(model, "This Bot is no longer available");
  if (!initial.projectId) return failedModelWrite(model, "This Bot has no project");
  const botKey = botModelKey(initial);
  beginBotModelSync(botKey, initial.slug, "project");
  try {
    return await queueBotModelWrite(botKey, async () => {
      const bot = get().bots[slug];
      if (!bot || !bot.projectId) {
        setBotModelSync(botKey, null);
        return failedModelWrite(model, !bot ? "This Bot is no longer available" : "This Bot has no project");
      }
      const partial = partialOf(botKey);
      setBotModelSync(botKey, { botKey, slug: bot.slug, busy: true, target: "project", partial });
      try {
        await botModelClient(bot).call("projects.mutate", { type: "project.update", commandId: uuid(), projectId: bot.projectId, defaultModelSelection: model }, { timeoutMs: BOT_MODEL_WRITE_TIMEOUT_MS });
      } catch (error) {
        const status = modelStepStatus(error);
        finishBotModelSync(botKey, bot.slug, partial);
        return { status, requested: model, project: status, mainThread: "not-attempted", retryTarget: null, error: modelWriteError(error) } satisfies BotModelWriteResult;
      }
      finishBotModelSync(botKey, bot.slug, null);
      return { status: "saved", requested: model, project: "saved", mainThread: "not-attempted", retryTarget: null } satisfies BotModelWriteResult;
    });
  } catch (error) {
    const status = modelStepStatus(error);
    finishBotModelSync(botKey, initial.slug, partialOf(botKey));
    return { status, requested: model, project: status, mainThread: "not-attempted", retryTarget: null, error: modelWriteError(error) };
  }
}

/** Updates only the Bot's main thread. */
export async function setBotMainThreadModel(slug: string, model: ModelSelection): Promise<BotModelWriteResult> {
  const initial = get().bots[slug];
  if (!initial) return failedModelWrite(model, "This Bot is no longer available");
  if (!initial.mainThreadId) return failedModelWrite(model, "This Bot has no main thread yet");
  const botKey = botModelKey(initial);
  beginBotModelSync(botKey, initial.slug, "mainThread");
  try {
    return await queueBotModelWrite(botKey, async () => {
      const bot = get().bots[slug];
      if (!bot || !bot.mainThreadId) {
        setBotModelSync(botKey, null);
        return failedModelWrite(model, !bot ? "This Bot is no longer available" : "This Bot has no main thread yet");
      }
      const partial = partialOf(botKey);
      setBotModelSync(botKey, { botKey, slug: bot.slug, busy: true, target: "mainThread", partial });
      try {
        await botModelClient(bot).dispatch({ type: "thread.model-selection.set", threadId: bot.mainThreadId, modelSelection: model }, { timeoutMs: BOT_MODEL_WRITE_TIMEOUT_MS });
      } catch (error) {
        const status = modelStepStatus(error);
        finishBotModelSync(botKey, bot.slug, partial);
        return { status, requested: model, project: "not-attempted", mainThread: status, retryTarget: "mainThread", error: modelWriteError(error) } satisfies BotModelWriteResult;
      }
      finishBotModelSync(botKey, bot.slug, null);
      return { status: "saved", requested: model, project: "not-attempted", mainThread: "saved", retryTarget: null } satisfies BotModelWriteResult;
    });
  } catch (error) {
    const status = modelStepStatus(error);
    finishBotModelSync(botKey, initial.slug, partialOf(botKey));
    return { status, requested: model, project: "not-attempted", mainThread: status, retryTarget: "mainThread", error: modelWriteError(error) };
  }
}

/** Writes the default for new threads first, then the main thread. A main-thread failure stays partial. */
export async function setBotModel(slug: string, model: ModelSelection): Promise<BotModelWriteResult> {
  const initial = get().bots[slug];
  if (!initial) return failedModelWrite(model, "This Bot is no longer available");
  if (!initial.projectId) return failedModelWrite(model, "This Bot has no project");
  const botKey = botModelKey(initial);
  const hadMainThread = Boolean(initial.mainThreadId);
  beginBotModelSync(botKey, initial.slug, "both");
  try {
    return await queueBotModelWrite(botKey, async () => {
      const bot = get().bots[slug];
      if (!bot || !bot.projectId || (hadMainThread && !bot.mainThreadId)) {
        setBotModelSync(botKey, null);
        return failedModelWrite(model, !bot ? "This Bot is no longer available" : !bot.projectId ? "This Bot has no project" : "This Bot has no main thread yet");
      }
      const client = botModelClient(bot);
      const projectId = bot.projectId;
      const mainThreadId = bot.mainThreadId;
      const partialBefore = partialOf(botKey);
      setBotModelSync(botKey, { botKey, slug: bot.slug, busy: true, target: "both", partial: partialBefore });
      try {
        await client.call("projects.mutate", { type: "project.update", commandId: uuid(), projectId, defaultModelSelection: model }, { timeoutMs: BOT_MODEL_WRITE_TIMEOUT_MS });
      } catch (error) {
        const status = modelStepStatus(error);
        finishBotModelSync(botKey, bot.slug, partialBefore);
        return { status, requested: model, project: status, mainThread: "not-attempted", retryTarget: null, error: modelWriteError(error) } satisfies BotModelWriteResult;
      }
      if (!mainThreadId) {
        finishBotModelSync(botKey, bot.slug, null);
        return { status: "saved", requested: model, project: "saved", mainThread: "not-attempted", retryTarget: null } satisfies BotModelWriteResult;
      }
      try {
        await client.dispatch({ type: "thread.model-selection.set", threadId: mainThreadId, modelSelection: model }, { timeoutMs: BOT_MODEL_WRITE_TIMEOUT_MS });
      } catch (error) {
        const status = modelStepStatus(error);
        const errorText = modelWriteError(error);
        const mainKey = botScopedKey(bot, mainThreadId);
        const mainAtFailure = mainKey && mainKey in get().threads ? (get().threads[mainKey]?.modelSelection ?? null) : undefined;
        const partial: BotModelSyncEntry["partial"] = { requested: model, savedProject: model, retryTarget: "mainThread", error: errorText, uncertain: status === "uncertain", mainAtFailure };
        finishBotModelSync(botKey, bot.slug, partial);
        return { status: "partial", requested: model, project: "saved", mainThread: status, retryTarget: "mainThread", error: errorText } satisfies BotModelWriteResult;
      }
      finishBotModelSync(botKey, bot.slug, null);
      return { status: "saved", requested: model, project: "saved", mainThread: "saved", retryTarget: null } satisfies BotModelWriteResult;
    });
  } catch (error) {
    const status = modelStepStatus(error);
    finishBotModelSync(botKey, initial.slug, partialOf(botKey));
    return { status, requested: model, project: status, mainThread: "not-attempted", retryTarget: null, error: modelWriteError(error) };
  }
}

/** Retries only the main-thread half of a partial update, and only while it still applies. */
export async function retryBotModelWrite(slug: string): Promise<BotModelWriteResult | null> {
  const initial = get().bots[slug];
  if (!initial) return null;
  const botKey = botModelKey(initial);
  const initialPartial = partialOf(botKey);
  if (!initialPartial) return null;
  if (!get().botModelSync[botKey]?.busy) {
    setBotModelSync(botKey, { botKey, slug: initial.slug, busy: true, target: "mainThread", partial: initialPartial, retrying: true });
  }
  try {
    return await queueBotModelWrite(botKey, async () => {
      const bot = get().bots[slug];
      if (!bot) {
        setBotModelSync(botKey, null);
        return null;
      }
      const partial = partialOf(botKey);
      if (!partial) {
        if (get().botModelSync[botKey]?.busy) setBotModelSync(botKey, null);
        return null;
      }
      if (!bot.projectId) {
        finishBotModelSync(botKey, bot.slug, null);
        return { status: "failed", requested: partial.requested, project: "not-attempted", mainThread: "not-attempted", retryTarget: null, error: "This Bot has no project" };
      }
      const mainKey = bot.mainThreadId ? botScopedKey(bot, bot.mainThreadId) : null;
      const mainLoaded = Boolean(mainKey && mainKey in get().threads);
      const currentSelection = mainKey ? get().threads[mainKey]?.modelSelection : undefined;
      if (currentSelection && modelSelectionsEqual(currentSelection, partial.requested)) {
        finishBotModelSync(botKey, bot.slug, null);
        return { status: "saved", requested: partial.requested, project: "saved", mainThread: "saved", retryTarget: null };
      }
      if (mainLoaded && partial.mainAtFailure !== undefined && !modelSelectionsEqual(currentSelection ?? null, partial.mainAtFailure)) {
        finishBotModelSync(botKey, bot.slug, null);
        return { status: "failed", requested: partial.requested, project: "not-attempted", mainThread: "not-attempted", retryTarget: null, error: "The main thread changed to a different model." };
      }
      const project = botProject(bot);
      if (project) {
        const currentDefault = project.defaultModelSelection;
        if (currentDefault == null || !modelSelectionsEqual(currentDefault, partial.savedProject)) {
          finishBotModelSync(botKey, bot.slug, null);
          return { status: "failed", requested: partial.requested, project: "not-attempted", mainThread: "not-attempted", retryTarget: null, error: "New threads changed to a different model." };
        }
      }
      if (!bot.mainThreadId) {
        finishBotModelSync(botKey, bot.slug, null);
        return { status: "saved", requested: partial.requested, project: "saved", mainThread: "not-attempted", retryTarget: null };
      }
      setBotModelSync(botKey, { botKey, slug: bot.slug, busy: true, target: "mainThread", partial, retrying: true });
      try {
        await botModelClient(bot).dispatch({ type: "thread.model-selection.set", threadId: bot.mainThreadId, modelSelection: partial.requested }, { timeoutMs: BOT_MODEL_WRITE_TIMEOUT_MS });
      } catch (error) {
        const status = modelStepStatus(error);
        const errorText = modelWriteError(error);
        const nextPartial: BotModelSyncEntry["partial"] = { ...partial, error: errorText, uncertain: status === "uncertain" };
        finishBotModelSync(botKey, bot.slug, nextPartial);
        return { status: "partial", requested: partial.requested, project: "saved", mainThread: status, retryTarget: "mainThread", error: errorText };
      }
      finishBotModelSync(botKey, bot.slug, null);
      return { status: "saved", requested: partial.requested, project: "saved", mainThread: "saved", retryTarget: null };
    });
  } catch (error) {
    const status = modelStepStatus(error);
    const partial = partialOf(botKey) ?? initialPartial;
    const errorText = modelWriteError(error);
    finishBotModelSync(botKey, initial.slug, { ...partial, error: errorText, uncertain: status === "uncertain" });
    return { status: "partial", requested: partial.requested, project: "saved", mainThread: status, retryTarget: "mainThread", error: errorText };
  }
}

/** Discards the partial-update warning without changing either model. */
export function dismissBotModelSync(slug: string) {
  const bot = get().bots[slug];
  if (!bot) return;
  const botKey = botModelKey(bot);
  const entry = get().botModelSync[botKey];
  if (!entry) return;
  setBotModelSync(botKey, entry.busy ? { ...entry, partial: null } : null);
}

export async function saveFallbackModel(selection: ModelSelection | null) {
  const settings = await t3.call("server.updateSettings", { patch: { fallbackModelSelection: selection } });
  set({ fallbackModel: settings?.fallbackModelSelection ?? null });
}

export function resolvedSnoozes(presets = get().snoozePresets, now = new Date()) {
  return presets.flatMap((preset) => {
    const date = new Date(now);
    let label: string;
    if (preset.kind === "after") { date.setMinutes(date.getMinutes() + preset.minutes); label = preset.minutes < 60 ? `For ${preset.minutes} minutes` : preset.minutes === 60 ? "For 1 hour" : `For ${preset.minutes / 60} hours`; }
    else {
      const [hours, minutes] = preset.time.split(":").map(Number); date.setHours(hours, minutes, 0, 0);
      if (preset.day === "tomorrow") date.setDate(date.getDate() + 1);
      else if (preset.day !== "today") { const day = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"].indexOf(preset.day); date.setDate(date.getDate() + ((day - date.getDay() + 7) % 7 || 7)); }
      label = `${preset.day[0].toUpperCase()}${preset.day.slice(1)} at ${preset.time}`;
    }
    return date > now ? [{ label, snoozedUntil: date.toISOString() }] : [];
  });
}

let settingsSaves: Promise<unknown> = Promise.resolve();
function queueSettingsSave<T>(operation: () => Promise<T>) {
  const result = settingsSaves.then(operation);
  settingsSaves = result.catch(() => {});
  return result;
}

export function saveSettings(patch: Partial<Settings>) {
  return queueSettingsSave(() => persistSettings(patch));
}

export function ensureBotSection(name: string) {
  return queueSettingsSave(async () => {
    const section = name.trim();
    const saved = get().settings?.sections ?? [];
    const known = availableSections(saved, get().bots, get().rooms);
    const existing = known.find((entry) => entry.toLowerCase() === section.toLowerCase());
    if (existing) {
      if (!saved.includes(existing)) await persistSettings({ sections: [...saved, existing] });
      return existing;
    }
    await persistSettings({ sections: [...saved, section] });
    return section;
  });
}

async function persistSettings(patch: Partial<Settings>) {
  if (patch.showToolActivity === true) void loadToolActivity().catch(() => {});
  let next: Settings;
  const executorBefore = get().settings?.beta?.executor === true;
  try { next = await api.saveSettings(patch); }
  catch (error) {
    const confirmed = await api.settings().catch(() => null);
    if (confirmed) set({ settings: confirmed, settingsConfirmed: true });
    throw error;
  }
  set({ settings: next, settingsConfirmed: true });
  if (next.showToolActivity === true) void loadToolActivity().catch(() => {});
  // Settings → Labs → Executor decides whether the gateway hands out Executor's address (chat Connect cards, app approval).
  if ((next.beta?.executor === true) !== executorBefore) void api.config().then((config) => set({ executorUrl: config.executorUrl ?? null, executorConfigured: config.executorConfigured === true }), () => {});
  if ("autoReview" in patch) {
    const mode = runtimeMode();
    await Promise.all(
      Object.values(get().bots)
        .map(botMainThreadKey)
        .map((threadId) => threadId && dispatchThread({ type: "thread.runtime-mode.set", threadId, runtimeMode: mode }).catch(() => {})),
    );
  }
}
