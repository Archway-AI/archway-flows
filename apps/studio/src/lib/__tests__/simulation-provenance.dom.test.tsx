import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { RunInspector } from '../../components/RunInspector';
import { TestResultsPanel } from '../../components/TestResultsPanel';
import { createApiDataSource, FlowsApiClient } from '../api-client';
import { createStandaloneDataSource } from '../standalone-catalog';
import {
  classifyDryRunStepProvenance,
  formatDryRunProvenanceSummary,
  getInconclusiveStepIds,
  getRequiredFixtures,
  hasUnverifiedDecisionPath,
  isDecisionPathVerified,
  summarizeDryRunProvenance,
} from '../test-results';
import type { StudioDataSource, StudioFlow, StudioRun, StudioRunStep } from '../types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mountedRoots: Array<{ root: Root; host: HTMLDivElement }> = [];

async function renderDom(element: React.ReactElement): Promise<HTMLDivElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  mountedRoots.push({ root, host });
  await act(async () => {
    root.render(element);
  });
  return host;
}

afterEach(async () => {
  while (mountedRoots.length > 0) {
    const entry = mountedRoots.pop()!;
    await act(async () => {
      entry.root.unmount();
    });
    entry.host.remove();
  }
});

function createMockSimulateDataSource(responseBody: unknown): StudioDataSource {
  return createApiDataSource(
    new FlowsApiClient({
      baseUrl: '/api/flows',
      fetch: async () =>
        new Response(JSON.stringify(responseBody), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    }),
  );
}

describe('V31-P2-05 authoritative simulation provenance in Studio', () => {
  it('preserves authoritative REST simulation provenance for unpinned for_each lookup + inconclusive branch', async () => {
    const restPayload = {
      ok: true,
      dryRun: true,
      executedExternalWrites: 0,
      executedReadOnlyHooks: 0,
      finalStatus: 'succeeded',
      liveProviderVerified: false,
      simulatedDecisionPathVerified: false,
      requiredFixtures: ['lookup_order'],
      provenanceSummary: {
        executed: ['each_order', 'is_paid'],
        simulated: ['lookup_order'],
        pinned: [],
        suppressed: [],
        skipped: [],
        inconclusive: ['is_paid'],
        executedExternalWrites: 0,
      },
      provenance_summary: {
        executed: 2,
        simulated: 1,
        pinned: 0,
        suppressed: 0,
        skipped: 0,
        executed_external_writes: 0,
        inconclusive: ['is_paid'],
      },
      steps: [
        {
          nodeId: 'lookup_order',
          type: 'connect_tool',
          status: 'succeeded',
          usedPinData: false,
          skippedWrite: true,
          executionKind: 'simulated',
          execution_kind: 'simulated',
          durationMs: 2,
          output: {
            dryRun: true,
            simulated: true,
            skippedWrite: true,
            nodeId: 'lookup_order',
          },
        },
        {
          nodeId: 'is_paid',
          type: 'branch',
          status: 'succeeded',
          usedPinData: false,
          executionKind: 'executed',
          execution_kind: 'executed',
          inconclusive: true,
          dependsOnSyntheticSteps: ['lookup_order'],
          durationMs: 1,
          output: { result: false, port: 'false' },
        },
        {
          nodeId: 'each_order',
          type: 'for_each',
          status: 'succeeded',
          usedPinData: false,
          executionKind: 'executed',
          execution_kind: 'executed',
          durationMs: 4,
          output: { count: 1, batchCount: 1, results: [{ result: false, port: 'false' }] },
        },
      ],
    };

    const ds = createMockSimulateDataSource(restPayload);
    const run = await ds.simulateFlow('order-loop-check');

    expect(run.dryRun).toBe(true);
    expect(run.liveProviderVerified).toBe(false);
    expect(run.simulatedDecisionPathVerified).toBe(false);
    expect(run.requiredFixtures).toEqual(['lookup_order']);
    expect(run.provenanceSummary).toEqual({
      executed: 2,
      simulated: 1,
      pinned: 0,
      suppressed: 0,
      skipped: 0,
      executedExternalWrites: 0,
      inconclusive: ['is_paid'],
    });

    const lookupStep = run.steps!.find(s => s.nodeId === 'lookup_order')!;
    const branchStep = run.steps!.find(s => s.nodeId === 'is_paid')!;
    const loopStep = run.steps!.find(s => s.nodeId === 'each_order')!;

    expect(lookupStep.executionKind).toBe('simulated');
    expect(lookupStep.inconclusive).toBeUndefined();
    expect(branchStep.executionKind).toBe('executed');
    expect(branchStep.inconclusive).toBe(true);
    expect(branchStep.dependsOnSyntheticSteps).toEqual(['lookup_order']);

    // Authoritative classification: lookup stays Simulated (NEVER Suppressed), branch is Inconclusive (NEVER Executed).
    expect(classifyDryRunStepProvenance(lookupStep, run)).toMatchObject({
      kind: 'simulated',
      executionKind: 'simulated',
      inconclusive: false,
      label: 'Simulated',
      tone: 'info',
    });
    expect(classifyDryRunStepProvenance(branchStep, run)).toMatchObject({
      kind: 'inconclusive',
      executionKind: 'executed',
      inconclusive: true,
      label: 'Inconclusive',
      tone: 'warn',
      missingFixtures: ['lookup_order'],
    });
    expect(classifyDryRunStepProvenance(loopStep, run)).toMatchObject({
      kind: 'executed',
      executionKind: 'executed',
      inconclusive: false,
      label: 'Executed',
      tone: 'ok',
    });

    expect(isDecisionPathVerified(run)).toBe(false);
    expect(hasUnverifiedDecisionPath(run)).toBe(true);
    expect(getRequiredFixtures(run)).toEqual(['lookup_order']);
    expect(getInconclusiveStepIds(run)).toEqual(['is_paid']);

    const counts = summarizeDryRunProvenance(run.steps!, 0, run);
    expect(counts).toEqual({
      executed: 1,
      simulated: 1,
      pinned: 0,
      suppressed: 0,
      skipped: 0,
      inconclusive: 1,
    });
    expect(formatDryRunProvenanceSummary(counts)).toBe('1 executed · 1 simulated · 1 inconclusive');

    const host = await renderDom(
      <TestResultsPanel
        run={run}
        stale={false}
        busy={false}
        selectedNodeId="is_paid"
        selectedIndex={1}
        stepName={id => ({ lookup_order: 'Lookup order', is_paid: 'Is paid?', each_order: 'Each order' }[id] ?? id)}
        onSelectStep={() => {}}
        testData={{ kind: 'sample' }}
        recentEvents={[]}
        onChooseTestData={() => {}}
        onOpenCustomData={() => {}}
        editable
      />,
    );

    const banner = host.querySelector('.studio-test-inconclusive-banner');
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute('data-decision-path-verified')).toBe('false');
    expect(banner?.textContent).toContain('Decision path inconclusive');
    expect(banner?.textContent).toContain('Pin fixture for: lookup_order');

    const lookupButton = host.querySelector('button[data-provenance="simulated"]');
    expect(lookupButton).not.toBeNull();
    expect(lookupButton?.textContent).toContain('Lookup order');
    expect(lookupButton?.textContent).toContain('Simulated');
    expect(lookupButton?.textContent).not.toContain('Suppressed');
    expect(lookupButton?.textContent).not.toContain('Would run');

    const branchButton = host.querySelector('button[data-provenance="inconclusive"]');
    expect(branchButton).not.toBeNull();
    expect(branchButton?.getAttribute('data-inconclusive')).toBe('true');
    expect(branchButton?.textContent).toContain('Is paid?');
    expect(branchButton?.textContent).toContain('Inconclusive');
    expect(branchButton?.textContent).toContain('Needs fixture: lookup_order');
    expect(branchButton?.textContent).not.toContain('Executed');
    expect(branchButton?.querySelector('[data-tone="warn"]')?.textContent).toBe('Inconclusive');
    expect(branchButton?.querySelector('[data-tone="ok"]')).toBeNull();

    const detail = host.querySelector('.studio-test-step-detail');
    expect(detail?.textContent).toContain('Inconclusive');
    expect(detail?.textContent).toContain('Pin fixture for: lookup_order');
  });

  it('preserves snake_case REST provenance for the synthetic idempotencyKey write case and renders Suppressed + Inconclusive', async () => {
    const restPayload = {
      ok: true,
      dryRun: true,
      executed_external_writes: 0,
      final_status: 'succeeded',
      live_provider_verified: false,
      simulated_decision_path_verified: false,
      required_fixtures: ['lookup_order'],
      provenance_summary: {
        executed: 0,
        simulated: 1,
        pinned: 0,
        suppressed: 1,
        skipped: 0,
        executed_external_writes: 0,
        inconclusive: ['capture_payment'],
      },
      steps: [
        {
          node_id: 'lookup_order',
          type: 'query',
          status: 'succeeded',
          used_pin_data: false,
          skipped_write: true,
          execution_kind: 'simulated',
          duration_ms: 3,
          output: { dryRun: true, simulated: true, skippedWrite: true, nodeId: 'lookup_order' },
        },
        {
          node_id: 'capture_payment',
          type: 'connect_tool',
          status: 'succeeded',
          used_pin_data: false,
          skipped_write: true,
          execution_kind: 'suppressed',
          inconclusive: true,
          depends_on_synthetic_steps: ['lookup_order'],
          missing_fixtures: ['lookup_order', 'lookup_payment_intent'],
          duration_ms: 1,
          output: { dryRun: true, skippedWrite: true, nodeId: 'capture_payment' },
        },
      ],
    };

    const ds = createMockSimulateDataSource(restPayload);
    const run = await ds.simulateFlow('capture-with-synthetic-key');

    expect(run.liveProviderVerified).toBe(false);
    expect(run.simulatedDecisionPathVerified).toBe(false);
    expect(run.requiredFixtures).toEqual(['lookup_order']);
    expect(run.provenanceSummary?.inconclusive).toEqual(['capture_payment']);

    const lookupStep = run.steps!.find(s => s.nodeId === 'lookup_order')!;
    const captureStep = run.steps!.find(s => s.nodeId === 'capture_payment')!;

    expect(lookupStep.executionKind).toBe('simulated');
    expect(captureStep.executionKind).toBe('suppressed');
    expect(captureStep.inconclusive).toBe(true);
    expect(captureStep.dependsOnSyntheticSteps).toEqual(['lookup_order']);
    expect(captureStep.missingFixtures).toEqual(['lookup_order', 'lookup_payment_intent']);

    expect(classifyDryRunStepProvenance(lookupStep, run)).toMatchObject({
      kind: 'simulated',
      executionKind: 'simulated',
      label: 'Simulated',
    });
    expect(classifyDryRunStepProvenance(captureStep, run)).toMatchObject({
      kind: 'inconclusive',
      executionKind: 'suppressed',
      inconclusive: true,
      label: 'Inconclusive',
      tone: 'warn',
      missingFixtures: ['lookup_order', 'lookup_payment_intent'],
    });

    // Deterministic deduplicated merge across top-level requiredFixtures + per-step missingFixtures + dependsOnSyntheticSteps.
    expect(getRequiredFixtures(run)).toEqual(['lookup_order', 'lookup_payment_intent']);
    expect(isDecisionPathVerified(run)).toBe(false);

    const html = renderToStaticMarkup(
      <TestResultsPanel
        run={run}
        stale={false}
        busy={false}
        selectedNodeId="capture_payment"
        selectedIndex={1}
        stepName={id => id}
        onSelectStep={() => {}}
        testData={{ kind: 'sample' }}
        recentEvents={[]}
        onChooseTestData={() => {}}
        onOpenCustomData={() => {}}
        editable
      />,
    );

    expect(html).toContain('Decision path inconclusive');
    expect(html).toContain('lookup_order');
    expect(html).toContain('lookup_payment_intent');

    const captureBtn = /<button[^>]*data-execution-kind="suppressed"[\s\S]*?<\/button>/.exec(html)?.[0] ?? '';
    expect(captureBtn).toContain('data-provenance="inconclusive"');
    expect(captureBtn).toContain('data-inconclusive="true"');
    expect(captureBtn).toContain('>Suppressed</span>');
    expect(captureBtn).toContain('>Inconclusive</span>');
  });

  it('keeps verified pinned simulations clean with liveProviderVerified=false and simulatedDecisionPathVerified=true', async () => {
    const restPayload = {
      ok: true,
      dryRun: true,
      executedExternalWrites: 0,
      executedReadOnlyHooks: 0,
      finalStatus: 'succeeded',
      liveProviderVerified: false,
      simulatedDecisionPathVerified: true,
      requiredFixtures: [],
      provenance_summary: {
        executed: 1,
        simulated: 0,
        pinned: 1,
        suppressed: 1,
        skipped: 0,
        executed_external_writes: 0,
        inconclusive: [],
      },
      steps: [
        {
          nodeId: 'lookup_order',
          type: 'connect_tool',
          status: 'succeeded',
          usedPinData: true,
          execution_kind: 'pinned',
          output: { financial_status: 'paid', id: 'ord_123' },
        },
        {
          nodeId: 'is_paid',
          type: 'branch',
          status: 'succeeded',
          usedPinData: false,
          execution_kind: 'executed',
          output: { result: true, port: 'true' },
        },
        {
          nodeId: 'capture_payment',
          type: 'connect_tool',
          status: 'succeeded',
          usedPinData: false,
          skippedWrite: true,
          execution_kind: 'suppressed',
          output: { dryRun: true, skippedWrite: true, nodeId: 'capture_payment' },
        },
      ],
    };

    const ds = createMockSimulateDataSource(restPayload);
    const run = await ds.simulateFlow('verified-pinned-flow');

    expect(run.liveProviderVerified).toBe(false);
    expect(run.simulatedDecisionPathVerified).toBe(true);
    expect(run.requiredFixtures).toEqual([]);
    expect(isDecisionPathVerified(run)).toBe(true);
    expect(hasUnverifiedDecisionPath(run)).toBe(false);
    expect(getRequiredFixtures(run)).toEqual([]);

    expect(classifyDryRunStepProvenance(run.steps![0]!, run).kind).toBe('pinned');
    expect(classifyDryRunStepProvenance(run.steps![1]!, run).kind).toBe('executed');
    expect(classifyDryRunStepProvenance(run.steps![2]!, run).kind).toBe('suppressed');

    const html = renderToStaticMarkup(
      <TestResultsPanel
        run={run}
        stale={false}
        busy={false}
        selectedNodeId="is_paid"
        selectedIndex={1}
        stepName={id => id}
        onSelectStep={() => {}}
        testData={{ kind: 'sample' }}
        recentEvents={[]}
        onChooseTestData={() => {}}
        onOpenCustomData={() => {}}
        editable
      />,
    );

    expect(html).not.toContain('Decision path inconclusive');
    expect(html).not.toContain('studio-test-inconclusive-banner');
    expect(html).toContain('data-decision-path-verified="true"');
    expect(html).toContain('data-live-provider-verified="false"');
    expect(html).toContain('Simulated decision path verified · Live provider not verified.');
    expect(html).toContain('1 executed · 1 pinned · 1 suppressed');
    expect(html).not.toContain('Inconclusive');
  });

  it('classifies steps named only in run.provenanceSummary.inconclusive as Inconclusive and fails closed on contradictions', () => {
    const step: StudioRunStep = {
      nodeId: 'check_status',
      type: 'branch',
      status: 'succeeded',
      executionKind: 'executed',
      output: { result: false },
    };
    const run: StudioRun = {
      id: 'sim-summary-only',
      flowSlug: 'demo',
      status: 'succeeded',
      dryRun: true,
      executedExternalWrites: 0,
      simulatedDecisionPathVerified: true, // Contradictory claim; must fail closed.
      provenanceSummary: {
        executed: 1,
        simulated: 1,
        pinned: 0,
        suppressed: 0,
        skipped: 0,
        executedExternalWrites: 0,
        inconclusive: ['check_status'],
      },
      steps: [step],
    };

    expect(classifyDryRunStepProvenance(step, run)).toMatchObject({
      kind: 'inconclusive',
      executionKind: 'executed',
      inconclusive: true,
      label: 'Inconclusive',
      tone: 'warn',
    });
    expect(isDecisionPathVerified(run)).toBe(false);
    expect(hasUnverifiedDecisionPath(run)).toBe(true);
  });

  it('preserves authoritative provenance in testStep and standalone createStandaloneDataSource().simulateFlow end to end', async () => {
    const testStepDs = createApiDataSource(
      new FlowsApiClient({
        baseUrl: '/api/flows',
        fetch: async () =>
          new Response(
            JSON.stringify({
              ok: true,
              dryRun: true,
              executedExternalWrites: 0,
              nodeId: 'is_paid',
              type: 'branch',
              status: 'succeeded',
              durationMs: 2,
              usedPinData: false,
              execution_kind: 'executed',
              inconclusive: true,
              depends_on_synthetic_steps: ['lookup_order'],
              output: { result: false },
              inferredFields: [],
              upstreamStepsExecuted: 1,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      }),
    );

    const stepTest = await testStepDs.testStep!('demo', 'is_paid');
    expect(stepTest.executionKind).toBe('executed');
    expect(stepTest.inconclusive).toBe(true);
    expect(stepTest.dependsOnSyntheticSteps).toEqual(['lookup_order']);

    const standalone = createStandaloneDataSource();
    const readHash = `sha256:${'a'.repeat(64)}`;
    const writeHash = `sha256:${'b'.repeat(64)}`;
    const unpinnedLoopFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'v31-unpinned-loop',
      title: 'Unpinned loop order check',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        {
          id: 'each_order',
          type: 'for_each',
          items: { $expr: 'trigger.orders' },
          body: {
            nodes: [
              {
                id: 'lookup_order',
                type: 'connect_tool',
                tool: 'shopify_get_order',
                schemaHash: readHash,
                sideEffects: 'none',
                args: { order_id: { $expr: 'loop.item.id' } },
              },
              {
                id: 'is_paid',
                type: 'branch',
                condition: { op: 'eq', path: 'steps.lookup_order.output.financial_status', value: 'paid' },
              },
              {
                id: 'tag_paid',
                type: 'connect_tool',
                tool: 'shopify_add_order_tags',
                schemaHash: writeHash,
                sideEffects: 'idempotent',
                args: { order_id: { $expr: 'loop.item.id' }, tags: ['paid'] },
              },
            ],
            edges: [
              { from: 'lookup_order', port: 'out', to: 'is_paid' },
              { from: 'is_paid', port: 'true', to: 'tag_paid' },
            ],
          },
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'each_order' }],
    };

    await standalone.saveDraft(unpinnedLoopFlow);
    const unpinnedRun = await standalone.simulateFlow(unpinnedLoopFlow.slug, {
      triggerPayload: { orders: [{ id: 'ord_1' }] },
    });

    expect(unpinnedRun.liveProviderVerified).toBe(false);
    expect(unpinnedRun.simulatedDecisionPathVerified).toBe(false);
    expect(unpinnedRun.requiredFixtures).toEqual(['lookup_order']);
    expect(unpinnedRun.provenanceSummary?.inconclusive).toContain('is_paid');

    const unpinnedLookup = unpinnedRun.steps!.find(s => s.nodeId === 'lookup_order')!;
    const unpinnedBranch = unpinnedRun.steps!.find(s => s.nodeId === 'is_paid')!;
    expect(classifyDryRunStepProvenance(unpinnedLookup, unpinnedRun).kind).toBe('simulated');
    expect(classifyDryRunStepProvenance(unpinnedBranch, unpinnedRun).kind).toBe('inconclusive');
    expect(isDecisionPathVerified(unpinnedRun)).toBe(false);

    // Pinning start + lookup_order resolves the synthetic dependency without shadowing warnings and verifies the path.
    await standalone.setPinData!(unpinnedLoopFlow.slug, 'start', { orders: [{ id: 'ord_1' }] });
    await standalone.setPinData!(unpinnedLoopFlow.slug, 'lookup_order', { financial_status: 'paid' });
    const pinnedRun = await standalone.simulateFlow(unpinnedLoopFlow.slug);
    expect(pinnedRun.liveProviderVerified).toBe(false);
    expect(pinnedRun.simulatedDecisionPathVerified).toBe(true);
    expect(pinnedRun.requiredFixtures).toEqual([]);
    expect(isDecisionPathVerified(pinnedRun)).toBe(true);

    // Passing a custom triggerPayload that gets shadowed by static pinData fails closed via pinWarnings.
    const shadowedRun = await standalone.simulateFlow(unpinnedLoopFlow.slug, {
      triggerPayload: { orders: [{ id: 'ord_custom' }] },
    });
    expect(shadowedRun.simulatedDecisionPathVerified).toBe(false);
    expect(shadowedRun.pinWarnings?.length).toBeGreaterThan(0);
    expect(isDecisionPathVerified(shadowedRun)).toBe(false);

    // Synthetic idempotencyKey case in standalone simulator end to end.
    const syntheticKeyFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'v31-synthetic-idempotency-key',
      title: 'Synthetic idempotency key flow',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        {
          id: 'lookup_order',
          type: 'connect_tool',
          tool: 'shopify_get_order',
          schemaHash: readHash,
          sideEffects: 'none',
          args: { order_id: { $expr: 'trigger.order_id' } },
        },
        {
          id: 'capture_payment',
          type: 'connect_tool',
          tool: 'stripe_capture_payment',
          schemaHash: writeHash,
          sideEffects: 'non_idempotent',
          idempotencyKey: { $expr: 'steps.lookup_order.output.payment_intent_id' },
          args: { order_id: { $expr: 'trigger.order_id' } },
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'lookup_order' },
        { from: 'lookup_order', port: 'out', to: 'capture_payment' },
      ],
    };
    await standalone.saveDraft(syntheticKeyFlow);
    const syntheticKeyRun = await standalone.simulateFlow(syntheticKeyFlow.slug, {
      triggerPayload: { order_id: 'ord_99' },
    });
    expect(syntheticKeyRun.liveProviderVerified).toBe(false);
    expect(syntheticKeyRun.simulatedDecisionPathVerified).toBe(false);
    expect(syntheticKeyRun.requiredFixtures).toEqual(['lookup_order']);
    expect(syntheticKeyRun.provenanceSummary?.inconclusive).toContain('capture_payment');
    const syntheticCaptureStep = syntheticKeyRun.steps!.find(s => s.nodeId === 'capture_payment')!;
    expect(classifyDryRunStepProvenance(syntheticCaptureStep, syntheticKeyRun)).toMatchObject({
      kind: 'inconclusive',
      executionKind: 'suppressed',
      inconclusive: true,
    });

    // RunInspector also surfaces the inconclusive banner & badges for dry runs.
    const inspectorHost = await renderDom(
      <RunInspector
        dataSource={standalone}
        flowSlug={unpinnedLoopFlow.slug}
        runId={unpinnedRun.id}
        selectedNodeId="is_paid"
        editable={false}
        onRunChange={() => {}}
        onNodeChange={() => {}}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(inspectorHost.textContent).toContain('Decision path inconclusive');
    expect(inspectorHost.textContent).toContain('lookup_order');
  });
});
