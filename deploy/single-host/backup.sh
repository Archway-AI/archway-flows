#!/bin/sh
# Nightly backup for Archway Flows: custom-format Postgres 18 dump and optional
# externalized blob store archive, keeping 14 days by default.
# Requires: pg_dump on PATH and BACKUP_DATABASE_URL (or DATABASE_URL) in the environment.
# Note: use the schema-owner or dedicated backup role for BACKUP_DATABASE_URL so dumps
# include all tenants across FORCE ROW LEVEL SECURITY tables.
set -eu
umask 077

BACKUP_DIR="${BACKUP_DIR:-/var/backups/archway-flows}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
BLOB_DIR="${ARCHWAY_FLOWS_BLOB_DIR:-}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

case "$RETENTION_DAYS" in
  ""|*[!0-9]*)
    echo "backup: BACKUP_RETENTION_DAYS must be a non-negative integer" >&2
    exit 1
    ;;
esac

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

# Percent-decode any embedded :password@ segment into PGPASSWORD so the database
# password never appears in pg_dump argv or /proc/<pid>/cmdline.
uri_decode() {
  str="$1"
  out=""
  while [ -n "$str" ]; do
    case "$str" in
      %[0-9A-Fa-f][0-9A-Fa-f]*)
        hex="${str#%}"
        hex="${hex%"${hex#??}"}"
        oct="$(printf '%o' "0x$hex")"
        out="${out}$(printf "\\$oct")"
        str="${str#???}"
        ;;
      *)
        ch="${str%"${str#?}"}"
        out="${out}${ch}"
        str="${str#?}"
        ;;
    esac
  done
  printf '%s' "$out"
}

PG_DSN="${BACKUP_DATABASE_URL:-${DATABASE_URL:-}}"
if [ -z "$PG_DSN" ]; then
  echo "backup: set BACKUP_DATABASE_URL or DATABASE_URL" >&2
  exit 1
fi

case "$PG_DSN" in
  *://*)
    scheme="${PG_DSN%%://*}"
    rest="${PG_DSN#*://}"
    authority="${rest%%[/?]*}"
    suffix="${rest#"$authority"}"
    case "$authority" in
      *@*)
        userinfo="${authority%@*}"
        hostport="${authority##*@}"
        case "$userinfo" in
          *:*)
            pg_user="${userinfo%%:*}"
            pg_pass="$(uri_decode "${userinfo#*:}")"
            export PGPASSWORD="$pg_pass"
            PG_DSN="${scheme}://${pg_user}@${hostport}${suffix}"
            ;;
        esac
        ;;
    esac
    ;;
esac

pg_dump --format=custom --file="$BACKUP_DIR/postgres-$STAMP.dump" "$PG_DSN"

status=0
find "$BACKUP_DIR" -name 'postgres-*.dump' -mtime +"$RETENTION_DAYS" -delete || {
  echo "backup: failed to prune old Postgres dumps in $BACKUP_DIR" >&2
  status=1
}

if [ -n "$BLOB_DIR" ] && [ -d "$BLOB_DIR" ]; then
  tar -czf "$BACKUP_DIR/blobs-$STAMP.tar.gz" -C "$BLOB_DIR" .
  find "$BACKUP_DIR" -name 'blobs-*.tar.gz' -mtime +"$RETENTION_DAYS" -delete || {
    echo "backup: failed to prune old blob archives in $BACKUP_DIR" >&2
    status=1
  }
fi

if [ "$status" -eq 0 ]; then
  echo "backup $STAMP done"
fi
exit "$status"
