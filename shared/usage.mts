// Shared Usage dashboard contract, constants, and pure normalization/formatting helpers
// used by both the Threebot server (`server/usage-dashboard.mts`, `server/routes/usage-dashboard.mts`)
// and web client (`web/src/lib/usageApi.ts`, `UsageDashboardCard.tsx`, `ProviderUsageLimits.tsx`, `UsagePanel.tsx`).

export type UsageSource = "you" | "routine" | "bot";

export type UsageRow = {
  day: string;
  bot: string;
  source: UsageSource;
  model: string;
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  turns: number;
};

export type UsageAccount = {
  account: string;
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  costUsd: number;
  unpricedRecords: number;
};

export type UsageAccountsSummary = {
  available: boolean;
  since: string;
  until: string;
  accounts: UsageAccount[];
  botTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  unpricedRecords: number;
};

export type UsageLabId = "anthropic" | "google" | "openai" | "xai" | "other";
export type UsageLabFilter = "all" | UsageLabId;
export type UsageGroupBy = "source" | "bot" | "model" | "lab";
export type ProviderWindowKind = "weekly" | "session" | "daily" | "monthly" | "other";

export type UsageLabMeta = {
  id: UsageLabId;
  name: string;
  shortLabel: string;
  displayLabel: string;
  color: string;
};

/** Consistent usage warning threshold across all meters, cards, and compact views. */
export const USAGE_WARN_PERCENT = 80;

export function isUsageWarning(percent: number | null | undefined): boolean {
  return typeof percent === "number" && Number.isFinite(percent) && percent >= USAGE_WARN_PERCENT;
}

/** Meter state: `exhausted` only once the window is really at 100%, so the warning always matches the shown percentage. */
export type UsageLevel = "ok" | "warning" | "exhausted";

export function usageLevel(percent: number | null | undefined): UsageLevel {
  if (typeof percent !== "number" || !Number.isFinite(percent)) return "ok";
  if (percent >= 100) return "exhausted";
  return isUsageWarning(percent) ? "warning" : "ok";
}

/** Whole percent to show: rounded, but a window that isn't used up never reads 100%. */
export function usageDisplayPercent(percent: number | null | undefined): number {
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent <= 0) return 0;
  if (percent >= 100) return 100;
  return Math.min(99, Math.round(percent));
}

/** Remaining quota at or below this reads as low (the mirror of `USAGE_WARN_PERCENT` used). */
export const LOW_REMAINING_PERCENT = 20;

export type QuotaLevel = "ok" | "low" | "exhausted";

export type QuotaWindowDescription = {
  remainingPercent: number;
  isSubOnePercent: boolean;
  fillPercent: number;
  level: QuotaLevel;
  stale: boolean;
  exhausted: boolean;
  resetMs: number | null;
};

export type LowestRemainingWindow = {
  window: ProviderLimitWindow;
  description: QuotaWindowDescription;
};

export type LowestRemainingMatch = {
  providerId: string;
  providerName: string;
  driver: string;
  window: ProviderLimitWindow;
  description: QuotaWindowDescription;
};

/** Whether a window's reset has already passed, so its last reported usage is stale. */
export function isWindowStale(win: Pick<ProviderLimitWindow, "resetsAt">, now = Date.now()): boolean {
  if (!win.resetsAt) return false;
  const resetsAtMs = Date.parse(win.resetsAt);
  return Number.isFinite(resetsAtMs) && resetsAtMs <= now;
}

/**
 * Whether a window is used up and has not reset yet. This is the failover predicate, kept exact:
 * an unparseable reset behaves like no reset (`!(NaN <= now)` is true).
 */
export function isWindowExhausted(win: Pick<ProviderLimitWindow, "usedPercent" | "resetsAt">, now = Date.now()): boolean {
  return Number.isFinite(win.usedPercent) && win.usedPercent >= 100 && (!win.resetsAt || !(Date.parse(win.resetsAt) <= now));
}

/**
 * Describe a window in "% left" terms. `remainingPercent` is 0 only when the window is used up;
 * a positive remainder under 1% reads as 1% with `isSubOnePercent` set. `level` is decided on the
 * unrounded value, and `stale` stays independent from it.
 */
export function describeQuotaWindow(win: Pick<ProviderLimitWindow, "usedPercent" | "resetsAt">, now = Date.now()): QuotaWindowDescription | null {
  if (!Number.isFinite(win.usedPercent) || win.usedPercent < 0 || win.usedPercent > 100) return null;
  const stale = isWindowStale(win, now);
  const rawRemaining = Math.max(0, Math.min(100, 100 - win.usedPercent));
  const remainingPercent = 100 - usageDisplayPercent(win.usedPercent);
  const isSubOnePercent = rawRemaining > 0 && rawRemaining < 1;
  const level: QuotaLevel = win.usedPercent >= 100 ? "exhausted" : rawRemaining <= LOW_REMAINING_PERCENT ? "low" : "ok";
  const exhausted = isWindowExhausted(win, now);
  const fillPercent = remainingPercent === 0 ? 0 : Math.min(100, Math.max(3, remainingPercent));
  const resetsAtMs = win.resetsAt ? Date.parse(win.resetsAt) : Number.NaN;
  const resetMs = Number.isFinite(resetsAtMs) ? resetsAtMs - now : null;
  return { remainingPercent, isSubOnePercent, fillPercent, level, stale, exhausted, resetMs };
}

const QUOTA_KIND_URGENCY: Record<ProviderWindowKind, number> = {
  session: 0,
  daily: 1,
  weekly: 2,
  monthly: 3,
  other: 4,
};

type QuotaCandidate = {
  window: ProviderLimitWindow;
  description: QuotaWindowDescription;
};

function isBetterQuotaCandidate(candidate: QuotaCandidate, best: QuotaCandidate): boolean {
  if (candidate.description.stale !== best.description.stale) return !candidate.description.stale;
  if (candidate.window.usedPercent !== best.window.usedPercent) return candidate.window.usedPercent > best.window.usedPercent;
  const urgency = QUOTA_KIND_URGENCY[candidate.window.kind] - QUOTA_KIND_URGENCY[best.window.kind];
  if (urgency !== 0) return urgency < 0;
  const candidateReset = candidate.description.resetMs ?? Number.POSITIVE_INFINITY;
  const bestReset = best.description.resetMs ?? Number.POSITIVE_INFINITY;
  if (candidateReset !== bestReset) return candidateReset < bestReset;
  return false;
}

/** The window with the least quota left in a provider: live windows first, then most used, kind urgency, sooner reset. */
export function lowestRemainingWindow(provider: Pick<ParsedProviderLimit, "unavailable" | "windows">, now = Date.now()): LowestRemainingWindow | null {
  if (provider.unavailable) return null;
  let best: QuotaCandidate | null = null;
  for (const win of provider.windows) {
    const description = describeQuotaWindow(win, now);
    if (!description) continue;
    const candidate: QuotaCandidate = { window: win, description };
    if (!best || isBetterQuotaCandidate(candidate, best)) best = candidate;
  }
  return best;
}

/** The window with the least quota left across every available provider, with the same ranking as `lowestRemainingWindow`. */
export function lowestRemaining(providers: readonly ParsedProviderLimit[], now = Date.now()): LowestRemainingMatch | null {
  let bestProvider: ParsedProviderLimit | null = null;
  let best: QuotaCandidate | null = null;
  for (const provider of providers) {
    if (provider.unavailable) continue;
    for (const win of provider.windows) {
      const description = describeQuotaWindow(win, now);
      if (!description) continue;
      const candidate: QuotaCandidate = { window: win, description };
      if (!best || isBetterQuotaCandidate(candidate, best)) {
        best = candidate;
        bestProvider = provider;
      }
    }
  }
  if (!best || !bestProvider) return null;
  return {
    providerId: bestProvider.id,
    providerName: bestProvider.name,
    driver: bestProvider.driver || inferDriverForLab(bestProvider.lab),
    window: best.window,
    description: best.description,
  };
}

export type ProviderAccountLimitWindow = {
  window: ProviderLimitWindow;
  description: QuotaWindowDescription;
};

/** One provider account with every one of its windows, most urgent first (live windows before stale ones). */
export type ProviderAccountLimitCard = {
  provider: ParsedProviderLimit;
  windows: ProviderAccountLimitWindow[];
};

/** All accounts of one real provider driver, in first-appearance order. */
export type ProviderDriverLimitGroup = {
  driver: string;
  providerName: string;
  lab: UsageLabId;
  accounts: ProviderAccountLimitCard[];
  accountCount: number;
  /** Any window is low, exhausted, or stale. */
  needsAttention: boolean;
};

const PROVIDER_DRIVER_NAMES: Readonly<Record<string, string>> = {
  antigravity: "Antigravity",
  opencode: "OpenCode",
  codex: "Codex",
  claudeagent: "Claude",
  claude: "Claude",
  anthropic: "Claude",
  gemini: "Gemini",
  google: "Google",
  openai: "OpenAI",
  grok: "Grok",
  xai: "xAI",
  "x-ai": "xAI",
  pi: "Pi",
  ollama: "Ollama",
  acpregistry: "ACP Registry",
};

const PROVIDER_DRIVER_CANONICAL: Readonly<Record<string, string>> = {
  claudeagent: "claudeAgent",
  "claude-agent": "claudeAgent",
  claude: "claudeAgent",
  anthropic: "claudeAgent",
  antigravity: "antigravity",
  opencode: "opencode",
  codex: "codex",
  openai: "codex",
  gemini: "gemini",
  google: "google",
  grok: "grok",
  xai: "grok",
  "x-ai": "grok",
  pi: "pi",
  ollama: "ollama",
  acpregistry: "acpRegistry",
  "acp-registry": "acpRegistry",
};

function canonicalDriverKey(driver: string): string {
  const normalized = driver.trim().toLowerCase();
  if (!normalized) return "other";
  return PROVIDER_DRIVER_CANONICAL[normalized] ?? normalized;
}

/** Faithful display name for a real driver: never "Gemini" for Antigravity, never an account's personal name for unknown drivers. */
export function providerDriverDisplayName(driver: string): string {
  const normalized = driver.trim().toLowerCase();
  const known = PROVIDER_DRIVER_NAMES[normalized];
  if (known) return known;
  const trimmed = driver.trim();
  if (!trimmed || normalized === "other") return "Other";
  return trimmed[0]!.toUpperCase() + trimmed.slice(1);
}

function compareQuotaCandidates(a: QuotaCandidate, b: QuotaCandidate): number {
  if (a.description.stale !== b.description.stale) return a.description.stale ? 1 : -1;
  if (a.window.usedPercent !== b.window.usedPercent) return b.window.usedPercent - a.window.usedPercent;
  const urgency = QUOTA_KIND_URGENCY[a.window.kind] - QUOTA_KIND_URGENCY[b.window.kind];
  if (urgency !== 0) return urgency;
  const aReset = a.description.resetMs ?? Number.POSITIVE_INFINITY;
  const bReset = b.description.resetMs ?? Number.POSITIVE_INFINITY;
  return aReset - bReset;
}

/**
 * Group provider limits by real driver → account → every window (urgent first), keeping
 * appearance order, account metadata, and a per-group attention summary. Additive beside
 * `groupProviderLimits`: no averaging across accounts, no window dropped.
 */
export function groupProviderLimitsByAccount(
  providers: readonly ParsedProviderLimit[],
  now = Date.now(),
): ProviderDriverLimitGroup[] {
  const groups: ProviderDriverLimitGroup[] = [];
  const byDriver = new Map<string, ProviderDriverLimitGroup>();
  for (const provider of providers) {
    const rawDriver = provider.driver || inferDriverForLab(provider.lab) || "other";
    const driver = canonicalDriverKey(rawDriver);
    let group = byDriver.get(driver);
    if (!group) {
      group = {
        driver,
        providerName: providerDriverDisplayName(driver),
        lab: provider.lab,
        accounts: [],
        accountCount: 0,
        needsAttention: false,
      };
      byDriver.set(driver, group);
      groups.push(group);
    }
    const windows: ProviderAccountLimitWindow[] = [];
    if (!provider.unavailable) {
      for (const win of provider.windows) {
        const description = describeQuotaWindow(win, now);
        if (!description) continue;
        windows.push({ window: win, description });
      }
      windows.sort((a, b) => compareQuotaCandidates(a, b));
      if (windows.some(({ description }) => description.stale || description.level === "low" || description.exhausted)) {
        group.needsAttention = true;
      }
    }
    group.accounts.push({ provider, windows });
    group.accountCount = group.accounts.length;
  }
  return groups;
}

export const USAGE_LAB_ORDER: readonly UsageLabId[] = ["anthropic", "google", "openai", "xai", "other"];

export const USAGE_LABS: Readonly<Record<UsageLabId, UsageLabMeta>> = {
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    shortLabel: "Claude",
    displayLabel: "Anthropic / Claude",
    color: "#d97757",
  },
  google: {
    id: "google",
    name: "Google",
    shortLabel: "Gemini",
    displayLabel: "Google / Gemini",
    color: "#4285f4",
  },
  openai: {
    id: "openai",
    name: "OpenAI",
    shortLabel: "Codex",
    displayLabel: "OpenAI / Codex",
    color: "#10a37f",
  },
  xai: {
    id: "xai",
    name: "xAI",
    shortLabel: "Grok",
    displayLabel: "xAI / Grok",
    color: "#a855f7",
  },
  other: {
    id: "other",
    name: "Other",
    shortLabel: "Other models",
    displayLabel: "Other models",
    color: "#8e8e93",
  },
};

export const SOURCE_META: Readonly<Record<UsageSource, { label: string; color: string }>> = {
  you: { label: "You", color: "#0a84ff" },
  routine: { label: "Routines", color: "#ff9f0a" },
  bot: { label: "Other Bots", color: "#30d158" },
};

export type UsageBotMeta = {
  slug: string;
  name?: string | null;
  color?: string | null;
  shape?: string | null;
};

export type ProviderLimitWindow = {
  id: string;
  label: string;
  kind: ProviderWindowKind;
  usedPercent: number;
  resetsAt: string | null;
  startsAt: string | null;
  windowDays: number | null;
};

export type ParsedProviderLimit = {
  id: string;
  name: string;
  driver: string;
  lab: UsageLabId;
  windows: ProviderLimitWindow[];
  checkedAt: string | null;
  unavailable: boolean;
  unavailableReason?: string | null;
  resetCredits: number | null;
  /** Show the credit count without offering the reset button (hub accounts T3 can't consume for). */
  resetCreditReadOnly?: boolean;
  externalUrl: string | null;
};

export type UsageProviderLimit = ParsedProviderLimit;

export type UsageLabTab = {
  id: UsageLabFilter;
  label: string;
  shortLabel: string;
  color: string;
  hasUsage: boolean;
  hasLimit: boolean;
  limitPercent: number | null;
  resetsAt: string | null;
  totalTokens: number;
  costUsd: number | null;
};

export type UsageLimitBar = {
  providerId: string;
  providerName: string;
  driver: string;
  lab: UsageLabId;
  windowId: string;
  windowLabel: string;
  windowKind: ProviderWindowKind;
  usedPercent: number;
  resetsAt: string | null;
  resetCredits?: number | null;
  externalUrl?: string | null;
  checkedAt?: string | null;
  warning?: boolean;
};

export type UsageSlice = {
  id: string;
  label: string;
  color: string;
  tokens: number;
  inputTokens: number;
  uncachedInputTokens?: number;
  cachedTokens: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  turns: number;
  costUsd: number | null;
  sharePercent: number;
  limitPercent: number | null;
  dailyTokens: number[];
  dailyInputTokens?: number[];
  dailyOutputTokens?: number[];
  dailyCachedTokens?: number[];
  dailyLimitPercent: number[] | null;
  dailySharePercent: number[];
};

export type UsageGroupView = {
  by: UsageGroupBy;
  slices: UsageSlice[];
  dailyTotalTokens: number[];
  dailyTotalInputTokens?: number[];
  dailyTotalOutputTokens?: number[];
  dailyTotalCachedTokens?: number[];
  dailyTotalLimitPercent: number[] | null;
  dailyTotalSharePercent: number[];
};

export type UsageDashboardView = {
  lab: UsageLabFilter;
  labLabel: string;
  since: string;
  until: string;
  days: string[];
  windowMode: "provider_reset" | "rolling";
  resetsAt: string | null;
  hasLimit: boolean;
  limitPercent: number | null;
  limitLabel: string | null;
  totalTokens: number;
  inputTokens: number;
  uncachedInputTokens?: number;
  cachedTokens: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  cachePercent?: number;
  turns: number;
  costUsd: number | null;
  limitBars: UsageLimitBar[];
  groups: Partial<Record<UsageGroupBy, UsageGroupView>> & {
    source: UsageGroupView;
    bot: UsageGroupView;
    lab: UsageGroupView;
  };
};

export type UsageDashboardResponse = {
  generatedAt: string;
  timeZone: string;
  requestedDays: number;
  ledgerSince: string | null;
  activeLab: UsageLabFilter;
  labs: UsageLabTab[];
  providers: ParsedProviderLimit[];
  accounts: UsageAccountsSummary;
  view: UsageDashboardView;
  views: Partial<Record<UsageLabFilter, UsageDashboardView>>;
};

export type ProviderLimitGroupRow = {
  providerId: string;
  provider: string;
  driver: string;
  lab: UsageLabId;
  windowId: string;
  windowLabel: string;
  windowKind: ProviderWindowKind;
  usedPercent: number;
  resetsAt: string | null;
  warning: boolean;
};

export type ProviderLimitGroup = {
  title: string;
  /** Which card this is, so the page can label it in the reader's language. */
  kind?: "session" | "weekly" | "provider";
  /** The account a per-provider card belongs to. */
  providerName?: string;
  rows: ProviderLimitGroupRow[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const round2 = (n: number): number => Math.round(n * 100) / 100;

const nonNegNumber = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

const validIso = (value: unknown): string | null =>
  typeof value === "string" && value.trim() && Number.isFinite(Date.parse(value)) ? value.trim() : null;

const safeHttpsUrl = (value: unknown): string | null =>
  typeof value === "string" && /^https:\/\//.test(value.trim()) ? value.trim() : null;

/** Everything charged as input, cache reads and writes included (output never is). */
export function totalInputTokens(row: Pick<UsageRow, "input" | "cached" | "cacheWrite">): number {
  return nonNegNumber(row.input) + nonNegNumber(row.cached) + nonNegNumber(row.cacheWrite);
}

/** Total tokens for a single usage row (uncached input + cached reads + cache writes + output). */
export function totalUsageTokens(row: Pick<UsageRow, "input" | "cached" | "cacheWrite" | "output">): number {
  return totalInputTokens(row) + nonNegNumber(row.output);
}

/** Cache read share of total tokens as a whole percentage (0..100). */
export function computeCachePercent(cachedTokens: number, totalTokens: number): number {
  if (!Number.isFinite(totalTokens) || totalTokens <= 0 || !Number.isFinite(cachedTokens) || cachedTokens <= 0) return 0;
  return Math.min(100, Math.round((cachedTokens / totalTokens) * 100));
}

/** 1.2M / 340k / 980 */
export function formatTokens(n: number): string {
  const safe = Number.isFinite(n) && n >= 0 ? n : 0;
  if (safe >= 1e9) {
    const b = safe / 1e9;
    return `${b >= 10 ? Math.round(b) : b.toFixed(1)}B`;
  }
  if (safe >= 1e6) {
    const m = safe / 1e6;
    return `${m >= 10 ? Math.round(m) : m.toFixed(1)}M`;
  }
  if (safe >= 1e3) {
    const k = safe / 1e3;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1)}k`;
  }
  return `${Math.round(safe)}`;
}

export type CountdownUnit = "day" | "hour" | "minute";
export type CountdownPart = { value: number; unit: CountdownUnit };

/** The time left in its largest whole unit, or `null` once it is due. */
export function resetsInPart(iso: string, now = Date.now()): CountdownPart | null {
  const minutes = Math.ceil((Date.parse(iso) - now) / 60_000);
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  if (minutes >= 2880) return { value: Math.round(minutes / 1440), unit: "day" };
  if (minutes >= 90) return { value: Math.round(minutes / 60), unit: "hour" };
  return { value: minutes, unit: "minute" };
}

/** The native reset wording: the time left, in its largest whole unit. */
export function resetsIn(iso: string, now = Date.now()): string {
  const part = resetsInPart(iso, now);
  if (!part) return "Resets soon";
  return `Resets in ${part.value} ${part.unit}${part.value === 1 ? "" : "s"}`;
}

/** Compact countdown parts: [2 day, 4 hour], [3 hour, 12 minute], [8 minute]; empty once due. */
export function countdownParts(ms: number): CountdownPart[] {
  if (!Number.isFinite(ms) || ms <= 0) return [];
  const minutes = Math.ceil(ms / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days) return [{ value: days, unit: "day" }, { value: hours, unit: "hour" }];
  if (hours) return [{ value: hours, unit: "hour" }, { value: rest, unit: "minute" }];
  return [{ value: rest, unit: "minute" }];
}

/** Compact countdown: "2d 4h", "3h 12m", "8m", "now". */
export function formatCountdown(ms: number): string {
  const parts = countdownParts(ms);
  if (!parts.length) return "now";
  return parts.map((part) => `${part.value}${part.unit[0]}`).join(" ");
}

/** Infer a canonical T3 driver icon key when a flat usage-limits payload omits `driver`. */
export function inferDriverForLab(lab: UsageLabId): string {
  if (lab === "anthropic") return "claudeAgent";
  if (lab === "openai") return "codex";
  if (lab === "google") return "antigravity";
  if (lab === "xai") return "grok";
  return "";
}

/** Normalize a `lab` query parameter into a canonical `UsageLabFilter`, or `null` if invalid. */
export function parseLabFilter(value: unknown): UsageLabFilter | null {
  if (value === undefined || value === null) return "all";
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized === "all") return "all";
  if (normalized === "anthropic" || normalized === "claude" || normalized === "claudeagent" || normalized === "claude-agent") {
    return "anthropic";
  }
  if (normalized === "google" || normalized === "gemini" || normalized === "antigravity") {
    return "google";
  }
  if (normalized === "openai" || normalized === "codex" || normalized === "gpt") {
    return "openai";
  }
  if (normalized === "xai" || normalized === "x-ai" || normalized === "grok") {
    return "xai";
  }
  if (normalized === "other") return "other";
  return null;
}

/** Classify a model slug into its AI lab (`anthropic`, `google`, `openai`, `xai`, `other`). */
export function classifyModelLab(model: unknown): UsageLabId {
  if (typeof model !== "string") return "other";
  const raw = model.trim().toLowerCase();
  if (!raw || raw === "unknown" || raw === "multiple") return "other";

  if (/^(?:anthropic|claude)[/:]/.test(raw)) return "anthropic";
  if (/^(?:google|vertex|gemini|antigravity)[/:]/.test(raw)) return "google";
  if (/^(?:openai|codex)[/:]/.test(raw)) return "openai";
  if (/^(?:xai|x-ai|grok)[/:]/.test(raw)) return "xai";

  if (/(?:^|[/:._-])(?:claude|anthropic)/.test(raw) || /(?:^|[/:._-])(?:opus|sonnet|haiku|fable)(?:$|[/:._0-9-])/.test(raw)) {
    return "anthropic";
  }
  if (/(?:^|[/:._-])(?:gemini|gemma|google|antigravity)/.test(raw)) {
    return "google";
  }
  if (/(?:^|[/:._-])(?:gpt|codex|openai|chatgpt)/.test(raw) || /(?:^|[/:])(?:o1|o3|o4)(?:$|[._-])/.test(raw)) {
    return "openai";
  }
  if (/(?:^|[/:._-])(?:grok|xai|x-ai)/.test(raw)) {
    return "xai";
  }
  return "other";
}

/** Classify a T3 provider record (driver, instanceId, displayName) into its AI lab. */
export function classifyProviderLab(provider: {
  driver?: unknown;
  instanceId?: unknown;
  displayName?: unknown;
  name?: unknown;
  kind?: unknown;
}): UsageLabId {
  const driver = typeof provider.driver === "string"
    ? provider.driver.trim().toLowerCase()
    : typeof provider.kind === "string"
      ? provider.kind.trim().toLowerCase()
      : "";

  if (driver === "claudeagent" || driver === "claude" || driver === "anthropic") return "anthropic";
  if (driver === "antigravity" || driver === "gemini" || driver === "google") return "google";
  if (driver === "codex" || driver === "openai") return "openai";
  if (driver === "grok" || driver === "xai") return "xai";

  const combined = [provider.instanceId, provider.displayName, provider.name, driver]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ")
    .toLowerCase();

  if (/\b(?:claude|anthropic)\b|claude/.test(combined)) return "anthropic";
  if (/\b(?:gemini|google|antigravity)\b|gemini|antigravity/.test(combined)) return "google";
  if (/\b(?:codex|openai|gpt)\b|codex|openai/.test(combined)) return "openai";
  if (/\b(?:grok|xai|x-ai)\b|grok/.test(combined)) return "xai";
  return "other";
}

/** Classify a T3 usage-summary account label (e.g. `Claude (work)`, `Codex`, `Grok`) into its lab. */
export function classifyAccountLab(account: unknown): UsageLabId {
  if (typeof account !== "string" || !account.trim()) return "other";
  return classifyProviderLab({ displayName: account });
}

export function classifyWindowKind(id: string, label: string, windowDays: number | null = null): ProviderWindowKind {
  const text = `${label} ${id}`.toLowerCase();
  if (/session|5h|5-hour|hour/.test(text)) return "session";
  if (text.includes("week") || /\b7d\b|\b7-day\b/.test(text) || windowDays === 7) return "weekly";
  if (/\bdaily\b|\b24h\b|\bday\b/.test(text) || windowDays === 1) return "daily";
  if (/month|\b30d\b|\b30-day\b/.test(text) || windowDays === 30) return "monthly";
  return "other";
}

const isProviderWindowKind = (value: unknown): value is ProviderWindowKind =>
  value === "weekly" || value === "session" || value === "daily" || value === "monthly" || value === "other";

/** Whole days in a window duration (`windowDurationMins`), or null unless it is an exact whole number of days in 1..90. */
function windowDaysFromDurationMins(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1440 || value % 1440 !== 0) return null;
  const days = value / 1440;
  return days >= 1 && days <= 90 ? days : null;
}

function readWindowPercent(rawWindow: Record<string, unknown>): number {
  const direct = typeof rawWindow.usedPercent === "number"
    ? rawWindow.usedPercent
    : typeof rawWindow.percent === "number"
      ? rawWindow.percent
      : Number.NaN;
  if (Number.isFinite(direct)) return direct;

  const frac = typeof rawWindow.fraction === "number"
    ? rawWindow.fraction
    : typeof rawWindow.usedFraction === "number"
      ? rawWindow.usedFraction
      : typeof rawWindow.used === "number"
        && typeof rawWindow.limit === "number"
        && Number.isFinite(rawWindow.used)
        && Number.isFinite(rawWindow.limit)
        && rawWindow.limit > 0
        ? rawWindow.used / rawWindow.limit
        : Number.NaN;
  if (Number.isFinite(frac) && frac >= 0 && frac <= 1) return frac * 100;
  return Number.NaN;
}

function readResetCredits(source: Record<string, unknown>): number | null {
  if (isRecord(source.resetCredits) && typeof source.resetCredits.availableCount === "number" && Number.isFinite(source.resetCredits.availableCount) && source.resetCredits.availableCount >= 0) {
    return Math.floor(source.resetCredits.availableCount);
  }
  if (typeof source.resetCredits === "number" && Number.isFinite(source.resetCredits) && source.resetCredits >= 0) {
    return Math.floor(source.resetCredits);
  }
  return null;
}

function readExternalUrl(source: Record<string, unknown>): string | null {
  if (isRecord(source.externalUsage)) {
    const nested = safeHttpsUrl(source.externalUsage.url);
    if (nested) return nested;
  }
  return safeHttpsUrl(source.externalUrl);
}

function readUnavailable(source: Record<string, unknown>): { unavailable: boolean; reason: string | null } {
  const raw = source.unavailable;
  if (isRecord(raw)) {
    const reason = typeof raw.reason === "string" && raw.reason.trim() ? raw.reason.trim() : null;
    return { unavailable: true, reason };
  }
  return { unavailable: Boolean(raw), reason: null };
}

function isFlatProviderLimitEntry(entry: Record<string, unknown>): boolean {
  return (
    !isRecord(entry.usageLimits)
    && !isRecord(entry.limits)
    && !Array.isArray(entry.windows)
    && (
      typeof entry.fraction === "number"
      || typeof entry.usedFraction === "number"
      || typeof entry.usedPercent === "number"
      || (typeof entry.used === "number" && typeof entry.limit === "number")
      || typeof entry.window === "string"
    )
  );
}

function extractRawProviders(input: unknown): Record<string, unknown>[] {
  if (!input) return [];
  if (Array.isArray(input)) return input.filter(isRecord);
  if (!isRecord(input)) return [];
  if (Array.isArray(input.providers)) return input.providers.filter(isRecord);
  if (Array.isArray(input.limits)) return input.limits.filter(isRecord);
  if (Array.isArray(input.providerUsageLimits)) return input.providerUsageLimits.filter(isRecord);
  if (isRecord(input.providerUsageLimits)) {
    const out: Record<string, unknown>[] = [];
    for (const [key, value] of Object.entries(input.providerUsageLimits)) {
      if (!isRecord(value)) continue;
      out.push({ instanceId: typeof value.instanceId === "string" ? value.instanceId : key, ...value });
    }
    return out;
  }
  return [];
}

function parseProviderRecordList(rawProviders: readonly Record<string, unknown>[]): ParsedProviderLimit[] {
  const parsed: ParsedProviderLimit[] = [];
  const flatByInstance = new Map<string, ParsedProviderLimit>();

  for (const provider of rawProviders) {
    // Disabled providers may retain stale limit snapshots.
    if (provider.enabled === false) continue;

    // Flat `ProviderUsageLimit` records from `server.getProviderUsageLimits` / `t3ExtendedRpc.usageLimits()`.
    if (isFlatProviderLimitEntry(provider)) {
      const id = (typeof provider.instanceId === "string" && provider.instanceId.trim())
        || (typeof provider.provider === "string" && provider.provider.trim())
        || "";
      if (!id) continue;
      const name = (typeof provider.label === "string" && provider.label.trim())
        || (typeof provider.displayName === "string" && provider.displayName.trim())
        || id;
      const driver = typeof provider.driver === "string" ? provider.driver.trim() : "";
      const rawPct = readWindowPercent(provider);
      const resetCredits = readResetCredits(provider);
      const externalUrl = readExternalUrl(provider);
      const checkedAt = validIso(provider.checkedAt);

      const readOnlyCredits = provider.resetCreditReadOnly === true;

      let grouped = flatByInstance.get(id);
      if (!grouped) {
        grouped = {
          id,
          name,
          driver,
          lab: classifyProviderLab({ driver, instanceId: id, displayName: name }),
          windows: [],
          checkedAt,
          unavailable: false,
          resetCredits,
          ...(readOnlyCredits ? { resetCreditReadOnly: true } : {}),
          externalUrl,
        };
        flatByInstance.set(id, grouped);
        parsed.push(grouped);
      } else {
        if (!grouped.driver && driver) grouped.driver = driver;
        if (!grouped.checkedAt && checkedAt) grouped.checkedAt = checkedAt;
        if (readOnlyCredits) grouped.resetCreditReadOnly = true;
        if (!grouped.externalUrl && externalUrl) grouped.externalUrl = externalUrl;
        if (resetCredits !== null && (grouped.resetCredits === null || resetCredits > grouped.resetCredits)) {
          grouped.resetCredits = resetCredits;
        }
      }

      if (Number.isFinite(rawPct) && rawPct >= 0 && rawPct <= 100) {
        const winName = typeof provider.window === "string" && provider.window.trim() ? provider.window.trim() : "weekly";
        const rawDays = typeof provider.windowDays === "number"
          ? provider.windowDays
          : typeof provider.periodDays === "number"
            ? provider.periodDays
            : Number.NaN;
        const windowDays = Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 90 ? rawDays : null;
        const kind = classifyWindowKind(winName, winName, windowDays);
        // When `t3-extended-rpc.mts` defaults missing window names to `"usage"`, treat it as weekly.
        const effectiveKind: ProviderWindowKind = kind === "other" && winName.toLowerCase() === "usage" ? "weekly" : kind;
        grouped.windows.push({
          id: winName.toLowerCase(),
          label: winName,
          kind: effectiveKind,
          usedPercent: round2(rawPct),
          resetsAt: validIso(provider.resetsAt),
          startsAt: validIso(provider.startsAt),
          windowDays,
        });
      }
      continue;
    }

    const id = (typeof provider.instanceId === "string" && provider.instanceId.trim())
      || (typeof provider.id === "string" && provider.id.trim())
      || "";
    const name = (typeof provider.displayName === "string" && provider.displayName.trim())
      || (typeof provider.name === "string" && provider.name.trim())
      || id;
    if (!id || !name) continue;

    const limits = isRecord(provider.usageLimits)
      ? provider.usageLimits
      : isRecord(provider.limits)
        ? provider.limits
        : Array.isArray(provider.windows)
          ? provider
          : null;
    if (!limits) continue;

    const rawWindows = Array.isArray(limits.windows) ? limits.windows : [];
    const windows: ProviderLimitWindow[] = [];
    for (const rawWindow of rawWindows) {
      if (!isRecord(rawWindow)) continue;
      const winId = typeof rawWindow.id === "string" && rawWindow.id.trim() ? rawWindow.id.trim() : "";
      const winLabel = typeof rawWindow.label === "string" && rawWindow.label.trim() ? rawWindow.label.trim() : winId;
      const rawPct = readWindowPercent(rawWindow);
      if (!winId || !winLabel || !Number.isFinite(rawPct) || rawPct < 0 || rawPct > 100) continue;

      const rawDays = typeof rawWindow.windowDays === "number"
        ? rawWindow.windowDays
        : typeof rawWindow.periodDays === "number"
          ? rawWindow.periodDays
          : Number.NaN;
      const validDays = Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 90 ? rawDays : null;
      const windowDays = validDays ?? windowDaysFromDurationMins(rawWindow.windowDurationMins);

      windows.push({
        id: winId,
        label: winLabel,
        kind: isProviderWindowKind(rawWindow.kind) ? rawWindow.kind : classifyWindowKind(winId, winLabel, windowDays),
        usedPercent: round2(rawPct),
        resetsAt: validIso(rawWindow.resetsAt),
        startsAt: validIso(rawWindow.startsAt),
        windowDays,
      });
    }

    const driver = typeof provider.driver === "string"
      ? provider.driver.trim()
      : typeof provider.kind === "string"
        ? provider.kind.trim()
        : "";
    const externalUrl = readExternalUrl(limits) ?? readExternalUrl(provider);
    const resetCredits = readResetCredits(limits) ?? readResetCredits(provider);
    const resetCreditReadOnly = provider.resetCreditReadOnly === true || limits.resetCreditReadOnly === true;
    const unavailableInfo = readUnavailable(limits);

    parsed.push({
      id,
      name,
      driver,
      lab: classifyProviderLab({ driver, instanceId: id, displayName: name }),
      windows,
      checkedAt: validIso(limits.checkedAt),
      unavailable: unavailableInfo.unavailable,
      ...(unavailableInfo.reason ? { unavailableReason: unavailableInfo.reason } : {}),
      resetCredits,
      ...(resetCreditReadOnly ? { resetCreditReadOnly: true } : {}),
      externalUrl,
    });
  }

  return parsed;
}

function providerConfigMetadata(config: unknown): {
  disabled: Set<string>;
  metaById: Map<string, { name: string; driver: string }>;
} {
  const disabled = new Set<string>();
  const metaById = new Map<string, { name: string; driver: string }>();
  const rawProviders = isRecord(config) && Array.isArray(config.providers)
    ? config.providers.filter(isRecord)
    : Array.isArray(config)
      ? config.filter(isRecord)
      : [];
  for (const p of rawProviders) {
    const id = (typeof p.instanceId === "string" && p.instanceId.trim())
      || (typeof p.id === "string" && p.id.trim())
      || "";
    if (!id) continue;
    if (p.enabled === false) {
      disabled.add(id);
      continue;
    }
    const name = (typeof p.displayName === "string" && p.displayName.trim())
      || (typeof p.name === "string" && p.name.trim())
      || "";
    const driver = typeof p.driver === "string"
      ? p.driver.trim()
      : typeof p.kind === "string"
        ? p.kind.trim()
        : "";
    if (name || driver) metaById.set(id, { name, driver });
  }
  return { disabled, metaById };
}

/**
 * Merge fresh provider limits (e.g. `server.getProviderUsageLimits`) with provider config metadata
 * (e.g. `server.getConfig().providers`), keeping fresh quotas & reset credits while preserving
 * `driver`, `externalUrl`, `checkedAt`, `unavailable` providers, and extra windows.
 */
export function mergeProviderUsageLimits(
  primary: readonly ParsedProviderLimit[],
  secondary: readonly ParsedProviderLimit[],
  disabledIds?: ReadonlySet<string>,
  configMetaById?: ReadonlyMap<string, { name: string; driver: string }>,
): ParsedProviderLimit[] {
  const secondaryById = new Map(secondary.map((p) => [p.id, p]));
  const seen = new Set<string>();
  const merged: ParsedProviderLimit[] = [];

  for (const p of primary) {
    if (disabledIds?.has(p.id)) continue;
    seen.add(p.id);
    const meta = secondaryById.get(p.id);
    const cfg = configMetaById?.get(p.id);
    if (!meta) {
      if (!cfg) {
        merged.push(p);
        continue;
      }
      const driver = p.driver || cfg.driver;
      const name = cfg.name || p.name;
      merged.push({
        ...p,
        name,
        driver,
        lab: classifyProviderLab({ driver, instanceId: p.id, displayName: name }),
      });
      continue;
    }

    const windows: ProviderLimitWindow[] = [];
    const usedSecondary = new Set<number>();
    const primaryKindCounts = new Map<ProviderWindowKind, number>();
    for (const win of p.windows) primaryKindCounts.set(win.kind, (primaryKindCounts.get(win.kind) ?? 0) + 1);
    const secondaryKindCounts = new Map<ProviderWindowKind, number>();
    for (const win of meta.windows) secondaryKindCounts.set(win.kind, (secondaryKindCounts.get(win.kind) ?? 0) + 1);

    // Windows pair by exact normalized id first. A kind pairs them only when that kind is unique
    // on both sides (a flat "weekly" record against a single config weekly); ambiguous kinds
    // stay as separate windows instead of overwriting each other.
    const takeSecondary = (match: (candidate: ProviderLimitWindow) => boolean): ProviderLimitWindow | undefined => {
      const index = meta.windows.findIndex((candidate, candidateIndex) => !usedSecondary.has(candidateIndex) && match(candidate));
      if (index < 0) return undefined;
      usedSecondary.add(index);
      return meta.windows[index];
    };

    // Pass 1: pair every window that has an exact normalized id match so an earlier kind fallback
    // can never steal a config window that belongs to a later primary window by exact id.
    const matchedSecondary: Array<ProviderLimitWindow | undefined> = p.windows.map((win) => {
      const normalizedId = win.id.trim().toLowerCase();
      return normalizedId
        ? takeSecondary((candidate) => candidate.id.trim().toLowerCase() === normalizedId)
        : undefined;
    });

    // Pass 2: pair remaining unmatched windows by kind only when that kind is unique on both sides.
    for (let i = 0; i < p.windows.length; i++) {
      if (matchedSecondary[i]) continue;
      const win = p.windows[i]!;
      if (win.kind !== "other" && primaryKindCounts.get(win.kind) === 1 && secondaryKindCounts.get(win.kind) === 1) {
        matchedSecondary[i] = takeSecondary((candidate) => candidate.kind === win.kind);
      }
    }

    for (let i = 0; i < p.windows.length; i++) {
      const win = p.windows[i]!;
      const fallback = matchedSecondary[i];
      windows.push({
        id: fallback?.id || win.id,
        label: fallback && win.label.trim().toLowerCase() === win.id.trim().toLowerCase() ? fallback.label : win.label,
        kind: win.kind !== "other" ? win.kind : (fallback?.kind ?? "other"),
        usedPercent: win.usedPercent,
        resetsAt: win.resetsAt ?? fallback?.resetsAt ?? null,
        startsAt: win.startsAt ?? fallback?.startsAt ?? null,
        windowDays: win.windowDays ?? fallback?.windowDays ?? null,
      });
    }
    meta.windows.forEach((win, index) => {
      if (!usedSecondary.has(index)) windows.push(win);
    });

    const driver = p.driver || meta.driver || cfg?.driver || "";
    const name = meta.name || cfg?.name || p.name;
    const resetCredits = p.resetCredits !== null && (p.resetCredits > 0 || meta.resetCredits === null)
      ? p.resetCredits
      : meta.resetCredits;
    merged.push({
      id: p.id,
      name,
      driver,
      lab: classifyProviderLab({ driver, instanceId: p.id, displayName: name }),
      windows,
      checkedAt: p.checkedAt ?? meta.checkedAt,
      unavailable: windows.length > 0 ? false : (p.unavailable || meta.unavailable),
      ...(meta.unavailableReason && windows.length === 0 ? { unavailableReason: meta.unavailableReason } : {}),
      resetCredits,
      ...(p.resetCreditReadOnly === true || meta.resetCreditReadOnly === true ? { resetCreditReadOnly: true } : {}),
      externalUrl: p.externalUrl ?? meta.externalUrl,
    });
  }

  for (const meta of secondary) {
    if (seen.has(meta.id) || disabledIds?.has(meta.id)) continue;
    merged.push(meta);
  }

  return merged;
}

/** Whether a `server.getConfig()` answer is a config at all: an object with a provider list, which may be empty. */
export const isProviderConfig = (value: unknown): value is Record<string, unknown> & { providers: unknown[] } =>
  isRecord(value) && Array.isArray(value.providers);

/** Merge already-parsed provider limits with a raw `server.getConfig()` / `providerStatuses` payload. */
export function mergeProviderUsageWithConfig(
  primary: readonly ParsedProviderLimit[],
  rawConfig: unknown,
): ParsedProviderLimit[] {
  if (!rawConfig) return [...primary];
  const { disabled, metaById } = providerConfigMetadata(rawConfig);
  const fromConfig = parseProviderRecordList(extractRawProviders(rawConfig));
  return mergeProviderUsageLimits(primary, fromConfig, disabled, metaById);
}

/**
 * Parse T3 Code's provider usage limits from any supported shape:
 * - `server.getConfig()` response (`{ providers: [{ instanceId, driver, displayName, usageLimits }] }`)
 * - `providerStatuses` stream payload (`{ providers: [...] }`)
 * - `server.getProviderUsageLimits` / `t3ExtendedRpc.usageLimits()` (`ProviderUsageLimit[]` or `{ limits: [...] }`)
 * - Combined `{ limits: [...], config: { providers: [...] } }` or `{ limits: [...], providers: [...] }`
 * - Direct `{ providerUsageLimits: [...] | Record<...> }` or pre-parsed `ParsedProviderLimit[]`.
 * Never throws on malformed or older/newer T3 payloads.
 */
export function parseProviderUsageLimits(input: unknown): ParsedProviderLimit[] {
  if (!input) return [];

  // Combined payload containing BOTH `limits` (from `server.getProviderUsageLimits`) and `config`/`providers`.
  if (isRecord(input) && Array.isArray(input.limits) && (Array.isArray(input.providers) || (isRecord(input.config) && Array.isArray(input.config.providers)))) {
    const configSource = isRecord(input.config) ? input.config : input;
    const fromLimits = parseProviderRecordList(input.limits.filter(isRecord));
    return mergeProviderUsageWithConfig(fromLimits, configSource);
  }

  return parseProviderRecordList(extractRawProviders(input));
}

/** Strip redundant period words from a window label so qualifier suffixes ("Weekly · Fable") stay readable. */
export function providerWindowRowLabel(providerName: string, windowLabel: string): string {
  const extra = windowLabel
    .split("·")
    .map((part) => part.replace(/\b(this|current|rolling|session|weekly|week|monthly|month|daily|day|hourly|hour|\d+-hour|\d+h)\b/gi, "").trim())
    .filter(Boolean)
    .join(" · ");
  return extra ? `${providerName} · ${extra}` : providerName;
}

/** Group normalized provider limit windows into Session, Weekly, and per-provider cards. */
export function groupProviderLimits(providers: readonly ParsedProviderLimit[]): ProviderLimitGroup[] {
  const session: ProviderLimitGroupRow[] = [];
  const weekly: ProviderLimitGroupRow[] = [];
  const others = new Map<string, ProviderLimitGroupRow[]>();

  for (const provider of providers) {
    if (provider.unavailable) continue;
    for (const win of provider.windows) {
      const row: ProviderLimitGroupRow = {
        providerId: provider.id,
        provider: providerWindowRowLabel(provider.name, win.label),
        driver: provider.driver || inferDriverForLab(provider.lab),
        lab: provider.lab,
        windowId: win.id,
        windowLabel: win.label,
        windowKind: win.kind,
        usedPercent: win.usedPercent,
        resetsAt: win.resetsAt,
        warning: isUsageWarning(win.usedPercent),
      };
      if (win.kind === "session") session.push(row);
      else if (win.kind === "weekly") weekly.push(row);
      else {
        const list = others.get(provider.name) ?? [];
        list.push(row);
        others.set(provider.name, list);
      }
    }
  }

  const cards: ProviderLimitGroup[] = [];
  if (session.length) cards.push({ title: "Session limits", kind: "session", rows: session });
  if (weekly.length) cards.push({ title: "Weekly limits", kind: "weekly", rows: weekly });
  for (const [providerName, rows] of others) cards.push({ title: `${providerName} limits`, kind: "provider", providerName, rows });
  return cards;
}
