import assert from "node:assert/strict";
import { buildOnce, entryChunk } from "./support.mts";
import { beforeEach, mock, test } from "node:test";
import { fileURLToPath } from "node:url";

// Bundle the real store with the app's compiler, including its TypeScript-only syntax.
const storeUrl = fileURLToPath(new URL("../src/store.ts", import.meta.url));
const threadsUrl = fileURLToPath(new URL("../src/store/threadsSlice.ts", import.meta.url));
const outboxUrl = fileURLToPath(new URL("../src/lib/outbox.ts", import.meta.url));
const t3Url = fileURLToPath(new URL("../src/lib/t3.ts", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  plugins: [{
    name: "send-message-test-entry",
    resolveId: (id) => id.endsWith("virtual:send-message-test") ? "\0send-message-test" : undefined,
    load: (id) => id === "\0send-message-test"
      ? `export { sendMessage, useApp } from ${JSON.stringify(storeUrl)}; export { flushPendingOutbox } from ${JSON.stringify(threadsUrl)}; export { outboxSnapshot, discardOutboxMessage, clearOutbox } from ${JSON.stringify(outboxUrl)}; export { t3, T3RpcError } from ${JSON.stringify(t3Url)};`
      : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:send-message-test", write: false },
});
const entry = entryChunk(bundle);
assert.ok(entry, "test bundle has an entry point");
const saved = new Map<string, string>();
globalThis.localStorage = {
  get length() { return saved.size; },
  key: (i: number) => [...saved.keys()][i] ?? null,
  getItem: (key: string) => saved.get(key) ?? null,
  setItem: (key: string, value: string) => { saved.set(key, value); },
  removeItem: (key: string) => { saved.delete(key); },
} as unknown as Storage;
const { sendMessage, flushPendingOutbox, useApp, t3, T3RpcError, outboxSnapshot, discardOutboxMessage, clearOutbox } = await import(`data:text/javascript;base64,${Buffer.from(entry.code).toString("base64")}`);

beforeEach(() => {
  mock.restoreAll();
  clearOutbox();
  useApp.setState({ offline: false, connection: "open", bots: { roka: { slug: "roka", mainThreadId: "main" } }, threads: {} });
});

function captureDispatch() {
  return mock.method(t3, "dispatch", async () => ({ sequence: 1 }));
}

function assertSteeringCommand(dispatch, threadId, text, attachments = []) {
  assert.equal(dispatch.mock.callCount(), 1);
  const { messageId, commandId, ...command } = dispatch.mock.calls[0].arguments[0];
  assert.match(messageId, /^[\da-f-]{36}$/i);
  assert.equal(commandId, messageId, "the same message keeps one idempotent T3 command identity");
  assert.deepEqual(command, {
    type: "message.dispatch",
    threadId,
    text,
    attachments,
    createdBy: "user",
    creationSource: "web",
    // T3 resolves this intent against the live run, overriding saved T3 defaults.
    deliveryIntent: "steer",
    dispatchMode: { type: "start_immediately" },
  });
}

for (const status of ["preparing", "starting", "running", "waiting", "completed", "idle"]) {
  test(`main thread sends with explicit steering intent when ${status}`, async () => {
    const active = !["completed", "idle"].includes(status);
    useApp.setState({ threads: { main: { status, activeRunId: active ? "run-main" : null } } });
    const dispatch = captureDispatch();
    await sendMessage("roka", "Change direction");
    assertSteeringCommand(dispatch, "main", "Change direction");
  });
}

test("steering intent also covers a run that starts before the browser shell updates", async () => {
  const dispatch = captureDispatch();
  await sendMessage("roka", "Continue");
  assertSteeringCommand(dispatch, "main", "Continue");
});

for (const activeRunId of ["run-child", null]) {
  test(`explicit subagent target sends to the child (${activeRunId ? "active" : "idle"})`, async () => {
    const childId = "thread:delegated-task:child";
    useApp.setState({ threads: {
      main: { activeRunId: "run-main", modelSelection: { options: [{ id: "effort", value: "ultrathink" }] } },
      [childId]: { activeRunId, modelSelection: { options: [] } },
    } });
    const dispatch = captureDispatch();
    await sendMessage("roka", "Focus on this", [], childId);
    assertSteeringCommand(dispatch, childId, "Focus on this");
  });
}

test("attachment-only steering preserves wire attachments and the target's Ultrathink setting", async () => {
  useApp.setState({ threads: { main: { activeRunId: "run-main", modelSelection: { options: [{ id: "effort", value: "ultrathink" }] } } } });
  const attachment = { type: "image", id: "upload-1", name: "screen.png", mimeType: "image/png", sizeBytes: 123 };
  const dispatch = captureDispatch();
  await sendMessage("roka", "", [{ ...attachment, previewUrl: "blob:local-preview" }]);
  assertSteeringCommand(dispatch, "main", "", [attachment]);
});

test("text steering retains Ultrathink", async () => {
  useApp.setState({ threads: { main: { modelSelection: { options: [{ id: "effort", value: "ultrathink" }] } } } });
  const dispatch = captureDispatch();
  await sendMessage("roka", "Think through this");
  assertSteeringCommand(dispatch, "main", "Ultrathink: Think through this");
});


test("offline delivery is never acknowledged when storage is full", async () => {
  useApp.setState({ offline: true });
  const dispatch = captureDispatch();
  mock.method(localStorage, "setItem", () => { throw new Error("quota exceeded"); });
  await assert.rejects(sendMessage("roka", "keep this"), /save the message for offline delivery/);
  assert.equal(dispatch.mock.callCount(), 0);
  assert.deepEqual(outboxSnapshot(), []);
});

test("a reconnect delivers queued messages once, including messages queued during a send", async () => {
  const dispatch = mock.method(t3, "dispatch", async ({ text }: { commandId: string; text: string }) => {
    if (text === "first") {
      useApp.setState({ offline: true });
      await sendMessage("roka", "second", [], "main", "message-2");
      useApp.setState({ offline: false });
    }
    return { sequence: 1 };
  });
  useApp.setState({ offline: true, connection: "closed" });
  await sendMessage("roka", "first", [], "main", "message-1");
  assert.equal(await flushPendingOutbox(), 0);
  assert.equal(dispatch.mock.callCount(), 0);
  useApp.setState({ offline: false, connection: "open" });
  await Promise.all([flushPendingOutbox(), flushPendingOutbox()]);
  assert.deepEqual(dispatch.mock.calls.map(({ arguments: [command] }) => [command.commandId, command.text]), [["message-1", "first"], ["message-2", "second"]]);
  assert.equal(await flushPendingOutbox(), 0);
});

test("failure blocks only its own conversation, retry keeps the original id and order", async () => {
  useApp.setState({ offline: true });
  await sendMessage("roka", "first", [], "a", "m1");
  await sendMessage("roka", "next", [], "a", "m2");
  await sendMessage("roka", "unrelated", [], "b", "m3");
  useApp.setState({ offline: false });
  const commands = [];
  let reject = true;
  mock.method(t3, "dispatch", async ({ commandId }) => {
    commands.push(commandId);
    if (reject && commandId === "m1") throw new Error("timeout");
  });
  assert.equal(await flushPendingOutbox(), 1);
  assert.deepEqual(commands, ["m1", "m3"]);
  assert.deepEqual(outboxSnapshot().map(item => [item.id, item.failed]), [["m1", true], ["m2", false]]);
  reject = false;
  assert.equal(await flushPendingOutbox("a"), 2);
  assert.deepEqual(commands, ["m1", "m3", "m1", "m2"]);
  assert.deepEqual(outboxSnapshot(), []);
});

test("outbox persists a replacement before dispatch and reuses it after a lost receipt", async () => {
  useApp.setState({ offline: true });
  await sendMessage("roka", "first", [], "a", "m1");
  await sendMessage("roka", "next", [], "a", "m2");
  useApp.setState({ offline: false });
  const commands = [];
  mock.method(t3, "dispatch", async ({ commandId, messageId }) => {
    commands.push(commandId);
    assert.equal(commandId, messageId);
    if (commands.length === 1) throw new T3RpcError("Previously rejected", [{ _tag: "Fail", error: { _tag: "OrchestratorCommandPreviouslyRejectedError" } }]);
    if (commands.length === 2) {
      commands.push(JSON.parse(saved.get("threebot.outbox.v2.m1")).deliveryId);
      throw new Error("timeout");
    }
  });
  assert.equal(await flushPendingOutbox(), 0);
  assert.deepEqual(outboxSnapshot().map(item => [item.id, item.failed]), [["m1", true], ["m2", false]]);
  const replacement = commands[1];
  assert.match(replacement, /^[a-f0-9-]{36}$/);
  assert.deepEqual(commands, ["m1", replacement, replacement]);
  assert.equal(await flushPendingOutbox(), 2);
  assert.deepEqual(commands.slice(3), [replacement, "m2"]);
});

test("clearing during delivery wins over a late failure and stops the drain", async () => {
  useApp.setState({ offline: true });
  await sendMessage("roka", "first", [], "main", "m1");
  await sendMessage("roka", "next", [], "main", "m2");
  useApp.setState({ offline: false });
  const dispatch = mock.method(t3, "dispatch", async () => {
    assert.equal(discardOutboxMessage("m1"), false);
    clearOutbox();
    throw new T3RpcError("Previously rejected", [{ _tag: "OrchestratorCommandPreviouslyRejectedError" }]);
  });
  await flushPendingOutbox();
  assert.equal(dispatch.mock.callCount(), 1);
  assert.deepEqual(outboxSnapshot(), []);
  assert.equal(saved.size, 0);
});

test("legacy messages drain, and current entries keep their original effort and omit blob URLs", async () => {
  saved.set("threebot.outbox.v1", JSON.stringify([{ id: "legacy", threadId: "main", text: "old", attachments: [], fresh: false }]));
  useApp.setState({ offline: true, threads: { main: { modelSelection: { options: [{ id: "effort", value: "ultrathink" }] } } } });
  const file = { type: "image", id: "img", name: "photo.png", sizeBytes: 10, mimeType: "image/png" };
  await sendMessage("roka", "new", [{ ...file, previewUrl: "blob:local" }], "main", "next", true);
  assert.ok(![...saved.values()].join("").includes("blob:"));
  useApp.setState({ offline: false, threads: {} });
  const dispatch = captureDispatch();
  assert.equal(await flushPendingOutbox(), 2);
  const commands = dispatch.mock.calls.map(call => call.arguments[0]);
  assert.deepEqual(commands.map(command => command.text), ["old", "Ultrathink: new"]);
  assert.deepEqual(commands[1].attachments, [file]);
  assert.equal(commands[1].freshContext, true);
  assert.equal(saved.size, 0);
});

test("a conversation whose account is used up goes out on the backup model; a live one keeps its model", async () => {
  const codex = { instanceId: "codex", model: "gpt-6.1-sol" };
  const claude = { instanceId: "claude", model: "claude-opus-5-5" };
  const usage = (usedPercent: number) => ({ windows: [{ id: "weekly", label: "Weekly", usedPercent, resetsAt: "2099-01-01T00:00:00Z" }] });
  const provider = (instanceId: string, usedPercent: number) => ({ instanceId, driver: instanceId, displayName: instanceId, enabled: true, status: "ready", models: [], usageLimits: usage(usedPercent) });
  // The switch says so in a toast, which only needs timers here.
  globalThis.window ??= { setTimeout, clearTimeout } as Partial<typeof globalThis.window> as typeof globalThis.window;
  useApp.setState({ threads: { main: { id: "main", modelSelection: codex } }, fallbackModel: claude, allProviders: [provider("codex", 100), provider("claude", 10)], providers: [] });
  let dispatch = captureDispatch();
  await sendMessage("roka", "Still there?");
  assert.deepEqual(dispatch.mock.calls[0].arguments[0].modelSelection, claude);

  mock.restoreAll();
  useApp.setState({ allProviders: [provider("codex", 40), provider("claude", 10)] });
  dispatch = captureDispatch();
  await sendMessage("roka", "And now?");
  assert.equal("modelSelection" in dispatch.mock.calls[0].arguments[0], false);

  mock.restoreAll();
  useApp.setState({ allProviders: [provider("codex", 100), provider("claude", 100)] });
  dispatch = captureDispatch();
  await sendMessage("roka", "Both out?");
  assert.equal("modelSelection" in dispatch.mock.calls[0].arguments[0], false, "a used-up backup is no better");
});
