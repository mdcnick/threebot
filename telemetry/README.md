# Usage-stats collector

A Cloudflare Worker with one D1 database that receives Threebot's opt-in usage pings ([PRIVACY.md](../PRIVACY.md)). Deployed at `https://stats.swk.tools` (by hand, not by CI).

- `POST /v1/ping`: validates the ping against schema 1 ([`src/schema.ts`](src/schema.ts)), rebuilds it from known fields only, and stores one ping per install ID per UTC day (later ones get `429`). It reads no IP address, user agent or other header, and `observability` is off in `wrangler.toml` so Cloudflare keeps no request logs for it.
- `GET /v1/stats?days=30`: installs per day, installs by version, installs by OS (`installsByOs`), installs by install type (`installsByInstallType`), and tokens by model per day. Needs `Authorization: Bearer <STATS_TOKEN>`; without the secret set it answers 404.
- `GET /v1/public`: the public aggregate that [threebot.dev/stats/](https://threebot.dev/stats/) shows. No token needed; answers with `cache-control: public, max-age=900` and `access-control-allow-origin: https://threebot.dev`. The site's deploy (`.github/workflows/landing.yml`, every 4 hours) copies it to `https://threebot.dev/stats/data.json`, so browsers never call the collector. It covers the last 90 days and publishes only:
  - `days`: per UTC day, `tokens` (input + output), `output` and `turns` summed per AI lab: `Anthropic`, `OpenAI`, `Google`, `Z.ai (GLM)`, `DeepSeek` and `xAI / Other` (every other model). Model ids are grouped server-side by `labOf` in [`src/worker.ts`](src/worker.ts).
  - `platformDays`: per UTC day, the share of installs on macOS, Linux and Windows and on x64 and arm64, as percentages with two decimals that add up to 100 (other systems are left out of both).
  - Never install IDs, install counts, model ids or versions. Only complete UTC days are included (the day in progress is left out, so snapshots can't be subtracted to isolate one ping). A day that fewer than 3 installs reported usage for (rows with no turns or tokens don't count) is left out of `days`, and a day with fewer than 3 installs on a named OS or architecture is left out of `platformDays` (`PUBLIC_MIN_INSTALLS`). The threshold is per day, not per lab: the six lab groups are coarse, so a lab's sum on a day can come from a single install.
- [`queries.sql`](queries.sql): the same and more for `wrangler d1 execute`.

## Deploy

```sh
cd telemetry
npx wrangler login
npx wrangler d1 create threebot-telemetry          # put the database_id in wrangler.toml
npx wrangler d1 execute threebot-telemetry --remote --file schema.sql
npx wrangler secret put STATS_TOKEN                # any long random string
npx wrangler deploy                                # prints https://threebot-telemetry.<account>.workers.dev
```

### Upgrading an existing D1 database

Before deploying the `installType` collector update onto an existing D1 database, add the nullable column first:

```sh
cd telemetry
npx wrangler d1 execute threebot-telemetry --remote --command "ALTER TABLE pings ADD COLUMN install_type TEXT;"
npx wrangler deploy
```

To use your own domain, add a route in `wrangler.toml` (for example `routes = [{ pattern = "stats.example.com", custom_domain = true }]`).

Then set `TELEMETRY_ENDPOINT` in [`server/telemetry.mts`](../server/telemetry.mts) to `https://<host>/v1/ping` and release. Until it is set, Threebot sends nothing even when a user turns stats on. To try a collector without a release, run a gateway with `THREEBOT_TELEMETRY_URL=https://<host>/v1/ping`.

Retention: a daily Cron Trigger (`scheduled` in `src/worker.ts`) deletes rows older than 400 days. The two `DELETE` statements at the end of `queries.sql` do the same by hand.

## Test

`npm run check` at the repo root runs `test/worker.test.ts` (validation, the Worker against the real `schema.sql` on `node:sqlite`, the stats and public endpoints and every query in `queries.sql`) and type-checks the Worker.
