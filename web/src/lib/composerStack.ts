import { type RefObject, useEffectEvent, useLayoutEffect, useMemo, useState } from "react";
import { MOBILE_LAYOUT_QUERY } from "./layout";

/**
 * In the mobile layout a draft that wraps gets the full width, with the actions on a row below it.
 * Once stacked it stays stacked until the draft is empty: the wider text column would otherwise
 * unwrap the line and flip the layout back on every keystroke at the threshold.
 */
export function composerStacked(stacked: boolean, text: string, lines: number): boolean {
  if (!text) return false;
  return stacked || text.includes("\n") || lines > 1;
}

/** Lines of text in a textarea, measured from its content height. */
export function textareaLines(el: HTMLTextAreaElement): number {
  const style = getComputedStyle(el);
  const line = parseFloat(style.lineHeight);
  if (!line) return 1;
  const content = el.scrollHeight - parseFloat(style.paddingTop || "0") - parseFloat(style.paddingBottom || "0");
  return Math.max(1, Math.round(content / line));
}

/** Share the autosize measurement between chat and rooms. Reset the latch on draft switches. */
export function useComposerStack(ta: RefObject<HTMLTextAreaElement | null>, text: string, draft: object | string): boolean {
  const media = useMemo(() => window.matchMedia(MOBILE_LAYOUT_QUERY), []);
  const [stackedDraft, setStackedDraft] = useState<object | string | null>(null);
  const stacked = stackedDraft === draft;
  const measure = useEffectEvent(() => {
    const el = ta.current;
    if (!el) return;
    // A previous draft or a wrapping placeholder can leave a tall inline height.
    el.style.height = "0px";
    const height = el.scrollHeight;
    const next = media.matches && composerStacked(stacked, text,
      text && !stacked && !text.includes("\n") ? textareaLines(el) : 1);
    el.style.height = Math.min(height, 120) + "px";
    const owner = next ? draft : null;
    if (owner !== stackedDraft) setStackedDraft(owner);
  });

  useLayoutEffect(() => { measure(); }, [text, draft, stacked]);
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    // Stop appearing or a rotation can wrap an unchanged draft. Ignore height-only resizes.
    let width = -1;
    const observer = new window.ResizeObserver(([entry]) => {
      if (entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      measure();
    });
    observer.observe(el);
    media.addEventListener("change", measure);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", measure);
    };
  }, [ta, media]);
  return stacked;
}
