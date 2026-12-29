// The Day-1 quickstart's rules, kept apart from its card and dialog so they're easy to test. A new install
// sees one small checklist at the foot of the Bot list (connect T3 Code and an AI account, meet a first Bot,
// give it a first routine) until it's done or dismissed. The routine step is one click: a ready-made
// routine is created for the Bot, posting in its chat, and run once right away so the user sees it work.
// Established installs never see it: more than two Bots, the first Bot older than two weeks, or a routine of
// the user's own already, and it stays away.
import type { Bot, ScheduledTask } from "./types";
import { hasOwnRoutine } from "./valueSignals";

export const QUICKSTART_DISMISSED_KEY = "threebot:quickstart-dismissed";
/** An install whose first Bot is older than this isn't new: no checklist there. */
export const QUICKSTART_FRESH_MS = 14 * 24 * 60 * 60 * 1000;
/** More Bots than this and the user has found their way: no checklist. */
export const QUICKSTART_MAX_BOTS = 2;

export function quickstartDismissed(): boolean {
  try { return localStorage.getItem(QUICKSTART_DISMISSED_KEY) === "1"; } catch { return false; }
}
export function dismissQuickstart() {
  try { localStorage.setItem(QUICKSTART_DISMISSED_KEY, "1"); } catch { /* Private mode: it may show again. */ }
}

export type QuickstartStepId = "connect" | "bot" | "routine";
export type QuickstartStep = { id: QuickstartStepId; label: string; done: boolean };

/** The user's own Bots: hidden ones and archived copies don't count. */
export const ownBots = (bots: Record<string, Bot>) => Object.values(bots).filter((bot) => !bot.hidden);

export function quickstartSteps({ connected, bots, tasks }: { connected: boolean; bots: Record<string, Bot>; tasks: readonly ScheduledTask[] }): QuickstartStep[] {
  return [
    { id: "connect", label: "Connect T3 Code and an AI account", done: connected },
    { id: "bot", label: "Meet your first Bot", done: ownBots(bots).length > 0 },
    { id: "routine", label: "Give it a daily routine", done: hasOwnRoutine(bots, tasks) },
  ];
}

/**
 * Whether the checklist shows. Waits for the routine list so it never flashes on a returning user, and stays
 * away for good once every step is done, once dismissed, or on an install that isn't new.
 */
export function quickstartVisible({ bots, tasks, tasksLoaded, dismissed, now = Date.now() }: {
  bots: Record<string, Bot>; tasks: readonly ScheduledTask[]; tasksLoaded: boolean; dismissed: boolean; now?: number;
}): boolean {
  if (dismissed) return false;
  const list = ownBots(bots);
  if (list.length > QUICKSTART_MAX_BOTS) return false;
  if (list.length > 0 && !tasksLoaded) return false;
  const oldest = Math.min(...list.map((bot) => Date.parse(bot.createdAt)).filter(Number.isFinite));
  if (Number.isFinite(oldest) && now - oldest > QUICKSTART_FRESH_MS) return false;
  return !hasOwnRoutine(bots, tasks);
}
