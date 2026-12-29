import type { Run, RunStatus, TurnItem } from "./types";

export type EmptyTurnAssistantOutput = {
  text?: string | null;
  attachments?: ReadonlyArray<unknown> | null;
  streaming?: boolean;
};

export type EmptyTurnCheckInput = {
  runId: string;
  status: RunStatus | string;
  assistantOutputs?: ReadonlyArray<EmptyTurnAssistantOutput>;
  /** True when the turn emitted a visible card/artifact (page, approval, question, secret, error, etc.). */
  hasVisibleArtifacts?: boolean;
  /** Optional prompt text from the user message that triggered this run. */
  promptText?: string | null;
};

export type EmptyTurnInfo = {
  runId: string;
  promptText: string | null;
};

const VISIBLE_TURN_ITEM_TYPES: ReadonlySet<string> = new Set([
  "approval_request",
  "user_input_request",
  "secret_request",
  "error",
  "system_notice",
  "compaction",
  "page",
  "html_render",
  "proposed_plan",
  // A turn that only ran tools did its work; its cards are the visible output, not an empty reply.
  "mcp_tool_call",
  "dynamic_tool",
  "command_execution",
  "file_change",
  "subagent",
  "todo_list",
  "web_search",
  "file_search",
]);

/**
 * Returns true when a turn completed with no visible assistant text, attachments, or cards.
 * Active, streaming, failed, or cancelled turns return false so they are not misclassified.
 */
export function isEmptyCompletedTurn(input: EmptyTurnCheckInput | null | undefined): boolean {
  if (!input || !input.runId || input.status !== "completed") return false;
  if (input.hasVisibleArtifacts) return false;
  const outputs = input.assistantOutputs ?? [];
  for (const output of outputs) {
    if (output.streaming === true) return false;
    if (typeof output.text === "string" && output.text.trim().length > 0) return false;
    if (Array.isArray(output.attachments) && output.attachments.length > 0) return false;
  }
  return true;
}

/**
 * Scans T3 runs and turn items and returns the latest completed turn if it finished
 * with dropped/empty assistant output, or null otherwise.
 */
export function detectEmptyTurnFromTranscript(
  runs: readonly Run[],
  items: readonly TurnItem[],
): EmptyTurnInfo | null {
  const ordered = [...runs]
    .filter((run) => run.status !== "queued")
    .sort((a, b) => b.ordinal - a.ordinal);
  const latest = ordered[0];
  if (!latest || latest.status !== "completed") return null;

  const runItems = items.filter((item) => item.runId === latest.id);
  const assistantOutputs: EmptyTurnAssistantOutput[] = [];
  let hasVisibleArtifacts = false;
  let promptText: string | null = null;

  for (const item of runItems) {
    if (item.type === "user_message") {
      if (typeof item.text === "string" && item.text.trim()) promptText = item.text.trim();
      continue;
    }
    if (item.type === "assistant_message") {
      assistantOutputs.push({
        text: typeof item.text === "string" ? item.text : null,
        attachments: Array.isArray(item.attachments) ? item.attachments : null,
        streaming: item.streaming === true,
      });
      continue;
    }
    if (VISIBLE_TURN_ITEM_TYPES.has(item.type) || item.type.endsWith("_request")) {
      hasVisibleArtifacts = true;
    }
  }

  if (!isEmptyCompletedTurn({ runId: latest.id, status: latest.status, assistantOutputs, hasVisibleArtifacts })) {
    return null;
  }

  return { runId: latest.id, promptText };
}
