import { useEffect, useRef, useState } from "react";
import { Mic, MicOff, Settings, X } from "lucide-react";
import { ActivityAvatar, useReportLocalActivity } from "./ActivityAvatar";
import type { LocalActivity } from "../lib/avatarActivity";
import { recordVoiceCall, sendMessage } from "../store";
import { useVoiceSettings, voiceLanguageOptions } from "./voiceSettings";
import { browserRecognition, browserSpeak, saveVoiceSettings, VoiceSession, voiceLang, type VoiceObservation, type VoiceSettings, type VoiceState } from "../lib/voiceChat";
import type { Bot } from "../lib/types";
import { useT, type MessageKey } from "../i18n";
import "./VoiceDock.css";

const VOICE_ACTIVITY: Partial<Record<VoiceState["phase"], LocalActivity>> = { listening: "voice-listening", sending: "voice-sending", thinking: "voice-thinking", speaking: "voice-speaking" };

const STATUS_KEY: Record<VoiceState["phase"], MessageKey> = {
  listening: "chat.voice.statusListening",
  sending: "chat.voice.statusSending",
  thinking: "chat.voice.statusThinking",
  speaking: "chat.voice.statusSpeaking",
  muted: "chat.voice.statusMuted",
  ended: "chat.voice.statusEnded",
  error: "chat.voice.statusError",
};
const SPEEDS = [0.8, 1, 1.25, 1.5];

export function VoiceDock({ bot, threadId, observation, onEnd }: { bot: Bot; threadId: string; observation: VoiceObservation; onEnd: () => void }) {
  const t = useT();
  const [state, setState] = useState<VoiceState>({ phase: "listening", muted: false, heard: "", error: null });
  const [panel, setPanel] = useState(false);
  const settings = useVoiceSettings();
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const session = useRef<VoiceSession | null>(null);
  const latest = useRef(observation);
  latest.current = observation;

  useEffect(() => {
    const createRecognition = browserRecognition();
    if (!createRecognition) return;
    const call = new VoiceSession({
      createRecognition,
      speak: (text, done) => browserSpeak(() => settingsRef.current, text, done),
      send: (text) => sendMessage(bot.slug, text, [], threadId),
      onChange: setState,
      lang: voiceLang(settingsRef.current),
    });
    session.current = call;
    call.start(latest.current.replyId);
    return () => {
      session.current = null;
      const seconds = call.end();
      if (call.spoke && seconds >= 1) recordVoiceCall(threadId, seconds).catch(() => {});
    };
  }, [bot.slug, threadId]);
  useEffect(() => { session.current?.observe(observation); }, [observation]);
  // Follows a language chosen here, in Settings, or in another tab.
  const lang = voiceLang(settings);
  useEffect(() => { session.current?.setLang(lang); }, [lang]);
  useEffect(() => {
    const synth = window.speechSynthesis;
    if (!synth) return;
    const load = () => setVoices(synth.getVoices());
    load();
    synth.addEventListener("voiceschanged", load);
    return () => synth.removeEventListener("voiceschanged", load);
  }, []);

  const change = (patch: Partial<VoiceSettings>) => {
    const next = saveVoiceSettings(patch);
    settingsRef.current = next;
  };
  const language = lang.split("-")[0].toLowerCase();
  const choices = voices.filter((voice) => voice.lang.toLowerCase().startsWith(language) || voice.voiceURI === settings.voice);
  useReportLocalActivity(threadId, VOICE_ACTIVITY[state.phase] ?? null);
  const statusText = t(STATUS_KEY[state.phase]);

  return <div className="voice-dock" data-phase={state.phase} role="group" aria-label={t("chat.voice.callAria", { bot: bot.name })}>
    <div className="voice-dock-bar">
      <ActivityAvatar threadId={threadId} status={null} shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={34} />
      <button type="button" className="voice-dock-wave" aria-label={statusText} disabled={state.phase !== "speaking"} onClick={() => session.current?.skip()}>
        {Array.from({ length: 20 }, (_, index) => <span key={index} style={{ animationDelay: `${index * 45}ms` }} aria-hidden="true" />)}
      </button>
      <button type="button" className="voice-dock-button" aria-label={t("chat.voice.showSettings")} aria-expanded={panel} onClick={() => setPanel((open) => !open)}><Settings size={20} aria-hidden="true" /></button>
      <button type="button" className="voice-dock-button" aria-label={state.muted ? t("chat.voice.unmute") : t("chat.voice.mute")} aria-pressed={state.muted} onClick={() => session.current?.toggleMute()}>{state.muted ? <MicOff size={20} aria-hidden="true" /> : <Mic size={20} aria-hidden="true" />}</button>
      <button type="button" className="voice-dock-hangup" aria-label={t("chat.voice.hangUp")} onClick={onEnd}><X size={22} aria-hidden="true" /></button>
    </div>
    <span className="sr-only" role="status">{state.error ?? statusText}</span>
    {(state.heard || state.error) && <p className="voice-dock-heard" data-error={!!state.error}>{state.error ?? state.heard}</p>}
    {panel && <div className="voice-dock-panel">
      <label>{t("chat.voice.language")}<select value={settings.lang} onChange={(event) => change({ lang: event.target.value, voice: null })}>{voiceLanguageOptions().map(([code, label]) => <option key={code} value={code}>{label}</option>)}</select></label>
      <label>{t("chat.voice.voice")}<select value={settings.voice ?? ""} onChange={(event) => change({ voice: event.target.value || null })}><option value="">{t("chat.voice.defaultVoice", { lang })}</option>{choices.map((voice) => <option key={voice.voiceURI} value={voice.voiceURI}>{voice.name}</option>)}</select></label>
      <div role="group" aria-label={t("chat.voice.speed")}>{SPEEDS.map((rate) => <button key={rate} type="button" aria-pressed={settings.rate === rate} onClick={() => change({ rate })}>{rate}×</button>)}</div>
    </div>}
    <span className="voice-dock-handle" aria-hidden="true" />
  </div>;
}
