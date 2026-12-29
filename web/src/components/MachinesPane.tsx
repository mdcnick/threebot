// Settings → Machines: every machine T3 links or Tailscale discovers, zero-code direct pairing
// via T3's peerLinks.pairClient, where Bots do coding work, and Threebot peer-node sync/failover.
import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { Compass, Laptop, RefreshCw, Server } from "lucide-react";
import { api, type AccessState } from "../lib/api";
import type { ClusterState, ConnectionKind } from "../lib/remoteSetup";
import { copyText } from "../lib/t3";
import type { CodingMachine, CodingWork, Machine, PeerDiagnostic } from "../lib/types";
import { Group, Row, Select } from "./SettingsParts";
import { Pill, Spinner } from "./ui";
import { MACHINE_STATUS, machineDot } from "./MachineBadge";
import { HostResourcesBadge } from "./HostResourcesBadge";
import { ConnectionTypes } from "./ConnectionTypes";
import { HelpTip, TitleWithHelp } from "./HelpTip";
import { extractPeerDiagnostic, PairControl, PeerDiagnosticMeta, threebotUnreachable } from "./MachinePairing";
import { RemoteSetupWizard } from "./RemoteSetupWizard";
import { loadMachines, refreshBots, toast, useApp } from "../store";

export const LOCAL: CodingMachine = { environmentId: "local", label: "This machine" };

function ago(at: string | null) {
  if (!at) return "Never";
  const minutes = Math.round((Date.now() - Date.parse(at)) / 60_000);
  if (!Number.isFinite(minutes)) return "Never";
  if (minutes < 2) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return new Date(at).toLocaleDateString();
}

const ROUTE: Record<Machine["route"], string> = {
  local: "Threebot runs here",
  direct: "Direct: live threads, files, MCP & handoffs",
  linked: "Through T3's link: read and message threads",
  none: "Not linked yet (link in T3 Code or pair directly)",
};

/** A machine select for "Where coding work runs": this machine, or one T3 links. */
export function MachineSelect({ label, value, onChange, machines, allowEmpty, inSettings }: {
  label: string; value: CodingMachine | null; onChange: (machine: CodingMachine | null) => void; machines: Machine[]; allowEmpty?: string; inSettings?: boolean;
}) {
  const options: CodingMachine[] = [LOCAL, ...machines.filter((m) => !m.local).map((m) => ({ environmentId: m.environmentId, label: m.label }))];
  // A saved machine T3 no longer lists stays selectable, so the setting isn't lost without a word.
  if (value && !options.some((o) => o.environmentId === value.environmentId)) options.push({ ...value, label: `${value.label} (not linked)` });
  const change = (id: string) => onChange(options.find((option) => option.environmentId === id) ?? null);
  if (inSettings) {
    const pairs: (readonly [string, string])[] = options.map((option) => [option.environmentId, option.label]);
    if (allowEmpty !== undefined) pairs.unshift(["", allowEmpty]);
    return <Select label={label} className="max-w-48" value={value?.environmentId ?? ""} onChange={change} options={pairs} />;
  }
  return <select aria-label={label} value={value?.environmentId ?? ""} onChange={(event) => change(event.target.value)}
    className="h-8 max-w-48 rounded-lg border border-line bg-elevated px-2 text-[13px] outline-none">
    {allowEmpty !== undefined && <option value="">{allowEmpty}</option>}
    {options.map((option) => <option key={option.environmentId} value={option.environmentId}>{option.label}</option>)}
  </select>;
}

/** Preferred machine, and where work goes while it's away. `inherit` adds "use the default" (per Bot). */
export function CodingWorkRows({ value, onChange, machines, inherit, inSettings }: { value: CodingWork | null; onChange: (work: CodingWork | null) => void; machines: Machine[]; inherit?: string; inSettings?: boolean }) {
  const custom = !inherit || value !== null;
  const preferred = custom ? value?.preferred ?? LOCAL : null;
  return <>
    <Row title="Preferred machine" desc="Bots start coding work (repos, builds, tests) here when it's reachable.">
      <MachineSelect inSettings={inSettings} label="Preferred machine" value={preferred} machines={machines} allowEmpty={inherit}
        onChange={(machine) => onChange(machine ? { preferred: machine, fallback: machine.environmentId === LOCAL.environmentId ? null : value?.fallback ?? LOCAL } : null)} />
    </Row>
    {preferred && preferred.environmentId !== LOCAL.environmentId && <Row title="Otherwise" desc={`Where the work goes while ${preferred.label} is asleep or offline.`}>
      <MachineSelect inSettings={inSettings} label="Fallback machine" value={value?.fallback ?? LOCAL} machines={machines.filter((m) => m.environmentId !== preferred.environmentId)}
        onChange={(machine) => onChange({ preferred, fallback: machine ?? LOCAL })} />
    </Row>}
  </>;
}

function MachineRow({ machine }: { machine: Machine }) {
  const Icon = machine.laptop ? Laptop : Server;
  const unreachable = machine.threebotStatus === "unreachable";
  const gateway = unreachable ? threebotUnreachable(machine)
    : machine.threebotStatus === "unknown" ? "Threebot status unknown"
    : machine.threebotVersion ? `Threebot ${machine.threebotVersion}`
    : machine.local ? null : "No Threebot detected";
  const details = [
    machine.local ? "This machine" : machine.status === "online" ? "Seen just now" : `Last seen ${ago(machine.lastSeenAt).toLowerCase()}`,
    machine.t3Version ? `T3 Code ${machine.t3Version}` : "T3 version unknown",
    gateway,
    machine.tailscaleHost ? "Tailscale" : null,
    machine.canHandoff ? "Handoff ready" : null,
  ].filter(Boolean).join(" · ");
  return <div className="machine-row flex items-start gap-3 px-5 py-3.5" data-machine={machine.environmentId} data-machine-status={machine.status}>
    <span className="mt-0.5 grid size-8 flex-none place-items-center rounded-[10px] border border-line text-muted"><Icon size={16} /></span>
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-center gap-2 text-[14.5px]">
        <span className="font-medium">{machine.label}</span>
        <span className={clsx("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11.5px]", machine.status === "online" ? "bg-success/15 text-success" : machine.status === "asleep" ? "bg-attention/15 text-attention" : "bg-danger/15 text-danger")}>
          <span aria-hidden="true" className={clsx("size-1.5 rounded-full", machineDot(machine.status))} />{MACHINE_STATUS[machine.status]}
        </span>
        {machine.local && <HostResourcesBadge />}
      </div>
      <div className="mt-0.5 text-[12.5px] text-muted">{details}</div>
      {unreachable && <div className="mt-0.5 flex items-center text-[12px] text-muted">On {machine.label}, restart Threebot or its background launcher and check the service and port.<HelpTip topic="gateway" /></div>}
      {unreachable && machine.threebotError && <div className="mt-1 break-words text-[12px] leading-4 text-danger" data-machine-diagnostic>
        {machine.threebotError}
        <PeerDiagnosticMeta diagnostic={machine.threebotDiagnostic} />
      </div>}
      <div className="mt-0.5 flex items-center text-[12px] text-muted">{ROUTE[machine.route]}{!machine.local && <HelpTip topic="route" />}</div>
    </div>
    {!machine.local && <PairControl machine={machine} />}
  </div>;
}

type JoinCodeState = Awaited<ReturnType<typeof api.clusterCreateJoinCode>>;

function ClusterSyncGroup({ machines, cluster, joinCode, setJoinCode, reload, bumpClusterGen }: {
  machines: Machine[];
  cluster: ClusterState | null;
  joinCode: JoinCodeState | null;
  setJoinCode: (value: JoinCodeState | null) => void;
  reload: () => void;
  bumpClusterGen: () => number;
}) {
  const [joining, setJoining] = useState(false);
  const [peerUrl, setPeerUrl] = useState("");
  const [codeInput, setCodeInput] = useState("");
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joinDiagnostic, setJoinDiagnostic] = useState<PeerDiagnostic | null>(null);
  const [busy, setBusy] = useState(false);
  const makeCodeGenRef = useRef(0);

  if (!cluster?.enabled) return null;

  const { primaryUrl, primaryUrlAccess } = joinCode?.primaryUrl === undefined ? cluster : joinCode;
  const candidates = machines.flatMap((machine) => {
    if (machine.local || machine.threebotStatus !== "detected" || !machine.threebotUrl) return [];
    try {
      const url = new URL(machine.threebotUrl);
      return url.protocol === "https:" && url.origin === machine.threebotUrl ? [{ machine, url: url.origin }] : [];
    } catch { return []; }
  });
  const unreachable = machines.filter((machine) => !machine.local && machine.threebotStatus === "unreachable");
  const copy = (value: string, message: string) => void copyText(value).then(() => toast(message), () => toast("Couldn't copy. Select the text to copy it."));

  const makeCode = async () => {
    setBusy(true);
    const codeGen = ++makeCodeGenRef.current;
    bumpClusterGen();
    try {
      const created = await api.clusterCreateJoinCode();
      if (codeGen === makeCodeGenRef.current) {
        bumpClusterGen();
        setJoinCode(created);
      }
    }
    catch (e) { toast(e instanceof Error ? e.message : "Couldn't create join code"); }
    finally { setBusy(false); }
  };
  const submitJoin = async () => {
    setBusy(true);
    setJoinError(null);
    setJoinDiagnostic(null);
    try {
      const joined = await api.clusterJoin(peerUrl.trim(), codeInput.trim());
      setJoining(false); setCodeInput("");
      toast(joined.synced.error ? `Joined, but initial sync failed: ${joined.synced.error}` : "Joined Threebot failover cluster");
      reload();
      void refreshBots();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Couldn't join node";
      setJoinError(msg);
      setJoinDiagnostic(extractPeerDiagnostic(e));
      toast(msg);
    }
    finally { setBusy(false); }
  };
  const syncNow = async () => {
    setBusy(true);
    try {
      const { results } = await api.clusterSync();
      const ok = results.filter((r) => !r.error).length;
      toast(results.length ? `Synced with ${ok}/${results.length} node${results.length === 1 ? "" : "s"}` : "No peer nodes to sync yet");
      reload();
      void refreshBots();
    } catch (e) { toast(e instanceof Error ? e.message : "Sync failed"); }
    finally { setBusy(false); }
  };

  return <Group title={<TitleWithHelp topic="nodeSync">Threebot node sync &amp; failover</TitleWithHelp>}>
    <div className="px-5 py-3.5 text-[12.5px] text-muted">
      Sync Bot profiles, memory, context snapshots and encrypted Vault between Threebot installations.
      Generate a code on your primary Threebot node. On the other machine, open <strong>Join another node</strong> and enter the primary node’s Threebot address and one-time code.
    </div>
    {cluster.peers.map((peer) => (
      <div key={peer.url} className="flex items-start gap-3 border-t border-line px-5 py-3 text-[13px]">
        <div className="min-w-0 flex-1">
          <div className="font-medium">{peer.label}</div>
          <div className="truncate font-mono text-[11.5px] text-muted">{peer.url}{!peer.lastError && ` · Synced ${ago(peer.lastSyncedAt).toLowerCase()}`}</div>
          {peer.lastError && <div className="mt-1 break-words text-[12px] leading-4 text-danger" data-peer-error>
            {peer.lastError}
            <PeerDiagnosticMeta diagnostic={peer.lastDiagnostic} />
          </div>}
        </div>
        <Pill variant="ghost" disabled={busy} onClick={() => void api.clusterRemovePeer(peer.url).then(reload)}>Remove</Pill>
      </div>
    ))}
    {joinCode && (
      <div className="space-y-2 border-t border-line px-5 py-3 text-[12.5px]">
        <div className="text-muted">On the other machine, use this address and one-time code within 10 minutes.</div>
        {primaryUrl ? <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center">{primaryUrlAccess === "private" ? "This node’s private address" : primaryUrlAccess === "public" ? "This node’s public address" : "This node’s address"}<HelpTip topic="primaryAddress" /></span>
          <span className="select-all break-all font-mono">{primaryUrl}</span>
          <Pill variant="soft" onClick={() => copy(primaryUrl, "Address copied")}>Copy address</Pill>
        </div> : <div className="text-muted">No private HTTPS address is configured for this node. Set one up in Remote access before joining from another machine.</div>}
        {primaryUrlAccess === "public" && <div className="text-muted">Before joining over public HTTPS, set <code>THREEBOT_CLUSTER_PEER_ORIGINS</code> on each node to the other node’s exact HTTPS origin.</div>}
        {primaryUrlAccess === "unverified" && <div className="text-muted">This node could not verify the address. Use a private HTTPS address that the other machine can reach.</div>}
        <div className="flex flex-wrap items-center gap-2">
          <span className="select-all font-mono text-[14px] font-medium">{joinCode.code}</span>
          <Pill variant="soft" onClick={() => copy(joinCode.code, "Code copied")}>Copy code</Pill>
          <HelpTip topic="joinCode" />
        </div>
      </div>
    )}
    {joining && (
      <form className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3" onSubmit={(e) => { e.preventDefault(); void submitJoin(); }}>
        <p className="w-full text-[12px] leading-5 text-muted">
          You’re on the computer that joins. Paste the primary node’s address and the one-time code from its <strong>Generate join code</strong> panel, then choose Join.
          This computer then syncs Bots, memory and the encrypted Vault with it. If joining fails, make a fresh code (codes work once, for 10 minutes) and check the address opens in a browser here.
        </p>
        {candidates.length > 0 && <div className="flex w-full flex-wrap gap-2">
          {candidates.map(({ machine, url }) => <Pill key={machine.environmentId} variant="soft" type="button" aria-pressed={peerUrl === url} onClick={() => setPeerUrl(url)}>
            {machine.label} · <span className="break-all font-mono">{url}</span>
          </Pill>)}
        </div>}
        {unreachable.length > 0 && <ul className="w-full space-y-1 text-[12px] text-muted">
          {unreachable.map((machine) => <li key={machine.environmentId} className="break-words">
            {machine.label} · {threebotUnreachable(machine)}{machine.threebotUnreachableUrl && <> · <span className="break-all font-mono">{machine.threebotUnreachableUrl}</span></>}
            {machine.threebotError && <div className="mt-0.5 text-danger">{machine.threebotError}</div>}
          </li>)}
        </ul>}
        <input type="url" aria-label="Primary Threebot HTTPS address" value={peerUrl} onChange={(e) => { setPeerUrl(e.target.value); setJoinError(null); setJoinDiagnostic(null); }} placeholder="https://truenas.ts.net:8443" className="settings-input min-w-48 flex-1" />
        <HelpTip topic="primaryAddress" />
        <input aria-label="Join code" value={codeInput} onChange={(e) => { setCodeInput(e.target.value); setJoinError(null); setJoinDiagnostic(null); }} placeholder="TB-XXXXXX-..." className="settings-input w-44 font-mono" />
        <HelpTip topic="joinCode" />
        <Pill type="submit" disabled={busy || !peerUrl.trim() || !codeInput.trim()}>{busy ? "Joining…" : "Join"}</Pill>
        <Pill variant="ghost" type="button" onClick={() => { setJoining(false); setJoinError(null); setJoinDiagnostic(null); }}>Cancel</Pill>
        {joinError && <div role="alert" className="w-full rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] leading-5 text-danger">
          <div className="break-words">{joinError}</div>
          <PeerDiagnosticMeta diagnostic={joinDiagnostic} />
        </div>}
      </form>
    )}
    <div className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3">
      <Pill variant="soft" disabled={busy} onClick={() => void makeCode()}>Generate join code</Pill>
      <Pill variant="soft" disabled={busy} onClick={() => setJoining((v) => !v)}>Join another node</Pill>
      {cluster.peers.length > 0 && <Pill variant="ghost" disabled={busy} onClick={() => void syncNow()}><RefreshCw size={13} /> Sync now</Pill>}
    </div>
  </Group>;
}

export function MachinesPane({ save }: { save: (patch: { codingWork: CodingWork | null }) => Promise<boolean> }) {
  const machines = useApp((s) => s.machines);
  const settings = useApp((s) => s.settings);
  const [state, setState] = useState<{ loading: boolean; linksSupported: boolean }>({ loading: true, linksSupported: true });
  const [cluster, setCluster] = useState<ClusterState | null>(null);
  const [joinCode, setJoinCode] = useState<JoinCodeState | null>(null);
  const [access, setAccess] = useState<AccessState | null>(null);
  const [wizard, setWizard] = useState<{ goal: ConnectionKind | null } | null>(null);
  const clusterGenRef = useRef(0);
  const bumpClusterGen = () => ++clusterGenRef.current;
  const reloadCluster = () => {
    const gen = ++clusterGenRef.current;
    void api.clusterStatus().then((next) => {
      if (gen !== clusterGenRef.current) return;
      setCluster(next);
      setJoinCode((current) => {
        if (!current) return null;
        if (!next.enabled || !next.activeJoinCode || next.activeJoinCode.expiresAt !== current.expiresAt) return null;
        return current;
      });
    }).catch(() => {});
  };
  const reloadAccess = () => void api.access().then(setAccess).catch(() => setAccess(null));
  useEffect(() => {
    void loadMachines(true).then((result) => setState({ loading: false, linksSupported: result?.linksSupported ?? false }));
    reloadCluster();
    reloadAccess();
  }, []);
  const list = machines ?? [];
  return <>
    <p className="mb-4 text-[13px] text-muted">T3 machine linking lets Bots run coding work and move threads between connected computers. This list also shows machines discovered on Tailscale.</p>
    <div className="mb-4 flex flex-wrap items-center gap-2">
      <Pill onClick={() => setWizard({ goal: null })}><Compass size={14} aria-hidden="true" />Guided setup</Pill>
      <span className="text-[12.5px] text-muted">Step by step, with live checks on each device.</span>
    </div>
    <ConnectionTypes access={access} machines={machines} cluster={cluster} onSetUp={(goal) => setWizard({ goal })} />
    {!state.loading && !state.linksSupported && <div role="note" className="mb-4 rounded-xl bg-active p-3.5 text-[13px] text-muted">This T3 Code doesn't share its linked machines (it needs T3 Code 0.1.9 or later). Machines in T3_ENVIRONMENTS_FILE still work.</div>}
    <Group title={<TitleWithHelp topic="machineLinking">Machines</TitleWithHelp>}>
      {machines === null ? <div role="status" className="grid h-20 place-items-center"><Spinner /></div> : list.map((machine) => <MachineRow key={machine.environmentId} machine={machine} />)}
      {machines !== null && list.length === 1 && <div className="px-5 py-3.5 text-[12.5px] text-muted">No other machines yet. Link one in T3 Code (Settings → Connections → Linked environments) and it shows up here.</div>}
    </Group>
    <Group title={<TitleWithHelp topic="codingWork">Where coding work runs</TitleWithHelp>}>
      <CodingWorkRows inSettings value={settings?.codingWork ?? null} machines={list} onChange={(codingWork) => void save({ codingWork })} />
    </Group>
    <ClusterSyncGroup machines={list} cluster={cluster} joinCode={joinCode} setJoinCode={setJoinCode} reload={reloadCluster} bumpClusterGen={bumpClusterGen} />
    <p className="text-[12.5px] text-muted">Each Bot can choose differently in its details. Full-access T3 links connect directly in one click; manual pairing codes from <code>t3 auth pairing create</code> still work too.<HelpTip topic="pairingCode" /></p>
    {wizard && <RemoteSetupWizard initialGoal={wizard.goal} onClose={() => { setWizard(null); reloadCluster(); reloadAccess(); void loadMachines(true); }} />}
  </>;
}
