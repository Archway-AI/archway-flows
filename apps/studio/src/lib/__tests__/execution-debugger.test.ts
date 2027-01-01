import { describe, expect, it } from 'vitest';
import {
  buildExecutionDebuggerTrace,
  formatDebuggerDuration,
} from '../execution-debugger';
import type { StudioFlow, StudioFlowVersion, StudioRun, StudioRunStep } from '../types';

function makeFlow(overrides: Partial<StudioFlow> = {}): StudioFlow {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'high-value-order-hold',
    title: 'High-value order hold',
    trigger: { id: 'on_order_created', type: 'webhook', title: 'Order created' },
    nodes: [
      { id: 'get_order', type: 'connect_tool', title: 'Fetch Shopify order', tool: 'shopify_get_order' },
      { id: 'is_high_value', type: 'branch', title: 'Order is $500 or more' },
      {
        id: 'notify_slack',
        type: 'connect_tool',
        title: 'Notify ops Slack',
        tool: 'slack_post_message',
        onError: { strategy: 'route' },
      },
      {
        id: 'hold_each',
        type: 'for_each',
        title: 'Hold each fulfillment order',
        body: {
          entry: 'approve_hold',
          nodes: [
            {
              id: 'approve_hold',
              type: 'approval',
              title: 'Approve fulfillment hold',
              ledgerAction: 'shopify.fulfillment_order.hold',
              risk: 'high',
              expiresInSec: 3600,
            },
            {
              id: 'hold_fulfillment',
              type: 'connect_tool',
              title: 'Hold fulfillment order',
              tool: 'shopify_hold_fulfillment_order',
            },
            {
              id: 'tag_declined',
              type: 'connect_tool',
              title: 'Tag hold declined',
              tool: 'shopify_add_order_tag',
            },
          ],
          edges: [
            { from: 'approve_hold', port: 'approved', to: 'hold_fulfillment' },
            { from: 'approve_hold', port: 'rejected', to: 'tag_declined' },
            { from: 'approve_hold', port: 'expired', to: 'tag_declined' },
          ],
        },
      },
      { id: 'skip_standard', type: 'noop', title: 'Skip standard order' },
    ],
    edges: [
      { from: 'on_order_created', port: 'out', to: 'get_order' },
      { from: 'get_order', port: 'out', to: 'is_high_value' },
      { from: 'is_high_value', port: 'true', to: 'notify_slack' },
      { from: 'is_high_value', port: 'false', to: 'skip_standard' },
      { from: 'notify_slack', port: 'out', to: 'hold_each' },
      { from: 'notify_slack', port: 'error', to: 'hold_each' },
    ],
    ...overrides,
  };
}

function makeVersion(version = 2, flow: StudioFlow = makeFlow()): StudioFlowVersion {
  return {
    id: `fv_v${version}`,
    version,
    createdAt: '2026-12-20T10:00:00Z',
    contentSha256: 'abc123',
    definition: flow,
    published: version === 3,
  };
}

describe('buildExecutionDebuggerTrace', () => {
  it('builds an ordered timeline with roles, statuses, retry attempts, and branch/error-routing badges', () => {
    const run: StudioRun = {
      id: 'run_trace_1',
      flowSlug: 'high-value-order-hold',
      flowVersionId: 'fv_v2',
      status: 'succeeded',
      startedAt: '2026-12-27T12:00:00Z',
      durationMs: 420,
    };

    const steps: StudioRunStep[] = [
      {
        nodeId: 'on_order_created',
        status: 'succeeded',
        durationMs: 0,
        output: { order_id: '5001', total_cents: 78500 },
      },
      {
        nodeId: 'get_order',
        attempt: 1,
        status: 'failed',
        error: 'CONNECT_TIMEOUT',
        durationMs: 120,
        input: { order_id: '5001' },
      },
      {
        nodeId: 'get_order',
        attempt: 2,
        status: 'succeeded',
        durationMs: 95,
        input: { order_id: '5001' },
        output: { order_id: '5001', order_number: '#4821', total_cents: 78500, currency: 'USD' },
      },
      {
        nodeId: 'is_high_value',
        status: 'succeeded',
        durationMs: 2,
        input: { total_cents: 78500 },
        output: { result: true },
      },
      {
        nodeId: 'notify_slack',
        status: 'failed',
        error: 'CONNECT_TRANSPORT',
        durationMs: 85,
        input: { channel: '#ops-orders' },
      },
      {
        nodeId: 'hold_each',
        status: 'succeeded',
        durationMs: 118,
      },
      {
        nodeId: 'approve_hold',
        status: 'succeeded',
        actionId: 'act_hold_1',
        durationMs: 15,
        input: { order_id: '5001', total_cents: 78500, currency: 'USD' },
        output: {
          decision: 'approved',
          approvedBy: 'ops@merchant.example',
          warrant: {
            actionId: 'act_hold_1',
            warrantId: 'war_hold_1',
            signer: 'ledger-ed25519-01',
            expiresAt: '2026-12-27T13:00:00Z',
            amountCents: 78500,
            currency: 'USD',
          },
        },
      },
      {
        nodeId: 'hold_fulfillment',
        status: 'succeeded',
        durationMs: 70,
        input: { fulfillment_order_id: 'fo_1' },
        output: { order_number: '#4821', hold_id: 'gid://shopify/FulfillmentHold/991' },
      },
    ];

    const trace = buildExecutionDebuggerTrace({
      run,
      steps,
      pinnedVersion: makeVersion(2),
      currentPublishedVersion: 3,
    });

    expect(trace.pinnedVersion.differsFromPublished).toBe(true);
    expect(trace.pinnedVersion.badgeLabel).toBe('Pinned v2 (v3 live)');
    expect(trace.pinnedVersion.replaySafetyNote).toContain('pinned version 2');

    // Executed steps stay in exact chronological order, followed by unreached definition steps
    expect(trace.timeline.slice(0, 8).map(step => [step.stepId, step.attempt, step.statusLabel])).toEqual([
      ['on_order_created', 1, 'Succeeded'],
      ['get_order', 1, 'Retried'],
      ['get_order', 2, 'Succeeded'],
      ['is_high_value', 1, 'Succeeded'],
      ['notify_slack', 1, 'Failed'],
      ['hold_each', 1, 'Succeeded'],
      ['approve_hold', 1, 'Succeeded'],
      ['hold_fulfillment', 1, 'Succeeded'],
    ]);

    // Trigger duration 0 ms stays distinct from missing
    expect(trace.timeline[0]?.durationMs).toBe(0);
    expect(trace.timeline[0]?.durationLabel).toBe('0 ms');
    expect(trace.timeline[0]?.role).toBe('trigger');

    // Retried attempt 1 is NOT misclassified as error_routed; attempt 2 tracks retryCount = 1
    expect(trace.timeline[1]?.routingOutcome).toBeNull();
    expect(trace.timeline[2]?.retryCount).toBe(1);
    expect(trace.timeline[2]?.succeededAfterRetry).toBe(true);

    // Branch taken outcome on `is_high_value`
    const branchStep = trace.timeline[3]!;
    expect(branchStep.role).toBe('check');
    expect(branchStep.routingOutcome).toMatchObject({
      kind: 'branch_taken',
      label: 'Branch taken',
      port: 'true',
      portLabel: 'Yes',
      targetNodeId: 'notify_slack',
      untakenPorts: ['false'],
    });

    // Error routed outcome on `notify_slack` and recovery marker on `hold_each`
    const slackStep = trace.timeline[4]!;
    expect(slackStep.routingOutcome).toMatchObject({
      kind: 'error_routed',
      label: 'Error routed',
      port: 'error',
      targetNodeId: 'hold_each',
    });
    expect(trace.timeline[5]?.enteredViaErrorRoute).toEqual({
      fromNodeId: 'notify_slack',
      fromTitle: 'Notify ops Slack',
    });

    // Unreached branches (`skip_standard` and `tag_declined`) are classified as Skipped + Not taken
    const skipStep = trace.timeline.find(step => step.stepId === 'skip_standard');
    expect(skipStep).toMatchObject({
      executed: false,
      status: 'skipped',
      statusLabel: 'Skipped',
      durationLabel: '—',
      routingOutcome: {
        kind: 'not_taken',
        label: 'Not taken',
        port: 'false',
        fromNodeId: 'is_high_value',
      },
    });
    const declinedStep = trace.timeline.find(step => step.stepId === 'tag_declined');
    expect(declinedStep?.routingOutcome).toMatchObject({
      kind: 'not_taken',
      label: 'Not taken',
      fromNodeId: 'approve_hold',
    });

    // Live operation receipt extracted on hold_fulfillment
    const holdStep = trace.timeline.find(step => step.stepId === 'hold_fulfillment');
    expect(holdStep?.operationReceipt).toEqual({
      mode: 'live',
      version: 'v2',
      identifiers: [
        { key: 'order_number', label: 'Order', value: '#4821' },
        { key: 'hold_id', label: 'Hold ID', value: 'gid://shopify/FulfillmentHold/991' },
      ],
    });

    // Summary counts
    expect(trace.summary).toMatchObject({
      executedSteps: 8,
      retriedCount: 1,
      failedCount: 1,
      errorRoutedCount: 1,
      branchTakenCount: 2,
      notTakenCount: 2,
      approvalCount: 1,
      totalDurationMs: 420,
    });
  });

  it('classifies provenance accurately across Live, Simulated (Demo), Pinned, and Dry-run', () => {
    const recordedRun: StudioRun = {
      id: 'run_prov',
      flowSlug: 'prov-flow',
      status: 'succeeded',
      has_simulated_steps: true,
    };
    const recordedTrace = buildExecutionDebuggerTrace({
      run: recordedRun,
      steps: [
        { nodeId: 'live_step', status: 'succeeded', simulated: false, output: { ok: true } },
        { nodeId: 'demo_step', status: 'succeeded', output: { _meta: { simulated: true }, ok: true } },
        { nodeId: 'pinned_step', status: 'succeeded', usedPinData: true, output: { fixture: 1 } },
        { nodeId: 'retried_single_row', status: 'succeeded', attempt: 3, output: { ok: true } },
        { nodeId: 'waiting_step', status: 'waiting_approval', actionId: 'act_wait' },
      ],
    });

    expect(recordedTrace.provenanceMode).toBe('mixed');
    expect(recordedTrace.isSimulatedRun).toBe(false);
    expect(recordedTrace.timeline.map(s => [s.stepId, s.provenance, s.provenanceLabel, s.statusLabel])).toEqual([
      ['live_step', 'live', 'Live', 'Succeeded'],
      ['demo_step', 'simulated_demo', 'Simulated (Demo)', 'Succeeded'],
      ['pinned_step', 'pinned', 'Pinned', 'Succeeded'],
      ['retried_single_row', 'live', 'Live', 'Retried'],
      ['waiting_step', 'live', 'Live', 'Waiting approval'],
    ]);

    const fullySimTrace = buildExecutionDebuggerTrace({
      run: {
        id: 'run_fully_sim',
        flowSlug: 'prov-flow',
        status: 'succeeded',
        has_simulated_steps: true,
      },
      steps: [
        { nodeId: 'demo_step_1', type: 'connect_tool', status: 'succeeded', output: { _meta: { simulated: true }, ok: true } },
        { nodeId: 'demo_step_2', type: 'connect_tool', status: 'succeeded', simulated: true, output: { ok: true } },
      ],
    });
    expect(fullySimTrace.provenanceMode).toBe('fully_simulated');
    expect(fullySimTrace.isSimulatedRun).toBe(true);
    expect(fullySimTrace.provenance.confirmsZeroLiveWrites).toBe(true);

    const dryRun: StudioRun = {
      id: 'run_dry',
      flowSlug: 'prov-flow',
      status: 'succeeded',
      dryRun: true,
    };
    const dryTrace = buildExecutionDebuggerTrace({
      run: dryRun,
      steps: [
        { nodeId: 'pinned_dry', status: 'succeeded', usedPinData: true, output: { a: 1 } },
        { nodeId: 'sim_dry', status: 'succeeded', output: { dryRun: true, simulated: true } },
      ],
    });
    expect(dryTrace.timeline.map(s => [s.stepId, s.provenance, s.provenanceLabel])).toEqual([
      ['pinned_dry', 'pinned', 'Pinned'],
      ['sim_dry', 'dry_run', 'Dry-run'],
    ]);
  });

  it('preserves exact missing-vs-zero semantics in step inputs, outputs, durations, and approval amounts', () => {
    const run: StudioRun = {
      id: 'run_zero',
      flowSlug: 'zero-semantics',
      status: 'succeeded',
    };

    const trace = buildExecutionDebuggerTrace({
      run,
      steps: [
        {
          nodeId: 'zero_primitives',
          status: 'succeeded',
          durationMs: 0,
          input: 0,
          output: { count: 0, discount_cents: 0, captured: false },
        },
        {
          nodeId: 'missing_both',
          status: 'succeeded',
        },
        {
          nodeId: 'missing_input_zero_output',
          status: 'succeeded',
          output: 0,
        },
        {
          nodeId: 'truncated_output',
          status: 'succeeded',
          input: { total: 0 },
          outputTruncated: true,
        },
        {
          nodeId: 'cleared_output',
          status: 'succeeded',
          input: { total: 0 },
          outputCleared: true,
        },
        {
          nodeId: 'zero_dollar_approval',
          type: 'approval',
          status: 'waiting_approval',
          actionId: 'act_zero',
          input: { amount_cents: 0, currency: 'USD' },
          output: { decision: 'pending', expiresInSec: 0 },
        },
      ],
    });

    const [zeroPrim, missingBoth, missingInZeroOut, truncatedOut, clearedOut, zeroApproval] = trace.timeline;

    expect(zeroPrim?.durationMs).toBe(0);
    expect(zeroPrim?.durationLabel).toBe('0 ms');
    expect(zeroPrim?.io.inputState).toBe('present');
    expect(zeroPrim?.io.input).toBe(0);
    expect(zeroPrim?.io.outputState).toBe('present');
    expect(zeroPrim?.io.output).toEqual({ count: 0, discount_cents: 0, captured: false });
    expect(zeroPrim?.io.diffAvailable).toBe(true);
    expect(zeroPrim?.io.totalChanges).toBeGreaterThan(0);

    expect(missingBoth?.durationMs).toBeUndefined();
    expect(missingBoth?.durationLabel).toBe('—');
    expect(missingBoth?.io.inputState).toBe('missing');
    expect(missingBoth?.io.outputState).toBe('missing');
    expect(missingBoth?.io.input).toBeUndefined();
    expect(missingBoth?.io.output).toBeUndefined();
    expect(missingBoth?.io.diffAvailable).toBe(false);

    expect(missingInZeroOut?.io.inputState).toBe('missing');
    expect(missingInZeroOut?.io.outputState).toBe('present');
    expect(missingInZeroOut?.io.output).toBe(0);
    expect(missingInZeroOut?.io.diffAvailable).toBe(true);
    expect(missingInZeroOut?.io.diffStats?.changed).toBe(1);

    expect(truncatedOut?.io.outputState).toBe('truncated');
    expect(truncatedOut?.io.diffAvailable).toBe(false);

    expect(clearedOut?.io.outputState).toBe('cleared');
    expect(clearedOut?.io.diffAvailable).toBe(false);

    // Zero dollar amount and zero expiry stay exact and visible
    expect(zeroApproval?.approvalReceipt).toMatchObject({
      actionId: 'act_zero',
      decision: 'pending',
      decisionLabel: 'Pending approval',
      amountCents: 0,
      currency: 'USD',
      amountDisplay: '$0.00',
      expiresInSec: 0,
    });

    expect(formatDebuggerDuration(undefined)).toBe('—');
    expect(formatDebuggerDuration(0)).toBe('0 ms');
    expect(formatDebuggerDuration(45)).toBe('45 ms');
    expect(formatDebuggerDuration(2500)).toBe('2.5 s');
  });

  it('extracts approval warrant provenance for approved, declined, and expired decisions', () => {
    const run: StudioRun = {
      id: 'run_approvals',
      flowSlug: 'capture-flow',
      status: 'succeeded',
    };

    const trace = buildExecutionDebuggerTrace({
      run,
      steps: [
        {
          nodeId: 'approve_capture',
          type: 'approval',
          status: 'succeeded',
          actionId: 'act_cap_1',
          receiptId: 'rcpt_cap_1',
          output: {
            decision: 'approved',
            decidedBy: 'finance@merchant.example',
            warrant: {
              actionId: 'act_cap_1',
              warrantId: 'war_cap_1',
              keyId: 'k_prod_2026',
              expiresAt: '2026-12-27T14:00:00Z',
              amountCents: 125050,
              currency: 'USD',
            },
          },
        },
        {
          nodeId: 'expired_gate',
          type: 'approval',
          status: 'succeeded',
          actionId: 'act_exp_1',
          output: { decision: 'expired' },
        },
        {
          nodeId: 'declined_gate',
          type: 'approval',
          status: 'succeeded',
          actionId: 'act_dec_1',
          output: { decision: 'rejected', approver: 'risk-lead@merchant.example' },
        },
      ],
    });

    expect(trace.timeline[0]?.approvalReceipt).toEqual({
      actionId: 'act_cap_1',
      warrantId: 'war_cap_1',
      decision: 'approved',
      decisionLabel: 'Approved',
      approver: 'finance@merchant.example',
      signer: 'k_prod_2026',
      expiresAt: '2026-12-27T14:00:00Z',
      amountCents: 125050,
      currency: 'USD',
      amountDisplay: '$1,250.50',
      receiptId: 'rcpt_cap_1',
    });
    expect(trace.timeline[1]?.approvalReceipt).toMatchObject({
      actionId: 'act_exp_1',
      decision: 'expired',
      decisionLabel: 'Expired',
    });
    expect(trace.timeline[2]?.approvalReceipt).toMatchObject({
      actionId: 'act_dec_1',
      decision: 'declined',
      decisionLabel: 'Declined',
      approver: 'risk-lead@merchant.example',
    });
  });

  it('distinguishes matching live version, mismatched version ID, and unavailable version metadata', () => {
    const matching = buildExecutionDebuggerTrace({
      run: { id: 'r1', flowSlug: 'f', status: 'succeeded', flowVersionId: 'fv_v3' },
      steps: [],
      pinnedVersion: makeVersion(3),
      currentPublishedVersion: 3,
    });
    expect(matching.pinnedVersion.differsFromPublished).toBe(false);
    expect(matching.pinnedVersion.badgeLabel).toBe('Pinned v3 (live)');

    const idMismatch = buildExecutionDebuggerTrace({
      run: { id: 'r2', flowSlug: 'f', status: 'succeeded', flowVersionId: 'fv_old' },
      steps: [],
      currentPublishedVersionId: 'fv_live',
    });
    expect(idMismatch.pinnedVersion.differsFromPublished).toBe(true);
    expect(idMismatch.pinnedVersion.badgeLabel).toContain('fv_old');

    const unavailable = buildExecutionDebuggerTrace({
      run: { id: 'r3', flowSlug: 'f', status: 'succeeded' },
      steps: [],
    });
    expect(unavailable.pinnedVersion.differsFromPublished).toBe(false);
    expect(unavailable.pinnedVersion.badgeLabel).toBe('Version unavailable');
    expect(unavailable.summary.totalDurationMs).toBeUndefined();
    expect(unavailable.summary.totalDurationLabel).toBe('—');
  });

  it('classifies validated onError routing vs explicit routing_unknown when another step ran without a validated onError edge (P2-07)', () => {
    // 1. Concurrent/parallel flow with NO onError edge between failed step and later executed step -> routing_unknown (never error_routed)
    const parallelFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'parallel-orders',
      title: 'Parallel orders',
      trigger: { id: 'start', type: 'webhook', title: 'Start' },
      nodes: [
        { id: 'branch_a', type: 'connect_tool', title: 'Notify Slack', tool: 'slack_post_message' },
        { id: 'branch_b', type: 'connect_tool', title: 'Tag Shopify order', tool: 'shopify_add_order_tag' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'branch_a' },
        { from: 'start', port: 'out', to: 'branch_b' },
      ],
    };

    const parallelTrace = buildExecutionDebuggerTrace({
      run: { id: 'run_par_1', flowSlug: 'parallel-orders', status: 'succeeded' },
      pinnedDefinition: parallelFlow,
      steps: [
        { nodeId: 'branch_a', status: 'failed', error: 'CONNECT_TRANSPORT', durationMs: 30 },
        { nodeId: 'branch_b', status: 'succeeded', output: { tagged: true }, durationMs: 40 },
      ],
    });

    const failedBranchA = parallelTrace.timeline.find(step => step.stepId === 'branch_a');
    expect(failedBranchA?.routingOutcome).toMatchObject({
      kind: 'routing_unknown',
      label: 'Routing unknown',
    });
    expect(parallelTrace.summary.errorRoutedCount).toBe(0);
    expect(parallelTrace.summary.routingUnknownCount).toBe(1);
    expect(parallelTrace.timeline.find(step => step.stepId === 'branch_b')?.enteredViaErrorRoute).toBeUndefined();

    // 2. Missing definition graph with a later step after failure -> also routing_unknown
    const noGraphTrace = buildExecutionDebuggerTrace({
      run: { id: 'run_no_graph', flowSlug: 'orders', status: 'succeeded' },
      steps: [
        { nodeId: 'step_a', status: 'failed', error: 'CONNECT_TIMEOUT' },
        { nodeId: 'step_b', status: 'succeeded', output: { ok: true } },
      ],
    });
    expect(noGraphTrace.timeline[0]?.routingOutcome).toMatchObject({
      kind: 'routing_unknown',
      label: 'Routing unknown',
    });
    expect(noGraphTrace.summary.errorRoutedCount).toBe(0);
    expect(noGraphTrace.summary.routingUnknownCount).toBe(1);

    // 3. Explicit errorRoutedToStepId metadata validates error_routed even without definition
    const explicitRouteTrace = buildExecutionDebuggerTrace({
      run: { id: 'run_explicit_route', flowSlug: 'orders', status: 'succeeded' },
      steps: [
        {
          nodeId: 'step_a',
          status: 'failed',
          error: 'CONNECT_TIMEOUT',
          output: { errorRoutedToStepId: 'step_fallback' },
        },
        { nodeId: 'step_fallback', status: 'succeeded', output: { ok: true } },
      ],
    });
    expect(explicitRouteTrace.timeline[0]?.routingOutcome).toMatchObject({
      kind: 'error_routed',
      label: 'Error routed',
      targetNodeId: 'step_fallback',
    });
    expect(explicitRouteTrace.summary.errorRoutedCount).toBe(1);
    expect(explicitRouteTrace.summary.routingUnknownCount).toBe(0);
  });
});
