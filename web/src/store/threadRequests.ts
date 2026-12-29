import { environmentPrefix, environmentT3, threadClient, threadTarget } from "../lib/t3";
import { t3AppLink } from "../lib/botThreads";
import { handoffOptions, linkAnswerPayload, linkFailureMessage, type HandoffOption, type LinkAnswer, type PeerLink } from "../lib/t3Cards";
import { machineSigns } from "./authSlice";
import { get } from "./context";
import { parsePeerLinks } from "./threadHelpers";

function liveOnly(threadId: string) {
  if (get().threadData[threadId]?.stale) throw new Error("This is a saved copy. Try again once the conversation has loaded.");
}

export async function respondRequest(threadId: string, requestId: string, decision: "accept" | "acceptForSession" | "acceptAlways" | "decline" | "cancel") {
  liveOnly(threadId);
  await threadClient(threadId).dispatch({ type: "runtime-request.respond", threadId: threadTarget(threadId).threadId, requestId, decision });
}

export async function answerQuestion(threadId: string, requestId: string, answers: Record<string, unknown>) {
  liveOnly(threadId);
  await threadClient(threadId).dispatch({ type: "runtime-request.respond", threadId: threadTarget(threadId).threadId, requestId, answers });
}

export async function dismissQuestion(threadId: string, requestId: string) {
  liveOnly(threadId);
  await threadClient(threadId).dispatch({ type: "thread.user-input.dismiss", threadId: threadTarget(threadId).threadId, requestId });
}

/** `secret` answers a card without fields; `values` (field name → value) answers one with fields. */
export async function answerSecret(threadId: string, turnItemId: string, answer: string | Record<string, string> | null) {
  liveOnly(threadId);
  await threadClient(threadId).call("secrets.answerRequest", {
    threadId: threadTarget(threadId).threadId,
    turnItemId,
    answer: answer === null ? { type: "decline" } : typeof answer === "string" ? { type: "save", secret: answer } : { type: "save", values: answer },
  });
}

// ---------- T3's link, move and feedback cards: each answered with T3 Code's own RPC ----------

/** The thread environment's links (`peerLinks.list`): machines a link card can answer with as they are. */
export async function threadPeerLinks(threadId: string): Promise<PeerLink[]> {
  const result = await threadClient(threadId).call<{ links?: unknown }>("peerLinks.list", {});
  return parsePeerLinks(result);
}

/** `peerLinks.answerRequest`. The pairing code never leaves this call: errors are reworded before they show. */
export async function answerLinkRequest(threadId: string, turnItemId: string, answer: LinkAnswer) {
  liveOnly(threadId);
  const payload = linkAnswerPayload(threadTarget(threadId).threadId, turnItemId, answer);
  if (!payload) throw new Error("Enter the machine's address and a pairing code from it.");
  try { await threadClient(threadId).call("peerLinks.answerRequest", payload); }
  catch (error) { throw new Error(linkFailureMessage(error)); }
}

/** `threadHandoff.options`: the linked machines that could take this thread, and why the others can't. */
export async function threadHandoffOptions(threadId: string): Promise<HandoffOption[]> {
  return handoffOptions(await threadClient(threadId).call("threadHandoff.options", { threadId: threadTarget(threadId).threadId }));
}

/** `threadHandoff.start` with the card's id accepts the agent's request and moves the thread. */
export async function acceptHandoffRequest(threadId: string, turnItemId: string, environmentId: string, projectId?: string | null) {
  liveOnly(threadId);
  await threadClient(threadId).call("threadHandoff.start", { threadId: threadTarget(threadId).threadId, environmentId, ...(projectId ? { projectId } : {}), turnItemId });
}

/** `threadHandoff.cancel` with the card's id declines the request. */
export async function declineHandoffRequest(threadId: string, turnItemId: string) {
  liveOnly(threadId);
  await threadClient(threadId).call("threadHandoff.cancel", { threadId: threadTarget(threadId).threadId, turnItemId });
}

/** `agentFeedback.answerRequest`: send exactly the shown report, or don't. */
export async function answerFeedbackRequest(threadId: string, turnItemId: string, answer: "send" | "decline", includeConversation = false) {
  liveOnly(threadId);
  await threadClient(threadId).call("agentFeedback.answerRequest", { threadId: threadTarget(threadId).threadId, turnItemId, answer, ...(answer === "send" && includeConversation ? { includeConversation: true } : {}) });
}

/** Where "Open in T3 Code" goes for a thread: T3's own page for it, through the gateway's thread link. */
export function t3ThreadHref(threadId: string): string | null {
  const target = threadTarget(threadId);
  const environmentId = target.environmentId ?? get().machines?.find((machine) => machine.local)?.environmentId;
  // T3's own app link, as the Bot's thread list uses: the gateway's thread link only knows linked machines.
  return environmentId ? t3AppLink(environmentId, target.threadId, typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)").matches) : null;
}

/** Signs a file's address on its own machine. One that can't sign is never asked, and an address that comes after it stopped is dropped; a view asks again once it can. */
export async function assetUrl(resource: Record<string, unknown>, environmentId?: string) {
  const target = typeof resource.threadId === "string" ? threadTarget(resource.threadId) : null;
  if (environmentId && target?.environmentId && environmentId !== target.environmentId) throw new Error("The file belongs to a different machine");
  const scope = environmentId ?? target?.environmentId;
  const checkSigns = () => { if (!machineSigns(scope)) throw new Error("This machine isn't paired directly, so it can't sign files"); };
  checkSigns();
  const { relativeUrl } = await environmentT3(scope).call("assets.createUrl", { resource: target ? { ...resource, threadId: target.threadId } : resource });
  checkSigns();
  return `${environmentPrefix(scope)}${relativeUrl}`;
}

export async function listFiles(cwd: string, directoryPath?: string, environmentId?: string): Promise<{ entries: { path: string; kind: string }[]; truncated: boolean } | null> {
  return environmentT3(environmentId).call("projects.listEntries", directoryPath ? { cwd, directoryPath } : { cwd }).catch(() => null);
}

export async function readFile(cwd: string, relativePath: string, environmentId?: string): Promise<string | null> {
  const r = await environmentT3(environmentId).call("projects.readFile", { cwd, relativePath, allowMissing: true }).catch(() => null);
  return r?.contents ?? null;
}
