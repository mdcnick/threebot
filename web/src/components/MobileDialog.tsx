import { useEffect, useState } from "react";
import { api, type AccessState } from "../lib/api";
import { mobileLink, type MobileLink } from "../lib/mobileLink";
import { REMOTE_DOCS, type HelpTopicId } from "../lib/remoteSetup";
import { openDialog, useApp } from "../store";
import { HelpTip } from "./HelpTip";
import { QrCode } from "./QrCode";
import { Address } from "./RemoteAccessPane";
import { Modal, Pill, Spinner } from "./ui";

/** Opens Settings › Remote access in place of this dialog. */
function openRemoteAccess() {
  useApp.setState({ settingsPane: "access" });
  openDialog("settings");
}

function Steps({ items }: { items: string[] }) {
  return <ol className="space-y-2">
    {items.map((text, index) => <li key={index} className="flex items-start gap-2.5 text-[13px] leading-5">
      <span aria-hidden="true" className="mt-0.5 grid size-[18px] shrink-0 place-items-center rounded-full bg-hover text-[11px] text-muted">{index + 1}</span>
      <span className="min-w-0">{text}</span>
    </li>)}
  </ol>;
}

/** What this popup is for, where its values come from, what happens next and what to do if it fails. */
function Guidance({ items }: { items: [string, React.ReactNode][] }) {
  return <dl className="mobile-guidance mt-4 space-y-1.5 rounded-xl bg-hover/60 p-3 text-[12.5px] leading-5">
    {items.map(([term, text]) => <div key={term}><dt className="inline font-medium">{term} </dt><dd className="inline text-muted">{text}</dd></div>)}
  </dl>;
}

function GuideLink({ href, children }: { href: string; children: React.ReactNode }) {
  return <a href={href} target="_blank" rel="noreferrer" className="text-accent underline-offset-2 hover:underline">{children}</a>;
}

function Option({ title, badge, text, items, topic }: { title: string; badge?: string; text: string; items: string[]; topic?: HelpTopicId }) {
  return <div className="rounded-xl border border-line p-3.5">
    <div className="flex items-center gap-2">
      <span className="inline-flex items-center text-[14px] font-medium">{title}{topic && <HelpTip topic={topic} />}</span>
      {badge && <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted">{badge}</span>}
    </div>
    <p className="mt-1 text-[12.5px] leading-5 text-muted">{text}</p>
    <div className="mt-3"><Steps items={items} /></div>
  </div>;
}

function LinkView({ link }: { link: MobileLink }) {
  if (link.kind === "none") return <>
    <div className="min-h-0 overflow-y-auto p-4">
      <p className="text-[13px] leading-5 text-muted">This puts Threebot on your phone's Home Screen. Your phone needs an https address that reaches this computer, and there isn't one yet. Pick one.</p>
      <div className="mt-3 space-y-3">
        <Option title="Tailscale" topic="tailscale" badge="Recommended" text="Private and fixed link, free for personal use."
          items={["Install Tailscale on this computer and your phone, same account.", "In the Tailscale admin, turn on HTTPS certificates.", "Turn on Tailscale in Remote access."]} />
        <Option title="Cloudflare link" topic="cloudflareLink" text="No account needed. Public link behind your Threebot password; it changes on every restart."
          items={["Set a password in Remote access.", "Turn on Cloudflare link."]} />
      </div>
      <Guidance items={[
        ["Where:", "Both options are switched on in Settings → Remote access on this computer. Tailscale also needs the Tailscale app on your phone."],
        ["What happens next:", "Come back here and a QR code appears. Scan it with your phone's camera."],
        ["If it fails:", <>Remote access shows what's missing. The <GuideLink href={REMOTE_DOCS.phone}>step-by-step guide</GuideLink> covers each device.</>],
      ]} />
    </div>
    <div className="shrink-0 border-t border-line p-3">
      <Pill className="h-10 w-full" onClick={openRemoteAccess}>Open Remote access</Pill>
    </div>
  </>;
  return <div className="min-h-0 overflow-y-auto p-4">
    <p className="mb-4 text-[13px] leading-5 text-muted">Scan with your phone's camera.</p>
    <div className="flex flex-col items-center gap-2"><QrCode url={link.url} className="size-[184px]" /><Address url={link.url} /></div>
    {link.kind === "tailscale" ? <>
      <div className="mt-4"><Steps items={["Install Tailscale on your phone and sign in with the same account.", "Scan the code and open the link.", "Add it to your Home Screen from the browser's Share or ⋮ menu, so it opens like an app."]} /></div>
      <p className="mt-4 text-[12.5px] leading-5 text-muted">Private: only you can open it, from devices on your tailnet. Works while this computer is awake.</p>
      <p className="mt-2 text-[12.5px] text-muted">Can't use Tailscale on this phone? <button type="button" onClick={openRemoteAccess} className="text-accent underline-offset-2 hover:underline">Use a Cloudflare link instead</button></p>
      <Guidance items={[
        ["What this is:", <>This computer's private Tailscale address<HelpTip topic="tailscale" />. Only devices signed in to your Tailscale account can open it.</>],
        ["If it doesn't open:", <>Check Tailscale is on and signed in on the phone with the same account, and that this computer is awake. See <GuideLink href={REMOTE_DOCS.troubleshooting}>troubleshooting</GuideLink>.</>],
      ]} />
    </> : <>
      <div className="mt-4"><Steps items={["Scan the code and sign in with your Threebot password.", "Add it to your Home Screen from the browser's Share or ⋮ menu."]} /></div>
      <p className="mt-4 text-[12.5px] leading-5 text-muted">Public link: anyone who has it sees the sign-in page. It changes each time Threebot restarts, so scan again then. For a fixed private link, set up Tailscale.</p>
      <Guidance items={[
        ["What this is:", <>A public Cloudflare link<HelpTip topic="cloudflareLink" /> to this computer, protected by your Threebot password.</>],
        ["If it doesn't open:", <>Scan the newest code (old links stop working after a restart) and check this computer is awake. See <GuideLink href={REMOTE_DOCS.troubleshooting}>troubleshooting</GuideLink>.</>],
      ]} />
    </>}
  </div>;
}

/** Account menu → "Get Threebot for mobile": a QR code that opens Threebot on the phone. */
export function MobileDialog() {
  const [state, setState] = useState<AccessState | null>(null);
  const [error, setError] = useState("");
  const load = async () => {
    try { setState(await api.access()); setError(""); }
    catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); }
  };
  useEffect(() => { void load(); }, []);

  return <Modal title="Get Threebot for mobile" onClose={() => openDialog(null)} className="w-[420px] max-w-full">
    {!state
      ? <div className="min-h-0 overflow-y-auto p-4">
        {error
          ? <div className="flex flex-col items-center gap-3 py-6 text-center">
            <p role="alert" className="text-[13px] text-danger">{error}</p>
            <Pill onClick={() => void load()}>Retry</Pill>
          </div>
          : <div role="status" className="grid h-24 place-items-center"><Spinner size={18} /></div>}
      </div>
      : state.localOnly
        ? <div className="min-h-0 overflow-y-auto p-4"><p className="text-[13px] leading-5 text-muted">This profile is only available on this device. Switch to the Personal profile to set up mobile access.</p></div>
        : <LinkView link={mobileLink(state)} />}
  </Modal>;
}
