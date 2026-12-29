// Ranking and query parsing for the Cmd+K palette. Every query word must match the title or the
// keywords; an exact or prefix match outranks a word-start match, which outranks a substring, which
// outranks a fuzzy (subsequence) match of the title.

export type Searchable = { title: string; keywords?: string };

const EXACT = 100, PREFIX = 80, WORD_START = 60, SUBSTRING = 40, FUZZY = 30;
const words = (text: string) => text.toLowerCase().split(/\s+/).filter(Boolean);
const wordChar = (char: string | undefined) => !!char && /[\p{L}\p{N}]/u.test(char);

/** `>` at the start of the query asks for actions only, like a command line. */
export function parseQuery(raw: string): { command: boolean; text: string } {
  const start = raw.trimStart();
  return start.startsWith(">") ? { command: true, text: start.slice(1).trim() } : { command: false, text: raw.trim() };
}

/** One query word against one lowercase text; 0 when it doesn't match. */
function tokenScore(text: string, token: string, fuzzy: boolean): number {
  if (text === token) return EXACT;
  if (text.startsWith(token)) return PREFIX;
  let at = text.indexOf(token);
  if (at < 0) return fuzzy ? subsequence(text, token) : 0;
  for (let next = at; next >= 0; next = text.indexOf(token, next + 1)) if (!wordChar(text[next - 1])) return WORD_START;
  return SUBSTRING;
}

/** The token's letters in order, starting at a word start; tighter spans score higher. */
function subsequence(text: string, token: string): number {
  if (token.length < 2) return 0;
  let best = 0;
  for (let start = text.indexOf(token[0]); start >= 0; start = text.indexOf(token[0], start + 1)) {
    if (wordChar(text[start - 1])) continue;
    let pos = start, matched = 1;
    for (; matched < token.length; matched++) { pos = text.indexOf(token[matched], pos + 1); if (pos < 0) break; }
    if (matched === token.length) best = Math.max(best, FUZZY - Math.min(FUZZY - 1, pos - start + 1 - token.length));
  }
  return best;
}

/** How well `query` matches an item, or null when some query word matches nothing. */
export function scoreMatch(query: string, item: Searchable): number | null {
  const tokens = words(query);
  if (!tokens.length) return 0;
  const title = item.title.toLowerCase();
  const keywords = item.keywords?.toLowerCase() ?? "";
  let total = 0;
  for (const token of tokens) {
    const best = Math.max(tokenScore(title, token, true), tokenScore(keywords, token, false) / 2);
    if (!best) return null;
    total += best;
  }
  const whole = tokens.join(" ");
  return total / tokens.length + (title === whole ? EXACT : title.startsWith(whole) ? PREFIX / 2 : 0);
}

/** Tab and Shift+Tab step through the filter pills, wrapping at either end. */
export function cycleFilter<T>(filters: readonly T[], current: T, step: 1 | -1): T {
  const at = filters.indexOf(current);
  return filters[(at + step + filters.length) % filters.length];
}

export const APPLE = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

/** A shortcut such as "mod+alt+b" as the platform writes it: ⌥⌘B on Apple devices, Ctrl+Alt+B elsewhere. */
export function shortcutLabel(shortcut: string, apple: boolean): string {
  const parts = shortcut.split("+");
  const key = parts.at(-1)!.toUpperCase();
  const mods = new Set(parts.slice(0, -1));
  if (apple) return `${mods.has("alt") ? "⌥" : ""}${mods.has("shift") ? "⇧" : ""}${mods.has("mod") ? "⌘" : ""}${key}`;
  return [...(mods.has("mod") ? ["Ctrl"] : []), ...(mods.has("alt") ? ["Alt"] : []), ...(mods.has("shift") ? ["Shift"] : []), key].join("+");
}
