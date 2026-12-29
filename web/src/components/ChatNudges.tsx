// Two calm nudges inside a Bot's chat: starter prompts for an empty conversation, so a new user is never left
// facing a blank page, and one small hint after the first reply that Threebot also lives on the phone and can
// run things on a schedule. Both go away for good once used or dismissed.
import { useState, useSyncExternalStore, type MouseEvent } from "react";
import { CalendarClock, Smartphone, X } from "lucide-react";
import { appendPrompt, chatDraft } from "../lib/chatDrafts";
import { dismissHabitHint, habitHintDismissed } from "../lib/valueSignals";
import type { Bot } from "../lib/types";
import { useT } from "../i18n";
import { openDialog, useApp } from "../store";

export const STARTER_PROMPT_KEYS = ["chat.starter.capabilities", "chat.starter.routine", "chat.starter.chart"] as const;

/**
 * Three one-click prompts under the greeting of a conversation with no messages. A click sends through the
 * composer's own draft, so its guards (one send at a time, uploads, failures kept for retry) apply. They step
 * aside as soon as the user types or attaches something of their own.
 */
export function StarterPrompts({ bot, threadId }: { bot: Bot; threadId: string | null }) {
  const t = useT();
  const offline = useApp((s) => s.offline);
  const draft = chatDraft(bot, threadId);
  const { text, attachments, sending, failed } = useSyncExternalStore(draft.subscribe, draft.getSnapshot, draft.getSnapshot);
  if (offline || sending || text.trim() || attachments.length > 0 || failed.length > 0) return null;
  const send = (prompt: string) => {
    if (useApp.getState().offline) return;
    draft.setText(prompt);
    draft.submit();
  };
  return (
    <div className="starter-prompts mx-auto mt-4 mb-2 flex w-full max-w-[640px] flex-wrap justify-center gap-2" role="group" aria-label={t("chat.starter.label")}>
      {STARTER_PROMPT_KEYS.map((key) => {
        const prompt = t(key);
        return (
          <button key={key} type="button" data-starter-prompt="" onClick={() => send(prompt)}
            className="min-h-9 min-w-0 max-w-full rounded-full pointer-coarse:min-h-11 border border-line bg-elevated/60 px-3.5 py-1.5 text-start text-[13px] leading-5 text-fg hover:bg-hover">
            {prompt}
          </button>
        );
      })}
    </div>
  );
}

/**
 * One quiet line under the first finished turn: open the phone QR, or put "run this on a schedule" in the
 * composer. Using either, or ×, puts it away for good.
 */
export function HabitHint({ bot, threadId }: { bot: Bot; threadId: string | null }) {
  const t = useT();
  const [dismissed, setDismissed] = useState(habitHintDismissed);
  if (dismissed) return null;
  const done = () => { dismissHabitHint(); setDismissed(true); };
  const phone = () => { done(); openDialog("mobile"); };
  const schedule = (event: MouseEvent<HTMLButtonElement>) => {
    const composer = event.currentTarget.closest(".chat-view")?.querySelector<HTMLTextAreaElement>("textarea");
    done();
    appendPrompt(bot, t("chat.habit.schedulePrompt"), threadId);
    composer?.focus();
  };
  const pill = "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12.5px] text-muted hover:bg-hover hover:text-fg";
  return (
    <div className="habit-hint mt-2 mb-1 flex min-w-0 flex-wrap items-center gap-1 text-[12.5px] text-muted" role="note" aria-label={t("chat.habit.label")}>
      <button type="button" data-habit-phone="" onClick={phone} className={pill}><Smartphone size={13} aria-hidden="true" />{t("chat.habit.phone")}</button>
      <button type="button" data-habit-schedule="" onClick={schedule} className={pill}><CalendarClock size={13} aria-hidden="true" />{t("chat.habit.schedule")}</button>
      <button type="button" onClick={done} aria-label={t("common.dismiss")} title={t("common.dismiss")}
        className="grid size-7 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg">
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  );
}
