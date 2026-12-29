const MAX_SPEECH_CHARS = 8_000;

// Replies can be long and are not trusted, so every pattern below takes linear time. One that looks ahead for
// a closing mark also matches up to the end without it: the text it scanned is not scanned again from the
// next opening mark. The replacer then leaves an unclosed match as it is.
const COMMENT = /<!--[\s\S]*?(?:(-->)|$)/g;
const TABLE_RULE = /^\|?(?: ?:?-+:? ?\|)+(?: ?:?-+:? ?\|?)?$/;

/**
 * Turn a Bot's Markdown reply into clean spoken prose: strips syntax, tables, HTML comments/tags,
 * links, and code blocks while preserving readable wording and identifiers like `snake_case`.
 * Lines and blank lines between paragraphs stay: they are pauses, and highlighting follows them.
 */
export function stripMarkdownForSpeech(markdown: string): string {
  if (!markdown) return "";
  const spoken = markdown
    // Normalize line endings.
    .replace(/\r\n?/g, "\n")
    // Strip HTML comments (including owner-lock markers) and raw HTML tags.
    .replace(COMMENT, (comment, closed) => closed ? " " : comment)
    // Replace fenced code blocks (backticks or tildes) with a short spoken cue.
    .replace(/(^|\n)[ \t]*(?:```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*(?:```|~~~)[ \t]*(?=\n|$)|$)/g, "$1 Code block. ")
    // Unwrap inline code spans cleanly.
    .replace(/`([^`\n]+)`/g, "$1")
    // Drop Markdown images completely.
    .replace(/!\[[^\]]*(?:$|\](?:\([^)]*(?:(\))|$))?)/g, (image, closed) => closed ? " " : image)
    // Keep Markdown link text, discard URL target.
    .replace(/\[([^\]]+)(?:$|\](?:\([^)]*(?:(\))|$))?)/g, (link, label, closed) => closed ? label : link)
    // Strip remaining HTML tags.
    .replace(/<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?(?:>|$)/gi, (tag) => tag.endsWith(">") ? " " : tag)
    // Replace bare URLs with a brief cue.
    .replace(/https?:\/\/\S+/gi, " link ")
    // Remove horizontal rules and table separator lines.
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, " ")
    .split("\n").filter((line) => !TABLE_RULE.test(line.trim().replace(/\s+/g, " "))).join("\n")
    // Strip headings, blockquotes, task checkboxes, and list markers.
    .replace(/^[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]*|[-*+][ \t]+\[[ xX]\][ \t]+|[-*+][ \t]+|\d+[.)][ \t]+)/gm, "")
    // Remove bold / strikethrough / italic markers without eating underscores inside identifiers.
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/~~([^~\n]+)~~/g, "$1")
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/g, "$1$2")
    .replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, "$1$2")
    // Turn Markdown table column separators into brief spoken pauses.
    .replace(/^[ \t]*\|/gm, "")
    .replace(/\|/g, ", ")
    // Collapse repeated punctuation / whitespace, but not line and paragraph breaks.
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ([,.;!?])/g, "$1")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{2,}/g, "\n\n")
    .trim();
  // Never cut between the two halves of a surrogate pair: a high one at the end loses its low one.
  const cutsPair = (spoken.charCodeAt(MAX_SPEECH_CHARS - 1) & 0xfc00) === 0xd800;
  return spoken.slice(0, cutsPair ? MAX_SPEECH_CHARS - 1 : MAX_SPEECH_CHARS);
}

/**
 * What to read for a reply shown as several bubbles, and where each bubble starts in it, so the one being
 * read can be highlighted. A bubble with nothing to say holds no characters, so `bubbleAt` never picks it.
 */
export function speechOfBubbles(bubbles: readonly string[]): { text: string; starts: number[] } {
  // A comment can span bubbles, so comments go first. A form feed marks each boundary meanwhile.
  const parts = bubbles.map((bubble) => bubble.replaceAll("\f", " ")).join("\f")
    .replace(COMMENT, (comment, closed) => closed ? ` ${comment.replace(/[^\f]/g, "")}` : comment)
    .split("\f");
  let text = "";
  const starts = parts.map((part) => {
    const spoken = stripMarkdownForSpeech(part);
    if (spoken && text) text += "\n\n";
    const start = text.length;
    text += spoken;
    return start;
  });
  return { text, starts };
}

/** The bubble a character of `speechOfBubbles` text belongs to, or -1. */
export const bubbleAt = (starts: readonly number[], offset: number) => starts.filter((start) => start <= offset).length - 1;
