import { useEffect, useState } from "react";
import { Sparkles } from "lucide-react";
import { ReleaseNotesView, type ReleaseSummary } from "./ReleaseNotes";
import { ShippedReportsCallout } from "./ShippedReports";
import { Modal, Pill } from "./ui";
import { api, type ShippedSummary } from "../lib/api";
import { normalizeVersion } from "../lib/whatsNew";

export * from "../lib/whatsNew";

// ---------- WhatsNewModal ----------

export type WhatsNewModalProps = {
  release: ReleaseSummary;
  /** Optional fallback copy displayed when `release.notes` is empty. */
  fallbackSummary?: string;
  onClose: () => void;
};

/**
 * Clean changelog modal summarizing a release's notes via Threebot's safe ReleaseNotesView.
 */
export function WhatsNewModal({ release, fallbackSummary, onClose }: WhatsNewModalProps) {
  const versionLabel = normalizeVersion(release.version) ?? release.version.replace(/^v/, "");
  const hasNotes = release.notes.trim().length > 0;
  // "From your reports": issues the user filed through Threebot that this version fixes (offline match).
  const [reports, setReports] = useState<ShippedSummary | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    api.feedbackShipped(undefined, controller.signal).then((data) => {
      if (data && Array.isArray(data.shipped)) setReports(data);
    }).catch(() => {});
    return () => controller.abort();
  }, []);

  return (
    <Modal
      onClose={onClose}
      className="whats-new-modal w-[min(560px,calc(100vw-32px))] max-w-[560px] overflow-y-hidden"
      title={
        <span className="inline-flex items-center gap-2">
          <Sparkles size={15} aria-hidden="true" className="shrink-0 text-attention" />
          <span>What's new in v{versionLabel}</span>
        </span>
      }
    >
      <div data-whats-new-modal="" className="dialog-body scroll-thin flex-auto px-5 py-4">
        {reports && reports.shipped.length > 0 && (
          <ShippedReportsCallout
            reports={reports.shipped}
            environment={reports.environment}
            onResolved={(id) => setReports((prev) => prev && { ...prev, shipped: prev.shipped.filter((item) => item.id !== id) })}
          />
        )}
        {!hasNotes && fallbackSummary && (
          <p className="mb-3 text-[13.5px] leading-5 text-muted">{fallbackSummary}</p>
        )}
        <ReleaseNotesView release={{ ...release, version: versionLabel }} />
      </div>
      <div className="dialog-footer flex items-center justify-end gap-2 border-t border-line px-5 py-3">
        <Pill data-whats-new-close="" onClick={onClose}>
          Got it
        </Pill>
      </div>
    </Modal>
  );
}

// ---------- WhatsNewDialog ----------

export type WhatsNewDialogProps = {
  /** Release notes metadata for the running version. */
  release: ReleaseSummary | null | undefined;
  /** Optional fallback text if `release.notes` is empty. */
  fallbackSummary?: string;
  /** Opened on demand from the account menu (What's new) or Settings → Updates. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

/**
 * The changelog modal: opened on request, and once on the first launch after an upgrade (never on a fresh
 * install; see whatsNewOnLaunch). There is no floating badge: it covered the composer's Send button on phones.
 */
export function WhatsNewDialog({ release, fallbackSummary, open, onOpenChange }: WhatsNewDialogProps) {
  if (!release || !open) return null;
  return <WhatsNewModal release={release} fallbackSummary={fallbackSummary} onClose={() => onOpenChange(false)} />;
}
