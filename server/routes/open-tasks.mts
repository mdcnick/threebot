// Per-Bot open-tasks HTTP routes for the UI:
// - `GET /api/bots/:slug/open-tasks` — returns `{ tasks }` (active & paused by default)
// - `PATCH /api/bots/:slug/open-tasks/:id` — updates `status`, `title`, `lastVerified`, or `nextStep`
// Mounted inside `authenticatedHandlers` in `server/gateway.mts` (behind session auth + same-origin checks).
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Bot } from "../main-bot.mts";
import {
  assertSafeOpenTasksDir,
  OpenTaskConflictError,
  OpenTaskValidationError,
  patchOpenTask,
  readOpenTasks,
  safeOpenTaskId,
} from "../open-tasks.mts";

type ReadBody = (req: IncomingMessage, limit?: number) => Promise<any>;

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const LIST_PATH = /^\/api\/bots\/([^/]+)\/open-tasks$/u;
const ITEM_PATH = /^\/api\/bots\/([^/]+)\/open-tasks\/([^/]+)$/u;

export const REMOTE_OPEN_TASKS = "Open tasks are on the Bot's machine and aren't available here.";

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function createOpenTasksRoutes({
  stateDir,
  getBot,
  getInstanceId,
  localEnvironmentId,
  readBody,
  requireJson,
}: {
  stateDir: string;
  getBot: (slug: string) => Promise<Bot | null>;
  getInstanceId?: (botSlug: string) => string;
  localEnvironmentId: () => Promise<string | null>;
  readBody: ReadBody;
  requireJson?: (req: IncomingMessage) => void;
}) {
  const answer = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(JSON.stringify(body));
    return true;
  };

  async function isHostedLocally(bot: Bot): Promise<boolean> {
    const hostedOn = bot.activeEnvironmentId ?? bot.environmentId ?? "local";
    if (hostedOn === "local") return true;
    const localId = await localEnvironmentId().catch(() => null);
    return Boolean(localId && hostedOn === localId);
  }

  return {
    async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
      const listMatch = LIST_PATH.exec(url.pathname);
      if (listMatch) {
        if (req.method !== "GET") return answer(res, 405, { error: "Use GET" }, { allow: "GET" });
        const slug = decodeSegment(listMatch[1]);
        if (!slug || !SLUG.test(slug)) return answer(res, 400, { error: "Invalid bot slug" });
        const bot = await getBot(slug);
        if (!bot) return answer(res, 404, { error: "Bot not found" });
        const instanceId = getInstanceId?.(bot.slug);
        if (!(await isHostedLocally(bot))) {
          return answer(res, 200, { tasks: [], available: false, reason: "remote" });
        }
        const includeClosed = url.searchParams.get("includeClosed") === "1" || url.searchParams.get("includeClosed") === "true";
        try {
          await assertSafeOpenTasksDir(stateDir, bot.workspaceRoot);
          const tasks = await readOpenTasks(stateDir, bot.slug, { includeClosed, instanceId });
          return answer(res, 200, { tasks });
        } catch {
          return answer(res, 500, { error: "Open tasks couldn't be read." });
        }
      }

      const itemMatch = ITEM_PATH.exec(url.pathname);
      if (!itemMatch) return false;
      if (req.method !== "PATCH") return answer(res, 405, { error: "Use PATCH" }, { allow: "PATCH" });

      const slug = decodeSegment(itemMatch[1]);
      if (!slug || !SLUG.test(slug)) return answer(res, 400, { error: "Invalid bot slug" });
      const rawId = decodeSegment(itemMatch[2]);
      let taskId: string;
      try {
        if (!rawId || rawId.includes("/") || rawId.includes("\\") || rawId.includes("..")) {
          return answer(res, 400, { error: "Invalid task id" });
        }
        taskId = safeOpenTaskId(rawId);
      } catch (error) {
        return answer(res, 400, { error: error instanceof Error ? error.message : "Invalid task id" });
      }

      const bot = await getBot(slug);
      if (!bot) return answer(res, 404, { error: "Bot not found" });
      // Capture instanceId immediately at initial Bot lookup BEFORE any await (including local-host check
      // and readBody) so a delete+recreate during those awaits is rejected inside the store lock.
      const instanceId = getInstanceId?.(bot.slug);
      if (!(await isHostedLocally(bot))) {
        return answer(res, 409, { code: "remote", error: REMOTE_OPEN_TASKS });
      }

      if (requireJson) requireJson(req);

      let body: Record<string, unknown>;
      try {
        const parsed = await readBody(req, 16_384);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return answer(res, 400, { error: "Expected a JSON object" });
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return answer(res, 400, { error: "Expected a JSON object" });
      }

      try {
        await assertSafeOpenTasksDir(stateDir, bot.workspaceRoot);
        const verifyInstance = getInstanceId && instanceId
          ? () => getInstanceId(bot.slug) === instanceId
          : undefined;
        const updated = await patchOpenTask(
          stateDir,
          bot.slug,
          taskId,
          {
            status: body.status,
            title: body.title,
            lastVerified: body.lastVerified,
            nextStep: body.nextStep,
            reopen: body.reopen,
            expectedUpdatedAt: body.expectedUpdatedAt,
          },
          { instanceId, verifyInstance },
        );
        if (!updated) return answer(res, 404, { error: "Task not found" });
        return answer(res, 200, { task: updated.task, tasks: updated.tasks });
      } catch (error) {
        if (error instanceof OpenTaskConflictError) {
          return answer(res, 409, { code: error.code, error: error.message });
        }
        if (error instanceof OpenTaskValidationError) {
          return answer(res, 400, { error: error.message });
        }
        return answer(res, 500, { error: "Open tasks couldn't be updated." });
      }
    },
  };
}

export type OpenTasksRoutes = ReturnType<typeof createOpenTasksRoutes>;
