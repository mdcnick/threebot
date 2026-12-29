import { useCallback, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { FileX2 } from "lucide-react";
import { FILE_CARD_COLORS, cachedFileSize, fileSizeFromHead, formatSize, type FileGlyphKind } from "../lib/fileCards";
import { workspaceFileSnapshot, type WorkspaceSnapshot } from "../lib/fileSnapshots";
import { workspaceAssetUrl } from "../lib/workspaceAssets";
import { workspaceClient, workspaceEnvironment } from "../lib/workspaceTransport";
import { machineSigns } from "../store";
import { useT } from "../i18n";
import { WorkspaceFileContext, useCanSign } from "./WorkspaceResource";

type Mark = readonly [x: number, y: number, width: number, height: number, radius: number];

/** A 4px bar on the 7px rhythm all tiles share. */
const bar = (y: number, width: number, x = 4.5): Mark => [x, y, width, 4, 2];
const dot = (x: number, y: number): Mark => [x, y, 4, 4, 2];
const TEXT: readonly Mark[] = [bar(4.5, 11), bar(11.5, 24), bar(18.5, 24), bar(25.5, 11)];

/** Tile contents in CSS pixels, measured from the outer edge of a 33x41 tile (41x35 for slides). */
const GLYPHS: Record<FileGlyphKind, { marks?: readonly Mark[]; fill?: string; grid?: string; band?: { color: string; top: number } }> = {
  pdf: { marks: [bar(4.5, 24), bar(11.5, 11), bar(18.5, 11), [17.5, 11.5, 11, 11, 1.5]], band: { color: FILE_CARD_COLORS.pdf, top: 28.5 } },
  doc: { marks: [bar(4.5, 24), bar(11.5, 24), bar(18.5, 11)], band: { color: FILE_CARD_COLORS.doc, top: 28.5 } },
  sheet: { grid: "M10.75 0V28.5M21.75 0V28.5M0 6.25H33M0 11.75H33M0 17.75H33M0 23.25H33", band: { color: FILE_CARD_COLORS.sheet, top: 28.5 } },
  slides: { marks: [bar(4.5, 31.5), bar(11.5, 14.5)], band: { color: FILE_CARD_COLORS.slides, top: 22.5 } },
  json: { marks: [dot(4.5, 4.5), dot(8.5, 11.5), bar(11.5, 14, 14.5), dot(8.5, 18.5), bar(18.5, 14, 14.5), dot(4.5, 25.5)] },
  text: { marks: TEXT },
  other: { marks: TEXT },
  // Zipper teeth hang off a center line at x=16.5, alternating right and left every 4px.
  archive: { fill: [0.5, 4.5, 8.5, 12.5, 16.5, 20.5].map((y, index) => `M16.5 ${y}h${index % 2 ? -6 : 6}a2 2 0 0 ${index % 2 ? 0 : 1} 0 4h${index % 2 ? 6 : -6}z`).join("") },
  audio: { marks: [[7.5, 12.5, 4, 16, 2], [14.5, 8.5, 4, 24, 2], [21.5, 12.5, 4, 16, 2]] },
};

export function FileGlyph({ kind }: { kind: FileGlyphKind }) {
  const { marks, fill, grid, band } = GLYPHS[kind];
  const [width, height] = kind === "slides" ? [41, 35] : [33, 41];
  return (
    // A fixed 41px slot centers portrait and landscape tiles alike, so file names line up.
    <span aria-hidden="true" className="flex w-[41px] shrink-0 justify-center">
      <span data-glyph={kind} className="relative shrink-0 overflow-hidden rounded-[6px] bg-file-card-tile" style={{ width, height }}>
        <svg className="absolute inset-0 size-full" viewBox={`0 0 ${width} ${height}`}>
          {grid && <path d={grid} className="stroke-file-card-grid" strokeWidth="0.5" fill="none" />}
          <g className="fill-file-card-line">
            {marks?.map(([x, y, w, h, r], index) => <rect key={index} x={x} y={y} width={w} height={h} rx={r} />)}
            {fill && <path d={fill} />}
          </g>
          {band && <rect y={band.top} width={width} height={height - band.top} fill={band.color} />}
        </svg>
        <span className="absolute inset-0 rounded-[6px] border-[0.5px] border-file-card-tile-edge" />
      </span>
    </span>
  );
}

export type SnapshotState =
  | { kind: "loading" }
  | { kind: "ready"; snapshot: WorkspaceSnapshot }
  | { kind: "missing" }
  | { kind: "unavailable" }
  | { kind: "unsupported" };

/**
 * The immutable snapshot of a workspace file linked in a specific chat message (`itemId`).
 * Without an `itemId` (e.g. Library or file browser), returns `unsupported` so the caller uses the live file.
 */
export function useWorkspaceSnapshot(path: string | undefined): SnapshotState {
  const workspace = useContext(WorkspaceFileContext);
  const threadId = workspace?.threadId ?? null;
  const workspaceRoot = workspace?.workspaceRoot ?? null;
  const itemId = workspace?.itemId ?? null;
  const scoped = Boolean(path && threadId && workspaceRoot && itemId && !threadId.startsWith("environment:"));
  const key = scoped ? `${workspaceRoot}\0${threadId}\0${itemId}\0${path}` : null;
  // Kept with the key it answers, so a card that scrolls into view (or changes file) never reads an
  // answer meant for another one, such as the "unsupported" of its off-screen render.
  const [state, setState] = useState<{ key: string; state: SnapshotState } | null>(null);
  useEffect(() => {
    if (!key || !path || !threadId || !workspaceRoot || !itemId) return;
    let live = true;
    workspaceFileSnapshot(workspaceRoot, threadId, itemId, path).then((result) => {
      if (live) setState({ key, state: result.kind === "ready" ? result : { kind: result.kind } });
    }).catch(() => { if (live) setState({ key, state: { kind: "unsupported" } }); });
    return () => { live = false; };
  }, [key, path, threadId, workspaceRoot, itemId]);
  if (!key) return { kind: "unsupported" };
  return state?.key === key ? state.state : { kind: "loading" };
}

/**
 * A signed URL for a workspace file, for HEAD probes and playback. A new `attempt` signs again: signed URLs
 * expire in minutes. Its machine starting or ceasing to sign leaves the one in use as it is, unless its
 * file didn't arrive (`broken`): that one is signed again once the machine can.
 */
export function useWorkspaceAssetUrl(path: string | undefined, attempt = 0, broken?: RefObject<boolean>): string | null {
  const threadId = useContext(WorkspaceFileContext)?.threadId ?? null;
  const signs = useCanSign(threadId);
  const [signed, setSigned] = useState<{ key: string; url: string } | null>(null);
  const key = threadId && path ? JSON.stringify([threadId, path, attempt]) : null;
  const loaded = useRef<string | null>(null);
  useEffect(() => {
    if (key && loaded.current === key && !(signs && broken?.current)) return;
    loaded.current = null;
    if (broken) broken.current = false;
    setSigned(null);
    if (!threadId || !path || !signs) return;
    let live = true;
    Promise.resolve().then(() => { workspaceClient(threadId); return workspaceAssetUrl({ _tag: "workspace-file", threadId, path }); })
      .then((url) => { if (live && key) { loaded.current = key; setSigned({ key, url }); } })
      .catch(() => {});
    return () => { live = false; };
  }, [key, signs]);
  return signed && signed.key === key ? signed.url : null;
}

/**
 * Resolves a workspace file to its message-scoped snapshot when inside a chat message,
 * or falls back to a live signed URL for Library, linked machines, and older gateways.
 */
export function useWorkspaceAsset(path: string | undefined, attempt = 0): {
  kind: "loading" | "ready" | "unavailable";
  url: string | null;
  size: number | null;
  /** For the element drawing or playing `url`, when it can't. */
  onError: () => void;
} {
  const broken = useRef(false);
  const onError = useCallback(() => { broken.current = true; }, []);
  const snapshot = useWorkspaceSnapshot(path);
  const livePath = snapshot.kind === "unsupported" ? path : undefined;
  const liveUrl = useWorkspaceAssetUrl(livePath, attempt, broken);
  const liveSize = useFileSize(livePath, liveUrl);
  if (snapshot.kind === "ready") return { kind: "ready", url: snapshot.snapshot.url, size: snapshot.snapshot.size, onError };
  if (snapshot.kind === "missing" || snapshot.kind === "unavailable") return { kind: "unavailable", url: null, size: null, onError };
  if (snapshot.kind === "loading") return { kind: "loading", url: null, size: null, onError };
  return { kind: liveUrl ? "ready" : "loading", url: liveUrl, size: liveSize, onError };
}

/** The Content-Length of a workspace file, probed once via HEAD on its signed URL, while its machine signs and a card shows it. */
export function useFileSize(path: string | undefined, url: string | null): number | null {
  const threadId = useContext(WorkspaceFileContext)?.threadId ?? null;
  const signs = useCanSign(threadId);
  const [size, setSize] = useState<number | null>(null);
  useEffect(() => setSize(null), [threadId, path, url]);
  useEffect(() => {
    if (!threadId || !path || !url || !signs) return;
    let live = true;
    const reads = () => live && machineSigns(workspaceEnvironment(threadId));
    void cachedFileSize(`${threadId}:${path}`, (wanted) => fileSizeFromHead(url, wanted), reads).then((bytes) => {
      if (live && bytes !== null) setSize(bytes);
    });
    return () => { live = false; };
  }, [threadId, path, url, signs]);
  return size;
}

/** True once the element has scrolled near the viewport, so long histories don't probe every file at once. */
export function useSeen(element: RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const node = element.current;
    if (seen || !node) return;
    if (typeof IntersectionObserver === "undefined") { setSeen(true); return; }
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) setSeen(true); }, { rootMargin: "200px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [element, seen]);
  return seen;
}

export function FileCard({ name, detail, kind, onOpen, buttonRef, workspacePath, children }: {
  name: string;
  detail: string;
  kind: FileGlyphKind;
  onOpen: () => void;
  buttonRef?: (element: HTMLButtonElement | null) => void;
  workspacePath?: string;
  children?: ReactNode;
}) {
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  const visible = useSeen(root);
  const asset = useWorkspaceAsset(visible ? workspacePath : undefined);
  const unavailable = asset.kind === "unavailable";
  const subtitle = unavailable ? t("cards.status.unavailable") : asset.size !== null ? formatSize(asset.size) ?? detail : detail;
  return (
    <div ref={root} className={`flex h-[72px] w-[355px] min-w-0 max-w-full items-center gap-[10px] rounded-[18px] pr-3 pl-[15.5px] ${unavailable
      ? "cursor-default border border-dashed border-fg/30 bg-fg/[0.025] text-fg/85"
      : "border-[0.5px] border-file-card-border bg-file-card-bg"}`}>
      <button type="button" ref={buttonRef} disabled={unavailable} onClick={onOpen} aria-label={unavailable ? `${name}, ${subtitle}` : `Open ${name}`} title={name}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-[10px] rounded-xl text-left enabled:hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:pointer-events-none">
        {unavailable
          ? <span className="grid w-[41px] shrink-0 place-items-center text-muted"><FileX2 size={26} strokeWidth={1.6} aria-hidden="true" /></span>
          : <FileGlyph kind={kind} />}
        <span className="min-w-0">
          <span className="block truncate text-[15px] leading-5">{name}</span>
          <span className="mt-[2px] block truncate text-[13px] leading-4 text-muted">{subtitle}</span>
        </span>
      </button>
      {children}
    </div>
  );
}
