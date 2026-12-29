import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildOnce, entryChunk } from "./support.mts";

// A file path, not URL.pathname: a checkout under C:\Users\Some Name would give `Some%20Name` (#362).
const src = fileURLToPath(new URL("../src/lib/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  build: { ssr: true, write: false, rollupOptions: { input: "virtual:usage-helpers" } },
  plugins: [
    {
      name: "usage-helpers",
      resolveId: (id) => (id === "virtual:usage-helpers" ? "\0usage-helpers" : undefined),
      load: (id) => (id === "\0usage-helpers" ? `export * from ${JSON.stringify(src + "usageApi.ts")};` : undefined),
    },
  ],
});
const {
  totalIn,
  formatTokens,
  groupProviderLimits,
  groupProviderLimitsByAccount,
  parseProviderUsageLimits,
  mergeProviderUsageWithConfig,
  isUsageWarning,
  usageLevel,
  usageDisplayPercent,
  countdownParts,
  resetsInPart,
  fetchUsageDashboard,
  clearUsageDashboardCache,
  loadNormalizedProviderLimits,
  consumeProviderResetCredit,
} = await import(`data:text/javascript;base64,${Buffer.from(entryChunk(bundle).code).toString("base64")}`);

const row = (over = {}) => ({
  day: "2026-11-16",
  bot: "oso",
  source: "you",
  model: "claude-opus-5-5",
  input: 0,
  cached: 0,
  cacheWrite: 0,
  output: 0,
  turns: 1,
  ...over,
});

test("totalIn counts cache reads and writes with the uncached input", () => {
  assert.equal(totalIn({ input: 10, cached: 20, cacheWrite: 30 }), 60);
  assert.equal(totalIn(row({ input: 5 })), 5);
});

test("token formatter shows 1.2M, 340k and 980", () => {
  assert.equal(formatTokens(1_200_000), "1.2M");
  assert.equal(formatTokens(12_400_000), "12M");
  assert.equal(formatTokens(1_360_000_000), "1.4B");
  assert.equal(formatTokens(340_000), "340k");
  assert.equal(formatTokens(3_400), "3.4k");
  assert.equal(formatTokens(980), "980");
  assert.equal(formatTokens(0), "0");
});

test("groupProviderLimits cards session and weekly windows together, preserves model qualifiers, and flags >=80% warnings consistently", () => {
  assert.equal(isUsageWarning(79.9), false);
  assert.equal(isUsageWarning(80), true);
  assert.equal(isUsageWarning(95), true);
  assert.equal(isUsageWarning(null), false);

  const providers = parseProviderUsageLimits({
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        usageLimits: {
          windows: [
            { id: "5h", label: "Session", usedPercent: 18, resetsAt: "2026-11-16T18:00:00Z" },
            { id: "weekly", label: "Weekly", usedPercent: 84 },
            { id: "daily", label: "Daily", usedPercent: 40 },
          ],
        },
      },
      {
        instanceId: "ngc",
        driver: "claudeAgent",
        displayName: "Claude (ngc)",
        usageLimits: {
          windows: [
            { id: "hourly", label: "Rolling hour", usedPercent: 21 },
            { id: "week", label: "This week", usedPercent: 44 },
          ],
        },
      },
    ],
  });

  const cards = groupProviderLimits(providers);
  assert.deepEqual(cards.map((card) => card.title), ["Session limits", "Weekly limits", "Codex limits"]);
  assert.deepEqual(
    cards[0].rows.map((r) => [r.provider, r.driver, r.usedPercent, r.warning]),
    [["Codex", "codex", 18, false], ["Claude (ngc)", "claudeAgent", 21, false]],
  );
  assert.deepEqual(
    cards[1].rows.map((r) => [r.provider, r.usedPercent, r.warning]),
    [["Codex", 84, true], ["Claude (ngc)", 44, false]],
  );
  assert.deepEqual(cards[2].rows.map((r) => [r.provider, r.usedPercent]), [["Codex", 40]]);

  const named = groupProviderLimits(
    parseProviderUsageLimits({
      providers: [
        {
          instanceId: "ngc",
          driver: "claudeAgent",
          displayName: "NGC",
          usageLimits: {
            windows: [
              { id: "w", label: "Weekly", usedPercent: 50 },
              { id: "wf", label: "Weekly · Fable", usedPercent: 3 },
              { id: "g", label: "Go · Session", usedPercent: 1 },
              { id: "h", label: "5-hour", usedPercent: 2 },
            ],
          },
        },
      ],
    }),
  );
  assert.deepEqual(named.find((c) => c.title === "Weekly limits")?.rows.map((r) => r.provider), ["NGC", "NGC · Fable"]);
  assert.deepEqual(named.find((c) => c.title === "Session limits")?.rows.map((r) => r.provider), ["NGC · Go", "NGC"]);
  assert.deepEqual(groupProviderLimits([]), []);
});

test("mergeProviderUsageWithConfig enriches flat limits with config metadata and excludes disabled providers", () => {
  const flat = parseProviderUsageLimits([
    { instanceId: "claude-work", label: "Claude", window: "weekly", fraction: 0.85, resetsAt: "2026-12-15T00:00:00Z", resetCredits: 2 },
    { instanceId: "old-codex", label: "Codex", window: "weekly", fraction: 0.9, resetsAt: null, resetCredits: 0 },
  ]);
  const merged = mergeProviderUsageWithConfig(flat, {
    providers: [
      {
        instanceId: "claude-work",
        driver: "claudeAgent",
        displayName: "Claude (work)",
        enabled: true,
        usageLimits: {
          checkedAt: "2026-12-11T10:00:00Z",
          externalUsage: { url: "https://claude.ai/settings/usage" },
          windows: [{ id: "5h", label: "Session", usedPercent: 14 }],
        },
      },
      { instanceId: "old-codex", driver: "codex", displayName: "Codex", enabled: false },
    ],
  });
  assert.deepEqual(merged.map((p) => p.id), ["claude-work"]);
  assert.equal(merged[0].name, "Claude (work)");
  assert.equal(merged[0].driver, "claudeAgent");
  assert.equal(merged[0].externalUrl, "https://claude.ai/settings/usage");
  assert.equal(merged[0].resetCredits, 2);
  assert.equal(merged[0].windows.length, 2);
});

test("fetchUsageDashboard deduplicates & caches per period, loadNormalizedProviderLimits reuses it with zero duplicate fetches, and reset credit handles success & 501", async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  clearUsageDashboardCache();

  const mockView = {
    lab: "all",
    labLabel: "All labs",
    since: "2026-12-05",
    until: "2026-12-11",
    days: [],
    windowMode: "rolling",
    resetsAt: null,
    hasLimit: false,
    limitPercent: null,
    limitLabel: null,
    totalTokens: 0,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    turns: 0,
    costUsd: null,
    limitBars: [],
    groups: {
      source: { by: "source", slices: [], dailyTotalTokens: [], dailyTotalLimitPercent: null, dailyTotalSharePercent: [] },
      bot: { by: "bot", slices: [], dailyTotalTokens: [], dailyTotalLimitPercent: null, dailyTotalSharePercent: [] },
      model: { by: "model", slices: [], dailyTotalTokens: [], dailyTotalLimitPercent: null, dailyTotalSharePercent: [] },
      lab: { by: "lab", slices: [], dailyTotalTokens: [], dailyTotalLimitPercent: null, dailyTotalSharePercent: [] },
    },
  };
  const mockDashboard = {
    generatedAt: "2026-12-11T12:00:00Z",
    timeZone: "UTC",
    requestedDays: 7,
    ledgerSince: "2026-12-01T00:00:00Z",
    activeLab: "all",
    labs: [],
    providers: parseProviderUsageLimits({
      providers: [
        {
          instanceId: "claude-main",
          driver: "claudeAgent",
          displayName: "Claude",
          enabled: true,
          usageLimits: {
            windows: [{ id: "weekly", label: "Weekly", usedPercent: 81 }],
            resetCredits: { availableCount: 1 },
          },
        },
      ],
    }),
    accounts: { available: true, since: "2026-12-05", until: "2026-12-11", accounts: [], botTokens: 0, totalTokens: 0, totalCostUsd: 0, unpricedRecords: 0 },
    view: mockView,
    views: { all: mockView, anthropic: { ...mockView, lab: "anthropic", labLabel: "Anthropic / Claude" } },
  };

  let resetStatus = 200;
  try {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith("/api/usage/dashboard")) {
        return new Response(JSON.stringify(mockDashboard), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/reset-credit")) {
        if (resetStatus === 501) {
          return new Response(JSON.stringify({ error: "This T3 Code doesn't have Use a limit reset credit yet.", unsupported: true }), {
            status: 501,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ consumed: true }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    // 1. Concurrent dashboard reads share one HTTP request
    const [a, b] = await Promise.all([fetchUsageDashboard({ lab: "all", days: 7 }), fetchUsageDashboard({ lab: "all", days: 7 })]);
    assert.equal(calls.length, 1);
    assert.equal(a.activeLab, "all");
    assert.equal(b.activeLab, "all");

    // 2. Switching lab views & loading ProviderUsageLimits both hit the shared client cache (0 extra requests!)
    const claude = await fetchUsageDashboard({ lab: "anthropic", days: 7 });
    assert.equal(claude.activeLab, "anthropic");
    const limits = await loadNormalizedProviderLimits();
    assert.equal(limits.supported, true);
    assert.equal(limits.providers.length, 1);
    assert.equal(calls.length, 1);

    // 3. Reset credit consumes, invalidates cache, and next refresh sends `refresh=1`
    const resetRes = await consumeProviderResetCredit("claude-main");
    assert.equal(resetRes.consumed, true);
    assert.equal(resetRes.message, "Limit reset.");
    await fetchUsageDashboard({ lab: "all", days: 7, refresh: true });
    assert.ok(calls.some((u) => u.includes("refresh=1")));

    // 4. Older T3 Code returning 501 on reset-credit degrades gracefully to `unsupported: true`
    resetStatus = 501;
    const unsupported = await consumeProviderResetCredit("claude-main");
    assert.equal(unsupported.consumed, false);
    assert.equal(unsupported.unsupported, true);
  } finally {
    clearUsageDashboardCache();
    globalThis.fetch = originalFetch;
  }
});

test("quota percentages only read 100% once a window is used up, and the warning always matches", () => {
  assert.equal(usageDisplayPercent(99.4), 99);
  assert.equal(usageDisplayPercent(99.6), 99, "99.6% rounds to 99%, not a contradictory 100%");
  assert.equal(usageDisplayPercent(99.99), 99);
  assert.equal(usageDisplayPercent(100), 100);
  assert.equal(usageDisplayPercent(112), 100);
  assert.equal(usageDisplayPercent(0.4), 0);
  assert.equal(usageDisplayPercent(Number.NaN), 0);
  assert.equal(usageDisplayPercent(-3), 0);

  assert.equal(usageLevel(79.9), "ok");
  assert.equal(usageLevel(80), "warning");
  assert.equal(usageLevel(99.6), "warning");
  assert.equal(usageLevel(100), "exhausted");
  assert.equal(usageLevel(null), "ok");
  for (const pct of [0, 50, 79.5, 80, 95, 99.49, 99.5, 99.99, 100, 140]) {
    const shown = usageDisplayPercent(pct);
    assert.equal(shown === 100, usageLevel(pct) === "exhausted", `${pct}% shows ${shown}% with level ${usageLevel(pct)}`);
  }
});

test("countdown parts back the localized reset text", () => {
  assert.deepEqual(countdownParts(130 * 60_000), [{ value: 2, unit: "hour" }, { value: 10, unit: "minute" }]);
  assert.deepEqual(countdownParts((2 * 1440 + 4 * 60) * 60_000), [{ value: 2, unit: "day" }, { value: 4, unit: "hour" }]);
  assert.deepEqual(countdownParts(8 * 60_000), [{ value: 8, unit: "minute" }]);
  assert.deepEqual(countdownParts(0), []);
  const now = Date.parse("2026-12-11T12:00:00Z");
  assert.deepEqual(resetsInPart("2026-12-11T14:10:00Z", now), { value: 2, unit: "hour" });
  assert.deepEqual(resetsInPart("2026-12-14T12:00:00Z", now), { value: 3, unit: "day" });
  assert.equal(resetsInPart("2026-12-11T11:00:00Z", now), null);
});

test("groupProviderLimitsByAccount groups Antigravity accounts x4 windows, OpenCode and Codex without averaging", () => {
  const antiWindows = (prefix: string) => [
    { id: `${prefix}-gemini-weekly`, label: "Gemini Models · Weekly", usedPercent: 42, resetsAt: "2026-12-20T00:00:00Z" },
    { id: `${prefix}-3p-session`, label: "Claude and GPT models · 5-hour", usedPercent: 81, resetsAt: "2026-12-19T18:00:00Z" },
    { id: `${prefix}-gemini-session`, label: "Gemini Models · 5-hour", usedPercent: 10, resetsAt: "2026-12-19T18:00:00Z" },
    { id: `${prefix}-3p-weekly`, label: "Claude and GPT weekly", usedPercent: 100, resetsAt: "2026-12-20T00:00:00Z" },
  ];
  const providers = parseProviderUsageLimits({
    providers: [
      { instanceId: "anti-1", driver: "antigravity", displayName: "Cristian", usageLimits: { windows: antiWindows("a1") } },
      { instanceId: "anti-2", driver: "antigravity", displayName: "Work", usageLimits: { windows: antiWindows("a2") } },
      { instanceId: "oc-1", driver: "opencode", displayName: "OpenCode Go", usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 5 }] } },
      { instanceId: "cx-1", driver: "codex", displayName: "Codex", usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 87 }] } },
    ],
  });
  const now = Date.parse("2026-12-19T12:00:00Z");
  const groups = groupProviderLimitsByAccount(providers, now);
  assert.deepEqual(groups.map((g) => [g.driver, g.providerName, g.accountCount, g.needsAttention]), [
    ["antigravity", "Antigravity", 2, true],
    ["opencode", "OpenCode", 1, false],
    ["codex", "Codex", 1, true],
  ]);
  // Every window survives, most urgent first (0% left exhausted, then 19% left low).
  assert.deepEqual(groups[0]!.accounts[0]!.windows.map((w) => w.window.id), ["a1-3p-weekly", "a1-3p-session", "a1-gemini-weekly", "a1-gemini-session"]);
  assert.equal(groups[0]!.accounts[1]!.windows.length, 4);
  assert.equal(groups[0]!.accounts[0]!.windows[0]!.description.remainingPercent, 0);
  assert.equal(groups[0]!.accounts[0]!.windows[1]!.description.remainingPercent, 19);

  // Driver aliases normalize into one provider group, unknown drivers title by driver (not account name),
  // and unavailable accounts never emit windows or force needsAttention.
  const normalized = groupProviderLimitsByAccount([
    { id: "c1", name: "Claude Work", driver: "claudeAgent", lab: "anthropic", windows: [{ id: "w", label: "Weekly", kind: "weekly", usedPercent: 20, resetsAt: null, startsAt: null, windowDays: 7 }], checkedAt: null, unavailable: false, resetCredits: null, externalUrl: null },
    { id: "c2", name: "Anthropic Direct", driver: "anthropic", lab: "anthropic", windows: [{ id: "w", label: "Weekly", kind: "weekly", usedPercent: 30, resetsAt: null, startsAt: null, windowDays: 7 }], checkedAt: null, unavailable: false, resetCredits: null, externalUrl: null },
    { id: "k1", name: "My Cursor", driver: "cursor", lab: "other", windows: [{ id: "w", label: "Weekly", kind: "weekly", usedPercent: 10, resetsAt: null, startsAt: null, windowDays: 7 }], checkedAt: null, unavailable: false, resetCredits: null, externalUrl: null },
    { id: "u1", name: "Broken Account", driver: "pi", lab: "other", windows: [{ id: "w", label: "Weekly", kind: "weekly", usedPercent: 95, resetsAt: null, startsAt: null, windowDays: 7 }], checkedAt: null, unavailable: true, resetCredits: null, externalUrl: null },
  ], now);
  assert.deepEqual(normalized.map((g) => [g.driver, g.providerName, g.accountCount, g.needsAttention]), [
    ["claudeAgent", "Claude", 2, false],
    ["cursor", "Cursor", 1, false],
    ["pi", "Pi", 1, false],
  ]);
  assert.deepEqual(normalized[2]!.accounts[0]!.windows, [], "unavailable account windows stay omitted");
});

test("every locale translates the quota labels shown in Settings → Models and Usage", async () => {
  const { en } = await import("../../shared/i18n/en.mts");
  const { validateCatalog } = await import("../../shared/i18n/validate.mts");
  const labels = [
    "settings.usage.limitsAria",
    "settings.usage.percentLeft",
    "settings.usage.percentLeftSubOne",
    "settings.usage.low",
    "settings.usage.lastReported",
    "settings.usage.awaitingRefresh",
    "settings.usage.limitsNeedRefresh",
    "settings.usage.lowestDetail",
    "settings.usage.providerLimitsTitle",
    "settings.usage.providerLimitsSubtitle",
    "settings.usage.botUsageTitle",
    "settings.usage.botUsageSubtitle",
    "settings.usage.otherModels",
    "settings.usage.limitReached",
    "settings.usage.resetsIn",
    "settings.usage.resetsSoon",
    "settings.usage.useResetCredit",
    "settings.usage.sessionLimits",
    "settings.usage.weeklyLimits",
    "settings.usage.loadFailed",
    "nav.usagePercentLeft",
    "nav.usageSubOneLeft",
    "nav.limitsNeedRefresh",
    "nav.usageLowestDetail",
  ] as const;
  for (const locale of ["de", "es", "fr", "ja", "ko", "pt-BR", "zh-CN"] as const) {
    const { catalog } = await import(`../../shared/i18n/locales/${locale}.mts`);
    const usageIssues = validateCatalog(locale, catalog).issues.filter((issue) => issue.key.startsWith("settings.usage."));
    assert.deepEqual(usageIssues, [], `${locale} usage keys are complete and well formed`);
    for (const key of labels) {
      assert.ok(catalog[key], `${locale} has ${key}`);
      assert.notEqual(catalog[key], en[key], `${locale} translates ${key}`);
    }
  }
});
