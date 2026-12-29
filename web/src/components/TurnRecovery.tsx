import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { AlertTriangle, Check, FileCheck2, FileWarning, RotateCcw } from "lucide-react";
import { formatSize } from "../lib/fileCards";
import {
  detectEmptyTurnFromTranscript,
  isEmptyCompletedTurn,
  type EmptyTurnAssistantOutput,
  type EmptyTurnCheckInput,
  type EmptyTurnInfo,
} from "../lib/turnRecovery";
import { Pill, Spinner } from "./ui";
import { useT } from "../i18n";

export {
  detectEmptyTurnFromTranscript,
  isEmptyCompletedTurn,
  type EmptyTurnAssistantOutput,
  type EmptyTurnCheckInput,
  type EmptyTurnInfo,
};

export type EmptyTurnRetryPayload = {
  runId: string;
  idempotencyKey: string;
};

export type EmptyTurnCardProps = {
  /** Completed run ID; ensures retry requests are idempotent per run. */
  runId: string;
  /** Optional turn data: when provided and the turn is not empty, renders null. */
  turn?: EmptyTurnCheckInput;
  /** Custom primary explanation (defaults to "The response came back empty."). */
  message?: string;
  /** Secondary helper copy. */
  detail?: string;
  /** Idempotent retry callback. */
  onRetry: (payload: EmptyTurnRetryPayload) => void | Promise<void>;
  disabled?: boolean;
  className?: string;
};

type RetryState = "idle" | "retrying" | "retried" | "error";

/**
 * Recovery card shown when a turn completes with empty or dropped assistant output.
 * Clicking "Try again" triggers an idempotent retry locked to `runId`.
 */
export function EmptyTurnCard({
  runId,
  turn,
  message,
  detail,
  onRetry,
  disabled = false,
  className,
}: EmptyTurnCardProps) {
  const t = useT();
  const [state, setState] = useState<RetryState>("idle");
  const inFlightRef = useRef(false);
  const completedRunRef = useRef<string | null>(null);
  const heading = message ?? t("chat.emptyTurn.defaultMessage");
  const description = detail ?? t("chat.emptyTurn.defaultDetail");

  useEffect(() => {
    inFlightRef.current = false;
    completedRunRef.current = null;
    setState("idle");
  }, [runId]);

  if (turn && !isEmptyCompletedTurn(turn)) return null;

  const idempotencyKey = `retry:${runId}`;
  const buttonDisabled = disabled || state === "retrying" || state === "retried";

  const triggerRetry = async () => {
    if (disabled || inFlightRef.current || completedRunRef.current === runId) return;
    inFlightRef.current = true;
    setState("retrying");
    try {
      await onRetry({ runId, idempotencyKey });
      completedRunRef.current = runId;
      setState("retried");
    } catch {
      setState("error");
    } finally {
      inFlightRef.current = false;
    }
  };

  return (
    <div
      role="status"
      data-empty-turn-card=""
      data-run-id={runId}
      data-retry-state={state}
      className={clsx(
        "empty-turn-card fade-up my-1.5 flex w-full max-w-[560px] flex-wrap items-center gap-3 rounded-[18px] border border-line bg-card px-3.5 py-3 text-[13px]",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className="grid size-8 shrink-0 place-items-center rounded-full bg-active text-muted"
      >
        <AlertTriangle size={15} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="font-medium text-fg">{heading}</div>
        <div className="mt-0.5 text-[12.5px] text-muted">
          {state === "retried" ? t("chat.emptyTurn.retriedDetail") : description}
        </div>
        {state === "error" && (
          <div role="alert" className="mt-1 text-[12px] text-danger">
            {t("chat.emptyTurn.retryError")}
          </div>
        )}
      </div>
      <Pill
        variant={state === "retried" ? "soft" : "primary"}
        data-empty-turn-retry=""
        disabled={buttonDisabled}
        onClick={() => void triggerRetry()}
        className="shrink-0"
      >
        {state === "retrying" ? (
          <>
            <Spinner size={13} />
            <span>{t("chat.emptyTurn.retrying")}</span>
          </>
        ) : state === "retried" ? (
          <>
            <Check size={13} aria-hidden="true" />
            <span>{t("chat.emptyTurn.retried")}</span>
          </>
        ) : (
          <>
            <RotateCcw size={13} aria-hidden="true" />
            <span>{t("common.tryAgain")}</span>
          </>
        )}
      </Pill>
    </div>
  );
}

// ---------- "What I did" File Verification Bar ----------

export type VerifiedOutputFile = {
  path: string;
  exists: boolean;
  size: number;
  action?: "created" | "updated";
};

export type OutputVerificationBarProps = {
  files: readonly VerifiedOutputFile[];
  /** Optional click handler to inspect a verified file in the workspace viewer. */
  onOpenFile?: (path: string) => void;
  /** One-click Redo callback receiving all missing claimed file paths. */
  onRedo?: (missingPaths: string[]) => void | Promise<void>;
  /** Heading badge text (defaults to "What I did"). */
  label?: string;
  disabled?: boolean;
  className?: string;
};

function baseName(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/");
  const parts = normalized.split("/").filter(Boolean);
  return parts.at(-1) ?? filePath;
}

/**
 * Compact "What I did" strip listing verified created/updated files and flagging
 * any missing claimed output file with a one-click Redo action.
 */
export function OutputVerificationBar({
  files,
  onOpenFile,
  onRedo,
  label,
  disabled = false,
  className,
}: OutputVerificationBarProps) {
  const t = useT();
  const [redoing, setRedoing] = useState(false);
  const [redoError, setRedoError] = useState<string | null>(null);
  const redoLockRef = useRef(false);
  const heading = label ?? t("chat.verification.title");

  const { verified, missing } = useMemo(() => {
    const ok: VerifiedOutputFile[] = [];
    const miss: VerifiedOutputFile[] = [];
    for (const file of files) {
      if (file.exists) ok.push(file);
      else miss.push(file);
    }
    return { verified: ok, missing: miss };
  }, [files]);

  if (files.length === 0) return null;

  const missingPaths = missing.map((file) => file.path);
  const summaryText = missing.length === 0
    ? t("chat.verification.filesVerified", { count: verified.length })
    : verified.length > 0
      ? t("chat.verification.verifiedAndMissing", { verified: verified.length, missing: missing.length })
      : t("chat.verification.filesMissing", { count: missing.length });

  const triggerRedo = async () => {
    if (!onRedo || missingPaths.length === 0 || disabled || redoLockRef.current) return;
    redoLockRef.current = true;
    setRedoing(true);
    setRedoError(null);
    try {
      await onRedo(missingPaths);
    } catch {
      setRedoError(t("chat.verification.redoError"));
    } finally {
      redoLockRef.current = false;
      setRedoing(false);
    }
  };

  return (
    <section
      aria-label={heading}
      data-output-verification=""
      data-missing-count={String(missing.length)}
      className={clsx(
        "output-verification-bar fade-up my-1.5 w-full max-w-[560px] rounded-[16px] border px-3 py-2 text-[12.5px]",
        missing.length > 0 ? "border-danger/30 bg-danger/5" : "border-line bg-card",
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-fg">
          {missing.length > 0 ? (
            <FileWarning size={14} aria-hidden="true" className="text-danger" />
          ) : (
            <FileCheck2 size={14} aria-hidden="true" className="text-success" />
          )}
          <span>{heading}</span>
        </span>
        <span className={clsx("text-[12px]", missing.length > 0 ? "text-danger" : "text-muted")}>
          {summaryText}
        </span>

        {missing.length > 0 && onRedo && (
          <Pill
            variant="danger"
            data-output-redo=""
            disabled={disabled || redoing}
            onClick={() => void triggerRedo()}
            className="ml-auto h-7 px-3 text-[12px]"
          >
            {redoing ? (
              <>
                <Spinner size={12} />
                <span>{t("chat.verification.redoing")}</span>
              </>
            ) : (
              <>
                <RotateCcw size={12} aria-hidden="true" />
                <span>{t("chat.verification.redo")}</span>
              </>
            )}
          </Pill>
        )}
      </div>

      <ul className="mt-2 flex flex-wrap gap-1.5 p-0" style={{ listStyle: "none" }}>
        {files.map((file) => {
          const name = baseName(file.path);
          const sizeLabel = file.exists ? formatSize(file.size) : null;
          const verb = file.action === "created" ? t("chat.verification.created") : file.action === "updated" ? t("chat.verification.updated") : null;
          const content = (
            <>
              <span aria-hidden="true" className={clsx("shrink-0", file.exists ? "text-success" : "text-danger")}>
                {file.exists ? <Check size={12} strokeWidth={2.4} /> : <AlertTriangle size={12} />}
              </span>
              <span className="max-w-[200px] truncate font-mono text-[11.5px] text-fg">{name}</span>
              {file.exists ? (
                <span className="shrink-0 text-[11px] text-muted tabular-nums">
                  {[verb, sizeLabel].filter(Boolean).join(" · ")}
                </span>
              ) : (
                <span className="shrink-0 text-[11px] font-medium text-danger">{t("chat.verification.missing")}</span>
              )}
            </>
          );

          const chipClass = clsx(
            "inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-left transition-colors",
            file.exists
              ? "border-line bg-card-inner"
              : "border-danger/30 bg-danger/10",
            file.exists && onOpenFile && "hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent",
          );

          return (
            <li key={file.path} data-file-verified={file.exists ? "true" : "false"} data-file-path={file.path}>
              {file.exists && onOpenFile ? (
                <button
                  type="button"
                  title={file.path}
                  onClick={() => onOpenFile(file.path)}
                  className={chipClass}
                >
                  {content}
                </button>
              ) : (
                <span title={file.path} className={chipClass}>
                  {content}
                </span>
              )}
            </li>
          );
        })}
      </ul>

      {redoError && (
        <p role="alert" className="mt-1.5 text-[12px] text-danger">
          {redoError}
        </p>
      )}
    </section>
  );
}
