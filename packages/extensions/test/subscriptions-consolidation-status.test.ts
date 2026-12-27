import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { computeToolDigest, createEstateExtensionRegistry, validateExtensionManifest } from '../dist/index.js';
import { matchesJsonSchema } from '../dist/json-schema.js';

const registry = createEstateExtensionRegistry();
const descriptors = registry.exportConnectToolDescriptors();
const { title, ...discovery } = JSON.parse(readFileSync(
  new URL('./fixtures/subscriptions-consolidation-status.json', import.meta.url), 'utf8',
));
const tool = 'subscriptions_consolidation_status';
const routes = [
  ['subscriptions.consolidation_status', tool, 'sha256:687940f3a19b77105f602f2dd23453dc8f95b7f0a8ac23fc4f2de53f900dbfd8'],
  ['subscriptions.consolidation_status_connect', 'archway-subscriptions__' + tool, 'sha256:3492a69d35071065a7046c35cf1998f1b636fd16b732916bf589a181a455dac7'],
] as const;

test('pins only two read-only status lookups and reproduces every entry in 1.5.0', () => {
  const current = registry.getManifest('subscriptions')!;
  assert.equal(current.version, '1.9.0');
  const earlier = current.queries.filter(q => ![
    'subscriptions.gift_continuation', 'subscriptions.gift_continuation_connect',
    'subscriptions.paid_save_cohort', 'subscriptions.paid_save_cohort_connect',
    'subscriptions.recovery_cohort', 'subscriptions.recovery_cohort_connect',
  ].includes(q.id));
  const previous = validateExtensionManifest({
    ...current, version: '1.5.0', queries: earlier.filter(q => !routes.some(([id]) => id === q.id)),
  });
  assert.ok(previous.ok);
  assert.equal(previous.manifest_sha256, '13c276f5fca624d8da122ec49c80aea480e0b80c34a01a8a9ea8364eb2b79454');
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
  assert.deepEqual(Object.keys(descriptors).filter(name => name.includes('consolidation')).sort(),
    routes.map(([, name]) => name).sort());
});

test('only a single operation can be inspected and no status authorizes retry or confirms renewal', () => {
  const operationId = '01950000-0000-7000-8000-000000000034';
  for (const [, name] of routes) {
    const { inputSchema, outputSchema } = descriptors[name]!;
    assert.ok(matchesJsonSchema({ operationId }, inputSchema));
    for (const invalid of [
      {}, { operationId: 'unknown' }, { operationId: [operationId] }, { operationId, tenantId: operationId },
      { operationId, grantId: operationId }, { operationId, preview: true }, { operationId, approval: {} },
    ]) assert.equal(matchesJsonSchema(invalid, inputSchema), false);
    for (const status of ['reserved', 'review_required', 'withdrawn', 'unchanged', 'contracts_combined']) {
      const data = { status, renewals: 'not_assessed', retryAllowed: false };
      assert.ok(matchesJsonSchema(data, outputSchema));
      for (const patch of [
        { retryAllowed: true }, { retryAllowed: 'false' }, { renewals: 'paid' },
        { operationId }, { sourcePin: 'private' }, { status: 'completed' },
      ]) assert.equal(matchesJsonSchema({ ...data, ...patch }, outputSchema), false);
      for (const key of Object.keys(data)) {
        const partial = Object.fromEntries(Object.entries(data).filter(([k]) => k !== key));
        assert.equal(matchesJsonSchema(partial, outputSchema), false);
      }
    }
  }
});
