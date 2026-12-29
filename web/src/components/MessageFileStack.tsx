import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pause, Play } from "lucide-react";
import { FileCard as DocumentCard, FileGlyph, useWorkspaceAsset } from "./FileCard";
import { useOpenImage, type ViewerImage } from "./ImageViewer";
import { WorkspaceFileContext } from "./WorkspaceResource";
import { useT } from "../i18n";
import { workspaceLinkPath } from "../lib/workspaceLinks";
import "./AudioFileCard.css";
import { workspaceFileSnapshot } from "../lib/fileSnapshots";
import {
  fileGlyphKind, fileTypeLabel, formatSize, mediaDuration, mediaFileKind, mediaRowTiles,
  messageFileLinks, stackPage, type MessageFileLink,
} from "../lib/fileCards";

function linkName(link: MessageFileLink): string {
  return link.text.trim() || link.path.split("/").at(-1) || link.path;
}

const WAVE_BARS = 44;

function waveBars(name: string): number[] {
  let seed = 0;
  for (let index = 0; index < name.length; index++) seed = (seed * 31 + name.charCodeAt(index)) >>> 0;
  return Array.from({ length: WAVE_BARS }, (_, index) => 4 + Math.abs((Math.sin(seed + index * 12.9898) * 43758.5453) % 1) * 16);
}

/** A sound shared in a Bot message: one play button, a seek bar that wraps on narrow bubbles, no autoplay. */
export function AudioFileCard({ link }: { link: MessageFileLink }) {
  const [attempt, setAttempt] = useState(0);
  // Retry signs a fresh URL: the one that failed may simply have expired.
  const asset = useWorkspaceAsset(link.path, attempt);
  const url = asset.url;
  const size = asset.size;
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState(1);
  const [seconds, setSeconds] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const name = linkName(link);
  const bars = useMemo(() => waveBars(name), [name]);
  const progress = seconds ? Math.min(1, elapsed / seconds) : 0;
  const detail = [seconds !== null ? mediaDuration(seconds) : null, size !== null ? formatSize(size) : null].filter(Boolean).join(" · ") || "Audio";

  // A new source or a retry starts from silence: never play just because the card appeared.
  useEffect(() => {
    setPlaying(false);
    setSeconds(null);
    setElapsed(0);
    setRate(1);
    setPhase("loading");
  }, [url, attempt]);

  // Play stays available before metadata arrives: iOS Safari may not preload it, and play() loads the file itself.
  const canPlay = Boolean(url) && phase !== "error";
  const retry = () => setAttempt((value) => value + 1);
  const toggle = () => {
    const element = audio.current;
    if (!element || !canPlay) return;
    // A play() cut short by a pause rejects with AbortError; only an unplayable source is an error.
    if (element.paused) void element.play().catch((error: unknown) => { setPlaying(false); if ((error as Error)?.name === "NotSupportedError") setPhase("error"); });
    else element.pause();
  };
  const cycleRate = () => {
    const next = rate === 1 ? 1.5 : rate === 1.5 ? 2 : 1;
    setRate(next);
    if (audio.current) audio.current.playbackRate = next;
  };
  const seek = (value: number) => {
    const element = audio.current;
    if (!element || seconds === null) return;
    const next = Math.min(Math.max(value, 0), seconds);
    element.currentTime = next;
    setElapsed(next);
  };

  return (
    <div data-audio-card className="w-[355px] min-w-0 max-w-full rounded-[18px] border-[0.5px] border-file-card-border bg-file-card-bg p-3 text-fg">
      <div className="flex min-w-0 items-center gap-[10px]">
        <FileGlyph kind="audio" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] leading-5">{name}</span>
          <span className="mt-[2px] block truncate text-[13px] leading-4 text-muted">{detail}</span>
        </span>
      </div>
      {asset.kind === "unavailable" ? (
        // The snapshot this message linked is gone (cleared or over the storage cap): say so, never spin.
        <p role="status" className="mt-2 text-[13px] text-muted">This file's saved snapshot is no longer available.</p>
      ) : phase === "error" ? (
        <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2 text-[13px] text-muted">
          <p role="alert" className="min-w-0">Couldn't play audio.</p>
          <button type="button" onClick={retry} className="min-h-11 rounded-full bg-file-card-pill px-4 text-fg focus-visible:outline-2 focus-visible:outline-accent">Retry</button>
        </div>
      ) : (
        <div data-audio-controls className="mt-1 flex min-w-0 flex-wrap items-center gap-2 text-muted">
          <span className="flex h-11 shrink-0 items-center overflow-hidden rounded-full bg-file-card-pill">
            <button type="button" onClick={toggle} aria-label={playing ? `Pause ${name}` : canPlay ? `Play ${name}` : `Loading ${name}`} disabled={!canPlay}
              className="grid size-11 place-items-center focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:opacity-50">
              {playing ? <Pause size={17} fill="currentColor" /> : canPlay ? <Play size={17} fill="currentColor" className="ml-0.5" /> : <span aria-hidden="true" className="size-4 animate-spin rounded-full border-2 border-current border-t-transparent" />}
            </button>
            <button type="button" onClick={cycleRate} aria-label="Playback speed" title="Playback speed" disabled={!canPlay}
              className="h-11 w-11 border-l-[0.5px] border-file-card-bg text-[13px] tabular-nums focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:opacity-50">{rate}×</button>
          </span>
          <span className="relative h-11 min-w-[96px] flex-1 basis-32">
            <span className="pointer-events-none absolute inset-x-0 top-1/2 flex h-5 -translate-y-1/2 items-center justify-between overflow-hidden" aria-hidden="true">
              {bars.map((height, index) => (
                <span key={index} className={`w-[2px] shrink-0 rounded-full ${index / WAVE_BARS < progress ? "bg-current" : "bg-file-card-wave"}`} style={{ height }} />
              ))}
            </span>
            <input type="range" className="audio-seek-range absolute inset-0 h-11 w-full cursor-pointer text-fg disabled:cursor-default" min={0} max={seconds ?? 0} step={0.1}
              value={Math.min(elapsed, seconds ?? 0)} onChange={(event) => seek(Number(event.currentTarget.value))}
              disabled={phase !== "ready" || seconds === null} aria-label={seconds === null ? `Seek ${name}: duration unknown` : `Seek ${name}`}
              aria-valuetext={seconds === null ? "Duration unknown" : `${mediaDuration(elapsed)} of ${mediaDuration(seconds)}`} />
          </span>
          <span className="shrink-0 text-[14px] tabular-nums">{seconds === null ? (size !== null ? formatSize(size) ?? "Audio" : "Audio") : `${mediaDuration(elapsed)} / ${mediaDuration(seconds)}`}</span>
        </div>
      )}
      {url && (
        <audio key={attempt} ref={audio} src={url} preload="metadata" hidden
          onLoadedMetadata={(event) => {
            const duration = event.currentTarget.duration;
            setSeconds(Number.isFinite(duration) && duration > 0 ? duration : null);
            setPhase("ready");
          }}
          // Streams and some encodings learn their length after metadata.
          onDurationChange={(event) => {
            const duration = event.currentTarget.duration;
            if (Number.isFinite(duration) && duration > 0) setSeconds(duration);
          }}
          onTimeUpdate={(event) => setElapsed(event.currentTarget.currentTime)}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => { setPlaying(false); setElapsed(seconds ?? 0); }}
          onError={() => { setPlaying(false); setPhase("error"); asset.onError(); }} />
      )}
    </div>
  );
}

/** `onExpand` turns the last tile, under its "+N", into the way to the rest of the row. */
function MediaTile({ file, overlay, onExpand }: { file: MessageFileLink; overlay: number | null; onExpand?: () => void }) {
  const t = useT();
  const workspace = useContext(WorkspaceFileContext);
  const name = linkName(file);
  const image = mediaFileKind(file.path) === "image";
  const asset = useWorkspaceAsset(file.path);
  const url = asset.url;
  const unavailable = asset.kind === "unavailable";
  const tileUnavailable = !onExpand && unavailable;
  const unavailableLabel = t("cards.status.unavailable");
  const [duration, setDuration] = useState<number | null>(null);
  const snapshot = workspace?.threadId && workspace.itemId && !workspace.threadId.startsWith("environment:")
    ? { workspaceRoot: workspace.workspaceRoot, threadId: workspace.threadId, itemId: workspace.itemId }
    : undefined;
  const viewerImage: ViewerImage | null = image && workspace?.threadId && !unavailable
    ? { key: `workspace:${workspace.itemId ?? "live"}:${file.path}`, alt: name, name, snapshot, resource: { _tag: "workspace-file", threadId: workspace.threadId, path: file.path } }
    : null;
  const { ref, open, viewer } = useOpenImage(viewerImage);
  return (
    <>
      <button type="button" ref={ref} disabled={tileUnavailable} onClick={() => (onExpand ? onExpand() : image ? open() : workspace?.openFile(file.path, { itemId: workspace.itemId }))}
        aria-label={onExpand ? `Show ${overlay} more files` : tileUnavailable ? `${name}, ${unavailableLabel}` : `Open ${name}`}
        title={onExpand ? undefined : name}
        className={`relative h-[102px] overflow-hidden rounded-[12px] bg-card ${image ? "w-[204px]" : "w-[136px]"} ${tileUnavailable ? "cursor-default border border-dashed border-fg/30 disabled:pointer-events-none" : ""}`}>
        {image
          ? url && <img src={url} alt={name} draggable={false} className="h-full w-full object-cover" onError={asset.onError} />
          : url ? <>
            <video src={url} preload="metadata" muted playsInline className="h-full w-full object-cover" onError={asset.onError}
              onLoadedMetadata={(event) => setDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : null)} />
            <span className="absolute inset-0 grid place-items-center">
              <span className="grid size-12 place-items-center rounded-full bg-black/55 text-white"><Play size={20} fill="currentColor" className="ml-0.5" /></span>
            </span>
            {duration !== null && <span className="absolute right-2 bottom-2 rounded-full bg-black/60 px-1.5 py-0.5 text-[12px] text-white tabular-nums">{mediaDuration(duration)}</span>}
          </> : null}
        {tileUnavailable && <span className="absolute inset-0 grid place-items-center bg-black/45 px-2 text-center text-[12px] text-white">{unavailableLabel}</span>}
        {overlay !== null && <span className="absolute inset-0 grid place-items-center bg-black/45 text-[32px] font-semibold text-white">+{overlay}</span>}
      </button>
      {viewer}
    </>
  );
}

function MediaRow({ files }: { files: MessageFileLink[] }) {
  const [expanded, setExpanded] = useState(false);
  const { visible, overlay } = expanded ? { visible: files.length, overlay: null } : mediaRowTiles(files.length);
  return (
    <div className={`-mt-2 flex w-full max-w-full gap-1.5 ${expanded ? "flex-wrap" : ""}`}>
      {files.slice(0, visible).map((file, index) => {
        const more = overlay !== null && index === visible - 1;
        return <MediaTile key={file.path} file={file} overlay={more ? overlay : null} onExpand={more ? () => setExpanded(true) : undefined} />;
      })}
    </div>
  );
}

function StackCard({ link }: { link: MessageFileLink }) {
  const workspace = useContext(WorkspaceFileContext);
  return <DocumentCard name={linkName(link)} detail={fileTypeLabel(link.path)} kind={fileGlyphKind(link.path)} workspacePath={link.path} onOpen={() => workspace?.openFile(link.path, { itemId: workspace.itemId })} />;
}

/** The file cards of one bot message: every workspace-file link it contains, in order, under the text. */
export const MessageFileStack = memo(function MessageFileStack({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const workspace = useContext(WorkspaceFileContext);
  const [expanded, setExpanded] = useState(false);
  const resolve = useCallback((href: string) => (workspace ? workspaceLinkPath(href, workspace.workspaceRoot, workspace.fromPath) : null), [workspace]);
  const links = useMemo(() => messageFileLinks(text, resolve, streaming), [text, resolve, streaming]);
  const files = links;
  // A finished message keeps every file it linked, including ones folded under "more" or not yet scrolled
  // to: capture them all now, or opening one later would capture whatever the file has become.
  useEffect(() => {
    const threadId = workspace?.threadId;
    if (!workspace?.itemId || !threadId || threadId.startsWith("environment:")) return;
    for (const link of links) void workspaceFileSnapshot(workspace.workspaceRoot, threadId, workspace.itemId, link.path).catch(() => {});
  }, [links, workspace]);
  if (!workspace) return null;
  const page = stackPage(files, expanded);
  if (!page.files.length) return null;
  const rows: ReactNode[] = [];
  let media: MessageFileLink[] = [];
  const flush = () => {
    if (!media.length) return;
    rows.push(<MediaRow key={`media-${rows.length}`} files={media} />);
    media = [];
  };
  for (const file of page.files) {
    const kind = mediaFileKind(file.path);
    if (kind === "video" || kind === "image") { media.push(file); continue; }
    flush();
    rows.push(kind === "audio" ? <AudioFileCard key={file.path} link={file} /> : <StackCard key={file.path} link={file} />);
  }
  flush();
  return (
    <div className="mt-1.5 flex w-full max-w-full flex-col items-start gap-3">
      {rows}
      {page.hidden > 0 && (
        <button type="button" onClick={() => setExpanded(true)} className="px-1 text-[13px] text-muted underline underline-offset-2 hover:text-fg">
          +{page.hidden} more files
        </button>
      )}
    </div>
  );
});
