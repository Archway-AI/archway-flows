import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { computeToolDigest, createEstateExtensionRegistry, validateExtensionManifest } from '../dist/index.js';
import { matchesJsonSchema } from '../dist/json-schema.js';

const registry = createEstateExtensionRegistry();
const descriptors = registry.exportConnectToolDescriptors();
const { title, ...discovery } = JSON.parse(readFileSync(
  new URL('./fixtures/subscriptions-gift-continuation.json', import.meta.url), 'utf8',
));
const tool = 'subscriptions_gift_continuation';
const routes = [
  ['subscriptions.gift_continuation', tool, 'sha256:5473227f2a35f02a1e31fee5c2e68a63f7a09861f765563f8dbf1e760537e3e6'],
  ['subscriptions.gift_continuation_connect', 'archway-subscriptions-reports__' + tool, 'sha256:87c626cdb409314c5b2b25bdc595f944d1bc1b1c4bc82670a2cc754b2d0cde16'],
] as const;

test('adds only the two gift decision lookups to Subscriptions 1.6.0', () => {
  const current = registry.getManifest('subscriptions')!;
  assert.equal(current.version, '1.9.0');
  const previous = validateExtensionManifest({
    ...current, version: '1.6.0', queries: current.queries.filter(q =>
      !['subscriptions.paid_save_cohort', 'subscriptions.paid_save_cohort_connect'].includes(q.id) &&
      !['subscriptions.recovery_cohort', 'subscriptions.recovery_cohort_connect'].includes(q.id) &&
      !routes.some(([id]) => id === q.id)),
  });
  assert.ok(previous.ok);
  assert.equal(previous.manifest_sha256, '8898911527c2961d9f6a6c720eb595b46638e11d6cb836309474f2fe8fb69c54');
  assert.equal(discovery.name, tool);
  const kernel = registry.exportKernelToolSchemas();
  for (const [id, name, digest] of routes) {
    assert.equal(registry.getQuery(id)?.title, name === tool ? title : title + ' in Connect');
    assert.equal(registry.getAction(id), undefined);
    const wire = { ...discovery, name };
    assert.equal(computeToolDigest(wire), digest);
    assert.deepEqual(kernel[name], wire);
    assert.deepEqual(descriptors[name], {
      ...wire, extensionId: id, schemaHash: digest, appSlug: 'subscriptions',
      kind: 'query', sideEffects: 'none', defaultRisk: 'low',
    });
  }
  assert.deepEqual(Object.keys(descriptors).filter(name => name.includes(tool)).sort(),
    routes.map(([, name]) => name).sort());
});

test('takes only a UTC month and returns bounded decision counts without payment or checkout authority', () => {
  const month = '2026-11';
  const evidence = {
    as_of: '2026-12-02T10:30:00.000Z', month, coverage: 'decisions_only',
    evidence_end_exclusive: '2026-12-01T00:10:00.000Z', has_evidence: true,
    review_required: true, payments_verified: false, distinct_gifts: 4, decision_reviews: 5,
    gifts_requested: 3, requests: 4, withdrawn_before_request: 1,
    withdrawn_after_request: 1, gifts_handed_off: 2, handoffs: 2, unconfirmed: 1,
  };
  for (const [, name] of routes) {
    const { inputSchema, outputSchema } = descriptors[name]!;
    assert.ok(matchesJsonSchema({ month }, inputSchema));
    for (const input of [
      {}, { month: '2026-00' }, { month: '2026-13' }, { month: '2026-1' }, { month: '0000-11' },
      { month, tenantId: 'other' }, { month, customer_id: 'private' }, { month, retry: true },
      { month, evidence_end_exclusive: evidence.evidence_end_exclusive },
    ]) assert.equal(matchesJsonSchema(input, inputSchema), false);
    assert.ok(matchesJsonSchema(evidence, outputSchema));
    for (const change of [
      { coverage: 'paid' }, { payments_verified: true }, { paid_conversions: 2 }, { retryAllowed: true },
      { checkoutUrl: 'private' }, { customer_id: 'private' }, { testBinding: 'private' },
      { evidence_end_exclusive: 'tomorrow' }, { review_required: 'false' },
    ]) assert.equal(matchesJsonSchema({ ...evidence, ...change }, outputSchema), false);
    for (const [key, value] of Object.entries(evidence)) {
      const partial = Object.fromEntries(Object.entries(evidence).filter(([k]) => k !== key));
      assert.equal(matchesJsonSchema(partial, outputSchema), false, key);
      if (typeof value === 'number') {
        for (const count of [-1, 0.1, 50_001]) {
          assert.equal(matchesJsonSchema({ ...evidence, [key]: count }, outputSchema), false, key);
        }
      }
    }
  }
});
