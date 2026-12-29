// Account status, availability, sign-in and truthful quota UI shared by both model pickers.
import clsx from "clsx";
import { RefreshCw } from "lucide-react";
import { useId, useState, type HTMLAttributes } from "react";
import type { TranslateFn } from "../i18n";
import { FEATURED_ACCOUNTS, OTHER_ACCOUNTS } from "../lib/firstRun";
import {
  type AccountQuotaSummary,
  type AccountQuotaWindowSummary,
  type ProviderAccountMeta,
  type ProviderAvailability,
} from "../lib/modelPicker";
import type { Provider } from "../lib/types";
import { formatCountdown } from "../lib/usageApi";
import { ProviderConnect } from "./AddProviderButton";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { Modal, Pill, Spinner } from "./ui";

export function availabilityLabel(
  availability: ProviderAvailability,
  t: TranslateFn,
  short = false,
): string {
  if (availability === "ready") return t("modelPicker.statusReady");
  if (availability === "sign-in") return short ? t("modelPicker.statusSignInShort") : t("modelPicker.statusSignIn");
  if (availability === "disabled") return t("modelPicker.statusDisabled");
  return t("modelPicker.statusUnavailable");
}

export function AvailabilityPill({ availability, t, short, ...rest }: {
  availability: ProviderAvailability;
  t: TranslateFn;
  short?: boolean;
} & HTMLAttributes<HTMLSpanElement>) {
  return <span className={clsx("model-availability-pill", `is-${availability}`)} {...rest}>{availabilityLabel(availability, t, short)}</span>;
}

export const quotaTone = (window: Pick<AccountQuotaWindowSummary, "exhausted" | "stale" | "warning"> | undefined) =>
  !window || window.stale ? "" : window.exhausted ? "is-exhausted" : window.warning ? "is-warn" : "";

function formatQuotaRemainingText(window: AccountQuotaWindowSummary, t: TranslateFn): string {
  return window.isSubOnePercent
    ? t("modelPicker.quotaSubOneLeft")
    : t("modelPicker.quotaLeft", { percent: window.remainingPercent });
}

function formatLastReportedText(window: AccountQuotaWindowSummary, t: TranslateFn): string {
  return window.isSubOnePercent
    ? t("modelPicker.lastReportedSubOneLeft")
    : t("modelPicker.lastReportedLeft", { percent: window.remainingPercent });
}

function formatQuotaStateText(window: AccountQuotaWindowSummary, t: TranslateFn): string | null {
  if (window.stale) return t("modelPicker.awaitingRefresh");
  if (window.exhausted) return t("modelPicker.quotaLimitReached");
  if (window.warning) return t("modelPicker.quotaLow");
  return null;
}

function formatQuotaMeterValueText(window: AccountQuotaWindowSummary, t: TranslateFn): string {
  return window.stale
    ? `${formatLastReportedText(window, t)} · ${t("modelPicker.awaitingRefresh")}`
    : formatQuotaRemainingText(window, t);
}

export function formatQuotaWindowText(window: AccountQuotaWindowSummary, t: TranslateFn): string {
  const parts = [window.stale ? formatLastReportedText(window, t) : formatQuotaRemainingText(window, t)];
  const stateText = formatQuotaStateText(window, t);
  if (stateText) parts.push(stateText);
  const resetText = formatResetCountdown(window, t);
  if (resetText) parts.push(resetText);
  return parts.join(" · ");
}

export function formatResetCountdown(window: AccountQuotaWindowSummary, t: TranslateFn): string | null {
  if (window.stale || window.resetMs === null || window.resetMs <= 0) return null;
  return t("modelPicker.resetsIn", { time: formatCountdown(window.resetMs) });
}

export function providerTabAriaLabel(
  meta: ProviderAccountMeta,
  quota: AccountQuotaSummary | undefined,
  t: TranslateFn,
): string {
  const parts = [meta.tabLabel];
  if (meta.identityDetail) parts.push(meta.identityDetail);
  if (meta.availability !== "ready") {
    parts.push(availabilityLabel(meta.availability, t));
  } else if (quota) {
    const { primary } = quota;
    parts.push(primary.stale
      ? `${primary.label}: ${formatLastReportedText(primary, t)} · ${t("modelPicker.awaitingRefresh")}`
      : `${primary.label}: ${formatQuotaWindowText(primary, t)}`);
  }
  return parts.join(", ");
}

export function shouldShowAccountBanner(
  provider: Provider | undefined,
  meta: ProviderAccountMeta | undefined,
  quota: AccountQuotaSummary | undefined,
): boolean {
  if (!provider || !meta) return false;
  return (
    meta.hasSiblingAccounts
    || meta.identityDetail !== null
    || meta.availability !== "ready"
    || Boolean(quota)
  );
}

function nonReadyMessage(
  provider: Provider,
  availability: ProviderAvailability,
  isRemote: boolean,
  hasCustomSignIn: boolean,
  t: TranslateFn,
): string {
  const custom = provider.message?.trim();
  if (custom) return custom;
  if (availability === "sign-in") {
    return isRemote && !hasCustomSignIn ? t("modelPicker.signInRemoteHint") : t("modelPicker.signInNeededHint");
  }
  if (availability === "disabled") return t("modelPicker.disabledHint");
  return t("modelPicker.unavailableHint");
}

function QuotaMeter({ meta, window: win, t }: { meta: ProviderAccountMeta; window: AccountQuotaWindowSummary; t: TranslateFn }) {
  return (
    <div
      className={clsx("model-quota-meter", quotaTone(win), win.stale && "is-stale")}
      role="meter"
      aria-label={t("modelPicker.quotaMeterAria", { account: meta.tabLabel, window: win.label })}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={win.remainingPercent}
      aria-valuetext={formatQuotaMeterValueText(win, t)}
      data-usage-warning={win.warning ? "true" : "false"}
    >
      <i style={{ width: `${win.fillPercent}%` }} />
    </div>
  );
}

function QuotaWindowRow({ provider, meta, window: win, t }: { provider: Provider; meta: ProviderAccountMeta; window: AccountQuotaWindowSummary; t: TranslateFn }) {
  return (
    <div data-quota-window={`${provider.instanceId}:${win.id}`} className="model-quota-window">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-[11.5px]">
        <span className="model-quota-window-label text-muted">{win.label}</span>
        <span className={clsx("model-quota-text shrink-0", quotaTone(win))}>{formatQuotaWindowText(win, t)}</span>
      </div>
      <QuotaMeter meta={meta} window={win} t={t} />
    </div>
  );
}

/** Compact account identity, availability, sign-in action, and real quota remaining/reset banner. */
export function ProviderAccountBanner({
  provider,
  meta,
  quota,
  isRemote,
  compact = false,
  className,
  refreshing = false,
  onSignIn,
  onRefresh,
  t,
}: {
  provider: Provider;
  meta: ProviderAccountMeta;
  quota: AccountQuotaSummary | undefined;
  isRemote: boolean;
  compact?: boolean;
  className?: string;
  refreshing?: boolean;
  onSignIn?: (provider: Provider) => void;
  onRefresh?: () => void;
  t: TranslateFn;
}) {
  const isReady = meta.availability === "ready";
  const canSignIn = meta.availability === "sign-in" && (!isRemote || Boolean(onSignIn));
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const primary = quota?.primary;
  const showStrip = compact && isReady && Boolean(quota && primary);

  return (
    <div
      className={clsx("model-account-banner shrink-0 space-y-2", compact && "is-compact", className)}
      data-account-banner={provider.instanceId}
      data-availability={meta.availability}
    >
      <div className="flex items-start gap-2">
        <ProviderInstanceIcon
          driver={provider.driver}
          displayName={meta.displayName}
          className={clsx("mt-0.5 shrink-0 text-muted", compact ? "size-4" : "size-[18px]")}
          iconClassName={compact ? "size-4" : "size-[18px]"}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
            <span className={clsx("truncate font-medium text-fg", compact ? "text-[12.5px]" : "text-[13px]")}>
              {meta.tabLabel}
            </span>
            {!isReady && <AvailabilityPill availability={meta.availability} t={t} data-account-status={meta.availability} />}
          </div>
          {meta.identityDetail && !showStrip && (
            <p className="mt-0.5 truncate text-[11.5px] text-muted" title={meta.identityDetail}>
              {meta.identityDetail}
            </p>
          )}
        </div>
      </div>

      {showStrip && quota && primary && (
        <div className="model-quota-strip flex flex-col gap-1" data-account-quota={provider.instanceId}>
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className={clsx("model-quota-strip-title text-[12px]", quotaTone(primary))}>
              {primary.stale
                ? `${formatLastReportedText(primary, t)} · ${t("modelPicker.awaitingRefresh")}`
                : [t("modelPicker.lowestReportedLimit"), formatQuotaRemainingText(primary, t), formatQuotaStateText(primary, t)].filter(Boolean).join(" · ")}
            </span>
            {primary.stale && onRefresh && (
              <button
                type="button"
                className="model-quota-refresh"
                disabled={refreshing}
                data-provider-refresh={provider.instanceId}
                aria-label={refreshing ? t("common.checking") : t("common.checkAgain")}
                title={refreshing ? t("common.checking") : t("common.checkAgain")}
                onClick={onRefresh}
              >
                {refreshing ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
              </button>
            )}
            {quota.windows.length > 1 && (
              <button
                type="button"
                className="model-quota-disclosure-toggle"
                data-quota-limits-toggle={provider.instanceId}
                aria-expanded={expanded}
                aria-controls={detailsId}
                onClick={() => setExpanded((prev) => !prev)}
              >
                {expanded ? t("modelPicker.hideLimits") : t("modelPicker.showAllLimits")}
              </button>
            )}
          </div>
          <p className="model-quota-strip-subline text-[11.5px]">
            {[primary.label, formatResetCountdown(primary, t), meta.identityDetail].filter(Boolean).join(" · ")}
          </p>
          <QuotaMeter meta={meta} window={primary} t={t} />
          {quota.windows.length > 1 && (
            <div
              id={detailsId}
              className="model-quota-details"
              role="region"
              aria-label={`${meta.tabLabel} — ${t("modelPicker.showAllLimits")}`}
              data-account-quota-details={provider.instanceId}
              hidden={!expanded}
              tabIndex={0}
            >
              {quota.windows.map((win) => (
                <QuotaWindowRow key={win.id} provider={provider} meta={meta} window={win} t={t} />
              ))}
            </div>
          )}
        </div>
      )}

      {!compact && isReady && quota && (
        <div className="space-y-1.5" data-account-quota={provider.instanceId}>
          {quota.windows.map((win) => (
            <QuotaWindowRow key={win.id} provider={provider} meta={meta} window={win} t={t} />
          ))}
        </div>
      )}

      {!isReady && (
        <div className="space-y-2">
          <p className="text-[12px] leading-snug text-muted break-words">
            {nonReadyMessage(provider, meta.availability, isRemote, Boolean(onSignIn), t)}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {canSignIn && (
              <Pill
                variant="primary"
                className="model-account-action h-8 px-3 text-[12.5px]"
                data-provider-signin={provider.instanceId}
                aria-label={t("modelPicker.signInAria", { account: meta.tabLabel })}
                onClick={() => onSignIn?.(provider)}
              >
                {t("modelPicker.signInAction")}
              </Pill>
            )}
            {meta.availability === "unavailable" && onRefresh && (
              <Pill
                variant="soft"
                className="model-account-action h-8 px-3 text-[12.5px]"
                disabled={refreshing}
                data-provider-refresh={provider.instanceId}
                onClick={onRefresh}
              >
                {refreshing ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
                {refreshing ? t("common.checking") : t("common.checkAgain")}
              </Pill>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** In-place per-account sign-in sheet using the existing `ProviderConnect` flow scoped to `provider.instanceId`. */
export function ProviderSignInModal({
  provider,
  accountLabel,
  onConnected,
  onClose,
  t,
}: {
  provider: Provider;
  accountLabel: string;
  onConnected: () => void;
  onClose: () => void;
  t: TranslateFn;
}) {
  const known = [...FEATURED_ACCOUNTS, ...OTHER_ACCOUNTS].find((entry) => entry.id === provider.driver);
  const accountProvider = {
    id: provider.driver,
    name: accountLabel,
    blurb: provider.message?.trim() || known?.blurb || "",
  };
  return (
    <Modal
      onClose={onClose}
      title={t("modelPicker.signInAria", { account: accountLabel })}
      className="w-[460px] max-w-full"
    >
      <div className="dialog-body px-5 pb-5">
        <ProviderConnect
          provider={accountProvider}
          instanceId={provider.instanceId}
          alreadyConnected={false}
          matchedProviders={[]}
          onConnected={onConnected}
        />
      </div>
    </Modal>
  );
}
