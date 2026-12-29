import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, FileText, Image as ImageIcon, Search, TriangleAlert } from "lucide-react";
import clsx from "clsx";
import { Avatar } from "./Avatar";
import { FannedThumbnails, type FannedThumbnailItem } from "./FannedThumbnails";
import { Modal, Pill, Spinner } from "./ui";
import { openDialog, toast, useApp } from "../store";
import { comparePinnedBots } from "../lib/botRoles";
import { readShareRecipients, recentShareBots, rememberShareRecipient } from "../lib/shareRecent";
import { sendShare, type ShareProgress } from "../lib/shareSend";
import {
  browserShareStorage, discardShare, formatShareSize, readShare, safeShareLink, shareBase, shareFileIssue, shareMessage,
  type ShareFileMeta, type SharePayload,
} from "../lib/shareTarget";
import type { Bot } from "../lib/types";
import "./share-sheet.css";

type ShareState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "unavailable" }
  | { status: "ready"; payload: SharePayload; files: (File | null)[] };

const NOTE_LIMIT = 2_000;

/**
 * "Share to a Bot": what another app shared, the recent Bots, every other Bot, then Send.
 * Sending posts a separate message, so the chosen Bot's own composer draft is left alone.
 */
export function ShareDialog({ shareId }: { shareId: string }) {
  const bots = useApp((s) => s.bots);
  const threads = useApp((s) => s.threads);
  const [share, setShare] = useState<ShareState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [choice, setChoice] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const busy = useRef(false);
  const progress = useRef<ShareProgress | null>(null);
  const recipients = useMemo(() => readShareRecipients(), []);
  const recent = useMemo(() => recentShareBots({ bots, threads, recipients }), [bots, threads, recipients]);
  const available = useMemo(() => Object.values(bots)
    .filter((bot) => !bot.hidden)
    .sort((a, b) => comparePinnedBots(a, b) || a.name.localeCompare(b.name)), [bots]);
  const matches = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return available;
    return available.filter((bot) => `${bot.name} ${bot.label ?? ""} ${bot.section ?? ""}`.toLocaleLowerCase().includes(needle));
  }, [available, query]);
  const chosen = available.find((bot) => bot.slug === choice) ?? null;
  const noteId = useId();

  useEffect(() => {
    let live = true;
    setShare({ status: "loading" });
    readShare(browserShareStorage(), shareBase(location.href), shareId).then(
      (result) => {
        if (live) setShare(result.state === "ready" ? { status: "ready", payload: result.payload, files: result.files } : { status: "unavailable" });
      },
      () => { if (live) setShare({ status: "error" }); },
    );
    return () => { live = false; };
  }, [shareId, attempt]);

  useEffect(() => {
    // A different Bot may be on a different machine: its uploads cannot be reused.
    progress.current = share.status === "ready"
      ? { files: share.files.filter((file): file is File => file !== null), uploaded: [], next: 0 }
      : null;
  }, [share, choice]);

  // The Bot shared to last comes first; with no history, the Bot used last. One Bot is preselected.
  useEffect(() => {
    setChoice((current) => {
      if (current && available.some((bot) => bot.slug === current)) return current;
      return recent[0]?.slug ?? (available.length === 1 ? available[0].slug : null);
    });
  }, [available, recent]);

  const close = () => { if (!busy.current) openDialog(null); };
  const files = share.status === "ready" ? share.files : [];
  const sendable = files.filter((file): file is File => file !== null);
  const text = share.status === "ready" ? shareMessage(share.payload, note) : "";
  const canSend = !!chosen && !sending && (text.trim().length > 0 || sendable.length > 0);

  const send = async () => {
    if (busy.current || !chosen || share.status !== "ready") return;
    busy.current = true;
    setSending(true);
    setError("");
    const queued = useApp.getState().offline || (typeof navigator !== "undefined" && navigator.onLine === false);
    const state = progress.current ?? { files: sendable, uploaded: [], next: 0 };
    progress.current = state;
    try {
      await sendShare({ bot: chosen, payload: share.payload, note, messageId: share.payload.id, progress: state });
      rememberShareRecipient(chosen.slug);
      await discardShare(browserShareStorage(), shareBase(location.href), share.payload.id).catch(() => {});
      toast(queued ? `Queued for ${chosen.name}` : `Shared to ${chosen.name}`);
      openDialog(null);
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : "Couldn't send this. Try again.");
    } finally {
      busy.current = false;
      setSending(false);
    }
  };

  const row = (bot: Bot, compact = false) => (
    <button
      key={bot.slug}
      type="button"
      aria-pressed={choice === bot.slug}
      disabled={sending}
      onClick={() => setChoice(bot.slug)}
      className="share-bot-row"
    >
      <Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={compact ? 30 : 28} state="idle" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14px] text-fg">{bot.name}</span>
        {bot.label && bot.label !== bot.name ? <span className="block truncate text-[12px] text-muted">{bot.label}</span> : null}
      </span>
      {choice === bot.slug && <Check size={16} aria-hidden="true" className="shrink-0 text-fg" />}
    </button>
  );

  return (
    <Modal title="Share to a Bot" onClose={close} className="share-sheet">
      <div className="share-body">
        {share.status === "loading" && <div role="status" className="grid place-items-center py-10 text-[13px] text-muted"><Spinner size={18} /></div>}
        {share.status === "unavailable" && <p role="status" className="py-8 text-center text-[13.5px] text-muted">This share is no longer available.</p>}
        {share.status === "error" && <div className="grid place-items-center gap-3 py-8 text-center">
          <p role="alert" className="text-[13.5px] text-muted">Couldn't open this share.</p>
          <Pill variant="soft" onClick={() => setAttempt((value) => value + 1)}>Try again</Pill>
        </div>}
        {share.status === "ready" && <>
          <SharePreview payload={share.payload} files={share.files} />
          {!query.trim() && recent.length > 0 && <section className="share-section">
            <h2 className="share-section-title">Recent</h2>
            <div role="group" aria-label="Recent Bots" className="space-y-1">{recent.map((bot) => row(bot, true))}</div>
          </section>}
          <section className="share-section">
            <h2 className="share-section-title">All Bots</h2>
            {available.length === 0 ? <div className="grid place-items-center gap-3 py-6 text-center">
              <p className="text-[13.5px] text-muted">No Bots yet. Make a Bot, then share to it.</p>
              <Pill variant="soft" onClick={() => openDialog("new-bot")}>Create a Bot</Pill>
            </div> : <>
              <div className="share-search">
                <Search size={16} aria-hidden="true" />
                <input type="search" aria-label="Search Bots" placeholder="Search Bots" value={query} onChange={(event) => setQuery(event.target.value)} disabled={sending} />
              </div>
              {matches.length === 0
                ? <p role="status" className="py-4 text-center text-[13px] text-muted">No Bots match</p>
                : <div role="group" aria-label="All Bots" className="mt-1 space-y-1">{matches.map((bot) => row(bot))}</div>}
            </>}
          </section>
          {error && <p role="alert" className="share-error">{error}</p>}
        </>}
      </div>
      {share.status === "ready" && available.length > 0 && <div className="share-footer">
        <label htmlFor={noteId} className="sr-only">Add a note</label>
        <textarea
          id={noteId}
          aria-label="Add a note"
          className="share-note"
          placeholder="Add a note"
          rows={2}
          maxLength={NOTE_LIMIT}
          value={note}
          disabled={sending}
          onChange={(event) => setNote(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void send(); } }}
        />
        <Pill className="share-send" onClick={send} disabled={!canSend} aria-busy={sending || undefined}>
          {sending && <Spinner />}
          {chosen ? `Send to ${chosen.name}` : "Send"}
        </Pill>
      </div>}
    </Modal>
  );
}

function SharePreview({ payload, files }: { payload: SharePayload; files: (File | null)[] }) {
  const link = payload.url ? safeShareLink(payload.url) : null;
  const fannedItems = useMemo<FannedThumbnailItem[]>(() => {
    if (payload.files.length <= 1) return [];
    return payload.files.map((meta, index) => {
      const blob = files[index];
      const previewUrl = blob && meta.mimeType.startsWith("image/") && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(blob)
        : null;
      return {
        id: `${index}:${meta.name}`,
        name: meta.name,
        mimeType: meta.mimeType,
        previewUrl,
        status: issueFor(meta, blob) ? "failed" : "completed",
      };
    });
  }, [payload.files, files]);
  useEffect(() => () => {
    if (typeof URL.revokeObjectURL !== "function") return;
    for (const item of fannedItems) {
      if (item.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(item.previewUrl);
    }
  }, [fannedItems]);
  return (
    <div className="share-preview">
      {payload.title && <div className="text-[14px] leading-5 font-medium break-words text-fg">{payload.title}</div>}
      {payload.text && <p className="mt-1 line-clamp-4 text-[13px] leading-5 whitespace-pre-wrap break-words text-fg">{payload.text}</p>}
      {payload.url && (link
        ? <a className="share-link mt-1 block text-[12.5px]" href={link} target="_blank" rel="noopener noreferrer">{payload.url}</a>
        : <p className="mt-1 text-[12.5px] break-all text-muted">{payload.url}</p>)}
      {fannedItems.length > 1 && <FannedThumbnails items={fannedItems} className="mt-3" />}
      {payload.files.length > 0 && <ul aria-label="Shared files" className="mt-3 space-y-2">
        {payload.files.map((file, index) => <li key={index} className="share-file">
          {file.mimeType.startsWith("image/") ? <ImageIcon size={16} aria-hidden="true" className="share-file-icon" /> : <FileText size={16} aria-hidden="true" className="share-file-icon" />}
          <span className="min-w-0 flex-1">
            <span className={clsx("block truncate text-[13px]", issueFor(file, files[index]) ? "text-muted" : "text-fg")}>{file.name}</span>
            <span className="block text-[11.5px] text-muted">{formatShareSize(file.size)}</span>
          </span>
          {issueFor(file, files[index]) && <span className="share-file-issue">
            <TriangleAlert size={12} aria-hidden="true" />
            {issueFor(file, files[index])}
          </span>}
        </li>)}
      </ul>}
    </div>
  );
}

function issueFor(file: ShareFileMeta, blob: File | null | undefined): string | null {
  return shareFileIssue(file) ?? (blob ? null : "Couldn't read this file");
}
