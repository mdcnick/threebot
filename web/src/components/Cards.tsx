import { useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent } from "react";
import { ArtifactAction, ArtifactContext } from "./ArtifactAction";
import { flushSync } from "react-dom";
import clsx from "clsx";
import { Check, Clock, ExternalLink, Eye, EyeOff, KeyRound, Lock, Monitor, ShieldAlert, X } from "lucide-react";
import { Avatar } from "./Avatar";
import { Pill, Spinner } from "./ui";
import { answerQuestion, answerSecret, assetUrl, dismissQuestion, openDialog, respondRequest, saveSettings, toast, useApp } from "../store";
import type { Entry } from "../lib/transcript";
import { approvalDecision, approvalOptions, asksForTakeover, canSubmitSecret, customQuestionAnswer, questionAnswers, requestQuestions, requestStatus, secretInputs, secretLink, secretStatus, secretValuesToSubmit, type ApprovalDecision, type SecretInput, type Question, type QuestionAnswers } from "../lib/runtimeRequests";
import { finishQuestionDraft, questionDraft } from "../lib/questionDrafts";
import { canFollowUpExpired, expiredQuestionMessage } from "../lib/questionFollowUp";
import { messageCommand, useWorkCommand } from "../lib/runtimeApi";
import { useVisualViewport } from "../lib/useVisualViewport";
import "./RequestCards.css";
import "./AutomatedCard.css";
import "./PageCard.css";
import { ResourceComposer } from "./WorkspaceResource";
import { optionalView } from "./optionalView";
import { LazyHtmlRenderDialog } from "./LazyHtmlRenderDialog";
import { hostPathKey } from "../lib/workspaceLinks";
import {
  approvalReceiptFromItem,
  questionReceiptFromItem,
  RequestReceipt,
  RequestSeal,
  RuleActionMenu,
  secretReceiptFromItem,
  type ApprovalRulePayload,
} from "./RequestReceipt";
import { CardHeader, CardShell, DateSep, ErrorLine, EventLine, FileCard, MessageTime, RoutineReportLine, SubagentCard, ToolImage, useBotsByThread } from "./ChatRows";
import { useT } from "../i18n";

export { CardHeader, CardShell, DateSep, ErrorLine, EventLine, FileCard, MessageTime, RoutineReportLine, SubagentCard, ToolImage, useBotsByThread };

export function AutomatedCard({ entry }: { entry: Extract<Entry, { kind: "automated" }> }) {
  const t = useT();
  const { message, fromBot } = entry;
  return <div className="automated-card fade-up">
    <div className="automated-head">
      {fromBot ? <Avatar shape={fromBot.shape} color={fromBot.color} picture={fromBot.avatarImage} petdex={fromBot.avatarPetdex} animation={fromBot.avatarAnimation} size={20} /> : <Clock size={15} aria-hidden="true" />}
      <span className="automated-title">{message.summary}</span>
      <span className="automated-from">{t("cards.automated.from", { from: message.from })}</span>
    </div>
    {message.issues.length > 0 && <ul className="automated-issues">
      {message.issues.map((issue) => <li key={issue.id} data-level={issue.level} title={issue.detail}>
        <span className="automated-dot" aria-hidden="true" />
        <span className="automated-issue">{issue.title}</span>
        {issue.state && <span className="automated-state">{issue.state}</span>}
        <span className="sr-only">{issue.level}</span>
      </li>)}
    </ul>}
    <details className="automated-details">
      <summary>{t("bots.instructions.title")}</summary>
      <div className="automated-body">{message.text}</div>
    </details>
  </div>;
}

// Interactive HTML render frames load only when a conversation contains a Page card.
const loadHtmlRenderFrame = () => import("./HtmlRenderFrame");
const HtmlRenderFrame = optionalView(() => loadHtmlRenderFrame().then((module) => module.HtmlRenderFrame));

// A fulfilled RPC acknowledges submission. Only server snapshots resolve cards.
// The ref also guards multiple events before React commits disabled controls.
type ResponseState = "idle" | "submitting" | "submitted" | "error";
export function useRequestResponse(pending: boolean) {
  const [state, setState] = useState<ResponseState>("idle");
  const locked = useRef(false);
  const canRespond = useRef(pending);
  canRespond.current = pending;
  const send = async (action: () => Promise<void>, onSubmitted?: () => void) => {
    if (!canRespond.current || locked.current) return;
    locked.current = true;
    setState("submitting");
    try {
      await action();
      onSubmitted?.();
      setState("submitted");
    } catch {
      // Never render raw transport errors: secret providers may echo input.
      locked.current = false;
      setState("error");
    }
  };
  return { state, send, disabled: !pending || state === "submitting" || state === "submitted" };
}

export function ResponseFeedback({ pending, state }: { pending: boolean; state: ResponseState }) {
  const t = useT();
  if (!pending || state === "idle") return null;
  return <div role={state === "error" ? "alert" : "status"} className={clsx("px-2.5 pt-2 pb-1 text-[12.5px]", state === "error" ? "text-danger-text" : "text-muted")}>
    {state === "error" ? t("cards.response.error") : state === "submitting" ? t("cards.response.sending") : t("cards.response.sentWaiting")}
  </div>;
}

// ---------- approval ----------
type ApprovalProps = { entry: Extract<Entry, { kind: "approval" }>; threadId: string };
export function ApprovalCard(props: ApprovalProps) {
  return <ApprovalRequestCard key={`${props.threadId}:${props.entry.item.id}:${props.entry.item.requestId}`} {...props} />;
}

function ApprovalRequestCard({ entry, threadId }: ApprovalProps) {
  const t = useT();
  const { item, request } = entry;
  const status = requestStatus(item, request);
  const pending = status === "pending";
  const response = useRequestResponse(pending);
  const decided = approvalDecision(item, request);
  const options = approvalOptions(item.options);
  const botSlug = useApp((s) => Object.values(s.bots).find((b) => b.mainThreadId === threadId)?.slug);
  const kindLabel: Record<string, string> = {
    command: t("cards.approval.kindCommand"),
    "file-change": t("cards.approval.kindFileChange"),
    "file-read": t("cards.approval.kindFileRead"),
    permission: t("cards.approval.kindPermission"),
    "mcp-elicitation": t("cards.approval.kindMcp"),
  };
  const statusLabel = pending
    ? t("cards.status.waiting")
    : status === "expired"
      ? t("cards.status.expired")
      : status === "cancelled" || decided === "cancel"
        ? t("cards.status.cancelled")
        : status === "unavailable"
          ? t("cards.status.unavailable")
          : decided === "decline"
            ? t("cards.status.denied")
            : decided
              ? t("cards.status.allowed")
              : t("cards.status.resolved");
  const act = (decision: ApprovalDecision) => response.send(() => respondRequest(threadId, request?.id ?? item.requestId, decision));
  const saveRule = async (payload: ApprovalRulePayload) => {
    const current = useApp.getState().settings?.rules ?? { alwaysAsk: [], allowWithoutAsking: [] };
    const next = payload.policy === "allow"
      ? {
          ...current,
          allowWithoutAsking: current.allowWithoutAsking.includes(payload.pattern)
            ? current.allowWithoutAsking
            : [...current.allowWithoutAsking, payload.pattern],
        }
      : {
          ...current,
          alwaysAsk: current.alwaysAsk.includes(payload.pattern)
            ? current.alwaysAsk
            : [...current.alwaysAsk, payload.pattern],
        };
    await saveSettings({ rules: next });
    toast(payload.policy === "allow" ? t("cards.approval.savedAlwaysRule") : t("cards.approval.savedNeverRule"));
  };
  const body = (
    <div className="wrap-anywhere">
      <div className="text-[14px]">{item.title || kindLabel[item.requestKind] || t("cards.approval.fallbackTitle")}</div>
      {item.reason && <div className="mt-1 text-[13px] text-muted">{item.reason}</div>}
      {item.prompt && <pre className="mt-2.5 max-h-48 overflow-auto rounded-lg bg-active px-3 py-2 font-mono text-[12px] whitespace-pre-wrap" style={item.requestKind === "command" && item.nativeItemRef?.driver === "antigravity" ? { overflowWrap: "anywhere" } : undefined}>{item.prompt}</pre>}
    </div>
  );
  if (!pending) {
    const receipt = approvalReceiptFromItem(item, request);
    const summary = status === "resolved" && !decided
      ? t("cards.approval.resolvedSummary", { target: item.title || kindLabel[item.requestKind] || t("cards.approval.fallbackAction") })
      : undefined;
    return (
      <RequestReceipt kind="approval" receipt={receipt} summary={summary} statusLabel={statusLabel}>
        {body}
      </RequestReceipt>
    );
  }
  return (
    <CardShell className="request-card">
      <RequestSeal kind="approval" status={statusLabel} className="is-waiting" />
      <h3 className="request-title"><ShieldAlert size={15} aria-hidden="true" />{t("cards.approval.header")}</h3>
      {body}
      <div className="mt-3 flex flex-wrap items-start gap-2" data-approval-actions="">
        {options.map((option, index) => <div key={option.decision} className="min-w-0">
          <Pill onClick={() => act(option.decision)} disabled={response.disabled} variant={index === 0 && option.decision !== "decline" && option.decision !== "cancel" ? "primary" : "soft"}>
            {option.label}
          </Pill>
          {option.warning && <div className="mt-1 max-w-48 text-[12px] text-muted">{option.warning}</div>}
        </div>)}
        <RuleActionMenu
          requestKind={item.requestKind}
          title={item.title}
          prompt={item.prompt}
          requestId={request?.id ?? item.requestId}
          botSlug={botSlug}
          disabled={response.disabled}
          onSaveRule={saveRule}
        />
      </div>
      <ResponseFeedback pending={pending} state={response.state} />
    </CardShell>
  );
}

// ---------- question ----------
type QuestionProps = { entry: Extract<Entry, { kind: "question" }>; threadId: string };
export function QuestionCard({ readOnly, ...props }: QuestionProps & { readOnly?: boolean }) {
  const { item, request } = props.entry;
  const key = `${props.threadId}:${item.id}:${item.requestId}`;
  // Only a genuinely expired card in a writable conversation keeps its options: each one becomes a new, quoted message.
  return !readOnly && canFollowUpExpired(item, request)
    ? <ExpiredQuestionCard key={key} {...props} />
    : <QuestionRequestCard key={key} {...props} />;
}

function fitsQuestionRow(question: Question) {
  return question.options.length <= 3 && question.options.every(option =>
    option.label.length <= 24 && !(question.multiSelect && option.description));
}

function ExpiredQuestionCard({ entry, threadId }: QuestionProps) {
  const t = useT();
  const { item } = entry;
  const all = useMemo(() => requestQuestions(item.questions), [item.questions]);
  // Free-text questions have nothing to pick here; they are still quoted in the follow-up.
  const questions = useMemo(() => all.filter((question) => question.options.length > 0), [all]);
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState<QuestionAnswers>({});
  // Sending a follow-up never touches the composer draft; useWorkCommand keeps its own in-flight state.
  const followUp = useWorkCommand(item.id);
  const noteId = useId();
  const active = useApp((s) => {
    const shell = s.threads[threadId];
    return !!shell?.activeRunId || ["preparing", "starting", "running", "waiting"].includes((shell?.activityRunStatus ?? shell?.status) ?? "");
  });
  const activeStep = Math.min(step, questions.length - 1);
  const q = questions[activeStep];
  if (!q) return null;
  const multiple = questions.length > 1;
  const last = activeStep === questions.length - 1;
  const selection = answers[q.id];
  const picked = Array.isArray(selection) ? selection : typeof selection === "string" ? [selection] : [];
  const row = fitsQuestionRow(q);
  const notes = q.options.map((option) => option.description).filter(Boolean).join(" · ");
  // After a failed send only Retry stays: useWorkCommand would resend the first answer.
  const locked = followUp.disabled || followUp.state === "error";
  const send = (next: QuestionAnswers) => {
    const text = expiredQuestionMessage(all, next);
    if (text) void followUp.send(messageCommand(threadId, text, active));
  };
  const choose = (value: string) => {
    if (locked) return;
    if (!q.multiSelect) {
      const next = { ...answers, [q.id]: value };
      setAnswers(next);
      if (last) send(next);
      else setStep(activeStep + 1);
      return;
    }
    const values = picked.includes(value) ? picked.filter((pickedValue) => pickedValue !== value) : [...picked, value];
    setAnswers({ ...answers, [q.id]: values });
  };
  const confirmStep = () => {
    if (locked || !picked.length) return;
    if (last) send(answers);
    else setStep(activeStep + 1);
  };
  return (
    <section className="request-card question-card question-card-expired fade-up" aria-label={t("cards.question.expiredLabel")} data-question-status="expired">
      <RequestSeal kind="question" status={t("cards.status.expired")} />
      <div className="question-card-header">
        <h3 className="question-card-title">{q.question}</h3>
      </div>
      <p id={noteId} className="question-expired-note">{t("cards.question.expiredNote")}</p>
      {q.multiSelect && <p className="question-hint">{t("cards.question.multiSelectHint")}</p>}
      <div className="question-options" data-layout={row ? "row" : "stack"} data-checklist={q.multiSelect || undefined}>
        {q.options.map((option, index) => {
          const value = option.value ?? option.label;
          const chosen = picked.includes(value);
          return <button type="button" key={value} disabled={locked} aria-pressed={chosen} aria-describedby={noteId} onClick={() => choose(value)} className="question-option">
            <span aria-hidden="true" className="question-option-badge">{q.multiSelect ? chosen && <Check size={14} strokeWidth={3} aria-hidden="true" /> : String.fromCharCode(65 + index)}</span>
            <span className="question-option-copy"><span className="question-option-label">{option.label}</span>{!row && option.description && <span className="question-option-description">{option.description}</span>}</span>
          </button>;
        })}
      </div>
      {row && notes && <p className="question-option-notes">{notes}</p>}
      {(multiple || q.multiSelect) && <div className="question-card-footer">
        {multiple && <div role="status" className="question-progress" aria-label={t("cards.question.stepAria", { current: activeStep + 1, total: questions.length })}><span className="question-step-label">{t("cards.question.stepProgress", { current: activeStep + 1, total: questions.length })}</span>{questions.map((question, index) => <span key={question.id} aria-hidden="true" className="question-progress-dot" data-active={index === activeStep} />)}</div>}
        <div className="question-navigation-actions">
          {activeStep > 0 && <Pill variant="soft" className="question-navigation" aria-describedby={noteId} disabled={locked} onClick={() => setStep(activeStep - 1)}>{t("common.back")}</Pill>}
          {q.multiSelect && <Pill className="question-navigation" aria-describedby={noteId} disabled={locked || !picked.length} onClick={confirmStep}>{last ? t("cards.question.sendAnswer") : t("common.next")}</Pill>}
        </div>
      </div>}
      {followUp.state !== "idle" && <p role={followUp.state === "error" ? "alert" : "status"} className={clsx("question-followup-status", followUp.state === "error" && "text-danger-text")}>
        {followUp.state === "error"
          ? <>{t("cards.question.sendAnswerError")} <button type="button" className="underline" onClick={followUp.retry}>{t("common.retry")}</button></>
          : followUp.state === "sending" ? t("cards.question.sendingAnswer") : t("cards.question.sentAsNewMessage")}
      </p>}
    </section>
  );
}

const IDLE_DRAFT_SUBSCRIBE = () => () => {};
const IDLE_DRAFT_SNAPSHOT = { step: 0, answers: {} as QuestionAnswers, custom: "", showCustom: false, response: "idle" as const };
const getIdleDraftSnapshot = () => IDLE_DRAFT_SNAPSHOT;

function QuestionRequestCard({ entry, threadId }: QuestionProps) {
  const t = useT();
  const { item, request } = entry;
  const questions = requestQuestions(item.questions);
  // Dismiss resolves the runtime request, while cancelling the question item.
  const status = item.status === "cancelled" && request?.status === "resolved" ? "cancelled" : requestStatus(item, request);
  const pending = status === "pending";
  const resolved = status === "resolved";
  const draft = useMemo(
    () => (pending ? questionDraft({ threadId, itemId: item.id, requestId: typeof item.requestId === "string" ? item.requestId : item.id }, questions) : null),
    [threadId, item.id, item.requestId, pending],
  );
  const { step, answers, custom, showCustom, response: responseState } = useSyncExternalStore(
    draft ? draft.subscribe : IDLE_DRAFT_SUBSCRIBE,
    draft ? draft.getSnapshot : getIdleDraftSnapshot,
    draft ? draft.getSnapshot : getIdleDraftSnapshot,
  );
  const [reviewStep, setReviewStep] = useState(0);
  const editor = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const activeDraft = useRef(draft);
  useEffect(() => {
    if (activeDraft.current && activeDraft.current !== draft) finishQuestionDraft(activeDraft.current);
    activeDraft.current = draft;
  }, [draft]);
  const response = { state: responseState, disabled: !pending || !draft?.editable, send: draft ? draft.send : async () => false };
  const answered = questionAnswers(item, request);
  const activeStep = Math.min(pending ? step : resolved ? reviewStep : 0, questions.length - 1);
  const q = questions[activeStep];
  const bot = useApp((s) => Object.values(s.bots).find((b) => b.mainThreadId === threadId));
  if (!q) return null;
  const takeOver = pending && bot && asksForTakeover(q);
  const canEdit = () => pending && !!draft && !response.disabled && draft.editable && step === draft.getSnapshot().step;
  const submit = (next: QuestionAnswers) => {
    if (!canEdit() || !draft) return;
    if (step < questions.length - 1) {
      draft.advance({ fromStep: step, answers: next, question: q, nextQuestion: questions[step + 1] });
      return;
    }
    draft.setAnswers(next);
    void response.send(() => answerQuestion(threadId, request?.id ?? item.requestId, next));
  };
  const choose = (value: string) => {
    if (!canEdit() || !draft) return;
    const current = draft.getSnapshot().answers;
    const answer = current[q.id];
    const selected = Array.isArray(answer) ? answer : [];
    const nextValue = q.multiSelect
      ? selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value]
      : value;
    const next = { ...current, [q.id]: nextValue };
    draft.selectAnswers(next);
    if (!q.multiSelect) submit(next);
  };
  const selection = pending ? answers[q.id] : resolved ? answered[q.id] : undefined;
  const checklist = pending && q.multiSelect === true;
  const chosen = (value: string) => Array.isArray(selection) ? selection.includes(value) : !checklist && selection === value;
  const values = resolved || (responseState === "submitted" && !showCustom)
    ? Array.isArray(selection) ? selection : typeof selection === "string" ? [selection] : []
    : [];
  const customValues = values.filter((value) => !q.options.some((option) => (option.value ?? option.label) === value));
  const customAnswer = showCustom ? customQuestionAnswer(q, custom) : null;
  const currentAnswer = customAnswer ?? (Array.isArray(selection) ? selection.length ? selection : null : typeof selection === "string" && selection.length ? selection : null);
  const submitCurrent = () => { if (draft && currentAnswer !== null) submit({ ...draft.getSnapshot().answers, [q.id]: currentAnswer }); };
  const statusLabel = resolved
    ? t("cards.status.answered")
    : status === "expired"
      ? t("cards.status.expired")
      : status === "cancelled"
        ? t("cards.status.cancelled")
        : status === "unavailable"
          ? t("cards.status.unavailable")
          : t("cards.status.waiting");
  const customPlaceholder = t("cards.question.customPlaceholder");
  const customField = {
    ref: (element: HTMLInputElement | HTMLTextAreaElement | null) => { editor.current = element; },
    disabled: response.disabled, value: custom,
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => draft?.setCustom({ custom: event.target.value, question: q }),
    placeholder: customPlaceholder, "aria-label": customPlaceholder, className: "question-custom-editor",
  };
  const revealCustom = () => {
    if (!canEdit() || !draft) return;
    // Keep reveal and focus in this explicit tap, so mobile keyboards may open.
    flushSync(() => draft.showCustom());
    editor.current?.focus({ preventScroll: true });
  };
  const dismissible = pending && !!request && (request.responseCapability?.type === "message" || (item.responseMode === "message" && !request.responseCapability));
  const multiple = questions.length > 1;
  const showFooter = (multiple && (pending || resolved)) || (pending && q.multiSelect === true);
  const last = activeStep === questions.length - 1;
  const row = fitsQuestionRow(q);
  const notes = q.options.map((option) => option.description).filter(Boolean).join(" · ");
  const picked = checklist && Array.isArray(selection) ? selection.map((value) => q.options.find((option) => (option.value ?? option.label) === value)?.label ?? value) : [];

  const card = (
    <section className={clsx("question-card fade-up", resolved ? "question-card-answered" : "request-card")} aria-label={resolved ? t("cards.question.answeredLabel") : t("cards.question.label")} data-question-status={status}>
      {!resolved && <RequestSeal kind="question" status={statusLabel} className={pending ? "is-waiting" : undefined} />}
      <div className="question-card-header">
        <h3 className="question-card-title">{q.question}</h3>
        {dismissible && <button type="button" disabled={response.disabled} onClick={() => response.send(() => dismissQuestion(threadId, request.id), { discard: true })} className="question-dismiss" aria-label={t("common.dismiss")}><X size={18} /></button>}
      </div>
      {resolved && <span className="sr-only">{t("cards.status.answered")}</span>}
      {pending && q.multiSelect && <p className="question-hint">{t("cards.question.multiSelectHint")}</p>}
      {takeOver && <div className="pb-2"><Pill onClick={() => openDialog({ kind: "computer", slug: bot.slug })} className="w-full"><Monitor size={14} /> {t("cards.question.takeOver")}</Pill></div>}
      {resolved && <div className="question-answer-summary"><span>{t("cards.question.yourAnswer")}</span><p>{values.map(value => q.options.find(option => (option.value ?? option.label) === value)?.label ?? value).join(", ")}</p></div>}
      {/* Short choices are small pills in a row, with what they mean in one quiet line underneath. */}
      <div className="question-options" data-layout={row ? "row" : "stack"} data-checklist={checklist || undefined}>
        {q.options.map((option, index) => {
          const value = option.value ?? option.label;
          if (resolved && !chosen(value)) return null;
          return <button type="button" key={value} disabled={response.disabled} aria-pressed={chosen(value)} onClick={() => choose(value)} className="question-option">
            <span aria-hidden="true" className="question-option-badge">{checklist ? chosen(value) && <Check size={14} strokeWidth={3} aria-hidden="true" /> : String.fromCharCode(65 + index)}</span>
            <span className="question-option-copy"><span className="question-option-label">{option.label}</span>{!row && option.description && !resolved && <span className="question-option-description">{option.description}</span>}</span>
          </button>;
        })}
        {customValues.map((value, index) => <p key={index} className="question-custom-answer">{value}</p>)}
        {pending && q.allowCustomAnswer && (showCustom
          ? <form onSubmit={(event) => { event.preventDefault(); submitCurrent(); }} className="question-custom-form">
              {q.initialAnswer !== undefined ? <textarea {...customField} rows={4} /> : <input {...customField} />}
              {!showFooter && <Pill type="submit" disabled={currentAnswer === null || response.disabled}>{t("common.send")}</Pill>}
            </form>
          : <button type="button" disabled={response.disabled} onClick={revealCustom} className="question-custom-trigger">{t("cards.question.somethingElse")}</button>)}
      </div>
      {row && pending && notes && <p className="question-option-notes">{notes}</p>}
      {picked.length > 0 && <ul className="question-picked" aria-label={t("cards.question.pickedAria")}>{picked.map((label, index) => <li key={index}>{label}</li>)}</ul>}
      {showFooter && <div className="question-card-footer">
        {multiple && <div role="status" className="question-progress" aria-label={t("cards.question.stepAria", { current: activeStep + 1, total: questions.length })}><span className="question-step-label">{t("cards.question.stepProgress", { current: activeStep + 1, total: questions.length })}</span>{questions.map((question, index) => <span key={question.id} aria-hidden="true" className="question-progress-dot" data-active={index === activeStep} />)}</div>}
        <div className="question-navigation-actions">
          {pending && activeStep > 0 && <Pill variant="soft" className="question-navigation" disabled={response.disabled} onClick={() => draft?.back({ question: q, previousQuestion: questions[step - 1] })}>{t("common.back")}</Pill>}
          {pending && <Pill className="question-navigation" disabled={response.disabled || currentAnswer === null} onClick={submitCurrent}>{last ? t("common.done") : t("common.next")}</Pill>}
          {resolved && <>
            <Pill variant="soft" className="question-navigation" disabled={activeStep === 0} onClick={() => setReviewStep(activeStep - 1)}>{t("common.back")}</Pill>
            <Pill className="question-navigation" disabled={last} onClick={() => setReviewStep(activeStep + 1)}>{t("common.next")}</Pill>
          </>}
        </div>
      </div>}
      <ResponseFeedback pending={pending} state={response.state} />
    </section>
  );

  if (resolved) {
    return (
      <RequestReceipt kind="question" fullAnswer={!multiple && typeof selection === "string" ? customValues[0] : undefined} receipt={questionReceiptFromItem(item, request)} statusLabel={statusLabel} ariaLabel={t("cards.question.answeredLabel")}>
        {card}
      </RequestReceipt>
    );
  }
  return card;
}

// ---------- secret ----------
type SecretProps = { entry: Extract<Entry, { kind: "secret" }>; threadId: string };
export function SecretCard(props: SecretProps) {
  return <SecretRequestCard key={`${props.threadId}:${props.entry.item.id}`} {...props} />;
}

function SecretRequestCard({ entry, threadId }: SecretProps) {
  const t = useT();
  const { item } = entry;
  const { multiple, inputs } = secretInputs(item);
  // Inputs stay uncontrolled so typed values never sit in React state. Each ref callback is
  // stable while typing and clears its detached node before effects run when another client
  // resolves the request or the card unmounts.
  const privateInputs = useRef(new Map<string, HTMLInputElement>());
  const attachers = useRef(new Map<string, (element: HTMLInputElement | null) => void>());
  const attachPrivateInput = (key: string) => {
    let attach = attachers.current.get(key);
    if (!attach) {
      attach = (element) => {
        const previous = privateInputs.current.get(key);
        if (previous && previous !== element) previous.value = "";
        if (element) privateInputs.current.set(key, element); else privateInputs.current.delete(key);
      };
      attachers.current.set(key, attach);
    }
    return attach;
  };
  const [filled, setFilled] = useState<ReadonlySet<string>>(new Set());
  const [shown, setShown] = useState<ReadonlySet<string>>(new Set());
  const status = secretStatus(item);
  const pending = status === "pending";
  const response = useRequestResponse(pending);
  // Clear private input as soon as the authoritative card closes, including
  // cancellation by another client while a save is still in flight.
  const clearPrivateInput = () => {
    for (const element of privateInputs.current.values()) element.value = "";
    setFilled(new Set());
    setShown(new Set());
  };
  useEffect(() => { if (!pending) clearPrivateInput(); }, [pending]);
  const save = (answer: string | Record<string, string> | null) => response.send(() => answerSecret(threadId, item.id, answer), clearPrivateInput);
  const submit = () => {
    if (!multiple) { const secret = privateInputs.current.get("")?.value; if (secret) void save(secret); return; }
    const values = secretValuesToSubmit(inputs, (key) => privateInputs.current.get(key)?.value);
    if (values) void save(values);
  };
  const canSave = canSubmitSecret(inputs, filled);
  const toggle = (set: ReadonlySet<string>, key: string, on: boolean) => { const next = new Set(set); if (on) next.add(key); else next.delete(key); return next; };
  const link = pending ? secretLink(item) : null;
  const statusLabel = status === "saved"
    ? t("cards.status.savedSecurely")
    : status === "declined"
      ? t("cards.status.declined")
      : status === "cancelled"
        ? t("cards.status.cancelled")
        : status === "expired"
          ? t("cards.status.expired")
          : pending
            ? t("cards.status.waiting")
            : t("cards.status.unavailable");
  const fieldLabel = (input: SecretInput) => (input.optional ? t("cards.secret.optionalField", { label: input.label }) : input.label);
  const field = (input: SecretInput) => {
    const visible = !input.secret || shown.has(input.key);
    return (
      <div className="secret-field flex min-w-0 items-center gap-2">
        {input.secret && <Lock size={14} className="shrink-0 text-muted" />}
        <input ref={attachPrivateInput(input.key)} type={visible ? "text" : "password"} autoComplete="off" spellCheck={false} disabled={response.disabled}
          onChange={(e) => { const has = multiple ? e.target.value.trim().length > 0 : e.target.value.length > 0; setFilled((set) => toggle(set, input.key, has)); }}
          placeholder={input.placeholder} aria-label={fieldLabel(input)} className="min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-muted" />
        {input.secret && <button type="button" disabled={response.disabled} onClick={() => setShown((set) => toggle(set, input.key, !visible))} aria-label={visible ? t("cards.secret.hideField", { label: input.label }) : t("cards.secret.showField", { label: input.label })} className="secret-visibility grid shrink-0 place-items-center rounded-full text-fg hover:bg-hover disabled:opacity-50">
          {visible ? <EyeOff size={16} /> : <Eye size={16} />}
        </button>}
      </div>
    );
  };
  if (!pending) {
    const receipt = secretReceiptFromItem(item);
    const summary = status === "saved" ? t("cards.secret.savedSummary", { label: item.label || t("cards.secret.fallbackTitle") }) : undefined;
    return (
      <RequestReceipt kind="secret" receipt={receipt} summary={summary} statusLabel={statusLabel}>
        <div className="wrap-anywhere">
          {item.reason && <div className="mb-2 text-[13px] text-muted">{item.reason}</div>}
          <div className="flex items-center gap-2 text-[13px] text-muted">
            {status === "saved" ? <><Check size={14} /> {t("cards.secret.savedPrivate")}</> : t("cards.secret.notShared")}
          </div>
        </div>
        <div className="mt-2 text-[12px] text-muted">
          {t("cards.secret.storedNote")}
        </div>
      </RequestReceipt>
    );
  }
  return (
    <CardShell className="request-card">
      <RequestSeal kind="secret" status={statusLabel} className="is-waiting" />
      <h3 className="request-title"><KeyRound size={15} aria-hidden="true" />{item.label || t("cards.secret.fallbackTitle")}</h3>
      <div className="wrap-anywhere">
        {item.reason && <div className="mb-2 text-[13px] text-muted">{item.reason}</div>}
        {link && (
          <div className="mb-2.5 flex min-w-0 flex-col items-start gap-1">
            <a href={link.href} target="_blank" rel="noopener noreferrer" className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-full bg-pill-soft px-3.5 text-[13px] font-medium text-fg hover:bg-active">
              <span className="truncate">{t("cards.secret.openHost", { host: link.host })}</span><ExternalLink size={13} className="shrink-0" />
            </a>
            {/* A link found in the reason is already shown there. */}
            {typeof item.url === "string" && <div className="font-mono text-[12px] break-all text-muted">{link.href}</div>}
          </div>
        )}
        <form onSubmit={(e) => { e.preventDefault(); submit(); }} className="flex flex-col gap-2">
          {multiple ? inputs.map((input) => (
            <div key={input.key} className="flex min-w-0 flex-col gap-1">
              <span aria-hidden="true" className="text-[12.5px] text-muted">{fieldLabel(input)}</span>
              {field(input)}
            </div>
          )) : field(inputs[0])}
          <div className="mt-1 flex flex-wrap gap-2">
            <Pill type="submit" disabled={!canSave || response.disabled}>{t("cards.secret.saveSecurely")}</Pill>
            <Pill type="button" variant="soft" disabled={response.disabled} onClick={() => save(null)}>{t("cards.secret.decline")}</Pill>
          </div>
        </form>
      </div>
      <div className="mt-2 text-[12px] text-muted">
        {t("cards.secret.storedNote")}
      </div>
      <ResponseFeedback pending={pending} state={response.state} />
    </CardShell>
  );
}

// ---------- page (html_render) ----------
// Live interactive inline sandboxed frame (width-breakpoint heights, LRU cache, 20k cap,
// live postMessage theme bridge) paired with HtmlRenderDialog (50–200% zoom reflow,
// 1144px / Wide toggle, Esc/Cmd+K forwarding, Download .html, Save PNG, strict CSP).

type PageEntry = Extract<Entry, { kind: "page" }>;
type PageLoad = { kind: "loading" } | { kind: "ready"; html: string; url: string } | { kind: "error" };

export function PageCard({ entry, threadId, onAsk }: { entry: PageEntry; threadId?: string; onAsk?: (text: string) => Promise<void> }) {
  return <PagePreview entry={entry} threadId={threadId} onAsk={onAsk} />;
}

function PagePreview({ entry, threadId, onAsk }: { entry: PageEntry; threadId?: string; onAsk?: (text: string) => Promise<void> }) {
  const t = useT();
  const [load, setLoad] = useState<PageLoad>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [frameAttempt, setFrameAttempt] = useState(0);
  const [updateError, setUpdateError] = useState(false);
  const [updated, setUpdated] = useState(false);
  const [viewerLoad, setViewerLoad] = useState<{ html: string; url: string } | null>(null);
  const [pending, setPending] = useState<{ html: string; url: string } | null>(null);
  const current = useRef<{ html: string; url: string } | null>(null);
  const isOpen = useRef(false);
  const [measuredHeight, setMeasuredHeight] = useState<number>(() => (Number.isFinite(entry.height) && entry.height > 0 ? entry.height : 480));
  const [full, setFull] = useState(false);
  const viewport = useVisualViewport(full);
  const opener = useRef<HTMLButtonElement>(null);
  const title = entry.title.trim() || t("chat.page.untitled");
  const dock = useContext(ArtifactContext);
  useEffect(() => {
    if (load.kind === "ready") dock?.update({ id: entry.id, html: load.html, url: load.url });
  }, [dock, load, entry.id]);

  useEffect(() => {
    const controller = new AbortController();
    void loadHtmlRenderFrame().catch(() => {});
    setUpdateError(false);
    if (!current.current) setLoad({ kind: "loading" });
    const read = async () => {
      try {
        const url = await assetUrl({ _tag: "attachment", attachmentId: entry.attachmentId, disposition: "inline" });
        if (controller.signal.aborted) return;
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw new Error("Page unavailable");
        const html = await response.text();
        if (!controller.signal.aborted) {
          const next = { html, url };
          const hadPage = !!current.current;
          current.current = next;
          setLoad({ kind: "ready", ...next });
          if (hadPage) {
            setUpdated(true);
            // The parent can't see input inside the sandboxed frame, so an open viewer always asks before reloading.
            if (isOpen.current) setPending(next);
          }
        }
      } catch {
        if (!controller.signal.aborted) { if (current.current) setUpdateError(true); else setLoad({ kind: "error" }); }
      }
    };
    void read();
    return () => controller.abort();
  }, [entry.attachmentId, attempt]);

  useEffect(() => {
    if (!updated) return;
    const timer = window.setTimeout(() => setUpdated(false), 3000);
    return () => window.clearTimeout(timer);
  }, [updated, entry.attachmentId]);

  return (
    <div className="page-card fade-up">
      {load.kind === "ready" ? (
        <HtmlRenderFrame
          key={frameAttempt}
          loading={<div className="page-card-placeholder"><span role="status" aria-label={t("chat.page.loadingAria")}><Spinner /></span></div>}
          failed={<div className="page-card-placeholder"><div role="alert"><p>{t("chat.page.loadError")}</p><button type="button" onClick={() => setFrameAttempt((value) => value + 1)}>{t("common.retry")}</button></div></div>}
          html={load.html}
          title={title}
          cacheKey={entry.attachmentId}
          heights={entry.heights}
          fallbackHeight={entry.height}
          onHeightChange={setMeasuredHeight}
          onCommandPalette={() => openDialog("search")}
          onExpand={() => {
            isOpen.current = true;
            setPending(null);
            setViewerLoad(current.current);
            setFull(true);
          }}
          expandRef={opener}
          expandLabel={t("chat.page.openAria", { title })}
          expandClassName="page-card-expand"
          viewportClassName="page-card-preview"
          className="m-0 rounded-none border-0"
        />
      ) : (
        <div className="page-card-placeholder">
          {load.kind === "error" ? (
            <div role="alert">
              <p>{t("chat.page.loadError")}</p>
              <button type="button" onClick={() => setAttempt((value) => value + 1)}>{t("common.retry")}</button>
            </div>
          ) : (
            <span role="status" aria-label={t("chat.page.loadingAria")}><Spinner /></span>
          )}
        </div>
      )}
      {load.kind === "ready" && <ArtifactAction className="page-card-expand page-card-dock" artifact={{
        title, resource: { _tag: "attachment", attachmentId: entry.attachmentId }, scopeThreadId: threadId, fileKind: "html",
        page: { id: entry.id, html: load.html, url: load.url },
      }} />}
      <span role="status" className="page-card-update">{updated ? t("chat.page.updated") : null}</span>
      {updateError && (
        <div role="alert" className="page-card-update-error">
          {t("chat.page.updateError")} <button onClick={() => setAttempt((value) => value + 1)}>{t("common.retry")}</button>
        </div>
      )}
      {full && viewerLoad && <LazyHtmlRenderDialog
        open
        onClose={() => { isOpen.current = false; setFull(false); }}
        html={viewerLoad.html}
        title={title}
        hasUpdate={Boolean(pending)}
        onReloadUpdate={pending ? () => { setViewerLoad(pending); setPending(null); } : undefined}
        onCommandPalette={() => openDialog("search")}
        initialHeight={measuredHeight}
        closeLabel={t("chat.page.closeAria")}
        updateClassName="page-viewer-update"
        returnFocusTo={opener}
        dialogStyle={viewport ? { height: viewport.height, top: viewport.top, bottom: "auto" } : undefined}
        footer={onAsk && threadId ? (
          <ResourceComposer
            title={title}
            // Keyed by file, so a revision spelled with other case or slashes keeps an unsent draft.
            draftKey={JSON.stringify([threadId, entry.artifactPath ? hostPathKey(entry.artifactPath) : entry.attachmentId])}
            onAsk={onAsk}
          />
        ) : undefined}
      />}
    </div>
  );
}
