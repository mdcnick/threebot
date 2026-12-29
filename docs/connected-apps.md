# Connected apps: Executor and Google OAuth setup

How Bots connect your apps through Executor, and the Google Cloud console steps a Bot follows to create the OAuth client a Google sign-in needs.

When Executor is set up, your apps (email, calendar, Slack, GitHub, Notion, docs and so on) reach Bots through the `executor` MCP server. Bots use it before any built-in app connector of their harness, which may be signed in to a different account, and before the browser. Without Executor, apps are MCP servers you add in **Settings → Apps**.

## Self-hosted Executor: connecting an app

Executor holds the credentials: a Bot never asks you for passwords or API keys for an app Executor can connect, and doesn't sign in to an unconnected app itself. It searches Executor's tools for the app and calls them; it falls back to the browser only when Executor has no tool for the job, and says why. It doesn't use its harness's own app connectors or plugins (like Codex's Gmail plugin), which may be signed in to another account.

A Bot connects apps itself when you ask ("connect my Gmail", "add the Linear MCP") or when its work needs one, with the Executor Admin app's tools (it finds them with Executor's `search`: "apps install", "catalog", "importCustom", "accounts connect"). It installs the service from the catalog, or adds a remote MCP server by its URL, then requests a connection for the app's account requirement.

Before it sends you a connect link, it makes sure the link leads straight to the service's sign-in, not to a form asking you for an OAuth client:

1. It calls Executor Admin's `accounts.oauthSetup` for the app's provider and method, and `oauthClients.list`. If a client for that authorization server already exists, it skips to step 4.
2. Otherwise it creates the OAuth app itself in its browser (for Google, see below), with the scopes `oauthSetup` listed and the redirect URI `<your Executor URL>/api/oauth/callback`.
3. It registers the client with `oauthClients.register`: the issuer from `oauthSetup`, the client ID and secret, and the whole organization as the audience. It never pastes the secret in chat.
4. Only then does it create the connection (`appAccounts.userConnect`) and send you its link.

The link comes on its own line, like `[Connect Gmail](https://…)`, and the app shows it as a **Connect** card. The Bot waits for you to finish signing in, then checks the account works before using it. If the Executor Admin tools aren't available, the Bot sends you to your Executor's **Apps** page instead.

## Creating a Google OAuth client

One Google client serves all of your Google apps (Gmail, Calendar, Drive…). In the Bot's browser:

1. Open [console.cloud.google.com](https://console.cloud.google.com) and create a project named "Bot", or reuse it.
2. Enable the APIs the app needs (Gmail, Calendar, Drive…).
3. In **Google Auth Platform**, choose **External**, name the app "Bot", and use your email as the support email and as a test user.
4. Add the scopes `oauthSetup` listed.
5. **Publish** the app, so sign-ins don't expire after 7 days.
6. Under **Clients**, choose **Create OAuth client → Web application**, with the authorized redirect URI `<your Executor URL>/api/oauth/callback`.

The Bot hands over to you only for the Google sign-in itself. Then it registers the client (step 3 above) and creates the connection.

## Executor Cloud

With Executor Cloud, there is no OAuth client to create: Bots use the hosted connection flow, in the organization configured in Threebot (its `AGENTS.md` names it), never a manual Executor dashboard or developer OAuth clients. If the hosted flow needs extra setup, the Bot names the blocker; it never claims a connection that didn't happen.

- Executor holds the account credentials: Bots never ask for app passwords or API keys in chat, and never expose the gateway token, private MCP configuration or credential files.
- Bots discover tools with `search` and `describe`, then invoke the exact discovered paths with `call` or `execute`. The MCP surface is fixed; each app is not a separate MCP server.
- Installed doesn't mean connected: the Bot checks the app's account requirements and linked accounts. A user account requirement connects with `appAccounts.userConnect`; an app requirement with `appAccounts.appConnect`, which needs app-edit access. The Bot discovers their exact signatures first. To reconnect an existing account, the request includes its account ID.
- To connect an app, the Bot installs it if needed, requests its connection, and sends the returned direct connection URL on its own line, like `[Connect App](https://...)`; the app shows a tracked **Connect** card. Once you're back, it checks `accounts.connection` (no busy-polling; an opened or closed window isn't success); the app counts as connected only once a saved account is linked to the named requirement, and the Bot then re-discovers its tools.
- Expired, cancelled or failed requests need a new connection request. The Bot explains the failure and keeps your existing account; it never substitutes another account or backend.
- The self-hosted Executor is a separate backup: there is no automatic failover or credential sync, and Bots don't switch to it on their own. Apps you chose to skip are never connected unless you ask again.
