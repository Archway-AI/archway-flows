#!/usr/bin/env bash
set -euo pipefail
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:$HOME/.local/bin:$PATH"
cd "$(dirname "$0")/.."
export CARGO_PROFILE_DEV_DEBUG="${CARGO_PROFILE_DEV_DEBUG:-0}"

postgres_id=
temporal_pid=
cleanup() {
  local result=$?
  if [[ -n "$temporal_pid" ]]; then
    kill -TERM "$temporal_pid" 2>/dev/null || true
    wait "$temporal_pid" 2>/dev/null || true
  fi
  if [[ -n "$postgres_id" ]]; then
    docker rm --force --volumes "$postgres_id" >/dev/null || result=1
  fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

wait_ready() {
  local service=$1
  shift
  local deadline=$((SECONDS + 45))
  until "$@" >/dev/null 2>&1; do
    if (( SECONDS >= deadline )); then
      echo "$service did not become ready" >&2
      return 1
    fi
    sleep 0.25
  done
}

if [[ ! -d node_modules ]]; then
  pnpm install --no-lockfile
fi
pnpm -r build
cargo fmt --all -- --check
cargo test --workspace --exclude flows-worker
cargo test -p flows-worker --lib --bins --test ledger_conformance
cargo clippy --workspace --all-targets -- -D warnings
node packages/kernel-wasm/scripts/build.mjs
node --test packages/kernel-wasm/test/*.test.mjs
pnpm -r typecheck

if [[ -z "${FLOWS_TEST_DATABASE_URL:-}" ]]; then
  POSTGRES_PASSWORD=$(node -p "crypto.randomUUID()")
  export POSTGRES_PASSWORD
  postgres_id=$(docker run --rm --detach --publish 127.0.0.1::5432 --env POSTGRES_PASSWORD postgres:18-alpine)
  address=$(docker port "$postgres_id" 5432/tcp)
  export FLOWS_TEST_DATABASE_URL="postgres://postgres:$POSTGRES_PASSWORD@$address/postgres"
  unset POSTGRES_PASSWORD
  wait_ready Postgres docker exec "$postgres_id" pg_isready -h 127.0.0.1 -U postgres
fi
export FLOWS_REQUIRE_PG=1 FLOWS_TEST_BOOTSTRAP=1
pnpm -r test

if [[ -z "${TEMPORAL_ADDRESS:-}" ]]; then
  port=$(node -e "const server = require('node:net').createServer(); server.listen(0, '127.0.0.1', () => { console.log(server.address().port); server.close(); });")
  export TEMPORAL_ADDRESS="127.0.0.1:$port"
  temporal server start-dev --headless --ip 127.0.0.1 --port "$port" &
  temporal_pid=$!
  wait_ready Temporal temporal operator cluster health --address "$TEMPORAL_ADDRESS"
  kill -0 "$temporal_pid"
fi
cargo test -p flows-worker --test phase0_e2e -- --nocapture
