import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUp, ImageOff } from "lucide-react";
import { isPermanentAssetError, servedMedia, workspaceAssetUrl } from "../lib/workspaceAssets";
import { assetKey, assetSource, dropAsset, isAssetSource, localAssetUrl, promptly } from "../lib/assetCopies";
import { workspaceFileSnapshot, type WorkspaceSnapshotResult } from "../lib/fileSnapshots";
import { isHomePath, localMediaPath, workspaceFileKind, workspaceLinkPath, type LibraryResource, type MediaFileResource, type WorkspaceResource } from "../lib/workspaceLinks";
import { workspaceClient, workspaceEnvironment } from "../lib/workspaceTransport";
import { machineSigns, useApp } from "../store";
import { IconButton, Modal } from "./ui";
import { optionalView } from "./optionalView";
import { useT } from "../i18n";
import { ImageViewer, useOpenImage, type ViewerImage } from "./ImageViewer";
import "./PageCard.css";

/** How long a failed player's file may take to answer before the failure counts as one to retry. */
const MEDIA_CHECK_MS = 10_000;

/**
 * `assetOwner`: whose deletion takes the pictures this scope keeps (default: the conversation, `view:<thread>`).
 * `canSign`: false while the thread's machine can't sign files, so Markdown media and the picture viewer draw
 * only the copies this device kept, the file sheet only a message's snapshot, and none ask for more (default: true).
 * What is already on screen stays as it turns false or true.
 */
export const WorkspaceFileContext = createContext<{ workspaceRoot: string; threadId: string | null; itemId?: string; fromPath?: string; assetOwner?: string; canSign?: boolean; openFile: (path: string, options?: { itemId?: string }) => void } | null>(null);

/** Whether a file of `threadId` can be signed now: its scope allows it (see `canSign`), and its machine is this one or paired directly. */
export function useCanSign(threadId: string | null | undefined): boolean {
  const allowed = useContext(WorkspaceFileContext)?.canSign ?? true;
  return useApp((s) => machineSigns(workspaceEnvironment(threadId ?? null), s.machines)) && allowed;
}

/** A Markdown image: a picture, or a video or sound with its player. */
export function WorkspaceMessageImage({ src, alt }: { src?: string | Blob; alt?: string }) {
  const t = useT();
  const workspace = useContext(WorkspaceFileContext);
  const path = typeof src === "string" && workspace && !isHomePath(src) ? workspaceLinkPath(src, workspace.workspaceRoot, workspace.fromPath) : null;
  const threadId = workspace?.threadId;
  const itemId = workspace?.itemId;
  const assetOwner = workspace?.assetOwner;
  const canSign = useCanSign(threadId);
  /** Read after each await of a load: the machine may have stopped signing since it began. */
  const canSignRef = useRef(canSign);
  canSignRef.current = canSign;
  // A file elsewhere on the host (a screenshot in /tmp or ~/Downloads, say) is read through T3's media-file
  // grant, as T3 Code draws it. It has no message snapshot: those are only kept for workspace files.
  const hostPath = !path && typeof src === "string" && threadId ? localMediaPath(src) : null;
  const kind = workspaceFileKind(path ?? hostPath ?? "");
  const player = kind === "video" || kind === "audio" ? kind : null;
  const media = player ?? "image";
  const resource: WorkspaceResource | MediaFileResource | null = !threadId ? null
    : path ? { _tag: "workspace-file", threadId, path }
    : hostPath ? { _tag: "media-file", threadId, path: hostPath } : null;
  const remote = !path && !hostPath && typeof src === "string" && /^(https?:)?\/\//i.test(src) ? src : null;
  /** What is on screen, and the load it came from: a file shown, left and shown again is a new load each time. */
  const [asset, setAsset] = useState<{ url: string; load: number } | null>(null);
  const currentLoad = useRef(0);
  /** `unsupported`: this browser can't play the file. `unplayed`: it didn't, and may not be able to. */
  const [error, setError] = useState<false | "error" | "unavailable" | "missing" | "unsupported" | "unplayed">(false);
  /** A player that couldn't use its file, until `servedMedia` says whether the file or its URL is to blame. */
  const [rejected, setRejected] = useState<{ player: HTMLMediaElement; code: number; url: string; load: number } | null>(null);
  /** Whether this load's player was already given its second try. */
  const reloaded = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const snapshot = path && workspace && threadId && itemId && !threadId.startsWith("environment:") ? { workspaceRoot: workspace.workspaceRoot, threadId, itemId } : undefined;
  const name = (path ?? hostPath)?.split(/[\\/]/).at(-1);
  const viewerImage: ViewerImage | null = player ? null
    : path && resource ? { key: `workspace:${itemId ?? "live"}:${path}`, alt: alt ?? "", name, resource, snapshot }
    : hostPath && resource ? { key: `media:${hostPath}`, alt: alt ?? "", name, resource }
    : remote ? { key: `remote:${remote}`, alt: alt ?? "", src: remote } : null;
  const { ref, open, viewer } = useOpenImage(viewerImage);
  const loadKey = JSON.stringify([path, hostPath, threadId, itemId, workspace?.workspaceRoot, assetOwner, attempt]);
  /** The load on screen, if it succeeded or its file can't be played here: its machine starting or ceasing to sign leaves it as it is. */
  const loaded = useRef<string | null>(null);
  useEffect(() => {
    if (loaded.current === loadKey) return;
    loaded.current = null;
    reloaded.current = false;
    const load = ++currentLoad.current;
    setAsset(null); setError(false); setRejected(null);
    if (!path && !hostPath) return;
    if (!threadId) { setError("error"); return; }
    let live = true;
    const show = (url: string) => { if (live) { loaded.current = loadKey; setAsset({ url, load }); } };
    if (!canSign) {
      // A player's file is never kept, so only a picture can have a copy.
      const key = resource && !player ? assetKey(resource, threadId) : null;
      if (key) void localAssetUrl(key).then((copy) => { if (copy) show(copy); }).catch(() => {});
      return () => { live = false; };
    }
    let signFailure: unknown;
    Promise.resolve().then(async () => {
      if (path && snapshot) {
        const result = await workspaceFileSnapshot(snapshot.workspaceRoot, snapshot.threadId, snapshot.itemId, path);
        if (result.kind === "ready") return result.snapshot.url;
        if (result.kind === "missing" || result.kind === "unavailable") throw Object.assign(new Error("unavailable"), { unavailable: true });
      }
      // Gone, or no longer signing, since the snapshot was asked for: the load that replaced this one decides.
      const allowed = () => live && canSignRef.current && machineSigns(workspaceEnvironment(threadId));
      const checkLive = () => { if (!allowed()) throw new Error("This machine can't sign files now"); };
      checkLive();
      workspaceClient(threadId);
      // An inline picture is kept on sight: one request, and it is there on the next cold start.
      const resource = path ? { _tag: "workspace-file" as const, threadId, path } : { _tag: "media-file" as const, threadId, path: hostPath! };
      const sign = async () => {
        const signed = await workspaceAssetUrl(resource).catch((err: unknown) => { signFailure = err; throw err; });
        // Signed too late: `assetSource` must not fetch it for a load that is over.
        checkLive();
        return signed;
      };
      // A player streams its file by range from the signed URL: never fetched whole, never kept.
      if (player) return promptly(sign);
      return assetSource(sign, assetKey(resource, threadId), { owner: assetOwner ?? `view:${threadId}`, allowed });
    }).then((source) => {
      if (!isAssetSource(source)) throw new Error("Invalid asset response");
      show(source);
    }).catch((err: unknown) => {
      if (!live) return;
      // A host file T3 refused for good (gone, not a type it previews) says so instead of offering a retry that can't pass.
      setError((err as { unavailable?: boolean })?.unavailable ? "unavailable" : hostPath && isPermanentAssetError(signFailure) ? "missing" : "error");
    });
    return () => { live = false; };
  }, [loadKey, canSign]);
  /** It won't draw or play, so it isn't on screen: the machine signing again retries it. */
  const failed = () => { loaded.current = null; setError("error"); };
  useEffect(() => {
    // Another load has begun: it is judged by its own player.
    if (rejected?.load !== currentLoad.current) return;
    // Read again after the check: once the machine can't sign, nothing more is asked for or loaded.
    const signs = () => canSignRef.current && machineSigns(workspaceEnvironment(threadId ?? null));
    if (!signs()) { setRejected(null); failed(); return; }
    let live = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), MEDIA_CHECK_MS);
    const { player, code } = rejected;
    void servedMedia(rejected.url, controller.signal).then((served) => {
      if (!live) return;
      setRejected(null);
      if (!served || !signs()) { failed(); return; }
      // The file is there, but a dropped connection may have failed the player before: load it once more.
      if (!reloaded.current) { reloaded.current = true; player.load(); return; }
      // Final for an empty file, bytes that don't decode (MEDIA_ERR_DECODE) and a type the browser rules out.
      // An MP4 may hold a codec it lacks, or have been cut off twice, so that one keeps its Retry. So does a
      // QuickTime file: Chrome rules out the type, yet plays a .mov that holds H.264. The codecs served with the
      // type are asked about too, and no other parameter. An Ogg video served without any is taken for Theora, as
      // Chrome says "maybe" to the container without decoding it; an Ogg sound may well be Vorbis or Opus. Codecs
      // that can't be read (null) say nothing either way, so only the type is asked about.
      const { type, codecs } = served;
      const refuses = (named?: string | null) => !player.canPlayType(named ? `${type}; codecs="${named}"` : type);
      const ruledOut = served.empty || code === 3
        || (/^(audio|video)\/(?!quicktime$)/.test(type) && (refuses(codecs) || (type === "video/ogg" && codecs === undefined && refuses("theora"))));
      setError(ruledOut ? "unsupported" : "unplayed");
    });
    return () => { live = false; window.clearTimeout(timer); controller.abort(); };
  }, [rejected, loadKey, canSign]);
  if ((!path && !hostPath) || !workspace) {
    if (!remote) return <span>{alt ?? "Image unavailable"}</span>;
    return <InlineImage buttonRef={ref} src={remote} alt={alt} onOpen={open} viewer={viewer} />;
  }
  const unsupported = player && (error === "unsupported" || error === "unplayed") ? t(`chat.media.${player}.unsupported`, { name: alt || name || "" }) : null;
  // No copy, or one that won't decode: a retry can't pass until the machine signs again, which redraws this.
  if (!canSign && !unsupported && (!asset || error)) return <span>{alt || name}</span>;
  if (error === "unavailable") {
    if (player) return <span role="status">{t(`chat.media.${media}.snapshotUnavailable`)}</span>;
    return (
      <span role="status" className="inline-flex w-[280px] max-w-full items-center gap-3 rounded-xl border border-dashed border-fg/30 bg-fg/[0.025] px-3 py-2 align-top text-[13px] leading-[18px] text-muted">
        <ImageOff size={22} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0">
          <span className="block truncate font-medium text-fg/85" title={name}>{name}</span>
          <span>{t("chat.media.image.savedUnavailable")}</span>
          {alt && alt !== name && <span className="sr-only">: {alt}</span>}
        </span>
      </span>
    );
  }
  if (error === "missing") return <span role="status" title={hostPath ?? undefined}>{t(`chat.media.${media}.unavailable`, { name: alt || name || "" })}</span>;
  // The browser will never play it, so signing it again would change nothing; or it can't be signed again for now.
  if (unsupported && (error === "unsupported" || !canSign)) return <span role="status">{unsupported}</span>;
  if (error) return <span role="status">{unsupported ?? t(`chat.media.${media}.loadError`)} <button className="underline" onClick={() => setAttempt((value) => value + 1)}>{t("common.retry")}</button></span>;
  if (!asset) return <span role="status">{t(`chat.media.${media}.loading`)}</span>;
  /** Whether what is drawn is still this load's: a file that was just replaced may fail before it is gone. */
  const isCurrent = () => asset.load === currentLoad.current;
  if (player) {
    const Player = player;
    // A signed URL expires, so a failure offers Retry, which signs a fresh one, unless the file itself can't be played.
    const onError = ({ currentTarget }: { currentTarget: HTMLMediaElement }) => {
      if (!isCurrent()) return;
      const code = currentTarget.error?.code;
      // MEDIA_ERR_DECODE and MEDIA_ERR_SRC_NOT_SUPPORTED. The second is also what an expired URL reports.
      if (code === 3 || code === 4) setRejected({ player: currentTarget, code, url: asset.url, load: asset.load });
      else failed();
    };
    return <Player key={asset.load} src={asset.url} controls preload="metadata" playsInline={player === "video" || undefined} aria-label={alt || name} title={alt || undefined} className={player === "video" ? "inline-block max-h-80 max-w-full rounded-xl align-top" : "inline-block w-[355px] max-w-full align-top"} onError={onError} />;
  }
  return <InlineImage buttonRef={ref} src={asset.url} alt={alt} onOpen={open} viewer={viewer} onError={() => { if (!isCurrent()) return; const key = resource ? assetKey(resource, threadId ?? undefined) : null; if (key) void dropAsset(key); failed(); }} />;
}

/** The tappable thumbnail of a chat image. Enter and Space open it, as on any button. */
function InlineImage({ buttonRef, src, alt, onOpen, onError, viewer }: { buttonRef: (element: HTMLElement | null) => void; src: string; alt?: string; onOpen: () => void; onError?: () => void; viewer: ReactNode }) {
  return <>
    <button type="button" ref={buttonRef} className="chat-inline-image" onClick={onOpen} aria-label={alt ? `Open image: ${alt}` : "Open image"} title={alt || undefined}>
      <img src={src} alt={alt ?? ""} onError={onError} draggable={false} />
    </button>
    {viewer}
  </>;
}

export type ResourceViewerProps = { scopeThreadId?: string | null; itemId?: string; loadSnapshot?: () => Promise<WorkspaceSnapshotResult>; resource: LibraryResource | null; title: string; fileKind?: ReturnType<typeof workspaceFileKind>; onClose: () => void; renderText?: (text: string) => ReactNode; onAsk?: (text: string) => Promise<void> };

// Documents (PDF, Office, CSV, HTML, text) open in a sheet that loads with its first file.
const ResourceSheet = optionalView(() => import("./ResourceSheet").then((module) => module.default));

/** Use T3's signed resource endpoint for live Library/browser files, or a message-scoped snapshot when `itemId` is set. */
export function WorkspaceResourceViewer(props: ResourceViewerProps) {
  const workspaceContext = useContext(WorkspaceFileContext);
  const { resource, title, fileKind, onClose, scopeThreadId, itemId } = props;
  const kind = fileKind ?? workspaceFileKind(resource?._tag === "workspace-file" ? resource.path : title);
  // The lazy sheet gets the snapshot lookup from here rather than importing it: a value import from the
  // sheet would make the snapshot client a chunk shared across the split.
  const loadSnapshot = itemId && workspaceContext?.workspaceRoot && resource?._tag === "workspace-file" && !resource.threadId.startsWith("environment:")
    ? () => workspaceFileSnapshot(workspaceContext.workspaceRoot, resource.threadId, itemId, resource.path)
    : undefined;
  if (kind !== "image" || !resource) return <ResourceSheet {...props} loadSnapshot={loadSnapshot} failed={<Modal title={title} onClose={onClose}><p role="alert" className="p-6 text-center text-[14px] text-muted">{navigator.onLine === false ? "You're offline. Reload to open this file once you're back online." : "Couldn't open this file. Try again in a moment."}</p></Modal>} />;
  const snapshot = itemId && workspaceContext?.workspaceRoot && resource._tag === "workspace-file" && !resource.threadId.startsWith("environment:")
    ? { workspaceRoot: workspaceContext.workspaceRoot, threadId: resource.threadId, itemId }
    : undefined;
  return <ImageViewer images={[{ key: JSON.stringify(resource), alt: title, name: title, resource, snapshot }]} initialIndex={0} onClose={onClose} scopeThreadId={scopeThreadId ?? workspaceContext?.threadId ?? null} />;
}

const resourceDrafts = new Map<string, string>();

export function ResourceComposer({ title, draftKey, onAsk }: { title: string; draftKey: string; onAsk: (text: string) => Promise<void> }) {
  const [text, setText] = useState(() => resourceDrafts.get(draftKey) ?? "");
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(0);
  const [error, setError] = useState("");
  const placeholder = `Message about “${title}”`;
  // A send keeps the viewer open, so say so briefly instead of leaving the composer silent.
  useEffect(() => {
    if (!sent) return;
    const timer = window.setTimeout(() => setSent(0), 2500);
    return () => window.clearTimeout(timer);
  }, [sent]);
  const send = async () => {
    const value = text.trim();
    if (!value || sending) return;
    setSending(true); setError(""); setSent(0);
    try {
      await onAsk(value);
      const current = resourceDrafts.get(draftKey) ?? "";
      if (current.trim() === value) { resourceDrafts.set(draftKey, ""); setText(""); }
      setSent((count) => count + 1);
    } catch { setError(navigator.onLine === false ? "You're offline. Try again when connected." : "Couldn't send your message. Try again."); }
    finally { setSending(false); }
  };
  return <footer className="resource-composer">
    <div className="resource-composer-input">
      <textarea rows={1} value={text} placeholder={placeholder} aria-label={placeholder}
        onChange={(event) => { setText(event.target.value); setSent(0); resourceDrafts.set(draftKey, event.target.value); }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void send(); }
          else if (event.key === "Escape" && text) event.stopPropagation();
        }}
        className="max-h-40 min-w-0 flex-1 resize-none bg-transparent py-1 text-[15px] leading-5 outline-none placeholder:text-muted" />
      <IconButton aria-label="Send" title="Send" disabled={!text.trim() || sending} onClick={() => void send()} className="size-11 shrink-0 rounded-full bg-active text-fg hover:opacity-90 disabled:opacity-40"><ArrowUp size={16} aria-hidden="true" /></IconButton>
    </div>
    <div className="resource-composer-status">
      <span role="status" className="resource-composer-note">{sending ? "Sending…" : sent ? "Sent" : null}</span>
      {error && <span role="alert" className="resource-composer-note text-danger">{error}</span>}
    </div>
  </footer>;
}
