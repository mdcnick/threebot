import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildUsageDashboard } from "../../server/usage-dashboard.mts";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
};

const window = domWindow(new Window({ url: "http://usage-dashboard.test" }));
for (const key of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "SVGElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
  "requestAnimationFrame",
  "cancelAnimationFrame",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  root: webRoot,
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "usage-dashboard-test-entry",
      resolveId: (id) => (id.endsWith("virtual:usage-dashboard-tests") ? "\0usage-dashboard-tests" : undefined),
      load: (id) =>
        id === "\0usage-dashboard-tests"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export {
              computeNiceAxis,
              buildStackedAreaPaths,
              formatPercent,
              formatCurrency,
            } from ${JSON.stringify(`${src}components/UsageDashboardCard.tsx`)};
            export { UsagePanel } from ${JSON.stringify(`${src}components/UsagePanel.tsx`)};
            export { ProviderUsageLimits, formatCountdown } from ${JSON.stringify(`${src}components/ProviderUsageLimits.tsx`)};
            export { lowestUsageDetailTitle, percentLeftText, quotaVisibleText, quotaAriaText, quotaStatusText } from ${JSON.stringify(`${src}lib/usageLabels.ts`)};
            export { describeQuotaWindow, lowestRemaining } from ${JSON.stringify(`${src}lib/usageApi.ts`)};
            export { resetT3Features } from ${JSON.stringify(`${src}lib/t3Extensions.ts`)};
            export { clearUsageDashboardCache } from ${JSON.stringify(`${src}lib/usageApi.ts`)};
            export { I18nProvider } from ${JSON.stringify(`${src}i18n/index.tsx`)};`
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: {
    ssr: "virtual:usage-dashboard-tests",
    write: false,
    rollupOptions: { output: { codeSplitting: false } },
  },
});

const dir = await mkdtemp(join(tmpdir(), "bot-usage-dashboard-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const {
  createElement: h,
  act,
  createRoot,
  UsagePanel,
  ProviderUsageLimits,
  formatCountdown,
  lowestUsageDetailTitle,
  percentLeftText,
  quotaVisibleText,
  quotaAriaText,
  quotaStatusText,
  describeQuotaWindow,
  lowestRemaining,
  resetT3Features,
  clearUsageDashboardCache,
  computeNiceAxis,
  buildStackedAreaPaths,
  formatPercent,
  formatCurrency,
  I18nProvider,
} = await import(pathToFileURL(file).href);
const { catalog: esCatalog } = await import("../../shared/i18n/locales/es.mts");

after(async () => {
  for (const c of channels) {
    c.port1.close();
    c.port2.close();
  }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-11T12:00:00Z");

const multiLabDashboard = buildUsageDashboard({
  rows: [
    // Anthropic / Claude: 444k You + 556k Routines = 1,000,000 tokens
    { day: "2026-12-08", bot: "scout", source: "you", model: "claude-opus-5-5", input: 100_000, cached: 0, cacheWrite: 0, output: 20_000, turns: 3 },
    { day: "2026-12-09", bot: "chief", source: "routine", model: "claude-sonnet-4-5", input: 160_000, cached: 40_000, cacheWrite: 0, output: 20_000, turns: 5 },
    { day: "2026-12-10", bot: "scout", source: "you", model: "claude-opus-5-5", input: 280_000, cached: 0, cacheWrite: 0, output: 44_000, turns: 7 },
    { day: "2026-12-10", bot: "scribe", source: "routine", model: "claude-opus-5-5", input: 300_000, cached: 0, cacheWrite: 0, output: 36_000, turns: 6 },
    // OpenAI / Codex: 300k You + 100k Routines = 400,000 tokens
    { day: "2026-12-09", bot: "codex-bot", source: "you", model: "gpt-6.1-sol", input: 240_000, cached: 0, cacheWrite: 0, output: 60_000, turns: 4 },
    { day: "2026-12-11", bot: "chief", source: "routine", model: "codex-mini", input: 80_000, cached: 0, cacheWrite: 0, output: 20_000, turns: 2 },
  ],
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
            { id: "5h", label: "Session", usedPercent: 18, resetsAt: "2026-12-11T16:00:00Z" },
          ],
        },
      },
      {
        instanceId: "codex-main",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        usageLimits: {
          windows: [
            { id: "weekly", label: "Weekly", usedPercent: 24, resetsAt: "2026-12-16T00:00:00Z" },
          ],
        },
      },
    ],
  },
  bots: [
    { slug: "scout", name: "Scout", color: "teal" },
    { slug: "chief", name: "Chief", color: "orange" },
    { slug: "scribe", name: "Scribe", color: "#ff309b" },
    { slug: "codex-bot", name: "Codex Reviewer", color: "violet" },
  ],
  timeZone: "UTC",
  now: NOW,
});

let root: any;
let host: HTMLElement;

beforeEach(() => {
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

const renderCard = async (props: Record<string, unknown>) => {
  const fetchDashboard = props.fetchDashboard ?? (async () => props.data);
  await act(async () => root.render(h(UsagePanel, { fetchDashboard, now: () => NOW })));
  if (props.defaultLab && props.defaultLab !== "all") {
    const tab = host.querySelector(`[data-lab-tab="${props.defaultLab}"]`);
    if (tab) await click(tab);
  }
};

const click = async (el: Element | null) => {
  assert.ok(el, "expected interactive element");
  await act(async () => {
    el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });
};

test("renders Grok-Bot style UsageDashboardCard with token hero, lab pills, stacked bar, legend, and SVG stacked areas", async () => {
  await renderCard({ data: multiLabDashboard, defaultLab: "anthropic" });

  const card = host.querySelector<HTMLElement>('[data-usage-dashboard="ready"]');
  assert.ok(card, "card renders in ready state");
  assert.equal(card.dataset.usageMode, "tokens");
  assert.equal(card.dataset.activeLab, "anthropic");

  // Hero figure is tokens over the rolling Dec 5 – Dec 11 window; no weekly-limit overlay or reset pill.
  assert.equal(host.querySelector('[data-usage-hero="true"]')?.textContent?.trim(), "1.0M tokens");
  assert.match(host.querySelector('[data-usage-subtitle="true"]')?.textContent ?? "", /Dec 5 – Dec 11/);
  assert.doesNotMatch(host.querySelector('[data-usage-subtitle="true"]')?.textContent ?? "", /weekly limit/);
  assert.equal(host.querySelector('[data-usage-reset-pill="true"]'), null);
  // Lab tabs carry no limit percentage any more.
  assert.equal(host.querySelector('[data-lab-tab="anthropic"] .tabular-nums'), null);

  // Lab tabs only include active labs (All, Claude, Codex) — not Gemini/Grok/Other
  const tabs = [...host.querySelectorAll<HTMLButtonElement>("[data-lab-tab]")].map((el) => el.dataset.labTab);
  assert.deepEqual(tabs, ["all", "anthropic", "openai"]);
  assert.equal(host.querySelector('[data-lab-tab="anthropic"]')?.getAttribute("aria-selected"), "true");

  // Horizontal stacked progress bar shows blue You and amber Routines segments
  const youBar = host.querySelector<HTMLElement>('[data-usage-segment="you"]');
  const routineBar = host.querySelector<HTMLElement>('[data-usage-segment="routine"]');
  assert.ok(youBar && routineBar, "both source segments render in stacked bar");
  assert.match(youBar.getAttribute("style") ?? "", /#0a84ff|rgb\(10,\s*132,\s*255\)/i);
  assert.match(routineBar.getAttribute("style") ?? "", /#ff9f0a|rgb\(255,\s*159,\s*10\)/i);

  // Colored dot legend shows token shares: You 44.4% -> 44%, Routines 55.6% -> 56%
  const legendText = host.querySelector('[data-usage-legend="true"]')?.textContent ?? "";
  assert.match(legendText, /You/);
  assert.match(legendText, /44%/);
  assert.match(legendText, /Routines/);
  assert.match(legendText, /56%/);

  // Pure SVG stacked area chart has valid cubic paths, 2px top strokes, gradients, gridlines & date labels
  const areas = [...host.querySelectorAll<SVGPathElement>("[data-usage-area]")];
  const strokes = [...host.querySelectorAll<SVGPathElement>("[data-usage-stroke]")];
  assert.equal(areas.length, 2);
  assert.equal(strokes.length, 2);
  for (const area of areas) {
    const d = area.getAttribute("d") ?? "";
    assert.ok(d.startsWith("M") && d.includes("C") && d.endsWith("Z"), `valid closed cubic area path: ${d}`);
    assert.equal(d.includes("NaN"), false, "area path never contains NaN");
  }
  for (const stroke of strokes) {
    const d = stroke.getAttribute("d") ?? "";
    assert.ok(d.startsWith("M") && d.includes("C"), `valid top stroke path: ${d}`);
    assert.equal(stroke.getAttribute("stroke-width"), "2");
    assert.equal(d.includes("NaN"), false, "stroke path never contains NaN");
  }
  const xLabels = [...host.querySelectorAll("[data-usage-xlabel]")].map((el) => el.textContent?.trim());
  assert.equal(xLabels[0], "Dec 5");
  assert.equal(xLabels[xLabels.length - 1], "Dec 11");
});

const groupSelector = () => host.querySelector<HTMLSelectElement>('select[aria-label="Group usage by"]')!;
async function chooseGroup(value: string) {
  const selector = groupSelector();
  assert.ok([...selector.options].some(option => option.value === value));
  await act(async () => {
    selector.value = value;
    selector.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  assert.equal(selector.value, value);
}

test("switches cleanly between By source, By Bot (with real Bot accent colors), By lab, and Lab filter tabs", async () => {
  await renderCard({ data: multiLabDashboard, defaultLab: "all" });

  // Initially on All + By source -> combined 1.4M tokens
  assert.equal(host.querySelector('[data-usage-hero="true"]')?.textContent?.trim(), "1.4M tokens");
  assert.equal(groupSelector().value, "source");

  // Switch to By Bot
  await chooseGroup("bot");
  assert.equal(groupSelector().value, "bot");
  const botLegendIds = [...host.querySelectorAll<HTMLElement>("[data-usage-legend-item]")].map((el) => el.dataset.usageLegendItem);
  assert.deepEqual(botLegendIds.sort(), ["chief", "codex-bot", "scout", "scribe"]);
  // Verify actual Threebot accent color on Scout (#1CC3B0 teal) and Scribe (#ff309b)
  const scoutDot = host.querySelector<HTMLElement>('[data-usage-dot="scout"]');
  const scribeDot = host.querySelector<HTMLElement>('[data-usage-dot="scribe"]');
  assert.match(scoutDot?.getAttribute("style") ?? "", /#1cc3b0|rgb\(28,\s*195,\s*176\)/i);
  assert.match(scribeDot?.getAttribute("style") ?? "", /#ff309b|rgb\(255,\s*48,\s*155\)/i);
  assert.equal(host.querySelectorAll("[data-usage-area]").length, 4);

  // Switch to By lab
  await chooseGroup("lab");
  assert.equal(groupSelector().value, "lab");
  const labLegendIds = [...host.querySelectorAll<HTMLElement>("[data-usage-legend-item]")].map((el) => el.dataset.usageLegendItem);
  assert.deepEqual(labLegendIds, ["anthropic", "openai"]);
  assert.equal(host.querySelectorAll("[data-usage-area]").length, 2);

  // Switch lab tab from All -> Codex: token hero, still no reset pill.
  await click(host.querySelector('[data-lab-tab="openai"]'));
  assert.equal(host.querySelector('[data-lab-tab="openai"]')?.getAttribute("aria-selected"), "true");
  assert.equal(host.querySelector('[data-usage-hero="true"]')?.textContent?.trim(), "400k tokens");
  assert.equal(host.querySelector('[data-usage-reset-pill="true"]'), null);

  // Switch back to By source on Codex tab
  await chooseGroup("source");
  assert.deepEqual(
    [...host.querySelectorAll<HTMLElement>("[data-usage-legend-item]")].map((el) => el.dataset.usageLegendItem),
    ["you", "routine"],
  );
});

test("shows interactive day breakdown tooltip on day hover/click", async () => {
  await renderCard({ data: multiLabDashboard, defaultLab: "anthropic" });
  assert.equal(host.querySelector('[data-usage-tooltip="true"]'), null, "tooltip hidden initially");

  const dec10 = host.querySelector('[data-usage-day="2026-12-10"]');
  assert.ok(dec10, "Dec 10 interactive target exists");
  await click(dec10);

  const tooltip = host.querySelector('[data-usage-tooltip="true"]');
  assert.ok(tooltip, "tooltip renders for active day");
  assert.match(tooltip.textContent ?? "", /Dec 10/);
  assert.match(tooltip.textContent ?? "", /You/);
  assert.match(tooltip.textContent ?? "", /Routines/);
  assert.ok(host.querySelector('[data-usage-hover-guide="true"]'), "vertical guide line renders");
});

test("renders graceful token/USD fallback mode when provider limits are absent", async () => {
  const fallbackDashboard = buildUsageDashboard({
    rows: [
      { day: "2026-12-09", bot: "scout", source: "you", model: "gemini-4-neon", input: 450_000, cached: 50_000, cacheWrite: 0, output: 100_000, turns: 4 },
      { day: "2026-12-10", bot: "ops", source: "routine", model: "grok-4.7", input: 320_000, cached: 0, cacheWrite: 0, output: 80_000, turns: 3 },
    ],
    providerUsageLimits: null,
    accounts: [
      { account: "Antigravity", input: 450_000, cached: 50_000, cacheWrite: 0, output: 100_000, costUsd: 2.4, unpricedRecords: 0 },
      { account: "Grok", input: 320_000, cached: 0, cacheWrite: 0, output: 80_000, costUsd: 1.6, unpricedRecords: 0 },
    ],
    timeZone: "UTC",
    now: NOW,
  });

  await renderCard({ data: fallbackDashboard });

  const card = host.querySelector<HTMLElement>('[data-usage-dashboard="ready"]');
  assert.equal(card?.dataset.usageMode, "tokens");
  assert.equal(host.querySelector('[data-usage-hero="true"]')?.textContent?.trim(), "1.0M tokens");
  assert.match(host.querySelector('[data-usage-subtitle="true"]')?.textContent ?? "", /≈ \$4\.00/);
  assert.equal(host.querySelector('[data-usage-reset-pill="true"]'), null);

  // Relative % share shows 60% You / 40% Routines
  const legendText = host.querySelector('[data-usage-legend="true"]')?.textContent ?? "";
  assert.match(legendText, /60%/);
  assert.match(legendText, /40%/);

  // Stacked area SVG paths still render cleanly in token mode
  const areas = [...host.querySelectorAll<SVGPathElement>("[data-usage-area]")];
  assert.equal(areas.length, 2);
  for (const area of areas) {
    assert.equal((area.getAttribute("d") ?? "").includes("NaN"), false);
  }
});

test("chart axis and stacked area path builders handle edge cases cleanly", () => {
  assert.deepEqual(computeNiceAxis(0, "percent"), { max: 30, ticks: [0, 10, 20, 30] });
  assert.deepEqual(computeNiceAxis(26, "percent"), { max: 30, ticks: [0, 10, 20, 30] });
  const tokenAxis = computeNiceAxis(250_000, "tokens");
  assert.ok(tokenAxis.max >= 250_000 && tokenAxis.ticks[0] === 0);

  assert.equal(formatPercent(0), "0%");
  assert.equal(formatPercent(0.42), "0.4%");
  assert.equal(formatPercent(36.2), "36%");
  assert.equal(formatCurrency(0.004), "<$0.01");
  assert.equal(formatCurrency(4.2), "$4.20");

  // Single-day stacked area produces valid closed paths without NaN
  const single = buildStackedAreaPaths({
    slices: [
      {
        id: "you",
        label: "You",
        color: "#0a84ff",
        tokens: 1000,
        inputTokens: 800,
        cachedTokens: 0,
        outputTokens: 200,
        turns: 1,
        costUsd: null,
        sharePercent: 100,
        limitPercent: 12,
        dailyTokens: [1000],
        dailyLimitPercent: [12],
        dailySharePercent: [100],
      },
    ],
    dayCount: 1,
    mode: "percent",
    maxValue: 30,
    xAt: () => 200,
    yAt: (v) => 180 - (v / 30) * 160,
  });
  assert.equal(single.length, 1);
  assert.ok(single[0].areaPath.startsWith("M") && single[0].areaPath.endsWith("Z"));
  assert.equal(single[0].areaPath.includes("NaN"), false);
});

test("the Usage panel recovers cleanly on Retry without re-fetching when switching preloaded lab tabs", async () => {
  let calls = 0;
  const fetchDashboard = async () => {
    calls++;
    if (calls === 1) throw new Error("network down");
    return multiLabDashboard;
  };

  await renderCard({ fetchDashboard });
  assert.equal(calls, 1);
  assert.ok(host.querySelector('[data-usage-dashboard="error"]'), "renders error state on failed fetch");

  const retryBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Retry") ?? null;
  await click(retryBtn);
  assert.equal(calls, 2, "Retry fetches once without looping");
  assert.ok(host.querySelector('[data-usage-dashboard="ready"]'), "recovers into ready dashboard");

  // Switching to a preloaded lab tab uses cached `views` with zero extra network calls.
  await click(host.querySelector('[data-lab-tab="anthropic"]'));
  assert.equal(calls, 2);
  assert.equal(host.querySelector('[data-usage-hero="true"]')?.textContent?.trim(), "1.0M tokens");
});

test("supports By model grouping, cache % & in/out token detail, ledgerSince note, and in/out day tooltips", async () => {
  const withLedgerSince = buildUsageDashboard({
    rows: [
      { day: "2026-12-09", bot: "scout", source: "you", model: "claude-opus-5-5", input: 100_000, cached: 300_000, cacheWrite: 50_000, output: 50_000, turns: 3 },
      { day: "2026-12-10", bot: "chief", source: "routine", model: "claude-sonnet-4-5", input: 80_000, cached: 100_000, cacheWrite: 0, output: 20_000, turns: 2 },
    ],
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
    ledgerSince: "2026-12-09T06:00:00Z",
    timeZone: "UTC",
    now: NOW,
  });

  await renderCard({ data: withLedgerSince, defaultLab: "anthropic" });

  // Bot usage carries no quota warning any more; cache % & in/out detail + Counting since note remain.
  assert.equal(host.querySelector('[data-usage-dashboard="ready"] [data-usage-warning="true"]'), null);
  assert.doesNotMatch(host.querySelector('[data-usage-dashboard="ready"]')?.textContent ?? "", /Almost used|weekly limit/);
  assert.match(host.querySelector('[data-usage-token-detail="true"]')?.textContent ?? "", /630k in · 70\.0k out · 57% from cache/);
  assert.match(host.querySelector('[data-usage-ledger-since="true"]')?.textContent ?? "", /Counting since Dec 9/);

  // Switch to By model and verify model slices + in/out legend detail
  await chooseGroup("model");
  assert.equal(groupSelector().value, "model");
  const modelIds = [...host.querySelectorAll<HTMLElement>("[data-usage-legend-item]")].map((el) => el.dataset.usageLegendItem);
  assert.deepEqual(modelIds, ["claude-opus-5-5", "claude-sonnet-4-5"]);
  const legendText = host.querySelector('[data-usage-legend="true"]')?.textContent ?? "";
  assert.match(legendText, /450k in · 50\.0k out/);
  assert.match(legendText, /180k in · 20\.0k out/);

  // Day tooltip includes in/out breakdown
  await click(host.querySelector('[data-usage-day="2026-12-09"]'));
  const tooltipText = host.querySelector('[data-usage-tooltip="true"]')?.textContent ?? "";
  assert.match(tooltipText, /450k in · 50\.0k out/);
});

test("unified UsagePanel renders one coherent dashboard, one range control, grouped limits with credits/links/warnings, and account comparison without duplicate fetches", async () => {
  resetT3Features();
  clearUsageDashboardCache();

  const requests: Array<{ lab: string; days: number; refresh?: boolean }> = [];
  let weeklyPct = 86;
  let resetCredits = 2;

  const makePayload = (days: number) =>
    buildUsageDashboard({
      rows: [
        { day: "2026-12-08", bot: "scout", source: "you", model: "claude-opus-5-5", input: 100_000, cached: 300_000, cacheWrite: 0, output: 40_000, turns: 4 },
        { day: "2026-12-10", bot: "chief", source: "routine", model: "gpt-6.1-sol", input: 120_000, cached: 0, cacheWrite: 0, output: 30_000, turns: 2 },
        { day: "2026-11-24", bot: "scout", source: "you", model: "claude-opus-5-5", input: 400_000, cached: 100_000, cacheWrite: 0, output: 50_000, turns: 5 },
      ],
      providerUsageLimits: {
        providers: [
          {
            instanceId: "claude-main",
            driver: "claudeAgent",
            displayName: "Claude",
            enabled: true,
            usageLimits: {
              checkedAt: "2026-12-11T11:50:00Z",
              windows: [
                { id: "5h", label: "Session", usedPercent: 34, resetsAt: "2026-12-11T14:00:00Z" },
                { id: "weekly", label: "Weekly", usedPercent: weeklyPct, resetsAt: "2026-12-15T00:00:00Z" },
              ],
              resetCredits: { availableCount: resetCredits },
              externalUsage: { url: "https://claude.ai/settings/usage" },
            },
          },
          {
            instanceId: "codex-main",
            driver: "codex",
            displayName: "Codex",
            enabled: true,
            usageLimits: {
              windows: [{ id: "weekly", label: "Weekly", usedPercent: 24, resetsAt: "2026-12-16T00:00:00Z" }],
            },
          },
          {
            instanceId: "local-ollama",
            driver: "opencode",
            displayName: "Local Ollama",
            enabled: true,
            usageLimits: { unavailable: { reason: "unsupported" }, windows: [] },
          },
        ],
      },
      accounts: [
        { account: "Claude", input: 200_000, cached: 800_000, cacheWrite: 0, output: 100_000, costUsd: 4.2, unpricedRecords: 2 },
        { account: "Codex", input: 120_000, cached: 0, cacheWrite: 0, output: 30_000, costUsd: 0.5, unpricedRecords: 0 },
      ],
      accountsAvailable: true,
      days,
      timeZone: "UTC",
      now: NOW,
    });

  const fetchDashboard = async (params: { lab: string; days: number; refresh?: boolean }) => {
    requests.push(params);
    return makePayload(params.days);
  };

  const resetCalls: string[] = [];
  const onResetCredit = async (instanceId: string) => {
    resetCalls.push(instanceId);
    weeklyPct = 0;
    resetCredits = 1;
    return { consumed: true, message: "Limit reset." };
  };

  await act(async () => {
    root.render(h(UsagePanel, { fetchDashboard, onResetCredit, now: () => NOW }));
    await Promise.resolve();
  });

  // Only ONE dashboard fetch on mount, ONE SVG chart, ONE Period control, and NO duplicate inline limitBars strip!
  assert.equal(requests.length, 1);
  assert.equal(requests[0].days, 7);
  assert.equal(host.querySelectorAll('[data-usage-chart="true"]').length, 1, "only one usage chart renders");
  assert.equal(host.querySelectorAll('[aria-label="Period"]').length, 1, "only one range control renders");
  assert.equal(host.querySelector('[data-usage-limit-bars="true"]'), null, "inline limit strip hidden inside UsagePanel to avoid duplicate bars");
  assert.equal(host.querySelectorAll('[data-provider-limits="full"]').length, 1, "one unified grouped limits section renders");
  assert.equal(host.querySelector('[data-provider-limits="compact"]'), null, "no duplicate compact ProviderUsageLimits inside UsagePanel");

  // Provider limits render FIRST (above Bot usage), grouped by real provider -> account -> windows.
  const panelText = host.textContent ?? "";
  assert.ok(panelText.indexOf("Provider limits") >= 0 && panelText.indexOf("Provider limits") < panelText.indexOf("Bot usage"), "Provider limits precede Bot usage");
  assert.match(panelText, /Remaining limits reported by each provider account/);
  assert.match(panelText, /Tokens and estimated cost used by your bots, grouped by model family/);
  assert.ok(host.querySelector('[data-provider-group="claudeAgent"]'), "Claude account grouped under its real driver");
  assert.ok(host.querySelector('[data-provider-group="codex"]'));
  assert.ok(host.querySelector('[data-provider-group="opencode"]'));
  // Weekly window is 86% used = 14% left (Low) and sorts before the healthier Session window.
  const weeklyRow = host.querySelector('[data-limit-row="claude-main:weekly"]');
  assert.match(weeklyRow?.textContent ?? "", /14% left/);
  assert.equal(weeklyRow?.querySelector('[data-usage-warning="true"]')?.textContent, "Low");
  const weeklyMeter = weeklyRow?.querySelector('[role="meter"]');
  assert.equal(weeklyMeter?.getAttribute("data-usage-warning"), "true");
  assert.equal(weeklyMeter?.getAttribute("aria-valuenow"), "14");
  assert.equal(weeklyMeter?.getAttribute("aria-valuetext"), "14% left, Low");
  const sessionRow = host.querySelector('[data-limit-row="claude-main:5h"]');
  assert.match(sessionRow?.textContent ?? "", /66% left/);
  assert.equal(sessionRow?.querySelector('[role="meter"]')?.getAttribute("data-usage-warning"), "false");

  const manageLink = host.querySelector<HTMLAnchorElement>('a[href="https://claude.ai/settings/usage"]');
  assert.ok(manageLink, "external Manage usage link preserved");
  assert.match(host.querySelector('[data-provider-note="local-ollama"]')?.textContent ?? "", /doesn't report usage limits/);
  assert.equal(host.querySelectorAll('[data-reset-credit="claude-main"]').length, 1, "reset credit button shown once per provider");

  // Account comparison renders directly from dashboard payload without extra fetches
  const accounts = host.querySelector<HTMLDetailsElement>("details:has([data-usage-accounts])")!;
  assert.equal(accounts.open, false);
  await click(accounts.querySelector("summary"));
  assert.equal(accounts.open, true);
  const accountsText = host.querySelector('[data-usage-accounts="ready"]')?.textContent ?? "";
  assert.match(accountsText, /Claude/);
  assert.match(accountsText, /≈ \$4\.20/);
  assert.match(accountsText, /Bots used/);
  assert.match(accountsText, /2 records have no price/);

  // Switching lab tabs & By model grouping performs ZERO extra fetches
  await click(host.querySelector('[data-lab-tab="anthropic"]'));
  await chooseGroup("model");
  assert.equal(requests.length, 1);

  // Clicking "Use a reset credit" triggers reset action and ONE refresh fetch
  await click(host.querySelector('[data-reset-credit="claude-main"]'));
  assert.deepEqual(resetCalls, ["claude-main"]);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].refresh, true);
  assert.match(host.textContent ?? "", /Limit reset\./);
  assert.match(host.querySelector('[data-reset-credit="claude-main"]')?.textContent ?? "", /1 left/);

  // Switching range from 7 days -> 30 days fetches days=30 once and updates hero to token mode
  await click(host.querySelector('[data-usage-range="30"]'));
  assert.equal(requests.length, 3);
  assert.equal(requests[2].days, 30);
  assert.equal(host.querySelector('[data-usage-dashboard="ready"]')?.getAttribute("data-usage-mode"), "tokens");

  // Unavailable account totals degrade cleanly with status message
  const unavailablePayload = buildUsageDashboard({ rows: [], accounts: null, accountsAvailable: false, timeZone: "UTC", now: NOW });
  await act(async () => {
    root.render(h(UsagePanel, { fetchDashboard: async () => unavailablePayload, now: () => NOW }));
    await Promise.resolve();
  });
  assert.match(
    host.querySelector('[data-usage-accounts="unavailable"]')?.textContent ?? "",
    /Totals for all use aren't available on this connection\./,
  );
});

test("compact ProviderUsageLimits (Models settings view) uses consistent 80% warning, single reset button per provider, external link, and graceful unsupported credit fallback", async () => {
  resetT3Features();
  assert.equal(formatCountdown(90 * 60_000), "1h 30m");

  let loadCalls = 0;
  const providers = [
    {
      id: "claude-main",
      name: "Claude",
      driver: "claudeAgent",
      lab: "anthropic" as const,
      windows: [
        { id: "5h", label: "Session", kind: "session" as const, usedPercent: 25, resetsAt: "2026-12-11T14:00:00Z", startsAt: null, windowDays: null },
        { id: "weekly", label: "Weekly", kind: "weekly" as const, usedPercent: 82, resetsAt: "2026-12-15T00:00:00Z", startsAt: null, windowDays: 7 },
      ],
      checkedAt: "2026-12-11T11:55:00Z",
      unavailable: false,
      resetCredits: 2,
      externalUrl: "https://claude.ai/settings/usage",
    },
  ];

  // 1. Standalone compact mode with custom loader & unsupported reset credit (older T3 501)
  await act(async () => {
    root.render(
      h(ProviderUsageLimits, {
        refreshMs: 0,
        now: () => NOW,
        loadProviders: async () => {
          loadCalls++;
          return { supported: true, providers };
        },
        onResetCredit: async () => ({
          consumed: false,
          unsupported: true,
          message: "This T3 Code doesn't have Use a limit reset credit yet.",
        }),
      }),
    );
    await Promise.resolve();
  });

  assert.equal(loadCalls, 1);
  const compact = host.querySelector('[data-provider-limits="compact"]');
  assert.ok(compact, "compact mode renders");

  // Weekly is 82% used = 18% left, which reads Low with a warn meter; Session stays healthy.
  const weeklyWin = host.querySelector('[data-limit-window="claude-main:weekly"]');
  assert.match(weeklyWin?.textContent ?? "", /18% left/);
  assert.match(weeklyWin?.querySelector('[data-usage-warning="true"]')?.textContent ?? "", /\bLow\b/);
  const weeklyMeter = weeklyWin?.querySelector('[role="meter"]');
  assert.equal(weeklyMeter?.getAttribute("data-usage-warning"), "true");
  assert.equal(weeklyMeter?.getAttribute("aria-valuenow"), "18");
  assert.equal(weeklyMeter?.getAttribute("aria-valuetext"), "18% left, Low");
  const sessionWin = host.querySelector('[data-limit-window="claude-main:5h"]');
  assert.match(sessionWin?.textContent ?? "", /75% left/);
  assert.equal(sessionWin?.querySelector('[role="meter"]')?.getAttribute("data-usage-warning"), "false");
  assert.equal(sessionWin?.querySelector('[role="meter"]')?.getAttribute("aria-valuetext"), "75% left");

  // Single reset credit button per provider (not duplicated per window) + Manage usage link
  assert.equal(host.querySelectorAll('[data-reset-credit="claude-main"]').length, 1);
  assert.ok(host.querySelector('a[href="https://claude.ai/settings/usage"]'));

  // Clicking reset credit on older T3 degrades gracefully to read-only credit note without crashing or refetching
  await click(host.querySelector('[data-reset-credit="claude-main"]'));
  assert.equal(loadCalls, 1, "unsupported reset credit does not loop refreshes");
  assert.equal(host.querySelector('[data-reset-credit="claude-main"]'), null, "button replaced by static note when unsupported");
  assert.match(host.textContent ?? "", /2 reset credits available/);

  // 2. Empty/unavailable providers render nothing (preserving `empty:hidden` in Settings → Models)
  await act(async () => {
    root.render(h(ProviderUsageLimits, { providers: [], compact: true }));
    await Promise.resolve();
  });
  assert.equal(host.innerHTML, "", "compact view renders null when no active windows exist");
});

test("hub account rows show reset credits as a plain count and never a reset button", async () => {
  resetT3Features();
  const hub = {
    id: "hub-0123456789abcdef",
    name: "CLIProxyAPI · Codex · plus",
    driver: "codex",
    lab: "openai" as const,
    windows: [
      { id: "weekly", label: "Weekly", kind: "weekly" as const, usedPercent: 42, resetsAt: new Date(NOW + 3 * 86_400_000).toISOString(), startsAt: null, windowDays: 7 },
    ],
    checkedAt: "2026-12-11T11:55:00Z",
    unavailable: false,
    resetCredits: 2,
    resetCreditReadOnly: true,
    externalUrl: null,
  };

  await act(async () => {
    root.render(h(ProviderUsageLimits, { providers: [hub], compact: true, now: () => NOW }));
    await Promise.resolve();
  });
  const window = host.querySelector('[data-limit-window="hub-0123456789abcdef:weekly"]');
  assert.match(window?.querySelector('[role="meter"]')?.getAttribute("aria-label") ?? "", /CLIProxyAPI · Codex · plus/);
  assert.equal(host.querySelector("[data-reset-credit]"), null, "no button T3 could not spend for a hub account");
  assert.match(host.textContent ?? "", /2 reset credits available/, "the count stays visible");

  // Settings → Usage lists the same row in its notes with the count, still no button.
  await act(async () => {
    root.render(h(ProviderUsageLimits, { providers: [hub], compact: false, now: () => NOW }));
    await Promise.resolve();
  });
  const note = host.querySelector('[data-provider-note="hub-0123456789abcdef"]');
  assert.match(note?.textContent ?? "", /2 reset credits available/);
  assert.equal(host.querySelector("[data-reset-credit]"), null);
});

// Two similarly named accounts with long window labels, one rounding up to 100 without being used up, one exhausted.
const quotaProviders = () => [
  {
    id: "claude-work",
    name: "Claude Max · trabajo",
    driver: "claudeAgent",
    lab: "anthropic" as const,
    windows: [
      { id: "5h", label: "Claude and GPT models · 5-hour", kind: "session" as const, usedPercent: 99.6, resetsAt: new Date(NOW + 130 * 60_000).toISOString(), startsAt: null, windowDays: null },
      { id: "weekly", label: "Gemini Models · Weekly", kind: "weekly" as const, usedPercent: 100, resetsAt: new Date(NOW + 2 * 86_400_000 + 4 * 3_600_000).toISOString(), startsAt: null, windowDays: 7 },
    ],
    checkedAt: null,
    unavailable: false,
    resetCredits: 1,
    externalUrl: "https://claude.ai/settings/usage",
  },
  {
    id: "claude-work-2",
    name: "Claude Max · trabajo 2",
    driver: "claudeAgent",
    lab: "anthropic" as const,
    windows: [
      { id: "weekly", label: "Gemini Models · Weekly", kind: "weekly" as const, usedPercent: 40, resetsAt: new Date(NOW + 5 * 86_400_000).toISOString(), startsAt: null, windowDays: 7 },
    ],
    checkedAt: null,
    unavailable: false,
    resetCredits: null,
    externalUrl: null,
  },
];

async function renderSpanish(props: Record<string, unknown>) {
  await act(async () => {
    root.render(
      h(
        I18nProvider,
        { initialLocale: "es", persist: false, syncDocument: false, loaders: { es: async () => esCatalog } },
        h(ProviderUsageLimits, { now: () => NOW, ...props }),
      ),
    );
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}

test("Models quota rows keep each account, long window, percentage and reset legible and translated in Spanish", async () => {
  resetT3Features();
  await renderSpanish({ providers: quotaProviders(), compact: true });

  const section = host.querySelector('[data-provider-limits="compact"]');
  assert.equal(section?.getAttribute("aria-label"), "Límites de uso");

  const row = (key: string) => host.querySelector<HTMLElement>(`[data-limit-window="${key}"]`)!;
  const near = row("claude-work:5h");
  const exhausted = row("claude-work:weekly");
  const other = row("claude-work-2:weekly");

  // Account identity: the full name and window label stay in the row, untruncated, and the two accounts differ.
  for (const [el, name, label] of [
    [near, "Claude Max · trabajo", "Claude and GPT models · 5-hour"],
    [exhausted, "Claude Max · trabajo", "Gemini Models · Weekly"],
    [other, "Claude Max · trabajo 2", "Gemini Models · Weekly"],
  ] as const) {
    assert.equal(el.querySelector(".usage-line-name")?.textContent, name);
    assert.equal(el.querySelector(".usage-line-window")?.textContent, `· ${label}`);
    assert.equal(el.querySelector(".usage-line-who")?.getAttribute("title"), `${name} · ${label}`);
    assert.equal(el.querySelector('[role="meter"]')?.getAttribute("aria-label"), `${name} ${label}`);
    // Nothing in the account text is forced to keep its width or cut off (only the 14px icon keeps its size).
    for (const part of el.querySelectorAll(".usage-line-who, .usage-line-label, .usage-line-label *")) {
      assert.doesNotMatch(part.getAttribute("class") ?? "", /\b(truncate|shrink-0|whitespace-nowrap)\b/);
    }
    // The usage details are a sibling of the account, so they can wrap onto their own line above the meter.
    const head = el.querySelector(".usage-line-head")!;
    assert.deepEqual([...head.children].map((c) => c.className), ["usage-line-who", "usage-line-stats"]);
  }
  assert.notEqual(
    near.querySelector(".usage-line-who")?.getAttribute("data-usage-account"),
    other.querySelector(".usage-line-who")?.getAttribute("data-usage-account"),
  );

  // 99.6% used is not used up: it reads <1% left (Bajo), never 0% left.
  const nearStats = near.querySelector('[data-usage-summary="true"]')!;
  assert.equal(nearStats.getAttribute("data-usage-level"), "low");
  assert.equal(nearStats.children[0].textContent, "<1% restante");
  assert.equal(near.querySelector('[data-usage-warning="true"]')?.textContent, "Bajo");
  assert.match(near.querySelector('[data-usage-reset="true"]')?.textContent ?? "", /^Se reinicia en 2\s?h 10\s?min$/);
  assert.equal(near.querySelector('[role="meter"]')?.getAttribute("aria-valuenow"), "1");
  assert.equal(near.querySelector('[role="meter"]')?.getAttribute("aria-valuetext"), "<1% restante, Bajo");
  assert.equal(near.querySelector('[role="meter"]')?.getAttribute("data-usage-level"), "low");

  // 100% used is used up: 0% restante with the limit reached, in Spanish.
  const exhaustedStats = exhausted.querySelector('[data-usage-summary="true"]')!;
  assert.equal(exhaustedStats.getAttribute("data-usage-level"), "exhausted");
  assert.equal(exhaustedStats.children[0].textContent, "0% restante");
  assert.equal(exhausted.querySelector('[data-usage-warning="true"]')?.textContent, "Límite alcanzado");
  assert.match(exhausted.querySelector('[data-usage-reset="true"]')?.textContent ?? "", /^Se reinicia en 2\s?d 4\s?h$/);
  assert.equal(exhausted.querySelector('[role="meter"]')?.getAttribute("data-usage-warning"), "true");
  assert.equal(exhausted.querySelector('[role="meter"]')?.getAttribute("aria-valuetext"), "0% restante, Límite alcanzado");

  // A normal row has no warning: 40% used = 60% left.
  assert.equal(other.querySelector('[data-usage-warning="true"]'), null);
  assert.equal(other.querySelector('[data-usage-summary="true"]')?.children[0].textContent, "60% restante");

  // App labels are translated; only provider-supplied names stay as given.
  assert.match(host.textContent ?? "", /Usar un crédito de reinicio \(queda 1\)/);
  assert.match(host.textContent ?? "", /Administrar uso ↗/);
  assert.doesNotMatch(host.textContent ?? "", /\bused\b|Almost|Resets? in|resets in|Manage usage|reset credit|Limit reached|\bleft\b/);
});

test("compact quota styles let the account wrap and the usage details drop to their own line instead of overlapping", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../src/styles/layout.css", import.meta.url), "utf8");
  const rule = (selector: string) => {
    const match = css.match(new RegExp(`^${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`, "m"));
    assert.ok(match, `${selector} is styled`);
    return match[1];
  };
  assert.match(rule(".usage-line-head"), /flex-wrap: wrap/);
  assert.match(rule(".usage-line-who"), /min-width: 0/);
  assert.doesNotMatch(rule(".usage-line-who"), /nowrap|flex-shrink: 0|overflow: hidden/);
  assert.match(rule(".usage-line-label"), /overflow-wrap: anywhere/);
  assert.match(rule(".usage-line-stats"), /flex-wrap: wrap/);
  assert.match(rule(".usage-line-stats"), /max-width: 100%/);
});

test("Settings → Usage grouped limits name the real provider and keep <1% left (Bajo) apart from 0% left (limit reached)", async () => {
  resetT3Features();
  await renderSpanish({ providers: quotaProviders(), compact: false });

  // One Claude group with both accounts; no fabricated Session/Weekly cards any more.
  const group = host.querySelector('[data-provider-group="claudeAgent"]')!;
  assert.ok(group, "accounts grouped by real driver claudeAgent");
  assert.match(group.querySelector("h3")?.textContent ?? "", /^Claude/);
  assert.equal(host.querySelectorAll("[data-limit-account]").length, 2);
  // Urgency order inside the account: most used first (exhausted weekly, then <1% left session).
  const rows = [...host.querySelectorAll('[data-limit-account="claude-work"] [data-limit-row]')].map((el) => el.getAttribute("data-limit-row"));
  assert.deepEqual(rows, ["claude-work:weekly", "claude-work:5h"]);

  const near = host.querySelector('[data-limit-row="claude-work:5h"]')!;
  assert.match(near.querySelector('[data-usage-summary="true"]')?.textContent ?? "", /<1% restante/);
  assert.equal(near.querySelector('[data-usage-warning="true"]')?.textContent, "Bajo");
  assert.match(near.querySelector('[data-usage-reset="true"]')?.textContent ?? "", /^Se reinicia en 2\s?h 10\s?min$/);
  assert.equal(near.querySelector('[role="meter"]')?.getAttribute("aria-valuenow"), "1");

  const exhausted = host.querySelector('[data-limit-row="claude-work:weekly"]')!;
  assert.match(exhausted.querySelector('[data-usage-summary="true"]')?.textContent ?? "", /0% restante/);
  assert.equal(exhausted.querySelector('[data-usage-warning="true"]')?.textContent, "Límite alcanzado");
  assert.equal(exhausted.querySelector('[data-usage-warning="true"]')?.getAttribute("data-usage-level"), "exhausted");
  assert.equal(exhausted.querySelector('[role="meter"]')?.getAttribute("aria-valuenow"), "0");

  const other = host.querySelector('[data-limit-row="claude-work-2:weekly"]')!;
  assert.match(host.querySelector('[data-limit-account="claude-work-2"] .usage-account-name')?.textContent ?? "", /^Claude Max · trabajo 2/);
  assert.match(other.querySelector('[data-usage-summary="true"]')?.textContent ?? "", /60% restante/);
  assert.equal(other.querySelector('[data-usage-warning="true"]'), null);
  assert.match(host.textContent ?? "", /Administrar uso ↗/);
  assert.doesNotMatch(host.textContent ?? "", /Almost used|Resets in|Manage usage|reset credit|\bleft\b|% usado/);
});

test("compact quota rows in English say <1% left · Low and 0% left · Limit reached", async () => {
  resetT3Features();
  await act(async () => {
    root.render(h(ProviderUsageLimits, { providers: quotaProviders(), compact: true, now: () => NOW }));
  });
  const stats = (key: string) => host.querySelector(`[data-limit-window="${key}"] [data-usage-summary="true"]`)!;
  assert.deepEqual([...stats("claude-work:5h").children].map((c) => c.textContent), ["<1% left", "Low", "Resets in 2h 10m"]);
  assert.deepEqual([...stats("claude-work:weekly").children].map((c) => c.textContent), ["0% left", "Limit reached", "Resets in 2d 4h"]);
  assert.deepEqual([...stats("claude-work-2:weekly").children].map((c) => c.textContent), ["60% left", "Resets in 5d 0h"]);
  const lowStatus = host.querySelector<HTMLElement>('[data-limit-window="claude-work:5h"] [data-usage-warning="true"]')!;
  assert.equal(lowStatus.style.color, "var(--usage-warn)");
  const exhaustedStatus = host.querySelector<HTMLElement>('[data-limit-window="claude-work:weekly"] [data-usage-warning="true"]')!;
  assert.equal(exhaustedStatus.style.color, "var(--danger)");
  const exhaustedFill = host.querySelector<HTMLElement>('[data-limit-window="claude-work:weekly"] [role="meter"] > div')!;
  assert.equal(exhaustedFill.style.width, "0%");
  assert.equal(exhaustedFill.style.backgroundColor, "var(--danger)");
  const layoutCss = await (await import("node:fs/promises")).readFile(fileURLToPath(new URL("../src/styles/layout.css", import.meta.url)), "utf8");
  const barRule = layoutCss.match(/\.usage-bar i\s*\{[^}]*\}/)?.[0] ?? "";
  assert.ok(barRule, ".usage-bar i rule exists");
  assert.doesNotMatch(barRule, /min-width:/, "exhausted 0% bars must not be forced to a 3px sliver");
});

test("stale windows keep their last value in neutral tone (Last reported · Awaiting refresh) in both modes", async () => {
  resetT3Features();
  const staleProviders = [
    {
      id: "claude-stale",
      name: "Claude",
      driver: "claudeAgent",
      lab: "anthropic" as const,
      windows: [
        { id: "weekly", label: "Weekly", kind: "weekly" as const, usedPercent: 100, resetsAt: "2026-12-10T00:00:00Z", startsAt: null, windowDays: 7 },
        { id: "5h", label: "Session", kind: "session" as const, usedPercent: 81, resetsAt: "2026-12-10T01:00:00Z", startsAt: null, windowDays: null },
      ],
      checkedAt: "2026-12-10T02:00:00Z",
      unavailable: false,
      resetCredits: null,
      externalUrl: null,
    },
  ];
  for (const compact of [true, false]) {
    await act(async () => {
      root.render(h(ProviderUsageLimits, { providers: staleProviders, compact, now: () => NOW }));
    });
    const weekly = host.querySelector('[data-limit-window="claude-stale:weekly"], [data-limit-row="claude-stale:weekly"]')!;
    assert.match(weekly.textContent ?? "", /Last reported: 0% left · Awaiting refresh/);
    assert.equal(weekly.querySelector('[data-usage-warning="true"]'), null, "stale is never an exhaustion alarm");
    const meter = weekly.querySelector('[role="meter"]')!;
    assert.equal(meter.getAttribute("data-usage-warning"), "false");
    assert.equal(meter.getAttribute("data-usage-stale"), "true");
    assert.equal(meter.getAttribute("aria-label"), "Claude Weekly");
    assert.equal(meter.getAttribute("aria-valuetext"), "Last reported: 0% left, Awaiting refresh");
    assert.doesNotMatch(weekly.textContent ?? "", /Limit reached|Resets soon/);
    const fill = meter.querySelector<HTMLElement>("i, div")!;
    assert.equal(fill.style.backgroundColor, "var(--fg-faint)");
  }
});

test("collapsed provider groups when 5+ accounts: first and needs-attention groups start open, toggles carry aria-expanded", async () => {
  resetT3Features();
  const mk = (id: string, driver: string, name: string, usedPercent: number, lab: "anthropic" | "openai" | "google" | "xai" | "other") => ({
    id, name, driver, lab,
    windows: [{ id: "weekly", label: "Weekly", kind: "weekly" as const, usedPercent, resetsAt: new Date(NOW + 3 * 86_400_000).toISOString(), startsAt: null, windowDays: 7 }],
    checkedAt: null, unavailable: false, resetCredits: null, externalUrl: null,
  });
  const providers = [
    mk("a1", "antigravity", "Anti One", 10, "google"),
    mk("a2", "antigravity", "Anti Two", 10, "google"),
    mk("c1", "codex", "Codex One", 95, "openai"),
    mk("c2", "codex", "Codex Two", 10, "openai"),
    mk("g1", "grok", "Grok One", 10, "xai"),
  ];
  await act(async () => {
    root.render(h(ProviderUsageLimits, { providers, compact: false, now: () => NOW }));
  });
  const toggle = (driver: string) => host.querySelector<HTMLButtonElement>(`[data-provider-group-toggle="${driver}"]`)!;
  assert.equal(toggle("antigravity").getAttribute("aria-expanded"), "true", "first group starts open");
  assert.equal(toggle("codex").getAttribute("aria-expanded"), "true", "needs-attention group (5% left) starts open");
  assert.equal(toggle("grok").getAttribute("aria-expanded"), "false", "healthy later group starts collapsed");
  assert.match(host.querySelector('[data-provider-group="codex"] h3')?.textContent ?? "", /2 accounts · Needs attention/);
  const grokContentId = toggle("grok").getAttribute("aria-controls");
  assert.ok(grokContentId, "toggle has aria-controls");
  const grokContent = host.querySelector<HTMLElement>(`#${grokContentId}`);
  assert.ok(grokContent, "aria-controls resolves to an element in the DOM while collapsed");
  assert.equal(grokContent.hidden, true, "collapsed accounts stay hidden");
  // No per-account landmark noise from the collapse controls.
  assert.equal(host.querySelectorAll('[role="region"]').length, 0);
  await click(toggle("grok"));
  assert.equal(toggle("grok").getAttribute("aria-expanded"), "true");
  assert.equal(grokContent.hidden, false);
  assert.ok(host.querySelector('[data-provider-group="grok"] [data-limit-account="g1"]'));
});

test("lowest-remaining helpers feed the Sidebar/Settings detail: 19% left live, Limits need refresh when stale", async () => {
  const { en } = await import("../../shared/i18n/en.mts");
  const { formatMessage } = await import("../../shared/i18n/format.mts");
  const tEn = (key: string, vars?: Record<string, string | number>) => formatMessage(en[key]!, vars ?? {}, "en");
  const tEs = (key: string, vars?: Record<string, string | number>) => formatMessage(esCatalog[key]!, vars ?? {}, "es");

  const liveProvider = {
    id: "claude-main", name: "Claude", driver: "claudeAgent", lab: "anthropic" as const,
    windows: [{ id: "weekly", label: "Weekly", kind: "weekly" as const, usedPercent: 81, resetsAt: new Date(NOW + 2 * 86_400_000).toISOString(), startsAt: null, windowDays: 7 }],
    checkedAt: null, unavailable: false, resetCredits: null, externalUrl: null,
  };
  const match = lowestRemaining([liveProvider], NOW)!;
  assert.equal(percentLeftText(match.description, tEn), "19% left");
  assert.equal(quotaStatusText(match.description, tEn), "Low");
  assert.equal(quotaVisibleText(match.description, tEn), "19% left · Low");
  assert.equal(percentLeftText(match.description, tEs), "19% restante");

  const staleProvider = { ...liveProvider, windows: [{ ...liveProvider.windows[0]!, usedPercent: 100, resetsAt: "2026-12-10T00:00:00Z" }] };
  const staleMatch = lowestRemaining([staleProvider], NOW)!;
  assert.equal(staleMatch.description.stale, true);
  // The badge components show the refresh notice instead of a bare percentage when stale.
  assert.equal(staleMatch.description.stale ? tEn("nav.limitsNeedRefresh") : percentLeftText(staleMatch.description, tEn), "Limits need refresh");
  assert.equal(quotaVisibleText(staleMatch.description, tEn), "Last reported: 0% left · Awaiting refresh");
  assert.equal(quotaAriaText(staleMatch.description, tEn), "Last reported: 0% left, Awaiting refresh");
  assert.equal(quotaVisibleText(staleMatch.description, tEs), "Último reporte: 0% restante · Esperando actualización");
  // Tooltip and sr-only title preserve stale context instead of presenting 0% left as current.
  assert.equal(lowestUsageDetailTitle(match, tEn, "settings.usage.lowestDetail"), "Lowest reported limit: Claude · Weekly · 19% left");
  assert.equal(
    lowestUsageDetailTitle(staleMatch, tEn, "settings.usage.lowestDetail"),
    "Lowest reported limit: Claude · Weekly · Last reported: 0% left · Awaiting refresh",
  );
  assert.equal(
    lowestUsageDetailTitle(staleMatch, tEn, "nav.usageLowestDetail", {
      percent: "nav.usagePercentLeft",
      subOne: "nav.usageSubOneLeft",
      low: "settings.usage.low",
      staleValue: "settings.usage.lastReported",
      awaiting: "settings.usage.awaitingRefresh",
    }),
    "Lowest reported limit: Claude · Weekly · Last reported: 0% left · Awaiting refresh",
  );
  assert.equal(
    lowestUsageDetailTitle(staleMatch, tEs, "settings.usage.lowestDetail"),
    "Límite mínimo reportado: Claude · Weekly · Último reporte: 0% restante · Esperando actualización",
  );
  // Sub-one-percent never collapses to 0 and never loses its Low status.
  const subOne = describeQuotaWindow({ usedPercent: 99.6, resetsAt: new Date(NOW + 3_600_000).toISOString() }, NOW)!;
  assert.equal(percentLeftText(subOne, tEn), "<1% left");
  assert.equal(quotaAriaText(subOne, tEn), "<1% left, Low");
});

test("the Bot usage chart header is tokens-only in English and Spanish, while Provider limits above it carry the quota truth", async () => {
  resetT3Features();
  const payload = buildUsageDashboard({
    rows: [
      { day: "2026-12-09", bot: "scout", source: "you", model: "claude-opus-5-5", input: 100_000, cached: 0, cacheWrite: 0, output: 20_000, turns: 3 },
      { day: "2026-12-10", bot: "chief", source: "routine", model: "gpt-6.1-sol", input: 80_000, cached: 0, cacheWrite: 0, output: 20_000, turns: 2 },
    ],
    providerUsageLimits: {
      providers: [
        { instanceId: "claude-main", driver: "claudeAgent", displayName: "Claude", enabled: true, usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 99.9, resetsAt: "2026-12-15T00:00:00Z" }] } },
        { instanceId: "codex-main", driver: "codex", displayName: "Codex", enabled: true, usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 100, resetsAt: "2026-12-16T00:00:00Z" }] } },
      ],
    },
    accounts: [{ account: "Claude Max · trabajo", input: 400_000, cached: 0, cacheWrite: 0, output: 20_000, costUsd: 1, unpricedRecords: 0 }],
    accountsAvailable: true,
    timeZone: "UTC",
    now: NOW,
  });
  const fetchDashboard = async () => payload;
  const text = (sel: string) => host.querySelector(sel)?.textContent?.trim() ?? "";
  const render = async (locale: "en" | "es") => {
    const panel = h(UsagePanel, { fetchDashboard, now: () => NOW });
    await act(async () => {
      root.render(locale === "en" ? panel : h(I18nProvider, { initialLocale: "es", persist: false, syncDocument: false, loaders: { es: async () => esCatalog } }, panel));
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
  };

  const expectations = {
    en: { sub1: "<1% left", sub2: "0% left", range: "7 days", accounts: /\(Dec 5 – Dec 11\)/ },
    es: { sub1: "<1% restante", sub2: "0% restante", range: "7 días", accounts: /\(5 dic – 11 dic\)/ },
  } as const;
  for (const locale of ["en", "es"] as const) {
    const want = expectations[locale];
    await render(locale);

    // Provider limits above Bot usage carry the real quota state in % left.
    const claudeRow = host.querySelector('[data-limit-row="claude-main:weekly"]')!;
    assert.match(claudeRow.textContent ?? "", new RegExp(want.sub1.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    const codexRow = host.querySelector('[data-limit-row="codex-main:weekly"]')!;
    assert.match(codexRow.textContent ?? "", new RegExp(want.sub2.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    // Tabs never show a quota percentage; hero is tokens on the rolling window.
    assert.equal(host.querySelector('[data-lab-tab="anthropic"] .tabular-nums'), null);
    assert.equal(host.querySelector('[data-lab-tab="openai"] .tabular-nums'), null);
    assert.equal(host.querySelector('[data-usage-reset-pill="true"]'), null);

    await click(host.querySelector('[data-lab-tab="anthropic"]'));
    assert.equal(text('[data-usage-hero="true"]'), "120k tokens");
    assert.match(text('[data-usage-subtitle="true"]'), locale === "en" ? /Dec 5 – Dec 11/ : /5 dic – 11 dic/);
    assert.doesNotMatch(text('[data-usage-subtitle="true"]'), /weekly limit|límite semanal/);
    assert.equal(text('[data-usage-range="7"]'), want.range);
    // Switching the Bot usage tab must NOT filter Provider limits (independent axes).
    assert.ok(host.querySelector('[data-limit-row="codex-main:weekly"]'), "codex limit still visible on the Claude tab");

    await click(host.querySelector('[data-lab-tab="openai"]'));
    assert.equal(text('[data-usage-hero="true"]'), "100k tokens");

    assert.match(text('[data-usage-accounts="ready"]'), want.accounts);
    assert.ok(text('[data-usage-accounts="ready"]').includes("Claude Max · trabajo"), "account names stay as provided");
    if (locale === "es") {
      assert.equal(host.querySelector("section[data-usage-dashboard]")?.getAttribute("aria-label"), "Panel de uso");
      assert.doesNotMatch(host.querySelector("section[data-usage-dashboard]")?.textContent ?? "", /Almost used|of your weekly|Resets|\bdays\b|\bDec\b/);
    }
  }
});

test("Share card opens a zero-PII PNG preview with Copy image and Download PNG, even on the By Bot view", async () => {
  // happy-dom has no 2D canvas: record what the card draws and hand back a PNG blob.
  const drawn: string[] = [];
  const Canvas = window.HTMLCanvasElement.prototype as any;
  const previous = { getContext: Canvas.getContext, toBlob: Canvas.toBlob };
  const ctx = new Proxy({} as Record<string, unknown>, {
    get(target, key) {
      if (key in target) return target[key as string];
      if (key === "fillText") return (value: string) => { drawn.push(value); };
      if (key === "measureText") return (value: string) => ({ width: value.length * 10 });
      if (key === "createRadialGradient" || key === "createLinearGradient") return () => ({ addColorStop() {} });
      return () => {};
    },
    set(target, key, value) { target[key as string] = value; return true; },
  });
  Canvas.getContext = () => ctx;
  Canvas.toBlob = (cb: (blob: Blob) => void, type: string) => cb(new Blob(["png"], { type }));
  const written: Array<Record<string, unknown>> = [];
  const nav = window.navigator as any;
  const previousClipboard = Object.getOwnPropertyDescriptor(nav, "clipboard");
  Object.defineProperty(nav, "clipboard", { configurable: true, value: { write: async (items: any[]) => { written.push(items[0].items); } } });
  (globalThis as any).ClipboardItem = class { items: unknown; constructor(items: unknown) { this.items = items; } };
  const downloads: string[] = [];
  const originalClick = window.HTMLAnchorElement.prototype.click;
  window.HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) { downloads.push(this.download); };
  // The dialog's focus trap reads computed styles.
  (globalThis as any).getComputedStyle = window.getComputedStyle.bind(window);
  try {
    await renderCard({ data: multiLabDashboard });
    await chooseGroup("bot");
    const button = host.querySelector<HTMLButtonElement>('[data-usage-share-button="true"]');
    assert.ok(button, "Share card button shows when there is lab usage");
    assert.match(button.textContent ?? "", /Share card/);
    await click(button);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    const dialog = document.querySelector('[data-usage-share-dialog="true"]');
    assert.ok(dialog, "preview dialog opens");
    assert.ok(document.querySelector('[data-usage-share-preview="true"]')?.getAttribute("src"), "PNG preview renders");
    assert.match(document.querySelector('[data-usage-share-privacy="true"]')?.textContent ?? "", /never bot names, prompts, or spend/);

    const card = drawn.join("\n");
    for (const secret of ["Scout", "Chief", "Scribe", "Codex Reviewer", "claude-opus", "gpt-6.1", "$"]) {
      assert.equal(card.includes(secret), false, `card never draws ${secret}`);
    }
    for (const expected of ["Anthropic", "OpenAI", "1.4M", "27", "threebot.dev/stats"]) assert.ok(card.includes(expected), `card draws ${expected}`);

    await click(document.querySelector('[data-usage-share-copy="true"]'));
    assert.equal((written[0]?.["image/png"] as Blob | undefined)?.type, "image/png");
    assert.match(document.querySelector('[data-usage-share-notice]')?.textContent ?? "", /Copied/);

    await click(document.querySelector('[data-usage-share-download="true"]'));
    assert.deepEqual(downloads, ["threebot-usage-7d.png"]);

    // A browser without clipboard images gets a clear fallback message instead of a silent failure.
    delete (globalThis as any).ClipboardItem;
    await click(document.querySelector('[data-usage-share-copy="true"]'));
    assert.match(document.querySelector('[data-usage-share-notice]')?.textContent ?? "", /can't copy images/);
  } finally {
    Canvas.getContext = previous.getContext;
    Canvas.toBlob = previous.toBlob;
    window.HTMLAnchorElement.prototype.click = originalClick;
    if (previousClipboard) Object.defineProperty(nav, "clipboard", previousClipboard); else delete nav.clipboard;
    delete (globalThis as any).ClipboardItem;
    delete (globalThis as any).getComputedStyle;
  }
});

test("Share card is hidden when there is no lab usage", async () => {
  const empty = buildUsageDashboard({ rows: [], timeZone: "UTC", now: NOW });
  await renderCard({ data: empty });
  assert.ok(host.querySelector('[data-usage-dashboard="ready"]'));
  assert.equal(host.querySelector('[data-usage-share-button="true"]'), null);
});
