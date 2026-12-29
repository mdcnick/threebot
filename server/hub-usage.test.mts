import assert from "node:assert/strict";
import { test } from "node:test";
import { hubAccountRows, hubRowId, readConfigWithHubLimits } from "./hub-usage.mts";
import { groupProviderLimits } from "../shared/usage.mts";
import { parseProviderUsageLimits } from "./usage-dashboard.mts";

// Everything here is invented: a fake T3 config stream, no hub, no provider.
const NATIVE = { instanceId: "codex_main", driver: "codex", displayName: "Codex", usageLimits: { windows: [] } };
const CONFIG = { providers: [NATIVE], shellOlderSettled: true, settings: { snoozePresets: [] } };
const ACCOUNT = {
  id: "account-private-1",
  driver: "codex",
  plan: "plus",
  email: "person@example.test",
  workspaceId: "workspace-private",
  usageLimits: {
    checkedAt: "2026-12-18T09:00:00.000Z",
    windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 42, resetsAt: "2026-12-21T09:00:00.000Z" }],
    resetCredits: { availableCount: 2 },
    externalUsage: { label: "Manage usage", url: "https://hub.internal.test/me" },
  },
};
const SOURCES = [
  {
    id: "hub-local",
    kind: "cliproxy",
    label: "Local hub",
    checkedAt: "2026-12-18T09:00:00.000Z",
    accounts: [ACCOUNT, { ...ACCOUNT, id: "account-private-2", driver: "claudeAgent", plan: "max" }],
  },
];

type Emit = (frame: unknown) => void;

/** A client that plays frames on demand (ending the stream via `finish`) and answers `call` with `config`. */
function fakeClient(play: (emit: Emit, finish: () => void) => void, config: unknown = CONFIG) {
  const seen: { tag: string; input: unknown; cancelled: boolean }[] = [];
  const client = {
    stream(tag: string, input: unknown, emit: Emit) {
      const entry = { tag, input, cancelled: false };
      seen.push(entry);
      let finish: () => void = () => {};
      const done = new Promise((resolve) => { finish = () => resolve(undefined); });
      try {
        play(emit, finish);
      } catch (error) {
        return { done: Promise.reject(error), cancel() { entry.cancelled = true; } };
      }
      return { done, cancel() { entry.cancelled = true; } };
    },
    call: async (tag: string) => {
      seen.push({ tag, input: undefined, cancelled: false });
      return config;
    },
  };
  return { client, seen };
}

test("hub sources in the first snapshot become extra rows without waiting for another frame", async () => {
  const { client, seen } = fakeClient((emit) => emit({ type: "snapshot", config: { ...CONFIG, usageLimitSources: SOURCES } }));
  const started = Date.now();
  const config = await readConfigWithHubLimits(client);

  assert.equal(seen[0].tag, "subscribeServerConfig");
  assert.deepEqual(seen[0].input, { usageLimitSources: true, omitKeybindings: true, workspaceSnapshotsOnDemand: true });
  assert.ok(Date.now() - started < 1_000, "resolves on the snapshot, not on the wait");
  const providers = config?.providers as Array<Record<string, unknown>>;
  assert.equal(providers.length, 3);
  assert.equal(providers[0].instanceId, "codex_main");
  // The snapshot's other fields survive the augmentation.
  assert.equal(config?.shellOlderSettled, true);
  assert.deepEqual(config?.settings, { snoozePresets: [] });
  assert.ok(seen[0].cancelled, "the subscription is released");
  assert.ok(!JSON.stringify(config).includes("account-private"));
});

test("a snapshot with no sources keeps the native rows only", async () => {
  const { client } = fakeClient((emit) => emit({ type: "snapshot", config: { ...CONFIG, usageLimitSources: [] } }));
  const config = await readConfigWithHubLimits(client);
  assert.deepEqual(config?.providers, [NATIVE]);
});

test("a follow-up usageLimitSourcesUpdated frame is used when the snapshot omits the sources", async () => {
  const { client } = fakeClient((emit) => {
    emit({ type: "snapshot", config: CONFIG });
    setTimeout(() => emit({ type: "usageLimitSourcesUpdated", payload: { sources: SOURCES } }), 20);
  });
  const config = await readConfigWithHubLimits(client);
  const providers = config?.providers as Array<Record<string, unknown>>;
  assert.equal(providers.length, 3);
  assert.equal(providers[1].driver, "codex");
  assert.equal(providers[2].driver, "claudeAgent");
});

test("a stream that never sends the sources falls back to the snapshot and never throws", async () => {
  const { client } = fakeClient((emit) => emit({ type: "snapshot", config: CONFIG }));
  const config = await readConfigWithHubLimits(client, { timeoutMs: 150 });
  assert.deepEqual(config?.providers, [NATIVE]);
  assert.equal(config?.shellOlderSettled, true);
});

test("a snapshot without a provider list stays malformed on both stream paths, with no raw sources in it", async () => {
  for (const malformed of [{}, { providers: null }, { providers: "none" }, { providers: { codex: {} } }]) {
    const plays: Array<(emit: Emit) => void> = [
      (emit) => emit({ type: "snapshot", config: { ...malformed, usageLimitSources: SOURCES } }),
      (emit) => {
        emit({ type: "snapshot", config: malformed });
        emit({ type: "usageLimitSourcesUpdated", payload: { sources: SOURCES } });
      },
    ];
    for (const play of plays) {
      const { client } = fakeClient(play);
      assert.deepEqual(await readConfigWithHubLimits(client), malformed);
    }
  }
});

test("legacy T3 without the config stream falls back to server.getConfig", async () => {
  // Older builds fail the subscription outright; others end it without a snapshot.
  for (const play of [
    () => { throw new Error("Unsupported request subscribeServerConfig"); },
    (_emit: Emit, finish: () => void) => finish(),
  ]) {
    const { client, seen } = fakeClient(play as (emit: Emit, finish: () => void) => void);
    const config = await readConfigWithHubLimits(client, { timeoutMs: 200 });
    assert.deepEqual(config?.providers, [NATIVE]);
    assert.ok(seen.some((entry) => entry.tag === "server.getConfig"), "read the plain config instead");
  }
});

test("a failing hub is dropped whole, with at most one plain note and no raw error text", async () => {
  let notes = 0;
  const failing = [
    { id: "hub-a", kind: "cliproxy", label: "A", error: "401 from https://hub.internal.test with key sk-live-123", accounts: [] },
    { id: "hub-b", kind: "cliproxy", label: "B", error: "ECONNREFUSED https://hub.internal.test", accounts: [] },
    { id: "hub-c", kind: "http", label: "Per-key", quotaAccounts: [] },
  ];
  const { client } = fakeClient((emit) => emit({ type: "snapshot", config: { ...CONFIG, usageLimitSources: failing } }));
  const config = await readConfigWithHubLimits(client, { onSourceFailed: () => { notes += 1; } });

  assert.equal(notes, 1, "one note for the whole read");
  assert.deepEqual(config?.providers, [NATIVE]);
  const payload = JSON.stringify(config);
  assert.ok(!payload.includes("hub.internal.test"));
  assert.ok(!payload.includes("sk-live-123"));
});

test("hub rows carry a hashed id, the plan, and reset credits marked read-only", () => {
  const rows = hubAccountRows(SOURCES);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].instanceId, hubRowId("hub-local", "codex", "account-private-1"));
  assert.match(String(rows[0].instanceId), /^hub-[0-9a-f]{16}$/);
  assert.equal(rows[0].instanceId, hubAccountRows(SOURCES)[0].instanceId, "the id is stable across reads");
  assert.equal(rows[0].displayName, "CLIProxyAPI · Codex · plus");
  assert.equal(rows[1].displayName, "CLIProxyAPI · Claude · max", "claudeAgent reads as Claude");
  assert.equal(rows[0].resetCreditReadOnly, true);
  assert.ok(!JSON.stringify(rows).includes("person@example.test"));
  assert.ok(!JSON.stringify(rows).includes("workspace-private"));
  assert.ok(!JSON.stringify(rows).includes("hub.internal.test"), "a hub's own usage page is not forwarded");

  const parsed = parseProviderUsageLimits({ providers: rows });
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].resetCredits, 2);
  assert.equal(parsed[0].resetCreditReadOnly, true);
  assert.equal(parsed[0].windows[0].usedPercent, 42);
  assert.equal(parsed[0].checkedAt, "2026-12-18T09:00:00.000Z");
  assert.equal(parsed[0].lab, "openai");
});

test("two accounts with the same driver and plan stay separate rows and separate cards", () => {
  const twins = hubAccountRows([
    { id: "hub-local", kind: "cliproxy", label: "Local hub", accounts: [
      { ...ACCOUNT, id: "account-private-a" },
      { ...ACCOUNT, id: "account-private-b" },
    ] },
  ]);
  assert.equal(twins.length, 2);
  assert.notEqual(twins[0].instanceId, twins[1].instanceId);
  assert.deepEqual(twins.map((row) => row.displayName), ["CLIProxyAPI · Codex · plus 1", "CLIProxyAPI · Codex · plus 2"]);

  // Names the dashboard can't tell apart would merge into one provider card.
  const parsed = parseProviderUsageLimits({ providers: twins.map((row) => ({ ...row, usageLimits: { ...row.usageLimits as object, windows: [{ id: "daily", label: "Daily", usedPercent: 10 }] } })) });
  const cards = groupProviderLimits(parsed);
  assert.equal(cards.length, 2);
  assert.deepEqual(cards.map((card) => card.providerName), ["CLIProxyAPI · Codex · plus 1", "CLIProxyAPI · Codex · plus 2"]);
});

test("two hubs keep their own labels so their identical accounts stay apart", () => {
  const rows = hubAccountRows([
    { id: "hub-a", kind: "cliproxy", label: "Work hub", accounts: [ACCOUNT] },
    { id: "hub-b", kind: "cliproxy", label: "Home hub", accounts: [ACCOUNT] },
  ]);
  assert.deepEqual(rows.map((row) => row.displayName), ["CLIProxyAPI · Work hub · Codex · plus", "CLIProxyAPI · Home hub · Codex · plus"]);
  assert.notEqual(rows[0].instanceId, rows[1].instanceId);
});

test("an account whose probe failed lands on the existing no-limits-reported state", () => {
  const rows = hubAccountRows([
    {
      id: "hub-local",
      kind: "cliproxy",
      accounts: [{
        id: "account-private-3",
        driver: "codex",
        usageLimits: { unavailable: { reason: "probeFailed", message: "hub said 502 from https://hub.internal.test" } },
      }],
    },
  ]);
  const parsed = parseProviderUsageLimits({ providers: rows });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].unavailable, true);
  assert.equal(parsed[0].unavailableReason, "probeFailed");
  assert.equal(parsed[0].windows.length, 0);
  assert.ok(!JSON.stringify(parsed).includes("hub.internal.test"), "the probe's message stays out of the payload");
});

test("a hub row keeps its read-only credits through the config merge", () => {
  const rows = hubAccountRows(SOURCES);
  const merged = parseProviderUsageLimits({ limits: [], providers: [...CONFIG.providers, ...rows] });
  const hubRow = merged.find((provider) => provider.id === rows[0].instanceId);
  assert.ok(hubRow, "hub rows survive mergeProviderUsageLimits without config metadata");
  assert.equal(hubRow.resetCreditReadOnly, true);
  assert.equal(hubRow.resetCredits, 2);
  assert.equal(merged[0].id, "codex_main", "native rows keep their place");
});

test("reads stay bounded when the client never answers at all", async () => {
  const client = {
    stream() {
      return { done: new Promise(() => {}), cancel() {} };
    },
    call: async () => { throw new Error("T3 timed out"); },
  };
  const started = Date.now();
  const config = await readConfigWithHubLimits(client, { timeoutMs: 100, fallbackTimeoutMs: 50 });
  assert.equal(config, null);
  assert.ok(Date.now() - started < 1_000);
});

test("a slow stream still yields the rows it was given", async () => {
  const { client } = fakeClient((emit) => {
    setTimeout(() => emit({ type: "snapshot", config: { ...CONFIG, usageLimitSources: SOURCES } }), 30);
  });
  const config = await readConfigWithHubLimits(client, { timeoutMs: 500 });
  assert.equal((config?.providers as unknown[]).length, 3);
});
