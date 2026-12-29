// The three connection types side by side (what it is, when to use it, what it needs, what you can do),
// with a "Recommended for you" badge picked from live state. Settings → Machines shows it in full.
import clsx from "clsx";
import { ExternalLink, Globe, Network, RefreshCcw } from "lucide-react";
import { CONNECTION_TYPES, recommendConnection, type ClusterState, type ConnectionKind } from "../lib/remoteSetup";
import type { AccessState } from "../lib/api";
import type { Machine } from "../lib/types";
import { Pill } from "./ui";

const ICONS: Record<ConnectionKind, React.ReactNode> = {
  remote: <Globe size={16} aria-hidden="true" />,
  machines: <Network size={16} aria-hidden="true" />,
  nodes: <RefreshCcw size={16} aria-hidden="true" />,
};

export function ConnectionTypes({ access, machines, cluster, onSetUp }: {
  access: AccessState | null; machines: Machine[] | null; cluster: ClusterState | null;
  onSetUp: (kind: ConnectionKind) => void;
}) {
  const recommended = recommendConnection({ access, machines, cluster });
  const localOnly = access?.localOnly === true;
  return <section aria-labelledby="connection-types-title" className="connection-types mb-6">
    <h3 id="connection-types-title" className="mb-2 pl-3.5 text-[13px] font-normal text-muted">Three ways to connect</h3>
    <ul className="grid gap-2.5 sm:grid-cols-3">
      {CONNECTION_TYPES.map((type) => {
        const picked = recommended?.kind === type.kind;
        const personalOnly = localOnly && type.kind === "remote";
        return <li key={type.kind} data-connection-type={type.kind} data-recommended={picked || undefined}
          className={clsx("settings-card flex min-w-0 flex-col rounded-[18px] p-3.5", picked && "ring-2 ring-accent/60")}>
          <div className="flex items-start gap-2">
            <span className="mt-0.5 shrink-0 text-muted">{ICONS[type.kind]}</span>
            <span className="min-w-0 flex-1 text-[14px] font-medium leading-5">{type.title}</span>
          </div>
          {picked && <span className="mt-2 self-start rounded-full bg-accent/15 px-2 py-0.5 text-[11.5px] font-medium text-accent">Recommended for you</span>}
          {picked && <p className="mt-1 text-[12px] leading-4 text-muted">{recommended.reason}</p>}
          <dl className="mt-2 flex-1 space-y-1.5 text-[12px] leading-4">
            <div><dt className="font-medium">What it is</dt><dd className="text-muted">{type.what}</dd></div>
            <div><dt className="font-medium">Use it when</dt><dd className="text-muted">{type.when}</dd></div>
            <div><dt className="font-medium">It needs</dt><dd className="text-muted">{type.needs}</dd></div>
            <div><dt className="font-medium">You can</dt><dd className="text-muted">{type.can}</dd></div>
          </dl>
          {personalOnly && <p className="mt-2 text-[12px] leading-4 text-muted">Switch to the Personal profile to set up remote access.</p>}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {!personalOnly && <Pill variant={picked ? "primary" : "soft"} onClick={() => onSetUp(type.kind)} aria-label={`Set up ${type.title}`}>Set up</Pill>}
            <a href={type.docs} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[12px] text-muted underline-offset-2 hover:text-fg hover:underline">
              Guide<ExternalLink size={11} aria-hidden="true" /><span className="sr-only"> for {type.title}</span>
            </a>
          </div>
        </li>;
      })}
    </ul>
  </section>;
}
