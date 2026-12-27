# Database Architecture (PostgreSQL 18)

Archway Flows uses **PostgreSQL 18** for its multi-tenant workflow control plane (`12` `fl_*` tables), while Temporal manages durable workflow execution state. Every control-plane table enforces fail-closed row-level tenant isolation, composite tenant-scoped foreign keys, and zero plaintext third-party credentials.

## Control-Plane Schema Overview

| Table | Purpose | Mutability |
| --- | --- | --- |
| `fl_flows` | Workflow metadata, slug uniqueness, active published version pointer, and optional error-handler flow. | Mutable |
| `fl_flow_versions` | Pinned workflow DAG definitions and SHA-256 content hashes referenced by runs and subscriptions. | Immutable |
| `fl_trigger_subscriptions` | Event, webhook, and schedule triggers storing credential refs (`env:`, `connect:`, `enc_kv:whs_*`) and hashed tokens. | Mutable |
| `fl_runs` | Execution ledger mapping Temporal `workflow_id`/`run_id`, pinned `flow_version_id`, consent withdrawal flags, and leases. | Mutable |
| `fl_run_steps` | Per-node attempt logs, input/output SHA-256 digests, blob refs, and Action Ledger receipt links. | Mutable |
| `fl_state_kv` | Tenant-scoped key-value store with optional TTL expiration (workflow state and agent callback outbox). | Mutable |
| `fl_dedupe_keys` | Tenant-scoped idempotency and deduplication keys with optional TTL expiration. | Mutable |
| `fl_pinned_data` | Pinned node sample payloads for Studio authoring and deterministic dry-runs. | Mutable |
| `fl_config_revisions` | Applied `archway.flows.config.v1` configuration-as-code revision snapshots and plan hashes. | Append-only |
| `fl_org_quotas` | Per-org daily/monthly run, monthly step, and concurrent-run limits. | Mutable |
| `fl_usage_meters` | Per-org daily and monthly run/step counters updated atomically by quota RPCs. | Mutable |
| `fl_audit_log` | Control-plane security and operational audit trail. | Append-only |

## Key Invariants & PostgreSQL 18 Patterns

### 1. Immutability Triggers & Layered Privilege Enforcement
Three tables (`fl_flow_versions`, `fl_config_revisions`, and `fl_audit_log`) are strictly immutable / append-only at two independent layers:

- **Database triggers (`0001_init.sql`, `0003_phase4_quotas_audit.sql`):** `public.fl_reject_immutable_change()` rejects every `BEFORE UPDATE OR DELETE` (per row) and `BEFORE TRUNCATE` (per statement), even when executed by a superuser or table owner.
- **Role & column grants (`sql/setup-app-role.sql`):** `flows_app` receives only `SELECT, INSERT` on `fl_flow_versions` and `fl_config_revisions`, and column-scoped `INSERT (id, org_id, actor_id, actor_role, action, resource_type, resource_id, summary, metadata_json)` on `fl_audit_log` — intentionally omitting `created_at` so runtime code cannot backdate audit timestamps. `assertNonPrivilegedRuntimeRole()` verifies these revocations at startup.

### 2. Deferrable & Composite Tenant-Scoped Foreign Keys
- **Breaking the circular publish dependency:** `fl_flows.active_version_id` references `fl_flow_versions (org_id, flow_id, id)` via `fl_flows_active_version_fk` declared **`DEFERRABLE INITIALLY DEFERRED`**. Publishing a flow and its initial version in one transaction can insert both rows and set `active_version_id` before commit while still rejecting dangling or cross-flow version pointers at commit time.
- **Cross-tenant & cross-flow integrity:** Every foreign key includes `org_id` (and `flow_id` for version links on `fl_trigger_subscriptions` and `fl_runs`), guaranteeing a flow cannot point to another tenant's error handler or another flow's version.

### 3. Fail-Closed `FORCE ROW LEVEL SECURITY` & Function Hardening
- Every `fl_*` table enables `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` with a single `tenant_isolation` policy:
  ```sql
  USING (org_id = NULLIF(btrim(current_setting('app.org_id', true)), ''))
  WITH CHECK (org_id = NULLIF(btrim(current_setting('app.org_id', true)), ''))
  ```
- Application code scopes every transaction through `withOrgTx()` (`packages/db/src/index.ts`), validating `orgId` against `^[A-Za-z0-9_-]{1,128}$` before issuing transaction-local `SELECT set_config('app.org_id', $1, true)`. Unscoped queries return zero rows and writes fail with RLS errors.
- **Narrow `SECURITY DEFINER` lookup & RPCs:** `fl_lookup_subscription_by_token_hash(text)` resolves an inbound webhook token hash to `(org_id, flow_id, subscription_id)` without exposing other tenants' rows. Quota RPCs (`fl_consume_run_quota`, `fl_record_step_usage`) verify `current_setting('app.org_id', true) = p_org_id` inside the database.
- **Search-path & `TEMP` hardening (`0010_harden_definer_search_path_and_temp.sql`):** All four `fl_*` functions pin `SET search_path = pg_catalog, pg_temp`, revoke `EXECUTE` from `PUBLIC`, and revoke `TEMPORARY` on the database from both `PUBLIC` and `flows_app`. Both `scripts/check-invariants.mjs` and `packages/db/test/rls.test.ts` fail CI if any function drifts.

### 4. Least-Privilege Role Separation
- **`sql/setup-app-role.sql` (`flows_app`):** Provisions a `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION` role with no role inheritance and no table ownership. Refreshes column-level and table-level grants idempotently and restricts `EXECUTE` on control-plane RPCs strictly to `flows_app`.
- **`sql/setup-backup-role.sql` (`flows_backup`):** Provisions a dedicated `NOSUPERUSER BYPASSRLS` backup role configured with `default_transaction_read_only = on` and `pg_read_all_data` for consistent cross-tenant `pg_dump` backups across `FORCE RLS` tables.

### 5. Forward-Only Migrations & Verified `sql/schema.sql`
Migrations live under `sql/NNNN_<name>.sql` and are strictly forward-only and idempotent:

- **Transactional DDL migrations** (`0001`–`0005`, `0009`–`0011`) run inside a single advisory-locked bootstrap transaction in `applyControlPlaneSchema()` (`packages/db/src/index.ts`), `compose.quickstart.yml`, and `deploy/single-host/README.md`.
- **Concurrent index migrations** (`0006`–`0008`) contain `CREATE INDEX CONCURRENTLY IF NOT EXISTS` statements executed outside the transaction under an advisory lock (`archway-flows:schema-bootstrap-concurrent`) with automatic detection and `DROP INDEX CONCURRENTLY` recovery for any invalid index left behind by an interrupted build.
- Every `sql/NNNN_*.sql` file must be wired into `applyControlPlaneSchema()`, `compose.quickstart.yml`, and `deploy/single-host/README.md` (enforced by `packages/db/test/rls.test.ts`).
- Every `fl_*` table carries a catalog `COMMENT ON TABLE` description (`sql/0011_table_comments.sql`).
- **`sql/schema.sql`** is the deterministic PostgreSQL 18 schema snapshot produced by `pg_dump --schema-only --no-owner --no-privileges` (stripped of volatile version headers, `\restrict`/`\unrestrict` tokens, and cross-minor `pg_attver` lines).

Regenerate or verify `sql/schema.sql` locally (after building `@archwayai/flows-db`):

```sh
# Regenerate sql/schema.sql from a fresh migrated PostgreSQL 18 scratch DB
pnpm db:schema:dump

# Fail if sql/schema.sql has drifted from sql/NNNN_*.sql migrations
pnpm db:schema:check
```

`packages/db/test/schema-snapshot.test.ts` runs automatically on PostgreSQL 18 in CI (`typescript-postgres-and-studio` job with `FLOWS_REQUIRE_PG=1`) to enforce **zero schema drift** and **100% `COMMENT ON TABLE` coverage**.
