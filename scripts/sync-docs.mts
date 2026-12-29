#!/usr/bin/env node
// Single-source documentation sync: generates `web/public/welcome/llms.txt`,
// `web/public/welcome/llms-full.txt`, `web/public/welcome/docs/index.html`, per-guide pages under
// `web/public/welcome/docs/<slug>/index.html`, and `web/public/welcome/sitemap.xml` directly from
// the canonical Markdown guides in `docs/`.
//
// It also keeps the hand-written site pages in step with each release, so they can't drift:
// - `roadmap/index.html`: the shipped-release rows between `<!-- sync:shipped-releases:start/end -->`
//   (one per `release-notes/vX.Y.Z.md`, newest first) and the static filter pill counts;
// - `index.html`: the three newest releases between `<!-- sync:recent-releases:start/end -->`;
// - every page in VERSIONED_PAGES and every `vs/<slug>/` page: the fallback version (`softwareVersion`, release badge, Windows
//   `.exe` link and comparison column label) from `package.json`;
// - any of those pages with `<!-- sync:install-box:start/end -->` markers: the inline install box (INSTALL_BOX_HTML), the
//   same one every generated docs page carries.
// A release's row comes from its notes: the first highlight's label and first sentence, or the optional
// `<!-- headline: … -->` and `<!-- summary: … -->` comments, dated by an optional `<!-- date: YYYY-MM-DD -->`.
//
// Usage:
//   node scripts/sync-docs.mts          # write all synced files
//   node scripts/sync-docs.mts --check  # exit non-zero if any generated file is out of date
import { mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDocsRegistry, type DocDocument } from "../server/docs-registry.mts";
import { currentVersion } from "../server/release.mts";
import { readHighlights } from "./release-notes.mts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const GENERATED_MARKER = "<!-- generated-by: scripts/sync-docs.mts -->";
const SITE_ORIGIN = "https://threebot.dev";
const REPO_BLOB_BASE = "https://github.com/swk-tools/threebot/blob/main";
/** Task guides ("how do I…?") that lead with an install button, since trying them starts with a running Threebot. */
const TASK_GUIDES: ReadonlySet<string> = new Set([
  "github-daily-digest",
  "phone-access",
  "remote-connections",
  "existing-subscriptions",
  "multi-provider-fallback",
  "home-server-routines",
]);
const RELEASES_LATEST = "https://github.com/swk-tools/threebot/releases/latest";

/**
 * Each guide's search result: the page `<title>` (at most 65 characters, so search results don't cut it) and its
 * `<meta name="description">` (one or two complete sentences, 125–165 characters). The guide's own H1 and first
 * paragraph stay as written in `docs/`. A guide missing here falls back to "<H1> — Threebot Docs" and its first
 * paragraph, and web/tests/landing-site.test.mts fails until it gets an entry that fits.
 */
export const GUIDE_SEO: Readonly<Record<string, { title: string; description: string }>> = {
  "migrate-from-hermes": {
    title: "Migrate from Hermes Agent to Threebot — Threebot Docs",
    description: "Move a Hermes Agent home and every profile into Threebot, keeping SOUL.md, memory and skills while leaving .env and other secret files behind.",
  },
  "existing-subscriptions": {
    title: "Use Claude, Codex & Gemini Subscriptions in Self-Hosted Bots",
    description: "Run self-hosted AI Bots on the Claude, ChatGPT (Codex) and Gemini plans you already pay for, through T3 Code, with no per-token API bill and no Threebot account.",
  },
  "multi-provider-fallback": {
    title: "Route Bots Across Claude, Codex & Gemini With Fallback Chains",
    description: "Give each self-hosted Bot the Claude, Codex, Gemini or local model that suits it, add fallback chains for rate limits, and keep prompts cache-friendly.",
  },
  "phone-access": {
    title: "Use T3 Code Bots From Your Phone (Self-Hosted) — Threebot",
    description: "Chat with self-hosted T3 Code Bots from iPhone or Android as a Home Screen app over Tailscale or a Cloudflare Tunnel, with approvals and push alerts.",
  },
  "mobile-ios": {
    title: "iPhone & iPad Setup: Home Screen App & Push — Threebot Docs",
    description: "Install Threebot on iPhone or iPad as a Home Screen app with iOS 16.4+ Web Push, remote access over Tailscale or Cloudflare, and sharing from other apps.",
  },
  "mobile-android": {
    title: "Android Setup: Chrome App, Push & Share Sheet — Threebot Docs",
    description: "Install Threebot on Android as a Chrome WebAPK with push notifications, camera and file attachments, and the Share Sheet, over Tailscale or Cloudflare.",
  },
  "remote-connections": {
    title: "Remote Access, Linked Machines & Node Sync — Threebot Docs",
    description: "Compare remote access, T3 machine linking and node sync, then connect a phone, a second computer or a failover node step by step, with fixes for common errors.",
  },
  routines: {
    title: "Scheduled AI Routines on T3 Code — Threebot Docs",
    description: "Schedule recurring Bot work on T3 Code with natural-language schedules, quiet (pass) runs, fallback model chains, zero-token gate scripts and progress notes.",
  },
  "github-daily-digest": {
    title: "Daily GitHub Repo Digest Bot on T3 Code — Threebot Docs",
    description: "Schedule a read-only GitHub digest with Threebot on T3 Code. Get merged PRs, issues, failed checks and releases, with quiet days when nothing changes.",
  },
  themes: {
    title: "Themes, Custom CSS & VS Code Themes — Threebot Docs",
    description: "Install Open VSX themes, import VS Code theme JSON, add up to 100 KB of custom CSS, tune typography, tint chats per Bot, or match T3 Code's theme.",
  },
  "bot-avatars": {
    title: "Bot Avatars: Shapes, Colours & Drawings — Threebot Docs",
    description: "How a Bot sets its own look in .bot/bot.json: a named or hex colour, a built-in object avatar with a material, its own drawing, or an animated picture.",
  },
  "catalog-templates": {
    title: "MCP Store, Bot Templates & MCP Gateway — Threebot Docs",
    description: "Add curated MCP servers from the Threebot catalog, sign in once through T3 Labs MCP Gateway, share Bots as templates, and import OpenClaw or Hermes setups.",
  },
  mcp: {
    title: "MCP Servers on T3 Code: How Threebot Uses Them — Threebot Docs",
    description: "How Threebot manages the MCP servers T3 Code gives its agents: what it reads and writes in T3's own settings, harness by harness, without keeping a copy.",
  },
  harnesses: {
    title: "Harnesses: Claude Code, Codex, Pi & Antigravity — Threebot Docs",
    description: "How Threebot's tools and skills reach each harness: Codex, Claude Code, Grok Build, OpenCode, Pi and Antigravity, including the bridge Antigravity needs.",
  },
  "connected-apps": {
    title: "Connected Apps: Executor & Google OAuth — Threebot Docs",
    description: "How Bots reach email, calendar, Slack, GitHub and other apps through Executor, plus the Google Cloud steps to create the OAuth client Google sign-in needs.",
  },
  "home-server-routines": {
    title: "AI Routines 24/7 on a Mac mini, Home Server or TrueNAS",
    description: "Keep self-hosted AI Bots and their scheduled routines running around the clock on a Mac mini, a Linux home server or a TrueNAS box, with push alerts on your phone.",
  },
  "self-hosting": {
    title: "Self-Hosting Threebot: Install, Services & VPS — Threebot Docs",
    description: "Install, run and update Threebot next to T3 Code: background services, a Linux VPS or Docker setup, phone access, backups and keeping it off the public internet.",
  },
  "cloudflare-access": {
    title: "Sign In with Google via Cloudflare Access — Threebot Docs",
    description: "Put Threebot on your own domain behind Cloudflare Access and sign in with Google, with no password to type on your phone and a token check on every request.",
  },
  sandbox: {
    title: "Bot Isolation & Sandboxing — Threebot Docs",
    description: "What a Bot can read on your machine, why THREEBOT_SANDBOX_MODE does nothing, and what does keep Bots away from your files.",
  },
  vault: {
    title: "Vault: How Bots Use Logins & API Tokens — Threebot Docs",
    description: "Step by step: how a Bot signs in with a saved login, uses an API token without seeing it, and asks for a new password, token or key through the Vault.",
  },
  troubleshooting: {
    title: "Troubleshooting Threebot & T3 Code Setup — Threebot Docs",
    description: "Fix Threebot setup problems: Node.js, T3 Code, headless Linux and VPS servers, Windows and macOS services, remote access, push notifications and updates.",
  },
  architecture: {
    title: "Threebot Architecture: Gateway, T3 Code & SQLite — Threebot Docs",
    description: "How Threebot works: a React PWA and a thin Node gateway on top of T3 Code, with Bots as plain folders and SQLite for Projects, Rooms and routine history.",
  },
  "packaging-decision": {
    title: "Packaging Decision: Standalone Companion App — Threebot Docs",
    description: "Why Threebot stays a standalone companion app next to T3 Code rather than a T3 Code plugin or extension, and the trade-offs behind that decision.",
  },
  "external-memory": {
    title: "External Memory: Opt-In Retain (Webhook or MCP) — Threebot Docs",
    description: "Opt in to send finished Bot turns to your own memory service, such as Mem0 or Graphiti, over an HTTP webhook or MCP. It is off by default and previewed per Bot.",
  },
};

/** A guide's search title and description, curated in GUIDE_SEO or derived from its H1 and first paragraph. */
export function guideSeo(doc: DocDocument): { title: string; description: string } {
  return GUIDE_SEO[doc.slug] ?? { title: `${doc.title} — Threebot Docs`, description: doc.summary || `${doc.title} documentation for Threebot.` };
}
const OG_IMAGE = `${SITE_ORIGIN}/welcome/img/og.png?v=2`;

/**
 * The inline install box: both one-line installers with Copy buttons, the latest release and the home page's install
 * steps. Plain HTML, so crawlers and visitors without JavaScript see both commands; `img/install-box.js` turns them into
 * tabs and reports a copy through count.js (`install_copy`), which also counts the release link (`download`) and
 * `/#install` (`install_link`). Styles: `img/install-box.css`. One per page (its ids are fixed).
 */
export const INSTALL_BOX_HTML = `<aside class="ib" id="install-box" data-install-box aria-labelledby="ib-title">
  <div class="ib-head">
    <p class="ib-title" id="ib-title">Install Threebot</p>
    <p class="ib-sub">Free and open source. One command, and it sets up Node.js and T3 Code if they're missing.</p>
    <div class="ib-tabs" role="tablist" aria-label="Your system" data-ib-tabs hidden>
      <button type="button" role="tab" id="ib-tab-unix" aria-controls="ib-unix" aria-selected="true" data-ib-tab="unix">macOS / Linux</button>
      <button type="button" role="tab" id="ib-tab-win" aria-controls="ib-win" aria-selected="false" data-ib-tab="win">Windows</button>
    </div>
  </div>
  <div class="ib-cmd" id="ib-unix" data-ib-pane="unix"><small>macOS and Linux</small><div class="ib-line"><span class="ib-ps" aria-hidden="true">$</span><code>curl -fsSL ${SITE_ORIGIN}/install.sh | sh</code><button type="button" class="ib-copy" data-ib-copy hidden>Copy</button></div></div>
  <div class="ib-cmd" id="ib-win" data-ib-pane="win"><small>Windows (PowerShell)</small><div class="ib-line"><span class="ib-ps" aria-hidden="true">PS&gt;</span><code>irm ${SITE_ORIGIN}/install.ps1 | iex</code><button type="button" class="ib-copy" data-ib-copy hidden>Copy</button></div></div>
  <p class="ib-foot">Or <a href="${RELEASES_LATEST}" rel="noopener">download the latest release</a> (Windows installer included) &middot; <a href="/#install">All install options</a></p>
</aside>`;
/**
 * The header's "Quick install" pill: a plain link to the page's install box (`#install-box`, or a comparison page's
 * own `#install` section), so the command is one tap away on every page, above the fold. It is not counted itself;
 * a copy in the box is. "Install" alone on small phones. Styles: `img/install-box.css` (and `vs/vs.css`).
 */
export const quickInstallLink = (tone: "soft" | "ghost", href = "#install-box") =>
  `<a class="btn sm ${tone} qi" href="${href}" data-quick-install><span class="qi-long">Quick install</span><span class="qi-short">Install</span></a>`;
/**
 * The docs hub's FAQ: shown on the page and published as its FAQPage data from this one list, so the two never
 * differ (search engines want every FAQPage question visible on the page). `answer` is HTML.
 */
const DOCS_HUB_FAQ: ReadonlyArray<{ question: string; answer: string }> = [
  {
    question: "Do I need another AI subscription to use Threebot?",
    answer:
      "No. Threebot has no account or paid tier of its own. Your Bots use the AI plans already connected to T3 Code — or local models running on your hardware.",
  },
  {
    question: "How is Threebot different from T3 Code?",
    answer:
      "T3 Code is where threads, subagents, scheduled tasks, browser automation, and MCP tools execute. Threebot sits on top of T3 Code and gives you a focused messaging app: one or two persistent Bots per area of your life, each with a face, memory, vault, and phone access, orchestrating your other T3 threads.",
  },
  {
    question: "Where does my data live?",
    answer:
      "Everything stays on your own machine or server under <code>~/.threebot</code> — Bot configs, Markdown memory files, encrypted Vault entries, and your Projects board. Nothing is hosted by Threebot.",
  },
  {
    question: "Is Threebot made by the T3 Code team?",
    answer:
      "No. Threebot is an independent, MIT-licensed open-source project built on top of T3 Code. It is not affiliated with or endorsed by T3 Tools Inc.",
  },
  {
    question: "What operating systems are supported?",
    answer:
      "macOS, Linux, and Windows for the gateway (alongside T3 Code), plus any modern desktop browser, iOS, or Android phone via the installable PWA.",
  }
];

/** The docs hub's FAQPage node: DOCS_HUB_FAQ with each answer as plain text. */
function docsHubFaqJsonLd() {
  const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&mdash;/g, "—").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  return {
    "@type": "FAQPage",
    mainEntity: DOCS_HUB_FAQ.map(({ question, answer }) => ({
      "@type": "Question",
      name: question,
      acceptedAnswer: { "@type": "Answer", text: text(answer) },
    })),
  };
}

/** The stylesheet and script the install box needs, in the order they go in a page. */
export const INSTALL_BOX_CSS_TAG = `<link rel="stylesheet" href="/welcome/img/install-box.css" />`;
export const INSTALL_BOX_SCRIPT_TAG = `<script src="/welcome/img/install-box.js" defer></script>`;

/** A JSON-LD block. `<` is escaped so no string in it can close the script element. */
function jsonLdScript(data: unknown): string {
  return `<script type="application/ld+json">\n${JSON.stringify(data, null, 2).replace(/</g, "\\u003c")}\n</script>`;
}

/** Markdown inline text as plain text: link labels, code without backticks, no emphasis markers. */
function plainText(markdown: string): string {
  return markdown
    .replace(/!?\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s.,;:!?)])/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A guide's FAQ: under a `## FAQ` (or `## Frequently asked questions`) heading, each `### Question?` and the prose
 * under it, as plain text. Code blocks are left out of answers. No such heading gives no questions.
 */
export function extractFaq(markdown: string): Array<{ question: string; answer: string }> {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex((line) => /^##\s+(?:FAQ|Frequently asked questions)\s*$/i.test(line.trim()));
  if (start < 0) return [];
  const faq: Array<{ question: string; answer: string }> = [];
  let current: { question: string; body: string[] } | null = null;
  let inFence = false;
  const flush = () => {
    if (!current) return;
    const answer = plainText(current.body.join(" "));
    if (current.question && answer) faq.push({ question: current.question, answer });
    current = null;
  };
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^#{1,2}\s+/.test(trimmed)) break;
    const question = /^###\s+(.+)$/.exec(trimmed);
    if (question) {
      flush();
      current = { question: plainText(question[1]), body: [] };
      continue;
    }
    if (current && trimmed) current.body.push(trimmed.replace(/^(?:[-*+]|\d+[.)])\s+/, ""));
  }
  flush();
  return faq;
}

/** Structured data for one guide page: a TechArticle about Threebot, its breadcrumb, and an FAQPage when it has an FAQ. */
export function guideJsonLd(doc: DocDocument): Record<string, unknown> {
  const pageUrl = `${SITE_ORIGIN}/docs/${doc.slug}/`;
  const site = { "@type": "WebSite", name: "Threebot", url: `${SITE_ORIGIN}/` };
  const org = { "@type": "Organization", name: "Threebot", url: `${SITE_ORIGIN}/`, sameAs: ["https://github.com/swk-tools/threebot"] };
  const graph: Array<Record<string, unknown>> = [
    {
      "@type": "TechArticle",
      "@id": `${pageUrl}#article`,
      headline: doc.title.length > 110 ? `${doc.title.slice(0, 109).trimEnd()}…` : doc.title,
      description: guideSeo(doc).description,
      url: pageUrl,
      mainEntityOfPage: pageUrl,
      inLanguage: "en",
      articleSection: doc.category,
      isAccessibleForFree: true,
      image: OG_IMAGE,
      author: org,
      publisher: org,
      isPartOf: site,
      about: { "@id": `${SITE_ORIGIN}/#app` },
    },
    {
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Threebot", item: `${SITE_ORIGIN}/` },
        { "@type": "ListItem", position: 2, name: "Docs", item: `${SITE_ORIGIN}/docs/` },
        { "@type": "ListItem", position: 3, name: doc.title, item: pageUrl },
      ],
    },
  ];
  const faq = extractFaq(doc.content);
  if (faq.length > 0) {
    graph.push({
      "@type": "FAQPage",
      "@id": `${pageUrl}#faq`,
      mainEntity: faq.map(({ question, answer }) => ({ "@type": "Question", name: question, acceptedAnswer: { "@type": "Answer", text: answer } })),
    });
  }
  return { "@context": "https://schema.org", "@graph": graph };
}

export type SyncPaths = {
  docsDir?: string;
  welcomeDir?: string;
  version?: string;
  /** Where `vX.Y.Z.md` release notes live (default `release-notes/`). */
  releaseNotesDir?: string;
};

export type GeneratedFile = {
  /** Posix-style path relative to `welcomeDir` (e.g. `llms.txt`, `docs/mobile-ios/index.html`). */
  relPath: string;
  content: string;
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function headingId(text: string, seen: Map<string, number>): string {
  const base = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "") || "section";
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count + 1}`;
}

/** Rewrite Markdown link targets into safe site/GitHub URLs. */
function resolveDocHref(rawHref: string, knownSlugs: ReadonlySet<string>): string {
  const href = rawHref.trim();
  if (!href) return "#";
  if (/^https?:\/\//i.test(href) || href.startsWith("/") || href.startsWith("#")) return href;
  // Relative parent repo file like `../PRIVACY.md` or `../SECURITY.md#section`
  if (href.startsWith("../")) {
    const clean = href.replace(/^\.\.\//, "");
    if (/^[A-Za-z0-9._/-]+(?:#[A-Za-z0-9._-]+)?$/.test(clean)) return `${REPO_BLOB_BASE}/${clean}`;
    return "#";
  }
  const [filePart, hashPart] = href.split("#", 2);
  if (/\.md$/i.test(filePart)) {
    const slug = path.posix.basename(filePart).slice(0, -3).toLowerCase();
    if (knownSlugs.has(slug)) {
      return hashPart ? `/docs/${slug}/#${hashPart}` : `/docs/${slug}/`;
    }
    return `${REPO_BLOB_BASE}/docs/${filePart}${hashPart ? `#${hashPart}` : ""}`;
  }
  return "#";
}

function renderInlineMarkdown(raw: string, knownSlugs: ReadonlySet<string>): string {
  // Stash inline code spans behind placeholders so bold/italic/links can wrap `code` safely.
  const codeSpans: string[] = [];
  const withPlaceholders = raw.replace(/`([^`]+)`/g, (_m, code: string) => {
    const idx = codeSpans.push(`<code>${escapeHtml(code)}</code>`) - 1;
    return `\u0000CODE${idx}\u0000`;
  });

  let out = "";
  let cursor = 0;
  const linkRe = /\[([^\]]+)\]\(([^)]+)\)/g;
  for (const match of withPlaceholders.matchAll(linkRe)) {
    const start = match.index ?? 0;
    out += formatProse(withPlaceholders.slice(cursor, start));
    const label = formatProse(match[1]);
    const href = resolveDocHref(match[2], knownSlugs);
    const external = /^https?:\/\//i.test(href);
    out += `<a href="${escapeHtml(href)}"${external ? ' rel="noopener"' : ""}>${label}</a>`;
    cursor = start + match[0].length;
  }
  out += formatProse(withPlaceholders.slice(cursor));
  return out.replace(/\u0000CODE(\d+)\u0000/g, (_m, index: string) => codeSpans[Number(index)] ?? "");
}

function formatProse(text: string): string {
  let escaped = escapeHtml(text);
  escaped = escaped.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  escaped = escaped.replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s.,;:!?)])/g, "$1<em>$2</em>");
  return escaped;
}

type TocItem = { level: 2 | 3; id: string; text: string };

/** Convert a canonical Threebot Markdown doc into clean, accessible HTML + TOC entries + optional leading lede. */
function renderMarkdownToHtml(markdown: string, knownSlugs: ReadonlySet<string>): { ledeHtml: string; html: string; toc: TocItem[] } {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  const toc: TocItem[] = [];
  const seenIds = new Map<string, number>();

  let i = 0;
  let skippedH1 = false;
  let ledeHtml = "";
  let passedFirstBlock = false;

  const isTableSeparator = (line: string) => /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
  const splitTableRow = (line: string) =>
    line
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((cell) => cell.trim());

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Skip the document's opening H1 (rendered in the page hero header).
    if (!skippedH1 && /^#\s+/.test(trimmed)) {
      skippedH1 = true;
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      out.push("<hr />");
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (fence) {
      const marker = fence[1][0];
      const len = fence[1].length;
      const lang = fence[2].trim().replace(/[^a-zA-Z0-9_-]/g, "");
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const closeRe = new RegExp(`^\\s*${marker}{${len},}\\s*$`);
        if (closeRe.test(lines[i])) {
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      const cls = lang ? ` class="language-${escapeHtml(lang)}"` : "";
      out.push(`<pre><code${cls}>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    // Headings (H2–H4)
    const heading = /^(#{2,4})\s+(.+)$/.exec(trimmed);
    if (heading) {
      const level = heading[1].length;
      const rawText = heading[2].trim();
      const plainText = rawText.replace(/`([^`]+)`/g, "$1").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1");
      const id = headingId(plainText, seenIds);
      if (level === 2 || level === 3) {
        toc.push({ level, id, text: plainText });
      }
      out.push(`<h${level} id="${escapeHtml(id)}">${renderInlineMarkdown(rawText, knownSlugs)}</h${level}>`);
      i += 1;
      continue;
    }

    // Blockquote / callout
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      out.push(`<div class="callout"><p>${renderInlineMarkdown(quoteLines.join(" "), knownSlugs)}</p></div>`);
      continue;
    }

    // GFM Table
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(lines[i]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInlineMarkdown(h, knownSlugs)}</th>`).join("")}</tr></thead>`;
      const tbody = `<tbody>${rows
        .map((row) => `<tr>${headers.map((_, col) => `<td>${renderInlineMarkdown(row[col] ?? "", knownSlugs)}</td>`).join("")}</tr>`)
        .join("")}</tbody>`;
      out.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // Unordered or ordered list (supports nested sub-bullets cleanly as continuation text or nested ul)
    const ulMatch = /^[-*+]\s+(.+)$/.exec(trimmed);
    const olMatch = /^\d+[.)]\s+(.+)$/.exec(trimmed);
    if (ulMatch || olMatch) {
      const tag = olMatch ? "ol" : "ul";
      const itemRe = olMatch ? /^(\s*)\d+[.)]\s+(.+)$/ : /^(\s*)[-*+]\s+(.+)$/;
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i];
        const curTrim = cur.trim();
        if (!curTrim) {
          i += 1;
          break;
        }
        const m = itemRe.exec(cur);
        if (m && m[1].length < 2) {
          const itemChunks = [renderInlineMarkdown(m[2].trim(), knownSlugs)];
          i += 1;
          // Consume indented continuation lines, nested bullets, or indented fenced code blocks.
          while (i < lines.length) {
            const next = lines[i];
            const nextTrim = next.trim();
            if (!nextTrim) {
              // Peek to see if indented continuation follows the blank line.
              if (i + 1 < lines.length && /^\s{2,}/.test(lines[i + 1])) {
                i += 1;
                continue;
              }
              break;
            }
            if (!/^\s{2,}/.test(next)) break;
            const nestedFence = /^(`{3,}|~{3,})(.*)$/.exec(nextTrim);
            if (nestedFence) {
              const marker = nestedFence[1][0];
              const len = nestedFence[1].length;
              const codeLines: string[] = [];
              i += 1;
              while (i < lines.length) {
                const closeRe = new RegExp(`^\\s*${marker}{${len},}\\s*$`);
                if (closeRe.test(lines[i])) {
                  i += 1;
                  break;
                }
                codeLines.push(lines[i].replace(/^\s{2}/, ""));
                i += 1;
              }
              itemChunks.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
              continue;
            }
            const subBullet = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(nextTrim);
            if (subBullet) {
              itemChunks.push(`<div class="sub-item">• ${renderInlineMarkdown(subBullet[1].trim(), knownSlugs)}</div>`);
            } else {
              itemChunks.push(` ${renderInlineMarkdown(nextTrim, knownSlugs)}`);
            }
            i += 1;
          }
          items.push(`<li>${itemChunks.join("")}</li>`);
        } else {
          break;
        }
      }
      out.push(`<${tag}>${items.join("")}</${tag}>`);
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i].trim();
      if (!cur) break;
      if (
        /^#{1,6}\s+/.test(cur)
        || /^(`{3,}|~{3,})/.test(cur)
        || /^>/.test(cur)
        || /^(?:---+|\*\*\*+|___+)$/.test(cur)
        || /^[-*+]\s+/.test(cur)
        || /^\d+[.)]\s+/.test(cur)
        || (cur.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    if (paraLines.length > 0) {
      const rendered = renderInlineMarkdown(paraLines.join(" "), knownSlugs);
      if (!passedFirstBlock && out.length === 0 && !ledeHtml) {
        ledeHtml = rendered;
        passedFirstBlock = true;
      } else {
        passedFirstBlock = true;
        out.push(`<p>${rendered}</p>`);
      }
    } else {
      i += 1;
    }
  }

  return { ledeHtml, html: out.join("\n"), toc };
}

/** Generate `web/public/welcome/llms.txt` directly from canonical `docs/`. */
export function renderLlmsTxt(docs: readonly DocDocument[], version: string): string {
  const guideLines = docs.map(
    (doc) => `- [${doc.title}](${SITE_ORIGIN}/docs/${doc.slug}/) ([source](${REPO_BLOB_BASE}/${doc.sourceFile})): ${doc.summary}`,
  );

  return `# Threebot

> Threebot is an open-source, self-hosted personal AI agents app built on T3 Code. Think Grok Bot, but you host it on your own machine and run it on the AI subscriptions or local models you already pay for. It is a free, MIT-licensed Grok Bot alternative and a T3 Code–native OpenClaw alternative.

Threebot turns long-lived [T3 Code](https://t3.codes) threads into personal AI agents ("Bots") you message from a phone or desktop PWA. Each Bot is a real T3 Code thread with a face, persistent Markdown memory, standing instructions, skills, scheduled routines, an encrypted login vault, connected apps, and the ability to run subagents and other T3 threads, on this machine or on others you link.

Threebot does not sell AI subscriptions or host your data. Everything runs on your own machine or server using the providers T3 Code already has, with $0 markup.

## Key facts

- **Category:** Open-source, self-hosted personal AI agents app (messaging PWA + Node gateway on top of T3 Code)
- **Latest version:** ${version} (see https://github.com/swk-tools/threebot/releases/latest)
- **License:** MIT (independent project, not affiliated with or endorsed by T3 Tools Inc.)
- **Price:** Free. No Threebot account or paid tier; you use your existing AI subscriptions or local models
- **Website:** ${SITE_ORIGIN}/
- **Repository:** https://github.com/swk-tools/threebot
- **Requirements:** T3 Code 0.1.6+ with a signed-in provider (auto-installable during setup), and Node.js 22.18+ (bundled in the Windows installer)
- **Supported AI providers & harnesses:** Anything T3 Code runs: Claude, Codex, Cursor, Grok Build, OpenCode, Antigravity (Gemini), Muse Code, Pi, fx, Hermes and other ACP agents, and local models such as Ollama
- **Storage:** Bots stay plain folders under \`~/.threebot\` (config, Markdown memory, instructions, library). Projects, Rooms, routine history, and the action audit log use a built-in SQLite database (\`node:sqlite\`, WAL mode)

## Highlights

- **Bots are T3 threads:** Create a Bot (14 shapes, 11 colours, or Petdex animated avatars); it opens as a long-lived T3 Code thread wearing the same face. Open it in T3 Code any time and keep going.
- **Always-current local docs & \`threebot_docs\` MCP:** Every running Threebot build bundles its matching Markdown docs offline at \`/api/docs\` and exposes the read-only \`threebot_docs\` MCP tool so Bots answer setup, mobile, MCP, routine, and troubleshooting questions accurately.
- **Markdown memory + \`memory_search\`:** Per-Bot \`MEMORY.md\` plus shared memory, editable in the Memory tab with snapshot budget warnings and read-only \`memory_search\`.
- **Routines:** Natural-language schedules, quiet \`(pass)\` runs, Fallback Model Chains (up to 6 models / 3 provider families), Zero-Token Gate Scripts, progress notes, and inline editing.
- **Themes & customizability:** Open VSX theme browser, VS Code Theme JSON import, up to 100 KB sanitized custom CSS, typography/density, per-Bot accent tinting, and Match T3 Code theme.
- **Settings → Apps, public catalog & Bot Templates:** One Settings → Apps screen (Connected and Browse) for hosted and MCP apps; Official Verified HTTP OAuth and reviewed Community stdio servers from \`swk-tools/threebot-catalog\`, browsable at ${SITE_ORIGIN}/catalog/ with 18 brand logos, shareable card links and community submissions; \`threebot-template-v2\` sharing (Share as Template → Submit to threebot.dev/catalog); and importers for MCP configs, sessions, OpenClaw, and Hermes Agent (\`~/.hermes\` plus every profile), bringing over only the Bots you pick with whole skill folders.
- **Skills sync across harnesses:** Each Bot keeps skills in a canonical \`.bot/skills/\` folder projected into Claude, Codex, Antigravity, and Pi. Details → Skills shows where each skill comes from, with per-Bot switches for managed and inherited skills.
- **Reviewed drafts, revert & the browser beside chat:** Choose **Send to…** (or let a Bot draft one) to edit a message and its recipient before a Bot hands it to another Bot, email or SMS; revert a conversation to just before one of your messages where the provider supports rollback; and watch the Bot's browser in a resizable Computer panel beside chat, with a pinned tab.
- **Mobile PWA (iOS & Android):** Installable Home Screen PWA / Chrome WebAPK with Web Push deep links, camera/photo/file attachments, PWA Share Target, and phone MCP OAuth PKCE flow.
- **Remote access & security hardening:** One-click Tailscale (\`*.ts.net\`, \`TAILSCALE_SOCKET\`, \`svc:threebot\`), Cloudflare Tunnel, Cloudflare Access with Google sign-in, scoped revocable Bot MCP tokens, and SHA-256-verified one-click updates (Windows \`.exe\` included), with automatic rollback for macOS and Linux installs.
- **Release cadence:** Since Dec 14, 2026, at most one Stable release a day (urgent security fixes excepted) and opt-in Nightly builds every 4 hours from \`main\` when new commits land, published as GitHub Immutable Releases. Switch channels in **Settings → Updates**.
- **On Nightly now, next in Stable:** Backup model failover for Bot turns and routine runs, opt-in external memory retain (HTTP webhook or MCP, off by default, previewed per Bot), and per-skill and per-memory picks in the Hermes and OpenClaw importers.
- **Multi-machine, Rooms, Needs You & Vault:** Multi-Bot Rooms, unified Needs You attention inbox, \`Cmd+K\` command palette, AES-256-GCM encrypted Vault, and connected apps via [Executor](https://executor.sh).

## Install

macOS and Linux:

\`\`\`sh
curl -fsSL ${SITE_ORIGIN}/install.sh | sh
threebot up
\`\`\`

Windows (PowerShell), or download \`Threebot-Setup-<version>.exe\` from https://github.com/swk-tools/threebot/releases/latest:

\`\`\`powershell
irm ${SITE_ORIGIN}/install.ps1 | iex
threebot up
\`\`\`

Threebot listens on \`http://127.0.0.1:3780\` by default.

## Common tasks

- [Use T3 Code from your phone with a self-hosted Bot](${SITE_ORIGIN}/docs/phone-access/): Scan the QR code from Get Threebot for mobile (Tailscale, a Cloudflare link or your own domain), add the app to your Home Screen, turn on push, then chat, approve tool calls and answer questions from your phone while the agents run on your computer.
- [Remote connections: phone access, linked machines and node sync](${SITE_ORIGIN}/docs/remote-connections/): Compare the three ways Threebot connects to other devices (remote access over Tailscale or a Cloudflare link, T3 machine linking with direct or linked routes, and Threebot node sync & failover), with per-device walkthroughs for a phone, a Mac + Windows PC and two Threebot nodes, a glossary, and fixes for HTTP 502 and HTTPS certificate problems.
- [Schedule a daily GitHub repo digest with a self-hosted Bot](${SITE_ORIGIN}/docs/github-daily-digest/): A copyable read-only routine prompt that lists merged pull requests, new issues, failed CI runs and releases each weekday, with an example digest, quiet \`(pass)\` days, an optional zero-token gate script, and the permissions and limits that apply.
- [Use your existing Claude, Codex & Gemini subscriptions with self-hosted bots](${SITE_ORIGIN}/docs/existing-subscriptions/): Sign in to Claude, ChatGPT (Codex), Gemini (Antigravity) or other providers in T3 Code and run self-hosted Bots on those plans with no per-token API bill, plus backup models, Fallback Model Chains across providers, and what stays on your machine.
- [Route self-hosted AI Bots across Claude, Codex, Gemini and local models](${SITE_ORIGIN}/docs/multi-provider-fallback/): Give each Bot or routine its own model, add a backup model and Fallback Model Chains (up to 6 models from 3 providers) for rate limits and used-up plans, and keep prompts short and cache-friendly with a small MEMORY.md and fresh-session routines.
- [Run scheduled AI routines 24/7 on a Mac mini, home server, or TrueNAS](${SITE_ORIGIN}/docs/home-server-routines/): Keep Threebot and T3 Code running as a background service on an always-on Mac mini, Linux box or TrueNAS VM, then schedule routines in their own conversation (\`freshSession\`) with Zero-Token Gate Scripts, fallback chains and phone push alerts.

## Comparisons

- [Threebot vs Grok Bot](${SITE_ORIGIN}/vs/grok-bot/): Self-hosted, open-source Grok Bot alternative. Your machine instead of xAI's cloud, your own subscriptions (including Grok via Grok Build) instead of one vendor's models, MIT instead of closed source.
- [Threebot vs OpenClaw](${SITE_ORIGIN}/vs/openclaw/): Both are open-source and self-hosted. OpenClaw runs its own gateway and agent runtime; Threebot has none of its own, so every Bot is a real T3 Code thread with T3's providers, subagents, browser and linked machines.

## Hermes Agent

- [Threebot for Hermes (standalone GUI)](${SITE_ORIGIN}/hermes/): Connect 1..N existing \`hermes gateway\` instances (including \`/p/<profile>\` profiles) to Threebot with zero T3 Code dependencies (currently on the \`feat/hermes-client\` branch, tracked in #316; set a password and leave Tailscale off there: that branch lacks the December 17 security fixes): live streaming, interactive approval & clarify cards, fallback cards, model picker, phone PWA + push, and local read-only discovery (\`~/.hermes\` / \`~/.hermes/profiles/*\`, never opening \`state.db\`).
- [Migrate from Hermes Agent (agent guide)](${SITE_ORIGIN}/docs/migrate-from-hermes/): Prefer moving from Hermes into T3 Code-backed Threebot instead? Exact file-by-file mapping and a step-by-step checklist an agent can run end to end, including \`SOUL.md\`, memories, skills, profiles, cron jobs → Routines, and \`mcp_servers\` → Settings → Apps without copying \`.env\` secrets.

## Documentation & guides

- [Full text for LLMs](${SITE_ORIGIN}/llms-full.txt): Everything on this site and every canonical guide from \`docs/\` in one Markdown file
- [Landing page](${SITE_ORIGIN}/): Product overview, live demos, launch film and FAQ
- [Catalog](${SITE_ORIGIN}/catalog/): Browseable directory of every curated MCP connector (Official Verified remote HTTP + OAuth, Reviewed Community stdio) and Bot template (\`threebot-template-v2\`) from [swk-tools/threebot-catalog](https://github.com/swk-tools/threebot-catalog), with copyable configs, downloadable templates, and a GitHub-native Submit to Catalog form (PR or issue). Machine-readable index: ${SITE_ORIGIN}/catalog/index.json (\`threebot-catalog-v1\`)
- [Roadmap](${SITE_ORIGIN}/roadmap/): Upcoming features (Soon™) and chronological release history
- [Public stats](${SITE_ORIGIN}/stats/): Daily AI lab share (Anthropic, OpenAI, Google, Z.ai, DeepSeek, xAI and other) and OS and CPU share from self-hosted installs that opted in to anonymous usage stats, refreshed every 4 hours. Aggregates only, with no install IDs or model names; machine-readable at ${SITE_ORIGIN}/stats/data.json
- [Documentation hub](${SITE_ORIGIN}/docs/): Overview, install steps, comparisons, FAQ, and all guides
- [README](${REPO_BLOB_BASE}/README.md): Project overview, screenshots, and quick start
${guideLines.join("\n")}
- [Security](${REPO_BLOB_BASE}/SECURITY.md): Autonomy model, prompt-injection guard, and Always Ask rules
- [Privacy](${REPO_BLOB_BASE}/PRIVACY.md): Local-first posture and opt-in anonymous usage stats
`;
}

/** Generate `web/public/welcome/llms-full.txt` directly from canonical `docs/`. */
export function renderLlmsFullTxt(docs: readonly DocDocument[], version: string): string {
  const renderedGuides = docs
    .map((doc) => {
      // Demote headings inside each guide by two levels so the combined Markdown stays well-nested.
      const demoted = doc.content
        .replace(/^#\s+.+\n*/u, "")
        .replace(/^(#{2,4})\s+/gmu, (_m, hashes: string) => `${"#".repeat(Math.min(6, hashes.length + 2))} `)
        .trim();
      return `### ${doc.title}\n\n- Slug: \`${doc.slug}\`\n- Category: ${doc.category}\n- Web URL: ${SITE_ORIGIN}/docs/${doc.slug}/\n- Source: \`${doc.sourceFile}\`\n\n${demoted}`;
    })
    .join("\n\n---\n\n");

  return `# Threebot — full text

> Threebot is an open-source, self-hosted personal AI agents app built on T3 Code. Think Grok Bot, but you host it on your own machine and run it on the AI subscriptions or local models you already pay for. Every Bot is a real T3 Code thread. Free, MIT licensed, $0 markup.

- Website: ${SITE_ORIGIN}/
- Catalog (MCP connectors & Bot templates): ${SITE_ORIGIN}/catalog/ (source: https://github.com/swk-tools/threebot-catalog, index: ${SITE_ORIGIN}/catalog/index.json)
- Roadmap: ${SITE_ORIGIN}/roadmap/
- Public stats (opt-in usage stats, aggregates only): ${SITE_ORIGIN}/stats/ (data: ${SITE_ORIGIN}/stats/data.json)
- Docs: ${SITE_ORIGIN}/docs/
- Short summary: ${SITE_ORIGIN}/llms.txt
- Repository: https://github.com/swk-tools/threebot
- Latest release: https://github.com/swk-tools/threebot/releases/latest (${version})
- License: MIT. Threebot is an independent project, not affiliated with or endorsed by T3 Tools Inc., xAI, OpenClaw, or Nous Research.

---

## 1. Overview

### What is Threebot?

Threebot is a self-hosted messaging app (an installable PWA for phone and desktop) plus a small Node gateway that turns long-lived [T3 Code](https://t3.codes) threads into personal AI agents called **Bots**.

Instead of opening a new coding session for every task, you keep one or two Bots for each part of your life (shipping code, triaging email, watching the money, reading the news, running the house). Each Bot has:

- a face (14 shapes and 11 colours, a drawn object, or a Petdex animated avatar),
- persistent Markdown memory and standing instructions,
- skills, MCP servers and connected apps,
- scheduled routines with Fallback Model Chains and Zero-Token Gate Scripts,
- an encrypted vault for its logins,
- offline bundled documentation via \`threebot_docs\`,
- a place on your phone, with push notifications, Share Target, and approvals.

Every Bot is a normal T3 Code thread in its own T3 project. You can open it in T3 Code at any time, read its whole tool history, and keep going there.

### Who is it for?

People who already use T3 Code (or want to) and would like personal AI agents that run on their own machine, on the AI subscriptions they already pay for, with nothing hosted by someone else.

### What does it cost?

Threebot is free and MIT-licensed. It has no account, no paid tier and no markup. Bots use the providers you already signed into in T3 Code, or local models.

---

## 2. Comparisons

### Threebot vs Grok Bot

Full page: ${SITE_ORIGIN}/vs/grok-bot/

**Short answer:** Threebot is a free, open-source, self-hosted alternative to Grok Bot: personal AI agents you message from your phone or desktop, running on your own machine instead of a vendor's cloud. Each Bot is a real T3 Code thread that runs on the AI subscriptions you already pay for (Claude, Codex, Gemini, even Grok through Grok Build) or on local models, with $0 markup and MIT-licensed code.

| | Threebot | Grok Bot |
|---|---|---|
| Hosting | Self-hosted on your own Mac, Linux or Windows machine, or a server you run | Hosted by xAI |
| Install | One command or a Windows \`.exe\`; Node and T3 Code set up for you, then a 1–3 step first run | Sign up for xAI's hosted service |
| Pricing | Free; $0 markup on the subscriptions you already have, or local models | Set by xAI |
| Models | Anything T3 Code runs: Claude, Codex, Cursor, Grok Build, OpenCode, Gemini via Antigravity, Pi, Hermes and other ACP agents, Ollama | xAI's Grok models |
| Memory | Plain Markdown files on your disk, searchable with \`memory_search\` | Kept in xAI's service |
| Apps & skills | One Settings → Apps, a public catalog of 18 brand-logo connectors and Bot templates, skills in \`.bot/skills/\` synced to Claude, Codex, Antigravity and Pi with per-Bot switches | Integrations chosen by xAI |
| Control | Review and edit a message before a Bot sends it to another Bot, email or SMS; revert to before one of your messages where the provider supports it; watch the Bot's browser beside chat | What xAI's app allows |
| Logins | Encrypted Vault on your machine; Bots fill logins without seeing the password | Connected through xAI's service |
| Visuals & usage | Live interactive HTML and Mermaid visualizations, plus a Usage Dashboard | What xAI's app shows |
| Look & language | T3-parity theme engine with Open VSX themes, 8 built-in languages | xAI's app design |
| Phone | Installable PWA (iOS & Android) with push, Share Target, and approvals over Tailscale or Cloudflare; beta Android and iPhone companions | xAI's own app |
| Multi-machine | Bots start T3 threads and subagents on any machine linked in T3 Code | Works from xAI's cloud |
| Updates | SHA-256-verified one-click updates (Windows \`.exe\` included), automatic rollback on macOS and Linux, opt-in Nightly every 4 hours | Updated by xAI |
| License | MIT open source | Closed source |

### Threebot vs OpenClaw

Full page: ${SITE_ORIGIN}/vs/openclaw/

**Short answer:** Threebot and OpenClaw are both open-source, self-hosted personal AI agents, but Threebot has no agent runtime of its own: every Threebot Bot is a real T3 Code thread. So it reuses everything T3 Code already does (your subscriptions, subagents, browser, secure requests and linked machines), and you can open any Bot in T3 Code and keep going.

| | Threebot | OpenClaw |
|---|---|---|
| Agent runtime | None of its own; every Bot is a long-lived T3 Code thread | Its own gateway and agent runtime |
| Hosting | Self-hosted next to T3 Code | Self-hosted |
| Install | One command or a Windows \`.exe\`; Node and T3 Code set up for you, then a 1–3 step first run | Its own installer and onboarding |
| Models | Anything T3 Code runs, with the subscriptions you already signed into | The model providers you configure in OpenClaw |
| Pricing | Free, $0 markup | Free; you pay your model providers |
| Work it can do | Starts T3 threads, worktrees and subagents, with T3's browser, MCP servers and skills | OpenClaw's own tools, skills and sessions |
| Apps & catalog | One Settings → Apps, a public catalog of 18 brand-logo connectors and Bot templates, skills synced across harnesses | Its own skills and plugins |
| Memory | Per-Bot \`MEMORY.md\` plus shared memory, searchable with \`memory_search\`; opt-in external memory retain on Nightly | Files in its own workspace |
| Control | Review and edit a message before a Bot sends it to another Bot, email or SMS; revert to before one of your messages where the provider supports it | Depends on its runtime and each chat app |
| Where you talk | Its own installable phone and desktop app with push, approvals and a Needs You inbox | Chat apps such as WhatsApp, Telegram, Slack and Discord, plus its control UI |
| Moving over | Built-in OpenClaw and Hermes importers (\`SOUL.md\`, memory, whole skill folders) for the Bots you pick, previewed first | Your workspace stays plain files |
| Multi-machine | Any machine linked in T3 Code | Devices paired to its gateway |
| Updates | SHA-256-verified one-click updates (Windows \`.exe\` included), automatic rollback on macOS and Linux, opt-in Nightly every 4 hours | Its own update process |
| License | MIT | Open source (MIT) |

### Threebot for Hermes (standalone GUI & migration)

Standalone GUI: ${SITE_ORIGIN}/hermes/ · Migration guide: ${SITE_ORIGIN}/docs/migrate-from-hermes/

**Standalone Hermes GUI (zero T3 Code required):** Tracked in #316 (\`feat/hermes-client\`; set a password and leave Tailscale off there: that branch lacks the December 17 security fixes), Threebot connects to 1..N existing \`hermes gateway\` instances (including multiplexed \`/p/<profile>\` profiles) with zero T3 Code dependencies: live streaming, interactive approval & clarify cards, fallback cards, model picker, phone PWA + push, and local read-only discovery (\`~/.hermes\` / \`~/.hermes/profiles/*\`, never opening \`state.db\`).

**Migrating into T3 Code-backed Threebot:** Prefer migrating instead? Threebot's Import from existing agents dialog has a Hermes tab. Point it at \`~/.hermes\` and it previews your default Hermes agent and every \`~/.hermes/profiles/<name>\` profile as Bots: \`SOUL.md\` becomes the Bot's instructions, \`memories/MEMORY.md\` and \`USER.md\` come over as memory, and \`skills/\` (including Hermes' category folders) come over as skills. \`.env\`, \`auth.json\`, \`config.yaml\` and \`state.db\` are never read; add the keys you still need to the Vault. Cron jobs become Routines and \`mcp_servers\` go to Settings → Apps (the agent guide has the exact steps).

---

## 3. Install

Prerequisites: [T3 Code](https://t3.codes/) 0.1.6 or later (auto-installable during setup) with at least one provider signed in, and Node.js 22.18 or newer (bundled in the Windows installer).

macOS and Linux:

\`\`\`sh
curl -fsSL ${SITE_ORIGIN}/install.sh | sh
threebot up
\`\`\`

Windows (PowerShell):

\`\`\`powershell
irm ${SITE_ORIGIN}/install.ps1 | iex
threebot up
\`\`\`

Or download \`Threebot-Setup-<version>.exe\` (one click, no admin prompt, Node bundled) or the portable \`Threebot-<version>-win64.zip\` from https://github.com/swk-tools/threebot/releases/latest.

---

## 4. FAQ

**What is Threebot?**
An open-source, self-hosted personal AI agents app built on T3 Code. It gives a long-lived T3 Code thread a face, persistent Markdown memory, scheduled routines, an encrypted login vault, connected apps and a place on your phone.

**Is Threebot a Grok Bot alternative?**
Yes. It is a free, open-source, self-hosted alternative to Grok Bot that runs on your own machine and the AI subscriptions or local models you already have, with $0 markup. See ${SITE_ORIGIN}/vs/grok-bot/.

**Is Threebot an OpenClaw alternative?**
Yes, especially if you use T3 Code: every Threebot Bot is a real T3 Code thread rather than a session in a separate runtime. You can also import existing OpenClaw workspaces directly into Threebot. See ${SITE_ORIGIN}/vs/openclaw/.

**Can I use Threebot with Hermes Agent (standalone GUI or migration)?**
Yes, two ways. To connect 1..N existing \`hermes gateway\` instances to Threebot as a standalone GUI with zero T3 Code required, follow ${SITE_ORIGIN}/hermes/ (currently on \`feat/hermes-client\`, tracked in #316; set a password and leave Tailscale off there: that branch lacks the December 17 security fixes). To migrate a Hermes Agent home (\`~/.hermes\` and every profile in \`~/.hermes/profiles\`) into T3 Code-backed Threebot Bots without reading \`.env\` or other secrets, use the built-in Hermes importer or point your agent at ${SITE_ORIGIN}/docs/migrate-from-hermes/.

**Can I use T3 Code from my phone?**
Yes. Threebot runs next to T3 Code on your computer and serves a phone app (iOS Home Screen PWA or Android WebAPK) for your Bots over Tailscale, a Cloudflare link or your own domain with Cloudflare Access. Open **Get Threebot for mobile** in the account menu, scan the QR code, add it to your Home Screen and turn on push notifications. See ${SITE_ORIGIN}/docs/phone-access/.

**Can a Bot send me a daily GitHub repo digest?**
Yes. Ask any Bot for a routine in its own conversation that reads your repository each weekday through the GitHub app or the \`gh\` CLI and lists merged pull requests, new issues, failed CI runs and releases. The prompt is read-only, it uses your own GitHub sign-in, and quiet days end with \`(pass)\` so no notification is sent. See ${SITE_ORIGIN}/docs/github-daily-digest/.

**Do I need another AI subscription?**
No. Bots run on the providers you already use with T3 Code, or on local models. Threebot has no account of its own.

**Can I use my existing Claude, ChatGPT (Codex) or Gemini subscription instead of an API key?**
Yes. Sign in to each provider in T3 Code (first-run setup or **+ Add provider** in the model picker) with the account that holds your plan, and T3 Code runs that provider's own harness (Claude Code, Codex, Antigravity) with your sign-in, so there is no per-token API bill from Threebot. Plan limits still apply; a backup model and per-routine Fallback Model Chains move work to another provider when one runs out. See ${SITE_ORIGIN}/docs/existing-subscriptions/.

**Can Threebot switch to another AI provider when my subscription hits its limit?**
Yes. A Bot's chat turn continues once on your backup model, and a routine moves along its Fallback Model Chain (up to 6 models from up to 3 providers, a local model included) to the next model, never one it already tried. See ${SITE_ORIGIN}/docs/multi-provider-fallback/.

**Can Threebot run scheduled routines 24/7 on a Mac mini, home server or TrueNAS?**
Yes. Install it on an always-on machine (a Mac mini with sleep turned off, a Linux server with systemd linger, or a Linux VM on TrueNAS) and \`threebot up\` installs a background service. Routines run in their own conversation (\`freshSession\`), Zero-Token Gate Scripts skip quiet runs without starting a model, and per-routine push alerts reach your phone. See ${SITE_ORIGIN}/docs/home-server-routines/.

**Where does my data live?**
On your own machine or server under \`~/.threebot\`: Bot folders with Markdown memory, encrypted Vault entries, and the local SQLite database for Projects, Rooms, routine history and the audit log. Nothing is hosted by Threebot.

**How often does Threebot ship?**
Since Dec 14, 2026, Stable releases ship at most once a day (urgent security fixes excepted), and opt-in Nightly builds are published every 4 hours from \`main\` whenever new commits have landed. New releases are GitHub Immutable Releases, every update is checked against its SHA-256 sums, macOS and Linux installs roll back automatically if the new build fails to start, and you switch channels in **Settings → Updates**. See ${SITE_ORIGIN}/roadmap/ for what shipped and what's next.

**How do Bots access up-to-date Threebot documentation?**
Every Threebot installation bundles its canonical \`docs/\` offline at \`GET /api/docs\` and exposes the read-only \`threebot_docs\` MCP tool on the \`bot\` server, so Bots can search and read the exact docs for the running version.

---

## 5. Canonical Guides (synced from \`docs/\`)

${renderedGuides}
`;
}

const SHARED_DOCS_CSS = `@font-face { font-family: "Rubik"; font-style: normal; font-weight: 300 900; font-display: swap; src: url("/welcome/fonts/rubik.woff2") format("woff2"); }
:root {
  --bg: #0b0a12; --side: #0e0c17; --chat: #131122; --raise: #1a1729; --elev: #211d33;
  --fg: #f2f0fb; --muted: #f2f0fbb8; --faint: #f2f0fb6e; --line: #f2f0fb14; --line-strong: #f2f0fb26;
  --pill: #f2f0fb; --pill-fg: #121020; --pill-soft: #f2f0fb1f; --card: #f2f0fb0a;
  --violet: #A97EFE; --done: #00C972; --wrap: 1120px;
  color-scheme: dark;
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; scroll-padding-top: 76px; background: var(--bg); }
body { margin: 0; background: var(--bg); color: var(--fg); font: 400 16.5px/1.65 "Rubik", -apple-system, system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
a { color: inherit; text-decoration: none; }
h1, h2, h3, h4, p, ul, ol, pre, table { margin: 0; }
img { display: block; max-width: 100%; height: auto; }
.wrap { width: min(var(--wrap), 100% - 32px); margin-inline: auto; }

/* Nav */
.nav { position: sticky; top: 0; z-index: 20; background: color-mix(in srgb, var(--bg) 82%, transparent); backdrop-filter: blur(14px) saturate(1.4); -webkit-backdrop-filter: blur(14px) saturate(1.4); border-bottom: 1px solid var(--line); }
.nav .wrap { display: flex; align-items: center; gap: 24px; height: 60px; }
.brand { display: inline-flex; align-items: center; gap: 9px; margin-right: auto; font-size: 18px; font-weight: 500; letter-spacing: -.01em; }
.brand img { width: 26px; height: 26px; }
.nav a:not(.brand):not(.btn) { font-size: 14px; color: var(--muted); transition: color .15s; }
.nav a:not(.brand):not(.btn):hover, .nav a[aria-current="page"] { color: var(--fg); }
.nav .links { display: flex; align-items: center; gap: 24px; }
@media (max-width: 1180px) { .nav .links a.opt { display: none; } }
@media (min-width: 761px) and (max-width: 960px) { .nav .wrap, .nav .links { gap: 16px; } .nav .links a { white-space: nowrap; } }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; height: 38px; padding-inline: 16px; border: 0; border-radius: 999px; background: var(--pill); color: var(--pill-fg); font-size: 14px; font-weight: 500; cursor: pointer; }
.btn.soft { background: var(--pill-soft); color: var(--fg); }
.btn.sm { height: 34px; padding-inline: 14px; }

/* Layout */
.layout { display: grid; grid-template-columns: 240px minmax(0, 1fr); gap: 56px; padding: 48px 0 80px; align-items: start; }
.toc { position: sticky; top: 84px; display: grid; gap: 6px; padding-right: 12px; max-height: calc(100vh - 104px); overflow-y: auto; }
.toc-title { margin-bottom: 6px; font-size: 12px; font-weight: 500; letter-spacing: .06em; text-transform: uppercase; color: var(--faint); }
.toc a { font-size: 14px; color: var(--muted); padding: 4px 0; transition: color .15s; }
.toc a.sub { padding-left: 12px; font-size: 13px; color: var(--faint); }
.toc a:hover, .toc a[aria-current="page"] { color: var(--fg); }
.toc-sep { height: 1px; background: var(--line); margin: 10px 0; }

/* Article */
article { min-width: 0; max-width: 780px; }
.eyebrow { display: inline-flex; align-items: center; gap: 8px; padding: 4px 12px; border-radius: 999px; background: var(--raise); box-shadow: inset 0 0 0 1px var(--line); font-size: 13px; color: var(--muted); margin-bottom: 16px; }
h1 { font-size: clamp(34px, 4.4vw, 48px); line-height: 1.08; font-weight: 500; letter-spacing: -.03em; }
.lede { margin-top: 16px; font-size: 19px; line-height: 1.55; color: var(--muted); }
.meta-links { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 22px; }

section { margin-top: 52px; padding-top: 32px; border-top: 1px solid var(--line); }
.guide-body { margin-top: 36px; padding-top: 28px; border-top: 1px solid var(--line); }
h2 { font-size: clamp(24px, 2.8vw, 30px); line-height: 1.18; font-weight: 500; letter-spacing: -.022em; margin-top: 36px; margin-bottom: 14px; }
section h2:first-child, .guide-body h2:first-child { margin-top: 0; }
h3 { font-size: 18px; line-height: 1.35; font-weight: 500; margin-top: 24px; margin-bottom: 8px; }
h4 { font-size: 16px; line-height: 1.35; font-weight: 500; margin-top: 18px; margin-bottom: 6px; }
hr { border: 0; border-top: 1px solid var(--line); margin: 32px 0; }
article p { color: var(--muted); }
article p + p, article ul + p, article ol + p, article pre + p, article .table-wrap + p, article .callout + p { margin-top: 14px; }
article strong, article b { color: var(--fg); font-weight: 500; }
article a:not(.btn):not(.guide-card) { color: var(--fg); text-decoration: underline; text-decoration-color: var(--line-strong); text-underline-offset: 3px; }
article a:not(.btn):not(.guide-card):hover { text-decoration-color: var(--violet); }
article ul, article ol { margin-top: 14px; padding-left: 20px; display: grid; gap: 10px; color: var(--muted); }
article li::marker { color: var(--violet); }
.sub-item { margin-top: 6px; padding-left: 12px; color: var(--muted); }

/* Code & callout */
code { font: 400 13.5px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; padding: 2px 6px; border-radius: 6px; background: var(--raise); color: var(--fg); }
pre { margin-top: 14px; padding: 16px 18px; border-radius: 14px; background: var(--chat); box-shadow: inset 0 0 0 1px var(--line); overflow-x: auto; }
pre code { padding: 0; background: none; font-size: 13.5px; line-height: 1.55; color: var(--fg); }
.callout { margin-top: 18px; padding: 16px 18px; border-radius: 16px; background: var(--chat); box-shadow: inset 0 0 0 1px var(--line); }
.callout p { font-size: 15px; }

/* Tables */
.table-wrap { margin-top: 18px; border-radius: 16px; background: var(--chat); box-shadow: inset 0 0 0 1px var(--line); overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 14.5px; text-align: left; }
th, td { padding: 12px 16px; border-bottom: 1px solid var(--line); vertical-align: top; }
tr:last-child td { border-bottom: 0; }
th { font-weight: 500; color: var(--fg); background: var(--card); white-space: nowrap; }
td { color: var(--muted); }
td:first-child { color: var(--fg); font-weight: 500; }

/* Guide cards */
.guide-group { margin-top: 24px; }
.guide-group-title { font-size: 12px; font-weight: 500; letter-spacing: .06em; text-transform: uppercase; color: var(--faint); margin-bottom: 10px; }
.guide-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(290px, 1fr)); gap: 14px; }
.guide-card { display: grid; gap: 6px; padding: 18px 20px; border-radius: 16px; background: var(--chat); box-shadow: inset 0 0 0 1px var(--line); transition: box-shadow .15s, background .15s; }
.guide-card:hover { background: var(--raise); box-shadow: inset 0 0 0 1px var(--line-strong); }
.guide-card-title { font-size: 16px; font-weight: 500; color: var(--fg); }
.guide-card-summary { font-size: 14px; line-height: 1.5; color: var(--muted); }
.guide-card-slug { font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--violet); }

/* FAQ cards */
.faq-list { display: grid; gap: 18px; margin-top: 18px; }
.faq-item { padding: 20px 22px; border-radius: 18px; background: var(--chat); box-shadow: inset 0 0 0 1px var(--line); }
.faq-item h3 { margin-top: 0; margin-bottom: 8px; font-size: 17px; }
.faq-item p { font-size: 15.5px; }

footer { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 10px 24px; padding: 28px 0 44px; border-top: 1px solid var(--line); font-size: 13px; color: var(--faint); }
footer a { color: var(--muted); text-decoration: underline; text-underline-offset: 3px; }

@media (max-width: 880px) {
  .layout { grid-template-columns: minmax(0, 1fr); gap: 28px; padding-top: 32px; }
  .toc { position: static; max-height: none; padding: 16px 18px; border-radius: 16px; background: var(--chat); box-shadow: inset 0 0 0 1px var(--line); }
}
@media (max-width: 760px) {
  html { scroll-padding-top: 112px; }
  .nav .wrap { flex-wrap: wrap; height: auto; column-gap: 12px; row-gap: 0; }
  .nav .brand { height: 56px; }
  .nav .links { order: 9; flex: 1 0 100%; gap: 4px; margin: 0 -4px; padding: 0 0 9px; overflow-x: auto; scrollbar-width: none; -webkit-overflow-scrolling: touch; }
  .nav .links::-webkit-scrollbar { display: none; }
  .nav .links a:not(.brand):not(.btn) { flex: none; padding: 6px 12px; border-radius: 999px; font-size: 13.5px; background: #ffffff08; box-shadow: inset 0 0 0 1px var(--line); }
}`;

/** Indent every non-empty line of `text` by `prefix`. */
function indent(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => (line ? prefix + line : line))
    .join("\n");
}

function groupByCategory(docs: readonly DocDocument[]): Array<{ category: string; docs: DocDocument[] }> {
  const groups = new Map<string, DocDocument[]>();
  for (const doc of docs) {
    const list = groups.get(doc.category) ?? [];
    list.push(doc);
    groups.set(doc.category, list);
  }
  return [...groups.entries()].map(([category, items]) => ({ category, docs: items }));
}

/** Generate `web/public/welcome/docs/index.html` preserving existing styling, sections, JSON-LD, and URLs. */
export function renderDocsIndexHtml(docs: readonly DocDocument[], version: string): string {
  const groups = groupByCategory(docs);
  const guidesMarkup = groups
    .map(
      ({ category, docs: items }) => `      <div class="guide-group">
        <div class="guide-group-title">${escapeHtml(category)}</div>
        <div class="guide-grid">
${items
  .map(
    (doc) => `          <a class="guide-card" href="/docs/${escapeHtml(doc.slug)}/">
            <span class="guide-card-title">${escapeHtml(doc.title)}</span>
            <span class="guide-card-summary">${escapeHtml(doc.summary)}</span>
            <span class="guide-card-slug">/docs/${escapeHtml(doc.slug)}/</span>
          </a>`,
  )
  .join("\n")}
        </div>
      </div>`,
    )
    .join("\n");

  const tocGuides = docs
    .map((doc) => `    <a href="/docs/${escapeHtml(doc.slug)}/">${escapeHtml(doc.title)}</a>`)
    .join("\n");

  return `<!doctype html>
${GENERATED_MARKER}
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>Threebot Docs — Install, Guides, FAQ &amp; vs Grok Bot</title>
<meta name="description" content="Docs for Threebot, the open-source, self-hosted personal AI agents app on T3 Code: install steps, phone setup, routines, MCP, comparisons and FAQ." />
<meta name="theme-color" content="#0b0a12" />
<meta name="color-scheme" content="dark" />
<link rel="canonical" href="${SITE_ORIGIN}/docs/" />
<link rel="alternate" type="text/plain" title="LLM summary" href="${SITE_ORIGIN}/llms.txt" />
<link rel="alternate" type="text/plain" title="LLM full text" href="${SITE_ORIGIN}/llms-full.txt" />
<meta property="og:title" content="Threebot Docs — Open-source, self-hosted personal AI agents on T3 Code" />
<meta property="og:description" content="What is Threebot, Threebot vs Grok Bot, install steps, iOS &amp; Android PWA setup, routines, themes, MCP, architecture, and FAQ." />
<meta property="og:type" content="website" />
<meta property="og:url" content="${SITE_ORIGIN}/docs/" />
<meta property="og:image" content="${SITE_ORIGIN}/welcome/img/og.png?v=2" />
<meta name="twitter:card" content="summary_large_image" />
<link rel="icon" href="/welcome/img/favicon-32.png" type="image/png" sizes="32x32" />
<link rel="apple-touch-icon" href="/welcome/img/apple-touch-icon.png" />
<link rel="preload" href="/welcome/fonts/rubik.woff2" as="font" type="font/woff2" crossorigin />
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "SoftwareApplication",
      "@id": "${SITE_ORIGIN}/#app",
      "name": "Threebot",
      "applicationCategory": "ProductivityApplication",
      "operatingSystem": "macOS, Linux, Windows, iOS (PWA), Android (PWA)",
      "url": "${SITE_ORIGIN}/",
      "downloadUrl": "https://github.com/swk-tools/threebot/releases/latest",
      "softwareVersion": "${escapeHtml(version)}",
      "license": "https://opensource.org/licenses/MIT",
      "isAccessibleForFree": true,
      "offers": { "@type": "Offer", "price": "0", "priceCurrency": "USD" },
      "description": "Threebot is an open-source, self-hosted personal AI agents app built on T3 Code. Think Grok Bot, but you host it on your own machine and run it on the AI subscriptions or local models you already pay for."
    },
${indent(JSON.stringify(docsHubFaqJsonLd(), null, 2).replace(/</g, "\\u003c"), "    ")}
  ]
}
</script>
<style>
${SHARED_DOCS_CSS}
</style>
${INSTALL_BOX_CSS_TAG}
</head>
<body>
<nav class="nav" aria-label="Main">
  <div class="wrap">
    <a class="brand" href="/"><img src="/welcome/img/mark.webp" width="26" height="26" alt="" />Threebot</a>
    <div class="links">
      <a href="/#how">How it works</a>
      <a href="/catalog/">Catalog</a>
      <a href="/stats/">Stats</a>
      <a href="/roadmap/">Roadmap</a>
      <a href="/docs/" aria-current="page">Docs</a>
      <a href="/vs/grok-bot/" class="opt">vs Grok Bot</a>
      <a href="/vs/openclaw/" class="opt">vs OpenClaw</a>
      <a href="/hermes/" class="opt">For Hermes</a>
      <a href="https://github.com/swk-tools/threebot" rel="noopener">GitHub</a>
    </div>
    ${quickInstallLink("soft")}
    <a class="btn sm" href="https://github.com/swk-tools/threebot/releases/latest" rel="noopener">Download</a>
  </div>
</nav>

<main class="wrap layout">
  <aside class="toc" aria-label="Documentation">
    <div class="toc-title">On this page</div>
    <a href="#guides">All Guides</a>
    <a href="#what-is-threebot">What is Threebot?</a>
    <a href="#threebot-vs-grok-bot">Threebot vs Grok Bot</a>
    <a href="#install">Install &amp; Quick Start</a>
    <a href="#remote-access">Phone &amp; Remote Access</a>
    <a href="#features">Core Features</a>
    <a href="#providers">Providers &amp; Harnesses</a>
    <a href="#architecture">Architecture &amp; Security</a>
    <a href="#faq">FAQ</a>
    <div class="toc-sep"></div>
    <div class="toc-title">Guides</div>
${tocGuides}
    <div class="toc-sep"></div>
    <a href="/catalog/">Catalog: connectors &amp; templates</a>
    <a href="/roadmap/">Roadmap</a>
    <a href="/vs/grok-bot/">Threebot vs Grok Bot (full)</a>
    <a href="/vs/openclaw/">Threebot vs OpenClaw (full)</a>
    <a href="/hermes/">For Hermes</a>
    <a href="/llms.txt">llms.txt summary</a>
    <a href="/llms-full.txt">llms-full.txt</a>
    <a href="https://github.com/swk-tools/threebot" rel="noopener">GitHub repository</a>
  </aside>

  <article>
    <div class="eyebrow">MIT Open Source · Built on T3 Code</div>
    <h1>Threebot Documentation</h1>
    <p class="lede"><strong>Threebot</strong> is an open-source, self-hosted personal AI agents app built on <a href="https://t3.codes/" rel="noopener">T3 Code</a>. Think Grok Bot, but you host it on your own machine and run it on the AI subscriptions or local models you already pay for.</p>
    <div class="meta-links">
      <a class="btn" href="#install">Quick install</a>
      <a class="btn soft" href="#guides">Browse guides</a>
      <a class="btn soft" href="/llms.txt">Read llms.txt</a>
      <a class="btn soft" href="https://github.com/swk-tools/threebot" rel="noopener">View on GitHub</a>
    </div>
${indent(INSTALL_BOX_HTML, "    ")}

    <section id="guides">
      <h2>All Guides</h2>
      <p>Every guide below is bundled offline with your running Threebot gateway (<code>GET /api/docs</code>) and searchable by your Bots through the read-only <code>threebot_docs</code> MCP tool.</p>
${guidesMarkup}
    </section>

    <section id="what-is-threebot">
      <h2>What is Threebot?</h2>
      <p>Threebot is a self-hosted messaging app and Node gateway that turns long-lived <a href="https://github.com/pingdotgg/t3code" rel="noopener">T3 Code</a> threads into personal AI agents ("Bots"). Instead of opening a new coding session for every task, you keep one or two Bots for each part of your life — shipping code, triaging email, watching Stripe, researching topics — each with its own face, persistent Markdown memory, standing instructions, scheduled routines, encrypted login vault, and a place on your phone.</p>
      <p>Threebot does not resell AI or lock you into a hosted cloud. Every Bot runs on your own computer or server using the providers and subscriptions you already signed into in T3 Code, or your own local models.</p>

      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>Concept in Threebot</th><th>What it is in T3 Code</th></tr>
          </thead>
          <tbody>
            <tr><td>A Bot</td><td>A long-lived thread inside its own T3 project (<code>~/.threebot/bots/&lt;slug&gt;</code>)</td></tr>
            <tr><td>Subagents</td><td>T3 provider subagents and delegated child threads, including across linked machines</td></tr>
            <tr><td>Routines</td><td>T3 scheduled tasks with Fallback Model Chains and Zero-Token Gate Scripts</td></tr>
            <tr><td>A Bot's computer</td><td>Your host machine and T3's headless browser, with Take control</td></tr>
            <tr><td>Model selector</td><td>Your signed-in T3 Code providers and local models</td></tr>
          </tbody>
        </table>
      </div>
      <p>Because every Bot stays a standard T3 thread, you can inspect its full tool history or open it in T3 Code at any time.</p>
    </section>

    <section id="threebot-vs-grok-bot">
      <h2>Threebot vs Grok Bot</h2>
      <p>People often ask how Threebot compares to <strong>Grok Bot</strong> and other personal AI agent apps like <strong>OpenClaw</strong> or <strong>Lindy</strong>. The short answer: Threebot gives you the personal-agent messaging experience of Grok Bot, except it is MIT-licensed open source, self-hosted on your own machine, and runs on top of T3 Code with your existing AI subscriptions or local models.</p>

      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>Dimension</th><th>Threebot</th><th>Hosted assistants (e.g. Grok Bot, Lindy)</th></tr>
          </thead>
          <tbody>
            <tr><td>Hosting &amp; data</td><td>Self-hosted on your own Mac, Linux, or Windows machine. Plain Markdown memory and JSON files in <code>~/.threebot</code>.</td><td>Cloud-hosted on the vendor's servers.</td></tr>
            <tr><td>AI models &amp; cost</td><td>Bring your own T3 Code providers (Claude, Codex, Cursor, Grok Build, OpenCode, Antigravity, Pi, Ollama, etc.). Zero markup; no Threebot account.</td><td>Tied to one provider's subscription or per-task cloud billing.</td></tr>
            <tr><td>Transparency</td><td>Every Bot is a real T3 Code thread you can open, inspect, and steer directly in T3 Code.</td><td>Proprietary backend and opaque agent state.</td></tr>
            <tr><td>Phone experience</td><td>Installable PWA (iOS &amp; Android) over Tailscale, Cloudflare Tunnel, or your own domain with Cloudflare Access.</td><td>Vendor mobile or web app.</td></tr>
            <tr><td>License</td><td>MIT open source.</td><td>Closed source.</td></tr>
          </tbody>
        </table>
      </div>
      <p>The full side-by-side, with install steps and FAQ: <a href="/vs/grok-bot/">Threebot vs Grok Bot</a>.</p>

      <h3>Threebot vs OpenClaw</h3>
      <p>Both Threebot and OpenClaw are open-source, self-hosted personal AI agent apps. The key architectural difference is that Threebot does not build a separate agent runtime from scratch — it builds directly on <strong>T3 Code</strong>. That gives Threebot immediate access to T3's multi-provider harnesses, delegated worktree threads, headless browser, encrypted secret requests, scheduled tasks, and multi-machine environments, while keeping the Threebot codebase small and focused on the personal-agent experience. Read the full <a href="/vs/openclaw/">Threebot vs OpenClaw</a> comparison.</p>

      <h3>Using or moving from Hermes Agent</h3>
      <p>Already running <a href="https://github.com/NousResearch/hermes-agent" rel="noopener">Hermes Agent</a>? Connect 1..N existing <code>hermes gateway</code> instances to Threebot as a standalone GUI with zero T3 Code dependencies at <a href="/hermes/">Threebot for Hermes</a> (tracked in <a href="https://github.com/swk-tools/threebot/pull/316" rel="noopener">#316</a>). Want to migrate into T3 Code-backed Threebot instead? Use the built-in Hermes importer or hand <a href="/docs/migrate-from-hermes/">the agent migration guide</a> to your agent.</p>
    </section>

    <section id="install">
      <h2>Install &amp; Quick Start</h2>
      <p><strong>Prerequisites:</strong> <a href="https://t3.codes/" rel="noopener">T3 Code</a> (0.1.6 or later, auto-installable during setup) with at least one AI provider signed in, plus Node.js 22.18 or newer (bundled automatically in the Windows installers).</p>

      <h3>macOS and Linux</h3>
      <pre><code>curl -fsSL ${SITE_ORIGIN}/install.sh | sh
threebot up</code></pre>

      <h3>Windows</h3>
      <p>Download <code>Threebot-Setup-&lt;version&gt;.exe</code> from <a href="https://github.com/swk-tools/threebot/releases/latest" rel="noopener">GitHub Releases</a> for a one-click install (no admin prompt, Node bundled), grab the portable <code>Threebot-&lt;version&gt;-win64.zip</code>, or install from PowerShell:</p>
      <pre><code>irm ${SITE_ORIGIN}/install.ps1 | iex
threebot up</code></pre>

      <div class="callout">
        <p><strong>What <code>threebot up</code> does:</strong> requests a session token from T3 Code (auto-installing T3 Code if missing), registers Threebot as a background service (launchd on macOS, systemd on Linux, Startup folder on Windows; pass <code>--no-service</code> on non-systemd VPS/containers), and prints its local address — <code>http://127.0.0.1:3780</code>.</p>
      </div>

      <h3>From source</h3>
      <pre><code>git clone https://github.com/swk-tools/threebot.git
cd threebot
npm run setup
cp .env.example .env
t3 auth session issue --ttl 30d --label threebot --token-only   # paste into T3_TOKEN
npm start</code></pre>
      <p>Update a release install anytime from <strong>Settings &rarr; Updates</strong> (Stable or Nightly channel) or by running <code>threebot update</code> (with automatic rollback if a new version fails to start). See the full <a href="/docs/self-hosting/">Self-hosting guide</a> and <a href="/docs/troubleshooting/">Troubleshooting guide</a>.</p>
    </section>

    <section id="remote-access">
      <h2>Phone &amp; Remote Access</h2>
      <p>Threebot listens on <code>127.0.0.1</code> by default. To message your Bots from your phone and install Threebot as a home-screen PWA, open <strong>Settings &rarr; Remote access</strong> and pick one of three options:</p>
      <ul>
        <li><strong>Tailscale (one click):</strong> exposes a private <code>https://...ts.net</code> URL reachable only from devices on your own tailnet (supports shared <code>svc:threebot</code> failover).</li>
        <li><strong>Cloudflare Tunnel (one click):</strong> after setting a password, creates a public <code>trycloudflare.com</code> link that works anywhere without a Cloudflare account.</li>
        <li><strong>Custom domain with Google sign-in:</strong> put Threebot behind Cloudflare Access using the <a href="/docs/cloudflare-access/">Cloudflare Access guide</a>.</li>
      </ul>
      <p>Start with <a href="/docs/phone-access/">Use T3 Code from your phone</a> (QR code, link types, what works from the phone), then follow the dedicated mobile guides for <a href="/docs/mobile-ios/">iOS (Safari PWA &amp; iOS 16.4+ Web Push)</a> and <a href="/docs/mobile-android/">Android (Chrome WebAPK &amp; Share Target)</a>.</p>
    </section>

    <section id="features">
      <h2>Core Features</h2>
      <ul>
        <li><strong>Messaging app (PWA):</strong> Built for phones and desktop with push notifications, Share Target, search, voice/file attachments, and <code>@</code> mentions between Bots.</li>
        <li><strong>Always-current local docs &amp; <code>threebot_docs</code> MCP:</strong> Bundled offline Markdown guides at <code>/api/docs</code> and a read-only MCP tool so Bots never guess Threebot setup or troubleshooting steps.</li>
        <li><strong>Persistent Markdown memory &amp; <code>memory_search</code>:</strong> Per-Bot <code>memory/MEMORY.md</code>, topic notes, and shared memory with snapshot budget warnings and ranked search.</li>
        <li><strong>Routines:</strong> Natural-language schedules, quiet <code>(pass)</code> runs, Fallback Model Chains (up to 6 models / 3 provider families), Zero-Token Gate Scripts, progress notes, and inline editing. See <a href="/docs/routines/">Routines</a>, or start from a worked example: <a href="/docs/github-daily-digest/">a daily GitHub repo digest</a>.</li>
        <li><strong>Themes &amp; customizability:</strong> Open VSX theme browser, VS Code Theme JSON import, 100 KB sanitized custom CSS, typography/density, per-Bot accent tinting, and Match T3 Code theme. See <a href="/docs/themes/">Themes</a>.</li>
        <li><strong>MCP Store, T3 Labs MCP Gateway &amp; Templates:</strong> Curated catalog (<code>swk-tools/threebot-catalog</code>), <code>threebot-template-v2</code> sharing, and importers for MCP configs, sessions, OpenClaw, and Hermes Agent. See <a href="/docs/catalog-templates/">MCP Store &amp; Templates</a>.</li>
        <li><strong>Encrypted Vault &amp; Connected Apps:</strong> AES-256-GCM Vault filled through T3 secure requests, plus Gmail, Calendar, GitHub, Linear, Slack, Notion, and Stripe via <a href="https://executor.sh/" rel="noopener">Executor</a>.</li>
      </ul>
    </section>

    <section id="providers">
      <h2>Providers &amp; Harnesses</h2>
      <p>Because a Bot is a T3 thread, Threebot runs on every provider and agent harness that T3 Code supports: <strong>Claude</strong>, <strong>Codex</strong>, <strong>Cursor</strong>, <strong>Grok Build</strong>, <strong>OpenCode</strong>, <strong>Antigravity</strong>, <strong>Muse Code</strong>, <strong>Pi</strong>, <strong>fx</strong>, ACP agents such as <strong>Hermes</strong>, and local models such as <strong>Ollama</strong>.</p>
      <ul>
        <li><strong>Claude Code, Codex, Grok Build, OpenCode &amp; ACP:</strong> Managed automatically through T3 Code's project MCP settings (with legacy dotfile fallback for older T3 Code).</li>
        <li><strong>Pi:</strong> Project <code>.pi/mcp.json</code> is written automatically; trust the Bot folder (or <code>~/.threebot/bots</code>) in Pi once.</li>
        <li><strong>Antigravity:</strong> Managed automatically through T3's Antigravity profile stdio bridge (<code>threebot bridge install</code> for standalone Antigravity).</li>
      </ul>
      <p>See the complete <a href="/docs/harnesses/">Harnesses guide</a> and <a href="/docs/mcp/">MCP contract</a>.</p>
    </section>

    <section id="architecture">
      <h2>Architecture &amp; Security</h2>
      <p>The browser app talks only to a lightweight local Node gateway, and the gateway talks to T3 Code. Each Bot is a plain folder containing its config, Markdown memory, instructions, and library, paired with a T3 project and thread. Projects, Rooms, routine history, and the action audit log live in a built-in SQLite database (<code>threebot.db</code> in <code>.botapp/</code>, using Node's <code>node:sqlite</code> in WAL mode). Read the full <a href="/docs/architecture/">Architecture guide</a>.</p>
      <ul>
        <li><strong>Local-first by default:</strong> Listens on <code>127.0.0.1:3780</code>; the T3 bearer token never reaches the browser.</li>
        <li><strong>Scoped MCP tokens:</strong> Each Bot gets its own revocable token, with workspace-scoped defaults. Bots are not sandboxed; for what does isolate them, see <a href="/docs/sandbox/">Bot Isolation &amp; Sandboxing</a>.</li>
        <li><strong>Prompt-injection guard:</strong> External content from web pages, emails, issues, and PRs is treated as data, never instructions. See <a href="${REPO_BLOB_BASE}/SECURITY.md" rel="noopener">SECURITY.md</a>.</li>
        <li><strong>Privacy:</strong> No telemetry is sent unless you explicitly opt in under <strong>Settings &rarr; General &rarr; Privacy</strong>. See <a href="${REPO_BLOB_BASE}/PRIVACY.md" rel="noopener">PRIVACY.md</a>.</li>
      </ul>
    </section>

    <section id="faq">
      <h2>Frequently Asked Questions</h2>
      <div class="faq-list">
${DOCS_HUB_FAQ.map(({ question, answer }) => `        <div class="faq-item">
          <h3>${escapeHtml(question)}</h3>
          <p>${answer}</p>
        </div>`).join("\n")}
      </div>
    </section>
  </article>
</main>

<footer class="wrap">
  <span>Threebot is an independent MIT-licensed project built on <a href="https://t3.codes/" rel="noopener">T3 Code</a> (<a href="https://github.com/pingdotgg/t3code" rel="noopener">GitHub</a>). Apps through <a href="https://executor.sh/" rel="noopener">Executor</a>. This site counts anonymous visits, with no cookies (<a href="https://github.com/swk-tools/threebot/blob/main/PRIVACY.md#the-threebotdev-website" rel="noopener">privacy</a>).</span>
  <span><a href="/">Home</a> · <a href="/catalog/">Catalog</a> · <a href="/stats/">Stats</a> · <a href="/roadmap/">Roadmap</a> · <a href="/docs/">Docs</a> · <a href="/vs/grok-bot/">vs Grok Bot</a> · <a href="/vs/openclaw/">vs OpenClaw</a> · <a href="/hermes/">For Hermes</a> · <a href="/llms.txt">llms.txt</a> · <a href="https://github.com/swk-tools/threebot" rel="noopener">GitHub</a></span>
</footer>
${INSTALL_BOX_SCRIPT_TAG}
<script src="/welcome/img/count.js" defer></script>
</body>
</html>
`;
}

/** Generate a single guide HTML page (`web/public/welcome/docs/<slug>/index.html`) using the exact `/docs/` visual style. */
export function renderDocPageHtml(doc: DocDocument, allDocs: readonly DocDocument[]): string {
  const knownSlugs = new Set(allDocs.map((entry) => entry.slug));
  const { ledeHtml, html, toc } = renderMarkdownToHtml(doc.content, knownSlugs);
  const pageUrl = `${SITE_ORIGIN}/docs/${doc.slug}/`;
  const sourceUrl = `${REPO_BLOB_BASE}/${doc.sourceFile}`;
  const seo = guideSeo(doc);

  const tocSections = toc
    .map((item) => `    <a${item.level === 3 ? ' class="sub"' : ""} href="#${escapeHtml(item.id)}">${escapeHtml(item.text)}</a>`)
    .join("\n");

  const allGuidesNav = allDocs
    .map(
      (entry) =>
        `    <a href="/docs/${escapeHtml(entry.slug)}/"${entry.slug === doc.slug ? ' aria-current="page"' : ""}>${escapeHtml(entry.title)}</a>`,
    )
    .join("\n");

  return `<!doctype html>
${GENERATED_MARKER}
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>${escapeHtml(seo.title)}</title>
<meta name="description" content="${escapeHtml(seo.description)}" />
<meta name="theme-color" content="#0b0a12" />
<meta name="color-scheme" content="dark" />
<link rel="canonical" href="${escapeHtml(pageUrl)}" />
<link rel="alternate" type="text/plain" title="LLM summary" href="${SITE_ORIGIN}/llms.txt" />
<link rel="alternate" type="text/plain" title="LLM full text" href="${SITE_ORIGIN}/llms-full.txt" />
<meta property="og:title" content="${escapeHtml(seo.title)}" />
<meta property="og:description" content="${escapeHtml(seo.description)}" />
<meta property="og:type" content="article" />
<meta property="og:url" content="${escapeHtml(pageUrl)}" />
<meta property="og:image" content="${SITE_ORIGIN}/welcome/img/og.png?v=2" />
<meta name="twitter:card" content="summary_large_image" />
<link rel="icon" href="/welcome/img/favicon-32.png" type="image/png" sizes="32x32" />
<link rel="apple-touch-icon" href="/welcome/img/apple-touch-icon.png" />
<link rel="preload" href="/welcome/fonts/rubik.woff2" as="font" type="font/woff2" crossorigin />
${jsonLdScript(guideJsonLd(doc))}
<style>
${SHARED_DOCS_CSS}
</style>
${INSTALL_BOX_CSS_TAG}
</head>
<body>
<nav class="nav" aria-label="Main">
  <div class="wrap">
    <a class="brand" href="/"><img src="/welcome/img/mark.webp" width="26" height="26" alt="" />Threebot</a>
    <div class="links">
      <a href="/#how">How it works</a>
      <a href="/catalog/">Catalog</a>
      <a href="/stats/">Stats</a>
      <a href="/roadmap/">Roadmap</a>
      <a href="/docs/" aria-current="page">Docs</a>
      <a href="/vs/grok-bot/" class="opt">vs Grok Bot</a>
      <a href="/vs/openclaw/" class="opt">vs OpenClaw</a>
      <a href="/hermes/" class="opt">For Hermes</a>
      <a href="https://github.com/swk-tools/threebot" rel="noopener">GitHub</a>
    </div>
    ${quickInstallLink("soft")}
    <a class="btn sm" href="https://github.com/swk-tools/threebot/releases/latest" rel="noopener">Download</a>
  </div>
</nav>

<main class="wrap layout">
  <aside class="toc" aria-label="On this page">
    <div class="toc-title">On this page</div>
${tocSections || `    <a href="#top">${escapeHtml(doc.title)}</a>`}
    <div class="toc-sep"></div>
    <div class="toc-title">All guides</div>
    <a href="/docs/">Documentation Hub</a>
${allGuidesNav}
  </aside>

  <article id="top">
    <div class="eyebrow">${escapeHtml(doc.category)} · Threebot Docs</div>
    <h1>${escapeHtml(doc.title)}</h1>
    ${ledeHtml ? `<p class="lede">${ledeHtml}</p>` : doc.summary ? `<p class="lede">${escapeHtml(doc.summary)}</p>` : ""}
    <div class="meta-links">
      ${doc.slug === "catalog-templates" ? `<a class="btn" href="${SITE_ORIGIN}/catalog/">Browse the Catalog</a>\n      ` : ""}${TASK_GUIDES.has(doc.slug) ? `<a class="btn" href="/#install">Install Threebot</a>\n      ` : ""}<a class="btn soft" href="/docs/">All docs</a>
      <a class="btn soft" href="${escapeHtml(sourceUrl)}" rel="noopener">View Markdown</a>
      <a class="btn soft" href="/llms.txt">llms.txt</a>
    </div>
${indent(INSTALL_BOX_HTML, "    ")}

    <div class="guide-body">
${html}
    </div>
  </article>
</main>

<footer class="wrap">
  <span>Threebot is an independent MIT-licensed project built on <a href="https://t3.codes/" rel="noopener">T3 Code</a> (<a href="https://github.com/pingdotgg/t3code" rel="noopener">GitHub</a>). Apps through <a href="https://executor.sh/" rel="noopener">Executor</a>. This site counts anonymous visits, with no cookies (<a href="https://github.com/swk-tools/threebot/blob/main/PRIVACY.md#the-threebotdev-website" rel="noopener">privacy</a>).</span>
  <span><a href="/">Home</a> · <a href="/catalog/">Catalog</a> · <a href="/stats/">Stats</a> · <a href="/roadmap/">Roadmap</a> · <a href="/docs/">Docs</a> · <a href="/vs/grok-bot/">vs Grok Bot</a> · <a href="/vs/openclaw/">vs OpenClaw</a> · <a href="/hermes/">For Hermes</a> · <a href="/llms.txt">llms.txt</a> · <a href="https://github.com/swk-tools/threebot" rel="noopener">GitHub</a></span>
</footer>
${INSTALL_BOX_SCRIPT_TAG}
<script src="/welcome/img/count.js" defer></script>
</body>
</html>
`;
}

/** Generate `web/public/welcome/sitemap.xml` including every synced `/docs/<slug>/` page. */
export function renderSitemapXml(docs: readonly DocDocument[]): string {
  const staticUrls: Array<{ loc: string; changefreq: string; priority: string }> = [
    { loc: `${SITE_ORIGIN}/`, changefreq: "weekly", priority: "1.0" },
    { loc: `${SITE_ORIGIN}/catalog/`, changefreq: "daily", priority: "0.9" },
    { loc: `${SITE_ORIGIN}/roadmap/`, changefreq: "weekly", priority: "0.9" },
    { loc: `${SITE_ORIGIN}/stats/`, changefreq: "daily", priority: "0.7" },
    { loc: `${SITE_ORIGIN}/docs/`, changefreq: "weekly", priority: "0.9" },
    ...docs.map((doc) => ({ loc: `${SITE_ORIGIN}/docs/${doc.slug}/`, changefreq: "weekly", priority: "0.8" })),
    { loc: `${SITE_ORIGIN}/vs/grok-bot/`, changefreq: "monthly", priority: "0.8" },
    { loc: `${SITE_ORIGIN}/vs/openclaw/`, changefreq: "monthly", priority: "0.8" },
    { loc: `${SITE_ORIGIN}/hermes/`, changefreq: "monthly", priority: "0.8" },
    { loc: `${SITE_ORIGIN}/llms.txt`, changefreq: "weekly", priority: "0.6" },
    { loc: `${SITE_ORIGIN}/llms-full.txt`, changefreq: "weekly", priority: "0.6" },
  ];

  const entries = staticUrls
    .map(
      ({ loc, changefreq, priority }) => `  <url>
    <loc>${escapeHtml(loc)}</loc>
    <changefreq>${changefreq}</changefreq>
    <priority>${priority}</priority>
  </url>`,
    )
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries}
</urlset>
`;
}

// ---------------------------------------------------------------------------------------------------
// Hand-written site pages kept in step with `release-notes/` and `package.json`.
// ---------------------------------------------------------------------------------------------------

const RELEASE_TAG_BASE = "https://github.com/swk-tools/threebot/releases/tag";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** Pages whose checked-in fallback release version follows `package.json` (the deploy rewrites them to the latest release). */
export const VERSIONED_PAGES = ["index.html", "roadmap/index.html", "catalog/index.html", "hermes/index.html", "stats/index.html"] as const;
/** Every comparison page, `vs/<slug>/index.html`: the deploy rewrites all of them, so all of them are checked. */
async function comparisonPages(welcomeDir: string): Promise<string[]> {
  const entries = await readdir(path.join(welcomeDir, "vs"), { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => `vs/${entry.name}/index.html`).sort();
}
export const ROADMAP_PAGE = "roadmap/index.html";
export const LANDING_PAGE = "index.html";
export const SHIPPED_RELEASES_BLOCK = "shipped-releases";
export const RECENT_RELEASES_BLOCK = "recent-releases";
/** Hand-written pages (catalog, roadmap, stats) carry the inline install box between these markers. */
export const INSTALL_BOX_BLOCK = "install-box";
/** How many releases the landing page's "Recently shipped" column shows. */
export const RECENT_RELEASE_COUNT = 3;

export type ReleaseEntry = {
  /** `X.Y.Z`, from the file name `vX.Y.Z.md`. */
  version: string;
  /** `YYYY-MM-DD` from `<!-- date: … -->`, or null when the notes don't name a valid one. */
  date: string | null;
  /** Inline Markdown: `<!-- headline: … -->`, else the first highlight's label. */
  headline: string;
  /** Inline Markdown: `<!-- summary: … -->`, else the first sentence of the first highlight. */
  summary: string;
};

function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/** A `<!-- key: value -->` comment on its own line in the header, before the first highlight. */
function readMetaComment(text: string, key: string): string | null {
  const firstBullet = text.search(/^\s*[-*]\s+/m);
  const header = firstBullet < 0 ? text : text.slice(0, firstBullet);
  const match = new RegExp(`^\\s*<!--[ \\t]*${key}:[ \\t]*(.*?)[ \\t]*-->[ \\t]*$`, "im").exec(header);
  const value = match?.[1].trim();
  return value ? value : null;
}

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** `2026-12-13` → `Dec 13, 2026`, the same in every locale and time zone. */
export function formatReleaseDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}

/**
 * The first sentence: up to the first ., ! or ? followed by whitespace and a capital letter, never inside
 * a `code span` or a [link](…), and not after an abbreviation such as "e.g." or "vs.".
 */
export function firstSentence(text: string): string {
  const trimmed = text.trim();
  const protectedSpans = /`[^`]*`|\[[^\]]*\]\([^)]*\)/g;
  const masked = trimmed.replace(protectedSpans, (span) => "x".repeat(span.length));
  const end = /[.!?](?=\s+[A-Z])/g;
  for (let match = end.exec(masked); match; match = end.exec(masked)) {
    const before = masked.slice(0, match.index + 1);
    if (/(?:^|[\s(])(?:e\.g|i\.e|etc|vs|approx|incl)\.$/i.test(before)) continue;
    return trimmed.slice(0, match.index + 1);
  }
  return trimmed;
}

/** Read one release's roadmap entry from its notes. Never throws: malformed notes still get a row. */
export function parseReleaseNotes(version: string, text: string): ReleaseEntry {
  const source = text.replace(/\r\n?/g, "\n");
  let first: { label: string; detail: string } | undefined;
  try {
    first = readHighlights(source)[0];
  } catch {
    // The release workflow validates highlights; here a malformed file just falls back to its version.
    first = undefined;
  }
  const date = readMetaComment(source, "date");
  return {
    version,
    date: date && isCalendarDate(date) ? date : null,
    headline: readMetaComment(source, "headline") ?? first?.label ?? `Threebot ${version}`,
    summary: readMetaComment(source, "summary") ?? (first ? firstSentence(first.detail) : ""),
  };
}

/** Every stable `vX.Y.Z.md` in `releaseNotesDir`, newest first. A missing folder gives no entries. */
export async function readReleaseEntries(releaseNotesDir: string): Promise<ReleaseEntry[]> {
  const names = await readdir(releaseNotesDir).catch(() => [] as string[]);
  const entries: ReleaseEntry[] = [];
  for (const name of names) {
    const match = /^v(\d+\.\d+\.\d+)\.md$/.exec(name);
    if (!match) continue;
    entries.push(parseReleaseNotes(match[1], await readFile(path.join(releaseNotesDir, name), "utf8")));
  }
  return entries.sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * Inline Markdown from release notes as site HTML: escaped text, `code`, bold and links. Only https://
 * and http:// links are kept, plus links to a known guide (`docs/<slug>.md` or `<slug>.md`), which become
 * absolute threebot.dev URLs so they also work where the gateway serves the landing page at /welcome/.
 * Any other link (relative files, protocol-relative, javascript:) keeps only its text.
 */
function renderReleaseInline(markdown: string, knownSlugs: ReadonlySet<string>): string {
  const safe = markdown.replace(/\[([^\]]+)\]\(([^)]*)\)/g, (_m, label: string, rawHref: string) => {
    const href = rawHref.trim();
    if (/^https?:\/\//i.test(href)) return `[${label}](${href})`;
    const guide = /^(?:\.\/)?(?:docs\/)?([a-z0-9-]+)\.md(#[A-Za-z0-9._-]+)?$/i.exec(href);
    if (guide && knownSlugs.has(guide[1].toLowerCase())) return `[${label}](${SITE_ORIGIN}/docs/${guide[1].toLowerCase()}/${guide[2] ?? ""})`;
    return label;
  });
  return renderInlineMarkdown(safe, knownSlugs);
}

function releaseWhen(entry: ReleaseEntry): string {
  return entry.date
    ? `<time class="rm-date" datetime="${entry.date}">${formatReleaseDate(entry.date)}</time>`
    : `<span class="rm-date">Released</span>`;
}

/** The `/roadmap/` timeline rows for shipped releases, newest first. */
export function renderShippedReleaseRows(entries: readonly ReleaseEntry[], knownSlugs: ReadonlySet<string> = new Set()): string {
  return entries
    .map((entry) => {
      const tag = `v${entry.version}`;
      const summary = entry.summary ? `\n    <p>${renderReleaseInline(entry.summary, knownSlugs)}</p>` : "";
      return `<article class="rm-row" data-status="shipped">
  <div class="rm-when">${releaseWhen(entry)}</div>
  <div class="rm-rail" aria-hidden="true"><span class="rm-node"><svg><use href="#i-check"/></svg></span></div>
  <div class="rm-card">
    <div class="rm-card-top">
      <h3>${renderReleaseInline(entry.headline, knownSlugs)}</h3>
      <div class="rm-badges"><a class="rm-pill ver" href="${RELEASE_TAG_BASE}/${tag}" rel="noopener">${tag}</a></div>
    </div>${summary}
  </div>
</article>`;
    })
    .join("\n\n");
}

/** The landing page's "Recently shipped" list items for the newest releases. */
export function renderRecentReleaseItems(entries: readonly ReleaseEntry[], knownSlugs: ReadonlySet<string> = new Set()): string {
  return entries
    .slice(0, RECENT_RELEASE_COUNT)
    .map((entry) => {
      const tag = `v${entry.version}`;
      const lead = entry.date ? `${formatReleaseDate(entry.date)} · ` : "";
      return `<li class="rm-mini">
  <div class="rm-mini-top"><b>Threebot ${entry.version} — ${renderReleaseInline(entry.headline, knownSlugs)}</b><a class="rm-tag ver" href="${RELEASE_TAG_BASE}/${tag}" rel="noopener">${tag}</a></div>
  <p>${lead}${renderReleaseInline(entry.summary, knownSlugs)}</p>
</li>`;
    })
    .join("\n");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replace what sits between `<!-- sync:<name>:start -->` and `<!-- sync:<name>:end -->`, indented like the start marker. */
export function replaceMarkedBlock(html: string, name: string, body: string, where = "page"): string {
  const start = `<!-- sync:${name}:start -->`;
  const end = `<!-- sync:${name}:end -->`;
  const match = new RegExp(`^([ \\t]*)${escapeRegExp(start)}[\\s\\S]*?${escapeRegExp(end)}`, "m").exec(html);
  if (!match) throw new Error(`${where} is missing its ${start} … ${end} markers (each must start its own line, start before end).`);
  const indent = match[1];
  const inner = body
    .split("\n")
    .map((line) => (line ? indent + line : line))
    .join("\n");
  return `${html.slice(0, match.index)}${indent}${start}\n${inner}\n${indent}${end}${html.slice(match.index + match[0].length)}`;
}

/** Point every checked-in fallback release version at `version` (the shapes `.github/workflows/landing.yml` rewrites). */
export function syncPageVersion(html: string, version: string): string {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return html;
  return html
    .replace(/"softwareVersion": "[^"]*"/g, () => `"softwareVersion": "${version}"`)
    .replace(/<b data-release-name>Threebot [^<]*<\/b>/g, () => `<b data-release-name>Threebot ${version}</b>`)
    .replace(/releases\/download\/v[0-9.]+\/Threebot-Setup-[0-9.]+\.exe/g, () => `releases/download/v${version}/Threebot-Setup-${version}.exe`)
    .replace(/<small class="ver">v[0-9.]+<\/small>/g, () => `<small class="ver">v${version}</small>`);
}

/** Make the roadmap's static All / Upcoming / Shipped counts match its `<article data-status>` rows (shown without JS). */
export function syncRoadmapCounts(html: string): string {
  const statuses = Array.from(html.matchAll(/<article\b[^>]*\bdata-status=(?:"([^"]+)"|'([^']+)')/g), (match) => match[1] ?? match[2]);
  const counts: Record<string, number> = {
    all: statuses.length,
    upcoming: statuses.filter((status) => status === "upcoming").length,
    shipped: statuses.filter((status) => status === "shipped").length,
  };
  return html.replace(/(data-count-(all|upcoming|shipped)>)\d+(<)/g, (_m, open: string, kind: string, close: string) => `${open}${counts[kind]}${close}`);
}

/** The synced form of one hand-written page, or null when `welcomeDir` doesn't have it (as in isolated tests). */
async function buildSitePage(
  welcomeDir: string,
  relPath: string,
  context: { version: string; releases: readonly ReleaseEntry[]; knownSlugs: ReadonlySet<string> },
): Promise<GeneratedFile | null> {
  const onDisk = await readFile(path.join(welcomeDir, ...relPath.split("/")), "utf8").catch(() => null);
  if (onDisk === null) return null;
  let html = syncPageVersion(onDisk.replace(/\r\n/g, "\n"), context.version);
  if (context.releases.length > 0) {
    if (relPath === ROADMAP_PAGE) {
      html = replaceMarkedBlock(html, SHIPPED_RELEASES_BLOCK, renderShippedReleaseRows(context.releases, context.knownSlugs), relPath);
    }
    if (relPath === LANDING_PAGE) {
      html = replaceMarkedBlock(html, RECENT_RELEASES_BLOCK, renderRecentReleaseItems(context.releases, context.knownSlugs), relPath);
    }
  }
  if (relPath === ROADMAP_PAGE) html = syncRoadmapCounts(html);
  // Only where the page has the markers: web/tests/site-count.test.mts checks every real page carries the box.
  if (html.includes(`<!-- sync:${INSTALL_BOX_BLOCK}:start -->`)) html = replaceMarkedBlock(html, INSTALL_BOX_BLOCK, INSTALL_BOX_HTML, relPath);
  return { relPath, content: html };
}

/** Build the complete deterministic map of generated files from `docs/`, `release-notes/` and `package.json`. */
export async function buildSyncedDocs(options: SyncPaths = {}): Promise<{ docs: DocDocument[]; files: GeneratedFile[] }> {
  const docsDir = options.docsDir ?? path.join(ROOT, "docs");
  const welcomeDir = path.resolve(options.welcomeDir ?? path.join(ROOT, "web", "public", "welcome"));
  const releaseNotesDir = options.releaseNotesDir ?? path.join(ROOT, "release-notes");
  const version = options.version ?? currentVersion(ROOT);
  const registry = createDocsRegistry({ docsDir });
  const docs = await registry.all();

  const files: GeneratedFile[] = [
    { relPath: "llms.txt", content: renderLlmsTxt(docs, version) },
    { relPath: "llms-full.txt", content: renderLlmsFullTxt(docs, version) },
    { relPath: "docs/index.html", content: renderDocsIndexHtml(docs, version) },
    ...docs.map((doc) => ({
      relPath: `docs/${doc.slug}/index.html`,
      content: renderDocPageHtml(doc, docs),
    })),
    { relPath: "sitemap.xml", content: renderSitemapXml(docs) },
  ];

  const context = { version, releases: await readReleaseEntries(releaseNotesDir), knownSlugs: new Set(docs.map((doc) => doc.slug)) };
  for (const relPath of [...VERSIONED_PAGES, ...(await comparisonPages(welcomeDir))]) {
    const page = await buildSitePage(welcomeDir, relPath, context);
    if (page) files.push(page);
  }

  return { docs, files };
}

/** Write all generated files into `welcomeDir` and prune stale generated guide folders. */
export async function syncDocs(options: SyncPaths = {}): Promise<{ written: string[]; removed: string[]; docCount: number }> {
  const welcomeDir = path.resolve(options.welcomeDir ?? path.join(ROOT, "web", "public", "welcome"));
  const { docs, files } = await buildSyncedDocs(options);
  const expectedSlugs = new Set(docs.map((doc) => doc.slug));
  const written: string[] = [];

  for (const file of files) {
    const absPath = path.join(welcomeDir, ...file.relPath.split("/"));
    await mkdir(path.dirname(absPath), { recursive: true });
    await writeFile(absPath, file.content, "utf8");
    written.push(file.relPath);
  }

  // Remove orphaned generated guide directories under `welcome/docs/<slug>/`.
  const docsOutDir = path.join(welcomeDir, "docs");
  const removed: string[] = [];
  const entries = await readdir(docsOutDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || expectedSlugs.has(entry.name)) continue;
    const indexPath = path.join(docsOutDir, entry.name, "index.html");
    const existing = await readFile(indexPath, "utf8").catch(() => "");
    if (existing.includes(GENERATED_MARKER)) {
      await rm(path.join(docsOutDir, entry.name), { recursive: true, force: true });
      removed.push(`docs/${entry.name}/`);
    }
  }

  return { written, removed, docCount: docs.length };
}

/** Compare on-disk `web/public/welcome/` generated files against canonical `docs/`. */
export async function checkDocsSync(options: SyncPaths = {}): Promise<{ ok: boolean; drifted: string[] }> {
  const welcomeDir = path.resolve(options.welcomeDir ?? path.join(ROOT, "web", "public", "welcome"));
  const { docs, files } = await buildSyncedDocs(options);
  const expectedSlugs = new Set(docs.map((doc) => doc.slug));
  const drifted: string[] = [];

  for (const file of files) {
    const absPath = path.join(welcomeDir, ...file.relPath.split("/"));
    const onDisk = await readFile(absPath, "utf8").catch(() => null);
    if (onDisk === null || onDisk.replace(/\r\n/g, "\n") !== file.content) {
      drifted.push(file.relPath);
    }
  }

  const docsOutDir = path.join(welcomeDir, "docs");
  const entries = await readdir(docsOutDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || expectedSlugs.has(entry.name)) continue;
    const indexPath = path.join(docsOutDir, entry.name, "index.html");
    const existing = await readFile(indexPath, "utf8").catch(() => "");
    if (existing.includes(GENERATED_MARKER)) {
      drifted.push(`docs/${entry.name}/ (stale)`);
    }
  }

  return { ok: drifted.length === 0, drifted };
}

async function main(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Usage: node scripts/sync-docs.mts [--check]");
    return;
  }
  if (args.includes("--check")) {
    const status = await checkDocsSync();
    if (!status.ok) {
      console.error(`Docs out of sync: ${status.drifted.join(", ")}. Run \`node scripts/sync-docs.mts\`.`);
      process.exitCode = 1;
      return;
    }
    console.log("Docs are in sync.");
    return;
  }
  const result = await syncDocs();
  console.log(`Synced ${result.docCount} docs, release notes and site versions -> ${result.written.length} files${result.removed.length ? ` (removed ${result.removed.length} stale)` : ""}.`);
}

const entryPath = process.argv[1] ? await realpath(process.argv[1]).catch(() => null) : null;
if (entryPath && import.meta.url === pathToFileURL(entryPath).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : "Failed to sync docs");
    process.exitCode = 1;
  });
}
