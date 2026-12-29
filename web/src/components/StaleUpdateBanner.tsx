import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { useT } from "../i18n";
import type { SystemInfo } from "../lib/api";
import {
  STALE_UPDATE_DISMISSED_KEY,
  STALE_UPDATE_THRESHOLD,
  dismissStaleVersion,
  readDismissedStaleVersion,
  releasesBehind,
} from "../lib/staleUpdate";
import { openUpdates, resolveInstallKind, watchSystem } from "./updates";

/**
 * Calm, single-line dismissible bar shown when the running Threebot install is 5+ releases behind.
 * Rendered at the top of the app shell so it stays visible on mobile (where the sidebar is closed)
 * without overlapping headers, safe-area insets, or the chat composer.
 */
export function StaleUpdateBanner({ suppressed = false }: { suppressed?: boolean }) {
  const t = useT();
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(() => readDismissedStaleVersion());

  useEffect(() => watchSystem(setInfo), []);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === STALE_UPDATE_DISMISSED_KEY) {
        setDismissed(readDismissedStaleVersion());
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  if (suppressed || !info?.updateAvailable || !info.latest?.version || !info.version) return null;

  const targetVersion = info.latest.version.trim().replace(/^v/i, "");
  if (!targetVersion || dismissed === targetVersion) return null;

  const behind = releasesBehind(info.version, targetVersion);
  if (behind < STALE_UPDATE_THRESHOLD) return null;

  const installKind = resolveInstallKind(info);
  const canAutoUpdate = info.canAutoUpdate ?? (installKind === "runtime" && info.installed && info.service);
  const canUpdate = info.canUpdate ?? (canAutoUpdate || installKind === "windows-installer");

  const text = Number.isFinite(behind)
    ? t("settings.updates.staleBannerCount", { version: targetVersion, count: behind })
    : t("settings.updates.staleBannerNewer", { version: targetVersion });
  const actionLabel = canUpdate ? t("settings.updates.updateButton") : t("settings.updates.howToUpdate");

  const dismiss = () => {
    dismissStaleVersion(targetVersion);
    setDismissed(targetVersion);
  };

  return (
    <div
      role="status"
      data-stale-update-banner={targetVersion}
      className="stale-update-banner flex min-h-9 w-full shrink-0 items-center gap-2 border-b border-line bg-sidebar px-3 py-1.5 text-[12.5px] leading-4 text-fg sm:justify-center"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 sm:flex-initial">
        <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
        <span className="min-w-0 truncate" title={text}>{text}</span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={openUpdates}
          className="inline-flex h-7 shrink-0 items-center rounded-full bg-pill px-3 text-[12px] font-medium whitespace-nowrap text-pill-fg transition-opacity hover:opacity-90"
        >
          {actionLabel}
        </button>
        <button
          type="button"
          onClick={dismiss}
          aria-label={t("common.dismiss")}
          title={t("common.dismiss")}
          className="grid size-7 shrink-0 place-items-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
