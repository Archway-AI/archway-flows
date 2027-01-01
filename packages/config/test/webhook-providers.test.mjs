import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PureTsFlowValidator,
  WEBHOOK_PROVIDERS,
  WEBHOOK_PROVIDER_IDS,
  buildWebhookProviderSampleEnvelope,
  getWebhookProvider,
  isWebhookProviderId,
} from '../dist/index.js';

const validator = new PureTsFlowValidator();

function webhookFlow(triggerExtra = {}, triggerType = 'webhook') {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'webhook-pack-check',
    title: 'Webhook Pack Check',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: triggerType, ...triggerExtra },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };
}

test('webhook provider catalog exposes all 17 providers with complete metadata', () => {
  assert.equal(WEBHOOK_PROVIDER_IDS.length, 17);
  assert.equal(WEBHOOK_PROVIDERS.length, 17);
  const seen = new Set();
  for (const id of WEBHOOK_PROVIDER_IDS) {
    assert.equal(isWebhookProviderId(id), true);
    const descriptor = getWebhookProvider(id);
    assert.ok(descriptor, `missing descriptor for ${id}`);
    assert.equal(seen.has(id), false);
    seen.add(id);
    assert.ok(descriptor.signatureHeader.length > 0);
    assert.ok(descriptor.commonEventTypes.length > 0);
    assert.ok(descriptor.commonEventTypes.includes(descriptor.sampleEventType), `${id} sampleEventType must be in commonEventTypes`);
    assert.equal(descriptor.requiresSecretRef, id !== 'archway');
    assert.equal(typeof descriptor.samplePayload, 'object');
    const env = buildWebhookProviderSampleEnvelope(descriptor);
    assert.equal(env.provider, id);
    assert.equal(env.eventType, descriptor.sampleEventType);
  }
  const hubspot = getWebhookProvider('hubspot');
  assert.ok(Array.isArray(hubspot?.samplePayload.items));
  const loopReturns = getWebhookProvider('loop_returns');
  assert.equal(loopReturns?.signatureHeader, 'X-Loop-Signature');
  assert.equal(loopReturns?.requiresSecretRef, true);
  const recharge = getWebhookProvider('recharge');
  assert.equal(recharge?.signatureHeader, 'X-Recharge-Webhook-Signature');
  assert.equal(recharge?.timestampHeader, 'X-Recharge-Webhook-Timestamp');
  assert.equal(recharge?.eventTypeHeader, 'X-Recharge-Topic');
  assert.equal(recharge?.replayWindowSec, 300);
  assert.equal(recharge?.requiresSecretRef, true);
  assert.match(recharge?.algorithm ?? '', /t=<unix>,v1=<hex>/);
  assert.match(recharge?.algorithm ?? '', /X-Recharge-Hmac-Sha256/);
  assert.match(recharge?.algorithm ?? '', /SHA-256\(secret \+ rawBody\)/);
  assert.match(recharge?.setupSummary ?? '', /X-Recharge-Webhook-Signature/);
  assert.match(recharge?.setupSummary ?? '', /X-Recharge-Webhook-Timestamp/);
  assert.match(recharge?.setupSummary ?? '', /X-Recharge-Hmac-Sha256/);
  const linear = getWebhookProvider('linear');
  assert.equal(linear?.samplePayload?.data?.identifier, 'DEMO-101');
  for (const provider of WEBHOOK_PROVIDERS) {
    assert.doesNotMatch(
      JSON.stringify(provider.samplePayload),
      /\bARC-\d+\b/,
      `${provider.id} samplePayload must not embed internal ARC-* ticket prefixes`,
    );
  }
  assert.equal(isWebhookProviderId('unknown_vendor'), false);
  assert.equal(getWebhookProvider('unknown_vendor'), undefined);
});

test('TS validator enforces webhook provider and eventTypes rules with Rust parity', () => {
  for (const provider of WEBHOOK_PROVIDER_IDS) {
    const res = validator.validateFlow(
      webhookFlow({ provider, eventTypes: ['orders/create', 'payment_intent.succeeded'] }),
    );
    assert.equal(res.ok, true, `${provider}: ${JSON.stringify(res.findings)}`);
  }

  for (const invalidExtra of [
    { provider: 'unknown_saas' },
    { provider: null },
    { provider: 42 },
    { provider: 'shopify', eventTypes: [] },
    { provider: 'shopify', eventTypes: ['dup', 'dup'] },
    { provider: 'shopify', eventTypes: ['invalid space'] },
    { provider: 'shopify', eventTypes: 'orders/create' },
  ]) {
    const res = validator.validateFlow(webhookFlow(invalidExtra));
    assert.equal(res.ok, false, JSON.stringify(invalidExtra));
    assert.ok(
      res.findings.some(f => f.rule === 'INVALID_WEBHOOK_TRIGGER'),
      JSON.stringify(res.findings),
    );
  }

  for (const nonWebhookExtra of [
    { provider: 'shopify' },
    { provider: null },
    { provider: 'constructor' },
    { eventTypes: [] },
    { eventTypes: ['orders/create'] },
  ]) {
    const res = validator.validateFlow(webhookFlow(nonWebhookExtra, 'manual'));
    assert.equal(res.ok, false, JSON.stringify(nonWebhookExtra));
    assert.ok(
      res.findings.some(f => f.rule === 'INVALID_WEBHOOK_TRIGGER'),
      JSON.stringify(res.findings),
    );
  }
});
