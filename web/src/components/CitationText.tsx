import type { ComponentType, createElement } from "react";
import { splitCitations } from "../lib/t3Citation";

/**
 * A user message that quotes T3 Code: each quoted passage as an inset (clamped by CSS, the full
 * passage in its tooltip), the user's comment under it as ordinary message text. Loaded on first use.
 * `Text` draws a plain part with its `@Bot` mentions.
 *
 * The caller passes React's `createElement` as `h`, so this chunk imports nothing from React: a
 * lazy chunk that did would split the shared React chunk and grow the core shell past its budget.
 */
export default function CitationText({ text, muted, Text, h }: { text: string; muted: boolean; Text: ComponentType<{ text: string; muted?: boolean }>; h: typeof createElement }) {
  // A part that still holds a link that didn't parse stays raw text: through `Text` it would load this again.
  const plain = (value: string, key?: number) => h("span", { key, className: "chat-citation-text" }, value.includes("t3-citation://") ? value : h(Text, { text: value, muted }));
  return splitCitations(text).map((part, index) => part.kind === "text"
    ? plain(part.text, index)
    : h("span", { key: index, className: "chat-citation-group" },
      h("blockquote", { className: "chat-citation", title: part.text }, part.text),
      part.comment ? plain(part.comment) : null));
}
