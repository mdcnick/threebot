export type FileCardAccent = "pdf" | "sheet" | "doc" | "slides" | "other";

export const FILE_CARD_COLORS: Record<FileCardAccent, string> = {
  pdf: "#fc2d3e",
  sheet: "#14c370",
  doc: "#1784fc",
  slides: "#fa6710",
  other: "#98989d",
};

export type FileGlyphKind = "pdf" | "sheet" | "doc" | "slides" | "json" | "text" | "archive" | "audio" | "other";

const GLYPH_KINDS: [FileGlyphKind, string[]][] = [
  ["pdf", ["pdf"]],
  ["sheet", ["xlsx", "xls", "csv", "tsv", "ods"]],
  ["doc", ["docx", "doc", "odt"]],
  ["slides", ["pptx", "ppt", "key", "odp"]],
  ["json", ["json"]],
  ["archive", ["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar"]],
  ["audio", ["mp3", "wav", "m4a", "ogg", "oga", "aac", "flac", "opus"]],
  ["text", ["txt", "md", "markdown", "html", "htm", "xml", "xsl", "yaml", "yml", "toml", "ini", "cfg", "conf", "env", "log", "sql", "css", "scss", "less", "sh", "bash", "zsh", "fish", "ps1", "bat", "py", "pyw", "rb", "php", "pl", "lua", "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "swift", "kt", "kts", "go", "rs", "java", "c", "h", "cpp", "hpp", "cc", "hh", "cs", "m", "mm", "r", "jl", "dart", "scala", "groovy", "gradle", "vue", "svelte", "astro", "proto", "graphql", "gql", "prisma", "diff", "patch"]],
];

const GLYPH_BY_EXTENSION = new Map<string, FileGlyphKind>(
  GLYPH_KINDS.flatMap(([kind, extensions]) => extensions.map((extension) => [extension, kind] as const)),
);

export function fileGlyphKind(name: string): FileGlyphKind {
  const extension = /\.([a-z\d]{1,12})$/i.exec(name)?.[1]?.toLowerCase() ?? "";
  return GLYPH_BY_EXTENSION.get(extension) ?? "other";
}

export function fileCardAccent(name: string): FileCardAccent {
  const kind = fileGlyphKind(name);
  return kind === "pdf" || kind === "sheet" || kind === "doc" || kind === "slides" ? kind : "other";
}

export function fileTypeLabel(name: string): string {
  switch (fileCardAccent(name)) {
    case "pdf": return "PDF document";
    case "sheet": return "Spreadsheet";
    case "doc": return "Word document";
    case "slides": return "Presentation";
    default: return "File";
  }
}

export function formatSize(bytes: number | null): string | null {
  if (bytes === null) return null;
  if (bytes < 1024) return `${bytes}B`;
  const units = ["kB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = -1;
  do { value /= 1024; unit++; } while (value >= 1024 && unit < units.length - 1);
  return `${value >= 10 ? Math.round(value) : Number(value.toFixed(1))}${units[unit]}`;
}

/** Content-Length probes in flight or resolved, keyed by workspace file, so a card fetches its size once. */
export const fileSizeCache = new Map<string, Promise<number | null>>();

/** Who waits for each probe in flight. */
const fileSizeReaders = new Map<string, Set<() => boolean>>();

/**
 * Probe a size once per key; a failed or unknown size is forgotten so a later render can try again. `reads`:
 * whether this caller still wants the size. The probe is told whether any of its callers do.
 */
export function cachedFileSize(key: string, probe: (wanted: () => boolean) => Promise<number | null>, reads = () => true): Promise<number | null> {
  const cached = fileSizeCache.get(key);
  if (cached) { fileSizeReaders.get(key)?.add(reads); return cached; }
  const readers = new Set([reads]);
  fileSizeReaders.set(key, readers);
  const pending = probe(() => [...readers].some((wants) => wants())).catch(() => null).then((bytes) => {
    fileSizeReaders.delete(key);
    if (bytes === null) fileSizeCache.delete(key);
    return bytes;
  });
  fileSizeCache.set(key, pending);
  return pending;
}

/** HEAD a signed asset URL and read its Content-Length; null when the size is unavailable. */
const byteCount = (value: string | null | undefined) => {
  const length = Number(value);
  return value != null && value !== "" && Number.isSafeInteger(length) && length >= 0 ? length : null;
};

/** Size from a HEAD's Content-Length, else from a one-byte range request's Content-Range total (the asset proxy sends HEADs without a length), unless nobody may ask any more by then (`allowed`). */
export async function fileSizeFromHead(url: string, allowed = () => true): Promise<number | null> {
  try {
    const head = await fetch(url, { method: "HEAD" });
    const length = head.ok ? byteCount(head.headers.get("Content-Length")) : null;
    if (length !== null || !allowed()) return length;
    const ranged = await fetch(url, { headers: { Range: "bytes=0-0" } });
    const total = ranged.status === 206 ? byteCount(/\/(\d+)\s*$/.exec(ranged.headers.get("Content-Range") ?? "")?.[1]) : null;
    await ranged.body?.cancel().catch(() => {});
    return total;
  } catch {
    return null;
  }
}

export function aboutFilePrompt(fileName: string, workspacePath: string | null | undefined, text: string): string {
  return `About “${fileName}”${workspacePath ? ` (${workspacePath})` : ""}: ${text}`;
}

export type MediaFileKind = "audio" | "video" | "image";

export function mediaFileKind(path: string): MediaFileKind | null {
  if (/\.(mp3|wav|m4a|ogg|oga|aac|flac|opus)$/i.test(path)) return "audio";
  if (/\.(mp4|m4v|mov|webm|ogv)$/i.test(path)) return "video";
  if (/\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i.test(path)) return "image";
  return null;
}

export function mediaDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return "0:00";
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export type MessageFileLink = { href: string; path: string; text: string };

/** A link from its closing bracket on. Its text is found backwards from there, so unclosed brackets cost one pass. */
const LINK_TARGET = /\]\(([^()\s]+)(?:\s+"[^"]*")?\)/g;
/** Not `![alt](path)`: an inline image already shows in the message. */
const LINK_OPEN = /(?<!!)\[/;

/** What a line holds before its own text: indents, quote marks and list markers. */
const LINE_PREFIX = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)))*[ \t]*/;
const SPACES = / */y;
const ITEM = /(?:[-*+]|(\d{1,9})[.)])(?= |$)/y;
const HEADING = /^#{1,6}(?:[ \t]|$)/;
/** The line under a heading. */
const UNDERLINE = /^(?:=+|-+)[ \t]*$/;
const TABLE_DELIMITER = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*(?:\|[ \t]*)?$/;
const tableCells = (row: string) => row.replace(/^\|/, "").replace(/(?<!\\)\|[ \t]*$/, "").split(/(?<!\\)\|/);

/** The character a reference's number names. As in Markdown, one that no text can hold is U+FFFD. */
function numberedCharacter(code: number): string {
  const text = code > 31 ? code < 127 || code > 159 : code > 8 && code < 14 && code !== 11;
  const refused = !text || code > 0x10ffff || (code > 0xd7ff && code < 0xe000) || (code > 0xfdcf && code < 0xfdf0) || (code & 0xfffe) === 0xfffe;
  return String.fromCodePoint(refused ? 0xfffd : code);
}

/** The character a reference such as `&amp;` names, as the browser knows it; null when there is none. */
function namedCharacter(name: string): string | null {
  if (name === "amp") return "&";
  if (typeof document === "undefined") return null;
  const element = document.createElement("i");
  element.innerHTML = `&${name};`;
  const text = element.textContent ?? "";
  // A name that only starts like one (`&notit;`) leaves its semicolon behind.
  return text.endsWith(";") && name !== "semi" ? null : text;
}

/**
 * A link or image destination as Markdown hands it to the chat: the backslash of an escaped mark dropped (any
 * other stays), character references read, and a `%` that starts no escape encoded.
 */
export function markdownUrl(destination: string): string {
  return destination
    .replace(/\\([!-/:-@[-`{-~])|&(?:#(\d{1,7})|#x([\da-f]{1,6})|([\da-z]{1,31}));/gi, (source, mark?: string, decimal?: string, hex?: string, name?: string) =>
      mark ?? (name ? namedCharacter(name) ?? source : numberedCharacter(decimal ? Number(decimal) : parseInt(hex!, 16))))
    .replace(/%(?![\da-z]{2})/gi, "%25");
}

/**
 * Finds where the code spans of one block's text end: given where a run of backticks ends and its length, the end
 * of the next run of that length, on any line, or null when there is none.
 */
export function codeSpanEnds(text: string): (from: number, length: number) => number | null {
  const last = new Map<number, number>(), run = /`+/g;
  for (const { 0: { length }, index } of text.matchAll(run)) last.set(length, index);
  return (from, length) => {
    // Looked for only when it is there, so no part of the text is read twice.
    if ((last.get(length) ?? -1) < from) return null;
    run.lastIndex = from;
    while (run.exec(text)![0].length !== length);
    return run.lastIndex;
  };
}

/** One block's text with each code span as a space, in one pass. With `open`, one that has no partner yet is code to the end. */
function withoutCodeSpans(text: string, open: boolean): string {
  if (!text.includes("`")) return text;
  const spanEnd = codeSpanEnds(text);
  // A backslash escapes a backtick outside code only.
  const mark = /\\[^]|`+/g;
  let out = "", from = 0;
  for (let match; (match = mark.exec(text)); ) {
    if (match[0][0] === "\\") continue;
    const end = spanEnd(mark.lastIndex, match[0].length);
    if (end === null) {
      if (open) return out + text.slice(from, match.index);
      continue;
    }
    out += text.slice(from, match.index) + " ";
    from = mark.lastIndex = end;
  }
  return out + text.slice(from);
}

/** Tabs before a line's own text as the spaces they stand for, so columns can be counted. */
function expandTabs(line: string): string {
  const prefix = LINE_PREFIX.exec(line)![0];
  if (!prefix.includes("\t")) return line;
  let out = "", column = 0;
  for (const char of prefix) {
    const width = char === "\t" ? 4 - (column % 4) : 1;
    out += char === "\t" ? " ".repeat(width) : char;
    column += width;
  }
  return out + line.slice(prefix.length);
}

/** Where a thematic break can start on a line: from any mark in this range on, the line is three or more of that mark. */
function breakRange(line: string): { first: number; last: number } | null {
  let at = line.length - 1, count = 0, first = -1, last = -1;
  while (at >= 0 && (line[at] === " " || line[at] === "\t")) at--;
  const mark = line[at];
  if (mark !== "-" && mark !== "*" && mark !== "_") return null;
  for (; at >= 0 && (line[at] === mark || line[at] === " " || line[at] === "\t"); at--) {
    if (line[at] !== mark) continue;
    first = at;
    if (++count === 3) last = at;
  }
  return last < 0 ? null : { first, last };
}

/** A piece of Markdown whose marks are read by themselves. `extra`: a table cell past its head's last, which isn't drawn. `open`: still being written, so it may go on. */
export type TextBlock = { text: string; paragraph: boolean; extra: boolean; open: boolean };

/** Markdown's paragraphs, headings and table cells, without the fenced and indented code between them. */
export function textBlocks(text: string, streaming = false): TextBlock[] {
  const blocks: TextBlock[] = [];
  const add = (block: string, paragraph = false, extra = false) => { blocks.push({ text: block, paragraph, extra, open: false }); };
  /** The quotes and list items the text is in. An item's `width` is how far its text is indented; a quote's is 0. */
  const open: { width: number; quotes: number }[] = [];
  let lines: string[] = [];
  /** How many cells the head of the table the text is in has; 0 outside one. */
  let columns = 0, writing = false, cut = false, emptyItem = false;
  let fence: { char: string; length: number } | null = null;
  const end = () => { if (lines.length) add(lines.join("\n"), true); lines = []; columns = 0; };
  /**
   * Before a line that ends the text above it, but may still become more of it: with a backtick after it, `---`
   * is no rule. So a code span left open there goes on, though the line above is finished.
   */
  const cutText = () => { cut = writing &&= lines.length > 0; };
  const addRow = (row: string) => { tableCells(row).forEach((cell, index) => add(cell, false, index >= columns)); };
  // A line break alone doesn't end what is being written: the next line may go on with it.
  for (const source of (streaming ? text.replace(/\r?\n$/, "") : text).split(/\r?\n/)) {
    const line = expandTabs(source);
    const textFrom = (from: number) => { SPACES.lastIndex = from; SPACES.test(line); return SPACES.lastIndex; };
    // `at` is where the innermost quote or item starts its text, and `next` where the line goes on after its indent.
    let at = 0, next = textFrom(0), kept = 0, quotes = 0;
    for (; kept < open.length; kept++) {
      const { width } = open[kept];
      if (next === line.length) {
        // A blank line stays in an item, but not in a quote.
        if (open.at(-1)!.quotes === quotes) { kept = open.length; break; }
        if (!width) break;
      } else if (width) {
        if (next - at < width) break;
        at += width;
      } else {
        if (next - at > 3 || line[next] !== ">") break;
        quotes++;
        at = next + (line[next + 1] === " " ? 2 : 1);
        next = textFrom(at);
      }
    }
    let inside = kept === open.length;
    writing = line.trim() !== "";
    cut = false;
    if (fence && inside) {
      const close = next - at < 4 && /^(`{3,}|~{3,})[ \t]*$/.exec(line.slice(next))?.[1];
      if (close && close[0] === fence.char && close.length >= fence.length) fence = null;
      writing = emptyItem = false;
      continue;
    }
    // What holds a fence ends it too.
    fence = null;
    if (next === line.length) {
      cutText();
      end();
      open.length = kept;
      // An item can start with one blank line only.
      if (emptyItem && inside) open.pop();
      emptyItem = false;
      continue;
    }
    emptyItem = false;
    const rule = breakRange(line);
    const breaks = () => !!rule && next >= rule.first && next <= rule.last;
    // A new block ends the one before it, and every quote and item this line is not in.
    const begin = () => { end(); if (!inside) { open.length = kept; inside = true; } };
    while (next < line.length && next - at < 4 && !breaks()) {
      if (line[next] === ">") {
        begin();
        open.push({ width: 0, quotes: ++quotes });
        at = next + (line[next + 1] === " " ? 2 : 1);
        next = textFrom(at);
        continue;
      }
      ITEM.lastIndex = next;
      const item = ITEM.exec(line);
      if (!item) break;
      const after = ITEM.lastIndex, start = textFrom(after);
      emptyItem = start === line.length;
      // Inside a paragraph, only an item with text, and numbered from 1, starts a list. Any other marker is its text.
      if (inside && lines.length && (emptyItem || (item[1] ?? "1") !== "1")) { emptyItem = false; break; }
      if (after === line.length) cutText();
      begin();
      // Text five or more spaces after its marker is indented code in the item.
      const from = emptyItem || start - after > 4 ? after + 1 : start;
      open.push({ width: from - at, quotes });
      at = from;
      next = start;
    }
    const rest = line.slice(next);
    if (!rest) { writing = cut; continue; }
    if (next - at > 3) {
      // Indented code can't start inside a paragraph, where it is only its text.
      if (lines.length) lines.push(rest);
      else { begin(); writing = false; }
      continue;
    }
    const marker = /^(?:`{3,}|~{3,})/.exec(rest)?.[0];
    if (marker && !(marker[0] === "`" && rest.includes("`", marker.length))) {
      // The chat closes a fence of its own at once. In a quote, it closes a code span first.
      if (quotes && marker[0] === "`") cutText();
      else writing = false;
      begin();
      fence = { char: marker[0], length: marker.length };
    } else if (HEADING.test(rest)) {
      begin();
      add(rest);
    } else if (breaks() || (inside && lines.length && UNDERLINE.test(rest))) {
      // `* * *` and `- ` start a list whatever follows.
      if (/^[-*][ \t]/.test(rest)) writing = false;
      else cutText();
      begin();
    }
    // The line under a table's head is in the same quote or item, and has as many cells.
    else if (inside && lines.length && rest.includes("|") && TABLE_DELIMITER.test(rest) && tableCells(lines.at(-1)!).length === tableCells(rest).length) {
      const head = lines.pop()!;
      end();
      columns = tableCells(head).length;
      addRow(head);
    } else if (inside && columns) addRow(rest);
    else {
      // A paragraph goes on without the marks of what holds it.
      if (!lines.length) begin();
      lines.push(rest);
    }
  }
  end();
  if (streaming && writing && blocks.length && !(cut && text.endsWith("\n"))) {
    const last = blocks.at(-1)!;
    last.open = true;
    if (cut) last.text += "\n";
  }
  return blocks;
}

/**
 * Markdown without its code: its text blocks, a blank line between them. A code span, which never leaves its
 * block, becomes a space. While a message is `streaming`, the chat draws a span its last block hasn't closed
 * yet as code.
 */
export function outsideCode(text: string, streaming = false): string {
  return textBlocks(text, streaming).map((block) => withoutCodeSpans(block.text, block.open)).join("\n\n");
}

/** Every workspace-file link in a bot message, in document order, deduplicated by path. `streaming`: see `outsideCode`. */
export function messageFileLinks(text: string, resolve: (href: string) => string | null, streaming = false): MessageFileLink[] {
  const links: MessageFileLink[] = [];
  const seen = new Set<string>();
  const source = outsideCode(text, streaming);
  let end = 0;
  LINK_TARGET.lastIndex = 0;
  for (let match; (match = LINK_TARGET.exec(source)); ) {
    // The text holds no `]`, and starts after the link before it.
    const label = source.slice(Math.max(end, source.lastIndexOf("]", match.index - 1) + 1), match.index);
    const open = label.search(LINK_OPEN);
    if (open < 0) { LINK_TARGET.lastIndex = match.index + 1; continue; }
    end = LINK_TARGET.lastIndex;
    const href = markdownUrl(match[1]);
    const path = resolve(href);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    links.push({ href, path, text: label.slice(open + 1) });
  }
  return links;
}

/** The link of a paragraph that is nothing but that link; its file already renders as a card in flow. */
export function soloMarkdownLink(text: string, resolve: (href: string) => string | null): MessageFileLink | null {
  const match = /^\s*\[([^\]]*)\]\(([^()\s]+)(?:\s+"[^"]*")?\)\s*$/.exec(text);
  const href = match ? markdownUrl(match[2]) : "";
  const path = match ? resolve(href) : null;
  return match && path ? { href, path, text: match[1] } : null;
}

export const FILE_STACK_LIMIT = 24;

export function stackPage<T>(files: T[], expanded: boolean): { files: T[]; hidden: number } {
  if (expanded || files.length <= FILE_STACK_LIMIT) return { files, hidden: 0 };
  return { files: files.slice(0, FILE_STACK_LIMIT), hidden: files.length - FILE_STACK_LIMIT };
}

export const MEDIA_ROW_LIMIT = 3;

export function mediaRowTiles(count: number): { visible: number; overlay: number | null } {
  if (count <= MEDIA_ROW_LIMIT) return { visible: count, overlay: null };
  return { visible: MEDIA_ROW_LIMIT, overlay: count - 2 };
}

type HastNode = { type?: unknown; tagName?: unknown; value?: unknown; properties?: { href?: unknown }; children?: unknown };

/** A paragraph renders as a file card only when a workspace-file link is its entire content. */
export function soloFileLinkParagraph(node: unknown, resolve: (href: string) => string | null): { href: string; path: string; text: string } | null {
  if (!node || typeof node !== "object") return null;
  const paragraph = node as HastNode;
  if (paragraph.type !== "element" || paragraph.tagName !== "p") return null;
  const children = Array.isArray(paragraph.children) ? paragraph.children : [];
  if (children.length !== 1) return null;
  const link = children[0] as HastNode;
  if (link.type !== "element" || link.tagName !== "a") return null;
  const href = typeof link.properties?.href === "string" ? link.properties.href : "";
  const path = href ? resolve(href) : null;
  if (!path) return null;
  const text = (Array.isArray(link.children) ? link.children : [])
    .map((child) => (child as HastNode)?.type === "text" ? String((child as HastNode).value ?? "") : "")
    .join("");
  return { href, path, text };
}
