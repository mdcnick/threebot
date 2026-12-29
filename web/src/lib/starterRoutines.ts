// The quickstart's ready-made routines and how one becomes a routine for a Bot. Apart from quickstart.ts
// (the checklist the Bot list shows) so the routine code loads only with the routine dialog.
import { isLocalBot, routineInput, type RoutineInput } from "./routines";
import { ownBots } from "./quickstart";
import type { Bot, ThreadShell } from "./types";

// ---------- the starter routines ----------

export type StarterRoutine = {
  id: "morning-briefing" | "news-digest" | "weekly-review";
  title: string;
  blurb: string;
  /** 0 is Sunday; none means every day. */
  weekdays?: number[];
  timeOfDay: string;
  /** Asks for a topic, which the prompt then names. */
  topic?: { label: string; placeholder: string; fallback: string };
  prompt: (topic: string) => string;
};

export const STARTER_ROUTINES: readonly StarterRoutine[] = [
  {
    id: "morning-briefing",
    title: "Morning briefing",
    blurb: "A short plan for your day, every weekday morning.",
    weekdays: [1, 2, 3, 4, 5],
    timeOfDay: "08:00",
    prompt: () => [
      "Write my short morning briefing.",
      "Start with today's date. Then list anything I asked you to remember or follow up on (check your memory and our recent conversation). Then suggest three priorities for today and ask me what my top one is.",
      "Keep it under 150 words. If we haven't talked yet, say hello, tell me in two lines what you can do for me each morning, and ask what I'm working on.",
    ].join("\n\n"),
  },
  {
    id: "news-digest",
    title: "Daily news digest",
    blurb: "The day's top stories on a topic you pick.",
    timeOfDay: "08:30",
    topic: { label: "Topic", placeholder: "AI and technology", fallback: "AI and technology" },
    prompt: (topic) => [
      `Search the web for the five most important news stories about ${topic} from the last 24 hours.`,
      "Give one line per story with its source link, most important first, then one sentence on what it means for me.",
      "Keep it under 200 words. If you can't search the web, say so and tell me how to turn it on.",
    ].join("\n\n"),
  },
  {
    id: "weekly-review",
    title: "Weekly review",
    blurb: "Wrap up the week and plan the next, every Friday.",
    weekdays: [5],
    timeOfDay: "16:00",
    prompt: () => [
      "Help me wrap up the week.",
      "Summarize what we worked on together this week, what's still open, and anything I said I'd do. Then suggest three priorities for next week.",
      "Keep it under 200 words. If we haven't talked much yet, ask me three short questions about my week instead.",
    ].join("\n\n"),
  },
];
export const starterRoutineById = (id: string): StarterRoutine => STARTER_ROUTINES.find((routine) => routine.id === id) ?? STARTER_ROUTINES[0];

/** A Bot a starter routine can go to: it has a project and a chat on this machine. Primary Bots first. */
export function routineReadyBots(bots: Record<string, Bot>, machines?: Parameters<typeof isLocalBot>[1]): Bot[] {
  return ownBots(bots)
    .filter((bot) => !!bot.projectId && !!bot.mainThreadId && isLocalBot(bot, machines))
    .sort((a, b) => Number(b.primary) - Number(a.primary));
}

const RUNTIME_MODES = new Set<RoutineInput["runtimeMode"]>(["approval-required", "auto-accept-edits", "full-access", "auto"]);

/**
 * The routine to save: on, posting in the Bot's chat, on the Bot's chat model and with the same autonomy as
 * its chat (a new routine otherwise waits for approval on every step, which would stall a first run).
 */
export function starterRoutineInput({ starter, bot, thread, timeOfDay, topic, commandId }: {
  starter: StarterRoutine; bot: Bot; thread: ThreadShell | undefined; timeOfDay: string; topic: string; commandId: string;
}): RoutineInput {
  const subject = topic.trim().slice(0, 120) || starter.topic?.fallback || "";
  const title = starter.topic && subject !== starter.topic.fallback ? `${starter.title}: ${subject}` : starter.title;
  const schedule = { type: "fixed_time" as const, timeOfDay, ...(starter.weekdays ? { weekdays: starter.weekdays } : {}) };
  const input = routineInput({ bot, title, prompt: starter.prompt(subject), schedule, commandId });
  const mode = thread?.runtimeMode as RoutineInput["runtimeMode"] | undefined;
  return { ...input, enabled: true, runtimeMode: mode && RUNTIME_MODES.has(mode) ? mode : "auto" };
}
