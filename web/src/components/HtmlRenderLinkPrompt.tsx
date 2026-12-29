import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ExternalLink, X } from "lucide-react";
import { installHtmlRenderLinkGuard } from "../lib/htmlRenderLinkGuard";
import {
  openConfirmedHtmlRenderLink,
  openHtmlRenderLink,
  type HtmlRenderOpenLinkMessage,
} from "../lib/htmlRenderProtocol";
import "./HtmlRender.css";

const PROMPT_TIMEOUT_MS = 12_000;

/** The full origin (scheme, host and port; punycode for IDNs), never cut short. */
function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/**
 * Opens the links a sandboxed HTML frame asks for. Usually that is immediate; when the request might borrow
 * activation from a click elsewhere in Threebot (see `htmlRenderLinkGuard`), it shows a small prompt and
 * opens from the user's click on it instead. `inline` renders the prompt in place (inside a modal
 * `<dialog>`, which keeps the rest of the page inert); otherwise it goes to `document.body`.
 *
 * The prompt is bound to the request that raised it: while it is up, every other request from the frame
 * is dropped (so a frame cannot swap the destination under the user's click), and it goes away when
 * `resetKey` changes (a new document or viewer), when `clearPrompt` is called (the frame reloaded), on
 * `Escape`, or after a timeout.
 */
type PendingPrompt = {
  id: number;
  link: HtmlRenderOpenLinkMessage;
  resetKey: unknown;
};

export function useHtmlRenderLinks(
  frameRef: RefObject<HTMLIFrameElement | null>,
  options?: { inline?: boolean; resetKey?: unknown },
): {
  openLink: (link: HtmlRenderOpenLinkMessage) => void;
  /** Close the prompt, if one is up; `true` when it was. */
  clearPrompt: () => boolean;
  prompt: ReactNode;
} {
  const resetKey = options?.resetKey;
  const resetKeyRef = useRef(resetKey);
  resetKeyRef.current = resetKey;
  const [pending, setPendingState] = useState<PendingPrompt | null>(null);
  const nextIdRef = useRef(0);
  // Stay locked while a prompt is scheduled OR still mounted in the DOM so a replacement request
  // cannot slip in and reuse or overwrite the Open button before React removes the old prompt.
  const lockedRef = useRef(false);
  const mountedRef = useRef(false);
  const activePending = pending && Object.is(pending.resetKey, resetKey) ? pending : null;
  const activePendingRef = useRef<PendingPrompt | null>(null);
  activePendingRef.current = activePending;

  const unlockIfCleared = useCallback(() => {
    if (!activePendingRef.current) lockedRef.current = false;
  }, []);

  const clearPrompt = useCallback(() => {
    if (!activePendingRef.current) return false;
    activePendingRef.current = null;
    if (!mountedRef.current) lockedRef.current = false;
    setPendingState(null);
    return true;
  }, []);

  const handlePromptMounted = useCallback(() => {
    mountedRef.current = true;
  }, []);

  const handlePromptRemoved = useCallback(() => {
    mountedRef.current = false;
    unlockIfCleared();
  }, [unlockIfCleared]);

  // Also installed at app startup (`main.tsx`) and when the guard module loads; this covers other windows.
  useEffect(() => installHtmlRenderLinkGuard(window), []);
  useEffect(() => {
    if (pending && !Object.is(pending.resetKey, resetKey)) {
      setPendingState(null);
      if (!mountedRef.current) lockedRef.current = false;
    }
  }, [pending, resetKey]);
  useEffect(() => {
    if (!activePending) return;
    const timer = window.setTimeout(() => clearPrompt(), PROMPT_TIMEOUT_MS);
    // Escape dismisses the prompt first, before any dialog or sheet around it sees the key.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      clearPrompt();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [activePending, clearPrompt]);

  const openLink = useCallback(
    (link: HtmlRenderOpenLinkMessage) => {
      // Never replace the URL the user is being asked about: drop everything until the prompt leaves the DOM.
      if (lockedRef.current || mountedRef.current) return;
      if (openHtmlRenderLink(frameRef.current, link) === "confirm") {
        const next: PendingPrompt = { id: ++nextIdRef.current, link, resetKey: resetKeyRef.current };
        lockedRef.current = true;
        activePendingRef.current = next;
        setPendingState(next);
      }
    },
    [frameRef],
  );

  const prompt = activePending ? (
    <HtmlRenderLinkPrompt
      key={activePending.id}
      url={activePending.link.url}
      onMounted={handlePromptMounted}
      onRemoved={handlePromptRemoved}
      onOpen={() => {
        openConfirmedHtmlRenderLink(window, frameRef.current, activePending.link);
        clearPrompt();
      }}
      onDismiss={() => clearPrompt()}
    />
  ) : null;
  return { openLink, clearPrompt, prompt: prompt && !options?.inline ? createPortal(prompt, document.body) : prompt };
}

export function HtmlRenderLinkPrompt({
  url,
  onOpen,
  onDismiss,
  onMounted,
  onRemoved,
}: {
  url: string;
  onOpen: () => void;
  onDismiss: () => void;
  onMounted?: () => void;
  onRemoved?: () => void;
}) {
  const origin = originOf(url);
  const rootRef = useRef<HTMLDivElement>(null);
  const dismissRef = useRef<HTMLButtonElement>(null);
  const onMountedRef = useRef(onMounted);
  onMountedRef.current = onMounted;
  const onRemovedRef = useRef(onRemoved);
  onRemovedRef.current = onRemoved;
  // Focus Dismiss (the safe choice) when the prompt appears; give focus back when it goes, if it was here.
  useLayoutEffect(() => {
    onMountedRef.current?.();
    const root = rootRef.current;
    const doc = root?.ownerDocument ?? document;
    const previous = doc.activeElement;
    dismissRef.current?.focus({ preventScroll: true });
    // Runs before the prompt leaves the DOM, so focus may still be on one of its buttons.
    return () => {
      const active = doc.activeElement;
      const hadFocus = !active || active === doc.body || Boolean(root?.contains(active));
      if (hadFocus && previous instanceof HTMLElement && previous !== doc.body && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
      onRemovedRef.current?.();
    };
  }, []);
  return (
    <div ref={rootRef} className="html-render-link-prompt" role="group" aria-label="Open link" data-html-render-link-prompt>
      <span className="html-render-link-prompt-text" role="status">
        Open <strong className="html-render-link-prompt-origin" title={url}>{origin}</strong> in a new tab?
      </span>
      <button type="button" className="html-render-link-prompt-open" onClick={onOpen}>
        Open
        <ExternalLink size={14} aria-hidden="true" />
      </button>
      <button ref={dismissRef} type="button" className="html-render-link-prompt-dismiss" onClick={onDismiss} aria-label="Dismiss">
        <X size={15} aria-hidden="true" />
      </button>
    </div>
  );
}
