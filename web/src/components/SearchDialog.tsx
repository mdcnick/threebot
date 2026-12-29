import { useEffect, useId, useMemo, useRef, useState, type ComponentType, type KeyboardEvent } from "react";
import clsx from "clsx";
import { Brain, BriefcaseBusiness, ChevronLeft, Clock, CornerUpLeft, FileText, Focus, FolderKanban, Info, Keyboard, LayoutGrid, Library, Link2, Monitor, Map as MapIcon, MessageCircle, MessageSquareText, Moon, PanelLeft, PanelRight, Play, Plus, Search, Settings, ShieldCheck, Sparkles, Sun, Users, Vault, X } from "lucide-react";
import { Avatar, GroupAvatar } from "./Avatar";
import { Modal } from "./ui";
import { botMainThreadKey, botReferenceKey, navigateSearchHit, openApps, openBotMap, openDialog, openProjects, openWork, projectsEnabled, saveSettings, selectThread, setBotModel, setDetailsOpen, setSidebarCompact, toggleFocusMode, showRoom, startSideChat, toast, topicsOf, useApp, useExecutorOn, useProjectsOn, type SearchFilter } from "../store";
import { appendPrompt } from "../lib/chatDrafts";
import { botScopedKey } from "../lib/botThreads";
import { workspaceClient } from "../lib/workspaceTransport";
import { copyText, t3, threadClient, threadKey, threadTarget } from "../lib/t3";
import { executorApi, type ExecutorApp } from "../lib/executor";
import { APPLE, cycleFilter, parseQuery, scoreMatch, shortcutLabel, type Searchable } from "../lib/commandPalette";
import { useGlobalShortcutsActive } from "../lib/shortcuts";
import { chatModelFrom, isRoutineRunning, testRoutine } from "../lib/routines";
import { applyModelPreferences } from "../lib/modelPicker";
import { getDisplayModelName, getTriggerDisplayModelName, selectionForModel } from "../lib/modelTraits";
import { canStartSideChat } from "../lib/sideChats";
import { MOBILE_LAYOUT_QUERY } from "../lib/layout";
import { useScopedModelLabelData } from "../lib/useModelPickerData";
import { isWorkflowStep } from "../lib/workflowSteps";
import { compareWork, workOwner, workRoots, workState } from "../lib/workOverview";
import { useWorkRows } from "./useWorkOverview";
import { routineOwner } from "../lib/routineAlerts";
import { WorkspaceResourceViewer } from "./WorkspaceResource";
import type { Bot, DetailsTab, ModelSelection, Provider } from "../lib/types";
import type { RoomSummary } from "../lib/rooms";
import { useT, type MessageKey } from "../i18n";
import { EmptyState } from "./EmptyState";

type Filter = SearchFilter;
const FILTERS: Filter[] = ["All", "Actions", "Bots", "Rooms", "Messages", "Routines", "Files", "Apps"];
const FILTER_LABEL_KEY: Record<Filter, MessageKey> = {
  All: "nav.commandPalette.filterAll",
  Actions: "nav.commandPalette.filterActions",
  Bots: "nav.commandPalette.filterBots",
  Rooms: "nav.commandPalette.filterRooms",
  Messages: "nav.commandPalette.filterMessages",
  Routines: "nav.commandPalette.filterRoutines",
  Files: "nav.commandPalette.filterFiles",
  Apps: "nav.commandPalette.filterApps",
};
const MIN_MESSAGE_QUERY = 2;
const CURATED = 5;

type MessageMatch = { threadId: string; projectId: string; snippet: string; messageId?: string };
type Action = { kind: "action"; key: string; group: "bot" | "app" | "routine"; title: string; detail: string; icon: ComponentType<{ size?: number }>; keywords?: string; shortcut?: string; count?: number; confirm?: boolean; quick?: boolean; run: () => void };
type Result =
  | { kind: "bot"; key: string; bot: Bot; detail: string }
  | { kind: "room"; key: string; room: RoomSummary; detail: string }
  | { kind: "message"; key: string; bot: Bot; title?: string; detail: string; threadId: string; messageId?: string }
  | { kind: "file"; key: string; threadId: string; title: string; detail: string; path: string }
  | { kind: "app"; key: string; title: string; detail: string }
  | { kind: "routine"; key: string; bot: Bot; title: string; detail: string }
  | { kind: "work"; key: string; bot: Bot; title: string; detail: string; threadId: string }
  | { kind: "model"; key: string; title: string; detail: string; selection: ModelSelection; current: boolean }
  | Action;
type Section = { label: string; items: Result[] };
type Entry = { label: string; item: Result; score: number };
const KIND_KEY: Record<Result["kind"], MessageKey> = {
  bot: "nav.commandPalette.kindBot",
  room: "nav.commandPalette.kindRoom",
  message: "nav.commandPalette.kindMessage",
  file: "nav.commandPalette.kindFile",
  app: "nav.commandPalette.kindApp",
  routine: "nav.commandPalette.kindRoutine",
  work: "nav.needsYou",
  model: "nav.commandPalette.kindModel",
  action: "nav.commandPalette.kindAction",
};

/** Entries grouped under their headers. Ranked: best section first, best item first within it. */
function sectionsOf(entries: Entry[], ranked: boolean): Section[] {
  const groups = new Map<string, { label: string; entries: Entry[]; top: number }>();
  for (const entry of entries) {
    const group = groups.get(entry.label) ?? { label: entry.label, entries: [], top: -Infinity };
    group.entries.push(entry);
    group.top = Math.max(group.top, entry.score);
    groups.set(entry.label, group);
  }
  const list = [...groups.values()];
  if (ranked) { list.sort((a, b) => b.top - a.top); for (const group of list) group.entries.sort((a, b) => b.score - a.score); }
  return list.map((group) => ({ label: group.label, items: group.entries.map((entry) => entry.item) }));
}

export function SearchDialog() {
  const t = useT();
  const shortcutsActive = useGlobalShortcutsActive();
  const bots = useApp((s) => s.bots);
  const rooms = useApp((s) => s.rooms);
  const historicalBots = useApp((s) => s.historicalBots);
  const previews = useApp((s) => s.previews);
  const tasks = useApp((s) => s.tasks);
  const routineAlerts = useApp((s) => s.routineAlerts);
  const machines = useApp((s) => s.machines);
  const threads = useApp((s) => s.threads);
  const projects = useApp((s) => s.projects);
  const localProviders = useApp((s) => s.providers);
  const localPreferences = useApp((s) => s.providerModelPreferences);
  const selected = useApp((s) => s.selected);
  const selectedThreadId = useApp((s) => s.selectedThreadId);
  const focusMode = useApp((s) => s.focusMode);
  const detailsOpen = useApp((s) => s.detailsOpen);
  const sidebarCompact = useApp((s) => s.sidebarCompact);
  const autoReview = useApp((s) => s.settings?.autoReview !== false);
  const sideChats = useApp((s) => s.runtimeFeatures.sideChats);
  const projectsOn = useProjectsOn();
  // Apps come from Executor, a Labs feature: without it there is no Apps filter or Connect Apps action.
  const executorOn = useExecutorOn();
  const filters = executorOn ? FILTERS : FILTERS.filter((name) => name !== "Apps");
  // Work, the Bot Map, Projects and Rooms keep the last Bot selected; its actions belong to its chat only.
  const chatShown = useApp((s) => s.page === null || (s.page === "projects" && !projectsEnabled(s)));
  const [session] = useState(() => useApp.getState().searchSession);
  const [q, setQ] = useState(session.query);
  const [i, setI] = useState(session.index);
  const [filter, setFilter] = useState<Filter>(session.filter);
  // "Switch model…" turns the list into the models for the active Bot until Esc or Back.
  const [models, setModels] = useState(false);
  // A routine run asks twice: the first Enter (or click) arms it, the second runs it.
  const [armed, setArmed] = useState<string | null>(null);
  const [files, setFiles] = useState<Extract<Result, { kind: "file" }>[]>([]);
  const [apps, setApps] = useState<ExecutorApp[]>([]);
  const [loading, setLoading] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [resource, setResource] = useState<Extract<Result, { kind: "file" }> | null>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const [matches, setMatches] = useState<MessageMatch[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const workRows = useWorkRows();
  const { command, text } = parseQuery(q);
  const view: Filter = command ? "Actions" : filter;
  const needle = text.toLowerCase();
  const remoteNeedle = !models && (view === "All" || view === "Messages" || view === "Files" || view === "Apps") ? needle : "";
  const workspaceKey = JSON.stringify(Object.values(bots).map((bot) => [bot.slug, bot.workspaceRoot, botMainThreadKey(bot)]));
  const bot = selected && chatShown ? bots[selected] : undefined;
  const threadId = bot ? selectedThreadId ?? botMainThreadKey(bot) : null;
  // A conversation on a paired machine can only use that machine's models; they load while the palette is open.
  const scoped = useScopedModelLabelData({ threadId, watch: true });
  const providers = useMemo(() => scoped.isRemote ? scoped.providers.filter((provider) => provider.enabled && provider.status === "ready") : localProviders, [scoped.isRemote, scoped.providers, localProviders]);
  const preferences = scoped.isRemote ? scoped.preferences : localPreferences;

  useEffect(() => {
    setMatches([]); setFiles([]); setErrors([]); setLoading(false);
    if (remoteNeedle.length < MIN_MESSAGE_QUERY) return;
    let current = true;
    const timer = setTimeout(async () => {
      setLoading(true);
      const failures: string[] = [];
      const jobs: Promise<void>[] = [];
      if (view === "All" || view === "Messages") jobs.push(t3.call<{ matches: MessageMatch[] }>("orchestration.searchThreads", { query: remoteNeedle.slice(0, 200), limit: 50 }).then((r) => { if (current) setMatches(r.matches); }).catch((error: Error) => { failures.push(`Messages: ${error.message}`); }));
      if (view === "All" || view === "Files") jobs.push((async () => {
        const found: Extract<Result, { kind: "file" }>[] = [];
        const workspaces = Object.values(bots); let next = 0;
        // Bound concurrent searches; do not send one unbounded RPC burst per Bot.
        await Promise.all(Array.from({ length: Math.min(3, workspaces.length) }, async () => {
          while (current && next < workspaces.length) {
            const bot = workspaces[next++];
            const owner = botMainThreadKey(bot);
            // A file needs its owning thread for both search and the viewer's asset grant.
            if (!owner) continue;
            try {
              const result = await workspaceClient(owner).call<{ entries: { path: string; kind: string }[]; truncated: boolean }>("projects.searchEntries", { cwd: bot.workspaceRoot, query: remoteNeedle.slice(0, 200), limit: 20, kind: "file" });
              for (const entry of result.entries) found.push({ kind: "file", key: `file:${bot.slug}:${entry.path}`, threadId: owner, title: entry.path.split("/").at(-1) ?? entry.path, detail: `${bot.name} · ${entry.path}`, path: entry.path });
              if (result.truncated) failures.push(`${bot.name}: more file results are available; narrow your search.`);
            } catch (error) { failures.push(`${bot.name} files: ${error instanceof Error ? error.message : "Search unavailable"}`); }
          }
        }));
        if (current) setFiles(found);
      })());
      if (executorOn && (view === "All" || view === "Apps")) jobs.push(executorApi.status().then((r) => { if (current) setApps(r.connections); if (r.error) failures.push(`Apps: ${r.error}`); }).catch((error: Error) => { failures.push(`Apps: ${error.message}`); }));
      await Promise.all(jobs);
      if (current) { setErrors(failures); setLoading(false); }
    }, 200);
    return () => { current = false; clearTimeout(timer); };
  }, [remoteNeedle, view, workspaceKey, executorOn]);

  // What waits on a person here: Work's "Needs you" rows for this device's threads (a pending request, or a
  // recent failure not yet opened), and the drafts Bots proposed, with Work's owner and order.
  const needs = useMemo(() => {
    const local = machines?.find((machine) => machine.local)?.environmentId;
    const environmentKey = (environmentId: string, threadId: string) => environmentId === local ? threadId : threadKey({ environmentId, threadId });
    const { roots } = workRoots(Object.values(bots), tasks, routineAlerts, environmentKey);
    const ancestry = { threads, delegates: new Map<string, string>(), environmentKey };
    const waiting = Object.entries(threads).flatMap(([id, thread]) => {
      const state = isWorkflowStep(thread) ? undefined : workState(thread);
      const owner = state?.group === "needs" ? workOwner(id, ancestry, roots) : undefined;
      return state && owner ? [{ ...state, id, owner, title: thread.title, threadId: id }] : [];
    });
    const drafts = workRows.flatMap((row) => row.group === "needs" && row.request?.kind === "draft"
      ? [{ ...row, owner: row.bot, title: t("work.draftTo", { to: row.title }), threadId: row.bot.mainThreadId! }] : []);
    return [...waiting, ...drafts].sort(compareWork).map(({ id, owner, title, status, threadId }): Extract<Result, { kind: "work" }> => (
      { kind: "work", key: `work:${id}`, bot: owner, title, detail: status === "Failed" ? `${owner.name} · Failed` : owner.name, threadId }));
  }, [t, threads, bots, tasks, routineAlerts, machines, workRows]);
  // Another conversation of the Bot keeps its own model, as in Details: it shows and changes only that thread,
  // also before its shell has arrived (a link straight into it). A Bot with no main chat has only its default.
  const otherThread = bot && selectedThreadId && (bot.mainThreadId || threads[selectedThreadId]) && selectedThreadId !== botMainThreadKey(bot) && selectedThreadId !== bot.mainThreadId ? selectedThreadId : null;
  const botProject = bot?.projectId ? projects[botScopedKey(bot, bot.projectId)] : undefined;
  const currentModel = !bot ? null : otherThread
    ? threads[otherThread]?.modelSelection ?? botProject?.defaultModelSelection ?? null
    : chatModelFrom(bot, bot.mainThreadId ? threads[botMainThreadKey(bot)!] : undefined, botProject);
  const enterModels = () => { setModels(true); setQ(""); setI(0); input.current?.focus({ preventScroll: true }); };
  const leaveModels = () => { setModels(false); setQ(""); setI(0); input.current?.focus({ preventScroll: true }); };

  const actions = useMemo(() => {
    const list: Action[] = [];
    const close = () => openDialog(null);
    // Closing the palette goes Back in history, and on a phone returning to the chat entry closes Details. A
    // Details action moves forward instead, as opening a search result does.
    const closeForward = () => useApp.setState((s) => ({ dialog: null, searchResultRevision: s.searchResultRevision + 1 }));
    const add = (id: string, action: Omit<Action, "kind" | "key" | "group">, group: Action["group"] = "app") => list.push({ kind: "action", key: `action:${id}`, group, ...action });
    const openTab = (tab: DetailsTab) => () => { closeForward(); setDetailsOpen(true); useApp.setState({ detailsTab: tab }); };
    if (bot) {
      const hasModels = providers.some((provider) => provider.models.length > 0);
      if (hasModels) add("model", { title: t("nav.commandPalette.actionSwitchModel"), detail: `${bot.name} · ${currentModelName(currentModel, providers, t("bots.details.defaultModel"))}`, icon: Sparkles, keywords: "change model ai llm", quick: true, run: enterModels }, "bot");
      if (!(typeof matchMedia === "function" && matchMedia(MOBILE_LAYOUT_QUERY).matches)) add("focus", { title: t(focusMode ? "chat.exitFocus" : "chat.enterFocus"), detail: bot.name, icon: Focus, shortcut: "mod+shift+f", keywords: "focus mode concentrate distraction", quick: true, run: () => { close(); toggleFocusMode(); } }, "bot");
      add("details-toggle", { title: detailsOpen ? t("nav.commandPalette.actionHideDetails") : t("nav.commandPalette.actionShowDetails"), detail: `${bot.name} · ${t("bots.tabs.details")}`, icon: PanelRight, shortcut: "mod+alt+b", keywords: "toggle details drawer panel", quick: true, run: () => { closeForward(); setDetailsOpen(!detailsOpen); } }, "bot");
      add("details", { title: t("nav.commandPalette.actionOpenDetails"), detail: bot.name, icon: Info, keywords: "profile settings routines", run: openTab("details") }, "bot");
      add("memory", { title: t("nav.commandPalette.actionOpenMemory"), detail: bot.name, icon: Brain, keywords: "remember notes", run: openTab("memory") }, "bot");
      add("library", { title: t("nav.commandPalette.actionOpenLibrary"), detail: bot.name, icon: Library, keywords: "files documents", run: openTab("library") }, "bot");
      add("computer", { title: t("chat.openComputer"), detail: bot.name, icon: Monitor, keywords: "desktop browser", run: () => openDialog({ kind: "computer", slug: bot.slug }) }, "bot");
      if (bot.mainThreadId) add("new-routine", {
        title: t("bots.routines.newAria"), detail: bot.name, icon: Clock, keywords: "create schedule recurring",
        run: () => {
          appendPrompt(bot, t("bots.routines.createPrompt"));
          selectThread(bot, botMainThreadKey(bot)!, true);
          setDetailsOpen(false);
        },
      }, "bot");
      add("instructions", { title: t("nav.commandPalette.actionOpenInstructions"), detail: bot.name, icon: FileText, keywords: "prompt system persona", run: openTab("instructions") }, "bot");
      if (threadId && sideChats && canStartSideChat(threads[threadId])) add("side-chat", { title: t("nav.commandPalette.actionStartSideChat"), detail: t("nav.commandPalette.actionStartSideChatDetail", { bot: bot.name }), icon: MessageCircle, keywords: "fork aside new", run: () => { close(); void startSideChat(bot, threadId); } }, "bot");
      if (selectedThreadId && bot.mainThreadId) add("main-thread", { title: t("nav.commandPalette.actionBackToMainChat"), detail: bot.name, icon: CornerUpLeft, keywords: "switch main thread conversation", run: () => selectThread(bot, bot.mainThreadId!, true) }, "bot");
      add("copy-link", { title: t("nav.commandPalette.actionCopyBotLink"), detail: bot.name, icon: Link2, keywords: "share url", run: () => { close(); copyText(`${location.origin}/?bot=${encodeURIComponent(bot.slug)}`).then(() => toast("Copied Bot link"), () => toast(t("common.copyLinkError"))); } }, "bot");
    }
    const waiting = needs.length;
    add("work", { title: t("nav.commandPalette.actionOpenWork"), detail: waiting ? t("nav.workWaitingCount", { count: waiting }) : t("nav.workRunningAndFinished"), icon: BriefcaseBusiness, shortcut: "mod+i", keywords: "needs you waiting inbox tasks", count: waiting || undefined, quick: true, run: openWork });
    add("new-bot", { title: t("nav.newBot"), detail: t("nav.createBotDetail"), icon: Plus, shortcut: "mod+n", keywords: "create add", quick: true, run: () => openDialog("new-bot") });
    add("templates", { title: t("nav.templates"), detail: t("nav.newBot"), icon: Sparkles, keywords: "create", run: () => openDialog("templates") });
    add("new-room", { title: t("nav.newRoom"), detail: t("nav.newRoomDetail"), icon: Users, keywords: "create add group", run: () => openDialog({ kind: "room" }) });
    add("shortcuts", { title: t("settings.general.keyboardShortcuts"), detail: t("settings.pane.general"), icon: Keyboard, shortcut: "mod+/", keywords: "keyboard shortcuts hotkeys keybindings help", run: () => openDialog("shortcuts") });
    add("settings", { title: t("nav.commandPalette.actionOpenSettings"), detail: t("settings.title"), icon: Settings, shortcut: "mod+,", keywords: "preferences options", quick: true, run: () => openDialog("settings") });
    add("vault", { title: t("nav.commandPalette.actionOpenVault"), detail: "Settings · Logins and contact info", icon: Vault, keywords: "passwords logins secrets", run: () => useApp.setState({ dialog: "settings", settingsPane: "vault" }) });
    add("apps", { title: t("nav.apps"), detail: t("nav.appsDesc"), icon: LayoutGrid, keywords: "integrations connect connectors mcp servers executor plugins", run: openApps });
    add("map", { title: t("nav.commandPalette.actionOpenBotMap"), detail: t("nav.botMapDesc"), icon: MapIcon, keywords: "graph", run: openBotMap });
    if (projectsOn) add("projects", { title: t("nav.commandPalette.actionOpenProjects"), detail: "Projects board", icon: FolderKanban, keywords: "board kanban", run: () => openProjects() });
    if (!(typeof matchMedia === "function" && matchMedia(MOBILE_LAYOUT_QUERY).matches)) add("sidebar", { title: t("nav.commandPalette.actionToggleSidebar"), detail: sidebarCompact ? t("nav.commandPalette.actionShowFullSidebar") : t("nav.commandPalette.actionNarrowSidebar"), icon: PanelLeft, shortcut: "mod+b", keywords: "hide show expand", quick: true, run: () => { close(); setSidebarCompact(!sidebarCompact); } });
    const dark = document.documentElement.classList.contains("dark");
    add("theme", { title: dark ? t("nav.commandPalette.actionLightTheme") : t("nav.commandPalette.actionDarkTheme"), detail: t("settings.pane.appearance"), icon: dark ? Sun : Moon, keywords: "toggle dark light theme mode appearance", quick: true, run: () => { close(); void saveSettings({ theme: dark ? "light" : "dark" }).catch((error: Error) => toast(error.message)); } });
    add("auto-review", { title: autoReview ? t("nav.commandPalette.actionDisableAutoReview") : t("nav.commandPalette.actionEnableAutoReview"), detail: t("settings.pane.permissions"), icon: ShieldCheck, keywords: "toggle permissions approvals", run: () => { close(); void saveSettings({ autoReview: !autoReview }).catch((error: Error) => toast(error.message)); toast(autoReview ? t("settings.permissions.autoReviewOffToast") : t("settings.permissions.autoReviewOnToast")); } });
    for (const task of tasks) {
      const resolved = routineOwner(task, Object.values(bots), routineAlerts);
      const owner = resolved.kind === "bot" ? resolved.bot : null;
      if (!owner || task.schedule.type === "webhook" || task.blockedByPolicy || isRoutineRunning(task)) continue;
      add(`run:${task.id}`, { title: t("nav.commandPalette.actionRunRoutineTitle", { title: task.title }), detail: t("nav.commandPalette.actionRunRoutineDetail", { bot: owner.name }), icon: Play, keywords: `run now routine test ${owner.name}`, confirm: true, run: () => { close(); testRoutine(task).then(() => toast(t("bots.routines.startedToast", { title: task.title })), (error: Error) => toast(error.message || t("bots.routines.runError"))); } }, "routine");
    }
    return list;
  }, [t, bot, threadId, selectedThreadId, threads, providers, currentModel, focusMode, detailsOpen, sidebarCompact, autoReview, sideChats, projectsOn, executorOn, needs, tasks, bots, routineAlerts]);

  const sections = useMemo((): Section[] => {
    const ranked = (label: string, item: Result, searchable: Searchable): Entry | null => {
      const score = needle ? scoreMatch(needle, searchable) : 0;
      return score === null ? null : { label, item, score };
    };
    const entries: (Entry | null)[] = [];
    if (models) {
      for (const provider of providers) for (const model of applyModelPreferences(provider.models, preferences[provider.instanceId])) {
        const title = getDisplayModelName(model);
        const current = provider.instanceId === currentModel?.instanceId && model.slug === currentModel.model;
        const selection = selectionForModel(provider.instanceId, model, model.slug, provider.instanceId === currentModel?.instanceId ? currentModel.options : undefined);
        entries.push(ranked(provider.displayName, { kind: "model", key: `model:${provider.instanceId}:${model.slug}`, title, detail: provider.displayName, selection, current }, { title, keywords: `${model.name} ${model.slug} ${provider.displayName}` }));
      }
      return sectionsOf(entries.filter((entry) => entry !== null), !!needle);
    }
    const list = [...Object.values(bots), ...Object.values(historicalBots).filter(bot => bots[bot.slug]?.mainThreadId !== bot.mainThreadId)];
    const byProject = new Map([...Object.values(historicalBots), ...Object.values(bots)].map((bot) => [bot.projectId, bot]));
    const byThread = new Map(list.map(bot => [bot.mainThreadId, bot]));
    const botDetail = (bot: Bot) => (bot.mainThreadId ? previews[bot.mainThreadId]?.text : null) ?? bot.label ?? "";
    const botResult = (bot: Bot): Result => ({ kind: "bot", key: `bot:${botReferenceKey(bot)}`, bot, detail: botDetail(bot) });
    const actionLabel = (action: Action) => action.group === "routine" ? t("nav.commandPalette.sectionRunRoutine") : action.group === "bot" && bot ? bot.name : t("nav.commandPalette.sectionActions");
    // An empty query is a launcher: what is waiting, who was active, and the actions people reach for.
    if (view === "All" && !needle) {
      const activity = (bot: Bot) => { const key = botMainThreadKey(bot); return Date.parse((bot.mainThreadId ? previews[bot.mainThreadId]?.at : null) ?? (key ? threads[key]?.updatedAt : null) ?? "") || 0; };
      const recent = Object.values(bots).filter((bot) => !bot.hidden).sort((a, b) => activity(b) - activity(a)).slice(0, CURATED);
      return [
        { label: t("nav.commandPalette.sectionNeedsYou"), items: needs.slice(0, CURATED) },
        { label: t("nav.commandPalette.sectionRecentBots"), items: recent.map(botResult) },
        { label: t("nav.commandPalette.sectionQuickActions"), items: actions.filter((action) => action.quick) },
      ].filter((section) => section.items.length > 0);
    }
    if (view === "All") for (const item of needs) entries.push(ranked(t("nav.commandPalette.sectionNeedsYou"), item, { title: item.title, keywords: `${item.bot.name} needs you waiting` }));
    if (view === "All" || view === "Actions") for (const action of actions) entries.push(ranked(actionLabel(action), action, action));
    if (view === "All" || view === "Bots") for (const bot of list) entries.push(ranked(t("nav.commandPalette.filterBots"), botResult(bot), { title: bot.name, keywords: `${bot.label ?? ""} ${botDetail(bot)}` }));
    if (view === "All" || view === "Rooms") for (const room of Object.values(rooms)) entries.push(ranked(t("nav.commandPalette.filterRooms"), { kind: "room", key: `room:${room.id}`, room, detail: `${room.members.length} bots · ${room.mode === "roundtable" ? t("nav.roomModeRoundtable") : t("nav.roomModePanel")}` }, { title: room.name, keywords: room.description ?? "" }));
    if (view === "All" || view === "Routines") for (const task of tasks) {
      const owner = byProject.get(task.projectId);
      if (owner) entries.push(ranked(t("nav.commandPalette.filterRoutines"), { kind: "routine", key: `routine:${task.id}`, bot: owner, title: task.title, detail: owner.name }, { title: task.title, keywords: `${task.prompt} ${owner.name}` }));
    }
    if (view === "All" || view === "Apps") for (const app of apps) entries.push(ranked(t("nav.commandPalette.filterApps"), { kind: "app", key: `app:${app.id}`, title: app.name, detail: app.status === "connected" || app.status === "ready" ? "Installed app" : "Connection needed" }, { title: app.name }));
    // The server already ranked messages and files; they follow the local matches in its order.
    if (view === "All" || view === "Messages") for (const match of matches) {
      const owner = byThread.get(match.threadId) ?? byProject.get(match.projectId);
      if (!owner) continue;
      // A hit in a topic says which one; the Bot's name alone would read as its main chat.
      const topic = topicsOf(owner).keys.has(match.threadId) ? threads[match.threadId]?.title : null;
      entries.push({ label: t("nav.commandPalette.filterMessages"), item: { kind: "message", key: `message:${match.threadId}:${match.messageId ?? match.snippet}`, bot: owner, ...(topic ? { title: `${owner.name} · ${topic}` } : {}), detail: match.snippet, threadId: match.threadId, messageId: match.messageId }, score: -1 });
    }
    if (view === "All" || view === "Files") for (const file of files) entries.push({ label: t("nav.commandPalette.filterFiles"), item: file, score: -1 });
    return sectionsOf(entries.filter((entry) => entry !== null), !!needle);
  }, [t, models, providers, preferences, currentModel, bots, rooms, historicalBots, previews, threads, tasks, matches, files, apps, view, needle, actions, needs, bot]);
  const flat = useMemo(() => sections.flatMap((section) => section.items), [sections]);
  const active = Math.min(i, Math.max(flat.length - 1, 0));

  useEffect(() => { if (q !== session.query || filter !== session.filter) setI(0); }, [q, filter, session]);
  useEffect(() => { setArmed(null); }, [active, q, view, models]);
  const restoreScroll = useRef(true);
  useEffect(() => {
    if (restoreScroll.current && flat.length && !loading && resultsRef.current) {
      resultsRef.current.scrollTop = session.scrollTop;
      restoreScroll.current = false;
    }
  }, [flat.length, loading, session]);
  useEffect(() => { if (!models) useApp.setState({ searchSession: { query: q, filter, index: i, scrollTop: resultsRef.current?.scrollTop ?? 0 } }); }, [q, filter, i, models]);
  // Reopening restores the last search; select it so typing starts a new one.
  useEffect(() => { input.current?.select(); }, []);

  useEffect(() => { resultsRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }); }, [active]);
  const changeFilter = (next: Filter) => {
    setFilter(next);
    // A pill other than Actions leaves command mode; the words typed after ">" stay.
    if (command && next !== "Actions") setQ(text);
    input.current?.focus({ preventScroll: true });
  };
  const go = (result: Result) => {
    if (result.kind === "action") {
      if (result.confirm && armed !== result.key) { setArmed(result.key); return; }
      result.run();
      return;
    }
    if (result.kind === "model") {
      openDialog(null);
      if (!bot || result.current) return;
      const model = result.title;
      if (otherThread) {
        void threadClient(otherThread).dispatch({ type: "thread.model-selection.set", threadId: threadTarget(otherThread).threadId, modelSelection: result.selection })
          .then(() => toast(t("nav.commandPalette.threadNowUsesModel", { model })),
            (error: unknown) => toast(error instanceof Error ? error.message : t("bots.details.changeModelError")));
        return;
      }
      void setBotModel(bot.slug, result.selection).then((write) => {
        if (write.status === "saved") {
          toast(write.mainThread === "not-attempted"
            ? t("nav.commandPalette.botDefaultModelSet", { bot: bot.name, model })
            : t("nav.commandPalette.botNowUsesModel", { bot: bot.name, model }));
        } else if (write.status === "partial") {
          toast(t("nav.commandPalette.botModelPartial", { bot: bot.name, model }));
        } else {
          toast(write.error || t("bots.details.changeModelError"));
        }
      }, (error: unknown) => toast(error instanceof Error ? error.message : t("bots.details.changeModelError")));
      return;
    }
    if (result.kind === "work") { selectThread(result.bot, result.threadId, true); return; }
    if (result.kind === "file") { setResource(result); return; }
    if (result.kind === "app") { openApps(); return; }
    if (result.kind === "room") { showRoom(result.room.id); return; }
    if (result.kind === "message") void navigateSearchHit(result.bot, { threadId: result.threadId, messageId: result.messageId, query: needle }).catch((error: Error) => toast(error.message));
    else if (result.bot.mainThreadId) { selectThread(result.bot, result.bot.mainThreadId, true); if (result.kind === "routine") { setDetailsOpen(true); useApp.setState({ detailsTab: "details" }); } }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const count = flat.length;
    const ctrlNav = shortcutsActive && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
    const step = e.key === "ArrowDown" || (ctrlNav && e.key === "n") ? 1 : e.key === "ArrowUp" || (ctrlNav && e.key === "p") ? -1 : 0;
    if (step) { e.preventDefault(); e.stopPropagation(); if (count) setI((active + step + count) % count); }
    // A held Enter repeats; it must not confirm a routine run the first press only armed.
    else if (e.key === "Enter") { if (flat[active]) { e.preventDefault(); if (!e.repeat) go(flat[active]); } }
    // Tab steps through the filters instead of leaving the field; Shift+Tab steps back.
    else if (e.key === "Tab") { e.preventDefault(); e.stopPropagation(); if (!models) changeFilter(cycleFilter(filters, view, e.shiftKey ? -1 : 1)); }
    // Esc first backs out of a pending confirmation or the model list; only then does it close.
    else if (e.key === "Escape" && (armed || models)) { e.preventDefault(); e.stopPropagation(); if (armed) setArmed(null); else leaveModels(); }
    else if (e.key === "Backspace" && models && !q) { e.preventDefault(); leaveModels(); }
  };
  const optionId = (index: number) => `${listId}-${index}`;
  let index = 0;
  return (
    <Modal onClose={() => openDialog(null)} className="search-dialog mt-[-20dvh] w-[560px]">
      <div className="search-field flex items-center gap-2.5 border-b border-line px-4">
        <span className="search-input flex min-w-0 flex-1 items-center gap-2.5">
          <Search size={16} className="shrink-0 text-muted" />
          <input
            ref={input}
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={models ? t("nav.commandPalette.modelPlaceholder", { bot: bot?.name ?? "this Bot" }) : view === "Actions" ? t("nav.commandPalette.commandPlaceholder") : t("nav.commandPalette.placeholder")}
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={flat.length ? optionId(active) : undefined}
            aria-label={models ? t("nav.commandPalette.modelsAria") : t("nav.commandPalette.searchAria")}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            maxLength={200}
            className="h-12 min-w-0 flex-1 bg-transparent text-[14.5px] outline-none placeholder:text-faint"
          />
        </span>
        <button type="button" className="search-close hidden" aria-label={t("nav.commandPalette.closeAria")} onClick={() => openDialog(null)}><X size={20} aria-hidden="true" /></button>
      </div>
      <div style={{ order: 1 }} className="search-filters flex gap-1.5 overflow-x-auto px-3 py-2" role="group" aria-label={models ? t("settings.pane.models") : t("nav.commandPalette.filterAria")}>
        {models
          ? <button type="button" onClick={leaveModels} className="flex shrink-0 items-center gap-1.5 rounded-full bg-hover px-3 py-1 text-[13px] text-muted"><ChevronLeft size={14} aria-hidden="true" />{t("common.back")}</button>
          : filters.map((name) => <button key={name} type="button" aria-pressed={view === name} onClick={() => changeFilter(name)} className={clsx("shrink-0 rounded-full px-3 py-1 text-[13px]", view === name ? "bg-pill text-pill-fg" : "bg-hover text-muted")}>{t(FILTER_LABEL_KEY[name])}</button>)}
      </div>
      <div ref={resultsRef} id={listId} onScroll={(event) => { if (!models) useApp.setState({ searchSession: { ...useApp.getState().searchSession, scrollTop: event.currentTarget.scrollTop } }); }} style={{ order: 2 }} role="listbox" aria-label={models ? t("settings.pane.models") : t("nav.commandPalette.resultsAria")} className="search-results scroll-thin max-h-[380px] overflow-y-auto p-1.5">
        {loading && <p role="status" className="px-3 py-2 text-[13px] text-muted">{t("nav.commandPalette.searching")}</p>}
        {errors.length > 0 && <p role="alert" className="px-3 py-2 text-[12px] text-muted">{errors.slice(0, 3).join(" ")}</p>}
        {!loading && flat.length === 0 && (
          <EmptyState role="status" icon={Search} className="h-full min-h-[120px] justify-center py-8">
            {(view === "Messages" || view === "Files" || view === "Apps") && needle.length < MIN_MESSAGE_QUERY ? t("nav.commandPalette.typeToSearch") : t("common.noMatches")}
          </EmptyState>
        )}
        {sections.map((section) => [
          // Each option names its kind, so the header is for sighted scanning only.
          <div key={`section:${section.label}`} aria-hidden="true" className="px-2.5 pt-2.5 pb-1 text-[11.5px] font-medium text-faint">{section.label}</div>,
          ...section.items.map((r) => {
            const idx = index++;
            const isArmed = r.kind === "action" && armed === r.key;
            return (
              <button key={r.key} id={optionId(idx)} type="button" tabIndex={-1} role="option" aria-selected={idx === active} onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => setI(idx)} onClick={() => go(r)} className={clsx("flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left", idx === active && "bg-active")}>
                <ResultIcon result={r} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14px]">{r.kind === "room" ? r.room.name : "title" in r ? r.title : r.bot.name}</span>
                  <span className={clsx("flex min-w-0 items-center gap-1.5 text-[12.5px]", isArmed ? "text-attention" : "text-muted")}>{r.kind === "message" && <MessageSquareText size={13} className="shrink-0" />}<span className="min-w-0 truncate">{isArmed ? t("nav.commandPalette.confirmRun") : r.detail}</span></span>
                </span>
                {r.kind === "action" && r.count ? <span className="shrink-0 rounded-full bg-attention px-1.5 text-[11.5px] font-medium tabular-nums text-white">{r.count}</span> : null}
                {shortcutsActive && r.kind === "action" && r.shortcut && <span className="shrink-0 rounded-md border border-line px-1.5 text-[11.5px] text-muted max-sm:hidden">{shortcutLabel(r.shortcut, APPLE)}</span>}
                <span className="shrink-0 text-[11.5px] text-faint">{isArmed ? t("common.confirm") : r.kind === "model" && r.current ? t("common.current") : t(KIND_KEY[r.kind])}</span>
              </button>
            );
          }),
        ])}
      </div>
      {resource && <WorkspaceResourceViewer resource={{ _tag: "workspace-file", threadId: resource.threadId, path: resource.path }} title={resource.title} onClose={() => setResource(null)} />}
    </Modal>
  );
}

function currentModelName(selection: ModelSelection | null, providers: Provider[], fallback = "Default model") {
  if (!selection) return fallback;
  const provider = providers.find((p) => p.instanceId === selection.instanceId);
  const model = provider?.models.find((m) => m.slug === selection.model);
  return model ? getTriggerDisplayModelName(model, provider?.driver) : selection.model;
}

function ResultIcon({ result: r }: { result: Result }) {
  const tile = "grid size-[30px] shrink-0 place-items-center rounded-full bg-hover text-muted";
  if (r.kind === "room") return <GroupAvatar members={r.room.members} size={30} />;
  if (r.kind === "action") return <span className={tile}><r.icon size={16} /></span>;
  if (r.kind === "model") return <span className={tile}><Sparkles size={16} /></span>;
  if (r.kind === "file") return <span className={tile}><FileText size={16} /></span>;
  if (r.kind === "app") return <span className={tile}><LayoutGrid size={16} /></span>;
  if (r.kind === "routine") return <span className={tile}><Clock size={16} /></span>;
  return <Avatar shape={r.bot.shape} color={r.bot.color} picture={r.bot.avatarImage} petdex={r.bot.avatarPetdex} animation={r.bot.avatarAnimation} size={30} />;
}
