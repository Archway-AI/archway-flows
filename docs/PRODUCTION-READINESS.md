# Production readiness operations guide

> **Status: Developer preview.** Engine invariants, all 10 standalone recipes, 12 public migration corpus fixtures, and 30 built-in connector tools across 9 providers are **Workflow-tested in CI** through mock-backed multi-process verification against controlled loopback servers and local Temporal worker restarts. Complete Gate A live qualification on a Shopify Partners development store and run every operational check in this guide before routing live merchant traffic.

This guide consolidates backup and restore verification, ingress soak testing, credential custody and rotation, worker restart replay safety, container build versus GHCR image choices, and a 30-day controlled merchant pilot checklist.

## 1. PostgreSQL 18 and encrypted blob backup and restore drill

Archway Flows splits durable state across PostgreSQL 18 (`12` `fl_*` tables under `FORCE ROW LEVEL SECURITY`), externalized blobs (`ARCHWAY_FLOWS_BLOB_DIR`), the AES-256-GCM `commerce-mcp` credentials vault, and Temporal persistence.

Run the automated single-host backup regression suite to verify plain and `age`-encrypted dumps, staging-file exclusion, and fail-closed permissions:

```sh
bash deploy/single-host/backup.test.sh
```

Follow the full procedure in [docs/BACKUP-AND-RESTORE.md](BACKUP-AND-RESTORE.md) to run an isolated restore drill before go-live:

1. Provision the dedicated read-only `flows_backup` role (`BYPASSRLS`) from `sql/setup-backup-role.sql`. Never run `pg_dump` as `flows_app`, because `FORCE ROW LEVEL SECURITY` hides every tenant row when `app.org_id` is unset.
2. Execute `deploy/single-host/backup.sh` with `BACKUP_AGE_RECIPIENT` configured so PostgreSQL dumps and blob archives stream through `age` without writing plaintext dumps to disk.
3. Restore the latest `backup-<UTCSTAMP>` directory into a scratch PostgreSQL 18 database and verify three invariants:
   - `FORCE ROW LEVEL SECURITY` remains active across all tenant tables (`pnpm db:privileges:check`).
   - `pnpm run flows list` reads restored flows under an authenticated org token.
   - `fl_flow_versions` immutability triggers reject in-place mutation of pinned workflow snapshots.

## 2. Phase 2 ingress soak and throughput benchmarks

Verify tenant rate-limit isolation, Action Ledger HMAC deduplication, and dispatch latency before deploying:

```sh
node scripts/soak-phase2.mjs
```

`scripts/soak-phase2.mjs` blasts 100 concurrent events for a noisy tenant alongside 10 events for a quiet tenant and 20 Action Ledger approval signals with 20 duplicate replays. The script asserts `429` throttling with `Retry-After` on the noisy tenant, zero throttling on the quiet tenant, zero duplicate workflow signals on replay, and p99 dispatch latency under `50 ms`.

Reproduce isolated sandbox, Rust kernel, and Temporal fair-queue benchmarks on target hardware:

```sh
node scripts/bench/run-all.mjs
```

See [docs/BENCHMARKS.md](BENCHMARKS.md) and [docs/RUNTIME-PERFORMANCE.md](RUNTIME-PERFORMANCE.md) for measured figures (`0.563 ms` warm QuickJS-NG sandbox, `33.55 us` Rust kernel validation, `92.6 ms` quiet-tenant vs `1,053.5 ms` noisy-tenant Temporal fair queue) and methodology.

## 3. Credential custody and rotation

Archway Flows never stores third-party OAuth tokens or API keys in Flows PostgreSQL. Keep all third-party secrets inside the `commerce-mcp` AES-256-GCM vault (or Archway Connect).

### Seal and rotate the sidecar credentials vault

Seal provider credentials from the repository root so `./vault.enc.json` lands where `compose.override.yml` mounts it:

```sh
node packages/commerce-mcp/dist/seal-cli.js --in ./creds.json --out ./vault.enc.json
```

Store `COMMERCE_MCP_MASTER_KEY` separately from `vault.enc.json` in a KMS or secret manager. To rotate credentials or the master key:

1. Generate a new 32-byte key (`openssl rand -hex 32`) or update the provider credentials in a mode-`0600` plaintext JSON input file.
2. Seal a new ciphertext file (`vault.enc.json.next`) with `node packages/commerce-mcp/dist/seal-cli.js`, shred the plaintext input, atomically replace `vault.enc.json`, update `COMMERCE_MCP_MASTER_KEY` in the sidecar environment, and restart `commerce-mcp`.
3. Verify live discovery (`curl -fsS http://127.0.0.1:4105/healthz` and `pnpm run flows discover-tools store-primary --refresh`).

### Shopify 2026 OAuth auto-refresh and webhook secret rotation

- **Shopify Dev Dashboard OAuth (24-hour tokens):** Configure `SHOPIFY_SHOP_DOMAIN`, `SHOPIFY_CLIENT_ID`, and `SHOPIFY_CLIENT_SECRET` inside `vault.enc.json`. `commerce-mcp` exchanges client credentials at `/admin/oauth/access_token`, caches the token until its proactive refresh window, and forces a single token refresh on HTTP `401`.
- **Per-flow signed webhooks:** Mint token-bound webhook endpoints with `pnpm run flows mint-token --kind webhook --secret-ref env:ARCHWAY_FLOWS_WH_<NAME>` rather than a shared global secret. Native signature checks cover Shopify `X-Shopify-Hmac-Sha256`, Loop Returns `X-Loop-Signature`, and Recharge V2 (`X-Recharge-Webhook-Signature` + `X-Recharge-Webhook-Timestamp` via `HMAC-SHA256(clientSecret, "<timestamp>.<rawBody>")`) plus legacy `X-Recharge-Hmac-Sha256` (`SHA-256(clientSecret + rawBody)`).

## 4. Worker restart, pinned versions, and Temporal replay safety

Every `FlowRun` loads its pinned immutable `flow_version_id` snapshot from `fl_flow_versions`. Any replay-visible change to inline execution or blob externalization thresholds must be gated behind a new Temporal patch ID.

Verify replay compatibility against recorded baseline histories before upgrading `flows-worker`:

```sh
cargo test -p flows-worker --test replay_origin_main_compat
```

Verify mid-wait worker kill, version pinning (`v1` stays on `v1` while new runs pick up `v2`), post-wait `shopify_get_order` refresh, and zero Temporal non-determinism errors against a real Temporal server:

```sh
pnpm run demo:durable-recovery
```

When `temporal` CLI and `cargo` are installed, `pnpm run demo:durable-recovery` executes the live Rust Temporal test `merchant_post_wait_refresh_worker_restart_version_pin_e2e`. Pass `--offline` on machines without Temporal to run the deterministic version-pin contract preview. See [docs/OPERATIONS-AUTOSCALING.md](OPERATIONS-AUTOSCALING.md) for worker sizing, PostgreSQL connection pooling, and rolling upgrades.

## 5. Local source builds versus GHCR container images

Self-hosted deployments support two container workflows:

- **Local source build (default, no registry auth required):** `./deploy/single-host/up.sh` and `docker compose -f compose.quickstart.yml up -d --build` build `flows-api`, `flows-worker`, `flows-studio`, and `commerce-mcp` directly from the checked-out repository. Use this path when anonymous GHCR access is not enabled or when deploying pinned local patches.
- **Prebuilt GHCR images (requires `docker login ghcr.io`):** Multi-arch images (`linux/amd64` and `linux/arm64`) are published as `ghcr.io/archway-ai/flows-api`, `ghcr.io/archway-ai/flows-studio`, and `ghcr.io/archway-ai/flows-worker`. These packages currently require authenticated GHCR access until public anonymous visibility is enabled.

## 6. 30-day controlled merchant pilot checklist (Developer preview)

Treat initial live deployments as a controlled single-store pilot rather than an unattended fleet rollout.

### Week 1: Gate A live dev-store qualification

- [ ] Review the 5-step Gate A matrix: `node scripts/qualify-live-shopify.mjs --plan`.
- [ ] Verify dev-store credentials without exposing secrets: `COMMERCE_MCP_MASTER_KEY=... node scripts/qualify-live-shopify.mjs --check-env --vault ./vault.enc.json`.
- [ ] Run read-only live dev-store OAuth and GraphQL `2026-10` verification and archive the redacted receipt: `COMMERCE_MCP_MASTER_KEY=... node scripts/qualify-live-shopify.mjs --confirm-dev-store --vault ./vault.enc.json --out ./qualification-receipt.json`.
- [ ] Complete all 5 Gate A dev-store workflow scenarios from [docs/SHOPIFY-QUICKSTART.md](SHOPIFY-QUICKSTART.md) (spend tiers, duplicate webhook dedupe, fulfillment hold approval and decline, Bogus Gateway test payment capture, and mid-wait worker restart with OAuth refresh).
- [ ] Confirm corpus and matrix parity on the release commit: `FLOWS_REQUIRE_WASM=1 node scripts/verify-migration-corpus.mjs` and `node scripts/generate-compatibility-matrix.mjs --check`.

### Week 2: Workflow import, strict dry-runs, and restore drill

- [ ] Import each target Shopify Flow `.flow` or n8n `.json` workflow and resolve every `manual_review` or placeholder blocker (`SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW`, `SHOPIFY_TRIGGER_APPROXIMATION`, `N8N_UNSUPPORTED_NODE`).
- [ ] Pass `pnpm run flows test <flow.json> --dry-run --strict` (`simulatedDecisionPathVerified: true`, `liveProviderVerified: false`, `executedExternalWrites: 0`) on every pilot workflow.
- [ ] Execute `bash deploy/single-host/backup.test.sh`, `node scripts/soak-phase2.mjs`, and one isolated PostgreSQL + blob restore drill.

### Week 3: Single-store canary with approval gates

- [ ] Enable read-only and idempotent tagging workflows first (`examples/standalone/shopify-webhook-vip-order-tag.flow.json`).
- [ ] Keep non-idempotent financial and fulfillment actions (`shopify_hold_fulfillment_order`, `shopify_capture_payment`, `shopify_cancel_order`) gated behind built-in HMAC-signed approvals (`ARCHWAY_FLOWS_STANDALONE_APPROVALS=1`) or an external Action Ledger (`ACTION_LEDGER_URL`).
- [ ] Confirm single-attempt execution (`max_attempts = 1`) on all non-idempotent actions and review every run trace in Flows Studio (`/runs`).

### Week 4: Steady-state verification and rollback rehearsal

- [ ] Verify nightly `flows-backup.timer` outputs and `SHA256SUMS` manifests across 7 consecutive nights.
- [ ] Confirm 24-hour Shopify Dev Dashboard OAuth token refreshes succeed across at least 3 consecutive daily cycles without manual intervention.
- [ ] Rehearse emergency pause and resume in Flows Studio (confirming webhook URLs and tokens stay intact while new runs halt) and verify `GET /v1/usage` stays within configured org quotas.
