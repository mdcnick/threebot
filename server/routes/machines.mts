// Machine, remote thread, T3 ThreadHandoff, Bot failover, and Threebot cluster routes:
// /api/machines*, /api/thread-link, /api/handoff/*, /api/bots/:slug/(failover|snapshot), /api/cluster/*.
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { createRouter, type SendFn } from "./router.mts";
import type { EventStream } from "./events.mts";
import type { EnvironmentTarget } from "../environment-routes.mts";
import type { AuditInput } from "../db.mts";
import { remoteNodeOrigin, type Machine } from "../machines.mts";
import type { HandoffService } from "../handoff.mts";
import { parseSyncCapabilitiesHeader, SYNC_CAPABILITIES, SYNC_CAPABILITIES_HEADER, type NodeSync } from "../node-sync.mts";
import { isPrivatePeerAddress, resolvePeerAddresses } from "../peer-network.mts";
import type { T3StreamHandle } from "../t3-adapter.mts";
import { T3ToolError } from "../t3-mcp.mts";
import { parseModelSelection, type ModelSelection } from "../target-model.mts";

export function createMachineRoutes({
  machines,
  machineFor,
  readLinkedThread,
  streamLinkedThread,
  t3McpCall,
  resolveEnvironment,
  resolveThreadLink,
  handoff,
  failoverBot,
  snapshotBot,
  nodeSync,
  selfNodeInfo,
  recordAudit,
  events,
  send,
  readBody,
  requireJson,
}: {
  machines: {
    list: (opts?: { maxAge?: number; refreshHealth?: boolean }) => Promise<{ machines: Machine[]; linksSupported: boolean }>;
    pair: (environmentId: string, code: string, url?: string) => Promise<{ baseUrl: string } & Record<string, unknown>>;
    autoPair?: (environmentId: string) => Promise<{ environmentId: string; baseUrl: string }>;
    autoPairEligible?: () => Promise<Array<{ environmentId: string; baseUrl: string }>>;
    unpair: (environmentId: string) => Promise<unknown>;
  };
  machineFor: (environmentId: string) => Promise<Machine>;
  readLinkedThread: (environmentId: string, threadId: string, after: number | null) => Promise<unknown>;
  streamLinkedThread?: (environmentId: string, threadId: string, onItem: (item: unknown) => void) => Promise<T3StreamHandle | null>;
  t3McpCall: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  resolveEnvironment: (environmentId: string) => Promise<EnvironmentTarget>;
  resolveThreadLink: (ref: { environmentId: string; threadId: string }) => Promise<string>;
  handoff?: HandoffService;
  failoverBot?: (slug: string, input: { targetEnvironmentId?: string; userMessage?: string; modelSelection?: ModelSelection }) => Promise<unknown>;
  snapshotBot?: (slug: string) => Promise<unknown>;
  nodeSync?: NodeSync;
  recordAudit?: (entry: AuditInput) => void;
  selfNodeInfo?: () => Promise<{ id: string; label: string; url: string }>;
  events: EventStream;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
}) {
  const router = createRouter();

  router.get("/api/machines", async ({ res, url }) => {
    const refreshHealth = url.searchParams.get("fresh") === "1";
    const { machines: list, linksSupported } = await machines.list({ refreshHealth });
    return send(res, 200, { machines: list, linksSupported }, { "cache-control": "no-store" });
  });

  router.post("/api/machines/auto-pair", async ({ res }) => {
    if (!machines.autoPairEligible) return send(res, 409, { error: "Automatic pairing is unavailable." });
    const paired = await machines.autoPairEligible();
    if (paired.length) events.emit("machines", { action: "paired" });
    return send(res, 200, { paired }, { "cache-control": "no-store" });
  });

  router.post(/^\/api\/machines\/([a-zA-Z0-9_-]{1,128})\/auto-pair$/, async ({ res, match }) => {
    if (!machines.autoPair) return send(res, 409, { error: "Automatic pairing is unavailable." });
    const paired = await machines.autoPair(match![1]);
    console.log(`machines: auto-paired ${match![1]} via T3 peer link at ${new URL(paired.baseUrl).host}`);
    events.emit("machines", { action: "paired", environmentId: match![1] });
    return send(res, 200, paired, { "cache-control": "no-store" });
  });

  router.post(/^\/api\/machines\/([a-zA-Z0-9_-]{1,128})\/pair$/, async ({ req, res, match }) => {
    requireJson(req);
    const body = await readBody(req, 8192);
    const paired = await machines.pair(match![1], body?.code, typeof body?.url === "string" && body.url ? body.url : undefined);
    console.log(`machines: paired ${match![1]} directly at ${new URL(paired.baseUrl).host}`);
    events.emit("machines", { action: "paired", environmentId: match![1] });
    return send(res, 200, paired);
  });

  router.delete(/^\/api\/machines\/([a-zA-Z0-9_-]{1,128})\/pair$/, async ({ res, match }) => {
    const result = await machines.unpair(match![1]);
    events.emit("machines", { action: "unpaired", environmentId: match![1] });
    return send(res, 200, result);
  });

  // Live SSE stream for a linked thread via T3's native `peerLinks.subscribeThread` (`linkThreadStream`).
  router.get(/^\/api\/machines\/([a-zA-Z0-9_-]{1,128})\/threads\/([\w:.-]{1,256})\/stream$/, async ({ req, res, match }) => {
    const [, environmentId, threadId] = match!;
    let closed = res.destroyed || res.writableEnded;
    let handle: T3StreamHandle | null = null;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      try { handle?.cancel(); } catch {}
    };
    // Before any await: someone who leaves while resolving the machine or opening the stream must end it.
    res.on("close", cleanup);
    const machine = await machineFor(environmentId);
    if (closed || res.destroyed) return;
    if (machine.route === "none") return send(res, 409, { error: `The link to ${machine.label} has expired. Link it again in T3 Code.` });
    if (!streamLinkedThread) return send(res, 409, { error: "Live linked thread streaming is not available on this T3 Code." });
    try {
      handle = await streamLinkedThread(environmentId, threadId, (item) => {
        if (!closed) res.write(`event: item\ndata: ${JSON.stringify(item)}\n\n`);
      });
    } catch (error) {
      if (closed || res.destroyed) return;
      return send(res, machine.status === "online" ? 502 : 503, { error: (error as Error).message || "Couldn't open linked thread stream." });
    }
    if (closed || res.destroyed) { try { handle?.cancel(); } catch {} return; }
    if (!handle) return send(res, 409, { error: "Live linked thread streaming is not supported by this T3 Code." });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
    res.write(`event: hello\ndata: ${JSON.stringify({ environmentId, threadId, machine })}\n\n`);
    heartbeat = setInterval(() => { if (!closed) res.write(": keepalive\n\n"); }, 20_000);
    handle.done.then(() => { if (!closed) { res.write("event: end\ndata: {}\n\n"); res.end(); cleanup(); } })
      .catch((error) => { if (!closed) { res.write(`event: error\ndata: ${JSON.stringify({ error: (error as Error)?.message ?? "Stream ended" })}\n\n`); res.end(); cleanup(); } });
  });

  router.any(/^\/api\/machines\/([a-zA-Z0-9_-]{1,128})\/threads\/([\w:.-]{1,256})(\/messages)?$/, async ({ req, res, url, match }) => {
    const [, environmentId, threadId, messages] = match!;
    const machine = await machineFor(environmentId);
    if (machine.route === "none") return send(res, 409, { error: `The link to ${machine.label} has expired. Link it again in T3 Code.` });
    try {
      if (!messages && req.method === "GET") {
        const after = url.searchParams.get("after");
        return send(res, 200, { machine, read: await readLinkedThread(environmentId, threadId, after !== null && /^\d{1,9}$/.test(after) ? Number(after) : null) }, { "cache-control": "no-store" });
      }
      if (messages && req.method === "POST") {
        requireJson(req);
        const text = String((await readBody(req, 256 * 1024))?.text ?? "").trim();
        if (!text) return send(res, 400, { error: "Write a message first" });
        return send(res, 200, await t3McpCall("t3_thread_send", { environmentId, threadId, message: text, mode: "auto", clientRequestId: randomUUID() }));
      }
    } catch (error) {
      if (error instanceof T3ToolError) return send(res, machine.status === "online" ? error.status : 503, { error: machine.status === "online" ? error.message : `${machine.label} isn't reachable right now${machine.status === "asleep" ? " (it's asleep)" : ""}.` });
      throw error;
    }
    return send(res, 405, { error: "method not allowed" });
  });

  // ---------- Native T3 ThreadHandoff (move a thread or Bot across linked machines) ----------
  router.get("/api/handoff/options", async ({ res, url }) => {
    if (!handoff) return send(res, 200, { supported: false, options: [] }, { "cache-control": "no-store" });
    const threadId = url.searchParams.get("threadId") ?? "";
    const environmentId = url.searchParams.get("environmentId") || undefined;
    if (!/^[\w:.-]{1,256}$/.test(threadId)) return send(res, 400, { error: "Invalid threadId" });
    return send(res, 200, await handoff.options({ environmentId, threadId }), { "cache-control": "no-store" });
  });

  router.post("/api/handoff/start", async ({ req, res }) => {
    if (!handoff) return send(res, 409, { error: "Thread handoff is not available." });
    requireJson(req);
    const body = await readBody(req, 16_384);
    const input = {
      sourceEnvironmentId: typeof body?.sourceEnvironmentId === "string" ? body.sourceEnvironmentId : undefined,
      threadId: String(body?.threadId ?? ""),
      targetEnvironmentId: String(body?.targetEnvironmentId ?? ""),
      projectId: typeof body?.projectId === "string" ? body.projectId : undefined,
      turnItemId: typeof body?.turnItemId === "string" ? body.turnItemId : undefined,
      botSlug: typeof body?.botSlug === "string" ? body.botSlug : undefined,
    };
    const result = await handoff.start(input);
    recordAudit?.({ action: "handoff.start", botSlug: input.botSlug, threadId: input.threadId, target: input.targetEnvironmentId, details: { state: result.handoff.state } });
    if (result.bot) events.emit("bots", { action: "moved", slug: result.bot.slug });
    return send(res, 200, result, { "cache-control": "no-store" });
  });

  router.post("/api/handoff/cancel", async ({ req, res }) => {
    if (!handoff) return send(res, 409, { error: "Thread handoff is not available." });
    requireJson(req);
    const body = await readBody(req, 8192);
    return send(res, 200, await handoff.cancel({
      environmentId: typeof body?.environmentId === "string" ? body.environmentId : undefined,
      threadId: String(body?.threadId ?? ""),
      turnItemId: typeof body?.turnItemId === "string" ? body.turnItemId : undefined,
    }));
  });

  router.post("/api/handoff/adopt", async ({ req, res }) => {
    if (!handoff) return send(res, 409, { error: "Thread handoff is not available." });
    requireJson(req);
    const body = await readBody(req, 8192);
    return send(res, 200, await handoff.adopt({
      environmentId: typeof body?.environmentId === "string" ? body.environmentId : undefined,
      threadId: String(body?.threadId ?? ""),
    }));
  });

  // ---------- Unplanned Bot failover & portable context snapshot ----------
  router.post(/^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/failover$/, async ({ req, res, match }) => {
    if (!failoverBot) return send(res, 409, { error: "Bot failover is not configured." });
    requireJson(req);
    const body = await readBody(req, 65_536);
    const modelSelection = parseModelSelection(body?.modelSelection);
    const result = await failoverBot(match![1], {
      targetEnvironmentId: typeof body?.targetEnvironmentId === "string" ? body.targetEnvironmentId : undefined,
      userMessage: typeof body?.userMessage === "string" ? body.userMessage : undefined,
      ...(modelSelection ? { modelSelection } : {}),
    });
    events.emit("bots", { action: "failover", slug: match![1] });
    return send(res, 200, result, { "cache-control": "no-store" });
  });

  router.post(/^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/snapshot$/, async ({ res, match }) => {
    if (!snapshotBot) return send(res, 409, { error: "Context snapshots are not configured." });
    return send(res, 200, await snapshotBot(match![1]), { "cache-control": "no-store" });
  });

  // ---------- Threebot peer node cluster management ----------
  async function primaryNodeAddress() {
    const self = await selfNodeInfo?.().catch(() => null);
    const primaryUrl = self ? remoteNodeOrigin(self.url) : null;
    if (!primaryUrl) return { primaryUrl, primaryUrlAccess: null };
    const addresses = await resolvePeerAddresses(new URL(primaryUrl), { allowPublic: true }).catch(() => null);
    const primaryUrlAccess = addresses
      ? addresses.every(({ address }) => isPrivatePeerAddress(address)) ? "private" : "public"
      : "unverified";
    return { primaryUrl, primaryUrlAccess };
  }

  router.get("/api/cluster/status", async ({ res }) => {
    if (!nodeSync) return send(res, 200, { enabled: false, peers: [] }, { "cache-control": "no-store" });
    const [status, address] = await Promise.all([nodeSync.status(), primaryNodeAddress()]);
    return send(res, 200, { enabled: true, ...status, ...address }, { "cache-control": "no-store" });
  });

  router.post("/api/cluster/join-code", async ({ res }) => {
    if (!nodeSync) return send(res, 409, { error: "Cluster sync is not enabled." });
    const address = await primaryNodeAddress();
    return send(res, 200, { ...(await nodeSync.createJoinCode()), ...address }, { "cache-control": "no-store" });
  });

  router.post("/api/cluster/join", async ({ req, res }) => {
    if (!nodeSync || !selfNodeInfo) return send(res, 409, { error: "Cluster sync is not enabled." });
    requireJson(req);
    const body = await readBody(req, 8192);
    const self = await selfNodeInfo();
    const result = await nodeSync.joinPeer({
      peerUrl: String(body?.peerUrl ?? ""),
      code: String(body?.code ?? ""),
      self,
    });
    recordAudit?.({ action: "cluster.join", target: result.peer.id, details: { clusterId: result.clusterId } });
    events.emit("bots", { action: "synced" });
    events.emit("machines", { action: "cluster" });
    return send(res, 200, result, { "cache-control": "no-store" });
  });

  router.post("/api/cluster/sync", async ({ res }) => {
    if (!nodeSync) return send(res, 409, { error: "Cluster sync is not enabled." });
    const results = await nodeSync.syncAll();
    events.emit("bots", { action: "synced" });
    return send(res, 200, { results }, { "cache-control": "no-store" });
  });

  router.delete("/api/cluster/peers", async ({ req, res }) => {
    if (!nodeSync) return send(res, 409, { error: "Cluster sync is not enabled." });
    requireJson(req);
    const body = await readBody(req, 4096);
    return send(res, 200, await nodeSync.removePeer(String(body?.peer ?? "")));
  });

  router.get("/api/thread-link", async ({ res, url }) => {
    const environmentId = url.searchParams.get("environmentId") ?? "";
    const threadId = url.searchParams.get("threadId") ?? "";
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(environmentId) || !/^[\w:%.-]{1,1024}$/.test(threadId)) return send(res, 400, { error: "Invalid thread reference" });
    // Machines the gateway can reach (paired, configured, or linked in T3) stay inside the app;
    // anything else keeps the existing T3 handoff.
    const reachable = url.searchParams.get("handoff") !== "t3" && (await resolveEnvironment(environmentId).then(() => true, () => false)
      || (await machines.list().catch(() => null))?.machines.some((machine) => machine.environmentId === environmentId && !machine.local && machine.route !== "none"));
    if (reachable) {
      res.writeHead(302, { location: `/?environment=${encodeURIComponent(environmentId)}&thread=${encodeURIComponent(threadId)}`, "cache-control": "no-store" });
      return res.end();
    }
    const href = await resolveThreadLink({ environmentId, threadId });
    res.writeHead(302, { location: href, "cache-control": "no-store", "referrer-policy": "no-referrer" });
    return res.end();
  });

  return { handle: router.handle };
}

/**
 * Peer-to-peer cluster sync routes mounted before browser session auth.
 * Protected by either a one-time join code (`/api/cluster/redeem`) or the cluster bearer token
 * (`/api/cluster/manifest`, `/api/cluster/file`).
 */
export function createClusterPeerRoutes({
  nodeSync,
  recordAudit,
  selfLabel,
  onSynced,
  send,
  readBody,
  requireJson,
}: {
  nodeSync: NodeSync;
  recordAudit?: (entry: AuditInput) => void;
  selfLabel: () => Promise<{ id: string; label: string }>;
  onSynced?: (paths: string[]) => Promise<unknown> | unknown;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
}) {
  const router = createRouter();

  router.post("/api/cluster/redeem", async ({ req, res }) => {
    requireJson(req);
    const body = await readBody(req, 8192);
    const redeemed = await nodeSync.redeemJoinCode({
      code: String(body?.code ?? ""),
      id: String(body?.id ?? ""),
      label: String(body?.label ?? ""),
      url: String(body?.url ?? ""),
    });
    recordAudit?.({ action: "cluster.join", target: String(body?.id || body?.label || "peer"), details: { clusterId: redeemed.clusterId } });
    const me = await selfLabel().catch(() => ({ id: "local", label: "Threebot" }));
    return send(res, 200, { ...redeemed, peerId: me.id, peerLabel: me.label }, { "cache-control": "no-store" });
  });

  router.get("/api/cluster/manifest", async ({ req, res }) => {
    if (!(await nodeSync.verifyBearer(req.headers.authorization))) return send(res, 401, { error: "invalid cluster token" });
    const clientCapabilities = parseSyncCapabilitiesHeader(req.headers[SYNC_CAPABILITIES_HEADER]);
    const environmentId = await nodeSync.selfEnvironmentId();
    return send(
      res,
      200,
      {
        files: await nodeSync.manifest({ clientCapabilities }),
        capabilities: SYNC_CAPABILITIES,
        ...(environmentId ? { environmentId } : {}),
      },
      { "cache-control": "no-store" },
    );
  });

  router.get("/api/cluster/file", async ({ req, res, url }) => {
    if (!(await nodeSync.verifyBearer(req.headers.authorization))) return send(res, 401, { error: "invalid cluster token" });
    const rel = url.searchParams.get("path") ?? "";
    const clientCapabilities = parseSyncCapabilitiesHeader(req.headers[SYNC_CAPABILITIES_HEADER]);
    const file = await nodeSync.readSyncFile(rel, { clientCapabilities });
    if (!file) return send(res, 404, { error: "not found" });
    res.writeHead(200, { "content-type": "application/octet-stream", "x-sync-sha256": file.sha256, "x-sync-mtime": String(file.mtimeMs), "cache-control": "no-store" });
    res.end(file.bytes);
  });

  router.put("/api/cluster/file", async ({ req, res }) => {
    if (!(await nodeSync.verifyBearer(req.headers.authorization))) return send(res, 401, { error: "invalid cluster token" });
    requireJson(req);
    const body = await readBody(req, 15 * 1024 * 1024);
    const rel = String(body?.path ?? "");
    const mtimeMs = Number(body?.mtimeMs) || Date.now();
    const epoch = typeof body?.epoch === "number" ? body.epoch : undefined;
    const incomingStarter = typeof body?.starter === "boolean" ? body.starter : undefined;
    const senderEnvironmentId = typeof body?.senderEnvironmentId === "string" && body.senderEnvironmentId.trim() && body.senderEnvironmentId.trim() !== "local"
      ? body.senderEnvironmentId.trim()
      : undefined;
    const clientCapabilities = parseSyncCapabilitiesHeader(req.headers[SYNC_CAPABILITIES_HEADER]);
    const bytes = Buffer.from(String(body?.contentBase64 ?? ""), "base64");
    const applied = await nodeSync.applyIncomingFile(rel, bytes, mtimeMs, epoch, {
      ...(incomingStarter !== undefined ? { incomingStarter } : {}),
      ...(senderEnvironmentId ? { senderEnvironmentId } : {}),
      clientCapabilities,
    });
    if (applied) await onSynced?.([rel]);
    return send(res, 200, { applied }, { "cache-control": "no-store" });
  });

  return { handle: router.handle };
}
