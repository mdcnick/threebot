import { answerQuestion, requestNotificationPermission, sendMessage, toast, useApp, type Attachment, type ThreadData } from "../store";
import { botMainThreadKey } from "./botThreads";
import { threadTarget, uuid } from "./t3";
import { parseReply, readReplyQuote, withReply, type ReplyQuote } from "./reply";
import { questionDraft } from "./questionDrafts";
import { metadata, readAttachments } from "./attachmentMetadata";
import { attachmentTransfers, release, type PendingAttachment } from "./pendingAttachments";
import { customQuestionAnswer, findRequest, requestQuestions, requestStatus } from "./runtimeRequests";
import type { Bot } from "./types";

type UnsentMessage = { id: string; text: string; attachments: Attachment[]; fresh?: boolean };
/** `fresh`: the next message starts a fresh session in this thread. */
type DraftSnapshot = { text: string; attachments: PendingAttachment[]; sending: boolean; failed: UnsentMessage[]; replyTo: ReplyQuote | null; fresh: boolean };

function readText(key: string) {
  try { return localStorage.getItem(key) ?? ""; }
  catch { return ""; }
}

function unsentMessage(value: unknown): UnsentMessage | null {
  if (!value || typeof value !== "object" || !("id" in value) || !("text" in value) || !("attachments" in value) || typeof value.id !== "string" || typeof value.text !== "string") return null;
  return { id: value.id, text: value.text, attachments: readAttachments(value.attachments), ...("fresh" in value && value.fresh === true ? { fresh: true } : {}) };
}

function readMetadata(key: string): Pick<DraftSnapshot, "attachments" | "failed" | "replyTo" | "fresh"> & { retryMessageId: string | null; interrupted: number } {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    if (value && typeof value === "object" && "attachments" in value && "failed" in value) {
      const attachments = readAttachments(value.attachments).map((attachment): PendingAttachment => ({ state: "ready", attachment }));
      const failed = Array.isArray(value.failed) ? value.failed.flatMap((item: unknown) => { const parsed = unsentMessage(item); return parsed ? [parsed] : []; }) : [];
      const inFlight = "inFlight" in value ? unsentMessage(value.inFlight) : null;
      // A reload cannot establish delivery. Retain the payload without resending.
      if (inFlight && !failed.some((item) => item.id === inFlight.id)) failed.push(inFlight);
      const retryMessageId = "retryMessageId" in value && typeof value.retryMessageId === "string" ? value.retryMessageId : null;
      const replyTo = "replyTo" in value ? readReplyQuote(value.replyTo) : null;
      const interrupted = "pendingCount" in value && typeof value.pendingCount === "number" && Number.isSafeInteger(value.pendingCount) && value.pendingCount > 0 ? value.pendingCount : 0;
      return { attachments, failed, retryMessageId, replyTo, interrupted, fresh: "fresh" in value && value.fresh === true };
    }
  } catch { /* Storage may be unavailable or contain an older/invalid value. */ }
  return { attachments: [], failed: [], retryMessageId: null, replyTo: null, interrupted: 0, fresh: false };
}

/** One owner per conversation, independent of whichever Composer is mounted. */
class ChatDraft {
  private snapshot: DraftSnapshot;
  private revision = 0;
  private listeners = new Set<() => void>();
  private inFlight: UnsentMessage | null = null;
  private retryMessageId: string | null;
  private interrupted: number;

  private transfers: ReturnType<typeof attachmentTransfers>;

  constructor(private slug: string, private threadId: string | null, private textKey: string, private metadataKey: string) {
    const { retryMessageId, interrupted, ...saved } = readMetadata(metadataKey);
    this.interrupted = interrupted;
    this.retryMessageId = retryMessageId;
    this.snapshot = { text: readText(textKey), ...saved, sending: false };
    this.transfers = attachmentTransfers(() => this.snapshot.attachments, (attachments, reason) => {
      if (reason === "edit") this.retryMessageId = null;
      this.update({ attachments }, reason === "edit", reason !== "progress");
    }, threadId ? threadTarget(threadId).environmentId : undefined);
  }

  getSnapshot = () => this.snapshot;
  matchesThread(threadId: string) {
    return this.threadId === threadId;
  }
  hasContent() {
    const { text, attachments, failed, sending, replyTo } = this.snapshot;
    return Boolean(text.trim() || attachments.length || failed.length || sending || this.inFlight || replyTo);
  }
  takeInterruptedUploads() {
    const count = this.interrupted;
    if (count) {
      this.interrupted = 0;
      this.persist();
    }
    return count;
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(patch: Partial<DraftSnapshot>, edited = false, persist = true) {
    if (edited) this.revision++;
    this.snapshot = { ...this.snapshot, ...patch };
    if (persist) this.persist();
    this.listeners.forEach((listener) => listener());
  }

  // Release blob URLs only after confirming that storage still has the same draft.
  // Never evict a pending transfer, receipt, failed send or storage-only copy from another tab.
  releaseIfSaved() {
    const { text, sending, replyTo, fresh, attachments, failed } = this.snapshot;
    if (this.listeners.size || sending || this.inFlight || this.retryMessageId || failed.length || this.interrupted
      || fresh || replyTo || attachments.some(item => item.state !== "ready")) return false;
    try {
      if ((localStorage.getItem(this.textKey) ?? "") !== text) return false;
      const saved = readMetadata(this.metadataKey);
      if (saved.failed.length || saved.interrupted || saved.fresh || saved.replyTo || saved.retryMessageId
        || JSON.stringify(saved.attachments.map(item => metadata(item.attachment))) !==
          JSON.stringify(attachments.map(item => metadata(item.attachment)))) return false;
    } catch { return false; }
    this.transfers.dispose();
    return true;
  }

  private persist() {
    try {
      // Keep the original text keys, including their exact whitespace.
      localStorage.setItem(this.textKey, this.snapshot.text);
      localStorage.setItem(this.metadataKey, JSON.stringify({
        pendingCount: this.interrupted + this.snapshot.attachments.filter(item => item.state !== "ready").length,
        attachments: this.snapshot.attachments.filter((item) => item.state === "ready").map((item) => metadata(item.attachment)),
        failed: this.snapshot.failed.map((item) => ({ ...item, attachments: item.attachments.map(metadata) })),
        inFlight: this.inFlight ? { ...this.inFlight, attachments: this.inFlight.attachments.map(metadata) } : null,
        retryMessageId: this.retryMessageId,
        replyTo: this.snapshot.replyTo,
        fresh: this.snapshot.fresh,
      }));
    } catch { /* Quota/private-mode failures must not destroy the in-memory draft. */ }
  }

  setText = (text: string) => { this.retryMessageId = null; this.update({ text }, true); };

  setReply = (replyTo: ReplyQuote | null) => { this.retryMessageId = null; this.update({ replyTo }, true); };

  setFresh = (fresh: boolean) => { this.retryMessageId = null; this.update({ fresh }, true); };

  removeAttachment = (id: string) => this.transfers.remove(id);
  replaceAttachment = (id: string, file: File) => this.transfers.replace(id, file);
  retryAttachment = (id: string) => this.transfers.retry(id);
  addFiles = (files: FileList | File[]) => this.transfers.addFiles(files);

  private pendingQuestionTarget(data: ThreadData | undefined) {
    const threadId = this.threadId;
    if (!threadId || !data || data.stale) return null;

    const items = Object.values(data.items);
    if (!items.some((item) => item.type === "user_input_request")) return null;
    const claimed = new Set(items.flatMap((item) =>
      typeof item.requestId === "string" && item.requestId && data.requests[item.requestId] ? [item.requestId] : [],
    ));
    const pending = items.flatMap((item) => {
      if (item.type !== "user_input_request") return [];
      const request = findRequest(data.requests, item.requestId, { item, claimed });
      return requestStatus(item, request) === "pending" ? [{ item, request }] : [];
    });
    if (pending.length !== 1) return null;

    const [{ item, request }] = pending;
    const requestId: unknown = item.requestId;
    const questions = requestQuestions(item.questions);
    if (questions.length !== 1 || typeof requestId !== "string" || !requestId) return null;
    const [question] = questions;
    if (!question.allowCustomAnswer) return null;
    const owner = questionDraft({ threadId, requestId, itemId: item.id }, questions);
    return { item, request, requestId, questions, question, owner };
  }

  pendingQuestion(data: ThreadData | undefined) {
    const pending = this.pendingQuestionTarget(data);
    return pending?.owner.editable ? pending : false;
  }

  pendingQuestionDraft(data: ThreadData | undefined) {
    return this.pendingQuestionTarget(data)?.owner ?? null;
  }

  private submitQuestion(text: string) {
    const threadId = this.threadId;
    if (!threadId) return false;
    const pending = this.pendingQuestion(useApp.getState().threadData[threadId]);
    if (!pending) return false;
    const { request, requestId, question, owner } = pending;
    const answer = customQuestionAnswer(question, text);
    if (answer === null) return false;

    const revision = this.revision;
    requestNotificationPermission();
    this.update({ sending: true });
    const answers = { [question.id]: answer };
    void owner.send(() => answerQuestion(threadId, request?.id ?? requestId, answers), { answers }).then((sent) => {
      const clear = sent && revision === this.revision;
      this.update(clear ? { text: "", sending: false } : { sending: false }, clear);
    });
    return true;
  }

  submit = ({ asMessage = false } = {}) => {
    const { text, attachments, sending, replyTo, fresh } = this.snapshot;
    if (sending || (!text.trim() && !attachments.length) || attachments.some((item) => item.state !== "ready")) return;
    if (!asMessage && !attachments.length && !replyTo && !fresh && !this.retryMessageId && this.submitQuestion(text)) return;
    const message: UnsentMessage = { id: this.retryMessageId ?? uuid(), text: withReply(text, replyTo), attachments: attachments.map((item) => item.attachment), ...(fresh ? { fresh: true } : {}) };
    this.retryMessageId = null;
    this.inFlight = message;
    // Sending is what makes "tell me when this finishes" a reasonable question.
    requestNotificationPermission();
    // Claim synchronously, before React renders or another click/Enter arrives.
    this.update({ text: "", attachments: [], sending: true, replyTo: null, fresh: false }, true);
    void this.deliver(message, this.revision);
  };

  retry = (id: string) => {
    if (this.snapshot.sending) return;
    const message = this.snapshot.failed.find((item) => item.id === id);
    if (!message) return;
    this.inFlight = message;
    this.update({ sending: true, failed: this.snapshot.failed.filter((item) => item.id !== id) });
    void this.deliver(message, null);
  };

  restore = (id: string) => {
    if (this.snapshot.text || this.snapshot.attachments.length || this.snapshot.sending) return;
    const message = this.snapshot.failed.find((item) => item.id === id);
    if (!message) return;
    this.retryMessageId = message.id;
    const { quote, text } = parseReply(message.text);
    this.update({ text, replyTo: quote, fresh: message.fresh === true, attachments: message.attachments.map((attachment) => ({ state: "ready", attachment })), failed: this.snapshot.failed.filter((item) => item.id !== id) }, true);
  };

  discard = (id: string) => {
    const message = this.snapshot.failed.find((item) => item.id === id);
    if (!message) return;
    this.update({ failed: this.snapshot.failed.filter((item) => item.id !== id) });
    message.attachments.forEach(release);
  };

  private async deliver(message: UnsentMessage, clearedRevision: number | null): Promise<void> {
    try {
      await sendMessage(this.slug, message.text.trim(), message.attachments, this.threadId, message.id, message.fresh === true, id => {
        message = { ...message, id };
        this.inFlight = message;
        this.update({});
      });
      this.inFlight = null;
      this.update({ sending: false });
      message.attachments.forEach(release);
    } catch (error) {
      this.inFlight = null;
      if (clearedRevision === this.revision) {
        this.retryMessageId = message.id;
        const { quote, text } = parseReply(message.text);
        this.update({ text, replyTo: quote, fresh: message.fresh === true, attachments: message.attachments.map((attachment) => ({ state: "ready", attachment })), sending: false }, true);
      } else {
        // A failure cannot write over newer edits. Keep the exact original as a
        // separate recoverable message with its own retry/edit/discard actions.
        this.update({ failed: [...this.snapshot.failed, message], sending: false });
      }
      toast(error instanceof Error ? error.message : "Not delivered");
    }
  }
}

const drafts = new Map<string, ChatDraft>();
const IDLE_DRAFT_LIMIT = 24;
export function chatDraft(bot: Pick<Bot, "slug" | "mainThreadId">, threadId: string | null) {
  const key = JSON.stringify([bot.slug, threadId]);
  let draft = drafts.get(key);
  if (!draft) {
    const textKey = `bot.draft.${threadId === bot.mainThreadId ? bot.slug : threadId}`;
    draft = new ChatDraft(bot.slug, threadId, textKey, `bot.draft.state.${key}`);
    if (drafts.size >= IDLE_DRAFT_LIMIT) {
      for (const [id, idle] of drafts) {
        if (idle.releaseIfSaved()) drafts.delete(id);
        if (drafts.size < IDLE_DRAFT_LIMIT) break;
      }
    }
  } else drafts.delete(key);
  drafts.set(key, draft);
  return draft;
}

/** A shortcut can seed a conversation, but should never replace an unfinished message. */
export function appendPrompt(bot: Bot, prompt: string, threadId = botMainThreadKey(bot)) {
  const draft = chatDraft(bot, threadId);
  draft.setText([draft.getSnapshot().text, prompt].filter(Boolean).join("\n\n"));
}

const DRAFT_STATE_PREFIX = "bot.draft.state.";

function persistedStateMatchesThread(storageKey: string, threadId: string): boolean {
  if (!storageKey.startsWith(DRAFT_STATE_PREFIX)) return false;
  try {
    const parsed: unknown = JSON.parse(storageKey.slice(DRAFT_STATE_PREFIX.length));
    return Array.isArray(parsed) && parsed.length === 2 && parsed[1] === threadId;
  } catch {
    return false;
  }
}

function hasPersistedMetadataDraft(metadataKey: string): boolean {
  const saved = readMetadata(metadataKey);
  return Boolean(saved.attachments.length || saved.failed.length || saved.interrupted > 0 || saved.replyTo);
}

/** Whether a thread currently has an unsent local composer draft (in memory or persisted text/attachments/state). */
export function hasLocalDraft(threadId: string): boolean {
  for (const draft of drafts.values()) {
    if (draft.matchesThread(threadId) && draft.hasContent()) return true;
  }
  try {
    if ((localStorage.getItem(`bot.draft.${threadId}`) ?? "").trim()) return true;
    if (typeof localStorage.length === "number" && typeof localStorage.key === "function") {
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (key && persistedStateMatchesThread(key, threadId) && hasPersistedMetadataDraft(key)) return true;
      }
    } else {
      const state = useApp.getState();
      for (const slug of new Set([...Object.keys(state.bots), ...Object.keys(state.historicalBots)])) {
        if (hasPersistedMetadataDraft(`${DRAFT_STATE_PREFIX}${JSON.stringify([slug, threadId])}`)) return true;
      }
    }
  } catch { /* Storage may be unavailable. */ }
  return false;
}
