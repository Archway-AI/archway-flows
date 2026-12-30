#!/bin/sh
# Nightly atomic backup for Archway Flows: custom-format Postgres 18 dump,
# optional externalized blob store archive, validation, optional streaming age
# encryption (no plaintext dump on disk when enabled), SHA-256 checksum manifest,
# and post-publish 14-day retention pruning.
#
# Required env:
#   BACKUP_DATABASE_URL   DSN using the dedicated flows_backup role (sql/setup-backup-role.sql).
#                         Do NOT pass the runtime flows_app role (FORCE RLS hides all rows).
# Optional env:
#   BACKUP_DIR            Destination root (default: /var/backups/archway-flows)
#   BACKUP_RETENTION_DAYS Days to keep published backup sets (default: 14)
#   ARCHWAY_FLOWS_BLOB_DIR Path to externalized blob store; if set, must exist and be readable.
#   BACKUP_AGE_RECIPIENT  If set, streams pg_dump and tar directly through `age -r`.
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

# Reap any stale staging directories left behind by a prior SIGKILL.
find "$BACKUP_DIR" -maxdepth 1 -type d -name '.staging-*' -mtime +1 -exec rm -rf {} + 2>/dev/null || true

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

if [ -n "$AGE_RECIPIENT" ]; then
  PG_OUT="$STAGE_DIR/postgres-$STAMP.dump.age"
  PG_RC_FILE="$STAGE_DIR/.pg_dump.rc"
  age_rc=0
  (
    pg_rc=0
    pg_dump --format=custom "$PG_DSN" || pg_rc=$?
    printf '%s' "$pg_rc" > "$PG_RC_FILE"
  ) | age -r "$AGE_RECIPIENT" -o "$PG_OUT" || age_rc=$?
  pg_rc="$(cat "$PG_RC_FILE" 2>/dev/null || echo 1)"
  rm -f "$PG_RC_FILE"
  if [ "$age_rc" -ne 0 ] || [ ! -s "$PG_OUT" ]; then
    echo "backup: age encryption of postgres dump failed (exit $age_rc)" >&2
    exit 1
  fi
  if [ "$pg_rc" != "0" ]; then
    echo "backup: pg_dump failed with exit status $pg_rc" >&2
    exit 1
  fi
else
  DUMP_RAW="$STAGE_DIR/postgres-$STAMP.dump"
  pg_dump --format=custom --file="$DUMP_RAW" "$PG_DSN"
  pg_restore --list "$DUMP_RAW" >/dev/null
fi

if [ -n "$BLOB_DIR" ]; then
  tar_blobs() {
    # Both writers stage .<pid>-<suffix>.tmp. The API uses 16 hex digits,
    # the worker a decimal u64. Tar globs cannot match just those names.
    staging='\./[^/]+/\.[1-9][0-9]*-([0-9a-f]{16}|0|[1-9][0-9]{0,19})\.tmp'
    archive_rc=0
    (
      (cd "$BLOB_DIR" && LC_ALL=C find . -regextype posix-extended \
        ! \( -regex "$staging" -type f \) -print0) && : > "$STAGE_DIR/.blobs-listed"
    ) | tar -czf "$1" -C "$BLOB_DIR" --no-recursion --null -T - || archive_rc=$?
    if [ ! -f "$STAGE_DIR/.blobs-listed" ]; then
      echo "backup: failed to list the blob directory" >&2
      return 2
    fi
    rm -f "$STAGE_DIR/.blobs-listed" || return 2
    return "$archive_rc"
  }

  archive_blobs() {
    attempt="$1"
    if [ -n "$AGE_RECIPIENT" ]; then
      BLOB_OUT="$STAGE_DIR/blobs-$STAMP.tar.gz.age"
      TAR_RC_FILE="$STAGE_DIR/.tar.rc"
      age_rc=0
      (
        tar_rc=0
        tar_blobs - || tar_rc=$?
        printf '%s' "$tar_rc" > "$TAR_RC_FILE"
      ) | age -r "$AGE_RECIPIENT" -o "$BLOB_OUT" || age_rc=$?
      tar_rc="$(cat "$TAR_RC_FILE" 2>/dev/null || echo 2)"
      rm -f "$TAR_RC_FILE"
      if [ "$age_rc" -ne 0 ] || [ ! -s "$BLOB_OUT" ]; then
        echo "backup: age encryption of blob archive failed (exit $age_rc)" >&2
        return 2
      fi
      case "$tar_rc" in
        0|1) return "$tar_rc" ;;
        *) return 2 ;;
      esac
    else
      BLOB_OUT="$STAGE_DIR/blobs-$STAMP.tar.gz"
      tar_rc=0
      tar_blobs "$BLOB_OUT" || tar_rc=$?
      case "$tar_rc" in
        0|1) ;;
        *) return 2 ;;
      esac
      if [ ! -s "$BLOB_OUT" ] || ! tar -tzf "$BLOB_OUT" >/dev/null 2>&1; then
        if [ "$attempt" -eq 1 ] && [ "$tar_rc" -eq 1 ]; then
          return 1
        fi
        echo "backup: blob archive integrity check failed" >&2
        return 2
      fi
      return "$tar_rc"
    fi
  }
  blob_rc=0
  archive_blobs 1 || blob_rc=$?
  if [ "$blob_rc" -eq 1 ]; then
    echo "backup: live blob directory changed during first tar pass; retrying once" >&2
    rm -f "$STAGE_DIR/blobs-$STAMP.tar.gz" "$STAGE_DIR/blobs-$STAMP.tar.gz.age"
    blob_rc=0
    archive_blobs 2 || blob_rc=$?
  fi
  # Retry once on GNU tar exit 1 (concurrent file mutation); require clean exit 0 on the final pass.
  if [ "$blob_rc" -ne 0 ]; then
    echo "backup: blob archive failed with exit status $blob_rc" >&2
    exit 1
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
