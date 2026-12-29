import { useContext } from "react";
import { setKeyboardShortcutsMode, useKeyboardShortcutsMode, type KeyboardShortcutsMode } from "../../lib/shortcuts";
import { LOCALE_LIST, useLocale, useT } from "../../i18n";
import { GithubFeedbackSettings, ReportBugLink } from "../FeedbackSettings";
import { Group, Row, Select } from "../SettingsParts";
import { UsageStatsPane } from "../UsageStats";
import { SettingsSave } from "./SettingsContext";
import type { Settings } from "../../lib/types";

export function GeneralPane({ s }: { s: Settings }) {
  const t = useT();
  const save = useContext(SettingsSave);
  const { locale, setLocale } = useLocale();
  const shortcutsMode = useKeyboardShortcutsMode();
  const knownTimezones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  const tzs = [...new Set([s.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone, "UTC", ...knownTimezones])].filter(Boolean);
  const languageOptions = LOCALE_LIST.map((item): [string, string] => [
    item.code,
    item.nativeName === item.englishName ? item.nativeName : `${item.nativeName} (${item.englishName})`,
  ]);
  const shortcutOptions: readonly (readonly [KeyboardShortcutsMode, string])[] = [
    ["auto", t("settings.general.keyboardShortcutsAuto")],
    ["always", t("settings.general.keyboardShortcutsAlways")],
    ["off", t("settings.general.keyboardShortcutsOff")],
  ];
  const changeLocale = (next: string) => {
    setLocale(next);
    void save({ locale: next }).catch(() => { /* Local preference is already persisted in localStorage. */ });
  };
  return (
    <>
      <Group>
        <Row title={t("settings.language.title")} desc={t("settings.language.desc")}>
          <Select label={t("settings.language.title")} value={locale} onChange={changeLocale} options={languageOptions} />
        </Row>
        <Row title={t("settings.timezone.title")} desc={t("settings.timezone.desc")}>
          <Select label={t("settings.timezone.title")} value={s.timezone || ""} onChange={(v) => save({ timezone: v })} options={[["", t("settings.timezone.computerDefault")], ...tzs.map((z): [string, string] => [z, z])]} />
        </Row>
        <Row title={t("settings.general.keyboardShortcuts")} desc={t("settings.general.keyboardShortcutsDesc")}>
          <Select label={t("settings.general.keyboardShortcuts")} value={shortcutsMode} onChange={setKeyboardShortcutsMode} options={shortcutOptions} />
        </Row>
      </Group>
      <Group title={t("feedback.settings.group")}>
        <GithubFeedbackSettings
          mode={s.githubFeedback ?? "ask"}
          onChange={(githubFeedback) => void save({ githubFeedback })}
        />
      </Group>
      <UsageStatsPane title={t("settings.general.privacyTitle")} />
      <p className="pl-3.5 text-[12.5px] text-muted">
        <ReportBugLink label={t("settings.general.reportBug")} />
      </p>
    </>
  );
}
