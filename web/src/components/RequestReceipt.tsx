import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import clsx from "clsx";
import { Ban, Check, ChevronDown, Clock, KeyRound, MessageSquareCheck, ShieldBan, ShieldCheck, ShieldX, SlidersHorizontal } from "lucide-react";
import { approvalDecision, questionAnswers, requestQuestions, requestStatus, secretLink, secretStatus, type ApprovalDecision, type RequestStatus } from "../lib/runtimeRequests";
import type { RuntimeRequest, TurnItem } from "../lib/types";

export type RequestKind = "approval" | "question" | "secret";

export type ReceiptTone = "positive" | "negative" | "neutral";

export type ApprovalReceiptInput = {
  kind: "approval";
  decision?: ApprovalDecision;
  status?: RequestStatus;
  /** Short action description (e.g. "bash command", "file change"). */
  subject?: string | null;
  requestKind?: string | null;
};

export type QuestionReceiptInput = {
  kind: "question";
  status?: RequestStatus;
  answer?: string | readonly string[] | null;
};

export type SecretReceiptInput = {
  kind: "secret";
  status?: RequestStatus | "saved" | "declined";
  /** Human label like "login" or "API key". */
  label?: string | null;
  /** Optional host like "github.com". */
  host?: string | null;
};

export type ReceiptSummaryInput = ApprovalReceiptInput | QuestionReceiptInput | SecretReceiptInput;

const MAX_SUMMARY_ANSWER = 64;
const MAX_RULE_PATTERN = 160;

const APPROVAL_SUBJECT_BY_KIND: Readonly<Record<string, string>> = {
  command: "bash command",
  "file-change": "file change",
  "file-read": "file read",
  permission: "tool action",
  "mcp-elicitation": "connected app action",
};

const REQUEST_KIND_LABEL: Readonly<Record<RequestKind, string>> = {
  approval: "Approval",
  question: "Question",
  secret: "Secret",
};

function cleanSingleLine(value: string | null | undefined, max = 96): string {
  if (typeof value !== "string") return "";
  const compact = value.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!compact) return "";
  return compact.length > max ? `${compact.slice(0, max - 1).trimEnd()}…` : compact;
}

function approvalSubject(input: Pick<ApprovalReceiptInput, "subject" | "requestKind">): string {
  const custom = cleanSingleLine(input.subject, 72);
  if (custom) return custom;
  if (input.requestKind && input.requestKind in APPROVAL_SUBJECT_BY_KIND) {
    return APPROVAL_SUBJECT_BY_KIND[input.requestKind];
  }
  return "action";
}

/** Builds the concise 1-line summary string shown in a collapsed RequestReceipt. */
export function formatReceiptSummary(input: ReceiptSummaryInput): string {
  if (input.kind === "approval") {
    const subject = approvalSubject(input);
    const { decision, status } = input;
    if (status === "expired") return `Expired ${subject}`;
    if (status === "cancelled" || decision === "cancel") return `Cancelled ${subject}`;
    if (status === "unavailable") return `Unavailable ${subject}`;
    if (decision === "decline") return `Denied ${subject}`;
    if (decision === "acceptAlways") return `Always allowed ${subject}`;
    if (decision === "acceptForSession") return `Allowed ${subject} for session`;
    return `Approved ${subject}`;
  }

  if (input.kind === "question") {
    if (input.status === "expired") return "Expired question";
    if (input.status === "cancelled") return "Dismissed question";
    if (input.status === "unavailable") return "Question unavailable";
    const raw = Array.isArray(input.answer)
      ? input.answer.map((part) => cleanSingleLine(part, MAX_SUMMARY_ANSWER)).filter(Boolean).join(", ")
      : cleanSingleLine(typeof input.answer === "string" ? input.answer : null, MAX_SUMMARY_ANSWER);
    const clipped = raw.length > MAX_SUMMARY_ANSWER ? `${raw.slice(0, MAX_SUMMARY_ANSWER - 1).trimEnd()}…` : raw;
    return clipped ? `Answered '${clipped}'` : "Answered question";
  }

  const label = cleanSingleLine(input.label, 48) || "secret";
  const host = cleanSingleLine(input.host, 64);
  const alreadyMentionsHost = host !== "" && label.toLowerCase().includes(host.toLowerCase());
  const target = host && !alreadyMentionsHost ? `${label} for ${host}` : label;
  if (input.status === "declined") return `Declined ${target}`;
  if (input.status === "cancelled") return `Cancelled ${target}`;
  if (input.status === "expired") return `Expired ${target}`;
  if (input.status === "unavailable") return `${target} unavailable`;
  return `Saved ${target}`;
}

/** Visual tone for the receipt status icon. */
export function receiptTone(input: ReceiptSummaryInput): ReceiptTone {
  if (input.kind === "approval") {
    if (input.decision === "decline") return "negative";
    if (input.status === "expired" || input.status === "cancelled" || input.status === "unavailable" || input.decision === "cancel") return "neutral";
    return "positive";
  }
  if (input.kind === "question") {
    return input.status && input.status !== "resolved" ? "neutral" : "positive";
  }
  if (input.status === "declined") return "negative";
  if (input.status === "saved") return "positive";
  return "neutral";
}

/** Extracts a ReceiptSummaryInput from a resolved T3 approval turn item. */
export function approvalReceiptFromItem(item: TurnItem, request?: RuntimeRequest): ApprovalReceiptInput {
  const status = requestStatus(item, request);
  const decision = approvalDecision(item, request);
  const requestKind = typeof item.requestKind === "string" ? item.requestKind : null;
  // Prefer the canonical short kind label for commands ("bash command") unless a custom concise title is present.
  const subject = requestKind === "command"
    ? "bash command"
    : typeof item.title === "string" && item.title.trim() ? item.title.trim() : null;
  return { kind: "approval", decision, status, subject, requestKind };
}

/** Extracts a ReceiptSummaryInput from a resolved T3 question turn item. */
export function questionReceiptFromItem(item: TurnItem, request?: RuntimeRequest): QuestionReceiptInput {
  const status = item.status === "cancelled" && request?.status === "resolved" ? "cancelled" : requestStatus(item, request);
  const questions = requestQuestions(item.questions);
  const answered = questionAnswers(item, request);
  const parts: string[] = [];
  for (const question of questions) {
    const raw = answered[question.id];
    const values = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
    for (const value of values) {
      const matched = question.options.find((option) => (option.value ?? option.label) === value);
      const label = matched?.label ?? value;
      if (label.trim()) parts.push(label.trim());
    }
  }
  if (parts.length === 0) {
    for (const raw of Object.values(answered)) {
      const values = Array.isArray(raw) ? raw : [raw];
      for (const value of values) if (value.trim()) parts.push(value.trim());
    }
  }
  return { kind: "question", status, answer: parts.length ? parts : null };
}

/** Extracts a ReceiptSummaryInput from a resolved T3 secret turn item. Never reads secret values. */
export function secretReceiptFromItem(item: TurnItem): SecretReceiptInput {
  const status = secretStatus(item);
  const link = secretLink(item);
  const rawLabel = typeof item.label === "string" ? item.label.trim() : "";
  const label = rawLabel ? rawLabel.charAt(0).toLowerCase() + rawLabel.slice(1) : "secret";
  return { kind: "secret", status, label, host: link?.host ?? null };
}

// ---------- RequestSeal ----------

export type RequestSealProps = {
  kind?: RequestKind;
  /** Optional right-aligned status indicator (e.g. "Waiting for you", "Approved"). */
  status?: ReactNode;
  /** Defaults to "Threebot request". */
  label?: string;
  className?: string;
};

/**
 * Compact, untrusted-UI-proof header seal distinguishing genuine gateway/T3 approval,
 * question, and secret cards from bot-rendered markdown or HTML.
 */
export function RequestSeal({ kind, status, label = "Threebot request", className }: RequestSealProps) {
  const kindText = kind ? REQUEST_KIND_LABEL[kind] : null;
  return (
    <div
      role="note"
      aria-label={kindText ? `${label} · ${kindText}` : label}
      title="Verified Threebot system request — rendered by Threebot, not the Bot"
      data-threebot-seal="verified"
      data-request-kind={kind}
      className={clsx(
        "request-seal flex min-w-0 select-none items-center gap-1.5 rounded-[11px] border border-line-strong bg-elevated px-2.5 py-1 text-[11.5px] leading-4 text-fg",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className="grid size-4 shrink-0 place-items-center rounded-full bg-pill text-pill-fg"
      >
        <ShieldCheck size={11} strokeWidth={2.4} />
      </span>
      <span className="truncate font-semibold tracking-[0.01em]">{label}</span>
      {kindText && (
        <>
          <span aria-hidden="true" className="text-faint">·</span>
          <span className="shrink-0 text-muted">{kindText}</span>
        </>
      )}
      {status !== undefined && status !== null && (
        <span className="ml-auto shrink-0 text-[11.5px] font-normal text-muted">{status}</span>
      )}
    </div>
  );
}

// ---------- RequestReceipt ----------

export type RequestReceiptProps = {
  kind: RequestKind;
  /** Keep a single free-text answer readable without opening the details. */
  fullAnswer?: string;
  /** Explicit 1-line summary, or omit when providing `receipt` to auto-format. */
  summary?: string;
  /** Structured receipt data used to auto-format summary and status icon. */
  receipt?: ReceiptSummaryInput;
  /** Override visual tone when passing a raw `summary`. */
  tone?: ReceiptTone;
  /** Right-hand status shown on the expanded RequestSeal. */
  statusLabel?: ReactNode;
  /** Whether to show the RequestSeal inside the expanded details pane (default true). */
  showSeal?: boolean;
  /** Uncontrolled initial state (default false = collapsed 1-line receipt). */
  defaultExpanded?: boolean;
  /** Controlled expanded state. */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  /** Original request details revealed when the user clicks "Show". */
  children?: ReactNode;
  ariaLabel?: string;
  className?: string;
};

function receiptIcon(kind: RequestKind, tone: ReceiptTone) {
  if (tone === "negative") return <ShieldX size={13} strokeWidth={2.2} />;
  if (tone === "neutral") return <Clock size={13} strokeWidth={2} />;
  if (kind === "secret") return <KeyRound size={13} strokeWidth={2} />;
  if (kind === "question") return <MessageSquareCheck size={13} strokeWidth={2} />;
  return <Check size={13} strokeWidth={2.4} />;
}

/**
 * Collapses a resolved approval, question, or secret card into a compact 1-line receipt
 * (e.g. "Approved bash command · Show") with an accessible Show/Hide disclosure.
 */
export function RequestReceipt({
  kind,
  fullAnswer,
  summary,
  receipt,
  tone,
  statusLabel,
  showSeal = true,
  defaultExpanded = false,
  expanded: controlledExpanded,
  onExpandedChange,
  children,
  ariaLabel,
  className,
}: RequestReceiptProps) {
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(defaultExpanded);
  const expanded = controlledExpanded ?? uncontrolledExpanded;
  const detailsId = useId();

  const resolvedSummary = useMemo(() => {
    const explicit = cleanSingleLine(summary, 120);
    if (explicit) return explicit;
    if (receipt) return formatReceiptSummary(receipt);
    return formatReceiptSummary(
      kind === "approval" ? { kind: "approval" } : kind === "question" ? { kind: "question" } : { kind: "secret", status: "saved" },
    );
  }, [summary, receipt, kind]);

  const resolvedTone: ReceiptTone = tone ?? (receipt ? receiptTone(receipt) : "positive");
  const hasDetails = children !== undefined && children !== null && children !== false;

  const toggle = () => {
    const next = !expanded;
    if (controlledExpanded === undefined) setUncontrolledExpanded(next);
    onExpandedChange?.(next);
  };

  return (
    <div
      data-request-receipt=""
      data-request-kind={kind}
      data-receipt-expanded={expanded ? "true" : "false"}
      aria-label={ariaLabel}
      className={clsx(
        "request-receipt fade-up my-1 w-full max-w-[560px] rounded-[14px] border border-line bg-card text-[12.5px] leading-5",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5 px-3 py-1.5">
        <span
          aria-hidden="true"
          className={clsx(
            "grid size-5 shrink-0 place-items-center rounded-full",
            resolvedTone === "positive" && "bg-success/15 text-success",
            resolvedTone === "negative" && "bg-danger/15 text-danger",
            resolvedTone === "neutral" && "bg-active text-muted",
          )}
        >
          {receiptIcon(kind, resolvedTone)}
        </span>
        {fullAnswer && !expanded ? (
          // Mirrors formatReceiptSummary's `Answered '...'` phrasing without truncating or collapsing newlines.
          <span className="min-w-0 flex-1 whitespace-pre-wrap text-sm text-fg [overflow-wrap:anywhere]">{statusLabel} '{fullAnswer}'</span>
        ) : (
          <span className="min-w-0 flex-1 truncate text-muted" title={resolvedSummary}>
            {resolvedSummary}
          </span>
        )}
        {hasDetails && (
          <>
            <span aria-hidden="true" className="shrink-0 text-faint"> · </span>
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={detailsId}
              onClick={toggle}
              className="shrink-0 rounded-md px-1.5 py-0.5 text-[12px] font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              {expanded ? "Hide" : "Show"}
            </button>
          </>
        )}
      </div>
      {hasDetails && expanded && (
        <div id={detailsId} className="request-receipt-details border-t border-line px-3 py-2.5">
          {showSeal && <RequestSeal kind={kind} status={statusLabel} className="mb-2" />}
          {children}
        </div>
      )}
    </div>
  );
}

// ---------- RuleActionMenu ----------

export type RulePolicy = "allow" | "deny";
export type RuleScope = "bot" | "global";

export type ApprovalRulePayload = {
  /** "allow" (Always) or "deny" (Never). */
  policy: RulePolicy;
  /** Target persistence bucket for gateway settings/rule storage. */
  bucket: "allowWithoutAsking" | "neverAllow";
  /** Normalized matching pattern for gateway rule evaluation. */
  pattern: string;
  /** Approval request kind (e.g. "command", "file-change", "file-read", "permission"). */
  requestKind: string;
  /** Optional target detail extracted from command/tool input. */
  target?: string;
  scope: RuleScope;
  botSlug?: string;
  requestId?: string;
  createdAt: string;
};

export type BuildApprovalRuleInput = {
  policy: RulePolicy;
  requestKind?: string | null;
  title?: string | null;
  prompt?: string | null;
  target?: string | null;
  scope?: RuleScope;
  botSlug?: string;
  requestId?: string;
  now?: () => string;
};

/**
 * Derives a clean, deterministic gateway rule payload for an "Always" or "Never" decision.
 */
export function buildApprovalRulePayload(input: BuildApprovalRuleInput): ApprovalRulePayload {
  const requestKind = cleanSingleLine(input.requestKind, 48) || "action";
  const rawTarget = cleanSingleLine(input.target, MAX_RULE_PATTERN)
    || cleanSingleLine(input.prompt, MAX_RULE_PATTERN)
    || cleanSingleLine(input.title, MAX_RULE_PATTERN);
  const pattern = rawTarget ? `${requestKind}: ${rawTarget}` : requestKind;
  const scope: RuleScope = input.scope ?? (input.botSlug ? "bot" : "global");

  return {
    policy: input.policy,
    bucket: input.policy === "allow" ? "allowWithoutAsking" : "neverAllow",
    pattern: pattern.slice(0, MAX_RULE_PATTERN),
    requestKind,
    ...(rawTarget ? { target: rawTarget } : {}),
    scope,
    ...(scope === "bot" && input.botSlug ? { botSlug: input.botSlug } : {}),
    ...(input.requestId ? { requestId: input.requestId } : {}),
    createdAt: (input.now ?? (() => new Date().toISOString()))(),
  };
}

export type RuleActionMenuProps = {
  /** Approval metadata used to build the structured rule payload. */
  requestKind?: string | null;
  title?: string | null;
  prompt?: string | null;
  target?: string | null;
  requestId?: string;
  botSlug?: string;
  /** Default scope for saved rules ("bot" when botSlug is set, otherwise "global"). */
  defaultScope?: RuleScope;
  /** Emits the structured rule payload for gateway persistence. */
  onSaveRule: (payload: ApprovalRulePayload) => void | Promise<void>;
  disabled?: boolean;
  /** Optional label for the compact trigger button (defaults to "Rules"). */
  label?: string;
  className?: string;
};

/**
 * Compact "Always" / "Never" action menu placed beside approval buttons so users can save
 * recurring allow/deny rules cleanly as structured gateway payloads.
 */
export function RuleActionMenu({
  requestKind,
  title,
  prompt,
  target,
  requestId,
  botSlug,
  defaultScope,
  onSaveRule,
  disabled = false,
  label = "Rules",
  className,
}: RuleActionMenuProps) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState<RulePolicy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scope, setScope] = useState<RuleScope>(defaultScope ?? (botSlug ? "bot" : "global"));
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const allowRef = useRef<HTMLButtonElement>(null);
  const denyRef = useRef<HTMLButtonElement>(null);
  const lockRef = useRef(false);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const previewPattern = useMemo(
    () => buildApprovalRulePayload({ policy: "allow", requestKind, title, prompt, target, scope, botSlug, requestId }).pattern,
    [requestKind, title, prompt, target, scope, botSlug, requestId],
  );

  const choose = async (policy: RulePolicy) => {
    if (disabled || lockRef.current) return;
    lockRef.current = true;
    setSaving(policy);
    setError(null);
    const payload = buildApprovalRulePayload({ policy, requestKind, title, prompt, target, scope, botSlug, requestId });
    try {
      await onSaveRule(payload);
      setOpen(false);
    } catch {
      setError("Couldn't save rule. Try again.");
    } finally {
      lockRef.current = false;
      setSaving(null);
    }
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (document.activeElement === allowRef.current) denyRef.current?.focus();
      else allowRef.current?.focus();
    }
  };

  const controlsDisabled = disabled || saving !== null;

  return (
    <div ref={rootRef} className={clsx("rule-action-menu relative inline-flex", className)}>
      <button
        ref={triggerRef}
        type="button"
        disabled={controlsDisabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => {
          setError(null);
          setOpen((current) => !current);
        }}
        className="inline-flex h-8 items-center gap-1 rounded-full border border-line bg-card-inner px-2.5 text-[12.5px] font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-default disabled:opacity-40"
      >
        <SlidersHorizontal size={12} aria-hidden="true" />
        <span>{label}</span>
        <ChevronDown size={12} aria-hidden="true" className={clsx("transition-transform", open && "rotate-180")} />
      </button>

      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label="Save recurring approval rule"
          onKeyDown={onMenuKeyDown}
          className="pop-in absolute right-0 bottom-full z-40 mb-1.5 w-[240px] max-w-[calc(100vw-32px)] rounded-xl border border-line bg-elevated p-1.5 shadow-[var(--shadow-pop)]"
        >
          <div className="px-2 py-1 text-[11px] leading-4 text-muted">
            <span className="block truncate font-mono text-fg/80" title={previewPattern}>{previewPattern}</span>
          </div>

          {botSlug && (
            <div className="mb-1 flex items-center gap-1 px-1.5 pt-0.5" role="group" aria-label="Rule scope">
              <button
                type="button"
                aria-pressed={scope === "bot"}
                disabled={controlsDisabled}
                onClick={() => setScope("bot")}
                className={clsx(
                  "flex-1 rounded-lg px-2 py-1 text-[11.5px] font-medium transition-colors",
                  scope === "bot" ? "bg-active text-fg" : "text-muted hover:bg-hover",
                )}
              >
                This Bot
              </button>
              <button
                type="button"
                aria-pressed={scope === "global"}
                disabled={controlsDisabled}
                onClick={() => setScope("global")}
                className={clsx(
                  "flex-1 rounded-lg px-2 py-1 text-[11.5px] font-medium transition-colors",
                  scope === "global" ? "bg-active text-fg" : "text-muted hover:bg-hover",
                )}
              >
                All Bots
              </button>
            </div>
          )}

          <div className="my-1 h-px bg-line" />

          <button
            ref={allowRef}
            type="button"
            role="menuitem"
            data-rule-policy="allow"
            disabled={controlsDisabled}
            onClick={() => void choose("allow")}
            className="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] text-fg transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-40"
          >
            <ShieldCheck size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-success" />
            <span className="min-w-0 flex-1">
              <span className="block font-medium">{saving === "allow" ? "Saving…" : "Always"}</span>
              <span className="block text-[11.5px] text-muted">Allow matching actions automatically</span>
            </span>
          </button>

          <button
            ref={denyRef}
            type="button"
            role="menuitem"
            data-rule-policy="deny"
            disabled={controlsDisabled}
            onClick={() => void choose("deny")}
            className="mt-0.5 flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] text-danger-text transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-40"
          >
            <span aria-hidden="true" className="mt-0.5 shrink-0">{saving === "deny" ? <Ban size={14} /> : <ShieldBan size={14} />}</span>
            <span className="min-w-0 flex-1">
              <span className="block font-medium">{saving === "deny" ? "Saving…" : "Never"}</span>
              <span className="block text-[11.5px] text-muted">Deny matching actions automatically</span>
            </span>
          </button>

          {error && (
            <p role="alert" className="mt-1 px-2 py-1 text-[11.5px] text-danger-text">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
