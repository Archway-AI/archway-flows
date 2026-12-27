import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { computeToolDigest, createEstateExtensionRegistry, validateExtensionManifest } from '../dist/index.js';
import { matchesJsonSchema } from '../dist/json-schema.js';

const registry = createEstateExtensionRegistry();
const descriptors = registry.exportConnectToolDescriptors();
const { title, ...discovery } = JSON.parse(readFileSync(
  new URL('./fixtures/subscriptions-paid-save-cohort.json', import.meta.url), 'utf8',
));
const tool = 'subscriptions_paid_save_cohort';
const routes = [
  ['subscriptions.paid_save_cohort', tool, 'sha256:77e01e7bd7025ac63eaf28026c58e72dc7bce489f61ad86c2c866805988b4b03'],
  ['subscriptions.paid_save_cohort_connect', 'archway-subscriptions-reports__' + tool, 'sha256:b26af5beeea206b362a42f85438307b86a06107242b9817b9724ba8873de9d25'],
] as const;

test('adds two paid retention reads and preserves the previous Subscriptions manifest', () => {
  const current = registry.getManifest('subscriptions')!;
  assert.equal(current.version, '1.9.0');
  const previous = validateExtensionManifest({
    ...current, version: '1.8.0', queries: current.queries.filter(q => !routes.some(([id]) => id === q.id)),
  });
  assert.ok(previous.ok);
  assert.equal(previous.manifest_sha256, '30b76abe2665641af0bc6c04d39d9b2fdc6d76e6a72dae8d61e09a668f0b4ffc');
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

test('accepts only the report dimensions and a bounded aggregate without customer identifiers', () => {
  const input = { currency: 'KWD', horizon_days: 30, offer_kind: 'delay_days' };
  const evidence = {
    ...input, as_of: '2026-12-01T12:00:00.000Z', window_start: '2026-06-04T12:00:00.000Z',
    coverage: 'first_customer_saves_180d', amount_basis: 'first_gross_receipt', currency_minor_exponent: 3,
    has_evidence: true, has_mature_cohort: true, eligible: 32, pending: 4, undated_cancellations: 1,
    paid: 3, paid_and_retained: 1, recancelled: 2, first_paid_minor: 9600, paid_retention_rate_bps: 312,
  };
  for (const [, name] of routes) {
    const { inputSchema, outputSchema } = descriptors[name]!;
    for (const horizon_days of [30, 60, 90]) {
      for (const offer_kind of ['discount_percent', 'skip_next_cycle', 'pause_subscription', 'swap_product', 'delay_days', 'stacked', 'other']) {
        assert.ok(matchesJsonSchema({ ...input, horizon_days, offer_kind }, inputSchema));
      }
    }
    for (const bad of [
      {}, { currency: 'KWD', horizon_days: 30 }, { ...input, currency: 'kwd' }, { ...input, horizon_days: '30' },
      { ...input, horizon_days: 14 }, { ...input, tenantId: 'other' }, { ...input, offer_kind: 'custom' },
      { ...input, retry: true }, { ...input, as_of: evidence.as_of },
    ]) assert.equal(matchesJsonSchema(bad, inputSchema), false);
    assert.ok(matchesJsonSchema(evidence, outputSchema));
    const pending = { ...evidence, eligible: 0, paid: 0, paid_and_retained: 0, recancelled: 0, first_paid_minor: 0, has_mature_cohort: false };
    assert.ok(matchesJsonSchema(Object.fromEntries(Object.entries(pending).filter(([k]) => k !== 'paid_retention_rate_bps')), outputSchema));
    for (const change of [
      { first_paid_minor: -1 }, { recancelled: 1.5 }, { coverage: 'reservations_only' }, { undated_cancellations: -1 },
      { paid_retention_rate_bps: 10001 }, { window_start: 'invalid' }, { amount_basis: 'profit' },
      { customer_id: 'private' }, { retryAllowed: true }, { pending: Number.MAX_SAFE_INTEGER + 1 },
    ]) assert.equal(matchesJsonSchema({ ...evidence, ...change }, outputSchema), false);
  }
});
