#!/usr/bin/env node
// @ts-check
// A small stdio MCP server for harnesses that do not load a project's MCP config.
// It reads the Bot's own `.mcp.json` from the working directory (and, for a Bot made from a project,
// `.bot/mcp.json`, which wins on a name clash) and exposes every HTTP
// server there as `server__tool` (for example `bot__vault_list`). The gateway still sees the
// Bot's bearer, so identity is enforced exactly as usual.
//
// Antigravity can load this once from ~/.gemini/config/mcp_config.json; Pi can point at it from
// a user or project mcp.json. It never prints the bearer.
//
// One of these runs for every active Bot, so it is plain JavaScript on node:http, not TypeScript on
// fetch: Node then loads neither its TypeScript stripper nor undici. Measured on Linux (Node 24),
// that is about 50 MB of RSS per process instead of about 97 MB. Keep it dependency-free and keep
// imports to node:fs, node:path, node:http and node:https.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";

/** @typedef {Record<string, string>} Headers */
/** @typedef {{ name: string; url: string; headers: Headers }} Server */
/** @typedef {{ name: string; description?: string; inputSchema?: Record<string, unknown>; annotations?: Record<string, unknown>; outputSchema?: Record<string, unknown> }} Tool */
/** @typedef {{ jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: any; result?: any; error?: { code: number; message: string } }} Rpc */

const PROTOCOL = "2025-06-18";
/** A hung upstream must not hold a harness's tool call forever. */
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Returns the Bot MCP config files at `dir` if `dir` is a Bot workspace (contains `.bot/bot.json`).
 * @param {string} dir
 * @returns {string[]}
 */
function configsAt(dir) {
  if (!existsSync(path.join(dir, ".bot", "bot.json"))) return [];
  return [path.join(dir, ".mcp.json"), path.join(dir, ".bot", "mcp.json")].filter((file) => existsSync(file));
}

const nativeRealpath = typeof realpathSync.native === "function" ? realpathSync.native : realpathSync;

/**
 * Canonicalizes an existing path for equality/containment comparison across platforms
 * (resolving Windows 8.3 short names via `realpathSync.native` and normalizing case on win32).
 * @param {string} target
 * @returns {string}
 */
function canonicalKey(target) {
  const real = nativeRealpath(target);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/**
 * Returns whether `child` is strictly inside `parent` (lexical check on canonicalized paths).
 * @param {string} parent
 * @param {string} child
 * @returns {boolean}
 */
function isStrictlyInside(parent, child) {
  const rel = path.relative(canonicalKey(parent), canonicalKey(child));
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Verifies a genuine linked git worktree bidirectionally:
 * 1. `<worktreeRoot>/.git` is a regular file with `gitdir: <metaDir>`
 * 2. `<metaDir>/commondir` resolves to `<commonGitDir>`
 * 3. `<metaDir>` lives inside `<commonGitDir>/worktrees/`
 * 4. `<metaDir>/gitdir` points back to `<worktreeRoot>/.git`
 * Returns verified candidate checkout roots (primary checkout + registered sibling worktrees)
 * for `<commonGitDir>`, or [] if verification fails.
 * @param {string} worktreeRoot
 * @returns {string[]}
 */
function verifiedCheckoutsForLinkedWorktree(worktreeRoot) {
  const dotGit = path.join(worktreeRoot, ".git");
  try {
    if (!lstatSync(dotGit).isFile()) return [];
    const realDotGit = nativeRealpath(dotGit);
    const realDotGitKey = canonicalKey(realDotGit);
    const raw = readFileSync(realDotGit, "utf8");
    const firstLine = raw.split(/\r?\n/, 1)[0] ?? "";
    if (!firstLine.startsWith("gitdir:")) return [];
    const gitdir = nativeRealpath(path.resolve(worktreeRoot, firstLine.slice(7).trim()));
    const commondirFile = path.join(gitdir, "commondir");
    const backpointerFile = path.join(gitdir, "gitdir");
    if (!lstatSync(commondirFile).isFile() || !lstatSync(backpointerFile).isFile()) return [];
    const commonRel = readFileSync(commondirFile, "utf8").trim();
    const backRaw = readFileSync(backpointerFile, "utf8").trim();
    if (!commonRel || !backRaw) return [];
    const commonGitDir = nativeRealpath(path.resolve(gitdir, commonRel));
    const worktreesMetaDir = path.join(commonGitDir, "worktrees");
    if (!isStrictlyInside(worktreesMetaDir, gitdir)) return [];
    if (canonicalKey(path.resolve(gitdir, backRaw)) !== realDotGitKey) return [];

    /** @type {string[]} */
    const checkouts = [];
    const seenKeys = new Set();
    const addCheckout = (dir) => {
      const key = canonicalKey(dir);
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      checkouts.push(dir);
    };
    if (path.basename(commonGitDir).toLowerCase() === ".git") {
      addCheckout(path.dirname(commonGitDir));
    }
    try {
      for (const entry of readdirSync(worktreesMetaDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const siblingMetaDir = path.join(worktreesMetaDir, entry.name);
        const siblingGitdirFile = path.join(siblingMetaDir, "gitdir");
        try {
          if (!lstatSync(siblingGitdirFile).isFile()) continue;
          const siblingDotGit = nativeRealpath(path.resolve(siblingMetaDir, readFileSync(siblingGitdirFile, "utf8").trim()));
          const siblingDotGitKey = canonicalKey(siblingDotGit);
          if (siblingDotGitKey === realDotGitKey) continue;
          if (path.basename(siblingDotGit).toLowerCase() !== ".git") continue;
          const siblingRoot = path.dirname(siblingDotGit);
          const actualSiblingDotGit = path.join(siblingRoot, ".git");
          if (!lstatSync(actualSiblingDotGit).isFile() || canonicalKey(actualSiblingDotGit) !== siblingDotGitKey) continue;
          // Verify bidirectional link for the sibling too so a stale/repurposed directory never qualifies.
          const siblingFirstLine = readFileSync(actualSiblingDotGit, "utf8").split(/\r?\n/, 1)[0] ?? "";
          if (!siblingFirstLine.startsWith("gitdir:")) continue;
          const siblingPointedMeta = path.resolve(siblingRoot, siblingFirstLine.slice(7).trim());
          if (canonicalKey(siblingPointedMeta) !== canonicalKey(siblingMetaDir)) continue;
          addCheckout(siblingRoot);
        } catch { /* skip stale or repurposed worktree entry */ }
      }
    } catch { /* ignore */ }
    return checkouts;
  } catch {
    return [];
  }
}

/**
 * Reads the adopted Bot folder path mentioned in mirrored instruction files at `dir`, if any.
 * Used only as a tie-breaker among checkouts that already passed bidirectional git worktree verification.
 * @param {string} dir
 * @returns {string | null}
 */
function mirroredOwnerPath(dir) {
  for (const name of ["AGENTS.override.md", "CLAUDE.local.md"]) {
    const file = path.join(dir, name);
    try {
      if (!lstatSync(file).isFile()) continue;
      const head = readFileSync(file, "utf8").slice(0, 8192);
      const match = /Your folder is [^\n]*? project at ([^\n]+?), made into you/.exec(head);
      if (match?.[1]) return path.resolve(match[1].trim());
    } catch { /* ignore */ }
  }
  return null;
}

/**
 * The Bot folder and MCP config files around `start`, later files winning. A Bot made from a
 * project keeps its own servers in `.bot/mcp.json` too, because the repo may track `.mcp.json`,
 * which the gateway then leaves alone. When started inside a verified linked git worktree of an
 * adopted Bot's repo, follows the bidirectionally verified `.git` <-> `commondir/worktrees/<name>/gitdir`
 * link to locate the Bot's workspace in the primary checkout or another registered linked worktree.
 * @param {string} start
 * @returns {{ dir: string; files: string[] } | null}
 */
function findBotWorkspace(start) {
  const resolvedStart = path.resolve(start);
  let current = resolvedStart;
  /** @type {string | null} */
  let linkedWorktreeRoot = null;
  for (let depth = 0; depth < 32; depth += 1) {
    // Only a Bot workspace gets the bridge. A normal T3 project with a .mcp.json is not ours.
    const files = configsAt(current);
    if (files.length) return { dir: current, files };
    if (!linkedWorktreeRoot && existsSync(path.join(current, ".git"))) {
      try {
        if (lstatSync(path.join(current, ".git")).isFile()) linkedWorktreeRoot = current;
      } catch { /* ignore */ }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (linkedWorktreeRoot) {
    const rel = path.relative(linkedWorktreeRoot, resolvedStart);
    const hasRel = Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
    /** @type {Array<{ dir: string; files: string[] }>} */
    const matched = [];
    for (const checkout of verifiedCheckoutsForLinkedWorktree(linkedWorktreeRoot)) {
      let candidate = hasRel ? path.join(checkout, rel) : checkout;
      for (let depth = 0; depth < 32; depth += 1) {
        const files = configsAt(candidate);
        if (files.length) {
          matched.push({ dir: candidate, files });
          break;
        }
        if (candidate === checkout) break;
        const parent = path.dirname(candidate);
        if (parent === candidate) break;
        candidate = parent;
      }
    }
    if (matched.length === 1) return matched[0];
    if (matched.length > 1) {
      const owner = mirroredOwnerPath(resolvedStart) ?? mirroredOwnerPath(linkedWorktreeRoot);
      if (owner) {
        let ownerKey = process.platform === "win32" ? owner.toLowerCase() : owner;
        try { ownerKey = canonicalKey(owner); } catch { /* use resolved */ }
        const preferred = matched.find((entry) => {
          let dirKey = process.platform === "win32" ? entry.dir.toLowerCase() : entry.dir;
          try { dirKey = canonicalKey(entry.dir); } catch { /* use resolved */ }
          return dirKey === ownerKey;
        });
        if (preferred) return preferred;
      }
      // Fail closed when multiple adopted Bots share this repo and no owner hint disambiguates them:
      // never guess and hand a thread another Bot's MCP bearer.
      return null;
    }
  }
  return null;
}

/**
 * Whether this bridge was launched inside a T3 Code Antigravity / ACP session (as opposed to
 * standalone Antigravity CLI, Pi, or a shell spawned from a T3 session). T3 isolates each
 * Antigravity instance by pointing GEMINI_HOME (and Antigravity's derived ANTIGRAVITY_APP_DATA_DIR)
 * under `<t3StateDir>/providers/antigravity/<instance>`, and T3 ACP sessions expose T3_ACP_MCP_*.
 * Deliberately ignores generic T3CODE_THREAD_ID / T3CODE_CLI_PATH so Pi and standalone CLIs stay unaffected.
 * @param {NodeJS.ProcessEnv} env
 * @returns {boolean}
 */
function isT3ManagedSession(env) {
  if (env.THREEBOT_BRIDGE_INCLUDE_T3_MANAGED === "1") return false;
  for (const key of ["GEMINI_HOME", "ANTIGRAVITY_APP_DATA_DIR"]) {
    const value = env[key];
    if (typeof value === "string" && value.trim()) {
      if (/(?:^|[/\\])providers[/\\]antigravity(?:[/\\]|$)/i.test(value)) return true;
      // An explicit non-T3 GEMINI_HOME (e.g. ~/.gemini) identifies standalone Antigravity even if
      // the shell inherited T3_ACP_MCP_* from a parent T3 session.
      if (key === "GEMINI_HOME") return false;
    }
  }
  return Boolean(env.T3_ACP_MCP_ENDPOINT || env.T3_ACP_MCP_NODE);
}

/**
 * Server names T3 Code already injects directly into this Bot's sessions (recorded in
 * `.bot/mcp-t3.json` by the gateway). Only skipped inside T3 sessions so standalone Antigravity
 * CLI keeps exposing them.
 * @param {string} botDir
 * @param {NodeJS.ProcessEnv} env
 * @returns {Set<string>}
 */
function t3ManagedServers(botDir, env) {
  if (!isT3ManagedSession(env)) return new Set();
  const file = path.join(botDir, ".bot", "mcp-t3.json");
  if (!existsSync(file)) return new Set();
  try {
    /** @type {{ managedServers?: unknown }} */
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(raw?.managedServers)) return new Set();
    return new Set(raw.managedServers.filter((name) => typeof name === "string" && name.length > 0));
  } catch {
    return new Set();
  }
}

/**
 * @param {string} file
 * @returns {Server[]}
 */
function serversFromConfig(file) {
  try {
    /** @type {{ mcpServers?: Record<string, any> }} */
    const raw = JSON.parse(readFileSync(file, "utf8"));
    return Object.entries(raw.mcpServers ?? {}).flatMap(([name, value]) => {
      if (!value || typeof value !== "object" || typeof value.url !== "string") return [];
      /** @type {Headers} */
      const headers = value.headers && typeof value.headers === "object" ? Object.fromEntries(Object.entries(value.headers).filter(([, header]) => typeof header === "string")) : {};
      return [{ name, url: value.url, headers }];
    });
  } catch {
    return [];
  }
}

/**
 * @param {string} body
 * @param {string} contentType
 * @returns {Rpc}
 */
function parseBody(body, contentType) {
  if (contentType.includes("text/event-stream")) {
    for (const line of body.split("\n")) {
      const value = line.startsWith("data:") ? line.slice(5).trim() : "";
      if (!value) continue;
      try {
        /** @type {Rpc} */
        const parsed = JSON.parse(value);
        if (parsed.id !== undefined || parsed.result !== undefined || parsed.error !== undefined) return parsed;
      } catch { /* keep scanning */ }
    }
    throw new Error("MCP returned an empty event stream");
  }
  return JSON.parse(body);
}

/**
 * One POST over node:http(s): status, the headers this bridge reads, and the body as text.
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {string} body
 * @returns {Promise<{ status: number; contentType: string; session: string | null; text: string }>}
 */
function post(url, headers, body) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === "https:" ? https : target.protocol === "http:" ? http : null;
    if (!transport) return reject(new Error(`Unsupported MCP URL protocol ${target.protocol}`));
    const req = transport.request(target, {
      method: "POST",
      headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
      timeout: REQUEST_TIMEOUT_MS,
    }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const session = res.headers["mcp-session-id"];
        resolve({
          status: res.statusCode ?? 0,
          contentType: String(res.headers["content-type"] ?? ""),
          session: typeof session === "string" ? session : null,
          text: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("timeout", () => req.destroy(new Error("MCP request timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

class HttpMcp {
  /** @type {string | null} */
  session = null;
  initialized = false;
  /** @param {Server} server */
  constructor(server) { this.server = server; }

  /**
   * @param {string} method
   * @param {unknown} params
   * @param {number | string | null} id
   * @returns {Promise<Rpc>}
   */
  async post(method, params, id) {
    const response = await post(this.server.url, {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": PROTOCOL,
      ...(this.session ? { "mcp-session-id": this.session } : {}),
      ...this.server.headers,
    }, JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params }));
    if (response.session) this.session = response.session;
    if (response.status < 200 || response.status >= 300) throw new Error(`${this.server.name}: HTTP ${response.status}`);
    if (!response.text.trim()) return { jsonrpc: "2.0", id, result: undefined };
    const parsed = parseBody(response.text, response.contentType);
    if (parsed.error) throw new Error(`${this.server.name}: ${parsed.error.message}`);
    return parsed;
  }

  async connect() {
    if (this.initialized) return;
    await this.post("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "threebot-bridge", version: "1.0.0" } }, 1);
    await this.post("notifications/initialized", {}, null).catch(() => {});
    this.initialized = true;
  }

  /** @returns {Promise<Tool[]>} */
  async tools() {
    await this.connect();
    /** @type {Tool[]} */
    const tools = [];
    /** @type {string | undefined} */
    let cursor;
    do {
      const response = await this.post("tools/list", cursor ? { cursor } : {}, 2);
      /** @type {{ tools?: Tool[]; nextCursor?: string } | undefined} */
      const result = response.result;
      tools.push(...(result?.tools ?? []));
      cursor = result?.nextCursor;
    } while (cursor);
    return tools;
  }

  /**
   * @param {string} name
   * @param {Record<string, unknown>} args
   */
  async call(name, args) {
    await this.connect();
    const response = await this.post("tools/call", { name, arguments: args }, 3);
    return response.result;
  }
}

/** @param {Rpc} message */
function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function main() {
  const workspace = findBotWorkspace(process.env.THREEBOT_BOT_DIR ?? process.cwd());
  const skipped = workspace ? t3ManagedServers(workspace.dir, process.env) : new Set();
  const clients = new Map(
    (workspace ? workspace.files : [])
      .flatMap(serversFromConfig)
      .filter((server) => !skipped.has(server.name))
      .map((server) => [server.name, new HttpMcp(server)]),
  );
  let buffer = "";

  /** @param {Rpc} message */
  async function handle(message) {
    const id = message.id ?? null;
    try {
      if (message.method === "initialize") {
        write({ jsonrpc: "2.0", id, result: { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "threebot", version: "1.0.0" } } });
        return;
      }
      if (message.method === "notifications/initialized") return;
      if (message.method === "ping") {
        write({ jsonrpc: "2.0", id, result: {} });
        return;
      }
      if (message.method === "tools/list") {
        /** @type {Tool[]} */
        const tools = [];
        for (const [server, client] of clients) {
          try {
            for (const tool of await client.tools()) tools.push({ ...tool, name: `${server}__${tool.name}`, description: `[${server}] ${tool.description ?? ""}`.trim() });
          } catch { /* a broken server must not hide the others */ }
        }
        write({ jsonrpc: "2.0", id, result: { tools } });
        return;
      }
      if (message.method === "tools/call") {
        const name = String(message.params?.name ?? "");
        const split = name.indexOf("__");
        const server = split > 0 ? name.slice(0, split) : "";
        const tool = split > 0 ? name.slice(split + 2) : "";
        const client = clients.get(server);
        if (!client || !tool) {
          write({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool ${name}` } });
          return;
        }
        const result = await client.call(tool, message.params?.arguments ?? {});
        write({ jsonrpc: "2.0", id, result });
        return;
      }
      if (id !== null) write({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${message.method}` } });
    } catch (error) {
      if (id !== null) write({ jsonrpc: "2.0", id, error: { code: -32603, message: error instanceof Error ? error.message : "Bridge failed" } });
    }
  }

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        try {
          const message = JSON.parse(line);
          if (Array.isArray(message)) { for (const item of message) void handle(item); }
          else void handle(message);
        } catch { /* ignore malformed lines */ }
      }
      newline = buffer.indexOf("\n");
    }
  });
}

main();
