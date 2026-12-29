import { isArchivedBot } from "../lib/sideChats";
import { botTopics, type Topic } from "../lib/topics";
import type { Bot } from "../lib/types";
import { linkedOnly } from "./authSlice";
import { botMainThreadKey } from "./botsSlice";
import { get, type State } from "./context";

export type BotTopics = { topics: Topic[]; /** Their store keys. */ keys: ReadonlySet<string>; /** Waiting on loadRoutineOrigins. */ unchecked: string[] };
const NONE: BotTopics = { topics: [], keys: new Set(), unchecked: [] };
const kept = new Map<string, { inputs: unknown[]; value: BotTopics }>();

/**
 * The one answer to "is this conversation a topic of this Bot?", for the list and for every place that shows the
 * conversation. The same inputs give the same object, so it can be a store selector. Archived Bots have none, and
 * neither has a machine reached only through T3's link: what the store holds of it is what an earlier pairing left.
 */
export function topicsOf(bot: Bot, s: State = get()): BotTopics {
  if (isArchivedBot(s.bots, bot) || linkedOnly(botMainThreadKey(bot))) return NONE;
  const settlesQuiet = s.settings?.beta?.settleBotThreads === true;
  const inputs = [bot, s.threads, s.tasks, s.rooms, s.routineOrigins, settlesQuiet, s.bots, s.historicalBots];
  const last = kept.get(bot.slug);
  if (last?.inputs.every((input, index) => input === inputs[index])) return last.value;
  const mains = new Set([...Object.values(s.bots), ...Object.values(s.historicalBots)].flatMap((other) => botMainThreadKey(other) ?? []));
  const { topics, unchecked } = botTopics(bot, { threads: s.threads, tasks: s.tasks, rooms: s.rooms, origins: s.routineOrigins, settlesQuiet, mains });
  const value = topics.length || unchecked.length ? { topics, keys: new Set(topics.map((topic) => topic.key)), unchecked } : NONE;
  kept.set(bot.slug, { inputs, value });
  return value;
}
