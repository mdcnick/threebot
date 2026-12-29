import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Maximize2, Minimize2, Monitor, PanelRightClose, X } from "lucide-react";
import { IconButton, Spinner } from "./ui";
import { useT } from "../i18n";
import { openDialog, useApp } from "../store";
import { MOBILE_LAYOUT_QUERY } from "../lib/layout";
import { canDock, closeComputerDock, DOCK_LIMITS, dockMaxWidth, forgetComputerOpened, setComputerCollapsed, setComputerExpanded, setComputerWidth, useComputerDock } from "../lib/computerDock";
import type { Bot } from "../lib/types";
import "./Computer.css";

// The browser view itself loads with the first open, like the full-screen viewer.
const ComputerView = lazy(() => import("./ComputerOverlay").then(module => ({ default: module.ComputerView })));

type AppState = ReturnType<typeof useApp.getState>;
const chatRoom = (main: HTMLElement, s: Pick<AppState, "detailsOpen" | "detailsWidth">) => main.getBoundingClientRect().width - (s.detailsOpen ? s.detailsWidth : 0);

/** Whether this Bot's computer can open beside its chat right now: a wide layout showing that chat. */
export function computerFitsBesideChat(slug: string) {
  if (typeof matchMedia === "function" && matchMedia(MOBILE_LAYOUT_QUERY).matches) return false;
  const s = useApp.getState();
  if (s.selected !== slug || s.page) return false;
  const main = document.querySelector<HTMLElement>(".app-main");
  return !!main && canDock(chatRoom(main, s));
}

const subscribeMedia = (listener: () => void) => {
  if (typeof matchMedia !== "function") return () => {};
  const query = matchMedia(MOBILE_LAYOUT_QUERY);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
};
const useNarrow = () => useSyncExternalStore(subscribeMedia, () => typeof matchMedia === "function" && matchMedia(MOBILE_LAYOUT_QUERY).matches, () => false);

/**
 * The computer docked beside chat. Collapsed, or with no room, it is a quiet rail holding no
 * stream; the browser tab stays open in T3 either way.
 */
export function ComputerDock({ bot, threadId }: { bot: Bot; threadId: string | null }) {
  const t = useT();
  const open = useComputerDock(s => s.slug === bot.slug && s.fullScreen !== bot.slug);
  const collapsed = useComputerDock(s => s.collapsed);
  const expanded = useComputerDock(s => s.expanded);
  const width = useComputerDock(s => s.width);
  const desktop = useApp(s => !!s.settings?.desktop);
  const detailsOpen = useApp(s => s.detailsOpen);
  const detailsWidth = useApp(s => s.detailsWidth);
  const [main, setMain] = useState<HTMLElement | null>(null);
  const [mainWidth, setMainWidth] = useState(0);
  const anchor = useCallback((element: HTMLElement | null) => { if (element?.parentElement) setMain(element.parentElement); }, []);
  useLayoutEffect(() => {
    if (!main) return;
    const measure = () => setMainWidth(main.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === "undefined") { window.addEventListener("resize", measure); return () => window.removeEventListener("resize", measure); }
    const observer = new ResizeObserver(measure);
    observer.observe(main);
    return () => observer.disconnect();
  }, [main]);
  if (!open || desktop || !threadId) return null;
  // Measure before subscribing, including when returning to a Bot in a narrower window.
  const room = mainWidth - (detailsOpen ? detailsWidth : 0);
  const fits = canDock(room);
  const max = dockMaxWidth(room);
  const shown = expanded ? max : Math.min(width, max);
  const close = () => { closeComputerDock(); forgetComputerOpened(bot.slug); };
  if (collapsed || !fits) return <div ref={anchor} className="computer-dock-rail">
    <IconButton aria-label={t("computer.show", { name: bot.name })} title={t("computer.show", { name: bot.name })} onClick={() => fits ? setComputerCollapsed(false) : openDialog({ kind: "computer", slug: bot.slug })}><Monitor size={17} /></IconButton>
    <IconButton aria-label={t("computer.closePanel")} title={t("computer.closePanel")} onClick={close}><X size={16} /></IconButton>
  </div>;
  return <>
    <DockDivider width={shown} max={max} />
    <div ref={anchor} className="computer-dock" style={{ width: shown }}>
      <Suspense fallback={<div role="status" className="m-auto flex items-center gap-2 text-[14px]"><Spinner size={18} />{t("computer.checking")}</div>}>
        <ComputerView key={`${bot.slug}:${threadId}`} bot={bot} threadId={threadId} variant="dock" actions={<>
          <IconButton aria-label={t("computer.expand")} aria-pressed={expanded} title={expanded ? t("computer.restore") : t("computer.expand")} onClick={() => setComputerExpanded(!expanded)}>{expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</IconButton>
          <IconButton aria-label={t("computer.collapse")} title={t("computer.collapse")} onClick={() => setComputerCollapsed(true)}><PanelRightClose size={17} /></IconButton>
          <IconButton aria-label={t("computer.closePanel")} title={t("computer.closePanel")} onClick={close}><X size={17} /></IconButton>
        </>} />
      </Suspense>
    </div>
  </>;
}

/** A draggable, keyboard-operable edge between chat and the panel. The panel is on the right, so Left widens it. */
export function DockDivider({ width, max, label, onResize = setComputerWidth }: { width: number; max: number; label?: string; onResize?: (width: number, persist: boolean) => void }) {
  const t = useT();
  const start = useRef<{ x: number; width: number; latest?: number } | null>(null);
  useEffect(() => () => document.documentElement.classList.remove("resizing-columns"), []);
  const resize = (next: number, persist = true) => onResize(Math.min(max, next), persist);
  const finish = () => {
    if (!start.current) return;
    const { latest } = start.current;
    start.current = null;
    if (latest !== undefined) resize(latest);
    document.documentElement.classList.remove("resizing-columns");
  };
  return <div className="computer-dock-divider" role="separator" tabIndex={0} aria-label={label ?? t("computer.resize")} aria-orientation="vertical" aria-valuemin={DOCK_LIMITS.min} aria-valuemax={max} aria-valuenow={width}
    onPointerDown={event => { if (!event.isPrimary || event.button !== 0) return; event.preventDefault(); start.current = { x: event.clientX, width }; event.currentTarget.setPointerCapture?.(event.pointerId); document.documentElement.classList.add("resizing-columns"); }}
    onPointerMove={event => {
      const drag = start.current;
      if (!drag || (drag.latest === undefined && event.clientX === drag.x)) return;
      drag.latest = drag.width - (event.clientX - drag.x);
      resize(drag.latest, false);
    }}
    onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
    onDoubleClick={() => resize(DOCK_LIMITS.initial)}
    onKeyDown={event => {
      const step = event.shiftKey ? 64 : 16;
      const next = event.key === "ArrowLeft" ? width + step : event.key === "ArrowRight" ? width - step : event.key === "Home" ? max : event.key === "End" ? DOCK_LIMITS.min : null;
      if (next === null) return;
      event.preventDefault(); resize(next);
    }}>
    <span className="absolute inset-y-0 -left-1 w-2 cursor-col-resize touch-none hover:bg-accent/20" />
  </div>;
}

/**
 * The quiet way back to a computer opened earlier this session: a header icon, only after the
 * person opened it, and not while the panel is already beside the chat. On a phone it reopens
 * the full-screen viewer over the same chat, so the draft, scroll position and tab are kept.
 */
export function ComputerReturnButton({ bot }: { bot: Bot }) {
  const t = useT();
  const opened = useComputerDock(s => !!s.opened[bot.slug]);
  const docked = useComputerDock(s => s.slug === bot.slug);
  const narrow = useNarrow();
  if (!opened || (docked && !narrow)) return null;
  const label = t("computer.return", { name: bot.name });
  return <IconButton className="computer-return" aria-label={label} title={label} onClick={() => openDialog({ kind: "computer", slug: bot.slug })}><Monitor size={17} /></IconButton>;
}
