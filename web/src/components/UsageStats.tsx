// Settings → General → Privacy, and the one quiet question that asks for them. Off until the user says yes.
import { useEffect, useState } from "react";
import clsx from "clsx";
import { X } from "lucide-react";
import { api, type TelemetryStatus } from "../lib/api";
import { rememberStatsAskedHere } from "../lib/statsReminder";
import { toast } from "../store";
import { useT } from "../i18n";
import { Group, Row } from "./SettingsParts";
import { Modal, Pill, Spinner, Switch } from "./ui";

export const PRIVACY_URL = "https://github.com/swk-tools/threebot/blob/main/PRIVACY.md";
/** The public charts built from opted-in installs' daily totals (no install IDs or model names). */
export const PUBLIC_STATS_URL = "https://threebot.dev/stats/";
const SUMMARY = "Once a day, a random install ID, the Threebot, T3 Code and Node versions, your OS, install type, how many Bots and routines you have (in ranges), which features are on, and how many tokens your Bots used per model. Never messages, names, titles, files, Vault items, apps, emails or addresses.";

function blockedText(blockedBy: TelemetryStatus["blockedBy"]) {
  return blockedBy === "DO_NOT_TRACK" ? "Off because DO_NOT_TRACK is set on the computer running Threebot." : "Off because THREEBOT_TELEMETRY=0 is set on the computer running Threebot.";
}

/** The exact JSON of the next ping, gathered on request. */
export function NextPing({ compact = false }: { compact?: boolean } = {}) {
  const [state, setState] = useState<{ kind: "loading" } | { kind: "ready"; json: string } | { kind: "error" }>({ kind: "loading" });
  useEffect(() => {
    let live = true;
    api.telemetryPreview().then((value) => { if (live) setState({ kind: "ready", json: JSON.stringify(value, null, 2) }); }).catch(() => { if (live) setState({ kind: "error" }); });
    return () => { live = false; };
  }, []);
  if (state.kind === "loading") return <div role="status" className={clsx("grid place-items-center", compact ? "h-14" : "h-20")}><Spinner /></div>;
  if (state.kind === "error") return <p role="alert" className="text-[12px] text-danger">Couldn't build the preview.</p>;
  return (
    <pre
      aria-label="Next usage stats ping"
      className={clsx(
        "scroll-thin w-full max-w-full overflow-auto rounded-xl border border-line bg-app font-mono",
        compact ? "max-h-44 p-2.5 text-[10.5px] leading-[1.45]" : "max-h-72 p-3 text-[11.5px] leading-[1.5]",
      )}
    >
      {state.json}
    </pre>
  );
}

export function UsageStatsPane({ title }: { title?: string }) {
  const [status, setStatus] = useState<TelemetryStatus | null>(null);
  const [error, setError] = useState(false);
  const [showing, setShowing] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api.telemetry().then(setStatus, () => setError(true)); }, []);
  const act = async (change: () => Promise<TelemetryStatus>) => {
    setBusy(true);
    try { setStatus(await change()); setShowing(false); } catch (e) { toast(e instanceof Error ? e.message : "Couldn't save"); } finally { setBusy(false); }
  };
  if (error) return <p role="alert" className="text-[13px] text-danger">Couldn't load usage stats settings.</p>;
  if (!status) return <div role="status" className="grid h-32 place-items-center"><Spinner /></div>;
  const lastSent = status.lastSentAt ? new Date(status.lastSentAt).toLocaleString() : "Never";
  return <>
    <Group title={title}>
      <Row title="Share anonymous usage stats" desc={status.blockedBy ? blockedText(status.blockedBy) : SUMMARY}>
        <Switch checked={status.enabled} onChange={(on) => { if (!busy && !status.blockedBy) void act(() => api.setTelemetry(on)); }} label="Share anonymous usage stats" />
      </Row>
      <Row title="Last sent" desc={status.enabled && !status.endpoint ? "This version has no collector set up yet, so nothing is sent." : status.lastError && status.enabled ? `Last try didn't go through. It tries again tomorrow.` : undefined}><span className="text-[13px] text-muted">{lastSent}</span></Row>
      <Row title="Install ID" desc={<span className="font-mono">{status.installId}</span>}>
        <Pill variant="soft" disabled={busy} onClick={() => void act(api.resetTelemetryId)}>Reset</Pill>
      </Row>
      <Row title="Next ping">{!showing && <Pill variant="soft" onClick={() => setShowing(true)}>See what's sent</Pill>}</Row>
      {showing && <div className="p-4"><NextPing /></div>}
    </Group>
    <p className="-mt-4 mb-6 pl-3.5 pt-2 text-[12.5px] text-muted">Anonymous stats help decide what to build and which versions still need support. They're off unless you turn them on. Shared totals also appear in the public charts, without install IDs or model names. <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">What's collected</a>{" · "}<a href={PUBLIC_STATS_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">Live stats</a></p>
  </>;
}

const reminderAction = "grow rounded-lg px-1 text-[12px] font-medium text-fg hover:bg-hover active:bg-active aria-expanded:bg-active";

/**
 * The one quiet stats question, asked once a Bot has answered: a small card at the foot of the Bot list,
 * never a modal on launch and never during setup. Share, No thanks and × all answer it for good;
 * SidebarReminders decides when it shows.
 */
export function StatsReminder({ large = false, onDone }: { large?: boolean; onDone: () => void }) {
  const [details, setDetails] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [showing, setShowing] = useState(false);
  const t = useT();
  const answer = (share: boolean) => {
    rememberStatsAskedHere();
    onDone();
    void api.setTelemetry(share).catch(() => { /* This browser remembers the answer; Settings → General → Privacy can still change it. */ });
  };
  return <>
    <div
      className={clsx("stats-reminder mb-2 flex min-w-0 shrink-0 flex-col gap-1 rounded-xl border border-line bg-elevated/60 p-1", large ? "mx-4" : "mx-2")}
      role="note"
      aria-label={t("settings.usageStats.shareTitle")}
    >
      <div className="ps-1.5">
        <button
          type="button"
          onClick={() => answer(false)}
          aria-label={t("statsReminder.noThanks")}
          title={t("statsReminder.noThanks")}
          className="float-end ms-1 grid place-items-center rounded-full text-muted hover:bg-hover hover:text-fg active:bg-active"
        >
          <X size={15} aria-hidden="true" />
        </button>
        <p className="pt-1 text-[12.5px] font-medium leading-4 text-fg">{t("statsReminder.title")}</p>
        <p className="mt-0.5 pe-1.5 text-[11.5px] leading-4 text-muted">{t("statsReminder.trustLine")}</p>
      </div>
      <div className="flex flex-wrap gap-1 border-t border-line pt-1">
        <button
          type="button"
          data-stats-share
          onClick={() => answer(true)}
          className={reminderAction}
        >
          {t("statsReminder.share")}
        </button>
        <button
          type="button"
          data-stats-preview-toggle
          aria-expanded={showPreview}
          onClick={() => setShowPreview((open) => !open)}
          className={reminderAction}
        >
          {showPreview ? t("statsReminder.hidePayload") : t("statsReminder.previewPayload")}
        </button>
        <button
          type="button"
          onClick={() => setDetails(true)}
          className={reminderAction}
        >
          {t("common.details")}
        </button>
      </div>
      {showPreview && <div className="min-w-0 pt-1"><NextPing compact /></div>}
    </div>
    {details && <Modal onClose={() => setDetails(false)} title={t("settings.usageStats.promptTitle")} className="w-[min(520px,94vw)]">
      <div className="px-5 pb-5">
        <p className="text-[13.5px] text-muted">{t("statsReminder.summary")}</p>
        <p className="mt-2 text-[13px] text-muted">{t("statsReminder.changeLater")} <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">{t("settings.usageStats.privacyDetails")}</a></p>
        <div className="mt-4">{showing ? <NextPing /> : <p className="text-[13px] text-muted"><button type="button" className="underline underline-offset-2 hover:text-fg" onClick={() => setShowing(true)}>{t("statsReminder.previewPayload")}</button>{" · "}<a href={PUBLIC_STATS_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-fg">{t("settings.usageStats.liveStats")}</a></p>}</div>
        <div className="mt-5 flex justify-end gap-2">
          <Pill variant="soft" onClick={() => answer(false)}>{t("statsReminder.noThanks")}</Pill>
          <Pill onClick={() => answer(true)}>{t("statsReminder.share")}</Pill>
        </div>
      </div>
    </Modal>}
  </>;
}
