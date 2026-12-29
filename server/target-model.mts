// Validates a model selection against the providers reported by the T3 Code machine that will host it.
// Failover, remote Bot creation/adoption and local provisioning all resolve their model here so none of them
// silently substitutes another provider or falls back to a hardcoded model.
import { pickReadyModel, type ModelSelection, type T3ProviderSummary } from "./t3-setup.mts";

export type { ModelSelection };

export type TargetModelErrorCode =
  | "MODEL_SELECTION_REQUIRED"
  | "MODEL_UNAVAILABLE_ON_TARGET"
  | "NO_READY_MODEL_ON_TARGET";

export type TargetModelError = Error & {
  status: 409;
  code: TargetModelErrorCode;
  targetEnvironmentId?: string;
  targetLabel?: string;
  requestedModel?: string;
};

const MAX_INSTANCE_ID = 128;
const MAX_MODEL_ID = 256;
const MAX_OPTION_ID = 64;
const MAX_OPTION_VALUE = 256;
const MAX_OPTIONS = 32;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const invalidSelection = (detail: string) =>
  Object.assign(new Error(`Invalid modelSelection: ${detail}`), { status: 400, code: "INVALID_MODEL_SELECTION" });

function normalizedString(value: unknown, max: number): string | null {
  if (typeof value !== "string" || CONTROL_CHARS.test(value)) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : null;
}

/**
 * Validate a model selection supplied on an API boundary or stored in bot.json.
 * Returns undefined when the caller did not provide one; throws 400 when an explicit value is malformed.
 */
export function parseModelSelection(raw: unknown): ModelSelection | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalidSelection("must be an object.");
  const value = raw as Record<string, unknown>;
  const instanceId = normalizedString(value.instanceId, MAX_INSTANCE_ID);
  if (!instanceId) throw invalidSelection("instanceId must be a non-empty string without control characters.");
  const model = normalizedString(value.model, MAX_MODEL_ID);
  if (!model) throw invalidSelection("model must be a non-empty string without control characters.");
  if (value.options === undefined || value.options === null) return { instanceId, model };
  if (!Array.isArray(value.options) || value.options.length > MAX_OPTIONS) {
    throw invalidSelection(`options must be an array of at most ${MAX_OPTIONS} entries.`);
  }
  const options: Array<{ id: string; value: string | boolean }> = [];
  for (const entry of value.options) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw invalidSelection("each option must be an object.");
    const option = entry as Record<string, unknown>;
    const id = normalizedString(option.id, MAX_OPTION_ID);
    if (!id) throw invalidSelection("option id must be a non-empty string without control characters.");
    if (typeof option.value === "boolean") options.push({ id, value: option.value });
    else {
      const optionValue = normalizedString(option.value, MAX_OPTION_VALUE);
      if (optionValue === null) throw invalidSelection("option value must be a boolean or a bounded string without control characters.");
      options.push({ id, value: optionValue });
    }
  }
  return { instanceId, model, options };
}

/** The selection written in an existing project, bot.json or default setting; malformed values are treated as absent. */
function storedSelection(raw: unknown): ModelSelection | null {
  try {
    return parseModelSelection(raw) ?? null;
  } catch {
    return null;
  }
}

const canonicalSelection = (selection: ModelSelection) => JSON.stringify({
  instanceId: selection.instanceId,
  model: selection.model,
  options: [...(selection.options ?? [])]
    .map((option) => [option.id, option.value] as const)
    .sort(([a], [b]) => a.localeCompare(b)),
});

/** True when a stored project default already matches the resolved selection (and is well-formed). */
export function sameTargetModel(stored: unknown, chosen: ModelSelection): boolean {
  const parsed = storedSelection(stored);
  return Boolean(parsed) && canonicalSelection(parsed!) === canonicalSelection(chosen);
}

/** True when T3 reported a provider list (even an empty one). An old T3 or a minimal mock may omit it. */
export function hasProviderReport(cfg: unknown): boolean {
  return Boolean(cfg && typeof cfg === "object" && !Array.isArray(cfg) && Array.isArray((cfg as { providers?: unknown }).providers));
}

/** True only for an enabled, ready provider on the target that lists the exact requested model. */
export function isModelReadyOnProviders(
  selection: ModelSelection | null | undefined,
  providers: readonly T3ProviderSummary[] | null | undefined,
): boolean {
  if (!selection || typeof selection.instanceId !== "string" || typeof selection.model !== "string" || !selection.instanceId || !selection.model) return false;
  if (!Array.isArray(providers)) return false;
  return providers.some((provider) =>
    Boolean(provider)
    && provider.instanceId === selection.instanceId
    && provider.enabled === true
    && provider.status === "ready"
    && Array.isArray(provider.models)
    && provider.models.some((model: { slug?: unknown } | null | undefined) => model?.slug === selection.model),
  );
}

export function targetModelError({
  code,
  message,
  targetEnvironmentId,
  targetLabel,
  requestedModel,
}: {
  code: TargetModelErrorCode;
  message: string;
  targetEnvironmentId?: string;
  targetLabel?: string;
  requestedModel?: string;
}): TargetModelError {
  const error = new Error(message) as TargetModelError;
  error.status = 409;
  error.code = code;
  if (targetEnvironmentId !== undefined) error.targetEnvironmentId = targetEnvironmentId;
  if (targetLabel !== undefined) error.targetLabel = targetLabel;
  if (requestedModel !== undefined) error.requestedModel = requestedModel;
  return error;
}

/**
 * Resolve the model a Bot will run with on a target machine.
 *
 * - An explicit `requested` selection is validated strictly when the target reports providers and fails with
 *   `MODEL_UNAVAILABLE_ON_TARGET` instead of being replaced by another provider.
 * - Without an explicit selection, a valid ready project default wins, then `fallbackModel` (which callers scope
 *   to the same machine), then optionally `pickReadyModel`.
 * - When providers were not reported (an old T3), existing/requested selections are kept unverified so older
 *   installations keep working; no model is ever invented from a hardcoded provider.
 */
export function resolveTargetModel({
  requested,
  existingProjectDefault,
  providers,
  fallbackModel,
  allowReadyFallback = false,
  targetEnvironmentId,
  targetLabel,
}: {
  requested?: unknown;
  existingProjectDefault?: unknown;
  providers?: readonly T3ProviderSummary[] | null;
  fallbackModel?: unknown;
  allowReadyFallback?: boolean;
  targetEnvironmentId?: string;
  targetLabel?: string;
}): ModelSelection {
  const reported = Array.isArray(providers);
  const list = reported ? (providers as readonly T3ProviderSummary[]) : undefined;
  const where = targetLabel ?? "the target machine";
  const errorFields = { targetEnvironmentId, targetLabel };
  const readyPick = reported ? pickReadyModel(list) : null;
  if (reported && !readyPick) {
    throw targetModelError({
      code: "NO_READY_MODEL_ON_TARGET",
      message: `No ready model is available on ${where}. Sign in to a provider or choose a model.`,
      ...errorFields,
    });
  }

  if (requested !== undefined && requested !== null) {
    const explicit = storedSelection(requested);
    if (!explicit) {
      throw targetModelError({
        code: "MODEL_UNAVAILABLE_ON_TARGET",
        message: `The selected model isn't available on ${where}. Choose an available model.`,
        ...errorFields,
      });
    }
    if (reported && !isModelReadyOnProviders(explicit, list)) {
      throw targetModelError({
        code: "MODEL_UNAVAILABLE_ON_TARGET",
        message: `${explicit.model} isn't available on ${where}. Choose an available model.`,
        ...errorFields,
        requestedModel: explicit.model,
      });
    }
    return explicit;
  }

  const existing = storedSelection(existingProjectDefault);
  if (existing && (!reported || isModelReadyOnProviders(existing, list))) return existing;

  const fallback = storedSelection(fallbackModel);
  if (fallback && (!reported || isModelReadyOnProviders(fallback, list))) return fallback;

  if (allowReadyFallback) {
    const picked = readyPick;
    if (picked && (!reported || isModelReadyOnProviders(picked, list))) return picked;
    throw targetModelError({
      code: "NO_READY_MODEL_ON_TARGET",
      message: `No ready model is available on ${where}. Sign in to a provider or choose a model.`,
      ...errorFields,
    });
  }

  throw targetModelError({
    code: "MODEL_SELECTION_REQUIRED",
    message: `Choose a model available on ${where} to continue.`,
    ...errorFields,
  });
}
