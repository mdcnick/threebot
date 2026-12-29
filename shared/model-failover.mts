// Model failover rules, shared by the gateway (which acts on them) and the app (which shows them).
//
// A Bot turn or routine run that fails because its model is out of usage, rate limited or its
// provider is down is retried on a backup: Settings → Models → Backup model for Bots, or a routine's
// own fallback chain. Everything else (a user's stop, a refused permission, a bad request, an
// unknown error) is left exactly as T3 reported it. These functions only decide; the gateway
// (server/model-failover.mts) does the retry and keeps the record.
import { isWindowExhausted, type ParsedProviderLimit } from "./usage.mts";

/** A model as T3 selects one: a provider instance (an account) and a model slug, with its options. */
export type FailoverModel = { instanceId: string; model: string; options?: { id: string; value: string | boolean }[] };
/** Why a failed run may be retried on another model. */
export type FailoverReason = "usage_limit" | "rate_limit" | "overloaded" | "outage";
/** T3's provider failure on a run's error item (`failure`), or the thread's `lastErrorClass` and `lastError`. */
export type RunFailure = { class?: string | null; message?: string | null; code?: string | null; retryable?: boolean | null };
/** Why a candidate was passed over. */
export type FailoverSkip = "same_model" | "same_account" | "tried" | "exhausted";

/** No origin is retried more than this many times, whatever a routine's chain holds. */
export const MAX_FAILOVER_HOPS = 6;
/** The Settings → Models backup is one hop: if it fails too, the run stays failed. */
export const GLOBAL_BACKUP_HOPS = 1;

// Classes T3 reports for a failure it knows is not about capacity: never retried.
const NEVER_RETRY = new Set(["permission_error", "validation_error"]);
const STOPPED = /\b(?:aborted|cancel(?:l)?ed by (?:the )?user|stopped by (?:the )?user|interrupted by (?:the )?user|user (?:aborted|cancel(?:l)?ed|stopped))\b/i;
const USAGE = /\busage[ _-]?limit|hit your (?:usage )?limit|\bout of (?:usage|credits|quota)\b|insufficient[ _-]?quota|exceeded your (?:current )?quota|quota (?:exceeded|exhausted)|credit balance is too low|\busage_limit\b/i;
// Status numbers count only as statuses ("HTTP 503", "429 Too Many Requests"), never as any number in the text.
const RATE = /(?:\b(?:HTTP|status|code)\W{0,3}429\b)|\b429\s+too many|rate[ _-]?limit(?:ed)?|too many requests|rate_limit_error/i;
const OVERLOADED = /\boverloaded(?:_error)?\b|(?:\b(?:HTTP|status|code)\W{0,3}529\b)|over ?capacity|at capacity|server is busy/i;
const OUTAGE = /(?:\b(?:HTTP|status|code)\W{0,3}50[0234]\b)|service unavailable|bad gateway|gateway time-?out|internal server error|temporarily unavailable|upstream connect|\bECONNRESET\b|\bETIMEDOUT\b|\bECONNREFUSED\b|\bEAI_AGAIN\b|socket hang up|network error|connection (?:reset|closed|refused)|stream (?:closed|disconnected) unexpectedly|provider (?:is )?(?:down|unavailable)|\boutage\b/i;

/**
 * Whether a failed run may move to another model, and why. Only capacity is retried: out of usage,
 * rate limited, overloaded, or a provider outage. A user's stop, a permission or validation error,
 * and anything unrecognized return null and are left alone.
 */
export function classifyRunFailure(failure: RunFailure | null | undefined): FailoverReason | null {
  if (!failure) return null;
  const kind = typeof failure.class === "string" ? failure.class : "";
  const text = [failure.message, failure.code].filter((part): part is string => typeof part === "string").join(" ");
  if (NEVER_RETRY.has(kind)) return null;
  if (STOPPED.test(text)) return null;
  if (kind === "usage_limit" || USAGE.test(text)) return "usage_limit";
  if (RATE.test(text)) return "rate_limit";
  if (OVERLOADED.test(text)) return "overloaded";
  if (OUTAGE.test(text)) return "outage";
  // A transport failure T3 itself marks retryable is an outage even without a recognizable message.
  if (kind === "transport_error" && failure.retryable === true) return "outage";
  return null;
}

export const modelKey = (ref: Pick<FailoverModel, "instanceId" | "model">): string => `${ref.instanceId}\u0000${ref.model}`;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** A model selection from T3 or a store, or null when it is not one. Options are kept when well formed. */
export function readFailoverModel(value: unknown): FailoverModel | null {
  if (!isRecord(value)) return null;
  const instanceId = typeof value.instanceId === "string" ? value.instanceId.trim() : "";
  const model = typeof value.model === "string" ? value.model.trim() : "";
  if (!instanceId || !model || instanceId.length > 200 || model.length > 200) return null;
  const options = Array.isArray(value.options)
    ? value.options.flatMap((option) => isRecord(option) && typeof option.id === "string" && (typeof option.value === "string" || typeof option.value === "boolean") ? [{ id: option.id, value: option.value }] : [])
    : [];
  return { instanceId, model, ...(options.length ? { options } : {}) };
}

/**
 * Provider instances whose usage window is used up and has not reset yet, from T3's usage limits.
 * An unavailable provider is unknown, not exhausted.
 */
export function exhaustedInstances(limits: readonly ParsedProviderLimit[], now = Date.now()): Set<string> {
  const out = new Set<string>();
  for (const provider of limits) {
    if (provider.unavailable) continue;
    if (provider.windows.some((window) => isWindowExhausted(window, now))) out.add(provider.id);
  }
  return out;
}

/**
 * The next model to try, in candidate order. Never the model that failed, never one already tried
 * for this origin, never an account whose usage is used up, and, when the failure is the account's
 * own usage limit, never another model on that same account.
 */
export function chooseFailover({ failed, reason, candidates, tried = [], exhausted = new Set<string>() }: {
  failed: Pick<FailoverModel, "instanceId" | "model">;
  reason: FailoverReason;
  candidates: readonly FailoverModel[];
  tried?: readonly string[];
  exhausted?: ReadonlySet<string>;
}): { pick: FailoverModel | null; skipped: { model: FailoverModel; why: FailoverSkip }[] } {
  const skipped: { model: FailoverModel; why: FailoverSkip }[] = [];
  const triedKeys = new Set(tried);
  for (const candidate of candidates) {
    const why: FailoverSkip | null = modelKey(candidate) === modelKey(failed) ? "same_model"
      : triedKeys.has(modelKey(candidate)) ? "tried"
        : reason === "usage_limit" && candidate.instanceId === failed.instanceId ? "same_account"
          : exhausted.has(candidate.instanceId) ? "exhausted"
            : null;
    if (why) { skipped.push({ model: candidate, why }); continue; }
    return { pick: candidate, skipped };
  }
  return { pick: null, skipped };
}

// Turn items that leave no trace outside the conversation. Anything else (a command, a file change,
// a tool or MCP call, a subagent, a browser step, or a kind newer than this list) is a side effect.
const QUIET_ITEMS = new Set(["user_message", "assistant_message", "reasoning", "error", "notification", "plan", "todo_list", "status", "context_compaction", "compaction", "retry"]);

/** Whether a run already did something a second copy of its message could repeat. */
export function runHadSideEffects(items: readonly { runId?: string | null; type?: string | null }[], runId: string): boolean {
  return items.some((item) => item.runId === runId && typeof item.type === "string" && !QUIET_ITEMS.has(item.type));
}

/** One failover the gateway ran or declined, as the app shows it. */
export type FailoverEvent = {
  id: string;
  at: string;
  threadId: string;
  /** The routine whose run failed, when T3 attributes the run to one. */
  taskId: string | null;
  /** The Bot that owns the conversation, when known. */
  bot: string | null;
  runId: string;
  reason: FailoverReason;
  /** T3's failure message, masked and clipped. */
  error: string | null;
  from: FailoverModel;
  to: FailoverModel | null;
  /** Which list the backup came from. */
  source: "backup" | "routine";
  /** 1 for the first retry of a failed turn, 2 for the next model in a chain, and so on. */
  hop: number;
  /** `continue`: T3 resumed the failed run on the backup. `resend`: the message was sent again. */
  mode: "continue" | "resend" | null;
  outcome: "retried" | "skipped";
  /** Why nothing was retried. */
  skip?: "no_candidate" | "cap" | "side_effects" | "refused";
  /** What the retry did, once it is over. */
  result: "pending" | "succeeded" | "failed" | null;
};

export const FAILOVER_REASONS: readonly FailoverReason[] = ["usage_limit", "rate_limit", "overloaded", "outage"];
