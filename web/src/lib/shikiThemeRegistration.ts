import type { ImportedTheme, ShikiTokenColor, ThemePolarity } from "../../../shared/theme-preferences.mts";

export type ShikiThemeRegistration = {
  name: string;
  displayName: string;
  type: ThemePolarity;
  fg: string;
  bg: string;
  colors: Record<string, string>;
  settings: ShikiTokenColor[];
  tokenColors: ShikiTokenColor[];
};

/**
 * Convert a stored `ImportedTheme` into a Shiki-compatible theme registration object
 * (`ThemeRegistrationRaw` shape) so code blocks can render with the imported theme's tokens.
 */
export function toShikiThemeRegistration(theme: ImportedTheme, activeDark?: boolean): ShikiThemeRegistration {
  const resolvedDark = activeDark ?? (theme.type === "dark");
  const modeVars = resolvedDark ? theme.modes?.dark : theme.modes?.light;
  const mergedVars = modeVars ? { ...theme.cssVariables, ...modeVars } : theme.cssVariables;
  const bg =
    modeVars?.["--code-bg"] ??
    modeVars?.["--bg-app"] ??
    theme.editorBackground ??
    mergedVars["--code-bg"] ??
    mergedVars["--bg-app"] ??
    (resolvedDark ? "#121218" : "#ffffff");
  const fg =
    modeVars?.["--code-fg"] ??
    modeVars?.["--fg"] ??
    theme.editorForeground ??
    mergedVars["--code-fg"] ??
    mergedVars["--fg"] ??
    (resolvedDark ? "#f2f0fb" : "#1b1830");
  const tokens =
    (resolvedDark ? theme.darkTokenColors : theme.lightTokenColors) ??
    theme.tokenColors;
  return {
    name: theme.id,
    displayName: theme.name,
    type: resolvedDark ? "dark" : "light",
    fg,
    bg,
    colors: {
      "editor.background": bg,
      "editor.foreground": fg,
    },
    settings: tokens,
    tokenColors: tokens,
  };
}
