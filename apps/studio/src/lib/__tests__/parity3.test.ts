import { describe, expect, it } from 'vitest';
import { WEBHOOK_PROVIDERS } from '@archwayai/flows-config';
import { buildNodePalette } from '../palette';
import { createStandaloneDataSource } from '../standalone-catalog';
import { diffStudioFlowVersions } from '../version-diff';
import type { StudioFlow } from '../types';

function makeFlow(overrides: Partial<StudioFlow> = {}): StudioFlow {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'diff-check',
    title: 'Diff check',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'shape', type: 'transform', input: {}, fields: { greeting: { $expr: 'concat("hi ", trigger.name)' } } },
    ],
    edges: [{ from: 'start', port: 'out', to: 'shape' }],
    pinData: { start: { name: 'Grace' } },
    ...overrides,
  };
}

describe('Parity #3 Studio capabilities', () => {
  it('exposes all third-party webhook providers directly in the node palette and quick-add search', () => {
    const items = buildNodePalette();
    const providerItems = items.filter(item => item.id.startsWith('webhook-provider:'));
    expect(providerItems.length).toBe(WEBHOOK_PROVIDERS.length - 1);
    const shopify = providerItems.find(item => item.id === 'webhook-provider:shopify');
    expect(shopify?.category).toBe('Triggers');
    expect(shopify?.type).toBe('webhook');
    expect(shopify?.defaults?.provider).toBe('shopify');
  });

  it('computes accurate structural version diffs between saved versions and current draft', () => {
    const base = makeFlow();
    const identical = diffStudioFlowVersions(base, structuredClone(base));
    expect(identical.hasChanges).toBe(false);

    const modified = makeFlow({
      trigger: { id: 'start', type: 'webhook', provider: 'stripe' },
      nodes: [
        { id: 'shape', type: 'transform', input: {}, fields: { greeting: 'updated' } },
        { id: 'done', type: 'noop', title: 'Done' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'shape' },
        { from: 'shape', port: 'out', to: 'done' },
      ],
    });
    const diff = diffStudioFlowVersions(base, modified);
    expect(diff.hasChanges).toBe(true);
    expect(diff.triggerChanged).toBe(true);
    expect(diff.triggerFrom).toBe('manual');
    expect(diff.triggerTo).toBe('webhook (stripe)');
    expect(diff.addedNodes.map(n => n.id)).toEqual(['done']);
    expect(diff.modifiedNodes.map(n => n.id)).toEqual(['shape']);
    expect(diff.removedNodes).toEqual([]);
    expect(diff.addedEdges).toBe(1);
    expect(diff.removedEdges).toBe(0);

    const tenantOnly = makeFlow({
      tenant: { connectProfileSlug: 'billing-prod' },
      errorFlowSlug: 'ops-error-handler',
    });
    const metaDiff = diffStudioFlowVersions(base, tenantOnly);
    expect(metaDiff.hasChanges).toBe(true);
    expect(metaDiff.tenantChanged).toBe(true);
    expect(metaDiff.errorFlowChanged).toBe(true);
  });

  it('executes single-step tests via standaloneDataSource without external writes', async () => {
    const ds = createStandaloneDataSource();
    const flow = makeFlow({ slug: 'single-step-standalone' });
    await ds.saveDraft(flow);
    const result = await ds.testStep!('single-step-standalone', 'shape', { definition: flow });
    expect(result.ok).toBe(true);
    expect(result.status).toBe('succeeded');
    expect(result.executedExternalWrites).toBe(0);
    expect(result.output).toEqual({ greeting: 'hi Grace' });
    expect(result.inferredFields.some(f => f.path === 'greeting')).toBe(true);
  });
});
