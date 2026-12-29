import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MAX_WAIT_MS, PENDING_MS, botThreads, busyBotThreads, createAutoUpdateStore, createAutoUpdater } from "./auto-update.mts";
import { parseReleaseChannel, type ReleaseChannel } from "./release.mts";
import { createUpdateRoutes } from "./routes/updates.mts";

const file = () => path.join(mkdtempSync(path.join(tmpdir(), "tb-auto-")), "auto-update.json");
const bots = [{ slug: "alpha", projectId: "project-alpha", mainThreadId: "thread-alpha" }];
const thread = (extra = {}) => ({ id: "thread-alpha", projectId: "project-alpha", status: "idle", activityRunStatus: null, pendingRuntimeRequest: null, archivedAt: null, lineage: { rootThreadId: "thread-alpha" }, ...extra });
let n = 0;
const found = (version = "0.2.0") => ({ updateAvailable: true, error: null, checkedAt: new Date(++n * 1000).toISOString(), latest: { version, url: `https://example.test/v${version}` } });

test("the automatic update is off until it's switched on, and the setting is saved on the server", async () => {
  const f = file();
  const installs: string[] = [];
  const updater = createAutoUpdater({ store: createAutoUpdateStore(f), version: "0.1.0", isBusy: async () => [], install: async (v) => { installs.push(v); } });
  assert.equal((await updater.status()).auto, false);
  await updater.consider(found());
  assert.deepEqual<string[]>(installs, [], "off by default: a newer release isn't installed");
  await updater.setAuto(true);
  assert.equal(JSON.parse(readFileSync(f, "utf8")).auto, true);
  const reopened = createAutoUpdater({ store: createAutoUpdateStore(f), version: "0.1.0", isBusy: async () => [], install: async (v) => { installs.push(v); } });
  assert.equal((await reopened.status()).auto, true, "the saved setting outlives the process");
  await reopened.consider(found());
  assert.deepEqual(installs, ["0.2.0"]);
});

test("a Bot thread that is running or waiting on a request counts as busy; other projects' threads don't", () => {
  assert.equal(busyBotThreads([thread()], bots).length, 0);
  assert.equal(busyBotThreads([thread({ status: "running" })], bots).length, 1);
  assert.equal(busyBotThreads([thread({ activityRunStatus: "starting" })], bots).length, 1);
  assert.equal(busyBotThreads([thread({ pendingRuntimeRequest: { id: "r", kind: "approval", blocking: true } })], bots).length, 1);
  assert.equal(busyBotThreads([thread({ id: "side", projectId: "elsewhere", status: "running", lineage: { rootThreadId: "thread-alpha", parentThreadId: "thread-alpha" } })], bots).length, 1, "a Bot's side chat in another project");
  assert.equal(busyBotThreads([thread({ id: "other", projectId: "project-other", status: "running", lineage: { rootThreadId: "other" } })], bots).length, 0);
  assert.equal(busyBotThreads([thread({ status: "running", archivedAt: "2026-01-01T00:00:00Z" })], bots).length, 0);
});

test("usage follows adopted Bot threads and explicitly owned routine threads inside shared projects", () => {
  const bots = [{ slug: "repo-bot", projectId: "user-repo", mainThreadId: "main", adopted: true, ownedThreadIds: ["routine"] }];
  const threads = [
    { id: "personal", projectId: "user-repo", status: "running" },
    { id: "main", projectId: "user-repo", status: "idle" },
    { id: "child", projectId: "user-repo", status: "idle", lineage: { rootThreadId: "main" } },
    { id: "routine", projectId: "user-repo", status: "running" },
    { id: "routine-child", projectId: "user-repo", status: "idle", lineage: { parentThreadId: "routine" } },
  ];
  assert.deepEqual(botThreads(threads, bots).map((item) => item.id), ["main", "child", "routine", "routine-child"]);
  assert.deepEqual(busyBotThreads(threads, bots).map((item) => item.id), ["personal", "routine"]);

});

test("while a Bot is busy the update waits for the next check, and stops waiting after the cap", async () => {
  let t = 0, busy = [thread({ status: "running" })];
  const installs: string[] = [];
  const updater = createAutoUpdater({ store: createAutoUpdateStore(file()), version: "0.1.0", now: () => t, isBusy: async () => busy, install: async (v) => { installs.push(v); } });
  await updater.setAuto(true);
  const first = found();
  await updater.consider(first);
  assert.deepEqual(installs, [], "never restarts mid-turn");
  assert.deepEqual((await updater.status()).waiting, { version: "0.2.0", since: 0 });
  busy = [];
  await updater.consider(first);
  assert.deepEqual(installs, [], "the same answer isn't looked at twice: it waits for the next check");
  busy = [thread({ pendingRuntimeRequest: { id: "q", kind: "user_input", blocking: true } })];
  t = MAX_WAIT_MS - 1; await updater.consider(found());
  assert.deepEqual(installs, []);
  t = MAX_WAIT_MS; await updater.consider(found());
  const status = await updater.status();
  assert.deepEqual([status.waiting, status.notice?.kind, status.notice?.version], [null, "waited", "0.2.0"]);
  busy = []; await updater.consider(found());
  assert.deepEqual(installs, [], "it doesn't come back to a release it gave up on");
  await updater.setAuto(true);
  await updater.consider(found("0.2.0"));
  assert.deepEqual(installs, ["0.2.0"], "switching it on again gives that release another chance");
});

test("T3 not answering counts as busy, never as idle", async () => {
  const installs: string[] = [];
  const updater = createAutoUpdater({ store: createAutoUpdateStore(file()), version: "0.1.0", isBusy: async () => { throw new Error("T3 timed out"); }, install: async (v) => { installs.push(v); } });
  await updater.setAuto(true);
  await updater.consider(found());
  assert.deepEqual(installs, []);
});

test("after the restart the new version says it updated once; a rollback says so and isn't retried", async () => {
  const f = file();
  const store = createAutoUpdateStore(f);
  const before = createAutoUpdater({ store, version: "0.1.0", isBusy: async () => [], install: async () => {} });
  await before.setAuto(true);
  await before.consider(found("0.2.0"));
  const after = createAutoUpdater({ store: createAutoUpdateStore(f), version: "0.2.0", isBusy: async () => [], install: async () => {} });
  await after.settle();
  const { notice } = await after.status();
  assert.deepEqual([notice!.kind, notice!.version, notice!.from, notice!.url], ["updated", "0.2.0", "0.1.0", "https://example.test/v0.2.0"]);
  await after.dismiss(notice!.at);
  assert.equal((await after.status()).notice, null, "shown once");

  const installs: string[] = [];
  const old = createAutoUpdater({ store: createAutoUpdateStore(f), version: "0.2.0", isBusy: async () => [], install: async (v) => { installs.push(v); } });
  await old.consider(found("0.3.0"));
  const back = createAutoUpdater({ store: createAutoUpdateStore(f), version: "0.2.0", installed: (v) => v === "0.3.0", isBusy: async () => [], install: async (v) => { installs.push(v); } });
  await back.settle();
  assert.deepEqual([(await back.status()).notice!.kind, (await back.status()).notice!.from], ["rolledBack", "0.2.0"]);
  await back.consider(found("0.3.0"));
  assert.deepEqual(installs, ["0.3.0"], "a release that rolled back isn't installed again automatically");
});

test("an updater that fails before switching is reported and not retried", async () => {
  const installs: string[] = [];
  const updater = createAutoUpdater({ store: createAutoUpdateStore(file()), version: "0.1.0", isBusy: async () => [], install: async (v) => { installs.push(v); } });
  await updater.setAuto(true);
  await updater.consider(found());
  await updater.failed("0.2.0", new Error("Checksum mismatch"));
  assert.equal((await updater.status()).notice!.kind, "failed");
  await updater.consider(found());
  assert.deepEqual(installs, ["0.2.0"]);
});

test("an update that never restarts the gateway (Linux can't see the updater exit) is given up after a while", async () => {
  let t = 0;
  const installs: string[] = [];
  const updater = createAutoUpdater({ store: createAutoUpdateStore(file()), version: "0.1.0", now: () => t, isBusy: async () => [], install: async (v) => { installs.push(v); } });
  await updater.setAuto(true);
  await updater.consider(found("0.2.0"));
  t = PENDING_MS - 1; await updater.consider(found("0.2.1"));
  assert.deepEqual(installs, ["0.2.0"], "no second update while one is running");
  t = PENDING_MS; await updater.consider(found("0.2.1"));
  const { notice } = await updater.status();
  assert.deepEqual([notice!.kind, notice!.version], ["failed", "0.2.0"]);
  assert.deepEqual(installs, ["0.2.0", "0.2.1"], "the stuck one is skipped and the newer release goes ahead");
});

test("defaultAuto enables automatic updates on fresh installs without overriding explicit opt-outs or locking the channel default", async () => {
  // Fresh install with defaultAuto: true installs automatically when idle.
  const f1 = file();
  const installs1: string[] = [];
  let channel: ReleaseChannel = "stable";
  const updater1 = createAutoUpdater({
    store: createAutoUpdateStore(f1),
    version: "0.1.50",
    defaultAuto: () => channel === "stable",
    isBusy: async () => [thread({ status: "running" })],
    install: async (v) => { installs1.push(v); },
  });
  assert.equal((await updater1.status()).auto, true);
  // Recording a waiting state does not persist an explicit `auto` choice on disk.
  await updater1.consider(found("0.1.56"));
  assert.equal("auto" in JSON.parse(readFileSync(f1, "utf8")), false);
  // Switching to nightly falls back to the nightly default (false) and hides stale waiting state.
  channel = "nightly";
  assert.deepEqual(await updater1.status(), { auto: false, waiting: null, notice: null });
  // A check while auto is off clears the leftover waiting timestamp so switching back later doesn't give up instantly.
  await updater1.consider(found("0.1.56"));
  assert.equal(JSON.parse(readFileSync(f1, "utf8")).waiting, null);
  // Switching back to stable restores default true; turning it off explicitly persists `auto: false`.
  channel = "stable";
  assert.equal((await updater1.status()).auto, true);
  await updater1.setAuto(false);
  assert.equal(JSON.parse(readFileSync(f1, "utf8")).auto, false);
  assert.equal((await updater1.status()).auto, false);

  // Explicit {"auto": false} on disk is never overridden even when defaultAuto is true.
  const f2 = file();
  writeFileSync(f2, JSON.stringify({ auto: false }) + "\n");
  const installs2: string[] = [];
  const optedOut = createAutoUpdater({
    store: createAutoUpdateStore(f2),
    version: "0.1.50",
    defaultAuto: () => true,
    isBusy: async () => [],
    install: async (v) => { installs2.push(v); },
  });
  assert.equal((await optedOut.status()).auto, false);
  await optedOut.consider(found("0.1.56"));
  assert.deepEqual(installs2, []);

  // Explicit {"auto": true} on disk stays on even when defaultAuto is false (e.g. nightly).
  const f3 = file();
  writeFileSync(f3, JSON.stringify({ auto: true }) + "\n");
  const installs3: string[] = [];
  const optedIn = createAutoUpdater({
    store: createAutoUpdateStore(f3),
    version: "0.1.50",
    defaultAuto: () => false,
    isBusy: async () => [],
    install: async (v) => { installs3.push(v); },
  });
  assert.equal((await optedIn.status()).auto, true);
  await optedIn.consider(found("0.1.56"));
  assert.deepEqual(installs3, ["0.1.56"]);

  // canAutoUpdate: false always reports auto: false and never installs even with defaultAuto: true or saved auto: true.
  const installs4: string[] = [];
  const disabled = createAutoUpdater({
    store: createAutoUpdateStore(f3),
    version: "0.1.50",
    canAutoUpdate: false,
    defaultAuto: () => true,
    isBusy: async () => [],
    install: async (v) => { installs4.push(v); },
  });
  assert.equal((await disabled.status()).auto, false);
  await disabled.consider(found("0.1.56"));
  assert.deepEqual(installs4, []);

  // Malformed auto-update.json fails closed (auto: false), never installs, and is never overwritten.
  const badFile = file();
  const brokenRaw = '{"auto": false,}\n';
  writeFileSync(badFile, brokenRaw);
  const logs: string[] = [];
  const installs5: string[] = [];
  const badStore = createAutoUpdateStore(badFile, { log: (line) => logs.push(line) });
  const badUpdater = createAutoUpdater({
    store: badStore,
    version: "0.1.50",
    defaultAuto: () => true,
    isBusy: async () => [],
    install: async (v) => { installs5.push(v); },
  });
  assert.equal((await badUpdater.status()).auto, false);
  await badUpdater.consider(found("0.1.56"));
  assert.deepEqual(installs5, []);
  await assert.rejects(badUpdater.setAuto(true), /won't be overwritten/);
  assert.equal(readFileSync(badFile, "utf8"), brokenRaw, "corrupt file is left untouched");
  assert.equal(logs.length, 1, "unreadable state is logged once");
});

test("createUpdateRoutes defaults auto-update ON for stable service installs and OFF for nightly or non-auto installs", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-upd-routes-"));
  try {
    const fetchReleases = async () => ({ ok: true as const, status: 200, json: async () => [] });
    const makeRoutes = ({
      appDir,
      version = "0.1.55",
      selfUpdating,
      secondaryProfile = false,
      installKind,
      initialChannel,
      nextBody = () => ({}),
    }: {
      appDir: string;
      version?: string;
      selfUpdating: boolean;
      secondaryProfile?: boolean;
      installKind: "runtime" | "windows-installer" | "source";
      initialChannel: ReleaseChannel;
      nextBody?: () => unknown;
    }) => {
      let channel: ReleaseChannel = initialChannel;
      const responses: { status: number; body: any }[] = [];
      const routes = createUpdateRoutes({
        appDir,
        dataRoot: dir,
        version,
        selfUpdating,
        secondaryProfile,
        installKind,
        getUpdateChannel: () => channel,
        setUpdateChannel: async (c) => { channel = parseReleaseChannel(c); return channel; },
        busyThreads: async () => [],
        send: (_res, status, body) => { responses.push({ status, body }); },
        readBody: async () => nextBody(),
        requireJson: () => {},
        fetchReleases,
      });
      const call = async (method: string, reqPath: string) => {
        const before = responses.length;
        await routes.handle(
          { method, url: reqPath, headers: { "content-type": "application/json" } } as any,
          {} as any,
          new URL(reqPath, "http://127.0.0.1:3780"),
        );
        return responses[before];
      };
      return { routes, call, setChannel: (c: ReleaseChannel) => { channel = c; } };
    };

    // 1. Fresh install + stable + canAutoUpdate: true -> auto: true
    const stableDir = path.join(dir, "stable-fresh");
    let bodyToRead: unknown = { auto: false };
    const stable = makeRoutes({ appDir: stableDir, selfUpdating: true, installKind: "runtime", initialChannel: "stable", nextBody: () => bodyToRead });
    const s1 = await stable.call("GET", "/api/system");
    assert.equal(s1.status, 200);
    assert.equal(s1.body.canAutoUpdate, true);
    assert.equal(s1.body.updateChannel, "stable");
    assert.equal(s1.body.auto, true);
    assert.equal(existsSync(path.join(stableDir, "auto-update.json")), false, "reading default does not create auto-update.json");

    // Flipping switch off in Settings -> Updates persists {"auto": false} and survives restart.
    const offRes = await stable.call("PUT", "/api/system/auto-update");
    assert.equal(offRes.status, 200);
    assert.equal(offRes.body.auto, false);
    assert.equal(JSON.parse(readFileSync(path.join(stableDir, "auto-update.json"), "utf8")).auto, false);

    // 2. Explicit {"auto": false} on disk + stable -> stays auto: false on restart.
    const stableRestart = makeRoutes({ appDir: stableDir, selfUpdating: true, installKind: "runtime", initialChannel: "stable" });
    const s2 = await stableRestart.call("GET", "/api/system");
    assert.equal(s2.body.auto, false);

    // 3. Fresh install + nightly + canAutoUpdate: true -> auto: false.
    const nightlyDir = path.join(dir, "nightly-fresh");
    bodyToRead = { auto: true };
    const nightly = makeRoutes({ appDir: nightlyDir, selfUpdating: true, installKind: "runtime", initialChannel: "nightly", nextBody: () => bodyToRead });
    const n1 = await nightly.call("GET", "/api/system");
    assert.equal(n1.body.canAutoUpdate, true);
    assert.equal(n1.body.updateChannel, "nightly");
    assert.equal(n1.body.auto, false);

    // 4. Explicit {"auto": true} on disk + nightly -> stays auto: true.
    const onRes = await nightly.call("PUT", "/api/system/auto-update");
    assert.equal(onRes.status, 200);
    assert.equal(onRes.body.auto, true);
    const nightlyRestart = makeRoutes({ appDir: nightlyDir, selfUpdating: true, installKind: "runtime", initialChannel: "nightly" });
    const n2 = await nightlyRestart.call("GET", "/api/system");
    assert.equal(n2.body.auto, true);

    // 5. canAutoUpdate: false (windows-installer, source, non-service runtime) -> auto: false.
    for (const cfg of [
      { name: "win", selfUpdating: false, installKind: "windows-installer" as const },
      { name: "src", selfUpdating: false, installKind: "source" as const },
      { name: "unmanaged-runtime", selfUpdating: false, installKind: "runtime" as const },
    ]) {
      const r = makeRoutes({ appDir: path.join(dir, cfg.name), selfUpdating: cfg.selfUpdating, installKind: cfg.installKind, initialChannel: "stable" });
      const res = await r.call("GET", "/api/system");
      assert.equal(res.body.canAutoUpdate, false, cfg.name);
      assert.equal(res.body.auto, false, cfg.name);
      assert.equal((await r.routes.autoUpdate.status()).auto, false, `${cfg.name} status()`);
    }

    // 6. Nightly build switched to Stable without an explicit `auto` choice must NOT auto-downgrade.
    const nightlyOnStable = makeRoutes({
      appDir: path.join(dir, "nightly-switched-stable"),
      version: "0.1.56-nightly.20261214.1",
      selfUpdating: true,
      installKind: "runtime",
      initialChannel: "stable",
    });
    const ns = await nightlyOnStable.call("GET", "/api/system");
    assert.equal(ns.body.canAutoUpdate, true);
    assert.equal(ns.body.updateChannel, "stable");
    assert.equal(ns.body.auto, false, "nightly build on stable channel stays auto: false by default to prevent silent downgrade");

    // 7. Secondary profiles never run background auto-update checks, so their default stays false.
    const secondary = makeRoutes({
      appDir: path.join(dir, "secondary-profile"),
      selfUpdating: true,
      secondaryProfile: true,
      installKind: "runtime",
      initialChannel: "stable",
    });
    const sec = await secondary.call("GET", "/api/system");
    assert.equal(sec.body.auto, false, "secondary profile defaults auto to false");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
