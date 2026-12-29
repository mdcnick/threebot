import { columnWidth, MOBILE_LAYOUT_QUERY, type Column } from "../lib/layout";
import { isExchangePeer } from "../lib/botMessages";
import { chatOnScreen } from "../lib/notificationDots";
import { localEnvironment, threadClient, threadKey, threadTarget } from "../lib/t3";
import { get, set, useApp, type Dialog, type State, type ToastLink } from "./context";
import { stopRoomPoll } from "./roomsSlice";
import { flushThreadItems } from "./threadsSlice";

function visitBotMainThread(slug: string) {
  const state = get();
  const bot = state.bots[slug];
  if (!bot?.mainThreadId) return;
  const env = bot.activeEnvironmentId ?? bot.environmentId;
  const key = env && env !== "local" ? threadKey({ environmentId: env, threadId: bot.mainThreadId }) : bot.mainThreadId;
  // Selecting a Bot in a hidden tab or behind a modal is not reading its chat.
  const onScreen = chatOnScreen(state, bot, key, {
    visible: typeof document === "undefined" || document.visibilityState === "visible",
    narrow: typeof matchMedia === "function" && matchMedia(MOBILE_LAYOUT_QUERY).matches,
  });
  if (onScreen) threadClient(key).dispatch({ type: "thread.visit", threadId: threadTarget(key).threadId, visitedAt: new Date().toISOString() }).catch(() => {});
}

export function select(slug: string | null) {
  // The chat being left and the one opening show their latest streamed text, not a frame-old copy.
  flushThreadItems();
  stopRoomPoll();
  set({ selected: slug, selectedThreadId: null, exchangeBotSlug: null, page: null, projectItemId: null, selectedRoom: null, roomView: null, roomStale: false, roomMissing: false, roomGone: false, roomError: null });
  if (slug) {
    localStorage.setItem("bot.selected", slug);
    visitBotMainThread(slug);
  }
}

let invalidating = false;
/** True while an exchange closes because it turned out not to be one: its history entry is replaced, not left by going back. */
export const invalidatingExchange = () => invalidating;
/** Closes an exchange that names no other Bot (#555), say after Bot records changed or this machine named itself. */
export function dropInvalidExchange() {
  asExchangeInvalidation(() => set({ exchangeBotSlug: null }));
}
/** Runs an update that closes an exchange because it names no other Bot, as dropInvalidExchange does. */
export function asExchangeInvalidation(update: () => void) {
  invalidating = true;
  try { update(); } finally { invalidating = false; }
}

export function openExchange(otherSlug: string | null) {
  const state = get();
  if (otherSlug) {
    const other = state.bots[otherSlug] ?? state.historicalBots[otherSlug];
    if (!other) return;
    // A Bot has no exchange with itself, nor with another record that holds its own chat (#555).
    const selected = state.selected ? state.bots[state.selected] ?? Object.values(state.historicalBots).find((bot) => bot.slug === state.selected || `archived:${bot.mainThreadId}` === state.selected) : undefined;
    if (selected && !isExchangePeer(selected, other, localEnvironment())) return;
  }
  set({ exchangeBotSlug: otherSlug });
}

/**
 * Open the Routine detail of the Bot whose routine sent a handoff, with that handoff in view: from
 * either Bot's Activity, or from the other Bot's link on a handoff card.
 */
export function openRoutineHandoff(focus: { slug: string; routineId: string; handoffId: string }) {
  if (!get().bots[focus.slug]) return;
  select(focus.slug);
  set({ routineFocus: focus, detailsTab: "details" });
  setDetailsOpen(true);
}

/** Focus mode borrows the layout for a while: the saved panel preferences stay as they are. */
export function toggleFocusMode() {
  const { focusMode, detailsOpen, detailsBeforeFocus } = get();
  const narrow = typeof matchMedia === "function" && matchMedia(MOBILE_LAYOUT_QUERY).matches;
  set(focusMode
    ? { focusMode: false, detailsOpen: detailsBeforeFocus && !narrow }
    : { focusMode: true, detailsBeforeFocus: detailsOpen, detailsOpen: false });
  localStorage.setItem("bot.focus", focusMode ? "0" : "1");
}

export function setDetailsOpen(open: boolean) {
  if (open && get().focusMode) toggleFocusMode();
  set({ detailsOpen: open });
  localStorage.setItem("bot.details", open ? "1" : "0");
}

export function setSidebarCompact(compact: boolean) {
  // Focus mode hides the sidebar, so a toggle there brings it back as it was.
  if (get().focusMode) { toggleFocusMode(); return; }
  set({ sidebarCompact: compact });
  localStorage.setItem("bot.sidebar.compact", compact ? "1" : "0");
}

export function setColumnWidth({ column, width, persist = true }: { column: Column; width: number; persist?: boolean }) {
  const next = columnWidth(column, width);
  set(column === "sidebar" ? { sidebarWidth: next } : { detailsWidth: next });
  if (persist) localStorage.setItem(`bot.${column}.width`, String(next));
}

/**
 * Settings → Labs → Projects board. Off until the gateway's settings say otherwise: a saved copy the
 * app opened with may be out of date, and showing Projects reads the board.
 */
export const projectsEnabled = (s: Pick<State, "settings" | "settingsConfirmed">) => s.settingsConfirmed && s.settings?.beta?.projects === true;
export const useProjectsOn = () => useApp(projectsEnabled);
/** Executor's connected apps are a Labs feature (Settings → Labs), off unless switched on. */
export const useExecutorOn = () => useApp((s) => s.settings?.beta?.executor === true);
/** My Browser (Bots in the user's own browser) is a Labs feature, off unless switched on. */
export const useMyBrowserOn = () => useApp((s) => s.settings?.beta?.myBrowser === true);

/** Open the Projects page, optionally on one item. */
export function openProjects(itemId: string | null = null) {
  set({ page: "projects", projectItemId: itemId, exchangeBotSlug: null, dialog: null });
}

export function openBotMap() {
  set({ page: "map", projectItemId: null, exchangeBotSlug: null, dialog: null, detailsOpen: false });
}

export function openWork() {
  set({ page: "work", projectItemId: null, exchangeBotSlug: null, dialog: null, detailsOpen: false });
}

export function openDialog(dialog: Dialog) {
  set({ dialog });
}

/** Settings → Apps: what Bots can use (MCP servers and hosted apps), from the sidebar, ⌘K or a link. */
export function openApps() {
  set({ settingsPane: "apps", dialog: "settings" });
}

/** Open Settings on a specific pane and move focus into the new pane once any prior modal has closed. */
export function openSettingsPane(settingsPane: string) {
  set({ settingsPane, dialog: "settings" });
  if (typeof requestAnimationFrame !== "function") return;
  requestAnimationFrame(() => {
    const state = get();
    if (state.dialog !== "settings" || state.settingsPane !== settingsPane) return;
    const panel = document.querySelector<HTMLElement>(".settings-content");
    if (!panel) return;
    if (!panel.hasAttribute("tabindex")) panel.tabIndex = -1;
    panel.focus({ preventScroll: true });
  });
}

/**
 * Refresh Bots first, then atomically close open dialogs and select the newly imported Bot so mobile
 * history never pops back to the previous screen. Returns false if the Bot is not available yet.
 */
export async function openImportedBot(slug: string, refresh: () => Promise<void>): Promise<boolean> {
  try {
    await refresh();
  } catch {
    return false;
  }
  if (!get().bots[slug]) return false;
  flushThreadItems();
  stopRoomPoll();
  // Setting dialog: null and selected: slug in one state transition avoids triggering overlay history.back().
  set({ dialog: null, selected: slug, selectedThreadId: null, exchangeBotSlug: null, page: null, projectItemId: null, selectedRoom: null, roomView: null, roomStale: false, roomMissing: false, roomGone: false, roomError: null });
  localStorage.setItem("bot.selected", slug);
  visitBotMainThread(slug);
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      const state = get();
      if (state.dialog !== null || state.selected !== slug) return;
      const target = document.querySelector<HTMLElement>(".chat-composer textarea") ?? document.querySelector<HTMLElement>("main");
      if (!target) return;
      if (target.tagName === "MAIN" && !target.hasAttribute("tabindex")) target.tabIndex = -1;
      target.focus({ preventScroll: true });
    });
  }
  return true;
}

export function toast(msg: string, link: ToastLink | null = null) {
  set({ toast: msg, toastLink: link });
  window.setTimeout(() => get().toast === msg && set({ toast: null, toastLink: null }), msg.length > 80 || link ? 12_000 : 3500);
}
