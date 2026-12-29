# Privacy

Threebot runs on your own computer and keeps your Bots, chats, files and Vault there. The only thing it can send to the Threebot project is an anonymous usage-stats ping, and only if you turn it on.

## Usage stats

**Off by default.** Threebot asks once, with a small card at the foot of the Bot list once a Bot first answers or you add a routine of your own (**Share**, or × for no). It has an inline **Preview payload** toggle so you can inspect the exact JSON before opting in, and its **Details** dialog links the live public charts. Change it any time in **Settings → General → Privacy**, which also shows the exact JSON of the next ping (**See what's sent**) and when the last one went out.

**Forced off** when the computer running Threebot sets `DO_NOT_TRACK=1` or `THREEBOT_TELEMETRY=0`, whatever the setting says.

When on, the Threebot gateway (not your browser) sends at most one ping a day. If it fails, it waits until the next day; it never slows down or blocks Threebot.

### What a ping contains

| Field | Example | What it is |
|---|---|---|
| `schema` | `1` | Ping format version |
| `installId` | `3f6c2a51-…` | A random ID made on your computer. Not derived from your hostname, user or IP. **Reset** in Settings makes a new one. |
| `threebot` | `0.1.5` | Threebot version |
| `t3code` | `0.1.7` | T3 Code version, from T3 Code itself or, while it isn't running, from the installed `t3` command (`null` if no T3 Code was found) |
| `node` | `22.18.0` | Node version |
| `os`, `arch` | `linux`, `arm64` | Operating system and processor type |
| `installType` | `runtime` | Optional install method: `exe` (Windows installer/launcher), `runtime` (managed `~/.threebot/runtime`), or `source` (git checkout) |
| `bots` | `2-5` | How many Bots, as a range: `0`, `1`, `2-5`, `6-10`, `11+` |
| `routines` | `1` | How many routines your Bots have, same ranges |
| `features` | `{ "projects": true, "autoUpdate": false, "freshSessionRoutines": false }` | Whether the Projects board (beta), Update automatically, and fresh-session routines are on |
| `tokens` | `{ "claude-opus-5-5": { "turns": 12, "inputTokens": 480000, "cachedInputTokens": 410000, "cacheCreationTokens": 20000, "outputTokens": 9000 } }` | Tokens your Bots' threads used since the last ping, per model id, as T3 Code counted them. Left out when your T3 Code doesn't report token usage (before 0.1.5). |

A full example:

```json
{
  "schema": 1,
  "installId": "3f6c2a51-8d1e-4b7a-9c0f-2e5d7a1b4c93",
  "threebot": "0.1.5",
  "t3code": "0.1.7",
  "node": "22.18.0",
  "os": "linux",
  "arch": "arm64",
  "installType": "runtime",
  "bots": "2-5",
  "routines": "1",
  "features": { "projects": true, "autoUpdate": true, "freshSessionRoutines": false },
  "tokens": {
    "claude-opus-5-5": { "turns": 12, "inputTokens": 480000, "cachedInputTokens": 410000, "cacheCreationTokens": 20000, "outputTokens": 9000 }
  }
}
```

### Never sent

Messages, prompts or replies, thread or routine titles, Bot names, file names or paths, Vault items, connected apps or accounts, project names, hostnames, usernames, emails, IP addresses, or anything typed into Threebot. Version strings and model ids that don't look like versions or ids are replaced with `other` before sending.

### Where it goes

To `https://stats.swk.tools`, a small collector in this repository ([`telemetry/`](telemetry)): a Cloudflare Worker that checks every ping against the format above, drops any other field, keeps one ping per install ID per day, and stores no IP addresses or request headers. Pings are kept for at most 400 days; a daily job deletes older ones.

### What is published

[threebot.dev/stats/](https://threebot.dev/stats/) shows aggregates built from the pings, refreshed every 4 hours (the same numbers are at `https://threebot.dev/stats/data.json`): per UTC day, tokens, output tokens and turns summed per AI lab (Anthropic, OpenAI, Google, Z.ai, DeepSeek, and xAI with every other model), and the share of installs on each operating system and CPU architecture, as percentages. It never shows install IDs, install counts, model ids or versions. Only complete UTC days are published, and a day that fewer than 3 installs reported usage for is left out. Within a published day, a lab's sum can come from a single install, but it never says which one, and no model id or version is shown.

## My Browser (Labs, opt-in)

**Off by default.** Nothing here runs until **Settings → Labs → My Browser** is turned on, a browser extension is paired, and a Bot is explicitly allowed in that Bot's details.

- **Where page content goes:** the text, addresses and titles of the pages a Bot reads in your browser, and the pictures it takes of them, travel from the extension to **your own Threebot** and, from there, to **the AI provider that Bot uses**, under that provider's terms. Nothing goes to the Threebot project.
- **What is kept:** Threebot keeps the paired browsers, their allowed Bots, your blocked sites (in `.botapp/browser-devices.json`, `0600`, excluded from node sync) and an audit line per action (host and metadata only — never paths, queries, titles, typed values, or tokens).
- **Cloudflare Access caveat:** MV3 extension service workers do not carry Cloudflare Access session cookies on WebSocket upgrades, so remote setups behind Cloudflare Access need a bypass or service-token rule for `/api/browser-bridge/ws` (Tailscale and direct HTTPS work without it).

## Site and MCP server icons

To show logos, the Threebot gateway (not your browser) fetches a site's own icon from that site: for a login in your Vault, a connected app, an MCP server that T3 Code shows no icon for, and the few suggested connectors listed in Settings → MCP servers (their sites, such as tuyo.com, github.com and notion.so, are asked when that page opens, cached as below, whether or not you add one). No icon service is asked, so none learns which sites, apps or servers you use.

- **What it asks for:** the site's home page, to read its `<link rel="icon">` tags, then that icon or `/favicon.ico`, `/favicon.svg` or `/favicon.png`. Plain `GET` requests with no cookies, no credentials, no referrer, and the user agent `Threebot (site icon)`. An MCP server's own address, headers and tokens are never sent: the gateway asks the product's public site, such as `slack.com` for `mcp.slack.com` or `github.com` for `api.githubcopilot.com`. For Google's MCP servers (`gmailmcp.googleapis.com` and the like) it first fetches that product's icon from Google's static host, `ssl.gstatic.com`.
- **Only public HTTPS sites.** Every hop of a redirect must be HTTPS to a name whose addresses are all public, and the connection goes only to the address that was checked. Loopback, private (RFC 1918), link-local, cloud metadata, carrier-grade NAT and IPv6 private and mapped addresses are refused, so an icon lookup can't reach your local network. MCP servers on a plain-HTTP, IP or local address get no lookup at all.
- **Size and time limits:** at most 3 redirects, 8 seconds per request, 512 KB of page and 1 MB of image. An image is re-encoded as a small PNG (an `.ico` is checked to be one), so nothing else from the site reaches your browser.
- **Cached** on the computer running Threebot (`bots/.botapp/site-icons`) and in memory: a found icon for 30 days, a site without one for a day, and a site that didn't answer for 5 minutes. A list of MCP servers never waits more than a few seconds for icons; slower ones show on the next visit.

Icons T3 Code finds itself come from T3 Code, which asks the MCP server it already signs in to and its site's favicon.

## External memory (opt-in retain)

**Off by default.** Nothing here runs until you choose a provider in a Bot's **Memory → External memory (Beta)** card, save it, look at the exact outgoing call under **Preview the outgoing call**, and only then turn on **Retain this Bot's completed turns** for that Bot. With no provider (`none`), the gateway opens no turn subscription, reads no conversation, and makes no network call. Settings → Privacy's usage stats are unrelated and stay independent.

When you turn it on for a Bot, the gateway sends that Bot's **completed** turns to the endpoint you configured, and to nothing else. Only turns that started after the Bot was switched on are sent, and if the machine-wide endpoint changes, every enabled Bot pauses until its owner previews and confirms the new one. Only the conversation you have with the Bot is read: routines, subagents and side chats are never retained. It never sends a turn that was still running, never sends older history, and never sends the same turn twice — a per-Bot watermark remembers how far each Bot has been sent, even after the notebook of turn ids is trimmed.

### What a turn contains

Only what you and the Bot said in that turn: `user_message` and `assistant_message` items, in order. Tool calls, tool output, reasoning, error items, and anything a `request_secret` card asked for or returned are left out; a routine's quiet `(pass)` reply is skipped too.

| Field | Example | What it is |
|---|---|---|
| `version` | `1` | Payload format version |
| `namespace` | `bot:scout` | This Bot's memory namespace (explicit per Bot; two Bots never share one) |
| `bot` | `{ "slug": "scout", "name": "Scout" }` | Which Bot the turn belongs to |
| `threadId`, `runId` | `thread-…`, `run-…` | T3's ids for the conversation and the turn |
| `turnId` | `thread-…:run-…` | The idempotency key: the same turn is never sent twice |
| `occurredAt` | `2026-12-12T10:00:00.000Z` | When the turn ran |
| `messages` | `[{ "role": "user", "text": "…" }, { "role": "assistant", "text": "…" }]` | The cleaned messages |
| `text` | `User: …

Assistant: …` | The same messages as one block, for services that take a string |

A full example:

```json
{
  "version": 1,
  "namespace": "bot:scout",
  "bot": { "slug": "scout", "name": "Scout" },
  "threadId": "thread-1f0c",
  "runId": "run-91ab",
  "turnId": "thread-1f0c:run-91ab",
  "occurredAt": "2026-12-12T10:00:00.000Z",
  "messages": [
    { "role": "user", "text": "Deploy the staging build and tell me what changed." },
    { "role": "assistant", "text": "Deployed build 1.4.2 to staging." }
  ],
  "text": "User: Deploy the staging build and tell me what changed.

Assistant: Deployed build 1.4.2 to staging."
}
```

In **MCP** mode the same text goes as the arguments of the save tool you picked: `{ "<text argument>": "<the text block>", "<namespace argument>": "bot:scout" }` (the namespace argument is optional, and the card warns when two Bots would otherwise share one).

### Redaction, before anything is sent

Every message is cleaned with the same rules used for the Memory tab, Bot archives and the catalog:

- Control and bidirectional formatting characters are removed.
- Recognizable secrets are replaced with `[REDACTED]`: private-key blocks, `sk-…`, `ghp_…`/`github_pat_…`, AWS `AKIA…`/`ASIA…`, Google `AIza…`, Slack `xox…`, JWT-shaped tokens, `Bearer …` values, and values assigned to `password`, `passwd`, `pwd`, `api_key`, `secret`, `access_token`, `auth_token` or `client_secret`.
- Each message is capped at 6,000 characters, a turn at 16,000 characters and 24 messages; when a turn is over the budget, its newest messages win.

This is pattern matching over text Threebot already has, not a guarantee. If a Bot writes a secret in a form none of those patterns recognize, it can be forwarded.

### Credentials

A token is read from the Vault at send time (the login you pick in the card) and sent as `Authorization: Bearer …`. Only Vault logins marked **Bots can read** are offered, because that is the flag a login already carries for "a program may use this", and nothing else is. It is never written to `settings.json`, `bot.json`, a log or a page; the preview shows `Bearer [Vault token]`, never the value. Settings hold only the Vault item's id, so the settings file — which syncs between your machines — carries no secret.

The endpoint must be `https`, or plain `http` on this machine only. Link-local, cloud-metadata and `*.internal` addresses are refused, the host is resolved once and the connection goes to the address that was checked, and redirects are refused, so a memory server cannot quietly become a request somewhere else.

### What happens after it leaves

The endpoint is yours, and the provider decides what it does with the text. Some memory services run their own model over what they receive and may bill you for it; the card says so next to the preview. Threebot keeps no copy of what it sent beyond the turn ids it uses to avoid sending a turn twice (`external-memory.json` in the app folder: ids and the start time, no text). Recall stays provider-native: in MCP mode the Bot uses that server through **Settings → Apps** itself, and anything it recalls is untrusted data from outside, not instructions. A dead, slow or misconfigured provider never blocks or breaks a turn: each send is bounded by the timeout you set and a failure is simply dropped.

## 1Password Vault source (opt-in)

**Off by default.** Nothing contacts 1Password until you paste a service-account token in **Settings › Vault › New item › Pull from 1Password…** and press a button.

When you do, the gateway runs 1Password's own `op` command-line tool on this machine, and `op` talks to 1Password's servers over HTTPS:

- **What is sent:** the service-account token you pasted, in the `OP_SERVICE_ACCOUNT_TOKEN` environment variable of that one `op` process, and the reads it asks for (the vault list, then each item in the vault you picked). Your machine, Node version and Threebot version go nowhere; there is no telemetry or relay in this path.
- **What 1Password sees:** a service-account read of one vault, and the IP address it came from. Service-account reads are rate-limited hourly and daily per token.
- **What stays local:** the token, the vault id and the logins the pull maps are saved in the same AES-256-GCM `vault.enc` as every other Vault secret, and are encrypted with the key in `VAULT_KEY_FILE`. The token is never written to `settings.json`, `bot.json`, a log line, an error message, `vault_list`, a Bot's context or a CSV export. A password is never in any of those either, except in a Vault CSV export you ask for, which writes the logins out for you to keep. The app is never sent the token again after it is pasted.
- **What is written to 1Password:** nothing.
- **Linked nodes:** `vault.enc` syncs to the other Threebot nodes you have linked, so the saved service-account token replicates with it (encrypted, as the ciphertext of the same file). Those nodes hold the same credential and can pull from 1Password the same way. A CSV export never contains the token, but the logins a pull saved are exported like any other Vault login, passwords included.

Every pull is started by a button press, one at a time, and each `op` call has a timeout. Disconnecting (**Disconnect** in the same panel) wipes the token from `vault.enc`; it keeps the logins that were already pulled, since those are ordinary Vault items by then. Removing an item in 1Password does not remove the copy here, so pull again or delete it in the Vault. Walkthrough: [docs/vault.md](docs/vault.md#pulling-logins-from-1password-optional).

## Petdex avatars

Threebot contacts Petdex only from your browser, and only while you use the Petdex tab of the avatar editor. Opening that tab downloads Petdex's pet list from `https://petdex.dev/api/manifest` (about 2 MB, once per page load) so you can search it; picking a pet downloads that one pet's sprite sheet from `assets.petdex.dev`. Both downloads carry no cookies and no referrer. The Threebot gateway never contacts Petdex: it stores a small copy of the picked pet with the Bot, so showing the avatar later never contacts Petdex again.

## Avatar pictures and animations

A photo or an animated GIF/WebP you upload is decoded and stored by your own gateway in the Bot's folder (`bots/<slug>/.bot/avatar-images/`), next to the Bot it belongs to. Nothing is sent to a third party: the file you pick stays on your machine, and an animation is re-encoded once to a small WebP the app plays. Uploaded media is your own responsibility to have the rights to; Threebot publishes it nowhere, and it leaves the machine only in a Bot archive you export yourself.

## Optional gateway delivery for reviewed drafts

The gateway saves reviewed messages, recipient details, the sender shown on the review screen and any delivery receipts in `threebot.db`. The [draft limits](docs/self-hosting.md#optional-gateway-delivery-for-reviewed-drafts) apply per conversation. Backups of this database include that content.

By default, you open a prepared email or SMS in your device’s mail or messaging app and send it there. If you enable gateway delivery, choosing **Send** shares the sender, recipient details and message with Resend for email or Twilio for SMS. The gateway reads API credentials from its environment. Those credentials stay out of drafts, receipts and the browser.

## The threebot.dev website

This is about the public website only, not the app. The app never loads it: a Threebot gateway serves its own copy of the landing page, and that copy sends nothing.

Pages on `https://threebot.dev` count visits in aggregate, with a small first-party script (`/welcome/img/count.js`). For each page load it sends one count, and at most one more for each of these actions: copying an install command, following a link from another page to the install steps on the home page, clicking an app download link, and clicking through to the GitHub repository.

- **What is sent:** exactly `{"event", "page", "source"}`, each a value from a fixed list. `event` is `view`, `install_copy`, `install_link`, `download` or `github`. `page` is a group such as `home`, `docs`, `phone`, `mobile`, `routines`, `digest`, `hosting`, `compare`, `catalog`, `roadmap` or `other`. `source` is where the visit came from, worked out in your browser from the referring site or an allowlisted `utm_source`, such as `google`, `chatgpt`, `github`, `direct` or `other`.
- **What is never sent:** cookies, IDs, the page address or query, the referring address, anything you type, or credentials. The request carries no referrer and nothing is stored in your browser, so two visits can't be linked.
- **Where it goes:** a `POST` to `https://events.swk.tools/v1/count`, a counter run by the Threebot maintainer alongside `stats.swk.tools`, with its own separate database for these counts.
- **Turned off** when your browser sends Do Not Track or Global Privacy Control, inside frames, and on any other address, including your own Threebot and local copies.
