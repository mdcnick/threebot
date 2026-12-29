import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { ArrowLeft, Check, CircleAlert, Eye, Hand, Monitor, MonitorOff, MousePointer2, Pin, PinOff, Plus, Scan, X, ZoomIn } from "lucide-react";
import { Avatar } from "./Avatar";
import { ActivityAvatar } from "./ActivityAvatar";
import { IconButton, Spinner } from "./ui";
import { useT } from "../i18n";
import { botMainThreadKey, botStatus, openDialog, useApp } from "../store";
import { closeBrowser, openBrowser } from "../lib/previewApi";
import { dockComputer, followTab, markComputerOpened, rememberComputerTab, setComputerZoom, useComputerDock } from "../lib/computerDock";
import { asksForTakeover, requestQuestions } from "../lib/runtimeRequests";
import { threadTarget } from "../lib/t3";
import type { Bot } from "../lib/types";

import { ComputerNotice, ComputerScreen, useBrowser, useDesktop, type ComputerControl, type ComputerFeed } from "./Computer";
import { computerFitsBesideChat } from "./ComputerDock";
import "./Computer.css";

/** The full-page computer view, backed by T3's browser. On a wide screen it docks beside chat instead. */
export function ComputerOverlay({ slug }: { slug: string }) {
  const bot = useApp(s => s.bots[slug]);
  const selected = useApp(s => s.selected === slug ? s.selectedThreadId : null);
  const threadId = selected ?? (bot && botMainThreadKey(bot));
  const desktop = useDesktop();
  // Decided once, before paint: beside the chat when it has room, full screen otherwise.
  const [docked] = useState(() => !desktop && computerFitsBesideChat(slug));
  useLayoutEffect(() => {
    // A repeat open on desktop resolves to the same dock. Leave its stream and control intact.
    if (docked) { dockComputer(slug); openDialog(null); return; }
    // A full-screen viewer keeps sole ownership even if the window widens.
    useComputerDock.setState({ fullScreen: slug });
    return () => useComputerDock.setState({ fullScreen: null });
  }, [docked, slug]);
  if (docked) return null;
  if (bot && desktop) return <DesktopView bot={bot} url={desktop.url} />;
  if (!bot || !threadId) return null;
  // A changed conversation remounts all local ownership and panel state.
  return <ComputerView key={`${slug}:${threadId}`} bot={bot} threadId={threadId} variant="full" />;
}

/**
 * One browser view for both presentations. "full" is the modal viewer (phones, narrow windows);
 * "dock" sits beside chat and never takes focus, traps it, or forwards a key it wasn't given.
 */
export function ComputerView({ bot, threadId, variant, actions }: { bot: Bot; threadId: string; variant: "full" | "dock"; actions?: ReactNode }) {
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  const controlButton = useRef<HTMLButtonElement>(null);
  const focusInside = useRef(false);
  const full = variant === "full";
  const { state, refresh } = useBrowser(threadId);
  const zoom = useComputerDock(s => s.zoom);
  const [memory] = useState(() => useComputerDock.getState().tabs[threadId]);
  const [pinnedId, setPinnedId] = useState<string | null>(memory?.pinned ? memory.tabId : null);
  const [followedId, setFollowedId] = useState<string | null>(memory?.tabId ?? null);
  const [heldId, setHeldId] = useState<string | null>(null);
  const followed = useRef<{ tabId: string | null; signatures: ReadonlyMap<string, string> | null }>({ tabId: memory?.tabId ?? null, signatures: null });
  const [controlTarget, setControlTarget] = useState<string | null>(null);
  const [ownership, setOwnership] = useState<ComputerControl | null>(null);
  const [feed, setFeed] = useState<ComputerFeed>("connecting");
  // Only a pending takeover question in this conversation warrants prompting for control.
  const takeover = useApp(s => {
    const request = s.threads[threadId]?.pendingRuntimeRequest;
    if (request?.kind !== "user_input" || !request.blocking) return false;
    const data = s.threadData[threadId];
    const item = Object.values(data?.items ?? {}).find(item => item.type === "user_input_request" && item.requestId === request.id);
    return requestQuestions(item?.questions).some(asksForTakeover);
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = useApp(s => botStatus(bot, s));
  const index = state.kind === "loading" ? null : state.index;
  const tabs = index?.tabs.filter(tab => tab.runtime === "server") ?? [];
  const byId = (id: string | null) => id ? tabs.find(tab => tab.tabId === id) : undefined;
  // In control, the view holds its tab; otherwise a pinned tab, else the one the Bot is using.
  const tab = byId(heldId) ?? byId(pinnedId) ?? byId(followedId) ?? tabs.at(-1);
  const pinned = !!tab && tab.tabId === pinnedId;
  const streamKey = tab ? JSON.stringify([threadId, index?.serverEpoch, tab.tabId, tab.profileId]) : null;
  const control = streamKey !== null && controlTarget === streamKey && state.kind === "ready";
  const controlling = control && ownership?.canOperate === true && ownership.controller === "you";
  const close = () => openDialog(null);
  const returnControl = () => { setControlTarget(null); setOwnership(null); setHeldId(null); };
  useEffect(() => { markComputerOpened(bot.slug); }, [bot.slug]);
  useEffect(() => {
    if (!index) return;
    const next = followTab(index.tabs.filter(tab => tab.runtime === "server"), followed.current.signatures, followed.current.tabId);
    followed.current = next;
    setFollowedId(next.tabId);
    if (pinnedId && !index.tabs.some(tab => tab.tabId === pinnedId)) setPinnedId(null);
  }, [index]);
  useEffect(() => { if (tab) rememberComputerTab(threadId, { tabId: tab.tabId, pinned }); }, [threadId, tab?.tabId, pinned]);
  useEffect(() => { setControlTarget(null); setOwnership(null); setHeldId(null); }, [streamKey, state.kind]);
  // The server can transfer control without closing our socket. A disappearing field
  // should return focus to the control button, but never take it from chat.
  useEffect(() => {
    if (controlling || !focusInside.current) return;
    const active = document.activeElement;
    if (!active || active === document.body) controlButton.current?.focus({ preventScroll: true });
  }, [control, controlling]);
  useEffect(() => {
    if (!full) return;
    const previous = document.activeElement;
    const target = root.current;
    const buttons = () => Array.from(target?.querySelectorAll<HTMLElement>('button, input, textarea, select, [tabindex="0"]') ?? []).filter(element => !element.matches(':disabled, [hidden]'));
    buttons()[0]?.focus({ preventScroll: true });
    const trap = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      // While controlling the page, Tab on the streamed image belongs to it.
      if (document.activeElement?.matches('img[tabindex="0"]') && target?.contains(document.activeElement)) return;
      const list = buttons(), first = list[0], last = list.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && (document.activeElement === first || !target?.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !target?.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", trap);
    return () => { window.removeEventListener("keydown", trap); if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true }); };
  }, [full]);
  useEffect(() => {
    if (!full) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || control) return;
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [control, full]);
  const open = async () => {
    if (pending) return;
    setPending(true); setError(null); returnControl();
    try {
      const opened = await openBrowser(threadId, tab?.profileId ?? undefined);
      setPinnedId(opened.tabId);
      await refresh();
    } catch (err) { setError(err instanceof Error && err.message ? err.message : t("computer.openFailed")); }
    finally { setPending(false); }
  };
  const closeTab = async () => {
    if (!tab || pending) return;
    setPending(true); setError(null); returnControl();
    try { await closeBrowser(threadId, tab.tabId); await refresh(); }
    catch (err) { setError(err instanceof Error && err.message ? err.message : t("computer.closeTabFailed")); }
    finally { setPending(false); }
  };
  const disconnected = state.kind === "error" || feed === "error" || feed === "gone";
  const needsYou = !control && !disconnected && takeover && ownership?.controller !== "another-viewer";
  const statusText = controlling ? t("computer.youControl")
    : disconnected ? t("common.disconnected")
    : control && ownership?.canOperate === false ? t("computer.readOnly")
    : ownership?.controller === "another-viewer" ? t("computer.anotherViewer")
    : control ? t("computer.requesting")
    : needsYou ? t("nav.needsYou")
    : feed === "live" ? `${t("computer.watching")} · ${t("common.live")}`
    : feed === "paused" ? t("common.paused")
    : feed === "reconnecting" ? t("computer.reconnecting") : t("common.connecting");
  const StatusIcon = controlling ? MousePointer2 : needsYou || disconnected ? CircleAlert : Eye;
  const detail = pinned ? t("computer.pinned") : control ? null : t("computer.following", { name: bot.name });
  const linked = !!threadTarget(threadId).environmentId;
  const avatar = controlling
    ? <Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={full ? 28 : 22} state="waiting" />
    : <ActivityAvatar threadId={threadId} status={status} shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={full ? 28 : 22} />;
  const openButton = <button type="button" className="computer-primary" onClick={() => void open()} disabled={pending || state.kind !== "ready"}>
    {pending ? <Spinner size={14} /> : <Plus size={16} aria-hidden="true" />}
    {pending ? t("computer.opening") : tab ? t("computer.openTab") : t("computer.openBrowser")}
  </button>;
  const retry = <button type="button" className="computer-primary" onClick={() => void refresh()}>{t("computer.retry")}</button>;
  const label = full ? t("computer.dialogLabel", { name: bot.name }) : t("computer.panelLabel", { name: bot.name });
  return <div ref={root} role={full ? "dialog" : "region"} aria-modal={full || undefined} aria-label={label}
    data-controlling={controlling || undefined} data-needs-you={needsYou || undefined}
    onFocusCapture={() => { focusInside.current = true; }}
    onBlurCapture={event => { if (event.relatedTarget instanceof Node && !root.current?.contains(event.relatedTarget)) focusInside.current = false; }}
    className={clsx("computer-view flex flex-col", full ? "computer-fullscreen fixed inset-0 z-50" : "min-h-0 flex-1")}
    style={full ? { paddingTop: "env(safe-area-inset-top)", paddingRight: "env(safe-area-inset-right)", paddingBottom: "env(safe-area-inset-bottom)", paddingLeft: "env(safe-area-inset-left)" } : undefined}>
    <header className="computer-toolbar flex shrink-0 items-center gap-1 px-2 py-1.5">
      {full && <button type="button" aria-label={t("computer.backToChat")} onClick={close} className="computer-nav-button"><ArrowLeft size={23} /></button>}
      {avatar}
      <span className="mx-1 min-w-0 flex-1 truncate text-[15px] font-medium">{bot.name}</span>
      {tab && <IconButton aria-label={t("computer.actualSize")} aria-pressed={zoom === "actual"} title={zoom === "actual" ? t("computer.fit") : t("computer.actualSize")} onClick={() => setComputerZoom(zoom === "actual" ? "fit" : "actual")}>{zoom === "actual" ? <Scan size={16} /> : <ZoomIn size={16} />}</IconButton>}
      {actions}
    </header>
    {tab && <div className="flex shrink-0 items-center gap-1 px-2 pb-2">
      <IconButton aria-label={t("computer.pinTab")} aria-pressed={pinned} title={pinned ? t("computer.followBot", { name: bot.name }) : t("computer.pinTab")} onClick={() => setPinnedId(pinned ? null : tab.tabId)}>{pinned ? <PinOff size={16} /> : <Pin size={16} />}</IconButton>
      <select title={tab.url || tab.title} aria-label={t("computer.tabs")} value={tab.tabId} onChange={event => { returnControl(); setPinnedId(event.target.value); }} className="computer-field min-w-0 flex-1 truncate px-2 text-[13px]">
        {tabs.map(tab => <option key={tab.tabId} value={tab.tabId}>{tab.title || tab.url || t("computer.newTab")}{tab.title && tab.url && tab.title !== tab.url ? ` · ${tab.url}` : ""} · {profileName(t, tab.profileId)}</option>)}
      </select>
      <IconButton aria-label={t("computer.openTab")} disabled={pending || state.kind !== "ready"} onClick={() => void open()}><Plus size={18} /></IconButton>
      <IconButton aria-label={t("computer.closeTab")} disabled={pending || state.kind !== "ready"} onClick={() => void closeTab()}><X size={18} /></IconButton>
    </div>}
    <div className="computer-content relative flex flex-1 flex-col">
      {state.kind === "loading" ? <ComputerNotice icon={<Spinner size={22} />} title={t("computer.checking")} /> : tab ? <>
        {state.kind === "error" && <div role="alert" className="computer-message">{state.message || t("computer.unavailable")}{retry}</div>}
        {error && <p role="alert" className="computer-message">{error}</p>}
        {tab.status === "Loading" && <div className="computer-loading-bar"><span className="sr-only" role="status">{t("computer.loadingPage")}</span></div>}
        {tab.error && <p role="status" className="computer-message">{tab.download ? t("computer.downloadStarted", { file: tab.download.fileName }) : t("computer.pageFailed", { error: tab.error })}</p>}
        <ComputerScreen key={streamKey} threadId={threadId} tabId={tab.tabId} url={tab.url}
          interactive={control} zoom={zoom} zoomFactor={tab.zoomFactor} keyboardPanel={full || coarsePointer()}
          onControl={setOwnership} onFeed={setFeed} closedAction={openButton} className="min-h-0 flex-1" />
      </> : state.kind === "error" ? (
        <ComputerNotice error icon={<MonitorOff size={28} />} title={t("computer.unavailable")} detail={state.message}>{retry}</ComputerNotice>
      ) : (
        <ComputerNotice icon={<Monitor size={28} />} error={!!error} title={error ?? t("computer.noTabs")}
          detail={index?.tabs.some(tab => tab.runtime !== "server") ? t("computer.desktopBrowserHint") : t("computer.openHint")}>
          {openButton}
        </ComputerNotice>
      )}
    </div>
    {tab && <footer className="computer-footer flex shrink-0 items-center justify-between gap-2 px-3 py-2.5">
      <div className="min-w-0 text-[12px]">
        <span role="status" className="computer-status">
          <StatusIcon size={14} aria-hidden="true" />{statusText}
        </span>
        <span className="computer-secondary mt-1 block truncate">{[detail, profileName(t, tab.profileId), linked ? t("computer.linkedEnvironment") : null].filter(Boolean).join(" · ")}</span>
      </div>
      {/* One button that changes meaning keeps focus where it was across take and hand back. */}
      <button ref={controlButton} type="button" onClick={() => { if (control) returnControl(); else { setOwnership(null); setHeldId(tab.tabId); setControlTarget(streamKey); } }} disabled={!control && (disconnected || pending)} className="computer-primary">
        {control ? <Check size={16} /> : <Hand size={16} />}{control ? controlling ? t("computer.handBack") : t("computer.cancel") : t("computer.takeControl")}
      </button>
    </footer>}
  </div>;
}

const coarsePointer = () => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

function profileName(t: ReturnType<typeof useT>, profileId: string | null) {
  return profileId === null ? t("computer.profileUnknown") : profileId === "default" ? t("computer.profileDefault") : profileId === "incognito" ? t("computer.profileIncognito") : t("computer.profileNamed", { profile: profileId });
}

/** The full-page remote desktop. Its own page (noVNC, say) handles watching and control. */
function DesktopView({ bot, url }: { bot: Bot; url: string }) {
  const t = useT();
  const status = useApp(s => botStatus(bot, s));
  const close = () => openDialog(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return <div role="dialog" aria-modal="true" aria-label={t("computer.desktopLabel", { name: bot.name })} className="computer-view computer-fullscreen fixed inset-0 z-50 flex flex-col" style={{ paddingTop: "env(safe-area-inset-top)", paddingRight: "env(safe-area-inset-right)", paddingBottom: "env(safe-area-inset-bottom)", paddingLeft: "env(safe-area-inset-left)" }}>
    <header className="flex min-h-16 shrink-0 items-center gap-3 px-4 py-3">
      <button type="button" aria-label={t("computer.backToChat")} onClick={close} className="computer-nav-button"><ArrowLeft size={23} /></button>
      <ActivityAvatar threadId={bot.mainThreadId} status={status} shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={28} />
      <span className="min-w-0 flex-1 truncate text-[18px]">{bot.name}</span>
      <a href={url} target="_blank" rel="noreferrer" className="computer-primary">{t("computer.openInNewTab")}</a>
    </header>
    <iframe title={t("computer.desktopLabel", { name: bot.name })} src={url} allow="clipboard-read; clipboard-write; fullscreen" className="min-h-0 w-full flex-1 border-0 bg-chat" />
  </div>;
}
