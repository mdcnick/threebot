// Unified gateway SSE client (/api/events) with automatic reconnect.
import type { Conversation } from "../../../shared/reviewed-actions.mts";

const draftListeners = new Set<(source?: Conversation) => void>();
export function watchDrafts(listener: (source?: Conversation) => void) {
  draftListeners.add(listener);
  return () => { draftListeners.delete(listener); };
}
/** A model failover the gateway ran or declined for a conversation (and the routine whose run it was). */
export type FailoverScope = { threadId?: string; taskId?: string | null };
const failoverListeners = new Set<(scope: FailoverScope) => void>();
export function watchFailover(listener: (scope: FailoverScope) => void) {
  failoverListeners.add(listener);
  return () => { failoverListeners.delete(listener); };
}
/** The routine handoff ledger changed (a send, an answer, a deleted Bot); the gateway says nothing more. */
const handoffListeners = new Set<() => void>();
export function watchRoutineHandoffs(listener: () => void) {
  handoffListeners.add(listener);
  return () => { handoffListeners.delete(listener); };
}
/** Tell every open handoff view to read again (also used by tests). */
export function notifyRoutineHandoffs() {
  for (const listener of handoffListeners) listener();
}
/** A paired browser, a permission or the blocked sites changed (My Browser); the gateway says nothing more. */
const browserListeners = new Set<() => void>();
export function watchBrowserBridge(listener: () => void) {
  browserListeners.add(listener);
  return () => { browserListeners.delete(listener); };
}
export function notifyBrowserBridge() {
  for (const listener of browserListeners) listener();
}
let source: EventSource | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let backoffMs = 1_000;
let hadConnection = false;
/** A failed attempt before the first connection: what is on screen came from a saved copy. */
let missedConnection = false;
let connect: (() => void) | null = null;

export type FeedbackEvent = { action?: string; id?: string; threadId?: string; mode?: "ask" | "background" | "off" };

const feedbackListeners = new Set<(event: FeedbackEvent) => void>();

export function subscribeFeedbackEvents(listener: (event: FeedbackEvent) => void): () => void {
  feedbackListeners.add(listener);
  return () => { feedbackListeners.delete(listener); };
}

export function notifyFeedbackChange(event: FeedbackEvent = {}) {
  for (const listener of feedbackListeners) listener(event);
}

export type GatewayEventHandlers = {
  onBots: () => void;
  onRooms: () => void;
  onMachines: () => void;
  onMcp: () => void;
  onSetup?: (data: { needsT3?: boolean }) => void;
  onFeedback?: (data: FeedbackEvent) => void;
  onReconnect: () => void;
};

export function startGatewayEvents(handlers: GatewayEventHandlers) {
  if (source || connect || typeof EventSource === "undefined") return;

  const open = () => {
    if (source || typeof EventSource === "undefined") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      missedConnection = true;
      return;
    }
    const es = new EventSource("/api/events");
    source = es;

    es.addEventListener("hello", () => {
      backoffMs = 1_000;
      // The first one too: a draft proposed between the page's first read and this connection sent no event here.
      for (const listener of draftListeners) listener();
      if (hadConnection || missedConnection) {
        handlers.onReconnect();
        for (const listener of failoverListeners) listener({});
        notifyRoutineHandoffs();
        notifyBrowserBridge();
      }
      hadConnection = true;
    });
    es.addEventListener("bots", () => handlers.onBots());
    es.addEventListener("rooms", () => handlers.onRooms());
    es.addEventListener("machines", () => handlers.onMachines());
    es.addEventListener("mcp", () => handlers.onMcp());
    es.addEventListener("drafts", (event) => {
      let scope: Conversation;
      try { scope = JSON.parse((event as MessageEvent).data); } catch { return; }
      if (scope?.threadId && scope.environmentId) for (const listener of draftListeners) listener(scope);
    });
    es.addEventListener("routine-handoffs", () => notifyRoutineHandoffs());
    es.addEventListener("browser", () => notifyBrowserBridge());
    es.addEventListener("failover", (event) => {
      let scope: FailoverScope = {};
      try { scope = JSON.parse((event as MessageEvent).data ?? "{}"); } catch { return; }
      for (const listener of failoverListeners) listener(scope);
    });
    es.addEventListener("setup", (event) => {
      let data: { needsT3?: boolean } = {};
      try { data = JSON.parse((event as MessageEvent).data ?? "{}"); } catch {}
      handlers.onSetup?.(data);
    });
    es.addEventListener("feedback", (event) => {
      let data: FeedbackEvent = {};
      try { data = JSON.parse((event as MessageEvent).data ?? "{}"); } catch {}
      handlers.onFeedback?.(data);
    });
    es.onerror = () => {
      if (source !== es) return;
      missedConnection = true;
      es.close();
      source = null;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      const delay = backoffMs;
      backoffMs = Math.min(30_000, backoffMs * 2);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        open();
      }, delay);
    };
  };

  connect = open;
  open();
}

/** Back online: a retry that fired while offline gave up, so reopen the stream now if it is closed. */
export function resumeGatewayEvents() {
  if (!connect || source) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  backoffMs = 1_000;
  connect();
}
