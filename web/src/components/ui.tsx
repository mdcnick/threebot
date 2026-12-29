import clsx from "clsx";
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ButtonHTMLAttributes, type ReactNode, type Ref, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import "../mobile-settings.css";

export function IconButton({ className, children, ref, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { ref?: Ref<HTMLButtonElement> }) {
  return (
    <button
      ref={ref}
      type="button"
      {...rest}
      className={clsx(
        "grid size-8 place-items-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-40",
        className,
      )}
    >
      {children}
    </button>
  );
}

export function RoundButton({ className, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { ref?: Ref<HTMLButtonElement> }) {
  return (
    <button
      type="button"
      {...rest}
      className={clsx("grid size-[30px] place-items-center rounded-full border border-line bg-elevated/40 text-fg/80 transition-colors hover:bg-hover hover:text-fg", className)}
    >
      {children}
    </button>
  );
}

export function Pill({ variant = "primary", className, children, ref, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "soft" | "ghost" | "danger"; ref?: Ref<HTMLButtonElement> }) {
  return (
    <button
      ref={ref}
      type="button"
      {...rest}
      data-pill={variant}
      className={clsx(
        "inline-flex h-8 items-center justify-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium transition-[opacity,background] disabled:cursor-default disabled:opacity-40",
        variant === "primary" && "bg-pill text-pill-fg hover:opacity-90",
        variant === "soft" && "bg-pill-soft text-fg hover:bg-active",
        variant === "ghost" && "text-fg hover:bg-hover",
        variant === "danger" && "bg-danger text-white hover:opacity-90",
        className,
      )}
    >
      {children}
    </button>
  );
}

export function Switch({ checked, onChange, label, labelledBy, describedBy, busy, disabled }: { checked: boolean; onChange: (v: boolean) => void; label?: string; labelledBy?: string; describedBy?: string; busy?: boolean; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={labelledBy ? undefined : label}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      aria-busy={busy || undefined}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onChange(!checked);
      }}
      className={clsx("switch relative h-[22px] w-[38px] shrink-0 rounded-full transition-colors", checked ? "bg-pill" : "bg-active")}
    >
      <span className={clsx("absolute top-[3px] left-0 size-4 rounded-full shadow transition-transform", checked ? "translate-x-[19px] bg-pill-fg" : "translate-x-[3px] bg-white")} />
    </button>
  );
}

/** Focus and keys for the topmost modal panel: focus moves in, Tab stays in, Escape closes. */
export function useModalPanel(panel: RefObject<HTMLElement | null>, onClose: () => void, { active = true, initialFocus }: { active?: boolean; initialFocus?: RefObject<HTMLElement | null> } = {}) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!active) return;
    const elements = () => Array.from(panel.current?.querySelectorAll<HTMLElement>('button, a[href], input, textarea, select, [tabindex]') ?? []).filter((element) => !element.matches(':disabled, [tabindex="-1"], [hidden]') && element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden");
    if (Array.from(document.querySelectorAll("[data-bot-modal]")).at(-1) === panel.current && !panel.current?.contains(document.activeElement)) (initialFocus?.current ?? elements()[0] ?? panel.current)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (Array.from(document.querySelectorAll("[data-bot-modal]")).at(-1) !== panel.current) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); close.current(); }
      if (e.key !== "Tab") return;
      const list = elements();
      const first = list[0]; const last = list.at(-1);
      if (!first || !last) { e.preventDefault(); panel.current?.focus(); return; }
      if (e.shiftKey && (document.activeElement === first || !panel.current?.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (document.activeElement === last || !panel.current?.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);
}

export function Modal({ onClose, onBack, children, className, title, label = "Dialog", headerActions, backIcon, backdropStyle, backdropClassName, initialFocus }: { onClose: () => void; onBack?: () => void; children: ReactNode; className?: string; title?: ReactNode; label?: string; headerActions?: ReactNode; backIcon?: ReactNode; backdropStyle?: CSSProperties; backdropClassName?: string; initialFocus?: RefObject<HTMLElement | null> }) {
  const panel = useRef<HTMLDivElement>(null);
  const previousFocus = useRef(document.activeElement);
  const titleId = useId();
  useModalPanel(panel, onClose, { initialFocus });
  useEffect(() => () => {
    // A remembered control restores focus; the page itself was never a trigger, and focusing it would steal
    // the focus a closing dialog's caller set deliberately.
    if (previousFocus.current instanceof HTMLElement && previousFocus.current !== document.body && previousFocus.current.isConnected) previousFocus.current.focus({ preventScroll: true });
  }, []);
  return createPortal(
    <div style={backdropStyle} className={clsx("bot-modal-backdrop fixed inset-0 z-50 grid place-items-center bg-[var(--overlay)] p-4", backdropClassName)} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panel} data-bot-modal role="dialog" aria-modal="true" aria-labelledby={title !== undefined ? titleId : undefined} aria-label={title === undefined ? label : undefined} tabIndex={-1} className={clsx("pop-in flex max-h-[90dvh] min-w-0 flex-col overflow-y-auto rounded-2xl border border-line bg-elevated shadow-[var(--shadow-pop)]", className)}>
        {title !== undefined && (
          <div className="bot-modal-header flex min-h-12 shrink-0 items-center gap-2 border-b border-line pr-2 pl-4">
            {onBack && <IconButton onClick={onBack} aria-label="Back">{backIcon ?? <ChevronLeft size={20} />}</IconButton>}
            <IconButton className="bot-modal-dismiss" onClick={onClose} aria-label="Close">
              <X size={16} />
            </IconButton>
            <div id={titleId} className="bot-modal-title min-w-0 flex-1 break-words text-[14px] font-semibold">{title}</div>
            {headerActions}
          </div>
        )}
        {title === undefined && <div className="bot-mobile-only-header bot-modal-header"><IconButton onClick={onClose} className="bot-modal-dismiss" aria-label="Close"><X size={16} /></IconButton><span className="bot-modal-title">{label === "Dialog" ? "" : label}</span></div>}
        {children}
      </div>
    </div>, document.body,
  );
}

export type MenuItem = { label: string; icon?: ReactNode; onSelect?: () => void; items?: MenuItem[]; danger?: boolean; detail?: string; chevron?: boolean; disabled?: boolean; title?: string } | "divider";

export type MenuPoint = { clientX: number; clientY: number; preventDefault: () => void };

/**
 * A row that opens a menu: long-press on touch, right-click on a mouse. A long press swallows the
 * click, so the row does not navigate while its menu opens.
 */
export function HoldButton({ onMenu, onClick, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { onMenu: (point: MenuPoint) => void }) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const held = useRef(false);
  const cancel = () => { clearTimeout(timer.current); };
  useEffect(() => cancel, []);
  return <button
    {...props}
    onPointerDown={(event) => {
      if (event.pointerType === "mouse" || event.button !== 0) return;
      held.current = false;
      origin.current = { x: event.clientX, y: event.clientY };
      const point = { clientX: event.clientX, clientY: event.clientY, preventDefault() {} };
      timer.current = setTimeout(() => { held.current = true; onMenu(point); }, 500);
    }}
    onPointerMove={(event) => { if (origin.current && Math.hypot(event.clientX - origin.current.x, event.clientY - origin.current.y) > 12) cancel(); }}
    onPointerUp={cancel}
    onPointerCancel={cancel}
    onContextMenu={(event) => { event.preventDefault(); cancel(); if (!held.current) onMenu(event); }}
    onClick={(event) => { if (held.current) { held.current = false; event.preventDefault(); return; } onClick?.(event); }}
  />;
}

export function Menu({ items, onClose, x, y, flipX }: { items: MenuItem[]; onClose: () => void; x: number; y: number; flipX?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [submenu, setSubmenu] = useState<{ label: string; items: MenuItem[] } | null>(null);
  const [flyout, setFlyout] = useState<{ items: MenuItem[]; x: number; y: number; flipX: number } | null>(null);
  const hover = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(hover.current), []);
  const [placement, setPlacement] = useState({ left: x, top: y });
  const shown = submenu?.items ?? items;
  const trigger = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (flipX !== undefined) return; // Hover flyouts must leave keyboard focus on the parent.
    const active = document.activeElement;
    if (active instanceof HTMLElement && !ref.current?.contains(active) && active !== document.body) trigger.current = active;
    ref.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
  }, [submenu, flipX]);
  const navigate = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const { key } = event;
    if (key === "Escape" || (key === "ArrowLeft" && submenu)) {
      event.preventDefault();
      event.stopPropagation();
      if (submenu) setSubmenu(null);
      else { onClose(); trigger.current?.focus({ preventScroll: true }); }
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return;
    event.preventDefault();
    event.stopPropagation();
    clearTimeout(hover.current);
    setFlyout(null);
    const entries = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
    const index = entries.findIndex(entry => entry === document.activeElement);
    const next = key === "Home" ? 0 : key === "End" ? entries.length - 1 : (index + (key === "ArrowUp" ? -1 : 1) + entries.length) % entries.length;
    entries[next]?.focus();
  };
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    const place = () => setPlacement({
      // A flyout that doesn't fit on the right opens on its parent menu's left instead.
      left: Math.max(8, flipX !== undefined && x + box.offsetWidth + 8 > window.innerWidth ? flipX - box.offsetWidth : Math.min(x, window.innerWidth - box.offsetWidth - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - box.offsetHeight - 8)),
    });
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [x, y, flipX, shown]);
  useEffect(() => {
    const close = (e: PointerEvent) => !(e.target instanceof Element && e.target.closest(".app-menu")) && onClose();
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", key);
    };
  }, [onClose]);
  const fly = (target: HTMLElement, items?: MenuItem[]) => {
    const rect = target.getBoundingClientRect();
    setFlyout(items ? { items, x: rect.right, y: rect.top - 5, flipX: rect.left } : null);
  };
  return <>
    <div ref={ref} role="menu" onKeyDown={navigate} className="app-menu fixed z-[60] w-max min-w-[210px] rounded-xl p-1" style={placement}>
      {submenu && <button role="menuitem" onClick={() => setSubmenu(null)} className="app-menu-item flex w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px]"><span className="grid w-4 place-items-center opacity-80"><ChevronLeft size={14} /></span>{submenu.label}</button>}
      {shown.map((it, i) =>
        it === "divider" ? (
          <div key={i} className="my-1 h-px bg-line" />
        ) : (
          <button
            key={i}
            role="menuitem"
            title={it.title}
            aria-haspopup={it.items ? "menu" : undefined}
            disabled={it.disabled}
            // A short wait lets the pointer cross other items on its way to the open submenu.
            onPointerEnter={(e) => { const target = e.currentTarget; if (e.pointerType === "mouse") hover.current = setTimeout(() => fly(target, it.items), 100); }}
            onPointerLeave={() => clearTimeout(hover.current)}
            onClick={(e) => {
              if (it.items && "pointerType" in e.nativeEvent && e.nativeEvent.pointerType === "mouse") return fly(e.currentTarget, it.items);
              if (it.items) { clearTimeout(hover.current); setFlyout(null); return setSubmenu({ label: it.label, items: it.items }); }
              onClose();
              it.onSelect?.();
            }}
            className={clsx("app-menu-item flex w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] disabled:opacity-40", it.danger && "text-danger")}
          >
            <span className="grid w-4 place-items-center opacity-80">{it.icon}</span>
            <span className={clsx("min-w-0 truncate", it.detail ? "shrink-0" : "flex-1")}>{it.label}</span>
            {it.detail && <span className="min-w-0 flex-1 truncate text-right text-muted">{it.detail}</span>}
            {it.title && <span className="sr-only"> — {it.title}</span>}
            {(it.items || it.chevron) && <ChevronRight size={14} className="shrink-0 opacity-60" />}
          </button>
        ),
      )}
    </div>
    {flyout && <Menu {...flyout} onClose={onClose} />}
  </>;
}

export function Spinner({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className="animate-spin">
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}
