import { describe, expect, it } from 'vitest';
import {
  WEBHOOK_PROVIDERS,
  buildWebhookProviderSampleEnvelope,
  getWebhookProvider,
} from '@archwayai/flows-config';
import { computeUpstreamPaths } from '../upstream-schema';
import { validateStudioFlow } from '../validation';
import { buildPreviewContext, previewExpression } from '../wasm-preview';
import { applyTriggerUpdate, replaceTriggerType } from '../../components/FlowsStudioWorkspace';
import type { StudioFlow } from '../types';

function makeWebhookFlow(triggerExtras: Record<string, unknown>, pinData?: Record<string, unknown>): StudioFlow {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'webhook-provider-test',
    title: 'Webhook provider test',
    tenant: { connectProfileSlug: 'default' },
    trigger: {
      id: 'trig',
      type: 'webhook',
      ...triggerExtras,
    },
    nodes: [
      {
        id: 'step_noop',
        type: 'noop',
      },
    ],
    edges: [{ from: 'trig', port: 'out', to: 'step_noop' }],
    ...(pinData ? { pinData } : {}),
  };
}

describe('Provider webhook Studio integration', () => {
  it('exposes typed normalized envelope and inferred payload pills for declared providers', () => {
    const flow = makeWebhookFlow({
      provider: 'shopify',
      eventTypes: ['orders/create', 'orders/paid'],
    });
    const paths = computeUpstreamPaths(flow, 'step_noop', []);
    const byPath = new Map(paths.map(p => [p.path, p]));
    expect(byPath.get('trigger.provider')?.type).toBe('string');
    expect(byPath.get('trigger.eventType')?.type).toBe('string');
    expect(byPath.get('trigger.deliveryId')?.type).toBe('string');
    expect(byPath.get('trigger.shopDomain')?.type).toBe('string');
    expect(byPath.get('trigger.apiVersion')?.type).toBe('string');
    expect(byPath.get('trigger.triggeredAt')?.type).toBe('string');
    expect(byPath.get('trigger.verified')?.type).toBe('boolean');
    expect(byPath.get('trigger.payload.name')?.sampleValue).toBe('#1042');
    expect(byPath.get('trigger.payload.total_price')?.sampleValue).toBe('249.00');
  });

  it('normalizes raw HubSpot objects/arrays and raw Shopify objects in wasm-preview context and exposes Shopify unpinned metadata', () => {
    const unpinnedShopify = buildPreviewContext(makeWebhookFlow({ provider: 'shopify' }), 'step_noop', []);
    const unpinnedTrigger = unpinnedShopify.context.trigger as Record<string, unknown>;
    expect(typeof unpinnedTrigger.shopDomain).toBe('string');
    expect(typeof unpinnedTrigger.apiVersion).toBe('string');
    expect(typeof unpinnedTrigger.triggeredAt).toBe('string');

    const rawHubspotObjCtx = buildPreviewContext(
      makeWebhookFlow({ provider: 'hubspot' }, { trig: { eventType: 'contact.creation', objectId: 27 } }),
      'step_noop',
      [],
    );
    const objIdPreview = previewExpression('trigger.payload.objectId', rawHubspotObjCtx.context, []);
    expect(objIdPreview.ok).toBe(true);
    if (objIdPreview.ok) expect(objIdPreview.value).toBe(27);

    const rawHubspotArrCtx = buildPreviewContext(
      makeWebhookFlow({ provider: 'hubspot' }, { trig: [{ subscriptionType: 'contact.creation', objectId: 27 }] }),
      'step_noop',
      [],
    );
    const arrFirstPreview = previewExpression('at(trigger.payload.items, 0)', rawHubspotArrCtx.context, []);
    expect(arrFirstPreview.ok).toBe(true);
    if (arrFirstPreview.ok) {
      expect((arrFirstPreview.value as { objectId: number }).objectId).toBe(27);
    }
    const arrEventTypePreview = previewExpression('trigger.eventType', rawHubspotArrCtx.context, []);
    expect(arrEventTypePreview.ok).toBe(true);
    if (arrEventTypePreview.ok) expect(arrEventTypePreview.value).toBe('contact.creation');

    const rawShopifyObjCtx = buildPreviewContext(
      makeWebhookFlow({ provider: 'shopify' }, { trig: { verified: true, id: 123, total_price: '99.00' } }),
      'step_noop',
      [],
    );
    const shopifyIdPreview = previewExpression('trigger.payload.id', rawShopifyObjCtx.context, []);
    expect(shopifyIdPreview.ok).toBe(true);
    if (shopifyIdPreview.ok) expect(shopifyIdPreview.value).toBe(123);
    const shopifyTotalPreview = previewExpression('trigger.payload.total_price', rawShopifyObjCtx.context, []);
    expect(shopifyTotalPreview.ok).toBe(true);
    if (shopifyTotalPreview.ok) expect(shopifyTotalPreview.value).toBe('99.00');
  });

  it('V25-P2-04: preserves business fields on ambiguous raw HubSpot and Shopify samples containing both payload and overlapping keys in wasm-preview and upstream-schema', () => {
    const ambiguousHubspotFlow = makeWebhookFlow(
      { provider: 'hubspot' },
      { trig: { eventType: 'change', objectId: 42, payload: { x: 1 } } },
    );
    const hsCtx = buildPreviewContext(ambiguousHubspotFlow, 'step_noop', []);
    expect(hsCtx.context.trigger).toEqual({
      payload: { eventType: 'change', objectId: 42, payload: { x: 1 } },
    });
    const hsObjId = previewExpression('trigger.payload.objectId', hsCtx.context, []);
    expect(hsObjId.ok).toBe(true);
    if (hsObjId.ok) expect(hsObjId.value).toBe(42);
    const hsEventType = previewExpression('trigger.payload.eventType', hsCtx.context, []);
    expect(hsEventType.ok).toBe(true);
    if (hsEventType.ok) expect(hsEventType.value).toBe('change');
    const hsNestedX = previewExpression('trigger.payload.payload.x', hsCtx.context, []);
    expect(hsNestedX.ok).toBe(true);
    if (hsNestedX.ok) expect(hsNestedX.value).toBe(1);
    const hsUpstream = computeUpstreamPaths(ambiguousHubspotFlow, 'step_noop', []);
    expect(hsUpstream.find(p => p.path === 'trigger.payload.objectId' && p.sampleSource === 'pinned')?.sampleValue).toBe(42);
    expect(hsUpstream.find(p => p.path === 'trigger.payload.payload.x' && p.sampleSource === 'pinned')?.sampleValue).toBe(1);

    const ambiguousShopifyFlow = makeWebhookFlow(
      { provider: 'shopify' },
      { trig: { verified: true, id: 123, payload: { x: 1 } } },
    );
    const shopifyCtx = buildPreviewContext(ambiguousShopifyFlow, 'step_noop', []);
    expect(shopifyCtx.context.trigger).toEqual({
      payload: { verified: true, id: 123, payload: { x: 1 } },
    });
    const shopifyId = previewExpression('trigger.payload.id', shopifyCtx.context, []);
    expect(shopifyId.ok).toBe(true);
    if (shopifyId.ok) expect(shopifyId.value).toBe(123);
    const shopifyVerified = previewExpression('trigger.payload.verified', shopifyCtx.context, []);
    expect(shopifyVerified.ok).toBe(true);
    if (shopifyVerified.ok) expect(shopifyVerified.value).toBe(true);
    const shopifyNestedX = previewExpression('trigger.payload.payload.x', shopifyCtx.context, []);
    expect(shopifyNestedX.ok).toBe(true);
    if (shopifyNestedX.ok) expect(shopifyNestedX.value).toBe(1);
    const shopifyUpstream = computeUpstreamPaths(ambiguousShopifyFlow, 'step_noop', []);
    expect(shopifyUpstream.find(p => p.path === 'trigger.payload.id' && p.sampleSource === 'pinned')?.sampleValue).toBe(123);
    expect(shopifyUpstream.find(p => p.path === 'trigger.payload.payload.x' && p.sampleSource === 'pinned')?.sampleValue).toBe(1);
  });

  it('builds unpinned preview context matching provider envelope and HubSpot batch shape', () => {
    const shopifyFlow = makeWebhookFlow({ provider: 'shopify' });
    const shopifyCtx = buildPreviewContext(shopifyFlow, 'step_noop', []);
    expect((shopifyCtx.context.trigger as Record<string, unknown>).provider).toBe('shopify');
    expect((shopifyCtx.context.trigger as Record<string, unknown>).eventType).toBe('orders/paid');
    expect(((shopifyCtx.context.trigger as Record<string, unknown>).payload as Record<string, unknown>).name).toBe('#1042');

    const hubspotFlow = makeWebhookFlow({ provider: 'hubspot' });
    const hubspotPaths = computeUpstreamPaths(hubspotFlow, 'step_noop', []);
    expect(hubspotPaths.some(p => p.path === 'trigger.payload.items')).toBe(true);
    expect(hubspotPaths.some(p => p.path === 'trigger.deliveryId')).toBe(false);
    const hubspotCtx = buildPreviewContext(hubspotFlow, 'step_noop', []);
    const items = ((hubspotCtx.context.trigger as Record<string, unknown>).payload as Record<string, unknown>).items;
    expect(Array.isArray(items)).toBe(true);
    expect(Object.hasOwn(hubspotCtx.context.trigger as Record<string, unknown>, 'deliveryId')).toBe(false);

    const postmarkFlow = makeWebhookFlow({ provider: 'postmark' });
    const postmarkPaths = computeUpstreamPaths(postmarkFlow, 'step_noop', []);
    expect(postmarkPaths.some(p => p.path === 'trigger.deliveryId')).toBe(false);
    const postmarkCtx = buildPreviewContext(postmarkFlow, 'step_noop', []);
    expect(Object.hasOwn(postmarkCtx.context.trigger as Record<string, unknown>, 'deliveryId')).toBe(false);

    const legacyPinnedHubspot = makeWebhookFlow(
      { provider: 'hubspot' },
      {
        trig: {
          provider: 'hubspot',
          eventType: 'deal.propertyChange',
          deliveryId: 'stale_fake_id',
          verified: true,
          receivedAt: '2026-12-23T00:00:00.000Z',
          payload: { items: [{ eventId: 1, subscriptionType: 'deal.propertyChange' }] },
        },
      },
    );
    expect(computeUpstreamPaths(legacyPinnedHubspot, 'step_noop', []).some(p => p.path === 'trigger.deliveryId')).toBe(false);
    expect(Object.hasOwn(buildPreviewContext(legacyPinnedHubspot, 'step_noop', []).context.trigger as Record<string, unknown>, 'deliveryId')).toBe(false);
  });

  it('prunes trigger pinData without leaving undefined keys and clears webhook config on trigger type switch', () => {
    const shopifyMeta = getWebhookProvider('shopify')!;
    const pinnedFlow = makeWebhookFlow(
      { provider: 'shopify', eventTypes: ['orders/paid'] },
      { trig: buildWebhookProviderSampleEnvelope(shopifyMeta) },
    );

    const switchedProvider = applyTriggerUpdate(pinnedFlow, {
      id: 'trig',
      type: 'webhook',
      provider: 'hubspot',
    });
    expect(Object.hasOwn(switchedProvider, 'pinData')).toBe(false);
    expect(validateStudioFlow(switchedProvider).ok).toBe(true);

    const manualTrigger = replaceTriggerType(pinnedFlow.trigger, {
      id: 'trigger-manual',
      title: 'Manual trigger',
      category: 'Triggers',
      type: 'manual',
    });
    expect(Object.hasOwn(manualTrigger, 'provider')).toBe(false);
    expect(Object.hasOwn(manualTrigger, 'eventTypes')).toBe(false);
    const switchedType = applyTriggerUpdate(pinnedFlow, manualTrigger);
    expect(Object.hasOwn(switchedType, 'pinData')).toBe(false);
    expect(validateStudioFlow(switchedType).ok).toBe(true);
  });

  it('preserves legacy raw body/headers/query pills and preview context when provider is omitted', () => {
    const flow = makeWebhookFlow({});
    const paths = computeUpstreamPaths(flow, 'step_noop', []);
    const names = new Set(paths.map(p => p.path));
    expect(names.has('trigger.body')).toBe(true);
    expect(names.has('trigger.headers')).toBe(true);
    expect(names.has('trigger.query')).toBe(true);
    expect(names.has('trigger.eventType')).toBe(false);
    const ctx = buildPreviewContext(flow, 'step_noop', []);
    expect(ctx.context.trigger).toEqual({ body: {}, headers: {}, query: {} });
  });

  it('prefers pinned trigger payload sample values over static defaults', () => {
    const flow = makeWebhookFlow(
      { provider: 'stripe', eventTypes: ['payment_intent.succeeded'] },
      {
        trig: {
          provider: 'stripe',
          eventType: 'payment_intent.succeeded',
          deliveryId: 'evt_custom_99',
          verified: true,
          receivedAt: '2026-12-23T00:00:00.000Z',
          payload: { id: 'evt_custom_99', type: 'payment_intent.succeeded', livemode: true },
        },
      },
    );
    const paths = computeUpstreamPaths(flow, 'step_noop', []);
    const byPath = new Map(paths.map(p => [p.path, p]));
    expect(byPath.get('trigger.deliveryId')?.sampleValue).toBe('evt_custom_99');
    expect(byPath.get('trigger.deliveryId')?.sampleSource).toBe('pinned');
    expect(byPath.get('trigger.payload.id')?.sampleValue).toBe('evt_custom_99');
  });

  it('validates every declared provider in the catalog, aligns sampleEventType, and rejects invalid triggers', () => {
    expect(WEBHOOK_PROVIDERS.length).toBe(17);
    for (const provider of WEBHOOK_PROVIDERS) {
      expect(getWebhookProvider(provider.id)?.id).toBe(provider.id);
      const envelope = buildWebhookProviderSampleEnvelope(provider);
      expect(envelope.eventType).toBe(provider.sampleEventType);
      const validFlow = makeWebhookFlow({
        provider: provider.id,
        eventTypes: provider.commonEventTypes.slice(0, 2),
      });
      const res = validateStudioFlow(validFlow);
      expect(res.findings.filter(f => f.rule === 'INVALID_WEBHOOK_TRIGGER')).toEqual([]);
      expect(res.ok).toBe(true);
    }
    const invalidFlow = makeWebhookFlow({
      provider: 'not_a_provider',
      eventTypes: ['bad event!'],
    });
    const invalidRes = validateStudioFlow(invalidFlow);
    expect(invalidRes.ok).toBe(false);
    expect(invalidRes.findings.some(f => f.rule === 'INVALID_WEBHOOK_TRIGGER')).toBe(true);
  });
});
