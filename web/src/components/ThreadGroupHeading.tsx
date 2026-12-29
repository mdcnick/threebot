// A T3 thread group's heading in Work and on a Bot's thread card, with the group's actions, and the
// part of a member row that says where it runs. Loaded only when a group is on screen.
import { useEffect, useState, useSyncExternalStore } from "react";
import { Ellipsis, Layers } from "lucide-react";
import { useApp } from "../store";
import { toast } from "../store/uiSlice";
import { threadKey } from "../lib/t3";
import { groupMembers, moveThreads, settleThreads } from "../lib/threadGroupActions";
import { validGroupName, type ThreadPlace } from "../lib/threadGroups";
import type { ThreadGroup } from "../lib/types";
import { Menu, Spinner, type MenuItem } from "./ui";
import { MachineBadge } from "./MachineBadge";

export type GroupRow = { key: string; title: string };

// Track in-flight group actions by group id outside the component tree so collapsing BotThreadsCard
// (or switching views) never resets the busy lock while commands are still pending.
const inFlightGroups = new Set<string>();
const inFlightListeners = new Set<() => void>();
const subscribeInFlight = (listener: () => void) => {
  inFlightListeners.add(listener);
  return () => { inFlightListeners.delete(listener); };
};
const notifyInFlight = () => {
  for (const listener of inFlightListeners) listener();
};

/**
 * `rows` are the threads listed under this heading: Settle and Remove act on them. Rename and Ungroup
 * act on every loaded member of the group, on every machine, as T3 Code's group menu does.
 */
export function ThreadGroupHeading({ group, rows, settle }: { group: ThreadGroup; rows: GroupRow[]; settle: string[] }) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const busy = useSyncExternalStore(subscribeInFlight, () => inFlightGroups.has(group.id));
  useEffect(() => {
    if (!menu) return;
    const onScroll = (event: Event) => {
      if (event.target instanceof Element && event.target.closest(".app-menu")) return;
      setMenu(null);
    };
    window.addEventListener("scroll", onScroll, true);
    return () => window.removeEventListener("scroll", onScroll, true);
  }, [menu]);
  const run = async (action: () => Promise<void>) => {
    if (inFlightGroups.has(group.id)) return false;
    inFlightGroups.add(group.id);
    notifyInFlight();
    try { await action(); return true; } catch (error) { toast(error instanceof Error ? error.message : String(error)); return false; } finally { inFlightGroups.delete(group.id); notifyInFlight(); }
  };
  const items: MenuItem[] = [
    { label: "Rename group", onSelect: () => setRenaming(true) },
    ...(settle.length ? [{ label: "Settle group", detail: `${settle.length} thread${settle.length === 1 ? "" : "s"}`, onSelect: () => void run(() => settleThreads(settle)) }] : []),
    // Against the whole group: a heading may list one of several members (the Bot's own conversation isn't listed).
    ...(rows.length && groupMembers(group.id).length > 1 ? [{ label: "Remove from group", items: rows.map((row) => ({ label: row.title, onSelect: () => void run(() => moveThreads([row.key], group, null)) })) }] : []),
    "divider",
    { label: "Ungroup", danger: true, onSelect: () => void run(() => moveThreads(groupMembers(group.id), group, null)) },
  ];
  if (renaming) return <RenameGroup group={group} busy={busy} onDone={() => setRenaming(false)}
    onSave={(name) => run(() => moveThreads(groupMembers(group.id), group, { id: group.id, name }))} />;
  return <div data-thread-group={group.id} className="flex min-h-9 min-w-0 items-center gap-2 px-2.5 pt-1.5 pb-0.5 text-[12.5px] text-muted">
    <Layers size={13} aria-hidden="true" className="shrink-0" />
    <span className="min-w-0 truncate font-medium text-fg" title={group.name}>{group.name}</span>
    <span className="shrink-0 tabular-nums" aria-label={`${rows.length} thread${rows.length === 1 ? "" : "s"}`}>· {rows.length}</span>
    <span className="flex-1" />
    {busy && <Spinner size={13} />}
    <button type="button" disabled={busy} aria-label={`Group actions for ${group.name}`} aria-haspopup="menu" aria-expanded={!!menu}
      className="grid size-8 shrink-0 place-items-center rounded-full hover:bg-hover disabled:opacity-40"
      onClick={(event) => { const box = event.currentTarget.getBoundingClientRect(); setMenu({ x: box.right - 210, y: box.bottom + 4 }); }}>
      <Ellipsis size={16} aria-hidden="true" />
    </button>
    {menu && <Menu items={items} x={menu.x} y={menu.y} onClose={() => setMenu(null)} />}
  </div>;
}

function RenameGroup({ group, busy, onSave, onDone }: { group: ThreadGroup; busy: boolean; onSave: (name: string) => Promise<boolean>; onDone: () => void }) {
  const [name, setName] = useState(group.name);
  const trimmed = name.trim();
  const valid = validGroupName(trimmed);
  return <form className="flex min-w-0 items-center gap-1.5 px-1.5 pt-1.5 pb-0.5" onSubmit={(event) => {
    event.preventDefault();
    if (!valid || busy) return;
    if (trimmed === group.name) return onDone();
    void onSave(trimmed).then((saved) => { if (saved) onDone(); });
  }}>
    <input autoFocus value={name} maxLength={80} aria-label="Group name" aria-invalid={!valid}
      onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape") onDone(); }}
      className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-transparent px-2 text-[13.5px] outline-none focus:border-accent" />
    <button type="submit" disabled={!valid || busy} className="h-9 shrink-0 rounded-full bg-pill px-3 text-[13px] text-pill-fg disabled:opacity-40">{busy ? <Spinner size={13} /> : "Save"}</button>
    <button type="button" onClick={onDone} className="h-9 shrink-0 rounded-full px-2.5 text-[13px] text-muted hover:bg-hover">Cancel</button>
  </form>;
}

/** What differs between a row and its siblings: its machine, project or model. */
export function ThreadPlaceDetail({ place, show }: { place: ThreadPlace; show: { machine: boolean; project: boolean; model: boolean } }) {
  const local = useApp((s) => s.machines?.find((machine) => machine.local)?.environmentId);
  const project = useApp((s) => place.projectId ? s.projects[place.environmentId ? threadKey({ environmentId: place.environmentId, threadId: place.projectId }) : place.projectId]?.title : undefined);
  const model = useApp((s) => {
    for (const provider of s.providers) for (const candidate of provider.models) if (candidate.slug === place.model) return candidate.shortName ?? candidate.name;
    return place.model;
  });
  const environmentId = place.environmentId ?? local;
  const text = [show.project && project, show.model && model].filter(Boolean).join(" · ");
  if (!text && !(show.machine && environmentId)) return null;
  return <span data-thread-place className="flex min-w-0 max-w-full items-center gap-1.5 text-[12px] text-muted">
    {show.machine && environmentId && <MachineBadge environmentId={environmentId} />}
    {text && <span className="min-w-0 truncate">{text}</span>}
  </span>;
}
