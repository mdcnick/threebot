// The editor's Test gate button: `POST /api/bots/<slug>/routines/<id>/test-gate` with `{script}` runs a
// draft gate script once and answers with its verdict (see runGateTest). The request proves the Bot and
// the routine first, exactly as the progress note route does: a Bot hosted on another machine, a routine
// this machine's T3 doesn't list, or one that is ambiguous or another Bot's is refused without running
// anything. The script runs where T3 runs the routine's gate: for a bound routine, the thread must still
// exist (otherwise fail closed) and its worktree is used when in the Bot's project and on disk; for an
// unbound routine, an existing_worktree strategy's absolute on-disk path is used; else the Bot's own
// folder. Every candidate comes from T3 or the Bot record; a request never names a folder.
import type { IncomingMessage, ServerResponse } from "node:http";
import { promises as fs } from "node:fs";
import { isAbsolute } from "node:path";
import type { Bot } from "../main-bot.mts";
import { routineOwner, type RoutineRecord } from "../routine-alerts.mts";
import { normalizeGate, MAX_GATE_SCRIPT_BYTES, type GateTestResult } from "../../shared/routine-advanced.mts";
import { runGateTest } from "../routine-gate-test.mts";
import type { ProgressRoutineTask } from "./routine-progress.mts";

type ReadBody = (req: IncomingMessage, limit?: number) => Promise<any>;
/** The fields of a T3 thread this route reads. */
export type GateTestThread = { id: string; projectId?: string | null; worktreePath?: string | null };
/** The fields of a T3 routine task this route reads. */
export type GateTestRoutineTask = ProgressRoutineTask & {
  workspaceStrategy?: { type?: string; worktreePath?: string | null } | null;
};

const SLUG = "[a-z0-9][a-z0-9-]{0,62}";
const PATH = new RegExp(`^/api/bots/(${SLUG})/routines/([^/]+)/test-gate$`, "u");
const ROUTINE_ID = /^[\w:%.-]{1,600}$/u;
/** A JSON body around a gate script at its cap, with room for escaping. */
const BODY_LIMIT = MAX_GATE_SCRIPT_BYTES * 2 + 1024;
/** Tests running at once across every Bot. One Bot runs one at a time. */
const MAX_RUNNING = 3;

export const REMOTE_GATE_TEST = "This routine runs on another machine. Test its gate script there.";
export const BUSY_GATE_TEST = "A gate test is already running. Try again when it finishes.";
export const AMBIGUOUS_GATE_TEST = "This project is shared, so it isn't clear which Bot owns this routine.";
export const MISSING_THREAD_GATE_TEST = "Could not find the thread for the gate script.";

export function createRoutineGateTestRoutes({
  getBot,
  listBots,
  records,
  listTasks,
  listThreads,
  localEnvironmentId,
  readBody,
  requireJson,
  runGate = (options) => runGateTest(options),
  maskText,
  maskOverlapBytes,
}: {
  getBot: (slug: string) => Promise<Bot | null>;
  listBots: () => Promise<Bot[]>;
  records: () => Promise<Record<string, RoutineRecord>>;
  listTasks: () => Promise<GateTestRoutineTask[]>;
  /** This machine's T3 threads, to find the worktree of the thread a routine is bound to. */
  listThreads: () => Promise<GateTestThread[]>;
  localEnvironmentId: () => Promise<string | null>;
  readBody: ReadBody;
  requireJson: (req: IncomingMessage) => void;
  runGate?: (options: {
    script: string;
    cwd: string;
    signal: AbortSignal;
    maskText?: (text: string) => string;
    maskOverlapBytes?: number;
  }) => Promise<GateTestResult>;
  maskText?: (text: string) => string;
  /** Returns the dynamic tail-overlap byte count for secret masking (for example, secretMasker.maxSecretLength). */
  maskOverlapBytes?: () => number;
}) {
  const running = new Set<string>();
  const isDirectory = (folder: string | null | undefined) => folder
    ? fs.stat(folder).then((stat) => stat.isDirectory(), () => false)
    : Promise.resolve(false);
  const answer = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(JSON.stringify(body));
    return true;
  };
  const respond = async (req: IncomingMessage, res: ServerResponse, match: RegExpExecArray, disconnected: AbortSignal): Promise<boolean> => {
    if (req.method !== "POST") return answer(res, 405, { error: "Use POST" }, { allow: "POST" });
    try { requireJson(req); } catch { return answer(res, 415, { error: "Expected application/json" }); }
    let routineId: string;
    try { routineId = decodeURIComponent(match[2]); } catch { routineId = ""; }
    if (!ROUTINE_ID.test(routineId)) return answer(res, 400, { error: "Invalid routine id" });

    const bot = await getBot(match[1]);
    if (!bot) return answer(res, 404, { error: "Bot not found" });
    // A Bot hosted elsewhere keeps its folder there: nothing runs on this machine for it.
    const hostedOn = bot.activeEnvironmentId ?? bot.environmentId ?? "local";
    const localId = await localEnvironmentId().catch(() => null);
    if (hostedOn !== "local" && !(localId && hostedOn === localId)) return answer(res, 409, { code: "remote", error: REMOTE_GATE_TEST });

    let script: string | null;
    try {
      const body = await readBody(req, BODY_LIMIT);
      if (!body || typeof body !== "object" || Array.isArray(body)) return answer(res, 400, { error: "Expected a JSON object" });
      const raw = (body as Record<string, unknown>).script;
      if (typeof raw !== "string") return answer(res, 400, { error: "Enter a gate script to test." });
      const checked = normalizeGate(raw);
      if (checked.errors.length) return answer(res, 400, { error: checked.errors[0] });
      script = checked.gateScript;
    } catch (error) {
      const status = (error as { status?: number }).status;
      return answer(res, status === 413 ? 413 : 400, { error: status === 413 ? "The gate script is too long." : "Expected a JSON object" });
    }
    if (!script) return answer(res, 400, { error: "Enter a gate script to test." });

    let tasks: GateTestRoutineTask[];
    try { tasks = await listTasks(); }
    catch { return answer(res, 503, { error: "The routine list is unavailable. Try again in a moment." }); }
    // Only this machine's T3 is listed, so another machine's routine is never found here.
    const task = tasks.find((entry) => entry?.id === routineId);
    if (!task) return answer(res, 404, { error: "Routine not found" });
    const owner = routineOwner(task, await listBots(), (await records())[routineId]);
    if (owner === "ambiguous") return answer(res, 409, { code: "ambiguous", error: AMBIGUOUS_GATE_TEST });
    if (!owner || owner.slug !== bot.slug || (task.projectId && task.projectId !== bot.projectId)) return answer(res, 404, { error: "Routine not found" });

    // Match T3's ScheduledTaskService.checkGate cwd resolution:
    // - Bound routine: fail closed if the bound thread is missing; otherwise use its worktree when in
    //   the Bot's project and on disk, else the Bot's project folder.
    // - Unbound routine: use workspaceStrategy.worktreePath for existing_worktree when absolute and on
    //   disk, else the Bot's project folder.
    let cwd = bot.workspaceRoot;
    if (task.threadId) {
      let threads: GateTestThread[];
      try { threads = await listThreads(); }
      catch { return answer(res, 503, { error: "The thread list is unavailable. Try again in a moment." }); }
      const bound = threads.find((thread) => thread?.id === task.threadId);
      if (!bound) return answer(res, 409, { code: "missing_thread", error: MISSING_THREAD_GATE_TEST });
      if (
        typeof bot.projectId === "string" && bot.projectId.length > 0
        && bound.projectId === bot.projectId
        && typeof bound.worktreePath === "string" && isAbsolute(bound.worktreePath)
        && await isDirectory(bound.worktreePath)
      ) {
        cwd = bound.worktreePath;
      }
    } else if (
      task.workspaceStrategy?.type === "existing_worktree"
      && typeof task.workspaceStrategy.worktreePath === "string"
      && isAbsolute(task.workspaceStrategy.worktreePath)
      && await isDirectory(task.workspaceStrategy.worktreePath)
    ) {
      cwd = task.workspaceStrategy.worktreePath;
    }
    if (!cwd || !(await isDirectory(cwd))) {
      return answer(res, 409, { code: "missing_folder", error: "The Bot's folder isn't on this machine." });
    }
    // The editor that asked already went away: nobody is waiting for a verdict, so nothing runs.
    if (disconnected.aborted) { if (!res.writableEnded) res.end(); return true; }
    if (running.has(bot.slug) || running.size >= MAX_RUNNING) return answer(res, 429, { code: "busy", error: BUSY_GATE_TEST }, { "retry-after": "5" });
    running.add(bot.slug);
    try {
      // The editor that asked went away (closed, navigated, edited the script): the script stops with it.
      const overlap = maskOverlapBytes ? maskOverlapBytes() : undefined;
      return answer(res, 200, await runGate({
        script,
        cwd,
        signal: disconnected,
        ...(maskText ? { maskText } : {}),
        ...(overlap !== undefined ? { maskOverlapBytes: overlap } : {}),
      }));
    } catch {
      return answer(res, 500, { error: "The gate test couldn't run." });
    } finally {
      running.delete(bot.slug);
    }
  };
  return {
    async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
      const match = PATH.exec(url.pathname);
      if (!match) return false;
      // Watched from the start: an editor that goes away during a lookup never starts a script, and one
      // that goes away during the run stops it.
      const stop = new AbortController();
      const gone = () => { if (!res.writableFinished) stop.abort(); };
      res.once?.("close", gone);
      try {
        return await respond(req, res, match, stop.signal);
      } finally {
        res.off?.("close", gone);
      }
    },
  };
}

export type RoutineGateTestRoutes = ReturnType<typeof createRoutineGateTestRoutes>;
