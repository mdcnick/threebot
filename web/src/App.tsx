import { Component, lazy, Suspense, useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { CircleAlert, Info, X } from "lucide-react";
import { Avatar } from "./components/Avatar";
import { LazyChat, preloadChat } from "./components/LazyChat";
import { ArtifactHost } from "./components/ArtifactHost";
import { ComputerDock } from "./components/ComputerDock";
import { LazyDetails, preloadDetails } from "./components/LazyDetails";
import { Sidebar } from "./components/Sidebar";
import { T3HealthBanner } from "./components/T3HealthBanner";
import { StaleUpdateBanner } from "./components/StaleUpdateBanner";
import { useAutoUpdateNotice, watchSystem } from "./components/updates";
import { WorkRows, useWorkOverview } from "./components/useWorkOverview";
import { ColumnDivider } from "./components/ColumnDivider";
import { Pill, Spinner } from "./components/ui";
import { boot, botMainThreadKey, botStatus, invalidatingExchange, leavingThread, mainThread, machineOf, openApps, openDialog, openImportedBot, openSettingsPane, openWork, refreshBots, saveSettings, select, setDetailsOpen, setSidebarCompact, toggleFocusMode, projectsEnabled, useApp, useExecutorOn, useProjectsOn } from "./store";
import { localEnvironment, t3 } from "./lib/t3";
import { appendPrompt } from "./lib/chatDrafts";
import { firstRunDone, rememberFirstRunDone } from "./lib/firstRun";
import { appBadgeCount, syncAppBadge } from "./lib/notification";
import { threadDot } from "./lib/notificationDots";
import { api } from "./lib/api";
import { comparePinnedBots, isPinnedBot } from "./lib/botRoles";
import { MOBILE_LAYOUT_QUERY } from "./lib/layout";
import { navigationFor, pushNavigation, readNavigation, replaceNavigation, restoreNavigation, viewBelow } from "./lib/navigation";
import { useEdgeNavigation } from "./components/useEdgeNavigation";
import { runBackGuard } from "./lib/backGuard";
import { isStaleChunkError, reloadForUpdate } from "./lib/staleShell";
import "./home-avatar.css";
import { DEFAULT_PALETTE } from "./lib/themes";
import { resolveThemePreferences, watchThemePreferences } from "./lib/themeEngine";
import { globalShortcutsActive } from "./lib/shortcuts";
import { hasOpenOverlay, isStopEscape, stopEscapeOwned } from "./lib/doubleEsc";
import { readStoredLocale, useLocale, useT } from "./i18n";
import { whatsNewOnLaunch, writeLastSeenVersion } from "./lib/whatsNew";
import { optionalView } from "./components/optionalView";
import { completedReplies, hasOwnRoutine, recordValueSignals } from "./lib/valueSignals";
import type { ReleaseSummary } from "./components/ReleaseNotes";

/** A lazy view that survives a shell left behind by an update: one reload instead of the error screen. */
const lazyView = <T extends ComponentType<any>>(load: () => Promise<{ default: T }>) => lazy(() => load().catch((error: unknown) => {
  if (isStaleChunkError(error) && reloadForUpdate()) return new Promise<{ default: T }>(() => {});
  throw error;
}));

const KeyboardShortcutsDialog = optionalView(() => import("./components/KeyboardShortcutsDialog").then(module => module.KeyboardShortcutsDialog));
const WhatsNewDialog = optionalView(() => import("./components/WhatsNewDialog").then(module => module.WhatsNewDialog));
const RemoteThread = lazyView(() => import("./components/RemoteThread").then((module) => ({ default: module.RemoteThread })));
const BotMap = lazyView(() => import("./components/BotMap").then((module) => ({ default: module.BotMap })));
const ComputerOverlay = lazyView(() => import("./components/ComputerOverlay").then((module) => ({ default: module.ComputerOverlay })));
const ShareDialog = lazyView(() => import("./components/ShareDialog").then((module) => ({ default: module.ShareDialog })));
const ExecutorAppSheet = lazyView(() => import("./components/ExecutorAppSheet").then((module) => ({ default: module.ExecutorAppSheet })));
const DeleteBotDialog = lazyView(() => import("./components/NewBotDialog").then((module) => ({ default: module.DeleteBotDialog })));
const NewBotDialog = lazyView(() => import("./components/NewBotDialog").then((module) => ({ default: module.NewBotDialog })));
const RenameBotDialog = lazyView(() => import("./components/NewBotDialog").then((module) => ({ default: module.RenameBotDialog })));
const AdoptProjectDialog = lazyView(() => import("./components/AdoptProjectDialog").then((module) => ({ default: module.AdoptProjectDialog })));
const SearchDialog = lazyView(() => import("./components/SearchDialog").then((module) => ({ default: module.SearchDialog })));
const MobileDialog = lazyView(() => import("./components/MobileDialog").then((module) => ({ default: module.MobileDialog })));
const SettingsDialog = lazyView(() => import("./components/SettingsDialog").then((module) => ({ default: module.SettingsDialog })));
const ProjectsPage = lazyView(() => import("./components/Projects").then((module) => ({ default: module.ProjectsPage })));
const RoomDialog = lazyView(() => import("./components/RoomDialog").then((module) => ({ default: module.RoomDialog })));
const RoomView = lazyView(() => import("./components/RoomView").then((module) => ({ default: module.RoomView })));
const WorkPage = lazyView(() => import("./components/Work").then((module) => ({ default: module.WorkPage })));
const SetupExperience = lazyView(() => import("./components/SetupGuide").then((module) => ({ default: module.SetupExperience })));
const ProviderSetupDialog = lazyView(() => import("./components/SetupGuide").then((module) => ({ default: module.ProviderSetupDialog })));
const FirstRunWizard = lazyView(() => import("./components/FirstRunWizard").then((module) => ({ default: module.FirstRunWizard })));
const ImportWorkspaceDialog = lazyView(() => import("./components/ImportWorkspaceDialog").then((module) => ({ default: module.ImportWorkspaceDialog })));
const TemplateStoreDialog = lazyView(() => import("./components/TemplateStore").then((module) => ({ default: module.TemplateStoreDialog })));
const MainBotDialog = lazyView(() => import("./components/MainBotDialog").then((module) => ({ default: module.MainBotDialog })));

// A wide window always opens a chat, so it loads while the app signs in. A phone may stop at the Bot list,
// which paints first (Shell).
if (typeof matchMedia === "function" && !matchMedia(MOBILE_LAYOUT_QUERY).matches) preloadChat();
// Open at startup (the desktop default): fetch the column alongside the chat, not after it.
if (useApp.getState().detailsOpen) preloadDetails();

function useTheme() {
  const theme = useApp((s) => s.settings?.theme ?? "dark");
  const palette = useApp((s) => s.settings?.palette ?? DEFAULT_PALETTE);
  const accent = useApp((s) => s.settings?.accent ?? "bot");
  const activeBotColor = useApp((s) =>
    s.selected ? (s.bots[s.selected]?.color ?? s.historicalBots[s.selected]?.color ?? null) : null,
  );
  const [prefsRev, setPrefsRev] = useState(0);
  useEffect(() => {
    const onChanged = () => setPrefsRev((n) => n + 1);
    window.addEventListener("threebot:theme-prefs-changed", onChanged);
    return () => window.removeEventListener("threebot:theme-prefs-changed", onChanged);
  }, []);
  useEffect(() => {
    return watchThemePreferences(
      () => resolveThemePreferences({ theme, palette }),
      { activeBotColor, accent },
    );
  }, [theme, palette, accent, activeBotColor, prefsRev]);
}

function useHtmlPreviewThemeSync() {
  const connection = useApp((s) => s.connection);
  const supported = useApp((s) => s.runtimeFeatures.htmlPreviewTheme === true);
  const lastSentRef = useRef<string>("");
  useEffect(() => {
    if (connection !== "open" || !supported) {
      if (connection !== "open") lastSentRef.current = "";
      return;
    }
    let active = true;
    let unsubscribe: (() => void) | undefined;
    void import("./lib/useHtmlRenderTheme").then(({ buildHtmlPreviewThemePayload, readActiveHtmlRenderTheme, subscribeActiveTheme }) => {
      if (!active) return;
      const send = () => {
        const payload = buildHtmlPreviewThemePayload(readActiveHtmlRenderTheme());
        const key = JSON.stringify(payload);
        if (key === lastSentRef.current) return;
        lastSentRef.current = key;
        void t3.call("server.setHtmlPreviewTheme", { theme: payload }).catch(() => {
          // Graceful no-op on older T3 Code servers without htmlPreviewTheme.
        });
      };
      send();
      unsubscribe = subscribeActiveTheme(send);
    }).catch(() => {});
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [connection, supported]);
}

function useLocaleSync() {
  const serverLocale = useApp((s) => s.settings?.locale);
  const { locale, setLocale } = useLocale();
  useEffect(() => {
    if (!serverLocale) return;
    if (readStoredLocale() === null && serverLocale !== locale) {
      setLocale(serverLocale);
    }
  }, [serverLocale, locale, setLocale]);
}

/** Escape leaves Focus mode only when nothing else owns it: a field other than the composer, the Computer, an overlay, or a running turn (double-Esc Stop). */
function escapeLeavesFocus(e: KeyboardEvent) {
  if (!isStopEscape(e) || stopEscapeOwned() || hasOpenOverlay(document)) return false;
  if (!(e.target instanceof Element) || e.target.closest(".chat-composer")) return true;
  return !e.target.closest("input, textarea, select, [contenteditable='true'], .computer-dock, .computer-view");
}

/** A field that takes typing, including one inside a shadow root. Ctrl/Cmd+Shift combinations can mean something to it or its input method. */
function typingInto(e: KeyboardEvent) {
  const target = e.composedPath()[0] ?? e.target;
  if (!(target instanceof Element)) return false;
  return (target instanceof HTMLElement && target.isContentEditable) || target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])") !== null;
}

export function handleGlobalShortcutKeydown(e: KeyboardEvent): boolean {
  if (e.defaultPrevented) return false;
  const state = useApp.getState();
  const inChat = !!state.selected && !state.page && !state.dialog && !state.sideChat && !state.exchangeBotSlug;
  const wide = !(typeof matchMedia === "function" && matchMedia(MOBILE_LAYOUT_QUERY).matches);
  // The way out works even with global shortcuts off.
  if (inChat && wide && state.focusMode && escapeLeavesFocus(e)) {
    e.preventDefault();
    toggleFocusMode();
    return true;
  }
  if (!globalShortcutsActive()) return false;
  const mod = e.metaKey || e.ctrlKey;
  if (!mod) return false;
  const key = e.key.toLowerCase();
  if (key === "/" && !e.altKey && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (!e.repeat) openDialog("shortcuts");
    return true;
  }
  if (inChat && wide && key === "f" && e.shiftKey && !e.altKey
    && !e.isComposing && e.keyCode !== 229 && !typingInto(e) && !hasOpenOverlay(document)) {
    e.preventDefault();
    if (!e.repeat) toggleFocusMode();
    return true;
  }
  if (key === "k" && !e.altKey && !e.shiftKey) {
    e.preventDefault();
    openDialog("search");
    return true;
  }
  if (e.key === "," && !e.altKey && !e.shiftKey) {
    e.preventDefault();
    openDialog("settings");
    return true;
  }
  if (key === "n" && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    openDialog("new-bot");
    return true;
  }
  if (key === "i" && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    openWork();
    return true;
  }
  if (key === "b" && !e.shiftKey) {
    e.preventDefault();
    if (e.altKey) setDetailsOpen(!useApp.getState().detailsOpen);
    else setSidebarCompact(!useApp.getState().sidebarCompact);
    return true;
  }
  if (/^[1-9]$/.test(e.key) && !e.altKey && !e.shiftKey) {
    const bots = Object.values(useApp.getState().bots).filter((b) => !b.hidden);
    const pinned = bots.filter(isPinnedBot).sort(comparePinnedBots);
    const ordered = [...pinned, ...bots.filter((bot) => !isPinnedBot(bot))];
    const b = ordered[Number(e.key) - 1];
    if (b) {
      e.preventDefault();
      select(b.slug);
      return true;
    }
  }
  return false;
}

function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      handleGlobalShortcutKeydown(e);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

export default function App() {
  const auth = useApp((s) => s.auth);
  const announcement = useApp((s) => s.announcement);
  const picture = useApp(s => s.selected ? s.bots[s.selected]?.avatarImage : null);
  useEffect(() => {
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (icon) icon.href = picture ?? "/favicon-32.png";
  }, [picture]);
  useTheme();
  useHtmlPreviewThemeSync();
  useLocaleSync();
  useShortcuts();
  useEffect(() => {
    boot();
  }, []);
  if (auth === "unknown" || auth === "loading") return <div className="grid h-full place-items-center bg-app"><div role="status" className="flex items-center gap-2 text-[14px] text-muted"><Spinner size={16} />Loading Bot…</div></div>;
  if (auth === "error") return (
    <div className="grid h-full place-items-center bg-app">
      <div className="notice w-[calc(100%-32px)] max-w-[340px] flex-col text-center">
        <CircleAlert className="notice-icon mt-3" aria-hidden="true" />
        <h1 className="text-[22px] font-medium leading-7">Couldn't load Bot</h1>
        <p role="alert" className="mt-2 text-[13.5px]">Check your connection and try again.</p>
        <Pill className="mt-5 h-10 w-full text-[14px]" onClick={() => { void boot(); }}>Try again</Pill>
        <a href={`${location.pathname}${location.search}`} className="mt-1 text-[13.5px] underline">Reload page</a>
      </div>
    </div>
  );
  if (auth === "access") return <AccessLogin />;
  if (auth === "password") return <Login />;
  return (
    <ErrorBoundary>
      {/* Mounted from the first paint and filled on transitions only: a live region added with its
          text is skipped by screen readers, and the first paint is not an event worth announcing. */}
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</div>
      <Shell />
    </ErrorBoundary>
  );
}

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error) {
    // A view whose chunk belongs to an older build: reload once to pick up the new shell.
    if (isStaleChunkError(error)) reloadForUpdate();
  }
  render() {
    if (!this.state.error) return this.props.children;
    const stale = isStaleChunkError(this.state.error);
    return (
      <div className="grid flex-1 place-items-center bg-chat p-8 text-center">
        <div className="notice min-w-0 flex-col">
          <CircleAlert className="notice-icon" aria-hidden="true" />
          <div role="alert" className="text-[15px] font-medium">{stale ? "Threebot was updated" : "Something went wrong"}</div>
          <div className="mt-2 max-w-[420px] font-mono text-[12px]">{stale ? "This page belongs to an older version. Reload to continue." : this.state.error.message}</div>
          <Pill className="mt-4" onClick={() => stale ? window.location.reload() : this.setState({ error: null })}>{stale ? "Reload" : "Try again"}</Pill>
        </div>
      </div>
    );
  }
}

function useTitleBadge() {
  const bots = useApp((s) => s.bots);
  const threads = useApp((s) => s.threads);
  const previews = useApp((s) => s.previews);
  const quietRuns = useApp((s) => s.quietRuns);
  // mainThread() reads a card waiting in loaded items too: one string, so streaming doesn't re-run this.
  const cards = useApp((s) => Object.values(s.bots).map((bot) => mainThread(bot, s)?.pendingRuntimeRequest?.id ?? "").join("\n"));
  useEffect(() => {
    const n = Object.values(bots).filter((b) => !b.hidden && ["unread", "waiting"].includes(botStatus(b))).length;
    document.title = n ? `(${n}) Threebot` : "Threebot";
    // The PWA icon badge is for what needs a person (amber) only: unread replies and routine noise stay out.
    syncAppBadge(appBadgeCount(Object.values(bots).filter((bot) => !bot.hidden).map((bot) => threadDot(mainThread(bot)))));
  }, [bots, threads, previews, quietRuns, cards]);
}

function WorkScope({ open, children }: { open: boolean; children: ReactNode }) {
  const rows = useWorkOverview(open);
  return <WorkRows.Provider value={rows}>{children}</WorkRows.Provider>;
}

function Shell() {
  useTitleBadge();
  const bots = useApp((s) => s.bots);
  const selected = useApp((s) => s.selected);
  const historicalBots = useApp((s) => s.historicalBots);
  const detailsOpen = useApp((s) => s.detailsOpen);
  const sidebarCompact = useApp((s) => s.sidebarCompact);
  const selectedThreadId = useApp((s) => s.selectedThreadId);
  const settings = useApp((s) => s.settings);
  const providers = useApp((s) => s.providers);
  const providersLoaded = useApp((s) => s.providersLoaded);
  const needsT3Setup = useApp((s) => s.needsT3Setup);
  const setupFlowActive = useApp((s) => s.setupFlowActive);
  const [wizardOpen, setWizardOpen] = useState(() => new URLSearchParams(location.search).get("welcome") === "1");
  const [wizardDismissed, setWizardDismissed] = useState(false);
  const [importing, setImporting] = useState(false);
  const projectsOn = useProjectsOn();
  // Settings → Labs → Projects board off: the page (and links to it) lead home instead.
  const routedPage = useApp((s) => s.page);
  const page = routedPage === "projects" && !projectsOn ? null : routedPage;
  const selectedRoom = useApp((s) => s.selectedRoom);
  const bot = selected ? bots[selected] ?? historicalBots[selected] : undefined;
  const activeThreadId = selectedThreadId ?? (bot ? botMainThreadKey(bot) : null);
  // A thread on a machine Threebot reaches only through T3's link reads over the gateway.
  const remoteLinked = useApp((s) => { const route = machineOf(activeThreadId, s.machines)?.route; return route === "linked" || route === "none"; });
  const narrow = useNarrow();
  useNavigationHistory(narrow);
  useEffect(preloadChat, []);
  const shell = useEdgeNavigation(narrow);

  // Only once the gateway has confirmed the settings: a Projects link opened on a saved copy waits for them.
  const settingsConfirmed = useApp((s) => s.settingsConfirmed);
  useEffect(() => {
    if (settings && settingsConfirmed && !projectsOn && routedPage === "projects") useApp.setState({ page: null, projectItemId: null });
  }, [settings, settingsConfirmed, projectsOn, routedPage]);

  useEffect(() => {
    if (!narrow && !bot && !page && Object.keys(bots).length) {
      const first = Object.values(bots).find((b) => b.primary && !b.hidden) ?? Object.values(bots).find((b) => !b.hidden);
      if (first) select(first.slug);
    }
  }, [bot, bots, narrow, page]);

  // A phone already shows one screen at a time, so Focus mode changes nothing there.
  const focused = useApp((s) => s.focusMode) && !!bot && !page && !narrow;
  const showSetup = (needsT3Setup || setupFlowActive) && !bot && !page;
  const noBots = Object.keys(bots).length === 0;
  const waitingForProviders = providersLoaded && providers.length === 0;
  // Open the first-run wizard automatically for fresh zero-bot installs, and keep it mounted
  // outside `Welcome` until `onFinish` so step 5 ("celebrate" + starter prompts) stays visible
  // after step 4 creates and selects the first Bot.
  useEffect(() => {
    if (settings && !showSetup && !bot && !page && noBots && !waitingForProviders && !wizardDismissed && !firstRunDone()) {
      setWizardOpen(true);
    }
  }, [settings, showSetup, bot, page, noBots, waitingForProviders, wizardDismissed]);
  const content = (
    <div className="flex h-full flex-col bg-app">
      <T3HealthBanner suppressed={wizardOpen || showSetup} />
      <StaleUpdateBanner suppressed={wizardOpen} />
      <div ref={shell} data-focus-mode={focused || undefined} className="app-shell flex min-h-0 flex-1 bg-app">
      {/* On a phone the list stays mounted under an open screen, for the back swipe to reveal. */}
      <div className={focused ? "hidden" : narrow && (bot || page || showSetup) ? "edge-underlay" : "contents"}><Sidebar wide={narrow} quiet={wizardOpen} /></div>
      {!narrow && !focused && !sidebarCompact && <ColumnDivider column="sidebar" />}
      <main className={narrow ? bot || page || showSetup ? "flex min-w-0 flex-1 overflow-hidden" : "hidden" : "app-main flex min-w-0 flex-1 overflow-hidden rounded-tl-[14px] border-t border-l border-line"}>
        <Suspense fallback={<div className="grid flex-1 place-items-center bg-chat text-muted"><Spinner size={18} /></div>}>
          {showSetup ? (
            <ErrorBoundary key="setup"><SetupExperience onSkip={() => useApp.setState({ setupFlowActive: false })} /></ErrorBoundary>
          ) : page === "projects" ? (
            <ErrorBoundary key="projects"><ProjectsPage narrow={narrow} onBack={narrow ? () => history.back() : undefined} /></ErrorBoundary>
          ) : page === "map" ? (
            <BotMap narrow={narrow} onBack={narrow ? () => history.back() : () => useApp.setState({ page: null })} />
          ) : page === "work" ? (
            <WorkPage onBack={narrow ? () => history.back() : undefined} />
          ) : page === "room" && selectedRoom ? (
            <ErrorBoundary key={`room:${selectedRoom}`}><RoomView roomId={selectedRoom} onBack={narrow ? () => history.back() : undefined} /></ErrorBoundary>
          ) : bot ? (
            <ErrorBoundary key={bot.slug}>
              <ArtifactHost narrow={narrow} threadId={activeThreadId}>
              {remoteLinked && activeThreadId
                ? <RemoteThread bot={bot} threadId={activeThreadId} onBack={narrow ? () => history.back() : undefined} />
                : <LazyChat bot={bot} threadId={activeThreadId} onBack={narrow ? () => history.back() : undefined} />}
              {!narrow && <ComputerDock bot={bot} threadId={activeThreadId} />}
              {detailsOpen && <div data-popover={narrow || undefined} className={narrow ? "absolute inset-0 z-40 flex justify-end bg-[var(--overlay)]" : "contents"} onClick={(event) => { if (narrow && event.target === event.currentTarget) setDetailsOpen(false); }}>
                {!narrow && <ColumnDivider key="divider" column="details" />}
                <LazyDetails key="details" bot={bot} threadId={remoteLinked ? botMainThreadKey(bot) : activeThreadId} />
              </div>}
              </ArtifactHost>
            </ErrorBoundary>
          ) : settings ? (
            <Welcome onOpenWizard={() => { setWizardDismissed(false); setWizardOpen(true); }} />
          ) : null}
        </Suspense>
      </main>
      <Dialogs />
      {wizardOpen && (
        <Suspense fallback={null}>
          <FirstRunWizard
            onFinish={(made) => {
              setWizardOpen(false);
              setWizardDismissed(true);
              if (new URLSearchParams(location.search).has("welcome")) {
                const next = new URL(location.href);
                next.searchParams.delete("welcome");
                history.replaceState(null, "", next.pathname + next.search + next.hash);
              }
              if (made) select(made.slug);
            }}
            onOpenChat={(made, prompt) => {
              select(made.slug);
              const created = useApp.getState().bots[made.slug];
              if (created) appendPrompt(created, prompt);
            }}
            onImport={() => setImporting(true)}
            onAutonomy={(level) => {
              void saveSettings({ autoReview: level !== "full" }).catch(() => {});
            }}
          />
        </Suspense>
      )}
      {importing && (
        <Suspense fallback={null}>
          <ImportWorkspaceDialog
            onClose={() => {
              setImporting(false);
              void refreshBots().catch(() => {});
            }}
            onOpenBot={async (slug) => {
              const opened = await openImportedBot(slug, refreshBots);
              if (opened) {
                rememberFirstRunDone();
                setImporting(false);
                setWizardOpen(false);
                setWizardDismissed(true);
              }
              return opened;
            }}
            onOpenSettings={(pane) => {
              rememberFirstRunDone();
              setImporting(false);
              setWizardOpen(false);
              setWizardDismissed(true);
              void refreshBots().catch(() => {});
              openSettingsPane(pane);
            }}
          />
        </Suspense>
      )}
      </div>
    </div>
  );
  return <WorkScope open={page === "work"}>{content}</WorkScope>;
}

function useNavigationHistory(narrow: boolean) {
  const narrowRef = useRef(narrow);
  narrowRef.current = narrow;
  useEffect(() => {
    const initialNarrow = narrowRef.current;
    if (initialNarrow) useApp.setState({ detailsOpen: false });
    const initial = navigationFor(useApp.getState(), initialNarrow);
    if (initialNarrow && initial.view !== "list") {
      history.replaceState({ view: "list" }, "", location.pathname);
      pushNavigation(initial);
    } else replaceNavigation(initial);
    let restoring = false;
    const onPop = (event: PopStateEvent) => {
      const route = readNavigation(event.state);
      if (!route) return;
      // An editor or confirmation opened inside a route can pin it: Back asks that surface to
      // close (or to keep an unsaved draft) instead of popping the screen underneath it.
      if (runBackGuard()) {
        pushNavigation(navigationFor(useApp.getState(), narrowRef.current));
        return;
      }
      restoring = true;
      const s = useApp.getState();
      // Docked beside the chat, Details is not a step of its own: Back leaves it as it is.
      const restored = { ...restoreNavigation(route, { ...s.historicalBots, ...s.bots }, localEnvironment()), ...(narrowRef.current ? {} : { detailsOpen: s.detailsOpen }) };
      // A Projects entry from before the board was switched off in Labs shows the chat instead. The entry
      // is rewritten in place: pushing a new one would bring Back here again, and again.
      const gone = route.view === "projects" && s.settingsConfirmed && !projectsEnabled(s);
      useApp.setState(gone ? { ...restored, page: null, projectItemId: null } : restored);
      // So is an exchange entry that names no other Bot any more (#555), say on Forward after it was dropped:
      // left as it is, its ?exchange= would stay in the address and the next Back would seem to do nothing.
      const rejected = route.view === "exchange" && !restored.exchangeBotSlug;
      if (gone || rejected) replaceNavigation(navigationFor(useApp.getState(), narrowRef.current));
      restoring = false;
    };
    window.addEventListener("popstate", onPop);
    const unsubscribe = useApp.subscribe((s, prev) => {
      const narrow = narrowRef.current;
      if (s.selected !== prev.selected) {
        if (s.selected) localStorage.setItem("bot.selected", s.selected);
        else localStorage.removeItem("bot.selected");
      }
      if (restoring) return;
      const chatChanged = s.selected !== prev.selected || s.selectedThreadId !== prev.selectedThreadId || s.page !== prev.page || s.projectItemId !== prev.projectItemId || s.selectedRoom !== prev.selectedRoom;
      if (chatChanged || s.searchResultRevision !== prev.searchResultRevision) {
        if (narrow && s.detailsOpen) {
          restoring = true;
          useApp.setState({ detailsOpen: false });
          restoring = false;
        }
        (leavingThread() ? replaceNavigation : pushNavigation)(navigationFor(useApp.getState(), narrow));
        return;
      }
      if (s.exchangeBotSlug !== prev.exchangeBotSlug) {
        // Closing goes back to what the exchange opened over. An exchange opened straight from a link has nothing
        // of this app under it, so the chat takes its place; so does one that turned out to name no other Bot
        // (#555), unless it was opened over its chat: going back there leaves no second copy of it.
        if (!s.exchangeBotSlug && history.state?.view === "exchange") {
          const under = viewBelow(history.state);
          if (invalidatingExchange() ? under === "chat" : under) history.back();
          else replaceNavigation(navigationFor(s, narrow));
        }
        else pushNavigation(navigationFor(s, narrow));
        return;
      }
      // A command can replace search with another dialog that then docks or closes.
      // Pop the original search entry when that last surface leaves the overlay.
      if (!narrow && s.dialog !== "search" && prev.dialog !== "search" && history.state?.view !== "overlay") return;
      const overlayOpen = (narrow && s.detailsOpen && s.selected) || s.dialog;
      const wasOpen = (narrow && prev.detailsOpen && prev.selected) || prev.dialog;
      if (overlayOpen && !wasOpen) pushNavigation(navigationFor(s, narrow));
      else if (!overlayOpen && wasOpen && history.state?.view === "overlay") history.back();
    });
    return () => { window.removeEventListener("popstate", onPop); unsubscribe(); };
  }, []);
  useEffect(() => {
    replaceNavigation(navigationFor(useApp.getState(), narrow));
  }, [narrow]);
}

function useNarrow() {
  const [narrow, setNarrow] = useState(() => matchMedia(MOBILE_LAYOUT_QUERY).matches);
  useEffect(() => {
    const mq = matchMedia(MOBILE_LAYOUT_QUERY);
    const on = () => setNarrow(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return narrow;
}

function Dialogs() {
  const t = useT();
  // A hosted app's link from chat opens its sheet only while Executor is on; off, it shows nothing.
  const executorOn = useExecutorOn();
  const dialog = useApp((s) => s.dialog);
  // "connect-apps" was its own dialog before Settings → Apps: an old link or history entry lands there now.
  useEffect(() => { if (dialog === "connect-apps") openApps(); }, [dialog]);
  const toastMsg = useApp((s) => s.toast);
  const toastLink = useApp((s) => s.toastLink);
  useAutoUpdateNotice();
  const bots = useApp((s) => s.bots);
  return (
    <>
      <Suspense fallback={null}>
        {typeof dialog === "object" && dialog?.kind === "computer" && <ComputerOverlay slug={dialog.slug} />}
        {dialog === "new-bot" && <NewBotDialog />}
        {dialog === "templates" && (
          <TemplateStoreDialog onClose={() => openDialog(null)} onCreated={() => openDialog(null)} />
        )}
        {dialog === "adopt-project" && <AdoptProjectDialog />}
        {dialog === "settings" && <SettingsDialog />}
        {dialog === "setup" && <ProviderSetupDialog />}
        {dialog === "shortcuts" && <KeyboardShortcutsDialog onFail={() => openDialog(null)} />}
        {dialog === "search" && <SearchDialog />}
        {dialog === "mobile" && <MobileDialog />}
        {typeof dialog === "object" && dialog?.kind === "share" && <ShareDialog shareId={dialog.id} />}
        {executorOn && typeof dialog === "object" && dialog?.kind === "connect-apps" && <ExecutorAppSheet initialUrl={dialog.url} onClose={() => openDialog(null)} />}
        {typeof dialog === "object" && dialog?.kind === "rename-bot" && <RenameBotDialog slug={dialog.slug} />}
        {typeof dialog === "object" && dialog?.kind === "room" && <RoomDialog roomId={dialog.id} />}
        {typeof dialog === "object" && dialog?.kind === "delete-bot" && (bots[dialog.slug]?.primary && Object.keys(bots).length > 1
          ? <MainBotDialog intent={{ kind: "delete", slug: dialog.slug }} />
          : <DeleteBotDialog slug={dialog.slug} />)}
        {typeof dialog === "object" && dialog?.kind === "main-bot" && <MainBotDialog intent={dialog.intent} initialSlug={dialog.initialSlug} />}
      </Suspense>
      <WhatsNewHost />
      <ValueSignalsRecorder />
      <div role="status" aria-atomic="true">
        {toastMsg && (
          <div data-tone="info" className="notice notice-floating bottom-[calc(1.5rem+env(safe-area-inset-bottom,0px))] z-[70]">
            <Info className="notice-icon" size={17} aria-hidden="true" />
            <span className="min-w-0 flex-1">{toastMsg}</span>
            {toastLink && (
              <a href={toastLink.href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2"
                onClick={toastLink.open && ((e) => {
                  e.preventDefault();
                  toastLink.open!();
                  useApp.setState({ toast: null, toastLink: null });
                })}>
                {toastLink.label}
              </a>
            )}
            <button type="button" aria-label={t("common.dismiss")} className="rounded-full hover:bg-hover"
              onClick={() => useApp.setState({ toast: null, toastLink: null })}>
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
    </>
  );
}

/** Counts finished Bot turns and notices a routine of the user's own, for the growth nudges (valueSignals). */
function ValueSignalsRecorder() {
  const completions = useApp((s) => JSON.stringify(completedReplies(s.bots, s.threads, s.previews)));
  const routine = useApp((s) => hasOwnRoutine(s.bots, s.tasks));
  useEffect(() => { recordValueSignals(JSON.parse(completions), routine); }, [completions, routine]);
  return null;
}

function WhatsNewHost() {
  const [release, setRelease] = useState<{ runningVersion: string; summary: ReleaseSummary } | null>(null);
  const [open, setOpen] = useState(false);
  const releaseRef = useRef(release);
  releaseRef.current = release;

  useEffect(() => {
    let checked = false;
    const stop = watchSystem(info => {
      if (checked || !info?.version) return;
      checked = true;
      const summary: ReleaseSummary | null = info.current
        ? {
            version: info.current.version || info.version,
            notes: info.current.notes,
            url: info.current.url,
            publishedAt: info.current.publishedAt,
          }
        : null;
      if (summary) setRelease({ runningVersion: info.version, summary });
      // A fresh install saves this version quietly; the first launch after an upgrade shows its notes once.
      if (whatsNewOnLaunch(info.version) === "show" && summary?.notes.trim() && !useApp.getState().dialog) {
        writeLastSeenVersion(info.version);
        setOpen(true);
      }
    });
    const onOpen = () => {
      if (releaseRef.current) { writeLastSeenVersion(releaseRef.current.runningVersion); setOpen(true); }
      else { useApp.setState({ settingsPane: "updates" }); openDialog("settings"); }
    };
    window.addEventListener("threebot:open-whats-new", onOpen);
    return () => {
      stop();
      window.removeEventListener("threebot:open-whats-new", onOpen);
    };
  }, []);

  if (!release || !open) return null;
  return (
    <WhatsNewDialog
      onFail={() => setOpen(false)}
      release={release.summary}
      open={open}
      onOpenChange={setOpen}
    />
  );
}

function Welcome({ onOpenWizard }: { onOpenWizard: () => void }) {
  const providers = useApp((s) => s.providers);
  const providersLoaded = useApp((s) => s.providersLoaded);
  const [skippedSetup, setSkippedSetup] = useState(false);

  if (providersLoaded && providers.length === 0 && !skippedSetup) {
    return <SetupExperience onSkip={() => setSkippedSetup(true)} />;
  }

  return (
    <div className="grid flex-1 place-items-center bg-chat">
      <div className="flex flex-col items-center text-center">
        <div className="flex -space-x-2">
          <Avatar shape="t3" color="violet" size={56} state="happy" />
          <Avatar shape="sparkle" color="teal" size={56} />
          <Avatar shape="clover" color="orange" size={56} />
        </div>
        <h1 className="mt-6 text-[26px] font-medium tracking-tight">Threebot</h1>
        <p className="mt-2 max-w-[360px] text-[14px] text-muted">Your personal agents.</p>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
          <Pill className="h-10 px-5 text-[14px]" onClick={() => openDialog("new-bot")}>
            Meet your first Bot
          </Pill>
          <Pill variant="soft" className="h-10 px-5 text-[14px]" onClick={() => openDialog("templates")}>
            Browse Templates
          </Pill>
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-center gap-3 text-[12.5px] text-muted">
          {providersLoaded && (
            <button
              type="button"
              onClick={() => openDialog("setup")}
              className="underline underline-offset-2 hover:text-fg"
            >
              {providers.length > 0
                ? `${providers.length} AI provider${providers.length === 1 ? "" : "s"} ready · Set up another`
                : "Set up an AI provider"}
            </button>
          )}
          <button
            type="button"
            onClick={onOpenWizard}
            className="underline underline-offset-2 hover:text-fg"
          >
            Guided setup
          </button>
        </div>
      </div>
    </div>
  );
}

function Login() {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  return (
    <div className="grid h-full place-items-center bg-app">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await api.login(password);
            location.reload();
          } catch {
            setError("Wrong password");
          }
        }}
        className="flex w-[300px] flex-col items-center"
      >
        <Avatar shape="t3" color="violet" size={64} state="happy" />
        <h1 className="mt-5 text-[22px] font-medium">Threebot</h1>
        <p className="mt-1 text-[13.5px] text-muted">Your personal agents.</p>
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Password" className="mt-6 h-10 w-full rounded-full border border-line bg-transparent px-4 text-[14px] outline-none focus:border-line-strong" />
        {error && <div className="mt-2 text-[12.5px] text-danger">{error}</div>}
        <Pill type="submit" className="mt-3 h-10 w-full text-[14px]">
          Sign in →
        </Pill>
      </form>
    </div>
  );
}

function AccessLogin() {
  // The installed worker answers normal navigations from its cache, so only /login reaches Cloudflare.
  return <div className="grid h-full place-items-center bg-app"><div className="flex w-full max-w-[340px] flex-col items-center px-5 text-center">
    <Avatar shape="sphere" color="black" size={64} state="sleeping" />
    <h1 className="mt-5 text-[22px] font-medium">Threebot</h1>
    <p className="mt-2 text-[13.5px] text-muted">Your session ended. Sign in again with your account.</p>
    <a href={`login?next=${encodeURIComponent(location.pathname + location.search)}`} className="mt-5 flex h-10 w-full items-center justify-center rounded-full bg-pill px-4 text-[14px] font-medium text-pill-fg">Sign in with Cloudflare</a>
  </div></div>;
}
