import { describe, expect, it } from 'vitest';
import {
  allowedWebhookEnvelopeKeys,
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
