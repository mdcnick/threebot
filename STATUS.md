# ThreeBot migration status

## Snapshot for 2026-12-14

ThreeBot 0.1.55 is healthy on `agents`.
All 12 Agents profiles are active.
Local `main` matches `origin/main`.

See the [project guide](AGENTS.md) for safety rules and focused checks.

## P0 complete

- The Liz voice and SMS receiver matches [PR #4](https://github.com/mdcnick/threebot/pull/4).
  It uses `post` mode and retains 31 historical keys.
  The synthetic fixtures passed.
- Coordinator uses `approval-required` mode. Checks verified 10 tools from `umbrella-main`.
- We made a manual backup and tested a restore in isolation.
  The backup and rollback script are in `/var/backups/threebot-p0-20261214/` on `agents`.
- Nick skipped the website chat cutover. He plans a safer design that does not use T3.

## P1 complete

- The main ThreeBot profile passed a live turn.
- Checks verified 5 MCP servers and local attachments.
- We restored 12 shared skill assignments.
- We created SEO Growth Room and Campaign Room.
- We staged 4 routines and left them disabled.

## Open items

- Skip Composio for now.
- The Perplexity key is invalid.
- The scheduled S3 backup on `agents` covers only `.t3`. It omits `.threebot`.
- The browser profile and push device subscriptions still need setup.
- Keep all 4 routines disabled until cutover.
- Keep OpenMausBot online as a read-only archive. Keep its Field CRM bridge online in read-only mode.

## Nick's decisions

- Use Field CRM as the primary customer system.
- Use only the 12 Agents profiles. Skip desktop-only profiles.
- Keep the OpenMausBot archive read-only until Nick explicitly retires it.
- Keep automatic Hindsight retention off.
