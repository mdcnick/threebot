import { useEffect, useState } from "react";
import { toast } from "../store";
import { browserRecognition, defaultVoiceLang, readVoiceSettings, VOICE_SETTINGS_EVENT, type VoiceSettings } from "../lib/voicePrefs";

// What the composer and Settings need from voice chat, apart from the dock, which loads on its first call.
/** The saved voice settings, kept current when they change in another view or tab. */
export function useVoiceSettings(): VoiceSettings {
  const [settings, setSettings] = useState<VoiceSettings>(readVoiceSettings);
  useEffect(() => {
    const onSettings = () => setSettings(readVoiceSettings());
    window.addEventListener(VOICE_SETTINGS_EVENT, onSettings);
    window.addEventListener("storage", onSettings);
    return () => {
      window.removeEventListener(VOICE_SETTINGS_EVENT, onSettings);
      window.removeEventListener("storage", onSettings);
    };
  }, []);
  return settings;
}
/** "" follows the browser's language. */
export const voiceLanguageOptions = () => [["", `Browser default (${defaultVoiceLang()})`] as const, ...VOICE_LANGUAGES.map((l) => [l.code, l.label] as const)];
export const VOICE_LANGUAGES = [
  { code: "es-419", label: "Español (Latinoamérica)" },
  { code: "es-ES", label: "Español (España)" },
  { code: "en-US", label: "English (US)" },
  { code: "en-GB", label: "English (UK)" },
];

export function voiceChatSupported() {
  if (browserRecognition() && "speechSynthesis" in window) return true;
  toast("Voice chat isn't available in this browser");
  return false;
}
