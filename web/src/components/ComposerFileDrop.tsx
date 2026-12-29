import { useEffect, useEffectEvent, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useT } from "../i18n";
import { useApp } from "../store";

export const BOT_DRAG = "application/x-threebot-bot";
export const INTERNAL_DRAG = "application/x-threebot-internal";

const internalDragWatchers = new WeakMap<Window, { count: number; cleanup: () => void }>();

export function trackInternalDrags(win: Window | null) {
  if (!win) return () => {};
  let entry = internalDragWatchers.get(win);
  if (!entry) {
    const controller = new AbortController();
    const mark = (event: DragEvent) => {
      try {
        event.dataTransfer?.setData?.(INTERNAL_DRAG, "");
      } catch {
        // Synthetic or restricted DataTransfer objects may reject writes.
      }
    };
    win.addEventListener("dragstart", mark, { capture: true, signal: controller.signal });
    entry = {
      count: 0,
      cleanup: () => {
        controller.abort();
        internalDragWatchers.delete(win);
      },
    };
    internalDragWatchers.set(win, entry);
  }
  entry.count++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.count--;
    if (entry.count <= 0) entry.cleanup();
  };
}

export function eventElement(target: EventTarget | null): Element | null {
  return target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
}

export function isFileDrag(event: DragEvent) {
  const types = Array.from(event.dataTransfer?.types ?? []);
  return !event.defaultPrevented && types.includes("Files") && !types.includes(BOT_DRAG) && !types.includes(INTERNAL_DRAG);
}

export function composerBlocked(el: HTMLElement | null): boolean {
  if (!el || el.matches(":disabled") || useApp.getState().dialog || el.closest("[inert]")) return true;
  for (const modal of el.ownerDocument.querySelectorAll('[data-bot-modal], [aria-modal="true"], dialog[open]')) {
    if (!modal.contains(el)) return true;
  }
  return false;
}

export function ComposerFileDrop({ textarea, onFiles, target, activate }: {
  textarea: RefObject<HTMLTextAreaElement | null>;
  onFiles: (files: FileList | File[]) => void;
  target?: string;
  activate?: (el: HTMLTextAreaElement) => void;
}) {
  const t = useT();
  const [pane, setPane] = useState<Element | null>(null);
  const attach = useEffectEvent(onFiles);
  const pending = useApp(s => s.sidebarDrop?.target === target ? s.sidebarDrop : undefined);

  // A room can finish loading after the drop. Wait for the new composer's focus setup,
  // then claim the files once, even when Strict Mode replays the mount.
  useEffect(() => {
    if (!pending) return;
    queueMicrotask(() => {
      const el = textarea.current;
      if (!el || !el.isConnected || useApp.getState().sidebarDrop !== pending) return;
      useApp.setState({ sidebarDrop: undefined });
      if (composerBlocked(el)) return;
      attach(pending.files);
      activate?.(el);
      el.focus({ preventScroll: true });
    });
  }, [pending, textarea, activate]);

  useEffect(() => {
    const releaseInternal = trackInternalDrags(window);
    let current: EventTarget | null = null;
    const clear = () => {
      current = null;
      setPane(null);
    };
    const drag = (event: DragEvent) => {
      const el = textarea.current;
      if (!isFileDrag(event) || !el || composerBlocked(el)) return clear();
      // A side chat leaves the main composer mounted. Only the pane under the drag owns it.
      const targetEl = eventElement(event.target);
      const sheet = targetEl?.closest(".side-chat-sheet") ?? null;
      if (sheet !== el.closest(".side-chat-sheet")) return clear();
      if (!sheet && (useApp.getState().exchangeBotSlug || targetEl?.closest(".bot-exchange"))) return clear();

      // Keep drops outside the chat pane (such as Details or ComputerDock) from attaching here
      // or navigating the tab to file://.
      const scope = el.closest(".side-chat-sheet") ?? el.closest(".chat-view");
      if (scope && targetEl && !scope.contains(targetEl)) {
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
        return clear();
      }

      event.preventDefault();
      if (event.type === "drop") {
        clear();
        if (event.dataTransfer?.files.length) attach(event.dataTransfer.files);
      } else {
        current = event.target;
        setPane(el.closest(".chat-view") ?? el.ownerDocument.body);
      }
    };
    // Entering another element (including the overlay) precedes leaving the old one.
    const leave = (event: DragEvent) => {
      if (event.target === current || event.target === window || event.target === document) clear();
    };
    const controller = new AbortController();
    const { signal } = controller;
    window.addEventListener("dragenter", drag, { signal });
    window.addEventListener("dragover", drag, { signal });
    window.addEventListener("drop", drag, { signal });
    window.addEventListener("dragleave", leave, { signal });
    window.addEventListener("dragend", clear, { signal });
    window.addEventListener("blur", clear, { signal });
    return () => {
      controller.abort();
      releaseInternal();
    };
  }, [textarea]);

  // Cover embedded HTML frames once the parent document sees a drag event so they can't take the drop away from the chat.
  return pane && createPortal(
    <div className="composer-file-drop absolute inset-0 z-20 grid place-items-center border-2 border-dashed border-line-strong bg-chat/75">
      <span className="pointer-events-none rounded-full bg-elevated px-5 py-3 text-sm font-medium text-fg shadow-[var(--shadow-pop)]">{t("chat.composer.dropFiles")}</span>
    </div>, pane,
  );
}
