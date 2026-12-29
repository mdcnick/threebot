# Bot Isolation & Sandboxing Guide

**Threebot does not sandbox Bots.** T3 Code starts every Bot's agent as the user it runs as, normally the same user as the gateway. A Bot with `full-access` permissions can read and change whatever that user can, including `~/.threebot/.vault-key`, `~/.threebot/vault.enc` and your home directory.

## `THREEBOT_SANDBOX_MODE` has no effect

Earlier versions of this page described `THREEBOT_SANDBOX_MODE=docker` and `THREEBOT_SANDBOX_MODE=user` as a way to isolate Bots. **They never did.** No version of Threebot has run a Bot in a container or as another user because of `THREEBOT_SANDBOX_MODE`, `THREEBOT_SANDBOX_USER`, `THREEBOT_SANDBOX_IMAGE` or `THREEBOT_SANDBOX_NETWORK`.

If one of them is set, Threebot starts without a sandbox and says so: the gateway log gets a `BOTS ARE NOT SANDBOXED` warning at every start, and `threebot doctor` shows the same warning. Remove the setting from `~/.threebot/.env`. If you relied on it, assume your Bots could read the Vault and your files, and change any secret that matters.

A built-in sandbox is not available today, and no release is promised.

## What limits Bots today

- **Global provider files stay mostly untouched.** Bot instructions and MCP configurations live in each Bot's own workspace directory. Threebot writes to `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` only the short marked block for **Settings → Permissions → Chats can give permissions** (on by default; switching it off removes the block). `THREEBOT_ALLOW_GLOBAL_CONFIG=1` also lets it mark Bot folders as trusted in Codex's global config.
- **Bots get their own MCP tokens.** Each Bot's workspace holds a token that works only for that Bot, instead of the master secret. You can revoke it, but it doesn't expire on its own.
- **Approvals.** With **Settings → Permissions → Approvals** set to **Auto-review**, T3 Code checks actions as they come and can stop to ask you.

These reduce what leaks by accident. None of them stops a `full-access` Bot from reading a file its user can read.

## What does isolate Bots

You set these up yourself, outside Threebot:

- **Give Threebot its own computer or virtual machine.** Bots there can't reach your personal files. They can still read that machine's own Vault, so keep only the secrets those Bots need in it.
- **Run everything in the container from [`deploy/docker/`](https://github.com/swk-tools/threebot/tree/main/deploy/docker).** Threebot, T3 Code and the Bots run together in one container as an unprivileged user, with all capabilities dropped. This keeps Bots away from the host's files. It does **not** keep them away from the Vault: the Vault key is in the same container, owned by the same user. See [Self-hosting](self-hosting.md).
- **Limit the credentials.** Sign tools in with accounts and tokens that can only do what the Bot should do. That holds even if a Bot is tricked.
