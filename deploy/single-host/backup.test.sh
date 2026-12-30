#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin" "$tmp/sets"
cp backup.sh "$tmp/bin/"
export PATH="$tmp/bin:$PATH" BACKUP_DATABASE_URL=fixture ARCHWAY_FLOWS_BLOB_DIR="$tmp/blobs"

cat > "$tmp/bin/pg_dump" <<'EOF'
#!/bin/sh
case "$2" in
  --file=*) printf 'dump\n' > "${2#--file=}" ;;
  *) printf 'dump\n' ;;
esac
EOF
cat > "$tmp/bin/pg_restore" <<'EOF'
#!/bin/sh
test "$1" = --list && grep -qx dump "$2"
EOF
if command -v age >/dev/null && command -v age-keygen >/dev/null; then
  age-keygen -o "$tmp/identity" 2>/dev/null
  recipient=$(age-keygen -y "$tmp/identity")
  echo 'Using age encryption'
else
  echo 'Using a streaming age stand-in'
  recipient=fixture
  cat > "$tmp/bin/age" <<'EOF'
#!/bin/sh
case "$1" in
  -r) test "$3" = -o && cat > "$4" ;;
  -d) cat "$4" ;;
  *) exit 1 ;;
esac
EOF
fi
chmod 755 "$tmp/bin/"*

tenant=$(printf '%064d' 1)
dir="$ARCHWAY_FLOWS_BLOB_DIR/$tenant"
mkdir -p "$dir"
backup_user=()
private=0000
if (( EUID == 0 )); then
  backup_group=$(id -g nobody)
  backup_user=(setpriv --reuid=nobody --regid="$backup_group" --clear-groups)
  private=0600
  chmod 711 "$tmp" "$tmp/bin"
  chown nobody "$tmp/sets"
  chgrp "$backup_group" "$ARCHWAY_FLOWS_BLOB_DIR" "$dir"
  chmod 2770 "$ARCHWAY_FLOWS_BLOB_DIR" "$dir"
fi
echo "Writer UID $EUID, backup UID $("${backup_user[@]}" id -u), private mode $private"

blob="$(printf '%064d' 2).blob"
keep=("$blob" "$(printf '%043d' 0).blob" .42-1x.tmp .42-abcd.tmp .note.tmp)
for name in "${keep[@]}"; do
  printf '%s\n' "$name" > "$dir/$name"
  chmod 0640 "$dir/$name"
done
printf 'outside the tenant\n' > "$ARCHWAY_FLOWS_BLOB_DIR/.123-0.tmp"
chmod 0640 "$ARCHWAY_FLOWS_BLOB_DIR/.123-0.tmp"
active=".$$-abcdef0123456789.tmp"
exec 9>"$dir/$active"
printf 'writing\n' >&9
printf 'abandoned\n' > "$dir/.123-0.tmp"
chmod "$private" "$dir/$active" "$dir/.123-0.tmp"
touch "$dir/.123-18446744073709551615.tmp"
chmod 0640 "$dir/.123-18446744073709551615.tmp"

check_failure() {
  export BACKUP_DIR="$tmp/sets/$mode-$1"
  if "${backup_user[@]}" backup.sh 9>&- > "$tmp/log" 2>&1; then
    echo "Backup published despite unreadable $1" >&2
    exit 1
  fi
  grep -q 'blob archive failed with exit status 2' "$tmp/log"
  [[ -z $(find "$BACKUP_DIR" -mindepth 1 -print -quit) ]]
}

for mode in plain encrypted; do
  export BACKUP_AGE_RECIPIENT="" BACKUP_DIR="$tmp/sets/$mode"
  if [[ $mode == encrypted ]]; then export BACKUP_AGE_RECIPIENT="$recipient"; fi
  "${backup_user[@]}" backup.sh 9>&- >/dev/null
  mkdir "$tmp/$mode"
  if [[ $mode == encrypted ]]; then
    age -d -i "$tmp/identity" "$BACKUP_DIR"/backup-*/blobs-*.tar.gz.age |
      tar -xzf - -C "$tmp/$mode"
  else
    tar -xzf "$BACKUP_DIR"/backup-*/blobs-*.tar.gz -C "$tmp/$mode"
  fi
  restored="$tmp/$mode/$tenant"
  cmp "$ARCHWAY_FLOWS_BLOB_DIR/.123-0.tmp" "$tmp/$mode/.123-0.tmp"
  for name in "${keep[@]}"; do
    cmp "$dir/$name" "$restored/$name"
  done
  [[ ! -e "$restored/$active" && ! -e "$restored/.123-0.tmp" && ! -e "$restored/.123-18446744073709551615.tmp" ]]
  echo "$mode: skipped active and abandoned staging files, restored committed blobs and unrelated files"

  chmod "$private" "$dir/$blob"
  check_failure blob
  grep -Fq "$blob" "$tmp/log"
  chmod 0640 "$dir/$blob"
  echo "$mode: unreadable committed blob failed and removed the staged backup"

  mkdir "$dir/unreadable"
  chmod 0000 "$dir/unreadable"
  check_failure directory
  grep -q 'failed to list the blob directory' "$tmp/log"
  rmdir "$dir/unreadable"
  echo "$mode: unreadable directory failed and removed the staged backup"
done
