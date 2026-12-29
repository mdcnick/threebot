import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { threadKey, threadTarget } from "../lib/t3";
import type { Machine, Subagent, ThreadShell } from "../lib/types";
import { placeOf, threadGroupOf } from "../lib/threadGroups";
import { botMainThreadKey } from "../lib/botThreads";
import { conversation } from "../lib/reviewedActions";
import { botGroups, compareWork, draftRows, nextFailureExpiry, routineWorkRoots, workOwner, workRoots, workState, WORK_DAY, type RoutineOrigin, type WorkRow } from "../lib/workOverview";
import { planWorkWatch, type RemoteWork } from "../lib/workWatch";
import { isWorkflowStep } from "../lib/workflowSteps";
import { pendingCardFor, withPendingCard } from "../lib/t3Cards";
import { loadThreadFamily, useApp, watchThread } from "../store";
import { isThreadProjectionFresh, scopedShell } from "../store/threadsSlice";
import { isUserFacingPendingRuntimeRequest } from "../lib/runtimeRequests";
import { pendingEntryRequestId, pendingThreadEntriesFor, reconcilePendingRequestIds } from "../lib/pendingEntries";
import { useLinkedWorkRequests } from "./useLinkedWorkRequests";

const NO_MACHINES: Machine[] = [];
/** Thread previews per request; the gateway takes up to 200. */
const PROBE_BATCH = 50;

/**
 * The store keeps another machine's shell under its scoped key with that machine's own ids (as its shell
 * stream sends them); a projection or family read stores it scoped. Work walks lineage by key: scope them all.
 */
function scopedThreads(threads: Record<string, ThreadShell>) {
  const scoped: Record<string, ThreadShell> = {};
  for (const [key, thread] of Object.entries(threads)) {
    // A step opened from search lands in the store through its projection; it is still not a row.
    if (isWorkflowStep(thread)) continue;
    scoped[key] = thread.environmentId && thread.id !== key ? scopedShell(thread, thread.environmentId) : thread;
  }
  return scoped;
}

/**
 * Delegations to other machines, from the gateway's batched thread previews: one request per 50
 * conversations, asked again only when a conversation's stamp changes. Nothing streams to find them.
 */
function useRemoteWorkProbe(probe: string[], threads: Record<string, ThreadShell>, enabled: boolean) {
  const [found, setFound] = useState<Record<string, RemoteWork | null>>({});
  const asked = useRef(new Map<string, string>());
  const key = probe.map((id) => `${id}\t${threads[id]?.updatedAt ?? ""}`).join("\n");
  useEffect(() => {
    // Forget conversations that left the store, so the cache never outgrows it.
    const gone = [...asked.current.keys()].filter((id) => !threads[id]);
    for (const id of gone) asked.current.delete(id);
    setFound((prev) => Object.keys(prev).some((id) => !threads[id]) ? Object.fromEntries(Object.entries(prev).filter(([id]) => threads[id])) : prev);
  }, [threads]);
  useEffect(() => {
    if (!enabled) { asked.current.clear(); return; }
    if (!key) return;
    const wanted = key.split("\n").map((line) => line.split("\t") as [string, string]).filter(([id, stamp]) => stamp && asked.current.get(id) !== stamp);
    if (!wanted.length) return;
    for (const [id, stamp] of wanted) asked.current.set(id, stamp);
    void (async () => {
      for (let start = 0; start < wanted.length; start += PROBE_BATCH) {
        const batch = wanted.slice(start, start + PROBE_BATCH).filter(([id, stamp]) => asked.current.get(id) === stamp);
        if (!batch.length) continue;
        try {
          const previews = await api.threadPreviews(Object.fromEntries(batch));
          const answers = batch.filter(([id, stamp]) => asked.current.get(id) === stamp).map(([id]) => [id, previews[id]?.remoteWork ?? null] as const);
          setFound((prev) => answers.some(([id, work]) => JSON.stringify(prev[id] ?? null) !== JSON.stringify(work)) ? { ...prev, ...Object.fromEntries(answers) } : prev);
        } catch {
          // Unanswered: asked again when the stamp changes or the session reopens, never in a loop.
          for (const [id, stamp] of batch) if (asked.current.get(id) === stamp) asked.current.delete(id);
        }
      }
    })();
  }, [key, enabled]);
  return found;
}

export const WorkRows = createContext<WorkRow[]>([]);

export function useWorkRows() {
  return useContext(WorkRows);
}

export function useWorkOverview(open: boolean): WorkRow[] {
  const bots = useApp((s) => s.bots);
  const local = useApp((s) => s.threads);
  const data = useApp((s) => s.threadData);
  const previews = useApp((s) => s.previews);
  const tasks = useApp((s) => s.tasks);
  const records = useApp((s) => s.routineAlerts);
  const drafts = useApp((s) => s.pendingDrafts);
  const connection = useApp((s) => s.connection);
  const machines = useApp((s) => s.machines) ?? NO_MACHINES;
  // Directly paired machines' shells come from the store's one stream per machine (syncRemoteShells).
  const threads = useMemo(() => scopedThreads(local), [local]);
  const localEnvironment = machines.find((machine) => machine.local)?.environmentId;
  const environmentKey = useMemo(() => (environmentId: string, threadId: string) => (
    environmentId === localEnvironment ? threadId : threadKey({ environmentId, threadId })
  ), [localEnvironment]);
  const { agents, delegates } = useMemo(() => {
    const agents = new Map<string, Subagent>();
    const delegates = new Map<string, string>();
    for (const [parent, projection] of Object.entries(data)) {
      if (projection.stale) continue;
      const { environmentId } = threadTarget(parent);
      for (const agent of Object.values(projection.subagents ?? {})) {
        const id = agent.remoteChild ? environmentKey(agent.remoteChild.environmentId, agent.remoteChild.threadId)
          : agent.childThreadId ? threadKey({ environmentId, threadId: agent.childThreadId }) : null;
        if (id && (!agents.has(id) || agent.updatedAt >= (agents.get(id)?.updatedAt ?? ""))) {
          agents.set(id, agent);
          if (agent.remoteChild) delegates.set(id, parent);
        }
      }
    }
    return { agents, delegates };
  }, [data, environmentKey]);

  const activeDelegates = useMemo(() => [...delegates.keys()].filter((id) => workState(undefined, agents.get(id))?.group === "working"), [agents, delegates]);
  const findLinkedWork = machines.some((machine) => machine.route === "linked");
  const ancestry = useMemo(() => ({ threads, environmentKey, delegates }), [threads, environmentKey, delegates]);
  const roster = useMemo(() => workRoots(Object.values(bots), tasks, records, environmentKey), [bots, tasks, records, environmentKey]);
  const [origins, setOrigins] = useState<Record<string, RoutineOrigin>>({});
  const requested = useRef(new Map<string, { phase: string; stamp: string; complete: boolean }>());

  // T3 labels the dispatch in the projection, not in the shell. The existing preview batch
  // supplies that link. Check new runs and state transitions, never every streamed message.
  useEffect(() => {
    if (connection !== "open") {
      requested.current.clear();
      return;
    }
    const candidates = routineWorkRoots(ancestry, roster, Date.now(), activeDelegates, findLinkedWork).flatMap(({ thread, recent }) => {
      if (origins[thread.id]) return [];
      const phase = `${thread.latestRunId}:${thread.activityRunStatus ?? thread.status}:${recent}`;
      const stamp = thread.updatedAt;
      const previous = requested.current.get(thread.id);
      if (previous?.phase === phase && (previous.complete || previous.stamp === stamp)) return [];
      const read = { phase, stamp, complete: false };
      requested.current.set(thread.id, read);
      return [{ id: thread.id, read, recent }];
    });
    const readOrigins = async () => {
      for (let start = 0; start < candidates.length; start += 50) {
        const batch = candidates.slice(start, start + 50).filter(({ id, read }) => requested.current.get(id) === read);
        if (!batch.length) continue;
        try {
          const previews = await api.threadPreviews(Object.fromEntries(batch.map(({ id, read }) => [id, read.stamp])));
          const found = batch.flatMap(({ id, read, recent }) => {
            if (requested.current.get(id) !== read) return [];
            const preview = previews[id];
            const work = preview?.remoteWork;
            const visible = recent || work?.kind === "active" || (work?.kind === "done" && Date.parse(work.at) >= Date.now() - WORK_DAY);
            read.complete = !!preview && (recent || !preview.routineOrigin || visible);
            return preview?.routineOrigin && visible ? [[id, preview.routineOrigin] as const] : [];
          });
          if (found.length) setOrigins((prev) => ({ ...prev, ...Object.fromEntries(found) }));
        } catch {
          for (const { id, read } of batch) if (requested.current.get(id) === read) requested.current.delete(id);
        }
      }
    };
    void readOrigins();
  }, [activeDelegates, ancestry, connection, findLinkedWork, origins, roster]);

  const roots = useMemo(() => {
    const next = new Map(roster.roots);
    for (const [id, routine] of Object.entries(origins)) {
      const bot = roster.unbound.get(routine.taskId);
      if (bot && !next.has(id)) next.set(id, bot);
    }
    return next;
  }, [roster, origins]);

  const groupMachines = useApp((s) => s.threadGroups);
  const groups = useMemo(() => botGroups(Object.values(bots), ancestry, groupMachines), [bots, ancestry, groupMachines]);
  const ownerOf = (id: string) => workOwner(id, ancestry, roots, groups);
  const routes = new Map(machines.map((machine) => [machine.environmentId, machine.route]));
  const now = Date.now();
  const linkedTargets = [...agents].flatMap(([id, agent]) => {
    const environmentId = agent.remoteChild?.environmentId;
    if (!environmentId || routes.get(environmentId) !== "linked" || !ownerOf(id)) return [];
    const agentWork = workState(undefined, agent, now);
    if (agentWork?.group === "working") return [id];
    if (open && agentWork && Date.parse(agentWork.at ?? "") >= now - WORK_DAY) return [id];
    return [];
  }).sort().join("\n");
  const allLinkedTargets = [...agents].flatMap(([id, agent]) => {
    const environmentId = agent.remoteChild?.environmentId;
    return environmentId && routes.get(environmentId) === "linked" && ownerOf(id) ? [id] : [];
  }).sort().join("\n");
  const linkedRequests = useLinkedWorkRequests(linkedTargets, connection === "open", allLinkedTargets);

  // Parent projections supply native child outcomes and delegation edges missing from older shells.
  // With another machine linked or paired, a conversation holding a delegation there is watched too, so
  // the sidebar count sees it; the gateway's preview says which do, so an idle conversation opens nothing.
  const online = connection === "open";
  const peers = machines.some((machine) => !machine.local);
  const [probeIds, setProbeIds] = useState<string[]>([]);
  const probed = useRemoteWorkProbe(probeIds, threads, online && peers);
  const plan = planWorkWatch({
    open, online, peers, threads, roots, delegates, agents, routes,
    previewed: (id) => !!previews[id],
    remoteWork: (id) => id in probed ? probed[id] ?? undefined : previews[id]?.remoteWork,
    owned: (id) => !!ownerOf(id),
    now: Date.now(),
  });
  const probeKey = plan.probe.join("\n");
  useEffect(() => { setProbeIds((prev) => prev.join("\n") === probeKey ? prev : probeKey ? probeKey.split("\n") : []); }, [probeKey]);

  const familyIds = [...plan.families].sort().join("\n");
  useEffect(() => {
    if (!familyIds) return;
    for (const id of familyIds.split("\n")) void loadThreadFamily(id);
  }, [familyIds]);

  const watched = useRef(new Map<string, () => void>());
  useEffect(() => () => {
    for (const release of watched.current.values()) release();
    watched.current.clear();
  }, []);
  useEffect(() => {
    for (const [id, release] of watched.current) {
      if (plan.watch.has(id)) continue;
      release();
      watched.current.delete(id);
    }
    for (const id of plan.watch) if (!watched.current.has(id)) watched.current.set(id, watchThread(id));
  });

  const rows: WorkRow[] = [];
  for (const id of new Set([...Object.keys(threads), ...agents.keys()])) {
    const thread = threads[id];
    const agent = agents.get(id);
    // A remote transcript projection is not a shell. Its live status comes from a directly paired machine's shell stream.
    const shell = thread?.environmentId && routes.get(thread.environmentId) !== "direct" ? undefined : thread;
    if (!shell && !agent?.remoteChild) continue;
    const bot = ownerOf(id);
    if (!bot) continue;
    // T3's move and feedback cards wait on the user without a pending request on the shell.
    const state = workState(withPendingCard(shell, shell ? pendingCardFor({ threadData: data, previews }, id) : null), agent);
    const child = agent?.remoteChild;
    const route = child ? routes.get(child.environmentId) : undefined;
    const inApp = !child || !!shell || route === "linked" || route === "direct";
    const common = { id, bot, title: shell?.title || agent?.title || thread?.title || "Untitled thread", inApp, threadGroup: threadGroupOf(shell, groupMachines), place: placeOf(shell) };
    const linkedCount = linkedRequests[id] ?? 0;
    if (route === "linked" && linkedCount > 0 && agent) {
      rows.push({ ...common, group: "needs", status: "Needs you", request: { kind: "linked", ...(linkedCount > 1 ? { count: linkedCount } : {}) }, at: agent.updatedAt, startedAt: state?.group === "working" ? state.startedAt : null, endedAt: null });
      continue;
    }
    if (shell && !shell.archivedAt) {
      const projection = data[id];
      const liveProjection = projection?.loaded && !projection.stale && !projection.streamClosed && isThreadProjectionFresh(id) ? projection : undefined;
      const entries = liveProjection ? pendingThreadEntriesFor(liveProjection, bot, id) : [];
      const hasInteractiveProjectionRequest = entries.some((entry) => entry.kind !== "card")
        || Object.values(liveProjection?.requests ?? {}).some(isUserFacingPendingRuntimeRequest);
      if (state?.group === "needs" && state.request?.kind === "inline") {
        const reconciled = reconcilePendingRequestIds(shell, liveProjection, entries);
        const count = liveProjection ? Math.max(1, reconciled.size) : (state.request.count ?? 1);
        rows.push({
          ...common,
          group: "needs",
          status: "Needs you",
          at: state.at,
          startedAt: state.startedAt,
          endedAt: state.endedAt,
          request: { kind: "inline", id: state.request.id, ...(count > 1 ? { count } : {}) },
        });
        continue;
      }
      if (hasInteractiveProjectionRequest) {
        const reconciled = reconcilePendingRequestIds(shell, liveProjection, entries);
        const firstId = entries[0] ? pendingEntryRequestId(entries[0]) : [...reconciled][0];
        const count = reconciled.size;
        rows.push({
          ...common,
          group: "needs",
          status: "Needs you",
          at: shell.updatedAt,
          startedAt: state?.group === "working" ? state.startedAt : null,
          endedAt: null,
          request: { kind: "inline", id: firstId, ...(count > 1 ? { count } : {}) },
        });
        continue;
      }
    }
    if (!state) continue;
    rows.push({ ...common, ...state });
  }
  rows.push(...draftRows(drafts, Object.values(bots), (bot) => {
    const key = botMainThreadKey(bot);
    const chat = key ? conversation(key) : null;
    // A chat Threebot only reaches through T3's link shows no draft cards.
    const route = chat ? routes.get(chat.environmentId) : undefined;
    return route === "linked" || route === "none" ? null : chat;
  }));
  // An unseen failure leaves Needs you a day after it ended. Rebuild the rows then, so the sidebar's count
  // and Work agree without a periodic timer.
  const [, setExpired] = useState(0);
  const expiry = nextFailureExpiry(rows);
  useEffect(() => {
    if (expiry === null) return;
    const timer = setTimeout(() => setExpired((count) => count + 1), Math.min(Math.max(0, expiry - Date.now()) + 1_000, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [expiry]);
  return rows.sort(compareWork);
}
