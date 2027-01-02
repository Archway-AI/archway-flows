import { describe, expect, it } from 'vitest';
import {
  allowedWebhookEnvelopeKeys,
  getWebhookEnvelopeFieldSpecs,
  normalizeExplicitProviderWebhookSample,
  normalizedWebhookProvider,
} from '../webhook-envelope';
import { collectExpressionSuggestions } from '../expression-autocomplete';
import { computeUpstreamPaths } from '../upstream-schema';
import { buildPreviewContext, previewExpression } from '../wasm-preview';
import { buildPreviewInput, resolveCodePreviewInput } from '../code-editor-utils';
import type { StudioFlow } from '../types';

const POLLUTED_STRIPE_PIN = {
  shopDomain: 'leak.myshopify.com',
  apiVersion: '2025-01',
  triggeredAt: '2026-12-30T10:00:00Z',
  headers: { x: 1 },
  bogusRoot: 'should-not-leak',
  provider: 'stripe',
  eventType: 'customer.subscription.deleted',
  payload: {
    data: {
      object: {
        id: 'sub_1',
      },
    },
  },
};

function makeStripeWebhookFlow(codeInput: unknown = { $expr: 'trigger.payload.data.object.id' }): StudioFlow {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'stripe-envelope-parity',
    title: 'Stripe envelope parity',
    tenant: { connectProfileSlug: 'default' },
    trigger: {
      id: 'trig',
      type: 'webhook',
      provider: 'stripe',
      eventTypes: ['customer.subscription.deleted'],
      title: 'Stripe subscription deleted',
    },
    nodes: [
      {
        id: 'inspect_step',
        type: 'code',
        title: 'Inspect Stripe webhook',
        language: 'javascript',
        sideEffects: 'none',
        input: codeInput,
        code: 'export default function run(input) {\n  return input;\n}',
      },
    ],
    edges: [{ from: 'trig', port: 'out', to: 'inspect_step' }],
    pinData: {
      trig: structuredClone(POLLUTED_STRIPE_PIN),
    },
  };
}

describe('webhook-envelope shared normalization', () => {
  it('computes exact provider-aware allowed envelope root keys matching the API contract', () => {
    const shopifyKeys = allowedWebhookEnvelopeKeys(' SHOPIFY ');
    expect([...shopifyKeys].sort()).toEqual([
      'apiVersion',
      'deliveryId',
      'eventType',
      'payload',
      'provider',
      'receivedAt',
      'shopDomain',
      'triggeredAt',
      'verified',
    ]);

    const stripeKeys = allowedWebhookEnvelopeKeys('stripe');
    expect([...stripeKeys].sort()).toEqual([
      'deliveryId',
      'eventType',
      'payload',
      'provider',
      'receivedAt',
      'verified',
    ]);

    const hubspotKeys = allowedWebhookEnvelopeKeys('hubspot');
    expect([...hubspotKeys].sort()).toEqual([
      'eventType',
      'payload',
      'provider',
      'receivedAt',
      'verified',
    ]);

    const postmarkKeys = allowedWebhookEnvelopeKeys('postmark');
    expect(postmarkKeys.has('deliveryId')).toBe(false);
    expect(postmarkKeys.has('shopDomain')).toBe(false);
  });

  it('normalizes explicit provider envelopes without mutating raw pins and leaves legacy webhooks untouched', () => {
    const original = structuredClone(POLLUTED_STRIPE_PIN);
    const normalized = normalizeExplicitProviderWebhookSample(
      { type: 'webhook', provider: ' STRIPE ' },
      original,
    ) as Record<string, unknown>;

    expect(normalized).toEqual({
      provider: 'stripe',
      eventType: 'customer.subscription.deleted',
      payload: { data: { object: { id: 'sub_1' } } },
    });
    expect(Object.hasOwn(normalized, 'shopDomain')).toBe(false);
    expect(Object.hasOwn(normalized, 'apiVersion')).toBe(false);
    expect(Object.hasOwn(normalized, 'triggeredAt')).toBe(false);
    expect(Object.hasOwn(normalized, 'headers')).toBe(false);
    expect(Object.hasOwn(normalized, 'bogusRoot')).toBe(false);
    expect(original.shopDomain).toBe('leak.myshopify.com');

    const rawPayloadWrapped = normalizeExplicitProviderWebhookSample(
      { type: 'webhook', provider: 'stripe' },
      { data: { object: { id: 'sub_raw_1' } } },
    );
    expect(rawPayloadWrapped).toEqual({
      payload: { data: { object: { id: 'sub_raw_1' } } },
    });

    const legacyPin = { body: { id: '1' }, headers: { 'x-test': '1' }, query: {} };
    expect(normalizeExplicitProviderWebhookSample({ type: 'webhook' }, legacyPin)).toBe(legacyPin);
    expect(normalizedWebhookProvider({ type: 'manual', provider: 'stripe' })).toBe('');
  });
});

describe('V23-P2-05 cross-consumer webhook envelope parity', () => {
  it('strips shopDomain, Shopify-only keys, and bogus root keys from a polluted Stripe pin across ALL FOUR Studio consumers while resolving payload.data.object.id', () => {
    const flow = makeStripeWebhookFlow();

    // 1. expression-autocomplete.ts
    const suggestions = collectExpressionSuggestions(flow, 'inspect_step').filter(item => item.source === 'trigger');
    const suggestionPaths = suggestions.map(item => item.path);
    expect(suggestionPaths).not.toContain('trigger.shopDomain');
    expect(suggestionPaths).not.toContain('trigger.apiVersion');
    expect(suggestionPaths).not.toContain('trigger.triggeredAt');
    expect(suggestionPaths).not.toContain('trigger.headers');
    expect(suggestionPaths).not.toContain('trigger.headers.x');
    expect(suggestionPaths).not.toContain('trigger.bogusRoot');
    const autocompleteSubId = suggestions.find(item => item.path === 'trigger.payload.data.object.id');
    expect(autocompleteSubId?.fromPinData).toBe(true);
    expect(autocompleteSubId?.preview).toBe('"sub_1"');

    // 2. upstream-schema.ts
    const upstreamPaths = computeUpstreamPaths(flow, 'inspect_step', []);
    const upstreamNames = upstreamPaths.map(item => item.path);
    expect(upstreamNames).not.toContain('trigger.shopDomain');
    expect(upstreamNames).not.toContain('trigger.apiVersion');
    expect(upstreamNames).not.toContain('trigger.triggeredAt');
    expect(upstreamNames).not.toContain('trigger.headers');
    expect(upstreamNames).not.toContain('trigger.headers.x');
    expect(upstreamNames).not.toContain('trigger.bogusRoot');
    const upstreamSubId = upstreamPaths.find(
      item => item.path === 'trigger.payload.data.object.id' && item.sampleSource === 'pinned',
    );
    expect(upstreamSubId?.sampleValue).toBe('sub_1');

    // 3. wasm-preview.ts
    const previewBundle = buildPreviewContext(flow, 'inspect_step', []);
    const previewTrigger = previewBundle.context.trigger as Record<string, unknown>;
    expect(Object.hasOwn(previewTrigger, 'shopDomain')).toBe(false);
    expect(Object.hasOwn(previewTrigger, 'apiVersion')).toBe(false);
    expect(Object.hasOwn(previewTrigger, 'triggeredAt')).toBe(false);
    expect(Object.hasOwn(previewTrigger, 'headers')).toBe(false);
    expect(Object.hasOwn(previewTrigger, 'bogusRoot')).toBe(false);
    expect(Object.hasOwn(previewBundle.triggerPayload as Record<string, unknown>, 'shopDomain')).toBe(false);
    expect(Object.hasOwn(previewBundle.triggerPayload as Record<string, unknown>, 'headers')).toBe(false);

    const subIdEval = previewExpression('trigger.payload.data.object.id', previewBundle.context, []);
    expect(subIdEval.ok).toBe(true);
    if (subIdEval.ok) expect(subIdEval.value).toBe('sub_1');

    const shopDomainEval = previewExpression('trigger.shopDomain', previewBundle.context, []);
    expect(shopDomainEval.ok).toBe(true);
    if (shopDomainEval.ok) expect(shopDomainEval.value ?? null).toBeNull();

    const headersEval = previewExpression('trigger.headers', previewBundle.context, []);
    expect(headersEval.ok).toBe(true);
    if (headersEval.ok) expect(headersEval.value ?? null).toBeNull();

    // 4. code-editor-utils.ts
    expect(resolveCodePreviewInput(flow, 'inspect_step')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload.data.object.id',
      value: 'sub_1',
    });

    const leakedShopDomainFlow = makeStripeWebhookFlow({ $expr: 'trigger.shopDomain' });
    expect(resolveCodePreviewInput(leakedShopDomainFlow, 'inspect_step')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.shopDomain',
      value: null,
    });

    const leakedHeadersFlow = makeStripeWebhookFlow({ $expr: 'trigger.headers' });
    expect(resolveCodePreviewInput(leakedHeadersFlow, 'inspect_step')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.headers',
      value: null,
    });

    const wholeTriggerFlow = makeStripeWebhookFlow({ $expr: 'trigger' });
    const wholeTriggerInput = buildPreviewInput(wholeTriggerFlow, 'inspect_step') as Record<string, unknown>;
    expect(wholeTriggerInput).toEqual({
      provider: 'stripe',
      eventType: 'customer.subscription.deleted',
      payload: { data: { object: { id: 'sub_1' } } },
    });
    expect(Object.hasOwn(wholeTriggerInput, 'shopDomain')).toBe(false);
    expect(Object.hasOwn(wholeTriggerInput, 'headers')).toBe(false);
  });

  it('keeps Shopify-only root keys for Shopify triggers while still stripping bogus root keys across all consumers', () => {
    const shopifyFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-envelope-parity',
      title: 'Shopify envelope parity',
      tenant: { connectProfileSlug: 'default' },
      trigger: {
        id: 'trig',
        type: 'webhook',
        provider: 'shopify',
        eventTypes: ['orders/paid'],
      },
      nodes: [
        {
          id: 'inspect_step',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'trigger' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
      ],
      edges: [{ from: 'trig', port: 'out', to: 'inspect_step' }],
      pinData: {
        trig: {
          provider: 'shopify',
          eventType: 'orders/paid',
          deliveryId: 'del_shop_1',
          shopDomain: 'demo.myshopify.com',
          apiVersion: '2026-10',
          triggeredAt: '2026-12-30T10:00:00Z',
          headers: { 'x-shopify-topic': 'orders/paid' },
          bogusRoot: 'drop-me',
          payload: { id: 42, name: '#1042' },
        },
      },
    };

    const upstreamNames = computeUpstreamPaths(shopifyFlow, 'inspect_step', []).map(p => p.path);
    expect(upstreamNames).toContain('trigger.shopDomain');
    expect(upstreamNames).toContain('trigger.apiVersion');
    expect(upstreamNames).toContain('trigger.triggeredAt');
    expect(upstreamNames).toContain('trigger.payload.name');
    expect(upstreamNames).not.toContain('trigger.headers');
    expect(upstreamNames).not.toContain('trigger.bogusRoot');

    const previewTrigger = buildPreviewContext(shopifyFlow, 'inspect_step', []).context.trigger as Record<string, unknown>;
    expect(previewTrigger.shopDomain).toBe('demo.myshopify.com');
    expect(previewTrigger.apiVersion).toBe('2026-10');
    expect(previewTrigger.triggeredAt).toBe('2026-12-30T10:00:00Z');
    expect(Object.hasOwn(previewTrigger, 'headers')).toBe(false);
    expect(Object.hasOwn(previewTrigger, 'bogusRoot')).toBe(false);

    const codeTrigger = buildPreviewInput(shopifyFlow, 'inspect_step') as Record<string, unknown>;
    expect(codeTrigger.shopDomain).toBe('demo.myshopify.com');
    expect(Object.hasOwn(codeTrigger, 'headers')).toBe(false);
    expect(Object.hasOwn(codeTrigger, 'bogusRoot')).toBe(false);
  });

  it('wraps raw payload pins under trigger.payload consistently across upstream-schema, wasm-preview, and code-editor-utils', () => {
    const rawStripeFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'stripe-raw-pin-parity',
      title: 'Stripe raw pin parity',
      tenant: { connectProfileSlug: 'default' },
      trigger: {
        id: 'trig',
        type: 'webhook',
        provider: 'stripe',
        eventTypes: ['customer.subscription.deleted'],
      },
      nodes: [
        {
          id: 'inspect_step',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'trigger.payload.data.object.id' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
      ],
      edges: [{ from: 'trig', port: 'out', to: 'inspect_step' }],
      pinData: {
        trig: {
          data: { object: { id: 'sub_raw_9' } },
        },
      },
    };

    const upstream = computeUpstreamPaths(rawStripeFlow, 'inspect_step', []);
    expect(upstream.some(p => p.path === 'trigger.data')).toBe(false);
    expect(
      upstream.find(p => p.path === 'trigger.payload.data.object.id' && p.sampleSource === 'pinned')?.sampleValue,
    ).toBe('sub_raw_9');

    const preview = buildPreviewContext(rawStripeFlow, 'inspect_step', []);
    expect(preview.context.trigger).toEqual({ payload: { data: { object: { id: 'sub_raw_9' } } } });

    expect(resolveCodePreviewInput(rawStripeFlow, 'inspect_step')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload.data.object.id',
      value: 'sub_raw_9',
    });
  });
});

describe('V24-P2-08 raw webhook sample classification & HubSpot array normalization across all 4 Studio consumers', () => {
  const RAW_HUBSPOT_OBJECT = { eventType: 'contact.creation', objectId: 27 };
  const RAW_HUBSPOT_ARRAY = [{ subscriptionType: 'contact.creation', objectId: 27 }];
  const RAW_SHOPIFY_OBJECT = { verified: true, id: 123, total_price: '99.00' };
  const POLLUTED_STRIPE_V24 = {
    provider: 'stripe',
    topic: 'payment_intent.succeeded',
    shopDomain: 'evil.myshopify.com',
    apiVersion: '2026-10',
    triggeredAt: '2026-12-30T10:00:00Z',
    headers: { 'stripe-signature': 't=1,v1=deadbeef' },
    bogus: 1,
    payload: { data: { object: { id: 'pi_123' } } },
  };

  function makeWebhookConsumerFlow(
    provider: string,
    pin: unknown,
    codeInput: unknown,
    eventTypes?: string[],
  ): StudioFlow {
    return {
      schema: 'archway.flows.definition.v1',
      slug: `v24-${provider}-parity`,
      title: `V24 ${provider} parity`,
      tenant: { connectProfileSlug: 'default' },
      trigger: {
        id: 'trig',
        type: 'webhook',
        provider,
        ...(eventTypes ? { eventTypes } : {}),
      },
      nodes: [
        {
          id: 'inspect_step',
          type: 'code',
          title: 'Inspect webhook',
          language: 'javascript',
          sideEffects: 'none',
          input: codeInput,
          code: 'export default function run(input) {\n  return input;\n}',
        },
      ],
      edges: [{ from: 'trig', port: 'out', to: 'inspect_step' }],
      pinData: {
        trig: structuredClone(pin),
      },
    };
  }

  it('classifies raw payloads with overlapping marker keys and HubSpot arrays cleanly without mutating or double-wrapping', () => {
    const rawHubspotObj = structuredClone(RAW_HUBSPOT_OBJECT);
    const normHubspotObj = normalizeExplicitProviderWebhookSample(
      { type: 'webhook', provider: 'hubspot' },
      rawHubspotObj,
    );
    expect(normHubspotObj).toEqual({
      payload: { eventType: 'contact.creation', objectId: 27 },
    });
    expect(
      normalizeExplicitProviderWebhookSample({ type: 'webhook', provider: 'hubspot' }, normHubspotObj),
    ).toEqual(normHubspotObj);

    const rawHubspotArr = structuredClone(RAW_HUBSPOT_ARRAY);
    const normHubspotArr = normalizeExplicitProviderWebhookSample(
      { type: 'webhook', provider: 'hubspot' },
      rawHubspotArr,
    );
    expect(normHubspotArr).toEqual({
      eventType: 'contact.creation',
      payload: { items: [{ subscriptionType: 'contact.creation', objectId: 27 }] },
    });
    expect(
      normalizeExplicitProviderWebhookSample({ type: 'webhook', provider: 'hubspot' }, normHubspotArr),
    ).toEqual(normHubspotArr);

    expect(
      normalizeExplicitProviderWebhookSample({ type: 'webhook', provider: 'hubspot' }, [
        { eventType: 'deal.creation', objectId: 55 },
      ]),
    ).toEqual({
      eventType: 'deal.creation',
      payload: { items: [{ eventType: 'deal.creation', objectId: 55 }] },
    });

    expect(
      normalizeExplicitProviderWebhookSample({ type: 'webhook', provider: 'hubspot' }, [{ objectId: 99 }]),
    ).toEqual({
      payload: { items: [{ objectId: 99 }] },
    });

    expect(
      normalizeExplicitProviderWebhookSample({ type: 'webhook', provider: 'hubspot' }, {
        provider: 'hubspot',
        deliveryId: 'stale_id',
        payload: [{ subscriptionType: 'contact.creation', objectId: 27 }],
      }),
    ).toEqual({
      provider: 'hubspot',
      eventType: 'contact.creation',
      payload: { items: [{ subscriptionType: 'contact.creation', objectId: 27 }] },
    });

    const normShopifyRaw = normalizeExplicitProviderWebhookSample(
      { type: 'webhook', provider: 'shopify' },
      structuredClone(RAW_SHOPIFY_OBJECT),
    );
    expect(normShopifyRaw).toEqual({
      payload: { verified: true, id: 123, total_price: '99.00' },
    });
    expect(
      normalizeExplicitProviderWebhookSample({ type: 'webhook', provider: 'shopify' }, normShopifyRaw),
    ).toEqual(normShopifyRaw);

    // Raw business objects that happen to carry a `payload` key without envelope metadata are still wrapped.
    expect(
      normalizeExplicitProviderWebhookSample(
        { type: 'webhook', provider: 'stripe' },
        { id: 123, payload: { foo: 'bar' } },
      ),
    ).toEqual({
      payload: { id: 123, payload: { foo: 'bar' } },
    });
    expect(
      normalizeExplicitProviderWebhookSample(
        { type: 'webhook', provider: 'stripe' },
        { id: 123, payload: 'raw-string' },
      ),
    ).toEqual({
      payload: { id: 123, payload: 'raw-string' },
    });

    // Prototype-inherited `payload` must never trigger envelope classification.
    const inheritedPayloadSample = Object.assign(
      Object.create({ payload: { inherited: true } }) as Record<string, unknown>,
      { eventType: 'contact.creation', objectId: 27 },
    );
    expect(
      normalizeExplicitProviderWebhookSample({ type: 'webhook', provider: 'hubspot' }, inheritedPayloadSample),
    ).toEqual({
      payload: inheritedPayloadSample,
    });

    // Polluted Stripe envelope is still recognized as an envelope and stripped to allowlisted keys.
    expect(
      normalizeExplicitProviderWebhookSample(
        { type: 'webhook', provider: 'stripe' },
        structuredClone(POLLUTED_STRIPE_V24),
      ),
    ).toEqual({
      provider: 'stripe',
      payload: { data: { object: { id: 'pi_123' } } },
    });
  });

  it('preserves trigger.payload.objectId (27) for raw HubSpot object {"eventType":"contact.creation","objectId":27} across ALL FOUR consumers', () => {
    const flow = makeWebhookConsumerFlow(
      'hubspot',
      RAW_HUBSPOT_OBJECT,
      { $expr: 'trigger.payload.objectId' },
      ['contact.creation'],
    );

    // 1. expression-autocomplete.ts
    const suggestions = collectExpressionSuggestions(flow, 'inspect_step').filter(s => s.source === 'trigger');
    const objIdSuggestion = suggestions.find(s => s.path === 'trigger.payload.objectId');
    expect(objIdSuggestion?.fromPinData).toBe(true);
    expect(objIdSuggestion?.preview).toBe('27');
    const evTypeSuggestion = suggestions.find(s => s.path === 'trigger.payload.eventType');
    expect(evTypeSuggestion?.fromPinData).toBe(true);
    expect(evTypeSuggestion?.preview).toBe('"contact.creation"');
    expect(suggestions.some(s => s.path === 'trigger.objectId')).toBe(false);

    // 2. upstream-schema.ts
    const upstream = computeUpstreamPaths(flow, 'inspect_step', []);
    expect(
      upstream.find(p => p.path === 'trigger.payload.objectId' && p.sampleSource === 'pinned')?.sampleValue,
    ).toBe(27);
    expect(
      upstream.find(p => p.path === 'trigger.payload.eventType' && p.sampleSource === 'pinned')?.sampleValue,
    ).toBe('contact.creation');
    expect(upstream.some(p => p.path === 'trigger.objectId')).toBe(false);

    // 3. wasm-preview.ts
    const preview = buildPreviewContext(flow, 'inspect_step', []);
    expect(preview.context.trigger).toEqual({
      payload: { eventType: 'contact.creation', objectId: 27 },
    });
    const evalObjId = previewExpression('trigger.payload.objectId', preview.context, []);
    expect(evalObjId.ok).toBe(true);
    if (evalObjId.ok) expect(evalObjId.value).toBe(27);

    // 4. code-editor-utils.ts
    expect(resolveCodePreviewInput(flow, 'inspect_step')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload.objectId',
      value: 27,
    });
  });

  it('wraps raw HubSpot array [{"subscriptionType":"contact.creation","objectId":27}] under trigger.payload.items across ALL FOUR consumers', () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'v24-hubspot-array-parity',
      title: 'V24 HubSpot array parity',
      tenant: { connectProfileSlug: 'default' },
      trigger: {
        id: 'trig',
        type: 'webhook',
        provider: 'hubspot',
        eventTypes: ['contact.creation'],
      },
      nodes: [
        {
          id: 'inspect_items',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'trigger.payload.items' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
        {
          id: 'each_event',
          type: 'for_each',
          items: { $expr: 'trigger.payload.items' },
          body: {
            nodes: [
              {
                id: 'inspect_item',
                type: 'code',
                language: 'javascript',
                sideEffects: 'none',
                input: { $expr: 'loop.item.objectId' },
                code: 'export default function run(input) {\n  return input;\n}',
              },
            ],
            edges: [],
          },
        },
      ],
      edges: [
        { from: 'trig', port: 'out', to: 'inspect_items' },
        { from: 'trig', port: 'out', to: 'each_event' },
      ],
      pinData: {
        trig: structuredClone(RAW_HUBSPOT_ARRAY),
      },
    };

    // 1. expression-autocomplete.ts
    const triggerSuggestions = collectExpressionSuggestions(flow, 'inspect_items').filter(s => s.source === 'trigger');
    const itemsSuggestion = triggerSuggestions.find(s => s.path === 'trigger.payload.items');
    expect(itemsSuggestion?.fromPinData).toBe(true);
    expect(itemsSuggestion?.type).toBe('array');
    const eventTypeSuggestion = triggerSuggestions.find(s => s.path === 'trigger.eventType');
    expect(eventTypeSuggestion?.fromPinData).toBe(true);
    expect(eventTypeSuggestion?.preview).toBe('"contact.creation"');

    const loopSuggestions = collectExpressionSuggestions(flow, 'inspect_item');
    const loopObjId = loopSuggestions.find(s => s.path === 'loop.item.objectId');
    expect(loopObjId?.fromPinData).toBe(true);
    expect(loopObjId?.preview).toBe('27');

    // 2. upstream-schema.ts
    const upstream = computeUpstreamPaths(flow, 'inspect_items', []);
    const upstreamItems = upstream.find(
      p => p.path === 'trigger.payload.items' && p.sampleSource === 'pinned',
    );
    expect(upstreamItems?.sampleValue).toEqual(RAW_HUBSPOT_ARRAY);
    expect((upstreamItems?.sampleValue as Array<{ objectId: number }>)[0]?.objectId).toBe(27);
    expect(
      upstream.find(p => p.path === 'trigger.eventType' && p.sampleSource === 'pinned')?.sampleValue,
    ).toBe('contact.creation');

    // 3. wasm-preview.ts
    const preview = buildPreviewContext(flow, 'inspect_items', []);
    expect(preview.context.trigger).toEqual({
      eventType: 'contact.creation',
      payload: { items: RAW_HUBSPOT_ARRAY },
    });
    const evalFirst = previewExpression('at(trigger.payload.items, 0)', preview.context, []);
    expect(evalFirst.ok).toBe(true);
    if (evalFirst.ok) {
      expect((evalFirst.value as { objectId: number }).objectId).toBe(27);
    }

    // 4. code-editor-utils.ts
    const resolvedItems = resolveCodePreviewInput(flow, 'inspect_items');
    expect(resolvedItems).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload.items',
      value: RAW_HUBSPOT_ARRAY,
    });
    expect(resolveCodePreviewInput(flow, 'inspect_item')).toEqual({
      kind: 'bound_pinned',
      expr: 'loop.item.objectId',
      value: 27,
    });
  });

  it('preserves trigger.payload.id (123) and trigger.payload.total_price ("99.00") for raw Shopify object {"verified":true,"id":123,"total_price":"99.00"} across ALL FOUR consumers', () => {
    const flow = makeWebhookConsumerFlow(
      'shopify',
      RAW_SHOPIFY_OBJECT,
      { $expr: 'trigger.payload' },
      ['orders/paid'],
    );

    // 1. expression-autocomplete.ts
    const suggestions = collectExpressionSuggestions(flow, 'inspect_step').filter(s => s.source === 'trigger');
    expect(suggestions.find(s => s.path === 'trigger.payload.id')?.preview).toBe('123');
    expect(suggestions.find(s => s.path === 'trigger.payload.id')?.fromPinData).toBe(true);
    expect(suggestions.find(s => s.path === 'trigger.payload.total_price')?.preview).toBe('"99.00"');
    expect(suggestions.find(s => s.path === 'trigger.payload.total_price')?.fromPinData).toBe(true);
    expect(suggestions.find(s => s.path === 'trigger.payload.verified')?.preview).toBe('true');
    expect(suggestions.find(s => s.path === 'trigger.verified')?.fromPinData).toBeUndefined();
    expect(suggestions.some(s => s.path === 'trigger.id')).toBe(false);
    expect(suggestions.some(s => s.path === 'trigger.total_price')).toBe(false);

    // 2. upstream-schema.ts
    const upstream = computeUpstreamPaths(flow, 'inspect_step', []);
    expect(
      upstream.find(p => p.path === 'trigger.payload.id' && p.sampleSource === 'pinned')?.sampleValue,
    ).toBe(123);
    expect(
      upstream.find(p => p.path === 'trigger.payload.total_price' && p.sampleSource === 'pinned')?.sampleValue,
    ).toBe('99.00');
    expect(
      upstream.find(p => p.path === 'trigger.payload.verified' && p.sampleSource === 'pinned')?.sampleValue,
    ).toBe(true);
    expect(upstream.find(p => p.path === 'trigger.verified')?.sampleSource).toBeUndefined();

    // 3. wasm-preview.ts
    const preview = buildPreviewContext(flow, 'inspect_step', []);
    const evalId = previewExpression('trigger.payload.id', preview.context, []);
    expect(evalId.ok).toBe(true);
    if (evalId.ok) expect(evalId.value).toBe(123);
    const evalPrice = previewExpression('trigger.payload.total_price', preview.context, []);
    expect(evalPrice.ok).toBe(true);
    if (evalPrice.ok) expect(evalPrice.value).toBe('99.00');

    // 4. code-editor-utils.ts
    expect(resolveCodePreviewInput(flow, 'inspect_step')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload',
      value: { verified: true, id: 123, total_price: '99.00' },
    });
  });

  it('still drops polluted root keys on Stripe envelopes while resolving trigger.payload.data.object.id ("pi_123") across ALL FOUR consumers', () => {
    const flow = makeWebhookConsumerFlow(
      'stripe',
      POLLUTED_STRIPE_V24,
      { $expr: 'trigger.payload.data.object.id' },
      ['payment_intent.succeeded'],
    );

    const autocompletePaths = collectExpressionSuggestions(flow, 'inspect_step')
      .filter(s => s.source === 'trigger')
      .map(s => s.path);
    for (const leaked of ['trigger.shopDomain', 'trigger.apiVersion', 'trigger.triggeredAt', 'trigger.headers', 'trigger.topic', 'trigger.bogus']) {
      expect(autocompletePaths).not.toContain(leaked);
    }
    expect(
      collectExpressionSuggestions(flow, 'inspect_step').find(s => s.path === 'trigger.payload.data.object.id')?.preview,
    ).toBe('"pi_123"');

    const upstream = computeUpstreamPaths(flow, 'inspect_step', []);
    const upstreamNames = upstream.map(p => p.path);
    for (const leaked of ['trigger.shopDomain', 'trigger.apiVersion', 'trigger.triggeredAt', 'trigger.headers', 'trigger.topic', 'trigger.bogus']) {
      expect(upstreamNames).not.toContain(leaked);
    }
    expect(
      upstream.find(p => p.path === 'trigger.payload.data.object.id' && p.sampleSource === 'pinned')?.sampleValue,
    ).toBe('pi_123');

    const preview = buildPreviewContext(flow, 'inspect_step', []);
    const evalPi = previewExpression('trigger.payload.data.object.id', preview.context, []);
    expect(evalPi.ok).toBe(true);
    if (evalPi.ok) expect(evalPi.value).toBe('pi_123');
    expect(Object.hasOwn(preview.context.trigger as Record<string, unknown>, 'shopDomain')).toBe(false);
    expect(Object.hasOwn(preview.context.trigger as Record<string, unknown>, 'bogus')).toBe(false);

    expect(resolveCodePreviewInput(flow, 'inspect_step')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload.data.object.id',
      value: 'pi_123',
    });
  });
});

describe('V24-P2-09 shared canonical unpinned webhook envelope field discovery', () => {
  it('derives allowedWebhookEnvelopeKeys directly from getWebhookEnvelopeFieldSpecs with zero drift', () => {
    for (const provider of ['shopify', 'stripe', 'hubspot', 'postmark', 'custom_vendor']) {
      const specs = getWebhookEnvelopeFieldSpecs(provider);
      const allowed = allowedWebhookEnvelopeKeys(provider);
      expect(specs.map(spec => spec.key).sort()).toEqual([...allowed].sort());
    }
  });

  it('discovers ALL canonical Shopify envelope fields (including shopDomain, apiVersion, triggeredAt) on unpinned Shopify flows across upstream-schema, expression-autocomplete, and wasm-preview', () => {
    const unpinnedShopifyFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'unpinned-shopify-v24',
      title: 'Unpinned Shopify webhook',
      tenant: { connectProfileSlug: 'default' },
      trigger: {
        id: 'trig',
        type: 'webhook',
        provider: 'shopify',
        eventTypes: ['orders/paid'],
      },
      nodes: [{ id: 'step_1', type: 'noop' }],
      edges: [{ from: 'trig', port: 'out', to: 'step_1' }],
    };

    const expectedShopifyRootPaths = [
      'trigger.provider',
      'trigger.eventType',
      'trigger.deliveryId',
      'trigger.shopDomain',
      'trigger.apiVersion',
      'trigger.triggeredAt',
      'trigger.receivedAt',
      'trigger.verified',
      'trigger.payload',
    ];

    const upstreamPaths = computeUpstreamPaths(unpinnedShopifyFlow, 'step_1', []);
    const upstreamSet = new Set(upstreamPaths.map(p => p.path));
    for (const expectedPath of expectedShopifyRootPaths) {
      expect(upstreamSet.has(expectedPath), `upstream-schema missing ${expectedPath}`).toBe(true);
    }
    expect(upstreamSet.has('trigger.headers')).toBe(false);
    expect(upstreamSet.has('trigger.topic')).toBe(false);

    const autocompletePaths = collectExpressionSuggestions(unpinnedShopifyFlow, 'step_1')
      .filter(s => s.source === 'trigger')
      .map(s => s.path);
    for (const expectedPath of expectedShopifyRootPaths) {
      expect(autocompletePaths, `expression-autocomplete missing ${expectedPath}`).toContain(expectedPath);
    }
    expect(autocompletePaths).not.toContain('trigger.headers');
    expect(autocompletePaths).not.toContain('trigger.topic');

    const preview = buildPreviewContext(unpinnedShopifyFlow, 'step_1', []);
    for (const expectedPath of [
      ...expectedShopifyRootPaths.filter(p => p !== 'trigger.payload'),
      'trigger.payload.name',
    ]) {
      const evaluated = previewExpression(expectedPath, preview.context, []);
      expect(evaluated.ok, `wasm-preview failed on ${expectedPath}: ${evaluated.ok ? '' : evaluated.error}`).toBe(true);
      if (evaluated.ok) {
        expect(evaluated.value, `wasm-preview returned null for ${expectedPath}`).not.toBeNull();
        expect(evaluated.value, `wasm-preview returned undefined for ${expectedPath}`).not.toBeUndefined();
      }
    }
    expect((preview.context.trigger as Record<string, unknown>).payload).toMatchObject({ name: '#1042' });

    // Non-Shopify providers never discover Shopify-only keys when unpinned.
    for (const provider of ['stripe', 'hubspot', 'postmark'] as const) {
      const otherFlow: StudioFlow = {
        ...unpinnedShopifyFlow,
        slug: `unpinned-${provider}-v24`,
        trigger: { id: 'trig', type: 'webhook', provider },
      };
      const otherUpstream = new Set(computeUpstreamPaths(otherFlow, 'step_1', []).map(p => p.path));
      const otherAutocomplete = new Set(
        collectExpressionSuggestions(otherFlow, 'step_1')
          .filter(s => s.source === 'trigger')
          .map(s => s.path),
      );
      for (const shopifyOnly of ['trigger.shopDomain', 'trigger.apiVersion', 'trigger.triggeredAt']) {
        expect(otherUpstream.has(shopifyOnly), `${provider} upstream leaked ${shopifyOnly}`).toBe(false);
        expect(otherAutocomplete.has(shopifyOnly), `${provider} autocomplete leaked ${shopifyOnly}`).toBe(false);
      }
      const expectDeliveryId = provider === 'stripe';
      expect(otherUpstream.has('trigger.deliveryId')).toBe(expectDeliveryId);
      expect(otherAutocomplete.has('trigger.deliveryId')).toBe(expectDeliveryId);
    }
  });
});

describe('V25-P2-04 ambiguous raw webhook samples with both payload and overlapping keys across all 4 Studio consumers', () => {
  const AMBIGUOUS_RAW_HUBSPOT = { eventType: 'change', objectId: 42, payload: { x: 1 } };
  const AMBIGUOUS_RAW_SHOPIFY = { verified: true, id: 123, payload: { x: 1 } };

  function makeAmbiguousWebhookFlow(
    provider: string,
    pin: unknown,
    codeInput: unknown,
    eventTypes: string[],
  ): StudioFlow {
    return {
      schema: 'archway.flows.definition.v1',
      slug: `v25-${provider}-ambiguous-raw`,
      title: `V25 ${provider} ambiguous raw`,
      tenant: { connectProfileSlug: 'default' },
      trigger: {
        id: 'trig',
        type: 'webhook',
        provider,
        eventTypes,
      },
      nodes: [
        {
          id: 'inspect_step',
          type: 'code',
          title: 'Inspect ambiguous raw webhook',
          language: 'javascript',
          sideEffects: 'none',
          input: codeInput,
          code: 'export default function run(input) {\n  return input;\n}',
        },
      ],
      edges: [{ from: 'trig', port: 'out', to: 'inspect_step' }],
      pinData: {
        trig: structuredClone(pin),
      },
    };
  }

  it('classifies ambiguous raw payloads with business keys as raw while keeping strong polluted-envelope sanitation', () => {
    const hsRaw = structuredClone(AMBIGUOUS_RAW_HUBSPOT);
    const hsNormalized = normalizeExplicitProviderWebhookSample({ type: 'webhook', provider: 'hubspot' }, hsRaw);
    expect(hsNormalized).toEqual({
      payload: { eventType: 'change', objectId: 42, payload: { x: 1 } },
    });
    expect(
      normalizeExplicitProviderWebhookSample({ type: 'webhook', provider: 'hubspot' }, hsNormalized),
    ).toEqual(hsNormalized);

    const shopifyRaw = structuredClone(AMBIGUOUS_RAW_SHOPIFY);
    const shopifyNormalized = normalizeExplicitProviderWebhookSample({ type: 'webhook', provider: 'shopify' }, shopifyRaw);
    expect(shopifyNormalized).toEqual({
      payload: { verified: true, id: 123, payload: { x: 1 } },
    });
    expect(
      normalizeExplicitProviderWebhookSample({ type: 'webhook', provider: 'shopify' }, shopifyNormalized),
    ).toEqual(shopifyNormalized);

    // Combined generic envelope-like keys + unknown business key without explicit Flows provenance stays raw.
    expect(
      normalizeExplicitProviderWebhookSample(
        { type: 'webhook', provider: 'hubspot' },
        { eventType: 'change', verified: true, objectId: 42, payload: { x: 1 } },
      ),
    ).toEqual({
      payload: { eventType: 'change', verified: true, objectId: 42, payload: { x: 1 } },
    });

    // Non-Flows vendor `provider` value + unknown business key stays raw.
    expect(
      normalizeExplicitProviderWebhookSample(
        { type: 'webhook', provider: 'shopify' },
        { provider: 'fedex', id: 123, payload: { x: 1 } },
      ),
    ).toEqual({
      payload: { provider: 'fedex', id: 123, payload: { x: 1 } },
    });

    // Raw Linear-style payload containing `webhookId` + unknown business keys stays raw.
    expect(
      normalizeExplicitProviderWebhookSample(
        { type: 'webhook', provider: 'linear' },
        { action: 'create', type: 'Issue', webhookId: 'wh_linear_01', payload: { x: 1 } },
      ),
    ).toEqual({
      payload: { action: 'create', type: 'Issue', webhookId: 'wh_linear_01', payload: { x: 1 } },
    });

    // Raw payload with `receivedAt` alone + unknown business key stays raw.
    expect(
      normalizeExplicitProviderWebhookSample(
        { type: 'webhook', provider: 'hubspot' },
        { receivedAt: '2026-12-30T00:00:00Z', id: 123, payload: { x: 1 } },
      ),
    ).toEqual({
      payload: { receivedAt: '2026-12-30T00:00:00Z', id: 123, payload: { x: 1 } },
    });

    // Prototype-inherited strong envelope keys must never classify a raw sample as a Flows envelope.
    const inheritedStrongMarkers = Object.assign(
      Object.create({
        provider: 'hubspot',
        shopDomain: 'evil.myshopify.com',
        deliveryId: 'del_inherited',
        receivedAt: '2026-12-30T00:00:00Z',
      }) as Record<string, unknown>,
      { eventType: 'change', objectId: 42, payload: { x: 1 } },
    );
    expect(
      normalizeExplicitProviderWebhookSample({ type: 'webhook', provider: 'hubspot' }, inheritedStrongMarkers),
    ).toEqual({
      payload: inheritedStrongMarkers,
    });

    // Strong Flows envelope markers with unknown keys still sanitize cleanly.
    expect(
      normalizeExplicitProviderWebhookSample(
        { type: 'webhook', provider: 'hubspot' },
        {
          receivedAt: '2026-12-30T00:00:00Z',
          verified: true,
          bogus: 'drop-me',
          payload: { items: [{ objectId: 42 }] },
        },
      ),
    ).toEqual({
      receivedAt: '2026-12-30T00:00:00Z',
      verified: true,
      payload: { items: [{ objectId: 42 }] },
    });

    // Clean/legacy envelopes whose every root key is in the known envelope universe still sanitize cleanly.
    expect(
      normalizeExplicitProviderWebhookSample(
        { type: 'webhook', provider: 'stripe' },
        {
          eventType: 'payment_intent.succeeded',
          shopDomain: 'leak.myshopify.com',
          headers: { 'stripe-signature': 't=1,v1=abc' },
          webhookId: 'wh_legacy',
          payload: { id: 'pi_1' },
        },
      ),
    ).toEqual({
      eventType: 'payment_intent.succeeded',
      payload: { id: 'pi_1' },
    });
  });

  it('preserves objectId, eventType, and nested payload.x for raw HubSpot {"eventType":"change","objectId":42,"payload":{"x":1}} across ALL FOUR consumers', () => {
    const flow = makeAmbiguousWebhookFlow(
      'hubspot',
      AMBIGUOUS_RAW_HUBSPOT,
      { $expr: 'trigger.payload' },
      ['contact.propertyChange'],
    );

    // 1. expression-autocomplete.ts
    const suggestions = collectExpressionSuggestions(flow, 'inspect_step').filter(s => s.source === 'trigger');
    expect(suggestions.find(s => s.path === 'trigger.payload.objectId')?.fromPinData).toBe(true);
    expect(suggestions.find(s => s.path === 'trigger.payload.objectId')?.preview).toBe('42');
    expect(suggestions.find(s => s.path === 'trigger.payload.eventType')?.fromPinData).toBe(true);
    expect(suggestions.find(s => s.path === 'trigger.payload.eventType')?.preview).toBe('"change"');
    expect(suggestions.find(s => s.path === 'trigger.payload.payload.x')?.fromPinData).toBe(true);
    expect(suggestions.find(s => s.path === 'trigger.payload.payload.x')?.preview).toBe('1');
    expect(suggestions.find(s => s.path === 'trigger.eventType')?.fromPinData).toBeUndefined();
    expect(suggestions.some(s => s.path === 'trigger.objectId')).toBe(false);

    // 2. upstream-schema.ts
    const upstream = computeUpstreamPaths(flow, 'inspect_step', []);
    expect(
      upstream.find(p => p.path === 'trigger.payload.objectId' && p.sampleSource === 'pinned')?.sampleValue,
    ).toBe(42);
    expect(
      upstream.find(p => p.path === 'trigger.payload.eventType' && p.sampleSource === 'pinned')?.sampleValue,
    ).toBe('change');
    expect(
      upstream.find(p => p.path === 'trigger.payload.payload.x' && p.sampleSource === 'pinned')?.sampleValue,
    ).toBe(1);
    expect(upstream.find(p => p.path === 'trigger.eventType')?.sampleSource).toBeUndefined();
    expect(upstream.some(p => p.path === 'trigger.objectId')).toBe(false);

    // 3. wasm-preview.ts
    const preview = buildPreviewContext(flow, 'inspect_step', []);
    expect(preview.context.trigger).toEqual({
      payload: { eventType: 'change', objectId: 42, payload: { x: 1 } },
    });
    const evalObjectId = previewExpression('trigger.payload.objectId', preview.context, []);
    expect(evalObjectId.ok).toBe(true);
    if (evalObjectId.ok) expect(evalObjectId.value).toBe(42);
    const evalNestedX = previewExpression('trigger.payload.payload.x', preview.context, []);
    expect(evalNestedX.ok).toBe(true);
    if (evalNestedX.ok) expect(evalNestedX.value).toBe(1);

    // 4. code-editor-utils.ts
    expect(resolveCodePreviewInput(flow, 'inspect_step')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload',
      value: { eventType: 'change', objectId: 42, payload: { x: 1 } },
    });
    const objIdFlow = makeAmbiguousWebhookFlow(
      'hubspot',
      AMBIGUOUS_RAW_HUBSPOT,
      { $expr: 'trigger.payload.objectId' },
      ['contact.propertyChange'],
    );
    expect(resolveCodePreviewInput(objIdFlow, 'inspect_step')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload.objectId',
      value: 42,
    });
  });

  it('preserves id, verified, and nested payload.x for raw Shopify {"verified":true,"id":123,"payload":{"x":1}} across ALL FOUR consumers', () => {
    const flow = makeAmbiguousWebhookFlow(
      'shopify',
      AMBIGUOUS_RAW_SHOPIFY,
      { $expr: 'trigger.payload' },
      ['orders/paid'],
    );

    // 1. expression-autocomplete.ts
    const suggestions = collectExpressionSuggestions(flow, 'inspect_step').filter(s => s.source === 'trigger');
    expect(suggestions.find(s => s.path === 'trigger.payload.id')?.fromPinData).toBe(true);
    expect(suggestions.find(s => s.path === 'trigger.payload.id')?.preview).toBe('123');
    expect(suggestions.find(s => s.path === 'trigger.payload.verified')?.fromPinData).toBe(true);
    expect(suggestions.find(s => s.path === 'trigger.payload.verified')?.preview).toBe('true');
    expect(suggestions.find(s => s.path === 'trigger.payload.payload.x')?.fromPinData).toBe(true);
    expect(suggestions.find(s => s.path === 'trigger.payload.payload.x')?.preview).toBe('1');
    expect(suggestions.find(s => s.path === 'trigger.verified')?.fromPinData).toBeUndefined();
    expect(suggestions.some(s => s.path === 'trigger.id')).toBe(false);

    // 2. upstream-schema.ts
    const upstream = computeUpstreamPaths(flow, 'inspect_step', []);
    expect(
      upstream.find(p => p.path === 'trigger.payload.id' && p.sampleSource === 'pinned')?.sampleValue,
    ).toBe(123);
    expect(
      upstream.find(p => p.path === 'trigger.payload.verified' && p.sampleSource === 'pinned')?.sampleValue,
    ).toBe(true);
    expect(
      upstream.find(p => p.path === 'trigger.payload.payload.x' && p.sampleSource === 'pinned')?.sampleValue,
    ).toBe(1);
    expect(upstream.find(p => p.path === 'trigger.verified')?.sampleSource).toBeUndefined();
    expect(upstream.some(p => p.path === 'trigger.id')).toBe(false);

    // 3. wasm-preview.ts
    const preview = buildPreviewContext(flow, 'inspect_step', []);
    expect(preview.context.trigger).toEqual({
      payload: { verified: true, id: 123, payload: { x: 1 } },
    });
    const evalId = previewExpression('trigger.payload.id', preview.context, []);
    expect(evalId.ok).toBe(true);
    if (evalId.ok) expect(evalId.value).toBe(123);
    const evalNestedX = previewExpression('trigger.payload.payload.x', preview.context, []);
    expect(evalNestedX.ok).toBe(true);
    if (evalNestedX.ok) expect(evalNestedX.value).toBe(1);

    // 4. code-editor-utils.ts
    expect(resolveCodePreviewInput(flow, 'inspect_step')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload',
      value: { verified: true, id: 123, payload: { x: 1 } },
    });
    const idFlow = makeAmbiguousWebhookFlow(
      'shopify',
      AMBIGUOUS_RAW_SHOPIFY,
      { $expr: 'trigger.payload.id' },
      ['orders/paid'],
    );
    expect(resolveCodePreviewInput(idFlow, 'inspect_step')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload.id',
      value: 123,
    });
  });
});
