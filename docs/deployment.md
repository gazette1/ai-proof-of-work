# Deployment, rollback, and cleanup

Nothing in this repository has been deployed. These are the steps an owner follows for build step 9. Each step that touches Cloudflare requires an authenticated Wrangler session and is the owner's decision.

## Decisions the owner makes before deploying

1. D1 database: create one database per demonstration and record its name and ID in a local `wrangler.jsonc` (copied from `wrangler.jsonc.example`). The ID is not a secret but is kept out of the template.
2. Worker secrets: choose values for `OPERATOR_PASSCODE`, `APPROVER_PASSCODE` (each at least 16 characters, different from each other), and `IP_HASH_KEY` (random, at least 16 characters). Add `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` only if LIVE will be enabled.
3. Model IDs: set `OPENAI_MODEL` and `ANTHROPIC_MODEL` as plain variables to versioned model identifiers.
4. Pricing: add an entry to `config/pricing.json` for each configured model with the provider's published per-million-token prices, the source URL, the verification date, a `validUntil` date, and billable bounds. The committed table is empty, so LIVE stays disabled until this is done.
5. Spending caps: `config/policy.json` sets 100 LIVE provider attempts and USD 5 (5,000,000 micro-USD) per UTC day, and `live.enabled: false`. Confirm or lower these values. Raising a limit is a code change and a redeploy, never a browser action.
6. Provider-side spending alerts: configure them in each provider account. The kernel's caps bound estimated charges under the pinned prices, not the invoice.

## Steps

```text
wrangler d1 create ai-proof-of-work-template
# copy the printed database_id into wrangler.jsonc
wrangler d1 migrations apply ai-proof-of-work-template --remote
wrangler pages secret put OPERATOR_PASSCODE --project-name <project>
wrangler pages secret put APPROVER_PASSCODE --project-name <project>
wrangler pages secret put IP_HASH_KEY --project-name <project>
# only for LIVE:
wrangler pages secret put OPENAI_API_KEY --project-name <project>
wrangler pages secret put ANTHROPIC_API_KEY --project-name <project>
npm run gate
npm run build
wrangler pages deploy dist --project-name <project>
```

Set `LIVE_ENABLED` to `true` only after pricing, caps, and secrets are in place. The API reports `liveAvailable: false` until every startup check passes.

For a route under an existing site, build with `npm run build -- --base-path /demos/<slug>` and set `BASE_PATH` to the same value.

## Smoke test (acceptance test 39)

After deploying, confirm by hand: the page shows the REPLAY banner, the API exposes no keys, one recorded example completes, and the trace table and approval state are visible. Record the result in the demo's `deployment.json`.

## Rollback

Redeploy the previous Pages deployment from the Cloudflare dashboard or with `wrangler pages deployment list` and a redeploy of the earlier commit. The D1 schema has one migration; do not drop tables during rollback. To stop all LIVE spending immediately, set `LIVE_ENABLED` to `false` or delete the provider secrets.

## Cleanup

Expired rows are removed 25 at a time whenever a new visitor session starts. For a larger batch:

```text
node scripts/cleanup-sql.ts --limit 500 > cleanup.sql
wrangler d1 execute ai-proof-of-work-template --remote --file cleanup.sql
```

To retire a demonstration, export the D1 database for audit, delete the Pages project, delete the D1 database, and revoke provider keys used only by it.
