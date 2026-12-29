import { useSyncExternalStore } from "react";
import { Clock3, TriangleAlert } from "lucide-react";
import { useT } from "../i18n";
import { discardOutboxMessage, outboxSnapshot, subscribeOutbox } from "../lib/outbox";
import { parseReply } from "../lib/reply";
import { flushPendingOutbox, toast } from "../store";

/** The queue stays with the conversation, including after reload and across tabs. */
export function Outbox({ threadId, offline }: { threadId: string; offline: boolean }) {
  const t = useT();
  const messages = useSyncExternalStore(subscribeOutbox, outboxSnapshot, outboxSnapshot)
    .filter(entry => entry.threadId === threadId);
  if (!messages.length) return null;
  return (
    <div className="scroll-thin max-h-40 divide-y divide-line overflow-y-auto border-b border-line px-3 text-[12px]" aria-live="polite">
      {messages.map(({ id, text, attachments, sending, failed }, index) => {
        const problem = failed && !sending;
        const StatusIcon = problem ? TriangleAlert : Clock3;
        const label = sending ? t("chat.composer.sending") : problem ? t("chat.composer.deliveryNotConfirmed") : t("chat.outbox.queued");
        return (
          <div key={id} role="group" aria-label={label} data-tone={problem ? "danger" : "info"} className="notice my-1">
            <StatusIcon aria-hidden="true" size={15} className="notice-icon" />
            <div className="min-w-0 flex-1">
              <p className="font-medium">{label}</p>
              <p className="truncate">{[parseReply(text).text, ...attachments.map(a => a.name)].filter(Boolean).join(" · ")}</p>
            </div>
            {problem && !offline && index === 0 && (
              <button type="button" className="min-h-9 font-medium hover:underline" onClick={() => void flushPendingOutbox(threadId)}>{t("common.retry")}</button>
            )}
            {!sending && (
              <button type="button" className="min-h-9 hover:underline" onClick={() => {
                if (!discardOutboxMessage(id)) toast(t("chat.outbox.discardError"));
                else if (index === 0 && !offline) void flushPendingOutbox(threadId);
              }}>{t("common.discard")}</button>
            )}
          </div>
        );
      })}
    </div>
  );
}
