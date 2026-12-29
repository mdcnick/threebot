// Import routes: /api/import/*. MCP servers from your other agents, existing agent sessions adopted as Bots,
// and OpenClaw / Hermes workspaces (preview first, then import what the user picked). Values typed for an
// MCP server are secrets: they go to T3 as such and failures here never echo or log them.
//
// Not wired yet: the gateway mounts `createImportRoutes(...).handle` next to the other route modules.
import type { IncomingMessage } from "node:http";
import { parseSkillFrontmatter } from "../bot-skills.mts";
import { createRouter, type RouteContext, type SendFn } from "./router.mts";
import { isFeatureUnsupported } from "../../shared/t3-features.mts";
import type { McpServerInput } from "../mcp-servers.mts";
import type { AgentSession, T3ExtendedRpc } from "../t3-extended-rpc.mts";
import {
  IMPORT_LIMITS, MEMORY_KEY, PREVIEW_LIMITS, SKILL_KEY, importWorkspace, planAgentMcpImports, planToServerInput,
  previewWorkspace,
  type BotSelection, type CategorySelection, type ImportedBotDraft, type PreviewMemoryItem, type PreviewSkillItem,
  type WorkspaceImportTarget, type WorkspacePreview, type WorkspaceSource,
} from "../importers.mts";

export type ImportRoutesOptions = {
  rpc: Pick<T3ExtendedRpc, "agentMcpServers" | "agentSessions">;
  /** The environment's MCP servers (`McpServers.list`), for free names. */
  mcpNames: () => Promise<string[]>;
  /** Save one server (`McpServers.save`). */
  saveMcp: (name: string, input: McpServerInput) => Promise<unknown>;
  /** Make a Bot from an imported T3 thread, history and all. */
  adoptSession: (input: { threadId: string; title: string; agent: string; workspaceRoot: string | null }) => Promise<{ slug: string }>;
  workspace: WorkspaceImportTarget;
  /** Folders the workspace importers may read under (default: the home folder). */
  allowedRoots?: readonly string[];
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
};

const bad = (message: string, status = 400) => Object.assign(new Error(message), { status });
const SOURCES = new Set<WorkspaceSource>(["openclaw", "hermes"]);
/** A selected folder (`root`), in UTF-16 units: long enough for any real path, short enough to refuse a flood. */
const ROOT_MAX = 4096;
/** Selections name entries by key, never by path, and no request has a reason to name more than this many. */
const SELECTION_KEYS_MAX = 400;
/** Bodies carry up to 50 Bots of keys: 192 KiB is far more than any honest request needs. */
const WORKSPACE_BODY = 192 * 1024;
const PREVIEW_BODY = 16 * 1024;

/**
 * The preview text of one memory file: newlines and tabs kept, every other C0/C1 control and every bidi or
 * zero-width format character sanitized, so a file can't reshape how the dialog reads on screen. What is
 * imported is never touched: this is a fragment for the eye, and the file is read from disk again on import.
 */
export function safePreviewText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u2028\u2029]/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "·")
    .replace(/[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, "")
    .replace(/[\u{e0000}-\u{e007f}]/gu, "");
}

/** The first `max` Unicode code points of `text` (never half a surrogate pair), and whether anything was cut. */
export function firstChars(text: string, max: number): { text: string; truncated: boolean } {
  const points = Array.from(text);
  return points.length <= max ? { text, truncated: false } : { text: points.slice(0, max).join(""), truncated: true };
}

/**
 * The preview the browser gets, as an explicit shape: what each Bot would bring, a bounded text-only fragment of
 * each memory file, and what each skill is called and how many files come beside it. A skill folder can be
 * megabytes of scripts, and the import reads the disk again anyway, so no `SKILL.md` or support-file text and no
 * whole memory file ever travels to the browser. The keys are opaque: a path never goes back to the server.
 */
function forBrowser(preview: WorkspacePreview) {
  let memoryBudget = PREVIEW_LIMITS.memoryBytes;
  let previewCapReached = false;
  const bots = preview.bots.map((bot: ImportedBotDraft) => {
    const instructions = firstChars(safePreviewText(bot.instructions), PREVIEW_LIMITS.instructionsChars);
    const memory: PreviewMemoryItem[] = bot.memory.map((file) => {
      const visible = firstChars(safePreviewText(file.text), PREVIEW_LIMITS.memoryChars);
      let preview = visible.text;
      let truncated = visible.truncated;
      // The 256 KiB is for every memory preview of one answer: past it, the row says it was cut and the import
      // still reads the whole file from disk.
      const size = Buffer.byteLength(preview);
      if (previewCapReached || size > memoryBudget) {
        preview = "";
        truncated = true;
        previewCapReached = true;
      } else memoryBudget -= size;
      return {
        key: file.key, ...(file.keys?.length ? { keys: file.keys } : {}), name: file.name,
        preview, truncated, bytes: Buffer.byteLength(file.text),
      };
    });
    const skills: PreviewSkillItem[] = bot.skills.map((skill) => {
      const frontmatter = parseSkillFrontmatter(skill.text);
      const name = firstChars(safePreviewText(frontmatter.name?.trim() || skill.name), PREVIEW_LIMITS.skillNameChars).text;
      const description = firstChars(safePreviewText(frontmatter.description?.trim() ?? ""), PREVIEW_LIMITS.skillDescriptionChars).text;
      return {
        key: skill.key, name, description, supportFileCount: skill.files?.length ?? 0,
        ...(skill.files?.length ? { files: skill.files.map((file) => ({ path: file.path })) } : {}),
      };
    });
    return {
      key: bot.key, name: safePreviewText(bot.name), instructions: instructions.text,
      ...(instructions.truncated ? { instructionsTruncated: true } : {}),
      memory, skills, skillFiles: bot.skillFiles, color: bot.color,
      skipped: bot.skipped, skippedMemory: bot.skippedMemory, skippedSkills: bot.skippedSkills,
      skippedSkillFiles: bot.skippedSkillFiles,
      ...(bot.skippedTruncated ? { skippedTruncated: true } : {}),
      ...(bot.incomplete ? { incomplete: bot.incomplete } : {}),
    };
  });
  return {
    source: preview.source, root: preview.root, bots, skipped: preview.skipped,
    ...(preview.skippedTruncated ? { skippedTruncated: true } : {}),
    ...(previewCapReached ? { previewCapReached: true } : {}),
  };
}

export function createImportRoutes(options: ImportRoutesOptions) {
  const { rpc, send, readBody, requireJson } = options;
  const router = createRouter();
  const safe = (handler: (ctx: RouteContext) => Promise<unknown>) => async (ctx: RouteContext) => {
    try { return send(ctx.res, 200, await handler(ctx), { "cache-control": "no-store" }); }
    catch (error) {
      if (isFeatureUnsupported(error)) return send(ctx.res, 200, { supported: false, feature: error.feature }, { "cache-control": "no-store" });
      const status = Number((error as { status?: number }).status) || 500;
      return send(ctx.res, status, { error: status === 500 ? "Something went wrong importing." : String((error as Error).message) });
    }
  };
  const body = async (req: IncomingMessage, limit = 256 * 1024): Promise<Record<string, unknown>> => {
    requireJson(req);
    const value = await readBody(req, limit);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw bad("Send a JSON object.");
    return value as Record<string, unknown>;
  };
  const source = (value: unknown): WorkspaceSource => {
    if (!SOURCES.has(value as WorkspaceSource)) throw bad("Choose OpenClaw or Hermes.");
    return value as WorkspaceSource;
  };
  const root = (value: unknown) => {
    if (typeof value !== "string" || !value.trim()) return undefined;
    const typed = value.trim();
    if (typed.length > ROOT_MAX) throw bad("That folder path is too long.");
    return typed;
  };
  /** The Bots picked: plain keys, in order and once each. Anything else is a browser bug, not a folder. */
  const workspaceKeys = (value: unknown): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every((key) => typeof key === "string" && key.trim() && key.length <= 200)) throw bad("Choose the Bots to import.");
    // Counted before deduping: a hundred copies of one key are still a request that thinks it picked a hundred Bots.
    if (value.length > IMPORT_LIMITS.bots) throw bad(`Choose up to ${IMPORT_LIMITS.bots} Bots to import.`);
    return [...new Set(value as string[])];
  };
  /** `all` minus the listed keys, or `only` the listed ones; keys are opaque and must look exactly like one. */
  const categorySelection = (value: unknown, category: "skills" | "memory"): { selection: CategorySelection; count: number } => {
    const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
    const field = record?.mode === "all" ? "exclude" : record?.mode === "only" ? "include" : null;
    const list = field ? record![field] : undefined;
    if (!field || !Array.isArray(list)) throw bad(`Choose which ${category === "skills" ? "skills" : "memory files"} to import.`);
    const pattern = category === "skills" ? SKILL_KEY : MEMORY_KEY;
    if (!list.every((key) => typeof key === "string" && pattern.test(key))) throw bad("That content choice doesn't match this preview. Look at the folder again.");
    const unique = [...new Set(list as string[])];
    return { selection: record!.mode === "all" ? { mode: "all", exclude: unique } : { mode: "only", include: unique }, count: list.length };
  };
  /** Which content each picked Bot brings: absent means all of it, exactly as before. */
  const workspaceSelections = (value: unknown, keys: readonly string[]): BotSelection[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw bad("Choose which content to import.");
    if (value.length > IMPORT_LIMITS.bots) throw bad(`Choose content for up to ${IMPORT_LIMITS.bots} Bots.`);
    const picked = new Set(keys);
    const seen = new Set<string>();
    const out: BotSelection[] = [];
    let skills = 0, memory = 0;
    for (const entry of value) {
      const record = entry && typeof entry === "object" && !Array.isArray(entry) ? entry as Record<string, unknown> : null;
      const botKey = typeof record?.botKey === "string" ? record.botKey : "";
      if (!botKey || botKey.length > 200) throw bad("Send the Bot each content choice belongs to.");
      if (seen.has(botKey)) throw bad("Send one content choice per Bot.");
      seen.add(botKey);
      if (!picked.has(botKey)) throw bad("That content choice doesn't belong to a Bot you picked.");
      const selection: BotSelection = { botKey };
      if (record!.skills !== undefined) {
        const chosen = categorySelection(record!.skills, "skills");
        selection.skills = chosen.selection;
        skills += chosen.count;
      }
      if (record!.memory !== undefined) {
        const chosen = categorySelection(record!.memory, "memory");
        selection.memory = chosen.selection;
        memory += chosen.count;
      }
      out.push(selection);
    }
    if (skills > SELECTION_KEYS_MAX) throw bad(`Choose up to ${SELECTION_KEYS_MAX} skills to import.`);
    if (memory > SELECTION_KEYS_MAX) throw bad(`Choose up to ${SELECTION_KEYS_MAX} memory files to import.`);
    return out;
  };

  const plans = async () => planAgentMcpImports(await rpc.agentMcpServers(), await options.mcpNames());

  router.get("/api/import/agent-mcp-servers", safe(async () => ({ supported: true, servers: await plans() })));
  router.post("/api/import/agent-mcp-servers", safe(async ({ req }) => {
    const value = await body(req);
    const picks = Array.isArray(value.items) ? value.items : [];
    if (!picks.length) throw bad("Choose at least one server.");
    // Plans are made again here: the browser only names which ones and the values to enter.
    const byKey = new Map((await plans()).map((plan) => [plan.key, plan]));
    const saved: string[] = [];
    for (const pick of picks.slice(0, 50)) {
      const record = pick && typeof pick === "object" ? pick as Record<string, unknown> : {};
      const plan = byKey.get(String(record.key ?? ""));
      if (!plan) throw bad("That server isn't offered any more. Refresh the list.", 409);
      const values = record.values && typeof record.values === "object" && !Array.isArray(record.values) ? record.values as Record<string, unknown> : {};
      await options.saveMcp(plan.name, planToServerInput(plan, values));
      saved.push(plan.name);
    }
    return { saved };
  }));

  router.get("/api/import/agent-sessions", safe(async () => ({ supported: true, sessions: await rpc.agentSessions.scan() })));
  router.post("/api/import/agent-sessions", safe(async ({ req }) => {
    const ids = (await body(req)).ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 50 || !ids.every((id) => typeof id === "string" && id.length <= 200)) throw bad("Choose up to 50 sessions.");
    const scanned = new Map<string, AgentSession>((await rpc.agentSessions.scan()).map((session) => [session.id, session]));
    const { imported } = await rpc.agentSessions.import(ids as string[]);
    const bots = [];
    for (const { id, threadId } of imported) {
      const session = scanned.get(id);
      const { slug } = await options.adoptSession({ threadId, title: session?.title ?? "Imported session", agent: session?.agent ?? "agent", workspaceRoot: session?.workspaceRoot ?? null });
      bots.push({ id, threadId, slug });
    }
    return { bots };
  }));

  router.post("/api/import/workspace/preview", safe(async ({ req }) => {
    const value = await body(req, PREVIEW_BODY);
    // `keys` re-examines only those Bots with the whole budget ("Load this Bot's content"); absent reads them all.
    const picked = value.keys === undefined ? undefined : workspaceKeys(value.keys);
    if (picked && !picked.length) throw bad("Choose at least one Bot to preview.");
    return { preview: forBrowser(await previewWorkspace(source(value.source), root(value.root), options.allowedRoots, picked ? { keys: picked } : undefined)) };
  }));
  router.post("/api/import/workspace", safe(async ({ req }) => {
    const value = await body(req, WORKSPACE_BODY);
    const picked = workspaceKeys(value.keys);
    if (!picked.length) throw bad("Choose at least one Bot to import.");
    const selections = workspaceSelections(value.selections, picked);
    return importWorkspace({
      source: source(value.source), root: root(value.root), keys: picked, allowedRoots: options.allowedRoots,
      ...(selections.length ? { selections } : {}),
    }, options.workspace);
  }));

  return { handle: router.handle };
}
