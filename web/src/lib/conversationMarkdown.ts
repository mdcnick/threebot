import { safeDownloadFilename, triggerBlobDownload } from "./download.ts";

export type ConversationMarkdownMessage = {
  sender: string;
  at: string;
  text: string;
};

export type ConversationMarkdownInput = {
  kind: "Bot" | "Room";
  title: string;
  messages: readonly ConversationMarkdownMessage[];
  exportedAt?: Date;
};

function headingText(value: string): string {
  const normalized = value.replace(/[\r\n]+/g, " ").trim() || "Conversation";
  return normalized.replace(/([\\`*_{}\[\]()#+.!|>])/g, "\\$1");
}

function localTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

/** Format only the user-visible messages supplied by the conversation view. */
export function formatConversationMarkdown(input: ConversationMarkdownInput): string {
  const title = headingText(input.title);
  const lines = [
    `# ${input.kind}: ${title}`,
    "",
    `_Exported ${(input.exportedAt ?? new Date()).toLocaleString()}_`,
  ];

  for (const message of input.messages) {
    const text = message.text;
    if (!text.trim()) continue;
    lines.push(
      "",
      `## ${headingText(message.sender)}`,
      `_${localTimestamp(message.at)}_`,
      "",
      text,
    );
  }

  return lines.join("\n") + "\n";
}

/** Trigger a browser download. Callers dynamically import this module to keep it out of the core chunk. */
export function downloadConversationMarkdown(input: ConversationMarkdownInput): void {
  const markdown = formatConversationMarkdown(input);
  const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
  triggerBlobDownload(blob, safeDownloadFilename(input.title, "md", "conversation"));
}
