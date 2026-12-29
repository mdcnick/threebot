import { useEffect, useId, useRef, useState } from "react";
import { Download, Maximize } from "lucide-react";
import type { MermaidConfig } from "mermaid";
import { MermaidCard, type MermaidSource } from "./MermaidCard";
import type { HtmlRenderThemeTokens } from "../lib/htmlRenderProtocol";
import { useHtmlRenderTheme } from "../lib/useHtmlRenderTheme";
import { sanitizeMermaidSvg } from "../lib/mermaidSanitize";
import { buildMermaidConfig } from "../lib/mermaidTheme";
import { usePinchZoom } from "../lib/pinchZoom";
import { MermaidExportBar } from "./MermaidExportBar";
import { Modal } from "./ui";

type Theme = "light" | "dark";
type DiagramState = { source: string; themeKey: string } & ({ kind: "loading" } | { kind: "ready"; svg: string } | { kind: "error" });
let queue: Promise<unknown> = Promise.resolve();

// Mermaid has process-wide mutable configuration; serialize initialization and render.
export function renderMermaid(source: string, theme: Theme | HtmlRenderThemeTokens, id: string, signal?: AbortSignal): Promise<string> {
  const result = queue.then(async () => {
    signal?.throwIfAborted();
    if (!source.trim() || source.length > 20000) throw new Error("Diagram source is empty or too large.");
    const [{ default: mermaid }, { default: purifier }] = await Promise.all([import("mermaid"), import("dompurify")]);
    signal?.throwIfAborted();
    const config: MermaidConfig = typeof theme === "string"
      ? {
          startOnLoad: false, securityLevel: "strict", htmlLabels: false,
          flowchart: { htmlLabels: false }, class: { htmlLabels: false },
          suppressErrorRendering: true, maxTextSize: 20000, maxEdges: 300,
          theme: theme === "dark" ? "dark" : "neutral", themeVariables: { dropShadow: "none" }, look: "classic", layout: "dagre", logLevel: "fatal",
          fontFamily: "-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif",
          secure: ["secure", "securityLevel", "startOnLoad", "maxTextSize", "maxEdges", "suppressErrorRendering", "htmlLabels", "flowchart", "class", "themeCSS", "themeVariables", "theme", "fontFamily", "dompurifyConfig", "look", "layout"],
        }
      : buildMermaidConfig(theme);
    mermaid.initialize(config);
    await mermaid.parse(source);
    signal?.throwIfAborted();
    const staging = document.createElement("div");
    staging.inert = true;
    staging.style.cssText = "position:fixed;left:-100000px;top:0;opacity:0;pointer-events:none";
    document.body.append(staging);
    try {
      const { svg } = await mermaid.render(id, source, staging);
      signal?.throwIfAborted();
      return sanitizeMermaidSvg(svg, purifier);
    } finally { staging.remove(); }
  });
  queue = result.catch(() => {});
  return result;
}

export function MermaidDiagram({ streaming = false, ...card }: MermaidSource & { streaming?: boolean }) {
  const { source } = card;
  const reactId = useId();
  const id = `bot-mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const renderTheme = useHtmlRenderTheme();
  const renderThemeRef = useRef(renderTheme);
  renderThemeRef.current = renderTheme;
  const themeKey = `${renderTheme.themeId}:${renderTheme.colorScheme}:${renderTheme.accent}:${renderTheme.background}:${renderTheme.surface}:${renderTheme.foreground}`;
  const [rendered, setState] = useState<DiagramState>({ kind: "loading", source, themeKey });
  const state: DiagramState = rendered.source === source && rendered.themeKey === themeKey ? rendered : { kind: "loading", source, themeKey };
  const [previewOpen, setPreviewOpen] = useState(false);
  const [zoom, setZoom] = useState(1);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const stage = useRef<HTMLDivElement>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState(false);
  usePinchZoom(stage, {
    enabled: previewOpen && state.kind === "ready",
    minScale: 0.5,
    maxScale: 3,
    getScale: () => zoomRef.current,
    onScaleChange: (nextScale) => setZoom(nextScale),
  });
  const fit = () => {
    const element = stage.current, svg = element?.querySelector("svg");
    if (!element || !svg) return;
    const box = svg.viewBox.baseVal;
    if (!box.width || !box.height) return;
    setZoom(Math.min(1, (element.clientHeight - 32) * box.width / box.height / (element.clientWidth - 32)));
  };
  const download = async () => {
    if (state.kind !== "ready" || exporting) return;
    setExporting(true); setExportError(false);
    let sourceUrl: string | undefined;
    let downloadUrl: string | undefined;
    try {
      const parsed = new DOMParser().parseFromString(state.svg, "image/svg+xml");
      const svg = parsed.documentElement;
      const viewBox = svg.getAttribute("viewBox")?.split(/[ ,]+/).map(Number);
      if (!viewBox || viewBox.length !== 4 || !viewBox.every(Number.isFinite) || viewBox[2] <= 0 || viewBox[3] <= 0) throw new Error("Invalid diagram size");
      const scale = Math.min(2, 4096 / Math.max(viewBox[2], viewBox[3]));
      const width = Math.ceil(viewBox[2] * scale), height = Math.ceil(viewBox[3] * scale);
      svg.setAttribute("width", String(width)); svg.setAttribute("height", String(height));
      sourceUrl = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], {type:"image/svg+xml"}));
      const image = new Image(); image.src = sourceUrl; await image.decode();
      const canvas = document.createElement("canvas"); canvas.width = width; canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Canvas unavailable");
      context.drawImage(image, 0, 0, width, height);
      const png = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error("PNG unavailable")), "image/png"));
      downloadUrl = URL.createObjectURL(png);
      const link = document.createElement("a"); link.href = downloadUrl; link.download = "diagram.png"; link.click();
    } catch { setExportError(true); }
    finally {
      if (sourceUrl) URL.revokeObjectURL(sourceUrl);
      if (downloadUrl) { const url = downloadUrl; window.setTimeout(() => URL.revokeObjectURL(url), 1000); }
      setExporting(false);
    }
  };
  useEffect(() => { setPreviewOpen(false); setZoom(1); }, [source]);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: "loading", source, themeKey });
    if (streaming) return () => { controller.abort(); };
    const timer = window.setTimeout(() => {
      void renderMermaid(source, renderThemeRef.current, id, controller.signal).then((svg) => {
        if (!controller.signal.aborted) setState({ kind: "ready", svg, source, themeKey });
      }).catch(() => { if (!controller.signal.aborted) setState({ kind: "error", source, themeKey }); });
    }, 180);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [source, themeKey, id, attempt, streaming]);
  return <>
    <MermaidCard
      {...card}
      kind={state.kind}
      onRetry={() => setAttempt((value) => value + 1)}
      actions={state.kind === "ready" && <MermaidExportBar svg={state.svg} background={renderTheme.background} />}
    >
      {state.kind === "ready" && <button type="button" className="mermaid-canvas" aria-label="Open diagram preview" onClick={() => { setZoom(1); setPreviewOpen(true); }}><span role="img" aria-label="Rendered diagram" dangerouslySetInnerHTML={{ __html: state.svg }} /></button>}
    </MermaidCard>
    {previewOpen && state.kind === "ready" && <Modal title="Diagram" onClose={() => setPreviewOpen(false)} className="mermaid-preview">
      <div className="mermaid-preview-tools">
        <button type="button" aria-label="Zoom out" disabled={zoom <= .5} onClick={() => setZoom((value) => Math.max(.5, value - .25))}>−</button>
        <button type="button" aria-label="Reset zoom" onClick={() => setZoom(1)}><span aria-label="Zoom level">{Math.round(zoom * 100)}%</span></button>
        <button type="button" aria-label="Zoom in" disabled={zoom >= 3} onClick={() => setZoom((value) => Math.min(3, value + .25))}>+</button>
        <button type="button" aria-label="Fit to screen" title="Fit to screen" onClick={fit}><Maximize size={18} /></button>
        <button type="button" aria-label="Download diagram as PNG" title="Download diagram as PNG" disabled={exporting} onClick={() => void download()}><Download size={18} /></button>
        <MermaidExportBar svg={state.svg} background={renderTheme.background} />
      </div>
      {exportError && <p role="alert" className="mermaid-copy-error">Couldn't export diagram</p>}
      <div ref={stage} className="mermaid-preview-stage" tabIndex={0} aria-label="Diagram preview">
        <div className="mermaid-preview-drawing" style={{ width: `${zoom * 100}%` }} role="img" aria-label="Rendered diagram" dangerouslySetInnerHTML={{ __html: state.svg }} />
      </div>
    </Modal>}
  </>;
}
