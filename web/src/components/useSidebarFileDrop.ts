import { useEffect, useRef, type DragEvent } from "react";
import { botMainThreadKey, closeSideChat, machineOf, mainThread, select, selectRoom, useApp } from "../store";
import { composerBlocked, eventElement, isFileDrag, trackInternalDrags } from "./ComposerFileDrop";

export function useSidebarFileDrop() {
  const hovered = useRef<HTMLElement | null>(null);
  const clear = () => {
    hovered.current?.removeAttribute("data-file-hover");
    hovered.current = null;
  };
  useEffect(() => {
    const releaseInternal = trackInternalDrags(window);
    window.addEventListener("blur", clear);
    window.addEventListener("dragend", clear);
    return () => {
      window.removeEventListener("blur", clear);
      window.removeEventListener("dragend", clear);
      releaseInternal();
    };
  }, []);

  const drag = (event: DragEvent) => {
    const targetEl = eventElement(event.target);
    const aside = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    if (!isFileDrag(event.nativeEvent) || !targetEl || !aside || composerBlocked(aside)) return clear();
    // Swallow file drags over non-row sidebar areas so they neither navigate to file://
    // nor bubble into ComposerFileDrop and upload into the open chat.
    event.preventDefault();
    const row = targetEl.closest<HTMLElement>("[data-drop-bot], [data-drop-room]");
    if (!row) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
      return clear();
    }
    const { dropBot: slug, dropRoom: room } = row.dataset;
    const state = useApp.getState();
    const bot = slug ? state.bots[slug] : undefined;
    const route = bot ? machineOf(botMainThreadKey(bot), state.machines)?.route : undefined;
    if (slug && (!bot || mainThread(bot)?.archivedAt || route === "linked" || route === "none")) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
      return clear();
    }
    if (room && !state.rooms[room]) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
      return clear();
    }
    if (event.type !== "drop") {
      if (hovered.current !== row) {
        clear();
        hovered.current = row;
        row.setAttribute("data-file-hover", "");
      }
      return;
    }
    clear();
    const files = Array.from(event.dataTransfer.files);
    if (!files.length) return;
    if (slug) {
      closeSideChat();
      select(slug);
    } else if (room && (state.page !== "room" || state.selectedRoom !== room)) {
      selectRoom(room);
    }
    // Only the requested composer can take the files. Cancel if the user navigates
    // away while a room is still loading.
    const target = slug ? `bot:${slug}` : `room:${room}`;
    const previous = state.sidebarDrop;
    const pending = { target, files: previous?.target === target ? previous.files.concat(files) : files };
    useApp.setState({ sidebarDrop: pending });
    const unsubscribe = useApp.subscribe(s => {
      if (s.sidebarDrop !== pending) return unsubscribe();
      const active = slug
        ? !s.page && s.selected === slug && !s.selectedThreadId
        : s.page === "room" && s.selectedRoom === room && !s.roomGone;
      if (!active) {
        unsubscribe();
        useApp.setState({ sidebarDrop: undefined });
      }
    });
  };
  const leave = (event: DragEvent) => {
    if (!(event.target instanceof Node) || !hovered.current?.contains(event.target)) return;
    if (!(event.relatedTarget instanceof Node) || !hovered.current.contains(event.relatedTarget)) clear();
  };
  return { onDragEnter: drag, onDragOver: drag, onDrop: drag, onDragLeave: leave };
}
