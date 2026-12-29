import { draftTag, type PendingDraft } from "../../../shared/reviewed-actions.mts";
import { set } from "./context";

let asked = 0;
let applied = 0;

/**
 * Every Bot's proposals that wait on the owner, for Needs you. A draft settled on any device sends a
 * `drafts` event, so this read also clears its notice where the gateway couldn't (Safari gets no
 * "resolved" push). Only notices already up before the read are judged: one that arrives meanwhile is
 * newer than the answer.
 */
export async function loadPendingDrafts() {
  const ticket = ++asked;
  const notices = await draftNotices();
  const answer = await fetch("/api/reviewed-actions/pending", { cache: "no-store" })
    .then((response) => response.ok ? response.json() as Promise<{ drafts?: PendingDraft[] }> : null).catch(() => null);
  // Only a newer answer overrides this one: a newer read that fails has nothing better to say.
  if (!Array.isArray(answer?.drafts) || ticket < applied) return;
  applied = ticket;
  set({ pendingDrafts: answer.drafts });
  const waiting = new Set(answer.drafts.map((draft) => draftTag(draft.id)));
  for (const notice of notices) if (!waiting.has(notice.tag)) notice.close();
}

async function draftNotices(): Promise<Notification[]> {
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    return (await registration?.getNotifications?.() ?? []).filter((notice) => notice.tag.startsWith(draftTag("")));
  } catch { return []; }
}
