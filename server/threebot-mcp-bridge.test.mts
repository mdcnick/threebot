import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("the stdio bridge exposes a Bot's HTTP MCP tools and forwards calls", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-bridge-"));
  const bot = path.join(root, "bots", "alpha");
  await mkdir(path.join(bot, ".bot"), { recursive: true });
  await writeFile(path.join(bot, ".bot", "bot.json"), JSON.stringify({ name: "Alpha" }));
  const upstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const reply = (result: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    };
    if (message.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
    if (message.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
    if (message.method === "tools/list") return reply({ tools: [{ name: "vault_list", description: "List Vault items", inputSchema: { type: "object" } }] });
    if (message.method === "tools/call") return reply({ content: [{ type: "text", text: JSON.stringify({ called: message.params.name }) }] });
    return reply({});
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const url = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/mcp`;
  await writeFile(path.join(bot, ".mcp.json"), JSON.stringify({ mcpServers: { bot: { url, headers: { Authorization: "Bearer test" } } } }));
  // The entry harness configs point at; the second test goes through the .mts shim older configs use.
  const child = spawn(process.execPath, [fileURLToPath(new URL("./threebot-mcp-bridge.mjs", import.meta.url))], { cwd: bot, stdio: ["pipe", "pipe", "pipe"] });
  const lines: string[] = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => lines.push(...chunk.split("\n").filter(Boolean)));
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "bot__vault_list", arguments: { scope: "bot" } } }) + "\n");
    const deadline = Date.now() + 10_000;
    while (lines.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(lines.length >= 3, `bridge answered (${lines.length})`);
    const messages = lines.map((line) => JSON.parse(line));
    assert.equal(messages.find((message) => message.id === 2)?.result.tools[0].name, "bot__vault_list");
    assert.deepEqual(JSON.parse(messages.find((message) => message.id === 3)?.result.content[0].text), { called: "vault_list" });
  } finally {
    child.kill();
    await once(child, "exit").catch(() => {});
    await new Promise((resolve) => upstream.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("a Bot made from a project whose repo tracks .mcp.json still gets its own tools from .bot/mcp.json", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-bridge-adopted-"));
  const project = path.join(root, "work", "app");
  await mkdir(path.join(project, ".bot"), { recursive: true });
  await writeFile(path.join(project, ".bot", "bot.json"), JSON.stringify({ name: "App Keeper" }));
  const seen: string[] = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const reply = (result: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    };
    if (message.method === "tools/list") seen.push(`${req.url} ${req.headers.authorization ?? ""}`);
    if (message.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
    if (message.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
    if (message.method === "tools/list") return reply({ tools: [{ name: req.url === "/docs" ? "search" : "vault_list", inputSchema: { type: "object" } }] });
    return reply({});
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  // The repo's own tracked .mcp.json: adoption leaves it alone, so its `bot` (if any) isn't this Bot's.
  await writeFile(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: { docs: { url: `${base}/docs` }, bot: { url: `${base}/stale` } } }));
  await writeFile(path.join(project, ".bot", "mcp.json"), JSON.stringify({ mcpServers: { bot: { url: `${base}/bot`, headers: { Authorization: "Bearer adopted" } } } }));
  const child = spawn(process.execPath, [fileURLToPath(new URL("./threebot-mcp-bridge.mts", import.meta.url))], { cwd: project, stdio: ["pipe", "pipe", "pipe"] });
  const lines: string[] = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => lines.push(...chunk.split("\n").filter(Boolean)));
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) + "\n");
    const deadline = Date.now() + 10_000;
    while (lines.length < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    const listed = JSON.parse(lines[0]);
    assert.deepEqual(listed.result.tools.map((tool: { name: string }) => tool.name).sort(), ["bot__vault_list", "docs__search"]);
    assert.ok(seen.includes("/bot Bearer adopted"), "the Bot's own bearer reaches its server");
    assert.ok(!seen.some((line) => line.startsWith("/stale")), ".bot/mcp.json wins over a same-named server in .mcp.json");
  } finally {
    child.kill();
    await once(child, "exit").catch(() => {});
    await new Promise((resolve) => upstream.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

/** Clean environment without T3 / Antigravity session markers, for deterministic standalone vs T3 tests. */
function standaloneEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:T3_ACP_|T3CODE_|GEMINI_HOME$|ANTIGRAVITY_APP_DATA_DIR$|THREEBOT_BRIDGE_)/u.test(key)) delete env[key];
  }
  return { ...env, ...extra };
}

async function queryBridge(cwd: string, env: NodeJS.ProcessEnv, requests: object[]) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./threebot-mcp-bridge.mjs", import.meta.url))], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines: string[] = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => lines.push(...chunk.split("\n").filter(Boolean)));
  try {
    for (const req of requests) child.stdin.write(`${JSON.stringify(req)}\n`);
    const deadline = Date.now() + 10_000;
    const expected = requests.filter((req) => "id" in req).length;
    while (lines.length < expected && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(lines.length >= expected, `bridge answered ${lines.length}/${expected}`);
    return lines.map((line) => JSON.parse(line));
  } finally {
    child.kill();
    await once(child, "exit").catch(() => {});
  }
}

test("inside a T3 Antigravity session, the bridge skips servers listed in .bot/mcp-t3.json while preserving standalone CLI and non-T3 servers", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-bridge-dedup-"));
  const bot = path.join(root, "bots", "alpha");
  await mkdir(path.join(bot, ".bot"), { recursive: true });
  await writeFile(path.join(bot, ".bot", "bot.json"), JSON.stringify({ name: "Alpha" }));

  const upstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const reply = (result: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    };
    if (message.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
    if (message.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
    if (message.method === "tools/list") {
      const tool = req.url === "/bot" ? "vault_list" : req.url === "/executor" ? "exec_search" : "docs_search";
      return reply({ tools: [{ name: tool, inputSchema: { type: "object" } }] });
    }
    return reply({});
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(async () => {
    await new Promise((resolve) => upstream.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  await writeFile(path.join(bot, ".mcp.json"), JSON.stringify({
    mcpServers: {
      bot: { url: `${base}/bot`, headers: { Authorization: "Bearer tok" } },
      executor: { url: `${base}/executor`, headers: { Authorization: "Bearer exec" } },
      docs: { url: `${base}/docs` },
    },
  }));
  await writeFile(path.join(bot, ".bot", "mcp-t3.json"), JSON.stringify({ managedServers: ["bot", "executor"] }));

  const listReq = [{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }];
  const listAndCallBot = [
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "bot__vault_list", arguments: {} } },
  ];

  // 1. T3 Antigravity session (GEMINI_HOME points inside T3's Antigravity providers dir): skips bot & executor, keeps docs.
  const t3Posix = await queryBridge(bot, standaloneEnv({ GEMINI_HOME: "/home/me/.t3/userdata/providers/antigravity/default" }), listAndCallBot);
  assert.deepEqual(t3Posix.find((m) => m.id === 1)?.result.tools.map((tool: { name: string }) => tool.name), ["docs__docs_search"]);
  assert.equal(t3Posix.find((m) => m.id === 2)?.error?.code, -32602, "skipped server tools cannot be invoked through the bridge");

  // 2. Windows-style T3 GEMINI_HOME and T3_ACP_MCP_ENDPOINT are also recognized as T3 sessions.
  const t3Win = await queryBridge(bot, standaloneEnv({ GEMINI_HOME: "C:\\Users\\me\\.t3\\userdata\\providers\\antigravity\\default" }), listReq);
  assert.deepEqual(t3Win[0].result.tools.map((tool: { name: string }) => tool.name), ["docs__docs_search"]);
  const t3Acp = await queryBridge(bot, standaloneEnv({ T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:9999/mcp" }), listReq);
  assert.deepEqual(t3Acp[0].result.tools.map((tool: { name: string }) => tool.name), ["docs__docs_search"]);

  // 3. Standalone Antigravity CLI (outside T3, even if parent shell exported T3_ACP_MCP_*), and Pi / standalone
  // shells inheriting T3CODE_THREAD_ID / T3CODE_CLI_PATH: expose ALL servers including bot & executor.
  const standalone = await queryBridge(bot, standaloneEnv({
    GEMINI_HOME: "/home/me/.gemini",
    T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:9999/mcp",
    T3_ACP_MCP_NODE: "/usr/bin/node",
  }), listReq);
  assert.deepEqual(standalone[0].result.tools.map((tool: { name: string }) => tool.name).sort(), [
    "bot__vault_list",
    "docs__docs_search",
    "executor__exec_search",
  ]);
  const piOrShell = await queryBridge(bot, standaloneEnv({ T3CODE_THREAD_ID: "thread-1", T3CODE_CLI_PATH: "/usr/bin/t3" }), listReq);
  assert.deepEqual(piOrShell[0].result.tools.map((tool: { name: string }) => tool.name).sort(), [
    "bot__vault_list",
    "docs__docs_search",
    "executor__exec_search",
  ]);

  // 4. Explicit escape hatch includes T3-managed servers even inside a T3 Antigravity profile.
  const overridden = await queryBridge(bot, standaloneEnv({
    GEMINI_HOME: "/home/me/.t3/userdata/providers/antigravity/default",
    THREEBOT_BRIDGE_INCLUDE_T3_MANAGED: "1",
  }), listReq);
  assert.deepEqual(overridden[0].result.tools.map((tool: { name: string }) => tool.name).sort(), [
    "bot__vault_list",
    "docs__docs_search",
    "executor__exec_search",
  ]);

  // 5. Older T3 (no .bot/mcp-t3.json): bridge exposes bot & executor even inside T3 Antigravity session.
  await rm(path.join(bot, ".bot", "mcp-t3.json"));
  const olderT3 = await queryBridge(bot, standaloneEnv({ GEMINI_HOME: "/home/me/.t3/userdata/providers/antigravity/default" }), listReq);
  assert.deepEqual(olderT3[0].result.tools.map((tool: { name: string }) => tool.name).sort(), [
    "bot__vault_list",
    "docs__docs_search",
    "executor__exec_search",
  ]);
});

test("adopted Bot with .mcp.json + .bot/mcp.json + .bot/mcp-t3.json skips only T3-managed servers inside T3 sessions", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-bridge-adopted-dedup-"));
  const project = path.join(root, "work", "app");
  await mkdir(path.join(project, ".bot"), { recursive: true });
  await writeFile(path.join(project, ".bot", "bot.json"), JSON.stringify({ name: "App Keeper" }));
  const upstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const reply = (result: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    };
    if (message.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
    if (message.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
    if (message.method === "tools/list") return reply({ tools: [{ name: req.url === "/docs" ? "search" : "vault_list", inputSchema: { type: "object" } }] });
    return reply({});
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(async () => {
    await new Promise((resolve) => upstream.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  await writeFile(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: { docs: { url: `${base}/docs` }, bot: { url: `${base}/stale` } } }));
  await writeFile(path.join(project, ".bot", "mcp.json"), JSON.stringify({ mcpServers: { bot: { url: `${base}/bot`, headers: { Authorization: "Bearer adopted" } } } }));
  await writeFile(path.join(project, ".bot", "mcp-t3.json"), JSON.stringify({ managedServers: ["bot"] }));

  const listReq = [{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }];
  const inT3 = await queryBridge(project, standaloneEnv({ GEMINI_HOME: "/home/me/.t3/userdata/providers/antigravity/default" }), listReq);
  assert.deepEqual(inT3[0].result.tools.map((tool: { name: string }) => tool.name), ["docs__search"]);

  const outsideT3 = await queryBridge(project, standaloneEnv(), listReq);
  assert.deepEqual(outsideT3[0].result.tools.map((tool: { name: string }) => tool.name).sort(), ["bot__vault_list", "docs__search"]);
});

test("the stdio bridge finds an adopted Bot's .bot/mcp.json from both a child directory and a linked git worktree", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-bridge-wt-"));
  const project = path.join(root, "repo");
  const childDir = path.join(project, "threads", "scratch-1");
  const worktree = path.join(root, "worktrees", "branch-1");
  await mkdir(path.join(project, ".bot"), { recursive: true });
  await mkdir(childDir, { recursive: true });
  await writeFile(path.join(project, "README.md"), "hello\n");
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  execFileSync("git", ["-C", project, "init", "-q"], { env: gitEnv });
  execFileSync("git", ["-C", project, "add", "README.md"], { env: gitEnv });
  execFileSync("git", ["-C", project, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init"], { env: gitEnv });
  execFileSync("git", ["-C", project, "worktree", "add", "-q", "-b", "bridge-wt", worktree], { env: gitEnv });

  await writeFile(path.join(project, ".bot", "bot.json"), JSON.stringify({ name: "Repo Bot" }));
  const upstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const reply = (result: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    };
    if (message.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
    if (message.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
    if (message.method === "tools/list") return reply({ tools: [{ name: "vault_list", inputSchema: { type: "object" } }] });
    return reply({});
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const url = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/mcp`;
  await writeFile(path.join(project, ".bot", "mcp.json"), JSON.stringify({ mcpServers: { bot: { url, headers: { Authorization: "Bearer wt-test" } } } }));

  const listFrom = async (cwd: string) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./threebot-mcp-bridge.mjs", import.meta.url))], { cwd, stdio: ["pipe", "pipe", "pipe"] });
    const lines: string[] = [];
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => lines.push(...chunk.split("\n").filter(Boolean)));
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) + "\n");
      const deadline = Date.now() + 10_000;
      while (lines.length < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.ok(lines.length >= 1, `bridge answered from ${cwd}`);
      return JSON.parse(lines[0]).result.tools.map((tool: { name: string }) => tool.name);
    } finally {
      child.kill();
      await once(child, "exit").catch(() => {});
    }
  };

  try {
    assert.deepEqual(await listFrom(childDir), ["bot__vault_list"]);
    assert.deepEqual(await listFrom(worktree), ["bot__vault_list"]);

    // A spoofed `.git` file pointing into the victim repo's worktree metadata (without matching backpointer) must be rejected.
    const spoofed = path.join(root, "spoofed-project");
    await mkdir(spoofed, { recursive: true });
    await writeFile(path.join(spoofed, ".git"), `gitdir: ${path.join(project, ".git", "worktrees", "branch-1")}\n`);
    assert.deepEqual(await listFrom(spoofed), [], "spoofed .git file must not leak another Bot's MCP tools");

    // Linked-to-linked worktree + multi-adopted tie-breaking:
    // Both primary checkout AND worktree1 are adopted Bots with distinct tools; worktree2 has mirrored instructions
    // from worktree1, so the bridge must choose worktree1's Bot config instead of the primary checkout's.
    const wt2 = path.join(root, "worktrees", "branch-2");
    execFileSync("git", ["-C", project, "worktree", "add", "-q", "-b", "bridge-wt-2", wt2], { env: gitEnv });
    await mkdir(path.join(worktree, ".bot"), { recursive: true });
    await writeFile(path.join(worktree, ".bot", "bot.json"), JSON.stringify({ name: "WT1 Bot" }));
    await writeFile(path.join(worktree, ".bot", "mcp.json"), JSON.stringify({ mcpServers: { wt1: { url, headers: { Authorization: "Bearer wt1" } } } }));
    await writeFile(
      path.join(wt2, "AGENTS.override.md"),
      `<!-- bot:managed:start -->\n# You are WT1 Bot\n- Your folder is Sam's project at ${worktree}, made into you; its code, threads and history are theirs.\n<!-- bot:managed:end -->\n`,
    );
    assert.deepEqual(await listFrom(wt2), ["wt1__vault_list"], "disambiguates multi-adopted worktrees using mirrored owner path");

    // Without an owner hint when multiple adopted Bots share the repo, the bridge fails closed instead of guessing.
    await rm(path.join(wt2, "AGENTS.override.md"), { force: true });
    assert.deepEqual(await listFrom(wt2), [], "fails closed on ambiguous multi-adopted worktree with no owner hint");
  } finally {
    await new Promise((resolve) => upstream.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
