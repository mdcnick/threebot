// Lightweight voice settings, speech-recognition feature check, and microphone permission helper.
// Kept separate from `voiceChat.ts` so `VoiceSession` and TTS helpers stay inside the lazy VoiceDock chunk.

type RecognitionResult = { isFinal: boolean; 0: { transcript: string } };
export type RecognitionLike = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: { results: ArrayLike<RecognitionResult> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  abort: () => void;
};

/**
 * Speech recognition doesn't reliably prompt for the microphone on Android, so
 * ask directly from the tap. Returns what went wrong, or null when it can proceed.
 */
export async function requestMicrophone() {
  const devices = navigator.mediaDevices;
  if (!devices?.getUserMedia) return null;
  try {
    const stream = await devices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    return null;
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    const message = error instanceof Error ? error.message : String(error);
    // The browser's own reason is what separates a system block from a site block.
    const state = await navigator.permissions?.query({ name: "microphone" as PermissionName }).then((status) => status.state, () => "unknown") ?? "unknown";
    const detail = `(${name || "Error"}: ${message}; site permission: ${state})`;
    if (name === "NotAllowedError" || name === "SecurityError") {
      if (/system/i.test(message)) return `Your phone is blocking the microphone for this browser. ${detail}`;
      if (state === "denied") return `The browser has blocked the microphone for this site. Open the site's settings from the address bar and allow or reset Microphone. ${detail}`;
      return `Microphone access is blocked and the browser gave no prompt. ${detail}`;
    }
    if (name === "NotFoundError") return `No microphone was found on this device. ${detail}`;
    return `Couldn't start the microphone. ${detail}`;
  }
}

export function browserRecognition(): (() => RecognitionLike) | null {
  const scope = window as unknown as Record<string, (new () => RecognitionLike) | undefined>;
  const Recognition = scope.SpeechRecognition ?? scope.webkitSpeechRecognition;
  return Recognition ? () => new Recognition() : null;
}

export const VOICE_SETTINGS_KEY = "bot.voice";
export const VOICE_SETTINGS_EVENT = "bot-voice-settings-changed";
/** `t3`: dictate through T3 Code even when the browser can recognise speech. */
export type VoiceSettings = { voice: string | null; rate: number; lang: string; t3: boolean };

/** The browser's language. A saved language only overrides it. */
export function defaultVoiceLang(): string {
  return (typeof navigator !== "undefined" && navigator.language) || "en-US";
}
/** The language to listen and speak in: the saved one, or the browser's. */
export const voiceLang = (settings: Pick<VoiceSettings, "lang">) => settings.lang || defaultVoiceLang();

export function readVoiceSettings(): VoiceSettings {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(VOICE_SETTINGS_KEY) ?? "null");
    if (value && typeof value === "object") {
      const { voice, rate, lang, t3 } = value as Partial<VoiceSettings>;
      return {
        voice: typeof voice === "string" ? voice : null,
        rate: typeof rate === "number" && rate >= 0.5 && rate <= 2 ? rate : 1,
        lang: typeof lang === "string" ? lang : "",
        t3: t3 === true,
      };
    }
  } catch { /* Storage may be unavailable or hold an older value. */ }
  return { voice: null, rate: 1, lang: "", t3: false };
}

export function saveVoiceSettings(patch: Partial<VoiceSettings>): VoiceSettings {
  const current = readVoiceSettings();
  const next: VoiceSettings = { ...current, ...patch };
  try {
    localStorage.setItem(VOICE_SETTINGS_KEY, JSON.stringify(next));
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(VOICE_SETTINGS_EVENT, { detail: next }));
    }
  } catch { /* Storage may be unavailable */ }
  return next;
}

type VoiceLike = { voiceURI: string; lang: string; default: boolean };
/** The saved voice, else the browser's default voice when it speaks the language, else one for the
 * same region (en-GB, not the first English voice listed), else any for the same language. */
export function pickVoice<T extends VoiceLike>(voices: readonly T[], saved: string | null, lang: string): T | null {
  const tag = (value: string) => value.replace("_", "-").toLowerCase();
  const want = tag(lang);
  const base = want.split("-")[0];
  const sameBase = (voice: T) => tag(voice.lang).split("-")[0] === base;
  return voices.find((voice) => voice.voiceURI === saved)
    ?? voices.find((voice) => voice.default && sameBase(voice) && (tag(voice.lang) === want || !want.includes("-")))
    ?? voices.find((voice) => tag(voice.lang) === want)
    ?? voices.find(sameBase)
    ?? null;
}
