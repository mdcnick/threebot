import { useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent as ReactFocusEvent } from "react";
import { isSideChat } from "../lib/sideChats";
import { botThreadStatus, loadThreadFamily, topicsOf, useApp } from "../store";
import { effectiveSubagentRecord, effectiveSubagentStatus, HISTORY_LIMIT, localAncestors, orderSubagentEntries, subagentTarget, subagentTaskKey, supplementSubagents, threadIdentity, type SubagentOrderEntry } from "../lib/threadFamily";
import type { Bot, ThreadShell, TurnItem } from "../lib/types";
import { shellWithCard } from "../lib/t3Cards";
import { useT } from "../i18n";
import { SubagentRow, ThreadRow } from "./SubagentRow";

export { SubagentRow };
type LineageEntry = SubagentOrderEntry & (
  | { kind: "item"; item: TurnItem }
  | { kind: "descendant"; thread: ThreadShell }
);

export function ThreadFamily({ bot, threadId }: { bot: Bot; threadId: string }) {
  const t = useT();
  const threads = useApp((s) => s.threads);
  const data = useApp((s) => s.threadData);
  const previews = useApp((s) => s.previews);
  const { keys: topicKeys } = useApp((s) => topicsOf(bot, s));
  useEffect(() => { loadThreadFamily(threadId); }, [threadId]);
  const [expandedThreadId, setExpandedThreadId] = useState<string | null>(null);
  const [focused, setFocused] = useState<{ threadId: string; key: string } | null>(null);
  const [hovered, setHovered] = useState<{ threadId: string; key: string } | null>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const wrapperRefs = useRef(new Map<string, HTMLDivElement>());
  const refCallbacks = useRef(new Map<string, (el: HTMLDivElement | null) => void>());
  const focusedElementRef = useRef<HTMLElement | null>(null);
  const [prevThreadId, setPrevThreadId] = useState(threadId);
  if (prevThreadId !== threadId) {
    // A new thread starts with clean interaction state, in the same render: no stale
    // focus/hover can resurrect when the user returns, and no effect needs to chase it.
    setPrevThreadId(threadId);
    setFocused(null);
    setHovered(null);
    focusedElementRef.current = null;
  }
  // Focus recovery only at the instant the focused control itself disappears (Stop
  // unmounts on completion without a blur): the tracked element must be disconnected
  // while its row stays mounted in this thread. Anything else leaves focus alone.
  useLayoutEffect(() => {
    if (!focused || focused.threadId !== threadId) return;
    const gone = focusedElementRef.current;
    if (!gone || gone.isConnected) return;
    focusedElementRef.current = null;
    if (typeof document === "undefined" || !document.activeElement || document.activeElement !== document.body) return;
    const control = wrapperRefs.current.get(focused.key)?.querySelector<HTMLElement>("a[href], button:not([disabled]), summary");
    if (control) control.focus();
    else {
      toggleRef.current?.focus();
      setFocused((prev) => prev?.threadId === threadId && prev.key === focused.key ? null : prev);
    }
  }, [focused, threadId, threads, data, previews]);
  useEffect(() => {
    for (const key of refCallbacks.current.keys()) {
      if (!wrapperRefs.current.has(key)) refCallbacks.current.delete(key);
    }
  }, [threadId, threads, data, expandedThreadId]);
  const rawId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const headingId = `${rawId}-lineage-heading`;
  const subagentsId = `${rawId}-lineage-subagents`;
  const expanded = expandedThreadId === threadId;

  const parents = localAncestors(threadId, threads);
  const parentIds = new Set(parents.map((t) => t.id));
  const current = threads[threadId];
  // A topic stands beside the main conversation, and the Topics list already says so.
  const topic = topicKeys.has(threadId);
  const fallbackThread = !topic && bot.mainThreadId && threadId !== bot.mainThreadId && !parentIds.has(bot.mainThreadId) ? threads[bot.mainThreadId] : undefined;
  const rows = parents.map((t) => ({ thread: t, relation: "Parent" }));
  if (fallbackThread) rows.unshift({ thread: fallbackThread, relation: "Bot" });
  if (current) rows.push({ thread: current, relation: "Current" });

  const parentData = data[threadId];
  const items = supplementSubagents(Object.values(parentData?.items ?? {}), Object.values(parentData?.subagents ?? {}), threadId).filter((i) => i.type === "subagent");
  const snapshot = { threads, threadData: data, previews };
  // Effective claimants by local target: a stale item whose newer update moved its
  // destination no longer claims that child (for dedupe or for the child's status).
  const effectiveByLocalThread = new Map<string, TurnItem>();
  const entries: LineageEntry[] = [];
  for (const item of items) {
    const agent = effectiveSubagentRecord(item, parentData?.subagents?.[item.subagentId]);
    const target = subagentTarget(agent);
    if (target?.kind === "local") {
      const claimed = effectiveByLocalThread.get(target.threadId);
      if (!claimed || agent.updatedAt >= claimed.updatedAt) effectiveByLocalThread.set(target.threadId, agent);
    }
    entries.push({
      kind: "item", item,
      key: subagentTaskKey(threadId, item),
      status: effectiveSubagentStatus(agent, target?.kind === "local" ? shellWithCard(snapshot, target.threadId) : undefined),
      startedAt: typeof agent.startedAt === "string" ? agent.startedAt : null,
      completedAt: typeof agent.completedAt === "string" ? agent.completedAt : null,
      updatedAt: agent.updatedAt,
      ordinal: typeof item.ordinal === "number" ? item.ordinal : undefined,
    });
  }
  const descendants = Object.values(threads).filter((t) => t.lineage.parentThreadId === threadId && !isSideChat(t));
  for (const thread of descendants) {
    if (effectiveByLocalThread.has(thread.id)) continue;
    entries.push({
      kind: "descendant", thread,
      key: `thread:${thread.id}`,
      // Pure descendants have no effective claimant by construction, so their status
      // resolves from their own live shell; a stale item must not lend them its status.
      status: effectiveSubagentStatus(undefined, shellWithCard(snapshot, thread.id)),
      startedAt: thread.latestRunStartedAt ?? thread.activityRunStartedAt ?? thread.createdAt ?? null,
      completedAt: thread.latestRunCompletedAt ?? thread.settledAt ?? null,
      updatedAt: thread.updatedAt,
    });
  }

  // A parent the thread itself declares is a known relation even while its shell is
  // still loading (or the family load failed): never hide on incomplete knowledge.
  const hasRelations = parents.length > 0 || Boolean(current?.lineage.parentThreadId) || !!fallbackThread || items.length > 0 || descendants.length > 0;
  if (!hasRelations) return null;

  const { active, history } = orderSubagentEntries(entries);
  const retainedKeys = new Set<string>();
  if (focused?.threadId === threadId) retainedKeys.add(focused.key);
  if (hovered?.threadId === threadId) retainedKeys.add(hovered.key);
  const visibleHistory = expanded ? history : history.filter((entry, index) => index < HISTORY_LIMIT || retainedKeys.has(entry.key));
  const hiddenCount = history.length - visibleHistory.length;
  const showToggle = history.length > HISTORY_LIMIT;
  const toggleCount = hiddenCount > 0 ? hiddenCount : history.length - HISTORY_LIMIT;

  const trackFocus = (key: string, element: EventTarget | null) => {
    if (element instanceof HTMLElement) focusedElementRef.current = element;
    setFocused((prev) => prev?.threadId === threadId && prev.key === key ? prev : { threadId, key });
  };
  const trackBlur = (key: string) => (event: ReactFocusEvent<HTMLDivElement>) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    focusedElementRef.current = null;
    setFocused((prev) => prev?.threadId === threadId && prev.key === key ? null : prev);
  };
  const trackHover = (key: string) => setHovered((prev) => prev?.threadId === threadId && prev.key === key ? prev : { threadId, key });
  const trackLeave = (key: string) => setHovered((prev) => prev?.threadId === threadId && prev.key === key ? null : prev);
  // Pointer only, mouse only: touch compatibility mouse events stick in some browsers
  // and must never pin hover retention (same filter as BotMap/Sidebar).
  const wrapHandlers = (key: string) => ({
    onFocusCapture: (event: ReactFocusEvent<HTMLDivElement>) => trackFocus(key, event.target),
    onBlurCapture: trackBlur(key),
    onPointerEnter: (event: React.PointerEvent<HTMLDivElement>) => { if (event.pointerType === "mouse") trackHover(key); },
    onPointerLeave: (event: React.PointerEvent<HTMLDivElement>) => { if (event.pointerType === "mouse") trackLeave(key); },
  });
  // Stable callback identity per row (preserved across StrictMode simulated unmount/remount):
  // detach clears sticky focus/hover; dead callback entries are pruned in the commit effect above.
  const wrapperRefFor = (key: string) => {
    let callback = refCallbacks.current.get(key);
    if (!callback) {
      callback = (el) => {
        if (el) wrapperRefs.current.set(key, el);
        else {
          wrapperRefs.current.delete(key);
          setFocused((prev) => prev?.key === key ? null : prev);
          setHovered((prev) => prev?.key === key ? null : prev);
          if (focusedElementRef.current && !focusedElementRef.current.isConnected) focusedElementRef.current = null;
        }
      };
      refCallbacks.current.set(key, callback);
    }
    return callback;
  };

  const renderEntry = (entry: LineageEntry) => {
    if (entry.kind === "item") return <SubagentRow bot={bot} parentThreadId={threadId} item={entry.item} />;
    const identity = threadIdentity(bot, entry.thread.id, threads, topicKeys);
    return <ThreadRow bot={bot} target={{ kind: "local", threadId: entry.thread.id }} {...identity} title={entry.thread.title || t("threadFamily.subagent")} status={entry.status} />;
  };
  const toggleHistory = () => {
    if (expanded) {
      setExpandedThreadId(null);
      toggleRef.current?.focus();
    } else {
      setExpandedThreadId(threadId);
    }
  };

  return <section aria-labelledby={headingId} className="mb-5">
    <h3 id={headingId} className="mb-2 px-1 text-[12.5px] text-muted">{t("threadFamily.title")}</h3>
    <div className="rounded-2xl bg-card p-1">
      {rows.map(({ thread, relation }) => {
        const identity = threadIdentity(bot, thread.id, threads, topicKeys);
        const rowTitle = thread.id === bot.mainThreadId ? bot.name : thread.title || t("threadFamily.subagent");
        return <div key={thread.id} className={relation !== "Current" ? "border-b border-line" : ""}>
          <ThreadRow bot={bot} target={{ kind: "local", threadId: thread.id }} {...identity} title={rowTitle} status={botThreadStatus(bot, thread.id)} current={thread.id === threadId} />
        </div>;
      })}
      {entries.length > 0 && <div className="px-3 pt-3 pb-1 text-[12px] text-muted">{t("threadFamily.subagents")}</div>}
      {/* One list for both groups: a row crossing from active to history keeps its DOM node (and focus) under the same key. */}
      {entries.length > 0 && <div id={subagentsId}>
        {[...active, ...visibleHistory].map((entry) => <div key={entry.key} ref={wrapperRefFor(entry.key)} {...wrapHandlers(entry.key)}>{renderEntry(entry)}</div>)}
      </div>}
      {showToggle && <div className="px-1 pb-1"><button ref={toggleRef} type="button" aria-expanded={expanded} aria-controls={subagentsId} onClick={toggleHistory} className="min-h-11 w-full rounded-[12px] px-2.5 text-left text-[12.5px] text-muted hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">{expanded ? t("threadFamily.showLess") : t("threadFamily.showMore", { count: toggleCount })}</button></div>}
    </div>
  </section>;
}
