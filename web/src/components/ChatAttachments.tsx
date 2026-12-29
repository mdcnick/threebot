import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { CloudDownload, Download, FileText, LoaderCircle, Pencil, X } from "lucide-react";
import { assetUrl, machineSigns, threadTarget, toast, useApp } from "../store";
import { assetKey, assetSource, isAssetSource } from "../lib/assetCopies";
import { fileGlyphKind, fileTypeLabel, formatSize } from "../lib/fileCards";
import { FileCard } from "./FileCard";
import { workspaceFileKind } from "../lib/workspaceLinks";
import { WorkspaceResourceViewer } from "./WorkspaceResource";
import { useOpenImage } from "./ImageViewer";
import type { PendingAttachment as PendingFile } from "../lib/pendingAttachments";
import { optionalView } from "./optionalView";
import { useT } from "../i18n";

const ImageAnnotatorModal = optionalView(() => import("./ImageAnnotatorModal").then(module => module.ImageAnnotatorModal));

type FileKind = ReturnType<typeof workspaceFileKind>;
type ChatAttachment = { id: string; name: string; type: "image" | "file"; fileKind: FileKind; mimeType: string | null; sizeBytes: number | null; previewUrl?: string };

const MIME_FORMATS = new Map<string, { label: string; kind: FileKind }>([
  ["image/png", { label: "PNG", kind: "image" }], ["image/jpeg", { label: "JPEG", kind: "image" }],
  ["image/gif", { label: "GIF", kind: "image" }], ["image/webp", { label: "WEBP", kind: "image" }],
  ["image/avif", { label: "AVIF", kind: "image" }], ["image/bmp", { label: "BMP", kind: "image" }],
  ["image/svg+xml", { label: "SVG", kind: "image" }], ["image/tiff", { label: "TIFF", kind: "image" }],
  ["image/heic", { label: "HEIC", kind: "image" }], ["image/heif", { label: "HEIF", kind: "image" }],
  ["image/x-icon", { label: "ICO", kind: "image" }], ["image/vnd.microsoft.icon", { label: "ICO", kind: "image" }],
  ["video/mp4", { label: "MP4", kind: "video" }], ["video/webm", { label: "WEBM", kind: "video" }],
  ["video/quicktime", { label: "MOV", kind: "video" }], ["video/ogg", { label: "OGV", kind: "video" }],
  ["application/pdf", { label: "PDF", kind: "pdf" }], ["text/html", { label: "HTML", kind: "html" }],
  ["text/plain", { label: "Text", kind: "text" }], ["text/csv", { label: "CSV", kind: "text" }],
  ["text/tab-separated-values", { label: "TSV", kind: "text" }], ["text/markdown", { label: "Markdown", kind: "text" }],
  ["application/json", { label: "JSON", kind: "text" }], ["application/xml", { label: "XML", kind: "text" }],
  ["text/xml", { label: "XML", kind: "text" }], ["text/css", { label: "CSS", kind: "text" }],
  ["text/javascript", { label: "JavaScript", kind: "text" }], ["application/javascript", { label: "JavaScript", kind: "text" }],
  ["application/yaml", { label: "YAML", kind: "text" }], ["text/yaml", { label: "YAML", kind: "text" }],
]);

function presentation(attachment: ChatAttachment) {
  const extension = /^(.+)\.([a-z\d]{1,12})$/i.exec(attachment.name);
  const format = MIME_FORMATS.get(attachment.mimeType ?? "");
  const label = extension ? fileTypeLabel(attachment.name) : format?.label ?? (attachment.type === "image" ? "Image" : "File");
  return { name: attachment.name, detail: formatSize(attachment.sizeBytes) ?? label };
}

function attachmentsFrom(values: unknown[]): ChatAttachment[] {
  return values.flatMap((value): ChatAttachment[] => {
    if (typeof value !== "object" || value === null || !("id" in value) || typeof value.id !== "string" || !value.id.trim() || value.id.length > 256) return [];
    const name = "name" in value && typeof value.name === "string" && value.name.trim().length ? value.name : "Attachment";
    const mime = "mimeType" in value && typeof value.mimeType === "string" && value.mimeType.length <= 256 ? value.mimeType.split(";", 1)[0].trim().toLowerCase() : "";
    const mimeType = /^[a-z\d!#$&^_.+-]+\/[a-z\d!#$&^_.+-]+$/.test(mime) ? mime : null;
    const fileKind = MIME_FORMATS.get(mimeType ?? "")?.kind ?? ("type" in value && value.type === "image" ? "image" : workspaceFileKind(name));
    const sizeBytes = "sizeBytes" in value && typeof value.sizeBytes === "number" && Number.isSafeInteger(value.sizeBytes) && value.sizeBytes >= 0 ? value.sizeBytes : null;
    return [{ id: value.id, name, type: fileKind === "image" ? "image" : "file", fileKind, mimeType, sizeBytes, previewUrl: "previewUrl" in value && typeof value.previewUrl === "string" ? value.previewUrl : undefined }];
  });
}

/** `owner`: the conversation (`view:<thread>`) or room (`room:<id>`) showing these, so its deletion takes the kept pictures. */
export function ChatAttachmentList({ attachments, align = "end", onAsk, owner, threadId }: { threadId?: string; attachments: unknown[]; align?: "start" | "end"; onAsk?: (fileName: string, text: string) => Promise<void>; owner?: string }) {
  const items = useMemo(() => attachmentsFrom(attachments), [attachments]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = items.find((item) => item.id === selectedId);
  useEffect(() => { if (selectedId && !selected) setSelectedId(null); }, [selectedId, selected]);
  const resource: { _tag: "attachment"; attachmentId: string; disposition?: "inline" } | null = selected
    ? { _tag: "attachment", attachmentId: selected.id, ...(!["file", "sheet", "doc"].includes(selected.fileKind) ? { disposition: "inline" } : {}) }
    : null;
  return <>
    <div className={clsx("chat-attachments mb-1 flex min-w-0 flex-wrap gap-1.5", align === "start" ? "justify-start" : "justify-end")}>
      {items.map((attachment) => <Attachment threadId={threadId} key={JSON.stringify([threadId, attachment.id])} attachment={attachment} owner={owner} onOpen={() => setSelectedId(attachment.id)} />)}
    </div>
    {selected && <WorkspaceResourceViewer scopeThreadId={threadId} key={selected.id} resource={resource} title={selected.name} fileKind={selected.fileKind} onClose={() => setSelectedId(null)}
      onAsk={onAsk ? (text) => onAsk(selected.name, text) : undefined} />}
  </>;
}

function Attachment({ attachment, onOpen, owner, threadId }: { threadId?: string; attachment: ChatAttachment; onOpen: () => void; owner?: string }) {
  const environmentId = threadId ? threadTarget(threadId).environmentId : undefined;
  const signs = useApp((s) => machineSigns(environmentId, s.machines));
  const [thumbnail, setThumbnail] = useState<string | null>(attachment.previewUrl ?? null);
  const [downloadState, setDownloadState] = useState<"idle" | "preparing" | "started" | "error">("idle");
  const operation = useRef<symbol | null>(null);
  /** The picture on screen: its machine starting or ceasing to sign leaves it as it is. */
  const loaded = useRef<string | null>(null);
  const loadKey = JSON.stringify([attachment.id, attachment.name, attachment.previewUrl, attachment.type, environmentId, threadId, owner]);
  useEffect(() => {
    setDownloadState("idle");
    return () => { operation.current = null; };
  }, [loadKey]);
  useEffect(() => {
    if (loaded.current === loadKey) return;
    loaded.current = null;
    let live = true;
    setThumbnail(attachment.previewUrl ?? null);
    if (attachment.type === "image" && !attachment.previewUrl) {
      assetSource(
        () => assetUrl({ _tag: "attachment", attachmentId: attachment.id, disposition: "inline" }, environmentId),
        assetKey({ _tag: "attachment", attachmentId: attachment.id }, threadId),
        { knownBytes: attachment.sizeBytes ?? undefined, owner, allowed: () => live && machineSigns(environmentId) },
      ).then((url) => {
        if (!isAssetSource(url)) throw new Error("Invalid asset response");
        if (live) { loaded.current = loadKey; setThumbnail(url); }
      }).catch(() => { if (live) setThumbnail(null); });
    }
    return () => { live = false; };
  }, [loadKey, signs]);
  const download = async () => {
    if (operation.current) return;
    const token = Symbol(); operation.current = token; setDownloadState("preparing");
    try {
      // A download is the original, signed now: a kept copy is only ever drawn, never handed out.
      const url = await assetUrl({ _tag: "attachment", attachmentId: attachment.id, disposition: "attachment" }, environmentId);
      if (operation.current !== token) return;
      if (!url.startsWith("/t3/")) throw new Error("Invalid asset response");
      const link = document.createElement("a");
      link.href = url; link.download = attachment.name; link.hidden = true;
      document.body.appendChild(link);
      try { link.click(); } finally { link.remove(); }
      operation.current = null; setDownloadState("started");
    } catch {
      if (operation.current === token) { operation.current = null; setDownloadState("error"); }
    }
  };
  const image = attachment.type === "image" && thumbnail;
  // Image attachments join their message's gallery; other files open in the resource sheet.
  const { ref, open, viewer } = useOpenImage(attachment.fileKind === "image" ? { scopeThreadId: threadId, key: `attachment:${attachment.id}`, alt: attachment.name, name: attachment.name,
    resource: { _tag: "attachment", attachmentId: attachment.id, disposition: "inline" }, download: { _tag: "attachment", attachmentId: attachment.id, disposition: "attachment" } } : null);
  const { name, detail } = presentation(attachment);
  const DownloadIcon = downloadState === "preparing" ? LoaderCircle : image ? Download : CloudDownload;
  const downloadButton = (
    <button type="button" onClick={download} disabled={downloadState === "preparing"} aria-label={`Download ${name}`} title={`Download ${name}`}
      className={clsx(
        "grid size-9 shrink-0 place-items-center rounded-full text-muted hover:text-fg hover:inset-ring hover:inset-ring-fg/60 focus-visible:outline-2 focus-visible:outline-fg disabled:opacity-50 pointer-coarse:size-11",
        image ? "absolute right-1 bottom-1 border border-line bg-elevated hover:bg-chat focus-visible:-outline-offset-4"
          : "hover:bg-hover focus-visible:outline-offset-2",
      )}>
      <DownloadIcon size={image ? 15 : 18} aria-hidden="true" className={downloadState === "preparing" ? "motion-safe:animate-spin" : undefined} />
    </button>
  );
  return <div className="min-w-0 max-w-full">
    {image ? <div className="chat-attachment relative flex min-w-0 max-w-full items-center gap-1 rounded-2xl">
      <button type="button" ref={ref} onClick={open} aria-label={`Open ${attachment.name}`} title={attachment.name} className="min-w-0 overflow-hidden rounded-2xl text-left hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent">
        <img src={thumbnail} alt={attachment.name} onError={() => { loaded.current = null; setThumbnail(null); }} className="chat-attachment-image max-h-56 max-w-[260px] rounded-2xl border border-line object-cover" />
      </button>
      {downloadButton}
    </div>
      : <FileCard name={name} detail={detail} kind={fileGlyphKind(attachment.name)} onOpen={attachment.fileKind === "image" ? open : onOpen} buttonRef={ref}>
        {downloadButton}
      </FileCard>}
    {downloadState === "error" && <p role="alert" className="px-2 pt-1 text-[12px] text-muted">Couldn't download. Try again.</p>}
    {viewer}
    <span role="status" className="sr-only">{downloadState === "started" ? "Download started." : downloadState === "preparing" ? "Preparing download…" : ""}</span>
  </div>;
}

type AttachmentActions = {
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
  onAnnotate?: (id: string, file: File) => void | Promise<void>;
};

export function PendingAttachments({ items, ...actions }: { items: PendingFile[] } & AttachmentActions) {
  if (items.length === 0) return null;
  return (
    <div className="composer-pending scroll-thin flex max-h-40 flex-wrap items-center gap-3 overflow-y-auto px-3 pt-3 pb-2">
      {items.map(item => <PendingAttachment key={item.attachment.id} {...item} {...actions} />)}
    </div>
  );
}

function PendingAttachment({ attachment: a, state, progress = 0, onRemove, onRetry, onAnnotate }: PendingFile & AttachmentActions) {
  const t = useT();
  // A draft restored after a reload or a room switch keeps only metadata: sign the uploaded picture again.
  const restored = a.type === "image" && !a.previewUrl && state === "ready";
  const signs = useApp((s) => machineSigns(a.environmentId, s.machines));
  const [signed, setSigned] = useState<string | null>(null);
  const [annotating, setAnnotating] = useState(false);
  useEffect(() => {
    if (!restored) return;
    let live = true;
    assetUrl({ _tag: "attachment", attachmentId: a.id, disposition: "inline" }, a.environmentId)
      .then((url) => { if (live && isAssetSource(url)) setSigned(url); }).catch(() => {});
    return () => { live = false; };
  }, [a.id, a.environmentId, restored, signs]);
  const preview = a.previewUrl ?? signed ?? undefined;
  const canAnnotate = a.type === "image" && state === "ready" && Boolean(preview) && Boolean(onAnnotate);
  return (
    <div className="chat-pending-attachment group relative flex max-w-full items-center gap-2 rounded-xl bg-card">
      {preview && <img src={preview} alt={a.name} onError={() => setSigned(null)} className="size-14 shrink-0 rounded-xl object-cover" />}
      {(!preview || state !== "ready") && (
        <div className="flex min-h-14 min-w-0 flex-col justify-center gap-1 py-1 pl-2 text-[12px]">
          <div className="flex min-w-0 items-center gap-1.5">
            {!preview && <FileText size={14} className="shrink-0" />}
            <span className="max-w-[140px] truncate" title={a.name}>{a.name}</span>
          </div>
          {state === "uploading" && (
            <div className="flex items-center gap-2 text-[12px] text-fg tabular-nums">
              <progress max={100} value={progress} aria-label={t("chat.attachments.uploading") + " " + a.name} className="h-1.5 w-20 min-w-0 accent-current" />
              {progress}%
            </div>
          )}
          {state === "failed" && (
            <div role="alert" className="flex flex-wrap items-center gap-x-2 text-fg">
              <span>{t("chat.attachments.failed")}</span>
              <button type="button" className="font-medium underline" aria-label={t("common.retry") + " " + a.name} onClick={() => onRetry(a.id)}>{t("common.retry")}</button>
            </div>
          )}
          {(state === "queued" || state === "offline" || state === "waiting-retry") && (
            <span role="status" className="text-fg">{state === "queued" ? t("common.waiting") : state === "offline" ? t("common.offline") : t("chat.emptyTurn.retrying")}</span>
          )}
        </div>
      )}
      <button type="button" onClick={() => onRemove(a.id)} className="composer-remove-attachment absolute grid size-5 place-items-center rounded-full bg-pill text-pill-fg" aria-label={t("chat.attachments.remove", { name: a.name })} title={t("chat.attachments.remove", { name: a.name })}>
        <X size={15} />
      </button>
      {canAnnotate && (
        <button
          type="button"
          onClick={() => setAnnotating(true)}
          className="composer-annotate-attachment absolute bottom-0 left-0 grid size-5 place-items-center rounded-full border border-line bg-elevated text-fg shadow-xs hover:bg-hover"
          aria-label={`Annotate ${a.name}`}
          title="Annotate"
        >
          <Pencil size={10} aria-hidden="true" />
        </button>
      )}
      {annotating && preview && onAnnotate && (
        <ImageAnnotatorModal
          onFail={() => { setAnnotating(false); toast(t("chat.needsConnection")); }}
          open
          image={preview}
          fileName={a.name}
          onClose={() => setAnnotating(false)}
          onSave={async ({ file }) => {
            setAnnotating(false);
            await onAnnotate(a.id, file);
          }}
        />
      )}
    </div>
  );
}
