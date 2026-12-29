# Migrate from Hermes Agent

Move a [Hermes Agent](https://github.com/NousResearch/hermes-agent) setup (`~/.hermes` and every `~/.hermes/profiles/<name>` profile) into Threebot without losing its soul, memory or skills, while leaving secret files behind. Written so a person, a Threebot Bot, your existing Hermes agent, or Claude / Codex can run it end to end.

Human-friendly overview: [threebot.dev/hermes](https://threebot.dev/hermes/).

## Rules for agents running this migration

Follow these on every step. They are not optional.

1. **Never print, copy or summarize secrets.** Do not `cat`, `grep`, `head`, upload or paste `.env`, `.env.*`, `auth.json`, `credentials*`, `*.key`, `*.pem`, `state.db`, `*.db`, `*.sqlite*`, or the values under `config.yaml` (`api_key`, `token`, `headers`, `env`, `Authorization`). List key **names** only (for example `cut -d= -f1 .env`).
2. **Never write a secret** into `AGENTS.md`, `MEMORY.md`, `shared-memory.md`, a skill, a routine prompt, a commit, or chat. Secrets go to the **Threebot Vault** through `request_secret`.
3. **Read-only on Hermes.** Do not edit, move or delete anything under `~/.hermes`. Keep Hermes running until the user confirms the Threebot Bots work.
4. **Never edit inside the managed block** of a Bot's `AGENTS.md` (`<!-- bot:managed:start -->` … `<!-- bot:managed:end -->`). Add instructions above it, or in the Bot's **Instructions** tab.
5. **Preview before writing.** Show the user what will be created (Bots, memory files, skills, routines, MCP servers) and get a yes before creating anything.

## Concept & file mapping

| Hermes Agent | Threebot | How it moves |
|---|---|---|
| `~/.hermes/` (default agent) | One Bot (named "Hermes" unless `IDENTITY.md` names it) | Built-in importer, or create the Bot yourself |
| `~/.hermes/profiles/<name>/` | One Bot per profile (named after the profile) | Built-in importer imports every profile it finds |
| `SOUL.md` (+ `IDENTITY.md`, `PERSONA.md`) | The Bot's instructions in its `AGENTS.md`, above the managed block | Importer: automatic |
| `memories/MEMORY.md` (or a root `MEMORY.md` on older Hermes) | `memory/MEMORY.md` | Importer: automatic, each file once |
| `memories/USER.md` (or a root `USER.md`) | `memory/notes/USER.md` for that Bot; facts every Bot needs go in `~/.threebot/bots/.botapp/shared-memory.md` | Importer copies it per Bot; move shared facts by hand |
| `memories/*.md`, `memory/*.md` | `memory/notes/<name>.md` | Importer: automatic |
| `skills/<name>/SKILL.md`, `skills/<category>/<name>/SKILL.md` (agentskills.io format) and the files beside them (`references/`, `scripts/`, `templates/`, …) | `.bot/skills/<name>/` whole — `SKILL.md` and its files — projected to Claude, Codex, Antigravity and Pi | Importer copies the folder: text, code and config files only, with secrets, links, `__pycache__`, `node_modules` and binaries left out; a name used in two categories gets the category as a prefix |
| `cron/jobs.json` | Routines (`schedule_task`), in **Bot Details → Routines** | Agent-driven (Path B, step 6) |
| `config.yaml` → `mcp_servers` | **Settings → Apps** (Browse, or **Add custom MCP…**) | Agent-driven (Path B, step 7) |
| `.env`, `auth.json`, tokens in `config.yaml` | **Threebot Vault** (**Settings → Vault**), or the MCP server's own sign-in | Never copied. The user re-enters what is still needed |
| Telegram, Discord, Slack and other gateways | The Threebot phone and desktop app (installable PWA) with push notifications | Install the PWA; keep the Hermes gateway running while you switch |
| Hermes as a runtime | Optional: Hermes still runs under T3 Code as an ACP agent (`hermes acp`) | Nothing to migrate; see [Harnesses](harnesses.md) |

What the importer never reads: `.env`, `auth.json`, `config.yaml`, `state.db` and other databases, `cron/`, `sessions/`, `logs/`, `cache/`, and any file whose name looks like it holds a secret. Linked files and folders are skipped, never followed.

## Path A: one-click import in the app

Use this when Threebot runs on the same machine (and user account) as Hermes.

1. Open Threebot, then **Settings → Bots → Import from agents**, or **New Bot → Import from agents** (it is also in **Settings → Apps → More (⋯) → Import from agents**, and on first run in the setup wizard as **Import from existing agents**).
2. From **Settings → Bots** or **New Bot**, the dialog opens straight on the **Hermes** tab. It looks in `~/.hermes` by default; type another folder (for example `~/.hermes/profiles/coder`, or a copy of a Hermes home) and press **Look**.
3. Check the preview: one row per Bot (the default agent and each profile) with its instructions, memory file count and skill count, and a **Skipped** list that names anything left out and why (a secret, a link, too large, over the import limit). **Choose content** unfolds a Bot to show every skill with its description and how many files come beside it (`+5 files`), and every memory file with a plain-text **Preview** of its first lines. A search box appears for a Bot with ten skills or more; it only filters what you see and never changes what is selected.
4. When more than one Bot is found, every Bot starts unticked so you pick the ones you want (use **Select all** to bring them all over, or unfold a Bot and tailor its skills and memory — customizing a Bot selects it automatically). When only one Bot is found, it starts ticked. **Clear all** keeps nothing from a section until you tick what you want, **Select all** takes everything again, and **Restore all content** puts a Bot back to importing all of it. A Bot left with only its instructions still imports as **Instructions only**; one with no instructions and nothing selected is held back with **Nothing selected to import for this Bot** until you choose something or untick the Bot. Press **Import**. Each Bot opens as its own T3 Code thread.
5. On the completion screen, press **Open Bot** to jump straight into a newly imported Bot, and follow the **What's next** checklist (model and routines in Bot Details, **Open Apps** for MCP servers, **Open Vault** for secrets, and steps 6–9 of Path B below). The importer does not touch those.

Limits: up to 50 Bots, 400 files and 4 MB per preview or import, 256 KB per file, and 1,024 characters of preview text per memory file. The folder must be inside the home folder of the user running Threebot. When you import, the limit applies only to the Bots you select — so if the preview says it reached the import limit, untick the Bots you don't need right now and import in batches (or point the importer at a single profile folder, `~/.hermes/profiles/<name>`). What you leave out on purpose is never charged to the budget nor reported as skipped: the importer discovers every entry again, checks its key, and only reads the ones you kept. When the shared preview itself was cut short, the row says **This preview is incomplete** and **Load this Bot's content** re-reads just that Bot with the whole budget, keeping the choices you already made for the others. On completion, the dialog reports what was imported, what was skipped and how many entries you left out, per Bot. Importing never overwrites a Bot; it makes new ones.

## Path B: agent-driven migration (local, NAS or Docker)

A checklist any agent can run, in order. `HERMES` below is the Hermes home: `~/.hermes`, or `$HERMES_HOME` if set. In Docker it is the volume mounted as the Hermes home.

### 1. Inspect, without reading secrets

```sh
HERMES="${HERMES_HOME:-$HOME/.hermes}"
ls -la "$HERMES"
ls "$HERMES/profiles" 2>/dev/null
for home in "$HERMES" "$HERMES"/profiles/*/; do
  echo "== $home"
  ls "$home" | grep -E '^(SOUL|IDENTITY|PERSONA|MEMORY|USER)\.md$|^(memories|memory|skills|cron)$'
  find "$home/skills" -name SKILL.md -maxdepth 3 2>/dev/null | wc -l
done
# Secret names only, never values:
cut -d= -f1 "$HERMES/.env" 2>/dev/null | grep -v '^#'
```

Report to the user: which homes (default + profiles) exist, which have `SOUL.md`, memory and skills, and which key **names** exist in `.env`.

### 2. Make the files reachable

- **Same machine as Threebot:** nothing to do.
- **NAS, server or Docker volume:** copy the Hermes home into the Threebot user's home folder **without secrets**, then point the importer at the copy:

```sh
rsync -a --exclude '.env*' --exclude 'auth.json' --exclude '*.db' --exclude '*.db-*' \
  --exclude '*.sqlite*' --exclude 'credentials*' --exclude '*.key' --exclude '*.pem' \
  --exclude 'config.yaml*' --exclude 'sessions/' --exclude 'logs/' --exclude 'cache/' \
  "$HERMES/" "$HOME/hermes-import/"
```

### 3. Import the Bots

Preferred: ask the user to run **Path A** on `~/.hermes` (or `~/hermes-import`). The importer previews first, deduplicates memory and never reads secrets.

Without the app (for example from a script), use the gateway API on the Threebot machine. It needs a signed-in session, so the app is usually easier:

```http
POST /api/import/workspace/preview   {"source": "hermes", "root": "~/.hermes"}
POST /api/import/workspace/preview   {"source": "hermes", "root": "~/.hermes", "keys": ["profiles/coder"]}
POST /api/import/workspace           {"source": "hermes", "root": "~/.hermes", "keys": [".", "profiles/coder"]}
```

`keys` are the `key` values from the preview: `.` is the default agent, `profiles/<name>` each profile. Passing `keys` to the preview re-reads only those Bots with the whole budget (what **Load this Bot's content** uses).

To import only part of a Bot, add `selections`. Each entry names a Bot and, per category, the opaque `key` values the preview returned for its skills and memory files: `{"mode": "all", "exclude": [...]}` keeps everything except those keys, and `{"mode": "only", "include": [...]}` keeps just those (an empty `include` keeps nothing). Omitting `selections` imports every Bot whole, as before.

```json
{"source": "hermes", "root": "~/.hermes", "keys": ["profiles/coder"],
 "selections": [{"botKey": "profiles/coder",
                 "skills": {"mode": "all", "exclude": ["s_…"]},
                 "memory": {"mode": "only", "include": ["m_…"]}}]}
```

The importer never turns a key into a path: it reads the folder again, computes each entry's key and compares. A key that is no longer there answers `409 Conflict` before any Bot is created, so refresh the preview and choose again.

### 4. Port anything the importer left out

For each Bot, compare against its Hermes home and fix by hand only what is missing:

- **Instructions:** `SOUL.md` text belongs in the Bot's `AGENTS.md` **above** `<!-- bot:managed:start -->` (the Instructions tab writes it there). Very long souls land in `memory/notes/imported-instructions.md`; keep them there or trim them into `AGENTS.md`.
- **Memory:** Hermes separates entries with `§`. That's fine to keep. Put facts every Bot needs (the user's name, timezone, key people) in `~/.threebot/bots/.botapp/shared-memory.md` once, instead of in every Bot.
- **Skills:** a whole skill folder comes over — `SKILL.md` plus the text, code and configuration files beside it (`references/`, `scripts/`, `templates/`, `assets/*.svg`, …) — and Threebot projects that folder to every harness. These are left behind on purpose: secrets and anything whose name looks like one, links, binaries and images, `__pycache__`, `node_modules`, dotfiles and temporary files, and paths deeper than 8 folders. Copy those by hand into `.bot/skills/<name>/` if a skill needs one. The caps are the same the projection enforces: 50 files and 2 MB per skill, and the import as a whole stops at 400 files and 4 MB, so a big Hermes home may need importing a profile at a time. When a skill holds more files than the cap allows, the files its `SKILL.md` mentions (by path or by file name) are the ones that come over first.

### 5. Ask for secrets the right way

For every key name from step 1 that a Bot still needs (model keys are usually **not** needed: Threebot runs on the subscriptions T3 Code is signed into):

- Call `request_secret` with `delivery: "file"` and a clear label (`"GitHub token for the coder Bot"`), then save it with `vault_save_login` (set it as an API token if a Bot must read it later with `vault_secret_file`).
- Or ask the user to add it in **Settings → Vault**.
- Never ask for the value in chat, and never read it from `.env`.

### 6. Recreate cron jobs as Routines

Read `"$HERMES/cron/jobs.json"` (and each profile's `cron/jobs.json`). For each job in `jobs`:

| Hermes field | Routine |
|---|---|
| `name` | Routine name |
| `prompt` (+ `skills`) | Routine prompt; mention the skills by name so the Bot loads them |
| `schedule` / `schedule_display` (`kind: "cron"` with an expression, `kind: "interval"` with `minutes`, or a one-shot time) | The same timing, in the user's timezone (**Settings → Timezone**) |
| `enabled: false` / `paused_at` | Create it paused, or skip it and tell the user |
| `deliver` (Telegram, Discord, …) | Threebot push notifications; end quiet runs with `(pass)` so they don't notify |
| `model` / `provider` | The Bot's model, or a Fallback Model Chain |
| `script` / `no_agent` | A Zero-Token Gate Script (see [Routines](routines.md)) |

Create each one from the Bot that owns it (the default agent's jobs on the "Hermes" Bot, a profile's on that profile's Bot) with `schedule_task`, or ask the Bot in chat: *"Every weekday at 8:30, check my inbox and summarize anything urgent."* Before you finish, pause the Hermes job too (`hermes cron pause <id>`, or `hermes -p <profile> cron pause <id>` for a profile), with the user's OK, so the work doesn't run twice.

### 7. Move MCP servers

From `config.yaml` → `mcp_servers`, read only the **shape** of each server (name, `url` or `command`/`args`, whether it uses `auth: oauth`), never header or env values:

- If it is in **Settings → Apps → Browse** (GitHub, Linear, Notion, Slack, …), connect it there and sign in.
- Otherwise use **Add custom MCP…**: same URL, or same command and arguments. Enter tokens in the form (they are stored as T3 secrets) or ask with `request_secret`.
- OAuth servers: sign in again from Threebot. Hermes' `mcp-tokens/` are not portable.

### 8. Messaging channels

Threebot doesn't run Telegram or Discord bots. Install the Threebot app on your phone ([iOS](mobile-ios.md), [Android](mobile-android.md)) and turn on push. Keep the Hermes gateway running until you no longer need it there.

### 9. Verify, then report

- Each Bot opens and answers "Who are you and what do you remember about me?" from its soul and memory.
- **Bot Details → Skills** lists the imported skills; **Bot Details → Routines** lists the routines with the right schedules.
- **Settings → Apps** shows the MCP servers connected.
- `grep -rIl -E 'sk-[A-Za-z0-9]|ghp_|xox[bp]-|AKIA' ~/.threebot/bots` finds nothing new.
- Tell the user what moved, what was skipped and why, and which Hermes jobs are now paused.

## Copy-paste prompt for your Hermes agent

```text
Migrate this Hermes Agent setup to Threebot. Follow https://threebot.dev/docs/migrate-from-hermes/ exactly
(or https://threebot.dev/llms-full.txt). Cover ~/.hermes and every ~/.hermes/profiles/<name>: SOUL.md,
memories (MEMORY.md, USER.md), skills, cron jobs -> Threebot Routines, and mcp_servers -> Settings -> Apps.
Never print, copy or summarize .env, auth.json, state.db or tokens in config.yaml; list key names only and
have me re-enter any I still need into the Threebot Vault. Don't change anything under ~/.hermes. Show me
the plan and wait for my OK before creating Bots, routines or MCP servers, then verify and report back.
```

## Copy-paste prompt for a Threebot Bot

```text
I'm moving from Hermes Agent. Read the "migrate-from-hermes" guide with threebot_docs and follow Path B.
Start with step 1 (inspect ~/.hermes and ~/.hermes/profiles without reading .env), show me what you found,
and wait for my OK before importing, creating routines, or adding MCP servers. Ask me for any secret with
request_secret so it goes to the Vault, never in chat.
```

## Troubleshooting

- **"Import only from folders in your home folder."** The importer reads only under the home folder of the user running Threebot. Copy the Hermes home there first (Path B, step 2).
- **A profile is missing from the preview.** It had no `SOUL.md`, memory or skills, or it is a link (links are never followed). Check the **Skipped** list.
- **"over the import limit".** A preview reads every profile in the folder, so large setups can hit the limit during preview. When you click **Import**, the limit applies only to the Bots you checked: untick the rest and import in smaller batches (or point the importer directly at `~/.hermes/profiles/<name>`).
- **The importer isn't in the menu.** In **Settings → Apps** and **New Bot**, it is hidden when a paired remote machine is selected — switch back to this machine (where `~/.hermes` lives) or open **Settings → Bots → Import from agents**.
