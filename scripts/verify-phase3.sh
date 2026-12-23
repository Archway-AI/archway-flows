#!/usr/bin/env bash
set -euo pipefail
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:$HOME/.local/bin:$PATH"
cd "$(dirname "$0")/.."
export CARGO_PROFILE_DEV_DEBUG="${CARGO_PROFILE_DEV_DEBUG:-0}"

postgres_id=
temporal_pid=
studio_pid=
verify_tmp_dir=$(mktemp -d)
cleanup() {
  local result=$?
  if [[ -n "$studio_pid" ]]; then
    kill -TERM "$studio_pid" 2>/dev/null || true
    wait "$studio_pid" 2>/dev/null || true
  fi
  if [[ -n "$temporal_pid" ]]; then
    kill -TERM "$temporal_pid" 2>/dev/null || true
    wait "$temporal_pid" 2>/dev/null || true
  fi
  if [[ -n "$postgres_id" ]]; then
    docker rm --force --volumes "$postgres_id" >/dev/null || result=1
  fi
  rm -rf "$verify_tmp_dir"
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
  pnpm install --frozen-lockfile
fi
cargo metadata --locked --format-version 1 >/dev/null
pnpm -r build
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo build --locked -p flows-js-runner --bin flows-js-runner
cargo test --workspace --exclude flows-worker
cargo test -p flows-worker --lib --bins --test ledger_conformance
node packages/kernel-wasm/scripts/build.mjs
node --test packages/kernel-wasm/test/*.test.mjs
pnpm -r typecheck

echo "=== 2. Repository Invariants & Permissive OSS License Audit (Rust Crates + npm Packages) ==="
FLOWS_REQUIRE_CARGO=1 node scripts/check-invariants.mjs
node --test scripts/check-invariants.test.mjs

echo "=== 3. Postgres 18 FORCE RLS Control Plane, Extensions (6 Apps / 12 Templates), Agent Worker, CLI & Studio Tests ==="
if [[ -z "${FLOWS_TEST_DATABASE_URL:-}" ]]; then
  POSTGRES_PASSWORD=$(node -p "crypto.randomUUID()")
  export POSTGRES_PASSWORD
  postgres_id=$(docker run --rm --detach --publish 127.0.0.1::5432 --env POSTGRES_PASSWORD postgres:18-alpine)
  address=$(docker port "$postgres_id" 5432/tcp)
  export FLOWS_TEST_DATABASE_URL="postgres://postgres:$POSTGRES_PASSWORD@$address/postgres"
  unset POSTGRES_PASSWORD
  wait_ready Postgres docker exec "$postgres_id" pg_isready -h 127.0.0.1 -U postgres
fi
export FLOWS_REQUIRE_PG=1 FLOWS_TEST_BOOTSTRAP=1 FLOWS_REQUIRE_WASM=1
pnpm -r --workspace-concurrency=1 test

echo "=== 4. Estate Starter Flows & All 12 Templates CLI Dry-Run + Phase 2 Burst/Fairness Soak ==="
for flow in \
  examples/extensions/commerce-unfulfilled-order-followup.flow.json \
  examples/extensions/subscriptions-dunning-escalation.flow.json \
  examples/extensions/reviews-sla-escalation.flow.json \
  examples/templates/*.flow.json; do
  out=$(node packages/cli/dist/index.js test "$flow" --dry-run)
  echo "$out" | node -e '
    const fs = require("node:fs");
    const flowName = process.argv[1];
    const r = JSON.parse(fs.readFileSync(0, "utf8"));
    if (r.ok !== true || r.dryRun !== true || r.executedExternalWrites !== 0) {
      console.error(`Dry-run invariant failed for ${flowName}:`, r);
      process.exit(1);
    }
    console.log(`OK [${flowName}]: finalStatus=${r.finalStatus} steps=${r.steps.length} executedExternalWrites=${r.executedExternalWrites}`);
  ' "$flow"
done
node scripts/soak-phase2.mjs

echo "=== 5. Live Flows Studio Next.js 16 SSR Smoke Test & Hallmark Static Audit ==="
studio_port=$(node -e "const server = require('node:net').createServer(); server.listen(0, '127.0.0.1', () => { console.log(server.address().port); server.close(); });")
pnpm --filter @archwayai/flows-studio exec next start -H 127.0.0.1 -p "$studio_port" >"$verify_tmp_dir/studio.log" 2>&1 &
studio_pid=$!
wait_ready "Flows Studio" curl -sf "http://127.0.0.1:${studio_port}/api/health"
kill -0 "$studio_pid"
node -e '
const base = `http://127.0.0.1:${process.argv[1]}`;
(async () => {
  const health = await fetch(`${base}/api/health`);
  if (health.status !== 200) throw new Error(`/api/health returned ${health.status}`);
  const healthBody = await health.json();
  if (healthBody.ok !== true) throw new Error(`/api/health body invalid: ${JSON.stringify(healthBody)}`);
  console.log(`OK GET /api/health -> 200 ${JSON.stringify(healthBody)}`);
  const wasmRes = await fetch(`${base}/api/kernel-wasm`, { headers: { "sec-fetch-site": "same-origin" } });
  const wasmBytes = new Uint8Array(await wasmRes.arrayBuffer());
  const wasmCt = wasmRes.headers.get("content-type") ?? "";
  if (
    wasmRes.status !== 200 ||
    !wasmCt.startsWith("application/wasm") ||
    wasmBytes.byteLength < 8 ||
    wasmBytes[0] !== 0x00 || wasmBytes[1] !== 0x61 || wasmBytes[2] !== 0x73 || wasmBytes[3] !== 0x6d ||
    wasmBytes[4] !== 0x01 || wasmBytes[5] !== 0x00 || wasmBytes[6] !== 0x00 || wasmBytes[7] !== 0x00
  ) {
    throw new Error(`GET /api/kernel-wasm failed: status=${wasmRes.status} ct=${wasmCt} bytes=${wasmBytes.byteLength}`);
  }
  console.log(`OK GET /api/kernel-wasm -> 200 (${wasmBytes.byteLength} bytes, ${wasmCt})`);
  for (const route of ["/", "/runs", "/extensions", "/flows/commerce-high-value-order-hold"]) {
    const res = await fetch(`${base}${route}`);
    const html = await res.text();
    if (res.status !== 200 || !html.includes("<html")) {
      throw new Error(`GET ${route} failed: status=${res.status}`);
    }
    console.log(`OK GET ${route} -> 200 (${html.length} bytes)`);
  }
})().catch(err => { console.error(err); process.exit(1); });
' "$studio_port"
kill -TERM "$studio_pid" 2>/dev/null || true
wait "$studio_pid" 2>/dev/null || true
studio_pid=

if [[ -f "$HOME/.agents/skills/hallmark/scripts/sloplint.mjs" ]]; then
  node "$HOME/.agents/skills/hallmark/scripts/sloplint.mjs" apps/studio/src --scope app
else
  echo "Hallmark sloplint not installed on this host; skipping optional local UI lint."
fi

echo "=== 6. Live Temporal Server (1.32.2) Full E2E Suites (Phase 0 + Phase 1 + Phase 2) ==="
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
cargo test -p flows-worker --test wave5_3_triggers -- --nocapture
cargo build --locked -p flows-worker --bin flows-worker
cargo build --locked -p flows-js-runner --bin flows-js-runner
FLOWS_REQUIRE_TEMPORAL=1 node --test apps/api/test/bridge-contract.test.mjs

echo "=== PHASE 3 FULL VERIFICATION PASSED ==="
