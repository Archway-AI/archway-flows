# Operations and Autoscaling Runbook

This runbook covers scaling, storage, multi-tenant quota management, and backup recovery for production Archway Flows deployments.

## 1. Service Topology and Task Queues

Archway Flows splits stateless HTTP ingress from stateful Temporal execution across four worker pools:

| Component | Runtime | Scaling Axis | Queue / Binding |
|---|---|---|---|
| `flows-api` | Node.js 22 (Hono) | Horizontal replicas behind TLS reverse proxy | HTTP `127.0.0.1:4010` |
| `flows-worker` | Rust (`temporalio-sdk`) | Horizontal replicas per Temporal task queue | `TEMPORAL_TASK_QUEUE` (default `archway-flows`), bridge `127.0.0.1:4110` |
| `flows-agent` | Node.js 22 (`@archwayai/flows-agent-worker`) | Independent replica pool sized to LLM concurrency | Signed HTTP endpoint called by `flows-worker` |
| `flows-runner-archd` | Rust (Linux 6.x/7.x Landlock + seccomp) | Per-org dedicated runner pool | Dedicated queue `flows-runner-<org_id>` |
| `flows-studio` | Next.js 16 | Stateless SSR replicas | HTTP `127.0.0.1:3010` |

Never run `flows-runner-archd` on a shared multi-tenant queue. Assign each tenant with `cli` node privileges its own `flows-runner-<org_id>` task queue and dedicated host or container boundary.

## 2. Autoscaling Signals

### `flows-worker`
- Scale out on Temporal `temporal_workflow_task_schedule_to_start_latency` > 100 ms (p95) or `temporal_activity_schedule_to_start_latency` > 250 ms (p95).
- Keep worker CPU utilization below 70% so Wasmtime `code` nodes and Rust `flows-data` shaping activities do not starve workflow pollers.
- Enforce per-tenant fairness via `ARCHWAY_FLOWS_TENANT_MAX_CONCURRENT_ACTIVITIES` (default 16) and connector rate limits so one noisy tenant cannot exhaust worker slots.

### `flows-api`
- Scale out on CPU > 65% or p99 ingress latency > 50 ms.
- `flows-api` coordinates schedule outbox drains across replicas using a lease in `fl_state_kv` (`_schedule_outbox_lease`, 30 s TTL renewed per schedule operation).
- Configure per-tenant ingress token buckets via `FLOWS_INGRESS_RATE_LIMIT_*` environment variables.

### `flows-agent`
- Scale horizontally on active LLM session concurrency (`AGENT_MAX_CONCURRENT_RUNS`).
- Isolate `flows-agent` egress to allowlisted LLM providers and Archway Connect only.

## 3. Shared Durable Blob Storage

`flows-worker` externalizes node outputs larger than 64 KiB (`DEFAULT_EXTERNALIZE_THRESHOLD_BYTES`) into `ARCHWAY_FLOWS_BLOB_DIR`.
- All `flows-worker` replicas serving the same Temporal task queue must mount the same durable volume (RWX PersistentVolumeClaim, Amazon EFS, or NFSv4 with POSIX atomic rename).
- `flows-worker` refuses to start in production without `ARCHWAY_FLOWS_BLOB_DIR` unless `ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS=1` (non-production only) or `ARCHWAY_FLOWS_SINGLE_TENANT_DEV=1` is set.
- Prune blobs older than your Temporal workflow retention period plus 7 days using filesystem mtime pruning on `<blob_dir>/<org_id>/`.

## 4. PostgreSQL 18 Sizing and Connection Pooling

- Run PostgreSQL 18 or newer.
- Run `applyControlPlaneSchema` (or `sql/0001_init.sql`, `sql/0002_phase1_runtime.sql`, `sql/0003_phase4_quotas_audit.sql`, `sql/setup-app-role.sql`) with a privileged bootstrap role; run `flows-api` exclusively as the non-privileged `flows_app` role (`NOSUPERUSER NOBYPASSRLS`).
- `withOrgTx` uses `SET LOCAL app.org_id` inside explicit transactions, which is safe behind PgBouncer in `transaction` pooling mode.
- Keep `pg_stat_statements` enabled and watch:
  - `fl_runs_flow_started_idx` for run list queries.
  - `idx_fl_runs_active_person_withdrawal` for consent withdrawal lookups.
  - `idx_fl_runs_retryable_event` for Connections ingress redelivery checks.
  - `fl_audit_log_org_created_idx` for audit log exports.
- Archive completed `fl_runs` and `fl_run_steps` rows past your retention window using a scheduled maintenance job running as the schema owner (never grant `DELETE` on `fl_flow_versions`, `fl_config_revisions`, or `fl_audit_log` to `flows_app`).

## 5. Multi-Tenant Quotas and Metering

Every organization receives default limits unless overridden via `PUT /v1/quotas`:
- `max_runs_per_day`: 10,000
- `max_runs_per_month`: 250,000
- `max_steps_per_month`: 5,000,000
- `max_concurrent_runs`: 250

Quota enforcement runs atomically inside the run claim transaction (`fl_org_quotas` + `fl_usage_meters` serialized per org via `pg_advisory_xact_lock`). Exceeding a limit rolls back the claim and returns HTTP `429` (`error: "quota_exceeded"`, `Retry-After: 60`) without consuming webhook replay guards or advancing poll cursors.

Inspect live usage via `GET /v1/usage` and export immutable control-plane audit trails via `GET /v1/audit/export?format=ndjson` (requires `owner` or `admin` role).

## 6. Backup and Disaster Recovery

1. **PostgreSQL:** Run daily encrypted `pg_dump --format=custom` snapshots (`deploy/single-host/backup.sh` and `flows-backup.timer`) plus continuous WAL archiving (pgBackRest or managed PITR). Target RPO <= 5 minutes, RTO <= 30 minutes.
2. **Temporal:** On Temporal Cloud, enable namespace replication and archival. On self-hosted Temporal, back up the Temporal persistence database on the same schedule as Flows PostgreSQL.
3. **Blob directory:** Snapshot the shared blob volume daily and verify restore permissions (`0700` owned by the worker UID).
4. **Restore drill:** Restore PostgreSQL into an isolated database, verify `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname LIKE 'fl_%'`, verify `flows_app` cannot read rows without `app.org_id`, and run a dry-run simulation via `flows test`.
