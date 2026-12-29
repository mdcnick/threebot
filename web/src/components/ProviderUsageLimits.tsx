// Settings → Models reads the same cached dashboard as Usage, which supplies its providers directly.
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { useFormat, useT } from "../i18n";
import { currentT3Features, noteFeature } from "../lib/t3Extensions";
import {
  consumeProviderResetCredit,
  countdownParts,
  describeQuotaWindow,
  formatCountdown,
  groupProviderLimitsByAccount,
  inferDriverForLab,
  loadNormalizedProviderLimits,
  subscribeUsageDashboardInvalidation,
  type ParsedProviderLimit,
  type ProviderAccountLimitWindow,
  type QuotaWindowDescription,
  type ResetCreditResult,
  type UsageLabFilter,
} from "../lib/usageApi";
import { percentLeftText, quotaAriaText, quotaStatusText, quotaVisibleText, resetLabel } from "../lib/usageLabels";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { Pill } from "./ui";

export { formatCountdown };

const quotaMeterValue = (description: QuotaWindowDescription): number =>
  description.isSubOnePercent ? 1 : description.remainingPercent;

const quotaWarn = (description: QuotaWindowDescription): boolean =>
  !description.stale && (description.level === "low" || description.exhausted);

const quotaFillColor = (description: QuotaWindowDescription): string =>
  description.stale
    ? "var(--fg-faint)"
    : description.exhausted
      ? "var(--danger)"
      : description.level === "low"
        ? "var(--usage-warn)"
        : "var(--accent)";

const quotaStatusColor = (description: QuotaWindowDescription): string =>
  description.exhausted ? "var(--danger)" : "var(--usage-warn)";

export type ProviderUsageLimitsProps = {
  /** Pre-normalized providers from `UsageDashboardResponse`. When supplied, performs zero network fetches. */
  providers?: readonly ParsedProviderLimit[];
  /** Optional AI lab filter (defaults to `"all"`). */
  lab?: UsageLabFilter;
  /** Compact inline view for Settings → Models (`true`), or grouped cards + notes for Settings → Usage (`false`). */
  compact?: boolean;
  /** Optional custom reset-credit handler (e.g. parent `UsagePanel` refreshing the full dashboard). */
  onResetCredit?: (instanceId: string) => Promise<ResetCreditResult | void>;
  /** Standalone refresh interval in ms (defaults to `60_000`; `0` disables polling). */
  refreshMs?: number;
  /** Clock override for deterministic countdowns and tests. */
  now?: () => number;
  /** Optional custom loader for standalone mode (primarily for tests). */
  loadProviders?: (options?: { refresh?: boolean }) => Promise<{ supported: boolean; providers: ParsedProviderLimit[] }>;
};

export function ProviderUsageLimits({
  providers: suppliedProviders,
  lab = "all",
  compact = true,
  onResetCredit,
  refreshMs = 60_000,
  now = () => Date.now(),
  loadProviders = loadNormalizedProviderLimits,
}: ProviderUsageLimitsProps = {}) {
  const t = useT();
  const { formatNumber, formatDate } = useFormat();
  const [loadedProviders, setLoadedProviders] = useState<ParsedProviderLimit[] | null>(null);
  const [, setTick] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [groupOpenOverrides, setGroupOpenOverrides] = useState<Record<string, boolean>>({});
  const resettingOwnRef = useRef(false);
  const [creditUnsupported, setCreditUnsupported] = useState(
    () => currentT3Features().consumeResetCredit === "unsupported",
  );
  const resetCreditUnsupported = creditUnsupported || currentT3Features().consumeResetCredit === "unsupported";

  const providers = suppliedProviders !== undefined ? suppliedProviders : loadedProviders;

  // Standalone fetch mode (Settings → Models): reads the shared normalized dashboard cache once and polls gently.
  useEffect(() => {
    if (suppliedProviders !== undefined) return;
    let live = true;
    let reloadTimer: ReturnType<typeof setInterval> | null = null;
    const stopReload = () => {
      if (reloadTimer) {
        clearInterval(reloadTimer);
        reloadTimer = null;
      }
    };
    const load = (refresh = false) =>
      loadProviders({ refresh }).then(
        (answer) => {
          if (!live) return;
          if (!answer.supported) {
            setLoadedProviders(null);
            stopReload();
            return;
          }
          setLoadedProviders(answer.providers);
        },
        () => {},
      );

    void load(false);
    if (refreshMs > 0) {
      reloadTimer = setInterval(() => void load(false), refreshMs);
    }
    const unsub = subscribeUsageDashboardInvalidation(() => {
      if (resettingOwnRef.current) return;
      void load(true);
    });
    return () => {
      live = false;
      stopReload();
      unsub();
    };
  }, [suppliedProviders, refreshMs, loadProviders]);

  const visibleProviders = useMemo(() => {
    if (!providers) return [];
    if (lab === "all") return [...providers];
    return providers.filter((p) => p.lab === lab);
  }, [providers, lab]);

  const hasAnyResetTimer = useMemo(
    () => visibleProviders.some((p) => !p.unavailable && p.windows.some((w) => w.resetsAt !== null)),
    [visibleProviders],
  );

  // Tick countdown labels every 30s only while at least one window has a reset timestamp.
  useEffect(() => {
    if (!hasAnyResetTimer) return;
    const timer = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => clearInterval(timer);
  }, [hasAnyResetTimer]);

  const handleReset = async (instanceId: string) => {
    setBusy(instanceId);
    setMessage(null);
    resettingOwnRef.current = true;
    try {
      const result = onResetCredit
        ? await onResetCredit(instanceId)
        : await consumeProviderResetCredit(instanceId);
      if (result && typeof result === "object") {
        if ("unsupported" in result && result.unsupported) {
          noteFeature("consumeResetCredit", "unsupported");
          setCreditUnsupported(true);
        }
        if ("message" in result && typeof result.message === "string") {
          setMessage(result.message);
        } else {
          setMessage(t("settings.usage.limitResetDone"));
        }
      } else {
        setMessage(t("settings.usage.limitResetDone"));
      }
      if (suppliedProviders === undefined && !(result && typeof result === "object" && "unsupported" in result && result.unsupported)) {
        const refreshed = await loadProviders({ refresh: true });
        if (refreshed.supported) setLoadedProviders(refreshed.providers);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : t("settings.usage.resetFailed"));
    } finally {
      resettingOwnRef.current = false;
      setBusy(null);
    }
  };

  const activeProviders = useMemo(
    () => visibleProviders.filter((p) => !p.unavailable && p.windows.length > 0),
    [visibleProviders],
  );

  const currentNow = now();

  const creditControl = (provider: ParsedProviderLimit) =>
    resetCreditUnsupported || provider.resetCreditReadOnly ? (
      <span>{t("settings.usage.resetCredits", { count: provider.resetCredits ?? 0 })}</span>
    ) : (
      <Pill
        variant="soft"
        data-reset-credit={provider.id}
        disabled={busy !== null}
        onClick={() => void handleReset(provider.id)}
      >
        {busy === provider.id
          ? t("settings.usage.resetting")
          : t("settings.usage.useResetCredit", { count: provider.resetCredits ?? 0 })}
      </Pill>
    );

  // ---------- Compact mode (Settings → Models) ----------
  if (compact) {
    if (!activeProviders.length) return null;
    return (
      <section aria-label={t("settings.usage.limitsAria")} data-provider-limits="compact" className="space-y-3">
        {activeProviders.map((provider) => {
          const driver = provider.driver || inferDriverForLab(provider.lab);
          const hasCredit = provider.resetCredits !== null && provider.resetCredits > 0;
          return (
            <div key={provider.id} data-limit={provider.id} className="space-y-2">
              {provider.windows.map((win) => {
                const description = describeQuotaWindow(win, currentNow);
                if (!description) return null;
                const warn = quotaWarn(description);
                const status = quotaStatusText(description, t);
                const resetMs = !description.stale && win.resetsAt ? Date.parse(win.resetsAt) - currentNow : null;
                const resetParts = resetMs === null ? [] : countdownParts(resetMs);
                return (
                  <div key={`${provider.id}-${win.id}`} data-limit-window={`${provider.id}:${win.id}`}>
                    {/* The account and window wrap rather than truncate; the details take their own line when they don't fit. */}
                    <div className="usage-line-head">
                      <span className="usage-line-who" data-usage-account={provider.name} title={`${provider.name} · ${win.label}`}>
                        <ProviderInstanceIcon driver={driver} displayName={provider.name} className="usage-line-icon" iconClassName="size-3.5" />
                        <span className="usage-line-label">
                          <span className="usage-line-name">{provider.name}</span>{" "}
                          <span className="usage-line-window">· {win.label}</span>
                        </span>
                      </span>
                      <span className="usage-line-stats" data-usage-summary="true" data-usage-level={description.level} data-usage-stale={description.stale ? "true" : "false"}>
                        <span>{description.stale ? quotaVisibleText(description, t) : percentLeftText(description, t)}</span>
                        {status && (
                          <span data-usage-warning="true" className="font-medium" style={{ color: quotaStatusColor(description) }}>
                            {status}
                          </span>
                        )}
                        {resetMs !== null && (
                          <span data-usage-reset="true">
                            {resetLabel(resetParts, formatNumber, t)}
                          </span>
                        )}
                      </span>
                    </div>
                    <div
                      className="mt-1 h-2 overflow-hidden rounded-full bg-pill-soft"
                      role="meter"
                      aria-label={`${provider.name} ${win.label}`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={quotaMeterValue(description)}
                      aria-valuetext={quotaAriaText(description, t)}
                      data-usage-warning={warn ? "true" : "false"}
                      data-usage-level={description.level}
                      data-usage-stale={description.stale ? "true" : "false"}
                    >
                      <div
                        className="h-full rounded-full transition-all duration-200"
                        style={{
                          width: `${description.fillPercent}%`,
                          backgroundColor: quotaFillColor(description),
                        }}
                      />
                    </div>
                  </div>
                );
              })}

              {(hasCredit || provider.externalUrl) && (
                <div className="flex flex-wrap items-center gap-2.5 pt-0.5 text-[12.5px] text-muted">
                  {hasCredit && creditControl(provider)}
                  {provider.externalUrl && (
                    <a
                      href={provider.externalUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-fg underline underline-offset-2"
                    >
                      {t("settings.usage.manageUsage")} ↗
                    </a>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {message && <p className="text-[12.5px] text-muted" role="status">{message}</p>}
      </section>
    );
  }

  // ---------- Full grouped mode (Settings → Usage) ----------
  const groups = groupProviderLimitsByAccount(visibleProviders, currentNow);
  const collapsible = visibleProviders.length >= 5;
  const checkedAt = visibleProviders
    .map((p) => p.checkedAt)
    .filter((at): at is string => Boolean(at && Number.isFinite(Date.parse(at))))
    .sort()[0] ?? null;

  const renderWindow = (provider: ParsedProviderLimit, entry: ProviderAccountLimitWindow) => {
    const { window: win, description } = entry;
    const warn = quotaWarn(description);
    const status = quotaStatusText(description, t);
    const resetMs = !description.stale && win.resetsAt ? Date.parse(win.resetsAt) - currentNow : null;
    const resetParts = resetMs === null ? [] : countdownParts(resetMs);
    return (
      <div key={`${provider.id}:${win.id}`} className="usage-prov-row" data-limit-row={`${provider.id}:${win.id}`} data-limit-window={`${provider.id}:${win.id}`}>
        <div className="usage-line-head">
          <span className="usage-line-who" title={`${provider.name} · ${win.label}`}>
            <span className="usage-line-label">
              <span className="usage-line-window-name">{win.label}</span>
            </span>
          </span>
          <span className="usage-line-stats" data-usage-summary="true" data-usage-level={description.level} data-usage-stale={description.stale ? "true" : "false"}>
            <span>{description.stale ? quotaVisibleText(description, t) : percentLeftText(description, t)}</span>
            {status && (
              <span data-usage-warning="true" data-usage-level={description.level} className="font-medium" style={{ color: quotaStatusColor(description) }}>
                {status}
              </span>
            )}
            {resetMs !== null && win.resetsAt && (
              <span data-usage-reset="true" title={formatDate(win.resetsAt, { dateStyle: "medium", timeStyle: "short" })}>
                {resetLabel(resetParts, formatNumber, t)}
              </span>
            )}
          </span>
        </div>
        <div
          className={clsx("usage-bar", warn && "usage-bar-warn", description.stale && "usage-bar-stale")}
          role="meter"
          aria-label={`${provider.name} ${win.label}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={quotaMeterValue(description)}
          aria-valuetext={quotaAriaText(description, t)}
          data-usage-warning={warn ? "true" : "false"}
          data-usage-level={description.level}
          data-usage-stale={description.stale ? "true" : "false"}
        >
          <i style={{ width: `${description.fillPercent}%`, backgroundColor: quotaFillColor(description) }} />
        </div>
      </div>
    );
  };

  return (
    <div data-provider-limits="full">
      {groups.length > 0 ? (
        <div className="usage-cards usage-provider-groups">
          {groups.map((group, groupIndex) => {
            const defaultOpen = groupIndex === 0 || group.needsAttention;
            const open = groupOpenOverrides[group.driver] ?? defaultOpen;
            const shown = !collapsible || open;
            const contentId = `usage-provider-group-${group.driver.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
            const summary = collapsible ? (
              <span className="usage-group-summary">
                {t("settings.usage.accountsCount", { count: group.accountCount })}
                {group.needsAttention && <> · {t("settings.usage.needsAttention")}</>}
              </span>
            ) : null;
            const heading = collapsible ? (
              <h3 className="usage-group-heading">
                <button
                  type="button"
                  className="usage-group-toggle"
                  data-provider-group-toggle={group.driver}
                  aria-expanded={open}
                  aria-controls={contentId}
                  onClick={() => setGroupOpenOverrides((prev) => ({ ...prev, [group.driver]: !open }))}
                >
                  <span className="usage-group-chevron" aria-hidden="true">{open ? "▾" : "▸"}</span>
                  <span>{group.providerName}</span>
                </button>
                {summary}
              </h3>
            ) : (
              <h3>{group.providerName}</h3>
            );
            return (
              <section className="usage-card usage-provider-group" key={group.driver} data-provider-group={group.driver} data-needs-attention={group.needsAttention ? "true" : "false"}>
                {heading}
                <div id={contentId} className="usage-provider-accounts" hidden={!shown}>
                    {group.accounts.map(({ provider, windows }) => {
                      const driver = provider.driver || inferDriverForLab(provider.lab);
                      const hasCredit = provider.resetCredits !== null && provider.resetCredits > 0;
                      return (
                        <div key={provider.id} className="usage-provider-account" data-limit-account={provider.id}>
                          <div className="usage-account-head">
                            <span className="usage-tile" aria-hidden="true">
                              <ProviderInstanceIcon driver={driver} displayName={provider.name} iconClassName="size-4" />
                            </span>
                            <span className="usage-account-who">
                              <span className="usage-account-name" title={provider.name}>{provider.name}</span>
                              {provider.checkedAt && (
                                <span className="usage-account-updated">
                                  {t("settings.usage.updatedAt", { time: formatDate(provider.checkedAt, { dateStyle: "medium", timeStyle: "short" }) })}
                                </span>
                              )}
                            </span>
                          </div>
                          {windows.map((entry) => renderWindow(provider, entry))}
                          <div data-provider-note={provider.id} className="usage-account-note">
                            {provider.unavailable && <span>{t("settings.usage.noLimitsReported")}</span>}
                            {!provider.unavailable && windows.length === 0 && <span>{t("settings.usage.noWindows")}</span>}
                            {hasCredit && creditControl(provider)}
                            {provider.externalUrl && (
                              <a href={provider.externalUrl} target="_blank" rel="noreferrer">
                                {t("settings.usage.manageUsage")} ↗
                              </a>
                            )}
                          </div>
                        </div>
                      );
                    })}
                </div>
              </section>
            );
          })}
        </div>
      ) : (
        visibleProviders.length === 0 && <p className="usage-empty">{t("settings.usage.noProviderLimits")}</p>
      )}

      {(checkedAt || message) && (
        <div className="usage-notes" data-usage-notes="true">
          {checkedAt && <p>{t("settings.usage.updatedAt", { time: formatDate(checkedAt, { dateStyle: "medium", timeStyle: "short" }) })}</p>}
          {message && <p role="status" className="text-fg">{message}</p>}
        </div>
      )}
    </div>
  );
}
