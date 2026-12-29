import { Focus } from "lucide-react";
import { useT } from "../i18n";
import { toggleFocusMode } from "../store";

/** The visible way out of Focus mode, which hides the sidebar and Details. */
export function FocusExit({ className = "" }: { className?: string }) {
  const t = useT();
  return <button type="button" className={`focus-exit pointer-events-auto ${className}`} onClick={toggleFocusMode} title={`${t("chat.exitFocus")} (Esc)`} aria-keyshortcuts="Escape">
    <Focus size={16} aria-hidden="true" />{t("chat.exitFocus")}
  </button>;
}
