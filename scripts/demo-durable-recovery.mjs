#!/usr/bin/env node
/**
 * One-command 90-second Durable Recovery Demo (`pnpm run demo:durable-recovery`).
 *
 * Stage 1 (Steps 1-3 — Imported 48h Shopify .flow artifact):
 *   Step 1: Imports a real Shopify Flow .flow export (48h durable wait + hold + Slack alert).
 *   Step 2: Inspects the translated graph, auto-inserted post-wait refresh_entity step,
 *           compatibility warnings, TS + Rust WASM validation parity, and secret scan.
 *   Step 3: Executes a strict zero-write CLI dry-run (simulatedDecisionPathVerified: true,
 *           liveProviderVerified: false, executedExternalWrites: 0).
 *
 * Stage 2 (Step 4 — Distinct complementary durable recovery demonstration):
 *   - LIVE mode (when `temporal` CLI + `cargo` are available and `--offline` is not set):
 *     runs the real Rust `flows-worker` Temporal E2E test
 *     `merchant_post_wait_refresh_worker_restart_version_pin_e2e` against a real Temporal
 *     server and `commerce-mcp-mock`, proving a 4s durable wait, graceful worker shutdown
 *     and restart (`worker1.shutdown()` -> start `worker2`), v2 publish, post-wait refresh,
 *     pinned v1 completion, zero nondeterminism replay errors, and v2 pickup on new runs.
 *     Note: Stage 1 (48h imported `.flow`) and Stage 2 (4s Temporal restart/replay test) are
 *     distinct complementary demonstrations; unplanned SIGKILL crash recovery requires an
 *     independent process-termination test.
 *   - OFFLINE preview mode (`--offline` or when `temporal`/`cargo` are absent):
 *     clearly labels `MODE=offline-preview` and verifies immutable v1 vs v2 flow_version_id
 *     digests, post-wait refreshed order status values, executed branch decisions, hold/Slack
 *     suppression on fulfilled orders, and updated v2 Slack text via strict zero-write dry-runs.
 */
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_REL = 'examples/migration-corpus/shopify/02-high-value-hold-wait-refresh.flow';
const FIXTURE_PATH = path.join(ROOT, FIXTURE_REL);
const CONFIG_DIST = path.join(ROOT, 'packages', 'config', 'dist', 'index.js');
const EXTENSIONS_DIST = path.join(ROOT, 'packages', 'extensions', 'dist', 'index.js');
const WASM_DIST = path.join(ROOT, 'packages', 'kernel-wasm', 'dist', 'index.js');
const CLI_DIST = path.join(ROOT, 'packages', 'cli', 'dist', 'index.js');
const ANSI_ESCAPE_RE = /\x1B\[[0-9;]*[A-Za-z]/g;

export const LIVE_TEMPORAL_TEST_NAME = 'merchant_post_wait_refresh_worker_restart_version_pin_e2e';

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Fail-closed parser for Cargo test output.
 * Requires BOTH the exact named test pass line (`test <name> ... ok`) AND
 * a test summary line proving `1 passed; 0 failed` (with 0 ignored).
 */
export function parseCargoTestExecution(stdout, stderr = '', expectedTestName = LIVE_TEMPORAL_TEST_NAME) {
  const combined = `${stdout ?? ''}\n${stderr ?? ''}`.replace(ANSI_ESCAPE_RE, '');
  const lines = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const exactTestRe = new RegExp(`^test\\s+(?:[A-Za-z0-9_]+::)*${escapeRegExp(expectedTestName)}\\s+\\.\\.\\.\\s+ok$`);
  const namedTestLines = lines.filter((line) => exactTestRe.test(line));
  if (namedTestLines.length !== 1) {
    throw new Error(
      `Expected exact passing test line "test ${expectedTestName} ... ok" once in Cargo output, observed ${namedTestLines.length} match(es).`,
    );
  }

  const failedTestLine = lines.find((line) => /^test\s+.+\.\.\.\s+FAILED$/.test(line));
  if (failedTestLine) {
    throw new Error(`Observed failing Cargo test line: ${failedTestLine}`);
  }

  const summaryRe = /^test result:\s*ok\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;(?:[^;]*?\b(\d+)\s+ignored;)?/;
  const summaryLines = lines.filter((line) => summaryRe.test(line));
  if (summaryLines.length === 0) {
    throw new Error('Missing "test result: ok. 1 passed; 0 failed" summary line in Cargo output.');
  }

  const matchingSummaries = [];
  for (const summaryLine of summaryLines) {
    const match = summaryRe.exec(summaryLine);
    const passed = Number(match[1]);
    const failed = Number(match[2]);
    const ignored = match[3] !== undefined ? Number(match[3]) : 0;
    if (passed === 1 && failed === 0 && ignored === 0) {
      matchingSummaries.push({ summaryLine, passed, failed, ignored });
    } else {
      throw new Error(
        `Cargo test summary did not prove 1 passed / 0 failed / 0 ignored: "${summaryLine}"`,
      );
    }
  }

  return {
    testName: expectedTestName,
    namedTestLine: namedTestLines[0],
    summaryLine: matchingSummaries[0].summaryLine,
    passed: 1,
    failed: 0,
    ignored: 0,
  };
}

function assertStrictDryRunBase(result, label) {
  if (
    !result ||
    result.ok !== true ||
    result.dryRun !== true ||
    result.executedExternalWrites !== 0 ||
    result.simulatedDecisionPathVerified !== true ||
    result.liveProviderVerified !== false ||
    !Array.isArray(result.steps)
  ) {
    throw new Error(`Strict dry-run contract failed for ${label}: ${JSON.stringify(result)}`);
  }
}

function findStepByNodeId(result, nodeId) {
  return result.steps.find((step) => step && step.nodeId === nodeId);
}

/**
 * Verifies exact branch decisions, refreshed order status values, hold/Slack suppression
 * on fulfilled orders, and rendered v1/v2 Slack message text for offline preview dry-runs.
 */
export function assertOfflineRecoveryResults({
  step3Result,
  simV1Fulfilled,
  simV2NewRun,
  refreshNodeId,
  postWaitBranchId,
  holdNodeId,
  slackNodeId,
  expectedV1UnfulfilledSlackText,
  expectedV2SlackText,
}) {
  assertStrictDryRunBase(step3Result, 'v1-unfulfilled');
  assertStrictDryRunBase(simV1Fulfilled, 'v1-fulfilled');
  assertStrictDryRunBase(simV2NewRun, 'v2-new-run');

  // Case 1: v1 unfulfilled (#1002) refreshes unfulfilled, takes true branch, renders v1 hold + Slack
  const v1UnfRefresh = findStepByNodeId(step3Result, refreshNodeId);
  if (
    v1UnfRefresh?.status !== 'succeeded' ||
    v1UnfRefresh?.output?.fulfillment_status !== 'unfulfilled' ||
    v1UnfRefresh?.output?.display_fulfillment_status !== 'UNFULFILLED'
  ) {
    throw new Error(`Expected v1 unfulfilled refresh step output, got ${JSON.stringify(v1UnfRefresh)}`);
  }
  const v1UnfBranch = findStepByNodeId(step3Result, postWaitBranchId);
  if (v1UnfBranch?.status !== 'succeeded' || v1UnfBranch?.output?.result !== true) {
    throw new Error(`Expected v1 unfulfilled post-wait branch result=true, got ${JSON.stringify(v1UnfBranch)}`);
  }
  const v1UnfHold = findStepByNodeId(step3Result, holdNodeId);
  if (
    v1UnfHold?.status !== 'succeeded' ||
    v1UnfHold?.skippedWrite !== true ||
    typeof v1UnfHold?.output?.args?.reason_notes !== 'string' ||
    !v1UnfHold.output.args.reason_notes.includes('#1002')
  ) {
    throw new Error(`Expected v1 unfulfilled hold step suppressed for #1002, got ${JSON.stringify(v1UnfHold)}`);
  }
  const v1UnfSlack = findStepByNodeId(step3Result, slackNodeId);
  const v1SlackText = v1UnfSlack?.output?.args?.text;
  if (
    v1UnfSlack?.status !== 'succeeded' ||
    v1UnfSlack?.skippedWrite !== true ||
    v1SlackText !== expectedV1UnfulfilledSlackText ||
    v1SlackText.includes('[v2]')
  ) {
    throw new Error(
      `Expected v1 unfulfilled Slack text "${expectedV1UnfulfilledSlackText}", got ${JSON.stringify(v1UnfSlack)}`,
    );
  }

  // Case 2: v1 fulfilled (#5010) refreshes fulfilled, takes false branch, skips both hold and Slack
  const v1FulRefresh = findStepByNodeId(simV1Fulfilled, refreshNodeId);
  if (
    v1FulRefresh?.status !== 'succeeded' ||
    v1FulRefresh?.output?.fulfillment_status !== 'fulfilled' ||
    v1FulRefresh?.output?.display_fulfillment_status !== 'FULFILLED'
  ) {
    throw new Error(`Expected v1 fulfilled refresh step output, got ${JSON.stringify(v1FulRefresh)}`);
  }
  const v1FulBranch = findStepByNodeId(simV1Fulfilled, postWaitBranchId);
  if (v1FulBranch?.status !== 'succeeded' || v1FulBranch?.output?.result !== false) {
    throw new Error(`Expected v1 fulfilled post-wait branch result=false, got ${JSON.stringify(v1FulBranch)}`);
  }
  if (findStepByNodeId(simV1Fulfilled, holdNodeId)) {
    throw new Error('Expected fulfilled order after refresh to skip fulfillment hold step.');
  }
  if (findStepByNodeId(simV1Fulfilled, slackNodeId)) {
    throw new Error('Expected fulfilled order after refresh to skip Slack escalation step.');
  }

  // Case 3: v2 new run (#5012) refreshes unfulfilled, takes true branch, executes updated v2 Slack template
  const v2Refresh = findStepByNodeId(simV2NewRun, refreshNodeId);
  if (
    v2Refresh?.status !== 'succeeded' ||
    v2Refresh?.output?.fulfillment_status !== 'unfulfilled' ||
    v2Refresh?.output?.display_fulfillment_status !== 'UNFULFILLED'
  ) {
    throw new Error(`Expected v2 new-run refresh step output, got ${JSON.stringify(v2Refresh)}`);
  }
  const v2Branch = findStepByNodeId(simV2NewRun, postWaitBranchId);
  if (v2Branch?.status !== 'succeeded' || v2Branch?.output?.result !== true) {
    throw new Error(`Expected v2 new-run post-wait branch result=true, got ${JSON.stringify(v2Branch)}`);
  }
  const v2Hold = findStepByNodeId(simV2NewRun, holdNodeId);
  if (
    v2Hold?.status !== 'succeeded' ||
    v2Hold?.skippedWrite !== true ||
    typeof v2Hold?.output?.args?.reason_notes !== 'string' ||
    !v2Hold.output.args.reason_notes.includes('#5012')
  ) {
    throw new Error(`Expected v2 new-run hold step suppressed for #5012, got ${JSON.stringify(v2Hold)}`);
  }
  const v2Slack = findStepByNodeId(simV2NewRun, slackNodeId);
  const v2SlackText = v2Slack?.output?.args?.text;
  if (
    v2Slack?.status !== 'succeeded' ||
    v2Slack?.skippedWrite !== true ||
    v2SlackText !== expectedV2SlackText
  ) {
    throw new Error(
      `Expected v2 new-run Slack step to render updated text "${expectedV2SlackText}", got ${JSON.stringify(v2Slack)}`,
    );
  }

  return {
    v1UnfulfilledRefreshStatus: v1UnfRefresh.output.fulfillment_status,
    v1UnfulfilledBranchResult: v1UnfBranch.output.result,
    v1UnfulfilledSlackText: v1SlackText,
    v1FulfilledRefreshStatus: v1FulRefresh.output.fulfillment_status,
    v1FulfilledBranchResult: v1FulBranch.output.result,
    fulfilledOrderSkippedHold: true,
    fulfilledOrderSkippedAlert: true,
    v2RefreshStatus: v2Refresh.output.fulfillment_status,
    v2BranchResult: v2Branch.output.result,
    v2HoldExecutedSuppressed: true,
    v2SlackExecutedSuppressed: true,
    v2SlackText,
  };
}

function buildPinnedDescriptors(exportTop25ConnectTools) {
  return new Map(
    exportTop25ConnectTools().map((tool) => {
      const readOnly = tool.sideEffects === 'none';
      const idempotent = tool.sideEffects === 'idempotent' || readOnly;
      return [
        tool.name,
        {
          name: tool.name,
          schemaHash: tool.schemaHash,
          inputSchema: tool.inputSchema ?? {},
          readOnly,
          idempotent,
          nonIdempotent: tool.sideEffects === 'non_idempotent',
        },
      ];
    }),
  );
}

function commandAvailable(cmd, args = ['--version']) {
  const probe = spawnSync(cmd, args, { stdio: 'ignore' });
  return probe.status === 0;
}

function findTemporalBinary() {
  if (commandAvailable('temporal', ['--version'])) return 'temporal';
  const fallback = path.join(homedir(), '.temporalio', 'bin', 'temporal');
  if (existsSync(fallback) && commandAvailable(fallback, ['--version'])) return fallback;
  return null;
}

function sha256Short(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16);
}

function runStrictCliDryRun(def, tmpDir, label) {
  const filePath = path.join(tmpDir, `${label}.flow.json`);
  writeFileSync(filePath, JSON.stringify(def, null, 2), 'utf8');
  const stdout = execFileSync(
    process.execPath,
    [CLI_DIST, 'test', filePath, '--dry-run', '--strict'],
    { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return JSON.parse(stdout);
}

export async function runDurableRecoveryDemo({ offline = false, json = false } = {}) {
  const started = performance.now();
  for (const [label, target] of [
    ['@archwayai/flows-config', CONFIG_DIST],
    ['@archwayai/flows-extensions', EXTENSIONS_DIST],
    ['@archwayai/flows-cli', CLI_DIST],
    ['Shopify .flow fixture', FIXTURE_PATH],
  ]) {
    if (!existsSync(target)) {
      throw new Error(`Missing required artifact (${label}): ${path.relative(ROOT, target)}. Run: pnpm -r build`);
    }
  }

  const log = (...args) => {
    if (!json) console.log(...args);
  };

  const [configMod, extensionsMod] = await Promise.all([
    import(pathToFileURL(CONFIG_DIST).href),
    import(pathToFileURL(EXTENSIONS_DIST).href),
  ]);
  const {
    canonicalizeJson,
    importShopifyFlow,
    scanRawSecrets,
    validateFlowDefinition,
  } = configMod;
  const { exportTop25ConnectTools } = extensionsMod;

  let wasmMod = null;
  try {
    if (existsSync(WASM_DIST)) {
      const loaded = await import(pathToFileURL(WASM_DIST).href);
      await loaded.initKernel();
      wasmMod = loaded;
    }
  } catch {
    wasmMod = null;
  }

  const descriptors = buildPinnedDescriptors(exportTop25ConnectTools);
  const rawFlow = readFileSync(FIXTURE_PATH, 'utf8');

  log('========================================================================');
  log('Archway Flows 90-Second Durable Recovery Demo');
  log('========================================================================');
  log('');

  // Stage 1 / Step 1: Import Shopify Flow .flow export
  log(`[Step 1/4] Stage 1 — Importing Shopify Flow export (48h wait): ${FIXTURE_REL}`);
  const imported = importShopifyFlow(rawFlow, { toolDescriptors: descriptors });
  if (!imported.ok || imported.report.migrationStatus !== 'complete') {
    throw new Error(`Unexpected Shopify Flow import status: ok=${imported.ok} status=${imported.report.migrationStatus}`);
  }
  const defV1 = imported.definition;
  const secrets = scanRawSecrets(defV1);
  if (secrets.length > 0) {
    throw new Error(`Expected 0 raw secrets, found ${secrets.length}`);
  }
  log(`  Imported slug: ${defV1.slug}`);
  log(`  Trigger: ${defV1.trigger.type} (${defV1.trigger.provider ?? 'generic'} / ${defV1.trigger.topic ?? 'manual'})`);
  log(`  Migration status: ${imported.report.migrationStatus} | Raw secrets: ${secrets.length}`);
  log('');

  // Stage 1 / Step 2: Inspect translated graph, auto-inserted refresh_entity step, and warnings
  log('[Step 2/4] Stage 1 — Translated graph, auto-inserted post-wait refresh, and validation');
  const waitNode = defV1.nodes.find((n) => n.type === 'wait');
  const refreshNode = defV1.nodes.find((n) => n.type === 'refresh_entity');
  const holdNode = defV1.nodes.find((n) => n.tool === 'shopify_hold_fulfillment_order');
  const slackNode = defV1.nodes.find((n) => n.tool === 'slack_post_message');
  const postWaitBranchNode = defV1.nodes.find(
    (n) =>
      n.type === 'branch' &&
      JSON.stringify(n.condition ?? {}).includes(`steps.${refreshNode?.id}.output.fulfillment_status`),
  );
  if (!waitNode || !refreshNode || !holdNode || !slackNode || !postWaitBranchNode) {
    throw new Error('Expected wait, refresh_entity, post-wait branch, hold, and Slack nodes in imported workflow.');
  }
  const tsVal = validateFlowDefinition(defV1, { strict: true });
  const tsErrors = tsVal.findings.filter((f) => f.severity === 'error');
  if (tsErrors.length > 0) {
    throw new Error(`TS validator errors: ${tsErrors.map((e) => e.message).join('; ')}`);
  }
  let wasmValid = null;
  if (wasmMod) {
    const wasmVal = await wasmMod.validateFlow(defV1);
    wasmValid = wasmVal.valid === true;
    if (!wasmValid) {
      throw new Error(`Rust WASM validator errors: ${wasmVal.errors.map((e) => e.message).join('; ')}`);
    }
  }
  for (const node of defV1.nodes) {
    const marker = node.type === 'refresh_entity' ? '  <-- auto-inserted post-wait refresh' : '';
    const extra = node.tool ? ` tool=${node.tool}` : node.durationSec ? ` durationSec=${node.durationSec}` : '';
    log(`  - ${node.id} [${node.type}]${extra}${marker}`);
  }
  const warningCodes = (imported.report.warnings ?? []).map((w) => w.code);
  log(`  Compatibility warnings (${warningCodes.length}): ${warningCodes.join(', ')}`);
  log(`  Validation parity: TypeScript=valid | Rust WASM=${wasmValid === null ? 'unavailable' : 'valid'}`);
  log('');

  // Stage 1 / Step 3: Strict zero-write CLI dry-run
  log('[Step 3/4] Stage 1 — Strict zero-write dry-run (`archway-flows test --dry-run --strict`)');
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'flows-durable-demo-'));
  let step3Result;
  let recoverySummary;

  try {
    const triggerId = defV1.trigger.id;
    const pinnedV1Unfulfilled = {
      ...defV1,
      pinData: {
        [triggerId]: {
          payload: {
            id: '820982911946154502',
            name: '#1002',
            total_price: '640.00',
            currency: 'USD',
            fulfillment_status: 'UNFULFILLED',
          },
        },
        [refreshNode.id]: {
          order_id: '820982911946154502',
          name: '#1002',
          fulfillment_status: 'unfulfilled',
          display_fulfillment_status: 'UNFULFILLED',
          total_price: '640.00',
          currency: 'USD',
        },
      },
    };
    step3Result = runStrictCliDryRun(pinnedV1Unfulfilled, tmpDir, 'step3-strict-dry-run');
    assertStrictDryRunBase(step3Result, 'step3-strict-dry-run');
    log(
      `  simulatedDecisionPathVerified=${step3Result.simulatedDecisionPathVerified} | ` +
        `liveProviderVerified=${step3Result.liveProviderVerified} | ` +
        `executedExternalWrites=${step3Result.executedExternalWrites} | ` +
        `stepsExecuted=${step3Result.steps.length}`,
    );
    log('');

    // Stage 2 / Step 4: Durable recovery proof (live Temporal graceful restart + replay OR offline preview)
    const temporalBin = offline ? null : findTemporalBinary();
    const hasCargo = offline ? false : commandAvailable('cargo', ['--version']);
    const liveAvailable = Boolean(temporalBin && hasCargo && existsSync(path.join(ROOT, 'Cargo.toml')));

    if (liveAvailable) {
      log('[Step 4/4] Stage 2 — Live Temporal graceful worker shutdown/restart & pinned-version replay');
      log('  MODE=live-temporal');
      log('  Scope note: Stage 1 (imported 48h Shopify .flow artifact) and Stage 2 (4s Temporal');
      log('              merchant_workflows_e2e restart/replay test against commerce-mcp-mock) are');
      log('              distinct complementary demonstrations. Unplanned SIGKILL crash recovery');
      log('              requires an independent process-termination test.');
      log('  Running real Temporal Server + Rust flows-worker restart & version-pin E2E:');
      log('    1. Start ephemeral Temporal dev server + commerce-mcp-mock + flows-worker #1');
      log('    2. Launch 2 runs pinned to flow_version_id=v1 -> both enter 4s durable wait timer');
      log('    3. Gracefully shut down flows-worker #1 (`worker1.shutdown()`) mid-wait (0 refresh/Slack calls)');
      log('    4. Publish flow_version_id=v2 and update mock order state (5010=FULFILLED, 5011=UNFULFILLED)');
      log('    5. Start flows-worker #2 -> sleeping runs finish on pinned v1, replay with 0 NDE, new run picks up v2');
      const liveStart = performance.now();
      const cargoRun = spawnSync(
        'cargo',
        [
          'test',
          '--locked',
          '-p',
          'flows-worker',
          '--test',
          'merchant_workflows_e2e',
          LIVE_TEMPORAL_TEST_NAME,
          '--',
          '--exact',
          '--nocapture',
        ],
        {
          cwd: ROOT,
          encoding: 'utf8',
          env: process.env,
        },
      );
      const liveElapsedSec = Number(((performance.now() - liveStart) / 1000).toFixed(2));
      if (cargoRun.error) {
        throw new Error(`Live Temporal restart/replay proof failed to launch cargo: ${cargoRun.error.message}`);
      }
      if (cargoRun.status !== 0) {
        throw new Error(
          `Live Temporal restart/replay proof failed (exit ${cargoRun.status}):\n${cargoRun.stderr || cargoRun.stdout}`,
        );
      }
      const parsedCargo = parseCargoTestExecution(
        cargoRun.stdout ?? '',
        cargoRun.stderr ?? '',
        LIVE_TEMPORAL_TEST_NAME,
      );
      log(`  Observed test:   ${parsedCargo.namedTestLine}`);
      log(`  Observed result: ${parsedCargo.summaryLine} (${liveElapsedSec}s)`);
      log('  Verified: graceful mid-wait worker shutdown & restart (`worker1.shutdown()` -> `worker2`)');
      log('            succeeded against real Temporal Server and `commerce-mcp-mock`; sleeping v1 runs');
      log('            refreshed mock order state and executed pinned v1 (0 Slack for fulfilled, [v1] alert');
      log('            for unfulfilled, 0 Temporal NDE replay errors); fresh run picked up v2.');
      recoverySummary = {
        mode: 'live-temporal',
        temporalBinary: temporalBin,
        testName: LIVE_TEMPORAL_TEST_NAME,
        observedNamedTestLine: parsedCargo.namedTestLine,
        observedSummaryLine: parsedCargo.summaryLine,
        passedTests: parsedCargo.passed,
        failedTests: parsedCargo.failed,
        providerMode: 'commerce-mcp-mock',
        distinctFromImportedArtifact: true,
        gracefulWorkerShutdownRestartVerified: true,
        unplannedSigkillCrashVerified: false,
        versionPinningVerified: true,
        postWaitRefreshVerified: true,
        replayNdeCount: 0,
        liveElapsedSec,
      };
    } else {
      log('[Step 4/4] Stage 2 — Durable recovery & pinned flow_version_id offline preview');
      log('  MODE=offline-preview (install temporal CLI + cargo for live Temporal graceful restart & replay proof)');

      // Build immutable v1 vs v2 snapshots and verify deterministic version pinning + post-wait branching
      const v1VersionId = `fv_${sha256Short(canonicalizeJson(defV1))}`;
      const defV2 = structuredClone(defV1);
      const slackV2 = defV2.nodes.find((n) => n.id === slackNode.id);
      if (!slackV2?.args) {
        throw new Error(`Expected Slack step ${slackNode.id} with args in cloned v2 definition.`);
      }
      slackV2.args.text = { $expr: `concat("[v2] NEW SLA TEMPLATE: order ", str(trigger.payload.name))` };
      const v2VersionId = `fv_${sha256Short(canonicalizeJson(defV2))}`;
      if (v1VersionId === v2VersionId) {
        throw new Error('Expected distinct immutable flow_version_id digests for v1 and v2.');
      }

      const v2TsErrors = validateFlowDefinition(defV2, { strict: true }).findings.filter((f) => f.severity === 'error');
      if (v2TsErrors.length > 0) {
        throw new Error(`v2 definition invalid: ${v2TsErrors.map((e) => e.message).join('; ')}`);
      }
      if (wasmMod) {
        const v2Wasm = await wasmMod.validateFlow(defV2);
        if (!v2Wasm.valid) {
          throw new Error(`v2 WASM validation failed: ${v2Wasm.errors.map((e) => e.message).join('; ')}`);
        }
      }

      // Case A: Sleeping v1 run resumes after order became FULFILLED -> skips hold & Slack
      const pinnedV1Fulfilled = {
        ...defV1,
        pinData: {
          [triggerId]: {
            payload: {
              id: '820982911946154510',
              name: '#5010',
              total_price: '640.00',
              currency: 'USD',
              fulfillment_status: 'UNFULFILLED',
            },
          },
          [refreshNode.id]: {
            order_id: '820982911946154510',
            name: '#5010',
            fulfillment_status: 'fulfilled',
            display_fulfillment_status: 'FULFILLED',
            total_price: '640.00',
            currency: 'USD',
          },
        },
      };
      const simV1Fulfilled = runStrictCliDryRun(pinnedV1Fulfilled, tmpDir, 'v1-fulfilled');

      // Case B: Brand-new run executes v2 with updated [v2] Slack template
      const pinnedV2NewRun = {
        ...defV2,
        pinData: {
          [triggerId]: {
            payload: {
              id: '820982911946154512',
              name: '#5012',
              total_price: '780.00',
              currency: 'USD',
              fulfillment_status: 'UNFULFILLED',
            },
          },
          [refreshNode.id]: {
            order_id: '820982911946154512',
            name: '#5012',
            fulfillment_status: 'unfulfilled',
            display_fulfillment_status: 'UNFULFILLED',
            total_price: '780.00',
            currency: 'USD',
          },
        },
      };
      const simV2NewRun = runStrictCliDryRun(pinnedV2NewRun, tmpDir, 'v2-new-run');

      const offlineChecks = assertOfflineRecoveryResults({
        step3Result,
        simV1Fulfilled,
        simV2NewRun,
        refreshNodeId: refreshNode.id,
        postWaitBranchId: postWaitBranchNode.id,
        holdNodeId: holdNode.id,
        slackNodeId: slackNode.id,
        expectedV1UnfulfilledSlackText: 'Order #1002 still unfulfilled after 48h - fulfillment held',
        expectedV2SlackText: '[v2] NEW SLA TEMPLATE: order #5012',
      });

      log(`  Pinned v1 flow_version_id: ${v1VersionId}`);
      log(`  Published v2 flow_version_id: ${v2VersionId}`);
      log(`  - Order #5010 (refreshed=${offlineChecks.v1FulfilledRefreshStatus}, branch=${offlineChecks.v1FulfilledBranchResult} on v1): skipped hold & Slack (0 external writes)`);
      log(`  - Order #1002 (refreshed=${offlineChecks.v1UnfulfilledRefreshStatus}, branch=${offlineChecks.v1UnfulfilledBranchResult} on v1): rendered "${offlineChecks.v1UnfulfilledSlackText}" (0 external writes)`);
      log(`  - Order #5012 (refreshed=${offlineChecks.v2RefreshStatus}, branch=${offlineChecks.v2BranchResult} on v2): rendered "${offlineChecks.v2SlackText}" (0 external writes)`);
      log('  Tip: install `temporal` CLI + `cargo` and rerun without `--offline` for live Temporal graceful restart & replay proof.');

      recoverySummary = {
        mode: 'offline-preview',
        v1VersionId,
        v2VersionId,
        ...offlineChecks,
        v1DryRunVerified: step3Result.simulatedDecisionPathVerified,
        v2DryRunVerified: simV2NewRun.simulatedDecisionPathVerified,
        executedExternalWrites: 0,
      };
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  const elapsedSec = Number(((performance.now() - started) / 1000).toFixed(2));
  const summary = {
    schema: 'archway.flows.durable-recovery-demo.v1',
    ok: true,
    fixture: FIXTURE_REL,
    importedSlug: defV1.slug,
    autoInsertedRefreshNodeId: refreshNode.id,
    warningCodes,
    wasmValidated: wasmValid,
    strictDryRun: {
      simulatedDecisionPathVerified: step3Result.simulatedDecisionPathVerified,
      liveProviderVerified: step3Result.liveProviderVerified,
      executedExternalWrites: step3Result.executedExternalWrites,
    },
    recovery: recoverySummary,
    elapsedSec,
  };

  log('');
  log(`DEMO_OK=true MODE=${recoverySummary.mode} ELAPSED_SEC=${elapsedSec}`);
  if (json) {
    console.log(JSON.stringify(summary, null, 2));
  }
  return summary;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const offline = process.argv.includes('--offline');
  const json = process.argv.includes('--json');
  await runDurableRecoveryDemo({ offline, json });
}
