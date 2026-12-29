import type { IncomingMessage } from "node:http";
import type { Conversation } from "../../shared/reviewed-actions.mts";
import type { ReviewedActions } from "../reviewed-actions.mts";
import type { ExtraTools } from "../vault-mcp.mts";
import { createRouter, type RouteContext, type SendFn } from "./router.mts";

export function createReviewRoutes({ actions, send, readBody, requireJson }: {
  actions: ReviewedActions;
  send: SendFn;
  readBody: (req: IncomingMessage, limit: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
}) {
  const router = createRouter();
  const headers = { "cache-control": "no-store" };
  const answer = async ({ res }: RouteContext, read: () => unknown) => {
    try {
      return send(res, 200, await read(), headers);
    } catch (error) {
      const status = (error as { status?: number }).status;
      const code = status && [400, 404, 409, 413, 415, 429].includes(status) ? status : 500;
      return send(res, code, { error: code === 409 ? "This draft changed." : "Could not update this draft." }, headers);
    }
  };
  const route = (handler: (source: Conversation, context: RouteContext) => unknown) => async (ctx: RouteContext) => {
    const { url, res } = ctx;
    const threadId = url.searchParams.get("threadId"), environmentId = url.searchParams.get("environmentId") || "local";
    if (!threadId?.trim() || threadId.length > 512 || environmentId.length > 512) return send(res, 400, { error: "Missing conversation." }, headers);
    return answer(ctx, () => handler({ threadId, environmentId }, ctx));
  };
  router.get("/api/reviewed-actions", route(source => actions.list(source)));
  router.get("/api/reviewed-actions/pending", ctx => answer(ctx, () => ({ drafts: actions.proposals() })));
  router.post("/api/reviewed-actions", route(async (source, { req }) => {
    requireJson(req);
    const value = await readBody(req, 128 * 1024);
    if (!value || typeof value.itemId !== "string" || !value.itemId.trim() || value.itemId.length > 768)
      throw Object.assign(new Error("Missing message"), { status: 400 });
    return actions.create(source, value.itemId, value.content);
  }));
  router.post(/^\/api\/reviewed-actions\/([\da-f-]{36})\/(edit|send|decline)$/, route(async (source, { req, match }) => {
    requireJson(req);
    const value = await readBody(req, 128 * 1024);
    return actions.decide(source, match![1], value?.revision, match![2], value?.content);
  }));
  return router;
}

/** Bots may propose a message in their own conversation. Editing, sending and declining belong to the owner. */
export function reviewTools(actions: ReviewedActions): ExtraTools {
  const tool = {
    name: "threebot_propose_message",
    description: "Prepare one editable draft in your main Threebot chat for owner review. This tool cannot send. Use it when asked for a draft or review before sending. Wait for the owner's decision and do not send a second copy.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["threadId", "kind", "to", "text"],
      properties: {
        threadId: { type: "string", description: "Your main T3 thread ID." },
        kind: { type: "string", enum: ["bot", "email", "sms"] },
        to: { type: "string", description: "Bot slug, comma-separated email addresses, or one international phone number starting with +." },
        subject: { type: "string", description: "Required for email." },
        cc: { type: "string", description: "Optional comma-separated email addresses." },
        text: { type: "string", description: "Plain text message for review." },
      },
    },
  };
  return {
    tools: [tool],
    async call(name, args, { botFor, auth }) {
      if (name !== tool.name || !auth.botSlug) throw new Error("Proposing messages requires a Bot identity.");
      const owner = await botFor(args.threadId);
      const source = await actions.target(owner.slug);
      if (auth.botSlug !== owner.slug || source.threadId !== args.threadId) throw new Error("Use your main conversation.");
      let input = args;
      if (args.kind === "bot") {
        if (args.to === owner.slug) throw new Error("A draft can't go to your own chat. Choose another Bot's slug.");
        const to = await actions.target(String(args.to ?? "")).catch(() => null);
        if (!to) throw new Error("No visible Bot has that slug, or it has no main chat yet. Check the Bots' .bot/bot.json files.");
        // Another Bot record can still hold this conversation: that is still your own chat (#555).
        if (to.threadId === source.threadId && to.environmentId === source.environmentId) throw new Error("A draft can't go to your own chat. Choose another Bot's slug.");
        input = { ...args, to };
      }
      const action = await actions.create({ threadId: source.threadId, environmentId: source.environmentId }, null, input).catch((error: { status?: number }) => {
        throw new Error(error?.status === 429 ? "Too many drafts wait for the owner. Ask them to review or decline the pending ones."
          : error?.status === 409 ? "The recipient changed while preparing the draft. Try again."
          : "Check the recipient and message: email needs a subject and valid addresses, SMS one number starting with +, and the text can't be empty.");
      });
      return { content: [{ type: "text", text: JSON.stringify({ id: action.id, status: "proposed", sent: false }) }] };
    },
  };
}
