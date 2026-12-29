# Troubleshooting

Step-by-step diagnostics and fixes for Node.js 22/24, T3 Code setup, headless Linux/VPS servers, Windows and macOS services, remote access, push notifications, MCP OAuth sign-in, and updates/rollbacks.

## Quick Diagnostics Checklist

Start by checking the gateway, service status, and logs:

```sh
threebot status
threebot status --json
curl -fsS http://127.0.0.1:3780/api/health
```

- **Gateway logs:** `~/.threebot/logs/gateway.log` (on Windows: `%USERPROFILE%\.threebot\logs\gateway.log`).
- **T3 Code health:** `curl -fsS http://127.0.0.1:3773/.well-known/t3/environment`
- **Antigravity MCP bridge:** `threebot bridge status`
- **Local docs check:** `curl -fsS http://127.0.0.1:3780/api/docs` (offline documentation matching your exact running version).

---

## 1. Node.js 22 / 24 Issues (including `zstd` & `fetch`)

### Unsupported Node version

Threebot requires **Node.js 22.18 or newer** (for native `.mts` type-stripping and built-in `node:sqlite`).

- Check `node --version`. If you are on Node 20 or Node 22.0–22.17, upgrade to Node 22.18+ LTS or Node 24 LTS.
- On Windows, the one-click `Threebot-Setup-<version>.exe` installer and portable ZIP bundle their own compatible `node.exe` automatically.

### Node 22 / 24 `zstd` & `fetch` errors

- **Symptom:** Requests to external APIs, update checks, icon fetches, or reverse proxies fail with `Z_DATA_ERROR`, `incorrect header check`, `Decompression failed`, or truncated `fetch` responses under Node 22/24.
- **Why:** Newer Node 22/24 builds (undici) advertise `zstd` in `Accept-Encoding` or interact strictly with middleboxes/CDNs that emit malformed `Content-Encoding: zstd` frames or strip framing headers.
- **Fix:**
  1. Update to the latest Node 22 LTS or Node 24 patch release.
  2. If a corporate/local HTTP proxy rewrites compressed responses, test directly against `http://127.0.0.1:3780/api/health` and verify `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY=127.0.0.1,localhost`, and `NODE_EXTRA_CA_CERTS`.
  3. Behind nginx/Caddy/Traefik, ensure proxy buffering is disabled for SSE/WebSocket routes (`/api/events`, `/api/projects/events`, `/t3/ws`) and avoid double-compressing responses that Threebot already serves with brotli/gzip.

### `node:sqlite` locking or storage errors

- Threebot stores Projects, Rooms, Routine History, and the Audit Log in `~/.threebot/bots/.botapp/threebot.db` using `node:sqlite` in WAL mode.
- Keep `THREEBOT_HOME` on a local filesystem (SSD/NVMe/ext4/APFS/NTFS). Network mounts (NFS/SMB) can cause `SQLITE_BUSY` or WAL corruption because they do not reliably support SQLite shared-memory locks.

### Service broke after Homebrew / nvm / fnm Node upgrade

- `threebot service install` records the stable symlink path (e.g., `/opt/homebrew/bin/node`) rather than a versioned Cellar directory. If you switched Node managers or uninstalled the old binary, re-run `threebot service install` and `threebot service restart`.

---

## 2. T3 Code Connection, Token & Auto-Install

### T3 Code not installed (auto-install & guided onboarding)

- Threebot requires **T3 Code 0.1.6+** on the same machine (unless running in `THREEBOT_REMOTE_ONLY=1` mode paired to remote T3 hosts).
- During guided setup (`threebot up` or the in-app Setup Guide), Threebot can automatically install T3 Code via its official standalone installer (`https://t3.codes/install.sh` on macOS/Linux, `https://t3.codes/install.ps1` on Windows — unpacked to `~/.t3/runtime/versions/<version>` with no extra npm step), start `t3 serve`, and mint a session token.
- Manual install fallback:

```sh
curl -fsSL https://t3.codes/install.sh | sh
t3 up
threebot up
```

### Missing or expired `T3_TOKEN`

- **Symptom:** Gateway exits with `No T3 token: set T3_TOKEN or T3_TOKEN_FILE`, or the UI shows T3 disconnected / `401 Unauthorized`.
- **Fix:** Mint a fresh session token and restart Threebot:

```sh
t3 auth session issue --ttl 365d --label threebot --token-only > ~/.threebot/t3-token
chmod 600 ~/.threebot/t3-token
threebot service restart
```

- Check `~/.threebot/.env` to ensure `T3_TOKEN_FILE` points to `~/.threebot/t3-token` (or update `T3_TOKEN` if set explicitly — `T3_TOKEN` takes precedence over `T3_TOKEN_FILE`).

### T3 Code unreachable (`ECONNREFUSED 127.0.0.1:3773`)

- Confirm T3 Code is running (`t3 status` or `curl http://127.0.0.1:3773/.well-known/t3/environment`).
- If T3 listens on a custom port, set `T3_URL=http://127.0.0.1:<port>` in `~/.threebot/.env` and restart.
- If no models appear in Bot creation, sign into at least one provider (Claude, Codex, Antigravity, Grok Build, OpenCode, Pi, or Ollama) in T3 Code and reload.
- **Provider sign-in on T3 Code 0.1.15+ vs older versions:** **Add provider** (in first-run setup and the model picker) uses T3 Code's instance-based `provider.auth.*` flow when available—including credentials forms, interactive terminal replies, device codes, browser OAuth consent/callback, and switching advertised methods—even if `provider.install.list` is absent. If a specific provider does not advertise in-app sign-in (or on older T3 Code without `provider.auth.*`), Threebot displays the manual CLI command to run on the host machine. On linked remote machines, sign in on that machine directly.

---

## 3. Headless Linux & VPS Without systemd

### User service stops after closing SSH

On systemd Linux servers, user units stop on logout unless lingering is enabled:

```sh
sudo loginctl enable-linger "$USER"
threebot service restart
```

### Running without systemd (Docker, WSL, minimal VPS, Alpine)

If `systemctl --user` fails with `Failed to connect to bus` or `System has not been booted with systemd`:

1. Configure `.env` and issue the T3 token without installing a systemd unit:
   ```sh
   threebot up --no-service
   ```
2. Run the gateway in the foreground under your own supervisor (`tmux`, `screen`, `supervisord`, `s6`, `pm2`, or a container entrypoint):
   ```sh
   threebot serve
   ```
3. Make sure `t3 serve --no-browser` is also supervised alongside it.

### `systemctl --user` fails after `su` or `sudo`

`su - user` often omits `XDG_RUNTIME_DIR`. Log in directly via SSH as the service user, or export:

```sh
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
systemctl --user status threebot.service
```

### Out-of-memory protection on small VPS

Run `t3 service protect` (T3 Code 0.1.6+) so a heavy Bot build or test suite triggers OOM on the child process instead of killing `t3 serve`.

---

## 4. Windows (`.exe`, Portable Bundle & PowerShell 5.1)

### PowerShell 5.1 syntax differences

Windows PowerShell 5.1 does not support `&&` or `||` command chaining. Use `;` instead:

```powershell
irm https://threebot.dev/install.ps1 | iex; threebot up
```

If script execution is restricted in the current shell:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
irm https://threebot.dev/install.ps1 | iex
```

### `.exe` installer and portable ZIP layout

- Both `Threebot-Setup-<version>.exe` and `Threebot-<version>-win64.zip` install into `%LOCALAPPDATA%\Programs\Threebot` with a bundled `node.exe` and no admin/UAC prompt.
- Auto-start uses a Startup folder shortcut (`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Threebot Gateway.lnk`) launching `%THREEBOT_HOME%\threebot-serve.cmd`, not Task Scheduler.

### Gateway won't start or port 3780 is already in use

1. Check `%THREEBOT_HOME%\logs\gateway.log` and `%THREEBOT_HOME%\gateway.pid`.
2. Verify what holds port 3780:
   ```powershell
   Get-NetTCPConnection -LocalPort 3780 -ErrorAction SilentlyContinue | Select-Object OwningProcess, State
   ```
3. If an older pre-v0.1.30 install left a `ThreebotGateway` Scheduled Task behind, run `threebot up` (which removes it) or delete the task in Task Scheduler.
4. Check `ComSpec`: Threebot spawns `.cmd`/`.bat` shims (`t3.cmd`, `npm.cmd`) through `cmd.exe /d /s /c` to avoid Node `EINVAL` errors. Ensure `$env:ComSpec` points to `C:\Windows\System32\cmd.exe`.

---

## 5. macOS (`launchd`)

- Service plist: `~/Library/LaunchAgents/tools.threebot.gateway.plist` (label `tools.threebot.gateway`).
- Inspect state and logs:
  ```sh
  threebot service status
  launchctl print "gui/$(id -u)/tools.threebot.gateway"
  tail -n 100 ~/.threebot/logs/gateway.log
  ```
- Reinstall or restart:
  ```sh
  threebot service install
  threebot service restart
  ```
- **App sleeps when lid closes:** macOS suspends background services during sleep. For 24/7 routines and phone access, pair a linked always-on machine in **Settings → Machines** or keep your Mac awake when plugged in. [Run scheduled AI routines 24/7](home-server-routines.md) covers a Mac mini, a Linux home server and TrueNAS.

---

## 6. Tailscale & Cloudflare Remote Access

For gateway HTTP 502 errors between machines, node join codes and private vs. relay addresses, see [Remote connections → Troubleshooting](remote-connections.md#troubleshooting).

### Tailscale Serve issues

- **"HTTPS is not enabled on your tailnet":** Turn on **MagicDNS** and **HTTPS Certificates** in [Tailscale Admin → DNS](https://login.tailscale.com/admin/dns), then retry **Settings → Remote access → Tailscale**.
- **Custom `tailscaled` socket:** On NixOS, TrueNAS, Synology, or userspace Tailscale, set `TAILSCALE_SOCKET=/path/to/tailscaled.sock` in `~/.threebot/.env` and restart.
- **Shared failover URL (`svc:threebot`):** Needs Tailscale 1.86+, a tagged machine, the `svc:threebot` service created with `tcp:443` in Tailscale Admin → Services, and explicit `TAILNET_PORT` + `TAILNET_USERS` in `.env` (tagged nodes have no personal Tailscale login).

### Cloudflare Quick Tunnel & Cloudflare Access issues

- **Quick tunnel won't start:** Set a Threebot password first (`threebot password` or **Settings → Remote access**). If `cloudflared` cannot connect, ensure outbound TCP/7844 (HTTP/2) is allowed.
- **Cloudflare Access rejects valid logins (`403` / sign-in loop):**
  - `CF_ACCESS_TEAM_DOMAIN` must be `<team>.cloudflareaccess.com` (no `https://`, no trailing slash).
  - `CF_ACCESS_AUD` must match the Application Audience (AUD) Tag from Zero Trust → Access → Applications.
  - `CF_ACCESS_EMAILS` must include your exact email address (comma-separated, case-insensitive).
- **WebSocket or POST rejected behind a custom proxy:** Add your public origin (`https://bot.example.com`) to `ALLOWED_ORIGINS` in `~/.threebot/.env`.
- **Locked out after wrong passwords:** Five wrong password attempts lock that IP/client for 15 minutes. Wait 15 minutes or sign in from a device that already holds a valid `bot_device` cookie.

---

## 7. Push Notification Debugging

1. Confirm you opened Threebot over **HTTPS** (and on **iOS 16.4+**, launched from the **Home Screen icon**, not a Safari tab).
2. Open **Settings → Notifications**:
   - Check **Permission** (`granted`), **Subscription** (`active`), and **Subscribed devices** count.
   - Click **Send test notification** and read the exact error returned if it fails.
3. **Push contact:** Apple rejects pushes signed with a localhost contact. With nothing set, an install that has only been opened at a local address such as `http://localhost` signs them as `https://threebot.dev`. To name your own contact, set `APP_URL=https://<your-host>` or `VAPID_SUBJECT=mailto:you@example.com` in `~/.threebot/.env` and restart.
4. **Reset a broken subscription:** Toggle **Push notifications** **Off**, wait a second (the gateway deletes the stale endpoint), then toggle **On** again.
5. **No alert for a specific Bot or routine:**
   - Check **Bot Details → Notifications** is enabled.
   - Own-thread routines default to silent; enable **Finished**, **Failed**, or **Waiting** per routine in **Bot Details → Routines**.
   - Runs that end with `(pass)` stay quiet by design.
   - If the same Bot or Room is open and focused on that device, presence suppression intentionally holds back duplicate pushes.

---

## 8. MCP OAuth Sign-In & Harness Tools

- **Phone browser says `127.0.0.1` refused connection after OAuth approval:** Expected behavior for Claude/Codex PKCE sign-in. Copy the entire `http://127.0.0.1:...` URL from the address bar and paste it into Threebot's MCP sign-in dialog.
- **"Needs sign-in" during Verify & Save:** HTTP `401`/`403` means the server is reachable and requires OAuth. Click **Save anyway**, then complete sign-in from the server row or chat card.
- **Antigravity cannot sign in MCP servers from T3:** Antigravity does not support T3's `provider.mcpSignIn` RPC. Authenticate via Claude/Codex, **T3 Labs MCP Gateway**, or **Executor**.
- **Bot cannot find `vault_*`, `memory_search`, or `threebot_docs`:**
  - **Pi:** Trust the Bot folder (or `~/.threebot/bots`) in Pi and start a new thread.
  - **Antigravity:** Run `threebot bridge status` and `threebot bridge install`, then start a new thread.
  - **Legacy/remote check:** Ensure the gateway is listening on `127.0.0.1:<PORT>` and no forwarding headers (`X-Forwarded-For`, `CF-Ray`) reach `/mcp/bot`. See [Harnesses](harnesses.md).

---

## 9. Update Rollback & Nightly / Stable Channel Switching

### Automatic & manual rollback

Every release install lives under `~/.threebot/runtime/versions/<version>`, with `runtime/current` pointing at the active build and `runtime/previous` pointing at the prior version.

- During `threebot update` (or **Settings → Updates**), Threebot verifies `SHA256SUMS`, switches `current`, restarts the service, and waits for `/api/health`. If the new build fails to start, it rolls back automatically.
- To roll back manually at any time:
  ```sh
  threebot rollback
  ```

### Switching between Stable and Nightly / Preview channels

- **In the app:** Open **Settings → Updates** and switch the **Release channel** between **Stable** (recommended) and **Nightly** (preview builds with upcoming features).
- **From the CLI:**
  ```sh
  threebot update --preview        # move to the newest Nightly / preview build
  threebot update                  # return to the newest Stable release
  threebot update 0.2.0            # pin a specific release version
  threebot update --check          # check without installing
  ```
- **GitHub API rate limit (HTTP 403/429):** Threebot sends conditional `ETag` requests to stay within GitHub's anonymous rate limit. If a shared IP exhausts the quota, wait until the reported reset time or install from a release mirror via `THREEBOT_RELEASE_BASE_URL`.

---

## 10. Reviewed Drafts & Optional Gateway Email/SMS Delivery

- **Why do I see Open Mail or Open Messages?** Threebot uses your device’s app when the gateway has no complete configuration for that channel. To send directly, check the [gateway delivery settings](self-hosting.md#optional-gateway-delivery-for-reviewed-drafts) and restart the gateway.
- **The draft or its destination changed.** Choose **Review latest** if another device saved changes. If a Bot moved, its name changed or the gateway now uses a different sender, choose **Edit**, check both ends and select **Save and review**.
- **Send failed.** Check the sender, recipient and provider configuration. Once the problem is fixed, edit and save the draft again.
- **Delivery unconfirmed.** Check the recipient’s conversation or the Resend or Twilio dashboard before making another copy. **Try again** is available only for Bot handoffs. It reuses the original command ID so T3 can recognize a duplicate.

---

## 11. Reporting Threebot Bugs & Hearing When They're Fixed

- **Where is the setting?** **Settings → General → GitHub issue feedback**: *Ask in chat* (the default) shows a review card when a Bot runs into a Threebot bug or you share feedback, *Send in background* files it with your signed-in `gh` account, and *Off* hides the cards and removes the tool from Bots.
- **No GitHub CLI?** Choose **Open on GitHub** on the card to file it in your browser. Afterwards, paste the issue number or link (`359`, `#359` or `https://github.com/swk-tools/threebot/issues/359`) into **Filed it? Link the issue** so Threebot can tell you when it's fixed. Only issues in `swk-tools/threebot` are accepted.
- **Already reported?** Before a card appears, Threebot looks for similar open issues (for at most about 3 seconds; offline or rate-limited lookups are skipped). Matches show on the card. **Follow #N** links your report to the existing issue instead of filing a duplicate, and background sending holds a likely duplicate for you to review.
- **What's added to the issue?** One footer line: Threebot version, update channel, operating system and CPU type, and, when filed from the app, whether it's an installed app or a browser tab on a phone or a computer. Never paths, hostnames, emails or chat content. Text that looks like a token or private key is refused.
- **When is a report "shipped"?** Each release carries an offline list of the issues it fixes, built from the release's git history (commits that say `Fixes #N`, `Closes #N` or `Resolves #N`, and merged `fix/N-…` branches). When the version you run contains the fix, the Bot's chat shows **Shipped in Threebot vX.Y.Z** under your report, and What's New lists it under **From your reports**. A fix that's only in a newer version is never announced, and Nightly builds count every fix merged before them. Nothing is sent to GitHub or a model to work this out.
- **Answering it:** **Looks fixed** closes the loop. **Still seeing it** opens a comment box on the original issue and copies a short "Retested on Threebot vX.Y.Z" note to paste there, so the follow-up stays on one issue. **Ask <Bot> to check** only puts a draft in the message box; nothing is sent until you press Send. If you said it's still broken, you're asked again only when a new fix for that issue lands (not when the same fix moves from Nightly to Stable). After a downgrade or a switch to an older channel, the card hides until you're back on a version with the fix.
- **Before updating:** when the release notes of an available update mention one of your open reports, **Settings → Updates** says **Includes your report #N** next to the update button.
