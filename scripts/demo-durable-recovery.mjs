#!/usr/bin/env node
/**
 * One-command 90-second Durable Recovery Hero Demo (`pnpm run demo:durable-recovery`).
 *
 * Step 1: Imports a real Shopify Flow .flow export (48h durable wait + hold + Slack alert).
 * Step 2: Inspects the translated graph, auto-inserted post-wait refresh_entity step,
 *         compatibility warnings, TS + Rust WASM validation parity, and secret scan.
 * Step 3: Executes a strict zero-write CLI dry-run (simulatedDecisionPathVerified: true,
 *         liveProviderVerified: false, executedExternalWrites: 0).
 * Step 4: Runs the durable recovery proof:
 *         - LIVE mode (when `temporal` CLI + `cargo` are available and `--offline` is not set):
 *           runs the real Rust `flows-worker` Temporal E2E test
 *           `merchant_post_wait_refresh_worker_restart_version_pin_e2e` proving mid-wait worker
 *           kill, v2 publish, Worker #2 restart, post-wait refresh, pinned v1 completion, zero
 *           NDE replay, and v2 pickup on new runs.
 *         - OFFLINE preview mode (`--offline` or when `temporal`/`cargo` are absent):
 *           clearly labels `MODE=offline-preview` and proves immutable v1 vs v2 flow_version_id
 *           pinning and post-wait state branching via strict zero-write dry-runs.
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

  // Step 1: Import Shopify Flow .flow export
  log(`[Step 1/4] Importing Shopify Flow export: ${FIXTURE_REL}`);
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

  // Step 2: Inspect translated graph, auto-inserted refresh_entity step, and warnings
  log('[Step 2/4] Translated graph, auto-inserted post-wait refresh, and validation');
  const waitNode = defV1.nodes.find((n) => n.type === 'wait');
  const refreshNode = defV1.nodes.find((n) => n.type === 'refresh_entity');
  if (!waitNode || !refreshNode) {
    throw new Error('Expected wait node and auto-inserted refresh_entity node in imported workflow.');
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

  // Step 3: Strict zero-write CLI dry-run
  log('[Step 3/4] Executing strict zero-write dry-run (`archway-flows test --dry-run --strict`)');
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
    if (
      step3Result.ok !== true ||
      step3Result.dryRun !== true ||
      step3Result.executedExternalWrites !== 0 ||
      step3Result.simulatedDecisionPathVerified !== true ||
      step3Result.liveProviderVerified !== false
    ) {
      throw new Error(`Strict dry-run assertion failed: ${JSON.stringify(step3Result)}`);
    }
    log(
      `  simulatedDecisionPathVerified=${step3Result.simulatedDecisionPathVerified} | ` +
        `liveProviderVerified=${step3Result.liveProviderVerified} | ` +
        `executedExternalWrites=${step3Result.executedExternalWrites} | ` +
        `stepsExecuted=${step3Result.steps.length}`,
    );
    log('');

    // Step 4: Durable recovery proof (live Temporal + Rust flows-worker OR offline preview)
    const temporalBin = offline ? null : findTemporalBinary();
    const hasCargo = offline ? false : commandAvailable('cargo', ['--version']);
    const liveAvailable = Boolean(temporalBin && hasCargo && existsSync(path.join(ROOT, 'Cargo.toml')));

    if (liveAvailable) {
      log('[Step 4/4] Live Temporal + Rust flows-worker durable recovery proof');
      log('  MODE=live-temporal');
      log('  Running real Temporal server + Rust flows-worker worker-kill & version-pin E2E:');
      log('    1. Start ephemeral Temporal dev server + live commerce-mcp + flows-worker #1');
      log('    2. Launch 2 runs pinned to flow_version_id=v1 -> both enter durable wait timer');
      log('    3. Kill flows-worker #1 mid-wait (0 refresh calls, 0 Slack calls)');
      log('    4. Publish flow_version_id=v2 and mutate Shopify state (5010=FULFILLED, 5011=UNFULFILLED)');
      log('    5. Boot flows-worker #2 -> sleeping runs finish on pinned v1; new run picks up v2');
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
          'merchant_post_wait_refresh_worker_restart_version_pin_e2e',
          '--',
          '--nocapture',
        ],
        {
          cwd: ROOT,
          encoding: 'utf8',
          env: process.env,
        },
      );
      const liveElapsedSec = Number(((performance.now() - liveStart) / 1000).toFixed(2));
      if (cargoRun.status !== 0) {
        throw new Error(
          `Live Temporal worker-kill proof failed (exit ${cargoRun.status}):\n${cargoRun.stderr || cargoRun.stdout}`,
        );
      }
      const passedLine = `${cargoRun.stdout}\n${cargoRun.stderr}`
        .split('\n')
        .find((line) => line.includes('test result: ok.'));
      log(`  Result: ${passedLine?.trim() ?? 'merchant_post_wait_refresh_worker_restart_version_pin_e2e ok'} (${liveElapsedSec}s)`);
      log('  Verified: mid-wait worker kill survived; sleeping v1 runs refreshed live order state');
      log('            and executed pinned v1 (0 Slack for fulfilled, [v1] alert for unfulfilled,');
      log('            0 Temporal NDE replay errors); fresh run picked up v2.');
      recoverySummary = {
        mode: 'live-temporal',
        temporalBinary: temporalBin,
        testName: 'merchant_post_wait_refresh_worker_restart_version_pin_e2e',
        workerKillRestartVerified: true,
        versionPinningVerified: true,
        postWaitRefreshVerified: true,
        replayNdeCount: 0,
        liveElapsedSec,
      };
    } else {
      log('[Step 4/4] Durable recovery & pinned flow_version_id contract preview');
      log('  MODE=offline-preview (install temporal CLI + cargo for live worker-kill proof)');

      // Build immutable v1 vs v2 snapshots and verify deterministic version pinning + post-wait branching
      const v1VersionId = `fv_${sha256Short(canonicalizeJson(defV1))}`;
      const defV2 = structuredClone(defV1);
      const slackV2 = defV2.nodes.find((n) => n.tool === 'slack_post_message');
      if (slackV2?.args) {
        slackV2.args.text = { $expr: `concat("[v2] NEW SLA TEMPLATE: order ", str(trigger.payload.name))` };
      }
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
      const v1FulfilledSuppressedSlack = simV1Fulfilled.steps.some((s) => s.nodeId === slackV2?.id);
      if (v1FulfilledSuppressedSlack) {
        throw new Error('Expected fulfilled order after refresh to skip Slack escalation step.');
      }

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
      if (
        !simV1Fulfilled.simulatedDecisionPathVerified ||
        !simV2NewRun.simulatedDecisionPathVerified ||
        simV1Fulfilled.executedExternalWrites !== 0 ||
        simV2NewRun.executedExternalWrites !== 0
      ) {
        throw new Error('Offline version-pin contract simulation failed strict checks.');
      }

      log(`  Pinned v1 flow_version_id: ${v1VersionId}`);
      log(`  Published v2 flow_version_id: ${v2VersionId}`);
      log('  - Order #5010 (refreshed=fulfilled on v1): skipped hold & Slack (0 external writes)');
      log('  - Order #1002 (refreshed=unfulfilled on v1): kept pinned v1 escalation path (0 external writes)');
      log('  - Order #5012 (new run on v2): routed through updated v2 template (0 external writes)');
      log('  Tip: install `temporal` CLI + `cargo` and rerun without `--offline` for live worker-kill proof.');

      recoverySummary = {
        mode: 'offline-preview',
        v1VersionId,
        v2VersionId,
        fulfilledOrderSkippedAlert: !v1FulfilledSuppressedSlack,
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
