export { safeDownloadFilename, triggerBlobDownload } from "./download.ts";

// Protocol, security policy, width-breakpoint height resolver, LRU measured-height cache,
// WCAG 3:1 contrast solver, and standalone HTML/PNG helpers for Threebot's `html_render` engine.
import {
  type Rgba as RgbaColor, parseHexColor, clampByte, formatHex as rgbaToHex,
  compositeOver as compositeRgbaOver, mixRgba as mixRgbaColors,
  relativeLuminance as relativeLuminanceRgba, contrastRatio as contrastRatioRgba,
} from "./color";
import { injectBotPageHead } from "./workspacePage";
import { htmlRenderLinkNeedsConfirmation, installHtmlRenderLinkGuard } from "./htmlRenderLinkGuard";
export { type RgbaColor, rgbaToHex, compositeRgbaOver, mixRgbaColors, relativeLuminanceRgba, contrastRatioRgba };

export const HTML_RENDER_SANDBOX = "allow-scripts" as const;

export const HTML_RENDER_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'" as const;

export const HTML_RENDER_MIN_HEIGHT = 64;
export const HTML_RENDER_DEFAULT_HEIGHT = 480;
export const HTML_RENDER_MAX_FIT_HEIGHT = 20_000;
export const HTML_RENDER_HEIGHT_CACHE_MAX = 200;
export const HTML_RENDER_WIDTH_BUCKET_PX = 8;

export const HTML_RENDER_DIALOG_MAX_WIDTH = 1144;
export const HTML_RENDER_ZOOM_MIN = 0.5;
export const HTML_RENDER_ZOOM_MAX = 2;
export const HTML_RENDER_ZOOM_STEP = 0.25;

export const HTML_RENDER_THEME_MESSAGE_TYPE = "t3-html-render-theme" as const;
export const HTML_RENDER_RESIZE_MESSAGE_TYPE = "t3-html-render-resize" as const;
export const HTML_RENDER_SHORTCUT_MESSAGE_TYPE = "t3-html-render-shortcut" as const;
export const HTML_RENDER_READY_MESSAGE_TYPE = "t3-html-render-ready" as const;
/** Threebot bridge request to open an external `http(s)` link in a new browser tab. */
export const HTML_RENDER_OPEN_LINK_MESSAGE_TYPE = "t3-html-render-open-link" as const;
/**
 * Host reply asking a frame to scroll to one of its own anchors (`hash` is `""` for the top): T3 Code's
 * bootstrap turns in-page `#anchor` clicks into `ui/open-link` requests for the host page's URL.
 */
export const HTML_RENDER_ANCHOR_MESSAGE_TYPE = "t3-html-render-anchor" as const;
/** T3 Code's `html_render` bootstrap (and MCP Apps) JSON-RPC request to open an external link. */
export const HTML_RENDER_JSONRPC_OPEN_LINK_METHOD = "ui/open-link" as const;
/** Threebot bridge request to scroll the host so an in-page `#anchor` target inside the frame is in view. */
export const HTML_RENDER_SCROLL_MESSAGE_TYPE = "t3-html-render-scroll" as const;
/** Longest link URL the host will open; anything longer is treated as hostile payload, not a link. */
export const HTML_RENDER_MAX_LINK_URL_LENGTH = 32_768;
/** SVG 1.1 links (`<a xlink:href>`) carry their target in this namespace. */
const XLINK_NAMESPACE = "http://www.w3.org/1999/xlink";
/** Only SVG `<a>` elements honor `xlink:href`; an HTML `<a>` with one is not a link. */
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
/** Threebot's own scripts in a frame's HTML, which a download or a re-wrap must not carry twice. */
// `</script >` (whitespace before `>`) closes a script too.
const THREEBOT_BRIDGE_SCRIPT_RE = /<script\b[^>]*data-t3-html-(?:render|link)-bridge[^>]*>[\s\S]*?<\/script\s*>/gi;

export type WidthHeightBreakpoint = readonly [width: number, height: number];

export type HtmlRenderChartPalette = readonly [string, string, string, string, string, string];

export type HtmlRenderThemeTokens = {
  colorScheme: "dark" | "light";
  dark: boolean;
  palette: string;
  themeId: string;
  background: string;
  surface: string;
  elevated: string;
  foreground: string;
  mutedForeground: string;
  border: string;
  borderStrong: string;
  accent: string;
  accentForeground: string;
  danger: string;
  warning: string;
  success: string;
  info: string;
  charts: HtmlRenderChartPalette;
  fontSans: string;
  fontMono: string;
  radius: string;
  cssVariables: Readonly<Record<string, string>>;
};

export type HtmlPreviewThemePayload = {
  mode: "dark" | "light";
  colorScheme: "dark" | "light";
  palette: string;
  themeId: string;
  background: string;
  surface: string;
  foreground: string;
  mutedForeground: string;
  border: string;
  accent: string;
  accentForeground: string;
  charts: HtmlRenderChartPalette;
  fontSans: string;
  fontMono: string;
  cssVariables: Readonly<Record<string, string>>;
  css: string;
};

export type HtmlRenderThemeMessage = {
  type: typeof HTML_RENDER_THEME_MESSAGE_TYPE;
  colorScheme: "dark" | "light";
  css: string;
  variables: Readonly<Record<string, string>>;
  theme: HtmlPreviewThemePayload;
  forwardCommandPaletteShortcut?: boolean;
};

export type HtmlRenderInboundMessage =
  | { kind: "resize"; height: number; instanceId?: string }
  | { kind: "ready"; instanceId?: string }
  | {
      kind: "shortcut";
      key: "Escape" | "k";
      metaKey: boolean;
      ctrlKey: boolean;
      shiftKey: boolean;
      altKey: boolean;
      instanceId?: string;
    }
  | { kind: "scroll"; top: number; instanceId?: string }
  | HtmlRenderOpenLinkMessage;

/**
 * A validated request from a frame to open an external link. `jsonRpcId` is set when it came from
 * T3 Code's JSON-RPC `ui/open-link` bootstrap, which expects a `{ result: {} }` reply.
 * `metaKey` / `ctrlKey` / `shiftKey` say how the link was clicked (T3 Code's bootstrap sends no
 * `shiftKey`, so it is `false` there). They are informational: a web page cannot pick a new tab over a new
 * window, so every accepted request, plain or modified, opens with
 * `window.open(url, "_blank", "noopener,noreferrer")`.
 */
export type HtmlRenderOpenLinkMessage = {
  kind: "open-link";
  url: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  instanceId?: string;
  jsonRpcId?: string | number;
};

// ---------- Color parsing & WCAG contrast math ----------

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function parseAlphaToken(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") return 1;
  const trimmed = raw.trim();
  if (trimmed.endsWith("%")) {
    const n = Number.parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(n) ? clamp01(n / 100) : null;
  }
  const n = Number.parseFloat(trimmed);
  return Number.isFinite(n) ? clamp01(n) : null;
}

function parseAngleDegrees(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "none") return 0;
  if (trimmed.endsWith("deg")) {
    const n = Number.parseFloat(trimmed.slice(0, -3));
    return Number.isFinite(n) ? n : null;
  }
  if (trimmed.endsWith("rad")) {
    const n = Number.parseFloat(trimmed.slice(0, -3));
    return Number.isFinite(n) ? (n * 180) / Math.PI : null;
  }
  if (trimmed.endsWith("grad")) {
    const n = Number.parseFloat(trimmed.slice(0, -4));
    return Number.isFinite(n) ? n * 0.9 : null;
  }
  if (trimmed.endsWith("turn")) {
    const n = Number.parseFloat(trimmed.slice(0, -4));
    return Number.isFinite(n) ? n * 360 : null;
  }
  const n = Number.parseFloat(trimmed);
  return Number.isFinite(n) ? n : null;
}

function linearToSrgbByte(linear: number): number {
  const clamped = clamp01(linear);
  const encoded = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
  return clampByte(encoded * 255);
}

/** Convert OKLCH (L in 0..1, C >= 0, H in degrees) to sRGB RGBA. */
export function oklchToRgba(L: number, C: number, H: number, alpha = 1): RgbaColor {
  const hRad = (H * Math.PI) / 180;
  const a = C * Math.cos(hRad);
  const b = C * Math.sin(hRad);

  // OKLab -> LMS (Björn Ottosson exact matrices)
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const rLin = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  return [linearToSrgbByte(rLin), linearToSrgbByte(gLin), linearToSrgbByte(bLin), clamp01(alpha)];
}

function hslToRgba(hDeg: number, sPct: number, lPct: number, alpha = 1): RgbaColor {
  const h = ((hDeg % 360) + 360) % 360;
  const s = clamp01(sPct / 100);
  const l = clamp01(lPct / 100);
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [clampByte((r + m) * 255), clampByte((g + m) * 255), clampByte((b + m) * 255), clamp01(alpha)];
}

function parseRgbChannel(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.endsWith("%")) {
    const n = Number.parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(n) ? clampByte((n / 100) * 255) : null;
  }
  const n = Number.parseFloat(trimmed);
  return Number.isFinite(n) ? clampByte(n) : null;
}

/**
 * Parse CSS color values (`#hex`, `rgb()`, `rgba()`, `hsl()`, `hsla()`, `oklch()`,
 * `color(srgb ...)`, `transparent`) into normalized `[r, g, b, a]` channels.
 */
export function parseCssColor(input: string | null | undefined): RgbaColor | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === "transparent") return [0, 0, 0, 0];
  if (trimmed === "black") return [0, 0, 0, 1];
  if (trimmed === "white") return [255, 255, 255, 1];

  if (trimmed.startsWith("#")) return parseHexColor(trimmed);

  // rgb(...) / rgba(...)
  const rgbMatch = /^rgba?\(([^)]+)\)$/.exec(trimmed);
  if (rgbMatch) {
    const body = rgbMatch[1].trim();
    let channels: string[];
    let alphaRaw: string | undefined;
    if (body.includes(",")) {
      const parts = body.split(",").map((s) => s.trim());
      if (parts.length !== 3 && parts.length !== 4) return null;
      channels = parts.slice(0, 3);
      alphaRaw = parts[3];
    } else {
      const [left, right] = body.split("/").map((s) => s.trim());
      channels = left.split(/\s+/).filter(Boolean);
      if (channels.length !== 3) return null;
      alphaRaw = right;
    }
    const r = parseRgbChannel(channels[0]);
    const g = parseRgbChannel(channels[1]);
    const b = parseRgbChannel(channels[2]);
    const a = parseAlphaToken(alphaRaw);
    if (r === null || g === null || b === null || a === null) return null;
    return [r, g, b, a];
  }

  // oklch(L C H [/ a])
  const oklchMatch = /^oklch\(([^)]+)\)$/.exec(trimmed);
  if (oklchMatch) {
    const [left, right] = oklchMatch[1].trim().split("/").map((s) => s.trim());
    const parts = left.split(/\s+/).filter(Boolean);
    if (parts.length !== 3) return null;
    const rawL = parts[0];
    const L = rawL.endsWith("%") ? Number.parseFloat(rawL.slice(0, -1)) / 100 : Number.parseFloat(rawL);
    const rawC = parts[1];
    const C = rawC.endsWith("%") ? (Number.parseFloat(rawC.slice(0, -1)) / 100) * 0.4 : Number.parseFloat(rawC);
    const H = parseAngleDegrees(parts[2]);
    const alpha = parseAlphaToken(right);
    if (!Number.isFinite(L) || !Number.isFinite(C) || H === null || alpha === null) return null;
    return oklchToRgba(clamp01(L), Math.max(0, C), H, alpha);
  }

  // hsl(...) / hsla(...)
  const hslMatch = /^hsla?\(([^)]+)\)$/.exec(trimmed);
  if (hslMatch) {
    const body = hslMatch[1].trim();
    let channels: string[];
    let alphaRaw: string | undefined;
    if (body.includes(",")) {
      const parts = body.split(",").map((s) => s.trim());
      if (parts.length !== 3 && parts.length !== 4) return null;
      channels = parts.slice(0, 3);
      alphaRaw = parts[3];
    } else {
      const [left, right] = body.split("/").map((s) => s.trim());
      channels = left.split(/\s+/).filter(Boolean);
      if (channels.length !== 3) return null;
      alphaRaw = right;
    }
    const h = parseAngleDegrees(channels[0]);
    const s = Number.parseFloat(channels[1].replace(/%$/, ""));
    const l = Number.parseFloat(channels[2].replace(/%$/, ""));
    const a = parseAlphaToken(alphaRaw);
    if (h === null || !Number.isFinite(s) || !Number.isFinite(l) || a === null) return null;
    return hslToRgba(h, s, l, a);
  }

  // color(srgb r g b [/ a])
  const srgbMatch = /^color\(\s*srgb\s+([^)]+)\)$/.exec(trimmed);
  if (srgbMatch) {
    const [left, right] = srgbMatch[1].trim().split("/").map((s) => s.trim());
    const parts = left.split(/\s+/).filter(Boolean);
    if (parts.length !== 3) return null;
    const nums = parts.map((token) =>
      token.endsWith("%") ? Number.parseFloat(token.slice(0, -1)) / 100 : Number.parseFloat(token),
    );
    const a = parseAlphaToken(right);
    if (nums.some((n) => !Number.isFinite(n)) || a === null) return null;
    return [clampByte(nums[0] * 255), clampByte(nums[1] * 255), clampByte(nums[2] * 255), a];
  }

  return null;
}

export function contrastRatioCss(fg: string, bg: string): number | null {
  const parsedFg = parseCssColor(fg);
  const parsedBg = parseCssColor(bg);
  if (!parsedFg || !parsedBg) return null;
  return contrastRatioRgba(parsedFg, parsedBg);
}

/**
 * Guarantee WCAG 1.4.11 Non-text Contrast (>= 3:1 by default) for a graphic/accent color `fg`
 * rendered on background `bg`. Preserves hue while finding the minimal lightness adjustment
 * toward white or near-black that satisfies `minContrast`.
 */
export function graphicColorOn(fg: string, bg: string, minContrast = 3): string {
  const parsedBg = parseCssColor(bg);
  const parsedFg = parseCssColor(fg);
  if (!parsedBg || !parsedFg) return fg;

  const opaqueBg: RgbaColor = [parsedBg[0], parsedBg[1], parsedBg[2], 1];
  const resolvedFg: RgbaColor =
    parsedFg[3] < 1 ? compositeRgbaOver(parsedFg, opaqueBg) : [parsedFg[0], parsedFg[1], parsedFg[2], 1];

  if (contrastRatioRgba(resolvedFg, opaqueBg) >= minContrast) {
    return rgbaToHex(resolvedFg);
  }

  const bgLum = relativeLuminanceRgba(opaqueBg);
  const white: RgbaColor = [255, 255, 255, 1];
  const black: RgbaColor = [0, 0, 0, 1];
  const primaryTarget = bgLum < 0.18 ? white : black;
  const secondaryTarget = bgLum < 0.18 ? black : white;

  for (const target of [primaryTarget, secondaryTarget]) {
    if (contrastRatioRgba(target, opaqueBg) < minContrast) continue;
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 16; i++) {
      const mid = (lo + hi) / 2;
      const candidate = mixRgbaColors(resolvedFg, target, mid);
      if (contrastRatioRgba(candidate, opaqueBg) >= minContrast) {
        hi = mid;
      } else {
        lo = mid;
      }
    }
    const solved = mixRgbaColors(resolvedFg, target, hi);
    if (contrastRatioRgba(solved, opaqueBg) >= minContrast) {
      return rgbaToHex(solved);
    }
  }

  return contrastRatioRgba(white, opaqueBg) >= contrastRatioRgba(black, opaqueBg) ? "#ffffff" : "#000000";
}

/** Pick white or dark ink text that clears WCAG AA 4.5:1 on `bg`. */
export function readableTextOn(bg: string): string {
  const parsed = parseCssColor(bg);
  if (!parsed) return "#ffffff";
  const white: RgbaColor = [255, 255, 255, 1];
  const ink: RgbaColor = [15, 17, 23, 1];
  return contrastRatioRgba(white, parsed) >= contrastRatioRgba(ink, parsed) ? "#ffffff" : "#0f1117";
}

function rgbToHueSaturation(rgba: RgbaColor): { hue: number; saturation: number } {
  const r = rgba[0] / 255;
  const g = rgba[1] / 255;
  const b = rgba[2] / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (delta < 0.001) return { hue: 0, saturation: 0 };
  const l = (max + min) / 2;
  const saturation = delta / (1 - Math.abs(2 * l - 1));
  let hue = 0;
  if (max === r) hue = 60 * (((g - b) / delta) % 6);
  else if (max === g) hue = 60 * ((b - r) / delta + 2);
  else hue = 60 * ((r - g) / delta + 4);
  return { hue: (hue + 360) % 360, saturation };
}

function circularHueDistance(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

const CHART_CANDIDATE_ANCHORS_DARK: readonly string[] = [
  "#60a5fa", // sky blue (213°)
  "#34d399", // emerald (160°)
  "#fbbf24", // amber (43°)
  "#c084fc", // violet (270°)
  "#f472b6", // rose/pink (330°)
  "#fb923c", // orange (27°)
  "#22d3ee", // cyan (189°)
  "#a3e635", // lime (83°)
];

const CHART_CANDIDATE_ANCHORS_LIGHT: readonly string[] = [
  "#2563eb", // cobalt blue
  "#059669", // emerald
  "#d97706", // amber
  "#7c3aed", // violet
  "#db2777", // rose
  "#ea580c", // orange
  "#0891b2", // cyan
  "#65a30d", // olive/lime
];

/**
 * Derive 6 visually distinct, WCAG 3:1 accessible chart series colors (`--chart-1`..`--chart-6`)
 * anchored on the active theme's accent color and guaranteed readable against `bg`.
 */
export function buildAccessibleChartPalette(
  accent: string,
  bg: string,
  dark: boolean,
): HtmlRenderChartPalette {
  const parsedAccent = parseCssColor(accent);
  const anchors = dark ? CHART_CANDIDATE_ANCHORS_DARK : CHART_CANDIDATE_ANCHORS_LIGHT;
  const chosen: string[] = [];
  const chosenHues: number[] = [];

  if (parsedAccent) {
    const hs = rgbToHueSaturation(parsedAccent);
    // Use the active theme's accent as --chart-1 whenever it has real chromatic hue.
    if (hs.saturation >= 0.18) {
      const safeAccent = graphicColorOn(accent, bg, 3);
      chosen.push(safeAccent);
      const parsedSafe = parseCssColor(safeAccent);
      chosenHues.push(parsedSafe ? rgbToHueSaturation(parsedSafe).hue : hs.hue);
    }
  }

  for (const candidate of anchors) {
    if (chosen.length >= 6) break;
    const safe = graphicColorOn(candidate, bg, 3);
    if (chosen.includes(safe)) continue;
    const parsed = parseCssColor(safe);
    const hue = parsed ? rgbToHueSaturation(parsed).hue : 0;
    const tooClose = chosenHues.some((existing) => circularHueDistance(existing, hue) < 28);
    if (tooClose) continue;
    chosen.push(safe);
    chosenHues.push(hue);
  }

  // Fill any remaining slots without hue distance restriction if anchors collided tightly.
  for (const candidate of anchors) {
    if (chosen.length >= 6) break;
    const safe = graphicColorOn(candidate, bg, 3);
    if (!chosen.includes(safe)) chosen.push(safe);
  }

  while (chosen.length < 6) {
    const fallbackHue = (chosen.length * 60 + 20) % 360;
    const raw = rgbaToHex(hslToRgba(fallbackHue, 70, dark ? 62 : 44, 1));
    chosen.push(graphicColorOn(raw, bg, 3));
  }

  return [chosen[0], chosen[1], chosen[2], chosen[3], chosen[4], chosen[5]];
}

// ---------- Width-breakpoint height resolution & LRU cache ----------

export function clampHtmlRenderHeight(
  height: number,
  maxHeight = HTML_RENDER_MAX_FIT_HEIGHT,
  minHeight = HTML_RENDER_MIN_HEIGHT,
): number {
  const upper = Math.max(minHeight, Math.min(HTML_RENDER_MAX_FIT_HEIGHT, Math.round(maxHeight)));
  if (!Number.isFinite(height) || height <= 0) {
    return Math.min(upper, Math.max(minHeight, HTML_RENDER_DEFAULT_HEIGHT));
  }
  return Math.min(upper, Math.max(minHeight, Math.ceil(height)));
}

/**
 * Resolve the expected rendered height for `containerWidth` from T3 Code's width-breakpoint array
 * (e.g. `[[320, 920], [640, 620], [1144, 480]]`) via piecewise linear interpolation, clamped to
 * `[HTML_RENDER_MIN_HEIGHT, maxHeight]`.
 */
export function resolveBreakpointHeight(
  heights: ReadonlyArray<WidthHeightBreakpoint> | undefined,
  containerWidth: number,
  fallbackHeight = HTML_RENDER_DEFAULT_HEIGHT,
  maxHeight = HTML_RENDER_MAX_FIT_HEIGHT,
): number {
  const valid = (heights ?? [])
    .filter(
      (pair): pair is WidthHeightBreakpoint =>
        Array.isArray(pair) &&
        pair.length >= 2 &&
        typeof pair[0] === "number" &&
        typeof pair[1] === "number" &&
        Number.isFinite(pair[0]) &&
        Number.isFinite(pair[1]) &&
        pair[0] > 0 &&
        pair[1] > 0,
    )
    .map(([w, h]): WidthHeightBreakpoint => [w, h])
    .sort((a, b) => a[0] - b[0]);

  if (valid.length === 0) {
    return clampHtmlRenderHeight(fallbackHeight, maxHeight);
  }

  // Deduplicate identical widths (latest wins for deterministic sorting).
  const points: WidthHeightBreakpoint[] = [];
  for (const pt of valid) {
    const prev = points[points.length - 1];
    if (prev && prev[0] === pt[0]) points[points.length - 1] = pt;
    else points.push(pt);
  }

  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return clampHtmlRenderHeight(
      Number.isFinite(fallbackHeight) && fallbackHeight > 0 ? fallbackHeight : points[points.length - 1][1],
      maxHeight,
    );
  }

  if (containerWidth <= points[0][0]) {
    return clampHtmlRenderHeight(points[0][1], maxHeight);
  }
  const last = points[points.length - 1];
  if (containerWidth >= last[0]) {
    return clampHtmlRenderHeight(last[1], maxHeight);
  }

  for (let i = 0; i < points.length - 1; i++) {
    const [w0, h0] = points[i];
    const [w1, h1] = points[i + 1];
    if (containerWidth === w0) return clampHtmlRenderHeight(h0, maxHeight);
    if (containerWidth === w1) return clampHtmlRenderHeight(h1, maxHeight);
    if (containerWidth > w0 && containerWidth < w1) {
      const ratio = (containerWidth - w0) / (w1 - w0);
      const interpolated = h0 + (h1 - h0) * ratio;
      return clampHtmlRenderHeight(interpolated, maxHeight);
    }
  }

  return clampHtmlRenderHeight(fallbackHeight, maxHeight);
}

/** Build a stable width-bucketed cache key so 1–3px scrollbar jitters reuse measured heights. */
export function heightCacheKey(
  artifactKey: string,
  containerWidth: number,
  bucketPx = HTML_RENDER_WIDTH_BUCKET_PX,
): string {
  const safeBucket = Math.max(1, Math.round(bucketPx));
  const width =
    Number.isFinite(containerWidth) && containerWidth > 0
      ? Math.max(safeBucket, Math.round(containerWidth / safeBucket) * safeBucket)
      : 0;
  return `${artifactKey}@${width}`;
}

/** Fixed-capacity Least Recently Used (LRU) cache for measured `html_render` heights. */
export class LruHeightCache {
  readonly capacity: number;
  private readonly entries = new Map<string, number>();

  constructor(capacity = HTML_RENDER_HEIGHT_CACHE_MAX) {
    this.capacity = Math.max(1, Math.floor(capacity));
  }

  get size(): number {
    return this.entries.size;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string): number | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    // Refresh recency (move to MRU tail).
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: string, height: number, maxHeight = HTML_RENDER_MAX_FIT_HEIGHT): number | undefined {
    if (!key || !Number.isFinite(height) || height <= 0) return undefined;
    const clamped = clampHtmlRenderHeight(height, maxHeight);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, clamped);
    while (this.entries.size > this.capacity) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    return clamped;
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }
}

/** Shared 200-entry LRU cache of measured iframe content heights across remounts & resizes. */
export const measuredContentHeights = new LruHeightCache(HTML_RENDER_HEIGHT_CACHE_MAX);

export function resolveInitialRenderHeight(options: {
  cacheKey: string;
  containerWidth: number;
  heights?: ReadonlyArray<WidthHeightBreakpoint>;
  fallbackHeight?: number;
  maxHeight?: number;
  cache?: LruHeightCache;
}): number {
  const {
    cacheKey,
    containerWidth,
    heights,
    fallbackHeight = HTML_RENDER_DEFAULT_HEIGHT,
    maxHeight = HTML_RENDER_MAX_FIT_HEIGHT,
    cache = measuredContentHeights,
  } = options;
  const cached = cache.get(heightCacheKey(cacheKey, containerWidth));
  if (cached !== undefined) {
    return clampHtmlRenderHeight(cached, maxHeight);
  }
  return resolveBreakpointHeight(heights, containerWidth, fallbackHeight, maxHeight);
}

// ---------- Zoom reflow math ----------

export function clampHtmlRenderZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  const clamped = Math.min(HTML_RENDER_ZOOM_MAX, Math.max(HTML_RENDER_ZOOM_MIN, zoom));
  return Math.round(clamped * 100) / 100;
}

export function stepHtmlRenderZoom(currentZoom: number, deltaSteps: number): number {
  const next = currentZoom + deltaSteps * HTML_RENDER_ZOOM_STEP;
  return clampHtmlRenderZoom(Math.round(next * 100) / 100);
}

/**
 * Compute the reflowed inner layout width for zoomed dialog viewing (`width / zoom`),
 * matching T3 Code's `HtmlRenderDialog` so zooming reflows responsive layouts cleanly.
 */
export function computeZoomedLayoutWidth(containerWidth: number, zoom: number): number {
  const safeZoom = clampHtmlRenderZoom(zoom);
  const safeWidth = Number.isFinite(containerWidth) && containerWidth > 0 ? containerWidth : HTML_RENDER_DIALOG_MAX_WIDTH;
  return Math.round((safeWidth / safeZoom) * 100) / 100;
}

// ---------- Theme CSS, bridge script, CSP & standalone HTML ----------

function sanitizeCssValue(value: string): string {
  return value.replace(/<\/style/gi, "<\\/style").replace(/[;{}\r\n\0]/g, "");
}

export function buildThemeCss(theme: HtmlRenderThemeTokens, options?: { opaqueBackground?: boolean }): string {
  const declarations = [
    `color-scheme:${theme.colorScheme}`,
    ...Object.entries(theme.cssVariables).map(([key, value]) => `${key}:${sanitizeCssValue(value)}`),
  ];
  const bgRule = options?.opaqueBackground
    ? `html,body{background:${sanitizeCssValue(theme.background)}!important;color:var(--foreground)}`
    : `html,body{background:transparent!important;color:var(--foreground)}`;
  return `:root{${declarations.join(";")}}${bgRule}html{height:auto}body{margin:0;height:auto;font-family:var(--font-sans);-webkit-font-smoothing:antialiased}`;
}

export function buildHtmlPreviewThemeFromTokens(theme: HtmlRenderThemeTokens): HtmlPreviewThemePayload {
  return {
    mode: theme.colorScheme,
    colorScheme: theme.colorScheme,
    palette: theme.palette,
    themeId: theme.themeId,
    background: theme.background,
    surface: theme.surface,
    foreground: theme.foreground,
    mutedForeground: theme.mutedForeground,
    border: theme.border,
    accent: theme.accent,
    accentForeground: theme.accentForeground,
    charts: theme.charts,
    fontSans: theme.fontSans,
    fontMono: theme.fontMono,
    cssVariables: theme.cssVariables,
    css: buildThemeCss(theme),
  };
}

export function buildThemeMessage(
  theme: HtmlRenderThemeTokens,
  options?: { forwardCommandPaletteShortcut?: boolean },
): HtmlRenderThemeMessage {
  const payload = buildHtmlPreviewThemeFromTokens(theme);
  return {
    type: HTML_RENDER_THEME_MESSAGE_TYPE,
    colorScheme: theme.colorScheme,
    css: payload.css,
    variables: theme.cssVariables,
    theme: payload,
    ...(typeof options?.forwardCommandPaletteShortcut === "boolean"
      ? { forwardCommandPaletteShortcut: options.forwardCommandPaletteShortcut }
      : {}),
  };
}

/**
 * A JS string literal that is safe inside an inline `<script>`: every `<` becomes `\u003c`, so the
 * value can never close the script (`</script>`) or enter the HTML parser's double-escaped state
 * (`<!--<script>`), whatever it contains.
 */
function escapeInlineScript(value: string): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

function buildBridgeScript(instanceId: string, forwardCommandPaletteShortcut = true): string {
  const idLiteral = escapeInlineScript(instanceId);
  const themeType = escapeInlineScript(HTML_RENDER_THEME_MESSAGE_TYPE);
  const resizeType = escapeInlineScript(HTML_RENDER_RESIZE_MESSAGE_TYPE);
  const shortcutType = escapeInlineScript(HTML_RENDER_SHORTCUT_MESSAGE_TYPE);
  const readyType = escapeInlineScript(HTML_RENDER_READY_MESSAGE_TYPE);
  const linkScript = buildLinkBridgeScript();
  const maxHeight = String(HTML_RENDER_MAX_FIT_HEIGHT);
  const fwdKInit = forwardCommandPaletteShortcut ? "true" : "false";

  return `<script data-t3-html-render-bridge>(()=>{const ID=${idLiteral};let fwdK=${fwdKInit};let lastH=0;let raf=0;const measure=()=>{const b=document.body;const d=document.documentElement;const h=Math.ceil(Math.max(b?b.scrollHeight:0,b?b.offsetHeight:0,d?d.scrollHeight:0));return Math.min(${maxHeight},Math.max(0,h));};const postHeight=()=>{if(raf)return;raf=requestAnimationFrame(()=>{raf=0;const h=measure();if(h>0&&h!==lastH){lastH=h;parent.postMessage({type:${resizeType},instanceId:ID,height:h,botPageHeight:h},"*");}});};addEventListener("message",(e)=>{const d=e.data;if(!d||typeof d!=="object"||d.type!==${themeType})return;if(typeof d.forwardCommandPaletteShortcut==="boolean"){fwdK=d.forwardCommandPaletteShortcut;}let tag=document.getElementById("t3-theme");if(!tag){tag=document.createElement("style");tag.id="t3-theme";(document.head||document.documentElement).appendChild(tag);}if(typeof d.css==="string"){tag.textContent=d.css;}if(d.colorScheme==="dark"||d.colorScheme==="light"){document.documentElement.style.colorScheme=d.colorScheme;}try{window.dispatchEvent(new CustomEvent("t3-theme-change",{detail:{colorScheme:d.colorScheme,variables:d.variables||null,theme:d.theme||null}}));}catch{}});addEventListener("keydown",(e)=>{if(e.key==="Escape"&&!e.defaultPrevented){parent.postMessage({type:${shortcutType},instanceId:ID,key:"Escape",metaKey:false,ctrlKey:false,shiftKey:false,altKey:false},"*");return;}if(fwdK&&(e.metaKey||e.ctrlKey)&&!e.altKey&&!e.shiftKey&&String(e.key).toLowerCase()==="k"){e.preventDefault();parent.postMessage({type:${shortcutType},instanceId:ID,key:"k",metaKey:!!e.metaKey,ctrlKey:!!e.ctrlKey,shiftKey:!!e.shiftKey,altKey:!!e.altKey},"*");}},true);if(typeof ResizeObserver==="function"){const ro=new ResizeObserver(postHeight);if(document.documentElement)ro.observe(document.documentElement);if(document.body)ro.observe(document.body);}if(typeof MutationObserver==="function"&&document.body){new MutationObserver(postHeight).observe(document.body,{childList:true,subtree:true,attributes:true});}addEventListener("load",postHeight);${linkScript}parent.postMessage({type:${readyType},instanceId:ID},"*");postHeight();})();</script>`;
}

/**
 * In-frame link handling for `srcdoc` frames sandboxed to `allow-scripts` (no `allow-popups`), where a
 * plain click on `<a href="https://…">` otherwise does nothing (`target="_blank"` is blocked) or loads the
 * site inside the card. It asks the host to open the link instead (`openHtmlRenderLink`).
 *
 * A `srcdoc` document's base URL is the host page's URL, so the browser resolves every relative `href`
 * against Threebot itself. The bridge resolves each `href` exactly as the browser does (against
 * `document.baseURI`, which also covers forms like `https:/path` and `https:path` that the URL standard
 * treats as relative to a base of the same scheme), after the URL parser's own preprocessing only:
 * C0 controls and spaces stripped from the ends and tabs / newlines removed. Not `trim()`, which also
 * strips Unicode spaces such as U+00A0 the parser keeps, and would make `"\u00a0https://x/../p"`
 * look external while the browser resolves it into Threebot. Then it refuses anything on Threebot's origin:
 * - `href=""`: nothing (it would reload Threebot inside the card).
 * - `#anchor` / `#` / `#top`: scrolls within the card (also when the same anchor is clicked again) and
 *   sets `location.hash` (a bare `#` clears it, so `:target` styles and hash-driven tabs reset), then
 *   asks the host to bring the target into view, since cards are sized to their content and the frame
 *   cannot scroll its host itself in WebKit (`scrollHtmlRenderFrameTo`).
 * - Anything that resolves to Threebot's own origin (`/path`, `page.html`, `?q=1`, `https:/path`, an
 *   absolute Threebot URL): nothing.
 * - Other `http(s)` URLs (scheme-relative `//host/…` included): opened by the host in a new tab, also
 *   for Ctrl / Meta / Shift clicks (forwarding `metaKey` / `ctrlKey` like T3 Code's bootstrap, and
 *   `shiftKey`), which WebKit drops natively for a sandboxed frame. The host opens every one of them with
 *   `window.open(url, "_blank", "noopener,noreferrer")`.
 * - Other schemes (`mailto:`, `javascript:` …): left to the browser and the CSP, as before; a relative
 *   `href` that only resolved to one through the base is blocked.
 *
 * Links are HTML `<a href>` / `<area href>` and SVG `<a href>` / `<a xlink:href>` (SVG 1.1, as Mermaid,
 * Graphviz and D3 emit), found through the click's composed path, so shadow DOM links count too.
 *
 * It listens at the very end of the click's path (bubble phase on `window`, after every document
 * listener) and steps aside once the click is handled: a page that called `preventDefault()` keeps its
 * own behavior, and T3 Code's capture-phase bootstrap (which already sent `ui/open-link` and called
 * `preventDefault()`) is never doubled. Alt clicks and middle clicks (`auxclick`) on an external link are
 * left to the browser; on an empty, `#anchor`, relative or Threebot link every modified or middle click
 * is blocked, since the browser would resolve it against Threebot's URL and open the app itself.
 *
 * T3 Code's bootstrap would report `#anchor` and `""` links as links to the host page (and call
 * `preventDefault()` before the page's own handlers run), so when the page carries that bootstrap (an
 * inline script that sends `ui/open-link`), a capture listener on `window` hides those links from
 * `composedPath()` in capture listeners on `document` for that click. Nothing else changes: `target`,
 * other phases and other listeners, and every page without the bootstrap, see the real path. The page's
 * own handlers still see them,
 * and one that calls `preventDefault()` (`<a href="#" onclick="…; return false">`) keeps the card still.
 * A top-level copy of the page
 * (`parent === window`) has no host to ask, so the bridge stays off there.
 * Expects `ID` (this frame's instance id) in scope.
 */
function buildLinkBridgeScript(): string {
  const openType = escapeInlineScript(HTML_RENDER_OPEN_LINK_MESSAGE_TYPE);
  const anchorType = escapeInlineScript(HTML_RENDER_ANCHOR_MESSAGE_TYPE);
  const xlinkNs = escapeInlineScript(XLINK_NAMESPACE);
  const svgNs = escapeInlineScript(SVG_NAMESPACE);
  const scrollType = escapeInlineScript(HTML_RENDER_SCROLL_MESSAGE_TYPE);
  return [
    `if(parent!==window){const XL=${xlinkNs};const SVG=${svgNs};`,
    `const realPath=(e)=>{try{return Event.prototype.composedPath.call(e);}catch{return [e.target];}};`,
    `const hrefOf=(n)=>{if(!n||n.nodeType!==1)return null;const t=String(n.localName||"").toLowerCase();if(t!=="a"&&t!=="area")return null;let h=n.getAttribute("href");if(h===null&&n.namespaceURI===SVG&&typeof n.getAttributeNS==="function")h=n.getAttributeNS(XL,"href");return h;};`,
    `const linkOf=(e)=>{for(const n of realPath(e)){const h=hrefOf(n);if(h!==null)return{n,raw:String(h).replace(/^[\\x00- ]+|[\\x00- ]+$/g,"").replace(/[\\t\\n\\r]/g,"")};}return null;};`,
    `const inPage=(raw)=>raw===""||raw.charAt(0)==="#";`,
    `const toAnchor=(frag)=>{let id=frag;try{id=decodeURIComponent(frag);}catch{}const el=id?document.getElementById(id)||Array.from(document.getElementsByName(id)).find((n)=>n.localName==="a"):null;let top=null;`,
    `if(el&&typeof el.scrollIntoView==="function"){el.scrollIntoView();top=el.getBoundingClientRect().top;}else if(!id||id.toLowerCase()==="top"){scrollTo(0,0);top=0;}`,
    `if(top!==null&&isFinite(top))parent.postMessage({type:${scrollType},instanceId:ID,top},"*");};`,
    `const goHash=(hash)=>{if(location.hash!==hash){try{location.hash=hash;}catch{}}toAnchor(hash.slice(1));};`,
    `addEventListener("message",(e)=>{const d=e.data;if(e.source===parent&&d&&typeof d==="object"&&d.type===${anchorType}&&typeof d.hash==="string"&&(d.hash===""||d.hash.charAt(0)==="#"))goHash(d.hash);});`,
    `const ME=document.currentScript;const hasT3=()=>Array.from(document.scripts).some((s)=>{if(s===ME)return false;const ty=String(s.type||"").trim().toLowerCase();if(ty&&ty!=="text/javascript"&&ty!=="application/javascript"&&ty!=="module")return false;const tx=String(s.text||"");return tx.includes("ui/open-link")&&tx.includes("t3-link-");});`,
    `addEventListener("click",(e)=>{const l=linkOf(e);if(!l||!inPage(l.raw)||!hasT3())return;try{Object.defineProperty(e,"composedPath",{configurable:true,value:function(){const p=Event.prototype.composedPath.call(this);return this.currentTarget===document&&this.eventPhase===1?p.filter((n)=>n!==l.n):p;}});}catch{}},true);`,
    `const onLink=(e)=>{if(!e.isTrusted||e.defaultPrevented)return;const aux=e.type==="auxclick";if(aux?e.button!==1:e.button!==0)return;const l=linkOf(e);if(!l)return;const raw=l.raw;`,
    `const plain=!aux&&!e.metaKey&&!e.ctrlKey&&!e.shiftKey&&!e.altKey;if(!raw){e.preventDefault();return;}`,
    `if(raw.charAt(0)==="#"){e.preventDefault();if(!plain)return;let hash="";try{hash=new URL(raw,"https://t3.invalid/").hash;}catch{}goHash(hash);return;}`,
    `let u;try{u=new URL(raw,document.baseURI);}catch{e.preventDefault();return;}let host="";try{host=new URL(document.baseURI).origin;}catch{}`,
    `if(host&&host!=="null"&&u.origin===host){e.preventDefault();return;}`,
    `if(!/^https?:$/.test(u.protocol)){try{new URL(raw);}catch{e.preventDefault();}return;}`,
    `if(aux||e.altKey)return;e.preventDefault();parent.postMessage({type:${openType},instanceId:ID,url:u.href,metaKey:!!e.metaKey,ctrlKey:!!e.ctrlKey,shiftKey:!!e.shiftKey},"*");};`,
    `addEventListener("click",onLink,false);addEventListener("auxclick",onLink,false);}`,
  ].join("");
}

/**
 * The link handling of the `html_render` bridge on its own, for other `srcdoc` frames sandboxed to
 * `allow-scripts` (workspace HTML pages). Pair it with `parseHtmlRenderMessage` + `openHtmlRenderLink`.
 */
export function buildHtmlLinkBridgeScript(instanceId: string): string {
  return `<script data-t3-html-link-bridge>(()=>{const ID=${escapeInlineScript(instanceId)};${buildLinkBridgeScript()}})();</script>`;
}

/**
 * Wrap raw `html_render` HTML with a strict CSP `<meta>` tag, Threebot's live active theme
 * `<style id="t3-theme">`, and the lightweight postMessage bridge (live theme updates without
 * `srcDoc` reload, ResizeObserver height reporting, and Escape / Cmd+K shortcut forwarding).
 */
export function buildHtmlRenderSrcDoc(
  html: string,
  theme: HtmlRenderThemeTokens,
  options?: { instanceId?: string; opaqueBackground?: boolean; forwardCommandPaletteShortcut?: boolean },
): string {
  const instanceId = options?.instanceId ?? "html-render";
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${HTML_RENDER_CSP}">`;
  const styleTag = `<style id="t3-theme">${buildThemeCss(theme, { opaqueBackground: options?.opaqueBackground })}</style>`;
  const bridge = buildBridgeScript(instanceId, options?.forwardCommandPaletteShortcut ?? true);

  // Strip any untrusted <base> or duplicate CSP tags before injecting our authoritative CSP.
  let out = html
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, "")
    .replace(/<base\b[^>]*>/gi, "")
    .replace(THREEBOT_BRIDGE_SCRIPT_RE, "");

  const hasThemeTag = /<style\b[^>]*id\s*=\s*["']t3-theme["'][^>]*>[\s\S]*?<\/style>/i.test(out);
  if (hasThemeTag) {
    out = out.replace(/<style\b[^>]*id\s*=\s*["']t3-theme["'][^>]*>[\s\S]*?<\/style>/i, styleTag);
  }

  const headInject = hasThemeTag ? cspMeta : `${cspMeta}${styleTag}`;
  out = injectBotPageHead(out, headInject);

  const closeBody = out.toLowerCase().lastIndexOf("</body>");
  if (closeBody >= 0) {
    out = out.slice(0, closeBody) + bridge + out.slice(closeBody);
  } else {
    out += bridge;
  }
  return out;
}

/**
 * Produce a clean, sanitized, self-contained standalone `.html` file for download:
 * keeps interactive inline scripts inside a strict CSP, embeds the active Threebot theme
 * with an opaque background, and strips internal Threebot bridge scripts / `<base>` tags.
 */
export function buildStandaloneDownloadHtml(
  html: string,
  theme: HtmlRenderThemeTokens,
  title = "Visual",
): string {
  const safeTitle = title.replace(/[<>&"]/g, (ch) =>
    ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === "&" ? "&amp;" : "&quot;",
  );
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${HTML_RENDER_CSP}">`;
  const charsetMeta = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`;
  const titleTag = `<title>${safeTitle}</title>`;
  const styleTag = `<style id="t3-theme">${buildThemeCss(theme, { opaqueBackground: true })}</style>`;

  let out = html
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, "")
    .replace(/<base\b[^>]*>/gi, "")
    .replace(THREEBOT_BRIDGE_SCRIPT_RE, "");

  const hasTitle = /<title\b[^>]*>[\s\S]*?<\/title>/i.test(out);
  const hasThemeTag = /<style\b[^>]*id\s*=\s*["']t3-theme["'][^>]*>[\s\S]*?<\/style>/i.test(out);
  if (hasThemeTag) {
    out = out.replace(/<style\b[^>]*id\s*=\s*["']t3-theme["'][^>]*>[\s\S]*?<\/style>/i, styleTag);
  }

  const headInject = `${charsetMeta}${cspMeta}${hasTitle ? "" : titleTag}${hasThemeTag ? "" : styleTag}`;
  return injectBotPageHead(out, headInject);
}

/**
 * The normalized `href` of an absolute `http:` / `https:` URL a frame asked to open, or `null`.
 * Rejects anything else: non-strings, relative paths, `javascript:` / `data:` / `blob:` / `file:` /
 * `vbscript:` and other schemes, embedded credentials, control characters or surrounding whitespace
 * (which the URL parser would silently strip), and absurdly long payloads.
 */
export function parseSafeExternalHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > HTML_RENDER_MAX_LINK_URL_LENGTH) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw) || raw.trim() !== raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.hostname || url.username || url.password) return null;
  return url.href;
}

function parseOpenLink(
  url: unknown,
  metaKey: unknown,
  ctrlKey: unknown,
  shiftKey: unknown,
): Pick<HtmlRenderOpenLinkMessage, "kind" | "url" | "metaKey" | "ctrlKey" | "shiftKey"> | null {
  const safe = parseSafeExternalHttpUrl(url);
  return safe
    ? { kind: "open-link", url: safe, metaKey: metaKey === true, ctrlKey: ctrlKey === true, shiftKey: shiftKey === true }
    : null;
}

function withoutFragment(href: string): string {
  const hash = href.indexOf("#");
  return hash < 0 ? href : href.slice(0, hash);
}

/** What became of a frame's link request: opened, waiting for the user to confirm, or refused. */
export type HtmlRenderLinkOutcome = "opened" | "confirm" | "refused";

function dispatchLink(view: Window, frame: HTMLIFrameElement | null, link: HtmlRenderOpenLinkMessage, url: string): boolean {
  try {
    // `noopener` makes `open()` return null even when the tab opens, so a call that does not throw counts.
    view.open(url, "_blank", "noopener,noreferrer");
  } catch {
    return false;
  }
  if (link.jsonRpcId !== undefined) {
    try {
      frame?.contentWindow?.postMessage({ jsonrpc: "2.0", id: link.jsonRpcId, result: {} }, "*");
    } catch {
      // The frame may have gone away; the link is open either way.
    }
  }
  return true;
}

/** A safe external URL that is not Threebot itself, or null. */
function externalLinkFor(view: Window, url: string): string | null {
  const safe = parseSafeExternalHttpUrl(url);
  if (!safe) return null;
  const origin = view.location.origin;
  return origin && origin !== "null" && new URL(safe).origin === origin ? null : safe;
}

/**
 * Open a link a frame asked for, in a new tab, only when it follows the user's own click in that frame.
 * - Same guards as T3 Code's `html_render` host: the frame must hold focus (a click inside it moves the
 *   host's `activeElement` to it before the message arrives) and the page must still have transient user
 *   activation, so a frame cannot open tabs on its own, in the background, or by forging a click later.
 *   `userActivation` is only enforced where the browser exposes it.
 * - Those are host-side signals, not proof of a click inside the frame: after a click or key press
 *   elsewhere in Threebot, a frame can `focus()` itself within the activation's lifetime and ask (Chrome
 *   and Firefox allow that; WebKit does not). So after such an interaction the request also needs evidence
 *   the user went to the frame (`htmlRenderLinkNeedsConfirmation`); without it the outcome is `"confirm"`:
 *   show `HtmlRenderLinkPrompt` and open from the user's click on it.
 * - Never opens Threebot's own origin: a `srcdoc` frame resolves relative links (`/settings`, `page.html`,
 *   `#part`) against the host page's URL, and T3 Code's bootstrap reports those as absolute links to the
 *   app itself. An in-page anchor T3 Code's bootstrap reported that way (this page's URL with a
 *   `#fragment`) goes back to the frame as a scroll request instead.
 * `"opened"` (and the `{ result: {} }` reply to T3 Code's JSON-RPC request) means the request was accepted
 * and handed to `window.open`; with `noopener` the browser does not say whether a tab appeared.
 */
export function openHtmlRenderLink(frame: HTMLIFrameElement | null | undefined, link: HtmlRenderOpenLinkMessage): HtmlRenderLinkOutcome {
  if (!frame) return "refused";
  // Defense in depth: the parser already validated it, but this is the call that opens a window.
  const safe = parseSafeExternalHttpUrl(link.url);
  if (!safe) return "refused";
  const doc = frame.ownerDocument;
  const view = doc.defaultView;
  if (!view || doc.activeElement !== frame) return "refused";
  if (view.navigator.userActivation?.isActive === false) return "refused";
  const url = externalLinkFor(view, safe);
  if (!url) {
    const target = new URL(safe);
    if (link.jsonRpcId !== undefined && safe.includes("#") && withoutFragment(safe) === withoutFragment(doc.baseURI)) {
      try {
        frame.contentWindow?.postMessage({ type: HTML_RENDER_ANCHOR_MESSAGE_TYPE, hash: target.hash }, "*");
      } catch {
        // The frame may have gone away.
      }
    }
    return "refused";
  }
  installHtmlRenderLinkGuard(view);
  if (htmlRenderLinkNeedsConfirmation(frame)) return "confirm";
  return dispatchLink(view, frame, link, url) ? "opened" : "refused";
}

/** Open a link the user confirmed in `HtmlRenderLinkPrompt` (call from that button's click handler). */
export function openConfirmedHtmlRenderLink(
  view: Window,
  frame: HTMLIFrameElement | null | undefined,
  link: HtmlRenderOpenLinkMessage,
): boolean {
  const url = externalLinkFor(view, link.url);
  return url ? dispatchLink(view, frame ?? null, link, url) : false;
}

function scrollableAncestor(el: Element): Element | null {
  const view = el.ownerDocument.defaultView;
  for (let node = el.parentElement; node && view; node = node.parentElement) {
    const overflowY = view.getComputedStyle(node).overflowY;
    if ((overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") && node.scrollHeight > node.clientHeight) {
      return node;
    }
  }
  const root = el.ownerDocument.scrollingElement;
  return root && root.scrollHeight > root.clientHeight ? root : null;
}

/**
 * Bring an in-page `#anchor` target into view after a click in a frame sized to its content: the frame
 * cannot scroll its host (WebKit never propagates `scrollIntoView` out of a cross-origin frame). `top` is
 * the target's offset from the frame's top edge in the frame's CSS pixels; it is clamped to the frame's
 * rendered box, so a frame can only bring a part of itself into view. Same focus, activation and
 * borrowed-activation guards as links (`htmlRenderLinkNeedsConfirmation`, without a prompt: the request
 * is just dropped), so a frame cannot scroll the page on its own or after a click elsewhere.
 */
export function scrollHtmlRenderFrameTo(frame: HTMLIFrameElement | null | undefined, top: number): boolean {
  if (!frame || !Number.isFinite(top)) return false;
  const doc = frame.ownerDocument;
  const view = doc.defaultView;
  if (!view || doc.activeElement !== frame) return false;
  if (view.navigator.userActivation?.isActive === false) return false;
  installHtmlRenderLinkGuard(view);
  if (htmlRenderLinkNeedsConfirmation(frame)) return false;
  const scroller = scrollableAncestor(frame);
  if (!scroller) return false;
  const frameRect = frame.getBoundingClientRect();
  const rawScale = frame.offsetHeight > 0 ? frameRect.height / frame.offsetHeight : 1;
  const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1;
  // In host pixels, within the frame's rendered height (a zoomed dialog frame is scaled).
  const rendered = Math.max(0, frameRect.height || frame.clientHeight || 0);
  const offset = Math.min(Math.max(0, top * scale), rendered);
  const scrollerTop = scroller === doc.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
  const delta = frameRect.top + offset - scrollerTop - 12;
  if (Math.abs(delta) < 1) return false;
  scroller.scrollBy({ top: delta });
  return true;
}

/** Validate and parse a `postMessage` event sent by an `html_render` iframe. */
export function parseHtmlRenderMessage(
  event: Pick<MessageEvent<unknown>, "source" | "data">,
  expectedSource: Window | null | undefined,
  expectedInstanceId?: string,
): HtmlRenderInboundMessage | null {
  if (!expectedSource || event.source !== expectedSource) return null;
  const data = event.data;
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  // Present but wrong (an empty string included) is another frame's message; absent is tolerated for
  // `ready` / `resize` / `shortcut` (older bridges) and T3 Code's JSON-RPC, which carries no id.
  if (expectedInstanceId !== undefined && record.instanceId !== undefined && record.instanceId !== expectedInstanceId) return null;
  const instanceId = typeof record.instanceId === "string" ? record.instanceId : undefined;

  // T3 Code's `html_render` bootstrap: `{ jsonrpc: "2.0", id, method: "ui/open-link", params: { url, metaKey, ctrlKey } }`.
  if (record.jsonrpc === "2.0" && record.method === HTML_RENDER_JSONRPC_OPEN_LINK_METHOD) {
    const id = record.id;
    if (typeof id !== "string" && !(typeof id === "number" && Number.isFinite(id))) return null;
    const params = record.params;
    if (!params || typeof params !== "object" || Array.isArray(params)) return null;
    const p = params as Record<string, unknown>;
    const link = parseOpenLink(p.url, p.metaKey, p.ctrlKey, p.shiftKey);
    return link ? { ...link, jsonRpcId: id, instanceId } : null;
  }

  if (record.type === HTML_RENDER_OPEN_LINK_MESSAGE_TYPE) {
    // Threebot's own bridge always sends its instance id: require it.
    if (expectedInstanceId === undefined || instanceId !== expectedInstanceId) return null;
    const link = parseOpenLink(record.url, record.metaKey, record.ctrlKey, record.shiftKey);
    return link ? { ...link, instanceId } : null;
  }

  if (record.type === HTML_RENDER_SCROLL_MESSAGE_TYPE) {
    // Like open-link, only Threebot's own bridge sends it, always with its instance id.
    if (expectedInstanceId === undefined || instanceId !== expectedInstanceId) return null;
    const top = record.top;
    if (typeof top !== "number" || !Number.isFinite(top) || Math.abs(top) > HTML_RENDER_MAX_FIT_HEIGHT * 4) return null;
    return { kind: "scroll", top, instanceId };
  }

  if (record.type === HTML_RENDER_READY_MESSAGE_TYPE) {
    return { kind: "ready", instanceId };
  }

  if (record.type === HTML_RENDER_SHORTCUT_MESSAGE_TYPE) {
    const key = record.key === "Escape" ? "Escape" : record.key === "k" ? "k" : null;
    if (!key) return null;
    return {
      kind: "shortcut",
      key,
      metaKey: Boolean(record.metaKey),
      ctrlKey: Boolean(record.ctrlKey),
      shiftKey: Boolean(record.shiftKey),
      altKey: Boolean(record.altKey),
      instanceId,
    };
  }

  if (record.type === HTML_RENDER_RESIZE_MESSAGE_TYPE && typeof record.height === "number") {
    if (!Number.isFinite(record.height) || record.height <= 0) return null;
    return { kind: "resize", height: record.height, instanceId };
  }

  // Legacy Threebot `botPageHeight` protocol compatibility.
  if (typeof record.botPageHeight === "number" && Number.isFinite(record.botPageHeight) && record.botPageHeight > 0) {
    return { kind: "resize", height: record.botPageHeight, instanceId };
  }

  return null;
}



/**
 * Render an `html_render` page to a high-DPI PNG `Blob` via a sanitized SVG `<foreignObject>`
 * snapshot with active theme tokens embedded. Falls back cleanly if canvas export is unavailable.
 */
export async function renderHtmlToPngBlob(
  html: string,
  theme: HtmlRenderThemeTokens,
  options: { width?: number; height?: number; scale?: number; title?: string } = {},
): Promise<Blob> {
  if (typeof document === "undefined") {
    throw new Error("PNG export requires a browser document.");
  }
  const width = Math.max(320, Math.min(2048, Math.round(options.width ?? 960)));
  const height = Math.max(200, Math.min(4096, Math.round(options.height ?? 640)));
  const maxScale = 4096 / Math.max(width, height);
  const scale = Math.max(1, Math.min(options.scale ?? 2, maxScale));

  const { default: DOMPurify } = await import("dompurify");
  const parsedDoc = new DOMParser().parseFromString(html, "text/html");
  const inlineStyles = Array.from(parsedDoc.querySelectorAll("style"))
    .map((el) => el.textContent ?? "")
    .join("\n")
    .replace(/@import\b[^;]*;?/gi, "")
    .replace(/url\s*\(\s*["']?(?:https?:|\/\/)/gi, "none(");
  const cleanBody = DOMPurify.sanitize(parsedDoc.body?.innerHTML || html, {
    RETURN_TRUSTED_TYPE: false,
    FORBID_TAGS: ["script", "iframe", "object", "embed", "base", "meta", "link"],
  });

  // Re-serialize sanitized HTML inside an inert document (no browsing context -> never triggers
  // detached <img>/media fetches on the live app document), and drop non-data/blob external URIs.
  const inertDoc = document.implementation.createHTMLDocument("");
  const container = inertDoc.createElement("div");
  container.innerHTML = cleanBody;
  const isSafeLocalUri = (value: string) => /^(?:data:|blob:|#)/i.test(value.trim());
  for (const el of container.querySelectorAll("*")) {
    for (const attr of ["src", "poster", "href", "xlink:href"]) {
      const value = el.getAttribute(attr);
      if (value !== null && !isSafeLocalUri(value)) {
        el.removeAttribute(attr);
      }
    }
    const srcset = el.getAttribute("srcset");
    if (srcset !== null) {
      const kept = srcset
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry && isSafeLocalUri(entry.split(/\s+/)[0] ?? ""));
      if (kept.length > 0) el.setAttribute("srcset", kept.join(", "));
      else el.removeAttribute("srcset");
    }
    const inlineStyle = el.getAttribute("style");
    if (inlineStyle && /url\s*\(/i.test(inlineStyle)) {
      el.setAttribute("style", inlineStyle.replace(/url\s*\(\s*["']?(?!data:|blob:)[^)]*\)/gi, "none"));
    }
  }
  const xhtmlBody = new XMLSerializer().serializeToString(container);
  const themeCss = buildThemeCss(theme, { opaqueBackground: true });

  const svgMarkup = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" fill="${theme.background}" />`,
    `<foreignObject x="0" y="0" width="${width}" height="${height}">`,
    `<div xmlns="http://www.w3.org/1999/xhtml" style="width:${width}px;min-height:${height}px;box-sizing:border-box;background:${theme.background};color:${theme.foreground};font-family:${theme.fontSans.replace(/"/g, "'")};overflow:hidden;">`,
    `<style>${themeCss}\n${inlineStyles}</style>`,
    xhtmlBody,
    `</div>`,
    `</foreignObject>`,
    `</svg>`,
  ].join("");

  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context unavailable.");
  ctx.scale(scale, scale);
  ctx.fillStyle = theme.background;
  ctx.fillRect(0, 0, width, height);

  let svgUrl: string | null = null;
  try {
    svgUrl = URL.createObjectURL(new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" }));
    const img = document.createElement("img");
    img.src = svgUrl;
    await img.decode();
    ctx.drawImage(img, 0, 0, width, height);
  } catch {
    // Fallback: paint a crisp titled card if SVG foreignObject decode isn't supported in this runtime.
    ctx.fillStyle = theme.surface;
    ctx.fillRect(24, 24, width - 48, height - 48);
    ctx.strokeStyle = theme.border;
    ctx.lineWidth = 1;
    ctx.strokeRect(24.5, 24.5, width - 49, height - 49);
    ctx.fillStyle = theme.foreground;
    ctx.font = `600 18px ${theme.fontSans}`;
    ctx.fillText(options.title?.trim() || "Visual", 44, 64);
    const plainText = (parsedDoc.body?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
    if (plainText) {
      ctx.fillStyle = theme.mutedForeground;
      ctx.font = `14px ${theme.fontSans}`;
      ctx.fillText(plainText.slice(0, 96), 44, 98);
    }
  } finally {
    if (svgUrl) URL.revokeObjectURL(svgUrl);
  }

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Could not encode PNG."))),
      "image/png",
    );
  });
}


