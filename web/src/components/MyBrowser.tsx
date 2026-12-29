// My Browser (Labs): pairing and blocked sites in Settings → Machines, and each Bot's permission in its
// details, under Computer. Permissions are changed only there.
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { X } from "lucide-react";
import { useFormat, useT, type MessageKey } from "../i18n";
import { myBrowserApi, useMyBrowser, type BrowserToolsState, type MyBrowserDevice, type PairingCode } from "../lib/myBrowser";
import { copyText } from "../lib/t3";
import type { Bot } from "../lib/types";
import { openSettingsPane, toast } from "../store";
import { Group, Row } from "./SettingsParts";
import { IconButton, Modal, Pill, Spinner, Switch } from "./ui";

type MyBrowser = ReturnType<typeof useMyBrowser>;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function LoadError({ reload }: { reload: () => void }) {
  const t = useT();
  return (
    <div role="alert" className="flex items-center gap-3 px-4 py-3.5 text-[13px] text-muted">
      <span className="min-w-0 flex-1">{t("settings.myBrowser.loadError")}</span>
      <Pill variant="soft" onClick={reload}>{t("common.retry")}</Pill>
    </div>
  );
}

export function MyBrowserSettings() {
  const t = useT();
  const format = useFormat();
  const browsers = useMyBrowser();
  const { data, failed, missing, reload } = browsers;
  /** The browsers there were when pairing started: any other one is the new one. */
  const [pairingSince, setPairingSince] = useState<string[] | null>(null);
  const [removing, setRemoving] = useState<MyBrowserDevice | null>(null);
  if (missing) return null;

  const status = (device: MyBrowserDevice) => [
    device.online ? t("common.online")
      : device.lastSeenAt ? `${t("common.offline")} · ${t("settings.myBrowser.lastSeen", { when: format.formatRelativeTime(device.lastSeenAt) })}`
      : t("settings.myBrowser.neverSeen"),
    device.allowedBots.length ? t("settings.myBrowser.botCount", { count: device.allowedBots.length }) : t("settings.myBrowser.noBots"),
  ].join(" · ");
  const remove = async (device: MyBrowserDevice) => {
    setRemoving(null);
    try {
      await browsers.remove(device.id);
    } catch (error) {
      toast(message(error));
      void reload();
    }
  };

  return (
    <div data-my-browser>
      <Group title={t("settings.myBrowser.title")}>
        <p className="border-b border-line px-4 py-3.5 text-[13px] text-muted">{t("settings.myBrowser.desc")}</p>
        {failed && <LoadError reload={() => void reload()} />}
        {!data && !failed && <div role="status" className="grid h-16 place-items-center text-muted"><Spinner size={16} /></div>}
        {data?.devices.map((device) => (
          <Row key={device.id} title={device.label} desc={status(device)}>
            <Pill variant="ghost" className="!text-danger" aria-label={`${t("common.remove")} ${device.label}`} onClick={() => setRemoving(device)}>{t("common.remove")}</Pill>
          </Row>
        ))}
        {data && (
          <div className="flex flex-wrap items-center gap-3 px-4 py-3">
            <span className="min-w-0 flex-1 text-[13px] text-muted">{!data.devices.length && t("settings.myBrowser.empty")}</span>
            <Pill variant="soft" onClick={() => setPairingSince(data.devices.map((device) => device.id))}>{t("settings.myBrowser.pair")}</Pill>
          </div>
        )}
      </Group>
      {data && <BlockedSites hosts={data.blockedHosts} block={browsers.block} />}
      {pairingSince && <PairModal browsers={browsers} known={pairingSince} onClose={() => setPairingSince(null)} />}
      {removing && (
        <Modal title={removing.label} onClose={() => setRemoving(null)} className="w-[400px] max-w-full">
          <p className="p-4 text-[13.5px] text-muted">{t("settings.myBrowser.removeConfirm", { browser: removing.label })}</p>
          <div className="flex justify-end gap-2 border-t border-line p-3">
            <Pill variant="soft" onClick={() => setRemoving(null)}>{t("common.cancel")}</Pill>
            <Pill variant="danger" onClick={() => void remove(removing)}>{t("common.remove")}</Pill>
          </div>
        </Modal>
      )}
    </div>
  );
}

function CopyRow({ label, value }: { label: string; value: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [value]);
  return (
    <div>
      <div className="mb-1 text-[12px] text-muted">{label}</div>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 select-all break-all rounded-lg border border-line bg-card px-2.5 py-1.5 text-[14px]">{value}</code>
        <Pill variant="soft" aria-label={`${t("common.copy")}: ${label}`} onClick={() => void copyText(value).then(() => setCopied(true), () => toast(t("common.copyError")))}>
          {t(copied ? "common.copied" : "common.copy")}
        </Pill>
      </div>
    </div>
  );
}

/** The code lives only here: not in the store and not in the browser's storage. Closing drops it. */
function PairModal({ browsers, known, onClose }: { browsers: MyBrowser; known: string[]; onClose: () => void }) {
  const t = useT();
  const format = useFormat();
  const { data, reload } = browsers;
  const [issued, setIssued] = useState<PairingCode | null>(null);
  /** Read since the code was issued: only then does its absence mean it is spent. */
  const [armed, setArmed] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const paired = data?.devices.find((device) => !known.includes(device.id));
  const ended = !!issued && armed && data?.pairing?.expiresAt !== issued.expiresAt;

  useEffect(() => {
    let live = true;
    setIssued(null);
    setArmed(false);
    setError("");
    void myBrowserApi.pairingCode().then(async (code) => {
      if (!live) return;
      setIssued(code);
      if (await reload() && live) setArmed(true);
    }).catch((failure) => { if (live) setError(message(failure)); });
    return () => { live = false; };
  }, [attempt, reload]);
  // Nothing is announced when a code simply expires.
  useEffect(() => {
    if (!issued || ended || paired) return;
    // Also arms a code whose first read failed.
    const timer = setInterval(() => void reload().then((read) => { if (read) setArmed(true); }), 10_000);
    return () => clearInterval(timer);
  }, [issued, ended, paired, reload]);

  return (
    <Modal title={t("settings.myBrowser.pair")} onClose={onClose} className="w-[420px] max-w-full">
      <div className="space-y-3 p-4 text-[13.5px]">
        {paired ? <p role="status">{t("settings.myBrowser.paired", { browser: paired.label })}</p>
          : error ? <p role="alert" className="text-danger">{error}</p>
          : ended ? <p role="status">{t("settings.myBrowser.codeEnded")}</p>
          : !issued ? <div role="status" className="grid h-24 place-items-center text-muted"><Spinner size={16} /></div>
          : <>
            <p className="text-muted">{t("settings.myBrowser.pairDesc")}</p>
            <CopyRow label={t("settings.myBrowser.address")} value={location.origin} />
            <CopyRow label={t("settings.machines.pairingCodePlaceholder")} value={issued.code} />
            <p className="text-[12.5px] text-muted">{t("settings.myBrowser.codeUntil", { time: format.formatTime(issued.expiresAt) })}</p>
          </>}
      </div>
      {!paired && (ended || error) && (
        <div className="flex justify-end border-t border-line p-3">
          <Pill variant="soft" onClick={() => setAttempt((value) => value + 1)}>{t("settings.myBrowser.newCode")}</Pill>
        </div>
      )}
    </Modal>
  );
}

function BlockedSites({ hosts, block }: { hosts: string[]; block: MyBrowser["block"] }) {
  const t = useT();
  const errorId = useId();
  const [site, setSite] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const save = async (next: string[]) => {
    setBusy(true);
    setError("");
    try {
      await block(next);
      return true;
    } catch (failure) {
      setError(message(failure));
      return false;
    } finally { setBusy(false); }
  };
  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (site.trim() && !busy && await save([...hosts, site.trim()])) setSite("");
  };
  return (
    <Group title={t("settings.myBrowser.blockedTitle")}>
      <p className="border-b border-line px-4 py-3.5 text-[13px] text-muted">{t("settings.myBrowser.blockedDesc")}</p>
      {hosts.length > 0 && (
        <ul>
          {hosts.map((host) => (
            <li key={host} className="flex items-center gap-2 border-b border-line py-1.5 pr-2 pl-4 text-[13.5px]">
              <span className="min-w-0 flex-1 break-all">{host}</span>
              <IconButton aria-label={t("settings.myBrowser.unblock", { site: host })} title={t("settings.myBrowser.unblock", { site: host })} disabled={busy}
                onClick={(event) => {
                  // From the keyboard, this button is about to go: keep the place. Not on a tap, which would open the phone's keyboard.
                  if (event.detail === 0) input.current?.focus();
                  void save(hosts.filter((entry) => entry !== host));
                }}>
                <X size={14} />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
      <form className="flex flex-wrap items-center gap-2 px-4 py-3" onSubmit={(event) => void add(event)}>
        <input ref={input} aria-label={t("settings.myBrowser.blockedInput")} placeholder={t("settings.myBrowser.blockedInput")} value={site} onChange={(event) => setSite(event.target.value)}
          aria-invalid={!!error || undefined} aria-describedby={error ? errorId : undefined} autoComplete="off" autoCapitalize="none" spellCheck={false}
          className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-elevated px-2.5 text-[13px] outline-none focus:border-line-strong" />
        <Pill type="submit" variant="soft" disabled={busy || !site.trim()}>{t("common.add")}</Pill>
        {error && <p id={errorId} role="alert" className="w-full text-[12.5px] text-danger">{error}</p>}
      </form>
    </Group>
  );
}

const TOOLS_STATE: Record<BrowserToolsState, MessageKey> = {
  pending: "bots.myBrowser.pending",
  ready: "bots.myBrowser.ready",
  unsupported: "bots.myBrowser.unsupported",
  conflict: "bots.myBrowser.conflict",
  remote: "bots.myBrowser.remote",
  failed: "bots.myBrowser.failed",
};

/** A Bot's details → Computer: one switch per paired browser, off until the user turns it on. */
export function MyBrowserAccess({ bot }: { bot: Bot }) {
  const t = useT();
  const titleId = useId();
  const { data, failed, missing, reload, allow } = useMyBrowser();
  /** What a switch shows while its change is being saved. */
  const [saving, setSaving] = useState<Record<string, boolean>>({});
  const [error, setError] = useState("");
  if (missing) return null;

  const change = async (id: string, allowed: boolean) => {
    setError("");
    setSaving((current) => ({ ...current, [id]: allowed }));
    try {
      await allow(id, bot.slug, allowed);
    } catch (failure) {
      setError(message(failure));
    } finally {
      setSaving(({ [id]: _, ...rest }) => rest);
    }
  };
  const allowedOn = data?.devices.find((device) => device.allowedBots.includes(bot.slug));
  const state = allowedOn ? data?.tools[bot.slug] : undefined;
  const busy = Object.keys(saving).length > 0;

  return (
    <section aria-labelledby={titleId} data-my-browser className="mt-5 px-1">
      <h3 id={titleId} className="text-[13.5px] font-medium">{t("settings.myBrowser.title")}</h3>
      <p className="mt-1 text-[12.5px] text-muted">{t("bots.myBrowser.desc")}</p>
      <div className="mt-2 overflow-hidden rounded-2xl border border-line bg-card">
        {failed && <LoadError reload={() => void reload()} />}
        {!data && !failed && <div role="status" className="grid h-14 place-items-center text-muted"><Spinner size={16} /></div>}
        {data && !data.devices.length && (
          <div className="flex flex-wrap items-center gap-3 px-4 py-3 text-[13px] text-muted">
            <span className="min-w-0 flex-1">{t("settings.myBrowser.empty")}</span>
            <Pill variant="soft" onClick={() => openSettingsPane("machines")}>{t("settings.myBrowser.pair")}</Pill>
          </div>
        )}
        {data?.devices.map((device) => (
          <div key={device.id} className="flex items-center gap-3 border-b border-line px-4 py-3 last:border-0">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13.5px]">{device.label}</div>
              <div className="text-[12px] text-muted">{t(device.online ? "common.online" : "common.offline")}</div>
            </div>
            <Switch checked={saving[device.id] ?? device.allowedBots.includes(bot.slug)} busy={device.id in saving} disabled={device.id in saving}
              label={t("bots.myBrowser.allow", { bot: bot.name, browser: device.label })} onChange={(value) => void change(device.id, value)} />
          </div>
        ))}
      </div>
      {error && <p role="alert" className="mt-2 text-[12.5px] text-danger">{error}</p>}
      {state && allowedOn && (
        <div role="status" className="mt-2 flex items-start gap-2 text-[12.5px] text-muted">
          <span className="min-w-0 flex-1">{t(TOOLS_STATE[state])}</span>
          {(state === "failed" || state === "conflict") && (
            <Pill variant="soft" disabled={busy} onClick={() => void change(allowedOn.id, true)}>{t("common.retry")}</Pill>
          )}
        </div>
      )}
    </section>
  );
}
