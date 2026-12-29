# MCP servers: the T3 Code contract

Threebot manages the MCP servers T3 Code gives its agents. It reads and writes T3's own settings and never keeps a copy. This note covers what Threebot relies on, checked against pingdotgg/t3code main (`packages/contracts/src/agentTools.ts`, `settings.ts`, `provider.ts`, `apps/server/src/mcp/toolkits/environment`) in December 2026.

## Connected apps: T3 Code's MCP servers by default

Decided 9 December 2026: T3 Code's own MCP servers are **the** way to connect apps in Threebot. Today, connections are handled by T3's MCP servers: a server added in Settings → Apps is saved in T3 Code's settings, every Bot's agent gets it when its next session starts, and the agent signs in with the user's own account. Threebot keeps no copy and no tokens.

[Executor](https://executor.sh) is opt-in, for people who already run it: its hosted apps (one-click sign-in for Gmail, Calendar, Drive, X) join the same Apps screen once it is configured and switched on ([architecture.md](architecture.md#executor-labs) has what the switch changes).

## Settings → Apps

One screen for everything a Bot can use, whichever way it connects ([`web/src/components/AppsPane.tsx`](../web/src/components/AppsPane.tsx), merge rules in [`web/src/lib/apps.ts`](../web/src/lib/apps.ts)):

- **Connected** is one list by name: each MCP server (on/off switch, MCP Gateway sign-in; tap to edit) and each hosted Executor app (account status, Manage or Sign in). **Add custom MCP…** opens the server form; **More** has Import from agents, Copy from another machine and Sync to other machines. With a paired machine picked, only that machine's MCP servers show.
- **Browse** is one grid from the catalog ([catalog-templates.md](catalog-templates.md)) and, when Executor is on, its hosted apps, one card per app. Apps match by name (lowercased, letters and digits only) or id, and a saved server matches its catalog entry by URL under any name (`savedAs` in [`shared/suggested-mcp-servers.mts`](../shared/suggested-mcp-servers.mts)). The card connects with, in order: the source already connected; the official MCP server (HTTP OAuth); the hosted Executor app; the local command, tagged **Runs locally** and reviewed before it is saved. A hosted app's sheet offers the MCP twin as **Use local MCP instead** while it has no account.
- **Connect** on an HTTP app saves it at once (a taken name gets a number, so it never replaces a saved server) and starts its MCP Gateway sign-in when the gateway is on; an app that needs its own OAuth client, like GitHub, opens the form with a note instead. A catalog app whose vendor only accepts your own OAuth app asks for one first ([below](#apps-that-need-your-own-oauth-app)). Nothing is added by default.
- When Executor is configured but off, Browse ends with one **Hosted apps (Executor)** switch; on without its token, Connected shows one notice.

### Apps that need your own OAuth app

Some catalog apps are hosted by the vendor but won't register Threebot as a client themselves: you create the OAuth app in your own account with the vendor, and Threebot signs in with it. Asana, Box, Canva and the official Slack server are examples.

**Connect** on one of these opens a setup dialog before anything is saved. It links to the vendor's own page for creating an OAuth app: open it, register the app there, then paste in what it gives you.

- **Client ID**, always.
- **Client secret**, when the vendor issues one next to the client ID. The field is tagged **Required** then, and **Optional** when the vendor doesn't use one.

The dialog also repeats the catalog's note about that vendor's flow. **Connect** saves the server and starts its sign-in like any other.

Both values belong to that server, not to the Vault: the secret is stored as a sensitive MCP server variable, write-only like every other secret in [Secrets are write-only](#secrets-are-write-only-38037), and only that server's sign-in uses it. **Settings → Vault** holds the logins and API tokens your Bots use ([vault.md](vault.md)); none of this goes there. To change a client ID, edit the server under **Settings → Apps → Connected**. A client secret can't be read back, so you enter it again rather than copy it out.

A connector with no usable setup page is refused on purpose. Without the vendor's page you can't create the app, so the server could never be signed in, and Threebot won't save a server nobody can connect. The dialog says so and keeps **Connect** disabled.

## Where servers live

- **Global (this machine):** `settings.mcpServers`, keyed by name (`^[a-z][a-z0-9_-]{0,47}$`; `t3-code` and `t3-code-direct` are reserved). Each entry is `{ enabled, transport }`.
  - `transport` is `{ type: "stdio", command, args, env: Variable[] }` or `{ type: "http", url, headers: Variable[], oauth?: { clientId, clientSecret? } }`. The `oauth` client is for servers that don't let a client register itself, such as Google's (#46510). Only Claude and Codex use it.
- **Per project (a Bot is a project):** `settings.projectSettingsOverrides[projectId].mcpServers`. An entry with a `transport` adds a server to the project, or replaces the global one with the same name. `{ enabled }` alone switches a global server on or off for the project (#45175, #45362).
- **Agent sessions:** each session gets the enabled servers next to T3's own `t3-code` server, when it next starts. T3 never edits a provider's own config. Claude, Codex, Grok, OpenCode and the ACP agents (Antigravity, Kiro) get them. ACP agents that can't use URL servers get only the command servers. Nothing syncs back from a provider's own config.

## Reading and writing

| What | How |
|---|---|
| Read | WS `server.getSettings` (and `server.getConfig().settings`). |
| Write global | WS `server.updateSettings { patch: { mcpServers: { [name]: entry \| null } } }`. Each entry replaces one server; `null` removes it. Needs `providers:manage`. |
| Write per project | The same RPC with `patch.projectSettingsOverrides[projectId]`. T3 replaces the project's whole entry, so Threebot sends back the rest of the entry as it read it, and runs one write per machine and project at a time (`server/t3-project-settings.mts`), shared by the Bot's own servers, per-Bot MCP switches and per-Bot skill settings ([Harnesses](harnesses.md#where-a-skill-comes-from)). |
| Effective list | WS `tools.list { projectId? \| threadId? }` gives `{ name, summary, definedBy, settingsEnabled, enabled }` for each server. |
| Linked machine | MCP tool `t3_mcp_servers_read { environmentId, projectId? }`, forwarded by the local T3. Reads only: T3 refuses `t3_mcp_server_update` from a linked caller. |

## Secrets are write-only (#38037)

A `Variable` is `{ name, value, sensitive, valueRedacted? }`, and an OAuth `clientSecret` has the same fields. When a `sensitive` value is saved, T3 moves it into its secret store and keeps it out of settings.json. Every answer shows it as `{ value: "", valueRedacted: true }`, and sending that back keeps the stored secret. Secrets are stored under the server's name, so renaming a server means entering its keys again.

Threebot's gateway adds one more layer. The browser sends a new secret as `{ secret }`, or `{ stored: true }` to keep the one T3 has. Every answer, from this machine or a linked one, shows a secret only as `{ stored }`. On a linked machine, a plain value whose name looks like a credential (auth, token, key…) is also shown as `{ stored }`, unless it only names a variable (`${NAME}`). An OAuth client secret is always treated as a secret, even when it was saved as plain text. The gateway never logs a request body. When a save that carries a secret fails, the gateway shows a fixed message instead of T3's, in case T3's message repeats the secret. Saves go one at a time, because T3 replaces a project's whole entry.

## Sign-in (OAuth)

Sign in from the conversation that asked for access. Threebot sends each step to the T3 Code
machine that owns that conversation. On a phone, approve access in the browser. If the last page
doesn’t load, copy its full address into the sign-in sheet and choose **Finish sign-in**.

If T3 says the Bot’s session ended, send the Bot a message and use the new sign-in prompt. For a
connection error, check that the machine is online and choose **Retry**. A separate startup warning
shows the affected app and any HTTP status. **Details** expands its diagnostic.

- When a Claude or Codex session finds a server that needs a sign-in, it adds a `system_notice` turn item with `mcpSignIn: { server }` to the thread.
- `provider.mcpSignIn.start { threadId, providerThreadId, server }` returns `{ authorizationUrl | null, signedInAt }`. An explicit null URL and a sign-in timestamp mean T3 has already confirmed access. A missing URL or empty reply is an error.
- The user approves the sign-in in a browser. The browser then lands on the agent's callback page, a localhost page on the agent's machine.
- T3 can't send that callback anywhere else. `start` takes no redirect address: Claude Code and Codex choose their own localhost callback, and the authorization request is bound to it and to a PKCE verifier only the agent holds. So the redirect can't land on Threebot's gateway.
- When the browser is on the agent's machine, the callback page loads and the agent finishes by itself. T3's `complete` checks for that first and then succeeds without reading `callbackUrl`. Threebot's `POST /api/mcp/sign-in/check` uses this. It calls `complete` with an address that can't be parsed: T3 refuses that before an agent sees it, so a check never disturbs a sign-in. The sign-in dialog asks every few seconds while the sign-in page is open, and closes once the agent is done.
- Anywhere else, such as a phone, the callback page won't load. The user pastes its address into `provider.mcpSignIn.complete { …, callbackUrl }` (Codex's is then fetched by T3 on the agent's machine). This is the fallback, shown first on touch devices.
- A stopped session returns HTTP 409, an expired approval returns 410 and a provider refusal returns 422. Threebot keeps the callback address out of error messages.
- Antigravity can't sign servers in from T3 (T3 answers "This agent can't sign MCP servers in from T3 Code."). Claude.ai connectors sign in on claude.ai.

## Checking a server before saving

Settings → Apps checks a proposed entry with a real, bounded handshake before saving it: `initialize`, `notifications/initialized`, then `tools/list`, followed by cleanup. A disabled server is saved without a handshake. The check runs in a staging copy, so a failed edit never replaces a working saved server.

- **Command:** the command is started with the proposed arguments and environment. Stored secrets are write-only in T3, so Threebot cannot read their values; a kept `{ stored: true }` is left out of the check. If the check fails, the UI shows the error with **Save anyway**, so an offline or not-yet-running server can still be saved.
- **URL:** the proposed URL and headers are used. `401`/`403` (or OAuth's `-32001`) means the server is reachable but needs a sign-in: the UI says **Needs sign-in** and offers **Save anyway**, since the sign-in itself needs the server saved first. An unreachable URL, a redirect, a non-200 answer or malformed JSON-RPC is a check failure.
- **Where it runs:** the check runs on the machine the gateway is on. A server being edited for another machine is validated but not started from here; the answer says it wasn't checked. The gateway's own credentials (`T3_*`, `THREEBOT_*`, `BOT_*`, `VAULT_*`, `CF_ACCESS_*`, `VAPID_*`) are never put in a tested command's environment or expanded from `${...}`.
- **Secrets:** no secret value, stderr line, URL credential or response body is ever put in an answer, an error or a log. The answer only says how many tools were listed and whether the server asked for a sign-in.

The UI runs this staged check when **Verify & save** is pressed for an enabled server (the button reads **Save** for one that stays off) and when **Test** is pressed, which never saves. A failed check or one that needs a sign-in stops the save and leaves **Save anyway** next to the message. The browser calls `POST /api/mcp/verify`; the existing PUT routes stay unverified, so other clients keep working the way they did.

## Status

T3 Code has no RPC for a live connection status. What it exposes is:

- whether a server is on for a project's or thread's sessions (`tools.list`);
- the sign-in notices above, which say a server needs a sign-in.

Threebot also refreshes every open MCP view on the gateway's `mcp` event, so a change made elsewhere shows at once.

## Older T3 Code

Everything is feature-detected:

- With no `mcpServers` in the settings, Threebot says this T3 Code can't manage MCP servers.
- With no `tools.list`, the effective list is `null`.
- If a linked machine has no `t3_mcp_servers_read` tool, it reports `supported: false`.
- If T3 has no sign-in RPC, the gateway returns a plain error.

## Server icons

T3 Code sends an MCP server's icon as `icon` on `mcpGateway.servers` entries and by name from `mcpGateway.serverIcons`: a small image data URL, the icon the server advertises or its site's favicon. The gateway passes on only image data URLs (PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, SVG; base64 or percent-encoded; at most 64 KB) and drops anything else, such as an address, `javascript:` or `data:text/html`. The app checks again and shows an icon only as an `<img>`, so an SVG runs no script; one that fails to load, or none, shows a globe (URL server) or terminal (command server).

For an HTTPS server T3 shows no icon for, the gateway looks one up from the product's own site (`server/mcp-icons.mts`): `mcp.` and `api.` endpoints map to their domain (`mcp.linear.app` → `linear.app`), Google's MCP hosts to their product's icon on `ssl.gstatic.com`, then its site (`gmailmcp.googleapis.com` → `mail.google.com`), `api.githubcopilot.com` to `github.com`, `mcp.notion.com` to `notion.so`, `*.metabaseapp.com` to `metabase.com`; any other host is tried as itself, then its domain. The fetch is `server/site-icons.mts`'s, public HTTPS only; [PRIVACY.md](../PRIVACY.md#site-and-mcp-server-icons) has its limits and caching.

## Built-in `bot` MCP server & `threebot_docs`

Every Bot automatically receives Threebot's own local `bot` MCP server (`POST /mcp/bot`, Streamable HTTP, loopback-only, forwarding headers refused). Since v0.2, each Bot authenticates with a scoped, revocable bearer token (a per-Bot HMAC of the shared secret, `server/bot-token.mts`) instead of sharing a single master secret — see [SANDBOX.md](SANDBOX.md).

The `bot` server exposes:

- **Vault (`vault_*`):** `vault_list`, `vault_fill_password`, `vault_fill_username`, `vault_save_login`, `vault_secret_file`, `vault_save_contact`.
- **Memory (`memory_search`):** Read-only ranked search over the Bot's `MEMORY.md`, `memory/notes/`, `memory/log.md`, and shared memory.
- **Routine progress (`routine_progress_read`, `routine_progress_save`):** Per-routine checkpoint note under `.bot/routines/`.
- **Routine handoffs (`routine_handoff_send`, `routine_handoff_list`, `routine_handoff_reply`):** Ask or update another Bot on the same machine from one of your routines without waking it again for evidence it was already woken for (`wake_if_changed`, `record_only`, `force_wake`), and record answers to a wake's `requestId`. See [Routines → Bot Handoffs Across Runs](routines.md#bot-handoffs-across-runs).
- **Projects board (`projects_*`):** Available when **Settings → Beta → Projects board** is enabled.
- **Local docs (`threebot_docs`):** Read-only tool (`{ action: "list" | "search" | "read", query?: string, slug?: string }`) serving the exact bundled offline docs for the running Threebot version (iOS/Android setup, remote access, routines, gate scripts, themes, troubleshooting, and MCP guides) with bounded output and strict slug validation.
- **Usage limits (`usage_limits`):** Read-only tool (`{ lab?: "all" | "anthropic" | "openai" | "google" | "xai" | "other", refresh?: boolean }`) serving the provider limits shown in **Settings → Usage**: percent used and remaining, reset times and the last check for each connected account, with every time in UTC. It needs the Bot's own bearer, like memory and open tasks. `warnings` says when T3 Code's live limits or its provider config could not be read, and when nothing could be read the tool answers with an error instead of an empty list. CLIProxyAPI hub accounts and OpenCode Go limits are extras: when one of them fails or takes longer than about 2 seconds, it is left out **without** a `warnings` entry, so a missing account or window does not mean it has no limit. `unavailableReason`, when there is one, is `unsupported`, `probeFailed` or `unknown`, which stands in for any other text so that no address or host name gets through. A Bot can check how much of a plan is left before it starts long work. Answers are cached for 15 seconds. `refresh: true` skips that cache and asks T3 Code again, but a refresh within 3 seconds of the end of the last one repeats that refresh's result, whether it worked or failed, with its original `updatedAt`, `warnings` or error. Calls without `refresh` never reuse a failed read: they ask again for the part that failed. A new T3 Code token clears the cache and the 3-second wait at once. Account links, emails and saved secrets are left out.

## `my-browser` server (Labs)

A Bot allowed to use one of the user's own browsers ([My Browser](architecture.md#my-browser-labs); **the extension isn't published yet**) gets a second server, `my-browser` (`POST /mcp/browser`, loopback-only, forwarding headers refused). It needs the Bot's own bearer: the shared one gets 403. While Labs is off the route answers 404.

| Tool | Does |
|---|---|
| `browser_status` | The browsers this Bot may use, whether each is connected, and its open tab groups. |
| `browser_open` | Opens a page in the Bot's tab group, or starts one. |
| `browser_snapshot` | Reads a tab as text, with a ref for each element. Required before acting. |
| `browser_act` | `click`, `type`, `hover`, `select`, `press`, `scroll` or `navigate`. |
| `browser_screenshot` | A picture of the visible part of a tab. |
| `browser_close` | Closes a tab or the whole group. |

The list is the same for every Bot; permission is checked on each call.

- **Who gets it:** only Bots allowed on a browser, registered in the Bot's T3 Code project next to `bot`. It is never written to `.mcp.json`, `.codex/config.toml` or `.pi/mcp.json`, and it doesn't show in **Settings → Apps**. Threebot only replaces or removes an entry that is its own (loopback, path `/mcp/browser`); a `my-browser` of yours is left alone and reported as a conflict.
- **Limits:** it needs a T3 Code with per-project MCP servers, so Bots on an older T3 Code don't get it, and neither does a Bot running on another machine. Harnesses that don't take T3 Code's MCP servers, such as Pi, don't get it either. A change applies when the Bot starts its next session.

## T3 Labs MCP Gateway & Curated MCP Store

- **T3 Labs MCP Gateway:** When T3 Code enables `mcpGateway.*`, Threebot lists managed gateway connectors (`GET /api/mcp/gateway`, with optional `?projectId=` for a Bot's own HTTP servers) and runs their OAuth lifecycle through `POST /api/mcp/gateway/{start,complete,sign-out}` (with optional `projectId` in the body) without ever exposing credentials to the browser. On an older T3 Code that ignores `projectId` and does not echo it back, per-project gateway status quietly reports `supported: false`.
- **Curated MCP Store (`swk-tools/threebot-catalog`):** Browse **Official Verified** HTTP OAuth servers and **Reviewed Community** `stdio` servers directly inside **Settings → Apps → Browse**. See [MCP Store, Bot Templates & T3 Labs MCP Gateway](catalog-templates.md).


## FAQ

### Does Threebot keep its own copy of my MCP server settings?

No. Threebot reads and writes T3 Code's own settings (`mcpServers`, globally or per Bot) and keeps no copy. A server you add in **Settings → Apps** is the same server T3 Code shows, and its secrets stay write-only in T3's secret store.

### Which MCP servers can I add from the catalog, and how are they checked?

Official servers connect over HTTP with the vendor's own OAuth sign-in, so no token is pasted anywhere. Community servers run a local command: catalog maintainers review them, pin the package they run, and mark their secret settings as sensitive. Every enabled server also passes a real `initialize` and `tools/list` handshake before it is saved.

### Do my MCP tools work in Claude Code, Codex and Gemini alike?

Yes. T3 Code gives every session the enabled servers whichever harness runs it: Claude Code, Codex, Grok, OpenCode and ACP agents such as Antigravity (Gemini). ACP agents that can't use URL servers get the command servers only. Each Bot also gets Threebot's own `bot` server in every harness.

### Can one Bot have MCP servers that other Bots don't?

Yes. A Bot is a T3 Code project, so it can have servers of its own or switch a global server on or off for itself alone. Everything else keeps using the global list.
## Gateway routes

| Route | Does |
|---|---|
| `GET /api/mcp` | `{ supported, servers, projects, icons, gateway? }` for this machine. `icons` are the ones T3's gateway list carried. |
| `GET /api/mcp/icons` | `{ icons }`: each server's icon by name, T3's (`mcpGateway.serverIcons`) else one the gateway found from the server's address. |
| `GET /api/mcp/gateway` | Lists servers from T3 Labs MCP Gateway (`mcpGateway.*`). Accepts optional `?environmentId=` and `?projectId=` (per-project rows require T3 to echo matching `projectId`). |
| `POST /api/mcp/gateway/start` / `complete` / `sign-out` | OAuth sign-in and sign-out lifecycle for T3 Labs MCP Gateway servers (`{ name, projectId?, callbackUrl? }`, optional `?environmentId=`). |
| `PUT` / `DELETE /api/mcp/servers/:name` | Add, replace, switch or remove a global server. |
| `PUT` / `DELETE /api/mcp/projects/:projectId/servers/:name` | Give a Bot its own server, or `{ enabled }` to switch a global one; DELETE goes back to inheriting. |
| `POST /api/mcp/verify` | Staged `initialize` + `tools/list` for `{ name, projectId?, input }`; never saves. |
| `POST /api/mcp/sync` | Sync MCP server definitions across directly paired machines in the fleet. |
| `GET /api/mcp/projects/:projectId/effective` | `tools.list` for the Bot. |
| `GET /api/mcp/machines/:environmentId` | A linked machine's servers, read-only. |
| `POST /api/mcp/sign-in/start` / `check` / `complete` | T3’s sign-in flow. Each step takes `?environmentId=` for a paired machine. The check reports whether the agent already finished. |
