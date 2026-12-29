import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { FileText, Globe, Image, Video, PanelsTopLeft, Library as LibraryIcon, Search } from "lucide-react";
import clsx from "clsx";
import { useT } from "../i18n";
import { botMainThreadKey } from "../lib/botThreads";
import { signsFiles, useApp, watchThread } from "../store";
import { botLibraryDir, conversationLibrary, filterLibraryEntries, libraryAge, libraryGroups, mergeLibraryEntries, workspaceListingEntries, type LibraryEntry } from "../lib/library";
import { listLibraryFiles, isLibraryPage } from "../lib/librarySearch";
import { workspaceFileKind } from "../lib/workspaceLinks";
import { workspaceClient } from "../lib/workspaceTransport";
import { workspaceAssetUrl } from "../lib/workspaceAssets";
import { WorkspaceResourceViewer } from "./WorkspaceResource";
import type { Bot } from "../lib/types";
import { EmptyState } from "./EmptyState";

const LIBRARY_FILTERS = ["All", "Pages", "Media", "Links", "Files"];

export function Library({ bot }: { bot: Bot }) {
  const mainKey = botMainThreadKey(bot);
  const t = useT();
  const [filter, setFilter] = useState("All");
  const [query, setQuery] = useState("");
  const [files, setFiles] = useState<LibraryEntry[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [opened, setOpened] = useState<Exclude<LibraryEntry, { kind: "link" }> | null>(null);
  const [error, setError] = useState(false);
  const ids = useId();
  const data = useApp((s) => mainKey ? s.threadData[mainKey] : undefined);
  useEffect(() => { try { workspaceClient(mainKey); return mainKey ? watchThread(mainKey, false) : undefined; } catch { return undefined; } }, [mainKey]);
  useEffect(() => {
    setFiles(null); setError(false);
    let live = true;
    const workspace = { workspaceRoot: bot.workspaceRoot, threadId: mainKey, libraryDir: botLibraryDir(bot) };
    Promise.resolve().then(() => listLibraryFiles(workspace)).then((result) => {
      const entries = workspaceListingEntries(result, workspace);
      if (live) setFiles(entries);
    }).catch(() => { if (live) { setError(true); setFiles([]); } });
    return () => { live = false; };
  }, [bot.workspaceRoot, mainKey, bot.adopted, attempt]);
  useEffect(() => { setOpened(null); }, [bot.workspaceRoot, mainKey]);
  const items = useMemo(() => conversationLibrary(Object.values(data?.items ?? {}), { workspaceRoot: bot.workspaceRoot, threadId: mainKey, libraryDir: botLibraryDir(bot) }), [data?.items, bot.workspaceRoot, mainKey, bot.adopted]);
  const source = mergeLibraryEntries(items, files ?? []);
  const needle = query.trim().toLowerCase();
  const visible = filterLibraryEntries(source, filter).filter((item) => !needle || `${item.title} ${item.detail}`.toLowerCase().includes(needle));
  // A tablist is one tab stop: arrow keys, Home and End move between the filters (as in Details).
  const onFilterKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = LIBRARY_FILTERS.length - 1;
    const next = event.key === "ArrowRight" ? (index === last ? 0 : index + 1) : event.key === "ArrowLeft" ? (index === 0 ? last : index - 1) : event.key === "Home" ? 0 : event.key === "End" ? last : null;
    if (next === null) return;
    event.preventDefault();
    setFilter(LIBRARY_FILTERS[next]);
    (event.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
  };
  return <div className="library-view">
    <label className="library-search mb-2.5 flex h-9 items-center gap-2 rounded-[10px] border border-line bg-card px-2.5 text-[13px] text-muted focus-within:border-line-strong">
      <Search size={14} aria-hidden="true" className="shrink-0 opacity-70" />
      <input
        type="search"
        aria-label={t("chat.library.search")}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Escape" && query) { e.stopPropagation(); setQuery(""); } }}
        placeholder={t("common.search")}
        className="min-w-0 flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-faint"
      />
    </label>
    <div className="library-filters mb-5 flex gap-2" role="tablist" aria-label="Library filters">{LIBRARY_FILTERS.map((name, index) => <button key={name} id={`${ids}-tab-${name}`} type="button" role="tab" aria-selected={filter === name} aria-controls={`${ids}-panel`} tabIndex={filter === name ? 0 : -1} onClick={() => setFilter(name)} onKeyDown={(event) => onFilterKeyDown(event, index)} className={clsx("shrink-0 rounded-full px-3 py-2 text-[14px]", filter === name ? "bg-pill text-pill-fg" : "bg-active text-fg")}>{name}</button>)}</div>
    <div role="tabpanel" id={`${ids}-panel`} aria-labelledby={`${ids}-tab-${filter}`} tabIndex={visible.length ? undefined : 0}>
    {libraryGroups(visible).map(group => <section key={group.label} className="library-time-group">
      {group.label && <h3 className="mb-2 px-4 text-[14px] font-normal text-faint">{group.label}</h3>}
      <div className="library-list overflow-hidden rounded-[20px] bg-card">
        {group.entries.map((item) => {
          const age = libraryAge(item.at);
          const content = <><span className="grid size-6 shrink-0 place-items-center text-muted">{isLibraryPage(item) ? <PanelsTopLeft size={20} /> : item.kind === "link" ? <Globe size={20} /> : item.kind === "media" ? <LibraryThumbnail item={item} threadId={mainKey} /> : <FileText size={20} />}</span><span className="min-w-0 flex-1"><span className="block truncate text-[14px]">{item.title}</span><span className="mt-1 block truncate text-[12px] text-muted">{isLibraryPage(item) ? <><span>Canvas</span>{" · "}<span>Private</span></> : item.detail === "Workspace file" ? "File" : item.detail}{item.kind !== "link" && age && ` · ${age}`}</span></span></>;
          const row = "library-row flex w-full items-center gap-3 border-b border-line px-4 py-4 text-left transition-colors last:border-0 hover:bg-hover";
          return item.kind === "link" ? <a key={item.id} className={row} href={item.href} target="_blank" rel="noreferrer">{content}</a> : <button key={item.id} className={row} onClick={() => setOpened(item)}>{content}</button>;
        })}
      </div>
    </section>)}
    {files === null ? <div className="py-6 text-center text-[13px] text-muted">{t("common.loading")}</div> : !visible.length ? (
      <EmptyState role="status" icon={needle ? Search : LibraryIcon} className="py-10">
        {needle ? t("chat.library.noMatches", { query: query.trim() }) : filter === "All" ? `Files and Pages shared with ${bot.name} appear here.` : `No ${filter.toLowerCase()} yet.`}
      </EmptyState>
    ) : null}
    {error && <p role="status" className="mt-3 text-[13px] text-muted">Couldn't load workspace files. Conversation links and attachments are still available. <button className="underline" onClick={() => setAttempt((value) => value + 1)}>Retry</button></p>}
    </div>
    {opened && <WorkspaceResourceViewer scopeThreadId={mainKey} resource={opened.resource} title={opened.title} fileKind={opened.kind === "media" ? opened.detail === "Video" ? "video" : "image" : undefined} onClose={() => setOpened(null)} />}
  </div>;
}

function LibraryThumbnail({ item, threadId }: { item: Exclude<LibraryEntry, { kind: "link" }>; threadId: string | null }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const resourceKey = JSON.stringify(item.resource);
  const video = item.detail === "Video" || workspaceFileKind(item.title) === "video";
  const signs = useApp((s) => signsFiles(threadId, s.machines));
  /** The thumbnail on screen: its machine starting or ceasing to sign leaves it as it is. */
  const loaded = useRef<string | null>(null);
  const loadKey = `${threadId}:${resourceKey}`;
  useEffect(() => {
    if (loaded.current === loadKey) return;
    loaded.current = null;
    let live = true;
    setUrl(null); setFailed(false);
    void workspaceAssetUrl(item.resource, threadId).then(url => { if (live) { loaded.current = loadKey; setUrl(url); } }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [loadKey, signs]);
  if (!url || failed) return video ? <Video size={20} /> : <Image size={20} />;
  const props = { src: url, className: "size-6 rounded-md object-cover", onError: () => { loaded.current = null; setFailed(true); } };
  return video ? <video {...props} muted playsInline preload="metadata" aria-hidden="true" /> : <img {...props} alt="" loading="lazy" />;
}
