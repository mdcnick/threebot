import clsx from "clsx";
import { ImageDown } from "lucide-react";
import { useFormat, useT, type MessageKey } from "../i18n";
import { levelLabel, resetLabel, usageDay } from "../lib/usageLabels";
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  computeCachePercent,
  formatTokens,
  resetsInPart,
  usageDisplayPercent,
  usageLevel,
  type UsageDashboardResponse,
  type UsageGroupBy,
  type UsageGroupView,
  type UsageLabFilter,
  type UsageSlice,
} from "../lib/usageApi";
import { buildUsageShareCardData } from "../lib/usageShareCard";
import { UsageShareCardDialog } from "./UsageShareCardDialog";

type UsageDashboardCardProps = {
  data: UsageDashboardResponse | null;
  loading: boolean;
  error: string;
  onRetry: () => void;
  lab: UsageLabFilter;
  onLabChange: (lab: UsageLabFilter) => void;
  days: 7 | 30;
  onDaysChange: (days: 7 | 30) => void;
};

const GROUP_OPTIONS: readonly { id: UsageGroupBy; label: MessageKey }[] = [
  { id: "source", label: "settings.usage.bySource" },
  { id: "bot", label: "settings.usage.byBot" },
  { id: "model", label: "settings.usage.byModel" },
  { id: "lab", label: "settings.usage.byLab" },
];

const RANGE_OPTIONS: readonly (7 | 30)[] = [7, 30];

/** Limit percentages never read 100% until the window is used up, matching Settings quota rows. */
function formatLimitPercent(value: number): string {
  return Number.isFinite(value) && value > 0 && value < 1 ? formatPercent(value) : `${usageDisplayPercent(value)}%`;
}

/** Format percentage values cleanly: `0%`, `0.6%` for small non-zero values, `36%` for >= 1%. */
export function formatPercent(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0%";
  if (value < 1) return `${Number(value.toFixed(1))}%`;
  return `${Math.round(value)}%`;
}

/** Format tooltip day percentages with one decimal when informative (e.g. `12.4%` or `8%`). */
function formatDetailedPercent(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0%";
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

/** Format USD estimates cleanly (`$4.20`, `$0.08`, `<$0.01`). */
export function formatCurrency(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.01) return "<$0.01";
  if (usd >= 100) return `$${Math.round(usd).toLocaleString("en-US")}`;
  return `$${usd.toFixed(2)}`;
}

export type ChartAxis = {
  max: number;
  ticks: number[];
};

/** Compute clean dynamic Y-axis gridlines for percentage mode (`0%`, `10%`, `20%`, `30%`, ...) or token mode. */
export function computeNiceAxis(peak: number, mode: "percent" | "tokens"): ChartAxis {
  if (mode === "percent") {
    const safePeak = Number.isFinite(peak) && peak > 0 ? peak : 0;
    if (safePeak <= 0) return { max: 30, ticks: [0, 10, 20, 30] };
    const candidates = [1, 2, 5, 10, 20, 25, 50];
    const step = candidates.find((s) => Math.ceil(safePeak / s) <= 4 && s * 3 >= safePeak * 0.75)
      ?? candidates.find((s) => Math.ceil(safePeak / s) <= 4)
      ?? 25;
    const tickCount = Math.max(3, Math.min(4, Math.ceil(safePeak / step)));
    const max = Math.min(100, Math.max(step * tickCount, Math.ceil(safePeak / step) * step));
    const ticks: number[] = [];
    for (let v = 0; v <= max + 1e-6; v += step) ticks.push(Math.round(v));
    if (ticks[ticks.length - 1]! < max) ticks.push(Math.round(max));
    return { max: ticks[ticks.length - 1]!, ticks };
  }

  const safePeak = Number.isFinite(peak) && peak > 0 ? peak : 1;
  const pow = 10 ** Math.floor(Math.log10(Math.max(safePeak, 1) / 3));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= safePeak / 3) ?? 10 * pow;
  const max = Math.max(step * 3, Math.ceil(safePeak / step) * step);
  const ticks: number[] = [];
  for (let v = 0; v <= max + 1e-6; v += step) ticks.push(v);
  return { max, ticks };
}

/**
 * Compute Fritsch-Carlson monotone cubic Hermite derivatives for a non-negative series.
 * Because each individual series interpolant stays strictly >= 0, summing the cubic
 * Bézier control points cumulatively guarantees stacked layers never cross or dip below zero.
 */
function monotoneSlopes(values: readonly number[]): number[] {
  const n = values.length;
  if (n <= 1) return [0];
  const deltas: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    deltas.push(values[i + 1]! - values[i]!);
  }
  const slopes = Array.from({ length: n }, () => 0);
  slopes[0] = deltas[0]!;
  slopes[n - 1] = deltas[n - 2]!;
  for (let i = 1; i < n - 1; i++) {
    const d0 = deltas[i - 1]!;
    const d1 = deltas[i]!;
    slopes[i] = d0 * d1 <= 0 ? 0 : (d0 + d1) / 2;
  }
  // Fritsch-Carlson overshoot clamping
  for (let i = 0; i < n - 1; i++) {
    const d = deltas[i]!;
    if (Math.abs(d) < 1e-9) {
      slopes[i] = 0;
      slopes[i + 1] = 0;
      continue;
    }
    const a = slopes[i]! / d;
    const b = slopes[i + 1]! / d;
    const h = Math.hypot(a, b);
    if (h > 3) {
      const scale = 3 / h;
      slopes[i] = scale * a * d;
      slopes[i + 1] = scale * b * d;
    }
  }
  return slopes;
}

const fmtCoord = (n: number): string => (Math.abs(n) < 1e-4 ? "0" : Number(n.toFixed(2)).toString());

export type StackedAreaPath = {
  id: string;
  label: string;
  color: string;
  areaPath: string;
  strokePath: string;
  topPoints: Array<{ x: number; y: number; value: number }>;
};

export type StackedAreaSliceInput = Pick<
  UsageSlice,
  "id" | "label" | "color" | "dailyTokens" | "dailyLimitPercent" | "dailySharePercent"
>;

/** Build crisp, non-overlapping monotone cubic SVG stacked-area & 2px top-stroke paths. */
export function buildStackedAreaPaths({
  slices,
  dayCount,
  mode,
  maxValue,
  xAt,
  yAt,
}: {
  slices: readonly StackedAreaSliceInput[];
  dayCount: number;
  mode: "percent" | "tokens";
  maxValue: number;
  xAt: (dayIndex: number) => number;
  yAt: (value: number) => number;
}): StackedAreaPath[] {
  if (!slices.length || dayCount <= 0) return [];
  const safeMax = maxValue > 0 ? maxValue : 1;

  const seriesValues = slices.map((slice) => {
    const raw = mode === "percent" ? (slice.dailyLimitPercent ?? slice.dailySharePercent) : slice.dailyTokens;
    return Array.from({ length: dayCount }, (_, i) => Math.max(0, raw[i] ?? 0));
  });
  const seriesSlopes = seriesValues.map((vals) => monotoneSlopes(vals));

  // Cumulative values & slopes across stacked layers.
  const cumValues: number[][] = [];
  const cumSlopes: number[][] = [];
  let prevVals = Array.from({ length: dayCount }, () => 0);
  let prevSlopes = Array.from({ length: dayCount }, () => 0);

  for (let s = 0; s < slices.length; s++) {
    const curVals = prevVals.map((v, i) => Math.min(safeMax * 1.05, v + seriesValues[s]![i]!));
    const curSlopes = prevSlopes.map((m, i) => m + seriesSlopes[s]![i]!);
    cumValues.push(curVals);
    cumSlopes.push(curSlopes);
    prevVals = curVals;
    prevSlopes = curSlopes;
  }

  const clampVal = (v: number) => Math.max(0, Math.min(safeMax, v));

  return slices.map((slice, s) => {
    const topVals = cumValues[s]!;
    const topSlopes = cumSlopes[s]!;
    const botVals = s === 0 ? Array.from({ length: dayCount }, () => 0) : cumValues[s - 1]!;
    const botSlopes = s === 0 ? Array.from({ length: dayCount }, () => 0) : cumSlopes[s - 1]!;

    const topPoints = topVals.map((v, i) => ({
      x: xAt(i),
      y: yAt(clampVal(v)),
      value: seriesValues[s]![i]!,
    }));

    if (dayCount === 1) {
      const cx = xAt(0);
      const half = 14;
      const yTop = yAt(clampVal(topVals[0]!));
      const yBot = yAt(clampVal(botVals[0]!));
      const strokePath = `M${fmtCoord(cx - half)} ${fmtCoord(yTop)}L${fmtCoord(cx + half)} ${fmtCoord(yTop)}`;
      const areaPath = `${strokePath}L${fmtCoord(cx + half)} ${fmtCoord(yBot)}L${fmtCoord(cx - half)} ${fmtCoord(yBot)}Z`;
      return { id: slice.id, label: slice.label, color: slice.color, areaPath, strokePath, topPoints };
    }

    // Forward along top curve: M x0 y0 C cx1 cy1 cx2 cy2 x1 y1 ...
    let topPath = `M${fmtCoord(xAt(0))} ${fmtCoord(yAt(clampVal(topVals[0]!)))}`;
    for (let i = 0; i < dayCount - 1; i++) {
      const x0 = xAt(i);
      const x1 = xAt(i + 1);
      const dx = x1 - x0;
      const cx1 = x0 + dx / 3;
      const cy1 = yAt(clampVal(topVals[i]! + topSlopes[i]! / 3));
      const cx2 = x1 - dx / 3;
      const cy2 = yAt(clampVal(topVals[i + 1]! - topSlopes[i + 1]! / 3));
      const y1 = yAt(clampVal(topVals[i + 1]!));
      topPath += `C${fmtCoord(cx1)} ${fmtCoord(cy1)} ${fmtCoord(cx2)} ${fmtCoord(cy2)} ${fmtCoord(x1)} ${fmtCoord(y1)}`;
    }

    // Backward along bottom curve to close the area cleanly.
    let areaPath = `${topPath}L${fmtCoord(xAt(dayCount - 1))} ${fmtCoord(yAt(clampVal(botVals[dayCount - 1]!)))}`;
    if (s === 0) {
      areaPath += `L${fmtCoord(xAt(0))} ${fmtCoord(yAt(0))}Z`;
    } else {
      for (let i = dayCount - 1; i > 0; i--) {
        const x1 = xAt(i);
        const x0 = xAt(i - 1);
        const dx = x1 - x0;
        const cx2 = x1 - dx / 3;
        const cy2 = yAt(clampVal(botVals[i]! - botSlopes[i]! / 3));
        const cx1 = x0 + dx / 3;
        const cy1 = yAt(clampVal(botVals[i - 1]! + botSlopes[i - 1]! / 3));
        const y0 = yAt(clampVal(botVals[i - 1]!));
        areaPath += `C${fmtCoord(cx2)} ${fmtCoord(cy2)} ${fmtCoord(cx1)} ${fmtCoord(cy1)} ${fmtCoord(x0)} ${fmtCoord(y0)}`;
      }
      areaPath += "Z";
    }

    return {
      id: slice.id,
      label: slice.label,
      color: slice.color,
      areaPath,
      strokePath: topPath,
      topPoints,
    };
  });
}

function StackedAreaChart({
  days,
  group,
  mode,
  hoveredSliceId,
  onSelectSlice,
}: {
  days: readonly string[];
  group: UsageGroupView;
  mode: "percent" | "tokens";
  hoveredSliceId: string | null;
  onSelectSlice: (sliceId: string | null) => void;
}) {
  const t = useT();
  const { locale } = useFormat();
  const inOut = (input: number, output: number) =>
    t("settings.usage.inOut", { input: formatTokens(input), output: formatTokens(output) });
  const chartUid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [hoverDay, setHoverDay] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const next = Math.round(el.getBoundingClientRect().width);
      if (next > 160) setWidth(next);
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  const W = Math.max(300, width);
  const H = 204;
  const padLeft = mode === "percent" ? 40 : 46;
  const padRight = 14;
  const padTop = 12;
  const padBottom = 28;
  const plotW = Math.max(120, W - padLeft - padRight);
  const plotH = H - padTop - padBottom;

  const dailyTotals = mode === "percent"
    ? (group.dailyTotalLimitPercent ?? group.dailyTotalSharePercent)
    : group.dailyTotalTokens;
  const peak = dailyTotals.length ? Math.max(0, ...dailyTotals) : 0;
  const axis = useMemo(() => computeNiceAxis(peak, mode), [peak, mode]);

  const xAt = useCallback(
    (index: number) => {
      if (days.length <= 1) return padLeft + plotW / 2;
      return padLeft + (plotW * index) / (days.length - 1);
    },
    [days.length, padLeft, plotW],
  );
  const yAt = useCallback(
    (value: number) => padTop + plotH - (Math.max(0, Math.min(axis.max, value)) / Math.max(axis.max, 1e-6)) * plotH,
    [axis.max, padTop, plotH],
  );

  const layers = useMemo(
    () =>
      buildStackedAreaPaths({
        slices: group.slices,
        dayCount: days.length,
        mode,
        maxValue: axis.max,
        xAt,
        yAt,
      }),
    [group.slices, days.length, mode, axis.max, xAt, yAt],
  );

  // Label every day when space allows, otherwise step evenly while keeping first and last visible.
  const maxLabels = Math.max(2, Math.floor(plotW / 56));
  const step = Math.max(1, Math.ceil(days.length / maxLabels));
  const shouldShowDayLabel = (index: number) => {
    if (index === 0 || index === days.length - 1) return true;
    if (days.length - 1 - index < Math.ceil(step / 2)) return false;
    return index % step === 0;
  };

  const activeDayIndex = hoverDay !== null && hoverDay >= 0 && hoverDay < days.length ? hoverDay : null;
  const activeDayYmd = activeDayIndex !== null ? days[activeDayIndex]! : null;
  const activeDayTotal = activeDayIndex !== null ? (dailyTotals[activeDayIndex] ?? 0) : 0;
  const activeDayTokens = activeDayIndex !== null ? (group.dailyTotalTokens[activeDayIndex] ?? 0) : 0;

  const tooltipStyle = useMemo(() => {
    if (activeDayIndex === null || days.length === 0) return undefined;
    const ratio = days.length === 1 ? 0.5 : activeDayIndex / (days.length - 1);
    if (ratio < 0.28) return { left: `${padLeft}px`, top: "4px" };
    if (ratio > 0.72) return { right: `${padRight}px`, top: "4px" };
    return { left: `${ratio * 100}%`, top: "4px", transform: "translateX(-50%)" };
  }, [activeDayIndex, days.length, padLeft, padRight]);

  const hitWidth = days.length <= 1 ? plotW : plotW / Math.max(1, days.length - 1);

  return (
    <div
      ref={containerRef}
      className="relative mt-5 select-none"
      data-usage-chart="true"
      onMouseLeave={() => {
        setHoverDay(null);
        onSelectSlice(null);
      }}
    >
      <svg
        role="img"
        aria-label={t(mode === "percent" ? "settings.usage.chartPercentAria" : "settings.usage.chartTokensAria")}
        viewBox={`0 0 ${W} ${H}`}
        className="block h-[204px] w-full overflow-visible"
      >
        <defs>
          {layers.map((layer, idx) => (
            <linearGradient
              key={layer.id}
              id={`${chartUid}-grad-${idx}`}
              x1="0"
              y1="0"
              x2="0"
              y2="1"
            >
              <stop offset="0%" stopColor={layer.color} stopOpacity={0.34} />
              <stop offset="100%" stopColor={layer.color} stopOpacity={0.04} />
            </linearGradient>
          ))}
        </defs>

        {/* Horizontal dashed gridlines & Y-axis labels */}
        {axis.ticks.map((tick) => {
          const yPos = yAt(tick);
          const isZero = tick === 0;
          return (
            <g key={tick} data-usage-gridline={tick}>
              <line
                x1={padLeft}
                x2={W - padRight}
                y1={yPos}
                y2={yPos}
                stroke="var(--border-strong)"
                strokeOpacity={isZero ? 0.85 : 0.45}
                strokeWidth={1}
                strokeDasharray={isZero ? undefined : "3 4"}
              />
              <text
                x={padLeft - 8}
                y={yPos + 4}
                textAnchor="end"
                fill="var(--fg-muted)"
                fontSize={11.5}
                style={{ fontVariantNumeric: "tabular-nums" }}
              >
                {mode === "percent" ? `${tick}%` : formatTokens(tick)}
              </text>
            </g>
          );
        })}

        {/* Stacked area fills and sharp 2px top strokes */}
        {layers.map((layer, idx) => {
          const dimmed = hoveredSliceId !== null && hoveredSliceId !== layer.id;
          return (
            <g
              key={layer.id}
              data-usage-series={layer.id}
              style={{ opacity: dimmed ? 0.25 : 1, transition: "opacity 160ms ease" }}
            >
              <path
                data-usage-area={layer.id}
                d={layer.areaPath}
                fill={`url(#${chartUid}-grad-${idx})`}
              />
              <path
                data-usage-stroke={layer.id}
                d={layer.strokePath}
                fill="none"
                stroke={layer.color}
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
          );
        })}

        {/* Active day vertical guide & data-point markers */}
        {activeDayIndex !== null && (
          <g pointerEvents="none" data-usage-hover-guide="true">
            <line
              x1={xAt(activeDayIndex)}
              x2={xAt(activeDayIndex)}
              y1={padTop}
              y2={H - padBottom}
              stroke="var(--fg-muted)"
              strokeOpacity={0.45}
              strokeWidth={1}
              strokeDasharray="2 3"
            />
            {layers.map((layer) => {
              const pt = layer.topPoints[activeDayIndex];
              if (!pt || pt.value <= 0) return null;
              return (
                <circle
                  key={layer.id}
                  cx={pt.x}
                  cy={pt.y}
                  r={4}
                  fill="var(--bg-card-inner)"
                  stroke={layer.color}
                  strokeWidth={2}
                />
              );
            })}
          </g>
        )}

        {/* X-axis date labels */}
        {days.map((day, index) => {
          if (!shouldShowDayLabel(index)) return null;
          const anchor = index === 0 ? "start" : index === days.length - 1 ? "end" : "middle";
          return (
            <text
              key={day}
              data-usage-xlabel={day}
              x={xAt(index)}
              y={H - 7}
              textAnchor={anchor}
              fill={activeDayIndex === index ? "var(--fg)" : "var(--fg-muted)"}
              fontSize={11.5}
              fontWeight={activeDayIndex === index ? 600 : 400}
            >
              {usageDay(day, locale)}
            </text>
          );
        })}

        {/* Interactive per-day hover / click / keyboard hit targets */}
        {days.map((day, index) => {
          const cx = xAt(index);
          const rx = Math.max(padLeft, cx - hitWidth / 2);
          const rw = Math.min(W - padRight, cx + hitWidth / 2) - rx;
          return (
            <rect
              key={day}
              data-usage-day={day}
              x={rx}
              y={padTop}
              width={Math.max(8, rw)}
              height={plotH}
              fill="transparent"
              tabIndex={0}
              role="button"
              aria-label={t("settings.usage.dayAria", { date: usageDay(day, locale) })}
              className="cursor-pointer outline-none"
              onMouseEnter={() => setHoverDay(index)}
              onClick={() => setHoverDay((prev) => (prev === index ? null : index))}
              onFocus={() => setHoverDay(index)}
              onBlur={() => setHoverDay((prev) => (prev === index ? null : prev))}
            />
          );
        })}
      </svg>

      {/* Interactive day breakdown tooltip with in/out detail */}
      {activeDayIndex !== null && activeDayYmd !== null && (
        <div
          role="status"
          data-usage-tooltip="true"
          style={tooltipStyle}
          className="pointer-events-none absolute z-10 min-w-[200px] rounded-xl border border-line-strong bg-elevated px-3 py-2 text-xs text-fg shadow-lg"
        >
          <div className="mb-1.5 flex items-center justify-between gap-3 border-b border-line pb-1 font-medium">
            <span>{usageDay(activeDayYmd, locale)}</span>
            <span className="tabular-nums text-muted">
              {mode === "percent"
                ? `${formatDetailedPercent(activeDayTotal)}${activeDayTokens > 0 ? ` · ${formatTokens(activeDayTokens)}` : ""}`
                : t("settings.usage.tokens", { tokens: formatTokens(activeDayTokens) })}
            </span>
          </div>
          {group.slices.length === 0 ? (
            <div className="text-muted">{t("settings.usage.noRecordedUsage")}</div>
          ) : (
            <div className="flex flex-col gap-1">
              {group.slices.map((slice) => {
                const dayTokens = slice.dailyTokens[activeDayIndex] ?? 0;
                const dayIn = slice.dailyInputTokens?.[activeDayIndex];
                const dayOut = slice.dailyOutputTokens?.[activeDayIndex];
                const hasInOut = typeof dayIn === "number" && typeof dayOut === "number";
                const dayPct = mode === "percent"
                  ? (slice.dailyLimitPercent?.[activeDayIndex] ?? 0)
                  : (slice.dailySharePercent[activeDayIndex] ?? 0);
                return (
                  <div key={slice.id} className="flex items-center justify-between gap-3">
                    <span className="flex min-w-0 items-center gap-1.5 text-muted">
                      <span
                        className="inline-block size-2 shrink-0 rounded-[2px]"
                        style={{ backgroundColor: slice.color }}
                      />
                      <span className="truncate">{slice.label}</span>
                    </span>
                    <span className="shrink-0 font-medium tabular-nums text-fg">
                      {mode === "percent"
                        ? `${formatDetailedPercent(dayPct)}${hasInOut ? ` · ${inOut(dayIn, dayOut)}` : ""}`
                        : hasInOut
                          ? inOut(dayIn, dayOut)
                          : `${formatTokens(dayTokens)}`}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** The panel owns requests and filters shared with the quota list. */
export function UsageDashboardCard({
  data, loading, error, onRetry, lab: activeLab, days, onDaysChange, onLabChange,
}: UsageDashboardCardProps) {
  const t = useT();
  const { locale, formatNumber } = useFormat();
  const [groupBy, setGroupBy] = useState<UsageGroupBy>("source");
  const [hoveredSliceId, setHoveredSliceId] = useState<string | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  // Lab-level aggregates only, whatever grouping or lab tab is on screen; null hides the Share button.
  const shareData = useMemo(() => buildUsageShareCardData(data, days), [data, days]);
  const activeView = data?.views?.[activeLab] ?? data?.view;
  const showLabTabs = (data?.labs.filter(tab => tab.id !== "all").length ?? 0) > 1;

  const handleLabSelect = (nextLab: UsageLabFilter) => {
    setHoveredSliceId(null);
    onLabChange(nextLab);
  };

  const handleGroupChange = (nextGroup: UsageGroupBy) => {
    setHoveredSliceId(null);
    setGroupBy(nextGroup);
  };

  if (!data && loading) {
    return (
      <section
        aria-label={t("settings.usage.dashboardAria")}
        data-usage-dashboard="loading"
        className="w-full rounded-[20px] border border-line bg-card p-5 text-fg sm:p-6"
      >
        <div className="flex animate-pulse flex-col gap-4">
          <div className="flex items-center justify-between gap-3">
            <div className="h-9 w-28 rounded-lg bg-active" />
            <div className="h-8 w-52 rounded-full bg-active" />
          </div>
          <div className="h-2.5 w-full rounded-full bg-active" />
          <div className="h-[204px] w-full rounded-xl bg-active/60" />
        </div>
      </section>
    );
  }

  if (!data || !activeView) {
    return (
      <section
        aria-label={t("settings.usage.dashboardAria")}
        data-usage-dashboard="error"
        className="w-full rounded-[20px] border border-line bg-card p-5 text-fg sm:p-6"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted" role="alert">
        <span>{error || t("settings.usage.unavailable")}</span>
          <button
            type="button"
            onClick={onRetry}
            className="rounded-full border border-line bg-pill-soft px-3 py-1 text-xs font-medium text-fg hover:bg-hover"
          >
            {t("common.retry")}
          </button>
        </div>
      </section>
    );
  }

  const availableGroups = GROUP_OPTIONS.filter((opt) => Boolean(activeView.groups[opt.id]));
  const effectiveGroupBy: UsageGroupBy = activeView.groups[groupBy] ? groupBy : "source";
  const groupView = activeView.groups[effectiveGroupBy] ?? activeView.groups.source;
  const chartMode: "percent" | "tokens" = activeView.hasLimit ? "percent" : "tokens";
  const dateRangeLabel = t("settings.usage.dateRange", {
    from: usageDay(activeView.since, locale),
    to: usageDay(activeView.until, locale),
  });
  const resetDay = activeView.resetsAt ? usageDay(activeView.resetsAt, locale, data.timeZone) : "";
  const resetPillLabel = resetDay ? t("settings.usage.resetsOn", { date: resetDay }) : "";
  const resetTitle = activeView.resetsAt ? resetLabel(resetsInPart(activeView.resetsAt), formatNumber, t) : undefined;
  const heroLevel = activeView.hasLimit ? usageLevel(activeView.limitPercent) : "ok";
  const heroWarning = heroLevel !== "ok";
  const heroWarningLabel = levelLabel(heroLevel, t);
  const tokensLabel = (n: number) => t("settings.usage.tokens", { tokens: formatTokens(n) });

  const heroFigure = activeView.hasLimit && activeView.limitPercent !== null
    ? formatLimitPercent(activeView.limitPercent)
    : tokensLabel(activeView.totalTokens);

  const heroSubtitle = activeView.hasLimit
    ? `${t("settings.usage.ofWeeklyLimit")} · ${dateRangeLabel}`
    : [
        activeView.costUsd !== null ? `≈ ${formatCurrency(activeView.costUsd)}` : null,
        dateRangeLabel,
        activeView.turns > 0 ? t("settings.usage.turns", { count: activeView.turns }) : null,
      ]
        .filter(Boolean)
        .join(" · ");

  const cachePct = activeView.cachePercent ?? computeCachePercent(activeView.cachedTokens, activeView.totalTokens);
  const inOutLabel = (input: number, output: number) =>
    t("settings.usage.inOut", { input: formatTokens(input), output: formatTokens(output) });
  const tokenDetailLine = activeView.totalTokens > 0
    ? [
        activeView.hasLimit ? tokensLabel(activeView.totalTokens) : null,
        inOutLabel(activeView.inputTokens, activeView.outputTokens),
        t("settings.usage.fromCache", { percent: cachePct }),
      ].filter(Boolean).join(" · ")
    : "";
  const ledgerSinceDay = data.ledgerSince ? data.ledgerSince.slice(0, 10) : "";
  const showLedgerSince = Boolean(ledgerSinceDay && ledgerSinceDay > activeView.since);

  // Compute horizontal stacked progress bar segments.
  const barSegments = groupView.slices
    .map((slice) => {
      const pct = activeView.hasLimit ? (slice.limitPercent ?? 0) : slice.sharePercent;
      return { id: slice.id, label: slice.label, color: slice.color, widthPct: Math.max(0, Math.min(100, pct)) };
    })
    .filter((seg) => seg.widthPct > 0);

  const showUnattributedLimitBar = activeView.hasLimit
    && activeView.limitPercent !== null
    && activeView.limitPercent > 0
    && barSegments.length === 0;

  const hasAnyChartData = groupView.slices.length > 0 && activeView.days.length > 0;

  return (
    <section
      aria-label={t("settings.usage.dashboardAria")}
      data-usage-dashboard="ready"
      data-usage-mode={chartMode}
      data-active-lab={activeLab}
      data-group-by={effectiveGroupBy}
      data-usage-days={days}
      className="w-full rounded-[20px] border border-line bg-card p-5 text-fg sm:p-6"
    >
      {/* Top Row: Lab filter tabs + single Period range switch + reset date pill */}
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2.5">
        {showLabTabs ? (
          <div
            role="tablist"
            aria-label={t("settings.usage.labFilterAria")}
            className="flex flex-wrap items-center gap-1.5"
          >
            {data.labs.map((tab) => {
              const selected = tab.id === activeLab;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-lab-tab={tab.id}
                  onClick={() => handleLabSelect(tab.id)}
                  className={clsx(
                    "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors",
                    selected
                      ? "bg-pill text-pill-fg"
                      : "bg-pill-soft text-muted hover:bg-hover hover:text-fg",
                  )}
                >
                  {tab.id !== "all" && (
                    <span
                      aria-hidden="true"
                      className="inline-block size-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: selected ? "currentColor" : tab.color }}
                    />
                  )}
                  <span>{tab.id === "all" ? t("common.all") : tab.id === "other" ? t("settings.usage.otherModels") : tab.shortLabel}</span>
                  {tab.id !== "all" && tab.limitPercent !== null && (
                    <span className={clsx("tabular-nums", selected ? "opacity-80" : "text-faint")}>
                      {formatLimitPercent(tab.limitPercent)}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="text-xs font-medium text-muted">{activeLab === "all" ? t("settings.usage.allLabs") : activeLab === "other" ? t("settings.usage.otherModels") : activeView.labLabel}</div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t("settings.usage.period")}
            className="inline-flex shrink-0 items-center rounded-full border border-line bg-pill-soft p-0.5"
          >
            {RANGE_OPTIONS.map((value) => {
              const pressed = days === value;
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={pressed}
                  data-usage-range={value}
                  onClick={() => onDaysChange(value)}
                  className={clsx(
                    "rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                    pressed ? "bg-card-inner text-fg shadow-xs" : "text-muted hover:text-fg",
                  )}
                >
                  {t("settings.usage.lastDays", { days: value })}
                </button>
              );
            })}
          </div>

          {resetPillLabel && (
            <span
              data-usage-reset-pill="true"
              title={resetTitle}
              className="inline-flex items-center rounded-full border border-line bg-card-inner px-2.5 py-1 text-xs text-muted tabular-nums"
            >
              {resetPillLabel}
            </span>
          )}

          {shareData && (
            <button
              type="button"
              data-usage-share-button="true"
              onClick={() => setShareOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-full border border-line bg-pill-soft px-2.5 py-1 text-xs font-medium text-muted transition-colors hover:bg-hover hover:text-fg"
            >
              <ImageDown size={13} aria-hidden="true" />
              {t("settings.usage.shareCard")}
            </button>
          )}
        </div>
      </div>

      {/* Hero Row: Big figure + subtitle + in/out & cache detail on the left, grouping switch on the right */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-baseline gap-2.5">
            <div
              data-usage-hero="true"
              className="text-[32px] font-semibold leading-none tracking-tight tabular-nums text-fg sm:text-[38px]"
            >
              {heroFigure}
            </div>
            {heroWarningLabel && (
              <span
                data-usage-warning="true"
                data-usage-level={heroLevel}
                className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium"
                style={{
                  color: "var(--usage-warn)",
                  backgroundColor: "color-mix(in srgb, var(--usage-warn) 14%, transparent)",
                }}
              >
                {heroWarningLabel}
              </span>
            )}
          </div>
          <div data-usage-subtitle="true" className="mt-1.5 text-[13.5px] text-muted">
            {heroSubtitle}
          </div>
          {tokenDetailLine && (
            <div data-usage-token-detail="true" className="mt-1 text-xs text-muted tabular-nums">
              {tokenDetailLine}
            </div>
          )}
          {showLedgerSince && (
            <div data-usage-ledger-since="true" className="mt-0.5 text-xs text-faint">
              {t("settings.usage.countingSince", { date: usageDay(ledgerSinceDay, locale) })}
            </div>
          )}
        </div>

        <select
          aria-label={t("settings.usage.groupBy")}
          value={effectiveGroupBy}
          onChange={event => handleGroupChange(event.currentTarget.value as UsageGroupBy)}
          className="min-h-9 max-w-full rounded-xl border border-line bg-card-inner px-3 text-[13px] font-medium text-fg hover:bg-hover"
        >
          {availableGroups.map(opt => <option key={opt.id} value={opt.id}>{t(opt.label)}</option>)}
        </select>
      </div>

      {/* Rounded Horizontal Stacked Progress Bar */}
      <div
        data-usage-stacked-bar="true"
        role="img"
        aria-label={
          activeView.hasLimit && activeView.limitPercent !== null
            ? t("settings.usage.limitUsedAria", { percent: formatLimitPercent(activeView.limitPercent) })
            : t("settings.usage.tokensUsedAria", { tokens: formatTokens(activeView.totalTokens) })
        }
        className="mt-5 flex h-2.5 w-full items-center gap-[2px] overflow-hidden rounded-full bg-active"
      >
        {barSegments.map((seg, index) => {
          const dimmed = hoveredSliceId !== null && hoveredSliceId !== seg.id;
          return (
            <div
              key={seg.id}
              data-usage-segment={seg.id}
              title={`${seg.label}: ${formatPercent(seg.widthPct)}`}
              onMouseEnter={() => setHoveredSliceId(seg.id)}
              onMouseLeave={() => setHoveredSliceId(null)}
              style={{
                width: `${seg.widthPct}%`,
                minWidth: "4px",
                backgroundColor: seg.color,
                opacity: dimmed ? 0.3 : 1,
              }}
              className={clsx(
                "h-full transition-all duration-200",
                index === 0 ? "rounded-l-full" : "rounded-l-[2px]",
                index === barSegments.length - 1 ? "rounded-r-full" : "rounded-r-[2px]",
              )}
            />
          );
        })}
        {showUnattributedLimitBar && (
          <div
            data-usage-segment="provider-total"
            style={{
              width: `${Math.min(100, activeView.limitPercent!)}%`,
              minWidth: "4px",
              backgroundColor: heroWarning ? "var(--usage-warn)" : "var(--accent)",
            }}
            className="h-full rounded-full transition-all duration-200"
          />
        )}
      </div>

      {/* Multi-column colored dot legend with in/out token detail */}
      {groupView.slices.length > 0 ? (
        <div
          data-usage-legend="true"
          className={clsx(
            "mt-4 grid gap-x-5 gap-y-2.5",
            groupView.slices.length <= 2 ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3",
          )}
        >
          {groupView.slices.map((slice) => {
            const dimmed = hoveredSliceId !== null && hoveredSliceId !== slice.id;
            const primaryMetric = activeView.hasLimit && slice.limitPercent !== null
              ? formatLimitPercent(slice.limitPercent)
              : formatPercent(slice.sharePercent);
            const inOutDetail = inOutLabel(slice.inputTokens, slice.outputTokens);
            const secondaryMetric = !activeView.hasLimit && slice.costUsd !== null
              ? `${inOutDetail} · ${formatCurrency(slice.costUsd)}`
              : inOutDetail;

            return (
              <div
                key={slice.id}
                data-usage-legend-item={slice.id}
                onMouseEnter={() => setHoveredSliceId(slice.id)}
                onMouseLeave={() => setHoveredSliceId(null)}
                style={{ opacity: dimmed ? 0.45 : 1 }}
                className="flex min-w-0 flex-col gap-0.5 rounded-lg px-1 py-0.5 transition-opacity"
              >
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden="true"
                      data-usage-dot={slice.id}
                      className="inline-block size-2.5 shrink-0 rounded-[3px]"
                      style={{ backgroundColor: slice.color }}
                    />
                    <span className="truncate text-[13.5px] text-muted" title={slice.label}>
                      {slice.label}
                    </span>
                  </span>
                  <span className="shrink-0 text-[13.5px] font-medium tabular-nums text-fg">
                    {primaryMetric}
                  </span>
                </div>
                <div className="pl-[18px] text-xs text-faint tabular-nums">
                  {secondaryMetric}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <p data-usage-empty="true" className="mt-4 text-[13.5px] text-muted">
          {activeView.hasLimit && activeView.limitPercent !== null && activeView.limitPercent > 0
            ? t("settings.usage.outsideBotTurns")
            : t("settings.usage.noBotUsage")}
        </p>
      )}

      {/* Crisp Pure-SVG Stacked Area Chart */}
      {hasAnyChartData && (
        <StackedAreaChart
          days={activeView.days}
          group={groupView}
          mode={chartMode}
          hoveredSliceId={hoveredSliceId}
          onSelectSlice={setHoveredSliceId}
        />
      )}

      {shareOpen && shareData && (
        <UsageShareCardDialog data={shareData} onClose={() => setShareOpen(false)} />
      )}
    </section>
  );
}
