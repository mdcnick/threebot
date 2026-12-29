// MCP servers, the pieces Settings → Apps (components/AppsPane.tsx) is built from: one machine's list, a Bot's
// own list in Details (Apps), the add/edit sheet and T3's sign-ins. Secrets are write-only: a stored one shows as "Stored"
// with Replace, never its value.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Copy, ExternalLink, KeyRound, Lock, Plus, Trash2, TriangleAlert } from "lucide-react";
import { Group } from "./SettingsParts";
import { McpServerIcon, useMcpIcons } from "./McpServerIcon";
import { Modal, Pill, Spinner, Switch } from "./ui";
import { loadMachines, toast, updateBot, useApp } from "../store";
import { useT, type TranslateFn } from "../i18n";
import type { Bot, Machine, TurnItem } from "../lib/types";
import { threadTarget } from "../lib/t3";
import { asInput, gatewaySignIn, markSignedIn, mcpApi, notifyMcpChange, onMcpChange, serverSummary, signInNotices, withoutSecrets, type McpEffective, type McpGateway, type McpList, type McpServer, type McpServerInput, type McpSignInNotice, type McpValueInput } from "../lib/mcp";
import { ANTIGRAVITY_SIGN_IN_NOTE, PI_BOT_EMPTY, PI_BOT_NOTE, botHarness, canSignInThroughT3, readsOwnMcpFile } from "../lib/mcpCompatibility";

const errorText = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

/** One machine's servers: this machine's, or a paired machine's by `environmentId`. */
export function useMcpList(environmentId?: string) {
  const [state, setState] = useState<{ environmentId?: string; list: McpList | null; error: string }>({ list: null, error: "" });
  const latest = useRef(0);
  // Only the newest answer counts: reloads can overlap and finish out of order.
  const reload = useCallback(() => {
    const request = ++latest.current;
    return mcpApi.list(environmentId).then((value) => { if (request === latest.current) setState({ environmentId, list: value, error: "" }); },
      (e: unknown) => { if (request === latest.current) setState((s) => ({ environmentId, list: s.environmentId === environmentId ? s.list : null, error: errorText(e, "Couldn't load MCP servers") })); });
  }, [environmentId]);
  useEffect(() => { void reload(); return onMcpChange(() => void reload()); }, [reload]);
  // One machine's list never shows under another's name while the next one loads.
  const current = state.environmentId === environmentId ? state : null;
  return { list: current?.list ?? null, error: current?.error ?? "", reload };
}

/** The machines whose servers can be changed from here: this one, and every online machine paired directly. */
export function useMcpMachines(): Machine[] {
  const machines = useApp((s) => s.machines);
  useEffect(() => { if (!machines) void loadMachines(); }, [machines]);
  return useMemo(() => (machines ?? []).filter((machine) => machine.local || (machine.route === "direct" && machine.status === "online")), [machines]);
}

/** This machine's own T3 id, once it has answered; Bots name it `"local"` before that. */
function useLocalEnvironmentId(): string | undefined {
  const machines = useApp((s) => s.machines);
  useEffect(() => { if (!machines) void loadMachines(); }, [machines]);
  return machines?.find((machine) => machine.local)?.environmentId;
}

/** Sign-in notices in the given threads' loaded items, newest per server, minus the ones signed in since. */
export function useSignInNotices(threadIds: (string | null)[]) {
  const threadData = useApp((s) => s.threadData);
  const [signedIn, setSignedIn] = useState(0);
  useEffect(() => onMcpChange(() => setSignedIn((n) => n + 1)), []);
  const key = threadIds.join("\n");
  const notices = useMemo(() => threadIds.flatMap((id) => (id ? signInNotices(Object.values(threadData[id]?.items ?? {}) as TurnItem[], threadTarget(id)) : [])),
    // `key` stands for the ids; `signedIn` re-reads after a sign-in.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [threadData, key, signedIn]);
  return { notices };
}

/** Whose servers the pane shows. Only there once a second machine can be managed. */
export function MachineSwitcher({ machines, selected, onSelect }: { machines: Machine[]; selected: string | undefined; onSelect: (environmentId: string | null) => void }) {
  return <div role="radiogroup" aria-label="Machine" className="mb-4 flex gap-1 overflow-x-auto rounded-full bg-card p-1 text-[13px]">
    {machines.map((machine) => {
      const on = machine.local ? !selected : machine.environmentId === selected;
      return <button key={machine.environmentId} type="button" role="radio" aria-checked={on} onClick={() => onSelect(machine.local ? null : machine.environmentId)}
        className={`h-8 min-w-max flex-1 rounded-full px-3 ${on ? "bg-elevated shadow-sm" : "text-muted"}`}>
        {machine.label}{machine.local && <span className="text-muted"> · this machine</span>}
      </button>;
    })}
  </div>;
}

export type BotTarget = { bot: Bot; projectId: string };

/** "Off for Beta" or "On for 2 Bots": the Bots on this machine that differ from the server's own switch. */
export function exceptions(list: McpList, name: string, targets: BotTarget[]) {
  const on = list.servers[name].enabled;
  const differ = targets.filter(({ projectId }) => (list.projects[projectId]?.[name]?.enabled ?? on) !== on);
  if (!differ.length) return undefined;
  return `${on ? "Off" : "On"} for ${differ.length === 1 ? differ[0].bot.name : `${differ.length} Bots`}`;
}

// ---------- Copy a server from a linked machine ----------
/** Another machine's servers through T3's link. Only the definition comes over; secrets are entered again here. */
export function CopyFromMachine({ taken, onCopy }: { taken: string[]; onCopy: (copy: { name: string; server: McpServer }) => void }) {
  const machines = useApp((s) => s.machines);
  const [open, setOpen] = useState<string | null>(null);
  const [servers, setServers] = useState<Record<string, McpServer> | null | "unsupported">(null);
  const [icons, setIcons] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  // The same icons that machine's own settings show: T3's, else the ones its gateway found.
  const found = useMcpIcons(open ?? undefined);
  useEffect(() => { if (!machines) void loadMachines(); }, [machines]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setServers(null); setError(""); setIcons({});
    mcpApi.machine(open).then((result) => { if (live) { setServers(result.supported ? result.servers : "unsupported"); setIcons(result.icons ?? {}); } },
      (e: unknown) => { if (live) setError(errorText(e, "That machine didn't answer")); });
    return () => { live = false; };
  }, [open]);
  const linked = (machines ?? []).filter((machine) => !machine.local && machine.route !== "none");
  if (!linked.length) return null;
  const show = (environmentId: string) => setOpen(open === environmentId ? null : environmentId);
  return <div><Group>
    {linked.map((machine) => <div key={machine.environmentId} className="border-b border-line last:border-0">
      <button type="button" onClick={() => show(machine.environmentId)} aria-expanded={open === machine.environmentId} className="flex w-full items-center px-4 py-3 text-left text-[13.5px]">
        <span className="flex-1">{machine.label}</span><span className="text-[12.5px] text-muted">{open === machine.environmentId ? "Hide" : "Show servers"}</span>
      </button>
      {open === machine.environmentId && <div className="px-4 pb-3">
        {error ? <p role="alert" className="text-[13px] text-danger">{error}</p>
          : servers === null ? <div role="status" className="py-2"><Spinner /></div>
          : servers === "unsupported" ? <p className="text-[13px] text-muted">That machine's T3 Code can't share its MCP servers.</p>
          : !Object.keys(servers).length ? <p className="text-[13px] text-muted">No MCP servers there.</p>
          : Object.keys(servers).sort().map((name) => <div key={name} className="flex items-center gap-3 py-1.5">
            <McpServerIcon icon={icons[name] ?? found[name]} command={servers[name].command !== undefined} size={24} />
            <span className="min-w-0 flex-1"><span className="block text-[13px]">{name}{taken.includes(name) && <span className="text-muted"> · here too</span>}</span>
              <span className="block truncate font-mono text-[12px] text-muted">{serverSummary(servers[name])}</span></span>
            <Pill variant="soft" onClick={() => onCopy({ name, server: withoutSecrets(servers[name]) })} aria-label={`Copy ${name}`}><Copy size={13} /> Copy</Pill>
          </div>)}
      </div>}
    </div>)}
  </Group></div>;
}

export function Unsupported({ machine }: { machine?: string }) {
  return <p className="px-1 text-[13px] leading-5 text-muted">{machine ? `T3 Code on ${machine} can't manage MCP servers. Update it there to add servers.` : "This T3 Code can't manage MCP servers. Update T3 Code to add servers here."}</p>;
}

/** `children` sit between the server and its switch: the gateway's Sign in or Sign out. */
export function ServerRow({ name, icon, command, summary, tag, enabled, busy, needsSignIn, onOpen, onToggle, children }: {
  name: string; icon?: string; command?: boolean; summary: string; tag?: string; enabled: boolean; busy?: boolean; needsSignIn?: boolean; onOpen?: () => void; onToggle: (on: boolean) => void; children?: React.ReactNode;
}) {
  const labelId = useId();
  // The switch takes its name from the server alone; the row's other crumbs are read as its description.
  const signInId = `${labelId}-sign-in`;
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-3 last:border-0">
    <button type="button" onClick={onOpen} disabled={!onOpen} className="flex min-w-0 flex-1 basis-40 items-center gap-3 text-left disabled:cursor-default">
      <McpServerIcon icon={icon} command={command} dimmed={!enabled} />
      <span className="min-w-0 flex-1">
        <span id={labelId} className="block break-words text-[13.5px]">{name}</span>
        {(tag || needsSignIn) && <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
          {tag && <span className="rounded-full bg-pill-soft px-2 py-px text-[11px] text-muted">{tag}</span>}
          {needsSignIn && <span id={signInId} className="rounded-full bg-pill-soft px-2 py-px text-[11px] text-attention">Needs sign-in</span>}
        </span>}
        <span className="mt-0.5 block truncate font-mono text-[12px] text-muted">{summary}</span>
      </span>
    </button>
    <div className="ml-auto flex shrink-0 items-center gap-3">
      {children}
      <Switch checked={enabled} onChange={onToggle} labelledBy={labelId} describedBy={needsSignIn ? signInId : undefined} busy={busy} disabled={busy} />
    </div>
  </div>;
}

// ---------- A Bot's MCP servers (Details) ----------
export function BotMcpSection({ bot }: { bot: Bot }) {
  const t = useT();
  const localId = useLocalEnvironmentId();
  const providers = useApp((s) => s.providers);
  const mainThread = useApp((s) => (bot.mainThreadId ? s.threads[bot.mainThreadId] : undefined));
  const project = useApp((s) => (bot.projectId ? s.projects[bot.projectId] : undefined));
  const { list, error, reload } = useMcpList();
  const foundIcons = useMcpIcons();
  const { notices } = useSignInNotices([bot.mainThreadId]);
  const [editing, setEditing] = useState<{ name: string | null } | null>(null);
  const [signingIn, setSigningIn] = useState<{ projectId: string; server: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const projectId = bot.projectId;
  // Which harness the Bot runs on, from its effective model (thread → project → Bot profile) in this machine's providers.
  const model = mainThread?.modelSelection ?? project?.defaultModelSelection ?? bot.model ?? null;
  const harness = botHarness(bot, { providers, localId, model });
  const pi = harness.known && readsOwnMcpFile(harness.driver);
  // T3's own word on what the Bot's sessions get, re-read with the list.
  // Kept with the list and Bot it answers, so it never speaks for another Bot or an older list.
  // It positions the switches; it is never evidence that a harness received a server.
  const [effective, setEffective] = useState<{ list: McpList; projectId: string; servers: McpEffective[] | null } | null>(null);
  useEffect(() => {
    if (!projectId || !list?.supported) return;
    let live = true;
    mcpApi.effective(projectId).then((value) => { if (live) setEffective({ list, projectId, servers: value.servers }); }, () => {});
    return () => { live = false; };
  }, [projectId, list]);
  const own = useMemo(() => (projectId ? list?.projects?.[projectId] ?? {} : {}), [list, projectId]);
  const hasOwnHttp = Boolean(projectId && list?.supported && list.gateway?.supported && Object.values(own).some((entry) => entry.url !== undefined));
  // Per-project Labs MCP Gateway state for this Bot's own HTTP servers; older T3 answers without matching projectId.
  const [projectGateway, setProjectGateway] = useState<{ projectId: string; gateway: McpGateway } | null>(null);
  const latestGateway = useRef(0);
  const reloadProjectGateway = useCallback(() => {
    const request = ++latestGateway.current;
    if (!projectId || !hasOwnHttp) { setProjectGateway(null); return Promise.resolve(); }
    return mcpApi.gateway(undefined, projectId).then(
      (gateway) => {
        if (request !== latestGateway.current) return;
        setProjectGateway(gateway.supported && gateway.projectId === projectId ? { projectId, gateway } : null);
      },
      () => { if (request === latestGateway.current) setProjectGateway(null); },
    );
  }, [projectId, hasOwnHttp]);
  useEffect(() => {
    void reloadProjectGateway();
    return () => { latestGateway.current++; };
  }, [reloadProjectGateway, list]);
  const currentProjectGateway = hasOwnHttp && projectGateway?.projectId === projectId ? projectGateway.gateway : null;
  const projectIcons = useMemo(
    () => Object.fromEntries((currentProjectGateway?.servers ?? []).flatMap((server) => (
      server.icon && (own[server.name]?.url !== undefined || own[server.name]?.command !== undefined) ? [[server.name, server.icon]] : []
    ))),
    [currentProjectGateway, own],
  );
  const icons = { ...foundIcons, ...list?.icons, ...projectIcons };
  const approval = <AppApprovalRow bot={bot} />;
  if (!projectId || (list && !list.supported)) return <AppsCard>{approval}</AppsCard>;
  const rows = list ? [...new Set([...Object.keys(list.servers), ...Object.keys(own)])].sort().flatMap((name) => {
    const local = own[name], global = list.servers[name];
    const server = local?.url !== undefined || local?.command !== undefined ? local : global;
    if (!server) return [];
    const ownServer = server === local;
    const live = effective?.list === list && effective.projectId === projectId ? effective.servers?.find((entry) => entry.name === name)?.enabled : undefined;
    return [{ name, server, ownServer, enabled: live ?? (local ?? global).enabled, globalEnabled: global?.enabled ?? false }];
  }) : [];
  const change = async (row: (typeof rows)[number], on: boolean) => {
    setBusy(row.name);
    try {
      // A Bot's own server is saved whole; a global one gets a switch, or none when it matches every Bot.
      if (row.ownServer) await mcpApi.saveForBot(projectId, row.name, asInput(row.server, on));
      else if (on === row.globalEnabled) await mcpApi.inherit(projectId, row.name);
      else await mcpApi.saveForBot(projectId, row.name, { enabled: on });
      await reload();
    } catch (e) { toast(errorText(e, "Couldn't change the server")); }
    finally { setBusy(null); }
  };
  const signOut = async (name: string) => {
    setBusy(name);
    try { await mcpApi.gatewaySignOut(name, undefined, projectId); toast(`Signed out of ${name}`); await reloadProjectGateway(); }
    catch (e) { toast(errorText(e, "Couldn't sign out")); }
    finally { setBusy(null); }
  };
  const activeSignIn = signingIn?.projectId === projectId ? signingIn.server : null;
  return <div className="details-mcp mb-5">
    <div className="mb-1.5 flex items-center px-1 text-[12.5px] text-muted"><AppsTitle />
      <button onClick={() => setEditing({ name: null })} disabled={!list} aria-label={`Add a custom MCP server for ${bot.name}`} className="ml-auto flex min-h-9 items-center gap-1 text-fg disabled:opacity-40"><Plus size={14} /> Add</button>
    </div>
    {pi && <p className="mb-2.5 px-1 text-[12.5px] leading-5 text-fg"><TriangleAlert size={13} className="mr-1.5 inline-block align-[-2px] text-attention" aria-hidden="true" />{PI_BOT_NOTE}</p>}
    {!harness.known && <p className="mb-2.5 px-1 text-[12.5px] leading-5 text-muted">{harness.note}</p>}
    <SignInBanners notices={notices} icons={icons} harness={harness.known ? () => harness.driver : undefined} />
    <div className="overflow-hidden rounded-2xl bg-card">
      {!list && (error ? <p role="alert" className="px-3.5 py-3 text-[13px] text-danger">{error}</p> : <div role="status" className="grid h-16 place-items-center"><Spinner /></div>)}
      {list && rows.length === 0 && <p className="px-3.5 py-3 text-[13px] text-muted">{pi ? PI_BOT_EMPTY : `No apps yet. Add a custom MCP server for ${bot.name}, or connect apps for every Bot in Settings → Apps.`}</p>}
      {rows.map((row) => {
        const gateway = row.ownServer ? gatewaySignIn({ gateway: currentProjectGateway }, row.name) : null;
        return <ServerRow key={row.name} name={row.name} icon={icons[row.name]} command={row.server.command !== undefined} summary={serverSummary(row.server)} tag={row.ownServer ? `${bot.name} only` : undefined}
          enabled={row.enabled} busy={busy === row.name} needsSignIn={notices.some((notice) => notice.server === row.name)}
          onOpen={row.ownServer ? () => setEditing({ name: row.name }) : undefined} onToggle={(on) => void change(row, on)}>
          {gateway === "signed-out" && <Pill variant="soft" disabled={busy === row.name} onClick={() => setSigningIn({ projectId, server: row.name })} aria-label={`Sign in to ${row.name}`}>{t("apps.signIn")}</Pill>}
          {gateway === "signed-in" && <button type="button" disabled={busy === row.name} onClick={() => void signOut(row.name)} aria-label={`Sign out of ${row.name}`}
            className="flex min-h-9 shrink-0 items-center px-1 text-[12.5px] text-muted underline-offset-2 hover:text-fg hover:underline disabled:opacity-40">{t("apps.signOut")}</button>}
        </ServerRow>;
      })}
      {approval}
    </div>
    {editing && <ServerEditor projectId={projectId} botName={bot.name} name={editing.name} icon={editing.name ? icons[editing.name] : undefined} server={editing.name ? own[editing.name] : undefined}
      taken={rows.map((row) => row.name)} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void reload(); }} />}
    {activeSignIn && <GatewaySignInDialog key={`${projectId}:${activeSignIn}`} server={activeSignIn} icon={icons[activeSignIn]} projectId={projectId} onClose={() => setSigningIn(null)} />}
  </div>;
}

function AppsTitle() { const t = useT(); return <>{t("bots.details.appsTitle")}</>; }

/** A Bot's Apps card with nothing but the approval row: no MCP servers can be read for it here. */
function AppsCard({ children }: { children: React.ReactNode }) {
  const executorUrl = useApp((s) => s.executorUrl);
  if (!executorUrl) return null;
  return <div className="details-mcp mb-5"><div className="mb-1.5 px-1 text-[12.5px] text-muted"><AppsTitle /></div><div className="overflow-hidden rounded-2xl bg-card">{children}</div></div>;
}

/**
 * Executor's own approval, not a T3 permission mode: whether hosted-app writes wait for the Bot. The last row
 * of a Bot's Apps card, there only while Executor is on.
 */
export function AppApprovalRow({ bot }: { bot: Bot }) {
  const t = useT();
  const executorUrl = useApp((s) => s.executorUrl);
  const [busy, setBusy] = useState(false);
  const titleId = useId();
  if (!executorUrl) return null;
  const automatic = bot.executorApproval === "automatic";
  const noteId = `${titleId}-note`;
  const change = async (on: boolean) => {
    if (busy) return;
    setBusy(true);
    try { await updateBot(bot.slug, { executorApproval: on ? "automatic" : "ask" }); }
    catch (error) { toast(error instanceof Error ? error.message : "Couldn't change app approval"); }
    finally { setBusy(false); }
  };
  return <div className="details-app-approval px-4 py-3">
    <div className="flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div id={titleId} className="text-[13.5px]">{t("bots.details.autoAppApprovalTitle")}</div>
        <p id={noteId} className="mt-0.5 text-[12px] leading-relaxed text-muted">{t("bots.details.autoAppApprovalNote")}</p>
      </div>
      <Switch checked={automatic} onChange={(on) => void change(on)} labelledBy={titleId} describedBy={noteId} busy={busy} disabled={busy} />
    </div>
    <p className={`mt-2 text-[12.5px] leading-relaxed ${automatic ? "text-attention" : "text-muted"}`}>{automatic
      ? t("bots.details.autoAppApprovalOn", { bot: bot.name })
      : t("bots.details.autoAppApprovalOff", { bot: bot.name })}</p>
  </div>;
}

// ---------- Add / edit ----------
type Variable = { id: number; name: string; value: string; secret: boolean; stored: boolean };
let nextVariableId = 1;
const CREDENTIAL = /auth|token|key|secret|passw|cookie|bearer/i;

function variablesOf(values: McpServer["env"] = {}): Variable[] {
  return Object.entries(values).map(([name, value]) => typeof value === "string"
    ? { id: nextVariableId++, name, value, secret: false, stored: false }
    : { id: nextVariableId++, name, value: "", secret: true, stored: value.stored });
}

const botPresets = [
  { label: "Composio.dev", name: "composio", url: "",
    hint: "In Composio, select only the accounts and tools this Bot needs. Paste the generated, scoped MCP URL without credentials. If Composio requires an API key, mark the specified header Secret before entering the key. OAuth only works if T3 supports sign-in for this Bot." },
  { label: "Treg.to", name: "treg", url: "https://treg.to/mcp/",
    hint: "Treg requires OAuth. Saving does not sign you in. If T3 cannot offer sign-in for this Bot, the connection will not work. Review permissions and spending limits before you authorize paid actions." },
];

/** `environmentId` and `machine` name a paired machine whose T3 takes the server; `targets` are the Bots it can be switched for. */
export function ServerEditor({ name: existing, icon, initialName, server, taken, list, reload, projectId, botName, environmentId, machine, targets, note, onClose, onSaved }: {
  name: string | null; icon?: string; initialName?: string; note?: string; server?: McpServer; taken: string[]; list?: McpList; reload?: () => Promise<void>; projectId?: string; botName?: string;
  environmentId?: string; machine?: string; targets?: BotTarget[]; onClose: () => void; onSaved: () => void;
}) {
  const [name, setName] = useState(existing ?? initialName ?? "");
  const [kind, setKind] = useState<"http" | "stdio">(server?.command !== undefined ? "stdio" : "http");
  const [url, setUrl] = useState(server?.url ?? "");
  const [preset, setPreset] = useState<typeof botPresets[number] | null>(null);
  const urlInput = useRef<HTMLInputElement>(null);
  const hintId = useId();
  const [command, setCommand] = useState(server?.command ?? "");
  const [args, setArgs] = useState((server?.args ?? []).join("\n"));
  const [variables, setVariables] = useState<Variable[]>(() => variablesOf(server?.command !== undefined ? server.env : server?.headers));
  const [oauth, setOauth] = useState(Boolean(server?.oauth));
  const [clientId, setClientId] = useState(server?.oauth?.clientId ?? "");
  const storedClientSecret = typeof server?.oauth?.clientSecret === "object" && server.oauth.clientSecret.stored;
  const [clientSecret, setClientSecret] = useState<Variable>({ id: 0, name: "clientSecret", value: "", secret: true, stored: storedClientSecret });
  const [enabled, setEnabled] = useState(server?.enabled ?? true);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState("");
  const canPrefill = projectId && !existing && !server && kind === "http" && !name && !url
    && !variables.length && !oauth && !clientId && !clientSecret.value;
  const showHint = preset && kind === "http" && name && (!preset.url || url === preset.url);
  useEffect(() => { if (preset) urlInput.current?.focus(); }, [preset]);
  // What stopped a save: a check that couldn't reach the server, or one that needs its sign-in. Both keep
  // "Save anyway" next to the message, because saving an offline or not-yet-signed-in server is still allowed.
  const [problem, setProblem] = useState<{ tone: "error" | "sign-in"; text: string; saveAnyway?: boolean } | null>(null);
  const nameError = !existing && name && (!/^[a-z][a-z0-9_-]{0,47}$/.test(name) ? "Lowercase letters, digits, - and _, starting with a letter."
    : name === "t3-code" || name === "t3-code-direct" ? "That name is T3 Code's own." : taken.includes(name) ? "A server already has this name." : "");
  const update = (id: number, patch: Partial<Variable>) => setVariables((list) => list.map((v) => (v.id === id ? { ...v, ...patch } : v)));
  const valueOf = (v: Variable): McpValueInput | null => v.stored ? { stored: true } : v.secret ? (v.value ? { secret: v.value } : null) : v.value;

  const input = (): McpServerInput => {
    const values: Record<string, McpValueInput> = {};
    for (const v of variables) {
      if (!v.name.trim()) continue;
      const value = valueOf(v);
      if (value === null) throw new Error(`Enter the value for ${v.name.trim()}.`);
      if (Object.hasOwn(values, v.name.trim())) throw new Error(`${v.name.trim()} is there twice.`);
      values[v.name.trim()] = value;
    }
    if (kind === "stdio") return { enabled, command: command.trim(), args: args.split("\n").map((a) => a.trim()).filter(Boolean), env: values };
    const secret = valueOf(clientSecret);
    if (oauth && !clientId.trim()) throw new Error("Enter the OAuth client ID, or remove the OAuth client.");
    // A stored secret, or one left behind on the machine a server was copied from, needs a value here.
    if (oauth && server?.oauth?.clientSecret !== undefined && !secret) throw new Error(storedClientSecret ? "Enter the new client secret." : "Enter the client secret.");
    return { enabled, url: url.trim(), headers: values, ...(oauth ? { oauth: { clientId: clientId.trim(), ...(secret ? { clientSecret: secret } : {}) } } : {}) };
  };
  const check = async (body: McpServerInput) => {
    setChecking(true); setProblem(null); setNotice("");
    try {
      const result = await mcpApi.verify(name, body, projectId, environmentId);
      const stored = result.withheld?.length ? " Stored secrets can't be read for a test." : "";
      if (result.status === "auth-required") {
        // Reachable, but a Bot can't use it until someone signs in. That is the user's call to save.
        setProblem({ tone: "sign-in", text: `Needs sign-in: ${result.message ?? "the server is reachable, but a Bot can't use it until someone signs in."}${stored}`, saveAnyway: true });
      } else {
        setNotice(result.status === "skipped" ? result.message ?? "This server is off, so it wasn't checked."
          : `Found ${result.toolCount} tool${result.toolCount === 1 ? "" : "s"}.${stored}`);
      }
      return result;
    } catch (e) {
      setProblem({ tone: "error", text: errorText(e, "Couldn't verify the server"), saveAnyway: true });
      return null;
    } finally { setChecking(false); }
  };
  const save = async (force = false) => {
    if (busy || checking) return;
    setProblem(null); setNotice("");
    let body: McpServerInput;
    try { body = input(); } catch (e) { setProblem({ tone: "error", text: errorText(e, "Check the fields") }); return; }
    // A server that is off never needs a live handshake. A check that fails, or one that asks for a sign-in,
    // stops here with "Save anyway" beside the message: that button skips the check it already failed.
    if (!force && body.enabled !== false) {
      const result = await check(body);
      if (result === null || result.status === "auth-required") return;
    }
    setBusy(true);
    try {
      if (projectId) await mcpApi.saveForBot(projectId, name, body, environmentId); else await mcpApi.save(name, body, environmentId);
      onSaved();
    } catch (e) { setProblem({ tone: "error", text: errorText(e, "Couldn't save the server") }); setBusy(false); }
  };
  const remove = async () => {
    setBusy(true);
    try { if (projectId) await mcpApi.inherit(projectId, name, environmentId); else await mcpApi.remove(name, environmentId); onSaved(); }
    catch (e) { setProblem({ tone: "error", text: errorText(e, "Couldn't remove the server") }); setBusy(false); }
  };
  const ready = name && !nameError && (kind === "http" ? /^https?:\/\/\S+$/i.test(url.trim()) : command.trim());
  const label = kind === "http" ? "Header" : "Environment variable";
  // The same region is always mounted and only its text changes, so a screen reader hears the busy line and
  // the result without the region appearing already populated.
  const status = busy ? "Saving…" : checking ? "Verifying…" : notice;
  // A result, or "Save anyway", belongs to the values it checked: any edit makes it stale.
  useEffect(() => { setProblem(null); setNotice(""); }, [name, kind, url, command, args, variables, oauth, clientId, clientSecret, enabled]);
  // While a check or save runs, the dialog stays open and its fields stay as they were sent.
  return <Modal onClose={() => { if (!busy && !checking) onClose(); }} title={existing ? <ServerTitle icon={icon} command={server?.command !== undefined}>{machine ? `${existing} on ${machine}` : existing}</ServerTitle> : projectId ? `Add a server for ${botName}` : machine ? `Add an MCP server on ${machine}` : "Add an MCP server"} className="w-[min(560px,94vw)]">
    <form className="dialog-body flex flex-1 flex-col gap-4 p-4 sm:p-5" onSubmit={(e) => { e.preventDefault(); if (ready && !busy && !checking) void save(); }}>
      <fieldset disabled={busy || checking} className="contents">
      {canPrefill && <fieldset className="flex flex-wrap gap-2">
        <legend className="mb-1.5 text-[13px]">Optional presets</legend>
        {botPresets.map((option) => <Pill key={option.name} type="button" variant="soft" className="min-h-12" onClick={() => {
          setPreset(option); setName(option.name); setUrl(option.url);
        }}>{option.label}</Pill>)}
      </fieldset>}
      {!existing && <Field label="Name" hint={nameError || "The name your Bots know it by."} error={Boolean(nameError)}>
        <input autoFocus value={name} onChange={(e) => { setName(e.target.value.trim()); if (!e.target.value.trim()) setPreset(null); }} placeholder="work-docs" autoCapitalize="off" autoCorrect="off" spellCheck={false} className="settings-input w-full" />
      </Field>}
      <div role="radiogroup" aria-label="Server type" className="flex gap-1 rounded-full bg-card p-1 text-[13px]">
        {([["http", "URL"], ["stdio", "Command"]] as const).map(([value, text]) => <button key={value} type="button" role="radio" aria-checked={kind === value}
          onClick={() => { if (value !== kind) { setKind(value); setVariables([]); } }} className={`h-8 flex-1 rounded-full ${kind === value ? "bg-elevated shadow-sm" : "text-muted"}`}>{text}</button>)}
      </div>
      {note && <p className="rounded-2xl bg-card px-3.5 py-3 text-[12.5px] leading-5 text-muted">{note}</p>}
      {showHint && <p id={hintId} className="rounded-2xl bg-card px-3.5 py-3 text-[12.5px] leading-5 text-muted">{preset.hint}</p>}
      {kind === "http" ? <Field label="URL"><input ref={urlInput} aria-describedby={showHint ? hintId : undefined} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/mcp" inputMode="url" autoCapitalize="off" spellCheck={false} className="settings-input w-full" /></Field>
        : <>
          <Field label="Command"><input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" autoCapitalize="off" spellCheck={false} className="settings-input w-full" /></Field>
          <Field label="Arguments" hint="One per line."><textarea value={args} onChange={(e) => setArgs(e.target.value)} rows={3} placeholder={"-y\nexample-mcp"} spellCheck={false} className="settings-input w-full py-2 font-mono text-[13px]" /></Field>
        </>}
      <div>
        <div className="mb-1.5 text-[13px]">{kind === "http" ? "Headers" : "Environment variables"}</div>
        <div className="flex flex-col gap-2">
          {variables.map((v) => <VariableRow key={v.id} variable={v} label={label}
            onChange={(patch) => update(v.id, patch)} onRemove={() => setVariables((list) => list.filter((x) => x.id !== v.id))} />)}
          <button type="button" onClick={() => setVariables((list) => [...list, { id: nextVariableId++, name: "", value: "", secret: false, stored: false }])}
            className="flex h-9 items-center gap-1.5 self-start rounded-full px-2 text-[13px] text-muted hover:text-fg"><Plus size={14} /> Add {label.toLowerCase()}</button>
        </div>
      </div>
      {kind === "http" && (oauth ? <div className="flex flex-col gap-2 rounded-2xl bg-card p-3">
        <div className="flex items-center text-[13px]">OAuth client<button type="button" onClick={() => setOauth(false)} className="ml-auto text-[12.5px] text-muted hover:text-fg">Remove</button></div>
        <p className="text-[12px] leading-5 text-muted">Only for servers that need a client you registered with them, such as Google's. Claude and Codex use it.</p>
        <input value={clientId} onChange={(e) => setClientId(e.target.value)} aria-label="Client ID" placeholder="Client ID" autoCapitalize="off" spellCheck={false} className="settings-input w-full" />
        <SecretInput variable={clientSecret} label="Client secret" onChange={(patch) => setClientSecret((v) => ({ ...v, ...patch }))} />
      </div> : <button type="button" onClick={() => setOauth(true)} className="flex h-9 items-center gap-1.5 self-start rounded-full px-2 text-[13px] text-muted hover:text-fg"><KeyRound size={14} /> Use my own OAuth client</button>)}
      <label className="flex items-center gap-3 text-[13.5px]"><span className="flex-1">On</span><Switch checked={enabled} onChange={setEnabled} label="On" /></label>
      </fieldset>
      {existing && list && reload && server && targets && <WhichBots name={existing} server={server} list={list} reload={reload} targets={targets} environmentId={environmentId} unsaved={enabled !== server.enabled} />}
      <div className={status ? "flex items-center gap-2 text-[13px] text-muted" : "sr-only"}>
        {(busy || checking) && <Spinner />}
        <div role="status" aria-live="polite" aria-atomic="true">{status}</div>
      </div>
      {problem && <div role="alert" className={`flex flex-col gap-2 rounded-2xl border border-line px-3.5 py-3 text-[13px] leading-5 sm:flex-row sm:items-center ${problem.tone === "sign-in" ? "text-attention" : "text-danger"}`}>
        <span className="min-w-0 flex-1 break-words">{problem.text}</span>
        {problem.saveAnyway && <Pill variant="soft" onClick={() => void save(true)} disabled={busy || checking} className="min-h-11 w-full justify-center sm:w-auto">Save anyway</Pill>}
      </div>}
      {enabled && <p className="text-[12px] leading-5 text-muted">Verify &amp; save checks the server first. Test checks it without saving.</p>}
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        {existing && <Pill variant="ghost" onClick={() => void remove()} disabled={busy || checking} className="min-h-11 w-full justify-center text-danger sm:w-auto"><Trash2 size={14} /> {projectId ? `Remove from ${botName}` : "Remove"}</Pill>}
        <div className="flex gap-2 sm:ml-auto">
          <Pill variant="ghost" onClick={() => { let body: McpServerInput; try { body = input(); } catch (e) { setProblem({ tone: "error", text: errorText(e, "Check the fields") }); return; } void check(body); }}
            disabled={!ready || busy || checking} className="min-h-11 flex-1 justify-center sm:flex-none">Test</Pill>
          <Pill variant="soft" onClick={onClose} disabled={busy || checking} className="min-h-11 flex-1 justify-center sm:flex-none">Cancel</Pill>
        </div>
        <Pill type="submit" disabled={!ready || busy || checking} className="min-h-11 w-full justify-center sm:w-auto">{busy ? "Saving…" : enabled ? "Verify & save" : "Save"}</Pill>
      </div>
      <p className="text-[12px] leading-5 text-muted"><Lock size={12} className="mr-1 inline align-[-1px]" />Secrets go to T3 Code's secret store{machine ? ` on ${machine}` : ""}. Threebot never shows them again.</p>
    </form>
  </Modal>;
}

/** Which Bots get a global server: a switch per Bot, saved at once as that Bot's own setting (T3's per-project switch). */
/** Disabled while the server's own switch has an unsaved change: each Bot's switch is kept relative to the saved one. */
function WhichBots({ name, server, list, reload, targets, environmentId, unsaved }: { name: string; server: McpServer; list: McpList; reload: () => Promise<void>; targets: BotTarget[]; environmentId?: string; unsaved: boolean }) {
  const bots = [...targets].sort((a, b) => a.bot.name.localeCompare(b.bot.name));
  const [busy, setBusy] = useState<string | null>(null);
  if (!bots.length) return null;
  const change = async (projectId: string, on: boolean) => {
    setBusy(projectId);
    try { if (on === server.enabled) await mcpApi.inherit(projectId, name, environmentId); else await mcpApi.saveForBot(projectId, name, { enabled: on }, environmentId); await reload(); }
    catch (e) { toast(errorText(e, "Couldn't change the server")); }
    finally { setBusy(null); }
  };
  return <div>
    <div className="mb-1.5 text-[13px]">Bots that get it{unsaved && <span className="text-muted"> · save first to change these</span>}</div>
    <div className="overflow-hidden rounded-2xl bg-card">
      {bots.map(({ bot, projectId }) => {
        const own = list.projects[projectId]?.[name];
        const replaced = own?.url !== undefined || own?.command !== undefined;
        const labelId = `mcp-bot-${projectId}`;
        return <div key={projectId} className="flex min-h-12 items-center gap-3 border-b border-line px-3.5 py-2 last:border-0">
          <span id={labelId} className="min-w-0 flex-1 truncate text-[13.5px]">{bot.name}</span>
          {replaced ? <span className="text-[12.5px] text-muted">Has its own {name}</span>
            : <Switch checked={own?.enabled ?? server.enabled} onChange={(on) => void change(projectId, on)} labelledBy={labelId} busy={busy === projectId} disabled={unsaved || busy === projectId} />}
        </div>;
      })}
    </div>
  </div>;
}

function Field({ label, hint, error, children }: { label: string; hint?: string; error?: boolean; children: React.ReactNode }) {
  return <label className="flex flex-col gap-1.5 text-[13px]">{label}{children}{hint && <span className={`text-[12px] ${error ? "text-danger" : "text-muted"}`}>{hint}</span>}</label>;
}

function VariableRow({ variable: v, label, onChange, onRemove }: { variable: Variable; label: string; onChange: (patch: Partial<Variable>) => void; onRemove: () => void }) {
  return <div className="flex flex-col gap-1.5 rounded-2xl bg-card p-2.5">
    <div className="flex items-center gap-2">
      <input value={v.name} disabled={v.stored} onChange={(e) => onChange({ name: e.target.value, ...(CREDENTIAL.test(e.target.value) && !v.value ? { secret: true } : {}) })}
        aria-label={`${label} name`} placeholder="Name" autoCapitalize="off" spellCheck={false} className="settings-input min-w-0 flex-1 font-mono text-[13px]" />
      <label className="flex shrink-0 items-center gap-1.5 text-[12.5px] text-muted"><input type="checkbox" checked={v.secret} disabled={v.stored} onChange={(e) => onChange({ secret: e.target.checked })} />Secret</label>
      <button type="button" onClick={onRemove} aria-label={`Remove ${v.name || label.toLowerCase()}`} className="grid size-8 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg"><Trash2 size={14} /></button>
    </div>
    {v.secret ? <SecretInput variable={v} label={`${v.name || label} value`} onChange={onChange} />
      : <input value={v.value} onChange={(e) => onChange({ value: e.target.value })} aria-label={`${v.name || label} value`} placeholder="Value, or ${ENV_VAR}" autoCapitalize="off" spellCheck={false} className="settings-input w-full font-mono text-[13px]" />}
  </div>;
}

/** A write-only value: "Stored" with Replace, or a password field that is sent once and never read back. */
function SecretInput({ variable: v, label, onChange }: { variable: Variable; label: string; onChange: (patch: Partial<Variable>) => void }) {
  if (v.stored) return <div className="flex h-[34px] items-center gap-2 px-1 text-[13px]">
    <Lock size={13} className="text-muted" /><span className="flex-1 text-muted">Stored</span>
    <button type="button" onClick={() => onChange({ stored: false, value: "" })} aria-label={`Replace ${label}`} className="text-[13px] text-fg hover:underline">Replace</button>
  </div>;
  return <input type="password" value={v.value} onChange={(e) => onChange({ value: e.target.value })} aria-label={label} placeholder="Paste the secret" autoComplete="off" spellCheck={false} className="settings-input w-full" />;
}

/** A dialog's title for one server: its icon, then the text. */
function ServerTitle({ icon, command, children }: { icon?: string; command?: boolean; children: React.ReactNode }) {
  return <span className="flex min-w-0 items-center gap-2.5"><McpServerIcon icon={icon} command={command} size={24} /><span className="min-w-0 break-words">{children}</span></span>;
}

// ---------- Sign-in ----------
/** `harness` resolves a notice's owning Bot harness when known: Antigravity's session can't take T3's sign-in. */
export function SignInBanners({ notices, icons, harness }: { notices: McpSignInNotice[]; icons: Record<string, string>; harness?: (notice: McpSignInNotice) => string | undefined }) {
  const t = useT();
  const [open, setOpen] = useState<McpSignInNotice | null>(null);
  if (!notices.length && !open) return null;
  return <div className="mb-4 flex flex-col gap-2">
    {notices.map((notice) => {
      // The MCP Gateway's own sign-in on a server row is a different mechanism and stays as it is.
      const driver = harness?.(notice);
      const signIn = driver === undefined || canSignInThroughT3(driver);
      return <div key={`${notice.threadId}:${notice.server}`} className={`flex ${signIn ? "items-center" : "items-start"} gap-3 rounded-2xl bg-card px-3.5 py-3`}>
        <McpServerIcon icon={icons[notice.server]} />
        {signIn ? <>
          <span className="min-w-0 flex-1 text-[13px] [overflow-wrap:anywhere]">{t("mcp.needsSignIn", { server: notice.server })}</span>
          <Pill onClick={() => setOpen(notice)}>{t("common.signIn")}</Pill>
        </> : <span className="min-w-0 flex-1 text-[13px] leading-5"><span className="font-medium">{notice.server}</span> <span className="text-attention">needs sign-in.</span> {ANTIGRAVITY_SIGN_IN_NOTE}</span>}
      </div>;
    })}
    {open && <McpSignInDialog notice={open} icon={icons[open.server]} onClose={() => setOpen(null)} />}
  </div>;
}

/** One sign-in: how to start it, ask whether it finished elsewhere, and finish it with the pasted address. */
type SignInFlow = {
  start: () => Promise<{ authorizationUrl: string | null }>;
  check: () => Promise<boolean>;
  complete: (callbackUrl: string) => Promise<unknown>;
  /** Once, when the server is signed in. */
  signedIn: () => void;
};

function signInProblem(error: unknown, t: TranslateFn, remote?: boolean) {
  const status = (error as { status?: number })?.status;
  const message = error instanceof Error ? error.message : "";
  // Older gateways sent all provider refusals as 502, including an expired session.
  if (status === 409 || message.startsWith("The agent session has ended")) return { message: t("mcp.sessionEnded"), stop: true };
  if (status === 410 || /^Start the sign-in .* again\./.test(message)) return { message: t("mcp.restart"), restart: true };
  if (message.startsWith("This agent can't sign MCP servers in")) return { message: t("mcp.unsupported"), stop: true };
  if (status === 401) return { message: t("setup.auth.sessionEnded"), stop: true };
  if (status === 503 && remote) return { message: t("mcp.machine", { settings: `${t("nav.settings")} → ${t("settings.pane.machines")}` }) };
  if (status === 422 && /^(That address|That isn't an address)/.test(message)) return { message: t("mcp.wrongAddress") };
  // Pass through a specific instruction from T3, never a proxy's response body.
  if (status === 422 && message && !/^HTTP \d+/.test(message)) return { message };
  if (!status) return { message: t("mcp.connection") };
  return { message: `${t("mcp.failed")} (HTTP ${status})` };
}

/**
 * T3's flow: approve in a browser. The agent takes the answer on a localhost page of its own machine,
 * so when the browser is on that machine the agent finishes by itself and this dialog
 * notices. Anywhere else, such as a phone or a paired machine's sign-in, that page won't load and its address
 * is pasted here instead.
 */
function SignInDialog({ server, icon, flow, elsewhere, onClose }: { server: string; icon?: string; flow: SignInFlow; elsewhere?: boolean; onClose: () => void }) {
  const t = useT();
  const [url, setUrl] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);
  const [paste, setPaste] = useState(() => Boolean(elsewhere) || (typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches));
  const [callback, setCallback] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<ReturnType<typeof signInProblem> | null>(null);
  const [attempt, setAttempt] = useState(0);
  const closed = useRef(false);
  const close = () => { closed.current = true; onClose(); };
  const done = () => {
    if (closed.current) return;
    flow.signedIn();
    toast(t("mcp.signedIn", { server }));
    close();
  };
  const retry = () => {
    setError(null); setBusy(true); setUrl(null); setOpened(false); setCallback("");
    setAttempt((n) => n + 1);
  };
  useEffect(() => {
    let live = true;
    closed.current = false;
    // Let Strict Mode's first cleanup run before starting a second OAuth attempt.
    queueMicrotask(() => {
      if (!live || closed.current) return;
      flow.start().then((result) => {
        if (!live || closed.current) return;
        if (result.authorizationUrl === null) done();
        else { setUrl(result.authorizationUrl); setBusy(false); }
      }, (e: unknown) => { if (live && !closed.current) { setError(signInProblem(e, t, elsewhere)); setBusy(false); } });
    });
    return () => { live = false; closed.current = true; };
    // Only an explicit retry can replace a sign-in that's already started.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);
  // Once the page is open, ask every few seconds (and on coming back to this tab) whether the agent finished.
  useEffect(() => {
    if (!opened || busy || !url) return;
    let live = true, asking = false;
    const ask = () => {
      if (asking || document.visibilityState === "hidden") return;
      asking = true;
      flow.check().then((signedIn) => { if (live && signedIn) done(); }, () => {}).finally(() => { asking = false; });
    };
    const timer = setInterval(ask, 3000);
    const stop = setTimeout(() => clearInterval(timer), 10 * 60_000);
    window.addEventListener("focus", ask);
    return () => { live = false; clearInterval(timer); clearTimeout(stop); window.removeEventListener("focus", ask); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, busy, url]);
  const finish = async () => {
    setBusy(true); setError(null);
    try { await flow.complete(callback.trim()); setCallback(""); done(); }
    catch (e) {
      if (closed.current) return;
      const problem = signInProblem(e, t, elsewhere);
      if (problem.restart || problem.stop) { setUrl(null); setCallback(""); }
      setError(problem); setBusy(false);
    }
  };
  return <Modal onClose={close} title={<ServerTitle icon={icon}>{t("setup.providers.signInAction", { provider: server })}</ServerTitle>} className="mcp-sign-in-sheet w-[min(480px,94vw)]">
    <form className="dialog-body flex flex-1 flex-col gap-4 p-4 sm:p-5" onSubmit={(e) => { e.preventDefault(); if (callback.trim() && !busy) void finish(); }}>
      {!url && busy && <div role="status" className="flex items-center gap-2 text-[13px] text-muted"><Spinner /> {t("mcp.starting")}</div>}
      {url && <>
        <p className="text-[13.5px] leading-5">{t("mcp.approve")}</p>
        <a href={url} target="_blank" rel="noopener noreferrer" onClick={() => setOpened(true)} className="flex min-h-11 items-center justify-center gap-1.5 rounded-full bg-pill text-[13.5px] font-medium text-pill-fg">{t("mcp.open")} <ExternalLink size={14} /></a>
        {opened && !paste && <div role="status" className="flex items-center gap-2 text-[13px] text-muted"><Spinner /> {t("mcp.waiting")}</div>}
        {paste ? <div className="flex flex-col gap-2">
          <p className="text-[13px] leading-5 text-muted">{t("mcp.paste")}</p>
          <input value={callback} disabled={busy} onChange={(e) => setCallback(e.target.value)} aria-label={t("mcp.address")} placeholder="http://localhost:…/callback?code=…" inputMode="url" autoComplete="off" autoCapitalize="off" spellCheck={false} className="settings-input w-full" />
        </div> : <button type="button" onClick={() => setPaste(true)} className="self-start text-[13px] text-muted underline-offset-2 hover:text-fg hover:underline">{t("mcp.pasteInstead")}</button>}
      </>}
      {error && <p role="alert" className="text-[13px] leading-5 text-danger [overflow-wrap:anywhere]">{error.message}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Pill variant="soft" className="min-h-10" onClick={close}>{t(error?.stop ? "common.close" : "common.cancel")}</Pill>
        {!url && error && !error.stop && <Pill className="min-h-10" onClick={retry}>{t("common.retry")}</Pill>}
        {url && paste && <Pill className="min-h-10" type="submit" disabled={!callback.trim() || busy}>{busy ? <Spinner /> : t("mcp.finish")}</Pill>}
      </div>
    </form>
  </Modal>;
}

/** An agent session's own sign-in, from T3's notice in a conversation. */
export function McpSignInDialog({ notice, icon, onClose }: { notice: McpSignInNotice; icon?: string; onClose: () => void }) {
  const flow: SignInFlow = {
    start: () => mcpApi.signInStart(notice),
    check: () => mcpApi.signInCheck(notice).then((result) => result.signedIn === true),
    complete: (callbackUrl) => mcpApi.signInComplete(notice, callbackUrl),
    signedIn: () => markSignedIn(notice),
  };
  return <SignInDialog key={JSON.stringify([notice.environmentId, notice.threadId, notice.providerThreadId, notice.itemId])} server={notice.server} icon={icon} flow={flow} elsewhere={Boolean(notice.environmentId)} onClose={onClose} />;
}

/** T3's Labs MCP Gateway: one sign-in per server and machine (or project), which every session there then uses. */
export function GatewaySignInDialog({ server, icon, environmentId, projectId, onClose }: { server: string; icon?: string; environmentId?: string; projectId?: string; onClose: () => void }) {
  const flow: SignInFlow = {
    start: () => mcpApi.gatewaySignInStart(server, environmentId, projectId),
    check: () => mcpApi.gateway(environmentId, projectId).then((gateway) => (!projectId || gateway.projectId === projectId) && gatewaySignIn({ gateway }, server) === "signed-in"),
    complete: (callbackUrl) => mcpApi.gatewaySignInComplete(server, callbackUrl, environmentId, projectId),
    // Every open list re-reads who is signed in.
    signedIn: notifyMcpChange,
  };
  return <SignInDialog server={server} icon={icon} flow={flow} elsewhere={Boolean(environmentId)} onClose={onClose} />;
}
