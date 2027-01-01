import { describe, expect, it } from 'vitest';
import { buildReconciliationQueue } from '../reconciliation-queue';
import type { StudioFlow, StudioRun, StudioRunStep } from '../types';

describe('buildReconciliationQueue', () => {
  it('returns an empty healthy queue when all runs succeeded cleanly or are dry-run tests', () => {
    const queue = buildReconciliationQueue({
      runs: [
        {
          id: 'run_healthy_1',
          flowSlug: 'order-tagger',
          flowTitle: 'Tag VIP orders',
          status: 'succeeded',
          has_simulated_steps: false,
          startedAt: '2026-12-27T12:00:00Z',
        },
        {
          id: 'run_dry_1',
          flowSlug: 'order-tagger',
          flowTitle: 'Tag VIP orders',
          status: 'failed',
          dryRun: true,
          startedAt: '2026-12-27T12:05:00Z',
        },
      ],
      stepsByRunId: {
        run_healthy_1: [
          {
            nodeId: 'get_order',
            status: 'succeeded',
            output: { order_id: '101', fulfillment_orders_truncated: false },
          },
          {
            nodeId: 'capture_payment',
            status: 'succeeded',
            output: { status: 'success', captured: true, pending: false, amount: '100.00', currency: 'USD' },
          },
        ],
      },
    });

    expect(queue.isHealthy).toBe(true);
    expect(queue.items).toEqual([]);
    expect(queue.activeCategories).toEqual([]);
    expect(queue.totalItems).toBe(0);
    expect(queue.criticalCount).toBe(0);
    expect(queue.attentionCount).toBe(0);
    expect(queue.infoCount).toBe(0);
  });

  it('classifies all 6 merchant reconciliation categories with exact severity, recovery guidance, and focusStepId', () => {
    const runs: StudioRun[] = [
      {
        id: 'run_capture_mismatch',
        flowSlug: 'high-risk-capture',
        flowTitle: 'High-risk payment capture',
        status: 'succeeded',
        startedAt: '2026-12-27T12:10:00Z',
      },
      {
        id: 'run_capture_pending_tag',
        flowSlug: 'high-risk-capture',
        flowTitle: 'High-risk payment capture',
        status: 'succeeded',
        startedAt: '2026-12-27T12:09:00Z',
      },
      {
        id: 'run_truncated_fo',
        flowSlug: 'high-value-hold',
        flowTitle: 'High-value order hold',
        status: 'succeeded',
        startedAt: '2026-12-27T12:08:00Z',
      },
      {
        id: 'run_waiting_approval',
        flowSlug: 'high-value-hold',
        flowTitle: 'High-value order hold',
        status: 'running',
        awaitingApproval: true,
        pendingActionId: 'act_401',
        startedAt: '2026-12-27T12:07:00Z',
      },
      {
        id: 'run_expired_approval',
        flowSlug: 'high-value-hold',
        flowTitle: 'High-value order hold',
        status: 'succeeded',
        startedAt: '2026-12-27T12:06:00Z',
      },
      {
        id: 'run_routed_slack',
        flowSlug: 'high-value-hold',
        flowTitle: 'High-value order hold',
        status: 'succeeded',
        startedAt: '2026-12-27T12:05:00Z',
      },
      {
        id: 'run_simulated_demo',
        flowSlug: 'high-value-hold',
        flowTitle: 'High-value order hold',
        status: 'succeeded',
        has_simulated_steps: true,
        startedAt: '2026-12-27T12:04:00Z',
      },
      {
        id: 'run_failed_uncertain',
        flowSlug: 'refund-flow',
        flowTitle: 'Refund automation',
        status: 'failed',
        errorSummary: 'LEDGER_COMPLETION_UNCONFIRMED',
        startedAt: '2026-12-27T12:03:00Z',
      },
    ];

    const stepsByRunId: Record<string, StudioRunStep[]> = {
      run_capture_mismatch: [
        {
          nodeId: 'get_order',
          status: 'succeeded',
          output: { order_id: '5095', order_number: '#5095' },
        },
        {
          nodeId: 'capture_payment',
          type: 'connect_tool',
          toolName: 'shopify_capture_payment',
          status: 'succeeded',
          output: {
            order_id: '5095',
            transaction_id: 'tx_99',
            status: 'reconciliation_required',
            captured: false,
            pending: false,
            amount: '20.00',
            currency: 'CAD',
          },
        },
        {
          nodeId: 'tag_capture_pending',
          status: 'succeeded',
          input: { order_id: '5095', tag: 'payment-capture-pending-reconciliation' },
        },
      ],
      run_capture_pending_tag: [
        {
          nodeId: 'tag_capture_pending',
          status: 'succeeded',
          input: { order_id: '5097', tag: 'payment-capture-pending-reconciliation' },
          output: { applied: true, tag: 'payment-capture-pending-reconciliation' },
        },
      ],
      run_truncated_fo: [
        {
          nodeId: 'get_order',
          status: 'succeeded',
          output: {
            order_id: '5058',
            order_number: '#5058',
            fulfillment_orders_truncated: true,
          },
        },
        {
          nodeId: 'tag_truncated_high_value_review',
          status: 'succeeded',
          input: { order_id: '5058', tag: 'high-value-routing-manual-review' },
        },
      ],
      run_waiting_approval: [
        {
          nodeId: 'approve_hold',
          type: 'approval',
          status: 'waiting_approval',
          actionId: 'act_401',
        },
      ],
      run_expired_approval: [
        {
          nodeId: 'approve_hold',
          type: 'approval',
          status: 'succeeded',
          actionId: 'act_402',
          output: { decision: 'expired' },
        },
      ],
      run_routed_slack: [
        {
          nodeId: 'notify_slack',
          type: 'connect_tool',
          toolName: 'slack_post_message',
          status: 'failed',
          error: 'CONNECT_TRANSPORT',
        },
        {
          nodeId: 'hold_each_fulfillment_order',
          status: 'succeeded',
          output: { held: 1 },
        },
      ],
      run_simulated_demo: [
        {
          nodeId: 'hold_fulfillment',
          type: 'connect_tool',
          status: 'succeeded',
          simulated: true,
          output: { hold_id: 'sim_1', _meta: { simulated: true } },
        },
      ],
      run_failed_uncertain: [
        {
          nodeId: 'issue_refund',
          type: 'connect_tool',
          status: 'failed',
          error: 'LEDGER_COMPLETION_UNCONFIRMED',
        },
      ],
    };

    const routedDef: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'high-value-hold',
      title: 'High-value order hold',
      trigger: { id: 'start', type: 'webhook' },
      nodes: [
        { id: 'notify_slack', type: 'connect_tool', title: 'Notify Slack', onError: { strategy: 'route' } },
        { id: 'hold_each_fulfillment_order', type: 'for_each' },
      ],
      edges: [
        { from: 'notify_slack', port: 'out', to: 'hold_each_fulfillment_order' },
        { from: 'notify_slack', port: 'error', to: 'hold_each_fulfillment_order' },
      ],
    };

    const queue = buildReconciliationQueue({
      runs,
      stepsByRunId,
      definitionsByRunId: { run_routed_slack: routedDef },
    });

    expect(queue.isHealthy).toBe(false);
    expect(queue.counts).toEqual({
      capture_reconciliation: 2,
      truncated_fulfillment: 1,
      approval_attention: 2,
      routed_notification_failure: 1,
      simulated_demo_run: 1,
      failed_run: 1,
    });
    expect(queue.totalItems).toBe(8);
    expect(queue.affectedRunIds).toHaveLength(8);
    expect(queue.criticalCount).toBe(4);
    expect(queue.attentionCount).toBe(3);
    expect(queue.infoCount).toBe(1);

    // Capture reconciliation focuses on capture_payment first and warns not to auto-retry
    const capMismatch = queue.items.find(item => item.runId === 'run_capture_mismatch');
    expect(capMismatch).toMatchObject({
      category: 'capture_reconciliation',
      severity: 'critical',
      focusStepId: 'capture_payment',
      orderLabel: 'Order #5095',
    });
    expect(capMismatch?.recoveryNextStep).toContain('Shopify Admin');
    expect(capMismatch?.recoveryNextStep).toContain('do not auto-retry');

    // Pending tag without capture step focuses on tag_capture_pending
    const capPending = queue.items.find(item => item.runId === 'run_capture_pending_tag');
    expect(capPending?.focusStepId).toBe('tag_capture_pending');

    // Truncated fulfillment focuses on get_order
    const truncated = queue.items.find(item => item.runId === 'run_truncated_fo');
    expect(truncated).toMatchObject({
      category: 'truncated_fulfillment',
      severity: 'critical',
      focusStepId: 'get_order',
      orderLabel: 'Order #5058',
    });

    // Approval attention (pending + expired)
    const waiting = queue.items.find(item => item.runId === 'run_waiting_approval');
    expect(waiting).toMatchObject({
      category: 'approval_attention',
      severity: 'attention',
      focusStepId: 'approve_hold',
    });
    const expired = queue.items.find(item => item.runId === 'run_expired_approval');
    expect(expired).toMatchObject({
      category: 'approval_attention',
      severity: 'attention',
      focusStepId: 'approve_hold',
    });
    expect(expired?.reason).toContain('expired');

    // Routed notification failure focuses on notify_slack
    const routed = queue.items.find(item => item.runId === 'run_routed_slack');
    expect(routed).toMatchObject({
      category: 'routed_notification_failure',
      severity: 'attention',
      focusStepId: 'notify_slack',
    });
    expect(routed?.reason).toContain('onError');

    // Simulated demo run reminds no live write occurred
    const sim = queue.items.find(item => item.runId === 'run_simulated_demo');
    expect(sim).toMatchObject({
      category: 'simulated_demo_run',
      severity: 'info',
      focusStepId: 'hold_fulfillment',
    });
    expect(sim?.reason).toContain('no live external write');

    // Failed run includes stop reason + pinned-version replay safety guidance
    const failed = queue.items.find(item => item.runId === 'run_failed_uncertain');
    expect(failed).toMatchObject({
      category: 'failed_run',
      severity: 'critical',
      focusStepId: 'issue_refund',
    });
    expect(failed?.recoveryNextStep).toContain('pinned version');
    expect(failed?.recoveryNextStep).toContain('non-idempotent');

    // Critical items sort ahead of attention and info items
    const severities = queue.items.map(item => item.severity);
    expect(severities).toEqual([
      'critical',
      'critical',
      'critical',
      'critical',
      'attention',
      'attention',
      'attention',
      'info',
    ]);
  });

  it('does not misclassify retried attempts or terminal failures as routed notification failures', () => {
    const queue = buildReconciliationQueue({
      runs: [
        { id: 'run_retried_ok', flowSlug: 'orders', status: 'succeeded' },
        { id: 'run_stopped_fail', flowSlug: 'orders', status: 'failed', errorSummary: 'CONNECT_TIMEOUT' },
      ],
      stepsByRunId: {
        run_retried_ok: [
          { nodeId: 'fetch_order', attempt: 1, status: 'failed', error: 'CONNECT_TIMEOUT' },
          { nodeId: 'fetch_order', attempt: 2, status: 'succeeded', output: { ok: true } },
          { nodeId: 'tag_order', status: 'succeeded' },
        ],
        run_stopped_fail: [
          { nodeId: 'fetch_order', status: 'succeeded' },
          { nodeId: 'notify_slack', status: 'failed', error: 'CONNECT_TIMEOUT' },
        ],
      },
    });

    expect(queue.counts.routed_notification_failure).toBe(0);
    expect(queue.counts.failed_run).toBe(1);
    expect(queue.items.map(item => [item.runId, item.category, item.focusStepId])).toEqual([
      ['run_stopped_fail', 'failed_run', 'notify_slack'],
    ]);
  });

  it('handles a single run with multiple merchant attention signals without duplicate runIds', () => {
    const multiRun: StudioRun = {
      id: 'run_multi',
      flowSlug: 'high-value-hold',
      flowTitle: 'High-value order hold',
      status: 'running',
      awaitingApproval: true,
      pendingActionId: 'act_909',
      steps: [
        {
          nodeId: 'tag_unrouted_high_value_review',
          status: 'succeeded',
          input: { tag: 'high-value-routing-manual-review' },
        },
        {
          nodeId: 'notify_slack',
          status: 'failed',
          error: 'CONNECT_TRANSPORT',
        },
        {
          nodeId: 'approve_hold',
          type: 'approval',
          status: 'waiting_approval',
          actionId: 'act_909',
        },
      ],
    };

    const queue = buildReconciliationQueue({ runs: [multiRun] });
    expect(queue.affectedRunIds).toEqual(['run_multi']);
    expect(queue.counts.truncated_fulfillment).toBe(1);
    expect(queue.counts.routed_notification_failure).toBe(1);
    expect(queue.counts.approval_attention).toBe(1);
    expect(queue.totalItems).toBe(3);
  });
});
