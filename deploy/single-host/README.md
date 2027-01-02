# Single-Host Deployment for Archway Flows

This directory ships a turnkey Docker Compose launcher (`up.sh`), hardened systemd unit files, and an atomic nightly backup script for running Archway Flows on a single host alongside Postgres 18 and Temporal.

## Docker Compose Quickstart (`up.sh`)

Run the full standalone stack (Postgres 18 with FORCE RLS, Temporal, `commerce-mcp`, `flows-api`, `flows-worker`, and `flows-studio`) on loopback with generated mode-600 secrets:

```sh
# Auto-probes pullable prebuilt GHCR images (docker-compose.prebuilt.yml, default tag: edge —
# the rolling 5-image multi-arch main channel) and falls back to local build (compose.quickstart.yml)
# only on manifest/pull failure
./deploy/single-host/up.sh

# Explicitly pull prebuilt multi-arch GHCR images (all 5 targets on linux/amd64 and linux/arm64, default tag: edge)
./deploy/single-host/up.sh --prebuilt

# Pin a stable 5-image release tag (v0.2.0+ or latest once cut) or main commit tag (sha-<40-hex>) from GHCR
# (Note: v0.1.0 predates flows-commerce-mcp and flows-agent-worker)
./deploy/single-host/up.sh --prebuilt --tag v0.2.0
./deploy/single-host/up.sh --prebuilt --tag latest
./deploy/single-host/up.sh --prebuilt --tag sha-<40-hex-commit>

# Explicitly build all containers locally from source
./deploy/single-host/up.sh --build
```

`docker-compose.prebuilt.yml` is the single canonical prebuilt Compose stack (with `compose.ghcr.yml` maintained as a thin `include:` compatibility wrapper rendering identically on both the default profile and `--profile agents`). It shares the exact same service names, volumes (`quickstart-pg-data`, `quickstart-temporal-data`, `quickstart-blobs`), environment variables, and `/sql/migrations.json` bootstrap as `compose.quickstart.yml`, so you can switch between `--prebuilt` and `--build` without losing state. Image pull (`docker compose pull`) is separated from service startup (`docker compose up -d --no-build --wait`): once prebuilt images pull cleanly, any startup, healthcheck, or migration failure exits non-zero immediately with container `ps`/`logs` commands rather than falling back to a local `--build`. If `.env` already sets a non-blank `ARCHWAY_FLOWS_INGRESS_TARGETS_JSON`, `up.sh` preserves multi-org ingress without generating a conflicting `ARCHWAY_FLOWS_WEBHOOK_SECRET`. For managed cloud PaaS templates (Fly.io, Render, Railway, DigitalOcean App Platform), see [`../cloud/README.md`](../cloud/README.md).

### Customizing Compose worker tokens, Temporal ports, drain overrides, and the `agents` profile

Both `docker-compose.prebuilt.yml` and `compose.quickstart.yml` forward `TEMPORAL_ADDRESS` (default `temporal:7233`), `TEMPORAL_PORT` (falling back to `FLOWS_TEMPORAL_PORT`, then `7233`), `ARCHWAY_CONNECT_TOKEN_DEMO`, `ARCHWAY_FLOWS_DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED`, and `ARCHWAY_FLOWS_DRAIN_CONFIRM_DEFAULT_QUEUE` to `flows-worker`, and forward `ARCHWAY_FLOWS_API_URL`, `ARCHWAY_FLOWS_STANDALONE_APPROVALS`, `ACTION_LEDGER_URL`, and `ACTION_LEDGER_API_KEY` to `agent-worker` under `--profile agents`.

For additional per-org `ARCHWAY_CONNECT_TOKEN_<ORG>` secrets or a dedicated Temporal drain override without editing the tracked Compose files, layer a local `compose.override.yml`:

```yaml
services:
  flows-worker:
    environment:
      # Forward extra per-tenant Connect bearer tokens referenced by ARCHWAY_FLOWS_CONNECT_BINDINGS
      ARCHWAY_CONNECT_TOKEN_ACME: "${ARCHWAY_CONNECT_TOKEN_ACME:?Set ARCHWAY_CONNECT_TOKEN_ACME in .env}"
      # Optional: run a dedicated drain worker on an isolated queue (never on default prod queues)
      # TEMPORAL_TASK_QUEUE: "archway-flows-drain-0b082ad0"
      # ARCHWAY_FLOWS_DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED: "1"
```

Run with `docker compose -f docker-compose.prebuilt.yml -f compose.override.yml up -d --no-build --wait` (or add `--profile agents` to start `agent-worker`).

## Bare-Metal Systemd Prerequisites

- Postgres 18 with the control plane migrations applied according to the unified manifest `sql/migrations.json` (transactional `sql/0001_init.sql`, `sql/0002_phase1_runtime.sql`, `sql/0003_phase4_quotas_audit.sql`, `sql/0004_perf_quota_rpcs.sql`, `sql/0005_agent_ops_quota_reap_ids.sql`, `sql/0009_enc_kv_webhook_secret_ref.sql`, `sql/0010_harden_definer_search_path_and_temp.sql`, `sql/0011_table_comments.sql`, `sql/0012_rls_org_helper.sql`, `sql/setup-app-role.sql`, `sql/setup-backup-role.sql`, and concurrent `sql/0006_agent_callback_indexes.sql`, `sql/0007_replay_audit_index.sql`, `sql/0008_run_list_indexes.sql`, and `sql/0013_callback_provenance_audit_index.sql`).
- A Temporal namespace (Temporal Cloud or a local Temporal server).
- Node.js 24 LTS (`>=24.0.0`) and the compiled `flows-worker` and `flows-js-runner` release binaries installed in `/usr/local/bin/`.
- Optional: `age` installed on `PATH` if enabling at-rest backup encryption via `BACKUP_AGE_RECIPIENT`.

## Setup Steps

1. Create isolated system accounts and groups (one per service plus a dedicated `flows-blobs` group so `flows-backup` can read blobs without accessing `worker.env`):

```sh
sudo groupadd --system flows-blobs
for svc in flows-api flows-worker flows-studio flows-backup; do
  sudo groupadd --system "$svc"
  sudo useradd --system --gid "$svc" --home-dir /var/lib/archway-flows --shell /usr/sbin/nologin "$svc"
done
sudo install -d -o flows-worker -g flows-blobs -m 2750 /var/lib/archway-flows
sudo install -d -o flows-worker -g flows-blobs -m 2770 /var/lib/archway-flows/blobs
sudo install -d -o flows-backup -g flows-backup -m 0700 /var/backups/archway-flows
sudo install -d -o root -g root -m 0755 /etc/archway-flows
```

2. Build the repository in `/opt/archway-flows` and install the Rust worker binary:

```sh
cd /opt/archway-flows
pnpm install --frozen-lockfile
pnpm -r build
cargo build --release --locked -p flows-worker --bin flows-worker
cargo build --release --locked -p flows-js-runner --bin flows-js-runner
sudo install -m 0755 target/release/flows-worker /usr/local/bin/flows-worker
sudo install -m 0755 target/release/flows-js-runner /usr/local/bin/flows-js-runner
sudo chmod 0755 /opt/archway-flows/deploy/single-host/backup.sh
```

3. Generate database credentials once into root-only shell variables and bootstrap Postgres 18 (`flows_app` for runtime, `flows_backup` for read-only cross-tenant dumps):

```sh
umask 077
FLOWS_APP_PASSWORD="$(openssl rand -hex 24)"
FLOWS_BACKUP_PASSWORD="$(openssl rand -hex 24)"
export FLOWS_APP_PASSWORD FLOWS_BACKUP_PASSWORD

psql "$ADMIN_DATABASE_URL" -q -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('archway-flows:schema-bootstrap', 0));
\i /opt/archway-flows/sql/0001_init.sql
\i /opt/archway-flows/sql/0002_phase1_runtime.sql
\i /opt/archway-flows/sql/0003_phase4_quotas_audit.sql
\i /opt/archway-flows/sql/0004_perf_quota_rpcs.sql
\i /opt/archway-flows/sql/0005_agent_ops_quota_reap_ids.sql
\i /opt/archway-flows/sql/0009_enc_kv_webhook_secret_ref.sql
\i /opt/archway-flows/sql/0010_harden_definer_search_path_and_temp.sql
\i /opt/archway-flows/sql/0011_table_comments.sql
\i /opt/archway-flows/sql/0012_rls_org_helper.sql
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
for idx in fl_state_kv_agent_cb_outbox_due_idx fl_state_kv_agent_cb_outbox_lease_idx fl_runs_org_terminal_finished_idx fl_dedupe_keys_agent_cb_expires_idx fl_state_kv_agent_cb_approval_ts_expires_idx fl_audit_log_replay_org_resource_idx fl_audit_log_agent_trigger_org_resource_idx fl_audit_log_callback_delivered_idx fl_dedupe_keys_agent_cb_sent_run_idx fl_state_kv_agent_cb_outbox_run_idx fl_runs_org_started_idx fl_audit_log_callback_provenance_idx; do
  invalid=$(psql "$ADMIN_DATABASE_URL" -tAq -v ON_ERROR_STOP=1 -c "SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid WHERE n.nspname = 'public' AND c.relname = '${idx}' AND NOT i.indisvalid;")
  if [ "$invalid" = "1" ]; then
    psql "$ADMIN_DATABASE_URL" -q -v ON_ERROR_STOP=1 -c "DROP INDEX CONCURRENTLY IF EXISTS public.\"${idx}\";"
  fi
done
psql "$ADMIN_DATABASE_URL" -q -v ON_ERROR_STOP=1 -f /opt/archway-flows/sql/0006_agent_callback_indexes.sql
psql "$ADMIN_DATABASE_URL" -q -v ON_ERROR_STOP=1 -f /opt/archway-flows/sql/0007_replay_audit_index.sql
psql "$ADMIN_DATABASE_URL" -q -v ON_ERROR_STOP=1 -f /opt/archway-flows/sql/0008_run_list_indexes.sql
psql "$ADMIN_DATABASE_URL" -q -v ON_ERROR_STOP=1 -f /opt/archway-flows/sql/0013_callback_provenance_audit_index.sql
valid_count=$(psql "$ADMIN_DATABASE_URL" -tAq -v ON_ERROR_STOP=1 -c "SELECT COUNT(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid WHERE n.nspname = 'public' AND c.relname IN ('fl_state_kv_agent_cb_outbox_due_idx','fl_state_kv_agent_cb_outbox_lease_idx','fl_runs_org_terminal_finished_idx','fl_dedupe_keys_agent_cb_expires_idx','fl_state_kv_agent_cb_approval_ts_expires_idx','fl_audit_log_replay_org_resource_idx','fl_audit_log_agent_trigger_org_resource_idx','fl_audit_log_callback_delivered_idx','fl_dedupe_keys_agent_cb_sent_run_idx','fl_state_kv_agent_cb_outbox_run_idx','fl_runs_org_started_idx','fl_audit_log_callback_provenance_idx') AND i.indisvalid;")
[ "$valid_count" = "12" ]
```

4. Provision the four least-privilege environment files (see `deploy/single-host/flows.env.example` for every key):

```sh
sudo install -o root -g flows-api -m 0640 /dev/null /etc/archway-flows/api.env
sudo install -o root -g flows-worker -m 0640 /dev/null /etc/archway-flows/worker.env
sudo install -o root -g flows-studio -m 0640 /dev/null /etc/archway-flows/studio.env
sudo install -o flows-backup -g flows-backup -m 0600 /dev/null /etc/archway-flows/backup.env
```

Write `DATABASE_URL=postgresql://flows_app:${FLOWS_APP_PASSWORD}@127.0.0.1:5432/archway_flows` into `/etc/archway-flows/api.env` and `BACKUP_DATABASE_URL=postgresql://flows_backup:${FLOWS_BACKUP_PASSWORD}@127.0.0.1:5432/archway_flows` into `/etc/archway-flows/backup.env`, then `unset FLOWS_APP_PASSWORD FLOWS_BACKUP_PASSWORD`. Never share `api.env`, `worker.env`, or `backup.env` with `flows-studio.service`.

Set `ARCHWAY_FLOWS_BLOB_DIR=/var/lib/archway-flows/blobs` in `api.env`, `worker.env` and `backup.env`. Omitting it from `backup.env` silently produces a database-only backup. On upgrades, check the [blob directory and file modes](#backups-and-restore) before enabling the services. Existing files retain their original permissions.

5. Install and enable the systemd units:

```sh
sudo cp /opt/archway-flows/deploy/single-host/*.service /opt/archway-flows/deploy/single-host/*.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now flows-api.service flows-worker@1.service flows-studio.service flows-backup.timer
```

## Route signed ingress for multiple organizations

Set `ARCHWAY_FLOWS_INGRESS_TARGETS_JSON` in `api.env` to a nonempty JSON object keyed by URL slug. With `ARCHWAY_CONSOLE_ISSUER`, `ARCHWAY_CONSOLE_JWKS_URL`, and `ARCHWAY_CONSOLE_RESOURCE_URI` configured, this map can replace the single-tenant ingress settings. See the two-organization example in [flows.env.example](flows.env.example).

| Field | Used for |
| --- | --- |
| `orgId` | Required tenant ID. Use 1 to 128 ASCII letters, digits, dashes, or underscores. The API reserves `_sys_agent_callbacks`. |
| `webhookSecret` | Required signing key for `/v1/ingress/connections/{slug}` and its consent-withdrawal route. |
| `ledgerWebhookSecret` | Optional signing key for `/v1/ingress/action-ledger/{slug}`. Omit it to disable callbacks for this slug. |

Use 1 to 64 lowercase ASCII letters, digits, dashes, or underscores for each slug. The names `__proto__`, `constructor`, and `prototype` are reserved. Give each tenant and each endpoint type its own random key of at least 32 UTF-8 bytes. Unknown slugs and invalid signatures receive HTTP 401.

During migration, you can keep a single-tenant target alongside the map. Its slug comes from `ARCHWAY_FLOWS_INGRESS_ORG_SLUG` and defaults to `ARCHWAY_FLOWS_ORG_ID` when unset. Duplicate slugs and invalid map entries stop the API at startup. Restart the API after changing the map.

## Hosting Forms and Chat Publicly

Customers can open hosted forms and chats without signing in. Only these Studio paths are safe to serve without auth:

- `/forms/*`
- `/chat/*`
- `/api/public/*`
- `/_next/static/*` (the page scripts and styles; without them a hosted page stays on "Loading")

When you expose them through a reverse proxy:

- Use Console sign-in on any public host. Set the `ARCHWAY_CONSOLE_*` keys in `studio.env` and leave `ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY` unset, so Studio never attaches `ARCHWAY_FLOWS_TOKEN` to a visitor's request. Single-tenant proxying is only for hosts reachable on loopback or a private network.
- Keep Console sign-in or reverse-proxy auth on `/api/flows/*`, `/settings`, and every editor and run route (`/`, `/flows/*`, `/runs/*`, `/templates/*`, `/app-steps/*`, `/extensions/*`). Route only the four public paths above around that auth.
- Set `ARCHWAY_FLOWS_STUDIO_ALLOWED_HOSTS` in `studio.env` to the exact public `host[:port]` (comma-separated for several). Studio refuses every POST from a host that is not loopback and not listed, so hosted forms and chat answer `403` without it.
- Set `ARCHWAY_FLOWS_FORWARDED_IP_SECRET` in `studio.env` to a dedicated signing key shared between Studio and the API (at least 32 bytes, separate from `ARCHWAY_FLOWS_INTERNAL_SECRET`). Studio signs the resolved client IP with `x-archway-forwarded-for` and `x-archway-forwarded-signature` on requests to the API. Required in production for `/api/public/*` alongside `ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER` or `ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS`; missing or shorter than 32 bytes answers `503`.
- Tell Studio where the real client IP comes from, so per-visitor rate limits count real callers. In production `/api/public/*` answers `503` until exactly one of these is set in `studio.env` to a valid value. An unknown header name or an out-of-range hop count also gives `503`.
  - `ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER`: a single header your edge always overwrites with the connecting address. Allowed values are `cf-connecting-ip`, `do-connecting-ip`, `true-client-ip`, and `x-real-ip`. Studio reads only that header. Common choices:
    - Cloudflare: `cf-connecting-ip`.
    - DigitalOcean App Platform: `do-connecting-ip`.
    - Nginx (`proxy_set_header X-Real-IP $remote_addr;`) or Caddy (`header_up X-Real-IP {remote_host}`): `x-real-ip`.
    - Any other edge: check its own documentation that it overwrites, not appends to, the header you name.
  - `ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS`: the number of trusted proxies that append to `X-Forwarded-For`, from `1` to `16`. Studio takes the entry that many places from the right and ignores anything the caller put further left. A list shorter than the hop count gives no client address. It also ignores `X-Real-IP`.
- Studio counts an IPv6 visitor by its `/64` prefix and reads `::ffff:` addresses as IPv4. It forwards only the resolved client IP to the API. Requests with no trusted IP share one `direct` rate-limit bucket.
- Studio stops reading a request body after 10 seconds and answers `408`.

## Caller Address for Public Forms and Chat

Set the source of the caller address in `/etc/archway-flows/api.env` so that per-address rate limits and per-link reply limits count real callers:

| Host in front of the API | Setting |
| --- | --- |
| Cloudflare (proxied) | `ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER=cf-connecting-ip`, only when the origin accepts connections from Cloudflare alone |
| DigitalOcean App Platform | `ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER=do-connecting-ip`; `X-Forwarded-For` reflects the ingress server |
| Nginx or Caddy | `ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER=x-real-ip`, with the proxy setting it from `$remote_addr` |
| Several proxies in a row | `ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS=<number of proxies>`; the address is read from the right of `X-Forwarded-For` |

Without either setting the API ignores `cf-connecting-ip`, `x-real-ip` and `x-forwarded-for`, and counts callers by the peer address of the connection.

To forward a verified caller address from a trusted upstream service, set `ARCHWAY_FLOWS_FORWARDED_IP_SECRET` (minimum 32 bytes) in `api.env`. The upstream signs the address into the `x-archway-forwarded-for` and `x-archway-forwarded-signature` headers. During key rotation, add the previous secret to `ARCHWAY_FLOWS_FORWARDED_IP_SECRET_PREVIOUS` (comma-separated).

## Scaling Workers on One Host

Start additional worker instances with `systemctl enable --now flows-worker@{1..4}` (valid range: `1..=64`). Instance `i` binds its internal HTTP bridge to `127.0.0.1:$((7233 + i))` and shares `/var/lib/archway-flows/blobs` (`2770 flows-worker:flows-blobs`, writable by `flows-api` and `flows-worker`, mounted read-only by `flows-backup`). Point `ARCHWAY_FLOWS_BRIDGE_URL` to `http://127.0.0.1:7234` or a local upstream load balancer across active instances.

## Backups and Restore

`flows-backup.timer` runs `backup.sh` nightly at 03:30 UTC with up to ten minutes of jitter. It stages a PostgreSQL dump and, when configured, a blob archive. Plain backups use `pg_restore --list` and `tar -tzf`. With `BACKUP_AGE_RECIPIENT` set, the script streams both outputs through `age` and checks the producer and encryption exit codes. It writes `SHA256SUMS` over the stored files, publishes the set by rename and then prunes sets older than `BACKUP_RETENTION_DAYS` (default 14).

### Rehearse recovery on an isolated host

Use a trusted backup set. Keep the test host disconnected from live workers and external destinations. Prepare an empty PostgreSQL 18 database on a disposable cluster with the original owner roles. Use a restore administrator with permission to restore ownership. Keep passwords out of command arguments.

Set `BACKUP_SET` to one absolute `backup-YYYYMMDDTHHMMSSZ` directory and `RESTORE_PARENT` to a private, absolute scratch directory on encrypted storage. Set `RESTORE_DATABASE_URL` to the empty test database. For encrypted sets, set `AGE_IDENTITY` to the local identity file path. Only set `BLOBS_CONFIGURED=no` for a source that never used externalized blobs. Run the following in a fresh Bash shell as the restore operator.

```bash
set -euo pipefail
umask 077
: "${BACKUP_SET:?}" "${RESTORE_PARENT:?}" "${RESTORE_DATABASE_URL:?}"
[[ "$BACKUP_SET" == /* && "$RESTORE_PARENT" == /* ]] || exit 1
cd "$BACKUP_SET"
[[ "${PWD##*/}" =~ ^backup-([0-9]{8}T[0-9]{6}Z)$ ]] || exit 1
stamp=${BASH_REMATCH[1]}
dump="postgres-$stamp.dump"
blobs="blobs-$stamp.tar.gz"
suffix=
if [[ -f "$dump.age" ]]; then
  : "${AGE_IDENTITY:?}"
  suffix=.age
  [[ ! -e "$dump" && ! -e "$blobs" ]] || exit 1
else
  [[ ! -e "$blobs.age" ]] || exit 1
fi

files=("$dump$suffix")
case "${BLOBS_CONFIGURED:-yes}" in
  yes) files+=("$blobs$suffix") ;;
  no) [[ ! -e "$blobs$suffix" ]] || exit 1 ;;
  *) exit 1 ;;
esac
sha256sum --check --strict SHA256SUMS
for file in "${files[@]}"; do
  [[ -s "$file" ]] || exit 1
  awk -v name="$file" '$2 == name {found++} END {exit (found != 1)}' SHA256SUMS
done

read_archive() {
  if [[ "$suffix" == .age ]]; then
    age -d -i "$AGE_IDENTITY" "$1.age"
  else
    cat "$1"
  fi
}

stage=$(mktemp -d "$RESTORE_PARENT/flows-restore.XXXXXXXX")
printf 'Private recovery directory: %s\n' "$stage"
if [[ "${BLOBS_CONFIGURED:-yes}" == yes ]]; then
  mkdir "$stage/blobs"
  read_archive "$blobs" | tar -xpzf - --no-same-owner -C "$stage/blobs"
fi
read_archive "$dump" | pg_restore --exit-on-error --single-transaction --no-acl --dbname="$RESTORE_DATABASE_URL"
```

Stop on any error. Start a new drill with fresh destinations if a restore fails. Reapply the `sql/setup-app-role.sql` and `sql/setup-backup-role.sql` portions of setup step 3 on the isolated cluster using fresh test credentials. The restore skips archived grants. Do not rerun the schema migrations on the restored schema.

### Check the restored files and roles

The `-p` flag preserves archived modes under umask 077. It also preserves old 0600 files. Have the test host administrator set ownership and modes **only on the staged blob tree** before exposing it to the test services. For a database-only source skip these commands and confirm that the database has no external blob references.

```bash
root="${stage:?}/blobs"
sudo find "$root" -type d -exec chown flows-worker:flows-blobs {} + -exec chmod 2770 {} +
sudo find "$root" -type f -name '*.blob' -exec chown flows-worker:flows-blobs {} + -exec chmod 0640 {} +
```

Keep the private scratch parent closed. Mount the staged tree in the isolated test services at the configured blob path. The parent `/var/lib/archway-flows` stays 2750. The blob root and tenant directories need 2770 for group writes and group inheritance.

1. Compare row counts and stored references across at least two organizations. As `flows_app`, confirm that an unscoped read returns no tenant rows.
2. With the test services' actual users and supplementary groups, read restored payloads through the API and worker. Check each reference's byte count and digest. Write one synthetic payload with each service and read it with the other.
3. Check that `flows-backup` can archive those payloads through its read-only mount. Verify that the new set contains both artifacts. A database restore alone cannot recover missing payloads.
