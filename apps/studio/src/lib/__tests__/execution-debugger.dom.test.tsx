import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunsPage } from '../../app/_components/RunsPage';
import { RunInspector } from '../../components/RunInspector';
import { createApiDataSource, FlowsApiClient } from '../api-client';
import { StudioSessionContext } from '../studio-session';
import type { Wave5cClient } from '../wave5c-api';
import type { StudioDataSource, StudioFlow, StudioFlowVersion, StudioRun, StudioRunStep } from '../types';

vi.mock('next/navigation', () => ({
  usePathname: () => '/runs',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let active: { root: Root; host: HTMLElement } | null = null;

afterEach(async () => {
  if (active) {
    const current = active;
    active = null;
    await act(async () => current.root.unmount());
    current.host.remove();
  }
  vi.restoreAllMocks();
});

async function mount(element: ReactElement): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  active = { root, host };
  await act(async () => {
    root.render(element);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return host;
}

describe('ExecutionDebuggerPanel in RunInspector', () => {
  it('toggles the visual step debugger, selects steps, shows pinned version mismatch, receipts, and Input vs Output JsonTreeDiff', async () => {
    const pinnedFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'capture-flow',
      title: 'High-risk capture',
      trigger: { id: 'on_order', type: 'webhook', title: 'Order webhook' },
      nodes: [
        { id: 'check_risk', type: 'branch', title: 'High risk check' },
        {
          id: 'notify_slack',
          type: 'connect_tool',
          title: 'Alert Slack',
          tool: 'slack_post_message',
          onError: { strategy: 'route' },
        },
        {
          id: 'approve_capture',
          type: 'approval',
          title: 'Approve payment capture',
          ledgerAction: 'shopify.payment.capture',
          risk: 'high',
          expiresInSec: 3600,
        },
        {
          id: 'capture_payment',
          type: 'connect_tool',
          title: 'Capture payment',
          tool: 'shopify_capture_payment',
        },
        { id: 'skip_low_risk', type: 'noop', title: 'Skip low risk' },
      ],
      edges: [
        { from: 'on_order', port: 'out', to: 'check_risk' },
        { from: 'check_risk', port: 'true', to: 'notify_slack' },
        { from: 'check_risk', port: 'false', to: 'skip_low_risk' },
        { from: 'notify_slack', port: 'out', to: 'approve_capture' },
        { from: 'notify_slack', port: 'error', to: 'approve_capture' },
        { from: 'approve_capture', port: 'approved', to: 'capture_payment' },
      ],
    };

    const pinnedVersion: StudioFlowVersion = {
      id: 'fv_2',
      version: 2,
      createdAt: '2026-12-20T00:00:00Z',
      contentSha256: 'sha256_v2',
      definition: pinnedFlow,
      published: false,
    };

    const run: StudioRun = {
      id: 'run_dbg_1',
      flowSlug: 'capture-flow',
      flowTitle: 'High-risk capture',
      flowVersionId: 'fv_2',
      status: 'succeeded',
      startedAt: '2026-12-27T12:00:00Z',
      durationMs: 250,
    };

    const steps: StudioRunStep[] = [
      {
        nodeId: 'check_risk',
        status: 'succeeded',
        durationMs: 0,
        input: { risk_score: 0, amount_cents: 80000 },
        output: { result: true, risk_score: 92 },
      },
      {
        nodeId: 'notify_slack',
        status: 'failed',
        error: 'CONNECT_TRANSPORT',
        durationMs: 45,
        input: { channel: '#ops-orders' },
      },
      {
        nodeId: 'approve_capture',
        type: 'approval',
        status: 'succeeded',
        actionId: 'act_warrant_9',
        durationMs: 12,
        input: { amount_cents: 80000, currency: 'USD' },
        output: {
          decision: 'approved',
          approvedBy: 'cfo@merchant.example',
          warrant: {
            actionId: 'act_warrant_9',
            warrantId: 'war_9',
            signer: 'ledger-key-9',
            expiresAt: '2026-12-27T13:00:00Z',
            amountCents: 80000,
            currency: 'USD',
          },
        },
      },
      {
        nodeId: 'capture_payment',
        type: 'connect_tool',
        toolName: 'shopify_capture_payment',
        status: 'succeeded',
        durationMs: 193,
        input: { amount: '800.00', currency: 'USD' },
        output: {
          order_id: '5091',
          transaction_id: 'tx_5091',
          status: 'success',
          captured: true,
        },
      },
    ];

    const onNodeChange = vi.fn();
    const dataSource: StudioDataSource = {
      listFlowSummaries: async () => [
        { slug: 'capture-flow', title: 'High-risk capture', status: 'active', activeVersionNum: 4 },
      ],
      listFlows: async () => [pinnedFlow],
      getFlow: async () => pinnedFlow,
      listVersions: async () => [pinnedVersion],
      saveDraft: async flow => flow,
      publishFlow: async () => {},
      listRuns: async () => [run],
      getRun: async () => run,
      getRunSteps: async () => steps,
      replayRun: async () => ({}),
      simulateFlow: async () => run,
      listExtensions: async () => [],
    };

    const host = await mount(
      <RunInspector
        dataSource={dataSource}
        flowSlug="capture-flow"
        runId="run_dbg_1"
        actionLedgerUrl="https://ledger.example.test"
        onRunChange={vi.fn()}
        onNodeChange={onNodeChange}
      />,
    );

    // Pinned version mismatch badge appears in run summary even before opening debugger
    expect(host.querySelector('.studio-version-mismatch-badge')?.textContent).toContain('Pinned · v4 live');

    // Toggle Step debugger open
    const toggleBtn = Array.from(host.querySelectorAll('button')).find(
      btn => btn.textContent?.trim() === 'Step debugger',
    );
    expect(toggleBtn).toBeDefined();
    await act(async () => {
      toggleBtn!.click();
    });

    const panel = host.querySelector('[data-execution-debugger="open"]');
    expect(panel).not.toBeNull();
    expect(panel?.querySelector('[data-version-mismatch="true"]')?.textContent).toContain('Pinned v2 (v4 live)');

    // Timeline shows Branch taken, Error routed, and Not taken badges
    expect(panel?.querySelector('[data-debugger-step="check_risk"]')?.getAttribute('data-routing-outcome')).toBe(
      'branch_taken',
    );
    expect(panel?.querySelector('[data-debugger-step="notify_slack"]')?.getAttribute('data-routing-outcome')).toBe(
      'error_routed',
    );
    expect(panel?.querySelector('[data-debugger-step="skip_low_risk"]')?.getAttribute('data-routing-outcome')).toBe(
      'not_taken',
    );

    // Select approval step and inspect warrant receipt
    const approvalBtn = panel?.querySelector<HTMLButtonElement>('[data-debugger-step="approve_capture"]');
    expect(approvalBtn).not.toBeNull();
    await act(async () => {
      approvalBtn!.click();
    });
    expect(onNodeChange).toHaveBeenCalledWith('approve_capture');
    const receipt = panel?.querySelector('[data-approval-receipt="approved"]');
    expect(receipt).not.toBeNull();
    expect(receipt?.textContent).toContain('act_warrant_9');
    expect(receipt?.textContent).toContain('war_9');
    expect(receipt?.textContent).toContain('cfo@merchant.example');
    expect(receipt?.textContent).toContain('ledger-key-9');
    expect(receipt?.textContent).toContain('$800.00');

    // Select branch step with 0 ms duration and switch to Input vs output diff (JsonTreeDiff)
    const branchBtn = panel?.querySelector<HTMLButtonElement>('[data-debugger-step="check_risk"]');
    await act(async () => {
      branchBtn!.click();
    });
    expect(branchBtn?.textContent).toContain('0 ms');

    const diffBtn = Array.from(panel!.querySelectorAll('button')).find(
      btn => btn.textContent?.trim() === 'Input vs output diff',
    );
    expect(diffBtn).toBeDefined();
    await act(async () => {
      diffBtn!.click();
    });
    const diffTree = panel?.querySelector('[role="tree"]');
    expect(diffTree).not.toBeNull();
    expect(diffTree?.textContent).toContain('risk_score');
    expect(diffTree?.textContent).toContain('0');
    expect(diffTree?.textContent).toContain('92');

    // Select failed step with missing output and verify missing output stays explicit
    const slackBtn = panel?.querySelector<HTMLButtonElement>('[data-debugger-step="notify_slack"]');
    await act(async () => {
      slackBtn!.click();
    });
    const snapshotBtn = Array.from(panel!.querySelectorAll('button')).find(
      btn => btn.textContent?.trim() === 'Snapshot',
    );
    await act(async () => {
      snapshotBtn!.click();
    });
    expect(panel?.querySelector('[data-io-side="output"]')?.getAttribute('data-io-state')).toBe('missing');
    expect(panel?.querySelector('[data-io-side="output"]')?.textContent).toContain('No output recorded');
  });
});

describe('ReconciliationQueueBanner on RunsPage', () => {
  function makeDataSource(runs: StudioRun[], stepsByRunId: Record<string, StudioRunStep[]> = {}): StudioDataSource {
    return {
      listFlowSummaries: async () => [
        { slug: 'high-risk-capture', title: 'High-risk capture', status: 'active' },
        { slug: 'high-value-hold', title: 'High-value hold', status: 'active' },
      ],
      listFlows: async () => [],
      getFlow: async () => {
        throw new Error('unused');
      },
      saveDraft: async flow => flow,
      publishFlow: async () => {},
      listRuns: async () => runs,
      getRun: async id => runs.find(r => r.id === id)!,
      getRunSteps: async id => stepsByRunId[id] ?? [],
      replayRun: async () => ({}),
      simulateFlow: async () => runs[0]!,
      listExtensions: async () => [],
    };
  }

  it('hides the reconciliation queue completely when all loaded runs are healthy', async () => {
    const ds = makeDataSource([
      {
        id: 'run_ok_1',
        flowSlug: 'high-value-hold',
        flowTitle: 'High-value hold',
        status: 'succeeded',
        has_simulated_steps: false,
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
        startedAt: '2026-12-27T12:00:00Z',
      },
    ]);

    const host = await mount(
      <StudioSessionContext.Provider
        value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
      >
        <RunsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    expect(host.querySelector('[data-reconciliation-queue="active"]')).toBeNull();
    expect(host.querySelector('[data-reconciliation-queue="incomplete"]')).toBeNull();
    expect(host.querySelectorAll('li.runs-item')).toHaveLength(1);
  });

  it('surfaces a succeeded unresolved payment capture run IMMEDIATELY on /runs from real GET /v1/runs response shape with zero prepopulated steps', async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/flows')) {
        return new Response(
          JSON.stringify({
            flows: [{ slug: 'high-risk-capture', title: 'High-risk capture', status: 'active' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs') && !url.includes('/steps')) {
        return new Response(
          JSON.stringify({
            runs: [
              {
                id: 'run_real_api_payment_1',
                flow_slug: 'high-risk-capture',
                flow_title: 'High-risk capture',
                status: 'succeeded',
                started_at: '2027-01-15T12:00:00.000Z',
                finished_at: '2027-01-15T12:00:02.000Z',
                awaiting_approval: false,
                pending_action_id: null,
                has_simulated_steps: false,
                provenance_mode: 'fully_live',
                reconciliation_summary: {
                  payment_reconciliation_count: 1,
                  first_payment_step_id: 'capture_payment',
                  first_payment_settlement_status: 'reconciliation_required',
                  first_payment_receipt_id: 'gid://shopify/OrderTransaction/999',
                  truncated_fulfillment_count: 0,
                  first_truncated_step_id: null,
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
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const ds = createApiDataSource(new FlowsApiClient({ baseUrl: '/api/flows', fetch: fetchSpy }));
    const host = await mount(
      <StudioSessionContext.Provider
        value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
      >
        <RunsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    // /v1/runs/.../steps was NEVER fetched, yet the succeeded unresolved capture appears immediately
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('/steps'))).toBe(false);
    const banner = host.querySelector('[data-reconciliation-queue="active"]');
    expect(banner).not.toBeNull();
    expect(banner?.querySelector('[data-reconciliation-chip="capture_reconciliation"]')?.textContent).toContain('(1)');
    expect(banner?.textContent).toContain('gid://shopify/OrderTransaction/999');
    expect(banner?.textContent).toContain('reconciliation_required');
    const jumpLink = banner?.querySelector<HTMLAnchorElement>(
      '[data-reconciliation-item="capture_reconciliation"] a.studio-reconciliation-jump',
    );
    expect(jumpLink?.getAttribute('href')).toBe(
      '/flows/high-risk-capture?tab=runs&run=run_real_api_payment_1&node=capture_payment',
    );
  });

  it('shows an explicit incomplete reconciliation notice when summary evidence is missing rather than hiding as healthy', async () => {
    const ds = makeDataSource([
      {
        id: 'run_missing_summary_1',
        flowSlug: 'high-value-hold',
        flowTitle: 'High-value hold',
        status: 'succeeded',
        startedAt: '2026-12-27T12:00:00Z',
      },
    ]);

    const host = await mount(
      <StudioSessionContext.Provider
        value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
      >
        <RunsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    const incompleteBanner = host.querySelector('[data-reconciliation-queue="incomplete"]');
    expect(incompleteBanner).not.toBeNull();
    expect(incompleteBanner?.textContent).toContain('Reconciliation status incomplete');
  });

  it('never emits a blanket zero-write claim for a mixed live+demo run on RunsPage or RunInspector', async () => {
    const mixedRun: StudioRun = {
      id: 'run_mixed_dom_1',
      flowSlug: 'high-value-hold',
      flowTitle: 'High-value hold',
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
      startedAt: '2026-12-27T12:12:00Z',
    };
    const mixedSteps: StudioRunStep[] = [
      {
        nodeId: 'hold_order',
        type: 'connect_tool',
        status: 'succeeded',
        simulated: true,
        output: { _meta: { simulated: true }, hold_id: 'sim_1' },
      },
      {
        nodeId: 'tag_order',
        type: 'connect_tool',
        status: 'succeeded',
        simulated: false,
        output: { order_id: '5001', tagged: true },
      },
    ];

    const ds = makeDataSource([mixedRun], { run_mixed_dom_1: mixedSteps });
    const runsHost = await mount(
      <StudioSessionContext.Provider
        value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
      >
        <RunsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    const banner = runsHost.querySelector('[data-reconciliation-queue="active"]');
    expect(banner).not.toBeNull();
    expect(banner?.querySelector('[data-reconciliation-chip="mixed_provenance_run"]')).not.toBeNull();
    expect(banner?.querySelector('[data-reconciliation-chip="simulated_demo_run"]')).toBeNull();
    expect(runsHost.textContent?.toLowerCase()).not.toContain('no live external write');
    expect(runsHost.textContent?.toLowerCase()).not.toContain('zero live external write');
    expect(runsHost.querySelector('li.runs-item[data-run-provenance="mixed"]')).not.toBeNull();
    expect(runsHost.textContent).toContain('operation receipt');

    // Also verify RunInspector + ExecutionDebuggerPanel on the same mixed run
    await act(async () => active!.root.unmount());
    active!.host.remove();
    active = null;

    const inspectorHost = await mount(
      <RunInspector
        dataSource={ds}
        flowSlug="high-value-hold"
        runId="run_mixed_dom_1"
        defaultDebuggerOpen
        onRunChange={vi.fn()}
        onNodeChange={vi.fn()}
      />,
    );

    expect(inspectorHost.querySelector('[data-run-provenance="mixed"]')).not.toBeNull();
    expect(inspectorHost.querySelector('[data-debugger-provenance-warning="mixed"]')).not.toBeNull();
    expect(inspectorHost.textContent).toContain('Mixed (Live + Simulated)');
    expect(inspectorHost.textContent?.toLowerCase()).not.toContain('no live external write');
    expect(inspectorHost.textContent?.toLowerCase()).not.toContain('zero live external write');
  });

  it('filters runs via 1-click reconciliation chips and links directly to focusStepId in RunInspector', async () => {
    const runs: StudioRun[] = [
      {
        id: 'run_cap_1',
        flowSlug: 'high-risk-capture',
        flowTitle: 'High-risk capture',
        status: 'succeeded',
        startedAt: '2026-12-27T12:15:00Z',
        steps: [
          {
            nodeId: 'capture_payment',
            type: 'connect_tool',
            status: 'succeeded',
            output: {
              order_number: '#5095',
              status: 'reconciliation_required',
              captured: false,
              amount: '20.00',
              currency: 'CAD',
            },
          },
        ],
      },
      {
        id: 'run_wait_1',
        flowSlug: 'high-value-hold',
        flowTitle: 'High-value hold',
        status: 'running',
        awaitingApproval: true,
        pendingActionId: 'act_88',
        startedAt: '2026-12-27T12:10:00Z',
        steps: [
          { nodeId: 'approve_hold', type: 'approval', status: 'waiting_approval', actionId: 'act_88' },
        ],
      },
      {
        id: 'run_sim_1',
        flowSlug: 'high-value-hold',
        flowTitle: 'High-value hold',
        status: 'succeeded',
        has_simulated_steps: true,
        provenanceMode: 'fully_simulated',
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
          simulatedStepCount: 1,
          liveStepCount: 0,
          unattestedExternalStepCount: 0,
          provenanceMode: 'fully_simulated',
        },
        startedAt: '2026-12-27T12:05:00Z',
      },
      {
        id: 'run_clean_1',
        flowSlug: 'high-value-hold',
        flowTitle: 'High-value hold',
        status: 'succeeded',
        has_simulated_steps: false,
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
        startedAt: '2026-12-27T12:00:00Z',
      },
    ];

    const ds = makeDataSource(runs, {
      run_cap_1: runs[0]!.steps!,
      run_wait_1: runs[1]!.steps!,
    });

    const host = await mount(
      <StudioSessionContext.Provider
        value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
      >
        <RunsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    const banner = host.querySelector('[data-reconciliation-queue="active"]');
    expect(banner).not.toBeNull();
    expect(host.querySelectorAll('li.runs-item')).toHaveLength(4);

    // Category filter chips show exact counts
    const reconciliationChip = banner?.querySelector<HTMLButtonElement>('[data-reconciliation-chip="capture_reconciliation"]');
    const approvalChip = banner?.querySelector<HTMLButtonElement>('[data-reconciliation-chip="approval_attention"]');
    const simulatedChip = banner?.querySelector<HTMLButtonElement>('[data-reconciliation-chip="simulated_demo_run"]');
    expect(reconciliationChip?.textContent).toContain('Needs reconciliation');
    expect(reconciliationChip?.textContent).toContain('(1)');
    expect(approvalChip?.textContent).toContain('Waiting approval');
    expect(approvalChip?.textContent).toContain('(1)');
    expect(simulatedChip?.textContent).toContain('Simulated');
    expect(simulatedChip?.textContent).toContain('(1)');

    // Direct jump link targets the exact focusStepId in RunInspector
    const jumpLink = banner?.querySelector<HTMLAnchorElement>(
      '[data-reconciliation-item="capture_reconciliation"] a.studio-reconciliation-jump',
    );
    expect(jumpLink?.getAttribute('href')).toBe(
      '/flows/high-risk-capture?tab=runs&run=run_cap_1&node=capture_payment',
    );

    // 1-click filtering narrows the runs list to only the matching run
    await act(async () => {
      reconciliationChip!.click();
    });
    expect(reconciliationChip?.getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelectorAll('li.runs-item')).toHaveLength(1);
    expect(host.querySelector('li.runs-item')?.textContent).toContain('High-risk capture');

    // Clicking the active chip again clears the filter and restores all 4 runs
    await act(async () => {
      reconciliationChip!.click();
    });
    expect(reconciliationChip?.getAttribute('aria-pressed')).toBe('false');
    expect(host.querySelectorAll('li.runs-item')).toHaveLength(4);
  });

  it('surfaces succeeded expired approval and unrouted manual-review runs immediately from real GET /v1/runs without /steps and never blames truncation for unrouted orders', async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/flows')) {
        return new Response(
          JSON.stringify({
            flows: [{ slug: 'high-value-hold', title: 'High-value hold', status: 'active' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs/reconciliation')) {
        return new Response(
          JSON.stringify({
            runs: [],
            include_resolved: false,
            priority: 'financial',
            has_more: false,
            scan_truncated: false,
            next_cursor: null,
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      }
      if (url.includes('/v1/runs') && !url.includes('/steps')) {
        return new Response(
          JSON.stringify({
            runs: [
              {
                id: 'run_real_expired_1',
                flow_slug: 'high-value-hold',
                flow_title: 'High-value hold',
                status: 'succeeded',
                started_at: '2027-01-15T12:10:00.000Z',
                finished_at: '2027-01-15T12:10:02.000Z',
                awaiting_approval: false,
                pending_action_id: null,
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
                  expired_approval_count: 1,
                  first_expired_approval_step_id: 'approve_hold',
                  declined_approval_count: 0,
                  first_declined_approval_step_id: null,
                  routed_error_count: 0,
                  first_routed_error_step_id: null,
                  first_routed_error_tool_name: null,
                  recorded_step_count: 2,
                  simulated_step_count: 0,
                  live_step_count: 2,
                  unattested_external_step_count: 0,
                  provenance_mode: 'fully_live',
                  resolved: false,
                  resolved_at: null,
                  resolved_by: null,
                  resolution_note: null,
                },
              },
              {
                id: 'run_real_unrouted_1',
                flow_slug: 'high-value-hold',
                flow_title: 'High-value hold',
                status: 'succeeded',
                started_at: '2027-01-15T12:05:00.000Z',
                finished_at: '2027-01-15T12:05:02.000Z',
                awaiting_approval: false,
                pending_action_id: null,
                has_simulated_steps: false,
                provenance_mode: 'fully_live',
                reconciliation_summary: {
                  payment_reconciliation_count: 0,
                  first_payment_step_id: null,
                  first_payment_settlement_status: null,
                  first_payment_receipt_id: null,
                  truncated_fulfillment_count: 0,
                  first_truncated_step_id: null,
                  manual_review_routing_count: 1,
                  first_manual_review_routing_step_id: 'tag_unrouted_high_value_review',
                  expired_approval_count: 0,
                  first_expired_approval_step_id: null,
                  declined_approval_count: 0,
                  first_declined_approval_step_id: null,
                  routed_error_count: 0,
                  first_routed_error_step_id: null,
                  first_routed_error_tool_name: null,
                  recorded_step_count: 2,
                  simulated_step_count: 0,
                  live_step_count: 2,
                  unattested_external_step_count: 0,
                  provenance_mode: 'fully_live',
                  resolved: false,
                  resolved_at: null,
                  resolved_by: null,
                  resolution_note: null,
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const ds = createApiDataSource(new FlowsApiClient({ baseUrl: '/api/flows', fetch: fetchSpy }));
    const host = await mount(
      <StudioSessionContext.Provider
        value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
      >
        <RunsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('/steps'))).toBe(false);
    const banner = host.querySelector('[data-reconciliation-queue="active"]');
    expect(banner).not.toBeNull();
    expect(banner?.querySelector('[data-reconciliation-chip="approval_attention"]')?.textContent).toContain('(1)');
    expect(banner?.querySelector('[data-reconciliation-item="approval_attention"]')?.textContent).toContain('expired');
    expect(
      banner
        ?.querySelector<HTMLAnchorElement>('[data-reconciliation-item="approval_attention"] a.studio-reconciliation-jump')
        ?.getAttribute('href'),
    ).toBe('/flows/high-value-hold?tab=runs&run=run_real_expired_1&node=approve_hold');

    const unroutedItem = banner?.querySelector('[data-reconciliation-item="truncated_fulfillment"]');
    expect(unroutedItem).not.toBeNull();
    expect(unroutedItem?.textContent).toContain('high-value-routing-manual-review');
    expect(unroutedItem?.textContent).not.toContain('fulfillment_orders_truncated=true');
  });

  it('merges older unresolved runs discovered via GET /v1/runs/reconciliation beyond the 50-run window and resolves them via one-click Mark reconciled with optional note', async () => {
    let resolved = false;
    const resolveBodies: unknown[] = [];

    const olderUnresolvedRun = {
      id: 'run_old_window_capture',
      flow_slug: 'high-risk-capture',
      flow_title: 'High-risk capture',
      status: 'succeeded',
      started_at: '2027-01-10T08:00:00.000Z',
      finished_at: '2027-01-10T08:00:03.000Z',
      awaiting_approval: false,
      pending_action_id: null,
      has_simulated_steps: false,
      provenance_mode: 'fully_live',
      reconciliation_summary: {
        payment_reconciliation_count: 1,
        first_payment_step_id: 'capture_payment',
        first_payment_settlement_status: 'reconciliation_required',
        first_payment_receipt_id: 'gid://shopify/OrderTransaction/55501',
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
        recorded_step_count: 1,
        simulated_step_count: 0,
        live_step_count: 1,
        unattested_external_step_count: 0,
        provenance_mode: 'fully_live',
        resolved: false,
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      },
    };

    const healthyRecentRun = {
      id: 'run_recent_healthy_1',
      flow_slug: 'high-risk-capture',
      flow_title: 'High-risk capture',
      status: 'succeeded',
      started_at: '2027-01-15T12:00:00.000Z',
      finished_at: '2027-01-15T12:00:01.000Z',
      awaiting_approval: false,
      pending_action_id: null,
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
        recorded_step_count: 1,
        simulated_step_count: 0,
        live_step_count: 1,
        unattested_external_step_count: 0,
        provenance_mode: 'fully_live',
        resolved: false,
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      },
    };

    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/flows')) {
        return new Response(
          JSON.stringify({
            flows: [{ slug: 'high-risk-capture', title: 'High-risk capture', status: 'active' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs/run_old_window_capture/reconciliation/resolve') && init?.method === 'POST') {
        resolved = true;
        resolveBodies.push(init.body ? JSON.parse(String(init.body)) : {});
        return new Response(
          JSON.stringify({
            ok: true,
            run_id: 'run_old_window_capture',
            resolved: true,
            resolved_at: '2027-01-15T12:30:00.000Z',
            resolved_by: 'op_admin',
            note: 'Verified in Shopify Admin #55501',
            step_id: 'capture_payment',
            category: 'capture_reconciliation',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs/reconciliation')) {
        return new Response(
          JSON.stringify({
            runs: resolved ? [] : [olderUnresolvedRun],
            include_resolved: false,
            priority: 'financial',
            has_more: false,
            scan_truncated: false,
            next_cursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs')) {
        return new Response(
          JSON.stringify({ runs: [healthyRecentRun] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const ds = createApiDataSource(new FlowsApiClient({ baseUrl: '/api/flows', fetch: fetchSpy }));
    const host = await mount(
      <StudioSessionContext.Provider
        value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
      >
        <RunsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    // Older unresolved run surfaces immediately even though /v1/runs only returned the recent healthy run
    const banner = host.querySelector('[data-reconciliation-queue="active"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('gid://shopify/OrderTransaction/55501');

    // Type optional operator note and click "Mark reconciled"
    const noteInput = banner?.querySelector<HTMLInputElement>(
      '[data-reconciliation-resolve="run_old_window_capture"] input',
    );
    expect(noteInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(noteInput, 'Verified in Shopify Admin #55501');
      noteInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const resolveBtn = banner?.querySelector<HTMLButtonElement>(
      '[data-reconciliation-resolve-btn="run_old_window_capture"]',
    );
    expect(resolveBtn).not.toBeNull();
    await act(async () => {
      resolveBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(resolveBodies).toEqual([
      {
        note: 'Verified in Shopify Admin #55501',
        stepId: 'capture_payment',
        category: 'capture_reconciliation',
      },
    ]);
    // Active reconciliation banner clears once refreshed with resolved state
    expect(host.querySelector('[data-reconciliation-queue="active"]')).toBeNull();
    expect(host.querySelector('.runs-notice')?.textContent).toContain('Run marked reconciled.');
  });

  it('P2-14-02: never swallows GET /v1/runs/reconciliation failures as healthy when 50 healthy recent runs load, renders warning + Retry, and recovers on retry', async () => {
    let failDiscovery = true;
    const fiftyHealthyRuns = Array.from({ length: 50 }, (_, index) => ({
      id: `run_healthy_dom_${String(index + 1).padStart(2, '0')}`,
      flow_slug: 'high-risk-capture',
      flow_title: 'High-risk capture',
      status: 'succeeded',
      started_at: new Date(Date.UTC(2027, 0, 15, 12, 0, 50 - index)).toISOString(),
      finished_at: new Date(Date.UTC(2027, 0, 15, 12, 0, 51 - index)).toISOString(),
      awaiting_approval: false,
      pending_action_id: null,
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
        recorded_step_count: 1,
        simulated_step_count: 0,
        live_step_count: 1,
        unattested_external_step_count: 0,
        provenance_mode: 'fully_live',
        items: [],
        unresolved_items: [],
        resolved_items: [],
        unresolved_count: 0,
        resolved_count: 0,
        resolved: false,
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      },
    }));

    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/flows')) {
        return new Response(
          JSON.stringify({
            flows: [{ slug: 'high-risk-capture', title: 'High-risk capture', status: 'active' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs/reconciliation')) {
        if (failDiscovery) {
          return new Response(JSON.stringify({ ok: false, error: 'upstream_unavailable' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            runs: [],
            include_resolved: false,
            priority: 'financial',
            has_more: false,
            scan_truncated: false,
            next_cursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs')) {
        return new Response(JSON.stringify({ runs: fiftyHealthyRuns }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const ds = createApiDataSource(new FlowsApiClient({ baseUrl: '/api/flows', fetch: fetchSpy }));
    const host = await mount(
      <StudioSessionContext.Provider
        value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
      >
        <RunsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    // All 50 recent healthy runs remain visible
    expect(host.querySelectorAll('li.runs-item')).toHaveLength(50);

    // Banner MUST render the unavailable warning + Retry button (NEVER hidden as healthy!)
    const unavailableBanner = host.querySelector('[data-reconciliation-queue="unavailable"]');
    expect(unavailableBanner).not.toBeNull();
    expect(unavailableBanner?.textContent).toContain('Reconciliation discovery unavailable');
    const retryBtn = unavailableBanner?.querySelector<HTMLButtonElement>('[data-reconciliation-retry="true"]');
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.textContent).toContain('Retry');

    // Recover discovery and click Retry -> now banner hides cleanly as healthy
    failDiscovery = false;
    await act(async () => {
      retryBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector('[data-reconciliation-queue="unavailable"]')).toBeNull();
    expect(host.querySelector('[data-reconciliation-queue="active"]')).toBeNull();
  });

  it('P1-14-01 & P2-14-01/02: sends evidenceDigest when resolving one item without hiding an unrelated capture, and loads additional pages via Load more unresolved runs', async () => {
    let approvalResolved = false;
    const resolveBodies: unknown[] = [];
    const seenReconUrls: string[] = [];

    const dualRunPayload = () => ({
      id: 'run_dual_dom_1',
      flow_slug: 'high-risk-capture',
      flow_title: 'High-risk capture',
      status: 'succeeded',
      started_at: '2027-01-12T10:00:00.000Z',
      finished_at: '2027-01-12T10:00:02.000Z',
      awaiting_approval: false,
      pending_action_id: null,
      has_simulated_steps: false,
      provenance_mode: 'fully_live',
      reconciliation_summary: {
        payment_reconciliation_count: 1,
        first_payment_step_id: 'capture_payment',
        first_payment_settlement_status: 'reconciliation_required',
        first_payment_receipt_id: 'tx_dom_dual_1',
        truncated_fulfillment_count: 0,
        first_truncated_step_id: null,
        manual_review_routing_count: 0,
        first_manual_review_routing_step_id: null,
        expired_approval_count: 0,
        first_expired_approval_step_id: null,
        declined_approval_count: 1,
        first_declined_approval_step_id: 'approve_hold',
        routed_error_count: 0,
        first_routed_error_step_id: null,
        first_routed_error_tool_name: null,
        recorded_step_count: 2,
        simulated_step_count: 0,
        live_step_count: 2,
        unattested_external_step_count: 0,
        provenance_mode: 'fully_live',
        items: [
          {
            issue_key: 'approval_attention:approve_hold:1111222233334444',
            category: 'approval_attention',
            step_id: 'approve_hold',
            node_id: 'approve_hold',
            step_record_id: 's_dom_app',
            ledger_action_id: 'act_dom_1',
            evidence_digest: '1111222233334444',
            detail_kind: 'declined_approval',
            resolved: approvalResolved,
            resolution: approvalResolved
              ? {
                  resolved_at: '2027-01-15T12:00:00.000Z',
                  resolved_by: 'op_admin',
                  note: null,
                }
              : null,
          },
          {
            issue_key: 'capture_reconciliation:capture_payment:5555666677778888',
            category: 'capture_reconciliation',
            step_id: 'capture_payment',
            node_id: 'capture_payment',
            step_record_id: 's_dom_cap',
            ledger_action_id: null,
            evidence_digest: '5555666677778888',
            detail_kind: 'payment_capture',
            settlement_status: 'reconciliation_required',
            receipt_id: 'tx_dom_dual_1',
            resolved: false,
            resolution: null,
          },
        ],
        resolved: false,
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      },
    });

    const page2Run = {
      id: 'run_page2_dom_1',
      flow_slug: 'high-value-hold',
      flow_title: 'High-value hold',
      status: 'succeeded',
      started_at: '2027-01-09T10:00:00.000Z',
      finished_at: '2027-01-09T10:00:02.000Z',
      awaiting_approval: false,
      pending_action_id: null,
      has_simulated_steps: false,
      provenance_mode: 'fully_live',
      reconciliation_summary: {
        payment_reconciliation_count: 0,
        first_payment_step_id: null,
        first_payment_settlement_status: null,
        first_payment_receipt_id: null,
        truncated_fulfillment_count: 1,
        first_truncated_step_id: 'list_fulfillment_orders',
        routed_error_count: 0,
        first_routed_error_step_id: null,
        first_routed_error_tool_name: null,
        recorded_step_count: 1,
        simulated_step_count: 0,
        live_step_count: 1,
        unattested_external_step_count: 0,
        provenance_mode: 'fully_live',
        items: [
          {
            issue_key: 'truncated_fulfillment:list_fulfillment_orders:9999aaaabbbbcccc',
            category: 'truncated_fulfillment',
            step_id: 'list_fulfillment_orders',
            node_id: 'list_fulfillment_orders',
            step_record_id: 's_dom_trunc',
            ledger_action_id: null,
            evidence_digest: '9999aaaabbbbcccc',
            detail_kind: 'truncated_fulfillment',
            resolved: false,
            resolution: null,
          },
        ],
        resolved: false,
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      },
    };

    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/flows')) {
        return new Response(
          JSON.stringify({
            flows: [
              { slug: 'high-risk-capture', title: 'High-risk capture', status: 'active' },
              { slug: 'high-value-hold', title: 'High-value hold', status: 'active' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs/run_dual_dom_1/reconciliation/resolve') && init?.method === 'POST') {
        approvalResolved = true;
        resolveBodies.push(init.body ? JSON.parse(String(init.body)) : {});
        return new Response(
          JSON.stringify({
            ok: true,
            run_id: 'run_dual_dom_1',
            resolved: true,
            already_resolved: false,
            issue_key: 'approval_attention:approve_hold:1111222233334444',
            evidence_digest: '1111222233334444',
            resolved_at: '2027-01-15T12:00:00.000Z',
            resolved_by: 'op_admin',
            note: null,
            step_id: 'approve_hold',
            category: 'approval_attention',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs/reconciliation')) {
        seenReconUrls.push(url);
        if (url.includes('cursor=cur_page_2')) {
          return new Response(
            JSON.stringify({
              runs: [page2Run],
              include_resolved: false,
              priority: 'financial',
              has_more: false,
              scan_truncated: false,
              next_cursor: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            runs: [dualRunPayload()],
            include_resolved: false,
            priority: 'financial',
            has_more: true,
            scan_truncated: false,
            next_cursor: 'cur_page_2',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs')) {
        return new Response(JSON.stringify({ runs: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const ds = createApiDataSource(new FlowsApiClient({ baseUrl: '/api/flows', fetch: fetchSpy }));
    const host = await mount(
      <StudioSessionContext.Provider
        value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
      >
        <RunsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    // Both capture and approval items appear + partial-queue "Load more unresolved runs" button
    expect(host.querySelector('[data-reconciliation-item="capture_reconciliation"]')).not.toBeNull();
    expect(host.querySelector('[data-reconciliation-item="approval_attention"]')).not.toBeNull();
    const loadMoreBtn = host.querySelector<HTMLButtonElement>('[data-reconciliation-load-more="true"]');
    expect(loadMoreBtn).not.toBeNull();
    expect(loadMoreBtn?.textContent).toContain('Load more unresolved runs');

    // Click Mark reconciled on ONLY the declined approval
    const resolveApprovalBtn = host.querySelector<HTMLButtonElement>(
      '[data-reconciliation-resolve-issue-btn="approval_attention:approve_hold:1111222233334444"]',
    );
    expect(resolveApprovalBtn).not.toBeNull();
    await act(async () => {
      resolveApprovalBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(resolveBodies).toEqual([
      {
        stepId: 'approve_hold',
        category: 'approval_attention',
        evidenceDigest: '1111222233334444',
      },
    ]);
    // Approval item is gone, payment capture STILL stays visible in the active banner!
    expect(host.querySelector('[data-reconciliation-item="approval_attention"]')).toBeNull();
    expect(host.querySelector('[data-reconciliation-item="capture_reconciliation"]')).not.toBeNull();

    // Click "Load more unresolved runs" -> fetches cursor=cur_page_2 and surfaces page 2 item
    const loadMoreAfter = host.querySelector<HTMLButtonElement>('[data-reconciliation-load-more="true"]');
    expect(loadMoreAfter).not.toBeNull();
    await act(async () => {
      loadMoreAfter!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(seenReconUrls.some(u => u.includes('cursor=cur_page_2'))).toBe(true);
    expect(host.querySelector('[data-reconciliation-item="truncated_fulfillment"]')).not.toBeNull();
    expect(host.querySelector('[data-reconciliation-load-more="true"]')).toBeNull();
  });

  it('P1-15-01: preserves selected ledger_action_id when reviewing Action A of a dual waiting-approval run (even when run-level pending_action_id is Action B) and allows switching targets', async () => {
    const submittedApprovals: Array<{ url: string; body: unknown }> = [];

    const dualWaitingRun = {
      id: 'run_dual_waiting_hold',
      flow_slug: 'shopify-webhook-high-value-hold-slack',
      flow_title: 'Shopify High-Value Hold',
      status: 'waiting_approval',
      started_at: '2027-01-15T12:00:00.000Z',
      awaiting_approval: true,
      pending_action_id: 'act_hold_2',
      has_simulated_steps: false,
      provenance_mode: 'fully_live',
      reconciliation_summary: {
        payment_reconciliation_count: 0,
        first_payment_step_id: null,
        first_payment_settlement_status: null,
        first_payment_receipt_id: null,
        truncated_fulfillment_count: 0,
        first_truncated_step_id: null,
        routed_error_count: 0,
        first_routed_error_step_id: null,
        first_routed_error_tool_name: null,
        recorded_step_count: 2,
        simulated_step_count: 0,
        live_step_count: 2,
        unattested_external_step_count: 0,
        provenance_mode: 'fully_live',
        items: [
          {
            issue_key: 'approval_attention:act_hold_1:1111aaaa2222bbbb',
            category: 'approval_attention',
            step_id: 'act_hold_1',
            node_id: 'approve_hold',
            step_record_id: 'step_hold_1',
            ledger_action_id: 'act_hold_1',
            evidence_digest: '1111aaaa2222bbbb',
            detail_kind: 'waiting_approval',
            resolved: false,
            resolution: null,
          },
          {
            issue_key: 'approval_attention:act_hold_2:3333cccc4444dddd',
            category: 'approval_attention',
            step_id: 'act_hold_2',
            node_id: 'approve_hold',
            step_record_id: 'step_hold_2',
            ledger_action_id: 'act_hold_2',
            evidence_digest: '3333cccc4444dddd',
            detail_kind: 'waiting_approval',
            resolved: false,
            resolution: null,
          },
        ],
        resolved: false,
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      },
    };

    const dualWaitingSteps = [
      {
        id: 'step_hold_1',
        node_id: 'approve_hold',
        attempt: 1,
        status: 'waiting_approval',
        ledger_action_id: 'act_hold_1',
        input_json: {
          order_id: 'ord_9001',
          order_number: '#9001',
          fulfillment_order_id: 'fo_1',
        },
      },
      {
        id: 'step_hold_2',
        node_id: 'approve_hold',
        attempt: 2,
        status: 'waiting_approval',
        ledger_action_id: 'act_hold_2',
        input_json: {
          order_id: 'ord_9001',
          order_number: '#9001',
          fulfillment_order_id: 'fo_2',
        },
      },
    ];

    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/flows')) {
        return new Response(
          JSON.stringify({
            flows: [
              {
                slug: 'shopify-webhook-high-value-hold-slack',
                title: 'Shopify High-Value Hold',
                status: 'active',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs/run_dual_waiting_hold/steps')) {
        return new Response(JSON.stringify({ steps: dualWaitingSteps }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/runs/run_dual_waiting_hold/human-input') && init?.method === 'POST') {
        submittedApprovals.push({
          url,
          body: init.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/runs/reconciliation')) {
        return new Response(
          JSON.stringify({
            runs: [dualWaitingRun],
            include_resolved: false,
            priority: 'financial',
            has_more: false,
            scan_truncated: false,
            next_cursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs')) {
        return new Response(JSON.stringify({ runs: [dualWaitingRun] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const ds = createApiDataSource(new FlowsApiClient({ baseUrl: '/api/flows', fetch: fetchSpy }));
    const host = await mount(
      <StudioSessionContext.Provider
        value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
      >
        <RunsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    // Click "Review run" specifically on Action A's queue item (act_hold_1), NOT Action B (act_hold_2)
    const reviewActionABtn = host.querySelector<HTMLButtonElement>(
      '[data-reconciliation-focus-action="act_hold_1"]',
    );
    expect(reviewActionABtn).not.toBeNull();

    await act(async () => {
      reviewActionABtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // RunDetail MUST target act_hold_1 (with fo_1) and show the per-action picker for both waiting approvals
    const targetingEl = host.querySelector('[data-selected-approval-action]');
    expect(targetingEl?.getAttribute('data-selected-approval-action')).toBe('act_hold_1');
    expect(host.querySelector('[data-approval-target-summary="true"]')?.textContent).toContain('fo_1');
    expect(host.querySelector('[data-approval-option="act_hold_1"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelector('[data-approval-option="act_hold_2"]')?.getAttribute('aria-pressed')).toBe('false');

    // Click Approve inside InlineApprovalControls -> MUST submit act_hold_1, NEVER act_hold_2!
    const approveBtn = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[data-approval-action-id="act_hold_1"] button'),
    ).find(btn => btn.textContent?.trim() === 'Approve');
    expect(approveBtn).not.toBeNull();

    await act(async () => {
      approveBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(submittedApprovals).toEqual([
      {
        url: '/api/flows/v1/runs/run_dual_waiting_hold/human-input',
        body: {
          kind: 'approval',
          actionId: 'act_hold_1',
          decision: 'approved',
        },
      },
    ]);

    // Switching explicitly to Action B in the pending-approvals picker targets act_hold_2
    const pickActionB = host.querySelector<HTMLButtonElement>('[data-approval-option="act_hold_2"]');
    expect(pickActionB).not.toBeNull();
    await act(async () => {
      pickActionB!.click();
    });
    expect(
      host.querySelector('[data-selected-approval-action]')?.getAttribute('data-selected-approval-action'),
    ).toBe('act_hold_2');
    expect(host.querySelector('[data-approval-target-summary="true"]')?.textContent).toContain('fo_2');
  });

  it('P2-15-03: scopes operator notes and busy state strictly by globally unique item.id across two runs sharing identical issueKey', async () => {
    const sharedIssueKey = 'failed_run:__run__:9406eb2a12fea7ab';
    const makeStartFailedRun = (id: string, startedAt: string) => ({
      id,
      flow_slug: 'order-intake',
      flow_title: 'Order intake',
      status: 'start_failed',
      started_at: startedAt,
      error_summary: 'START_TIMEOUT',
      awaiting_approval: false,
      pending_action_id: null,
      has_simulated_steps: false,
      provenance_mode: 'unknown',
      reconciliation_summary: {
        payment_reconciliation_count: 0,
        first_payment_step_id: null,
        first_payment_settlement_status: null,
        first_payment_receipt_id: null,
        truncated_fulfillment_count: 0,
        first_truncated_step_id: null,
        routed_error_count: 0,
        first_routed_error_step_id: null,
        first_routed_error_tool_name: null,
        recorded_step_count: 0,
        simulated_step_count: 0,
        live_step_count: 0,
        unattested_external_step_count: 0,
        provenance_mode: 'unknown',
        items: [
          {
            issue_key: sharedIssueKey,
            category: 'failed_run',
            step_id: '__run__',
            node_id: null,
            step_record_id: null,
            ledger_action_id: null,
            evidence_digest: '9406eb2a12fea7ab',
            detail_kind: 'failed_run',
            error_summary: 'START_TIMEOUT',
            resolved: false,
            resolution: null,
          },
        ],
        resolved: false,
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      },
    });

    const run1 = makeStartFailedRun('run_sf_1', '2027-01-15T12:10:00.000Z');
    const run2 = makeStartFailedRun('run_sf_2', '2027-01-15T12:09:00.000Z');
    let run1Resolved = false;
    let finishResolveRun1!: () => void;
    const resolveCalls: Array<{ url: string; body: unknown }> = [];

    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/flows')) {
        return new Response(
          JSON.stringify({ flows: [{ slug: 'order-intake', title: 'Order intake', status: 'active' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs/run_sf_1/reconciliation/resolve') && init?.method === 'POST') {
        resolveCalls.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
        await new Promise<void>(resolve => {
          finishResolveRun1 = resolve;
        });
        run1Resolved = true;
        return new Response(
          JSON.stringify({
            ok: true,
            run_id: 'run_sf_1',
            resolved: true,
            already_resolved: false,
            issue_key: sharedIssueKey,
            evidence_digest: '9406eb2a12fea7ab',
            resolved_at: '2027-01-15T12:20:00.000Z',
            resolved_by: 'op_admin',
            note: 'Run 1 only note',
            step_id: '__run__',
            category: 'failed_run',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs/reconciliation')) {
        return new Response(
          JSON.stringify({
            runs: run1Resolved ? [run2] : [run1, run2],
            include_resolved: false,
            priority: 'financial',
            has_more: false,
            scan_truncated: false,
            next_cursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs')) {
        return new Response(JSON.stringify({ runs: run1Resolved ? [run2] : [run1, run2] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const ds = createApiDataSource(new FlowsApiClient({ baseUrl: '/api/flows', fetch: fetchSpy }));
    const host = await mount(
      <StudioSessionContext.Provider
        value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
      >
        <RunsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    const item1Id = `run_sf_1:${sharedIssueKey}`;
    const item2Id = `run_sf_2:${sharedIssueKey}`;
    const note1 = host.querySelector<HTMLInputElement>(`[data-reconciliation-note-input="${item1Id}"]`)!;
    const note2 = host.querySelector<HTMLInputElement>(`[data-reconciliation-note-input="${item2Id}"]`)!;
    const btn1 = host.querySelector<HTMLButtonElement>(`[data-reconciliation-resolve-item-btn="${item1Id}"]`)!;
    const btn2 = host.querySelector<HTMLButtonElement>(`[data-reconciliation-resolve-item-btn="${item2Id}"]`)!;
    expect(note1).not.toBeNull();
    expect(note2).not.toBeNull();
    expect(btn1).not.toBeNull();
    expect(btn2).not.toBeNull();

    // Typing an operator note on Run 1 MUST leave Run 2's note empty
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(note1, 'Run 1 only note');
      note1.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(note1.value).toBe('Run 1 only note');
    expect(note2.value).toBe('');

    // Starting resolution on Run 1 marks ONLY Run 1 busy while Run 2 stays enabled and unaffected
    await act(async () => {
      btn1.click();
    });
    expect(btn1.disabled).toBe(true);
    expect(btn1.textContent).toContain('Reconciling…');
    expect(note1.disabled).toBe(true);
    expect(btn2.disabled).toBe(false);
    expect(btn2.textContent).toContain('Mark reconciled');
    expect(note2.disabled).toBe(false);
    expect(note2.value).toBe('');

    // Complete Run 1 resolution -> Run 2 remains visible with an empty note
    await act(async () => {
      finishResolveRun1();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(resolveCalls).toEqual([
      {
        url: '/api/flows/v1/runs/run_sf_1/reconciliation/resolve',
        body: {
          note: 'Run 1 only note',
          stepId: '__run__',
          category: 'failed_run',
          evidenceDigest: '9406eb2a12fea7ab',
        },
      },
    ]);
    const note2After = host.querySelector<HTMLInputElement>(`[data-reconciliation-note-input="${item2Id}"]`)!;
    expect(note2After).not.toBeNull();
    expect(note2After.value).toBe('');
  });

  it('P2-14-02 / P2-15-02: displays Reconciliation discovery unavailable with Retry when HTTP 200 returns HTML, {}, or has_more=true with next_cursor=null', async () => {
    const healthyRun = {
      id: 'run_healthy_malformed_check',
      flow_slug: 'high-risk-capture',
      flow_title: 'High-risk capture',
      status: 'succeeded',
      started_at: '2027-01-15T12:00:00.000Z',
      finished_at: '2027-01-15T12:00:01.000Z',
      awaiting_approval: false,
      pending_action_id: null,
      has_simulated_steps: false,
      provenance_mode: 'fully_live',
      reconciliation_summary: {
        payment_reconciliation_count: 0,
        first_payment_step_id: null,
        first_payment_settlement_status: null,
        first_payment_receipt_id: null,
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
        items: [],
        unresolved_items: [],
        resolved_items: [],
        unresolved_count: 0,
        resolved_count: 0,
        resolved: false,
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      },
    };

    const responses: Array<() => Response> = [
      () => new Response('<html>bad gateway</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
      () => new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } }),
      () =>
        new Response(
          JSON.stringify({ runs: [], has_more: true, next_cursor: null, scan_truncated: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      () =>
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
    ];
    let reconCallIndex = 0;

    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/flows')) {
        return new Response(
          JSON.stringify({ flows: [{ slug: 'high-risk-capture', title: 'High-risk capture', status: 'active' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs/reconciliation')) {
        const factory = responses[Math.min(reconCallIndex, responses.length - 1)]!;
        reconCallIndex += 1;
        return factory();
      }
      if (url.includes('/v1/runs')) {
        return new Response(JSON.stringify({ runs: [healthyRun] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const ds = createApiDataSource(new FlowsApiClient({ baseUrl: '/api/flows', fetch: fetchSpy }));
    const host = await mount(
      <StudioSessionContext.Provider
        value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
      >
        <RunsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    // 1. HTML on HTTP 200 -> unavailable with Retry (NEVER hidden/healthy)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const banner = host.querySelector('[data-reconciliation-queue="unavailable"]');
      expect(banner, `malformed response #${attempt + 1} must show unavailable banner`).not.toBeNull();
      expect(banner?.textContent).toContain('Reconciliation discovery unavailable');
      const retryBtn = banner?.querySelector<HTMLButtonElement>('[data-reconciliation-retry="true"]');
      expect(retryBtn).not.toBeNull();

      await act(async () => {
        retryBtn!.click();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    }

    // 4. After valid envelope on 4th attempt -> recovers cleanly to healthy (banner hidden)
    expect(host.querySelector('[data-reconciliation-queue="unavailable"]')).toBeNull();
    expect(host.querySelector('[data-reconciliation-queue="active"]')).toBeNull();
  });

  it('P1-16-01: keeps single authoritative approval selection across Review A -> select B -> Review A -> Approve and Decline', async () => {
    const runId = 'run_v16_repeated_select';
    const submittedApprovals: Array<{ url: string; body: unknown }> = [];
    let stepsFetchCount = 0;
    let actionADecided: 'approved' | 'declined' | null = null;

    const buildRunPayload = () => ({
      id: runId,
      flow_slug: 'shopify-webhook-high-value-hold-slack',
      flow_title: 'Shopify High-Value Hold',
      status: 'waiting_approval',
      started_at: '2027-01-15T12:00:00.000Z',
      awaiting_approval: true,
      pending_action_id: 'act_hold_2',
      has_simulated_steps: false,
      provenance_mode: 'fully_live',
      reconciliation_summary: {
        payment_reconciliation_count: 0,
        first_payment_step_id: null,
        first_payment_settlement_status: null,
        first_payment_receipt_id: null,
        truncated_fulfillment_count: 0,
        first_truncated_step_id: null,
        routed_error_count: 0,
        first_routed_error_step_id: null,
        first_routed_error_tool_name: null,
        recorded_step_count: 2,
        simulated_step_count: 0,
        live_step_count: 2,
        unattested_external_step_count: 0,
        provenance_mode: 'fully_live',
        items: [
          ...(actionADecided
            ? []
            : [
                {
                  issue_key: 'approval_attention:act_hold_1:1111aaaa2222bbbb',
                  category: 'approval_attention',
                  step_id: 'act_hold_1',
                  node_id: 'approve_hold',
                  step_record_id: 'step_hold_1',
                  ledger_action_id: 'act_hold_1',
                  evidence_digest: '1111aaaa2222bbbb',
                  detail_kind: 'waiting_approval',
                  resolved: false,
                  resolution: null,
                },
              ]),
          {
            issue_key: 'approval_attention:act_hold_2:3333cccc4444dddd',
            category: 'approval_attention',
            step_id: 'act_hold_2',
            node_id: 'approve_hold',
            step_record_id: 'step_hold_2',
            ledger_action_id: 'act_hold_2',
            evidence_digest: '3333cccc4444dddd',
            detail_kind: 'waiting_approval',
            resolved: false,
            resolution: null,
          },
        ],
        resolved: false,
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      },
    });

    const buildStepsPayload = () => [
      {
        id: 'step_hold_1',
        node_id: 'approve_hold',
        attempt: 1,
        status: actionADecided ? 'succeeded' : 'waiting_approval',
        ledger_action_id: 'act_hold_1',
        input_json: { order_id: 'ord_9101', order_number: '#9101', fulfillment_order_id: 'fo_1' },
        ...(actionADecided
          ? { output_json: { decision: actionADecided === 'approved' ? 'approved' : 'rejected', actionId: 'act_hold_1' } }
          : {}),
      },
      {
        id: 'step_hold_2',
        node_id: 'approve_hold',
        attempt: 2,
        status: 'waiting_approval',
        ledger_action_id: 'act_hold_2',
        input_json: { order_id: 'ord_9101', order_number: '#9101', fulfillment_order_id: 'fo_2' },
      },
    ];

    const runScenario = async (mode: 'approved' | 'declined') => {
      submittedApprovals.length = 0;
      stepsFetchCount = 0;
      actionADecided = null;

      const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/v1/flows')) {
          return new Response(
            JSON.stringify({
              flows: [{ slug: 'shopify-webhook-high-value-hold-slack', title: 'Shopify High-Value Hold', status: 'active' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes(`/v1/runs/${runId}/steps`)) {
          stepsFetchCount += 1;
          return new Response(JSON.stringify({ steps: buildStepsPayload() }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes(`/v1/runs/${runId}/human-input`) && init?.method === 'POST') {
          const parsedBody = init.body ? JSON.parse(String(init.body)) : null;
          submittedApprovals.push({ url, body: parsedBody });
          if (parsedBody?.actionId === 'act_hold_1') {
            actionADecided = mode;
          }
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/v1/runs/reconciliation')) {
          return new Response(
            JSON.stringify({
              runs: [buildRunPayload()],
              include_resolved: false,
              priority: 'financial',
              has_more: false,
              scan_truncated: false,
              next_cursor: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/v1/runs')) {
          return new Response(JSON.stringify({ runs: [buildRunPayload()] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      });

      const ds = createApiDataSource(new FlowsApiClient({ baseUrl: '/api/flows', fetch: fetchSpy }));
      const host = await mount(
        <StudioSessionContext.Provider
          value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
        >
          <RunsPage apiEnabled />
        </StudioSessionContext.Provider>,
      );

      // 1. Click Review on A (act_hold_1)
      const reviewA1 = host.querySelector<HTMLButtonElement>('[data-reconciliation-focus-action="act_hold_1"]')!;
      expect(reviewA1).not.toBeNull();
      await act(async () => {
        reviewA1.click();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(host.querySelector('[data-selected-approval-action]')?.getAttribute('data-selected-approval-action')).toBe(
        'act_hold_1',
      );

      // 2. Select B (act_hold_2) in picker
      const pickB = host.querySelector<HTMLButtonElement>('[data-approval-option="act_hold_2"]')!;
      expect(pickB).not.toBeNull();
      await act(async () => {
        pickB.click();
      });
      expect(host.querySelector('[data-selected-approval-action]')?.getAttribute('data-selected-approval-action')).toBe(
        'act_hold_2',
      );

      // 3. Click Review on A (act_hold_1) AGAIN -> MUST target act_hold_1, NEVER revert to act_hold_2!
      const reviewA2 = host.querySelector<HTMLButtonElement>('[data-reconciliation-focus-action="act_hold_1"]')!;
      expect(reviewA2).not.toBeNull();
      await act(async () => {
        reviewA2.click();
      });
      expect(host.querySelector('[data-selected-approval-action]')?.getAttribute('data-selected-approval-action')).toBe(
        'act_hold_1',
      );
      expect(host.querySelector('[data-approval-target-summary="true"]')?.textContent).toContain('fo_1');

      const stepsBeforeDecision = stepsFetchCount;

      if (mode === 'approved') {
        const approveBtn = Array.from(
          host.querySelectorAll<HTMLButtonElement>('[data-approval-action-id="act_hold_1"] button'),
        ).find(btn => btn.textContent?.trim() === 'Approve');
        expect(approveBtn).not.toBeNull();
        await act(async () => {
          approveBtn!.click();
        });
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(submittedApprovals).toEqual([
          {
            url: `/api/flows/v1/runs/${runId}/human-input`,
            body: {
              kind: 'approval',
              actionId: 'act_hold_1',
              decision: 'approved',
            },
          },
        ]);
      } else {
        const declineBtn = Array.from(
          host.querySelectorAll<HTMLButtonElement>('[data-approval-action-id="act_hold_1"] button'),
        ).find(btn => btn.textContent?.trim() === 'Decline');
        expect(declineBtn).not.toBeNull();
        await act(async () => {
          declineBtn!.click();
        });
        const reasonInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Decline reason"]')!;
        expect(reasonInput).not.toBeNull();
        await act(async () => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
          setter.call(reasonInput, 'Decline reason strictly for hold A');
          reasonInput.dispatchEvent(new Event('input', { bubbles: true }));
        });
        const confirmBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
          btn => btn.textContent?.trim() === 'Decline approval',
        );
        expect(confirmBtn).not.toBeNull();
        await act(async () => {
          confirmBtn!.click();
        });
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(submittedApprovals).toEqual([
          {
            url: `/api/flows/v1/runs/${runId}/human-input`,
            body: {
              kind: 'approval',
              actionId: 'act_hold_1',
              decision: 'declined',
              reason: 'Decline reason strictly for hold A',
            },
          },
        ]);
      }

      // After decision, step evidence MUST refresh and act_hold_1 is cleared from active selection!
      expect(stepsFetchCount).toBeGreaterThan(stepsBeforeDecision);
      expect(host.querySelector('[data-selected-approval-action]')?.getAttribute('data-selected-approval-action')).toBe(
        'act_hold_2',
      );
      expect(host.querySelector('[data-approval-action-id="act_hold_1"]')).toBeNull();

      host.remove();
    };

    await runScenario('approved');
    await runScenario('declined');
  });

  it('P2-16-01: reviewing a historical expired_approval focuses that step without offering actionable controls for act_expired_1', async () => {
    const runId = 'run_v16_expired_and_pending';
    const submittedApprovals: Array<{ url: string; body: unknown }> = [];

    const mixedApprovalRun = {
      id: runId,
      flow_slug: 'shopify-webhook-high-value-hold-slack',
      flow_title: 'Shopify High-Value Hold',
      status: 'waiting_approval',
      started_at: '2027-01-15T12:00:00.000Z',
      awaiting_approval: true,
      pending_action_id: 'act_pending_2',
      has_simulated_steps: false,
      provenance_mode: 'fully_live',
      reconciliation_summary: {
        payment_reconciliation_count: 0,
        first_payment_step_id: null,
        first_payment_settlement_status: null,
        first_payment_receipt_id: null,
        truncated_fulfillment_count: 0,
        first_truncated_step_id: null,
        expired_approval_count: 1,
        first_expired_approval_step_id: 'approve_hold',
        routed_error_count: 0,
        first_routed_error_step_id: null,
        first_routed_error_tool_name: null,
        recorded_step_count: 2,
        simulated_step_count: 0,
        live_step_count: 2,
        unattested_external_step_count: 0,
        provenance_mode: 'fully_live',
        items: [
          {
            issue_key: 'approval_attention:act_expired_1:aaaa1111bbbb2222',
            category: 'approval_attention',
            step_id: 'act_expired_1',
            node_id: 'approve_hold',
            step_record_id: 'step_expired_1',
            ledger_action_id: 'act_expired_1',
            evidence_digest: 'aaaa1111bbbb2222',
            detail_kind: 'expired_approval',
            resolved: false,
            resolution: null,
          },
          {
            issue_key: 'approval_attention:act_pending_2:cccc3333dddd4444',
            category: 'approval_attention',
            step_id: 'act_pending_2',
            node_id: 'approve_hold',
            step_record_id: 'step_pending_2',
            ledger_action_id: 'act_pending_2',
            evidence_digest: 'cccc3333dddd4444',
            detail_kind: 'waiting_approval',
            resolved: false,
            resolution: null,
          },
        ],
        resolved: false,
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      },
    };

    const mixedApprovalSteps = [
      {
        id: 'step_expired_1',
        node_id: 'approve_hold',
        attempt: 1,
        status: 'succeeded',
        ledger_action_id: 'act_expired_1',
        input_json: { order_id: 'ord_9201', order_number: '#9201', fulfillment_order_id: 'fo_expired_1' },
        output_json: { decision: 'expired', actionId: 'act_expired_1' },
      },
      {
        id: 'step_pending_2',
        node_id: 'approve_hold',
        attempt: 2,
        status: 'waiting_approval',
        ledger_action_id: 'act_pending_2',
        input_json: { order_id: 'ord_9201', order_number: '#9201', fulfillment_order_id: 'fo_pending_2' },
      },
    ];

    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/flows')) {
        return new Response(
          JSON.stringify({
            flows: [{ slug: 'shopify-webhook-high-value-hold-slack', title: 'Shopify High-Value Hold', status: 'active' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes(`/v1/runs/${runId}/steps`)) {
        return new Response(JSON.stringify({ steps: mixedApprovalSteps }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes(`/v1/runs/${runId}/human-input`) && init?.method === 'POST') {
        submittedApprovals.push({
          url,
          body: init.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/runs/reconciliation')) {
        return new Response(
          JSON.stringify({
            runs: [mixedApprovalRun],
            include_resolved: false,
            priority: 'financial',
            has_more: false,
            scan_truncated: false,
            next_cursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs')) {
        return new Response(JSON.stringify({ runs: [mixedApprovalRun] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const ds = createApiDataSource(new FlowsApiClient({ baseUrl: '/api/flows', fetch: fetchSpy }));
    const host = await mount(
      <StudioSessionContext.Provider
        value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
      >
        <RunsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    // Click Review specifically on the historical expired_approval (act_expired_1)
    const reviewExpiredBtn = host.querySelector<HTMLButtonElement>(
      '[data-reconciliation-focus-action="act_expired_1"]',
    )!;
    expect(reviewExpiredBtn).not.toBeNull();
    await act(async () => {
      reviewExpiredBtn.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Historical expired step IS focused for inspection
    const expiredStepRow = host.querySelector('[data-step-action-id="act_expired_1"]');
    expect(expiredStepRow?.getAttribute('data-focused-step')).toBe('true');

    // act_expired_1 MUST NEVER be offered as an actionable approval target!
    expect(host.querySelector('[data-approval-action-id="act_expired_1"]')).toBeNull();
    expect(host.querySelector('[data-approval-option="act_expired_1"]')).toBeNull();
    expect(host.querySelector('[data-selected-approval-action]')?.getAttribute('data-selected-approval-action')).toBe(
      'act_pending_2',
    );
    expect(host.querySelector('[data-approval-action-id="act_pending_2"]')).not.toBeNull();

    // Clicking the row-level Approve button MUST target act_pending_2, NEVER act_expired_1
    const rowApproveBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('.runs-next button')).find(btn =>
      btn.textContent?.startsWith('Approve'),
    );
    expect(rowApproveBtn).not.toBeNull();
    await act(async () => {
      rowApproveBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(submittedApprovals).toEqual([
      {
        url: `/api/flows/v1/runs/${runId}/human-input`,
        body: {
          kind: 'approval',
          actionId: 'act_pending_2',
          decision: 'approved',
        },
      },
    ]);
  });

  it('P2-16-04: shows Reconciliation discovery unavailable with Retry for malformed nested financial items and contradictory scan_truncated pagination', async () => {
    const healthyRun = {
      id: 'run_healthy_v16_discovery',
      flow_slug: 'high-risk-capture',
      flow_title: 'High-risk capture',
      status: 'succeeded',
      started_at: '2027-01-15T12:00:00.000Z',
      finished_at: '2027-01-15T12:00:01.000Z',
      awaiting_approval: false,
      pending_action_id: null,
      has_simulated_steps: false,
      provenance_mode: 'fully_live',
      reconciliation_summary: {
        payment_reconciliation_count: 0,
        first_payment_step_id: null,
        first_payment_settlement_status: null,
        first_payment_receipt_id: null,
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
        items: [],
        unresolved_items: [],
        resolved_items: [],
        unresolved_count: 0,
        resolved_count: 0,
        resolved: false,
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      },
    };

    const responses: Array<() => Response> = [
      () =>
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
      () =>
        new Response(
          JSON.stringify({
            runs: [],
            has_more: false,
            scan_truncated: true,
            next_cursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      () =>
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
    ];
    let reconCallIndex = 0;

    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/flows')) {
        return new Response(
          JSON.stringify({ flows: [{ slug: 'high-risk-capture', title: 'High-risk capture', status: 'active' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs/reconciliation')) {
        const factory = responses[Math.min(reconCallIndex, responses.length - 1)]!;
        reconCallIndex += 1;
        return factory();
      }
      if (url.includes('/v1/runs')) {
        return new Response(JSON.stringify({ runs: [healthyRun] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const ds = createApiDataSource(new FlowsApiClient({ baseUrl: '/api/flows', fetch: fetchSpy }));
    const host = await mount(
      <StudioSessionContext.Provider
        value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
      >
        <RunsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const banner = host.querySelector('[data-reconciliation-queue="unavailable"]');
      expect(banner, `v16 malformed discovery payload #${attempt + 1} must show unavailable banner`).not.toBeNull();
      expect(banner?.textContent).toContain('Reconciliation discovery unavailable');
      const retryBtn = banner?.querySelector<HTMLButtonElement>('[data-reconciliation-retry="true"]');
      expect(retryBtn).not.toBeNull();

      await act(async () => {
        retryBtn!.click();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    }

    // Recovers cleanly to healthy on valid envelope
    expect(host.querySelector('[data-reconciliation-queue="unavailable"]')).toBeNull();
    expect(host.querySelector('[data-reconciliation-queue="active"]')).toBeNull();
  });

  it('P2-16-04 residual: shows Reconciliation discovery unavailable with Retry for contradictory resolution metadata and unsupported categories', async () => {
    const healthyRun = {
      id: 'run_healthy_v17_discovery',
      flow_slug: 'high-risk-capture',
      flow_title: 'High-risk capture',
      status: 'succeeded',
      started_at: '2027-01-15T12:00:00.000Z',
      finished_at: '2027-01-15T12:00:01.000Z',
      awaiting_approval: false,
      pending_action_id: null,
      has_simulated_steps: false,
      provenance_mode: 'fully_live',
      reconciliation_summary: {
        payment_reconciliation_count: 0,
        first_payment_step_id: null,
        first_payment_settlement_status: null,
        first_payment_receipt_id: null,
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
        items: [],
        unresolved_items: [],
        resolved_items: [],
        unresolved_count: 0,
        resolved_count: 0,
        resolved: false,
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      },
    };

    const responses: Array<() => Response> = [
      () =>
        new Response(
          JSON.stringify({
            runs: [
              {
                id: 'run_contradictory_resolution',
                flow_slug: 'high-risk-capture',
                status: 'succeeded',
                reconciliation_summary: {
                  items: [
                    {
                      issue_key: 'capture_reconciliation:capture:1111aaaa2222bbbb',
                      category: 'capture_reconciliation',
                      step_id: 'capture',
                      evidence_digest: '1111aaaa2222bbbb',
                      resolved: false,
                      resolution: {
                        resolved_at: '2027-01-01T12:00:00Z',
                        resolved_by: 'operator',
                      },
                    },
                  ],
                },
              },
            ],
            include_resolved: false,
            priority: 'financial',
            has_more: false,
            scan_truncated: false,
            next_cursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      () =>
        new Response(
          JSON.stringify({
            runs: [
              {
                id: 'run_unsupported_category',
                flow_slug: 'high-risk-capture',
                status: 'succeeded',
                reconciliation_summary: {
                  items: [
                    {
                      issue_key: 'unknown_future_category:capture:1111aaaa2222bbbb',
                      category: 'unknown_future_category',
                      step_id: 'capture',
                      evidence_digest: '1111aaaa2222bbbb',
                      resolved: false,
                      resolution: null,
                    },
                  ],
                },
              },
            ],
            include_resolved: false,
            priority: 'financial',
            has_more: false,
            scan_truncated: false,
            next_cursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      () =>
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
    ];
    let reconCallIndex = 0;

    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/flows')) {
        return new Response(
          JSON.stringify({
            flows: [{ slug: 'high-risk-capture', title: 'High-risk capture', status: 'active' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs/reconciliation')) {
        const factory = responses[Math.min(reconCallIndex, responses.length - 1)]!;
        reconCallIndex += 1;
        return factory();
      }
      if (url.includes('/v1/runs')) {
        return new Response(JSON.stringify({ runs: [healthyRun] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const ds = createApiDataSource(new FlowsApiClient({ baseUrl: '/api/flows', fetch: fetchSpy }));
    const host = await mount(
      <StudioSessionContext.Provider
        value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
      >
        <RunsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const banner = host.querySelector('[data-reconciliation-queue="unavailable"]');
      expect(banner, `v17 malformed discovery payload #${attempt + 1} must show unavailable banner`).not.toBeNull();
      expect(banner?.textContent).toContain('Reconciliation discovery unavailable');
      const retryBtn = banner?.querySelector<HTMLButtonElement>('[data-reconciliation-retry="true"]');
      expect(retryBtn).not.toBeNull();

      await act(async () => {
        retryBtn!.click();
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    }

    expect(host.querySelector('[data-reconciliation-queue="unavailable"]')).toBeNull();
    expect(host.querySelector('[data-reconciliation-queue="active"]')).toBeNull();
  });

  it('P2-17-01: preserves a newer approval selection B when an earlier in-flight approval A completes', async () => {
    const runId = 'run_v17_deferred_approval_selection';
    const decidedActions = new Set<string>();
    const submittedApprovals: Array<{ url: string; body: unknown }> = [];
    let resolveDeferredA: (() => void) | null = null;

    const allApprovals = [
      { actionId: 'act_1', stepRecordId: 'step_1', fo: 'fo_1', digest: '1111aaaa1111aaaa', attempt: 1 },
      { actionId: 'act_2', stepRecordId: 'step_2', fo: 'fo_2', digest: '2222bbbb2222bbbb', attempt: 2 },
      { actionId: 'act_3', stepRecordId: 'step_3', fo: 'fo_3', digest: '3333cccc3333cccc', attempt: 3 },
    ];

    const buildRunPayload = () => ({
      id: runId,
      flow_slug: 'shopify-webhook-high-value-hold-slack',
      flow_title: 'Shopify High-Value Hold',
      status: 'waiting_approval',
      started_at: '2027-01-15T12:00:00.000Z',
      awaiting_approval: true,
      pending_action_id: 'act_3',
      has_simulated_steps: false,
      provenance_mode: 'fully_live',
      reconciliation_summary: {
        payment_reconciliation_count: 0,
        first_payment_step_id: null,
        first_payment_settlement_status: null,
        first_payment_receipt_id: null,
        truncated_fulfillment_count: 0,
        first_truncated_step_id: null,
        routed_error_count: 0,
        first_routed_error_step_id: null,
        first_routed_error_tool_name: null,
        recorded_step_count: 3,
        simulated_step_count: 0,
        live_step_count: 3,
        unattested_external_step_count: 0,
        provenance_mode: 'fully_live',
        items: allApprovals
          .filter(entry => !decidedActions.has(entry.actionId))
          .map(entry => ({
            issue_key: `approval_attention:${entry.actionId}:${entry.digest}`,
            category: 'approval_attention',
            step_id: entry.actionId,
            node_id: 'approve_hold',
            step_record_id: entry.stepRecordId,
            ledger_action_id: entry.actionId,
            evidence_digest: entry.digest,
            detail_kind: 'waiting_approval',
            resolved: false,
            resolution: null,
          })),
        resolved: false,
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      },
    });

    const buildStepsPayload = () =>
      allApprovals.map(entry => ({
        id: entry.stepRecordId,
        node_id: 'approve_hold',
        attempt: entry.attempt,
        status: decidedActions.has(entry.actionId) ? 'succeeded' : 'waiting_approval',
        ledger_action_id: entry.actionId,
        input_json: { order_id: 'ord_9301', order_number: '#9301', fulfillment_order_id: entry.fo },
        ...(decidedActions.has(entry.actionId)
          ? { output_json: { decision: 'approved', actionId: entry.actionId } }
          : {}),
      }));

    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/flows')) {
        return new Response(
          JSON.stringify({
            flows: [
              {
                slug: 'shopify-webhook-high-value-hold-slack',
                title: 'Shopify High-Value Hold',
                status: 'active',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes(`/v1/runs/${runId}/steps`)) {
        return new Response(JSON.stringify({ steps: buildStepsPayload() }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes(`/v1/runs/${runId}/human-input`) && init?.method === 'POST') {
        const parsedBody = init.body ? JSON.parse(String(init.body)) : null;
        submittedApprovals.push({ url, body: parsedBody });
        if (parsedBody?.actionId === 'act_1') {
          await new Promise<void>(resolve => {
            resolveDeferredA = resolve;
          });
          decidedActions.add('act_1');
          return new Response(JSON.stringify({ ok: true, action_id: 'act_1', decision: 'approved' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (typeof parsedBody?.actionId === 'string') {
          decidedActions.add(parsedBody.actionId);
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/runs/reconciliation')) {
        return new Response(
          JSON.stringify({
            runs: [buildRunPayload()],
            include_resolved: false,
            priority: 'financial',
            has_more: false,
            scan_truncated: false,
            next_cursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs')) {
        return new Response(JSON.stringify({ runs: [buildRunPayload()] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const ds = createApiDataSource(new FlowsApiClient({ baseUrl: '/api/flows', fetch: fetchSpy }));
    const host = await mount(
      <StudioSessionContext.Provider
        value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
      >
        <RunsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    // 1. Review A (act_1) and submit Approve while holding its response in flight
    const reviewA = host.querySelector<HTMLButtonElement>('[data-reconciliation-focus-action="act_1"]')!;
    expect(reviewA).not.toBeNull();
    await act(async () => {
      reviewA.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector('[data-selected-approval-action]')?.getAttribute('data-selected-approval-action')).toBe(
      'act_1',
    );

    const approveABtn = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[data-approval-action-id="act_1"] button'),
    ).find(btn => btn.textContent?.trim() === 'Approve');
    expect(approveABtn).not.toBeNull();
    await act(async () => {
      approveABtn!.click();
    });
    expect(resolveDeferredA).not.toBeNull();
    expect(submittedApprovals).toHaveLength(1);
    expect(submittedApprovals[0]?.body).toEqual({
      kind: 'approval',
      actionId: 'act_1',
      decision: 'approved',
    });

    // 2. While A is still in flight, select B (act_2) in the pending approval picker
    const pickB = host.querySelector<HTMLButtonElement>('[data-approval-option="act_2"]')!;
    expect(pickB).not.toBeNull();
    await act(async () => {
      pickB.click();
    });
    expect(host.querySelector('[data-selected-approval-action]')?.getAttribute('data-selected-approval-action')).toBe(
      'act_2',
    );

    // 3. Resolve A's deferred decision and let run/steps refresh with B and C (default) still pending
    await act(async () => {
      resolveDeferredA!();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 4. B (act_2) MUST remain the active selected approval (never cleared or snapped back to C act_3)
    expect(host.querySelector('[data-selected-approval-action]')?.getAttribute('data-selected-approval-action')).toBe(
      'act_2',
    );
    expect(host.querySelector('[data-approval-action-id="act_2"]')).not.toBeNull();
    expect(host.querySelector('[data-approval-action-id="act_3"]')).toBeNull();
    expect(host.querySelector('[data-step-action-id="act_2"]')?.getAttribute('data-focused-step')).toBe('true');

    // 5. Clicking Approve next MUST submit act_2
    const approveBBtn = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[data-approval-action-id="act_2"] button'),
    ).find(btn => btn.textContent?.trim() === 'Approve');
    expect(approveBBtn).not.toBeNull();
    await act(async () => {
      approveBBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(submittedApprovals).toEqual([
      {
        url: `/api/flows/v1/runs/${runId}/human-input`,
        body: { kind: 'approval', actionId: 'act_1', decision: 'approved' },
      },
      {
        url: `/api/flows/v1/runs/${runId}/human-input`,
        body: { kind: 'approval', actionId: 'act_2', decision: 'approved' },
      },
    ]);
  });

  it('P2-17-02: detail Open in Action Ledger targets inspected expired approval A while approval controls target pending approval B', async () => {
    const runId = 'run_v17_expired_ledger_link';
    const submittedApprovals: Array<{ url: string; body: unknown }> = [];

    const mixedApprovalRun = {
      id: runId,
      flow_slug: 'shopify-webhook-high-value-hold-slack',
      flow_title: 'Shopify High-Value Hold',
      status: 'waiting_approval',
      started_at: '2027-01-15T12:00:00.000Z',
      awaiting_approval: true,
      pending_action_id: 'act_pending_2',
      has_simulated_steps: false,
      provenance_mode: 'fully_live',
      reconciliation_summary: {
        payment_reconciliation_count: 0,
        first_payment_step_id: null,
        first_payment_settlement_status: null,
        first_payment_receipt_id: null,
        truncated_fulfillment_count: 0,
        first_truncated_step_id: null,
        expired_approval_count: 1,
        first_expired_approval_step_id: 'approve_hold',
        routed_error_count: 0,
        first_routed_error_step_id: null,
        first_routed_error_tool_name: null,
        recorded_step_count: 2,
        simulated_step_count: 0,
        live_step_count: 2,
        unattested_external_step_count: 0,
        provenance_mode: 'fully_live',
        items: [
          {
            issue_key: 'approval_attention:act_expired_1:aaaa1111bbbb2222',
            category: 'approval_attention',
            step_id: 'act_expired_1',
            node_id: 'approve_hold',
            step_record_id: 'step_expired_1',
            ledger_action_id: 'act_expired_1',
            evidence_digest: 'aaaa1111bbbb2222',
            detail_kind: 'expired_approval',
            resolved: false,
            resolution: null,
          },
          {
            issue_key: 'approval_attention:act_pending_2:cccc3333dddd4444',
            category: 'approval_attention',
            step_id: 'act_pending_2',
            node_id: 'approve_hold',
            step_record_id: 'step_pending_2',
            ledger_action_id: 'act_pending_2',
            evidence_digest: 'cccc3333dddd4444',
            detail_kind: 'waiting_approval',
            resolved: false,
            resolution: null,
          },
        ],
        resolved: false,
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      },
    };

    const mixedApprovalSteps = [
      {
        id: 'step_expired_1',
        node_id: 'approve_hold',
        attempt: 1,
        status: 'succeeded',
        ledger_action_id: 'act_expired_1',
        input_json: { order_id: 'ord_9401', order_number: '#9401', fulfillment_order_id: 'fo_expired_1' },
        output_json: { decision: 'expired', actionId: 'act_expired_1' },
      },
      {
        id: 'step_pending_2',
        node_id: 'approve_hold',
        attempt: 2,
        status: 'waiting_approval',
        ledger_action_id: 'act_pending_2',
        input_json: { order_id: 'ord_9401', order_number: '#9401', fulfillment_order_id: 'fo_pending_2' },
      },
    ];

    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/flows')) {
        return new Response(
          JSON.stringify({
            flows: [
              {
                slug: 'shopify-webhook-high-value-hold-slack',
                title: 'Shopify High-Value Hold',
                status: 'active',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes(`/v1/runs/${runId}/steps`)) {
        return new Response(JSON.stringify({ steps: mixedApprovalSteps }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes(`/v1/runs/${runId}/human-input`) && init?.method === 'POST') {
        submittedApprovals.push({
          url,
          body: init.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/runs/reconciliation')) {
        return new Response(
          JSON.stringify({
            runs: [mixedApprovalRun],
            include_resolved: false,
            priority: 'financial',
            has_more: false,
            scan_truncated: false,
            next_cursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/runs')) {
        return new Response(JSON.stringify({ runs: [mixedApprovalRun] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const ds = createApiDataSource(new FlowsApiClient({ baseUrl: '/api/flows', fetch: fetchSpy }));
    const host = await mount(
      <StudioSessionContext.Provider
        value={{ apiEnabled: true, dataSource: ds, bindings: {} as never, operations: {} as Wave5cClient }}
      >
        <RunsPage apiEnabled actionLedgerUrl="https://ledger.example.test" />
      </StudioSessionContext.Provider>,
    );

    const reviewExpiredBtn = host.querySelector<HTMLButtonElement>(
      '[data-reconciliation-focus-action="act_expired_1"]',
    )!;
    expect(reviewExpiredBtn).not.toBeNull();
    await act(async () => {
      reviewExpiredBtn.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Detail "Open in Action Ledger" link MUST open the inspected expired action act_expired_1
    const detailLedgerLink = Array.from(host.querySelectorAll<HTMLAnchorElement>('.runs-detail a')).find(anchor =>
      anchor.textContent?.includes('Open in Action Ledger'),
    );
    expect(detailLedgerLink).not.toBeNull();
    expect(detailLedgerLink?.getAttribute('href')).toBe('https://ledger.example.test/requests/act_expired_1');

    // Row-level "Open approval" link MUST stay bound to pending approval act_pending_2
    const rowOpenApprovalLink = Array.from(host.querySelectorAll<HTMLAnchorElement>('.runs-next a')).find(anchor =>
      anchor.textContent?.includes('Open approval'),
    );
    expect(rowOpenApprovalLink).not.toBeNull();
    expect(rowOpenApprovalLink?.getAttribute('href')).toBe('https://ledger.example.test/requests/act_pending_2');

    // Inline approval controls MUST independently target act_pending_2 (never act_expired_1)
    expect(host.querySelector('[data-approval-action-id="act_expired_1"]')).toBeNull();
    expect(host.querySelector('[data-selected-approval-action]')?.getAttribute('data-selected-approval-action')).toBe(
      'act_pending_2',
    );
    const approvePendingBtn = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[data-approval-action-id="act_pending_2"] button'),
    ).find(btn => btn.textContent?.trim() === 'Approve');
    expect(approvePendingBtn).not.toBeNull();
    await act(async () => {
      approvePendingBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(submittedApprovals).toEqual([
      {
        url: `/api/flows/v1/runs/${runId}/human-input`,
        body: {
          kind: 'approval',
          actionId: 'act_pending_2',
          decision: 'approved',
        },
      },
    ]);
  });
});
