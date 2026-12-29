// The optional routine that keeps a Bot's memory file tidy. T3 owns scheduled tasks; this module
// only writes one through the existing RPC, with a dedicated conversation so a run never touches
// the Bot's chat or re-reads it.
import { createHash, randomUUID } from "node:crypto";
import type { Bot } from "./main-bot.mts";
import { MEMORY_LIMITS } from "./memory.mts";
import type { T3Client } from "./t3rpc.mts";

/** Only the two RPC calls this module needs, so a fake client is a fake client. */
type RoutineClient = Pick<T3Client, "stream" | "call">;

export const MEMORY_TIDY_TITLE = "Tidy memory";

export function memoryTidyPrompt(bot: Pick<Bot, "adopted">): string {
  const folder = bot.adopted ? ".bot/memory" : "memory";
  return `Tidy your memory now. Work only inside your \`${folder}/\` folder and answer with one short paragraph.

1. Read \`${folder}/MEMORY.md\`, \`${folder}/log.md\`, and \`${folder}/tombstones.json\` if present. The tombstones contain removed lines: never restore or repeat them.
2. Keep \`MEMORY.md\` inside the snapshot budget: ${MEMORY_LIMITS.snapshotBotLines} lines and ${MEMORY_LIMITS.snapshotBotChars.toLocaleString("en-US")} characters. The gateway copies only that much into a fresh session, so anything past it is invisible. Count by reading the file; do not run shell commands.
3. Near the budget, move detailed sections verbatim into \`${folder}/notes/<topic>.md\`, preserving existing note content. Leave a concise one-line pointer in MEMORY.md: "Fact summary → ${folder}/notes/<topic>.md". Read relevant notes before changing them.
4. Review past-dated future items: change them to past tense only when the date and wording support that, without assuming the event happened. Leave uncertain items for the user.
5. Preserve unique facts and the user's wording, except for the date review above. Move details only after preserving them in the note; list duplicates or contradictions for the user to decide. Never restore something the user asked you to forget.
6. Report the final line and character count, what you moved or reviewed, and anything left for the user to decide. If nothing changed, say so in one line.`;
}

export const MEMORY_TIDY_PROMPT = memoryTidyPrompt({ adopted: false });

export type MemoryTidyFrequency = "off" | "weekly" | "nightly";

export type MemoryTidyTask = {
  id: string;
  title: string;
  enabled: boolean;
  threadId: string | null;
  threadMode?: string;
  schedule: { type: string; timeOfDay?: string; weekdays?: number[]; [key: string]: unknown };
  projectId: string;
  /** Present on T3's task; kept so a frequency change does not reset a model chosen for the tidy. */
  modelSelection?: unknown;
  lastRunAt?: string | null;
  lastRunStatus?: string | null;
  lastRunError?: string | null;
  lastRunQueued?: boolean;
  lastRunInProgress?: boolean;
};

type RpcTask = Partial<MemoryTidyTask> & { id?: string; [key: string]: unknown };

/** T3 exposes routines as a subscription, not a list RPC. Take the first snapshot and cancel it. */
export async function listScheduledTasks(client: RoutineClient, timeoutMs = 5_000): Promise<MemoryTidyTask[]> {
  return await new Promise((resolve, reject) => {
    let settled = false;
    let stream: { cancel: () => void; done: Promise<unknown> } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error: Error | null, tasks?: MemoryTidyTask[]) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      stream?.cancel();
      if (error) reject(error);
      else resolve(tasks ?? []);
    };
    stream = client.stream("scheduledTasks.subscribe", {}, (event: { tasks?: RpcTask[] }) => {
      if (!Array.isArray(event?.tasks)) return;
      finish(null, event.tasks.filter((task): task is MemoryTidyTask => typeof task?.id === "string"));
    });
    timer = setTimeout(() => finish(new Error("T3 did not send the routine list in time.")), timeoutMs);
    stream.done.catch((error) => finish(error instanceof Error ? error : new Error(String(error))));
  });
}

/** The linked routine first; then a title match, for a Bot from before the link was stored. */
export async function findMemoryTidy(client: RoutineClient, bot: Bot): Promise<MemoryTidyTask | null> {
  const tasks = await listScheduledTasks(client);
  const linked = typeof bot.memoryTidyRoutineId === "string" ? bot.memoryTidyRoutineId : null;
  return tasks.find((task) => task.id === linked)
    ?? tasks.find((task) => task.title === MEMORY_TIDY_TITLE && task.projectId === bot.projectId)
    ?? null;
}

const LEGACY_TIDY_TIME = "03:30";
const TIDY_WINDOW_START = 3 * 60; // 03:00, server clock
const TIDY_WINDOW_MINUTES = 90;   // 03:00–04:29 (avoids DST jump hour 02:00–02:59)
const TIME_OF_DAY = /^([01]?\d|2[0-3]):([0-5]\d)$/;

function normalizeTimeOfDay(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = TIME_OF_DAY.exec(value.trim());
  return match ? `${match[1]!.padStart(2, "0")}:${match[2]}` : null;
}

/** Deterministic server-clock HH:MM in 03:00–04:29 so multi-Bot installs don't stampede at once. */
export function memoryTidyTime(bot: Pick<Bot, "projectId" | "slug">): string {
  const digest = createHash("sha256").update(`${bot.projectId}:${bot.slug}`).digest();
  const total = TIDY_WINDOW_START + (digest.readUInt32BE(0) % TIDY_WINDOW_MINUTES);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

export function memoryTidySchedule(
  frequency: Exclude<MemoryTidyFrequency, "off">,
  timeOfDay: string = LEGACY_TIDY_TIME,
): { type: "fixed_time"; timeOfDay: string; weekdays?: number[] } {
  return { type: "fixed_time", timeOfDay, ...(frequency === "weekly" ? { weekdays: [1] } : {}) };
}

/**
 * Off pauses the routine and keeps it, so the chosen time survives. Weekly and nightly create it
 * once and then edit that same task; a bound routine keeps its conversation across edits.
 */
export async function setMemoryTidy({ client, bot, frequency, modelSelection }: {
  client: RoutineClient;
  bot: Bot;
  frequency: MemoryTidyFrequency;
  modelSelection: unknown;
}): Promise<{ task: MemoryTidyTask | null; created: boolean }> {
  const existing = await findMemoryTidy(client, bot);
  if (frequency === "off") {
    if (!existing) return { task: null, created: false };
    const response = await client.call("scheduledTasks.setEnabled", { id: existing.id, enabled: false });
    return { task: (response?.task ?? existing) as MemoryTidyTask, created: false };
  }
  if (!modelSelection) throw new Error("Pick a model for this Bot first.");
  // Keep a user-chosen fixed time across frequency changes; assign the per-Bot staggered time for
  // new tasks, legacy 03:30 presets, or non-fixed/invalid schedules.
  const normalizedExisting = existing?.schedule?.type === "fixed_time" ? normalizeTimeOfDay(existing.schedule.timeOfDay) : null;
  const existingTime = normalizedExisting && normalizedExisting !== LEGACY_TIDY_TIME ? normalizedExisting : null;
  const response = await client.call("scheduledTasks.upsert", {
    ...(existing ? { id: existing.id, requireExisting: true } : {}),
    commandId: randomUUID(),
    title: MEMORY_TIDY_TITLE,
    prompt: memoryTidyPrompt(bot),
    enabled: true,
    schedule: memoryTidySchedule(frequency, existingTime ?? memoryTidyTime(bot)),
    projectId: bot.projectId,
    // The first run launches the dedicated thread; fresh_session starts later runs in a new
    // provider session there, so the routine never grows a context and never reads the Bot's chat.
    threadId: existing?.threadId ?? null,
    threadMode: existing?.threadMode ?? "fresh_session",
    workspaceStrategy: { type: "root" },
    // A model chosen for this routine wins over the Bot's current one; changing the frequency is not
    // a request to change the model.
    modelSelection: existing?.modelSelection ?? modelSelection,
    // It only edits files inside memory/. Commands still ask; no need for full access.
    runtimeMode: "auto-accept-edits",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
  });
  const task = response?.task as RpcTask | undefined;
  if (!task || typeof task.id !== "string") throw new Error("T3 did not return the saved routine.");
  return { task: task as MemoryTidyTask, created: !existing };
}
