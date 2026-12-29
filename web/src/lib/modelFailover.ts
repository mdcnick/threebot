// The gateway's model failover (server/model-failover.mts): what it did for a conversation or a routine.
// Loaded on demand (the chat notice and the send path import it lazily); the routine chains the gateway
// keeps are in ./routineChains.
import { FAILOVER_REASONS, readFailoverModel, type FailoverEvent, type FailoverModel } from "../../../shared/model-failover.mts";

export { exhaustedInstances } from "../../../shared/model-failover.mts";
import type { Provider } from "./types";

export type { FailoverEvent, FailoverModel };

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value : null);

/** One event from the gateway, or null when it isn't one this app understands. */
export function parseFailoverEvent(value: unknown): FailoverEvent | null {
  if (!isRecord(value)) return null;
  const from = readFailoverModel(value.from);
  const reason = FAILOVER_REASONS.find((entry) => entry === value.reason);
  if (typeof value.id !== "string" || typeof value.threadId !== "string" || typeof value.runId !== "string" || !from || !reason) return null;
  if (value.outcome !== "retried" && value.outcome !== "skipped") return null;
  const skip = ["no_candidate", "cap", "side_effects", "refused"].find((entry) => entry === value.skip) as FailoverEvent["skip"] | undefined;
  const result = ["pending", "succeeded", "failed"].find((entry) => entry === value.result) as FailoverEvent["result"] | undefined;
  return {
    id: value.id, at: text(value.at) ?? "", threadId: value.threadId, taskId: text(value.taskId), bot: text(value.bot), runId: value.runId, reason,
    error: text(value.error), from, to: readFailoverModel(value.to), source: value.source === "routine" ? "routine" : "backup",
    hop: typeof value.hop === "number" ? value.hop : 1, mode: value.mode === "continue" || value.mode === "resend" ? value.mode : null,
    outcome: value.outcome, ...(skip ? { skip } : {}), result: result ?? null,
  };
}

/** The newest decisions for one local conversation or routine, newest first. */
export async function failoverEvents(scope: { thread?: string; task?: string }, signal?: AbortSignal): Promise<FailoverEvent[]> {
  const query = new URLSearchParams();
  if (scope.thread) query.set("thread", scope.thread);
  if (scope.task) query.set("task", scope.task);
  query.set("limit", "5");
  const response = await fetch(`/api/model-failover?${query}`, { cache: "no-store", signal });
  // An older gateway has no failover: nothing to show.
  if (response.status === 404) return [];
  if (!response.ok) throw new Error("Couldn't read model failover history");
  const body = await response.json() as { events?: unknown };
  return Array.isArray(body.events) ? body.events.flatMap((event) => parseFailoverEvent(event) ?? []) : [];
}

/** A model as the picker names it: its name, and its provider when that tells two apart. */
export function failoverModelLabel(ref: FailoverModel, providers: readonly Provider[]): string {
  const provider = providers.find((entry) => entry.instanceId === ref.instanceId);
  const model = provider?.models.find((entry) => entry.slug === ref.model);
  const name = model?.name ?? ref.model;
  return provider && !name.toLowerCase().includes(provider.displayName.toLowerCase()) ? `${name} (${provider.displayName})` : name;
}

/**
 * The backup a send should use instead of the conversation's model, before it fails: only when T3's
 * usage windows say the model's account is used up, the backup is another account, and that account
 * isn't used up as well. The gateway still catches a turn that fails anyway.
 */
export function proactiveBackup(current: FailoverModel | null | undefined, backup: FailoverModel | null | undefined, exhausted: ReadonlySet<string>): FailoverModel | null {
  if (!current || !backup) return null;
  if (!exhausted.has(current.instanceId)) return null;
  if (backup.instanceId === current.instanceId || exhausted.has(backup.instanceId)) return null;
  return backup;
}
