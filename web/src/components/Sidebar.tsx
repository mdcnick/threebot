import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type DragEvent, type HTMLAttributes, type ReactNode } from "react";
import { flushSync } from "react-dom";
import clsx from "clsx";
import { Archive, ArrowLeftRight, Bot as BotIcon, BriefcaseBusiness, Clock, CircleCheck, ArrowUp, ArrowDown, RotateCcw, Check, ChevronDown, ChevronRight, ChevronUp, CloudDownload, Copy, Ellipsis, EyeOff, Eye, Folder, FolderInput, FolderKanban, FolderPlus, Gauge, LayoutGrid, ListChecks, LogOut, MailOpen, PanelLeftClose, PanelLeftOpen, Paperclip, Pencil, Pin, PinOff, Plus, Search, Send, Settings as SettingsIcon, Smartphone, Sparkles, Star, Trash2, Users, WandSparkles } from "lucide-react";
import { useWorkRows } from "./useWorkOverview";
import { needsYouCount } from "../lib/workOverview";
import { ProfileSwitcher } from "./ProfileSwitcher";
import { ActivityAvatar } from "./ActivityAvatar";
import { Avatar } from "./Avatar";
import { EmptyState } from "./EmptyState";
import { Menu, Modal, Pill, RoundButton, type MenuItem } from "./ui";
import { ChatLimits } from "./ChatLimits";
import { chatModelFrom } from "../lib/routineBasics";
import { workspaceEnvironment } from "../lib/workspaceTransport";
import { useUsageLowestRemaining } from "./useUsagePeak";
import { lowestUsageDetailTitle, percentLeftText, type PercentLeftKeys } from "../lib/usageLabels";
import { openUpdates, useUpdateNotice } from "./updates";
import { optionalView } from "./optionalView";
import { SidebarReminders } from "./SidebarReminders";
import { archiveThread, archivedInT3, unarchiveBotProject, ensureBotSection, forgetDeviceCopy, isSettled, setThreadDone, botMainThreadKey, botProject, defaultModel, botStatus, mainThread, markThreadRead, quietRoutinePass, markThreadUnread, openApps, openDialog, prefetchBotThread, saveSettings, select, setDetailsOpen, setSidebarCompact, toast, updateBot, useApp, useProjectsOn, type BotStatus, openProjects, openWork } from "../store";
import { appendPrompt } from "../lib/chatDrafts";
import { followBoard, isOpenTask, useBoard } from "../lib/projects";
import { copyText } from "../lib/t3";
import { api, signOutTarget } from "../lib/api";
import { RoomsCompact, RoomsSection } from "./Rooms";
import { botRole, comparePinnedBots, isPinnedBot } from "../lib/botRoles";
import { chatOnScreen, isThreadWorking, threadDot, threadNeedsRead, notificationStateSuffix, notificationStateWords, type ChatSurface, type NotificationDot } from "../lib/notificationDots";
import { availableSections } from "../lib/sections";
import { BOT_DRAG } from "./ComposerFileDrop";
import { useSidebarFileDrop } from "./useSidebarFileDrop";
import { prefetchIntent } from "../lib/prefetchIntent";
import { useGlobalShortcutsActive } from "../lib/shortcuts";
import type { Bot, ThreadShell } from "../lib/types";
import { useT, type TranslateFn } from "../i18n";

const NAV_PERCENT_LEFT_KEYS: PercentLeftKeys = {
  percent: "nav.usagePercentLeft",
  subOne: "nav.usageSubOneLeft",
  low: "settings.usage.low",
  staleValue: "settings.usage.lastReported",
  awaiting: "settings.usage.awaitingRefresh",
};

function preview(bot: Bot, status: BotStatus, t: TranslateFn) {
  const s = useApp.getState();
  const latest = bot.mainThreadId ? s.previews[bot.mainThreadId] : undefined;
  if (status === "done") return { text: latest?.text ?? t("chat.status.finished"), tone: "muted" as const, icon: <Check size={15} />, at: latest?.at };
  if (status === "waiting") return { text: latest ? t("chat.status.waitingPreview", { preview: latest.text }) : t("chat.status.waiting"), tone: "attention" as const, icon: null, at: latest?.at };
  if (!latest) return { text: bot.label || t("nav.newBot"), tone: "muted" as const, icon: null, at: null };
  const icon = latest.kind === "attachment" ? <Paperclip size={15} /> : latest.kind === "sent" ? <Send size={15} /> : latest.kind === "question" ? <ListChecks size={15} /> : null;
  return { text: latest.text, tone: "muted" as const, icon, at: latest.at };
}

const lastActivity = (bot: Bot, s = useApp.getState()) => {
  const thread = mainThread(bot, s);
  return (bot.mainThreadId ? s.previews[bot.mainThreadId]?.at : null) ?? thread?.updatedAt ?? bot.createdAt ?? "";
};

export function Sidebar({ wide = false, quiet = false }: { wide?: boolean; quiet?: boolean }) {
  const t = useT();
  const fileDrop = useSidebarFileDrop();
  const bots = useApp((s) => s.bots);
  const homeInstanceId = useApp(s => {
    if (!wide || quiet || s.settings?.showChatLimits !== true) return null;
    const primary = Object.values(s.bots).find(bot => bot.primary && !bot.hidden && !archivedInT3(bot, s.projects));
    if (!primary) return defaultModel(s)?.instanceId;
    if (workspaceEnvironment(botMainThreadKey(primary))) return null;
    return chatModelFrom(primary, mainThread(primary, s), botProject(primary, s))?.instanceId;
  });
  const projects = useApp((s) => s.projects);
  const homeScope = Object.values(bots).find((bot) => bot.primary && !bot.hidden && !archivedInT3(bot, projects))?.name;
  const threads = useApp((s) => s.threads);
  const previews = useApp((s) => s.previews);
  // A routine's quiet pass clears the ink dot once the notifier records it.
  useApp((s) => s.quietRuns);
  // A T3 card waiting in a loaded main thread lights its Bot's dot too (one string, so streaming doesn't re-render).
  useApp((s) => Object.values(s.bots).map((bot) => mainThread(bot, s)?.pendingRuntimeRequest?.id ?? "").join("\n"));
  // Settings → Labs → Projects: its entry sits right under Work while switched on.
  const projectsOn = useProjectsOn();
  // The Projects page stands in for the chat only while it is switched on (App shows the chat otherwise).
  const selected = useApp((s) => s.page === "work" || (projectsOn && s.page === "projects") ? null : s.selected);
  const settings = useApp((s) => s.settings);
  const compact = useApp((s) => s.sidebarCompact);
  const restoreToggleFocus = useRef(false);
  const sidebarToggleRef = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    if (restoreToggleFocus.current) {
      restoreToggleFocus.current = false;
      button.focus();
    }
    return () => {
      restoreToggleFocus.current = button === document.activeElement;
    };
  }, []);
  const width = useApp((s) => s.sidebarWidth);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [deletingSection, setDeletingSection] = useState<string | null>(null);
  const [sectionBusy, setSectionBusy] = useState(false);
  const page = useApp((s) => s.page);
  const selectedThreadId = useApp((s) => s.selectedThreadId);
  const dialog = useApp((s) => s.dialog);
  const detailsOpen = useApp((s) => s.detailsOpen);
  const exchangeBotSlug = useApp((s) => s.exchangeBotSlug);
  const [documentVisible, setDocumentVisible] = useState(() => typeof document === "undefined" || document.visibilityState === "visible");
  useEffect(() => {
    const update = () => setDocumentVisible(document.visibilityState === "visible");
    update();
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
    };
  }, []);
  const surface: ChatSurface = { selected, selectedThreadId, exchangeBotSlug, dialog, detailsOpen, page };
  const dotFor = (bot: Bot) => {
    const key = botMainThreadKey(bot), thread = mainThread(bot);
    return key ? threadDot(thread, { viewed: chatOnScreen(surface, bot, key, { visible: documentVisible, narrow: wide }), quiet: !!thread && quietRoutinePass(thread) }) : null;
  };
  const shortcutsActive = useGlobalShortcutsActive();
  const [, tick] = useState(0);
  useEffect(() => { const timer = setInterval(() => tick((v) => v + 1), 30_000); return () => clearInterval(timer); }, []);
  const [showHidden, setShowHidden] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [dragged, setDragged] = useState<Bot | null>(null);
  const [dropZone, setDropZone] = useState<string | null>(null);
  const dragCard = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLDivElement>(null);
  const [attention, setAttention] = useState<"above" | "below" | null>(null);
  // The phone header floats over the list and wraps to a second row when larger text, a longer
  // translation or the profile switcher needs the room: the list and the attention button follow its height.
  // Measured before paint, so a wrapped header never shows the list under it for a frame.
  const [headerHeight, setHeaderHeight] = useState(0);
  useBeforePaint(() => {
    const element = header.current;
    if (!wide || !element) return;
    const update = () => {
      const height = Math.ceil(element.getBoundingClientRect().height);
      // A hidden list (the edge-swipe underlay) measures 0: keep the last real height.
      if (height > 0) setHeaderHeight(height);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [wide]);

  const { pinned, groups, hidden } = useMemo(() => {
    const all = Object.values(bots).sort((a, b) => lastActivity(b).localeCompare(lastActivity(a)));
    const off = (b: Bot) => b.hidden || archivedInT3(b, projects);
    const visible = all.filter((b) => !off(b));
    const pinned = visible.filter(isPinnedBot).sort(comparePinnedBots);
    const rest = visible.filter((bot) => !isPinnedBot(bot));
    const order = [...(settings?.sections ?? [])];
    for (const b of rest) if (b.section && !order.includes(b.section)) order.push(b.section);
    const groups = order.map((name) => ({ name, bots: rest.filter((b) => b.section === name) }));
    const unassigned = rest.filter((b) => !b.section || !order.includes(b.section));
    if (unassigned.length) groups.push({ name: groups.length ? "Unassigned" : "", bots: unassigned });
    return { pinned, groups, hidden: all.filter(off) };
    // threads and previews affect ordering
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bots, threads, previews, settings?.sections, projects]);

  // The native roster offers a way back to a waiting chat that has scrolled out of view.
  const measureAttention = () => {
    const scroller = list.current;
    if (!wide || !scroller) return setAttention(null);
    const view = scroller.getBoundingClientRect();
    // Rows under the floating header are out of view.
    const covered = view.top + (header.current?.getBoundingClientRect().height || MOBILE_HEADER_HEIGHT);
    const rows = Array.from(scroller.querySelectorAll<HTMLElement>('[data-status="waiting"]')).map((row) => row.getBoundingClientRect());
    if (rows.some((row) => row.bottom > covered && row.top < view.bottom)) return setAttention(null);
    // At the top of the list nothing is above, so "above" only offers itself once scrolled down.
    setAttention(scroller.scrollTop > 0 && rows.some((row) => row.top <= covered) ? "above" : rows.length ? "below" : null);
  };
  useEffect(measureAttention);
  const jumpToAttention = () => {
    const scroller = list.current;
    const rows = Array.from(scroller?.querySelectorAll<HTMLElement>('[data-status="waiting"]') ?? []);
    (attention === "above" ? rows.at(-1) : rows[0])?.scrollIntoView({ block: "center", behavior: "smooth" });
  };
  const attentionButton = attention && <button className="mobile-attention pop-in" data-direction={attention} aria-label={attention === "above" ? t("nav.jumpToAttentionAbove") : t("nav.jumpToAttentionBelow")} onClick={jumpToAttention}>{t("nav.needsAttention")}{attention === "above" ? <ChevronUp size={18} aria-hidden="true" /> : <ChevronDown size={18} aria-hidden="true" />}</button>;

  const openSectionMenu = (event: MenuPoint, name: string) => {
    event.preventDefault();
    const sections = groups.map(group => group.name).filter(section => section && section !== "Unassigned");
    const index = sections.indexOf(name);
    const move = (offset: number) => {
      const next = [...sections];
      [next[index], next[index + offset]] = [next[index + offset], next[index]];
      void saveSettings({ sections: next }).catch(error => toast(error.message));
    };
    setMenu({ x: event.clientX, y: event.clientY, items: [
      // The audit did not establish the Android Rename form or desktop save behavior.
      { label: t("common.rename"), icon: <Pencil size={14} />, disabled: true },
      { label: wide ? "Move Up" : t("common.moveUp"), icon: <ArrowUp size={14} />, disabled: index <= 0, onSelect: () => move(-1) },
      { label: wide ? "Move Down" : t("common.moveDown"), icon: <ArrowDown size={14} />, disabled: index < 0 || index === sections.length - 1, onSelect: () => move(1) },
      { label: t("common.delete"), icon: <Trash2 size={14} />, danger: true, onSelect: () => setDeletingSection(name) },
    ] });
  };
  const deleteSection = async () => {
    if (!deletingSection || sectionBusy) return;
    setSectionBusy(true);
    try {
      // A section is organization only. Deleting it never deletes its Bots.
      for (const bot of Object.values(bots).filter(bot => bot.section === deletingSection)) await updateBot(bot.slug, { section: null });
      await saveSettings({ sections: (settings?.sections ?? []).filter(name => name !== deletingSection) });
      setDeletingSection(null);
    } catch (error) { toast(error instanceof Error ? error.message : "Couldn't update the Bot"); }
    finally { setSectionBusy(false); }
  };

  const openCreate = (event: { currentTarget: HTMLButtonElement }) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const routineBots = [...pinned, ...groups.flatMap(group => group.bots)].filter(bot => bot.mainThreadId);
    const startRoutine = (bot: Bot) => {
      appendPrompt(bot, t("bots.routines.createPrompt"));
      select(bot.slug);
      setDetailsOpen(false);
    };
    const items: MenuItem[] = [
      { label: t("nav.newBot"), icon: <BotIcon size={15} />, onSelect: () => openDialog("new-bot") },
      { label: t("nav.newRoom"), icon: <Users size={15} />, onSelect: () => openDialog({ kind: "room" }) },
    ];
    if (routineBots.length) items.push({
      label: t("bots.routines.newAria"), icon: <Clock size={15} />,
      ...(routineBots.length === 1
        ? { detail: routineBots[0].name, onSelect: () => startRoutine(routineBots[0]) }
        : { items: routineBots.map(bot => ({ label: bot.name, onSelect: () => startRoutine(bot) })) }),
    });
    items.push("divider", { label: t("nav.templates"), icon: <Sparkles size={15} />, onSelect: () => openDialog("templates") });
    setMenu({ x: rect.left, y: rect.bottom + 6, items });
  };

  const openMenu = (e: MenuPoint, bot: Bot) => {
    e.preventDefault();
    const sections = availableSections(settings?.sections, bots, useApp.getState().rooms);
    const thread = mainThread(bot);
    const report = (operation: Promise<unknown>) => operation.catch((error: unknown) => toast(error instanceof Error ? error.message : "Couldn't update the Bot"));
    const pinItem: MenuItem = { label: bot.pinned ? t("common.unpin") : t("common.pin"), icon: bot.pinned ? <PinOff size={14} /> : <Pin size={14} />, onSelect: () => report(updateBot(bot.slug, { pinned: !bot.pinned })) };
    const moveItem: MenuItem = { label: t("common.moveTo"), icon: <Folder size={14} />, items: [
      ...sections
        .map((s) => ({ label: s, icon: bot.section === s ? <Check size={14} /> : <FolderInput size={14} />, onSelect: () => report(updateBot(bot.slug, { section: s, pinned: false })) })),
      ...(bot.section ? [{ label: t("nav.unassigned"), icon: <FolderInput size={14} />, onSelect: () => report(updateBot(bot.slug, { section: null })) }] : []),
      {
        label: t("nav.newSection"),
        icon: <FolderPlus size={14} />,
        onSelect: () => {
          const name = prompt(t("nav.sectionNamePrompt"))?.trim();
          if (!name) return;
          report((async () => {
            const section = await ensureBotSection(name);
            await updateBot(bot.slug, { section, pinned: false });
          })());
        },
      },
    ] };
    const mainBotItem: MenuItem = bot.primary
      ? { label: wide ? t("nav.replacePrimaryBot") : t("nav.replaceWithDifferentBot"), icon: <ArrowLeftRight size={14} />, onSelect: () => openDialog({ kind: "main-bot", intent: { kind: "replace" } }) }
      : { label: t("nav.replaceWithDifferentBot"), icon: <Star size={14} />, onSelect: () => openDialog({ kind: "main-bot", intent: { kind: "replace" }, initialSlug: bot.slug }) };
    // The same read state as the dot, so a working Bot with an unread reply offers Mark as Read.
    const shell = mainThread(bot);
    const unread = !!shell && !quietRoutinePass(shell) && threadNeedsRead(shell);
    const mainKey = botMainThreadKey(bot);
    const unreadItem: MenuItem = { label: unread ? wide ? "Mark Read" : "Mark as Read" : "Mark as Unread", icon: unread && wide ? <CircleCheck size={14} /> : <MailOpen size={14} />, onSelect: () => mainKey && report(unread ? markThreadRead(mainKey) : markThreadUnread(mainKey)) };
    const renameItem: MenuItem = { label: "Rename Bot", icon: <Pencil size={14} />, onSelect: () => openDialog({ kind: "rename-bot", slug: bot.slug }) };
    const copyIdItem: MenuItem = {
      label: t("nav.copyConversationId"),
      icon: <Copy size={14} />,
      onSelect: () => {
        if (!bot.mainThreadId) { toast(t("nav.conversationIdUnavailable")); return; }
        copyText(bot.mainThreadId).then(
          () => toast(t("nav.conversationIdCopied")),
          () => toast(t("nav.conversationIdCopyError")),
        );
      },
    };
    const t3Archived = archivedInT3(bot, projects);
    const creatorItem: MenuItem = {
      label: bot.creator ? t("nav.removeBotCreator") : t("nav.makeBotCreator"),
      icon: <WandSparkles size={14} />,
      disabled: bot.primary || bot.hidden || t3Archived,
      onSelect: () => report(updateBot(bot.slug, { creator: !bot.creator })),
    };
    const hideItem: MenuItem = bot.hidden || t3Archived
      ? { label: wide ? "Unhide" : t("nav.showInSidebar"), icon: <Eye size={14} />, onSelect: () => report((async () => { if (t3Archived) await unarchiveBotProject(bot); if (bot.hidden) await updateBot(bot.slug, { hidden: false }); })()) }
      : { label: wide ? "Hide" : t("nav.hideFromSidebar"), danger: wide, icon: <EyeOff size={14} />, onSelect: () => bot.primary ? openDialog({ kind: "main-bot", intent: { kind: "hide", slug: bot.slug } }) : report(updateBot(bot.slug, { hidden: true, pinned: false })) };
    const deleteItem: MenuItem = { label: bot.adopted ? t("nav.turnBackIntoProject") : t("common.delete"), icon: bot.adopted ? <FolderInput size={14} /> : <Trash2 size={14} />, danger: true, onSelect: () => bot.primary && Object.keys(bots).length > 1 ? openDialog({ kind: "main-bot", intent: { kind: "delete", slug: bot.slug } }) : openDialog({ kind: "delete-bot", slug: bot.slug }) };
    if (wide) {
      const pinned = isPinnedBot(bot);
      const items: MenuItem[] = [
        ...(!pinned ? lifecycleItems(thread, t) : []),
        unreadItem,
        ...(bot.primary ? [mainBotItem] : [pinItem, moveItem]),
        hideItem,
        { label: t("common.more"), icon: <Ellipsis size={14} />, items: [...(pinned ? lifecycleItems(thread, t) : []), ...(bot.primary ? [] : [mainBotItem, creatorItem]), renameItem, copyIdItem, deleteItem] },
      ];
      setMenu({ x: e.clientX, y: e.clientY, items });
      return;
    }
    const [finishItem, ...archiveItems] = lifecycleItems(thread, t);
    const items: MenuItem[] = [
      ...(finishItem ? [finishItem] : []),
      unreadItem,
      ...(bot.primary ? [] : [pinItem, moveItem]),
      renameItem,
      { label: t("common.more"), icon: <Ellipsis size={14} />, items: [...archiveItems, mainBotItem, creatorItem, copyIdItem, hideItem] },
      "divider",
      deleteItem,
    ];
    setMenu({ x: e.clientX, y: e.clientY, items });
  };

  const dragProps = (bot: Bot): HTMLAttributes<HTMLElement> => wide || bot.primary || bot.creator ? {} : {
    draggable: true,
    onDragStart: (event) => {
      flushSync(() => setDragged(bot));
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(BOT_DRAG, bot.slug);
      if (dragCard.current) event.dataTransfer.setDragImage(dragCard.current, 48, 48);
    },
    onDragEnd: () => { setDragged(null); setDropZone(null); },
  };
  const dropProps = (zone: string, patch: Partial<Bot>): HTMLAttributes<HTMLElement> => dragged ? {
    onDragOver: (event: DragEvent) => { if (event.dataTransfer.types.includes(BOT_DRAG)) { event.preventDefault(); setDropZone(zone); } },
    onDragLeave: (event: DragEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropZone(null); },
    onDrop: (event: DragEvent) => {
      if (!event.dataTransfer.types.includes(BOT_DRAG)) return;
      event.preventDefault();
      setDragged(null); setDropZone(null);
      // Dropping a Bot where it already is changes nothing.
      const current: Partial<Bot> = { section: dragged.section ?? null, pinned: isPinnedBot(dragged) };
      if (Object.entries(patch).every(([key, value]) => current[key as keyof Bot] === value)) return;
      updateBot(dragged.slug, patch).catch((error: unknown) => toast(error instanceof Error ? error.message : "Couldn't update the Bot"));
    },
  } : {};

  if (!wide && compact) return <aside {...fileDrop} className="compact-sidebar flex h-full w-[88px] shrink-0 flex-col bg-sidebar" aria-label={t("nav.sidebarAria")} aria-description={shortcutsActive ? t("nav.toggleCompactDescription") : undefined} aria-keyshortcuts={shortcutsActive ? "Meta+B" : undefined}>
    <div className="flex h-[60px] shrink-0 items-end justify-center">
      <RoundButton ref={sidebarToggleRef} className="focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent" onClick={() => setSidebarCompact(false)} title={shortcutsActive ? t("nav.expandSidebarShortcut", { shortcut: "⌘B" }) : t("nav.expandSidebar")} aria-label={t("nav.expandSidebar")} aria-keyshortcuts={shortcutsActive ? "Meta+B" : undefined}><PanelLeftOpen size={16} /></RoundButton>
    </div>
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-4">
      <div className="flex justify-center"><ProfileSwitcher /></div>
      <div className="flex justify-center"><RoundButton title={t("common.create")} aria-label={t("common.create")} aria-haspopup="menu" onClick={openCreate}><Plus size={17} /></RoundButton></div>
      <WorkRow compact current={page === "work"} />
      {projectsOn && <ProjectsRow compact current={page === "projects"} />}
      {[pinned, ...groups.map((g) => g.bots)].filter((group) => group.length).map((group, index) => <div key={index} className="flex flex-col items-center gap-2 border-b border-line py-3 last:border-0">{group.map((bot) => {
        const status = botStatus(bot);
        const role = botRole(bot);
        const dot = dotFor(bot);
        const working = isThreadWorking(mainThread(bot));
        const state = notificationStateWords(dot, working);
        return <RosterButton key={bot.slug} data-drop-bot={bot.slug} title={`${bot.name}${role ? " · " + role : ""}${state ? " · " + state : ""}`} aria-label={`${bot.name}${role ? ", " + role.toLowerCase() : ""}${notificationStateSuffix(dot, working)}`} aria-description={role ?? undefined} aria-current={selected === bot.slug ? "page" : undefined} onClick={() => select(bot.slug)} prefetch={bot} onMenu={(event) => openMenu(event, bot)} className={clsx("relative grid size-[54px] place-items-center rounded-[14px]", selected === bot.slug ? "bg-active" : "hover:bg-hover")} data-dot={dot?.state} data-working={working || undefined}><ActivityAvatar threadId={bot.mainThreadId} status={status} shape={bot.shape} color={bot.color} material={bot.material} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={36} role={role} />{dot && <SemanticDot dot={dot} className="absolute right-1 bottom-1" />}</RosterButton>;
      })}</div>)}
      <RoomsCompact />
    </div>
    <div className="flex shrink-0 flex-col items-center pt-2 empty:hidden"><UpdateButton compact /></div>
    <AccountRow compact />
    {menu && <Menu {...menu} onClose={() => setMenu(null)} />}
  </aside>;

  return (
    <aside {...fileDrop} aria-description={shortcutsActive ? t("nav.toggleCompactDescription") : undefined} aria-keyshortcuts={shortcutsActive ? "Meta+B" : undefined} className={clsx("bot-sidebar flex h-full shrink-0 flex-col bg-sidebar", wide ? "mobile-home w-full" : "")} style={wide ? (headerHeight > 0 ? { "--mobile-header-height": `${headerHeight}px` } as CSSProperties : undefined) : { width }}>
      <div ref={header} className="sidebar-header flex h-[52px] shrink-0 items-center justify-end gap-2 px-3">
        {wide
          ? <>
              {/* Work fills the corner left of Search, so Search and the avatar stay put whether or not anything waits. */}
              <WorkRow header current={page === "work"} />
              {/* Search comes first so Needs you sits right beside it; the profile switcher goes by the avatar. */}
              <div className="mobile-header-actions flex shrink-0 items-center gap-2.5">
                <RoundButton onClick={() => openDialog("search")} title={shortcutsActive ? t("nav.searchShortcut", { shortcut: "⌘K" }) : t("common.search")} aria-label={t("common.search")}>
                  <Search size={19} />
                </RoundButton>
                <ProfileSwitcher />
                <button className="mobile-account grid size-11 place-items-center rounded-full border border-line bg-elevated text-[18px] font-semibold" aria-label={t("nav.settings")} onClick={() => { useApp.setState({ settingsPane: "overview" }); openDialog("settings"); }}>{(settings?.userName || t("common.you"))[0].toUpperCase()}</button>
              </div>
            </>
          : <>
              <ProfileSwitcher />
              <RoundButton onClick={() => openDialog("search")} title={shortcutsActive ? t("nav.searchShortcut", { shortcut: "⌘K" }) : t("common.search")} aria-label={t("common.search")}>
                <Search size={15} />
              </RoundButton>
              <button type="button" className="new-bot-button inline-flex h-8 min-w-0 items-center gap-1 rounded-full bg-pill px-3 text-[13px] font-medium text-pill-fg hover:opacity-90" onClick={openCreate} aria-haspopup="menu"><Plus className="shrink-0" size={15} /><span className="truncate">{t("common.create")}</span></button>
              <RoundButton ref={sidebarToggleRef} className="focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent" onClick={() => setSidebarCompact(true)} title={shortcutsActive ? t("nav.collapseSidebarShortcut", { shortcut: "⌘B" }) : t("nav.collapseSidebar")} aria-label={t("nav.collapseSidebar")} aria-keyshortcuts={shortcutsActive ? "Meta+B" : undefined}><PanelLeftClose size={16} /></RoundButton>
            </>}
      </div>

      <ListFrame wide={wide}>
      {/* "Below" waits at the bottom of the list and "above" under the header, so neither covers the first Bot.
          Each comes where it sits in focus order: "above" before the list, "below" after it. */}
      {wide && attention === "above" && attentionButton}

      <div ref={list} onScroll={wide ? measureAttention : undefined} className="bot-list scroll-thin min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {!wide && <WorkRow current={page === "work"} />}
        {projectsOn && !wide && <ProjectsRow current={page === "projects"} />}
        {pinned.length > 0 && (
          <div {...dropProps("pinned", { pinned: true })} className={clsx("pinned-bots flex flex-wrap gap-1 rounded-[10px] px-1 pt-1 pb-3", dropZone === "pinned" && "bg-hover")}>
            {pinned.map((b) => {
              const st = botStatus(b);
              const role = botRole(b);
              const dot = dotFor(b);
              const working = isThreadWorking(mainThread(b));
              return (
                <div key={b.slug} data-drop-bot={b.slug} {...dragProps(b)} className={clsx("relative", dragged?.slug === b.slug && "opacity-40")} data-status={st}>
                <RosterButton
                  onClick={() => select(b.slug)}
                  prefetch={b}
                  onMenu={(e) => openMenu(e, b)}
                  aria-label={`${b.name}${role ? ", " + role.toLowerCase() : ""}${notificationStateSuffix(dot, working)}`}
                  data-dot={dot?.state}
                  data-working={working || undefined}
                  className={clsx("pinned-bot flex w-[76px] flex-col items-center gap-1.5 rounded-2xl pt-2.5 pb-2 transition-colors", selected === b.slug ? "bg-active" : "hover:bg-hover")}
                >
                  <span className="relative">
                    <ActivityAvatar keepFace threadId={b.mainThreadId} status={st} quietWaiting={wide} shape={b.shape} color={b.color} material={b.material} picture={b.avatarImage} petdex={b.avatarPetdex} animation={b.avatarAnimation} size={wide ? 52 : 60} role={role} />
                    {dot && <SemanticDot dot={dot} className="absolute -top-0.5 -right-0.5" />}
                  </span>
                  <span className="pinned-name w-full truncate px-1 text-center text-[12px] text-fg/90">{b.name}{role && <span className="pinned-role-label block text-[10px] text-muted">{role}</span>}</span>
                </RosterButton>
                <button aria-label={t("nav.optionsForBot", { name: b.name })} title={t("nav.optionsForBot", { name: b.name })} onClick={(event) => openMenu(event, b)} className="absolute -top-1 right-0 grid size-7 place-items-center rounded-full bg-sidebar text-muted hover:bg-hover"><Ellipsis size={16} /></button>
                </div>
              );
            })}
          </div>
        )}

        {[...groups, ...(dragged && (dragged.section || isPinnedBot(dragged)) && !groups.some((g) => !g.name || g.name === "Unassigned") ? [{ name: "Unassigned", bots: [] }] : [])].map((g) => (
          <div key={g.name || "_"} {...dropProps(`section:${g.name}`, { section: g.name && g.name !== "Unassigned" ? g.name : null, pinned: false })} className={clsx("mb-2 rounded-[10px]", dropZone === `section:${g.name}` && "bg-hover")}>
            {g.name && (
              <RosterButton
                onMenu={(event) => { if (g.name !== "Unassigned") openSectionMenu(event, g.name); }}
                onClick={() => setCollapsed((c) => ({ ...c, [g.name]: !c[g.name] }))}
                aria-expanded={!collapsed[g.name]}
                aria-label={`${g.name}, ${g.bots.length} chat${g.bots.length === 1 ? "" : "s"}`}
                className="bot-section-title group flex h-7 w-full items-center gap-1 px-2.5 text-[12.5px] text-muted hover:text-fg"
              >
                {g.name === "Unassigned" ? t("nav.unassigned") : g.name}
                {collapsed[g.name] && <span className="section-count">{g.bots.length}</span>}
                <ChevronDown size={12} className={clsx("section-chevron opacity-0 transition group-hover:opacity-100", collapsed[g.name] && "-rotate-90")} />
              </RosterButton>
            )}
            {!collapsed[g.name] && !g.bots.length && <p className="section-empty px-2.5 py-2 text-[13px] text-muted">{dragged ? t("nav.dragBotsHere") : t("nav.noChats")}</p>}
            {!collapsed[g.name] && g.bots.map((b) => <div key={b.slug} {...dragProps(b)} className={clsx(dragged?.slug === b.slug && "opacity-40")}><BotRow large={wide} visible={documentVisible} bot={b} selected={selected === b.slug} onMenu={openMenu} /></div>)}
          </div>
        ))}

        <RoomsSection large={wide} />

        {Object.keys(bots).length === 0 && (
          <div className="px-3 pt-4 text-center text-[13px]">
            <EmptyState compact icon={BotIcon} className="-ms-3">{t("nav.noBotsYet")}</EmptyState>
            <button onClick={() => openDialog("new-bot")} className="mt-3 block min-h-9 w-full rounded-xl pointer-coarse:min-h-11 bg-hover py-2 text-fg hover:bg-active">
              {t("nav.createFirstBot")}
            </button>
            <button onClick={() => openDialog("templates")} className="mt-2 block min-h-9 w-full rounded-xl pointer-coarse:min-h-11 border border-line py-2 text-fg hover:bg-hover">
              {t("nav.templates")}
            </button>
          </div>
        )}

        {hidden.length > 0 && (
          <div className="mt-1">
            <button onClick={() => setShowHidden((v) => !v)} className="flex h-7 w-full items-center gap-1 px-2.5 text-[12.5px] text-muted hover:text-fg">
              {t("nav.hiddenBots", { count: hidden.length })}
              <ChevronRight size={12} className={clsx("transition", showHidden && "rotate-90")} />
            </button>
            {showHidden && hidden.map((b) => <BotRow key={b.slug} large={wide} visible={documentVisible} bot={b} selected={selected === b.slug} onMenu={openMenu} />)}
          </div>
        )}
      </div>
      {wide && attention === "below" && attentionButton}
      </ListFrame>

      {homeInstanceId && (
        <div className="px-3">
          <ChatLimits instanceId={homeInstanceId} scope={homeScope ?? t("settings.models.defaultTitle")} />
        </div>
      )}
      <SidebarReminders large={wide} suppressed={quiet} />
      {/* With Projects too, a narrow phone wraps the toolbar onto a second line instead of squeezing any button below 44px. */}
      {wide ? <div className={clsx("mobile-home-toolbar flex shrink-0 items-center gap-3 px-4 py-3", projectsOn && "flex-wrap gap-y-2")}>
        {projectsOn
          // Kept together so the update notice and Create still sit where they did.
          ? <div className="flex min-w-0 max-w-full items-center gap-3">
              {/* min-* rather than size-11, which RoundButton's own 30px size outranks in the stylesheet. */}
              <RoundButton className="min-h-11 min-w-11 shrink-0" onClick={openApps} aria-label={t("nav.apps")}><LayoutGrid size={21} /></RoundButton>
              <ProjectsRow toolbar current={page === "projects"} />
            </div>
          : <RoundButton className="size-11" onClick={openApps} aria-label={t("nav.apps")}><LayoutGrid size={21} /></RoundButton>}
        <UpdateButton large className="me-auto" />
        <button className={clsx("mobile-new-bot", projectsOn && "ms-auto")} onClick={openCreate} aria-label={t("common.create")} aria-haspopup="menu"><Plus size={20} aria-hidden="true" /> {t("common.create")}</button>
      </div> : <AccountRow />}
      {dragged && <div ref={dragCard} aria-hidden="true" className="fixed top-0 -left-[200px] flex w-24 flex-col items-center gap-2 rounded-2xl border border-line bg-elevated px-2 py-3">
        <Avatar shape={dragged.shape} color={dragged.color} material={dragged.material} picture={dragged.avatarImage} petdex={dragged.avatarPetdex} animation={dragged.avatarAnimation} size={56} still />
        <span className="w-full truncate text-center text-[12px]">{dragged.name}</span>
      </div>}
      {menu && <Menu {...menu} onClose={() => setMenu(null)} />}
      {deletingSection && <Modal onClose={() => { if (!sectionBusy) setDeletingSection(null); }} className="section-delete w-[340px]">
        <div className="p-5 text-[18px]">{t("nav.deleteSectionTitle", { name: deletingSection })}</div>
        <div className="flex justify-end gap-3 p-4"><Pill variant="ghost" disabled={sectionBusy} onClick={() => setDeletingSection(null)}>{t("common.cancel")}</Pill><Pill variant="danger" disabled={sectionBusy} onClick={() => void deleteSection()}>{t("common.delete")}</Pill></div>
      </Modal>}
    </aside>
  );
}

/** Clearance under the phone header when it is one row: 14px padding, a 44px control, 14px padding. */
const MOBILE_HEADER_HEIGHT = 72;

/** A layout effect in the browser; a plain effect where there is no DOM to lay out. */
const useBeforePaint = typeof window === "undefined" ? useEffect : useLayoutEffect;

/** On a phone, the list and its floating attention button share a frame the button is placed in. */
function ListFrame({ wide, children }: { wide: boolean; children: ReactNode }) {
  return wide ? <div className="bot-list-frame relative flex min-h-0 flex-1 flex-col">{children}</div> : <>{children}</>;
}

/**
 * The way to the Work page, with the count of what needs you. On a phone
 * (`header`) it is one button in the header's top-left corner: the briefcase, Work, a flexible gap,
 * then "Needs you · N" right beside Search, hidden at zero.
 */
function WorkRow({ header, compact, current }: { header?: boolean; compact?: boolean; current: boolean }) {
  const t = useT();
  const count = needsYouCount(useWorkRows());
  const shortcuts = useGlobalShortcutsActive();
  if (header) return <button type="button" onClick={openWork} aria-keyshortcuts={shortcuts ? "Meta+I Control+I" : undefined} aria-label={t("nav.work")} aria-description={count ? t("nav.workWaitingCount", { count }) : undefined} aria-current={current ? "page" : undefined}
    className={clsx("mobile-work flex min-h-11 min-w-0 max-w-full items-center gap-1.5 overflow-hidden rounded-full pe-1.5 text-left", current && "bg-active")}>
    <span className="grid size-11 shrink-0 place-items-center text-muted"><BriefcaseBusiness size={20} aria-hidden="true" /></span>
    {/* Work gives way only once the badge is down to its count. */}
    <span className="mobile-work-label min-w-0 shrink-[0.01] truncate pe-2 text-[16px] font-medium">{t("nav.work")}</span>
    {/* A long label truncates, then hides when Work is narrow (mobile.css); the count never does: the pill
        is never narrower than its padding and digits. */}
    {count > 0 && <span className="mobile-work-badge ms-auto flex min-w-0 items-baseline gap-1 overflow-hidden rounded-full bg-attention/15 px-3 py-1.5 text-[14px] font-medium text-attention" style={{ minWidth: `calc(24px + ${String(count).length}ch + 2px)` }}>
      <span className="mobile-work-badge-label min-w-0 truncate">{t("nav.needsYou")}</span>
      <span className="mobile-work-badge-dot min-w-0 overflow-hidden" aria-hidden="true">·</span>
      <span className="mobile-work-badge-count shrink-0 whitespace-nowrap tabular-nums">{count}</span>
    </span>}
  </button>;
  return <button type="button" onClick={openWork} aria-keyshortcuts={shortcuts ? "Meta+I Control+I" : undefined} aria-label={t("nav.work")} aria-description={count ? t("nav.workWaitingCount", { count }) : undefined} title={compact ? t("nav.work") : undefined} aria-current={current ? "page" : undefined}
    className={clsx("relative flex min-w-0 items-center rounded-[10px] text-left transition-colors", compact ? "mt-2 size-[54px] justify-center" : "mb-1 w-full gap-3 px-2 py-[7px]", current ? "bg-active" : "hover:bg-hover")}>
    <span className="grid size-9 shrink-0 place-items-center rounded-[12px] text-muted"><BriefcaseBusiness size={17} aria-hidden="true" /></span>
    {!compact && <span className="min-w-0 flex-1 text-[13.5px]">{t("nav.work")}</span>}
    {!compact && count > 0 && <span className="truncate rounded-full bg-attention/15 px-2.5 py-1 text-[12px] font-medium text-attention">{t("nav.needsYou")} · {count}</span>}
    {compact && count > 0 && <span className="absolute top-0 right-0 min-w-5 rounded-full bg-attention px-1 py-0.5 text-center text-[11px] font-semibold leading-4 text-app" aria-hidden="true">{count}</span>}
  </button>;
}

/** The way to the Projects page (Settings → Labs), with the count of open to-dos once the board has loaded. */
function ProjectsRow({ compact, toolbar, current }: { compact?: boolean; toolbar?: boolean; current: boolean }) {
  const t = useT();
  // Only watch the board while this entry is on screen.
  useEffect(() => followBoard(), []);
  const count = useBoard((s) => s.status === "ready" ? Object.values(s.items).filter(isOpenTask).length : null);
  const props = {
    type: "button", onClick: () => openProjects(), "aria-label": t("nav.projects"), "aria-current": current ? "page" : undefined, "data-projects-nav": "",
    "aria-description": count === null ? t("nav.projectsDesc") : t("projects.openTodosCount", { count }),
  } as const;
  const badge = count !== null && count > 0 ? count : null;
  if (toolbar) return <button {...props} className={clsx("mobile-projects inline-flex min-h-11 min-w-11 items-center gap-1.5 rounded-full border border-line px-3 text-[15px] font-medium whitespace-nowrap transition-colors", current ? "bg-active" : "bg-elevated/40 hover:bg-hover")}>
    <FolderKanban className="shrink-0" size={18} aria-hidden="true" />
    <span className="min-w-0 truncate">{t("nav.projects")}</span>
    {badge !== null && <span className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-[12.5px] tabular-nums text-muted" aria-hidden="true">{badge}</span>}
  </button>;
  return <button {...props} title={compact ? t("nav.projects") : undefined}
    className={clsx("relative flex min-w-0 items-center rounded-[10px] text-left transition-colors", compact ? "mt-1 size-[54px] justify-center" : "mb-1 w-full gap-3 px-2 py-[7px]", current ? "bg-active" : "hover:bg-hover")}>
    <span className="grid size-9 shrink-0 place-items-center rounded-[12px] text-muted"><FolderKanban size={17} aria-hidden="true" /></span>
    {!compact && <span className="min-w-0 flex-1 text-[13.5px]">{t("nav.projects")}</span>}
    {!compact && badge !== null && <span className="shrink-0 rounded-full bg-hover px-2.5 py-1 text-[12px] tabular-nums text-muted" aria-hidden="true">{badge}</span>}
    {compact && badge !== null && <span className="absolute top-0 right-0 min-w-5 rounded-full bg-hover px-1 py-0.5 text-center text-[11px] font-semibold leading-4 text-fg" aria-hidden="true">{badge}</span>}
  </button>;
}

function SemanticDot({ dot, className }: { dot: NotificationDot; className?: string }) {
  return <span className={clsx("semantic-dot row-status", className)} data-dot={dot.state} data-seen={dot.seen ? "true" : undefined} aria-hidden="true" />;
}

function BotRow({ bot, selected, onMenu, large, visible }: { large: boolean; visible: boolean; bot: Bot; selected: boolean; onMenu: (e: MenuPoint, b: Bot) => void }) {
  const t = useT();
  useApp((s) => s.threads[bot.mainThreadId ?? ""]);
  const st = botStatus(bot);
  useApp((s) => s.previews[bot.mainThreadId ?? ""]);
  const p = preview(bot, st, t);
  const thread = useApp((s) => mainThread(bot, s));
  const key = botMainThreadKey(bot);
  const viewed = useApp((s) => key ? chatOnScreen(s, bot, key, { visible, narrow: large }) : false);
  const quiet = useApp((s) => !!thread && quietRoutinePass(thread, s));
  const dot = threadDot(thread, { viewed, quiet });
  const working = isThreadWorking(thread);
  return (
    <div className="roster-row relative" data-drop-bot={bot.slug} data-status={st} data-dot={dot?.state} data-working={working || undefined}>
    <RosterButton
      aria-label={`${t("nav.chatWithBot", { name: bot.name })}${notificationStateSuffix(dot, working)}`}
      onClick={() => select(bot.slug)}
      prefetch={bot}
      onMenu={(e) => onMenu(e, bot)}
      className={clsx("bot-row flex w-full items-center gap-3 rounded-[10px] px-2 py-[9px] text-left transition-colors", selected ? "bg-active" : "hover:bg-hover")}
    >
      <ActivityAvatar threadId={bot.mainThreadId} status={st} quietWaiting={large} shape={bot.shape} color={bot.color} material={bot.material} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={large ? 44 : 36} />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2"><span className="bot-row-name block min-w-0 flex-1 truncate text-[13.5px] leading-5 text-fg">{bot.name}</span><span className="bot-row-time hidden shrink-0 text-[12px] text-faint">{messageDate(p.at ?? undefined)}</span></span>
        <span className={clsx("bot-row-preview flex min-w-0 items-center gap-1.5 text-[12.5px] leading-[18px]", p.tone === "attention" ? "text-attention" : "text-muted")}>{p.icon && <PreviewIcon>{p.icon}</PreviewIcon>}<span className="min-w-0 truncate">{p.text}</span></span>
      </span>
      {/* The spinner and the semantic dot have separate slots: both can apply at once. */}
      <span className="row-indicators">
        {working && <span className="working-dots row-status" data-working="true" aria-hidden="true"><i /><i /><i /></span>}
        <span className="row-dot-slot">{dot && <SemanticDot dot={dot} />}</span>
      </span>
    </RosterButton>
    <button aria-label={t("nav.optionsForBot", { name: bot.name })} title={t("nav.optionsForBot", { name: bot.name })} onClick={(event) => onMenu(event, bot)} className="row-options absolute top-1/2 right-1 grid size-7 -translate-y-1/2 place-items-center rounded-full text-muted hover:bg-hover"><Ellipsis size={16} /></button>
    </div>
  );
}

function PreviewIcon({ children }: { children: ReactNode }) {
  return <span className="shrink-0 opacity-70" aria-hidden="true">{children}</span>;
}

export function messageDate(iso?: string, now = new Date()) {
  if (!iso) return "";
  const date = new Date(iso);
  if (date.toDateString() === now.toDateString()) return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  if (now.getTime() - date.getTime() < 6 * 86_400_000) return date.toLocaleDateString([], { weekday: "long" });
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

function AccountRow({ compact = false }: { compact?: boolean }) {
  const t = useT();
  const settings = useApp((s) => s.settings);
  const connection = useApp((s) => s.connection);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const name = settings?.userName || t("common.you");
  return (
    <div className={clsx("sidebar-account-footer flex h-[60px] shrink-0 items-center gap-2 px-3", compact && "justify-center")}>
      <button
        onClick={(e) => {
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          setMenu({ x: r.left, y: r.top - 268 });
        }}
        aria-label={t("nav.accountMenuAria")}
        className={clsx("flex min-w-0 items-center gap-2.5 rounded-xl px-1.5 py-1.5 hover:bg-hover", !compact && "flex-1")}
      >
        <span className={clsx("sidebar-account-avatar relative grid size-7 place-items-center rounded-full text-[12px] font-medium", "bg-pill-soft")}>
          {name[0]?.toUpperCase()}
          <span className={clsx("sidebar-connection-dot absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-[var(--bg-sidebar)]", connection === "open" ? "bg-success" : connection === "connecting" ? "bg-attention" : "bg-danger")} data-connection={connection} title={t("nav.t3ConnectionStatus", { status: connection })} />
        </span>
        {!compact && <span className="truncate text-[13.5px]">{name}</span>}
      </button>
      {!compact && <UpdateButton />}
      {menu && <AccountMenu {...menu} onClose={() => setMenu(null)} />}
    </div>
  );
}

/**
 * Footer update indicator:
 * - Managed runtime services keep the accent download button opening the What's New + Update popover.
 * - Windows installer builds show a subtle update pill/dot linking directly to Settings → Updates.
 * - Source checkouts (and unmanaged runtimes) show a quiet non-blocking update dot ("vX.Y.Z available")
 *   linking to Settings → Updates.
 */
const UpdatePopover = optionalView(() => import("./RemoteAccess").then(module => module.UpdatePopover));

function UpdateButton({ large = false, compact = false, className }: { large?: boolean; compact?: boolean; className?: string }) {
  const t = useT();
  const update = useUpdateNotice();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  if (!update) return null;

  if (update.installKind === "runtime" && update.canAutoUpdate) {
    const label = t("nav.updateToVersion", { version: update.version });
    return <>
      <button type="button" onClick={(e) => { const el = e.currentTarget; setAnchor((open) => open ? null : el); }} title={label} aria-label={label} aria-haspopup="dialog" aria-expanded={Boolean(anchor)}
        data-update-kind="runtime"
        data-update-style="solid"
        className={clsx("update-button grid shrink-0 place-items-center rounded-full bg-accent text-app transition-[filter] hover:brightness-110", large ? "size-11" : "size-[30px]", className)}>
        <CloudDownload size={large ? 21 : 16} aria-hidden="true" />
      </button>
      {anchor && <UpdatePopover onFail={() => { setAnchor(null); openUpdates(); }} anchor={anchor} release={update.release} onClose={() => setAnchor(null)} />}
    </>;
  }

  const isWindows = update.installKind === "windows-installer";
  const label = isWindows
    ? t("nav.updateToVersion", { version: update.version })
    : t("settings.updates.availableNotice", { version: update.version });
  const visibleText = isWindows
    ? `v${update.version}`
    : t("settings.updates.availableNotice", { version: update.version });

  if (compact) {
    return (
      <button
        type="button"
        onClick={openUpdates}
        title={label}
        aria-label={label}
        data-update-kind={update.installKind}
        className={clsx(
          "update-button relative grid size-[30px] shrink-0 place-items-center rounded-full border border-line text-muted transition-colors hover:bg-hover hover:text-fg",
          isWindows && "bg-hover/70 text-fg",
          className,
        )}
      >
        <CloudDownload size={15} aria-hidden="true" />
        <span className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-accent ring-2 ring-[var(--bg-sidebar)]" aria-hidden="true" />
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={openUpdates}
      title={label}
      aria-label={label}
      data-update-kind={update.installKind}
      className={clsx(
        "update-button inline-flex items-center gap-1.5 rounded-full border border-line transition-colors hover:bg-hover hover:text-fg",
        large ? "h-11 min-w-0 max-w-[200px] px-3.5 text-[13px]" : "h-[30px] max-w-[136px] shrink-0 px-2.5 text-[11.5px]",
        isWindows ? "bg-hover/70 font-medium text-fg" : "bg-transparent text-fg",
        className,
      )}
    >
      <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
      <span className="truncate">{visibleText}</span>
    </button>
  );
}

type MenuPoint = { clientX: number; clientY: number; preventDefault: () => void };
function RosterButton({ onMenu, onClick, prefetch, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { onMenu: (point: MenuPoint) => void; prefetch?: Bot }) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const held = useRef(false);
  const cancel = () => { clearTimeout(timer.current); };
  const prefetchBot = useRef(prefetch);
  prefetchBot.current = prefetch;
  const [intent] = useState(() => prefetchIntent(() => { if (prefetchBot.current) prefetchBotThread(prefetchBot.current); }));
  useEffect(() => () => { cancel(); intent.cancel(); }, [intent]);
  return <button {...props} onPointerEnter={(e) => intent.enter(e.pointerType)} onPointerLeave={intent.leave} onTouchStart={intent.touch} onPointerDown={(e) => {
    if (e.pointerType === "mouse" || e.button !== 0) return;
    held.current = false; origin.current = { x: e.clientX, y: e.clientY };
    const point = { clientX: e.clientX, clientY: e.clientY, preventDefault() {} };
    timer.current = setTimeout(() => { held.current = true; onMenu(point); }, 500);
  }} onPointerMove={(e) => { if (origin.current && Math.hypot(e.clientX - origin.current.x, e.clientY - origin.current.y) > 12) cancel(); }} onPointerUp={cancel} onPointerCancel={cancel} onContextMenu={(e) => { e.preventDefault(); cancel(); if (!held.current) onMenu(e); }} onClick={(e) => { if (held.current) { held.current = false; e.preventDefault(); return; } onClick?.(e); }} />;
}
function lifecycleItems(thread: ThreadShell | undefined, t: TranslateFn): MenuItem[] {
  if (!thread) return [];
  const report = (promise: Promise<unknown>) => promise.catch((error: unknown) => toast(error instanceof Error ? error.message : "Couldn't update conversation"));
  return [
    { label: isSettled(thread) ? t("common.reopen") : t("nav.markAsFinished"), icon: isSettled(thread) ? <RotateCcw size={14}/> : <Check size={14}/>, onSelect: () => report(setThreadDone(thread.id, !isSettled(thread))) },
    { label: thread.archivedAt ? t("nav.unarchiveConversation") : t("common.archive"), icon: <Archive size={14}/>, onSelect: () => report(archiveThread(thread.id, !thread.archivedAt)) },
  ];
}

/** Mounted only while open, so usage is read when asked for rather than for the whole session. */
function AccountMenu({ x, y, onClose }: { x: number; y: number; onClose: () => void }) {
  const t = useT();
  const lowest = useUsageLowestRemaining();
  const usageDetail = !lowest ? undefined : lowest.description.stale
    ? t("nav.limitsNeedRefresh")
    : percentLeftText(lowest.description, t, NAV_PERCENT_LEFT_KEYS);
  const usageTitle = lowest
    ? lowestUsageDetailTitle(lowest, t, "nav.usageLowestDetail", NAV_PERCENT_LEFT_KEYS)
    : undefined;
  return (
    <Menu
      x={x}
      y={y}
      onClose={onClose}
      items={[
        { label: t("nav.settings"), icon: <SettingsIcon size={14} />, onSelect: () => openDialog("settings") },
        { label: t("nav.usage"), icon: <Gauge size={14} />, detail: usageDetail, title: usageTitle, chevron: true, onSelect: () => { useApp.setState({ settingsPane: "usage" }); openDialog("settings"); } },
        { label: t("nav.apps"), icon: <LayoutGrid size={14} />, onSelect: openApps },
        { label: t("nav.getMobileApp"), icon: <Smartphone size={14} />, onSelect: () => openDialog("mobile") },
        { label: t("settings.updates.whatsNew"), icon: <Sparkles size={14} />, onSelect: () => window.dispatchEvent(new Event("threebot:open-whats-new")) },
        "divider",
        {
          label: t("common.signOut"),
          icon: <LogOut size={14} />,
          danger: true,
          onSelect: async () => {
            const target = await signOutTarget();
            // What this device kept is readable without a password: forget it before the session goes.
            await forgetDeviceCopy();
            await api.logout();
            location.href = target;
          },
        },
      ]}
    />
  );
}
