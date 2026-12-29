import assert from "node:assert/strict";
import { test } from "node:test";
import { deliverBrief, launchMain, MAIN_GONE_AFTER_MS, owesBrief, seedInstructions } from "./provisioner.mts";
import type { Bot } from "./main-bot.mts";

const TEST_MODEL = { instanceId: "fixture", model: "fixture-model" };
const DEFAULT_PROVIDERS = [{ instanceId: "fixture", enabled: true, status: "ready", models: [{ slug: "fixture-model", isDefault: true }] }];

const bot = (extra: Partial<Bot> = {}) => ({
  slug: "helper",
  workspaceRoot: "/tmp/helper",
  name: "Helper",
  label: "",
  shape: "sphere",
  color: "teal",
  environmentId: "local",
  dataDir: "/tmp/helper",
  instructions: "## What this Bot does\n- Review code.\n",
  ...extra,
}) as Bot;

const recorder = () => {
  const saves: { slug: string; patch: unknown }[] = [];
  const logs: string[] = [];
  const errors: string[] = [];
  return {
    saves, logs, errors,
    saveBot: async (slug: string, patch: unknown) => { saves.push({ slug, patch }); },
    log: (message: string) => logs.push(message),
    error: (message: string) => errors.push(message),
  };
};

test("a valid seed is written before the field is cleared", async () => {
  const rec = recorder();
  let written = "";
  const ok = await seedInstructions(bot(), {
    writeInstructions: async (_bot, text) => { written = text; },
    saveBot: rec.saveBot, log: rec.log, error: rec.error,
  });
  assert.equal(ok, "written");
  assert.equal(written, "## What this Bot does\n- Review code.\n");
  assert.deepEqual(rec.saves, [{ slug: "helper", patch: { instructions: null } }]);
  assert.match(rec.logs[0] ?? "", /wrote instructions/u);
  assert.deepEqual(rec.errors, []);
});

test("a permanent 400 drops the seed and does not throw", async () => {
  const rec = recorder();
  const ok = await seedInstructions(bot(), {
    writeInstructions: async () => { throw Object.assign(new Error("too long"), { status: 400 }); },
    saveBot: rec.saveBot, log: rec.log, error: rec.error,
  });
  assert.equal(ok, "dropped");
  assert.deepEqual(rec.saves, [{ slug: "helper", patch: { instructions: null } }]);
  assert.match(rec.errors.join(" "), /could not write/u);
  assert.match(rec.errors.join(" "), /dropped an invalid seed|dropped an invalid instruction seed/u);
});

test("a transient write failure keeps the seed for the next tick", async () => {
  const rec = recorder();
  const ok = await seedInstructions(bot(), {
    writeInstructions: async () => { throw new Error("disk busy"); },
    saveBot: rec.saveBot, log: rec.log, error: rec.error,
  });
  assert.equal(ok, "retry", "the caller holds the Bot back so its first session doesn't miss them");
  assert.deepEqual(rec.saves, []);
  assert.match(rec.errors.join(" "), /disk busy/u);
  assert.doesNotMatch(rec.errors.join(" "), /dropped/u);
});

test("interrupted saves replay the same launch and brief command", async () => {
  let current = bot({ projectId: "project-1", brief: "Review this project" });
  let failMainSave = true;
  let failBriefSave = true;
  const receipts = new Set<string>();
  const effects: { tag: string; payload: any }[] = [];
  const attempts: { tag: string; payload: any }[] = [];
  const client = {
    call: async (tag: string, payload: any) => {
      attempts.push({ tag, payload });
      if (!receipts.has(payload.commandId)) {
        receipts.add(payload.commandId);
        effects.push({ tag, payload });
      }
    },
    dispatch(command: object) { return this.call("orchestration.dispatchCommand", command); },
  } as any;
  const saveBot = async (_slug: string, patch: any) => {
    if (patch.mainThreadId && failMainSave) { failMainSave = false; throw new Error("interrupted main save"); }
    if (patch.brief === null && failBriefSave) { failBriefSave = false; throw new Error("interrupted brief save"); }
    current = { ...current, ...patch };
  };

  await assert.rejects(launchMain(client, current, {}, TEST_MODEL, saveBot), /interrupted main save/u);
  const reservedThread = (current.provisioningMain as { threadId: string }).threadId;
  await assert.rejects(launchMain(client, current, {}, TEST_MODEL, saveBot), /interrupted brief save/u);
  assert.equal(current.mainThreadId, reservedThread);
  await deliverBrief(client, current, saveBot);

  assert.equal(attempts.filter(({ tag }) => tag === "orchestration.launchThread").length, 2);
  assert.equal(effects.filter(({ tag }) => tag === "orchestration.launchThread").length, 1);
  assert.equal(attempts.filter(({ payload }) => payload.type === "message.dispatch").length, 2);
  assert.equal(effects.filter(({ payload }) => payload.type === "message.dispatch").length, 1);
  assert.equal(attempts[0].payload.commandId, attempts[1].payload.commandId);
  const briefAttempts = attempts.filter(({ payload }) => payload.type === "message.dispatch");
  assert.equal(briefAttempts[0].payload.commandId, briefAttempts[1].payload.commandId);
  assert.equal(current.brief, null);
  assert.equal(current.provisioningBrief, null);
});

test("only a replayed refusal or thread conflict drops the saved command id", async () => {
  let current = bot({ projectId: "project-1" });
  const ids: { tag: string; commandId: string; threadId: string }[] = [];
  const failures: unknown[] = [];
  const client = {
    call: async (tag: string, payload: any) => {
      if (tag === "orchestration.getThreadProjection") return {};
      ids.push({ tag, commandId: payload.commandId, threadId: payload.threadId });
      if (failures.length) throw failures.shift();
    },
    dispatch(command: object) { return this.call("orchestration.dispatchCommand", command); },
  } as any;
  const saveBot = async (_slug: string, patch: any) => { current = { ...current, ...patch }; };
  // The real wire shape: T3 wraps the failure, and Schema.Defect keeps each inner error's class `name`.
  const t3Error = (name: string) => Object.assign(new Error(name), {
    cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2ThreadLaunchError", cause: { name: "ThreadLaunchError", cause: { name } } } }],
  });

  // A dropped connection (no cause) and a T3 error that can follow a commit both keep the id.
  for (const error of [new Error("socket closed"), t3Error("OrchestratorDispatchError")]) {
    failures.push(error);
    await assert.rejects(launchMain(client, current, {}, TEST_MODEL, saveBot));
    assert.ok(current.provisioningMain);
  }
  assert.equal(new Set(ids.map(({ commandId }) => commandId)).size, 1);

  // A replayed refusal drops it, so the next attempt is a fresh command.
  failures.push(t3Error("OrchestratorCommandPreviouslyRejectedError"));
  await assert.rejects(launchMain(client, current, {}, TEST_MODEL, saveBot));
  assert.equal(current.provisioningMain, null);
  await launchMain(client, current, {}, TEST_MODEL, saveBot);
  assert.equal(new Set(ids.map(({ commandId }) => commandId)).size, 2);

  // Same for a brief, and one saved for thread A is not reused on thread B.
  current = bot({ projectId: "project-1", mainThreadId: "A", brief: "Hi" });
  ids.length = 0;
  failures.push(t3Error("OrchestratorCommandIdConflictError"));
  await assert.rejects(deliverBrief(client, current, saveBot));
  const retry = current.provisioningBrief as { commandId: string };
  assert.notEqual(retry.commandId, ids.at(-1)!.commandId, "a refused brief stays owed under a fresh id");
  assert.equal(owesBrief(current), true);
  current = bot({ projectId: "project-1", mainThreadId: "A", brief: "Hi", provisioningBrief: { threadId: "A", text: "Hi", commandId: "old" } });
  await deliverBrief(client, { ...current, mainThreadId: "B" }, saveBot);
  assert.equal(ids.at(-1)!.threadId, "B");
  assert.notEqual(ids.at(-1)!.commandId, "old");
});

test("a Bot that already has a thread owes only a pending or reserved brief", () => {
  assert.equal(owesBrief(bot({ mainThreadId: "t", brief: "old first task" })), false, "a leftover brief from before reservations is not resent");
  assert.equal(owesBrief(bot({ mainThreadId: "t", pendingBrief: "next" })), true);
  assert.equal(owesBrief(bot({ mainThreadId: "t", brief: "first", provisioningBrief: { threadId: "t", text: "first", commandId: "c" } })), true);
  assert.equal(owesBrief(bot({ mainThreadId: "t", brief: "first", provisioningBrief: "garbage" })), false);
});

test("the brief is reserved in the same save that records the main thread", async () => {
  let current = bot({ projectId: "project-1", brief: "First task" });
  // The launch is answered; the brief's dispatch is not.
  const client = { call: async () => {}, dispatch: async () => { throw new Error("socket closed"); } } as any;
  const saves: any[] = [];
  const saveBot = async (_slug: string, patch: any) => { saves.push(patch); current = { ...current, ...patch }; };
  await assert.rejects(launchMain(client, current, {}, TEST_MODEL, saveBot), /socket closed/u);
  const recorded = saves.find((patch) => patch.mainThreadId);
  assert.deepEqual(recorded.provisioningBrief, { threadId: recorded.mainThreadId, text: "First task", commandId: recorded.provisioningBrief.commandId });
  assert.equal(owesBrief(current), true, "a brief whose dispatch never answered is still owed");
});

test("a reservation with the wrong shape is replaced", async () => {
  let current = bot({ projectId: "project-1", provisioningMain: { projectId: "project-1", threadId: 7, commandId: "old" } });
  const calls: any[] = [];
  const client = { call: async (_tag: string, payload: any) => { calls.push(payload); } } as any;
  const saveBot = async (_slug: string, patch: any) => { current = { ...current, ...patch }; };
  await launchMain(client, current, {}, TEST_MODEL, saveBot);
  assert.notEqual(calls[0].commandId, "old");
  assert.equal(current.mainThreadId, calls[0].threadId);
});

// The wire shapes T3 sends (checked against the bundled T3 server): a replayed launch whose thread is gone fails in
// ThreadLaunchService with a bare message, and orchestration.getThreadProjection wraps ProjectionStoreThreadNotFoundError
// (its answer for a deleted thread and for one never created) in two Schema.Defect layers that keep each class name.
const launchGone = () => Object.assign(new Error("Project identity changed."), {
  cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2ThreadLaunchError", cause: { name: "ThreadLaunchError", message: "Project identity changed." } } }],
});
const projectionNotFound = (threadId: string) => Object.assign(new Error("not found"), {
  cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2GetThreadProjectionError", threadId, message: `Failed to load orchestration V2 thread ${threadId}`,
    cause: { name: "OrchestratorProjectionError", message: "Failed to load", cause: { name: "ProjectionStoreThreadNotFoundError", message: "An error has occurred" } } } }],
});

/** A fake T3 that keeps launch receipts and lets a test delete a thread, as T3 does. */
const fakeT3 = () => {
  const receipts = new Map<string, string>();
  const live = new Set<string>();
  const deleted = new Set<string>();
  const launches: { commandId: string; threadId: string }[] = [];
  const client = {
    call: async (tag: string, payload: any) => {
      if (tag === "orchestration.getThreadProjection") {
        if (!live.has(payload.threadId)) throw projectionNotFound(payload.threadId);
        return { thread: { id: payload.threadId } };
      }
      launches.push({ commandId: payload.commandId, threadId: payload.threadId });
      if (!receipts.has(payload.commandId)) { receipts.set(payload.commandId, payload.threadId); live.add(payload.threadId); return; }
      // A replay: T3 reads the committed thread back, and a deleted one is not there.
      if (deleted.has(payload.threadId)) throw launchGone();
    },
    dispatch: async () => {},
  } as any;
  return { client, live, deleted, launches, remove: (threadId: string) => { live.delete(threadId); deleted.add(threadId); } };
};

test("a main thread deleted after T3 accepted its launch and the local save failed is relaunched", async () => {
  const t3 = fakeT3();
  let current = bot({ projectId: "project-1", brief: "First task" });
  let failMainSave = true;
  const saveBot = async (_slug: string, patch: any) => {
    if (patch.mainThreadId && failMainSave) { failMainSave = false; throw new Error("disk busy"); }
    current = { ...current, ...patch };
  };
  // T3 accepts the launch; the local save that records it fails.
  await assert.rejects(launchMain(t3.client, current, {}, TEST_MODEL, saveBot, () => 0), /disk busy/u);
  const first = current.provisioningMain as { threadId: string; commandId: string };
  assert.ok(first && !current.mainThreadId);
  // Someone deletes that thread in T3 before the next tick; every replay now fails.
  t3.remove(first.threadId);
  await assert.rejects(launchMain(t3.client, current, {}, TEST_MODEL, saveBot, () => 5_000), /Project identity changed/u);
  assert.equal((current.provisioningMain as any).commandId, first.commandId, "one answer is not enough: a launch still running looks the same");
  assert.equal((current.provisioningMain as any).goneSince, 5_000);
  await assert.rejects(launchMain(t3.client, current, {}, TEST_MODEL, saveBot, () => 5_000 + MAIN_GONE_AFTER_MS - 1));
  assert.equal((current.provisioningMain as any).commandId, first.commandId);
  // Still gone a minute later: the IDs are dropped, and the next tick launches a new main thread.
  await assert.rejects(launchMain(t3.client, current, {}, TEST_MODEL, saveBot, () => 5_000 + MAIN_GONE_AFTER_MS));
  assert.equal(current.provisioningMain, null);
  await launchMain(t3.client, current, {}, TEST_MODEL, saveBot, () => 5_000 + MAIN_GONE_AFTER_MS + 5_000);
  assert.ok(current.mainThreadId && current.mainThreadId !== first.threadId);
  assert.deepEqual([...t3.live], [current.mainThreadId], "exactly one live main thread");
  assert.equal(current.brief, null, "the brief went to the new thread");
});

test("a failed launch whose thread T3 can read keeps its IDs however long it fails", async () => {
  const t3 = fakeT3();
  let current = bot({ projectId: "project-1" });
  const saveBot = async (_slug: string, patch: any) => {
    if (patch.mainThreadId) throw new Error("disk busy");
    current = { ...current, ...patch };
  };
  await assert.rejects(launchMain(t3.client, current, {}, TEST_MODEL, saveBot, () => 0));
  const first = current.provisioningMain as { commandId: string };
  // A launch that committed but failed to read back: the thread is live, so a new launch would be a second main thread.
  const failing = { ...t3.client, call: async (tag: string, payload: any) => tag === "orchestration.launchThread" ? Promise.reject(launchGone()) : t3.client.call(tag, payload) };
  for (const now of [5_000, 5_000 + MAIN_GONE_AFTER_MS, 10 * MAIN_GONE_AFTER_MS]) {
    await assert.rejects(launchMain(failing, current, {}, TEST_MODEL, saveBot, () => now));
    assert.deepEqual(current.provisioningMain, first);
  }
});

test("a thread check that times out after a failed launch ends the tick and keeps the launch's IDs (#164)", async () => {
  const { T3TimeoutError } = await import("./t3rpc.mts");
  const t3 = fakeT3();
  let current = bot({ projectId: "project-1" });
  const saveBot = async (_slug: string, patch: any) => { current = { ...current, ...patch }; };
  const stalled = { ...t3.client, call: async (tag: string) => Promise.reject(tag === "orchestration.launchThread" ? new Error("socket closed") : new T3TimeoutError("no answer")) };
  await assert.rejects(launchMain(stalled, current, {}, TEST_MODEL, saveBot), { name: "T3TimeoutError" });
  assert.ok(current.provisioningMain, "the IDs stay reserved for the replay");
});

test("a thread that shows up after T3 first missed it keeps its IDs", async () => {
  let current = bot({ projectId: "project-1", provisioningMain: { projectId: "project-1", threadId: "T", commandId: "C" } });
  const saveBot = async (_slug: string, patch: any) => { current = { ...current, ...patch }; };
  // The launch is still running in T3, so its thread is not there yet, and a reading error proves nothing.
  const failing = (read: () => Promise<unknown>) => ({ call: async (tag: string) => tag === "orchestration.launchThread" ? Promise.reject(new Error("socket closed")) : read() }) as any;
  await assert.rejects(launchMain(failing(() => Promise.reject(projectionNotFound("T"))), current, {}, TEST_MODEL, saveBot, () => 0));
  assert.equal((current.provisioningMain as any).goneSince, 0);
  await assert.rejects(launchMain(failing(() => Promise.reject(new Error("socket closed"))), current, {}, TEST_MODEL, saveBot, () => MAIN_GONE_AFTER_MS));
  assert.equal((current.provisioningMain as any).commandId, "C", "an unreadable answer is not \"gone\"");
  await assert.rejects(launchMain(failing(() => Promise.resolve({})), current, {}, TEST_MODEL, saveBot, () => 2 * MAIN_GONE_AFTER_MS));
  assert.deepEqual(current.provisioningMain, { projectId: "project-1", threadId: "T", commandId: "C" });
});

test("the grace minute starts when T3 says the thread is gone, and a name in a message is not that answer", async () => {
  let current = bot({ projectId: "project-1", provisioningMain: { projectId: "project-1", threadId: "T", commandId: "C" } });
  const saveBot = async (_slug: string, patch: any) => { current = { ...current, ...patch }; };
  let time = 0;
  // The launch takes a while to fail; the clock is read after the projection answers, not when the launch started.
  const client = (read: () => Promise<unknown>) => ({ call: async (tag: string) => {
    if (tag === "orchestration.launchThread") { time += MAIN_GONE_AFTER_MS; throw launchGone(); }
    return read();
  } }) as any;
  const mentioned = Object.assign(new Error("x"), { cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2GetThreadProjectionError", message: "ProjectionStoreThreadNotFoundError" } }] });
  await assert.rejects(launchMain(client(() => Promise.reject(mentioned)), current, {}, TEST_MODEL, saveBot, () => time));
  assert.equal((current.provisioningMain as any).goneSince, undefined, "only an error class name counts");
  await assert.rejects(launchMain(client(() => Promise.reject(projectionNotFound("T"))), current, {}, TEST_MODEL, saveBot, () => time));
  assert.equal((current.provisioningMain as any).goneSince, 2 * MAIN_GONE_AFTER_MS);
});

// A stub T3: answers the HTTP routes and pings, and answers each RPC unless `hang` says to leave it unanswered.
async function stubT3(hang: (tag: string, payload: any) => boolean, options: { projects?: Array<{ id: string; workspaceRoot: string; title?: string; defaultModelSelection?: unknown }>; providers?: unknown[]; config?: unknown } = {}) {
  const { createServer } = await import("node:http");
  const { WebSocketServer } = await import("ws");
  const requests: { tag: string; payload: any }[] = [];
  const projects = [...(options.projects ?? [])] as Array<{ id: string; workspaceRoot: string; title?: string; defaultModelSelection?: unknown }>;
  let connections = 0;
  const http = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/websocket-ticket/rpc") res.end(JSON.stringify({ ticket: "t" }));
    else if (req.url === "/api/projects") res.end(JSON.stringify({ projects }));
    else { res.statusCode = 404; res.end("{}"); }
  });
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", (ws) => {
    connections++;
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
      if (msg._tag !== "Request") return;
      requests.push({ tag: msg.tag, payload: msg.payload });
      if (msg.payload?.type === "project.create") projects.push({ id: msg.payload.projectId, workspaceRoot: msg.payload.workspaceRoot, title: msg.payload.title, defaultModelSelection: msg.payload.defaultModelSelection });
      if (msg.tag === "server.getConfig") {
        const value = options.config !== undefined ? options.config : { providers: options.providers ?? DEFAULT_PROVIDERS };
        ws.send(JSON.stringify({ _tag: "Exit", requestId: msg.id, exit: { _tag: "Success", value } }));
        return;
      }
      if (!hang(msg.tag, msg.payload)) ws.send(JSON.stringify({ _tag: "Exit", requestId: msg.id, exit: { _tag: "Success", value: {} } }));
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`, requests, connections: () => connections,
    close: async () => { for (const ws of wss.clients) ws.terminate(); wss.close(); http.closeAllConnections(); await new Promise((resolve) => http.close(resolve)); },
  };
}

test("a T3 call that never answers times out, and the next tick reconnects and replays the same launch (#164)", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { startProvisioner } = await import("./provisioner.mts");
  const root = await mkdtemp(`${tmpdir()}/threebot-provisioner-`);
  // T3 takes the first launch but never answers it, like a T3 that stalls while its socket stays healthy.
  let launches = 0;
  const t3 = await stubT3((tag) => tag === "orchestration.launchThread" && ++launches === 1);
  let current = bot({ workspaceRoot: root, instructions: undefined });
  const provisioner = startProvisioner({
    t3Url: t3.url, token: "x", intervalMs: 60_000, callTimeoutMs: 300,
    listBots: async () => [current],
    saveBot: async (_slug, patch) => { current = { ...current, ...patch } as Bot; },
    getSettings: async () => ({}),
  });
  t.after(async () => { provisioner.stop(); await t3.close(); await rm(root, { recursive: true, force: true }); });

  // runNow waits out the first tick (which T3 never answers) and then runs one more.
  const bounded = (p: Promise<void>) => Promise.race([p.then(() => "done"), new Promise((resolve) => setTimeout(resolve, 3000, "hung").unref())]);
  assert.equal(await bounded(provisioner.runNow()), "done", "runNow must not wait on a call T3 never answers");
  assert.ok(t3.connections() >= 2, "the next tick opens a new connection");
  const sent = t3.requests.filter((r) => r.tag === "orchestration.launchThread").map((r) => `${r.payload.threadId}/${r.payload.commandId}`);
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1], "the retry replays the same thread and command IDs, so T3 cannot make a second main thread");
  assert.ok(!t3.requests.some((r) => r.tag === "orchestration.getThreadProjection"), "a timeout does not ask about the thread on a socket that stopped answering");
  assert.equal(current.mainThreadId, t3.requests.find((r) => r.tag === "orchestration.launchThread")!.payload.threadId);
});

test("provisioner skips Bots active on another machine so synced Bots are never clobbered", async (t) => {
  const { startProvisioner } = await import("./provisioner.mts");
  const t3 = await stubT3(() => false);
  const remoteBot = bot({
    slug: "nas-ops",
    projectId: "proj-on-nas",
    mainThreadId: "thread-on-nas",
    environmentId: "env-nas",
    activeEnvironmentId: "env-nas",
    instructions: undefined,
  });
  let saves = 0;
  const provisioner = startProvisioner({
    t3Url: t3.url, token: "x", intervalMs: 60_000,
    localEnvironmentId: async () => "env-m5",
    listBots: async () => [remoteBot],
    saveBot: async () => { saves++; },
    getSettings: async () => ({}),
  });
  t.after(async () => { provisioner.stop(); await t3.close(); });
  await provisioner.runNow();
  assert.equal(saves, 0, "must not overwrite projectId or mainThreadId of a Bot active on another machine");
  assert.equal(t3.requests.length, 0, "must not create a local project or launch a local thread for a remote Bot");
});

test("a T3 restart is logged once, backs the ticks off, and recovers with one line, without wedging", async (t) => {
  const { startProvisioner } = await import("./provisioner.mts");
  let clock = 1_800_000_000_000;
  let down = true;
  let connects = 0, closes = 0, projectsAsked = 0;
  const logs: string[] = [];
  const refused = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3773"), { code: "ECONNREFUSED" }) });
  const fake = () => ({
    ws: { addEventListener() {} },
    async connect() { connects++; if (down) throw refused(); },
    async http(path: string) {
      if (path !== "/api/projects") throw new Error(`unexpected ${path}`);
      projectsAsked++;
      if (down) throw Object.assign(new Error("HTTP 503 /api/projects"), { body: "starting" });
      return { projects: [] };
    },
    async call() { return {}; },
    close() { closes++; },
  });
  const provisioner = startProvisioner({
    t3Url: "http://127.0.0.1:1", token: "x", intervalMs: 5_000, maxBackoffMs: 30_000,
    listBots: async () => [], saveBot: async () => {}, getSettings: async () => ({}),
    createClient: fake as any, log: (line) => logs.push(line), now: () => clock,
  });
  t.after(() => provisioner.stop());
  // The start tick and a forced one (runNow ignores the backoff).
  await provisioner.runNow();
  assert.equal(connects, 2);
  assert.equal(closes, 2, "a socket that failed to open is closed at once");
  // 55 s of 1 s timer ticks while T3 is down: backed off (20, 30 s after two failures), and one log line a minute.
  for (let i = 0; i < 55; i++) { clock += 1_000; await provisioner.poll(); }
  assert.ok(connects <= 4, `ticks back off while T3 is down, got ${connects} connects`);
  assert.equal(logs.filter((line) => line.includes("unreachable")).length, 1, logs.join("\n"));
  assert.match(logs[0]!, /\[provisioner\] T3 unreachable: fetch failed/);
  // T3 is back: within the backoff the next tick reconnects, says so once, and carries on.
  down = false;
  for (let i = 0; i < 31 && projectsAsked === 0; i++) { clock += 1_000; await provisioner.poll(); }
  assert.equal(projectsAsked, 1);
  assert.match(logs.at(-1)!, /\[provisioner\] T3 reachable again after \d+ failed ticks/);
  // Back to normal cadence: the next tick runs without any backoff.
  clock += 5_000;
  await provisioner.poll();
  assert.equal(projectsAsked, 2);
});

test("provisioner isolates a Bot whose explicit model is not ready instead of substituting another provider", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { startProvisioner } = await import("./provisioner.mts");
  const root = await mkdtemp(join(tmpdir(), "threebot-provisioner-"));
  let bad = bot({ slug: "bad", workspaceRoot: join(root, "bad"), instructions: undefined, adopted: true, model: { instanceId: "claude", model: "claude-opus-5-5" } });
  let good = bot({ slug: "good", workspaceRoot: join(root, "good"), instructions: undefined, adopted: true });
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  t.after(() => { console.error = originalError; });
  const t3 = await stubT3(() => false, { providers: DEFAULT_PROVIDERS });
  const provisioner = startProvisioner({
    t3Url: t3.url, token: "x", intervalMs: 60_000,
    listBots: async () => [bad, good],
    saveBot: async (slug, patch) => {
      if (slug === "bad") bad = { ...bad, ...patch } as Bot;
      else good = { ...good, ...patch } as Bot;
    },
    getSettings: async () => ({}),
  });
  t.after(async () => { provisioner.stop(); await t3.close(); await rm(root, { recursive: true, force: true }); });
  await provisioner.runNow();
  assert.match(errors.join("\n"), /claude-opus-5-5 isn't available on this machine/);
  assert.equal(t3.requests.some((r) => r.tag === "projects.mutate" && r.payload?.workspaceRoot === bad.workspaceRoot), false, "the unready Bot never gets a project");
  assert.equal(bad.mainThreadId, undefined);
  const launches = t3.requests.filter((r) => r.tag === "orchestration.launchThread");
  assert.equal(launches.length, 1, "the healthy Bot still provisions in the same tick");
  assert.equal(launches[0].payload.workspaceRoot, undefined);
  assert.deepEqual(launches[0].payload.modelSelection, TEST_MODEL);
  assert.ok(good.mainThreadId, "the healthy Bot launched");
  assert.doesNotMatch(JSON.stringify(launches), /claude-opus-5-5/);
});

test("provisioner launches an existing project with its ready default model", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { startProvisioner } = await import("./provisioner.mts");
  const root = await mkdtemp(join(tmpdir(), "threebot-provisioner-"));
  const projectDefault = { instanceId: "fixture", model: "gpt-other" };
  const providers = [{ instanceId: "fixture", enabled: true, status: "ready", models: [{ slug: "fixture-model", isDefault: true }, { slug: "gpt-other" }] }];
  let current = bot({ workspaceRoot: root, instructions: undefined, adopted: true, projectId: "proj-1", mainThreadId: null });
  const t3 = await stubT3(() => false, {
    projects: [{ id: "proj-1", workspaceRoot: root, title: "Helper", defaultModelSelection: projectDefault }],
    providers,
  });
  const provisioner = startProvisioner({
    t3Url: t3.url, token: "x", intervalMs: 60_000,
    listBots: async () => [current],
    saveBot: async (_slug, patch) => { current = { ...current, ...patch } as Bot; },
    getSettings: async () => ({ defaultModel: { instanceId: "fixture", model: "fixture-model" } }),
  });
  t.after(async () => { provisioner.stop(); await t3.close(); await rm(root, { recursive: true, force: true }); });
  await provisioner.runNow();
  const launch = t3.requests.find((r) => r.tag === "orchestration.launchThread");
  assert.deepEqual(launch?.payload.modelSelection, projectDefault);
  assert.equal(t3.requests.some((r) => r.tag === "projects.mutate" && r.payload?.type === "project.create"), false);
  assert.ok(current.mainThreadId);
});

test("provisioner validates an existing projects default when creating the Bot record for it", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { startProvisioner } = await import("./provisioner.mts");
  const root = await mkdtemp(join(tmpdir(), "threebot-provisioner-"));
  const projectDefault = { instanceId: "fixture", model: "gpt-other" };
  const providers = [{ instanceId: "fixture", enabled: true, status: "ready", models: [{ slug: "fixture-model", isDefault: true }, { slug: "gpt-other" }] }];
  let current = bot({ workspaceRoot: root, instructions: undefined, adopted: true, projectId: null, mainThreadId: null });
  const t3 = await stubT3(() => false, {
    projects: [{ id: "proj-existing", workspaceRoot: root, title: "Helper", defaultModelSelection: projectDefault }],
    providers,
  });
  const provisioner = startProvisioner({
    t3Url: t3.url, token: "x", intervalMs: 60_000,
    listBots: async () => [current],
    saveBot: async (_slug, patch) => { current = { ...current, ...patch } as Bot; },
    getSettings: async () => ({}),
  });
  t.after(async () => { provisioner.stop(); await t3.close(); await rm(root, { recursive: true, force: true }); });
  await provisioner.runNow();
  const launch = t3.requests.find((r) => r.tag === "orchestration.launchThread");
  assert.equal(launch?.payload.projectId, "proj-existing");
  assert.deepEqual(launch?.payload.modelSelection, projectDefault, "existing project default wins over pickReadyModel");
  assert.equal(t3.requests.some((r) => r.tag === "projects.mutate" && r.payload?.type === "project.create"), false);
});

test("provisioner refuses to launch a Bot when no local model is ready and never uses a hardcoded model", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { startProvisioner } = await import("./provisioner.mts");
  const root = await mkdtemp(join(tmpdir(), "threebot-provisioner-"));
  let current = bot({ workspaceRoot: root, instructions: undefined, adopted: true });
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  t.after(() => { console.error = originalError; });
  const t3 = await stubT3(() => false, { providers: [] });
  const provisioner = startProvisioner({
    t3Url: t3.url, token: "x", intervalMs: 60_000,
    listBots: async () => [current],
    saveBot: async (_slug, patch) => { current = { ...current, ...patch } as Bot; },
    getSettings: async () => ({}),
  });
  t.after(async () => { provisioner.stop(); await t3.close(); await rm(root, { recursive: true, force: true }); });
  await provisioner.runNow();
  assert.match(errors.join("\n"), /No ready model is available on this machine/);
  assert.equal(t3.requests.some((r) => r.tag === "orchestration.launchThread"), false);
  assert.equal(t3.requests.some((r) => r.tag === "projects.mutate" && r.payload?.type === "project.create"), false);
  assert.doesNotMatch(JSON.stringify(t3.requests), /claude-opus-5-5/);
});

test("provisioner keeps an explicit model on an old T3 that does not report providers", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { startProvisioner } = await import("./provisioner.mts");
  const root = await mkdtemp(join(tmpdir(), "threebot-provisioner-"));
  const explicit = { instanceId: "legacy", model: "legacy-model" };
  let current = bot({ workspaceRoot: root, instructions: undefined, adopted: true, model: explicit });
  const t3 = await stubT3(() => false, { config: {} });
  const provisioner = startProvisioner({
    t3Url: t3.url, token: "x", intervalMs: 60_000,
    listBots: async () => [current],
    saveBot: async (_slug, patch) => { current = { ...current, ...patch } as Bot; },
    getSettings: async () => ({}),
  });
  t.after(async () => { provisioner.stop(); await t3.close(); await rm(root, { recursive: true, force: true }); });
  await provisioner.runNow();
  const launch = t3.requests.find((r) => r.tag === "orchestration.launchThread");
  assert.deepEqual(launch?.payload.modelSelection, explicit);
});


test("launchMain does not fall back to settings.defaultModel when the caller passes no validated model", async () => {
  const calls: Array<{ tag: string; payload: any }> = [];
  const client = {
    call: async (tag: string, payload: any) => { calls.push({ tag, payload }); },
    dispatch: async () => {},
  } as any;
  let current = bot({ projectId: "project-1" });
  const saves: any[] = [];
  const saveBot = async (_slug: string, patch: any) => { saves.push(patch); current = { ...current, ...patch }; };
  await assert.rejects(
    launchMain(client, current, { defaultModel: TEST_MODEL }, undefined, saveBot),
    (error: any) => error.status === 409 && error.code === "NO_READY_MODEL_ON_TARGET",
  );
  assert.equal(calls.length, 0);
  assert.deepEqual(saves, []);
});


test("provisioner throttles repeated model resolution errors per Bot and code", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { startProvisioner } = await import("./provisioner.mts");
  const root = await mkdtemp(join(tmpdir(), "threebot-provisioner-"));
  let current = bot({ workspaceRoot: root, instructions: undefined, adopted: true });
  let clock = 1_800_000_000_000;
  const logs: string[] = [];
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  t.after(() => { console.error = originalError; });
  const t3 = await stubT3(() => false, { providers: [] });
  const provisioner = startProvisioner({
    t3Url: t3.url, token: "x", intervalMs: 60_000,
    listBots: async () => [current],
    saveBot: async (_slug, patch) => { current = { ...current, ...patch } as Bot; },
    getSettings: async () => ({}),
    log: (line) => logs.push(line),
    now: () => clock,
  });
  t.after(async () => { provisioner.stop(); await t3.close(); await rm(root, { recursive: true, force: true }); });
  for (let i = 0; i < 4; i++) {
    await provisioner.runNow();
    clock += 5_000;
  }
  const matching = () => logs.filter((line) => /No ready model is available on this machine/.test(line));
  assert.equal(matching().length, 1, `expected one throttled line, got ${JSON.stringify(logs)}`);
  assert.equal(errors.length, 0, "model errors go through the throttled log, not console.error directly");
  clock += 61_000;
  await provisioner.runNow();
  assert.equal(matching().length, 2, "the next window reports the held repeats");
  assert.match(matching()[1], /more since the last report/);
});

test("provisioner re-links an existing project with a main thread and delivers its pending brief without ready providers", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { startProvisioner } = await import("./provisioner.mts");
  const root = await mkdtemp(join(tmpdir(), "threebot-provisioner-"));
  let current = bot({
    workspaceRoot: root, instructions: undefined, adopted: true,
    projectId: null, mainThreadId: "thread-existing", pendingBrief: "First task",
  });
  const logs: string[] = [];
  const t3 = await stubT3(() => false, {
    projects: [{ id: "proj-existing", workspaceRoot: root, title: "Helper" }],
    providers: [],
  });
  const provisioner = startProvisioner({
    t3Url: t3.url, token: "x", intervalMs: 60_000,
    listBots: async () => [current],
    saveBot: async (_slug, patch) => { current = { ...current, ...patch } as Bot; },
    getSettings: async () => ({}),
    log: (line) => logs.push(line),
  });
  t.after(async () => { provisioner.stop(); await t3.close(); await rm(root, { recursive: true, force: true }); });
  await provisioner.runNow();
  assert.equal(current.projectId, "proj-existing", "the existing project is linked back");
  assert.equal(current.pendingBrief, null, "the pending brief was delivered");
  assert.equal(t3.requests.some((r) => r.tag === "server.getConfig"), false, "model resolution is lazy for re-link/brief");
  assert.equal(t3.requests.some((r) => r.tag === "orchestration.launchThread"), false);
  const brief = t3.requests.find((r) => r.payload?.type === "message.dispatch");
  assert.equal(brief?.payload?.threadId, "thread-existing");
  assert.equal(brief?.payload?.text, "First task");
  assert.deepEqual(logs, []);
});

test("launchMain syncs adopted instructions into a newly launched thread's child directory before delivering the brief", async () => {
  const order: string[] = [];
  const childDir = "/tmp/scratch/thread-child";
  let current = bot({ projectId: "project-1", adopted: true, brief: "Start on turn 1" });
  const client = {
    call: async (tag: string, payload: any) => {
      order.push(tag === "orchestration.dispatchCommand" ? `dispatch:${payload.type}` : tag);
      if (tag === "orchestration.launchThread") return {};
      if (tag === "orchestration.getThreadProjection") return { thread: { id: payload.threadId, worktreePath: childDir } };
      return {};
    },
    dispatch(command: object) { return this.call("orchestration.dispatchCommand", command); },
  } as any;
  const synced: Array<{ threadId: string | null | undefined; worktreePath: string | null | undefined }> = [];
  const saveBot = async (_slug: string, patch: any) => { current = { ...current, ...patch }; };

  await launchMain(client, current, {}, TEST_MODEL, saveBot, Date.now, async (syncedBot, worktreePath) => {
    order.push(`sync:${worktreePath}`);
    synced.push({ threadId: syncedBot.mainThreadId, worktreePath });
  });

  assert.equal(synced.length, 1);
  assert.equal(synced[0].threadId, current.mainThreadId);
  assert.equal(synced[0].worktreePath, childDir);
  assert.deepEqual(order, [
    "orchestration.launchThread",
    "orchestration.getThreadProjection",
    `sync:${childDir}`,
    "dispatch:message.dispatch",
  ]);
});

test("launchMain uses worktreePath directly from launchThread response when present without extra projection call", async () => {
  const order: string[] = [];
  const childDir = "/tmp/scratch/direct-child";
  let current = bot({ projectId: "project-1", adopted: true, brief: "Hello" });
  const client = {
    call: async (tag: string, payload: any) => {
      order.push(tag === "orchestration.dispatchCommand" ? `dispatch:${payload.type}` : tag);
      if (tag === "orchestration.launchThread") return { thread: { id: payload.threadId, worktreePath: childDir } };
      return {};
    },
    dispatch(command: object) { return this.call("orchestration.dispatchCommand", command); },
  } as any;
  const saveBot = async (_slug: string, patch: any) => { current = { ...current, ...patch }; };

  await launchMain(client, current, {}, TEST_MODEL, saveBot, Date.now, async (_syncedBot, worktreePath) => {
    order.push(`sync:${worktreePath}`);
  });

  assert.deepEqual(order, [
    "orchestration.launchThread",
    `sync:${childDir}`,
    "dispatch:message.dispatch",
  ]);
});

test("deliverBrief syncs adopted instructions before dispatching when resuming a pending brief on an existing thread", async () => {
  const order: string[] = [];
  const childDir = "/tmp/scratch/existing-child";
  let current = bot({ projectId: "project-1", mainThreadId: "thread-1", adopted: true, pendingBrief: "Follow up" });
  const client = {
    call: async (tag: string, payload: any) => {
      order.push(tag === "orchestration.dispatchCommand" ? `dispatch:${payload.type}` : tag);
      if (tag === "orchestration.getThreadProjection") return { thread: { id: payload.threadId, worktreePath: childDir } };
      return {};
    },
    dispatch(command: object) { return this.call("orchestration.dispatchCommand", command); },
  } as any;
  const saveBot = async (_slug: string, patch: any) => { current = { ...current, ...patch }; };

  await deliverBrief(client, current, saveBot, async (_syncedBot, worktreePath) => {
    order.push(`sync:${worktreePath}`);
  });

  assert.deepEqual(order, [
    "orchestration.getThreadProjection",
    `sync:${childDir}`,
    "dispatch:message.dispatch",
  ]);
});

test("launchMain keeps provisioningMain reserved when adopted instruction sync fails and replays cleanly once sync succeeds", async () => {
  const childDir = "/tmp/scratch/retry-child";
  let current = bot({ projectId: "project-1", adopted: true, brief: "Do turn 1" });
  const launches: Array<{ commandId: string; threadId: string }> = [];
  const dispatches: any[] = [];
  const client = {
    call: async (tag: string, payload: any) => {
      if (tag === "orchestration.launchThread") {
        launches.push({ commandId: payload.commandId, threadId: payload.threadId });
        return { thread: { id: payload.threadId, worktreePath: childDir } };
      }
      if (tag === "orchestration.getThreadProjection") return { thread: { id: payload.threadId, worktreePath: childDir } };
      if (tag === "orchestration.dispatchCommand") { dispatches.push(payload); return {}; }
      return {};
    },
    dispatch(command: object) { return this.call("orchestration.dispatchCommand", command); },
  } as any;
  const saveBot = async (_slug: string, patch: any) => { current = { ...current, ...patch }; };

  await assert.rejects(
    launchMain(client, current, {}, TEST_MODEL, saveBot, Date.now, async () => { throw new Error("child dir not ready yet"); }),
    /child dir not ready yet/,
  );
  assert.equal(current.mainThreadId, undefined, "mainThreadId is not published until instructions are synced");
  assert.ok(current.provisioningMain, "provisioningMain stays reserved so replay reuses the same command/thread IDs");
  assert.equal(dispatches.length, 0, "brief is NOT dispatched when sync failed");

  // Retry launchMain once sync succeeds: replays the same commandId/threadId, syncs, publishes mainThreadId, then dispatches brief.
  let syncedPath: string | null | undefined;
  await launchMain(client, current, {}, TEST_MODEL, saveBot, Date.now, async (_b, wt) => { syncedPath = wt; });
  assert.equal(launches.length, 2);
  assert.deepEqual(launches[0], launches[1], "replay uses the exact same threadId and commandId");
  assert.equal(syncedPath, childDir);
  assert.equal(current.mainThreadId, launches[0].threadId);
  assert.equal(dispatches.length, 1);
  assert.equal(current.brief, null);
});

test("deliverBrief refuses to dispatch when adopted thread workspace cannot be resolved", async () => {
  let current = bot({ projectId: "project-1", mainThreadId: "thread-1", adopted: true, pendingBrief: "Do not fire blind" });
  const dispatches: any[] = [];
  const client = {
    call: async (tag: string, payload: any) => {
      if (tag === "orchestration.getThreadProjection") throw new Error("temporary projection miss");
      if (tag === "orchestration.dispatchCommand") dispatches.push(payload);
      return {};
    },
    dispatch(command: object) { return this.call("orchestration.dispatchCommand", command); },
  } as any;
  const saveBot = async (_slug: string, patch: any) => { current = { ...current, ...patch }; };

  await assert.rejects(
    deliverBrief(client, current, saveBot, async () => {}),
    /Could not resolve thread workspace directory/,
  );
  assert.equal(dispatches.length, 0);
  assert.equal(owesBrief(current), true);
});

test("launchMain treats a valid thread projection omitting worktreePath as running in the project root", async () => {
  let current = bot({ projectId: "project-1", adopted: true });
  const synced: Array<string | null | undefined> = [];
  const client = {
    call: async (tag: string, payload: any) => {
      if (tag === "orchestration.launchThread") return {};
      if (tag === "orchestration.getThreadProjection") return { thread: { id: payload.threadId, projectId: "project-1" } };
      return {};
    },
    dispatch: async () => {},
  } as any;
  const saveBot = async (_slug: string, patch: any) => { current = { ...current, ...patch }; };

  await launchMain(client, current, {}, TEST_MODEL, saveBot, Date.now, async (_b, wt) => { synced.push(wt); });
  assert.deepEqual(synced, [null]);
  assert.ok(current.mainThreadId);
});

test("launchMain refuses to overwrite a Bot's mainThreadId when failover bumps placementEpoch mid-flight (#558)", async (t) => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createMainBotRegistry } = await import("./main-bot.mts");

  const botsRoot = await mkdtemp(join(tmpdir(), "threebot-prov-race-"));
  t.after(() => rm(botsRoot, { recursive: true, force: true }));
  await mkdir(join(botsRoot, "ops", ".bot"), { recursive: true });
  await writeFile(join(botsRoot, "ops", ".bot", "bot.json"), JSON.stringify({
    name: "Ops", primary: true, projectId: "proj-local", createdAt: "2026-01-01T00:00:00Z",
  }));
  const registry = createMainBotRegistry({ botsRoot });
  const snapshot = (await registry.get("ops"))!;

  // While T3 is launching the local thread, an incoming failover moves `ops` to `env-m5` at epoch 1!
  const client = {
    call: async (tag: string) => {
      if (tag === "orchestration.launchThread") {
        await registry.save("ops", {
          activeEnvironmentId: "env-m5",
          projectId: "proj-m5",
          mainThreadId: "thread-m5",
          placementEpoch: 1,
        });
      }
      return {};
    },
    dispatch: async () => {},
  } as any;

  await assert.rejects(
    launchMain(client, snapshot, {}, TEST_MODEL, (slug, patch, opts) => registry.save(slug, patch, opts)),
    { status: 409 },
  );
  const after = (await registry.get("ops"))!;
  assert.equal(after.activeEnvironmentId, "env-m5");
  assert.equal(after.projectId, "proj-m5");
  assert.equal(after.mainThreadId, "thread-m5");
  assert.equal(after.placementEpoch, 1);
});
