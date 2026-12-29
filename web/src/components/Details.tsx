import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { Brain, Ellipsis, ChevronsRight, ChevronLeft, CircleUser, FileText, Library as LibraryIcon, Monitor } from "lucide-react";
import { Avatar } from "./Avatar";
import { botRole } from "../lib/botRoles";
import { subagentStatusKey, threadIdentity } from "../lib/threadFamily";
import { IconButton, Menu, Pill, Spinner } from "./ui";
import { botMainThreadKey, botStatus, botThreadStatus, openDialog, refreshRoutineAlerts, selectThread, setDetailsOpen, topicsOf, updateBot, useApp, useMyBrowserOn } from "../store";
import { refreshRoutineRuns } from "../store/routineRuns";
import type { Bot } from "../lib/types";
import { appendPrompt } from "../lib/chatDrafts";
import { taskForBot } from "../lib/routineAlerts";
import { reportedRoutineRunStatus } from "../lib/routines";
import { AvatarDialog, DetailsOverviewTab } from "./details/DetailsOverviewTab";
import { DetailsRoutinesTab, RoutineDetail, RoutineRow } from "./details/DetailsRoutinesTab";
import { RoutineHandoffHistory } from "./RoutineHandoffs";
import { HANDOFF_ROUTINE_WAIT_MS } from "../lib/routineHandoffs";
import { optionalView } from "./optionalView";
import { MyBrowserAccess } from "./MyBrowser";
import { useT } from "../i18n";

export { scheduleText } from "../lib/routines";
export { AvatarDialog, DetailsRoutinesTab, RoutineDetail, RoutineRow };

// Non-initial Details sub-pages and secondary tabs load on first visit instead of bloating the Details chunk.
const SkillsView = optionalView(() => import("./SkillsView").then((module) => module.SkillsView));
const DetailsLibraryTab = optionalView(() => import("./details/DetailsLibraryTab").then((module) => module.DetailsLibraryTab));
const DetailsInstructionsTab = optionalView(() => import("./details/DetailsInstructionsTab").then((module) => module.DetailsInstructionsTab));
const DetailsMemoryTab = optionalView(() => import("./details/DetailsMemoryTab").then((module) => module.DetailsMemoryTab));
const ComputerThumbnail = optionalView(() => import("./Computer").then((module) => module.ComputerThumbnail));

// Details and Library stay in reach. Other sections become tabs while selected,
// including when opened by a keyboard shortcut or a command palette action.
const DETAILS_TABS = [
  { id: "details", labelKey: "bots.tabs.details", icon: CircleUser },
  { id: "library", labelKey: "bots.tabs.library", icon: LibraryIcon },
  { id: "instructions", labelKey: "bots.tabs.instructions", icon: FileText },
  { id: "computer", labelKey: "bots.tabs.computer", icon: Monitor },
  { id: "memory", labelKey: "bots.tabs.memory", icon: Brain },
] as const;

export function Details({ bot, threadId }: { bot: Bot; threadId: string | null }) {
  const t = useT();
  const threads = useApp((s) => s.threads);
  useApp((s) => s.threadData);
  const width = useApp((s) => s.detailsWidth);
  const archived = useApp((s) => s.bots[bot.slug]?.mainThreadId !== bot.mainThreadId);
  const myBrowserOn = useMyBrowserOn();
  const mainKey = botMainThreadKey(bot);
  const { keys: topicKeys } = useApp((s) => topicsOf(bot, s));
  const identity = threadId ? threadIdentity(bot, threadId, threads, topicKeys) : bot;
  const topic = !!threadId && topicKeys.has(threadId);
  // Beta → "Settle Bot threads in T3 Code" settles every quiet Bot, so on the main thread settled just means idle.
  const mainSettledByBeta = useApp((s) => s.settings?.beta?.settleBotThreads === true) && threadId === mainKey;
  const [showRoutines, setShowRoutines] = useState(false);
  // Skills is a page of its own, like a routine: one sub-page at a time, and nothing is fetched until it opens.
  const [showSkills, setShowSkills] = useState(false);
  const [skillsAttempt, setSkillsAttempt] = useState(0);
  const skillsHeading = useRef<HTMLHeadingElement | null>(null);
  const desktopSkills = useRef<HTMLButtonElement | null>(null);
  const mobileSkills = useRef<HTMLButtonElement | null>(null);
  const drawer = useRef<HTMLElement | null>(null);
  const skillsOrigin = useRef<"desktop" | "mobile" | null>(null);
  const restoreSkillsFocus = useRef(false);
  const tab = useApp((s) => s.detailsTab);
  const [picker, setPicker] = useState(false);
  const [editing, setEditing] = useState<"name" | "label" | null>(null);
  const [draft, setDraft] = useState("");
  const [routine, setRoutine] = useState<string | null>(null);
  // A routine with unsaved inline edits asks before it leaves the page; its own view owns that question.
  const leaveRoutine = useRef<((next: () => void) => void) | null>(null);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const allTasks = useApp((s) => s.tasks);
  const allBots = useApp((s) => s.bots);
  const routineRecords = useApp((s) => s.routineAlerts);
  // A routine in a shared project shows up only where it is owned; an ambiguous one appears in each
  // candidate so it can be linked, never in the chat as somebody's result.
  const tasks = useMemo(() => allTasks.filter((task) => taskForBot(task, bot, Object.values(allBots), routineRecords)), [allTasks, allBots, bot, routineRecords]);
  const openRoutine = tasks.find((t) => t.id === routine);
  // A handoff link whose routine isn't among this Bot's (yet): its handoff history stands in.
  const [handoffHistory, setHandoffHistory] = useState<string | null>(null);
  const [historyWaiting, setHistoryWaiting] = useState(false);
  useEffect(() => { setRoutine(null); setShowRoutines(false); setHandoffHistory(null); }, [bot.slug]);
  // A handoff link opens this Bot's routine; the routine's handoff section brings the group into view.
  // The request stays pending until a page shows it or the user leaves: T3's routines may still be loading.
  const routineFocus = useApp((s) => s.routineFocus);
  useEffect(() => {
    if (!routineFocus || routineFocus.slug !== bot.slug) return;
    setShowSkills(false);
    if (tasks.some((task) => task.id === routineFocus.routineId)) { setHandoffHistory(null); setRoutine(routineFocus.routineId); }
    else { setRoutine(null); setShowRoutines(false); setHandoffHistory(routineFocus.routineId); }
  }, [routineFocus, bot.slug, tasks]);
  // The routine arrived after all: its own page replaces the history.
  useEffect(() => {
    if (handoffHistory && tasks.some((task) => task.id === handoffHistory)) { setRoutine(handoffHistory); setHandoffHistory(null); }
  }, [handoffHistory, tasks]);
  // Routines come in over a stream with no "done" signal: before any has arrived, give them a few
  // seconds before saying the routine is gone. Once some have, a missing one really is missing.
  const tasksArrived = allTasks.length > 0;
  useEffect(() => {
    if (!handoffHistory || tasksArrived) { setHistoryWaiting(false); return; }
    setHistoryWaiting(true);
    const timer = window.setTimeout(() => setHistoryWaiting(false), HANDOFF_ROUTINE_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [handoffHistory, tasksArrived]);
  const leaveHandoffHistory = () => { setHandoffHistory(null); useApp.setState({ routineFocus: null }); };
  // Adjusting state during render, not in an effect: another Bot closes the page before it can read a
  // folder that belongs to the Bot the user just left.
  const [skillsFor, setSkillsFor] = useState(bot.slug);
  if (skillsFor !== bot.slug) {
    setSkillsFor(bot.slug);
    setShowSkills(false);
    skillsOrigin.current = null;
    restoreSkillsFocus.current = false;
  }
  // Another tab is another page: Skills closes with it instead of hiding behind a panel.
  useEffect(() => {
    if (tab === "details") return;
    setShowSkills(false);
    if (handoffHistory) leaveHandoffHistory();
  }, [tab]);
  // Another device may have linked a routine or changed its alerts; Details is the place that acts on them.
  useEffect(() => { void refreshRoutineAlerts(); }, []);
  const runKey = tasks.filter((task) => (task.runCount ?? 0) > 0).map((task) => `${task.id}:${task.lastRunAt ?? ""}:${reportedRoutineRunStatus(task) ?? ""}`).join("|");
  const runsStale = useApp((s) => s.routineRunsStale);
  const staleRunKey = tasks.filter((task) => (task.runCount ?? 0) > 0 && runsStale[task.id]).map((task) => task.id).join("|");
  const [runRetry, setRunRetry] = useState(0);
  useEffect(() => { setRunRetry(0); }, [runKey]);
  // New-thread and own routines can show a waiting run only when the last observed run is that
  // routine's; these persisted refs are the proof, and a manual turn never matches.
  useEffect(() => {
    const ids = tasks.filter((task) => (task.runCount ?? 0) > 0).map((task) => task.id);
    if (ids.length) void refreshRoutineRuns(ids);
  }, [runKey, runRetry]);
  // A failed or lagging read is retried while Details is open (bounded); it never leaves stale
  // attention on screen, and it stops as soon as the refs catch up.
  useEffect(() => {
    if (!staleRunKey || runRetry >= 10) return;
    const timer = window.setTimeout(() => setRunRetry((count) => count + 1), 6_000);
    return () => window.clearTimeout(timer);
  }, [staleRunKey, runRetry, runKey]);
  const [more, setMore] = useState<{ x: number; y: number } | null>(null);
  const tabs = DETAILS_TABS.filter(entry => entry.id === "details" || entry.id === "library" || entry.id === tab);
  const secondary = DETAILS_TABS.filter(entry => entry.id !== "details" && entry.id !== "library");

  const onTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const ids = tabs.map((entry) => entry.id);
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % ids.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + ids.length) % ids.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = ids.length - 1;
    else return;
    event.preventDefault();
    const id = ids[next];
    useApp.setState({ detailsTab: id });
    requestAnimationFrame(() => tabRefs.current[id]?.focus());
  };

  const routineChat = (text: string) => {
    appendPrompt(bot, text);
    if (mainKey) selectThread(bot, mainKey);
    setRoutine(null);
    setDetailsOpen(false);
  };

  const commit = () => {
    if (editing && draft.trim() !== (bot[editing] ?? "")) updateBot(bot.slug, { [editing]: editing === "name" ? draft.trim() || bot.name : draft.trim() });
    setEditing(null);
  };

  const role = !archived && threadId === mainKey ? botRole(bot) : null;

  const openSkills = (from: "desktop" | "mobile") => {
    skillsOrigin.current = from;
    setShowRoutines(false);
    setRoutine(null);
    setShowSkills(true);
  };
  const openRoutines = () => { setShowSkills(false); setShowRoutines(true); };
  const backToDetails = () => { restoreSkillsFocus.current = true; setShowSkills(false); };

  useEffect(() => {
    // Entering lands on the page heading: no keyboard opens, and a screen reader hears the new page.
    if (showSkills) { skillsHeading.current?.focus(); return; }
    if (!restoreSkillsFocus.current) return;
    restoreSkillsFocus.current = false;
    const order = skillsOrigin.current === "mobile" ? [mobileSkills, desktopSkills] : [desktopSkills, mobileSkills];
    // The trigger remounts with the section it lives in, so focus returns only once it is back on screen.
    const target = order.map((ref) => ref.current).find((element) => element && element.getClientRects().length > 0) ?? drawer.current?.querySelector<HTMLElement>(".details-back");
    target?.focus({ preventScroll: true });
  }, [showSkills]);

  // Escape leaves Skills before it can reach the drawer or its Stop shortcut; an inner dialog keeps its own.
  useEffect(() => {
    if (!showSkills) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector("[data-bot-modal], [data-skills-confirm]")) return;
      if (document.activeElement?.closest?.("[role='dialog']")) return;
      // Marked as used in capture phase, so the app's double-Esc Stop (registered earlier in bubble phase) never arms on it.
      event.preventDefault();
      event.stopPropagation();
      backToDetails();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [showSkills]);

  const closePanel = () => {
    const hide = () => setDetailsOpen(false);
    if (openRoutine && leaveRoutine.current) leaveRoutine.current(hide);
    else hide();
  };

  return (
    <aside ref={drawer} className={clsx("bot-details flex h-full shrink-0 flex-col border-l border-line bg-details", (showRoutines || openRoutine || handoffHistory) && "routine-page")} style={{ width }} aria-label={t("bots.details.aria")}>
      <div className="details-header flex h-[52px] shrink-0 items-center justify-end px-3">
        <IconButton onClick={() => { if (!openRoutine && handoffHistory) { leaveHandoffHistory(); return; } if (openRoutine) { const go = () => setRoutine(null); if (leaveRoutine.current) leaveRoutine.current(go); else go(); return; } if (showSkills) { backToDetails(); return; } if (tab !== "details" || showRoutines) { useApp.setState({ detailsTab: "details" }); setShowRoutines(false); } else setDetailsOpen(false); }} title={t("common.back")} aria-label={t("common.back")} className="details-back mr-auto hidden"><ChevronLeft size={20} /></IconButton>
        <span className="details-page-title hidden flex-1 text-center text-[17px] font-medium">{openRoutine ? t("bots.routines.singular") : tab === "library" ? t("bots.tabs.library") : tab === "computer" ? t("bots.tabs.computer") : tab === "memory" ? t("bots.tabs.memory") : tab === "instructions" ? t("bots.tabs.instructions") : showSkills ? t("bots.skills.title") : showRoutines ? t("bots.routines.title") : ""}</span>
        <IconButton onClick={closePanel} title={t("common.hideDetails")} className="details-close"><ChevronsRight size={16} /></IconButton>
      </div>
      {openRoutine ? (
        <RoutineDetail key={`routine-detail:${openRoutine.id}`} bot={bot} task={openRoutine} onBack={() => setRoutine(null)} onEdit={() => routineChat(`Edit your routine: ${openRoutine.title}`)} leaveRef={leaveRoutine} />
      ) : handoffHistory ? (
        <RoutineHandoffHistory key={`handoff-history:${handoffHistory}`} bot={bot} routineId={handoffHistory} waiting={historyWaiting} onBack={leaveHandoffHistory} />
      ) : showSkills ? (
        <div className="details-content scroll-thin min-h-0 flex-1 overflow-y-auto px-4 pb-6">
          <SkillsView
            key={skillsAttempt}
            mode="bot"
            bot={bot}
            onBack={backToDetails}
            headingRef={skillsHeading}
            loading={<div role="status" className="grid h-24 place-items-center text-muted"><Spinner size={16} /></div>}
            failed={<SkillsLoadError onRetry={() => setSkillsAttempt((v) => v + 1)} />}
          />
        </div>
      ) : (
        <div className="details-content scroll-thin min-h-0 flex-1 overflow-y-auto px-4 pb-6">
          <div className={clsx("details-profile flex flex-col items-center pt-1 pb-4", (tab !== "details" || showRoutines) && "details-profile-mobile-hidden")}>
            <button disabled={archived || threadId !== mainKey} onClick={() => setPicker(true)} title={t("bots.avatar.changeTitle")} className="rounded-full transition-transform enabled:hover:scale-105">
              <Avatar shape={identity.shape} color={identity.color} material={identity.material} picture={identity.avatarImage} petdex={identity.avatarPetdex} animation={identity.avatarAnimation} size={88} role={role} />
            </button>
            {editing === "name" ? (
              <input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && commit()} className="mt-3 w-full bg-transparent text-center text-[18px] font-medium outline-none" />
            ) : (
              <button disabled={archived || threadId !== mainKey} onClick={() => { setEditing("name"); setDraft(bot.name); }} className="mt-3 max-w-full rounded-lg px-2 text-[18px] font-medium [overflow-wrap:anywhere] enabled:hover:bg-hover">
                {identity.name}
              </button>
            )}
            {role && <span className="mt-1 rounded-full bg-pill-soft px-2 py-0.5 text-[11px] text-muted">{role}</span>}
            {threadId && threads[threadId] && <p className="mt-1 text-[12px] text-muted">{t(subagentStatusKey(botThreadStatus(bot, threadId)))}{!mainSettledByBeta && threads[threadId]?.settledOverride === "settled" ? ` · ${t("threadFamily.settled")}` : ""}</p>}
            {topic ? <p className="mt-0.5 text-[13px] text-muted">{bot.name}</p> : editing === "label" ? (
              <input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && commit()} placeholder={t("bots.details.addLabel")} className="mt-1 w-full bg-transparent text-center text-[13px] text-muted outline-none" />
            ) : (
              <button disabled={archived} onClick={() => { setEditing("label"); setDraft(bot.label ?? ""); }} className="mt-0.5 rounded-lg px-2 text-[13px] text-muted enabled:hover:bg-hover">
                {archived ? t("bots.details.archivedBot") : bot.label || t("bots.details.addLabel")}
              </button>
            )}
            {!archived && threadId === mainKey && <Pill variant="soft" className="profile-edit mt-3 hidden" onClick={() => openDialog({ kind: "rename-bot", slug: bot.slug })}>{t("common.edit")}</Pill>}
          </div>

          <div className="details-tabs mx-auto mb-4 flex w-fit max-w-full items-center gap-1 rounded-full bg-card p-1">
            <div className="flex min-w-0 items-center gap-1" role="tablist" aria-label={t("bots.tabs.aria")}>
              {tabs.map((entry, index) => {
                const Icon = entry.icon;
                const label = t(entry.labelKey);
                return (
                  <button
                    key={entry.id}
                    ref={(element) => { tabRefs.current[entry.id] = element; }}
                    type="button"
                    role="tab"
                    id={`details-tab-${entry.id}`}
                    aria-selected={tab === entry.id}
                    aria-controls={`details-panel-${entry.id}`}
                    tabIndex={tab === entry.id ? 0 : -1}
                    aria-label={label}
                    title={label}
                    onClick={() => useApp.setState({ detailsTab: entry.id })}
                    onKeyDown={(event) => onTabKeyDown(event, index)}
                    className={clsx("details-tab inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[13px]", tab === entry.id ? "bg-fg font-medium text-details" : "text-muted hover:bg-hover hover:text-fg")}
                  >
                    <Icon size={16} aria-hidden="true" className="details-tab-icon shrink-0" />
                    <span className="details-tab-label">{label}</span>
                  </button>
                );
              })}
            </div>
            <IconButton className="details-more" title={t("common.more")} aria-label={t("common.more")} aria-haspopup="menu" aria-expanded={!!more}
              onClick={event => {
                const rect = event.currentTarget.getBoundingClientRect();
                setMore({ x: rect.right - 210, y: rect.bottom + 5 });
              }}>
              <Ellipsis size={18} aria-hidden="true" />
            </IconButton>
            {more && createPortal(<Menu {...more} onClose={() => setMore(null)}
              items={secondary.map(({ id, icon: Icon, labelKey }) => ({
                label: t(labelKey), icon: <Icon size={15} />,
                ...(id === "computer" && { detail: t(botStatus(bot) === "working" ? "common.working" : "common.idle") }),
                onSelect: () => {
                  useApp.setState({ detailsTab: id });
                  requestAnimationFrame(() => tabRefs.current[id]?.focus());
                },
              }))} />, document.body)}
          </div>

          <div role="tabpanel" id={`details-panel-${tab}`} aria-labelledby={`details-tab-${tab}`}>
            {tab === "details" && (
              <DetailsOverviewTab
                bot={bot}
                threadId={threadId}
                archived={archived}
                tasks={tasks}
                showRoutines={showRoutines}
                desktopSkillsRef={desktopSkills}
                mobileSkillsRef={mobileSkills}
                onOpenSkills={openSkills}
                onOpenRoutines={openRoutines}
                onOpenRoutine={setRoutine}
                onCreateRoutine={() => routineChat(t("bots.routines.createPrompt"))}
              />
            )}
            {tab === "library" && <DetailsLibraryTab bot={bot} loading={<div role="status" className="grid h-20 place-items-center text-muted"><Spinner size={16} /></div>} failed={<p role="alert" className="p-4 text-[13px] text-muted">{t("chat.needsConnection")}</p>} />}
            {tab === "instructions" && <DetailsInstructionsTab bot={bot} loading={<div role="status" className="grid h-20 place-items-center text-muted"><Spinner size={16} /></div>} failed={<p role="alert" className="p-4 text-[13px] text-muted">{t("chat.needsConnection")}</p>} />}
            {tab === "computer" && <><ComputerThumbnail key={bot.slug} bot={bot} loading={<div role="status" className="grid h-20 place-items-center text-muted"><Spinner size={16} /></div>} failed={<p role="alert" className="p-4 text-[13px] text-muted">{t("chat.needsConnection")}</p>} />{myBrowserOn && !archived && <MyBrowserAccess key={`my-browser:${bot.slug}`} bot={bot} />}</>}
            {tab === "memory" && <DetailsMemoryTab bot={bot} loading={<div role="status" className="grid h-20 place-items-center text-muted"><Spinner size={16} /></div>} failed={<p role="alert" className="p-4 text-[13px] text-muted">{t("chat.needsConnection")}</p>} />}
          </div>
        </div>
      )}
      {picker && <AvatarDialog key={bot.slug} bot={bot} onClose={() => setPicker(false)} />}
    </aside>
  );
}

function SkillsLoadError({ onRetry }: { onRetry: () => void }) {
  const t = useT();
  const containerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    containerRef.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div
      role="alert"
      tabIndex={-1}
      ref={containerRef}
      className="flex flex-col items-start gap-2 p-4 text-[13px] text-muted outline-none"
    >
      <p>{t("chat.needsConnection")}</p>
      <button type="button" onClick={onRetry} className="font-medium text-fg underline underline-offset-2">
        {t("common.tryAgain")}
      </button>
    </div>
  );
}
