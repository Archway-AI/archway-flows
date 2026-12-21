# Single-Host Deployment for Archway Flows

This directory ships hardened systemd unit files and a nightly backup script for running Archway Flows on a single Linux host (Ubuntu 24.04 or Debian 12+) alongside Postgres 18 and Temporal.

## Prerequisites

- Postgres 18 with the control plane migrations applied (`sql/0001_init.sql`, `sql/0002_phase1_runtime.sql`, `sql/0003_phase4_quotas_audit.sql`, and `sql/setup-app-role.sql`).
- A Temporal namespace (Temporal Cloud or a local Temporal server).
- Node.js 24 LTS (`>=24.0.0`) and the compiled `flows-worker` release binary installed at `/usr/local/bin/flows-worker`.
- Dedicated system user `flows` and group `flows`.

## Setup Steps

1. Create the service accounts and directories:

```sh
sudo useradd --system --home-dir /var/lib/archway-flows --shell /usr/sbin/nologin flows
sudo useradd --system --gid flows --home-dir /var/backups/archway-flows --shell /usr/sbin/nologin flows-backup
sudo install -d -o flows -g flows -m 0750 /var/lib/archway-flows /var/lib/archway-flows/blobs
sudo install -d -o flows-backup -g flows-backup -m 0700 /var/backups/archway-flows
sudo install -d -o root -g flows -m 0750 /etc/archway-flows
```

2. Build the repository in `/opt/archway-flows` and install the Rust worker binary:

```sh
cd /opt/archway-flows
pnpm install --frozen-lockfile
pnpm -r build
cargo build --release --locked -p flows-worker --bin flows-worker
sudo install -m 0755 target/release/flows-worker /usr/local/bin/flows-worker
```

3. Apply Postgres 18 migrations using your schema-owner role (`flows_admin`), setting `FLOWS_APP_PASSWORD` to a random password of at least 16 characters:

```sh
FLOWS_APP_PASSWORD="$(openssl rand -hex 24)" \
psql "$ADMIN_DATABASE_URL" -q -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('archway-flows:schema-bootstrap', 0));
\i /opt/archway-flows/sql/0001_init.sql
\i /opt/archway-flows/sql/0002_phase1_runtime.sql
\i /opt/archway-flows/sql/0003_phase4_quotas_audit.sql
\getenv app_password FLOWS_APP_PASSWORD
SELECT set_config('flows.app_role', 'flows_app', true) IS NOT NULL AS role_set,
       set_config('flows.app_password', :'app_password', true) IS NOT NULL AS password_set;
\i /opt/archway-flows/sql/setup-app-role.sql
COMMIT;
SQL
```

4. Configure `/etc/archway-flows/flows.env` and `/etc/archway-flows/backup.env`:

```sh
sudo install -o root -g flows -m 0640 /opt/archway-flows/deploy/single-host/flows.env.example /etc/archway-flows/flows.env
sudo install -o flows-backup -g flows-backup -m 0600 /dev/null /etc/archway-flows/backup.env
sudo chmod 0755 /opt/archway-flows/deploy/single-host/backup.sh
```

Populate `DATABASE_URL` in `/etc/archway-flows/flows.env` with the non-privileged `flows_app` credentials. Place `BACKUP_DATABASE_URL` (schema-owner or dedicated read-all backup role) and `ARCHWAY_FLOWS_BLOB_DIR=/var/lib/archway-flows/blobs` exclusively in `/etc/archway-flows/backup.env` so API, worker, and Studio processes cannot read backup credentials.

5. Install and enable the systemd units:

```sh
sudo cp /opt/archway-flows/deploy/single-host/*.service /opt/archway-flows/deploy/single-host/*.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now flows-api.service flows-worker@1.service flows-studio.service flows-backup.timer
```

## Scaling Workers on One Host

Start additional worker instances with `systemctl enable --now flows-worker@{1..4}`. Instance `i` binds its internal HTTP bridge to `127.0.0.1:$((7233 + i))` and shares `/var/lib/archway-flows/blobs`. Point `ARCHWAY_FLOWS_BRIDGE_URL` to `http://127.0.0.1:7234` (or a local upstream load balancer across active instances).

## Backups and Restore

`flows-backup.timer` runs `/opt/archway-flows/deploy/single-host/backup.sh` nightly at 03:30 UTC (plus up to 10 minutes of jitter) and prunes archives older than 14 days. Verify dumps periodically by restoring into an isolated Postgres 18 database:

```sh
pg_restore --clean --if-exists --dbname="$RESTORE_DATABASE_URL" /var/backups/archway-flows/postgres-<timestamp>.dump
```
