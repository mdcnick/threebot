import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, type ComponentPropsWithoutRef } from "react";
import type { UrlTransform } from "react-markdown";
import { ArrowUp, ChevronLeft, ChevronRight, Download, RefreshCw, Square, Users, X } from "lucide-react";
import { Avatar, GroupAvatar } from "./Avatar";
import { BotLink } from "./BotMention";
import { ApprovalCard, DateSep, MessageTime, QuestionCard, SecretCard } from "./Cards";
import { RequestCard } from "./T3Cards";
import { startsDay, useLocalCalendar } from "../lib/messageTime";
import { MentionMenu } from "./MentionMenu";
import { DEFAULT_URL_TRANSFORM, RichMarkdown } from "./RichMarkdown";
import { SafeMarkdownLink, threadLinkLabel } from "./SafeMarkdownLink";
import { WorkspaceFileContext, WorkspaceMessageImage } from "./WorkspaceResource";
import { MessageImages } from "./ImageViewer";
import { localMediaPath, workspaceLinkPath } from "../lib/workspaceLinks";
import { parseThreadLink } from "../lib/botMessages";
import { RoomMembers } from "./RoomMembers";
import { IconButton, Pill, Spinner } from "./ui";
import { ChatAttachmentList, PendingAttachments } from "./ChatAttachments";
import { ComposerActions } from "./ComposerActions";
import { ComposerFileDrop } from "./ComposerFileDrop";
import { usePendingAttachments } from "../lib/pendingAttachments";
import { metadata } from "../lib/attachmentMetadata";
import { UserMessageText } from "./UserMessageText";
import { ensureRoom, loadRoom, machineOf, resetRoom, sendRoomMessage, signsFiles, stopRoom, stopRoomPoll, toast, useApp, watchThread } from "../store";
import { botScopedKey } from "../lib/botThreads";
import { activeMentionQuery, mentionCaret, mentionEdit, mentionSuggestions, type MentionBot } from "../lib/mentionMenu";
import { composerFocusBehavior, replaceText, transcriptDismissBehavior } from "../lib/chatBehavior";
import { botTextColor } from "../lib/character";
import { roomCards, type RoomCard } from "../lib/roomCards";
import { clearRoomDraft, readRoomDraft, writeRoomDraft } from "../lib/roomDrafts";
import { useMobileChat } from "../lib/useMobileChat";
import { useComposerStack } from "../lib/composerStack";
import { delegatedRows, roomLines, type DelegatedRow, type RoomLine } from "../lib/roomDelegation";
import { mentionsInText } from "../../../server/mention-rules.mts";
import type { MemberView, RoomTurn } from "../lib/rooms";
import { useT, type TranslateFn } from "../i18n";
import "../mobile-chat.css";

type Reply = RoomLine;

/**
 * A link in a room reply: Bot mentions, thread links, safe web and mail links (a new tab), app routes and
 * anchors; anything else (a host or workspace path, a stripped `file:` URL) is its text, never a link into this app.
 */
function RoomLink({ href, children, node, ...rest }: ComponentPropsWithoutRef<"a"> & { node?: unknown }) {
  // This app's own query routes (`/?item=…` board links, `?bot=…`) are links too; its paths are not.
  if (href?.startsWith("bot:")) return <BotLink {...rest} node={node} href={href}>{children}</BotLink>;
  if (href && parseThreadLink(href)) return <a className="md-link" href={href}>{threadLinkLabel(children)}</a>;
  // Web and mail links open in a new tab, drawn as links; app routes and anchors stay in the tab.
  return <SafeMarkdownLink href={href}>{children}</SafeMarkdownLink>;
}

const ROOM_REPLY_COMPONENTS = { a: RoomLink, img: WorkspaceMessageImage };
// A room reply opens no files. The context is there for its pictures.
const openNoFile = () => {};

/**
 * One member's reply: its pictures load from that member's room thread, as they do in its own chat,
 * whether a workspace file or (by absolute path) a picture elsewhere on its machine. The copies kept
 * belong to the room, so deleting it takes them. Only this machine, or one paired directly, signs files:
 * through T3's link (or none, or before the machines are known) a reply asks for nothing, and draws the
 * pictures this device kept, the rest as alt text.
 */
export function RoomReplyMarkdown({ roomId, member, bots, children }: { roomId: string; member: MemberView; bots: { slug: string; name: string }[]; children: string }) {
  const workspaceRoot = useApp((s) => (s.bots[member.slug] ?? Object.values(s.historicalBots).find((bot) => bot.slug === member.slug))?.workspaceRoot ?? "");
  const signs = useApp((s) => signsFiles(member.threadId, s.machines));
  const workspace = useMemo(() => ({ workspaceRoot, threadId: member.threadId, assetOwner: `room:${roomId}`, canSign: signs, openFile: openNoFile }), [workspaceRoot, member.threadId, roomId, signs]);
  // Only an image's source is kept as written; links are drawn by RoomLink.
  const urlTransform = useCallback<UrlTransform>((url, key, node) =>
    key === "src" && node?.tagName === "img" && (localMediaPath(url) || workspaceLinkPath(url, workspace.workspaceRoot)) ? url : DEFAULT_URL_TRANSFORM(url, key, node), [workspace]);
  return <WorkspaceFileContext value={workspace}>
    <MessageImages>
      <RichMarkdown bots={bots} components={ROOM_REPLY_COMPONENTS} urlTransform={urlTransform}>{children}</RichMarkdown>
    </MessageImages>
  </WorkspaceFileContext>;
}
type EventRow = { kind: "event"; id: string; at: string; text: string; tone?: "danger" };
type TimelineRow =
  | { kind: "user"; id: string; at: string; turn: RoomTurn }
  | { kind: "reply"; id: string; at: string; reply: Reply }
  | { kind: "pass"; id: string; at: string; reply: Reply }
  | { kind: "delegated"; id: string; at: string; row: DelegatedRow }
  | EventRow
  | RoomCard;

/**
 * One room timeline: the user's turns from the room index and each member's replies from its own
 * room thread. The view re-reads the room every 2 s while open (see `ensureRoom`).
 */
export function RoomView({ roomId, onBack }: { roomId: string; onBack?: () => void }) {
  const t = useT();
  useLocalCalendar();
  const rawRoom = useApp((s) => (s.roomView?.id === roomId ? s.roomView : null));
  const offline = useApp((s) => s.offline);
  const roomStale = useApp((s) => s.selectedRoom === roomId && s.roomStale);
  // Storage already answered that there is no copy: the page does not wait for the network to say so.
  const missing = useApp((s) => s.selectedRoom === roomId && s.roomMissing);
  // The gateway said the room is gone; its copy is not a way back in.
  const gone = useApp((s) => s.selectedRoom === roomId && s.roomGone);
  const error = useApp((s) => (s.selectedRoom === roomId ? s.roomError : null));
  const threadData = useApp((s) => s.threadData);
  const threads = useApp((s) => s.threads);
  const bots = useApp((s) => s.bots);
  const historicalBots = useApp((s) => s.historicalBots);
  const machines = useApp((s) => s.machines);
  // Keep wire IDs in the room and its saved copy. All room consumers use the same
  // store keys, including after a Bot moves or machine discovery identifies this host.
  const room = useMemo(() => {
    if (!rawRoom) return null;
    const scope = (member: MemberView) => {
      if (!member.threadId) return member;
      const bot = bots[member.slug] ?? Object.values(historicalBots).find((candidate) => candidate.slug === member.slug);
      return bot ? { ...member, threadId: botScopedKey(bot, member.threadId) } : member;
    };
    return { ...rawRoom, members: rawRoom.members.map(scope), formerMembers: (rawRoom.formerMembers ?? []).map(scope) };
  }, [rawRoom, bots, historicalBots, machines]);
  const dismissKeyboard = useMemo(() => transcriptDismissBehavior(), [roomId]);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [stopping, setStopping] = useState(false);
  const [actionError, setActionError] = useState("");
  const [membersOpen, setMembersOpen] = useState(false);

  useEffect(() => {
    ensureRoom(roomId);
  }, [roomId]);

  // The poll belongs to the open view; unmounting the room must not leave an interval behind.
  useEffect(() => () => {
    if (useApp.getState().selectedRoom === roomId) stopRoomPoll();
  }, [roomId]);

  /** Current members plus the ones that left: their threads still hold the room's history. */
  const historyMembers = useMemo(() => (room ? [...room.members, ...(room.formerMembers ?? [])] : []), [room]);
  // A live room index can still show replies painted from a member's saved copy.
  const stale = roomStale || historyMembers.some((member) => !!member.threadId && threadData[member.threadId]?.stale === true);

  // The same subscription Chat uses: watchThread feeds threadData for every member thread.
  const threadKey = historyMembers.flatMap(({ threadId }) => {
    if (!threadId) return [];
    const route = machineOf(threadId, machines)?.route;
    return route === "linked" || route === "none" ? [] : [threadId];
  }).join("|");
  useEffect(() => {
    const unsubs = (threadKey ? threadKey.split("|") : []).map((threadId) => watchThread(threadId, false));
    return () => { for (const unsubscribe of unsubs) unsubscribe(); };
  }, [threadKey]);

  /** Runs the room actually recorded; a message sent directly in a member's thread stays out. */

  const replies = useMemo<Reply[]>(() => roomLines(historyMembers, room?.turns ?? [], threadData), [historyMembers, room?.turns, threadData]);
  const delegated = useMemo(() => delegatedRows(historyMembers, room?.turns ?? [], threadData), [historyMembers, room?.turns, threadData]);
  const knownRuns = useMemo(
    () => new Set([...(room?.turns ?? []).flatMap((turn) => turn.runs.flatMap((run) => run.runId ? [run.runId] : [])),
      ...delegated.flatMap((row) => row.chain.runIds)]),
    [room?.turns, delegated],
  );
  const cards = useMemo(() => roomCards(room, threadData, bots, knownRuns), [room, threadData, bots, knownRuns]);

  const nameOf = useMemo(() => {
    const names = new Map(historyMembers.map((member) => [member.slug, member.name]));
    return (slug: string) => names.get(slug) ?? slug;
  }, [historyMembers]);

  /** Room-level outcomes that have no bubble of their own: stops, crashes and silent members. */
  const events = useMemo<EventRow[]>(() => {
    const rows: EventRow[] = [];
    for (const turn of room?.turns ?? []) {
      if (turn.status === "stopped") rows.push({ kind: "event", id: `event:${turn.id}:stopped`, at: turn.at, text: t("rooms.event.stopped") });
      if (turn.status === "interrupted") rows.push({ kind: "event", id: `event:${turn.id}:interrupted`, at: turn.at, text: t("rooms.event.interrupted") });
      const failedRuns = (turn.runs ?? []).filter((run) => run.status === "failed");
      for (const run of failedRuns) {
        rows.push({
          kind: "event",
          id: `event:${turn.id}:failed:${run.runId ?? run.slug}`,
          at: run.at ?? turn.at,
          text: run.error
            ? t("rooms.event.memberFailedWithError", { name: nameOf(run.slug), error: run.error })
            : t("rooms.event.memberFailed", { name: nameOf(run.slug) }),
          tone: "danger",
        });
      }
      for (const run of (turn.runs ?? []).filter((candidate) => candidate.status === "timeout")) {
        rows.push({
          kind: "event",
          id: `event:${turn.id}:late:${run.runId ?? run.slug}`,
          at: run.at ?? turn.at,
          text: run.delegationTimedOut
            ? t("rooms.event.delegationTimedOut", { name: nameOf(run.slug) })
            : t("rooms.event.memberTimedOut", { name: nameOf(run.slug) }),
        });
      }
      if (turn.status === "failed" && !turn.runs.some((run) => run.status === "failed" || run.status === "timeout")) {
        rows.push({ kind: "event", id: `event:${turn.id}:failed`, at: turn.at, text: t("rooms.event.failed"), tone: "danger" });
      }
    }
    return rows;
  }, [room?.turns, nameOf, t]);

  const timeline = useMemo<TimelineRow[]>(() => {
    const rows: TimelineRow[] = [
      ...(room?.turns ?? []).map((turn) => ({ kind: "user" as const, id: `turn:${turn.id}`, at: turn.at, turn })),
      ...events,
      ...replies.map((reply) => reply.pass
        ? { kind: "pass" as const, id: `pass:${reply.id}`, at: reply.at, reply }
        : { kind: "reply" as const, id: `reply:${reply.id}`, at: reply.at, reply }),
      ...delegated.map((row) => ({ kind: "delegated" as const, id: row.id, at: row.at, row })),
      ...cards,
    ];
    return rows.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
  }, [room?.turns, events, replies, delegated, cards]);

  /** A member with a pending card is not "answering": it stopped and needs the user. */
  const waiting = useMemo(() => new Set(cards.map((card) => card.member.slug)), [cards]);

  const latestTurn = room?.turns.at(-1);
  const running = (room?.turns ?? []).some((turn) => turn.status === "running");
  const answering = useMemo(() => {
    if (!room || latestTurn?.status !== "running") return [];
    const fromRuns = (latestTurn.runs ?? []).flatMap((run) => {
      if (!run.runId || run.status) return [];
      const member = room.members.find((candidate) => candidate.slug === run.slug);
      return member ? [member] : [];
    });
    if (fromRuns.length > 0) return fromRuns;
    // Before the dispatch is recorded, use the member thread's live status.
    return room.members.filter((member) => {
      if (!member.threadId) return false;
      const shell = threads[member.threadId];
      if (shell?.activeRunId && latestTurn.runs.some((run) => run.status && (run.runId === shell.activeRunId || run.replyRunId === shell.activeRunId))) return false;
      return ["preparing", "queued", "starting", "running", "waiting"].includes(shell?.activityRunStatus ?? shell?.status ?? "");
    });
  }, [room, latestTurn, threads]);

  const botNames = useMemo(() => Object.values(bots).map((bot) => ({ slug: bot.slug, name: bot.name })), [bots]);

  useEffect(() => {
    if (!stick.current) return;
    const element = scroller.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [timeline.length, answering.length, running]);

  const halt = async () => {
    if (!room || stopping) return;
    setStopping(true);
    setActionError("");
    try {
      await stopRoom(room.id);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : t("rooms.stopError"));
    } finally {
      setStopping(false);
    }
  };

  if (!room) {
    return (
      <section className="chat-view relative flex h-full min-w-0 flex-1 flex-col bg-chat">
        <div className="flex h-[52px] shrink-0 items-center gap-2 px-3">
          {onBack && <IconButton onClick={onBack} className="chat-back" aria-label={t("common.back")}><ChevronLeft size={24} /></IconButton>}
          <span className="truncate text-[13.5px] text-muted">{offline ? t("common.offline") : gone || error ? t("rooms.unavailable") : t("rooms.loading")}</span>
        </div>
        <div className="grid min-h-0 flex-1 place-items-center px-6 text-center">
          {gone ? (
            // Deleted on another device: the copy was forgotten, so this page will not come back.
            <div className="mx-auto flex w-full max-w-[320px] flex-col items-center" role="status">
              <h2 className="text-[16px] font-medium">{t("rooms.goneTitle")}</h2>
              <p className="mt-1 text-[13.5px] text-muted">{t("rooms.goneBody")}</p>
              {onBack && <button type="button" onClick={onBack} className="mt-3 rounded-full bg-pill px-4 py-1.5 text-[13px] text-pill-fg">{t("rooms.goBack")}</button>}
            </div>
          ) : missing && offline ? (
            // Nothing kept for this room: it comes from the gateway, and the gateway is not answering.
            <div className="mx-auto flex w-full max-w-[320px] flex-col items-center" role="status">
              <h2 className="text-[16px] font-medium">{t("chat.offline.notOnDeviceTitle")}</h2>
              <p className="mt-1 text-[13.5px] text-muted">{t("chat.offline.notOnDeviceBody")}</p>
            </div>
          ) : error ? (
            // The gateway answered, and not with a room: keep the raw error for whoever needs it.
            <div className="mx-auto flex w-full max-w-[320px] flex-col items-center">
              <h2 className="text-[16px] font-medium">{t("rooms.loadErrorTitle")}</h2>
              <p className="mt-1 text-[13.5px] text-muted">{t("rooms.loadErrorBody")}</p>
              <button type="button" onClick={() => void loadRoom(roomId)} className="mt-3 rounded-full bg-pill px-4 py-1.5 text-[13px] text-pill-fg">{t("common.tryAgain")}</button>
              <details className="mt-3 w-full text-left">
                <summary className="cursor-pointer text-[12px] text-muted hover:text-fg">{t("rooms.technicalDetails")}</summary>
                <pre className="mt-1 max-h-40 overflow-auto rounded bg-card p-2 font-mono text-[11px] text-muted">{error}</pre>
              </details>
            </div>
          ) : <Spinner size={18} />}
        </div>
      </section>
    );
  }

  const modeLabel = room.settings.mode === "panel" ? t("nav.roomModePanel") : t("nav.roomModeRoundtable");
  const modeHint = room.settings.mode === "panel"
    ? t("rooms.modeHint.panel")
    : t("rooms.modeHint.roundtable");
  const notReady = room.members.filter((member) => member.status !== "ready");
  const pendingMembers = notReady.filter((member) => member.status === "pending").map((member) => member.name);
  const unavailableMembers = notReady.filter((member) => member.status === "unavailable").map((member) => member.name);

  return (
    <section className="chat-view relative flex h-full min-w-0 flex-1 flex-col bg-chat">
      <header className="chat-header pointer-events-none absolute inset-x-0 top-0 z-10 flex h-[52px] items-center justify-center bg-gradient-to-b from-[var(--bg-chat)] from-50% to-transparent px-3">
        {onBack && (
          <IconButton onClick={onBack} className="chat-back pointer-events-auto absolute left-2" aria-label={t("common.back")}>
            <ChevronLeft size={24} />
          </IconButton>
        )}
        <button
          type="button"
          onClick={() => setMembersOpen(true)}
          className="chat-title pointer-events-auto flex h-8 max-w-[55%] items-center gap-2 rounded-full border border-line bg-chat/80 pr-3.5 pl-1.5 backdrop-blur hover:bg-hover"
          title={t("rooms.detailsTitle")}
        >
          <GroupAvatar members={room.members} size={onBack ? 26 : 24} />
          <span className="chat-title-text min-w-0">
            <span className="chat-title-name flex min-w-0 items-center gap-1.5 text-[13.5px]"><span className="truncate">{room.name}</span></span>
            <span className="chat-status block truncate text-[11px] text-muted">{offline ? (stale ? t("chat.status.offlineSavedCopy") : t("common.offline")) : stale ? t("chat.status.savedCopy") : t("rooms.summaryLine", { members: t("nav.roomMemberCount", { count: room.members.length }), mode: modeLabel })}</span>
          </span>
        </button>
        <div className="chat-header-actions pointer-events-auto absolute right-2 flex items-center">
          <IconButton
            className="chat-actions"
            title={t("rooms.exportMarkdown")}
            aria-label={t("rooms.exportMarkdown")}
            onClick={() => {
              void import("../lib/conversationMarkdown").then(({ downloadConversationMarkdown }) => {
                downloadConversationMarkdown({
                  kind: "Room",
                  title: room.name,
                  messages: timeline.flatMap((row) => row.kind === "user"
                    ? [{ sender: "You", at: row.turn.at, text: row.turn.text }]
                    : row.kind === "reply" ? [{ sender: row.reply.member.name, at: row.at, text: row.reply.text }] : []),
                });
              }).catch(() => {});
            }}
          >
            <Download size={16} />
          </IconButton>
        </div>
      </header>

      <div
        ref={scroller}
        {...dismissKeyboard}
        onScroll={(event) => {
          dismissKeyboard.onScroll(event);
          const element = event.currentTarget;
          stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 90;
        }}
        className="chat-scroller scroll-thin min-h-0 flex-1 overflow-y-auto"
      >
        <div className="chat-messages mx-auto flex w-full max-w-[960px] flex-col px-4 pt-16 pb-4">
          {notReady.length > 0 && (
            <p role="status" className="mx-auto my-2 rounded-full bg-card px-3 py-1.5 text-center text-[12.5px] text-muted">
              {pendingMembers.length > 0 && t("rooms.membersNotReady", { count: pendingMembers.length, names: pendingMembers.join(", ") })}
              {pendingMembers.length > 0 && unavailableMembers.length > 0 ? " " : null}
              {unavailableMembers.length > 0 && t("rooms.membersUnavailable", { count: unavailableMembers.length, names: unavailableMembers.join(", ") })}
            </p>
          )}
          {timeline.length === 0 && !running && (
            <div className="room-empty">
              <GroupAvatar members={room.members} size={44} />
              <p className="text-[14px] font-medium text-fg">{t("rooms.noMessagesYet")}</p>
              <p className="max-w-[420px] text-[12.5px] leading-[18px] text-muted">{modeHint}</p>
            </div>
          )}

          {timeline.map((row, index) => <Fragment key={row.id}>{startsDay(row.at, timeline[index - 1]?.at) && <DateSep at={row.at} />}{row.kind === "user" ? (
            <div className="fade-up mt-3 flex flex-col items-end">
              {!!row.turn.attachments?.length && <ChatAttachmentList attachments={row.turn.attachments} align="end" owner={`room:${roomId}`} />}
              {row.turn.text.trim() !== "" && (
                <div data-message-body="plain" className="bubble rounded-[18px] px-3.5 py-[7px] text-[14px] leading-[22px] whitespace-pre-wrap" style={{ background: "var(--bubble-user)", color: "var(--bubble-user-fg)" }}>
                  <UserMessageText text={row.turn.text} muted />
                </div>
              )}
              <MessageTime at={row.turn.at} align="end" className="mt-0.5 px-1" />
              {row.turn.status === "queued" && <p className="chat-model-switch">{t("rooms.queuedNotice")}</p>}
              {row.turn.status !== "queued" && row.turn.status !== "running" && row.turn.attachments?.length && row.turn.attachments.every((attachment) => attachment.id.startsWith("pending-")) && (
                <p className="pt-1 text-[11px] text-faint">{t("rooms.noBotReceivedFiles")}</p>
              )}
            </div>
          ) : row.kind === "event" ? (
            <p role="status" className={`room-event ${row.tone === "danger" ? "room-event-danger" : ""}`}>{row.text}</p>
          ) : row.kind === "pass" ? (
            <p className="fade-up mt-1.5 pl-9 text-[11.5px] text-faint">{t("rooms.memberPassed", { name: row.reply.member.name })}</p>
          ) : row.kind === "card" ? (
            <div id={`room-card:${row.id}`} className="fade-up mt-3 flex scroll-mt-24 items-start gap-2">
              <Avatar shape={row.member.shape} color={row.member.color} picture={row.member.avatarImage} petdex={row.member.avatarPetdex} animation={row.member.avatarAnimation} size={26} />
              <div className="min-w-0 w-full max-w-[85%]">
                <div className="mb-1 flex flex-wrap items-baseline gap-x-2">
                  <span className="text-[12.5px] font-medium" style={{ color: botTextColor(row.member.color) }}>{row.member.name}</span>
                  <span className="text-[11px] text-faint"><MessageTime at={row.at} /> · {t("rooms.needsYouInline")}</span>
                </div>
                {row.entry.kind === "approval"
                  ? <ApprovalCard entry={row.entry} threadId={row.threadId} />
                  : row.entry.kind === "question"
                    ? <QuestionCard entry={row.entry} threadId={row.threadId} />
                    : row.entry.kind === "card"
                      ? <RequestCard entry={row.entry} threadId={row.threadId} />
                      : <SecretCard entry={row.entry} threadId={row.threadId} />}
              </div>
            </div>
          ) : row.kind === "delegated" ? (
            <div className="fade-up mt-2 flex items-start gap-2">
              <Avatar shape={row.row.member.shape} color={row.row.member.color} picture={row.row.member.avatarImage} petdex={row.row.member.avatarPetdex} animation={row.row.member.avatarAnimation} size={26} />
              <div className="min-w-0 flex-1">
                <div className="mb-1 flex flex-wrap items-baseline gap-x-2">
                  <span className="text-[12.5px] font-medium" style={{ color: botTextColor(row.row.member.color) }}>{row.row.member.name}</span>
                  <span className="text-[11px] text-faint"><MessageTime at={row.at} />{row.row.late ? t("rooms.lateSuffix") : ""}</span>
                </div>
                <details className="group max-w-[85%] rounded-[12px] border border-line bg-card px-3 py-2">
                  <summary className="flex min-h-7 cursor-pointer list-none items-center gap-1.5 rounded-[8px] text-[12.5px] text-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
                    <span className="truncate">{delegatedSummary(row.row, t)}</span>
                    <ChevronRight size={13} aria-hidden="true" className="shrink-0 transition-transform group-open:rotate-90" />
                  </summary>
                  <ul role="list" className="mt-2 space-y-1.5">
                    {row.row.tasks.map((task) => {
                      const state = taskState(task.status);
                      const meta = [task.driver, task.model?.split("/").pop()].filter(Boolean).join(" · ");
                      const statusText = localizedSubagentStatus(task.status, t);
                      return (
                        <li key={`${row.id}:${task.childThreadId || task.subagentId || task.title}`} className="flex min-w-0 items-start gap-2">
                          <span
                            aria-hidden="true"
                            className={`mt-1.5 size-1.5 shrink-0 rounded-full bg-current ${state === "working" ? "text-attention motion-safe:animate-pulse" : state === "failed" ? "text-danger" : state === "done" ? "text-success" : "text-muted"}`}
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[12.5px]" title={task.title ?? undefined}>{task.title || t("rooms.delegatedTaskFallback")}</span>
                            <span className="block truncate text-[11px] text-muted" title={[task.driver, task.model].filter(Boolean).join(" · ") || undefined}>
                              {meta ? `${meta} · ${statusText}` : statusText}
                            </span>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </details>
              </div>
            </div>
          ) : (
            <div className="fade-up mt-3 flex items-start gap-2">
              <Avatar shape={row.reply.member.shape} color={row.reply.member.color} picture={row.reply.member.avatarImage} petdex={row.reply.member.avatarPetdex} animation={row.reply.member.avatarAnimation} size={26} />
              <div className="min-w-0 flex-1">
                <div className="mb-1 flex flex-wrap items-baseline gap-x-2">
                  <span className="text-[12.5px] font-medium" style={{ color: botTextColor(row.reply.member.color) }}>{row.reply.member.name}</span>
                  {row.reply.member.removed && <span className="text-[11px] text-faint">{t("rooms.leftTheRoom")}</span>}
                  <span className="text-[11px] text-faint"><MessageTime at={row.reply.at} />{row.reply.late ? t("rooms.lateSuffix") : ""}</span>
                </div>
                <div data-message-body="markdown" className="md bubble fade-up w-fit rounded-[18px] bg-bubble-bot px-3.5 py-[7px] text-[14px] leading-[22px] break-words">
                  <RoomReplyMarkdown roomId={roomId} member={row.reply.member} bots={botNames}>{row.reply.text}</RoomReplyMarkdown>
                </div>
              </div>
            </div>
          )}</Fragment>)}

          {answering.map((member) => (
            <div key={`answering:${member.slug}`} className="fade-up flex items-center gap-2 py-2 pl-1 text-[13px]">
              <Avatar shape={member.shape} color={member.color} picture={member.avatarImage} petdex={member.avatarPetdex} animation={member.avatarAnimation} size={20} />
              <span className="shimmer-text">{waiting.has(member.slug) ? t("rooms.memberWaiting", { name: member.name }) : t("rooms.memberAnswering", { name: member.name })}</span>
            </div>
          ))}
          {running && answering.length === 0 && (latestTurn?.runs?.length ?? 0) === 0 && (
            <div className="flex items-center gap-2 py-2 pl-1 text-[13px] text-muted"><Spinner size={13} /> {t("rooms.waitingForMembers")}</div>
          )}
        </div>
      </div>

      {cards.length > 0 && (
        <button
          type="button"
          onClick={() => {
            const first = cards[0];
            document.getElementById(`room-card:${first.id}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
          }}
          className="room-needs-you shrink-0"
        >
          <span className="size-2 rounded-full bg-[var(--attention)]" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-left">
            {cards.length === 1 ? t("rooms.memberNeedsYou", { name: cards[0].member.name }) : t("rooms.botsNeedYou", { count: cards.length })}
          </span>
          <span className="text-muted">{t("rooms.review")}</span>
        </button>
      )}
      {actionError && <p role="alert" className="shrink-0 px-5 pb-1 text-[12.5px] text-danger">{actionError}</p>}
      <RoomComposer
        key={room.id}
        roomId={room.id}
        members={room.members}
        mentionPolicy={room.settings.mentionPolicy}
        lead={room.settings.lead}
        defaultResponder={room.settings.defaultResponder}
        running={running}
        stopping={stopping}
        onStop={() => void halt()}
      />
      {membersOpen && <RoomMembers room={room} onClose={() => setMembersOpen(false)} />}
    </section>
  );
}

/** Sends still on their way, by room: a composer that was left and reopened must not offer the same message again. */
type RoomSend = { text: string; files: string[]; done: Promise<string | null> };
const roomSends = new Map<string, RoomSend>();

function RoomComposer({ roomId, members, mentionPolicy, lead, defaultResponder, running, stopping, onStop }: {
  roomId: string;
  members: MemberView[];
  mentionPolicy: "anywhere" | "leading";
  lead: string;
  defaultResponder: "lead" | "everyone" | "mentions";
  running: boolean;
  stopping: boolean;
  onStop: () => void;
}) {
  const t = useT();
  const offline = useApp((s) => s.offline);
  // A saved room's members may have changed: nothing is sent until the room itself is live.
  const savedCopy = useApp((s) => s.selectedRoom === roomId && s.roomStale);
  const mobile = useMobileChat();
  const focus = useMemo(() => composerFocusBehavior(mobile), [mobile]);
  const initialDraft = useMemo(() => readRoomDraft(roomId), [roomId]);
  const [text, setText] = useState(initialDraft.text);
  const attachments = usePendingAttachments(initialDraft.attachments);
  const [mention, setMention] = useState<{ start: number; query: string; index: number } | null>(null);
  const [focused, setFocused] = useState(false);
  const [adoptedSend] = useState<{ roomId: string; send: RoomSend } | null>(() => {
    const active = roomSends.get(roomId);
    return active ? { roomId, send: active } : null;
  });
  const [sending, setSending] = useState(() => adoptedSend !== null);
  const sendPending = useRef(sending);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState("");
  const plus = useRef<HTMLButtonElement>(null);
  const resetGroup = useRef<HTMLDivElement>(null);
  const dismissed = useRef<string | null>(null);
  const isComposing = useRef(false);
  const composingData = useRef("");
  const ta = useRef<HTMLTextAreaElement>(null);
  const stacked = useComposerStack(ta, text, roomId);
  const listId = useId();

  const candidates = useMemo<MentionBot[]>(() => [
    ...members.map((member) => ({ slug: member.slug, name: member.name, label: member.label, shape: member.shape, color: member.color, avatarImage: member.avatarImage, avatarPetdex: member.avatarPetdex })),
    { slug: "all", name: "all", label: t("rooms.mentionAllDesc") },
  ], [members, t]);

  const suggestions = useMemo(() => (mention ? mentionSuggestions(mention.query, candidates) : []), [mention, candidates]);

  // Who this draft addresses, read with the same rules the server uses (mention-rules.mts). The chips
  // answer "who is going to see this?" before sending, and a room has no other way to show it.
  const addressed = useMemo(() => {
    if (!text.trim()) return [] as { key: string; token: string; name: string; member?: MemberView }[];
    const matched = new Set(mentionsInText(text, [...members.map((member) => member.name), "everyone"], mentionPolicy).map((name) => name.toLowerCase()));
    return [...matched].map((key) => {
      if (key === "all" || key === "everyone") return { key, token: key, name: t("rooms.everyone") };
      const member = members.find((candidate) => candidate.name.toLowerCase() === key);
      return { key, token: member?.name ?? key, name: member?.name ?? key, member };
    });
  }, [text, members, mentionPolicy, t]);

  // The draft belongs to the room, not to this mount: going back or reloading keeps it, files included.
  useEffect(() => {
    const uploading = attachments.selection.filter(item => item.state !== "ready").map(item => metadata(item.attachment));
    writeRoomDraft(roomId, { text, attachments: attachments.ready.map(metadata), uploading });
  }, [roomId, text, attachments.selection, attachments.ready]);

  // A draft that came back from disk may contain files whose upload died with the page. They
  // cannot be resumed, so the composer says so instead of dropping them silently.
  useEffect(() => {
    const interrupted = initialDraft.uploading.length;
    if (interrupted === 0) return;
    toast(t("rooms.composer.interruptedUploads", { count: interrupted }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialDraft]);

  // Keep tap-only mobile focus in sync across room switches and desktop/mobile resizes without desktop autofocus.
  useEffect(() => {
    focus.onEntry(ta.current, { blocked: true });
  }, [focus, roomId]);

  // Take over a send started before this composer was mounted, once it lands.
  useEffect(() => {
    const send = (adoptedSend?.roomId === roomId ? adoptedSend.send : undefined) ?? roomSends.get(roomId);
    if (!send) {
      sendPending.current = false;
      setSending(false);
      return;
    }
    sendPending.current = true;
    setSending(true);
    let current = true;
    void send.done.then((failure) => {
      if (!current) return;
      sendPending.current = false;
      setSending(false);
      if (failure !== null) { setError(failure); return; }
      setText((value) => value === send.text ? "" : value);
      for (const id of send.files) attachments.remove(id);
    });
    return () => { current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId]);

  const removeMention = (token: string) => {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    setText((current) => current.replace(new RegExp(`@${escaped}`, "i"), "").replace(/[ \t]{2,}/g, " ").trimStart());
    setMention(null);
    dismissed.current = null;
    requestAnimationFrame(() => {
      const element = ta.current;
      if (!element) return;
      focus.onPointerDown(element);
      element.focus({ preventScroll: true });
    });
  };

  const leadName = members.find((member) => member.slug === lead)?.name ?? t("rooms.theLead");
  const responderHint = defaultResponder === "everyone"
    ? t("rooms.composer.noMentionEveryone")
    : defaultResponder === "mentions"
      ? t("rooms.composer.noMentionNobody")
      : t("rooms.composer.noMentionLead", { name: leadName });

  const recompute = (value: string, cursor: number | null) => {
    if (cursor === null || dismissed.current === value) { setMention(null); return; }
    const query = activeMentionQuery(value, cursor, candidates);
    if (!query) { setMention(null); return; }
    setMention((current) => {
      const list = mentionSuggestions(query.query, candidates);
      return { start: query.start, query: query.query, index: Math.min(current?.index ?? 0, Math.max(0, list.length - 1)) };
    });
  };

  const mentionCursor = (element: HTMLTextAreaElement, composing: boolean) =>
    mentionCaret(element.value, element.selectionStart, element.selectionEnd, composing ? composingData.current : null);

  const pick = (picked: MentionBot) => {
    const element = ta.current;
    if (!element) return;
    focus.onPointerDown(element);
    element.focus({ preventScroll: true });
    const cursor = mentionCursor(element, isComposing.current) ?? element.selectionStart;
    const edit = mentionEdit(element.value, cursor, picked);
    if (isComposing.current) {
      isComposing.current = false;
      composingData.current = "";
      element.setRangeText(edit.insert, edit.from, edit.to, "end");
      setText(element.value);
    } else {
      replaceText(element, edit, setText);
    }
    setMention(null);
  };

  const submit = async () => {
    // Enter reaches this too, so the offline guard belongs here and not only on the Send button.
    if (offline || savedCopy || sendPending.current) return;
    const trimmed = text.trim();
    if ((!trimmed && attachments.ready.length === 0) || sending || resetting || attachments.busy) return;
    const names = members.map((member) => member.name);
    // The server's explicit list wins and ignores "@all" as a slug, so it expands to every member.
    // `@all` and `@everyone` both mean every member, as on the server.
    const mentions = Array.from(new Set(mentionsInText(trimmed, [...names, "everyone"], mentionPolicy).flatMap((name) => {
      if (name === "all" || name.toLowerCase() === "everyone") return members.map((member) => member.slug);
      const member = members.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
      return member ? [member.slug] : [];
    })));
    sendPending.current = true;
    setSending(true);
    setError("");
    let settle!: (failure: string | null) => void;
    const send: RoomSend = { text, files: attachments.ready.map((file) => file.id), done: new Promise((resolve) => { settle = resolve; }) };
    roomSends.set(roomId, send);
    let failure: string | null = null;
    try {
      await sendRoomMessage(roomId, trimmed, mentions, null, attachments.ready);
      // Only acknowledge the submitted selection. The user can keep writing while we wait.
      if (!ta.current) {
        const saved = readRoomDraft(roomId);
        if (saved.text === text && !saved.uploading.length && saved.attachments.length === attachments.ready.length
          && saved.attachments.every((file, i) => file.id === attachments.ready[i].id)) clearRoomDraft(roomId);
        return;
      }
      setText(current => current === text ? "" : current);
      for (const attachment of attachments.ready) attachments.remove(attachment.id);
      setMention(null);
      dismissed.current = null;
      requestAnimationFrame(() => ta.current?.focus({ preventScroll: true }));
    } catch (cause) {
      failure = cause instanceof Error ? cause.message : t("rooms.composer.sendError");
      setError(failure);
    } finally {
      roomSends.delete(roomId);
      settle(failure);
      sendPending.current = false;
      setSending(false);
    }
  };

  /** Start over: the same threads, a fresh session each, and no messages left to read. */
  const startOver = async () => {
    if (resetting || sending) return;
    setResetting(true);
    setError("");
    try {
      await resetRoom(roomId);
      // What was written but not sent is not part of the conversation being cleared.
      setMention(null);
      setConfirmReset(false);
      toast(t("rooms.composer.resetSuccess"));
      requestAnimationFrame(() => ta.current?.focus({ preventScroll: true }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("rooms.composer.resetError"));
    } finally {
      setResetting(false);
    }
  };

  const cancelReset = () => {
    setConfirmReset(false);
    plus.current?.focus({ preventScroll: true });
  };

  // Opening the question takes focus out of the menu that asked it; the calm answer gets it.
  useEffect(() => {
    if (confirmReset) resetGroup.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [confirmReset]);

  return (
    <div className="chat-composer shrink-0 px-5 pb-5">
      <ComposerFileDrop textarea={ta} onFiles={attachments.addFiles} target={`room:${roomId}`} activate={focus.onPointerDown} />
      <div className="composer-content mx-auto w-full max-w-[820px]">
        {error && <p role="alert" className="px-1 pb-1 text-[12.5px] text-danger">{error}</p>}
        <div className="composer-shell relative rounded-[22px] border border-line bg-elevated focus-within:border-line-strong">
          {mention && suggestions.length > 0 && (
            <MentionMenu
              id={listId}
              bots={suggestions}
              query={mention.query}
              activeIndex={mention.index}
              onPick={pick}
              onHover={(index) => setMention((current) => current ? { ...current, index } : null)}
              hint={t("rooms.composer.mentionHint")}
            />
          )}
          {(addressed.length > 0 || focused) && (
            <div className="flex min-h-[24px] flex-wrap items-center gap-1.5 px-3 pt-2 text-[11.5px]">
              {addressed.length > 0 ? (
                <>
                  <span className="text-faint">{t("rooms.composer.toLabel")}</span>
                  {addressed.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => removeMention(item.token)}
                      title={t("rooms.composer.removeMention", { name: item.name })}
                      aria-label={t("rooms.composer.removeMention", { name: item.name })}
                      className="inline-flex items-center gap-1 rounded-full border border-line bg-card px-1.5 py-0.5 hover:bg-hover"
                    >
                      {item.member
                        ? <Avatar shape={item.member.shape} color={item.member.color} picture={item.member.avatarImage} petdex={item.member.avatarPetdex} animation={item.member.avatarAnimation} size={13} />
                        : <Users size={12} className="text-muted" />}
                      <span style={item.member ? { color: botTextColor(item.member.color) } : undefined}>{item.name}</span>
                      <X size={11} className="text-faint" />
                    </button>
                  ))}
                </>
              ) : (
                <span className="text-faint">{responderHint}</span>
              )}
            </div>
          )}
          {confirmReset && (
            <div ref={resetGroup} role="group" aria-label={t("rooms.composer.startOver")} className="flex flex-wrap items-center gap-2 px-3 pt-3 text-[12.5px]">
              <span className="mr-auto text-muted">{t("rooms.composer.startOverConfirm")}</span>
              <Pill variant="ghost" disabled={resetting} onClick={cancelReset}>{t("common.cancel")}</Pill>
              <Pill variant="danger" disabled={resetting} onClick={() => void startOver()}>{resetting && <Spinner />} {t("rooms.composer.startOver")}</Pill>
            </div>
          )}
          <PendingAttachments items={attachments.items} onRemove={attachments.remove} onRetry={attachments.retry} onAnnotate={attachments.replace} />
          {offline && (
            <p className="px-3 pt-1.5 text-[11.5px] text-muted">{t("chat.composer.offlineDraftNotice")}</p>
          )}
          <div className="composer-controls flex items-end gap-1.5 p-1.5" data-stacked={stacked}>
            <ComposerActions
              mobile={mobile}
              onFiles={attachments.addFiles}
              triggerRef={plus}
              resetKey={roomId}
              actions={[{ key: "start-over", label: t("rooms.composer.startOver"), icon: RefreshCw, onSelect: () => setConfirmReset(true) }]}
            />
            <textarea
              ref={ta}
              value={text}
              rows={1}
              placeholder={t("rooms.composer.placeholder")}
              aria-label={t("rooms.composer.placeholder")}
              aria-autocomplete="list"
              aria-controls={mention ? listId : undefined}
              aria-expanded={mention ? true : undefined}
              aria-activedescendant={mention && suggestions.length > 0 ? `${listId}-opt-${mention.index}` : undefined}
              enterKeyHint={mobile ? "enter" : undefined}
              className="scroll-thin max-h-[120px] min-h-9 min-w-0 flex-1 resize-none bg-transparent px-1.5 py-[7px] text-[14px] leading-[22px] outline-none placeholder:text-faint"
              readOnly={mobile}
              onPointerDown={(event) => focus.onPointerDown(event.currentTarget)}
              onPointerCancel={(event) => focus.onPointerCancel(event.currentTarget)}
              onClick={(event) => focus.onClick(event.currentTarget)}
              onFocus={(event) => {
                focus.onFocus(event.currentTarget);
                setFocused(!event.currentTarget.readOnly);
              }}
              onBlur={(event) => {
                focus.onBlur(event.currentTarget);
                setFocused(false);
                setMention(null);
              }}
              onChange={(event) => {
                dismissed.current = null;
                const target = event.currentTarget;
                const value = target.value;
                setText(value);
                recompute(value, mentionCursor(target, isComposing.current));
              }}
              onSelect={(event) => recompute(event.currentTarget.value, mentionCursor(event.currentTarget, isComposing.current))}
              onCompositionStart={() => { isComposing.current = true; composingData.current = ""; }}
              onCompositionUpdate={(event) => {
                composingData.current = event.data ?? "";
                const target = event.currentTarget;
                recompute(target.value, mentionCursor(target, true));
              }}
              onCompositionEnd={(event) => {
                isComposing.current = false;
                composingData.current = "";
                recompute(event.currentTarget.value, mentionCursor(event.currentTarget, false));
              }}
              onKeyDown={(event) => {
                // Keys typed into an IME composition belong to the IME, not to sending or the menu.
                if (isComposing.current || event.nativeEvent.isComposing) return;
                if (mention && suggestions.length > 0) {
                  if (event.key === "ArrowDown") { event.preventDefault(); setMention((current) => current ? { ...current, index: (current.index + 1) % suggestions.length } : null); return; }
                  if (event.key === "ArrowUp") { event.preventDefault(); setMention((current) => current ? { ...current, index: (current.index - 1 + suggestions.length) % suggestions.length } : null); return; }
                  if (event.key === "Enter" || event.key === "Tab") {
                    event.preventDefault();
                    const picked = suggestions[mention.index];
                    if (picked) pick(picked);
                    return;
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    dismissed.current = event.currentTarget.value;
                    setMention(null);
                    return;
                  }
                }
                // On a phone Enter is the newline key; the send button is the only way to send.
                if (!mobile && event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void submit();
                }
              }}
            />
            {running && (
              <IconButton onClick={onStop} disabled={stopping} className="size-9 bg-pill text-pill-fg hover:bg-pill hover:text-pill-fg hover:opacity-90" title={t("common.stop")} aria-label={t("common.stop")}>
                {stopping ? <Spinner /> : <Square size={13} fill="currentColor" />}
              </IconButton>
            )}
            {(text.trim().length > 0 || attachments.items.length > 0 || sending) && (
              <IconButton onClick={() => void submit()} disabled={offline || savedCopy || sending || resetting || attachments.busy || (!text.trim() && attachments.ready.length === 0)} className="size-9 bg-pill text-pill-fg hover:bg-pill hover:text-pill-fg hover:opacity-90" title={offline ? t("chat.composer.sendOfflineTooltip") : t("common.send")} aria-label={offline ? t("chat.composer.sendOfflineTooltip") : t("common.send")}>
                {sending ? <Spinner /> : <ArrowUp size={17} />}
              </IconButton>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function localizedSubagentStatus(status: string, t: TranslateFn): string {
  switch (status) {
    case "pending": case "preparing": case "queued": case "starting": case "running": return t("common.working");
    case "waiting": return t("common.waiting");
    case "completed": return t("common.done");
    case "failed": return t("common.failed");
    case "cancelled": return t("common.cancelled");
    case "interrupted": return t("common.stopped");
    case "rolled_back": return t("rooms.delegated.rolledBack");
    case "idle": return t("common.idle");
    default: return t("rooms.delegated.unknown");
  }
}

/** One line for a delegation card: how many tasks and how far they are, never the whole list. */
function delegatedSummary(row: DelegatedRow, t: TranslateFn): string {
  const total = row.tasks.length;
  const count = { working: 0, done: 0, failed: 0, stopped: 0 };
  for (const task of row.tasks) count[taskState(task.status)] += 1;
  const parts = [t("rooms.delegated.taskCount", { count: total })];
  if (count.working > 0) parts.push(t("rooms.delegated.workingCount", { count: count.working }));
  if (count.done > 0) parts.push(t("rooms.delegated.doneCount", { count: count.done }));
  if (count.failed > 0) parts.push(t("rooms.delegated.failedCount", { count: count.failed }));
  if (count.stopped > 0) parts.push(t("rooms.delegated.stoppedCount", { count: count.stopped }));
  return t("rooms.delegated.summary", { summary: parts.join(" · ") });
}

/** The four states a delegated task's dot and the card's summary share. */
function taskState(status: string): "working" | "done" | "failed" | "stopped" {
  if (["pending", "preparing", "queued", "starting", "running", "waiting"].includes(status)) return "working";
  if (status === "completed") return "done";
  if (status === "failed" || status === "cancelled" || status === "rolled_back") return "failed";
  return "stopped";
}
