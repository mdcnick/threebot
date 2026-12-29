// A profile's T3 Code token goes only to the T3 Code environment that profile was set up with. Checking
// `/.well-known/t3/environment` first and then sending the token is not enough on its own: the check and
// the credentialed request are two connections, and another server can take the address in between (on
// Windows a connect to a closed port retries for about two seconds, so a server that binds the port during
// those retries receives the request). So each new connection to that address proves which environment
// it reaches, on that same socket, before it carries anything else. An established TCP connection cannot
// move to another process, so every request it then carries goes to the environment it proved.
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import net from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import type { Agent as UndiciAgent, buildConnector as UndiciBuildConnector } from "undici";
import { SCOPED_VERIFIED_DISPATCHER, differentEnvironmentError, environmentCheckFailure, unavailableError, type EnvironmentCheckError, type ScopedVerifiedDispatcherFactory } from "./t3rpc.mts";

export { differentEnvironmentError, unavailableError };

type ConnectOptions = UndiciBuildConnector.Options;
type ConnectCallback = UndiciBuildConnector.Callback;
type ConnectFn = (options: ConnectOptions, callback: ConnectCallback) => void;
type AgentConstructor = new (options?: Record<string, unknown>) => UndiciAgent;

// Load optional `undici` package when server/node_modules is present, and otherwise reuse Node's
// built-in undici `Agent` (available in Node >= 22) with a pure node:net/node:tls connector so
// standalone CLI invocations without node_modules keep identical same-socket verification.
const builtinGlobalDispatcher = (globalThis as Record<symbol, unknown>)[Symbol.for("undici.globalDispatcher.2")]
  ?? (globalThis as Record<symbol, unknown>)[Symbol.for("undici.globalDispatcher.1")];

let undiciRuntime: { Agent: AgentConstructor; buildConnector?: typeof UndiciBuildConnector } | null | undefined;

/**
 * Extracts Node's built-in undici `Agent` constructor from a global dispatcher.
 * Accepts only a genuine `Agent` (or the inner `no proxy agent` of `EnvHttpProxyAgent` when
 * Node runs with `--use-env-proxy`), returning `null` for incompatible dispatchers so callers
 * fail closed instead of constructing a proxy/mock dispatcher that ignores `{ connect }`.
 */
export function resolveBuiltinAgentConstructor(dispatcher: unknown): AgentConstructor | null {
  if (!dispatcher || typeof dispatcher !== "object") return null;
  const candidate = dispatcher as { constructor?: unknown; dispatch?: unknown };
  if (typeof candidate.dispatch !== "function" || typeof candidate.constructor !== "function") return null;
  const ctorName = (candidate.constructor as { name?: unknown }).name;
  if (ctorName === "Agent") return candidate.constructor as AgentConstructor;
  if (ctorName === "EnvHttpProxyAgent") {
    const sym = Object.getOwnPropertySymbols(dispatcher).find((s) => s.description === "no proxy agent");
    if (sym) {
      const inner = (dispatcher as Record<symbol, unknown>)[sym] as { constructor?: unknown; dispatch?: unknown } | undefined;
      if (
        inner
        && typeof inner.dispatch === "function"
        && typeof inner.constructor === "function"
        && (inner.constructor as { name?: unknown }).name === "Agent"
      ) {
        return inner.constructor as AgentConstructor;
      }
    }
  }
  return null;
}

function loadUndiciRuntime(): { Agent: AgentConstructor; buildConnector?: typeof UndiciBuildConnector } {
  if (undiciRuntime !== undefined) {
    if (!undiciRuntime) throw new Error("Verified T3 connection dispatcher is unavailable in this Node runtime");
    return undiciRuntime;
  }
  try {
    const req = createRequire(import.meta.url);
    const mod = req("undici") as { Agent?: AgentConstructor; buildConnector?: typeof UndiciBuildConnector };
    if (typeof mod?.Agent === "function") {
      undiciRuntime = { Agent: mod.Agent, buildConnector: typeof mod.buildConnector === "function" ? mod.buildConnector : undefined };
      return undiciRuntime;
    }
  } catch { /* Standalone checkout without node_modules: fall back to Node's built-in undici Agent. */ }
  // Touch globalThis.fetch so lazy undici initialization (Node 22) populates the global dispatcher symbol.
  if (!builtinGlobalDispatcher) void globalThis.fetch;
  const fallback = builtinGlobalDispatcher
    ?? (globalThis as Record<symbol, unknown>)[Symbol.for("undici.globalDispatcher.2")]
    ?? (globalThis as Record<symbol, unknown>)[Symbol.for("undici.globalDispatcher.1")];
  const BuiltinAgent = resolveBuiltinAgentConstructor(fallback);
  if (BuiltinAgent) {
    undiciRuntime = { Agent: BuiltinAgent };
    return undiciRuntime;
  }
  undiciRuntime = null;
  throw new Error("Verified T3 connection dispatcher is unavailable in this Node runtime");
}

function createRawConnector(timeoutMs: number): ConnectFn {
  return (options, callback) => {
    const secure = options.protocol === "https:";
    const host = String(options.hostname ?? "").replace(/^\[|\]$/gu, "");
    const port = Number(options.port || defaultPort(options.protocol ?? "http:"));
    const socket = secure
      ? tls.connect({
        host,
        port,
        servername: options.servername || (net.isIP(host) ? undefined : host),
        ALPNProtocols: ["http/1.1"],
      })
      : net.connect({ host, port });
    let done = false;
    const finish = (error: Error | null, result: net.Socket | tls.TLSSocket | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.off("error", onError);
      socket.off(secure ? "secureConnect" : "connect", onConnect);
      if (error || !result) {
        socket.destroy();
        callback(error ?? new Error("Connection failed"), null);
      } else {
        callback(null, result);
      }
    };
    const onError = (error: Error) => finish(error, null);
    const onConnect = () => finish(null, socket);
    const timer = setTimeout(() => finish(new Error("Timed out connecting"), null), timeoutMs);
    timer.unref?.();
    socket.once("error", onError);
    socket.once(secure ? "secureConnect" : "connect", onConnect);
  };
}

/** Unverified `pipelining: 0` dispatcher for credential-free environment probes, usable with or without node_modules. */
export function createPlainT3Dispatcher(): UndiciAgent {
  const { Agent } = loadUndiciRuntime();
  return new Agent({ pipelining: 0 });
}

const MAX_HEAD_BYTES = 16 * 1024;
const MAX_BODY_BYTES = 64 * 1024;
/** Total bytes allowed for the whole response on the wire (head, body, chunk framing, extensions, trailers). */
const MAX_WIRE_BYTES = MAX_HEAD_BYTES + MAX_BODY_BYTES + 16 * 1024;
const VERIFY_TIMEOUT_MS = 5_000;

type Parsed = { end: number; status: number; headers: Map<string, string>; body: Buffer };

/** One complete HTTP/1.1 response at the start of `buffer`, or null while more bytes are needed. Throws on anything malformed. */
export function parseHttpResponse(buffer: Buffer): Parsed | null {
  if (buffer.length > MAX_WIRE_BYTES) throw new Error("response too large");
  const headEnd = buffer.indexOf("\r\n\r\n");
  if (headEnd === -1) {
    if (buffer.length > MAX_HEAD_BYTES) throw new Error("response head too large");
    return null;
  }
  if (headEnd > MAX_HEAD_BYTES) throw new Error("response head too large");
  const [statusLine = "", ...lines] = buffer.subarray(0, headEnd).toString("latin1").split("\r\n");
  const match = /^HTTP\/1\.([01]) (\d{3})(?: |$)/u.exec(statusLine);
  if (!match) throw new Error("not an HTTP/1.x response");
  const headers = new Map<string, string>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0) throw new Error("malformed response header");
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers.set(name, headers.has(name) ? `${headers.get(name)}, ${value}` : value);
  }
  // The socket is reused for what follows, so the peer must keep it open.
  const connection = (headers.get("connection") ?? "").toLowerCase();
  if (/(^|,)\s*close\s*(,|$)/u.test(connection) || (match[1] === "0" && !/(^|,)\s*keep-alive\s*(,|$)/u.test(connection))) {
    throw new Error("the server closes the connection");
  }
  const status = Number(match[2]);
  let offset = headEnd + 4;
  const transferEncoding = (headers.get("transfer-encoding") ?? "").toLowerCase();
  if (transferEncoding) {
    if (headers.has("content-length")) throw new Error("conflicting response length headers");
    if (transferEncoding !== "chunked") throw new Error("unsupported transfer encoding");
    const parts: Buffer[] = [];
    let size = 0;
    for (;;) {
      const lineEnd = buffer.indexOf("\r\n", offset);
      if (lineEnd === -1) return null;
      const sizeText = buffer.subarray(offset, lineEnd).toString("latin1").split(";", 1)[0]!.trim();
      if (!/^[0-9a-f]{1,8}$/iu.test(sizeText)) throw new Error("malformed chunk size");
      const chunkSize = Number.parseInt(sizeText, 16);
      offset = lineEnd + 2;
      if (chunkSize === 0) {
        // Optional trailers, then an empty line.
        for (;;) {
          const trailerEnd = buffer.indexOf("\r\n", offset);
          if (trailerEnd === -1) return null;
          const empty = trailerEnd === offset;
          offset = trailerEnd + 2;
          if (empty) return { end: offset, status, headers, body: Buffer.concat(parts) };
        }
      }
      size += chunkSize;
      if (size > MAX_BODY_BYTES) throw new Error("response body too large");
      if (buffer.length < offset + chunkSize + 2) return null;
      if (buffer[offset + chunkSize] !== 0x0d || buffer[offset + chunkSize + 1] !== 0x0a) throw new Error("malformed chunk");
      parts.push(buffer.subarray(offset, offset + chunkSize));
      offset += chunkSize + 2;
    }
  }
  const lengthText = headers.get("content-length");
  if (lengthText === undefined || !/^\d{1,7}$/u.test(lengthText)) throw new Error("response has no usable length");
  const length = Number(lengthText);
  if (length > MAX_BODY_BYTES) throw new Error("response body too large");
  if (buffer.length < offset + length) return null;
  return { end: offset + length, status, headers, body: buffer.subarray(offset, offset + length) };
}

type Target = { host: string; path: string; expected: string };

function targetOf(baseUrl: string, expected: string): Target & { url: URL } {
  if (!expected) throw new Error("Missing T3 Code environment identity for this profile");
  const url = new URL(baseUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("T3 Code URLs use http or https");
  return { url, host: url.host, path: `${url.pathname.replace(/\/+$/u, "")}/.well-known/t3/environment`, expected };
}

/**
 * Asks a freshly connected socket which T3 Code environment it reaches, and resolves once it is the
 * expected one. Leaves the socket exactly as the response left it, ready for the next request. Rejects
 * (without destroying the socket) with a 409 for another environment and a 503 for anything else.
 */
export function verifyT3Socket(socket: Duplex, { host, path, expected }: Target, timeoutMs = VERIFY_TIMEOUT_MS): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let buffer: Buffer = Buffer.alloc(0);
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("readable", onReadable);
      socket.off("error", onError);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
      if (error) reject(error);
      else resolve();
    };
    const onError = () => finish(unavailableError());
    const onEnd = () => finish(unavailableError());
    const onReadable = () => {
      let chunk: Buffer | null;
      while ((chunk = socket.read() as Buffer | null) !== null) {
        if (buffer.length + chunk.length > MAX_WIRE_BYTES) return finish(unavailableError());
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
        let parsed: Parsed | null;
        try { parsed = parseHttpResponse(buffer); } catch { return finish(unavailableError()); }
        if (!parsed) continue;
        // Nothing was asked for after this response, so any further byte means the stream can't be trusted.
        if (buffer.length > parsed.end) return finish(unavailableError());
        if (parsed.status < 200 || parsed.status >= 300) return finish(unavailableError());
        let descriptor: { environmentId?: unknown } | null;
        try { descriptor = JSON.parse(parsed.body.toString("utf8")); } catch { return finish(unavailableError()); }
        if (typeof descriptor?.environmentId !== "string" || !descriptor.environmentId) return finish(unavailableError());
        return finish(descriptor.environmentId === expected ? undefined : differentEnvironmentError());
      }
    };
    const timer = setTimeout(() => finish(unavailableError()), timeoutMs);
    socket.on("readable", onReadable);
    socket.once("error", onError);
    socket.once("end", onEnd);
    socket.once("close", onEnd);
    socket.write(`GET ${path} HTTP/1.1\r\nhost: ${host}\r\naccept: application/json\r\nconnection: keep-alive\r\nuser-agent: threebot-profile-check\r\n\r\n`);
  });
}

const defaultPort = (protocol: string) => (protocol === "https:" ? "443" : "80");

/** Whether an undici connect request (or http.Agent options) is for the guarded origin. */
function sameOrigin(url: URL, protocol: string | undefined, hostname: string | undefined, port: string | number | null | undefined) {
  const wantedHost = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  const host = String(hostname ?? "").replace(/^\[|\]$/gu, "").toLowerCase();
  const wantedPort = url.port || defaultPort(url.protocol);
  const actualPort = port === undefined || port === null || port === "" ? defaultPort(protocol ?? url.protocol) : String(port);
  return (protocol === undefined || protocol === url.protocol) && host === wantedHost && actualPort === wantedPort;
}

/**
 * An undici connector that verifies every new connection to `baseUrl`'s origin before handing it to
 * undici; connections elsewhere pass straight through. For `fetch` (`dispatcher`), Node's `WebSocket`
 * (its `dispatcher` option) or, process-wide, `setGlobalDispatcher`.
 */
export function createVerifiedT3Dispatcher(
  baseUrl: string,
  expected: string,
  { timeoutMs = VERIFY_TIMEOUT_MS, onFailure }: { timeoutMs?: number; onFailure?: (error: EnvironmentCheckError) => void } = {},
): UndiciAgent {
  const target = targetOf(baseUrl, expected);
  const { Agent, buildConnector } = loadUndiciRuntime();
  const base: ConnectFn = buildConnector ? buildConnector({ timeout: timeoutMs }) : createRawConnector(timeoutMs);
  const report = (failure: Error) => {
    const tagged = environmentCheckFailure(failure);
    if (tagged) onFailure?.(tagged);
  };
  const connect: ConnectFn = (options, callback) => {
    if (!sameOrigin(target.url, options.protocol, options.hostname, options.port)) return base(options, callback);
    base(options, (error, socket) => {
      if (error || !socket) {
        const failure = unavailableError(error ?? undefined);
        report(failure);
        return callback(failure, null);
      }
      verifyT3Socket(socket, target, timeoutMs).then(
        () => callback(null, socket),
        (failure: Error) => { socket.destroy(); report(failure); callback(failure, null); },
      );
    });
  };
  const agent = new Agent({ connect });
  const scopedFactory: ScopedVerifiedDispatcherFactory = (listener) =>
    createVerifiedT3Dispatcher(baseUrl, expected, { timeoutMs, onFailure: listener });
  (agent as unknown as Record<symbol, ScopedVerifiedDispatcherFactory>)[SCOPED_VERIFIED_DISPATCHER] = scopedFactory;
  return agent;
}

/**
 * The same guarantee for Node's `http.request` and the `ws` package (their `agent` option): a socket is
 * handed to the request only after it has proved it reaches the expected environment.
 */
export function createVerifiedT3Agent(baseUrl: string, expected: string, { timeoutMs = VERIFY_TIMEOUT_MS }: { timeoutMs?: number } = {}): http.Agent {
  const target = targetOf(baseUrl, expected);
  const secure = target.url.protocol === "https:";
  const pending = new Set<() => void>();
  let destroyed = false;
  const verified = (options: { host?: string | null; hostname?: string | null; port?: string | number | null; servername?: string }, callback: (error: Error | null, socket: Duplex) => void) => {
    if (destroyed) {
      process.nextTick(() => callback(unavailableError(), null as unknown as Duplex));
      return undefined;
    }
    const hostname = options.hostname ?? options.host ?? undefined;
    if (!sameOrigin(target.url, undefined, hostname, options.port)) {
      // This agent belongs to one environment; anything else is a mistake, not a reason to send a token.
      process.nextTick(() => callback(Object.assign(new Error("This connection is only for the profile's T3 Code"), { status: 500 }), null as unknown as Duplex));
      return undefined;
    }
    const host = String(hostname).replace(/^\[|\]$/gu, "");
    const port = Number(options.port || defaultPort(target.url.protocol));
    const startedAt = Date.now();
    const socket = secure
      ? tls.connect({ host, port, servername: options.servername || (net.isIP(host) ? undefined : host), ALPNProtocols: ["http/1.1"] })
      : net.connect({ host, port });
    let done = false;
    const cleanup = () => {
      clearTimeout(connectTimer);
      pending.delete(abort);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const fail = (error: Error) => {
      if (done) return;
      done = true;
      cleanup();
      socket.destroy();
      callback(error, null as unknown as Duplex);
    };
    const abort = () => fail(unavailableError());
    pending.add(abort);
    const onError = (error: Error) => fail(unavailableError(error));
    const onClose = () => fail(unavailableError());
    const connectTimer = setTimeout(() => fail(unavailableError(new Error("Timed out connecting to profile T3 Code"))), timeoutMs);
    connectTimer.unref?.();
    socket.once("error", onError);
    socket.once("close", onClose);
    socket.once(secure ? "secureConnect" : "connect", () => {
      if (done) return;
      const remaining = Math.max(1, timeoutMs - (Date.now() - startedAt));
      clearTimeout(connectTimer);
      verifyT3Socket(socket, target, remaining).then(() => {
        if (done) return;
        done = true;
        cleanup();
        callback(null, socket);
      }, fail);
    });
    return undefined;
  };
  const AgentClass = secure ? https.Agent : http.Agent;
  const agent = new AgentClass();
  const baseDestroy = agent.destroy.bind(agent);
  agent.destroy = () => {
    destroyed = true;
    for (const abort of [...pending]) abort();
    pending.clear();
    baseDestroy();
  };
  agent.createConnection = verified as unknown as typeof agent.createConnection;
  return agent;
}
