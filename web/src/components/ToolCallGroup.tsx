import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronRight,
  Code2,
  Copy,
  FilePenLine,
  FileText,
  Image as ImageIcon,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import {
  formatRawToolItem,
  formatToolGroupSummary,
  orderToolCallsErrorsFirst,
  parseDiffLines,
  safeImageSrc,
  SHELL_OUTPUT_TAIL_LINES,
  tailShellOutput,
  type ToolCallCategory,
  type ToolCallImage,
  type ToolCallSummary,
} from "../lib/toolCalls";
import { assetKey, assetSource } from "../lib/assetCopies";
import type { ReadImage } from "../lib/readImages";
import { copyText } from "../lib/t3";
import { keptAssets } from "../lib/threadCache";
import { workspaceAssetUrl } from "../lib/workspaceAssets";
import { hostMediaPath, workspaceFilePath, type LibraryResource } from "../lib/workspaceLinks";
import { workspaceEnvironment } from "../lib/workspaceTransport";
import { assetUrl, machineSigns, useApp } from "../store";
import { useT } from "../i18n";
import { useSeen } from "./FileCard";
import { MessageImages, useOpenImage, type ViewerImage } from "./ImageViewer";
import { useCanSign } from "./WorkspaceResource";
import "./ToolCallGroup.css";

// The chat builds its tool rows with this parser; both load together, once tool activity or a read picture shows.
export { toToolCallSummary } from "../lib/toolCalls";

const DIFF_PREVIEW_LIMIT = 80;

export type ToolCallGroupEntry = {
  kind: "tool-group";
  id: string;
  at?: string;
  runId: string | null;
  calls: ToolCallSummary[];
};

type ResolvableImage = Exclude<ToolCallImage, { kind: "url" }>;

/**
 * Gives a tool image its source. `allowed` is asked again after each wait (see `assetSource`). `threadId`: whose
 * machine signs the images, so an open row asks again once it can; none means this machine.
 */
export type ToolImageResolver = ((image: ResolvableImage, allowed?: () => boolean) => Promise<string>) & { threadId?: string };

function CategoryIcon({ category, failed }: { category: ToolCallCategory; failed: boolean }) {
  if (failed) return <AlertCircle size={14} aria-hidden="true" />;
  switch (category) {
    case "read":
      return <FileText size={13} aria-hidden="true" />;
    case "edit":
      return <FilePenLine size={13} aria-hidden="true" />;
    case "command":
      return <Terminal size={13} aria-hidden="true" />;
    case "search":
      return <Search size={13} aria-hidden="true" />;
    case "tool":
      return <Wrench size={13} aria-hidden="true" />;
  }
}

function CommandBlock({
  command,
  exitCode,
  heading = "Command",
}: {
  command: string;
  exitCode?: number | null;
  heading?: string;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const handleCopy = async () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    try {
      await copyText(command);
      setCopyState("copied");
      timerRef.current = window.setTimeout(() => setCopyState("idle"), 1800);
    } catch {
      setCopyState("failed");
      timerRef.current = window.setTimeout(() => setCopyState("idle"), 3000);
    }
  };

  const hasExit = typeof exitCode === "number" && Number.isFinite(exitCode);
  const noun = heading.toLowerCase();
  const copyLabel = copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy";
  const copyAria = copyState === "copied" ? `Copied ${noun}` : copyState === "failed" ? `Could not copy ${noun}` : `Copy ${noun}`;

  return (
    <div className="tool-command-wrap" data-command-kind={noun}>
      <div className="tool-command-head">
        <span className="tool-section-label">{heading}</span>
        <div className="tool-command-actions">
          {hasExit && (
            <span
              className={`tool-exit-badge ${exitCode === 0 ? "tool-exit-ok" : "tool-exit-fail"}`}
              data-exit-code={exitCode}
            >
              exit {exitCode}
            </span>
          )}
          <button
            type="button"
            className="tool-copy-btn"
            data-copy-state={copyState}
            aria-label={copyAria}
            onClick={handleCopy}
          >
            {copyState === "copied" ? (
              <Check size={12} aria-hidden="true" />
            ) : copyState === "failed" ? (
              <AlertCircle size={12} aria-hidden="true" />
            ) : (
              <Copy size={12} aria-hidden="true" />
            )}
            <span>{copyLabel}</span>
          </button>
          <span className="sr-only" role="status" aria-live="polite">
            {copyState === "copied" ? `${heading} copied to clipboard.` : copyState === "failed" ? `Could not copy ${noun} to clipboard.` : ""}
          </span>
        </div>
      </div>
      <pre className="tool-command-block scroll-thin" dir="ltr" aria-label={`Full ${noun}`}>
        <code>{command}</code>
      </pre>
    </div>
  );
}

function ToolMetadata({ call }: { call: ToolCallSummary }) {
  const rows = useMemo(() => {
    const list: { label: string; value: string; mono: boolean }[] = [];
    if (call.filePath) {
      list.push({ label: "Path", value: call.filePath, mono: true });
    }
    if (call.target) {
      const label = /^https?:\/\//i.test(call.target)
        ? "URL"
        : call.category === "search"
          ? "Query"
          : "Target";
      const mono = /^https?:\/\//i.test(call.target) || call.target.includes("/");
      list.push({ label, value: call.target, mono });
    }
    const hasSpecificDetail = Boolean(
      call.command ||
      call.filePath ||
      call.target ||
      call.diff ||
      call.output?.trim() ||
      call.images?.length ||
      call.input?.length,
    );
    if (call.category === "tool" || !hasSpecificDetail) {
      list.push({ label: "Tool", value: call.name, mono: true });
    }
    if (call.input?.length) {
      for (const field of call.input) {
        list.push({ label: field.name, value: field.value, mono: true });
      }
    }
    return list;
  }, [call]);

  if (!rows.length) return null;
  return (
    <dl className="tool-meta-list" aria-label="Tool inputs">
      {rows.map((row, index) => (
        <div key={`${row.label}-${index}`} className="tool-meta-item">
          <dt className="tool-meta-key">{row.label}</dt>
          <dd className={`tool-meta-value scroll-thin${row.mono ? " is-mono" : ""}`}>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

type FileImage = Extract<ToolCallImage, { path: string }>;
const imageFilePath = (kind: FileImage["kind"], path: string) => (kind === "host" ? hostMediaPath(path) : workspaceFilePath(path));

function isRenderableImage(image: ToolCallImage): boolean {
  if (image.kind === "url") return safeImageSrc(image.src) !== null;
  if (image.kind === "tool-output") return Boolean(image.itemId);
  return imageFilePath(image.kind, image.path) !== null;
}

function DirectImageThumb({ src, alt }: { src: string; alt: string }) {
  const safeSrc = safeImageSrc(src);
  const viewerImage: ViewerImage | null = useMemo(
    () => (safeSrc ? { key: `tool-url:${safeSrc.length}:${safeSrc.slice(0, 64)}`, alt, src: safeSrc, name: alt } : null),
    [safeSrc, alt],
  );
  const { ref, open, viewer } = useOpenImage(viewerImage);
  if (!safeSrc) return null;
  return (
    <>
      <button
        type="button"
        ref={ref}
        className="tool-image-thumb"
        aria-label={`View image: ${alt}`}
        title={alt}
        onClick={open}
      >
        <img src={safeSrc} alt={alt} className="tool-image-thumb-img" loading="lazy" draggable={false} />
      </button>
      {viewer}
    </>
  );
}

const RASTER_IMAGE_MIME_RE = /^image\/(?:a?png|jpeg|gif|webp|avif)$/;
const MAX_RESOLVED_IMAGE_BYTES = 16 * 1024 * 1024;
const CANONICAL_ASSET_URL_RE =
  /^(?:\/api\/file-snapshots\/[a-f0-9]{64}\/[^/?#\\]+|\/api\/workspace-file(?:\/[^?#\\]+)?|\/api\/bots\/[^/?#\\]+\/file(?:\/[^?#\\]+)?|\/t3(?:\/environments\/[^/?#\\]+)?\/(?:api\/assets|assets|attachments)\/[^?#\\]+)(?:\?[^#\\]*)?$/i;

/**
 * Accepts only canonical local workspace/attachment/snapshot asset endpoints — never broad `/api/`
 * or `/t3/` prefixes, traversal segments, protocol-relative URLs, or external origins.
 */
export function isCanonicalAssetUrl(url: string): boolean {
  if (!url || /[\x00-\x1f\x7f\\]/.test(url)) return false;
  const pathname = url.split("?", 1)[0];
  if (/(?:^|\/)\.\.(?:\/|$)/.test(pathname) || /%2e/i.test(pathname)) return false;
  return CANONICAL_ASSET_URL_RE.test(url);
}

/** The T3 resource of a file a tool named: a workspace file, or one elsewhere on the thread's own machine. */
const fileResource = ({ kind, path }: { kind: "workspace" | "host"; path: string }, threadId: string) =>
  ({ _tag: kind === "host" ? "media-file" : "workspace-file", threadId, path }) as const satisfies LibraryResource;

const imageResource = (image: ResolvableImage, threadId: string) =>
  image.kind === "tool-output" ? { _tag: "tool-output-image", threadId, itemId: image.itemId, index: image.index } as const : fileResource(image, threadId);

/** Signs a conversation's tool images on its own machine, or draws the copy this device kept. */
export const toolImageResolver = (threadId: string): ToolImageResolver => Object.assign(async (image: ResolvableImage, allowed?: () => boolean) => {
  const resource = imageResource(image, threadId);
  return assetSource(
    async () => {
      const signed = await (resource._tag === "tool-output-image" ? assetUrl(resource) : workspaceAssetUrl(resource));
      if (!isCanonicalAssetUrl(signed)) throw new Error("Non-canonical asset URL rejected");
      return signed;
    },
    assetKey(resource, threadId),
    { owner: `view:${threadId}`, allowed },
  );
}, { threadId });

/**
 * Resolves a thumbnail source without letting the browser follow HTTP redirects:
 * - Raster `data:image/(png|jpeg|jpg|gif|webp|avif);base64,...` URIs render directly.
 * - Trusted same-origin `blob:` URLs from `assetCopies` offline cache render directly without revoking shared handles.
 * - Canonical local asset URLs are fetched with `redirect: "error"`, checked for raster MIME type,
 *   and converted to a same-origin `blob:` object URL that the caller revokes on unmount. Not when
 *   its machine stopped signing meanwhile (`allowed`).
 */
async function loadSafeResolvedImage(
  source: string,
  signal: AbortSignal,
  allowed: () => boolean,
): Promise<{ url: string; revoke: boolean }> {
  const safeData = safeImageSrc(source);
  if (safeData) return { url: safeData, revoke: false };
  if (source.startsWith("blob:")) return { url: source, revoke: false };
  if (!isCanonicalAssetUrl(source)) throw new Error("Non-canonical asset URL rejected");
  if (!allowed()) throw new Error("This machine can't sign files now");

  const response = await fetch(source, {
    credentials: "same-origin",
    redirect: "error",
    signal,
  });
  if (!response.ok || response.redirected) throw new Error("Asset request failed or redirected");

  const headerType = (response.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
  if (headerType && !RASTER_IMAGE_MIME_RE.test(headerType)) throw new Error("Non-raster content type");

  const blob = await response.blob();
  const mime = (blob.type || headerType).split(";", 1)[0].trim().toLowerCase();
  if (!RASTER_IMAGE_MIME_RE.test(mime) || blob.size === 0 || blob.size > MAX_RESOLVED_IMAGE_BYTES) {
    throw new Error("Invalid raster image payload");
  }
  const safeBlob = blob.type === mime ? blob : new Blob([blob], { type: mime });
  return { url: URL.createObjectURL(safeBlob), revoke: true };
}

/**
 * Loads the picture `key` names. Once drawn it stays, whether or not its machine goes on signing; one that
 * isn't drawn is tried again when that changes.
 */
function useSafeResolvedImage(
  image: ResolvableImage | null,
  key: string,
  resolveImage: ToolImageResolver | undefined,
): { url: string | null; failed: boolean; markFailed: () => void } {
  const threadId = resolveImage?.threadId ?? null;
  const signs = useCanSign(threadId);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const enabled = Boolean(image && resolveImage);
  /** The picture on screen, with the object URL to revoke when it goes. */
  const shown = useRef<{ key: string; resolveImage: unknown; ownedUrl: string | null } | null>(null);
  const drop = useCallback(() => {
    if (shown.current?.ownedUrl) URL.revokeObjectURL(shown.current.ownedUrl);
    shown.current = null;
  }, []);

  useEffect(() => {
    if (shown.current?.key === key && shown.current.resolveImage === resolveImage) return;
    drop();
    setUrl(null);
    setFailed(false);
    if (!image || !resolveImage) return;
    let live = true;
    const controller = new AbortController();
    const allowed = () => live && machineSigns(workspaceEnvironment(threadId));

    resolveImage(image, allowed)
      .then((source) => loadSafeResolvedImage(source, controller.signal, allowed))
      .then(({ url: resolvedUrl, revoke }) => {
        if (!live) {
          if (revoke) URL.revokeObjectURL(resolvedUrl);
          return;
        }
        shown.current = { key, resolveImage, ownedUrl: revoke ? resolvedUrl : null };
        setUrl(resolvedUrl);
      })
      .catch(() => {
        if (live) setFailed(true);
      });

    return () => {
      live = false;
      controller.abort();
    };
    // `key` stands for `image`, which may be a new object on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key, resolveImage, signs]);
  useEffect(() => drop, [drop]);

  return { url, failed, markFailed: () => { drop(); setFailed(true); } };
}

/** An image file: in the workspace, or (`host`) elsewhere on the Bot's machine, which no file sheet opens. */
function FileImageThumb({
  kind,
  path,
  alt,
  onOpenFile,
  resolveImage,
}: FileImage & {
  onOpenFile?: (path: string) => void;
  resolveImage?: ToolImageResolver;
}) {
  const safePath = imageFilePath(kind, path);
  const { url, failed, markFailed } = useSafeResolvedImage(
    safePath ? { kind, path: safePath, alt } : null,
    `${kind}:${safePath}`,
    resolveImage,
  );

  const viewerImage: ViewerImage | null = useMemo(
    () =>
      url && safePath
        ? { key: `tool-${kind}:${safePath}`, alt, name: safePath.split(/[\\/]/).at(-1) ?? alt, src: url }
        : null,
    [kind, safePath, alt, url],
  );
  const { ref, open, viewer } = useOpenImage(viewerImage);

  if (!safePath) return null;
  if (!url || failed) {
    return onOpenFile && kind === "workspace" ? (
      <button
        type="button"
        className="tool-image-chip"
        onClick={() => onOpenFile(safePath)}
        title={safePath}
      >
        <ImageIcon size={13} aria-hidden="true" />
        <span>{safePath}</span>
      </button>
    ) : (
      <span className="tool-image-chip" title={safePath}>
        <ImageIcon size={13} aria-hidden="true" />
        <span>{safePath}</span>
      </span>
    );
  }
  return (
    <>
      <button
        type="button"
        ref={ref}
        className="tool-image-thumb"
        aria-label={`View image: ${alt}`}
        title={safePath}
        onClick={open}
      >
        <img src={url} alt={alt} className="tool-image-thumb-img" loading="lazy" draggable={false} onError={markFailed} />
      </button>
      {viewer}
    </>
  );
}

function ToolOutputImageThumb({
  itemId,
  index,
  alt,
  resolveImage,
}: {
  itemId: string;
  index: number;
  alt: string;
  resolveImage?: ToolImageResolver;
}) {
  const { url, failed, markFailed } = useSafeResolvedImage(
    { kind: "tool-output", itemId, index, alt },
    `tool-output:${index}:${itemId}`,
    resolveImage,
  );

  const viewerImage: ViewerImage | null = useMemo(
    () => (url ? { key: `tool-output:${itemId}:${index}`, alt, src: url, name: alt } : null),
    [url, itemId, index, alt],
  );
  const { ref, open, viewer } = useOpenImage(viewerImage);

  if (!url || failed) {
    return (
      <span className="tool-image-chip" title={alt}>
        <ImageIcon size={13} aria-hidden="true" />
        <span>{alt}</span>
      </span>
    );
  }
  return (
    <>
      <button
        type="button"
        ref={ref}
        className="tool-image-thumb"
        aria-label={`View image: ${alt}`}
        title={alt}
        onClick={open}
      >
        <img src={url} alt={alt} className="tool-image-thumb-img" loading="lazy" draggable={false} onError={markFailed} />
      </button>
      {viewer}
    </>
  );
}

function ToolImageGallery({
  images,
  onOpenFile,
  resolveImage,
}: {
  images: readonly ToolCallImage[];
  onOpenFile?: (path: string) => void;
  resolveImage?: ToolImageResolver;
}) {
  const valid = useMemo(() => images.filter(isRenderableImage), [images]);
  if (!valid.length) return null;
  return (
    <div className="tool-images" aria-label="Tool images">
      {valid.map((image, index) => {
        if (image.kind === "url") return <DirectImageThumb key={`url-${index}`} src={image.src} alt={image.alt} />;
        if (image.kind !== "tool-output") {
          return (
            <FileImageThumb
              key={`${image.kind}-${image.path}`}
              kind={image.kind}
              path={image.path}
              alt={image.alt}
              onOpenFile={onOpenFile}
              resolveImage={resolveImage}
            />
          );
        }
        return (
          <ToolOutputImageThumb
            key={`out-${image.itemId}-${image.index}`}
            itemId={image.itemId}
            index={image.index}
            alt={image.alt}
            resolveImage={resolveImage}
          />
        );
      })}
    </div>
  );
}

function DiffPreview({ diff }: { diff: string }) {
  const [showFull, setShowFull] = useState(false);
  const lines = useMemo(() => parseDiffLines(diff), [diff]);
  if (!lines.length) return null;
  const truncated = lines.length > DIFF_PREVIEW_LIMIT;
  const visible = truncated && !showFull ? lines.slice(0, DIFF_PREVIEW_LIMIT) : lines;
  return (
    <div className="tool-diff-wrap">
      <pre className="tool-diff scroll-thin" dir="ltr" aria-label="Diff preview">
        <code>
          {visible.map((line, index) => (
            <span
              key={index}
              className={`tool-diff-line tool-diff-${line.kind}`}
              data-diff-kind={line.kind}
            >
              {line.text}
            </span>
          ))}
        </code>
      </pre>
      {truncated && (
        <button
          type="button"
          className="tool-output-toggle"
          aria-expanded={showFull}
          onClick={() => setShowFull((open) => !open)}
        >
          {showFull ? `Show first ${DIFF_PREVIEW_LIMIT} lines` : `Show full diff (${lines.length} lines)`}
        </button>
      )}
    </div>
  );
}

function ShellOutputPreview({ output }: { output: string }) {
  const [showFull, setShowFull] = useState(false);
  const tailId = useId();
  const sliced = useMemo(() => tailShellOutput(output, SHELL_OUTPUT_TAIL_LINES), [output]);
  if (!sliced.totalLines) return null;
  const t = useT();
  const showingTail = sliced.truncated && !showFull;
  return (
    <div className="tool-shell-wrap">
      <div id={`${tailId}-label`} className="tool-section-label">
        {showingTail ? t("chat.tools.outputTail", { shown: SHELL_OUTPUT_TAIL_LINES, count: sliced.totalLines }) : t("chat.tools.outputLines", { count: sliced.totalLines })}
      </div>
      <pre
        id={tailId}
        role="region"
        tabIndex={0}
        className="tool-shell-output scroll-thin"
        dir="ltr"
        aria-labelledby={`${tailId}-label`}
        data-output-truncated={showingTail}
      >
        <code>{showingTail ? sliced.tail : sliced.full}</code>
      </pre>
      {sliced.truncated && (
        <button
          type="button"
          className="tool-output-toggle"
          aria-expanded={showFull}
          aria-controls={tailId}
          onClick={() => setShowFull((open) => !open)}
        >
          {showFull
            ? `Show last ${SHELL_OUTPUT_TAIL_LINES} lines`
            : `Show full output (${sliced.totalLines} lines)`}
        </button>
      )}
    </div>
  );
}

function RawLogSection({ call }: { call: ToolCallSummary }) {
  const [showRaw, setShowRaw] = useState(false);
  const rawId = useId();
  const rawText = useMemo(() => (showRaw ? call.raw ?? formatRawToolItem(call) : null), [showRaw, call]);

  return (
    <div className="tool-raw-wrap">
      <button
        type="button"
        className="tool-raw-toggle"
        aria-expanded={showRaw}
        aria-controls={rawId}
        onClick={() => setShowRaw((open) => !open)}
      >
        <Code2 size={12} aria-hidden="true" />
        <span>{showRaw ? "Hide raw" : "Raw log"}</span>
      </button>
      {showRaw && rawText !== null && (
        <pre id={rawId} className="tool-raw-log scroll-thin" dir="ltr" aria-label="Raw tool log">
          <code>{rawText}</code>
        </pre>
      )}
    </div>
  );
}

function ToolCallRow({
  call,
  defaultDetailOpen,
  onOpenFile,
  resolveImage,
}: {
  call: ToolCallSummary;
  defaultDetailOpen: boolean;
  onOpenFile?: (path: string) => void;
  resolveImage?: ToolImageResolver;
}) {
  const failed = call.status === "failed";
  const hasDiff = Boolean(call.diff && parseDiffLines(call.diff).length > 0);
  const hasOutput = Boolean(call.output && call.output.trim().length > 0);
  const hasError = Boolean(call.error);
  const imageCount = useMemo(() => (call.images ? call.images.filter(isRenderableImage).length : 0), [call.images]);
  const [open, setOpen] = useState(defaultDetailOpen);
  const detailId = useId();

  return (
    <div className="tool-row" data-tool-id={call.id} data-tool-category={call.category} data-tool-status={call.status}>
      <button
        type="button"
        className="tool-row-trigger"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="tool-row-icon">
          <CategoryIcon category={call.category} failed={failed} />
        </span>
        <span className="tool-row-label" title={call.label}>
          {call.label}
        </span>
        {imageCount > 0 && (
          <span className="tool-row-media-badge" aria-label={imageCount === 1 ? "1 image" : `${imageCount} images`}>
            <ImageIcon size={11} aria-hidden="true" />
            {imageCount > 1 ? <span>{imageCount}</span> : null}
          </span>
        )}
        {(call.additions || call.deletions) ? (
          <span className="tool-group-diff-stats" aria-label={`${call.additions ?? 0} additions, ${call.deletions ?? 0} deletions`}>
            {call.additions ? <span className="tool-stat-add">+{call.additions}</span> : null}
            {call.deletions ? <span className="tool-stat-del">-{call.deletions}</span> : null}
          </span>
        ) : null}
        {failed && (
          <span className="tool-row-badge tool-row-badge-failed">
            {typeof call.exitCode === "number" && call.exitCode !== 0 ? `Failed · exit ${call.exitCode}` : "Failed"}
          </span>
        )}
        <span className="tool-group-chevron" aria-hidden="true">
          <ChevronRight size={13} />
        </span>
      </button>
      {open && (
        <div id={detailId} className="tool-row-detail">
          {hasError && <p className="tool-row-error-text" role="status">{call.error}</p>}
          {call.command && <CommandBlock command={call.command} exitCode={call.exitCode} />}
          {call.script && <CommandBlock command={call.script} heading="Script" />}
          <ToolMetadata call={call} />
          {imageCount > 0 && call.images && (
            <ToolImageGallery images={call.images} onOpenFile={onOpenFile} resolveImage={resolveImage} />
          )}
          {hasDiff && call.diff && <DiffPreview diff={call.diff} />}
          {hasOutput && call.output && <ShellOutputPreview output={call.output} />}
          <RawLogSection call={call} />
        </div>
      )}
    </div>
  );
}

/**
 * Compact expandable summary row for consecutive completed/failed tool calls in the transcript.
 * Errors always surface first, visibly badged and expanded rather than buried under a collapsed toggle.
 */
export const ToolCallGroup = memo(function ToolCallGroup({
  entry,
  onOpenFile,
  resolveImage,
  hydrated = false,
}: {
  entry: ToolCallGroupEntry;
  threadId?: string | null;
  onOpenFile?: (path: string) => void;
  resolveImage?: ToolImageResolver;
  /** True when hydrating an already-painted placeholder slot, to omit the opacity-0 entrance animation. */
  hydrated?: boolean;
}) {
  const t = useT();
  const ordered = useMemo(() => orderToolCallsErrorsFirst(entry.calls), [entry.calls]);
  const failedCalls = useMemo(() => ordered.filter((call) => call.status === "failed"), [ordered]);
  const completedCalls = useMemo(() => ordered.filter((call) => call.status !== "failed"), [ordered]);
  const hasErrors = failedCalls.length > 0;
  const errorsOnly = hasErrors && completedCalls.length === 0;

  // Groups with only failed calls open immediately; mixed groups surface errors immediately
  // while keeping completed steps collapsible under the summary toggle.
  const [expanded, setExpanded] = useState(errorsOnly);
  const listId = useId();

  const summary = useMemo(() => formatToolGroupSummary(entry.calls), [entry.calls]);
  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const call of entry.calls) {
      additions += call.additions ?? 0;
      deletions += call.deletions ?? 0;
    }
    return { additions, deletions };
  }, [entry.calls]);

  if (!entry.calls.length) return null;

  const primaryCategory = ordered[0].category;
  const mixedCategories = ordered.some((call) => call.category !== primaryCategory);
  const showMixedErrorSurface = hasErrors && !errorsOnly;
  const showCompleted = expanded && completedCalls.length > 0;
  const showFailedInList = expanded && hasErrors && !showMixedErrorSurface;

  return (
    <section
      className={hydrated ? "tool-call-group" : "tool-call-group fade-up"}
      data-tool-group={entry.id}
      data-tool-group-status={hasErrors ? "error" : "ok"}
      aria-label={hasErrors ? `${summary}, ${failedCalls.length} failed` : summary}
    >
      <button
        type="button"
        className="tool-group-trigger"
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="tool-group-icon">
          <CategoryIcon category={primaryCategory} failed={hasErrors} />
        </span>
        {mixedCategories && <span className="tool-group-count">{t("chat.tools.count", { count: ordered.length })}</span>}
        <span className="tool-group-summary" title={summary}>
          {summary}
        </span>
        {(totals.additions > 0 || totals.deletions > 0) && (
          <span className="tool-group-diff-stats" aria-label={`${totals.additions} additions, ${totals.deletions} deletions`}>
            {totals.additions > 0 && <span className="tool-stat-add">+{totals.additions}</span>}
            {totals.deletions > 0 && <span className="tool-stat-del">-{totals.deletions}</span>}
          </span>
        )}
        {hasErrors && (
          <span className="tool-error-badge" data-error-count={failedCalls.length}>
            <span className="tool-error-dot" aria-hidden="true" />
            {failedCalls.length} failed
          </span>
        )}
        <span className="tool-group-chevron" aria-hidden="true">
          <ChevronRight size={14} />
        </span>
      </button>

      {/* Mixed group: errors surface first, visibly expanded even while completed steps stay collapsed. */}
      {showMixedErrorSurface && (
        <div className="tool-error-surface" data-tool-error-surface="true">
          {failedCalls.map((call) => (
            <ToolCallRow
              key={call.id}
              call={call}
              defaultDetailOpen={true}
              onOpenFile={onOpenFile}
              resolveImage={resolveImage}
            />
          ))}
        </div>
      )}

      {/* Controlled expandable region for completed steps (or errors-only / placeholder-hydrated groups). */}
      {(showCompleted || showFailedInList) && (
        <div id={listId} className="tool-group-list">
          {showFailedInList &&
            failedCalls.map((call) => (
              <ToolCallRow
                key={call.id}
                call={call}
                defaultDetailOpen={true}
                onOpenFile={onOpenFile}
                resolveImage={resolveImage}
              />
            ))}
          {showCompleted &&
            completedCalls.map((call) => (
              <ToolCallRow
                key={call.id}
                call={call}
                defaultDetailOpen={call.category === "edit" || call.category === "command"}
                onOpenFile={onOpenFile}
                resolveImage={resolveImage}
              />
            ))}
        </div>
      )}
    </section>
  );
});

/** Tiles in a folded strip: one row. */
const STRIP_TILES = 4;

function ReadImageTile({ image, threadId, load, resolveImage, hidden, onExpand, onFail, onDraw }: {
  image: ReadImage;
  threadId: string;
  load: boolean;
  resolveImage: ToolImageResolver;
  /** Pictures the folded strip leaves out, counted on its last tile; 0 opens the picture. */
  hidden: number;
  onExpand: () => void;
  onFail: (key: string) => void;
  onDraw: (key: string, drawn: boolean) => void;
}) {
  const t = useT();
  const { url, failed, markFailed } = useSafeResolvedImage(load ? image : null, image.key, resolveImage);
  useEffect(() => { if (failed) onFail(image.key); }, [failed, image.key, onFail]);
  const drawn = Boolean(url) && !failed;
  useEffect(() => {
    if (!drawn) return;
    onDraw(image.key, true);
    return () => onDraw(image.key, false);
  }, [drawn, image.key, onDraw]);
  const viewerImage: ViewerImage | null = url
    ? { key: `read:${image.key}`, alt: image.alt, name: image.alt, src: url, ...(image.kind === "tool-output" ? {} : { resource: fileResource(image, threadId) }) }
    : null;
  const { ref, open, viewer } = useOpenImage(viewerImage);
  return (
    <>
      <button
        type="button"
        ref={ref}
        data-read-image={image.key}
        className="relative aspect-square min-w-0 overflow-hidden rounded-[12px] bg-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        aria-label={hidden ? t("chat.media.image.showMore", { count: hidden }) : t("chat.media.image.open", { name: image.alt })}
        title={hidden ? undefined : image.alt}
        aria-busy={!url || undefined}
        disabled={!url && !hidden}
        onClick={hidden ? onExpand : open}
      >
        {url && <img src={url} alt={image.alt} draggable={false} className="h-full w-full object-cover" onError={markFailed} />}
        {hidden > 0 && <span aria-hidden="true" className="absolute inset-0 grid place-items-center bg-black/45 text-[22px] font-semibold text-white">+{hidden}</span>}
      </button>
      {viewer}
    </>
  );
}

/**
 * The pictures a Bot read from files, for a chat that hides its tool activity: one row of thumbnails, the
 * rest folded under the last. They load as they near the screen. One that can't be drawn (deleted since,
 * or not a picture after all) leaves the strip, as the hidden call it came from; a reconnect tries it again,
 * and so does its machine starting to sign files. While that machine can't, the strip is only what is on
 * screen already and the copies this device kept, and nothing at all when there are none.
 */
export function ReadImageStrip({ images, threadId }: { images: readonly ReadImage[]; threadId: string }) {
  const offline = useApp((s) => s.offline);
  const signs = useCanSign(threadId);
  const [expanded, setExpanded] = useState(false);
  const [failed, setFailed] = useState<readonly string[]>([]);
  useEffect(() => setFailed((keys) => (keys.length ? [] : keys)), [offline, signs]);
  const onFail = useCallback((key: string) => setFailed((keys) => [...keys, key]), []);
  const onExpand = useCallback(() => setExpanded(true), []);
  const [drawn, setDrawn] = useState<readonly string[]>([]);
  const onDraw = useCallback((key: string, on: boolean) => setDrawn((keys) => on ? [...keys, key] : keys.filter((other) => other !== key)), []);
  const assets = images.map((image) => assetKey(imageResource(image, threadId), threadId) ?? "");
  /** The copies this device has, while the machine can't sign. Null until they are looked up after it stopped: the row stays as it was. */
  const [kept, setKept] = useState<ReadonlySet<string> | null>(() => (signs ? null : new Set()));
  const lookup = JSON.stringify(assets);
  useEffect(() => {
    if (signs) { setKept(null); return; }
    let live = true;
    void keptAssets(JSON.parse(lookup) as string[]).then((keys) => { if (live) setKept(keys); });
    return () => { live = false; };
  }, [signs, lookup]);
  const drawable = images.filter(({ key }, index) => !failed.includes(key) && (signs || !kept || kept.has(assets[index]) || drawn.includes(key)));
  return drawable.length ? <ReadImageGrid images={drawable} threadId={threadId} folded={!expanded && drawable.length > STRIP_TILES} onExpand={onExpand} onFail={onFail} onDraw={onDraw} /> : null;
}

/** Apart from the strip, so that it watches for the screen from the moment there is something to show. */
function ReadImageGrid({ images, threadId, folded, onExpand, onFail, onDraw }: {
  images: readonly ReadImage[];
  threadId: string;
  folded: boolean;
  onExpand: () => void;
  onFail: (key: string) => void;
  onDraw: (key: string, drawn: boolean) => void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const seen = useSeen(strip);
  const resolveImage = useMemo(() => toolImageResolver(threadId), [threadId]);
  return (
    <MessageImages>
      <div ref={strip} className="my-1.5 grid w-full max-w-[440px] grid-cols-4 gap-1.5">
        {(folded ? images.slice(0, STRIP_TILES) : images).map((image, index) => (
          <ReadImageTile
            key={image.key}
            image={image}
            threadId={threadId}
            load={seen}
            resolveImage={resolveImage}
            hidden={folded && index === STRIP_TILES - 1 ? images.length - STRIP_TILES : 0}
            onExpand={onExpand}
            onFail={onFail}
            onDraw={onDraw}
          />
        ))}
      </div>
    </MessageImages>
  );
}
