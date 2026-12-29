// Exercise Threebot's production paths against an installed T3. The only server
// we talk to is the disposable one we launch here. Synthetic messages remain
// deferred or queued, so no provider runs or outside recipients are involved.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compareVersions, run } from "../server/release.mts";
import { createDatabase } from "../server/db.mts";
import type { Bot } from "../server/main-bot.mts";
import { createMcpServers } from "../server/mcp-servers.mts";
import { findT3Binary, provisionManagedT3, spawnCommand } from "../server/profile-t3-manager.mts";
import { createRemoteBotOnEnvironment, type RemotePool } from "../server/remote-bots.mts";
import { createReviewedActions } from "../server/reviewed-actions.mts";
import { createT3Adapter, firstStreamValue } from "../server/t3-adapter.mts";
import { pickReadyModel, type T3ProviderSummary } from "../server/t3-setup.mts";
import { T3Client } from "../server/t3rpc.mts";
import { setInheritedSkillState, supportsProjectSkillOverrides } from "../server/bot-skill-overrides-t3.mts";
import { projectEntry, readT3Settings } from "../server/t3-project-settings.mts";

/**
 * Build a synthetic ready provider entry from T3's reported catalog so the compat check can
 * exercise real `projects.mutate` and `orchestration.launchThread` RPCs in an isolated temp
 * HOME without provider credentials or weakening production target-model validation.
 */
function compatReadyProvider(providers: readonly T3ProviderSummary[]): T3ProviderSummary {
  const hasModels = (provider: T3ProviderSummary) =>
    typeof provider?.instanceId === "string" && provider.instanceId.length > 0
    && Array.isArray(provider.models)
    && provider.models.some((model) => typeof model?.slug === "string" && model.slug.length > 0);
  const catalog = providers.find((provider) => provider?.enabled === true && hasModels(provider))
    ?? providers.find(hasModels);
  assert.ok(catalog, "Expected T3 server.getConfig to list at least one provider with models");
  return { ...catalog, enabled: true, status: "ready" };
}

async function check(client: T3Client, environmentId: string, root: string, version: string | undefined) {
  await client.connect();
  const adapter = createT3Adapter({ connect: async () => client, descriptor: async () => null });
  const config = await client.call("server.getConfig");
  assert.ok(Array.isArray(config.providers), "Expected server.getConfig providers");
  assert.ok(Array.isArray((await firstStreamValue(client, "scheduledTasks.subscribe", {}, frame => frame)).tasks), "Expected scheduled tasks");
  console.log("Connected, read providers and subscribed to routines");

  const workspaceRoot = join(root, "workspace");
  const basePool: RemotePool = {
    adapter: () => adapter,
    call<T = unknown>(id: string | null | undefined, method: string, input?: object, timeout?: number) {
      assert.equal(id, environmentId);
      return adapter.call<T>(method, input, timeout);
    },
  };

  let createPool: RemotePool = basePool;
  if (!pickReadyModel(config.providers)) {
    // Production target-model validation must reject a target with zero ready providers.
    await assert.rejects(
      createRemoteBotOnEnvironment({
        pool: basePool,
        targetEnvironmentId: environmentId,
        bot: { name: "Compatibility check" },
        workspaceRoot,
      }),
      (error: unknown) => {
        const err = error as { status?: unknown; code?: unknown; targetEnvironmentId?: unknown };
        return err?.status === 409 && err?.code === "NO_READY_MODEL_ON_TARGET" && err?.targetEnvironmentId === environmentId;
      },
      "Expected createRemoteBotOnEnvironment to reject when no target provider is ready",
    );
    console.log("Verified createRemoteBotOnEnvironment refuses when no target provider is ready");

    // Now synthesize a ready provider from T3's reported catalog in the compat pool wrapper only,
    // so we still exercise real project creation, empty thread launch and downstream T3 RPCs
    // without starting any provider turn.
    const readyProvider = compatReadyProvider(config.providers);
    createPool = {
      adapter: () => adapter,
      async call<T = unknown>(id: string | null | undefined, method: string, input?: object, timeout?: number): Promise<T> {
        const result = await basePool.call<T>(id, method, input, timeout);
        if (method === "server.getConfig" && result && typeof result === "object" && !pickReadyModel((result as { providers?: T3ProviderSummary[] }).providers)) {
          return { ...(result as Record<string, unknown>), providers: [readyProvider] } as T;
        }
        return result;
      },
    };
  }

  const { projectId, mainThreadId: threadId, createdProject } = await createRemoteBotOnEnvironment({
    pool: createPool,
    targetEnvironmentId: environmentId, bot: { name: "Compatibility check" }, workspaceRoot,
  });
  assert.equal(createdProject, true, "Expected compatibility check to create a fresh project");
  const shell = await adapter.getShellSnapshot();
  assert.ok(shell.projects?.some((project: { id: string }) => project.id === projectId));
  assert.ok(shell.threads?.some((thread: { id: string }) => thread.id === threadId));
  assert.equal((await adapter.getThreadProjection(threadId))?.thread?.projectId, projectId);
  assert.ok(Array.isArray((await adapter.getShellSnapshot(true)).threads), "Expected archived threads");
  console.log("Created a project, launched an empty thread and checked shell and thread projections");

  // Only older builds can skip this. Detect a field disappearing from a future release.
  const settingsCall = (_environment: string, tag: string, payload: object) => client.call(tag, payload);
  const settingsBefore = await readT3Settings(settingsCall, environmentId);
  if (settingsBefore && supportsProjectSkillOverrides(settingsBefore)) {
    const { disabledSkills: _unused, ...otherBefore } = projectEntry(settingsBefore, projectId);
    const steps = [["disable", { "compat-skill": true }], ["enable", { "compat-skill": false }], ["inherit", undefined]] as const;
    for (const [state, expected] of steps) {
      assert.equal(await setInheritedSkillState({ call: settingsCall, environmentId, projectId, name: "compat-skill", state }), state);
      const settings = await readT3Settings(settingsCall, environmentId);
      assert.ok(settings, "Expected T3 settings after changing a skill");
      const { disabledSkills, ...other } = projectEntry(settings, projectId);
      assert.deepEqual(disabledSkills, expected, `Expected T3 to keep the project skill switch after ${state}`);
      assert.deepEqual(other, otherBefore, "Expected a skill switch to keep the project's other settings");
      assert.deepEqual(settings.disabledSkills, settingsBefore.disabledSkills, "A project skill switch must not change T3's global list");
    }
    console.log("Verified project skill choices, preserving global skills and other project settings");
  } else {
    assert.ok(version && compareVersions(version, "0.1.14") < 0, "Expected T3 Code 0.1.14+ to support project skill choices");
    console.log("Skipped project skill choices on older T3 Code");
  }

  // An empty thread has no agent session. This tests the real T3 refusal without
  // contacting any app, opening an approval page or starting a model turn.
  const mcp = createMcpServers({
    rpc: (tag, payload) => client.call(tag, payload),
    mcpTool: async () => assert.fail("Sign-in should only use T3 RPC"),
  });
  await assert.rejects(mcp.signIn("start", { threadId, providerThreadId: "test%3Aempty", server: "sample" }), { status: 409 });
  console.log("Recognized a sign-in request without a live agent session");

  const body = "Threebot attachment check";
  const meta = { type: "file", name: "check.txt", mimeType: "text/plain", sizeBytes: Buffer.byteLength(body) };
  const upload = await client.call("attachments.createUploadUrl", meta);
  const localUrl = (path: string) => {
    const url = new URL(path, client.baseUrl);
    assert.ok(url.origin === client.baseUrl, "Expected a local T3 attachment URL");
    return url;
  };
  const request = { signal: AbortSignal.timeout(15_000), redirect: "error" as const };
  const sent = await fetch(localUrl(upload.relativeUrl), { ...request, method: "POST", body, headers: { "content-type": meta.mimeType } });
  assert.equal(sent.ok, true, "Upload returned HTTP " + sent.status);
  const download = await client.call("assets.createUrl", { resource: { _tag: "attachment", attachmentId: upload.attachmentId, disposition: "attachment" } });
  const result = await fetch(localUrl(download.relativeUrl), request);
  assert.equal(result.ok, true, "Download returned HTTP " + result.status);
  assert.equal(await result.text(), body);
  console.log("Uploaded and downloaded a text attachment");

  const snapshot = await firstStreamValue(client, "orchestration.subscribeThread", {
    threadId, requestCompletionMarker: true, acceptBoundedSnapshot: true, acceptCompactTurnItems: true,
  }, frame => frame);
  assert.equal(snapshot.kind, "snapshot");
  assert.equal(snapshot.projection.thread.id, threadId);
  assert.ok(Number.isSafeInteger(snapshot.snapshotSequence));
  assert.ok(Array.isArray(snapshot.projection.turnItems ?? snapshot.projection.visibleTurnItems));
  const command = { commandId: randomUUID(), type: "thread.visit", threadId, visitedAt: new Date().toISOString() };
  const receipt = await client.dispatch(command);
  assert.ok(Number.isSafeInteger(receipt.sequence));
  assert.equal((await client.dispatch(command)).sequence, receipt.sequence, "Command replay must return the original sequence");
  console.log("Received a bounded stream snapshot and replayed a read receipt");

  // Hold the thread in "preparing" via defer_start (no deliveryIntent -> zero provider turns),
  // so we verify real senderThreadId + commandId replay + reviewed-actions dispatch & refusal
  // without starting any model or CLI process.
  const senderThreadId = randomUUID();
  const deferredId = randomUUID();
  const deferred = {
    type: "message.dispatch", commandId: deferredId, messageId: deferredId, threadId, senderThreadId,
    text: "Compatibility check deferred dispatch", attachments: [], createdBy: "user", creationSource: "web",
    dispatchMode: { type: "defer_start" },
  };
  const deferredReceipt = await client.dispatch(deferred);
  assert.ok(Number.isSafeInteger(deferredReceipt.sequence) && deferredReceipt.sequence >= 0);
  assert.equal((await client.dispatch(deferred)).sequence, deferredReceipt.sequence, "Deferred message replay must return the original sequence");

  const db = createDatabase(":memory:");
  try {
    const bots = [{ slug: "target", name: "Target", mainThreadId: threadId } as Bot];
    const source = { threadId: senderThreadId, environmentId: "local" };
    const to = { slug: "target", name: "Target", threadId, environmentId: "local" };
    let dispatches = 0;
    const dispatched: object[] = [];
    const actions = createReviewedActions({
      db,
      listBots: async () => bots,
      changed: () => {},
      pool: {
        keyOf: async () => "local",
        dispatch: async (_env, cmd) => {
          dispatches++;
          dispatched.push(cmd);
          return client.dispatch(cmd);
        },
      },
    });
    const draft = await actions.create(source, "compat-item", { kind: "bot", to, text: "Compatibility handoff check" });
    const sent = await actions.decide(source, draft.id, draft.revision, "send");
    assert.equal(sent.state, "sent");
    assert.equal(sent.receiptId, draft.id);
    assert.equal(dispatches, 1);
    const replay = await client.dispatch(dispatched[0]);
    assert.ok(Number.isSafeInteger(replay.sequence) && replay.sequence >= 0);

    const afterSend = await firstStreamValue(client, "orchestration.subscribeThread", {
      threadId, requestCompletionMarker: true, acceptBoundedSnapshot: true, acceptCompactTurnItems: true,
    }, frame => frame);
    const items = (afterSend.projection.visibleTurnItems?.map((row: { item: any }) => row.item) ?? afterSend.projection.turnItems ?? []) as any[];
    assert.equal(items.filter(item => item.type === "assistant_message" || item.type === "error").length, 0, "Compatibility check must not start a provider turn");
    const deferredItem = items.find(item => item.type === "user_message" && item.messageId === deferredId);
    assert.equal(deferredItem?.senderThreadId, senderThreadId, "Expected T3 to preserve senderThreadId on user_message turn items");
    assert.equal(deferredItem?.createdBy, "user");
    assert.equal((afterSend.projection.runs ?? []).filter((run: { userMessageId?: string }) => run.userMessageId === draft.id).length, 1, "Replayed handoff command must not create a second run");
    assert.equal((afterSend.projection.messages ?? []).find((msg: { id: string }) => msg.id === draft.id)?.senderThreadId, senderThreadId, "Expected T3 to preserve senderThreadId on queued messages");

    // Once the destination thread is deleted or absent, reviewed handoffs fail truthfully instead of claiming sent/unknown.
    await client.dispatch({ type: "thread.delete", threadId });
    const doomed = await actions.create(source, "compat-deleted", { kind: "bot", to, text: "After delete" });
    const failedDeleted = await actions.decide(source, doomed.id, doomed.revision, "send");
    assert.equal(failedDeleted.state, "failed");
    await assert.rejects(client.dispatch(dispatched.at(-1)!), /OrchestratorCommandPreviouslyRejectedError/);

    const missingThreadId = randomUUID();
    bots[0].mainThreadId = missingThreadId;
    const missing = await actions.create(source, "compat-missing", { kind: "bot", to: { ...to, threadId: missingThreadId }, text: "Missing thread" });
    const failedMissing = await actions.decide(source, missing.id, missing.revision, "send");
    assert.equal(failedMissing.state, "failed");
  } finally {
    db.close();
  }
  console.log("Verified senderThreadId preservation, commandId replay deduplication and deleted/missing thread refusals");
}

const cli = findT3Binary();
if (!cli) throw new Error("Install T3 Code or set THREEBOT_T3_BIN to the CLI to run this check.");
const binary = resolve(cli);
const cwd = process.cwd();
const root = await mkdtemp(join(tmpdir(), "threebot-compat-"));
try {
  process.chdir(root);
  Object.assign(process.env, { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, DO_NOT_TRACK: "1" });
  const version = spawnCommand(binary, ["--version"]);
  const label = await run(version.command, version.args, {
    windowsVerbatimArguments: version.windowsVerbatimArguments, windowsHide: true, timeout: 10_000,
  }).catch(() => "");
  console.log("Testing", label.trim().split("\n")[0] || "installed T3 Code (version unavailable)");
  const server = await provisionManagedT3({ t3Bin: binary, profileDir: root, readyTimeoutMs: 60_000 });
  const client = new T3Client({ baseUrl: server.t3Url, token: server.token, timeoutMs: 15_000 });
  try {
    await check(client, server.environmentId, root, /\bv?(\d+\.\d+\.\d+)\b/.exec(label)?.[1]);
  } finally {
    client.close();
    await server.stop();
  }
} finally {
  process.chdir(cwd);
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
