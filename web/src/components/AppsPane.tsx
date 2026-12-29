// Settings → Apps: everything a Bot can use, in one place. Connected lists the MCP servers in T3 Code's
// settings and the hosted apps (Executor) side by side; Browse is one catalog across both, with one card per
// app (lib/apps.ts picks the source). "MCP" is named only where the user adds or edits a server by hand.
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { Copy, Download, MoreHorizontal, Plus, RefreshCw, Search, X } from "lucide-react";
import { Group, Row } from "./SettingsParts";
import { AppIcon } from "./AppIcon";
import { ConnectorLogo } from "./ConnectorLogo";
import { McpGatewayBanner } from "./McpGatewayBanner";
import { ImportWorkspaceDialog } from "./ImportWorkspaceDialog";
import { StdioSecurityReviewModal } from "./StdioSecurityReviewModal";
import { ManualOAuthSetupModal } from "./ManualOAuthSetupModal";
import { ExecutorAppSheet } from "./ExecutorAppSheet";
import { useMcpIcons } from "./McpServerIcon";
import { CopyFromMachine, GatewaySignInDialog, MachineSwitcher, ServerEditor, ServerRow, SignInBanners, Unsupported, exceptions, useMcpList, useMcpMachines, useSignInNotices } from "./McpServers";
import { Menu, Modal, Pill, Spinner, Switch, type MenuItem } from "./ui";
import { HelpTip } from "./HelpTip";
import { openImportedBot, openSettingsPane, refreshBots, saveSettings, toast, useApp, useExecutorOn } from "../store";
import { useT } from "../i18n";
import { threadKey } from "../lib/t3";
import { asInput, botsOnMachine, gatewaySignIn, mcpApi, notifyMcpChange, serverSummary, type McpServer, type McpSignInNotice } from "../lib/mcp";
import { connectorToMcpInput, fetchCatalog, needsManualOAuthSetup, offlineCatalogResponse, type CatalogConnector, type CatalogHttpConnector, type CatalogStdioConnector } from "../lib/catalog";
import { executorApi, type CatalogEntry, type ExecutorApp, type ExecutorStatus } from "../lib/executor";
import { connectedApps, mergeCatalog, sameApp, type AppSource, type MergedApp } from "../lib/apps";
import { freeName } from "../../../shared/suggested-mcp-servers.mts";
import { PI_PANE_HINT, PI_PANE_NOTE, botHarness, botRunsHere, botsOnPi } from "../lib/mcpCompatibility";

const errorText = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

/** The catalog's MCP connectors: the gateway's copy, else the snapshot bundled with this version. Read once Browse opens. */
function useConnectors(wanted: boolean): CatalogConnector[] | null {
  const [connectors, setConnectors] = useState<CatalogConnector[] | null>(null);
  useEffect(() => {
    if (!wanted) return;
    const controller = new AbortController();
    fetchCatalog({ signal: controller.signal }).then((catalog) => setConnectors(catalog.index.connectors),
      () => { if (!controller.signal.aborted) setConnectors(offlineCatalogResponse().index.connectors); });
    return () => controller.abort();
  }, [wanted]);
  return connectors;
}

/** Executor's installed apps and its catalog, read only while it is on. */
function useHostedApps(on: boolean) {
  const t = useT();
  const [status, setStatus] = useState<ExecutorStatus | null>(null);
  const [catalog, setCatalog] = useState<CatalogEntry[] | null>(null);
  const [error, setError] = useState("");
  const [catalogError, setCatalogError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setStatus(null); setError("");
    if (!on) return;
    const controller = new AbortController();
    executorApi.status(controller.signal).then(setStatus, (failure) => { if (!controller.signal.aborted) setError(errorText(failure, "Couldn't load hosted apps.")); });
    return () => controller.abort();
  }, [on, attempt]);
  const ready = Boolean(on && status?.configured && status.hasToken);
  useEffect(() => {
    setCatalog(null); setCatalogError("");
    if (!ready) return;
    const controller = new AbortController();
    executorApi.catalog("", controller.signal).then(setCatalog, () => { if (!controller.signal.aborted) { setCatalog([]); setCatalogError(t("apps.hostedCatalogFailed")); } });
    return () => controller.abort();
  }, [ready, attempt]);
  /** An app the sheet or Connect changed, without reading the whole list again. */
  const publish = (app: ExecutorApp) => setStatus((previous) => previous && { ...previous, connections: previous.connections.some((entry) => entry.id === app.id) ? previous.connections.map((entry) => entry.id === app.id ? app : entry) : [...previous.connections, app] });
  // The list answers 200 with an error when Executor couldn't read some apps: that isn't an empty list.
  const problem = error || (status?.error ? t("apps.hostedPartial") : "") || catalogError;
  return { status, catalog, error: problem, ready, publish, retry: () => setAttempt((n) => n + 1) };
}

type Sheet = { app: ExecutorApp; logo?: string | null; description?: string; twin: AppSource | null };
type Editing = { name: string | null; copy?: { name: string; server: McpServer }; note?: string };

export function AppsPane() {
  const t = useT();
  const bots = useApp((s) => s.bots);
  const connection = useApp((s) => s.connection);
  const executorConfigured = useApp((s) => s.executorConfigured);
  const executorOn = useExecutorOn();
  const machines = useMcpMachines();
  const [picked, setPicked] = useState<string | null>(null);
  // A picked machine that went offline or was unpaired falls back to this one.
  const remote = machines.find((machine) => !machine.local && machine.environmentId === picked);
  const environmentId = remote?.environmentId;
  const { list, error, reload } = useMcpList(environmentId);
  const foundIcons = useMcpIcons(environmentId);
  const localId = machines.find((machine) => machine.local)?.environmentId;
  const onMachine = Object.values(bots).filter((bot) => environmentId
    ? (bot.activeEnvironmentId ?? bot.environmentId) === environmentId : botRunsHere(bot, localId));
  const { notices } = useSignInNotices(onMachine.map((bot) => bot.mainThreadId && threadKey({ threadId: bot.mainThreadId, environmentId })));
  // Hosted apps belong to the gateway, not a machine: a paired machine's list is its MCP servers alone.
  const hostedOn = executorConfigured && executorOn && !remote;
  const hosted = useHostedApps(hostedOn);
  const [tab, setTab] = useState<"connected" | "browse">("connected");
  const [browsed, setBrowsed] = useState(false);
  const connectors = useConnectors(browsed);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [importingAgents, setImportingAgents] = useState(false);
  const moreTrigger = useRef<HTMLButtonElement>(null);
  const returnMoreFocus = useRef(false);
  const [copying, setCopying] = useState(false);
  const [reviewing, setReviewing] = useState<CatalogStdioConnector | null>(null);
  const [settingUpOAuth, setSettingUpOAuth] = useState<CatalogHttpConnector | null>(null);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const adding = useRef(false); // A second click before the first add settles is ignored.
  const [syncing, setSyncing] = useState(false);
  const [signingIn, setSigningIn] = useState<string | null>(null);
  useEffect(() => {
    if (importingAgents || !returnMoreFocus.current) return;
    returnMoreFocus.current = false;
    moreTrigger.current?.focus({ preventScroll: true });
  }, [importingAgents]);
  const targets = useMemo(() => botsOnMachine(Object.values(bots), environmentId, localId), [bots, environmentId, localId]);
  const providers = useApp((s) => s.providers);
  const threads = useApp((s) => s.threads);
  const projects = useApp((s) => s.projects);
  // Only this machine's provider list is readable here, so a Bot on another machine can't be confirmed on Pi.
  const piBots = useMemo(() => (remote ? [] : botsOnPi(targets, providers, localId, { threads, projects })), [remote, targets, providers, localId, threads, projects]);
  const noticeHarness = (notice: McpSignInNotice) => {
    const owner = onMachine.find((bot) => bot.mainThreadId === notice.threadId);
    if (!owner) return undefined;
    const resolved = botHarness(owner, { providers, localId, threads, projects });
    return resolved.known ? resolved.driver : undefined;
  };
  // An open sheet belongs to the machine it was opened for, whether it was switched away from or went offline.
  useEffect(() => { setEditing(null); setSigningIn(null); setReviewing(null); setSettingUpOAuth(null); }, [environmentId]);
  const hostedApps = hosted.ready ? hosted.status?.connections ?? [] : [];
  // A T3 Code that can't manage MCP servers still has the hosted apps, when Executor is set up here.
  const hostedHere = executorConfigured && !remote;
  const hostedPending = hostedOn && !hosted.error && (!hosted.status || (hosted.ready && !hosted.catalog));
  const merged = useMemo(() => !list || hostedPending ? null : list.supported ? connectors ? mergeCatalog({ connectors, executorEntries: hosted.catalog ?? [], servers: list.servers, executorApps: hostedApps, executorOn: hosted.ready }) : null
    : mergeCatalog({ connectors: [], executorEntries: hosted.catalog ?? [], servers: {}, executorApps: hostedApps, executorOn: hosted.ready }),
    [list, connectors, hosted.catalog, hostedApps, hosted.ready, hostedPending]);

  const switcher = machines.length > 1 && <MachineSwitcher machines={machines} selected={environmentId} onSelect={setPicked} />;
  if (!list) return <>{switcher}{error ? <p role="alert" className="px-1 text-[13px] text-danger">{error}</p> : <div role="status" className="grid h-32 place-items-center"><Spinner /></div>}</>;
  if (!list.supported && !hostedHere) return <>{switcher}<Unsupported machine={remote?.label} /></>;
  const servers = list.supported ? list.servers : {};
  const names = Object.keys(servers).sort();
  // T3's own icon for a server wins over one the gateway found on its site.
  const icons = { ...foundIcons, ...list.icons };
  const rows = connectedApps({ servers, executorApps: hostedApps });
  const directPeers = machines.filter((machine) => !machine.local);

  const toggle = async (name: string, on: boolean) => {
    setBusy(name);
    try { await mcpApi.save(name, asInput(list.servers[name], on), environmentId); await reload(); }
    catch (e) { toast(errorText(e, "Couldn't change the app")); }
    finally { setBusy(null); }
  };
  const signOut = async (name: string) => {
    setBusy(name);
    try { await mcpApi.gatewaySignOut(name, environmentId); toast(`Signed out of ${name}`); await reload(); }
    catch (e) { toast(errorText(e, "Couldn't sign out")); }
    finally { setBusy(null); }
  };
  const syncFleet = async () => {
    setSyncing(true);
    try {
      const { results } = await mcpApi.sync();
      const ok = results.filter((r) => !r.error);
      const missing = ok.flatMap((r) => r.needsSecrets.map((s) => `${s} on ${r.label}`));
      const synced = `Synced your apps to ${ok.length} machine${ok.length === 1 ? "" : "s"}.`;
      toast(missing.length ? `${synced} Enter secrets for: ${missing.join(", ")}.` : synced);
    } catch (e) { toast(errorText(e, "Couldn't sync your apps")); }
    finally { setSyncing(false); }
  };
  /** An MCP connector: a local command is reviewed first, one whose OAuth client only the user can register asks for it; one that needs a client opens the form; any other is saved and signed in. */
  const connectMcp = async (connector: CatalogConnector, key: string, note: string | null) => {
    if (connector.transport === "stdio") { setReviewing(connector); return; }
    if (needsManualOAuthSetup(connector)) { setSettingUpOAuth(connector); return; }
    const name = freeName(connector.id, names);
    if (note) { setEditing({ name: null, copy: { name, server: { enabled: true, url: connector.url } }, note }); return; }
    if (adding.current) return;
    adding.current = true; setBusy(key);
    try {
      await mcpApi.save(name, connectorToMcpInput(connector), environmentId);
      notifyMcpChange();
      const fresh = await mcpApi.list(environmentId).catch(() => null);
      await reload();
      if (fresh && gatewaySignIn(fresh, name) === "signed-out") setSigningIn(name);
      else toast(`Added ${connector.name}. Your Bots ask you to sign in the first time they use it.`);
    } catch (e) { toast(errorText(e, `Couldn't add ${connector.name}`)); }
    finally { adding.current = false; setBusy(null); }
  };
  const openHosted = (app: ExecutorApp, twin: AppSource | null = null) => {
    const entry = hosted.catalog?.find((item) => sameApp(item, app));
    setSheet({ app, logo: entry?.icon, description: entry?.description, twin });
  };
  const connect = async (item: MergedApp) => {
    if (item.connection?.kind === "mcp") { setEditing({ name: item.connection.server }); return; }
    if (item.connection?.kind === "executor") { openHosted(item.connection.app, item.twin); return; }
    if (item.source.kind === "mcp") { void connectMcp(item.source.connector, item.key, item.setupNote); return; }
    const entry = item.source.entry;
    if (adding.current) return;
    adding.current = true; setBusy(item.key);
    try { const app = await executorApi.install(entry); hosted.publish(app); setSheet({ app, logo: entry.icon, description: entry.description, twin: item.twin }); }
    catch (e) { toast(errorText(e, `Couldn't add ${item.name}`)); }
    finally { adding.current = false; setBusy(null); }
  };
  // The losing source, from the hosted app's sheet, only while that app has no account yet.
  const twinLink = (current: Sheet) => {
    const twin = current.twin;
    if (twin?.kind !== "mcp" || current.app.status !== "needs-connection") return undefined;
    return { label: twin.connector.transport === "stdio" ? t("apps.useLocalMcp") : t("apps.useMcp"), onSelect: () => { setSheet(null); void connectMcp(twin.connector, twin.connector.id, null); } };
  };

  const moreItems: MenuItem[] = [
    ...(!remote ? [{ label: t("apps.importFromAgents"), icon: <Download size={14} />, onSelect: () => { returnMoreFocus.current = true; setImportingAgents(true); } }] : []),
    ...(!remote && machines.some((machine) => !machine.local && machine.route !== "none") ? [{ label: t("apps.copyFromMachine"), icon: <Copy size={14} />, onSelect: () => setCopying(true) }] : []),
    ...(!remote && directPeers.length > 0 && names.length > 0 ? [{ label: syncing ? "Syncing…" : t("apps.syncToMachines", { count: directPeers.length }), icon: <RefreshCw size={14} />, disabled: syncing, onSelect: () => void syncFleet() }] : []),
  ];

  return <div className="apps-pane">
    {switcher}
    <div role="tablist" aria-label={t("settings.pane.apps")} className="mb-4 inline-flex items-center gap-1 rounded-full bg-card p-1 text-[13px]">
      {(["connected", "browse"] as const).map((id) => <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => { setTab(id); if (id === "browse") setBrowsed(true); }}
        className={clsx("h-8 rounded-full px-3.5 font-medium transition-colors", tab === id ? "bg-elevated text-fg shadow-xs" : "text-muted hover:text-fg")}>
        {id === "connected" ? t("apps.tabConnected", { count: rows.length }) : t("apps.tabBrowse")}
      </button>)}
    </div>
    <HelpTip topic="apps" className="ms-1" />
    {hostedOn && hosted.error && <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 rounded-2xl bg-card px-3.5 py-3 text-[13px] text-danger"><span className="min-w-0 flex-1">{hosted.error}</span><Pill variant="soft" onClick={hosted.retry}>Retry</Pill></div>}
    {tab === "connected" ? <>
      {!remote && list.supported && connection === "open" && <McpGatewayBanner className="mb-3" onEnabled={() => void reload()} />}
      <SignInBanners key={environmentId ?? "local"} notices={notices} icons={icons} harness={noticeHarness} />
      {hostedOn && hosted.status && !hosted.ready && <p role="status" className="mb-3 rounded-2xl bg-card px-3.5 py-3 text-[13px] leading-5 text-muted">{t("apps.hostedNeedsToken")}</p>}
      <Group title={remote ? `Available to Bots on ${remote.label}` : "Available to Bots"}>
        {rows.length === 0 && <p className="px-4 py-3.5 text-[13px] text-muted">{remote ? `No apps on ${remote.label} yet.` : t("apps.empty")}</p>}
        {rows.map((row) => {
          if (row.kind === "executor") return <HostedRow key={`executor:${row.app.id}`} app={row.app} logo={hosted.catalog?.find((item) => sameApp(item, row.app))?.icon} onOpen={() => openHosted(row.app)} />;
          const name = row.name, server = list.servers[name];
          const gateway = gatewaySignIn(list, name);
          return <ServerRow key={`mcp:${name}`} name={name} icon={icons[name]} command={server.command !== undefined} summary={serverSummary(server)}
            tag={exceptions(list, name, targets)} enabled={server.enabled} busy={busy === name}
            needsSignIn={notices.some((notice) => notice.server === name)} onOpen={() => setEditing({ name })} onToggle={(on) => void toggle(name, on)}>
            {gateway === "signed-out" && <Pill variant="soft" disabled={busy === name} onClick={() => setSigningIn(name)} aria-label={`Sign in to ${name}`}>{t("apps.signIn")}</Pill>}
            {gateway === "signed-in" && <button type="button" disabled={busy === name} onClick={() => void signOut(name)} aria-label={`Sign out of ${name}`}
              className="flex min-h-9 shrink-0 items-center px-1 text-[12.5px] text-muted underline-offset-2 hover:text-fg hover:underline disabled:opacity-40">{t("apps.signOut")}</button>}
          </ServerRow>;
        })}
      </Group>
      {piBots.length > 0 && <p className="mt-3 mb-3 px-1 text-[13px] leading-5 text-fg">{PI_PANE_NOTE}</p>}
      {list.supported ? <div className="flex flex-wrap items-center gap-2">
        <Pill onClick={() => setEditing({ name: null })}><Plus size={14} /> {t("apps.addCustom")}</Pill>
        {moreItems.length > 0 && <MoreMenu label={t("apps.more")} items={moreItems} triggerRef={moreTrigger} />}
      </div> : <Unsupported />}
      <p className="mt-4 px-1 text-[12.5px] leading-5 text-muted">{remote ? `Bots on ${remote.label} get changes when their next session starts.` : piBots.length ? PI_PANE_HINT : t("apps.nextSession")}</p>
    </> : <Browse apps={merged} busy={busy} onConnect={(item) => void connect(item)} hostedSwitch={hostedHere} />}

    {editing && <ServerEditor note={editing.note} name={editing.name} icon={editing.name ? icons[editing.name] : undefined} initialName={editing.copy?.name} server={editing.name ? list.servers[editing.name] : editing.copy?.server} taken={names}
      environmentId={environmentId} machine={remote?.label} targets={targets}
      list={editing.name ? list : undefined} reload={reload} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void reload(); }} />}
    {reviewing && <StdioSecurityReviewModal connector={reviewing} busy={busy === reviewing.id} onClose={() => { if (busy !== reviewing.id) setReviewing(null); }}
      onConfirm={async (input) => {
        setBusy(reviewing.id);
        try { await mcpApi.save(freeName(reviewing.id, names), input, environmentId); notifyMcpChange(); await reload(); toast(`Added ${reviewing.name}`); setReviewing(null); }
        finally { setBusy(null); }
      }} />}
    {settingUpOAuth && <ManualOAuthSetupModal connector={settingUpOAuth} busy={busy === settingUpOAuth.id} onClose={() => { if (busy !== settingUpOAuth.id) setSettingUpOAuth(null); }}
      onConfirm={async (input) => {
        const name = freeName(settingUpOAuth.id, names);
        setBusy(settingUpOAuth.id);
        try {
          await mcpApi.save(name, input, environmentId);
          notifyMcpChange();
          const fresh = await mcpApi.list(environmentId).catch(() => null);
          await reload();
          setSettingUpOAuth(null);
          if (fresh && gatewaySignIn(fresh, name) === "signed-out") setSigningIn(name);
          else toast(`Added ${settingUpOAuth.name}. Your Bots ask you to sign in the first time they use it.`);
        }
        finally { setBusy(null); }
      }} />}
    {sheet && <ExecutorAppSheet app={sheet.app} logo={sheet.logo} description={sheet.description} twin={twinLink(sheet)} onChange={(app) => { hosted.publish(app); setSheet((current) => current && current.app.id === app.id ? { ...current, app } : current); }} onClose={() => setSheet(null)} />}
    {signingIn && <GatewaySignInDialog key={`${environmentId ?? ""}:${signingIn}`} server={signingIn} icon={icons[signingIn]} environmentId={environmentId} onClose={() => setSigningIn(null)} />}
    {importingAgents && (
      <ImportWorkspaceDialog
        initialTab="mcp"
        onClose={() => { setImportingAgents(false); void reload(); void refreshBots().catch(() => {}); }}
        onOpenBot={async (slug) => {
          const opened = await openImportedBot(slug, refreshBots);
          if (opened) { returnMoreFocus.current = false; setImportingAgents(false); }
          return opened;
        }}
        onOpenSettings={(pane) => { returnMoreFocus.current = false; setImportingAgents(false); void reload(); void refreshBots().catch(() => {}); openSettingsPane(pane); }}
      />
    )}
    {copying && <Modal onClose={() => setCopying(false)} title={t("apps.copyFromMachine")} className="w-[min(520px,94vw)]">
      <div className="dialog-body p-4 sm:p-5"><CopyFromMachine taken={names} onCopy={(copy) => { setCopying(false); setEditing({ name: null, copy }); }} /></div>
    </Modal>}
  </div>;
}

const hostedStatus = (app: ExecutorApp) => {
  const account = app.requirements.flatMap((requirement) => requirement.accounts).find((item) => item.linked && item.signIn === "saved");
  return account?.name ?? ({ ready: "Ready", connected: "Connected", "needs-connection": "Needs sign-in", unknown: "Status unavailable" } as const)[app.status];
};

/** A hosted app in Connected: no switch (Executor decides what a Bot gets), Manage or Sign in. */
function HostedRow({ app, logo, onOpen }: { app: ExecutorApp; logo?: string | null; onOpen: () => void }) {
  const t = useT();
  const needsSignIn = app.status === "needs-connection";
  return <div data-hosted-app={app.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-3 last:border-0">
    <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 basis-40 items-center gap-3 text-left">
      <AppIcon small name={app.name} src={[app.icon, logo]} domain={app.domain} />
      <span className="min-w-0 flex-1">
        <span className="block break-words text-[13.5px]">{app.name}</span>
        <span className={clsx("mt-0.5 block truncate text-[12px]", needsSignIn ? "text-attention" : "text-muted")}>{hostedStatus(app)} <span className="text-faint">· {t("apps.hosted")}</span></span>
      </span>
    </button>
    <Pill variant="soft" className="ml-auto" onClick={onOpen} aria-label={`${needsSignIn ? t("apps.signIn") : t("apps.manage")} ${app.name}`}>{needsSignIn ? t("apps.signIn") : t("apps.manage")}</Pill>
  </div>;
}

/** Browse: one search, category chips and one card per app. Safe is the default; only a local command is tagged. */
function Browse({ apps, busy, onConnect, hostedSwitch }: { apps: MergedApp[] | null; busy: string | null; onConnect: (item: MergedApp) => void; hostedSwitch: boolean }) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const categories = useMemo(() => [...new Set((apps ?? []).map((app) => app.category))].sort((a, b) => a.localeCompare(b)), [apps]);
  const search = query.trim().toLocaleLowerCase();
  const shown = (apps ?? []).filter((app) => (!category || app.category === category)
    && (!search || [app.name, app.description, app.category].some((value) => value.toLocaleLowerCase().includes(search))));
  return <div>
    <label className="relative mb-3 block">
      <Search size={15} aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-muted" />
      <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} aria-label={t("apps.search")} placeholder={t("apps.search")}
        autoComplete="off" autoCorrect="off" spellCheck={false} className="h-10 w-full rounded-full bg-card pr-10 pl-10 text-[14px] outline-none placeholder:text-faint" />
      {query && <button type="button" onClick={() => setQuery("")} aria-label={t("common.clearSearch")} className="absolute top-1/2 right-2 grid size-7 -translate-y-1/2 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg"><X size={14} /></button>}
    </label>
    <div role="group" aria-label="Categories" className="scroll-thin -mx-1 mb-4 flex gap-1.5 overflow-x-auto px-1 pb-1">
      {["", ...categories].map((name) => <button key={name || "all"} type="button" aria-pressed={category === name} onClick={() => setCategory(name)}
        className={clsx("h-8 shrink-0 rounded-full px-3 text-[12.5px] transition-colors", category === name ? "bg-pill font-medium text-pill-fg" : "bg-card text-muted hover:text-fg")}>{name || t("apps.categoryAll")}</button>)}
    </div>
    {!apps ? <div role="status" className="grid h-32 place-items-center"><Spinner /></div>
      : shown.length === 0 ? <p className="rounded-2xl bg-card px-5 py-8 text-center text-[13px] text-muted">{t("apps.noMatches")}</p>
      : <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {shown.map((app) => <div key={app.key} data-app={app.key} data-source={app.source.kind} className="flex min-w-0 items-center gap-3 rounded-2xl bg-card px-3.5 py-3">
          {app.source.kind === "mcp" ? <ConnectorLogo connector={app.source.connector} fallback={<AppIcon name={app.name} src={app.icon} domain={app.domain} />} />
            : <AppIcon name={app.name} src={app.icon} domain={app.domain} />}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[14px] font-medium">{app.name}</span>
            <span className="flex min-w-0 items-center gap-1.5 text-[12.5px] text-muted">
              {app.local && <span className="shrink-0 rounded-full bg-pill-soft px-1.5 py-px text-[10.5px]">{t("apps.runsLocally")}</span>}
              <span className="truncate" title={app.description}>{app.description}</span></span>
          </span>
          <Pill variant="soft" className="shrink-0" disabled={busy === app.key} onClick={() => onConnect(app)} aria-label={`${app.connection ? t("apps.manage") : t("apps.connect")} ${app.name}`}>
            {busy === app.key && <Spinner size={12} />}{app.connection ? t("apps.connected") : t("apps.connect")}
          </Pill>
        </div>)}
      </div>}
    {hostedSwitch && <div className="mt-6"><HostedAppsSwitch /></div>}
  </div>;
}

/** Executor on or off, offered only where this gateway has one. Off removes hosted apps from Bots' next sessions. */
function HostedAppsSwitch() {
  const t = useT();
  const beta = useApp((s) => s.settings?.beta) ?? { projects: false };
  const on = beta.executor === true;
  const [busy, setBusy] = useState(false);
  const change = async (next: boolean) => {
    setBusy(true);
    try { await saveSettings({ beta: { ...beta, executor: next } }); }
    catch (e) { toast(errorText(e, "Couldn't change hosted apps")); }
    finally { setBusy(false); }
  };
  return <Group><Row title={t("apps.hostedTitle")} desc={t("apps.hostedDesc")}><Switch checked={on} onChange={(next) => void change(next)} label={t("apps.hostedTitle")} busy={busy} disabled={busy} /></Row></Group>;
}

/** The footer's quiet extras, in one menu. */
function MoreMenu({ label, items, triggerRef }: { label: string; items: MenuItem[]; triggerRef?: RefObject<HTMLButtonElement | null> }) {
  const localRef = useRef<HTMLButtonElement>(null);
  const button = triggerRef ?? localRef;
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  const open = () => { const rect = button.current?.getBoundingClientRect(); if (rect) setPoint({ x: rect.left, y: rect.bottom + 6 }); };
  return <>
    <Pill ref={button} variant="soft" aria-haspopup="menu" aria-expanded={point !== null} onClick={() => (point ? setPoint(null) : open())}><MoreHorizontal size={14} /> {label}</Pill>
    {point && createPortal(<Menu items={items.map((item) => item === "divider" ? item : { ...item, onSelect: () => { setPoint(null); item.onSelect?.(); } })} x={point.x} y={point.y} onClose={() => setPoint(null)} />, document.body)}
  </>;
}
