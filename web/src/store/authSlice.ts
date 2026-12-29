import { api } from "../lib/api";
import { isExchangePeer } from "../lib/botMessages";
import { clearOutbox } from "../lib/outbox";
import { resetAssetCopies } from "../lib/assetCopies";
import { allT3Clients, localEnvironment, setLocalEnvironment, t3, threadKey, threadTarget } from "../lib/t3";
import { clearCache, FORGET_CHANNEL, readBoot, stopCacheWrites, type CachedBoot } from "../lib/threadCache";
import { isShareId, shareIdFromSearch, withoutShareParam } from "../lib/shareTarget";
import type { Bot, Machine, Provider, Settings } from "../lib/types";
import { threadGroupsSetting } from "../lib/threadGroups";
import { promptSuggestionsSetting } from "../lib/promptSuggestion";
import { vaultApi } from "../lib/vault";
import { get, keepBoot, set, storeShared } from "./context";
import { notifyFeedbackChange, resumeGatewayEvents, startGatewayEvents, watchDrafts } from "./events";
import { loadPendingDrafts } from "./pendingDrafts";
import { notifyMcpChange } from "../lib/mcp";
import { botMainThreadKey, refreshBots, refreshBotsAfterEvent, refreshRoutineAlerts, subscribeTasks, syncRemoteTasks } from "./botsSlice";
import { parseAppRoute } from "../../../shared/deep-link.mts";
import { hydrateRooms, loadRoom, loadRooms, selectRoom, showRoom } from "./roomsSlice";
import { rememberNodes } from "../lib/nodeFailover";
import { flushCache, flushPendingOutbox, loadArchivedThreads, resubscribeThreads, subscribeShell, syncRemoteShells } from "./threadsSlice";
import { asExchangeInvalidation, openBotMap, openWork } from "./uiSlice";
import { MOBILE_LAYOUT_QUERY } from "../lib/layout";
import { loadToolActivity } from "../lib/toolActivity";

let booted = false;
let runtimeStarted = false;
let bootRequest: Promise<void> | null = null;
let routeRoomOpened = false;
/** A launch link the saved copy could not open yet (a Bot it predates): the fresh roster gets a try. */
let launchSearch: string | null = null;
let heldShare: string | null = null;
const PENDING_SHARE = "bot.pendingShare";
let forgetListener: BroadcastChannel | null = null;

export function boot(): Promise<void> {
  if (booted) return Promise.resolve();
  if (bootRequest) return bootRequest;
  bootRequest = Promise.resolve().then(initialize).finally(() => { bootRequest = null; });
  return bootRequest;
}

/** `onSettings` gets the settings read on its own, so it can land even if another read fails. */
async function initialData(onSettings?: (read: Promise<Settings>) => void) {
  const controller = new AbortController();
  // The settings keep their own deadline: a failure elsewhere doesn't cancel them.
  const settingsController = new AbortController();
  const settingsTimer = setTimeout(() => settingsController.abort(), 15_000);
  const settingsRead = api.settings(settingsController.signal);
  const settled = () => clearTimeout(settingsTimer);
  settingsRead.then(settled, settled);
  onSettings?.(settingsRead);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadlinePromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Bot startup timed out"));
    }, 15_000);
  });
  try {
    return await Promise.race([
      Promise.all([api.config(controller.signal), settingsRead, api.bots(controller.signal), api.botIdentities(controller.signal).catch(() => [])]),
      deadlinePromise,
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function leaveLoginRoute() {
  if (!/\/login\/?$/.test(location.pathname)) return;
  const next = new URLSearchParams(location.search).get("next") ?? location.pathname.replace(/login\/?$/, "");
  const target = new URL(next, location.origin);
  history.replaceState(null, "", target.origin === location.origin ? target.pathname + target.search : location.pathname.replace(/login\/?$/, ""));
}

async function initialize() {
  set({ auth: "loading" });
  try {
    leaveLoginRoute();
    holdShareRoute();
    const cachedBoot = await readBoot();
    if (cachedBoot) {
      openFromCopy(cachedBoot);
      void confirmLaunch();
      return;
    }
    const session = await api.session();
    if (!session.authenticated) return signedOut(session);
    const [config, settings, bots, historical] = await initialData();
    const needsT3Setup = config.needsT3Setup === true;
    set({ botsRoot: config.botsRoot, executorUrl: config.executorUrl ?? null, executorConfigured: config.executorConfigured === true, needsT3Setup, settings, settingsConfirmed: true, bots: Object.fromEntries(bots.map((b) => [b.slug, b])), historicalBots: Object.fromEntries(historical.map((b) => [`archived:${b.mainThreadId}`, b])) });
    preloadToolActivity(settings);
    keepBoot({ botsRoot: config.botsRoot, executorUrl: config.executorUrl ?? null, settings, bots, historical });
    openRoute(bots, historical);
    void loadRooms().catch(() => {});
    startRuntime();
    if (!needsT3Setup) t3.connect();
    void loadVault();
    if (!needsT3Setup) void loadMachines();
    void refreshRoutineAlerts();
    booted = true;
    set({ auth: "ready" });
  } catch {
    set({ auth: "error" });
  }
}

async function confirmLaunch() {
  const session = await api.session().catch(() => null);
  if (!session) {
    // Offline on the saved copy: the share sheet still opens, and sends once the connection is back.
    openShareRoute();
    return get().connection === "open" ? undefined : set({ offline: true });
  }
  if (!session.authenticated) return signedOut(session);
  try {
    const revision = storeShared.botsRevision;
    const [config, settings, bots, historical] = await initialData((read) => void confirmSettings(() => read));
    if (get().auth !== "ready") return;
    set({ botsRoot: config.botsRoot, executorUrl: config.executorUrl ?? null, executorConfigured: config.executorConfigured === true, needsT3Setup: config.needsT3Setup === true, settings, settingsConfirmed: true });
    preloadToolActivity(settings);
    if (revision === storeShared.botsRevision && !storeShared.pendingBotMutations) {
      set({ bots: Object.fromEntries(bots.map((b) => [b.slug, b])), historicalBots: Object.fromEntries(historical.map((b) => [`archived:${b.mainThreadId}`, b])) });
      keepBoot({ botsRoot: config.botsRoot, executorUrl: config.executorUrl ?? null, settings, bots, historical });
    }
    // By now the page has rewritten the address to what it shows: a link the copy could not open is kept aside.
    openRoute(Object.values(get().bots), Object.values(get().historicalBots), { search: launchSearch ?? location.search });
    launchSearch = null;
    void loadRooms().catch(() => {});
    void loadVault();
    void loadMachines();
    void refreshRoutineAlerts();
  } catch {
    // The gateway answered the session but not the rest: the copy stays, the socket keeps trying.
  }
}

let confirming: Promise<void> | null = null;
/** A launch from the saved copy takes the gateway's settings as soon as it has them, or reads them once it can. */
function confirmSettings(read: () => Promise<Settings> = () => api.settings()) {
  if (get().settingsConfirmed || get().auth !== "ready") return Promise.resolve();
  return confirming ??= read().then((settings) => {
    if (get().settingsConfirmed) return;
    set({ settings, settingsConfirmed: true });
    preloadToolActivity(settings);
    keepBoot({ botsRoot: get().botsRoot, executorUrl: get().executorUrl, settings, bots: Object.values(get().bots), historical: Object.values(get().historicalBots) });
  }, () => {}).finally(() => { confirming = null; });
}

/**
 * Open what the address names: at launch (`location.search`), or in place when a notification is
 * clicked while the app is already open (`warm`), which also closes whatever was over it. Returns
 * whether the link named somewhere this app knows.
 */
function openRoute(bots: Bot[], historical: Bot[], { share = true, search = location.search, warm = false }: { share?: boolean; search?: string; warm?: boolean } = {}): boolean {
  const query = new URLSearchParams(search);
  const route = parseAppRoute(search);
  const routeBot = bots.find((b) => b.slug === route.bot) ?? historical.find((b) => `archived:${b.mainThreadId}` === route.bot);
  const remote = route.thread && route.environment ? threadKey({ environmentId: route.environment, threadId: route.thread }) : null;
  // In place, whatever covered the chat closes in the same update as the move: App's history sync
  // reads a dialog closing on its own as Back, which would undo the move.
  const closing = warm ? { dialog: null, sideChat: null, ...(matchMedia(MOBILE_LAYOUT_QUERY).matches ? { detailsOpen: false } : {}) } : {};
  let opened = false;
  if (!routeBot && remote) {
    set({ selected: bots.find((bot) => bot.slug === get().selected)?.slug ?? bots.find((bot) => bot.primary)?.slug ?? bots[0]?.slug ?? null, selectedThreadId: remote, page: null, projectItemId: null, ...closing });
    opened = true;
  }
  if (query.get("page") === "projects" || query.get("item")) { set({ page: "projects", projectItemId: /^[a-z0-9]{4,24}$/.test(query.get("item") ?? "") ? query.get("item") : null, ...closing }); opened = true; }
  else if (query.get("page") === "map") { openBotMap(); opened = true; }
  else if (query.get("page") === "work") { openWork(); opened = true; }
  if (routeBot) {
    const main = botMainThreadKey(routeBot);
    const thread = remote ?? route.thread;
    const selectedThreadId = thread && thread !== main ? thread : null;
    const focusThread = selectedThreadId ?? main;
    // Never an exchange with itself (#555): `?bot=career&exchange=career` opens the plain chat, and one this
    // refreshed roster no longer allows closes as an invalid exchange, its history entry replaced by the chat.
    const linkedExchange = query.get("exchange");
    const exchangeBotSlug = isExchangePeer(routeBot, bots.find((b) => b.slug === linkedExchange), localEnvironment()) ? linkedExchange : null;
    // The Bot's own chat is its plain view, as selectThread keeps it: presence then names the Bot, not a thread.
    (linkedExchange && !exchangeBotSlug ? asExchangeInvalidation : (update: () => void) => update())(() => set({
      selected: bots.includes(routeBot) ? routeBot.slug : `archived:${routeBot.mainThreadId}`,
      selectedThreadId,
      exchangeBotSlug,
      // Only a link that names a request sets one: the address the app has since rewritten (boot reads
      // it again once the gateway answers) no longer carries it, and must not drop a focus still pending.
      // A notification without one, clicked in an open app, drops a focus still waiting elsewhere.
      ...(route.request && focusThread ? { requestFocus: { thread: focusThread, request: route.request } } : warm ? { requestFocus: null } : {}),
      ...(warm ? { page: null, projectItemId: null, ...closing } : {}),
    }));
    opened = true;
  }
  if (route.room && (warm || !routeRoomOpened)) {
    routeRoomOpened = true;
    if (warm) { showRoom(route.room); set({ sideChat: null, requestFocus: null }); }
    else selectRoom(route.room);
    opened = true;
  }
  // Last, so opening Work or the Bot Map above can't close the sheet it would have opened.
  if (share) openShareRoute();
  return opened;
}

/**
 * A notification clicked while the app is open (the service worker asks; see sw.ts): open its
 * conversation in place instead of reloading the app. False when the link names nothing here yet,
 * so the worker loads it instead.
 */
export function openAppLink(url: string): boolean {
  if (get().auth !== "ready") return false;
  let target: URL;
  try { target = new URL(url, location.href); } catch { return false; }
  if (target.origin !== location.origin) return false;
  return openRoute(Object.values(get().bots), Object.values(get().historicalBots), { share: false, search: target.search, warm: true });
}

/**
 * Take ?share=<id> out of the URL before anything renders, and hold it until the sheet opens.
 * Navigation history rewrites the URL as soon as the app mounts, and an expired session goes
 * through sign-in first; sessionStorage keeps the id through both in this tab.
 */
function holdShareRoute() {
  const id = shareIdFromSearch(location.search);
  if (!id) return;
  heldShare = id;
  // Without storage the URL is the only copy that survives a sign-in reload, so it stays.
  try { sessionStorage.setItem(PENDING_SHARE, id); } catch { return; }
  const query = withoutShareParam(location.search);
  history.replaceState(history.state, "", `${location.pathname}${query ? `?${query}` : ""}${location.hash}`);
}

/** A share hands the app one route: the sheet over whatever was open, once the session is known. */
function openShareRoute() {
  let stored: string | null = null;
  try { stored = sessionStorage.getItem(PENDING_SHARE); sessionStorage.removeItem(PENDING_SHARE); } catch { /* storage may be unavailable */ }
  const id = heldShare ?? (isShareId(stored) ? stored : null);
  heldShare = null;
  if (id) set({ dialog: { kind: "share", id } });
}

// Tool rows load on demand; start alongside boot/cached copy when enabled so they paint with the chat.
const preloadToolActivity = (settings?: Settings | null) => {
  if (settings?.showToolActivity === true) void loadToolActivity().catch(() => {});
};

function openFromCopy(cachedBoot: CachedBoot) {
  storeShared.copied = true;
  set({ botsRoot: cachedBoot.botsRoot, executorUrl: cachedBoot.executorUrl, settings: cachedBoot.settings, settingsConfirmed: false, bots: Object.fromEntries(cachedBoot.bots.map((b) => [b.slug, b])), historicalBots: Object.fromEntries(cachedBoot.historical.map((b) => [`archived:${b.mainThreadId}`, b])) });
  preloadToolActivity(cachedBoot.settings);
  // The share waits for confirmLaunch: an expired session must keep it through sign-in.
  launchSearch = openRoute(cachedBoot.bots, cachedBoot.historical, { share: false }) ? null : location.search;
  void hydrateRooms();
  void loadRooms().catch(() => {});
  startRuntime();
  t3.connect();
  booted = true;
  set({ auth: "ready", offline: navigator.onLine === false });
}

export function signedOut(session: { accessLogin: boolean; passwordRequired: boolean }) {
  void forgetDeviceCopy();
  set({ auth: session.accessLogin ? "access" : session.passwordRequired ? "password" : "error" });
}

export function applyServerConfig(cfg: any) {
  if (!cfg || typeof cfg !== "object") return;
  const rawProviders: Provider[] = Array.isArray(cfg.providers) ? cfg.providers : get().allProviders;
  const readyProviders = rawProviders.filter((p: Provider) => p.enabled && p.status === "ready");
  const patch: Partial<ReturnType<typeof get>> = {
    allProviders: rawProviders,
    providers: readyProviders,
    providersLoaded: true,
  };
  if (cfg.settings && typeof cfg.settings === "object") {
    patch.providerModelPreferences = cfg.settings.providerModelPreferences ?? {};
    patch.snoozePresets = cfg.settings.snoozePresets ?? [];
    const rawDefault = cfg.settings.defaultModelSelection;
    patch.t3DefaultModel = rawDefault && typeof rawDefault === "object" && typeof rawDefault.instanceId === "string" && typeof rawDefault.model === "string"
      ? rawDefault
      : null;
    patch.fallbackModel = cfg.settings.fallbackModelSelection ?? null;
    patch.threadGroups = { ...get().threadGroups, local: threadGroupsSetting(cfg.settings) };
    patch.promptSuggestions = promptSuggestionsSetting(cfg.settings);
  }
  if (cfg.environment || "shellOlderSettled" in cfg || "threadFind" in cfg) {
    patch.runtimeFeatures = {
      shellOlderSettled: cfg.shellOlderSettled === true,
      threadFind: cfg.threadFind === true,
      threadResumeCompletionMarker: cfg.threadResumeCompletionMarker === true,
      sideChats: cfg.environment?.capabilities?.sideChats === true,
      threadForceStop: cfg.environment?.capabilities?.threadForceStop === true,
      voiceTranscription: cfg.environment?.capabilities?.voiceTranscription === true,
      freshContext: cfg.environment?.capabilities?.freshContext === true,
      scheduledTaskThreadModes: cfg.environment?.capabilities?.scheduledTaskThreadModes === true,
      scheduledTaskGateScripts: cfg.environment?.capabilities?.scheduledTaskGateScripts === true,
      linkThreadStream: cfg.environment?.capabilities?.linkThreadStream === true,
      htmlPreviewTheme: cfg.environment?.capabilities?.htmlPreviewTheme === true,
    };
  }
  set(patch);
}

async function loadProviders() {
  const cfg = await t3.call("server.getConfig", {}).catch(() => null);
  if (cfg) applyServerConfig(cfg);
}

/** Ask T3 Code to re-probe installed provider CLIs and logins, then update the store. */
export async function refreshProviders(): Promise<Provider[]> {
  await t3.call("server.refreshProviders", {}).catch(() => null);
  await loadProviders();
  return get().providers;
}

/** Transition out of local T3 setup mode once the gateway has activated a T3 token. */
export function completeT3Setup() {
  const wasPending = get().needsT3Setup;
  if (wasPending) set({ needsT3Setup: false, setupFlowActive: Object.keys(get().bots).length === 0 });
  t3.connect();
  t3.checkAlive();
  void loadMachines(true);
  void refreshBots();
}

function startRuntime() {
  if (runtimeStarted) return;
  let live = false;
  let failures = 0;
  t3.onState((connection) => {
    if (connection === "open") {
      const was = get().offline;
      live = true;
      failures = 0;
      set({ connection, offline: false });
      // The gateway is reachable: a launch from the saved copy that hasn't heard from it yet asks again.
      void confirmSettings();
      if (storeShared.copied && was) announce("Connected");
      return;
    }
    if (connection !== "closed") return set({ connection });
    failures++;
    const known = navigator.onLine === false || live;
    const offlineNow = known || get().offline || (storeShared.copied && failures >= 2);
    if (offlineNow && !get().offline) announce(navigator.onLine === false ? "Offline. Showing saved copies." : "Disconnected. Showing saved copies.");
    set({ connection, offline: offlineNow });
  });
  t3.onReconnect(() => {
    subscribeShell();
    subscribeTasks();
    void loadProviders();
    void loadArchivedThreads();
    resubscribeThreads();
    void flushPendingOutbox();
  });
  const resyncRooms = () => {
    void loadRooms().catch(() => {});
    const roomId = get().selectedRoom;
    if (roomId) void loadRoom(roomId, true);
  };
  const wake = () => {
    if (document.visibilityState === "visible") {
      for (const client of allT3Clients()) client.checkAlive();
      void loadPendingDrafts();
    }
  };
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("online", () => {
    if (get().offline && get().connection === "open") {
      set({ offline: false });
      announce("Connected");
    }
    wake();
    void confirmSettings();
    void refreshBots();
    resyncRooms();
    void loadMachines();
    void flushPendingOutbox();
    resumeGatewayEvents();
  });
  window.addEventListener("pageshow", wake);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushCache(); });
  window.addEventListener("pagehide", flushCache);
  try {
    forgetListener = new BroadcastChannel(FORGET_CHANNEL);
    forgetListener.onmessage = () => stopSaving();
    (forgetListener as BroadcastChannel & { unref?: () => void }).unref?.();
  } catch { /* a single tab is all there is */ }
  window.addEventListener("offline", () => {
    if (!get().offline) announce(storeShared.copied ? "Offline. Showing saved copies." : "Offline.");
    set({ offline: true });
  });
  watchDrafts(() => void loadPendingDrafts());
  void loadPendingDrafts();
  // Event-driven updates via /api/events SSE (replaces 5s bot poll, 2s room poll, and 60s machine poll).
  startGatewayEvents({
    onBots: () => { if (navigator.onLine !== false) refreshBotsAfterEvent(); },
    onRooms: resyncRooms,
    onMachines: () => { if (navigator.onLine !== false) void loadMachines(true); },
    onMcp: notifyMcpChange,
    onSetup: (data) => {
      if (data.needsT3 === false && get().needsT3Setup) completeT3Setup();
    },
    onFeedback: (data) => {
      const current = get().settings;
      if (data.mode && current && current.githubFeedback !== data.mode) {
        set({ settings: { ...current, githubFeedback: data.mode } });
      }
      notifyFeedbackChange(data);
    },
    onReconnect: () => {
      void refreshBots();
      resyncRooms();
      void loadMachines();
      notifyMcpChange();
      notifyFeedbackChange({ action: "reconnect" });
    },
  });
  runtimeStarted = true;
}

export function resetBootForTest() {
  booted = false;
  bootRequest = null;
  routeRoomOpened = false;
  launchSearch = null;
  heldShare = null;
  storeShared.forgetting = false;
}

let clearAnnouncement: ReturnType<typeof setTimeout> | undefined;
export function announce(text: string) {
  clearTimeout(clearAnnouncement);
  set({ announcement: text });
  clearAnnouncement = setTimeout(() => set({ announcement: "" }), 4_000);
}

export async function forgetDeviceCopy() {
  try { const channel = new BroadcastChannel(FORGET_CHANNEL); channel.postMessage("forget"); channel.close(); } catch { /* no other tabs to tell */ }
  stopSaving();
  await clearCache().catch(() => {});
}

function stopSaving() {
  storeShared.forgetting = true;
  for (const timer of storeShared.cacheTimers.values()) clearTimeout(timer);
  storeShared.cacheTimers.clear();
  stopCacheWrites();
  clearOutbox();
  resetAssetCopies();
}

export async function loadVault() {
  const items = await vaultApi.list().catch(() => null);
  if (items) set({ vault: items });
  return items;
}

type MachinesLoadResult = Awaited<ReturnType<typeof api.machines>> | null;
let machinesLoadSeq = 0;
let latestFreshSeq = 0;
let activeFreshCount = 0;
let latestMachinesLoad: { seq: number; promise: Promise<MachinesLoadResult> } | null = null;
let latestFreshLoad: { seq: number; promise: Promise<MachinesLoadResult> } | null = null;

export function loadMachines(fresh = false): Promise<MachinesLoadResult> {
  // Never let a non-fresh cached read supersede an in-flight forced probe.
  if (!fresh && activeFreshCount > 0 && latestFreshLoad) return latestFreshLoad.promise;
  const seq = ++machinesLoadSeq;
  if (fresh) {
    latestFreshSeq = seq;
    activeFreshCount += 1;
  }
  const promise: Promise<MachinesLoadResult> = (async (): Promise<MachinesLoadResult> => {
    try {
      const result = await api.machines(fresh).catch(() => null);
      // If a newer loadMachines call started while this one was in flight, wait for and return that newer result
      // instead of handing callers stale data as if it were fresh.
      if (seq !== machinesLoadSeq) return latestMachinesLoad && latestMachinesLoad.seq !== seq ? latestMachinesLoad.promise : null;
      if (!fresh && seq < latestFreshSeq && latestFreshLoad) return latestFreshLoad.promise;
      if (result) {
        // Only a T3 that answered names this machine; "local" is a placeholder, so keep the last id seen.
        const local = result.machines?.find((machine) => machine.local);
        if (local?.status === "online") setLocalEnvironment(local.environmentId);
        // A link opened before this answer named this machine by id: open it as the local thread it is.
        const selected = get().selectedThreadId;
        const target = selected ? threadTarget(selected) : null;
        set({ machines: result.machines, ...(target && !target.environmentId && target.threadId !== selected ? { selectedThreadId: target.threadId } : {}) });
        syncRemoteShells(result.machines);
        syncRemoteTasks(result.machines);
        // Remember peer Threebot URLs so this browser/PWA can fail over if this host goes down.
        const nodes: Array<{ url: string; label: string; environmentId?: string }> = (result.machines ?? []).flatMap((m) =>
          m.threebotUrl ? [{ url: m.threebotUrl, label: m.label, environmentId: m.environmentId }] : []);
        if (typeof location !== "undefined" && location.origin.startsWith("http")) {
          nodes.push({ url: location.origin, label: local?.label ?? location.hostname, environmentId: local?.environmentId });
        }
        if (nodes.length) rememberNodes(nodes);
      }
      return result;
    } finally {
      if (fresh) {
        activeFreshCount = Math.max(0, activeFreshCount - 1);
        if (activeFreshCount === 0 && latestFreshLoad?.seq === seq) latestFreshLoad = null;
      }
    }
  })();
  latestMachinesLoad = { seq, promise };
  if (fresh) latestFreshLoad = { seq, promise };
  return promise;
}

export function machineOf(threadId: string | null | undefined, machines = get().machines): Machine | undefined {
  const environmentId = threadId ? threadTarget(threadId).environmentId : undefined;
  return environmentId ? machines?.find((machine) => machine.environmentId === environmentId) : undefined;
}

/** Whether a machine signs files: this one, or one paired directly. T3's link (or no route) signs none. */
export function machineSigns(environmentId: string | undefined, machines = get().machines) {
  const route = environmentId ? machines?.find((machine) => machine.environmentId === environmentId)?.route : "local";
  return route === "local" || route === "direct";
}

/** Whether a thread's machine signs its files (see `machineSigns`). */
export function signsFiles(threadId: string | null | undefined, machines = get().machines) {
  return !!threadId && machineSigns(threadTarget(threadId).environmentId, machines);
}

export function linkedOnly(threadId: string | null | undefined) {
  const machine = machineOf(threadId);
  return machine?.route === "linked" || machine?.route === "none";
}
