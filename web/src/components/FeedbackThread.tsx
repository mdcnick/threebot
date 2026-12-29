// The Bot-proposed GitHub issue cards in a chat: pending suggestions (send, open in the browser, link a
// browser-filed issue, follow a likely duplicate), "Filed #N" receipts and "Shipped in vX" reports.
// Loaded on demand by ThreadFeedbackCards only when the thread has one, so it stays out of the core shell.
import { useEffect, useId, useState } from "react";
import { Bug, Check, ExternalLink, Lightbulb, Link2, MessageSquarePlus, RefreshCw, X } from "lucide-react";
import {
  appendFeedbackFooter,
  detectClientContext,
  parseIssueReference,
  type FeedbackRuntimeContext,
} from "../../../shared/feedback-context.mts";
import { useT } from "../i18n";
import { api, type FeedbackKind, type FeedbackProposal, type GhAuthStatus, type ShippedReport } from "../lib/api";
import { chatDraft } from "../lib/chatDrafts";
import { copyText } from "../lib/t3";
import type { Bot, GithubFeedbackMode } from "../lib/types";
import { toast } from "../store";
import { CardHeader, CardShell } from "./Cards";
import { ShippedReportCards } from "./ShippedReports";
import { Pill } from "./ui";

/** The thread's feedback state, owned by ThreadFeedbackCards (core) and edited from here. */
export type FeedbackThreadState = {
  proposals: FeedbackProposal[];
  shipped: ShippedReport[];
  environment: FeedbackRuntimeContext;
  gh: GhAuthStatus;
  setProposals: (update: (prev: FeedbackProposal[]) => FeedbackProposal[]) => void;
  setShipped: (update: (prev: ShippedReport[]) => ShippedReport[]) => void;
  setGh: (gh: GhAuthStatus) => void;
  setMode: (mode: GithubFeedbackMode) => void;
  load: (fresh?: boolean) => Promise<void>;
};

const KIND_META: Record<FeedbackKind, { title: string; badge: string; icon: React.ReactNode }> = {
  bug: { title: "Suggest a Threebot bug report", badge: "Bug", icon: <Bug size={14} /> },
  feature: { title: "Suggest a Threebot feature", badge: "Feature", icon: <Lightbulb size={14} /> },
  feedback: { title: "Suggest Threebot feedback", badge: "Feedback", icon: <MessageSquarePlus size={14} /> },
};

export const MAX_ISSUE_URL_LENGTH = 7_000;
const TRUNCATED_URL_NOTE = "\n\n_(Truncated to fit URL — full draft copied to clipboard; paste here)_";

export function buildManualIssueLink(
  repo: string,
  kind: FeedbackKind,
  title: string,
  body: string,
  maxUrlLength = MAX_ISSUE_URL_LENGTH,
  context: FeedbackRuntimeContext = {},
): { url: string; truncated: boolean; fullBody: string } {
  // Version, channel, OS and app form only (shared/feedback-context.mts whitelists every value).
  const fullBody = appendFeedbackFooter(kind, body, context);
  const build = (candidateBody: string) => {
    const url = new URL(`https://github.com/${repo}/issues/new`);
    url.searchParams.set("title", title.trim());
    url.searchParams.set("body", candidateBody);
    url.searchParams.set("labels", kind);
    return url.toString();
  };
  const fullUrl = build(fullBody);
  if (fullUrl.length <= maxUrlLength) {
    return { url: fullUrl, truncated: false, fullBody };
  }
  let lo = 0;
  let hi = fullBody.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = `${fullBody.slice(0, mid).trimEnd()}${TRUNCATED_URL_NOTE}`;
    if (build(candidate).length <= maxUrlLength) lo = mid;
    else hi = mid - 1;
  }
  const clamped = lo > 0 ? `${fullBody.slice(0, lo).trimEnd()}${TRUNCATED_URL_NOTE}` : TRUNCATED_URL_NOTE.trim();
  const clampedUrl = build(clamped);
  return { url: clampedUrl.length <= maxUrlLength ? clampedUrl : build(""), truncated: true, fullBody };
}

/** Everything the thread shows: shipped reports, "Filed #N" receipts and pending suggestions. */
export function FeedbackThreadView({ state, threadId, readOnly, bot }: {
  state: FeedbackThreadState;
  threadId: string;
  readOnly: boolean;
  bot?: Pick<Bot, "slug" | "mainThreadId" | "name">;
}) {
  const t = useT();
  const { proposals, shipped, environment, gh, setProposals, setShipped, setGh, setMode, load } = state;
  // A shipped report replaces its "Filed #N" receipt.
  const shippedIds = new Set(shipped.map((item) => item.id));
  const visible = proposals.filter((item) => !shippedIds.has(item.id) && (item.status === "sent" || (!readOnly && item.status === "pending")));
  if (visible.length === 0 && shipped.length === 0) return null;
  const askBot = bot && !readOnly
    // A draft only: nothing is sent (and no tokens spent) until the user presses Send.
    // Appended like lib/chatDrafts' appendPrompt, so an unfinished message is never replaced.
    ? (draft: string) => {
      const composer = chatDraft(bot, threadId);
      composer.setText([composer.getSnapshot().text, draft].filter(Boolean).join("\n\n"));
    }
    : undefined;

  return (
    <div className="flex flex-col gap-1" data-testid="thread-feedback-cards">
      {shipped.length > 0 && (
        <ShippedReportCards
          reports={shipped}
          environment={environment}
          botName={bot?.name}
          onAskBot={askBot}
          onResolved={(id) => setShipped((prev) => prev.filter((item) => item.id !== id))}
        />
      )}
      {visible.map((proposal) => (
        proposal.status === "sent" ? (
          <SentFeedbackReceipt
            key={proposal.id}
            proposal={proposal}
            onDismiss={async () => {
              setProposals((prev) => prev.filter((item) => item.id !== proposal.id));
              await api.dismissFeedback(proposal.id).catch(() => {});
            }}
          />
        ) : (
          <PendingFeedbackCard
            key={proposal.id}
            proposal={proposal}
            gh={gh}
            environment={environment}
            onRefreshGh={() => void load(true)}
            onLinked={(updated) => {
              setProposals((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
              toast(t("feedback.link.done", { number: updated.issueNumber ?? "" }));
              // An issue that's already fixed in this version shows as shipped right away.
              if (updated.shippedInVersion) void load(false);
            }}
            onSent={(updated, nextMode, nextGh) => {
              setProposals((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
              setGh(nextGh);
              setMode(nextMode);
              toast(nextMode === "background"
                ? `Filed #${updated.issueNumber ?? ""} · background sending enabled.`
                : `Filed issue${updated.issueNumber ? ` #${updated.issueNumber}` : ""} on GitHub.`);
            }}
            onDismissed={(disableForever) => {
              if (disableForever) {
                setProposals(() => []);
                setMode("off");
                toast(t("feedback.toast.turnedOff"));
              } else {
                setProposals((prev) => prev.filter((item) => item.id !== proposal.id));
              }
            }}
          />
        )
      ))}
    </div>
  );
}


function SentFeedbackReceipt({ proposal, onDismiss }: { proposal: FeedbackProposal; onDismiss: () => void }) {
  return (
    <div
      data-card-type="threebot_feedback"
      data-card-state="sent"
      className="fade-up my-1 flex w-full max-w-[560px] min-w-0 items-center gap-2 rounded-[14px] bg-card px-3.5 py-2 text-[13px]"
    >
      <span className="shrink-0 text-success" aria-hidden="true"><Check size={14} /></span>
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium">
          {proposal.issueNumber ? `Filed #${proposal.issueNumber}` : "Filed on GitHub"}
        </span>
        <span className="text-muted"> · {proposal.title}</span>
      </span>
      {proposal.issueUrl && (
        <a
          href={proposal.issueUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex shrink-0 items-center gap-1 text-[12.5px] text-muted underline hover:text-fg"
        >
          View<ExternalLink size={12} aria-hidden="true" />
        </a>
      )}
      <button
        type="button"
        aria-label="Hide filed issue receipt"
        onClick={onDismiss}
        className="grid size-6 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg"
      >
        <X size={13} />
      </button>
    </div>
  );
}

function PendingFeedbackCard({
  proposal,
  gh,
  environment,
  onRefreshGh,
  onSent,
  onLinked,
  onDismissed,
}: {
  proposal: FeedbackProposal;
  gh: GhAuthStatus;
  environment: FeedbackRuntimeContext;
  onRefreshGh: () => void;
  onSent: (proposal: FeedbackProposal, mode: GithubFeedbackMode, gh: GhAuthStatus) => void;
  onLinked: (proposal: FeedbackProposal) => void;
  onDismissed: (disableForever: boolean) => void;
}) {
  const t = useT();
  const titleId = useId();
  const bodyId = useId();
  const bgId = useId();
  const linkId = useId();
  const [opened, setOpened] = useState(false);
  const [issueRef, setIssueRef] = useState("");
  const [linking, setLinking] = useState(false);
  const [title, setTitle] = useState(proposal.title);
  const [body, setBody] = useState(proposal.body);
  const [enableBackground, setEnableBackground] = useState(false);
  const [busy, setBusy] = useState<"send" | "dismiss" | "off" | null>(null);
  const [error, setError] = useState<string | null>(proposal.error);

  useEffect(() => {
    setTitle(proposal.title);
    setBody(proposal.body);
    setError(proposal.error);
  }, [proposal.id, proposal.title, proposal.body, proposal.error]);

  const meta = KIND_META[proposal.kind] ?? KIND_META.feedback;
  const manual = buildManualIssueLink(proposal.repo, proposal.kind, title, body, MAX_ISSUE_URL_LENGTH, { ...environment, ...detectClientContext() });
  const duplicates = (proposal.duplicates ?? []).filter((d) => Number.isInteger(d.number) && d.number > 0).slice(0, 3);

  const link = async (reference: string) => {
    if (!parseIssueReference(reference, proposal.repo)) {
      setError(t("feedback.link.invalid", { repo: proposal.repo }));
      return;
    }
    setLinking(true);
    setError(null);
    try {
      const res = await api.linkFeedback(proposal.id, reference.trim());
      onLinked(res.proposal);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("feedback.link.invalid", { repo: proposal.repo }));
    } finally {
      setLinking(false);
    }
  };

  const openManual = () => {
    setOpened(true);
    if (!manual.truncated) return;
    void copyText(manual.fullBody).then(
      () => toast("Full draft copied to clipboard — paste it into GitHub if the body was shortened."),
      () => toast("Draft was shortened to fit the URL — copy the details above if needed."),
    );
  };

  const send = async () => {
    setBusy("send");
    setError(null);
    try {
      const res = await api.sendFeedback(proposal.id, { title, body, enableBackground, client: detectClientContext() });
      onSent(res.proposal, res.mode, res.gh);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not file the issue on GitHub.");
    } finally {
      setBusy(null);
    }
  };

  const dismiss = async (disableForever: boolean) => {
    setBusy(disableForever ? "off" : "dismiss");
    setError(null);
    try {
      await api.dismissFeedback(proposal.id, { disableForever });
      onDismissed(disableForever);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not dismiss this suggestion.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <CardShell>
      <div data-card-type="threebot_feedback" data-card-state="pending">
        <CardHeader
          icon={meta.icon}
          title={meta.title}
          status={gh.authenticated && gh.login ? `via @${gh.login}` : proposal.repo}
        />
        <div className="flex flex-col gap-2.5 rounded-[13px] bg-card-inner px-3.5 py-3">
          <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
            <span className="rounded-full border border-line px-2 py-0.5 text-[11px] font-medium text-fg">{meta.badge}</span>
            <span className="font-mono">{proposal.repo}</span>
            {proposal.botName && <span>· proposed by {proposal.botName}</span>}
          </div>
          <label htmlFor={titleId} className="flex flex-col gap-1 text-[12px] text-muted">
            Issue title
            <input
              id={titleId}
              type="text"
              value={title}
              disabled={busy !== null}
              maxLength={140}
              onChange={(e) => setTitle(e.target.value)}
              className="h-9 w-full rounded-[10px] border border-line bg-card px-2.5 text-[13.5px] text-fg outline-none focus:border-accent"
            />
          </label>
          <label htmlFor={bodyId} className="flex flex-col gap-1 text-[12px] text-muted">
            Details
            <textarea
              id={bodyId}
              value={body}
              disabled={busy !== null}
              rows={3}
              onChange={(e) => setBody(e.target.value)}
              className="w-full resize-y rounded-[10px] border border-line bg-card px-2.5 py-2 text-[13px] leading-relaxed text-fg outline-none focus:border-accent"
            />
          </label>
          {gh.authenticated ? (
            <label htmlFor={bgId} className="flex cursor-pointer items-start gap-2 pt-0.5 text-[12.5px] text-muted">
              <input
                id={bgId}
                type="checkbox"
                checked={enableBackground}
                disabled={busy !== null}
                onChange={(e) => setEnableBackground(e.target.checked)}
                className="mt-0.5 size-4 shrink-0 accent-[var(--accent)]"
              />
              <span>
                Send this kind of Threebot feedback automatically in the background using my GitHub account
                {gh.login ? ` (@${gh.login})` : ""}. You can change this anytime in Settings › General.
              </span>
            </label>
          ) : (
            <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-muted">
              <span className="min-w-0 flex-1">
                {gh.installed
                  ? "Opens pre-filled on GitHub in your browser — or sign in with `gh auth login` to send directly."
                  : "Opens pre-filled on GitHub in your browser — no GitHub CLI (`gh`) needed."}
              </span>
              <button
                type="button"
                onClick={onRefreshGh}
                className="inline-flex shrink-0 items-center gap-1 text-[12px] underline hover:text-fg"
              >
                <RefreshCw size={11} aria-hidden="true" />Check again
              </button>
            </div>
          )}
          {manual.truncated && (
            <p className="text-[11.5px] text-muted">
              Long draft — clicking Open on GitHub copies the full text to your clipboard.
            </p>
          )}
          {duplicates.length > 0 && (
            <div data-feedback-duplicates="" className="flex flex-col gap-1.5 rounded-[10px] border border-line px-2.5 py-2 text-[12.5px]">
              <span className="font-medium text-fg">{t("feedback.duplicates.title")}</span>
              {duplicates.map((dup) => (
                <div key={dup.number} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <a href={`https://github.com/${proposal.repo}/issues/${dup.number}`} target="_blank" rel="noopener noreferrer"
                    className="inline-flex min-w-0 max-w-full items-center gap-1 text-muted underline underline-offset-2 hover:text-fg">
                    <span className="truncate">#{dup.number} · {dup.title}</span><ExternalLink size={11} aria-hidden="true" className="shrink-0" />
                  </a>
                  <button type="button" disabled={busy !== null || linking} onClick={() => void link(`#${dup.number}`)}
                    className="inline-flex shrink-0 items-center gap-1 text-[12px] text-fg underline underline-offset-2 hover:opacity-80 disabled:opacity-50">
                    <Link2 size={11} aria-hidden="true" />{t("feedback.duplicates.follow", { number: dup.number })}
                  </button>
                </div>
              ))}
            </div>
          )}
          {opened && (
            <form data-feedback-link="" className="flex flex-col gap-1.5 border-t border-line pt-2.5"
              onSubmit={(e) => { e.preventDefault(); void link(issueRef); }}>
              <label htmlFor={linkId} className="text-[12.5px] text-muted">{t("feedback.link.prompt")}</label>
              <div className="flex min-w-0 items-center gap-2">
                <input
                  id={linkId}
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={300}
                  value={issueRef}
                  disabled={linking}
                  placeholder={t("feedback.link.placeholder")}
                  aria-label={t("feedback.link.label")}
                  onChange={(e) => setIssueRef(e.target.value)}
                  className="h-8 min-w-0 flex-1 rounded-[10px] border border-line bg-card px-2.5 text-[13px] text-fg outline-none focus:border-accent"
                />
                <Pill type="submit" variant="soft" disabled={linking || !issueRef.trim()}>
                  {linking ? t("feedback.link.linking") : t("feedback.link.button")}
                </Pill>
              </div>
            </form>
          )}
        </div>
        {error && <p role="alert" className="px-2.5 pt-2 text-[12.5px] text-danger">{error}</p>}
        <div className="flex flex-wrap items-center gap-2 px-1.5 pt-2 pb-1">
          {gh.authenticated ? (
            <>
              <Pill onClick={() => void send()} disabled={busy !== null || title.trim().length < 3 || body.trim().length < 5}>
                {busy === "send" ? "Sending…" : "Send to GitHub"}
              </Pill>
              <a
                href={manual.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={openManual}
                className="inline-flex h-8 items-center gap-1.5 rounded-full bg-pill-soft px-3 text-[12.5px] font-medium text-fg hover:bg-active"
              >
                Open on GitHub<ExternalLink size={12} aria-hidden="true" />
              </a>
            </>
          ) : (
            <a
              href={manual.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={openManual}
              className="inline-flex h-8 items-center gap-1.5 rounded-full bg-pill px-3.5 text-[13px] font-medium text-pill-fg hover:opacity-90"
            >
              Open on GitHub<ExternalLink size={12} aria-hidden="true" />
            </a>
          )}
          <Pill variant="soft" disabled={busy !== null} onClick={() => void dismiss(false)}>
            {busy === "dismiss" ? "Dismissing…" : "Dismiss"}
          </Pill>
          <Pill variant="ghost" className="ml-auto" disabled={busy !== null} onClick={() => void dismiss(true)}>
            {busy === "off" ? "Turning off…" : "Don't ask again"}
          </Pill>
        </div>
      </div>
    </CardShell>
  );
}
