import { formatDate } from "../../../shared/i18n/format.mts";
import type { Formatters, MessageKey, TranslateFn } from "../../../shared/i18n/types.mts";
import type { CountdownPart, QuotaWindowDescription, UsageLevel } from "../../../shared/usage.mts";

/** Ledger days are UTC dates. Provider reset timestamps use the dashboard's time zone. */
export function usageDay(value: string, locale: string, timeZone = "UTC"): string {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return "";
  try {
    return formatDate(ms, locale, { month: "short", day: "numeric", timeZone });
  } catch {
    return formatDate(ms, locale, { month: "short", day: "numeric", timeZone: "UTC" });
  }
}

/** Localized "% left" keys for one surface (`settings.usage.*` or `nav.*`). */
export type PercentLeftKeys = {
  percent: MessageKey;
  subOne: MessageKey;
  low: MessageKey;
  staleValue: MessageKey;
  awaiting: MessageKey;
};

export const SETTINGS_PERCENT_LEFT_KEYS: PercentLeftKeys = {
  percent: "settings.usage.percentLeft",
  subOne: "settings.usage.percentLeftSubOne",
  low: "settings.usage.low",
  staleValue: "settings.usage.lastReported",
  awaiting: "settings.usage.awaitingRefresh",
};

/** `58% left`, or `<1% left` when a positive remainder rounds below one percent. */
export function percentLeftText(description: QuotaWindowDescription, t: TranslateFn, keys: PercentLeftKeys = SETTINGS_PERCENT_LEFT_KEYS): string {
  return description.isSubOnePercent
    ? t(keys.subOne)
    : t(keys.percent, { percent: description.remainingPercent });
}

/** Visible status suffix for a live window: `Low` / `Limit reached`, never for ok or stale windows. */
export function quotaStatusText(description: QuotaWindowDescription, t: TranslateFn, keys: PercentLeftKeys = SETTINGS_PERCENT_LEFT_KEYS): string | null {
  if (description.stale) return null;
  if (description.level === "exhausted" || description.exhausted) return t("settings.usage.limitReached");
  if (description.level === "low") return t(keys.low);
  return null;
}

/** Full visible quota text, keeping the last reported value (neutral tone) once a window is stale. */
export function quotaVisibleText(description: QuotaWindowDescription, t: TranslateFn, keys: PercentLeftKeys = SETTINGS_PERCENT_LEFT_KEYS): string {
  const left = percentLeftText(description, t, keys);
  if (description.stale) return `${t(keys.staleValue, { value: left })} · ${t(keys.awaiting)}`;
  const status = quotaStatusText(description, t, keys);
  return status ? `${left} · ${status}` : left;
}

/** Screen-reader meter value text: the same facts without repeating the percentage in the label. */
export function quotaAriaText(description: QuotaWindowDescription, t: TranslateFn, keys: PercentLeftKeys = SETTINGS_PERCENT_LEFT_KEYS): string {
  const left = percentLeftText(description, t, keys);
  if (description.stale) return `${t(keys.staleValue, { value: left })}, ${t(keys.awaiting)}`;
  const status = quotaStatusText(description, t, keys);
  return status ? `${left}, ${status}` : left;
}

/** Accessible/tooltip detail for Sidebar and Settings: preserves stale context instead of reading 0% left as live. */
export function lowestUsageDetailTitle(
  match: { providerName: string; window: { label: string }; description: QuotaWindowDescription },
  t: TranslateFn,
  titleKey: MessageKey = "settings.usage.lowestDetail",
  keys: PercentLeftKeys = SETTINGS_PERCENT_LEFT_KEYS,
): string {
  return t(titleKey, {
    account: match.providerName,
    window: match.window.label,
    value: match.description.stale
      ? quotaVisibleText(match.description, t, keys)
      : percentLeftText(match.description, t, keys),
  });
}

export function levelLabel(level: UsageLevel, t: TranslateFn): string | null {
  if (level === "exhausted") return t("settings.usage.limitReached");
  if (level === "warning") return t("settings.usage.almostUsed");
  return null;
}

/** Phone rows use compact units. The dashboard and its tooltip use the largest whole unit. */
export function resetLabel(parts: CountdownPart[] | CountdownPart | null, formatNumber: Formatters["formatNumber"], t: TranslateFn): string {
  const compact = Array.isArray(parts);
  const units = compact ? parts : parts ? [parts] : [];
  if (!units.length) return t("settings.usage.resetsSoon");
  const time = units.map(({ value, unit }) => formatNumber(value, { style: "unit", unit, unitDisplay: compact ? "narrow" : "long" })).join(" ");
  return t("settings.usage.resetsIn", { time });
}
