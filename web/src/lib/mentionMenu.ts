import { mentionQueryAt } from "../../../server/mention-rules.mts";

export type MentionBot = {
  slug: string;
  name: string;
  label: string;
  hidden?: boolean;
  shape?: string;
  color?: string;
  avatarImage?: string | null;
  avatarPetdex?: string | null;
  avatarAnimation?: string | null;
};

export type MentionQuery = {
  start: number;
  query: string;
};

/** Lowercase without Latin accents, so "mon" finds "Mónica". Only the combining accents block is dropped,
 * so kana voicing marks and other scripts keep telling names apart. */
function foldDiacritics(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

/**
 * Suggestions for an @ query. Only non-hidden bots with names.
 * Ranked: case- and diacritic-insensitive `startsWith` first, then `includes`, sorted alphabetically, capped at 8.
 */
export function mentionSuggestions(query: string, bots: MentionBot[]): MentionBot[] {
  const visible = bots.filter((b) => !b.hidden && b.name.trim().length > 0);
  const q = foldDiacritics(query);

  if (q.trim() === "") {
    return [...visible].sort((a, b) => a.name.localeCompare(b.name)).slice(0, 8);
  }

  const startsWithList: MentionBot[] = [];
  const includesList: MentionBot[] = [];

  for (const b of visible) {
    const nameFolded = foldDiacritics(b.name);
    if (nameFolded.startsWith(q)) {
      startsWithList.push(b);
    } else if (nameFolded.includes(q)) {
      includesList.push(b);
    }
  }

  startsWithList.sort((a, b) => a.name.localeCompare(b.name));
  includesList.sort((a, b) => a.name.localeCompare(b.name));

  return [...startsWithList, ...includesList].slice(0, 8);
}

/**
 * Returns the query at `cursor`, or null if no query or if the mention is complete
 * (e.g. text from `@` to cursor is exactly `@Name ` for a visible bot).
 */
export function activeMentionQuery(text: string, cursor: number, bots: MentionBot[]): MentionQuery | null {
  const visibleNames = bots.filter((b) => !b.hidden && b.name.trim().length > 0).map((b) => b.name);
  // The completed-name check is below, where a name that can still grow into a longer one is known.
  const q = mentionQueryAt(text, cursor);
  if (!q) return null;

  const textFromAt = text.slice(q.start, cursor).toLowerCase();
  for (const name of visibleNames) {
    const complete = `@${name.toLowerCase()} `;
    if (!textFromAt.startsWith(complete)) continue;
    // A complete name plus a space ends the mention; from there the user is writing prose and the
    // menu has nothing to offer. The one exception: while what they typed can still grow into a
    // longer visible name (a Bot called "Max" next to one called "Max Power"), keep it open.
    const typed = textFromAt.slice(1);
    const canGrow = visibleNames.some((other) => {
      const candidate = other.toLowerCase();
      return candidate.length > typed.length && candidate.startsWith(typed);
    });
    if (!canGrow) return null;
  }

  return q;
}

/**
 * The caret to read an @ query at. Outside IME composition it is `selectionStart`. While composing,
 * Android keyboards can leave `selectionStart` (and sometimes `selectionEnd`) before the underlined
 * word that is already in the value, so take the later end and step over the composed text when it
 * sits right after that caret rather than right before it.
 */
export function mentionCaret(value: string, start: number | null, end: number | null, composing: string | null): number | null {
  if (composing === null) return start;
  if (start === null && end === null) return null;
  const caret = Math.max(start ?? 0, end ?? 0);
  if (composing && !value.endsWith(composing, caret) && value.startsWith(composing, caret)) return caret + composing.length;
  return caret;
}

/** The edit that puts `@Name ` in place of the query before `cursor` (and one space after it). */
export function mentionEdit(draft: string, cursor: number, bot: MentionBot): { from: number; to: number; insert: string } {
  const q = mentionQueryAt(draft, cursor);
  return { from: q ? q.start : cursor, to: draft[cursor] === " " ? cursor + 1 : cursor, insert: `@${bot.name} ` };
}
