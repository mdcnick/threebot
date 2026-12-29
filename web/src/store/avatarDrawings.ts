// A Bot's avatar drawings: the side chats that draw options and the reads that turn them into avatars.
// Only Bot appearance editing uses them, so they load with it rather than with the core shell.
import { botMainThreadKey, botScopedKey } from "../lib/botThreads";
import { loadLegacyValidator } from "../lib/objectAvatars";
import { DRAWING_OPTIONS, drawingModel, drawingPrompt, drawingResult, drawingTitle, fixPrompt, type DrawingOption } from "../lib/avatarDrawing";
import { dispatchThread, threadClient, threadTarget, uuid } from "../lib/t3";
import type { Bot, Run, ThreadShell, TurnItem } from "../lib/types";
import { get, set, useApp, type State } from "./context";
import { botProject, defaultModel, mainThread, runtimeMode } from "./botsSlice";
import { interrupt, sendMessage, threadArrives } from "./threadsSlice";

export function avatarDrawingModel(bot: Bot, s = get()) {
  const own = mainThread(bot, s)?.modelSelection ?? botProject(bot, s)?.defaultModelSelection ?? defaultModel(s);
  return drawingModel(s.providers, s.settings?.avatarDrawingModel, own ?? null);
}

export async function startAvatarDrawing(bot: Bot, description: string, options = DRAWING_OPTIONS) {
  const main = mainThread(bot);
  if (!get().runtimeFeatures.sideChats || !bot.projectId || (main?.archivedAt || main?.lineage.relationshipToParent === "subagent")) {
    throw new Error("Drawing needs a newer T3 Code, with side chats.");
  }
  const model = avatarDrawingModel(bot);
  if (!model) throw new Error("No model is available to draw with.");
  const { drawingsOf, DRAWING_JOB_TITLE } = await import("../lib/avatarDrawing");
  await discardAvatarDrawing(drawingsOf(get().threads, bot));
  const client = threadClient(botScopedKey(bot, bot.projectId));
  const jobId = uuid();
  const actor = { createdBy: "user", creationSource: "web" };
  try {
    await client.dispatch({ type: "thread.create", ...actor, threadId: jobId, projectId: bot.projectId, title: DRAWING_JOB_TITLE, modelSelection: model, runtimeMode: runtimeMode(), interactionMode: "default", branch: null, worktreePath: null }, { timeoutMs: 30_000 });
    await client.dispatch({ type: "thread.archive", threadId: jobId });
    const started = await Promise.allSettled(Array.from({ length: options }, async (_, index) => {
      const targetThreadId = uuid();
      const threadId = botScopedKey(bot, targetThreadId);
      await client.dispatch({ type: "thread.fork", ...actor, sourceThreadId: jobId, targetThreadId, sourcePoint: { type: "latest_stable" }, sideChat: true, title: drawingTitle(description) }, { timeoutMs: 30_000 });
      try {
        if (!await threadArrives(threadId)) throw new Error("The drawing didn't reach this device. Try again.");
        await sendMessage(bot.slug, drawingPrompt(description, index + 1, options), [], threadId);
      } catch (error) {
        await client.dispatch({ type: "thread.delete", threadId: targetThreadId }).catch(() => {});
        throw error;
      }
      return threadId;
    }));
    const running = started.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    if (!running.length) throw (started[0] as PromiseRejectedResult).reason;
    superviseDrawing(running);
  } catch (error) {
    void client.dispatch({ type: "thread.delete", threadId: jobId }).catch(() => {});
    throw error;
  }
}

const drawingReads = new Map<string, Promise<DrawingOption>>();
const drawingReadKey = (thread: ThreadShell) => `${thread.id}:${thread.latestRunId}:${thread.latestRunCompletedAt ?? ""}`;

export function readDrawingOption(thread: ThreadShell): Promise<DrawingOption> {
  const key = drawingReadKey(thread);
  const known = drawingReads.get(key);
  if (known) return known;
  const read = threadClient(thread.id).call<{ turnItems: TurnItem[]; runs?: Run[] }>("orchestration.getThreadProjection", { threadId: threadTarget(thread.id).threadId })
    .then(async (projection): Promise<DrawingOption> => {
      const read = () => drawingResult(thread, projection.turnItems ?? [], projection.runs ?? []);
      let option = read();
      // A drawing only the 0.2 renderer accepts needs its validator first.
      if (option.status !== "ready") { await loadLegacyValidator(); option = read(); }
      const { retry, ...result } = option;
      if (retry === undefined) return result;
      const bot = Object.values(get().bots).find((candidate) => candidate.projectId === thread.projectId && threadTarget(botScopedKey(candidate, thread.projectId)).environmentId === threadTarget(thread.id).environmentId);
      if (!bot) return { status: "failed", thread, error: retry };
      await sendMessage(bot.slug, fixPrompt(retry), [], thread.id);
      return result;
    })
    .catch((): DrawingOption => { drawingReads.delete(key); return { status: "failed", thread, error: "Couldn't read the drawing. Try again." }; });
  drawingReads.set(key, read);
  return read;
}

function superviseDrawing(threadIds: string[]) {
  const settled = new Set<string>();
  const seen = new Set<string>();
  const check = (state: State) => {
    for (const id of threadIds) {
      const thread = state.threads[id];
      if (!thread) { settled.add(id); continue; }
      if (settled.has(id) || !(thread.status === "running" || thread.status === "starting" || thread.status === "queued" || thread.status === "preparing")) {
        const key = drawingReadKey(thread);
        if (!seen.has(key)) {
          seen.add(key);
          void readDrawingOption(thread).then((option) => { if (option.status !== "fixing") settled.add(id); });
        }
      }
    }
    if (threadIds.every((id) => settled.has(id))) { clearTimeout(timer); stop(); }
  };
  const stop = useApp.subscribe(check);
  const timer = setTimeout(stop, 10 * 60_000);
}

export async function discardAvatarDrawing(options: ThreadShell[]) {
  const mains = new Set(Object.values(get().bots).map(botMainThreadKey));
  const jobs = new Set(options.map((thread) => thread.lineage.parentThreadId).filter((id): id is string => !!id && !mains.has(id)));
  await Promise.all(options.map(async (thread) => {
    if (get().threads[thread.id]?.activeRunId) await interrupt(thread.id).catch(() => {});
    await dispatchThread({ type: "thread.delete", threadId: thread.id });
  }));
  for (const job of jobs) await dispatchThread({ type: "thread.delete", threadId: job }).catch(() => {});
  const gone = new Set(options.map((thread) => thread.id));
  set((s) => ({ threads: Object.fromEntries(Object.entries(s.threads).filter(([id]) => !gone.has(id))) }));
}
