// Runtime theme engine.
// Applies built-in palettes, imported VS Code / Open VSX themes, typography, density,
// per-Bot accent surface tinting, and sanitized custom CSS live with zero flicker.
import { colorHex, isAvatarColor } from "../../../shared/avatar-color.mts";
import {
  BUILTIN_PALETTE_IDS,
  DEFAULT_THEME_PREFERENCES,
  isAdaptiveImportedTheme,
  normalizeThemePreferences,
  type BuiltinPaletteId,
  type ImportedTheme,
  type ImportedThemeUiStyle,
  type ThemeAppearance,
  type ThemePreferences,
  type ThreebotCssVariables,
} from "../../../shared/theme-preferences.mts";
import { sanitizeCustomCss, type SanitizedCssResult } from "./themeCssSanitizer";
import { DEFAULT_PALETTE, isDarkMode, PALETTES } from "./themes";
import { toShikiThemeRegistration, type ShikiThemeRegistration } from "./shikiThemeRegistration";

export const THEME_PACKAGE_STYLE_ID = "threebot-theme-package-css";
export const CUSTOM_THEME_STYLE_ID = "threebot-custom-theme";
export const RUNTIME_THEME_STYLE_ID = "threebot-theme-runtime";
export const THEME_PREFERENCES_STORAGE_KEY = "threebot.themePreferences.v1";

export type ApplyThemeOptions = {
  /** Override OS dark-mode check (defaults to `matchMedia("(prefers-color-scheme: dark)").matches`). */
  systemDark?: boolean;
  /** Active Bot's color (palette name like `"teal"` or `"#rrggbb"`) for optional per-Bot accent tinting. */
  activeBotColor?: string | null;
  /** Account accent choice (`"black"` or `"bot"`), exposed as `data-accent` for theme skins. */
  accent?: "black" | "bot" | null;
  /** Target Document (defaults to global `document`). */
  doc?: Document;
};

export type AppliedThemeState = {
  dark: boolean;
  palette: string;
  uiStyle: ImportedThemeUiStyle;
  activeImportedTheme: ImportedTheme | null;
  shikiTheme: ShikiThemeRegistration | null;
  packageCssResult: SanitizedCssResult | null;
  cssResult: SanitizedCssResult;
  botAccentTint: string | null;
};

const appliedCustomVarsByRoot = new WeakMap<HTMLElement, Set<string>>();

const RUNTIME_ENGINE_CSS = `
/* Threebot Theme Engine runtime bindings */
body {
  font-family: var(--font-sans);
  font-size: var(--ui-font-size, 14px);
}
.chat-view .bubble {
  font-size: var(--chat-font-size, 15px);
  line-height: calc(var(--chat-font-size, 15px) * 1.52);
}
.md code,
.md pre,
.md-code-block pre {
  font-family: var(--font-mono);
  font-size: var(--code-font-size, 13px);
}
.composer-controls textarea,
.chat-composer textarea {
  font-family: var(--font-composer, var(--font-sans));
}

/* Density modes */
html[data-density="compact"] {
  --density-scale: 0.85;
  --density-gap: 6px;
}
html[data-density="compact"] .chat-view .bubble {
  padding: 7px 12px;
}
html[data-density="compact"] .bot-row {
  min-height: 44px;
  padding-block: 5px;
}
html[data-density="compact"] .chat-header {
  height: 50px;
}
html[data-density="comfortable"] {
  --density-scale: 1;
  --density-gap: 10px;
}

/* Optional per-Bot subtle accent surface tinting */
html[data-bot-accent-tint="true"] .chat-header {
  background: color-mix(in srgb, var(--bot-accent-tint) 10%, var(--bg-chat));
  border-bottom-color: color-mix(in srgb, var(--bot-accent-tint) 24%, var(--border));
}
html[data-bot-accent-tint="true"] .chat-view,
html[data-bot-accent-tint="true"] main {
  background-image: linear-gradient(180deg, color-mix(in srgb, var(--bot-accent-tint) 7%, transparent) 0%, transparent 240px);
}

`.trim();

function isBuiltinPalette(id: string): id is BuiltinPaletteId {
  return (BUILTIN_PALETTE_IDS as readonly string[]).includes(id);
}

function detectSystemDark(doc: Document): boolean {
  const win = doc.defaultView ?? (typeof window !== "undefined" ? window : undefined);
  if (win && typeof win.matchMedia === "function") {
    return win.matchMedia("(prefers-color-scheme: dark)").matches;
  }
  return true;
}

function ensureStyleTag(doc: Document, id: string): HTMLStyleElement {
  const existing = doc.getElementById(id);
  if (existing && existing.tagName.toLowerCase() === "style") {
    return existing as HTMLStyleElement;
  }
  const style = doc.createElement("style");
  style.id = id;
  (doc.head ?? doc.documentElement).appendChild(style);
  return style;
}

function resolveBotAccentHex(botColor: string | null | undefined): string | null {
  if (!botColor || typeof botColor !== "string") return null;
  const trimmed = botColor.trim();
  if (!trimmed || trimmed === "black") return null;
  if (isAvatarColor(trimmed) || /^#[0-9a-f]{3}$/i.test(trimmed)) {
    return colorHex(trimmed);
  }
  return null;
}

/** Resolve the effective CSS variable map for an imported/custom theme at a given light/dark polarity. */
export function resolveImportedThemeVariables(
  theme: ImportedTheme,
  dark: boolean,
): ThreebotCssVariables {
  const modeVars = dark ? theme.modes?.dark : theme.modes?.light;
  if (!modeVars) return theme.cssVariables;
  return { ...theme.cssVariables, ...modeVars };
}

/**
 * Apply the full `ThemePreferences` state onto the DOM (`documentElement`, runtime `<style>`,
 * theme-bundled `<style id="threebot-theme-package-css">`, and sanitized `<style id="threebot-custom-theme">`)
 * with zero flicker.
 */
export function applyThemePreferences(
  rawPreferences: ThemePreferences,
  options: ApplyThemeOptions = {},
): AppliedThemeState {
  const prefs = normalizeThemePreferences(rawPreferences);
  const doc = options.doc ?? document;
  const root = doc.documentElement;
  const systemDark = options.systemDark ?? detectSystemDark(doc);

  // Ensure shared runtime stylesheet is mounted once.
  const runtimeStyle = ensureStyleTag(doc, RUNTIME_THEME_STYLE_ID);
  if (runtimeStyle.textContent !== RUNTIME_ENGINE_CSS) {
    runtimeStyle.textContent = RUNTIME_ENGINE_CSS;
  }

  // Locate active imported theme when using vscode / openvsx / custom / t3-sync pointing at an imported theme.
  const activeImportedTheme =
    prefs.themeSource === "vscode" ||
    prefs.themeSource === "openvsx" ||
    prefs.themeSource === "custom" ||
    !isBuiltinPalette(prefs.activeThemeId)
      ? prefs.importedThemes.find((t) => t.id === prefs.activeThemeId) ?? null
      : null;

  const dark = activeImportedTheme
    ? isAdaptiveImportedTheme(activeImportedTheme)
      ? isDarkMode(prefs.appearance, systemDark)
      : activeImportedTheme.type === "dark"
    : isDarkMode(prefs.appearance, systemDark);

  root.classList.toggle("dark", dark);
  root.style.colorScheme = dark ? "dark" : "light";
  root.dataset.themeSource = prefs.themeSource;
  root.dataset.themeId = prefs.activeThemeId;
  root.dataset.density = prefs.density;

  // Apply or clear custom CSS variables atomically (diffed against previous set to prevent flicker).
  const previousVars = appliedCustomVarsByRoot.get(root) ?? new Set<string>();
  const nextVars = new Set<string>();
  let resolvedPalette: string;
  let activeImportedVars: ThreebotCssVariables | null = null;

  if (activeImportedTheme) {
    resolvedPalette = "custom";
    root.dataset.palette = "custom";
    activeImportedVars = resolveImportedThemeVariables(activeImportedTheme, dark);
    for (const [key, value] of Object.entries(activeImportedVars)) {
      nextVars.add(key);
      if (root.style.getPropertyValue(key) !== value) {
        root.style.setProperty(key, value);
      }
    }
  } else {
    const requestedPalette = isBuiltinPalette(prefs.activeThemeId) ? prefs.activeThemeId : DEFAULT_PALETTE;
    const paletteInfo = PALETTES.find((p) => p.id === requestedPalette);
    // Dark-only built-in palettes (AMOLED, Graphite) fall back to Midnight in light mode.
    resolvedPalette = dark || paletteInfo?.light ? requestedPalette : "midnight";
    root.dataset.palette = resolvedPalette;
  }

  // Resolve structural UI style (`default` or `grokbot`).
  const resolvedUiStyle: ImportedThemeUiStyle =
    prefs.uiStyle === "grokbot"
      ? "grokbot"
      : prefs.uiStyle === "default"
        ? "default"
        : activeImportedTheme?.uiStyle ?? (!activeImportedTheme && resolvedPalette === "grokbot" ? "grokbot" : "default");
  root.dataset.uiStyle = resolvedUiStyle;

  if (options.accent === "black" || options.accent === "bot") {
    root.dataset.accent = options.accent;
  }

  for (const oldVar of previousVars) {
    if (!nextVars.has(oldVar)) root.style.removeProperty(oldVar);
  }
  appliedCustomVarsByRoot.set(root, nextVars);

  // Typography custom properties.
  const { typography } = prefs;
  root.style.setProperty("--ui-font-size", `${typography.uiFontSize}px`);
  root.style.setProperty("--chat-font-size", `${typography.chatFontSize}px`);
  root.style.setProperty("--code-font-size", `${typography.codeFontSize}px`);
  root.style.setProperty("--font-sans", typography.sansFamily);
  root.style.setProperty("--font-mono", typography.codeFamily);
  root.style.setProperty("--font-composer", typography.composerFamily);

  // Informational active Bot color (for themes that tint bot-scoped controls), independent of header wash.
  const resolvedBotHex = resolveBotAccentHex(options.activeBotColor);
  if (resolvedBotHex) {
    root.style.setProperty("--active-bot-color", resolvedBotHex);
  } else {
    root.style.removeProperty("--active-bot-color");
  }

  // Per-Bot accent surface tint.
  const botAccentTint = prefs.perBotAccentTint ? resolvedBotHex : null;
  if (botAccentTint) {
    root.style.setProperty("--bot-accent-tint", botAccentTint);
    root.dataset.botAccentTint = "true";
  } else {
    root.style.removeProperty("--bot-accent-tint");
    delete root.dataset.botAccentTint;
  }

  // Theme-bundled sanitized CSS (`<style id="threebot-theme-package-css">`), always before user custom CSS.
  const packageCssResult = activeImportedTheme?.customCss
    ? sanitizeCustomCss(activeImportedTheme.customCss)
    : null;
  const packageStyleEl = ensureStyleTag(doc, THEME_PACKAGE_STYLE_ID);
  const nextPackageCss = packageCssResult?.css ?? "";
  if (packageStyleEl.textContent !== nextPackageCss) {
    packageStyleEl.textContent = nextPackageCss;
  }

  // Sanitized user custom CSS (`<style id="threebot-custom-theme">`).
  const cssResult = sanitizeCustomCss(prefs.customCss);
  const customStyleEl = ensureStyleTag(doc, CUSTOM_THEME_STYLE_ID);
  if (customStyleEl.textContent !== cssResult.css) {
    customStyleEl.textContent = cssResult.css;
  }

  // Keep browser chrome theme-color in sync if meta tag exists.
  const metaTheme = doc.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    const computedBg =
      activeImportedVars?.["--bg-app"] ||
      doc.defaultView?.getComputedStyle(root).getPropertyValue("--bg-app").trim() ||
      (dark ? "#000000" : "#f9f8fd");
    metaTheme.setAttribute("content", computedBg);
  }

  return {
    dark,
    palette: resolvedPalette,
    uiStyle: resolvedUiStyle,
    activeImportedTheme,
    shikiTheme: activeImportedTheme ? toShikiThemeRegistration(activeImportedTheme, dark) : null,
    packageCssResult,
    cssResult,
    botAccentTint,
  };
}

export function loadThemePreferences(storage?: Pick<Storage, "getItem">): ThemePreferences {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    const raw = store?.getItem(THEME_PREFERENCES_STORAGE_KEY);
    if (!raw) return normalizeThemePreferences(DEFAULT_THEME_PREFERENCES);
    return normalizeThemePreferences(JSON.parse(raw));
  } catch {
    return normalizeThemePreferences(DEFAULT_THEME_PREFERENCES);
  }
}

/** Whether this device has saved its own theme preferences yet. */
export function hasStoredThemePreferences(storage?: Pick<Storage, "getItem">): boolean {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    return store?.getItem(THEME_PREFERENCES_STORAGE_KEY) != null;
  } catch {
    return false;
  }
}

/**
 * This device's theme preferences. Until the device saves its own, the account-level
 * `theme` (appearance) and `palette` from Threebot settings apply.
 */
export function resolveThemePreferences(
  account: { theme?: ThemeAppearance | null; palette?: string | null },
  storage?: Pick<Storage, "getItem">,
): ThemePreferences {
  const stored = loadThemePreferences(storage);
  if (hasStoredThemePreferences(storage)) return stored;
  return normalizeThemePreferences({
    ...stored,
    appearance: account.theme ?? stored.appearance,
    activeThemeId: account.palette ?? stored.activeThemeId,
  });
}

/** Display name for the active color theme (built-in palette or installed theme). */
export function activeThemeLabel(prefs: ThemePreferences): string {
  const imported = prefs.importedThemes.find((theme) => theme.id === prefs.activeThemeId);
  if (imported && !isBuiltinPalette(prefs.activeThemeId)) return imported.name;
  return PALETTES.find((palette) => palette.id === prefs.activeThemeId)?.label ?? PALETTES[0].label;
}

export function saveThemePreferences(
  preferences: ThemePreferences,
  storage?: Pick<Storage, "setItem">,
): ThemePreferences {
  const normalized = normalizeThemePreferences(preferences);
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    store?.setItem(THEME_PREFERENCES_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Storage may be unavailable in private browsing or test sandboxes.
  }
  return normalized;
}

/**
 * Subscribe to OS color-scheme changes so `appearance: "system"` stays live without flicker.
 * Returns a cleanup function.
 */
export function watchThemePreferences(
  getPreferences: () => ThemePreferences,
  options: Omit<ApplyThemeOptions, "systemDark"> = {},
): () => void {
  const doc = options.doc ?? document;
  const win = doc.defaultView ?? (typeof window !== "undefined" ? window : undefined);
  const mq = win && typeof win.matchMedia === "function" ? win.matchMedia("(prefers-color-scheme: dark)") : null;
  const reapply = () => {
    applyThemePreferences(getPreferences(), {
      ...options,
      systemDark: mq ? mq.matches : true,
    });
  };
  reapply();
  if (!mq) return () => {};
  mq.addEventListener("change", reapply);
  return () => mq.removeEventListener("change", reapply);
}
