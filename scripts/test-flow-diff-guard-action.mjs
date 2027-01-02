#!/usr/bin/env node
/**
 * End-to-end verification test for .github/actions/flow-diff-guard.
 *
 * Creates an isolated temporary Git repository with real commits:
 *   1. Baseline governed Shopify high-value hold flow (approval gate + draft write).
 *   2. Safe cosmetic diff (reordered JSON keys + ui coordinates) -> exit 0, risk-count=0.
 *   3. Risky diff (removed approval gate + activated external write) -> exit 2, risk-count>=2,
 *      verifying both $GITHUB_STEP_SUMMARY Markdown table and $GITHUB_OUTPUT key/heredoc values.
 *   4. Warn-only mode (fail-on-risk=false on the risky commit) -> exit 0, has-risk-flags=true.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const RUNNER_PATH = path.join(REPO_ROOT, '.github/actions/flow-diff-guard/run.mjs');
const CONFIG_DIST_PATH = path.join(REPO_ROOT, 'packages/config/dist/index.js');

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function parseGitHubOutput(raw) {
  const out = {};
  const lines = raw.split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i++];
    if (!line) continue;
    const heredocIdx = line.indexOf('<<');
    const eqIdx = line.indexOf('=');
    if (heredocIdx !== -1 && (eqIdx === -1 || heredocIdx < eqIdx)) {
      const key = line.slice(0, heredocIdx);
      const delimiter = line.slice(heredocIdx + 2);
      const body = [];
      while (i < lines.length && lines[i] !== delimiter) {
        body.push(lines[i++]);
      }
      i += 1;
      out[key] = body.join('\n');
    } else if (eqIdx !== -1) {
      out[line.slice(0, eqIdx)] = line.slice(eqIdx + 1);
    }
  }
  return out;
}

const baselineFlow = {
  schema: 'archway.flows.definition.v1',
  slug: 'order-hold-review',
  title: 'High-value order review',
  tenant: { connectProfileSlug: 'store-primary' },
  trigger: { id: 'start', type: 'manual' },
  nodes: [
    {
      id: 'approve_hold',
      type: 'approval',
      title: 'Approve order hold',
      ui: { x: 120, y: 80 },
    },
    {
      id: 'apply_hold',
      type: 'connect_tool',
      tool: 'shopify.fulfillment_orders.hold',
      sideEffects: 'non_idempotent',
      runMode: 'draft',
      schemaHash: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
      ui: { x: 360, y: 80 },
      input: {
        fulfillmentOrderId: { $expr: 'trigger.fulfillmentOrderId' },
        reason: 'HIGH_RISK_OF_FRAUD',
      },
    },
  ],
  edges: [
    { from: 'start', port: 'out', to: 'approve_hold' },
    { from: 'approve_hold', port: 'approved', to: 'apply_hold' },
  ],
};

// Reordered keys + moved ui coordinates only -> semantically identical, 0 risk flags.
const cosmeticFlow = {
  edges: [
    { to: 'apply_hold', port: 'approved', from: 'approve_hold' },
    { to: 'approve_hold', port: 'out', from: 'start' },
  ],
  nodes: [
    {
      ui: { x: 900, y: 420 },
      input: {
        reason: 'HIGH_RISK_OF_FRAUD',
        fulfillmentOrderId: { $expr: 'trigger.fulfillmentOrderId' },
      },
      schemaHash: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
      runMode: 'draft',
      sideEffects: 'non_idempotent',
      tool: 'shopify.fulfillment_orders.hold',
      type: 'connect_tool',
      id: 'apply_hold',
    },
    {
      ui: { x: 500, y: 200 },
      title: 'Approve order hold',
      type: 'approval',
      id: 'approve_hold',
    },
  ],
  trigger: { type: 'manual', id: 'start' },
  tenant: { connectProfileSlug: 'store-primary' },
  title: 'High-value order review',
  slug: 'order-hold-review',
  schema: 'archway.flows.definition.v1',
};

// Risky change: removes approval gate AND promotes draft external write to live.
const riskyFlow = {
  schema: 'archway.flows.definition.v1',
  slug: 'order-hold-review',
  title: 'High-value order review',
  tenant: { connectProfileSlug: 'store-primary' },
  trigger: { id: 'start', type: 'manual' },
  nodes: [
    {
      id: 'apply_hold',
      type: 'connect_tool',
      tool: 'shopify.fulfillment_orders.hold',
      sideEffects: 'non_idempotent',
      runMode: 'live',
      schemaHash: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
      input: {
        fulfillmentOrderId: { $expr: 'trigger.fulfillmentOrderId' },
        reason: 'HIGH_RISK_OF_FRAUD',
      },
    },
  ],
  edges: [
    { from: 'start', port: 'out', to: 'apply_hold' },
  ],
};

function runGuard({ cwd, baseRef, headRef, failOnRisk = 'true', summaryFile, outputFile }) {
  return spawnSync(process.execPath, [RUNNER_PATH], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      INPUT_BASE_REF: baseRef,
      INPUT_HEAD_REF: headRef,
      INPUT_PATHS: '**/*.flow.json',
      INPUT_FAIL_ON_RISK: failOnRisk,
      INPUT_INCLUDE_LAYOUT: 'false',
      INPUT_COMMENT_PR: 'false',
      INPUT_WORKING_DIRECTORY: cwd,
      INPUT_CONFIG_PACKAGE: CONFIG_DIST_PATH,
      GITHUB_STEP_SUMMARY: summaryFile,
      GITHUB_OUTPUT: outputFile,
    },
  });
}

const tempRoot = mkdtempSync(path.join(tmpdir(), 'flow-diff-guard-test-'));
try {
  const repoDir = path.join(tempRoot, 'repo');
  mkdirSync(path.join(repoDir, 'flows'), { recursive: true });
  git(['init', '-b', 'main'], repoDir);
  git(['config', 'user.name', 'Archway Test'], repoDir);
  git(['config', 'user.email', 'test@archwayai.local'], repoDir);

  const flowRelPath = 'flows/order-hold.flow.json';
  const flowAbsPath = path.join(repoDir, flowRelPath);

  // Commit 1: baseline
  writeFileSync(flowAbsPath, `${JSON.stringify(baselineFlow, null, 2)}\n`, 'utf8');
  git(['add', flowRelPath], repoDir);
  git(['commit', '-m', 'chore: baseline flow'], repoDir);
  const baseSha = git(['rev-parse', 'HEAD'], repoDir);

  // Commit 2: cosmetic safe diff
  writeFileSync(flowAbsPath, `${JSON.stringify(cosmeticFlow, null, 2)}\n`, 'utf8');
  git(['add', flowRelPath], repoDir);
  git(['commit', '-m', 'style: cosmetic reorder and layout'], repoDir);
  const safeSha = git(['rev-parse', 'HEAD'], repoDir);

  const safeSummaryPath = path.join(tempRoot, 'safe-summary.md');
  const safeOutputPath = path.join(tempRoot, 'safe-output.txt');
  const safeRes = runGuard({
    cwd: repoDir,
    baseRef: baseSha,
    headRef: safeSha,
    failOnRisk: 'true',
    summaryFile: safeSummaryPath,
    outputFile: safeOutputPath,
  });

  assert.equal(safeRes.status, 0, `Expected exit 0 for cosmetic diff, got ${safeRes.status}: ${safeRes.stderr}`);
  const safeOutputs = parseGitHubOutput(readFileSync(safeOutputPath, 'utf8'));
  const safeSummary = readFileSync(safeSummaryPath, 'utf8');
  assert.equal(safeOutputs['changed-count'], '1');
  assert.equal(safeOutputs['risk-count'], '0');
  assert.equal(safeOutputs['has-risk-flags'], 'false');
  assert.match(safeSummary, /PASS:/);
  assert.match(safeSummary, /flows\/order-hold\.flow\.json/);
  assert.match(safeSummary, /\|\s*SAFE\s*\|/);
  assert.ok(safeOutputs['summary-markdown'].includes('## Archway Flows Diff Guard'));

  // Commit 3: risky diff (removes approval gate + activates external write)
  writeFileSync(flowAbsPath, `${JSON.stringify(riskyFlow, null, 2)}\n`, 'utf8');
  git(['add', flowRelPath], repoDir);
  git(['commit', '-m', 'feat: remove approval and activate hold write'], repoDir);
  const riskySha = git(['rev-parse', 'HEAD'], repoDir);

  const riskySummaryPath = path.join(tempRoot, 'risky-summary.md');
  const riskyOutputPath = path.join(tempRoot, 'risky-output.txt');
  const riskyRes = runGuard({
    cwd: repoDir,
    baseRef: safeSha,
    headRef: riskySha,
    failOnRisk: 'true',
    summaryFile: riskySummaryPath,
    outputFile: riskyOutputPath,
  });

  assert.equal(riskyRes.status, 2, `Expected exit 2 for risky diff, got ${riskyRes.status}: ${riskyRes.stderr}`);
  const riskyOutputs = parseGitHubOutput(readFileSync(riskyOutputPath, 'utf8'));
  const riskySummary = readFileSync(riskySummaryPath, 'utf8');
  assert.equal(riskyOutputs['changed-count'], '1');
  assert.ok(Number(riskyOutputs['risk-count']) >= 2, `Expected >=2 risk flags, got ${riskyOutputs['risk-count']}`);
  assert.equal(riskyOutputs['has-risk-flags'], 'true');
  assert.match(riskySummary, /BLOCKED:/);
  assert.match(riskySummary, /removed_approval_gate/);
  assert.match(riskySummary, /external_write_activated/);
  assert.ok(riskyOutputs['summary-markdown'].includes('removed_approval_gate'));
  assert.match(riskyRes.stderr, /risk gate failed/i);

  // Case 4: warn-only mode (fail-on-risk=false) exits 0 while still reporting risk flags
  const warnSummaryPath = path.join(tempRoot, 'warn-summary.md');
  const warnOutputPath = path.join(tempRoot, 'warn-output.txt');
  const warnRes = runGuard({
    cwd: repoDir,
    baseRef: safeSha,
    headRef: riskySha,
    failOnRisk: 'false',
    summaryFile: warnSummaryPath,
    outputFile: warnOutputPath,
  });
  assert.equal(warnRes.status, 0, `Expected exit 0 when fail-on-risk=false, got ${warnRes.status}: ${warnRes.stderr}`);
  const warnOutputs = parseGitHubOutput(readFileSync(warnOutputPath, 'utf8'));
  const warnSummary = readFileSync(warnSummaryPath, 'utf8');
  assert.equal(warnOutputs['has-risk-flags'], 'true');
  assert.match(warnSummary, /WARNING:/);

  // Case 5: added flow with an external write + deleted original approval flow -> exit 2
  const addedRelPath = 'flows/new-cancel.flow.json';
  const addedFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'auto-cancel',
    title: 'Auto cancel order',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'cancel_order',
        type: 'connect_tool',
        tool: 'shopify.orders.cancel',
        sideEffects: 'non_idempotent',
        runMode: 'live',
        schemaHash: 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
        input: { orderId: { $expr: 'trigger.orderId' } },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'cancel_order' }],
  };
  writeFileSync(path.join(repoDir, addedRelPath), `${JSON.stringify(addedFlow, null, 2)}\n`, 'utf8');
  rmSync(flowAbsPath);
  git(['add', '-A'], repoDir);
  git(['commit', '-m', 'feat: add cancel flow and delete baseline'], repoDir);
  const addDelSha = git(['rev-parse', 'HEAD'], repoDir);

  const addDelSummaryPath = path.join(tempRoot, 'add-del-summary.md');
  const addDelOutputPath = path.join(tempRoot, 'add-del-output.txt');
  const addDelRes = runGuard({
    cwd: repoDir,
    baseRef: safeSha,
    headRef: addDelSha,
    failOnRisk: 'true',
    summaryFile: addDelSummaryPath,
    outputFile: addDelOutputPath,
  });
  assert.equal(addDelRes.status, 2, `Expected exit 2 for added write + deleted approval, got ${addDelRes.status}: ${addDelRes.stderr}`);
  const addDelOutputs = parseGitHubOutput(readFileSync(addDelOutputPath, 'utf8'));
  const addDelSummary = readFileSync(addDelSummaryPath, 'utf8');
  assert.equal(addDelOutputs['changed-count'], '2');
  assert.ok(Number(addDelOutputs['risk-count']) >= 2);
  assert.match(addDelSummary, /new_external_write/);
  assert.match(addDelSummary, /removed_approval_gate/);
  assert.match(addDelSummary, /\|\s*added\s*\|/);
  assert.match(addDelSummary, /\|\s*deleted\s*\|/);

  console.log(
    `flow-diff-guard E2E test OK: safe diff exit=0 (risk-count=0), risky modify exit=2 (risk-count=${riskyOutputs['risk-count']}, flags=removed_approval_gate+external_write_activated), warn-only exit=0, add+delete exit=2 (changed=2, risk-count=${addDelOutputs['risk-count']}).`,
  );
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
