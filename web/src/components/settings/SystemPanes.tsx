import { useContext, useEffect, useState } from "react";
import clsx from "clsx";
import { Bot as BotIcon } from "lucide-react";
import type { IosStatusBarStyle } from "../../../../shared/ios-status-bar.mts";
import { BUILTIN_PALETTE_IDS, type ThemePreferences } from "../../../../shared/theme-preferences.mts";
import { useT } from "../../i18n";
import { cloudTranscription, PROVIDER_LABELS, saveCloudTranscription, type CloudProvider, type CloudTranscription, type CloudTranscriptionPatch } from "../../lib/cloudSpeech";
import { setSquareCorners, squareCorners } from "../../lib/corners";
import { fullscreenSupported, fullscreenWanted, setFullscreen } from "../../lib/fullscreen";
import { disablePushNotifications, enablePushNotifications, pushDeviceStatus, sendTestPush, type PushDeviceStatus } from "../../lib/push";
import { t3http } from "../../lib/t3";
import { activeThemeLabel, resolveThemePreferences } from "../../lib/themeEngine";
import type { Settings } from "../../lib/types";
import { saveVoiceSettings } from "../../lib/voiceChat";
import { toast, useApp } from "../../store";
import { HostResourcesBadge } from "../HostResourcesBadge";
import { Group, Row, Select } from "../SettingsParts";
import { SpeechTuningPanel } from "../SpeechTuningPanel";
import { ThemeCustomizer } from "../ThemeCustomizer";
import { Pill, Spinner, Switch } from "../ui";
import { useVoiceSettings, voiceLanguageOptions } from "../voiceSettings";
import { SettingsSave, useSignOut } from "./SettingsContext";

const isBuiltinPalette = (id: string): id is Settings["palette"] =>
  (BUILTIN_PALETTE_IDS as readonly string[]).includes(id);

export function appearanceSummary(s: Settings, t: ReturnType<typeof useT>) {
  const prefs = resolveThemePreferences({ theme: s.theme, palette: s.palette });
  const mode = prefs.appearance === "system"
    ? t("settings.appearance.themeSystem")
    : prefs.appearance === "dark"
      ? t("settings.appearance.themeDark")
      : t("settings.appearance.themeLight");
  return `${mode} · ${activeThemeLabel(prefs)}`;
}

export function AccountPane({ s }: { s: Settings }) {
  const t = useT();
  const save = useContext(SettingsSave);
  const [name, setName] = useState(s.userName);
  useEffect(() => setName(s.userName), [s.userName]);
  const { signingOut, signOut } = useSignOut();
  const saveName = async () => {
    if (name.trim() !== s.userName && !(await save({ userName: name.trim() }))) setName(s.userName);
    else setName(name.trim());
  };
  return (
    <Group>
      <Row title={t("settings.general.yourName")} desc={t("settings.general.yourNameDesc")}>
        <input
          aria-label={t("settings.general.yourName")}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={saveName}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
            if (e.key === "Escape") { e.stopPropagation(); setName(s.userName); }
          }}
          placeholder={t("settings.general.yourNamePlaceholder")}
          className="settings-input w-48"
        />
      </Row>
      <Row title={t("common.signOut")}>
        <Pill variant="soft" disabled={signingOut} onClick={signOut}>
          {signingOut ? t("common.signingOut") : t("common.signOut")}
        </Pill>
      </Row>
    </Group>
  );
}

const MODEL_LABELS: Record<string, string> = {
  "gpt-live-transcribe": "gpt-live-transcribe (recommended)",
  "gpt-4o-transcribe": "gpt-4o-transcribe (phrase by phrase)",
};

/** Dictation through OpenAI or Gemini. The gateway keeps the key encrypted and never sends it back. */
function CloudDictationGroup() {
  const [state, setState] = useState<CloudTranscription | null>(null);
  const [failed, setFailed] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  // What the menu shows: a provider can be picked before its key is saved and it can be turned on.
  const [picked, setPicked] = useState<CloudProvider | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    cloudTranscription().then(
      (next) => { if (live) setState(next); },
      () => { if (live) setFailed(true); },
    );
    return () => { live = false; };
  }, []);
  const apply = async (patch: CloudTranscriptionPatch) => {
    setBusy(true);
    try { setState(await saveCloudTranscription(patch)); return true; }
    catch (error) { toast(error instanceof Error ? error.message : "Couldn't save"); return false; }
    finally { setBusy(false); }
  };
  if (failed) {
    return (
      <Group title="Cloud transcription">
        <Row title="Cloud transcription" desc="Couldn't load this setting from the gateway." />
      </Group>
    );
  }
  if (!state) return null;
  const provider = picked === undefined ? state.provider : picked;
  return (
    <Group title="Cloud transcription">
      <Row
        title={<span className="inline-flex items-center gap-2">Transcribe with OpenAI or Gemini<span className="rounded-full border border-line px-1.5 text-[11px] leading-[18px] text-muted">Beta</span></span>}
        desc="Dictation records here and the gateway sends the audio to the provider you pick. Better with mixed languages (it expects your voice language and English). Off keeps the browser or T3 Code."
      >
        <Select<"" | CloudProvider>
          label="Cloud transcription"
          value={provider ?? ""}
          onChange={(value) => {
            const next = value || null;
            setPicked(next);
            if (next === null || state.hasKey[next]) void apply({ provider: next });
          }}
          options={[["", "Off"], ["openai", "OpenAI"], ["gemini", "Gemini"]]}
        />
      </Row>
      {provider && (
        <Row
          title={`${PROVIDER_LABELS[provider]} API key`}
          desc={state.hasKey[provider] ? "Saved and encrypted on the gateway. Paste a new one to replace it." : `Paste a key from ${provider === "openai" ? "platform.openai.com" : "aistudio.google.com"} to turn this on.`}
        >
          <form
            className="flex min-w-0 flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!key.trim()) return;
              void apply({ apiKey: { provider, value: key }, provider }).then((ok) => { if (ok) setKey(""); });
            }}
          >
            <input
              type="password"
              autoComplete="off"
              aria-label={`${PROVIDER_LABELS[provider]} API key`}
              value={key}
              onChange={(event) => setKey(event.target.value)}
              placeholder={state.hasKey[provider] ? "••••••••" : "API key"}
              className="settings-input w-44"
            />
            <Pill type="submit" variant="soft" disabled={busy || !key.trim()}>Save</Pill>
            {state.hasKey[provider] && state.provider !== provider && (
              <Pill variant="ghost" disabled={busy} onClick={() => void apply({ apiKey: { provider, value: "" } })}>
                Remove
              </Pill>
            )}
          </form>
        </Row>
      )}
      {provider && state.provider === provider && (
        <Row
          title="Transcription model"
          desc={provider === "openai"
            ? "Text appears while you speak: gpt-live-transcribe writes word by word and handles mixed languages best; the others write each phrase when you pause. gpt-4o-transcribe and gpt-4o-mini-transcribe stop working on 26 February 2027."
            : "Gemini writes the text when you stop recording."}
        >
          <Select
            label="Transcription model"
            value={state.models[provider]}
            onChange={(model) => void apply({ model })}
            options={state.options[provider].map((model) => [model, MODEL_LABELS[model] ?? model] as const)}
          />
        </Row>
      )}
    </Group>
  );
}

/** Only T3 Code servers that advertise transcription (0.1.8 nightly and later) offer this. */
function T3DictationRow() {
  const t = useT();
  const available = useApp((state) => state.runtimeFeatures.voiceTranscription);
  const voiceSettings = useVoiceSettings();
  if (!available) return null;
  return (
    <Row title={t("settings.voice.t3DictationTitle")} desc={t("settings.voice.t3DictationDesc")}>
      <Switch checked={voiceSettings.t3} onChange={(t3) => saveVoiceSettings({ t3 })} label={t("settings.voice.t3DictationTitle")} />
    </Row>
  );
}

/** All voice and dictation controls live in one pane: language, T3 dictation, cloud transcription, and speech tuning. */
export function VoicePane() {
  const t = useT();
  const voiceSettings = useVoiceSettings();
  return (
    <>
      <Group>
        <Row title={t("settings.voice.languageTitle")} desc={t("settings.voice.languageDesc")}>
          <Select
            label={t("settings.voice.languageTitle")}
            value={voiceSettings.lang}
            onChange={(lang) => saveVoiceSettings({ lang, voice: null })}
            options={voiceLanguageOptions()}
          />
        </Row>
        <T3DictationRow />
      </Group>
      <CloudDictationGroup />
      <div className="mb-6 empty:hidden rounded-[18px] bg-card px-5 py-4"><SpeechTuningPanel /></div>
    </>
  );
}

export function AppearancePane({ s }: { s: Settings }) {
  const t = useT();
  const save = useContext(SettingsSave);
  const activeBotColor = useApp((state) =>
    state.selected ? (state.bots[state.selected]?.color ?? state.historicalBots[state.selected]?.color ?? null) : null,
  );
  // One source of truth for the pane: this device's theme preferences, seeded from the account theme and palette.
  const [initial] = useState(() => resolveThemePreferences({ theme: s.theme, palette: s.palette }));
  const onChange = (next: ThemePreferences, previous: ThemePreferences) => {
    window.dispatchEvent(new Event("threebot:theme-prefs-changed"));
    // Mirror mode and built-in palette to the account so other devices and the overview stay in step.
    const patch: Partial<Settings> = {};
    if (next.appearance !== previous.appearance) patch.theme = next.appearance;
    if (next.activeThemeId !== previous.activeThemeId && isBuiltinPalette(next.activeThemeId)) patch.palette = next.activeThemeId;
    if (Object.keys(patch).length > 0) void save(patch);
  };
  return (
    <div className="appearance-pane pt-4">
      <ThemeCustomizer
        defaultPreferences={initial}
        activeBotColor={activeBotColor}
        onChange={onChange}
        accent={s.accent}
        onAccentChange={(accent) => void save({ accent })}
        deviceSettings={
          <>
            <Group title={t("settings.appearance.chat")}>
              <Row title={t("settings.appearance.showToolActivity")} desc={t("settings.appearance.showToolActivityDesc")}>
                <Switch checked={s.showToolActivity === true} onChange={(showToolActivity) => save({ showToolActivity })} label={t("settings.appearance.showToolActivity")} />
              </Row>
            </Group>
            <DeviceGroup />
            <Group title={t("settings.appearance.iosHomeScreen")}>
              <Row title={t("settings.appearance.iosStatusBar")} desc={t("settings.appearance.iosStatusBarDesc")}>
                <Select<IosStatusBarStyle>
                  label={t("settings.appearance.iosStatusBar")}
                  value={s.iosStatusBarStyle ?? "default"}
                  onChange={(iosStatusBarStyle) => void (async () => {
                    if (!(await save({ iosStatusBarStyle }))) return;
                    // Pull the new shell right away: its worker installs the rewritten page and reloads open windows.
                    try { await (await navigator.serviceWorker?.getRegistration?.())?.update?.(); } catch { /* no service worker on this device */ }
                  })()}
                  options={[
                    ["default", t("settings.appearance.iosStatusBarDefault")],
                    ["black", t("settings.appearance.iosStatusBarBlack")],
                    ["black-translucent", t("settings.appearance.iosStatusBarTranslucent")],
                  ]}
                />
              </Row>
            </Group>
          </>
        }
      />
    </div>
  );
}

function DeviceGroup() {
  const t = useT();
  const [square, setSquare] = useState(squareCorners);
  const [full, setFull] = useState(fullscreenWanted);
  return (
    <Group title={t("settings.appearance.thisDevice")}>
      <Row title={t("settings.appearance.squareCorners")} desc={t("settings.appearance.squareCornersDesc")}>
        <Switch checked={square} onChange={(next) => { setSquareCorners(next); setSquare(next); }} label={t("settings.appearance.squareCorners")} />
      </Row>
      {fullscreenSupported() && (
        <Row title={t("settings.appearance.fullScreen")} desc={t("settings.appearance.fullScreenDesc")}>
          <Switch checked={full} onChange={(next) => { setFullscreen(next); setFull(next); }} label={t("settings.appearance.fullScreen")} />
        </Row>
      )}
    </Group>
  );
}

/** Why this device cannot enable push, in the order the browser hits the walls. */
function pushBlocker(status: PushDeviceStatus): string {
  if (!status.secure) return "Push needs HTTPS. Open Threebot through its HTTPS address (Tailscale or Cloudflare).";
  if (!status.supported) {
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent)
      || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    return ios
      ? "On iPhone and iPad, add Threebot to the Home Screen first, then open it from there."
      : "This browser cannot receive push notifications; it still shows page notifications while open.";
  }
  if (status.permission === "denied") return "Notifications are blocked for this site. Allow them in the browser's settings, then come back.";
  return "";
}

export function NotificationsPane() {
  const [status, setStatus] = useState<PushDeviceStatus | null>(null);
  const [devices, setDevices] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const refresh = async () => {
    const device = await pushDeviceStatus();
    // On only when the gateway confirms it holds this endpoint: one it refused, forgot or can't be
    // asked about shows Off, and the switch can register it again.
    let registered = false;
    try {
      const response = await fetch(`/api/push${device.endpoint ? `?endpoint=${encodeURIComponent(device.endpoint)}` : ""}`, { cache: "no-store" });
      if (response.ok) {
        const body = await response.json() as { devices?: unknown; registered?: unknown };
        if (typeof body.devices === "number") setDevices(body.devices);
        registered = body.registered === true;
      }
    } catch { /* the device count is informational */ }
    setStatus({ ...device, subscribed: device.subscribed && registered });
  };
  useEffect(() => { void refresh(); }, []);
  const enable = async () => {
    setBusy(true);
    setProblem("");
    const result = await enablePushNotifications();
    setBusy(false);
    if (!result.ok) setProblem(result.reason ?? "Couldn't enable push notifications.");
    await refresh();
  };
  const disable = async () => {
    setBusy(true);
    setProblem("");
    const result = await disablePushNotifications();
    setBusy(false);
    if (!result.ok) setProblem(result.reason ?? "Couldn't disable push notifications.");
    await refresh();
  };
  const test = async () => {
    setBusy(true);
    setProblem("");
    try {
      const result = await sendTestPush(status?.endpoint);
      // A reason stays on the page: a toast is gone before a status code can be read or copied.
      if (result.ok) toast("Test notification sent to this device");
      else setProblem(result.reason ?? "This device did not accept the test.");
      // The gateway and the browser have just let go of a gone subscription: the switch shows it.
      if (result.removed) await refresh();
    } finally {
      setBusy(false);
    }
  };
  if (!status) return <div role="status" className="grid h-32 place-items-center"><Spinner /></div>;
  const permission = status.permission === "granted" ? "Allowed" : status.permission === "denied" ? "Blocked" : status.permission === "default" ? "Not asked yet" : "Not available";
  const blocker = pushBlocker(status);
  return (
    <>
      <p className="mb-5 text-[13px] leading-6 text-muted">Push reaches this browser or installed app when Threebot is closed. Each Bot has its own Notifications switch in Details.</p>
      {blocker && <div role="status" className="mb-5 rounded-xl bg-active p-3.5 text-[13px] leading-5 text-muted">{blocker}</div>}
      <Group title="This device">
        <Row title="Push notifications" desc={!status.secure || !status.supported ? "Unavailable on this device." : status.subscribed ? "On for this device." : "Off for this device."}>
          <Switch
            checked={status.subscribed}
            disabled={busy || !status.supported || !status.secure || status.permission === "denied"}
            describedBy={problem ? "push-problem" : undefined}
            onChange={(on) => void (on ? enable() : disable())}
            label="Push notifications on this device"
          />
        </Row>
        <Row title="Permission" desc={status.permission === "denied" ? "Allow notifications for this site in the browser's settings, then come back." : "The browser's permission for this site."}>
          <span className="text-[13px] text-muted">{permission}</span>
        </Row>
        <Row title="Devices" desc="Browsers and installed apps that receive this server's pushes.">
          <span className="text-[13px] text-muted">{devices ?? "—"}</span>
        </Row>
        {status.subscribed && (
          <Row title="Test notification" desc="Check that notifications pop up on this device.">
            <Pill variant="soft" disabled={busy || status.permission !== "granted"} aria-describedby={problem ? "push-problem" : undefined} onClick={() => void test()}>
              Send test
            </Pill>
          </Row>
        )}
      </Group>
      <div id="push-problem" role="alert" aria-live="assertive" className={problem ? "mb-5 rounded-xl bg-danger/10 p-3.5 text-[13px] leading-5 text-danger" : "sr-only"}>
        {problem}
      </div>
      {status.supported && status.secure && !status.subscribed && <p className="text-[12.5px] leading-5 text-muted">If this browser refuses to register, its push service is the problem. Some Chromium browsers (for example Brave) need their push-service setting on; otherwise use Chrome or your phone.</p>}
    </>
  );
}

/** Labs: experimental, opt-in features, each with its own switch. Saved on the server (as `beta`): they change what Bots get. */
const BETA_FEATURES = [
  { key: "projects", title: "Projects board", desc: "A live board of your projects, to-dos, machines and what runs where, kept up to date by you and your Bots." },
  { key: "settleBotThreads", title: "Settle Bot threads in T3 Code", desc: "Keeps T3 Code's sidebar for your own threads. Bot threads, their subagents and their routines are settled once they go quiet; a new message wakes one as usual. Threebot still shows every Bot." },
  { key: "profiles", title: "User profiles", desc: "Separate profiles on this computer, each with its own Bots, rooms, settings and Vault and its own T3 Code environment. Adds a profile switcher to the sidebar. Profiles open only on this device." },
] as const;
/** The other profiles answer at <id>.threebot.localhost; only the default profile turns profiles on or off. */
const onOtherProfile = () => location.hostname.endsWith(".threebot.localhost");

export function BetaPane({ s }: { s: Settings }) {
  const save = useContext(SettingsSave);
  const beta: Settings["beta"] = s.beta ?? { projects: false };
  return (
    <>
      <p className="mb-4 text-[13px] text-muted">Features that are still taking shape. Switching one off hides it from you and your Bots; nothing is deleted.</p>
      <Group>
        {BETA_FEATURES.filter((f) => f.key !== "profiles" || !onOtherProfile()).map((f) => (
          <Row key={f.key} title={<span className="inline-flex items-center gap-2">{f.title}<span className="rounded-full border border-line px-1.5 text-[11px] leading-[18px] text-muted">Labs</span></span>} desc={f.desc}>
            <Switch checked={beta[f.key] === true} onChange={(v) => save({ beta: { ...beta, [f.key]: v } })} label={f.title} />
          </Row>
        ))}
      </Group>
    </>
  );
}

type Environment = { label: string; serverVersion: string; protocol: string };
type EnvironmentState = { kind: "loading" } | { kind: "ready"; value: Environment } | { kind: "error" };

function useEnvironment() {
  const [state, setState] = useState<EnvironmentState>({ kind: "loading" });
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: "loading" });
    t3http<unknown>("/.well-known/t3/environment", { signal: controller.signal }).then((value) => {
      if (!value || typeof value !== "object") throw new Error("Missing computer information");
      const label = "label" in value && typeof value.label === "string" ? value.label : "Server";
      const serverVersion = "serverVersion" in value && typeof value.serverVersion === "string" ? value.serverVersion : "Not reported";
      const protocol = "orchestrationProtocolVersion" in value && (typeof value.orchestrationProtocolVersion === "string" || typeof value.orchestrationProtocolVersion === "number") ? String(value.orchestrationProtocolVersion) : "Not reported";
      if (!controller.signal.aborted) setState({ kind: "ready", value: { label, serverVersion, protocol } });
    }).catch(() => { if (!controller.signal.aborted) setState({ kind: "error" }); });
    return () => controller.abort();
  }, [attempt]);
  return { state, retry: () => retry((n) => n + 1) };
}

function EnvironmentError({ retry }: { retry: () => void }) {
  const t = useT();
  return <div role="alert" className="mb-4 flex flex-wrap items-center gap-3 rounded-xl bg-danger/10 p-3.5 text-[13px] text-danger"><span className="flex-1">{t("settings.computer.loadError")}</span><Pill variant="soft" onClick={retry}>{t("common.retry")}</Pill></div>;
}

/** Machines → This computer: the computer Threebot and T3 Code run on. T3 Code's version is under Updates. */
export function ThisComputer({ s }: { s: Settings }) {
  const t = useT();
  const { state, retry } = useEnvironment();
  const botsRoot = useApp((s) => s.botsRoot);
  const connection = useApp((s) => s.connection);
  return (
    <>
      {state.kind === "error" && <EnvironmentError retry={retry} />}
      <Group title={t("settings.machines.thisComputer")}>
        <Row title={state.kind === "ready" ? state.value.label : "Server"} desc={t("settings.computer.serverDesc")}>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <HostResourcesBadge />
            <span className={clsx("shrink-0 rounded-full px-2.5 py-1 text-[12px]", connection === "open" ? "bg-success/15 text-success" : "bg-attention/15 text-attention")}>
              {connection === "open" ? t("common.connected") : connection === "connecting" ? "Connecting" : t("common.disconnected")}
            </span>
          </div>
        </Row>
        <Row title={t("settings.computer.botsFolder")} desc={botsRoot || t("common.notReported")} />
      </Group>
      <RemoteDesktop desktop={s.desktop ?? null} />
    </>
  );
}

/** A desktop the Bots share (for example noVNC), shown in the Computer view instead of T3's browser. */
function RemoteDesktop({ desktop }: { desktop: Settings["desktop"] }) {
  const t = useT();
  const save = useContext(SettingsSave);
  const [url, setUrl] = useState(desktop?.url ?? "");
  const [howTo, setHowTo] = useState(desktop?.howTo ?? "");
  useEffect(() => { setUrl(desktop?.url ?? ""); setHowTo(desktop?.howTo ?? ""); }, [desktop?.url, desktop?.howTo]);
  const changed = url.trim() !== (desktop?.url ?? "") || howTo.trim() !== (desktop?.howTo ?? "");
  return (
    <Group title={t("settings.computer.remoteDesktopTitle")}>
      <div className="space-y-3 px-4 py-3.5 text-[13px]">
        <p className="text-muted">{t("settings.computer.remoteDesktopDesc")}</p>
        <input aria-label="Remote desktop address" type="url" inputMode="url" autoComplete="off" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://my-server.ts.net:6080/vnc.html?autoconnect=1&resize=scale" className="h-9 w-full rounded-lg border border-line bg-elevated px-2.5 outline-none" />
        <textarea aria-label="How Bots drive the remote desktop" value={howTo} onChange={(e) => setHowTo(e.target.value)} rows={4} placeholder="How Bots drive it, e.g. Chrome over CDP at http://127.0.0.1:9333; other apps with DISPLAY=:20 xdotool and scrot." className="w-full rounded-lg border border-line bg-elevated px-2.5 py-2 outline-none" />
        <div className="flex gap-2">
          <Pill variant="soft" disabled={!url.trim() || !changed} onClick={() => void save({ desktop: { url: url.trim(), howTo: howTo.trim() } })}>{t("common.save")}</Pill>
          {desktop && <Pill variant="soft" onClick={() => void save({ desktop: null })}>{t("settings.computer.useT3Browser")}</Pill>}
        </div>
      </div>
    </Group>
  );
}

export function T3Version() {
  const { state, retry } = useEnvironment();
  return (
    <>
      {state.kind === "error" && <EnvironmentError retry={retry} />}
      <Row title="T3 Code" desc={state.kind === "loading" ? "Loading…" : state.kind === "ready" ? `Server ${state.value.serverVersion} · protocol ${state.value.protocol}` : "Unavailable"}>
        <BotIcon size={15} className="shrink-0 text-muted" />
      </Row>
    </>
  );
}
