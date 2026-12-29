import { useT } from "../i18n";
import { APPLE, shortcutLabel } from "../lib/commandPalette";
import { useGlobalShortcutsActive } from "../lib/shortcuts";
import { openDialog, openSettingsPane } from "../store";
import { Modal } from "./ui";

function Group({ title, rows }: { title: string; rows: [string, string][] }) {
  return (
    <section>
      <h3 className="mb-1 text-xs font-semibold text-muted">{title}</h3>
      <dl className="divide-y divide-line">
        {rows.map(([label, keys]) => (
          <div className="flex items-center justify-between gap-3 py-1.5 text-[13px]" key={keys}>
            <dt>{label}</dt>
            <dd className="flex shrink-0 gap-1">
              {keys.split(" ").map(key => (
                <kbd className="rounded-md border border-line bg-chat px-1.5 py-0.5 font-sans text-xs font-medium tabular-nums" key={key}>
                  {key.startsWith("mod+") ? shortcutLabel(key, APPLE) : key}
                </kbd>
              ))}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function KeyboardShortcutsDialog() {
  const t = useT();
  const active = useGlobalShortcutsActive();
  return (
    <Modal title={t("settings.general.keyboardShortcuts")} onClose={() => openDialog(null)} className="w-[460px] max-w-full">
      <div className="space-y-4 p-4">
        {!active && (
          <p className="rounded-lg bg-chat px-3 py-2 text-xs text-muted">
            {t("shortcuts.inactive")}{" "}
            <button type="button" className="text-fg underline underline-offset-2" onClick={() => openSettingsPane("general")}>
              {t("settings.title")} → {t("settings.pane.general")}
            </button>
          </p>
        )}
        <Group title={t("shortcuts.navigation")} rows={[
          [t("shortcuts.palette"), "mod+k"],
          [t("nav.work"), "mod+i"],
          [t("settings.title"), "mod+,"],
          [t("nav.newBot"), "mod+n"],
          [t("nav.commandPalette.actionToggleSidebar"), "mod+b"],
          [t("shortcuts.details"), "mod+alt+b"],
          [t("shortcuts.focus"), "mod+shift+f"],
          [t("shortcuts.jump"), "mod+1–9"],
          [t("settings.general.keyboardShortcuts"), "mod+/"],
        ]} />
        <Group title={t("shortcuts.lists")} rows={[
          [t("shortcuts.move"), "↑ ↓"],
          [t("nav.work"), "j k"],
          [t("shortcuts.commands"), ">"],
          [t("shortcuts.select"), "Enter"],
          [t("common.close"), "Esc"],
        ]} />
      </div>
    </Modal>
  );
}
