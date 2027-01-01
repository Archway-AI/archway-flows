# Backup and Restore Runbook

This runbook provides concrete, copy-pasteable procedures to back up and restore a self-hosted Archway Flows deployment—covering PostgreSQL 18 (`FORCE ROW LEVEL SECURITY`), Temporal persistence, the encrypted `commerce-mcp` credentials vault, and the externalized blob store—plus an isolated **restore verification drill** that proves `FORCE RLS`, `archway-flows list`, and pinned `flow_version_id` immutability triggers all survive recovery.

## 1. What Must Be Backed Up

Archway Flows splits durable state across four planes. Restoring only PostgreSQL without its matching blobs, vault, or Temporal state leaves runs unreplayable or payloads unreadable.

| Plane | What lives here | Backup mechanism | Critical invariant |
| --- | --- | --- | --- |
| **PostgreSQL 18 control plane** (`12` `fl_*` tables) | Flows, immutable `fl_flow_versions`, trigger subscriptions, runs, steps, `fl_state_kv`, `fl_dedupe_keys`, `fl_pinned_data`, `fl_config_revisions`, quotas, usage, `fl_audit_log` | `pg_dump --format=custom` as the dedicated **`flows_backup`** role (`sql/setup-backup-role.sql`) + WAL/PITR | **Never** dump with `flows_app`: `FORCE ROW LEVEL SECURITY` hides every tenant row when `app.org_id` is unset. |
| **Externalized blobs** (`ARCHWAY_FLOWS_BLOB_DIR`, e.g. `/var/lib/archway-flows/blobs` or local `.flows-blobs`) | Payloads > 64 KiB referenced by `$blobRef` / `fl_run_steps.output_blob_ref` under `<blob_dir>/<sha256_hex(org_id)>/<storage_key>` | `tar -czf` excluding active `.<pid>-<suffix>.tmp` staging files (automated by `deploy/single-host/backup.sh`) | Never prune blobs solely by file `mtime`; open workflows waiting on long timers can still reference older blobs. |
| **Encrypted `commerce-mcp` credentials vault** (`COMMERCE_MCP_CREDENTIALS_FILE`) | Mode-`0600` AES-256-GCM encrypted third-party tokens (`Shopify`, `Slack`, `Stripe`, etc.) kept outside Flows Postgres | Copy the encrypted `.enc.json` ciphertext file + SHA-256 checksum; store `COMMERCE_MCP_MASTER_KEY` **separately** in a KMS or password manager | Never bundle `COMMERCE_MCP_MASTER_KEY` in the same archive as `commerce-vault.enc.json`. |
| **Temporal persistence** (history + visibility) | Open workflow histories, active `wait`/`hold_until`/`approval` timers, and Temporal Schedules | Temporal Cloud replication + archival, or synchronized backups of self-hosted `temporal` + `temporal_visibility` DBs | Flows Postgres must be restored **at or after** Temporal's recovery timestamp so every active workflow's pinned `flow_version_id` exists in `fl_flow_versions`. |

---

## 2. Automated Nightly Backups (`deploy/single-host/`)

The single-host Linux deployment kit in [`deploy/single-host/`](../deploy/single-host/README.md) ships production-hardened backup tooling out of the box:

- [`deploy/single-host/backup.sh`](../deploy/single-host/backup.sh) — Atomic nightly backup script:
  - Dumps PostgreSQL 18 in custom format (`pg_dump --format=custom`), decoding URI passwords into `PGPASSWORD` so credentials never appear in process `argv`.
  - Archives `ARCHWAY_FLOWS_BLOB_DIR` while skipping active writer staging files (`.<pid>-<16hex>.tmp` from `flows-api` and `.<pid>-<u64>.tmp` from `flows-worker`) and retrying once if GNU `tar` reports exit `1` on concurrent mutation.
  - Streams both `pg_dump` and `tar` directly through `age -r "$BACKUP_AGE_RECIPIENT"` when configured so no plaintext dump touches disk.
  - Writes a `SHA256SUMS` manifest, publishes `backup-<UTCSTAMP>` atomically via `mv`, and prunes sets older than `BACKUP_RETENTION_DAYS` (default `14`).
- [`deploy/single-host/flows-backup.service`](../deploy/single-host/flows-backup.service) — Sandboxed systemd oneshot unit (`User=flows-backup`, `SupplementaryGroups=flows-blobs`, `ReadOnlyPaths=/var/lib/archway-flows/blobs`, `ReadWritePaths=/var/backups/archway-flows`, `EnvironmentFile=/etc/archway-flows/backup.env`).
- [`deploy/single-host/flows-backup.timer`](../deploy/single-host/flows-backup.timer) — Runs nightly at `03:30 UTC` with up to 10 minutes of jitter (`RandomizedDelaySec=600`, `Persistent=true`).
- [`deploy/single-host/backup.test.sh`](../deploy/single-host/backup.test.sh) — Self-contained regression test verifying plain and `age`-encrypted backups, staging-file exclusion, and fail-closed permission errors.
- [`deploy/single-host/flows.env.example`](../deploy/single-host/flows.env.example) — Reference split env layout (`/etc/archway-flows/api.env`, `worker.env`, `studio.env`, and mode-`0600` `backup.env`).

### Provision the dedicated `flows_backup` role

Provision `flows_backup` (`NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`, `default_transaction_read_only = on`, `pg_read_all_data`) once using [`sql/setup-backup-role.sql`](../sql/setup-backup-role.sql):

```sh
umask 077
FLOWS_BACKUP_PASSWORD="$(openssl rand -hex 24)"
export FLOWS_BACKUP_PASSWORD

psql "$ADMIN_DATABASE_URL" -q -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
\getenv backup_password FLOWS_BACKUP_PASSWORD
SELECT set_config('flows.backup_role', 'flows_backup', true) IS NOT NULL AS backup_role_set,
       set_config('flows.backup_password', :'backup_password', true) IS NOT NULL AS backup_password_set;
\i /opt/archway-flows/sql/setup-backup-role.sql
COMMIT;
SQL
```

Configure `/etc/archway-flows/backup.env` (owned by `flows-backup:flows-backup`, mode `0600`):

```env
BACKUP_DATABASE_URL=postgresql://flows_backup:<FLOWS_BACKUP_PASSWORD>@127.0.0.1:5432/archway_flows
ARCHWAY_FLOWS_BLOB_DIR=/var/lib/archway-flows/blobs
BACKUP_DIR=/var/backups/archway-flows
BACKUP_RETENTION_DAYS=14
# Strongly recommended: stream dumps and blob archives through age at rest
BACKUP_AGE_RECIPIENT=age1replace_with_your_public_key
```

Enable the timer and run an immediate verification backup:

```sh
sudo systemctl enable --now flows-backup.timer
sudo systemctl start flows-backup.service
sudo journalctl -u flows-backup.service -n 30 --no-pager

# Optionally run the backup script's own regression test suite
bash deploy/single-host/backup.test.sh
```

---

## 3. Manual / Copy-Pasteable Full Snapshot (Postgres + Blobs + Vault + Temporal)

Use this procedure before schema upgrades, host migrations, or when running the Docker Compose stack (`compose.quickstart.yml`).

### A. PostgreSQL 18 custom-format dump

```sh
umask 077
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_DIR="/var/backups/archway-flows/manual-${STAMP}"
mkdir -p "$OUT_DIR"

# Export password via PGPASSWORD rather than passing it in argv.
# Use flows_backup (BYPASSRLS read-only), never flows_app.
export PGPASSWORD="${FLOWS_BACKUP_PASSWORD:?Set FLOWS_BACKUP_PASSWORD}"
pg_dump \
  --format=custom \
  --file="${OUT_DIR}/postgres-${STAMP}.dump" \
  "postgresql://flows_backup@127.0.0.1:5432/archway_flows"

# Verify archive table-of-contents immediately
pg_restore --list "${OUT_DIR}/postgres-${STAMP}.dump" >/dev/null
```

*(For Docker quickstart on port `5439`, substitute `127.0.0.1:5439` and `flows_admin` if `flows_backup` has not been provisioned yet.)*

### B. Externalized blob store backup (`.flows-blobs` / `ARCHWAY_FLOWS_BLOB_DIR`)

Archive committed `.blob` objects while skipping active temporary staging files (matching `deploy/single-host/backup.sh`):

```sh
BLOB_DIR="${ARCHWAY_FLOWS_BLOB_DIR:-/var/lib/archway-flows/blobs}"
STAGING_RE='\./[^/]+/\.[1-9][0-9]*-([0-9a-f]{16}|0|[1-9][0-9]{0,19})\.tmp'

(cd "$BLOB_DIR" && LC_ALL=C find . -regextype posix-extended \
  ! \( -regex "$STAGING_RE" -type f \) -print0) \
  | tar -czf "${OUT_DIR}/blobs-${STAMP}.tar.gz" -C "$BLOB_DIR" --no-recursion --null -T -

tar -tzf "${OUT_DIR}/blobs-${STAMP}.tar.gz" >/dev/null
```

*(For local dev runs using a `.flows-blobs` directory or the Docker `quickstart-blobs` volume, point `BLOB_DIR` at that path or run the `tar` inside a read-only container mount of `quickstart-blobs`.)*

### C. Encrypted `commerce-mcp` credentials vault backup

Copy only the AES-256-GCM ciphertext envelope (`mode 0600`) and verify it decrypts cleanly against your separately stored `COMMERCE_MCP_MASTER_KEY` without printing secrets:

```sh
VAULT_FILE="${COMMERCE_MCP_CREDENTIALS_FILE:-/etc/archway-flows/commerce-vault.enc.json}"
install -m 0600 "$VAULT_FILE" "${OUT_DIR}/commerce-vault-${STAMP}.enc.json"

pnpm --filter @archwayai/flows-commerce-mcp run seal-credentials -- \
  --verify "${OUT_DIR}/commerce-vault-${STAMP}.enc.json"
```

Store `COMMERCE_MCP_MASTER_KEY` in a separate secret manager or offline recovery kit (never inside `$OUT_DIR`).

### D. Temporal history & visibility considerations

- **Temporal Cloud:** Enable **Namespace Replication** and **Archival** in Temporal Cloud; Temporal persists execution histories, timers, and visibility indexes independently of Flows Postgres.
- **Self-hosted Temporal (Postgres persistence):** Back up both Temporal databases on the same schedule / PITR timeline as Flows Postgres:
  ```sh
  pg_dump --format=custom --file="${OUT_DIR}/temporal-history-${STAMP}.dump" "$TEMPORAL_DB_URL"
  pg_dump --format=custom --file="${OUT_DIR}/temporal-visibility-${STAMP}.dump" "$TEMPORAL_VISIBILITY_DB_URL"
  ```
  - **History vs. Visibility:** Temporal's `temporal` database is the source of truth for open workflows and timers; `temporal_visibility` (Postgres or OpenSearch) backs UI search and list filters. If visibility lags or is rebuilt, workflows still execute cleanly from history.
  - **Ordering with Flows Postgres:** When performing Point-in-Time Recovery (PITR), recover Flows Postgres to a timestamp **equal to or slightly after** Temporal's recovery timestamp. Because `fl_flow_versions` is strictly immutable and append-only, every `flow_version_id` pinned inside an open Temporal workflow is guaranteed to exist. After bringing the stack online, reconcile Temporal Schedules with `archway-flows apply <config.json> --live`.
- **Local Docker quickstart (`compose.quickstart.yml`):** Temporal uses an embedded SQLite file (`/data/temporal.db` on `quickstart-temporal-data`). Stop the `temporal` container first (or use SQLite online backup) before copying `/data/temporal.db`. Do not run `temporal server start-dev` for multi-node production.

### E. Seal checksum manifest

```sh
(cd "$OUT_DIR" && (sha256sum -- * 2>/dev/null || shasum -a 256 -- *) > SHA256SUMS)
```

---

## 4. Step-by-Step Restore Verification Drill

Run this drill on an **isolated host or disposable PostgreSQL 18 cluster** disconnected from live webhooks, live workers, and production Shopify stores. Never test a restore against a live cluster.

### Step 1: Verify checksums and prepare a clean PostgreSQL 18 database

Set `BACKUP_SET` to the backup directory (for example `/var/backups/archway-flows/backup-20261231T033000Z`), `RESTORE_PARENT` to a private scratch directory, and `ADMIN_CLUSTER_URL` to your disposable PostgreSQL 18 admin connection:

```bash
set -euo pipefail
umask 077

export BACKUP_SET="/var/backups/archway-flows/backup-20261231T033000Z"
export RESTORE_PARENT="/var/tmp/flows-restore-drill"
export DRILL_DB="archway_flows_restore_drill"
export ADMIN_CLUSTER_URL="postgresql://flows_admin@127.0.0.1:5432/postgres"
export RESTORE_DATABASE_URL="postgresql://flows_admin@127.0.0.1:5432/${DRILL_DB}"

mkdir -p "$RESTORE_PARENT"
chmod 700 "$RESTORE_PARENT"

cd "$BACKUP_SET"
(sha256sum --check --strict SHA256SUMS 2>/dev/null || shasum -a 256 --check SHA256SUMS)

# Create a completely clean target database
psql "$ADMIN_CLUSTER_URL" -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS ${DRILL_DB};"
psql "$ADMIN_CLUSTER_URL" -v ON_ERROR_STOP=1 -c "CREATE DATABASE ${DRILL_DB};"
```

### Step 2: Restore the PostgreSQL 18 dump and re-apply role grants

Restore using `--exit-on-error --single-transaction --no-acl` (decrypting through `age -d -i "$AGE_IDENTITY"` first if the dump ends in `.age`). Then re-apply **only** `sql/setup-app-role.sql` and `sql/setup-backup-role.sql` with fresh drill passwords—do **not** rerun `0001_init.sql`..`0013_*.sql` on top of a restored dump:

```bash
DUMP_FILE="$(ls postgres-*.dump postgres-*.dump.age 2>/dev/null | head -n 1)"
if [[ "$DUMP_FILE" == *.age ]]; then
  age -d -i "${AGE_IDENTITY:?Set AGE_IDENTITY}" "$DUMP_FILE" \
    | pg_restore --exit-on-error --single-transaction --no-acl --dbname="$RESTORE_DATABASE_URL"
else
  pg_restore --exit-on-error --single-transaction --no-acl --dbname="$RESTORE_DATABASE_URL" "$DUMP_FILE"
fi

# Provision least-privilege drill roles (NOSUPERUSER NOBYPASSRLS for runtime, BYPASSRLS read-only for backup)
FLOWS_APP_PASSWORD="$(openssl rand -hex 24)"
FLOWS_BACKUP_PASSWORD="$(openssl rand -hex 24)"
export FLOWS_APP_PASSWORD FLOWS_BACKUP_PASSWORD

psql "$RESTORE_DATABASE_URL" -q -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
\getenv app_password FLOWS_APP_PASSWORD
SELECT set_config('flows.app_role', 'flows_app', true) IS NOT NULL AS role_set,
       set_config('flows.app_password', :'app_password', true) IS NOT NULL AS password_set;
\i /opt/archway-flows/sql/setup-app-role.sql
\getenv backup_password FLOWS_BACKUP_PASSWORD
SELECT set_config('flows.backup_role', 'flows_backup', true) IS NOT NULL AS backup_role_set,
       set_config('flows.backup_password', :'backup_password', true) IS NOT NULL AS backup_password_set;
\i /opt/archway-flows/sql/setup-backup-role.sql
COMMIT;
SQL
```

### Step 3: Restore blobs and verify the encrypted `commerce-mcp` vault

```bash
STAGE="$(mktemp -d "$RESTORE_PARENT/run.XXXXXXXX")"
mkdir -p "$STAGE/blobs"

BLOB_ARCHIVE="$(ls blobs-*.tar.gz blobs-*.tar.gz.age 2>/dev/null | head -n 1 || true)"
if [[ -n "$BLOB_ARCHIVE" ]]; then
  if [[ "$BLOB_ARCHIVE" == *.age ]]; then
    age -d -i "${AGE_IDENTITY:?Set AGE_IDENTITY}" "$BLOB_ARCHIVE" \
      | tar -xpzf - --no-same-owner -C "$STAGE/blobs"
  else
    tar -xpzf "$BLOB_ARCHIVE" --no-same-owner -C "$STAGE/blobs"
  fi
  # Enforce group-writable tenant dirs (2770) and read-only-for-backup blobs (0640) on the staged tree
  sudo find "$STAGE/blobs" -type d -exec chown flows-worker:flows-blobs {} + -exec chmod 2770 {} +
  sudo find "$STAGE/blobs" -type f -name '*.blob' -exec chown flows-worker:flows-blobs {} + -exec chmod 0640 {} +
fi

# Verify encrypted commerce-mcp vault decrypts cleanly without printing secrets
VAULT_BACKUP="$(ls commerce-vault-*.enc.json 2>/dev/null | head -n 1 || true)"
if [[ -n "$VAULT_BACKUP" ]]; then
  pnpm --filter @archwayai/flows-commerce-mcp run seal-credentials -- --verify "$VAULT_BACKUP"
fi
```

### Step 4: Verify `FORCE ROW LEVEL SECURITY` and tenant isolation on all 12 `fl_*` tables

Confirm every `fl_*` table kept both `ENABLE` and `FORCE ROW LEVEL SECURITY`, canonical `public.archway_org_id()` policies, valid indexes, and fail-closed runtime isolation:

```bash
psql "$RESTORE_DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
-- 1. All 12 fl_* tables MUST have relrowsecurity = true AND relforcerowsecurity = true
SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relname LIKE 'fl_%' AND c.relkind = 'r'
ORDER BY c.relname;

-- Fail loudly if any fl_* table is missing FORCE RLS
DO $$
DECLARE
  total_tables int;
  forced_tables int;
BEGIN
  SELECT COUNT(*), COUNT(*) FILTER (WHERE c.relrowsecurity AND c.relforcerowsecurity)
    INTO total_tables, forced_tables
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname LIKE 'fl_%' AND c.relkind = 'r';
  IF total_tables <> 12 OR forced_tables <> 12 THEN
    RAISE EXCEPTION 'FORCE RLS drill failed: %/% fl_* tables forced', forced_tables, total_tables;
  END IF;
END $$;

-- 2. All 12 tables must use the canonical tenant_isolation policy backed by public.archway_org_id()
SELECT tablename, policyname, qual, with_check
FROM pg_catalog.pg_policies
WHERE schemaname = 'public' AND tablename LIKE 'fl_%'
ORDER BY tablename;

-- 3. Zero invalid indexes after restore
SELECT COUNT(*) AS invalid_indexes
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
WHERE n.nspname = 'public' AND (NOT i.indisvalid OR NOT i.indisready);
SQL
```

Now verify fail-closed isolation as `flows_app` (unscoped read MUST return `0` rows even when rows exist):

```bash
export DRILL_APP_URL="postgresql://flows_app:${FLOWS_APP_PASSWORD}@127.0.0.1:5432/${DRILL_DB}"

# Unscoped query as flows_app MUST return 0 rows
UNSCOPED_COUNT="$(psql "$DRILL_APP_URL" -tAq -v ON_ERROR_STOP=1 -c "SELECT COUNT(*) FROM public.fl_flows;")"
test "$UNSCOPED_COUNT" = "0"

# Scoped query returns only the selected organization's rows
ORG_ID="$(psql "$RESTORE_DATABASE_URL" -tAq -v ON_ERROR_STOP=1 -c "SELECT org_id FROM public.fl_flows LIMIT 1;")"
if [[ -n "$ORG_ID" ]]; then
  psql "$DRILL_APP_URL" -v ON_ERROR_STOP=1 -v org_id="$ORG_ID" <<'SQL'
  BEGIN;
  SELECT set_config('app.org_id', :'org_id', true);
  SELECT COUNT(*) AS scoped_flows, COUNT(DISTINCT org_id) AS distinct_orgs FROM public.fl_flows;
  COMMIT;
SQL
fi
```

### Step 5: Verify pinned `flow_version_id` immutability triggers survive restore

Every active or historical Temporal run replays against its pinned `fl_flow_versions` snapshot. Confirm all 6 immutability triggers (`fl_flow_versions`, `fl_config_revisions`, `fl_audit_log`) survived `pg_restore` intact and actively block mutation—even as the database owner:

```bash
psql "$RESTORE_DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
-- 1. Verify all 6 immutability triggers are present and enabled (O = origin, A = always)
SELECT c.relname AS table_name, t.tgname, t.tgenabled
FROM pg_catalog.pg_trigger t
JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
WHERE NOT t.tgisinternal
  AND c.relname IN ('fl_flow_versions', 'fl_config_revisions', 'fl_audit_log')
ORDER BY c.relname, t.tgname;

-- 2. Verify zero orphaned runs reference a missing pinned flow_version_id
SELECT COUNT(*) AS orphaned_run_versions
FROM public.fl_runs r
LEFT JOIN public.fl_flow_versions v
  ON v.org_id = r.org_id AND v.flow_id = r.flow_id AND v.id = r.flow_version_id
WHERE v.id IS NULL;

-- 3. Active negative proof: UPDATE and DELETE on fl_flow_versions MUST raise an exception
DO $$
DECLARE
  sample_id text;
BEGIN
  SELECT id INTO sample_id FROM public.fl_flow_versions LIMIT 1;
  IF sample_id IS NULL THEN
    RAISE NOTICE 'No rows in fl_flow_versions to test row-level trigger; trigger catalog check passed.';
    RETURN;
  END IF;
  BEGIN
    UPDATE public.fl_flow_versions SET published_by = 'drill_tamper' WHERE id = sample_id;
    RAISE EXCEPTION 'FAIL: fl_flow_versions_immutable allowed UPDATE!';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'fl_flow_versions is immutable%' THEN
      RAISE;
    END IF;
  END;
  BEGIN
    DELETE FROM public.fl_flow_versions WHERE id = sample_id;
    RAISE EXCEPTION 'FAIL: fl_flow_versions_immutable allowed DELETE!';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'fl_flow_versions is immutable%' THEN
      RAISE;
    END IF;
  END;
  RAISE NOTICE 'PASS: fl_flow_versions immutability triggers blocked UPDATE and DELETE.';
END $$;
SQL
```

### Step 6: Boot an isolated `flows-api` against the restored DB and run `archway-flows list`

Start an isolated `flows-api` instance pointed at `DRILL_APP_URL` and `$STAGE/blobs` (with no outbound webhooks or live Temporal worker attached) and run the CLI verification checks:

```bash
export ARCHWAY_FLOWS_API_URL="http://127.0.0.1:4199"
export ARCHWAY_FLOWS_TOKEN="<drill-api-token>"

# 1. Readiness check (also enforces assertNonPrivilegedRuntimeRole on startup)
curl -fsS "${ARCHWAY_FLOWS_API_URL}/readyz"

# 2. List restored flows via the CLI
archway-flows list \
  --api "$ARCHWAY_FLOWS_API_URL" \
  --token "$ARCHWAY_FLOWS_TOKEN"

# 3. Verify recent runs and pinned flow_version_id records are readable
archway-flows runs --limit 20 \
  --api "$ARCHWAY_FLOWS_API_URL" \
  --token "$ARCHWAY_FLOWS_TOKEN"

# 4. Export restored flows and validate locally
archway-flows export \
  --out "$STAGE/restored-export.json" \
  --api "$ARCHWAY_FLOWS_API_URL" \
  --token "$ARCHWAY_FLOWS_TOKEN"
archway-flows validate "$STAGE/restored-export.json"
```

Optionally verify the restored role privilege catalog byte-for-byte against `sql/privileges.json`:

```bash
FLOWS_TEST_DATABASE_URL="$RESTORE_DATABASE_URL" pnpm db:privileges:check
```

### Step 7: Clean up the drill environment

Once all checks pass, stop the isolated `flows-api`, drop the drill database, and remove the scratch directory:

```bash
psql "$ADMIN_CLUSTER_URL" -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS ${DRILL_DB};"
rm -rf "$STAGE"
unset FLOWS_APP_PASSWORD FLOWS_BACKUP_PASSWORD DRILL_APP_URL
```

---

## Related Documentation

- [Single-Host Deployment Guide](../deploy/single-host/README.md) — Systemd setup, least-privilege env splitting, and blob permission model.
- [Database Architecture (PostgreSQL 18)](database.md) — `FORCE ROW LEVEL SECURITY`, `public.archway_org_id()`, migration phases, and `sql/privileges.json`.
- [Operations and Autoscaling](OPERATIONS-AUTOSCALING.md) — Shared RWX blob storage, reference-aware GC, and rolling upgrades.
