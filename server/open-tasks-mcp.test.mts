import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createBotWorkspace, type BotWorkspaceDeps } from "./bot-workspace.mts";
import type { Bot } from "./main-bot.mts";
import { OPEN_TASKS_MAX_CLOSED, openTasksFile, readOpenTasks, upsertOpenTask } from "./open-tasks.mts";
import { createOpenTasksTools, OPEN_TASKS_TOOLS } from "./open-tasks-mcp.mts";
import { createOpenTasksRoutes, REMOTE_OPEN_TASKS } from "./routes/open-tasks.mts";
import { createBotTools } from "./vault-mcp.mts";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const textOf = (result: ToolResult) => result.content.map((part) => part.text).join("\n");

async function makeDir(t: import("node:test").TestContext, prefix = "open-tasks-mcp-"): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("bot MCP server lists open_tasks_list and open_tasks_save, stores in gateway stateDir (not workspace), requires Bot-scoped auth, enforces reopen, and omits caller IDs from logs", async (t) => {
  const stateDir = await makeDir(t, "open-tasks-state-");
  const alphaWorkspace = await makeDir(t, "open-tasks-alpha-ws-");
  const betaWorkspace = await makeDir(t, "open-tasks-beta-ws-");
  const logs: string[] = [];
  const tools = createBotTools({
    vault: {} as Parameters<typeof createBotTools>[0]["vault"],
    findBotByThread: async (threadId) => {
      if (threadId === "thread-alpha") return { slug: "alpha", workspaceRoot: alphaWorkspace };
      if (threadId === "thread-beta") return { slug: "beta", workspaceRoot: betaWorkspace };
      return null;
    },
    listTabs: async () => [],
    typeIntoTab: async () => {},
    extra: {
      tools: OPEN_TASKS_TOOLS,
      call: createOpenTasksTools({ stateDir, log: (line) => logs.push(line) }),
      instructions: "Open tasks list too.",
    },
  });

  const list = await tools.handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const listedTools = (list!.result as { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> }).tools;
  assert.deepEqual(
    listedTools.filter((tool) => tool.name.startsWith("open_tasks_")).map((tool) => tool.name).sort(),
    ["open_tasks_list", "open_tasks_save"],
  );
  assert.equal(listedTools.find((tool) => tool.name === "open_tasks_list")?.annotations?.readOnlyHint, true);

  const init = await tools.handleRpc({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} });
  assert.match((init!.result as { instructions: string }).instructions, /Open tasks list too/u);

  const call = async (name: string, args: Record<string, unknown>, auth: { botSlug: string | null; legacy: boolean } = { botSlug: "alpha", legacy: false }) => {
    const response = await tools.handleRpc(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } },
      auth,
    );
    return response!.result as ToolResult;
  };

  // Legacy shared bearer token (botSlug: null, legacy: true) is strictly refused
  const legacyList = await call("open_tasks_list", { threadId: "thread-alpha" }, { botSlug: null, legacy: true });
  assert.equal(legacyList.isError, true);
  assert.match(textOf(legacyList), /Bot's own MCP credentials/u);
  const legacySave = await call("open_tasks_save", { threadId: "thread-alpha", title: "Nope" }, { botSlug: null, legacy: true });
  assert.equal(legacySave.isError, true);
  assert.match(textOf(legacySave), /Bot's own MCP credentials/u);

  // Initially empty with Alpha's scoped credential
  assert.deepEqual(JSON.parse(textOf(await call("open_tasks_list", { threadId: "thread-alpha" }))).tasks, []);

  // Save a task and pause it
  const saved = JSON.parse(
    textOf(
      await call("open_tasks_save", {
        threadId: "thread-alpha",
        id: "audit-dns-sensitive-slug",
        title: "Audit DNS records",
        status: "paused",
        lastVerified: "Checked MX and SPF",
        nextStep: "Verify DKIM selector",
      }),
    ),
  );
  assert.equal(saved.created, true);
  assert.equal(saved.task.id, "audit-dns-sensitive-slug");
  assert.equal(saved.task.status, "paused");
  assert.equal(saved.openCount, 1);

  // Verify persisted in gateway stateDir, NEVER in the Bot-writable workspace `.bot/` folder
  await stat(openTasksFile(stateDir, "alpha"));
  await assert.rejects(() => stat(path.join(alphaWorkspace, ".bot", "open-tasks.json")));

  // Gateway log must NOT include the caller-provided task id
  assert.equal(logs.length, 1);
  assert.ok(!logs[0]!.includes("audit-dns-sensitive-slug"), "caller-provided task id must not appear in gateway logs");
  assert.match(logs[0]!, /^open-tasks: alpha created a task \(paused, 1 open\)$/u);

  // Alpha sees its own task; Beta sees none
  const alphaList = JSON.parse(textOf(await call("open_tasks_list", { threadId: "thread-alpha" }, { botSlug: "alpha", legacy: false })));
  assert.equal(alphaList.tasks.length, 1);
  assert.equal(alphaList.tasks[0].title, "Audit DNS records");
  const betaList = JSON.parse(textOf(await call("open_tasks_list", { threadId: "thread-beta" }, { botSlug: "beta", legacy: false })));
  assert.deepEqual(betaList.tasks, []);

  // Alpha's bearer cannot access Beta's threadId
  const crossBot = await call("open_tasks_list", { threadId: "thread-beta" }, { botSlug: "alpha", legacy: false });
  assert.equal(crossBot.isError, true);
  assert.match(textOf(crossBot), /belongs to another Bot/u);

  // Mark done -> hidden from default list, visible with includeClosed
  const closed = JSON.parse(
    textOf(await call("open_tasks_save", { threadId: "thread-alpha", id: "audit-dns-sensitive-slug", title: "Audit DNS records", status: "done" })),
  );
  assert.equal(closed.created, false);
  assert.equal(closed.task.status, "done");
  assert.equal(closed.openCount, 0);
  assert.deepEqual(JSON.parse(textOf(await call("open_tasks_list", { threadId: "thread-alpha" }))).tasks, []);
  const withClosed = JSON.parse(textOf(await call("open_tasks_list", { threadId: "thread-alpha", includeClosed: true })));
  assert.equal(withClosed.tasks.length, 1);
  assert.equal(withClosed.tasks[0].status, "done");

  // Even after pruning beyond OPEN_TASKS_MAX_CLOSED, stale save without reopen: true is still refused
  for (let i = 0; i < OPEN_TASKS_MAX_CLOSED + 1; i++) {
    await call("open_tasks_save", { threadId: "thread-alpha", id: `other-done-${i}`, title: `Done ${i}`, status: "done" });
  }
  const staleReopen = await call("open_tasks_save", {
    threadId: "thread-alpha",
    id: "audit-dns-sensitive-slug",
    title: "Audit DNS records",
    status: "active",
  });
  assert.equal(staleReopen.isError, true);
  assert.match(textOf(staleReopen), /reopen: true/u);

  // Explicit reopen: true succeeds
  const explicitReopen = JSON.parse(
    textOf(
      await call("open_tasks_save", {
        threadId: "thread-alpha",
        id: "audit-dns-sensitive-slug",
        title: "Audit DNS records",
        status: "active",
        reopen: true,
      }),
    ),
  );
  assert.equal(explicitReopen.task.status, "active");
});

test("open_tasks MCP tools refuse unscoped auth, unknown threads, bad args, and secrets", async (t) => {
  const stateDir = await makeDir(t);
  const call = createOpenTasksTools({ stateDir });
  const scopedAuth = { botSlug: "alpha", legacy: false } as const;
  const context = {
    botFor: async (threadId: unknown) => {
      if (threadId !== "main") throw new Error("That threadId isn't a Bot's main conversation.");
      return { slug: "alpha" };
    },
    auth: scopedAuth,
  };

  // Unscoped / missing / legacy auth contexts are rejected
  assert.equal((await call("open_tasks_list", { threadId: "main" }, { botFor: context.botFor })).isError, true);
  assert.equal((await call("open_tasks_list", { threadId: "main" }, { botFor: context.botFor, auth: { botSlug: null, legacy: true } })).isError, true);
  assert.equal((await call("open_tasks_list", { threadId: "main" }, { botFor: context.botFor, auth: { botSlug: null, legacy: false } })).isError, true);
  assert.equal((await call("open_tasks_list", { threadId: "main" }, { botFor: context.botFor, auth: { botSlug: "beta", legacy: false } })).isError, true);

  const refused = await call("open_tasks_list", { threadId: "other" }, context);
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /main conversation/u);

  const noContext = await call("open_tasks_list", { threadId: "main" }, {});
  assert.equal(noContext.isError, true);
  assert.match(textOf(noContext), /threadId/u);

  const badInclude = await call("open_tasks_list", { threadId: "main", includeClosed: "yes" }, context);
  assert.equal(badInclude.isError, true);
  assert.match(textOf(badInclude), /boolean/u);

  const badId = await call("open_tasks_save", { threadId: "main", id: "../evil", title: "Test" }, context);
  assert.equal(badId.isError, true);
  assert.match(textOf(badId), /Task id/u);

  const secretId = await call("open_tasks_save", { threadId: "main", id: "ghp_abcdefghijklmnopqrstuvwxyz0123456789", title: "Test" }, context);
  assert.equal(secretId.isError, true);
  assert.match(textOf(secretId), /Vault/u);

  const secret = await call(
    "open_tasks_save",
    { threadId: "main", title: "Deploy", nextStep: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
    context,
  );
  assert.equal(secret.isError, true);
  assert.match(textOf(secret), /Vault/u);

  const unknown = await call("open_tasks_delete", { threadId: "main" }, context);
  assert.equal(unknown.isError, true);
  assert.match(textOf(unknown), /Unknown tool/u);
});

test("HTTP open-tasks routes support GET/PATCH, 409 reopen conflicts, and enforce slug, id, JSON, and remote guards", async (t) => {
  const stateDir = await makeDir(t, "open-tasks-route-");
  let atlasInstanceId = "inst-initial";
  let onReadBody: (() => void) | null = null;
  let onLocalEnvCheck: (() => void) | null = null;
  await upsertOpenTask(
    stateDir,
    "atlas",
    {
      id: "sync-docs",
      title: "Sync docs",
      status: "paused",
      lastVerified: "Updated README",
      nextStep: "Run sync-docs check",
    },
    { instanceId: atlasInstanceId },
  );

  const localBot = { slug: "atlas", workspaceRoot: "/unused/workspace", environmentId: "env-local" } as Bot;
  const remoteBot = { slug: "remote-bot", workspaceRoot: "/remote/path", environmentId: "env-other" } as Bot;
  const routes = createOpenTasksRoutes({
    stateDir,
    getBot: async (slug) => (slug === "atlas" ? localBot : slug === "remote-bot" ? remoteBot : null),
    getInstanceId: () => atlasInstanceId,
    localEnvironmentId: async () => {
      onLocalEnvCheck?.();
      return "env-local";
    },
    readBody: async (req) => {
      onReadBody?.();
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    },
    requireJson: (req) => {
      if (!String(req.headers["content-type"] ?? "").includes("application/json")) {
        throw Object.assign(new Error("Expected application/json"), { status: 415 });
      }
    },
  });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await routes.handle(req, res, url);
      if (!handled) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      }
    } catch (error) {
      const status = (error as { status?: number }).status ?? 500;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // GET active & paused tasks
  const listRes = await fetch(`${base}/api/bots/atlas/open-tasks`);
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as { tasks: Array<{ id: string; status: string; nextStep?: string }> };
  assert.equal(listBody.tasks.length, 1);
  assert.equal(listBody.tasks[0]?.id, "sync-docs");
  assert.equal(listBody.tasks[0]?.status, "paused");

  // PATCH status + nextStep
  const patchRes = await fetch(`${base}/api/bots/atlas/open-tasks/sync-docs`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "active", nextStep: "Run tests" }),
  });
  assert.equal(patchRes.status, 200);
  const patchBody = (await patchRes.json()) as { task: { status: string; nextStep: string }; tasks: unknown[] };
  assert.equal(patchBody.task.status, "active");
  assert.equal(patchBody.task.nextStep, "Run tests");
  assert.equal(patchBody.tasks.length, 1);

  // PATCH done clears it from open list immediately
  const doneRes = await fetch(`${base}/api/bots/atlas/open-tasks/sync-docs`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "done" }),
  });
  assert.equal(doneRes.status, 200);
  const doneBody = (await doneRes.json()) as { task: { status: string }; tasks: unknown[] };
  assert.equal(doneBody.task.status, "done");
  assert.deepEqual(doneBody.tasks, []);

  // Stale PATCH trying to reopen done task without reopen: true returns 409 conflict
  const conflictRes = await fetch(`${base}/api/bots/atlas/open-tasks/sync-docs`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "active" }),
  });
  assert.equal(conflictRes.status, 409);
  const conflictBody = (await conflictRes.json()) as { code: string; error: string };
  assert.equal(conflictBody.code, "closed_task");

  // Explicit reopen: true returns 200
  const reopenRes = await fetch(`${base}/api/bots/atlas/open-tasks/sync-docs`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "active", reopen: true }),
  });
  assert.equal(reopenRes.status, 200);
  const reopenedBody = (await reopenRes.json()) as { task: { updatedAt: string } };

  // Stale expectedUpdatedAt returns 409 stale_task; matching expectedUpdatedAt returns 200
  const stalePatchRes = await fetch(`${base}/api/bots/atlas/open-tasks/sync-docs`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "paused", expectedUpdatedAt: "2020-01-01T00:00:00.000Z" }),
  });
  assert.equal(stalePatchRes.status, 409);
  assert.equal(((await stalePatchRes.json()) as { code: string }).code, "stale_task");

  const freshPatchRes = await fetch(`${base}/api/bots/atlas/open-tasks/sync-docs`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "paused", expectedUpdatedAt: reopenedBody.task.updatedAt }),
  });
  assert.equal(freshPatchRes.status, 200);

  // If the Bot is deleted/recreated during the local-host check (even BEFORE readBody), captured instanceId is rejected (409)
  onLocalEnvCheck = () => {
    atlasInstanceId = "inst-replaced-during-host-check";
  };
  const midHostCheckDeleteRes = await fetch(`${base}/api/bots/atlas/open-tasks/sync-docs`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "done" }),
  });
  onLocalEnvCheck = null;
  atlasInstanceId = "inst-initial";
  assert.equal(midHostCheckDeleteRes.status, 409);
  assert.equal(((await midHostCheckDeleteRes.json()) as { code: string }).code, "stale_task");

  // If the Bot is deleted/recreated while request body streams in, captured pre-readBody instanceId is rejected (409)
  onReadBody = () => {
    atlasInstanceId = "inst-replaced";
  };
  const midBodyDeleteRes = await fetch(`${base}/api/bots/atlas/open-tasks/sync-docs`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "done" }),
  });
  onReadBody = null;
  atlasInstanceId = "inst-initial";
  assert.equal(midBodyDeleteRes.status, 409);
  assert.equal(((await midBodyDeleteRes.json()) as { code: string }).code, "stale_task");

  // Validation & security checks
  assert.equal((await fetch(`${base}/api/bots/..%2Fetc/open-tasks`)).status, 400);
  assert.equal((await fetch(`${base}/api/bots/atlas/open-tasks/..%2Fbot.json`, { method: "PATCH", headers: { "content-type": "application/json" }, body: '{"status":"done"}' })).status, 400);
  assert.equal((await fetch(`${base}/api/bots/missing/open-tasks`)).status, 404);
  assert.equal((await fetch(`${base}/api/bots/atlas/open-tasks/missing`, { method: "PATCH", headers: { "content-type": "application/json" }, body: '{"status":"done"}' })).status, 404);
  assert.equal((await fetch(`${base}/api/bots/atlas/open-tasks/sync-docs`, { method: "PATCH", headers: { "content-type": "application/json" }, body: '{"status":"bogus"}' })).status, 400);
  assert.equal((await fetch(`${base}/api/bots/atlas/open-tasks/sync-docs`, { method: "PATCH", headers: { "content-type": "text/plain" }, body: '{"status":"done"}' })).status, 415);
  assert.equal((await fetch(`${base}/api/bots/atlas/open-tasks`, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${base}/api/bots/atlas/open-tasks/sync-docs`, { method: "DELETE" })).status, 405);

  // Remote bot never reads local disk
  const remoteGet = await fetch(`${base}/api/bots/remote-bot/open-tasks`);
  assert.equal(remoteGet.status, 200);
  assert.deepEqual(await remoteGet.json(), { tasks: [], available: false, reason: "remote" });

  const remotePatch = await fetch(`${base}/api/bots/remote-bot/open-tasks/sync-docs`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "done" }),
  });
  assert.equal(remotePatch.status, 409);
  assert.deepEqual(await remotePatch.json(), { code: "remote", error: REMOTE_OPEN_TASKS });
});

test("botWorkspace refuses adopting a folder overlapping openTasksDir and clears open tasks on Bot delete/recreate", async (t) => {
  const dataRoot = await makeDir(t, "open-tasks-ws-");
  const prevT3StateDir = process.env.T3_STATE_DIR;
  const prevAllowGlobal = process.env.THREEBOT_ALLOW_GLOBAL_CONFIG;
  process.env.T3_STATE_DIR = path.join(dataRoot, "t3-state");
  process.env.THREEBOT_ALLOW_GLOBAL_CONFIG = "0";
  t.after(() => {
    if (prevT3StateDir === undefined) delete process.env.T3_STATE_DIR;
    else process.env.T3_STATE_DIR = prevT3StateDir;
    if (prevAllowGlobal === undefined) delete process.env.THREEBOT_ALLOW_GLOBAL_CONFIG;
    else process.env.THREEBOT_ALLOW_GLOBAL_CONFIG = prevAllowGlobal;
  });
  const botsRoot = path.join(dataRoot, "bots");
  const appDir = path.join(botsRoot, ".botapp");
  // Intentionally do NOT pre-create openTasksDir so we verify realpathDeepest catches symlink aliases before creation!
  const openTasksDir = path.join(dataRoot, "open-tasks");
  const aliasDataRoot = path.join(await makeDir(t, "open-tasks-alias-"), "link-home");
  await symlink(dataRoot, aliasDataRoot, process.platform === "win32" ? "junction" : "dir");
  await mkdir(botsRoot, { recursive: true });
  await mkdir(appDir, { recursive: true });

  const meta = new Map<string, string>();
  const revokedBots: string[] = [];
  const workspace = createBotWorkspace({
    here: dataRoot,
    dataRoot,
    botsRoot,
    appDir,
    port: 0,
    botMcpUrl: "http://127.0.0.1/mcp/bot",
    botMcpToken: "test-token",
    vaultKeyFile: path.join(dataRoot, ".vault-key"),
    openTasksDir,
    db: {
      getMeta: (key: string) => meta.get(key) ?? null,
      setMeta: (key: string, value: string) => {
        meta.set(key, value);
      },
    },
    events: { emit: () => {} },
    executorLabOn: async () => false,
    projectsClient: {
      http: async () => ({
        projects: [
          { id: "proj-root", title: "Home", workspaceRoot: dataRoot },
          { id: "proj-alias-root", title: "Alias Home", workspaceRoot: aliasDataRoot },
        ],
      }),
    },
    fileSnapshots: { deleteByWorkspace: async () => {} },
    mcpTokenBroker: {
      verify: () => null,
      revokeBot: (slug: string) => {
        revokedBots.push(slug);
        return 1;
      },
    },
    requireLocalT3: () => {},
    localEnvironmentId: async () => "local",
    shellThreads: async () => [],
    listMachines: async () => ({ machines: [], linksSupported: false }),
    getSettings: async () => ({}),
    settingsOrDefaults: async () => ({}),
    scheduleSync: () => {},
    recordAudit: () => {},
    runProvisionerNow: () => {},
  } as unknown as BotWorkspaceDeps);

  // Adopting a project whose folder (or symlink alias) contains openTasksDir MUST be refused with 409 even before openTasksDir exists
  await assert.rejects(
    () => workspace.adoptProject({ projectId: "proj-root", threadId: null }),
    (error: unknown) => (error as { status?: number }).status === 409 && /open-tasks storage/u.test((error as Error).message),
  );
  await assert.rejects(
    () => workspace.adoptProject({ projectId: "proj-alias-root", threadId: null }),
    (error: unknown) => (error as { status?: number }).status === 409 && /open-tasks storage/u.test((error as Error).message),
  );

  // Create a Bot, store open tasks under its bound instanceId, delete the Bot -> instanceId rotates & old file is deleted!
  const created = await workspace.createBot({ name: "Ephemeral" });
  assert.equal(created.slug, "ephemeral");
  const firstInstanceId = workspace.openTasksInstanceId("ephemeral");
  await upsertOpenTask(openTasksDir, "ephemeral", { id: "secret-task", title: "Deleted bot task" }, { instanceId: firstInstanceId });
  assert.equal((await readOpenTasks(openTasksDir, "ephemeral", { instanceId: firstInstanceId })).length, 1);
  // A brand-new Bot's workspace bearer is the slug-derived one, and it authenticates as that Bot.
  const firstBearer = workspace.workspaceToken("ephemeral");
  assert.deepEqual(await workspace.resolveMcpAuth(firstBearer), { botSlug: "ephemeral", legacy: false });

  await workspace.removeBot("ephemeral");
  assert.equal(await workspace.resolveMcpAuth(firstBearer), null, "a deleted Bot's workspace bearer stops working");
  await assert.rejects(() => stat(openTasksFile(openTasksDir, "ephemeral", firstInstanceId)));
  const rotatedAfterDelete = workspace.openTasksInstanceId("ephemeral");
  assert.notEqual(rotatedAfterDelete, firstInstanceId, "deleting a Bot must rotate its open-tasks instance id");

  // Even if an in-flight MCP save from the deleted Bot arrives with firstInstanceId, it MUST be refused!
  const mcpCall = createOpenTasksTools({ stateDir: openTasksDir, getInstanceId: workspace.openTasksInstanceId });
  const lateSave = await mcpCall(
    "open_tasks_save",
    { threadId: "old-thread", title: "Late save from deleted bot" },
    {
      botFor: async () => ({ slug: "ephemeral", openTasksInstanceId: firstInstanceId }),
      auth: { botSlug: "ephemeral", legacy: false },
    },
  );
  assert.equal(lateSave.isError, true);
  assert.match(textOf(lateSave), /deleted or replaced/u);

  // Recreating a Bot with the same slug gets a fresh instanceId and NEVER reads stale files from prior instances
  await upsertOpenTask(openTasksDir, "ephemeral", { id: "stale-leftover", title: "Stale leftover task" }, { instanceId: "oldunlinked99" });
  const recreated = await workspace.createBot({ name: "Ephemeral" });
  assert.equal(recreated.slug, "ephemeral");
  const secondInstanceId = workspace.openTasksInstanceId("ephemeral");
  assert.notEqual(secondInstanceId, firstInstanceId);
  assert.deepEqual(await readOpenTasks(openTasksDir, "ephemeral", { instanceId: secondInstanceId }), []);
  // The deleted Bot's workspace bearer never comes back to life with the reused slug.
  assert.equal(await workspace.resolveMcpAuth(firstBearer), null, "an old workspace bearer must be rejected after the slug is reused");
  const secondBearer = workspace.workspaceToken("ephemeral");
  assert.notEqual(secondBearer, firstBearer);
  assert.deepEqual(await workspace.resolveMcpAuth(secondBearer), { botSlug: "ephemeral", legacy: false });

  // Even if legacy open-tasks cleanup hits an unexpected filesystem error (e.g. directory where legacy file was expected),
  // removeBot MUST NOT abort before revoking MCP tokens!
  await mkdir(openTasksFile(openTasksDir, "ephemeral"), { recursive: true });
  revokedBots.length = 0;
  await workspace.removeBot("ephemeral");
  assert.deepEqual(revokedBots, ["ephemeral"], "MCP token revocation must still run if open-tasks cleanup fails");
});
