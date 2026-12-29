# Self-hosting

Threebot is one Node process next to a T3 Code server. It keeps everything in `THREEBOT_HOME` (default `~/.threebot`).

## Install, run and update

The installer and the `threebot` command work like T3 Code's `install.sh` and `t3`:

```sh
curl -fsSL https://raw.githubusercontent.com/swk-tools/threebot/main/install.sh | sh
threebot up            # token from T3 Code, background service, address
threebot status        # version, service, remote access
threebot doctor        # memory, disk, Node, service, linger, T3 Code, remote access, with fixes
threebot update        # newest release; rolls back if it doesn't start
threebot rollback      # the version before the last update
```

- **Releases & dual-channel updates (Stable & Nightly):** Releases are GitHub release assets: `threebot-<version>.tar.gz` and `SHA256SUMS`. Pushing a `v<version>` tag that matches `package.json` builds and publishes them (`.github/workflows/release.yml`). Tags with a `-` are **Nightly / preview** builds. Switch between **Stable** and **Nightly** anytime in **Settings → Updates** or via `threebot update --preview` (and back to Stable with `threebot update`). Every update checks `SHA256SUMS`, keeps the prior version under `runtime/previous`, and rolls back automatically if `/api/health` fails to come up.
- **Release notes** follow T3 Code's format, and the app shows them in Settings → Updates, in the update button's popover, and in the in-app **What's new** dialog: a header (`**v0.1.7** · 23 changes from 4 contributors`, bots not counted), 1–7 curated highlights, `### Plus N more changes.`, and GitHub's "What's Changed" list under a "Full changelog" fold.
  - **Required per stable release:** Before tagging a stable release `v<version>`, check in `release-notes/v<version>.md` in the release prep PR with 1–7 bullets in `- **Label.** One sentence.` format (append `(#12, #14)` to map a bullet to the PRs it covers so they are excluded from `Plus N more`; add `(beta)` where it applies). On stable `vX.Y.Z` tags, `.github/workflows/release.yml` validates `release-notes/$GITHUB_REF_NAME.md` immediately and compiles the full GitHub Release body via `scripts/release-notes.mts` (prerelease/nightly tags with `-` keep `--generate-notes`).
  - **The website follows the notes:** in the same PR, run `node scripts/sync-docs.mts`. It adds the release to [threebot.dev/roadmap](https://threebot.dev/roadmap/) and the home page's recently shipped list, and sets the site's fallback version from `package.json`; CI (`server/docs-registry.test.mts`) fails until it has run. The row uses the first highlight's label and first sentence. Optional HTML comments under the title date the row and replace that text, and never appear in the release body: `<!-- date: YYYY-MM-DD -->`, `<!-- headline: Short title -->`, `<!-- summary: One sentence. -->`. Merging the release prep PR publishes threebot.dev right away, so the new row links to a release page that appears only once the tag's release workflow publishes it (usually a few minutes later); tag right after merging. If two PRs that each ran the sync merge back to back, run it again on `main`.
  - To validate a highlights file locally or rebuild/edit release notes manually:

  ```sh
  # Validate release-notes/v0.1.42.md before tagging
  node scripts/release-notes.mts --check-highlights release-notes/v0.1.42.md

  # Preview or backfill a GitHub release manually
  node scripts/release-notes.mts v0.1.41 v0.1.42 --highlights release-notes/v0.1.42.md --require-highlights --out notes.md
  gh release edit v0.1.42 --notes-file notes.md
  ```

  It asks GitHub (through `gh`) for the generated notes between the two tags and for each PR's author. Pass `--auto-previous` with a single `<new tag>` to resolve the previous stable release automatically, `--target <ref>` when the new tag isn't pushed yet, and `--repo owner/name` for another repository.
- **Layout:** `~/.threebot/runtime/versions/<version>` holds each installed version, `runtime/current` links to the one running, and `runtime/previous` to the one before. `~/.local/bin/threebot` runs `current`.
- **Service:** launchd agent `tools.threebot.gateway` on macOS, systemd user unit `threebot.service` on Linux (root gets a system unit, below). Both run `threebot serve`, which reads `~/.threebot/.env`. Logs are in `~/.threebot/logs/`; the gateway keeps `gateway.log`, `update.log` and `t3-serve.log` to 10 MiB each plus three rotated copies. On Linux, `threebot up` turns on systemd linger for you so the service keeps running after you log out, and prints the `sudo loginctl enable-linger` command when the system doesn't allow it. `t3 service protect` (T3 Code 0.1.6 or newer) also keeps the T3 server alive when a Bot's commands fill the machine's memory.
- **Standalone headless setup (Linux VPS, Docker, no systemd):**
  - If T3 Code is not yet installed, `threebot up` (and the in-app Setup Guide) can automatically install T3 Code's official standalone release (`https://t3.codes/install.sh` / `install.ps1` into `~/.t3/runtime/versions/`), start `t3 serve`, and issue a session token.
  - On systemd Linux servers, `threebot up` enables linger so both `t3` and `threebot.service` survive SSH logout (if it can't, run the `sudo loginctl enable-linger <user>` it prints), and `t3 service protect` (T3 Code 0.1.6+) keeps runaway Bot builds from OOM-killing T3.
  - On minimal Linux VPS, containers, or WSL **without systemd**, run `threebot up --no-service` to write `~/.threebot/.env` and `~/.threebot/t3-token` without touching systemd, then run `threebot serve` alongside `t3 serve --no-browser` under your supervisor (`tmux`, `supervisord`, `s6`, `pm2`, or Docker).
  - For a gateway that connects exclusively to remote paired T3 machines with no local `t3 serve`, set `THREEBOT_REMOTE_ONLY=1` and configure linked routes.
- **Security hardening:** Threebot gives each Bot its own revocable MCP token (`server/bot-token.mts`), avoids mutating global provider configs (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`) by default unless `THREEBOT_ALLOW_GLOBAL_CONFIG=1` is set, restricts `/mcp/bot` strictly to loopback callers with no proxy/forwarding headers. Bots are not sandboxed: they run as the user that runs T3 Code. See [Bot Isolation & Sandboxing](SANDBOX.md) for what does isolate them.
- **Always-current local docs:** The running Threebot build bundles its matching Markdown docs offline at `GET /api/docs` (and `GET /api/docs/:slug`), and exposes them to every Bot via the read-only `threebot_docs` MCP tool. See [Troubleshooting](troubleshooting.md) when diagnosing setup or runtime issues.
- **Installer settings:** `THREEBOT_VERSION`, `THREEBOT_HOME`, `THREEBOT_INSTALL_BIN_DIR` and `THREEBOT_RELEASE_BASE_URL` (a mirror holding `v<version>/` folders).

## Linux VPS quick start (Ubuntu / Debian / Docker / Caddy)

Most people run Threebot on a small always-on Linux server. On a fresh Ubuntu 22.04+ or Debian 12+ VPS with 2 GiB of RAM or more:

```sh
# Node.js 22.18+ (here: Node 24 from NodeSource)
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt-get install -y nodejs git
curl -fsSL https://raw.githubusercontent.com/swk-tools/threebot/main/install.sh | sh
threebot up --tunnel     # installs T3 Code, starts both, asks for a password, prints an HTTPS link + QR code
threebot doctor          # checks the server and prints a fix for anything wrong
```

`threebot up --tunnel` opens a Cloudflare quick tunnel and prints its `https://*.trycloudflare.com` link with a QR code in your SSH terminal, so you can open Threebot on your phone right away. The link changes when Threebot restarts; for a fixed address use Tailscale (`threebot tailscale on`), a named tunnel with [Cloudflare Access](cloudflare-access.md), or your own domain behind Caddy (below). Without `--tunnel` or `--tailscale`, `threebot up` prints the exact `ssh -L 3780:127.0.0.1:3780 <user>@<host>` command to open it from your computer instead.

- **Keep it running after you log out.** Without linger, systemd stops your user services, Threebot's and T3 Code's, the moment your last SSH session closes. `threebot up` and `threebot service install` turn it on for you; when polkit refuses, they print `sudo loginctl enable-linger <user>` in a warning. `threebot doctor` shows `Linger: yes/no`.
- **Logged in as root?** A fresh VPS often only has root, and root's `systemctl --user` usually has no session bus. As root, `threebot up` installs a system unit, `/etc/systemd/system/threebot.service` (`WantedBy=multi-user.target`), and `threebot service status|restart|uninstall` manage it. Pass `--system` or `--user` to choose explicitly. Under `sudo` from another account it stops and asks you to choose, so a user install never turns into a root one by accident. A dedicated non-root user (`adduser threebot`) is still the safer choice.
- **Unattended restarts.** The unit sets `StartLimitIntervalSec=0`, so a boot-time race or a port clash never leaves the service permanently stopped, and `TimeoutStopSec=20`: on stop, the gateway and everything it started get SIGTERM together and 20 seconds to close.
- **2–4 GiB of RAM.** Add swap: it's the difference between a slow build and an OOM kill. `threebot doctor` warns at 2 GiB or less with no swap and prints these commands:

  ```sh
  sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
  sudo mkswap /swapfile && sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
  ```

  On a host with 4 GiB or less, the service runs the gateway with a heap cap (`--max-old-space-size=384` at 2 GiB or less, `512` up to 4 GiB), so V8 collects garbage before it grows into memory the Bots' tools need. Set `THREEBOT_MAX_OLD_SPACE_MB` (`0` turns it off), or `--max-old-space-size` in `NODE_OPTIONS`, before `threebot up` to choose another cap. Each active Bot on Antigravity or Pi also runs a small stdio MCP bridge; it is plain JavaScript on `node:http`, about 55–60 MB of RSS each on Linux.
- **Docker.** [`deploy/docker/`](https://github.com/swk-tools/threebot/tree/main/deploy/docker) runs Threebot and T3 Code in one container as an unprivileged user, with all state in one named volume, a healthcheck on `/api/health`, and the port published on the host's loopback only. It requires a password:

  ```sh
  git clone https://github.com/swk-tools/threebot && cd threebot
  export THREEBOT_PASSWORD='a long passphrase'
  docker compose -f deploy/docker/docker-compose.yml up -d --build
  docker compose -f deploy/docker/docker-compose.yml exec threebot npm install -g @anthropic-ai/claude-code
  docker compose -f deploy/docker/docker-compose.yml exec threebot claude auth login
  ```

  AI tools installed with `npm install -g` land in the volume, so they survive rebuilds. Update Threebot by pulling and rebuilding (`git pull` and the same `up -d --build`); `threebot update` doesn't apply inside the image. Behind a reverse proxy on the host, every request reaches the container from Docker's bridge address, so the sign-in lockout counts all clients as one; use a long password.
- **Your own domain (Caddy or nginx).** Keep `HOST=127.0.0.1`, set a password with `threebot password`, and put a reverse proxy on the same server in front of `127.0.0.1:3780`. [`deploy/reverse-proxy/Caddyfile`](https://github.com/swk-tools/threebot/blob/main/deploy/reverse-proxy/Caddyfile) gets a certificate automatically; [`nginx.conf`](https://github.com/swk-tools/threebot/blob/main/deploy/reverse-proxy/nginx.conf) works with certbot. Both pass WebSocket upgrades, keep the original `Host` and set `X-Forwarded-For` and `X-Forwarded-Proto`. Threebot only trusts `X-Forwarded-For` from a proxy on the same machine. Set `APP_URL=https://your-domain` in `~/.threebot/.env` so the links Bots share are absolute.

## Keep a Bot running from a checkout

Bots only run while T3 Code and the gateway do, so run both as services on a machine that stays on ([a Mac mini, home server or TrueNAS](home-server-routines.md) works well). `node server/cli.mjs up` installs the same service for a checkout. Or write your own; a systemd user unit for the gateway:

```ini
[Unit]
Description=Threebot

[Service]
WorkingDirectory=%h/threebot
ExecStart=/usr/bin/npm start
Restart=on-failure

[Install]
WantedBy=default.target
```

## Reaching it from your phone

For a plain-English comparison of remote access, T3 machine linking and Threebot node sync, with step-by-step walkthroughs, see [Remote connections](remote-connections.md).

**Settings → Remote access** sets these up in one click, and so do `threebot tailscale on` and `threebot tunnel on`:

- **Tailscale.** Threebot opens its Tailscale listener on `PORT + 1` and runs `tailscale serve --bg --https=<port>` on the first free port of 443, 8443, 8444, 8445 and 9443, leaving routes it didn't make alone. Only the Tailscale user this machine is signed in as gets in. Your tailnet needs [HTTPS certificates](https://login.tailscale.com/admin/dns) turned on. Turning it off removes only Threebot's route.
- **Shared failover URL (Tailscale Service).** With Tailscale on, the same pane can also host a [Tailscale Service](https://tailscale.com/kb/1552/tailscale-services), `svc:threebot`, at `https://threebot.<tailnet>.ts.net`. Turn it on on every machine that runs Threebot and that one address opens whichever is up. Threebot runs `tailscale serve --service=svc:threebot --https=443` to the same listener, so the same users get in, and `tailscale serve clear svc:threebot` when you turn it off; it never touches a Service route it didn't make. Tailscale's own rules apply: it needs Tailscale 1.86 or later, the machine has to be [tagged](https://tailscale.com/kb/1068/tags) (a machine signed in as a person can't host a Service), the Service has to exist in the [admin console](https://login.tailscale.com/admin/services) with `tcp:443`, and an admin (or `autoApprovers.services`) has to approve each host. A tagged machine has no Tailscale user of its own, so set `TAILNET_PORT` and `TAILNET_USERS` in `.env` there (below). Tailscale moves traffic when a host goes offline or stops hosting; it does not check that Threebot itself is answering.
- **Cloudflare quick tunnel.** `cloudflared tunnel --protocol http2 --url http://127.0.0.1:<PORT>` gives a public `https://*.trycloudflare.com` link, with no account. It only starts once the app has a password, and the link changes each time Threebot restarts. If `cloudflared` isn't installed, Threebot downloads the same pinned version T3 Code uses, checked against its SHA-256, into `~/.threebot/tools/`. For a fixed address on your own domain, use a named tunnel with Cloudflare Access instead (below).

The password set in the app is stored as an scrypt hash in `access.json`; `BOT_PASSWORD` in `.env` takes its place if set. Changing it signs every other device out.

Five wrong passwords lock that client out of signing in for 15 minutes. The client is the address that connected, or, when the connection comes from this machine (`cloudflared`, `tailscale serve`, or another proxy on the same host), the last address in its `X-Forwarded-For` header. A proxy on another machine is not trusted, so everyone behind it shares one lockout; run the proxy on the same host, or have it add `X-Forwarded-For` and connect from loopback. A browser that has signed in before keeps a `bot_device` cookie, and its attempts are counted on its own, so someone sharing its address cannot lock it out.

The default is `HOST=127.0.0.1` with no sign-in, which is only safe on your own machine. Anyone who reaches an unprotected gateway can drive your agents. Without a password it answers only to IP addresses, `localhost` and this machine's own name, so a website can't reach it by pointing its own domain at `127.0.0.1` (DNS rebinding). If you open it without a password under another name, list that name in `ALLOWED_HOSTS`. Pick one before exposing it:

- **A private network.** Serve it over Tailscale or similar, so only your devices can reach it.
- **Cloudflare Access, for example with Google sign-in.** Put a Cloudflare Tunnel in front, and set `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` and `CF_ACCESS_EMAILS`. The gateway checks the Access token on every request. [Sign in with Google through Cloudflare](cloudflare-access.md) walks through it.
- **A password.** Set `BOT_PASSWORD`, and use HTTPS in front of it.

Installing the app and receiving notifications on a phone need HTTPS. For the phone side step by step, see [Use T3 Code from your phone](phone-access.md).

## Connected apps

Connect apps in **Settings → Apps**: pick one in Browse (Notion, GitHub, Linear and more) and sign in with your own account, or **Add custom MCP…**. T3 Code keeps the server and the agents hold the sign-in ([mcp.md](mcp.md)). Bots can also use the browser and tokens from the Vault.

[Executor](https://executor.sh) is a Labs feature for people who already run it. Set the `EXECUTOR_*` values in `.env` (self-hosted or cloud), then switch on **Settings → Labs → Executor connected apps**. Bots then also reach your apps through Executor, which holds those credentials. An install that had Executor configured before it moved to Labs keeps it on.

## Optional gateway delivery for reviewed drafts

Choose **Send to…** on a chat message or open a draft proposed by a Bot. Review the recipient and text, then choose **Save and review**. Saving sends nothing. A Bot can propose a draft only in its own main conversation. You decide whether to send, edit or decline it.

### External fallback (default)

You don’t need a delivery service to use email or SMS. Choose **Prepare draft**, then **Open Mail** or **Open Messages**. Check the message in that app and send it there. Threebot uses a `mailto:` or `sms:` link and shows **Ready to open** because it can’t tell whether you sent the message.

### Optional provider environment variables

To send directly from Threebot, configure one or both channels in `~/.threebot/.env` (or `.env` in a source checkout). Restart the gateway. The settings apply to all Bots on that gateway.

| Channel | Required variables |
|---|---|
| Email via [Resend](https://resend.com) | `THREEBOT_RESEND_API_KEY` and `THREEBOT_MAIL_FROM` |
| SMS via [Twilio](https://www.twilio.com) | `THREEBOT_TWILIO_ACCOUNT_SID` (`AC` followed by 32 hexadecimal characters), `THREEBOT_TWILIO_AUTH_TOKEN` and `THREEBOT_SMS_FROM` |

The gateway keeps API credentials out of the browser and drafts. The configured sender address or phone number appears under **From** and is saved with each draft. If a channel has incomplete settings, it uses your device’s app instead. Check the sender and delivery method before choosing **Send**.

### Reviewed revisions and approval rules

Threebot saves each revision in `threebot.db`. If another device edits the draft, choose **Review latest**. If the recipient Bot moves, changes its name or switches conversations, or the configured sender changes, edit and save the draft again. Approval applies only to the version you reviewed. If two devices approve it at once, the gateway sends it once.

### Provider acceptance vs actual delivery

- **Accepted by provider** means Resend or Twilio returned a receipt. The message could still bounce, land in spam or be blocked by a carrier.
- **Send failed** means the service refused the request. Correct the problem, then edit and save the draft to review it again.
- **Delivery unconfirmed** means Threebot couldn’t confirm the outcome, for example after a timeout or interrupted send. Check the destination first. Threebot never retries automatically. For a Bot handoff, **Try again** reuses the same command ID so T3 can recognize a duplicate. An unconfirmed email or SMS cannot be retried.

### Limitations

- Drafts support plain text up to **16,000 characters**. Your mail or messaging app or provider may accept less.
- Email supports up to **20 recipients** across **To** and **Cc**, separated by commas. SMS goes to one international number (`+` followed by 7–15 digits).
- Bot handoffs go to another visible Bot’s main conversation. Rooms and side chats aren’t destinations.
- Each conversation can have **12 open drafts**. When you create a draft, Threebot keeps the 50 most recent completed entries alongside the open drafts.
- Reviewing or approving a draft requires a connection. Threebot doesn’t track delivery after a provider accepts the message.

## Back up

Back up `THREEBOT_HOME`. It holds your Bots, memory and the encrypted Vault. `vault.enc` is useless without `.vault-key`, so keep the key somewhere separate and safe.

## Updating

Installed copies update from **Settings → Updates** or with `threebot update`. A checkout updates with:

```sh
git pull
npm run setup
```

Then restart the gateway. Threebot needs T3 Code 0.1.6 or later and is tested on stable releases, so update both together.

## Keep the app off the public internet

Threebot can drive agents on your machines, so don't leave it open to the internet if you can avoid it. Tailscale gives you a private address with HTTPS, so the app works as a PWA:

```sh
# in .env
TAILNET_PORT=3781
TAILNET_USERS=you@example.com
```

```sh
tailscale serve --bg --https=8443 http://127.0.0.1:3781
```

Only `tailscale serve` should reach that port, so the gateway always binds it to `127.0.0.1`, whatever `HOST` says. It sets the signed-in user on each request, and the gateway accepts no other login there — and only for requests addressed to an IP address, `localhost` or a `*.ts.net` name with a non-local `X-Forwarded-For` peer (and on Linux, a loopback socket owned by `tailscaled`'s UID, default `0`, overridable via `TAILNET_PROXY_UID`). If a Threebot password is set (`BOT_PASSWORD` or in Settings), the Tailscale listener also requires a signed-in password session so no local process can bypass the password. Then open `https://<machine>.<tailnet>.ts.net:8443`.

If a public host also points at the gateway, `PUBLIC_LANDING_ONLY=true` reduces that port to the landing page. Bots keep their local tool server.

If you serve the app from another address, list it in `ALLOWED_ORIGINS`. The gateway refuses WebSockets and changes that come from any other site.

For **Settings → Machines → Threebot node sync & failover**, use the primary node’s own Tailscale or other private HTTPS address. If you deliberately pair across public HTTPS, set `THREEBOT_CLUSTER_PEER_ORIGINS` to the other node’s exact HTTPS origin on each node before pairing. Separate multiple origins with commas.

## User profiles

User profiles are a beta feature. Turn them on in **Settings → Labs → User profiles** on the
computer running Threebot. Until then nothing changes: there is no profile switcher, no other
gateway runs, and Threebot doesn't read or write `profiles.json`. Turning it off again stops the
other profiles and keeps their data.

Each profile has its own Bots, rooms, settings, Vault, sign-in and browser storage, its own Threebot
gateway and its own T3 Code environment. It never gets the default profile's T3 Code token, Vault
or sessions, and it only opens on this computer: remote access links always open the default
profile. To add one, open the profile menu, choose **Add profile**, and enter a name and the T3 Code
environment's URL and access token. You can also give its secrets directory for Bot login secret
cards. Or, when the `t3` command is already installed on this machine, choose **Managed local T3
Code (automatic)**: Threebot provisions an isolated T3 Code environment for the profile (under
`profiles/<id>/t3-data`), issues its token, and supervises its `t3 serve` process alongside the
profile's gateway — stopping when the profile is archived or Threebot shuts down, and restarting
with backoff if it exits. Managed environments bind only to `127.0.0.1` on reserved ports and are
cleaned up if setup fails partway. The automatic option is only offered when an existing `t3`
binary is found; Threebot never downloads or installs T3 Code from the Add profile form. Without
one, connect an existing environment manually as described below.

**Manage profiles** lets you edit the appearance, open profiles side by side, archive them, and
restore their data later. **Show on startup** displays the picker in new tabs. The manager also
shows whether each T3 Code environment and Threebot gateway is available. If a profile's token
expires, use **Renew T3 Code token**. Threebot checks the environment's identity before accepting
the token or forwarding requests.

### Profile CLI commands

Use `threebot profile` (or `node server/cli.mjs profile` from a source checkout) to manage profiles
from a terminal:

```sh
threebot profile list                          # list profiles, URLs, and archive state
threebot profile status                        # show gateway and T3 connection status
threebot profile add <id> --name <Name> ...    # register a new profile
threebot profile add <id> --name <Name> --managed   # new profile with a managed local T3 Code environment
threebot profile archive <id>                  # stop a profile and mark it archived
threebot profile restore <id>                  # unarchive a profile and start it
threebot profile remove <id>                   # permanently delete an archived profile (Threebot stopped)
threebot profile renew-token <id> --t3-token-file <path>
```

The `--managed` form needs an existing `t3` binary on this machine (nothing is installed for you).
For a source checkout, run it as `node server/cli.mjs profile add <id> --name <Name> --managed`.

On Linux and macOS, the other mutating profile commands (`add`, `archive`, `restore`, and
`renew-token`) automatically send `SIGHUP` to a running primary gateway (via `gateway.pid`) so
profile changes take effect without restarting the main gateway. On Windows, restart Threebot after
these commands. Changing a profile's T3 Code URL also needs a token from that environment. `remove` runs only
while Threebot is stopped (otherwise use **Manage profiles → Delete**, which stops the profile's
gateway first), and it deletes only the profile's own folder under `profiles/`, not a custom T3
secrets directory.

### Setting up a T3 Code environment for a profile

#### Automatic: give the profile a managed local T3 Code environment

When a `t3` binary is already installed on this machine, skip the manual steps: choose **Managed
local T3 Code (automatic)** in the Add profile form, or run
`threebot profile add <id> --name <Name> --managed`. Threebot creates `profiles/<id>/t3-data`,
starts `t3 serve --base-dir <that directory> --host 127.0.0.1` on a reserved free port, issues a
session token with `t3 auth session issue`, and supervises the process (restart with backoff;
clean shutdown with the profile's gateway, on archive, and when Threebot exits). The profile's
secrets live under `t3-data/userdata/secrets/files`. If readiness probing or token issuance fails,
the child is stopped and the partially initialized data is removed so you can try again. The
automatic option never installs T3 Code: without an existing `t3` binary it falls back to the
manual setup below. Set up model providers for the managed environment in T3 Code once it is
running.

#### Manual: connect an environment you run yourself

First run a second T3 Code environment. Give it a different data directory and port, and keep the
process running while using the additional profile:

```sh
t3 serve --base-dir "$HOME/.t3-research" --host 127.0.0.1 --port 4773 --no-browser
```

In another terminal, issue a token for the Add profile form. To register the profile from the
command line instead, use the following example. The token file can be removed after registration
because Threebot saves its own copy inside the new profile:

```sh
token_file=$(mktemp)
t3 auth session issue --base-dir "$HOME/.t3-research" --label "Threebot Research" --ttl 365d --token-only > "$token_file"
threebot profile add research --name Research --port 4780 --t3-url http://127.0.0.1:4773 \
  --t3-token-file "$token_file" --t3-secrets-dir "$HOME/.t3-research/userdata/secrets/files"
rm "$token_file"
threebot service restart
```

For a source checkout or a gateway running in a terminal, run the `profile add` command via
`node server/cli.mjs` and restart that gateway instead. Use the same `THREEBOT_HOME`, `PORT`, and
`T3_URL` for profile setup and the gateway. The profile starts once **User profiles** is on in Settings → Labs. `threebot profile list` shows each profile's address.
Once the new profile is running, switch back using the same menu. Set up model providers for its
environment in T3 Code. A profile separates app data for one computer user. For separate users
with independent filesystem permissions, use separate operating-system accounts.
