// HTTP response, body reading, JSON persistence, slug, and static asset serving helpers
// extracted from the Threebot gateway.
import { promises as fs, readFileSync } from "node:fs";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import path from "node:path";
import { createJsonResponder } from "./json-response.mts";
import type { HttpError } from "./routes/router.mts";
import { createCompressionCache, encodeBody, isCompressible, pickEncoding } from "./static-compression.mts";

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".webp": "image/webp",
  ".json": "application/json",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".mp4": "video/mp4",
  ".vtt": "text/vtt; charset=utf-8",
};

// JSON is compressed when it's big enough to gain, and tagged for a 304 when the route says "no-cache".
const sendJson = createJsonResponder();

export function send(res: ServerResponse, status: number, body: unknown, headers: OutgoingHttpHeaders = {}) {
  if (typeof body !== "string" && !Buffer.isBuffer(body)) return sendJson(res, status, JSON.stringify(body), headers);
  res.writeHead(status, { "content-type": "text/plain", "x-content-type-options": "nosniff", ...headers });
  res.end(body);
}

/** A Bot's notification image: its PNG, or 404 when a photo has no monochrome badge. */
export async function sendBotImage(res: ServerResponse, image: Promise<Buffer | { png: Buffer; fallback: boolean }>) {
  try {
    const result = await image;
    const fallback = !Buffer.isBuffer(result) && result.fallback;
    return send(res, 200, Buffer.isBuffer(result) ? result : result.png, {
      "content-type": "image/png",
      "content-security-policy": "default-src 'none'",
      // A drawn stand-in for a picture that couldn't be read: nobody should keep it under the picture's URL.
      "cache-control": fallback ? "no-store" : "private, max-age=300",
      ...(fallback ? { "x-threebot-fallback": "drawn" } : {}),
    });
  } catch (error) {
    if ((error as HttpError).status === 404 || (error as NodeJS.ErrnoException).code === "ENOENT") {
      return send(res, 404, { error: "not found" });
    }
    throw error;
  }
}

/** A request's JSON body, as the client sent it; each route reads the fields it needs. */
export async function readBody(req: IncomingMessage, limit = 1 << 20): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    // JSON.parse errors quote the input, which may hold a password.
    throw Object.assign(new Error("invalid JSON body"), { status: 400 });
  }
}

export async function readPayload(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 64 * 1024) {
      req.resume();
      return null;
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

export async function readRaw(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

/** Vault and API writes only accept JSON, so a cross-site form can't post to them. */
export function requireJson(req: IncomingMessage) {
  if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
    throw Object.assign(new Error("content-type must be application/json"), { status: 415 });
  }
}

export function slugify(name: string) {
  return name.toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").slice(0, 48) || "bot";
}

export function readIfExists(p: string): string | null {
  try { return readFileSync(p, "utf8"); } catch { return null; }
}

/** The JSON on disk, as it was written; callers read the fields they need. */
export async function readJson<T>(p: string, fallback: T): Promise<any> {
  try { return JSON.parse(await fs.readFile(p, "utf8")); } catch { return fallback; }
}

export async function writeJson(p: string, data: unknown) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  const tmp = p + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + "\n");
  // Windows briefly refuses to replace a file another reader (the memory watcher, a GET) has open.
  for (let attempt = 1; ; attempt++) {
    try { return await fs.rename(tmp, p); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || attempt >= 10 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
    }
  }
}

/** Create the gateway's static file server with brotli/gzip caching and video range support. */
export function createStaticServer(staticDir: string) {
  // Encoded bodies are rebuild-stable: the key carries the mtime and size, so a new build misses.
  const staticCompression = createCompressionCache();

  return async function serveStatic(req: IncomingMessage, res: ServerResponse, urlPath: string) {
    const safe = path.normalize(decodeURIComponent(urlPath)).replace(/^(\.\.[/\\])+/, "");
    const safePosix = safe.replace(/\\/g, "/");
    // The public landing page is the one route outside the single-page app.
    let file = path.join(staticDir, /^\/welcome\/?$/.test(safePosix) ? "welcome/index.html" : safe);
    if (!file.startsWith(staticDir)) return send(res, 403, "forbidden");
    let stat = await fs.stat(file).catch(() => null);
    if (!stat || stat.isDirectory()) {
      file = path.join(staticDir, "index.html");
      stat = await fs.stat(file).catch(() => null);
    }
    if (!stat) return send(res, 404, "web app not built");
    const ext = path.extname(file);
    // Cloudflare only answers Safari's range requests for a video it can cache at a known length.
    const cache = file.includes(`${path.sep}assets${path.sep}`)
      ? "public, max-age=31536000, immutable"
      : ext === ".mp4"
        ? "public, max-age=86400"
        : "no-cache";
    // The bundle is text, and nothing between Tailscale and the browser compresses it.
    const compressible = isCompressible(ext, stat.size);
    const encoding = pickEncoding(req.headers["accept-encoding"], compressible);
    const headers = { "content-type": MIME[ext] ?? "application/octet-stream", "cache-control": cache, vary: "Accept-Encoding" };
    if (encoding === "unacceptable") {
      res.writeHead(406, { vary: "Accept-Encoding", "cache-control": "no-store" });
      return res.end();
    }
    // Safari won't play a video unless it can ask for pieces of it.
    // With no validator, If-Range cannot match. Other static files only serve full representations.
    const range = ext === ".mp4" && req.method === "GET" && !req.headers["if-range"] && /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    if (encoding !== "identity") {
      const body = await staticCompression.get(
        `${file}:${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}:${stat.size}:${encoding}`,
        async () => encodeBody(await fs.readFile(file), encoding),
      );
      res.writeHead(200, { ...headers, "content-encoding": encoding, "content-length": body.length });
      return res.end(req.method === "HEAD" ? undefined : body);
    }
    if (range) {
      const start = Number(range[1]);
      const end = Math.min(range[2] ? Number(range[2]) : stat.size - 1, stat.size - 1);
      if (start > end) {
        res.writeHead(416, { "content-range": `bytes */${stat.size}` });
        return res.end();
      }
      const body = (await fs.readFile(file)).subarray(start, end + 1);
      res.writeHead(206, { ...headers, "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${stat.size}`, "content-length": body.length });
      return res.end(body);
    }
    const body = req.method === "HEAD" ? undefined : await fs.readFile(file);
    res.writeHead(200, { ...headers, ...(ext === ".mp4" ? { "accept-ranges": "bytes" } : {}), "content-length": body?.length ?? stat.size });
    res.end(body);
  };
}
