import type { Settings } from "./types";

export type Palette = Settings["palette"];

/** Colour themes. The first five come from T3 Code's palettes (MIT), the rest are ours. */
export const PALETTES: { id: Palette; label: string; dark: [bg: string, accent: string]; light?: [bg: string, accent: string] }[] = [
  { id: "amoled", label: "AMOLED", dark: ["#000000", "#f5f5f7"] },
  { id: "graphite", label: "Graphite", dark: ["#121212", "#4d9bff"] },
  { id: "grokbot", label: "Grok Bot", dark: ["#121212", "#4d9bff"], light: ["#fcfcfc", "#1680f3"] },
  { id: "midnight", label: "Midnight", dark: ["#121020", "#8c8ef2"], light: ["#f9f8fd", "#5b55e0"] },
  { id: "t3", label: "T3", dark: ["#0a0a0a", "#60a5fa"], light: ["#fcfcfc", "#3b82f6"] },
  { id: "t3-chat", label: "T3 Chat", dark: ["oklch(0.228 0.02 307)", "oklch(0.75 0.16 4)"], light: ["oklch(0.982 0.01 326)", "oklch(0.59 0.22 1)"] },
  { id: "grove", label: "Grove", dark: ["oklch(0.26 0.02 163)", "oklch(0.8 0.13 157)"], light: ["oklch(0.972 0.005 157)", "oklch(0.52 0.11 158)"] },
  { id: "ocean", label: "Ocean", dark: ["oklch(0.243 0.024 251)", "oklch(0.76 0.11 242)"], light: ["oklch(0.974 0.003 242)", "oklch(0.54 0.12 247)"] },
  { id: "ember", label: "Ember", dark: ["oklch(0.246 0.019 42)", "oklch(0.76 0.12 52)"], light: ["oklch(0.977 0.003 61)", "oklch(0.55 0.13 45)"] },
  { id: "iris", label: "Iris", dark: ["oklch(0.226 0.031 294)", "oklch(0.67 0.17 294)"], light: ["oklch(0.977 0.004 303)", "oklch(0.53 0.15 294)"] },
  { id: "warm-parchment", label: "Warm Parchment", dark: ["#211b17", "#ffab80"], light: ["#fcf6e9", "#953e24"] },
  { id: "studio-slate", label: "Studio Slate", dark: ["#181b20", "#80b4ff"], light: ["#f7f8fa", "#064ecc"] },
  { id: "midnight-glass", label: "Midnight Glass", dark: ["#0a1426", "#76dff5"], light: ["#f1f8fc", "#00617a"] },
];

export const DEFAULT_PALETTE: Palette = "amoled";

/**
 * Semantic notification-dot colours. `threebot.css` carries the same values as CSS custom
 * properties (shared JS cannot style the row); the test keeps the two in step and checks contrast.
 * Dot tokens are graphics (WCAG 1.4.11, >= 3:1); text tokens are for any visible words (>= 4.5:1).
 */
export type DotTokens = {
  needsYou: string;
  needsYouText: string;
  failed: string;
  failedSeen: string;
  failedText: string;
  unread: string;
  unreadText: string;
};

export const DOT_TOKENS: Readonly<Record<"light" | "dark" | "graphite", DotTokens>> = {
  light: {
    needsYou: "#a05a00",
    needsYouText: "#8a5200",
    failed: "#c4503e",
    failedSeen: "#bf5a49",
    failedText: "#a9402f",
    unread: "#1a1c1f",
    unreadText: "#1a1c1f",
  },
  dark: {
    needsYou: "#f0a030",
    needsYouText: "#f0a030",
    failed: "#e07a66",
    failedSeen: "#b87868",
    failedText: "#f09a88",
    unread: "#f2f0fb",
    unreadText: "#f2f0fb",
  },
  graphite: {
    needsYou: "#f0a030",
    needsYouText: "#f0a030",
    failed: "#e07a66",
    failedSeen: "#b87868",
    failedText: "#f09a88",
    unread: "#f2f0fb",
    unreadText: "#f2f0fb",
  },
};

/** Row backgrounds the dots must be distinguishable on: normal, hover and selected. */
export const DOT_BACKGROUNDS: Readonly<Record<"light" | "dark" | "graphite", readonly string[]>> = {
  light: ["#ffffff", "#f4f4f5", "#e4e2ef"],
  dark: ["#0e0e0e", "#1b1b1b", "#232323"],
  graphite: ["#0e0e0e", "#1a1a1a", "#212121"],
};

/** Whether the document should use dark tokens for this mode and OS preference. */
export function isDarkMode(theme: Settings["theme"], systemDark: boolean) {
  return theme === "dark" || (theme === "system" && systemDark);
}
