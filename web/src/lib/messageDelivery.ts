import type { Attachment } from "../store/context";
import type { ModelSelection } from "./types";
import { dispatchThread, T3RpcError, threadTarget, uuid } from "./t3";

export type OutgoingMessage = {
  id: string;
  threadId: string;
  text: string;
  attachments: Attachment[];
  fresh: boolean;
  /** Send on this model instead of the conversation's (T3 then keeps it): the backup when the model is out of usage. */
  modelSelection?: ModelSelection;
};

export type WorkAttachment = Omit<Attachment, "previewUrl" | "environmentId">;
type Mode = "queue_after_active" | "start_immediately";
type Receipt = { messageId: string; signature: string; mode: Mode };

export function checkDestination({ threadId, attachments }: OutgoingMessage) {
  const { environmentId } = threadTarget(threadId);
  if (attachments.some(attachment => attachment.environmentId !== environmentId)) {
    throw new Error("Upload attachments to the conversation's machine before sending");
  }
}

function command(threadId: string, id: string, text: string, attachments: WorkAttachment[], deliveryIntent: "steer" | "auto", mode: Mode) {
  return {
    type: "message.dispatch" as const, threadId, messageId: id, commandId: id,
    text, attachments: attachments.map(({ type, id, name, mimeType, sizeBytes }) => ({ type, id, name, mimeType, sizeBytes })),
    createdBy: "user" as const, creationSource: "web" as const, deliveryIntent, dispatchMode: { type: mode },
  };
}

export type MessageCommand = ReturnType<typeof command>;

function previouslyRejected(cause: unknown): boolean {
  if (Array.isArray(cause)) return cause.some(previouslyRejected);
  if (!cause || typeof cause !== "object" || !("_tag" in cause)) return false;
  return cause._tag === "OrchestratorCommandPreviouslyRejectedError" || (cause._tag === "Fail" && "error" in cause && previouslyRejected(cause.error));
}

/** The owner must record any new identity before the first byte can leave the tab.
 * A timeout always keeps the original identity. Only a definitive rejection can
 * trigger one replacement, and only for messages, never for a stop or rollback. */
export async function deliverCommand<T extends { type: string; threadId: string; commandId: string }>(
  request: T, replace?: (next: T) => void,
) {
  const dispatch = (value: T) => dispatchThread({ ...value }, { timeoutMs: 30_000 });
  try {
    await dispatch(request);
  } catch (error) {
    if (!replace || request.type !== "message.dispatch" || !(error instanceof T3RpcError) || !previouslyRejected(error.cause)) throw error;
    const id = uuid();
    const next = { ...request, commandId: id, messageId: id };
    replace(next);
    await dispatch(next);
  }
}

export function dispatchMessage(entry: OutgoingMessage, replace?: (id: string) => void) {
  checkDestination(entry);
  const request = command(entry.threadId, entry.id, entry.text, entry.attachments, "steer", "start_immediately");
  return deliverCommand({ ...request, ...(entry.fresh ? { freshContext: true } : {}), ...(entry.modelSelection ? { modelSelection: entry.modelSelection } : {}) },
    replace && (next => replace(next.commandId)));
}

// Queue and goal actions belong to this tab. The saved mode must survive an
// ambiguous response even if the run has since changed state.
const messageKey = (threadId: string) => `bot.workMessage.${threadId}`;
function workReceipt(threadId: string): Receipt | null {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(messageKey(threadId)) ?? "null");
    return saved && typeof saved.messageId === "string" && typeof saved.signature === "string"
      && (saved.mode === "queue_after_active" || saved.mode === "start_immediately") ? saved : null;
  } catch { return null; }
}

function saveReceipt(threadId: string, value: Receipt | null) {
  try {
    if (value) window.sessionStorage.setItem(messageKey(threadId), JSON.stringify(value));
    else window.sessionStorage.removeItem(messageKey(threadId));
  } catch { /* An in-memory command still owns its identity in private browsing. */ }
}

export function messageCommand(threadId: string, text: string, active: boolean, extra: { attachments?: WorkAttachment[] } = {}) {
  const signature = JSON.stringify({ text, extra });
  const saved = workReceipt(threadId);
  const receipt: Receipt = saved?.signature === signature ? saved : {
    signature, messageId: uuid(), mode: active ? "queue_after_active" : "start_immediately",
  };
  saveReceipt(threadId, receipt);
  return command(threadId, receipt.messageId, text, extra.attachments ?? [], "auto", receipt.mode);
}

/** A late receipt cannot erase a different action in the same conversation. */
export function settleWorkReceipt(previous: MessageCommand, replacement?: string) {
  const saved = workReceipt(previous.threadId);
  if (saved?.messageId === previous.messageId) saveReceipt(previous.threadId, replacement ? { ...saved, messageId: replacement } : null);
}
