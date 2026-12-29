// A routine's advanced options: fallback models (tried in order when the routine's model is out of usage,
// rate limited or down) and a zero-token gate script (exit 0 runs; any non-zero exit skips at 0 tokens).
// Checked with the same rules the gateway uses (shared/routine-advanced.mts). Fallback models work on any
// T3 for this machine's routines, since the gateway keeps and runs them (server/model-failover.mts); the
// gate script hides when T3 says it doesn't have it. Test gate runs the draft once on this machine (only
// offered for this machine's saved routines) and shows the verdict; nothing is saved by testing.
import { useEffect, useId, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Info, Plus, X } from "lucide-react";
import {
  GATE_SCRIPT_EXAMPLE, GATE_TEST_OUTPUT_BYTES, GATE_TEST_TIMEOUT_SECONDS, GATE_TIMEOUT_SECONDS, MAX_FALLBACK_FAMILIES, MAX_FALLBACK_MODELS,
  gateScriptWrapping, normalizeRoutineAdvanced, type GateTestResult, type RoutineAdvanced, type RoutineModelRef,
} from "../../../shared/routine-advanced.mts";
import type { Provider } from "../lib/types";
import { useT3Features } from "../lib/t3Extensions";
import { useT } from "../i18n";
import { HelpTip } from "./HelpTip";

export type { RoutineAdvanced } from "../../../shared/routine-advanced.mts";

/** The calm one-line verdict of a gate test: whether a scheduled run would wake the Bot. */
export function gateTestVerdict(result: GateTestResult): string {
  if (result.error) return "Could not start";
  // The test's cap is shorter than a scheduled gate's, so a slow script can still pass on schedule.
  if (result.timedOut) return `Test stopped after ${GATE_TEST_TIMEOUT_SECONDS}s. Scheduled gates have ${GATE_TIMEOUT_SECONDS}s.`;
  if (result.exitCode === 0) return "Exit 0 · would run the Bot";
  if (result.exitCode !== null) return `Exit ${result.exitCode} · would skip (0 tokens)`;
  return `Stopped${result.signal ? ` (${result.signal})` : ""} · would not run`;
}

const duration = (ms: number) => ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;

const WRAPPING_NOTE = {
  fence: "This looks like a Markdown code block. The gate runs exactly what is here, ``` lines included, so remove them unless you meant them.",
  inline: "The whole command is wrapped in backticks, which usually comes from pasting a Markdown code span. The gate runs exactly what is here, so remove the outer backticks unless you meant them.",
} as const;

type GateTest = { state: "idle" } | { state: "running" } | { state: "done"; result: GateTestResult } | { state: "failed"; message: string };

/** The checked value and what's wrong with it, for the form's Save button. */
export function checkRoutineAdvanced(value: RoutineAdvanced, providers: readonly Provider[], primary: RoutineModelRef | null) {
  return normalizeRoutineAdvanced(value, { primary, providers: providers.map((provider) => ({ instanceId: provider.instanceId, driver: provider.driver })) });
}

export function RoutineAdvancedFields({ value, onChange, providers, primary, isWebhook = false, gateSupported, fallbacksSupported, testGate, testKey }: {
  value: RoutineAdvanced;
  onChange: (next: RoutineAdvanced) => void;
  providers: readonly Provider[];
  primary: RoutineModelRef | null;
  isWebhook?: boolean;
  gateSupported?: boolean;
  /** Whether a chain can be kept for this routine: T3 stores it, or this gateway does for its own machine. */
  fallbacksSupported?: boolean;
  /** Runs a draft gate script once; given only for this machine's saved routines. */
  testGate?: ((script: string, signal: AbortSignal) => Promise<GateTestResult>) | null;
  /** The routine being edited: a new one clears the last test result. */
  testKey?: string;
}) {
  const t = useT();
  const { features } = useT3Features();
  const id = useId();
  const { errors } = checkRoutineAdvanced(value, providers, primary);
  const showFallbacks = (fallbacksSupported ?? features.routineFallbackModels === "supported") || value.fallbackModels.length > 0;
  const canGate = gateSupported ?? features.routineGateScript === "supported";
  const showGate = !isWebhook && (canGate || Boolean(value.gateScript));
  const usable = providers.filter((provider) => provider.enabled && provider.models.length);
  const setModels = (fallbackModels: RoutineModelRef[]) => onChange({ ...value, fallbackModels });
  const move = (index: number, by: number) => {
    const next = [...value.fallbackModels];
    const [item] = next.splice(index, 1);
    next.splice(Math.max(0, Math.min(next.length, index + by)), 0, item);
    setModels(next);
  };
  const keyOf = (ref: RoutineModelRef) => `${ref.instanceId}\u0000${ref.model}`;
  const wrapping = gateScriptWrapping(value.gateScript);
  const [test, setTest] = useState<GateTest>({ state: "idle" });
  const running = useRef<AbortController | null>(null);
  // An edited script, another routine or another Bot makes the last result stale: drop it, and ignore
  // a test still on its way back.
  useEffect(() => {
    setTest({ state: "idle" });
    return () => { running.current?.abort(); running.current = null; };
  }, [value.gateScript, testKey]);
  const runTest = async () => {
    const script = value.gateScript?.trim();
    if (!testGate || !script || running.current) return;
    const controller = new AbortController();
    running.current = controller;
    setTest({ state: "running" });
    try {
      const result = await testGate(script, controller.signal);
      if (!controller.signal.aborted) setTest({ state: "done", result });
    } catch (error) {
      if (!controller.signal.aborted) setTest({ state: "failed", message: (error as Error).message || "Couldn't test the gate script." });
    } finally {
      if (running.current === controller) running.current = null;
    }
  };
  if (!showFallbacks && !showGate) return null;

  return (
    <div className="space-y-4" data-routine-advanced>
      {showFallbacks && (
        <fieldset className="space-y-2">
          <legend className="inline-flex items-center text-[13px] font-medium">{t("routine.fallback.title")}<HelpTip topic="fallbackModels" /></legend>
          <p className="text-[12px] text-muted">{t("routine.fallback.desc", { models: MAX_FALLBACK_MODELS, providers: MAX_FALLBACK_FAMILIES })}</p>
          {value.fallbackModels.map((ref, index) => (
            <div key={`${keyOf(ref)}-${index}`} className="flex items-center gap-1">
              <select aria-label={`Fallback ${index + 1}`} value={keyOf(ref)} className="min-w-0 flex-1 truncate rounded-lg border border-line bg-transparent px-2 py-1 text-[13px]"
                onChange={(event) => {
                  const [instanceId, model] = event.target.value.split("\u0000");
                  setModels(value.fallbackModels.map((item, i) => i === index ? { instanceId, model } : item));
                }}>
                {!usable.some((provider) => provider.instanceId === ref.instanceId && provider.models.some((model) => model.slug === ref.model)) && <option value={keyOf(ref)}>{ref.model}</option>}
                {usable.map((provider) => (
                  <optgroup key={provider.instanceId} label={provider.displayName}>
                    {provider.models.map((model) => <option key={model.slug} value={keyOf({ instanceId: provider.instanceId, model: model.slug })}>{model.name}</option>)}
                  </optgroup>
                ))}
              </select>
              <button type="button" aria-label="Move up" disabled={index === 0} onClick={() => move(index, -1)} className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover disabled:opacity-30"><ArrowUp size={13} aria-hidden="true" /></button>
              <button type="button" aria-label="Move down" disabled={index === value.fallbackModels.length - 1} onClick={() => move(index, 1)} className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover disabled:opacity-30"><ArrowDown size={13} aria-hidden="true" /></button>
              <button type="button" aria-label="Remove" onClick={() => setModels(value.fallbackModels.filter((_, i) => i !== index))} className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover"><X size={13} aria-hidden="true" /></button>
            </div>
          ))}
          {value.fallbackModels.length < MAX_FALLBACK_MODELS && usable.length > 0 && (
            <button type="button" className="inline-flex items-center gap-1 text-[13px] text-muted hover:text-fg"
              onClick={() => {
                const taken = new Set([...value.fallbackModels, ...(primary ? [primary] : [])].map(keyOf));
                const free = usable.flatMap((provider) => provider.models.map((model) => ({ instanceId: provider.instanceId, model: model.slug }))).find((ref) => !taken.has(keyOf(ref)));
                if (free) setModels([...value.fallbackModels, free]);
              }}>
              <Plus size={13} aria-hidden="true" />{t("routine.fallback.add")}
            </button>
          )}
        </fieldset>
      )}

      {showGate && (
        <fieldset className="space-y-2">
          <legend className="inline-flex items-center text-[13px] font-medium">Gate script<HelpTip topic="gateScript" /></legend>
          <p className="text-[12px] text-muted" id={`${id}-gate-help`}>
            Runs in the routine&apos;s worktree or project folder before each scheduled run (not manual tests or webhooks).
            Exit 0 to start the routine; any non-zero exit skips it at 0 tokens.
            Times out after {GATE_TIMEOUT_SECONDS}s (timeout or launch error fails closed and logs an error instead of starting the model).
          </p>
          <textarea aria-label="Gate script" aria-describedby={`${id}-gate-help`} rows={4} spellCheck={false} value={value.gateScript ?? ""} placeholder={GATE_SCRIPT_EXAMPLE}
            onChange={(event) => onChange({ ...value, gateScript: event.target.value || null })}
            className="w-full rounded-xl border border-line bg-transparent px-3 py-2 font-mono text-[12px] outline-none focus:border-line-strong" />
          {wrapping && (
            <p role="note" data-gate-wrapping={wrapping} className="flex items-start gap-1.5 text-[12px] text-muted">
              <Info size={13} aria-hidden="true" className="mt-0.5 shrink-0" />{WRAPPING_NOTE[wrapping]}
            </p>
          )}
          {testGate && value.gateScript?.trim() && (
            <div className="space-y-1.5" data-gate-test>
              <button type="button" onClick={() => void runTest()} disabled={test.state === "running"} aria-describedby={`${id}-gate-test-note`}
                className="inline-flex min-h-9 items-center rounded-lg border border-line px-3 text-[12.5px] hover:bg-hover disabled:opacity-60 max-sm:min-h-11">
                {test.state === "running" ? "Testing..." : "Test gate"}
              </button>
              <p id={`${id}-gate-test-note`} className="sr-only">Runs this script once on this machine now. Nothing is saved.</p>
              <div className="space-y-1 text-[12px]">
                <div role="status" aria-live="polite" className="space-y-1">
                  {test.state === "done" && (
                    <>
                      <p><span className="font-medium">{gateTestVerdict(test.result)}</span> <span className="text-muted">· {duration(test.result.durationMs)}</span></p>
                      {test.result.error && <p className="text-muted">{test.result.error}</p>}
                    </>
                  )}
                  {test.state === "failed" && <p className="text-danger">{test.message}</p>}
                </div>
                {test.state === "done" && (test.result.stdout || test.result.stderr) && (
                  <details>
                    <summary className="cursor-pointer text-muted">Output{test.result.truncated ? ` (first ${GATE_TEST_OUTPUT_BYTES / 1024} KB of each stream)` : ""}</summary>
                    {test.result.stdout && (
                      <div className="mt-1">
                        <p className="font-mono text-[11px] text-muted">stdout</p>
                        <pre data-stream="stdout" aria-label="stdout" className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-hover px-2 py-1 font-mono text-[11.5px]">{test.result.stdout}</pre>
                      </div>
                    )}
                    {test.result.stderr && (
                      <div className="mt-1">
                        <p className="font-mono text-[11px] text-muted">stderr</p>
                        <pre data-stream="stderr" aria-label="stderr" className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-hover px-2 py-1 font-mono text-[11.5px] text-muted">{test.result.stderr}</pre>
                      </div>
                    )}
                  </details>
                )}
              </div>
            </div>
          )}
          {!value.gateScript && (
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" className="text-[12.5px] underline" onClick={() => onChange({ ...value, gateScript: GATE_SCRIPT_EXAMPLE })}>
                Use an example (run only when git has changes)
              </button>
            </div>
          )}
        </fieldset>
      )}

      {errors.length > 0 && <ul className="space-y-1 text-[12.5px] text-danger" role="alert">{errors.map((error) => <li key={error}>{error}</li>)}</ul>}
    </div>
  );
}
