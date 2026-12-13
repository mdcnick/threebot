# Liz handoff on agents

Liz checks the exact receiver URL. Its outbox also binds each job to the URL, secret, and activation time. Keep the Docker alias and both paths. Only the receiver changes.

The receiver accepts each channel's bearer token and sends the original key to the Coordinator webhook. Threebot stores the receipt and queues a turn. The post mode omits the internal run ID. Liz expects its own delivery ID and requires `runId: "post"` only for duplicate receipts.

## Deployment

1. Check that the internal handoff network includes the free address 172.30.0.10. Keep the gateway on threebot-private.
2. Copy this directory to /opt/threebot-liz on agents. Restrict access to the deployment directory.
3. Create a private receiver.env with LIZ_HANDOFF_VOICE_WEBHOOK_SECRET and LIZ_HANDOFF_SMS_WEBHOOK_SECRET from Liz and THREEBOT_WEBHOOK_TOKEN from Threebot. Use raw values. Refresh the file and recreate the receiver after credential changes.
4. Check for pending Liz jobs. Remove the old Caddy receiver from the network before you assign its alias.
5. Save the accepted Liz keys from the old webhook delivery log as a JSON string array in history.json. Give UID 1000 read access. Preserve this snapshot across deployments.
6. Run `docker compose up -d`. Check that both paths return 401 from Liz without credentials. Do not send test leads.

For rollback, remove the new receiver before you restore the old Caddy receiver. Reconcile any new deliveries first. The two systems use separate receipt stores.
