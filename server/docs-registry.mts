// Always-current local documentation registry backed by canonical Markdown files in `docs/`.
// Works 100% offline and always matches the running Threebot version. Reads only regular `.md`
// files directly inside `docs/` (rejecting symlinks and subdirectories such as `docs/designs/`),
// validates every requested slug strictly (lowercase alphanumeric + hyphens only), and resolves
// reads solely from the pre-indexed allowlist so path traversal is impossible.
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Strict doc slug rule: lowercase ASCII alphanumeric and hyphens only, 1–64 chars, zero traversal. */
export const DOC_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/u;
export const DOCS_MAX_QUERY_CHARS = 500;
export const DOCS_DEFAULT_SEARCH_LIMIT = 10;
export const DOCS_MAX_SEARCH_LIMIT = 25;
/** Single doc file byte cap so malformed/runaway files never allocate unbounded memory. */
const MAX_DOC_BYTES = 512 * 1024;
const MAX_SUMMARY_CHARS = 280;
const MAX_HEADING_CHARS = 180;
const MAX_SNIPPET_CHARS = 320;
const DEFAULT_DOCS_DIR = fileURLToPath(new URL("../docs", import.meta.url));

const MARKS = /[\u0300-\u036f]/gu;
const WORD_CHAR = /[\p{L}\p{N}_]/u;
const MD_FILE = /\.md$/iu;

export type DocSummary = {
  slug: string;
  title: string;
  summary: string;
  category: string;
  headings: string[];
};

export type DocSearchHit = DocSummary & {
  score: number;
  snippet: string;
  matchedHeadings: string[];
};

export type DocDocument = DocSummary & {
  content: string;
  sourceFile: string;
  bytes: number;
};

type IndexedDoc = DocDocument & {
  order: number;
  foldedSlug: string;
  foldedTitle: string;
  foldedSummary: string;
  foldedCategory: string;
  foldedHeadings: string[];
  foldedBody: string;
  lines: string[];
};

type DocMeta = { category: string; order: number };

const KNOWN_DOCS: Readonly<Record<string, DocMeta>> = {
  "migrate-from-hermes": { category: "Getting Started", order: 5 },
  "existing-subscriptions": { category: "Getting Started", order: 6 },
  "multi-provider-fallback": { category: "Getting Started", order: 7 },
  "phone-access": { category: "Mobile", order: 9 },
  "mobile-ios": { category: "Mobile", order: 10 },
  "mobile-android": { category: "Mobile", order: 11 },
  "remote-connections": { category: "Mobile", order: 12 },
  routines: { category: "Core Features", order: 20 },
  "github-daily-digest": { category: "Core Features", order: 21 },
  themes: { category: "Customization", order: 30 },
  "bot-avatars": { category: "Customization", order: 31 },
  "catalog-templates": { category: "Extensions", order: 40 },
  mcp: { category: "Extensions", order: 41 },
  harnesses: { category: "Extensions", order: 42 },
  "connected-apps": { category: "Extensions", order: 43 },
  "home-server-routines": { category: "Self-Hosting & Security", order: 49 },
  "self-hosting": { category: "Self-Hosting & Security", order: 50 },
  "cloudflare-access": { category: "Self-Hosting & Security", order: 51 },
  sandbox: { category: "Self-Hosting & Security", order: 52 },
  vault: { category: "Self-Hosting & Security", order: 53 },
  troubleshooting: { category: "Operations", order: 60 },
  architecture: { category: "Reference", order: 70 },
  "packaging-decision": { category: "Reference", order: 71 },
};

/** Normalize line endings and strip control/bidi characters while keeping tabs and newlines. */
function cleanText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "");
}

function foldText(value: string): string {
  return value.normalize("NFKD").replace(MARKS, "").toLowerCase();
}

function tokensOf(folded: string): string[] {
  return folded.match(/[\p{L}\p{N}_]+/gu) ?? [];
}

function wholeWordsAt(folded: string, term: string, at: number): boolean {
  if (!WORD_CHAR.test(term[0] ?? "") || !WORD_CHAR.test(term[term.length - 1] ?? "")) return true;
  return !WORD_CHAR.test(at > 0 ? folded[at - 1] : "") && !WORD_CHAR.test(folded[at + term.length] ?? "");
}

function findTerm(folded: string, term: string): number {
  if (!term) return -1;
  for (let at = folded.indexOf(term); at !== -1; at = folded.indexOf(term, at + 1)) {
    if (wholeWordsAt(folded, term, at)) return at;
  }
  return -1;
}

function countTerm(folded: string, term: string): number {
  if (!term) return 0;
  let count = 0;
  for (let at = folded.indexOf(term); at !== -1; at = folded.indexOf(term, at + 1)) {
    if (wholeWordsAt(folded, term, at)) count += 1;
  }
  return count;
}

/** Check whether a value is a strictly valid doc slug (alphanumeric + hyphens only). */
export function isValidDocSlug(value: unknown): value is string {
  return typeof value === "string" && DOC_SLUG_RE.test(value);
}

/** Throw a 400 error if `value` is not a valid doc slug. */
export function assertValidDocSlug(value: unknown): string {
  if (!isValidDocSlug(value)) {
    throw Object.assign(new Error("Invalid doc slug. Use lowercase letters, digits, and hyphens only."), { status: 400 });
  }
  return value;
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|\s)\*([^*]+)\*(?=\s|[.,;:!?]|$)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

function titleFromSlug(slug: string): string {
  return slug
    .split("-")
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ");
}

function clip(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Extract title (first H1), opening summary paragraph, and H2/H3 section headings from Markdown. */
function parseMarkdownMeta(slug: string, markdown: string): { title: string; summary: string; headings: string[] } {
  const lines = markdown.split("\n");
  let title = "";
  let inFence = false;
  let fenceChar = "";
  const headings: string[] = [];
  const summaryLines: string[] = [];
  let sawHeading = false;
  let capturingSummary = false;
  let doneSummary = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const fence = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fence) {
      const char = fence[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = char;
      } else if (char === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      if (capturingSummary) doneSummary = true;
      continue;
    }
    if (inFence) continue;

    const h1 = /^#\s+(.+)$/.exec(trimmed);
    if (h1 && !title) {
      title = clip(stripInlineMarkdown(h1[1]), MAX_HEADING_CHARS);
      sawHeading = true;
      continue;
    }

    const sub = /^#{2,3}\s+(.+)$/.exec(trimmed);
    if (sub) {
      if (capturingSummary) doneSummary = true;
      const headingText = clip(stripInlineMarkdown(sub[1]), MAX_HEADING_CHARS);
      if (headingText) headings.push(headingText);
      continue;
    }

    if (!doneSummary && sawHeading) {
      if (!trimmed) {
        if (capturingSummary) doneSummary = true;
        continue;
      }
      if (/^(?:>|[-*_]{3,}|\||[-*+]\s|\d+[.)]\s|#)/.test(trimmed)) {
        if (capturingSummary) doneSummary = true;
        continue;
      }
      capturingSummary = true;
      summaryLines.push(trimmed);
    }
  }

  const summary = clip(stripInlineMarkdown(summaryLines.join(" ")), MAX_SUMMARY_CHARS);
  return {
    title: title || titleFromSlug(slug),
    summary,
    headings,
  };
}

function inside(root: string, real: string): boolean {
  const relation = path.relative(root, real);
  return Boolean(relation) && relation !== ".." && !relation.startsWith(`..${path.sep}`) && !path.isAbsolute(relation);
}

const skipFs = (error: unknown) => ["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException)?.code ?? "");

/** Read a regular, non-symlink file strictly inside `root`, bounded to `MAX_DOC_BYTES`. */
async function readBoundedDocFile(file: string, root: string): Promise<{ text: string; bytes: number } | null> {
  try {
    const before = await fs.lstat(file, { bigint: true });
    if (!before.isFile()) return null;
    const real = await fs.realpath(file);
    if (!inside(root, real)) return null;
    const fh = await fs.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await fh.stat({ bigint: true });
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) return null;
      if (opened.size > BigInt(MAX_DOC_BYTES)) return null;
      const buf = Buffer.allocUnsafe(MAX_DOC_BYTES + 1);
      let total = 0;
      while (total < buf.length) {
        const { bytesRead } = await fh.read(buf, total, buf.length - total, null);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      if (total > MAX_DOC_BYTES) return null;
      const text = cleanText(buf.subarray(0, total).toString("utf8"));
      return { text, bytes: Buffer.byteLength(text, "utf8") };
    } finally {
      await fh.close();
    }
  } catch (error) {
    if (skipFs(error)) return null;
    throw error;
  }
}

type ParsedQuery = { phrase: string; terms: string[] };

function parseQuery(raw: string): ParsedQuery {
  const cleaned = cleanText(raw).trim();
  const phrase = foldText(cleaned).replace(/\s+/gu, " ");
  const unique = new Set(tokensOf(phrase));
  const multi = [...unique].filter((token) => token.length > 1);
  return { phrase, terms: multi.length ? multi : [...unique] };
}

function buildSnippet(doc: IndexedDoc, query: ParsedQuery): string {
  let focus = -1;
  for (let i = 0; i < doc.lines.length; i += 1) {
    const trimmed = doc.lines[i].trim();
    if (!trimmed || trimmed.startsWith("# ") || trimmed === "---") continue;
    const folded = foldText(trimmed);
    if ((query.phrase && folded.includes(query.phrase)) || query.terms.some((term) => findTerm(folded, term) !== -1)) {
      focus = i;
      break;
    }
  }
  if (focus === -1) return doc.summary || clip(stripInlineMarkdown(doc.content), MAX_SNIPPET_CHARS);
  const picked: string[] = [];
  for (let i = Math.max(0, focus - 1); i <= Math.min(doc.lines.length - 1, focus + 2); i += 1) {
    const line = doc.lines[i].trim();
    if (!line || line.startsWith("```")) continue;
    picked.push(stripInlineMarkdown(line));
  }
  return clip(picked.filter(Boolean).join(" "), MAX_SNIPPET_CHARS) || doc.summary;
}

function scoreDoc(doc: IndexedDoc, query: ParsedQuery): { score: number; matchedHeadings: string[] } {
  let score = 0;
  let matchedTerms = 0;
  const matchedHeadingSet = new Set<string>();

  if (query.phrase && doc.foldedSlug === query.phrase) {
    score += 25;
  }
  if (query.phrase && doc.foldedTitle.includes(query.phrase)) {
    score += 15;
  }
  if (query.phrase && doc.foldedBody.includes(query.phrase)) {
    score += 8;
  }

  for (let i = 0; i < doc.foldedHeadings.length; i += 1) {
    const fh = doc.foldedHeadings[i];
    if (query.phrase && fh.includes(query.phrase)) {
      score += 10;
      matchedHeadingSet.add(doc.headings[i]);
    }
  }

  for (const term of query.terms) {
    let termHit = false;
    if (doc.foldedSlug.includes(term)) {
      score += 6;
      termHit = true;
    }
    const titleHits = countTerm(doc.foldedTitle, term);
    if (titleHits > 0) {
      score += 6;
      termHit = true;
    }
    const summaryHits = countTerm(doc.foldedSummary, term);
    if (summaryHits > 0) {
      score += 3;
      termHit = true;
    }
    if (countTerm(doc.foldedCategory, term) > 0) {
      score += 2.5;
      termHit = true;
    }
    for (let i = 0; i < doc.foldedHeadings.length; i += 1) {
      if (findTerm(doc.foldedHeadings[i], term) !== -1) {
        score += 4;
        matchedHeadingSet.add(doc.headings[i]);
        termHit = true;
      }
    }
    const bodyCount = countTerm(doc.foldedBody, term);
    if (bodyCount > 0) {
      score += Math.log1p(bodyCount) * 2;
      termHit = true;
    }
    if (termHit) matchedTerms += 1;
  }

  if (score <= 0) return { score: 0, matchedHeadings: [] };
  if (query.terms.length > 0 && matchedTerms > 0) {
    score += (matchedTerms / query.terms.length) * 6;
  }
  return {
    score: Math.round(score * 1000) / 1000,
    matchedHeadings: [...matchedHeadingSet].slice(0, 4),
  };
}

function toSummary(doc: IndexedDoc): DocSummary {
  return {
    slug: doc.slug,
    title: doc.title,
    summary: doc.summary,
    category: doc.category,
    headings: doc.headings,
  };
}

function toDocument(doc: IndexedDoc): DocDocument {
  return {
    ...toSummary(doc),
    content: doc.content,
    sourceFile: doc.sourceFile,
    bytes: doc.bytes,
  };
}

export type DocsRegistryOptions = {
  docsDir?: string;
};

export type DocsRegistry = {
  docsDir: string;
  list(): Promise<DocSummary[]>;
  all(): Promise<DocDocument[]>;
  search(query: string, options?: { limit?: number }): Promise<DocSearchHit[]>;
  read(slug: string): Promise<DocDocument | null>;
  reload(): Promise<void>;
};

/**
 * Create a bundled local documentation registry for `docsDir` (defaults to `<repo>/docs`).
 * Automatically refreshes its in-memory index whenever a top-level `.md` file changes on disk.
 */
export function createDocsRegistry({ docsDir = DEFAULT_DOCS_DIR }: DocsRegistryOptions = {}): DocsRegistry {
  const resolvedDir = path.resolve(docsDir);
  let cachedSignature = "";
  let cachedList: IndexedDoc[] = [];
  let cachedBySlug = new Map<string, IndexedDoc>();

  async function loadIndex(force = false): Promise<{ list: IndexedDoc[]; bySlug: Map<string, IndexedDoc> }> {
    let realRoot: string;
    try {
      realRoot = await fs.realpath(resolvedDir);
    } catch (error) {
      if (skipFs(error)) {
        cachedSignature = "";
        cachedList = [];
        cachedBySlug = new Map();
        return { list: cachedList, bySlug: cachedBySlug };
      }
      throw error;
    }

    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(realRoot, { withFileTypes: true });
    } catch (error) {
      if (skipFs(error)) {
        cachedSignature = "";
        cachedList = [];
        cachedBySlug = new Map();
        return { list: cachedList, bySlug: cachedBySlug };
      }
      throw error;
    }

    const candidates = entries
      .filter((entry) => entry.isFile() && MD_FILE.test(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name));

    const sigParts: string[] = [];
    for (const entry of candidates) {
      try {
        const st = await fs.lstat(path.join(realRoot, entry.name));
        if (!st.isFile()) continue;
        sigParts.push(`${entry.name}:${st.size}:${Math.trunc(st.mtimeMs)}`);
      } catch {
        /* ignore vanished file */
      }
    }
    const signature = sigParts.join("|");
    if (!force && signature === cachedSignature && cachedList.length > 0) {
      return { list: cachedList, bySlug: cachedBySlug };
    }

    const bySlug = new Map<string, IndexedDoc>();
    for (const entry of candidates) {
      const slug = entry.name.slice(0, -3).toLowerCase();
      if (!DOC_SLUG_RE.test(slug) || bySlug.has(slug)) continue;
      const read = await readBoundedDocFile(path.join(realRoot, entry.name), realRoot);
      if (!read) continue;
      const meta = KNOWN_DOCS[slug] ?? { category: "Guides", order: 100 };
      const parsed = parseMarkdownMeta(slug, read.text);
      const indexed: IndexedDoc = {
        slug,
        title: parsed.title,
        summary: parsed.summary,
        category: meta.category,
        headings: parsed.headings,
        content: read.text,
        sourceFile: `docs/${entry.name}`,
        bytes: read.bytes,
        order: meta.order,
        foldedSlug: foldText(slug.replaceAll("-", " ")),
        foldedTitle: foldText(parsed.title),
        foldedSummary: foldText(parsed.summary),
        foldedCategory: foldText(meta.category),
        foldedHeadings: parsed.headings.map(foldText),
        foldedBody: foldText(read.text),
        lines: read.text.split("\n"),
      };
      bySlug.set(slug, indexed);
    }

    const list = [...bySlug.values()].sort((a, b) => a.order - b.order || a.slug.localeCompare(b.slug));
    cachedSignature = signature;
    cachedList = list;
    cachedBySlug = bySlug;
    return { list, bySlug };
  }

  return {
    docsDir: resolvedDir,

    async list(): Promise<DocSummary[]> {
      const { list } = await loadIndex();
      return list.map(toSummary);
    },

    async all(): Promise<DocDocument[]> {
      const { list } = await loadIndex();
      return list.map(toDocument);
    },

    async search(query: string, { limit = DOCS_DEFAULT_SEARCH_LIMIT }: { limit?: number } = {}): Promise<DocSearchHit[]> {
      if (typeof query !== "string") {
        throw Object.assign(new Error("query must be a string."), { status: 400 });
      }
      if (query.length > DOCS_MAX_QUERY_CHARS) {
        throw Object.assign(new Error(`query is limited to ${DOCS_MAX_QUERY_CHARS} characters.`), { status: 400 });
      }
      if (!Number.isInteger(limit) || limit < 1 || limit > DOCS_MAX_SEARCH_LIMIT) {
        throw Object.assign(new Error(`limit must be a whole number from 1 to ${DOCS_MAX_SEARCH_LIMIT}.`), { status: 400 });
      }
      const parsed = parseQuery(query);
      if (!parsed.phrase || parsed.terms.length === 0) return [];
      const { list } = await loadIndex();
      const hits: DocSearchHit[] = [];
      for (const doc of list) {
        const { score, matchedHeadings } = scoreDoc(doc, parsed);
        if (score <= 0) continue;
        hits.push({
          ...toSummary(doc),
          score,
          snippet: buildSnippet(doc, parsed),
          matchedHeadings,
        });
      }
      hits.sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug));
      return hits.slice(0, limit);
    },

    async read(slug: string): Promise<DocDocument | null> {
      const validSlug = assertValidDocSlug(slug);
      const { bySlug } = await loadIndex();
      const found = bySlug.get(validSlug);
      return found ? toDocument(found) : null;
    },

    async reload(): Promise<void> {
      await loadIndex(true);
    },
  };
}
