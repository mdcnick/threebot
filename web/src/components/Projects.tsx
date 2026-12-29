import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  Archive, ArchiveRestore, ArrowLeft, Bot as BotIcon, Box, Check, ChevronDown, ChevronRight, Circle, Copy, ExternalLink, FolderGit2, FolderKanban,
  Link2, MessageSquare, MoreHorizontal, Pin, PinOff, Plus, Search, Server, Sparkles, Trash2, X,
} from "lucide-react";
import { Avatar } from "./Avatar";
import { ActivityAvatar } from "./ActivityAvatar";
import { RichMarkdown } from "./RichMarkdown";
import { Menu, Modal, Pill, Spinner, type MenuItem } from "./ui";
import { openProjects, select, selectThread, toast, useApp } from "../store";
import { appendPrompt } from "../lib/chatDrafts";
import { parseThreadLink } from "../lib/botMessages";
import {
  KIND_KEYS, PRIORITIES, STATUSES, activityText, actorName, dueLabel, areasOf, askAboutText, childrenOf, deleteItems, followBoard,
  inArea, isOpenTask, itemUrl, matchesSearch, saveItems, setupRequestText, sortItems, sortTasks, taskOwner, timeAgo, useBoard,
  type BoardItem, type BoardLink, type ItemInput, type Kind,
} from "../lib/projects";
import type { Bot, RunStatus, ThreadShell } from "../lib/types";
import { isWorkflowStep } from "../lib/workflowSteps";
import { KIND_ICON } from "./BoardItemChip";
import { useFormat, useT, type MessageKey, type TranslateFn } from "../i18n";
import "./projects.css";

// The Projects page: everything the user is working on, kept by them and their Bots together.
// The overview shows to-dos, projects, machines with what runs on each, what's running in T3
// right now and who changed what. Any item opens in a panel where every property is editable.

const ACTIVE_RUN: RunStatus[] = ["preparing", "queued", "starting", "running", "waiting"];

const NEW_TITLE_KEYS: Record<Kind, MessageKey> = {
  project: "projects.newTitle.project",
  task: "projects.newTitle.task",
  machine: "projects.newTitle.machine",
  service: "projects.newTitle.service",
  repo: "projects.newTitle.repo",
  note: "projects.newTitle.note",
  link: "projects.newTitle.link",
};

const EXAMPLE_KEYS: Record<Kind, MessageKey> = {
  project: "projects.example.project",
  task: "projects.example.task",
  machine: "projects.example.machine",
  service: "projects.example.service",
  repo: "projects.example.repo",
  note: "projects.example.note",
  link: "projects.example.link",
};

const STATUS_KEYS: Record<string, MessageKey> = {
  active: "projects.status.active",
  paused: "projects.status.paused",
  idea: "projects.status.idea",
  done: "projects.status.done",
  todo: "projects.status.todo",
  doing: "projects.status.doing",
  waiting: "projects.status.waiting",
  online: "projects.status.online",
  offline: "projects.status.offline",
  unknown: "projects.status.unknown",
  running: "projects.status.running",
  stopped: "projects.status.stopped",
  failing: "projects.status.failing",
  archived: "projects.status.archived",
};

const PRIORITY_KEYS: Record<(typeof PRIORITIES)[number], MessageKey> = {
  high: "projects.priority.high",
  normal: "projects.priority.normal",
  low: "projects.priority.low",
};

function localizedStatus(status: string, t: TranslateFn): string {
  const key = STATUS_KEYS[status];
  return key ? t(key) : status;
}

function searchTermsFor(item: BoardItem, t: TranslateFn): string[] {
  const terms: string[] = [t(KIND_KEYS[item.kind])];
  if (item.status) terms.push(localizedStatus(item.status, t));
  if (item.fields.priority) {
    const key = PRIORITY_KEYS[item.fields.priority];
    if (key) terms.push(t(key));
  }
  return terms;
}

const report = (promise: Promise<unknown>, t: TranslateFn) => promise.catch((error: unknown) => toast(error instanceof Error ? error.message : t("projects.saveError")));
const save = (input: ItemInput, t: TranslateFn) => report(saveItems([input]), t);

function useNow(ms = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}

function readArea() {
  try { return localStorage.getItem("bot.projects.area") || null; } catch { return null; }
}

export function ProjectsPage({ narrow, onBack }: { narrow: boolean; onBack?: () => void }) {
  const t = useT();
  useEffect(() => followBoard(), []);
  const status = useBoard((s) => s.status);
  const error = useBoard((s) => s.error);
  const itemsById = useBoard((s) => s.items);
  const itemId = useApp((s) => s.projectItemId);
  const [area, setAreaState] = useState<string | null>(readArea);
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState<Kind | null>(null);
  const items = useMemo(() => Object.values(itemsById), [itemsById]);
  const areas = useMemo(() => areasOf(items), [items]);
  const setArea = (next: string | null) => {
    setAreaState(next);
    try { if (next) localStorage.setItem("bot.projects.area", next); else localStorage.removeItem("bot.projects.area"); } catch {}
  };
  useEffect(() => { if (area && status === "ready" && !areas.includes(area)) setArea(null); }, [area, areas, status]);
  const open = itemId ? itemsById[itemId] : undefined;

  return (
    <div className="projects-page flex min-w-0 flex-1 bg-chat">
      <section className={clsx("flex min-w-0 flex-1 flex-col", narrow && open && "hidden")} aria-label={t("nav.projects")}>
        <Header narrow={narrow} onBack={onBack} query={query} setQuery={setQuery} onAdd={setAdding} />
        {areas.length > 0 && <AreaTabs areas={areas} area={area} setArea={setArea} />}
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
          {status === "loading" || status === "idle" ? <div className="grid h-40 place-items-center text-muted"><Spinner size={16} /></div>
            : status === "error" ? <div role="alert" className="m-6 rounded-2xl border border-line p-5 text-[13.5px] text-muted">{error ?? t("nav.projectsLoadError")} <button className="underline" onClick={() => location.reload()}>{t("common.reload")}</button></div>
            : items.length === 0 ? <EmptyBoard onAdd={setAdding} />
            : <Overview items={items} itemsById={itemsById} area={area} query={query} narrow={narrow} />}
        </div>
      </section>
      {itemId && (open
        ? <ItemPanel key={open.id} item={open} itemsById={itemsById} narrow={narrow} />
        : status === "ready" && <MissingItem narrow={narrow} />)}
      {adding && <NewItemDialog kind={adding} area={area} onClose={() => setAdding(null)} />}
    </div>
  );
}

function Header({ narrow, onBack, query, setQuery, onAdd }: { narrow: boolean; onBack?: () => void; query: string; setQuery: (q: string) => void; onAdd: (kind: Kind) => void }) {
  const t = useT();
  const live = useBoard((s) => s.live);
  const status = useBoard((s) => s.status);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const addItems: MenuItem[] = (["project", "task", "machine", "service", "repo", "note", "link"] as Kind[]).map((kind) => {
    const Icon = KIND_ICON[kind];
    return { label: t(KIND_KEYS[kind]), icon: <Icon size={14} />, onSelect: () => onAdd(kind) };
  });
  return (
    <header className="projects-header flex shrink-0 flex-wrap items-center gap-2 px-4 pt-3 pb-2 sm:px-6">
      {onBack && <button className="-ml-2 grid size-10 place-items-center rounded-full hover:bg-hover" aria-label={t("common.back")} onClick={onBack}><ArrowLeft size={20} /></button>}
      <h1 className="text-[20px] font-semibold tracking-tight">{t("nav.projects")}</h1>
      <span className={clsx("projects-live ml-1 inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11.5px]", live ? "text-muted" : "text-faint")} title={live ? t("projects.liveTitle") : t("common.reconnecting")}>
        <span className={clsx("size-1.5 rounded-full", live ? "bg-success projects-live-dot" : "bg-faint")} />{status === "ready" ? (live ? t("common.live") : t("projects.reconnectingShort")) : ""}
      </span>
      <div className={clsx("flex min-w-0 items-center gap-2", narrow ? "order-last w-full" : "ml-auto")}>
        <label className={clsx("relative flex items-center", narrow ? "min-w-0 flex-1" : "w-[240px]")}>
          <Search size={14} className="pointer-events-none absolute left-3 text-faint" />
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("common.search")} aria-label={t("nav.projectsSearchPlaceholder")} className="h-8 w-full rounded-full border border-line bg-transparent pr-3 pl-8 text-[13.5px] outline-none focus:border-line-strong" />
        </label>
        <Pill onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.right - 180, y: r.bottom + 6 }); }} aria-label={t("nav.projectsAddItem")}><Plus size={14} />{!narrow && t("common.add")}</Pill>
      </div>
      {menu && <Menu items={addItems} x={menu.x} y={menu.y} onClose={() => setMenu(null)} />}
    </header>
  );
}

function AreaTabs({ areas, area, setArea }: { areas: string[]; area: string | null; setArea: (a: string | null) => void }) {
  const t = useT();
  return (
    <nav className="projects-areas flex shrink-0 gap-1 overflow-x-auto px-4 pb-2 sm:px-6" aria-label={t("projects.areasAria")}>
      {[null, ...areas].map((a) => (
        <button key={a ?? "all"} aria-pressed={area === a} onClick={() => setArea(a)} className={clsx("h-7 shrink-0 rounded-full px-3 text-[12.5px] capitalize transition-colors", area === a ? "bg-pill text-pill-fg" : "bg-pill-soft text-fg hover:bg-active")}>{a ?? t("common.all")}</button>
      ))}
    </nav>
  );
}

// ---------- overview ----------

function Overview({ items, itemsById, area, query, narrow }: { items: BoardItem[]; itemsById: Record<string, BoardItem>; area: string | null; query: string; narrow: boolean }) {
  const t = useT();
  // Match each item against only its own translated kind, status and priority words.
  const matches = (item: BoardItem) => matchesSearch(item, query, searchTermsFor(item, t));
  const shown = items.filter((item) => !item.archived && inArea(item, area, itemsById) && matches(item));
  const searching = query.trim().length > 0;
  const bots = useApp((s) => s.bots);
  // null shows all owners. The empty string selects unassigned tasks.
  const [owner, setOwner] = useState<string | null>(null);
  const matchesOwner = (task: BoardItem) => owner === null || taskOwner(task, bots) === owner;
  const tasks = sortTasks(shown.filter(isOpenTask).filter(matchesOwner));
  const projects = sortItems(shown.filter((item) => item.kind === "project"));
  // Machines are shared by every area; a search still narrows them.
  const machines = sortItems(items.filter((item) => item.kind === "machine" && !item.archived && (!searching || matches(item) || items.some((child) => child.machineId === item.id && !child.archived && matches(child)))));
  const loose = sortItems(shown.filter((item) => ["service", "repo"].includes(item.kind) && !item.machineId));
  const notes = sortItems(shown.filter((item) => ["note", "link"].includes(item.kind) && !item.parentId));
  const pinned = sortItems(shown.filter((item) => item.pinned && item.kind !== "task"));
  const archivedCount = items.filter((item) => item.archived).length;
  const weekAgo = Date.now() - 7 * 86_400_000;
  const recent = (item: BoardItem) => item.kind === "task" && item.status === "done" && !!item.doneAt && Date.parse(item.doneAt) > weekAgo;
  const doneRecently = shown.filter(recent).filter(matchesOwner);
  // Keep the selection available even when the last matching task is reassigned.
  const owners = new Set(items.filter((item) => !item.archived && (isOpenTask(item) || recent(item))).map((item) => taskOwner(item, bots)));
  if (owner) owners.add(owner);
  owners.delete("");
  const nothing = searching && owner === null && !tasks.length && !doneRecently.length && !projects.length && !machines.length && !loose.length && !notes.length;
  return (
    <div className={clsx("projects-overview mx-auto w-full max-w-[1180px] px-4 pt-2 pb-16 sm:px-6", !narrow && "projects-grid")}>
      {nothing && <p role="status" className="projects-span py-10 text-center text-[13.5px] text-muted">{t("projects.noSearchMatches", { query: query.trim() })}</p>}
      {pinned.length > 0 && <div className="projects-span flex flex-wrap gap-2">{pinned.map((item) => <PinnedCard key={item.id} item={item} itemsById={itemsById} />)}</div>}
      {(!searching || tasks.length > 0 || doneRecently.length > 0 || owner !== null) && <Panel title={t("projects.panel.todo")} count={tasks.length} className="projects-tasks" action={
        <label className="relative flex items-center">
          <select aria-label={t("projects.field.owner")} value={owner === null ? "" : `owner:${owner}`}
            onChange={(event) => setOwner(event.target.value ? event.target.value.slice("owner:".length) : null)}
            className={clsx("h-7 max-w-[48cqw] cursor-pointer appearance-none truncate rounded-full pr-7 pl-3 text-[12.5px] focus-visible:outline-2", owner === null ? "bg-pill-soft text-fg hover:bg-active" : "bg-pill text-pill-fg")}>
            <option value="">{t("projects.allOwners")}</option>
            <option value="owner:">{t("projects.unassigned")}</option>
            {[...owners].sort((a, b) => a.localeCompare(b)).map((name) => <option key={name} value={`owner:${name}`}>{name}</option>)}
          </select>
          <ChevronDown size={13} className={clsx("pointer-events-none absolute right-2", owner !== null && "text-pill-fg")} />
        </label>
      }>
        {owner !== null && tasks.length === 0 && !doneRecently.length && <p role="status" className="px-1 py-2 text-[13px] text-muted">{t("projects.project.noTodos")}</p>}
        <ul>{tasks.map((task) => <TaskRow key={task.id} item={task} itemsById={itemsById} showProject />)}</ul>
        {!searching && owner === null && <QuickAdd kind="task" area={area} placeholder={t("projects.addTodoPlaceholder")} />}
        {doneRecently.length > 0 && <DoneRecently tasks={doneRecently} itemsById={itemsById} />}
      </Panel>}
      {(!searching || projects.length > 0) && <Panel title={t("nav.projects")} count={projects.length} className="projects-projects">
        <ul>{projects.map((project) => <ProjectRow key={project.id} item={project} items={items} />)}</ul>
        {!searching && <QuickAdd kind="project" area={area} placeholder={t("projects.newProjectPlaceholder")} />}
      </Panel>}
      {(!searching || machines.length > 0 || loose.length > 0) && <Panel title={t("settings.pane.machines")} count={machines.length} className="projects-span" action={!searching ? <QuickAddButton kind="machine" label={t("projects.addMachine")} area={null} /> : undefined}>
        {machines.length === 0 && loose.length === 0 && <p className="px-1 py-2 text-[13px] text-muted">{t("projects.machinesEmpty")}</p>}
        <div className="projects-machines">{machines.map((machine) => <MachineCard key={machine.id} item={machine} items={items} />)}</div>
        {loose.length > 0 && <div className="mt-3"><div className="px-1 pb-1 text-[12px] text-muted">{t("projects.notOnMachine")}</div><ul>{loose.map((item) => <ItemRow key={item.id} item={item} itemsById={itemsById} />)}</ul></div>}
      </Panel>}
      {!searching && <RunningNow items={items} />}
      {(!searching || notes.length > 0) && notes.length > 0 && <Panel title={t("projects.panel.notesAndLinks")} count={notes.length}>
        <ul>{notes.map((item) => <ItemRow key={item.id} item={item} itemsById={itemsById} />)}</ul>
      </Panel>}
      {!searching && <ActivityPanel />}
      {!searching && archivedCount > 0 && <ArchivedList items={items.filter((item) => item.archived)} itemsById={itemsById} />}
    </div>
  );
}

function Panel({ title, count, children, className, action }: { title: string; count?: number; children: ReactNode; className?: string; action?: ReactNode }) {
  return (
    <section className={clsx("projects-panel", className)} aria-label={title}>
      <div className="flex h-9 items-center gap-2 px-1">
        <h2 className="text-[13px] font-semibold">{title}</h2>
        {count !== undefined && count > 0 && <span className="text-[12px] text-faint tabular-nums">{count}</span>}
        <div className="ml-auto">{action}</div>
      </div>
      {children}
    </section>
  );
}

function FlashTag({ id }: { id: string }) {
  const flash = useBoard((s) => s.flashes[id]);
  return flash ? <span className="projects-flash-tag" aria-live="polite">{flash.who}</span> : null;
}
const useFlash = (id: string) => useBoard((s) => Boolean(s.flashes[id]));

function StatusDot({ kind, status }: { kind: Kind; status?: string }) {
  const t = useT();
  const tone = status === "running" || status === "online" || status === "active" || status === "doing" ? "ok"
    : status === "failing" ? "bad"
    : status === "offline" || status === "stopped" || status === "done" || status === "archived" || status === "paused" || status === "waiting" ? "off"
    : "unknown";
  return <span className={clsx("projects-dot", `projects-dot-${tone}`)} title={status ? t("projects.statusDotTitle", { kind: t(KIND_KEYS[kind]), status: localizedStatus(status, t) }) : undefined} aria-hidden="true" />;
}

function TaskCheck({ item }: { item: BoardItem }) {
  const t = useT();
  const done = item.status === "done";
  return (
    <button
      role="checkbox" aria-checked={done} aria-label={done ? t("projects.task.markNotDoneAria", { title: item.title }) : t("projects.task.markDoneAria", { title: item.title })}
      onClick={(e) => { e.stopPropagation(); void save({ id: item.id, status: done ? "todo" : "done" }, t); }}
      className={clsx("projects-check grid size-[18px] shrink-0 place-items-center rounded-full border", done ? "border-transparent bg-fg text-chat" : "border-line-strong hover:border-fg")}
    >{done && <Check size={12} strokeWidth={3} />}</button>
  );
}

function TaskRow({ item, itemsById, showProject = false }: { item: BoardItem; itemsById: Record<string, BoardItem>; showProject?: boolean }) {
  const t = useT();
  const format = useFormat();
  const flashing = useFlash(item.id);
  const due = dueLabel(item.fields.due, new Date(), t, format);
  const parent = showProject && item.parentId ? itemsById[item.parentId] : undefined;
  const running = useLinkedActivity(item);
  return (
    <li className={clsx("projects-row group", flashing && "projects-flash", item.status === "done" && "projects-row-done")}>
      <TaskCheck item={item} />
      <button className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden text-left" onClick={() => openProjects(item.id)}>
        <span className="min-w-[4ch] truncate text-[13.5px]">{item.title}</span>
        {item.fields.priority === "high" && <span className="projects-chip projects-chip-high">{t("projects.priority.high")}</span>}
        {item.status === "doing" && <span className="projects-chip">{t("projects.status.doing")}</span>}
        {item.status === "waiting" && <span className="projects-chip">{t("projects.status.waiting")}</span>}
        {running && <RunBadge state={running} />}
      </button>
      <span className="ml-auto flex shrink-0 items-center gap-2 text-[12px] text-muted">
        <FlashTag id={item.id} />
        {parent && <button className="projects-meta-link projects-row-parent max-w-[150px] truncate" onClick={() => openProjects(parent.id)}>{parent.title}</button>}
        {due && <span className={clsx(due.tone === "late" && "text-danger", due.tone === "soon" && "text-fg")}>{due.text}</span>}
      </span>
    </li>
  );
}

function DoneRecently({ tasks, itemsById }: { tasks: BoardItem[]; itemsById: Record<string, BoardItem> }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-1">
      <button className="flex h-8 items-center gap-1 px-1 text-[12.5px] text-muted hover:text-fg" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size={13} className={clsx("transition", open && "rotate-90")} /> {t("projects.doneThisWeekCount", { count: tasks.length })}
      </button>
      {open && <ul>{[...tasks].sort((a, b) => (b.doneAt ?? "").localeCompare(a.doneAt ?? "")).map((task) => <TaskRow key={task.id} item={task} itemsById={itemsById} showProject />)}</ul>}
    </div>
  );
}

function ProjectRow({ item, items }: { item: BoardItem; items: BoardItem[] }) {
  const t = useT();
  const format = useFormat();
  const flashing = useFlash(item.id);
  const tasks = items.filter((task) => task.kind === "task" && task.parentId === item.id && !task.archived);
  const open = tasks.filter((task) => task.status !== "done").length;
  const done = tasks.length - open;
  const running = useLinkedActivity(item, items);
  const taskSummary = tasks.length
    ? (done ? t("projects.project.openDoneCount", { open, done }) : t("projects.project.openCount", { count: open }))
    : t("projects.project.noTodos");
  return (
    <li className={clsx("projects-row", flashing && "projects-flash")}>
      <StatusDot kind="project" status={item.status} />
      <button className="flex min-w-0 flex-1 flex-col text-left" onClick={() => openProjects(item.id)}>
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate text-[13.5px] font-medium">{item.title}</span>
          {item.status && item.status !== "active" && <span className="projects-chip">{localizedStatus(item.status, t)}</span>}
          {running && <RunBadge state={running} />}
        </span>
        <span className="truncate text-[12px] text-muted">
          {[item.area, taskSummary, `${actorName(item.updatedBy, t)} · ${timeAgo(item.updatedAt, Date.now(), t, format)}`].filter(Boolean).join(" · ")}
        </span>
      </button>
      <FlashTag id={item.id} />
      {tasks.length > 0 && <span className="projects-progress" aria-label={t("projects.project.progressAria", { done, total: tasks.length })}><span style={{ width: `${Math.round((done / tasks.length) * 100)}%` }} /></span>}
    </li>
  );
}

function ItemRow({ item, itemsById, hideParent = false }: { item: BoardItem; itemsById: Record<string, BoardItem>; hideParent?: boolean }) {
  const t = useT();
  const flashing = useFlash(item.id);
  const Icon = KIND_ICON[item.kind];
  const parent = !hideParent && item.parentId ? itemsById[item.parentId] : undefined;
  if (item.kind === "task") return <TaskRow item={item} itemsById={itemsById} />;
  return (
    <li className={clsx("projects-row", flashing && "projects-flash")}>
      {item.kind === "service" ? <StatusDot kind="service" status={item.status} /> : <Icon size={14} className="shrink-0 text-muted" />}
      <button className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden text-left" onClick={() => openProjects(item.id)} title={item.fields.path ?? item.fields.host ?? undefined}>
        <span className="min-w-0 shrink-[0.2] truncate text-[13.5px]">{item.title}</span>
        <ItemFacts item={item} />
      </button>
      <span className="ml-auto flex shrink-0 items-center gap-2 text-[12px] text-muted">
        <FlashTag id={item.id} />
        {parent && <span className="projects-row-parent max-w-[150px] truncate">{parent.title}</span>}
        {item.fields.url && <a href={item.fields.url} target="_blank" rel="noreferrer" className="grid size-6 place-items-center rounded-full hover:bg-hover" aria-label={t("projects.openItemAria", { title: item.title })} onClick={(e) => e.stopPropagation()}><ExternalLink size={13} /></a>}
      </span>
    </li>
  );
}

/** Ports, branches and paths, the facts that tell services and repos apart at a glance. */
function ItemFacts({ item }: { item: BoardItem }) {
  const facts = [item.fields.port ? `:${item.fields.port}` : null, item.fields.branch ?? null].filter(Boolean);
  return facts.length ? <span className="min-w-0 truncate font-mono text-[11.5px] text-muted">{facts.join("  ")}</span> : null;
}

function PinnedCard({ item, itemsById }: { item: BoardItem; itemsById: Record<string, BoardItem> }) {
  const t = useT();
  const Icon = KIND_ICON[item.kind];
  const flashing = useFlash(item.id);
  const open = Object.values(itemsById).filter((task) => isOpenTask(task) && task.parentId === item.id).length;
  return (
    <button onClick={() => openProjects(item.id)} className={clsx("projects-pinned flex min-w-[180px] max-w-[280px] items-center gap-2.5 rounded-2xl border border-line px-3 py-2.5 text-left hover:bg-hover", flashing && "projects-flash")}>
      <Icon size={16} className="shrink-0 text-muted" />
      <span className="min-w-0"><span className="block truncate text-[13.5px] font-medium">{item.title}</span><span className="block truncate text-[12px] text-muted">{item.kind === "project" ? t("projects.project.openCount", { count: open }) : t(KIND_KEYS[item.kind])}</span></span>
      <Pin size={12} className="ml-auto shrink-0 text-faint" />
    </button>
  );
}

function MachineCard({ item, items }: { item: BoardItem; items: BoardItem[] }) {
  const t = useT();
  const flashing = useFlash(item.id);
  const itemsById = useBoard((s) => s.items);
  const on = sortItems(items.filter((child) => child.machineId === item.id && !child.archived));
  const services = on.filter((child) => child.kind === "service");
  const repos = on.filter((child) => child.kind === "repo");
  return (
    <article className={clsx("projects-machine", flashing && "projects-flash")}>
      <button className="flex w-full items-center gap-2 text-left" onClick={() => openProjects(item.id)}>
        <Server size={15} className="shrink-0 text-muted" />
        <span className="min-w-0 flex-1 truncate text-[14px] font-medium">{item.title}</span>
        <FlashTag id={item.id} />
        <span className="flex items-center gap-1.5 text-[12px] text-muted"><StatusDot kind="machine" status={item.status} />{localizedStatus(item.status ?? "unknown", t)}</span>
      </button>
      {item.fields.host && <div className="mt-0.5 truncate pl-[23px] font-mono text-[11.5px] text-muted">{item.fields.host}</div>}
      {on.length === 0 ? <p className="mt-2 pl-[23px] text-[12.5px] text-faint">{t("projects.machineEmpty")}</p> : <>
        {services.length > 0 && <ul className="mt-2">{services.map((service) => <ItemRow key={service.id} item={service} itemsById={itemsById} />)}</ul>}
        {repos.length > 0 && <ul className={services.length ? "mt-1 border-t border-line pt-1" : "mt-2"}>{repos.map((repo) => <ItemRow key={repo.id} item={repo} itemsById={itemsById} />)}</ul>}
      </>}
    </article>
  );
}

// ---------- live T3 state ----------

type RunState = "running" | "waiting";
function threadState(thread: ThreadShell | undefined): RunState | null {
  if (!thread || thread.archivedAt) return null;
  if (thread.pendingRuntimeRequest?.blocking) return "waiting";
  const status = thread.activityRunStatus ?? thread.status;
  if (status === "waiting") return "waiting";
  return ACTIVE_RUN.includes(status) ? "running" : null;
}

/** Whether a thread linked to this item (or to any of its children) is running right now. */
function useLinkedActivity(item: BoardItem, items?: BoardItem[]): RunState | null {
  const threads = useApp((s) => s.threads);
  const ids = [item, ...(items ?? []).filter((child) => child.parentId === item.id)].flatMap((it) => it.links.filter((link) => link.type === "thread" && !link.environmentId).map((link) => (link as { threadId: string }).threadId));
  const states = ids.map((id) => threadState(threads[id]));
  return states.includes("waiting") ? "waiting" : states.includes("running") ? "running" : null;
}

function RunBadge({ state }: { state: RunState }) {
  const t = useT();
  return <span className={clsx("projects-run", state === "waiting" && "projects-run-waiting")}>{state === "waiting" ? t("nav.needsYou") : t("common.working")}</span>;
}

function RunningNow({ items }: { items: BoardItem[] }) {
  const t = useT();
  const format = useFormat();
  const threads = useApp((s) => s.threads);
  const projects = useApp((s) => s.projects);
  const bots = useApp((s) => s.bots);
  const now = useNow();
  const active = Object.values(threads).filter((thread) => !isWorkflowStep(thread)).map((thread) => ({ thread, state: threadState(thread) })).filter((row): row is { thread: ThreadShell; state: RunState } => row.state !== null);
  const roots = active.filter((row) => !row.thread.lineage.parentThreadId || !threads[row.thread.lineage.parentThreadId]);
  const helpers = (id: string) => active.filter((row) => row.thread.lineage.rootThreadId === id && row.thread.id !== id).length;
  roots.sort((a, b) => Number(b.state === "waiting") - Number(a.state === "waiting") || (b.thread.latestRunStartedAt ?? "").localeCompare(a.thread.latestRunStartedAt ?? ""));
  return (
    <Panel title={t("projects.panel.runningNow")} count={roots.length} className="projects-running">
      {roots.length === 0 ? <p className="px-1 py-2 text-[13px] text-muted">{t("projects.runningEmpty")}</p> : <ul>
        {roots.map(({ thread, state }) => {
          const owner = Object.values(bots).find((bot) => bot.projectId === thread.projectId);
          const linked = items.filter((item) => !item.archived && item.links.some((link) => link.type === "thread" && !link.environmentId && link.threadId === thread.id));
          const extra = helpers(thread.id);
          return (
            <li key={thread.id} className="projects-row">
              {owner ? <ActivityAvatar threadId={thread.id} status={state === "waiting" ? "waiting" : "running"} shape={owner.shape} color={owner.color} picture={owner.avatarImage} petdex={owner.avatarPetdex} animation={owner.avatarAnimation} size={20} /> : <span className={clsx("projects-dot", state === "waiting" ? "projects-dot-wait" : "projects-dot-ok", "projects-live-dot")} aria-hidden="true" />}
              <button className="flex min-w-0 flex-1 flex-col text-left" disabled={!owner} onClick={() => owner && selectThread(owner, thread.id)}>
                <span className="min-w-0 truncate text-[13.5px]">{thread.title || t("projects.untitledThread")}</span>
                <span className="truncate text-[12px] text-muted">{[owner?.name ?? projects[thread.projectId]?.title, extra ? t("projects.helperCount", { count: extra }) : null, thread.latestRunStartedAt ? t("projects.startedAgo", { when: timeAgo(thread.latestRunStartedAt, now, t, format) }) : null].filter(Boolean).join(" · ")}</span>
              </button>
              {linked[0] && <button className="projects-meta-link hidden max-w-[160px] truncate text-[12px] text-muted sm:inline" onClick={() => openProjects(linked[0].id)}>{linked[0].title}</button>}
              <RunBadge state={state} />
            </li>
          );
        })}
      </ul>}
      <p className="px-1 pt-1 text-[11.5px] text-faint">{t("projects.runningFooter")}</p>
    </Panel>
  );
}

function ActivityPanel() {
  const t = useT();
  const format = useFormat();
  const activity = useBoard((s) => s.activity);
  const items = useBoard((s) => s.items);
  const now = useNow();
  const recent = activity.slice(-12).reverse();
  if (!recent.length) return null;
  return (
    <Panel title={t("projects.panel.recentChanges")} className="projects-activity">
      <ul>{recent.map((entry) => (
        <li key={entry.seq} className="flex items-baseline gap-2 px-1 py-1.5 text-[12.5px]">
          {entry.actor.type === "bot" ? <BotIcon size={12} className="shrink-0 translate-y-[1px] text-muted" /> : <Circle size={8} className="mx-[2px] shrink-0 text-faint" />}
          {items[entry.itemId] && entry.action !== "deleted"
            ? <button className="min-w-0 flex-1 truncate text-left text-muted hover:text-fg" onClick={() => openProjects(entry.itemId)}>{activityText(entry, t)}</button>
            : <span className="min-w-0 flex-1 truncate text-muted">{activityText(entry, t)}</span>}
          <span className="shrink-0 text-[11.5px] text-faint">{timeAgo(entry.at, now, t, format)}</span>
        </li>
      ))}</ul>
    </Panel>
  );
}

function ArchivedList({ items, itemsById }: { items: BoardItem[]; itemsById: Record<string, BoardItem> }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="projects-span">
      <button className="flex h-8 items-center gap-1 px-1 text-[12.5px] text-muted hover:text-fg" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size={13} className={clsx("transition", open && "rotate-90")} /> {t("projects.archivedCount", { count: items.length })}
      </button>
      {open && <ul className="opacity-80">{sortItems(items).map((item) => <ItemRow key={item.id} item={item} itemsById={itemsById} />)}</ul>}
    </div>
  );
}

// ---------- adding ----------

function QuickAdd({ kind, area, parentId, machineId, placeholder }: { kind: Kind; area: string | null; parentId?: string; machineId?: string; placeholder: string }) {
  const t = useT();
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    const value = title.trim();
    if (!value || busy) return;
    setBusy(true);
    try {
      await saveItems([{ kind, title: value, ...(parentId ? { parentId } : area ? { area } : {}), ...(machineId ? { machineId } : {}) }]);
      setTitle("");
    } catch (error) {
      toast(error instanceof Error ? error.message : t("projects.addError"));
    } finally { setBusy(false); }
  };
  return (
    <form className="projects-quick-add flex items-center gap-2.5 px-1" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <Plus size={15} className="shrink-0 text-faint" />
      <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={placeholder} aria-label={placeholder} disabled={busy} className="h-9 min-w-0 flex-1 bg-transparent text-[13.5px] outline-none placeholder:text-faint" />
    </form>
  );
}

function QuickAddButton({ kind, label, area }: { kind: Kind; label: string; area: string | null }) {
  const [open, setOpen] = useState(false);
  return <>
    <button className="flex h-7 items-center gap-1 rounded-full px-2 text-[12.5px] text-muted hover:bg-hover hover:text-fg" onClick={() => setOpen(true)}><Plus size={13} />{label}</button>
    {open && <NewItemDialog kind={kind} area={area} onClose={() => setOpen(false)} />}
  </>;
}

function NewItemDialog({ kind, area, parentId, machineId, onClose }: { kind: Kind; area: string | null; parentId?: string; machineId?: string; onClose: () => void }) {
  const t = useT();
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const [item] = await saveItems([{ kind, title: title.trim(), ...(parentId ? { parentId } : area && kind !== "machine" ? { area } : {}), ...(machineId ? { machineId } : {}) }]);
      onClose();
      openProjects(item.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("projects.addError"));
      setBusy(false);
    }
  };
  return (
    <Modal title={t(NEW_TITLE_KEYS[kind])} onClose={onClose} className="w-[400px] max-w-full">
      <form className="p-4" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t(EXAMPLE_KEYS[kind])} aria-label={t("projects.titleAria")} className="h-10 w-full rounded-xl border border-line bg-transparent px-3 text-[16px] outline-none focus:border-line-strong" />
        <p className="mt-2 text-[12.5px] text-muted">{t("projects.newItemHint")}</p>
        {error && <p role="alert" className="mt-2 text-[13px] text-danger">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <Pill variant="soft" onClick={onClose} disabled={busy}>{t("common.cancel")}</Pill>
          <Pill type="submit" disabled={busy || !title.trim()}>{busy && <Spinner />}{t("common.add")}</Pill>
        </div>
      </form>
    </Modal>
  );
}

function EmptyBoard({ onAdd }: { onAdd: (kind: Kind) => void }) {
  const t = useT();
  const bots = useApp((s) => s.bots);
  const main = Object.values(bots).find((bot) => bot.primary && !bot.hidden) ?? Object.values(bots).find((bot) => !bot.hidden);
  return (
    <div className="mx-auto flex max-w-[460px] flex-col items-center px-6 pt-16 pb-10 text-center">
      {main ? <Avatar shape={main.shape} color={main.color} material={main.material} picture={main.avatarImage} petdex={main.avatarPetdex} animation={main.avatarAnimation} size={64} state="happy" /> : <FolderKanban size={40} className="text-muted" />}
      <h2 className="mt-5 text-[20px] font-semibold tracking-tight">{t("projects.empty.title")}</h2>
      <p className="mt-2 text-[14px] text-muted">{t("projects.empty.body")}</p>
      {main && <Pill className="mt-6 h-10 px-5 text-[14px]" onClick={() => askBot(main, setupRequestText(t))}><Sparkles size={15} />{t("projects.empty.askBot", { name: main.name })}</Pill>}
      <div className="mt-3 flex flex-wrap justify-center gap-2">
        <Pill variant="soft" onClick={() => onAdd("project")}>{t("projects.empty.addProject")}</Pill>
        <Pill variant="soft" onClick={() => onAdd("task")}>{t("projects.addTodoPlaceholder")}</Pill>
        <Pill variant="soft" onClick={() => onAdd("machine")}>{t("projects.empty.addMachine")}</Pill>
      </div>
    </div>
  );
}

/** Put a message in a Bot's composer and open its chat, so the user can send or edit it. */
function askBot(bot: Bot, text: string) {
  appendPrompt(bot, text);
  select(bot.slug);
}

// ---------- one item ----------

function MissingItem({ narrow }: { narrow: boolean }) {
  const t = useT();
  return (
    <aside className={clsx("projects-item-panel grid place-items-center p-8 text-center", narrow ? "projects-item-sheet" : "")}>
      <div>
        <p className="text-[14px]">{t("projects.missingItem")}</p>
        <Pill variant="soft" className="mt-3" onClick={() => openProjects(null)}>{t("projects.backToProjects")}</Pill>
      </div>
    </aside>
  );
}

const FIELDS_FOR: Record<Kind, (keyof BoardItem["fields"])[]> = {
  project: ["due", "owner", "url", "path", "tags"],
  task: ["due", "priority", "owner", "url", "tags"],
  machine: ["host", "url", "tags"],
  service: ["host", "port", "url", "path", "tags"],
  repo: ["branch", "path", "url", "tags"],
  note: ["url", "tags"],
  link: ["url", "tags"],
};
const FIELD_LABEL_KEYS: Record<string, MessageKey> = {
  due: "projects.field.due",
  priority: "projects.field.priority",
  owner: "projects.field.owner",
  url: "projects.field.url",
  path: "projects.field.path",
  host: "projects.field.host",
  port: "projects.field.port",
  branch: "projects.field.branch",
  tags: "projects.field.tags",
};

function ItemPanel({ item, itemsById, narrow }: { item: BoardItem; itemsById: Record<string, BoardItem>; narrow: boolean }) {
  const t = useT();
  const format = useFormat();
  const bots = useApp((s) => s.bots);
  const flashing = useFlash(item.id);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const items = Object.values(itemsById);
  const children = sortItems(childrenOf(items, item.id));
  const childTasks = sortTasks(children.filter((child) => child.kind === "task"));
  const childOther = children.filter((child) => child.kind !== "task");
  const onMachine = item.kind === "machine" ? sortItems(items.filter((child) => child.machineId === item.id && !child.archived)) : [];
  const linkedFrom = items.filter((other) => other.links.some((link) => link.type === "item" && link.id === item.id));
  const Icon = KIND_ICON[item.kind];
  const close = () => openProjects(null);
  const copy = async () => {
    try { await navigator.clipboard.writeText(itemUrl(item.id)); toast(t("common.linkCopied")); } catch { toast(itemUrl(item.id)); }
  };
  const visibleBots = Object.values(bots).filter((bot) => !bot.hidden).sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));
  const askMenu = (x: number, y: number) => setMenu({ x, y, items: visibleBots.map((bot) => ({ label: bot.name, icon: <Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={16} />, onSelect: () => askBot(bot, askAboutText(item, t)) })) });
  const moreMenu = (x: number, y: number) => setMenu({ x, y, items: [
    { label: item.pinned ? t("common.unpin") : t("common.pinToTop"), icon: item.pinned ? <PinOff size={14} /> : <Pin size={14} />, onSelect: () => void save({ id: item.id, pinned: !item.pinned }, t) },
    { label: t("common.copyLink"), icon: <Copy size={14} />, onSelect: () => void copy() },
    { label: t("projects.item.changeKind"), icon: <Box size={14} />, items: (Object.keys(KIND_KEYS) as Kind[]).filter((kind) => kind !== item.kind).map((kind) => ({ label: t(KIND_KEYS[kind]), onSelect: () => void save({ id: item.id, kind }, t) })) },
    "divider",
    { label: item.archived ? t("common.restore") : t("common.archive"), icon: item.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />, onSelect: () => void save({ id: item.id, archived: !item.archived }, t) },
    { label: t("common.delete"), icon: <Trash2 size={14} />, danger: true, onSelect: () => setConfirmDelete(true) },
  ] });
  const now = Date.now();
  return (
    <aside className={clsx("projects-item-panel flex min-w-0 flex-col", narrow ? "projects-item-sheet" : "", flashing && "projects-flash")} aria-label={item.title}>
      <div className="flex h-[52px] shrink-0 items-center gap-1 px-3">
        <button className="grid size-9 place-items-center rounded-full hover:bg-hover" aria-label={narrow ? t("common.back") : t("common.close")} onClick={narrow ? () => history.back() : close}>{narrow ? <ArrowLeft size={19} /> : <X size={17} />}</button>
        <span className="flex items-center gap-1.5 text-[12.5px] text-muted"><Icon size={14} />{t(KIND_KEYS[item.kind])}{item.archived && t("projects.item.archivedSuffix")}</span>
        <FlashTag id={item.id} />
        <div className="ml-auto flex items-center gap-1">
          {visibleBots.length > 0 && <Pill variant="soft" onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); askMenu(r.right - 200, r.bottom + 6); }}><MessageSquare size={14} />{t("projects.item.askBot")}</Pill>}
          <button className="grid size-9 place-items-center rounded-full hover:bg-hover" aria-label={t("common.copyLink")} title={t("common.copyLink")} onClick={() => void copy()}><Link2 size={16} /></button>
          <button className="grid size-9 place-items-center rounded-full hover:bg-hover" aria-label={t("common.more")} onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); moreMenu(r.right - 200, r.bottom + 6); }}><MoreHorizontal size={17} /></button>
        </div>
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-5 pb-12">
        <div className="flex items-start gap-3 pt-1">
          {item.kind === "task" && <span className="pt-[7px]"><TaskCheck item={item} /></span>}
          <TitleEditor item={item} />
        </div>
        {STATUSES[item.kind].length > 0 && <StatusPicker item={item} />}
        <Properties item={item} items={items} />
        <Body item={item} />
        {(item.kind === "project" || childTasks.length > 0) && <section className="mt-6" aria-label={t("projects.item.todosHeading")}>
          <h3 className="mb-1 px-1 text-[12.5px] font-semibold text-muted">{childTasks.length ? t("projects.item.todosCountHeading", { count: childTasks.filter((task) => task.status !== "done").length }) : t("projects.item.todosHeading")}</h3>
          <ul>{childTasks.map((task) => <TaskRow key={task.id} item={task} itemsById={itemsById} />)}</ul>
          <QuickAdd kind="task" area={null} parentId={item.id} placeholder={t("projects.addTodoPlaceholder")} />
        </section>}
        {item.kind === "machine" && <section className="mt-6" aria-label={t("projects.item.onMachine")}>
          <h3 className="mb-1 px-1 text-[12.5px] font-semibold text-muted">{t("projects.item.onMachine")}</h3>
          <ul>{onMachine.map((child) => <ItemRow key={child.id} item={child} itemsById={itemsById} />)}</ul>
          <QuickAdd kind="service" area={null} machineId={item.id} placeholder={t("projects.item.addServicePlaceholder")} />
        </section>}
        {childOther.length > 0 && <section className="mt-6" aria-label={t("projects.item.insideAria")}>
          <h3 className="mb-1 px-1 text-[12.5px] font-semibold text-muted">{t("projects.item.alsoHere")}</h3>
          <ul>{childOther.map((child) => <ItemRow key={child.id} item={child} itemsById={itemsById} hideParent />)}</ul>
        </section>}
        <Links item={item} itemsById={itemsById} />
        {linkedFrom.length > 0 && <section className="mt-6" aria-label={t("projects.item.linkedFrom")}>
          <h3 className="mb-1 px-1 text-[12.5px] font-semibold text-muted">{t("projects.item.linkedFrom")}</h3>
          <ul>{linkedFrom.map((other) => <ItemRow key={other.id} item={other} itemsById={itemsById} />)}</ul>
        </section>}
        <p className="mt-8 px-1 text-[11.5px] text-faint">
          {item.updatedAt !== item.createdAt
            ? t("projects.item.auditCreatedUpdated", {
              creator: actorName(item.createdBy, t),
              created: timeAgo(item.createdAt, now, t, format),
              updater: actorName(item.updatedBy, t),
              updated: timeAgo(item.updatedAt, now, t, format),
            })
            : t("projects.item.auditCreated", {
              creator: actorName(item.createdBy, t),
              created: timeAgo(item.createdAt, now, t, format),
            })}
        </p>
      </div>
      {menu && <Menu items={menu.items} x={menu.x} y={menu.y} onClose={() => setMenu(null)} />}
      {confirmDelete && <Modal title={t("projects.item.deleteTitle", { title: item.title })} onClose={() => setConfirmDelete(false)} className="w-[380px] max-w-full">
        <div className="p-4 text-[13.5px] text-muted">{children.length || onMachine.length ? t("projects.item.deleteConfirmChildren") : t("projects.item.deleteConfirm")}</div>
        <div className="flex justify-end gap-2 border-t border-line p-3">
          <Pill variant="soft" onClick={() => setConfirmDelete(false)}>{t("common.cancel")}</Pill>
          <Pill variant="soft" onClick={() => { setConfirmDelete(false); void save({ id: item.id, archived: true }, t); }}>{t("common.archive")}</Pill>
          <Pill variant="danger" onClick={() => { setConfirmDelete(false); void report(deleteItems([item.id]).then(close), t); }}>{t("common.delete")}</Pill>
        </div>
      </Modal>}
    </aside>
  );
}

/** Text that saves when you leave it. A Bot's newer value replaces it unless you're typing. */
function useDraft(value: string, commit: (next: string) => void) {
  const [draft, setDraft] = useState(value);
  const [editing, setEditing] = useState(false);
  useEffect(() => { if (!editing) setDraft(value); }, [value, editing]);
  return {
    draft, editing, setDraft,
    focus: () => setEditing(true),
    blur: () => { setEditing(false); if (draft.trim() !== value.trim()) commit(draft); },
    reset: () => { setDraft(value); setEditing(false); },
  };
}

function TitleEditor({ item }: { item: BoardItem }) {
  const t = useT();
  const title = useDraft(item.title, (next) => { if (next.trim()) void save({ id: item.id, title: next }, t); else title.reset(); });
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) { el.style.height = "0px"; el.style.height = `${el.scrollHeight}px`; }
  }, [title.draft]);
  return (
    <textarea
      ref={ref} rows={1} value={title.draft} aria-label={t("projects.titleAria")}
      onFocus={title.focus} onBlur={title.blur} onChange={(e) => title.setDraft(e.target.value.replace(/\n/g, " "))}
      onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } if (e.key === "Escape") { title.reset(); e.currentTarget.blur(); } }}
      className={clsx("projects-title min-w-0 flex-1 resize-none bg-transparent text-[22px] leading-[30px] font-semibold tracking-tight outline-none", item.status === "done" && "text-muted line-through")}
    />
  );
}

function StatusPicker({ item }: { item: BoardItem }) {
  const t = useT();
  return (
    <div className="mt-3 flex flex-wrap gap-1" role="radiogroup" aria-label={t("projects.statusAria")}>
      {STATUSES[item.kind].map((status) => (
        <button key={status} role="radio" aria-checked={item.status === status} onClick={() => void save({ id: item.id, status }, t)}
          className={clsx("flex h-7 items-center gap-1.5 rounded-full px-3 text-[12.5px] transition-colors", item.status === status ? "bg-pill text-pill-fg" : "bg-pill-soft hover:bg-active")}>
          {item.status !== status && <StatusDot kind={item.kind} status={status} />}{localizedStatus(status, t)}
        </button>
      ))}
    </div>
  );
}

function Properties({ item, items }: { item: BoardItem; items: BoardItem[] }) {
  const t = useT();
  const areas = areasOf(items);
  const parents = sortItems(items.filter((other) => other.id !== item.id && !other.archived && (other.kind === "project" || other.id === item.parentId)));
  const machines = sortItems(items.filter((other) => other.kind === "machine" && !other.archived && other.id !== item.id));
  const area = useDraft(item.area ?? "", (next) => void save({ id: item.id, area: next.trim() || null }, t));
  return (
    <dl className="projects-props mt-5">
      {item.kind !== "machine" && <Prop label={t("projects.prop.partOf")}>
        <select value={item.parentId ?? ""} onChange={(e) => void save({ id: item.id, parentId: e.target.value || null }, t)} className={clsx("projects-input", !item.parentId && "text-faint")} aria-label={t("projects.prop.partOf")}>
          <option value="">{t("projects.prop.topLevel")}</option>
          {parents.map((parent) => <option key={parent.id} value={parent.id}>{parent.title}</option>)}
        </select>
      </Prop>}
      {(item.kind === "service" || item.kind === "repo") && <Prop label={t("projects.prop.machine")}>
        <select value={item.machineId ?? ""} onChange={(e) => void save({ id: item.id, machineId: e.target.value || null }, t)} className={clsx("projects-input", !item.machineId && "text-faint")} aria-label={t("projects.prop.machine")}>
          <option value="">{t("projects.prop.notSet")}</option>
          {machines.map((machine) => <option key={machine.id} value={machine.id}>{machine.title}</option>)}
        </select>
      </Prop>}
      {(!item.parentId || item.area) && <Prop label={t("projects.prop.area")}>
        <input list="projects-areas" value={area.draft} placeholder={t("projects.prop.notSet")} onFocus={area.focus} onBlur={area.blur} onChange={(e) => area.setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} className="projects-input" aria-label={t("projects.prop.area")} />
        <datalist id="projects-areas">{areas.map((a) => <option key={a} value={a} />)}</datalist>
      </Prop>}
      {FIELDS_FOR[item.kind].map((field) => <FieldEditor key={field} item={item} field={field} />)}
    </dl>
  );
}

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return <div className="projects-prop"><dt>{label}</dt><dd>{children}</dd></div>;
}

function FieldEditor({ item, field }: { item: BoardItem; field: keyof BoardItem["fields"] }) {
  const t = useT();
  const fieldLabel = t(FIELD_LABEL_KEYS[field]);
  const raw = item.fields[field];
  const value = Array.isArray(raw) ? raw.join(", ") : raw === undefined ? "" : String(raw);
  const commit = (next: string) => {
    const trimmed = next.trim();
    const parsed = !trimmed ? null : field === "port" ? Number(trimmed) : field === "tags" ? trimmed.split(/[,\s]+/).filter(Boolean) : trimmed;
    void save({ id: item.id, fields: { [field]: parsed } }, t);
  };
  const draft = useDraft(value, commit);
  if (field === "priority") return <Prop label={fieldLabel}>
    <select value={item.fields.priority ?? "normal"} onChange={(e) => void save({ id: item.id, fields: { priority: e.target.value === "normal" ? null : e.target.value as BoardItem["fields"]["priority"] } }, t)} className="projects-input" aria-label={fieldLabel}>
      {PRIORITIES.map((p) => <option key={p} value={p}>{t(PRIORITY_KEYS[p])}</option>)}
    </select>
  </Prop>;
  if (field === "due") return <Prop label={fieldLabel}>
    <input type="date" value={item.fields.due ?? ""} onChange={(e) => void save({ id: item.id, fields: { due: e.target.value || null } }, t)} className={clsx("projects-input", !item.fields.due && "projects-input-empty")} aria-label={t("projects.prop.dueDateAria")} />
  </Prop>;
  const mono = field === "path" || field === "host" || field === "branch" || field === "port";
  return <Prop label={fieldLabel}>
    <span className="flex min-w-0 items-center gap-1">
      <input value={draft.draft} inputMode={field === "port" ? "numeric" : undefined} placeholder={field === "url" ? "https://" : field === "tags" ? t("projects.prop.tagsPlaceholder") : t("projects.prop.notSet")}
        onFocus={draft.focus} onBlur={draft.blur} onChange={(e) => draft.setDraft(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") { draft.reset(); e.currentTarget.blur(); } }}
        className={clsx("projects-input", mono && draft.draft && "font-mono text-[12.5px]")} aria-label={fieldLabel} />
      {field === "url" && item.fields.url && <a href={item.fields.url} target="_blank" rel="noreferrer" className="grid size-7 shrink-0 place-items-center rounded-full text-muted hover:bg-hover" aria-label={t("projects.prop.openAddressAria")}><ExternalLink size={13} /></a>}
    </span>
  </Prop>;
}

function Body({ item }: { item: BoardItem }) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.body ?? "");
  const bots = useApp((s) => s.bots);
  const ref = useRef<HTMLTextAreaElement>(null);
  const startedFrom = useRef(item.body ?? "");
  useEffect(() => { if (!editing) setDraft(item.body ?? ""); }, [item.body, editing]);
  useEffect(() => { const el = ref.current; if (el) { el.style.height = "0px"; el.style.height = `${Math.max(el.scrollHeight, 120)}px`; } }, [draft, editing]);
  const finish = () => {
    setEditing(false);
    if (draft.trim() !== (item.body ?? "").trim()) void save({ id: item.id, body: draft }, t);
  };
  const changedMeanwhile = editing && (item.body ?? "") !== startedFrom.current;
  return (
    <section className="mt-6" aria-label={t("projects.notes.title")}>
      <h3 className="mb-1 flex items-center px-1 text-[12.5px] font-semibold text-muted">{t("projects.notes.title")}{!editing && <button className="ml-auto text-[12px] font-normal hover:text-fg" onClick={() => { startedFrom.current = item.body ?? ""; setEditing(true); }}>{item.body ? t("common.edit") : t("projects.notes.add")}</button>}</h3>
      {editing ? <>
        <textarea ref={ref} autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={finish} onKeyDown={(e) => { if (e.key === "Escape") { setDraft(item.body ?? ""); setEditing(false); } if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.blur(); }} placeholder={t("projects.notes.placeholder")} className="w-full resize-none rounded-xl border border-line bg-transparent p-3 text-[13.5px] leading-[21px] outline-none focus:border-line-strong" />
        {changedMeanwhile && <p role="status" className="mt-1 px-1 text-[12px] text-attention">{t("projects.notes.conflict", { name: actorName(item.updatedBy, t) })}</p>}
      </> : item.body ? <div className="md projects-body cursor-text rounded-xl px-1 text-[13.5px] leading-[21px]" onDoubleClick={() => { startedFrom.current = item.body ?? ""; setEditing(true); }}>
        <RichMarkdown bots={Object.values(bots).map((b) => ({ slug: b.slug, name: b.name }))} components={{ a: BoardMarkdownLink }}>{item.body}</RichMarkdown>
      </div> : null}
    </section>
  );
}

function BoardMarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  const id = href ? new URLSearchParams(href.split("?")[1] ?? "").get("item") : null;
  if (id && href && /^(\/?\?|https?:)/.test(href) && (href.startsWith("?") || href.startsWith("/?") || href.startsWith(location.origin))) return <button className="md-link" onClick={() => openProjects(id)}>{children}</button>;
  if (!href || !/^(https?:|mailto:)/i.test(href)) return <>{children}</>;
  return <a className="md-link" href={href} target="_blank" rel="noreferrer">{children}</a>;
}

// ---------- links ----------

function Links({ item, itemsById }: { item: BoardItem; itemsById: Record<string, BoardItem> }) {
  const t = useT();
  const [adding, setAdding] = useState(false);
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const add = async () => {
    const link = parseLinkInput(value.trim());
    if (!link) { setError(t("projects.links.invalidError")); return; }
    try {
      await saveItems([{ id: item.id, addLinks: [link] }]);
      setValue(""); setError(""); setAdding(false);
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("projects.links.addError")); }
  };
  if (!item.links.length && !adding) return <button className="mt-6 flex h-8 items-center gap-1.5 px-1 text-[12.5px] text-muted hover:text-fg" onClick={() => setAdding(true)}><Link2 size={13} />{t("projects.links.addAction")}</button>;
  return (
    <section className="mt-6" aria-label={t("projects.links.title")}>
      <h3 className="mb-1 flex items-center px-1 text-[12.5px] font-semibold text-muted">{t("projects.links.title")}{!adding && <button className="ml-auto text-[12px] font-normal hover:text-fg" onClick={() => setAdding(true)}>{t("common.add")}</button>}</h3>
      <ul>{item.links.map((link, index) => <LinkRow key={index} link={link} itemsById={itemsById} onRemove={() => void save({ id: item.id, removeLinks: [link] }, t)} />)}</ul>
      {adding && <form className="mt-1 px-1" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <input autoFocus value={value} onChange={(e) => { setValue(e.target.value); setError(""); }} onKeyDown={(e) => { if (e.key === "Escape") setAdding(false); }} placeholder={t("projects.links.placeholder")} aria-label={t("projects.links.inputAria")} className="h-9 w-full rounded-xl border border-line bg-transparent px-3 text-[13.5px] outline-none focus:border-line-strong" />
        {error && <p role="alert" className="mt-1 text-[12px] text-danger">{error}</p>}
      </form>}
    </section>
  );
}

export function parseLinkInput(value: string): BoardLink | null {
  if (!value) return null;
  const thread = parseThreadLink(value);
  if (thread) return { type: "thread", threadId: thread.threadId, ...(thread.environmentId ? { environmentId: thread.environmentId } : {}) };
  try {
    const url = new URL(value, location.origin);
    const id = url.searchParams.get("item");
    if (id && url.origin === location.origin && /^[a-z0-9]{4,24}$/.test(id)) return { type: "item", id };
    if (/^https?:$/.test(url.protocol) && /^https?:\/\//i.test(value)) return { type: "url", url: url.href };
  } catch {}
  return null;
}

function LinkRow({ link, itemsById, onRemove }: { link: BoardLink; itemsById: Record<string, BoardItem>; onRemove: () => void }) {
  const t = useT();
  const bots = useApp((s) => s.bots);
  const threads = useApp((s) => s.threads);
  const projects = useApp((s) => s.projects);
  let icon: ReactNode = <Link2 size={14} className="text-muted" />;
  let label = link.label ?? "";
  let detail = "";
  let action: (() => void) | null = null;
  let href: string | null = null;
  if (link.type === "thread") {
    const thread = link.environmentId ? undefined : threads[link.threadId];
    const owner = thread ? Object.values(bots).find((bot) => bot.projectId === thread.projectId) : undefined;
    const bot = Object.values(bots).find((b) => b.mainThreadId === link.threadId);
    const state = threadState(thread);
    icon = bot || owner ? <ActivityAvatar threadId={thread?.id} status={state} shape={(bot ?? owner)!.shape} color={(bot ?? owner)!.color} picture={(bot ?? owner)!.avatarImage} petdex={(bot ?? owner)!.avatarPetdex} animation={(bot ?? owner)!.avatarAnimation} size={18} /> : <MessageSquare size={14} className="text-muted" />;
    label ||= bot ? t("projects.links.botChat", { name: bot.name }) : thread?.title || t("projects.links.t3Thread");
    detail = link.environmentId ? t("projects.links.onAnotherMachine") : state === "running" ? t("projects.links.workingNow") : state === "waiting" ? t("nav.needsYou") : thread ? (projects[thread.projectId]?.title ?? "") : t("projects.links.thread");
    if (bot) action = () => select(bot.slug);
    else if (owner && thread) action = () => selectThread(owner, thread.id);
    else if (link.environmentId) href = `/api/thread-link?environmentId=${encodeURIComponent(link.environmentId)}&threadId=${encodeURIComponent(link.threadId)}`;
  } else if (link.type === "bot") {
    const bot = bots[link.slug];
    icon = bot ? <Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={18} /> : <BotIcon size={14} className="text-muted" />;
    label ||= bot?.name ?? link.slug;
    detail = t("nav.commandPalette.kindBot");
    if (bot) action = () => select(bot.slug);
  } else if (link.type === "item") {
    const target = itemsById[link.id];
    const Icon = target ? KIND_ICON[target.kind] : Link2;
    icon = <Icon size={14} className="text-muted" />;
    label ||= target?.title ?? t("projects.links.removedItem");
    detail = target ? t(KIND_KEYS[target.kind]) : "";
    if (target) action = () => openProjects(target.id);
  } else if (link.type === "url") {
    let host = "";
    try { host = new URL(link.url).host; } catch {}
    label ||= host || link.url;
    detail = link.label ? host : "";
    href = link.url;
  } else {
    // A project that became a Bot opens as that Bot.
    const bot = link.environmentId ? undefined : Object.values(bots).find((b) => b.projectId === link.projectId);
    label ||= bot?.name ?? projects[link.projectId]?.title ?? t("projects.links.t3Project");
    detail = link.environmentId ? t("projects.links.t3ProjectRemote") : bot ? t("nav.commandPalette.kindBot") : t("projects.links.t3Project");
    icon = bot ? <Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={18} /> : <FolderGit2 size={14} className="text-muted" />;
    if (bot) action = () => select(bot.slug);
  }
  const content = <><span className="grid size-5 shrink-0 place-items-center">{icon}</span><span className="min-w-0 flex-1 truncate text-[13.5px]">{label}</span>{detail && <span className="max-w-[45%] shrink-0 truncate text-[12px] text-muted">{detail}</span>}</>;
  return (
    <li className="projects-row group">
      {action ? <button className="flex min-w-0 flex-1 items-center gap-2.5 text-left" onClick={action}>{content}</button>
        : href ? <a className="flex min-w-0 flex-1 items-center gap-2.5" href={href} target="_blank" rel="noreferrer">{content}</a>
        : <span className="flex min-w-0 flex-1 items-center gap-2.5">{content}</span>}
      <button className="projects-remove grid size-6 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg" aria-label={t("projects.links.removeAria", { label })} onClick={onRemove}><X size={12} /></button>
    </li>
  );
}
