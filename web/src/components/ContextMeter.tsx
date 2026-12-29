import { useEffect, useId, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Eraser, Shrink } from "lucide-react";
import { formatTokens } from "../../../shared/usage.mts";
import { Pill, Spinner } from "./ui";
import { useT, type TranslateFn } from "../i18n";

export type ContextTone = "neutral" | "amber" | "red";

export type ContextBreakdown = {
  input?: number;
  cached?: number;
  cacheWrite?: number;
  output?: number;
  system?: number;
};

export type ContextUsage = {
  /** Total tokens currently occupying the active context window. */
  usedTokens: number;
  /** Maximum token capacity of the selected model's context window. */
  maxTokens: number;
  /** Optional exact breakdown by token category. */
  breakdown?: ContextBreakdown;
};

export type ContextUtilization = {
  usedTokens: number;
  maxTokens: number;
  remainingTokens: number;
  /** Unclamped ratio (`usedTokens / maxTokens`). */
  ratio: number;
  /** Clamped to `[0, 1]` for progress ring rendering. */
  clampedRatio: number;
  /** Whole percentage clamped to `[0, 100]`. */
  percent: number;
  /** `<60%` neutral, `60–80%` amber, `>80%` red. */
  tone: ContextTone;
  /** Accessible tooltip & aria-label summary string. */
  summaryLabel: string;
};

const safeNonNegative = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

/**
 * Computes ring utilization, tone (`<60%` neutral, `60–80%` amber, `>80%` red),
 * remaining tokens, and accessible tooltip copy.
 */
export function evaluateContextUsage(usedTokens: number, maxTokens: number, t?: TranslateFn): ContextUtilization {
  const used = safeNonNegative(usedTokens);
  const max = safeNonNegative(maxTokens);
  if (max === 0) {
    return {
      usedTokens: used,
      maxTokens: 0,
      remainingTokens: 0,
      ratio: 0,
      clampedRatio: 0,
      percent: 0,
      tone: "neutral",
      summaryLabel: t ? t("chat.context.unavailable") : "Context usage unavailable",
    };
  }
  const ratio = used / max;
  const clampedRatio = Math.min(1, Math.max(0, ratio));
  const exactPercent = ratio * 100;
  const percent = Math.round(clampedRatio * 100);
  const tone: ContextTone = exactPercent > 80 ? "red" : exactPercent >= 60 ? "amber" : "neutral";
  const usedLabel = formatTokens(used);
  const maxLabel = formatTokens(max);
  const summaryLabel = t
    ? t("chat.context.summaryAria", { used: usedLabel, max: maxLabel, percent })
    : `Context usage: ${usedLabel} / ${maxLabel} tokens (${percent}%)`;
  return {
    usedTokens: used,
    maxTokens: max,
    remainingTokens: Math.max(0, max - used),
    ratio,
    clampedRatio,
    percent,
    tone,
    summaryLabel,
  };
}

const TONE_STROKE: Readonly<Record<ContextTone, string>> = {
  neutral: "var(--fg-muted)",
  amber: "var(--usage-warn, #c27400)",
  red: "var(--danger, #e5484d)",
};

export type ContextMeterProps = {
  /** Current context window utilization. */
  usage: ContextUsage;
  /** Triggered by the Compact action. */
  onCompact?: () => void | Promise<void>;
  /** Triggered by Start fresh: the composer's next message starts a new session in this chat. */
  onStartFresh?: () => void | Promise<void>;
  /** True while compaction is already in progress. */
  compacting?: boolean;
  /** Disables action buttons (e.g. offline or read-only conversation). */
  disabled?: boolean;
  /** Diameter of the circular SVG ring in pixels (default 22). */
  size?: number;
  className?: string;
};

/**
 * Header SVG circular progress ring showing context window utilization (`<60%` neutral,
 * `60–80%` amber, `>80%` red). Clicking opens a small popover with how full the context is
 * and two plain actions: Compact, and Start fresh.
 */
export function ContextMeter({
  usage,
  onCompact,
  onStartFresh,
  compacting = false,
  disabled = false,
  size = 22,
  className,
}: ContextMeterProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<"compact" | "fresh" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const lockRef = useRef(false);
  const popoverId = useId();

  const metrics = useMemo(
    () => evaluateContextUsage(usage.usedTokens, usage.maxTokens, t),
    [usage.usedTokens, usage.maxTokens, t],
  );

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const strokeWidth = Math.max(2, Math.round(size * 0.11 * 10) / 10);
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - metrics.clampedRatio);
  const isCompacting = compacting || busyAction === "compact";
  const isStartingFresh = busyAction === "fresh";
  const actionsLocked = disabled || isCompacting || isStartingFresh;

  const runCompact = async () => {
    if (!onCompact || actionsLocked || lockRef.current) return;
    lockRef.current = true;
    setBusyAction("compact");
    setError(null);
    try {
      await onCompact();
      setOpen(false);
    } catch {
      setError(t("chat.context.compactError"));
    } finally {
      lockRef.current = false;
      setBusyAction(null);
    }
  };

  const runStartFresh = async () => {
    if (!onStartFresh || actionsLocked || lockRef.current) return;
    lockRef.current = true;
    setBusyAction("fresh");
    setError(null);
    try {
      await onStartFresh();
      setOpen(false);
    } catch {
      setError(t("chat.context.startFreshError"));
    } finally {
      lockRef.current = false;
      setBusyAction(null);
    }
  };

  return (
    <div ref={rootRef} className={clsx("context-meter relative inline-flex items-center", className)}>
      <button
        ref={triggerRef}
        type="button"
        aria-label={metrics.summaryLabel}
        title={metrics.summaryLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={popoverId}
        data-context-meter=""
        data-context-tone={metrics.tone}
        data-context-percent={String(metrics.percent)}
        onClick={() => {
          setError(null);
          setOpen((current) => !current);
        }}
        className="grid size-8 place-items-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        <svg
          width={size}
          height={size}
          viewBox={`0 0 ${size} ${size}`}
          aria-hidden="true"
          className="block -rotate-90"
        >
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke="var(--border-strong)"
            strokeWidth={strokeWidth}
          />
          <circle
            data-ring-progress=""
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke={TONE_STROKE[metrics.tone]}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
          />
        </svg>
      </button>

      {open && (
        <div
          id={popoverId}
          role="dialog"
          aria-label={t("chat.context.usageAria")}
          className="context-meter-popover pop-in absolute top-full right-0 z-50 mt-1.5 w-[280px] rounded-2xl border border-line bg-elevated p-3.5 text-fg shadow-[var(--shadow-pop)]"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-semibold">{t("chat.context.label")}</span>
            <span
              data-context-badge={metrics.tone}
              className={clsx(
                "rounded-full px-2 py-0.5 text-[11.5px] font-semibold tabular-nums",
                metrics.tone === "red" && "bg-danger/15 text-danger",
                metrics.tone === "amber" && "bg-[color-mix(in_srgb,var(--usage-warn,#c27400)_16%,transparent)] text-[var(--usage-warn,#c27400)]",
                metrics.tone === "neutral" && "bg-active text-muted",
              )}
            >
              {metrics.percent}%
            </span>
          </div>

          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-active">
            <div
              className="h-full rounded-full transition-[width]"
              style={{
                width: `${metrics.percent}%`,
                backgroundColor: TONE_STROKE[metrics.tone],
              }}
            />
          </div>

          <p className="mt-2 text-[12px] text-muted tabular-nums">
            {t("chat.context.ofUsed", { used: formatTokens(metrics.usedTokens), max: formatTokens(metrics.maxTokens) })}
          </p>

          {metrics.tone !== "neutral" && (
            <p className="mt-2.5 text-[11.5px] leading-4 text-muted">
              {metrics.tone === "red"
                ? t("chat.context.nearlyFull")
                : t("chat.context.nearLimit")}
            </p>
          )}

          <div className="mt-3 flex flex-col gap-1.5 border-t border-line pt-3">
            <Pill
              variant="soft"
              data-context-action="compact"
              disabled={actionsLocked || !onCompact}
              onClick={() => void runCompact()}
              className="w-full justify-start px-3"
            >
              {isCompacting ? <Spinner size={13} /> : <Shrink size={13} aria-hidden="true" />}
              <span>{isCompacting ? t("chat.context.compactingShort") : t("chat.context.compactShort")}</span>
            </Pill>

            <Pill
              variant="ghost"
              data-context-action="start-fresh"
              disabled={actionsLocked || !onStartFresh}
              onClick={() => void runStartFresh()}
              className="w-full justify-start border border-line px-3"
            >
              {isStartingFresh ? <Spinner size={13} /> : <Eraser size={13} aria-hidden="true" />}
              <span>{isStartingFresh ? t("chat.context.startingFresh") : t("chat.composer.startFresh")}</span>
            </Pill>

            <p className="px-0.5 text-[11px] leading-4 text-faint">
              {t("chat.context.actionsHint")}
            </p>
          </div>

          {error && (
            <p role="alert" className="mt-2 text-[12px] text-danger">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
