import { useId, useState, type ReactNode } from "react";
import clsx from "clsx";
import ReactMarkdown from "react-markdown";
import { remarkGfm } from "../lib/remarkSyntax";
import { Code2, Eye, Maximize2 } from "lucide-react";
import { type HtmlRenderThemeTokens } from "../lib/htmlRenderProtocol";
import { HtmlRenderFrame } from "./HtmlRenderFrame";
import { isPreviewableCodeLanguage, PREVIEWABLE_CODE_LANGUAGES, type PreviewLanguageKind } from "../lib/previewableCodeLanguage";
import "./HtmlRender.css";

export { isPreviewableCodeLanguage, PREVIEWABLE_CODE_LANGUAGES, type PreviewLanguageKind };

/**
 * Wrap raw SVG source in a clean, centered HTML document so it runs inside `HtmlRenderFrame`'s
 * strict CSP `sandbox="allow-scripts"` iframe without ever exposing the host origin.
 */
export function buildSvgPreviewDocument(svgSource: string): string {
  return [
    "<!doctype html>",
    "<html>",
    "<head>",
    "<style>",
    "body{margin:0;padding:12px;display:flex;align-items:center;justify-content:center;box-sizing:border-box;min-height:120px;}",
    "svg{display:block;max-width:100%;height:auto;margin:0 auto;}",
    "</style>",
    "</head>",
    `<body>${svgSource}</body>`,
    "</html>",
  ].join("");
}

export type CodeBlockPreviewProps = {
  /** Raw source inside the fenced code block. */
  source: string;
  /** Fence language token (e.g. `"html"`, `"svg"`, `"markdown"`, `"md"`). */
  language: string;
  /** Rendered syntax-highlighted code block shown in `"code"` mode. */
  children?: ReactNode;
  /** Initial toggle state (`"code"` by default). */
  defaultMode?: "code" | "preview";
  /** Optional custom markdown preview renderer for `"markdown"`/`"md"` blocks. */
  renderMarkdown?: (source: string) => ReactNode;
  /** Optional explicit theme override for the sandboxed preview iframe. */
  theme?: HtmlRenderThemeTokens;
  /** Optional callback to open HTML/SVG previews in `HtmlRenderDialog`. */
  onExpand?: (args: { html: string; title: string; kind: "html" | "svg" }) => void;
  /** Optional callback when the user toggles between Code and Preview. */
  onModeChange?: (mode: "code" | "preview") => void;
  className?: string;
};

/**
 * Compact `"Code" | "Preview"` live toggle wrapper for `html`, `svg`, and `markdown`/`md`
 * fenced code blocks (T3 `#43101` parity).
 *
 * - Non-previewable languages render `children` directly with zero extra chrome.
 * - HTML & SVG previews run inside `HtmlRenderFrame` with strict CSP + `sandbox="allow-scripts"`.
 * - Markdown previews render safely with `skipHtml` + GFM.
 */
export function CodeBlockPreview({
  source,
  language,
  children,
  defaultMode = "code",
  renderMarkdown,
  theme,
  onExpand,
  onModeChange,
  className,
}: CodeBlockPreviewProps) {
  const kind = isPreviewableCodeLanguage(language);
  const reactId = useId();
  const [mode, setMode] = useState<"code" | "preview">(defaultMode);

  if (!kind) {
    return <>{children ?? <pre><code>{source}</code></pre>}</>;
  }

  const switchMode = (next: "code" | "preview") => {
    setMode(next);
    onModeChange?.(next);
  };

  const previewHtml = kind === "svg" ? buildSvgPreviewDocument(source) : source;
  const previewTitle =
    kind === "svg" ? "SVG preview" : kind === "html" ? "HTML preview" : "Markdown preview";
  const cacheKey = `code-preview:${kind}:${reactId}`;

  return (
    <div
      className={clsx("code-block-preview-shell", className)}
      data-code-preview-kind={kind}
      data-code-preview-mode={mode}
    >
      <div className="code-block-preview-bar">
        <span className="code-block-preview-lang" translate="no">{language.trim().toLowerCase()}</span>
        <div className="code-block-preview-tabs" role="group" aria-label="Code block view mode">
          <button
            type="button"
            className="code-block-preview-tab"
            aria-pressed={mode === "code"}
            onClick={() => switchMode("code")}
          >
            <Code2 size={14} aria-hidden="true" />
            Code
          </button>
          <button
            type="button"
            className="code-block-preview-tab"
            aria-pressed={mode === "preview"}
            onClick={() => switchMode("preview")}
          >
            <Eye size={14} aria-hidden="true" />
            Preview
          </button>
        </div>
        {mode === "preview" && (kind === "html" || kind === "svg") && onExpand && (
          <button
            type="button"
            className="code-block-preview-expand"
            aria-label={`Expand ${previewTitle}`}
            title="Expand preview"
            onClick={() => onExpand({ html: previewHtml, title: previewTitle, kind })}
          >
            <Maximize2 size={15} aria-hidden="true" />
          </button>
        )}
      </div>

      {mode === "code" ? (
        <div className="code-block-preview-code">
          {children ?? (
            <pre className="m-0 overflow-x-auto p-3 font-mono text-[12.5px]">
              <code>{source}</code>
            </pre>
          )}
        </div>
      ) : kind === "markdown" ? (
        <div className="md code-block-preview-md" data-markdown-preview>
          {renderMarkdown ? (
            renderMarkdown(source)
          ) : (
            <ReactMarkdown skipHtml remarkPlugins={[[remarkGfm, { singleTilde: false }]]}>
              {source}
            </ReactMarkdown>
          )}
        </div>
      ) : (
        <HtmlRenderFrame
          html={previewHtml}
          title={previewTitle}
          cacheKey={cacheKey}
          fallbackHeight={kind === "svg" ? 240 : 320}
          theme={theme}
          onExpand={
            onExpand
              ? () => onExpand({ html: previewHtml, title: previewTitle, kind })
              : undefined
          }
          className="m-0 rounded-none border-0"
        />
      )}
    </div>
  );
}
