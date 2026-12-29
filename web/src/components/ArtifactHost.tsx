import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { canDock, closeComputerDock, dockMaxWidth, dockWidth, useComputerDock } from "../lib/computerDock";
import { useT } from "../i18n";
import { useApp } from "../store";
import { DockDivider } from "./ComputerDock";
import { ArtifactContext, type Artifact, type PageVersion } from "./ArtifactAction";
import { IconButton, Spinner } from "./ui";
import { optionalView } from "./optionalView";
import "./ArtifactHost.css";

const Sheet = optionalView(() => import("./ResourceSheet").then((module) => module.default));
const WIDTH_KEY = "bot.artifact.width";

/** Holds one file or page open beside the chat it came from. It shares its place with Details and the Computer: opening one closes the others. */
export function ArtifactHost({ children, narrow, threadId }: { children: ReactNode; narrow: boolean; threadId: string | null }) {
  const t = useT();
  const anchor = useRef<HTMLSpanElement>(null);
  const [available, setAvailable] = useState(0);
  useLayoutEffect(() => {
    const main = anchor.current?.parentElement;
    if (!main) return;
    const measure = () => setAvailable(main.clientWidth || window.innerWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(main);
    return () => observer.disconnect();
  }, []);
  const fits = !narrow && canDock(available);
  const [width, setWidth] = useState(() => { try { return dockWidth(localStorage.getItem(WIDTH_KEY)); } catch { return dockWidth(null); } });
  const revision = useRef(0);
  const [selected, setSelected] = useState<{ key: number; artifact: Artifact; threadId: string | null } | null>(null);
  // Focus returns to whatever opened the preview, or to the composer when that control was in a closed viewer.
  const opener = useRef<Element | null>(null);
  const details = useApp((s) => s.detailsOpen);
  const computer = useComputerDock((s) => s.slug);
  const actions = useMemo(() => ({
    open: fits ? (artifact: Artifact) => {
      useApp.setState({ detailsOpen: false });
      closeComputerDock();
      opener.current = document.activeElement;
      setSelected({ key: ++revision.current, artifact, threadId });
    } : null,
    update: (page: PageVersion) => setSelected((current) => current?.artifact.page?.id === page.id && current.artifact.page.html !== page.html
      ? { ...current, artifact: { ...current.artifact, page } } : current),
  }), [fits, threadId]);
  const visible = selected && selected.threadId === threadId && !details && !computer ? selected : null;
  useEffect(() => { if (!visible) setSelected(null); }, [visible]);
  const close = useCallback(() => {
    setSelected(null);
    requestAnimationFrame(() => {
      const back = opener.current?.isConnected && opener.current !== document.body ? opener.current : document.querySelector(".chat-composer textarea");
      if (back instanceof HTMLElement) back.focus({ preventScroll: true });
    });
  }, []);
  const max = dockMaxWidth(available);
  const shown = Math.min(width, max);
  const status = (message: ReactNode) => fits ? <aside className="preview-dock" style={{ width: shown }} aria-label={t("chat.preview.label")}>
    <header className="preview-dock-header"><span className="flex-1" /><IconButton className="preview-button" aria-label={t("chat.preview.close")} title={t("chat.preview.close")} onClick={close}><X size={18} /></IconButton></header>
    {message}
  </aside> : null;
  return <ArtifactContext value={actions}>
    {children}
    <span hidden ref={anchor} />
    {visible && <>
      {fits && <DockDivider width={shown} max={max} label={t("chat.preview.resize")} onResize={(value, persist) => {
        const next = dockWidth(value);
        setWidth(next);
        if (persist) try { localStorage.setItem(WIDTH_KEY, String(next)); } catch { /* View memory is optional. */ }
      }} />}
      {/* With no room left (a resized window), the same file continues in the usual sheet. */}
      <Sheet key={visible.key} {...visible.artifact} onClose={close} dock={{ width: fits ? shown : null }}
        loading={status(<p role="status" className="preview-dock-status"><Spinner size={16} />{t("common.loading")}</p>)}
        failed={status(<p role="alert" className="preview-dock-status">{t("chat.preview.unavailable")}</p>)} />
    </>}
  </ArtifactContext>;
}
