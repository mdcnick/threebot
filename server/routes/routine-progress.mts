// A routine's progress note, read and cleared from the app: `GET|DELETE /api/bots/<slug>/routines/<id>/progress`.
// The note names a file in the Bot's folder, so a request proves the Bot and the routine first: a routine
// that is ambiguous or another Bot's is refused, and a Bot hosted on another machine is never read here.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Bot } from "../main-bot.mts";
import { clearRoutineProgress, inspectRoutineProgress } from "../routine-progress.mts";
import { routineOwner, type RoutineRecord } from "../routine-alerts.mts";
import { isRoutineRunning } from "../../shared/routine-status.mts";

/** The parts of a T3 scheduled task this route reads: whose it is, and whether a run is in progress. */
export type ProgressRoutineTask = {
  id: string;
  projectId?: string | null;
  threadId?: string | null;
  lastRunStatus?: string | null;
  lastRunQueued?: boolean;
  lastRunInProgress?: boolean;
};

type ReadBody = (req: IncomingMessage, limit?: number) => Promise<any>;

const SLUG = "[a-z0-9][a-z0-9-]{0,62}";
const PATH = new RegExp(`^/api/bots/(${SLUG})/routines/([^/]+)/progress$`, "u");
const ROUTINE_ID = /^[\w:%.-]{1,600}$/u;

/** Copy a screen reader or the user reads; also the DELETE answer. */
export const REMOTE_PROGRESS = "The progress note is on the Bot's machine and isn't available here.";
export const RUNNING_PROGRESS = "A run is in progress. You can clear the note when it finishes.";
export const AMBIGUOUS_PROGRESS = "This project is shared, so it isn't clear which Bot owns this routine.";
export const CONFLICT_PROGRESS = "A newer progress note was saved. Reload and review it before clearing.";

/**
 * `getBot`, `listBots` and `records` answer ownership exactly as the app does (see routineOwner), so the
 * screen and this route never disagree about whose note it is. `listTasks` is T3's current routine list.
 */
export function createRoutineProgressRoutes({
  getBot,
  listBots,
  records,
  listTasks,
  localEnvironmentId,
  readBody,
}: {
  getBot: (slug: string) => Promise<Bot | null>;
  listBots: () => Promise<Bot[]>;
  records: () => Promise<Record<string, RoutineRecord>>;
  listTasks: () => Promise<ProgressRoutineTask[]>;
  localEnvironmentId: () => Promise<string | null>;
  readBody: ReadBody;
}) {
  const answer = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(JSON.stringify(body));
    return true;
  };
  return {
    async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
      const match = PATH.exec(url.pathname);
      if (!match) return false;
      if (req.method !== "GET" && req.method !== "DELETE") return answer(res, 405, { error: "Use GET or DELETE" }, { allow: "GET, DELETE" });
      let routineId: string;
      try { routineId = decodeURIComponent(match[2]); } catch { routineId = ""; }
      if (!ROUTINE_ID.test(routineId)) return answer(res, 400, { error: "Invalid routine id" });
      const bot = await getBot(match[1]);
      if (!bot) return answer(res, 404, { error: "Bot not found" });
      // A Bot hosted elsewhere keeps its folder and notes there: this machine answers without touching disk.
      const hostedOn = bot.activeEnvironmentId ?? bot.environmentId ?? "local";
      const localId = await localEnvironmentId().catch(() => null);
      const local = hostedOn === "local" || (!!localId && hostedOn === localId);
      if (!local) {
        return req.method === "GET"
          ? answer(res, 200, { available: false, reason: "remote" })
          : answer(res, 409, { code: "remote", message: REMOTE_PROGRESS });
      }

      let tasks: ProgressRoutineTask[];
      try { tasks = await listTasks(); }
      catch { return answer(res, 503, { error: "The routine list is unavailable. Try again in a moment." }); }
      const task = tasks.find((entry) => entry?.id === routineId);
      if (!task) return answer(res, 404, { error: "Routine not found" });
      const owner = routineOwner(task, await listBots(), (await records())[routineId]);
      if (owner === "ambiguous") return answer(res, 409, { code: "ambiguous", message: AMBIGUOUS_PROGRESS });
      // Never read or clear another Bot's note, even when the routine's project matches.
      if (!owner || owner.slug !== bot.slug || (task.projectId && task.projectId !== bot.projectId)) return answer(res, 404, { error: "Routine not found" });

      if (req.method === "GET") {
        try {
          const note = await inspectRoutineProgress({ botDir: bot.workspaceRoot, routineId });
          return answer(res, 200, { available: true, ...note });
        } catch {
          return answer(res, 500, { error: "The progress note couldn't be read." });
        }
      }

      if (isRoutineRunning(task)) return answer(res, 409, { code: "running", message: RUNNING_PROGRESS });
      let expectedUpdatedAt: string | null | undefined;
      try {
        const body = await readBody(req, 16_384);
        if (body !== undefined && body !== null && (typeof body !== "object" || Array.isArray(body))) return answer(res, 400, { error: "Expected a JSON object" });
        const raw = (body as Record<string, unknown> | null | undefined)?.expectedUpdatedAt;
        if (raw !== undefined && raw !== null && (typeof raw !== "string" || Number.isNaN(Date.parse(raw)))) return answer(res, 400, { error: "expectedUpdatedAt must be a date or null" });
        expectedUpdatedAt = raw as string | null | undefined;
      } catch {
        return answer(res, 400, { error: "Expected a JSON object" });
      }
      try {
        const cleared = await clearRoutineProgress({ botDir: bot.workspaceRoot, routineId, expectedUpdatedAt });
        if (!cleared.ok) return answer(res, 409, { code: cleared.code, updatedAt: cleared.updatedAt, message: CONFLICT_PROGRESS });
        return answer(res, 200, { available: true, cleared: true });
      } catch {
        return answer(res, 500, { error: "The progress note couldn't be cleared." });
      }
    },
  };
}

export type RoutineProgressRoutes = ReturnType<typeof createRoutineProgressRoutes>;
