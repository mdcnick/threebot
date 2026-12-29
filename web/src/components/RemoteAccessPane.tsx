import { useEffect, useState } from "react";
import { Compass, Copy, ExternalLink, RefreshCw } from "lucide-react";
import { api, type AccessState } from "../lib/api";
import { OTHER_DOCS } from "../lib/remoteSetup";
import { toast, useApp } from "../store";
import { HelpTip, TitleWithHelp } from "./HelpTip";
import { QrCode } from "./QrCode";
import { RemoteSetupWizard } from "./RemoteSetupWizard";
import { message } from "./RemoteAccess";
import { Group, Row } from "./SettingsParts";
import { IconButton, Pill, Spinner, Switch } from "./ui";

const ACCESS_GUIDE = OTHER_DOCS.cloudflareAccess;

async function copy(text: string) {
  try { await navigator.clipboard.writeText(text); toast("Link copied"); } catch { toast(text); }
}

function Link({ href, children }: { href: string; children: React.ReactNode }) {
  return <a href={href} target="_blank" rel="noopener noreferrer" className="inline-flex shrink-0 items-center gap-1 rounded-full bg-hover px-3 py-1.5 text-[13px] hover:bg-active">{children}<ExternalLink size={13} aria-hidden="true" /></a>;
}

export function Address({ url }: { url: string }) {
  return <span className="mt-1 flex min-w-0 items-center gap-1.5">
    <a href={url} target="_blank" rel="noopener noreferrer" className="min-w-0 truncate text-accent underline-offset-2 hover:underline">{url}</a>
    <IconButton type="button" onClick={() => void copy(url)} aria-label="Copy link" title="Copy link" className="size-7 shrink-0"><Copy size={14} /></IconButton>
  </span>;
}

/** `divider` draws the line under it when another row follows. */
function ScanLink({ url, divider }: { url: string; divider?: boolean }) {
  const onThisLink = new URL(url).origin === window.location.origin;
  return <div className={`items-center gap-3 px-5 pb-3.5 text-[12.5px] leading-5 text-muted ${divider ? "border-b border-line" : ""} ${onThisLink ? "hidden sm:flex" : "flex"}`}>
    <QrCode url={url} className="size-36" />
    <p>Scan with your phone to open Threebot, then add it to your Home Screen.</p>
  </div>;
}

/** Settings → Remote access: the one-click Tailscale and Cloudflare setups. */
export function RemoteAccessPane() {
  const [state, setState] = useState<AccessState | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [wizard, setWizard] = useState(false);

  const load = async () => {
    try { setState(await api.access()); setError(""); } catch (e) { setError(message(e)); }
  };
  /** After a change that failed: what is really on, with the reason left on screen. */
  const reread = async () => {
    try { setState(await api.access()); } catch { /* the failure already shows */ }
  };
  useEffect(() => { void load(); }, []);

  const act = async (name: string, run: () => Promise<AccessState>) => {
    setBusy(name);
    try { setState(await run()); setError(""); }
    catch (e) { setError(message(e)); void reread(); }
    finally { setBusy(null); }
  };

  if (!state) return <>{error ? <p role="alert" className="text-[13px] text-danger">{error}</p> : <div role="status" className="grid h-24 place-items-center"><Spinner /></div>}</>;
  const passwordRow = (
    <Row title={<TitleWithHelp topic="password">Password</TitleWithHelp>} desc={state.password.fromEnv ? "Set by BOT_PASSWORD in .env." : state.password.set ? "Set. Changing it signs out every other device." : state.localOnly ? "Require a password to open this profile." : "Anyone with a public link sees the sign-in page first, so set a password before turning one on."}>
      {!state.password.fromEnv && <form className="flex max-w-full flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); const value = password; setPassword(""); void act("password", () => api.setPassword(value)); }}>
        <input type="password" autoComplete="new-password" aria-label={state.password.set ? "New password" : "Password"} placeholder={state.password.set ? "New password" : "Password"} minLength={8} required value={password} onChange={(e) => setPassword(e.target.value)} className="settings-input w-40" />
        <Pill type="submit" variant="soft" disabled={busy !== null || password.length < 8}>{busy === "password" ? "Saving…" : "Save"}</Pill>
      </form>}
    </Row>
  );
  if (state.localOnly) return <>
    <p className="mb-5 text-[13px] leading-5 text-muted">This profile is available on this device. Remote access is configured in the Personal profile.</p>
    {error && <p role="alert" className="mb-4 text-[13px] text-danger">{error}</p>}
    <Group title="Local sign-in">{passwordRow}</Group>
  </>;
  const ts = state.tailscale, tunnel = state.tunnel;

  const tsError = !ts.running ? ts.error?.trim() : "";
  let tsDesc: React.ReactNode, tsAction: React.ReactNode = null;
  if (ts.fromEnv) tsDesc = <>Set up in .env (TAILNET_PORT).{ts.url && <Address url={ts.url} />}{tsError && <span className="mt-1 block break-words font-mono text-[11.5px]">{tsError}</span>}</>;
  else if (!ts.installed) { tsDesc = "Tailscale isn't installed on this machine."; tsAction = <Link href="https://tailscale.com/download">Get Tailscale</Link>; }
  else if (ts.needsLogin) { tsDesc = "Tailscale is signed out on this machine."; tsAction = ts.authUrl ? <Link href={ts.authUrl}>Sign in</Link> : <span className="text-[12.5px] text-muted">Open Tailscale and sign in</span>; }
  else if (!ts.running) tsDesc = tsError
    ? <>Couldn't reach Tailscale. Start it, then check again.<span className="mt-1 block break-words font-mono text-[11.5px]">{tsError}</span></>
    : "Tailscale isn't running on this machine. Start it, then check again.";
  else if (!ts.https) { tsDesc = "HTTPS certificates are off for your tailnet. Threebot needs them to work as an app on your phone."; tsAction = <Link href="https://login.tailscale.com/admin/dns">Turn on HTTPS</Link>; }
  else if (ts.enabled && ts.url) {
    tsDesc = <>{ts.serving === false ? "Tailscale isn't serving this link right now. Turn it off and on again." : `Only ${ts.users.join(", ")} can open it, from devices on your tailnet.`}<Address url={ts.url} /></>;
    tsAction = <Pill variant="soft" disabled={busy !== null} onClick={() => void act("tailscale", () => api.tailscale(false))}>{busy === "tailscale" ? "Turning off…" : "Turn off"}</Pill>;
  } else {
    tsDesc = `A private https link that only ${ts.login ?? "you"} can open, from devices on your tailnet.`;
    tsAction = <Pill disabled={busy !== null} onClick={() => void act("tailscale", () => api.tailscale(true))}>{busy === "tailscale" ? "Setting up…" : "Turn on"}</Pill>;
  }

  // The shared URL rides on the Tailscale link, so it is only offered once that link is on.
  const service = (ts.fromEnv || ts.enabled) && ts.running && ts.https && ts.service?.supported ? ts.service : null;
  let serviceDesc: React.ReactNode = null;
  if (service) {
    const label = service.name.replace(/^svc:/, "");
    if (!service.enabled) serviceDesc = <>One permanent link that outlives any one machine. Turn it on here and on your other machine, such as a NAS and a Mac, and Tailscale opens whichever is up.
      {!service.tagged && <><span className="mt-1 block">Tailscale only lets tagged machines host a Service. Tag this machine in the Tailscale admin console first.</span>
        <span className="mt-2 flex text-fg"><Link href="https://login.tailscale.com/admin/machines">Machines</Link></span></>}</>;
    else if (!service.serving) serviceDesc = <>Tailscale isn't serving the shared link from this machine right now. Turn it off and on again.{service.url && <Address url={service.url} />}</>;
    else if (!service.approved) serviceDesc = <>Waiting for Tailscale. Add a Service named <code>{label}</code> in the admin console and approve this machine as a host, then check again.{service.url && <Address url={service.url} />}
      <span className="mt-2 flex flex-wrap items-center gap-2 text-fg"><Link href="https://login.tailscale.com/admin/services">Services</Link>
        <Pill variant="soft" disabled={busy !== null} onClick={() => void act("check", api.access)}>{busy === "check" ? "Checking…" : "Check again"}</Pill></span></>;
    else serviceDesc = <>This machine answers at the shared link. Turn it on on your other machine too, and the link keeps working when either one is off.{service.url && <Address url={service.url} />}</>;
  }

  return <>
    <p className="mb-3 text-[13px] leading-5 text-muted">Open Threebot on your phone and other computers. Tailscale keeps it private to your own devices. A Cloudflare link works from anywhere and asks for a password.</p>
    <div className="remote-access-guide mb-5 flex flex-wrap items-center gap-2 rounded-xl bg-active px-3.5 py-3 text-[12.5px] text-muted">
      <span className="min-w-0 flex-1">Remote access is one of three ways Threebot connects. Linking another computer or syncing two Threebots lives in Machines.<HelpTip topic="connectionTypes" /></span>
      <Pill variant="soft" onClick={() => useApp.setState({ settingsPane: "machines" })}>Compare connection types</Pill>
      <Pill onClick={() => setWizard(true)}><Compass size={14} aria-hidden="true" />Guided setup</Pill>
    </div>
    {wizard && <RemoteSetupWizard initialGoal="remote" onClose={() => { setWizard(false); void load(); }} />}
    {error && <p role="alert" className="mb-4 rounded-xl bg-danger/10 px-3.5 py-3 text-[13px] text-danger">{error}</p>}
    <Group title="Private · Tailscale">
      <Row title={<TitleWithHelp topic="tailscale">Tailscale</TitleWithHelp>} desc={tsDesc}>
        {tsAction}
        {!ts.enabled && !ts.fromEnv && <IconButton type="button" onClick={() => void act("check", api.access)} aria-label="Check again" title="Check again" className="size-8"><RefreshCw size={14} /></IconButton>}
      </Row>
      {(ts.fromEnv || (ts.enabled && ts.https)) && ts.serving !== false && ts.url && <ScanLink url={ts.url} divider={Boolean(service)} />}
      {service && <Row title={<TitleWithHelp topic="tailscaleService">Shared failover URL (Tailscale Service)</TitleWithHelp>} desc={serviceDesc}>
        <Switch checked={service.enabled} onChange={(on) => void act("service", () => api.tailscaleService(on))} label="Shared failover URL" busy={busy === "service"} disabled={busy !== null} />
      </Row>}
    </Group>
    <Group title="Your own domain · Google sign-in">
      <Row title={<TitleWithHelp topic="cloudflareAccess">Cloudflare Access</TitleWithHelp>} desc={state.cloudflareAccess ? <>On. {state.cloudflareAccess.emails.join(", ")} can sign in with Google on your domain.{state.cloudflareAccess.url && <Address url={state.cloudflareAccess.url} />}</> : "Put Threebot on your own domain and sign in with Google instead of a password. Takes about 15 minutes in Cloudflare and Google."}>
        {!state.cloudflareAccess && <Link href={ACCESS_GUIDE}>Guide</Link>}
      </Row>
      {state.cloudflareAccess?.url && <ScanLink url={state.cloudflareAccess.url} />}
    </Group>
    <Group title="Public link · Cloudflare">
      {passwordRow}
      <Row title={<TitleWithHelp topic="cloudflareLink">Cloudflare link</TitleWithHelp>} desc={(tunnel.url ? undefined : tunnel.error ?? (tunnel.enabled ? "Starting a fresh link. The old one stopped working when cloudflared restarted." : "A trycloudflare.com link with no account needed. It changes each time Threebot restarts."))}>
        {tunnel.enabled
          ? <Pill variant="soft" disabled={busy !== null} onClick={() => void act("tunnel", () => api.tunnel(false))}>{busy === "tunnel" ? "Turning off…" : "Turn off"}</Pill>
          : <Pill disabled={busy !== null || !state.password.set} title={state.password.set ? undefined : "Set a password first"} onClick={() => void act("tunnel", () => api.tunnel(true))}>{busy === "tunnel" ? (tunnel.available ? "Starting…" : "Downloading cloudflared…") : "Turn on"}</Pill>}
      </Row>
      {tunnel.url && <div className="px-5 pb-3.5 text-[12.5px] text-muted">Anyone with this link sees the sign-in page.<Address url={tunnel.url} /></div>}
      {!state.landingOnly && tunnel.enabled && tunnel.url && <ScanLink url={tunnel.url} />}
    </Group>
  </>;
}
