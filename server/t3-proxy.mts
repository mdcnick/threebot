import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, type Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { environmentPath, type EnvironmentTarget } from "./environment-routes.mts";
import { encodeBody, isCompressible, pickEncoding } from "./static-compression.mts";
import { createPendingQueue, MAX_CLIENT_BUFFERED_BYTES, MAX_UPSTREAM_BUFFERED_BYTES, MAX_WS_PAYLOAD, messageBytes, sendWithin } from "./ws-limits.mts";
import type { HttpError } from "./routes/router.mts";
import { createThrottledLog } from "./t3-transient.mts";
import { environmentCheckFailure } from "./t3rpc.mts";

// Every open chat tab reconnects while T3 restarts: one line per 30 s, not one per tab per retry.
const upstreamErrors = createThrottledLog((line) => console.error(line), { windowMs: 30_000 });

// ---------- T3 HTTP proxy ----------
export async function proxyT3(req: IncomingMessage, res: ServerResponse, t3Path: string, target: EnvironmentTarget) {
  if (res.destroyed || res.closed || res.writableEnded) return;
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.cookie;
  delete headers.connection;
  headers.authorization = `Bearer ${target.token}`;
  delete headers["cf-access-jwt-assertion"];
  // Node 22's fetch decodes gzip, deflate and br, not zstd; since we strip content-encoding below,
  // forwarding a browser's zstd would stream raw compressed bytes to the web app.
  headers["accept-encoding"] = "gzip, deflate, br";
  const controller = new AbortController();
  let clientAborted = false;
  let upstreamFailed = false;
  const abortUpstream = () => {
    if (!res.writableEnded && !upstreamFailed) {
      clientAborted = true;
      controller.abort();
    }
  };
  res.once("close", abortUpstream);
  try {
    // Node's fetch streams a request body from any async iterable (with duplex: "half"), which the DOM's RequestInit doesn't describe.
    const upstream = await fetch(target.baseUrl + t3Path, {
      method: req.method,
      headers: headers as Record<string, string>,
      body: (req.method === "GET" || req.method === "HEAD" ? undefined : req) as unknown as BodyInit | undefined,
      duplex: "half",
      redirect: "manual",
      signal: controller.signal,
    } as RequestInit);
    const out: Record<string, string> = {};
    upstream.headers.forEach((v, k) => {
      if (!["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie"].includes(k)) out[k] = v;
    });
    // A page of chat history is about 800 kB of JSON, and nothing between here and a phone compresses it.
    if (req.method === "GET" && t3Path.startsWith("/api/orchestration/") && upstream.status === 200 && /^application\/json(;|$)/.test(out["content-type"] ?? "")) {
      const raw = Buffer.from(await upstream.arrayBuffer());
      const encoding = isCompressible(".json", raw.length) ? pickEncoding(req.headers["accept-encoding"]) : "identity";
      const encoded = encoding === "br" || encoding === "gzip";
      const body = encoded ? await encodeBody(raw, encoding) : raw;
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, { ...out, vary: [out.vary, "Accept-Encoding"].filter(Boolean).join(", "), ...(encoded ? { "content-encoding": encoding } : {}), "content-length": body.length });
      res.end(body);
      return;
    }
    if (res.destroyed || res.writableEnded) {
      await upstream.body?.cancel().catch(() => {});
      return;
    }
    res.writeHead(upstream.status, out);
    if (upstream.body) {
      const source = Readable.fromWeb(upstream.body as unknown as NodeReadableStream<Uint8Array>);
      source.once("error", () => { if (!clientAborted) upstreamFailed = true; });
      await pipeline(source, res);
    } else {
      res.end();
    }
  } catch (error) {
    if (clientAborted) return;
    // A connection that failed its environment check (verified-t3-connection.mts) answers with its 409 or 503.
    throw environmentCheckFailure(error) ?? error;
  } finally {
    res.off("close", abortUpstream);
  }
}

// ---------- T3 browser stream (the Bots' computer screen) ----------
function proxyPreviewStream(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL, environment: EnvironmentTarget) {
  wss.handleUpgrade(req, socket, head, (client) => {
    const target = new URL(environment.baseUrl.replace(/^http/, "ws") + "/api/preview-stream/ws");
    for (const [k, v] of url.searchParams) target.searchParams.set(k, v);
    const upstream = new WebSocket(target, { headers: { authorization: `Bearer ${environment.token}` }, ...(environment.agent ? { agent: environment.agent } : {}) });
    const queue = createPendingQueue<{ data: RawData; binary: boolean }>(MAX_UPSTREAM_BUFFERED_BYTES);
    upstream.on("open", () => { for (const m of queue.drain()) sendWithin(upstream, m.data, MAX_UPSTREAM_BUFFERED_BYTES, { binary: m.binary }); });
    client.on("message", (data, isBinary) => {
      if (upstream.readyState === WebSocket.OPEN) sendWithin(upstream, data, MAX_UPSTREAM_BUFFERED_BYTES, { binary: isBinary });
      else if (upstream.readyState === WebSocket.CONNECTING && !queue.push({ data, binary: isBinary }, messageBytes(data))) client.terminate();
    });
    upstream.on("message", (data, isBinary) => sendWithin(client, data, MAX_CLIENT_BUFFERED_BYTES, { binary: isBinary }));
    const close = (code: number, reason?: unknown) => {
      try { client.close(code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1011, String(reason ?? "")); } catch {}
      try { upstream.close(); } catch {}
    };
    upstream.on("close", (code, reason) => close(code, reason));
    upstream.on("unexpected-response", (_r, res) => close(4000 + (res.statusCode! % 1000), `upstream ${res.statusCode}`));
    upstream.on("error", () => close(1011, "upstream error"));
    client.on("close", () => { try { upstream.close(); } catch {} });
    client.on("error", () => { try { upstream.close(); } catch {} });
  });
}

// ---------- T3 WebSocket proxy ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD });
/** Chats are text and shrink about 7×. Without context takeover, short messages go out as they are. */
const chatWss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD, perMessageDeflate: { serverNoContextTakeover: true, clientNoContextTakeover: true } });

export async function upgradeT3(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL, { authed, resolveEnvironment }: {
  authed: (req: IncomingMessage) => Promise<boolean>;
  resolveEnvironment: (environmentId: string | null) => Promise<EnvironmentTarget>;
}) {
  let route;
  try { route = environmentPath(url.pathname); } catch { socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); return; }
  const isPreview = route.path === "/api/preview-stream/ws";
  if ((route.path !== "/ws" && !isPreview) || !(await authed(req).catch(() => false))) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return socket.destroy();
  }
  let environment: EnvironmentTarget;
  try { environment = await resolveEnvironment(route.environmentId); } catch (error) {
    socket.end(`HTTP/1.1 ${(error as HttpError).status ?? 502} Environment unavailable\r\nConnection: close\r\n\r\n`); return;
  }
  if (isPreview) return proxyPreviewStream(req, socket, head, url, environment);
  chatWss.handleUpgrade(req, socket, head, (client) => {
    const target = new URL(environment.baseUrl.replace(/^http/, "ws") + "/ws");
    target.searchParams.set("orchestrationProtocol", "2");
    target.searchParams.set("clientSurface", "web");
    target.searchParams.set("clientAppVersion", "bot-0.1.0");
    const upstream = new WebSocket(target, { headers: { authorization: `Bearer ${environment.token}` }, ...(environment.agent ? { agent: environment.agent } : {}) });
    const queue = createPendingQueue<RawData | string>(MAX_UPSTREAM_BUFFERED_BYTES);
    upstream.on("open", () => {
      upstreamErrors.recover(`chat:${environment.baseUrl}`, "upstream ws: T3 answers again");
      for (const m of queue.drain()) sendWithin(upstream, m, MAX_UPSTREAM_BUFFERED_BYTES);
    });
    client.on("message", (data, isBinary) => {
      const msg = isBinary ? data : data.toString();
      if (upstream.readyState === WebSocket.OPEN) sendWithin(upstream, msg, MAX_UPSTREAM_BUFFERED_BYTES);
      else if (upstream.readyState === WebSocket.CONNECTING && !queue.push(msg, messageBytes(msg))) client.terminate();
    });
    upstream.on("message", (data, isBinary) => sendWithin(client, isBinary ? data : data.toString(), MAX_CLIENT_BUFFERED_BYTES));
    const closeBoth = () => { try { client.close(); } catch {} try { upstream.close(); } catch {} };
    upstream.on("close", closeBoth);
    upstream.on("error", (e) => { upstreamErrors.warn(`chat:${environment.baseUrl}`, `upstream ws error ${e.message}`); closeBoth(); });
    client.on("close", closeBoth);
    client.on("error", closeBoth);
  });
}
