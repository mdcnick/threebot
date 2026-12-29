// MCP server routes: /api/mcp*. Bodies can carry secrets, so failures are answered here and never logged.
import type { IncomingMessage } from "node:http";
import { createRouter, type RouteContext, type SendFn } from "./router.mts";
import type { EventStream } from "./events.mts";
import type { McpServers } from "../mcp-servers.mts";

const NAME = "([a-z][a-z0-9_-]{0,47})";
const PROJECT = "([\\w:.-]{1,256})";

export function createMcpRoutes({ mcp, events, send, readBody, requireJson }: {
  mcp: McpServers;
  events: EventStream;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
}) {
  const router = createRouter();
  const safe = (handler: (ctx: RouteContext) => Promise<unknown>) => async (ctx: RouteContext) => {
    try { return send(ctx.res, 200, await handler(ctx), { "cache-control": "no-store" }); }
    catch (error) {
      const status = Number((error as { status?: number }).status) || 500;
      return send(ctx.res, status, { error: status === 500 ? "Something went wrong saving the MCP server." : String((error as Error).message) });
    }
  };
  // A PUT always carries an object: `null` never deletes (that's DELETE).
  const body = async (req: IncomingMessage) => {
    requireJson(req);
    const value = await readBody(req, 64 * 1024);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Object.assign(new Error("Send the server as a JSON object."), { status: 400 });
    return value;
  };
  const changed = (scope: string) => events.emit("mcp", { action: "changed", scope });

  const envOf = (url: URL) => url.searchParams.get("environmentId") || undefined;

  router.get("/api/mcp", safe(({ url }) => mcp.list(envOf(url))));
  // Stage a proposed server without saving it: initialize + tools/list against the edited copy.
  router.post("/api/mcp/verify", safe(async ({ req, url }) => {
    const value = await body(req);
    const name = String(value.name ?? "");
    const projectId = value.projectId === undefined ? undefined : String(value.projectId);
    if (!value.input || typeof value.input !== "object" || Array.isArray(value.input)) throw Object.assign(new Error("Send the proposed server as input."), { status: 400 });
    return mcp.verify(name, value.input, projectId, envOf(url));
  }));
  router.put(new RegExp(`^/api/mcp/servers/${NAME}$`), safe(async ({ req, url, match }) => {
    const result = await mcp.save(match![1], await body(req), envOf(url));
    changed("environment");
    return result;
  }));
  router.delete(new RegExp(`^/api/mcp/servers/${NAME}$`), safe(async ({ url, match }) => {
    const result = await mcp.save(match![1], null, envOf(url));
    changed("environment");
    return result;
  }));
  router.put(new RegExp(`^/api/mcp/projects/${PROJECT}/servers/${NAME}$`), safe(async ({ req, url, match }) => {
    const result = await mcp.saveProject(match![1], match![2], await body(req), envOf(url));
    changed(match![1]);
    return result;
  }));
  router.delete(new RegExp(`^/api/mcp/projects/${PROJECT}/servers/${NAME}$`), safe(async ({ url, match }) => {
    const result = await mcp.saveProject(match![1], match![2], null, envOf(url));
    changed(match![1]);
    return result;
  }));
  router.get(new RegExp(`^/api/mcp/projects/${PROJECT}/effective$`), safe(async ({ url, match }) => ({ servers: await mcp.effective({ projectId: match![1] }, envOf(url)) })));
  router.get(/^\/api\/mcp\/machines\/([a-zA-Z0-9_-]{1,128})$/, safe(async ({ url, match }) => mcp.linked(match![1], url.searchParams.get("projectId") || undefined)));
  router.post("/api/mcp/sync", safe(async ({ req }) => {
    const input = await body(req);
    const result = await mcp.syncToFleet(input);
    changed("fleet");
    return result;
  }));
  router.get("/api/mcp/gateway", safe(({ url }) => {
    const projectId = url.searchParams.has("projectId") ? url.searchParams.get("projectId")! : undefined;
    return mcp.gatewayServers(envOf(url), projectId);
  }));
  router.get("/api/mcp/icons", safe(({ url }) => mcp.icons(envOf(url))));
  router.post(/^\/api\/mcp\/gateway\/(start|complete|sign-out)$/, safe(async ({ req, url, match }) => {
    const step = match![1] === "sign-out" ? "signOut" : match![1] as "start" | "complete";
    const result = await mcp.gatewaySignIn(step, { ...(await body(req)), environmentId: envOf(url) });
    changed("gateway");
    return result;
  }));
  router.post(/^\/api\/mcp\/sign-in\/(start|complete|check)$/, safe(async ({ req, url, match }) => mcp.signIn(match![1] as "start" | "complete" | "check", { ...(await body(req)), environmentId: envOf(url) })));

  return { handle: router.handle };
}
