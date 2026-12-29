// Rich active-palette Mermaid theme variable & secure config builder.
// Uses Threebot's live active palette/accent/typography (built-in AND imported VS Code / Open VSX)
// instead of Mermaid's generic dark/neutral themes.
import type { MermaidConfig } from "mermaid";
import {
  graphicColorOn,
  mixRgbaColors,
  parseCssColor,
  readableTextOn,
  rgbaToHex,
  type HtmlRenderThemeTokens,
} from "./htmlRenderProtocol";
import { readActiveHtmlRenderTheme } from "./useHtmlRenderTheme";

export type MermaidThemeVariables = Record<string, string | boolean>;

function blendHex(base: string, tint: string, ratio: number): string {
  const a = parseCssColor(base);
  const b = parseCssColor(tint);
  if (!a || !b) return base;
  return rgbaToHex(mixRgbaColors([a[0], a[1], a[2], 1], [b[0], b[1], b[2], 1], ratio));
}

/**
 * Build a rich Mermaid `themeVariables` dictionary from Threebot's active theme tokens.
 * Pair with `theme: "base"` in Mermaid v12 so every diagram type (flowchart, sequence,
 * state, class, ER, pie, gitGraph, journey) inherits the active palette and WCAG 3:1 chart tokens.
 */
export function buildMermaidThemeVariables(
  activeTheme?: HtmlRenderThemeTokens,
): MermaidThemeVariables {
  const theme = activeTheme ?? readActiveHtmlRenderTheme();
  const dark = theme.dark;

  const primaryBkg = blendHex(theme.surface, theme.accent, dark ? 0.18 : 0.11);
  const primaryText = readableTextOn(primaryBkg);
  const primaryBorder = graphicColorOn(theme.accent, theme.background, 3);

  const secondaryBkg = blendHex(theme.surface, theme.charts[1], dark ? 0.16 : 0.1);
  const secondaryText = readableTextOn(secondaryBkg);
  const secondaryBorder = theme.charts[1];

  const tertiaryBkg = blendHex(theme.surface, theme.charts[2], dark ? 0.16 : 0.1);
  const tertiaryText = readableTextOn(tertiaryBkg);
  const tertiaryBorder = theme.charts[2];

  const clusterBkg = blendHex(theme.background, theme.surface, dark ? 0.65 : 0.72);
  const clusterBorder = theme.borderStrong;
  const lineColor = graphicColorOn(theme.mutedForeground, theme.background, 3);
  const noteBkg = blendHex(theme.elevated, theme.warning, dark ? 0.18 : 0.14);
  const noteText = readableTextOn(noteBkg);
  const activationBkg = blendHex(theme.surface, theme.accent, dark ? 0.24 : 0.16);
  const labelBoxBkg = theme.elevated;

  return {
    darkMode: dark,
    background: theme.background,
    fontFamily: theme.fontSans,
    fontSize: "14px",
    dropShadow: "none",

    // Core flowchart / generic node palette
    primaryColor: primaryBkg,
    primaryTextColor: primaryText,
    primaryBorderColor: primaryBorder,
    secondaryColor: secondaryBkg,
    secondaryTextColor: secondaryText,
    secondaryBorderColor: secondaryBorder,
    tertiaryColor: tertiaryBkg,
    tertiaryTextColor: tertiaryText,
    tertiaryBorderColor: tertiaryBorder,

    // Canvas, edges, clusters
    mainBkg: theme.surface,
    nodeBkg: primaryBkg,
    nodeBorder: primaryBorder,
    nodeTextColor: primaryText,
    clusterBkg,
    clusterBorder,
    lineColor,
    defaultLinkColor: lineColor,
    textColor: theme.foreground,
    titleColor: theme.foreground,
    edgeLabelBackground: theme.background,
    border1: theme.borderStrong,
    border2: primaryBorder,

    // Sequence diagrams
    actorBkg: primaryBkg,
    actorBorder: primaryBorder,
    actorTextColor: primaryText,
    actorLineColor: lineColor,
    signalColor: theme.foreground,
    signalTextColor: theme.foreground,
    labelBoxBkgColor: labelBoxBkg,
    labelBoxBorderColor: theme.borderStrong,
    labelTextColor: theme.foreground,
    loopTextColor: theme.foreground,
    noteBkgColor: noteBkg,
    noteBorderColor: theme.warning,
    noteTextColor: noteText,
    activationBkgColor: activationBkg,
    activationBorderColor: primaryBorder,
    sequenceNumberColor: theme.accentForeground,

    // Class / State / ER diagrams
    classText: primaryText,
    labelColor: theme.foreground,
    altBackground: clusterBkg,
    attributeBackgroundColorOdd: theme.surface,
    attributeBackgroundColorEven: theme.elevated,

    // Pie & categorical palettes derived from Threebot's WCAG 3:1 chart tokens
    pie1: theme.charts[0],
    pie2: theme.charts[1],
    pie3: theme.charts[2],
    pie4: theme.charts[3],
    pie5: theme.charts[4],
    pie6: theme.charts[5],
    pieStrokeColor: theme.background,
    pieStrokeWidth: "1.5px",
    pieOuterStrokeColor: theme.borderStrong,
    pieTitleTextColor: theme.foreground,
    pieSectionTextColor: readableTextOn(theme.charts[0]),
    pieLegendTextColor: theme.foreground,

    // Git graph & cScale series
    git0: theme.charts[0],
    git1: theme.charts[1],
    git2: theme.charts[2],
    git3: theme.charts[3],
    git4: theme.charts[4],
    git5: theme.charts[5],
    gitBranchLabel0: readableTextOn(theme.charts[0]),
    gitBranchLabel1: readableTextOn(theme.charts[1]),
    gitBranchLabel2: readableTextOn(theme.charts[2]),
    gitBranchLabel3: readableTextOn(theme.charts[3]),
    gitBranchLabel4: readableTextOn(theme.charts[4]),
    gitBranchLabel5: readableTextOn(theme.charts[5]),
    cScale0: theme.charts[0],
    cScale1: theme.charts[1],
    cScale2: theme.charts[2],
    cScale3: theme.charts[3],
    cScale4: theme.charts[4],
    cScale5: theme.charts[5],
    fillType0: primaryBkg,
    fillType1: secondaryBkg,
    fillType2: tertiaryBkg,
    fillType3: blendHex(theme.surface, theme.charts[3], dark ? 0.16 : 0.1),
    fillType4: blendHex(theme.surface, theme.charts[4], dark ? 0.16 : 0.1),
    fillType5: blendHex(theme.surface, theme.charts[5], dark ? 0.16 : 0.1),
  };
}

/**
 * Drop-in secure `MermaidConfig` bound to Threebot's active palette & typography.
 * Keeps `securityLevel: "strict"` and `htmlLabels: false` while upgrading Mermaid from
 * generic dark/neutral to full active-palette styling.
 */
export function buildMermaidConfig(activeTheme?: HtmlRenderThemeTokens): MermaidConfig {
  const theme = activeTheme ?? readActiveHtmlRenderTheme();
  return {
    startOnLoad: false,
    securityLevel: "strict",
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    class: { htmlLabels: false },
    suppressErrorRendering: true,
    maxTextSize: 20_000,
    maxEdges: 300,
    theme: "base",
    themeVariables: buildMermaidThemeVariables(theme),
    look: "classic",
    layout: "dagre",
    logLevel: "fatal",
    fontFamily: theme.fontSans,
    secure: [
      "secure",
      "securityLevel",
      "startOnLoad",
      "maxTextSize",
      "maxEdges",
      "suppressErrorRendering",
      "htmlLabels",
      "flowchart",
      "class",
      "themeCSS",
      "themeVariables",
      "theme",
      "fontFamily",
      "dompurifyConfig",
      "look",
      "layout",
    ],
  };
}
