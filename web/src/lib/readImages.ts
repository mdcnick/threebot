import { splitBubbles } from "./chatBehavior";
import { codeSpanEnds, markdownUrl, mediaFileKind, messageFileLinks, textBlocks } from "./fileCards";
import { startsDay } from "./messageTime";
import type { ToolCallImage } from "./toolCalls";
import type { Entry } from "./transcript";
import type { TurnItem } from "./types";
import { hostPathKey, imageFile, isHomePath, localMediaPath, workspaceLinkPath } from "./workspaceLinks";

/** A picture a tool read from a file. `key` is the same for every spelling of that file's path. */
export type ReadImage = Exclude<ToolCallImage, { kind: "url" }> & { key: string };

/** Tools that read or view one file, by the names T3 and MCP servers give them. No other tool's picture counts, even one T3 names a file for. */
const READ_FILE_TOOL = /^(?:read|open_file|view_file|view_image)$|(?:^|_)read_file$/i;
const PATH_INPUTS = ["path", "file_path", "filePath", "AbsolutePath", "Path", "target"];
/** What a thumbnail can draw. An agent reads an SVG for its source, and browsers don't draw HEIC or TIFF. */
const THUMBNAIL = /\.(?:a?png|jpe?g|jfif|gif|webp|avif)$/i;
const HOME_FOLDER = /^(?:\/(?:home|Users)\/[^/]+|\/root|[a-z]:[\\/]Users[\\/][^\\/]+)(?=[\\/])/i;

/**
 * One key per file, however its path is spelled: relative, absolute, `file:` or `~/`, with either
 * separator on Windows. The home folder is guessed from the workspace's own path, and only to compare:
 * the path T3 signs keeps its `~`.
 */
function pictureKey(path: string, workspaceRoot: string): string | null {
  const home = isHomePath(path) ? HOME_FOLDER.exec(workspaceRoot)?.[0] : undefined;
  const file = imageFile(home ? home + path.slice(1) : path, workspaceRoot);
  if (!file) return null;
  if (file.kind === "host") return hostPathKey(file.path);
  return /^[a-z]:/i.test(workspaceRoot) ? file.path.toLowerCase() : file.path;
}

/** The picture a finished file read opened, or null when the item is anything else. `returned`: whether T3 keeps a picture the item gave back, asked only for a read picture (it reads the whole output). */
export function readImage(item: TurnItem, name: string, input: unknown, returned: () => boolean, workspaceRoot: string): ReadImage | null {
  if (item.status !== "completed" || !READ_FILE_TOOL.test(name)) return null;
  // The path T3 resolved stands even when it is one we refuse: the input only names it again, maybe in another spelling.
  const viewed = typeof item.viewedImagePath === "string" && item.viewedImagePath;
  const fields = input as Record<string, unknown> | null;
  const path = viewed || (typeof input === "string" ? input : PATH_INPUTS.map((key) => fields?.[key]).find((value) => typeof value === "string" && value));
  // `~name/` is another user's home, never a folder here.
  if (typeof path !== "string" || /^\s*~(?![\\/])/.test(path)) return null;
  const file = imageFile(path, workspaceRoot);
  if (!file || !THUMBNAIL.test(file.path)) return null;
  const alt = file.path.split(/[\\/]/).at(-1)!;
  const key = pictureKey(file.path, workspaceRoot) ?? file.path;
  // A returned picture is drawn as it was then. For one the item viewed, T3 serves the file itself instead.
  return !viewed && returned()
    ? { kind: "tool-output", itemId: item.id, index: 0, alt, key }
    : { ...file, alt, key };
}

/** A destination in `<...>`, a title, and a reference's label, each where a scan has come to. */
const ANGLE_TARGET = /<((?:[^<>\n\\]|\\.)*)>/y;
/** Unescaped openings in a `(title)` are its text. Past 32 it isn't read as one, so a run of them isn't read over and over. */
const TITLE = /"(?:[^"\\]|\\[^])*"|'(?:[^'\\]|\\[^])*'|\((?:(?:[^()\\]|\\[^])*\(){0,32}(?:[^()\\]|\\[^])*\)/y;
const LABEL = /\[((?:[^[\]\\]|\\[^]){1,999})\]/y;
/** What ends a bare destination: whitespace or a control character. */
const TARGET_STOP = /[\x00-\x20\x7f]/;

/** Runs a sticky pattern at `at`: what it holds, and where it ends. */
function readAt(pattern: RegExp, text: string, at: number): { held: string; end: number } | null {
  pattern.lastIndex = at;
  const match = pattern.exec(text);
  return match && { held: match[1] ?? "", end: at + match[0].length };
}

function skipSpace(text: string, at: number, space = " \t\n"): number {
  while (at < text.length && space.includes(text[at])) at++;
  return at;
}

/** The destination at `at`, bare or in `<...>`. In a bare one, parentheses balance, at most `nesting` deep. */
function destination(text: string, at: number, nesting: number): { held: string; end: number } | null {
  if (text[at] === "<") return readAt(ANGLE_TARGET, text, at);
  let end = at, depth = 0;
  for (; end < text.length && !TARGET_STOP.test(text[end]); end++) {
    if (text[end] === "\\" && /[()\\]/.test(text.charAt(end + 1))) end++;
    else if (text[end] === "(" && ++depth > nesting) return null;
    else if (text[end] === ")" && depth-- === 0) break;
  }
  return depth > 0 ? null : { held: text.slice(at, end), end };
}

/** The destination that starts at `at`, after `](`, and where its closing parenthesis ends; null while it has none. */
function linkTarget(text: string, at: number): { src: string; end: number } | null {
  // Markdown's own limit, which also keeps a run of openings from being read over and over.
  const target = destination(text, skipSpace(text, at), 32);
  if (!target) return null;
  let end = skipSpace(text, target.end);
  const title = end > target.end ? readAt(TITLE, text, end) : null;
  if (title) end = skipSpace(text, title.end);
  return text[end] === ")" ? { src: target.held, end: end + 1 } : null;
}

/** Labels match whatever their case and spacing. */
const labelKey = (label: string) => label.replace(/[ \t\n]+/g, " ").trim().toLowerCase().toUpperCase();

/** The definition `[label]: src "title"` at `at`, which ends its line; null when there is none. */
function definitionAt(text: string, at: number): { key: string; src: string; end: number } | null {
  const label = readAt(LABEL, text, at);
  const key = label && labelKey(label.held);
  // `[^1]:` is a footnote.
  if (!key || key[0] === "^" || text[label.end] !== ":") return null;
  const start = skipSpace(text, label.end + 1);
  const target = destination(text, start, Infinity);
  if (!target || target.end === start) return null;
  const lineEnd = (from: number) => {
    const end = skipSpace(text, from, " \t");
    return end === text.length || text[end] === "\n" ? end : null;
  };
  const after = skipSpace(text, target.end);
  const title = after > target.end ? readAt(TITLE, text, after) : null;
  const end = (title && lineEnd(title.end)) ?? lineEnd(target.end);
  return end === null ? null : { key, src: target.held, end };
}

/**
 * Takes the definitions a paragraph starts with, the first of a label winning, and gives the rest of it. While
 * the paragraph is `open`, its last line may still go on, so a definition there isn't one yet. `keyOf` reads each
 * address here, once, however many references name it.
 */
function takeDefinitions(text: string, open: boolean, definitions: Map<string, string | null>, keyOf: (src: string) => string | null): string {
  let at = 0;
  for (let found; (found = definitionAt(text, at)); at = skipSpace(text, found.end)) {
    if (!(open && found.end === text.length) && !definitions.has(found.key)) definitions.set(found.key, keyOf(found.src));
  }
  return text.slice(at);
}

/**
 * The keys of the images one text block draws, in a single pass: `![alt](src "title")`, and `![alt][label]`,
 * `![label][]` or `![label]` when the label is defined. The alt text may hold any balanced brackets. An image
 * still being written draws nothing yet, so it isn't one.
 */
function imageKeys(text: string, open: boolean, definitions: ReadonlyMap<string, string | null>, keyOf: (src: string) => string | null): (string | null)[] {
  const keys: (string | null)[] = [];
  /** `nested`: it holds a bracket of its own, which no label can. */
  const labels: { image: boolean; from: number; before: number; nested: boolean }[] = [];
  const spanEnd = codeSpanEnds(text);
  /** Links opened before this one hold a link already, so their brackets are only text. */
  let closed = 0;
  /** An address `open` text hasn't closed yet, and how many images came before it: the chat draws none of the line after that. */
  let unfinished: { depth: number; drawn: number } | null = null;
  const start = (image: boolean, from: number) => {
    const outer = labels.at(-1);
    if (outer) outer.nested = true;
    labels.push({ image, from, before: keys.length, nested: false });
  };
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "`") {
      let from = i + 1;
      while (text[from] === "`") from++;
      const end = spanEnd(from, from - i);
      // Code to the end, as in `outsideCode`.
      if (end === null && open) return keys;
      i = (end ?? from) - 1;
    }
    else if (text[i] === "[") start(false, i + 1);
    else if (text[i] === "!" && text[i + 1] === "[") { i++; start(true, i + 1); }
    else if (text[i] === "(") { if (unfinished) unfinished.depth++; }
    else if (text[i] === ")") { if (unfinished && --unfinished.depth === 0) unfinished = null; }
    else if (text[i] === "\n") unfinished = null;
    else if (text[i] === "]") {
      const label = labels.pop();
      if (!label) continue;
      const dead = !label.image && labels.length < closed;
      closed = Math.min(closed, labels.length);
      if (dead) continue;
      const inline = text[i + 1] === "(" ? linkTarget(text, i + 2) : null;
      if (open && !inline && !label.nested && text[i + 1] === "(") unfinished ??= { depth: 0, drawn: keys.length };
      let target = inline && { key: label.image ? keyOf(inline.src) : null, end: inline.end };
      if (!target && definitions.size) {
        // Labels are compared as written, code spans and all.
        const own = label.nested || i - label.from > 999 ? undefined : definitions.get(labelKey(text.slice(label.from, i)));
        const full = text[i + 1] === "[" ? readAt(LABEL, text, i + 1) : null;
        const named = full ? definitions.get(labelKey(full.held)) : undefined;
        if (full && named !== undefined) target = { key: named, end: full.end };
        else if (own !== undefined && text[i + 1] !== "[") target = { key: own, end: i + 1 };
        else if (own !== undefined && text[i + 2] === "]") target = { key: own, end: i + 3 };
      }
      if (!target) continue;
      // An image inside another's alt text is only its words.
      if (label.image) { keys.length = label.before; keys.push(target.key); }
      else closed = labels.length;
      i = target.end - 1;
    }
  }
  if (unfinished) keys.splice(unfinished.drawn);
  return keys;
}

/** Keys of the local pictures a message draws itself: its images, and the workspace pictures it links (drawn under it). */
function drawnByMessage(text: string, streaming: boolean, workspaceRoot: string): Set<string | null> {
  const drawn = new Set<string | null>();
  if (!text.includes("![") && !text.includes("](")) return drawn;
  const resolve = (href: string) => workspaceLinkPath(href, workspaceRoot);
  /** By address as written, so one that many labels or images name is read once. */
  const keys = new Map<string, string | null>();
  const keyOf = (source: string) => {
    let key = keys.get(source);
    if (key === undefined) {
      const src = markdownUrl(source);
      const path = (isHomePath(src) ? null : resolve(src)) ?? localMediaPath(src);
      keys.set(source, key = path && pictureKey(path, workspaceRoot));
    }
    return key;
  };
  // Each bubble is Markdown of its own: a label defined in one means nothing in the next.
  splitBubbles(text).forEach((bubble, index, bubbles) => {
    const definitions = new Map<string, string | null>();
    const blocks = textBlocks(bubble, streaming && index === bubbles.length - 1).filter((block) => !block.extra)
      .map((block) => ({ ...block, text: block.paragraph ? takeDefinitions(block.text, block.open, definitions, keyOf) : block.text }));
    for (const block of blocks) for (const key of imageKeys(block.text, block.open, definitions, keyOf)) drawn.add(key);
  });
  for (const { path } of messageFileLinks(text, resolve, streaming)) if (mediaFileKind(path) === "image") drawn.add(pictureKey(path, workspaceRoot));
  return drawn;
}

/** Where T3 keeps an attachment: a file named by its id, in the attachments folder of its data folder. */
const STORED_ATTACHMENT = /(?:^|[\\/])(?:userdata|\.t3(?:[\\/]dev)?)[\\/]attachments[\\/]([^\\/]+)\.[^.\\/]+$/i;

/**
 * Settles the read pictures of a transcript: one tile per file and turn, none for a picture the turn's
 * messages already draw or one the user attached, and neighbouring reads of a turn in one strip.
 * `items` are in transcript order: one without a run belongs to the turn its last user message began.
 */
export function readImageStrips(entries: Entry[], items: readonly TurnItem[], workspaceRoot: string): Entry[] {
  const strips = new Set(entries.flatMap((entry) => (entry.kind === "read-images" ? [entry.id] : [])));
  if (!strips.size) return entries;
  const turns = new Map<string, string>();
  const replies: { turn: string; item: TurnItem }[] = [];
  const attached = new Set<string>();
  let started = 0;
  for (const item of items) {
    if (item.type === "user_message") {
      started++;
      for (const attachment of item.attachments ?? []) if (typeof attachment?.id === "string") attached.add(attachment.id.toLowerCase());
    }
    const turn = item.runId ? `run:${item.runId}` : `turn:${started}`;
    if (strips.has(`read-images-${item.id}`)) turns.set(`read-images-${item.id}`, turn);
    if (item.type === "assistant_message" && item.text) replies.push({ turn, item });
  }
  const shown = new Set<string>();
  const reading = new Set(turns.values());
  for (const { turn, item } of replies) if (reading.has(turn)) for (const key of drawnByMessage(item.text, !!item.streaming, workspaceRoot)) shown.add(`${turn}:${key}`);
  const out: Entry[] = [];
  let last: string | undefined;
  for (const entry of entries) {
    if (entry.kind !== "read-images") { out.push(entry); continue; }
    const turn = turns.get(entry.id);
    const images = entry.images.filter(({ key }) => {
      const id = `${turn}:${key}`;
      const stored = STORED_ATTACHMENT.exec(key)?.[1];
      // Reading back what the user attached is not news.
      return !(stored && attached.has(stored.toLowerCase())) && !shown.has(id) && !!shown.add(id);
    });
    if (!images.length) continue;
    // Hidden calls leave no row between two reads, so a batch stays together.
    const previous = out.at(-1);
    if (previous?.kind === "read-images" && last === turn && !(entry.at && startsDay(entry.at, previous.at))) previous.images.push(...images);
    else out.push({ ...entry, images });
    last = turn;
  }
  return out;
}
