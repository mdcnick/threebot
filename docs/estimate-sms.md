# Private estimate SMS

ThreeBot runs a separate Compose service on Agents. It uses the ThreeBot image and the private Docker network `fieldcrm-integrations-private`.
Only the service binds port 3791 on its private address. Do not publish the port.

Field CRM checks consent and approval. It checks acceptance before payment.
It sends the approved text unchanged to `POST http://threebot-estimates:3791/api/crm/estimate-sms`.
Use a dedicated Bearer token and JSON with four fields.

- `to` uses E.164.
- `purpose` is `estimate` or `estimate_payment`.
- `body` contains one HTTPS link. Separate the link from the text with whitespace.
  Use `hooks.berniesheating.com/estimate/` with a 43-character base64url token or a full `www.paypal.com` link, respectively.
- `idempotencyKey` identifies one approved event. Reuse the same key and payload for retries.

Append `/dry-run` to check authentication and input without dispatch.
A successful dispatch returns `ok` and `providerMessageId`.
ThreeBot stores the request digest, key, Liz UUID, suppression flag, and receipt in SQLite.
It returns the same receipt for an exact retry.
Stop on HTTP 409. If delivery is uncertain, check Liz with the stored UUID before any new attempt.
Never use a new key to bypass suppression or an uncertain result.

## Deployment

Use a private directory for UID 1000. Keep the following files outside Git.

1. Set `THREEBOT_IMAGE` in `.env` to the deployed ThreeBot image.
2. Install the dedicated CRM token and the Liz service token as `crm.token` and `liz.token` with mode 0600.
3. Keep the persistent `data` directory with mode 0700. Preserve its contents across releases.
4. Copy the two runtime modules from `server/estimate-*.mts` into `server/`. Exclude tests.
5. Copy `deploy/threebot-estimates.yml` to `compose.yml`.
6. Run `docker compose up -d --force-recreate --wait`.
7. Check both purposes with authenticated dry runs. Check that an unauthenticated request returns 401.

The service calls only Liz. It does not grant any bot access to Sinch.
