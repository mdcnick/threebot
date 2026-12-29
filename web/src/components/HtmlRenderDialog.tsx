import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import clsx from "clsx";
import { Download, ImageDown, LoaderCircle, Maximize2, Minimize2, Minus, Plus, X } from "lucide-react";
import {
  buildHtmlRenderSrcDoc,
  buildStandaloneDownloadHtml,
  buildThemeMessage,
  clampHtmlRenderHeight,
  clampHtmlRenderZoom,
  computeZoomedLayoutWidth,
  HTML_RENDER_DEFAULT_HEIGHT,
  HTML_RENDER_DIALOG_MAX_WIDTH,
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_SANDBOX,
  HTML_RENDER_ZOOM_MAX,
  HTML_RENDER_ZOOM_MIN,
  parseHtmlRenderMessage,
  renderHtmlToPngBlob,
  safeDownloadFilename,
  scrollHtmlRenderFrameTo,
  stepHtmlRenderZoom,
  triggerBlobDownload,
  type HtmlRenderThemeTokens,
} from "../lib/htmlRenderProtocol";
import { useHtmlRenderTheme } from "../lib/useHtmlRenderTheme";
import { useHtmlRenderLinks } from "./HtmlRenderLinkPrompt";
import { globalShortcutsActive, useGlobalShortcutsActive } from "../lib/shortcuts";
import "./HtmlRender.css";

export type HtmlRenderDialogProps = {
  open: boolean;
  onClose: () => void;
  html: string;
  title: string;
  /** Optional explicit theme override (defaults to live Threebot `useHtmlRenderTheme()`). */
  theme?: HtmlRenderThemeTokens;
  /** Show an inline reload banner when a newer revision arrived while the dialog is open. */
  hasUpdate?: boolean;
  onReloadUpdate?: () => void;
  /** Called when `Cmd/Ctrl+K` is triggered in the dialog or forwarded from inside the iframe. */
  onCommandPalette?: () => void;
  /** Optional custom download handler for `.html` export. */
  onDownloadHtml?: (args: { html: string; filename: string; blob: Blob }) => void;
  /** Optional custom PNG capture/export handler. */
  onSavePng?: (args: {
    html: string;
    title: string;
    theme: HtmlRenderThemeTokens;
    width: number;
    height: number;
  }) => Promise<Blob | void>;
  /** Optional footer slot (e.g. `ResourceComposer` to ask the Bot about the page). */
  footer?: ReactNode;
  /** Initial zoom factor (`0.5`..`2.0`, default `1`). */
  initialZoom?: number;
  /** Initial wide column mode (default `false` = `1144px` max column). */
  initialWide?: boolean;
  /** Initial measured content height fallback. */
  initialHeight?: number;
  /** Optional custom aria-label for the close button (defaults to `"Close visual"`). */
  closeLabel?: string;
  /** Optional extra CSS class on the update status bar. */
  updateClassName?: string;
  /** Optional ref to focus when the dialog closes. */
  returnFocusTo?: RefObject<HTMLElement | null>;
  /** Optional inline styles for the `<dialog>` element (e.g. mobile visualViewport sizing). */
  dialogStyle?: CSSProperties;
};

/**
 * Expanded interactive viewer dialog for `html_render` visuals (T3 Code parity).
 *
 * - Zoom controls (`-` / `100%` / `+`, `50%`–`200%`) that reflow layout width at `width / zoom`.
 * - Clean `1144px` max column width with a **Wide** toggle.
 * - Keyboard shortcut forwarding (`Escape` closes, `Cmd/Ctrl+K` opens command palette).
 * - Sanitized standalone **Download `.html`** and **Save PNG** actions.
 * - Strict `sandbox="allow-scripts"` + CSP, with zero `allow-popups` or raw `target="_blank"` asset links.
 * - Live theme updates via `postMessage` without reloading `srcDoc`.
 */
export function HtmlRenderDialog({
  open,
  onClose,
  html,
  title,
  theme: themeOverride,
  hasUpdate = false,
  onReloadUpdate,
  onCommandPalette,
  onDownloadHtml,
  onSavePng,
  footer,
  initialZoom = 1,
  initialWide = false,
  initialHeight = HTML_RENDER_DEFAULT_HEIGHT,
  closeLabel = "Close visual",
  updateClassName,
  returnFocusTo,
  dialogStyle,
}: HtmlRenderDialogProps) {
  const reactId = useId();
  const instanceId = `hrd-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const liveTheme = useHtmlRenderTheme();
  const activeTheme = themeOverride ?? liveTheme;
  const activeThemeRef = useRef(activeTheme);
  activeThemeRef.current = activeTheme;
  const shortcutsActive = useGlobalShortcutsActive();
  const shortcutsActiveRef = useRef(shortcutsActive);
  shortcutsActiveRef.current = shortcutsActive;

  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const previousFocusRef = useRef<Element | null>(null);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onCommandPaletteRef = useRef(onCommandPalette);
  onCommandPaletteRef.current = onCommandPalette;

  const [zoom, setZoom] = useState<number>(() => clampHtmlRenderZoom(initialZoom));
  const [wide, setWide] = useState<boolean>(initialWide);
  const [stageWidth, setStageWidth] = useState<number>(HTML_RENDER_DIALOG_MAX_WIDTH);
  const [contentHeight, setContentHeight] = useState<number>(() =>
    clampHtmlRenderHeight(initialHeight, HTML_RENDER_MAX_FIT_HEIGHT),
  );
  const [exportingPng, setExportingPng] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  // Reset transient export error when reopening or switching document.
  useEffect(() => {
    if (open) {
      setZoom(clampHtmlRenderZoom(initialZoom));
      setWide(initialWide);
      setExportError(null);
    }
  }, [open, initialZoom, initialWide]);

  // Build `srcDoc` ONLY when `html`, `instanceId`, or dialog open state changes — never on live theme changes.
  const srcDoc = useMemo(
    () =>
      open
        ? buildHtmlRenderSrcDoc(html, activeThemeRef.current, {
            instanceId,
            forwardCommandPaletteShortcut: shortcutsActiveRef.current,
          })
        : "",
    [html, instanceId, open],
  );

  // Inside the modal `<dialog>`: the rest of the page is inert, so the prompt renders in place. It belongs
  // to one document: closing the dialog, a new `html`, Reload, or the frame reloading itself drops it.
  const linkResetKey = useMemo(() => ({ srcDoc, open }), [srcDoc, open]);
  const { openLink, clearPrompt: clearLinkPrompt, prompt: linkPrompt } = useHtmlRenderLinks(iframeRef, {
    inline: true,
    resetKey: linkResetKey,
  });
  const clearLinkPromptRef = useRef(clearLinkPrompt);
  clearLinkPromptRef.current = clearLinkPrompt;

  const pushTheme = useCallback((tokens: HtmlRenderThemeTokens, forwardCommandPaletteShortcut = shortcutsActiveRef.current) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage(buildThemeMessage(tokens, { forwardCommandPaletteShortcut }), "*");
    } catch {
      // Frame may not be attached yet.
    }
  }, []);

  const didMountThemeRef = useRef(false);
  useEffect(() => {
    if (!open) {
      didMountThemeRef.current = false;
      return;
    }
    if (!didMountThemeRef.current) {
      didMountThemeRef.current = true;
      return;
    }
    pushTheme(activeTheme, shortcutsActive);
  }, [activeTheme, shortcutsActive, open, pushTheme]);

  // Modal lifecycle: open native `<dialog>`, lock body scroll, manage focus restoration.
  useEffect(() => {
    if (!open) return;
    const panel = dialogRef.current;
    if (!panel) return;
    previousFocusRef.current = document.activeElement;
    const prevOverflow = document.body.style.overflow;
    if (typeof panel.showModal === "function" && !panel.open) {
      try {
        panel.showModal();
      } catch {
        panel.setAttribute("open", "");
      }
    } else if (!panel.open) {
      panel.setAttribute("open", "");
    }
    closeBtnRef.current?.focus({ preventScroll: true });
    document.body.style.overflow = "hidden";
    return () => {
      if (typeof panel.close === "function" && panel.open) {
        panel.close();
      } else {
        panel.removeAttribute("open");
      }
      document.body.style.overflow = prevOverflow;
      const fallbackTarget = returnFocusTo?.current;
      const prev = fallbackTarget?.isConnected ? fallbackTarget : previousFocusRef.current;
      if (prev instanceof HTMLElement && prev !== document.body && prev.isConnected) {
        prev.focus({ preventScroll: true });
      }
    };
  }, [open, returnFocusTo]);

  // Observe available stage width for responsive reflow calculation.
  useEffect(() => {
    if (!open) return;
    const stage = stageRef.current;
    if (!stage) return;
    const measureStage = () => {
      const raw = stage.clientWidth;
      if (raw > 0) {
        const style = window.getComputedStyle(stage);
        const padX =
          (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
        const inner = Math.max(240, Math.round(raw - padX));
        setStageWidth(inner);
      } else {
        const fallbackWidth = Math.max(320, (window.innerWidth || HTML_RENDER_DIALOG_MAX_WIDTH) - 32);
        setStageWidth(fallbackWidth);
      }
    };
    measureStage();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measureStage);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [open]);

  const forwardCommandPalette = useCallback((metaKey: boolean, ctrlKey: boolean, shiftKey = false, altKey = false) => {
    if (onCommandPaletteRef.current) {
      onCommandPaletteRef.current();
      return;
    }
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "k",
        metaKey,
        ctrlKey,
        shiftKey,
        altKey,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, []);

  // Keyboard shortcuts at dialog level (`Escape`, `Cmd/Ctrl+K`, zoom shortcuts).
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        // An open link prompt takes Escape first (it also listens itself, in the capture phase).
        if (!clearLinkPromptRef.current()) onCloseRef.current();
        return;
      }
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return;
      const lower = event.key.toLowerCase();
      if (lower === "k" && !event.altKey && !event.shiftKey) {
        if (!globalShortcutsActive()) return;
        event.preventDefault();
        forwardCommandPalette(event.metaKey, event.ctrlKey, event.shiftKey, event.altKey);
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        setZoom((z) => stepHtmlRenderZoom(z, 1));
      } else if (event.key === "-") {
        event.preventDefault();
        setZoom((z) => stepHtmlRenderZoom(z, -1));
      } else if (event.key === "0") {
        event.preventDefault();
        setZoom(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, forwardCommandPalette]);

  // Listen for validated bridge messages from the dialog iframe (`ready`, `resize`, `shortcut`, `open-link`).
  useEffect(() => {
    if (!open) return;
    const onMessage = (event: MessageEvent<unknown>) => {
      const parsed = parseHtmlRenderMessage(event, iframeRef.current?.contentWindow, instanceId);
      if (!parsed) return;
      if (parsed.kind === "open-link") {
        openLink(parsed);
        return;
      }
      if (parsed.kind === "scroll") {
        scrollHtmlRenderFrameTo(iframeRef.current, parsed.top);
        return;
      }
      if (parsed.kind === "ready") {
        pushTheme(activeThemeRef.current);
        return;
      }
      if (parsed.kind === "resize") {
        setContentHeight(clampHtmlRenderHeight(parsed.height, HTML_RENDER_MAX_FIT_HEIGHT));
        return;
      }
      if (parsed.kind === "shortcut") {
        if (parsed.key === "Escape") {
          if (!clearLinkPromptRef.current()) onCloseRef.current();
        } else if (parsed.key === "k" && (parsed.metaKey || parsed.ctrlKey) && globalShortcutsActive()) {
          forwardCommandPalette(parsed.metaKey, parsed.ctrlKey, parsed.shiftKey, parsed.altKey);
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [open, instanceId, pushTheme, forwardCommandPalette, openLink]);

  if (!open) return null;

  const safeTitle = title.trim() || "Untitled visual";
  const effectiveColumnWidth = wide
    ? stageWidth
    : Math.min(stageWidth, HTML_RENDER_DIALOG_MAX_WIDTH);
  const layoutWidth = computeZoomedLayoutWidth(effectiveColumnWidth, zoom);
  const scaledHeight = Math.ceil(contentHeight * zoom);

  const handleDownloadHtml = () => {
    setExportError(null);
    const standalone = buildStandaloneDownloadHtml(html, activeTheme, safeTitle);
    const blob = new Blob([standalone], { type: "text/html;charset=utf-8" });
    const filename = safeDownloadFilename(safeTitle, "html");
    if (onDownloadHtml) {
      onDownloadHtml({ html: standalone, filename, blob });
      return;
    }
    triggerBlobDownload(blob, filename);
  };

  const handleSavePng = async () => {
    if (exportingPng) return;
    setExportingPng(true);
    setExportError(null);
    try {
      const exportWidth = Math.round(effectiveColumnWidth);
      const exportHeight = Math.min(contentHeight, 2400);
      if (onSavePng) {
        const result = await onSavePng({
          html,
          title: safeTitle,
          theme: activeTheme,
          width: exportWidth,
          height: exportHeight,
        });
        if (result instanceof Blob) {
          triggerBlobDownload(result, safeDownloadFilename(safeTitle, "png"));
        }
      } else {
        const pngBlob = await renderHtmlToPngBlob(html, activeTheme, {
          width: exportWidth,
          height: exportHeight,
          title: safeTitle,
        });
        triggerBlobDownload(pngBlob, safeDownloadFilename(safeTitle, "png"));
      }
    } catch {
      setExportError("Couldn't save PNG.");
    } finally {
      setExportingPng(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="html-render-dialog"
      style={dialogStyle}
      aria-label={safeTitle}
      data-html-render-dialog
      data-wide={wide ? "true" : "false"}
      data-zoom={zoom}
      onCancel={(event) => {
        event.preventDefault();
        if (!clearLinkPrompt()) onClose();
      }}
      onClose={() => onClose()}
    >
      <header className="html-render-dialog-header">
        <button
          ref={closeBtnRef}
          type="button"
          className="html-render-dialog-btn"
          aria-label={closeLabel}
          title="Close (Esc)"
          onClick={onClose}
        >
          <X size={18} aria-hidden="true" />
        </button>
        <span className="html-render-dialog-title">{safeTitle}</span>
        <div className="html-render-dialog-controls">
          <div className="html-render-dialog-group" role="group" aria-label="Zoom controls">
            <button
              type="button"
              className="html-render-dialog-btn"
              aria-label="Zoom out"
              title="Zoom out"
              disabled={zoom <= HTML_RENDER_ZOOM_MIN}
              onClick={() => setZoom((z) => stepHtmlRenderZoom(z, -1))}
            >
              <Minus size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="html-render-dialog-btn"
              aria-label="Reset zoom"
              title="Reset zoom to 100%"
              onClick={() => setZoom(1)}
            >
              <span data-zoom-label>{Math.round(zoom * 100)}%</span>
            </button>
            <button
              type="button"
              className="html-render-dialog-btn"
              aria-label="Zoom in"
              title="Zoom in"
              disabled={zoom >= HTML_RENDER_ZOOM_MAX}
              onClick={() => setZoom((z) => stepHtmlRenderZoom(z, 1))}
            >
              <Plus size={14} aria-hidden="true" />
            </button>
          </div>
          <button
            type="button"
            className="html-render-dialog-btn"
            aria-pressed={wide}
            aria-label={wide ? "Standard width" : "Wide width"}
            title={wide ? "Switch to 1144px column" : "Expand to full width"}
            onClick={() => setWide((v) => !v)}
          >
            {wide ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
            <span>Wide</span>
          </button>
          <button
            type="button"
            className="html-render-dialog-btn"
            aria-label="Download HTML"
            title="Download standalone HTML"
            onClick={handleDownloadHtml}
          >
            <Download size={14} aria-hidden="true" />
            <span>.html</span>
          </button>
          <button
            type="button"
            className="html-render-dialog-btn"
            aria-label="Save PNG"
            title="Save as PNG image"
            disabled={exportingPng}
            onClick={() => void handleSavePng()}
          >
            {exportingPng ? (
              <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
            ) : (
              <ImageDown size={14} aria-hidden="true" />
            )}
            <span>PNG</span>
          </button>
        </div>
      </header>

      <div className={clsx("html-render-dialog-update", updateClassName)} role="status">
        {hasUpdate && onReloadUpdate && (
          <>
            <span>Update available</span>
            <button
              type="button"
              className="underline font-medium text-accent"
              onClick={() => {
                clearLinkPrompt();
                onReloadUpdate();
              }}
            >
              Reload
            </button>
            <span className="text-muted">Reloading resets interactive state.</span>
          </>
        )}
      </div>

      {exportError && (
        <div role="alert" className="px-4 py-1.5 text-[12.5px] text-danger">
          {exportError}
        </div>
      )}

      <div ref={stageRef} className="html-render-dialog-stage">
        <div
          className="html-render-dialog-column"
          data-wide={wide ? "true" : "false"}
          style={{ maxWidth: wide ? "none" : `${HTML_RENDER_DIALOG_MAX_WIDTH}px` }}
        >
          <div
            className="html-render-dialog-zoom-shell"
            data-zoom={zoom}
            data-layout-width={layoutWidth}
            style={{ height: `${scaledHeight}px` }}
          >
            <iframe
              ref={iframeRef}
              srcDoc={srcDoc}
              title={safeTitle}
              sandbox={HTML_RENDER_SANDBOX}
              onLoad={() => {
                clearLinkPrompt();
                pushTheme(activeThemeRef.current);
              }}
              style={{
                width: `${layoutWidth}px`,
                height: `${contentHeight}px`,
                transform: zoom === 1 ? undefined : `scale(${zoom})`,
                transformOrigin: "top left",
              }}
            />
          </div>
        </div>
      </div>

      {linkPrompt}
      {footer}
    </dialog>
  );
}
