# Operations and Autoscaling Runbook

This runbook covers scaling, shared blob storage, multi-tenant quota management, and backup recovery for production Archway Flows deployments.

## 1. Service Topology and Task Queues

Archway Flows separates stateless HTTP ingress from durable Temporal execution across five services:

| Component | Runtime | Scaling Axis | Queue / Binding |
|---|---|---|---|
| `flows-api` | Node.js 24 (Hono) | Horizontal replicas behind TLS reverse proxy | HTTP `127.0.0.1:4101` (container port `3000`) |
| `flows-worker` | Rust (`temporalio-sdk`, `wasmi`, QuickJS-NG via `flows-js-runner`, `rmcp`) | Horizontal replicas per Temporal task queue | `TEMPORAL_TASK_QUEUE` (default `archway-flows`), bridge `127.0.0.1:7234` |
| `flows-agent` | Node.js 24 (`@archwayai/flows-agent-worker`) | Independent replica pool sized to LLM concurrency | Signed HTTP endpoint (`ARCHWAY_FLOWS_AGENT_WORKER_URL`) or `flows-agent` queue |
| `flows-runner-archd` | Rust (Linux 6.x/7.x Landlock + seccomp) | Per-org dedicated runner pool | Dedicated queue `flows-runner-<org_id>` |
| `flows-studio` | Next.js 16 | Stateless SSR replicas | HTTP `127.0.0.1:4102` |

Never run `flows-runner-archd` on a shared multi-tenant queue. Assign each tenant with `cli` node privileges its own `flows-runner-<org_id>` task queue and dedicated host or container boundary.

## 2. Autoscaling Signals

### `flows-worker`
- Scale out when Temporal `temporal_workflow_task_schedule_to_start_latency` exceeds 100 ms (p95) or `temporal_activity_schedule_to_start_latency` exceeds 250 ms (p95).
- Keep worker CPU utilization below 70% so `wasmi` and QuickJS-NG (`flows-js-runner`) `code` nodes and Rust `flows-data` shaping activities do not starve workflow pollers.
- Tune Tokio thread concurrency via `ARCHWAY_FLOWS_WORKER_THREADS` (`1..=64`).

### `flows-api`
- Scale out when CPU exceeds 65% or p99 ingress latency exceeds 50 ms.
- `flows-api` coordinates schedule outbox drains across replicas using a lease in `fl_state_kv` (`_schedule_outbox_lease`, 30 s TTL renewed per schedule operation).
- Configure per-tenant ingress token buckets via `ARCHWAY_FLOWS_RATE_LIMIT_CAPACITY` and `ARCHWAY_FLOWS_RATE_LIMIT_REFILL_PER_SEC`.

### `flows-agent`
- Scale horizontally on active LLM session concurrency.
- Isolate `flows-agent` egress to allowlisted LLM providers and Archway Connect only.

## 3. Shared Durable Blob Storage and Reference-Aware GC

`flows-worker` externalizes node outputs larger than 64 KiB (`DEFAULT_EXTERNALIZE_THRESHOLD_BYTES`) into `ARCHWAY_FLOWS_BLOB_DIR` using atomic temp-file writes under `<ARCHWAY_FLOWS_BLOB_DIR>/<sha256_hex(org_id)>/<storage_key>`.

- All `flows-worker` replicas serving the same Temporal task queue must mount the same durable volume (RWX PersistentVolumeClaim, Amazon EFS, or NFSv4 with POSIX atomic rename).
- `flows-worker` refuses to start without `ARCHWAY_FLOWS_BLOB_DIR` unless `ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS=1` (ephemeral dev only) or `ARCHWAY_FLOWS_SINGLE_TENANT_DEV=1` is explicitly set.
- On a single host, keep the parent `/var/lib/archway-flows` at `2750` and the blob root and tenant directories at `2770` with group `flows-blobs`. Both the API and worker need group write access. Store regular `.blob` files at `0640`. The backup unit uses `SupplementaryGroups=flows-blobs` for reads and `ReadOnlyPaths` to prevent writes.
- **Do not prune blobs solely by file modification time (`mtime`).** Temporal's namespace retention applies only to *closed* executions; an open workflow waiting on a long `wait`, `hold_until`, or `approval` timer can reference a blob created weeks earlier.
- Run garbage collection as a reference-aware sweep: keep every blob referenced by (1) any open Temporal workflow or active `fl_runs` row (`pending`, `queued`, `running`, `waiting`, `waiting_approval`), (2) any retained `fl_run_steps.output_blob_ref` eligible for replay, and (3) your active backup recovery window. Delete only unreferenced keys older than a safety grace margin (at least 24 hours past the newest backup).

## 4. PostgreSQL 18 Sizing and Connection Pooling

- Run PostgreSQL 18 or newer.
- Apply the transactional migrations declared in `sql/migrations.json` (`sql/0001_init.sql`, `sql/0002_phase1_runtime.sql`, `sql/0003_phase4_quotas_audit.sql`, `sql/0004_perf_quota_rpcs.sql`, `sql/0005_agent_ops_quota_reap_ids.sql`, `sql/0009_enc_kv_webhook_secret_ref.sql`, `sql/0010_harden_definer_search_path_and_temp.sql`, `sql/0011_table_comments.sql`, `sql/0012_rls_org_helper.sql`, `sql/setup-app-role.sql`, and `sql/setup-backup-role.sql`) in one transaction, then apply the concurrent index migrations (`sql/0006_agent_callback_indexes.sql`, `sql/0007_replay_audit_index.sql`, `sql/0008_run_list_indexes.sql`, and `sql/0013_callback_provenance_audit_index.sql`) outside a transaction using a privileged bootstrap role.
- Run `flows-api` exclusively as the non-privileged `flows_app` role (`NOSUPERUSER NOBYPASSRLS`). `assertNonPrivilegedRuntimeRole` fails startup if `flows_app` owns `fl_flows` or holds `UPDATE`, `DELETE`, or `TRUNCATE` privileges on `fl_flow_versions`, `fl_config_revisions`, or `fl_audit_log`.
- `withOrgTx` uses `SET LOCAL app.org_id` inside explicit transactions, which is safe behind PgBouncer in `transaction` pooling mode.
- Keep `pg_stat_statements` enabled and monitor:
  - `idx_fl_runs_active_org` for concurrent-run quota accounting.
  - `fl_runs_flow_started_idx` for run list queries.
  - `idx_fl_runs_active_person_withdrawal` for consent withdrawal lookups.
  - `idx_fl_runs_retryable_event` for Connections ingress redelivery checks.
  - `fl_audit_log_org_created_idx` for paginated audit log exports.
- Archive completed `fl_runs` and `fl_run_steps` rows past your retention window using a scheduled maintenance job running as the schema owner. Never grant `UPDATE`, `DELETE`, or `TRUNCATE` on `fl_flow_versions`, `fl_config_revisions`, or `fl_audit_log` to `flows_app`.

## 5. Multi-Tenant Quotas, Ceilings, and Metering

Every organization receives default limits unless adjusted:
- `max_runs_per_day`: 10,000
- `max_runs_per_month`: 250,000
- `max_steps_per_month`: 5,000,000
- `max_concurrent_runs`: 250

Quota enforcement rules:
- Run claims across webhooks, Connections ingress, poll triggers, MCP invocations, replays, scheduled runs (`/internal/runs/register`), and error handlers execute under a per-organization `pg_advisory_xact_lock` with uniform lock ordering (`day` then `month`).
- Failed workflow starts (`start_failed`) and reaped stale `pending` rows (> 300 s) automatically refund daily and monthly run counters inside the state-transition transaction.
- Step metering charges once per unique `(org_id, run_record_id, node_id, attempt)` insertion (`xmax = 0`); repeated non-terminal updates (such as `waiting` -> `succeeded`) do not double-charge.
- Tenant `owner` and `admin` actors can lower their own limits via `PUT /v1/quotas` up to the operator ceiling (`ARCHWAY_FLOWS_CEILING_MAX_*` or their current operator-allocated limit). Raising an organization above the operator ceiling requires an internally signed platform request to `PUT /internal/orgs/:orgId/quotas`.
- Inspect usage via `GET /v1/usage?days=30` and export immutable audit trails via `GET /v1/audit/export?format=ndjson` with microsecond keyset pagination (`cursor`, `has_more`, `X-Next-Cursor`).

## 6. Backup and Disaster Recovery

1. **PostgreSQL:** Provision the dedicated read-only `flows_backup` role (`sql/setup-backup-role.sql`, `NOSUPERUSER BYPASSRLS`, `pg_read_all_data`, `default_transaction_read_only = on`) so `pg_dump --format=custom` captures all tenants across `FORCE ROW LEVEL SECURITY` tables without holding schema-owner privileges. Run `deploy/single-host/backup.sh` nightly via `flows-backup.timer` (`03:30 UTC`) and pair with continuous WAL archiving (pgBackRest or managed PITR) for RPO <= 5 minutes. Set `BACKUP_AGE_RECIPIENT` to encrypt backup dumps and blob archives at rest with `age`.
2. **Temporal:** On Temporal Cloud, enable namespace replication and archival. On self-hosted Temporal, back up the Temporal persistence database on the same schedule as Flows PostgreSQL. (The `compose.quickstart.yml` Temporal service uses an embedded SQLite file on a named volume for local durability; do not use `start-dev` for multi-node production.)
3. Set `ARCHWAY_FLOWS_BLOB_DIR` in the backup environment to the same path used by the worker and API. Without it, `deploy/single-host/backup.sh` omits the blob archive. Retain the entire timestamped set with its checksum manifest.
4. Follow the [isolated restore drill](../deploy/single-host/README.md#backups-and-restore) for PostgreSQL and the matching blob archive. Verify row counts across multiple organizations, verify `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname LIKE 'fl_%'`, verify `flows_app` cannot read rows without `app.org_id`, and run `archway-flows test <flow.json> --dry-run`.

## Rolling Upgrade Sequence (`:v2` Worker & Strict HTTP Activation)

When upgrading an existing fleet with active Temporal workflows and schedules, follow this exact 3-stage sequence to avoid mixed-version split-brain or schedule downgrades:

1. **Stage 1 (Workers & Bridge first):** Deploy the new `flows-worker` fleet first. New workers listen on both the legacy `TEMPORAL_TASK_QUEUE` and `${TEMPORAL_TASK_QUEUE}:v2`, serve both legacy (`/workflows/start`, `/schedules/sync`) and v2 (`/workflows/start-v2`, `/schedules/sync-v2`, `/connect/tools`) bridge routes, and monotonically preserve upgraded Temporal schedules if a legacy API replica sends an unversioned sync (while honoring explicit legacy action versions from new API replicas during incident rollbacks). Strict HTTP runs enforce atomic cross-worker `fl_dedupe_keys` claims with 365-day retention paired with a deterministic 360-day execution idempotency window (`IDEMPOTENCY_WINDOW_EXCEEDED`).
2. **Stage 2 (API rolling deploy in compatibility mode):** Roll out `flows-api` with `ARCHWAY_FLOWS_STRICT_HTTP_ACTIVATION=off` (the code default when unset; note `compose.quickstart.yml` and `flows.env.example` enable `on` for fresh installs only). Ordinary flows and schedules use `origin/main`-compatible authoring rules, legacy routes, and legacy action versions identically across old and new API replicas, while flows using explicit v2 features (`connect:` headers, structured non-`none` pagination, scheduled `trigger.executionId`/`scheduledAt`/`event_id` write keys, blank `flowSlug` fallback, or v2 poll sources) or versions already marked strict in `_strict_http_v1_versions` route to `:v2` consistently through the shared bridge.
3. **Stage 3 (Strict activation):** Once all old API replicas have drained, set `ARCHWAY_FLOWS_STRICT_HTTP_ACTIVATION=on` on `flows-api`. Newly published flows and reconciled schedules/polls activate strict HTTP v1 validation on `:v2` queues, while pre-existing active versions without v2 features remain in legacy mode until republished (and rolling back to a previously-activated unmarked legacy version stays unblocked even during Connect outages). Setting `ARCHWAY_FLOWS_STRICT_HTTP_CUTOVER_ISO` only affects API-initiated starts for versions with `published_at >= cutover` without re-validating them and does not rewrite existing Temporal Schedules until reconciled via publish or `/v1/config/apply`.

### Draining Open Workflows from Unreleased Commit `0b082ad0`

Default `flows-worker` deployments preserve full Temporal replay compatibility for both released `v0.1.0`..`d47b33c0` histories (markerless records without `live_attested`) and patched `v0.2.0+` histories (`step_live_attested_v1`). If you previously deployed the unreleased intermediate commit `0b082ad0` directly to a fleet with open long-running workflows (where `live_attested: true` was emitted without a `step_live_attested_v1` patch marker), drain those open executions using task-queue isolation (`flows-worker` does **not** configure Temporal Worker Deployment / Build ID routing):

1. Keep the default worker fleet running with `ARCHWAY_FLOWS_DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED` unset (`false`) so `v0.1.0`..`d47b33c0` histories replay without nondeterminism and all new runs record `step_live_attested_v1`.
2. Isolate drain execution at the task-queue boundary (enforced fail-closed at worker startup):
   - **Dedicated drain task queue (when `0b082ad0` workflows run on a non-default queue):** Start a dedicated drain `flows-worker` with `ARCHWAY_FLOWS_DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED=1` and a non-default `TEMPORAL_TASK_QUEUE` (for example `TEMPORAL_TASK_QUEUE=archway-flows-drain-0b082ad0`). Each `flows-worker` polls both `TEMPORAL_TASK_QUEUE` and `${TEMPORAL_TASK_QUEUE}:v2`.
   - **Single-purpose cluster drain on the default `"archway-flows"` queue:** Starting `flows-worker` with `ARCHWAY_FLOWS_DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED=1` on the default `"archway-flows"` (or empty / `"archway-flows:v2"`) task queue fails closed at startup unless `ARCHWAY_FLOWS_DRAIN_CONFIRM_DEFAULT_QUEUE=1` is also set. Only set `ARCHWAY_FLOWS_DRAIN_CONFIRM_DEFAULT_QUEUE=1` after pausing, completing, or separating all pre-`0b082ad0` (`v0.1.0`..`d47b33c0`) workflows and stopping normal workers on that queue so the drain worker serves only `0b082ad0` (and `v0.2.0+`) histories.
   - In drain mode, `flows-worker` deprecates `step_live_attested_v1` so markerless `0b082ad0` histories replay with `live_attested: true` bit-for-bit without emitting a conflicting patch marker (while pre-`0b082ad0` markerless histories fail fast with nondeterminism).
3. Once all open `0b082ad0` workflows have completed or terminated, retire the drain worker, unset both `ARCHWAY_FLOWS_DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED` and `ARCHWAY_FLOWS_DRAIN_CONFIRM_DEFAULT_QUEUE`, and resume normal production workers. Never enable `ARCHWAY_FLOWS_DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED=1` on production workers serving open `v0.1.0`..`d47b33c0` histories.
