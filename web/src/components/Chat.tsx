import { createContext, memo, useCallback, useContext, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentPropsWithoutRef } from "react";
import clsx from "clsx";
import { defaultUrlTransform, type ExtraProps, type UrlTransform } from "react-markdown";
import { ArrowDown, AudioLines, ChevronDown, ChevronLeft, Copy, Download, Globe, Monitor, Ellipsis, Focus, Hash, Share2, Sparkles } from "lucide-react";
import { Avatar } from "./Avatar";
import { botTextColor, bubbleColors } from "../lib/character";
import { BotMention, BotEvent, MENTION_FOCUS } from "./BotMention";
import { WatchdogNotice } from "./WatchdogNotice";
import { DateSep, ErrorLine, EventLine, FileCard, MessageTime, RetryableCard, RoutineReportLine, SubagentCard, ToolImage, useBotsByThread } from "./ChatRows";
import { loadToolActivity, useToolActivity, type ToolActivity } from "../lib/toolActivity";
import { DevServerPill } from "./DevServers";
import { ComputerReturnButton } from "./ComputerDock";
import { WorkspaceFileContext, WorkspaceMessageImage, WorkspaceResourceViewer } from "./WorkspaceResource";
import { MessageReviews, ReviewCards } from "./MessageReviews";
import { keepsLocalImageSrc, workspaceFilePath, workspaceLinkPath } from "../lib/workspaceLinks";
import { fileGlyphKind, fileTypeLabel, messageFileLinks, soloFileLinkParagraph, soloMarkdownLink, aboutFilePrompt } from "../lib/fileCards";
import { FileCard as DocumentCard } from "./FileCard";
import { MessageFileStack } from "./MessageFileStack";
import { RichMarkdown } from "./RichMarkdown";
import { BoardItemChip } from "./BoardItemChip";
import { parseItemLink } from "../lib/projects";
import { ChatMessageActions } from "./ChatMessageActions";
import { ChatAttachmentList } from "./ChatAttachments";
import { ChatComposer } from "./ChatComposer";
import { OpenTasksBar, openTasksSaveSignature } from "./OpenTasksBar";
import { outboxSnapshot, subscribeOutbox } from "../lib/outbox";
import { ChatBanners } from "./ChatBanners";
import { MessageImages } from "./ImageViewer";
import { voiceChatSupported } from "./voiceSettings";
import { preloadDetails } from "./LazyDetails";
import { optionalView, PendingCancel } from "./optionalView";
import { requestMicrophone } from "../lib/voicePrefs";
import { shouldProbeMicrophoneForBrowserSpeech } from "../lib/browserDictation";
import { isExecutorUrl } from "../lib/executor";
import { IconButton, Menu, Spinner, type MenuItem } from "./ui";
import { copyText } from "../lib/t3";
import { ActivityAvatar } from "./ActivityAvatar";
import { FocusExit } from "./FocusExit";
import { botMainThreadKey, botReferenceKey, cancelSideChatOpen, canStartFresh, dropInvalidExchange, openDialog, openExchange, botStatus, conversationStatus, loadOlderMessages, loadThreadMeta, machineSigns, markVisibleThreadRead, backToThread, selectThread, sendMessage, setDetailsOpen, toggleFocusMode, signsFiles, toast, topicsOf, useApp, useProjectsOn, watchThread } from "../store";
import { localEnvironment, threadKey, threadTarget } from "../lib/t3";
import { threadNewsAt } from "../lib/notificationDots";
import { MachineBadge } from "./MachineBadge";
import { loadedRunFloor, runOrdinal, supplementSubagents, threadIdentity, threadLink } from "../lib/threadFamily";
import { isExchangePeer, parseThreadLink } from "../lib/botMessages";
import { useLocalCalendar } from "../lib/messageTime";
import { buildEntries, describeActivity, isActiveRun, modelSwitches, stableEntries, type Entry } from "../lib/transcript";
import { ChatActivityLine } from "./ChatActivity";
import { markdownBlocks } from "../lib/streamingMarkdown";
import { ownConversationRoutines, readRoutineReports, reportKey, routineThreadKey, type RoutineReport } from "../lib/routineReports";
import { isRoutineRunning, reportedRoutineRunStatus, threadMode } from "../lib/routineBasics";
import { getTriggerDisplayModelName } from "../lib/modelTraits";
import { SideChatPill, SideChatsButton } from "./SideChat";
import { TopicsButton, TopicsPopover, useTopics } from "./Topics";
import type { Topic } from "../lib/topics";
import { MOBILE_LAYOUT_QUERY } from "../lib/layout";
import { ContextMeter, type ContextUsage } from "./ContextMeter";
import { detectEmptyTurnFromTranscript } from "../lib/turnRecovery";
import type { VerifiedOutputFile } from "./TurnRecovery";
import { ListenButton, type ListenHighlight } from "./ListenButton";
import { SnoozeIndefinitelyButton, ThreadTagsBar } from "./ThreadTagsBar";
import { useHistoryPrefetch } from "../lib/historyPrefetch";
import { useT3Feature } from "../lib/t3Extensions";
import type { MemoryTaintProposal } from "./MemoryTaintBanner";
import type { Bot, Provider, Run, ThreadShell, TurnItem } from "../lib/types";
import { splitBubbles, transcriptDismissBehavior } from "../lib/chatBehavior";
import { chatDraft } from "../lib/chatDrafts";
import { replyLabel, replyText, type ReplyQuote } from "../lib/reply";
import { activeFooterTodoPlan, useRuntimeCheckpoints, useRuntimeInstance, useRuntimeWork } from "../lib/runtimeApi";
import { canRevertConversation, revertTarget, withoutRolledBack, type RevertTarget } from "../lib/messageRevert";
import { QueuedWork } from "./QueuedWork";
import type { PlanMessage as PlanMessageView } from "./PlanMessage";
import { ChildApprovals, ForceStop } from "./RunControls";
import { UserMessageText } from "./UserMessageText";
import { EXTERNAL_LINK_REL, safeExternalHref } from "../lib/messageLinks";
import { initialVisibleCount, useChatScroll } from "../lib/chatScroll";
import { requestEntryId, requestStatus, secretStatus } from "../lib/runtimeRequests";
import "../mobile-chat.css";
import { cardState, shellWithCard } from "../lib/t3Cards";
import { useT, type TranslateFn } from "../i18n";
import { HabitHint, StarterPrompts } from "./ChatNudges";
import { onPhone, useCompletedTurns } from "../lib/valueSignals";

// Overlays most chats never open load on first use, outside the startup code.
const loadVoiceDock = () => import("./VoiceDock");
const VoiceDock = optionalView(() => loadVoiceDock().then((module) => module.VoiceDock));
// Opened by the user (a side chat starts closed): the sheet loads then.
const SideChatSheet = optionalView(() => import("./SideChatPanels").then((module) => module.SideChatSheet));
const BotExchange = optionalView(() => import("./BotExchange").then((module) => module.BotExchange));
const BotExportDialog = optionalView(() => import("./BotArchive").then((module) => module.BotExportDialog));
const ShareTemplateModal = optionalView(() => import("./TemplateStore").then((module) => module.ShareTemplateModal));
const GuestShareDialog = optionalView(() => import("./GuestShareDialog").then((module) => module.GuestShareDialog));
// Interactive cards, dialogs, and rare transcript panels load on first encounter, keeping the core chat shell light.
const loadCards = () => import("./Cards");
const ApprovalCard = optionalView(() => loadCards().then((module) => module.ApprovalCard));
const AutomatedCard = optionalView(() => loadCards().then((module) => module.AutomatedCard));
const PageCard = optionalView(() => loadCards().then((module) => module.PageCard));
const QuestionCard = optionalView(() => loadCards().then((module) => module.QuestionCard));
const SecretCard = optionalView(() => loadCards().then((module) => module.SecretCard));
const loadT3Cards = () => import("./T3Cards");
const RequestCard = optionalView(() => loadT3Cards().then((module) => module.RequestCard));
const TimelineLine = optionalView(() => loadT3Cards().then((module) => module.TimelineLine));
const UnknownItemLine = optionalView(() => loadT3Cards().then((module) => module.UnknownItemLine));
const ThreadFeedbackCards = optionalView(() => import("./FeedbackCard").then((module) => module.ThreadFeedbackCards));
const MessageRevertDialog = optionalView(() => import("./MessageRevertDialog").then((module) => module.MessageRevertDialog));
const McpSignInCard = optionalView(() => import("./McpSignInCard").then((module) => module.McpSignInCard));
const McpAppWidget = optionalView(() => import("./McpAppWidget").then((module) => module.McpAppWidget));
const ExecutorConnectCard = optionalView(() => import("./ExecutorConnectCard").then((module) => module.ExecutorConnectCard));
const MemoryTaintBanner = optionalView(() => import("./MemoryTaintBanner").then((module) => module.MemoryTaintBanner));
const loadWorkflows = () => import("./WorkflowCard");
const WorkflowCard = optionalView(() => loadWorkflows().then((module) => module.WorkflowCard));
const WorkflowList = optionalView(() => loadWorkflows().then((module) => module.WorkflowList));
const loadTurnRecovery = () => import("./TurnRecovery");
const EmptyTurnCard = optionalView(() => loadTurnRecovery().then((module) => module.EmptyTurnCard));
const OutputVerificationBar = optionalView(() => loadTurnRecovery().then((module) => module.OutputVerificationBar));
const ReadImageStrip = optionalView(() => loadToolActivity().then((module) => module.ReadImageStrip));
const loadPlanMessage = () => import("./PlanMessage");
const PlanMessage = optionalView(() => loadPlanMessage().then((module) => module.PlanMessage));
const PlanItemMessage = optionalView(() => loadPlanMessage().then((module) => module.PlanItemMessage));
const GoalCard = optionalView(() => import("./GoalCard").then((module) => module.GoalCard));
const BotThreadsCard = optionalView(() => import("./BotThreads").then((module) => module.BotThreadsCard));

const ConversationWork = memo(function ConversationWork({ threadId, readOnly, offline, transcriptPlanIds }: { threadId: string; readOnly: boolean; offline: boolean; transcriptPlanIds: ReadonlySet<string> }) {
  const t = useT();
  const state = useRuntimeWork(threadId);
  const threadItems = useApp((s) => s.threadData[threadId]?.items);
  const threadRuns = useApp((s) => s.threadData[threadId]?.runs);
  const proposedPlans = state.plans.filter((plan) => plan.kind === "proposed_plan").slice(-3);
  const activeTodo = activeFooterTodoPlan(state, threadItems, threadRuns);
  return <>
    <QueuedWork state={state} threadId={threadId} />
    {proposedPlans.map(plan => <ArtifactPlan key={plan.id} threadId={threadId} plan={plan} inTranscript={transcriptPlanIds.has(plan.id)} />)}
    {activeTodo && <ArtifactPlan key={activeTodo.id} threadId={threadId} plan={activeTodo} inTranscript={transcriptPlanIds.has(activeTodo.id)} />}
    <GoalCard threadId={threadId} state={state} readOnly={readOnly} />
    {!offline && <WorkflowList threadId={threadId} />}
    {state.error && <p className="my-2 text-[12px] text-muted" role="status">{t("chat.taskDetailsUnavailable")}</p>}
  </>;
});

/** Keep machine access and sharing reachable from a single conversation menu. */
function ChatActions({ bot, threadId, topics, archived, offline, entries }: { bot: Bot; threadId: string | null; topics: Topic[]; archived: boolean; offline: boolean; entries: Entry[] }) {
  const t = useT();
  const trigger = useRef<HTMLButtonElement>(null);
  const [topicsOpen, setTopicsOpen] = useState(false);
  const guestShareSupported = useT3Feature("guestShare");
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [guestOpen, setGuestOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const focusMode = useApp((s) => s.focusMode);
  const items: MenuItem[] = [
    // Where the header has no room for the Topics button.
    ...(menuPos && topics.length && matchMedia(MOBILE_LAYOUT_QUERY).matches
      ? [{ label: t("chat.topics.buttonLabel", { count: topics.length }), icon: <Hash size={14} />, onSelect: () => setTopicsOpen(true) }]
      : []),
    { label: t("chat.openComputer"), icon: <Monitor size={14} />, onSelect: () => openDialog({ kind: "computer", slug: bot.slug }) },
    ...(menuPos && !(typeof matchMedia === "function" && matchMedia(MOBILE_LAYOUT_QUERY).matches)
      ? [{ label: t(focusMode ? "chat.exitFocus" : "chat.enterFocus"), icon: <Focus size={14} />, onSelect: toggleFocusMode }]
      : []),
    "divider",
    ...(guestShareSupported && threadId && !archived && !offline
      ? [{ label: t("chat.share.guest"), icon: <Share2 size={14} />, onSelect: () => setGuestOpen(true) }]
      : []),
    {
      label: t("nav.commandPalette.actionCopyBotLink"),
      icon: <Copy size={14} />,
      onSelect: () => {
        void copyText(`${location.origin}/?bot=${encodeURIComponent(bot.slug)}`).then(
          () => toast(t("common.linkCopied")),
          () => toast(t("common.copyLinkError")),
        );
      },
    },
    { label: t("chat.share.copy"), icon: <Download size={14} />, onSelect: () => setExportOpen(true) },
    {
      label: t("chat.exportMarkdown"),
      icon: <Download size={14} />,
      onSelect: () => {
        void import("../lib/conversationMarkdown").then(({ downloadConversationMarkdown }) => {
          downloadConversationMarkdown({
            kind: "Bot",
            title: bot.name,
            messages: entries.flatMap((entry) => entry.kind === "user"
              ? [{ sender: "You", at: entry.at, text: entry.text }]
              : entry.kind === "bot" ? [{ sender: bot.name, at: entry.at, text: entry.text }] : []),
          });
        }).catch(() => {});
      },
    },
    { label: t("chat.share.template"), icon: <Sparkles size={14} />, onSelect: () => setTemplateOpen(true) },
  ];
  return (
    <>
      <IconButton
        ref={trigger}
        className="chat-actions"
        title={t("chat.actionsMenu")}
        aria-label={t("chat.actionsMenu")}
        aria-haspopup="menu"
        aria-expanded={menuPos !== null}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setTopicsOpen(false);
          setMenuPos({ x: r.right - 196, y: r.bottom + 6 });
        }}
      >
        <Ellipsis size={18} />
      </IconButton>
      {menuPos && <Menu x={menuPos.x} y={menuPos.y} items={items} onClose={() => setMenuPos(null)} />}
      {topicsOpen && <TopicsPopover bot={bot} topics={topics} threadId={threadId} anchor={trigger.current} onClose={() => setTopicsOpen(false)} />}
      {guestOpen && threadId && <GuestShareDialog threadId={threadId} onClose={() => setGuestOpen(false)} onFail={() => { toast(t("chat.needsConnection")); setGuestOpen(false); }} />}
      {exportOpen && <BotExportDialog bot={bot} onClose={() => setExportOpen(false)} onFail={() => { toast(t("chat.needsConnection")); setExportOpen(false); }} />}
      {templateOpen && <ShareTemplateModal sourceBot={bot} onClose={() => setTemplateOpen(false)} onFail={() => { toast(t("chat.needsConnection")); setTemplateOpen(false); }} />}
    </>
  );
}

function ChatThreadMetaBar({ threadId, initialTags }: { threadId: string; initialTags?: readonly string[] }) {
  const tagsSupported = useT3Feature("threadTags");
  const snoozeSupported = useT3Feature("threadSnooze");
  const [tags, setTags] = useState<string[]>(() => [...(initialTags ?? [])]);
  useEffect(() => {
    setTags([...(initialTags ?? [])]);
  }, [threadId, initialTags]);
  if (!tagsSupported && !snoozeSupported) return null;
  return (
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1">
      {tagsSupported ? <ThreadTagsBar threadId={threadId} tags={tags} onChange={setTags} /> : <span />}
      {snoozeSupported && <SnoozeIndefinitelyButton threadId={threadId} onSnoozed={() => toast("Snoozed until you wake it")} />}
    </div>
  );
}

const ArtifactPlan = memo(function ArtifactPlan({ threadId, plan, inTranscript }: { threadId: string; plan: Parameters<typeof PlanMessageView>[0]["plan"] & { runId?: string }; inTranscript: boolean }) {
  // A plan from a run older than the loaded rows belongs to history not shown yet.
  const beforeLoaded = useApp(s => {
    const data = s.threadData[threadId];
    const floor = data ? loadedRunFloor(Object.values(data.items), data.runs, data.hasMoreHistory === true, data.offWindowItemIds) : null;
    return floor !== null && (runOrdinal(plan.runId, data?.runs) ?? Infinity) < floor;
  });
  return inTranscript || beforeLoaded ? null : (
    <RetryableCard>
      {({ key, loading, failed }) => <PlanMessage key={key} loading={loading} failed={failed} plan={plan} />}
    </RetryableCard>
  );
});

export function Chat({ bot, threadId = botMainThreadKey(bot), onBack, embedded = false, suppressEntryFocus }: { bot: Bot; threadId?: string | null; onBack?: () => void; embedded?: boolean; suppressEntryFocus?: () => boolean }) {
  const t = useT();
  useEffect(() => (threadId ? watchThread(threadId) : undefined), [threadId]);
  const data = useApp((s) => (threadId ? s.threadData[threadId] : undefined));
  const offline = useApp((s) => s.offline);
  const shell = useApp((s) => shellWithCard(s, threadId));
  const threads = useApp((s) => s.threads);
  const { keys: topicKeys } = useApp((s) => topicsOf(bot, s));
  const identity = threadId ? threadIdentity(bot, threadId, threads, topicKeys) : bot;
  const isChild = !!threadId && threadId !== bot.mainThreadId && threadId !== botMainThreadKey(bot);
  const topics = useTopics(bot);
  const isTopic = !!threadId && topicKeys.has(threadId);
  const tasks = useApp((s) => s.tasks);
  const bots = useApp((s) => s.bots);
  const routineRecords = useApp((s) => s.routineAlerts);
  // Routines that run in their own conversation leave one line each here; the latest few only.
  const ownRoutines = useMemo(() => ownConversationRoutines(bot, tasks, threads, Object.values(bots), routineRecords), [bot, tasks, threads, bots, routineRecords]);
  // The threads' run state is part of the key: T3 marks the task done once the prompt is sent, before the reply.
  const ownRoutineKey = ownRoutines.map((task) => reportKey(task, task.threadId ? threads[routineThreadKey(task)!] : undefined)).join("|");
  const [routineReports, setRoutineReports] = useState<RoutineReport[]>([]);
  // A new-thread dispatch is recorded before its conversation exists in history. Retry that one
  // read a handful of times while the chat is open instead of leaving a permanent "not found".
  const [routineRetry, setRoutineRetry] = useState(0);
  useEffect(() => { setRoutineRetry(0); }, [ownRoutineKey]);
  useEffect(() => {
    if (threadId !== bot.mainThreadId || ownRoutines.length === 0) { setRoutineReports([]); return; }
    let live = true;
    readRoutineReports(bot, tasks, threads, Object.values(bots), routineRecords).then((reports) => { if (live) setRoutineReports(reports); }).catch(() => { if (live) setRoutineReports([]); });
    return () => { live = false; };
  }, [bot.slug, bot.mainThreadId, threadId, ownRoutineKey, routineRetry]);
  const laggingRoutineReport = routineReports.some((report) => {
    const task = ownRoutines.find((entry) => entry.id === report.id);
    if (!task) return false;
    if (report.threadId === null && report.state === "unavailable"
      && report.summary === "A run was dispatched, but its conversation could not be found."
      && threadMode(task) === "new_thread") return true;
    if (report.state === "running" && !isRoutineRunning(task)) return true;
    const reported = reportedRoutineRunStatus(task);
    if (report.state === "waiting" && (reported === "succeeded" || reported === "failed")) {
      const target = report.threadId ?? (task.threadId ? routineThreadKey(task) : null);
      const thread = target ? threads[target] : undefined;
      return thread?.pendingRuntimeRequest?.blocking !== false;
    }
    return false;
  });
  useEffect(() => {
    if (!laggingRoutineReport || routineRetry >= 10) return;
    const timer = window.setTimeout(() => setRoutineRetry((count) => count + 1), 6_000);
    return () => window.clearTimeout(timer);
  }, [laggingRoutineReport, routineRetry, ownRoutineKey]);
  const focusMode = useApp((s) => s.focusMode);
  const detailsOpen = useApp((s) => s.detailsOpen);
  const dialog = useApp((s) => s.dialog);
  const exchangeBotSlug = useApp((s) => s.exchangeBotSlug);
  const exchangeCandidate = useApp((s) => exchangeBotSlug ? s.bots[exchangeBotSlug] ?? s.historicalBots[exchangeBotSlug] : undefined);
  // A Bot has no exchange with itself, even under another record that keeps its main thread (#555).
  // This machine's confirmed id, re-read on every store update (it is set just before the machines list).
  const localEnvironmentId = useApp(() => localEnvironment());
  const exchangeBot = isExchangePeer(bot, exchangeCandidate, localEnvironmentId) ? exchangeCandidate : undefined;
  // Bot records can change under an open exchange (#555): one that now names this same chat closes, so
  // read receipts and file drops, which treat any open exchange as covering the chat, see the chat again.
  useEffect(() => {
    if (!embedded && exchangeBotSlug && exchangeCandidate && !exchangeBot) dropInvalidExchange();
  }, [embedded, exchangeBotSlug, exchangeCandidate, exchangeBot]);
  // Read receipts are strict: a hidden tab, a modal or a narrow-screen drawer does not clear unread.
  // Opening, closing an overlay, returning to the tab, or a new completion retries the acknowledgement.
  // Keyed on news, not lastVisitedAt, so marking the open chat unread is not undone at once.
  const newsAt = threadNewsAt(shell);
  useEffect(() => {
    void markVisibleThreadRead();
  }, [threadId, dialog, detailsOpen, exchangeBotSlug, newsAt, shell?.pendingRuntimeRequest?.id]);
  useEffect(() => {
    const read = () => { if (document.visibilityState === "visible") void markVisibleThreadRead(); };
    document.addEventListener("visibilitychange", read);
    window.addEventListener("focus", read);
    return () => {
      document.removeEventListener("visibilitychange", read);
      window.removeEventListener("focus", read);
    };
  }, [threadId]);
  const archived = useApp((s) => s.bots[bot.slug]?.mainThreadId !== bot.mainThreadId);
  const settings = useApp((s) => s.settings);
  const botsByThread = useBotsByThread(threadId);
  const vault = useApp((s) => s.vault);
  const vaultSites = useMemo(() => Object.fromEntries((vault ?? []).flatMap((i) => (i.type === "login" ? [[i.id, i.domain || i.title]] : []))), [vault]);
  const [openFile, setOpenFile] = useState<{ path: string; itemId?: string } | null>(null);
  const openWorkspaceFile = useCallback((path: string, options?: { itemId?: string }) => setOpenFile({ path, itemId: options?.itemId }), []);
  const [voiceChat, setVoiceChat] = useState(false);
  const [startingVoiceChat, setStartingVoiceChat] = useState(false);
  const voiceChatToken = useRef(0);
  const voiceCalls = useApp((s) => (threadId ? s.threadMeta?.[threadId]?.voiceCalls : undefined));
  useEffect(() => {
    voiceChatToken.current += 1;
    setVoiceChat(false);
    setStartingVoiceChat(false);
    if (!threadId) return;
    void loadThreadMeta(threadId);
    const refresh = () => { if (document.visibilityState === "visible") void loadThreadMeta(threadId); };
    document.addEventListener("visibilitychange", refresh);
    return () => {
      voiceChatToken.current += 1;
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [threadId]);

  const items = useMemo(() => {
    // Turns a revert rolled back stay in T3's history but are no longer part of the conversation.
    const loaded = Object.values(data?.items ?? {});
    return withoutRolledBack(supplementSubagents(loaded, Object.values(data?.subagents ?? {}), threadId ?? "", loadedRunFloor(loaded, data?.runs ?? {}, data?.hasMoreHistory === true, data?.offWindowItemIds), data?.offWindowItemIds), data?.runs);
  }, [data?.items, data?.subagents, data?.runs, data?.hasMoreHistory, data?.offWindowItemIds, threadId]);
  const providers = useApp((s) => s.providers);
  const sideChat = useApp((s) => s.sideChat);
  const openSideChatId = !embedded && threadId && sideChat?.parentThreadId === threadId ? sideChat.threadId : null;
  const sideChatInteracted = useRef<string | null>(null);
  const prevSideChatId = useRef<string | null>(null);
  if (prevSideChatId.current !== openSideChatId) {
    prevSideChatId.current = openSideChatId;
    sideChatInteracted.current = null;
  }
  const runs = useMemo(() => Object.values(data?.runs ?? {}), [data?.runs]);
  const switches = useMemo(() => modelSwitches(runs, (selection) => {
    const provider = providers.find((p) => p.instanceId === selection.instanceId);
    const model = provider?.models.find((m) => m.slug === selection.model);
    return model ? getTriggerDisplayModelName(model, provider?.driver) : selection.model;
  }), [runs, providers]);
  // Titles of the local threads that sent reports here; a string, so other threads' updates don't rebuild the chat.
  const senderIds = useMemo(() => [...new Set(items.flatMap((i) => i.type === "user_message" && typeof i.senderThreadId === "string" ? [i.senderThreadId] : []))], [items]);
  const senderTitles = useApp((s) => JSON.stringify(senderIds.map((id) => s.threads[id]?.title ?? null)));
  const threadTitle = useMemo(() => {
    const titles: (string | null)[] = JSON.parse(senderTitles);
    const byId = new Map(senderIds.map((id, index) => [id, titles[index] ?? undefined]));
    return (id: string) => byId.get(id) ?? undefined;
  }, [senderIds, senderTitles]);
  const showToolActivity = settings?.showToolActivity === true;
  // With tool activity off, the pictures a Bot read still show. Not before settings say so, or a chat with
  // it on would flash them.
  const readImages = !!settings && !showToolActivity;
  // Tool rows and their parser load on demand: most people never turn tool activity on.
  // When enabled with tool items in the thread, hold the first populated paint until the chunk settles
  // (or fails offline) so tool groups never flash in between already-painted messages.
  const toolActivity = useToolActivity(showToolActivity);
  const toolActivityModule = toolActivity.module;
  const toolCallSummary = toolActivityModule?.toToolCallSummary;
  const activeThreadKey = threadId ?? `bot:${bot.slug}`;
  const paintedThread = useRef<string | null>(null);
  const paintedOfflineThread = useRef<string | null>(null);
  const pendingSlots = useRef<{ threadKey: string; ids: Set<string> }>({ threadKey: activeThreadKey, ids: new Set() });
  if (pendingSlots.current.threadKey !== activeThreadKey || !showToolActivity) {
    pendingSlots.current = { threadKey: activeThreadKey, ids: new Set() };
  }
  const calendar = useLocalCalendar();
  // Entries that did not change keep their objects, so memoized rows skip while the last message streams.
  // A new time zone, locale or day changes rows' labels without changing an entry, so it starts afresh.
  const previousEntries = useRef<{ calendar: string; entries: Entry[] }>({ calendar, entries: [] });
  const { entries, builtEntries, waitingForToolActivity } = useMemo(() => {
    const holdForTools = showToolActivity && toolActivity.holdingPaint && !toolCallSummary && paintedThread.current !== activeThreadKey;
    // While loading, emit placeholders for every tool group. If a slow chunk download later fails
    // after placeholders already painted, retain ONLY those existing slots (never inserting new
    // non-interactive placeholders for later groups) until the module loads.
    const pendingToolGroups: boolean | ReadonlySet<string> = !showToolActivity || toolCallSummary
      ? false
      : holdForTools || (toolActivity.loading && paintedOfflineThread.current !== activeThreadKey)
        ? true
        : pendingSlots.current.ids.size > 0
          ? pendingSlots.current.ids
          : false;
    const built = buildEntries(items, {
      bot, botsByThread, tasks, requests: data?.requests ?? {}, vaultSites, voiceCalls, modelSwitches: switches, routineReports, threadTitle, localEnvironmentId,
      ...(threadId ? threadTarget(threadId) : {}),
      toolCallSummary,
      readImages,
      ...(pendingToolGroups ? { pendingToolGroups } : {}),
    });
    // Hold the brief first-paint window ONLY when the initial visible history window actually
    // contains a deferred tool group; older tool calls hidden behind "Load earlier" never delay paint.
    if (holdForTools && built.slice(-initialVisibleCount(activeThreadKey, built.length)).some((entry) => entry.kind === "tool-group-pending")) {
      return { entries: [] as Entry[], builtEntries: built, waitingForToolActivity: true };
    }
    const previous = previousEntries.current;
    const next = previous.calendar === calendar ? stableEntries(previous.entries, built) : built;
    previousEntries.current = { calendar, entries: next };
    return { entries: next, builtEntries: next, waitingForToolActivity: false };
  }, [items, bot, botsByThread, threadTitle, localEnvironmentId, tasks, data?.requests, vaultSites, voiceCalls, switches, routineReports, calendar, threadId, activeThreadKey, showToolActivity, readImages, toolActivity.holdingPaint, toolActivity.loading, toolCallSummary]);
  const transcriptLoaded = data?.loaded === true && !waitingForToolActivity;
  useLayoutEffect(() => {
    if (entries.length > 0) {
      // Once any row (including pre-snapshot voice-call history) has painted for this thread,
      // never blank the already-visible history behind the initial tool-activity paint hold.
      paintedThread.current = activeThreadKey;
      if (transcriptLoaded && showToolActivity && !toolActivity.loading && !toolCallSummary) {
        paintedOfflineThread.current = activeThreadKey;
      } else if (transcriptLoaded && toolCallSummary && paintedOfflineThread.current === activeThreadKey) {
        paintedOfflineThread.current = null;
      }
    }
  }, [transcriptLoaded, entries.length, activeThreadKey, showToolActivity, toolActivity.loading, toolCallSummary]);
  const transcriptPlanIds = useMemo(
    () => new Set(builtEntries.flatMap((entry) => (entry.kind === "plan" ? [String(entry.item.planId || entry.item.id)] : []))),
    [builtEntries],
  );
  const activeRun = runs.filter(run => isActiveRun(run) && run.status !== "queued").sort((a, b) => b.ordinal - a.ordinal)[0];
  // A stale paint is history: it cannot say a run is going on right now.
  const working = Boolean(activeRun) && !shell?.pendingRuntimeRequest && data?.stale !== true;
  // What the activity line says: the live step, a request waiting on the user, or that this copy can't
  // see now. Worked out on every update; the line itself re-renders only when what it says changes.
  const activity = useMemo(() => describeActivity({ items, run: activeRun ?? null, pendingRequest: !!shell?.pendingRuntimeRequest, stale: data?.stale === true, offline, toolDetails: showToolActivity,
    environmentId: (threadId ? threadTarget(threadId).environmentId : undefined) ?? localEnvironmentId }),
    [items, activeRun, shell?.pendingRuntimeRequest, data?.stale, offline, showToolActivity, threadId, localEnvironmentId]);
  const status = isChild && threadId ? conversationStatus(threadId) : botStatus(bot);
  // A page that is not live says so where the Bot's status goes. "Offline" is only claimed when the
  // browser says so or a live socket went away; otherwise the rows are simply a saved copy.
  const liveText = offline
    ? (data?.stale ? t("chat.status.offlineSavedCopy") : t("common.offline"))
    : data?.stale ? t("chat.status.savedCopy") : statusLine(status, t);
  // A topic is titled by its subject, and the line under it says whose it is. Beside topics, the main
  // conversation says it is the main chat: on a phone nothing else in the header tells there are more.
  const statusText = isTopic ? [bot.name, liveText].filter(Boolean).join(" · ") : liveText || (topics.length && !isChild ? t("bots.details.mainThread") : "");
  const contextUsage = useMemo(() => extractContextUsage(shell, runs, items, providers), [shell, runs, items, providers]);
  const emptyTurn = useMemo(
    () => (!working && !archived && !offline && data?.loaded && !data?.stale ? detectEmptyTurnFromTranscript(runs, items) : null),
    [working, archived, offline, data?.loaded, data?.stale, runs, items],
  );
  const verifiedFiles = useMemo(() => extractVerifiedOutputFiles(runs, items), [runs, items]);
  const openTasksSaveSignal = useMemo(() => openTasksSaveSignature(items), [items]);
  const outboxEntries = useSyncExternalStore(subscribeOutbox, outboxSnapshot, outboxSnapshot);
  const hasQueuedOutbox = Boolean(threadId) && outboxEntries.some((item) => item.threadId === threadId);

  const dismissKeyboard = useMemo(() => transcriptDismissBehavior(), [bot.slug, threadId]);
  const { scroller, showJump, onScrollCapture, onUserScrollIntent, scrollToLatest, scrollToEntry, visibleEntries, hiddenCount, loadEarlier, revealEntry } = useChatScroll({ threadKey: activeThreadKey, loaded: transcriptLoaded, stale: data?.stale === true, entries });
  // Record only placeholders that actually rendered inside the visible history window; older
  // entries hidden behind "Load earlier" never painted as placeholders and should open normally.
  useLayoutEffect(() => {
    for (const entry of visibleEntries) {
      if (entry.kind === "tool-group-pending") pendingSlots.current.ids.add(entry.id);
    }
  }, [visibleEntries]);
  // Revert to before one of your messages, T3 Code style: only on a live, idle, local conversation.
  const remote = !!threadId && !!threadTarget(threadId).environmentId;
  const checkpoints = useRuntimeCheckpoints(threadId && !remote ? threadId : null);
  const conversationInstance = useRuntimeInstance(threadId && !remote ? threadId : null);
  const unsupported = useApp((s) => s.allProviders.find((p) => p.instanceId === conversationInstance)?.supportsConversationRollback === false);
  const revertOpen = !!threadId && canRevertConversation({ working, offline, readOnly: archived || data?.stale === true || data?.loaded !== true, waiting: !!shell?.pendingRuntimeRequest, remote, unsupported });
  const revertTargets = useMemo(() => {
    const targets = new Map<string, RevertTarget>();
    if (!revertOpen || !checkpoints.length) return targets;
    for (const entry of entries) {
      if (entry.kind !== "user") continue;
      const target = revertTarget(entry, data?.runs ?? {}, checkpoints);
      if (target) targets.set(entry.id, target);
    }
    return targets;
  }, [revertOpen, entries, data?.runs, checkpoints]);
  const [reverting, setReverting] = useState<{ threadId: string; entryId: string; text: string; target: RevertTarget } | null>(null);
  useEffect(() => { setReverting(null); }, [threadId]);
  const revertTargetsRef = useRef(revertTargets);
  revertTargetsRef.current = revertTargets;
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const revertThread = useRef(threadId);
  revertThread.current = threadId;
  const askRevert = useCallback((entryId: string) => {
    const target = revertTargetsRef.current.get(entryId);
    const entry = entriesRef.current.find((candidate) => candidate.id === entryId);
    const threadId = revertThread.current;
    if (target && threadId && entry?.kind === "user") setReverting({ threadId, entryId, text: entry.text, target });
  }, []);
  const restoreTo = useRef<((text: string) => boolean) | null>(null);
  const finishRevert = (text: string) => {
    setReverting(null);
    // The reverted message goes back in the message box only when that wouldn't overwrite a draft.
    const restored = restoreTo.current?.(text) ?? false;
    toast(restored || !text ? t("chat.revert.done") : t("chat.revert.doneKeptDraft"));
  };
  // Only the latest messages are mounted, so the day they open on can have its divider further up.
  const openDay = visibleEntries[0]?.kind === "date" ? undefined : entries.slice(0, hiddenCount).findLast((e) => e.kind === "date");
  // Older rows of a bounded thread come from T3 page by page; reveal them once they've rendered as hidden entries.
  const [olderLoading, setOlderLoading] = useState(false);
  const [revealOlder, setRevealOlder] = useState<string | null>(null);
  const [stuckThread, setStuckThread] = useState<string | null>(null);
  useEffect(() => { if (revealOlder && revealOlder === threadId && hiddenCount > 0) { setRevealOlder(null); loadEarlier(); } }, [revealOlder, threadId, hiddenCount, loadEarlier]);
  const showEarlier = () => {
    if (hiddenCount > 0) return loadEarlier();
    if (!threadId || olderLoading) return;
    setOlderLoading(true);
    void loadOlderMessages(threadId).then((added) => { setRevealOlder(added ? threadId : null); setStuckThread(added ? null : threadId); }).finally(() => setOlderLoading(false));
  };
  const loadOlderPage = useCallback(async () => {
    if (!threadId || olderLoading || hiddenCount > 0) return;
    setOlderLoading(true);
    try {
      const added = await loadOlderMessages(threadId);
      setRevealOlder(added ? threadId : null);
      setStuckThread(added ? null : threadId);
    } finally {
      setOlderLoading(false);
    }
  }, [hiddenCount, threadId, olderLoading]);
  // Scrolling up loads earlier messages before the top is reached. After a failed load, the button is there to try again.
  const earlierButton = useRef<HTMLButtonElement>(null);
  const loadAhead = useEffectEvent((seen: IntersectionObserverEntry[]) => { if (seen.at(-1)?.isIntersecting) showEarlier(); });
  const hasEarlier = hiddenCount > 0 || (!!data?.hasMoreHistory && !offline && !data.stale);
  useHistoryPrefetch({
    container: scroller,
    view: threadId,
    hasMore: hiddenCount === 0 && !!data?.hasMoreHistory && !offline && !data.stale && stuckThread !== threadId,
    loadOlder: loadOlderPage,
    enabled: showJump && !offline && data?.stale !== true,
    eager: false,
  });
  useEffect(() => {
    if (!hasEarlier || !earlierButton.current || !showJump || olderLoading || stuckThread === threadId) return;
    const observer = new IntersectionObserver(loadAhead, { root: scroller.current, rootMargin: "2000px 0px 0px" });
    observer.observe(earlierButton.current);
    return () => observer.disconnect();
  }, [hasEarlier, showJump, olderLoading, stuckThread, threadId, visibleEntries]);
  const workspace = useMemo(() => ({ workspaceRoot: bot.workspaceRoot, threadId, openFile: openWorkspaceFile }), [bot.workspaceRoot, threadId, openWorkspaceFile]);
  // Ask in the conversation on screen (a side chat or child thread, not always the main one); a failed send must not vanish with the closed viewer.
  const askAboutFile = useCallback(async (fileName: string, text: string, path: string | null = null) => {
    if (!threadId) throw new Error("Conversation unavailable");
    await sendMessage(bot.slug, aboutFilePrompt(fileName, path, text), [], threadId);
  }, [bot.slug, threadId]);

  const greeting = transcriptLoaded && !entries.some((e) => e.kind === "user" || e.kind === "bot");
  // The Bot's own conversation, live and idle: where the starter prompts and the first-reply hint may show.
  const nudgeable = !!threadId && !embedded && !isChild && !archived && !offline && !working && data?.loaded === true && data.stale !== true && !shell?.pendingRuntimeRequest;
  const turnsSoFar = useCompletedTurns();
  // The first reply ever: one message asked, the Bot's answer last, and no earlier finished turn anywhere.
  // Older history not loaded yet means this isn't the start of the conversation; a failed or stopped
  // turn isn't a successful reply.
  const latestRun = runs.reduce<Run | undefined>((latest, run) => (!latest || run.ordinal > latest.ordinal ? run : latest), undefined);
  const firstReply = nudgeable && turnsSoFar <= 1 && !data?.hasMoreHistory && latestRun?.status === "completed" && entries.filter((e) => e.kind === "user").length === 1
    && entries.findLast((e) => e.kind === "user" || e.kind === "bot")?.kind === "bot";
  // Row callbacks keep one identity for the chat's life: a new function would re-render every row.
  const replyTo = useRef({ bot, threadId });
  replyTo.current = { bot, threadId };
  const reply = useCallback((text: string, itemId?: string, partial?: boolean) => {
    const { bot, threadId } = replyTo.current;
    chatDraft(bot, threadId).setReply(threadId && itemId ? { text, threadId, itemId, ...(partial ? { replyPart: true } : {}) } : text);
  }, []);
  // The entry to bring into view, and what to announce when it is there.
  const [jumpTarget, setJumpTarget] = useState<{ id: string; reached: string } | null>(null);
  const [jumpStatus, setJumpStatus] = useState("");
  const jumpThread = useRef(threadId);
  jumpThread.current = threadId;
  useEffect(() => { setJumpTarget(null); setJumpStatus(""); }, [threadId]);
  // A jump's result is a live message: clear it so the next, even identical, result is announced again.
  useEffect(() => {
    if (!jumpStatus) return;
    const timer = window.setTimeout(() => setJumpStatus(""), 1000);
    return () => window.clearTimeout(timer);
  }, [jumpStatus]);
  const jumpToQuoteNow = async (quote: ReplyQuote) => {
    if (typeof quote === "string" || quote.threadId !== threadId || !threadId) { setJumpStatus(t("chat.quote.originalUnavailable")); return; }
    setJumpStatus(t("chat.quote.loadingOriginal"));
    while (!useApp.getState().threadData[threadId]?.items[quote.itemId]) {
      const added = await loadOlderMessages(threadId);
      if (jumpThread.current !== threadId) return;
      if (!added) { setJumpStatus(t("chat.quote.originalUnavailable")); return; }
    }
    setJumpTarget({ id: quote.itemId, reached: t("chat.quote.originalReached") });
  };
  const jumpRef = useRef(jumpToQuoteNow);
  jumpRef.current = jumpToQuoteNow;
  const jumpToQuote = useCallback((quote: ReplyQuote) => jumpRef.current(quote), []);
  useEffect(() => {
    if (!jumpTarget) return;
    const entry = entries.find((candidate) => candidate.id === jumpTarget.id);
    if (!entry) { setJumpStatus(t("chat.quote.originalUnavailable")); setJumpTarget(null); return; }
    const element = Array.from(scroller.current?.querySelectorAll<HTMLElement>("[data-chat-entry]") ?? []).find((node) => node.dataset.chatEntry === jumpTarget.id);
    if (!element) { revealEntry(jumpTarget.id); return; }
    scrollToEntry(element, { block: "center" });
    element.focus({ preventScroll: true });
    element.classList.remove("chat-jump-highlight");
    void element.offsetWidth;
    element.classList.add("chat-jump-highlight");
    window.setTimeout(() => element.classList.remove("chat-jump-highlight"), 2000);
    setJumpStatus(jumpTarget.reached); setJumpTarget(null);
  }, [jumpTarget, entries, visibleEntries, t]);
  // A notification opened this chat on a request card: bring it into view once it has loaded. One that
  // isn't a card here (a child's approval shows under the chat) leaves the chat at its latest message.
  const requestFocus = useApp((s) => s.requestFocus?.thread === threadId ? s.requestFocus.request : null);
  const pendingRequest = shell?.pendingRuntimeRequest?.id;
  useEffect(() => {
    if (!requestFocus || !transcriptLoaded) return;
    const isLivePendingCard = (entry: Entry | undefined) => {
      if (!entry) return false;
      if (entry.kind === "approval" || entry.kind === "question") return requestStatus(entry.item, entry.request) === "pending";
      if (entry.kind === "secret") return secretStatus(entry.item) === "pending";
      if (entry.kind === "card") return cardState(entry.item, !!threadId && entry.item.threadId === threadTarget(threadId).threadId).kind === "pending";
      return false;
    };
    let card = requestEntryId(entries, requestFocus);
    // If the notified request was already answered while another request is still waiting, jump to the live one.
    if (card && !isLivePendingCard(entries.find((entry) => entry.id === card))) {
      const fallback = entries.find(isLivePendingCard);
      if (fallback) card = fallback.id;
    }
    // A saved copy, or one kept from an earlier visit, may predate the request: while the thread
    // still says it is waiting on it, the card is on its way.
    if (!card && (data.stale || pendingRequest === requestFocus)) return;
    useApp.setState({ requestFocus: null });
    if (card) setJumpTarget({ id: card, reached: t("chat.quote.requestReached") });
    else scrollToLatest("auto");
  }, [requestFocus, transcriptLoaded, data?.stale, entries, pendingRequest, threadId, t]);
  const citeTo = useRef<((quote: string) => void) | null>(null);
  const cite = useCallback((quote: string) => citeTo.current?.(quote), []);
  const voiceObservation = useMemo(() => {
    const lastUser = entries.findLastIndex((e) => e.kind === "user");
    const replies = entries.slice(lastUser + 1).flatMap((e) => (e.kind === "bot" && e.text ? [e] : []));
    return { replyId: replies.at(-1)?.id ?? null, replyText: replies.map((e) => e.text).join("\n\n"), working, waiting: !!shell?.pendingRuntimeRequest };
  }, [entries, working, shell?.pendingRuntimeRequest]);

  // Preload approval/question/secret/request card chunks as soon as the thread signals a pending request.
  useEffect(() => {
    if (!shell?.pendingRuntimeRequest) return;
    void loadCards().catch(() => {});
    void loadT3Cards().catch(() => {});
  }, [shell?.pendingRuntimeRequest]);

  return (
    <section className="chat-view relative flex h-full min-w-0 flex-1 flex-col bg-chat">
      <div className="contents" inert={!!exchangeBot}>
      <span className="sr-only" role="status">{jumpStatus}</span>
      {!embedded && <header className="chat-header pointer-events-none absolute inset-x-0 top-0 z-10 flex h-[52px] items-center gap-2 bg-gradient-to-b from-[var(--bg-chat)] from-50% to-transparent px-3">
        <div className="chat-header-start flex min-w-max flex-1 items-center">
          {focusMode && !onBack && <FocusExit />}
          {(onBack || isChild) && (
            <IconButton onClick={isChild ? () => backToThread(bot, isTopic ? null : shell?.lineage.parentThreadId ?? null) : onBack} className="chat-back pointer-events-auto shrink-0" aria-label={isChild && !isTopic ? t("chat.backToParentThread") : t("common.back")}>
              <ChevronLeft size={24} />
            </IconButton>
          )}
        </div>
        <button onClick={() => setDetailsOpen(!detailsOpen)} onPointerEnter={preloadDetails} onFocus={preloadDetails} className="chat-title pointer-events-auto flex h-8 min-w-0 shrink items-center gap-2 rounded-full border border-line bg-chat/80 pr-3.5 pl-1.5 backdrop-blur hover:bg-hover" title={detailsOpen ? t("common.hideDetails") : t("chat.viewDetails")} aria-expanded={detailsOpen} aria-description={detailsOpen ? t("common.hideDetails") : t("chat.showDetails")}>
          <ActivityAvatar threadId={threadId} status={status} shape={identity.shape} color={identity.color} picture={identity.avatarImage} petdex={identity.avatarPetdex} animation={identity.avatarAnimation} size={24} />
          <span className="chat-title-text min-w-0"><span className="chat-title-name flex min-w-0 items-center gap-1.5 text-[13.5px]"><span className="truncate">{identity.name}</span>{threadId && threadTarget(threadId).environmentId && <MachineBadge environmentId={threadTarget(threadId).environmentId!} />}</span>{statusText && <span className="chat-status block truncate text-[11px] text-muted">{statusText}</span>}</span>
          <ChevronDown size={13} aria-hidden="true" className={clsx("shrink-0 text-muted transition-transform", detailsOpen && "rotate-180")} />
        </button>
        <div className="chat-header-end flex min-w-max flex-1 items-center justify-end">
          <div className="chat-header-actions pointer-events-auto flex shrink-0 items-center gap-1">
            {contextUsage && threadId && !archived && (
              <ContextMeter
                usage={contextUsage}
                disabled={offline || working}
                onCompact={() => sendMessage(bot.slug, "/compact", [], threadId)}
                // Same as the composer's Start fresh: its next message opens a new session in this chat.
                onStartFresh={canStartFresh(threadId) ? () => chatDraft(bot, threadId).setFresh(true) : undefined}
              />
            )}
            <ComputerReturnButton bot={bot} />
            <DevServerPill bot={bot} />
            <TopicsButton bot={bot} topics={topics} threadId={threadId} compact={detailsOpen} />
            {threadId && !archived && <SideChatsButton bot={bot} threadId={threadId} compact={detailsOpen} />}
            <ChatActions key={threadId ?? bot.slug} bot={bot} threadId={threadId} topics={topics} archived={archived} offline={offline} entries={builtEntries} />
          </div>
        </div>
      </header>}

      <div
        ref={scroller}
        {...dismissKeyboard}
        onScrollCapture={onScrollCapture}
        onWheel={onUserScrollIntent}
        onPointerDownCapture={onUserScrollIntent}
        onPointerMoveCapture={(event) => { if (event.buttons) onUserScrollIntent(event); }}
        onTouchStartCapture={onUserScrollIntent}
        onTouchMoveCapture={onUserScrollIntent}
        onKeyDown={onUserScrollIntent}
        className="chat-scroller scroll-thin min-h-0 flex-1 overflow-y-auto"
      >
        <WorkspaceFileContext value={workspace}>
        <MessageReviews key={threadId} threadId={threadId ?? null} readOnly={archived || data?.stale === true}>
        <div className={clsx("chat-messages mx-auto flex w-full max-w-[960px] flex-col px-4 pb-4", embedded ? "pt-3" : "pt-16")}>
          <ChatBanners bot={bot} threadId={threadId} data={data} isChild={isChild} offline={offline} loading={waitingForToolActivity} />
          {threadId && !embedded && !archived && !offline && <ChatThreadMetaBar threadId={threadId} initialTags={shell?.tags} />}
          {greeting && !embedded && (
            <BotBubble text={settings?.userName ? t("chat.greetingNamed", { name: settings.userName }) : t("chat.greeting")} />
          )}
          {greeting && nudgeable && <StarterPrompts bot={bot} threadId={threadId} />}
          {hasEarlier && <button ref={earlierButton} className="mx-auto my-3 rounded-full bg-card px-4 py-2 text-[13px] text-muted hover:bg-hover disabled:opacity-60" disabled={olderLoading} onClick={showEarlier}>{olderLoading ? t("common.loading") : t("chat.loadEarlier")}</button>}
          {openDay?.kind === "date" && <DateSep at={openDay.at} />}
          {visibleEntries.map((e, i) => (
            <div key={e.id} className="chat-entry" data-chat-entry={e.id} tabIndex={-1}>
              <EntryView entry={e} prevKind={visibleEntries[i - 1]?.kind} bot={bot} threadId={threadId!} onOpenFile={openWorkspaceFile} onReply={archived ? undefined : reply} onCite={archived ? undefined : cite} onJump={jumpToQuote} accent={settings?.accent ?? "bot"} onAsk={archived ? undefined : askAboutFile} toolActivity={toolActivityModule} toolActivityLoading={e.kind === "tool-group-pending" ? toolActivity.loading : undefined} hydratedToolGroup={e.kind === "tool-group" && pendingSlots.current.ids.has(e.id)} onRevert={revertTargets.has(e.id) ? askRevert : undefined} />
              {(e.kind === "bot" || e.kind === "user") && <ReviewCards itemId={e.id} />}
            </div>
          ))}
          {firstReply && !onPhone() && <HabitHint bot={bot} threadId={threadId} />}
          {emptyTurn && threadId && (
            <RetryableCard>
              {({ key, loading, failed }) => (
                <EmptyTurnCard
                  key={key}
                  loading={loading}
                  failed={failed}
                  runId={emptyTurn.runId}
                  disabled={offline}
                  onRetry={({ idempotencyKey }) => sendMessage(bot.slug, emptyTurn.promptText || "Please try again.", [], threadId, idempotencyKey)}
                />
              )}
            </RetryableCard>
          )}
          {verifiedFiles.length > 0 && (
            <RetryableCard>
              {({ key, loading, failed }) => (
                <OutputVerificationBar
                  key={key}
                  loading={loading}
                  failed={failed}
                  files={verifiedFiles}
                  disabled={offline || working}
                  onOpenFile={openWorkspaceFile}
                  onRedo={archived || !threadId ? undefined : (missingPaths) =>
                    sendMessage(
                      bot.slug,
                      `These claimed files were not found on disk: ${missingPaths.map((p) => `\`${p}\``).join(", ")}. Please create or save them.`,
                      [],
                      threadId,
                    )}
                />
              )}
            </RetryableCard>
          )}
          {threadId && !archived && <PendingMemoryTaint bot={bot} threadId={threadId} items={items} runCount={runs.length} />}
          {threadId && <ConversationWork threadId={threadId} readOnly={archived} offline={offline} transcriptPlanIds={transcriptPlanIds} />}
          {threadId && <WatchdogNotice bot={bot} threadId={threadId} currentThreadId={threadId} active={!offline && data?.stale !== true && (working || !!shell?.pendingRuntimeRequest)} />}
          {threadId && <ThreadFeedbackCards threadId={threadId} readOnly={archived} bot={bot} />}
          {threadId && <ReviewCards visible={visibleEntries} />}
          {threadId && !archived && <ChildApprovals bot={bot} threadId={threadId} />}
          {threadId && <ForceStop threadId={threadId} items={items} readOnly={archived} />}
          {!archived && <ChatActivityLine threadId={threadId} activity={activity} live={!offline && data?.stale !== true} shape={identity.shape} color={identity.color} picture={identity.avatarImage} petdex={identity.avatarPetdex} animation={identity.avatarAnimation} />}
          {threadId === bot.mainThreadId && !embedded && <BotThreadsCard bot={bot} />}
        </div>
        </MessageReviews>
        </WorkspaceFileContext>
      </div>

      {showJump && (
        <button
          onClick={() => scrollToLatest("smooth")}
          className="absolute bottom-28 left-1/2 z-10 grid size-8 -translate-x-1/2 place-items-center rounded-full border border-line bg-elevated shadow-[var(--shadow-pop)]"
          aria-label={t("chat.scrollToLatest")}
        >
          <ArrowDown size={15} />
        </button>
      )}

      {threadId && !embedded && <SideChatPill bot={bot} parentThreadId={threadId} />}
      {voiceChat && threadId && <VoiceDock bot={identity === bot ? bot : { ...bot, ...identity }} threadId={threadId} observation={voiceObservation} onEnd={() => setVoiceChat(false)} onFail={() => { toast(t("chat.needsConnection")); setVoiceChat(false); }} />}
      {threadId && !embedded && !isChild && !archived && (
        <OpenTasksBar
          botSlug={bot.slug}
          working={working}
          offline={offline}
          queued={hasQueuedOutbox}
          saveSignal={openTasksSaveSignal}
          onResume={async (prompt, _task, messageId) => {
            await sendMessage(bot.slug, prompt, [], threadId, messageId);
            return outboxSnapshot().some((item) => item.id === messageId) ? "queued" : "delivered";
          }}
          onNotify={toast}
        />
      )}
      {archived ? <div className="shrink-0 px-5 py-5 text-center text-[13px] text-fg">{t("chat.archivedReadOnly")}</div> : <ChatComposer key={threadId ?? bot.slug} bot={bot} threadId={threadId} latestRun={latestRun ?? null} citeTo={citeTo} restoreTo={restoreTo} working={working} embedded={embedded} offline={offline} inVoiceChat={voiceChat || startingVoiceChat} suppressEntryFocus={suppressEntryFocus} onVoiceChat={async () => {
        if (!threadId || voiceChat || startingVoiceChat || !voiceChatSupported()) return;
        const token = ++voiceChatToken.current;
        setStartingVoiceChat(true);
        // Fetch the dock while the microphone prompt is up.
        void loadVoiceDock().catch(() => {});
        try {
          const problem = shouldProbeMicrophoneForBrowserSpeech() ? await requestMicrophone() : null;
          if (voiceChatToken.current !== token) return;
          if (problem) toast(problem); else setVoiceChat(true);
        } finally {
          if (voiceChatToken.current === token) setStartingVoiceChat(false);
        }
      }} />}
      {reverting && reverting.threadId === threadId && <MessageRevertDialog threadId={reverting.threadId} snippet={reverting.text} target={reverting.target} onClose={() => setReverting(null)} onReverted={() => finishRevert(reverting.text)} onFail={() => { toast(t("chat.needsConnection")); setReverting(null); }} />}
      {openFile && <FileViewer bot={bot} threadId={threadId} path={openFile.path} itemId={openFile.itemId} onOpenFile={openWorkspaceFile} onClose={() => setOpenFile(null)} onAsk={archived ? undefined : askAboutFile} />}
      </div>
      {exchangeBot && !embedded && <BotExchange bot={bot} other={exchangeBot} loading={<section className="bot-exchange absolute inset-0 z-30 bg-chat" aria-busy="true" aria-label={`Bot exchange between ${bot.name} and ${exchangeBot.name}`} />} onFail={() => { toast(t("chat.needsConnection")); openExchange(null); }} />}
      {openSideChatId && threadId && (
        <SideChatSheet
          bot={bot}
          parentThreadId={threadId}
          threadId={openSideChatId}
          loading={
            <PendingCancel
              key={openSideChatId}
              onCancel={() => cancelSideChatOpen(openSideChatId)}
              onInteract={(target) => {
                sideChatInteracted.current = target instanceof Element && target.closest(".side-chat-pill") ? null : openSideChatId;
              }}
            />
          }
          onFail={() => { cancelSideChatOpen(openSideChatId); toast(t("chat.needsConnection")); }}
        >
          <Chat
            key={openSideChatId}
            bot={bot}
            threadId={openSideChatId}
            embedded
            suppressEntryFocus={() => {
              if (sideChatInteracted.current !== openSideChatId) return false;
              const active = document.activeElement;
              return Boolean(active && active !== document.body && active !== document.documentElement && !active.closest(".side-chat-sheet"));
            }}
          />
        </SideChatSheet>
      )}
    </section>
  );
}

/**
 * A report from a thread that isn't a Bot (a launched thread, a delegated task, a thread on another machine):
 * one line like a Bot-to-Bot message, which opens to the full message and a link to the thread.
 */
function ThreadReport({ entry, bot }: { entry: Extract<Entry, { kind: "thread-report" }>; bot: Bot }) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  // Subscribed so the badge drops once the machines load and name this machine's own environment id.
  useApp((s) => s.machines);
  const remote = entry.sender?.environmentId ? threadTarget(threadKey({ threadId: entry.sender.threadId, environmentId: entry.sender.environmentId })).environmentId ?? null : null;
  return (
    <div className="thread-report fade-up flex flex-col items-center px-2 py-3 text-[12.5px] text-muted">
      <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((value) => !value)} className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md px-1 hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2">
        {entry.self ? (
          // A message this chat sent itself (#555): never framed as coming from another Bot or thread.
          <span className="shrink-0">Sent to <span className="text-fg">{entry.title}</span></span>
        ) : <>
          <span className="shrink-0">Message from</span>
          {/* The sender's name gives way last: the summary shrinks first, then the machine. */}
          <span className="min-w-[4ch] shrink-[0.1] truncate text-fg" title={entry.title}>{entry.title}</span>
        </>}
        {remote && <MachineBadge environmentId={remote} className="min-w-0 shrink-[0.5]" />}
        {entry.summary && <span className="min-w-0 flex-1 basis-0 truncate text-left" title={entry.summary}>· {entry.summary}</span>}
        <ChevronDown size={13} aria-hidden="true" className={clsx("shrink-0 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div id={bodyId} className="mt-2 w-full max-w-[640px] min-w-0 rounded-2xl bg-card px-3.5 py-2.5 text-left">
          <div className="md text-[14px] leading-[22px] text-fg [overflow-wrap:anywhere]"><ReportScope sender={remote && entry.sender ? entry.sender : null}><MessageImages><MessageContent text={entry.text} /></MessageImages></ReportScope></div>
          <div className="mt-1.5 flex items-center justify-between gap-3 text-[12px]">
            <MessageTime at={entry.at} />
            {entry.sender && <ReportThreadLink bot={bot} sender={entry.sender} title={entry.title} />}
          </div>
        </div>
      )}
    </div>
  );
}

const openNoReportFile = () => {};

/**
 * A report from another machine names that machine's files: its pictures are signed by its own thread
 * there, and its paths never resolve against this Bot's workspace. A report from this machine keeps
 * the conversation's scope.
 */
function ReportScope({ sender, children }: { sender: { threadId: string; environmentId: string | null } | null; children: React.ReactNode }) {
  // What it keeps belongs to the conversation showing it, so deleting that takes the copies too.
  const viewer = useContext(WorkspaceFileContext)?.threadId;
  // Only a machine paired directly signs files: through T3's link (or none) its pictures are the copies this
  // device kept, or alt text. The thread stays named, so what is on screen outlives the route.
  const signs = useApp((s) => !!sender?.environmentId && machineSigns(sender.environmentId, s.machines));
  const scope = useMemo(() => sender ? { workspaceRoot: "", threadId: sender.environmentId ? threadKey({ threadId: sender.threadId, environmentId: sender.environmentId }) : null, canSign: signs, ...(viewer ? { assetOwner: `view:${viewer}` } : {}), openFile: openNoReportFile } : null, [sender?.threadId, sender?.environmentId, viewer, signs]);
  return scope ? <WorkspaceFileContext value={scope}>{children}</WorkspaceFileContext> : <>{children}</>;
}

/** Opens the sending thread beside this Bot; a machine the gateway can't reach hands off to T3 Code. */
function ReportThreadLink({ bot, sender, title }: { bot: Bot; sender: { threadId: string; environmentId: string | null }; title: string }) {
  const t = useT();
  const machine = useApp((s) => sender.environmentId ? s.machines?.find((candidate) => candidate.environmentId === sender.environmentId) : undefined);
  // threadKey reads this machine's own environment id as a local thread.
  const key = threadKey({ threadId: sender.threadId, environmentId: sender.environmentId ?? undefined });
  const local = !threadTarget(key).environmentId;
  const inApp = local || (!!machine && machine.route !== "none");
  const href = local ? `?bot=${encodeURIComponent(botReferenceKey(bot))}&thread=${encodeURIComponent(sender.threadId)}`
    : inApp ? `?bot=${encodeURIComponent(botReferenceKey(bot))}&environment=${encodeURIComponent(sender.environmentId!)}&thread=${encodeURIComponent(sender.threadId)}`
    : threadLink({ kind: "remote", threadId: sender.threadId, environmentId: sender.environmentId!, label: machine?.label ?? "Another machine" });
  return <a className="md-link shrink-0" href={href} target={inApp ? undefined : "_blank"} rel={inApp ? undefined : "noreferrer"} title={t("chat.openThreadTitle", { title })} data-thread-id={sender.threadId} onClick={(e) => {
    if (inApp && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) { e.preventDefault(); selectThread(bot, key); }
  }}>{t("chat.openThread")}</a>;
}

function ReplyChip({ quote, onJump }: { quote: ReplyQuote; onJump?: (quote: ReplyQuote) => void }) {
  const t = useT();
  const text = replyText(quote), label = replyLabel(text);
  // The visible quote is the button's name (WCAG 2.5.3); the description carries what a click does.
  if (typeof quote === "string" || !onJump) return <div><p className="chat-reply-chip" title={text}>{label}</p></div>;
  return <button type="button" className="chat-reply-chip" title={text} aria-description={t("chat.quote.jumpDescription")} onClick={() => onJump(quote)}>{label}</button>;
}

function duration(seconds: number) {
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

const EntryView = memo(function EntryView({ entry, prevKind, bot, threadId, onOpenFile, onReply, onCite, onJump, accent, onAsk, toolActivity, toolActivityLoading, hydratedToolGroup, onRevert }: { entry: Entry; prevKind?: Entry["kind"]; bot: Bot; threadId: string; onOpenFile: (p: string) => void; onReply?: (text: string, itemId?: string, partial?: boolean) => void; onCite?: (text: string) => void; onJump?: (quote: ReplyQuote) => void; accent: string; onAsk?: (fileName: string, text: string, path?: string | null) => Promise<void>; toolActivity: ToolActivity | null; toolActivityLoading?: boolean; hydratedToolGroup?: boolean; onRevert?: (entryId: string) => void }) {
  const t = useT();
  const tight = prevKind === entry.kind && (entry.kind === "bot" || entry.kind === "user");
  switch (entry.kind) {
    case "date":
      return <DateSep at={entry.at} />;
    case "event":
      return <EventLine entry={entry} />;
    case "routine-report":
      return <RoutineReportLine entry={entry} bot={bot} />;
    case "automated":
      return <RetryableCard>{({ key, loading, failed }) => <AutomatedCard key={key} loading={loading} failed={failed} entry={entry} />}</RetryableCard>;
    case "model-switch":
      return <p className="chat-model-switch">{entry.text}</p>;
    case "voice-call":
      return <p className="chat-voice-call"><AudioLines size={16} aria-hidden="true" />Voice chat <span>· {duration(entry.seconds)}</span></p>;
    case "bot-event":
      return <BotEvent bots={entry.bots} count={entry.count} last={{ threadId, id: entry.messageId, direction: entry.direction }} />;
    case "user":
      return (
        <MessageImages>
        <div className={clsx("fade-up flex flex-col items-end", tight ? "mt-1" : "mt-3")}>
        <ChatMessageActions text={entry.text} at={entry.at} threadId={threadId} itemId={entry.id} runId={entry.runId} onReply={onReply} onCite={onCite} onRevert={onRevert ? () => onRevert(entry.id) : undefined} side="user" className="flex w-full flex-col items-end">
          {entry.replyTo && <ReplyChip quote={entry.replyTo} onJump={onJump} />}
          {entry.attachments.length > 0 && <AttachmentList attachments={entry.attachments} onAsk={onAsk} />}
          {entry.text && (
            <div
              data-message-body="plain" className="bubble rounded-[18px] px-3.5 py-[7px] text-[14px] leading-[22px] whitespace-pre-wrap"
              style={(accent === "bot" && bubbleColors(bot.color)) || { background: "var(--bubble-user)", color: "var(--bubble-user-fg)" }}
            >
              <UserMessageText text={entry.text} muted={accent === "bot" && bubbleColors(bot.color) !== null} />
            </div>
          )}
        </ChatMessageActions>
        <MessageTime at={entry.at} align="end" className="mt-0.5 px-1" />
        </div>
        </MessageImages>
      );
    case "thread-report":
      return <ThreadReport entry={entry} bot={bot} />;
    case "bot":
      return (
        <BotReplyRow
          entry={entry}
          tight={tight}
          threadId={threadId}
          onReply={onReply}
          onCite={onCite}
          onAsk={onAsk}
        />
      );
    case "approval":
      return <RetryableCard>{({ key, loading, failed }) => <ApprovalCard key={key} loading={loading} failed={failed} entry={entry} threadId={threadId} />}</RetryableCard>;
    case "question":
      // Archived conversations pass no reply handler: they are read-only.
      return <RetryableCard>{({ key, loading, failed }) => <QuestionCard key={key} loading={loading} failed={failed} entry={entry} threadId={threadId} readOnly={!onReply} />}</RetryableCard>;
    case "secret":
      return <RetryableCard>{({ key, loading, failed }) => <SecretCard key={key} loading={loading} failed={failed} entry={entry} threadId={threadId} />}</RetryableCard>;
    case "mcp-sign-in":
      return <RetryableCard>{({ key, loading, failed }) => <McpSignInCard key={key} loading={loading} failed={failed} notice={entry.notice} />}</RetryableCard>;
    case "subagent":
      return <SubagentCard entry={entry} bot={bot} threadId={threadId} />;
    case "plan":
      return <RetryableCard>{({ key, loading, failed }) => <PlanItemMessage key={key} loading={loading} failed={failed} item={entry.item} threadId={threadId} />}</RetryableCard>;
    case "file":
      return <FileCard entry={entry} bot={bot} onOpen={onOpenFile} />;
    case "image":
      return <ToolImage entry={entry} threadId={threadId} botName={bot.name} />;
    case "page":
      return <RetryableCard>{({ key, loading, failed }) => <PageCard key={key} loading={loading} failed={failed} entry={entry} threadId={threadId} onAsk={onAsk ? (text) => onAsk(entry.title, text, entry.artifactPath ?? `attachment:${entry.attachmentId}`) : undefined} />}</RetryableCard>;
    case "mcp-app":
      return <div className="my-2 w-full max-w-[720px]"><RetryableCard>{({ key, loading, failed }) => <McpAppWidget key={key} loading={loading} failed={failed} threadId={threadId} server={entry.server} html={entry.html} resourceUri={entry.resourceUri} title={entry.title} height={entry.height} />}</RetryableCard></div>;
    case "workflow":
      return <div className="my-2 w-full max-w-[560px]"><RetryableCard>{({ key, loading, failed }) => <WorkflowCard key={key} loading={loading} failed={failed} workflow={entry.workflow} />}</RetryableCard></div>;
    case "error":
      return <ErrorLine message={entry.message} detail={entry.detail} link={entry.link} />;
    case "card":
      return <RetryableCard>{({ key, loading, failed }) => <RequestCard key={key} loading={loading} failed={failed} entry={entry} threadId={threadId} />}</RetryableCard>;
    case "timeline":
      return <TimelineLine entry={entry} bot={bot} threadId={threadId} />;
    case "unknown":
      return <UnknownItemLine entry={entry} threadId={threadId} />;
    case "tool-group":
      return toolActivity ? <ChatToolCallGroup view={toolActivity} entry={entry} threadId={threadId} onOpenFile={onOpenFile} hydrated={hydratedToolGroup} /> : null;
    case "read-images":
      return <ReadImageStrip images={entry.images} threadId={threadId} loading={<ReadImagesLoading threadId={threadId} />} />;
    case "tool-group-pending":
      return (
        <div
          className="my-1 flex min-h-[36px] max-w-[min(100%,640px)] min-w-0 items-center gap-2 rounded-[14px] border border-line bg-card px-2.5 py-1.5 text-[13px] leading-[18px] text-muted"
          role="status"
          aria-busy={toolActivityLoading || undefined}
          data-tool-group-pending={toolActivityLoading ? "true" : "offline"}
        >
          {toolActivityLoading ? <Spinner size={14} /> : <span aria-hidden="true" className="inline-block size-3.5 shrink-0 rounded-full border border-line-strong" />}
          <span className="truncate">{t("chat.tools.count", { count: entry.count })}</span>
        </div>
      );
  }
});

/** An empty square holds the row's height until the view loads, unless its machine can't sign: there may be nothing to show. */
function ReadImagesLoading({ threadId }: { threadId: string }) {
  return useApp((s) => signsFiles(threadId, s.machines)) ? <div className="my-1.5 grid w-full max-w-[440px] grid-cols-4 gap-1.5"><span className="aspect-square" /></div> : null;
}

const ChatToolCallGroup = memo(function ChatToolCallGroup({
  view,
  entry,
  threadId,
  onOpenFile,
  hydrated = false,
}: {
  view: ToolActivity;
  entry: Extract<Entry, { kind: "tool-group" }>;
  threadId: string;
  onOpenFile: (path: string) => void;
  hydrated?: boolean;
}) {
  const resolveImage = useMemo(() => view.toolImageResolver(threadId), [view, threadId]);
  return <view.ToolCallGroup entry={entry} threadId={threadId} onOpenFile={onOpenFile} resolveImage={resolveImage} hydrated={hydrated} />;
});

function BotReplyRow({
  entry,
  tight,
  threadId,
  onReply,
  onCite,
  onAsk,
}: {
  entry: Extract<Entry, { kind: "bot" }>;
  tight: boolean;
  threadId: string;
  onReply?: (text: string, itemId?: string, partial?: boolean) => void;
  onCite?: (text: string) => void;
  onAsk?: (fileName: string, text: string, path?: string | null) => Promise<void>;
}) {
  const [speechHighlight, setSpeechHighlight] = useState<ListenHighlight | null>(null);
  return (
    <MessageImages>
      <div className={tight ? "mt-1" : "mt-3"}>
        {entry.attachments.length > 0 && <AttachmentList attachments={entry.attachments} align="start" onAsk={onAsk} />}
        {entry.text && (
          <BotBubble
            text={entry.text}
            at={entry.at}
            threadId={threadId}
            itemId={entry.id}
            runId={entry.runId}
            onReply={onReply}
            onCite={onCite}
            streaming={entry.streaming}
            spokenBubble={speechHighlight?.bubble}
          />
        )}
        <div className="mt-0.5 flex items-center gap-1 px-1">
          <MessageTime at={entry.at} />
          {entry.text && !entry.streaming && <ListenButton replyId={entry.id} text={entry.text} compact onHighlight={setSpeechHighlight} />}
        </div>
      </div>
    </MessageImages>
  );
}

export function BotBubble({ text, at, threadId, itemId, runId, onReply, onCite, streaming = false, spokenBubble }: { text: string; at?: string; threadId?: string; itemId?: string; runId?: string | null; onReply?: (text: string, itemId?: string, partial?: boolean) => void; onCite?: (text: string) => void; streaming?: boolean; spokenBubble?: number }) {
  // Agents often write several short paragraphs; they read best as stacked bubbles.
  const workspace = useContext(WorkspaceFileContext);
  // Files linked here open as this message saw them. A message still streaming shows the live file: the Bot
  // may still be writing it, and the snapshot is taken once the message is complete.
  const bubbleWorkspace = useMemo(() => (workspace && itemId && !streaming ? { ...workspace, itemId } : workspace), [workspace, itemId, streaming]);
  // A bubble that is only a file link is drawn by the file stack below, with its card, player or thumbnail.
  const stackPaths = useMemo(() => workspace ? new Set(messageFileLinks(text, (href) => workspaceLinkPath(href, workspace.workspaceRoot, workspace.fromPath), streaming).map((link) => link.path)) : null, [text, workspace, streaming]);
  const parts = splitBubbles(text).map((part, bubble) => ({ part, bubble })).filter(({ part }) => {
    const solo = workspace && soloMarkdownLink(part, (href) => workspaceLinkPath(href, workspace.workspaceRoot, workspace.fromPath));
    return !solo || !stackPaths?.has(solo.path);
  });
  return (
    <ChatMessageActions text={text} at={at} threadId={threadId} itemId={itemId} runId={runId} onReply={onReply} onCite={onCite} side="bot">
      <WorkspaceFileContext value={bubbleWorkspace}>
        <MessageImages>
          <FileStackContext.Provider value={stackPaths}>
          <div data-message-body="markdown" className="stack-left flex flex-col items-start gap-1">
            {parts.map(({ part: p, bubble }, i) => {
              // Keep the same block split during and after streaming so tables, diagrams,
              // and highlighted code blocks stay mounted and preserve interactive state across completion.
              const blocks = parts.length === 1 ? markdownBlocks(p) : [p];
              const activeBubble = streaming && i === parts.length - 1;
              const spoken = spokenBubble === bubble;
              return (
                <div
                  key={i}
                  data-speech-paragraph={spoken ? "active" : undefined}
                  className={clsx("md bubble fade-up rounded-[18px] bg-bubble-bot px-3.5 py-[7px] text-[14px] leading-[22px] break-words", spoken && "ring-1 ring-accent/40")}
                >
                  {blocks.map((block, b) => (
                    <MessageContent key={b} text={block} isAnimating={activeBubble && b === blocks.length - 1} />
                  ))}
                </div>
              );
            })}
            <MessageFileStack text={text} streaming={streaming} />
          </div>
          </FileStackContext.Provider>
        </MessageImages>
      </WorkspaceFileContext>
    </ChatMessageActions>
  );
}

const MESSAGE_COMPONENTS = { a: MessageLink, p: MessageParagraph, img: WorkspaceMessageImage };

const MessageContent = memo(function MessageContent({ text, isAnimating = false }: { text: string; isAnimating?: boolean }) {
  const workspace = useContext(WorkspaceFileContext);
  const bots = useApp((s) => s.bots);
  // Bot polling replaces objects even when names have not changed. Markdown
  // parsing depends on those names, not on labels, run status or timestamps.
  const referencesKey = JSON.stringify(Object.values(bots).map((b) => ({ slug: b.slug, name: b.name })));
  // A workspace path stays as written for a link or a picture; a host path elsewhere only for a picture, video or sound
  // (`keepsLocalImageSrc`), never for a link.
  const urlTransform = useCallback<UrlTransform>(
    (url, key, node) =>
      parseThreadLink(url) || url.startsWith("bot:") || (workspace && workspaceLinkPath(url, workspace.workspaceRoot, workspace.fromPath)) || keepsLocalImageSrc(url, key, node?.tagName)
        ? url
        : defaultUrlTransform(url),
    [workspace],
  );
  return useMemo(
    () => (
      <RichMarkdown
        bots={Object.values(bots).map((b) => ({ slug: b.slug, name: b.name }))}
        components={MESSAGE_COMPONENTS}
        urlTransform={urlTransform}
        isAnimating={isAnimating}
      >
        {text}
      </RichMarkdown>
    ),
    [text, referencesKey, urlTransform, isAnimating],
  );
});

/** Inside a Bot message: the files its stack draws under the text. */
const FileStackContext = createContext<ReadonlySet<string> | null>(null);

/** A paragraph holding nothing but a workspace-file link renders as the file card, or nothing when the stack below draws that file. */
function MessageParagraph({ node, children }: ComponentPropsWithoutRef<"p"> & ExtraProps) {
  const workspace = useContext(WorkspaceFileContext);
  const stackPaths = useContext(FileStackContext);
  const solo = workspace && node ? soloFileLinkParagraph(node, (href) => workspaceLinkPath(href, workspace.workspaceRoot, workspace.fromPath)) : null;
  if (!solo || !workspace) return <p>{children}</p>;
  // Only links the stack found are left to it; a reference-style link, say, keeps its card here.
  if (stackPaths?.has(solo.path)) return null;
  const name = solo.text.trim() || solo.path.split("/").at(-1) || solo.path;
  return <DocumentCard name={name} detail={fileTypeLabel(solo.path)} kind={fileGlyphKind(solo.path)} workspacePath={solo.path} onOpen={() => workspace.openFile(solo.path, { itemId: workspace.itemId })} />;
}

/** Links to the user's Executor (sign-in links Bots post) render as Connect cards. */
function MessageLink({ href, children }: { href?: string; children?: React.ReactNode }) {
  const workspace = useContext(WorkspaceFileContext);
  const executorUrl = useApp((s) => s.executorUrl);
  const projectsOn = useProjectsOn();
  const bots = useApp((s) => s.bots);
  const historical = useApp((s) => s.historicalBots);
  const threads = useApp((s) => s.threads);
  const selectedBot = useApp((s) => s.selected ? s.bots[s.selected] ?? s.historicalBots[s.selected] : undefined);
  const reference = href ? parseThreadLink(href) : null;
  const mentioned = href?.startsWith("bot:") ? bots[decodeURIComponent(href.slice(4))] : reference ? [...Object.values(bots), ...Object.values(historical)].find((b) => b.mainThreadId === reference.threadId) : undefined;
  if (mentioned) return <BotMention bot={mentioned} />;
  if (reference) {
    const thread = threads[reference.threadId];
    const owner = thread && Object.values(bots).find((b) => b.projectId === thread.projectId);
    if (thread && owner) {
      const identity = threadIdentity(owner, thread.id, threads, topicsOf(owner).keys);
      return <button className={`bot-mention inline-flex items-center gap-1 rounded-md align-baseline font-medium hover:bg-hover hover:underline ${MENTION_FOCUS}`} style={{ color: botTextColor(owner.color) }} onClick={() => selectThread(owner, thread.id)}><Avatar shape={identity.shape} color={identity.color} picture={identity.avatarImage} petdex={identity.avatarPetdex} animation={identity.avatarAnimation} size={14} />{identity.name}</button>;
    }
    // A thread on another machine opens in the app, beside the Bot that posted the link.
    const host = selectedBot && reference.environmentId ? selectedBot : null;
    if (host && reference.environmentId) {
      const key = threadKey({ environmentId: reference.environmentId, threadId: reference.threadId });
      return <a className="md-link inline-flex items-baseline gap-1" href={`?environment=${encodeURIComponent(reference.environmentId)}&thread=${encodeURIComponent(reference.threadId)}`} onClick={(e) => { if (e.button === 0 && !e.metaKey && !e.ctrlKey) { e.preventDefault(); selectThread(host, key); } }}>{typeof children === "string" && children.startsWith("t3-thread:") ? "Open thread" : children}<MachineBadge environmentId={reference.environmentId} className="self-center" /></a>;
    }
    return <a className="md-link" href={reference.environmentId ? threadLink({ kind: "remote", ...reference, environmentId: reference.environmentId, label: "T3 Code" }) : undefined} target="_blank" rel={EXTERNAL_LINK_REL}>{typeof children === "string" && children.startsWith("t3-thread:") ? "Open thread" : children}</a>;
  }
  if (href?.startsWith("bot:")) return <>{children}</>;
  const boardItem = href && projectsOn ? parseItemLink(href) : null;
  if (boardItem) return <BoardItemChip id={boardItem}>{children}</BoardItemChip>;
  const path = href && workspace ? workspaceLinkPath(href, workspace.workspaceRoot, workspace.fromPath) : null;
  if (path && workspace) return <button className="text-left underline" onClick={() => workspace.openFile(path, { itemId: workspace.itemId })}>{children}</button>;
  // Unresolved local paths must never become browser URLs pointing at host files, and only a safe web or
  // mail address (no `javascript:`, no credentials hiding the host) opens in a new tab.
  const external = href ? safeExternalHref(href) : null;
  if (!href || (!external && !/^tel:/i.test(href) && !href.startsWith("#"))) return <>{children}</>;
  if (!external) return <a className="md-link" href={href}>{children}</a>;
  if (isExecutorUrl(external, executorUrl)) {
    const label = String(Array.isArray(children) ? children.join("") : (children ?? "")).replace(/^connect\s+/i, "") || "app";
    const fallbackLink = (
      <a className="md-link" href={external} target="_blank" rel={EXTERNAL_LINK_REL}>
        <Globe size={14} className="mr-1 inline-block align-baseline text-muted" aria-hidden="true" />{children}
      </a>
    );
    return <ExecutorConnectCard url={external} name={label} loading={fallbackLink} failed={fallbackLink} />;
  }
  return (
    <a className="md-link" href={external} target="_blank" rel={EXTERNAL_LINK_REL}>
      {/^https?:/i.test(external) && <Globe size={14} className="mr-1 inline-block align-baseline text-muted" aria-hidden="true" />}{children}
    </a>
  );
}


function AttachmentList({ attachments, align, onAsk }: { attachments: unknown[]; align?: "start" | "end"; onAsk?: (fileName: string, text: string, path?: string | null) => Promise<void> }) {
  const threadId = useContext(WorkspaceFileContext)?.threadId;
  return <ChatAttachmentList threadId={threadId ?? undefined} attachments={attachments} align={align} onAsk={onAsk} owner={threadId ? `view:${threadId}` : undefined} />;
}

/** What the agent is doing right now, shown under its name. Quiet states show nothing. */
function statusLine(status: string, t: TranslateFn) {
  return status === "working" ? t("chat.status.working") : status === "waiting" ? t("chat.status.waiting") : status === "failed" ? t("chat.status.failed") : "";
}

// ---------- file viewer ----------
function FileViewer({ bot, threadId, path, itemId, onClose, onOpenFile, onAsk }: { bot: Bot; threadId: string | null; path: string; itemId?: string; onClose: () => void; onOpenFile: (path: string, options?: { itemId?: string }) => void; onAsk?: (fileName: string, text: string, path?: string | null) => Promise<void> }) {
  const validated = workspaceFilePath(path);
  const ask = validated && onAsk ? (text: string) => onAsk(validated.split("/").at(-1) ?? validated, text, validated) : undefined;
  return <WorkspaceFileContext value={{ workspaceRoot: bot.workspaceRoot, threadId, fromPath: validated ?? undefined, openFile: onOpenFile }}>
    <WorkspaceResourceViewer key={`${itemId ?? "live"}:${path}`} itemId={itemId} resource={threadId && validated ? { _tag: "workspace-file", threadId, path: validated } : null} title={validated ?? "File unavailable"} onClose={onClose} onAsk={ask} renderText={(content) => /\.md$/i.test(path) ? <MessageContent text={content} /> : <pre className="whitespace-pre-wrap">{content}</pre>} />
  </WorkspaceFileContext>;
}

const positiveNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : null;

function extractContextUsage(
  shell: ThreadShell | undefined,
  runs: readonly Run[],
  items: readonly TurnItem[],
  providers: readonly Provider[],
): ContextUsage | null {
  const shellAny = shell as Record<string, unknown> | undefined;
  const latestRun = [...runs].sort((a, b) => b.ordinal - a.ordinal)[0] as Record<string, unknown> | undefined;
  const modelMeta = shell?.modelSelection
    ? providers
        .find((p) => p.instanceId === shell.modelSelection?.instanceId)
        ?.models.find((m) => m.slug === shell.modelSelection?.model) as Record<string, unknown> | undefined
    : undefined;
  const modelMax =
    positiveNumber(modelMeta?.contextWindow) ??
    positiveNumber(modelMeta?.maxContextTokens) ??
    positiveNumber((modelMeta?.capabilities as Record<string, unknown> | undefined)?.contextWindow) ??
    null;

  const candidates = [
    shellAny?.contextUsage,
    latestRun?.contextUsage,
    latestRun?.tokenUsage,
    latestRun?.usage,
  ];
  for (const raw of candidates) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const input = positiveNumber(rec.input ?? rec.inputTokens);
    const cached = positiveNumber(rec.cached ?? rec.cacheReadTokens ?? rec.cachedInputTokens);
    const cacheWrite = positiveNumber(rec.cacheWrite ?? rec.cacheWriteTokens);
    const output = positiveNumber(rec.output ?? rec.outputTokens);
    const system = positiveNumber(rec.system ?? rec.systemTokens);
    const used =
      positiveNumber(rec.usedTokens ?? rec.totalTokens ?? rec.contextTokens) ??
      ((input ?? 0) + (cached ?? 0) + (cacheWrite ?? 0) + (output ?? 0) + (system ?? 0) || null);
    const max = positiveNumber(rec.maxTokens ?? rec.contextWindow ?? rec.maxContextTokens) ?? modelMax;
    if (used && max) {
      const breakdown = {
        ...(system !== null ? { system } : {}),
        ...(input !== null ? { input } : {}),
        ...(cached !== null ? { cached } : {}),
        ...(cacheWrite !== null ? { cacheWrite } : {}),
        ...(output !== null ? { output } : {}),
      };
      return {
        usedTokens: used,
        maxTokens: max,
        ...(Object.keys(breakdown).length > 0 ? { breakdown } : {}),
      };
    }
  }

  // Compaction turn items report afterTokenCount when T3 compacts context.
  const latestCompaction = [...items]
    .reverse()
    .find((item) => item.type === "compaction" && positiveNumber(item.afterTokenCount) !== null);
  const afterTokens = latestCompaction ? positiveNumber(latestCompaction.afterTokenCount) : null;
  if (afterTokens && modelMax) {
    return { usedTokens: afterTokens, maxTokens: modelMax };
  }
  return null;
}

/** Files the latest turn claimed, checked on disk. Only while that turn is the newest and finished: a later turn (queued, running or failed) clears it. */
function extractVerifiedOutputFiles(runs: readonly Run[], items: readonly TurnItem[]): VerifiedOutputFile[] {
  const latestRun = [...runs].sort((a, b) => b.ordinal - a.ordinal)[0];
  if (!latestRun || latestRun.status !== "completed") return [];

  const out: VerifiedOutputFile[] = [];
  const seen = new Set<string>();
  const collect = (rawList: unknown) => {
    if (!Array.isArray(rawList)) return;
    for (const entry of rawList) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      if (typeof rec.path !== "string" || !rec.path.trim() || typeof rec.exists !== "boolean") continue;
      const path = rec.path.trim();
      if (seen.has(path)) continue;
      seen.add(path);
      out.push({
        path,
        exists: rec.exists,
        size: typeof rec.size === "number" && Number.isFinite(rec.size) ? rec.size : 0,
        ...(rec.action === "created" || rec.action === "updated" ? { action: rec.action } : {}),
      });
    }
  };

  const runRec = latestRun as Record<string, unknown>;
  collect(runRec.verifiedFiles);
  collect((runRec.outputVerification as Record<string, unknown> | undefined)?.files);
  for (const item of items) {
    if (item.runId !== latestRun.id) continue;
    collect(item.verifiedFiles);
    collect((item.outputVerification as Record<string, unknown> | undefined)?.files);
    if (item.type === "file_verification") collect(item.files);
  }
  return out;
}

function PendingMemoryTaint({
  bot,
  threadId,
  items,
  runCount,
}: {
  bot: Bot;
  threadId: string;
  items: readonly TurnItem[];
  runCount: number;
}) {
  const [remoteProposals, setRemoteProposals] = useState<MemoryTaintProposal[]>([]);
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    setDismissedIds(new Set());
  }, [bot.slug, threadId]);

  useEffect(() => {
    if (typeof fetch !== "function") return;
    const controller = new AbortController();
    fetch(`/api/bots/${encodeURIComponent(bot.slug)}/memory/pending`, { cache: "no-store", signal: controller.signal })
      .then(async (res) => {
        if (!res.ok || !res.headers.get("content-type")?.includes("application/json")) return;
        const body = await res.json().catch(() => null) as { proposals?: unknown } | null;
        if (!controller.signal.aborted && Array.isArray(body?.proposals)) {
          setRemoteProposals(body.proposals as MemoryTaintProposal[]);
        }
      })
      .catch(() => { /* Older gateways without /memory/pending silently skip. */ });
    return () => controller.abort();
  }, [bot.slug, runCount]);

  const proposals = useMemo(() => {
    const fromItems: MemoryTaintProposal[] = [];
    for (const item of items) {
      if (item.type !== "memory_taint_proposal" || item.status === "completed" || item.status === "cancelled") continue;
      if (typeof item.fact !== "string" || !item.fact.trim()) continue;
      fromItems.push({
        id: typeof item.proposalId === "string" ? item.proposalId : item.id,
        botSlug: bot.slug,
        scope: item.scope === "shared" ? "shared" : "bot",
        noteName: typeof item.noteName === "string" ? item.noteName : null,
        fact: item.fact,
        source:
          item.source === "web" || item.source === "email" || item.source === "external-file" || item.source === "webhook" || item.source === "mcp"
            ? item.source
            : "web",
        sourceLabel: typeof item.sourceLabel === "string" ? item.sourceLabel : undefined,
        sourceUrl: typeof item.sourceUrl === "string" ? item.sourceUrl : undefined,
        excerpt: typeof item.excerpt === "string" ? item.excerpt : undefined,
      });
    }
    const merged = new Map<string, MemoryTaintProposal>();
    for (const proposal of [...remoteProposals, ...fromItems]) {
      if (!dismissedIds.has(proposal.id)) merged.set(proposal.id, proposal);
    }
    return [...merged.values()];
  }, [items, remoteProposals, dismissedIds, bot.slug]);

  if (proposals.length === 0) return null;

  const act = async (proposal: MemoryTaintProposal, decision: "keep" | "discard") => {
    try {
      const res = await fetch(
        `/api/bots/${encodeURIComponent(bot.slug)}/memory/pending/${encodeURIComponent(proposal.id)}/${decision}`,
        { method: "POST" },
      );
      if (!res.ok && res.status !== 404) {
        const body = await res.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error || `Couldn't ${decision} memory proposal`);
      }
    } catch (error) {
      if (error instanceof TypeError) {
        // Network unavailable or mocked test environment without route — dismiss locally.
      } else {
        throw error;
      }
    }
    setDismissedIds((prev) => new Set([...prev, proposal.id]));
    setRemoteProposals((prev) => prev.filter((p) => p.id !== proposal.id));
    if (decision === "keep") toast("Saved to memory");
  };

  return (
    <RetryableCard>
      {({ key, loading, failed }) => (
        <MemoryTaintBanner
          key={key}
          loading={loading}
          failed={failed}
          proposals={proposals}
          onKeep={(proposal) => act(proposal, "keep")}
          onDiscard={(proposal) => act(proposal, "discard")}
          className="my-2 w-full max-w-[560px]"
        />
      )}
    </RetryableCard>
  );
}
