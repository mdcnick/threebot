import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import clsx from "clsx";
import { Bell, Bot as BotIcon, ChevronRight, Download, FlaskConical, Gauge, Globe, LayoutGrid, Library, Mic, Network, Palette, Search, Settings as Gear, Shield, Sparkles, UserRound, Vault, X } from "lucide-react";
import { LOCALE_LIST, useLocale, useT, type MessageKey } from "../i18n";
import { MOBILE_LAYOUT_QUERY } from "../lib/layout";
import type { Settings } from "../lib/types";
import { openDialog, saveSettings, toast, useApp } from "../store";
import { AppsPane } from "./AppsPane";
import { MachinesPane } from "./MachinesPane";
import { MyBrowserSettings } from "./MyBrowser";
import { UpdatesPane } from "./RemoteAccess";
import { useUpdateNotice } from "./updates";
import { RemoteAccessPane } from "./RemoteAccessPane";
import { Group, SettingsLoading } from "./SettingsParts";
import { SkillsView } from "./SkillsView";
import { UsagePanel } from "./UsagePanel";
import { useUsageLowestRemaining } from "./useUsagePeak";
import { ChatLimitsSetting } from "./ChatLimitsSetting";
import { lowestUsageDetailTitle, percentLeftText } from "../lib/usageLabels";
import { VaultPane } from "./Vault";
import { ProviderUsageLimits } from "./ProviderUsageLimits";
import { Modal } from "./ui";
import { GeneralPane } from "./settings/GeneralPane";
import { BotsPane, ModelRows } from "./settings/ModelsBotsPane";
import { PermissionsPane } from "./settings/PermissionsPane";
import { PANE_KEYWORDS, SettingsSave, useSignOut, type SaveSettings } from "./settings/SettingsContext";
import { AccountPane, AppearancePane, BetaPane, NotificationsPane, T3Version, ThisComputer, VoicePane, appearanceSummary } from "./settings/SystemPanes";

type Pane = { id: string; labelKey: MessageKey; icon: React.ReactNode };
/**
 * The one list of Settings panes. Desktop draws it as the sidebar nav and phones as the Settings home,
 * so every pane is reachable on both and each setting lives in exactly one pane.
 */
const PANE_GROUPS: { label: MessageKey | null; panes: Pane[] }[] = [
  { label: null, panes: [
    { id: "account", labelKey: "settings.pane.account", icon: <UserRound size={16} /> },
    { id: "general", labelKey: "settings.pane.general", icon: <Gear size={16} /> },
    { id: "models", labelKey: "settings.pane.models", icon: <Sparkles size={16} /> },
    { id: "usage", labelKey: "settings.pane.usage", icon: <Gauge size={16} /> },
  ] },
  { label: "settings.group.preferences", panes: [
    { id: "appearance", labelKey: "settings.pane.appearance", icon: <Palette size={16} /> },
    { id: "voice", labelKey: "settings.voice.sectionTitle", icon: <Mic size={16} /> },
    { id: "notifications", labelKey: "settings.pane.notifications", icon: <Bell size={16} /> },
  ] },
  { label: "settings.group.tools", panes: [
    { id: "bots", labelKey: "settings.pane.bots", icon: <BotIcon size={16} /> },
    { id: "skills", labelKey: "nav.skills", icon: <Library size={16} /> },
    { id: "apps", labelKey: "settings.pane.apps", icon: <LayoutGrid size={16} /> },
    { id: "machines", labelKey: "settings.pane.machines", icon: <Network size={16} /> },
  ] },
  { label: "settings.group.system", panes: [
    { id: "permissions", labelKey: "settings.pane.permissions", icon: <Shield size={16} /> },
    { id: "vault", labelKey: "settings.pane.vault", icon: <Vault size={16} /> },
    { id: "access", labelKey: "settings.pane.access", icon: <Globe size={16} /> },
    { id: "updates", labelKey: "settings.pane.updates", icon: <Download size={16} /> },
    { id: "beta", labelKey: "settings.pane.labs", icon: <FlaskConical size={16} /> },
  ] },
];
const PANES = PANE_GROUPS.flatMap(group => group.panes);
const groupOf = (id: string) => PANE_GROUPS.findIndex(group => group.panes.some(p => p.id === id));
/** Panes that were folded into others; links elsewhere in the app may still name them. */
const MOVED_PANES: Record<string, string> = { computer: "machines", "usage-stats": "general", timezone: "general", mcp: "apps" };

function matchesPaneQuery(p: Pane, rawQuery: string, t: ReturnType<typeof useT>) {
  const tokens = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const hay = `${p.id} ${t(p.labelKey)} ${p.id === "bots" ? "bot" : ""} ${PANE_KEYWORDS[p.id] ?? ""}`.toLowerCase();
  return tokens.every((tok) => hay.includes(tok));
}

const mobileQuery = () => (typeof window.matchMedia === "function" ? window.matchMedia(MOBILE_LAYOUT_QUERY) : null);
function useMobileLayout() {
  return useSyncExternalStore((changed) => {
    const query = mobileQuery();
    query?.addEventListener("change", changed);
    return () => query?.removeEventListener("change", changed);
  }, () => mobileQuery()?.matches ?? false);
}

export function SettingsDialog() {
  const t = useT();
  const requested = useApp((s) => s.settingsPane);
  const mobile = useMobileLayout();
  // Desktop always has the nav, so it opens on a pane rather than the phone's Settings home.
  const pane = requested === "overview" ? (mobile ? "overview" : "general") : MOVED_PANES[requested] ?? requested;
  const settings = useApp((s) => s.settings);
  const content = useRef<HTMLDivElement>(null);
  const overviewScroll = useRef(0);
  const previousPane = useRef(pane);
  const [navQuery, setNavQuery] = useState("");
  const [expanded, setExpanded] = useState(() => groupOf(pane));
  // Deep links and search reveal the destination. Going back on a phone keeps the open group.
  useLayoutEffect(() => {
    if (pane !== "overview") setExpanded(groupOf(pane));
  }, [pane]);
  const navigatePane = (settingsPane: string) => {
    if (pane === "overview") overviewScroll.current = content.current?.scrollTop ?? 0;
    useApp.setState({ settingsPane });
  };
  useLayoutEffect(() => {
    if (pane === "overview" && previousPane.current !== "overview" && content.current) content.current.scrollTop = overviewScroll.current;
    previousPane.current = pane;
  }, [pane]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const save: SaveSettings = async (patch) => {
    setPending(true);
    setError("");
    try {
      await saveSettings(patch);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : t("settings.saveError");
      setError(message);
      toast(message);
      return false;
    } finally { setPending(false); }
  };
  const paneEntry = PANES.find((p) => p.id === pane);
  const paneTitle = paneEntry ? t(paneEntry.labelKey) : t("settings.title");
  const modalTitle = pane === "overview"
    ? <span className="sr-only">{t("settings.title")}</span>
    : paneTitle;
  const filteredNavPanes = navQuery.trim() ? PANES.filter((p) => matchesPaneQuery(p, navQuery, t)) : null;

  return (
    <SettingsSave.Provider value={save}>
      <Modal
        onClose={() => openDialog(null)}
        title={modalTitle}
        label={paneTitle}
        onBack={mobile && pane !== "overview" ? () => navigatePane("overview") : undefined}
        className={`settings-modal h-[min(640px,88dvh)] w-[min(880px,94vw)] ${pane === "appearance" ? "settings-appearance" : ""}`}
      >
        <div className="relative flex h-full min-h-0 flex-col sm:flex-row">
          {!mobile && (
            <nav aria-label={t("settings.categoriesAria")} className="settings-nav scroll-thin w-[212px] shrink-0 overflow-y-auto border-r border-line p-3">
              <div className="mb-2.5">
                <SettingsSearchInput value={navQuery} onChange={setNavQuery}
                  onSubmitFirst={() => { if (filteredNavPanes?.[0]) navigatePane(filteredNavPanes[0].id); }} />
              </div>
              <PaneList filtered={filteredNavPanes} expanded={expanded} onExpand={setExpanded} render={p => (
                <button key={p.id} onClick={() => navigatePane(p.id)} aria-current={pane === p.id ? "page" : undefined}
                  className={clsx("flex min-h-9 w-full items-center gap-2.5 rounded-[10px] px-2.5 py-1 text-start text-[14px]", pane === p.id ? "bg-active" : "hover:bg-hover")}>
                  <span className="shrink-0 text-muted">{p.icon}</span>{t(p.labelKey)}
                </button>
              )} />
            </nav>
          )}
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            {pending && <div role="status" className="shrink-0 px-4 py-2 text-[13px] text-muted">{t("common.saving")}</div>}
            {error && <div role="alert" className="shrink-0 px-4 py-2 text-[13px] text-danger">{t("settings.saveErrorInline", { error })}</div>}
            <div ref={content} key={pane} className="settings-content scroll-thin min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-5 outline-none sm:px-8 sm:py-6">
              {!settings ? <SettingsLoading /> : <fieldset disabled={pending} className="min-w-0">
                {pane === "overview" && <SettingsHome s={settings} onPane={navigatePane} expanded={expanded} onExpand={setExpanded} query={navQuery} onQuery={setNavQuery} filtered={filteredNavPanes} />}
                {pane === "account" && <AccountPane s={settings} />}
                {pane === "general" && <GeneralPane s={settings} />}
                {pane === "voice" && <VoicePane />}
                {pane === "models" && <><Group><ModelRows s={settings} /></Group><div className="mt-4 empty:hidden"><ProviderUsageLimits /></div></>}
                {pane === "bots" && <BotsPane />}
                {pane === "skills" && <SkillsView mode="overview" />}
                {pane === "machines" && <><ThisComputer s={settings} />{settings.beta?.myBrowser === true && <MyBrowserSettings />}<MachinesPane save={save} /></>}
                {pane === "apps" && <AppsPane />}
                {pane === "permissions" && <PermissionsPane s={settings} />}
                {pane === "notifications" && <NotificationsPane />}
                {pane === "vault" && <VaultPane />}
                {pane === "access" && <RemoteAccessPane />}
                {pane === "updates" && <UpdatesPane t3={<T3Version />} />}
                {pane === "beta" && <BetaPane s={settings} />}
                {pane === "usage" && <><ChatLimitsSetting /><UsagePanel /></>}
                {pane === "appearance" && <AppearancePane s={settings} />}
              </fieldset>}
            </div>
          </div>
        </div>
      </Modal>
    </SettingsSave.Provider>
  );
}

function SettingsSearchInput({
  value,
  onChange,
  onSubmitFirst,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmitFirst?: () => void;
}) {
  const t = useT();
  const search = useRef<HTMLInputElement>(null);
  return (
    <div className="settings-search flex h-9 items-center gap-2 rounded-[10px] border border-line bg-card/70 px-2.5 text-[13.5px] text-muted focus-within:border-line-strong focus-within:text-fg">
      <Search size={14} className="shrink-0" aria-hidden="true" />
      <input
        ref={search}
        type="search"
        aria-label={t("settings.search.label")}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && value) {
            e.stopPropagation();
            onChange("");
          } else if (e.key === "Enter" && value.trim()) {
            e.preventDefault();
            onSubmitFirst?.();
          }
        }}
        placeholder={t("settings.search.label") + "…"}
        className="min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-faint"
      />
      {value && (
        <button
          type="button"
          aria-label={t("common.clearSearch")}
          onClick={() => { onChange(""); search.current?.focus(); }}
          className="settings-search-clear -me-1 grid size-6 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg"
        >
          <X size={14} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

type PaneListState = { expanded: number; onExpand: (index: number) => void; filtered: Pane[] | null };

function PaneList({ expanded, onExpand, filtered, render, mobile }: PaneListState & {
  render: (pane: Pane) => React.ReactNode; mobile?: boolean;
}) {
  const t = useT();
  if (filtered) return filtered.length ? filtered.map(render)
    : <p role="status" className="px-2 py-6 text-center text-[13px] text-muted">{t("settings.search.noMatch")}</p>;
  return PANE_GROUPS.map(({ label, panes }, index) => {
    const open = !label || index === expanded;
    return (
      <div key={index} className={clsx(!label && "mb-2 border-b border-line pb-2", mobile && "bg-card")}>
        {label && (
          <button type="button" aria-expanded={open} onClick={() => onExpand(open ? -1 : index)}
            className={clsx("flex w-full items-center justify-between gap-1 text-start hover:bg-hover", mobile ? "min-h-12 px-5 py-2 text-[14.5px]" : "min-h-10 rounded-[10px] px-2.5 py-1 text-[13.5px] font-medium")}>
            {t(label)}<ChevronRight size={15} aria-hidden="true" className={clsx("shrink-0 text-muted transition-transform", open && "rotate-90")} />
          </button>
        )}
        {open && <div className={label ? "ms-3 border-s border-line ps-1" : undefined}>{panes.map(render)}</div>}
      </div>
    );
  });
}

function SettingsHome({ s, onPane: pane, query, onQuery, ...list }: PaneListState & {
  s: Settings; onPane: (pane: string) => void; query: string; onQuery: (value: string) => void;
}) {
  const t = useT();
  const { locale } = useLocale();
  const timezone = s.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const rules = s.rules.alwaysAsk.length + s.rules.allowWithoutAsking.length;
  const { signingOut, signOut } = useSignOut();
  const lowest = useUsageLowestRemaining();
  const usageDetail = !lowest ? undefined : lowest.description.stale
    ? t("settings.usage.limitsNeedRefresh")
    : percentLeftText(lowest.description, t);
  const usageTitle = lowest
    ? lowestUsageDetailTitle(lowest, t, "settings.usage.lowestDetail")
    : undefined;
  const update = useUpdateNotice();
  const summary: Record<string, { description?: string; detail?: string; detailTitle?: string }> = {
    general: { detail: `${LOCALE_LIST.find((item) => item.code === locale)?.nativeName ?? locale} · ${timezone}` },
    usage: { detail: usageDetail, detailTitle: usageTitle },
    vault: { description: t("settings.vault.desc") },
    permissions: { description: `${s.autoReview !== false ? t("settings.permissions.autoReview") : t("settings.permissions.fullAccess")} · ${rules} rules` },
    models: { description: t("settings.models.desc") },
    bots: { description: t("settings.bots.desc") },
    skills: { description: t("bots.skills.sharedLibrarySubtitle") },
    machines: { description: t("settings.machines.desc") },
    apps: { description: t("settings.apps.desc") },
    appearance: { detail: appearanceSummary(s, t) },
    notifications: { description: t("settings.notifications.desc") },
    access: { description: t("settings.remoteAccess.desc") },
    updates: { detail: update ? t("settings.updates.availableDetail", { version: update.version }) : undefined },
    beta: { description: t("settings.labs.desc") },
  };
  const accountRow = (
    <button key="account" onClick={() => pane("account")} className="settings-home-row flex w-full items-center gap-3 px-5 py-4 text-left">
      <span className="grid size-10 shrink-0 place-items-center rounded-full border border-line-strong bg-app text-[18px] font-semibold">
        {(s.userName || t("common.you"))[0].toUpperCase()}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[14.5px]">{s.userName || t("common.you")}</span>
        <span className="mt-0.5 block text-[13px] text-muted">{t("settings.pane.account")}</span>
      </span>
      <ChevronRight size={20} className="shrink-0 text-muted" />
    </button>
  );

  return (
    <div className="settings-home pt-16">
      <div className="mb-4">
        <SettingsSearchInput value={query} onChange={onQuery}
          onSubmitFirst={() => { if (list.filtered?.[0]) pane(list.filtered[0].id); }} />
      </div>
      <Group>
        <PaneList {...list} mobile render={p => p.id === "account" ? accountRow
          : <SettingsHomeLink key={p.id} title={t(p.labelKey)} icon={p.icon} {...summary[p.id]} onClick={() => pane(p.id)} />} />
      </Group>
      {!list.filtered && <Group><SettingsHomeLink title={signingOut ? t("common.signingOut") : t("common.signOut")} disabled={signingOut} onClick={signOut} /></Group>}
    </div>
  );
}

function SettingsHomeLink({
  icon,
  title,
  description,
  detail,
  detailTitle,
  onClick,
  disabled = false,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  detail?: string;
  detailTitle?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button disabled={disabled} onClick={onClick} title={detailTitle} className="settings-home-row flex w-full items-center gap-3 px-5 py-3.5 text-left hover:bg-hover">
      {icon && <span className="shrink-0 text-muted">{icon}</span>}
      <span className="min-w-0 flex-1">
        <span className="block text-[14.5px]">{title}</span>
        {description && <span className="mt-0.5 block text-[13px] leading-5 text-muted">{description}</span>}
      </span>
      {detail && <span className="min-w-0 truncate text-[14px] text-muted">{detail}</span>}
      {detailTitle && <span className="sr-only"> — {detailTitle}</span>}
      <ChevronRight size={18} className="shrink-0 text-muted" />
    </button>
  );
}
