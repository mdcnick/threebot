import { Copy, Download, ShieldCheck } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useFormat, useT, type MessageKey } from "../i18n";
import { usageDay } from "../lib/usageLabels";
import {
  canCopyShareCard,
  copyUsageShareCardPng,
  downloadUsageShareCardPng,
  renderUsageShareCardPng,
  ShareCardError,
  SHARE_CARD_HEIGHT,
  SHARE_CARD_WIDTH,
  type UsageShareCardData,
  type UsageShareCardLabels,
} from "../lib/usageShareCard";
import { Modal, Pill, Spinner } from "./ui";

type RenderState =
  | { status: "rendering" }
  | { status: "ready"; blob: Blob; url: string | null }
  | { status: "error" };

/** Preview, copy or download the zero-PII usage card built from `data`. */
export function UsageShareCardDialog({ data, onClose }: { data: UsageShareCardData; onClose: () => void }) {
  const t = useT();
  const { locale, formatNumber } = useFormat();
  const [render, setRender] = useState<RenderState>({ status: "rendering" });
  const [notice, setNotice] = useState<{ key: MessageKey; tone: "ok" | "warn" } | null>(null);
  const [copying, setCopying] = useState(false);

  const labels = useMemo<UsageShareCardLabels>(() => {
    const first = data.days[0];
    const last = data.days.at(-1);
    const range = first && last
      ? t("settings.usage.dateRange", { from: usageDay(first, locale), to: usageDay(last, locale) })
      : "";
    return {
      heading: t("settings.usage.shareCardHeading"),
      period: [t("settings.usage.lastDays", { days: data.rangeDays }), range].filter(Boolean).join(" · "),
      tokensUnit: t("settings.usage.shareTokensUnit"),
      turns: t("settings.usage.shareTurns"),
      cacheHitRate: t("settings.usage.shareCacheHitRate"),
      labShare: t("settings.usage.shareLabShare"),
      dailyActivity: t("settings.usage.shareDailyActivity"),
      otherLab: t("settings.usage.otherModels"),
      formatNumber: (value: number) => formatNumber(value),
      formatDay: (ymd: string) => usageDay(ymd, locale),
    };
  }, [data, t, locale, formatNumber]);

  useEffect(() => {
    let cancelled = false;
    let url: string | null = null;
    setRender({ status: "rendering" });
    renderUsageShareCardPng(data, labels).then(
      (blob) => {
        if (cancelled) return;
        url = typeof URL.createObjectURL === "function" ? URL.createObjectURL(blob) : null;
        setRender({ status: "ready", blob, url });
      },
      () => { if (!cancelled) setRender({ status: "error" }); },
    );
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [data, labels]);

  const copySupported = canCopyShareCard();
  const blob = render.status === "ready" ? render.blob : null;

  const copy = async () => {
    if (!blob) return;
    if (!copySupported) { setNotice({ key: "settings.usage.shareCopyUnsupported", tone: "warn" }); return; }
    setCopying(true);
    setNotice(null);
    try {
      await copyUsageShareCardPng(blob);
      setNotice({ key: "settings.usage.shareCopied", tone: "ok" });
    } catch (error) {
      const unsupported = error instanceof ShareCardError && error.reason === "unsupported";
      setNotice({ key: unsupported ? "settings.usage.shareCopyUnsupported" : "settings.usage.shareCopyFailed", tone: "warn" });
    } finally {
      setCopying(false);
    }
  };

  const download = () => {
    if (!blob) return;
    downloadUsageShareCardPng(blob, data.rangeDays);
  };

  return (
    <Modal onClose={onClose} title={t("settings.usage.shareCardTitle")} className="w-[min(680px,94vw)]">
      <div data-usage-share-dialog="true" className="flex flex-col gap-4 p-4">
        <div
          className="relative w-full overflow-hidden rounded-xl border border-line bg-[#0b0a12]"
          style={{ aspectRatio: `${SHARE_CARD_WIDTH} / ${SHARE_CARD_HEIGHT}` }}
        >
          {render.status === "ready" && render.url && (
            <img
              data-usage-share-preview="true"
              src={render.url}
              alt={t("settings.usage.shareCardPreviewAlt")}
              className="block size-full object-contain"
              draggable={false}
            />
          )}
          {render.status === "rendering" && (
            <div className="absolute inset-0 grid place-items-center text-xs text-muted">
              <span className="inline-flex items-center gap-2"><Spinner /> {t("settings.usage.shareRendering")}</span>
            </div>
          )}
          {render.status === "error" && (
            <div role="alert" data-usage-share-error="true" className="absolute inset-0 grid place-items-center px-6 text-center text-sm text-muted">
              {t("settings.usage.shareRenderFailed")}
            </div>
          )}
        </div>

        <p data-usage-share-privacy="true" className="flex items-start gap-2 text-xs text-muted">
          <ShieldCheck size={14} aria-hidden="true" className="mt-px shrink-0" />
          <span>{t("settings.usage.sharePrivacy")}</span>
        </p>

        <div className="flex flex-wrap items-center justify-end gap-2">
          <span role="status" aria-live="polite" data-usage-share-notice={notice?.tone ?? ""} className="mr-auto min-w-0 text-xs text-muted">
            {notice ? t(notice.key) : ""}
          </span>
          <Pill variant="soft" data-usage-share-copy="true" onClick={() => void copy()} disabled={!blob || copying}>
            <Copy size={14} aria-hidden="true" />
            {t("settings.usage.shareCopyImage")}
          </Pill>
          <Pill variant="primary" data-usage-share-download="true" onClick={download} disabled={!blob}>
            <Download size={14} aria-hidden="true" />
            {t("settings.usage.shareDownload")}
          </Pill>
        </div>
      </div>
    </Modal>
  );
}
