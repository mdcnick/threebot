// The Bot's memory as a tool on its own MCP server ("bot"): one read-only search over `MEMORY.md`,
// `memory/log.md`, the topic notes and the shared memory file. The snapshot in `AGENTS.md` is bounded
// and the notes are long, so a Bot that half-remembers something looks it up here instead of reading
// every file. It only reads, and it never names a path outside the Bot's own memory.
import { MEMORY_SEARCH_MAX_LIMIT, searchBotMemory } from "./memory-search.mts";
import type { BotRef, McpAuth } from "./vault-mcp.mts";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
type ToolArgs = Record<string, unknown>;

const threadIdProp = { type: "string", description: "Your main T3 thread id (in your instructions)." };

/** The search tool, listed beside the Vault, Projects and progress tools on the same server. */
export const MEMORY_SEARCH_TOOLS = [
  {
    name: "memory_search",
    title: "Search your memory",
    description:
      "Search what you saved earlier: memory/MEMORY.md, the notes in memory/notes/, memory/log.md and the shared memory file. Returns only the matching blocks, each with its path and line numbers; read the file a hit names for its full context. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look for, in words: a topic, decision, person or project. Accents and case don't matter." },
        threadId: threadIdProp,
        scope: { type: "string", enum: ["all", "memory", "shared", "notes", "log"], description: "Only this source. Defaults to all of them." },
        limit: { type: "integer", minimum: 1, maximum: MEMORY_SEARCH_MAX_LIMIT, description: `How many blocks to return, 1 to ${MEMORY_SEARCH_MAX_LIMIT}. Defaults to 10.` },
      },
      required: ["query", "threadId"],
    },
    annotations: { readOnlyHint: true },
  },
];

const toolJson = (value: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const toolError = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/**
 * `sharedFile` is `.botapp/shared-memory.md`, the file every Bot reads; `context.botFor` comes from
 * the bot MCP server and is what scopes the search to the caller's own memory.
 */
export function createMemorySearchTools({ sharedFile, log = (_line: string) => {} }: { sharedFile: string; log?: (line: string) => void }) {
  return async function callMemorySearchTool(
    name: string,
    args: ToolArgs = {},
    context: { botFor?: (threadId: unknown) => Promise<BotRef>; auth?: McpAuth } = {},
  ): Promise<ToolResult> {
    try {
      if (!context.botFor) return toolError("Searching memory needs a Bot's threadId.");
      if (name !== "memory_search") return toolError(`Unknown tool ${name}`);
      // The legacy shared bearer remains only for Vault/Projects; memory search requires a Bot's own bearer.
      if (!context.auth || context.auth.legacy || !context.auth.botSlug) {
        return toolError("memory_search requires a Bot's own MCP credentials.");
      }
      const bot = await context.botFor(args.threadId);
      if (bot.slug !== context.auth.botSlug) {
        return toolError("That threadId belongs to another Bot. Use your own main thread id from AGENTS.md.");
      }
      // A Bot made from a project keeps its memory in `.bot/`, so the paths it reads say so.
      const botDir = bot.adopted ? bot.dataDir : (bot.dataDir ?? bot.workspaceRoot);
      if (!botDir) return toolError("This Bot has no folder to search.");
      const found = await searchBotMemory({
        botDir,
        sharedFile,
        query: args.query,
        scope: args.scope,
        limit: args.limit,
        displayPrefix: bot.adopted ? ".bot/memory" : "memory",
      });
      log(`memory: ${bot.slug} searched ${found.searchedFiles} file(s) for "${found.query.replace(/\s+/gu, " ")}" (${found.totalMatches} match(es))`);
      return toolJson(found);
    } catch (error) {
      return toolError(String((error as { message?: unknown } | null | undefined)?.message ?? error));
    }
  };
}
