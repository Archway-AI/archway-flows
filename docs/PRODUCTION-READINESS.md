# Production readiness operations guide

> **Status: Developer preview.** Engine invariants, all 10 standalone recipes, and 30 built-in connector tools across 9 providers are **Workflow-tested in CI** through mock-backed multi-process verification against controlled loopback servers and local Temporal worker restarts. Separately, the 12 public migration corpus fixtures are verified in CI by `FLOWS_REQUIRE_WASM=1 node scripts/verify-migration-corpus.mjs` (**9 strict simulated dry-runs with 0 external writes + 3 expected activation blockers**). Complete Gate A live qualification on a Shopify Partners development store and run every operational check in this guide before routing live merchant traffic.

This guide consolidates backup and restore verification, ingress soak testing, credential custody and rotation, worker restart replay safety, container build versus GHCR image choices, and a Gate D 30-day controlled live production soak checklist.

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

Archway Flows never stores third-party OAuth tokens or API keys in Flows PostgreSQL or Flow JSON definitions. In standalone OSS deployments, third-party credentials live exclusively in the external `packages/commerce-mcp` AES-256-GCM sidecar vault (and are transiently loaded in-memory by the ephemeral qualification harness `scripts/qualify-live-shopify.mjs` when explicitly invoked); in paired estate deployments, credentials live in Archway Connect (`mcp-server`) or Archway Console.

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

Verify mid-wait graceful worker shutdown and restart (`worker1.shutdown()` -> `worker2`), version pinning (`v1` stays on `v1` while new runs pick up `v2`), post-wait `shopify_get_order` refresh, and zero Temporal non-determinism errors against a real Temporal server and `commerce-mcp-mock` (note that Stage 1 imports the 48-hour Shopify `.flow` fixture while Stage 2 runs a distinct 4-second Temporal restart/replay test; unplanned `SIGKILL` crash recovery requires an independent process-termination test):

```sh
pnpm run demo:durable-recovery
```

When `temporal` CLI and `cargo` are installed, `pnpm run demo:durable-recovery` executes the live Rust Temporal test `merchant_post_wait_refresh_worker_restart_version_pin_e2e`. Pass `--offline` on machines without Temporal to run the deterministic version-pin contract preview. See [docs/OPERATIONS-AUTOSCALING.md](OPERATIONS-AUTOSCALING.md) for worker sizing, PostgreSQL connection pooling, and rolling upgrades.

## 5. Prebuilt GHCR container images versus local source builds

Self-hosted Docker deployments support three explicit modes via `./deploy/single-host/up.sh` (using canonical [`docker-compose.prebuilt.yml`](../docker-compose.prebuilt.yml), with `compose.ghcr.yml` as a thin `include:` compatibility alias, and [`compose.quickstart.yml`](../compose.quickstart.yml) for local builds):

- **Auto-probe default (`./deploy/single-host/up.sh`):** Probes whether prebuilt multi-arch (`linux/amd64` and `linux/arm64`) GHCR images for the selected tag (`FLOWS_IMAGE_TAG` / `ARCHWAY_FLOWS_IMAGE_TAG`, defaulting to `edge` — the rolling 5-image `main` channel; also supports `v0.2.0+` / `latest` once a stable 5-image release tag is cut, and `sha-<40-hex>` main commit builds) are pullable. When available, pulls via `docker-compose.prebuilt.yml` and starts with `--no-build`; falls back to local `--build` (`compose.quickstart.yml`) only if manifest inspection or image pull fails. Once images pull cleanly, any startup or migration failure exits non-zero immediately with container log hints rather than silently falling back to a local build.
- **Explicit prebuilt GHCR pull (`./deploy/single-host/up.sh --prebuilt [--tag <tag>]`):** Pulls all five published multi-arch targets (`ghcr.io/archway-ai/flows-api`, `flows-studio`, `flows-worker`, `flows-commerce-mcp`, and optional `flows-agent-worker` under `--profile agents`) via `docker-compose.prebuilt.yml`. Note that `v0.1.0` predates `flows-commerce-mcp` and `flows-agent-worker`, so prebuilt pulls require a 5-image tag (`edge`, `latest`, `v0.2.0+`, or `sha-<40-hex>`). If GHCR visibility requires authentication on your host, run `docker login ghcr.io` first.
- **Explicit local source build (`./deploy/single-host/up.sh --build` or `docker compose -f compose.quickstart.yml up -d --build`):** Builds all containers directly from the checked-out repository with zero registry dependency. Use this path for air-gapped hosts or pinned local patches.

## 6. Gate D controlled merchant pilot and 30-day live production soak (Developer preview)

Treat initial live deployments as a controlled single-store pilot rather than an unattended fleet rollout. **The 30-day production soak clock starts only after Weeks 1–2 pre-production qualification and readiness preparation are complete and controlled live production traffic is enabled.**

### Pre-production Week 1: Gate A live dev-store qualification

- [ ] Review the 6-step Gate A matrix: `node scripts/qualify-live-shopify.mjs --plan`.
- [ ] Verify dev-store credentials without exposing secrets: `COMMERCE_MCP_MASTER_KEY=... node scripts/qualify-live-shopify.mjs --check-env --vault ./vault.enc.json`.
- [ ] Run the read-only live dev-store prerequisite check and archive the redacted receipt (`qualificationScope: "connectivity_and_read_only_prerequisite"`, `gateAComplete: false`): `COMMERCE_MCP_MASTER_KEY=... node scripts/qualify-live-shopify.mjs --confirm-dev-store --vault ./vault.enc.json --out ./qualification-receipt.json`. Confirm `providerEndpointKind: "official_shopify_domain"` and `orderReadCheck.status: "passed"`.
- [ ] Complete all 6 Gate A dev-store workflow scenarios from [docs/SHOPIFY-QUICKSTART.md](SHOPIFY-QUICKSTART.md): exact spend-tier boundaries (`$199.99` standard, `$200.00` gold, `$499.99` gold, `$500.00` platinum `>= $500.00`), duplicate webhook dedupe, fulfillment hold approval and decline, Bogus Gateway test payment capture, mid-wait worker restart with 24-hour OAuth refresh, and payment settlement uncertainty (`status: "reconciliation_required"` surfacing immediately in Flows Studio `/runs` Reconciliation Queue without manually opening the run).
- [ ] Confirm corpus and matrix parity on the release commit: `FLOWS_REQUIRE_WASM=1 node scripts/verify-migration-corpus.mjs` (9 strict simulated dry-runs + 3 expected activation blockers) and `node scripts/generate-compatibility-matrix.mjs --check`.

### Pre-production Week 2: Workflow import, strict dry-runs, and restore drill

- [ ] Import each target Shopify Flow `.flow` or n8n `.json` workflow and resolve every `manual_review` or placeholder blocker (`SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW`, `SHOPIFY_TRIGGER_APPROXIMATION`, `N8N_UNSUPPORTED_NODE`).
- [ ] Pass `pnpm run flows test <flow.json> --dry-run --strict` (`simulatedDecisionPathVerified: true`, `liveProviderVerified: false`, `executedExternalWrites: 0`) on every pilot workflow.
- [ ] Execute `bash deploy/single-host/backup.test.sh`, `node scripts/soak-phase2.mjs`, and one isolated PostgreSQL + blob restore drill.

### Production soak (Days 1–30 after production enablement): 30 consecutive days of controlled live operation

Start with read-only and idempotent tagging workflows (`examples/standalone/shopify-webhook-vip-order-tag.flow.json`), keep non-idempotent financial and fulfillment actions (`shopify_hold_fulfillment_order`, `shopify_capture_payment`, `shopify_cancel_order`) gated behind built-in HMAC-signed approvals (`ARCHWAY_FLOWS_STANDALONE_APPROVALS=1`) or an external Action Ledger (`ACTION_LEDGER_URL`) under `max_attempts = 1`, and verify all 10 operational acceptance criteria across **30 consecutive days of controlled live production operation**:

1. [ ] **Duplicate financial mutations:** Zero confirmed unintended duplicate charges, captures, refunds, or fulfillment holds.
2. [ ] **Payment reconciliation:** Every uncertain payment outcome (`reconciliation_required`) surfaces in the Flows Studio `/runs` Reconciliation Queue and is explicitly accounted for before any retry.
3. [ ] **Workflow correctness:** Every sampled production workflow outcome reconciles cleanly against upstream provider records (Shopify Admin and ecosystem providers).
4. [ ] **OAuth lifecycle:** Multiple unattended 24-hour Shopify Dev Dashboard OAuth token renewal cycles succeed without manual intervention across the 30-day window.
5. [ ] **Worker recovery:** Both graceful worker restart and an independent unplanned process-termination (`SIGKILL`) recovery drill complete with zero lost runs or duplicate mutations.
6. [ ] **Version pinning:** Historical in-flight executions retain their pinned immutable `flow_version_id` snapshot across production workflow deployments.
7. [ ] **Backup and recovery:** Nightly `flows-backup.timer` outputs and `SHA256SUMS` manifests succeed continuously, plus at least one isolated PostgreSQL + blob restore drill with measured RPO and RTO.
8. [ ] **Operational alerts:** Alert routing, delivery, and operator acknowledgement are demonstrated end-to-end.
9. [ ] **Emergency controls:** Emergency pause, rollback, and controlled resumption are rehearsed in Flows Studio (confirming webhook URLs and tokens stay intact while new runs halt) and `GET /v1/usage` remains within configured org quotas.
10. [ ] **Incident handling:** Operator response and merchant escalation procedures are documented and exercised.
