import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Bot } from "./main-bot.mts";
import { createGatewayCluster } from "./gateway-cluster.mts";
import { createMachineRoutes } from "./routes/machines.mts";
import { createEventStream } from "./routes/events.mts";
import { errorBody } from "./gateway-http.mts";
import { formatPeerError } from "./peer-network.mts";
import { targetModelError } from "./target-model.mts";
import type { T3ProviderSummary } from "./t3-setup.mts";

const providers: T3ProviderSummary[] = [
  { instanceId: "codex", enabled: true, status: "ready", models: [{ slug: "gpt-6.1-sol", isDefault: true }, { slug: "gpt-other" }] },
  { instanceId: "claude", enabled: false, status: "ready", models: [{ slug: "claude-opus-5-5" }] },
];

const baseBot = (workspaceRoot: string, extra: Partial<Bot> = {}): Bot => ({
  slug: "ops", workspaceRoot, name: "Ops", label: "Infra", shape: "sphere", color: "teal",
  section: null, pinned: false, hidden: false, primary: false, creator: false, notifications: true,
  projectId: "proj-nas", mainThreadId: "thread-nas", createdAt: "2026-12-01T00:00:00Z",
  adopted: false, environmentId: "env-nas", activeEnvironmentId: "env-nas", homeEnvironmentId: "env-nas",
  dataDir: workspaceRoot, policy: "portable", ...extra,
});

type Call = { tag: string; payload?: any };

async function setup({ projectList = [] as Array<Record<string, unknown>>, config = { providers } as unknown, shellError = null as Error | null, bot: botExtra = {} as Partial<Bot> } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "bot-failover-model-"));
  const calls: Call[] = [];
  const audits: any[] = [];
  let current = baseBot(dir, botExtra);
  const targetAdapter = {
    call: async (tag: string, payload: any) => {
      calls.push({ tag, payload });
      if (tag === "server.getConfig") {
        if (config instanceof Error) throw config;
        return config;
      }
      if (tag === "projects.mutate") return { sequence: 1 };
      throw new Error(`unexpected ${tag}`);
    },
    getShellSnapshot: async () => {
      calls.push({ tag: "getShellSnapshot" });
      if (shellError) throw shellError;
      return { projects: projectList, threads: [] };
    },
    dispatch: async (command: any) => {
      calls.push({ tag: "dispatch", payload: command });
      return {};
    },
  };
  const cluster = createGatewayCluster({
    appDir: dir,
    t3Url: "http://127.0.0.1:1",
    port: 1,
    version: "0.2.0",
    appUrl: "",
    landingOnly: false,
    secondaryProfile: false,
    remoteOnly: false,
    getLocalToken: () => "x",
    requireLocalT3: () => {},
    checkProfileT3: async () => {},
    localDescriptor: async () => ({ environmentId: "env-m5", label: "This Mac", serverVersion: "0.2.0" }),
    localEnvironmentId: async () => "env-m5",
    t3Adapter: { listPeerLinks: async () => null, pairClient: async () => { throw new Error("unused"); } } as any,
    environmentPool: { adapter: () => targetAdapter, invalidate: () => {} } as any,
    tailscalePeers: async () => [],
    configuredRoutes: async () => ({}),
    getBot: async () => current,
    listBots: async () => [current],
    saveBot: async (_slug, patch) => { current = { ...current, ...patch }; return current; },
    botWorkOn: async () => [],
    environmentForThread: async () => null,
    remoteAccessStatus: async () => null,
    settingsOrDefaults: async () => ({ autoReview: true }),
    nodeSync: { syncAll: async () => [] } as any,
    events: createEventStream(),
    recordAudit: (entry) => audits.push(entry),
  });
  return {
    dir,
    cluster,
    calls,
    audits,
    bot: () => current,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

test("failover requires an explicit model when the target has no known ready model and never falls back to a hardcoded one", async () => {
  const s = await setup();
  try {
    await assert.rejects(
      s.cluster.handleFailoverBot("ops", { targetEnvironmentId: "env-m5" }),
      (error: any) => error.status === 409
        && error.code === "MODEL_SELECTION_REQUIRED"
        && error.targetEnvironmentId === "env-m5"
        && error.targetLabel === "This Mac",
    );
    assert.ok(s.calls.some((call) => call.tag === "server.getConfig"), "config was read first");
    assert.ok(s.calls.some((call) => call.tag === "getShellSnapshot"), "project list was read first");
    assert.equal(s.calls.some((call) => call.tag === "dispatch"), false, "nothing was launched");
    assert.equal(s.calls.some((call) => call.tag === "projects.mutate" && call.payload?.type === "project.create"), false, "no project was created");
    assert.doesNotMatch(JSON.stringify(s.calls), /claude-opus-5-5/);
  } finally {
    await s.cleanup();
  }
});

test("failover returns NO_READY_MODEL_ON_TARGET before selection errors when the target reports no ready providers", async () => {
  const configs = [
    { providers: [] },
    { providers: [
      { instanceId: "claude", enabled: false, status: "ready", models: [{ slug: "claude-opus-5-5" }] },
      { instanceId: "gemini", enabled: true, status: "unavailable", models: [{ slug: "gemini-4" }] },
      { instanceId: "empty", enabled: true, status: "ready", models: [] },
    ] },
  ];
  const inputs = [
    {},
    { modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" } },
    { modelSelection: { instanceId: "claude", model: "claude-opus-5-5" } },
  ];
  for (const config of configs) {
    for (const input of inputs) {
      const s = await setup({ config });
      try {
        await assert.rejects(
          s.cluster.handleFailoverBot("ops", { targetEnvironmentId: "env-m5", ...input }),
          (error: any) => error.status === 409
            && error.code === "NO_READY_MODEL_ON_TARGET"
            && error.targetEnvironmentId === "env-m5"
            && error.targetLabel === "This Mac",
        );
        assert.equal(s.calls.some((call) => call.tag === "dispatch"), false);
        assert.equal(s.calls.some((call) => call.tag === "projects.mutate"), false);
      } finally {
        await s.cleanup();
      }
    }
  }
});

test("failover rejects an explicit model that is not ready on the target before touching T3", async () => {
  const s = await setup();
  try {
    await assert.rejects(
      s.cluster.handleFailoverBot("ops", {
        targetEnvironmentId: "env-m5",
        modelSelection: { instanceId: "claude", model: "claude-opus-5-5" },
      }),
      (error: any) => error.status === 409
        && error.code === "MODEL_UNAVAILABLE_ON_TARGET"
        && error.requestedModel === "claude-opus-5-5"
        && error.targetEnvironmentId === "env-m5"
        && error.targetLabel === "This Mac",
    );
    assert.equal(s.calls.some((call) => call.tag === "dispatch"), false);
    assert.equal(s.calls.some((call) => call.tag === "projects.mutate"), false);
  } finally {
    await s.cleanup();
  }
});

test("failover reuses the target project's ready default model without rewriting it", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bot-failover-existing-"));
  const s = await setup({
    bot: { workspaceRoot: dir },
    projectList: [{ id: "proj-target", workspaceRoot: dir, defaultModelSelection: { instanceId: "codex", model: "gpt-other" } }],
  });
  try {
    const result = await s.cluster.handleFailoverBot("ops", { targetEnvironmentId: "env-m5" });
    assert.equal(result.projectId, "proj-target");
    const launch = s.calls.find((call) => call.tag === "dispatch" && call.payload?.type === "thread.launch");
    assert.deepEqual(launch?.payload?.modelSelection, { instanceId: "codex", model: "gpt-other" });
    assert.equal(s.calls.some((call) => call.tag === "projects.mutate"), false, "an aligned existing project stays untouched");
    assert.equal(s.audits[0]?.action, "bot.failover");
  } finally {
    await s.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

test("failover aligns an existing target project with an explicit or newly chosen model", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bot-failover-update-"));
  const s = await setup({
    bot: { workspaceRoot: dir },
    projectList: [{ id: "proj-target", workspaceRoot: dir, defaultModelSelection: { instanceId: "claude", model: "claude-opus-5-5" } }],
  });
  try {
    const chosen = { instanceId: "codex", model: "gpt-6.1-sol" };
    await s.cluster.handleFailoverBot("ops", { targetEnvironmentId: "env-m5", modelSelection: chosen });
    const update = s.calls.find((call) => call.tag === "projects.mutate");
    assert.equal(update?.payload?.type, "project.update");
    assert.equal(update?.payload?.projectId, "proj-target");
    assert.deepEqual(update?.payload?.defaultModelSelection, chosen);
    const launch = s.calls.find((call) => call.tag === "dispatch" && call.payload?.type === "thread.launch");
    assert.deepEqual(launch?.payload?.modelSelection, chosen);
  } finally {
    await s.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

test("failover uses the Bot's own ready model on the target and creates the project with it", async () => {
  const s = await setup({ bot: { model: { instanceId: "codex", model: "gpt-6.1-sol" } } });
  try {
    const result = await s.cluster.handleFailoverBot("ops", { targetEnvironmentId: "env-m5" });
    assert.ok(result.threadId);
    const create = s.calls.find((call) => call.tag === "projects.mutate" && call.payload?.type === "project.create");
    assert.deepEqual(create?.payload?.defaultModelSelection, { instanceId: "codex", model: "gpt-6.1-sol" });
    const launch = s.calls.find((call) => call.tag === "dispatch" && call.payload?.type === "thread.launch");
    assert.deepEqual(launch?.payload?.modelSelection, { instanceId: "codex", model: "gpt-6.1-sol" });
  } finally {
    await s.cleanup();
  }
});

test("failover rejects an unavailable pending Bot model instead of substituting the project default", async () => {
  const s = await setup({ bot: { model: { instanceId: "codex", model: "gone" } } });
  try {
    await assert.rejects(
      s.cluster.handleFailoverBot("ops", { targetEnvironmentId: "env-m5" }),
      (error: any) => error.status === 409 && error.code === "MODEL_UNAVAILABLE_ON_TARGET" && error.requestedModel === "gone",
    );
    assert.equal(s.calls.some((call) => call.tag === "dispatch"), false);
  } finally {
    await s.cleanup();
  }
});

test("failover prefers the pending Bot model over an existing project default when both are ready", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bot-failover-pending-"));
  const pending = { instanceId: "codex", model: "gpt-6.1-sol" };
  const projectDefault = { instanceId: "codex", model: "gpt-other" };
  const s = await setup({
    bot: { workspaceRoot: dir, model: pending },
    projectList: [{ id: "proj-target", workspaceRoot: dir, defaultModelSelection: projectDefault }],
  });
  try {
    await s.cluster.handleFailoverBot("ops", { targetEnvironmentId: "env-m5" });
    const update = s.calls.find((call) => call.tag === "projects.mutate");
    assert.equal(update?.payload?.type, "project.update");
    assert.deepEqual(update?.payload?.defaultModelSelection, pending);
    const launch = s.calls.find((call) => call.tag === "dispatch" && call.payload?.type === "thread.launch");
    assert.deepEqual(launch?.payload?.modelSelection, pending, "pending Bot model beats existing project default");
  } finally {
    await s.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

test("failover prefers an explicit request over the pending Bot model and existing project default", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bot-failover-explicit-"));
  const pending = { instanceId: "codex", model: "gpt-6.1-sol" };
  const explicit = { instanceId: "codex", model: "gpt-other" };
  const s = await setup({
    bot: { workspaceRoot: dir, model: pending },
    projectList: [{ id: "proj-target", workspaceRoot: dir, defaultModelSelection: { instanceId: "codex", model: "gpt-6.1-sol" } }],
  });
  try {
    await s.cluster.handleFailoverBot("ops", { targetEnvironmentId: "env-m5", modelSelection: explicit });
    const update = s.calls.find((call) => call.tag === "projects.mutate");
    assert.deepEqual(update?.payload?.defaultModelSelection, explicit);
    const launch = s.calls.find((call) => call.tag === "dispatch" && call.payload?.type === "thread.launch");
    assert.deepEqual(launch?.payload?.modelSelection, explicit);
  } finally {
    await s.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

test("failover fails closed with 502 when the target config or project snapshot cannot be read", async () => {
  for (const options of [{ config: new Error("target offline") }, { shellError: new Error("snapshot failed") }]) {
    const s = await setup(options);
    try {
      await assert.rejects(
        s.cluster.handleFailoverBot("ops", { targetEnvironmentId: "env-m5" }),
        (error: any) => error.status === 502
          && error.code === "TARGET_READ_FAILED"
          && error.targetEnvironmentId === "env-m5"
          && error.targetLabel === "This Mac"
          && error.message === "Couldn't read models or projects from This Mac.",
      );
      assert.equal(s.calls.some((call) => call.tag === "dispatch"), false);
      assert.equal(s.calls.some((call) => call.tag === "projects.mutate"), false);
    } finally {
      await s.cleanup();
    }
  }
});

test("POST /api/bots/:slug/failover parses modelSelection and rejects a malformed one with 400", async () => {
  const events = createEventStream();
  const received: any[] = [];
  let nextBody: any = {};
  let status = 0;
  let sent: any = null;
  const routes = createMachineRoutes({
    machines: { list: async () => ({ machines: [], linksSupported: false }), pair: async () => ({ baseUrl: "" }), unpair: async () => ({}) },
    machineFor: async () => { throw new Error("unused"); },
    readLinkedThread: async () => ({}),
    t3McpCall: async () => ({}),
    resolveEnvironment: async () => ({ baseUrl: "", token: "" }),
    resolveThreadLink: async () => "",
    failoverBot: async (slug, input) => { received.push({ slug, input }); return { ok: true }; },
    events,
    send: (_res, code, body) => { status = code; sent = body; },
    readBody: async () => nextBody,
    requireJson: () => {},
  });
  const req = { headers: { "content-type": "application/json" }, method: "POST" } as any;
  const res = {} as any;
  const url = new URL("http://local/api/bots/ops/failover");

  nextBody = { targetEnvironmentId: "env-m5", modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" } };
  await routes.handle(req, res, url);
  assert.equal(status, 200);
  assert.deepEqual(received[0], { slug: "ops", input: { targetEnvironmentId: "env-m5", userMessage: undefined, modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" } } });

  nextBody = { modelSelection: { instanceId: "", model: "gpt-6.1-sol" } };
  await assert.rejects(routes.handle(req, res, url), (error: any) => error.status === 400);
  assert.equal(received.length, 1, "invalid input never reaches failover");
  assert.equal(sent.ok, true);
});

test("gateway error bodies serialize the model error code and target machine", () => {
  const error = targetModelError({
    code: "MODEL_UNAVAILABLE_ON_TARGET",
    message: "claude-opus-5-5 isn't available on Air M5.",
    targetEnvironmentId: "env-air",
    targetLabel: "Air M5",
    requestedModel: "claude-opus-5-5",
  });
  assert.deepEqual(errorBody(error), {
    error: "claude-opus-5-5 isn't available on Air M5.",
    code: "MODEL_UNAVAILABLE_ON_TARGET",
    targetEnvironmentId: "env-air",
    targetLabel: "Air M5",
    requestedModel: "claude-opus-5-5",
  });
  assert.deepEqual(errorBody(Object.assign(new Error("bad input"), { status: 400 })), { error: "bad input" });
  assert.deepEqual(errorBody(Object.assign(new Error("Couldn't read models or projects from Air M5."), {
    status: 502,
    code: "TARGET_READ_FAILED",
    targetEnvironmentId: "env-air",
    targetLabel: "Air M5",
  })), {
    error: "Couldn't read models or projects from Air M5.",
    code: "TARGET_READ_FAILED",
    targetEnvironmentId: "env-air",
    targetLabel: "Air M5",
  });
  const peerErr = formatPeerError(
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ETIMEDOUT 100.72.10.11:8443"), { code: "ETIMEDOUT", address: "100.72.10.11" }),
    }),
    { url: "https://win-pc.tail1234.ts.net:8443/api/cluster/redeem", addresses: [{ address: "100.72.10.11", family: 4 }, { address: "fd7a:115c:a1e0::10", family: 6 }] },
  );
  const peerBody = errorBody(peerErr);
  assert.equal(peerBody.code, "ETIMEDOUT");
  assert.equal(peerBody.diagnostic?.category, "timeout");
  assert.equal(peerBody.diagnostic?.addressFamily, "IPv4+IPv6");
  assert.equal(peerBody.diagnostic?.url, "https://win-pc.tail1234.ts.net:8443/api/cluster/redeem");
  assert.doesNotMatch(JSON.stringify(peerBody), /100\.72\.10\.11|fd7a:115c:a1e0::10/);
});
