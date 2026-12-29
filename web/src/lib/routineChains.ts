// The per-routine fallback chains the gateway keeps while T3 Code doesn't store them itself
// (server/routine-fallbacks.mts). Small on purpose: routines and the store use it from the core shell.
import { readFailoverModel } from "../../../shared/model-failover.mts";
import type { RoutineModelRef } from "../../../shared/routine-advanced.mts";

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Every chain the gateway keeps, by routine id. */
export async function gatewayRoutineChains(signal?: AbortSignal): Promise<Record<string, RoutineModelRef[]>> {
  const response = await fetch("/api/routine-fallbacks", { cache: "no-store", signal });
  if (response.status === 404) return {};
  if (!response.ok) throw new Error("Couldn't read routine fallback models");
  const body = await response.json() as { tasks?: unknown };
  const out: Record<string, RoutineModelRef[]> = {};
  if (isRecord(body.tasks)) {
    for (const [id, record] of Object.entries(body.tasks)) {
      const chain = isRecord(record) && Array.isArray(record.fallbackModels) ? record.fallbackModels.flatMap((entry) => { const ref = readFailoverModel(entry); return ref ? [{ instanceId: ref.instanceId, model: ref.model }] : []; }) : [];
      if (chain.length) out[id] = chain;
    }
  }
  return out;
}

/** Replaces a routine's chain on the gateway; an empty chain removes it. Returns what was stored. */
export async function saveGatewayRoutineChain(taskId: string, fallbackModels: RoutineModelRef[]): Promise<RoutineModelRef[]> {
  const response = await fetch(`/api/routine-fallbacks/${encodeURIComponent(taskId)}`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ fallbackModels }),
  });
  const body = await response.json().catch(() => ({})) as { fallbackModels?: unknown; error?: unknown };
  if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : "Couldn't save the fallback models");
  return Array.isArray(body.fallbackModels) ? body.fallbackModels.flatMap((entry) => { const ref = readFailoverModel(entry); return ref ? [{ instanceId: ref.instanceId, model: ref.model }] : []; }) : [];
}

/** Forgets a deleted routine's chain. A gateway that never had one answers fine. */
export async function deleteGatewayRoutineChain(taskId: string): Promise<void> {
  await fetch(`/api/routine-fallbacks/${encodeURIComponent(taskId)}`, { method: "DELETE" }).catch(() => undefined);
}
