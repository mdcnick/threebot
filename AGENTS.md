# ThreeBot project guide

This repository owns the ThreeBot chat clients and the Node.js gateway.
The gateway connects the clients to T3 Code.
It manages bot profiles, rooms, routines, and local data.

Read the [migration status](STATUS.md) before you change an integration.

## References

- [Architecture](docs/architecture.md) describes the clients, gateway, and T3 backend.
- [MCP](docs/mcp.md) describes tool access.
- [Routines](docs/routines.md) explains how to schedule tasks.
- [External memory](docs/external-memory.md) covers memory providers.
- [Architecture audit](ARCHITECTURE-AUDIT.md) lists risks and recommendations.

## Focused checks

Run the type check from the repository root.

```sh
cd server && npm run typecheck
```

Run the relevant tests from `server/`. These examples check MCP icons and routine progress.

```sh
node --test mcp-icons.test.mts
node --test routine-progress.test.mts
```

## Live deployment

Coolify runs ThreeBot in Docker on the remote host `agents`.
Use https://agents.tailb3fb7.ts.net:8446/ only through Tailscale.
ThreeBot stores persistent data in `/home/nick/.threebot`.
The T3 backend uses `/home/nick/.t3`.

## Safety rules

- Keep Coordinator and Website Greeter in `ask` mode with `approval-required` access.
- Get approval before you send a live SMS to a customer, call a customer, or publish a live post.
- Never expose internal services outside Tailscale.
- Keep OpenMausBot and its Field CRM bridge online as a read-only archive until Nick explicitly retires them.
