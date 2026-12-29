// Guided setup for the three connection types. Step 1 picks the goal; every later step says which device
// it happens on, shows the exact values to copy, runs live checks against the gateway (remote access,
// machines, node sync) and explains what went wrong and what to try when a check fails. Each step links
// to its section of threebot.dev/docs/remote-connections/.
import { useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { CheckCircle2, CircleDashed, Copy, ExternalLink, Laptop, Monitor, RefreshCw, Smartphone, XCircle } from "lucide-react";
import { api, type AccessState } from "../lib/api";
import { copyText } from "../lib/t3";
import {
  CONNECTION_TYPES, PAIRING_COMMAND, REMOTE_DOCS, OTHER_DOCS, cloudflareChecks, gatewayChecks, joinCandidates, machineLinkChecks,
  machineRouteLabel, nodeAddressChecks, peerSyncChecks, phoneAddress, recommendConnection, tailscaleChecks, unknownAccess,
  type CheckStatus, type ClusterState, type ConnectionKind, type RemoteVia, type SetupCheck,
} from "../lib/remoteSetup";
import type { PeerDiagnostic } from "../lib/types";
import { loadMachines, refreshBots, saveSettings, toast, useApp } from "../store";
import { HelpTip } from "./HelpTip";
import { extractPeerDiagnostic, PairControl, PeerDiagnosticMeta } from "./MachinePairing";
import { QrCode } from "./QrCode";
import { Modal, Pill, Spinner } from "./ui";

const REFRESH_TIMEOUT_MS = 15_000;

type Device = "this" | "other" | "phone" | "both" | "primary";
const DEVICES: Record<Device, { label: string; icon: ReactNode }> = {
  this: { label: "On this computer", icon: <Laptop size={14} aria-hidden="true" /> },
  primary: { label: "On this computer (the primary)", icon: <Laptop size={14} aria-hidden="true" /> },
  other: { label: "On your other computer", icon: <Monitor size={14} aria-hidden="true" /> },
  both: { label: "On both computers", icon: <Monitor size={14} aria-hidden="true" /> },
  phone: { label: "On your phone", icon: <Smartphone size={14} aria-hidden="true" /> },
};

const STATUS: Record<CheckStatus, { label: string; icon: ReactNode; className: string }> = {
  pass: { label: "Done", icon: <CheckCircle2 size={15} aria-hidden="true" />, className: "bg-success/15 text-success" },
  pending: { label: "Waiting", icon: <CircleDashed size={15} aria-hidden="true" />, className: "bg-attention/15 text-attention" },
  fail: { label: "Needs a fix", icon: <XCircle size={15} aria-hidden="true" />, className: "bg-danger/15 text-danger" },
};

const message = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;
const checkingNotice = (id: string, label: string): SetupCheck => ({ id, label, status: "pending", detail: "Checking…" });

function withTimeout<T>(promise: Promise<T>, ms: number, timeoutMessage: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(timeoutMessage)), ms);
    const handle: unknown = timer;
    if (handle && typeof handle === "object" && "unref" in handle && typeof (handle as { unref?: unknown }).unref === "function") {
      (handle as { unref: () => void }).unref();
    }
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export function DeviceBadge({ device }: { device: Device }) {
  return <span data-device={device} className="inline-flex items-center gap-1.5 rounded-full bg-hover px-2.5 py-1 text-[12px] font-medium">
    {DEVICES[device].icon}{DEVICES[device].label}
  </span>;
}

/** A value to copy into another device or terminal. */
export function CopyValue({ label, value, device }: { label: string; value: string; device?: Device }) {
  const copy = () => void copyText(value).then(() => toast(`${label} copied`), () => toast("Couldn't copy. Select the text to copy it."));
  return <div className="copy-value rounded-xl border border-line px-3 py-2.5" data-copy-value={label}>
    <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted">{label}{device && <DeviceBadge device={device} />}</div>
    <div className="mt-1 flex min-w-0 items-center gap-2">
      <code className="min-w-0 flex-1 select-all break-all font-mono text-[13px] text-fg">{value}</code>
      <Pill variant="soft" onClick={copy} aria-label={`Copy ${label}`}><Copy size={13} aria-hidden="true" />Copy</Pill>
    </div>
  </div>;
}

export function CheckList({ checks }: { checks: SetupCheck[] }) {
  if (!checks.length) return null;
  return <ul aria-label="Live checks" aria-live="polite" className="space-y-2">
    {checks.map((check) => <li key={check.id} data-check={check.id} data-status={check.status} className="rounded-xl border border-line px-3 py-2.5 text-[13px]">
      <div className="flex items-start gap-2">
        <span className="min-w-0 flex-1 font-medium leading-5">{check.label}</span>
        <span className={clsx("inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11.5px] font-medium", STATUS[check.status].className)}>
          {STATUS[check.status].icon}{STATUS[check.status].label}
        </span>
      </div>
      {check.detail && <p className="mt-1 break-words text-[12.5px] leading-5 text-muted">{check.detail}</p>}
      {check.problem && <p className="mt-1 break-words text-[12.5px] leading-5"><strong>What went wrong:</strong> <span className="text-muted">{check.problem}</span></p>}
      {check.fix && <p className="mt-1 break-words text-[12.5px] leading-5"><strong>What to try:</strong> <span className="text-muted">{check.fix}</span></p>}
      {check.docs && check.status !== "pass" && <a href={check.docs} target="_blank" rel="noreferrer" className="mt-1 inline-flex items-center gap-1 text-[12px] text-accent underline-offset-2 hover:underline">How to fix this<ExternalLink size={11} aria-hidden="true" /></a>}
    </li>)}
  </ul>;
}

function Steps({ items }: { items: ReactNode[] }) {
  return <ol className="space-y-1.5">
    {items.map((item, index) => <li key={index} className="flex items-start gap-2.5 text-[13px] leading-5">
      <span aria-hidden="true" className="mt-0.5 grid size-[18px] shrink-0 place-items-center rounded-full bg-hover text-[11px] text-muted">{index + 1}</span>
      <span className="min-w-0">{item}</span>
    </li>)}
  </ol>;
}

function ExtLink({ href, children }: { href: string; children: ReactNode }) {
  return <a href={href} target="_blank" rel="noreferrer" className="inline-flex shrink-0 items-center gap-1 rounded-full bg-hover px-3 py-1.5 text-[13px] hover:bg-active">{children}<ExternalLink size={13} aria-hidden="true" /></a>;
}

type Step = { id: string; title: string; device: Device; docs: string; body: ReactNode; checks: SetupCheck[] };
type JoinCode = Awaited<ReturnType<typeof api.clusterCreateJoinCode>>;

export function RemoteSetupWizard({ onClose, initialGoal = null }: { onClose: () => void; initialGoal?: ConnectionKind | null }) {
  const machines = useApp((s) => s.machines);
  const settings = useApp((s) => s.settings);
  const [goal, setGoal] = useState<ConnectionKind | null>(initialGoal);
  const [index, setIndex] = useState(0);
  const [access, setAccess] = useState<AccessState | null>(null);
  const [accessError, setAccessError] = useState("");
  const [tailscaleActionError, setTailscaleActionError] = useState("");
  const [tunnelActionError, setTunnelActionError] = useState("");
  const [cluster, setCluster] = useState<ClusterState | null>(null);
  const [clusterError, setClusterError] = useState("");
  const [machinesError, setMachinesError] = useState("");
  const [accessChecking, setAccessChecking] = useState(false);
  const [clusterChecking, setClusterChecking] = useState(false);
  const [machinesChecking, setMachinesChecking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [via, setVia] = useState<RemoteVia>("tailscale");
  const [password, setPassword] = useState("");
  const [joinCode, setJoinCode] = useState<JoinCode | null>(null);
  const [joining, setJoining] = useState(false);
  const [peerUrl, setPeerUrl] = useState("");
  const [codeInput, setCodeInput] = useState("");
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joinDiagnostic, setJoinDiagnostic] = useState<PeerDiagnostic | null>(null);

  const refreshGen = useRef(0);
  const accessGenRef = useRef(0);
  const accessMutationGen = useRef(0);
  const accessAppliedGen = useRef(0);
  const accessMutationsInFlight = useRef(0);
  const clusterMutationGen = useRef(0);
  const clusterAppliedGen = useRef(0);
  const clusterMutationsInFlight = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      refreshGen.current += 1;
      accessGenRef.current += 1;
      accessMutationGen.current += 1;
      clusterMutationGen.current += 1;
    };
  }, []);

  const refresh = async () => {
    const gen = ++refreshGen.current;
    const accessGen = ++accessGenRef.current;
    const startAccessMutGen = accessMutationGen.current;
    const startAccessAppliedGen = accessAppliedGen.current;
    const startClusterMutGen = clusterMutationGen.current;
    const startClusterAppliedGen = clusterAppliedGen.current;
    setAccessChecking(true);
    setClusterChecking(true);
    setMachinesChecking(true);
    try {
      await Promise.all([
        withTimeout(api.access(), REFRESH_TIMEOUT_MS, "Timed out reading remote access.").then(
          (next) => {
            if (gen !== refreshGen.current || accessGen !== accessGenRef.current || !mounted.current) return;
            if (accessMutationsInFlight.current === 0 && startAccessMutGen === accessMutationGen.current && startAccessAppliedGen === accessAppliedGen.current) {
              setAccess(next);
              setAccessError("");
              if (next.tailscale?.enabled && next.tailscale.serving !== false) setTailscaleActionError("");
              if (next.tunnel?.enabled && next.tunnel.url) setTunnelActionError("");
            }
            setAccessChecking(false);
          },
          (error) => {
            if (gen !== refreshGen.current || accessGen !== accessGenRef.current || !mounted.current) return;
            if (accessMutationsInFlight.current === 0 && startAccessMutGen === accessMutationGen.current && startAccessAppliedGen === accessAppliedGen.current) {
              setAccessError(message(error, "Couldn't read remote access"));
            }
            setAccessChecking(false);
          },
        ),
        withTimeout(api.clusterStatus(), REFRESH_TIMEOUT_MS, "Timed out reading node sync.").then(
          (next) => {
            if (gen !== refreshGen.current || !mounted.current) return;
            if (clusterMutationsInFlight.current === 0 && startClusterMutGen === clusterMutationGen.current && startClusterAppliedGen === clusterAppliedGen.current) {
              setCluster(next);
              setClusterError("");
              setJoinCode((current) => {
                if (!current) return null;
                if (next.activeJoinCode === null) return null;
                if (next.activeJoinCode && next.activeJoinCode.expiresAt !== current.expiresAt) return null;
                const exp = Date.parse(current.expiresAt);
                return Number.isFinite(exp) && exp <= Date.now() ? null : current;
              });
            }
            setClusterChecking(false);
          },
          (error) => {
            if (gen !== refreshGen.current || !mounted.current) return;
            if (clusterMutationsInFlight.current === 0 && startClusterMutGen === clusterMutationGen.current && startClusterAppliedGen === clusterAppliedGen.current) {
              setClusterError(message(error, "Couldn't read node sync"));
            }
            setClusterChecking(false);
          },
        ),
        withTimeout(loadMachines(true), REFRESH_TIMEOUT_MS, "Timed out reading machines.").then(
          (result) => {
            if (gen !== refreshGen.current || !mounted.current) return;
            setMachinesError(result ? "" : "Couldn't read the list of machines from Threebot.");
            setMachinesChecking(false);
          },
          (error) => {
            if (gen !== refreshGen.current || !mounted.current) return;
            setMachinesError(message(error, "Couldn't read the list of machines from Threebot."));
            setMachinesChecking(false);
          },
        ),
      ]);
    } finally {
      if (gen === refreshGen.current && mounted.current) {
        setAccessChecking(false);
        setClusterChecking(false);
        setMachinesChecking(false);
      }
    }
  };
  // Live checks: read everything when the guide opens and again on every step.
  useEffect(() => { void refresh(); }, [goal, index]);

  const act = async (name: string, run: () => Promise<void>) => {
    setBusy(name);
    try { await run(); } catch (error) { toast(message(error, "That didn't work. Try again.")); } finally { if (mounted.current) setBusy(null); }
  };

  /**
   * Mutations (`tailscale`, `tunnel`, `password`) track their own generation independent of passive step-change
   * refreshes so advancing to Next while a mutation is in flight never discards its result, and a failed
   * Cloudflare/Tailscale start stays on the step with recovery guidance instead of flipping to a read error.
   */
  const accessAction = (kind: "tailscale" | "tunnel" | "password", run: () => Promise<AccessState>) => act(kind, async () => {
    const mutGen = ++accessMutationGen.current;
    accessMutationsInFlight.current += 1;
    if (kind === "tailscale") setTailscaleActionError("");
    if (kind === "tunnel") setTunnelActionError("");
    let succeeded = false;
    try {
      const next = await run();
      succeeded = true;
      if (mutGen === accessMutationGen.current && mounted.current) {
        accessAppliedGen.current += 1;
        setAccess(next);
        setAccessError("");
        if (next.tailscale?.enabled && next.tailscale.serving !== false) setTailscaleActionError("");
        if (next.tunnel?.enabled && next.tunnel.url) setTunnelActionError("");
        setAccessChecking(false);
      }
    } catch (error) {
      if (mutGen === accessMutationGen.current && mounted.current) {
        const errText = message(error, "That didn't work");
        if (kind === "tunnel") setTunnelActionError(errText);
        else if (kind === "tailscale") setTailscaleActionError(errText);
      }
      throw error;
    } finally {
      accessMutationsInFlight.current = Math.max(0, accessMutationsInFlight.current - 1);
      if (mutGen === accessMutationGen.current && mounted.current) {
        if (succeeded) {
          void refresh();
        } else {
          const readGen = ++accessGenRef.current;
          void api.access().then((next) => {
            if (
              readGen === accessGenRef.current
              && mutGen === accessMutationGen.current
              && accessMutationsInFlight.current === 0
              && mounted.current
            ) {
              setAccess(next);
              setAccessError("");
              if (next.tailscale?.enabled && next.tailscale.serving !== false) setTailscaleActionError("");
              if (next.tunnel?.enabled && next.tunnel.url) setTunnelActionError("");
            }
          }).catch(() => {});
        }
      }
    }
  });

  const makeCode = () => act("code", async () => {
    const mutGen = ++clusterMutationGen.current;
    clusterMutationsInFlight.current += 1;
    try {
      const created = await api.clusterCreateJoinCode();
      if (mutGen === clusterMutationGen.current && mounted.current) {
        clusterAppliedGen.current += 1;
        setJoinCode(created);
        setClusterError("");
        setClusterChecking(false);
      }
    } finally {
      clusterMutationsInFlight.current = Math.max(0, clusterMutationsInFlight.current - 1);
    }
  });

  const checking = accessChecking || clusterChecking || machinesChecking;
  const recommended = recommendConnection({ access, machines, cluster });
  const others = (machines ?? []).filter((machine) => !machine.local);
  const ts = access?.tailscale;
  const localOnly = !accessError && access?.localOnly === true;

  // ---------- Remote access ----------
  const tsChecks = accessChecking ? [checkingNotice("access", "Checking Tailscale status")] : tailscaleChecks(access, accessError, tailscaleActionError);
  const cfChecks = accessChecking ? [checkingNotice("access", "Checking Cloudflare link status")] : cloudflareChecks(access, accessError, tunnelActionError);
  const tsReady = !accessChecking && !accessError && tsChecks.find((check) => check.id === "ts-https")?.status === "pass";
  const address = accessChecking || accessError ? null : phoneAddress(access, via);
  const phoneTunnelError = via === "cloudflare" ? (tunnelActionError || access?.tunnel?.error || "") : "";
  const showTunnelRetry = !access?.landingOnly && (
    Boolean(tunnelActionError)
    || Boolean(access?.tunnel?.error)
    || (!accessError && Boolean(access?.password?.set && access.tunnel?.enabled && !access.tunnel.url))
  );
  const showTunnelTurnOn = !accessError && !access?.landingOnly && Boolean(access?.password?.set && access.tunnel && !access.tunnel.enabled) && !showTunnelRetry;
  const remoteSteps: Step[] = localOnly ? [
    {
      id: "remote-local-only", title: "Switch to the Personal profile", device: "this", docs: REMOTE_DOCS.remote, checks: tsChecks,
      body: <p className="text-[13px] leading-5 text-muted">This profile is only available on this device. Switch to the <strong>Personal</strong> profile from the account menu to turn on Tailscale or a Cloudflare link.</p>,
    },
  ] : [
    via === "tailscale" ? {
      id: "remote-tailscale", title: "Put Threebot on your private Tailscale network", device: "this", docs: REMOTE_DOCS.phone, checks: tsChecks,
      body: <>
        <p className="text-[13px] leading-5 text-muted">Tailscale<HelpTip topic="tailscale" /> gives this Threebot a private https address that only devices signed in to your Tailscale account can open. It doesn't change, and nothing is opened to the internet.</p>
        <Steps items={[
          "Install Tailscale on this computer and sign in.",
          <>In the Tailscale admin console, open <strong>DNS</strong> and turn on <strong>MagicDNS</strong> and <strong>HTTPS Certificates</strong>.</>,
          "Turn on Tailscale for Threebot below.",
        ]} />
        {!accessError && <div className="flex flex-wrap items-center gap-2">
          {ts && !ts.installed && !ts.fromEnv && <ExtLink href="https://tailscale.com/download">Get Tailscale</ExtLink>}
          {ts?.needsLogin && ts.authUrl && <ExtLink href={ts.authUrl}>Sign in to Tailscale</ExtLink>}
          {ts && ts.running !== false && !ts.needsLogin && ts.installed && !ts.https && !ts.fromEnv && <ExtLink href="https://login.tailscale.com/admin/dns">Open Tailscale DNS settings</ExtLink>}
          {tsReady && !ts?.enabled && !ts?.fromEnv && <Pill disabled={busy !== null} onClick={() => void accessAction("tailscale", () => api.tailscale(true))}>{busy === "tailscale" ? "Setting up…" : "Turn on Tailscale for Threebot"}</Pill>}
          {ts?.enabled && !ts.fromEnv && (ts.serving === false || Boolean(tailscaleActionError)) && <Pill variant="soft" disabled={busy !== null} onClick={() => void accessAction("tailscale", () => api.tailscale(true))}>{busy === "tailscale" ? "Repairing…" : "Repair Tailscale link"}</Pill>}
        </div>}
        {address?.kind === "tailscale" && <CopyValue label="This computer's private address" value={address.url} />}
        <p className="text-[12.5px] text-muted">Can't install Tailscale on your phone? <button type="button" className="text-accent underline-offset-2 hover:underline" onClick={() => { setTunnelActionError(""); setVia("cloudflare"); }}>Use a Cloudflare link instead</button></p>
      </>,
    } : {
      id: "remote-cloudflare", title: "Make a public Cloudflare link", device: "this", docs: REMOTE_DOCS.cloudflare, checks: cfChecks,
      body: <>
        <p className="text-[13px] leading-5 text-muted">A Cloudflare link<HelpTip topic="cloudflareLink" /> works from any network with no account. Anyone with the link sees your sign-in page, so it needs a password<HelpTip topic="password" />. The address changes every time Threebot restarts.</p>
        {!accessError && !access?.landingOnly && access?.password && !access.password.set && !access.password.fromEnv && <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); const value = password; setPassword(""); void accessAction("password", () => api.setPassword(value)); }}>
          <input type="password" autoComplete="new-password" aria-label="Threebot password" placeholder="Password (8+ characters)" minLength={8} required value={password} onChange={(event) => setPassword(event.target.value)} className="settings-input w-56 max-w-full" />
          <Pill type="submit" disabled={busy !== null || password.length < 8}>{busy === "password" ? "Saving…" : "Save password"}</Pill>
        </form>}
        {!accessError && !access?.landingOnly && access?.password?.set && access.tunnel && !access.tunnel.enabled && !showTunnelRetry && <Pill disabled={busy !== null} onClick={() => void accessAction("tunnel", () => api.tunnel(true))}>{busy === "tunnel" ? "Starting…" : "Turn on Cloudflare link"}</Pill>}
        {showTunnelRetry && <Pill variant="soft" disabled={busy !== null} onClick={() => void accessAction("tunnel", () => api.tunnel(true))}>{busy === "tunnel" ? "Retrying…" : "Retry Cloudflare link"}</Pill>}
        {!accessChecking && !accessError && !access?.landingOnly && access?.tunnel?.enabled && access.tunnel.url && <CopyValue label="This computer's public address" value={access.tunnel.url} />}
        <p className="text-[12.5px] text-muted">Prefer a private link? <button type="button" className="text-accent underline-offset-2 hover:underline" onClick={() => { setTailscaleActionError(""); setVia("tailscale"); }}>Use Tailscale instead</button></p>
      </>,
    },
    {
      id: "remote-phone", title: "Open Threebot on your phone", device: "phone", docs: via === "cloudflare" ? REMOTE_DOCS.cloudflare : REMOTE_DOCS.phone,
      checks: [accessChecking
        ? checkingNotice("access", "Checking remote address")
        : via === "cloudflare" && !access?.landingOnly && phoneTunnelError
          ? { id: "phone-address", label: "There's an address your phone can open", status: "fail", problem: `The Cloudflare tunnel didn't start: ${phoneTunnelError}`, fix: "Check this computer can reach Cloudflare on outbound TCP port 7844, then choose Retry Cloudflare link below.", docs: REMOTE_DOCS.firewall }
          : accessError
            ? unknownAccess(accessError)
            : address
              ? { id: "phone-address", label: "There's an address your phone can open", status: "pass", detail: address.url }
              : via === "cloudflare" && access?.landingOnly
                ? { id: "phone-address", label: "There's an address your phone can open", status: "fail", problem: "PUBLIC_LANDING_ONLY is enabled, so public Cloudflare links only serve the landing page and cannot open the Threebot app.", fix: "Switch to Tailscale, or unset PUBLIC_LANDING_ONLY in ~/.threebot/.env and restart Threebot.", docs: REMOTE_DOCS.cloudflare }
                : via === "cloudflare"
                  ? {
                    id: "phone-address",
                    label: "There's an address your phone can open",
                    status: "fail",
                    problem: "No Cloudflare link is running yet, so your phone has nothing to open.",
                    fix: showTunnelRetry
                      ? "Choose Retry Cloudflare link below, or go back a step."
                      : showTunnelTurnOn
                        ? "Choose Turn on Cloudflare link below, or go back a step."
                        : "Go back a step to set a password and turn on the Cloudflare link.",
                    docs: REMOTE_DOCS.cloudflare,
                  }
                  : { id: "phone-address", label: "There's an address your phone can open", status: "fail", problem: "This Threebot has no remote address yet, so your phone has nothing to open.", fix: "Go back a step and finish Tailscale or switch to a Cloudflare link.", docs: REMOTE_DOCS.remote }],
      body: <>
        {address && <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
          <QrCode url={address.url} className="size-36" />
          <div className="w-full min-w-0 flex-1"><CopyValue label="Address to open on your phone" value={address.url} device="phone" /></div>
        </div>}
        {!accessChecking && !address && via === "cloudflare" && (showTunnelRetry || showTunnelTurnOn) && (
          <div><Pill variant={showTunnelRetry ? "soft" : "primary"} disabled={busy !== null} onClick={() => void accessAction("tunnel", () => api.tunnel(true))}>
            {busy === "tunnel" ? (showTunnelRetry ? "Retrying…" : "Starting…") : (showTunnelRetry ? "Retry Cloudflare link" : "Turn on Cloudflare link")}
          </Pill></div>
        )}
        <Steps items={[
          ...(address?.kind === "tailscale" ? ["Install Tailscale on your phone and sign in with the same account as this computer."] : []),
          "Scan the QR code with the camera, or type the address into Safari (iPhone) or Chrome (Android).",
          ...(address?.kind === "cloudflare" ? ["Sign in with your Threebot password."] : []),
          "Add it to your Home Screen from the browser's Share or ⋮ menu, then open Threebot from the new icon.",
          <>Turn on <strong>Settings → Notifications → Push notifications</strong> on the phone.</>,
        ]} />
        <p className="text-[12.5px] leading-5 text-muted">
          {via === "cloudflare" || address?.kind === "cloudflare"
            ? "The Cloudflare address changes when Threebot restarts. Scan the new code then. If the page doesn't open, check this computer is awake and scan the latest QR code. "
            : "If the page doesn't open, check Tailscale is on and signed in on the phone, and that this computer is awake. "}
          More phone tips: <a href={OTHER_DOCS.phoneAccess} target="_blank" rel="noreferrer" className="text-accent underline-offset-2 hover:underline">Use T3 Code from your phone</a>.
        </p>
      </>,
    },
  ];

  // ---------- T3 machine linking ----------
  const linkChecks = machineLinkChecks(machines, machinesError);
  const preferred = settings?.codingWork?.preferred;
  const directPeers = others.filter((machine) => machine.route === "direct");
  const machineSteps: Step[] = [
    {
      id: "machines-prepare", title: "Get the other computer ready", device: "other", docs: REMOTE_DOCS.macWindows,
      checks: [accessChecking
        ? checkingNotice("access", "Checking Tailscale status")
        : accessError
          ? unknownAccess(accessError)
          : ts?.running !== false && ts?.installed && !ts?.needsLogin
            ? { id: "ts-this", label: "Tailscale runs on this computer (optional)", status: "pass", detail: "Computers on different networks can reach each other privately." }
            : { id: "ts-this", label: "Tailscale runs on this computer (optional)", status: "pending", detail: "Only needed when the two computers aren't on the same home or office network." }],
      body: <>
        <p className="text-[13px] leading-5 text-muted">T3 machine linking<HelpTip topic="machineLinking" /> lets your Bots code, build and test on another computer that runs T3 Code, such as a Windows PC next to your Mac.</p>
        <Steps items={[
          <>Install and open <a href="https://t3.codes" target="_blank" rel="noreferrer" className="text-accent underline-offset-2 hover:underline">T3 Code</a>, and sign in to an AI provider.</>,
          "If it's on a different network, install Tailscale there and sign in with the same account as this computer.",
          "Keep it awake while you set it up.",
        ]} />
      </>,
    },
    {
      id: "machines-link", title: "Link it in T3 Code", device: "this", docs: REMOTE_DOCS.macWindows,
      checks: machinesChecking ? [checkingNotice("machines", "Checking linked machines")] : linkChecks.filter((check) => check.id !== "peer-direct"),
      body: <>
        <Steps items={[
          <>In <strong>T3 Code</strong> on this computer, open <strong>Settings → Connections → Linked environments</strong>.</>,
          "Add the other computer and accept the link there if T3 Code asks.",
          "Come back here and choose Check again. It shows up within a few seconds.",
        ]} />
      </>,
    },
    {
      id: "machines-direct", title: "Connect directly", device: "this", docs: REMOTE_DOCS.pairing,
      checks: machinesChecking ? [checkingNotice("peer-direct", "Checking direct connection")] : linkChecks.filter((check) => check.id === "peer-direct"),
      body: <>
        <p className="text-[13px] leading-5 text-muted">A direct route<HelpTip topic="route" /> lets Threebot open files, live threads and MCP servers there and hand threads off. Choose <strong>Connect</strong> when it's offered. Otherwise choose <strong>Pair</strong> and paste a code made on the other computer.</p>
        {others.length > 0 && <ul className="divide-y divide-line rounded-xl border border-line">
          {others.map((machine) => <li key={machine.environmentId} data-wizard-machine={machine.environmentId} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
            <span className="min-w-0 flex-1"><span className="block text-[13.5px] font-medium">{machine.label}</span><span className="block text-[12px] text-muted">{machineRouteLabel(machine)}</span></span>
            <PairControl machine={machine} />
          </li>)}
        </ul>}
        <CopyValue label="Command for a pairing code" value={PAIRING_COMMAND} device="other" />
      </>,
    },
    {
      id: "machines-work", title: "Choose where coding work runs", device: "this", docs: REMOTE_DOCS.macWindows,
      checks: machinesChecking ? [checkingNotice("machines", "Checking linked machines")] : [
        ...(machinesError ? [{ id: "machines", label: "Read the machines T3 Code knows", status: "fail" as const, problem: `Threebot couldn't read its machines list: ${machinesError}`, fix: "Make sure Threebot is still running on this computer, then choose Check again." }] : []),
        preferred && preferred.environmentId !== "local"
          ? { id: "coding-work", label: "Bots code on your other computer", status: "pass" as const, detail: `Bots start coding work on ${preferred.label}, and use this computer while it's away.` }
          : { id: "coding-work", label: "Bots code on your other computer", status: "pending" as const, detail: "Bots still do coding work on this computer.", fix: directPeers.length ? "Pick a computer below." : "Connect a computer directly first (previous step)." },
      ],
      body: <>
        <p className="text-[13px] leading-5 text-muted">Where coding work runs<HelpTip topic="codingWork" /> picks the computer Bots use for repos, builds and tests. Each Bot can still choose differently in its details.</p>
        <div className="flex flex-wrap gap-2">
          {directPeers.map((machine) => <Pill key={machine.environmentId} variant={preferred?.environmentId === machine.environmentId ? "primary" : "soft"} disabled={busy !== null}
            onClick={() => void act("work", async () => { await saveSettings({ codingWork: { preferred: { environmentId: machine.environmentId, label: machine.label }, fallback: { environmentId: "local", label: "This machine" } } }); toast(`Bots now code on ${machine.label}`); })}>
            Use {machine.label} for coding work
          </Pill>)}
        </div>
      </>,
    },
  ];

  // ---------- Threebot node sync ----------
  const addressChecks = clusterChecking ? [checkingNotice("cluster", "Checking node sync status")] : nodeAddressChecks(cluster, clusterError);
  const candidates = joinCandidates(machines);
  const activeJoinCode = joinCode && (!Number.isFinite(Date.parse(joinCode.expiresAt)) || Date.parse(joinCode.expiresAt) > Date.now()) ? joinCode : null;
  const primaryUrl = activeJoinCode?.primaryUrl ?? cluster?.primaryUrl ?? null;
  const joinValues = activeJoinCode && <div className="space-y-2">
    {activeJoinCode.primaryUrl && <CopyValue label="Primary node's address" value={activeJoinCode.primaryUrl} device="other" />}
    <CopyValue label="Join code" value={activeJoinCode.code} device="other" />
    <p className="text-[12px] text-muted">The code works once, until {new Date(activeJoinCode.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.</p>
  </div>;
  const nodeSteps: Step[] = [
    {
      id: "nodes-address", title: "Give both computers a private address", device: "both", docs: REMOTE_DOCS.twoNodes, checks: addressChecks,
      body: <>
        <p className="text-[13px] leading-5 text-muted">Node sync<HelpTip topic="nodeSync" /> copies Bot profiles, memory, context snapshots and the encrypted Vault between two computers that both run Threebot. Each one needs a private https address<HelpTip topic="primaryAddress" /> the other can reach.</p>
        <Steps items={[
          <>Install Threebot on both computers and run <code>threebot up</code>.</>,
          <>On both, turn on Tailscale in <strong>Settings → Remote access</strong>.</>,
        ]} />
        {!localOnly && !clusterChecking && addressChecks.some((check) => check.id === "node-address" && check.status === "fail") && !cluster?.primaryUrl &&
          <Pill variant="soft" onClick={() => { setGoal("remote"); setIndex(0); }}>Set up remote access first</Pill>}
      </>,
    },
    {
      id: "nodes-code", title: "Make a join code on the primary", device: "primary", docs: REMOTE_DOCS.twoNodes,
      checks: [
        ...(machinesChecking ? [checkingNotice("gateway", "Checking other Threebot nodes")] : gatewayChecks(machines, machinesError)),
        clusterChecking
          ? checkingNotice("join-code", "Checking join code status")
          : clusterError
            ? { id: "join-code", label: "A join code is ready", status: "fail" as const, problem: `Threebot couldn't read its node sync status: ${clusterError}`, fix: "Make sure Threebot is still running on this computer, then choose Check again." }
            : activeJoinCode
              ? { id: "join-code", label: "A join code is ready", status: "pass" as const, detail: "Use it on your other computer within 10 minutes." }
              : { id: "join-code", label: "A join code is ready", status: "pending" as const, detail: "Generate one below." },
      ],
      body: <>
        <p className="text-[13px] leading-5 text-muted">The primary is the computer whose Bots and Vault you keep, such as an always-on NAS. Do this step there; the other computer joins it.</p>
        <Pill disabled={busy !== null || !cluster?.enabled || Boolean(clusterError)} onClick={() => void makeCode()}>{busy === "code" ? "Generating…" : activeJoinCode ? "Generate a new join code" : "Generate join code"}</Pill>
        {joinValues}
        {activeJoinCode && !activeJoinCode.primaryUrl && <p className="text-[12.5px] text-danger">This computer has no private https address yet. Turn on Tailscale in Remote access, then generate a new code.</p>}
        <p className="text-[12.5px] text-muted">The join code<HelpTip topic="joinCode" /> is different from a T3 pairing code.</p>
      </>,
    },
    {
      id: "nodes-join", title: "Join from the other computer", device: "other", docs: REMOTE_DOCS.twoNodes,
      checks: clusterChecking ? [checkingNotice("peer-sync", "Checking node sync status")] : peerSyncChecks(cluster, clusterError),
      body: <>
        <Steps items={[
          <>On the other computer, open <strong>Settings → Machines → Threebot node sync &amp; failover</strong> and choose <strong>Join another node</strong>.</>,
          "Paste the primary's address and the join code, then choose Join.",
          "Join from the computer whose Vault is still empty, so both can open the same Vault.",
        ]} />
        {joinValues}
        {!activeJoinCode && primaryUrl && <CopyValue label="Primary node's address" value={primaryUrl} device="other" />}
        <div className="rounded-xl border border-line p-3">
          {!joining
            ? <button type="button" className="text-[13px] text-accent underline-offset-2 hover:underline" onClick={() => setJoining(true)}>Is this the computer that joins? Join from here</button>
            : <form className="space-y-2" aria-label="Join another node" onSubmit={(event) => { event.preventDefault(); void act("join", async () => {
              const mutGen = ++clusterMutationGen.current;
              clusterMutationsInFlight.current += 1;
              setJoinError(null);
              setJoinDiagnostic(null);
              try {
                const result = await api.clusterJoin(peerUrl.trim(), codeInput.trim());
                if (mutGen === clusterMutationGen.current && mounted.current) {
                  clusterAppliedGen.current += 1;
                  setCodeInput(""); setJoining(false);
                }
                toast(result.synced.error ? `Joined, but the first sync failed: ${result.synced.error}` : "Joined Threebot failover cluster");
                void refreshBots();
              } catch (error) {
                if (mutGen === clusterMutationGen.current && mounted.current) {
                  setJoinError(message(error, "Couldn't join node"));
                  setJoinDiagnostic(extractPeerDiagnostic(error));
                }
                throw error;
              } finally {
                clusterMutationsInFlight.current = Math.max(0, clusterMutationsInFlight.current - 1);
              }
              await refresh();
            }); }}>
              <p className="text-[12.5px] leading-5 text-muted"><DeviceBadge device="this" /> Paste the address and code from the primary's <strong>Generate join code</strong> panel. If joining fails, make a fresh code there and check the address opens in a browser on this computer.</p>
              {candidates.length > 0 && <div className="flex flex-wrap gap-2">
                {candidates.map(({ machine, url }) => <Pill key={machine.environmentId} variant={peerUrl === url ? "primary" : "soft"} onClick={() => { setPeerUrl(url); setJoinError(null); setJoinDiagnostic(null); }}>{machine.label} · <span className="break-all font-mono">{url}</span></Pill>)}
              </div>}
              <input type="url" aria-label="Primary node's address" value={peerUrl} onChange={(event) => { setPeerUrl(event.target.value); setJoinError(null); setJoinDiagnostic(null); }} placeholder="https://nas.tail1234.ts.net:8443" className="settings-input w-full" />
              <input aria-label="Join code from the primary" value={codeInput} onChange={(event) => { setCodeInput(event.target.value); setJoinError(null); setJoinDiagnostic(null); }} placeholder="TB-XXXXXX-XXXXXX-XXXXXX" className="settings-input w-full font-mono" />
              {joinError && <div role="alert" className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] leading-5 text-danger">
                <div className="break-words">{joinError}</div>
                <PeerDiagnosticMeta diagnostic={joinDiagnostic} />
              </div>}
              <div className="flex gap-2">
                <Pill type="submit" disabled={busy !== null || !peerUrl.trim() || !codeInput.trim()}>{busy === "join" ? "Joining…" : "Join"}</Pill>
                <Pill variant="ghost" onClick={() => { setJoining(false); setJoinError(null); setJoinDiagnostic(null); }}>Cancel</Pill>
              </div>
            </form>}
        </div>
        {(cluster?.peers.length ?? 0) > 0 && <Pill variant="soft" disabled={busy !== null} onClick={() => void act("sync", async () => {
          const mutGen = ++clusterMutationGen.current;
          clusterMutationsInFlight.current += 1;
          try {
            const { results } = await api.clusterSync();
            if (mutGen === clusterMutationGen.current) clusterAppliedGen.current += 1;
            toast(`Synced with ${results.filter((result) => !result.error).length}/${results.length} node${results.length === 1 ? "" : "s"}`);
          } finally {
            clusterMutationsInFlight.current = Math.max(0, clusterMutationsInFlight.current - 1);
          }
          await refresh();
        })}><RefreshCw size={13} aria-hidden="true" />Sync now</Pill>}
      </>,
    },
  ];

  const flows: Record<ConnectionKind, Step[]> = { remote: remoteSteps, machines: machineSteps, nodes: nodeSteps };
  const steps = goal ? flows[goal] : [];
  const step = steps[Math.min(index, steps.length - 1)];
  const type = goal ? CONNECTION_TYPES.find((entry) => entry.kind === goal) : undefined;
  const last = index >= steps.length - 1;

  return <Modal title="Guided setup" onClose={onClose} className="remote-setup-wizard w-[580px] max-w-full">
    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 sm:p-5" data-wizard-goal={goal ?? "pick"} data-wizard-step={step?.id ?? "goal"}>
      {!goal || !step ? <>
        <div>
          <p className="text-[12px] text-muted">Step 1 · Pick your goal</p>
          <h3 className="mt-1 text-[16px] font-semibold">What do you want to set up?</h3>
          <p className="mt-1 text-[13px] leading-5 text-muted">Threebot connects in three different ways. Pick one; you can come back for the others.<HelpTip topic="connectionTypes" /></p>
        </div>
        <div role="group" aria-label="Goals" className="space-y-2">
          {CONNECTION_TYPES.map((entry) => {
            const personalOnly = localOnly && entry.kind === "remote";
            return <button key={entry.kind} type="button" data-goal={entry.kind} disabled={personalOnly} onClick={() => { setGoal(entry.kind); setIndex(0); }}
              className={clsx("flex w-full flex-col items-start gap-1 rounded-xl border px-3.5 py-3 text-left disabled:cursor-default disabled:opacity-60", !personalOnly && "hover:bg-hover", recommended?.kind === entry.kind ? "border-accent" : "border-line")}>
              <span className="flex w-full flex-wrap items-center gap-2"><span className="text-[14px] font-medium">{entry.goal}</span>
                {recommended?.kind === entry.kind && <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent">Recommended for you</span>}</span>
              <span className="text-[12.5px] leading-5 text-muted">{personalOnly ? "Available in the Personal profile. Switch to the Personal profile to set up remote access." : `${entry.title}: ${entry.what}`}</span>
            </button>;
          })}
        </div>
        <a href={REMOTE_DOCS.wizard} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[12.5px] text-accent underline-offset-2 hover:underline">How the guided setup works<ExternalLink size={12} aria-hidden="true" /></a>
      </> : <>
        <div>
          <p className="text-[12px] text-muted">Step {index + 2} of {steps.length + 1} · {type?.title}</p>
          <div className="mt-2"><DeviceBadge device={step.device} /></div>
          <h3 className="mt-2 text-[16px] font-semibold">{step.title}</h3>
        </div>
        <div className="space-y-3">{step.body}</div>
        <div>
          <div className="mb-2 flex items-center gap-2 text-[12.5px] font-medium text-muted">Live checks{checking && <Spinner size={12} />}</div>
          <CheckList checks={step.checks} />
        </div>
        <a href={step.docs} target="_blank" rel="noreferrer" data-step-docs className="inline-flex items-center gap-1 text-[12.5px] text-accent underline-offset-2 hover:underline">Read this step in the guide<ExternalLink size={12} aria-hidden="true" /></a>
      </>}
    </div>
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line p-3">
      {goal && <Pill variant="ghost" onClick={() => { if (index > 0) setIndex(index - 1); else setGoal(null); }}>Back</Pill>}
      {goal && <Pill variant="soft" onClick={() => void refresh()}><RefreshCw size={13} aria-hidden="true" className={checking ? "animate-spin" : undefined} />{checking ? "Checking…" : "Check again"}</Pill>}
      <span className="flex-1" />
      {goal && (last
        ? <Pill onClick={onClose}>Done</Pill>
        : <Pill onClick={() => setIndex(index + 1)}>Next</Pill>)}
      {!goal && <Pill variant="ghost" onClick={onClose}>Close</Pill>}
    </div>
  </Modal>;
}
