// "Share usage card": a 1200×675 PNG summary of the selected Usage window that is safe to post anywhere.
//
// Privacy is the whole point, so the card is built in two steps. `buildUsageShareCardData` copies only
// lab-level aggregates out of the dashboard response into a fresh object (total tokens, turns, cache hit
// rate, per-lab token shares and daily per-lab tokens). Nothing else crosses over: no bot, project, model,
// account or host names, no spend, no prompts, no install ids. Lab names and colors come from the fixed
// USAGE_LABS table, never from the server's slice labels. The renderer then draws only that object, so
// whatever the user has selected on screen ("By Bot", "By model", a lab tab) cannot leak into the image.
//
// Rendering uses a plain 2D canvas with system fonts and no images, so nothing is fetched and
// `canvas.toBlob` can never be tainted.
import {
  USAGE_LAB_ORDER,
  USAGE_LABS,
  type UsageDashboardResponse,
  type UsageDashboardView,
  type UsageLabId,
} from "../../../shared/usage.mts";

export const SHARE_CARD_WIDTH = 1200;
export const SHARE_CARD_HEIGHT = 675;
/** Pixel density of the exported PNG (2400×1350 pixels for a 1200×675 card). */
export const SHARE_CARD_SCALE = 2;
export const SHARE_CARD_WATERMARK = "Self-hosted on Threebot · ";
export const SHARE_CARD_WATERMARK_LINK = "threebot.dev/stats";
export const SHARE_CARD_LICENSE = "MIT open source";

export type UsageShareCardLab = {
  id: UsageLabId;
  name: string;
  color: string;
  tokens: number;
  /** Share of all lab tokens in tenths of a percent; the labs always add up to exactly 100. */
  percent: number;
  /** Tokens per day, aligned with `UsageShareCardData.days`. */
  dailyTokens: number[];
};

export type UsageShareCardData = {
  rangeDays: 7 | 30;
  /** `YYYY-MM-DD` day keys of the window, oldest first. */
  days: string[];
  totalTokens: number;
  turns: number;
  /** Cache reads as a percentage of all input tokens (one decimal), or null when there was no input. */
  cacheHitPercent: number | null;
  labs: UsageShareCardLab[];
};

export type UsageShareCardLabels = {
  heading: string;
  /** e.g. "7 days · Dec 14 – Dec 20". */
  period: string;
  tokensUnit: string;
  turns: string;
  cacheHitRate: string;
  labShare: string;
  dailyActivity: string;
  /** Display name for the "other" lab. */
  otherLab: string;
  formatNumber?: (value: number) => string;
  formatDay?: (ymd: string) => string;
};

export const DEFAULT_SHARE_CARD_LABELS: UsageShareCardLabels = {
  heading: "AI usage",
  period: "",
  tokensUnit: "tokens",
  turns: "Turns",
  cacheHitRate: "Prompt cache hit rate",
  labShare: "Share by AI lab",
  dailyActivity: "Daily activity",
  otherLab: "Other models",
};

const finiteNonNeg = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

const knownLab = (id: unknown): UsageLabId =>
  typeof id === "string" && Object.prototype.hasOwnProperty.call(USAGE_LABS, id) ? (id as UsageLabId) : "other";

/** The all-labs view when the response has one, so a lab tab on screen doesn't narrow the card. */
function shareSourceView(data: UsageDashboardResponse): UsageDashboardView | null {
  return data.views?.all ?? data.view ?? null;
}

/** Split 100% across `weights` in tenths with the largest-remainder method, so the parts sum to exactly 100. */
export function apportionPercents(weights: readonly number[]): number[] {
  const total = weights.reduce((sum, w) => sum + finiteNonNeg(w), 0);
  if (total <= 0) return weights.map(() => 0);
  const exact = weights.map((w) => (finiteNonNeg(w) / total) * 1000);
  const floors = exact.map(Math.floor);
  let left = 1000 - floors.reduce((sum, n) => sum + n, 0);
  const order = exact
    .map((value, index) => ({ index, rest: value - floors[index]! }))
    .sort((a, b) => b.rest - a.rest || a.index - b.index);
  for (const { index } of order) {
    if (left <= 0) break;
    floors[index]! += 1;
    left -= 1;
  }
  return floors.map((tenths) => tenths / 10);
}

/**
 * Extract the zero-PII share-card payload from a dashboard response, or null when there is no lab usage
 * to show. Only lab-level aggregates are copied; see the note at the top of this file.
 */
export function buildUsageShareCardData(
  data: UsageDashboardResponse | null | undefined,
  rangeDays: 7 | 30,
): UsageShareCardData | null {
  if (!data) return null;
  const view = shareSourceView(data);
  const slices = view?.groups?.lab?.slices;
  if (!view || !Array.isArray(slices)) return null;
  const days = Array.isArray(view.days) ? view.days.filter((day): day is string => typeof day === "string").map((day) => day.slice(0, 10)) : [];

  const byLab = new Map<UsageLabId, { tokens: number; dailyTokens: number[] }>();
  for (const slice of slices) {
    const id = knownLab(slice?.id);
    const entry = byLab.get(id) ?? { tokens: 0, dailyTokens: days.map(() => 0) };
    entry.tokens += finiteNonNeg(slice?.tokens);
    const daily = Array.isArray(slice?.dailyTokens) ? slice.dailyTokens : [];
    for (let i = 0; i < days.length; i++) entry.dailyTokens[i]! += finiteNonNeg(daily[i]);
    byLab.set(id, entry);
  }

  const ordered = [...byLab.entries()]
    .filter(([, entry]) => entry.tokens > 0)
    .sort(([aId, a], [bId, b]) => {
      if (aId === "other" && bId !== "other") return 1;
      if (bId === "other" && aId !== "other") return -1;
      return b.tokens - a.tokens || USAGE_LAB_ORDER.indexOf(aId) - USAGE_LAB_ORDER.indexOf(bId);
    });
  if (!ordered.length) return null;

  const percents = apportionPercents(ordered.map(([, entry]) => entry.tokens));
  const labs: UsageShareCardLab[] = ordered.map(([id, entry], index) => ({
    id,
    name: USAGE_LABS[id].name,
    color: USAGE_LABS[id].color,
    tokens: entry.tokens,
    percent: percents[index]!,
    dailyTokens: entry.dailyTokens,
  }));

  const labTokens = labs.reduce((sum, lab) => sum + lab.tokens, 0);
  const inputTokens = finiteNonNeg(view.inputTokens);
  const cachedTokens = Math.min(finiteNonNeg(view.cachedTokens), inputTokens);
  return {
    rangeDays,
    days,
    totalTokens: Math.max(finiteNonNeg(view.totalTokens), labTokens),
    turns: Math.round(finiteNonNeg(view.turns)),
    cacheHitPercent: inputTokens > 0 ? Math.round((cachedTokens / inputTokens) * 1000) / 10 : null,
    labs,
  };
}

/** Compact token count with three significant figures: `1.29B`, `12.3M`, `456k`, `980`. */
export function formatShareTokens(value: number): string {
  const n = finiteNonNeg(value);
  if (n < 1000) return String(Math.round(n));
  const units: Array<[number, string]> = [[1e3, "k"], [1e6, "M"], [1e9, "B"], [1e12, "T"]];
  for (let i = 0; i < units.length; i++) {
    const [size, suffix] = units[i]!;
    const scaled = n / size;
    const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
    const rounded = Number(scaled.toFixed(digits));
    if (rounded < 1000 || i === units.length - 1) return `${rounded}${suffix}`;
  }
  return String(Math.round(n));
}

/** `60%`, `39.5%`, and `<0.1%` for a lab that used tokens but rounds to nothing. */
export function formatSharePercent(percent: number, hasUsage = true): string {
  if (!Number.isFinite(percent) || percent <= 0) return hasUsage ? "<0.1%" : "0%";
  return `${Number.isInteger(percent) ? percent : percent.toFixed(1)}%`;
}

/** Cache hit rate: whole percent from 10% up (`87%`), one decimal below (`4.5%`). */
export function formatCachePercent(percent: number): string {
  if (!Number.isFinite(percent) || percent <= 0) return "0%";
  if (percent >= 10) return `${Math.min(100, Math.round(percent))}%`;
  return `${Number(percent.toFixed(1))}%`;
}

export function usageShareCardFilename(rangeDays: 7 | 30): string {
  return `threebot-usage-${rangeDays}d.png`;
}

// ---------- Canvas rendering ----------

const COLORS = {
  background: "#0b0a12",
  panel: "#110f1b",
  accent: "#A97EFE",
  text: "#f4f1ff",
  muted: "#a49cbf",
  faint: "#6f6889",
  track: "rgba(255,255,255,0.06)",
  border: "rgba(169,126,254,0.18)",
  divider: "rgba(255,255,255,0.07)",
};

const FONT_STACK = `-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, Roboto, "Helvetica Neue", Arial, "Noto Sans", "PingFang SC", "Hiragino Sans", "Malgun Gothic", sans-serif`;
const font = (size: number, weight = 400) => `${weight} ${size}px ${FONT_STACK}`;

/** The slice of CanvasRenderingContext2D the card uses, so tests can draw into a recorder. */
export type ShareCardContext = Pick<
  CanvasRenderingContext2D,
  | "save" | "restore" | "scale" | "beginPath" | "closePath" | "moveTo" | "lineTo" | "arcTo" | "arc" | "rect"
  | "fill" | "stroke" | "clip" | "fillRect" | "fillText" | "measureText" | "createLinearGradient" | "createRadialGradient"
  | "fillStyle" | "strokeStyle" | "lineWidth" | "font" | "textAlign" | "textBaseline" | "globalAlpha"
>;

function roundedRect(ctx: ShareCardContext, x: number, y: number, w: number, h: number, r: number) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.arcTo(x + w, y, x + w, y + radius, radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.arcTo(x + w, y + h, x + w - radius, y + h, radius);
  ctx.lineTo(x + radius, y + h);
  ctx.arcTo(x, y + h, x, y + h - radius, radius);
  ctx.lineTo(x, y + radius);
  ctx.arcTo(x, y, x + radius, y, radius);
  ctx.closePath();
}

function text(ctx: ShareCardContext, value: string, x: number, y: number, size: number, color: string, { weight = 400, align = "left" as CanvasTextAlign } = {}) {
  ctx.font = font(size, weight);
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.fillText(value, x, y);
  return ctx.measureText(value).width;
}

function defaultFormatDay(ymd: string): string {
  const ms = Date.parse(ymd);
  if (!Number.isFinite(ms)) return ymd;
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(ms);
}

/** Draw the card at 1200×675 logical units. The caller scales the context for high-DPI output. */
export function drawUsageShareCard(ctx: ShareCardContext, data: UsageShareCardData, labelsInput: Partial<UsageShareCardLabels> = {}): void {
  const labels: UsageShareCardLabels = { ...DEFAULT_SHARE_CARD_LABELS, ...labelsInput };
  const formatNumber = labels.formatNumber ?? ((value: number) => new Intl.NumberFormat("en-US").format(value));
  const formatDay = labels.formatDay ?? defaultFormatDay;
  const labName = (lab: UsageShareCardLab) => (lab.id === "other" ? labels.otherLab : lab.name);
  const W = SHARE_CARD_WIDTH;
  const H = SHARE_CARD_HEIGHT;
  const x0 = 80;
  const x1 = W - 80;
  const innerW = x1 - x0;

  ctx.save();
  ctx.textBaseline = "alphabetic";

  // Backdrop with a soft accent glow, then the card panel.
  ctx.fillStyle = COLORS.background;
  ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(W - 160, 40, 0, W - 160, 40, 560);
  glow.addColorStop(0, "rgba(169,126,254,0.20)");
  glow.addColorStop(1, "rgba(169,126,254,0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  roundedRect(ctx, 32, 32, W - 64, H - 64, 28);
  ctx.fillStyle = COLORS.panel;
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = COLORS.border;
  ctx.stroke();

  // Header: brand mark + heading on the left, period on the right.
  ctx.beginPath();
  ctx.arc(x0 + 9, 92, 9, 0, Math.PI * 2);
  ctx.fillStyle = COLORS.accent;
  ctx.fill();
  const brandWidth = text(ctx, "Threebot", x0 + 28, 100, 22, COLORS.text, { weight: 700 });
  text(ctx, `·  ${labels.heading}`, x0 + 28 + brandWidth + 10, 100, 20, COLORS.muted);
  if (labels.period) text(ctx, labels.period, x1, 100, 18, COLORS.muted, { align: "right" });

  // Hero: total tokens, then turns and cache hit rate as stat blocks on the right.
  const heroWidth = text(ctx, formatShareTokens(data.totalTokens), x0, 222, 92, COLORS.text, { weight: 700 });
  text(ctx, labels.tokensUnit, x0 + heroWidth + 14, 222, 30, COLORS.muted, { weight: 500 });

  const stats: Array<{ label: string; value: string; color: string }> = [
    { label: labels.turns, value: formatNumber(data.turns), color: COLORS.text },
  ];
  if (data.cacheHitPercent !== null) {
    stats.push({ label: labels.cacheHitRate, value: formatCachePercent(data.cacheHitPercent), color: COLORS.accent });
  }
  let statRight = x1;
  for (const stat of [...stats].reverse()) {
    ctx.font = font(16, 500);
    const labelWidth = ctx.measureText(stat.label).width;
    ctx.font = font(44, 700);
    const valueWidth = ctx.measureText(stat.value).width;
    const blockWidth = Math.max(labelWidth, valueWidth);
    const left = statRight - blockWidth;
    text(ctx, stat.label, left, 168, 16, COLORS.muted, { weight: 500 });
    text(ctx, stat.value, left, 220, 44, stat.color, { weight: 700 });
    statRight = left - 56;
  }

  // Lab share: one stacked bar plus a legend.
  text(ctx, labels.labShare, x0, 288, 16, COLORS.muted, { weight: 500 });
  const barY = 304;
  const barH = 22;
  ctx.save();
  roundedRect(ctx, x0, barY, innerW, barH, barH / 2);
  ctx.fillStyle = COLORS.track;
  ctx.fill();
  ctx.clip();
  const gap = 4;
  const visible = data.labs.filter((lab) => lab.tokens > 0);
  const totalLabTokens = visible.reduce((sum, lab) => sum + lab.tokens, 0) || 1;
  const usable = innerW - gap * Math.max(0, visible.length - 1);
  let cursor = x0;
  visible.forEach((lab, index) => {
    const last = index === visible.length - 1;
    const width = last ? x1 - cursor : Math.max(6, (lab.tokens / totalLabTokens) * usable);
    ctx.fillStyle = lab.color;
    ctx.fillRect(cursor, barY, Math.max(0, width), barH);
    cursor += width + gap;
  });
  ctx.restore();

  let legendX = x0;
  let legendY = 362;
  for (const lab of data.labs) {
    const name = labName(lab);
    const pct = formatSharePercent(lab.percent, lab.tokens > 0);
    ctx.font = font(19, 400);
    const nameWidth = ctx.measureText(name).width;
    ctx.font = font(19, 700);
    const pctWidth = ctx.measureText(pct).width;
    const itemWidth = 22 + nameWidth + 10 + pctWidth;
    if (legendX > x0 && legendX + itemWidth > x1) {
      legendX = x0;
      legendY += 30;
    }
    roundedRect(ctx, legendX, legendY - 14, 13, 13, 3.5);
    ctx.fillStyle = lab.color;
    ctx.fill();
    text(ctx, name, legendX + 22, legendY, 19, "#e6e0f5");
    text(ctx, pct, legendX + 22 + nameWidth + 10, legendY, 19, COLORS.text, { weight: 700 });
    legendX += itemWidth + 36;
  }

  // Daily activity: one stacked bar per day.
  const chartLabelY = Math.max(424, legendY + 58);
  text(ctx, labels.dailyActivity, x0, chartLabelY, 16, COLORS.muted, { weight: 500 });
  const chartTop = chartLabelY + 16;
  const chartBottom = 548;
  const chartH = Math.max(40, chartBottom - chartTop);
  const dayCount = data.days.length;
  const dailyTotals = data.days.map((_, i) => data.labs.reduce((sum, lab) => sum + finiteNonNeg(lab.dailyTokens[i]), 0));
  const peak = Math.max(0, ...dailyTotals);
  if (dayCount > 0) {
    const slot = innerW / dayCount;
    const barWidth = Math.min(64, Math.max(4, slot * 0.62));
    const radius = Math.min(5, barWidth / 2);
    data.days.forEach((_, i) => {
      const cx = x0 + slot * i + slot / 2;
      const left = cx - barWidth / 2;
      const total = dailyTotals[i]!;
      if (total <= 0 || peak <= 0) {
        roundedRect(ctx, left, chartBottom - 3, barWidth, 3, 1.5);
        ctx.fillStyle = COLORS.track;
        ctx.fill();
        return;
      }
      const height = Math.max(3, (total / peak) * chartH);
      ctx.save();
      roundedRect(ctx, left, chartBottom - height, barWidth, height, radius);
      ctx.clip();
      let y = chartBottom;
      for (const lab of data.labs) {
        const value = finiteNonNeg(lab.dailyTokens[i]);
        if (value <= 0) continue;
        const segment = (value / total) * height;
        ctx.fillStyle = lab.color;
        ctx.fillRect(left, y - segment, barWidth, segment + 0.5);
        y -= segment;
      }
      ctx.restore();
    });
    // First and last day under their bars, kept inside the card's margins.
    const dayLabel = (index: number) => {
      const label = formatDay(data.days[index]!);
      ctx.font = font(15, 400);
      const width = ctx.measureText(label).width;
      const center = x0 + slot * index + slot / 2;
      const left = Math.min(x1 - width, Math.max(x0, center - width / 2));
      text(ctx, label, left, 574, 15, COLORS.faint);
    };
    dayLabel(0);
    if (dayCount > 1) dayLabel(dayCount - 1);
  }

  // Footer watermark.
  ctx.fillStyle = COLORS.divider;
  ctx.fillRect(x0, 592, innerW, 1);
  const markWidth = text(ctx, SHARE_CARD_WATERMARK, x0, 624, 17, COLORS.muted, { weight: 500 });
  text(ctx, SHARE_CARD_WATERMARK_LINK, x0 + markWidth, 624, 17, COLORS.accent, { weight: 600 });
  text(ctx, SHARE_CARD_LICENSE, x1, 624, 15, COLORS.faint, { align: "right" });

  ctx.restore();
}

type ShareCardCanvas = {
  width: number;
  height: number;
  getContext(type: "2d"): unknown;
  toBlob(callback: (blob: Blob | null) => void, type?: string): void;
};

export class ShareCardError extends Error {
  reason: "unsupported" | "failed";
  constructor(message: string, reason: "unsupported" | "failed") {
    super(message);
    this.name = "ShareCardError";
    this.reason = reason;
  }
}

/** Render the card to a PNG blob at `scale`× density (2400×1350 pixels by default). */
export async function renderUsageShareCardPng(
  data: UsageShareCardData,
  labels: Partial<UsageShareCardLabels> = {},
  { scale = SHARE_CARD_SCALE, createCanvas }: { scale?: number; createCanvas?: () => ShareCardCanvas } = {},
): Promise<Blob> {
  const make = createCanvas ?? (() => {
    if (typeof document === "undefined") throw new ShareCardError("Canvas isn't available here.", "unsupported");
    return document.createElement("canvas") as ShareCardCanvas;
  });
  const canvas = make();
  const density = Number.isFinite(scale) && scale > 0 ? Math.min(4, scale) : SHARE_CARD_SCALE;
  canvas.width = Math.round(SHARE_CARD_WIDTH * density);
  canvas.height = Math.round(SHARE_CARD_HEIGHT * density);
  const ctx = canvas.getContext("2d") as ShareCardContext | null;
  if (!ctx) throw new ShareCardError("Canvas isn't available here.", "unsupported");
  ctx.save();
  ctx.scale(density, density);
  drawUsageShareCard(ctx, data, labels);
  ctx.restore();
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new ShareCardError("Couldn't make the PNG.", "failed"))), "image/png");
  });
}

type ClipboardEnv = {
  clipboard?: Pick<Clipboard, "write"> | undefined;
  ClipboardItemCtor?: typeof ClipboardItem | undefined;
};

/** Whether this browser can put a PNG on the clipboard. */
export function canCopyShareCard(env: ClipboardEnv = {}): boolean {
  const clipboard = "clipboard" in env ? env.clipboard : typeof navigator === "undefined" ? undefined : navigator.clipboard;
  const Ctor = "ClipboardItemCtor" in env ? env.ClipboardItemCtor : globalThis.ClipboardItem;
  return typeof clipboard?.write === "function" && typeof Ctor === "function";
}

/** Put the card PNG on the clipboard. Rejects with a ShareCardError("unsupported") where that can't work. */
export async function copyUsageShareCardPng(png: Blob | Promise<Blob>, env: ClipboardEnv = {}): Promise<void> {
  const clipboard = "clipboard" in env ? env.clipboard : typeof navigator === "undefined" ? undefined : navigator.clipboard;
  const Ctor = "ClipboardItemCtor" in env ? env.ClipboardItemCtor : globalThis.ClipboardItem;
  if (typeof clipboard?.write !== "function" || typeof Ctor !== "function") {
    throw new ShareCardError("Copying images isn't supported in this browser.", "unsupported");
  }
  try {
    await clipboard.write([new Ctor({ "image/png": png })]);
  } catch {
    throw new ShareCardError("Couldn't copy the image.", "failed");
  }
}

/** Save the card PNG through a temporary download link. */
export function downloadUsageShareCardPng(png: Blob, rangeDays: 7 | 30): void {
  const url = URL.createObjectURL(png);
  const link = document.createElement("a");
  link.href = url;
  link.download = usageShareCardFilename(rangeDays);
  link.hidden = true;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
