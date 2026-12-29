import { Fragment, useCallback, useContext, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import clsx from "clsx";
import { Download, RefreshCw, X, ZoomIn, ZoomOut } from "lucide-react";
import { workspaceAssetUrl } from "../lib/workspaceAssets";
import { workspaceFileKind, type LibraryResource } from "../lib/workspaceLinks";
import { workspaceClient } from "../lib/workspaceTransport";
import { BOT_PAGE_SANDBOX, PAGE_THEME_BRIDGE, postWorkspacePageTheme, themedWorkspacePage } from "../lib/workspacePage";
import { buildHtmlLinkBridgeScript, parseHtmlRenderMessage } from "../lib/htmlRenderProtocol";
import { parseCsv } from "../lib/vaultCsv";
import { useVisualViewport } from "../lib/useVisualViewport";
import { useApp } from "../store";
import { useT } from "../i18n";
import { ArtifactAction, type Artifact, type PageVersion } from "./ArtifactAction";
import { IconButton, Modal, useModalPanel } from "./ui";
import { ResourceComposer, WorkspaceFileContext, useCanSign, type ResourceViewerProps } from "./WorkspaceResource";
import { useHtmlRenderLinks } from "./HtmlRenderLinkPrompt";
import PdfDocument from "./PdfDocument";
import OfficeDocument from "./OfficeDocument";

const PAGE_LINK_BRIDGE_ID = "workspace-page";
const PAGE_SCRIPTS = buildHtmlLinkBridgeScript(PAGE_LINK_BRIDGE_ID) + PAGE_THEME_BRIDGE;

const isDark = () => document.documentElement.classList.contains("dark");

type ResourceState = { kind: "loading" } | { kind: "error"; url?: string } | { kind: "unavailable" } | ReadyState;
/** `dark` is the theme an HTML page was written with. It stays put while the page is open: a new srcdoc would reload it. */
type ReadyState = { kind: "ready"; url: string; content: string | null; bytes?: ArrayBuffer; dark?: boolean };

/** Diagnose the failing boundary without logging signed URLs or file contents. */
function reportResourceFailure(stage: string, resource: LibraryResource | null, fileKind: string, error: unknown) {
  const message = error instanceof Error ? error.message.replace(/\?[^\s]*/g, "?[redacted]") : "Unknown resource error";
  console.error("[workspace-resource]", { stage, resourceType: resource?._tag, fileKind, message });
}

const sameBytes = (a?: ArrayBuffer, b?: ArrayBuffer) => {
  if (!a || !b || a.byteLength !== b.byteLength) return a === b;
  const [x, y] = [new Uint8Array(a), new Uint8Array(b)];
  return x.every((byte, index) => byte === y[index]);
};

const PDF_ZOOM_PERCENT = { min: 50, max: 200, step: 25 };

type SheetProps = ResourceViewerProps & {
  /** An inline page's bytes, instead of reading `resource`. */
  page?: PageVersion;
  /** Opened beside the chat, at this width; null while the window has no room and the sheet covers it. */
  dock?: { width: number | null };
};

/** Beside the chat, the sheet sits outside the message its file was opened from: `workspace` brings that scope along. */
export default function ResourceSheet({ workspace, ...props }: SheetProps & Pick<Artifact, "workspace">) {
  return workspace ? <WorkspaceFileContext value={workspace}><Sheet {...props} /></WorkspaceFileContext> : <Sheet {...props} />;
}

function Sheet({ resource, title, fileKind, onClose, renderText, scopeThreadId, loadSnapshot, onAsk, page, dock }: SheetProps) {
  const t = useT();
  const sidebarWidth = useApp(s => s.focusMode ? 0 : s.sidebarCompact ? 72 : s.sidebarWidth);
  const workspaceContext = useContext(WorkspaceFileContext);
  const ownerThreadId = scopeThreadId ?? workspaceContext?.threadId ?? null;
  const canSign = useCanSign(resource?._tag === "attachment" ? ownerThreadId : resource?.threadId);
  /** Read after each await of a load: the machine may have stopped signing since it began. */
  const canSignRef = useRef(canSign);
  canSignRef.current = canSign;
  const viewport = useVisualViewport();
  const [state, setState] = useState<ResourceState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  /** A newer version of the page on screen. It waits for a click: the frame may hold input nobody else can see. */
  const [update, setUpdate] = useState<ReadyState | null>(null);
  const [zoomPercent, setZoomPercent] = useState(100);
  const [rowCount, setRowCount] = useState<{ count: number; truncated: boolean } | null>(null);
  const reportRows = useCallback((count: number, truncated: boolean) => setRowCount({ count, truncated }), []);
  const resolvedFileKind = fileKind ?? workspaceFileKind(resource?._tag === "workspace-file" ? resource.path : title);
  const resourceKey = JSON.stringify(resource);
  const loadKey = JSON.stringify([resourceKey, resolvedFileKind, attempt, ownerThreadId, Boolean(loadSnapshot)]);
  /** The load on screen, if it succeeded: the machine starting or ceasing to sign leaves an open file as it is. */
  const loaded = useRef<string | null>(null);
  // Docked, a live file follows the conversation's finished runs. A message's snapshot stays on its own bytes,
  // and a video or sound isn't restarted under the listener.
  const follows = dock && !page && !loadSnapshot && resource && resource._tag !== "attachment" && !["video", "audio"].includes(resolvedFileKind) ? resource.threadId : null;
  const finishedRun = useApp(s => (follows && s.threads[follows]?.latestRunCompletedAt) || null);
  const loadedRun = useRef(finishedRun);
  const shown = useRef<ResourceState>(state);
  shown.current = state;
  // An HTML page's frame is sandboxed without popups, so its links ask this sheet to open them in a new tab.
  // (The page scrolls itself to `#anchors`: its frame fills the sheet, unlike a card sized to its content.)
  const pageFrame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    if (resolvedFileKind !== "html") return;
    let dark = isDark();
    const observer = new window.MutationObserver(() => {
      if (dark === isDark()) return;
      dark = isDark();
      postWorkspacePageTheme(pageFrame.current, dark);
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, [resolvedFileKind]);
  // Inline: the sheet's focus trap keeps Tab inside its panel, so the prompt must live there too.
  // A prompt belongs to one page: another resource, a retry, or the page reloading itself drops it.
  const { openLink, clearPrompt: clearLinkPrompt, prompt: linkPrompt } = useHtmlRenderLinks(pageFrame, {
    inline: true,
    resetKey: `${resourceKey}\u0000${resolvedFileKind}\u0000${attempt}`,
  });
  useEffect(() => {
    if (resolvedFileKind !== "html") return;
    const onMessage = (event: MessageEvent<unknown>) => {
      const parsed = parseHtmlRenderMessage(event, pageFrame.current?.contentWindow, PAGE_LINK_BRIDGE_ID);
      if (parsed?.kind === "open-link") openLink(parsed);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [resolvedFileKind, openLink]);
  useEffect(() => {
    /** Whether this file is on screen already: a re-read stays quiet, and leaves it there if it fails. */
    const quiet = loaded.current === loadKey;
    if (page) {
      const next: ReadyState = { kind: "ready", url: page.url, content: page.html, dark: isDark() };
      if (!quiet) { loaded.current = loadKey; setState(next); setUpdate(null); }
      else if (shown.current.kind === "ready") setUpdate(shown.current.content === page.html ? null : next);
      return;
    }
    if (quiet && (loadedRun.current === finishedRun || !canSign)) return;
    if (!quiet) loaded.current = null;
    if (!resource) { setState({ kind: "error" }); return; }
    let live = true;
    const show = (ready: ReadyState) => {
      if (!live) return;
      loaded.current = loadKey;
      loadedRun.current = finishedRun;
      const before = shown.current;
      if (quiet && before.kind === "ready") {
        const same = before.content === ready.content && sameBytes(before.bytes, ready.bytes);
        if (resolvedFileKind === "html") { setUpdate(same ? null : ready); return; }
        if (same && resolvedFileKind !== "image") return;
      }
      setState(ready);
    };
    const controller = new AbortController();
    let stage = "sign";
    if (!quiet) {
      setState({ kind: "loading" });
      setUpdate(null);
      setRowCount(null);
      setZoomPercent(100);
    }
    (async () => {
      let url: string | null = null;
      // Opened from a chat message: show the bytes that message linked, not today's file.
      if (loadSnapshot) {
        stage = "snapshot";
        const result = await loadSnapshot();
        if (!live) return;
        if (result.kind === "ready") url = result.snapshot.url;
        else if (result.kind === "missing" || result.kind === "unavailable") {
          setState({ kind: "unavailable" });
          return;
        }
      }
      if (!url) {
        // Only pictures are kept on this device, and the picture viewer draws those: with no snapshot, wait for the machine.
        if (!canSignRef.current) { setState({ kind: "error" }); return; }
        stage = "sign";
        if (resource._tag !== "attachment") workspaceClient(resource.threadId);
        url = await workspaceAssetUrl(resource, ownerThreadId);
        if (!live) return;
        if (!canSignRef.current) { if (!quiet) setState({ kind: "error" }); return; }
        if (!url.startsWith("/t3/")) throw new Error("Invalid asset response");
      }
      // Media elements report HTTP/decode failures themselves and support
      // streaming/range requests. Do not prefetch or buffer the complete file.
      if (["image", "video", "audio"].includes(resolvedFileKind)) {
        show({ kind: "ready", url, content: null });
        return;
      }
      // An iframe load event also fires for HTTP error pages; verify documents.
      stage = "fetch";
      const response = await fetch(url, { signal: controller.signal, redirect: "error" });
      if (!response.ok) throw new Error(`Asset HTTP ${response.status}`);
      if (["pdf", "sheet", "doc"].includes(resolvedFileKind)) {
        const bytes = await response.arrayBuffer();
        show({ kind: "ready", url, content: null, bytes });
        return;
      }
      const content = (resolvedFileKind === "text" || resolvedFileKind === "html") ? await response.text() : null;
      if (content === null) await response.body?.cancel();
      show({ kind: "ready", url, content, dark: isDark() });
    })().catch((error: unknown) => {
      if (!live || quiet) return;
      reportResourceFailure(stage, resource, resolvedFileKind, error);
      setState({ kind: "error" });
    });
    return () => { live = false; controller.abort(); };
  // Resource identity is stable even when callers construct a fresh object on render.
  // A different message remounts the sheet (its key carries the item id), so only presence matters here.
  }, [loadKey, canSign, page, finishedRun]);
  const failed = (error: unknown) => { loaded.current = null; reportResourceFailure("render", resource, resolvedFileKind, error); setState((current) => ({ kind: "error", url: current.kind === "ready" ? current.url : undefined })); };
  const original = state.kind === "ready" ? state.url : state.kind === "error" ? state.url : undefined;
  const rowsLabel = rowCount && (rowCount.truncated ? "1,000+ rows" : `${rowCount.count.toLocaleString("en-US")} ${rowCount.count === 1 ? "row" : "rows"}`);
  const headerActions = <div className="workspace-file-actions">
    {resource && !dock && <ArtifactAction onOpen={onClose} artifact={{ resource, title, fileKind: resolvedFileKind, scopeThreadId: ownerThreadId, loadSnapshot, renderText, workspace: workspaceContext }} />}
    {resolvedFileKind === "pdf" && state.kind === "ready" && (
      <div role="group" aria-label="Zoom" className="workspace-zoom-pill">
        <IconButton className="size-7" aria-label="Zoom out" disabled={zoomPercent <= PDF_ZOOM_PERCENT.min} onClick={() => setZoomPercent((value) => Math.max(PDF_ZOOM_PERCENT.min, value - PDF_ZOOM_PERCENT.step))}><ZoomOut size={15} /></IconButton>
        <span aria-live="polite">{zoomPercent}%</span>
        <IconButton className="size-7" aria-label="Zoom in" disabled={zoomPercent >= PDF_ZOOM_PERCENT.max} onClick={() => setZoomPercent((value) => Math.min(PDF_ZOOM_PERCENT.max, value + PDF_ZOOM_PERCENT.step))}><ZoomIn size={15} /></IconButton>
      </div>
    )}
    {resolvedFileKind === "sheet" && rowsLabel && <span className="workspace-file-rows">{rowsLabel}</span>}
    {original && resolvedFileKind !== "html" && <a href={original} target="_blank" rel="noreferrer" aria-label="Download original file" title="Download original file" className="grid size-8 shrink-0 place-items-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg"><Download size={16} /></a>}
    {dock && !page && !loadSnapshot && resource?._tag !== "attachment" && <IconButton className="preview-button" aria-label={t("common.refresh")} title={t("common.refresh")} onClick={() => setAttempt((value) => value + 1)}><RefreshCw size={16} /></IconButton>}
  </div>;
  const body = <>
    {update && <button type="button" className="preview-update" onClick={() => { setState({ ...update, dark: isDark() }); setUpdate(null); }}>{t("chat.preview.showUpdate")}</button>}
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* Room under the floating composer, so the end of a file (and a sheet's row note) can scroll clear of it. */}
      <div className="scroll-thin min-h-0 flex-1 overflow-auto">
      {state.kind === "loading" && <p role="status" className="p-6 text-center text-[14px] text-muted">Loading file…</p>}
      {state.kind === "unavailable" && <div role="alert" className="p-6 text-center text-[14px] text-muted"><p>This file's saved snapshot is no longer available.</p></div>}
      {state.kind === "error" && <div role="alert" className="p-6 text-center text-[14px] text-muted"><p>{navigator.onLine === false ? "You're offline. Reload to open this file once you're back online." : "Couldn't open this file. It may be unavailable or access may have expired."}</p>{(canSign || loadSnapshot) && <button className="mt-3 rounded-full bg-active px-4 py-2 text-fg" onClick={() => setAttempt((value) => value + 1)}>Retry</button>}</div>}
      {state.kind === "ready" && <>
        {resolvedFileKind === "image" && <img src={state.url} alt={title} className="size-full object-contain" onError={failed} />}
        {resolvedFileKind === "audio" && <audio src={state.url} preload="metadata" controls aria-label={title} className="mx-auto my-6 max-w-full" onError={(event) => failed(new Error(`Media error ${event.currentTarget.error?.code ?? "unknown"}`))} />}
        {resolvedFileKind === "video" && <video src={state.url} preload="metadata" controls className="mx-auto max-h-full max-w-full" onError={(event) => failed(new Error(`Media error ${event.currentTarget.error?.code ?? "unknown"}`))} />}
        {resolvedFileKind === "pdf" && state.bytes && <PdfDocument data={state.bytes} title={title} zoomPercent={zoomPercent} onError={failed} />}
        {(resolvedFileKind === "sheet" || resolvedFileKind === "doc") && state.bytes && <OfficeDocument data={state.bytes} kind={resolvedFileKind} onError={failed} onRows={reportRows} />}
        {resolvedFileKind === "html" && <iframe ref={pageFrame} src={state.url} srcDoc={state.content !== null ? themedWorkspacePage(state.content, state.dark ?? false, PAGE_SCRIPTS) : undefined} title={title} sandbox={BOT_PAGE_SANDBOX} className="size-full border-0 bg-white" onLoad={() => { clearLinkPrompt(); postWorkspacePageTheme(pageFrame.current, isDark()); }} onError={failed} />}
        {resolvedFileKind === "text" && state.content !== null && <div className="chat-file-content md mx-auto max-w-[760px] px-6 py-6 text-[14.5px] leading-[1.6]">{renderText ? renderText(state.content) : /\.csv$/i.test(title) ? <CsvPreview text={state.content} /> : <pre className="whitespace-pre-wrap break-words">{state.content}</pre>}</div>}
        {resolvedFileKind === "file" && <p className="p-6 text-center text-[14px] text-muted">Preview isn't available for this file.</p>}
      </>}
      </div>
      {linkPrompt}
      {onAsk && <ResourceComposer title={title} draftKey={JSON.stringify([ownerThreadId, resource?._tag === "workspace-file" ? resource.path : resourceKey])} onAsk={onAsk} />}
    </div>
  </>;
  const sheet = {
    title, onClose, headerActions,
    backdropStyle: { left: sidebarWidth, ...(viewport ? { top: viewport.top, bottom: "auto", height: viewport.height } : {}) },
    className: clsx("workspace-resource-sheet workspace-page-sheet", (resolvedFileKind === "html" || /\.csv$/i.test(title)) && "workspace-document-sheet"),
  };
  if (dock) return <DockSheet {...sheet} width={dock.width}>{body}</DockSheet>;
  return <Modal {...sheet} backdropClassName="workspace-page-backdrop" title={<span className="workspace-file-chip" title={title}>{title}</span>}>{body}</Modal>;
}

/**
 * The panel beside the chat, or the same sheet over the window while there's no room for it (`width` null).
 * Both are the same elements in the same place, only dressed differently: a browser reloads an iframe that is
 * remounted or moved, and a page open here may hold input nobody else can see.
 */
function DockSheet({ width, title, onClose, headerActions, backdropStyle, className, children }: {
  width: number | null; title: string; onClose: () => void; headerActions: ReactNode; backdropStyle: CSSProperties; className: string; children: ReactNode;
}) {
  const t = useT();
  const outer = useRef<HTMLElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const docked = width !== null;
  // The docked panel takes focus as it opens, so the keyboard lands in it and Escape closes it. A resize leaves focus inside alone.
  useEffect(() => { if (docked && !outer.current?.contains(document.activeElement)) outer.current?.focus({ preventScroll: true }); }, [docked]);
  useModalPanel(panel, onClose, { active: !docked });
  return <aside ref={outer} tabIndex={docked ? -1 : undefined} role={docked ? undefined : "none"} aria-label={docked ? t("chat.preview.label") : undefined}
    className={docked ? "preview-dock" : "bot-modal-backdrop workspace-page-backdrop fixed inset-0 z-50 grid place-items-center"}
    style={docked ? { width } : backdropStyle}
    onKeyDown={(event) => { if (docked && event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); onClose(); } }}>
    <div ref={panel} {...(docked ? { className: "contents" } : {
      "data-bot-modal": "", role: "dialog", "aria-modal": true, "aria-labelledby": titleId, tabIndex: -1,
      className: clsx("flex min-w-0 flex-col overflow-y-auto bg-elevated", className),
    })}>
      {docked ? <header key="docked" className="preview-dock-header">
        <span className="preview-dock-title" title={title}>{title}</span>
        {headerActions}
        <IconButton className="preview-button" aria-label={t("chat.preview.close")} title={t("chat.preview.close")} onClick={onClose}><X size={18} /></IconButton>
      </header> : <div key="sheet" className="bot-modal-header flex min-h-12 shrink-0 items-center gap-2 border-b border-line pr-2 pl-4">
        <IconButton className="bot-modal-dismiss" onClick={onClose} aria-label="Close"><X size={16} /></IconButton>
        <div id={titleId} className="bot-modal-title min-w-0 flex-1 break-words text-[14px] font-semibold"><span className="workspace-file-chip" title={title}>{title}</span></div>
        {headerActions}
      </div>}
      <Fragment key="body">{children}</Fragment>
    </div>
  </aside>;
}

function CsvPreview({ text }: { text: string }) {
  const rows = parseCsv(text);
  const [header = [], ...body] = rows;
  return <div className="csv-preview"><table><thead><tr>{header.map((value, i) => <th key={i}>{value}</th>)}</tr></thead><tbody>{body.slice(0, 500).map((row, i) => <tr key={i}>{row.map((value, j) => <td key={j}>{value}</td>)}</tr>)}</tbody></table>{body.length > 500 && <p role="status">Preview shows the first 500 rows. Open the original for all rows.</p>}</div>;
}
