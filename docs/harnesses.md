# Harnesses

Threebot runs each Bot as a T3 thread, so the provider decides how tools reach the model. Codex and
Claude Code read a project MCP file directly. Pi reads one too. Antigravity needs one host-level
stdio bridge because its ACP session only gets T3's own `t3-code` server.

Each harness runs with the provider sign-in you already have, so Bots use your existing plans ([Use your existing Claude, Codex & Gemini subscriptions](existing-subscriptions.md)). To give different Bots different harnesses and fall back across them, see [Route Bots across Claude, Codex, Gemini and local models](multi-provider-fallback.md).

This page documents the difference and the supported setup. It does not require a T3 change: T3
already loads its Antigravity profile's MCP config, and the bridge is a Threebot script.

## Matrix

When T3 Code supports project-scoped MCP settings (`projectSettingsOverrides[projectId].mcpServers`, managed via `server/bot-mcp-t3.mts`), Threebot registers `bot` and `executor` directly in T3 Code's settings — keeping `Authorization` headers in T3's secret store and avoiding dotfile clutter across local and linked machines. On older T3 Code versions, Threebot falls back to project dotfiles automatically.

| Harness | How it loads Threebot tools | Setup |
|---|---|---|
| Codex | T3 project MCP settings (fallback: `.codex/config.toml`) | Automatic, managed by the gateway |
| Claude Code | T3 project MCP settings (fallback: `.mcp.json` + `.claude/settings.json`) | Automatic, managed by the gateway |
| Grok Build / OpenCode / ACP | T3 project MCP settings | Automatic, managed by the gateway |
| Pi | `.pi/mcp.json` (project), after project trust | Automatic, written by the gateway |
| Antigravity | T3 project MCP settings (fallback on older T3: T3's Antigravity profile `mcp_config.json` via the stdio bridge) | Automatic, managed by the gateway |

All harnesses receive the `bot` server: Vault (`vault_*`), Memory (`memory_search`), Routine Progress (`routine_progress_*`), Local Docs (`threebot_docs`), Usage Limits (`usage_limits`), Reviewed Drafts (`threebot_propose_message`), and Projects (`projects_*` when enabled). They also receive `executor` when configured. Memory editing itself needs no MCP tools: the Bot edits its Markdown files, and the snapshot in `AGENTS.md` works in every harness.

Global provider files (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.codex/config.toml`) are not mutated by default; see [SANDBOX.md](SANDBOX.md) for workspace-scoped defaults and `THREEBOT_ALLOW_GLOBAL_CONFIG=1`.

## Skills: what Threebot controls, and what it does not

Skills belong to the harnesses, and each harness reads its own folders. Threebot's part is the Bot's
workspace and the machine-wide shared library; your user-level harness folders are the harness's own
territory, and Threebot does not isolate a Bot from them.

| Scope | Where it lives | Who controls it |
|---|---|---|
| This Bot's skills | `.bot/skills/<slug>/` in the Bot's workspace, projected as real copies into `.agents/skills/` and `.claude/skills/` | Threebot (Details › Skills) |
| Shared library | `.botapp/skills/<slug>/` beside the app settings, turned on per Bot by slug | Threebot (Details › Skills, Settings › Skills) |
| Loose workspace skills | A harness folder in the workspace Threebot did not project (`unmanaged`) | Left alone; `Make available across harnesses` copies one into `.bot/skills/` |
| Global harness skills | Your user-level folders (for example `~/.claude/skills`, `~/.codex/skills`, `~/.pi/agent/skills`) | The harness itself — **not** Threebot |

A global skill in your user-level folders may therefore also be available to every Bot that harness
serves, even if it never appears in the Bot's workspace. Details › Skills says this plainly
("Global harness skills may also be available to this Bot…") rather than claiming per-Bot isolation
it cannot enforce. When a provider reports a skill's scope, Threebot only separates workspace skills
from verified globals when the provider's snapshot for that workspace says so; anything else stays
an unknown-origin provider report, and the globe marker is reserved for verified globals.

### Where a skill comes from

Details › Skills shows skills found on disk alongside the provider’s own reports. Search by skill,
folder or harness. Threebot checks each harness separately. If Claude finds a workspace copy and
Codex finds a different copy in your home folder, you can see both. A file on disk does not guarantee
that a running session has loaded it.

The switch on a **Managed** skill controls Threebot’s copies for this Bot. Turning it off keeps the
original in `.bot/skills/` or the shared library. Files you added separately stay in place, so a
same-named skill may still be available. **Read only** identifies copies Threebot leaves alone,
including skills from your own folders, plugins and the harness itself.

With T3 Code 0.1.14 or newer, you can change inherited skills for a Bot with its own local T3 project.
**Inherit** follows T3 Code's default. **Disable** blocks the skill in new Codex and Claude sessions.
**Enable** lifts a T3-wide block for this project. A provider's own settings may still block the skill.
Running sessions keep their original choices. Threebot only updates that project's
`disabledSkills` setting. It leaves files, other projects and T3-wide settings alone.

The choice covers matching copies by name. T3 Code merges names without regard to case, but the
runtimes can require exact spelling. If two copies disagree on spelling or capitalization, the
row stays read only. Check both the folder name and the name inside `SKILL.md`.

A skill in `.agents/skills` (yours or the Bot's) can be set too, but Codex shares that folder with Pi
and Antigravity, and T3 hands them no skill setting. The choice reaches only Codex, and Claude when it
loads a copy with the same name. The row says so, and Pi and Antigravity keep loading the skill.

These rows stay read only, with the reason shown: Claude plugin skills, a copy only Pi or Antigravity
load (`.pi/…`, `.gemini/…`, Antigravity's own), a name Threebot also manages (use its **Managed**
switch), a skill whose declared name differs from its folder, a Bot whose project is shared with
another Bot, adopted from an existing project or placed on another machine, and older T3 Code. If a
setting was saved before a name's copies changed and its row became read only, the row offers only
**Inherit**, which clears the setting. Threebot saves skill and MCP changes one at a time for each
project. If you also edit the same project in T3 Code at the same moment, one save can overwrite
the other. This builds on the per-Bot effective list and **Managed** switches from #342 by @warhammered.

The shared library is validated exactly like a Bot's own canonical folder (no links, size and depth
limits, valid slugs). A Bot's own `.bot/skills/<slug>/` always wins over a shared copy of the same
slug. If the exact skill folder in a harness folder is a symbolic link, Threebot can replace just
that link with its managed copy (Details › Skills → `Replace symlink`, with a confirmation naming
the path); parent-folder links and Git-tracked paths are never touched, and the link's target is
not changed.

## Pi

For every Bot the gateway writes `.pi/mcp.json` next to `.mcp.json` and `.codex/config.toml`:

```json
{
  "mcpServers": {
    "bot": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:3780/mcp/bot",
      "headers": { "Authorization": "Bearer <per-Bot token>" },
      "description": "Threebot Vault and Projects tools."
    }
  }
}
```

Pi reads project MCP files only after the project is trusted. A Bot folder under a trusted parent
(as in the default `~/.threebot/bots` layout) is enough. If `/mcp` shows the `bot` server as
disabled or the project as untrusted, trust the Bot folder in Pi or its parent, then start a new
thread.

Tools appear as `mcp__bot__*` (Pi may abbreviate them to `mcp_bot_*` in the transcript). The
gateway still checks the per-Bot bearer.

## Antigravity

When T3 Code supports project-scoped MCP settings (`projectSettingsOverrides[projectId].mcpServers`),
T3 injects `bot` (and `executor` when configured) directly into Antigravity ACP sessions just like
Claude Code, Codex, and OpenCode. In that mode the gateway skips adding the `threebot` stdio bridge
to T3's Antigravity profiles and removes any previous Threebot-installed entry from T3-owned regular
profile configs, while leaving `~/.gemini/config/mcp_config.json` intact for standalone Antigravity
CLI. If `~/.gemini/config/mcp_config.json` is symlinked into T3's profile and has `threebot`
installed, the bridge reads `.bot/mcp-t3.json` inside T3 sessions and skips servers T3 already
injects, avoiding duplicate `bot__*` / `executor__*` tools while keeping standalone Antigravity CLI
working.

On older T3 Code without project-scoped MCP settings, Antigravity's ACP `session/new` only receives
T3's `t3-code` server and Antigravity has no per-project MCP file. It loads only
`$GEMINI_HOME/config/mcp_config.json`, and T3 sets `GEMINI_HOME` to a private profile per
Antigravity instance: `~/.t3/userdata/providers/antigravity/<instance>/` (set `T3_STATE_DIR` if
T3's state lives elsewhere). Newer T3 links that profile's `mcp_config.json` to
`~/.gemini/config/mcp_config.json`.

In that fallback mode, the gateway keeps a `threebot` bridge entry in each profile's file whenever
it writes a Bot's MCP config, so Antigravity Bots still get `bot` and `executor` with no setup. A
linked file is written through the link. A missing or empty file is linked to `~/.gemini`'s when
that file exists, as T3 does. The entry holds no token, and Bot deletion needs no cleanup: the
deleted Bot's `.mcp.json` goes with its folder, so the bridge has nothing to serve there.

For a standalone Antigravity outside T3, install the bridge in `~/.gemini` by hand:

```bash
threebot bridge install
threebot bridge status     # config path, bridge path, installed?
threebot bridge uninstall  # removes only the Threebot entry
```

`install` merges the `threebot` entry into any existing MCP servers, keeps a timestamped backup and
writes the file atomically. Use `GEMINI_HOME` when Antigravity uses a non-default home. The manual
equivalent is:

```json
{
  "mcpServers": {
    "threebot": {
      "command": "node",
      "args": ["/absolute/path/to/threebot/server/threebot-mcp-bridge.mjs"]
    }
  }
}
```

New Antigravity threads load it. The bridge:

- reads the Bot's `.mcp.json` from the session's working directory;
- only accepts a directory that also has `.bot/bot.json`, so a normal T3 project does not expose
  its own MCP servers through this bridge;
- exposes each server as `server__tool`, for example `bot__vault_list` or
  `executor__search`;
- forwards the request with that Bot's own bearer and never prints the token.

The bridge is a stdio MCP server, so it is launched by Antigravity itself. It needs Node 22.18 or
newer, the same requirement as the rest of Threebot.

## Security

- The bridge reads the token from the Bot's `.mcp.json`; it never accepts a token from the model.
- A project without `.bot/bot.json` gets an empty tool list, even if it has an `.mcp.json`.
- The Vault checks stay in the gateway. The bridge is transport, not a second implementation.
- The Antigravity file is global to that T3 instance. The entry is a command line, not a per-Bot
  secret. Treat it like any other local MCP configuration.

## Troubleshooting

Run the bridge directly from a Bot folder to see the protocol:

```bash
cd ~/.threebot/bots/<slug>
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"1"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | node /absolute/path/to/threebot/server/threebot-mcp-bridge.mjs
```

It should print one JSON line listing tools such as `bot__vault_list`. If it prints an empty
`tools` list, check that the working directory has both `.mcp.json` and `.bot/bot.json`.

For Pi, `pi mcp list` shows the project server and its tool count. For Antigravity, the host log
under `<profile>/antigravity-acp/log/` shows the MCP servers it preloaded; the tool cache under
`<profile>/antigravity-acp/mcp/threebot/` lists the bridge's tools after a successful load.
