// A thread on another machine that Threebot reaches through T3's link (route "linked"):
// prefers T3's native live thread stream (`peerLinks.subscribeThread` via SSE) when available,
// falling back to bounded polling (`t3_thread_read`). Offers 1-click direct pairing (`peerLinks.pairClient`)
// to upgrade to a full live chat with workspace files and images.
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ComponentPropsWithoutRef } from "react";
import { ChevronLeft, ExternalLink, Send, Sparkles } from "lucide-react";
import clsx from "clsx";
import { api, type RemoteItem, type RemoteRead } from "../lib/api";
import { threadKey, threadTarget } from "../lib/t3";
import { parseThreadLink } from "../lib/botMessages";
import { linkedWaitingRequest } from "../lib/t3Cards";
import { findRequest, isUserFacingPendingRuntimeRequest, isUserFacingRequestKind } from "../lib/runtimeRequests";
import type { Bot, RuntimeRequest } from "../lib/types";
import { RichMarkdown } from "./RichMarkdown";
import { SafeMarkdownLink, threadLinkLabel } from "./SafeMarkdownLink";
import { UserMessageText } from "./UserMessageText";
import { WorkspaceMessageImage } from "./WorkspaceResource";
import { MessageImages } from "./ImageViewer";
import { MachineBadge } from "./MachineBadge";
import { FocusExit } from "./FocusExit";
import { IconButton, Pill, Spinner } from "./ui";
import { loadMachines, machineOf, openDialog, backToThread, selectThread, toast, useApp } from "../store";

const ACTIVE = new Set(["preparing", "queued", "starting", "running", "waiting"]);
function isUserFacingPendingRequest(req: RuntimeRequest | null | undefined): boolean {
  return !!req && req.status === "pending" && isUserFacingPendingRuntimeRequest(req);
}
// T3's link can read and message a thread but not sign its files: a picture by local path shows its
// alt text (never a request for that path to this app), a web picture opens in the viewer.
// A link opens like one in a Bot's chat: a web or mail address in a new tab; a thread on that machine
// (`t3-thread://v1/…`) or another linked one here, beside this Bot; anything else is its text.
const RemoteLinkContext = createContext<{ bot: Bot; environmentId: string } | null>(null);
function RemoteMessageLink({ href, children }: ComponentPropsWithoutRef<"a">) {
  const scope = useContext(RemoteLinkContext);
  const reference = href ? parseThreadLink(href) : null;
  if (reference && scope) {
    // A thread link without a machine names a thread on the machine that wrote it.
    const environmentId = reference.environmentId ?? scope.environmentId;
    const key = threadKey({ threadId: reference.threadId, environmentId });
    return <a className="md-link" href={`?environment=${encodeURIComponent(environmentId)}&thread=${encodeURIComponent(reference.threadId)}`} onClick={(event) => {
      if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) { event.preventDefault(); selectThread(scope.bot, key); }
    }}>{threadLinkLabel(children)}</a>;
  }
  return <SafeMarkdownLink href={href}>{children}</SafeMarkdownLink>;
}
const REMOTE_COMPONENTS = { a: RemoteMessageLink, img: WorkspaceMessageImage };

export function RemoteThread({ bot, threadId, onBack }: { bot: Bot; threadId: string; onBack?: () => void }) {
  const focusMode = useApp((s) => s.focusMode);
  const target = threadTarget(threadId);
  const environmentId = target.environmentId!;
  const machine = useApp((s) => machineOf(threadId, s.machines));
  const [thread, setThread] = useState<RemoteRead["thread"]>(null);
  const [items, setItems] = useState<RemoteItem[]>([]);
  // Requests waiting there: answered in T3 Code on that machine, since the link can't answer them.
  const [waiting, setWaiting] = useState<Record<string, string>>({});
  const [pendingRequestId, setPendingRequestId] = useState<string | null>(null);
  const pendingRequestRef = useRef<string | null>(null);
  const requestsRef = useRef<Record<string, RuntimeRequest>>({});
  const requestItemsRef = useRef<Record<string, Record<string, unknown>>>({});
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  // One view shows every linked thread in turn, so what is written or on its way belongs to a thread.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [sendingTo, setSendingTo] = useState<readonly string[]>([]);
  const draft = drafts[threadId] ?? "";
  const sending = sendingTo.includes(threadId);
  const shownThread = useRef(threadId);
  shownThread.current = threadId;
  const [pairing, setPairing] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [streamRetry, setStreamRetry] = useState(0);
  const position = useRef<number | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    position.current = null;
    setItems([]);
    setWaiting({});
    setPendingRequestId(null);
    pendingRequestRef.current = null;
    requestsRef.current = {};
    requestItemsRef.current = {};
    setThread(null);
    setLoaded(false);
    setError(null);
    setStreaming(false);
    setStreamRetry(0);
  }, [threadId]);

  // Prefer T3's native live linked thread stream (`linkThreadStream`) when available; fall back to polling on error.
  useEffect(() => {
    if (!machine?.canStreamLinked || typeof EventSource === "undefined") return;
    let closed = false;
    let retryTimer: number | undefined;
    const es = new EventSource(`/api/machines/${encodeURIComponent(environmentId)}/threads/${encodeURIComponent(target.threadId)}/stream`);
    es.addEventListener("hello", () => { if (!closed) { setStreaming(true); setError(null); } });
    const recomputeWaiting = () => {
      const requests: Record<string, RuntimeRequest> = { ...requestsRef.current };
      const pendingId = pendingRequestRef.current;
      if (pendingId && !requests[pendingId]) {
        requests[pendingId] = { id: pendingId, kind: "user_input", status: "pending" };
      }
      const rows = Object.values(requestItemsRef.current);
      const claimed = new Set(rows.flatMap((row) =>
        typeof row.requestId === "string" && row.requestId && requests[row.requestId] ? [row.requestId] : [],
      ));
      const nextWaiting: Record<string, string> = {};
      for (const row of rows) {
        const matched = findRequest(requests, row.requestId, {
          item: {
            id: String(row.id ?? ""),
            type: String(row.type ?? ""),
            runId: typeof row.runId === "string" ? row.runId : null,
          },
          claimed,
        });
        const request = linkedWaitingRequest(row, target.threadId, matched);
        if (request) nextWaiting[request.id] = request.title;
      }
      setWaiting(nextWaiting);
    };
    const applyThread = (t: Record<string, unknown>) => {
      const questionIds = Array.isArray(t.pendingQuestionRequestIds)
        ? t.pendingQuestionRequestIds.filter((id): id is string => typeof id === "string" && id.length > 0)
        : undefined;
      if (questionIds) {
        for (const id of questionIds) {
          if (!requestsRef.current[id]) {
            requestsRef.current[id] = { id, kind: "user_input", status: "pending", responseCapability: { type: "message" } };
          }
        }
      }
      if ("pendingRuntimeRequest" in t) {
        const pending = t.pendingRuntimeRequest && typeof t.pendingRuntimeRequest === "object"
          ? (t.pendingRuntimeRequest as { id?: unknown; kind?: unknown })
          : null;
        if (!pending) {
          pendingRequestRef.current = questionIds?.[0] ?? null;
          setPendingRequestId(questionIds?.[0] ?? null);
          if (!questionIds?.length) {
            requestsRef.current = {};
            for (const [id, row] of Object.entries(requestItemsRef.current)) {
              if (row.type === "approval_request" || row.type === "user_input_request" || (typeof row.requestId === "string" && row.requestId)) {
                delete requestItemsRef.current[id];
              }
            }
          }
        } else {
          const userFacingKind = isUserFacingRequestKind(pending.kind);
          if (typeof pending.id === "string" && userFacingKind) {
            pendingRequestRef.current = pending.id;
            setPendingRequestId(pending.id);
          }
        }
      }
      setThread((prev) => ({
        threadId: String(t.id ?? target.threadId),
        title: String(t.title ?? prev?.title ?? "Thread"),
        status: String(t.status ?? prev?.status ?? "idle"),
        itemCount: Number(t.itemCount ?? prev?.itemCount ?? 0),
        activeRunId: (t.activeRunId as string | null | undefined) ?? null,
        ...(typeof t.pendingRequestCount === "number" ? { pendingRequestCount: t.pendingRequestCount } : {}),
        ...(questionIds !== undefined ? { pendingQuestionRequestIds: questionIds } : prev?.pendingQuestionRequestIds ? { pendingQuestionRequestIds: prev.pendingQuestionRequestIds } : {}),
        updatedAt: String(t.updatedAt ?? new Date().toISOString()),
      }));
    };
    const applyItem = (i: Record<string, unknown>) => {
      if (typeof i.id === "string" && typeof i.type === "string" && i.type.endsWith("_request")) {
        requestItemsRef.current[i.id] = i;
        recomputeWaiting();
      }
      if (i.type === "user_message" || i.type === "assistant_message") {
        setItems((current) => {
          const byId = new Map(current.map((item) => [item.itemId, item]));
          byId.set(String(i.id), { itemId: String(i.id), type: i.type as RemoteItem["type"], position: Number(i.position ?? i.ordinal ?? byId.size), status: String(i.status ?? "running"), text: String(i.text ?? "") });
          return [...byId.values()].sort((a, b) => a.position - b.position);
        });
      }
    };
    es.addEventListener("item", (ev) => {
      if (closed) return;
      try {
        const msg = JSON.parse((ev as MessageEvent).data);
        const snap = msg?.kind === "snapshot" ? (msg.projection ?? msg.snapshot) : null;
        if (snap && typeof snap === "object") {
          requestsRef.current = Object.fromEntries(
            (Array.isArray(snap.runtimeRequests) ? snap.runtimeRequests : [])
              .filter((r: unknown): r is RuntimeRequest => !!r && typeof r === "object" && typeof (r as RuntimeRequest).id === "string")
              .map((r: RuntimeRequest) => [r.id, r]),
          );
          if (snap.thread && typeof snap.thread === "object") {
            applyThread(snap.thread as Record<string, unknown>);
          }
          if (!pendingRequestRef.current && !(snap.thread && typeof snap.thread === "object" && "pendingRuntimeRequest" in snap.thread)) {
            const firstPending = Object.values(requestsRef.current).find(isUserFacingPendingRequest)?.id ?? null;
            pendingRequestRef.current = firstPending;
            setPendingRequestId(firstPending);
          }
          const rows = (snap.visibleTurnItems ?? snap.turnItems ?? []) as Array<Record<string, unknown>>;
          const raw = rows.map((row) => (row?.item && typeof row.item === "object" ? { ...(row.item as Record<string, unknown>), position: row.position ?? (row.item as Record<string, unknown>).ordinal } : row));
          const allRows = Array.isArray(snap.turnItems) && Array.isArray(snap.visibleTurnItems)
            ? [...raw, ...(snap.turnItems as Array<Record<string, unknown>>)]
            : raw;
          requestItemsRef.current = Object.fromEntries(
            allRows
              .filter((row) => typeof row?.id === "string" && typeof row?.type === "string" && (row.type as string).endsWith("_request"))
              .map((row) => [row.id as string, row]),
          );
          recomputeWaiting();
          const next: RemoteItem[] = raw
            .filter((i) => i?.type === "user_message" || i?.type === "assistant_message")
            .map((i, idx) => ({ itemId: String(i.id ?? idx), type: i.type as RemoteItem["type"], position: Number(i.position ?? i.ordinal ?? idx), status: String(i.status ?? "completed"), text: String(i.text ?? "") }));
          if (next.length) setItems(next);
          setLoaded(true);
        } else if (msg?.kind === "turnItem.upserted" && msg.item) {
          applyItem(msg.item as Record<string, unknown>);
        } else if (msg?.kind === "thread.updated" && msg.thread) {
          applyThread(msg.thread as Record<string, unknown>);
          recomputeWaiting();
        } else if (msg?.kind === "event" && msg.event && typeof msg.event === "object") {
          const event = msg.event as { type?: unknown; payload?: unknown };
          if (event.type === "turn-item.updated" && event.payload && typeof event.payload === "object") {
            applyItem(event.payload as Record<string, unknown>);
          } else if (event.type === "runtime-request.updated" && event.payload && typeof event.payload === "object") {
            const req = event.payload as RuntimeRequest;
            if (typeof req.id === "string") {
              requestsRef.current[req.id] = req;
              if (isUserFacingPendingRequest(req)) {
                pendingRequestRef.current = req.id;
                setPendingRequestId(req.id);
              } else {
                if (pendingRequestRef.current === req.id) {
                  const nextPending = Object.values(requestsRef.current).find(isUserFacingPendingRequest)?.id ?? null;
                  pendingRequestRef.current = nextPending;
                  setPendingRequestId(nextPending);
                }
                setThread((prev) => prev?.pendingQuestionRequestIds?.includes(req.id)
                  ? { ...prev, pendingQuestionRequestIds: prev.pendingQuestionRequestIds.filter((id) => id !== req.id) }
                  : prev);
              }
              recomputeWaiting();
            }
          } else if (event.type === "thread.updated" && event.payload && typeof event.payload === "object") {
            applyThread(event.payload as Record<string, unknown>);
            recomputeWaiting();
          }
        }
      } catch { /* ignore malformed stream events */ }
    });
    es.onerror = () => {
      if (closed) return;
      es.close();
      setStreaming(false);
      // Polling reads messages only: a request answered meanwhile must not stay on screen.
      requestsRef.current = {};
      requestItemsRef.current = {};
      setWaiting({});
      setPendingRequestId(null);
      pendingRequestRef.current = null;
      // Retry the live stream so transient drops recover full request streaming instead of staying on polling.
      window.clearTimeout(retryTimer);
      retryTimer = window.setTimeout(() => { if (!closed) setStreamRetry((n) => n + 1); }, 3_000);
    };
    return () => { closed = true; window.clearTimeout(retryTimer); es.close(); setStreaming(false); };
  }, [environmentId, target.threadId, machine?.canStreamLinked, streamRetry]);

  useEffect(() => {
    if (streaming) return;
    let stopped = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const { read } = await api.remoteThread(environmentId, target.threadId, position.current);
        if (stopped) return;
        setThread(read.thread);
        if (read.items.length) setItems((current) => {
          const byId = new Map(current.map((item) => [item.itemId, item]));
          for (const item of read.items) byId.set(item.itemId, item);
          return [...byId.values()].sort((a, b) => a.position - b.position);
        });
        // Keep the last finished message as the next starting point, so a reply still streaming is read again.
        const settled = read.items.filter((item) => item.status === "completed" || item.type === "user_message").at(-1);
        if (settled) position.current = Math.max(position.current ?? 0, settled.position);
        setError(null);
        setLoaded(true);
        timer = window.setTimeout(poll, read.thread && ACTIVE.has(read.thread.status) ? 4000 : 15000);
      } catch (e) {
        if (stopped) return;
        setError(e instanceof Error ? e.message : "Couldn't read this thread");
        setLoaded(true);
        timer = window.setTimeout(poll, 20000);
      }
    };
    void poll();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [environmentId, target.threadId, refresh, streaming]);
  const pendingQuestionCount = Array.isArray(thread?.pendingQuestionRequestIds)
    ? new Set(thread.pendingQuestionRequestIds.filter((id): id is string => typeof id === "string" && id.length > 0)).size
    : 0;
  const pollUserPending = (() => {
    if (!thread) return false;
    if (thread.status === "waiting") return true;
    if (pendingQuestionCount > 0) return true;
    if (thread.pendingRuntimeRequest !== undefined) {
      const req = thread.pendingRuntimeRequest;
      return !!req && isUserFacingRequestKind(req.kind);
    }
    // While idle/completed no automatic tool call is executing, so pendingRequestCount reflects a user-facing prompt.
    return !ACTIVE.has(thread.status) && (thread.pendingRequestCount ?? 0) > 0;
  })();
  const showWaiting = Object.keys(waiting).length > 0 || pollUserPending || !!pendingRequestId;
  const waitingKey = showWaiting
    ? `${Object.keys(waiting).sort().join(",")}:${pollUserPending}:${pendingQuestionCount}:${pendingRequestId ?? ""}`
    : "";
  useEffect(() => { const el = scroller.current; if (el) el.scrollTop = el.scrollHeight; }, [items.length]);
  useEffect(() => { const el = scroller.current; if (el && waitingKey) el.scrollTop = el.scrollHeight; }, [waitingKey]);

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSendingTo((current) => [...current, threadId]);
    try {
      await api.sendRemote(environmentId, target.threadId, text);
      setDrafts((current) => (current[threadId] ?? "").trim() === text ? { ...current, [threadId]: "" } : current);
      if (shownThread.current === threadId) setRefresh((n) => n + 1);
    } catch (e) {
      const reason = e instanceof Error ? e.message : "Couldn't send";
      if (shownThread.current === threadId) setError(reason);
      else toast(reason);
    } finally { setSendingTo((current) => current.filter((id) => id !== threadId)); }
  };
  const autoConnect = async () => {
    setPairing(true);
    try {
      await api.autoPairMachine(environmentId);
      toast(`Connected directly to ${machine?.label ?? "machine"}`);
      await loadMachines(true);
    } catch (e) {
      toast(e instanceof Error ? e.message : "Couldn't connect directly");
    } finally {
      setPairing(false);
    }
  };
  const working = !!thread && ACTIVE.has(thread.status);
  const back = () => onBack ? onBack() : backToThread(bot, null);
  const linkScope = useMemo(() => ({ bot, environmentId }), [bot, environmentId]);

  return (
    <RemoteLinkContext value={linkScope}>
    <section className="chat-view relative flex h-full min-w-0 flex-1 flex-col bg-chat" data-remote-thread={target.threadId}>
      <header className="chat-header flex h-[52px] shrink-0 items-center justify-center gap-2 px-12">
        <IconButton onClick={back} className="chat-back absolute left-2" aria-label="Back"><ChevronLeft size={24} /></IconButton>
        <span className="min-w-0 truncate text-[13.5px] font-medium">{thread?.title ?? "Thread"}</span>
        <MachineBadge environmentId={environmentId} />
        {focusMode && !onBack && <FocusExit className="absolute right-2" />}
      </header>
      <div ref={scroller} className="scroll-thin min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        <div className="mx-auto flex max-w-[760px] flex-col">
          <div className="my-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line px-3 py-2 text-[12.5px] text-muted">
            <span>
              {streaming ? "Live stream" : "Read"} through T3's link to {machine?.label ?? "another machine"}. Files and pictures from its workspace show once you{" "}
              <button className="underline" onClick={() => { useApp.setState({ settingsPane: "machines" }); openDialog("settings"); }}>pair it directly</button>.
            </span>
            {machine?.canAutoPair && (
              <Pill variant="soft" disabled={pairing} onClick={() => void autoConnect()}>
                <Sparkles size={13} /> {pairing ? "Connecting…" : "Connect directly"}
              </Pill>
            )}
          </div>
          {!loaded && <div role="status" className="grid h-32 place-items-center"><Spinner /></div>}
          {error && <div role="alert" className="my-2 rounded-xl border border-line px-3 py-2 text-[13px] text-danger">{error}</div>}
          {items.length > 0 && items[0].position > 0 && <p className="mt-2 text-center text-[12px] text-muted">Showing the latest messages. Earlier ones are in T3 Code on {machine?.label ?? "that machine"}.</p>}
          {items.map((item) => item.type === "user_message"
            ? <div key={item.itemId} className="mt-3 flex flex-col items-end"><div data-message-body="plain" className="bubble max-w-[85%] rounded-[18px] px-3.5 py-[7px] text-[14px] leading-[22px] whitespace-pre-wrap" style={{ background: "var(--bubble-user)", color: "var(--bubble-user-fg)" }}><UserMessageText text={item.text ?? ""} /></div></div>
            : <div key={item.itemId} className="mt-3 flex max-w-[92%] flex-col items-start"><div className="md bubble rounded-[18px] bg-bubble-bot px-3.5 py-[7px] text-[14px] leading-[22px] break-words"><MessageImages><RichMarkdown components={REMOTE_COMPONENTS}>{(item.text ?? "") + (item.textTruncated ? "\n\n…" : "")}</RichMarkdown></MessageImages></div></div>)}
          {showWaiting && (
            <div role="status" data-linked-waiting className="mt-3 flex max-w-[560px] flex-col gap-1.5 rounded-[18px] bg-card px-3.5 py-3 text-[13px]">
              {Object.entries(waiting).map(([id, title]) => <span key={id} className="[overflow-wrap:anywhere]">{title}</span>)}
              {!Object.keys(waiting).length && <span>{pendingQuestionCount > 1
                ? `${pendingQuestionCount} questions are waiting for your answer on ${machine?.label ?? "the other machine"}.`
                : `Waiting for an answer on ${machine?.label ?? "the other machine"}.`}</span>}
              <a className="inline-flex items-center gap-1 self-start text-accent underline" target="_blank" rel="noopener noreferrer"
                href={`/api/thread-link?environmentId=${encodeURIComponent(environmentId)}&threadId=${encodeURIComponent(target.threadId)}&handoff=t3`}>Answer in T3 Code<ExternalLink size={12} aria-hidden="true" /></a>
            </div>
          )}
          {working && thread?.status !== "waiting" && <p role="status" className="mt-3 text-[13px] text-muted">Working on {machine?.label ?? "the other machine"}…</p>}
        </div>
      </div>
      <form className="mx-auto mb-3 flex w-full max-w-[760px] items-end gap-2 px-4" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <textarea aria-label={`Message this thread on ${machine?.label ?? "the other machine"}`} value={draft} onChange={(e) => setDrafts((current) => ({ ...current, [threadId]: e.target.value }))} rows={1} placeholder={`Message on ${machine?.label ?? "the other machine"}`}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }}
          className="min-h-10 flex-1 resize-none rounded-[20px] border border-line bg-elevated px-3.5 py-2 text-[14px] outline-none" />
        <IconButton type="submit" aria-label="Send" disabled={!draft.trim() || sending} className={clsx("size-10", sending && "opacity-50")}><Send size={16} /></IconButton>
      </form>
    </section>
    </RemoteLinkContext>
  );
}
