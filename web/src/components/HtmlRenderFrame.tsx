import { useEffect, useId, useMemo, useRef, useState, type Ref } from "react";
import clsx from "clsx";
import { Maximize2 } from "lucide-react";
import {
  buildHtmlRenderSrcDoc,
  buildThemeMessage,
  clampHtmlRenderHeight,
  heightCacheKey,
  HTML_RENDER_DEFAULT_HEIGHT,
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_SANDBOX,
  measuredContentHeights,
  parseHtmlRenderMessage,
  scrollHtmlRenderFrameTo,
  resolveInitialRenderHeight,
  type HtmlRenderThemeTokens,
  type LruHeightCache,
  type WidthHeightBreakpoint,
} from "../lib/htmlRenderProtocol";
import { useHtmlRenderTheme } from "../lib/useHtmlRenderTheme";
import { useHtmlRenderLinks } from "./HtmlRenderLinkPrompt";
import { globalShortcutsActive, useGlobalShortcutsActive } from "../lib/shortcuts";
import "./HtmlRender.css";

export type HtmlRenderEntry = {
  id?: string;
  attachmentId: string;
  artifactPath?: string;
  title: string;
  heights?: ReadonlyArray<WidthHeightBreakpoint>;
  height?: number;
};

export type HtmlRenderFrameProps = {
  /** Raw HTML document or fragment to render inside the sandboxed frame. */
  html: string;
  /** Accessible title for the iframe and expand control. */
  title: string;
  /** Stable identifier for the LRU height cache (typically `entry.attachmentId`). */
  cacheKey: string;
  /** T3 width-breakpoint heights, e.g. `[[320, 720], [720, 520], [1144, 440]]`. */
  heights?: ReadonlyArray<WidthHeightBreakpoint>;
  /** Fallback height when no cached measurement or width breakpoint is available. */
  fallbackHeight?: number;
  /** Maximum auto-fit height in CSS pixels (defaults to `HTML_RENDER_MAX_FIT_HEIGHT = 20_000`). */
  maxHeight?: number;
  /** Optional custom LRU height cache (defaults to shared `measuredContentHeights`). */
  heightCache?: LruHeightCache;
  /** Optional explicit theme override (defaults to live Threebot `useHtmlRenderTheme()`). */
  theme?: HtmlRenderThemeTokens;
  /** Optional opaque background mode instead of transparent canvas. */
  opaqueBackground?: boolean;
  /** Optional callback invoked when the user clicks the corner expand button. */
  onExpand?: () => void;
  /** Optional callback invoked when the iframe forwards `Cmd/Ctrl+K`. */
  onCommandPalette?: () => void;
  /** Optional callback invoked whenever the iframe reports a measured content height. */
  onHeightChange?: (height: number) => void;
  /** Optional inline status chip text (e.g. "Updated"). */
  statusText?: string;
  /** Optional custom aria-label for the expand button (defaults to `Open visual, <title>`). */
  expandLabel?: string;
  /** Optional extra CSS class on the expand button (e.g. `"page-card-expand"`). */
  expandClassName?: string;
  /** Optional ref attached to the expand button for focus restoration. */
  expandRef?: Ref<HTMLButtonElement>;
  /** Optional extra CSS class on the iframe viewport wrapper. */
  viewportClassName?: string;
  /** Optional extra CSS class on the status chip. */
  statusClassName?: string;
  /** Optional extra CSS class on the outer card. */
  className?: string;
};

/**
 * Live interactive inline `html_render` iframe card.
 *
 * - Directly interactive inline (no dead overlay blocking tooltips, tabs, filters, sliders, or sortable tables).
 * - Resolves width-breakpoint heights via `ResizeObserver` and persists measured heights in an LRU cache
 *   (auto-fit up to `20,000px`) to prevent double scrollbars and layout jumps on remount.
 * - Pushes live Threebot theme updates via `postMessage` without rebuilding `srcDoc` or wiping state.
 * - Enforces strict `sandbox="allow-scripts"` and inline CSP; external links open in a new tab through the host
 *   (`useHtmlRenderLinks`), and in-page anchors scroll the page to their target.
 */
export function HtmlRenderFrame({
  html,
  title,
  cacheKey,
  heights,
  fallbackHeight = HTML_RENDER_DEFAULT_HEIGHT,
  maxHeight = HTML_RENDER_MAX_FIT_HEIGHT,
  heightCache = measuredContentHeights,
  theme: themeOverride,
  opaqueBackground = false,
  onExpand,
  onCommandPalette,
  onHeightChange,
  statusText,
  expandLabel,
  expandClassName,
  expandRef,
  viewportClassName,
  statusClassName,
  className,
}: HtmlRenderFrameProps) {
  const reactId = useId();
  const instanceId = `hrf-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const liveTheme = useHtmlRenderTheme();
  const activeTheme = themeOverride ?? liveTheme;
  const activeThemeRef = useRef(activeTheme);
  activeThemeRef.current = activeTheme;
  const shortcutsActive = useGlobalShortcutsActive();
  const shortcutsActiveRef = useRef(shortcutsActive);
  shortcutsActiveRef.current = shortcutsActive;

  const viewportRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const widthRef = useRef<number>(0);

  const onCommandPaletteRef = useRef(onCommandPalette);
  onCommandPaletteRef.current = onCommandPalette;
  const onHeightChangeRef = useRef(onHeightChange);
  onHeightChangeRef.current = onHeightChange;

  const [containerWidth, setContainerWidth] = useState<number>(0);
  const [height, setHeight] = useState<number>(() =>
    resolveInitialRenderHeight({
      cacheKey,
      containerWidth: 0,
      heights,
      fallbackHeight,
      maxHeight,
      cache: heightCache,
    }),
  );

  // Build `srcDoc` ONLY when the document HTML or instance identity changes — never on theme changes!
  // Theme updates are pushed live via `postMessage` so interactive chart/filter state is preserved.
  const srcDoc = useMemo(
    () =>
      buildHtmlRenderSrcDoc(html, activeThemeRef.current, {
        instanceId,
        opaqueBackground,
        forwardCommandPaletteShortcut: shortcutsActiveRef.current,
      }),
    [html, instanceId, opaqueBackground],
  );

  // A link prompt belongs to one document: a new `html` (so `srcDoc`) or `cacheKey`, or a reload, drops it.
  const linkResetKey = useMemo(() => ({ srcDoc, cacheKey }), [srcDoc, cacheKey]);
  const { openLink, clearPrompt: clearLinkPrompt, prompt: linkPrompt } = useHtmlRenderLinks(iframeRef, {
    resetKey: linkResetKey,
  });
  const openLinkRef = useRef(openLink);
  openLinkRef.current = openLink;

  const pushTheme = (tokens: HtmlRenderThemeTokens, forwardCommandPaletteShortcut = shortcutsActiveRef.current) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage(buildThemeMessage(tokens, { forwardCommandPaletteShortcut }), "*");
    } catch {
      // Sandboxed frame may not yet be attached.
    }
  };

  // Push live theme and shortcut-forwarding changes via `postMessage` without reloading `srcDoc`.
  const didMountThemeRef = useRef(false);
  useEffect(() => {
    if (!didMountThemeRef.current) {
      didMountThemeRef.current = true;
      return;
    }
    pushTheme(activeTheme, shortcutsActive);
  }, [activeTheme, shortcutsActive]);

  // Re-resolve cached / breakpoint height when `cacheKey`, `heights`, or observed container width changes.
  useEffect(() => {
    widthRef.current = containerWidth;
    const resolved = resolveInitialRenderHeight({
      cacheKey,
      containerWidth,
      heights,
      fallbackHeight,
      maxHeight,
      cache: heightCache,
    });
    setHeight(resolved);
  }, [cacheKey, containerWidth, heights, fallbackHeight, maxHeight, heightCache]);

  // Track viewport width with `ResizeObserver` for breakpoint height selection & width-bucketed caching.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const updateWidth = () => {
      const nextWidth = Math.round(el.clientWidth || el.getBoundingClientRect().width || 0);
      if (nextWidth > 0 && nextWidth !== widthRef.current) {
        widthRef.current = nextWidth;
        setContainerWidth(nextWidth);
      }
    };
    updateWidth();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Listen for validated resize, ready, shortcut, and open-link messages from this iframe's contentWindow only.
  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>) => {
      const parsed = parseHtmlRenderMessage(event, iframeRef.current?.contentWindow, instanceId);
      if (!parsed) return;
      if (parsed.kind === "open-link") {
        openLinkRef.current(parsed);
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
        const clamped = clampHtmlRenderHeight(parsed.height, maxHeight);
        heightCache.set(heightCacheKey(cacheKey, widthRef.current), clamped, maxHeight);
        setHeight(clamped);
        onHeightChangeRef.current?.(clamped);
        return;
      }
      if (parsed.kind === "shortcut" && parsed.key === "k" && (parsed.metaKey || parsed.ctrlKey)) {
        if (!globalShortcutsActive()) return;
        if (onCommandPaletteRef.current) {
          onCommandPaletteRef.current();
        } else {
          window.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "k",
              metaKey: parsed.metaKey,
              ctrlKey: parsed.ctrlKey,
              shiftKey: parsed.shiftKey,
              altKey: parsed.altKey,
              bubbles: true,
              cancelable: true,
            }),
          );
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [cacheKey, heightCache, instanceId, maxHeight]);

  const safeTitle = title.trim() || "Untitled visual";

  return (
    <div
      className={clsx("html-render-frame-card fade-up", className)}
      data-html-render-frame
      data-cache-key={cacheKey}
    >
      <div ref={viewportRef} className={clsx("html-render-frame-viewport", viewportClassName)}>
        <iframe
          ref={iframeRef}
          srcDoc={srcDoc}
          title={safeTitle}
          sandbox={HTML_RENDER_SANDBOX}
          onLoad={() => {
            clearLinkPrompt();
            pushTheme(activeThemeRef.current);
          }}
          style={{ height }}
        />
      </div>
      {onExpand && (
        <button
          ref={expandRef}
          type="button"
          className={clsx("html-render-frame-expand", expandClassName)}
          onClick={onExpand}
          aria-label={expandLabel ?? `Open visual, ${safeTitle}`}
          title="Open expanded view"
        >
          <Maximize2 size={15} aria-hidden="true" />
        </button>
      )}
      {linkPrompt}
      {statusText !== undefined && (
        <span role="status" className={clsx("html-render-frame-status", statusClassName)}>
          {statusText || null}
        </span>
      )}
    </div>
  );
}
