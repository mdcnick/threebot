import type { TidyFrequency } from "./memory";
import type { Bot, ScheduledTask } from "./types";

/** The title T3 stores for the routine; the link is normally the id in bot.json. */
export const MEMORY_TIDY_TITLE = "Tidy memory";

export type TidyState = TidyFrequency | "custom";

/** The linked routine, or one made before the id was stored. */
export function findTidyTask(bot: Bot, tasks: ScheduledTask[]): ScheduledTask | undefined {
  const linked = typeof bot.memoryTidyRoutineId === "string" ? bot.memoryTidyRoutineId : null;
  return tasks.find((task) => task.id === linked)
    ?? tasks.find((task) => task.title === MEMORY_TIDY_TITLE && task.projectId === bot.projectId);
}

/** Off when paused; weekly and nightly are the two presets; anything else is shown as custom. */
export function tidyState(task: ScheduledTask | undefined): TidyState {
  if (!task?.enabled) return "off";
  if (task.schedule.type !== "fixed_time") return "custom";
  const days = task.schedule.weekdays;
  if (Array.isArray(days) && days.length === 1 && days[0] === 1) return "weekly";
  if (!Array.isArray(days) || days.length === 0 || days.length === 7) return "nightly";
  return "custom";
}

const TIME_OF_DAY = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** Valid HH:MM time from a tidy routine's schedule (normalizing H:MM), or null when missing/non-fixed. */
export function tidyScheduleTime(schedule: unknown): string | null {
  if (!schedule || typeof schedule !== "object") return null;
  const s = schedule as { type?: unknown; timeOfDay?: unknown };
  if (s.type !== undefined && s.type !== "fixed_time") return null;
  if (typeof s.timeOfDay !== "string") return null;
  const match = TIME_OF_DAY.exec(s.timeOfDay.trim());
  return match ? `${match[1]!.padStart(2, "0")}:${match[2]}` : null;
}

export function tidyScheduleText(state: TidyState, task?: ScheduledTask): string {
  const time = tidyScheduleTime(task?.schedule);
  if (state === "weekly") return time ? `Mondays at ${time}` : "Mondays";
  if (state === "nightly") return time ? `Every night at ${time}` : "Every night";
  if (state === "custom") return "On its own schedule";
  return "Only when you ask";
}
