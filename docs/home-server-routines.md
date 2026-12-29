# Run scheduled AI routines 24/7 on a Mac mini, home server, or TrueNAS

Keep self-hosted AI Bots and their scheduled routines running around the clock on a Mac mini, a Linux home server or a TrueNAS box, with push alerts on your phone.

Routines are T3 Code scheduled tasks, so they run only while T3 Code and the Threebot gateway are running on an awake machine. A laptop that sleeps misses its 3 a.m. run; a small always-on computer at home doesn't.

## Short answer

1. [Install Threebot](https://threebot.dev/#install) on the always-on machine. `threebot up` installs a background service (launchd on macOS, systemd on Linux) and sets up T3 Code.
2. Stop the machine from sleeping, and make sure the service comes back after a reboot or power cut (per-platform steps below).
3. Ask a Bot for a routine that runs **in its own conversation** (`freshSession`), add a **Zero-Token Gate Script** so quiet runs spend nothing, and give it a **Fallback Model Chain**.
4. Turn on remote access, install the phone app and switch on the routine's alerts, so it pings your phone only when there's news.

## Pick the always-on machine

| Machine | Good for | Service Threebot installs |
|---|---|---|
| Mac mini (or any Mac that stays plugged in) | Quiet, low power, macOS-only tools | launchd agent `tools.threebot.gateway` |
| Linux mini PC or home server | Cheapest 24/7 box, headless | systemd user unit `threebot.service` (with linger) |
| TrueNAS SCALE | You already run a NAS | A Linux VM or container on the NAS, set up like the Linux box |
| Linux VPS | No hardware at home | systemd, or `--no-service` under your own supervisor |

Plan on 2 GiB of RAM or more for the gateway and T3 Code, plus whatever your Bots' own tools need. `threebot doctor` checks memory, disk, Node, the service, linger, T3 Code and remote access, and prints a fix for anything wrong.

## Mac mini

1. Install with `curl -fsSL https://threebot.dev/install.sh | sh`. It runs `threebot up`, which installs the launchd agent `tools.threebot.gateway` and starts T3 Code.
2. Keep it awake: in **System Settings → Energy**, turn on **Prevent automatic sleeping when the display is off** and **Start up automatically after a power failure** (on a Mac laptop, keep it plugged in). From a terminal, `sudo pmset -a sleep 0` does the same for sleep.
3. Make sure it comes back after a reboot. The service is a launchd agent for your user, so it starts when that user logs in. On a headless Mac mini, turn on automatic login for that user (**System Settings → Users & Groups**; macOS doesn't offer it while FileVault is on), or log in once after each restart, for example over Screen Sharing.
4. Check it: `threebot service status`, and `tail -n 100 ~/.threebot/logs/gateway.log` for the logs.

## Linux home server or mini PC

1. Install with `curl -fsSL https://threebot.dev/install.sh | sh` (Node.js 22.18 or newer; the [Self-hosting guide](self-hosting.md#linux-vps-quick-start-ubuntu-debian-docker-caddy) has the NodeSource commands).
2. `threebot up` installs the systemd user unit `threebot.service` and turns on **linger**, so Threebot and T3 Code keep running after you log out and start again at boot. If the system refuses, it prints `sudo loginctl enable-linger <user>` for you to run. `threebot doctor` shows `Linger: yes/no`.
3. Logged in as root? `threebot up` installs a system unit instead (`/etc/systemd/system/threebot.service`). A dedicated non-root user is still the safer choice.
4. The unit restarts on its own after a crash or a boot-time race, and `t3 service protect` (T3 Code 0.1.6 or newer) keeps a runaway Bot build from taking T3 Code down. On 2–4 GiB of RAM, add swap; `threebot doctor` prints the commands.
5. No systemd (a minimal container or WSL)? Run `threebot up --no-service`, then keep `threebot serve` and `t3 serve --no-browser` running under your own supervisor, such as `tmux`, `supervisord` or Docker.

## TrueNAS SCALE

TrueNAS manages its own operating system, so don't install Threebot on the NAS host itself. Give it a small Linux guest instead:

1. Create a **Linux VM** (or, on TrueNAS versions that offer them, a Linux container instance) with Debian or Ubuntu, 2 GiB of RAM or more, and storage on your pool. Menus differ between TrueNAS versions.
2. Inside the guest, follow the Linux steps above. `threebot up` installs the systemd service and turns on linger, so it starts with the guest.
3. Set the VM to start automatically when TrueNAS boots.
4. Prefer containers? The repository's [`deploy/docker/`](https://github.com/swk-tools/threebot/tree/main/deploy/docker) runs Threebot and T3 Code in one container with all state in one volume, a healthcheck and the port on loopback only. It needs `THREEBOT_PASSWORD` set and is built from the repository, so run it on a Docker host you control.
5. Using Tailscale through TrueNAS's own Tailscale app? Set `TAILSCALE_SOCKET=/path/to/tailscaled.sock` in `~/.threebot/.env` and restart, as in [Troubleshooting](troubleshooting.md).

## Schedule the routines

Ask any Bot in plain language, for example:

```text
Every weekday at 7:30, check my inbox and calendar and send me a short plan for the day.
Run it in its own conversation. If there's nothing new, end with (pass).
```

- **Run it in its own conversation (`freshSession`).** The routine gets its own T3 thread, so overnight runs never clutter your main chat; the main chat shows one report line (**Completed**, **Passed quietly**, **Failed**, **Needs attention**) with an **Open** button.
- **Set your timezone.** Schedules use **Settings → Timezone**, which defaults to the server's own timezone. On a server or NAS set to UTC, pick yours there so 7:30 means 7:30 where you are.
- **Quiet days stay quiet.** A run that ends with `(pass)` is recorded as **Passed quietly**, with no push and no in-app alert.
- **Keep its place between runs.** Fresh sessions don't remember the last run, so a routine saves a short progress note with `routine_progress_save` and reads it back with `routine_progress_read`.
- **Edit in place** under **Bot Details → Routines**: title, prompt, schedule, model, fallback chain and gate script, plus **Run now** to test.

A complete, copyable example: [Schedule a daily GitHub repo digest](github-daily-digest.md).

## Spend zero tokens when nothing changed

A **Zero-Token Gate Script** is a shell command T3 Code runs before each timed run, in the routine's worktree (or the project folder), with a 60-second limit. Exit `0` to wake the Bot; exit with anything else to skip the run without starting a model.

```sh
# Wake the Bot only when this checkout has uncommitted changes.
test -n "$(git status --porcelain)"
```

A gate that remembers a cursor keeps it in a file in the Bot's folder, such as `.bot/gate-release-etag`; [Routines → Zero-Token Gate Scripts](routines.md#zero-token-gate-scripts) has a full example. Timeouts and launch errors skip the run too (it fails closed), and **Run now** and webhook routines bypass the gate. Gate scripts need a T3 Code version with gate support.

## Keep runs alive when a plan runs out

Unattended runs shouldn't fail because one provider hits a limit at night. In **Bot Details → Routines → Advanced**, give the routine a **Fallback Model Chain** of up to 6 models across up to 3 provider families, for example Claude → Codex → a local Ollama model. On a capacity failure the run moves to the next model; **Last failover** shows what happened. Using the plans you already pay for: [Use your existing Claude, Codex & Gemini subscriptions](existing-subscriptions.md).

## Get routine alerts on your phone

1. **Turn on remote access.** In **Settings → Remote access**, Tailscale gives the home machine a private, fixed `https://<machine>.<tailnet>.ts.net` address; a Cloudflare link or your own domain with Cloudflare Access work too. Never open the port to the internet without one of them.
2. **Install the phone app.** Choose **Get Threebot for mobile** in the account menu, scan the QR code, add Threebot to your Home Screen, then turn on **Settings → Notifications → Push notifications** and select **Send test**. Full walkthrough: [Use T3 Code from your phone](phone-access.md).
3. **Turn on the routine's alerts.** Routines in their own conversation start with their **Finished**, **Failed** and **Waiting** alerts off, so new routines never flood you. Switch on the ones you want per routine in **Bot Details → Routines**. A run that passes quietly never notifies.

Push notifications open the exact routine run, and approvals or questions from a run show up as cards you can answer from the phone.

## Check that it's healthy

- `threebot status` shows the version, service and remote access; `threebot doctor` finds and explains problems.
- **Bot Details → Routines** keeps up to 200 recent runs per routine, each linked to its thread. After three failures in a row, a recovery card offers **Try another model**, **View history**, **Open conversation** and **Run now**.
- Logs are in `~/.threebot/logs/` (`gateway.log`, `update.log`, `t3-serve.log`).
- Updates: **Settings → Updates** or `threebot update`. macOS and Linux installs roll back automatically if a new version doesn't start.

## FAQ

### Can Threebot run AI routines 24/7 on a Mac mini?

Yes. Install it on the Mac mini, turn off sleep in System Settings → Energy, and enable automatic login so the launchd service starts after a reboot. Routines then run on schedule even when your laptop is closed.

### Can I keep routines running 24/7 on a Windows PC?

Yes, while the PC stays on and signed in. Threebot starts from a shortcut in your Startup folder when you sign in to Windows, so set sleep to **Never** in Power settings and sign in again after a restart. For a box that runs unattended, a Mac mini or a Linux server is simpler.

### Can I run Threebot on TrueNAS?

Yes, inside a Linux VM or container on the NAS rather than on the TrueNAS host itself. Install it in the guest like any Linux server, and set the guest to start when TrueNAS boots.

### Do scheduled routines cost tokens when nothing has changed?

Not with a Zero-Token Gate Script. The script runs before each timed run, and when it exits non-zero the run is skipped without starting a model, so it spends zero tokens.

### Why should a routine run in its own conversation?

A routine with `freshSession` gets its own T3 thread, so each run starts from the Bot's instructions and a short progress note instead of a long chat history. Runs stay small and quick, overnight work never clutters your main chat, and quiet `(pass)` runs never notify you.

### How do I get notified on my phone when a routine finds something?

Turn on remote access, install the Threebot phone app with push notifications, and switch on the routine's Finished, Failed or Waiting alerts. Runs that end with (pass) stay silent.

### Does the always-on machine need a GPU?

No. With Claude, Codex, Gemini or other hosted providers, the models run at the provider and the home machine only runs T3 Code and the Threebot gateway. You need a GPU or a fast CPU only for local models.
