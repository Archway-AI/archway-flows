/**
 * Behavioral unit tests for scripts/demo-durable-recovery.mjs:
 * - Fail-closed Cargo output parsing (requires exact named test ok + 1 passed; 0 failed)
 * - Offline preview branch, refreshed status, hold suppression, and v2 Slack text assertions
 * - End-to-end --offline execution and honest wording (no worker-kill / SIGKILL overclaims)
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  LIVE_TEMPORAL_TEST_NAME,
  assertOfflineRecoveryResults,
  parseCargoTestExecution,
  runDurableRecoveryDemo,
} from './demo-durable-recovery.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_SCRIPT = path.join(ROOT, 'scripts', 'demo-durable-recovery.mjs');

test('parseCargoTestExecution succeeds only when exact named test ok and 1 passed; 0 failed are observed', () => {
  const stdout = [
    'running 1 test',
    `test ${LIVE_TEMPORAL_TEST_NAME} ... ok`,
    '',
    'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 9 filtered out; finished in 6.42s',
  ].join('\n');

  const parsed = parseCargoTestExecution(stdout, '', LIVE_TEMPORAL_TEST_NAME);
  assert.equal(parsed.testName, LIVE_TEMPORAL_TEST_NAME);
  assert.equal(parsed.passed, 1);
  assert.equal(parsed.failed, 0);
  assert.match(parsed.namedTestLine, /merchant_post_wait_refresh_worker_restart_version_pin_e2e \.\.\. ok$/);
  assert.match(parsed.summaryLine, /1 passed; 0 failed/);
});

test('parseCargoTestExecution fails closed on 0 passed, wrong test name, missing test line, or multiple tests', () => {
  // Cargo exits 0 when a filter matches zero tests — parser MUST reject this.
  assert.throws(
    () =>
      parseCargoTestExecution(
        'running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 10 filtered out; finished in 0.00s\n',
        '',
        LIVE_TEMPORAL_TEST_NAME,
      ),
    /Expected exact passing test line/,
  );

  // Different test passed while expected test did not run.
  assert.throws(
    () =>
      parseCargoTestExecution(
        'running 1 test\ntest some_other_test ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 9 filtered out\n',
        '',
        LIVE_TEMPORAL_TEST_NAME,
      ),
    /Expected exact passing test line/,
  );

  // Exact named test ok line present, but summary line missing.
  assert.throws(
    () => parseCargoTestExecution(`test ${LIVE_TEMPORAL_TEST_NAME} ... ok\n`, '', LIVE_TEMPORAL_TEST_NAME),
    /Missing "test result: ok/,
  );

  // Summary reports 2 passed instead of 1 passed.
  assert.throws(
    () =>
      parseCargoTestExecution(
        `test ${LIVE_TEMPORAL_TEST_NAME} ... ok\ntest result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n`,
        '',
        LIVE_TEMPORAL_TEST_NAME,
      ),
    /did not prove 1 passed/,
  );

  // Summary reports 0 passed even if a stray line exists.
  assert.throws(
    () =>
      parseCargoTestExecution(
        `test ${LIVE_TEMPORAL_TEST_NAME} ... ok\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n`,
        '',
        LIVE_TEMPORAL_TEST_NAME,
      ),
    /did not prove 1 passed/,
  );
});

function makeDryRunFixture({ refreshStatus, displayStatus, branchResult, holdNotes, slackText }) {
  const steps = [
    {
      nodeId: 'refresh_1',
      type: 'refresh_entity',
      status: 'succeeded',
      output: {
        fulfillment_status: refreshStatus,
        display_fulfillment_status: displayStatus,
      },
    },
    {
      nodeId: 'branch_1',
      type: 'branch',
      status: 'succeeded',
      output: { result: branchResult },
    },
  ];
  if (holdNotes !== undefined) {
    steps.push({
      nodeId: 'hold_1',
      type: 'connect_tool',
      status: 'succeeded',
      skippedWrite: true,
      output: { args: { reason_notes: holdNotes } },
    });
  }
  if (slackText !== undefined) {
    steps.push({
      nodeId: 'slack_1',
      type: 'connect_tool',
      status: 'succeeded',
      skippedWrite: true,
      output: { args: { text: slackText } },
    });
  }
  return {
    ok: true,
    dryRun: true,
    executedExternalWrites: 0,
    simulatedDecisionPathVerified: true,
    liveProviderVerified: false,
    steps,
  };
}

test('assertOfflineRecoveryResults fails closed when v2 Slack text is stale or omitted, or when fulfilled order does not skip', () => {
  const validArgs = {
    step3Result: makeDryRunFixture({
      refreshStatus: 'unfulfilled',
      displayStatus: 'UNFULFILLED',
      branchResult: true,
      holdNotes: 'Held after 48h SLA check for order #1002',
      slackText: 'Order #1002 still unfulfilled after 48h - fulfillment held',
    }),
    simV1Fulfilled: makeDryRunFixture({
      refreshStatus: 'fulfilled',
      displayStatus: 'FULFILLED',
      branchResult: false,
    }),
    simV2NewRun: makeDryRunFixture({
      refreshStatus: 'unfulfilled',
      displayStatus: 'UNFULFILLED',
      branchResult: true,
      holdNotes: 'Held after 48h SLA check for order #5012',
      slackText: '[v2] NEW SLA TEMPLATE: order #5012',
    }),
    refreshNodeId: 'refresh_1',
    postWaitBranchId: 'branch_1',
    holdNodeId: 'hold_1',
    slackNodeId: 'slack_1',
    expectedV1UnfulfilledSlackText: 'Order #1002 still unfulfilled after 48h - fulfillment held',
    expectedV2SlackText: '[v2] NEW SLA TEMPLATE: order #5012',
  };

  const verified = assertOfflineRecoveryResults(validArgs);
  assert.equal(verified.v2SlackText, '[v2] NEW SLA TEMPLATE: order #5012');
  assert.equal(verified.fulfilledOrderSkippedHold, true);
  assert.equal(verified.fulfilledOrderSkippedAlert, true);

  // Stale v1 text rendered on v2 run MUST fail.
  assert.throws(
    () =>
      assertOfflineRecoveryResults({
        ...validArgs,
        simV2NewRun: makeDryRunFixture({
          refreshStatus: 'unfulfilled',
          displayStatus: 'UNFULFILLED',
          branchResult: true,
          holdNotes: 'Held after 48h SLA check for order #5012',
          slackText: 'Order #5012 still unfulfilled after 48h - fulfillment held',
        }),
      }),
    /Expected v2 new-run Slack step to render updated text/,
  );

  // Missing v2 Slack step MUST fail even if strict dry-run ok=true and 0 writes.
  assert.throws(
    () =>
      assertOfflineRecoveryResults({
        ...validArgs,
        simV2NewRun: makeDryRunFixture({
          refreshStatus: 'unfulfilled',
          displayStatus: 'UNFULFILLED',
          branchResult: true,
          holdNotes: 'Held after 48h SLA check for order #5012',
        }),
      }),
    /Expected v2 new-run Slack step to render updated text/,
  );

  // Fulfilled order that executes hold MUST fail.
  assert.throws(
    () =>
      assertOfflineRecoveryResults({
        ...validArgs,
        simV1Fulfilled: makeDryRunFixture({
          refreshStatus: 'fulfilled',
          displayStatus: 'FULFILLED',
          branchResult: false,
          holdNotes: 'unexpected hold',
        }),
      }),
    /skip fulfillment hold step/,
  );
});

test('demo-durable-recovery --offline verifies v1/v2 branches, rendered v2 Slack text, and avoids worker-kill claims', async () => {
  const summary = await runDurableRecoveryDemo({ offline: true, json: true });
  assert.equal(summary.ok, true);
  assert.equal(summary.recovery.mode, 'offline-preview');
  assert.equal(summary.recovery.executedExternalWrites, 0);
  assert.equal(summary.recovery.v1FulfilledRefreshStatus, 'fulfilled');
  assert.equal(summary.recovery.v1FulfilledBranchResult, false);
  assert.equal(summary.recovery.fulfilledOrderSkippedHold, true);
  assert.equal(summary.recovery.fulfilledOrderSkippedAlert, true);
  assert.equal(summary.recovery.v2RefreshStatus, 'unfulfilled');
  assert.equal(summary.recovery.v2BranchResult, true);
  assert.equal(summary.recovery.v2SlackExecutedSuppressed, true);
  assert.equal(summary.recovery.v2SlackText, '[v2] NEW SLA TEMPLATE: order #5012');
  assert.equal(summary.recovery.v1UnfulfilledSlackText, 'Order #1002 still unfulfilled after 48h - fulfillment held');

  const cliRun = spawnSync(process.execPath, [DEMO_SCRIPT, '--offline'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(cliRun.status, 0, `Offline CLI demo failed:\n${cliRun.stderr || cliRun.stdout}`);
  assert.doesNotMatch(cliRun.stdout, /worker[- ]kill/i);
  assert.match(cliRun.stdout, /\[v2\] NEW SLA TEMPLATE: order #5012/);
  assert.match(cliRun.stdout, /DEMO_OK=true MODE=offline-preview/);
});
