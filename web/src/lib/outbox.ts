import type { OutgoingMessage } from "./messageDelivery";
import { metadata, readAttachments } from "./attachmentMetadata";

// id is the stable storage key. Only an explicit rejection can change the
// delivery identity, without moving the record to the back of the queue.
type StoredMessage = OutgoingMessage & { queuedAt: number; failed?: boolean; deliveryId?: string };
type PendingMessage = StoredMessage & { sending: boolean };
type Dispatch = (entry: OutgoingMessage, replace: (id: string) => void) => Promise<void>;

// Independent records let a receipt remove exactly one message, even when another
// tab queues something during dispatch. Old installations have a single v1 list.
const LEGACY = "threebot.outbox.v1";
const PREFIX = "threebot.outbox.v2.";
const sending = new Set<string>();
const deliveredIds = new Set<string>();
const discardedIds = new Set<string>();
const OUTCOME_CAP = 200;
const drains = new Map<string, Promise<number>>();
const listeners = new Set<() => void>();
let snapshot: PendingMessage[] | undefined;

function recordOutcome(target: Set<string>, opposite: Set<string>, id: string) {
  opposite.delete(id);
  target.delete(id);
  target.add(id);
  if (target.size > OUTCOME_CAP) {
    const oldest = target.values().next().value;
    if (oldest !== undefined) target.delete(oldest);
  }
}

export type OutboxMessageState = "pending" | "failed" | "delivered" | "discarded" | "unknown";

/** Reports the current or terminal delivery state of an outbox message id. */
export function outboxMessageState(id: string): OutboxMessageState {
  const entry = outboxSnapshot().find((item) => item.id === id);
  if (entry) return entry.failed ? "failed" : "pending";
  if (deliveredIds.has(id)) return "delivered";
  if (discardedIds.has(id)) return "discarded";
  return "unknown";
}

function decode(value: unknown, fallbackOrder: number): StoredMessage | null {
  if (!value || typeof value !== "object") return null;
  const { id, threadId, text, attachments, fresh, queuedAt, failed, deliveryId } = value as Partial<StoredMessage>;
  if (!id || typeof id !== "string" || !threadId || typeof threadId !== "string" || typeof text !== "string" || !Array.isArray(attachments)) return null;
  const files = readAttachments(attachments);
  if (files.length !== attachments.length || (!text.trim() && !files.length)) return null;
  if (deliveryId !== undefined && (typeof deliveryId !== "string" || !deliveryId)) return null;
  return { id, threadId, text, attachments: files, fresh: fresh === true, failed: failed === true, deliveryId,
    queuedAt: typeof queuedAt === "number" && Number.isFinite(queuedAt) ? queuedAt : fallbackOrder };
}

function keys() {
  const result: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(PREFIX)) result.push(key);
  }
  return result;
}

function read() {
  const entries = new Map<string, StoredMessage>();
  try {
    const legacy = JSON.parse(localStorage.getItem(LEGACY) ?? "[]");
    if (Array.isArray(legacy)) legacy.forEach((value, index) => {
      const entry = decode(value, index);
      if (entry) entries.set(entry.id, entry);
    });
  } catch { /* Other entries can still be recovered. */ }
  for (const key of keys()) {
    try {
      const entry = decode(JSON.parse(localStorage.getItem(key) ?? "null"), 0);
      if (entry && key === PREFIX + entry.id) entries.set(entry.id, entry);
    } catch { /* Ignore a corrupt record, never dispatch part of it. */ }
  }
  return [...entries.values()].sort((a, b) => a.queuedAt - b.queuedAt || a.id.localeCompare(b.id));
}

function refresh() {
  snapshot = undefined;
  listeners.forEach(listener => listener());
}

export function outboxSnapshot(): readonly PendingMessage[] {
  try { return snapshot ??= read().map(entry => ({ ...entry, sending: sending.has(entry.id) })); }
  catch { return snapshot = []; }
}

function onStorage(event: StorageEvent) {
  if (!event.key || event.key === LEGACY || event.key.startsWith(PREFIX)) refresh();
}

export function subscribeOutbox(listener: () => void) {
  if (!listeners.size) {
    window.addEventListener("storage", onStorage);
    snapshot = undefined;
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener("storage", onStorage);
  };
}

export function queueOutboxMessage(entry: OutgoingMessage) {
  try {
    const entries = read();
    if (entries.some(item => item.id === entry.id)) return;
    deliveredIds.delete(entry.id);
    discardedIds.delete(entry.id);
    const queuedAt = Math.max(Date.now(), (entries.at(-1)?.queuedAt ?? 0) + 1);
    const record = { ...entry, attachments: entry.attachments.map(metadata), queuedAt, failed: false };
    if (!decode(record, queuedAt)) throw new Error("Invalid outbox message");
    localStorage.setItem(PREFIX + entry.id, JSON.stringify(record));
  } catch { throw new Error("This device couldn’t save the message for offline delivery."); }
  refresh();
}

function remove(id: string) {
  const legacy = localStorage.getItem(LEGACY);
  if (legacy) {
    let list: unknown;
    try { list = JSON.parse(legacy); } catch { /* Keep unreadable legacy storage intact. */ }
    if (Array.isArray(list) && list.some(item => item?.id === id)) {
      const rest = list.filter(item => item?.id !== id);
      if (rest.length) localStorage.setItem(LEGACY, JSON.stringify(rest));
      else localStorage.removeItem(LEGACY);
    }
  }
  localStorage.removeItem(PREFIX + id);
  refresh();
}

export function discardOutboxMessage(id: string) {
  if (sending.has(id)) return false;
  try {
    recordOutcome(discardedIds, deliveredIds, id);
    remove(id);
    return true;
  } catch { return false; }
}

export function clearOutbox() {
  try {
    for (const entry of read()) recordOutcome(discardedIds, deliveredIds, entry.id);
    deliveredIds.clear();
    localStorage.removeItem(LEGACY);
    for (const key of keys()) localStorage.removeItem(key);
  } catch { /* Storage may be unavailable. */ }
  refresh();
}

async function drain(threadId: string, dispatch: Dispatch, online: () => boolean) {
  let sent = 0;
  while (online()) {
    const entry = read().find(item => item.threadId === threadId);
    if (!entry) break;
    sending.add(entry.id);
    refresh();
    try {
      await dispatch({ ...entry, id: entry.deliveryId ?? entry.id }, deliveryId => {
        const current = read().find(item => item.id === entry.id);
        if (!current || current.deliveryId !== entry.deliveryId || !online()) throw new Error("Delivery interrupted");
        localStorage.setItem(PREFIX + entry.id, JSON.stringify({ ...entry, deliveryId }));
      });
      recordOutcome(deliveredIds, discardedIds, entry.id);
      remove(entry.id);
      sent++;
    } catch {
      // A timeout may mean T3 accepted the message. Keep the original command id.
      // Sign-out, discard or a receipt in a second tab must win over a late error.
      const current = read().find(item => item.id === entry.id);
      if (current) {
        localStorage.setItem(PREFIX + current.id, JSON.stringify({ ...current, failed: true }));
      }
      break;
    } finally {
      sending.delete(entry.id);
      refresh();
    }
  }
  return sent;
}

/** One FIFO per conversation. A stalled linked machine cannot block a different chat. */
export async function flushOutbox(dispatch: Dispatch, online: () => boolean, onlyThread?: string) {
  if (!online()) return 0;
  let entries: StoredMessage[];
  try { entries = read(); } catch { return 0; }
  const threads = new Set(entries.map(entry => entry.threadId).filter(id => !onlyThread || id === onlyThread));
  const counts = await Promise.all([...threads].map(threadId => {
    const running = drains.get(threadId);
    if (running) return running;
    const run = () => drain(threadId, dispatch, online);
    // Web Locks also serialize tabs on secure origins. LAN HTTP relies on T3's
    // idempotent command receipts when two tabs reconnect simultaneously.
    const work = Promise.resolve().then(() => navigator.locks?.request
      ? navigator.locks.request(PREFIX + threadId, run) : run())
      .catch(() => 0).finally(() => drains.delete(threadId));
    drains.set(threadId, work);
    return work;
  }));
  return counts.reduce((total, count) => total + count, 0);
}
