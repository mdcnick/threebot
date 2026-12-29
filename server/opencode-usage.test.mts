import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createOpencodeLimitsReader, findOpencode, mergeOpencodeLimits, opencodeCommand, opencodeUsageRow } from "./opencode-usage.mts";

const payload = {
  location: { directory: "/home/example" },
  data: {
    workspace: { id: "wrk_1", name: "Default", usageURL: "https://opencode.ai/console/wrk_1/activity/overview" },
    go: {
      rolling: { percent: 5, limited: false, resetsAt: 1797865647000 },
      weekly: { percent: 7, limited: false, resetsAt: 1798416000000 },
      monthly: { percent: 80, limited: false, resetsAt: 1798607977000 },
    },
    budgets: [],
  },
};

test("the three Go meters become one provider row with session, weekly and monthly windows", () => {
  const row = opencodeUsageRow(payload, "2026-12-21T12:00:00.000Z");
  assert.ok(row);
  assert.equal(row.instanceId, "opencode");
  assert.equal(row.driver, "opencode");
  assert.equal(row.displayName, "OpenCode Go");
  assert.equal(row.resetCreditReadOnly, true);
  const limits = row.usageLimits as Record<string, unknown>;
  assert.equal(limits.checkedAt, "2026-12-21T12:00:00.000Z");
  assert.deepEqual(limits.windows, [
    { id: "rolling", label: "5-hour", kind: "session", usedPercent: 5, resetsAt: "2026-12-21T15:07:27.000Z" },
    { id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 7, resetsAt: "2026-12-28T00:00:00.000Z" },
    { id: "monthly", label: "Monthly", kind: "monthly", usedPercent: 80, resetsAt: "2026-12-30T05:19:37.000Z" },
  ]);
  assert.deepEqual(limits.externalUsage, { url: "https://opencode.ai/console/wrk_1/activity/overview" });
});

test("nothing signed in, a missing meter or a bad percentage yields no window instead of a guess", () => {
  assert.equal(opencodeUsageRow({ location: {}, data: null }), null);
  assert.equal(opencodeUsageRow({}), null);
  assert.equal(opencodeUsageRow({ data: { go: {} } }), null);
  const partial = opencodeUsageRow({ go: { rolling: { percent: 120 }, weekly: { percent: "7" }, monthly: { percent: -3, resetsAt: "soon" } } })!;
  const windows = (partial.usageLimits as { windows: Record<string, unknown>[] }).windows;
  assert.deepEqual(windows.map((w) => [w.id, w.usedPercent, w.resetsAt]), [
    ["rolling", 100, null],
    ["monthly", 0, null],
  ]);
});

test("the row fills the OpenCode provider's empty limits and never replaces T3's own", () => {
  const row = opencodeUsageRow(payload)!;
  const config = { providers: [{ instanceId: "opencode", driver: "opencode", displayName: "OpenCode", usageLimits: { windows: [] } }, { instanceId: "codex", driver: "codexAgent" }] };
  const merged = mergeOpencodeLimits(config, row)!;
  const providers = merged.providers as Record<string, unknown>[];
  assert.equal(providers.length, 2);
  assert.equal(providers[0].instanceId, "opencode");
  assert.equal(providers[0].displayName, "OpenCode", "T3's name stays");
  assert.equal(((providers[0].usageLimits as { windows: unknown[] }).windows).length, 3);

  const withOwn = { providers: [{ instanceId: "opencode", driver: "opencode", usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 10 }] } }] };
  assert.equal(mergeOpencodeLimits(withOwn, row), withOwn, "T3's windows win");

  const appended = mergeOpencodeLimits({ providers: [{ instanceId: "codex", driver: "codexAgent" }] }, row)!;
  assert.equal((appended.providers as unknown[]).length, 2);

  assert.equal(mergeOpencodeLimits(null, row), null);
  assert.deepEqual(mergeOpencodeLimits({ providers: [] }, null), { providers: [] });
});

test("a malformed config is passed through as it came, never turned into one that holds only the row", () => {
  const row = opencodeUsageRow(payload)!;
  for (const malformed of ["starting", 42, true, [], [{ instanceId: "codex" }], {}, { providers: null }, { providers: "none" }]) {
    assert.equal(mergeOpencodeLimits(malformed as unknown as Record<string, unknown>, row), malformed, JSON.stringify(malformed));
  }
  assert.deepEqual(mergeOpencodeLimits({ providers: [] }, row), { providers: [row] }, "an empty provider list is a real answer");
});

test("the reader caches its answer, including a failure, and never throws", async () => {
  let runs = 0;
  const failing = createOpencodeLimitsReader({ runner: async () => { runs += 1; throw new Error("spawn opencode ENOENT"); } });
  assert.equal(await failing(), null);
  assert.equal(await failing(), null);
  assert.equal(runs, 1, "the failure is cached too");

  let at = 0;
  const ok = createOpencodeLimitsReader({ runner: async () => `warning: something\n${JSON.stringify(payload)}`, now: () => at, cacheMs: 1_000 });
  const first = await ok();
  assert.equal(first?.displayName, "OpenCode Go");
  at = 500;
  assert.equal(await ok(), first, "within the window the cached row is reused");
});

test("concurrent reads share one CLI run", async () => {
  let runs = 0;
  let finish: (value: string) => void = () => {};
  const slow = createOpencodeLimitsReader({ runner: () => { runs += 1; return new Promise<string>((resolve) => { finish = resolve; }); }, timeoutMs: 0 });
  const [a, b] = [slow(), slow()];
  assert.equal(runs, 1, "the second read joins the one in flight");
  finish(JSON.stringify(payload));
  assert.equal((await a)?.displayName, "OpenCode Go");
  assert.equal(await b, await a);
  assert.equal(runs, 1);
});

test("a slow read is waited on only up to the bound, then fills the cache when it finishes", async () => {
  let at = 0;
  let runs = 0;
  let finish: (value: string) => void = () => {};
  const reader = createOpencodeLimitsReader({
    runner: () => { runs += 1; return new Promise<string>((resolve) => { finish = resolve; }); },
    timeoutMs: 20,
    cacheMs: 60_000,
    now: () => at,
  });
  assert.equal(await reader(), null, "the caller gets its answer back on time");
  at = 1_000;
  const joined = reader();
  finish(JSON.stringify(payload));
  assert.equal((await joined)?.displayName, "OpenCode Go", "the same run's result is still shared");
  at = 2_000;
  assert.equal((await reader())?.displayName, "OpenCode Go", "and it populated the cache");
  assert.equal(runs, 1);
});

test("on Windows an npm .cmd shim is started through cmd.exe, and an .exe directly", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "opencode-path-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "opencode.cmd"), "@echo off\r\n", "utf8");
  const env = { PATH: dir, ComSpec: "C:\\Windows\\System32\\cmd.exe" };
  const shim = path.join(dir, "opencode.cmd");
  assert.equal(findOpencode(env, "win32"), shim);
  assert.equal(findOpencode(env, "linux"), null, "a .cmd is not the CLI elsewhere");

  const wrapped = opencodeCommand(["api", "GET", "/api/experimental/usage/limits"], { env, platform: "win32" });
  assert.equal(wrapped.command, env.ComSpec);
  assert.equal(wrapped.windowsVerbatimArguments, true);
  assert.deepEqual(wrapped.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(wrapped.args[3], `""${shim}" "api" "GET" "/api/experimental/usage/limits""`, "the line is wrapped so cmd.exe keeps its quotes");

  await writeFile(path.join(dir, "opencode.exe"), "", "utf8");
  assert.deepEqual(opencodeCommand(["service", "status"], { env, platform: "win32" }), { command: path.join(dir, "opencode.exe"), args: ["service", "status"] });
  assert.deepEqual(opencodeCommand(["service", "status"], { env, platform: "linux" }), { command: "opencode", args: ["service", "status"] });
});
