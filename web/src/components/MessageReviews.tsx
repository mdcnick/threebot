import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Check, ChevronRight, CircleAlert, FilePenLine, X } from "lucide-react";
import { canEditAction, draftRecipient, sameConversation, type ReviewedAction } from "../../../shared/reviewed-actions.mts";
import { useT } from "../i18n";
import { conversation, reviewClient, type DraftList } from "../lib/reviewedActions";
import { threadKey } from "../lib/t3";
import { HandoffState } from "./HandoffState";
import { optionalView } from "./optionalView";
import { toast, useApp } from "../store";
import { watchDrafts } from "../store/events";
import { loadPendingDrafts } from "../store/pendingDrafts";
import type { ReviewEditor } from "./ReviewSheet";

// The draft editor/review modal loads only when the user opens a draft or starts forwarding a message.
const ReviewSheet = optionalView(() => import("./ReviewSheet").then((module) => module.ReviewSheet));

type Editor = ReviewEditor;
const Launcher = createContext<((itemId: string, text: string) => void) | null>(null);
const Cards = createContext<{
  rows: Map<string | null, ReviewedAction[]>;
  settled: ReadonlyMap<string, ReadonlySet<string>>;
  open: (value: Editor) => void;
  dismiss: (id: string) => void;
  syncVisible: (ids: readonly string[]) => void;
} | null>(null);
export const useDraftLauncher = () => useContext(Launcher);

function isActiveAction(action: ReviewedAction) {
  return canEditAction(action) || action.state === "sending" || action.state === "unknown";
}

function matchesIntent(intent: "send" | "decline", state: ReviewedAction["state"]) {
  return intent === "decline" ? state === "declined" : state === "sent" || state === "external";
}

/** True iff a conversation message appeared after the tail of rows already present at settlement. */
function hasMessageAfter(convoIds: readonly string[], seen: ReadonlySet<string>) {
  for (let i = convoIds.length - 1; i >= 0; i--) {
    if (seen.has(convoIds[i])) return i < convoIds.length - 1;
  }
  return convoIds.length > 0;
}

function status(t: ReturnType<typeof useT>, action: ReviewedAction) {
  switch (action.state) {
    case "draft": return t("draft.review");
    case "sent": return action.content.kind === "bot" ? t("draft.sent") : t("draft.accepted");
    case "sending": return t("draft.sending");
    case "declined": return t("draft.declined");
    case "failed": return t("draft.failed");
    case "unknown": return t("draft.unknown");
    case "external": return t("draft.external");
  }
}

/** One read per open conversation. The gateway's existing events channel invalidates that read. */
export function MessageReviews({ threadId, readOnly, children }: { threadId: string | null; readOnly: boolean; children: ReactNode }) {
  const t = useT();
  const [list, setList] = useState<DraftList | null>(null);
  const [editor, open] = useState<Editor | null>(null);
  const [settled, setSettled] = useState<ReadonlyMap<string, ReadonlySet<string>>>(() => new Map());
  const offline = useApp(s => s.offline);
  const source = useMemo(() => threadId ? conversation(threadId) : null, [threadId]);
  const api = useMemo(() => source ? reviewClient(source) : null, [source]);
  const ticket = useRef(0);
  const visibleIdsRef = useRef<readonly string[]>([]);
  const decisionSeqRef = useRef(0);
  const latestDecisionRef = useRef<Map<string, number>>(new Map());
  /** Locally initiated settling decisions, so dropped POSTs reconcile only matching settled states via refresh. */
  const initiatedRef = useRef<Map<string, { token: number; intent: "send" | "decline"; revision: number; seen: ReadonlySet<string> }>>(new Map());
  /** Unanchored IDs dismissed or superseded during this visit; late POST responses must not resurrect them. */
  const clearedRef = useRef<Set<string>>(new Set());
  const refresh = useCallback(async () => {
    if (!api || offline) return;
    const seq = ++ticket.current;
    try {
      const result = await api.list();
      if (ticket.current === seq && Array.isArray(result?.actions)) {
        const reconciled: Array<[string, ReadonlySet<string>]> = [];
        const currentVisible = visibleIdsRef.current;
        for (const action of result.actions) {
          const entry = initiatedRef.current.get(action.id);
          if (!entry) continue;
          if (action.itemId === null && !isActiveAction(action)) {
            initiatedRef.current.delete(action.id);
            if (matchesIntent(entry.intent, action.state) && !clearedRef.current.has(action.id)) {
              if (hasMessageAfter(currentVisible, entry.seen)) clearedRef.current.add(action.id);
              else reconciled.push([action.id, entry.seen]);
            }
          } else if (action.revision > entry.revision && action.state !== "sending") {
            initiatedRef.current.delete(action.id);
          }
        }
        if (reconciled.length) {
          setSettled(current => {
            let changed = false;
            const next = new Map(current);
            for (const [id, seen] of reconciled) {
              if (!next.has(id) && !clearedRef.current.has(id)) {
                next.set(id, seen);
                changed = true;
              }
            }
            return changed ? next : current;
          });
        }
        setList(result);
      }
    } catch { /* Older and temporarily unavailable gateways still have normal chat. */ }
  }, [api, offline]);
  useEffect(() => {
    latestDecisionRef.current.clear();
    initiatedRef.current.clear();
    clearedRef.current.clear();
    setSettled(current => current.size ? new Map() : current);
  }, [source]);
  useEffect(() => {
    if (!source || offline) return;
    void refresh();
    const stop = watchDrafts(scope => { if (!scope || sameConversation(scope, source)) void refresh(); });
    const resume = () => { if (!document.hidden) void refresh(); };
    document.addEventListener("visibilitychange", resume);
    return () => { ticket.current++; stop(); document.removeEventListener("visibilitychange", resume); };
  }, [source, refresh, offline]);
  const rows = useMemo(() => {
    const map = new Map<string | null, ReviewedAction[]>();
    for (const action of list?.actions ?? []) {
      const values = map.get(action.itemId) ?? [];
      values.push(action);
      map.set(action.itemId, values);
    }
    return map;
  }, [list]);
  const draft = editor?.draft;
  const dismiss = useCallback((id: string) => {
    clearedRef.current.add(id);
    setSettled(current => {
      if (!current.has(id)) return current;
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  }, []);
  const syncVisible = useCallback((ids: readonly string[]) => {
    visibleIdsRef.current = ids;
    setSettled(current => {
      if (!current.size) return current;
      let changed = false;
      const next = new Map(current);
      for (const [id, seen] of current) {
        if (hasMessageAfter(ids, seen)) {
          clearedRef.current.add(id);
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, []);
  const onDecide = useCallback((id: string, phase: "send" | "decline" | "rejected", revision = 0, token?: number) => {
    if (phase === "rejected") {
      if (token !== undefined && latestDecisionRef.current.get(id) !== token) return;
      if (token === undefined || initiatedRef.current.get(id)?.token === token) initiatedRef.current.delete(id);
      setSettled(current => {
        if (!current.has(id)) return current;
        const next = new Map(current);
        next.delete(id);
        return next;
      });
      return;
    }
    const nextToken = ++decisionSeqRef.current;
    latestDecisionRef.current.set(id, nextToken);
    clearedRef.current.delete(id);
    initiatedRef.current.set(id, { token: nextToken, intent: phase, revision, seen: new Set(visibleIdsRef.current) });
    return nextToken;
  }, []);
  const cards = useMemo(() => ({ rows, settled, open, dismiss, syncVisible }), [rows, settled, dismiss, syncVisible]);
  const launch = useCallback((itemId: string, text: string) => {
    const previous = rows.get(itemId)?.find(row => canEditAction(row) || row.state === "sending");
    open(previous ? { draft: previous } : { itemId, text });
  }, [rows]);
  return <Launcher value={list && !readOnly && !offline ? launch : null}>
    <Cards value={cards}>{children}</Cards>
    {editor && api && list && source && <ReviewSheet
      key={draft ? draft.id + ":" + draft.revision : editor.itemId}
      onFail={() => { toast(t("chat.needsConnection")); open(null); }}
      editor={editor} latest={draft && list.actions.find(row => row.id === draft.id)}
      readOnly={readOnly || offline} api={api} list={list} open={open} refresh={refresh} onDecide={onDecide}
      record={action => {
        ticket.current++;
        // Needs you follows this decision even while the events channel is down.
        void loadPendingDrafts();
        const initiated = initiatedRef.current.get(action.id);
        initiatedRef.current.delete(action.id);
        if (action.itemId === null && !isActiveAction(action) && !clearedRef.current.has(action.id)) {
          const seen = initiated?.seen ?? new Set(visibleIdsRef.current);
          if (hasMessageAfter(visibleIdsRef.current, seen)) {
            clearedRef.current.add(action.id);
          } else {
            setSettled(current => current.has(action.id) || clearedRef.current.has(action.id) ? current : new Map(current).set(action.id, seen));
          }
        }
        setList(current => current && ({ ...current, actions: [...current.actions.filter(a => a.id !== action.id), action] }));
      }}
    />}
  </Launcher>;
}

export function ReviewCards({ itemId = null, visible }: { itemId?: string | null; visible?: { kind: string; id: string }[] }) {
  const context = useContext(Cards);
  const convoIds = useMemo(
    () => visible ? visible.filter(row => row.kind === "bot" || row.kind === "user").map(row => row.id) : null,
    [visible],
  );
  const syncVisible = context?.syncVisible;
  useEffect(() => {
    if (convoIds && syncVisible) syncVisible(convoIds);
  }, [convoIds, syncVisible]);
  let values = context?.rows.get(itemId);
  // Pending drafts must remain actionable even if the source row is outside the history window.
  // Settled Bot proposals (itemId === null) only stay in the bottom tray for immediate feedback
  // during this visit, until dismissed or superseded by a newer conversation message.
  if (convoIds && context?.rows.size) {
    const anchors = new Set(convoIds);
    const showUnanchored = (row: ReviewedAction) => {
      if (isActiveAction(row)) return true;
      const seen = context.settled.get(row.id);
      return !!seen && !hasMessageAfter(convoIds, seen);
    };
    values = [...context.rows].flatMap(([id, entries]) =>
      !id ? entries.filter(showUnanchored) : anchors.has(id) ? [] : entries.filter(isActiveAction));
  }
  if (!values?.length || !context) return null;
  return <CardList values={values} open={context.open} dismiss={convoIds ? context.dismiss : undefined} />;
}

function CardList({ values, open, dismiss }: { values: ReviewedAction[]; open: (value: Editor) => void; dismiss?: (id: string) => void }) {
  const t = useT();
  const listRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef(false);
  const active = values.filter(isActiveAction);
  const history = values.filter(a => !isActiveAction(a));
  useEffect(() => {
    if (!restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    if (!document.activeElement || document.activeElement === document.body) {
      listRef.current?.querySelector<HTMLElement>("button, summary")?.focus({ preventScroll: true });
    }
  }, [values]);
  const handleDismiss = (id: string, target: HTMLButtonElement) => {
    if (dismiss && document.activeElement === target && listRef.current) {
      const row = target.parentElement;
      const focusables = [...listRef.current.querySelectorAll<HTMLElement>("button, summary")]
        .filter(el => !row?.contains(el));
      const next = focusables.find(el => Boolean(target.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING))
        ?? focusables.at(-1);
      if (next) {
        next.focus({ preventScroll: true });
        restoreFocusRef.current = true;
      } else {
        const chat = listRef.current.closest(".chat-view");
        const fallback = chat?.querySelector<HTMLElement>("textarea")
          ?? Array.from(chat?.querySelectorAll<HTMLElement>("[data-chat-entry]") ?? []).at(-1);
        fallback?.focus({ preventScroll: true });
      }
    }
    dismiss?.(id);
  };
  const card = (action: ReviewedAction) => {
    const pending = canEditAction(action);
    const Icon = action.state === "sent" ? Check : action.state === "failed" || action.state === "unknown"
      ? CircleAlert : action.state === "external" ? ArrowUpRight : FilePenLine;
    const content = <>
      <Icon aria-hidden="true" size={16} className="shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="block truncate">{status(t, action)} · <bdi>{draftRecipient(action.content)}</bdi>{handoff(action)}</span>
        {pending && <span className="block truncate text-muted">{action.content.kind === "email" ? action.content.subject : action.content.text}</span>}
      </span>
      <ChevronRight className="shrink-0" size={14} aria-hidden="true" />
    </>;
    const className = "flex min-h-11 min-w-0 max-w-full items-center gap-2 rounded-2xl text-left text-[13px] hover:bg-hover " +
      (pending ? "w-full bg-card px-3 py-2.5" : "px-2 py-1 text-muted");
    if (!dismiss || isActiveAction(action)) {
      return <button key={action.id} type="button" onClick={() => open({ draft: action })} className={className}>{content}</button>;
    }
    return <div key={action.id} className="flex max-w-full items-center gap-0.5">
      <button type="button" onClick={() => open({ draft: action })} className={className}>{content}</button>
      <button type="button" onClick={(event) => handleDismiss(action.id, event.currentTarget)} aria-label={t("common.dismiss")} title={t("common.dismiss")}
        className="grid min-h-11 min-w-11 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg">
        <X size={14} aria-hidden="true" />
      </button>
    </div>;
  };
  return <div ref={listRef} className="my-1 min-w-0 space-y-1">
    {history.length > 1 && <details className="text-xs text-muted"><summary className="cursor-pointer p-2">{t("draft.previous", { count: history.length - 1 })}</summary>{history.slice(0, -1).map(card)}</details>}
    {history.slice(-1).map(card)}
    {active.map(card)}
  </div>;
}

/** After a reviewed handoff, what the recipient did with it. Sender IDs are only comparable on one machine. */
function handoff(action: ReviewedAction) {
  const { content, source } = action;
  if (action.state !== "sent" || content.kind !== "bot" || content.to.environmentId !== source.environmentId) return null;
  const to = content.to.environmentId === "local" ? { threadId: content.to.threadId } : content.to;
  return <HandoffState compact prefix=" · " recipient={threadKey(to)} sender={source.threadId} id={action.receiptId ?? action.id} />;
}
