import { useId, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import clsx from "clsx";
import { Check, Download, Search, Trash2, Upload } from "lucide-react";
import { isAdaptiveImportedTheme, type ImportedTheme, type ThemePreferences } from "../../../shared/theme-preferences.mts";
import { isThreebotThemePackage, parseCustomThemePackage } from "../lib/customThemePackage";
import {
  CURATED_OPENVSX_THEMES,
  installOpenVsxTheme,
  searchCuratedOpenVsxThemes,
  searchOpenVsxThemes,
  type OpenVsxCatalogItem,
} from "../lib/openVsxThemes";
import { resolveImportedThemeVariables } from "../lib/themeEngine";
import { parseJsonc, parseVsCodeTheme } from "../lib/vscodeThemeImport";
import { useT } from "../i18n";
import { IconButton, Modal, Pill, Spinner } from "./ui";

type Commit = (updater: (current: ThemePreferences) => ThemePreferences) => void;
type Tab = "openvsx" | "file" | "installed";

/** Adds or replaces imported themes by id and makes `active` the selected color theme. */
function withImported(current: ThemePreferences, themes: readonly ImportedTheme[], active: ImportedTheme): ThemePreferences {
  const merged = [...current.importedThemes];
  for (const theme of themes) {
    const index = merged.findIndex((existing) => existing.id === theme.id);
    if (index >= 0) merged[index] = theme;
    else merged.push(theme);
  }
  return {
    ...current,
    themeSource: active.source ?? "vscode",
    activeThemeId: active.id,
    appearance: isAdaptiveImportedTheme(active) ? current.appearance : active.type,
    importedThemes: merged,
    matchT3Theme: false,
  };
}

/** Browse Open VSX, import a VS Code theme file, and manage installed themes — kept out of the Appearance pane. */
export function ThemeLibraryDialog({
  prefs,
  commit,
  fetchImpl,
  onClose,
}: {
  prefs: ThemePreferences;
  commit: Commit;
  fetchImpl?: typeof fetch;
  onClose: () => void;
}) {
  const t = useT();
  const [tab, setTab] = useState<Tab>("openvsx");
  const tabsId = useId();
  const tabs: readonly { id: Tab; label: string }[] = [
    { id: "openvsx", label: t("settings.appearance.tabOpenVsx") },
    { id: "file", label: t("settings.appearance.tabFile") },
    { id: "installed", label: t("settings.appearance.tabInstalled", { count: prefs.importedThemes.length }) },
  ];
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = (index + step + tabs.length) % tabs.length;
    setTab(tabs[next].id);
    tabRefs.current[next]?.focus();
  };

  return (
    <Modal onClose={onClose} title={t("settings.appearance.themesTitle")} className="theme-library-modal h-[min(600px,88dvh)] w-[min(560px,94vw)]">
      <div className="theme-library-tabs" role="tablist" aria-label={t("settings.appearance.themesTitle")}>
        {tabs.map((item, index) => (
          <button
            key={item.id}
            ref={(el) => { tabRefs.current[index] = el; }}
            type="button"
            role="tab"
            id={`${tabsId}-${item.id}-tab`}
            aria-controls={`${tabsId}-${item.id}-panel`}
            aria-selected={tab === item.id}
            tabIndex={tab === item.id ? 0 : -1}
            onClick={() => setTab(item.id)}
            onKeyDown={(event) => onTabKey(event, index)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {/* Every tab's panel exists (inactive ones hidden) so each tab's aria-controls resolves. */}
      {tabs.map((item) => (
        <div
          key={item.id}
          className="theme-library-panel"
          role="tabpanel"
          id={`${tabsId}-${item.id}-panel`}
          aria-labelledby={`${tabsId}-${item.id}-tab`}
          hidden={tab !== item.id}
        >
          {tab === item.id && item.id === "openvsx" && <OpenVsxBrowser prefs={prefs} commit={commit} fetchImpl={fetchImpl} />}
          {tab === item.id && item.id === "file" && <VsCodeImport commit={commit} />}
          {tab === item.id && item.id === "installed" && <InstalledThemes prefs={prefs} commit={commit} />}
        </div>
      ))}
    </Modal>
  );
}

function ThemeSwatch({ bg, accent }: { bg: string; accent: string }) {
  return (
    <span className="theme-swatch" style={{ background: bg }} aria-hidden="true">
      <span style={{ background: accent }} />
    </span>
  );
}

function OpenVsxBrowser({ prefs, commit, fetchImpl }: { prefs: ThemePreferences; commit: Commit; fetchImpl?: typeof fetch }) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [catalog, setCatalog] = useState<OpenVsxCatalogItem[]>(() => [...CURATED_OPENVSX_THEMES]);
  const [searching, setSearching] = useState(false);
  const [offline, setOffline] = useState(false);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [installError, setInstallError] = useState("");

  const search = async () => {
    setSearching(true);
    try {
      const result = await searchOpenVsxThemes(query, { fetchImpl });
      setCatalog(result.items);
      setOffline(result.offline);
    } finally {
      setSearching(false);
    }
  };

  const install = async (item: OpenVsxCatalogItem) => {
    setInstallingId(item.id);
    setInstallError("");
    try {
      const { themes } = await installOpenVsxTheme(item, { fetchImpl, preferOffline: item.curated && offline });
      const primary = themes[0];
      if (primary) commit((current) => withImported(current, themes, primary));
    } catch (error) {
      setInstallError(error instanceof Error && error.message ? error.message : t("settings.appearance.installFailed"));
    } finally {
      setInstallingId(null);
    }
  };

  return (
    <div className="space-y-3">
      <form
        className="flex items-center gap-2"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          void search();
        }}
      >
        <label className="theme-library-search">
          <Search size={14} className="shrink-0 text-muted" aria-hidden="true" />
          <input
            type="search"
            aria-label={t("settings.appearance.searchThemes")}
            value={query}
            onChange={(event) => {
              const value = event.target.value;
              setQuery(value);
              setCatalog(value.trim() ? searchCuratedOpenVsxThemes(value) : [...CURATED_OPENVSX_THEMES]);
            }}
            placeholder={t("settings.appearance.searchPlaceholder")}
          />
        </label>
        <Pill type="submit" variant="soft" disabled={searching}>
          {searching ? <Spinner size={13} /> : null}
          <span>{t("common.search")}</span>
        </Pill>
      </form>
      {offline && <p role="status" className="text-[12.5px] text-muted">{t("settings.appearance.offlineCatalog")}</p>}
      {installError && <p role="alert" className="text-[12.5px] text-danger">{installError}</p>}
      <ul className="theme-library-list" data-testid="openvsx-theme-list">
        {catalog.map((item) => {
          const installed = prefs.importedThemes.some(
            (theme) => theme.id === item.id || (theme.extensionId && theme.extensionId === item.extensionId && theme.name === item.displayName),
          );
          const active = prefs.activeThemeId === item.id;
          const busy = installingId === item.id;
          return (
            <li key={item.id}>
              <ThemeSwatch bg={item.preview.bg} accent={item.preview.accent} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13.5px] text-fg">{item.displayName}</div>
                <div className="truncate text-[12px] text-muted">
                  {item.type === "light" ? t("settings.appearance.themeLight") : t("settings.appearance.themeDark")} · {item.extensionId}
                </div>
              </div>
              <Pill
                variant={active ? "ghost" : "soft"}
                disabled={busy || active}
                onClick={() => void install(item)}
                aria-label={t("settings.appearance.installTheme", { name: item.displayName })}
              >
                {busy ? <Spinner size={12} /> : active ? <Check size={13} aria-hidden="true" /> : installed ? null : <Download size={13} aria-hidden="true" />}
                <span>
                  {active ? t("settings.appearance.active") : installed ? t("settings.appearance.apply") : t("settings.appearance.install")}
                </span>
              </Pill>
            </li>
          );
        })}
        {catalog.length === 0 && <li className="theme-library-empty">{t("settings.appearance.noThemes")}</li>}
      </ul>
    </div>
  );
}

function VsCodeImport({ commit }: { commit: Commit }) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const [dragActive, setDragActive] = useState(false);
  const [error, setError] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);
  const [success, setSuccess] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const pasteId = useId();

  const importText = (raw: string, fileName?: string) => {
    setError("");
    setWarnings([]);
    setSuccess("");
    if (!raw.trim()) {
      setError(t("settings.appearance.importEmpty"));
      return;
    }
    try {
      const inferredName = fileName?.replace(/\.(?:threebot-theme\.json|color-theme\.json|jsonc?)$/i, "").trim();
      const parsed = parseJsonc<unknown>(raw);
      const { theme, warnings: notes } = isThreebotThemePackage(parsed)
        ? parseCustomThemePackage(parsed as Record<string, unknown>, { name: inferredName || undefined })
        : parseVsCodeTheme(raw, { name: inferredName || undefined, source: "vscode" });
      commit((current) => withImported(current, [theme], theme));
      setWarnings(notes);
      setSuccess(t("settings.appearance.imported", { name: theme.name }));
      setDraft("");
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : t("settings.appearance.importFailed"));
    }
  };

  const readFile = async (file: File | null | undefined) => {
    if (!file) return;
    try {
      importText(await file.text(), file.name);
    } catch {
      setError(t("settings.appearance.importFailed"));
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    const file = event.dataTransfer.files?.[0];
    if (file) void readFile(file);
    else {
      const text = event.dataTransfer.getData("text/plain");
      if (text) importText(text);
    }
  };

  return (
    <div className="space-y-3">
      <div
        className={clsx("theme-library-drop", dragActive && "is-active")}
        data-drag-active={dragActive ? "true" : "false"}
        onDragOver={(event) => {
          event.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={onDrop}
      >
        <Upload size={18} className="text-muted" aria-hidden="true" />
        <p className="text-[13px] text-muted">{t("settings.appearance.dropFile")}</p>
        <input
          ref={fileInput}
          type="file"
          accept=".json,.jsonc,application/json"
          className="sr-only"
          tabIndex={-1}
          aria-label={t("settings.appearance.uploadThemeFile")}
          onChange={(event) => {
            void readFile(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
        <Pill variant="soft" onClick={() => fileInput.current?.click()}>
          {t("settings.appearance.chooseFile")}
        </Pill>
      </div>
      <div>
        <label htmlFor={pasteId} className="mb-1.5 block text-[12.5px] text-muted">
          {t("settings.appearance.pasteJson")}
        </label>
        <textarea
          id={pasteId}
          aria-label={t("settings.appearance.pasteJson")}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          rows={5}
          spellCheck={false}
          placeholder={'{\n  "name": "My Theme",\n  "type": "dark",\n  "colors": { "editor.background": "#1a1b26" }\n}'}
          className="settings-input w-full resize-y py-2 font-mono text-[12px]"
        />
        <div className="mt-2 flex justify-end">
          <Pill variant="primary" disabled={!draft.trim()} onClick={() => importText(draft)}>
            {t("settings.appearance.importJson")}
          </Pill>
        </div>
      </div>
      {error && <p role="alert" className="text-[12.5px] text-danger">{error}</p>}
      {success && <p role="status" className="text-[12.5px] text-success">{success}</p>}
      {warnings.length > 0 && (
        <ul className="space-y-1 rounded-xl border border-line px-3 py-2 text-[12px] text-muted">
          {warnings.map((warning, index) => <li key={index}>{warning}</li>)}
        </ul>
      )}
    </div>
  );
}

function InstalledThemes({ prefs, commit }: { prefs: ThemePreferences; commit: Commit }) {
  const t = useT();
  if (prefs.importedThemes.length === 0) {
    return <p className="theme-library-empty">{t("settings.appearance.noInstalled")}</p>;
  }
  const isDarkPreview =
    prefs.appearance === "dark" ||
    (prefs.appearance === "system" && typeof document !== "undefined" && document.documentElement.classList.contains("dark"));
  const select = (theme: ImportedTheme) =>
    commit((current) => ({
      ...current,
      themeSource: theme.source ?? "vscode",
      activeThemeId: theme.id,
      appearance: isAdaptiveImportedTheme(theme) ? current.appearance : theme.type,
      matchT3Theme: false,
    }));
  const remove = (id: string) =>
    commit((current) => ({
      ...current,
      importedThemes: current.importedThemes.filter((theme) => theme.id !== id),
      ...(current.activeThemeId === id ? { themeSource: "builtin" as const, activeThemeId: "amoled" } : {}),
    }));
  return (
    <ul className="theme-library-list">
      {prefs.importedThemes.map((theme) => {
        const active = prefs.activeThemeId === theme.id;
        const adaptive = isAdaptiveImportedTheme(theme);
        const vars = resolveImportedThemeVariables(theme, isDarkPreview);
        const modeLabel = adaptive
          ? t("settings.appearance.themeAdaptive")
          : theme.type === "light"
            ? t("settings.appearance.themeLight")
            : t("settings.appearance.themeDark");
        const sourceLabel =
          theme.source === "openvsx"
            ? t("settings.appearance.tabOpenVsx")
            : theme.source === "custom"
              ? t("settings.appearance.sourceCustom")
              : t("settings.appearance.sourceVsCode");
        return (
          <li key={theme.id}>
            <ThemeSwatch bg={vars["--bg-app"] ?? "#18181b"} accent={vars["--accent"] ?? "#60a5fa"} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13.5px] text-fg">{theme.name}</div>
              <div className="truncate text-[12px] text-muted">
                {modeLabel} · {sourceLabel}
              </div>
            </div>
            <Pill variant={active ? "ghost" : "soft"} disabled={active} onClick={() => select(theme)}>
              {active && <Check size={13} aria-hidden="true" />}
              <span>{active ? t("settings.appearance.active") : t("settings.appearance.apply")}</span>
            </Pill>
            <IconButton aria-label={t("settings.appearance.removeTheme", { name: theme.name })} onClick={() => remove(theme.id)}>
              <Trash2 size={14} />
            </IconButton>
          </li>
        );
      })}
    </ul>
  );
}
