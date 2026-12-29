// "Shipped in vX.Y.Z": the closed loop for reports a user filed through Threebot. Loaded on demand (only
// when a report has shipped) from the chat timeline, What's New and nowhere else. Nothing here starts a
// Bot turn: "Ask <Bot> to check" only puts a draft in the composer.
import { useState } from "react";
import { CheckCircle2, ExternalLink, MessageSquareText, X } from "lucide-react";
import {
  detectClientContext,
  issueCommentUrl,
  retestSnippet,
  type FeedbackRuntimeContext,
} from "../../../shared/feedback-context.mts";
import { useT } from "../i18n";
import { api, type FeedbackShippedAck, type ShippedReport } from "../lib/api";
import { copyText } from "../lib/t3";
import { toast } from "../store";
import { Pill } from "./ui";

const versionLabel = (version: string) => version.replace(/^v/, "");

/** Only https links to github.com leave the app; anything else renders as plain text. */
const safeGithubUrl = (url: string | null | undefined): string | null => {
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === "https:" && parsed.hostname === "github.com" ? parsed.toString() : null;
  } catch {
    return null;
  }
};

function useShippedActions(report: ShippedReport, environment: FeedbackRuntimeContext | undefined, onResolved: (id: string) => void) {
  const t = useT();
  const [busy, setBusy] = useState<FeedbackShippedAck | null>(null);
  const answer = async (ack: FeedbackShippedAck) => {
    setBusy(ack);
    try {
      await api.ackFeedback(report.id, ack);
      onResolved(report.id);
      if (ack === "fixed") toast(t("feedback.shipped.thanks"));
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };
  // The link itself opens the issue's comment box (a real user click, so no popup blocker); the
  // follow-up text goes to the clipboard so it lands on the original issue, not a new duplicate.
  const stillSeeing = () => {
    if (busy) return;
    const snippet = retestSnippet(report.shippedInVersion, { ...environment, ...detectClientContext() });
    void copyText(snippet).then(
      () => toast(t("feedback.shipped.stillToast", { number: report.issueNumber })),
      () => {},
    );
    void answer("still_broken");
  };
  return { busy, answer, stillSeeing, commentUrl: issueCommentUrl(report.repo, report.issueNumber) };
}

type ShippedActions = ReturnType<typeof useShippedActions>;

function ShippedTitle({ report }: { report: ShippedReport }) {
  const t = useT();
  const issueUrl = safeGithubUrl(report.issueUrl);
  return (
    <span className="min-w-0 [overflow-wrap:anywhere]">
      <span className="text-fg">{report.title}</span>
      <span className="text-muted"> · </span>
      {issueUrl ? (
        <a href={issueUrl} target="_blank" rel="noopener noreferrer" aria-label={`${t("feedback.shipped.viewIssue")} ${t("feedback.shipped.issue", { number: report.issueNumber })}`}
          className="inline-flex items-center gap-0.5 whitespace-nowrap text-muted underline underline-offset-2 hover:text-fg">
          {t("feedback.shipped.issue", { number: report.issueNumber })}<ExternalLink size={11} aria-hidden="true" />
        </a>
      ) : (
        <span className="text-muted">{t("feedback.shipped.issue", { number: report.issueNumber })}</span>
      )}
    </span>
  );
}

function ShippedButtons({ report, actions, onAskBot, askLabel }: {
  report: ShippedReport;
  actions: ShippedActions;
  onAskBot?: (draft: string) => void;
  askLabel?: string;
}) {
  const t = useT();
  const { busy, answer, stillSeeing, commentUrl } = actions;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Pill data-shipped-fixed="" disabled={busy !== null} onClick={() => void answer("fixed")}>
        <CheckCircle2 size={13} aria-hidden="true" />{t("feedback.shipped.looksFixed")}
      </Pill>
      {commentUrl && (
        <a data-shipped-still="" href={commentUrl} target="_blank" rel="noopener noreferrer" onClick={stillSeeing}
          onAuxClick={(event) => { if (event.button === 1) stillSeeing(); }} aria-disabled={busy !== null || undefined}
          className="inline-flex h-8 items-center gap-1.5 rounded-full bg-pill-soft px-3.5 text-[13px] font-medium text-fg hover:bg-active">
          {t("feedback.shipped.stillSeeing")}<ExternalLink size={12} aria-hidden="true" />
        </a>
      )}
      {onAskBot && askLabel && (
        <Pill variant="ghost" data-shipped-ask="" disabled={busy !== null} onClick={() => onAskBot(t("feedback.shipped.askBotDraft", {
          number: report.issueNumber,
          title: report.title,
          version: versionLabel(report.shippedInVersion),
        }))}>
          <MessageSquareText size={13} aria-hidden="true" />{askLabel}
        </Pill>
      )}
    </div>
  );
}

/** Inline cards in the Bot's chat, right where the feedback card for that report lives. */
export function ShippedReportCards({ reports, environment, botName, onAskBot, onResolved }: {
  reports: ShippedReport[];
  environment?: FeedbackRuntimeContext;
  botName?: string | null;
  onAskBot?: (draft: string) => void;
  onResolved: (id: string) => void;
}) {
  const t = useT();
  if (reports.length === 0) return null;
  return (
    <>
      {reports.map((report) => (
        <ShippedCard key={report.id} report={report} environment={environment}
          askLabel={onAskBot ? t("feedback.shipped.askBot", { name: botName || report.botName || "Bot" }) : undefined}
          onAskBot={onAskBot} onResolved={onResolved} />
      ))}
    </>
  );
}

function ShippedCard({ report, environment, askLabel, onAskBot, onResolved }: {
  report: ShippedReport;
  environment?: FeedbackRuntimeContext;
  askLabel?: string;
  onAskBot?: (draft: string) => void;
  onResolved: (id: string) => void;
}) {
  const t = useT();
  const actions = useShippedActions(report, environment, onResolved);
  const { busy, answer } = actions;
  return (
    <div data-card-type="threebot_feedback" data-card-state="shipped" data-issue={report.issueNumber}
      className="fade-up my-1 flex w-full max-w-[560px] min-w-0 flex-col gap-2 rounded-[14px] bg-card px-3.5 py-2.5 text-[13px]">
      <div className="flex min-w-0 items-start gap-2">
        <span className="mt-0.5 shrink-0 text-success" aria-hidden="true"><CheckCircle2 size={15} /></span>
        <div className="min-w-0 flex-1">
          <div className="font-medium">{t("feedback.shipped.title", { version: versionLabel(report.shippedInVersion) })}</div>
          <ShippedTitle report={report} />
        </div>
        <button type="button" aria-label={t("feedback.shipped.hide")} disabled={busy !== null} onClick={() => void answer("dismissed")}
          className="grid size-6 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg">
          <X size={13} />
        </button>
      </div>
      <div className="pl-[23px]">
        <ShippedButtons report={report} actions={actions} onAskBot={onAskBot} askLabel={askLabel} />
      </div>
    </div>
  );
}

/** What's New → "From your reports": the user's reports this version fixes, with the same answers. */
export function ShippedReportsCallout({ reports, environment, onResolved }: {
  reports: ShippedReport[];
  environment?: FeedbackRuntimeContext;
  onResolved: (id: string) => void;
}) {
  const t = useT();
  if (reports.length === 0) return null;
  return (
    <section data-from-your-reports="" aria-labelledby="from-your-reports-title"
      className="mb-4 rounded-[14px] border border-success/40 bg-success/10 px-3.5 py-3">
      <h3 id="from-your-reports-title" className="flex items-center gap-1.5 text-[13.5px] font-semibold text-fg">
        <CheckCircle2 size={15} aria-hidden="true" className="shrink-0 text-success" />{t("feedback.shipped.fromYourReports")}
      </h3>
      <p className="mt-0.5 text-[12.5px] text-muted">{t("feedback.shipped.fromYourReportsDesc")}</p>
      <ul className="mt-2.5 flex flex-col gap-3">
        {reports.map((report) => <CalloutItem key={report.id} report={report} environment={environment} onResolved={onResolved} />)}
      </ul>
    </section>
  );
}

function CalloutItem({ report, environment, onResolved }: {
  report: ShippedReport;
  environment?: FeedbackRuntimeContext;
  onResolved: (id: string) => void;
}) {
  const actions = useShippedActions(report, environment, onResolved);
  return (
    <li className="flex min-w-0 flex-col gap-1.5 text-[13px]">
      <ShippedTitle report={report} />
      <ShippedButtons report={report} actions={actions} />
    </li>
  );
}
