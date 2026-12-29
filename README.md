<p align="center"><img src="docs/assets/threebot.png" width="128" alt="The Threebot ball" /></p>

<h1 align="center">Threebot</h1>

<p align="center"><b>Your Bot is a T3 thread.</b><br />Open-source, self-hosted personal AI agents on T3 Code — a Grok Bot &amp; OpenClaw alternative on your own subscriptions or local models, with $0 markup.</p>

<p align="center">
  <a href="https://threebot.dev/"><b>Website</b></a> ·
  <a href="https://threebot.dev/docs/">Docs</a> ·
  <a href="https://threebot.dev/catalog/">Catalog</a> ·
  <a href="https://threebot.dev/llms.txt">llms.txt</a> ·
  <a href="https://threebot.dev/roadmap/">Roadmap</a> ·
  <a href="https://threebot.dev/stats/">Live Stats</a> ·
  <a href="https://t3.codes">T3 Code</a>
</p>

<p align="center">
  <a href="https://github.com/swk-tools/threebot/releases/latest"><img src="https://img.shields.io/github/v/release/swk-tools/threebot?style=flat-square&color=A97EFE" alt="Latest release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-00C972?style=flat-square" alt="MIT License" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D22.18-5FA04E?style=flat-square" alt="Node.js 22.18+" /></a>
  <a href="https://threebot.dev/catalog/"><img src="https://img.shields.io/badge/catalog-MCP%20%26%20Templates-3b82f6?style=flat-square" alt="Threebot Catalog" /></a>
  <a href="https://threebot.dev/stats/"><img src="https://img.shields.io/badge/open%20telemetry-live%20stats-52cdd2?style=flat-square" alt="Open telemetry: live stats" /></a>
</p>

![The ball looking over the Threebot desktop app](docs/assets/hero.webp)

**Threebot** is an open-source, self-hosted personal AI agents app built on [T3 Code](https://github.com/pingdotgg/t3code). It is a free, MIT-licensed **Grok Bot replacement** and **OpenClaw alternative** that runs on your own machine using the AI subscriptions or local models you already pay for — with **$0 markup**.

Each Bot is a long-lived T3 thread with a face, plain Markdown memory, scheduled routines, interactive HTML visualizations, an encrypted login vault, connected apps, multi-Bot Rooms, and an installable messaging app on your phone in 8 languages. Nothing new to pay for — Threebot doesn't resell AI; your Bots use the providers T3 Code already has.

| First the Bot | Then its thread, with the same face |
|---|---|
| ![Create New Bot](web/public/welcome/img/create.webp) | ![The same icon in T3 Code's sidebar](web/public/welcome/img/thread.webp) |

| The desktop app | It asks on your phone |
|---|---|
| ![Ship's chat, subagents and details](web/public/welcome/img/desktop.webp) | ![A question with small Send and Not yet buttons](web/public/welcome/img/ask.webp) |

| Connect your apps | A vault for its logins |
|---|---|
| ![Connect apps with real logos](web/public/welcome/img/connect.webp) | ![The Vault](web/public/welcome/img/vault-logos.webp) |

| Routines | Choose the model |
|---|---|
| ![Do this every weekday at 8](web/public/welcome/img/routine-chat.webp) | ![Threebot's model selector](web/public/welcome/img/model-sheet.webp) |

The screens are real runs on sample data.

## Run it (zero prerequisites)

No pre-installed Node.js or T3 Code required. On macOS and Linux, run one line. It fetches Node.js into `~/.threebot` if yours is missing or older than 22.18 (checksum-verified, no sudo), adds `threebot` to your PATH, then runs `threebot up`: that installs T3 Code headlessly if needed, issues a token, starts Threebot as a background service, and opens the first-run wizard in your browser to sign into Claude, Codex, Gemini, or any other provider:

```sh
curl -fsSL https://threebot.dev/install.sh | sh
```

Pass `sh -s -- --no-up` to install without starting (CI and scripts without a terminal do this automatically), or `--no-path` to leave your shell startup files alone.

On **Windows**, download `Threebot-Setup-<version>.exe` from [releases](https://github.com/swk-tools/threebot/releases) for a one-click install with no admin prompt (Node 24 bundled), or grab the portable `Threebot-<version>-win64.zip` and double-click `Threebot.exe`. Or use PowerShell:

```powershell
irm https://threebot.dev/install.ps1 | iex
```

- **Already run T3 Desktop or `t3 serve`?** Pass `threebot up --no-start-t3` so Threebot leaves your T3 service untouched (`--no-install-t3` also skips downloading T3 Code).
- **VPS / container without systemd?** `threebot up` automatically falls back to a detached `t3 serve --no-browser`, prints an SSH tunnel command, and gives copy-paste terminal sign-in commands for headless servers.
- **Stable & Nightly channels:** Since Dec 14, 2026, Stable releases ship at most once a day; opt-in **Nightly** builds are published every 4 hours from `main` when new commits land. Switch in **Settings → Updates** or with `threebot update --channel nightly|stable`. New releases are GitHub Immutable Releases, and every update verifies SHA-256 sums (Windows `.exe` included). An update that fails to start rolls back automatically on macOS, Linux and Windows, including the Windows desktop app (`Threebot-Setup`), which keeps the previous version until the new one answers.
- **Phone & remote access:** Open **Settings → Remote access** for one-click **Tailscale** (`https://…ts.net`), **Cloudflare Tunnel** (`trycloudflare.com` with password protection), or **Cloudflare Access** with Google sign-in ([guide](docs/cloudflare-access.md)). Start with [Use T3 Code from your phone](docs/phone-access.md), then the dedicated [iOS](docs/mobile-ios.md) and [Android](docs/mobile-android.md) guides.
- **Privacy & telemetry:** Localhost (`127.0.0.1:3780`) by default with zero cloud accounts. Optional anonymous usage stats are off by default and previewed verbatim before sending ([PRIVACY.md](PRIVACY.md)).

### From source

```sh
git clone https://github.com/swk-tools/threebot.git
cd threebot
npm run setup

cp .env.example .env
t3 auth session issue --ttl 30d --label threebot --token-only   # paste into T3_TOKEN
npm start
```

If T3 Code isn't on port 3773, set `T3_URL` in `.env`. A checkout updates with `git pull && npm run setup`.

## Guides & comparisons

- [Threebot vs OpenClaw](https://threebot.dev/vs/openclaw/): both are open-source and self-hosted; every Threebot Bot is a real T3 Code thread.
- [Use your existing Claude, Codex & Gemini subscriptions](https://threebot.dev/docs/existing-subscriptions/): no API keys, no per-token bill, $0 markup.
- [Route Bots across Claude, Codex, Gemini and local models](https://threebot.dev/docs/multi-provider-fallback/): a model per Bot, fallback chains for rate limits, cache-friendly prompts.
- [Run AI routines 24/7 on a Mac mini, home server or TrueNAS](https://threebot.dev/docs/home-server-routines/): always-on service, zero-token gate scripts, phone alerts.
- [Sign in with Google through Cloudflare Access](https://threebot.dev/docs/cloudflare-access/): your own domain, Google sign-in, free for up to 50 people.

## Find your way around

- **Create** starts a Bot, room or routine. You can also browse templates here. A new routine opens a draft for you to finish and send.
- **Work** shows how many requests need you. Open it for Bot Map and, when enabled, Projects.
- **Projects** (Settings → Labs) sits right under Work in the sidebar, or next to Apps at the bottom of the phone home screen, with the count of open to-dos.
- **Select the conversation title** for Details and Library. Open **More** there for Instructions, Computer and Memory. Sharing and opening the computer directly are in **Conversation actions**.
- **The microphone** dictates a message. Open **+** with an empty composer to start a voice chat.
- **Search** with Ctrl+K or Cmd+K to jump to an action. In Settings, search across every category, including closed groups.

## Threebot vs Grok Bot & OpenClaw

| | Threebot | Grok Bot | OpenClaw |
|---|---|---|---|
| **Hosting & privacy** | Self-hosted on Mac, Linux, or Windows; plain Bot folders, Markdown memory, AES-256-GCM Vault & SQLite in `~/.threebot` | Cloud-hosted by xAI | Self-hosted on your machine or server |
| **Install** | One command or a Windows `.exe`; Node & T3 Code set up for you, then a 1–3 step first run | Sign up for xAI's hosted service | Its own installer & onboarding |
| **Models & pricing** | Bring any T3 Code provider (Claude, Codex, Gemini/Antigravity, Cursor, Grok Build, OpenCode, Muse Code, Pi, fx, Hermes/ACP, Ollama); **$0 markup** | Tied to xAI's hosted offering and billing | Bring your own API keys, supported sign-ins, or local models |
| **Underlying runtime** | Built directly on [T3 Code](https://t3.codes) — every Bot is a real T3 thread you can inspect or take over anytime | Proprietary hosted backend | Standalone agent runtime |
| **Visualizations & usage** | Live interactive `html_render` with active-theme bridge, zoom/PNG/HTML export, Mermaid/Table PNG, Image Annotator & a 7- or 30-day Usage Dashboard | Built-in weekly usage card & hosted previews | Basic chat rendering |
| **Apps, skills & import** | One **Settings → Apps**, public [threebot.dev/catalog](https://threebot.dev/catalog/) (18 brand-logo connectors + Bot templates, community submissions), canonical `.bot/skills/` synced to Claude/Codex/Antigravity/Pi with per-Bot switches, plus OpenClaw, Hermes & agent-session importers for the Bots you pick | Vendor-curated templates & connectors | Local skill & config files |
| **Themes & localization** | T3-parity theme engine: Open VSX browser, VS Code JSONC + Shiki import, 100 KB sanitized CSS, per-Bot tint, **8 built-in languages** | Fixed vendor UI | Basic theming |
| **Security & memory** | Strict CSP HTML/widget sandboxes, streaming secret masking, owner-locked memory (`<!-- yours -->`) & external-taint review queue | Vendor-managed | Local workspace files |
| **License** | MIT open source | Closed source | MIT open source |

Full side-by-sides: [vs Grok Bot](https://threebot.dev/vs/grok-bot/) · [vs OpenClaw](https://threebot.dev/vs/openclaw/) · Running Hermes Agent? [threebot.dev/hermes](https://threebot.dev/hermes/) (standalone GUI) · [migration guide](https://threebot.dev/docs/migrate-from-hermes/).

## What's in it

**Sending a message**

- Chat and Rooms show progress for each file. You can remove a file to cancel its upload or retry a failed upload. After a reload, Threebot restores completed uploads and tells you if any files need attaching again.
- When offline, choose **Send when online** in Chat. Queued messages stay on this device. Open Threebot with a connection to deliver them. You can discard a waiting message or retry one whose delivery wasn't confirmed. A stalled chat won't hold up other conversations.
- For linked machines, the conversation determines where files are uploaded, previewed, and downloaded. See the [conversation delivery audit](ARCHITECTURE-AUDIT.md) for the design and remaining work.

**On top of T3 Code**

| In Threebot | In T3 Code |
|---|---|
| A Bot | A long-lived thread in its own project |
| Subagents | T3 subagents and delegated threads (local or remote) |
| Thread Groups | T3 Thread Groups across local and linked machines |
| Routines | Scheduled tasks (with fallback chains & zero-token gates) |
| A Bot's computer | Watch the T3 browser beside chat or full screen, pin a tab and take control |
| The model in Bot details | Your T3 providers (+ in-app `+ Add provider`) |
| [Inherited skills](docs/harnesses.md#where-a-skill-comes-from) | Per-project choices for new Claude and Codex sessions on T3 Code 0.1.14 or newer |

Everything stays a normal T3 thread, so you can open any of it in T3 Code at any time.

**What’s new in [v0.1.54](release-notes/v0.1.54.md) and [v0.1.55](release-notes/v0.1.55.md)**

The Windows installer and portable ZIP now include the offline guides. Both downloads are smaller.

Tap a Bot’s activity to see its recent steps. Use **Send to…** to review a message before passing it to another Bot, email or SMS. [Gateway delivery](docs/self-hosting.md#optional-gateway-delivery-for-reviewed-drafts) is optional. Model pickers now show which account you’re using and its remaining quota when available.

Try the [Android](docs/mobile-android.md) and [iPhone](docs/mobile-ios.md) companions in beta. Keep the installed web app for push notifications.

Earlier, [v0.1.52](release-notes/v0.1.52.md) and [v0.1.53](release-notes/v0.1.53.md) let imports bring over only the Bots you choose and show where each skill comes from, with per-Bot switches for managed copies. Every release is on the [roadmap](https://threebot.dev/roadmap/).

**On Nightly now, next in Stable**

When a Bot's model runs out of usage, is rate limited or its provider is down, its turn or routine run moves to your backup model (or the routine's fallback chain) and the chat shows the switch (#368). [External memory](docs/external-memory.md) can keep each finished turn in a memory service you run, off by default and previewed per Bot (#343). Imports let you pick each Bot's skills and memory files before anything is copied (#363).

**New in v0.1.42–v0.1.43**

- **Unified Settings → Apps.** One screen with Connected and Browse tabs replaces the separate MCP servers, MCP Store, and Executor apps views, with hosted and local apps deduplicated (#295), inside one Settings layout shared by desktop and phone (#296).
- **Canonical `.bot/skills/` sync.** Each Bot keeps its skills in one `.bot/skills/` folder that projects cleanly into Claude, Codex, Antigravity, and Pi (#265).
- **Public catalog with 18 brand logos.** [threebot.dev/catalog](https://threebot.dev/catalog/) lists every connector and Bot template with dark-mode-legible brand logos, shareable links to any card, and community submissions; **Share as Template → Submit to threebot.dev/catalog** takes a Bot there in two clicks (#293).
- **One-command install & 1–3 step first run.** The installers set up Node, PATH, and startup for you, and `threebot.dev` links the Windows `.exe` directly (#294).
- **Browser shortcuts stay yours.** Threebot's keyboard shortcuts take over only in an installed app window; in a regular browser tab, native shortcuts keep working (change it in **Settings → General → Keyboard shortcuts**) (#300).

**Highlights carried from v0.1.41**

- **First-Run Wizard & native provider sign-in.** Auto-skips T3 install when T3 already answers, connects Claude, Codex, Gemini, and other providers right in-browser via T3's `provider.install.*` and `provider.auth.*` RPCs (with copy-paste CLI fallback on older T3 versions), configures plain-language autonomy levels, creates a tinted first Bot, and launches with 3 clickable starter prompts. Plus **`+ Add provider`** right in the Model Picker.
- **Curated Catalog & Bot Templates v2.** Powered by [`swk-tools/threebot-catalog`](https://github.com/swk-tools/threebot-catalog) (with an offline bundled fallback) and browsable at [threebot.dev/catalog](https://threebot.dev/catalog/): install Official Verified HTTP OAuth MCP servers in one click, review Community stdio commands through a mandatory security modal, toggle T3's built-in **MCP Gateway**, browse 14 `threebot-template-v2` starter Bots, or **Share as Template** from any Bot. See [docs/catalog-templates.md](docs/catalog-templates.md).
- **Import from existing agents.** Bring over MCP servers (`tools.agentMcpServers`), adopt past Claude/Codex/OpenCode sessions as Bots with history intact (`agentSessions`), discover ACP registry agents, or import **OpenClaw** workspaces and **Hermes Agent** homes (`~/.hermes` plus every profile) directly.
- **T3-parity Visualizations & beyond.** Live interactive inline `html_render` pages & charts that follow your active theme without reloading `srcDoc` (with WCAG 3:1 contrast guarantees and `htmlPreviewTheme` forwarding), expanded modal with 50–200% layout-reflow zoom, Wide toggle, standalone `.html` and PNG export, active-palette Mermaid diagrams with Copy PNG / Download SVG / pinch-zoom, Copy Markdown Table as PNG, sandboxed HTML/SVG/Markdown code previews, and a pre-send Image Annotator.
- **Grok-Bot–style Usage Dashboard.** Combines T3 provider limits (`providerUsageLimits`) with Threebot's local Bot ledger in one card: switch between **By source** (`You` / `Routines`), **By Bot** (colored with each Bot's real accent), and **By lab** with a segmented progress bar, 7-day stacked area chart, and one-click limit reset credits.
- **Deep Customizability & Theme Engine.** Browse and install themes from Open VSX, import any VS Code `.json`/`.jsonc` theme with Shiki syntax highlighting, write up to 100 KB of strictly sanitized Custom CSS, tune typography/density, enable per-Bot accent tinting, or **Match T3 Code** automatically. See [docs/themes.md](docs/themes.md).
- **Flicker-free streaming, interactive tool rows & Trust Primitives.** Linear-time streaming Markdown stabilizer (zero flicker on unfinished fences, math, or tables), optional grouped tool-call rows with Shiki diffs (off by default; turn them on in Settings), 1-line collapsed **Request Receipts** with a non-spoofable `"Threebot request"` seal and `Always`/`Never` rule actions, a header **Context Meter** with Start fresh, Native **Read Aloud** TTS with word/paragraph highlighting (plus browser fallback), custom STT endpoints, and an XHR multi-file upload queue.
- **Routines power-ups & full T3 feature pack.** Natural-language schedules, quiet `(pass)` runs, consecutive failure streaks & recovery, **Fallback Model Chains** (up to 6 models across 3 provider families), **Zero-Token Gate Scripts**, plus feature-detected Guest Share Links, Durable Workflows, Speech Tuning, Thread Tags, Thread Snooze, Scroll History Prefetch, and Host Resources. See [docs/routines.md](docs/routines.md), or copy the worked example: [a daily GitHub repo digest](docs/github-daily-digest.md).
- **Hardened security & Memory Taint Guard.** Prefix-only strict CSP sandboxes (`sandbox="allow-scripts"`, no outbound network or popups) for Bot HTML & MCP App widgets, streaming ring-buffer secret masking with 10-second owner reveal, HMAC-signed gateway-owned Bot policies, owner-locked memory sections (`<!-- yours -->`) with an external-taint `"Keep it?"` approval queue, exponential login backoff, and a phone OAuth PKCE proxy. See [SECURITY.md](SECURITY.md).
- **Always-current local docs & `threebot_docs` MCP tool.** Every install bundles its matching Markdown guides offline at `/api/docs` and exposes a read-only `threebot_docs` MCP tool so Bots always answer setup, mobile, MCP, routine, and troubleshooting questions accurately for your exact version.
- **8 built-in languages.** Zero-dependency ICU localization with lazy-loaded chunks across **English, Español, Português (Brasil), Français, Deutsch, 日本語, 简体中文, and 한국어**.
- **Messaging PWA, Needs You, Rooms, Multi-machine, Projects & Avatars.** Installable phone/desktop PWA with Share Target and Web Push deep links, unified Needs You inbox, `Cmd+K` command palette, Roundtable & Panel multi-Bot Rooms, linked T3 machines with failover, AES-256-GCM encrypted Vault, live Projects board (Labs), T3 sidebar auto-settle (Labs), weather ball / Open Bot Avatar / Bot-drawn / animated [Petdex](https://petdex.dev) avatars.

## How it works

The browser PWA talks only to a small modular Node gateway (`server/gateway.mts` + `server/routes/*`), and the gateway talks to T3 Code. Each Bot is a plain folder with its config, Markdown memory, standing instructions, skills, and library, paired with a T3 project and thread. Projects, Rooms, Routine History, and the Audit Log use Node's built-in SQLite (`node:sqlite`, WAL mode, zero native dependencies), streaming state updates over Server-Sent Events and proxying T3 Code threads over WebSockets. See [docs/architecture.md](docs/architecture.md) and [docs/troubleshooting.md](docs/troubleshooting.md).

```sh
npm run check   # web tests, build, server tests, fixture, telemetry, release and asset checks
npm run check:t3  # from a source checkout, exercise the installed T3 CLI in a temporary profile
```

## Status

Active MIT open-source project. Threebot can install T3 Code automatically or use an existing T3 Code 0.1.6+ installation. Threebot checks which newer RPCs your runtime supports. See [ROADMAP.md](ROADMAP.md) for what's next and [CONTRIBUTING.md](CONTRIBUTING.md) to get involved — issues and pull requests are welcome.

## Credits

Threebot stands on [T3 Code](https://t3.codes) ([GitHub](https://github.com/pingdotgg/t3code)), made by T3 Tools Inc. and [its contributors](https://github.com/pingdotgg/t3code/graphs/contributors). The threads, subagents, scheduled tasks, browser, secure requests, MCP Gateway, and visualizations protocol are all theirs. Thank you.

Connected apps use T3 Code's MCP servers, [`swk-tools/threebot-catalog`](https://github.com/swk-tools/threebot-catalog), and optionally [Executor](https://executor.sh). Cross-client bot chat, account-picker, and companion UX also draws design inspiration from [`tarunravi/t4code`](https://github.com/tarunravi/t4code). The type is [Rubik](https://fonts.google.com/specimen/Rubik). The launch film [At Home](https://threebot.dev/#film) by Jaime Nistal features [“Out of My Mind” by Ye](https://www.youtube.com/watch?v=mimgWuGJKqE). The full list, including every open source library, is in [NOTICE](NOTICE).

Threebot is an independent project, not affiliated with or endorsed by T3 Tools Inc. or any project cited as inspiration. MIT licensed; see [LICENSE](LICENSE).
