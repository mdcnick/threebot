import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { test } from "node:test";
import { createUsageLedger, type UsageRow } from "./bot-usage.mts";
import { createUsageDashboardRoutes, USAGE_SUMMARY_DENIED_TTL_MS } from "./routes/usage-dashboard.mts";
import {
  buildUsageDashboard,
  classifyModelLab,
  classifyProviderLab,
  parseLabFilter,
  parseProviderUsageLimits,
  SOURCE_META,
  type UsageDashboardResponse,
} from "./usage-dashboard.mts";
import {
  describeQuotaWindow,
  groupProviderLimitsByAccount,
  isWindowExhausted,
  isWindowStale,
  LOW_REMAINING_PERCENT,
  lowestRemaining,
  lowestRemainingWindow,
  mergeProviderUsageLimits,
  type ParsedProviderLimit,
  type ProviderLimitWindow,
} from "../shared/usage.mts";

const NOW = Date.parse("2026-12-11T12:00:00Z");

const row = (over: Partial<UsageRow> = {}): UsageRow => ({
  day: "2026-12-10",
  bot: "scout",
  source: "you",
  model: "claude-opus-5-5",
  input: 0,
  cached: 0,
  cacheWrite: 0,
  output: 0,
  turns: 1,
  ...over,
});

type MockResponse = ServerResponse & {
  status: number;
  body: unknown;
  headers: OutgoingHttpHeaders;
};

function makeReq(method: string, rawUrl: string): { req: IncomingMessage; res: MockResponse; url: URL } {
  const req = { method, url: rawUrl, headers: {} } as IncomingMessage;
  const res = { status: 0, body: undefined, headers: {} } as MockResponse;
  const url = new URL(rawUrl, "http://threebot.test");
  return { req, res, url };
}

test("classifyModelLab maps claude*, gemini*, gpt*/codex, grok*, and unknown models accurately", () => {
  // Anthropic / Claude
  assert.equal(classifyModelLab("claude-opus-5-5"), "anthropic");
  assert.equal(classifyModelLab("claude-sonnet-4-5-20250929"), "anthropic");
  assert.equal(classifyModelLab("claude4"), "anthropic");
  assert.equal(classifyModelLab("anthropic/claude-haiku-4"), "anthropic");
  assert.equal(classifyModelLab("fable-5.2"), "anthropic");

  // Google / Gemini
  assert.equal(classifyModelLab("gemini-4-neon"), "google");
  assert.equal(classifyModelLab("gemini-2.5-pro"), "google");
  assert.equal(classifyModelLab("google/gemini-2.0-flash"), "google");
  assert.equal(classifyModelLab("vertex/gemini-3"), "google");
  assert.equal(classifyModelLab("antigravity-pro"), "google");

  // OpenAI / Codex
  assert.equal(classifyModelLab("gpt-6.1-sol"), "openai");
  assert.equal(classifyModelLab("gpt-5"), "openai");
  assert.equal(classifyModelLab("gpt4o"), "openai");
  assert.equal(classifyModelLab("codex-mini"), "openai");
  assert.equal(classifyModelLab("openai/codex"), "openai");
  assert.equal(classifyModelLab("o3-mini"), "openai");

  // xAI / Grok
  assert.equal(classifyModelLab("grok-4.7"), "xai");
  assert.equal(classifyModelLab("grok3"), "xai");
  assert.equal(classifyModelLab("x-ai/grok-code-fast"), "xai");
  assert.equal(classifyModelLab("xai:grok-4"), "xai");

  // Other / unknown
  assert.equal(classifyModelLab("deepseek-r1"), "other");
  assert.equal(classifyModelLab("llama-3.3-70b"), "other");
  assert.equal(classifyModelLab("unknown"), "other");
  assert.equal(classifyModelLab("multiple"), "other");
  assert.equal(classifyModelLab(""), "other");
  assert.equal(classifyModelLab(null), "other");
});

test("classifyProviderLab and parseLabFilter handle drivers, display names, aliases, and invalid inputs", () => {
  assert.equal(classifyProviderLab({ driver: "claudeAgent", displayName: "Work" }), "anthropic");
  assert.equal(classifyProviderLab({ driver: "antigravity", displayName: "Antigravity" }), "google");
  assert.equal(classifyProviderLab({ driver: "codex", displayName: "Codex" }), "openai");
  assert.equal(classifyProviderLab({ driver: "grok", displayName: "Grok" }), "xai");
  assert.equal(classifyProviderLab({ driver: "cursor", displayName: "Grok Build" }), "xai");
  assert.equal(classifyProviderLab({ driver: "opencode", displayName: "Local Ollama" }), "other");

  assert.equal(parseLabFilter(null), "all");
  assert.equal(parseLabFilter(""), "all");
  assert.equal(parseLabFilter("ALL"), "all");
  assert.equal(parseLabFilter("claude"), "anthropic");
  assert.equal(parseLabFilter("anthropic"), "anthropic");
  assert.equal(parseLabFilter("gemini"), "google");
  assert.equal(parseLabFilter("google"), "google");
  assert.equal(parseLabFilter("codex"), "openai");
  assert.equal(parseLabFilter("gpt"), "openai");
  assert.equal(parseLabFilter("grok"), "xai");
  assert.equal(parseLabFilter("x-ai"), "xai");
  assert.equal(parseLabFilter("other"), "other");
  assert.equal(parseLabFilter("invalid-lab"), null);
});

test("parseProviderUsageLimits decodes T3 config & providerUsageLimits safely and drops disabled or malformed records", () => {
  const parsed = parseProviderUsageLimits({
    providers: [
      {
        instanceId: "claude-main",
        driver: "claudeAgent",
        displayName: "Claude",
        enabled: true,
        usageLimits: {
          checkedAt: "2026-12-11T11:55:00Z",
          windows: [
            { id: "5h", label: "Session", usedPercent: 14, resetsAt: "2026-12-11T16:00:00Z" },
            { id: "weekly", label: "Weekly", usedPercent: 36, resetsAt: "2026-12-15T00:00:00Z" },
            { id: "bad", label: "Corrupt", usedPercent: 999 },
          ],
          resetCredits: { availableCount: 2 },
          externalUsage: { url: "javascript:alert(1)" },
        },
      },
      {
        instanceId: "disabled-codex",
        driver: "codex",
        displayName: "Codex",
        enabled: false,
        usageLimits: {
          windows: [{ id: "weekly", label: "Weekly", usedPercent: 95 }],
        },
      },
    ],
  });

  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]!.lab, "anthropic");
  assert.equal(parsed[0]!.windows.length, 2);
  assert.equal(parsed[0]!.windows[0]!.kind, "session");
  assert.equal(parsed[0]!.windows[1]!.kind, "weekly");
  assert.equal(parsed[0]!.windows[1]!.usedPercent, 36);
  assert.equal(parsed[0]!.resetCredits, 2);
  assert.equal(parsed[0]!.externalUrl, null);

  // Also supports direct `providerUsageLimits` keyed object and ignores garbage input.
  const direct = parseProviderUsageLimits({
    providerUsageLimits: {
      gemini_work: {
        driver: "antigravity",
        displayName: "Antigravity",
        windows: [{ id: "weekly", label: "Weekly", percent: 22, resetsAt: "2026-12-15T00:00:00Z" }],
      },
    },
  });
  assert.equal(direct.length, 1);
  assert.equal(direct[0]!.lab, "google");
  assert.equal(direct[0]!.windows[0]!.usedPercent, 22);

  // Also supports flat `ProviderUsageLimit[]` / `{ limits: [...] }` from `t3-extended-rpc.mts` (`server.getProviderUsageLimits`).
  const extended = parseProviderUsageLimits({
    limits: [
      { instanceId: "claude-work", label: "Claude", window: "weekly", used: 36, limit: 100, fraction: 0.36, resetsAt: "2026-12-15T00:00:00Z", resetCredits: 1 },
      { instanceId: "claude-work", label: "Claude", window: "5h", used: 12, limit: 100, fraction: 0.12, resetsAt: "2026-12-11T16:00:00Z", resetCredits: 1 },
      { instanceId: "codex", label: "Codex", window: "weekly", used: 24, limit: 100, fraction: null, resetsAt: "2026-12-16T00:00:00Z", resetCredits: 0 },
    ],
  });
  assert.equal(extended.length, 2);
  assert.equal(extended[0]!.lab, "anthropic");
  assert.equal(extended[0]!.windows.length, 2);
  assert.equal(extended[0]!.windows[0]!.usedPercent, 36);
  assert.equal(extended[0]!.windows[1]!.kind, "session");
  assert.equal(extended[1]!.lab, "openai");
  assert.equal(extended[1]!.windows[0]!.usedPercent, 24);

  assert.deepEqual(parseProviderUsageLimits(null), []);
  assert.deepEqual(parseProviderUsageLimits({ providers: "bad" }), []);
});

test("Bot usage totals You/Routines and per-Bot tokens over the rolling 7-day window, decoupled from the provider reset", () => {
  const rows: UsageRow[] = [
    // Day 2026-12-08: 100k You (scout), 150k Routine (chief)
    row({ day: "2026-12-08", bot: "scout", source: "you", model: "claude-opus-5-5", input: 80_000, output: 20_000 }),
    row({ day: "2026-12-08", bot: "chief", source: "routine", model: "claude-sonnet-4-5", input: 100_000, cached: 30_000, output: 20_000 }),
    // Day 2026-12-10: 344k You (scout), 406k Routine (scribe)
    row({ day: "2026-12-10", bot: "scout", source: "you", model: "claude-opus-5-5", input: 300_000, output: 44_000 }),
    row({ day: "2026-12-10", bot: "scribe", source: "routine", model: "claude-opus-5-5", input: 356_000, output: 50_000 }),
    // Dec 5 is inside the rolling Dec 5–11 window, so these 600k tokens count.
    row({ day: "2026-12-05", bot: "scout", source: "you", model: "claude-opus-5-5", input: 500_000, output: 100_000 }),
  ];

  const dashboard = buildUsageDashboard({
    rows,
    providerUsageLimits: {
      providers: [
        {
          instanceId: "claude-main",
          driver: "claudeAgent",
          displayName: "Claude",
          enabled: true,
          usageLimits: {
            windows: [
              { id: "weekly", label: "Weekly", usedPercent: 36, resetsAt: "2026-12-15T00:00:00Z" },
            ],
          },
        },
      ],
    },
    bots: [
      { slug: "scout", name: "Scout", color: "teal" },
      { slug: "chief", name: "Chief", color: "orange" },
      { slug: "scribe", name: "Scribe", color: "#ff309b" },
    ],
    timeZone: "UTC",
    now: NOW,
  });

  // Rolling Dec 5–11 window; the provider's Dec 15 reset never anchors Bot usage.
  assert.equal(dashboard.view.windowMode, "rolling");
  assert.equal(dashboard.view.since, "2026-12-05");
  assert.equal(dashboard.view.until, "2026-12-11");
  assert.equal(dashboard.view.days[0], "2026-12-05");
  assert.equal(dashboard.view.days[dashboard.view.days.length - 1], "2026-12-11");
  assert.equal(dashboard.view.hasLimit, false);
  assert.equal(dashboard.view.limitPercent, null);
  assert.equal(dashboard.view.resetsAt, null);
  assert.equal(dashboard.view.totalTokens, 1_600_000);

  // Only labs with ledger rows (Anthropic) + All appear in labs.
  assert.deepEqual(dashboard.labs.map((t) => t.id), ["all", "anthropic"]);

  // By source: You = 1,044,000 tokens (65.25%), Routines = 556,000 (34.75%); no limit overlay.
  const bySource = dashboard.view.groups.source;
  assert.deepEqual(bySource.slices.map((s) => s.id), ["you", "routine"]);
  assert.equal(bySource.slices[0]!.color, SOURCE_META.you.color);
  assert.equal(bySource.slices[1]!.color, SOURCE_META.routine.color);
  assert.deepEqual(bySource.slices.map((s) => [s.tokens, s.sharePercent, s.limitPercent]), [
    [1_044_000, 65.25, null],
    [556_000, 34.75, null],
  ]);
  assert.equal(bySource.dailyTotalLimitPercent, null);
  assert.ok(bySource.slices.every((s) => s.dailyLimitPercent === null));
  // Daily token points: Dec 5 (index 0) = 600k You; Dec 10 (index 5) = 750k total.
  assert.equal(bySource.slices[0]!.dailyTokens[0], 600_000);
  assert.equal(bySource.dailyTotalTokens[5], 750_000);

  // By Bot uses real Threebot accent colors from bot metadata!
  const byBot = dashboard.view.groups.bot;
  assert.deepEqual(byBot.slices.map((s) => s.id), ["scout", "scribe", "chief"]);
  assert.equal(byBot.slices[0]!.label, "Scout");
  assert.equal(byBot.slices[0]!.color, "#1CC3B0"); // teal
  assert.equal(byBot.slices[1]!.label, "Scribe");
  assert.equal(byBot.slices[1]!.color, "#ff309b"); // custom hex
  assert.equal(byBot.slices[2]!.label, "Chief");
  assert.equal(byBot.slices[2]!.color, "#FF6700"); // orange
});

test("combines multiple labs with exact per-lab token views and filtering out labs without rows", () => {
  const rows: UsageRow[] = [
    row({ day: "2026-12-09", bot: "scout", source: "you", model: "claude-opus-5-5", input: 50_000, output: 50_000 }),
    row({ day: "2026-12-10", bot: "scout", source: "routine", model: "claude-opus-5-5", input: 50_000, output: 50_000 }),
    row({ day: "2026-12-10", bot: "codex-bot", source: "you", model: "gpt-6.1-sol", input: 300_000, output: 100_000 }),
  ];

  const dashboard = buildUsageDashboard({
    rows,
    providerUsageLimits: {
      providers: [
        {
          instanceId: "claude",
          driver: "claudeAgent",
          displayName: "Claude",
          enabled: true,
          usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 36, resetsAt: "2026-12-15T00:00:00Z" }] },
        },
        {
          instanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          enabled: true,
          usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 24, resetsAt: "2026-12-16T00:00:00Z" }] },
        },
      ],
    },
    timeZone: "UTC",
    now: NOW,
  });

  // Only All, Anthropic, OpenAI are shown (Google, xAI, Other hidden: no ledger rows).
  assert.deepEqual(dashboard.labs.map((t) => t.id), ["all", "anthropic", "openai"]);
  assert.ok(dashboard.labs.every((t) => t.hasLimit === false && t.limitPercent === null && t.resetsAt === null));

  // Combined All view is tokens only: Anthropic 200k (33.33%), OpenAI 400k (66.67%).
  assert.equal(dashboard.view.hasLimit, false);
  assert.equal(dashboard.view.limitPercent, null);
  const byLab = dashboard.view.groups.lab.slices;
  assert.deepEqual(byLab.map((s) => [s.id, s.tokens, s.sharePercent, s.limitPercent]), [
    ["openai", 400_000, 66.67, null],
    ["anthropic", 200_000, 33.33, null],
  ]);
  // Live provider quotas are untouched by the decoupling.
  assert.deepEqual(dashboard.providers.map((p) => p.windows[0]!.usedPercent), [36, 24]);

  // Individual lab views share the same rolling window (ends Dec 11, not provider resets).
  const anthropic = dashboard.views.anthropic!;
  assert.equal(anthropic.limitPercent, null);
  assert.equal(anthropic.until, "2026-12-11");
  assert.deepEqual(anthropic.groups.source.slices.map((s) => [s.id, s.tokens]), [
    ["you", 100_000],
    ["routine", 100_000],
  ]);

  const openai = dashboard.views.openai!;
  assert.equal(openai.limitPercent, null);
  assert.equal(openai.until, "2026-12-11");
  assert.deepEqual(openai.groups.source.slices.map((s) => [s.id, s.tokens]), [
    ["you", 400_000],
  ]);
});

test("Bot usage is decoupled from provider limits: rolling 7/30d tokens and cost only, tabs come from rows, providers stay complete", () => {
  const dashboard = buildUsageDashboard({
    rows: [
      row({ day: "2026-12-09", bot: "scout", source: "you", model: "claude-opus-5-5", input: 100_000, output: 20_000 }),
      row({ day: "2026-12-10", bot: "codex-bot", source: "you", model: "gpt-6.1-sol", input: 80_000, output: 20_000 }),
      row({ day: "2026-12-10", bot: "ops", source: "routine", model: "deepseek-r1", input: 45_000, output: 5_000 }),
      row({ day: "2026-12-05", bot: "scout", source: "you", model: "claude-opus-5-5", input: 900_000, output: 100_000 }),
    ],
    providerUsageLimits: {
      providers: [
        { instanceId: "claude-main", driver: "claudeAgent", displayName: "Claude", enabled: true, usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 36, resetsAt: "2026-12-15T00:00:00Z" }] } },
        { instanceId: "anti-1", driver: "antigravity", displayName: "Antigravity", enabled: true, usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 58, resetsAt: "2026-12-15T00:00:00Z" }] } },
        { instanceId: "grok-1", driver: "grok", displayName: "Grok", enabled: true, usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 12, resetsAt: "2026-12-15T00:00:00Z" }] } },
      ],
    },
    timeZone: "UTC",
    now: NOW,
  });

  // Bot usage: strictly rolling last 7 days (Dec 5–11), no provider-reset anchoring, no limit overlay.
  assert.equal(dashboard.view.windowMode, "rolling");
  assert.equal(dashboard.view.since, "2026-12-05");
  assert.equal(dashboard.view.until, "2026-12-11");
  assert.equal(dashboard.view.resetsAt, null);
  assert.equal(dashboard.view.hasLimit, false);
  assert.equal(dashboard.view.limitPercent, null);
  assert.equal(dashboard.view.limitLabel, null);
  assert.equal(dashboard.view.groups.source.dailyTotalLimitPercent, null);
  assert.ok(dashboard.view.groups.source.slices.every((s) => s.limitPercent === null && s.dailyLimitPercent === null));
  assert.equal(dashboard.view.totalTokens, 1_270_000);

  // Tabs are model families from the rows only: no google/xai tabs just because those providers report limits.
  assert.deepEqual(dashboard.labs.map((t) => t.id), ["all", "anthropic", "openai", "other"]);
  assert.ok(dashboard.labs.every((t) => t.hasLimit === false && t.limitPercent === null && t.resetsAt === null));
  assert.equal(dashboard.labs.find((t) => t.id === "other")!.shortLabel, "Other models");

  // Per-lab views are equally decoupled.
  assert.equal(dashboard.views.anthropic!.hasLimit, false);
  assert.equal(dashboard.views.anthropic!.limitPercent, null);
  assert.equal(dashboard.views.anthropic!.windowMode, "rolling");

  // Provider limits still ship complete for the Provider limits section (additive shape).
  assert.deepEqual(dashboard.providers.map((p) => p.id), ["claude-main", "anti-1", "grok-1"]);
  assert.ok(dashboard.view.limitBars.length >= 3);
});

test("falls back gracefully to token/USD totals and relative % share when T3 limits are absent", () => {
  const rows: UsageRow[] = [
    row({ day: "2026-12-09", bot: "scout", source: "you", model: "gemini-4-neon", input: 400_000, output: 100_000 }),
    row({ day: "2026-12-10", bot: "ops", source: "routine", model: "grok-4.7", input: 300_000, output: 200_000 }),
  ];

  const dashboard = buildUsageDashboard({
    rows,
    providerUsageLimits: null,
    accounts: [
      { account: "Antigravity", input: 400_000, cached: 0, cacheWrite: 0, output: 100_000, costUsd: 2.5, unpricedRecords: 0 },
      { account: "Grok", input: 300_000, cached: 0, cacheWrite: 0, output: 200_000, costUsd: 1.5, unpricedRecords: 0 },
    ],
    timeZone: "UTC",
    now: NOW,
  });

  assert.equal(dashboard.view.windowMode, "rolling");
  assert.equal(dashboard.view.days.length, 7);
  assert.equal(dashboard.view.hasLimit, false);
  assert.equal(dashboard.view.limitPercent, null);
  assert.equal(dashboard.view.totalTokens, 1_000_000);
  assert.equal(dashboard.view.costUsd, 4);

  const bySource = dashboard.view.groups.source;
  assert.equal(bySource.dailyTotalLimitPercent, null);
  assert.deepEqual(bySource.slices.map((s) => [s.id, s.sharePercent, s.limitPercent]), [
    ["you", 50, null],
    ["routine", 50, null],
  ]);
  assert.deepEqual(dashboard.labs.map((t) => t.id), ["all", "google", "xai"]);
});

test("handles provider limits with zero local Bot turns without NaN or errors", () => {
  const dashboard = buildUsageDashboard({
    rows: [],
    providerUsageLimits: {
      providers: [
        {
          instanceId: "claude",
          driver: "claudeAgent",
          displayName: "Claude",
          enabled: true,
          usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 42, resetsAt: "2026-12-15T00:00:00Z" }] },
        },
      ],
    },
    timeZone: "UTC",
    now: NOW,
  });

  assert.equal(dashboard.view.hasLimit, false);
  assert.equal(dashboard.view.limitPercent, null);
  assert.equal(dashboard.view.totalTokens, 0);
  assert.deepEqual(dashboard.view.groups.source.slices, []);
  assert.equal(dashboard.view.groups.source.dailyTotalLimitPercent, null);
  // No rows -> no lab tabs, but the provider limit still ships for Provider limits.
  assert.deepEqual(dashboard.labs, []);
  assert.equal(dashboard.providers[0]!.windows[0]!.usedPercent, 42);
});

test("createUsageDashboardRoutes serves GET /api/usage/dashboard, caches T3 RPC calls, validates params, and degrades on RPC failures", async () => {
  let providerCalls = 0;
  let summaryCalls = 0;
  let clock = NOW;

  const routes = createUsageDashboardRoutes({
    now: () => clock,
    cacheTtlMs: 30_000,
    getTimeZone: async () => "UTC",
    readUsageRows: async () => ({
      since: "2026-11-12",
      until: "2026-12-11",
      timeZone: "UTC",
      ledgerSince: "2026-11-12T00:00:00Z",
      days: ["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"],
      rows: [
        row({ day: "2026-12-08", bot: "scout", source: "you", model: "claude-opus-5-5", input: 100_000, output: 20_000 }),
        row({ day: "2026-12-10", bot: "scout", source: "routine", model: "claude-opus-5-5", input: 160_000, output: 20_000 }),
      ],
    }),
    listBots: async () => [{ slug: "scout", name: "Scout", color: "violet" }],
    readProviderUsageLimits: async () => {
      providerCalls++;
      return {
        providers: [
          {
            instanceId: "claude",
            driver: "claudeAgent",
            displayName: "Claude",
            enabled: true,
            usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 30, resetsAt: "2026-12-15T00:00:00Z" }] },
          },
        ],
      };
    },
    readUsageSummary: async () => {
      summaryCalls++;
      return { buckets: [{ provider: "claude", totals: { uncachedInputTokens: 260_000, outputTokens: 40_000 }, costUsd: 3 }] };
    },
    send: (res, status, body, headers = {}) => {
      Object.assign(res, { status, body, headers });
    },
  });

  // 1. Standard GET with lab & days params
  const req1 = makeReq("GET", "/api/usage/dashboard?lab=claude&days=7");
  assert.equal(await routes.handle(req1.req, req1.res, req1.url), true);
  assert.equal(req1.res.status, 200);
  assert.equal(req1.res.headers["cache-control"], "no-store");
  const payload1 = req1.res.body as UsageDashboardResponse;
  assert.equal(payload1.activeLab, "anthropic");
  assert.equal(payload1.view.hasLimit, false);
  assert.equal(payload1.view.limitPercent, null);
  assert.equal(payload1.view.groups.source.slices[0]!.limitPercent, null);
  assert.equal(payload1.view.groups.source.slices[0]!.tokens, 120_000);
  assert.equal(payload1.view.groups.source.slices[1]!.tokens, 180_000);
  assert.equal(payload1.view.groups.bot.slices[0]!.color, "#9159FE"); // violet

  // 2. Rapid follow-up hits cache (zero wasted T3 RPC calls!)
  const req2 = makeReq("GET", "/api/usage/dashboard?lab=all&days=7");
  assert.equal(await routes.handle(req2.req, req2.res, req2.url), true);
  assert.equal(req2.res.status, 200);
  assert.equal(providerCalls, 1);
  assert.equal(summaryCalls, 1);

  // 3. Invalid params and methods
  const badLab = makeReq("GET", "/api/usage/dashboard?lab=nope");
  assert.equal(await routes.handle(badLab.req, badLab.res, badLab.url), true);
  assert.equal(badLab.res.status, 400);

  const badDays = makeReq("GET", "/api/usage/dashboard?days=999");
  assert.equal(await routes.handle(badDays.req, badDays.res, badDays.url), true);
  assert.equal(badDays.res.status, 400);

  const badMethod = makeReq("POST", "/api/usage/dashboard");
  assert.equal(await routes.handle(badMethod.req, badMethod.res, badMethod.url), true);
  assert.equal(badMethod.res.status, 405);

  const unrelated = makeReq("GET", "/api/usage/bots");
  assert.equal(await routes.handle(unrelated.req, unrelated.res, unrelated.url), false);

  // 4. Failing T3 RPCs degrade silently into token-only fallback with HTTP 200
  const failingRoutes = createUsageDashboardRoutes({
    now: () => clock,
    getTimeZone: async () => "UTC",
    readUsageRows: async () => ({
      since: "2026-12-05",
      until: "2026-12-11",
      timeZone: "UTC",
      ledgerSince: "2026-12-01T00:00:00Z",
      days: ["2026-12-10"],
      rows: [row({ day: "2026-12-10", bot: "scout", source: "you", model: "gemini-4-neon", input: 50_000, output: 10_000 })],
    }),
    readProviderUsageLimits: async () => {
      throw new Error("T3 offline");
    },
    readUsageSummary: async () => {
      throw new Error("T3 unsupported");
    },
    send: (res, status, body, headers = {}) => {
      Object.assign(res, { status, body, headers });
    },
  });
  const degraded = makeReq("GET", "/api/usage/dashboard?days=7");
  assert.equal(await failingRoutes.handle(degraded.req, degraded.res, degraded.url), true);
  assert.equal(degraded.res.status, 200);
  const degradedPayload = degraded.res.body as UsageDashboardResponse;
  assert.equal(degradedPayload.view.hasLimit, false);
  assert.equal(degradedPayload.view.totalTokens, 60_000);
  assert.equal(degradedPayload.view.groups.source.slices[0]!.sharePercent, 100);
  assert.equal(degradedPayload.accounts.available, false);
  assert.equal(degradedPayload.accounts.botTokens, 60_000);
});

test("groups usage by model, preserves cache/in-out breakdown, folds tail models into Other, and aligns 30-day rolling mode", () => {
  const rows: UsageRow[] = [
    row({ day: "2026-12-08", bot: "scout", source: "you", model: "claude-opus-5-5", input: 100_000, cached: 300_000, cacheWrite: 50_000, output: 50_000, turns: 3 }),
    row({ day: "2026-12-09", bot: "scout", source: "routine", model: "claude-sonnet-4-5", input: 80_000, cached: 100_000, cacheWrite: 0, output: 20_000, turns: 2 }),
    row({ day: "2026-12-10", bot: "ops", source: "you", model: "gpt-6.1-sol", input: 90_000, cached: 0, cacheWrite: 0, output: 10_000, turns: 1 }),
    row({ day: "2026-12-10", bot: "ops", source: "you", model: "gemini-4-neon", input: 40_000, output: 10_000 }),
    row({ day: "2026-12-10", bot: "ops", source: "you", model: "grok-4.7", input: 30_000, output: 10_000 }),
    row({ day: "2026-12-10", bot: "ops", source: "you", model: "deepseek-r1", input: 20_000, output: 5_000 }),
    row({ day: "2026-12-10", bot: "ops", source: "you", model: "llama-3.3-70b", input: 10_000, output: 2_000 }),
    row({ day: "2026-11-25", bot: "scout", source: "you", model: "claude-opus-5-5", input: 200_000, cached: 100_000, output: 50_000, turns: 4 }),
  ];

  const weekly = buildUsageDashboard({
    rows,
    providerUsageLimits: {
      providers: [
        {
          instanceId: "claude-main",
          driver: "claudeAgent",
          displayName: "Claude",
          enabled: true,
          usageLimits: {
            windows: [
              { id: "weekly", label: "Weekly", usedPercent: 84, resetsAt: "2026-12-15T00:00:00Z" },
              { id: "5h", label: "Session", usedPercent: 40, resetsAt: "2026-12-11T16:00:00Z" },
            ],
          },
        },
      ],
    },
    accounts: [
      { account: "Claude", input: 180_000, cached: 400_000, cacheWrite: 50_000, output: 70_000, costUsd: 4.5, unpricedRecords: 1 },
      { account: "Codex", input: 90_000, cached: 0, cacheWrite: 0, output: 10_000, costUsd: 0.75, unpricedRecords: 0 },
    ],
    days: 7,
    timeZone: "UTC",
    now: NOW,
  });

  // Model grouping keeps top 6 models and folds the 7th into "Other" with exact in/out & cache arrays.
  const models = weekly.view.groups.model!;
  assert.equal(models.slices.length, 7);
  assert.equal(models.slices[0]!.id, "claude-opus-5-5");
  assert.equal(models.slices[0]!.inputTokens, 450_000);
  assert.equal(models.slices[0]!.uncachedInputTokens, 100_000);
  assert.equal(models.slices[0]!.cachedTokens, 300_000);
  assert.equal(models.slices[0]!.cacheWriteTokens, 50_000);
  assert.equal(models.slices[0]!.outputTokens, 50_000);
  // Rolling window starts Dec 5, so Dec 8 is index 3.
  assert.equal(models.slices[0]!.dailyInputTokens![3], 450_000);
  assert.equal(models.slices[0]!.dailyOutputTokens![3], 50_000);
  assert.equal(models.slices[6]!.id, "other");
  assert.equal(models.slices[6]!.tokens, 12_000);

  // Anthropic view filters models to Claude models only and reports consistent >=80% warning.
  const claude = weekly.views.anthropic!;
  assert.deepEqual(claude.groups.model!.slices.map((s) => s.id), ["claude-opus-5-5", "claude-sonnet-4-5"]);
  assert.equal(claude.cachePercent, Math.round((400_000 / 700_000) * 100));
  assert.equal(claude.limitBars.find((b) => b.windowId === "weekly")?.warning, true);
  assert.equal(claude.limitBars.find((b) => b.windowId === "5h")?.warning, false);

  // Normalized accounts comparison included directly in dashboard response.
  assert.equal(weekly.accounts.available, true);
  assert.equal(weekly.accounts.accounts.length, 2);
  assert.equal(weekly.accounts.totalTokens, 800_000);
  assert.equal(weekly.accounts.unpricedRecords, 1);

  // 30-day range switches to rolling token mode (not scaled to a 7-day weekly limit) while preserving live provider limits.
  const monthly = buildUsageDashboard({
    rows,
    providerUsageLimits: {
      providers: [
        {
          instanceId: "claude-main",
          driver: "claudeAgent",
          displayName: "Claude",
          enabled: true,
          usageLimits: {
            windows: [{ id: "weekly", label: "Weekly", usedPercent: 84, resetsAt: "2026-12-15T00:00:00Z" }],
          },
        },
      ],
    },
    days: 30,
    timeZone: "UTC",
    now: NOW,
  });
  assert.equal(monthly.view.windowMode, "rolling");
  assert.equal(monthly.view.days.length, 30);
  assert.equal(monthly.view.hasLimit, false);
  assert.equal(monthly.view.limitPercent, null);
  assert.ok(monthly.view.totalTokens > weekly.view.totalTokens, "30-day range includes Nov 25 turns");
  assert.equal(monthly.providers.length, 1);
  assert.equal(monthly.providers[0]!.windows[0]!.usedPercent, 84);
});

test("merges newer T3 flat providerUsageLimits with server.getConfig metadata and supports route refresh=1 cache invalidation", async () => {
  let limitsCalls = 0;
  let configCalls = 0;
  let summaryCalls = 0;
  let usedFrac = 0.82;
  let credits = 2;

  const routes = createUsageDashboardRoutes({
    now: () => NOW,
    cacheTtlMs: 30_000,
    getTimeZone: async () => "UTC",
    readUsageRows: async () => ({
      since: "2026-11-12",
      until: "2026-12-11",
      timeZone: "UTC",
      ledgerSince: "2026-11-12T00:00:00Z",
      days: ["2026-12-10"],
      rows: [row({ day: "2026-12-10", bot: "scout", source: "you", model: "claude-opus-5-5", input: 100_000, output: 25_000 })],
    }),
    readProviderUsageLimits: async () => {
      limitsCalls++;
      return [
        { instanceId: "claude-work", label: "Claude", window: "weekly", used: Math.round(usedFrac * 100), limit: 100, fraction: usedFrac, resetsAt: "2026-12-15T00:00:00Z", resetCredits: credits },
        { instanceId: "disabled-codex", label: "Codex", window: "weekly", fraction: 0.99, resetsAt: "2026-12-16T00:00:00Z", resetCredits: 0 },
      ];
    },
    readProviderConfig: async () => {
      configCalls++;
      return {
        providers: [
          {
            instanceId: "claude-work",
            driver: "claudeAgent",
            displayName: "Claude (work)",
            enabled: true,
            usageLimits: {
              checkedAt: "2026-12-11T11:55:00Z",
              windows: [
                { id: "5h", label: "Session", usedPercent: 18, resetsAt: "2026-12-11T16:00:00Z" },
                { id: "weekly", label: "Weekly", usedPercent: 50, resetsAt: "2026-12-15T00:00:00Z" },
              ],
              externalUsage: { url: "https://claude.ai/settings/usage" },
            },
          },
          {
            instanceId: "disabled-codex",
            driver: "codex",
            displayName: "Codex",
            enabled: false,
          },
          {
            instanceId: "local-ollama",
            driver: "opencode",
            displayName: "Local Ollama",
            enabled: true,
            usageLimits: { unavailable: { reason: "unsupported" }, windows: [] },
          },
        ],
      };
    },
    readUsageSummary: async () => {
      summaryCalls++;
      return { buckets: [{ provider: "claudeAgent", totals: { uncachedInputTokens: 100_000, outputTokens: 25_000 }, costUsd: 1.25 }] };
    },
    send: (res, status, body, headers = {}) => {
      Object.assign(res, { status, body, headers });
    },
  });

  const r1 = makeReq("GET", "/api/usage/dashboard?lab=all&days=7");
  assert.equal(await routes.handle(r1.req, r1.res, r1.url), true);
  assert.equal(r1.res.status, 200);
  const p1 = r1.res.body as UsageDashboardResponse;
  assert.deepEqual(p1.providers.map((p) => p.id), ["claude-work", "local-ollama"]);
  const claude = p1.providers[0]!;
  assert.equal(claude.name, "Claude (work)");
  assert.equal(claude.driver, "claudeAgent");
  assert.equal(claude.externalUrl, "https://claude.ai/settings/usage");
  assert.equal(claude.checkedAt, "2026-12-11T11:55:00Z");
  assert.equal(claude.resetCredits, 2);
  // Fresh weekly percent (82%) wins over stale config weekly (50%), while Session (18%) from config is retained.
  assert.equal(claude.windows.find((w) => w.kind === "weekly")?.usedPercent, 82);
  assert.equal(claude.windows.find((w) => w.kind === "session")?.usedPercent, 18);
  assert.equal(p1.providers[1]!.unavailable, true);
  assert.equal(p1.providers[1]!.unavailableReason, "unsupported");
  assert.equal(p1.accounts.available, true);

  // Subsequent normal read hits cache (no extra RPC calls).
  const r2 = makeReq("GET", "/api/usage/dashboard?lab=all&days=7");
  await routes.handle(r2.req, r2.res, r2.url);
  assert.deepEqual([limitsCalls, configCalls, summaryCalls], [1, 1, 1]);

  // After a reset credit, `?refresh=1` bypasses and clears caches immediately.
  usedFrac = 0;
  credits = 1;
  const r3 = makeReq("GET", "/api/usage/dashboard?lab=all&days=7&refresh=1");
  await routes.handle(r3.req, r3.res, r3.url);
  assert.deepEqual([limitsCalls, configCalls, summaryCalls], [2, 2, 2]);
  const p3 = r3.res.body as UsageDashboardResponse;
  assert.equal(p3.providers[0]!.windows.find((w) => w.kind === "weekly")?.usedPercent, 0);
  assert.equal(p3.providers[0]!.resetCredits, 1);
});

test("a usage summary refused for a missing permission is logged once and not asked again until it expires, a refresh, or a new token", async () => {
  let clock = NOW;
  let summaryCalls = 0;
  let allow = false;
  const logs: string[] = [];
  // The shape T3Client.call rejects with: describeCause's JSON as the message, the encoded Cause as `cause`.
  const refusal = () => {
    const error = { _tag: "EnvironmentAuthorizationError", message: "The authenticated token is missing required scope: diagnostics:read.", requiredScope: "orchestration:read", requiredPermission: "diagnostics:read" };
    return Object.assign(new Error(JSON.stringify(error)), { cause: [{ _tag: "Fail", error }] });
  };
  const routes = createUsageDashboardRoutes({
    now: () => clock,
    cacheTtlMs: 30_000,
    log: (line) => logs.push(line),
    getTimeZone: async () => "UTC",
    readUsageRows: async () => ({ since: "2026-12-05", until: "2026-12-11", timeZone: "UTC", ledgerSince: "2026-12-01T00:00:00Z", days: ["2026-12-10"], rows: [row({ input: 1000 })] }),
    readUsageSummary: async () => {
      summaryCalls++;
      if (!allow) throw refusal();
      return { buckets: [{ provider: "claude", totals: { uncachedInputTokens: 10, outputTokens: 1 }, costUsd: 1 }] };
    },
    send: (res, status, body, headers = {}) => { Object.assign(res, { status, body, headers }); },
  });
  const get = async (query = "") => {
    const r = makeReq("GET", `/api/usage/dashboard?days=7${query}`);
    await routes.handle(r.req, r.res, r.url);
    assert.equal(r.res.status, 200, "a refusal degrades, never fails the dashboard");
    return r.res.body as UsageDashboardResponse;
  };
  assert.equal((await get()).accounts.available, false);
  for (let i = 0; i < 20; i++) { clock += 15_000; await get(); }
  assert.equal(summaryCalls, 1, "no T3 call per poll while the refusal stands");
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /lacks the diagnostics:read permission/);
  // A user's refresh asks once; still refused, it doesn't log again.
  await get("&refresh=1");
  assert.equal(summaryCalls, 2);
  assert.equal(logs.length, 1);
  // After the window it asks again, and a granted permission is used.
  allow = true;
  clock += USAGE_SUMMARY_DENIED_TTL_MS + 1;
  assert.equal((await get()).accounts.available, true);
  assert.equal(summaryCalls, 3);
  // A new token clears a remembered refusal at once.
  allow = false;
  await get("&refresh=1");
  assert.equal(summaryCalls, 4);
  routes.clearCache();
  allow = true;
  assert.equal((await get()).accounts.available, true);
  assert.equal(summaryCalls, 5);
});

test("long dashboard windows include the first requested ledger day and exclude the day before", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "usage-dashboard-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ledger = createUsageLedger({ file: path.join(dir, "ledger.json"), now: () => NOW });
  const routes = createUsageDashboardRoutes({
    now: () => NOW,
    getTimeZone: async () => "UTC",
    readUsageRows: ledger.rows,
    send: (res, status, body) => { Object.assign(res, { status, body }); },
  });
  const day = (back: number) => new Date(NOW - back * 86_400_000).toISOString().slice(0, 10);
  await ledger.add(Array.from({ length: 91 }, (_, back) => ({
    key: `thread:${back}`, day: day(back), bot: "scout", source: "you" as const,
    model: "gpt-5", input: 1, output: 0, cached: 0, cacheWrite: 0,
  })));
  for (const days of [7, 30, 31, 60, 90]) {
    const { req, res, url } = makeReq("GET", `/api/usage/dashboard?days=${days}`);
    await routes.handle(req, res, url);
    assert.equal(res.status, 200);
    const { view } = res.body as UsageDashboardResponse;
    assert.equal(view.days[0], day(days - 1));
    assert.equal(view.totalTokens, days, `${days}-day window`);
  }
});

// ---------- quota primitives (#516 PR 1) ----------

const QNOW_ISO = "2026-12-19T12:00:00Z";
const QNOW = Date.parse(QNOW_ISO);
const QFUTURE = "2026-12-20T12:00:00Z";
const QPAST = "2026-12-18T12:00:00Z";

const qw = (over: Partial<ProviderLimitWindow> = {}): ProviderLimitWindow => ({
  id: "weekly",
  label: "Weekly",
  kind: "weekly",
  usedPercent: 0,
  resetsAt: QFUTURE,
  startsAt: null,
  windowDays: 7,
  ...over,
});

const qp = (windows: ProviderLimitWindow[], over: Partial<ParsedProviderLimit> = {}): ParsedProviderLimit => ({
  id: "provider-1",
  name: "Provider One",
  driver: "codex",
  lab: "openai",
  windows,
  checkedAt: null,
  unavailable: false,
  resetCredits: null,
  externalUrl: null,
  ...over,
});

test("quota primitives: LOW_REMAINING_PERCENT, isWindowStale and isWindowExhausted boundaries", () => {
  assert.equal(LOW_REMAINING_PERCENT, 20);

  assert.equal(isWindowStale(qw({ resetsAt: QPAST }), QNOW), true);
  assert.equal(isWindowStale(qw({ resetsAt: QNOW_ISO }), QNOW), true, "reset exactly at now is stale");
  assert.equal(isWindowStale(qw({ resetsAt: QFUTURE }), QNOW), false);
  assert.equal(isWindowStale(qw({ resetsAt: null }), QNOW), false);
  assert.equal(isWindowStale(qw({ resetsAt: "not-a-date" }), QNOW), false);

  assert.equal(isWindowExhausted(qw({ usedPercent: 99.6, resetsAt: QFUTURE }), QNOW), false);
  assert.equal(isWindowExhausted(qw({ usedPercent: 99.9, resetsAt: QFUTURE }), QNOW), false);
  assert.equal(isWindowExhausted(qw({ usedPercent: 100, resetsAt: QFUTURE }), QNOW), true);
  assert.equal(isWindowExhausted(qw({ usedPercent: 100, resetsAt: QNOW_ISO }), QNOW), false, "reset at now is stale, not exhausted");
  assert.equal(isWindowExhausted(qw({ usedPercent: 100, resetsAt: QPAST }), QNOW), false);
  assert.equal(isWindowExhausted(qw({ usedPercent: 100, resetsAt: null }), QNOW), true);
  assert.equal(isWindowExhausted(qw({ usedPercent: 100, resetsAt: "not-a-date" }), QNOW), true, "unparseable reset behaves like no reset");
  assert.equal(isWindowExhausted(qw({ usedPercent: Number.NaN, resetsAt: QFUTURE }), QNOW), false);
  assert.equal(isWindowExhausted(qw({ usedPercent: 101, resetsAt: QFUTURE }), QNOW), true);
  assert.equal(isWindowExhausted(qw({ usedPercent: Number.POSITIVE_INFINITY, resetsAt: QFUTURE }), QNOW), false);
  assert.equal(isWindowExhausted(qw({ usedPercent: 0, resetsAt: null }), QNOW), false);
});

test("describeQuotaWindow: boundaries are computed on the unrounded value and 0% left requires 100% used", () => {
  const cases: Array<[number, number, boolean, number, string, boolean]> = [
    // usedPercent, remainingPercent, isSubOnePercent, fillPercent, level, exhausted (all with a future reset)
    [0, 100, false, 100, "ok", false],
    [0.4, 100, false, 100, "ok", false],
    [79.5, 20, false, 20, "ok", false],
    [79.9, 20, false, 20, "ok", false],
    [80, 20, false, 20, "low", false],
    [99.4, 1, true, 3, "low", false],
    [99.6, 1, true, 3, "low", false],
    [100, 0, false, 0, "exhausted", true],
  ];
  for (const [usedPercent, remainingPercent, isSubOnePercent, fillPercent, level, exhausted] of cases) {
    const described = describeQuotaWindow(qw({ usedPercent, resetsAt: QFUTURE }), QNOW);
    assert.ok(described, `${usedPercent}% used describes`);
    assert.equal(described.remainingPercent, remainingPercent, `${usedPercent}% remainingPercent`);
    assert.equal(described.isSubOnePercent, isSubOnePercent, `${usedPercent}% isSubOnePercent`);
    assert.equal(described.fillPercent, fillPercent, `${usedPercent}% fillPercent`);
    assert.equal(described.level, level, `${usedPercent}% level`);
    assert.equal(described.exhausted, exhausted, `${usedPercent}% exhausted`);
    assert.equal(described.stale, false, `${usedPercent}% stale`);
    assert.equal(described.resetMs, 86_400_000, `${usedPercent}% resetMs`);
    assert.equal(described.remainingPercent === 0, usedPercent >= 100, `${usedPercent}% only reads 0% left when used up`);
  }

  assert.deepEqual(describeQuotaWindow(qw({ usedPercent: 99.6, resetsAt: QFUTURE }), QNOW), {
    remainingPercent: 1,
    isSubOnePercent: true,
    fillPercent: 3,
    level: "low",
    stale: false,
    exhausted: false,
    resetMs: 86_400_000,
  });

  // stale and level are independent: an exhausted window whose reset expired is stale, not exhausted.
  assert.deepEqual(describeQuotaWindow(qw({ usedPercent: 100, resetsAt: QPAST }), QNOW), {
    remainingPercent: 0,
    isSubOnePercent: false,
    fillPercent: 0,
    level: "exhausted",
    stale: true,
    exhausted: false,
    resetMs: -86_400_000,
  });

  assert.equal(describeQuotaWindow(qw({ usedPercent: -1 }), QNOW), null);
  assert.equal(describeQuotaWindow(qw({ usedPercent: 101 }), QNOW), null);
  assert.equal(describeQuotaWindow(qw({ usedPercent: Number.NaN }), QNOW), null);

  const noReset = describeQuotaWindow(qw({ usedPercent: 50, resetsAt: null }), QNOW);
  assert.deepEqual(noReset, {
    remainingPercent: 50,
    isSubOnePercent: false,
    fillPercent: 50,
    level: "ok",
    stale: false,
    exhausted: false,
    resetMs: null,
  });
  const badReset = describeQuotaWindow(qw({ usedPercent: 50, resetsAt: "not-a-date" }), QNOW);
  assert.equal(badReset?.stale, false);
  assert.equal(badReset?.resetMs, null);
});

test("lowestRemainingWindow prefers live windows, then lowest remaining, kind urgency, sooner reset, stable order", () => {
  const provider = qp([
    qw({ id: "a", usedPercent: 10 }),
    qw({ id: "b", kind: "session", label: "Session", usedPercent: 90 }),
    qw({ id: "c", usedPercent: 50 }),
  ]);
  assert.equal(lowestRemainingWindow(provider, QNOW)?.window.id, "b");

  const liveBeatsStale = qp([
    qw({ id: "stale", usedPercent: 100, resetsAt: QPAST }),
    qw({ id: "live", usedPercent: 10, resetsAt: QFUTURE }),
  ]);
  const livePick = lowestRemainingWindow(liveBeatsStale, QNOW);
  assert.equal(livePick?.window.id, "live", "a live window wins even though the stale one has less left");
  assert.equal(livePick?.description.stale, false);

  const allStale = qp([
    qw({ id: "s1", usedPercent: 90, resetsAt: QPAST }),
    qw({ id: "s2", usedPercent: 100, resetsAt: QPAST }),
  ]);
  const stalePick = lowestRemainingWindow(allStale, QNOW);
  assert.equal(stalePick?.window.id, "s2");
  assert.equal(stalePick?.description.stale, true);

  const kindTie = qp([
    qw({ id: "weekly", kind: "weekly", usedPercent: 90, resetsAt: QFUTURE }),
    qw({ id: "session", kind: "session", label: "Session", usedPercent: 90, resetsAt: QFUTURE }),
  ]);
  assert.equal(lowestRemainingWindow(kindTie, QNOW)?.window.id, "session", "session is more urgent than weekly on a tie");

  const resetTie = qp([
    qw({ id: "later", usedPercent: 90, resetsAt: "2026-12-22T12:00:00Z" }),
    qw({ id: "sooner", usedPercent: 90, resetsAt: QFUTURE }),
  ]);
  assert.equal(lowestRemainingWindow(resetTie, QNOW)?.window.id, "sooner");

  const nullResetTie = qp([
    qw({ id: "no-reset", usedPercent: 90, resetsAt: null }),
    qw({ id: "dated", usedPercent: 90, resetsAt: QFUTURE }),
  ]);
  assert.equal(lowestRemainingWindow(nullResetTie, QNOW)?.window.id, "dated", "a dated reset beats no reset on a tie");

  const stableTie = qp([
    qw({ id: "first", usedPercent: 90 }),
    qw({ id: "second", usedPercent: 90 }),
  ]);
  assert.equal(lowestRemainingWindow(stableTie, QNOW)?.window.id, "first");

  assert.equal(lowestRemainingWindow(qp([qw({ usedPercent: 100 })], { unavailable: true }), QNOW), null);
  assert.equal(lowestRemainingWindow(qp([]), QNOW), null);
  assert.equal(lowestRemainingWindow(qp([qw({ usedPercent: Number.NaN }), qw({ id: "x", usedPercent: 101 })]), QNOW), null);
});

test("lowestRemaining spans providers with the same preference, omits unavailable, and infers driver", () => {
  assert.equal(lowestRemaining([], QNOW), null);

  const unavailable100 = qp([qw({ usedPercent: 100 })], { id: "off", unavailable: true });
  const live10 = qp([qw({ id: "live", usedPercent: 10 })], { id: "live-prov", name: "Live", driver: "codex" });
  const across = lowestRemaining([unavailable100, live10], QNOW);
  assert.equal(across?.providerId, "live-prov");
  assert.equal(across?.providerName, "Live");
  assert.equal(across?.driver, "codex");
  assert.equal(across?.window.id, "live");

  const stale100 = qp([qw({ id: "stale", usedPercent: 100, resetsAt: QPAST })], { id: "stale-prov" });
  const globalLive = lowestRemaining([stale100, live10], QNOW);
  assert.equal(globalLive?.providerId, "live-prov", "any live window beats every stale window across providers");

  const allStaleAcross = lowestRemaining([
    qp([qw({ id: "a", usedPercent: 80, resetsAt: QPAST })], { id: "pa" }),
    qp([qw({ id: "b", usedPercent: 95, resetsAt: QPAST })], { id: "pb" }),
  ], QNOW);
  assert.equal(allStaleAcross?.providerId, "pb");
  assert.equal(allStaleAcross?.description.stale, true);

  const kindAcross = lowestRemaining([
    qp([qw({ id: "w", kind: "weekly", usedPercent: 90 })], { id: "pw" }),
    qp([qw({ id: "s", kind: "session", label: "Session", usedPercent: 90 })], { id: "ps" }),
  ], QNOW);
  assert.equal(kindAcross?.providerId, "ps", "kind urgency breaks a cross-provider tie");

  const inferred = lowestRemaining([
    qp([qw({ usedPercent: 42 })], { id: "g", name: "Gemini", driver: "", lab: "google" }),
  ], QNOW);
  assert.equal(inferred?.driver, "antigravity");
});

test("groupProviderLimitsByAccount groups by real driver, keeps every window urgent-first, and flags attention", () => {
  const antiWindows = (prefix: string): ProviderLimitWindow[] => [
    qw({ id: `${prefix}-weekly`, label: "Weekly", kind: "weekly", usedPercent: 42, resetsAt: QFUTURE }),
    qw({ id: `${prefix}-session`, label: "Session", kind: "session", usedPercent: 81, resetsAt: QFUTURE }),
    qw({ id: `${prefix}-stale`, label: "Stale bucket", kind: "other", usedPercent: 99, resetsAt: QPAST }),
    qw({ id: `${prefix}-daily`, label: "Daily", kind: "daily", usedPercent: 10, resetsAt: QFUTURE }),
  ];
  const providers: ParsedProviderLimit[] = [
    qp(antiWindows("a1"), { id: "anti-1", name: "Cristian", driver: "antigravity", lab: "google", checkedAt: "2026-12-19T11:00:00Z", resetCredits: 2, resetCreditReadOnly: true, externalUrl: "https://example.test/usage" }),
    qp(antiWindows("a2"), { id: "anti-2", name: "Work", driver: "antigravity", lab: "google" }),
    qp([qw({ id: "oc-weekly", usedPercent: 5 })], { id: "oc-1", name: "OpenCode Go", driver: "opencode", lab: "other" }),
    qp([qw({ id: "cx-weekly", usedPercent: 100 })], { id: "cx-1", name: "Codex", driver: "codex", lab: "openai" }),
    qp([], { id: "off-1", name: "Local Ollama", driver: "opencode", lab: "other", unavailable: true }),
    qp([qw({ id: "g-weekly", usedPercent: 3 })], { id: "g-1", name: "Gemini", driver: "", lab: "google" }),
  ];

  const groups = groupProviderLimitsByAccount(providers, QNOW);

  // Appearance order preserved; empty driver falls back to the lab driver (google -> antigravity group).
  assert.deepEqual(groups.map((g) => [g.driver, g.providerName, g.accountCount]), [
    ["antigravity", "Antigravity", 3],
    ["opencode", "OpenCode", 2],
    ["codex", "Codex", 1],
  ]);
  const anti = groups[0]!;
  assert.equal(anti.needsAttention, true, "low (81% used = 19% left) and stale windows need attention");
  assert.deepEqual(anti.accounts.map((a) => a.provider.id), ["anti-1", "anti-2", "g-1"]);
  // Vigentes primero por menor restante, stale al final; las 4 ventanas se conservan.
  assert.deepEqual(anti.accounts[0]!.windows.map((w) => w.window.id), ["a1-session", "a1-weekly", "a1-daily", "a1-stale"]);
  assert.equal(anti.accounts[0]!.windows[0]!.description.remainingPercent, 19);
  assert.equal(anti.accounts[0]!.windows[0]!.description.level, "low");
  assert.equal(anti.accounts[0]!.windows[3]!.description.stale, true);
  // Account metadata rides along untouched.
  assert.equal(anti.accounts[0]!.provider.resetCredits, 2);
  assert.equal(anti.accounts[0]!.provider.resetCreditReadOnly, true);
  assert.equal(anti.accounts[0]!.provider.externalUrl, "https://example.test/usage");
  assert.equal(anti.accounts[0]!.provider.checkedAt, "2026-12-19T11:00:00Z");

  assert.equal(groups[1]!.needsAttention, false, "healthy and unavailable-only groups do not flag attention by themselves");
  assert.equal(groups[1]!.accounts[1]!.provider.unavailable, true);
  assert.deepEqual(groups[1]!.accounts[1]!.windows, []);
  assert.equal(groups[2]!.needsAttention, true, "100% used live window is exhausted -> attention");

  assert.deepEqual(groupProviderLimitsByAccount([], QNOW), []);
});

test("parseProviderUsageLimits respects structured kind and derives windowDays from windowDurationMins", () => {
  const parsed = parseProviderUsageLimits({
    providers: [
      {
        instanceId: "p1",
        driver: "codex",
        displayName: "P1",
        usageLimits: {
          windows: [
            { id: "mystery", label: "Mystery label", kind: "weekly", usedPercent: 10 },
            { id: "weekly", label: "Weekly", kind: "session", usedPercent: 20 },
            { id: "bogus", label: "Bogus label", kind: "not-a-kind", usedPercent: 30 },
            { id: "plain", label: "Weekly", usedPercent: 40 },
            { id: "forced", label: "Weekly", kind: "other", usedPercent: 50 },
          ],
        },
      },
    ],
  });
  assert.deepEqual(parsed[0]!.windows.map((w) => [w.id, w.kind]), [
    ["mystery", "weekly"],
    ["weekly", "session"],
    ["bogus", "other"],
    ["plain", "weekly"],
    ["forced", "other"],
  ]);

  const durations = parseProviderUsageLimits({
    providers: [
      {
        instanceId: "p2",
        driver: "codex",
        displayName: "P2",
        usageLimits: {
          windows: [
            { id: "a", label: "Alpha", usedPercent: 10, windowDurationMins: 10080 },
            { id: "b", label: "Beta", usedPercent: 10, windowDurationMins: 300 },
            { id: "c", label: "Gamma", usedPercent: 10, windowDurationMins: 1440 },
            { id: "d", label: "Delta", usedPercent: 10, windowDays: 30, windowDurationMins: 10080 },
            { id: "e", label: "Epsilon", usedPercent: 10, windowDurationMins: 719 },
            { id: "f", label: "Zeta", usedPercent: 10, windowDurationMins: 720 },
            { id: "f2", label: "Zeta2", usedPercent: 10, windowDurationMins: 1439 },
            { id: "f3", label: "Zeta3", usedPercent: 10, windowDurationMins: 2100 },
            { id: "g", label: "Eta", usedPercent: 10, windowDurationMins: 200000 },
            { id: "h", label: "Theta", usedPercent: 10, windowDurationMins: 0 },
          ],
        },
      },
    ],
  });
  assert.deepEqual(durations[0]!.windows.map((w) => [w.id, w.windowDays, w.kind]), [
    ["a", 7, "weekly"],
    ["b", null, "other"],
    ["c", 1, "daily"],
    ["d", 30, "monthly"],
    ["e", null, "other"],
    ["f", null, "other"],
    ["f2", null, "other"],
    ["f3", null, "other"],
    ["g", null, "other"],
    ["h", null, "other"],
  ]);
});

test("parseProviderUsageLimits keeps Antigravity (4 windows, no separator) and Codex (2 sessions) windows separate", () => {
  const antigravity = parseProviderUsageLimits({
    providers: [
      {
        instanceId: "anti",
        driver: "antigravity",
        displayName: "Antigravity",
        usageLimits: {
          windows: [
            { id: "gemini-session", label: "Session", usedPercent: 10 },
            { id: "gemini-weekly", label: "Weekly", usedPercent: 20 },
            { id: "3p-session", label: "Claude and GPT session", usedPercent: 30 },
            { id: "3p-weekly", label: "Claude and GPT weekly", usedPercent: 40 },
          ],
        },
      },
    ],
  });
  assert.equal(antigravity[0]!.windows.length, 4);
  assert.deepEqual(antigravity[0]!.windows.map((w) => w.kind), ["session", "weekly", "session", "weekly"]);

  const codex = parseProviderUsageLimits({
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        usageLimits: {
          windows: [
            { id: "codex-session-a", label: "Session", usedPercent: 11 },
            { id: "codex-session-b", label: "Session", usedPercent: 22 },
            { id: "codex-weekly", label: "Weekly", usedPercent: 33 },
          ],
        },
      },
    ],
  });
  assert.equal(codex[0]!.windows.length, 3);
  assert.deepEqual(codex[0]!.windows.map((w) => w.kind), ["session", "session", "weekly"]);
});

test("mergeProviderUsageLimits matches by exact id first, then by kind only when unique on both sides", () => {
  const primary = [qp([
    qw({ id: " Weekly ", label: "Weekly", kind: "weekly", usedPercent: 82, resetsAt: null, windowDays: null }),
    qw({ id: "CUSTOM", label: "Custom", kind: "other", usedPercent: 5, resetsAt: null, windowDays: null }),
  ])];
  const secondary = [qp([
    qw({ id: "weekly", label: "This week", kind: "weekly", usedPercent: 50, resetsAt: QFUTURE, windowDays: 7 }),
    qw({ id: "custom", label: "Custom cfg", kind: "weekly", usedPercent: 9, resetsAt: QPAST, windowDays: 7 }),
  ])];
  const merged = mergeProviderUsageLimits(primary, secondary);
  assert.equal(merged[0]!.windows.length, 2);
  assert.equal(merged[0]!.windows[0]!.id, "weekly");
  assert.equal(merged[0]!.windows[0]!.label, "This week");
  assert.equal(merged[0]!.windows[0]!.usedPercent, 82, "fresh primary percent wins");
  assert.equal(merged[0]!.windows[0]!.resetsAt, QFUTURE, "secondary metadata fills missing primary fields");
  assert.equal(merged[0]!.windows[0]!.windowDays, 7);
  assert.equal(merged[0]!.windows[1]!.usedPercent, 5, "id match merges even when kinds differ");
  assert.equal(merged[0]!.windows[1]!.kind, "weekly", "other kind on the primary takes the matched kind");

  const flatWeekly = parseProviderUsageLimits([
    { instanceId: "x", label: "X", window: "weekly", fraction: 0.85, resetsAt: null },
  ]);
  const oneWeeklyConfig = parseProviderUsageLimits({
    providers: [{
      instanceId: "x", driver: "codex", displayName: "X",
      usageLimits: { windows: [{ id: "cfg-weekly", label: "Weekly", usedPercent: 50, resetsAt: QFUTURE, windowDays: 7 }] },
    }],
  });
  const fused = mergeProviderUsageLimits(flatWeekly, oneWeeklyConfig);
  assert.equal(fused[0]!.windows.length, 1, "a sole weekly on each side fuses by kind");
  assert.equal(fused[0]!.windows[0]!.id, "cfg-weekly");
  assert.equal(fused[0]!.windows[0]!.usedPercent, 85);
  assert.equal(fused[0]!.windows[0]!.resetsAt, QFUTURE);
  assert.equal(fused[0]!.windows[0]!.windowDays, 7);

  const twoWeeklyConfig = parseProviderUsageLimits({
    providers: [{
      instanceId: "x", driver: "codex", displayName: "X",
      usageLimits: {
        windows: [
          { id: "cfg-a", label: "Weekly A", usedPercent: 50 },
          { id: "cfg-b", label: "Weekly B", usedPercent: 60 },
        ],
      },
    }],
  });
  const ambiguous = mergeProviderUsageLimits(flatWeekly, twoWeeklyConfig);
  assert.deepEqual(ambiguous[0]!.windows.map((w) => [w.id, w.usedPercent]), [
    ["weekly", 85],
    ["cfg-a", 50],
    ["cfg-b", 60],
  ], "ambiguous kind keeps every window without overwriting any");

  const otherPrimary = [qp([qw({ id: "a", kind: "other", label: "A", usedPercent: 1 })])];
  const otherSecondary = [qp([qw({ id: "b", kind: "other", label: "B", usedPercent: 2 })])];
  assert.equal(mergeProviderUsageLimits(otherPrimary, otherSecondary)[0]!.windows.length, 2, "other never matches by kind");
});

test("mergeProviderUsageLimits does not collapse duplicate kinds when ids match (Antigravity/Codex)", () => {
  const freshAnti = parseProviderUsageLimits({
    providers: [{
      instanceId: "anti", driver: "antigravity", displayName: "Antigravity",
      usageLimits: {
        windows: [
          { id: "gemini-session", label: "Session", usedPercent: 11 },
          { id: "gemini-weekly", label: "Weekly", usedPercent: 22 },
          { id: "3p-session", label: "Claude and GPT session", usedPercent: 33 },
          { id: "3p-weekly", label: "Claude and GPT weekly", usedPercent: 44 },
        ],
      },
    }],
  });
  const configAnti = parseProviderUsageLimits({
    providers: [{
      instanceId: "anti", driver: "antigravity", displayName: "Antigravity",
      usageLimits: {
        windows: [
          { id: "gemini-session", label: "Session", usedPercent: 91 },
          { id: "gemini-weekly", label: "Weekly", usedPercent: 92 },
          { id: "3p-session", label: "Claude and GPT session", usedPercent: 93 },
          { id: "3p-weekly", label: "Claude and GPT weekly", usedPercent: 94 },
        ],
      },
    }],
  });
  const mergedAnti = mergeProviderUsageLimits(freshAnti, configAnti);
  assert.deepEqual(mergedAnti[0]!.windows.map((w) => [w.id, w.usedPercent]), [
    ["gemini-session", 11],
    ["gemini-weekly", 22],
    ["3p-session", 33],
    ["3p-weekly", 44],
  ]);

  const freshCodex = qp([
    qw({ id: "s-a", kind: "session", label: "Session", usedPercent: 11 }),
    qw({ id: "s-b", kind: "session", label: "Session", usedPercent: 22 }),
    qw({ id: "w", kind: "weekly", label: "Weekly", usedPercent: 33 }),
  ]);
  const configCodex = qp([
    qw({ id: "s-a", kind: "session", label: "Session", usedPercent: 91 }),
    qw({ id: "s-b", kind: "session", label: "Session", usedPercent: 92 }),
    qw({ id: "w", kind: "weekly", label: "Weekly", usedPercent: 93 }),
  ]);
  const mergedCodex = mergeProviderUsageLimits([freshCodex], [configCodex]);
  assert.deepEqual(mergedCodex[0]!.windows.map((w) => [w.id, w.usedPercent]), [
    ["s-a", 11],
    ["s-b", 22],
    ["w", 33],
  ]);

  const distinctIds = mergeProviderUsageLimits(
    [qp([qw({ id: "p1", kind: "session", label: "Session", usedPercent: 11 }), qw({ id: "p2", kind: "session", label: "Session", usedPercent: 22 })])],
    [qp([qw({ id: "c1", kind: "session", label: "Session", usedPercent: 91 }), qw({ id: "c2", kind: "session", label: "Session", usedPercent: 92 })])],
  );
  assert.deepEqual(distinctIds[0]!.windows.map((w) => w.id), ["p1", "p2", "c1", "c2"], "duplicate kinds with distinct ids stay separate");

  const readOnly = mergeProviderUsageLimits(
    [qp([qw({ usedPercent: 1 })], { resetCreditReadOnly: true })],
    [qp([qw({ usedPercent: 2 })])],
  );
  assert.equal(readOnly[0]!.resetCreditReadOnly, true);
  const readOnlySecondary = mergeProviderUsageLimits(
    [qp([qw({ usedPercent: 1 })])],
    [qp([qw({ usedPercent: 2 })], { resetCreditReadOnly: true })],
  );
  assert.equal(readOnlySecondary[0]!.resetCreditReadOnly, true);

  // Two-pass exact-id matching is independent of primary window order and never produces duplicate ids.
  const cfgSingle = qp([qw({ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 90 })]);
  const forward = mergeProviderUsageLimits(
    [qp([
      qw({ id: "seven_day", kind: "weekly", label: "Seven day", usedPercent: 40 }),
      qw({ id: "weekly", kind: "other", label: "Custom weekly", usedPercent: 70 }),
    ])],
    [cfgSingle],
  );
  const reversed = mergeProviderUsageLimits(
    [qp([
      qw({ id: "weekly", kind: "other", label: "Custom weekly", usedPercent: 70 }),
      qw({ id: "seven_day", kind: "weekly", label: "Seven day", usedPercent: 40 }),
    ])],
    [cfgSingle],
  );
  assert.deepEqual(
    forward[0]!.windows.map((w) => [w.id, w.kind, w.usedPercent]),
    [["seven_day", "weekly", 40], ["weekly", "weekly", 70]],
  );
  assert.deepEqual(
    reversed[0]!.windows.map((w) => [w.id, w.kind, w.usedPercent]),
    [["weekly", "weekly", 70], ["seven_day", "weekly", 40]],
  );
});
