import assert from "node:assert/strict";
import { buildOnce, entryChunk } from "./support.mts";
import { beforeEach, mock, test } from "node:test";
import { fileURLToPath } from "node:url";

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  plugins: [{
    name: "side-chats-test-entry",
    resolveId: (id) => id.endsWith("virtual:side-chats-test") ? "\0side-chats-test" : undefined,
    load: (id) => id === "\0side-chats-test"
      ? `export * from ${JSON.stringify(`${src}lib/sideChats.ts`)};
         export { modelSwitches } from ${JSON.stringify(`${src}lib/transcript.ts`)};
         export { isProjectEnrichment } from ${JSON.stringify(`${src}lib/threadFamily.ts`)};
         export { queuedSender } from ${JSON.stringify(`${src}lib/runtimeApi.ts`)};
         export { bringBackSideChat, closeSideChat, deleteSideChat, openSideChat, saveFallbackModel, startSideChat, toast, useApp } from ${JSON.stringify(`${src}store.ts`)};
         export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};`
      : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:side-chats-test", write: false },
});
const entry = entryChunk(bundle);
assert.ok(entry, "test bundle has an entry point");
// Server-side stand-ins: the side-chat code reads only these members of the browser globals.
const storage = new Map<string, string>();
globalThis.localStorage = {
  get length() { return storage.size; },
  key: (index: number) => Array.from(storage.keys())[index] ?? null,
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, String(value)); },
  removeItem: (key: string) => { storage.delete(key); },
} as Partial<Storage> as Storage;
globalThis.window ??= { setTimeout, clearTimeout } as Partial<typeof globalThis.window> as typeof globalThis.window;
const app = await import(`data:text/javascript;base64,${Buffer.from(entry.code).toString("base64")}`);
const { bringBackRun, canStartSideChat, closeSideChat, deleteSideChat, isProjectEnrichment, openSideChat, modelSwitches, parseSideCommand, queuedSender, saveFallbackModel, sideChatSignal, sideChatTitle, sideChatsOf, startSideChat, t3, threadBusy, useApp } = app;

const thread = (patch = {}) => ({ id: "t", title: "Side", status: "idle", activeRunId: null, pendingRuntimeRequest: null, archivedAt: null, updatedAt: "2026-11-02T10:00:00Z", lastVisitedAt: null, latestRunCompletedAt: null, lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "t" }, ...patch });
const side = (patch = {}) => thread({ lineage: { parentThreadId: "main", relationshipToParent: "fork", rootThreadId: "main", sideChat: true }, ...patch });

beforeEach(() => {
  mock.restoreAll();
  storage.clear();
  useApp.setState({ runtimeFeatures: { sideChats: true }, selected: null, selectedThreadId: null, page: null, selectedRoom: null, exchangeBotSlug: null, deletingSideChats: {}, pendingSideChatForks: {}, threads: { main: thread({ id: "main" }) }, bots: { roka: { slug: "roka", mainThreadId: "main" } }, historicalBots: {}, sideChat: null });
});

test("/side and /btw open a side chat, and nothing else does", () => {
  assert.deepEqual(parseSideCommand("/btw why clamp?"), { prompt: "why clamp?" });
  assert.deepEqual(parseSideCommand("  /SIDE\nfirst\nsecond "), { prompt: "first\nsecond" });
  assert.deepEqual(parseSideCommand("/side"), { prompt: "" });
  assert.equal(parseSideCommand("/sidebar"), null);
  assert.equal(parseSideCommand("by the way /btw"), null);
});

test("only a local top-level conversation can start one", () => {
  assert.equal(canStartSideChat(thread()), true);
  assert.equal(canStartSideChat(side()), false);
  assert.equal(canStartSideChat(thread({ lineage: { relationshipToParent: "subagent" } })), false);
  assert.equal(canStartSideChat(thread({ environmentId: "laptop" })), false);
  assert.equal(canStartSideChat(undefined), false);
});

test("listing skips other parents and archived side chats", () => {
  const threads = { a: side({ id: "a", updatedAt: "2026-11-01T00:00:00Z" }), b: side({ id: "b", updatedAt: "2026-11-02T00:00:00Z" }), c: side({ id: "c", archivedAt: "2026-11-02T00:00:00Z" }), d: thread({ id: "d", lineage: { parentThreadId: "main", relationshipToParent: "subagent" } }) };
  assert.deepEqual(sideChatsOf(threads, "main").map((chat) => chat.id), ["b", "a"]);
  assert.deepEqual(sideChatsOf(threads, "other"), []);
});

test("titles come from the question and stay short", () => {
  assert.equal(sideChatTitle(""), "Side chat");
  assert.equal(sideChatTitle("  why\nmore"), "why");
  assert.ok(sideChatTitle("x".repeat(80)).length <= 48);
});

test("bring back uses the newest finished reply unless a newer run is going", () => {
  assert.equal(bringBackRun([]), null);
  assert.equal(bringBackRun([{ id: "a", ordinal: 1, status: "running" }]), null);
  assert.equal(bringBackRun([{ id: "a", ordinal: 1, status: "completed" }, { id: "b", ordinal: 2, status: "waiting" }]).id, "b");
  assert.equal(bringBackRun([{ id: "a", ordinal: 1, status: "completed" }, { id: "b", ordinal: 2, status: "running" }]), null);
  assert.equal(bringBackRun([{ id: "a", ordinal: 1, status: "completed" }, { id: "b", ordinal: 2, status: "failed" }]).id, "a");
});

test("the pill speaks only when a side chat has something to say", () => {
  assert.equal(sideChatSignal(side({ pendingRuntimeRequest: { id: "r" } })), "Needs you");
  assert.equal(sideChatSignal(side({ status: "running" })), "Working");
  assert.equal(sideChatSignal(side({ latestRunCompletedAt: "2026-11-02T10:00:00Z" })), "Replied");
  assert.equal(sideChatSignal(side({ latestRunCompletedAt: "2026-11-02T10:00:00Z", lastVisitedAt: "2026-11-02T10:01:00Z" })), null);
  assert.equal(threadBusy(thread({ status: "completed", activityRunStatus: "running" })), true);
});

test("starting forks hidden, asks there, then opens beside the parent", async () => {
  const sent = [];
  mock.method(t3, "dispatch", async (command) => {
    sent.push(command);
    if (command.type === "thread.fork") useApp.setState((s) => ({ threads: { ...s.threads, [command.targetThreadId]: side({ id: command.targetThreadId }) } }));
    return { sequence: 1 };
  });
  assert.equal(await startSideChat({ slug: "roka" }, "main", "why clamp?"), true);
  const [fork, message] = sent;
  assert.equal(fork.type, "thread.fork");
  assert.equal(fork.sideChat, true);
  assert.equal(fork.sourceThreadId, "main");
  assert.deepEqual(fork.sourcePoint, { type: "latest_stable" });
  assert.equal(fork.title, "why clamp?");
  assert.equal(message.type, "message.dispatch");
  assert.equal(message.threadId, fork.targetThreadId);
  assert.equal(message.text, "why clamp?");
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: fork.targetThreadId });
});

test("a failed first message takes the empty fork back", async () => {
  const sent = [];
  mock.method(t3, "dispatch", async (command) => {
    sent.push(command);
    if (command.type === "thread.fork") useApp.setState((s) => ({ threads: { ...s.threads, [command.targetThreadId]: side({ id: command.targetThreadId }) } }));
    if (command.type === "message.dispatch") throw new Error("nope");
    return { sequence: 1 };
  });
  assert.equal(await startSideChat({ slug: "roka" }, "main", "hi"), false);
  await new Promise((resolve) => setImmediate(resolve));
  const removal = sent.find((command) => command.type === "thread.delete");
  assert.equal(removal.onlyIfUnused, true);
  assert.equal(removal.threadId, sent[0].targetThreadId);
  assert.equal(useApp.getState().sideChat, null);
});

test("an old server never gets a fork", async () => {
  useApp.setState({ runtimeFeatures: { sideChats: false } });
  const dispatch = mock.method(t3, "dispatch", async () => ({ sequence: 1 }));
  assert.equal(await startSideChat({ slug: "roka" }, "main"), false);
  assert.equal(dispatch.mock.callCount(), 0);
});

test("tab switches keep empty side chats alive while open; closing cleans up only those without a local draft", async () => {
  const sent = [];
  mock.method(t3, "dispatch", async (command) => {
    sent.push(command);
    if (command.type === "thread.fork") useApp.setState((s) => ({ threads: { ...s.threads, [command.targetThreadId]: side({ id: command.targetThreadId }) } }));
    return { sequence: 1 };
  });
  useApp.setState((s) => ({ threads: { ...s.threads, x: side({ id: "x" }), y: side({ id: "y" }) }, sideChat: { parentThreadId: "main", threadId: "x" } }));
  assert.equal(await startSideChat({ slug: "roka", mainThreadId: "main" }, "main"), true);
  const fork = sent.find((command) => command.type === "thread.fork");
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: fork.targetThreadId });
  assert.deepEqual(sent.filter((command) => command.type === "thread.delete"), [], "starting a second tab does not eagerly delete the first");

  openSideChat("main", "y");
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "y" });
  openSideChat("main", "x");
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "x" });
  assert.deepEqual(sent.filter((command) => command.type === "thread.delete"), [], "switching back and forth never dispatches delete");

  // Save a local draft on x so closing the sheet preserves x while cleaning up the abandoned empty tabs.
  storage.set("bot.draft.x", "half-written note");
  closeSideChat();
  assert.equal(useApp.getState().sideChat, null);
  const deleted = sent.filter((command) => command.type === "thread.delete");
  assert.ok(deleted.every((command) => command.onlyIfUnused === true));
  assert.deepEqual(deleted.map((command) => command.threadId).sort(), [fork.targetThreadId, "y"].sort());
});

test("a slow fork does not overwrite or delete a newer selection in another conversation", async () => {
  const sent = [];
  let finishFork!: () => void;
  let forkedId = "";
  mock.method(t3, "dispatch", async (command) => {
    sent.push(command);
    if (command.type === "thread.fork") {
      forkedId = command.targetThreadId;
      await new Promise<void>((resolve) => { finishFork = resolve; });
      useApp.setState((s) => ({ threads: { ...s.threads, [forkedId]: side({ id: forkedId }) } }));
    }
    return { sequence: 1 };
  });
  useApp.setState({
    selected: "roka",
    threads: {
      main: thread({ id: "main" }),
      adaMain: thread({ id: "adaMain" }),
      adaSide: thread({ id: "adaSide", lineage: { parentThreadId: "adaMain", relationshipToParent: "fork", rootThreadId: "adaMain", sideChat: true } }),
    },
    bots: { roka: { slug: "roka", mainThreadId: "main" }, ada: { slug: "ada", mainThreadId: "adaMain" } },
  });
  const pending = startSideChat({ slug: "roka", mainThreadId: "main" }, "main");
  await new Promise((resolve) => setImmediate(resolve));
  // User navigates to Ada and opens Ada's side chat while Roka's fork is still in flight.
  useApp.setState({ selected: "ada" });
  openSideChat("adaMain", "adaSide");

  finishFork();
  assert.equal(await pending, false);
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "adaMain", threadId: "adaSide" });
  const deleted = sent.filter((command) => command.type === "thread.delete");
  assert.deepEqual(deleted.map((command) => [command.threadId, command.onlyIfUnused]), [[forkedId, true]]);
});

test("an archived Bot or archived parent thread cannot start a side chat", async () => {
  const dispatch = mock.method(t3, "dispatch", async () => ({ sequence: 1 }));
  assert.equal(await startSideChat({ slug: "roka", mainThreadId: "older-main" }, "main"), false);
  assert.equal(await startSideChat({ slug: "ghost", mainThreadId: "main" }, "main"), false);
  useApp.setState({ threads: { main: thread({ id: "main", archivedAt: "2026-11-02T10:00:00Z" }) } });
  assert.equal(await startSideChat({ slug: "roka", mainThreadId: "main" }, "main"), false);
  assert.equal(dispatch.mock.callCount(), 0);
});

test("deleting the active side chat switches to a surviving sibling and closes only when none remain", async () => {
  mock.method(t3, "dispatch", async () => ({ sequence: 1 }));
  useApp.setState((s) => ({
    threads: { ...s.threads, a: side({ id: "a", updatedAt: "2026-11-02T11:00:00Z" }), b: side({ id: "b", updatedAt: "2026-11-02T10:00:00Z" }) },
    sideChat: { parentThreadId: "main", threadId: "a" },
  }));
  await deleteSideChat("a");
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "b" });
  useApp.setState((s) => { const threads = { ...s.threads }; delete threads.a; return { threads }; });
  await deleteSideChat("b");
  assert.equal(useApp.getState().sideChat, null);
});

test("in-flight cleanup delete hides the side chat from listing and blocks reopening until it settles", async () => {
  let resolveDelete!: () => void;
  mock.method(t3, "dispatch", async (command) => {
    if (command.type === "thread.delete") await new Promise<void>((resolve) => { resolveDelete = resolve; });
    return { sequence: 1 };
  });
  useApp.setState((s) => ({
    threads: { ...s.threads, x: side({ id: "x" }), y: side({ id: "y" }) },
    sideChat: { parentThreadId: "main", threadId: "x" },
  }));
  closeSideChat();
  assert.equal(useApp.getState().sideChat, null);
  assert.equal(useApp.getState().deletingSideChats.x, true);
  assert.deepEqual(sideChatsOf(useApp.getState().threads, "main", useApp.getState().deletingSideChats).map((chat) => chat.id), ["y"]);
  // Attempting to reopen x while its cleanup delete is in flight is rejected.
  openSideChat("main", "x");
  assert.equal(useApp.getState().sideChat, null);

  resolveDelete();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(useApp.getState().deletingSideChats.x, undefined);
});

test("slow fork never discards a side chat the user already opened or started drafting in", async () => {
  const sent = [];
  let finishFork!: () => void;
  let forkedId = "";
  mock.method(t3, "dispatch", async (command) => {
    sent.push(command);
    if (command.type === "thread.fork") {
      forkedId = command.targetThreadId;
      useApp.setState((s) => ({ threads: { ...s.threads, [forkedId]: side({ id: forkedId }) } }));
      await new Promise<void>((resolve) => { finishFork = resolve; });
    }
    return { sequence: 1 };
  });
  useApp.setState({ selected: "roka" });
  const pending = startSideChat({ slug: "roka", mainThreadId: "main" }, "main");
  await new Promise((resolve) => setImmediate(resolve));
  // User sees the arrived side chat and opens that exact tab before startSideChat finishes.
  openSideChat("main", forkedId);
  finishFork();
  assert.equal(await pending, true);
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: forkedId });
  assert.deepEqual(sent.filter((command) => command.type === "thread.delete"), [], "never discards the tab the user already opened");
});

test("persisted attachment-only drafts prevent cleanup delete on sheet close", async () => {
  const sent = [];
  mock.method(t3, "dispatch", async (command) => { sent.push(command); return { sequence: 1 }; });
  useApp.setState((s) => ({
    threads: { ...s.threads, x: side({ id: "x" }), y: side({ id: "y" }) },
    sideChat: { parentThreadId: "main", threadId: "x" },
  }));
  storage.set(
    `bot.draft.state.${JSON.stringify(["roka", "x"])}`,
    JSON.stringify({
      pendingCount: 0,
      attachments: [{ type: "file", id: "att-1", name: "spec.pdf", mimeType: "application/pdf", sizeBytes: 1024 }],
      failed: [],
      inFlight: null,
      retryMessageId: null,
      replyTo: null,
      fresh: false,
    }),
  );
  openSideChat("main", "y");
  closeSideChat();
  const deleted = sent.filter((command) => command.type === "thread.delete");
  assert.deepEqual(deleted.map((command) => [command.threadId, command.onlyIfUnused]), [["y", true]]);
});

test("/side returns true once the message is sent even if the user navigated away in the meantime", async () => {
  const sent = [];
  let finishSend!: () => void;
  mock.method(t3, "dispatch", async (command) => {
    sent.push(command);
    if (command.type === "thread.fork") useApp.setState((s) => ({ threads: { ...s.threads, [command.targetThreadId]: side({ id: command.targetThreadId }) } }));
    if (command.type === "message.dispatch") await new Promise<void>((resolve) => { finishSend = resolve; });
    return { sequence: 1 };
  });
  useApp.setState({
    selected: "roka",
    threads: { main: thread({ id: "main" }), adaMain: thread({ id: "adaMain" }) },
    bots: { roka: { slug: "roka", mainThreadId: "main" }, ada: { slug: "ada", mainThreadId: "adaMain" } },
  });
  const pending = startSideChat({ slug: "roka", mainThreadId: "main" }, "main", "why clamp?");
  await new Promise((resolve) => setImmediate(resolve));
  useApp.setState({ selected: "ada" });
  finishSend();
  assert.equal(await pending, true, "returns true so ChatComposer does not restore an already-sent /side command");
  assert.equal(useApp.getState().sideChat, null, "does not overwrite navigation to Ada");
  assert.deepEqual(sent.filter((command) => command.type === "thread.delete"), [], "does not discard the sent side chat");
});

test("overlapping deletes refcount deletingSideChats so an earlier settle never clears a pending delete", async () => {
  const resolvers: (() => void)[] = [];
  mock.method(t3, "dispatch", async (command) => {
    if (command.type === "thread.delete") await new Promise<void>((resolve) => { resolvers.push(resolve); });
    return { sequence: 1 };
  });
  useApp.setState((s) => ({
    threads: { ...s.threads, x: side({ id: "x" }) },
    sideChat: { parentThreadId: "main", threadId: "x" },
  }));
  // Cleanup delete #1 starts on close.
  closeSideChat();
  assert.equal(useApp.getState().deletingSideChats.x, true);
  // Explicit delete #2 overlaps with cleanup delete #1.
  const explicit = deleteSideChat("x");
  assert.equal(resolvers.length, 2);

  // First delete settles: guard must stay active until the second delete also settles.
  resolvers[0]!();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(useApp.getState().deletingSideChats.x, true, "still guarded while second delete is pending");
  openSideChat("main", "x");
  assert.equal(useApp.getState().sideChat, null);

  // Second delete settles: now the guard clears.
  resolvers[1]!();
  await explicit;
  assert.equal(useApp.getState().deletingSideChats.x, undefined);
});

test("slow fork stays intact when user opens it and switches to a sibling tab on the same parent", async () => {
  const sent = [];
  let finishFork!: () => void;
  let forkedId = "";
  mock.method(t3, "dispatch", async (command) => {
    sent.push(command);
    if (command.type === "thread.fork") {
      forkedId = command.targetThreadId;
      useApp.setState((s) => ({ threads: { ...s.threads, [forkedId]: side({ id: forkedId }) } }));
      await new Promise<void>((resolve) => { finishFork = resolve; });
    }
    return { sequence: 1 };
  });
  useApp.setState((s) => ({
    selected: "roka",
    threads: { ...s.threads, sibling: side({ id: "sibling" }) },
  }));
  const pending = startSideChat({ slug: "roka", mainThreadId: "main" }, "main");
  await new Promise((resolve) => setImmediate(resolve));
  // User opens the arrived fork and then switches to a sibling tab in the same parent's sheet.
  openSideChat("main", forkedId);
  openSideChat("main", "sibling");
  finishFork();
  await pending;
  assert.deepEqual(useApp.getState().sideChat, { parentThreadId: "main", threadId: "sibling" });
  assert.deepEqual(sent.filter((command) => command.type === "thread.delete"), [], "never discards while sheet stays on same parent");
  // Closing the sheet later cleans up the abandoned empty fork normally.
  closeSideChat();
  assert.ok(sent.some((command) => command.type === "thread.delete" && command.threadId === forkedId && command.onlyIfUnused === true));
});

test("slow fork is discarded when user navigated away even if stale sideChat still points to old parent", async () => {
  const sent = [];
  let finishFork!: () => void;
  let forkedId = "";
  mock.method(t3, "dispatch", async (command) => {
    sent.push(command);
    if (command.type === "thread.fork") {
      forkedId = command.targetThreadId;
      await new Promise<void>((resolve) => { finishFork = resolve; });
      useApp.setState((s) => ({ threads: { ...s.threads, [forkedId]: side({ id: forkedId }) } }));
    }
    return { sequence: 1 };
  });
  useApp.setState((s) => ({
    selected: "roka",
    threads: { ...s.threads, existing: side({ id: "existing" }), adaMain: thread({ id: "adaMain" }) },
    bots: { roka: { slug: "roka", mainThreadId: "main" }, ada: { slug: "ada", mainThreadId: "adaMain" } },
    sideChat: { parentThreadId: "main", threadId: "existing" },
  }));
  const pending = startSideChat({ slug: "roka", mainThreadId: "main" }, "main");
  await new Promise((resolve) => setImmediate(resolve));
  // User navigates to Ada (selectThread preserves the previous sideChat state pointing to main).
  useApp.setState({ selected: "ada", selectedThreadId: null });
  finishFork();
  assert.equal(await pending, false);
  const deleted = sent.filter((command) => command.type === "thread.delete");
  assert.deepEqual(deleted.map((command) => [command.threadId, command.onlyIfUnused]), [[forkedId, true]]);
});

test("fork RPC rejection does not delete a fork shell the user already opened or switched from on the active parent", async () => {
  const sent = [];
  let failFork!: (error: Error) => void;
  let forkedId = "";
  mock.method(t3, "dispatch", async (command) => {
    sent.push(command);
    if (command.type === "thread.fork") {
      forkedId = command.targetThreadId;
      useApp.setState((s) => ({ threads: { ...s.threads, [forkedId]: side({ id: forkedId }) } }));
      await new Promise<void>((_resolve, reject) => { failFork = reject; });
    }
    return { sequence: 1 };
  });
  useApp.setState((s) => ({
    selected: "roka",
    threads: { ...s.threads, sibling: side({ id: "sibling" }) },
  }));
  const pending = startSideChat({ slug: "roka", mainThreadId: "main" }, "main");
  await new Promise((resolve) => setImmediate(resolve));
  // User opens the arrived fork and switches to a sibling on the active parent before the fork RPC rejects.
  openSideChat("main", forkedId);
  openSideChat("main", "sibling");
  failFork(new Error("RPC timed out after arrival"));
  assert.equal(await pending, false);
  assert.deepEqual(sent.filter((command) => command.type === "thread.delete"), [], "never deletes in catch when user is using the active parent sheet");
});

test("T3's project-only snapshot never replaces the thread roster", () => {
  const roots = ["/repo"];
  assert.equal(isProjectEnrichment({ resolvedRepositoryIdentityRoots: roots, snapshot: { threads: [], archivedThreads: [] } }), true);
  assert.equal(isProjectEnrichment({ snapshot: { threads: [], archivedThreads: [] } }), false);
  assert.equal(isProjectEnrichment({ resolvedRepositoryIdentityRoots: roots, snapshot: { threads: [{}], archivedThreads: [] } }), false);
  assert.equal(isProjectEnrichment({ resolvedRepositoryIdentityRoots: roots, snapshot: { threads: [], archivedThreads: [{}] } }), false);
});

test("the backup model is T3's own setting", async () => {
  const call = mock.method(t3, "call", async (_tag, { patch }) => patch);
  const selection = { instanceId: "codex", model: "gpt" };
  await saveFallbackModel(selection);
  assert.equal(call.mock.calls[0].arguments[0], "server.updateSettings");
  assert.deepEqual(useApp.getState().fallbackModel, selection);
  await saveFallbackModel(null);
  assert.equal(useApp.getState().fallbackModel, null);
});

test("dividers show only what changed, above the first message that used it", () => {
  const selection = (model, effort?) => ({ instanceId: "claude", model, options: effort ? [{ id: "effort", value: effort }] : undefined });
  const run = (ordinal, modelSelection, status = "completed") => ({ id: `r${ordinal}`, ordinal, status, userMessageId: `m${ordinal}`, modelSelection });
  const name = ({ model }) => model.toUpperCase();
  const switches = modelSwitches([
    run(3, selection("opus", "high")),
    run(1, selection("opus", "low")),
    run(2, selection("opus", "low")),
    run(4, selection("sonnet", "high")),
    run(5, selection("haiku", "medium")),
    run(6, selection("haiku")),
    run(7, selection("opus", "xhigh"), "queued"),
  ], name);
  assert.deepEqual([...switches], [["m3", "Low → High"], ["m4", "OPUS → SONNET"], ["m5", "SONNET High → HAIKU Medium"]]);
});

test("queued messages say who sent them, and yours stay plain", () => {
  const names = { routine: (id) => ({ t1: "Morning triage" })[id], thread: (id) => ({ b1: "Roka" })[id] };
  const message = (patch) => ({ id: "m", text: "hello", attachments: [], ...patch });
  assert.equal(queuedSender(message({ createdBy: "user" }), names), null);
  assert.equal(queuedSender(null, names), null);
  assert.deepEqual(queuedSender(message({ scheduledTaskId: "t1", createdBy: "agent", creationSource: "server" }), names), { kind: "routine", label: "Morning triage", text: "hello" });
  assert.equal(queuedSender(message({ scheduledTaskId: "gone" }), names).label, "Routine");
  assert.deepEqual(queuedSender(message({ senderThreadId: "b1", text: "From Roka: done" }), names), { kind: "agent", label: "Roka", text: "done" });
  assert.deepEqual(queuedSender(message({ senderThreadId: "x", text: "From Ada: done" }), names), { kind: "agent", label: "Ada", text: "done" });
  assert.equal(queuedSender(message({ senderThreadId: "x" }), names).label, "Another thread");
  assert.deepEqual(queuedSender(message({ createdBy: "agent", creationSource: "server" }), names), { kind: "server", label: "T3 Code", text: "hello" });
  // #555: a message this thread queued to itself names this chat, not the Bot that owns it nor "Another thread".
  assert.deepEqual(queuedSender(message({ senderThreadId: "b1", text: "From Roka: keep going" }), names, "b1"), { kind: "agent", label: "This chat", text: "keep going" });
  assert.deepEqual(queuedSender(message({ senderThreadId: "b1", text: "From Roka: done" }), names, "other"), { kind: "agent", label: "Roka", text: "done" });
});
