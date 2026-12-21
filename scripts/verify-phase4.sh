#!/usr/bin/env bash
set -euo pipefail
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:$HOME/.local/bin:$PATH"
cd "$(dirname "$0")/.."

echo "=== Phase 4.1: Full Core, Postgres 18 FORCE RLS (12 Tables + Quotas/Audit), Studio SSR & Temporal E2E ==="
bash scripts/verify-phase3.sh

echo "=== Phase 4.2: Manifest, Agent Pack SHA-256, Migration Docs, Deployment & OSS Hygiene Checks ==="
for required_file in \
  Dockerfile \
  .dockerignore \
  .env.example \
  compose.quickstart.yml \
  console-app.manifest.json \
  SECURITY.md \
  CONTRIBUTING.md \
  CHANGELOG.md \
  docs/OPERATIONS-AUTOSCALING.md \
  docs/MIGRATING-FROM-SHOPIFY-FLOW.md \
  docs/MIGRATING-FROM-N8N.md \
  deploy/single-host/README.md \
  deploy/single-host/backup.sh \
  deploy/single-host/flows-api.service \
  deploy/single-host/flows-worker@.service \
  deploy/single-host/flows-studio.service \
  deploy/single-host/flows-backup.service \
  deploy/single-host/flows-backup.timer \
  deploy/single-host/flows.env.example \
  agent-pack/archway.manifest.json \
  agent-pack/config.json \
  agent-pack/permissions.json \
  agent-pack/mcp.json \
  agent-pack/AGENTS.md; do
  if [[ ! -f "$required_file" ]]; then
    echo "Missing required release artifact: $required_file" >&2
    exit 1
  fi
done

test -x deploy/single-host/backup.sh
sh -n deploy/single-host/backup.sh

node --input-type=module -e '
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  buildFlowsConfigEnvelope,
  PureTsFlowValidator,
  scanRawSecrets,
  simulateFlowDryRun,
} from "./packages/config/dist/index.js";

// 1. Validate console-app.manifest.json
const consoleManifest = JSON.parse(fs.readFileSync("console-app.manifest.json", "utf8"));
assert.equal(consoleManifest.schema, "archway.console-app.v1");
assert.equal(consoleManifest.appSlug, "flows");
assert.equal(consoleManifest.surfaces?.healthPath, "/healthz");
assert.equal(consoleManifest.surfaces?.readyPath, "/readyz");
assert.equal(consoleManifest.surfaces?.configBasePath, "/v1/config");
assert.equal(consoleManifest.surfaces?.mcpPath, "/v1/mcp");
assert.equal(consoleManifest.config?.schema, "archway.flows.config.v1");
assert.equal(consoleManifest.config?.supportsPlanHash, true);
assert.equal(consoleManifest.config?.supportsDryRun, true);
assert.deepEqual(consoleManifest.auth?.allowedRoles, ["owner", "admin", "editor", "viewer"]);
assert.equal(scanRawSecrets(consoleManifest).length, 0);

// 2. Verify agent-pack manifest digests, byte lengths, file completeness, and config validity
const packManifest = JSON.parse(fs.readFileSync("agent-pack/archway.manifest.json", "utf8"));
assert.equal(packManifest.schema, "archway.agent_pack.v1");
assert.equal(packManifest.config_schema, "archway.flows.config.v1");
const actualFiles = [];
const walk = (dir, prefix = "") => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
    else if (rel !== "archway.manifest.json") actualFiles.push(rel);
  }
};
walk("agent-pack");
actualFiles.sort();
const listedFiles = Object.keys(packManifest.files).sort();
assert.deepEqual(listedFiles, actualFiles, "agent-pack manifest files must match directory contents exactly");
for (const rel of listedFiles) {
  const buf = fs.readFileSync(path.join("agent-pack", rel));
  const sha = `sha256:${crypto.createHash("sha256").update(buf).digest("hex")}`;
  assert.equal(packManifest.files[rel].bytes, buf.length, `byte length mismatch for agent-pack/${rel}`);
  assert.equal(packManifest.files[rel].sha256, sha, `sha256 mismatch for agent-pack/${rel}`);
}

const validator = new PureTsFlowValidator();
const packConfig = JSON.parse(fs.readFileSync("agent-pack/config.json", "utf8"));
assert.equal(packConfig.schema, "archway.flows.config.v1");
assert.equal(scanRawSecrets(packConfig).length, 0);
const recomputed = buildFlowsConfigEnvelope(packConfig.resources);
assert.equal(packConfig.content_sha256, recomputed.content_sha256, "agent-pack/config.json content_sha256 drift");
for (const flow of packConfig.resources.flows) {
  const checked = validator.validateFlow(flow);
  assert.equal(checked.ok, true, `agent-pack flow invalid: ${JSON.stringify(checked)}`);
}

// 3. Validate inline migration guide flow snippets and dry-run execute them
for (const docPath of ["docs/MIGRATING-FROM-SHOPIFY-FLOW.md", "docs/MIGRATING-FROM-N8N.md"]) {
  const md = fs.readFileSync(docPath, "utf8");
  const blocks = [...md.matchAll(/```json\n([\s\S]*?)```/g)];
  assert.ok(blocks.length >= 1, `missing json example in ${docPath}`);
  for (const [, raw] of blocks) {
    const flow = JSON.parse(raw);
    assert.equal(scanRawSecrets(flow).length, 0, `secret detected in ${docPath}`);
    const res = validator.validateFlow(flow);
    assert.equal(res.ok, true, `invalid flow snippet in ${docPath}: ${JSON.stringify(res)}`);
    const sim = await simulateFlowDryRun(flow, {
      validator,
      triggerPayload: {
        event_id: "evt_doc_verify_001",
        ticket_id: "tkt_101",
        priority: "urgent",
        properties: { order_id: "ord_101", total_cents: 15000 },
      },
      pinData: {
        reload_order: { order_id: "ord_101", order_number: "101", fulfillment_status: "unfulfilled" },
      },
    });
    assert.equal(sim.ok, true, `dry-run failed for ${docPath}: ${JSON.stringify(sim)}`);
    assert.equal(sim.executedExternalWrites, 0);
  }
}

// 4. Verify compose.quickstart.yml binds published ports strictly to 127.0.0.1
const composeText = fs.readFileSync("compose.quickstart.yml", "utf8");
const portLines = composeText.match(/^\s*-\s*"[^"]*:\d+"/gm) ?? [];
assert.ok(portLines.length >= 4, "expected loopback port mappings in compose.quickstart.yml");
for (const line of portLines) {
  assert.match(line, /"127\.0\.0\.1:/, `non-loopback port mapping in compose.quickstart.yml: ${line}`);
}

console.log("OK: console-app.manifest.json, agent-pack SHA-256 checksums, migration snippets, and loopback compose guards verified.");
'

if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  POSTGRES_ADMIN_PASSWORD=verify_admin_pass_123456 \
  FLOWS_APP_PASSWORD=verify_app_pass_12345678 \
  ARCHWAY_FLOWS_TOKEN=verify_token_12345678 \
  ARCHWAY_FLOWS_WEBHOOK_SECRET=verify_wh_secret_123456 \
  ARCHWAY_FLOWS_INTERNAL_SECRET=verify_int_secret_123456 \
  ACTION_LEDGER_URL=http://127.0.0.1:4110 \
  ACTION_LEDGER_API_KEY=verify_ledger_key_123456 \
  docker compose -f compose.quickstart.yml config --quiet
  echo "OK: compose.quickstart.yml passed docker compose config --quiet"
fi

if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  if git grep -nE 'file:///Users/|/Users/[A-Za-z0-9._-]+/Projects|\.ts\.net\b' -- . ':!scripts/verify-phase4.sh'; then
    echo "Found forbidden local workstation path or private hostname in tracked files" >&2
    exit 1
  fi
  echo "OK: zero local workstation paths or private hostnames in tracked files"
fi

echo "=== PHASE 4 FULL VERIFICATION PASSED ==="
