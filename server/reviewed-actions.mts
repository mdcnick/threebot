import { randomUUID } from "node:crypto";
import { canEditAction, canRetryAction, draftRecipient, parseDraft, sameConversation, type BotRecipient, type Conversation, type DraftContent, type PendingDraft, type ReviewedAction } from "../shared/reviewed-actions.mts";
import type { ThreebotDb } from "./db.mts";
import { externalDelivery, type Delivery, type ExternalDelivery } from "./draft-delivery.mts";
import type { EnvironmentPool } from "./environment-pool.mts";
import type { Bot } from "./main-bot.mts";
import { activeEnvironmentOf } from "./bot-placement.mts";

type Options = {
  db: ThreebotDb;
  listBots: () => Promise<Bot[]>;
  pool: Pick<EnvironmentPool, "keyOf" | "dispatch">;
  /** A draft as it was just saved: new, edited, claimed for sending or settled. */
  changed: (action: ReviewedAction) => void;
  external?: ExternalDelivery;
  now?: () => number;
};

const invalid = (status = 400) => Object.assign(new Error(
  status === 409 ? "This draft or its destination changed. Review it again." :
  status === 404 ? "This draft is no longer available." :
  status === 429 ? "Review or decline your pending drafts first." : "Check the recipient and message."
), { status });
const key = (source: Conversation) => JSON.stringify([source.environmentId, source.threadId]);
const decode = (row: { data?: unknown } | undefined): ReviewedAction => {
  if (typeof row?.data !== "string") throw invalid(404);
  return JSON.parse(row.data);
};
const pending = "('draft','failed','sending')";
// Pre-commit T3 dispatch refusals (matching T3's dispatchWasNotAccepted plus deleted/archived guards).
// Anything else — timeouts, dropped sockets, post-commit errors or missing receipts — stays "unknown"
// so a manual retry replays the same commandId without risking a duplicate message.
const T3_REFUSED = new Set([
  "EnvironmentAuthorizationError",
  "OrchestratorCommandRejectedError",
  "OrchestratorCommandPreviouslyRejectedError",
  "OrchestratorCommandIdConflictError",
  "ProjectionStoreThreadNotFoundError",
  "OrchestratorThreadMovedError",
  "OrchestratorSubagentThreadReadOnlyError",
  "OrchestratorThreadAboveModeLimitError",
  "OrchestratorRuntimeModeAboveCeilingError",
  "OrchestratorSteerBlockedByQuestionError",
  "ThreadManagementProviderInstanceDisabledError",
  "ThreadManagementWorktreeRestoreError",
]);

export function hasT3Receipt(value: unknown): boolean {
  const sequence = (value as { sequence?: unknown } | null | undefined)?.sequence;
  return typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence >= 0;
}

export function isT3Refusal(error: unknown, threadId: string): boolean {
  const seen = new Set<unknown>();
  const deleted = `Thread ${threadId} is deleted.`;
  const archived = `Thread ${threadId} is archived.`;
  const has = (value: unknown): boolean => {
    if (!value || typeof value !== "object" || seen.has(value)) return false;
    seen.add(value);
    const { name, _tag, cause } = value as { name?: unknown; _tag?: unknown; cause?: unknown };
    if ((typeof name === "string" && T3_REFUSED.has(name)) || (typeof _tag === "string" && T3_REFUSED.has(_tag))) return true;
    if ((name === "OrchestratorDispatchError" || _tag === "OrchestratorDispatchError") && (cause === deleted || cause === archived)) return true;
    return (cause !== undefined && has(cause)) || Object.values(value).some(has);
  };
  return has(error);
}

/** A draft is shared between devices, scoped to a profile and a single conversation.
 * Approval never accepts replacement text. A conditional update owns the send before any I/O. */
export function createReviewedActions({ db, listBots, pool, changed, external = externalDelivery(), now = Date.now }: Options) {
  const sql = db.raw;
  sql.exec(`
    CREATE TABLE IF NOT EXISTS reviewed_actions (
      id TEXT PRIMARY KEY, source TEXT NOT NULL, state TEXT NOT NULL,
      revision INTEGER NOT NULL, updated TEXT NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_action_source ON reviewed_actions(source, updated DESC);
  `);
  const select = sql.prepare("SELECT data FROM reviewed_actions WHERE id=? AND source=?");
  const save = sql.prepare("UPDATE reviewed_actions SET revision=?, state=?, updated=?, data=? WHERE id=? AND revision=?");
  const byThread = sql.prepare("SELECT data FROM reviewed_actions WHERE source=? ORDER BY updated, rowid");
  const waiting = sql.prepare(`SELECT data FROM reviewed_actions WHERE state IN ${pending} ORDER BY updated, rowid`);
  const stamp = () => new Date(now()).toISOString();

  async function recipient(bot: Bot): Promise<BotRecipient> {
    if (!bot.mainThreadId) throw invalid(409);
    return { slug: bot.slug, name: bot.name, threadId: bot.mainThreadId, environmentId: await pool.keyOf(activeEnvironmentOf(bot)) };
  }
  async function target(slug: string): Promise<BotRecipient> {
    const bot = (await listBots()).find(b => b.slug === slug && !b.hidden);
    if (!bot) throw invalid(409);
    return recipient(bot);
  }

  async function prepare(source: Conversation, input: unknown) {
    const content = parseDraft(input);
    if (!content) throw invalid();
    if (content.kind === "bot") {
      const current = await target(content.to.slug);
      if (sameConversation(source, current) || !sameConversation(current, content.to) || current.name !== content.to.name) throw invalid(409);
    }
    const sender = content.kind === "bot" ? "threebot" : external.senders[content.kind];
    return { content, sender };
  }

  function update(old: ReviewedAction, patch: Partial<ReviewedAction>): ReviewedAction {
    const next = { ...old, ...patch, revision: old.revision + 1, updatedAt: stamp() };
    if (!save.run(next.revision, next.state, next.updatedAt, JSON.stringify(next), old.id, old.revision).changes) throw invalid(409);
    changed(next);
    return next;
  }

  /** A killed gateway may have delivered the request. Never reopen it as an unsent draft. */
  function expire(action: ReviewedAction): ReviewedAction {
    if (action.state !== "sending" || now() - Date.parse(action.updatedAt) <= 120_000) return action;
    // Another device may settle the same row first: show what it wrote.
    try { return update(action, { state: "unknown" }); } catch { return decode(select.get(action.id, key(action.source))); }
  }

  function list(source: Conversation) {
    return { actions: byThread.all(key(source)).map(decode).map(expire), senders: external.senders };
  }

  /** Every Bot's own proposals that still wait on the owner, oldest first. A draft the owner saved is not one. */
  function proposals(): PendingDraft[] {
    return waiting.all().map(decode).filter(action => action.itemId === null).map(expire)
      .flatMap(({ id, source, state, content, createdAt }) =>
        state === "draft" || state === "failed" || state === "sending" ? [{ id, source, state, to: draftRecipient(content), createdAt }] : []);
  }

  async function create(source: Conversation, itemId: string | null, input: unknown) {
    const { content, sender } = await prepare(source, input);
    const at = stamp();
    const action: ReviewedAction = { id: randomUUID(), source, itemId, revision: 1, content, sender,
      state: "draft", createdAt: at, updatedAt: at };
    const scope = key(source);
    const saved = db.transaction(() => {
      const open = byThread.all(scope).map(decode).filter(row => canEditAction(row) || row.state === "sending");
      const existing = open.find(row => row.itemId === itemId && (itemId !== null || JSON.stringify(row.content) === JSON.stringify(content)));
      if (existing) {
        if (JSON.stringify(existing.content) !== JSON.stringify(content)) throw invalid(409);
        return existing;
      }
      if (open.length >= 12) throw invalid(429);
      sql.prepare("INSERT INTO reviewed_actions(id,source,state,revision,updated,data) VALUES(?,?,?,?,?,?)")
        .run(action.id, scope, action.state, action.revision, at, JSON.stringify(action));
      sql.prepare(`DELETE FROM reviewed_actions WHERE id IN (SELECT id FROM reviewed_actions
        WHERE source=? AND state NOT IN ${pending} ORDER BY updated DESC, rowid DESC LIMIT -1 OFFSET 50)`).run(scope);
      return action;
    });
    if (saved === action) changed(action);
    return saved;
  }

  async function sendBot(action: ReviewedAction, draft: Extract<DraftContent, { kind: "bot" }>): Promise<Delivery> {
    const { source } = action;
    const commandId = action.dispatchId ?? action.id;
    // T3's senderThreadId is local to the destination machine. A remote ID can collide with a local one.
    const sameHost = source.environmentId === draft.to.environmentId;
    try {
      const receipt = await pool.dispatch(draft.to.environmentId, {
        type: "message.dispatch", commandId, messageId: commandId, threadId: draft.to.threadId,
        ...(sameHost ? { senderThreadId: source.threadId } : {}),
        text: draft.text, attachments: [], createdBy: "user", creationSource: "web",
        dispatchMode: { type: "queue_after_active" }, deliveryIntent: "auto",
      });
      return hasT3Receipt(receipt) ? { state: "sent", receiptId: commandId } : { state: "unknown" };
    } catch (error) {
      return { state: isT3Refusal(error, draft.to.threadId) ? "failed" : "unknown" };
    }
  }

  async function decide(source: Conversation, id: string, revision: number, decision: string, content?: unknown) {
    const old = decode(select.get(id, key(source)));
    // T3 keeps a receipt per commandId, so retrying an unconfirmed handoff to the same thread can't deliver
    // a second copy. Email and SMS providers give no such guarantee: those stay final.
    const retry = decision === "send" && canRetryAction(old);
    if (!(canEditAction(old) || retry) || old.revision !== revision) throw invalid(409);
    switch (decision) {
      case "decline": return update(old, { state: "declined" });
      case "edit":
        // After a definite T3 refusal, T3 may hold a rejected receipt for the old commandId, so editing
        // rotates to a fresh commandId. Retrying an unconfirmed send never passes through edit.
        return update(old, {
          ...await prepare(source, content), state: "draft",
          ...(old.state === "failed" && old.content.kind === "bot" && { dispatchId: randomUUID() }),
        });
      case "send": break;
      default: throw invalid();
    }
    if ((old.state !== "draft" && !retry) || content !== undefined) throw invalid(409);
    const prepared = await prepare(source, old.content);
    if (prepared.sender !== old.sender) throw invalid(409);
    const claimed = update(old, { state: "sending" });
    let outcome: Delivery;
    try {
      outcome = claimed.content.kind === "bot" ? await sendBot(claimed, claimed.content) : await external.deliver(claimed);
    } catch {
      outcome = { state: "unknown" };
    }
    return update(claimed, outcome);
  }

  return { create, decide, list, proposals, target, recipient };
}

export type ReviewedActions = ReturnType<typeof createReviewedActions>;
