// Plain-English help for Threebot's connection types: docs links, the "Recommended for you" pick and the
// live checks the guided setup runs. Pure functions over what the gateway already reports (api.access(),
// api.machines(), api.clusterStatus()), so the panes, the wizard and the tests share one source of truth.
import type { AccessState } from "./api";
import type { Machine, PeerDiagnostic } from "./types";
import { REMOTE_DOCS } from "./helpTopics";

export { DOCS_ORIGIN, docsUrl, HELP, OTHER_DOCS, REMOTE_DOCS, type HelpTopic, type HelpTopicId } from "./helpTopics";

// ---------- the three connection types ----------

export type ConnectionKind = "remote" | "machines" | "nodes";
export type RemoteVia = "tailscale" | "cloudflare";

export type ClusterState = {
  enabled: boolean;
  peers: Array<{ id?: string; label: string; url: string; lastSyncedAt: string | null; lastError: string | null; lastDiagnostic?: PeerDiagnostic | null }>;
  primaryUrl?: string | null;
  primaryUrlAccess?: "private" | "public" | "unverified" | null;
  activeJoinCode?: { expiresAt: string } | null;
};

export type ConnectionType = {
  kind: ConnectionKind;
  title: string;
  /** The wizard's goal for this type, in the user's own words. */
  goal: string;
  what: string;
  when: string;
  needs: string;
  can: string;
  docs: string;
};

export const CONNECTION_TYPES: readonly ConnectionType[] = [
  {
    kind: "remote",
    title: "Remote access",
    goal: "Open Threebot on my phone or another browser",
    what: "A web address for this Threebot that works away from this computer.",
    when: "You want your Bots on your phone or another browser.",
    needs: "Tailscale on this computer and your phone, or a password for a Cloudflare link.",
    can: "Chat, approve requests and get push notifications from anywhere.",
    docs: REMOTE_DOCS.remote,
  },
  {
    kind: "machines",
    title: "T3 machine linking",
    goal: "Connect another computer for coding & handoffs",
    what: "A connection between two computers that both run T3 Code, such as a Mac and a Windows PC.",
    when: "You want Bots to code, build and test on another computer.",
    needs: "T3 Code on both computers, linked in T3 Code or paired with a code.",
    can: "Pick where coding work runs and move threads between computers.",
    docs: REMOTE_DOCS.machines,
  },
  {
    kind: "nodes",
    title: "Threebot node sync & failover",
    goal: "Sync Bots & failover across two Threebot computers",
    what: "A sync partnership between two computers that both run Threebot.",
    when: "You want the same Bots on two computers, so you can resume on the other when one is off.",
    needs: "Threebot on both computers, each with a private https address (usually Tailscale).",
    can: "Keep Bot profiles, memory, context snapshots and the encrypted Vault in sync, and use Switch to when a gateway goes offline.",
    docs: REMOTE_DOCS.nodes,
  },
];

/** An expired T3 link (`route: "none"` with `status: "expired"`), vs a discovery-only Tailscale peer. */
export const isExpiredLink = (machine: Machine) => machine.route === "none" && machine.status === "expired";
/** Discovered on Tailscale, not yet linked in T3 Code or paired directly. */
export const isDiscoveredOnly = (machine: Machine) => machine.route === "none" && machine.status !== "expired";
/** Actively linked in T3 Code or paired directly. */
export const isLinkedMachine = (machine: Machine) => machine.route === "direct" || machine.route === "linked";

export function machineRouteLabel(machine: Machine): string {
  if (machine.route === "local") return "This computer";
  if (machine.route === "direct") return "Direct: live threads, files, MCP & handoffs";
  if (machine.route === "linked") return "Through T3's link: read and message threads";
  return isExpiredLink(machine) ? "Link expired" : "Found on Tailscale — link in T3 Code";
}

/** Whether anything can open this Threebot from another device. `null` while unknown or on a local-only profile. */
export function remoteAccessOn(access: AccessState | null | undefined): boolean | null {
  if (!access || typeof access !== "object" || !access.tailscale || access.localOnly) return null;
  const ts = access.tailscale;
  const tailscale = Boolean((ts.enabled || ts.fromEnv) && ts.url && ts.serving !== false);
  const tunnel = Boolean(!access.landingOnly && access.tunnel?.enabled && access.tunnel.url);
  const cloudflareAccess = Boolean(access.cloudflareAccess?.url);
  return tailscale || tunnel || cloudflareAccess;
}

export type Recommendation = { kind: ConnectionKind; reason: string };

/**
 * "Recommended for you", from live state: remote access first while nothing reaches this Threebot (except on
 * local-only non-Personal profiles, where remote access lives in Personal), then whichever of linking or
 * node sync the machines already on the network are ready for.
 */
export function recommendConnection({ access, machines, cluster }: {
  access: AccessState | null | undefined; machines: Machine[] | null | undefined; cluster: ClusterState | null | undefined;
}): Recommendation | null {
  const remote = remoteAccessOn(access);
  if (!access?.localOnly && remote === false) {
    return { kind: "remote", reason: "Nothing can open this Threebot from another device yet." };
  }
  const others = (machines ?? []).filter((machine) => !machine.local);
  const peers = cluster?.peers ?? [];
  if (cluster?.enabled && peers.length === 0 && others.some((machine) => machine.threebotStatus === "detected")) {
    return { kind: "nodes", reason: "Another computer on your network runs Threebot, but the two don't sync yet." };
  }
  if (others.some((machine) => machine.route === "linked" || isExpiredLink(machine))) {
    return { kind: "machines", reason: "A linked computer isn't connected directly yet, so files and handoffs don't work there." };
  }
  if (others.some(isDiscoveredOnly)) {
    return { kind: "machines", reason: "Another computer was found on Tailscale, but isn't linked in T3 Code yet." };
  }
  if (machines && others.length === 0) {
    return remote === null ? null : { kind: "machines", reason: "Remote access is on. Next, link another computer so Bots can code there." };
  }
  return null;
}

// ---------- live checks ----------

export type CheckStatus = "pass" | "pending" | "fail";
export type SetupCheck = {
  id: string;
  label: string;
  status: CheckStatus;
  /** Shown under a passing or pending check. */
  detail?: string;
  /** For a failing check: what went wrong, in plain English. */
  problem?: string;
  /** For a failing or pending check: what to try next. */
  fix?: string;
  docs?: string;
};

export const unknownAccess = (error?: string): SetupCheck => ({
  id: "access", label: "Read this computer's remote access", status: error ? "fail" : "pending",
  ...(error ? { problem: `Threebot couldn't read its remote access settings: ${error}`, fix: "Make sure Threebot is still running on this computer, then choose Check again." } : { detail: "Checking…" }),
});

const localOnlyAccessCheck = (): SetupCheck => ({
  id: "access-profile",
  label: "Remote access is configured in the Personal profile",
  status: "fail",
  problem: "This profile is only available on this device, so remote access can't be turned on here.",
  fix: "Switch to the Personal profile from the account menu, then open Settings → Remote access.",
  docs: REMOTE_DOCS.remote,
});

/** Tailscale on this computer, from installed to serving this Threebot. Later checks wait on earlier ones. */
export function tailscaleChecks(access: AccessState | null, error?: string, actionError?: string): SetupCheck[] {
  if (error) return [unknownAccess(error)];
  if (!access?.tailscale) return [unknownAccess()];
  if (access.localOnly) return [localOnlyAccessCheck()];
  const ts = access.tailscale;
  const checks: SetupCheck[] = [];
  const installed = ts.installed || ts.fromEnv;
  checks.push(installed
    ? { id: "ts-installed", label: "Tailscale is installed on this computer", status: "pass" }
    : { id: "ts-installed", label: "Tailscale is installed on this computer", status: "fail", problem: "Tailscale isn't installed on this computer.", fix: "Download Tailscale from tailscale.com/download, install it and sign in. Use the same account on your phone.", docs: REMOTE_DOCS.phone });
  const running = installed && (ts.fromEnv || (ts.running !== false && !ts.needsLogin));
  checks.push(!installed
    ? { id: "ts-running", label: "Tailscale is signed in and running", status: "pending", detail: "Waiting for Tailscale to be installed." }
    : running
      ? { id: "ts-running", label: "Tailscale is signed in and running", status: "pass", ...(ts.login ? { detail: `Signed in as ${ts.login}.` } : {}) }
      : ts.needsLogin
        ? { id: "ts-running", label: "Tailscale is signed in and running", status: "fail", problem: "Tailscale is signed out on this computer.", fix: "Open Tailscale and sign in, with the same account you'll use on your phone.", docs: REMOTE_DOCS.phone }
        : { id: "ts-running", label: "Tailscale is signed in and running", status: "fail", problem: ts.error?.trim() ? `Threebot couldn't reach Tailscale: ${ts.error.trim()}` : "Tailscale isn't running on this computer.", fix: "Start the Tailscale app (on Linux: sudo systemctl start tailscaled), then choose Check again.", docs: REMOTE_DOCS.firewall });
  checks.push(!running
    ? { id: "ts-https", label: "HTTPS certificates are on for your tailnet", status: "pending", detail: "Waiting for Tailscale to run." }
    : ts.fromEnv || ts.https
      ? { id: "ts-https", label: "HTTPS certificates are on for your tailnet", status: "pass" }
      : { id: "ts-https", label: "HTTPS certificates are on for your tailnet", status: "fail", problem: "HTTPS certificates are off, so Tailscale can't give Threebot an https address. Phones need https to install Threebot and get notifications.", fix: "In the Tailscale admin console, open DNS and turn on MagicDNS and HTTPS Certificates, then choose Check again.", docs: REMOTE_DOCS.https });
  const ready = running && (ts.fromEnv || ts.https);
  const serving = (ts.enabled || ts.fromEnv) && ts.url;
  checks.push(!ready
    ? { id: "ts-serving", label: "Threebot is on your tailnet", status: "pending", detail: "Waiting for the steps above." }
    : actionError
      ? { id: "ts-serving", label: "Threebot is on your tailnet", status: "fail", problem: `Couldn't turn on Tailscale for Threebot: ${actionError}`, fix: "Check Tailscale is running and try again below.", docs: REMOTE_DOCS.http502 }
      : serving && ts.serving !== false
        ? { id: "ts-serving", label: "Threebot is on your tailnet", status: "pass", detail: `Your private address is ${ts.url}.` }
        : serving
          ? { id: "ts-serving", label: "Threebot is on your tailnet", status: "fail", problem: "Tailscale isn't serving Threebot's address right now.", fix: "Choose Repair Tailscale link below to re-register Threebot's Tailscale Serve route without affecting any shared failover URL.", docs: REMOTE_DOCS.http502 }
          : { id: "ts-serving", label: "Threebot is on your tailnet", status: "pending", detail: "Tailscale is ready. Turn it on for Threebot below." });
  return checks;
}

/** A Cloudflare quick tunnel: a password first, then the link. */
export function cloudflareChecks(access: AccessState | null, error?: string, actionError?: string): SetupCheck[] {
  if (actionError && !access?.landingOnly) {
    return [
      { id: "cf-link", label: "The Cloudflare link is running", status: "fail", problem: `The Cloudflare tunnel didn't start: ${actionError}`, fix: "Check this computer can reach Cloudflare on outbound TCP port 7844, then choose Retry Cloudflare link below.", docs: REMOTE_DOCS.firewall },
    ];
  }
  if (error) return [unknownAccess(error)];
  if (!access?.tunnel || !access.password) return [unknownAccess()];
  if (access.localOnly) return [localOnlyAccessCheck()];
  if (access.landingOnly) {
    return [
      { id: "cf-landing-only", label: "The Cloudflare link serves the Threebot app", status: "fail", problem: "This Threebot runs with PUBLIC_LANDING_ONLY enabled, so public Cloudflare links only serve the landing page and cannot open the app on your phone.", fix: "Use Tailscale instead, or unset PUBLIC_LANDING_ONLY in ~/.threebot/.env and restart Threebot.", docs: REMOTE_DOCS.cloudflare },
    ];
  }
  const tunnel = access.tunnel;
  const tunnelFailure = tunnel.error || "";
  return [
    access.password.set
      ? { id: "cf-password", label: "A Threebot password is set", status: "pass" }
      : { id: "cf-password", label: "A Threebot password is set", status: "pending", detail: "Anyone with a public link sees the sign-in page, so set a password first.", fix: "Enter a password of at least 8 characters below." },
    !access.password.set
      ? { id: "cf-link", label: "The Cloudflare link is running", status: "pending", detail: "Waiting for a password." }
      : tunnelFailure
        ? { id: "cf-link", label: "The Cloudflare link is running", status: "fail", problem: `The Cloudflare tunnel didn't start: ${tunnelFailure}`, fix: "Check this computer can reach Cloudflare on outbound TCP port 7844, then choose Retry Cloudflare link below.", docs: REMOTE_DOCS.firewall }
        : tunnel.enabled && tunnel.url
          ? { id: "cf-link", label: "The Cloudflare link is running", status: "pass", detail: `Your public address is ${tunnel.url}.` }
          : tunnel.enabled
            ? { id: "cf-link", label: "The Cloudflare link is running", status: "pending", detail: "The Cloudflare link isn't running yet.", fix: "Wait a moment and choose Check again, or choose Retry Cloudflare link below.", docs: REMOTE_DOCS.firewall }
            : { id: "cf-link", label: "The Cloudflare link is running", status: "pending", detail: "Turn on the Cloudflare link below." },
  ];
}

/** The address a phone opens. When `via` is chosen in the wizard, strictly honor that transport. */
export function phoneAddress(access: AccessState | null, via?: RemoteVia): { url: string; kind: "tailscale" | "cloudflare" | "domain" } | null {
  if (!access?.tailscale || access.localOnly) return null;
  if (via === "cloudflare") {
    return !access.landingOnly && access.tunnel?.enabled && access.tunnel.url ? { url: access.tunnel.url, kind: "cloudflare" } : null;
  }
  const ts = access.tailscale;
  if ((ts.enabled || ts.fromEnv) && ts.url && ts.serving !== false) return { url: ts.url, kind: "tailscale" };
  if (access.cloudflareAccess?.url) return { url: access.cloudflareAccess.url, kind: "domain" };
  if (via === "tailscale") return null;
  if (!access.landingOnly && access.tunnel?.enabled && access.tunnel.url) return { url: access.tunnel.url, kind: "cloudflare" };
  return null;
}

const others = (machines: Machine[] | null) => (machines ?? []).filter((machine) => !machine.local);

/** T3 machine linking: another computer is linked, online, and connected directly (evaluated coherently per machine). */
export function machineLinkChecks(machines: Machine[] | null, error?: string): SetupCheck[] {
  if (error) {
    return [
      { id: "machines", label: "Read the machines T3 Code knows", status: "fail", problem: `Threebot couldn't read its machines list: ${error}`, fix: "Make sure Threebot is still running on this computer, then choose Check again." },
      { id: "peer-direct", label: "It's connected directly", status: "fail", problem: `Threebot couldn't read its machines list: ${error}`, fix: "Make sure Threebot is still running on this computer, then choose Check again." },
    ];
  }
  if (machines === null) {
    return [
      { id: "machines", label: "Read the machines T3 Code knows", status: "pending", detail: "Checking…" },
      { id: "peer-direct", label: "It's connected directly", status: "pending", detail: "Checking…" },
    ];
  }
  const peers = others(machines);
  const linked = peers.filter(isLinkedMachine);
  const expired = peers.filter(isExpiredLink);
  const discovered = peers.filter(isDiscoveredOnly);
  const linkedOnline = linked.filter((machine) => machine.status === "online");
  const directOnline = linkedOnline.filter((machine) => machine.route === "direct");
  const directOffline = linked.filter((machine) => machine.route === "direct" && machine.status !== "online");

  const checks: SetupCheck[] = [
    linked.length
      ? { id: "peer-found", label: "Another computer is linked", status: "pass", detail: linked.map((machine) => machine.label).join(", ") }
      : expired.length
        ? { id: "peer-found", label: "Another computer is linked", status: "fail", problem: `The T3 link to ${expired.map((machine) => machine.label).join(", ")} has expired.`, fix: "Link it again in T3 Code (Settings → Connections → Linked environments), or pair with a code from t3 auth pairing create.", docs: REMOTE_DOCS.linkedRoute }
        : discovered.length
          ? { id: "peer-found", label: "Another computer is linked", status: "pending", detail: `Found on Tailscale (${discovered.map((machine) => machine.label).join(", ")}), but not linked in T3 Code yet.`, fix: "In T3 Code on this computer, open Settings → Connections → Linked environments and link it there, then choose Check again.", docs: REMOTE_DOCS.macWindows }
          : { id: "peer-found", label: "Another computer is linked", status: "pending", detail: "No other computer yet.", fix: "In T3 Code on this computer, open Settings → Connections → Linked environments and link the other computer. It shows up here within a few seconds.", docs: REMOTE_DOCS.macWindows },
  ];

  if (linked.length) {
    checks.push(linkedOnline.length
      ? { id: "peer-online", label: "It's online", status: "pass", detail: linkedOnline.map((machine) => machine.label).join(", ") }
      : { id: "peer-online", label: "It's online", status: "fail", problem: `${linked.map((machine) => machine.label).join(", ")} ${linked.length === 1 ? "is" : "are"} asleep or offline, so Threebot can't reach ${linked.length === 1 ? "it" : "them"}.`, fix: "Wake the other computer and make sure T3 Code is open there. If it's on another network, check Tailscale is running on both computers.", docs: REMOTE_DOCS.firewall });
  }

  checks.push(directOnline.length
    ? { id: "peer-direct", label: "It's connected directly", status: "pass", detail: `${directOnline.map((machine) => machine.label).join(", ")}: live threads, files, MCP & handoffs.` }
    : directOffline.length
      ? { id: "peer-direct", label: "It's connected directly", status: "fail", problem: `${directOffline.map((machine) => machine.label).join(", ")} ${directOffline.length === 1 ? "is" : "are"} paired directly, but currently asleep or offline.`, fix: "Wake the other computer and make sure T3 Code is open there, then choose Check again.", docs: REMOTE_DOCS.firewall }
      : linkedOnline.length
        ? { id: "peer-direct", label: "It's connected directly", status: "pending", detail: `${linkedOnline.map((machine) => machine.label).join(", ")} ${linkedOnline.length === 1 ? "is" : "are"} linked through T3: Threebot can read and message threads, but not open files or hand threads off.`, fix: "Choose Connect below, or Pair with a code from t3 auth pairing create.", docs: REMOTE_DOCS.pairing }
        : linked.length
          ? { id: "peer-direct", label: "It's connected directly", status: "fail", problem: `${linked.map((machine) => machine.label).join(", ")} ${linked.length === 1 ? "is" : "are"} asleep or offline, so it can't connect directly yet.`, fix: "Wake the other computer, then choose Connect or Pair below.", docs: REMOTE_DOCS.pairing }
          : expired.length
            ? { id: "peer-direct", label: "It's connected directly", status: "fail", problem: `The link to ${expired.map((machine) => machine.label).join(", ")} has expired.`, fix: "Link it again in T3 Code (Settings → Connections → Linked environments), or pair with a code from t3 auth pairing create.", docs: REMOTE_DOCS.linkedRoute }
            : discovered.length
              ? { id: "peer-direct", label: "It's connected directly", status: "pending", detail: `Found on Tailscale (${discovered.map((machine) => machine.label).join(", ")}), not linked in T3 Code yet.`, fix: "Link it in T3 Code first (previous step), or Pair with a code from t3 auth pairing create.", docs: REMOTE_DOCS.pairing }
              : { id: "peer-direct", label: "It's connected directly", status: "pending", detail: "Link a computer first (previous step)." });

  return checks;
}

/** Another Threebot on the network: found, or found but its gateway doesn't answer (HTTP 502). */
export function gatewayChecks(machines: Machine[] | null, error?: string): SetupCheck[] {
  if (error) {
    return [{ id: "gateway", label: "The other Threebot answers", status: "fail", problem: `Threebot couldn't read its machines list: ${error}`, fix: "Make sure Threebot is still running on this computer, then choose Check again." }];
  }
  if (machines === null) return [{ id: "gateway", label: "The other Threebot answers", status: "pending", detail: "Checking…" }];
  const peers = others(machines);
  const detected = peers.filter((machine) => machine.threebotStatus === "detected");
  const unreachable = peers.filter((machine) => machine.threebotStatus === "unreachable");
  if (detected.length) {
    return [{ id: "gateway", label: "The other Threebot answers", status: "pass", detail: detected.map((machine) => `${machine.label}${machine.threebotVersion ? ` (Threebot ${machine.threebotVersion})` : ""}`).join(", ") }];
  }
  if (unreachable.length) {
    const first = unreachable[0];
    const code = first.threebotHttpStatus ? ` (HTTP ${first.threebotHttpStatus})` : "";
    const hint = first.threebotDiagnostic?.hint;
    const rawDetail = first.threebotError
      ? (hint && first.threebotError.endsWith(hint) ? first.threebotError.slice(0, -hint.length).trim() : first.threebotError)
      : first.threebotHttpStatus === 502
        ? "HTTP 502 usually means Tailscale forwards to a port where Threebot isn't running."
        : "Threebot may be stopped there, or a firewall blocks it.";
    const operationalFix = `On ${first.label}, run threebot status, then threebot up or threebot service restart. Use Repair Tailscale link in Guided setup (or threebot tailscale on) rather than turning Tailscale off if it hosts a shared failover Service, then choose Check again here.`;
    const fix = hint ? `${hint} ${operationalFix}` : operationalFix;
    return [{
      id: "gateway", label: "The other Threebot answers", status: "fail",
      problem: `${first.label} is online, but its Threebot gateway didn't answer${code}${first.threebotUnreachableUrl ? ` at ${first.threebotUnreachableUrl}` : ""}. ${rawDetail}`,
      fix,
      docs: REMOTE_DOCS.http502,
    }];
  }
  return [{ id: "gateway", label: "The other Threebot answers", status: "pending", detail: peers.length ? "No Threebot found on your other computers yet." : "No other computer found yet.", fix: "Install Threebot on the other computer, run threebot up, and turn on Tailscale there. You can also paste its address by hand when you join.", docs: REMOTE_DOCS.twoNodes }];
}

/** Node sync on this computer: available, with a private address the other node can reach. */
export function nodeAddressChecks(cluster: ClusterState | null, error?: string): SetupCheck[] {
  if (error) {
    return [{ id: "cluster", label: "Node sync is available", status: "fail", problem: `Threebot couldn't read its node sync status: ${error}`, fix: "Make sure Threebot is still running on this computer, then choose Check again." }];
  }
  if (!cluster) {
    return [{ id: "cluster", label: "Node sync is available", status: "pending", detail: "Checking…" }];
  }
  if (!cluster.enabled) {
    return [{ id: "cluster", label: "Node sync is available", status: "fail", problem: "Node sync isn't turned on in this Threebot.", fix: "Update Threebot to the latest version on both computers (Settings → Updates), then choose Check again.", docs: REMOTE_DOCS.nodes }];
  }
  const checks: SetupCheck[] = [{ id: "cluster", label: "Node sync is available", status: "pass" }];
  if (!cluster.primaryUrl) {
    checks.push({ id: "node-address", label: "This computer has a private https address", status: "fail", problem: "This Threebot has no https address another computer can reach.", fix: "Turn on Tailscale in Settings → Remote access on this computer (and on the other one), then choose Check again.", docs: REMOTE_DOCS.phone });
  } else if (cluster.primaryUrlAccess === "public") {
    checks.push({ id: "node-address", label: "This computer has a private https address", status: "fail", problem: `${cluster.primaryUrl} is a public address, and node sync only joins private ones unless you allow a public one on purpose.`, fix: "Use this computer's Tailscale address instead, or set THREEBOT_CLUSTER_PEER_ORIGINS on each node to the other node's exact https origin and restart.", docs: REMOTE_DOCS.relay });
  } else if (cluster.primaryUrlAccess === "unverified") {
    checks.push({ id: "node-address", label: "This computer has a private https address", status: "fail", problem: `Threebot couldn't look up ${cluster.primaryUrl} to check it's private.`, fix: "Check Tailscale's MagicDNS is on and this computer can resolve its own name, then choose Check again.", docs: REMOTE_DOCS.relay });
  } else {
    checks.push({ id: "node-address", label: "This computer has a private https address", status: "pass", detail: cluster.primaryUrl });
  }
  return checks;
}

/** Whether this node has completed a confirmed sync with a peer, and the last error if it hasn't. */
export function peerSyncChecks(cluster: ClusterState | null, error?: string): SetupCheck[] {
  if (error) {
    return [{ id: "peer-sync", label: "The two nodes sync", status: "fail", problem: `Threebot couldn't read its node sync status: ${error}`, fix: "Make sure Threebot is still running on this computer, then choose Check again." }];
  }
  if (!cluster) {
    return [{ id: "peer-sync", label: "The two nodes sync", status: "pending", detail: "Checking…" }];
  }
  if (!cluster.enabled) return [];
  const failing = cluster.peers.filter((peer) => peer.lastError);
  if (!cluster.peers.length) {
    return [{ id: "peer-sync", label: "The two nodes sync", status: "pending", detail: "No peer node yet.", fix: "Join from the other computer with the address and code above, or join from here if this is the computer that joins." }];
  }
  if (failing.length) {
    return [{
      id: "peer-sync",
      label: "The two nodes sync",
      status: "fail",
      problem: `Syncing with ${failing[0].label} failed: ${failing[0].lastError}`,
      fix: failing[0].lastDiagnostic?.hint ?? "Make sure Threebot runs on both computers and each one's address opens in a browser on the other, then choose Sync now.",
      docs: REMOTE_DOCS.firewall,
    }];
  }
  const synced = cluster.peers.filter((peer) => peer.lastSyncedAt !== null && !peer.lastError);
  if (!synced.length) {
    return [{ id: "peer-sync", label: "The two nodes sync", status: "pending", detail: `${cluster.peers.map((peer) => peer.label).join(", ")} joined, waiting for the first sync to finish.`, fix: "Choose Sync now below, then Check again." }];
  }
  return [{ id: "peer-sync", label: "The two nodes sync", status: "pass", detail: synced.map((peer) => peer.label).join(", ") }];
}

/** HTTPS origins of other Threebots T3 found, to pick as the primary's address when joining. */
export function joinCandidates(machines: Machine[] | null): Array<{ machine: Machine; url: string }> {
  return others(machines).flatMap((machine) => {
    if (machine.threebotStatus !== "detected" || !machine.threebotUrl) return [];
    try {
      const url = new URL(machine.threebotUrl);
      return url.protocol === "https:" && url.origin === machine.threebotUrl ? [{ machine, url: url.origin }] : [];
    } catch { return []; }
  });
}

export const PAIRING_COMMAND = "t3 auth pairing create";
