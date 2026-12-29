// Live active theme & font bridge for `html_render`, Mermaid, and visual exports.
// Reads Threebot's real computed CSS custom properties (all built-in palettes AND custom
// Open VSX / VS Code themes + active typography), enforces WCAG 3:1 contrast on accent and
// chart series tokens, and exposes `buildHtmlPreviewThemePayload()` for T3's `htmlPreviewTheme`.
import { useSyncExternalStore } from "react";
import {
  DEFAULT_CODE_FAMILY,
  DEFAULT_SANS_FAMILY,
  sanitizeFontFamily,
} from "../../../shared/theme-preferences.mts";
import { CUSTOM_THEME_STYLE_ID, THEME_PACKAGE_STYLE_ID } from "./themeEngine";
import {
  buildAccessibleChartPalette,
  buildHtmlPreviewThemeFromTokens,
  compositeRgbaOver,
  graphicColorOn,
  mixRgbaColors,
  parseCssColor,
  readableTextOn,
  rgbaToHex,
  type HtmlPreviewThemePayload,
  type HtmlRenderThemeTokens,
  type RgbaColor,
} from "./htmlRenderProtocol";

export { buildAccessibleChartPalette, graphicColorOn } from "./htmlRenderProtocol";

type BuiltinPaletteFallback = {
  bg: string;
  surface: string;
  elevated: string;
  fg: string;
  muted: string;
  border: string;
  borderStrong: string;
  accent: string;
  danger: string;
  success: string;
};

/** Exact fallback values matching `web/src/index.css` when stylesheets are absent (e.g. SSR/tests). */
const BUILTIN_PALETTE_FALLBACKS: Readonly<Record<string, BuiltinPaletteFallback>> = {
  "dark:amoled": {
    bg: "#000000",
    surface: "#0e0e11",
    elevated: "#121214",
    fg: "#f5f5f7",
    muted: "#f5f5f7a6",
    border: "#ffffff14",
    borderStrong: "#ffffff26",
    accent: "#f5f5f7",
    danger: "#e5484d",
    success: "#3fa45b",
  },
  "dark:graphite": {
    bg: "#121212",
    surface: "#1f1f1f",
    elevated: "#272727",
    fg: "#f5f5f5",
    muted: "#a7a7a7",
    border: "#ffffff12",
    borderStrong: "#ffffff1c",
    accent: "#4d9bff",
    danger: "#e5484d",
    success: "#3fa45b",
  },
  "dark:grokbot": {
    bg: "#121212",
    surface: "#0e0e0e",
    elevated: "#1f1f1f",
    fg: "#f5f5f5",
    muted: "#f5f5f5a8",
    border: "#f5f5f50f",
    borderStrong: "#f5f5f51a",
    accent: "#4d9bff",
    danger: "#ff6463",
    success: "#00ba69",
  },
  "light:grokbot": {
    bg: "#fcfcfc",
    surface: "#f5f5f5",
    elevated: "#ffffff",
    fg: "#1c1c1c",
    muted: "#1c1c1cad",
    border: "#1c1c1c14",
    borderStrong: "#1c1c1c1f",
    accent: "#1680f3",
    danger: "#e72e3b",
    success: "#10ab61",
  },
  "dark:midnight": {
    bg: "#121020",
    surface: "#1f1b30",
    elevated: "#211d33",
    fg: "#f2f0fb",
    muted: "#f2f0fba8",
    border: "#f2f0fb12",
    borderStrong: "#f2f0fb21",
    accent: "#8c8ef2",
    danger: "#e5484d",
    success: "#3fa45b",
  },
  "light:midnight": {
    bg: "#f9f8fd",
    surface: "#f2f0fb",
    elevated: "#ffffff",
    fg: "#1b1830",
    muted: "#1b1830ad",
    border: "#1b183014",
    borderStrong: "#1b183024",
    accent: "#5b55e0",
    danger: "#e5484d",
    success: "#3fa45b",
  },
  "dark:t3": {
    bg: "#0a0a0a",
    surface: "#141414",
    elevated: "#191919",
    fg: "#f5f5f5",
    muted: "#a3a3a3",
    border: "#262626",
    borderStrong: "#333333",
    accent: "#60a5fa",
    danger: "#e5484d",
    success: "#3fa45b",
  },
  "light:t3": {
    bg: "#fcfcfc",
    surface: "#f4f4f5",
    elevated: "#ffffff",
    fg: "#27272a",
    muted: "#52525b",
    border: "#e4e4e7",
    borderStrong: "#d4d4d8",
    accent: "#3b82f6",
    danger: "#e5484d",
    success: "#3fa45b",
  },
  "dark:t3-chat": {
    bg: "oklch(0.228 0.020 307)",
    surface: "oklch(0.186 0.019 322)",
    elevated: "oklch(0.280 0.022 310)",
    fg: "oklch(0.981 0.004 301)",
    muted: "oklch(0.880 0.031 343)",
    border: "oklch(0.300 0.018 302)",
    borderStrong: "oklch(0.340 0.029 344)",
    accent: "oklch(0.72 0.19 4)",
    danger: "#e5484d",
    success: "#3fa45b",
  },
  "light:t3-chat": {
    bg: "oklch(0.982 0.010 326)",
    surface: "oklch(0.929 0.031 323)",
    elevated: "oklch(0.988 0.005 326)",
    fg: "oklch(0.326 0.116 325)",
    muted: "oklch(0.495 0.191 355)",
    border: "oklch(0.924 0.021 328)",
    borderStrong: "oklch(0.852 0.056 337)",
    accent: "oklch(0.592 0.218 1)",
    danger: "#e5484d",
    success: "#3fa45b",
  },
  "dark:grove": {
    bg: "oklch(0.261 0.022 163)",
    surface: "oklch(0.310 0.033 161)",
    elevated: "oklch(0.363 0.017 165)",
    fg: "oklch(0.990 0.008 326)",
    muted: "oklch(0.835 0.004 187)",
    border: "oklch(0.457 0.044 161)",
    borderStrong: "oklch(0.520 0.050 161)",
    accent: "oklch(0.796 0.133 157)",
    danger: "#e5484d",
    success: "#3fa45b",
  },
  "light:grove": {
    bg: "oklch(0.972 0.005 157)",
    surface: "oklch(0.936 0.015 164)",
    elevated: "oklch(0.949 0.004 159)",
    fg: "oklch(0.222 0.035 329)",
    muted: "oklch(0.475 0.015 326)",
    border: "oklch(0.865 0.013 167)",
    borderStrong: "oklch(0.830 0.016 168)",
    accent: "oklch(0.523 0.112 158)",
    danger: "#e5484d",
    success: "#3fa45b",
  },
  "dark:ocean": {
    bg: "oklch(0.243 0.024 251)",
    surface: "oklch(0.290 0.032 247)",
    elevated: "oklch(0.348 0.020 254)",
    fg: "oklch(0.990 0.008 326)",
    muted: "oklch(0.810 0.011 273)",
    border: "oklch(0.439 0.039 245)",
    borderStrong: "oklch(0.501 0.044 245)",
    accent: "oklch(0.759 0.106 242)",
    danger: "#e5484d",
    success: "#3fa45b",
  },
  "light:ocean": {
    bg: "oklch(0.974 0.003 242)",
    surface: "oklch(0.939 0.012 242)",
    elevated: "oklch(0.951 0.003 258)",
    fg: "oklch(0.222 0.035 329)",
    muted: "oklch(0.475 0.017 324)",
    border: "oklch(0.868 0.013 252)",
    borderStrong: "oklch(0.833 0.017 253)",
    accent: "oklch(0.537 0.120 247)",
    danger: "#e5484d",
    success: "#3fa45b",
  },
  "dark:ember": {
    bg: "oklch(0.246 0.019 42)",
    surface: "oklch(0.293 0.030 47)",
    elevated: "oklch(0.351 0.016 38)",
    fg: "oklch(0.990 0.008 326)",
    muted: "oklch(0.810 0.010 13)",
    border: "oklch(0.441 0.040 49)",
    borderStrong: "oklch(0.503 0.046 49)",
    accent: "oklch(0.762 0.124 52)",
    danger: "#e5484d",
    success: "#3fa45b",
  },
  "light:ember": {
    bg: "oklch(0.977 0.003 61)",
    surface: "oklch(0.942 0.012 51)",
    elevated: "oklch(0.953 0.003 42)",
    fg: "oklch(0.222 0.035 329)",
    muted: "oklch(0.475 0.017 332)",
    border: "oklch(0.871 0.013 39)",
    borderStrong: "oklch(0.836 0.017 39)",
    accent: "oklch(0.553 0.129 45)",
    danger: "#e5484d",
    success: "#3fa45b",
  },
  "light:warm-parchment": {
    bg: "#fcf6e9",
    surface: "#f7efdf",
    elevated: "#fffbf2",
    fg: "#382719",
    muted: "#604631",
    border: "#e3dbce",
    borderStrong: "#d1c8bb",
    accent: "#953e24",
    danger: "#a12036",
    success: "#14603e",
  },
  "dark:warm-parchment": {
    bg: "#211b17",
    surface: "#2c241e",
    elevated: "#352b23",
    fg: "#f9efdf",
    muted: "#dcc8ac",
    border: "#463f39",
    borderStrong: "#59524b",
    accent: "#ffab80",
    danger: "#ff9f9c",
    success: "#79ddb2",
  },
  "light:studio-slate": {
    bg: "#f7f8fa",
    surface: "#f1f3f6",
    elevated: "#ffffff",
    fg: "#18202b",
    muted: "#404e60",
    border: "#dadcdf",
    borderStrong: "#c6c8cc",
    accent: "#064ecc",
    danger: "#a12036",
    success: "#14603e",
  },
  "dark:studio-slate": {
    bg: "#181b20",
    surface: "#21252c",
    elevated: "#292e36",
    fg: "#f1f5fa",
    muted: "#c3cdda",
    border: "#3d4045",
    borderStrong: "#505459",
    accent: "#80b4ff",
    danger: "#ff9f9c",
    success: "#79ddb2",
  },
  "light:midnight-glass": {
    bg: "#f1f8fc",
    surface: "#eaf4fa",
    elevated: "#fbfdff",
    fg: "#102940",
    muted: "#294c63",
    border: "#d4dde4",
    borderStrong: "#c0cad3",
    accent: "#00617a",
    danger: "#a12036",
    success: "#14603e",
  },
  "dark:midnight-glass": {
    bg: "#0a1426",
    surface: "#102039",
    elevated: "#172c48",
    fg: "#e7f5ff",
    muted: "#bad6ec",
    border: "#303a4b",
    borderStrong: "#434f5e",
    accent: "#76dff5",
    danger: "#ff9f9c",
    success: "#79ddb2",
  },
  "dark:iris": {
    bg: "oklch(0.226 0.031 294)",
    surface: "oklch(0.267 0.045 294)",
    elevated: "oklch(0.335 0.026 296)",
    fg: "oklch(0.990 0.008 326)",
    muted: "oklch(0.800 0.016 304)",
    border: "oklch(0.409 0.059 296)",
    borderStrong: "oklch(0.468 0.066 296)",
    accent: "oklch(0.672 0.169 294)",
    danger: "#e5484d",
    success: "#3fa45b",
  },
  "light:iris": {
    bg: "oklch(0.977 0.004 303)",
    surface: "oklch(0.941 0.015 300)",
    elevated: "oklch(0.953 0.005 308)",
    fg: "oklch(0.222 0.035 329)",
    muted: "oklch(0.475 0.019 326)",
    border: "oklch(0.870 0.018 304)",
    borderStrong: "oklch(0.835 0.023 304)",
    accent: "oklch(0.525 0.154 294)",
    danger: "#e5484d",
    success: "#3fa45b",
  },
};

function readRawCssVar(
  root: HTMLElement,
  computed: CSSStyleDeclaration | null,
  varNames: readonly string[],
): string {
  for (const name of varNames) {
    const inlineVal = root.style.getPropertyValue(name).trim();
    if (inlineVal) return inlineVal;
    const computedVal = computed?.getPropertyValue(name).trim() ?? "";
    if (computedVal) return computedVal;
  }
  return "";
}

function resolveColorVar(
  root: HTMLElement,
  computed: CSSStyleDeclaration | null,
  varNames: readonly string[],
  fallback: string,
  baseBg?: RgbaColor,
): string {
  for (const name of varNames) {
    const inlineVal = root.style.getPropertyValue(name).trim();
    const computedVal = computed?.getPropertyValue(name).trim() ?? "";
    for (const candidate of [inlineVal, computedVal]) {
      if (!candidate) continue;
      const parsed = parseCssColor(candidate);
      if (parsed) {
        const resolved = parsed[3] < 1 && baseBg ? compositeRgbaOver(parsed, baseBg) : parsed;
        return rgbaToHex(resolved, parsed[3] < 1 && !baseBg);
      }
    }
  }
  const parsedFallback = parseCssColor(fallback);
  if (parsedFallback) {
    const resolved = parsedFallback[3] < 1 && baseBg ? compositeRgbaOver(parsedFallback, baseBg) : parsedFallback;
    return rgbaToHex(resolved, parsedFallback[3] < 1 && !baseBg);
  }
  return fallback;
}

function subtleSurfaceHex(color: string, bg: string, alpha: number): string {
  const parsedColor = parseCssColor(color);
  const parsedBg = parseCssColor(bg);
  if (!parsedColor || !parsedBg) return color;
  return rgbaToHex(mixRgbaColors(parsedBg, [parsedColor[0], parsedColor[1], parsedColor[2], 1], alpha));
}

function getFallbackPalette(dark: boolean, palette: string): BuiltinPaletteFallback {
  const key = `${dark ? "dark" : "light"}:${palette}`;
  if (Object.hasOwn(BUILTIN_PALETTE_FALLBACKS, key)) {
    return BUILTIN_PALETTE_FALLBACKS[key];
  }
  return dark ? BUILTIN_PALETTE_FALLBACKS["dark:midnight"] : BUILTIN_PALETTE_FALLBACKS["light:midnight"];
}

/**
 * Snapshot Threebot's active computed CSS theme variables, fonts, and WCAG 3:1 compliant
 * accent + 6-color chart palette from `doc.documentElement`.
 */
export function readActiveHtmlRenderTheme(doc?: Document): HtmlRenderThemeTokens {
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : undefined);
  const root = targetDoc?.documentElement ?? null;
  const win = targetDoc?.defaultView ?? (typeof window !== "undefined" ? window : undefined);
  const computed = root && win && typeof win.getComputedStyle === "function" ? win.getComputedStyle(root) : null;

  const dark = root ? root.classList.contains("dark") : true;
  const palette = root?.dataset.palette?.trim() || (dark ? "amoled" : "midnight");
  const themeId = root?.dataset.themeId?.trim() || palette;
  const fallback = getFallbackPalette(dark, palette);

  const background = root
    ? resolveColorVar(root, computed, ["--bg-app", "--bg-chat"], fallback.bg)
    : rgbaToHex(parseCssColor(fallback.bg) ?? [0, 0, 0, 1]);
  const bgRgba = parseCssColor(background) ?? (dark ? ([18, 16, 32, 1] as const) : ([249, 248, 253, 1] as const));

  const surface = root
    ? resolveColorVar(root, computed, ["--bg-card", "--bg-card-inner"], fallback.surface, bgRgba)
    : resolveColorVarFallback(fallback.surface, bgRgba);
  const elevated = root
    ? resolveColorVar(root, computed, ["--bg-elevated", "--bg-card-inner"], fallback.elevated, bgRgba)
    : resolveColorVarFallback(fallback.elevated, bgRgba);
  const foreground = root
    ? resolveColorVar(root, computed, ["--fg"], fallback.fg, bgRgba)
    : resolveColorVarFallback(fallback.fg, bgRgba);
  const mutedForeground = root
    ? resolveColorVar(root, computed, ["--fg-muted"], fallback.muted, bgRgba)
    : resolveColorVarFallback(fallback.muted, bgRgba);
  const border = root
    ? resolveColorVar(root, computed, ["--border"], fallback.border, bgRgba)
    : resolveColorVarFallback(fallback.border, bgRgba);
  const borderStrong = root
    ? resolveColorVar(root, computed, ["--border-strong"], fallback.borderStrong, bgRgba)
    : resolveColorVarFallback(fallback.borderStrong, bgRgba);

  const rawAccent = root
    ? resolveColorVar(root, computed, ["--accent", "--bot-accent-tint"], fallback.accent, bgRgba)
    : resolveColorVarFallback(fallback.accent, bgRgba);
  const accent = graphicColorOn(rawAccent, background, 3);
  const accentForeground = readableTextOn(accent);

  const rawDanger = root
    ? resolveColorVar(root, computed, ["--danger"], fallback.danger, bgRgba)
    : fallback.danger;
  const rawSuccess = root
    ? resolveColorVar(root, computed, ["--success"], fallback.success, bgRgba)
    : fallback.success;
  const danger = graphicColorOn(rawDanger, background, 3);
  const warning = graphicColorOn(dark ? "#f0a83a" : "#b45309", background, 3);
  const success = graphicColorOn(rawSuccess, background, 3);
  const info = graphicColorOn(dark ? "#60a5fa" : "#2563eb", background, 3);

  const charts = buildAccessibleChartPalette(accent, background, dark);

  const rawSans = root ? readRawCssVar(root, computed, ["--font-sans"]) : "";
  const rawMono = root ? readRawCssVar(root, computed, ["--font-mono"]) : "";
  const fontSans = sanitizeFontFamily(rawSans, DEFAULT_SANS_FAMILY);
  const fontMono = sanitizeFontFamily(rawMono, DEFAULT_CODE_FAMILY);
  const radius = root?.dataset.corners === "square" ? "0px" : "0.75rem";

  const accentSurface = subtleSurfaceHex(accent, background, dark ? 0.16 : 0.11);
  const destructiveSurface = subtleSurfaceHex(danger, background, dark ? 0.16 : 0.1);
  const warningSurface = subtleSurfaceHex(warning, background, dark ? 0.16 : 0.1);
  const mutedBg = surface;
  const primary = foreground;
  const primaryForeground = readableTextOn(primary);
  const colorScheme: "dark" | "light" = dark ? "dark" : "light";

  const cssVariables: Record<string, string> = {
    "--background": "transparent",
    "--foreground": foreground,
    "--muted": mutedBg,
    "--muted-foreground": mutedForeground,
    "--card": surface,
    "--card-foreground": foreground,
    "--popover": elevated,
    "--popover-foreground": foreground,
    "--secondary": surface,
    "--secondary-foreground": foreground,
    "--border": border,
    "--input": borderStrong,
    "--ring": accent,
    "--primary": primary,
    "--primary-foreground": primaryForeground,
    "--accent": accent,
    "--accent-foreground": accentForeground,
    "--accent-surface": accentSurface,
    "--accent-surface-foreground": foreground,
    "--destructive": danger,
    "--destructive-foreground": danger,
    "--destructive-surface": destructiveSurface,
    "--warning": warning,
    "--warning-foreground": warning,
    "--warning-surface": warningSurface,
    "--success": success,
    "--success-foreground": success,
    "--info": info,
    "--info-foreground": info,
    "--code-background": surface,
    "--code-foreground": foreground,
    "--chart-1": charts[0],
    "--chart-2": charts[1],
    "--chart-3": charts[2],
    "--chart-4": charts[3],
    "--chart-5": charts[4],
    "--chart-6": charts[5],
    "--radius": radius,
    "--font-sans": fontSans,
    "--font-mono": fontMono,
  };

  return {
    colorScheme,
    dark,
    palette,
    themeId,
    background,
    surface,
    elevated,
    foreground,
    mutedForeground,
    border,
    borderStrong,
    accent,
    accentForeground,
    danger,
    warning,
    success,
    info,
    charts,
    fontSans,
    fontMono,
    radius,
    cssVariables,
  };
}

function resolveColorVarFallback(color: string, baseBg: RgbaColor): string {
  const parsed = parseCssColor(color);
  if (!parsed) return color;
  const resolved = parsed[3] < 1 ? compositeRgbaOver(parsed, baseBg) : parsed;
  return rgbaToHex(resolved);
}

/**
 * Subscribe to live Threebot theme changes on `doc.documentElement` (built-in palette swaps,
 * dark/light toggles, imported VS Code / Open VSX custom CSS variables, typography updates,
 * custom CSS edits, and OS prefers-color-scheme transitions).
 */
export function subscribeActiveTheme(onChange: () => void, doc?: Document): () => void {
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : undefined);
  if (!targetDoc) return () => {};
  const win = targetDoc.defaultView ?? (typeof window !== "undefined" ? window : undefined);
  const root = targetDoc.documentElement;
  const cleanups: (() => void)[] = [];

  const ObserverCtor = win?.MutationObserver ?? (typeof MutationObserver !== "undefined" ? MutationObserver : null);
  if (ObserverCtor && root) {
    const rootObserver = new ObserverCtor(() => onChange());
    rootObserver.observe(root, {
      attributes: true,
      attributeFilter: [
        "class",
        "style",
        "data-palette",
        "data-theme-id",
        "data-theme-source",
        "data-ui-style",
        "data-accent",
        "data-density",
        "data-corners",
        "data-bot-accent-tint",
      ],
    });
    cleanups.push(() => rootObserver.disconnect());

    if (targetDoc.head) {
      const headObserver = new ObserverCtor((records) => {
        for (const rec of records) {
          if (
            rec.target instanceof HTMLElement &&
            (rec.target.id === CUSTOM_THEME_STYLE_ID || rec.target.id === THEME_PACKAGE_STYLE_ID)
          ) {
            onChange();
            return;
          }
          for (const node of [...rec.addedNodes, ...rec.removedNodes]) {
            if (node instanceof HTMLElement && node.id === CUSTOM_THEME_STYLE_ID) {
              onChange();
              return;
            }
          }
        }
      });
      headObserver.observe(targetDoc.head, { childList: true, subtree: true, characterData: true });
      cleanups.push(() => headObserver.disconnect());
    }
  }

  if (win && typeof win.matchMedia === "function") {
    const mq = win.matchMedia("(prefers-color-scheme: dark)");
    const listener = () => onChange();
    mq.addEventListener?.("change", listener);
    cleanups.push(() => mq.removeEventListener?.("change", listener));
  }

  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

// Per-document snapshot memoization for `useSyncExternalStore` reference stability.
const snapshotCache = new WeakMap<Document, { fingerprint: string; value: HtmlRenderThemeTokens }>();
let ssrFallbackSnapshot: HtmlRenderThemeTokens | null = null;

function getStableThemeSnapshot(doc?: Document): HtmlRenderThemeTokens {
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : undefined);
  if (!targetDoc) {
    ssrFallbackSnapshot ??= readActiveHtmlRenderTheme(undefined);
    return ssrFallbackSnapshot;
  }
  const next = readActiveHtmlRenderTheme(targetDoc);
  const fingerprint = JSON.stringify(next);
  const cached = snapshotCache.get(targetDoc);
  if (cached && cached.fingerprint === fingerprint) {
    return cached.value;
  }
  snapshotCache.set(targetDoc, { fingerprint, value: next });
  return next;
}

/**
 * React hook subscribing to Threebot's live active theme & font variables across built-in palettes
 * and imported VS Code / Open VSX themes.
 */
export function useHtmlRenderTheme(doc?: Document): HtmlRenderThemeTokens {
  return useSyncExternalStore(
    (onStoreChange) => subscribeActiveTheme(onStoreChange, doc),
    () => getStableThemeSnapshot(doc),
    () => getStableThemeSnapshot(undefined),
  );
}

/**
 * Build the structured `htmlPreviewTheme` payload for forwarding Threebot's active theme
 * to T3 Code's `html_preview` / `htmlPreviewTheme` capability when supported.
 */
export function buildHtmlPreviewThemePayload(
  theme?: HtmlRenderThemeTokens,
  doc?: Document,
): HtmlPreviewThemePayload {
  const resolved = theme ?? readActiveHtmlRenderTheme(doc);
  return buildHtmlPreviewThemeFromTokens(resolved);
}
