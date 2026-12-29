// Pure rules for a Bot's model: whether the main thread and new threads agree, and what a
// two-step model write saved, skipped or failed.
import type { ModelSelection, ProjectShell, ProviderOptionSelection, ThreadShell } from "./types";

export type BotModelRelation = "loading" | "project-only" | "aligned" | "divergent";

export type BotModelStepStatus = "saved" | "failed" | "uncertain" | "not-attempted";

export type BotModelWriteResult = {
  status: "saved" | "partial" | "failed" | "uncertain";
  requested: ModelSelection;
  project: BotModelStepStatus;
  mainThread: BotModelStepStatus;
  retryTarget: "mainThread" | null;
  error?: string;
};

export type BotModelSyncEntry = {
  botKey: string;
  slug: string;
  busy: boolean;
  target: "both" | "project" | "mainThread" | null;
  /** True only while an explicit retry of a partial write is in flight. */
  retrying?: boolean;
  partial: {
    requested: ModelSelection;
    savedProject: ModelSelection;
    retryTarget: "mainThread";
    error: string;
    uncertain: boolean;
    /** Main-thread selection observed when the partial failure was recorded; absent on old entries. */
    mainAtFailure?: ModelSelection | null;
  } | null;
};

/** Stable text for one option, including its value type, so true, "true" and duplicate ids stay distinct. */
function optionToken(option: ProviderOptionSelection): string {
  return JSON.stringify([typeof option.id, option.id, typeof option.value, option.value]);
}

/** Whether two selections name the same model, ignoring options and effort. */
export function sameModelIdentity(a: ModelSelection | null | undefined, b: ModelSelection | null | undefined): boolean {
  return Boolean(a && b && a.instanceId === b.instanceId && a.model === b.model);
}

/**
 * Whether two model selections mean the same thing. `undefined` and `[]` options are equal; option
 * order does not matter; duplicate ids are kept as separate entries and never collapse into one.
 */
export function modelSelectionsEqual(
  a: ModelSelection | null | undefined,
  b: ModelSelection | null | undefined,
): boolean {
  if (a == null || b == null) return a == null && b == null;
  if (a.instanceId !== b.instanceId || a.model !== b.model) return false;
  const aOptions = a.options ?? [];
  const bOptions = b.options ?? [];
  if (aOptions.length !== bOptions.length) return false;
  if (aOptions.length === 0) return true;
  const left = aOptions.map(optionToken).sort();
  const right = bOptions.map(optionToken).sort();
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/**
 * How a Bot's main thread selection compares with the default for new threads. "loading" means
 * a needed piece has not arrived yet, so the screen must not claim either match or difference.
 */
export function botModelRelation({
  mainThreadId,
  mainThread,
  project,
}: {
  mainThreadId: string | null | undefined;
  mainThread: Pick<ThreadShell, "modelSelection"> | undefined;
  project: Pick<ProjectShell, "defaultModelSelection"> | undefined;
}): BotModelRelation {
  if (project === undefined || (Boolean(mainThreadId) && mainThread === undefined)) return "loading";
  if (!mainThreadId) return "project-only";
  const projectSelection = project.defaultModelSelection ?? null;
  const threadSelection = mainThread?.modelSelection ?? null;
  if (projectSelection == null && threadSelection == null) return "aligned";
  if (projectSelection != null && threadSelection != null && modelSelectionsEqual(threadSelection, projectSelection)) {
    return "aligned";
  }
  return "divergent";
}
