import { useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { RefreshCw, X } from "lucide-react";
import { useT } from "../i18n";
import { t3 } from "../lib/t3";
import { api, type SetupStatus } from "../lib/api";
import { shouldCheckT3Health, t3Problem, T3_HEALTH_GRACE_MS, T3_HEALTH_POLL_MS } from "../lib/t3Health";
import { completeT3Setup, useApp } from "../store";
import { Spinner } from "./ui";

/** How often the banner reads the one-click setup's progress while it runs. */
const TASK_POLL_MS = 1_500;

/**
 * One line at the top of the app when T3 Code stops answering after setup: says why (stopped, missing, or no
 * longer accepting Threebot's token) and fixes it in one click with the same setup the first run uses. Shown
 * only after the T3 connection has been down a few seconds; until the gateway confirms a T3 problem it only
 * says it's reconnecting, with a Retry that reconnects now. A phone that's simply offline keeps the existing
 * offline state instead. In the page flow, so it never covers the chat; leaves on its own once T3 Code is back.
 */
export function T3HealthBanner({ suppressed = false, graceMs = T3_HEALTH_GRACE_MS, pollMs = T3_HEALTH_POLL_MS, taskPollMs = TASK_POLL_MS }: {
  suppressed?: boolean; graceMs?: number; pollMs?: number; taskPollMs?: number;
}) {
  const t = useT();
  const [dismissed, setDismissed] = useState<string | null>(null);
  const needsT3Setup = useApp((s) => s.needsT3Setup);
  const connection = useApp((s) => s.connection);
  useEffect(() => {
    if (connection === "open") setDismissed(null);
  }, [connection]);
  const [browserOnline, setBrowserOnline] = useState(() => navigator.onLine !== false);
  useEffect(() => {
    const sync = () => setBrowserOnline(navigator.onLine !== false);
    window.addEventListener("online", sync);
    window.addEventListener("offline", sync);
    return () => {
      window.removeEventListener("online", sync);
      window.removeEventListener("offline", sync);
    };
  }, []);
  const watching = shouldCheckT3Health({ needsT3Setup, connection, browserOnline });
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [fixing, setFixing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  const recovered = useCallback(() => {
    setStatus(null);
    setError(null);
    completeT3Setup();
  }, []);

  useEffect(() => {
    if (!watching) {
      setStatus(null);
      setError(null);
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      try {
        const next = await api.setupStatus();
        if (!active) return;
        if (next.t3Health === "ready") { recovered(); return; }
        setStatus(next);
      } catch {
        // The gateway itself didn't answer: that's the app's offline state, not a T3 problem to explain.
        if (active) setStatus(null);
      }
      if (active) timer = setTimeout(() => void ask(), pollMs);
    };
    timer = setTimeout(() => void ask(), graceMs);
    return () => { active = false; clearTimeout(timer); };
  }, [watching, recovered, graceMs, pollMs]);

  const fix = async () => {
    if (fixing) return;
    setFixing(true);
    setError(null);
    try {
      let next = await api.setupT3();
      while (live.current && next.task.state === "running") {
        await new Promise((resolve) => setTimeout(resolve, taskPollMs));
        next = await api.setupStatus();
      }
      if (!live.current) return;
      if (next.task.state === "error") setError(next.task.error ?? "T3 Code didn't start. Try again, or run `t3 serve` on this machine.");
      else if (next.task.warning) setError(next.task.warning);
      else if (next.t3Health === "ready" || next.task.state === "done") recovered();
      else setStatus(next);
    } catch (cause) {
      if (live.current) setError(cause instanceof Error ? cause.message : "Couldn't reach Threebot. Try again.");
    } finally {
      if (live.current) setFixing(false);
    }
  };

  const recheck = async () => {
    setError(null);
    try {
      const next = await api.setupStatus();
      if (next.t3Health === "ready") recovered(); else setStatus(next);
    } catch { /* Still unreachable: keep what's shown. */ }
  };

  // Brief socket blips stay quiet: the header's Offline status covers them. Only a drop that outlasts the grace
  // period gets a line here, and only a problem the gateway confirms gets a fix.
  const [lapsed, setLapsed] = useState(false);
  useEffect(() => {
    if (!watching) { setLapsed(false); return; }
    const timer = setTimeout(() => setLapsed(true), graceMs);
    return () => clearTimeout(timer);
  }, [watching, graceMs]);

  const problem = watching ? t3Problem(status) : null;
  const reason = problem?.health ?? (watching && lapsed ? "reconnecting" : null);
  if (suppressed || needsT3Setup || !reason || dismissed === reason) return null;
  const message = fixing ? status?.task.message ?? "Fixing T3 Code…" : null;
  const iconButton = "grid size-8 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg disabled:opacity-50";
  const detail = problem
    ? message ?? (problem.action ? problem.detail : "Open Threebot on the machine running it to fix this, or run `threebot up` there.")
    : t("nav.liveUpdatesPaused");
  return (
    <div
      role="status"
      data-tone={problem ? "attention" : "info"}
      data-t3-health={problem?.health}
      className="t3-health-banner notice-strip flex w-full shrink-0 flex-wrap items-center gap-x-2 border-b border-line bg-sidebar px-3 py-1 text-[12.5px] leading-4 text-fg sm:justify-center"
    >
      <span className="notice-dot size-1.5 shrink-0 rounded-full" aria-hidden="true" />
      {/* Wraps instead of truncating: on a phone the detail can be the only place that says what to do on the host. */}
      <p className={clsx("min-w-0 flex-1 py-2 wrap-anywhere sm:flex-initial", problem?.action && "max-sm:basis-[calc(100%-14px)]")}>
        <span className="font-medium">{problem ? `${problem.title}.` : t("common.reconnecting")}</span>{" "}
        <span>{detail}</span>
      </p>
      <div className="ml-auto flex shrink-0 items-center gap-1 sm:ml-0">
        {problem ? <>
          {problem.action && (
            <button type="button" onClick={() => void fix()} disabled={fixing}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-pill px-3 text-[12px] font-medium whitespace-nowrap text-pill-fg transition-opacity hover:opacity-90 disabled:opacity-60">
              {fixing && <Spinner size={12} />}
              {problem.action}
            </button>
          )}
          <button type="button" onClick={() => void recheck()} disabled={fixing} aria-label="Check again" title="Check again" className={iconButton}>
            <RefreshCw size={14} aria-hidden="true" />
          </button>
        </> : (
          <button type="button" onClick={() => t3.checkAlive()} className="h-8 shrink-0 rounded-full px-2.5 text-[12px] font-medium underline underline-offset-2 hover:bg-hover">{t("common.retry")}</button>
        )}
        <button type="button" aria-label={t("common.dismiss")} title={t("common.dismiss")} disabled={fixing} className={iconButton} onClick={() => setDismissed(reason)}>
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      {error && <p role="alert" className="w-full pb-1.5 text-[12px] font-medium sm:text-center">{error}</p>}
    </div>
  );
}
