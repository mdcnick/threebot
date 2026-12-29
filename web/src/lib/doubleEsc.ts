import { useEffect, useRef, useState } from "react";

/** How long the first Esc stays armed. Long enough to press twice, short enough not to surprise. */
export const DOUBLE_ESC_WINDOW_MS = 1000;

export type EscapeLike = {
  key: string;
  keyCode?: number;
  repeat?: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
};

/** An Esc that may mean Stop: not a held key, not an IME composition, and not already used. */
export function isStopEscape(event: EscapeLike) {
  return event.key === "Escape" && event.keyCode !== 229 && event.repeat !== true && event.isComposing !== true && event.defaultPrevented !== true;
}

// Anything that owns Escape itself: dialogs and modals, menus and the mention list, popovers.
const OVERLAY_SELECTOR = [
  "[data-bot-modal]",
  "[data-popover]",
  "[aria-modal='true']",
  "[role='dialog']",
  "[role='alertdialog']",
  "[role='menu']",
  "[role='listbox']",
  "dialog[open]",
].join(",");

/** True while something above the chat owns Escape, so Esc must close that first. */
export function hasOpenOverlay(root: ParentNode | null | undefined = typeof document === "undefined" ? null : document) {
  return !!root && typeof root.querySelector === "function" && root.querySelector(OVERLAY_SELECTOR) !== null;
}

export type DoubleEscPress = { at: number; running: boolean; blocked?: boolean };

/** Arms on one Esc and fires on a second inside the window; any other state clears it. */
export function createDoubleEsc(windowMs = DOUBLE_ESC_WINDOW_MS) {
  let armedAt: number | null = null;
  return {
    press({ at, running, blocked = false }: DoubleEscPress): "idle" | "armed" | "stop" {
      if (blocked || !running) {
        armedAt = null;
        return "idle";
      }
      if (armedAt !== null && at - armedAt >= 0 && at - armedAt <= windowMs) {
        armedAt = null;
        return "stop";
      }
      armedAt = at;
      return "armed";
    },
    reset() {
      armedAt = null;
    },
  };
}

// Only the innermost mounted composer with a running turn stops; a side chat or a thread
// opened over its parent registers later and wins, matching the view the user sees.
let nextOwner = 0;
const owners = new Map<number, () => void>();

/** True while a visible composer has a running turn, so Escape is reserved for double-Esc Stop. */
export const stopEscapeOwned = () => owners.size > 0;

/** Clears any armed double-Escape stop state when an overlay or pending lazy view consumes Escape. */
export function disarmDoubleEsc() {
  for (const disarm of owners.values()) disarm();
}

/**
 * Arms Stop on the first Esc while `running`, and calls `onStop` on the second inside the window.
 * Resets on a thread switch, when the run finishes or Stop is unavailable, blur, outside presses,
 * and an overlay or another handler taking Escape.
 */
export function useDoubleEsc({ threadId, running, blocked = false, onStop, windowMs = DOUBLE_ESC_WINDOW_MS }: {
  threadId: string | null;
  running: boolean;
  blocked?: boolean;
  onStop: () => void;
  windowMs?: number;
}) {
  const [armed, setArmed] = useState(false);
  const machine = useRef(createDoubleEsc(windowMs));
  const stop = useRef(onStop);
  stop.current = onStop;
  const enabled = !!threadId && running && !blocked;

  useEffect(() => {
    machine.current.reset();
    setArmed(false);
    if (!enabled) return;
    const id = ++nextOwner;
    let timer: number | undefined;
    const disarm = () => {
      clearTimeout(timer);
      timer = undefined;
      machine.current.reset();
      setArmed(false);
    };
    owners.set(id, disarm);
    const top = () => {
      let last: number | undefined;
      for (const owner of owners.keys()) last = owner;
      return last;
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.repeat) return;
      if (top() !== id) return;
      // The dock is not modal. Esc belongs to the browser only when focus is inside it.
      const inComputer = event.target instanceof Element && event.target.closest(".computer-dock");
      if (!isStopEscape(event) || inComputer || hasOpenOverlay(document)) {
        disarm();
        return;
      }
      if (machine.current.press({ at: Date.now(), running: enabled }) === "stop") {
        disarm();
        event.preventDefault();
        stop.current();
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(disarm, windowMs);
      setArmed(true);
    };
    const onBlur = () => disarm();
    const onVisibility = () => { if (document.visibilityState === "hidden") disarm(); };
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("pointerdown", disarm, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("pointerdown", disarm, true);
      owners.delete(id);
      machine.current.reset();
      setArmed(false);
    };
  }, [enabled, threadId, windowMs]);

  return armed;
}
