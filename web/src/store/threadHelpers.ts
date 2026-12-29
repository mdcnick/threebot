import { findRequest, requestStatus } from "../lib/runtimeRequests";
import { threadKey } from "../lib/t3";
import type { PeerLink } from "../lib/t3Cards";
import type { Bot, RuntimeRequest, ScheduledTask, ThreadMeta, ThreadShell, TurnItem } from "../lib/types";
import type { ThreadData } from "./context";

export const ACTIVE_RUN_STATUSES = ["preparing", "queued", "starting", "running", "waiting"] as const;

export function emptyThread(): ThreadData {
  return { items: {}, runs: {}, requests: {}, subagents: {}, loaded: false };
}

export function mainThreadIds(s: { bots: Record<string, Bot> }): Set<string> {
  return new Set(
    Object.values(s.bots).flatMap((bot) => {
      if (!bot.mainThreadId) return [];
      const env = bot.activeEnvironmentId ?? bot.environmentId;
      return env && env !== "local"
        ? [bot.mainThreadId, threadKey({ environmentId: env, threadId: bot.mainThreadId })]
        : [bot.mainThreadId];
    }),
  );
}

export function scopedShell(thread: ThreadShell, environmentId?: string): ThreadShell {
  if (!environmentId) return thread;
  const key = (id: string) => threadKey({ threadId: id, environmentId });
  return {
    ...thread,
    id: key(thread.id),
    environmentId,
    lineage: {
      ...thread.lineage,
      parentThreadId: thread.lineage?.parentThreadId ? key(thread.lineage.parentThreadId) : null,
      rootThreadId: key(thread.lineage?.rootThreadId ?? thread.id),
    },
  };
}

export function projectionItemsWithRetained(projection: {
  visibleTurnItems?: { item: TurnItem }[];
  turnItems?: TurnItem[];
  runtimeRequests?: RuntimeRequest[];
}): { items: Record<string, TurnItem>; offWindowItemIds: string[] } {
  const items: Record<string, TurnItem> = {};
  const offWindowItemIds: string[] = [];
  for (const v of projection.visibleTurnItems ?? []) items[v.item.id] = v.item;
  if (!projection.visibleTurnItems?.length) {
    for (const i of projection.turnItems ?? []) items[i.id] = i;
  } else {
    const requests = Object.fromEntries((projection.runtimeRequests ?? []).map((r) => [r.id, r]));
    const claimed = new Set<string>();
    for (const v of projection.visibleTurnItems) {
      if (typeof v.item.requestId === "string" && v.item.requestId && requests[v.item.requestId]) claimed.add(v.item.requestId);
    }
    for (const i of projection.turnItems ?? []) {
      if (typeof i.requestId === "string" && i.requestId && requests[i.requestId]) claimed.add(i.requestId);
    }
    for (const i of projection.turnItems ?? []) {
      if (items[i.id]) continue;
      if (i.type === "run_interrupt_request") {
        items[i.id] = i;
        offWindowItemIds.push(i.id);
      } else if (i.type === "user_input_request" || i.type === "approval_request") {
        const request = findRequest(requests, i.requestId, { item: i, claimed });
        if (request?.status === "pending" && requestStatus(i, request) === "pending") {
          items[i.id] = i;
          offWindowItemIds.push(i.id);
        }
      }
    }
  }
  return { items, offWindowItemIds };
}

export function taskMode(task: ScheduledTask): string {
  return task.threadMode ?? (task.threadId === null ? "new_thread" : "continue");
}

export function normalizeThreadMeta(meta: ThreadMeta): ThreadMeta {
  return { ...meta, voiceCalls: (meta.voiceCalls ?? []).filter((call) => call.seconds >= 10) };
}

export function formatOutgoingMessageText(text: string, thread: ThreadShell | undefined): string {
  const effort = thread?.modelSelection?.options?.find((o) => o.id === "effort")?.value;
  return effort === "ultrathink" && text && !/^ultrathink:/i.test(text) ? `Ultrathink: ${text}` : text;
}

export function parsePeerLinks(result: { links?: unknown } | null | undefined): PeerLink[] {
  return Array.isArray(result?.links)
    ? result.links.flatMap((link: any) =>
        typeof link?.environmentId === "string" && typeof link.label === "string"
          ? [
              {
                environmentId: link.environmentId,
                label: link.label,
                ...(typeof link.status === "string" ? { status: link.status } : {}),
                ...(typeof link.access === "string" ? { access: link.access } : {}),
              },
            ]
          : [],
      )
    : [];
}
