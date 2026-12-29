import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import clsx from "clsx";
import { botMainThreadKey } from "../lib/botThreads";
import { routineReadyBots, STARTER_ROUTINES, starterRoutineById, starterRoutineInput, type StarterRoutine } from "../lib/starterRoutines";
import { saveRoutine, testRoutine } from "../lib/routines";
import { uuid } from "../lib/t3";
import type { Bot } from "../lib/types";
import { select, selectThread, toast, useApp } from "../store";
import { hasBlockingOverlay } from "./optionalView";
import { Modal, Pill, Spinner } from "./ui";

const DAY_NAMES = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];
/** "Weekdays", "Fridays" or "Every day", for the line beside the time picker. */
export function starterDays(starter: Pick<StarterRoutine, "weekdays">): string {
  const days = starter.weekdays ?? [];
  if (!days.length || days.length === 7) return "Every day";
  if (days.length === 5 && [1, 2, 3, 4, 5].every((day) => days.includes(day))) return "Weekdays";
  return days.map((day) => DAY_NAMES[day]).join(", ");
}

/**
 * Pick a ready-made routine, its time and its Bot; "Create & run now" saves it (on, in the Bot's chat) and runs
 * it once so the first result lands in the chat within a minute.
 */
export function StarterRoutineDialog({ onClose, onReady, dismissOnOverlay = false, initialBot, title = "Your first routine" }: { onClose: () => void; onReady?: () => void; dismissOnOverlay?: boolean; initialBot?: string; title?: string }) {
  // When opened via a lazy chunk (QuickstartCard), if another modal, menu, or overlay opened
  // while the chunk was loading, dismiss immediately without mounting a Modal on top or stealing
  // focus and Escape. Synchronous callers (e.g. mobile Details → Routines) intentionally open on
  // top of their own drawer and omit `dismissOnOverlay`.
  const [blockedByModal] = useState(() => dismissOnOverlay && Boolean(useApp.getState().dialog || hasBlockingOverlay()));
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    if (!blockedByModal) onReady?.();
  }, [blockedByModal, onReady]);
  useEffect(() => {
    if (blockedByModal) close.current();
  }, [blockedByModal]);
  const bots = useApp((s) => s.bots);
  const machines = useApp((s) => s.machines);
  const ready = routineReadyBots(bots, machines);
  const [choice, setChoice] = useState<StarterRoutine["id"]>(STARTER_ROUTINES[0].id);
  const starter = starterRoutineById(choice);
  const [times, setTimes] = useState<Record<string, string>>({});
  const timeOfDay = times[choice] ?? starter.timeOfDay;
  const [topic, setTopic] = useState("");
  const [slug, setSlug] = useState(() => (initialBot && ready.some((bot) => bot.slug === initialBot) ? initialBot : ready[0]?.slug) ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const bot: Bot | undefined = ready.find((candidate) => candidate.slug === slug) ?? ready[0];
  const ids = { topic: useId(), time: useId(), bot: useId() };

  const create = async () => {
    if (!bot || busy) return;
    setBusy(true);
    setError("");
    try {
      const key = botMainThreadKey(bot);
      const thread = key ? useApp.getState().threads[key] : undefined;
      const input = starterRoutineInput({ starter, bot, thread, timeOfDay, topic, commandId: uuid() });
      const task = await saveRoutine(input);
      let ran = true;
      try { await testRoutine(task); } catch { ran = false; }
      select(bot.slug);
      if (key) selectThread(bot, key, true);
      toast(ran ? `${input.title} is set. ${bot.name} is running it now.` : `${input.title} is set for ${starterDays(starter).toLowerCase()} at ${timeOfDay}.`);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't create the routine. Try again.");
      setBusy(false);
    }
  };

  if (blockedByModal) return null;

  return (
    <Modal onClose={busy ? () => {} : onClose} title={title} className="w-full max-w-[460px]">
      <div className="px-5 pb-5">
        {!bot ? (
          <p className="text-[13px] text-muted">Create a Bot first, then give it a routine.</p>
        ) : (
          <>
            <p className="text-[13px] text-muted">
              Pick one. {bot.name} runs it on schedule and posts in your chat. It runs once now, so you can see it work.
            </p>
            <div role="radiogroup" aria-label="Starter routines" className="mt-3 space-y-2">
              {STARTER_ROUTINES.map((routine) => {
                const checked = routine.id === choice;
                return (
                  <button key={routine.id} type="button" role="radio" aria-checked={checked} data-starter-routine={routine.id} onClick={() => setChoice(routine.id)}
                    className={clsx("flex w-full items-start gap-3 rounded-xl border px-3.5 py-2.5 text-start transition-colors", checked ? "border-line-strong bg-active" : "border-line hover:bg-hover")}>
                    <span aria-hidden="true" className={clsx("mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border", checked ? "border-fg" : "border-line-strong")}>
                      {checked && <span className="size-2 rounded-full bg-fg" />}
                    </span>
                    <span className="min-w-0">
                      <span className="block text-[13.5px] font-medium text-fg">{routine.title}</span>
                      <span className="block text-[12.5px] text-muted">{routine.blurb}</span>
                    </span>
                  </button>
                );
              })}
            </div>
            {starter.topic && (
              <label htmlFor={ids.topic} className="mt-3 block text-[12.5px] text-muted">
                {starter.topic.label}
                <input id={ids.topic} value={topic} maxLength={120} onChange={(event) => setTopic(event.target.value)} placeholder={starter.topic.placeholder}
                  className="mt-1 h-9 w-full rounded-lg border border-line bg-app px-3 text-[13.5px] text-fg outline-none focus:border-line-strong" />
              </label>
            )}
            <div className="mt-3 flex flex-wrap items-end gap-3">
              <label htmlFor={ids.time} className="block text-[12.5px] text-muted">
                {starterDays(starter)} at
                <input id={ids.time} type="time" required value={timeOfDay} onChange={(event) => event.target.value && setTimes((all) => ({ ...all, [choice]: event.target.value }))}
                  className="mt-1 block h-9 rounded-lg border border-line bg-app px-3 text-[13.5px] text-fg outline-none focus:border-line-strong" />
              </label>
              {ready.length > 1 && (
                <label htmlFor={ids.bot} className="block min-w-0 flex-1 text-[12.5px] text-muted">
                  Bot
                  <select id={ids.bot} value={bot.slug} onChange={(event) => setSlug(event.target.value)}
                    className="mt-1 block h-9 w-full rounded-lg border border-line bg-app px-2 text-[13.5px] text-fg outline-none focus:border-line-strong">
                    {ready.map((candidate) => <option key={candidate.slug} value={candidate.slug}>{candidate.name}</option>)}
                  </select>
                </label>
              )}
            </div>
            {error && <p role="alert" className="mt-3 text-[12.5px] text-danger">{error}</p>}
          </>
        )}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Pill variant="soft" disabled={busy} onClick={onClose}>Not now</Pill>
          {bot && (
            <Pill disabled={busy} onClick={() => void create()}>
              {busy && <Spinner size={13} />}
              {busy ? "Creating…" : "Create & run now"}
            </Pill>
          )}
        </div>
      </div>
    </Modal>
  );
}
