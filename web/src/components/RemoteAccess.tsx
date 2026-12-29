import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, X } from "lucide-react";
import { api, type ReleaseInfo, type ShippedSummary, type SystemInfo } from "../lib/api";
import { timeAgo } from "../lib/projects";
import { copyText } from "../lib/t3";
import { useFormat, useT } from "../i18n";
import { toast } from "../store";
import { resolveInstallKind } from "./updates";
import { ReleaseNotesView } from "./ReleaseNotes";
import { ReportBugLink } from "./FeedbackSettings";
import { Group, Row } from "./SettingsParts";
import { IconButton, Pill, Spinner, Switch } from "./ui";
import { channelForVersion, NightlyBadge, normalizeUpdateChannel, UpdateChannelPicker, type UpdateChannel } from "./UpdateChannelPicker";

const SOURCE_UPDATE_COMMAND = "git pull && npm run setup";
const SAFE_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Strict HTTPS GitHub download link for the Windows installer fallback link in Settings → Updates. */
export function safeWindowsInstallerUrl(release: ReleaseInfo | null | undefined): string | null {
  if (!release?.version || !SAFE_SEMVER.test(release.version)) return null;
  const filename = `Threebot-Setup-${release.version}.exe`;
  const canonical = `https://github.com/swk-tools/threebot/releases/download/v${release.version}/${filename}`;
  if (release.windowsInstallerUrl) {
    try {
      const parsed = new URL(release.windowsInstallerUrl);
      if (
        parsed.protocol === "https:" &&
        !parsed.username &&
        !parsed.password &&
        (!parsed.port || parsed.port === "443") &&
        parsed.hostname.toLowerCase() === "github.com" &&
        parsed.pathname.toLowerCase() === `/swk-tools/threebot/releases/download/v${release.version}/${filename}`.toLowerCase()
      ) {
        return parsed.toString();
      }
    } catch {
      // Fall back to canonical URL below.
    }
  }
  return canonical;
}

const UPDATE_CHANNEL_STORAGE_KEY = "threebot.updateChannel";

function readStoredUpdateChannel(): UpdateChannel | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(UPDATE_CHANNEL_STORAGE_KEY);
    return raw ? normalizeUpdateChannel(raw) : null;
  } catch {
    return null;
  }
}

/** The channel GET /api/system reports, from `updateChannel` then `channel`; null when neither is a known channel name. */
function reportedUpdateChannel(info: SystemInfo): UpdateChannel | null {
  for (const value of [info.updateChannel, info.channel]) {
    if (typeof value !== "string") continue;
    const name = value.trim().toLowerCase();
    if (name === "stable" || name === "nightly" || name === "preview") return normalizeUpdateChannel(name);
  }
  return null;
}

function writeStoredUpdateChannel(channel: UpdateChannel): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(UPDATE_CHANNEL_STORAGE_KEY, channel);
  } catch {
    // Storage may be unavailable in private browsing.
  }
}

export const message = (error: unknown) => (error instanceof Error ? error.message : "Something went wrong");

/**
 * Start an in-app update on the server (`threebot update` for managed runtimes or verified Inno Setup
 * launch for Windows installer builds) and reload once the gateway answers with the new version.
 * Resolves with an error message when it didn't finish, or nothing when there was nothing to install.
 */
async function runUpdate(onStarted: (version: string, statusMessage?: string) => void, signal?: AbortSignal): Promise<string | null> {
  const { started, version, message: statusMessage } = await api.startUpdate();
  if (!started) return null;
  onStarted(version, statusMessage);
  const end = Date.now() + 4 * 60 * 1000;
  while (Date.now() < end) {
    if (signal?.aborted) return null;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      const onAbort = () => { clearTimeout(timer); resolve(); };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    if (signal?.aborted) return null;
    try { if ((await api.health()).version === version) { location.reload(); return null; } } catch { /* restarting */ }
  }
  return "The update didn't finish. Threebot keeps running the version it had; its log is in ~/.threebot/logs/update.log.";
}

/**
 * The update button's popover, like T3 Code's: what's new in the offered release and an Update button.
 * Anchored above the button on a wide screen; a sheet along the bottom on a phone.
 */
export function UpdatePopover({ anchor, release, onClose }: { anchor: HTMLElement; release: ReleaseInfo; onClose: () => void }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<React.CSSProperties>({ visibility: "hidden" });
  const [updating, setUpdating] = useState(false);
  const [error, setError] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => { abortRef.current?.abort(); }, []);
  useLayoutEffect(() => {
    const r = anchor.getBoundingClientRect();
    const sheet = window.innerWidth < 640;
    setPlace(sheet ? {
      left: "max(8px, env(safe-area-inset-left, 0px))",
      right: "max(8px, env(safe-area-inset-right, 0px))",
      bottom: "max(8px, env(safe-area-inset-bottom, 0px))",
      maxHeight: "min(80dvh, calc(var(--app-height, 100dvh) - env(safe-area-inset-top, 0px) - max(8px, env(safe-area-inset-bottom, 0px)) - 8px))",
    }
      : { left: Math.max(8, Math.min(r.left, window.innerWidth - 368)), bottom: Math.max(8, window.innerHeight - r.top + 8), width: 360, maxHeight: Math.max(240, r.top - 16) });
  }, [anchor]);
  useEffect(() => {
    ref.current?.focus();
    const away = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node) && !anchor.contains(e.target as Node)) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); anchor.focus(); } };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key, true);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", key, true); };
  }, [anchor, onClose]);
  const update = async () => {
    setError("");
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try { const failed = await runUpdate(() => setUpdating(true), controller.signal); if (failed && !controller.signal.aborted) { setUpdating(false); setError(failed); } }
    catch (e) { if (!controller.signal.aborted) { setUpdating(false); setError(message(e)); } }
  };
  return createPortal(<div ref={ref} role="dialog" aria-label={t("settings.updates.aboutVersion", { version: release.version })} tabIndex={-1}
    className="update-popover pop-in fixed z-[60] flex flex-col overflow-hidden rounded-2xl border border-line bg-elevated text-fg shadow-[var(--shadow-pop)] outline-none" style={place}>
    <div className="flex items-center gap-2 border-b border-line px-4 py-3">
      <span className="min-w-0 flex-1 text-[14px] font-medium">{t("settings.updates.updateAvailableTitle")}</span>
      <IconButton onClick={onClose} aria-label={t("common.close")} className="-me-1.5 size-7"><X size={15} /></IconButton>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
      <ReleaseNotesView release={release} />
    </div>
    <div className="flex items-center gap-2 border-t border-line px-4 py-3">
      {error ? <p role="alert" className="min-w-0 flex-1 text-[12.5px] text-danger">{error}</p>
        : <p className="min-w-0 flex-1 text-[12.5px] text-muted">{updating ? t("settings.updates.popoverUpdating") : t("settings.updates.restartNote")}</p>}
      {updating ? <Spinner /> : <Pill onClick={() => void update()}>{t("settings.updates.updateButton")}</Pill>}
    </div>
  </div>, document.body);
}

/** Settings → Updates: managed runtime self-update, verified Windows installer update, or source checkout command. */
const ISSUE_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d{1,8}$/;

export function UpdatesPane({ t3 }: { t3: React.ReactNode }) {
  const t = useT();
  const format = useFormat();
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [error, setError] = useState("");
  // The pane checks for updates as soon as it opens.
  const [checking, setChecking] = useState(true);
  const [updating, setUpdating] = useState<{ version: string; message?: string } | null>(null);
  const [startingUpdate, setStartingUpdate] = useState(false);
  const [copiedCommand, setCopiedCommand] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    abortRef.current?.abort();
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
  }, []);
  const [channel, setChannel] = useState<UpdateChannel>(() => readStoredUpdateChannel() ?? "stable");
  const [channelBusy, setChannelBusy] = useState(false);
  const channelBusyRef = useRef(false);
  // Bumped when a check starts and when a channel switch starts or ends: only the newest /api/system answer is applied.
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  /** Adopt the gateway's channel from /api/system; an older gateway without one keeps this device's choice or infers it from the version. */
  const syncChannel = (next: SystemInfo) => {
    const remote = reportedUpdateChannel(next);
    if (remote) {
      setChannel(remote);
      writeStoredUpdateChannel(remote);
    } else if (!readStoredUpdateChannel() && next.version) {
      setChannel(channelForVersion(next.version));
    }
  };

  const check = async (force: boolean) => {
    const seq = ++requestSeqRef.current;
    setChecking(true);
    const current = () => mountedRef.current && seq === requestSeqRef.current;
    try {
      const next = await api.system(force);
      if (!current()) return;
      setInfo(next);
      setError("");
      syncChannel(next);
    } catch (e) { if (current()) setError(message(e)); }
    finally { if (current()) setChecking(false); }
  };
  useEffect(() => { void check(false); }, []);

  const changeChannel = async (next: UpdateChannel) => {
    const previous = channel;
    // Drop any check already in flight: its answer predates the switch.
    requestSeqRef.current += 1;
    setChecking(false);
    setChannel(next);
    writeStoredUpdateChannel(next);
    channelBusyRef.current = true;
    setChannelBusy(true);
    let failure = "";
    try {
      const res = await fetch("/api/updates/channel", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel: next }),
      });
      if (!mountedRef.current) return;
      if (res.ok) {
        const body = await res.json().catch(() => null) as { channel?: unknown } | null;
        if (!mountedRef.current) return;
        const saved = body?.channel !== undefined ? normalizeUpdateChannel(body.channel, next) : next;
        setChannel(saved);
        writeStoredUpdateChannel(saved);
      } else if (res.status !== 404 && res.status !== 405 && res.status !== 501) {
        const body = await res.json().catch(() => null) as { error?: string } | null;
        if (!mountedRef.current) return;
        setChannel(previous);
        writeStoredUpdateChannel(previous);
        failure = body?.error || `Couldn't switch update channel (${res.status})`;
      }
    } catch {
      // Gateway without /api/updates/channel falls back to local preference gracefully.
    }
    if (!mountedRef.current) return;
    // Also drop any check started while the switch was pending, then reload with the result.
    requestSeqRef.current += 1;
    try {
      await check(!failure);
      if (failure && mountedRef.current) setError(failure);
    } finally {
      channelBusyRef.current = false;
      if (mountedRef.current) setChannelBusy(false);
    }
  };

  const update = async () => {
    if (startingUpdate || updating || channelBusyRef.current) return;
    const seq = requestSeqRef.current;
    setError("");
    setStartingUpdate(true);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      let started = false;
      // The gateway restarts on the new version; runUpdate reloads once it answers with it.
      const failed = await runUpdate((version, statusMessage) => {
        started = true;
        if (!controller.signal.aborted) setUpdating({ version, message: statusMessage });
      }, controller.signal);
      if (controller.signal.aborted) return;
      // Nothing to install: re-check, unless the pane closed or a channel switch or newer check began meanwhile.
      if (!started) {
        if (mountedRef.current && !channelBusyRef.current && seq === requestSeqRef.current) void check(true);
        return;
      }
      if (failed) { setUpdating(null); setError(failed); }
    } catch (e) { if (!controller.signal.aborted) { setUpdating(null); setError(message(e)); } }
    finally { if (!controller.signal.aborted) setStartingUpdate(false); }
  };

  const copySourceCommand = () => {
    void copyText(SOURCE_UPDATE_COMMAND).then(
      () => {
        setCopiedCommand(true);
        toast(t("common.copied"));
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = setTimeout(() => setCopiedCommand(false), 2000);
      },
      () => toast(t("common.copyError")),
    );
  };

  const latest = info?.latest;
  // "Includes your report #N": the pending release's notes mention an issue the user filed.
  const [pendingReports, setPendingReports] = useState<ShippedSummary["pendingUpdate"]>(null);
  const pendingVersion = info?.updateAvailable ? latest?.version ?? null : null;
  useEffect(() => {
    if (!pendingVersion) { setPendingReports(null); return; }
    const controller = new AbortController();
    api.feedbackShipped(undefined, controller.signal)
      .then((data) => setPendingReports(data?.pendingUpdate?.version === pendingVersion ? data.pendingUpdate : null))
      .catch(() => {});
    return () => controller.abort();
  }, [pendingVersion]);
  const reportNote = pendingReports && pendingReports.matchingIssues.length > 0 && !updating ? (
    <span data-update-includes-report="" className="mt-1 flex flex-wrap items-center gap-1 font-medium text-success">
      <Check size={13} aria-hidden="true" className="shrink-0" />
      {pendingReports.matchingIssues.length === 1 ? (
        <a href={ISSUE_URL_RE.test(pendingReports.matchingIssues[0].issueUrl) ? pendingReports.matchingIssues[0].issueUrl : undefined}
          target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
          {t("feedback.update.includes", { number: pendingReports.matchingIssues[0].issueNumber })}
        </a>
      ) : (
        <span>{t("feedback.update.includesMany", { count: pendingReports.matchingIssues.length })}</span>
      )}
    </span>
  ) : null;
  const installKind = resolveInstallKind(info);
  const isWindowsInstaller = installKind === "windows-installer";
  const canAutoUpdate = info?.canAutoUpdate ?? (installKind === "runtime" && Boolean(info?.installed && info?.service));
  const canUpdate = info?.canUpdate ?? (canAutoUpdate || isWindowsInstaller);
  const fallbackInstallerUrl = isWindowsInstaller ? safeWindowsInstallerUrl(latest) : null;

  let desc = checking ? t("common.checking") : t("settings.updates.checkUnavailable");
  if (info) {
    if (updating) {
      desc = updating.message
        || (isWindowsInstaller
          ? t("settings.updates.launchingWindowsInstaller", { version: updating.version })
          : t("settings.updates.updating", { version: updating.version }));
    } else if (info.updateAvailable && latest) desc = t("settings.updates.versionAvailable", { current: info.version, latest: latest.version });
    else if (info.error) desc = t("settings.updates.checkError", { version: info.version, error: info.error });
    else desc = t("settings.updates.upToDate", { version: info.version });
  }
  const setAuto = async (auto: boolean) => {
    if (!canAutoUpdate) return;
    setInfo((i) => i && { ...i, auto });
    try { const saved = await api.setAutoUpdate(auto); setInfo((i) => i && { ...i, ...saved }); }
    catch (e) { setInfo((i) => i && { ...i, auto: !auto }); setError(message(e)); }
  };
  const autoDesc = isWindowsInstaller
    ? t("settings.updates.autoDisabledWindows")
    : !canAutoUpdate ? t("settings.updates.autoNeedsService")
    : info?.waiting ? `${info.waiting.version} is waiting for your Bots to finish what they're doing.`
    : t("settings.updates.autoDesc");

  return <>
    {error && <p role="alert" className="mb-4 rounded-xl bg-danger/10 px-3.5 py-3 text-[13px] text-danger">{error}</p>}
    <Group>
      <Row title={<span className="inline-flex flex-wrap items-center gap-2"><span>Threebot</span><NightlyBadge version={info?.version} channel={channel} /></span>} desc={reportNote ? <>{desc}{reportNote}</> : desc}>
        {updating || startingUpdate ? <Spinner /> : <span className="flex shrink-0 items-center gap-3">
          {info?.checkedAt && <span className="text-[12.5px] text-muted">{t("settings.updates.lastChecked", { when: timeAgo(info.checkedAt, Date.now(), t, format) })}</span>}
          {info?.updateAvailable && canUpdate && latest
            ? <Pill disabled={channelBusy} onClick={() => void update()}>{isWindowsInstaller ? t("nav.updateToVersion", { version: latest.version }) : t("settings.updates.updateButton")}</Pill>
            : <Pill variant="soft" disabled={checking || channelBusy} onClick={() => void check(true)}>{checking ? t("common.checking") : t("settings.updates.checkNow")}</Pill>}
        </span>}
      </Row>
      <UpdateChannelPicker
        value={channel}
        onChange={changeChannel}
        currentVersion={info?.version}
        disabled={Boolean(updating || startingUpdate)}
        busy={channelBusy}
      />
      {info && <Row title={t("settings.updates.autoTitle")} desc={autoDesc}>
        <Switch checked={canAutoUpdate ? info.auto : false} disabled={!canAutoUpdate} onChange={(v) => void setAuto(v)} label={t("settings.updates.autoTitle")} />
      </Row>}
      {t3}
    </Group>
    {info?.updateAvailable && latest && isWindowsInstaller && fallbackInstallerUrl && (
      <p className="mb-3 text-[12.5px] leading-5 text-muted">
        {t("settings.updates.windowsFallbackPrompt")}{" "}
        <a href={fallbackInstallerUrl} target="_blank" rel="noopener noreferrer" className="font-mono text-fg underline underline-offset-2 hover:text-accent">
          Threebot-Setup-{latest.version}.exe
        </a>
      </p>
    )}
    {info?.updateAvailable && latest && !canUpdate && (
      installKind === "runtime"
        ? <p className="mb-3 text-[12.5px] leading-5 text-muted">Run <code>threebot update</code> on the server to install it.</p>
        : <div className="mb-4 rounded-[14px] border border-line bg-card px-4 py-3">
            <p className="mb-2 text-[12.5px] leading-5 text-muted">{t("settings.updates.sourceCheckoutNote")}</p>
            <div className="flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 rounded-lg bg-app px-3 py-1.5 font-mono text-[12.5px] text-fg select-all">{SOURCE_UPDATE_COMMAND}</code>
              <Pill variant="soft" aria-label={t("settings.updates.copyUpdateCommand")} onClick={copySourceCommand}>
                <span className="inline-flex items-center gap-1.5">
                  {copiedCommand ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                  {copiedCommand ? t("common.copied") : t("common.copy")}
                </span>
              </Pill>
            </div>
          </div>
    )}
    {info?.updateAvailable && latest && <Group title={t("settings.updates.whatsNew")}><ReleaseNotesView release={latest} className="px-4 py-3.5" /></Group>}
    {info?.current
      ? <Group title={info.updateAvailable ? "Your version" : "What's new in your version"}><ReleaseNotesView release={info.current} className="px-4 py-3.5" /></Group>
      : latest && !info?.updateAvailable && <p className="text-[12.5px] text-muted"><a href={latest.url} target="_blank" rel="noopener noreferrer" className="underline-offset-2 hover:underline">What's new in {latest.version}</a></p>}
    <p className="mt-4 pl-3.5 text-[12.5px] text-muted">
      Found a bug? <ReportBugLink threebotVersion={info?.version} platform={info?.platform} />
    </p>
  </>;
}
