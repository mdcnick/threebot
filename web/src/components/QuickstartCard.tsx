import { useEffect, useId, useRef, useState } from "react";
import clsx from "clsx";
import { ArrowRight, Check, X } from "lucide-react";
import {
  dismissQuickstart,
  quickstartDismissed,
  quickstartSteps,
  quickstartVisible,
  type QuickstartStep,
} from "../lib/quickstart";
import { openDialog, toast, useApp } from "../store";
import { useT } from "../i18n";
import { optionalView, PendingCancel } from "./optionalView";

// The routine picker opens from the checklist's last step: it (and saving a routine) loads then.
const StarterRoutineDialog = optionalView(() => import("./StarterRoutineDialog").then((module) => module.StarterRoutineDialog));

/**
 * The Day-1 checklist at the foot of the Bot list: three steps, the next one a click away, gone for good once
 * done or dismissed. Established installs never see it (see quickstartVisible).
 */
export function QuickstartCard({ large = false, suppressed = false, dismissed = quickstartDismissed(), onDismiss }: {
  large?: boolean; suppressed?: boolean; dismissed?: boolean; onDismiss?: () => void;
}) {
  const t = useT();
  const bots = useApp((s) => s.bots);
  const tasks = useApp((s) => s.tasks);
  const tasksLoaded = useApp((s) => s.tasksLoaded);
  const needsT3Setup = useApp((s) => s.needsT3Setup);
  const providers = useApp((s) => s.providers);
  const providersLoaded = useApp((s) => s.providersLoaded);
  const dialog = useApp((s) => s.dialog);
  const [routineOpen, setRoutineOpen] = useState(false);
  const [routineReady, setRoutineReady] = useState(false);
  useEffect(() => { if (!routineOpen) setRoutineReady(false); }, [routineOpen]);
  // Cancel only while the lazy routine dialog chunk is still loading; once mounted,
  // opening a utility dialog like Keyboard Shortcuts must preserve the in-progress form.
  useEffect(() => { if (dialog && !routineReady) setRoutineOpen(false); }, [dialog, routineReady]);
  const actionButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const visible = !suppressed && quickstartVisible({ bots, tasks, tasksLoaded, dismissed });
  if (!visible && !routineOpen) return null;

  // Until T3 Code has listed its accounts, don't send someone already connected back to setup.
  const steps = quickstartSteps({ connected: !needsT3Setup && (!providersLoaded || providers.length > 0), bots, tasks });
  const done = steps.filter((step) => step.done).length;
  const next = steps.find((step) => !step.done);
  const dismiss = () => { dismissQuickstart(); onDismiss?.(); };
  const act = (step: QuickstartStep) => {
    if (step.id === "connect") openDialog("setup");
    else if (step.id === "bot") openDialog("new-bot");
    else setRoutineOpen(true);
  };
  const actionLabel = next?.id === "connect" ? "Finish setup" : next?.id === "bot" ? "Meet your first Bot" : "Add a routine";

  return (
    <>
      {visible && next && (
        <section
          aria-labelledby={titleId}
          data-quickstart={next.id}
          className={clsx("quickstart-card mb-2 shrink-0 rounded-xl border border-line bg-elevated/60 px-3 pt-2 pb-2.5", large ? "mx-4" : "mx-2")}
        >
          <div className="flex items-center gap-2">
            <h2 id={titleId} className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-fg">Get started</h2>
            <span className="shrink-0 text-[11.5px] text-muted" aria-label={`${done} of ${steps.length} done`}>{done}/{steps.length}</span>
            <button type="button" onClick={dismiss} aria-label="Dismiss the getting started checklist" title="Don't show again"
              className="-me-1.5 grid size-7 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg">
              <X size={13} aria-hidden="true" />
            </button>
          </div>
          <ol className="mt-1 space-y-1">
            {steps.map((step) => (
              <li key={step.id} data-step={step.id} data-done={step.done || undefined} className={clsx("flex items-center gap-2 text-[12.5px]", step.done ? "text-muted line-through decoration-line-strong" : step === next ? "text-fg" : "text-muted")}>
                {step.done
                  ? <Check size={13} aria-hidden="true" className="shrink-0 text-emerald-400" />
                  : <span aria-hidden="true" className={clsx("inline-block size-3 shrink-0 rounded-full border", step === next ? "border-fg/60" : "border-line-strong")} />}
                <span className="min-w-0 truncate">{step.label}</span>
              </li>
            ))}
          </ol>
          <button ref={actionButton} type="button" onClick={() => act(next)}
            className="mt-2 inline-flex h-7 items-center gap-1 rounded-full bg-pill px-3 text-[12px] font-medium text-pill-fg transition-opacity hover:opacity-90">
            {actionLabel}<ArrowRight size={12} aria-hidden="true" />
          </button>
        </section>
      )}
      {routineOpen && (
        <StarterRoutineDialog
          dismissOnOverlay
          onClose={() => setRoutineOpen(false)}
          onReady={() => setRoutineReady(true)}
          loading={<PendingCancel outside ignore={actionButton} onCancel={() => setRoutineOpen(false)} />}
          onFail={() => { toast(t("chat.needsConnection")); setRoutineOpen(false); }}
        />
      )}
    </>
  );
}
