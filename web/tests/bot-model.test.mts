import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildOnce, entryChunk } from "./support.mts";

const source = (file: string) => fileURLToPath(new URL(`../src/${file}`, import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  plugins: [{
    name: "bot-model-test-entry",
    resolveId: (id) => (id.endsWith("virtual:bot-model-test") ? "\0bot-model-test" : undefined),
    load: (id) => (id === "\0bot-model-test" ? `
      export * from ${JSON.stringify(source("lib/botModel.ts"))};
      export { setBotModel, setBotDefaultModel, setBotMainThreadModel, retryBotModelWrite, dismissBotModelSync, deleteBot, releaseBot, useApp } from ${JSON.stringify(source("store.ts"))};
      export { t3, environmentT3, T3Client } from ${JSON.stringify(source("lib/t3.ts"))};
      export { botScopedKey } from ${JSON.stringify(source("lib/botThreads.ts"))};
    ` : undefined),
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:bot-model-test", write: false },
});
const entry = entryChunk(bundle);
assert.ok(entry);

const values = new Map<string, string>();
globalThis.localStorage = {
  get length() { return values.size; },
  clear: () => values.clear(),
  getItem: (key: string) => values.get(key) ?? null,
  key: (index: number) => [...values.keys()][index] ?? null,
  removeItem: (key: string) => { values.delete(key); },
  setItem: (key: string, value: string) => { values.set(key, String(value)); },
} as unknown as Storage;

const app = await import(`data:text/javascript;base64,${Buffer.from(entry.code).toString("base64")}`);
const {
  modelSelectionsEqual, botModelRelation, sameModelIdentity,
  setBotModel, setBotDefaultModel, setBotMainThreadModel, retryBotModelWrite, dismissBotModelSync, deleteBot, releaseBot,
  useApp, t3, environmentT3, T3Client, botScopedKey,
} = app;

const CODEX = { instanceId: "codex", model: "gpt-6.1-sol", options: [] };
const CODEX_FAST = { instanceId: "codex", model: "gpt-6.1-sol", options: [{ id: "fastMode", value: true }] };
const CLAUDE = { instanceId: "claude", model: "claude-opus-5-5", options: [] };
const MAKE_BOT = (patch: Record<string, unknown> = {}) => ({ slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "main", ...patch });
const KEY = "project";
const calls: { tag: string; payload: any; options?: any }[] = [];
const commands: any[] = [];
const dispatchOptions: any[] = [];
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const timeoutError = () => Object.assign(new Error("The request timed out"), { name: "TimeoutError" });
const partialOf = () => useApp.getState().botModelSync[KEY]?.partial ?? null;
const seed = (bot: any, patch: Record<string, unknown> = {}) => {
  useApp.setState({
    bots: { [bot.slug]: bot }, historicalBots: {}, botModelSync: {}, selected: null, selectedThreadId: null,
    projects: {}, threads: {}, ...patch,
  } as any);
};
const seedPartial = (requested = CODEX, savedProject = CODEX, patch: Record<string, unknown> = {}, mainAtFailure: any = CLAUDE) => {
  const bot = MAKE_BOT();
  seed(bot, {
    projects: { [KEY]: { id: "project", defaultModelSelection: savedProject } },
    threads: { main: { id: "main", modelSelection: CLAUDE } },
    botModelSync: { [KEY]: { botKey: KEY, slug: bot.slug, busy: false, target: null, partial: { requested, savedProject, retryTarget: "mainThread", error: "thread failed", uncertain: false, mainAtFailure } } },
    ...patch,
  });
  return bot;
};
const installLocal = (overrides: { call?: (tag: string, payload: any) => Promise<any>; dispatch?: (command: any) => Promise<any> } = {}) => {
  calls.length = 0;
  commands.length = 0;
  dispatchOptions.length = 0;
  t3.call = async (tag: string, payload: any, options?: any) => {
    calls.push({ tag, payload, options });
    if (overrides.call) return overrides.call(tag, payload);
    return tag === "orchestration.dispatchCommand" ? { sequence: 1 } : {};
  };
  t3.dispatch = async (command: any, options?: any) => {
    commands.push(command);
    dispatchOptions.push(options);
    if (overrides.dispatch) return overrides.dispatch(command);
    return { sequence: 1 };
  };
};

beforeEach(() => {
  values.clear();
  calls.length = 0;
  commands.length = 0;
  dispatchOptions.length = 0;
  T3Client.prototype.connect = () => {};
  installLocal();
});

test("modelSelectionsEqual considers options order, undefined vs [], duplicate ids and value types", () => {
  assert.equal(modelSelectionsEqual(CODEX, { instanceId: "codex", model: "gpt-6.1-sol" }), true, "missing options equals []");
  assert.equal(modelSelectionsEqual({ instanceId: "codex", model: "gpt-6.1-sol", options: undefined }, CODEX), true);
  const ordered = { instanceId: "codex", model: "gpt", options: [{ id: "effort", value: "high" }, { id: "fastMode", value: true }] };
  const reordered = { instanceId: "codex", model: "gpt", options: [{ id: "fastMode", value: true }, { id: "effort", value: "high" }] };
  assert.equal(modelSelectionsEqual(ordered, reordered), true, "unique option ids compare independent of order");
  assert.equal(modelSelectionsEqual({ instanceId: "codex", model: "gpt", options: [{ id: "effort", value: "high" }] }, { instanceId: "codex", model: "gpt", options: [{ id: "effort", value: "low" }] }), false, "option value matters");
  assert.equal(modelSelectionsEqual({ instanceId: "codex", model: "gpt", options: [{ id: "fast", value: true }] }, { instanceId: "codex", model: "gpt", options: [{ id: "fast", value: "true" }] }), false, "boolean and string values differ");
  assert.equal(modelSelectionsEqual({ instanceId: "codex", model: "gpt", options: [{ id: "x", value: "1" }, { id: "x", value: "2" }] }, { instanceId: "codex", model: "gpt", options: [{ id: "x", value: "1" }] }), false, "duplicate keys are never collapsed");
  assert.equal(modelSelectionsEqual({ instanceId: "codex", model: "gpt", options: [{ id: "x", value: "1" }, { id: "x", value: "1" }] }, { instanceId: "codex", model: "gpt", options: [{ id: "x", value: "1" }, { id: "x", value: "2" }] }), false, "duplicate values are compared one by one");
  assert.equal(modelSelectionsEqual({ instanceId: "codex", model: "gpt", options: [{ id: "x", value: "1" }, { id: "x", value: "2" }] }, { instanceId: "codex", model: "gpt", options: [{ id: "x", value: "2" }, { id: "x", value: "1" }] }), true);
  assert.equal(modelSelectionsEqual(CODEX, CLAUDE), false);
  assert.equal(modelSelectionsEqual({ ...CODEX, instanceId: "claude" }, CODEX), false);
  assert.equal(modelSelectionsEqual(CODEX, null), false);
  assert.equal(modelSelectionsEqual(null, null), true);
});

test("sameModelIdentity compares provider and model slug, ignoring options", () => {
  assert.equal(sameModelIdentity(CODEX, CODEX_FAST), true, "options and effort do not change identity");
  assert.equal(sameModelIdentity(CODEX, { ...CODEX, options: undefined }), true);
  assert.equal(sameModelIdentity(CODEX, CLAUDE), false);
  assert.equal(sameModelIdentity(CODEX, { ...CODEX, instanceId: "claude" }), false);
  assert.equal(sameModelIdentity(CODEX, null), false);
  assert.equal(sameModelIdentity(null, CODEX), false);
  assert.equal(sameModelIdentity(undefined, undefined), false);
});

test("botModelRelation stays loading without loaded data, and distinguishes aligned, project-only and divergent", () => {
  const project = (defaultModelSelection: any) => ({ defaultModelSelection });
  const thread = (modelSelection: any) => ({ modelSelection });
  assert.equal(botModelRelation({ mainThreadId: "main", mainThread: undefined, project: undefined }), "loading");
  assert.equal(botModelRelation({ mainThreadId: "main", mainThread: undefined, project: project(CODEX) }), "loading", "main thread not loaded");
  assert.equal(botModelRelation({ mainThreadId: null, mainThread: undefined, project: undefined }), "loading", "project not loaded");
  assert.equal(botModelRelation({ mainThreadId: null, mainThread: undefined, project: project(CODEX) }), "project-only");
  assert.equal(botModelRelation({ mainThreadId: null, mainThread: undefined, project: project(null) }), "project-only");
  assert.equal(botModelRelation({ mainThreadId: "main", mainThread: thread(CODEX), project: project(CODEX) }), "aligned");
  assert.equal(botModelRelation({ mainThreadId: "main", mainThread: thread({ ...CODEX, options: undefined }), project: project(CODEX) }), "aligned");
  assert.equal(botModelRelation({ mainThreadId: "main", mainThread: thread(CLAUDE), project: project(CODEX) }), "divergent");
  assert.equal(botModelRelation({ mainThreadId: "main", mainThread: thread(CODEX_FAST), project: project(CODEX) }), "divergent", "options differences diverge");
  assert.equal(botModelRelation({ mainThreadId: "main", mainThread: thread(CODEX), project: project(null) }), "divergent", "null default differs from a set main thread");
  assert.equal(botModelRelation({ mainThreadId: "main", mainThread: thread(null), project: project(CODEX) }), "divergent");
  assert.equal(botModelRelation({ mainThreadId: "main", mainThread: thread(undefined), project: project(CLAUDE) }), "divergent");
  assert.equal(botModelRelation({ mainThreadId: "main", mainThread: thread(null), project: project(null) }), "aligned", "both null are not divergent");
  assert.equal(botModelRelation({ mainThreadId: "main", mainThread: thread(undefined), project: project(null) }), "aligned", "both unset are not divergent");
});

test("setBotModel saves new threads first and then the main thread", async () => {
  seed(MAKE_BOT());
  const result = await setBotModel("alpha", CODEX);
  assert.equal(result.status, "saved");
  assert.deepEqual([result.project, result.mainThread, result.retryTarget], ["saved", "saved", null]);
  assert.deepEqual(calls.map((call) => [call.tag, call.payload.type, call.payload.projectId]), [["projects.mutate", "project.update", "project"]]);
  assert.deepEqual(calls[0].payload.defaultModelSelection, CODEX);
  assert.deepEqual(commands.map((command) => [command.type, command.threadId]), [["thread.model-selection.set", "main"]]);
  assert.deepEqual(commands[0].modelSelection, CODEX);
  assert.equal(useApp.getState().botModelSync[KEY], undefined);
});

test("setBotModel fails cleanly before touching the main thread when the project update fails", async () => {
  seed(MAKE_BOT());
  installLocal({ call: async () => { throw new Error("project offline"); } });
  const result = await setBotModel("alpha", CODEX);
  assert.equal(result.status, "failed");
  assert.deepEqual([result.project, result.mainThread, result.retryTarget], ["failed", "not-attempted", null]);
  assert.match(result.error ?? "", /project offline/);
  assert.equal(calls.length, 1);
  assert.equal(commands.length, 0, "the main thread was not touched");
  assert.equal(useApp.getState().botModelSync[KEY], undefined);
});

test("setBotModel marks an uncertain project timeout without touching the main thread", async () => {
  seed(MAKE_BOT());
  installLocal({ call: async () => { throw timeoutError(); } });
  const result = await setBotModel("alpha", CODEX);
  assert.equal(result.status, "uncertain");
  assert.deepEqual([result.project, result.mainThread, result.retryTarget], ["uncertain", "not-attempted", null]);
  assert.equal(commands.length, 0);
});

test("setBotModel saves the project and records a partial warning when the main thread fails", async () => {
  seed(MAKE_BOT(), { threads: { main: { id: "main", modelSelection: CLAUDE } } });
  installLocal({ dispatch: async () => { throw new Error("thread offline"); } });
  const result = await setBotModel("alpha", CODEX);
  assert.equal(result.status, "partial");
  assert.deepEqual([result.project, result.mainThread, result.retryTarget], ["saved", "failed", "mainThread"]);
  assert.match(result.error ?? "", /thread offline/);
  const sync = useApp.getState().botModelSync[KEY];
  assert.ok(sync);
  assert.equal(sync.busy, false);
  assert.equal(sync.target, null);
  assert.deepEqual(sync.partial, { requested: CODEX, savedProject: CODEX, retryTarget: "mainThread", error: "thread offline", uncertain: false, mainAtFailure: CLAUDE });
});

test("setBotModel records a partial timeout as uncertain", async () => {
  seed(MAKE_BOT());
  installLocal({ dispatch: async () => { throw timeoutError(); } });
  const result = await setBotModel("alpha", CODEX);
  assert.equal(result.status, "partial");
  assert.equal(result.project, "saved");
  assert.equal(result.mainThread, "uncertain");
  assert.equal(result.retryTarget, "mainThread");
  assert.equal(partialOf()?.uncertain, true);
  assert.equal(partialOf()?.requested.model, CODEX.model);
});

test("setBotModel without a main thread saves only the default for new threads", async () => {
  seed(MAKE_BOT({ mainThreadId: null }));
  const result = await setBotModel("alpha", CODEX);
  assert.equal(result.status, "saved");
  assert.deepEqual([result.project, result.mainThread, result.retryTarget], ["saved", "not-attempted", null]);
  assert.equal(calls.length, 1);
  assert.equal(commands.length, 0);
});

test("setBotModel without a project fails loudly instead of looking saved", async () => {
  seed(MAKE_BOT({ projectId: null }));
  const result = await setBotModel("alpha", CODEX);
  assert.equal(result.status, "failed");
  assert.deepEqual([result.project, result.mainThread, result.retryTarget], ["not-attempted", "not-attempted", null]);
  assert.ok(result.error);
  assert.equal(calls.length, 0);
  assert.equal(commands.length, 0);
});

test("setBotDefaultModel writes only the project default and reports failures honestly", async () => {
  seed(MAKE_BOT());
  const ok = await setBotDefaultModel("alpha", CODEX);
  assert.equal(ok.status, "saved");
  assert.deepEqual([ok.project, ok.mainThread, ok.retryTarget], ["saved", "not-attempted", null]);
  assert.deepEqual(calls.map((call) => call.tag), ["projects.mutate"]);
  assert.equal(commands.length, 0);

  seed(MAKE_BOT());
  installLocal({ call: async () => { throw new Error("no project update"); } });
  const failed = await setBotDefaultModel("alpha", CLAUDE);
  assert.equal(failed.status, "failed");
  assert.deepEqual([failed.project, failed.mainThread, failed.retryTarget], ["failed", "not-attempted", null]);
  assert.equal(commands.length, 0);

  seed(MAKE_BOT());
  installLocal({ call: async () => { throw timeoutError(); } });
  const uncertain = await setBotDefaultModel("alpha", CLAUDE);
  assert.equal(uncertain.status, "uncertain");
  assert.equal(uncertain.project, "uncertain");
});

test("setBotMainThreadModel writes only the main thread and reports failures honestly", async () => {
  seed(MAKE_BOT());
  const ok = await setBotMainThreadModel("alpha", CODEX);
  assert.equal(ok.status, "saved");
  assert.deepEqual([ok.project, ok.mainThread, ok.retryTarget], ["not-attempted", "saved", null]);
  assert.equal(calls.length, 0);
  assert.deepEqual(commands.map((command) => [command.type, command.threadId]), [["thread.model-selection.set", "main"]]);

  seed(MAKE_BOT());
  installLocal({ dispatch: async () => { throw new Error("thread offline"); } });
  const failed = await setBotMainThreadModel("alpha", CLAUDE);
  assert.equal(failed.status, "failed");
  assert.deepEqual([failed.project, failed.mainThread, failed.retryTarget], ["not-attempted", "failed", "mainThread"]);
  assert.equal(calls.length, 0);

  seed(MAKE_BOT({ mainThreadId: null }));
  calls.length = 0;
  commands.length = 0;
  const noThread = await setBotMainThreadModel("alpha", CLAUDE);
  assert.equal(noThread.status, "failed");
  assert.deepEqual([noThread.project, noThread.mainThread, noThread.retryTarget], ["not-attempted", "not-attempted", null]);
  assert.equal(commands.length, 0);
});

test("retryBotModelWrite retries only the main thread and clears the partial on success", async () => {
  seedPartial();
  installLocal();
  const result = await retryBotModelWrite("alpha");
  assert.equal(result?.status, "saved");
  assert.equal(calls.length, 0, "retry never rewrites the project");
  assert.deepEqual(commands.map((command) => [command.type, command.threadId]), [["thread.model-selection.set", "main"]]);
  assert.deepEqual(commands[0].modelSelection, CODEX);
  assert.equal(useApp.getState().botModelSync[KEY], undefined);
});

test("retryBotModelWrite clears the warning without an RPC when the main thread already converged", async () => {
  seedPartial(CODEX, CODEX, { threads: { main: { id: "main", modelSelection: { ...CODEX, options: undefined } } } });
  installLocal();
  const result = await retryBotModelWrite("alpha");
  assert.equal(result?.status, "saved");
  assert.equal(calls.length, 0);
  assert.equal(commands.length, 0, "an already-updated main thread is not overwritten");
  assert.equal(useApp.getState().botModelSync[KEY], undefined);
});

test("retryBotModelWrite invalidates an obsolete retry when new threads changed externally", async () => {
  for (const changed of [CLAUDE, null]) {
    seedPartial(CODEX, CODEX, { projects: { [KEY]: { id: "project", defaultModelSelection: changed } } });
    installLocal();
    const result = await retryBotModelWrite("alpha");
    assert.equal(result?.status, "failed");
    assert.equal(result?.retryTarget, null);
    assert.match(result?.error ?? "", /changed/i);
    assert.equal(calls.length, 0);
    assert.equal(commands.length, 0, "the stale model is not forced onto the main thread");
    assert.equal(useApp.getState().botModelSync[KEY], undefined);
  }
});

test("retryBotModelWrite invalidates an obsolete retry when the main thread changed externally", async () => {
  const THIRD = { instanceId: "claude", model: "claude-haiku-4", options: [] };
  seedPartial(CODEX, CODEX, { threads: { main: { id: "main", modelSelection: THIRD } } });
  installLocal();
  const result = await retryBotModelWrite("alpha");
  assert.equal(result?.status, "failed");
  assert.equal(result?.retryTarget, null);
  assert.match(result?.error ?? "", /main thread changed/i);
  assert.equal(calls.length, 0);
  assert.equal(commands.length, 0, "the third model is not overwritten");
  assert.equal(useApp.getState().botModelSync[KEY], undefined);
});

test("retryBotModelWrite without mainAtFailure keeps the previous behavior for older partial entries", async () => {
  const bot = MAKE_BOT();
  seed(bot, {
    projects: { [KEY]: { id: "project", defaultModelSelection: CODEX } },
    threads: { main: { id: "main", modelSelection: CLAUDE } },
    botModelSync: { [KEY]: { botKey: KEY, slug: bot.slug, busy: false, target: null, partial: { requested: CODEX, savedProject: CODEX, retryTarget: "mainThread", error: "thread failed", uncertain: false } } },
  });
  installLocal();
  const result = await retryBotModelWrite("alpha");
  assert.equal(result?.status, "saved");
  assert.equal(commands.length, 1);
  assert.equal(useApp.getState().botModelSync[KEY], undefined);
});

test("retryBotModelWrite keeps the warning when it fails again, including uncertain timeouts", async () => {
  seedPartial();
  installLocal({ dispatch: async () => { throw timeoutError(); } });
  const result = await retryBotModelWrite("alpha");
  assert.equal(result?.status, "partial");
  assert.equal(result?.mainThread, "uncertain");
  assert.equal(result?.retryTarget, "mainThread");
  assert.equal(calls.length, 0);
  assert.equal(commands.length, 1);
  assert.equal(useApp.getState().botModelSync[KEY]?.partial?.uncertain, true);
  assert.equal(useApp.getState().botModelSync[KEY]?.busy, false);
});

test("a successful new selection clears a previous partial warning", async () => {
  seedPartial();
  installLocal();
  const result = await setBotDefaultModel("alpha", CLAUDE);
  assert.equal(result.status, "saved");
  assert.deepEqual(calls.map((call) => call.tag), ["projects.mutate"]);
  assert.equal(commands.length, 0);
  assert.equal(useApp.getState().botModelSync[KEY], undefined);
});

test("dismissBotModelSync clears the partial warning without writing models", () => {
  seedPartial();
  installLocal();
  dismissBotModelSync("alpha");
  assert.equal(useApp.getState().botModelSync[KEY], undefined);
  assert.equal(calls.length, 0);
  assert.equal(commands.length, 0);
});

test("remote Bots write through their machine client and key sync state by botScopedKey", async () => {
  const remote = MAKE_BOT({ slug: "remote", environmentId: "local", activeEnvironmentId: "peer" });
  const projectKey = botScopedKey(remote, remote.projectId);
  const mainKey = botScopedKey(remote, remote.mainThreadId);
  assert.equal(projectKey, "environment:peer:project");
  assert.equal(mainKey, "environment:peer:main");
  const peer = environmentT3("peer");
  const peerCalls: any[] = [];
  const peerCommands: any[] = [];
  let failDispatch = true;
  peer.call = async (tag: string, payload: any) => { peerCalls.push({ tag, payload }); return {}; };
  peer.dispatch = async (command: any) => {
    peerCommands.push(command);
    if (failDispatch) throw new Error("peer thread failed");
    return { sequence: 1 };
  };
  installLocal();
  seed(remote, {
    projects: { [projectKey]: { id: "project", defaultModelSelection: null } },
    threads: { [mainKey]: { id: "main", modelSelection: CLAUDE } },
  });
  const first = await setBotModel("remote", CODEX);
  assert.equal(first.status, "partial");
  assert.deepEqual(peerCalls.map((call) => [call.tag, call.payload.projectId]), [["projects.mutate", "project"]]);
  assert.deepEqual(peerCommands.map((command) => [command.type, command.threadId]), [["thread.model-selection.set", "main"]]);
  assert.equal(calls.length, 0, "local T3 is never asked for a remote Bot");
  assert.equal(commands.length, 0);
  assert.ok(useApp.getState().botModelSync[projectKey]?.partial);
  assert.equal(useApp.getState().botModelSync[KEY], undefined);

  failDispatch = false;
  useApp.setState({
    projects: { [projectKey]: { id: "project", defaultModelSelection: CODEX } },
    threads: { [mainKey]: { id: "main", modelSelection: CLAUDE } },
  } as any);
  peerCalls.length = 0;
  peerCommands.length = 0;
  const retry = await retryBotModelWrite("remote");
  assert.equal(retry?.status, "saved");
  assert.equal(peerCalls.length, 0);
  assert.deepEqual(peerCommands.map((command) => [command.type, command.threadId]), [["thread.model-selection.set", "main"]]);
  assert.equal(useApp.getState().botModelSync[projectKey], undefined);
});

test("a queued write aborts without RPC when the Bot disappears while waiting", async () => {
  const target = MAKE_BOT();
  seed(target);
  const pending: Array<() => void> = [];
  t3.call = (tag: string, payload: any) => {
    calls.push({ tag, payload });
    return new Promise((resolve) => pending.push(() => resolve(tag === "orchestration.dispatchCommand" ? { sequence: 1 } : {})));
  };
  t3.dispatch = async (command: any) => { commands.push(command); return { sequence: 1 }; };
  const first = setBotModel("alpha", CODEX);
  const second = setBotModel("alpha", CLAUDE);
  await flush();
  assert.equal(calls.length, 1);
  useApp.setState({ bots: {} } as any);
  pending.shift()!();
  await flush();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.status, "saved");
  assert.equal(two.status, "failed");
  assert.deepEqual([two.project, two.mainThread, two.retryTarget], ["not-attempted", "not-attempted", null]);
  assert.ok(two.error);
  assert.equal(calls.length, 1, "the queued write never touches the missing Bot's project");
  assert.equal(commands.length, 1, "the queued write never changes the missing Bot's main thread");
  assert.equal(useApp.getState().botModelSync[KEY], undefined);
});

test("model writes for one Bot are serialized", async () => {
  seed(MAKE_BOT());
  const pending: Array<() => void> = [];
  t3.call = (tag: string, payload: any) => {
    calls.push({ tag, payload });
    return new Promise((resolve) => pending.push(() => resolve(tag === "orchestration.dispatchCommand" ? { sequence: 1 } : {})));
  };
  t3.dispatch = async (command: any) => { commands.push(command); return { sequence: 1 }; };
  const first = setBotModel("alpha", CODEX);
  const second = setBotModel("alpha", CLAUDE);
  await flush();
  assert.equal(calls.length, 1, "the second write waits for the first");
  assert.equal(useApp.getState().botModelSync[KEY]?.busy, true);
  pending.shift()!();
  await flush();
  assert.equal(calls.length, 2, "the second write starts only once the first finishes");
  pending.shift()!();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.status, "saved");
  assert.equal(two.status, "saved");
  assert.deepEqual(calls.map((call) => call.payload.defaultModelSelection), [CODEX, CLAUDE]);
  assert.deepEqual(commands.map((command) => command.modelSelection), [CODEX, CLAUDE]);
  assert.equal(useApp.getState().botModelSync[KEY], undefined);
});


test("model writes pass an explicit 15 second timeout", async () => {
  seed(MAKE_BOT());
  installLocal();
  await setBotModel("alpha", CODEX);
  assert.deepEqual(calls[0].options, { timeoutMs: 15_000 });
  assert.deepEqual(dispatchOptions[0], { timeoutMs: 15_000 });

  seedPartial();
  installLocal();
  await retryBotModelWrite("alpha");
  assert.deepEqual(dispatchOptions[0], { timeoutMs: 15_000 });

  seed(MAKE_BOT());
  installLocal();
  await setBotDefaultModel("alpha", CODEX);
  assert.deepEqual(calls[0].options, { timeoutMs: 15_000 });

  seed(MAKE_BOT());
  installLocal();
  await setBotMainThreadModel("alpha", CODEX);
  assert.deepEqual(dispatchOptions[0], { timeoutMs: 15_000 });
});

test("setBotModel leaves mainAtFailure unknown when the main thread shell is not loaded", async () => {
  seed(MAKE_BOT(), { threads: {} });
  installLocal({ dispatch: async () => { throw new Error("thread offline"); } });
  const result = await setBotModel("alpha", CODEX);
  assert.equal(result.status, "partial");
  assert.equal(partialOf()?.mainAtFailure, undefined);
});

test("retryBotModelWrite does not reject when the main thread shell has not arrived yet", async () => {
  seedPartial(CODEX, CODEX, { threads: {} });
  installLocal();
  const result = await retryBotModelWrite("alpha");
  assert.equal(result?.status, "saved");
  assert.equal(commands.length, 1);
  assert.equal(useApp.getState().botModelSync[KEY], undefined);
});

test("only an explicit retry marks the sync entry as retrying", async () => {
  seedPartial();
  let release!: () => void;
  t3.dispatch = (command: any) => {
    commands.push(command);
    return new Promise((resolve) => { release = () => resolve({ sequence: 1 }); });
  };
  const retry = retryBotModelWrite("alpha");
  await flush();
  assert.equal(useApp.getState().botModelSync[KEY]?.retrying, true);
  assert.equal(useApp.getState().botModelSync[KEY]?.target, "mainThread");
  release();
  assert.equal((await retry)?.status, "saved");

  seedPartial();
  const write = setBotMainThreadModel("alpha", CLAUDE);
  await flush();
  const entry = useApp.getState().botModelSync[KEY];
  assert.equal(entry?.busy, true);
  assert.equal(entry?.target, "mainThread");
  assert.equal(entry?.retrying, undefined);
  release();
  await write;
});

test("publishing a Bot list clears stale model sync entries for removed Bots", async () => {
  const alpha = MAKE_BOT();
  const beta = MAKE_BOT({ slug: "beta", projectId: "project-beta", mainThreadId: "main-beta" });
  const entry = (slug: string, botKey: string) => ({ botKey, slug, busy: false, target: null, partial: null });
  const originalFetch = globalThis.fetch;
  const list = (bots: unknown[]) => new Response(JSON.stringify({ bots, archive: null }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    globalThis.fetch = (async () => list([beta])) as typeof fetch;

    seed(beta, {
      bots: { alpha, beta },
      botModelSync: { project: entry("alpha", "project"), "project-beta": entry("beta", "project-beta") },
    });
    await releaseBot("alpha");
    assert.equal(useApp.getState().botModelSync.project, undefined);
    assert.ok(useApp.getState().botModelSync["project-beta"], "another Bot's sync entry stays");

    seed(beta, {
      bots: { alpha, beta },
      botModelSync: { project: entry("alpha", "project"), "project-beta": entry("beta", "project-beta") },
    });
    await deleteBot("alpha");
    assert.equal(useApp.getState().botModelSync.project, undefined);
    assert.ok(useApp.getState().botModelSync["project-beta"], "another Bot's sync entry stays");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
