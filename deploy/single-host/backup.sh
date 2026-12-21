#!/bin/sh
# Nightly atomic backup for Archway Flows: custom-format Postgres 18 dump,
# optional externalized blob store archive, pg_restore validation, optional age
# encryption, SHA-256 checksum manifest, and post-publish 14-day retention pruning.
#
# Required env:
#   BACKUP_DATABASE_URL  DSN using the dedicated flows_backup role (sql/setup-backup-role.sql).
#                        Do NOT pass the runtime flows_app role (FORCE RLS hides all rows).
# Optional env:
#   BACKUP_DIR            Destination root (default: /var/backups/archway-flows)
#   BACKUP_RETENTION_DAYS Days to keep published backup sets (default: 14)
#   ARCHWAY_FLOWS_BLOB_DIR Path to externalized blob store; if set, must exist and be readable.
#   BACKUP_AGE_RECIPIENT  If set, encrypts archives with `age -r "$BACKUP_AGE_RECIPIENT"`.
set -eu
umask 077

BACKUP_DIR="${BACKUP_DIR:-/var/backups/archway-flows}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
BLOB_DIR="${ARCHWAY_FLOWS_BLOB_DIR:-}"
AGE_RECIPIENT="${BACKUP_AGE_RECIPIENT:-}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

case "$RETENTION_DAYS" in
  ""|*[!0-9]*)
    echo "backup: BACKUP_RETENTION_DAYS must be a non-negative integer" >&2
    exit 1
    ;;
esac

PG_DSN="${BACKUP_DATABASE_URL:-}"
if [ -z "$PG_DSN" ]; then
  echo "backup: BACKUP_DATABASE_URL is required (use dedicated flows_backup role from sql/setup-backup-role.sql)" >&2
  exit 1
fi

if [ -n "$BLOB_DIR" ] && [ ! -d "$BLOB_DIR" ]; then
  echo "backup: configured ARCHWAY_FLOWS_BLOB_DIR does not exist: $BLOB_DIR" >&2
  exit 1
fi

if [ -n "$AGE_RECIPIENT" ] && ! command -v age >/dev/null 2>&1; then
  echo "backup: BACKUP_AGE_RECIPIENT is set but age is not installed" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

# Percent-decode embedded :password@ into PGPASSWORD so the password never appears in argv.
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

case "$PG_DSN" in
  *://*)
    scheme="${PG_DSN%%://*}"
    rest="${PG_DSN#*://}"
    authority="${rest%%[/?]*}"
    suffix="${rest#"$authority"}"
    case "$suffix" in
      *@*)
        echo "backup: unencoded '/' or '?' detected in BACKUP_DATABASE_URL credentials; percent-encode passwords" >&2
        exit 1
        ;;
    esac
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

STAGE_DIR="$(mktemp -d "$BACKUP_DIR/.staging-$STAMP-XXXXXX")"
cleanup() {
  rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

DUMP_RAW="$STAGE_DIR/postgres-$STAMP.dump"
pg_dump --format=custom --file="$DUMP_RAW" "$PG_DSN"
pg_restore --list "$DUMP_RAW" >/dev/null

if [ -n "$AGE_RECIPIENT" ]; then
  age -r "$AGE_RECIPIENT" -o "$DUMP_RAW.age" "$DUMP_RAW"
  rm -f "$DUMP_RAW"
fi

if [ -n "$BLOB_DIR" ]; then
  BLOBS_RAW="$STAGE_DIR/blobs-$STAMP.tar.gz"
  tar -czf "$BLOBS_RAW" -C "$BLOB_DIR" .
  tar -tzf "$BLOBS_RAW" >/dev/null
  if [ -n "$AGE_RECIPIENT" ]; then
    age -r "$AGE_RECIPIENT" -o "$BLOBS_RAW.age" "$BLOBS_RAW"
    rm -f "$BLOBS_RAW"
  fi
fi

(
  cd "$STAGE_DIR"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- * > SHA256SUMS
  else
    shasum -a 256 -- * > SHA256SUMS
  fi
)

FINAL_DIR="$BACKUP_DIR/backup-$STAMP"
mv "$STAGE_DIR" "$FINAL_DIR"
trap - EXIT

status=0
find "$BACKUP_DIR" -maxdepth 1 -type d -name 'backup-*' -mtime +"$RETENTION_DAYS" -exec rm -rf {} + || {
  echo "backup: failed to prune old backup sets in $BACKUP_DIR" >&2
  status=1
}

if [ "$status" -eq 0 ]; then
  echo "backup $STAMP published to $FINAL_DIR"
fi
exit "$status"
