# MCP Store, Bot Templates & T3 Labs MCP Gateway

Extend your Bots safely with curated MCP servers from `swk-tools/threebot-catalog`, sign in once through T3 Labs MCP Gateway, package and share Bots as `threebot-template-v2` templates, and import existing MCP configs, T3 sessions, OpenClaw workspaces, or Hermes Agent homes.

## 1. Curated MCP Store (`swk-tools/threebot-catalog`)

Browse every connector and template on the web at **[threebot.dev/catalog](https://threebot.dev/catalog/)**: copy an MCP config, download a template's JSON, or use **[Submit to Catalog](https://threebot.dev/catalog/#submit)** to open a pull request or issue on `swk-tools/threebot-catalog`.

In the app, open **Settings → Apps → Browse** to connect apps from the open-source **`swk-tools/threebot-catalog`** registry: one card per app with its icon and a one-line description; local commands are tagged **Runs locally** ([mcp.md](mcp.md#settings--apps) has how cards merge and connect). A few hosted apps, such as Asana, Box, Canva and the official Slack server, want your own OAuth app before Threebot can sign in; [mcp.md](mcp.md#apps-that-need-your-own-oauth-app) covers that dialog.

### Two Trust Tiers

| Tier | Transport | How It Works | Security Posture |
|---|---|---|---|
| **Official Verified** | Streamable HTTP + OAuth | Hosted directly on the vendor's official domain (e.g., Linear, GitHub, Notion, Google Workspace). Authenticates via OAuth. | No local binary execution; no static API keys copied into dotfiles. |
| **Reviewed Community** | Local `stdio` command | Community-maintained local command server reviewed by catalog maintainers with pinned package invocations and typed env schemas. | Sensitive env vars are marked `sensitive: true` and stored write-only in T3's secret store; verified with a staged handshake (`initialize` + `tools/list`) before saving. |

Before activating any new enabled server, Threebot runs a **staged check** (`POST /api/mcp/verify`) against a temporary copy without touching existing saved servers. If an HTTP server answers `401`/`403` (**Needs sign-in**), click **Save anyway** and then complete OAuth sign-in.

## 2. T3 Labs MCP Gateway

When your T3 Code instance exposes **T3 Labs MCP Gateway** (`mcpGateway.*`), Threebot surfaces it directly in **Settings → Apps**:

- **Managed connector catalog:** Lists gateway-managed servers with live icons (`GET /api/mcp/gateway`, `GET /api/mcp/icons`).
- **One-click OAuth lifecycle:** Sign in or sign out through `/api/mcp/gateway/start`, `/api/mcp/gateway/complete`, and `/api/mcp/gateway/sign-out` — credentials stay inside T3 Code's secret store and never leak into browser storage or Bot chats.
- **Per-Bot overrides & fleet sync:** Enable or disable any server globally or per Bot (`settings.projectSettingsOverrides[projectId].mcpServers`), and push server definitions across directly paired machines with **Sync to fleet** (`POST /api/mcp/sync`).

See [MCP servers: the T3 Code contract](mcp.md) for the complete RPC and secret-handling specification.

## 3. Bot Templates (`threebot-template-v2`) & Share as Template

A **Bot Template** captures what makes a Bot useful so you (or anyone else) can spin up an identical teammate in seconds without leaking private data.

### What `threebot-template-v2` Includes

- **Identity & look:** Name, short role (`label`), avatar shape/color/material or custom SVG `avatarDefinition`.
- **Standing instructions:** Clean Markdown instructions (stored separately from Threebot's managed system block).
- **Recommended MCP servers & skills:** Named catalog references, required capabilities, and optional bundled skills (`.pi/skills` / harness skill files).
- **Starter routines:** Optional routine templates (title, prompt, natural-language schedule, quiet `(pass)` hints, optional gate script).

### What Is Never Exported

- **Never** includes `memory/MEMORY.md`, `memory/log.md`, `memory/notes/`, or `.botapp/shared-memory.md`.
- **Never** includes chat history, T3 session tokens, Vault logins, API keys, or `.env` values.

### Share as Template

1. Open **Bot Details → Share as Template** (or export as a portable archive).
2. Review the sanitized `threebot-template-v2` preview to verify no personal details appear in the standing instructions or routine prompts.
3. Export the `.json` / `.zip` template to share with teammates, store in git, or submit a PR to `swk-tools/threebot-catalog`.

### Create a Bot from a Template

1. Click **New Bot → From Template** (choose a curated Starter Bot or import a `threebot-template-v2` file).
2. Review the instructions, requested MCP servers, skills, and routines before confirming.
3. Threebot creates the Bot folder, writes its standing instructions, registers any selected skills/routines, and links its T3 project automatically.

## 4. Importing MCP Servers, Sessions, OpenClaw & Hermes

Open **Settings → Import** (or the onboarding wizard) to bring existing setups into Threebot without starting from scratch:

- **Import MCP servers:** Scan and import server entries from Claude Code (`.mcp.json`, `~/.claude.json`), Codex (`~/.codex/config.toml`), Cursor, or pasted MCP JSON into T3 Code's managed MCP settings. Credential-like environment variables and headers are automatically flagged sensitive so T3 moves them into its write-only secret store.
- **Import existing T3 projects & sessions:** Choose **Make a Bot from an existing project** to adopt any local or remote T3 Code project. Your repository stays clean — Threebot stores Bot metadata, instructions, and memory inside `.bot/` and hides them via `.git/info/exclude` without touching `.gitignore`.
- **Import from OpenClaw:** Bring an OpenClaw agent into Threebot by importing its workspace persona (`SOUL.md` / `AGENTS.md`), Markdown memory files, and skills into a new Bot folder under `~/.threebot/bots/<slug>`. Your Bot keeps its knowledge while running natively as a T3 Code thread with T3's providers, browser, Vault, and linked machines.
- **Import from Hermes Agent:** Point the **Hermes** tab at `~/.hermes` to bring your default Hermes agent and every `~/.hermes/profiles/<name>` profile over as Bots: `SOUL.md` becomes standing instructions, `memories/MEMORY.md` and `USER.md` become memory, and `skills/` (including category folders) become skills. `.env`, `auth.json` and other secrets are never read. For cron jobs, MCP servers and secrets, follow [Migrate from Hermes Agent](migrate-from-hermes.md).
