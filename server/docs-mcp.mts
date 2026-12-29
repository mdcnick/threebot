// Read-only Threebot documentation as a tool on the Bots' own MCP server ("bot").
// Mirrors `server/memory-search-mcp.mts`: exposes one bounded, offline tool (`threebot_docs`)
// so any Bot can list, search, or read the exact docs bundled with the running Threebot version
// (iOS/Android setup, Tailscale/Cloudflare remote access, routines, gate scripts, themes, MCP,
// and troubleshooting) instead of guessing or citing outdated steps.
import {
  DOCS_MAX_QUERY_CHARS,
  DOCS_MAX_SEARCH_LIMIT,
  createDocsRegistry,
  isValidDocSlug,
  type DocsRegistry,
} from "./docs-registry.mts";
import { currentVersion } from "./release.mts";
import type { BotRef, ExtraTools, McpAuth } from "./vault-mcp.mts";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
type ToolArgs = Record<string, unknown>;

export const DOCS_MCP_DEFAULT_SEARCH_LIMIT = 8;
export const DOCS_MCP_DEFAULT_READ_CHARS = 12_000;
export const DOCS_MCP_MIN_READ_CHARS = 500;
export const DOCS_MCP_MAX_READ_CHARS = 24_000;
const MAX_LIST_HEADINGS = 16;

/** Short MCP server instructions appended to `initialize` alongside Vault/Memory/Routine instructions. */
export const DOCS_MCP_INSTRUCTIONS =
  "Also read-only offline Threebot documentation (threebot_docs), matching this running version: list, search, or read its guides.";

/**
 * Ready-to-wire Markdown snippet for Bot system instructions (`server/bot-template.mts` / `AGENTS.md`).
 * Keeps Bots grounded in the exact docs bundled with the running Threebot installation.
 */
export const BOT_DOCS_INSTRUCTIONS_SNIPPET = `## Threebot documentation
- Don't guess how to set up or fix Threebot (phone app, remote access, node sync, MCP, OAuth, routines, Fallback Model Chains, Zero-Token Gate Scripts, themes, updates): \`threebot_docs\` on the \`bot\` MCP server, \`{"action": "search", "query": "..."}\` or \`{"action": "list"}\`, then \`{"action": "read", "slug": "..."}\`.`;

/** Helper returning the Bot system instructions snippet for `threebot_docs`. */
export function docsBotInstructionsSection(): string {
  return BOT_DOCS_INSTRUCTIONS_SNIPPET;
}

/** The read-only documentation tool, listed beside Vault, Memory, Routine Progress, and Projects on `bot`. */
export const DOCS_MCP_TOOLS = [
  {
    name: "threebot_docs",
    title: "Read Threebot documentation",
    description:
      "List, search, or read the offline documentation bundled with this running Threebot version (iOS/Android PWA setup, Web Push, Tailscale & Cloudflare Access, machine linking & node sync, MCP servers & OAuth, connected apps, the Vault, Bot avatars, routines, Fallback Model Chains, Zero-Token Gate Scripts, themes, Bot templates, troubleshooting). Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "search", "read"],
          description: "\"list\": every guide's slug, title, summary and headings; \"search\": guides matching query; \"read\": one guide's Markdown by slug.",
        },
        query: {
          type: "string",
          description: "For \"search\" (required): keywords or a question.",
        },
        slug: {
          type: "string",
          description: "For \"read\" (required): a slug from list or search (e.g. \"mobile-ios\", \"routines\").",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: DOCS_MAX_SEARCH_LIMIT,
          description: `For "search": max results (default ${DOCS_MCP_DEFAULT_SEARCH_LIMIT}).`,
        },
        maxChars: {
          type: "integer",
          minimum: DOCS_MCP_MIN_READ_CHARS,
          maximum: DOCS_MCP_MAX_READ_CHARS,
          description: `For "read": character cap (default ${DOCS_MCP_DEFAULT_READ_CHARS}).`,
        },
      },
      required: ["action"],
    },
    annotations: { readOnlyHint: true },
  },
];

const toolJson = (value: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const toolError = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

function clipMarkdown(content: string, maxChars: number): { content: string; truncated: boolean } {
  if (content.length <= maxChars) return { content, truncated: false };
  const slice = content.slice(0, maxChars);
  const lastBreak = slice.lastIndexOf("\n");
  const cut = lastBreak > Math.floor(maxChars * 0.7) ? slice.slice(0, lastBreak) : slice;
  return {
    content: `${cut.trimEnd()}\n\n… [truncated at ${maxChars} characters]`,
    truncated: true,
  };
}

export type DocsToolsOptions = {
  registry?: DocsRegistry;
  docsDir?: string;
  version?: string;
  log?: (line: string) => void;
};

/**
 * Create the MCP tool handler for `threebot_docs`, mirroring `createMemorySearchTools`.
 * Works 100% offline against the local `DocsRegistry`.
 */
export function createDocsTools(options: DocsToolsOptions = {}) {
  const registry = options.registry ?? createDocsRegistry(options.docsDir ? { docsDir: options.docsDir } : {});
  const version = options.version ?? currentVersion();
  const log = options.log ?? ((_line: string) => {});

  return async function callDocsTool(
    name: string,
    args: ToolArgs = {},
    context: { botFor?: (threadId: unknown) => Promise<BotRef>; auth?: McpAuth } = {},
  ): Promise<ToolResult> {
    try {
      if (name !== "threebot_docs") return toolError(`Unknown tool ${name}`);
      const action = args.action;
      if (action !== "list" && action !== "search" && action !== "read") {
        return toolError("action is required and must be one of \"list\", \"search\", or \"read\".");
      }
      const actor = context.auth?.botSlug ?? "bot";

      if (action === "list") {
        const docs = await registry.list();
        log(`docs: ${actor} listed ${docs.length} guide(s)`);
        return toolJson({
          version,
          count: docs.length,
          docs: docs.map((doc) => ({
            slug: doc.slug,
            title: doc.title,
            summary: doc.summary,
            category: doc.category,
            headings: doc.headings.slice(0, MAX_LIST_HEADINGS),
          })),
        });
      }

      if (action === "search") {
        const rawQuery = args.query;
        if (typeof rawQuery !== "string" || !rawQuery.trim()) {
          return toolError("query is required when action is \"search\".");
        }
        if (rawQuery.length > DOCS_MAX_QUERY_CHARS) {
          return toolError(`query is limited to ${DOCS_MAX_QUERY_CHARS} characters.`);
        }
        const rawLimit = args.limit;
        let limit = DOCS_MCP_DEFAULT_SEARCH_LIMIT;
        if (rawLimit !== undefined) {
          if (typeof rawLimit !== "number" || !Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > DOCS_MAX_SEARCH_LIMIT) {
            return toolError(`limit must be a whole number from 1 to ${DOCS_MAX_SEARCH_LIMIT}.`);
          }
          limit = rawLimit;
        }
        const allHits = await registry.search(rawQuery, { limit: DOCS_MAX_SEARCH_LIMIT });
        const results = allHits.slice(0, limit);
        const cleanQuery = rawQuery.trim().replace(/\s+/gu, " ");
        log(`docs: ${actor} searched "${cleanQuery}" (${allHits.length} match(es))`);
        return toolJson({
          version,
          query: cleanQuery,
          totalMatches: allHits.length,
          truncated: allHits.length > limit,
          results: results.map((hit) => ({
            slug: hit.slug,
            title: hit.title,
            summary: hit.summary,
            category: hit.category,
            score: hit.score,
            matchedHeadings: hit.matchedHeadings,
            snippet: hit.snippet,
          })),
        });
      }

      // action === "read"
      const rawSlug = args.slug;
      if (typeof rawSlug !== "string" || !rawSlug.trim()) {
        return toolError("slug is required when action is \"read\". Call threebot_docs with action \"list\" to see available slugs.");
      }
      if (!isValidDocSlug(rawSlug)) {
        return toolError("Invalid doc slug. Use lowercase letters, digits, and hyphens only.");
      }
      const rawMaxChars = args.maxChars;
      let maxChars = DOCS_MCP_DEFAULT_READ_CHARS;
      if (rawMaxChars !== undefined) {
        if (
          typeof rawMaxChars !== "number"
          || !Number.isInteger(rawMaxChars)
          || rawMaxChars < DOCS_MCP_MIN_READ_CHARS
          || rawMaxChars > DOCS_MCP_MAX_READ_CHARS
        ) {
          return toolError(`maxChars must be a whole number from ${DOCS_MCP_MIN_READ_CHARS} to ${DOCS_MCP_MAX_READ_CHARS}.`);
        }
        maxChars = rawMaxChars;
      }
      const doc = await registry.read(rawSlug);
      if (!doc) {
        return toolError(`No guide found for slug "${rawSlug}". Call threebot_docs with action "list" to see available slugs.`);
      }
      const { content, truncated } = clipMarkdown(doc.content, maxChars);
      log(`docs: ${actor} read "${doc.slug}" (${content.length}/${doc.content.length} chars)`);
      return toolJson({
        version,
        slug: doc.slug,
        title: doc.title,
        summary: doc.summary,
        category: doc.category,
        headings: doc.headings.slice(0, MAX_LIST_HEADINGS),
        sourceFile: doc.sourceFile,
        totalChars: doc.content.length,
        truncated,
        content,
      });
    } catch (error) {
      return toolError(String((error as { message?: unknown } | null | undefined)?.message ?? error));
    }
  };
}

/** Ready-to-wire `ExtraTools` bundle for `combineExtras(...)` inside `server/gateway.mts`. */
export function createDocsExtraTools(options: DocsToolsOptions = {}): ExtraTools {
  return {
    tools: DOCS_MCP_TOOLS,
    instructions: DOCS_MCP_INSTRUCTIONS,
    call: createDocsTools(options),
  };
}
