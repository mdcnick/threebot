import { useCallback, useEffect, useRef, useState } from "react";
import {
  consumeProviderResetCredit,
  fetchUsageDashboard,
  formatTokens,
  subscribeUsageDashboardInvalidation,
  totalUsageTokens,
  type ResetCreditResult,
  type UsageAccount,
  type UsageAccountsSummary,
  type UsageDashboardResponse,
  type UsageLabFilter,
} from "../lib/usageApi";
import { useFormat, useT } from "../i18n";
import { ProviderUsageLimits } from "./ProviderUsageLimits";
import { usageDay } from "../lib/usageLabels";
import { UsageDashboardCard } from "./UsageDashboardCard";
import { Spinner } from "./ui";

/** T3's totals for every transcript on the computer, per account, so Bot use can be read against all use. */
function AccountTotals({ accounts }: { accounts: UsageAccountsSummary }) {
  const t = useT();
  const { locale } = useFormat();
  if (!accounts.available) {
    return (
      <p role="status" data-usage-accounts="unavailable" className="usage-empty">
        {t("settings.usage.totalsUnavailable")}
      </p>
    );
  }
  const rows = [...accounts.accounts].sort((a: UsageAccount, b: UsageAccount) => totalUsageTokens(b) - totalUsageTokens(a));
  const all = accounts.totalTokens;
  const unpriced = accounts.unpricedRecords;
  const rangeLabel = accounts.since && accounts.until
    ? ` (${t("settings.usage.dateRange", { from: usageDay(accounts.since, locale), to: usageDay(accounts.until, locale) })})`
    : "";
  return (
    <section className="usage-card" data-usage-accounts="ready">
      {!rows.length ? (
        <p className="usage-empty">{t("settings.usage.noRecords")}</p>
      ) : (
        <>
          {rows.map((a) => (
            <div className="usage-acct" key={a.account} data-usage-account={a.account}>
              <span className="usage-name">{a.account}</span>
              <span className="usage-vals">{t("settings.usage.tokens", { tokens: formatTokens(totalUsageTokens(a)) })}</span>
              <span className="usage-vals">≈ ${a.costUsd.toFixed(2)}</span>
            </div>
          ))}
          <p className="usage-accounts">
            {t("settings.usage.botShare", { bots: formatTokens(accounts.botTokens), all: formatTokens(all), range: rangeLabel })}{" "}
            {t("settings.usage.costNote", { unpriced })}
          </p>
        </>
      )}
    </section>
  );
}

export type UsagePanelProps = {
  /** Optional custom dashboard fetcher (primarily for tests; defaults to shared `fetchUsageDashboard`). */
  fetchDashboard?: (params: { lab: UsageLabFilter; days: number; refresh?: boolean }) => Promise<UsageDashboardResponse>;
  /** Optional custom reset-credit handler (primarily for tests; defaults to `consumeProviderResetCredit`). */
  onResetCredit?: (instanceId: string) => Promise<ResetCreditResult>;
  /** Clock override for deterministic countdowns in tests. */
  now?: () => number;
};

export function UsagePanel({
  fetchDashboard = fetchUsageDashboard,
  onResetCredit = consumeProviderResetCredit,
  now,
}: UsagePanelProps = {}) {
  const t = useT();
  const [range, setRange] = useState<7 | 30>(7);
  const [lab, setLab] = useState<UsageLabFilter>("all");
  const [dashboard, setDashboard] = useState<UsageDashboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reloadTick, setReloadTick] = useState(0);
  const forceRefreshRef = useRef(false);
  const resettingOwnRef = useRef(false);

  // Refresh when a reset credit is consumed from another Settings pane (e.g. Settings → Models).
  useEffect(() => subscribeUsageDashboardInvalidation(() => {
    if (resettingOwnRef.current) return;
    forceRefreshRef.current = true;
    setReloadTick((n) => n + 1);
  }), []);

  // Each response includes all labs. Switching tabs needs no further reads.
  useEffect(() => {
    let live = true;
    const refresh = forceRefreshRef.current;
    forceRefreshRef.current = false;
    setLoading(true);
    setError("");

    fetchDashboard({ lab: "all", days: range, refresh })
      .then((res) => {
        if (!live) return;
        setDashboard(res);
        setLoading(false);
      })
      .catch(() => {
        if (!live) return;
        setDashboard(null);
        setError("failed");
        setLoading(false);
      });

    return () => {
      live = false;
    };
  }, [range, reloadTick, fetchDashboard]);

  // Keep active lab filter valid when switching periods changes which labs have activity.
  useEffect(() => {
    if (!dashboard || lab === "all") return;
    if (!dashboard.labs.some((tab) => tab.id === lab) && !dashboard.views?.[lab]) {
      setLab(dashboard.activeLab);
    }
  }, [dashboard, lab]);

  const retry = useCallback(() => {
    forceRefreshRef.current = true;
    setReloadTick((n) => n + 1);
  }, []);

  const handleResetCredit = useCallback(async (instanceId: string) => {
    resettingOwnRef.current = true;
    try {
      const result = await onResetCredit(instanceId);
      if (!result.unsupported) {
        forceRefreshRef.current = true;
        setReloadTick((n) => n + 1);
      }
      return result;
    } finally {
      resettingOwnRef.current = false;
    }
  }, [onResetCredit]);

  return (
    <div className="usage-panel usage-page" data-usage-panel="unified">
      {!error && (
        <>
          <h2 className="usage-section-title">{t("settings.usage.providerLimitsTitle")}</h2>
          <p className="usage-section-sub">{t("settings.usage.providerLimitsSubtitle")}</p>
          {!dashboard ? (
            <Spinner />
          ) : (
            <ProviderUsageLimits
              providers={dashboard.providers}
              lab="all"
              compact={false}
              onResetCredit={handleResetCredit}
              now={now}
            />
          )}
        </>
      )}

      <h2 className="usage-section-title">{t("settings.usage.botUsageTitle")}</h2>
      <p className="usage-section-sub">{t("settings.usage.botUsageSubtitle")}</p>
      <UsageDashboardCard
        data={dashboard}
        loading={loading && !dashboard}
        error={error ? t("settings.usage.loadFailed") : ""}
        onRetry={retry}
        lab={lab}
        onLabChange={setLab}
        days={range}
        onDaysChange={(days) => {
          if (days !== range) {
            setDashboard(null);
            setLoading(true);
            setRange(days);
          }
        }}
      />

      {!error && dashboard && (
        <details className="mt-4 border-t border-line">
          <summary className="cursor-pointer py-3 text-[13.5px] font-medium text-fg">
            {t("settings.usage.accounts")}
            {dashboard.accounts.available && <span className="ms-2 text-muted tabular-nums">{formatTokens(dashboard.accounts.totalTokens)}</span>}
          </summary>
          <AccountTotals accounts={dashboard.accounts} />
        </details>
      )}
    </div>
  );
}
