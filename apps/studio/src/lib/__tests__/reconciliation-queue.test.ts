import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { DELETE as proxyDelete, GET as proxyGet, POST as proxyPost } from '../../app/api/flows/[...path]/route';
import { apiStep, createApiDataSource, FlowsApiClient, FlowsApiError } from '../api-client';
import { buildReconciliationQueue } from '../reconciliation-queue';
import { classifyRunProvenance, extractOperationReceipt, isStepSimulated, readRunReconciliationSummary } from '../run-provenance';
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
        {
          id: 'notify_slack',
          type: 'connect_tool',
          title: 'Notify Slack',
          tool: 'slack_post_message',
          onError: { strategy: 'route' },
        },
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
    expect(queue.evidenceState).toBe('complete');
    expect(queue.counts).toEqual({
      capture_reconciliation: 2,
      truncated_fulfillment: 1,
      mixed_provenance_run: 0,
      approval_attention: 2,
      routed_notification_failure: 1,
      unknown_provenance_run: 0,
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

    // Routed failure focuses on notify_slack and names the specific failed tool in recovery guidance
    const routed = queue.items.find(item => item.runId === 'run_routed_slack');
    expect(routed).toMatchObject({
      category: 'routed_notification_failure',
      severity: 'attention',
      focusStepId: 'notify_slack',
    });
    expect(routed?.reason).toContain('onError');
    expect(routed?.recoveryNextStep).toContain('slack_post_message');

    // Fully simulated demo run reminds zero live external writes occurred
    const sim = queue.items.find(item => item.runId === 'run_simulated_demo');
    expect(sim).toMatchObject({
      category: 'simulated_demo_run',
      severity: 'info',
      focusStepId: 'hold_fulfillment',
    });
    expect(sim?.reason).toContain('zero live external writes');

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
          toolName: 'slack_post_message',
          status: 'failed',
          error: 'CONNECT_TRANSPORT',
          output: { errorRoutedToStepId: 'approve_hold' },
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

  it('surfaces unresolved payment capture, truncated fulfillment, and routed errors immediately from persisted reconciliationSummary without loaded steps', () => {
    const queue = buildReconciliationQueue({
      runs: [
        {
          id: 'run_summary_payment',
          flowSlug: 'high-risk-capture',
          flowTitle: 'High-risk capture',
          status: 'succeeded',
          has_simulated_steps: false,
          provenanceMode: 'fully_live',
          reconciliationSummary: {
            paymentReconciliationCount: 1,
            firstPaymentStepId: 'capture_payment',
            firstPaymentSettlementStatus: 'reconciliation_required',
            firstPaymentReceiptId: 'gid://shopify/OrderTransaction/999',
            truncatedFulfillmentCount: 0,
            firstTruncatedStepId: null,
            routedErrorCount: 0,
            firstRoutedErrorStepId: null,
            firstRoutedErrorToolName: null,
            recordedStepCount: 2,
            simulatedStepCount: 0,
            liveStepCount: 2,
            unattestedExternalStepCount: 0,
            provenanceMode: 'fully_live',
          },
        },
        {
          id: 'run_summary_routed',
          flowSlug: 'erp-sync',
          flowTitle: 'ERP invoice sync',
          status: 'succeeded',
          has_simulated_steps: false,
          provenanceMode: 'fully_live',
          reconciliationSummary: {
            paymentReconciliationCount: 0,
            firstPaymentStepId: null,
            firstPaymentSettlementStatus: null,
            firstPaymentReceiptId: null,
            truncatedFulfillmentCount: 1,
            firstTruncatedStepId: 'list_fulfillment_orders',
            routedErrorCount: 1,
            firstRoutedErrorStepId: 'sync_erp_invoice',
            firstRoutedErrorToolName: 'netsuite_create_invoice',
            recordedStepCount: 3,
            simulatedStepCount: 0,
            liveStepCount: 2,
            unattestedExternalStepCount: 0,
            provenanceMode: 'fully_live',
          },
        },
      ],
    });

    expect(queue.isHealthy).toBe(false);
    expect(queue.evidenceState).toBe('complete');
    expect(queue.counts.capture_reconciliation).toBe(1);
    expect(queue.counts.truncated_fulfillment).toBe(1);
    expect(queue.counts.routed_notification_failure).toBe(1);

    const paymentItem = queue.items.find(item => item.runId === 'run_summary_payment');
    expect(paymentItem?.focusStepId).toBe('capture_payment');
    expect(paymentItem?.reason).toContain('gid://shopify/OrderTransaction/999');

    const routedItem = queue.items.find(
      item => item.runId === 'run_summary_routed' && item.category === 'routed_notification_failure',
    );
    expect(routedItem?.focusStepId).toBe('sync_erp_invoice');
    expect(routedItem?.recoveryNextStep).toContain('netsuite_create_invoice');
    expect(routedItem?.recoveryNextStep).not.toContain('missed notification');
  });

  it('classifies mixed live+demo runs under mixed_provenance_run and unknown provenance under unknown_provenance_run without emitting blanket zero-write claims', () => {
    const queue = buildReconciliationQueue({
      runs: [
        {
          id: 'run_mixed_1',
          flowSlug: 'hold-order',
          flowTitle: 'High-value order hold',
          status: 'succeeded',
          has_simulated_steps: true,
          provenanceMode: 'mixed',
          reconciliationSummary: {
            paymentReconciliationCount: 0,
            firstPaymentStepId: null,
            firstPaymentSettlementStatus: null,
            firstPaymentReceiptId: null,
            truncatedFulfillmentCount: 0,
            firstTruncatedStepId: null,
            routedErrorCount: 0,
            firstRoutedErrorStepId: null,
            firstRoutedErrorToolName: null,
            recordedStepCount: 2,
            simulatedStepCount: 1,
            liveStepCount: 1,
            unattestedExternalStepCount: 0,
            provenanceMode: 'mixed',
          },
        },
        {
          id: 'run_unknown_1',
          flowSlug: 'hold-order',
          flowTitle: 'High-value order hold',
          status: 'succeeded',
          has_simulated_steps: true,
          provenanceMode: 'unknown',
          reconciliationSummary: {
            paymentReconciliationCount: 0,
            firstPaymentStepId: null,
            firstPaymentSettlementStatus: null,
            firstPaymentReceiptId: null,
            truncatedFulfillmentCount: 0,
            firstTruncatedStepId: null,
            routedErrorCount: 0,
            firstRoutedErrorStepId: null,
            firstRoutedErrorToolName: null,
            recordedStepCount: 2,
            simulatedStepCount: 1,
            liveStepCount: 0,
            unattestedExternalStepCount: 1,
            provenanceMode: 'unknown',
          },
        },
      ],
    });

    expect(queue.counts.mixed_provenance_run).toBe(1);
    expect(queue.counts.unknown_provenance_run).toBe(1);
    expect(queue.counts.simulated_demo_run).toBe(0);

    const mixedItem = queue.items.find(item => item.runId === 'run_mixed_1');
    expect(mixedItem?.category).toBe('mixed_provenance_run');
    expect(mixedItem?.severity).toBe('attention');
    expect(mixedItem?.reason).toMatch(/both live.*and simulated/i);
    expect(mixedItem?.recoveryNextStep).toMatch(/operation receipt.*duplicate live writes/i);
    expect(mixedItem?.reason.toLowerCase()).not.toContain('zero live');
    expect(mixedItem?.reason.toLowerCase()).not.toContain('no live external write');

    const unknownItem = queue.items.find(item => item.runId === 'run_unknown_1');
    expect(unknownItem?.category).toBe('unknown_provenance_run');
    expect(unknownItem?.reason).toMatch(/incomplete.*cannot be confirmed/i);
  });

  it('reports incomplete evidence state rather than healthy when summary is absent and steps are unloaded, and refuses to fabricate routed failure without a validated onError edge', () => {
    const incompleteQueue = buildReconciliationQueue({
      runs: [
        {
          id: 'run_no_summary',
          flowSlug: 'orders',
          status: 'succeeded',
        },
      ],
    });
    expect(incompleteQueue.evidenceState).toBe('incomplete');
    expect(incompleteQueue.incompleteRunIds).toEqual(['run_no_summary']);
    expect(incompleteQueue.isHealthy).toBe(false);

    const loadingQueue = buildReconciliationQueue({
      runs: [],
      loading: true,
    });
    expect(loadingQueue.evidenceState).toBe('loading');
    expect(loadingQueue.isHealthy).toBe(false);

    const parallelNoRouteQueue = buildReconciliationQueue({
      runs: [
        {
          id: 'run_parallel_branch',
          flowSlug: 'parallel-orders',
          status: 'succeeded',
        },
      ],
      stepsByRunId: {
        run_parallel_branch: [
          { nodeId: 'branch_a', type: 'connect_tool', toolName: 'slack_post_message', status: 'failed', error: 'CONNECT_TRANSPORT' },
          { nodeId: 'branch_b', type: 'connect_tool', toolName: 'shopify_add_order_tag', status: 'succeeded', output: { ok: true } },
        ],
      },
      definitionsByRunId: {
        run_parallel_branch: {
          schema: 'archway.flows.definition.v1',
          slug: 'parallel-orders',
          title: 'Parallel orders',
          trigger: { id: 'start', type: 'webhook' },
          nodes: [
            { id: 'branch_a', type: 'connect_tool', tool: 'slack_post_message' },
            { id: 'branch_b', type: 'connect_tool', tool: 'shopify_add_order_tag' },
          ],
          edges: [
            { from: 'start', port: 'out', to: 'branch_a' },
            { from: 'start', port: 'out', to: 'branch_b' },
          ],
        },
      },
    });
    expect(parallelNoRouteQueue.counts.routed_notification_failure).toBe(0);
  });

  it('maintains identical provenance classification BEFORE and AFTER loading /steps across all five modes and never upgrades unknown to mixed without affirmative live evidence', async () => {
    const apiRuns = [
      {
        id: 'run_parity_sim',
        flow_slug: 'hold-order',
        status: 'succeeded',
        has_simulated_steps: true,
        provenance_mode: 'fully_simulated',
        reconciliation_summary: {
          payment_reconciliation_count: 0,
          first_payment_step_id: null,
          first_payment_settlement_status: null,
          first_payment_receipt_id: null,
          truncated_fulfillment_count: 0,
          first_truncated_step_id: null,
          manual_review_routing_count: 0,
          first_manual_review_routing_step_id: null,
          expired_approval_count: 0,
          first_expired_approval_step_id: null,
          declined_approval_count: 0,
          first_declined_approval_step_id: null,
          routed_error_count: 0,
          first_routed_error_step_id: null,
          first_routed_error_tool_name: null,
          recorded_step_count: 2,
          simulated_step_count: 1,
          live_step_count: 0,
          unattested_external_step_count: 0,
          provenance_mode: 'fully_simulated',
        },
      },
      {
        id: 'run_parity_live',
        flow_slug: 'hold-order',
        status: 'succeeded',
        has_simulated_steps: false,
        provenance_mode: 'fully_live',
        reconciliation_summary: {
          payment_reconciliation_count: 0,
          first_payment_step_id: null,
          first_payment_settlement_status: null,
          first_payment_receipt_id: null,
          truncated_fulfillment_count: 0,
          first_truncated_step_id: null,
          manual_review_routing_count: 0,
          first_manual_review_routing_step_id: null,
          expired_approval_count: 0,
          first_expired_approval_step_id: null,
          declined_approval_count: 0,
          first_declined_approval_step_id: null,
          routed_error_count: 0,
          first_routed_error_step_id: null,
          first_routed_error_tool_name: null,
          recorded_step_count: 2,
          simulated_step_count: 0,
          live_step_count: 1,
          unattested_external_step_count: 0,
          provenance_mode: 'fully_live',
        },
      },
      {
        id: 'run_parity_mixed',
        flow_slug: 'hold-order',
        status: 'succeeded',
        has_simulated_steps: true,
        provenance_mode: 'mixed',
        reconciliation_summary: {
          payment_reconciliation_count: 0,
          first_payment_step_id: null,
          first_payment_settlement_status: null,
          first_payment_receipt_id: null,
          truncated_fulfillment_count: 0,
          first_truncated_step_id: null,
          manual_review_routing_count: 0,
          first_manual_review_routing_step_id: null,
          expired_approval_count: 0,
          first_expired_approval_step_id: null,
          declined_approval_count: 0,
          first_declined_approval_step_id: null,
          routed_error_count: 0,
          first_routed_error_step_id: null,
          first_routed_error_tool_name: null,
          recorded_step_count: 2,
          simulated_step_count: 1,
          live_step_count: 1,
          unattested_external_step_count: 0,
          provenance_mode: 'mixed',
        },
      },
      {
        id: 'run_parity_none',
        flow_slug: 'hold-order',
        status: 'succeeded',
        has_simulated_steps: false,
        provenance_mode: 'none',
        reconciliation_summary: {
          payment_reconciliation_count: 0,
          first_payment_step_id: null,
          first_payment_settlement_status: null,
          first_payment_receipt_id: null,
          truncated_fulfillment_count: 0,
          first_truncated_step_id: null,
          manual_review_routing_count: 0,
          first_manual_review_routing_step_id: null,
          expired_approval_count: 0,
          first_expired_approval_step_id: null,
          declined_approval_count: 0,
          first_declined_approval_step_id: null,
          routed_error_count: 0,
          first_routed_error_step_id: null,
          first_routed_error_tool_name: null,
          recorded_step_count: 2,
          simulated_step_count: 0,
          live_step_count: 0,
          unattested_external_step_count: 0,
          provenance_mode: 'none',
        },
      },
      {
        id: 'run_parity_unknown',
        flow_slug: 'hold-order',
        status: 'succeeded',
        has_simulated_steps: true,
        provenance_mode: 'unknown',
        reconciliation_summary: {
          payment_reconciliation_count: 0,
          first_payment_step_id: null,
          first_payment_settlement_status: null,
          first_payment_receipt_id: null,
          truncated_fulfillment_count: 0,
          first_truncated_step_id: null,
          manual_review_routing_count: 0,
          first_manual_review_routing_step_id: null,
          expired_approval_count: 0,
          first_expired_approval_step_id: null,
          declined_approval_count: 0,
          first_declined_approval_step_id: null,
          routed_error_count: 0,
          first_routed_error_step_id: null,
          first_routed_error_tool_name: null,
          recorded_step_count: 4,
          simulated_step_count: 1,
          live_step_count: 0,
          unattested_external_step_count: 1,
          provenance_mode: 'unknown',
        },
      },
    ];

    const apiStepsByRunId: Record<string, unknown[]> = {
      run_parity_sim: [
        { node_id: 'check_total', type: 'branch', status: 'succeeded', output_json: { result: true } },
        { node_id: 'hold_order', type: 'connect_tool', status: 'succeeded', simulated: true, output_json: { ok: true } },
      ],
      run_parity_live: [
        { node_id: 'check_total', type: 'branch', status: 'succeeded', output_json: { result: true } },
        { node_id: 'hold_order', type: 'connect_tool', status: 'succeeded', simulated: false, output_json: { hold_id: 'live_1' } },
      ],
      run_parity_mixed: [
        { node_id: 'hold_order', type: 'connect_tool', status: 'succeeded', simulated: true, output_json: { ok: true } },
        { node_id: 'tag_order', type: 'connect_tool', status: 'succeeded', simulated: false, output_json: { tagged: true } },
      ],
      run_parity_none: [
        { node_id: 'check_total', type: 'branch', status: 'succeeded', output_json: { result: false } },
        { node_id: 'done', type: 'noop', status: 'succeeded', output_json: {} },
      ],
      // Even if a legacy/stale payload sent simulated: false on null-output/skipped/waiting/failed steps,
      // Studio MUST keep the run `unknown` and NEVER upgrade it to `mixed`.
      run_parity_unknown: [
        { node_id: 'hold_order', type: 'connect_tool', status: 'succeeded', simulated: true, output_json: { ok: true } },
        { node_id: 'tag_order', type: 'connect_tool', status: 'succeeded', simulated: false, output_json: null, output_blob_ref: 'blob://sha256/ext' },
        { node_id: 'notify_slack', type: 'connect_tool', status: 'skipped', simulated: false, output_json: null },
        { node_id: 'approve_hold', type: 'approval', status: 'waiting_approval', simulated: false, output_json: null },
      ],
    };

    const ds = createApiDataSource(
      new FlowsApiClient({
        baseUrl: '/api/flows',
        fetch: async input => {
          const url = String(input);
          if (url.endsWith('/v1/runs')) {
            return new Response(JSON.stringify({ runs: apiRuns }), { status: 200 });
          }
          const match = /\/v1\/runs\/([^/]+)\/steps$/.exec(url);
          if (match) {
            return new Response(JSON.stringify({ steps: apiStepsByRunId[match[1]!] ?? [] }), { status: 200 });
          }
          throw new Error(`Unexpected URL ${url}`);
        },
      }),
    );

    const runs = await ds.listRuns();
    for (const run of runs) {
      const beforeSteps = classifyRunProvenance(run);
      const loadedSteps = await ds.getRunSteps(run.id);
      const afterSteps = classifyRunProvenance(run, loadedSteps);
      expect(afterSteps.mode, `${run.id} drifted from ${beforeSteps.mode} to ${afterSteps.mode}`).toBe(
        beforeSteps.mode,
      );
    }

    // Confirm genuine affirmative live external step evidence CAN still classify unknown -> mixed
    const unknownRun = runs.find(r => r.id === 'run_parity_unknown')!;
    const upgraded = classifyRunProvenance(unknownRun, [
      { nodeId: 'hold_order', type: 'connect_tool', status: 'succeeded', simulated: true, output: { ok: true } },
      { nodeId: 'tag_order', type: 'connect_tool', status: 'succeeded', simulated: false, output: { order_id: '5001', tagged: true } },
    ]);
    expect(upgraded.mode).toBe('mixed');
  });

  it('surfaces persisted expired/declined approvals without loaded steps and separates manual-review routing from fulfillment truncation', () => {
    const queue = buildReconciliationQueue({
      runs: [
        {
          id: 'run_persisted_expired',
          flowSlug: 'high-value-hold',
          flowTitle: 'High-value hold',
          status: 'succeeded',
          provenanceMode: 'fully_live',
          reconciliationSummary: {
            paymentReconciliationCount: 0,
            firstPaymentStepId: null,
            firstPaymentSettlementStatus: null,
            firstPaymentReceiptId: null,
            truncatedFulfillmentCount: 0,
            firstTruncatedStepId: null,
            manualReviewRoutingCount: 0,
            firstManualReviewRoutingStepId: null,
            expiredApprovalCount: 1,
            firstExpiredApprovalStepId: 'approve_hold',
            declinedApprovalCount: 0,
            firstDeclinedApprovalStepId: null,
            routedErrorCount: 0,
            firstRoutedErrorStepId: null,
            firstRoutedErrorToolName: null,
            recordedStepCount: 2,
            simulatedStepCount: 0,
            liveStepCount: 2,
            unattestedExternalStepCount: 0,
            provenanceMode: 'fully_live',
          },
        },
        {
          id: 'run_persisted_declined',
          flowSlug: 'high-value-hold',
          flowTitle: 'High-value hold',
          status: 'succeeded',
          provenanceMode: 'fully_live',
          reconciliationSummary: {
            paymentReconciliationCount: 0,
            firstPaymentStepId: null,
            firstPaymentSettlementStatus: null,
            firstPaymentReceiptId: null,
            truncatedFulfillmentCount: 0,
            firstTruncatedStepId: null,
            manualReviewRoutingCount: 0,
            firstManualReviewRoutingStepId: null,
            expiredApprovalCount: 0,
            firstExpiredApprovalStepId: null,
            declinedApprovalCount: 1,
            firstDeclinedApprovalStepId: 'approve_hold',
            routedErrorCount: 0,
            firstRoutedErrorStepId: null,
            firstRoutedErrorToolName: null,
            recordedStepCount: 2,
            simulatedStepCount: 0,
            liveStepCount: 2,
            unattestedExternalStepCount: 0,
            provenanceMode: 'fully_live',
          },
        },
        {
          id: 'run_unrouted_manual_review',
          flowSlug: 'high-value-hold',
          flowTitle: 'High-value hold',
          status: 'succeeded',
          provenanceMode: 'fully_live',
          reconciliationSummary: {
            paymentReconciliationCount: 0,
            firstPaymentStepId: null,
            firstPaymentSettlementStatus: null,
            firstPaymentReceiptId: null,
            truncatedFulfillmentCount: 0,
            firstTruncatedStepId: null,
            manualReviewRoutingCount: 1,
            firstManualReviewRoutingStepId: 'tag_unrouted_high_value_review',
            expiredApprovalCount: 0,
            firstExpiredApprovalStepId: null,
            declinedApprovalCount: 0,
            firstDeclinedApprovalStepId: null,
            routedErrorCount: 0,
            firstRoutedErrorStepId: null,
            firstRoutedErrorToolName: null,
            recordedStepCount: 2,
            simulatedStepCount: 0,
            liveStepCount: 2,
            unattestedExternalStepCount: 0,
            provenanceMode: 'fully_live',
          },
        },
        {
          id: 'run_resolved_capture',
          flowSlug: 'high-risk-capture',
          flowTitle: 'High-risk capture',
          status: 'succeeded',
          provenanceMode: 'fully_live',
          reconciliationSummary: {
            paymentReconciliationCount: 1,
            firstPaymentStepId: 'capture_payment',
            firstPaymentSettlementStatus: 'reconciliation_required',
            firstPaymentReceiptId: 'tx_done_1',
            truncatedFulfillmentCount: 0,
            firstTruncatedStepId: null,
            routedErrorCount: 0,
            firstRoutedErrorStepId: null,
            firstRoutedErrorToolName: null,
            recordedStepCount: 1,
            simulatedStepCount: 0,
            liveStepCount: 1,
            unattestedExternalStepCount: 0,
            provenanceMode: 'fully_live',
            resolved: true,
            resolvedAt: '2027-01-15T14:00:00.000Z',
            resolvedBy: 'op_admin',
            resolutionNote: 'Verified in Shopify Admin',
          },
        },
      ],
    });

    expect(queue.counts.approval_attention).toBe(2);
    expect(queue.counts.truncated_fulfillment).toBe(1);
    expect(queue.counts.capture_reconciliation).toBe(0);

    const expiredItem = queue.items.find(item => item.runId === 'run_persisted_expired');
    expect(expiredItem?.focusStepId).toBe('approve_hold');
    expect(expiredItem?.reason).toContain('expired');

    const declinedItem = queue.items.find(item => item.runId === 'run_persisted_declined');
    expect(declinedItem?.focusStepId).toBe('approve_hold');
    expect(declinedItem?.reason).toContain('declined');

    const unroutedItem = queue.items.find(item => item.runId === 'run_unrouted_manual_review');
    expect(unroutedItem?.focusStepId).toBe('tag_unrouted_high_value_review');
    expect(unroutedItem?.reason).toContain('high-value-routing-manual-review');
    expect(unroutedItem?.reason).not.toContain('fulfillment_orders_truncated=true');
    expect(unroutedItem?.recoveryNextStep).not.toContain('pagination cap');

    // Resolved capture is excluded by default
    expect(queue.items.some(item => item.runId === 'run_resolved_capture')).toBe(false);
  });

  describe('Studio Flows API proxy reconciliation routes', () => {
    const originalFetch = globalThis.fetch;
    const originalApiUrl = process.env.ARCHWAY_FLOWS_API_URL;

    afterEach(() => {
      globalThis.fetch = originalFetch;
      if (originalApiUrl === undefined) delete process.env.ARCHWAY_FLOWS_API_URL;
      else process.env.ARCHWAY_FLOWS_API_URL = originalApiUrl;
      vi.restoreAllMocks();
    });

    it('forwards GET /v1/runs/reconciliation and POST /v1/runs/:id/reconciliation/resolve and rejects unsupported methods', async () => {
      process.env.ARCHWAY_FLOWS_API_URL = 'http://127.0.0.1:4101';
      const seen: Array<{ url: string; method: string }> = [];
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        seen.push({ url: String(input), method: init?.method ?? 'GET' });
        return new Response(JSON.stringify({ ok: true, runs: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      const listRes = await proxyGet(
        new NextRequest('http://127.0.0.1:4102/api/flows/v1/runs/reconciliation?limit=200', {
          headers: {
            host: '127.0.0.1:4102',
            'sec-fetch-site': 'same-origin',
            authorization: 'Bearer tok',
          },
        }),
        { params: Promise.resolve({ path: ['v1', 'runs', 'reconciliation'] }) },
      );
      expect(listRes.status).toBe(200);

      const resolveRes = await proxyPost(
        new NextRequest('http://127.0.0.1:4102/api/flows/v1/runs/run_old_1/reconciliation/resolve', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:4102',
            'sec-fetch-site': 'same-origin',
            authorization: 'Bearer tok',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ note: 'Verified in Shopify Admin' }),
        }),
        { params: Promise.resolve({ path: ['v1', 'runs', 'run_old_1', 'reconciliation', 'resolve'] }) },
      );
      expect(resolveRes.status).toBe(200);

      const badDeleteRes = await proxyDelete(
        new NextRequest('http://127.0.0.1:4102/api/flows/v1/runs/run_old_1/reconciliation/resolve', {
          method: 'DELETE',
          headers: {
            host: '127.0.0.1:4102',
            'sec-fetch-site': 'same-origin',
            authorization: 'Bearer tok',
          },
        }),
        { params: Promise.resolve({ path: ['v1', 'runs', 'run_old_1', 'reconciliation', 'resolve'] }) },
      );
      expect(badDeleteRes.status).toBe(403);

      expect(seen).toEqual([
        { url: 'http://127.0.0.1:4101/v1/runs/reconciliation?limit=200', method: 'GET' },
        { url: 'http://127.0.0.1:4101/v1/runs/run_old_1/reconciliation/resolve', method: 'POST' },
      ]);
    });
  });

  describe('Astra v14 commerce correctness & provenance contract', () => {
    it('P1-14-01: resolving a declined approval NEVER suppresses an unrelated payment capture on the same run', () => {
      // 1. Server-backed per-issue summary with resolved approval + unresolved payment capture
      const serverScopedQueue = buildReconciliationQueue({
        runs: [
          {
            id: 'run_dual_server',
            flowSlug: 'high-risk-capture',
            flowTitle: 'High-risk capture',
            status: 'succeeded',
            provenanceMode: 'fully_live',
            reconciliationSummary: {
              paymentReconciliationCount: 1,
              firstPaymentStepId: 'capture_payment',
              firstPaymentSettlementStatus: 'reconciliation_required',
              firstPaymentReceiptId: 'tx_dual_1',
              truncatedFulfillmentCount: 0,
              firstTruncatedStepId: null,
              declinedApprovalCount: 1,
              firstDeclinedApprovalStepId: 'approve_hold',
              routedErrorCount: 0,
              firstRoutedErrorStepId: null,
              firstRoutedErrorToolName: null,
              recordedStepCount: 2,
              simulatedStepCount: 0,
              liveStepCount: 2,
              unattestedExternalStepCount: 0,
              provenanceMode: 'fully_live',
              resolved: false,
              items: [
                {
                  issueKey: 'approval_attention:approve_hold:aaaa1111bbbb2222',
                  category: 'approval_attention',
                  stepId: 'approve_hold',
                  nodeId: 'approve_hold',
                  stepRecordId: 'step_app_1',
                  ledgerActionId: 'act_dual_1',
                  evidenceDigest: 'aaaa1111bbbb2222',
                  detailKind: 'declined_approval',
                  resolved: true,
                  resolution: {
                    resolvedAt: '2027-01-15T12:00:00.000Z',
                    resolvedBy: 'op_admin',
                    note: 'Declined approval reviewed',
                  },
                },
                {
                  issueKey: 'capture_reconciliation:capture_payment:cccc3333dddd4444',
                  category: 'capture_reconciliation',
                  stepId: 'capture_payment',
                  nodeId: 'capture_payment',
                  stepRecordId: 'step_cap_1',
                  ledgerActionId: null,
                  evidenceDigest: 'cccc3333dddd4444',
                  detailKind: 'payment_capture',
                  settlementStatus: 'reconciliation_required',
                  receiptId: 'tx_dual_1',
                  resolved: false,
                  resolution: null,
                },
              ],
            },
          },
        ],
      });

      expect(serverScopedQueue.isHealthy).toBe(false);
      expect(serverScopedQueue.counts.approval_attention).toBe(0);
      expect(serverScopedQueue.counts.capture_reconciliation).toBe(1);
      expect(serverScopedQueue.items).toHaveLength(1);
      expect(serverScopedQueue.items[0]).toMatchObject({
        runId: 'run_dual_server',
        category: 'capture_reconciliation',
        stepId: 'capture_payment',
        focusStepId: 'capture_payment',
        evidenceDigest: 'cccc3333dddd4444',
        issueKey: 'capture_reconciliation:capture_payment:cccc3333dddd4444',
      });

      // 2. Direct local run with scoped reconciliationResolution (without summary.items)
      const localScopedQueue = buildReconciliationQueue({
        runs: [
          {
            id: 'run_dual_local',
            flowSlug: 'high-risk-capture',
            flowTitle: 'High-risk capture',
            status: 'succeeded',
            reconciliationResolution: {
              resolvedAt: '2027-01-15T12:00:00.000Z',
              resolvedBy: 'op_admin',
              note: 'Reviewed declined approval only',
              stepId: 'approve_hold',
              category: 'approval_attention',
            },
            steps: [
              {
                nodeId: 'approve_hold',
                type: 'approval',
                status: 'succeeded',
                actionId: 'act_dual_local_1',
                output: { decision: 'rejected' },
              },
              {
                nodeId: 'capture_payment',
                type: 'connect_tool',
                status: 'succeeded',
                output: {
                  status: 'reconciliation_required',
                  captured: false,
                  transaction_id: 'tx_local_99',
                },
              },
            ],
          },
        ],
      });

      expect(localScopedQueue.isHealthy).toBe(false);
      expect(localScopedQueue.counts.approval_attention).toBe(0);
      expect(localScopedQueue.counts.capture_reconciliation).toBe(1);
      expect(localScopedQueue.items.map(i => i.category)).toEqual(['capture_reconciliation']);
    });

    it('P1-14-02: preserves EVERY independent approval decision inside multi-item for_each loops', () => {
      const makeLoopRun = (id: string, first: string, second: string): StudioRun => ({
        id,
        flowSlug: 'shopify-webhook-high-value-hold-slack',
        flowTitle: 'Shopify High-Value Hold',
        status: 'succeeded',
        steps: [
          {
            id: `${id}_s1`,
            nodeId: 'approve_hold',
            type: 'approval',
            attempt: 1,
            status: 'succeeded',
            actionId: `act_${id}_1`,
            output: { decision: first, actionId: `act_${id}_1` },
          },
          {
            id: `${id}_s2`,
            nodeId: 'approve_hold',
            type: 'approval',
            attempt: 2,
            status: 'succeeded',
            actionId: `act_${id}_2`,
            output: { decision: second, actionId: `act_${id}_2` },
          },
        ],
      });

      const q1 = buildReconciliationQueue({ runs: [makeLoopRun('r1', 'rejected', 'approved')] });
      expect(q1.isHealthy).toBe(false);
      expect(q1.items.map(i => [i.category, i.ledgerActionId])).toEqual([
        ['approval_attention', 'act_r1_1'],
      ]);

      const q2 = buildReconciliationQueue({ runs: [makeLoopRun('r2', 'expired', 'approved')] });
      expect(q2.isHealthy).toBe(false);
      expect(q2.items.map(i => [i.category, i.ledgerActionId])).toEqual([
        ['approval_attention', 'act_r2_1'],
      ]);

      const q3 = buildReconciliationQueue({ runs: [makeLoopRun('r3', 'expired', 'rejected')] });
      expect(q3.isHealthy).toBe(false);
      expect(q3.items).toHaveLength(2);
      expect(q3.items.map(i => i.ledgerActionId).sort()).toEqual(['act_r3_1', 'act_r3_2']);

      const q4 = buildReconciliationQueue({ runs: [makeLoopRun('r4', 'approved', 'expired')] });
      expect(q4.isHealthy).toBe(false);
      expect(q4.items.map(i => [i.category, i.ledgerActionId])).toEqual([
        ['approval_attention', 'act_r4_2'],
      ]);
    });

    it('P1-14-03: preserves historical live and unattested attempts across retries in classifyRunProvenance', () => {
      const baseRun: StudioRun = {
        id: 'run_hist_1',
        flowSlug: 'hold-order',
        status: 'succeeded',
        has_simulated_steps: true,
      };

      // Counterexample 1: Earlier live success + later simulated success -> mixed (NEVER fully_simulated)
      const liveThenSim = classifyRunProvenance(baseRun, [
        {
          nodeId: 'hold_order',
          type: 'connect_tool',
          attempt: 1,
          status: 'succeeded',
          simulated: false,
          output: { hold_id: 'live_1' },
        },
        {
          nodeId: 'hold_order',
          type: 'connect_tool',
          attempt: 2,
          status: 'succeeded',
          simulated: true,
          output: { hold_id: 'sim_2', _meta: { simulated: true } },
        },
      ]);
      expect(liveThenSim.mode).toBe('mixed');
      expect(liveThenSim.liveStepCount).toBe(1);
      expect(liveThenSim.simulatedStepCount).toBe(1);
      expect(liveThenSim.confirmsZeroLiveWrites).toBe(false);

      // Counterexample 2: Earlier unattested failure + later simulated success -> unknown (NEVER fully_simulated)
      const unattestedThenSim = classifyRunProvenance(baseRun, [
        {
          nodeId: 'hold_order',
          type: 'connect_tool',
          attempt: 1,
          status: 'failed',
          error: 'CONNECT_TIMEOUT',
        },
        {
          nodeId: 'hold_order',
          type: 'connect_tool',
          attempt: 2,
          status: 'succeeded',
          simulated: true,
          output: { hold_id: 'sim_2', _meta: { simulated: true } },
        },
      ]);
      expect(unattestedThenSim.mode).toBe('unknown');
      expect(unattestedThenSim.unattestedExternalStepCount).toBe(1);
      expect(unattestedThenSim.simulatedStepCount).toBe(1);
      expect(unattestedThenSim.confirmsZeroLiveWrites).toBe(false);
    });

    it('P2-14-02: never marks a queue healthy when discovery is unavailable or partial', () => {
      const healthyRun: StudioRun = {
        id: 'run_healthy_50',
        flowSlug: 'hold-order',
        status: 'succeeded',
        provenanceMode: 'fully_live',
        reconciliationSummary: {
          paymentReconciliationCount: 0,
          firstPaymentStepId: null,
          firstPaymentSettlementStatus: null,
          firstPaymentReceiptId: null,
          truncatedFulfillmentCount: 0,
          firstTruncatedStepId: null,
          routedErrorCount: 0,
          firstRoutedErrorStepId: null,
          firstRoutedErrorToolName: null,
          recordedStepCount: 1,
          simulatedStepCount: 0,
          liveStepCount: 1,
          unattestedExternalStepCount: 0,
          provenanceMode: 'fully_live',
        },
      };

      const unavailableQueue = buildReconciliationQueue({
        runs: [healthyRun],
        discoveryState: 'unavailable',
        discoveryError: 'HTTP 500 upstream error',
      });
      expect(unavailableQueue.isHealthy).toBe(false);
      expect(unavailableQueue.discoveryState).toBe('unavailable');
      expect(unavailableQueue.discoveryError).toBe('HTTP 500 upstream error');

      const partialQueue = buildReconciliationQueue({
        runs: [healthyRun],
        discoveryState: 'ready',
        hasMore: true,
      });
      expect(partialQueue.isHealthy).toBe(false);
      expect(partialQueue.discoveryState).toBe('partial');
      expect(partialQueue.hasMore).toBe(true);
    });

    it('P2-14-03 + end-to-end PG18 callback-to-Studio contract: real PG18 API responses maintain 100% identical provenance and per-issue reconciliation through real FlowsApiClient + classifyRunProvenance + buildReconciliationQueue', async () => {
      const harnessPath = fileURLToPath(
        new URL('../../../../api/test/reconciliation-pg-contract-harness.mjs', import.meta.url),
      );
      const apiDistPath = fileURLToPath(
        new URL('../../../../api/dist/index.js', import.meta.url),
      );
      if (!existsSync(apiDistPath)) {
        if (process.env.FLOWS_REQUIRE_PG === '1') {
          throw new Error(`Missing built API bundle at ${apiDistPath}`);
        }
        return;
      }

      const child = spawn(process.execPath, [harnessPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: process.env,
      });

      let stderr = '';
      child.stderr.on('data', chunk => {
        stderr += String(chunk);
      });

      const startup = await new Promise<{ skipped: boolean; baseUrl?: string; token?: string; reason?: string }>(
        (resolve, reject) => {
          const rl = createInterface({ input: child.stdout });
          let settled = false;
          rl.once('line', line => {
            settled = true;
            rl.close();
            try {
              resolve(JSON.parse(line));
            } catch (error) {
              reject(error);
            }
          });
          child.once('exit', code => {
            if (!settled) {
              reject(new Error(`PG contract harness exited with code ${String(code)}: ${stderr}`));
            }
          });
        },
      );

      try {
        if (startup.skipped) {
          if (process.env.FLOWS_REQUIRE_PG === '1') {
            throw new Error(`PG18 contract harness skipped while FLOWS_REQUIRE_PG=1: ${startup.reason}`);
          }
          return;
        }

        const ds = createApiDataSource(
          new FlowsApiClient({
            baseUrl: startup.baseUrl!,
            token: startup.token!,
          }),
        );

        const allRuns = await ds.listRuns();
        const byId = new Map(allRuns.map(run => [run.id, run]));

        // 1. P2-14-03 Counterexample 1: Completed external step with ONLY ledger_action_id receipt (output_json null)
        const ledgerRun = byId.get('run_contract_ledger_only')!;
        expect(ledgerRun).toBeDefined();
        const ledgerBefore = classifyRunProvenance(ledgerRun);
        const ledgerSteps = await ds.getRunSteps(ledgerRun.id);
        const ledgerAfter = classifyRunProvenance(ledgerRun, ledgerSteps);
        expect(ledgerBefore.mode).toBe('fully_live');
        expect(ledgerAfter.mode).toBe('fully_live');
        expect(ledgerSteps[0]?.provenance).toBe('live');

        // 2. P2-14-03 Counterexample 2: Oversized inline output_json truncated by detail budget
        const truncatedRun = byId.get('run_contract_truncated_live')!;
        expect(truncatedRun).toBeDefined();
        const truncatedBefore = classifyRunProvenance(truncatedRun);
        const truncatedSteps = await ds.getRunSteps(truncatedRun.id);
        const truncatedAfter = classifyRunProvenance(truncatedRun, truncatedSteps);
        expect(truncatedBefore.mode).toBe('fully_live');
        expect(truncatedAfter.mode).toBe('fully_live');
        expect(truncatedSteps[0]?.outputTruncated).toBe(true);
        expect(truncatedSteps[0]?.output).toBeUndefined();
        expect(truncatedSteps[0]?.provenance).toBe('live');

        // 3. P1-14-03 Historical attempts: live -> simulated (mixed) & unattested failure -> simulated (unknown)
        for (const [runId, expectedMode] of [
          ['run_contract_hist_mixed', 'mixed'],
          ['run_contract_hist_unknown', 'unknown'],
        ] as const) {
          const targetRun = byId.get(runId)!;
          const before = classifyRunProvenance(targetRun);
          const steps = await ds.getRunSteps(runId);
          const after = classifyRunProvenance(targetRun, steps);
          expect(before.mode).toBe(expectedMode);
          expect(after.mode).toBe(expectedMode);
          expect(after.confirmsZeroLiveWrites).toBe(false);
        }

        // 4. P1-14-02 Multi-item for_each approvals [expired, rejected] surface as 2 distinct queue items
        const foRun = byId.get('run_contract_fo_exp_rej')!;
        const foQueue = buildReconciliationQueue({ runs: [foRun] });
        expect(foQueue.isHealthy).toBe(false);
        expect(foQueue.items).toHaveLength(2);
        expect(foQueue.items.map(i => i.ledgerActionId).sort()).toEqual(['act_c_fo_1', 'act_c_fo_2']);

        // 5. P1-14-01 Per-issue resolution over real PG18 + FlowsApiClient + buildReconciliationQueue
        const dualBefore = byId.get('run_contract_dual_issue')!;
        const dualQueueBefore = buildReconciliationQueue({ runs: [dualBefore] });
        expect(dualQueueBefore.items).toHaveLength(2);
        const approvalItem = dualQueueBefore.items.find(i => i.category === 'approval_attention')!;
        expect(approvalItem?.evidenceDigest).toBeTruthy();

        const res = await ds.resolveReconciliation!(dualBefore.id, {
          category: approvalItem.category,
          stepId: approvalItem.stepId,
          evidenceDigest: approvalItem.evidenceDigest,
          note: 'Contract test resolved approval only',
        });
        expect(res.alreadyResolved).toBeUndefined();

        const reconPageAfter = await ds.listReconciliationRunsPage!({ flow: 'commerce-contract-v14' });
        const dualAfter = reconPageAfter.runs.find(r => r.id === 'run_contract_dual_issue')!;
        expect(dualAfter).toBeDefined();
        const dualQueueAfter = buildReconciliationQueue({ runs: [dualAfter] });
        expect(dualQueueAfter.isHealthy).toBe(false);
        expect(dualQueueAfter.items.map(i => i.category)).toEqual(['capture_reconciliation']);
      } finally {
        child.stdin.end();
        child.kill('SIGTERM');
        await new Promise(resolve => child.once('exit', resolve));
      }
    }, 30_000);
  });

  describe('Astra v15 discovery envelope validation & legacy fallback bounds', () => {
    it('P2-14-02 / P2-15-02: FlowsApiClient.listReconciliationRuns rejects malformed HTTP 200 envelopes instead of returning empty healthy discovery', async () => {
      const malformedCases: Array<{ readonly label: string; readonly response: () => Response }> = [
        {
          label: 'HTML bad gateway on HTTP 200',
          response: () =>
            new Response('<html>bad gateway</html>', {
              status: 200,
              headers: { 'Content-Type': 'text/html' },
            }),
        },
        {
          label: 'empty JSON object {}',
          response: () =>
            new Response(JSON.stringify({}), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
        },
        {
          label: 'has_more: true with next_cursor: null',
          response: () =>
            new Response(
              JSON.stringify({
                runs: [],
                has_more: true,
                next_cursor: null,
                scan_truncated: false,
              }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              },
            ),
        },
        {
          label: 'has_more: true with empty next_cursor string',
          response: () =>
            new Response(
              JSON.stringify({
                runs: [],
                has_more: true,
                next_cursor: '   ',
                scan_truncated: false,
              }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              },
            ),
        },
        {
          label: 'missing scan_truncated boolean',
          response: () =>
            new Response(
              JSON.stringify({
                runs: [],
                has_more: false,
                next_cursor: null,
              }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              },
            ),
        },
        {
          label: 'JSON array instead of envelope object',
          response: () =>
            new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
        },
        {
          label: 'JSON null instead of envelope object',
          response: () =>
            new Response('null', {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
        },
        {
          label: 'P2-16-04: malformed nested reconciliation item missing issue_key/step_id/evidence_digest/resolved',
          response: () =>
            new Response(
              JSON.stringify({
                runs: [
                  {
                    id: 'run_1',
                    status: 'succeeded',
                    reconciliation_summary: {
                      items: [{ category: 'capture_reconciliation' }],
                    },
                  },
                ],
                has_more: false,
                scan_truncated: false,
                next_cursor: null,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
        },
        {
          label: 'P2-16-04: malformed entry in unresolved_items missing boolean resolved',
          response: () =>
            new Response(
              JSON.stringify({
                runs: [
                  {
                    id: 'run_1',
                    status: 'succeeded',
                    reconciliation_summary: {
                      unresolved_items: [
                        {
                          issue_key: 'capture_reconciliation:capture_payment:abcd1234abcd1234',
                          category: 'capture_reconciliation',
                          step_id: 'capture_payment',
                          evidence_digest: 'abcd1234abcd1234',
                        },
                      ],
                    },
                  },
                ],
                has_more: false,
                scan_truncated: false,
                next_cursor: null,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
        },
        {
          label: 'P2-16-04: malformed entry in resolved_items',
          response: () =>
            new Response(
              JSON.stringify({
                runs: [
                  {
                    id: 'run_1',
                    status: 'succeeded',
                    reconciliation_summary: {
                      resolved_items: [{ category: 'capture_reconciliation', resolved: true }],
                    },
                  },
                ],
                has_more: false,
                scan_truncated: false,
                next_cursor: null,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
        },
        {
          label: 'P2-16-04: run missing non-empty id',
          response: () =>
            new Response(
              JSON.stringify({
                runs: [{ id: '   ', status: 'succeeded' }],
                has_more: false,
                scan_truncated: false,
                next_cursor: null,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
        },
        {
          label: 'P2-16-04: run missing non-empty status',
          response: () =>
            new Response(
              JSON.stringify({
                runs: [{ id: 'run_1' }],
                has_more: false,
                scan_truncated: false,
                next_cursor: null,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
        },
        {
          label: 'P2-16-04: null reconciliation_summary on discovery run',
          response: () =>
            new Response(
              JSON.stringify({
                runs: [{ id: 'run_1', status: 'succeeded', reconciliation_summary: null }],
                has_more: false,
                scan_truncated: false,
                next_cursor: null,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
        },
        {
          label: 'P2-16-04: non-array items in reconciliation_summary',
          response: () =>
            new Response(
              JSON.stringify({
                runs: [{ id: 'run_1', status: 'succeeded', reconciliation_summary: { items: {} } }],
                has_more: false,
                scan_truncated: false,
                next_cursor: null,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
        },
        {
          label: 'P2-16-04: contradictory pagination scan_truncated=true with has_more=false and next_cursor=null',
          response: () =>
            new Response(
              JSON.stringify({
                runs: [],
                has_more: false,
                scan_truncated: true,
                next_cursor: null,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
        },
        {
          label: 'P2-16-04: contradictory pagination scan_truncated=true with has_more=false and cursor',
          response: () =>
            new Response(
              JSON.stringify({
                runs: [],
                has_more: false,
                scan_truncated: true,
                next_cursor: 'cur_orphan',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
        },
        {
          label: 'P2-16-04: contradictory pagination scan_truncated=true with has_more=true and empty cursor',
          response: () =>
            new Response(
              JSON.stringify({
                runs: [],
                has_more: true,
                scan_truncated: true,
                next_cursor: '  ',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
        },
      ];

      for (const testCase of malformedCases) {
        const client = new FlowsApiClient({
          baseUrl: '/api/flows',
          fetch: vi.fn(async () => testCase.response()),
        });
        await expect(client.listReconciliationRuns(), testCase.label).rejects.toThrow();

        const ds = createApiDataSource(
          new FlowsApiClient({
            baseUrl: '/api/flows',
            fetch: vi.fn(async () => testCase.response()),
          }),
        );
        await expect(ds.listReconciliationRunsPage!(), testCase.label).rejects.toThrow();
      }

      // Valid envelope parses cleanly
      const validClient = new FlowsApiClient({
        baseUrl: '/api/flows',
        fetch: vi.fn(async () =>
          new Response(
            JSON.stringify({
              runs: [],
              include_resolved: false,
              priority: 'financial',
              has_more: false,
              scan_truncated: false,
              next_cursor: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      });
      await expect(validClient.listReconciliationRuns()).resolves.toEqual({
        runs: [],
        include_resolved: false,
        priority: 'financial',
        has_more: false,
        scan_truncated: false,
        next_cursor: null,
      });

      // Compatibility fixture: older run with aggregate reconciliation_summary (no nested items array)
      // plus a modern run with structured items and valid truncated continuation cursor.
      const compatEnvelope = {
        runs: [
          {
            id: 'run_legacy_summary_only',
            flow_slug: 'high-risk-capture',
            status: 'succeeded',
            reconciliation_summary: {
              payment_reconciliation_count: 1,
              first_payment_step_id: 'capture_payment',
              first_payment_settlement_status: 'reconciliation_required',
              first_payment_receipt_id: 'tx_compat_1',
              truncated_fulfillment_count: 0,
              first_truncated_step_id: null,
              routed_error_count: 0,
              first_routed_error_step_id: null,
              first_routed_error_tool_name: null,
              recorded_step_count: 1,
              simulated_step_count: 0,
              live_step_count: 1,
              unattested_external_step_count: 0,
              provenance_mode: 'fully_live',
              resolved: false,
            },
          },
          {
            id: 'run_modern_structured',
            flow_slug: 'high-risk-capture',
            status: 'succeeded',
            reconciliation_summary: {
              payment_reconciliation_count: 1,
              provenance_mode: 'fully_live',
              items: [
                {
                  issue_key: 'capture_reconciliation:capture_payment:1111aaaa2222bbbb',
                  category: 'capture_reconciliation',
                  step_id: 'capture_payment',
                  evidence_digest: '1111aaaa2222bbbb',
                  resolved: false,
                  resolution: null,
                },
              ],
              unresolved_items: [
                {
                  issue_key: 'capture_reconciliation:capture_payment:1111aaaa2222bbbb',
                  category: 'capture_reconciliation',
                  step_id: 'capture_payment',
                  evidence_digest: '1111aaaa2222bbbb',
                  resolved: false,
                  resolution: null,
                },
              ],
              resolved_items: [],
              resolved: false,
            },
          },
        ],
        include_resolved: false,
        priority: 'financial',
        has_more: true,
        scan_truncated: true,
        next_cursor: 'cur_compat_next',
      };
      const compatClient = new FlowsApiClient({
        baseUrl: '/api/flows',
        fetch: vi.fn(async () =>
          new Response(JSON.stringify(compatEnvelope), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      });
      await expect(compatClient.listReconciliationRuns()).resolves.toEqual(compatEnvelope);
    });

    it('P1-14-01 Residual A (client fallback): legacy resolution on shared approve_hold alias suppresses NEITHER of 2 independent approvals', () => {
      const queue = buildReconciliationQueue({
        runs: [
          {
            id: 'run_local_legacy_multi_app',
            flowSlug: 'shopify-webhook-high-value-hold-slack',
            flowTitle: 'Shopify High-Value Hold',
            status: 'succeeded',
            reconciliationResolution: {
              resolvedAt: '2027-01-15T12:00:00.000Z',
              resolvedBy: 'legacy_op',
              note: 'Legacy v1 ack',
              stepId: 'approve_hold',
              category: 'approval_attention',
            },
            steps: [
              {
                id: 's1',
                nodeId: 'approve_hold',
                type: 'approval',
                attempt: 1,
                status: 'succeeded',
                actionId: 'act_local_1',
                output: { decision: 'expired', actionId: 'act_local_1' },
              },
              {
                id: 's2',
                nodeId: 'approve_hold',
                type: 'approval',
                attempt: 2,
                status: 'succeeded',
                actionId: 'act_local_2',
                output: { decision: 'rejected', actionId: 'act_local_2' },
              },
            ],
          },
        ],
      });
      expect(queue.isHealthy).toBe(false);
      expect(queue.items).toHaveLength(2);
      expect(queue.items.map(i => i.ledgerActionId).sort()).toEqual(['act_local_1', 'act_local_2']);
    });

    it('P2-16-04 residual: rejects contradictory resolution metadata, unsupported categories, and list-invariant violations while accepting all canonical categories without coercing resolved=false', async () => {
      const canonicalCategories = [
        'capture_reconciliation',
        'truncated_fulfillment',
        'mixed_provenance_run',
        'approval_attention',
        'routed_notification_failure',
        'unknown_provenance_run',
        'simulated_demo_run',
        'failed_run',
      ] as const;

      const baseItem = {
        issue_key: 'capture_reconciliation:capture:1111aaaa2222bbbb',
        category: 'capture_reconciliation',
        step_id: 'capture',
        evidence_digest: '1111aaaa2222bbbb',
      };
      const validResolution = {
        resolved_at: '2027-01-01T12:00:00Z',
        resolved_by: 'operator',
        note: null,
      };
      const wrapSummary = (summary: Record<string, unknown>) =>
        new Response(
          JSON.stringify({
            runs: [
              {
                id: 'run_v17_validation',
                status: 'succeeded',
                reconciliation_summary: summary,
              },
            ],
            include_resolved: false,
            priority: 'financial',
            has_more: false,
            scan_truncated: false,
            next_cursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );

      const rejectedCases: Array<{ label: string; response: () => Response }> = [
        {
          label: 'contradictory resolved=false with non-null resolution in items',
          response: () =>
            wrapSummary({
              items: [{ ...baseItem, resolved: false, resolution: validResolution }],
            }),
        },
        {
          label: 'contradictory resolved=false with non-null resolution in unresolved_items',
          response: () =>
            wrapSummary({
              unresolved_items: [{ ...baseItem, resolved: false, resolution: validResolution }],
            }),
        },
        {
          label: 'contradictory resolved=true with null resolution in items',
          response: () =>
            wrapSummary({
              items: [{ ...baseItem, resolved: true, resolution: null }],
            }),
        },
        {
          label: 'contradictory resolved=true with omitted resolution in items',
          response: () =>
            wrapSummary({
              items: [{ ...baseItem, resolved: true }],
            }),
        },
        {
          label: 'unsupported future category in items',
          response: () =>
            wrapSummary({
              items: [
                {
                  ...baseItem,
                  issue_key: 'unknown_future_category:capture:1111aaaa2222bbbb',
                  category: 'unknown_future_category',
                  resolved: false,
                  resolution: null,
                },
              ],
            }),
        },
        {
          label: 'resolved item placed inside unresolved_items',
          response: () =>
            wrapSummary({
              unresolved_items: [{ ...baseItem, resolved: true, resolution: validResolution }],
            }),
        },
        {
          label: 'unresolved item placed inside resolved_items',
          response: () =>
            wrapSummary({
              resolved_items: [{ ...baseItem, resolved: false, resolution: null }],
            }),
        },
        {
          label: 'resolved item placed inside camelCase unresolvedItems',
          response: () =>
            wrapSummary({
              unresolvedItems: [{ ...baseItem, resolved: true, resolution: validResolution }],
            }),
        },
        {
          label: 'unresolved item placed inside camelCase resolvedItems',
          response: () =>
            wrapSummary({
              resolvedItems: [{ ...baseItem, resolved: false, resolution: null }],
            }),
        },
        {
          label: 'cross-list contradiction: unresolved capture in items omitted from unresolved_items',
          response: () =>
            wrapSummary({
              items: [{ ...baseItem, resolved: false, resolution: null }],
              unresolved_items: [],
              resolved_items: [],
            }),
        },
        {
          label: 'cross-list contradiction: resolved capture in items omitted from resolved_items',
          response: () =>
            wrapSummary({
              items: [{ ...baseItem, resolved: true, resolution: validResolution }],
              unresolved_items: [],
              resolved_items: [],
            }),
        },
        {
          label: 'cross-list contradiction: unresolved_items contains issue missing from items',
          response: () =>
            wrapSummary({
              items: [],
              unresolved_items: [{ ...baseItem, resolved: false, resolution: null }],
            }),
        },
        {
          label: 'cross-list contradiction: resolved_items contains issue missing from items',
          response: () =>
            wrapSummary({
              items: [],
              resolved_items: [{ ...baseItem, resolved: true, resolution: validResolution }],
            }),
        },
        {
          label: 'cross-list contradiction: items marks issue unresolved while resolved_items marks it resolved',
          response: () =>
            wrapSummary({
              items: [{ ...baseItem, resolved: false, resolution: null }],
              unresolved_items: [{ ...baseItem, resolved: false, resolution: null }],
              resolved_items: [{ ...baseItem, resolved: true, resolution: validResolution }],
            }),
        },
        {
          label: 'cross-list contradiction: items marks issue resolved while unresolved_items marks it unresolved',
          response: () =>
            wrapSummary({
              items: [{ ...baseItem, resolved: true, resolution: validResolution }],
              unresolved_items: [{ ...baseItem, resolved: false, resolution: null }],
              resolved_items: [{ ...baseItem, resolved: true, resolution: validResolution }],
            }),
        },
        {
          label: 'cross-list contradiction: camelCase unresolvedItems omits unresolved item from items',
          response: () =>
            wrapSummary({
              items: [{ ...baseItem, resolved: false, resolution: null }],
              unresolvedItems: [],
            }),
        },
        {
          label: 'cross-list contradiction: overlapping issue_key in unresolved_items and resolved_items without items',
          response: () =>
            wrapSummary({
              unresolved_items: [{ ...baseItem, resolved: false, resolution: null }],
              resolved_items: [{ ...baseItem, resolved: true, resolution: validResolution }],
            }),
        },
        {
          label: 'duplicate issue_key inside items',
          response: () =>
            wrapSummary({
              items: [
                { ...baseItem, resolved: false, resolution: null },
                { ...baseItem, resolved: true, resolution: validResolution },
              ],
            }),
        },
      ];

      const expectBadGateway = async (promise: Promise<unknown>, label: string) => {
        try {
          await promise;
          expect.unreachable(`${label}: expected FlowsApiError(502)`);
        } catch (err) {
          expect(err, label).toBeInstanceOf(FlowsApiError);
          expect((err as FlowsApiError).status, label).toBe(502);
        }
      };

      for (const testCase of rejectedCases) {
        const client = new FlowsApiClient({
          baseUrl: '/api/flows',
          fetch: vi.fn(async () => testCase.response()),
        });
        await expectBadGateway(client.listReconciliationRuns(), testCase.label);

        const ds = createApiDataSource(
          new FlowsApiClient({
            baseUrl: '/api/flows',
            fetch: vi.fn(async () => testCase.response()),
          }),
        );
        await expectBadGateway(ds.listReconciliationRunsPage!(), testCase.label);
      }

      // Verify readRunReconciliationSummary on raw snake_case summary never coerces contradictory items into resolved=true
      const rawSummary = readRunReconciliationSummary({
        reconciliation_summary: {
          items: [
            { ...baseItem, resolved: false, resolution: validResolution },
            {
              ...baseItem,
              issue_key: 'capture_reconciliation:capture_null_res:2222bbbb3333cccc',
              step_id: 'capture_null_res',
              evidence_digest: '2222bbbb3333cccc',
              resolved: true,
              resolution: null,
            },
            {
              ...baseItem,
              issue_key: 'capture_reconciliation:capture_valid:3333cccc4444dddd',
              step_id: 'capture_valid',
              evidence_digest: '3333cccc4444dddd',
              resolved: true,
              resolution: validResolution,
            },
          ],
        } as unknown as StudioRun['reconciliation_summary'],
      });
      expect(rawSummary?.items).toHaveLength(3);
      expect(rawSummary?.items?.[0]?.resolved).toBe(false);
      expect(rawSummary?.items?.[0]?.resolution).toBeNull();
      expect(rawSummary?.items?.[1]?.resolved).toBe(false);
      expect(rawSummary?.items?.[1]?.resolution).toBeNull();
      expect(rawSummary?.items?.[2]?.resolved).toBe(true);
      expect(rawSummary?.items?.[2]?.resolution).toEqual({
        resolvedAt: '2027-01-01T12:00:00Z',
        resolvedBy: 'operator',
        note: null,
      });
      expect(rawSummary?.unresolvedItems?.map(item => item.issueKey)).toEqual([
        baseItem.issue_key,
        'capture_reconciliation:capture_null_res:2222bbbb3333cccc',
      ]);
      expect(rawSummary?.resolved).toBe(false);

      // Verify apiRun parser never coerces resolved: false into resolved: true when resolution is present
      const runListDs = createApiDataSource(
        new FlowsApiClient({
          baseUrl: '/api/flows',
          fetch: vi.fn(async () =>
            new Response(
              JSON.stringify({
                runs: [
                  {
                    id: 'run_no_coerce',
                    flow_slug: 'high-risk-capture',
                    status: 'succeeded',
                    reconciliation_summary: {
                      items: [{ ...baseItem, resolved: false, resolution: validResolution }],
                    },
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          ),
        }),
      );
      const parsedRuns = await runListDs.listRuns();
      expect(parsedRuns[0]?.reconciliationSummary?.items?.[0]?.resolved).toBe(false);

      // Verify every canonical API category passes validation cleanly for both unresolved and resolved items
      const unresolvedAllCategories = canonicalCategories.map((category, idx) => ({
        issue_key: `${category}:step_${idx}:aaaa0000bbbb000${idx}`,
        category,
        step_id: `step_${idx}`,
        evidence_digest: `aaaa0000bbbb000${idx}`,
        resolved: false,
        resolution: null,
      }));
      const resolvedAllCategories = canonicalCategories.map((category, idx) => ({
        issue_key: `${category}:step_r_${idx}:cccc0000dddd000${idx}`,
        category,
        step_id: `step_r_${idx}`,
        evidence_digest: `cccc0000dddd000${idx}`,
        resolved: true,
        resolution: validResolution,
      }));
      const allCategoriesEnvelope = {
        runs: [
          {
            id: 'run_all_canonical_categories',
            flow_slug: 'high-risk-capture',
            status: 'succeeded',
            reconciliation_summary: {
              items: [...unresolvedAllCategories, ...resolvedAllCategories],
              unresolved_items: unresolvedAllCategories,
              resolved_items: resolvedAllCategories,
              resolved: false,
            },
          },
        ],
        include_resolved: true,
        priority: 'financial' as const,
        has_more: false,
        scan_truncated: false,
        next_cursor: null,
      };
      const allCategoriesClient = new FlowsApiClient({
        baseUrl: '/api/flows',
        fetch: vi.fn(async () =>
          new Response(JSON.stringify(allCategoriesEnvelope), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      });
      await expect(allCategoriesClient.listReconciliationRuns()).resolves.toEqual(
        allCategoriesEnvelope,
      );
    });

    it('P2-04: rejects partition-only discovery payloads missing canonical items (unresolved_items / resolved_items / positive counts) with FlowsApiError(502)', async () => {
      const issue1 = {
        issue_key: 'capture_reconciliation:capture_payment:1111aaaa2222bbbb',
        category: 'capture_reconciliation',
        step_id: 'capture_payment',
        evidence_digest: '1111aaaa2222bbbb',
        resolved: false,
        resolution: null,
      };
      const issue2 = {
        issue_key: 'approval_attention:approve_hold:3333cccc4444dddd',
        category: 'approval_attention',
        step_id: 'approve_hold',
        evidence_digest: '3333cccc4444dddd',
        resolved: false,
        resolution: null,
      };
      const resolvedIssue = {
        ...issue1,
        resolved: true,
        resolution: {
          resolved_at: '2027-01-10T10:00:00.000Z',
          resolved_by: 'op@store.test',
          note: 'checked',
        },
      };

      const wrap = (summary: Record<string, unknown>) =>
        new Response(
          JSON.stringify({
            runs: [
              {
                id: 'run_partition_only',
                flow_slug: 'high-risk-capture',
                status: 'succeeded',
                reconciliation_summary: summary,
              },
            ],
            include_resolved: false,
            priority: 'financial',
            has_more: false,
            scan_truncated: false,
            next_cursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );

      const cases: Array<{ label: string; summary: Record<string, unknown> }> = [
        {
          label: 'Astra exact scenario: unresolved_items with 2 issues and missing canonical items',
          summary: {
            provenance_mode: 'fully_live',
            unresolved_items: [issue1, issue2],
            resolved_items: [],
            unresolved_count: 2,
            resolved_count: 0,
            resolved: false,
          },
        },
        {
          label: 'resolved_items only without canonical items',
          summary: {
            provenance_mode: 'fully_live',
            resolved_items: [resolvedIssue],
          },
        },
        {
          label: 'camelCase unresolvedItems without canonical items',
          summary: {
            provenanceMode: 'fully_live',
            unresolvedItems: [issue1],
          },
        },
        {
          label: 'non-zero unresolved_count without canonical items',
          summary: {
            provenance_mode: 'fully_live',
            unresolved_count: 2,
            resolved_count: 0,
          },
        },
        {
          label: 'contradictory unresolved_count against canonical items',
          summary: {
            provenance_mode: 'fully_live',
            items: [issue1],
            unresolved_items: [issue1],
            resolved_items: [],
            unresolved_count: 2,
            resolved_count: 0,
          },
        },
      ];

      for (const testCase of cases) {
        const client = new FlowsApiClient({
          baseUrl: '/api/flows',
          fetch: vi.fn(async () => wrap(testCase.summary)),
        });
        await expect(client.listReconciliationRuns()).rejects.toSatisfy(
          (err: unknown) => err instanceof FlowsApiError && err.status === 502,
        );

        const ds = createApiDataSource(
          new FlowsApiClient({
            baseUrl: '/api/flows',
            fetch: vi.fn(async () => wrap(testCase.summary)),
          }),
        );
        await expect(ds.listReconciliationRuns!()).rejects.toSatisfy(
          (err: unknown) => err instanceof FlowsApiError && err.status === 502,
        );
      }
    });

    it('P1-13: Studio classifyRunProvenance never confirms zero live writes for external-capable for_each or subflow steps without attested simulated child provenance', () => {
      const loopDef: StudioFlow = {
        schema: 'archway.flows.definition.v1',
        slug: 'loop-external-writes',
        title: 'Loop External Writes',
        trigger: { id: 'start', type: 'manual' },
        nodes: [
          { id: 'lookup', type: 'query', tool: 'shopify_get_order' },
          {
            id: 'each_item',
            type: 'for_each',
            body: {
              nodes: [{ id: 'write_erp', type: 'http_request', method: 'POST', url: 'https://erp.example.test' }],
            },
          },
        ],
        edges: [
          { from: 'start', port: 'out', to: 'lookup' },
          { from: 'lookup', port: 'out', to: 'each_item' },
        ],
      };

      const baseRun: StudioRun = {
        id: 'run_loop_prov',
        flowSlug: 'loop-external-writes',
        status: 'succeeded',
        has_simulated_steps: true,
      };

      // 1. Unattested loop step (both server-tagged unattested, untagged, AND stale internal) -> NEVER confirmsZeroLiveWrites
      for (const loopProvenance of ['unattested', undefined, 'internal'] as const) {
        const result = classifyRunProvenance(
          baseRun,
          [
            { id: 's1', nodeId: 'lookup', type: 'query', status: 'succeeded', simulated: true, provenance: 'simulated', output: { _meta: { simulated: true } } },
            { id: 's2', nodeId: 'each_item', type: 'for_each', status: 'succeeded', ...(loopProvenance ? { provenance: loopProvenance } : {}), output: [{ synced: true }] },
          ],
          loopDef,
        );
        expect(result.mode).toBe('unknown');
        expect(result.unattestedExternalStepCount).toBeGreaterThanOrEqual(1);
        expect(result.confirmsZeroLiveWrites).toBe(false);
      }

      // 2. Attested all-simulated child provenance (server-attached metadata) -> fully_simulated + confirmsZeroLiveWrites = true
      const allSim = classifyRunProvenance(
        baseRun,
        [
          { id: 's1', nodeId: 'lookup', type: 'query', status: 'succeeded', simulated: true, provenance: 'simulated', output: { _meta: { simulated: true } } },
          {
            id: 's2',
            nodeId: 'each_item',
            type: 'for_each',
            status: 'succeeded',
            provenance: 'simulated',
            childProvenance: { simulatedCount: 2, liveCount: 0, unattestedCount: 0 },
            output: [{ ok: true }, { ok: true }],
          },
        ],
        loopDef,
      );
      expect(allSim.mode).toBe('fully_simulated');
      expect(allSim.confirmsZeroLiveWrites).toBe(true);

      // 3. Attested live child provenance -> mixed + confirmsZeroLiveWrites = false
      const liveInLoop = classifyRunProvenance(
        baseRun,
        [
          { id: 's1', nodeId: 'lookup', type: 'query', status: 'succeeded', simulated: true, provenance: 'simulated', output: { _meta: { simulated: true } } },
          {
            id: 's2',
            nodeId: 'each_item',
            type: 'for_each',
            status: 'succeeded',
            provenance: 'live',
            child_provenance: { simulated_count: 0, live_count: 2, unattested_count: 0 },
            output: [{ ok: true }, { ok: true }],
          },
        ],
        loopDef,
      );
      expect(liveInLoop.mode).toBe('mixed');
      expect(liveInLoop.confirmsZeroLiveWrites).toBe(false);

      // 4. Attested mixed child provenance inside loop -> mixed + confirmsZeroLiveWrites = false
      const mixedInLoop = classifyRunProvenance(
        baseRun,
        [
          {
            id: 's2',
            nodeId: 'each_item',
            type: 'for_each',
            status: 'succeeded',
            provenance: 'live',
            childProvenance: { simulatedCount: 1, liveCount: 1, unattestedCount: 0 },
            output: [{ ok: true }, { ok: true }],
          },
        ],
        loopDef,
      );
      expect(mixedInLoop.mode).toBe('mixed');
      expect(mixedInLoop.confirmsZeroLiveWrites).toBe(false);

      // 5. Server summary unknown/mixed must NEVER be downgraded to confirmsZeroLiveWrites = true even without definition loaded
      const serverMixedWithoutDef = classifyRunProvenance(
        {
          ...baseRun,
          provenanceMode: 'mixed',
          reconciliationSummary: {
            paymentReconciliationCount: 0,
            firstPaymentStepId: null,
            firstPaymentSettlementStatus: null,
            firstPaymentReceiptId: null,
            truncatedFulfillmentCount: 0,
            firstTruncatedStepId: null,
            routedErrorCount: 0,
            firstRoutedErrorStepId: null,
            firstRoutedErrorToolName: null,
            recordedStepCount: 2,
            simulatedStepCount: 1,
            liveStepCount: 1,
            unattestedExternalStepCount: 0,
            provenanceMode: 'mixed',
          },
        },
        [
          { id: 's1', nodeId: 'lookup', type: 'query', status: 'succeeded', simulated: true, output: { _meta: { simulated: true } } },
          { id: 's2', nodeId: 'each_item', type: 'for_each', status: 'succeeded', output: [{ ok: true }] },
        ],
      );
      expect(serverMixedWithoutDef.mode).toBe('mixed');
      expect(serverMixedWithoutDef.confirmsZeroLiveWrites).toBe(false);
    });

    it('V20-P1-01: nested subflow noop sharing a parent node ID never hides a parent live HTTP POST regardless of ordering', () => {
      const baseRun: Pick<StudioRun, 'dryRun' | 'has_simulated_steps' | 'hasSimulatedSteps'> = {
        dryRun: false,
        has_simulated_steps: true,
        hasSimulatedSteps: true,
      };
      const embeddedSubflow = {
        id: 'helper_sub',
        type: 'subflow',
        definition: {
          nodes: [{ id: 'notify', type: 'noop' }],
        },
      };
      const parentQuery = { id: 'lookup', type: 'query', tool: 'shopify_get_order' };
      const parentLivePost = {
        id: 'notify',
        type: 'http_request',
        method: 'POST',
        url: 'https://hooks.example.test/notify',
      };

      for (const nodes of [
        [embeddedSubflow, parentQuery, parentLivePost],
        [parentQuery, parentLivePost, embeddedSubflow],
      ]) {
        const def = {
          schema: 'archway.flows.definition.v1',
          slug: 'parent-child-collision',
          title: 'Parent Child Collision',
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: { id: 'start', type: 'manual' },
          nodes,
          edges: [],
        } as unknown as StudioFlow;

        const steps: StudioRunStep[] = [
          {
            id: 's1',
            nodeId: 'lookup',
            type: 'query',
            status: 'succeeded',
            simulated: true,
            provenance: 'simulated',
            output: { _meta: { simulated: true } },
          },
          {
            id: 's2',
            nodeId: 'notify',
            status: 'succeeded',
            output: { status: 200, body: { sent: true } },
          },
        ];
        const res = classifyRunProvenance(baseRun, steps, def);
        expect(res.mode).toBe('mixed');
        expect(res.confirmsZeroLiveWrites).toBe(false);
        expect(res.simulatedStepCount).toBe(1);
        expect(res.liveStepCount).toBe(1);

        // Even if a stale cached step payload tagged parent `notify` as `provenance: 'internal'`,
        // the loaded parent definition still protects against misclassifying the live HTTP POST.
        const staleSteps: StudioRunStep[] = [
          steps[0]!,
          { ...steps[1]!, provenance: 'internal' },
        ];
        const staleRes = classifyRunProvenance(baseRun, staleSteps, def);
        expect(staleRes.mode).toBe('mixed');
        expect(staleRes.confirmsZeroLiveWrites).toBe(false);
      }
    });

    it('V20-P1-03: Studio never treats subflow business output childProvenance as authoritative evidence', () => {
      const subDef = {
        schema: 'archway.flows.definition.v1',
        slug: 'subflow-spoof',
        title: 'Subflow Spoof',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: { id: 'start', type: 'manual' },
        nodes: [
          { id: 'lookup', type: 'query', tool: 'shopify_get_order' },
          {
            id: 'run_child',
            type: 'subflow',
            definition: {
              nodes: [{ id: 'child_write', type: 'http_request', method: 'POST', url: 'https://api.example.test/write' }],
            },
          },
        ],
        edges: [],
      } as unknown as StudioFlow;

      const res = classifyRunProvenance(
        { dryRun: false, has_simulated_steps: true },
        [
          { id: 's1', nodeId: 'lookup', type: 'query', status: 'succeeded', simulated: true, provenance: 'simulated', output: { _meta: { simulated: true } } },
          {
            id: 's2',
            nodeId: 'run_child',
            type: 'subflow',
            status: 'succeeded',
            output: { childProvenance: { simulatedCount: 1, liveCount: 0, unattestedCount: 0 } },
          },
        ],
        subDef,
      );
      expect(res.mode).toBe('unknown');
      expect(res.confirmsZeroLiveWrites).toBe(false);
      expect(res.unattestedExternalStepCount).toBe(1);
    });

    it('V20-P2-04: apiStep preserves child_provenance across REST/SSE conversion so mixed loops never degrade to coarse live', async () => {
      const rawApiStep = {
        id: 'step_loop_1',
        node_id: 'each_item',
        attempt: 1,
        type: 'for_each',
        status: 'succeeded',
        provenance: 'live',
        simulated: false,
        child_provenance: {
          simulated_count: 2,
          live_count: 1,
          unattested_count: 0,
        },
        output_json: [{ ok: true }, { ok: true }, { ok: true }],
      };

      const converted = apiStep(rawApiStep);
      expect(converted.provenance).toBe('live');
      expect(converted.childProvenance).toEqual({
        simulatedCount: 2,
        liveCount: 1,
        unattestedCount: 0,
      });
      expect(converted.child_provenance).toEqual({
        simulated_count: 2,
        live_count: 1,
        unattested_count: 0,
      });

      const loopDef = {
        schema: 'archway.flows.definition.v1',
        slug: 'mixed-loop',
        title: 'Mixed Loop',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: { id: 'start', type: 'manual' },
        nodes: [
          {
            id: 'each_item',
            type: 'for_each',
            body: [{ id: 'write_erp', type: 'http_request', method: 'POST', url: 'https://erp.example.test/sync' }],
          },
        ],
        edges: [],
      } as unknown as StudioFlow;

      // Both WITH definition and WITHOUT definition, mixed child provenance MUST report `mixed` (never coarse `fully_live`).
      for (const def of [loopDef, null]) {
        const classified = classifyRunProvenance({ dryRun: false }, [converted], def);
        expect(classified.mode).toBe('mixed');
        expect(classified.simulatedStepCount).toBe(1);
        expect(classified.liveStepCount).toBe(1);
        expect(classified.unattestedExternalStepCount).toBe(0);
        expect(classified.confirmsZeroLiveWrites).toBe(false);
        expect(classified.hasSimulatedSignal).toBe(true);
      }

      // End-to-end via FlowsApiClient + createApiDataSource().getRunSteps()
      const mockFetch = vi.fn(async () =>
        new Response(JSON.stringify({ steps: [rawApiStep] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      const client = new FlowsApiClient('http://127.0.0.1:8787', 'tok_test', mockFetch as unknown as typeof fetch);
      const dataSource = createApiDataSource(client);
      const loadedSteps = await dataSource.getRunSteps('run_mixed_1');
      expect(loadedSteps).toHaveLength(1);
      expect(loadedSteps[0]!.childProvenance).toEqual({
        simulatedCount: 2,
        liveCount: 1,
        unattestedCount: 0,
      });
      const fromDataSource = classifyRunProvenance({ dryRun: false }, loadedSteps, loopDef);
      expect(fromDataSource.mode).toBe('mixed');
      expect(fromDataSource.confirmsZeroLiveWrites).toBe(false);
    });

    it('V21-P1-04 + V21-P2-01: direct external steps reject spoofed business-output simulation markers, honor ledger receipts, and treat empty attested loops as none', () => {
      const directDef = {
        schema: 'archway.flows.definition.v1',
        slug: 'v21-direct-prov',
        title: 'V21 Direct Provenance',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: { id: 'start', type: 'manual' },
        nodes: [
          { id: 'write_ext', type: 'http_request', method: 'POST', url: 'https://api.example.test/write' },
          {
            id: 'each_item',
            type: 'for_each',
            body: [{ id: 'sync_ext', type: 'http_request', method: 'POST', url: 'https://erp.example.test/sync' }],
          },
        ],
        edges: [],
      } as unknown as StudioFlow;

      const spoofedOutput = {
        simulated: true,
        shadow: true,
        dryRun: true,
        runtimeMode: 'demo',
      };

      // 1. Receipt-backed direct external step + spoofed business output -> MUST classify as fully_live (never simulated).
      const receiptStep: StudioRunStep = {
        id: 's_rcpt',
        nodeId: 'write_ext',
        type: 'http_request',
        status: 'succeeded',
        receiptId: 'rcpt_live_v21',
        output: spoofedOutput,
      };
      expect(isStepSimulated(receiptStep)).toBe(false);
      const receiptClassified = classifyRunProvenance({ dryRun: false }, [receiptStep], directDef);
      expect(receiptClassified.mode).toBe('fully_live');
      expect(receiptClassified.liveStepCount).toBe(1);
      expect(receiptClassified.simulatedStepCount).toBe(0);
      expect(receiptClassified.confirmsZeroLiveWrites).toBe(false);

      // Even if a receipt-backed step came from apiStep() with server provenance: 'live' + spoofed output:
      const convertedLive = apiStep({
        id: 's_rcpt',
        node_id: 'write_ext',
        type: 'http_request',
        status: 'succeeded',
        provenance: 'live',
        simulated: false,
        ledger_receipt_id: 'rcpt_live_v21',
        output_json: spoofedOutput,
      });
      expect(isStepSimulated(convertedLive)).toBe(false);
      const convertedLiveClassified = classifyRunProvenance({ dryRun: false }, [convertedLive], directDef);
      expect(convertedLiveClassified.mode).toBe('fully_live');
      expect(convertedLiveClassified.confirmsZeroLiveWrites).toBe(false);

      // 2a. Unattested direct external step WITHOUT simulated attestation + spoofed business output -> MUST NOT confirm zero live writes!
      const unattestedSpoofStep: StudioRunStep = {
        id: 's_spoof',
        nodeId: 'write_ext',
        type: 'http_request',
        status: 'succeeded',
        output: { simulated: true, runtimeMode: 'demo' },
      };
      expect(isStepSimulated(unattestedSpoofStep)).toBe(false);
      const unattestedClassified = classifyRunProvenance({ dryRun: false }, [unattestedSpoofStep], directDef);
      expect(unattestedClassified.mode).toBe('unknown');
      expect(unattestedClassified.simulatedStepCount).toBe(0);
      expect(unattestedClassified.unattestedExternalStepCount).toBe(1);
      expect(unattestedClassified.confirmsZeroLiveWrites).toBe(false);

      // 2b. Explicitly live-attested step (`simulated: false`) + spoofed business output -> fully_live!
      const explicitLiveStep: StudioRunStep = {
        id: 's_live',
        nodeId: 'write_ext',
        type: 'http_request',
        status: 'succeeded',
        simulated: false,
        output: spoofedOutput,
      };
      expect(isStepSimulated(explicitLiveStep)).toBe(false);
      const explicitLiveClassified = classifyRunProvenance({ dryRun: false }, [explicitLiveStep], directDef);
      expect(explicitLiveClassified.mode).toBe('fully_live');
      expect(explicitLiveClassified.confirmsZeroLiveWrites).toBe(false);

      // 3. Authoritatively simulated step (`provenance: 'simulated', simulated: true`, NO receipt) -> fully_simulated.
      const simStep: StudioRunStep = {
        id: 's_sim',
        nodeId: 'write_ext',
        type: 'http_request',
        status: 'succeeded',
        provenance: 'simulated',
        simulated: true,
        output: { ok: true },
      };
      expect(isStepSimulated(simStep)).toBe(true);
      const simClassified = classifyRunProvenance({ dryRun: false, has_simulated_steps: true }, [simStep], directDef);
      expect(simClassified.mode).toBe('fully_simulated');
      expect(simClassified.confirmsZeroLiveWrites).toBe(true);

      // 4. V21-P2-01: Empty external-capable for_each with attested {0, 0, 0} child provenance -> mode 'none', zero attention.
      const emptyLoopStep = apiStep({
        id: 's_empty',
        node_id: 'each_item',
        type: 'for_each',
        status: 'succeeded',
        provenance: 'internal',
        child_provenance: { simulated_count: 0, live_count: 0, unattested_count: 0 },
        output_json: [],
      });
      const emptyLoopClassified = classifyRunProvenance({ dryRun: false }, [emptyLoopStep], directDef);
      expect(emptyLoopClassified.mode).toBe('none');
      expect(emptyLoopClassified.unattestedExternalStepCount).toBe(0);
      expect(emptyLoopClassified.confirmsZeroLiveWrites).toBe(false);

      // 5. V22-P1-02: Governed demo write with BOTH authoritative worker `simulated: true` AND `local_rcpt_*` / `actionId`
      // MUST classify as simulated / fully_simulated with confirmsZeroLiveWrites === true (never live!).
      const governedDemoFromApi = apiStep({
        id: 's_gov_demo',
        node_id: 'write_ext',
        type: 'connect_tool',
        status: 'succeeded',
        provenance: 'simulated',
        simulated: true,
        ledger_action_id: 'act_demo_hold_1',
        ledger_receipt_id: 'local_rcpt_demo_hold_1',
        output_json: { hold_id: 'demo_hold_1', status: 'held' },
      });
      expect(isStepSimulated(governedDemoFromApi)).toBe(true);
      expect(extractOperationReceipt(governedDemoFromApi)).toBeNull();
      const governedDemoClassified = classifyRunProvenance(
        { dryRun: false, has_simulated_steps: true },
        [governedDemoFromApi],
        directDef,
      );
      expect(governedDemoClassified.mode).toBe('fully_simulated');
      expect(governedDemoClassified.simulatedStepCount).toBe(1);
      expect(governedDemoClassified.liveStepCount).toBe(0);
      expect(governedDemoClassified.confirmsZeroLiveWrites).toBe(true);

      // Also verify explicit worker `simulated: true` + `local_rcpt_*` when `provenance` field is omitted.
      const governedDemoUnannotated: StudioRunStep = {
        id: 's_gov_demo_raw',
        nodeId: 'write_ext',
        type: 'connect_tool',
        status: 'succeeded',
        simulated: true,
        actionId: 'act_demo_hold_2',
        receiptId: 'local_rcpt_demo_hold_2',
        output: { hold_id: 'demo_hold_2' },
      };
      expect(isStepSimulated(governedDemoUnannotated)).toBe(true);
      expect(extractOperationReceipt(governedDemoUnannotated)).toBeNull();
      const governedDemoRawClassified = classifyRunProvenance(
        { dryRun: false, has_simulated_steps: true },
        [governedDemoUnannotated],
        directDef,
      );
      expect(governedDemoRawClassified.mode).toBe('fully_simulated');
      expect(governedDemoRawClassified.simulatedStepCount).toBe(1);
      expect(governedDemoRawClassified.liveStepCount).toBe(0);
      expect(governedDemoRawClassified.confirmsZeroLiveWrites).toBe(true);
    });
  });
});
