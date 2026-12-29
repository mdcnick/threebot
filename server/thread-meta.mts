// What T3 doesn't keep for a conversation: the roster preview, which its wire
// projection always nulls, plus reactions and the voice call log.
import { promises as fs } from "node:fs";
import path from "node:path";
import { isSilentRoutinePass } from "../shared/routine-pass.mts";
import { singleFlight } from "./single-flight.mts";

const THREAD_ID = /^[\w:%.-]{1,300}$/;
const ITEM_ID = /^[\w:%.-]{1,600}$/;
const SCHEDULED_TASK_MESSAGE_PREFIX = "scheduled-task-message:";
const EMOJI = /^(?=.*[\p{Extended_Pictographic}\p{Regional_Indicator}])[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Component}‍️]{1,16}$/u;
const MAX_STAMPS = 200;

/** One turn item of T3's thread projection, as far as the preview reads it. */
export type TurnItem = {
  ordinal: number;
  type?: string;
  status?: string;
  toolName?: string;
  completedAt?: string | null;
  startedAt?: string | null;
  updatedAt?: string | null;
  text?: unknown;
  attachments?: unknown[] | null;
  questions?: unknown;
  input?: unknown;
  id?: string;
  threadId?: string;
  handoffStatus?: unknown;
  feedbackStatus?: unknown;
  linkStatus?: unknown;
};
/** T3's `orchestration.getThreadProjection` result; rows are either the item or `{ item }`. */
export type ThreadProjection = {
  visibleTurnItems?: ProjectionRow[] | null;
  turnItems?: ProjectionRow[] | null;
  /** The message rows carry the routine that sent them; newer projections only. */
  messages?: ProjectionMessage[] | null;
  runs?: ProjectionRun[] | null;
  runtimeRequests?: { id?: unknown; kind?: unknown; status?: unknown; responseCapability?: { type?: unknown } | null }[] | null;
  subagents?: { status?: unknown; completedAt?: string | null; updatedAt?: string; remoteChild?: { stoppedThere?: boolean } | null }[] | null;
  /** The machine the projection was read from ("local" or an environment id), when the reader says. Not T3's. */
  environmentId?: string | null;
};
type ProjectionRow = (Partial<TurnItem> & { item?: TurnItem | null }) | null | undefined;
type ProjectionMessage = { id?: unknown; runId?: unknown; scheduledTaskId?: unknown };
type ProjectionRun = { id?: unknown; userMessageId?: unknown; requestedAt?: unknown };
export type Preview = {
  kind: "text" | "attachment" | "question" | "sent";
  role: "user" | "assistant";
  text: string;
  at: string | null;
  /** Set when the newest run was sent by a routine: the message it dispatched is that task's. */
  routine?: { taskId: string; runId: string };
  /** The routine that created the conversation, even after a manual follow-up. */
  routineOrigin?: { taskId: string; runId: string };
  remoteWork?: { kind: "active" } | { kind: "done"; at: string };
  /** The full assistant reply was a quiet "(pass)"; `text` is shortened and flattened, so it can't tell. */
  pass?: true;
  /** A T3 move or feedback card (or a newer request) still waiting on the user; T3's shell doesn't flag these. */
  pendingCard?: { id: string; type: string };
  /** Pending user-facing runtime request IDs present in this projection. */
  pendingRequestIds?: string[];
};
/** A Bot's name by its main thread on a machine ("local" or an environment id). */
export type NameFor = (threadId: string, environmentId: string) => string | null | undefined;
type VoiceCall = { at: string; seconds: number };
type ThreadState = { reactions: Record<string, string[]>; voiceCalls: VoiceCall[] };

const toolName = (item: TurnItem) => String(item.toolName ?? "").split(/__|\./).at(-1);
// Tool inputs and questions are T3's JSON, read loosely.
function parsed(value: unknown): any {
  if (typeof value !== "string") return value ?? {};
  try { return JSON.parse(value); } catch { return {}; }
}

/** One line of Markdown as it reads, without its syntax or T3's hidden context. */
export function previewText(value: unknown): string {
  return String(value ?? "")
    .replace(/^Ultrathink:\s*/i, "")
    .replace(/^<reply-context(?:\s[^>]*)?>[\s\S]*?<\/reply-context>\s*/, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\s*<t3-thread:[^>]*>/g, "")
    .replace(/^From [^:\n]{1,80}:\s*/, "")
    .replace(/```[^\n]*\n?/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+])\s+/gm, "")
    .replace(/(\*\*|__|`)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/**
 * Fallback task-id extraction from `run.userMessageId` when T3's ~75-item projection window has
 * dropped the triggering message. Anchors on the tail because `<taskId>` itself can contain colons
 * (e.g. `scheduled-task:command:mcp:<uuid>:schedule-task:<name>`):
 * - `scheduled-task-message:<taskId>:<ts>:scheduled`
 * - `scheduled-task-message:<taskId>:<ts>:manual`
 * - `scheduled-task-message:<taskId>:webhook:delivery:relay:<uuid>`
 */
export function scheduledTaskIdFromMessageId(messageId: unknown): string | null {
  if (typeof messageId !== "string" || !messageId.startsWith(SCHEDULED_TASK_MESSAGE_PREFIX)) return null;
  const body = messageId.slice(SCHEDULED_TASK_MESSAGE_PREFIX.length);
  const timed = /^(.+):\d+:(?:scheduled|manual)$/.exec(body);
  const taskId = timed?.[1] ?? /^(.+):webhook:.+$/.exec(body)?.[1] ?? null;
  if (!taskId || taskId.startsWith(":") || taskId.endsWith(":") || !ITEM_ID.test(taskId)) return null;
  return taskId;
}

function routineForRun(projection: ThreadProjection | null | undefined, run: ProjectionRun | undefined) {
  if (typeof run?.id !== "string" || !run.id) return null;
  const messages = projection?.messages ?? [];
  const message = messages.find((item) => item &&
    (item.runId === run.id || (typeof run.userMessageId === "string" && item.id === run.userMessageId)) &&
    typeof item.scheduledTaskId === "string" && item.scheduledTaskId,
  );
  if (typeof message?.scheduledTaskId === "string") return { taskId: message.scheduledTaskId, runId: run.id };
  // If the triggering message is still in the projection without `scheduledTaskId`, trust it over the id shape.
  const triggerPresent = typeof run.userMessageId === "string" && run.userMessageId
    ? messages.some((item) => item && item.id === run.userMessageId)
    : false;
  if (triggerPresent) return null;
  const taskId = scheduledTaskIdFromMessageId(run.userMessageId);
  return taskId ? { taskId, runId: run.id } : null;
}

/** Item types T3 Code's contract knows; a `*_request` outside it is newer than this gateway. */
const KNOWN_REQUESTS = new Set(["user_input_request", "approval_request", "secret_request", "link_request", "handoff_request", "feedback_request", "run_interrupt_request"]);
const CARD_STATUS: Record<string, keyof TurnItem> = { link_request: "linkStatus", handoff_request: "handoffStatus", feedback_request: "feedbackStatus" };

/**
 * The newest card asked in this thread that still waits on the user: T3's link, move and feedback
 * cards by their own status, and a newer kind of request by its lifecycle. A fork's inherited card
 * (another thread's id) is answered where it was asked.
 */
export function pendingCard(items: TurnItem[], threadId: string | null): { id: string; type: string } | null {
  for (const item of [...items].sort((a, b) => b.ordinal - a.ordinal)) {
    const type = typeof item.type === "string" ? item.type : "";
    const field = CARD_STATUS[type];
    const unknown = type.endsWith("_request") && !KNOWN_REQUESTS.has(type);
    if (!field && !unknown) continue;
    if (typeof item.id !== "string" || !item.id || (threadId && item.threadId && item.threadId !== threadId)) continue;
    const pending = field ? item[field] === "pending" : item.status === "pending" || item.status === "waiting" || item.status === "running";
    if (pending) return { id: item.id, type };
  }
  return null;
}

const USER_FACING_REQUEST_KINDS = new Set([
  "user_input",
  "command",
  "file-change",
  "file_change",
  "file-read",
  "file_read",
  "permission",
  "mcp-elicitation",
  "mcp_elicitation",
  "approval",
  "secret",
  "auth_refresh",
]);

function pendingProjectionRequestIds(projection: ThreadProjection | null | undefined): string[] {
  const ids: string[] = [];
  for (const req of projection?.runtimeRequests ?? []) {
    if (!req || typeof req.id !== "string" || !req.id || req.status !== "pending") continue;
    if (req.responseCapability?.type === "not_resumable") continue;
    if (typeof req.kind === "string" && req.kind && !USER_FACING_REQUEST_KINDS.has(req.kind)) continue;
    if (!ids.includes(req.id)) ids.push(req.id);
  }
  return ids;
}

/** The newest thing a person would recognize in this conversation, or null when it has none. */
export function latestPreview(projection: ThreadProjection | null | undefined, nameFor: NameFor = () => null, threadId: string | null = null, localEnvironmentId: string | null = null, seen: { unsure?: boolean } = {}): Preview | null {
  const rows = projection?.visibleTurnItems ?? projection?.turnItems ?? [];
  const items = (rows.map((row) => row?.item ?? row).filter(Boolean) as TurnItem[]).sort((a, b) => b.ordinal - a.ordinal);
  const runs = (projection?.runs ?? []).filter((run) => typeof run?.id === "string" && run.id)
    .sort((a, b) => String(a.requestedAt ?? "").localeCompare(String(b.requestedAt ?? "")));
  const routine = routineForRun(projection, runs.at(-1));
  const routineOrigin = routineForRun(projection, runs[0]);
  // Every conversation's delegations to other machines, not only a routine's: Work watches a conversation
  // only while this says it holds one, instead of streaming every Bot to find out.
  const remoteAgents = projection?.subagents?.filter((agent) => agent?.remoteChild) ?? [];
  const active = remoteAgents.some((agent) => !agent.remoteChild?.stoppedThere &&
    typeof agent.status === "string" && ["pending", "preparing", "queued", "starting", "running", "waiting"].includes(agent.status));
  const latestFinish = remoteAgents.flatMap((agent) => {
    if (typeof agent.status !== "string" || !["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(agent.status)) return [];
    const at = agent.completedAt ?? agent.updatedAt;
    return at && Number.isFinite(Date.parse(at)) ? [at] : [];
  }).sort().at(-1);
  const remoteWork: Preview["remoteWork"] = active ? { kind: "active" } : latestFinish ? { kind: "done", at: latestFinish } : undefined;
  const card = pendingCard(items, threadId);
  const hasRuntimeRequests = Array.isArray(projection?.runtimeRequests);
  const pendingRequestIds = hasRuntimeRequests ? pendingProjectionRequestIds(projection) : undefined;
  // The thread's own machine, by every name a send can give it: none, "local", or its environment id.
  const machine = projection?.environmentId || "local";
  const ownMachine = new Set(["", "local", machine, ...(machine === "local" || machine === localEnvironmentId ? [localEnvironmentId ?? ""] : [])]);
  const withRoutine = (preview: Preview): Preview => ({
    ...preview,
    ...(routine ? { routine } : {}),
    ...(routineOrigin ? { routineOrigin } : {}),
    ...(remoteWork ? { remoteWork } : {}),
    ...(card ? { pendingCard: card } : {}),
    ...(pendingRequestIds !== undefined ? { pendingRequestIds } : {}),
  });
  for (const item of items) {
    const at = item.completedAt ?? item.startedAt ?? item.updatedAt ?? null;
    if (item.type === "user_message" || item.type === "assistant_message") {
      const role = item.type === "user_message" ? "user" : "assistant";
      const text = previewText(item.text);
      if (text) return withRoutine({ kind: "text", role, text, at, ...(role === "assistant" && typeof item.text === "string" && isSilentRoutinePass(item.text) ? { pass: true as const } : {}) });
      if (item.attachments?.length) return withRoutine({ kind: "attachment", role, text: "Attachment", at });
    } else if (item.type === "user_input_request") {
      const text = previewText(parsed(item.questions)?.[0]?.question);
      if (text) return withRoutine({ kind: "question", role: "assistant", text, at });
    } else if (item.type === "dynamic_tool" && item.status === "completed" && toolName(item) === "t3_thread_send") {
      const input = parsed(item.input);
      // A send to this same thread on its machine is no message to another Bot (#555): the message it
      // posted here is the preview instead.
      const own = item.threadId ?? threadId;
      const named = typeof input.environmentId === "string" ? input.environmentId.trim() : "";
      if (own && input.threadId === own && ownMachine.has(named)) continue;
      // Before this gateway has named itself, a send to this same thread id that names a machine may be to
      // itself: never guess "another thread" (a push could carry it). The next item stands in until it knows.
      if (own && input.threadId === own && machine === "local" && !localEnvironmentId) {
        seen.unsure = true;
        continue;
      }
      const text = previewText(input.message);
      // Named only by the Bot on the machine the send went to: a bare id may be another machine's thread.
      const target = typeof input.environmentId === "string" && !ownMachine.has(input.environmentId.trim()) ? input.environmentId.trim() : machine;
      // A machine named by id may be this gateway, which hasn't named itself yet: the name can change, so retry.
      if (target !== machine && machine === "local" && !localEnvironmentId) seen.unsure = true;
      const name = typeof input.threadId === "string" ? nameFor(input.threadId, target === localEnvironmentId ? "local" : target) : null;
      if (text) return withRoutine({ kind: "sent", role: "assistant", text: `Messaged ${name ?? "another thread"}: ${text}`, at });
    }
  }
  if (card || pendingRequestIds !== undefined) {
    return withRoutine({ kind: "text", role: "assistant", text: "", at: null });
  }
  return null;
}

/** Previews are recomputed only for threads whose `updatedAt` stamp moved. */
export function createThreadPreviews({ projection, nameFor, localEnvironmentId = async () => null, concurrency = 4 }: { projection: (threadId: string) => Promise<ThreadProjection | null | undefined>; nameFor: () => Promise<NameFor>; localEnvironmentId?: () => Promise<string | null>; concurrency?: number }): (stamps: unknown) => Promise<Record<string, Preview>> {
  // Requests order different stamps. For the same stamp, a queued read may start much later.
  type Entry = { stamp: string; preview: Preview | null; request: number; readOrder: number; retry?: true };
  const cache = new Map<string, Entry>();
  let requests = 0, reads = 0;
  // This gateway's environment id never changes: a failed probe keeps the last one it confirmed (#555).
  let confirmedLocal: string | null = null;
  type Named = { threadId: string; name: string | null; lookup: Parameters<NameFor> };
  const load = async (threadId: string, stamp: string, request: number, names: () => Promise<NameFor | null>, named: Named[]): Promise<Entry> => {
    confirmedLocal = (await localEnvironmentId().catch(() => null)) ?? confirmedLocal;
    const seen: { unsure?: boolean } = {};
    const readOrder = ++reads;
    const read = await projection(threadId);
    const nameFor = await names();
    const preview = latestPreview(read, (...lookup) => {
      if (!nameFor) seen.unsure = true;
      const name = nameFor?.(...lookup) ?? null;
      named.push({ threadId, name, lookup });
      return name;
    }, threadId, confirmedLocal, seen);
    // Until the gateway has named itself, a send that names a machine may be to this one, and names that
    // couldn't be read leave a send unnamed: recompute those next time.
    const entry: Entry = { stamp, preview, request, readOrder, ...(seen.unsure ? { retry: true as const } : {}) };
    const cached = cache.get(threadId);
    if (!cached || (cached.stamp === stamp ? cached.readOrder < readOrder : cached.request < request)) {
      entry.request = Math.max(request, cached?.request ?? 0);
      cache.set(threadId, entry);
    }
    return entry;
  };
  return async (stamps: unknown) => {
    if (!stamps || typeof stamps !== "object" || Array.isArray(stamps)) throw Object.assign(new Error("stamps must be an object"), { status: 400 });
    const entries = Object.entries(stamps);
    if (entries.length > MAX_STAMPS || entries.some(([id, stamp]) => !THREAD_ID.test(id) || typeof stamp !== "string")) throw Object.assign(new Error("invalid stamps"), { status: 400 });
    const request = ++requests;
    // This request's own previews: another one may replace the cached ones before it answers.
    const found = new Map<string, Entry>();
    const stale = entries.filter(([id, stamp]) => {
      const entry = cache.get(id);
      if (!entry || entry.stamp !== stamp) return true;
      found.set(id, entry);
      if (entry.retry) return true;
      entry.request = request;
      return false;
    });
    // One read of the Bots' names for the whole request: a roster of many Bots read it again for each of them.
    // It is tried twice; without it the previews still arrive, with the sends unnamed.
    let reading: Promise<NameFor | null> | null = null;
    const names = () => reading ??= nameFor().catch(() => nameFor()).catch(() => null);
    const named: Named[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, stale.length) }, async () => {
      while (next < stale.length) {
        const [id, stamp] = stale[next++];
        // A failed thread keeps its earlier preview and is retried with the next request.
        await load(id, stamp, request, names, named).then((entry) => found.set(id, entry), () => {});
      }
    }));
    // A Bot renamed while the others were read: the sends that carry its old name are recomputed next time,
    // and so is every send when the names can't be checked.
    if (stale.length > 1 && named.length && await reading) {
      const latest = await nameFor().catch(() => null);
      for (const { threadId, name, lookup } of named) {
        const entry = found.get(threadId);
        if (entry && (!latest || (latest(...lookup) ?? null) !== name)) entry.retry = true;
      }
    }
    return Object.fromEntries(entries.flatMap(([id, stamp]) => {
      // For the same stamp the cached entry is at least as new as this request's own.
      const cached = cache.get(id);
      const preview = (cached?.stamp === stamp ? cached : found.get(id))?.preview;
      return preview ? [[id, preview]] : [];
    }));
  };
}

function checked(value: unknown, pattern: RegExp, label: string): string {
  if (typeof value !== "string" || !pattern.test(value)) throw Object.assign(new Error(`invalid ${label}`), { status: 400 });
  return value;
}

export function createThreadMeta({ file, now = () => new Date().toISOString() }: { file: string; now?: () => string }) {
  let state: Record<string, ThreadState> | null = null;
  let writes = Promise.resolve();
  const read = singleFlight(() => readState());
  const readState = async () => {
    if (state) return state;
    try { state = JSON.parse(await fs.readFile(file, "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; state = {}; }
    return state;
  };
  const save = () => {
    const text = JSON.stringify(state, null, 2) + "\n";
    writes = writes.catch(() => {}).then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file + ".tmp", text);
      await fs.rename(file + ".tmp", file);
    });
    return writes;
  };
  // Only called after read(), so `state` is loaded.
  const view = (threadId: string) => ({ reactions: state![threadId]?.reactions ?? {}, voiceCalls: (state![threadId]?.voiceCalls ?? []).filter((call) => Number.isFinite(call.seconds) && call.seconds >= 10) });
  const thread = (threadId: string) => (state![threadId] ??= { reactions: {}, voiceCalls: [] });
  return {
    async get(threadId: string) {
      await read();
      return view(checked(threadId, THREAD_ID, "thread"));
    },
    async toggleReaction({ threadId, itemId, emoji }: { threadId: string; itemId: string; emoji: string }) {
      checked(threadId, THREAD_ID, "thread"); checked(itemId, ITEM_ID, "message"); checked(emoji, EMOJI, "reaction");
      await read();
      const { reactions } = thread(threadId);
      const current = reactions[itemId] ?? [];
      const next = current.includes(emoji) ? current.filter((value) => value !== emoji) : [...current, emoji];
      if (next.length) reactions[itemId] = next; else delete reactions[itemId];
      await save();
      return view(threadId);
    },
    async addVoiceCall({ threadId, seconds }: { threadId: string; seconds: number }) {
      checked(threadId, THREAD_ID, "thread");
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > 86_400) throw Object.assign(new Error("invalid duration"), { status: 400 });
      await read();
      thread(threadId).voiceCalls.push({ at: now(), seconds: Math.round(seconds) });
      await save();
      return view(threadId);
    },
  };
}
