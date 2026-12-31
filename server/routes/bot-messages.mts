import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import type { AuditInput, BotApiSession, ThreebotDb } from "../db.mts";
import type { EnvironmentPool } from "../environment-pool.mts";
import { readPayload, SLUG_RE } from "../gateway-http.mts";
import type { Bot } from "../main-bot.mts";
import { pickReply, ROOM_RUN_OVER, type ReplyItem } from "../room-lines.mts";
import { DEFAULT_SETTINGS } from "../rooms.mts";
import { resolveMemberLaunch, type LaunchDefaults } from "../rooms-threads.mts";
import { safeEqual } from "../safe-equal.mts";
import { withTimeout } from "../timeout.mts";
import { createRouter, type RouteContext, type SendFn } from "./router.mts";
import { parseScopedCredentials } from "./scoped-credentials.mts";

type ApiBot = Pick<Bot, "slug" | "name" | "projectId" | "workspaceRoot" | "mainThreadId" |
  "environmentId" | "activeEnvironmentId" | "placements"> & { model?: unknown };
const CONTROL_CHARACTER = /[\x00-\x1f\x7f]/;

type Projection = {
  runs?: { id: string; userMessageId?: string; status: string }[];
  turnItems?: (ReplyItem & { createdAt?: string; startedAt?: string | null })[];
};

function validIdentifier(value: unknown): value is string {
  return typeof value === "string" && Boolean(value.trim()) && value.length <= 128 && !CONTROL_CHARACTER.test(value);
}

function transcript({ turnItems }: Projection) {
  return (turnItems ?? []).slice().sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0)).flatMap(item => {
    const role = item.type === "user_message" || item.type === "user" ? "user"
      : item.type === "assistant_message" || item.type === "assistant" ? "assistant" : null;
    if (!role || typeof item.text !== "string" || !item.text.trim()) return [];
    return [{ id: item.id ?? item.messageId, role, text: item.text,
      createdAt: item.createdAt ?? item.startedAt ?? item.completedAt ?? item.updatedAt ?? null }];
  });
}

export function createBotMessageRoutes({
  db, getBot, environmentPool, launchDefaults, tokens, token, authed, recordAudit, send,
  maxSessionsPerBot = 500, maxConcurrentWaits = 20,
}: {
  db: ThreebotDb;
  getBot: (slug: string) => Promise<ApiBot | null>;
  environmentPool: Pick<EnvironmentPool, "call" | "dispatch">;
  launchDefaults: () => Promise<LaunchDefaults>;
  tokens?: string;
  token?: string;
  authed: (req: IncomingMessage) => Promise<boolean>;
  recordAudit: (entry: AuditInput) => void;
  send: SendFn;
  maxSessionsPerBot?: number;
  maxConcurrentWaits?: number;
}) {
  const router = createRouter();
  const path = /^\/api\/bots\/(.*)\/messages$/;
  const scoped = parseScopedCredentials(tokens?.trim() ?? "");
  const fallback = tokens?.trim() ? undefined : token?.trim();
  const pending = new Map<string, Promise<BotApiSession>>();
  const pendingSessions = new Map<string, number>();
  const sessionCap = Math.max(0, Math.floor(maxSessionsPerBot));
  const waitCap = Math.max(0, Math.floor(maxConcurrentWaits));
  let activeWaits = 0;

  async function launch(bot: ApiBot, sessionId: string) {
    const environmentId = bot.activeEnvironmentId ?? bot.environmentId;
    const call = (tag: string, payload: object) => environmentPool.call(environmentId, tag, payload);
    const { modelSelection } = await resolveMemberLaunch({
      rpc: { call }, bot, settings: { ...DEFAULT_SETTINGS, lead: bot.slug }, defaults: await launchDefaults(),
    });
    const threadId = randomUUID();
    await call("orchestration.launchThread", {
      commandId: randomUUID(), threadId, projectId: bot.projectId, title: bot.name + " API",
      modelSelection, runtimeMode: "approval-required", interactionMode: "default", workspaceStrategy: { type: "root" },
    });
    return db.insertBotApiSession({ botSlug: bot.slug, sessionId, threadId, environmentId });
  }

  function startSession(bot: ApiBot, sessionId: string) {
    const key = bot.slug + ":" + sessionId;
    const existing = pending.get(key);
    if (existing) return existing;
    const pendingCount = pendingSessions.get(bot.slug) ?? 0;
    if (pendingCount + db.countBotApiSessions(bot.slug) >= sessionCap) return null;
    pendingSessions.set(bot.slug, pendingCount + 1);
    const task = launch(bot, sessionId).finally(() => {
      pending.delete(key);
      const left = (pendingSessions.get(bot.slug) ?? 1) - 1;
      if (left) pendingSessions.set(bot.slug, left);
      else pendingSessions.delete(bot.slug);
    });
    pending.set(key, task);
    return task;
  }

  function read({ threadId, environmentId }: BotApiSession, timeoutMs?: number) {
    return environmentPool.call<Projection>(environmentId, "orchestration.getThreadProjection", { threadId }, timeoutMs);
  }

  async function handle({ req, res, match, url }: RouteContext) {
    const respond = (code: number, body: object) => send(res, code, body, { "cache-control": "no-store" });
    let slug: string;
    try { slug = decodeURIComponent(match![1]); } catch { slug = ""; }
    if (!SLUG_RE.test(slug)) return respond(400, { error: "Invalid bot slug" });
    const audit = { action: "bot-api.message", botSlug: slug };
    const bearer = /^Bearer(?:\s+(.*))?$/i.exec(req.headers.authorization ?? "");
    const expected = scoped.get(slug) ?? fallback;
    const allowed = bearer ? expected && safeEqual(bearer[1]?.trim(), expected) : await authed(req);
    if (!allowed) {
      recordAudit({ ...audit, status: "denied" });
      return respond(401, { error: "Unauthorized" });
    }

    const post = req.method === "POST";
    let input: Record<string, unknown> = Object.fromEntries(url.searchParams);
    if (post) {
      const raw = await readPayload(req);
      if (!raw) return respond(413, { error: "Payload exceeds 64 KiB" });
      try {
        input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
      } catch {
        return respond(400, { error: "Invalid JSON" });
      }
      if (!input || typeof input !== "object" || Array.isArray(input)
        || typeof input.message !== "string" || !input.message.trim()) {
        return respond(400, { error: "Supply a nonempty message" });
      }
    }
    const { thread, sessionId, wait, timeoutMs } = input;
    if ((thread !== undefined && !validIdentifier(thread))
      || (sessionId !== undefined && !validIdentifier(sessionId))
      || (!post && !thread && !sessionId)) {
      return respond(400, { error: "Supply a valid thread or sessionId" });
    }
    const requestedThread = typeof thread === "string" ? thread : undefined;
    const requestedSessionId = typeof sessionId === "string" ? sessionId : undefined;
    const bot = await getBot(slug);
    if (!bot?.projectId || !bot.workspaceRoot) return respond(404, { error: "Bot not found" });
    const waiting = post && (wait === true || wait === 1 || wait === "1");
    if (waiting && activeWaits >= waitCap) return respond(429, { error: "Too many waiting requests" });
    if (waiting) activeWaits += 1;
    try {
      let session = requestedThread ? db.botApiThread(slug, requestedThread) : db.botApiSession(slug, requestedSessionId ?? "");
      if (!session && post && !requestedThread) {
        const started = startSession(bot, requestedSessionId ?? randomUUID());
        if (!started) return respond(429, { error: "Too many sessions" });
        session = await started;
      }
      if (!session || (requestedSessionId && session.sessionId !== requestedSessionId) || session.threadId === bot.mainThreadId
        || Object.values(bot.placements ?? {}).some(p => p.mainThreadId === session.threadId)) {
        return respond(404, { error: "Session not found" });
      }
      const { threadId, environmentId } = session;
      const ids = { sessionId: session.sessionId, threadId };
      if (!post) {
        const projection = await read(session);
        const messages = transcript(projection);
        const reply = messages.findLast(item => item.role === "assistant")?.text ?? null;
        db.touchBotApiSession(session);
        return respond(200, { ok: true, status: projection.runs?.at(-1)?.status ?? "running", ...ids, reply, messages });
      }

      const messageId = randomUUID();
      const receipt = await environmentPool.dispatch(environmentId, {
        type: "message.dispatch", commandId: messageId, messageId, threadId, text: input.message,
        attachments: [], createdBy: "user", creationSource: "server", dispatchMode: { type: "queue_after_active" },
      }) as { runId?: string } | null;
      let runId = receipt?.runId ?? null;
      db.touchBotApiSession(session);
      recordAudit({ ...audit, threadId, runId, status: "ok" });
      if (!waiting) {
        return respond(202, { ok: true, status: "running", ...ids, runId });
      }

      const limit = typeof timeoutMs === "number" ? Math.min(60_000, Math.max(1000, timeoutMs)) : 30_000;
      const deadline = Date.now() + limit;
      while (!res.destroyed && Date.now() < deadline) {
        const left = Math.max(1, deadline - Date.now());
        const projection = await withTimeout(read(session, left), left, "Projection timeout").catch(error => {
          if (Date.now() >= deadline || (error instanceof Error && error.message === "Projection timeout")) return null;
          throw error;
        });
        if (!projection || Date.now() >= deadline) break;
        const run = projection.runs?.find(r => runId ? r.id === runId : r.userMessageId === messageId);
        if (run) {
          runId = run.id;
          if (run.status === "completed") {
            const reply = pickReply(projection.turnItems ?? [], runId)?.text ?? null;
            return respond(200, { ok: true, status: "completed", reply, ...ids, runId });
          }
          if (ROOM_RUN_OVER.has(run.status) || run.status === "error") {
            return respond(502, { error: "Bot run failed", ...ids, runId });
          }
        }
        await sleep(Math.max(0, Math.min(250, deadline - Date.now())));
      }
      return respond(202, { ok: true, status: "running", reply: null, ...ids, runId });
    } catch {
      return respond(502, { error: "Bot request failed" });
    } finally {
      if (waiting) activeWaits -= 1;
    }
  }

  router.get(path, handle);
  router.post(path, handle);
  return {
    async handle(req: IncomingMessage, res: ServerResponse, url: URL) {
      const raw = req.url?.split("?")[0];
      if ((req.method === "POST" || req.method === "GET") && raw !== url.pathname
        && (path.test(raw ?? "") || path.test(url.pathname))) {
        send(res, 400, { error: "Invalid bot slug" });
        return true;
      }
      return router.handle(req, res, url);
    },
  };
}
