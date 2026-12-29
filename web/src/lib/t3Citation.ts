// T3 Code quotes a passage of an assistant message as a Markdown link with its own scheme:
//
//   [Assistant quote](t3-citation://v1/<environment>/<thread>/<message>?text=…&start=…&end=…&prefix=…&suffix=…&comment=…)
//
// A user message that carries one arrives with that whole link as its text. This splits the text
// into plain parts and quotes, so the bubble shows the quoted passage and the user's comment
// instead of the raw URL. Everything here is data for React text nodes: nothing becomes HTML.

export type CitationPart =
  | { kind: "text"; text: string }
  | { kind: "citation"; text: string; comment: string; threadId: string | null };

/** The quoted passage is clamped in the bubble; this only bounds what a pathological link can carry. */
const MAX_FIELD = 4_000;

/**
 * A citation link. T3 builds the query with URLSearchParams and escapes `!'()*` in the path, so a
 * literal `)` or whitespace never appears inside the URL: the link ends at the first `)`, and any
 * text glued to it (like `:)`) stays text.
 */
const LINK = /\[[^\]\n]{1,80}\]\((t3-citation:\/\/[^\s)]+)\)/g;

/** One citation's fields, or null when the URL isn't a well-formed v1 citation with a passage. */
export function parseCitationUrl(raw: string): Extract<CitationPart, { kind: "citation" }> | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== "t3-citation:" || url.host !== "v1") return null;
  // URLSearchParams decodes percent escapes (a malformed one is kept literally, never thrown).
  const text = (url.searchParams.get("text") ?? "").trim();
  if (!text) return null;
  const comment = (url.searchParams.get("comment") ?? "").trim();
  const segments = url.pathname.split("/").filter(Boolean);
  let threadId: string | null = null;
  try { threadId = segments[1] ? decodeURIComponent(segments[1]) : null; } catch { threadId = null; }
  return { kind: "citation", text: text.slice(0, MAX_FIELD), comment: comment.slice(0, MAX_FIELD), threadId };
}

/**
 * The message as plain parts and citations, in order. A link that doesn't parse stays as the text
 * it was. Whitespace between a citation and the next part is dropped, since the quote is a block.
 */
export function splitCitations(text: string): CitationPart[] {
  if (!text.includes("t3-citation://")) return [{ kind: "text", text }];
  const parts: CitationPart[] = [];
  let cursor = 0;
  const pushText = (value: string) => {
    if (!value.trim()) return;
    const last = parts.at(-1);
    if (last?.kind === "text") last.text += value;
    else parts.push({ kind: "text", text: value });
  };
  LINK.lastIndex = 0;
  for (let match = LINK.exec(text); match; match = LINK.exec(text)) {
    const citation = parseCitationUrl(match[1]);
    if (!citation) continue;
    pushText(text.slice(cursor, match.index).trimEnd());
    parts.push(citation);
    cursor = match.index + match[0].length;
  }
  pushText(text.slice(cursor).trimStart());
  return parts.length ? parts : [{ kind: "text", text }];
}
