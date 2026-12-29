export type PreviewLanguageKind = "html" | "svg" | "markdown";

export const PREVIEWABLE_CODE_LANGUAGES: ReadonlySet<string> = new Set([
  "html",
  "htm",
  "svg",
  "image/svg+xml",
  "svg+xml",
  "markdown",
  "md",
]);

/** Classify a fenced code block language into a live-previewable kind, or `null` if code-only. */
export function isPreviewableCodeLanguage(language: string | null | undefined): PreviewLanguageKind | null {
  if (!language) return null;
  const normalized = language.trim().toLowerCase();
  if (normalized === "html" || normalized === "htm") return "html";
  if (normalized === "svg" || normalized === "image/svg+xml" || normalized === "svg+xml") return "svg";
  if (normalized === "markdown" || normalized === "md") return "markdown";
  return null;
}
