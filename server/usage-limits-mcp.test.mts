import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { T3FeatureUnsupportedError } from "../shared/t3-features.mts";
import { createGatewayMcpServices } from "./gateway-services.mts";
import { readConfigWithHubLimits } from "./hub-usage.mts";
import { createOpencodeLimitsReader, mergeOpencodeLimits } from "./opencode-usage.mts";
import { createUsageDashboardRoutes } from "./routes/usage-dashboard.mts";
import { createGatewaySecretMasker } from "./secret-mask.mts";
import { createT3ExtendedRpc } from "./t3-extended-rpc.mts";
import {
  createUsageLimitsExtraTools,
  createUsageLimitsTools,
  USAGE_LIMITS_CACHE_TTL_MS,
  USAGE_LIMITS_MAX_SOURCE_CHARS,
  USAGE_LIMITS_MCP_INSTRUCTIONS,
  USAGE_LIMITS_MCP_TOOLS,
  USAGE_LIMITS_REFRESH_FLOOR_MS,
  type UsageLimitsToolsDeps,
} from "./usage-limits-mcp.mts";
import type { McpAuth, ToolResult } from "./vault-mcp.mts";

const T = "2026-12-22T15:00:00.000Z";
const RESET_5H = "2026-12-22T19:00:00.000Z";
const RESET_WEEK = "2026-12-26T22:00:00.000Z";
// Flat live rows, as t3ExtendedRpc.usageLimits() returns them.
const LIMITS = [
  { instanceId: "claude-main", label: "claude-main", window: "session", fraction: 0.42, resetsAt: RESET_5H },
  { instanceId: "claude-main", label: "claude-main", window: "weekly", usedPercent: 66.67, resetsAt: RESET_WEEK, windowDays: 7 },
  { instanceId: "codex", label: "codex", window: "weekly", usedPercent: 100, resetsAt: RESET_WEEK },
  { instanceId: "agy", label: "agy", window: "weekly", usedPercent: 0, resetsAt: RESET_WEEK },
];
const weekly = (usedPercent: unknown) => ({ id: "weekly", label: "Weekly", usedPercent, resetsAt: RESET_WEEK });
const CONFIG = {
  apiKey: "TOPSECRET-config",
  providers: [
    { instanceId: "claude-main", driver: "claudeAgent", displayName: "Claude", env: { KEY: "TOPSECRET-env" }, usageLimits: {
      checkedAt: T, externalUsage: { url: "https://example.test/usage?token=TOPSECRET-url" }, resetCredits: { availableCount: 2 },
      windows: [
        { id: "session", label: "5-hour", usedPercent: 10, resetsAt: RESET_5H },
        { id: "weekly", label: "Weekly", usedPercent: 11, windowDurationMins: 10_080, resetsAt: RESET_WEEK },
        { id: "weekly-opus", label: "Weekly Opus", usedPercent: 33.33, windowDurationMins: 10_080, resetsAt: RESET_WEEK },
      ] } },
    { instanceId: "codex", driver: "codex", displayName: "Codex", usageLimits: { checkedAt: T, windows: [weekly(5)] } },
    { instanceId: "agy", driver: "antigravity", displayName: "Antigravity", usageLimits: { checkedAt: T, windows: [weekly(5)] } },
    { instanceId: "grok", driver: "grok", displayName: "Grok", usageLimits: { checkedAt: T, windows: [], unavailable: {
      reason: "Sign in at https://x.test/?key=TOPSECRET-q as me@example.com with Bearer TOPSECRETTOPSECRETTOPSECRET" } } },
    { instanceId: "off", driver: "codex", displayName: "Disabled", enabled: false, usageLimits: { windows: [weekly(5)] } },
  ],
};
const boom = async () => { throw new Error("nope https://t3.test/?token=TOPSECRET-err"); };
const hang = () => new Promise<never>(() => {});
const tick = () => new Promise((resolve) => setImmediate(resolve));

const READ_FAILED = "Couldn't read usage limits from T3 Code right now. Try again shortly.";
const LIVE_WARNING = "Live limits could not be read; showing what T3's provider config last recorded.";
const CONFIG_WARNING = "Provider config could not be read; some accounts, names or windows may be missing.";

/** The tool as a Bot with its own bearer calls it, unless a test passes another caller. */
const make = (over: Partial<UsageLimitsToolsDeps> = {}) => {
  const tools = createUsageLimitsTools({
    readProviderUsageLimits: async () => LIMITS, readProviderConfig: async () => CONFIG,
    maskText: (text) => text, getTimeZone: async () => "America/New_York", timeoutMs: 1_000, ...over,
  });
  return {
    clearCache: tools.clearCache,
    call: (name: string, args?: unknown, context: { auth?: McpAuth } = { auth: { botSlug: "alpha", legacy: false } }) => tools.call(name, args, context),
  };
};
const textOf = (result: ToolResult) => result.content[0]!.text;
const body = (result: ToolResult) => { assert.ok(!result.isError, textOf(result)); return JSON.parse(textOf(result)); };
const byId = (out: any, id: string) => out.providers.find((provider: any) => provider.id === id);
/** One config account with the given name and reason, as the tool shows it. */
const shown = async (over: { name?: string; reason?: string; id?: string; driver?: string; window?: object }, maskText = (text: string) => text) => {
  const provider = {
    instanceId: over.id ?? "one", driver: over.driver ?? "codex", displayName: over.name ?? "One",
    usageLimits: over.reason === undefined ? { windows: [{ ...weekly(5), ...over.window }] } : { windows: [], unavailable: { reason: over.reason } },
  };
  return body(await make({ maskText, readProviderUsageLimits: async () => [], readProviderConfig: async () => ({ providers: [provider] }) }).call("usage_limits")).providers[0];
};

test("the tool is read-only, with every argument optional", () => {
  assert.equal(USAGE_LIMITS_MCP_TOOLS.length, 1);
  const tool = USAGE_LIMITS_MCP_TOOLS[0]!;
  assert.equal(tool.name, "usage_limits");
  assert.deepEqual(tool.annotations, { readOnlyHint: true });
  assert.deepEqual(tool.inputSchema.properties.lab.enum, ["all", "anthropic", "openai", "google", "xai", "other"]);
  assert.equal(tool.inputSchema.properties.refresh.type, "boolean");
  assert.ok(!("required" in tool.inputSchema));
});

test("merges live limits with provider config and returns only the listed fields", async () => {
  const out = body(await make().call("usage_limits"));
  assert.deepEqual(Object.keys(out), ["updatedAt", "timeZone", "lab", "providerCount", "providers"]);
  assert.equal(out.timeZone, "America/New_York");
  assert.equal(out.lab, "all");
  assert.equal(out.providerCount, 4);
  assert.equal(byId(out, "off"), undefined, "disabled accounts stay out");
  const { windows, ...claude } = byId(out, "claude-main");
  assert.deepEqual(claude, {
    id: "claude-main", name: "Claude", lab: "anthropic", driver: "claudeAgent", checkedAt: T,
    unavailable: false, unavailableReason: null, resetCredits: 2,
  });
  // Live numbers win over config; a window only config has is kept.
  assert.deepEqual(windows.map((win: any) => [win.id, win.kind, win.usedPercent, win.remainingPercent]), [
    ["session", "session", 42, 58], ["weekly", "weekly", 66.67, 33.33], ["weekly-opus", "weekly", 33.33, 66.67],
  ]);
  assert.deepEqual(windows[1], {
    id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 66.67, remainingPercent: 33.33,
    resetsAt: RESET_WEEK, startsAt: null, windowDays: 7,
  });
  assert.equal(byId(out, "codex").windows[0].remainingPercent, 0);
  assert.equal(byId(out, "agy").windows[0].remainingPercent, 100);
});

test("shows the same accounts and windows as the Usage dashboard", async () => {
  const readers = { readProviderUsageLimits: async () => LIMITS, readProviderConfig: async () => CONFIG };
  const dashboard = await createUsageDashboardRoutes({
    ...readers,
    readUsageRows: async () => ({ since: "2026-12-16", until: "2026-12-22", timeZone: "UTC", ledgerSince: "2026-12-01", days: [], rows: [] }),
  }).buildPayload({ lab: "all", days: 7 });
  const pick = (providers: any[]) => providers.map((p) => [p.id, p.lab, p.windows.map((w: any) => [w.id, w.usedPercent, w.resetsAt])]);
  assert.deepEqual(pick(body(await make(readers).call("usage_limits")).providers), pick(dashboard.providers));
});

test("filters by lab", async () => {
  for (const [lab, ids] of [["anthropic", ["claude-main"]], ["openai", ["codex"]], ["google", ["agy"]], ["xai", ["grok"]], ["other", []]] as const) {
    const out = body(await make().call("usage_limits", { lab }));
    assert.equal(out.lab, lab);
    assert.equal(out.providerCount, ids.length);
    assert.deepEqual(out.providers.map((provider: any) => provider.id), ids);
  }
});

test("never returns config blobs, credentials, links or emails", async () => {
  const text = textOf(await make().call("usage_limits"));
  assert.doesNotMatch(text, /TOPSECRET|https?:|me@example\.com|external|apiKey|env/);
  assert.equal(byId(JSON.parse(text), "grok").unavailableReason, "unknown");
});

test("unavailableReason is one of T3's codes, and never any other upstream text", async () => {
  for (const code of ["unsupported", "probeFailed"]) {
    assert.equal((await shown({ reason: code })).unavailableReason, code);
    assert.equal((await shown({ reason: ` ${code}\n` })).unavailableReason, code, "the parser trims it");
  }
  for (const reason of [
    "192.168.1.20:8317", "10.0.0.5", "connect ECONNREFUSED 10.0.0.5:8317", "[::1]:8080", "::1", "fe80::1%eth0", "2001:db8::8a2e:370:7334", "::ffff:10.0.0.5",
    "hub.internal.example.com", "my-host.local:3000", "my-host.local", "buildbox", "nas-01", "BUILD_SERVER", "getaddrinfo ENOTFOUND buildbox", "0x0a000005", "167772165",
    "https://hub.example.test/v0?key=abc", "file:///etc/passwd", "/home/me/.codex/auth.json", "C:\\Users\\me\\auth.json", "\\\\nas\\share",
    "me@example.com", "hunter2", "Sign in again", "probeFailed at buildbox", "probeFailed\nbuildbox", "probeFailed:10.0.0.5", "PROBEFAILED", "probeFailed\u200b",
    "constructor", "__proto__", "[REDACTED]",
  ]) {
    assert.equal((await shown({ reason })).unavailableReason, "unknown", reason);
  }
  for (const reason of ["", "  "]) assert.equal((await shown({ reason })).unavailableReason, null, "T3 gave no reason");
  assert.equal((await shown({ reason: "buildbox" })).unavailable, true, "the account still reads as unavailable");
});

test("hides links and emails in any text field and keeps ordinary names", async () => {
  for (const [input, expected] of [
    ["Claude (me@example.com)", "Claude [email]"],
    ["mailto:me@mail.example.co.uk now", "[email] now"],
    ["claude.ai/login?token=abc", "[link]"],
    ["hub.example.test:8317 refused", "[link] refused"],
    ["HTTPS://X.TEST/a b", "[link] b"],
    ["GPT-6.1 5h/7d", "GPT-6.1 5h/7d"],
    ["claude@work", "claude@work"],
    ["CLIProxyAPI \u00b7 Codex \u00b7 pro 2", "CLIProxyAPI \u00b7 Codex \u00b7 pro 2"],
    ["  two\n lines\t", "two lines"],
  ] as const) {
    assert.equal((await shown({ name: input })).name, expected, input);
  }
});

test("masks secrets the gateway knows in every text field, before anything is cut", async () => {
  const secret = "plain words Vault secret 42"; // No pattern recognizes it, and it holds spaces.
  const { maskText } = createGatewaySecretMasker({ env: null, extraSecrets: [secret] });
  const account = await shown({ id: `id ${secret}`, name: `Name ${secret}`, driver: `d ${secret}`, window: { id: `w ${secret}`, label: `L ${secret}` } }, maskText);
  assert.deepEqual([account.id, account.name, account.driver, account.windows[0].id, account.windows[0].label],
    ["id [REDACTED]", "Name [REDACTED]", "d [REDACTED]", "w [REDACTED]", "L [REDACTED]"]);

  // Across the 200 character cut, and across the source limit behind text that collapses to nothing.
  for (const prefix of ["x".repeat(190), " ".repeat(USAGE_LIMITS_MAX_SOURCE_CHARS - 10)]) {
    const { name } = await shown({ name: `a${prefix}${secret}` }, maskText);
    assert.doesNotMatch(name, /plain/);
    assert.ok(name.length <= 200);
  }

  const lines: string[] = [];
  await make({ maskText, log: (line) => lines.push(line), readProviderConfig: async () => { throw new Error(`refused ${secret}`); } }).call("usage_limits");
  assert.match(lines.join("\n"), /provider config read failed: refused \[REDACTED\]/);
});

test("hostile text is cleaned in linear time", async () => {
  const { maskText } = createGatewaySecretMasker({ env: null, extraSecrets: ["a-known-secret"] });
  const units = ["a", "a.", "a@", "!@!.", "a@a.", "a.aa", "a+", "eyJ-", "://", " ", "-----BEGIN PRIVATE KEY-----", "password", "https://a:"];
  const started = performance.now();
  for (const unit of units) {
    for (const length of [USAGE_LIMITS_MAX_SOURCE_CHARS, 100_000, 1_000_000]) {
      const text = `x${unit.repeat(Math.ceil(length / unit.length))}`.slice(0, length - 1) + "x";
      const { name } = await shown({ name: text }, maskText);
      assert.ok(name.length <= 200);
      if (length > USAGE_LIMITS_MAX_SOURCE_CHARS) assert.equal(name, "[too long to show]");
      assert.equal((await shown({ reason: text }, maskText)).unavailableReason, "unknown");
    }
  }
  // A few milliseconds in practice. A quadratic pattern on the long inputs takes minutes.
  assert.ok(performance.now() - started < 5_000);
});

test("drops windows without a usable percentage", async () => {
  const windows = [Number.NaN, Infinity, -Infinity, -1, 101, "50", null, undefined, 12.5].map((usedPercent, i) => ({ ...weekly(usedPercent), id: `w${i}` }));
  const out = body(await make({
    readProviderUsageLimits: async () => [{ instanceId: "codex", window: "weekly", usedPercent: Number.NaN }],
    readProviderConfig: async () => ({ providers: [{ instanceId: "codex", driver: "codex", displayName: "Codex", usageLimits: { windows } }] }),
  }).call("usage_limits"));
  assert.deepEqual(out.providers[0].windows.map((win: any) => [win.id, win.usedPercent, win.remainingPercent]), [["w8", 12.5, 87.5]]);
});

test("caches reads for the TTL, shares overlapping ones, and refresh asks again", async () => {
  let clock = Date.parse(T);
  const reads = { limits: 0, config: 0 };
  const { call } = make({
    now: () => clock,
    readProviderUsageLimits: async () => { reads.limits++; return LIMITS; },
    readProviderConfig: async () => { reads.config++; return CONFIG; },
  });
  await Promise.all([call("usage_limits"), call("usage_limits", { lab: "openai" }), call("usage_limits")]);
  assert.deepEqual(reads, { limits: 1, config: 1 });
  clock += USAGE_LIMITS_CACHE_TTL_MS - 1;
  assert.equal(body(await call("usage_limits", { refresh: false })).updatedAt, T, "a cached answer keeps its own time");
  assert.deepEqual(reads, { limits: 1, config: 1 });
  clock += 1;
  assert.equal(body(await call("usage_limits")).updatedAt, new Date(clock).toISOString());
  assert.deepEqual(reads, { limits: 2, config: 2 });
  await call("usage_limits", { refresh: true });
  assert.deepEqual(reads, { limits: 3, config: 3 });
  await call("usage_limits");
  assert.deepEqual(reads, { limits: 3, config: 3 });
});

test("a refresh right after another one gets its answer, with its own time, until the floor has passed", async () => {
  const start = Date.parse(T);
  let clock = start;
  const reads = { limits: 0, config: 0 };
  const { call } = make({
    now: () => clock,
    readProviderUsageLimits: async () => { reads.limits++; return LIMITS; },
    readProviderConfig: async () => { reads.config++; return CONFIG; },
  });
  const refreshedAt = async () => body(await call("usage_limits", { refresh: true })).updatedAt;
  await call("usage_limits");
  assert.equal(await refreshedAt(), T);
  assert.deepEqual(reads, { limits: 2, config: 2 }, "an ordinary read does not hold a refresh back");
  // A loop that refreshes every 100 ms, with ordinary calls in between.
  for (clock = start; clock < start + USAGE_LIMITS_REFRESH_FLOOR_MS; clock += 100) {
    assert.equal(await refreshedAt(), T, "a repeated answer keeps its own time");
    await call("usage_limits");
  }
  clock = start + USAGE_LIMITS_REFRESH_FLOOR_MS - 1;
  assert.equal(await refreshedAt(), T);
  assert.deepEqual(reads, { limits: 2, config: 2 });
  clock += 1;
  assert.equal(await refreshedAt(), new Date(clock).toISOString(), "repeated answers do not extend the floor");
  assert.deepEqual(reads, { limits: 3, config: 3 });
  // The computer's clock was set back an hour.
  clock -= 3_600_000;
  assert.equal(await refreshedAt(), new Date(clock).toISOString());
  assert.deepEqual(reads, { limits: 4, config: 4 });
});

test("a failed refresh starts the floor too, whichever source failed, and ordinary calls still ask again", async () => {
  const start = Date.parse(T);
  const cases = [
    { name: "live", limitsFail: true, configFail: false, warnings: [LIVE_WARNING] },
    { name: "config", limitsFail: false, configFail: true, warnings: [CONFIG_WARNING] },
    { name: "both", limitsFail: true, configFail: true, warnings: null },
  ];
  for (const { name, limitsFail, configFail, warnings } of cases) {
    // What ends the floor: time, or a new T3 token.
    for (const recovery of ["time", "token"]) {
      const label = `${name} failed, then ${recovery}`;
      let clock = start;
      let down = true;
      const reads = { limits: 0, config: 0 };
      const { call, clearCache } = make({
        now: () => clock,
        readProviderUsageLimits: async () => { reads.limits++; return down && limitsFail ? boom() : LIMITS; },
        readProviderConfig: async () => { reads.config++; return down && configFail ? { providers: null } : CONFIG; },
      });
      const refresh = () => call("usage_limits", { refresh: true });
      const first = await refresh();
      if (warnings) {
        assert.deepEqual(body(first).warnings, warnings, label);
        assert.equal(body(first).updatedAt, T, label);
      } else {
        assert.equal(first.isError, true, label);
        assert.equal(textOf(first), READ_FAILED, label);
      }
      for (let i = 1; i < 30; i++) {
        clock = start + i * 100;
        assert.deepEqual(await refresh(), first, label);
      }
      assert.deepEqual(reads, { limits: 1, config: 1 }, `${label}: 30 refreshes ask T3 once`);

      // T3 is back, still inside the floor: a refresh repeats its result, an ordinary call asks for what failed.
      down = false;
      clock = start + USAGE_LIMITS_REFRESH_FLOOR_MS - 1;
      assert.deepEqual(await refresh(), first, label);
      const ordinary = body(await call("usage_limits"));
      assert.equal(ordinary.warnings, undefined, label);
      assert.equal(ordinary.providerCount, 4, label);
      const asked = { limits: limitsFail ? 2 : 1, config: configFail ? 2 : 1 };
      assert.deepEqual(reads, asked, label);

      if (recovery === "time") clock += 1;
      else clearCache();
      const recovered = body(await refresh());
      assert.equal(recovered.warnings, undefined, label);
      assert.equal(recovered.providerCount, 4, label);
      assert.equal(recovered.updatedAt, new Date(clock).toISOString(), label);
      assert.deepEqual(reads, { limits: asked.limits + 1, config: asked.config + 1 }, label);
    }
  }
});

test("the floor starts when the whole refresh is done, and refreshes until then join it", async () => {
  let clock = Date.parse(T);
  let limitsReads = 0;
  const gates: Array<(value: unknown) => void> = [];
  const { call } = make({
    now: () => clock,
    readProviderUsageLimits: async () => { limitsReads++; return boom(); },
    readProviderConfig: () => new Promise((resolve) => gates.push(resolve)),
  });
  const refresh = () => call("usage_limits", { refresh: true });
  const first = refresh(); await tick();
  // The live read failed at once; the config read takes longer than the floor.
  clock += USAGE_LIMITS_REFRESH_FLOOR_MS + 1;
  const joined = refresh(); await tick();
  assert.deepEqual([limitsReads, gates.length], [1, 1]);
  gates[0]!(CONFIG);
  assert.deepEqual(await joined, await first);
  clock += USAGE_LIMITS_REFRESH_FLOOR_MS - 1;
  assert.deepEqual(await refresh(), await first);
  assert.deepEqual([limitsReads, gates.length], [1, 1]);
  clock += 1;
  const next = refresh(); await tick();
  assert.deepEqual([limitsReads, gates.length], [2, 2]);
  gates[1]!(CONFIG);
  await next;
});

test("a refresh is not done until its timezone lookup is, and refreshes until then join it", async () => {
  let clock = Date.parse(T);
  const reads = { limits: 0, config: 0, zone: 0 };
  let zoneReady = (_zone: string) => {};
  const { call } = make({
    now: () => clock,
    readProviderUsageLimits: async () => { reads.limits++; return LIMITS; },
    readProviderConfig: async () => { reads.config++; return CONFIG; },
    getTimeZone: () => (reads.zone++ === 0 ? new Promise((resolve) => { zoneReady = resolve; }) : Promise.resolve("UTC")),
  });
  const refresh = () => call("usage_limits", { refresh: true });
  const first = refresh(); await tick();
  // Both sources answered at once; reading the settings takes longer than the floor.
  clock += USAGE_LIMITS_REFRESH_FLOOR_MS + 100;
  const joined = refresh(); await tick();
  zoneReady("America/New_York");
  assert.equal(body(await first).updatedAt, T);
  assert.deepEqual(await joined, await first);
  assert.deepEqual(await refresh(), await first, "an immediate retry repeats the answer");
  clock += USAGE_LIMITS_REFRESH_FLOOR_MS - 1;
  assert.deepEqual(await refresh(), await first);
  assert.deepEqual(reads, { limits: 1, config: 1, zone: 1 });
  clock += 1;
  assert.equal(body(await refresh()).timeZone, "UTC");
  assert.deepEqual(reads, { limits: 2, config: 2, zone: 2 });
});

test("a refresh during which the clock was set back is never repeated", async () => {
  const start = Date.parse(T);
  // The clock goes back after the live limits arrived: before the config read fails, or during the timezone lookup.
  for (const during of ["config", "timezone"]) {
    let clock = start;
    const reads = { limits: 0, config: 0 };
    let configFails = (_error: Error) => {};
    let zoneReady = (_zone: string) => {};
    const { call } = make({
      now: () => clock,
      readProviderUsageLimits: async () => { reads.limits++; return LIMITS; },
      readProviderConfig: () => (reads.config++ === 0 ? new Promise((_resolve, reject) => { configFails = reject; }) : Promise.resolve(CONFIG)),
      getTimeZone: () => (reads.config < 2 ? new Promise((resolve) => { zoneReady = resolve; }) : Promise.resolve("UTC")),
    });
    const refresh = () => call("usage_limits", { refresh: true });
    const first = refresh(); await tick();
    if (during === "config") clock = start - 60_000;
    configFails(new Error("nope")); await tick();
    clock = start - 60_000;
    zoneReady("UTC");
    assert.deepEqual(body(await first).warnings, [CONFIG_WARNING], during);
    clock += 100;
    const next = body(await refresh());
    assert.deepEqual(reads, { limits: 2, config: 2 }, during);
    assert.equal(next.updatedAt, new Date(clock).toISOString(), `${during}: not a time still to come`);
    assert.equal(next.warnings, undefined, during);
    // The clean refresh starts the floor as usual.
    assert.deepEqual(body(await refresh()), next, during);
    assert.deepEqual(reads, { limits: 2, config: 2 }, during);
  }
});

test("setting the clock back drops the cache and the floor for good", async () => {
  const start = Date.parse(T);
  for (const live of [async () => LIMITS, boom]) {
    let clock = start;
    let configReads = 0;
    const { call } = make({ now: () => clock, readProviderUsageLimits: live, readProviderConfig: async () => { configReads++; return CONFIG; } });
    const refresh = () => call("usage_limits", { refresh: true });
    await refresh();
    clock = start - 60_000;
    await call("usage_limits");
    assert.equal(configReads, 2, "the cached answer is from later than now");
    // Back at the time of the first refresh, a minute after it: that result must not look new again.
    clock = start;
    assert.equal(body(await refresh()).updatedAt, T);
    assert.equal(configReads, 3);
    clock = start - 1;
    await refresh();
    assert.equal(configReads, 4, "a refresh right after the clock went back asks again");
  }
});

test("a new T3 token ends the floor at once", async () => {
  const gates: Array<(value: unknown) => void> = [];
  const { call, clearCache } = make({
    now: () => Date.parse(T), // Never leaves the floor.
    readProviderConfig: async () => ({}), readProviderUsageLimits: () => new Promise((resolve) => gates.push(resolve)),
  });
  const row = (usedPercent: number) => [{ instanceId: "codex", window: "weekly", usedPercent }];
  const used = async (result: Promise<ToolResult>) => body(await result).providers[0].windows[0].usedPercent;
  const refresh = () => call("usage_limits", { refresh: true });
  const first = refresh(); await tick();
  gates[0]!(row(10));
  assert.equal(await used(first), 10);
  assert.equal(await used(refresh()), 10);
  assert.equal(gates.length, 1);

  clearCache();
  const underWay = refresh(); await tick();
  assert.equal(gates.length, 2);
  // Another token while that refresh is still running: its late answer starts no floor for the new one.
  clearCache();
  gates[1]!(row(20));
  assert.equal(await used(underWay), 20);
  const next = refresh(); await tick();
  assert.equal(gates.length, 3);
  gates[2]!(row(30));
  assert.equal(await used(next), 30);
  assert.equal(await used(refresh()), 30);
  assert.equal(gates.length, 3);

  // The same when the late answer is a failure.
  clearCache();
  const failing = refresh(); await tick();
  clearCache();
  gates[3]!(null);
  assert.equal((await failing).isError, true);
  const last = refresh(); await tick();
  assert.equal(gates.length, 5);
  gates[4]!(row(40));
  assert.equal(await used(last), 40);
});

test("an older slow read never replaces a refreshed one", async () => {
  const gates: Array<(value: unknown) => void> = [];
  const { call } = make({ readProviderConfig: async () => ({}), readProviderUsageLimits: () => new Promise((resolve) => gates.push(resolve)) });
  const row = (usedPercent: number) => [{ instanceId: "codex", window: "weekly", usedPercent }];
  const used = async (result: Promise<ToolResult>) => body(await result).providers[0].windows[0].usedPercent;
  const old = call("usage_limits"); await tick();
  const fresh = call("usage_limits", { refresh: true }); await tick();
  const joined = call("usage_limits"); await tick();
  assert.equal(gates.length, 2, "a plain call joins the refresh already under way");
  gates[1]!(row(20));
  assert.equal(await used(fresh), 20);
  assert.equal(await used(joined), 20);
  gates[0]!(row(10));
  assert.equal(await used(old), 10);
  assert.equal(await used(call("usage_limits")), 20);
  assert.equal(gates.length, 2);
});

test("overlapping refreshes share one read", async () => {
  const gates = { limits: [] as Array<(value: unknown) => void>, config: [] as Array<(value: unknown) => void> };
  let clock = Date.parse(T);
  const { call } = make({
    now: () => clock,
    readProviderUsageLimits: () => new Promise((resolve) => gates.limits.push(resolve)),
    readProviderConfig: () => new Promise((resolve) => gates.config.push(resolve)),
  });
  const reads = () => [gates.limits.length, gates.config.length];
  const row = (usedPercent: number) => [{ instanceId: "codex", window: "weekly", usedPercent }];
  const used = async (result: Promise<ToolResult>) => body(await result).providers[0].windows[0].usedPercent;
  const refresh = () => call("usage_limits", { refresh: true });

  const first = [refresh(), refresh(), refresh()]; await tick();
  assert.deepEqual(reads(), [1, 1]);
  gates.limits[0]!(row(20)); gates.config[0]!({});
  assert.deepEqual(await Promise.all(first.map(used)), [20, 20, 20]);

  // A finished refresh is not joined: past the floor, the next one asks again.
  clock += USAGE_LIMITS_REFRESH_FLOOR_MS;
  const second = refresh(); await tick();
  assert.deepEqual(reads(), [2, 2]);
  gates.limits[1]!(row(30)); gates.config[1]!({});
  assert.equal(await used(second), 30);
});

test("a refresh replaces an ordinary read under way, and later refreshes join it", async () => {
  const gates: Array<(value: unknown) => void> = [];
  const { call } = make({ readProviderConfig: async () => ({}), readProviderUsageLimits: () => new Promise((resolve) => gates.push(resolve)) });
  const row = (usedPercent: number) => [{ instanceId: "codex", window: "weekly", usedPercent }];
  const used = async (result: Promise<ToolResult>) => body(await result).providers[0].windows[0].usedPercent;
  const ordinary = call("usage_limits"); await tick();
  const refreshes = [1, 2, 3].map(() => call("usage_limits", { refresh: true })); await tick();
  assert.equal(gates.length, 2);
  gates[1]!(row(20));
  assert.deepEqual(await Promise.all(refreshes.map(used)), [20, 20, 20]);
  gates[0]!(row(10));
  assert.equal(await used(ordinary), 10);
  assert.equal(await used(call("usage_limits")), 20, "the slower ordinary read did not win");
  assert.equal(gates.length, 2);
});

test("a failed refresh drops the older cached numbers for good", async () => {
  let live: () => Promise<unknown> = async () => [{ instanceId: "codex", window: "weekly", usedPercent: 10 }];
  const { call } = make({
    now: () => Date.parse(T), // Never leaves the cache window.
    readProviderUsageLimits: () => live(),
    readProviderConfig: async () => ({ providers: [{ instanceId: "codex", driver: "codex", usageLimits: { windows: [weekly(30)] } }] }),
  });
  const read = async (args = {}) => {
    const out = body(await call("usage_limits", args));
    return [out.providers[0].windows[0].usedPercent, out.warnings];
  };
  assert.deepEqual(await read(), [10, undefined]);
  live = boom;
  assert.deepEqual(await read({ refresh: true }), [30, [LIVE_WARNING]]);
  assert.deepEqual(await read(), [30, [LIVE_WARNING]], "not the 10% from before the refresh");
  live = async () => [{ instanceId: "codex", window: "weekly", usedPercent: 40 }];
  assert.deepEqual(await read(), [40, undefined]);
});

test("a new T3 token drops cached answers and reads still under way", async () => {
  const gates: Array<(value: unknown) => void> = [];
  const { call, clearCache } = make({ readProviderConfig: async () => ({}), readProviderUsageLimits: () => new Promise((resolve) => gates.push(resolve)) });
  const old = call("usage_limits"); await tick();
  clearCache();
  gates[0]!(LIMITS); await old;
  const next = call("usage_limits"); await tick();
  assert.equal(gates.length, 2, "the old machine's late answer was not cached");
  gates[1]!(LIMITS); await next;
  clearCache();
  void call("usage_limits"); await tick();
  assert.equal(gates.length, 3);
  gates[2]!(LIMITS);
});

test("nothing to read yet is an error and is asked again on the next call", async () => {
  let connected = false;
  const { call } = make({ readProviderUsageLimits: async () => (connected ? LIMITS : null), readProviderConfig: async () => (connected ? CONFIG : null) });
  const before = await call("usage_limits");
  assert.equal(before.isError, true);
  assert.equal(textOf(before), READ_FAILED);
  connected = true;
  assert.equal(body(await call("usage_limits")).providerCount, 4);
});

test("a T3 without the live RPC answers from config, without a warning or a log line per call", async () => {
  const lines: string[] = [];
  const unsupported = async () => { throw new T3FeatureUnsupportedError("providerUsageLimits"); };
  const out = body(await make({ readProviderUsageLimits: unsupported, log: (line) => lines.push(line) }).call("usage_limits"));
  assert.equal(byId(out, "claude-main").windows[0].usedPercent, 10);
  assert.equal(out.warnings, undefined);
  assert.deepEqual(lines, ["usage_limits: alpha read 4 provider(s) (all)"]);
});

test("one failed source still answers, with a warning, and is asked again", async () => {
  let reads = 0;
  const lines: string[] = [];
  const { call } = make({ log: (line) => lines.push(line), readProviderUsageLimits: async () => (reads++ ? LIMITS : boom()) });
  const partial = body(await call("usage_limits"));
  assert.equal(byId(partial, "claude-main").windows[0].usedPercent, 10);
  assert.deepEqual(partial.warnings, [LIVE_WARNING]);
  assert.match(lines[0]!, /live limits read failed: nope \[link\]/);
  assert.doesNotMatch(lines.join("\n") + JSON.stringify(partial), /TOPSECRET/);
  const again = body(await call("usage_limits"));
  assert.equal(byId(again, "claude-main").windows[0].usedPercent, 42);
  assert.equal(again.warnings, undefined);

  const noConfig = body(await make({ readProviderConfig: boom }).call("usage_limits"));
  assert.equal(noConfig.providerCount, 3);
  assert.equal(byId(noConfig, "claude-main").windows.length, 2);
  assert.deepEqual(noConfig.warnings, [CONFIG_WARNING]);
});

test("a source that resolves to nothing counts as unread and is not cached", async () => {
  for (const nothing of [null, undefined, "", 0]) {
    let reads = 0;
    const { call } = make({ readProviderConfig: async () => (reads++ ? CONFIG : nothing) });
    const partial = body(await call("usage_limits"));
    assert.equal(partial.providerCount, 3);
    assert.deepEqual(partial.warnings, [CONFIG_WARNING]);
    const again = body(await call("usage_limits"));
    assert.equal(again.providerCount, 4);
    assert.equal(again.warnings, undefined);

    const noLive = body(await make({ readProviderUsageLimits: async () => nothing }).call("usage_limits"));
    assert.equal(byId(noLive, "claude-main").windows[0].usedPercent, 10);
    assert.deepEqual(noLive.warnings, [LIVE_WARNING]);
  }
});

test("a hung source or settings read never hangs the tool", async () => {
  const slowConfig = body(await make({ timeoutMs: 30, readProviderConfig: hang }).call("usage_limits"));
  assert.equal(slowConfig.providerCount, 3);
  assert.equal(slowConfig.warnings.length, 1);
  const slowZone = body(await make({ timeoutMs: 30, getTimeZone: hang }).call("usage_limits"));
  assert.equal(slowZone.providerCount, 4);
  assert.equal(slowZone.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal(slowZone.warnings, undefined);
});

test("falls back to the host timezone", async () => {
  const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
  for (const getTimeZone of [undefined, boom, async () => " ", () => { throw new Error("sync"); }]) {
    assert.equal(body(await make({ getTimeZone }).call("usage_limits")).timeZone, host);
  }
});

test("a failed read with no accounts to show is an error, not an empty list", async () => {
  const nothing = async () => null;
  const unsupported = async () => { throw new T3FeatureUnsupportedError("providerUsageLimits"); };
  for (const [limits, config] of [
    [boom, boom], [boom, nothing], [nothing, boom], [nothing, nothing], [async () => [], nothing], [async () => ({ limits: [] }), nothing],
    [unsupported, nothing], [async () => [], boom], [boom, async () => ({ providers: [] })],
  ]) {
    const result = await make({ readProviderUsageLimits: limits, readProviderConfig: config }).call("usage_limits");
    assert.equal(result.isError, true);
    assert.equal(textOf(result), READ_FAILED);
  }
  assert.equal(body(await make({ readProviderUsageLimits: async () => [], readProviderConfig: async () => ({ providers: [] }) }).call("usage_limits")).providerCount, 0);
});

test("a malformed T3 config is a failed read, even when OpenCode Go answers, and the next call recovers", async () => {
  const unsupported = async () => { throw new T3FeatureUnsupportedError("providerUsageLimits"); };
  const opencode = JSON.stringify({ data: { go: { weekly: { percent: 7, resetsAt: Date.parse(RESET_WEEK) } } } });
  for (const malformed of ["starting", 42, true, [], CONFIG.providers, {}, { providers: null }, { providers: { codex: {} } }]) {
    let answer: unknown = malformed;
    let configReads = 0;
    // A T3 without the config stream, read and merged the way the gateway does it.
    const client = {
      stream: () => { throw new Error("Unsupported request subscribeServerConfig"); },
      call: async () => { configReads++; return answer; },
    } as unknown as Parameters<typeof readConfigWithHubLimits>[0];
    const readOpencodeLimits = createOpencodeLimitsReader({ runner: async () => opencode });
    const { call } = make({
      now: () => Date.parse(T), // Never leaves the cache window.
      readProviderUsageLimits: unsupported,
      readProviderConfig: async () => {
        const [config, row] = await Promise.all([readConfigWithHubLimits(client), readOpencodeLimits()]);
        return mergeOpencodeLimits(config, row);
      },
    });
    const label = JSON.stringify(malformed);
    const failed = await call("usage_limits", { lab: "openai" });
    assert.equal(failed.isError, true, label);
    assert.equal(textOf(failed), READ_FAILED, label);

    answer = CONFIG;
    const recovered = body(await call("usage_limits", { lab: "openai" }));
    assert.deepEqual(recovered.providers.map((p: any) => [p.id, p.windows[0].usedPercent]), [["codex", 5]], label);
    assert.equal(recovered.warnings, undefined);
    assert.equal(byId(body(await call("usage_limits")), "opencode").windows[0].usedPercent, 7, "a good config still gets the OpenCode row");
    assert.equal(configReads, 2, "only the good config was cached");
  }
});

/** A bad config off T3's stream, with OpenCode Go answering: the first call fails and the next one recovers. */
async function assertStreamRecovery(frames: (config: object, sources: unknown[]) => unknown[]) {
  const opencode = JSON.stringify({ data: { go: { weekly: { percent: 7, resetsAt: Date.parse(RESET_WEEK) } } } });
  const hub = [{
    id: "hub-local",
    kind: "cliproxy",
    accounts: [{ id: "hub-account", driver: "claudeAgent", usageLimits: { checkedAt: T, windows: [{ id: "weekly", label: "Weekly", usedPercent: 42, resetsAt: RESET_WEEK }] } }],
  }];
  for (const sources of [[], hub]) {
    let config: object = { providers: null };
    let streams = 0;
    const client = {
      stream: (_tag: string, _input: object, emit: (frame: unknown) => void) => {
        streams++;
        for (const frame of frames(config, sources)) emit(frame);
        return { done: new Promise(() => {}), cancel() {} };
      },
      call: async () => { throw new Error("the stream answered, so nothing else is read"); },
    } as unknown as Parameters<typeof readConfigWithHubLimits>[0];
    const readOpencodeLimits = createOpencodeLimitsReader({ runner: async () => opencode });
    const { call } = make({
      now: () => Date.parse(T), // Never leaves the cache window.
      readProviderUsageLimits: async () => { throw new T3FeatureUnsupportedError("providerUsageLimits"); },
      readProviderConfig: async () => {
        const [read, row] = await Promise.all([readConfigWithHubLimits(client), readOpencodeLimits()]);
        return mergeOpencodeLimits(read, row);
      },
    });
    const label = `${sources.length} hub sources`;
    const failed = await call("usage_limits", { lab: "openai" });
    assert.equal(failed.isError, true, label);
    assert.equal(textOf(failed), READ_FAILED, label);

    config = CONFIG;
    const recovered = body(await call("usage_limits", { lab: "openai" }));
    assert.deepEqual(recovered.providers.map((p: any) => [p.id, p.windows[0].usedPercent]), [["codex", 5]], label);
    assert.equal(recovered.warnings, undefined, label);
    const all = body(await call("usage_limits")).providers;
    assert.equal(all.filter((p: any) => p.id.startsWith("hub-")).length, sources.length, "a good config still gets the hub rows");
    assert.equal(streams, 2, "only the good config was cached");
  }
}

test("a malformed config snapshot that carries hub sources is a failed read, and the next call recovers", async () => {
  await assertStreamRecovery((config, sources) => [
    { type: "snapshot", config: { ...config, usageLimitSources: sources } },
  ]);
});

test("a malformed config snapshot followed by a hub sources frame is a failed read, and the next call recovers", async () => {
  await assertStreamRecovery((config, sources) => [
    { type: "snapshot", config },
    { type: "usageLimitSourcesUpdated", payload: { sources } },
  ]);
});

test("every time is UTC, whatever offset the source wrote", async () => {
  const at = "2026-12-22T14:00:00-05:00";
  const out = body(await make({
    readProviderUsageLimits: async () => [{ instanceId: "codex", window: "session", usedPercent: 5, resetsAt: at }],
    readProviderConfig: async () => ({ providers: [{ instanceId: "codex", driver: "codex", usageLimits: {
      checkedAt: "2026-12-22T20:30:00+01:30", windows: [{ ...weekly(5), startsAt: at, resetsAt: "not a time" }],
    } }] }),
  }).call("usage_limits"));
  const [codex] = out.providers;
  assert.equal(codex.checkedAt, "2026-12-22T19:00:00.000Z");
  assert.deepEqual(codex.windows.map((win: any) => [win.id, win.startsAt, win.resetsAt]), [
    ["session", null, "2026-12-22T19:00:00.000Z"], ["weekly", "2026-12-22T19:00:00.000Z", null],
  ]);
});

test("only a Bot's own bearer can read limits", async () => {
  let reads = 0;
  const count = async () => { reads++; return null; };
  const { call } = make({ readProviderUsageLimits: count, readProviderConfig: count });
  for (const context of [{}, { auth: { botSlug: null, legacy: true } }, { auth: { botSlug: null, legacy: false } }, { auth: { botSlug: "alpha", legacy: true } }]) {
    const refused = await call("usage_limits", {}, context);
    assert.equal(refused.isError, true);
    assert.equal(textOf(refused), "usage_limits requires a Bot's own MCP credentials.");
  }
  assert.equal(reads, 0);
});

test("an unexpected failure answers without its text", async () => {
  const lines: string[] = [];
  const result = await make({ maskText: () => { throw new Error("TOPSECRET"); }, log: (line) => lines.push(line) }).call("usage_limits");
  assert.equal(result.isError, true);
  assert.doesNotMatch(textOf(result) + lines.join("\n"), /TOPSECRET/);
});

test("rejects unknown tools and bad arguments before asking T3", async () => {
  let reads = 0;
  const count = async () => { reads++; return null; };
  const { call } = make({ readProviderUsageLimits: count, readProviderConfig: count, getTimeZone: async () => { reads++; return "UTC"; } });
  assert.equal(textOf(await call("nope")), "Unknown tool nope");
  for (const args of [{ lab: "meta" }, { lab: 7 }, { lab: ["openai"] }, { refresh: "yes" }, { refresh: 1 }, "openai", 7, true, [], [{ lab: "openai" }], null]) {
    assert.equal((await call("usage_limits", args)).isError, true, JSON.stringify(args));
  }
  assert.equal(reads, 0);
  // Clients that send every optional argument use null for "not given".
  assert.equal(body(await make().call("usage_limits", { lab: null, refresh: null })).lab, "all");
});

test("the gateway's MCP services list and call usage_limits, and work without it", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "usage-limits-mcp-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  type Services = Parameters<typeof createGatewayMcpServices>[0];
  const build = (usageLimitsTools?: Services["usageLimitsTools"]) => {
    const { botTools } = createGatewayMcpServices({
      appDir: dir, openTasksDir: dir, t3SecretsDir: path.join(dir, "secrets"), vaultKeyFile: path.join(dir, "key", "none"),
      settingsStore: { projectsOn: async () => false, settingsOrDefaults: async () => ({ githubFeedback: "off" }) },
      botWorkspace: { listBots: async () => [], openTasksInstanceId: () => "x" },
      usageLimitsTools,
    } as unknown as Services);
    t.after(() => botTools.stop());
    return botTools;
  };
  const rpc = async (tools: ReturnType<typeof build>, method: string, params: object = {}) =>
    (await tools.handleRpc({ jsonrpc: "2.0", id: 1, method, params }, { botSlug: "alpha", legacy: false }))!.result as any;

  const lines: string[] = [];
  const wired = build(createUsageLimitsExtraTools({
    readProviderUsageLimits: async () => LIMITS, readProviderConfig: async () => CONFIG, maskText: (text) => text, log: (line) => lines.push(line),
  }));
  const names: string[] = (await rpc(wired, "tools/list")).tools.map((tool: { name: string }) => tool.name);
  assert.ok(names.includes("usage_limits"));
  assert.equal(new Set(names).size, names.length);
  assert.ok((await rpc(wired, "initialize")).instructions.includes(USAGE_LIMITS_MCP_INSTRUCTIONS));
  assert.equal(body(await rpc(wired, "tools/call", { name: "usage_limits", arguments: { lab: "anthropic" } })).providerCount, 1);
  assert.equal(body(await rpc(wired, "tools/call", { name: "usage_limits" })).providerCount, 4);
  assert.equal((await rpc(wired, "tools/call", { name: "usage_limits", arguments: "openai" })).isError, true);
  const shared = (await wired.handleRpc(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "usage_limits" } }, { botSlug: null, legacy: true },
  ))!.result as ToolResult;
  assert.equal(shared.isError, true);
  assert.match(textOf(shared), /Bot's own MCP credentials/);
  assert.equal(lines[0], "usage_limits: alpha read 1 provider(s) (anthropic)");

  const without = build();
  await Promise.all([wired.ready, without.ready]);
  assert.ok(!(await rpc(without, "tools/list")).tools.some((tool: { name: string }) => tool.name === "usage_limits"));
});

test("t3ExtendedRpc.usageLimits rejects null/malformed RPC answers so usage_limits warns, retries, and errors when config is empty", async () => {
  let rpcResponse: unknown = null;
  let rpcCalls = 0;
  const t3Ext = createT3ExtendedRpc({
    call: async (tag) => {
      assert.equal(tag, "server.getProviderUsageLimits");
      rpcCalls++;
      return rpcResponse;
    },
  });
  let configPayload: unknown = { providers: [{ instanceId: "codex", driver: "codex", usageLimits: { windows: [weekly(12)] } }] };
  const { call } = make({
    now: () => Date.parse(T),
    readProviderUsageLimits: () => t3Ext.usageLimits(),
    readProviderConfig: async () => configPayload,
  });

  // First call: null RPC answer -> treated as failed live read, warns and falls back to 12% config.
  const degraded = body(await call("usage_limits"));
  assert.equal(degraded.providers[0].windows[0].usedPercent, 12);
  assert.deepEqual(degraded.warnings, [LIVE_WARNING]);
  assert.equal(rpcCalls, 1);

  // Second ordinary call (still inside TTL): retries live RPC because the null answer was never cached, and returns 80%.
  rpcResponse = { limits: [{ instanceId: "codex", window: "weekly", fraction: 0.8, resetsAt: RESET_WEEK }] };
  const recovered = body(await call("usage_limits"));
  assert.equal(recovered.providers[0].windows[0].usedPercent, 80);
  assert.equal(recovered.warnings, undefined);
  assert.equal(rpcCalls, 2);

  // Empty config + null live RPC -> READ_FAILED error rather than an empty success list.
  const emptyRpc = createT3ExtendedRpc({ call: async () => null });
  const { call: callEmpty } = make({
    readProviderUsageLimits: () => emptyRpc.usageLimits(),
    readProviderConfig: async () => ({ providers: [] }),
  });
  const failed = await callEmpty("usage_limits");
  assert.equal(failed.isError, true);
});
