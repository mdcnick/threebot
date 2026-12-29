import assert from "node:assert/strict";
import { test } from "node:test";
import { formatConversationMarkdown } from "../src/lib/conversationMarkdown.ts";
import { safeDownloadFilename } from "../src/lib/download.ts";

test("exports Bot messages with sender, local timestamp and Markdown body", () => {
  const markdown = formatConversationMarkdown({
    kind: "Bot",
    title: "Helper",
    exportedAt: new Date("2026-12-20T10:00:00.000Z"),
    messages: [
      { sender: "You", at: "2026-12-20T09:00:00.000Z", text: "Hello **there**" },
      { sender: "Helper", at: "2026-12-20T09:01:00.000Z", text: "```ts\nconst answer = 42;\n```" },
    ],
  });
  assert.match(markdown, /^# Bot: Helper/m);
  assert.match(markdown, /## You/);
  assert.match(markdown, /## Helper/);
  assert.match(markdown, /Hello \*\*there\*\*/);
  assert.ok(markdown.includes("```ts\nconst answer = 42;"));
  assert.match(markdown, /Exported/);
});

test("exports Room user and member messages while preserving links", () => {
  const markdown = formatConversationMarkdown({
    kind: "Room",
    title: "Planning",
    exportedAt: new Date("2026-12-20T10:00:00.000Z"),
    messages: [
      { sender: "You", at: "2026-12-20T09:00:00.000Z", text: "See [the plan](https://example.com)." },
      { sender: "Research Bot", at: "2026-12-20T09:01:00.000Z", text: "Done." },
    ],
  });
  assert.match(markdown, /^# Room: Planning/m);
  assert.match(markdown, /\[the plan\]\(https:\/\/example\.com\)/);
  assert.match(markdown, /## Research Bot/);
});

test("empty conversations contain a heading and export date", () => {
  const markdown = formatConversationMarkdown({
    kind: "Bot",
    title: "Empty",
    exportedAt: new Date("2026-12-20T10:00:00.000Z"),
    messages: [],
  });
  assert.match(markdown, /^# Bot: Empty/m);
  assert.doesNotMatch(markdown, /## /);
  assert.match(markdown, /Exported/);
});

test("special characters and blank names are handled safely in headings", () => {
  const markdown = formatConversationMarkdown({
    kind: "Room",
    title: "  Team [A]\nB  ",
    exportedAt: new Date("2026-12-20T10:00:00.000Z"),
    messages: [{ sender: "  Bot\n[One]  ", at: "invalid-date", text: "  keep **Markdown**  " }],
  });
  assert.ok(markdown.includes("# Room: Team \\[A\\] B"));
  assert.ok(markdown.includes("## Bot \\[One\\]"));
  assert.match(markdown, /_invalid-date_/);
  assert.match(markdown, /keep \*\*Markdown\*\*/);
});

test("special characters in conversation names produce safe Markdown filenames", () => {
  assert.equal(safeDownloadFilename("Team [A] / B", "md"), "team-a-b.md");
});

test("symbol-only conversation names use a descriptive fallback filename", () => {
  assert.equal(safeDownloadFilename("東京 🚀", "md", "conversation"), "conversation.md");
});

test("preserves message indentation and trailing Markdown whitespace", () => {
  const code = "    const first = 1;\n    const second = 2;";
  const hardBreak = "Keep this line break  ";
  const markdown = formatConversationMarkdown({
    kind: "Bot",
    title: "Formatting",
    exportedAt: new Date("2026-12-20T10:00:00.000Z"),
    messages: [
      { sender: "Helper", at: "2026-12-20T09:00:00.000Z", text: code },
      { sender: "You", at: "2026-12-20T09:01:00.000Z", text: hardBreak },
    ],
  });
  assert.ok(markdown.includes("\n\n" + code + "\n"));
  assert.ok(markdown.includes("\n\n" + hardBreak + "\n"));
});

test("skips whitespace-only messages without dropping nonempty messages", () => {
  const markdown = formatConversationMarkdown({
    kind: "Room",
    title: "Formatting",
    messages: [
      { sender: "Empty Bot", at: "2026-12-20T09:00:00.000Z", text: " \t\n " },
      { sender: "Helper", at: "2026-12-20T09:01:00.000Z", text: "Hello" },
    ],
  });
  assert.doesNotMatch(markdown, /## Empty Bot/);
  assert.match(markdown, /## Helper/);
  assert.match(markdown, /Hello/);
});
