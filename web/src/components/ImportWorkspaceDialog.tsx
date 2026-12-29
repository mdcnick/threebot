// "Import from your existing agents": MCP servers your other agents use, their sessions (adopted as Bots
// with history intact), and OpenClaw / Hermes workspaces (Hermes: `~/.hermes` and each of its profiles).
// Everything is previewed first and imported only when picked. Tabs whose T3 feature is missing are left out.
//
// A workspace preview can run into the import limit, and then the limit is charged to whichever Bot was read
// first. So the preview says so, and the import re-reads only the Bots that were picked: what one of them
// spends is never taken from another. Nothing is created for a Bot with nothing to bring.
//
// The dialog has one scroll: the tab strip and the footer (the action of each tab) never move, and only the
// body scrolls, on a phone and on the desktop alike.
import { Fragment, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import clsx from "clsx";
import { AlertTriangle, ArrowUpRight, Bot, Brain, Check, CheckCircle2, ChevronDown, ExternalLink, Eye, FileText, Folder, Info, Search, Sparkles, X } from "lucide-react";
import { Modal, Pill, Spinner } from "./ui";
import { useT, type MessageKey, type TranslateFn } from "../i18n";
import {
  t3Extensions, useT3Features,
  type AgentMcpImportPlan, type AgentSession, type ImportBotSelection, type ImportCategorySelection, type ImportedBotDraft,
  type ImportedBotResult, type ImportSkip, type NotImportedBotResult, type WorkspaceImportResult, type WorkspacePreview, type WorkspaceSource,
} from "../lib/t3Extensions";

export type ImportWorkspaceTab = "mcp" | "sessions" | "openclaw" | "hermes";
export type ImportSettingsPane = "apps" | "vault";
const HERMES_MIGRATION_GUIDE_URL = "https://threebot.dev/docs/migrate-from-hermes/";
const AGENTS: Record<string, string> = { claude: "Claude", codex: "Codex", cursor: "Cursor", grok: "Grok Build", opencode: "OpenCode" };
const agentName = (agent: string) => AGENTS[agent] ?? agent;
const PLACEHOLDERS: Record<WorkspaceSource, string> = { openclaw: "~/.openclaw/workspace", hermes: "~/.hermes" };
const SKIP_REASON_KEYS: Record<ImportSkip["reason"], MessageKey> = {
  link: "apps.importSkipLink", outside: "apps.importSkipOutside", "too-large": "apps.importSkipTooLarge",
  unsupported: "apps.importSkipUnsupported", limit: "apps.importSkipLimit", unreadable: "apps.importSkipUnreadable", secret: "apps.importSkipSecret",
};
const skipKey = (skip: ImportSkip) => `${skip.path}\u0000${skip.reason}`;

function useLoad<T>(load: () => Promise<T>, deps: unknown[], fallbackError: string) {
  const [state, setState] = useState<{ value: T | null; error: string | null; loading: boolean }>({ value: null, error: null, loading: true });
  useEffect(() => {
    let live = true;
    setState({ value: null, error: null, loading: true });
    load().then((value) => { if (live) setState({ value, error: null, loading: false }); },
      (error: unknown) => { if (live) setState({ value: null, error: error instanceof Error ? error.message : fallbackError, loading: false }); });
    return () => { live = false; };
  }, deps);
  return state;
}

/** The dialog's one scrolling region, with the tab's action kept out of it in a footer that never scrolls. */
function TabFrame({ children, footer }: { children: ReactNode; footer?: ReactNode }) {
  return (
    <>
      <div className="import-workspace-body min-h-0 flex-1 overflow-y-auto px-5 py-3.5">
        <div className="space-y-2.5">{children}</div>
      </div>
      {footer && <div className="import-workspace-footer flex shrink-0 flex-wrap items-center justify-end gap-3 px-5 py-3">{footer}</div>}
    </>
  );
}

/**
 * A real checkbox, restyled: the native input keeps its semantics, its label and the keyboard, and the box
 * beside it is decoration. Never a switch: this is a list of things being picked, not a setting being flipped.
 */
function CheckboxControl({ id, checked, disabled, label, className, onChange }: {
  id?: string; checked: boolean; disabled?: boolean; label?: string; className?: string; onChange: (checked: boolean) => void;
}) {
  return (
    <span className={clsx("relative grid size-5 shrink-0 place-items-center", className)}>
      <input id={id} type="checkbox" checked={checked} disabled={disabled} aria-label={label}
        className="peer absolute -inset-3 z-10 m-0 size-11 cursor-pointer opacity-0 disabled:cursor-default"
        onChange={(event) => onChange(event.target.checked)} />
      <span aria-hidden="true" className={clsx(
        "pointer-events-none grid size-5 place-items-center rounded-[7px] border border-[var(--border-strong)] text-transparent transition-[background-color,border-color,color]",
        "peer-checked:border-pill peer-checked:bg-pill peer-checked:text-pill-fg",
        "peer-disabled:opacity-40",
        "peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent",
      )}>
        <Check size={13} strokeWidth={3} />
      </span>
    </span>
  );
}

/** A pickable row. Only text goes in the label: a control inside it would be opened by the same click. */
function PickRow({ checked, onChange, children, extra }: { checked: boolean; onChange: (checked: boolean) => void; children: ReactNode; extra?: ReactNode }) {
  return (
    <div className="min-w-0 overflow-hidden rounded-2xl border border-line bg-elevated">
      <label className="flex min-h-11 min-w-0 cursor-pointer items-start gap-3 px-3.5 py-2.5 transition-colors hover:bg-hover">
        <CheckboxControl className="mt-0.5" checked={checked} onChange={onChange} />
        <span className="min-w-0 flex-1">{children}</span>
      </label>
      {extra}
    </div>
  );
}
const toggle = (list: string[], key: string, on: boolean) => on ? [...new Set([...list, key])] : list.filter((item) => item !== key);
/** An inline failure: the icon and the edge carry the alarm, the text stays readable in every theme. */
function InlineAlert({ tone = "attention", children }: { tone?: "attention" | "danger"; children: ReactNode }) {
  return (
    <div role="alert" className={clsx("flex min-w-0 flex-wrap items-start gap-2 rounded-xl border px-3 py-2 text-[12.5px] text-fg", tone === "danger" ? "border-danger/40" : "border-attention/40")}>
      <AlertTriangle size={14} className={clsx("mt-0.5 shrink-0", tone === "danger" ? "text-danger" : "text-attention")} aria-hidden="true" />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</span>
    </div>
  );
}

function McpTab({ onDone }: { onDone: (message: string) => void }) {
  const t = useT();
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const { value, error, loading } = useLoad(() => t3Extensions.agentMcpServers(), [], t("apps.importLoadErrorGeneric"));
  const [picked, setPicked] = useState<string[]>([]);
  const [values, setValues] = useState<Record<string, Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  if (loading) return <TabFrame><p className="flex items-center gap-2 text-[13px] text-muted"><Spinner />{t("apps.importLoadingMcp")}</p></TabFrame>;
  if (error) return <TabFrame><InlineAlert>{error}</InlineAlert></TabFrame>;
  const servers: AgentMcpImportPlan[] = value?.servers ?? [];
  if (!servers.length) return <TabFrame><p className="text-[13px] text-muted">{t("apps.importEmptyMcp")}</p></TabFrame>;
  const ready = picked.length > 0 && picked.every((key) => servers.find((plan) => plan.key === key)?.valuesToEnter.every((name) => values[key]?.[name]?.trim()));
  const run = async () => {
    setBusy(true); setFailure(null);
    try {
      const result = await t3Extensions.importAgentMcpServers(picked.map((key) => ({ key, values: values[key] ?? {} })));
      if (!mounted.current) return;
      if (result.supported === false || !Array.isArray(result.saved)) {
        setFailure(t("apps.importMcpUnsupported"));
        return;
      }
      onDone(t("apps.importMcpDone", { names: result.saved.join(", ") }));
    } catch (problem) { if (mounted.current) setFailure(problem instanceof Error ? problem.message : t("apps.importErrorGeneric")); }
    finally { if (mounted.current) setBusy(false); }
  };
  return (
    <TabFrame footer={<Pill className="min-h-11 shrink-0" disabled={!ready || busy} onClick={() => void run()}>{busy && <Spinner />}{busy ? t("apps.importImporting") : t("apps.importServersAction")}</Pill>}>
      {servers.map((plan) => (
        <PickRow key={plan.key} checked={picked.includes(plan.key)} onChange={(on) => setPicked(toggle(picked, plan.key, on))}
          extra={picked.includes(plan.key) && plan.valuesToEnter.length > 0 ? (
            <div className="space-y-1.5 px-3.5 pb-3">
              {plan.valuesToEnter.map((name) => (
                <input key={name} type="password" autoComplete="off" aria-label={t("apps.importSecretForServer", { field: name, server: plan.name })} placeholder={name} value={values[plan.key]?.[name] ?? ""}
                  onChange={(event) => setValues({ ...values, [plan.key]: { ...values[plan.key], [name]: event.target.value } })}
                  className="min-h-11 w-full rounded-xl border border-line bg-active px-3 text-[13px] text-fg outline-none placeholder:text-faint" />
              ))}
            </div>
          ) : undefined}>
          <span className="block text-[13.5px] font-medium">{plan.name}<span className="ms-2 text-[12px] font-normal text-muted">{t("apps.importFromAgent", { agent: agentName(plan.agent) })}</span></span>
          <span className="block truncate font-mono text-[11.5px] text-muted">{plan.transport === "stdio" ? [plan.command, ...(plan.args ?? [])].join(" ") : plan.url}</span>
          {plan.warnings.map((warning) => <span key={warning} className="mt-1 flex items-start gap-1 text-[12px] text-muted"><AlertTriangle size={12} className="mt-0.5 shrink-0 text-attention" aria-hidden="true" />{warning}</span>)}
        </PickRow>
      ))}
      {failure && <InlineAlert>{failure}</InlineAlert>}
    </TabFrame>
  );
}

function SessionsTab({ onDone }: { onDone: (message: string, importedBots: boolean) => void }) {
  const t = useT();
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const { value, error, loading } = useLoad(() => t3Extensions.agentSessions(), [], t("apps.importLoadErrorGeneric"));
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  if (loading) return <TabFrame><p className="flex items-center gap-2 text-[13px] text-muted"><Spinner />{t("apps.importLoadingSessions")}</p></TabFrame>;
  if (error) return <TabFrame><InlineAlert>{error}</InlineAlert></TabFrame>;
  const sessions: AgentSession[] = value?.sessions ?? [];
  if (!sessions.length) return <TabFrame><p className="text-[13px] text-muted">{t("apps.importEmptySessions")}</p></TabFrame>;
  const run = async () => {
    setBusy(true); setFailure(null);
    try {
      const result = await t3Extensions.importAgentSessions(picked);
      if (!mounted.current) return;
      if (result.supported === false || !Array.isArray(result.bots)) {
        setFailure(t("apps.importSessionsUnsupported"));
        return;
      }
      onDone(t("apps.importSessionsDone", { count: result.bots.length }), result.bots.length > 0);
    }
    catch (problem) { if (mounted.current) setFailure(problem instanceof Error ? problem.message : t("apps.importErrorGeneric")); }
    finally { if (mounted.current) setBusy(false); }
  };
  return (
    <TabFrame footer={<Pill className="min-h-11 shrink-0" disabled={!picked.length || busy} onClick={() => void run()}>{busy && <Spinner />}{busy ? t("apps.importImporting") : t("apps.importAdoptSessionsAction")}</Pill>}>
      {sessions.map((session) => (
        <PickRow key={session.id} checked={picked.includes(session.id)} onChange={(on) => setPicked(toggle(picked, session.id, on))}>
          <span className="block truncate text-[13.5px] font-medium">{session.title}</span>
          <span className="block truncate text-[12px] text-muted">{agentName(session.agent)} · {t("apps.importSessionMessages", { count: session.messageCount })}{session.workspaceRoot ? ` · ${session.workspaceRoot}` : ""}</span>
        </PickRow>
      ))}
      {failure && <InlineAlert>{failure}</InlineAlert>}
    </TabFrame>
  );
}

/** The skipped files of one Bot or of the preview, with why each one was left out. */
function SkipList({ skipped, truncated }: { skipped: ImportSkip[]; truncated?: boolean }) {
  const t = useT();
  return (
    <div className="mt-1 min-w-0 space-y-0.5 text-[12px] text-muted">
      <ul className="min-w-0">
        {skipped.map((skip) => (
          <li key={skipKey(skip)} className="min-w-0 [overflow-wrap:anywhere]">
            <span className="font-mono text-[11.5px]">{skip.path}</span> · {t(SKIP_REASON_KEYS[skip.reason])}
          </li>
        ))}
      </ul>
      {truncated && <p>{skipped.length > 0 ? t("apps.importSkippedTruncated", { count: skipped.length }) : t("apps.importSkippedTruncatedNone")}</p>}
    </div>
  );
}

const skipSummary = (t: TranslateFn, count: number, truncated?: boolean) =>
  truncated && count === 0
    ? t("apps.importSkippedTruncatedNone")
    : t(truncated ? "apps.importPreviewSkippedMore" : "apps.importPreviewSkipped", { count });

/** What a Bot in the preview would bring, in one line. */
function draftSummary(t: TranslateFn, bot: ImportedBotDraft) {
  return [
    bot.instructions ? t("apps.importInstructions") : t("apps.importNoInstructions"),
    t("apps.importMemoryCount", { count: bot.memory.length }),
    t("apps.importSkillCount", { count: bot.skills.length }),
    ...((bot.skillFiles ?? 0) > 0 ? [t("apps.importSkillFileCount", { count: bot.skillFiles ?? 0 })] : []),
  ].join(" · ");
}

/** What one imported Bot got, and how much of it was left out, with the reasons kept apart. */
function resultSummary(t: TranslateFn, bot: ImportedBotResult) {
  const others = Math.max(0, bot.skipped.length - bot.skippedMemory - bot.skippedSkills - (bot.skippedSkillFiles ?? 0));
  return [
    bot.instructions ? t("apps.importInstructionsImported") : t("apps.importNoInstructions"),
    t("apps.importMemoryImported", { count: bot.memory }),
    t("apps.importSkillsImported", { count: bot.skills }),
    ...((bot.skillFiles ?? 0) > 0 ? [t("apps.importSkillFilesImported", { count: bot.skillFiles ?? 0 })] : []),
    ...(bot.skippedSkills ? [t("apps.importSkillsSkipped", { count: bot.skippedSkills })] : []),
    ...((bot.skippedSkillFiles ?? 0) > 0 ? [t("apps.importSkillFilesSkipped", { count: bot.skippedSkillFiles ?? 0 })] : []),
    ...(bot.skippedMemory ? [t("apps.importMemorySkipped", { count: bot.skippedMemory })] : []),
    ...(others ? [t("apps.importFilesSkipped", { count: others })] : []),
    // What the user left out is a choice, not a skip: it never turns this into a warning.
    ...((bot.excludedSkills ?? 0) + (bot.excludedMemory ?? 0) > 0 ? [t("apps.importNotSelectedSummary", { count: (bot.excludedSkills ?? 0) + (bot.excludedMemory ?? 0) })] : []),
  ].join(" · ");
}

const NOT_IMPORTED_REASONS: Record<NotImportedBotResult["reason"], MessageKey> = {
  limit: "apps.importNotImportedLimit", link: "apps.importNotImportedLink", empty: "apps.importNotImportedEmpty", "not-found": "apps.importNotImportedEmpty",
  "nothing-selected": "apps.importNotImportedNothingSelected",
};

/** The skips no Bot section above already shows. */
function otherSkips(result: WorkspaceImportResult) {
  const shown = new Set([...result.imported, ...result.notImported].flatMap((bot) => bot.skipped.map(skipKey)));
  return result.skipped.filter((skip) => !shown.has(skipKey(skip)));
}

/** What the import did, Bot by Bot: what came over, what was left out and why, what failed, and what comes next. */
function WorkspaceResult({ source, result, onClose, onOpenBot, onOpenSettings }: {
  source: WorkspaceSource;
  result: WorkspaceImportResult;
  onClose: () => void;
  onOpenBot?: (slug: string) => boolean | void | Promise<boolean | void>;
  onOpenSettings?: (pane: ImportSettingsPane) => void;
}) {
  const t = useT();
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const heading = useRef<HTMLHeadingElement>(null);
  const nextStepsId = useId();
  const [openingSlug, setOpeningSlug] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  // The Import button is gone with the picker; focus follows the result instead of falling to the page.
  useEffect(() => { heading.current?.focus(); }, []);
  const hasSkips = [...result.imported, ...result.notImported].some((bot) => bot.skipped.length) || result.skipped.length > 0;
  const outcome = !result.imported.length && !result.failed.length ? "none" : result.failed.length ? "failed" : hasSkips ? "skipped" : "complete";
  const title = outcome === "none" ? t("apps.importResultNone")
    : outcome === "failed" ? t("apps.importResultErrors")
      : outcome === "skipped" ? t("apps.importResultSkipped")
        : t("apps.importResultComplete");
  // A check is only a celebration when nothing was left out; an empty import earns no check at all.
  const Icon = outcome === "complete" ? CheckCircle2 : outcome === "none" ? Info : AlertTriangle;
  const counts = [
    t("apps.importBotsImported", { count: result.imported.length }),
    ...(result.notImported.length ? [t("apps.importBotsNotCreated", { count: result.notImported.length })] : []),
    ...(result.failed.length ? [t("apps.importBotsFailed", { count: result.failed.length })] : []),
  ];
  const other = otherSkips(result);
  const openBot = async (slug: string) => {
    if (!onOpenBot || openingSlug) return;
    setOpeningSlug(slug);
    setOpenError(null);
    try {
      const opened = await onOpenBot(slug);
      if (opened === false && mounted.current) setOpenError(t("apps.importOpenBotError"));
    } catch {
      if (mounted.current) setOpenError(t("apps.importOpenBotError"));
    } finally {
      if (mounted.current) setOpeningSlug(null);
    }
  };
  return (
    <TabFrame footer={<Pill className="min-h-11 shrink-0" onClick={onClose}>{t("common.close")}</Pill>}>
      <div className="flex min-w-0 items-start gap-2">
        <Icon size={18} className={clsx("mt-0.5 shrink-0", outcome === "complete" ? "text-success" : outcome === "none" ? "text-muted" : "text-attention")} aria-hidden="true" />
        <h3 ref={heading} tabIndex={-1} className="min-w-0 text-[14px] font-semibold outline-none [overflow-wrap:anywhere]">{title}</h3>
      </div>
      {/* A failure is announced by its own alert below; this count isn't announced twice. */}
      <p className="flex flex-wrap items-center gap-x-1 text-[12.5px] text-muted" {...(result.failed.length ? {} : { role: "status" })}>
        {counts.map((count, index) => (
          <Fragment key={count}>
            {index > 0 && <span aria-hidden="true">{" · "}</span>}
            <span className="rounded-full bg-active px-2 py-0.5 text-[11.5px] font-medium text-fg">{count}</span>
          </Fragment>
        ))}
      </p>
      {openError && <InlineAlert>{openError}</InlineAlert>}
      {result.imported.map((bot) => (
        <section key={bot.key} className="min-w-0 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-hover)] p-3.5">
          <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
            <div className="min-w-0 flex-1">
              <h4 className="min-w-0 text-[13.5px] font-medium [overflow-wrap:anywhere]"><bdi>{bot.name}</bdi></h4>
              <p className="mt-0.5 text-[12px] leading-relaxed text-muted [overflow-wrap:anywhere]">{resultSummary(t, bot)}</p>
            </div>
            {onOpenBot && (
              <button
                type="button"
                disabled={openingSlug !== null}
                aria-label={t("apps.importOpenBotAria", { name: bot.name })}
                onClick={() => void openBot(bot.slug)}
                className="inline-flex min-h-11 shrink-0 items-center justify-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-elevated px-3.5 text-[12.5px] font-medium text-fg transition-colors hover:bg-active disabled:opacity-40"
              >
                {openingSlug === bot.slug ? <Spinner /> : null}
                <span>{t("apps.importOpenBot")}</span>
                <ArrowUpRight size={14} aria-hidden="true" />
              </button>
            )}
          </div>
          {bot.skipped.length > 0 ? (
            <details className="mt-1 text-[12px] text-muted">
              <summary className="min-h-11 cursor-pointer content-center">{t("apps.importViewBotSkipped", { count: bot.skipped.length, name: bot.name })}</summary>
              <SkipList skipped={bot.skipped} truncated={bot.skippedTruncated} />
            </details>
          ) : bot.skippedTruncated && (
            <p className="mt-1 text-[12px] text-muted">{t("apps.importSkippedTruncatedNone")}</p>
          )}
        </section>
      ))}
      {result.notImported.map((bot) => (
        <section key={bot.key} className="min-w-0 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-hover)] p-3.5">
          <h4 className="min-w-0 text-[13.5px] font-medium [overflow-wrap:anywhere]"><bdi>{bot.name}</bdi></h4>
          <p className="mt-0.5 text-[12px] font-medium text-fg">{t("apps.importNotCreated")}</p>
          <p className="text-[12px] leading-relaxed text-muted">{t(NOT_IMPORTED_REASONS[bot.reason])}</p>
          {bot.skipped.length > 0 ? (
            <details className="mt-1 text-[12px] text-muted">
              <summary className="min-h-11 cursor-pointer content-center">{t("apps.importViewBotSkipped", { count: bot.skipped.length, name: bot.name })}</summary>
              <SkipList skipped={bot.skipped} truncated={bot.skippedTruncated} />
            </details>
          ) : bot.skippedTruncated && (
            <p className="mt-1 text-[12px] text-muted">{t("apps.importSkippedTruncatedNone")}</p>
          )}
        </section>
      ))}
      {result.failed.map((bot) => (
        <section key={bot.key} role="alert" className="min-w-0 rounded-2xl border border-danger/40 bg-[var(--bg-hover)] p-3.5">
          <div className="flex min-w-0 items-start gap-2">
            <AlertTriangle size={14} className="mt-0.5 shrink-0 text-danger" aria-hidden="true" />
            <h4 className="min-w-0 text-[13.5px] font-medium [overflow-wrap:anywhere]"><bdi>{bot.name}</bdi></h4>
          </div>
          <p className="mt-0.5 text-[12px] text-fg [overflow-wrap:anywhere]">{bot.error}</p>
          {bot.slug && <p className="text-[12px] text-muted">{t("apps.importFailedKept", { slug: bot.slug })}</p>}
        </section>
      ))}
      {other.length > 0 && (
        <details className="rounded-2xl border border-line px-3 py-2 text-[12px] text-muted">
          <summary className="min-h-11 cursor-pointer content-center">{t("apps.importOtherSkipped", { count: other.length })}</summary>
          <SkipList skipped={other} truncated={result.skippedTruncated} />
        </details>
      )}
      {result.imported.length > 0 && (
        <section aria-labelledby={nextStepsId} className="min-w-0 rounded-2xl border border-line bg-elevated p-3.5">
          <h4 id={nextStepsId} className="text-[13px] font-semibold text-fg">{t("apps.importNextStepsTitle")}</h4>
          <ul className="mt-2 divide-y divide-line text-[12.5px] text-muted">
            <li className="py-2.5 first:pt-0 last:pb-0">
              <span className="block leading-relaxed [overflow-wrap:anywhere]">{t("apps.importNextModelRoutines")}</span>
            </li>
            <li className="flex min-w-0 flex-col gap-1.5 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
              <span className="min-w-0 flex-1 leading-relaxed [overflow-wrap:anywhere]">{t("apps.importNextApps")}</span>
              {onOpenSettings && (
                <button
                  type="button"
                  onClick={() => onOpenSettings("apps")}
                  className="inline-flex min-h-11 shrink-0 items-center self-start rounded-full px-3 text-[12px] font-medium text-fg transition-colors hover:bg-active sm:self-center"
                >
                  {t("apps.importNextOpenApps")}
                </button>
              )}
            </li>
            <li className="flex min-w-0 flex-col gap-1.5 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
              <span className="min-w-0 flex-1 leading-relaxed [overflow-wrap:anywhere]">{t("apps.importNextVault")}</span>
              {onOpenSettings && (
                <button
                  type="button"
                  onClick={() => onOpenSettings("vault")}
                  className="inline-flex min-h-11 shrink-0 items-center self-start rounded-full px-3 text-[12px] font-medium text-fg transition-colors hover:bg-active sm:self-center"
                >
                  {t("apps.importNextOpenVault")}
                </button>
              )}
            </li>
            {source === "hermes" && (
              <li className="flex min-w-0 flex-col gap-1.5 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                <span className="min-w-0 flex-1 leading-relaxed [overflow-wrap:anywhere]">{t("apps.importNextGuide")}</span>
                <a
                  href={HERMES_MIGRATION_GUIDE_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-h-11 shrink-0 items-center gap-1 self-start rounded-full px-3 text-[12px] font-medium text-fg transition-colors hover:bg-active sm:self-center"
                >
                  <span>{t("apps.importNextGuideLink")}</span>
                  <ExternalLink size={12} aria-hidden="true" />
                </a>
              </li>
            )}
          </ul>
        </section>
      )}
    </TabFrame>
  );
}

/** A category's choice: everything but a few keys, or only the listed ones (an empty list keeps nothing). */
type PickState = ImportCategorySelection;
type BotContent = { skills: PickState; memory: PickState };
const ALL_CONTENT: BotContent = { skills: { mode: "all", exclude: [] }, memory: { mode: "all", exclude: [] } };
/** A row's keys: a grouped row (identical copies Hermes keeps twice) is checked and unchecked as one. */
const rowKeys = (row: { key: string; keys?: string[] }) => row.keys ?? [row.key];
const rowSelected = (selection: PickState, row: { key: string; keys?: string[] }) => {
  const keys = rowKeys(row);
  return selection.mode === "all" ? keys.every((key) => !selection.exclude.includes(key)) : keys.every((key) => selection.include.includes(key));
};
const toggleRow = (selection: PickState, row: { key: string; keys?: string[] }, on: boolean): PickState => {
  const keys = rowKeys(row);
  return selection.mode === "all"
    ? { mode: "all", exclude: on ? selection.exclude.filter((key) => !keys.includes(key)) : [...new Set([...selection.exclude, ...keys])] }
    : { mode: "only", include: on ? [...new Set([...selection.include, ...keys])] : selection.include.filter((key) => !keys.includes(key)) };
};
const selectedCount = (selection: PickState, rows: Array<{ key: string; keys?: string[] }>) => rows.filter((row) => rowSelected(selection, row)).length;
const isCustom = (content: BotContent) =>
  (content.skills.mode === "all" ? content.skills.exclude.length > 0 : true) || (content.memory.mode === "all" ? content.memory.exclude.length > 0 : true);
const botHasNothingSelected = (bot: ImportedBotDraft, chosen: BotContent) => {
  if (bot.instructions) return false;
  if (selectedCount(chosen.skills, bot.skills) > 0 || selectedCount(chosen.memory, bot.memory) > 0) return false;
  // A Bot emptied by the shared preview limit still brings its full content unless both categories were cleared.
  if (bot.incomplete) {
    return chosen.skills.mode === "only" && chosen.skills.include.length === 0
      && chosen.memory.mode === "only" && chosen.memory.include.length === 0;
  }
  return true;
};
const sizeLabel = (bytes: number) => bytes <= 0 ? "0 B" : bytes < 1024 ? `${Math.max(1, Math.round(bytes))} B` : `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
/** A short preview of long instructions: never cuts a word in half, and marks the cut with an ellipsis. */
function collapsedSnippet(points: string[], max = 400): string {
  if (points.length <= max) return points.join("");
  const head = points.slice(0, max);
  let cut = head.length;
  for (let index = head.length - 1; index >= 300; index -= 1) {
    if (/\s/.test(head[index]!)) { cut = index; break; }
  }
  while (cut > 0 && /\s/.test(head[cut - 1]!)) cut -= 1;
  return `${head.slice(0, cut).join("")}…`;
}
/** After reloading a Bot, expand any grouped Hermes memory row whose partial key was already chosen. */
function syncGroupedRows(selection: PickState, rows: Array<{ key: string; keys?: string[] }>): PickState {
  const list = selection.mode === "all" ? selection.exclude : selection.include;
  if (!list.length) return selection;
  const expanded = new Set(list);
  for (const row of rows) {
    const keys = rowKeys(row);
    if (keys.length > 1 && keys.some((key) => expanded.has(key))) for (const key of keys) expanded.add(key);
  }
  if (expanded.size === list.length) return selection;
  return selection.mode === "all" ? { mode: "all", exclude: [...expanded] } : { mode: "only", include: [...expanded] };
}

/** A section's header: icon, name, how much is picked, and the action that flips the whole section. */
function SectionHeader(props: { icon: ReactNode; id: string; title: string; count: string; action?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <span className="shrink-0 text-muted">{props.icon}</span>
      <h4 id={props.id} className="min-w-0 text-[12px] font-medium text-fg">{props.title}</h4>
      <span className="shrink-0 rounded-full bg-active px-2 py-0.5 text-[11px] font-medium text-muted">{props.count}</span>
      {props.action}
    </div>
  );
}

/**
 * One Bot in the preview: what it would bring, and the content its user chose to keep. The Bot's checkbox and
 * the button that unfolds it are siblings of the name's label: a control inside a label is opened by the same
 * click as the label.
 */
function BotCard(props: {
  bot: ImportedBotDraft; checked: boolean; expanded: boolean; content: BotContent; search: string;
  loading: boolean; loadError: string | null; loaded: boolean; canReload: boolean; memoryOpen: string | null; showInstructions: boolean;
  onToggleBot: (on: boolean) => void; onTogglePanel: () => void; onRetryLoad: () => void;
  onContent: (kind: "skills" | "memory", selection: PickState) => void;
  onSection: (kind: "skills" | "memory", selection: PickState) => void;
  onRestore: () => void;
  onSearch: (value: string) => void; onPreview: (key: string | null) => void; onShowInstructions: (on: boolean) => void;
}) {
  const t = useT();
  const id = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const { bot, checked, expanded, content } = props;
  const custom = isCustom(content);
  const selectedSkills = selectedCount(content.skills, bot.skills);
  const selectedMemory = selectedCount(content.memory, bot.memory);
  const nothingSelected = botHasNothingSelected(bot, content);
  const instructionsOnly = Boolean(bot.instructions) && selectedSkills === 0 && selectedMemory === 0;
  const incomplete = bot.incomplete;
  // Code points, so an emoji outside the BMP never counts as two characters.
  const instructionPoints = bot.instructions ? Array.from(bot.instructions) : [];
  const instructionsShortened = instructionPoints.length > 400;
  const panelId = `${id}-panel`;
  const checkId = `${id}-bot`;
  const needle = props.search.trim().toLowerCase();
  const visibleSkills = needle ? bot.skills.filter((skill) => `${skill.name}\n${skill.description}`.toLowerCase().includes(needle)) : bot.skills;
  const allSkills = bot.skills.length > 0 && selectedSkills === bot.skills.length;
  const allMemory = bot.memory.length > 0 && selectedMemory === bot.memory.length;
  const stateLabel = !checked ? t("apps.importBotNotSelected")
    : incomplete && !props.loaded ? t("apps.importIncompletePreviewChip")
      : instructionsOnly ? t("apps.importInstructionsOnly")
        : custom ? t("apps.importCustomSelection")
          : t("apps.importAllContentSelected");
  const clearSearch = () => { props.onSearch(""); searchRef.current?.focus(); };
  return (
    <section className={clsx("min-w-0 rounded-2xl border transition-colors", checked ? "border-[var(--border-strong)] bg-[var(--bg-hover)]" : "border-line bg-transparent")}>
      <div className="flex min-w-0 flex-col gap-2 p-3.5 sm:flex-row sm:items-start sm:gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <CheckboxControl className="mt-1.5" id={checkId} checked={checked} onChange={props.onToggleBot} />
          <span className="grid size-8 shrink-0 place-items-center rounded-full bg-active text-fg" aria-hidden="true"><Bot size={16} /></span>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <label htmlFor={checkId} className="min-w-0 cursor-pointer text-[13.5px] font-medium [overflow-wrap:anywhere]"><bdi>{bot.name}</bdi></label>
              <span className="max-w-full rounded-full bg-active px-2 py-0.5 text-[11px] font-medium text-muted [overflow-wrap:anywhere]">{stateLabel}</span>
            </div>
            {!expanded && <p className="mt-0.5 text-[12px] text-muted [overflow-wrap:anywhere]">{bot.instructions || bot.memory.length || bot.skills.length ? draftSummary(t, bot) : t("apps.importPreviewNoContent")}</p>}
            {(bot.skipped.length > 0 || bot.skippedTruncated) && <p className="mt-0.5 text-[12px] text-muted [overflow-wrap:anywhere]">{skipSummary(t, bot.skipped.length, bot.skippedTruncated)}</p>}
            {incomplete && (
              <div className="mt-1.5 flex items-start gap-2 rounded-xl border border-attention/40 px-2.5 py-1.5 text-[12px] leading-snug text-fg">
                <AlertTriangle size={13} className="mt-0.5 shrink-0 text-attention" aria-hidden="true" />
                <span className="min-w-0 [overflow-wrap:anywhere]">{t("apps.importIncompletePreview")}</span>
              </div>
            )}
            {incomplete && custom && <p className="mt-1.5 text-[12px] leading-snug text-muted [overflow-wrap:anywhere]">{t("apps.importCustomIncomplete")}</p>}
            {checked && nothingSelected && (
              <div className="mt-1.5 flex items-start gap-2 rounded-xl border border-attention/40 px-2.5 py-1.5 text-[12px] leading-snug text-fg">
                <AlertTriangle size={13} className="mt-0.5 shrink-0 text-attention" aria-hidden="true" />
                <span className="min-w-0 [overflow-wrap:anywhere]">{t("apps.importNothingSelected")}</span>
              </div>
            )}
          </div>
        </div>
        <button type="button" aria-expanded={expanded} aria-controls={panelId} onClick={props.onTogglePanel}
          className="flex min-h-11 min-w-11 w-full shrink-0 items-center justify-between gap-1.5 rounded-xl bg-active/50 px-3 text-[12.5px] font-medium text-fg transition-colors hover:bg-active sm:w-auto sm:justify-start sm:rounded-full sm:bg-transparent">
          {props.canReload ? t("apps.importLoadBotContent") : t("apps.importChooseContent")}
          <ChevronDown size={14} className={clsx("shrink-0 transition-transform", expanded && "rotate-180")} aria-hidden="true" />
        </button>
      </div>
      {props.loading && (
        <p className="flex items-center gap-2 px-3.5 pb-2.5 text-[12px] text-muted"><Spinner />{t("apps.importAnnounceLoading", { name: bot.name })}</p>
      )}
      {props.loadError && (
        <div className="px-3.5 pb-2.5">
          <InlineAlert>
            <span className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 [overflow-wrap:anywhere]">{props.loadError}</span>
              <button type="button" onClick={props.onRetryLoad} className="min-h-11 shrink-0 rounded-full px-3 text-[12px] font-medium underline">{t("common.tryAgain")}</button>
            </span>
          </InlineAlert>
        </div>
      )}
      {expanded && (
        <div id={panelId} className="min-w-0 space-y-3.5 border-t border-line px-3.5 pt-3 pb-3.5">
          {!checked && <p className="text-[12px] text-muted">{t("apps.importCustomizingSelectsBot")}</p>}
          {custom && (
            <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
              <button type="button" onClick={props.onRestore} className="min-h-11 shrink-0 rounded-full px-3 text-[12px] font-medium text-fg transition-colors hover:bg-active">
                {t("apps.importRestoreAllContent")}
              </button>
            </div>
          )}
          {bot.instructions && (
            <section role="group" aria-labelledby={`${id}-instructions`} className="min-w-0 space-y-1.5">
              <div className="flex min-w-0 items-center gap-1.5">
                <FileText size={14} className="shrink-0 text-muted" aria-hidden="true" />
                <h4 id={`${id}-instructions`} className="text-[12px] font-medium text-fg">{t("apps.importInstructions")}</h4>
              </div>
              <div className="min-w-0 rounded-2xl border border-line bg-elevated p-3">
                <p className="whitespace-pre-wrap text-[12px] leading-relaxed text-fg [overflow-wrap:anywhere]">
                  {props.showInstructions ? bot.instructions : collapsedSnippet(instructionPoints)}
                </p>
                {props.showInstructions && bot.instructionsTruncated && (
                  <p className="mt-2 rounded-lg border border-attention/40 px-2 py-1 text-[11.5px] leading-snug text-fg [overflow-wrap:anywhere]">
                    {t("apps.importInstructionsTruncated")}
                  </p>
                )}
                {!props.showInstructions && (instructionsShortened || bot.instructionsTruncated) && (
                  <p className="mt-1.5 text-[11.5px] leading-snug text-muted [overflow-wrap:anywhere]">{t("apps.importInstructionsPreviewHint")}</p>
                )}
                {(bot.instructionsTruncated || instructionsShortened) && (
                  <button type="button" aria-expanded={props.showInstructions} onClick={() => props.onShowInstructions(!props.showInstructions)}
                    className="mt-1 min-h-11 rounded-full px-3 text-[12px] font-medium text-fg transition-colors hover:bg-active">
                    {props.showInstructions ? t("apps.importShowLess") : t("apps.importShowMore")}
                  </button>
                )}
              </div>
            </section>
          )}
          <section role="group" aria-labelledby={`${id}-skills`} className="min-w-0 space-y-2">
            <SectionHeader icon={<Sparkles size={14} aria-hidden="true" />} id={`${id}-skills`} title={t("apps.importSkillsGroup")}
              count={incomplete?.skills ? t("apps.importSkillsSelectedIncomplete", { selected: selectedSkills }) : t("apps.importSkillsSelectedOf", { selected: selectedSkills, total: bot.skills.length })}
              action={bot.skills.length > 0 ? (
                <button type="button" onClick={() => props.onSection("skills", allSkills ? { mode: "only", include: [] } : { mode: "all", exclude: [] })}
                  className="ms-auto min-h-11 shrink-0 rounded-full px-3 text-[12px] font-medium text-fg transition-colors hover:bg-active">
                  {allSkills ? t("apps.importClearAll") : t("apps.importSelectAll")}
                </button>
              ) : undefined} />
            {bot.skills.length >= 10 && (
              <div className="min-w-0 space-y-1.5">
                <div className="flex min-w-0 items-center gap-2">
                  <div className="skills-search flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-xl px-3">
                    <Search size={14} className="shrink-0" aria-hidden="true" />
                    <input ref={searchRef} type="text" role="searchbox" aria-label={t("apps.importSearchSkills")} placeholder={t("apps.importSearchSkills")}
                      value={props.search} onChange={(event) => props.onSearch(event.target.value)}
                      className="min-w-0 flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-faint" />
                  </div>
                  {props.search.length > 0 && (
                    <button type="button" aria-label={t("common.clearSearch")} onClick={clearSearch}
                      className="grid size-11 shrink-0 place-items-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg">
                      <X size={16} aria-hidden="true" />
                    </button>
                  )}
                </div>
                <p className="text-[11.5px] text-muted [overflow-wrap:anywhere]">{t("apps.importSelectionAllResults")}</p>
              </div>
            )}
            {bot.skills.length === 0 ? <p className="text-[12px] text-muted">{t("apps.importPreviewNoContent")}</p>
              : visibleSkills.length === 0 ? <p className="text-[12px] text-muted">{t("apps.importNoSkillMatches")}</p> : (
                <ul className="min-w-0 divide-y divide-line overflow-hidden rounded-2xl border border-line bg-elevated">
                  {visibleSkills.map((skill) => (
                    <li key={skill.key} className="min-w-0">
                      <label className="flex min-h-11 min-w-0 cursor-pointer items-start gap-3 px-3.5 py-2.5 transition-colors hover:bg-hover">
                        <CheckboxControl className="mt-0.5" checked={rowSelected(content.skills, skill)}
                          onChange={(on) => props.onContent("skills", toggleRow(content.skills, skill, on))} />
                        <span className="min-w-0 flex-1">
                          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                            <bdi className="min-w-0 flex-1 text-[13px] font-medium [overflow-wrap:anywhere]">{skill.name}</bdi>
                            {skill.supportFileCount > 0 && (
                              <span className="shrink-0 rounded-full bg-active px-2 py-0.5 text-[11px] font-medium text-muted">
                                {t("apps.importSupportingFiles", { count: skill.supportFileCount })}
                              </span>
                            )}
                          </span>
                          <span className="mt-0.5 block text-[12px] leading-relaxed text-muted [overflow-wrap:anywhere]">{skill.description || t("apps.importNoSkillDescription")}</span>
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              )}
          </section>
          <section role="group" aria-labelledby={`${id}-memory`} className="min-w-0 space-y-2">
            <SectionHeader icon={<Brain size={14} aria-hidden="true" />} id={`${id}-memory`} title={t("apps.importMemoryGroup")}
              count={t("apps.importMemorySelectedOf", { selected: selectedMemory, total: bot.memory.length })}
              action={bot.memory.length > 0 ? (
                <button type="button" onClick={() => props.onSection("memory", allMemory ? { mode: "only", include: [] } : { mode: "all", exclude: [] })}
                  className="ms-auto min-h-11 shrink-0 rounded-full px-3 text-[12px] font-medium text-fg transition-colors hover:bg-active">
                  {allMemory ? t("apps.importClearAll") : t("apps.importSelectAll")}
                </button>
              ) : undefined} />
            {bot.memory.length === 0 ? <p className="text-[12px] text-muted">{t("apps.importPreviewNoContent")}</p> : (
              <ul className="min-w-0 divide-y divide-line overflow-hidden rounded-2xl border border-line bg-elevated">
                {bot.memory.map((memory) => {
                  const open = props.memoryOpen === memory.key;
                  const previewId = `${id}-memory-${memory.key}`;
                  const memoryCheckId = `${id}-check-${memory.key}`;
                  return (
                    <li key={memory.key} className="min-w-0">
                      <div className="flex min-h-11 min-w-0 items-center gap-3 px-3.5 py-2">
                        <CheckboxControl id={memoryCheckId} checked={rowSelected(content.memory, memory)}
                          onChange={(on) => props.onContent("memory", toggleRow(content.memory, memory, on))} />
                        <label htmlFor={memoryCheckId} className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                          <FileText size={14} className="shrink-0 text-muted" aria-hidden="true" />
                          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
                            <span className="min-w-0 text-[13px] [overflow-wrap:anywhere]"><bdi>{memory.name}</bdi></span>
                            <span className="shrink-0 text-[11.5px] text-muted">{sizeLabel(memory.bytes)}</span>
                          </span>
                        </label>
                        <button type="button" aria-expanded={open} aria-controls={previewId} onClick={() => props.onPreview(open ? null : memory.key)}
                          className="flex min-h-11 shrink-0 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium text-fg transition-colors hover:bg-active">
                          <Eye size={14} aria-hidden="true" />
                          {open ? t("apps.importHidePreview") : t("apps.importPreviewContent")}
                          <ChevronDown size={14} className={clsx("shrink-0 transition-transform", open && "rotate-180")} aria-hidden="true" />
                        </button>
                      </div>
                      {open && (
                        <div id={previewId} className="mx-3.5 mb-3 min-w-0 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-hover)] p-3 text-[12px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
                          {memory.preview
                            ? <p className="text-fg">{memory.preview}</p>
                            : <p className="text-muted">{t("apps.importPreviewEmpty")}</p>}
                          {memory.truncated && (
                            <p className="mt-1.5 text-[11.5px] text-muted [overflow-wrap:anywhere]">
                              {t("apps.importPreviewTruncated", { shown: sizeLabel(new TextEncoder().encode(memory.preview).length), total: sizeLabel(memory.bytes) })}
                            </p>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      )}
    </section>
  );
}

function WorkspaceTab({ source, onDone }: { source: WorkspaceSource; onDone: (result: WorkspaceImportResult) => void }) {
  const t = useT();
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const botsHeadingId = useId();
  const botSearchRef = useRef<HTMLInputElement>(null);
  const autoTried = useRef<Set<string>>(new Set());
  const botLoadSeq = useRef<Record<string, number>>({});
  const previewSeq = useRef(0);
  const [root, setRoot] = useState("");
  const [asked, setAsked] = useState("");
  const [look, setLook] = useState(0);
  const { value, error, loading } = useLoad(() => t3Extensions.previewWorkspace(source, asked || undefined), [source, asked, look], t("apps.importLoadErrorGeneric"));
  const [picked, setPicked] = useState<string[]>([]);
  const [botQuery, setBotQuery] = useState("");
  const [content, setContent] = useState<Record<string, BotContent>>({});
  // Bots read alone after the shared preview ran out of budget: they replace the row on screen and nothing else.
  const [extra, setExtra] = useState<Record<string, ImportedBotDraft>>({});
  const [open, setOpen] = useState<string[]>([]);
  const [search, setSearch] = useState<Record<string, string>>({});
  const [memoryOpen, setMemoryOpen] = useState<{ bot: string; key: string } | null>(null);
  const [showInstructions, setShowInstructions] = useState<string[]>([]);
  const [loadingBots, setLoadingBots] = useState<string[]>([]);
  const [loadErrors, setLoadErrors] = useState<Record<string, string>>({});
  const [live, setLive] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const preview: WorkspacePreview | null = value?.preview ?? null;
  const bots = useMemo(() => (preview ? preview.bots.map((bot) => extra[bot.key] ?? bot) : []), [preview, extra]);
  useEffect(() => {
    previewSeq.current += 1;
    if (!preview) return;
    autoTried.current.clear();
    // One Bot is ready to import right away; when several profiles exist, start unchecked so the user chooses.
    setPicked(preview.bots.length === 1 ? [preview.bots[0]!.key] : []);
    setBotQuery("");
    setContent({});
    setExtra({});
    setOpen([]);
    setSearch({});
    setMemoryOpen(null);
    setShowInstructions([]);
    setLoadingBots([]);
    setLoadErrors({});
    setFailure(null);
  }, [preview]);
  const contentFor = (botKey: string) => content[botKey] ?? ALL_CONTENT;
  const customize = (botKey: string, kind: "skills" | "memory", selection: PickState) => {
    setPicked((previous) => (previous.includes(botKey) ? previous : [...previous, botKey]));
    setContent((previous) => {
      const current = previous[botKey] ?? ALL_CONTENT;
      return { ...previous, [botKey]: { ...current, [kind]: selection } };
    });
  };
  const restore = (botKey: string) => setContent((previous) => { const next = { ...previous }; delete next[botKey]; return next; });
  /** A Bot with no instructions and nothing selected would be an empty Bot: Import waits until that changes. */
  const blockedBots = picked.filter((botKey) => {
    const bot = bots.find((entry) => entry.key === botKey);
    return bot ? botHasNothingSelected(bot, contentFor(botKey)) : false;
  });
  const blocked = blockedBots.length > 0;
  const payload = (): ImportBotSelection[] => picked.flatMap((botKey) => {
    const chosen = content[botKey];
    if (!chosen || !isCustom(chosen)) return [];
    const entry: ImportBotSelection = { botKey };
    if (chosen.skills.mode !== "all" || chosen.skills.exclude.length) entry.skills = chosen.skills;
    if (chosen.memory.mode !== "all" || chosen.memory.exclude.length) entry.memory = chosen.memory;
    return [entry];
  });
  /** Re-read one Bot with the whole budget, keeping every choice already made on screen. */
  const loadBot = async (botKey: string) => {
    autoTried.current.add(botKey);
    const seq = previewSeq.current;
    const req = (botLoadSeq.current[botKey] ?? 0) + 1;
    botLoadSeq.current[botKey] = req;
    const isCurrent = () => mounted.current && previewSeq.current === seq && botLoadSeq.current[botKey] === req;
    const name = bots.find((bot) => bot.key === botKey)?.name ?? botKey;
    setLoadingBots((previous) => toggle(previous, botKey, true));
    setLoadErrors((previous) => {
      if (!(botKey in previous)) return previous;
      const next = { ...previous };
      delete next[botKey];
      return next;
    });
    setLive(t("apps.importAnnounceLoading", { name }));
    try {
      const answer = await t3Extensions.previewWorkspace(source, asked || undefined, [botKey]);
      if (!isCurrent()) return;
      const found = answer.preview.bots.find((bot) => bot.key === botKey);
      if (!found) throw new Error(t("apps.importBotGone"));
      setLoadErrors((previous) => {
        if (!(botKey in previous)) return previous;
        const next = { ...previous };
        delete next[botKey];
        return next;
      });
      setExtra((previous) => ({ ...previous, [botKey]: found }));
      setContent((previous) => {
        const current = previous[botKey];
        if (!current) return previous;
        const memory = syncGroupedRows(current.memory, found.memory);
        return memory === current.memory ? previous : { ...previous, [botKey]: { ...current, memory } };
      });
      setLive(t("apps.importAnnounceLoaded", { name: found.name }));
    } catch (problem) {
      if (!isCurrent()) return;
      const message = problem instanceof Error ? problem.message : t("apps.importLoadBotError");
      setLoadErrors((previous) => ({ ...previous, [botKey]: message }));
    } finally {
      if (isCurrent()) setLoadingBots((previous) => toggle(previous, botKey, false));
    }
  };
  const togglePanel = (bot: ImportedBotDraft) => {
    const isOpen = open.includes(bot.key);
    if (!isOpen && bot.incomplete && bots.length > 1 && !extra[bot.key]) {
      setOpen((previous) => [...previous, bot.key]);
      void loadBot(bot.key);
      return;
    }
    setOpen((previous) => isOpen ? previous.filter((key) => key !== bot.key) : [...previous, bot.key]);
  };
  // Narrowing a multi-Bot selection down to a single incomplete Bot automatically re-reads it with the full budget so
  // stale shared-preview warnings clear without an extra tap.
  useEffect(() => {
    if (bots.length <= 1 || picked.length !== 1) return;
    const onlyKey = picked[0]!;
    if (loadingBots.includes(onlyKey)) return;
    const onlyBot = bots.find((entry) => entry.key === onlyKey);
    if (!onlyBot?.incomplete || extra[onlyKey] || autoTried.current.has(onlyKey)) return;
    autoTried.current.add(onlyKey);
    void loadBot(onlyKey);
  }, [picked, bots, extra, loadingBots]);
  const pickedBots = useMemo(() => bots.filter((bot) => picked.includes(bot.key)), [bots, picked]);
  const allBotsPicked = bots.length > 0 && picked.length === bots.length;
  const botNeedle = botQuery.trim().toLowerCase();
  const visibleBots = botNeedle ? bots.filter((bot) => bot.name.toLowerCase().includes(botNeedle)) : bots;
  const showLimitNotice = Boolean(preview && (
    pickedBots.length > 0
      ? pickedBots.some((bot) => bot.incomplete || bot.skipped.some((skip) => skip.reason === "limit"))
      : preview.skipped.some((skip) => skip.reason === "limit")
  ));
  const soloReloaded = picked.length === 1 && Boolean(extra[picked[0]!]) ? extra[picked[0]!] : null;
  const shownSkips = soloReloaded ? soloReloaded.skipped : (preview?.skipped ?? []);
  const shownSkipsTruncated = soloReloaded ? soloReloaded.skippedTruncated : preview?.skippedTruncated;
  const announce = (value: string) => setLive(value);
  const run = async () => {
    setBusy(true); setFailure(null);
    try {
      const imported = await t3Extensions.importWorkspace(source, picked, asked || undefined, payload());
      if (mounted.current) onDone(imported);
    }
    catch (problem) { if (mounted.current) setFailure(problem instanceof Error ? problem.message : t("apps.importErrorGeneric")); }
    finally { if (mounted.current) setBusy(false); }
  };
  return (
    <TabFrame footer={bots.length > 0 ? (
      <>
        <p className="me-auto min-w-0 text-[12px] text-muted [overflow-wrap:anywhere]">
          {t("apps.importBotsSelected", { count: picked.length })}
          {blocked && <span className="ms-1 text-fg">· {t("apps.importFooterBlocked", { count: blockedBots.length })}</span>}
        </p>
        <Pill className="min-h-11 shrink-0" disabled={!picked.length || busy || blocked} onClick={() => void run()}>
          {busy && <Spinner />}
          {busy ? t("apps.importImporting") : t("apps.importButtonBots", { count: picked.length })}
        </Pill>
      </>
    ) : undefined}>
      {source === "hermes" && <p className="text-[12.5px] leading-relaxed text-muted">{t("apps.importHermesHint")}</p>}
      <p className="text-[12px] leading-relaxed text-muted">{t("apps.importScopeNote")}</p>
      <form className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap" onSubmit={(event) => { event.preventDefault(); setFailure(null); setAsked(root.trim()); setLook((count) => count + 1); }}>
        <div className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-xl border border-[var(--border-strong)] bg-elevated px-3">
          <Folder size={14} className="shrink-0 text-muted" aria-hidden="true" />
          <input aria-label={t("apps.importFolderLabel")} value={root} onChange={(event) => setRoot(event.target.value)} placeholder={PLACEHOLDERS[source]}
            className="min-h-11 min-w-0 flex-1 bg-transparent py-1 font-mono text-[13px] text-fg outline-none placeholder:text-faint" />
        </div>
        <Pill variant="soft" type="submit" className="min-h-11 shrink-0">{t("apps.importLook")}</Pill>
      </form>
      {loading ? <Spinner /> : error ? <InlineAlert>{error}</InlineAlert> : preview && (
        <>
          {showLimitNotice && (
            <div className="flex items-start gap-2 rounded-xl border border-attention/40 px-3 py-2 text-[12.5px] leading-relaxed text-fg">
              <AlertTriangle size={14} className="mt-0.5 shrink-0 text-attention" aria-hidden="true" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{t("apps.importLimitNotice")}</span>
            </div>
          )}
          {!bots.length && <p className="text-[13px] text-muted">{t("apps.importNothingInFolder", { root: preview.root })}</p>}
          {bots.length > 1 && (
            <div className="min-w-0 space-y-2">
              <SectionHeader icon={<Bot size={14} aria-hidden="true" />} id={botsHeadingId} title={t("apps.importBotsGroup")}
                count={t("apps.importBotsSelectedOf", { selected: picked.length, total: bots.length })}
                action={(
                  <button type="button"
                    onClick={() => {
                      const next = allBotsPicked ? [] : bots.map((entry) => entry.key);
                      setPicked(next);
                      announce(t("apps.importBotsSelected", { count: next.length }));
                    }}
                    className="ms-auto min-h-11 shrink-0 rounded-full px-3 text-[12px] font-medium text-fg transition-colors hover:bg-active">
                    {allBotsPicked ? t("apps.importClearAll") : t("apps.importSelectAll")}
                  </button>
                )} />
              {bots.length >= 6 && (
                <div className="min-w-0 space-y-1.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <div className="skills-search flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-xl px-3">
                      <Search size={14} className="shrink-0" aria-hidden="true" />
                      <input ref={botSearchRef} type="text" role="searchbox" aria-label={t("apps.importSearchBots")} placeholder={t("apps.importSearchBots")}
                        value={botQuery} onChange={(event) => setBotQuery(event.target.value)}
                        className="min-w-0 flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-faint" />
                    </div>
                    {botQuery.length > 0 && (
                      <button type="button" aria-label={t("common.clearSearch")} onClick={() => { setBotQuery(""); botSearchRef.current?.focus(); }}
                        className="grid size-11 shrink-0 place-items-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg">
                        <X size={16} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                  <p className="text-[11.5px] text-muted [overflow-wrap:anywhere]">{t("apps.importSelectionAllResults")}</p>
                </div>
              )}
            </div>
          )}
          {bots.length > 0 && visibleBots.length === 0 && <p className="text-[12.5px] text-muted">{t("apps.importNoBotMatches")}</p>}
          {visibleBots.map((bot) => (
            <BotCard key={bot.key} bot={bot} checked={picked.includes(bot.key)} expanded={open.includes(bot.key)}
              content={contentFor(bot.key)} search={search[bot.key] ?? ""} loading={loadingBots.includes(bot.key)}
              loadError={loadErrors[bot.key] ?? null} loaded={Boolean(extra[bot.key])} canReload={Boolean(bot.incomplete && bots.length > 1 && !extra[bot.key])}
              memoryOpen={memoryOpen?.bot === bot.key ? memoryOpen.key : null} showInstructions={showInstructions.includes(bot.key)}
              onToggleBot={(on) => setPicked((previous) => toggle(previous, bot.key, on))}
              onTogglePanel={() => togglePanel(bot)}
              onRetryLoad={() => void loadBot(bot.key)}
              onContent={(kind, selection) => customize(bot.key, kind, selection)}
              onSection={(kind, selection) => {
                customize(bot.key, kind, selection);
                const all = selection.mode === "all" && selection.exclude.length === 0;
                announce(t(all ? "apps.importAnnounceAll" : "apps.importAnnounceCustom", { name: bot.name }));
              }}
              onRestore={() => { restore(bot.key); announce(t("apps.importAnnounceRestored", { name: bot.name })); }}
              onSearch={(value) => setSearch((previous) => ({ ...previous, [bot.key]: value }))}
              onPreview={(key) => setMemoryOpen(key ? { bot: bot.key, key } : null)}
              onShowInstructions={(on) => setShowInstructions((previous) => toggle(previous, bot.key, on))} />
          ))}
          {shownSkips.length > 0 && (
            <details className="rounded-xl border border-line px-3 py-2 text-[12px] text-muted">
              <summary className="min-h-11 cursor-pointer content-center">{t("apps.importViewSkipped", { count: shownSkips.length })}</summary>
              <SkipList skipped={shownSkips} truncated={shownSkipsTruncated} />
            </details>
          )}
          {failure && <InlineAlert>{failure}</InlineAlert>}
        </>
      )}
      {/* One live region for the actions that change a whole section: checkboxes stay silent as they're read by their label. */}
      <p role="status" aria-live="polite" className="sr-only">{live}</p>
    </TabFrame>
  );
}

export function ImportWorkspaceDialog({ onClose, initialTab, onOpenBot, onOpenSettings }: {
  onClose: (importedBots?: boolean) => void;
  initialTab?: ImportWorkspaceTab;
  onOpenBot?: (slug: string) => boolean | void | Promise<boolean | void>;
  onOpenSettings?: (pane: ImportSettingsPane) => void;
}) {
  const t = useT();
  const { features } = useT3Features();
  const tabs: Array<{ id: ImportWorkspaceTab; label: string }> = [
    ...(features.agentMcpServers !== "unsupported" ? [{ id: "mcp" as const, label: t("apps.importTabMcp") }] : []),
    ...(features.agentSessions !== "unsupported" ? [{ id: "sessions" as const, label: t("apps.importTabSessions") }] : []),
    { id: "openclaw", label: "OpenClaw" },
    { id: "hermes", label: "Hermes" },
  ];
  const [tab, setTab] = useState<ImportWorkspaceTab>(initialTab ?? tabs[0].id);
  const [done, setDone] = useState<string | null>(null);
  const [imported, setImported] = useState<{ source: WorkspaceSource; result: WorkspaceImportResult } | null>(null);
  // Remembers, for the whole time the dialog is open, whether a Bot or a session came over: switching tabs never clears it.
  const importedAnyBot = useRef(false);
  const handleClose = () => onClose(importedAnyBot.current);
  const current = tabs.some((item) => item.id === tab) ? tab : tabs[0].id;
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    strip.current?.querySelector<HTMLElement>(`[data-tab="${current}"]`)?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }, [current]);
  const chooseTab = (next: ImportWorkspaceTab) => { setTab(next); setDone(null); setImported(null); };
  /** The strip is one tab stop: the arrow keys, Home and End move between the tabs and take the selection with them. */
  const onStripKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const keys = tabs.map((item) => item.id);
    const index = keys.indexOf(current);
    const next = event.key === "ArrowRight" ? (index + 1) % keys.length
      : event.key === "ArrowLeft" ? (index - 1 + keys.length) % keys.length
        : event.key === "Home" ? 0
          : event.key === "End" ? keys.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    const id = keys[next]!;
    chooseTab(id);
    strip.current?.querySelector<HTMLButtonElement>(`[data-tab="${id}"]`)?.focus();
  };
  return (
    <Modal onClose={handleClose} title={t("apps.importDialogTitle")} className="import-workspace-modal w-[600px] max-w-full overflow-hidden">
      <div ref={strip} role="tablist" aria-label={t("apps.importTabsLabel")} onKeyDown={onStripKeyDown}
        className="import-workspace-tabs flex shrink-0 gap-1.5 overflow-x-auto border-b border-line px-4 py-2.5 sm:px-5">
        {tabs.map((item) => (
          <button key={item.id} type="button" role="tab" data-tab={item.id} id={`import-tab-${item.id}`} aria-controls={`import-panel-${item.id}`}
            aria-selected={current === item.id} tabIndex={current === item.id ? 0 : -1} onClick={() => chooseTab(item.id)}
            className={clsx("inline-flex min-h-11 shrink-0 items-center whitespace-nowrap rounded-full px-3 text-[13px] transition-colors sm:px-3.5",
              current === item.id ? "bg-active font-medium text-fg" : "text-muted hover:bg-hover hover:text-fg")}>
            {item.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`import-panel-${current}`} aria-labelledby={`import-tab-${current}`} className="flex min-h-0 flex-1 flex-col">
        {done ? (
          <TabFrame footer={<Pill className="min-h-11 shrink-0" onClick={handleClose}>{t("common.close")}</Pill>}>
            <p className="text-[13.5px] text-fg" role="status">{done}</p>
          </TabFrame>
        ) : current === "mcp" ? <McpTab onDone={setDone} />
          : current === "sessions" ? <SessionsTab onDone={(message, importedBots) => { if (importedBots) importedAnyBot.current = true; setDone(message); }} />
            : imported ? <WorkspaceResult source={imported.source} result={imported.result} onClose={handleClose} onOpenBot={onOpenBot} onOpenSettings={onOpenSettings} />
              : <WorkspaceTab key={current} source={current} onDone={(result) => { if (result.imported.length > 0) importedAnyBot.current = true; setImported({ source: current, result }); }} />}
      </div>
    </Modal>
  );
}
