import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LIVE_STEPS_NAMESPACE as indexLiveStepsNamespace,
  classifyPersistedStepProvenance as indexClassifyPersistedStepProvenance,
  computeRunHasSimulatedSteps as indexComputeRunHasSimulatedSteps,
  runHasActiveFinancialIssue as indexRunHasActiveFinancialIssue,
  runHasReconciliationAttention as indexRunHasReconciliationAttention,
  stepHasSimulatedEvidence as indexStepHasSimulatedEvidence,
  summarizeRunReconciliation as indexSummarizeRunReconciliation,
} from '../dist/index.js';
import {
  ALLOWED_RECONCILIATION_CATEGORIES,
  LIVE_STEPS_NAMESPACE,
  RECONCILIATION_RESOLUTIONS_NAMESPACE,
  SIMULATED_STEPS_NAMESPACE,
  STEP_CHILD_PROVENANCE_NAMESPACE,
  classifyPersistedStepProvenance,
  collectDefinitionGraphFacts,
  computeRunHasSimulatedSteps,
  resolveDefinitionStepScope,
  decodeReconciliationCursor,
  encodeReconciliationCursor,
  extractLiveStepIds,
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
  stepHasSimulatedEvidence,
  stepMatchesLegacyStepId,
  summarizeRunReconciliation,
  type RunReconciliationIssueItem,
} from '../dist/reconciliation.js';

test('index.ts re-exports reconciliation runtime functions identically', () => {
  assert.equal(indexClassifyPersistedStepProvenance, classifyPersistedStepProvenance);
  assert.equal(indexComputeRunHasSimulatedSteps, computeRunHasSimulatedSteps);
  assert.equal(indexSummarizeRunReconciliation, summarizeRunReconciliation);
  assert.equal(indexRunHasActiveFinancialIssue, runHasActiveFinancialIssue);
  assert.equal(indexRunHasReconciliationAttention, runHasReconciliationAttention);
  assert.equal(indexStepHasSimulatedEvidence, stepHasSimulatedEvidence);
  assert.equal(indexLiveStepsNamespace, LIVE_STEPS_NAMESPACE);
  assert.equal(SIMULATED_STEPS_NAMESPACE, '_simulated_steps');
  assert.equal(LIVE_STEPS_NAMESPACE, '_live_steps');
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

test('collectDefinitionGraphFacts isolates top-level parent scope while recursively analyzing composites', () => {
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
        id: 'edge_loop',
        type: 'for_each',
      },
      { id: 'edge_child', type: 'approval' },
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
      { from: 'edge_loop', to: 'edge_child', port: 'item' },
    ],
  });

  assert.equal(facts.triggerId, 'trig_1');
  assert.equal(facts.nodesById.get('fetch')?.tool, 'shopify.get_order');
  assert.equal(facts.nodesById.get('fetch')?.insideForEach, false);
  assert.equal(facts.nodesById.get('edge_child')?.insideForEach, true);
  // Inline nested body/subflow child nodes and edges stay out of top-level parent scope maps.
  assert.equal(facts.nodesById.has('approve_item'), false);
  assert.equal(facts.nodesById.has('sub_step'), false);
  assert.deepEqual([...(facts.errorEdgesByFrom.get('fetch') ?? [])], ['err_handler']);
  assert.equal(facts.errorEdgesByFrom.has('approve_item'), false);
  assert.equal(facts.errorEdgesByFrom.has('sub_step'), false);
  // Top-level composites still know they are external-capable via descendant recursion.
  assert.equal(facts.externalCapableCompositeNodeIds.has('loop_1'), true);
  assert.equal(facts.externalCapableCompositeNodeIds.has('edge_loop'), true);
  assert.equal(facts.externalCapableCompositeNodeIds.has('sub_1'), true);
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
    simulated_step_ids: { step_sim: true },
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

test('P1-13: collectDefinitionGraphFacts identifies external-capable for_each and subflow composites recursively', () => {
  const facts = collectDefinitionGraphFacts({
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'loop_obj_ext',
        type: 'for_each',
        body: { nodes: [{ id: 'inner_http', type: 'http_request' }] },
      },
      {
        id: 'loop_arr_ext',
        type: 'for_each',
        body: [{ id: 'inner_tool', type: 'connect_tool', tool: 'shopify_tag' }],
      },
      {
        id: 'loop_edge_ext',
        type: 'for_each',
      },
      { id: 'edge_inner_shape', type: 'transform' },
      { id: 'edge_inner_write', type: 'http_request' },
      {
        id: 'loop_nested_ext',
        type: 'for_each',
        body: {
          nodes: [
            {
              id: 'inner_loop',
              type: 'for_each',
              body: [{ id: 'deep_write', type: 'connect_tool', tool: 'stripe_capture' }],
            },
          ],
        },
      },
      {
        id: 'loop_internal_only',
        type: 'for_each',
        body: { nodes: [{ id: 'pure_shape', type: 'transform' }, { id: 'pure_noop', type: 'noop' }] },
      },
      {
        id: 'sub_embedded_ext',
        type: 'subflow',
        definition: { nodes: [{ id: 'sub_write', type: 'http_request' }] },
      },
      {
        id: 'sub_external_ref',
        type: 'subflow',
        flowSlug: 'downstream-writer',
        flowVersionId: 'ver_1',
      },
      {
        id: 'sub_embedded_internal',
        type: 'subflow',
        definition: { nodes: [{ id: 'sub_shape', type: 'transform' }] },
      },
    ],
    edges: [
      { from: 'loop_edge_ext', port: 'item', to: 'edge_inner_shape' },
      { from: 'edge_inner_shape', port: 'out', to: 'edge_inner_write' },
    ],
  });

  assert.equal(STEP_CHILD_PROVENANCE_NAMESPACE, '_step_child_provenance');
  for (const id of [
    'loop_obj_ext',
    'loop_arr_ext',
    'loop_edge_ext',
    'loop_nested_ext',
    'sub_embedded_ext',
    'sub_external_ref',
  ]) {
    assert.equal(facts.externalCapableCompositeNodeIds.has(id), true, `expected ${id} to be external-capable composite`);
    assert.deepEqual(resolveDefinitionStepScope(id, facts), {
      isInternalOnly: false,
      isExternalCapableComposite: true,
    });
  }
  // Nested child composites do not pollute top-level externalCapableCompositeNodeIds.
  assert.equal(facts.externalCapableCompositeNodeIds.has('inner_loop'), false);
  for (const id of ['loop_internal_only', 'sub_embedded_internal']) {
    assert.equal(facts.externalCapableCompositeNodeIds.has(id), false, `expected ${id} to be internal-only`);
    assert.deepEqual(resolveDefinitionStepScope(id, facts), {
      isInternalOnly: true,
      isExternalCapableComposite: false,
    });
  }
});

test('P1-13: simulated top-level query plus unattested external-capable for_each or subflow NEVER reports fully_simulated', () => {
  const loopFlowDef = {
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'lookup', type: 'query', tool: 'shopify_get_order' },
      {
        id: 'each_order',
        type: 'for_each',
        body: {
          nodes: [{ id: 'post_erp', type: 'http_request', method: 'POST', url: 'https://erp.example.test/orders' }],
        },
      },
    ],
  };

  // 1. Historical / legacy batch without child provenance -> unknown, unattested_external_step_count = 1
  const historical = summarizeRunReconciliation({
    flow_definition_json: loopFlowDef,
    simulated_step_ids: { step_lookup: true },
    step_facts: [
      { id: 'step_lookup', node_id: 'lookup', attempt: 1, status: 'succeeded', has_output_json: true, out_simulated_marker: true },
      { id: 'step_loop', node_id: 'each_order', attempt: 1, status: 'succeeded', has_output_json: true },
    ],
  }).summary;
  assert.equal(historical.provenance_mode, 'unknown');
  assert.equal(historical.simulated_step_count, 1);
  assert.equal(historical.live_step_count, 0);
  assert.equal(historical.unattested_external_step_count, 1);
  assert.equal(
    historical.unresolved_items.some(i => i.category === 'unknown_provenance_run' && i.node_id === 'each_order'),
    true,
  );

  // Step-detail normalizeStepRow must classify the loop step as unattested (NEVER internal!)
  const graphFacts = collectDefinitionGraphFacts(loopFlowDef);
  const scope = resolveDefinitionStepScope('each_order', graphFacts);
  const normalizedLoop = normalizeStepRow(
    { id: 'step_loop', node_id: 'each_order', status: 'succeeded', output_json: [{ ok: true }] },
    false,
    scope,
  );
  assert.equal(normalizedLoop.provenance, 'unattested');
  assert.equal('simulated' in normalizedLoop, false);

  // 2. Attested all-simulated loop -> fully_simulated
  const allSimulated = summarizeRunReconciliation({
    flow_definition_json: loopFlowDef,
    simulated_step_ids: { step_lookup: true },
    step_child_provenance: {
      step_loop: { simulated_count: 2, live_count: 0, unattested_count: 0 },
    },
    step_facts: [
      { id: 'step_lookup', node_id: 'lookup', attempt: 1, status: 'succeeded', has_output_json: true, out_simulated_marker: true },
      { id: 'step_loop', node_id: 'each_order', attempt: 1, status: 'succeeded', has_output_json: true },
    ],
  }).summary;
  assert.equal(allSimulated.provenance_mode, 'fully_simulated');
  assert.equal(allSimulated.simulated_step_count, 2);
  assert.equal(allSimulated.live_step_count, 0);
  assert.equal(allSimulated.unattested_external_step_count, 0);

  // 3. Attested live loop with simulated top-level query -> mixed
  const liveLoop = summarizeRunReconciliation({
    flow_definition_json: loopFlowDef,
    simulated_step_ids: { step_lookup: true },
    step_child_provenance: {
      step_loop: { simulated_count: 0, live_count: 2, unattested_count: 0 },
    },
    step_facts: [
      { id: 'step_lookup', node_id: 'lookup', attempt: 1, status: 'succeeded', has_output_json: true, out_simulated_marker: true },
      { id: 'step_loop', node_id: 'each_order', attempt: 1, status: 'succeeded', has_output_json: true },
    ],
  }).summary;
  assert.equal(liveLoop.provenance_mode, 'mixed');
  assert.equal(liveLoop.simulated_step_count, 1);
  assert.equal(liveLoop.live_step_count, 1);
  assert.equal(liveLoop.unattested_external_step_count, 0);

  // 4. Attested mixed loop (both simulated and live children inside same loop) -> mixed even without top-level query
  const mixedLoop = summarizeRunReconciliation({
    flow_definition_json: loopFlowDef,
    step_child_provenance: {
      step_loop: { simulated_count: 1, live_count: 1, unattested_count: 0 },
    },
    step_facts: [
      {
        id: 'step_loop',
        node_id: 'each_order',
        attempt: 1,
        status: 'succeeded',
        has_output_json: true,
      },
    ],
  }).summary;
  assert.equal(mixedLoop.provenance_mode, 'mixed');
  assert.equal(mixedLoop.simulated_step_count, 1);
  assert.equal(mixedLoop.live_step_count, 1);
  assert.equal(mixedLoop.unattested_external_step_count, 0);

  // 5. Partial unattested children inside loop -> unknown (never fully_simulated)
  const partialUnattested = summarizeRunReconciliation({
    flow_definition_json: loopFlowDef,
    simulated_step_ids: { step_lookup: true },
    step_child_provenance: {
      step_loop: { simulated_count: 1, live_count: 0, unattested_count: 1 },
    },
    step_facts: [
      { id: 'step_lookup', node_id: 'lookup', attempt: 1, status: 'succeeded', has_output_json: true, out_simulated_marker: true },
      { id: 'step_loop', node_id: 'each_order', attempt: 1, status: 'succeeded', has_output_json: true },
    ],
  }).summary;
  assert.equal(partialUnattested.provenance_mode, 'unknown');
  assert.equal(partialUnattested.unattested_external_step_count, 1);

  // 6. External-referenced subflow without child provenance cannot claim fully_simulated even with a stray simulated output marker
  const subflowDef = {
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'lookup', type: 'query', tool: 'shopify_get_order' },
      { id: 'child_write', type: 'subflow', flowSlug: 'write-order', flowVersionId: 'ver_1' },
    ],
  };
  const subflowSummary = summarizeRunReconciliation({
    flow_definition_json: subflowDef,
    simulated_step_ids: { step_lookup: true },
    step_facts: [
      { id: 'step_lookup', node_id: 'lookup', attempt: 1, status: 'succeeded', has_output_json: true, out_simulated_marker: true },
      { id: 'step_sub', node_id: 'child_write', attempt: 1, status: 'succeeded', has_output_json: true, out_simulated_marker: true },
    ],
  }).summary;
  assert.equal(subflowSummary.provenance_mode, 'unknown');
  assert.equal(subflowSummary.unattested_external_step_count, 1);

  // 7. Attested zero-external composite (e.g. draft-skipped external step inside loop) classifies as internal.
  const draftSkippedLoop = summarizeRunReconciliation({
    flow_definition_json: loopFlowDef,
    simulated_step_ids: { step_lookup: true },
    step_child_provenance: {
      step_loop: { simulated_count: 0, live_count: 0, unattested_count: 0 },
    },
    step_facts: [
      { id: 'step_lookup', node_id: 'lookup', attempt: 1, status: 'succeeded', has_output_json: true, out_simulated_marker: true },
      { id: 'step_loop', node_id: 'each_order', attempt: 1, status: 'succeeded', has_output_json: true },
    ],
  }).summary;
  assert.equal(draftSkippedLoop.provenance_mode, 'fully_simulated');
  assert.equal(draftSkippedLoop.live_step_count, 0);
  assert.equal(draftSkippedLoop.unattested_external_step_count, 0);
});

test('V20-P1-01: nested child node IDs never shadow parent live writes regardless of node order', () => {
  const embeddedSubflow = {
    id: 'helper_sub',
    type: 'subflow',
    definition: {
      nodes: [
        { id: 'notify', type: 'noop' },
        {
          id: 'pure_parent_noop',
          type: 'for_each',
          body: [{ id: 'deep_http', type: 'http_request' }],
        },
      ],
      edges: [{ from: 'notify', to: 'err_sink', port: 'error' }],
    },
  };
  const parentQuery = { id: 'lookup', type: 'query', tool: 'shopify_get_order' };
  const parentLivePost = {
    id: 'notify',
    type: 'http_request',
    method: 'POST',
    url: 'https://hooks.example.test/notify',
  };
  const parentNoop = { id: 'pure_parent_noop', type: 'noop' };

  for (const [label, nodes] of [
    ['embedded subflow declared FIRST', [embeddedSubflow, parentQuery, parentLivePost, parentNoop]],
    ['parent live POST declared FIRST', [parentQuery, parentLivePost, parentNoop, embeddedSubflow]],
  ] as const) {
    const def = { trigger: { id: 'start', type: 'manual' }, nodes };
    const facts = collectDefinitionGraphFacts(def);
    assert.equal(facts.nodesById.get('notify')?.type, 'http_request', label);
    assert.equal(facts.errorEdgesByFrom.has('notify'), false, label);
    assert.deepEqual(resolveDefinitionStepScope('notify', facts), {
      isInternalOnly: false,
      isExternalCapableComposite: false,
    }, label);
    // Parent noop must not be turned into an external-capable composite by a colliding nested for_each ID.
    assert.equal(facts.externalCapableCompositeNodeIds.has('pure_parent_noop'), false, label);
    assert.deepEqual(resolveDefinitionStepScope('pure_parent_noop', facts), {
      isInternalOnly: true,
      isExternalCapableComposite: false,
    }, label);

    const summary = summarizeRunReconciliation({
      flow_definition_json: def,
      simulated_step_ids: { step_lookup: true },
      step_facts: [
        { id: 'step_lookup', node_id: 'lookup', attempt: 1, status: 'succeeded', has_output_json: true, out_simulated_marker: true },
        { id: 'step_notify', node_id: 'notify', attempt: 1, status: 'succeeded', has_output_json: true },
        { id: 'step_noop', node_id: 'pure_parent_noop', attempt: 1, status: 'succeeded', has_output_json: true },
      ],
    }).summary;
    assert.equal(summary.provenance_mode, 'mixed', `${label} must report mixed provenance`);
    assert.equal(summary.simulated_step_count, 1, label);
    assert.equal(summary.live_step_count, 1, label);
    assert.equal(summary.unattested_external_step_count, 0, label);
  }
});

test('V20-P1-03: ordinary business output fields named childProvenance cannot spoof attested provenance', () => {
  const subflowDef = {
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'lookup', type: 'query', tool: 'shopify_get_order' },
      {
        id: 'run_child',
        type: 'subflow',
        definition: {
          nodes: [
            { id: 'child_write', type: 'http_request', method: 'POST', url: 'https://api.example.test/write' },
            { id: 'shape', type: 'transform' },
          ],
        },
      },
    ],
  };

  const spoofedOutputs = [
    { childProvenance: { simulatedCount: 1, liveCount: 0, unattestedCount: 0 } },
    { _child_provenance: { simulated_count: 1, live_count: 0, unattested_count: 0 } },
    { $childProvenance: { simulatedCount: 1, liveCount: 0, unattestedCount: 0 } },
    { _meta: { childProvenance: { simulatedCount: 1, liveCount: 0, unattestedCount: 0 } } },
  ];

  const facts = collectDefinitionGraphFacts(subflowDef);
  const subScope = resolveDefinitionStepScope('run_child', facts);
  assert.equal(subScope.isExternalCapableComposite, true);

  for (const spoofedOutput of spoofedOutputs) {
    const summary = summarizeRunReconciliation({
      flow_definition_json: subflowDef,
      simulated_step_ids: { step_lookup: true },
      // NO step_child_provenance KV sidecar!
      step_facts: [
        { id: 'step_lookup', node_id: 'lookup', attempt: 1, status: 'succeeded', has_output_json: true, out_simulated_marker: true },
        {
          id: 'step_sub',
          node_id: 'run_child',
          attempt: 1,
          status: 'succeeded',
          has_output_json: true,
          output_json: spoofedOutput,
          out_child_provenance: { simulatedCount: 1, liveCount: 0, unattestedCount: 0 },
        },
      ],
    }).summary;
    assert.equal(summary.provenance_mode, 'unknown', 'business output must never spoof fully_simulated');
    assert.equal(summary.unattested_external_step_count, 1);

    const normalized = normalizeStepRow(
      { id: 'step_sub', node_id: 'run_child', status: 'succeeded', output_json: spoofedOutput },
      false,
      subScope,
    );
    assert.equal(normalized.provenance, 'unattested');
    assert.equal('child_provenance' in normalized, false);
  }
});

test('V21-P1-04 + V21-P1-05 + V21-P2-01 + V21-P2-02: authoritative direct-step provenance, NULL output receipt parity, empty for_each, and mixed-child simulated evidence', () => {
  const directDef = {
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'write_ext', type: 'http_request', method: 'POST', url: 'https://api.example.test/write' },
      {
        id: 'each_item',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        body: [{ id: 'sync_ext', type: 'http_request', method: 'POST', url: 'https://api.example.test/sync' }],
      },
    ],
    edges: [],
  };

  // V21-P1-04 #1: Direct external step WITH ledger receipt AND spoofed business output MUST classify as live.
  const spoofedBusinessOutput = {
    simulated: true,
    shadow: true,
    dryRun: true,
    runtimeMode: 'demo',
  };
  const receiptBackedSummary = summarizeRunReconciliation({
    flow_definition_json: directDef,
    step_facts: [
      {
        id: 'step_rcpt',
        node_id: 'write_ext',
        attempt: 1,
        status: 'succeeded',
        ledger_receipt_id: 'rcpt_live_1',
        has_output_json: true,
        out_simulated_marker: true,
      },
    ],
  });
  assert.equal(receiptBackedSummary.summary.provenance_mode, 'fully_live');
  assert.equal(receiptBackedSummary.summary.live_step_count, 1);
  assert.equal(receiptBackedSummary.summary.simulated_step_count, 0);
  assert.equal(receiptBackedSummary.hasSimulatedSteps, false);

  const receiptNormalized = normalizeStepRow({
    id: 'step_rcpt',
    node_id: 'write_ext',
    status: 'succeeded',
    ledger_receipt_id: 'rcpt_live_1',
    output_json: spoofedBusinessOutput,
    output_simulated: true,
    has_output_json: true,
  });
  assert.equal(receiptNormalized.provenance, 'live');
  assert.equal(receiptNormalized.simulated, false);
  assert.equal(stepHasSimulatedEvidence(receiptNormalized), false);

  // V21-P1-04 #2a: Worker-attested `_live_steps` overrides spoofed business output -> live/fully_live.
  assert.deepEqual([...extractLiveStepIds({ step_ids: { step_live: true, ignored: false } })], ['step_live']);
  const attestedLiveSummary = summarizeRunReconciliation({
    flow_definition_json: directDef,
    live_step_ids: { step_live: true },
    step_facts: [
      {
        id: 'step_live',
        node_id: 'write_ext',
        attempt: 1,
        status: 'succeeded',
        has_output_json: true,
        out_simulated_marker: true,
      },
    ],
  });
  assert.equal(attestedLiveSummary.summary.provenance_mode, 'fully_live');
  assert.equal(attestedLiveSummary.summary.live_step_count, 1);
  assert.equal(attestedLiveSummary.summary.simulated_step_count, 0);
  assert.equal(attestedLiveSummary.hasSimulatedSteps, false);

  // V21-P1-04 #2b: Legacy step WITHOUT `_simulated_steps` / `_live_steps` / receipt and spoofed business output
  // MUST NOT classify as fully_simulated (fails closed to unattested/unknown).
  const unattestedSpoofSummary = summarizeRunReconciliation({
    flow_definition_json: directDef,
    step_facts: [
      {
        id: 'step_spoof',
        node_id: 'write_ext',
        attempt: 1,
        status: 'succeeded',
        has_output_json: true,
        out_simulated_marker: true,
      },
    ],
  });
  assert.equal(unattestedSpoofSummary.summary.provenance_mode, 'unknown');
  assert.equal(unattestedSpoofSummary.summary.simulated_step_count, 0);
  assert.equal(unattestedSpoofSummary.summary.unattested_external_step_count, 1);
  assert.equal(unattestedSpoofSummary.hasSimulatedSteps, false);

  const unattestedNormalized = normalizeStepRow({
    id: 'step_spoof',
    node_id: 'write_ext',
    status: 'succeeded',
    output_json: spoofedBusinessOutput,
    output_simulated: true,
    has_output_json: true,
  });
  assert.equal(unattestedNormalized.provenance, 'unattested');
  assert.equal('simulated' in unattestedNormalized, false);

  // V21-P1-04 #3: Worker-attested `_simulated_steps` without receipt -> simulated/fully_simulated.
  const simSummary = summarizeRunReconciliation({
    flow_definition_json: directDef,
    simulated_step_ids: { step_sim: true },
    step_facts: [
      {
        id: 'step_sim',
        node_id: 'write_ext',
        attempt: 1,
        status: 'succeeded',
        has_output_json: true,
      },
    ],
  });
  assert.equal(simSummary.summary.provenance_mode, 'fully_simulated');
  assert.equal(simSummary.summary.simulated_step_count, 1);
  assert.equal(simSummary.hasSimulatedSteps, true);

  // V21-P1-05: Receipt-backed step with NULL output_json (`has_output: false`) classifies as live identically.
  const nullOutputReceiptRow = normalizeStepRow({
    id: 'step_null_rcpt',
    node_id: 'write_ext',
    status: 'succeeded',
    ledger_receipt_id: 'rcpt_null_out',
    output_json: null,
    has_output: false,
    has_output_json: false,
  });
  assert.equal(nullOutputReceiptRow.provenance, 'live');
  assert.equal(nullOutputReceiptRow.simulated, false);
  assert.equal('has_output' in nullOutputReceiptRow, false);

  // Even when outputCleared is explicitly set, an affirmative ledger receipt still proves live execution.
  assert.equal(
    classifyPersistedStepProvenance({
      status: 'succeeded',
      isInternalOnly: false,
      isSimulated: false,
      hasLiveMarker: false,
      hasNonNullOutputJson: false,
      hasOutputBlobRef: false,
      hasLedgerReceiptId: true,
      hasLedgerActionId: false,
      outputCleared: true,
    }),
    'live',
  );

  // V21-P2-01: Empty external-capable for_each with attested {0, 0, 0} sidecar -> provenance_mode 'none', zero attention!
  const emptyLoopSummary = summarizeRunReconciliation({
    flow_definition_json: directDef,
    step_child_provenance: {
      step_empty_loop: { simulated_count: 0, live_count: 0, unattested_count: 0 },
    },
    step_facts: [
      {
        id: 'step_empty_loop',
        node_id: 'each_item',
        attempt: 1,
        status: 'succeeded',
        has_output_json: true,
      },
    ],
  });
  assert.equal(emptyLoopSummary.summary.provenance_mode, 'none');
  assert.equal(emptyLoopSummary.summary.unattested_external_step_count, 0);
  assert.equal(emptyLoopSummary.summary.unresolved_count, 0);
  assert.equal(runHasReconciliationAttention({ reconciliation_summary: emptyLoopSummary.summary }), false);
  assert.equal(emptyLoopSummary.hasSimulatedSteps, false);

  // V21-P2-02: stepHasSimulatedEvidence detects mixed-child simulation even when coarse step.simulated === false.
  assert.equal(
    stepHasSimulatedEvidence({
      id: 'step_mixed_loop',
      node_id: 'each_item',
      provenance: 'live',
      simulated: false,
      child_provenance: { simulated_count: 1, live_count: 1, unattested_count: 0 },
    }),
    true,
  );
  assert.equal(
    stepHasSimulatedEvidence({
      id: 'step_empty_loop',
      node_id: 'each_item',
      provenance: 'internal',
      child_provenance: { simulated_count: 0, live_count: 0, unattested_count: 0 },
    }),
    false,
  );
});

test('V22-P1-02 / V22-P1-03 / V22-P2-01 / V22-P2-02: governed demo receipts, shadow HTTP, SQL parity, and unified run reducer', () => {
  const directDef = {
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'hold_fulfillment', type: 'connect_tool', tool: 'shopify.hold_fulfillment' },
      { id: 'shadow_post', type: 'http_request', method: 'POST', url: 'https://api.example.test/orders' },
      { id: 'each_item', type: 'for_each', body: [{ id: 'sync_ext', type: 'http_request', method: 'POST', url: 'https://erp.example.test/sync' }] },
    ],
    edges: [],
  };

  // V22-P1-02: Governed demo write with BOTH worker `_simulated_steps` AND `local_rcpt_*` / `actionId`
  // MUST classify as simulated / fully_simulated (authoritative worker simulation beats local receipt).
  const governedDemoRow = normalizeStepRow(
    {
      id: 'step_demo_hold',
      node_id: 'hold_fulfillment',
      status: 'succeeded',
      ledger_action_id: 'act_demo_1',
      ledger_receipt_id: 'local_rcpt_demo_1',
      output_json: { hold_id: 'demo_hold_1', status: 'held' },
      has_output_json: true,
    },
    true,
  );
  assert.equal(governedDemoRow.provenance, 'simulated');
  assert.equal(governedDemoRow.simulated, true);

  const governedDemoSummary = summarizeRunReconciliation({
    flow_definition_json: directDef,
    simulated_step_ids: { step_demo_hold: true },
    step_facts: [
      {
        id: 'step_demo_hold',
        node_id: 'hold_fulfillment',
        attempt: 1,
        status: 'succeeded',
        ledger_action_id: 'act_demo_1',
        ledger_receipt_id: 'local_rcpt_demo_1',
        has_output_json: true,
      },
    ],
  });
  assert.equal(governedDemoSummary.summary.provenance_mode, 'fully_simulated');
  assert.equal(governedDemoSummary.summary.simulated_step_count, 1);
  assert.equal(governedDemoSummary.summary.live_step_count, 0);
  assert.equal(governedDemoSummary.hasSimulatedSteps, true);

  // V21-P1-04 control: UNATTESTED receipt-backed step + spoofed business output STILL classifies as live!
  const unattestedReceiptRow = normalizeStepRow(
    {
      id: 'step_live_spoof',
      node_id: 'hold_fulfillment',
      status: 'succeeded',
      ledger_action_id: 'act_live_1',
      ledger_receipt_id: 'rcpt_live_1',
      output_json: { simulated: true, runtimeMode: 'demo' },
      output_simulated: true,
      has_output_json: true,
    },
    false,
  );
  assert.equal(unattestedReceiptRow.provenance, 'live');
  assert.equal(unattestedReceiptRow.simulated, false);

  // V22-P1-03: Shadow HTTP POST with worker-attested `_simulated_steps` classifies as simulated / fully_simulated.
  const shadowHttpSummary = summarizeRunReconciliation({
    flow_definition_json: directDef,
    simulated_step_ids: { step_shadow_post: true },
    step_facts: [
      {
        id: 'step_shadow_post',
        node_id: 'shadow_post',
        attempt: 1,
        status: 'succeeded',
        out_simulated_marker: true,
        has_output_json: true,
      },
    ],
  });
  assert.equal(shadowHttpSummary.summary.provenance_mode, 'fully_simulated');
  assert.equal(shadowHttpSummary.summary.simulated_step_count, 1);
  assert.equal(shadowHttpSummary.hasSimulatedSteps, true);

  // V22-P2-01: SQL builders trim whitespace with btrim() and check every mode field independently (no COALESCE short-circuit).
  const simSql = simulatedStepOutputSql('s.output_json');
  const liveSql = liveStepOutputSql('s.output_json');
  assert.ok(simSql.includes('btrim('), 'simulatedStepOutputSql must trim whitespace with btrim()');
  assert.ok(liveSql.includes('btrim('), 'liveStepOutputSql must trim whitespace with btrim()');
  assert.equal(simSql.includes('COALESCE('), false, 'simulatedStepOutputSql must evaluate each mode field independently');
  assert.equal(liveSql.includes('COALESCE('), false, 'liveStepOutputSql must evaluate each mode field independently');
  assert.equal(isSimulatedStepOutput({ runtimeMode: ' demo ' }), true);
  assert.equal(isSimulatedStepOutput({ runtime_mode: 'live', runtimeMode: ' demo ' }), true);
  assert.equal(isLiveStepOutput({ runtime_mode: 'live', runtimeMode: ' demo ' }), true);

  // V22-P2-02: Single run-level evidence reducer handles unmatched simulated _step_child_provenance consistently.
  assert.equal(
    computeRunHasSimulatedSteps({
      steps: [{ id: 'step_other', node_id: 'shadow_post', provenance: 'live', simulated: false }],
      childProvenanceByStepId: new Map([
        ['step_orphan_child', { simulatedCount: 1, liveCount: 0, unattestedCount: 0 }],
      ]),
    }),
    true,
  );
  assert.equal(
    computeRunHasSimulatedSteps({
      steps: [{ id: 'step_other', node_id: 'shadow_post', provenance: 'live', simulated: false }],
      childProvenanceByStepId: new Map([
        ['step_orphan_live', { simulatedCount: 0, liveCount: 2, unattestedCount: 0 }],
      ]),
    }),
    false,
  );

  const orphanChildSummary = summarizeRunReconciliation({
    flow_definition_json: directDef,
    step_child_provenance: {
      step_orphan_child: { simulated_count: 1, live_count: 0, unattested_count: 0 },
    },
    step_facts: [
      {
        id: 'step_live_1',
        node_id: 'shadow_post',
        attempt: 1,
        status: 'succeeded',
        has_output_json: true,
      },
    ],
  });
  assert.equal(orphanChildSummary.hasSimulatedSteps, true);
  assert.equal(orphanChildSummary.summary.provenance_mode, 'mixed');
});
