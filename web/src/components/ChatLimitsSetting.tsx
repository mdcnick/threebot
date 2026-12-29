import { useT } from "../i18n";
import { saveSettings, useApp } from "../store";
import { Switch } from "./ui";

/** Settings → Usage: the limits strip above main chats and on mobile Home (ChatLimits.tsx). */
export function ChatLimitsSetting() {
  const t = useT();
  const on = useApp((s) => s.settings?.showChatLimits === true);
  return (
    <div className="flex items-center gap-3 pt-4">
      <div className="min-w-0 flex-1">
        <div id="chat-limits-setting" className="text-[14px]">{t("settings.usage.showInChats")}</div>
        <p className="text-[12px] text-muted">{t("settings.usage.showInChatsDesc")}</p>
      </div>
      <Switch checked={on} labelledBy="chat-limits-setting" onChange={(showChatLimits) => void saveSettings({ showChatLimits }).catch(() => {})} />
    </div>
  );
}
