// A routine's advanced run options, shared by the gateway (which checks them) and the app (which edits them):
//
// - Fallback models: when the routine's model is out of quota or down, T3 tries these in order. Up to 6
//   models from up to 3 provider families, never the routine's own model twice.
// - Gate script: a shell command T3 runs before each timed scheduled run (`/bin/sh -c`, or `cmd.exe /d /s /c`
//   on Windows) in the routine's thread worktree (falling back to project root), with a fixed 60-second
//   timeout. Exit 0 starts the run; any non-zero exit skips it at 0 tokens; timeout or spawn errors fail
//   closed (recording an error and rescheduling without waking the model). Manual Run now and webhooks
//   bypass the gate script. The editor's Test gate button runs a draft once through the gateway, for this
//   machine's routines only (server/routine-gate-test.mts).

export const MAX_FALLBACK_MODELS = 6;
export const MAX_FALLBACK_FAMILIES = 3;
export const MAX_GATE_SCRIPT_BYTES = 16 * 1024;
/** T3 Code enforces a fixed 60-second timeout for gate scripts (`GATE_TIMEOUT = "60 seconds"`). */
export const GATE_TIMEOUT_SECONDS = 60;

export type RoutineModelRef = { instanceId: string; model: string };
export type RoutineProviderRef = { instanceId: string; driver?: string };

export type RoutineAdvanced = {
  fallbackModels: RoutineModelRef[];
  gateScript: string | null;
};

export type RoutineAdvancedCheck = { value: RoutineAdvanced; errors: string[] };

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const cleanId = (value: unknown) => typeof value === "string" ? value.trim().slice(0, 200) : "";
const keyOf = (ref: RoutineModelRef) => `${ref.instanceId}\u0000${ref.model}`;

/** A model's provider family: its provider's driver (two Codex accounts are one family), else its instance. */
export function providerFamily(ref: RoutineModelRef, providers: readonly RoutineProviderRef[] = []): string {
  const provider = providers.find((candidate) => candidate.instanceId === ref.instanceId);
  return provider?.driver?.trim() || ref.instanceId;
}

/**
 * The fallback list as T3 should store it: blanks dropped, duplicates (and the routine's own model)
 * removed, order kept. Errors say what the user must change; the value is still the cleaned list.
 */
export function normalizeFallbackModels(
  raw: unknown,
  context: { primary?: RoutineModelRef | null; providers?: readonly RoutineProviderRef[] } = {},
): { value: RoutineModelRef[]; errors: string[] } {
  const errors: string[] = [];
  if (raw !== undefined && raw !== null && !Array.isArray(raw)) return { value: [], errors: ["Fallback models must be a list."] };
  const seen = new Set<string>(context.primary ? [keyOf(context.primary)] : []);
  const value: RoutineModelRef[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!isRecord(entry)) { errors.push("Each fallback model needs a provider and a model."); continue; }
    const ref = { instanceId: cleanId(entry.instanceId), model: cleanId(entry.model) };
    if (!ref.instanceId || !ref.model) { errors.push("Each fallback model needs a provider and a model."); continue; }
    if (seen.has(keyOf(ref))) continue;
    seen.add(keyOf(ref));
    value.push(ref);
  }
  if (value.length > MAX_FALLBACK_MODELS) errors.push(`Choose up to ${MAX_FALLBACK_MODELS} fallback models.`);
  const families = new Set(value.map((ref) => providerFamily(ref, context.providers)));
  if (families.size > MAX_FALLBACK_FAMILIES) errors.push(`Fallback models can come from up to ${MAX_FALLBACK_FAMILIES} providers.`);
  return { value, errors };
}

/** A gate script, checked. An empty or whitespace-only script means "no gate". */
export function normalizeGate(rawScript: unknown): { gateScript: string | null; errors: string[] } {
  const errors: string[] = [];
  let gateScript: string | null = null;
  if (rawScript !== undefined && rawScript !== null) {
    if (typeof rawScript !== "string") errors.push("The gate script must be text.");
    else {
      const script = rawScript.replace(/\r\n/g, "\n");
      if (script.includes("\u0000")) errors.push("The gate script can't contain a NUL character.");
      if (new TextEncoder().encode(script).byteLength > MAX_GATE_SCRIPT_BYTES) errors.push(`Keep the gate script under ${MAX_GATE_SCRIPT_BYTES / 1024} KB.`);
      const trimmed = script.trim();
      gateScript = trimmed ? trimmed : null;
    }
  }
  return { gateScript, errors };
}

/** Every advanced field, checked together. */
export function normalizeRoutineAdvanced(
  raw: unknown,
  context: { primary?: RoutineModelRef | null; providers?: readonly RoutineProviderRef[] } = {},
): RoutineAdvancedCheck {
  const source = isRecord(raw) ? raw : {};
  const fallback = normalizeFallbackModels(source.fallbackModels, context);
  const gate = normalizeGate(source.gateScript);
  return {
    value: { fallbackModels: fallback.value, gateScript: gate.gateScript },
    errors: [...fallback.errors, ...gate.errors],
  };
}

/** A test run of a gate script from the editor stops after this, well inside a scheduled run's limit. */
export const GATE_TEST_TIMEOUT_SECONDS = 30;
/** Each of a test run's stdout and stderr keeps at most this many bytes. */
export const GATE_TEST_OUTPUT_BYTES = 8 * 1024;

/**
 * What `POST /api/bots/<slug>/routines/<id>/test-gate` answers. `wouldRun` is the gate's verdict: exit 0
 * in time wakes the Bot, anything else skips the run at 0 tokens. `error` is set only when the shell
 * could not start.
 */
export type GateTestResult = {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  wouldRun: boolean;
  error?: string;
};

export type GateScriptWrapping = "fence" | "inline";

/**
 * Whether a gate script still carries Markdown around it, pasted from a chat or a README: a ``` fence
 * line anywhere, or the whole command inside one or two backticks (`` `test -f x` ``). The shell runs
 * the script exactly as written, so the editor only warns; nothing is ever stripped. Backticks around
 * part of a command (``echo `date` ``) are shell command substitution and are left alone.
 */
export function gateScriptWrapping(script: string | null | undefined): GateScriptWrapping | null {
  const trimmed = (script ?? "").trim();
  if (!trimmed) return null;
  if (/^[ \t]*```/mu.test(trimmed)) return "fence";
  if (/^(`{1,2})[^`]+\1$/u.test(trimmed)) return "inline";
  return null;
}

/** A ready-to-edit example: run only when the worktree/project has uncommitted git changes. */
export const GATE_SCRIPT_EXAMPLE = `test -n "$(git status --porcelain)"`;
