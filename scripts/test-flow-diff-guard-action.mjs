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
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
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

function buildGuardEnv({
  cwd,
  baseRef,
  headRef,
  paths,
  diffMode,
  failOnRisk = 'true',
  commentPr = 'false',
  configPackage = CONFIG_DIST_PATH,
  extraEnv = {},
  summaryFile,
  outputFile,
}) {
  const env = {
    ...process.env,
    INPUT_BASE_REF: baseRef,
    INPUT_HEAD_REF: headRef,
    INPUT_FAIL_ON_RISK: failOnRisk,
    INPUT_INCLUDE_LAYOUT: 'false',
    INPUT_COMMENT_PR: commentPr,
    INPUT_WORKING_DIRECTORY: cwd,
    GITHUB_STEP_SUMMARY: summaryFile,
    GITHUB_OUTPUT: outputFile,
    ...extraEnv,
  };
  if (configPackage !== null && configPackage !== undefined) env.INPUT_CONFIG_PACKAGE = configPackage;
  else delete env.INPUT_CONFIG_PACKAGE;
  if (paths !== undefined) env.INPUT_PATHS = paths;
  else delete env.INPUT_PATHS;
  if (diffMode !== undefined) env.INPUT_DIFF_MODE = diffMode;
  else delete env.INPUT_DIFF_MODE;
  return env;
}

function runGuard(opts) {
  return spawnSync(process.execPath, [opts.runnerPath ?? RUNNER_PATH], {
    cwd: opts.cwd,
    encoding: 'utf8',
    env: buildGuardEnv(opts),
  });
}

function runGuardAsync(opts) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [RUNNER_PATH], {
      cwd: opts.cwd,
      env: buildGuardEnv(opts),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (status) => {
      resolvePromise({ status, stdout, stderr });
    });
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

  // Case 6 (V23-P1-04): Config-envelope-only PR (default paths, no INPUT_PATHS override)
  // Activating a draft write inside archway.flows.config.json MUST exit 2 with risk-count >= 1.
  const configRepoDir = path.join(tempRoot, 'config-repo');
  mkdirSync(configRepoDir, { recursive: true });
  git(['init', '-b', 'main'], configRepoDir);
  git(['config', 'user.name', 'Archway Test'], configRepoDir);
  git(['config', 'user.email', 'test@archwayai.local'], configRepoDir);

  const configRelPath = 'archway.flows.config.json';
  const configAbsPath = path.join(configRepoDir, configRelPath);
  const baselineEnvelope = {
    schema: 'archway.flows.config.v1',
    schema_version: '1',
    content_sha256: 'a'.repeat(64),
    resources: {
      flows: [baselineFlow],
    },
  };
  const cosmeticEnvelope = {
    schema: 'archway.flows.config.v1',
    schema_version: '1',
    content_sha256: 'b'.repeat(64),
    resources: {
      flows: [cosmeticFlow],
    },
  };
  const activatedEnvelope = {
    schema: 'archway.flows.config.v1',
    schema_version: '1',
    content_sha256: 'c'.repeat(64),
    resources: {
      flows: [
        {
          ...baselineFlow,
          nodes: [
            baselineFlow.nodes[0],
            { ...baselineFlow.nodes[1], runMode: 'live' },
          ],
        },
      ],
    },
  };

  writeFileSync(configAbsPath, `${JSON.stringify(baselineEnvelope, null, 2)}\n`, 'utf8');
  git(['add', configRelPath], configRepoDir);
  git(['commit', '-m', 'chore: baseline config envelope'], configRepoDir);
  const cfgBaseSha = git(['rev-parse', 'HEAD'], configRepoDir);

  writeFileSync(configAbsPath, `${JSON.stringify(cosmeticEnvelope, null, 2)}\n`, 'utf8');
  git(['add', configRelPath], configRepoDir);
  git(['commit', '-m', 'style: layout-only config envelope edit'], configRepoDir);
  const cfgCosmeticSha = git(['rev-parse', 'HEAD'], configRepoDir);

  const cfgCosmeticOut = path.join(tempRoot, 'cfg-cosmetic-out.txt');
  const cfgCosmeticSum = path.join(tempRoot, 'cfg-cosmetic-sum.md');
  const cfgCosmeticRes = runGuard({
    cwd: configRepoDir,
    baseRef: cfgBaseSha,
    headRef: cfgCosmeticSha,
    summaryFile: cfgCosmeticSum,
    outputFile: cfgCosmeticOut,
  });
  assert.equal(cfgCosmeticRes.status, 0, `Expected exit 0 for cosmetic config envelope edit: ${cfgCosmeticRes.stderr}`);
  const cfgCosmeticOutputs = parseGitHubOutput(readFileSync(cfgCosmeticOut, 'utf8'));
  assert.equal(cfgCosmeticOutputs['changed-count'], '1');
  assert.equal(cfgCosmeticOutputs['risk-count'], '0');

  writeFileSync(configAbsPath, `${JSON.stringify(activatedEnvelope, null, 2)}\n`, 'utf8');
  git(['add', configRelPath], configRepoDir);
  git(['commit', '-m', 'feat: activate draft write in config envelope'], configRepoDir);
  const cfgRiskySha = git(['rev-parse', 'HEAD'], configRepoDir);

  const cfgRiskyOut = path.join(tempRoot, 'cfg-risky-out.txt');
  const cfgRiskySum = path.join(tempRoot, 'cfg-risky-sum.md');
  const cfgRiskyRes = runGuard({
    cwd: configRepoDir,
    baseRef: cfgCosmeticSha,
    headRef: cfgRiskySha,
    summaryFile: cfgRiskySum,
    outputFile: cfgRiskyOut,
  });
  assert.equal(cfgRiskyRes.status, 2, `Expected exit 2 for config envelope write activation, got ${cfgRiskyRes.status}: ${cfgRiskyRes.stderr}`);
  const cfgRiskyOutputs = parseGitHubOutput(readFileSync(cfgRiskyOut, 'utf8'));
  const cfgRiskySummary = readFileSync(cfgRiskySum, 'utf8');
  assert.equal(cfgRiskyOutputs['changed-count'], '1');
  assert.ok(Number(cfgRiskyOutputs['risk-count']) >= 1);
  assert.equal(cfgRiskyOutputs['has-risk-flags'], 'true');
  assert.match(cfgRiskySummary, /archway\.flows\.config\.json/);
  assert.match(cfgRiskySummary, /external_write_activated/);
  assert.match(cfgRiskySummary, /flow:order-hold-review > apply_hold/);

  // Case 7 (V23-P2-10): Diverged base branch where base independently added an approval gate
  // merge-base mode MUST exit 0 (0 false positives); direct mode flags the base-only delta.
  const divRepoDir = path.join(tempRoot, 'diverged-repo');
  mkdirSync(path.join(divRepoDir, 'flows'), { recursive: true });
  git(['init', '-b', 'main'], divRepoDir);
  git(['config', 'user.name', 'Archway Test'], divRepoDir);
  git(['config', 'user.email', 'test@archwayai.local'], divRepoDir);

  const otherFlowPath = path.join(divRepoDir, 'flows/other.flow.json');
  const baseOtherFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'other-flow',
    title: 'Other Flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };
  writeFileSync(otherFlowPath, `${JSON.stringify(baseOtherFlow, null, 2)}\n`, 'utf8');
  git(['add', 'flows/other.flow.json'], divRepoDir);
  git(['commit', '-m', 'chore: fork base'], divRepoDir);

  // Branch feature from fork point and make an unrelated non-risky edit
  git(['checkout', '-b', 'feature'], divRepoDir);
  writeFileSync(path.join(divRepoDir, 'NOTES.md'), 'Unrelated PR docs update\n', 'utf8');
  git(['add', 'NOTES.md'], divRepoDir);
  git(['commit', '-m', 'docs: add notes on feature branch'], divRepoDir);
  const featureSha = git(['rev-parse', 'HEAD'], divRepoDir);

  // Advance main independently with a new approval gate on flows/other.flow.json
  git(['checkout', 'main'], divRepoDir);
  const mainWithApproval = {
    ...baseOtherFlow,
    nodes: [
      { id: 'main_gate', type: 'approval', title: 'Main approval' },
      { id: 'done', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'main_gate' },
      { from: 'main_gate', port: 'approved', to: 'done' },
    ],
  };
  writeFileSync(otherFlowPath, `${JSON.stringify(mainWithApproval, null, 2)}\n`, 'utf8');
  git(['add', 'flows/other.flow.json'], divRepoDir);
  git(['commit', '-m', 'feat(main): add approval gate independently'], divRepoDir);
  const divergedMainSha = git(['rev-parse', 'HEAD'], divRepoDir);

  const mbOut = path.join(tempRoot, 'merge-base-out.txt');
  const mbSum = path.join(tempRoot, 'merge-base-sum.md');
  const mbRes = runGuard({
    cwd: divRepoDir,
    baseRef: divergedMainSha,
    headRef: featureSha,
    summaryFile: mbSum,
    outputFile: mbOut,
  });
  assert.equal(mbRes.status, 0, `Expected exit 0 in default merge-base mode on diverged base, got ${mbRes.status}: ${mbRes.stderr}`);
  const mbOutputs = parseGitHubOutput(readFileSync(mbOut, 'utf8'));
  assert.equal(mbOutputs['changed-count'], '0');
  assert.equal(mbOutputs['risk-count'], '0');
  assert.equal(mbOutputs['has-risk-flags'], 'false');

  const directOut = path.join(tempRoot, 'direct-out.txt');
  const directSum = path.join(tempRoot, 'direct-sum.md');
  const directRes = runGuard({
    cwd: divRepoDir,
    baseRef: divergedMainSha,
    headRef: featureSha,
    diffMode: 'direct',
    summaryFile: directSum,
    outputFile: directOut,
  });
  assert.equal(directRes.status, 2, `Expected direct mode to flag diverged main delta, got ${directRes.status}`);
  assert.match(readFileSync(directSum, 'utf8'), /removed_approval_gate/);

  // Case 8 & 9 (V23-P2-11): Paginated sticky comment update (comment #105 on page 2) AND comment API failure preserves exit code 2
  const prEventPath = path.join(tempRoot, 'pr-event.json');
  writeFileSync(prEventPath, JSON.stringify({ pull_request: { number: 42 } }), 'utf8');

  let mockMode = 'paginated';
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, url: req.url, body: bodyStr });
      if (mockMode === 'fail') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Resource not accessible by integration' }));
        return;
      }
      const parsed = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && parsed.pathname === '/repos/acme/shop/issues/42/comments') {
        const page = Number(parsed.searchParams.get('page') || '1');
        if (page === 1) {
          const page1 = Array.from({ length: 100 }, (_, i) => ({
            id: i + 1,
            body: `Regular review comment #${i + 1}`,
          }));
          const addr = server.address();
          const nextLink = `<http://127.0.0.1:${addr.port}/repos/acme/shop/issues/42/comments?per_page=100&page=2>; rel="next"`;
          res.writeHead(200, { 'content-type': 'application/json', link: nextLink });
          res.end(JSON.stringify(page1));
          return;
        }
        const page2 = Array.from({ length: 10 }, (_, i) => {
          const id = 101 + i;
          return {
            id,
            body: id === 105 ? '<!-- archway-flows-diff-guard -->\nOld sticky report' : `Later comment #${id}`,
          };
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(page2));
        return;
      }
      if (req.method === 'PATCH' && parsed.pathname === '/repos/acme/shop/issues/comments/105') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 105 }));
        return;
      }
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `unexpected ${req.method} ${req.url}` }));
    });
  });

  await new Promise(resolvePromise => server.listen(0, '127.0.0.1', resolvePromise));
  try {
    const addr = server.address();
    const apiBaseUrl = `http://127.0.0.1:${addr.port}`;

    // Case 8: Paginated sticky comment updates comment #105 via PATCH without creating a duplicate POST
    const paginatedOut = path.join(tempRoot, 'paginated-out.txt');
    const paginatedSum = path.join(tempRoot, 'paginated-sum.md');
    const paginatedRes = await runGuardAsync({
      cwd: repoDir,
      baseRef: baseSha,
      headRef: safeSha,
      commentPr: 'true',
      summaryFile: paginatedSum,
      outputFile: paginatedOut,
      extraEnv: {
        GITHUB_TOKEN: 'ghs_test_token',
        GITHUB_REPOSITORY: 'acme/shop',
        GITHUB_EVENT_PATH: prEventPath,
        GITHUB_API_URL: apiBaseUrl,
      },
    });
    assert.equal(paginatedRes.status, 0, `Expected exit 0 for paginated sticky comment update: ${paginatedRes.stderr}`);
    const getPages = requests.filter(r => r.method === 'GET');
    const patchReqs = requests.filter(r => r.method === 'PATCH');
    const postReqs = requests.filter(r => r.method === 'POST');
    assert.equal(getPages.length, 2, `Expected 2 paginated GET calls, got ${getPages.length}`);
    assert.equal(patchReqs.length, 1, `Expected 1 PATCH call to comment #105, got ${patchReqs.length}`);
    assert.equal(patchReqs[0].url, '/repos/acme/shop/issues/comments/105');
    assert.match(JSON.parse(patchReqs[0].body).body, /<!-- archway-flows-diff-guard -->/);
    assert.equal(postReqs.length, 0, 'Expected 0 POST calls (must not duplicate sticky comment)');

    // Case 9: Failing comment API on a risky PR MUST still exit 2 and preserve summary/outputs
    mockMode = 'fail';
    const failCommentOut = path.join(tempRoot, 'fail-comment-out.txt');
    const failCommentSum = path.join(tempRoot, 'fail-comment-sum.md');
    const failCommentRes = await runGuardAsync({
      cwd: repoDir,
      baseRef: safeSha,
      headRef: riskySha,
      failOnRisk: 'true',
      commentPr: 'true',
      summaryFile: failCommentSum,
      outputFile: failCommentOut,
      extraEnv: {
        GITHUB_TOKEN: 'ghs_test_token',
        GITHUB_REPOSITORY: 'acme/shop',
        GITHUB_EVENT_PATH: prEventPath,
        GITHUB_API_URL: apiBaseUrl,
      },
    });
    assert.equal(
      failCommentRes.status,
      2,
      `Expected governance exit code 2 even when PR comment API returns 403, got ${failCommentRes.status}: ${failCommentRes.stderr}`,
    );
    assert.match(failCommentRes.stderr, /warning: failed to post\/update PR comment/i);
    const failCommentOutputs = parseGitHubOutput(readFileSync(failCommentOut, 'utf8'));
    assert.equal(failCommentOutputs['has-risk-flags'], 'true');
    assert.match(readFileSync(failCommentSum, 'utf8'), /BLOCKED:/);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolvePromise => server.close(resolvePromise));
  }

  // Case 10 (V24-P1-03): Legacy diffFlowDefinitions-only @archwayai/flows-config in a consumer repo MUST NEVER be used!
  // Place a fake legacy packages/config/dist/index.js exporting ONLY dummy diffFlowDefinitions returning zero risks
  // alongside the risky archway.flows.config.json PR diff.
  const legacyDistDir = path.join(configRepoDir, 'packages/config/dist');
  mkdirSync(legacyDistDir, { recursive: true });
  const legacyIndexPath = path.join(legacyDistDir, 'index.js');
  writeFileSync(
    legacyIndexPath,
    [
      'export function diffFlowDefinitions() {',
      '  return {',
      '    risks: [],',
      '    riskFlags: [],',
      '    summary: { addedNodes: 0, removedNodes: 0, modifiedNodes: 0, addedEdges: 0, removedEdges: 0, riskCount: 0, hasChanges: false, hasRiskFlags: false },',
      '  };',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  // 10a: Auto-discovery with Action's own run.mjs (no INPUT_CONFIG_PACKAGE) ignores consumer's legacy dist and exits 2
  const legacySkipOut = path.join(tempRoot, 'legacy-skip-out.txt');
  const legacySkipSum = path.join(tempRoot, 'legacy-skip-sum.md');
  const legacySkipRes = runGuard({
    cwd: configRepoDir,
    baseRef: cfgCosmeticSha,
    headRef: cfgRiskySha,
    configPackage: null,
    summaryFile: legacySkipSum,
    outputFile: legacySkipOut,
  });
  assert.equal(
    legacySkipRes.status,
    2,
    `Expected exit 2 (skipping consumer legacy module and loading envelope-capable diffFlowDocuments), got ${legacySkipRes.status}: ${legacySkipRes.stderr}`,
  );
  assert.match(readFileSync(legacySkipSum, 'utf8'), /external_write_activated/);

  // 10b: Isolated copy of run.mjs (NO repoFromAction dist) skips consumer's legacy packages/config/dist/index.js
  // and fails closed (exit 1) when no envelope-capable diffFlowDocuments module exists anywhere
  const isolatedActionDir = path.join(tempRoot, 'isolated-action/.github/actions/flow-diff-guard');
  mkdirSync(isolatedActionDir, { recursive: true });
  const isolatedRunnerPath = path.join(isolatedActionDir, 'run.mjs');
  copyFileSync(RUNNER_PATH, isolatedRunnerPath);

  const legacyFailClosedOut = path.join(tempRoot, 'legacy-fail-closed-out.txt');
  const legacyFailClosedSum = path.join(tempRoot, 'legacy-fail-closed-sum.md');
  const legacyFailClosedRes = runGuard({
    runnerPath: isolatedRunnerPath,
    cwd: configRepoDir,
    baseRef: cfgCosmeticSha,
    headRef: cfgRiskySha,
    configPackage: null,
    summaryFile: legacyFailClosedSum,
    outputFile: legacyFailClosedOut,
  });
  assert.equal(
    legacyFailClosedRes.status,
    1,
    `Expected exit 1 (fail closed) when only legacy diffFlowDefinitions-only module exists, got ${legacyFailClosedRes.status}: ${legacyFailClosedRes.stderr}`,
  );
  assert.match(legacyFailClosedRes.stderr, /diffFlowDocuments/);

  // 10c: Isolated copy of run.mjs with BOTH consumer legacy packages/config/dist/index.js AND an envelope-capable
  // @archwayai/flows-config in node_modules MUST skip the legacy dist and load diffFlowDocuments to exit 2
  writeFileSync(path.join(configRepoDir, 'package.json'), JSON.stringify({ name: 'consumer-test', type: 'module' }), 'utf8');
  const consumerScopeDir = path.join(configRepoDir, 'node_modules/@archwayai');
  mkdirSync(consumerScopeDir, { recursive: true });
  symlinkSync(
    path.join(REPO_ROOT, 'packages/config'),
    path.join(consumerScopeDir, 'flows-config'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const legacyFallbackSkipOut = path.join(tempRoot, 'legacy-fallback-skip-out.txt');
  const legacyFallbackSkipSum = path.join(tempRoot, 'legacy-fallback-skip-sum.md');
  const legacyFallbackSkipRes = runGuard({
    runnerPath: isolatedRunnerPath,
    cwd: configRepoDir,
    baseRef: cfgCosmeticSha,
    headRef: cfgRiskySha,
    configPackage: null,
    summaryFile: legacyFallbackSkipSum,
    outputFile: legacyFallbackSkipOut,
  });
  assert.equal(
    legacyFallbackSkipRes.status,
    2,
    `Expected isolated run.mjs to skip legacy packages/config/dist/index.js and load node_modules/@archwayai/flows-config to exit 2, got ${legacyFallbackSkipRes.status}: ${legacyFallbackSkipRes.stderr}`,
  );
  assert.match(readFileSync(legacyFallbackSkipSum, 'utf8'), /external_write_activated/);

  // 10d: Explicit INPUT_CONFIG_PACKAGE pointing to legacy module MUST fail closed (exit 1)
  const explicitLegacyOut = path.join(tempRoot, 'explicit-legacy-out.txt');
  const explicitLegacySum = path.join(tempRoot, 'explicit-legacy-sum.md');
  const explicitLegacyRes = runGuard({
    cwd: configRepoDir,
    baseRef: cfgCosmeticSha,
    headRef: cfgRiskySha,
    configPackage: legacyIndexPath,
    summaryFile: explicitLegacySum,
    outputFile: explicitLegacyOut,
  });
  assert.equal(
    explicitLegacyRes.status,
    1,
    `Expected explicit legacy config-package to fail closed with exit 1, got ${explicitLegacyRes.status}: ${explicitLegacyRes.stderr}`,
  );
  assert.match(explicitLegacyRes.stderr, /diffFlowDocuments/);

  // 10e: action.yml detect step MUST require diffFlowDocuments and emit needs-bootstrap=true when consumer only has legacy dist
  const actionYml = readFileSync(path.join(REPO_ROOT, '.github/actions/flow-diff-guard/action.yml'), 'utf8');
  const detectMatch = actionYml.match(
    /id: detect[\s\S]*?run: \|\n([\s\S]*?)\n\n\s+- name: Set up pnpm/,
  );
  assert.ok(detectMatch, 'Expected detect step bash script in action.yml');
  const detectScript = detectMatch[1].replace(/^ {8}/gm, '');
  rmSync(path.join(configRepoDir, 'node_modules'), { recursive: true, force: true });
  const detectOutputFile = path.join(tempRoot, 'detect-github-output.txt');
  writeFileSync(detectOutputFile, '', 'utf8');
  const detectRes = spawnSync('bash', ['-c', detectScript], {
    cwd: configRepoDir,
    encoding: 'utf8',
    env: {
      ...process.env,
      ACTION_ROOT: isolatedActionDir,
      INPUT_WORKING_DIRECTORY: configRepoDir,
      INPUT_CONFIG_PACKAGE: '',
      GITHUB_OUTPUT: detectOutputFile,
      GITHUB_WORKSPACE: configRepoDir,
    },
  });
  assert.equal(detectRes.status, 0, `action.yml detect step failed: ${detectRes.stderr}`);
  const detectOutputs = parseGitHubOutput(readFileSync(detectOutputFile, 'utf8'));
  assert.equal(
    detectOutputs['needs-bootstrap'],
    'true',
    `Expected action.yml detect probe to reject legacy diffFlowDefinitions-only module and request bootstrap, got ${JSON.stringify(detectOutputs)}`,
  );

  console.log(
    `flow-diff-guard E2E test OK: safe diff exit=0 (risk-count=0), risky modify exit=2 (risk-count=${riskyOutputs['risk-count']}), warn-only exit=0, add+delete exit=2, config-envelope PR exit=2 (risk-count=${cfgRiskyOutputs['risk-count']}), diverged merge-base exit=0 (0 false positives), paginated sticky PATCH #105 OK, comment API failure preserved exit=2, legacy diffFlowDefinitions-only rejection & bootstrap trigger OK.`,
  );
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
