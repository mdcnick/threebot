// Per-Bot open-tasks tools on the Bots' own MCP server ("bot").
// Requires a Bot's own scoped MCP credentials (mirroring `server/memory-search-mcp.mts`) and
// resolves the caller via `context.botFor(args.threadId)` so one credential can never read or
// mutate another Bot's gateway-owned open-tasks store.
import {
  assertSafeOpenTasksDir,
  OPEN_TASK_FIELD_MAX,
  OPEN_TASK_STATUSES,
  OPEN_TASK_TITLE_MAX,
  OPEN_TASKS_MAX_OPEN,
  readOpenTasks,
  upsertOpenTask,
} from "./open-tasks.mts";
import type { BotRef, McpAuth } from "./vault-mcp.mts";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
type ToolArgs = Record<string, unknown>;

const threadIdProp = {
  type: "string",
  description: "Your main T3 thread id (in your instructions).",
};

/** The open-tasks tools, listed beside Vault, Projects, and Routine Progress on the `bot` MCP server. */
export const OPEN_TASKS_TOOLS = [
  {
    name: "open_tasks_list",
    title: "List open tasks",
    description:
      "Your active, then paused, open tasks, newest first. Check it after a detour or topic change so a paused task isn't dropped.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: threadIdProp,
        includeClosed: {
          type: "boolean",
          description: "Also include recent done and cancelled tasks. Defaults to false.",
        },
      },
      required: ["threadId"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "open_tasks_save",
    title: "Save or update an open task",
    description:
      `Create or update a task in your open-tasks list (at most ${OPEN_TASKS_MAX_OPEN} active/paused tasks). Pass id to update a task; omit it to create one. A closed (done/cancelled) task reopens only with reopen: true. Never include passwords, keys, or tokens.`,
    inputSchema: {
      type: "object",
      properties: {
        threadId: threadIdProp,
        id: {
          type: "string",
          description: "The task to update, or a short lowercase slug (letters, digits, - and _) for a new one. Omit to generate one.",
        },
        title: {
          type: "string",
          description: `Concise plain-English task name (at most ${OPEN_TASK_TITLE_MAX} characters).`,
        },
        status: {
          type: "string",
          enum: [...OPEN_TASK_STATUSES],
          description: 'Defaults to "active" on create, or the current status on update.',
        },
        lastVerified: {
          type: "string",
          description: `The last verified result or checkpoint (at most ${OPEN_TASK_FIELD_MAX} characters; empty string clears it).`,
        },
        nextStep: {
          type: "string",
          description: `The exact next step to resume from (at most ${OPEN_TASK_FIELD_MAX} characters; empty string clears it).`,
        },
        reopen: {
          type: "boolean",
          description: "true only to explicitly reopen a done or cancelled task.",
        },
      },
      required: ["threadId", "title"],
    },
  },
];

const toolJson = (value: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const toolError = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** `context.botFor` and `context.auth` come from the bot MCP server and strictly scope open tasks to the caller's Bot. */
export function createOpenTasksTools({
  stateDir,
  getInstanceId,
  log = (_line: string) => {},
}: {
  stateDir: string;
  getInstanceId?: (botSlug: string) => string;
  log?: (line: string) => void;
}) {
  return async function callOpenTasksTool(
    name: string,
    args: ToolArgs = {},
    context: { botFor?: (threadId: unknown) => Promise<BotRef>; auth?: McpAuth } = {},
  ): Promise<ToolResult> {
    try {
      if (!context.botFor) return toolError("Open tasks need a Bot's threadId.");
      if (name !== "open_tasks_list" && name !== "open_tasks_save") {
        return toolError(`Unknown tool ${name}`);
      }
      // Mirror memory_search: refuse legacy shared or unscoped bearer tokens.
      if (!context.auth || context.auth.legacy || !context.auth.botSlug) {
        return toolError("open_tasks tools require a Bot's own MCP credentials.");
      }
      const bot = await context.botFor(args.threadId);
      if (bot.slug !== context.auth.botSlug) {
        return toolError("That threadId belongs to another Bot. Use your own main thread id from AGENTS.md.");
      }
      await assertSafeOpenTasksDir(stateDir, bot.workspaceRoot);
      const instanceId = bot.openTasksInstanceId ?? getInstanceId?.(bot.slug);
      const verifyInstance = getInstanceId && instanceId
        ? () => getInstanceId(bot.slug) === instanceId
        : undefined;
      switch (name) {
        case "open_tasks_list": {
          if (args.includeClosed !== undefined && typeof args.includeClosed !== "boolean") {
            return toolError("includeClosed must be a boolean.");
          }
          const tasks = await readOpenTasks(stateDir, bot.slug, {
            includeClosed: args.includeClosed === true,
            instanceId,
          });
          return toolJson({ tasks });
        }
        case "open_tasks_save": {
          const saved = await upsertOpenTask(
            stateDir,
            bot.slug,
            {
              id: args.id,
              title: args.title,
              status: args.status,
              lastVerified: args.lastVerified,
              nextStep: args.nextStep,
              reopen: args.reopen,
            },
            { instanceId, verifyInstance },
          );
          // Never log caller-provided IDs or task text into gateway logs.
          log(`open-tasks: ${bot.slug} ${saved.created ? "created" : "updated"} a task (${saved.task.status}, ${saved.tasks.length} open)`);
          return toolJson({ task: saved.task, created: saved.created, openCount: saved.tasks.length });
        }
      }
    } catch (error) {
      return toolError(String((error as { message?: unknown } | null | undefined)?.message ?? error));
    }
  };
}
