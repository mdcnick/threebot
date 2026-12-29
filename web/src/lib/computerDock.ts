import { create } from "zustand";
import type { BrowserTab } from "./previewApi";

// Where the Bot's computer is shown: docked beside its chat on a wide screen, or the
// full-screen viewer otherwise. This is view memory only: no setting, no server state.

export const DOCK_LIMITS = { min: 360, max: 1200, initial: 480 };
/** The chat keeps at least this much room beside the panel. */
export const CHAT_MIN_WIDTH = 380;
const WIDTH_KEY = "bot.computer.width";

export function dockWidth(value: unknown) {
  const width = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : DOCK_LIMITS.initial;
  return Number.isFinite(width) ? Math.round(Math.max(DOCK_LIMITS.min, Math.min(DOCK_LIMITS.max, width))) : DOCK_LIMITS.initial;
}
/** Whether a main area this wide fits the chat and the panel side by side. */
export const canDock = (available: number) => available >= CHAT_MIN_WIDTH + DOCK_LIMITS.min;
/** The widest the panel may be in this main area, leaving the chat its minimum. */
export const dockMaxWidth = (available: number) => Math.max(DOCK_LIMITS.min, Math.min(DOCK_LIMITS.max, Math.floor(available - CHAT_MIN_WIDTH)));

export type ComputerZoom = "fit" | "actual";
/** The tab shown for one conversation, and whether the person pinned it. */
export type TabMemory = { tabId: string; pinned: boolean };
type DockState = {
  /** The Bot whose computer is docked, or null. */
  slug: string | null;
  /** Only a mounted full-screen viewer needs the dock to yield its stream. */
  fullScreen: string | null;
  collapsed: boolean;
  expanded: boolean;
  width: number;
  zoom: ComputerZoom;
  tabs: Record<string, TabMemory>;
  /** Bots whose computer was opened this session: their chat offers a quiet way back. */
  opened: Record<string, true>;
};

function storedWidth() {
  try { return dockWidth(localStorage.getItem(WIDTH_KEY)); } catch { return DOCK_LIMITS.initial; }
}
export const useComputerDock = create<DockState>(() => ({ slug: null, fullScreen: null, collapsed: false, expanded: false, width: storedWidth(), zoom: "fit", tabs: {}, opened: {} }));

export function dockComputer(slug: string) {
  useComputerDock.setState(s => ({ slug, collapsed: false, expanded: s.slug === slug && s.expanded, opened: s.opened[slug] ? s.opened : { ...s.opened, [slug]: true } }));
}
export function closeComputerDock() {
  useComputerDock.setState({ slug: null, collapsed: false, expanded: false });
}
export const setComputerCollapsed = (collapsed: boolean) => useComputerDock.setState({ collapsed, ...(collapsed ? { expanded: false } : {}) });
export const setComputerExpanded = (expanded: boolean) => useComputerDock.setState({ expanded, collapsed: false });
export const setComputerZoom = (zoom: ComputerZoom) => useComputerDock.setState({ zoom });
export function setComputerWidth(value: number, persist = true) {
  const width = dockWidth(value);
  useComputerDock.setState({ width, expanded: false });
  if (persist) try { localStorage.setItem(WIDTH_KEY, String(width)); } catch { /* View memory is optional. */ }
}
export function markComputerOpened(slug: string) {
  if (!useComputerDock.getState().opened[slug]) useComputerDock.setState(s => ({ opened: { ...s.opened, [slug]: true } }));
}
export function forgetComputerOpened(slug: string) {
  useComputerDock.setState(s => { const { [slug]: _, ...opened } = s.opened; return { opened }; });
}
export function rememberComputerTab(threadKey: string, memory: TabMemory) {
  const previous = useComputerDock.getState().tabs[threadKey];
  if (previous?.tabId === memory.tabId && previous.pinned === memory.pinned) return;
  useComputerDock.setState(s => ({ tabs: { ...s.tabs, [threadKey]: memory } }));
}

/**
 * Following the Bot. T3 reports no "active tab", so the tab the Bot most recently opened,
 * navigated or started loading stands in for it. Title updates alone don't move the view.
 */
export function followTab(tabs: readonly BrowserTab[], previous: ReadonlyMap<string, string> | null, current: string | null) {
  const signatures = new Map(tabs.map(tab => [tab.tabId, `${tab.status}\n${tab.url}`]));
  let tabId = current && signatures.has(current) ? current : null;
  if (previous) for (const tab of tabs) if (previous.get(tab.tabId) !== signatures.get(tab.tabId)) tabId = tab.tabId;
  return { tabId: tabId ?? tabs.at(-1)?.tabId ?? null, signatures };
}

export const MAX_FRAME_WIDTH = 7680;
export const MAX_FRAME_HEIGHT = 4320;

/** The frame size worth asking T3 for: what the screen shows, in device pixels. */
export function frameCapFor(box: { width: number; height: number }, viewport: { width: number; height: number }, zoom: ComputerZoom, pixelRatio: number) {
  const ratio = Math.max(1, Math.min(3, Number.isFinite(pixelRatio) ? pixelRatio : 1));
  const shown = zoom === "actual" ? viewport : box;
  return { maxWidth: Math.max(1, Math.min(MAX_FRAME_WIDTH, Math.round(shown.width * ratio))), maxHeight: Math.max(1, Math.min(MAX_FRAME_HEIGHT, Math.round(shown.height * ratio))) };
}
