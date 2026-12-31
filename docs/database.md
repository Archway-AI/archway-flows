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
- **Role & column grants (`sql/setup-app-role.sql`):** `flows_app` receives only `SELECT, INSERT` on `fl_flow_versions` and `fl_config_revisions`, and column-scoped `INSERT (id, org_id, actor_id, actor_role, action, resource_type, resource_id, summary, metadata_json)` on `fl_audit_log` to prevent audit backdating. The privilege gate checks the exact column list. The live role test requires an attempted insert into `created_at` to fail.

### 2. Deferrable & Composite Tenant-Scoped Foreign Keys
- **Breaking the circular publish dependency:** `fl_flows.active_version_id` references `fl_flow_versions (org_id, flow_id, id)` via `fl_flows_active_version_fk` declared **`DEFERRABLE INITIALLY DEFERRED`**. Publishing a flow and its initial version in one transaction can insert both rows and set `active_version_id` before commit while still rejecting dangling or cross-flow version pointers at commit time.
- **Cross-tenant & cross-flow integrity:** Every foreign key includes `org_id` (and `flow_id` for version links on `fl_trigger_subscriptions` and `fl_runs`), guaranteeing a flow cannot point to another tenant's error handler or another flow's version.

### 3. Fail-Closed `FORCE ROW LEVEL SECURITY`, `public.archway_org_id()`, & Function Hardening
- Every `fl_*` table enables `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` with a single canonical `tenant_isolation` policy (`sql/0012_rls_org_helper.sql`):
  ```sql
  USING (org_id = (SELECT public.archway_org_id()))
  WITH CHECK (org_id = (SELECT public.archway_org_id()))
  ```
- **`public.archway_org_id()` (`sql/0012_rls_org_helper.sql`):** Declared `LANGUAGE sql STABLE SECURITY INVOKER PARALLEL RESTRICTED SET search_path = pg_catalog, pg_temp`, returning `NULLIF(pg_catalog.btrim(pg_catalog.current_setting('app.org_id', true)), '')`. Wrapping the helper in an uncorrelated scalar subquery `(SELECT public.archway_org_id())` lets PostgreSQL 18 evaluate it as an `InitPlan` rather than once per row while remaining fail-closed (`NULL`) whenever `app.org_id` is unset or blank. `EXECUTE` is revoked from `PUBLIC` and granted strictly to the runtime application role (`flows_app`) in both `0012_rls_org_helper.sql` (for live upgrades) and `sql/setup-app-role.sql`.
- **Bootstrap-overwrite protection:** Both `sql/0001_init.sql` and `sql/0003_phase4_quotas_audit.sql` recognize the canonical `(SELECT public.archway_org_id())` policy expression (under both default and restricted `search_path`), so re-running full bootstrap or replaying legacy scripts never downgrades canonical policies back to raw `current_setting(...)` or acquires unnecessary `ACCESS EXCLUSIVE` policy locks.
- Application code scopes every transaction through `withOrgTx()` (`packages/db/src/index.ts`), validating `orgId` against `^[A-Za-z0-9_-]{1,128}$` before issuing transaction-local `SELECT set_config('app.org_id', $1, true)`. Unscoped queries return zero rows and writes fail with RLS errors.
- **Narrow `SECURITY DEFINER` lookup & RPCs:** `fl_lookup_subscription_by_token_hash(text)` resolves an inbound webhook token hash to `(org_id, flow_id, subscription_id)` without exposing other tenants' rows. Quota RPCs (`fl_consume_run_quota`, `fl_record_step_usage`) verify `current_setting('app.org_id', true) = p_org_id` inside the database.
- **Search-path & `TEMP` hardening (`0010_harden_definer_search_path_and_temp.sql`, `0012_rls_org_helper.sql`):** All five control-plane functions (`fl_lookup_subscription_by_token_hash`, `fl_reject_immutable_change`, `fl_consume_run_quota`, `fl_record_step_usage`, and `archway_org_id`) pin `SET search_path = pg_catalog, pg_temp`. The four callable functions deny `PUBLIC` execution; the invoker trigger retains its default PUBLIC execution grant. Setup revokes `TEMPORARY` on the database from both `PUBLIC` and `flows_app`. `scripts/check-invariants.mjs`, `packages/db/test/rls.test.ts`, and `packages/db/src/__tests__/pg-contract-gate.test.ts` fail CI if any function or policy drifts.

### 4. Least-Privilege Role Separation
- **`sql/setup-app-role.sql` (`flows_app`):** Provisions a `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION` role with no memberships and no table ownership. Refreshes column-level and table-level grants idempotently and restricts `EXECUTE` on control-plane RPCs and `public.archway_org_id()` strictly to `flows_app`. At startup, `assertNonPrivilegedRuntimeRole()` rejects superusers, roles with `BYPASSRLS`, owners of `fl_flows` and members of its owner role. It also rejects table-level `UPDATE`, `DELETE` or `TRUNCATE` on the three append-only tables and requires `EXECUTE` on both quota RPCs and `public.archway_org_id()`.
- **`sql/setup-backup-role.sql` (`flows_backup`):** Provisions a dedicated `NOSUPERUSER BYPASSRLS` backup role configured with `default_transaction_read_only = on` and `pg_read_all_data` for consistent cross-tenant `pg_dump` backups across `FORCE RLS` tables.

### 5. Unified Transactional / Concurrent Migration Manifest & Verified `sql/schema.sql`
Migrations live under `sql/NNNN_<name>.sql`, are strictly forward-only and idempotent, and are declared once in **`sql/migrations.json`** (validated and exported by `packages/db/src/migrations-manifest.ts`):

- **Phase 1 (transactional DDL migrations).** Migrations `0001` to `0005` and `0009` to `0012`, followed by `setup-app-role.sql`, run inside a single advisory-locked bootstrap transaction (`archway-flows:schema-bootstrap`) with `SET LOCAL lock_timeout = '5s'` on new migrations (`0012_rls_org_helper.sql`).
- **Phase 2 (concurrent index migrations).** Migrations `0006` to `0008` and `0013` contain `CREATE INDEX CONCURRENTLY IF NOT EXISTS` statements executed outside the transaction under `archway-flows:schema-bootstrap-concurrent` with automatic `DROP INDEX CONCURRENTLY` recovery for any index with `indisvalid = false` or `indisready = false`. Both bootstrap paths require `indisvalid = true` and `indisready = true` on all 12 indexes after creation.
- **Single source of truth without drift:** `applyControlPlaneSchema()` (`packages/db/src/index.ts`), `compose.quickstart.yml` (`db-init`, parsing `/sql/migrations.json` directly with PostgreSQL `jsonb`), `scripts/verify-phase4.sh`, `scripts/check-invariants.mjs`, and CI all consume or validate `sql/migrations.json`. `deploy/single-host/README.md` mirrors the exact manifest list.
- Every `fl_*` table carries a catalog `COMMENT ON TABLE` description (`sql/0011_table_comments.sql`).
- **`sql/schema.sql`** is the deterministic PostgreSQL 18 schema snapshot produced by `pg_dump --schema-only --no-owner --no-privileges` (stripped of volatile version headers, `\restrict`/`\unrestrict` tokens, and cross-minor `pg_attver` lines).

### 6. Live PostgreSQL 18 Catalog & Behavioral Contract Gate
`packages/db/src/__tests__/pg-contract-gate.test.ts` runs against a fresh isolated PostgreSQL 18 database as the least-privilege runtime role (`NOSUPERUSER NOBYPASSRLS`) and blocks CI on any regression across:

- **Catalog invariants:** 100% of `fl_*` tables (`12/12`) have `ENABLE + FORCE ROW LEVEL SECURITY`, 100% of org policies use `(SELECT public.archway_org_id())` with zero raw `current_setting` and zero duplicate permissive policies, `public.archway_org_id()` is `STABLE SECURITY INVOKER PARALLEL RESTRICTED` with `search_path = pg_catalog, pg_temp` and `InitPlan` planning, zero naive `timestamp without time zone` columns exist, 100% of indexes (including all `12` concurrent indexes) report both `indisvalid = true` and `indisready = true`, and 100% of tables carry `COMMENT ON TABLE`.
- **Behavioral isolation & pool reuse:** Two-org isolation (`org-a` vs `org-b`), fail-closed denial on unset/empty/whitespace scope (`SELECT` returns `0` rows, `INSERT` rejected), and single-backend pool reuse (`max: 1`, verified by `pg_backend_pid()`) across `COMMIT`, `ROLLBACK`, and `SAVEPOINT` / `ROLLBACK TO SAVEPOINT`.
- **Bootstrap replay survival:** Full bootstrap and a partial replay of `0001_init.sql`, `0003_phase4_quotas_audit.sql` and `setup-app-role.sql` preserve the tenant policies. The partial replay resets the lookup function's search path to `public, pg_temp` and the immutable trigger function's to `pg_catalog`. Role setup alone leaves those paths in place. Reapply `0010`, `0012` and role setup in order to restore both paths to `pg_catalog, pg_temp` before checking the manifest.

Regenerate or verify `sql/schema.sql` locally (after building `@archwayai/flows-db`):

```sh
# Regenerate sql/schema.sql from a fresh migrated PostgreSQL 18 scratch DB
pnpm db:schema:dump

# Fail if sql/schema.sql has drifted from sql/NNNN_*.sql migrations
pnpm db:schema:check
```

`packages/db/test/schema-snapshot.test.ts` and `packages/db/src/__tests__/pg-contract-gate.test.ts` run automatically on PostgreSQL 18 in CI (`typescript-postgres-and-studio` job with `FLOWS_REQUIRE_PG=1`) to enforce **zero schema drift**, **100% `COMMENT ON TABLE` coverage**, and the **live PG18 RLS & contract gate**.

## Privilege manifest and timing

`sql/privileges.json` records the PostgreSQL 18 ownership and privilege catalog after both migration phases and role setup. Build `@archwayai/flows-db` first. Set `FLOWS_TEST_DATABASE_URL` to the admin connection for an isolated PostgreSQL 18 database owned by that admin. The commands require this explicit test URL. Use a disposable cluster because roles are shared across databases. Run fixtures one at a time.

For a fresh fixture, start with an empty database and supply `FLOWS_APP_PASSWORD` privately. Skip provisioning when inspecting an existing installation.

```sh
pnpm db:privileges:provision
pnpm db:privileges:check
```

- `db:privileges:provision` runs migrations and creates the `flows_app` login in the test cluster. It rejects an existing login. The fixture persists for verification and the runtime smoke.
- `db:privileges:check` inspects the target in one read-only, repeatable-read transaction. Set `FLOWS_APP_ROLE` if the test login differs from `flows_app`. The check enforces the privilege policy and compares the serialized catalog byte for byte with `sql/privileges.json`.
- `pnpm db:privileges:write` creates a separate temporary database and login, applies the full bootstrap, enforces policy, writes the baseline and drops the fixture. Review the JSON diff before committing. CI runs provisioning and verification only.

The database-only bootstrap took **0.358 seconds** on 2026-12-27 at base revision `28e05c8121947451d867864161a15ed26a507130`. This was one monotonic `performance.now()` measurement around `applyControlPlaneSchema` on a newly created empty database, including role setup and concurrent indexes. Database creation, dependency build, server startup and application smoke were outside the measurement. The local host ran Linux 6.12.117 x86_64, Node 26.14.0 and PostgreSQL 18.7, with a newly initialized local cluster and no network pulls. This is not a full-stack startup measurement.

After `db-init` completes and `flows-api` is ready, run the tenant proof through the API container's configured database connection:

```sh
timeout 60s docker compose -f compose.quickstart.yml exec -T flows-api node packages/db/runtime-smoke.mjs
```

The proof creates and deletes uniquely named runtime rows. It checks the login, RLS, tenant isolation, denied writes, and TEMP denial.

Cold and warm Docker Compose full-stack measurements remain open on a Docker host. For each, time `docker compose -f compose.quickstart.yml up --build` through successful readiness and the tenant isolation proof, using an isolated project. Cold runs require empty volumes and uncached images and build layers. Warm runs start stopped services with the same initialized volumes and caches. Record environment, cache, pulls, seed work, failures and raw paired runs, and use new smoke IDs on each run. Do not prune shared caches or volumes.
