import type { ThreadData } from "../store/context";
import { botDelivery, selfSent } from "./botMessages";

export type HandoffStatus = "sent" | "waiting" | "replied" | "failed" | "stopped" | "noReply" | "timeout";
export const REPLY_WINDOW = 10 * 60_000;

type History = Pick<ThreadData, "items" | "runs" | "loaded" | "stale" | "loadError">;
type Evidence = { sender: string; status: HandoffStatus; start: number };
const indexes = new WeakMap<History, Map<string, Evidence>>();

function hasRemoteEnvironment(input: unknown): boolean {
  if (typeof input === "string") {
    try { return hasRemoteEnvironment(JSON.parse(input)); } catch { return false; }
  }
  return !!input && typeof input === "object" && Boolean((input as { environmentId?: unknown }).environmentId);
}

/**
 * Correlate on the receiving machine. The sender's tool run and the recipient's
 * run have different IDs. A newer reply in the chat is not necessarily a reply
 * to this dispatch. Index once per immutable snapshot, not once per chat row.
 */
function index(history: History) {
  const cached = indexes.get(history);
  if (cached) return cached;
  const evidence = new Map<string, Evidence>();
  const byMessage = new Map(Object.values(history.runs).flatMap(run => run.userMessageId ? [[run.userMessageId, run] as const] : []));
  const replies = new Map<string, Set<string>>();
  for (const item of Object.values(history.items)) {
    if (!item.runId || item.type !== "dynamic_tool" || hasRemoteEnvironment(item.input)) continue;
    const delivery = botDelivery(item);
    if (!delivery) continue;
    const destinations = replies.get(item.runId) ?? new Set<string>();
    destinations.add(delivery.recipientThreadId);
    replies.set(item.runId, destinations);
  }
  for (const item of Object.values(history.items)) {
    // A message the thread sent itself is no handoff from a peer (#555).
    if (item.type !== "user_message" || typeof item.senderThreadId !== "string" || selfSent(item)) continue;
    const id = item.messageId || item.id;
    const run = byMessage.get(id) ?? (item.runId ? history.runs[item.runId] : undefined);
    // A turn may consume several queued messages. Only claim a reply when we can attribute it.
    if (run?.userMessageId && run.userMessageId !== id && run.userMessageId !== item.id) continue;
    const runId = run?.id ?? item.runId;
    // T3's orchestration.dispatchCommand forces createdBy:"user" and omits the sender-thread note
    // from the recipient's prompt, so the recipient isn't told to reply back to senderThreadId.
    // Still surface proven replies, failures and stops, without falsely claiming "no reply".
    const replyExpected = item.createdBy !== "user";
    const status: HandoffStatus =
      runId && replies.get(runId)?.has(item.senderThreadId) ? "replied" :
      run?.status === "failed" ? "failed" :
      run && ["cancelled", "interrupted", "rolled_back"].includes(run.status) ? "stopped" :
      !replyExpected ? "sent" :
      run?.status === "completed" ? "noReply" :
      run && run.status !== "idle" ? "waiting" : "sent";
    evidence.set(id, { sender: item.senderThreadId, status, start: Date.parse(item.startedAt ?? run?.requestedAt ?? item.updatedAt) });
  }
  indexes.set(history, evidence);
  return evidence;
}

/** A deadline is a display hint. It never interrupts or retries work. */
export function handoffStatus(recipient: History | undefined, id: string, sender: string, now: number): HandoffStatus | number {
  if (!recipient?.loaded || recipient.stale || recipient.loadError) return "sent";
  const observed = index(recipient).get(id);
  if (!observed || observed.sender !== sender) return "sent";
  if (observed.status !== "waiting" || !Number.isFinite(observed.start)) return observed.status;
  const due = observed.start + REPLY_WINDOW;
  return due <= now ? "timeout" : due;
}
