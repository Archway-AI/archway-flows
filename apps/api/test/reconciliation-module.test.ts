import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyPersistedStepProvenance as indexClassifyPersistedStepProvenance,
  runHasActiveFinancialIssue as indexRunHasActiveFinancialIssue,
  runHasReconciliationAttention as indexRunHasReconciliationAttention,
  summarizeRunReconciliation as indexSummarizeRunReconciliation,
} from '../dist/index.js';
import {
  ALLOWED_RECONCILIATION_CATEGORIES,
  RECONCILIATION_RESOLUTIONS_NAMESPACE,
  SIMULATED_STEPS_NAMESPACE,
  classifyPersistedStepProvenance,
  collectDefinitionGraphFacts,
  decodeReconciliationCursor,
  encodeReconciliationCursor,
  extractSimulatedStepIds,
  isLiveStepOutput,
  isSimulatedStepOutput,
  issueMatchesRequestedStepId,
  liveStepOutputSql,
  normalizeStepRow,
  parseReconciliationResolutions,
  parseStoredIssueResolution,
  paymentReconciliationStepSql,
  runHasActiveFinancialIssue,
  runHasReconciliationAttention,
  selectRunTimestampIso,
  simulatedStepOutputSql,
  stepMatchesLegacyStepId,
  summarizeRunReconciliation,
  type RunReconciliationIssueItem,
} from '../dist/reconciliation.js';

test('index.ts re-exports reconciliation runtime functions identically', () => {
  assert.equal(indexClassifyPersistedStepProvenance, classifyPersistedStepProvenance);
  assert.equal(indexSummarizeRunReconciliation, summarizeRunReconciliation);
  assert.equal(indexRunHasActiveFinancialIssue, runHasActiveFinancialIssue);
  assert.equal(indexRunHasReconciliationAttention, runHasReconciliationAttention);
  assert.equal(SIMULATED_STEPS_NAMESPACE, '_simulated_steps');
  assert.equal(RECONCILIATION_RESOLUTIONS_NAMESPACE, '_reconciliation_resolutions');
  assert.equal(ALLOWED_RECONCILIATION_CATEGORIES.size, 8);
});

test('reconciliation cursor encodes and validates priority, rank, timestamp, and bounds', () => {
  const financialCursor = {
    v: 1 as const,
    p: 'financial' as const,
    r: 1,
    t: '2026-04-15T12:34:56.789012Z',
    id: 'run_01',
  };
  const encodedFinancial = encodeReconciliationCursor(financialCursor);
  assert.deepEqual(decodeReconciliationCursor(encodedFinancial, 'financial'), financialCursor);
  assert.equal(decodeReconciliationCursor(encodedFinancial, 'recent'), null);

  const recentCursor = {
    v: 1 as const,
    p: 'recent' as const,
    r: 0,
    t: '2026-04-15T12:34:56Z',
    id: 'run_02',
  };
  const encodedRecent = encodeReconciliationCursor(recentCursor);
  assert.deepEqual(decodeReconciliationCursor(encodedRecent, 'recent'), recentCursor);

  const badRankRecent = Buffer.from(
    JSON.stringify({ v: 1, p: 'recent', r: 1, t: '2026-04-15T12:34:56Z', id: 'run_02' }),
    'utf8',
  ).toString('base64url');
  assert.equal(decodeReconciliationCursor(badRankRecent, 'recent'), null);

  const badRankFinancial = Buffer.from(
    JSON.stringify({ v: 1, p: 'financial', r: 2, t: '2026-04-15T12:34:56Z', id: 'run_02' }),
    'utf8',
  ).toString('base64url');
  assert.equal(decodeReconciliationCursor(badRankFinancial, 'financial'), null);

  const badTimestamp = Buffer.from(
    JSON.stringify({ v: 1, p: 'financial', r: 0, t: 'not-a-timestamp', id: 'run_02' }),
    'utf8',
  ).toString('base64url');
  assert.equal(decodeReconciliationCursor(badTimestamp, 'financial'), null);

  const longId = Buffer.from(
    JSON.stringify({ v: 1, p: 'financial', r: 0, t: '2026-04-15T12:34:56Z', id: 'x'.repeat(129) }),
    'utf8',
  ).toString('base64url');
  assert.equal(decodeReconciliationCursor(longId, 'financial'), null);

  assert.equal(decodeReconciliationCursor('', 'financial'), null);
  assert.equal(decodeReconciliationCursor('not+base64url!', 'financial'), null);
  assert.equal(decodeReconciliationCursor('a'.repeat(513), 'financial'), null);
});

test('resolution parser enforces v2 key integrity and v1 dual scoping', () => {
  const validEntry = {
    issue_key: 'capture_reconciliation:capture:0123456789abcdef',
    category: 'capture_reconciliation',
    step_id: 'capture',
    evidence_digest: '0123456789abcdef',
    resolved_at: '2026-04-15T10:00:00Z',
    resolved_by: 'operator@example.com',
    note: 'verified in stripe',
  };
  assert.deepEqual(parseStoredIssueResolution(validEntry), validEntry);
  assert.equal(parseStoredIssueResolution({ ...validEntry, category: 'unknown_cat' }), null);

  const parsedV2 = parseReconciliationResolutions({
    version: 2,
    items: {
      [validEntry.issue_key]: validEntry,
      'mismatched:key:aaaaaaaaaaaaaaaa': validEntry,
    },
  });
  assert.equal(parsedV2.legacyScoped, null);
  assert.equal(parsedV2.byIssueKey.size, 1);
  assert.deepEqual(parsedV2.byIssueKey.get(validEntry.issue_key), validEntry);

  const parsedV1Scoped = parseReconciliationResolutions({
    resolvedAt: '2026-04-15T10:00:00Z',
    resolvedBy: 'ops',
    stepId: 'capture',
    category: 'capture_reconciliation',
    resolution_note: 'legacy note',
  });
  assert.equal(parsedV1Scoped.byIssueKey.size, 0);
  assert.deepEqual(parsedV1Scoped.legacyScoped, {
    issue_key: null,
    evidence_digest: null,
    resolved_at: '2026-04-15T10:00:00Z',
    resolved_by: 'ops',
    note: 'legacy note',
    step_id: 'capture',
    category: 'capture_reconciliation',
  });

  // Unscoped v1 (missing step_id or category) must be ignored.
  const unscopedV1 = parseReconciliationResolutions({
    resolved_at: '2026-04-15T10:00:00Z',
    resolved_by: 'ops',
    category: 'capture_reconciliation',
  });
  assert.equal(unscopedV1.legacyScoped, null);
});

test('step output provenance detection and normalizeStepRow preserve persisted invariants', () => {
  assert.equal(isSimulatedStepOutput({ simulated: true }), true);
  assert.equal(isSimulatedStepOutput({ _meta: { runtimeMode: 'SHADOW' } }), true);
  assert.equal(isSimulatedStepOutput({ meta: { runtime_mode: 'dry_run' } }), true);
  assert.equal(isSimulatedStepOutput({ simulated: false }), false);

  assert.equal(isLiveStepOutput({ simulated: false }), true);
  assert.equal(isLiveStepOutput({ _meta: { runtime_mode: 'live' } }), true);
  assert.equal(isLiveStepOutput({ simulated: true }), false);

  assert.deepEqual(
    [...extractSimulatedStepIds({ step_ids: { a: true, b: false, c: true } })].sort(),
    ['a', 'c'],
  );

  const normalized = normalizeStepRow({
    id: 'step_1',
    node_id: 'capture',
    status: 'succeeded',
    duration_ms: '42',
    output_json: { _meta: { runtimeMode: 'live' }, ok: true },
    is_new: true,
    prev_status: 'running',
    output_simulated: false,
    output_live: true,
    has_output_json: true,
  });
  assert.equal(normalized.duration_ms, 42);
  assert.equal(normalized.provenance, 'live');
  assert.equal(normalized.simulated, false);
  assert.equal('is_new' in normalized, false);
  assert.equal('prev_status' in normalized, false);
  assert.equal('output_simulated' in normalized, false);
  assert.equal('output_live' in normalized, false);
  assert.equal('has_output_json' in normalized, false);

  const clearedRow = normalizeStepRow(
    { id: 'step_2', node_id: 'capture', status: 'succeeded', output_json: null, has_output: false },
    undefined,
    { outputCleared: true },
  );
  assert.equal(clearedRow.provenance, 'unattested');
  assert.equal('simulated' in clearedRow, false);

  assert.ok(simulatedStepOutputSql('s.output_json').includes('s.output_json'));
  assert.ok(liveStepOutputSql('s.output_json').includes('s.output_json'));
  assert.ok(paymentReconciliationStepSql('s').includes('reconciliation_required'));
});

test('collectDefinitionGraphFacts traverses trigger, for_each, subflow, and error edges', () => {
  const facts = collectDefinitionGraphFacts({
    trigger: { id: 'trig_1', type: 'webhook' },
    nodes: [
      { id: 'fetch', type: 'connect_tool', tool: 'shopify.get_order', onError: 'continue' },
      {
        id: 'loop_1',
        type: 'for_each',
        body: {
          nodes: [{ id: 'approve_item', type: 'approval' }],
          edges: [{ from: 'approve_item', to: 'notify_err', port: 'error' }],
        },
      },
      {
        id: 'sub_1',
        type: 'subflow',
        subflow: {
          nodes: [{ id: 'sub_step', type: 'http_request' }],
          edges: [{ from: 'sub_step', to: 'fallback', port: 'error' }],
        },
      },
    ],
    edges: [
      { from: 'fetch', to: 'err_handler', port: 'error' },
      { from: 'fetch', to: 'loop_1', port: 'next' },
    ],
  });

  assert.equal(facts.triggerId, 'trig_1');
  assert.equal(facts.nodesById.get('fetch')?.tool, 'shopify.get_order');
  assert.equal(facts.nodesById.get('fetch')?.insideForEach, false);
  assert.equal(facts.nodesById.get('approve_item')?.insideForEach, true);
  assert.equal(facts.nodesById.get('sub_step')?.type, 'http_request');
  assert.deepEqual([...(facts.errorEdgesByFrom.get('fetch') ?? [])], ['err_handler']);
  assert.deepEqual([...(facts.errorEdgesByFrom.get('approve_item') ?? [])], ['notify_err']);
  assert.deepEqual([...(facts.errorEdgesByFrom.get('sub_step') ?? [])], ['fallback']);
});

test('step alias matching, timestamp selection, and attention predicates honor demo exclusion', () => {
  const dt = new Date('2026-04-15T00:00:00.123Z');
  assert.equal(selectRunTimestampIso('2026-04-15T00:00:00.123456Z', dt), '2026-04-15T00:00:00.123456Z');
  assert.equal(selectRunTimestampIso(null, dt), '2026-04-15T00:00:00.123Z');
  assert.equal(selectRunTimestampIso('', '   '), null);

  assert.equal(
    stepMatchesLegacyStepId({ id: 'row_1', node_id: 'capture', ledger_action_id: 'act_1' }, 'act_1'),
    true,
  );
  assert.equal(
    stepMatchesLegacyStepId({ id: 'row_1', node_id: 'capture' }, 'other'),
    false,
  );

  const issue: RunReconciliationIssueItem = {
    issue_key: 'capture_reconciliation:capture:0123456789abcdef',
    category: 'capture_reconciliation',
    step_id: 'capture',
    node_id: 'capture',
    step_record_id: 'row_1',
    ledger_action_id: 'act_1',
    evidence_digest: '0123456789abcdef',
    detail_kind: 'payment_capture',
    settlement_status: 'reconciliation_required',
    receipt_id: null,
    tool_name: null,
    error_summary: null,
    resolved: false,
    resolution: null,
  };
  assert.equal(issueMatchesRequestedStepId(issue, 'row_1'), true);
  assert.equal(issueMatchesRequestedStepId(issue, 'act_1'), true);
  assert.equal(issueMatchesRequestedStepId(issue, 'other'), false);

  const demoSummary = summarizeRunReconciliation({
    step_facts: [
      {
        id: 'step_sim',
        node_id: 'send_email',
        attempt: 1,
        status: 'succeeded',
        out_simulated_marker: true,
        has_output_json: true,
      },
    ],
  }).summary;
  assert.equal(demoSummary.provenance_mode, 'fully_simulated');
  assert.equal(runHasActiveFinancialIssue({ reconciliation_summary: demoSummary }), false);
  assert.equal(runHasReconciliationAttention({ reconciliation_summary: demoSummary }), false);
  assert.equal(
    runHasReconciliationAttention({ reconciliation_summary: demoSummary }, { includeResolved: true }),
    false,
  );

  assert.equal(
    runHasActiveFinancialIssue({
      reconciliation_summary: { ...demoSummary, items: [issue], unresolved_items: [issue] },
    }),
    true,
  );
  assert.equal(
    runHasActiveFinancialIssue({
      reconciliation_summary: { ...demoSummary, items: [{ ...issue, resolved: true }], unresolved_items: [] },
    }),
    false,
  );
});
