import { createContext, useState } from "react";
import { api, signOutTarget } from "../../lib/api";
import { forgetDeviceCopy, toast } from "../../store";
import { useT } from "../../i18n";
import type { Settings } from "../../lib/types";

export type SaveSettings = (patch: Partial<Settings>) => Promise<boolean>;

export const SettingsSave = createContext<SaveSettings>(async () => false);

export function useSignOut() {
  const t = useT();
  const [signingOut, setSigningOut] = useState(false);
  const signOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      const target = await signOutTarget();
      await forgetDeviceCopy();
      await api.logout();
      location.href = target;
    } catch {
      setSigningOut(false);
      toast(t("settings.signOutError"));
    }
  };
  return { signingOut, signOut: () => void signOut() };
}

/** Search keywords per Settings pane so users can jump straight to any control by topic. */
export const PANE_KEYWORDS: Record<string, string> = {
  account: "profile name sign out logout user",
  general: "language locale timezone clock keyboard shortcuts telemetry usage stats privacy bug report github issue feedback theme accent updates version",
  usage: "tokens limits quota billing cost weekly chart providers",
  vault: "passwords logins secrets credentials autofill contacts csv",
  permissions: "approvals auto-review full access run everything rules always ask never ask exceptions chat permissions",
  models: "ai llm providers default backup fallback avatar drawing claude codex gemini",
  bots: "adopt project import zip archive workspace folders hermes openclaw agents migrate migration",
  skills: "shared library slash commands prompts tools",
  machines: "this computer server linked remote desktop novnc vnc coding work handoff pair",
  apps: "connect integrations connectors mcp servers executor plugins oauth import hermes openclaw agents",
  voice: "microphone dictation speech transcription whisper openai gemini t3 language tuning",
  appearance: "theme dark light system palette color grok bot interface style vs code open vsx custom css font typography compact density square corners full screen tool activity",
  notifications: "push alerts browser device bell test",
  access: "remote tailscale cloudflare tunnel qr mobile phone url",
  updates: "version release notes channel nightly stable check update",
  beta: "labs experimental projects board settle threads profiles",
};
