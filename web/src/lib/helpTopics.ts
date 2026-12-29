// Threebot's docs links and the "What's this?" text HelpTips show. Its own module so a HelpTip in the core
// shell (the side chat's) carries only this, not the connection setup logic the settings panes use.

export const DOCS_ORIGIN = "https://threebot.dev/docs";

/** A page (and optional section) on threebot.dev/docs. Anchors match the ids sync-docs.mts gives headings. */
export function docsUrl(slug: string, anchor?: string) {
  return `${DOCS_ORIGIN}/${slug}/${anchor ? `#${anchor}` : ""}`;
}

const guide = (anchor?: string) => docsUrl("remote-connections", anchor);

/** Sections of docs/remote-connections.md the app links to. */
export const REMOTE_DOCS = {
  guide: guide(),
  types: guide("the-three-connection-types"),
  remote: guide("1-remote-access"),
  machines: guide("2-t3-machine-linking"),
  nodes: guide("3-threebot-node-sync-and-failover"),
  glossary: guide("glossary"),
  wizard: guide("guided-setup-in-the-app"),
  phone: guide("walkthrough-your-phone-over-tailscale"),
  cloudflare: guide("fallback-a-cloudflare-link"),
  failoverUrl: guide("shared-failover-url"),
  macWindows: guide("walkthrough-a-mac-and-a-windows-pc"),
  pairing: guide("direct-pairing-with-a-code"),
  twoNodes: guide("walkthrough-two-threebot-nodes"),
  troubleshooting: guide("troubleshooting"),
  http502: guide("threebot-unreachable-http-502"),
  https: guide("tailscale-https-certificates"),
  firewall: guide("firewall-and-port-checks"),
  relay: guide("relay-vs-private-address"),
  joinCode: guide("join-code-rejected-or-expired"),
  linkedRoute: guide("machine-stays-on-the-linked-route"),
} as const;

/** Every docs section a HelpTip or wizard step can point at, outside the remote-connections guide. */
export const OTHER_DOCS = {
  phoneAccess: docsUrl("phone-access"),
  cloudflareAccess: docsUrl("cloudflare-access"),
  vault: docsUrl("architecture", "vault"),
  gateScripts: docsUrl("routines", "zero-token-gate-scripts"),
  fallbackModels: docsUrl("routines", "fallback-model-chains"),
  backupModel: docsUrl("routines", "backup-model-for-bots"),
  apps: docsUrl("mcp", "settings-apps"),
} as const;

export type HelpTopic = { title: string; body: string; href?: string };

/**
 * The "What's this?" text across the app. Each entry is short, non-technical and defines its own jargon,
 * so a HelpTip makes sense even when it's the first one someone opens.
 */
export const HELP = {
  connectionTypes: {
    title: "Three ways to connect",
    body: "Remote access opens this Threebot from your phone or another browser. T3 machine linking lets Bots do coding work on another computer running T3 Code. Threebot node sync keeps Bots, memory, context snapshots and Vault synced across two Threebot computers so Switch to works when a gateway goes offline.",
    href: REMOTE_DOCS.types,
  },
  tailscale: {
    title: "Tailscale",
    body: "Tailscale is a free app that joins your own devices into a private network (a \"tailnet\"). Turning it on here gives this Threebot a fixed https address that only devices signed in to your Tailscale account can open. Install it on this computer and your phone with the same account.",
    href: REMOTE_DOCS.phone,
  },
  tailscaleService: {
    title: "Shared failover URL",
    body: "One permanent address shared by two or more computers that run Threebot. Tailscale sends you to whichever one is up, so your phone keeps working when one computer is off. Tailscale calls this a \"Service\", and only tagged machines (set in the Tailscale admin console) can host one.",
    href: REMOTE_DOCS.failoverUrl,
  },
  cloudflareLink: {
    title: "Cloudflare link",
    body: "A Cloudflare tunnel gives this computer a public https address without opening ports on your router. It works from any network with no account, but anyone with the link sees your sign-in page, so it needs a password. The address changes every time Threebot restarts.",
    href: REMOTE_DOCS.cloudflare,
  },
  password: {
    title: "Threebot password",
    body: "The password guards public links such as a Cloudflare link: anyone who opens the link has to enter it first. Tailscale links don't need it, because only your own devices can reach them. Changing it signs out every other device.",
    href: REMOTE_DOCS.cloudflare,
  },
  cloudflareAccess: {
    title: "Cloudflare Access",
    body: "Puts Threebot on your own domain, such as bot.example.com, and asks for a Google sign-in instead of a password. Only the email addresses you list can open it. It takes about 15 minutes to set up in Cloudflare and Google.",
    href: OTHER_DOCS.cloudflareAccess,
  },
  machineLinking: {
    title: "T3 machine linking",
    body: "Connects T3 Code on this computer to T3 Code on another one, such as a Mac and a Windows PC. Bots can then run repos, builds and tests there, and you can move threads between them. You link machines in T3 Code under Settings → Connections → Linked environments.",
    href: REMOTE_DOCS.machines,
  },
  route: {
    title: "Direct vs. linked route",
    body: "How Threebot reaches another computer. \"Through T3's link\" (linked) relays through T3 Code: Threebot can read and message threads there. \"Direct\" is Threebot's own connection: live threads, files, MCP servers and handoffs all work. Choose Connect, or Pair with a code, to go direct.",
    href: REMOTE_DOCS.machines,
  },
  codingWork: {
    title: "Where coding work runs",
    body: "Picks the computer Bots use for coding work: cloning repos, building and running tests. If that computer is asleep or offline, the work goes to the fallback instead. Each Bot can override this in its details.",
    href: REMOTE_DOCS.macWindows,
  },
  pairingCode: {
    title: "Pairing code",
    body: "A one-time code that gives Threebot a direct connection to T3 Code on another computer. On that computer, open a terminal and run t3 auth pairing create, then paste the code here. It's different from a node join code.",
    href: REMOTE_DOCS.pairing,
  },
  nodeSync: {
    title: "Threebot node sync & failover",
    body: "Connects two computers that both run Threebot (two \"nodes\"). Synced snapshots copy Bot profiles, memory, context snapshots and the encrypted Vault between both, enabling Switch to when a gateway goes offline. Continue on is separate: it needs a reachable gateway, the Bot's host offline, and an online local or directly linked T3 machine.",
    href: REMOTE_DOCS.nodes,
  },
  joinCode: {
    title: "Join code",
    body: "A one-time code made on the primary node. On the other computer, open Join another node and enter it together with the primary's address. It works once and expires after 10 minutes, so make a new one if joining fails.",
    href: REMOTE_DOCS.twoNodes,
  },
  primaryAddress: {
    title: "Primary address",
    body: "The https address the other computer uses to reach this Threebot, usually its Tailscale address. It has to be private (only your devices can reach it) unless you allow a public one on purpose. If none shows, turn on Tailscale in Remote access first.",
    href: REMOTE_DOCS.relay,
  },
  gateway: {
    title: "Threebot gateway",
    body: "The Threebot server on a computer (what threebot up starts). \"Threebot unreachable (HTTP 502)\" means the computer is online but its gateway didn't answer, usually because Threebot stopped or Tailscale points at an old port. Restart Threebot on that computer, then check again.",
    href: REMOTE_DOCS.http502,
  },
  vault: {
    title: "Vault",
    body: "An encrypted store for logins, API tokens and contact details that all your Bots share. Bots can type a saved password into a website without ever seeing it. It's saved encrypted on this computer, and on your other Threebot if you set up node sync.",
    href: OTHER_DOCS.vault,
  },
  gateScript: {
    title: "Gate script",
    body: "A small shell script that runs before each scheduled run and decides whether the routine is worth starting. Exit 0 to run; any other exit skips the run without using any AI tokens. Handy for \"only run when something changed\".",
    href: OTHER_DOCS.gateScripts,
  },
  fallbackModels: {
    title: "Fallback models",
    body: "Backup models tried in order when the routine's own model is out of usage, rate limited or down, so a scheduled run still happens. You can mix providers, such as Claude then GPT.",
    href: OTHER_DOCS.fallbackModels,
  },
  backupModel: {
    title: "Backup model",
    body: "A second model your Bots switch to when their own model is out of usage or unavailable, so a reply still arrives. Turn it off to have Bots wait instead.",
    href: OTHER_DOCS.backupModel,
  },
  apps: {
    title: "Apps & MCP servers",
    body: "Apps give your Bots tools, such as reading your calendar or searching GitHub. Most apps are MCP servers: small programs that speak a standard tool protocol (Model Context Protocol). Some sign in with your account the first time a Bot uses them.",
    href: OTHER_DOCS.apps,
  },
  sideChat: {
    title: "Side chat",
    body: "A quick conversation off to the side of a Bot's main chat, for a question or a detour that shouldn't clutter it. Bring back sends the side chat's answer into your next message to the Bot.",
  },
} as const satisfies Record<string, HelpTopic>;

export type HelpTopicId = keyof typeof HELP;
