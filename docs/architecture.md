# Architecture

Threebot is a messaging app on top of T3 Code. T3 Code is the backend, with Executor as an optional Labs extra. Threebot itself is a React PWA plus a thin Node gateway that keeps Bots as plain folders and uses Node's built-in SQLite (`node:sqlite`, WAL mode) for Projects, Rooms, routine history, and the audit log.

```
browser (web/)  ──HTTP + WS──>  gateway (server/)  ──WS + HTTP, bearer──>  t3 serve :3773
                                      │                                         │
                                      ├── bots/<slug>/.bot/bot.json            agents (Claude / Codex)
                                      └── .botapp/settings.json                 │
                                                                                ├──MCP──> T3 MCP servers (connected apps, default)
                                                                                └──MCP──> Executor (Labs, opt-in)
```

## Pieces

| Piece | What it does |
|---|---|
| `web/` | React 19 + Vite + Tailwind v4 single-page app. Sidebar, chat, details pane, settings, dialogs. Talks only to the gateway. |
| `server/` (gateway) | Node 22.18+ gateway with built-in SQLite (`node:sqlite`, WAL mode) for Projects, Rooms, Routine History, and the Audit Log while Bots stay plain folders. Serves `web/dist` (brotli/gzip), password/Access/Tailscale auth, `/api/*` routes (including offline `/api/docs`), and `/mcp/bot`. Proxies `/t3/ws` and `/t3/api/*` to T3 Code (adding the bearer and handling tickets). |
| T3 Code | Agent runtime. Projects, threads, runs, approvals, questions, subagents, scheduled tasks, secrets, headless browser, models. |
| Connected apps | T3 Code's own MCP servers are the default: Settings → Apps reads and writes T3's settings, the agents sign in themselves (see [mcp.md](mcp.md)). |
| Executor (Labs) | Optional, for people who already run it: connected apps with Executor's OAuth, credentials and tool policies, reached over MCP and run as its own container. Off unless Settings → Labs → Executor connected apps is on (see "Executor (Labs)" below). |

## Mapping

| Concept | Where it lives |
|---|---|
| Bot | T3 project at `$THREEBOT_HOME/bots/<slug>`. Name = project title. |
| Bot's conversation | One main T3 thread per project (`mainThreadId` in `bot.json`). |
| Topics | The other conversations in a Bot's own project: its top-level T3 threads a person writes in, settled ones listed as closed (unless Labs settles every quiet thread). Nothing is stored: `web/src/lib/topics.ts` decides from the thread shell, the rooms' thread ids and, for a thread bound to a routine or named like one, whether the gateway's preview says a routine started it. Routine runs, room threads, subagents, delegated tasks, side chats, worktrees and Bots made from a project are left out. The main thread stays the Main chat, and routines, Bot messages and drafts still land there. A topic is a thread of its own that T3 Code also lists; a side chat is a hidden fork that starts with the context of the conversation it left. Both work in the Bot's folder, with its memory |
| Avatar, label, section, pinned, hidden, primary, notifications | `bots/<slug>/.bot/bot.json` |
| Avatar pictures and animations | `bots/<slug>/.bot/avatar-images/<sha256>.png` and `.webp`, served at `/api/bots/<slug>/avatar/<sha>.<ext>` |
| Sections order, theme, accent, timezone, Auto-review, rules, Labs switches | `bots/.botapp/settings.json` |
| Usage stats choice, install ID, last ping (opt-in, see [PRIVACY.md](../PRIVACY.md)) | `bots/.botapp/telemetry.json`; pings go from the gateway to the collector in `telemetry/`; token counts come from T3's `orchestration.getThreadProjection` (`providerTurns[].turnTokenUsage`) for Bot threads |
| Bot persona, memory, library | `AGENTS.md` (+ `CLAUDE.md` link), `memory/MEMORY.md`, `library/` in the Bot folder |
| Helper Bots | New Bot projects created by agents (they follow the same folder convention) |
| Subagents / tasks | T3 provider subagents and `delegate_task` child threads |
| Routines | T3 scheduled tasks bound to the Bot's chat, or to a conversation of their own with a model of their own. Threebot keeps per-routine ownership and alert choices in `bots/.botapp/routine-alerts.json`, keyed by task id (never in T3's schema) |
| Staying active | T3 0.1.8+ settles threads idle for a week; at start and hourly the gateway sends `thread.auto-settle.set` (`enabled: false`) for Bot main, room and routine threads that still have it on. A T3 without `autoSettleDisabledAt` is left alone |
| Settled in T3 (beta) | With `beta.settleBotThreads` on, every minute the gateway sends `thread.settle` for quiet Bot threads: main and room threads, threads in a non-adopted Bot project, and descendants of a main thread. It skips archived, settled, pinned, snoozed, busy, waiting, background-work, usage-limit, merge-wait and PR-watched threads, and any whose last run or message is under 2 minutes old. Threebot then shows a settled main thread as idle, not finished |
| Approval cards | T3 `approval_request` turn items + `runtime-request.respond` |
| Question cards | T3 `user_input_request` turn items |
| Secure secret card | T3 `secret_request` + `secrets.answerRequest` |
| Vault (logins, API tokens, contact info) | Encrypted file owned by the gateway + the gateway's `bot` MCP server (see "Vault" below) |
| Bot's computer | The host machine + T3's headless browser; screenshots from tool output |
| Auto-review | T3 runtime mode `auto` (classifier approvals) when on, `full-access` when off; Custom Rules are written into each Bot's `AGENTS.md` |
| Model picker | T3 `server.getConfig` providers (`ModelPicker.tsx`, `ModelPickerAccount.tsx`): one panel, an anchored popover on wide screens and a bottom sheet on phones, with the current model's effort and options in its footer; account-aware sibling disambiguation, truthful reported per-account quota/reset windows, isolated remote-machine lists, and T3 Code 0.1.15+ instance-based `provider.auth.*` sign-in with legacy/CLI fallbacks; per-Bot model saved as the project default and thread model selection |
| Reviewed drafts | `reviewed_actions` table in `threebot.db`, `/api/reviewed-actions` routes, `drafts` SSE invalidation, and `threebot_propose_message` on the `bot` MCP server; owner-reviewed revisions for Bot main threads, external `mailto:`/`sms:` links, or optional gateway Resend/Twilio submission |
| System event lines | Derived from tool calls: `t3_project_update` → "Renamed to …", `schedule_task` → "Created routine …", edits under `memory/` → "Updated memory for …", `t3_thread_send` → "Sent to …" |

## Chat rendering rules

- User and assistant messages become bubbles. Consecutive Bot messages are separate bubbles.
- Tool calls are hidden unless tool activity details are turned on in Settings. With **Show tool activity** off, the images a Bot reads with `read_file` still show as inline previews, unless its reply already draws them. While a run is active, one factual activity line (`web/src/components/ChatActivity.tsx`, `describeActivity` in `web/src/lib/transcript.ts`) shows the Bot's current step (instead of rotating placeholder phrases) and expands to recent steps with repeats folded, elapsed time, live helpers, and runtime background work (reusing the existing runtime work stream). Offline or stale views report `offline` or `catching-up` instead of claiming live progress.
- Bot exchanges use the recipient’s loaded thread on the same machine to identify a reply, failure or stopped run. A ten-minute reminder applies only to exchanges expecting a reply. Owner-approved handoffs stay **Sent** until there is evidence of another outcome. This opens no extra streams.
- Approvals, questions, secret requests, reviewed drafts, subagents and errors become cards.
- Only the events listed in the mapping above become centered system lines.
- Typing `@` in a composer offers the visible Bots (the open Bot is left out). Picking one inserts `@Name` as plain text; Bot and user bubbles both show it as a chip linking to that Bot.

## Watching a Bot’s browser

**Open computer** shows the selected conversation’s T3 browser beside chat when there’s room. The same viewer fills a narrow screen. Hiding the panel stops the feed and leaves the tab open. The viewer remembers the last tab per conversation during the session and saves the panel width on the device.

T3’s browser index reports tab changes without identifying the foreground tab. Threebot follows the most recently opened, loading or navigated tab. **Pin this tab** keeps a particular page in view. **Take control** enables input on the focused browser surface once T3 confirms ownership. **Hand back** returns to watching. Older servers that can’t negotiate frame sizes keep the original stream dimensions.

## Executor (Labs)

T3 Code's MCP servers are the default way to connect apps. Executor is opt-in, for people who already run it; its hosted apps merge into Settings → Apps.

- **The switch** (`server/beta.mts`): the **Hosted apps (Executor)** switch at the end of Settings → Apps → Browse (shown only when Executor is configured, `/api/config`'s `executorConfigured`) saves `beta.executor` in `settings.json` (the key stays `beta` for older settings). It is settled once: an install that already had Executor configured (`EXECUTOR_URL`, or `EXECUTOR_CLOUD_ORG` for Cloud) starts with it on, so existing users keep their apps; every other install starts with it off. Configuring Executor later doesn't switch it on by itself.
- **Off:** no Bot gets the `executor` MCP server (it is removed from each Bot's `.mcp.json`, `.pi/mcp.json`, `.codex/config.toml` and T3 project override when the switch changes), AGENTS.md says nothing about Executor, `/api/config` has no `executorUrl` (so Executor links in chat stay ordinary links and Details has no app approval switch), `GET /api/executor` answers not configured, every other `/api/executor/*` route answers 404, and Settings → Apps shows MCP servers only (plus that one switch).
- **On:** everything below works as it did before Labs. If settings.json can't be read, the gateway keeps Executor as configured rather than dropping it for a passing error.

## My Browser (Labs)

Lets a Bot work in the user's own browser, with their sign-ins, through the Threebot extension. **The extension isn't published yet**, so there is no switch for it in Labs: the gateway and the screens are in place, off behind `beta.myBrowser` in `settings.json`.

- **Flow:** the Bot calls a `browser_*` tool on the `my-browser` MCP server ([MCP servers](mcp.md#my-browser-server-labs)). `server/browser-mcp.mts` turns it into a command, `server/browser-bridge.mts` decides whether it may run, and the paired extension runs it over its own WebSocket. Every answer is checked again before the Bot sees it. Commands, frames and the address policy are in `shared/browser-protocol.mts`.
- **Pairing:** **Settings → Machines → My Browser** shows this gateway's address and a single-use code that lasts ten minutes. The extension trades it for its own token; the gateway keeps only the token's hash, in `browser-devices.json` (owner-readable only).
- **Permission:** per Bot and per browser, off until the user turns it on in the Bot's details, under **Computer**. A new browser, or a new Bot with an old name, starts with none. Taking it away ends that Bot's tab groups at once.
- **What a Bot can't do:** open or read Threebot, T3 Code or a site the user blocked (and its subdomains), or keep acting while the user has control.
- **Routes:** `GET /api/browser-bridge` (browsers, blocked sites, pairing expiry and each allowed Bot's tools state), `POST …/pairing-code`, `DELETE …/devices/:id`, `PUT …/devices/:id/bots/:slug` (`{ allowed }`), `PUT …/blocked-hosts` (`{ hosts }`, the whole list) and the extension's `WS …/ws`. All but the socket need the app's session; all answer 404 while Labs is off. A change sends a `browser` event on `/api/events`, with no data.
- **Audit:** pairing, revoking, permissions, the number of blocked sites and each command are recorded with the site's host only, never page text, typed text or tokens. Reading status isn't recorded.
- **Limit:** a Bot on this machine runs as your user, so it can edit `browser-devices.json`. The permission keeps Bots to what you chose; it is not a sandbox.

## Security

- The T3 bearer token never reaches the browser. The gateway requires a password (`BOT_PASSWORD`) and sets an HttpOnly cookie.
- Agents in `full-access` can run anything as user `t3`. Auto-review on uses `auto` mode.
- **Connected app writes**: the approval mode belongs to one Bot. `executorApproval` (`ask` or `automatic`) in `bot.json` becomes the `elicitation_mode` query parameter on that Bot's Executor MCP URL, written into its `.mcp.json` and other MCP config files: it decides whether Executor asks the Bot before writing to a connected app, or approves every app write for it. It is Executor's own approval, not a T3 permission mode, and it applies to new sessions; `automatic` covers all of the Bot's apps, not one tool. Unset leaves whatever the configured URL says.

## Vault

Logins, API tokens and contact info shared by all Bots (Settings › Vault). Bots fill website passwords without ever seeing them.

- **Storage** (`server/vault.mts`): one AES-256-GCM encrypted JSON file, `VAULT_FILE` (default `$THREEBOT_HOME/vault.enc`). Key: 32 random bytes in `VAULT_KEY_FILE` (default `$THREEBOT_HOME/.vault-key`, mode 600), created only together with a new vault; an existing vault whose key is missing stays locked instead of being replaced. File format: `{"format":"bot-vault","version":1,"cipher":"aes-256-gcm","iv","tag","data"}` (base64; AAD `bot-vault:v1`), plaintext `{items, updatedAt}`. Writes are serialized and atomic (temp file, fsync, rename). Back up the key and the file together.
- **App API** (behind the normal login): `GET /api/vault` (no passwords), `GET /api/vault/:id?reveal=1`, `POST /api/vault`, `PUT /api/vault/:id` (password kept unless sent), `DELETE /api/vault/:id`, `POST /api/vault/import` (`{items}`, parsed in the browser), `GET /api/vault/export.csv` (logins, Chrome format `name,url,username,password,note`, importable by any password manager) and `GET /api/vault/export.csv?type=contact` (`label,name,email,phone,street,apt,city,state,zip,country,kind,note`; the importer reads this back). Writes require `content-type: application/json`.
- **CSV import** (`web/src/lib/vaultCsv.ts`): 1Password, Chrome/Edge, Safari/Apple Passwords, Firefox, Bitwarden (logins only), LastPass (secure notes skipped), and the contact export above. A login with the same domain and username as a saved one is updated.
- **Bot tools** (`server/vault-mcp.mts`): MCP server `bot` at `POST /mcp/bot` (Streamable HTTP, JSON responses). Every Bot gets a scoped bearer (the revocable `HMAC-SHA256(BOT_MCP_TOKEN, "threebot-bot:<slug>")`); the old shared bearer remains only for Vault/Projects during migration. Only local callers: requests with Cloudflare/forwarding headers or from non-loopback addresses are refused. Registered in T3's `projectSettingsOverrides[projectId].mcpServers` (`server/bot-mcp-t3.mts`) or written to `.mcp.json`, `.pi/mcp.json`, and `.codex/config.toml` (`tool_timeout_sec = 960`) next to `executor`. Tools: `vault_list`, `vault_fill_password`, `vault_fill_username`, `vault_save_login`, `vault_secret_file`, `vault_save_contact`, `memory_search`, `threebot_docs`, `usage_limits`, `threebot_propose_message`, plus `projects_*`, `routine_progress_*`, `routine_handoff_*` and `open_tasks_*`. The fill tools type only into a tab on the login's site. A thread the Bot started (a delegated task or side chat) can fill into its own tab with `tabThreadId`, or by passing its own thread id; T3's thread lineage must place it under the Bot's main thread, and its tabs are looked up on the Bot's machine. A thread that passes only its own id is first checked against the calling Bot's main thread (from its bearer), so this also works for a Bot active on another machine.
- **Filling**: the gateway finds the Bot's server-browser tab (`preview.list`), checks the tab's host is the login's domain or a subdomain (lookalikes refused), then opens T3's preview stream, takes control, sends `{"type":"text"}`, waits for a probe reply and releases control. The tool returns only `{filled, field, site, tabId}`.
- **Asking for a secret**: Bots use T3's own `request_secret` with `delivery: "file"`, so the secure card shows in this app and in T3 Code alike. T3 writes the answer to an owner-only file in `T3_SECRETS_DIR` (default `~/.t3/userdata/secrets/files`, deleted by T3 after 24 hours). `vault_save_login` reads only files in that folder, saves the value as a login (same domain + username updates), deletes T3's copy and returns the login id. Contact info is asked in chat and saved with `vault_save_contact`.
- **API tokens**: a login with `botCanRead` (the "API token or key" switch, or `apiToken: true` when saving) can be read by Bots with `vault_secret_file`, which writes it to an owner-only file in `bot-secrets/` next to the vault key, deleted after an hour (the folder is emptied when the gateway starts). Other logins are only ever typed into pages.
- **Limits**: Bots run as the same OS user as the gateway, so a Bot in full-access mode could read files owned by that user. Global provider config files are not mutated unless `THREEBOT_ALLOW_GLOBAL_CONFIG=1`. There is no built-in sandbox, and `THREEBOT_SANDBOX_MODE` has no effect (`server/sandbox.mts` warns when it is set). See [SANDBOX.md](SANDBOX.md).

## Bundled Local Docs & `threebot_docs` MCP

Threebot bundles its canonical Markdown documentation (`docs/`) locally so both users and Bots always consult docs that match the exact installed Threebot version — 100% offline.

- **Registry** (`server/docs-registry.mts`): Indexes top-level regular `.md` files in `docs/` (rejecting symlinks and non-regular files) with slug, title, summary, category, headings, and full Markdown body, plus accent- and case-folded search scoring over titles, summaries, headings, and bodies. Slugs are strictly validated against `^[a-z0-9][a-z0-9-]{0,63}$` and resolved strictly from the indexed allowlist map (zero path traversal).
- **Gateway API** (`server/routes/docs.mts`):
  - `GET /api/docs` (optional `?q=` search query) returns `{ docs: [{ slug, title, summary, category, headings, score? }] }`.
  - `GET /api/docs/:slug` returns raw Markdown (`text/markdown; charset=utf-8`), or JSON `{ slug, title, summary, category, headings, content }` when `Accept: application/json` or `?format=json` is requested.
- **Agent MCP tool** (`server/docs-mcp.mts`): Exposes read-only `threebot_docs` (`{ action: "list" | "search" | "read", query?: string, slug?: string }`) on the `bot` MCP server with bounded response sizes so any Bot can answer setup, mobile PWA, remote access, MCP, routine, theme, or troubleshooting questions accurately right in chat.
- **Single-source public sync** (`scripts/sync-docs.mts`): Generates `web/public/welcome/llms.txt`, `web/public/welcome/llms-full.txt`, `sitemap.xml`, and `web/public/welcome/docs/` index and per-guide HTML pages from canonical `docs/`. It also writes the `/roadmap/` shipped-release rows and filter counts and the home page's recent releases from `release-notes/vX.Y.Z.md` (between `<!-- sync:…:start/end -->` markers), and the site's fallback version from `package.json`. Anti-drift checks in `server/docs-registry.test.mts` fail CI until it has run.

## Reviewed drafts & optional gateway delivery

`web/src/components/MessageReviews.tsx` opens an editable draft from **Send to…** on a chat message. A Bot can use `threebot_propose_message` to propose a draft in its own main conversation. The routes in `server/routes/reviewed-actions.mts` accept plain text validated by `shared/reviewed-actions.mts`.

- The gateway stores drafts in `reviewed_actions` in the profile’s `threebot.db`. The source machine and thread identify the conversation. A draft created from a message also records the original `itemId`. The `drafts` event asks connected devices to refresh that conversation without broadcasting draft text.
- A draft a Bot proposed (it has no `itemId`) also waits in **Needs you**, whichever app the Bot was called from, until it is sent, declined or prepared for Mail or Messages on any device. `GET /api/reviewed-actions/pending` lists them across Bots with the recipient and without the message. A refused draft stays, since the owner can still edit or decline it. An unconfirmed one leaves, since it can't be declined; its card stays in the chat. A row opens the Bot's chat, so a draft whose Bot was deleted or moved to another machine has none.
- Each save increments `revision`. Editing, sending and declining require the current revision. The send route rejects replacement text and checks the destination Bot’s name, thread and machine or the configured sender. A conditional SQLite update claims the revision before dispatch. Concurrent approvals can’t claim it twice.
- `server/reviewed-actions.mts` uses the same ID for the T3 command and message. A valid sequence confirms acceptance. **Try again** reuses the saved ID after an ambiguous result, even after restart. Editing a refused handoff gives it a new ID because T3 remembers rejections. Cross-machine deliveries omit `senderThreadId`.
- By default the owner opens email or SMS drafts in Mail or Messages. With [gateway delivery](self-hosting.md#optional-gateway-delivery-for-reviewed-drafts), `server/draft-delivery.mts` submits the message to Resend or Twilio. A receipt confirms acceptance by the service. Refused drafts require a new review. Unconfirmed emails and texts cannot be retried.

## Dual-Channel Updates

Threebot supports **Stable** and **Nightly** (preview) release channels (`server/release.mts`, `server/auto-update.mts`, **Settings → Updates**, `threebot update [--preview]`, and `threebot rollback`). Each release is verified against `SHA256SUMS`, staged into `~/.threebot/runtime/versions/<version>`, activated via `runtime/current` (keeping `runtime/previous`), and rolled back automatically if `/api/health` does not recover.

## Memory

A Bot's memory is plain Markdown: `memory/MEMORY.md` in its folder, plus `.botapp/shared-memory.md` for what every Bot should know. The Bot edits the files with its normal file tools, and the user edits them in the Memory tab. `memory/log.md` is the Bot's work journal and is not copied into sessions.

- **Snapshot** (`server/memory.mts`): a bounded `<memory>` block (200 lines or 8,000 characters of the Bot's file, 60 lines or 2,500 of the shared one) at the end of the managed block in `AGENTS.md` (the one part that grows, so a harness that cuts a long file cuts memory, not the rules), refreshed by a watcher within a few seconds of a change. A file that doesn't fit is cut with a note telling the Bot to read the rest and tidy it.
- **App API** (behind the normal login): `GET /api/memory?slug=...` returns both files whole with their revisions; `PUT /api/memory` (`{slug, scope, text, expectedRevision}`) saves one. A save whose revision is stale gets a 409 with the current text, so an edit the Bot made meanwhile is never replaced silently. Saves to one file run one at a time.
- **UI**: Details › Memory shows both files as formatted Markdown, with Edit, Save and Cancel; while nobody is editing it picks up the Bot's own edits every few seconds. "Ask the Bot to tidy" drafts a request in chat. Phones reach it from the Memory row in the details sheet, since the tab bar is hidden there.
- **Automatic tidy** (`server/memory-tidy.mts`): Memory's Off/Weekly/Nightly choice writes one T3 routine, `Tidy memory`, linked from `bot.json` as `memoryTidyRoutineId` and bound to a conversation of its own, so a run never reads or writes the Bot's chat. New schedules (and legacy `03:30` presets when re-saved) are deterministically staggered across `03:00`–`04:29` on the server's clock while preserving custom times other than `03:30`; the last report shows as a line in the main chat — the run in progress included — with a link to that conversation.
- **Search** (`server/memory-search.mts`, exposed as the `memory_search` tool on the `bot` MCP server): a read-only lookup over `MEMORY.md`, `memory/log.md`, the notes and the shared file, since a snapshot is bounded and a note is long. It splits each file into blocks (a heading's section, one dated entry), folds accents and case, and ranks blocks by the exact phrase, how many of the query's words they have, how often (saturated), then the heading and the note's name. It returns the matching blocks with their path and 1-based line range, a bounded snippet and a score, capped at 30 (10 by default) and 200 notes 256 KB each. Only `.md` files inside `memory/` and the shared file are opened: a link out of either folder, a tombstone file, or anything else is never read, and a missing file is simply no results.

## Standing instructions

A Bot's standing instructions are its owner's words on how it should work. Threebot never mixes them with the block it generates: each side only writes its own part.

- **Where they live**: for a Bot in its own folder, the text above `<!-- bot:managed:start -->` in `AGENTS.md`. Some harnesses read only the start of a long file (Antigravity stops at 24 KB, Codex at 32 KB), so the owner's words come first, then the block's safety rules, which end at `<!-- bot:rules:end -->`. Text too long to fit before the rules within 24 KB goes after the block instead, so it can never push them out. Files written before they moved there kept them after `<!-- bot:managed:end -->`; the tab reads text on either side, and the next rewrite of the block (`mergeManaged` with `ownerFirst`) moves it above, byte for byte: only the blank lines the layout adds are taken off, and quoted markers and trailing spaces stay. Markers count only at the start of a line and outside fenced code, and the block Threebot wrote is the one that starts `# You are` at the start or end of the file (`locateManaged`), so an example in someone's notes is never mistaken for it. A save reads the current managed block from disk and replaces only the owner's text, and every managed-block rewrite goes through the same per-file lock (`server/file-lock.mts`), so neither side can restore stale text. A Bot made from a project keeps them in `.bot/INSTRUCTIONS.md`; the gateway copies them, sanitized, into a "Standing instructions" section right after the safety rules at the top of the managed block of `CLAUDE.local.md` and `AGENTS.override.md`. The text after those blocks is the user's own, so the tab never writes there, and releasing the Bot archives the file with the rest of `.bot/`.
- **App API** (behind the normal login): `GET /api/instructions?slug=...` returns the text with its revision, its size and the size of the largest file it ends up in; `PUT /api/instructions` (`{slug, text, expectedRevision}`) saves it. A stale revision gets a 409 with the current text. Saves are limited to 12,000 characters and a 32 KB file, and a save that would move the end of the safety rules (or an adopted Bot's "Standing instructions" section) past the first 24 KB is refused unless it makes the text shorter. `draft` gives the editor the exact arithmetic (`baseBytes + perTextBytes + text bytes`: the blank line before the block, or the adopted section's heading), so its size matches the file to the byte. Over 22 KB, or when any part is past 24 KB, the Instructions and Memory tabs warn and name the parts a 24 KB cut drops (`clipped`: instructions, rules, guide, memory, project); `GET /api/memory` carries the same as `instructionsSize`. In text typed into the tab, managed markers, `<memory>` tags and control characters are stripped; text already in the file is never rewritten.
- **Creation**: Create New Bot asks for an optional one-line role (the Bot's label) and, under "Add more detail", what the Bot does, what it shouldn't do and how it talks. The gateway checks the composed text before creating the folder and saves it through the same path as the tab before the provisioner starts a session. A helper Bot's `bot.json` can carry `instructions` the same way; the provisioner saves them before launching and clears the field. `brief` stays the first message, not a standing instruction.
- **UI**: Details › Instructions renders the Markdown with an Edit action. Editing opens a focused editor (Markdown and a live preview side by side on desktop, a Write/Preview switch on phones) with a discard guard and conflict choices; Back closes the editor before the sheet under it. Phones reach the tabs from the Instructions and Memory rows in the details sheet. On narrow desktop panels the inactive tabs show only their icons, so all five stay visible. New sessions read the instructions; `/clear` applies a change in the current chat.

## Skills

Skills belong to the harnesses: each one reads its own folder, so a skill copied into one is invisible to the other. A Bot's own skills live once, canonically, and every harness reads a real copy of them.

- **Canonical folder** (`server/bot-skills-sync.mts`): `.bot/skills/<slug>/` holds `SKILL.md` and whatever files it names beside it (`references/`, `scripts/`). The folder name is the skill's slug (`[a-z0-9][a-z0-9-]{0,62}`, never a name Windows reserves), and every file inside it is checked before it is copied: no links, no junctions, no special files, no hidden or temporary names, no two names one filesystem folds into one, at most 8 levels, 50 files per skill, 500 per Bot, 512 KB per file and 2 MB per skill.
- **Projection**: the same files are written into `.agents/skills/<slug>/` (Codex, Pi, Antigravity) and `.claude/skills/<slug>/` (Claude Code) as plain copies. `.bot/skills/.manifest.json` records each copy Threebot wrote with the SHA-256 it wrote, plus the folders it created. A copy the manifest doesn't list belongs to the user and is never touched; a listed copy whose bytes changed was edited by hand, so it is left alone and reported; a listed copy that still matches is replaced, or deleted when its canonical file or whole skill is gone. The manifest is local: it is never exported and never replicated, and an unreadable one stops every write rather than guessing ownership.
- **One writer per Bot**: sync, sharing, import and de-adoption run under one lock per Bot (`server/file-lock.mts`), and the git exclude file has its own.
- **Adopted Bots**: files `git ls-files` reports as tracked in `.git/info/exclude` are never written or deleted. `syncBotSkills` also writes the Bot's exclude block with adoption's patterns plus one exact pattern per managed copy; `.gitignore` is never touched.
- **App API** (behind the normal login): `GET /api/bots/:slug/skills` reads the Bot's workspace (the four harness folders) plus the canonical state and the shared-library state and never writes; `POST /api/bots/:slug/skills/sync` reconciles the copies; `POST /api/bots/:slug/skills/adopt` (`{sourceFolder, slug}`) copies one harness skill into `.bot/skills/` and projects it to the other folder. All answer only on the machine that hosts the Bot, and every answer carries `{skills, incomplete, canonical, manifestError, shared, sharedIncomplete}`.
- **Shared library** (`.botapp/skills/<slug>/`, in the app dir beside `settings.json`): skills every Bot on this machine can use, validated by exactly the canonical rules above. A Bot turns one on by slug (`sharedSkills` in its `.bot/bot.json`, sanitized to valid deduplicated slugs) via `POST /api/bots/:slug/skills/shared` (`{slug, enabled}`); `POST /api/bots/:slug/skills/promote` (`{slug}`) copies one of the Bot's own canonical skills into the library (409 when the slug is already there, and it works even while the Bot's manifest is unreadable); `GET /api/skills/shared` lists the library with the Bots using each skill; `DELETE /api/skills/shared/:slug` removes the library copy, reconciles each local Bot one by one in slug order (hand-edited and unmanaged copies stay), and leaves every Bot's `sharedSkills` entry in place so the skill reports as missing. The Bot's own `.bot/skills/<slug>/` always wins over a shared copy of the same slug (`overriddenByBot`): while it exists, the shared copy is not written. Lock order is strict: `mainBots → adoptedLock → sharedSkillsLock(appDir) → skillsLock(bot) → excludeLock`, and the registry lock is never taken inside a skills lock.
- **Manifest v1/v2**: `.bot/skills/.manifest.json` is version 1 while every projection is the Bot's own, and version 2 — with `source: "bot" | "shared"` on each projection — as soon as any shared projection is recorded. Both are read back (v1 defaults the source to `"bot"`, v2 requires a valid one); an unknown version or source makes the manifest unreadable and stops every write, exactly as a corrupt v1 did. The manifest still never travels.
- **Replacing a blocking symlink**: when the exact skill folder `.agents/skills/<slug>` or `.claude/skills/<slug>` is a symbolic link, Details › Skills offers `Replace symlink` (`POST /api/bots/:slug/skills/replace-symlink`, `{root, slug}`). The gateway re-checks under the shared→skills locks that the slug is a readable canonical skill or an enabled, available, non-overridden shared one, that every parent segment is a real folder (a parent link is never replaced), that the destination itself is a link, and that Git does not track the path; then it removes only the link itself (`unlink`, never a recursive remove, never resolving the target) and projects the managed copy into its place. A git-tracked symlink is reported as git-tracked and is never offered. The link's target is not changed.
- **Honest isolation**: Threebot controls the Bot's workspace folders (`.bot/skills/`, `.agents/skills/`, `.claude/skills/`) and the shared library. It does not control a harness's user-level folders (for example `~/.claude/skills` or `~/.codex/skills`): a global skill there may also be loaded for the Bot by its harness, and Details › Skills says so instead of claiming isolation it cannot enforce. Provider-reported globals are shown as global only when the provider's workspace snapshot verifies the scope.
- **Sharing a skill**: a skill that only one harness folder holds can be shared from Details › Skills; the folder it came from is named, and if two folders hold the same name each is offered separately. A source folder Threebot projects into, whose files are plain and untracked, is recorded as an already-managed copy (nothing there is rewritten), so the skill shows as available instead of as a duplicate. A skill the other folder already holds unmanaged is left untouched and reported.
- **Export, import and peers**: `.bot/skills/` travels in a Bot archive (the manifest does not), and a copy Threebot still owns is not exported a second time, so a restored Bot keeps one canonical copy plus its projections. `GET /api/bots/:slug/export?includeSharedSkills=1` additionally copies the Bot's enabled, available, non-overridden shared skills in as `.bot/skills/<slug>/` (never the manifest, never a duplicate of a managed copy). `node-sync` replicates `.bot/skills/` and each node projects it itself; like `memory/` and `library/` it is last-mtime-wins with no deletion tombstones. The shared library (`.botapp/skills/`) replicates the same way, under the same no-link parent checks, and when a library file arrives the Bots that use that slug are re-projected after node-sync's file lock is released.
- **UI** (Details › Skills): `Refresh skills` only reads. Part 1 is one list — the Bot's own skills, its enabled shared skills, loose workspace skills, then what the provider reports for the workspace, verified globals and unknown-origin reports — with a filter strip only when two or more of those groups exist. Part 2, `Available from shared library`, lists shared skills this Bot does not use yet, who uses them, and `Add to this Bot`. Loose skills offer `Make available across harnesses` and each exact-folder link offers its own inline `Replace <folder> link` button beside its folder notice, each behind an individual inline confirmation (`Replace symlink`, no nested modal); canonical skills offer `Add to shared library`, and a behind copy offers `Retry sync`. Icons (providers, Bot, Library, and Globe only on verified globals) are decorative beside visible text and appear only where availability is confirmed. Settings › Skills is a Settings pane on desktop and phones showing the shared library first (usage counts, per-Bot switches, removal) above the per-provider lists. Neither action claims the provider has loaded anything until the provider reports it.

## Projects

One live board shared by the user and every Bot (the Projects page): projects, to-dos, machines, services (what runs where), repos, notes and links.

- **Labs, off by default** (`server/beta.mts`): Settings → Labs → Projects board saves `beta.projects` in `settings.json`. Off, the sidebar, compact rail and mobile list show no Projects entry, `/?page=projects` and item links lead home, every `/api/projects*` route answers 404 (open live streams are ended), the `projects_*` tools are neither listed nor callable on the `bot` MCP server (the Vault tools are unaffected), and the "Projects board" section is left out of every Bot's AGENTS.md. Switching takes effect at once: the gateway rewrites each Bot's AGENTS.md managed block, which the Bot's agent picks up the next time it loads its instructions; the routes and tools change on the next request either way. Switching off never deletes `projects.json`. When `beta.projects` has never been saved, the gateway decides it once at startup: on if a non-empty `projects.json` exists (installs that already use the board keep it), off otherwise.

- **Storage** (`server/projects.mts`): one JSON file, `projects.json` in the Bots folder's `.botapp`. Writes are serialized and atomic (temp file, rename). Each item has a short random id (`[a-z0-9]{8}`), a kind, a title, a status from its kind's list, an optional area (`work`, `personal`…), `parentId` (the project it belongs to), `machineId` (for services and repos), Markdown `body`, a closed set of `fields` (`url`, `path`, `host`, `port`, `branch`, `due`, `priority`, `owner`, `tags`), `links` (to T3 threads, Bots, other items, web pages or T3 projects), and who created and last changed it. A batch either saves whole or not at all. The last 300 changes are kept as activity.
- **App API** (behind the normal login): `GET /api/projects` (the board, its version and recent activity), `POST /api/projects/items` (`{items}`; no id creates, an id changes only what is sent, `null` clears), `POST /api/projects/delete` (`{ids}`; children move up a level), and `GET /api/projects/events`, a Server-Sent Events stream of every change from anyone (`hello` with the current version, then `change` with `{version, items, removed, activity}`). Writes require `content-type: application/json` and an `Origin` matching the app's host (or `X-Forwarded-Host` behind a proxy). The page reloads the board when a version is skipped.
- **Bot tools** (`server/projects-mcp.mts`), on the same `bot` MCP server as the Vault: `projects_overview`, `projects_find`, `projects_get`, `projects_save` (up to 100 items; `ref`/`"ref:<name>"` lets one call create a project with its to-dos) and `projects_delete`. Writes take the Bot's main `threadId` and are shown as made by that Bot. AGENTS.md tells every Bot to keep the board true and to link the threads it works in.
- **Links**: `/?item=<id>` opens an item; `/?page=projects` opens the board. `APP_URL` makes the links Bots share absolute. In chat, an item link renders as a chip with the item's live title.
- **Live T3 state**: "Running now" comes straight from the T3 shell the app already follows on the gateway's own machine. Other machines are in Settings → Machines (below); Bots also record them on the board using T3's `t3_environment_links` and `t3_thread_list`.

## Rooms

A Room is a named conversation between the user and several Bots (2–8). The user writes once and the addressed members answer, each in its own thread. It is a group chat, not a task board.

- **Storage** (`server/rooms.mts`): one JSON file, `rooms.json` in the Bots folder's `.botapp`, mode `0600`, serialized and atomic writes. A room holds its settings (validated at their boundaries), its current and former members, and a bounded index of the user's messages (the last 200 turns; oldest pruned). Bot replies are never copied here — they live in the member threads. A removed member moves to `formerMembers` with its thread, so its past messages stay readable and re-adding it reuses the same thread.
- **Member threads** (`server/rooms-threads.mts`): every member gets one ordinary T3 thread in its own project, titled `#<room>`, launched idle. A room thread takes the Bot's own runtime mode (a room never changes what a Bot may do without asking) and its model unless the room pins one, read from the Bot's main thread once, when the thread is created; a Bot with no main thread falls back to the app's defaults. Bots made from a project can't join a room, so a room thread never runs in the user's own folders, and a member whose Bot was deleted never answers. Changing a Bot's mode later does not change an existing room thread until the room is started over. **Start over**, in the composer's `+` menu, stops the turn in flight, forgets every message the room was showing (the user's included) and arms a fresh provider session for every member on its next answer; the threads themselves stay, so the ids remain valid, a thread T3 no longer has is relaunched, and the room's current model and each Bot's current mode are applied to the kept threads. A member whose fresh session T3 refuses (its last session still runs background work) keeps the flag for its next message and the failed turn says why. A T3 that does not report `freshContext` cannot start a fresh session in a thread, so there Start over deletes the current members' room threads and launches new ones instead. **Deleting a room stops its turn and deletes the member threads in T3**, including the threads of former members. A room only ever deletes threads it launched.
- **Turn engine** (`server/room-turn.mts`, pure pieces in `server/room-lines.mts`): one turn per room. A message sent while a turn runs is persisted as a `queued` turn, shown immediately in the room, and promoted to `running` when the active turn ends; Stop marks queued turns `stopped`. The addressee is `@Name` (the same rules as the composer), `@all`/`@everyone`, or `defaultResponder` when nobody is named. Every prompt carries the user's message in full, plus the room's history since that member's last turn (the user's earlier messages and the other members' completed replies, read from their threads), capped at 24 lines of up to 1,200 characters each. In `panel` mode the addressed members are dispatched in parallel, each framed with who it is in the room and told to answer `(pass)` when it has nothing to add. In `roundtable` mode the members speak one at a time in room order, rotating the first speaker per turn, each prompt carries what was already said in this turn, and a reply that `@mentions` a teammate opens the next wave (up to `maxWaves`, unless `allowCrossMentions` is off); a mentioned member speaks again even if it already did, within the round, reply and time limits (checked before every Bot). A reply is the last completed `assistant_message` of that run — and of the runs its delegated children wake, so a Bot that delegates is answered when its work is done, not when it says it started: T3 ends the run while the children still run and wakes the thread again for each completion, so the engine follows the completion runs until the member deadline and times out after a 15 s grace if a completed task never wakes its parent. That is why a member's line can arrive later than its run: the room is waiting on real work, and `Time per Bot` already covers it. Under that line the room keeps a small **Delegated N tasks** card with each task's title, status, harness and model, read from the same chain, so a Bot that delegated leaves a record of what it sent out even after the turn closed, and a report that arrives late still shows as the member's line. A `(pass)` is not a room line and does not count against `maxReplies`, which caps the spoken replies of the whole turn, and the view shows it as a faint `X passed` so a quiet room does not look broken. Each member gets its own `memberTimeoutMin`; a member past it is marked `late` on the turn and its reply, when it arrives, is tagged in the room but opens no wave. A member whose run fails leaves a visible room line. Stop dispatches `thread.stop` to the answering members, marks queued turns `stopped` and clears the queue; a turn that was running or queued at startup becomes `interrupted` and does not resume.
- **Cards in the room**: an approval, question or secret request a member is waiting on renders inline in the room with that member's identity; the answer goes to the member's thread. Only pending cards are shown; a resolved one is represented by the member's reply. The composer also shows a sticky "needs you" bar so a card above the fold is not missed.
- **API** (behind the normal login): `GET /api/rooms`, `POST /api/rooms`, `GET|PATCH|DELETE /api/rooms/:id`, `POST /api/rooms/:id/messages`, `POST /api/rooms/:id/stop`, `POST /api/rooms/:id/reset`. Writes require `content-type: application/json` and an `Origin` matching the app's host. `DELETE` returns `{ok, threads: {deleted, failed}}`. A room message is capped at 20,000 characters.
- **Notifications**: one push per turn through the existing push sender, with `/?room=<id>`; a turn that only produced `(pass)` sends nothing. A member that stops for an approval, a question or a secret sends one extra push (`X is waiting for you`), so the user knows to come back even when the turn is still open. Room threads have no owner in `server/push.mts`, so they never send the per-Bot push on top of this one.
- **Files in a message**: the room composer's `+` uploads through T3 exactly like a Bot's composer (`attachments.createUploadUrl` plus the signed upload), and the message carries only metadata: `type, id, name, mimeType, sizeBytes`. `server/rooms.mts` validates it and caps a message at 10 files and 25 MB, because every addressed member claims its own copy of the file in its own thread. The engine sends the pending upload in each speaker's dispatch; T3 copies it to that thread and rewrites the id, and the first copy the room learns about is patched into the turn, so the room's thumbnail and download survive the pending-upload sweep (24 h). A message that reached nobody keeps the pending id and the view says so; a member addressed later reads `[attached: name]` in the shared history but does not get the file, which is why the marker never carries an id or a path. A roundtable wave that brings a member back in reuses the copy that member already claimed instead of uploading it again. Every other setting is in the room dialog, including the model selector.

## Machines

Settings → Machines lists the machines the local T3 Code links, with status, last seen, T3 and Threebot versions, and how the gateway reaches each one (`server/machines.mts`).

- **Discovery**: T3 keeps its links (Settings → Connections → Linked environments, T3 0.1.9+). The gateway reads them with `peerLinks.list` when the descriptor at `/.well-known/t3/environment` has `capabilities.peerLinks`, and also reads online Tailscale peers from `tailscale status --json` (`server/remote-access.mts`) to auto-discover tailnet T3 and Threebot hosts. T3's `alwaysOn: false` (or `platform.machine: "laptop"`) marks unreachable machines as asleep.
- **Multi-environment pool & zero-code direct pairing** (`server/environment-pool.mts`, `server/machines.mts`): Every directly paired machine gets its own lazy reconnecting `T3Client` and `T3Adapter` on the server, and its own live `orchestration.subscribeShell` in the web store (`web/src/store/threadsSlice.ts`).
  - *Auto-pair*: When local T3 advertises `capabilities.linkClientPairing`, Threebot calls T3's `peerLinks.pairClient` to mint a one-time 3-minute credential for full-access links and upgrades them to `direct` routes automatically (or in 1 click via `POST /api/machines/:env/auto-pair`), with zero manual pairing codes.
  - *Linked* (no direct session): When local T3 advertises `capabilities.linkThreadStream`, `GET /api/machines/:env/threads/:thread/stream` relays T3's native `peerLinks.subscribeThread` stream as SSE (`web/src/components/RemoteThread.tsx`), falling back to `t3_thread_read` polling on older T3s.
  - *Direct*: Direct machines carry full live chats, workspace files, Rooms, Vault browser fills, native handoffs, and writable MCP management (including T3's Labs MCP Gateway via `mcpGateway.*` and fleet MCP sync via `POST /api/mcp/sync`).
- **Portable Bots, native T3 Thread Handoff & unplanned failover** (`server/bot-git.mts`, `server/handoff.mts`, `server/bot-placement.mts`, `server/node-sync.mts`):
  - Non-adopted Bot folders are initialized as Git repositories (`ensureBotGitRepo`) so T3 Code's native `threadHandoff.options` / `threadHandoff.start` / `threadHandoff.adopt` can move a Bot's main thread (conversation + workspace edits) across linked machines (`/api/handoff/*`).
  - Threebot nodes can join a peer-to-peer failover cluster over HTTPS (`/api/cluster/join-code`, `/api/cluster/join`, `/api/cluster/sync`), bootstrapping `.vault-key` and `session-secret` once and replicating `.botapp/`, `vault.enc`, Bot folders, and periodic portable context snapshots (`.bot/last-context.md`) with `placementEpoch`-based conflict resolution.
  - If a Bot's active machine goes offline unexpectedly (e.g., NAS down), another online Threebot node (e.g., Air M5) offers 1-click **Continue on [machine]** (`POST /api/bots/:slug/failover`), waking the Bot from its synced workspace + `.bot/last-context.md` with a bumped `placementEpoch`, and the PWA (`web/src/lib/nodeFailover.ts`) remembers peer Threebot URLs to switch hosts when the current gateway stops answering.
- **Thread links** (`/api/thread-link`) open in the app for any linked or direct machine and hand off to T3 otherwise. A small machine badge marks remote threads in the chat header, task rows and message links.
- **Where coding work runs**: `settings.codingWork` (and a Bot's own `codingWork` in `bot.json`, which wins) holds a preferred machine and a fallback, by environment id (`"local"` is this machine). AGENTS.md then gets a "Where coding work runs" section telling the Bot to check `t3_environment_links` and start coding work there with `delegate_task`, and to drop any memory rule about it.
- **Offline alerts** (`server/machine-alerts.mts`): once a minute the gateway looks at the machines. A machine that has been quiet for two looks in a row, while a Bot's main thread has `delegate_task` work running there (`subagents[].remoteChild` in its projection), gets one message per Bot in that Bot's main thread, "From Threebot: <machine> went offline/to sleep with these threads running…", and one more when it's back. Outages are kept in `.botapp/machines/outages.json`, so a restart doesn't repeat them. Work a Bot started with `t3_thread_launch` isn't tracked, since T3 records no owner for it.

## Routine results

A routine that runs outside the Bot's chat leaves one line in that chat: the last run's report, read
from the conversation it ran in (`web/src/lib/routineReports.ts`). The line shows the Bot's avatar
and the routine's name, a textual state (`Completed`, `Passed quietly`, `Failed`, `Needs attention`,
`Running…`, `Stopped`, `Result unavailable`), a short summary and an `Open` button that deep-links to
the exact thread. A routine in the Bot's chat is the chat: it leaves no second line.

A run outside the chat whose reply is a silent pass (`(pass)` alone, or at the end of its last line
after a sentence; `shared/routine-pass.mts`) leaves a `Passed quietly` line with nothing to report;
a pass in the chat leaves no second line, as usual. Its history row reads `passed`, and no push or
in-app notice is raised. A status line that merely contains the word, such as `- lint (pass)`, is a
report and keeps the normal path.

The summary is only text T3 attributes to that routine: the newest message carrying
`scheduledTaskId`, its `runId`, and the assistant item of that same run. If the chain is missing,
the line says `Result unavailable. Open the conversation for details.` instead of quoting another
run's reply. For a new-thread run the history row must have started at or after the task's
`lastRunAt` (small skew allowed), so a late backfill never links the previous conversation as the
new dispatch; a miss is retried while the chat is open instead of being cached as a permanent
null. A focused preview needs a stamp for T3's cache: `updatedAt` is used, else the run's own
completion/start timestamp, else a fresh stamp, so an older shell cannot silently mute the notice. `fresh_session` reuses its thread; `new_thread` has no stored thread id, so the
gateway finds the conversation from the last dispatch (`GET /api/routine-history`: a bounded read of
the newest threads around `lastRunAt`, then `messages.scheduledTaskId` joined to
`runs.userMessageId`). That read starts when the routine is opened or its chat report is built; it
is not a permanent watcher, and the history is flagged incomplete because T3 keeps no durable
guarantee that every run was observed. The routines list uses the persisted refs only
(`GET /api/routine-history/latest?tasks=…`) to show `Needs attention` only when the conversation's
latest run is the one recorded for that routine; a manual turn in the same thread has a different
run id and is never painted as routine attention or failure.

The same rows answer a second question: how many of the newest observed executions failed in a row
(`consecutiveObservedFailures`). A dispatch is a launch, never an outcome, so it adds nothing; a
dispatch that failed after the newest execution zeroes the streak, because that attempt produced no
observable run. Rows sharing an instant are read as one observation, and a tie that mixes outcomes
stops the count before it instead of inventing an order. `GET /api/routine-history/latest` and the
history read report the same number, bounded at the retention limit (200). Details shows it as `N
observed failures` in the list and, from three, a card with the last error as plain text,
`Try another model` (a save, never a run), `View history`, `Open conversation` and a separate `Run
now` step; only that button starts a run. A routine whose T3 lives on a paired machine has no rows
in this gateway's store, so its run state and history stay unread rather than borrowed from a local
id that happens to match.

Ownership is not inferred from a project alone. A task bound to a Bot's own chat is that Bot's, as
is the memory tidy linked by `memoryTidyRoutineId`; an explicit link
(`PUT /api/routine-alerts/<task id>`) resolves a conversation of its own or a new thread in a
shared project. The project fallback only applies to a project Threebot created for a single Bot.
An adopted project is the user's own work even when this install has one Bot in it, so a routine
on a user thread, a room, or a new thread there stays unowned until linked. An ambiguous routine is
shown in each candidate Bot's Details with `Bot association unavailable` and a link action, and is
never reported as anybody's result.

A routine that works in parts keeps one progress note in its Bot's folder,
`.bot/routines/<safe-id>.md` (`server/routine-progress.mts`). The id is a readable slug plus a hash
of T3's exact routine id, so it never reaches the filesystem as a path; the note is replaced whole,
trimmed, capped at 8 KB (about 2,000 tokens), and refused when it carries control characters or a
password, key or token. The `routine_progress_read`/`routine_progress_save` tools on the `bot` MCP
server are scoped by the Bot's own `threadId`, so another Bot's folder is never named. T3 remains
the scheduler and the source of each run; the note is only the memory a fresh run would otherwise
lack.

Routines also support ordered **Fallback Model Chains** (up to 6 models across up to 3 provider
families; kept by the gateway in `.botapp/routine-fallbacks.json` until T3 Code stores them, and run by
`server/model-failover.mts`, which also applies Settings → Models → Backup model to Bot turns that fail
on usage limits, rate limits, overload or provider outages) and **Zero-Token Gate Scripts** (local shell commands run before timed ticks with a fixed
60-second timeout — exit 0 runs, any non-zero exit skips at zero tokens, and timeout or spawn errors
fail closed). See [Routines](routines.md).

## Web Push

The gateway keeps one VAPID key pair and the browser push subscriptions in `.botapp/push.json`
(mode `0600`). The public key is served by `GET /api/push/key`; the signed-in browser subscribes
with `POST /api/push/subscribe` and can remove its endpoint with `POST /api/push/unsubscribe`.

A server-side `orchestration.subscribeShell` stream turns T3 thread transitions into pushes, by the
same rules the open app uses for its own notifications (`notifyIfNeeded` in `web/src/store.ts`): a
Bot's main conversation finishing or asking for the user, a side chat asking for the user, and a
routine whose per-routine alert is on. A routine is only ever attributed through T3's own evidence:
the task bound to the conversation, or the `scheduledTaskId` on the newest run's message, joined to
that run in the same projection. A draft a Bot proposes pushes too, naming the Bot and the recipient
but never the message (the snooze it respects is this machine's), under its own tag (`draft:<id>`) so answering the Bot's other requests leaves it
up; settling the draft resolves it. Subagents, snoozed threads and Bots with notifications off stay
quiet. The payload is small and encrypted (a title, a short preview, the Bot or the room it is
about, and a deep link). The stream reconnects to T3 on its own; this does not duplicate the
browser's WebSocket proxy and does not add a T3 schema change. With routine records configured, the
notifier also subscribes to `scheduledTasks.subscribe` (T3 stays the only scheduler); it does not
poll and it never reads a projection for a thread that no routine could own.

Routine alerts are opt-in where they used to be silent. A run in the Bot's chat keeps the Bot's
`Finished`/`Waiting` behaviour; a run in the routine's own conversation or a new thread starts with
all three choices off, so an upgrade does not turn yesterday's quiet routines into a burst. A
dispatch that never started a conversation is reported as `The run could not be dispatched.` only
when the routine's `Failed` choice is on and the owner is unambiguous; it links the task's thread
or the Bot's chat, never a thread the run did not create. A first task snapshot seeds state and
does not replay an old failure. The
memory tidy is one of those own-thread routines: it stays silent unless the user explicitly asks
for its alerts. `GET /api/routine-alerts` returns every record and
`PUT /api/routine-alerts/<task id>` merges `{bot, alerts}`; a record is never deleted from a
partial task snapshot. A store that cannot be parsed fails the request and is left untouched rather
than being replaced by an empty file. The Bot's own chat is proof of ownership; a shared project
with several Bots is ambiguous until the user links the routine from Details. An ambiguous routine
shows in each candidate Bot's Details with `Bot association unavailable` and a link action, and in
nobody's chat.

Browsers require every push to show a notification, and Safari drops a subscription after three
that showed nothing. So `web/src/sw.ts` always shows what it receives, and the gateway is the one
that holds a push back: while a device has a Bot's conversation, a room or another conversation
open and in focus, it says so with `POST /api/push/presence`
(`{endpoint, bot, room, thread}`, repeated every 12 s, forgotten after 30 s or when the page looks
away), and a push about that same thing is not sent to that device. Presence compares one key: a
room wins over a conversation, and a conversation over the Bot's chat. A routine notice carries
its thread, so it is held back only on the device reading that thread (a run in the Bot's chat is
held back by the Bot's view instead); a phone reading the Bot's chat still hears that a different
conversation finished. A report names a room, a conversation or
a Bot; any other value is refused with a 400, and an older page that sends only `bot` keeps
working. A Bot completion keeps the Bot's own tag, so three finished runs leave one notice; a
routine completion uses one tag per routine (`routine:<taskId>`), so one routine cannot replace
another's notice. That per-routine tag is a deliberate grouping: a burst of runs of the same routine
updates one notice instead of stacking, while another routine's notice is untouched. A waiting
request keeps its per-conversation tag so it is never replaced by a completion. A push that needs the user gets one tag per conversation
(`waiting:<slug>:<threadId>`) and deep-links to that thread, so a side chat's request is not
replaced by that Bot's completion or by another side chat. Every Bot push (a completion, a wait, a
room's) shows a Bot's face: its uploaded picture or its drawn avatar from
`/api/bots/<slug>/avatar.png?v=<look>`, and as Android's status-bar badge its white silhouette from
`/badge.png`, or Threebot's own monochrome badge (`/api/push/badge.png`) for a Bot with a photo. A
room has no avatar of its own, so a room push shows the Bot that is waiting or spoke last. A routine
push is titled `<Bot> · <routine>`, so the lock screen says which owner and which routine. The `v`
changes with the look, so no cache keeps an old face. The worker hands the browser these images as
`data:` URLs (from its own `bot-icons-` cache, or fetched once with the session cookie), so Android
never fetches them at display time, when it may be offline or signed out of Access and would draw a
letter. A push also carries small copies of both (`iconData`, `badgeData`, about 2 KB, dropped
first if a message would pass the push services' 4 KB), for a device that has nothing cached and
cannot fetch. Each push also carries an RFC 8030 `Topic`, a hash of the tag, so a device that was
offline receives the latest notice per conversation instead of a burst. Safari ignores the icon,
badge and timestamp, and iOS still stacks notifications because it does not coalesce tags. The page
builds the same options for its own notifications, so the two replace each other. Delivery is best
effort: a reconnect may retry an event, and the tag coalesces the notice; neither the shell stream
nor the history is a durable queue, so this is not an exactly-once guarantee.

When a request is answered, here or on another device (or its thread is archived or removed), the
gateway sends a `resolved` push with the same tag, and so the same topic, after the `waiting` one:
a device that was offline gets the `resolved` push in place of the stale `waiting` one. The worker
handles one tag's pushes in arrival order and closes that notice. Browsers do not let a push leave
nothing behind: Chromium shows its own "updated in the background" notice when no notification and
no window remain, and Firefox spends a quota on such a push. So when nothing else is on screen in
Chromium, and always in Firefox, the answered notice is replaced, silently, by one that says
"Answered". Safari gets no `resolved` push: it revokes a subscription after a few pushes that show
nothing and does not coalesce tags, so a replacement would stack. The page clears what pushes cannot:
it closes a `waiting` notice when that request disappears or its thread is archived or removed, and
on every shell snapshot it closes the ones whose thread no longer waits (and, after the update, the
older per-Bot waiting notices of a Bot that no longer waits).

Settings › Notifications turns push on or off for one device. Off tells the gateway to forget the
endpoint first (so a failed request leaves the browser subscription in place to retry), then drops
the browser subscription, and remembers the choice on the device so a reload or a first message
does not subscribe it again while the browser's permission is still granted.

A tag only replaces notifications inside one client. A browser tab and an installed app, or two
browsers on the same machine, are separate notification surfaces: the web app cannot make one
replace the other, and the server cannot dedupe across browsers because each subscription is
independent. One client per device is a user choice; the notification rules above apply inside
that client.

Pushes are signed with `VAPID_SUBJECT` when set, else `APP_URL`, else the address the browser
subscribed from when that is a real HTTPS address, else `https://threebot.dev`: Apple refuses a
localhost contact, so one is never used. The app asks for permission when the user sends a message
or turns on **Settings ›
Notifications** (Details links to that pane); the pane shows permission, subscription, the device
count, a test notification and the exact failure reason, and the test reaches only the device that
asks. Each Bot keeps its own Notifications switch in Details.

The native iPhone app gets the same pushes through APNs (`server/apns.mts`) when `APNS_KEY_FILE`,
`APNS_KEY_ID`, `APNS_TEAM_ID` and `APNS_BUNDLE_ID` are set. Its device tokens live in `push.json`
beside the Web Push subscriptions, under the same device cap, masking and presence rules, and
`pushStore.send()` fans out to both. The tag, or its hash when it is long or holds more than letters, digits, `-` and `_`, becomes
`apns-collapse-id`,
and a "resolved" push goes as a silent background push the app uses to remove the notice. Both stay
within Apple's 4 KB and carry the `originHash` the app registered with. Apple's `410 Unregistered` and
`400 BadDeviceToken` remove a token. See `mobile/ios/README.md`.

## Keeping up with T3 Code

Threebot reads live conversations from `orchestration.subscribeShell` and uses `orchestration.getArchivedShellSnapshot` for archived threads. A machine and a thread ID together identify a conversation. Attachments, downloads, goals and retries follow that identity. T3 owns command receipts. When the connection drops before a receipt arrives, a retry carries the same command ID.

Open **Settings → Usage** to compare sources, Bots, models and labs for seven or thirty days. Threebot combines the Bot ledger, T3's account summary and provider windows in the gateway. It reads limits from provider configuration on T3 versions that lack a separate limits RPC. **Settings → Models** reuses the same data. Bots read the same provider windows with the read-only `usage_limits` tool (`server/usage-limits-mcp.mts`), without account links, emails or saved secrets. The sidebar can read live provider status without loading account history. **Share card** turns the selected window into a PNG drawn in the browser from lab totals, turns and the cache hit rate only, so no Bot, model or account name and no spend can reach the image.

In a source checkout, run `npm run check:t3` with T3 Code installed. Set `THREEBOT_T3_BIN` to test another CLI. The check creates a disposable T3 server on loopback, reads provider and routine data, and creates a temporary project and empty thread. On T3 Code 0.1.14 and newer, it disables, enables and resets a project skill and checks that other project settings and T3’s global skills stay unchanged. It checks how T3 declines an app sign-in without a live session, transfers a text attachment and verifies that replaying a read receipt returns the same sequence. Synthetic messages stay deferred or queued while the check verifies sender identity, duplicate prevention and handling of missing and deleted threads. It starts no provider turn and signs in to no apps. The weekly **T3 Code compatibility** job runs this check against the official installer. The normal CI fixture covers older responses and disconnected environments.
