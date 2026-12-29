import { describe, expect, it } from 'vitest';
import { WEBHOOK_PROVIDERS } from '@archwayai/flows-config';
import { createApiDataSource, FlowsApiClient } from '../api-client';
import { flowToReactFlow, validateStudioUiMetadata } from '../graph';
import { buildNodePalette } from '../palette';
import { createStandaloneDataSource } from '../standalone-catalog';
import { changedStepIds, diffStudioFlowVersions } from '../version-diff';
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
    expect(changedStepIds(undefined, base).size).toBe(0);
    expect(changedStepIds(base, structuredClone(base)).size).toBe(0);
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
    expect(changedStepIds(base, modified)).toEqual(new Set(['start', 'shape', 'done']));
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

    const pinOnly = makeFlow({ pinData: { start: { name: 'Ada' } } });
    const pinDiff = diffStudioFlowVersions(base, pinOnly);
    expect(pinDiff.hasChanges).toBe(true);
    expect(pinDiff.pinDataChanged).toBe(true);

    const notesOnly = makeFlow({ ui: { notes: [{ id: 'n1', text: 'Explain branch', x: 10, y: 20 }] } });
    const notesDiff = diffStudioFlowVersions(base, notesOnly);
    expect(notesDiff.hasChanges).toBe(true);
    expect(notesDiff.notesChanged).toBe(true);
  });

  it('rejects malformed Studio ui metadata and duplicate note ids while guarding flowToReactFlow rendering', () => {
    expect(validateStudioUiMetadata({ notes: {} })).toContain('array');
    expect(validateStudioUiMetadata({ positions: { start: { x: 'bad', y: 0 } } })).toContain('finite');
    expect(
      validateStudioUiMetadata({
        notes: [
          { id: 'dup', text: 'first', x: 0, y: 0 },
          { id: 'dup', text: 'second', x: 20, y: 20 },
        ],
      }),
    ).toContain('duplicate');
    expect(validateStudioUiMetadata({ notes: [{ id: 'n1', text: 'ok', x: 10, y: 20 }] })).toBeNull();
    const malformed = makeFlow({ ui: { notes: {} as unknown as [] } });
    expect(() => flowToReactFlow(malformed)).not.toThrow();
    const dupNotes = makeFlow({
      ui: {
        notes: [
          { id: 'dup', text: 'first', x: 0, y: 0 },
          { id: 'dup', text: 'second', x: 20, y: 20 },
        ],
      },
    });
    const rendered = flowToReactFlow(dupNotes);
    expect(rendered.nodes.filter(n => n.id === '__note__:dup').length).toBe(1);
  });

  it('pins loadedVersionBySlug on viewer testStep and uses create-only semantics on createNewFlow', async () => {
    const requests: Array<{ url: string; method: string; body?: unknown }> = [];
    const flow = makeFlow({ slug: 'viewer-pin-check' });
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      requests.push({ url, method, body });
      if (method === 'GET' && url.endsWith('/v1/flows/viewer-pin-check')) {
        return new Response(JSON.stringify({ slug: flow.slug, loaded_version_id: 'ver_loaded_42', definition: flow }), { status: 200 });
      }
      if (method === 'POST' && url.endsWith('/v1/flows/viewer-pin-check/test-step')) {
        return new Response(JSON.stringify({ ok: true, dryRun: true, executedExternalWrites: 0, nodeId: 'shape', status: 'succeeded', durationMs: 1, usedPinData: false, output: { greeting: 'hi Grace' }, inferredFields: [], upstreamStepsExecuted: 0 }), { status: 200 });
      }
      if (method === 'POST' && url.endsWith('/v1/flows')) {
        return new Response(JSON.stringify({ ok: false, error: 'slug_already_exists' }), { status: 409 });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    };
    const ds = createApiDataSource(new FlowsApiClient({ baseUrl: 'http://127.0.0.1:4101', fetch: mockFetch }));
    await ds.getFlow('viewer-pin-check');
    await ds.testStep!('viewer-pin-check', 'shape');
    const stepCall = requests.find(r => r.url.endsWith('/test-step'));
    expect((stepCall?.body as Record<string, unknown>)?.flow_version_id).toBe('ver_loaded_42');

    await expect(ds.createNewFlow!(makeFlow({ slug: 'existing-slug' }))).rejects.toMatchObject({ status: 409 });
    expect(requests.some(r => r.url.includes('/versions'))).toBe(false);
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
