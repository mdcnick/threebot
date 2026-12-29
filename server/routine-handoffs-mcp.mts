// Routine Bot handoffs as tools on the Bots' own MCP server ("bot"): routine_handoff_send,
// routine_handoff_list and routine_handoff_reply. Like open_tasks_* and memory_search, they need a
// Bot's own scoped MCP credentials, and the caller is always the Bot that owns `threadId`
// (`context.botFor`), never a caller-supplied sender: one Bot can't send as another, read handoffs it
// isn't part of, or answer a handoff that wasn't sent to it.
//
// The ledger is this gateway's, so both Bots must be hosted here: a Bot on another machine talks to
// its own machine's gateway (a separate ledger), where the answer would never find the handoff.
import {
  HANDOFF_LIMITS,
  HANDOFF_MODES,
  HANDOFF_ROLES,
  groupMatchesBots,
  listRoutineHandoffs,
  publicHandoff,
  replyRoutineHandoff,
  safeHandoffRoutineId,
  sendRoutineHandoff,
  type DeliveryOutcome,
  type DeliveryTarget,
  type HandoffBot,
  type HandoffGroup,
  type HandoffStore,
} from "./routine-handoffs.mts";
import { routineOwner, type RoutineRecord } from "./routine-alerts.mts";
import type { BotRef, McpAuth } from "./vault-mcp.mts";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
type ToolArgs = Record<string, unknown>;

/** The parts of a Bot the handoff tools use. */
export type HandoffBotRecord = {
  slug: string;
  name: string;
  mainThreadId?: string | null;
  environmentId?: string | null;
  activeEnvironmentId?: string | null;
  projectId?: string | null;
  adopted?: boolean;
  memoryTidyRoutineId?: string;
};

/** A routine as T3 lists it (only what ownership needs). */
export type HandoffRoutineTask = { id?: string; title?: unknown; projectId?: string | null; threadId?: string | null };

export type HandoffAudit = {
  botSlug: string;
  action: string;
  target: string | null;
  status: "ok" | "error";
  details: Record<string, unknown>;
};

/** At most this many handoffs, and about this many bytes, in one routine_handoff_list page. */
export const HANDOFF_LIST_LIMITS = { defaultLimit: 20, maxLimit: 100, maxBytes: 48 * 1024 } as const;

const threadIdProp = { type: "string", description: "Your main T3 thread id (in your instructions)." };
const routineIdProp = { type: "string", description: "This run's routine id, from T3's list_scheduled_tasks. It must be one of your own routines." };
const keyProp = { type: "string", description: "A stable id for the item, the same every run (e.g. \"invoice-1042\" or \"pr/418\"). Letters, digits and . _ : / # @ + -." };
const SAME_GATEWAY = "Both Bots must run on this machine (the same Threebot gateway); for a Bot on another machine, use t3_thread_send.";

/** The handoff tools, listed beside Routine Progress and Open Tasks on the same server. */
export const ROUTINE_HANDOFF_TOOLS = [
  {
    name: "routine_handoff_send",
    title: "Send a routine handoff to another Bot",
    description:
      "From one of your routines, ask or update another Bot about one item, without waking it twice for the same evidence. "
      + "mode \"wake_if_changed\" (default) delivers message to that Bot's main thread only when evidenceRev differs from the last one it was woken for (per routine, key and Bot); otherwise it returns the last request and answer. "
      + "\"record_only\" logs an update that Bot can read with routine_handoff_list; it never counts as a wake. "
      + "\"force_wake\" always delivers: only for an explicit request from the user, due monitoring, or verifying an uncertain write. "
      + "Retry an unconfirmed delivery by sending again with the same evidence (no duplicate). "
      + `${SAME_GATEWAY} Never put passwords, keys or tokens in it. For anything outside a routine, use t3_thread_send.`,
    inputSchema: {
      type: "object",
      properties: {
        threadId: threadIdProp,
        routineId: routineIdProp,
        toBot: { type: "string", description: "The other Bot's slug (its folder name) or exact name." },
        key: keyProp,
        evidenceRev: { type: "string", description: "Changes only when the evidence behind this request changes: a content hash, updatedAt time, version or last event id. The same evidence must give the same value every run." },
        message: { type: "string", description: `The request or update, at most ${HANDOFF_LIMITS.message} characters. Write it so it stands on its own.` },
        changeSummary: { type: "string", description: `What changed since the last handoff for this item, in one line (at most ${HANDOFF_LIMITS.changeSummary} characters).` },
        mode: { type: "string", enum: [...HANDOFF_MODES], description: "Defaults to wake_if_changed." },
        routineTitle: { type: "string", description: "The routine's name, used only if T3 doesn't give one." },
      },
      required: ["threadId", "routineId", "toBot", "key", "evidenceRev", "message"],
    },
  },
  {
    name: "routine_handoff_list",
    title: "List routine handoffs",
    description:
      "Routine handoffs you sent or received, newest first: the last request, its requestId and answer, the evidence it woke for, record-only updates, and counts. "
      + "As a sender, check it before asking again; as a recipient, it shows record-only updates that didn't wake you. Paged: pass nextCursor back as cursor for more.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: threadIdProp,
        role: { type: "string", enum: [...HANDOFF_ROLES], description: "sender (sent by you), recipient (sent to you) or all (default)." },
        routineId: { type: "string", description: "Only this routine's handoffs." },
        key: { type: "string", description: "Only handoffs about this item key." },
        limit: { type: "number", description: `At most this many (1–${HANDOFF_LIST_LIMITS.maxLimit}, default ${HANDOFF_LIST_LIMITS.defaultLimit}).` },
        cursor: { type: "string", description: "nextCursor from the previous page." },
        includeEvents: { type: "boolean", description: "Also return each handoff's recent events. Defaults to false." },
      },
      required: ["threadId"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "routine_handoff_reply",
    title: "Record your answer to a routine handoff",
    description:
      "Record your concise answer to a routine handoff that woke you, for the sender's later runs. "
      + "Pass the handoffId and requestId from the handoff message, or fromBot with routineId and key. "
      + "Only the Bot a handoff was sent to can answer it; record-only updates need no answer. It doesn't message the sender.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: threadIdProp,
        handoffId: { type: "string", description: "The handoff id from the message (h_…)." },
        requestId: { type: "string", description: "The request id from the message (r_…). Defaults to the latest request that woke you." },
        fromBot: { type: "string", description: "The sending Bot's slug or name, when no handoffId is at hand." },
        routineId: { type: "string", description: "With fromBot: the sender's routine id." },
        key: { type: "string", description: "With fromBot: the item key." },
        answer: { type: "string", description: `Your answer in a line or two, at most ${HANDOFF_LIMITS.answer} characters.` },
        evidenceRev: { type: "string", description: "Optional check: the evidence revision the request was about." },
      },
      required: ["threadId", "answer"],
    },
  },
];

const toolJson = (value: unknown, isError = false): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}) });
const toolError = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** A Bot by slug, or by its exact name (case-insensitive) when that name is unique. */
export function findHandoffBot<T extends HandoffBotRecord>(bots: readonly T[], ref: string): T | null {
  const wanted = ref.trim();
  if (!wanted) return null;
  const bySlug = bots.find((bot) => bot.slug === wanted.toLowerCase());
  if (bySlug) return bySlug;
  const byName = bots.filter((bot) => bot.name.trim().toLowerCase() === wanted.toLowerCase());
  return byName.length === 1 ? byName[0]! : null;
}

export type RoutineCheck =
  | { state: "owned"; title: string | null }
  | { state: "missing" }
  | { state: "ambiguous" }
  | { state: "foreign" };

/** Whether `routineId` is one of `sender`'s routines, with the same ownership rules Routines uses. */
export function checkRoutineOwnership<B extends HandoffBotRecord>(
  routineId: string,
  sender: B,
  tasks: readonly HandoffRoutineTask[],
  bots: B[],
  records: Record<string, RoutineRecord>,
): RoutineCheck {
  const task = tasks.find((entry) => entry?.id === routineId);
  if (!task) return { state: "missing" };
  const owner = routineOwner(task, bots, records[routineId] ?? null);
  if (owner === "ambiguous") return { state: "ambiguous" };
  if (!owner || owner.slug !== sender.slug) return { state: "foreign" };
  return { state: "owned", title: typeof task.title === "string" ? task.title : null };
}

/** A group as a Bot reads it: names next to slugs, the timeline only when asked. */
function view(group: HandoffGroup, names: Map<string, string>, includeEvents = true) {
  const { events, ...rest } = publicHandoff(group);
  return {
    ...rest,
    originBotName: names.get(group.originBotSlug) ?? group.originBotSlug,
    recipientBotName: names.get(group.recipientBotSlug) ?? group.recipientBotSlug,
    ...(includeEvents ? { events } : {}),
  };
}

function listPaging(limitArg: unknown, cursorArg: unknown): { limit: number; offset: number } {
  let limit: number = HANDOFF_LIST_LIMITS.defaultLimit;
  if (limitArg !== undefined && limitArg !== null) {
    if (typeof limitArg !== "number" || !Number.isFinite(limitArg)) throw new Error("limit must be a number.");
    limit = Math.min(HANDOFF_LIST_LIMITS.maxLimit, Math.max(1, Math.floor(limitArg)));
  }
  let offset = 0;
  if (cursorArg !== undefined && cursorArg !== null && cursorArg !== "") {
    if (typeof cursorArg !== "string" || !/^o\d{1,6}$/u.test(cursorArg)) throw new Error("Invalid cursor: pass nextCursor from the previous page.");
    offset = Number(cursorArg.slice(1));
  }
  return { limit, offset };
}

export function createRoutineHandoffTools({
  store,
  listBots,
  instanceOf,
  hostedHere,
  listRoutines,
  routineRecords = async () => ({}),
  knownSecret,
  deliver,
  audit = () => {},
  log = (_line: string) => {},
}: {
  store: HandoffStore;
  listBots: () => Promise<HandoffBotRecord[]>;
  /** The Bot's lifecycle id (rotated when a slug is deleted or reused). */
  instanceOf?: (slug: string) => string | undefined;
  /** Whether a Bot runs on this gateway's machine (only those share this ledger). */
  hostedHere: (bot: HandoffBotRecord) => Promise<boolean>;
  /** This machine's routines, as T3 lists them; throws when T3 can't be asked. */
  listRoutines: () => Promise<HandoffRoutineTask[]>;
  /** Routine links set in Routines (they settle ambiguous ownership). */
  routineRecords?: () => Promise<Record<string, RoutineRecord>>;
  /** Whether text contains a secret the gateway knows (a saved Vault secret or token). */
  knownSecret?: (text: string) => boolean;
  /** Post `text` to `target` with T3 command id `commandId`; never throws for a refusal. */
  deliver: (input: { sender: HandoffBotRecord; recipient: HandoffBotRecord; target: DeliveryTarget; text: string; commandId: string }) => Promise<DeliveryOutcome>;
  audit?: (entry: HandoffAudit) => void;
  log?: (line: string) => void;
}) {
  const identity = (bot: HandoffBotRecord): HandoffBot => {
    const instance = instanceOf?.(bot.slug);
    return { slug: bot.slug, name: bot.name, ...(instance ? { instance } : {}) };
  };

  return async function callRoutineHandoffTool(
    name: string,
    args: ToolArgs = {},
    context: { botFor?: (threadId: unknown) => Promise<BotRef>; auth?: McpAuth } = {},
  ): Promise<ToolResult> {
    try {
      if (!ROUTINE_HANDOFF_TOOLS.some((tool) => tool.name === name)) return toolError(`Unknown tool ${name}`);
      if (!context.botFor) return toolError("Routine handoffs need a Bot's threadId.");
      // Mirror memory_search and open_tasks: refuse the legacy shared bearer and unscoped tokens.
      if (!context.auth || context.auth.legacy || !context.auth.botSlug) {
        return toolError("routine_handoff tools require a Bot's own MCP credentials.");
      }
      const caller = await context.botFor(args.threadId);
      if (caller.slug !== context.auth.botSlug) {
        return toolError("That threadId belongs to another Bot. Use your own main thread id from AGENTS.md.");
      }
      const bots = await listBots();
      const me = bots.find((bot) => bot.slug === caller.slug);
      if (!me) return toolError("This Bot isn't registered with Threebot.");
      const bySlug = new Map(bots.map((bot) => [bot.slug, bot]));
      const names = new Map(bots.map((bot) => [bot.slug, bot.name]));
      const isLive = (group: HandoffGroup) => {
        const origin = bySlug.get(group.originBotSlug);
        const recipient = bySlug.get(group.recipientBotSlug);
        return groupMatchesBots(group, origin ? identity(origin) : null, recipient ? identity(recipient) : null);
      };
      const guard = { knownSecret };

      switch (name) {
        case "routine_handoff_send": {
          if (typeof args.toBot !== "string" || !args.toBot.trim()) return toolError("toBot is required: the other Bot's slug or name.");
          const recipient = findHandoffBot(bots, args.toBot);
          if (!recipient) return toolError(`No single Bot is called "${args.toBot.replace(/[\u0000-\u001f\u007f]/gu, " ").slice(0, 60)}". Use its slug (its folder name).`);
          if (recipient.slug === me.slug) return toolError("A Bot can't hand off to itself. Name another Bot in toBot.");
          if (!recipient.mainThreadId) return toolError(`${recipient.name} has no main conversation to deliver to yet.`);
          // The two Bots as they are now; rechecked after every wait below, so a Bot deleted or
          // replaced meanwhile (its slug reused) never gets a delivery meant for the old one.
          const origin = identity(me);
          const to = identity(recipient);
          // Where both are now: the wake goes to this conversation on this machine, or nowhere.
          const machineOf = (bot: HandoffBotRecord) => bot.activeEnvironmentId ?? bot.environmentId ?? "local";
          const environmentId = machineOf(recipient);
          const senderMachine = machineOf(me);
          const threadId = recipient.mainThreadId;
          // One ledger per gateway: a Bot on another machine would answer into a different one.
          if (!(await hostedHere(me))) return toolError(`Routine handoffs aren't available here: you run on another machine than this Threebot gateway. ${SAME_GATEWAY}`);
          if (!(await hostedHere(recipient))) return toolError(`${recipient.name} runs on another machine, so a routine handoff can't track its answer. ${SAME_GATEWAY}`);
          // Both run on this gateway, however each record names it ("local" or its environment id). Another
          // record can still hold this conversation (an adopted copy, a reused folder): never hand off to yourself (#555).
          if (threadId === me.mainThreadId || threadId === args.threadId) {
            return toolError("That Bot's main conversation is this one: a Bot can't hand off to itself. Name another Bot in toBot.");
          }
          const routineId = safeHandoffRoutineId(args.routineId);
          let tasks: HandoffRoutineTask[];
          try {
            tasks = await listRoutines();
          } catch {
            return toolError("T3 Code couldn't list routines right now, so this routine can't be checked. Nothing was sent; try again in this run or the next.");
          }
          const check = checkRoutineOwnership(routineId, me, tasks, bots, await routineRecords().catch(() => ({})));
          if (check.state === "missing") return toolError(`No routine with id ${routineId} on this machine. Pass your routine's id from list_scheduled_tasks.`);
          if (check.state === "ambiguous") return toolError("This routine could belong to more than one Bot. Ask the user to link it to you in your Details → Routines, then send again.");
          if (check.state === "foreign") return toolError("That routine isn't yours. Send handoffs only from your own routines.");
          const result = await sendRoutineHandoff(
            store,
            { origin, recipient: to, target: { threadId, environmentId } },
            {
              routineId,
              routineTitle: check.title ?? args.routineTitle,
              routineEnvironmentId: me.activeEnvironmentId ?? me.environmentId ?? "local",
              key: args.key,
              evidenceRev: args.evidenceRev,
              message: args.message,
              changeSummary: args.changeSummary,
              mode: args.mode,
            },
            (text, commandId) => deliver({ sender: me, recipient, target: { threadId, environmentId }, text, commandId }),
            {
              ...guard,
              // Either Bot deleted or replaced while T3 was being asked: never deliver for the old one.
              stillCurrent: () => instanceOf?.(me.slug) === origin.instance && instanceOf?.(recipient.slug) === to.instance,
              // A Bot moved (or failed over) keeps its incarnation: re-read where both are now, so a wake
              // never goes to a conversation or machine the recipient has left.
              stillDeliverable: async () => {
                const now = await listBots();
                const sender = now.find((bot) => bot.slug === me.slug);
                const target = now.find((bot) => bot.slug === recipient.slug);
                if (!sender || !target) return false;
                if (machineOf(sender) !== senderMachine || machineOf(target) !== environmentId || target.mainThreadId !== threadId) return false;
                return (await hostedHere(sender)) && (await hostedHere(target));
              },
            },
          );
          const details = {
            handoffId: result.handoff.id,
            routineId: result.handoff.routineId,
            key: result.handoff.key,
            evidenceRev: result.handoff.events.at(-1)?.evidenceRev ?? null,
            mode: args.mode ?? "wake_if_changed",
            // An unconfirmed wake's request id stays in the delivered message only (see publicHandoff).
            ...(result.action === "woke" ? { requestId: result.requestId } : {}),
          };
          // Activity stays bounded: unchanged skips aren't audited (the handoff counts them), a repeated
          // record-only update is audited once, and an unconfirmed retry only on its first attempt.
          const repeated = result.action === "recorded" && "repeated" in result && result.repeated === true;
          const retriedFailure = result.action === "not_delivered" && result.reason === "unconfirmed" && (result.handoff.pendingDelivery?.attempts ?? 1) > 1;
          if (result.action !== "skipped_unchanged" && !repeated && !retriedFailure) {
            audit({ botSlug: me.slug, action: `routine.handoff.${result.action}`, target: `→ ${recipient.slug}`, status: result.action === "not_delivered" ? "error" : "ok", details });
            // The recipient's own Activity shows what arrived, including updates that didn't wake it.
            if (result.action === "woke" || result.action === "recorded") {
              audit({ botSlug: recipient.slug, action: `routine.handoff.${result.action === "woke" ? "received" : "recorded"}`, target: `← ${me.slug}`, status: "ok", details });
            }
          }
          // Never log the message, key or evidence into the gateway log.
          log(`routine-handoffs: ${me.slug} → ${recipient.slug}: ${result.action}`);
          const handoff = view(result.handoff, names, false);
          switch (result.action) {
            case "woke":
              return toolJson({ action: "woke", woke: true, requestId: result.requestId, retried: result.retried, priorContextIncluded: result.priorContextIncluded, handoff });
            case "recorded":
              return toolJson({ action: "recorded", woke: false, note: `Recorded without waking ${recipient.name}. A later wake_if_changed with this evidence will still wake it.`, handoff });
            case "skipped_unchanged":
              return toolJson({
                action: "skipped_unchanged",
                woke: false,
                note: `${recipient.name} was already woken for this evidence (${result.handoff.lastWokeRev}); it wasn't woken again.`,
                lastAsked: result.lastAsked,
                lastAskedAt: result.lastAskedAt,
                answered: Boolean(result.handoff.latestRequestId && result.handoff.answeredRequestId === result.handoff.latestRequestId),
                lastAnswer: result.lastAnswer,
                lastAnsweredAt: result.lastAnsweredAt,
                handoff,
              });
            case "not_delivered":
              return toolJson({
                action: "not_delivered",
                woke: false,
                reason: result.reason,
                error: result.reason === "refused"
                  ? `${recipient.name}'s conversation refused the message (it may be archived or deleted). It wasn't delivered; this evidence still counts as not yet sent.`
                  : `Delivery to ${recipient.name} wasn't confirmed. Send again with the same evidenceRev to retry: it reuses the same message id, so ${recipient.name} can't get it twice.`,
                handoff,
              }, true);
          }
          return toolError("Unexpected handoff result.");
        }
        case "routine_handoff_list": {
          if (args.includeEvents !== undefined && typeof args.includeEvents !== "boolean") return toolError("includeEvents must be a boolean.");
          const { limit, offset } = listPaging(args.limit, args.cursor);
          const groups = await listRoutineHandoffs(store, me.slug, { role: args.role, routineId: args.routineId, key: args.key }, isLive);
          const page: ReturnType<typeof view>[] = [];
          let bytes = 0;
          let index = offset;
          for (; index < groups.length && page.length < limit; index++) {
            const item = view(groups[index]!, names, args.includeEvents === true);
            const size = Buffer.byteLength(JSON.stringify(item), "utf8");
            // Always at least one per page, so a cursor always moves.
            if (page.length > 0 && bytes + size > HANDOFF_LIST_LIMITS.maxBytes) break;
            page.push(item);
            bytes += size;
          }
          return toolJson({ handoffs: page, total: groups.length, ...(index < groups.length ? { nextCursor: `o${index}` } : {}) });
        }
        case "routine_handoff_reply": {
          const answered = await replyRoutineHandoff(
            store,
            identity(me),
            { handoffId: args.handoffId, fromBot: args.fromBot, routineId: args.routineId, key: args.key, requestId: args.requestId, answer: args.answer, evidenceRev: args.evidenceRev },
            (ref) => {
              const sender = findHandoffBot(bots, ref);
              return sender ? identity(sender) : null;
            },
            isLive,
            guard,
          );
          const last = answered.events.at(-1);
          const details = { handoffId: answered.id, routineId: answered.routineId, key: answered.key, requestId: last?.requestId ?? null, evidenceRev: last?.evidenceRev ?? null };
          audit({ botSlug: me.slug, action: "routine.handoff.answered", target: `→ ${answered.originBotSlug}`, status: "ok", details });
          audit({ botSlug: answered.originBotSlug, action: "routine.handoff.answer", target: `← ${me.slug}`, status: "ok", details });
          log(`routine-handoffs: ${me.slug} answered a handoff from ${answered.originBotSlug}`);
          return toolJson({
            answered: true,
            requestId: last?.requestId ?? null,
            latest: last?.requestId === answered.latestRequestId,
            handoff: view(answered, names, false),
          });
        }
      }
      return toolError(`Unknown tool ${name}`);
    } catch (error) {
      return toolError(String((error as { message?: unknown } | null | undefined)?.message ?? error));
    }
  };
}
