// Server-side Usage Dashboard aggregator & T3 provider-limit combiner.
// Combines T3 Code's `providerUsageLimits` (from `server.getProviderUsageLimits` and/or
// `server.getConfig().providers`) with Threebot's local per-day/per-bot/source/model usage ledger
// (`server/bot-usage.mts`) and optional account cost totals (`server.getUsageSummary`) into ONE
// normalized dashboard contract shared with the web app (`shared/usage.mts`).
import { colorHex, isCustomColor, isNamedColor, NAMED_COLORS } from "../shared/avatar-color.mts";
import {
  classifyAccountLab,
  classifyModelLab,
  classifyProviderLab,
  computeCachePercent,
  inferDriverForLab,
  isUsageWarning,
  mergeProviderUsageWithConfig,
  parseLabFilter,
  parseProviderUsageLimits,
  SOURCE_META,
  totalUsageTokens,
  USAGE_LAB_ORDER,
  USAGE_LABS,
  USAGE_WARN_PERCENT,
  type ParsedProviderLimit,
  type ProviderLimitWindow,
  type ProviderWindowKind,
  type UsageAccount,
  type UsageAccountsSummary,
  type UsageBotMeta,
  type UsageDashboardResponse,
  type UsageDashboardView,
  type UsageGroupBy,
  type UsageGroupView,
  type UsageLabFilter,
  type UsageLabId,
  type UsageLabMeta,
  type UsageLabTab,
  type UsageLimitBar,
  type UsageProviderLimit,
  type UsageRow,
  type UsageSlice,
  type UsageSource,
} from "../shared/usage.mts";
import { usageDays, type AccountUsage } from "./bot-usage.mts";

export {
  classifyAccountLab,
  classifyModelLab,
  classifyProviderLab,
  computeCachePercent,
  isUsageWarning,
  mergeProviderUsageWithConfig,
  parseLabFilter,
  parseProviderUsageLimits,
  SOURCE_META,
  USAGE_LAB_ORDER,
  USAGE_LABS,
  USAGE_WARN_PERCENT,
  type ParsedProviderLimit,
  type ProviderLimitWindow,
  type ProviderWindowKind,
  type UsageAccount,
  type UsageAccountsSummary,
  type UsageBotMeta,
  type UsageDashboardResponse,
  type UsageDashboardView,
  type UsageGroupBy,
  type UsageGroupView,
  type UsageLabFilter,
  type UsageLabId,
  type UsageLabMeta,
  type UsageLabTab,
  type UsageLimitBar,
  type UsageProviderLimit,
  type UsageSlice,
};

const SOURCE_ORDER: readonly UsageSource[] = ["you", "routine", "bot"];

const SERIES_FALLBACK_COLORS: readonly string[] = [
  "#0a84ff",
  "#ff9f0a",
  "#30d158",
  "#bf5af2",
  "#ff375f",
  "#64d2ff",
  "#ffd60a",
  "#ff6961",
];

const MAX_BOT_SLICES = 8;
const MAX_MODEL_SLICES = 6;

export type BuildUsageDashboardInput = {
  rows: readonly UsageRow[];
  providerUsageLimits?: unknown;
  /** Optional `server.getConfig()` payload to enrich flat `providerUsageLimits` with driver/externalUrl/checkedAt/unavailable. */
  providerConfig?: unknown;
  accounts?: readonly AccountUsage[] | null;
  /** Explicit availability flag for T3 `server.getUsageSummary` (`accounts`). Defaults to `accounts != null`. */
  accountsAvailable?: boolean;
  bots?: readonly UsageBotMeta[] | Readonly<Record<string, UsageBotMeta>> | null;
  lab?: UsageLabFilter;
  days?: number;
  timeZone?: string;
  ledgerSince?: string | null;
  now?: number;
  includeAllLabViews?: boolean;
};

const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

const nonNegNumber = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

/**
 * Bot usage is strictly tokens/cost over a rolling window (7/30 days). Provider quota resets
 * never anchor it and no limit percentage is scaled onto it: live quotas ship separately in
 * `providers`/`limitBars` for the Provider limits section. The `limit*` fields stay in the
 * payload as `false`/`null` so PWA bundles cached from before this change keep rendering.
 */
function resolveDateWindow({
  requestedDays,
  timeZone,
  now,
}: {
  requestedDays: number;
  timeZone: string | undefined;
  now: number;
}): { since: string; until: string; days: string[]; windowMode: "rolling"; resetsAt: string | null } {
  const rolling = usageDays(requestedDays, timeZone, now);
  return { ...rolling, windowMode: "rolling", resetsAt: null };
}

function normalizeBotMap(bots: BuildUsageDashboardInput["bots"]): Map<string, UsageBotMeta> {
  const map = new Map<string, UsageBotMeta>();
  if (!bots) return map;
  const items = Array.isArray(bots) ? bots : Object.values(bots);
  for (const bot of items) {
    if (!bot || typeof bot.slug !== "string" || !bot.slug.trim()) continue;
    map.set(bot.slug, bot);
  }
  return map;
}

function pickUniqueColor(preferred: string | null, taken: Set<string>, fallbackIndex: number): string {
  if (preferred && !taken.has(preferred.toLowerCase())) {
    taken.add(preferred.toLowerCase());
    return preferred;
  }
  for (let i = 0; i < SERIES_FALLBACK_COLORS.length; i++) {
    const color = SERIES_FALLBACK_COLORS[(fallbackIndex + i) % SERIES_FALLBACK_COLORS.length]!;
    if (!taken.has(color.toLowerCase())) {
      taken.add(color.toLowerCase());
      return color;
    }
  }
  return preferred ?? SERIES_FALLBACK_COLORS[fallbackIndex % SERIES_FALLBACK_COLORS.length]!;
}

function resolveBotAccentHex(bot: UsageBotMeta | undefined, taken: Set<string>, fallbackIndex: number): string {
  let candidate: string | null = null;
  if (bot?.color && (isNamedColor(bot.color) || isCustomColor(bot.color))) {
    // Keep neutral white/black legible on both light and dark themes.
    if (bot.color === "black" || bot.color === "white") {
      candidate = "#71717a";
    } else {
      candidate = colorHex(bot.color);
    }
  } else if (bot?.shape === "t3") {
    candidate = NAMED_COLORS.purple ?? "#A97EFE";
  }
  return pickUniqueColor(candidate, taken, fallbackIndex);
}

function buildLabCostRates(accounts: readonly AccountUsage[] | null | undefined): {
  rateByLab: Map<UsageLabId, number>;
  accountCostByLab: Map<UsageLabId, number>;
} {
  const tokensByLab = new Map<UsageLabId, number>();
  const costByLab = new Map<UsageLabId, number>();
  for (const acct of accounts ?? []) {
    if (!acct) continue;
    const lab = classifyAccountLab(acct.account);
    const tokens = totalUsageTokens(acct);
    const cost = nonNegNumber(acct.costUsd);
    tokensByLab.set(lab, (tokensByLab.get(lab) ?? 0) + tokens);
    costByLab.set(lab, (costByLab.get(lab) ?? 0) + cost);
  }
  const rateByLab = new Map<UsageLabId, number>();
  for (const [lab, cost] of costByLab) {
    const tokens = tokensByLab.get(lab) ?? 0;
    if (tokens > 0 && cost > 0) rateByLab.set(lab, cost / tokens);
  }
  return { rateByLab, accountCostByLab: costByLab };
}

type EnrichedRow = {
  day: string;
  dayIndex: number;
  bot: string;
  source: UsageSource;
  model: string;
  lab: UsageLabId;
  tokens: number;
  inputTokens: number;
  uncachedInputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  turns: number;
  costUsd: number;
  limitPct: number;
};

type SliceAccumulator = {
  id: string;
  label: string;
  color: string;
  tokens: number;
  inputTokens: number;
  uncachedInputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  turns: number;
  costUsd: number;
  limitPct: number;
  dailyTokens: number[];
  dailyInputTokens: number[];
  dailyOutputTokens: number[];
  dailyCachedTokens: number[];
  dailyLimitPct: number[];
};

function foldTailSlices(
  top: SliceAccumulator[],
  rest: SliceAccumulator[],
  daysCount: number,
): SliceAccumulator[] {
  if (!rest.length) return top;
  const zeroDays = () => Array.from({ length: daysCount }, () => 0);
  const other: SliceAccumulator = {
    id: "other",
    label: "Other",
    color: "#8e8e93",
    tokens: 0,
    inputTokens: 0,
    uncachedInputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    turns: 0,
    costUsd: 0,
    limitPct: 0,
    dailyTokens: zeroDays(),
    dailyInputTokens: zeroDays(),
    dailyOutputTokens: zeroDays(),
    dailyCachedTokens: zeroDays(),
    dailyLimitPct: zeroDays(),
  };
  for (const item of rest) {
    other.tokens += item.tokens;
    other.inputTokens += item.inputTokens;
    other.uncachedInputTokens += item.uncachedInputTokens;
    other.cachedTokens += item.cachedTokens;
    other.cacheWriteTokens += item.cacheWriteTokens;
    other.outputTokens += item.outputTokens;
    other.turns += item.turns;
    other.costUsd += item.costUsd;
    other.limitPct += item.limitPct;
    for (let i = 0; i < daysCount; i++) {
      other.dailyTokens[i]! += item.dailyTokens[i]!;
      other.dailyInputTokens[i]! += item.dailyInputTokens[i]!;
      other.dailyOutputTokens[i]! += item.dailyOutputTokens[i]!;
      other.dailyCachedTokens[i]! += item.dailyCachedTokens[i]!;
      other.dailyLimitPct[i]! += item.dailyLimitPct[i]!;
    }
  }
  return [...top, other];
}

function buildGroupView({
  by,
  rows,
  daysCount,
  hasLimit,
  totalTokens,
  hasCost,
  botsBySlug,
}: {
  by: UsageGroupBy;
  rows: readonly EnrichedRow[];
  daysCount: number;
  hasLimit: boolean;
  totalTokens: number;
  hasCost: boolean;
  botsBySlug: ReadonlyMap<string, UsageBotMeta>;
}): UsageGroupView {
  const zeroDays = () => Array.from({ length: daysCount }, () => 0);
  const buckets = new Map<string, SliceAccumulator>();

  for (const row of rows) {
    const id = by === "source"
      ? row.source
      : by === "bot"
        ? row.bot
        : by === "model"
          ? row.model
          : row.lab;
    let acc = buckets.get(id);
    if (!acc) {
      const label = by === "source"
        ? SOURCE_META[row.source].label
        : by === "bot"
          ? (botsBySlug.get(row.bot)?.name?.trim() || row.bot)
          : by === "model"
            ? row.model
            : USAGE_LABS[row.lab].name;
      const color = by === "source"
        ? SOURCE_META[row.source].color
        : by === "lab"
          ? USAGE_LABS[row.lab].color
          : "";
      acc = {
        id,
        label,
        color,
        tokens: 0,
        inputTokens: 0,
        uncachedInputTokens: 0,
        cachedTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        turns: 0,
        costUsd: 0,
        limitPct: 0,
        dailyTokens: zeroDays(),
        dailyInputTokens: zeroDays(),
        dailyOutputTokens: zeroDays(),
        dailyCachedTokens: zeroDays(),
        dailyLimitPct: zeroDays(),
      };
      buckets.set(id, acc);
    }
    acc.tokens += row.tokens;
    acc.inputTokens += row.inputTokens;
    acc.uncachedInputTokens += row.uncachedInputTokens;
    acc.cachedTokens += row.cachedTokens;
    acc.cacheWriteTokens += row.cacheWriteTokens;
    acc.outputTokens += row.outputTokens;
    acc.turns += row.turns;
    acc.costUsd += row.costUsd;
    acc.limitPct += row.limitPct;
    if (row.dayIndex >= 0 && row.dayIndex < daysCount) {
      acc.dailyTokens[row.dayIndex]! += row.tokens;
      acc.dailyInputTokens[row.dayIndex]! += row.inputTokens;
      acc.dailyOutputTokens[row.dayIndex]! += row.outputTokens;
      acc.dailyCachedTokens[row.dayIndex]! += row.cachedTokens;
      acc.dailyLimitPct[row.dayIndex]! += row.limitPct;
    }
  }

  let ordered: SliceAccumulator[];
  if (by === "source") {
    ordered = SOURCE_ORDER
      .map((src) => buckets.get(src))
      .filter((acc): acc is SliceAccumulator => Boolean(acc && (acc.tokens > 0 || acc.turns > 0)));
  } else if (by === "lab") {
    ordered = [...buckets.values()]
      .filter((acc) => acc.tokens > 0 || acc.turns > 0)
      .sort((a, b) => {
        if (a.id === "other" && b.id !== "other") return 1;
        if (b.id === "other" && a.id !== "other") return -1;
        return (hasLimit ? b.limitPct - a.limitPct : b.tokens - a.tokens) || b.tokens - a.tokens;
      });
  } else if (by === "model") {
    const sortedModels = [...buckets.values()]
      .filter((acc) => acc.tokens > 0 || acc.turns > 0)
      .sort((a, b) => (hasLimit ? b.limitPct - a.limitPct : b.tokens - a.tokens) || b.tokens - a.tokens);
    const takenColors = new Set<string>();
    const top = sortedModels.slice(0, MAX_MODEL_SLICES).map((acc, index) => {
      const labColor = USAGE_LABS[classifyModelLab(acc.id)].color;
      return {
        ...acc,
        color: pickUniqueColor(labColor === "#8e8e93" ? null : labColor, takenColors, index),
      };
    });
    ordered = foldTailSlices(top, sortedModels.slice(MAX_MODEL_SLICES), daysCount);
  } else {
    const sortedBots = [...buckets.values()]
      .filter((acc) => acc.tokens > 0 || acc.turns > 0)
      .sort((a, b) => (hasLimit ? b.limitPct - a.limitPct : b.tokens - a.tokens) || b.tokens - a.tokens);

    const takenColors = new Set<string>();
    const top = sortedBots.slice(0, MAX_BOT_SLICES).map((acc, index) => ({
      ...acc,
      color: resolveBotAccentHex(botsBySlug.get(acc.id), takenColors, index),
    }));
    ordered = foldTailSlices(top, sortedBots.slice(MAX_BOT_SLICES), daysCount);
  }

  const dailyTotalTokens = zeroDays();
  const dailyTotalInputTokens = zeroDays();
  const dailyTotalOutputTokens = zeroDays();
  const dailyTotalCachedTokens = zeroDays();
  const dailyTotalLimitPct = zeroDays();

  const slices: UsageSlice[] = ordered.map((acc) => {
    for (let i = 0; i < daysCount; i++) {
      dailyTotalTokens[i]! += acc.dailyTokens[i]!;
      dailyTotalInputTokens[i]! += acc.dailyInputTokens[i]!;
      dailyTotalOutputTokens[i]! += acc.dailyOutputTokens[i]!;
      dailyTotalCachedTokens[i]! += acc.dailyCachedTokens[i]!;
      dailyTotalLimitPct[i]! += acc.dailyLimitPct[i]!;
    }
    const sharePercent = totalTokens > 0 ? round2((acc.tokens / totalTokens) * 100) : 0;
    const dailySharePercent = acc.dailyTokens.map((tok) => (totalTokens > 0 ? round2((tok / totalTokens) * 100) : 0));
    return {
      id: acc.id,
      label: acc.label,
      color: acc.color,
      tokens: acc.tokens,
      inputTokens: acc.inputTokens,
      uncachedInputTokens: acc.uncachedInputTokens,
      cachedTokens: acc.cachedTokens,
      cacheWriteTokens: acc.cacheWriteTokens,
      outputTokens: acc.outputTokens,
      turns: acc.turns,
      costUsd: hasCost && acc.costUsd > 0 ? round4(acc.costUsd) : null,
      sharePercent,
      limitPercent: hasLimit ? round2(acc.limitPct) : null,
      dailyTokens: acc.dailyTokens,
      dailyInputTokens: acc.dailyInputTokens,
      dailyOutputTokens: acc.dailyOutputTokens,
      dailyCachedTokens: acc.dailyCachedTokens,
      dailyLimitPercent: hasLimit ? acc.dailyLimitPct.map(round2) : null,
      dailySharePercent,
    };
  });

  return {
    by,
    slices,
    dailyTotalTokens,
    dailyTotalInputTokens,
    dailyTotalOutputTokens,
    dailyTotalCachedTokens,
    dailyTotalLimitPercent: hasLimit ? dailyTotalLimitPct.map(round2) : null,
    dailyTotalSharePercent: dailyTotalTokens.map((tok) => (totalTokens > 0 ? round2((tok / totalTokens) * 100) : 0)),
  };
}

function collectLimitBars(providers: readonly ParsedProviderLimit[], labFilter: UsageLabFilter): UsageLimitBar[] {
  const rank: Record<ProviderWindowKind, number> = { weekly: 0, session: 1, daily: 2, monthly: 3, other: 4 };
  const bars: UsageLimitBar[] = [];
  for (const provider of providers) {
    if (provider.unavailable) continue;
    if (labFilter !== "all" && provider.lab !== labFilter) continue;
    const driver = provider.driver || inferDriverForLab(provider.lab);
    for (const win of provider.windows) {
      bars.push({
        providerId: provider.id,
        providerName: provider.name,
        driver,
        lab: provider.lab,
        windowId: win.id,
        windowLabel: win.label,
        windowKind: win.kind,
        usedPercent: win.usedPercent,
        resetsAt: win.resetsAt,
        resetCredits: provider.resetCredits,
        externalUrl: provider.externalUrl,
        checkedAt: provider.checkedAt,
        warning: isUsageWarning(win.usedPercent),
      });
    }
  }
  bars.sort((a, b) => rank[a.windowKind] - rank[b.windowKind] || b.usedPercent - a.usedPercent);
  return bars;
}

function buildSingleLabView({
  lab,
  allRows,
  providers,
  costRates,
  botsBySlug,
  requestedDays,
  timeZone,
  now,
}: {
  lab: UsageLabFilter;
  allRows: readonly UsageRow[];
  providers: readonly ParsedProviderLimit[];
  costRates: { rateByLab: ReadonlyMap<UsageLabId, number>; accountCostByLab: ReadonlyMap<UsageLabId, number> };
  botsBySlug: ReadonlyMap<string, UsageBotMeta>;
  requestedDays: number;
  timeZone: string | undefined;
  now: number;
}): UsageDashboardView {
  const window = resolveDateWindow({ requestedDays, timeZone, now });
  const dayIndexByYmd = new Map(window.days.map((d, i) => [d, i]));

  // Filter ledger rows to the active date window & lab filter.
  const filteredRows: Array<{ row: UsageRow; lab: UsageLabId; dayIndex: number; tokens: number }> = [];

  for (const row of allRows) {
    const dayIndex = dayIndexByYmd.get(row.day);
    if (dayIndex === undefined) continue;
    const rowLab = classifyModelLab(row.model);
    if (lab !== "all" && rowLab !== lab) continue;
    const tokens = totalUsageTokens(row);
    filteredRows.push({ row, lab: rowLab, dayIndex, tokens });
  }

  // Bot usage never carries a provider limit: tokens/cost only (additive nulls for cached bundles).
  const hasLimit = false;
  const limitPercent: number | null = null;

  // Enrich each row with estimated USD cost (no limit scaling: Bot usage is tokens/cost only).
  let totalTokens = 0;
  let inputTokens = 0;
  let uncachedInputTokens = 0;
  let cachedTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let turns = 0;
  let totalCostUsd = 0;

  const enriched: EnrichedRow[] = filteredRows.map(({ row, lab: rowLab, dayIndex, tokens }) => {
    const uncached = nonNegNumber(row.input);
    const cached = nonNegNumber(row.cached);
    const cacheWrite = nonNegNumber(row.cacheWrite);
    const inp = uncached + cached + cacheWrite;
    const out = nonNegNumber(row.output);
    const rowTurns = nonNegNumber(row.turns);
    const rate = costRates.rateByLab.get(rowLab) ?? 0;
    const costUsd = rate > 0 ? tokens * rate : 0;

    const limitPct = 0;

    totalTokens += tokens;
    inputTokens += inp;
    uncachedInputTokens += uncached;
    cachedTokens += cached;
    cacheWriteTokens += cacheWrite;
    outputTokens += out;
    turns += rowTurns;
    totalCostUsd += costUsd;

    return {
      day: row.day,
      dayIndex,
      bot: row.bot,
      source: row.source,
      model: typeof row.model === "string" && row.model.trim() ? row.model.trim() : "unknown",
      lab: rowLab,
      tokens,
      inputTokens: inp,
      uncachedInputTokens: uncached,
      cachedTokens: cached,
      cacheWriteTokens: cacheWrite,
      outputTokens: out,
      turns: rowTurns,
      costUsd,
      limitPct,
    };
  });

  // If no bot turns exist in this window but T3 reported account-level USD spend for this lab, surface it.
  if (totalCostUsd === 0 && totalTokens === 0) {
    if (lab !== "all") {
      totalCostUsd = costRates.accountCostByLab.get(lab) ?? 0;
    } else {
      for (const cost of costRates.accountCostByLab.values()) totalCostUsd += cost;
    }
  }
  const hasCost = totalCostUsd > 0;

  const common = {
    rows: enriched,
    daysCount: window.days.length,
    hasLimit,
    totalTokens,
    hasCost,
    botsBySlug,
  };

  return {
    lab,
    labLabel: lab === "all" ? "All labs" : USAGE_LABS[lab].displayLabel,
    since: window.since,
    until: window.until,
    days: window.days,
    windowMode: window.windowMode,
    resetsAt: window.resetsAt,
    hasLimit,
    limitPercent,
    limitLabel: hasLimit ? "of your weekly limit" : null,
    totalTokens,
    inputTokens,
    uncachedInputTokens,
    cachedTokens,
    cacheWriteTokens,
    outputTokens,
    cachePercent: computeCachePercent(cachedTokens, totalTokens),
    turns,
    costUsd: hasCost ? round4(totalCostUsd) : null,
    limitBars: collectLimitBars(providers, lab),
    groups: {
      source: buildGroupView({ by: "source", ...common }),
      bot: buildGroupView({ by: "bot", ...common }),
      model: buildGroupView({ by: "model", ...common }),
      lab: buildGroupView({ by: "lab", ...common }),
    },
  };
}

function buildAccountsSummary({
  rows,
  accounts,
  available,
  since,
  until,
}: {
  rows: readonly UsageRow[];
  accounts: readonly AccountUsage[] | null | undefined;
  available: boolean;
  since: string;
  until: string;
}): UsageAccountsSummary {
  const sortedAccounts: UsageAccount[] = [...(accounts ?? [])]
    .filter((a): a is AccountUsage => Boolean(a && typeof a.account === "string"))
    .map((a) => ({
      account: a.account,
      input: nonNegNumber(a.input),
      cached: nonNegNumber(a.cached),
      cacheWrite: nonNegNumber(a.cacheWrite),
      output: nonNegNumber(a.output),
      costUsd: nonNegNumber(a.costUsd),
      unpricedRecords: Math.floor(nonNegNumber(a.unpricedRecords)),
    }))
    .sort((a, b) => totalUsageTokens(b) - totalUsageTokens(a));

  let botTokens = 0;
  for (const row of rows) {
    if (row.day >= since && row.day <= until) {
      botTokens += totalUsageTokens(row);
    }
  }
  const totalTokens = sortedAccounts.reduce((sum, acct) => sum + totalUsageTokens(acct), 0);
  const totalCostUsd = round4(sortedAccounts.reduce((sum, acct) => sum + acct.costUsd, 0));
  const unpricedRecords = sortedAccounts.reduce((sum, acct) => sum + acct.unpricedRecords, 0);

  return {
    available,
    since,
    until,
    accounts: sortedAccounts,
    botTokens,
    totalTokens,
    totalCostUsd,
    unpricedRecords,
  };
}

/**
 * Pure, deterministic Usage Dashboard combiner.
 * Merges Threebot's local usage ledger rows, T3 provider usage limits, optional T3 provider config,
 * optional T3 account cost summaries, and Bot accent metadata into the complete normalized payload.
 */
export function buildUsageDashboard(input: BuildUsageDashboardInput): UsageDashboardResponse {
  const now = input.now ?? Date.now();
  const requestedDays = Math.max(1, Math.min(90, Math.round(input.days ?? 7) || 7));
  let timeZone = input.timeZone?.trim() || undefined;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone });
  } catch {
    timeZone = undefined;
  }
  const resolvedTimeZone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

  const parsedLimits = parseProviderUsageLimits(input.providerUsageLimits);
  const providers = input.providerConfig
    ? mergeProviderUsageWithConfig(parsedLimits, input.providerConfig)
    : parsedLimits;
  const costRates = buildLabCostRates(input.accounts);
  const botsBySlug = normalizeBotMap(input.bots);
  const rolling = usageDays(requestedDays, resolvedTimeZone, now);

  // Bot usage tabs are model families discovered from the ledger rows only. A provider that
  // merely reports limits never creates a tab (its limits still ship in `response.providers`).
  const candidateLabs = new Set<UsageLabId>();
  for (const row of input.rows) {
    if (totalUsageTokens(row) > 0 || nonNegNumber(row.turns) > 0) {
      candidateLabs.add(classifyModelLab(row.model));
    }
  }

  const concreteViews = new Map<UsageLabId, UsageDashboardView>();
  for (const labId of USAGE_LAB_ORDER) {
    if (!candidateLabs.has(labId)) continue;
    const view = buildSingleLabView({
      lab: labId,
      allRows: input.rows,
      providers,
      costRates,
      botsBySlug,
      requestedDays,
      timeZone: resolvedTimeZone,
      now,
    });
    const hasUsage = view.totalTokens > 0 || view.turns > 0;
    if (hasUsage) {
      concreteViews.set(labId, view);
    }
  }

  const allView = buildSingleLabView({
    lab: "all",
    allRows: input.rows,
    providers,
    costRates,
    botsBySlug,
    requestedDays,
    timeZone: resolvedTimeZone,
    now,
  });

  const labs: UsageLabTab[] = [];
  if (concreteViews.size > 0) {
    labs.push({
      id: "all",
      label: "All",
      shortLabel: "All",
      color: "#0a84ff",
      hasUsage: allView.totalTokens > 0 || allView.turns > 0,
      hasLimit: allView.hasLimit,
      limitPercent: allView.limitPercent,
      resetsAt: allView.resetsAt,
      totalTokens: allView.totalTokens,
      costUsd: allView.costUsd,
    });
  }
  for (const labId of USAGE_LAB_ORDER) {
    const view = concreteViews.get(labId);
    if (!view) continue;
    const meta = USAGE_LABS[labId];
    labs.push({
      id: labId,
      label: meta.displayLabel,
      shortLabel: meta.shortLabel,
      color: meta.color,
      hasUsage: view.totalTokens > 0 || view.turns > 0,
      hasLimit: false,
      limitPercent: null,
      resetsAt: null,
      totalTokens: view.totalTokens,
      costUsd: view.costUsd,
    });
  }

  const requestedLab = input.lab ?? "all";
  let activeView: UsageDashboardView;
  if (requestedLab === "all") {
    activeView = allView;
  } else {
    activeView = concreteViews.get(requestedLab) ?? buildSingleLabView({
      lab: requestedLab,
      allRows: input.rows,
      providers,
      costRates,
      botsBySlug,
      requestedDays,
      timeZone: resolvedTimeZone,
      now,
    });
  }

  const views: Partial<Record<UsageLabFilter, UsageDashboardView>> = {};
  if (input.includeAllLabViews !== false) {
    views.all = allView;
    for (const [labId, view] of concreteViews) {
      views[labId] = view;
    }
    if (requestedLab !== "all" && !views[requestedLab]) {
      views[requestedLab] = activeView;
    }
  } else {
    views[requestedLab] = activeView;
  }

  const accountsAvailable = input.accountsAvailable ?? (input.accounts !== undefined && input.accounts !== null);
  const accountsSummary = buildAccountsSummary({
    rows: input.rows,
    accounts: input.accounts,
    available: accountsAvailable,
    since: rolling.since,
    until: rolling.until,
  });

  return {
    generatedAt: new Date(now).toISOString(),
    timeZone: resolvedTimeZone,
    requestedDays,
    ledgerSince: input.ledgerSince ?? null,
    activeLab: requestedLab,
    labs,
    providers,
    accounts: accountsSummary,
    view: activeView,
    views,
  };
}
