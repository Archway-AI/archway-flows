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

echo "=== 1. Full Workspace Build, Format, Clippy, Rust Crates & WASM Parity ==="
if [[ ! -d node_modules ]]; then
  pnpm install --no-lockfile
fi
pnpm -r build
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace --exclude flows-worker
cargo test -p flows-worker --lib --bins --test ledger_conformance
node packages/kernel-wasm/scripts/build.mjs
node --test packages/kernel-wasm/test/*.test.mjs
pnpm -r typecheck

echo "=== 2. Permissive OSS License Audit (All 6 Rust Workspace Crates) ==="
cargo metadata --format-version 1 | node -e '
const fs = require("node:fs");
const meta = JSON.parse(fs.readFileSync(0, "utf8"));
const bad = [];
const disallowed = /\b(AGPL|GPL-[23]|LGPL-[23]|SSPL|SUL|BSL-1\.1|ELv2|Commons-Clause)\b/i;
for (const pkg of meta.packages) {
  const lic = pkg.license || "";
  if (lic) {
    const clauses = lic.split(/\s+OR\s+/i).map(c => c.replace(/[()]/g, "").trim());
    const hasPermissive = clauses.some(c => !disallowed.test(c) && /\b(MIT|Apache-2\.0|BSD-|ISC|0BSD|Unlicense|Zlib|Unicode-3\.0|MPL-2\.0|CDLA-Permissive|BSL-1\.0|CC0-1\.0|OpenSSL|PostgreSQL|LLVM-exception)\b/i.test(c));
    if (!hasPermissive) bad.push(`${pkg.name}@${pkg.version}: ${lic}`);
  } else if (!pkg.license_file) {
    bad.push(`${pkg.name}@${pkg.version}: missing license & license_file`);
  }
}
console.log(`Audited ${meta.packages.length} Rust crates.`);
if (bad.length > 0) {
  console.error("Disallowed licenses:", bad);
  process.exit(1);
}
'

echo "=== 3. Postgres 18 FORCE RLS Control Plane, Agent Worker, Extensions & CLI Suite ==="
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
pnpm -r --workspace-concurrency=1 test

echo "=== 4. Estate Starter Flows CLI Dry-Run & Phase 2 Burst/Fairness Soak Harness ==="
for flow in \
  examples/extensions/commerce-unfulfilled-order-followup.flow.json \
  examples/extensions/subscriptions-dunning-escalation.flow.json \
  examples/extensions/reviews-sla-escalation.flow.json; do
  out=$(node packages/cli/dist/index.js test "$flow" --dry-run)
  echo "$out" | node -e '
    const fs = require("node:fs");
    const r = JSON.parse(fs.readFileSync(0, "utf8"));
    if (r.ok !== true || r.dryRun !== true || r.executedExternalWrites !== 0) {
      console.error("Dry-run invariant failed:", r);
      process.exit(1);
    }
    console.log(`OK: finalStatus=${r.finalStatus} steps=${r.steps.length} executedExternalWrites=${r.executedExternalWrites}`);
  '
done
node scripts/soak-phase2.mjs

echo "=== 5. Live Temporal Server (1.32.2) Full E2E Suites (Phase 0 + Phase 1 + Phase 2) ==="
if [[ -z "${TEMPORAL_ADDRESS:-}" ]]; then
  port=$(node -e "const server = require('node:net').createServer(); server.listen(0, '127.0.0.1', () => { console.log(server.address().port); server.close(); });")
  export TEMPORAL_ADDRESS="127.0.0.1:$port"
  temporal server start-dev --headless --ip 127.0.0.1 --port "$port" &
  temporal_pid=$!
  wait_ready Temporal temporal operator cluster health --address "$TEMPORAL_ADDRESS"
  kill -0 "$temporal_pid"
fi
cargo test -p flows-worker --test phase0_e2e -- --nocapture
cargo test -p flows-worker --test wave1_1_control_flow -- --nocapture
cargo test -p flows-worker --test wave1_3_worker -- --nocapture
cargo test -p flows-worker --test wave2_4_phase2_e2e -- --nocapture

echo "=== PHASE 2 FULL VERIFICATION PASSED ==="
