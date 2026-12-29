// Links in message text. A user's message is literal text, never Markdown or HTML: only a web or mail
// address (bare, `<autolink>` or `[label](url)`) becomes a link, and only to a safe destination.
// Anything else (`javascript:`, `data:`, `file:`, a host path, a relative URL) stays exactly as written.

/** Longest address made into a link; anything longer stays text. */
const MAX_URL = 4096;
/** Longest `[label]` read as a link label. */
const MAX_LABEL = 300;
/**
 * Characters one message may spend reading `[label](url)` and `<autolink>` syntax. Text that keeps
 * opening links it never closes (a minified paste, a crafted message in a linked thread) stops
 * being read as Markdown links past it; bare addresses, read in one linear pass, still link.
 */
const SYNTAX_BUDGET = 200_000;

/** `rel` for every link that leaves the app: no `window.opener`, no referrer. */
export const EXTERNAL_LINK_REL = "noopener noreferrer";

// Controls, spaces and invisible marks, including every bidirectional override and isolate: an address
// that holds one can display as something it is not.
const CONTROL_OR_SPACE = /[\u0000-\u0020\u007f-\u00a0\u061c\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\ufeff]/u;
const MAIL = /^mailto:[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+$/i;

/**
 * The href a message may open for `raw`, or null. Only `http:`/`https:` with a host and no
 * credentials (`https://bank.com@evil.example` hides where it goes) and `mailto:` with an address.
 * A protocol-relative `//host/path` opens over HTTPS. The href is the address as written.
 */
export function safeExternalHref(raw: string): string | null {
  const value = raw.startsWith("//") ? `https:${raw}` : raw;
  if (!value || value.length > MAX_URL || CONTROL_OR_SPACE.test(value)) return null;
  const scheme = /^([a-z][a-z\d+.-]*):/i.exec(value)?.[1].toLowerCase();
  if (scheme === "mailto") return MAIL.test(value) ? value : null;
  if (scheme !== "http" && scheme !== "https") return null;
  // `https:example.com` and `https:/\example.com` parse, but nobody writes them as a link.
  if (!/^https?:\/\//i.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname || url.username || url.password) return null;
  return value;
}

/** True for this app's own query routes (`?bot=…`, `/?item=…`) and in-page anchors: same-tab links. */
export function isInAppHref(href: string): boolean {
  return /^\/?\?/.test(href) || (href.startsWith("#") && href.length > 1);
}

export type MessageLink = {
  /** Offsets in the message text of everything the link replaces (brackets and URL included). */
  start: number;
  end: number;
  /** What the link shows: the label, or the address as written. */
  label: string;
  /** The address as written; differs from `label` only for a `[label](url)` link. */
  address: string;
  href: string;
};

/** Code spans and fences, blanked out so a `[label](url)` written as code stays code. */
function maskCode(src: string): string {
  const withoutFences = src.replace(/(^|\n)[ \t]*(```+|~~~+)[\s\S]*?(\n[ \t]*\2[ \t]*(?=\n|$)|$)/g, (match, prefix: string) => prefix + " ".repeat(match.length - prefix.length));
  return withoutFences.replace(/(`+)[\s\S]*?\1/g, (match) => " ".repeat(match.length));
}

// GFM's rule: these end a sentence, not an address.
const TRAILING = new Set([".", ",", ":", ";", "!", "?", "*", "_", "~", "'", "\"", "’", "”"]);
const PAIRS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
const URL_STOP = /[\s<>"`\u0000-\u001f\u007f]/u;

/** The address as written, without the punctuation of the sentence around it: "(see https://x.y/a_(b))." */
function trimAddress(candidate: string): string {
  // Brackets are counted once and kept up to date as characters drop: one linear pass.
  const counts = new Map<string, number>();
  for (const c of candidate) if (c in PAIRS || c === "(" || c === "[" || c === "{") counts.set(c, (counts.get(c) ?? 0) + 1);
  let end = candidate.length;
  while (end > 0) {
    const last = candidate[end - 1];
    const open = PAIRS[last];
    if (TRAILING.has(last) || (open !== undefined && (counts.get(last) ?? 0) > (counts.get(open) ?? 0))) {
      if (open !== undefined) counts.set(last, (counts.get(last) ?? 0) - 1);
      end--;
      continue;
    }
    break;
  }
  return candidate.slice(0, end);
}

/** What is left of a message's `SYNTAX_BUDGET`. */
type Budget = { left: number };

/** The first `char` at or after `from`, within `limit` characters and the budget; -1 if none. */
function find(text: string, char: string, from: number, limit: number, budget: Budget, stop?: string): number {
  const end = Math.min(text.length, from + limit);
  for (let i = from; i < end; i++) {
    if (--budget.left < 0) return -1;
    if (text[i] === char) return i;
    if (stop !== undefined && stop.includes(text[i])) return -1;
  }
  return -1;
}

/** A bare `http(s)://` address starting at `at`: [end, address] or null. */
function bareAddress(text: string, at: number): [number, string] | null {
  if (!/^https?:\/\//i.test(text.slice(at, at + 8))) return null;
  // "xhttps://", "git+https://" or "a/https://" is not an address that starts here; "@Bot:https://"
  // and "_https://…_" are (the underscore is part of the literal text, and trimmed from the end).
  if (at > 0 && /[\p{L}\p{N}+.\-/]/u.test(text[at - 1])) return null;
  let end = at;
  while (end < text.length && end - at <= MAX_URL && !URL_STOP.test(text[end])) end++;
  // Cut off by the length limit: the whole address is too long, so no shorter part of it is a link.
  // The scan resumes after the whole run, so no address nested in its tail links either.
  if (end - at > MAX_URL) {
    let runEnd = end;
    while (runEnd < text.length && !URL_STOP.test(text[runEnd])) runEnd++;
    return [runEnd, text.slice(at, end)];
  }
  const url = trimAddress(text.slice(at, end));
  return [at + url.length, url];
}

/** `[label](url)`, `[label](<url>)` or `[label](url "title")` starting at `at`: [end, label, url] or null. */
function markdownLink(text: string, at: number, budget: Budget): [number, string, string] | null {
  let depth = 0;
  let close = -1;
  for (let i = at; i < text.length && i - at <= MAX_LABEL; i++) {
    if (--budget.left < 0) return null;
    const c = text[i];
    if (c === "\n" || c === "\r") return null;
    if (c === "\\") { i++; continue; }
    if (c === "[") depth++;
    else if (c === "]" && --depth === 0) { close = i; break; }
  }
  if (close < 0 || text[close + 1] !== "(") return null;
  let i = close + 2;
  let url = "";
  if (text[i] === "<") {
    const end = find(text, ">", i + 1, MAX_URL, budget, "\n<");
    if (end < 0) return null;
    url = text.slice(i + 1, end);
    if (/[\s<]/.test(url)) return null;
    i = end + 1;
  } else {
    let parens = 0;
    const start = i;
    for (; i < text.length && i - start <= MAX_URL; i++) {
      if (--budget.left < 0) return null;
      const c = text[i];
      if (/\s/.test(c)) break;
      if (c === "(") parens++;
      else if (c === ")") {
        if (parens === 0) break;
        parens--;
      }
    }
    url = text.slice(start, i);
  }
  // An optional title: [label](url "title").
  if (text[i] === " ") {
    while (text[i] === " ") i++;
    const quote = text[i];
    if (quote === "\"" || quote === "'") {
      const end = find(text, quote, i + 1, MAX_LABEL, budget, "\n");
      if (end < 0) return null;
      i = end + 1;
      while (text[i] === " ") i++;
    }
  }
  if (text[i] !== ")" || url === "") return null;
  return [i + 1, text.slice(at + 1, close), url];
}

/** `<https://…>` or `<mailto:…>` starting at `at`: [end, url] or null. */
function autolink(text: string, at: number, budget: Budget): [number, string] | null {
  if (!/^<(?:https?:\/\/|mailto:)/i.test(text.slice(at, at + 9))) return null;
  const end = find(text, ">", at + 1, MAX_URL, budget, " \t\n\r<");
  if (end < 0) return null;
  const url = text.slice(at + 1, end);
  if (!/^(?:https?:\/\/|mailto:)/i.test(url) || /[\s<]/.test(url)) return null;
  return [end + 1, url];
}

/**
 * The links in a user's message, in order and never overlapping. A Markdown link or autolink inside
 * code stays code; a bare address is a link anywhere, since its text stays exactly as written.
 */
export function findMessageLinks(text: string): MessageLink[] {
  if (!/https?:\/\/|mailto:|\/\//i.test(text)) return [];
  const masked = maskCode(text);
  const links: MessageLink[] = [];
  // Grows with the text, so a long message of ordinary brackets keeps its links; still linear overall.
  const budget: Budget = { left: SYNTAX_BUDGET + 4 * text.length };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const inCode = masked[i] !== c;
    if (!inCode && c === "[" && text[i - 1] !== "!" && text[i - 1] !== "\\") {
      const found = budget.left > 0 ? markdownLink(text, i, budget) : null;
      // Code inside the label (`[`npm`](https://…)`) is fine; a link that ends inside code is not one.
      const href = found && masked[found[0] - 1] === ")" ? safeExternalHref(found[2]) : null;
      if (found && href) {
        const label = found[1].trim() === "" ? found[2] : found[1];
        links.push({ start: i, end: found[0], label, address: found[2], href });
        i = found[0];
        continue;
      }
    } else if (!inCode && c === "<") {
      const found = budget.left > 0 ? autolink(text, i, budget) : null;
      const href = found ? safeExternalHref(found[1]) : null;
      if (found && href) {
        links.push({ start: i, end: found[0], label: found[1], address: found[1], href });
        i = found[0];
        continue;
      }
    } else if (c === "h" || c === "H") {
      const found = bareAddress(text, i);
      if (found) {
        const href = safeExternalHref(found[1]);
        if (href) {
          links.push({ start: i, end: found[0], label: found[1], address: found[1], href });
          i = found[0];
          continue;
        }
        // Not a link: skip the rest of the address so a part of it isn't read as one.
        i = Math.max(found[0], i + 1);
        continue;
      }
    }
    i++;
  }
  return links;
}

export type MessagePiece<M> =
  | { kind: "text"; text: string }
  | { kind: "link"; text: string; href: string; address: string }
  | { kind: "mention"; text: string; mention: M };

/**
 * Lays links and mentions over the message text. Mentions are the segments of `mentionSegments`
 * (whose texts join back into the message); one inside a link stays part of the link's label.
 */
export function messagePieces<M>(text: string, links: readonly MessageLink[], segments: readonly { text: string; mention?: M }[]): MessagePiece<M>[] {
  const mentions: { start: number; end: number; text: string; mention: M }[] = [];
  let offset = 0;
  for (const segment of segments) {
    const end = offset + segment.text.length;
    if (segment.mention !== undefined && !links.some((link) => link.start < end && offset < link.end)) mentions.push({ start: offset, end, text: segment.text, mention: segment.mention });
    offset = end;
  }
  const marks = [...links.map((link) => ({ ...link, kind: "link" as const })), ...mentions.map((mention) => ({ ...mention, kind: "mention" as const }))].sort((a, b) => a.start - b.start);
  const pieces: MessagePiece<M>[] = [];
  let at = 0;
  for (const mark of marks) {
    if (mark.start > at) pieces.push({ kind: "text", text: text.slice(at, mark.start) });
    pieces.push(mark.kind === "link" ? { kind: "link", text: mark.label, href: mark.href, address: mark.address } : { kind: "mention", text: mark.text, mention: mark.mention });
    at = mark.end;
  }
  if (at < text.length) pieces.push({ kind: "text", text: text.slice(at) });
  return pieces;
}

/** Where a `t3-thread://` link to another machine opens when the view can't open it in place: T3 Code there, through the gateway's handoff. */
export function remoteThreadHref(threadId: string, environmentId: string): string {
  return `/api/thread-link?environmentId=${encodeURIComponent(environmentId)}&threadId=${encodeURIComponent(threadId)}`;
}
