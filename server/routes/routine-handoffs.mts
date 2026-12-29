// Routine Bot handoffs for the app: `GET /api/routine-handoffs?routineId=<id>` (one routine's groups,
// for Routines) and `GET /api/routine-handoffs?bot=<slug>` (groups a Bot sent or received, for its
// Activity). Both filters together narrow to one Bot's groups for that routine. Read-only, mounted
// behind session auth in `server/gateway.mts`. The ledger is this gateway's own (handoffs only run
// between Bots hosted here); groups left by a deleted or recreated Bot are never returned.
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  groupMatchesBots,
  HandoffValidationError,
  listRoutineHandoffs,
  publicHandoff,
  routineHandoffsFor,
  safeHandoffBotSlug,
  safeHandoffRoutineId,
  type HandoffGroup,
  type HandoffStore,
} from "../routine-handoffs.mts";
import type { Bot } from "../main-bot.mts";

const PATH = "/api/routine-handoffs";
/** The newest groups one answer carries (the ledger keeps at most 300 in all). */
const MAX_GROUPS = 200;

/** What the screen needs to draw and link a Bot; nothing from its folder or settings. */
export function handoffBotSummary(bot: Bot) {
  const text = (value: unknown) => (typeof value === "string" && value.length <= 2048 ? value : undefined);
  return {
    slug: bot.slug,
    name: bot.name,
    color: bot.color,
    shape: bot.shape,
    material: text(bot.material),
    avatarImage: text(bot.avatarImage),
    avatarPetdex: text(bot.avatarPetdex),
    avatarAnimation: text(bot.avatarAnimation),
    mainThreadId: bot.mainThreadId,
    environmentId: bot.activeEnvironmentId ?? bot.environmentId ?? "local",
  };
}

export function createRoutineHandoffRoutes({
  store,
  listBots,
  instanceOf,
}: {
  store: HandoffStore;
  listBots: () => Promise<Bot[]>;
  instanceOf?: (slug: string) => string | undefined;
}) {
  const answer = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(JSON.stringify(body));
    return true;
  };
  return {
    async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
      if (url.pathname !== PATH) return false;
      if (req.method !== "GET") return answer(res, 405, { error: "Use GET" }, { allow: "GET" });
      const rawRoutine = url.searchParams.get("routineId");
      const rawBot = url.searchParams.get("bot");
      if (!rawRoutine && !rawBot) return answer(res, 400, { error: "Pass routineId or bot." });
      let routineId: string | null = null;
      let botSlug: string | null = null;
      try {
        if (rawRoutine) routineId = safeHandoffRoutineId(rawRoutine);
        if (rawBot) botSlug = safeHandoffBotSlug(rawBot);
      } catch (error) {
        return answer(res, 400, { error: error instanceof HandoffValidationError ? error.message : "Invalid query" });
      }
      try {
        const bots = await listBots();
        const bySlug = new Map(bots.map((bot) => [bot.slug, bot]));
        if (botSlug && !bySlug.has(botSlug)) return answer(res, 404, { error: "Bot not found" });
        const identity = (slug: string) => {
          const bot = bySlug.get(slug);
          if (!bot) return null;
          const instance = instanceOf?.(slug);
          return { slug, name: bot.name, ...(instance ? { instance } : {}) };
        };
        const isLive = (group: HandoffGroup) => groupMatchesBots(group, identity(group.originBotSlug), identity(group.recipientBotSlug));
        const groups = botSlug
          ? await listRoutineHandoffs(store, botSlug, { role: "all", ...(routineId ? { routineId } : {}) }, isLive)
          : await routineHandoffsFor(store, routineId!, isLive);
        const shown = groups.slice(0, MAX_GROUPS);
        const involved = new Set(shown.flatMap((group) => [group.originBotSlug, group.recipientBotSlug]));
        return answer(res, 200, {
          handoffs: shown.map(publicHandoff),
          bots: Object.fromEntries([...involved].map((slug) => [slug, handoffBotSummary(bySlug.get(slug)!)])),
        });
      } catch {
        return answer(res, 500, { error: "Routine handoffs couldn't be read." });
      }
    },
  };
}

export type RoutineHandoffRoutes = ReturnType<typeof createRoutineHandoffRoutes>;
