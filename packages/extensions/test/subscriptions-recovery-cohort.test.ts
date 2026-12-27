import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { computeToolDigest, createEstateExtensionRegistry, validateExtensionManifest } from '../dist/index.js';
import { matchesJsonSchema } from '../dist/json-schema.js';

const registry = createEstateExtensionRegistry();
const descriptors = registry.exportConnectToolDescriptors();
const { title, ...discovery } = JSON.parse(readFileSync(
  new URL('./fixtures/subscriptions-recovery-cohort.json', import.meta.url), 'utf8',
));
const tool = 'subscriptions_recovery_cohort';
const routes = [
  ['subscriptions.recovery_cohort', tool, 'sha256:eacaae01545d85b47d138bab503f010185184d7fdad0fd7de7f523acd479ac2b'],
  ['subscriptions.recovery_cohort_connect', 'archway-subscriptions-reports__' + tool, 'sha256:e309364d8b8854b14757d07a223d53bcd5795bf062dfab68f1cc48f88e69c517'],
] as const;

test('adds two recovery cohort reads and preserves the previous Subscriptions manifest', () => {
  const current = registry.getManifest('subscriptions')!;
  assert.equal(current.version, '1.9.0');
  const previous = validateExtensionManifest({
    ...current, version: '1.7.0', queries: current.queries.filter(q =>
      !['subscriptions.paid_save_cohort', 'subscriptions.paid_save_cohort_connect'].includes(q.id) &&
      !routes.some(([id]) => id === q.id)),
  });
  assert.ok(previous.ok);
  assert.equal(previous.manifest_sha256, 'aaa8ac1900ce3b9e120f72be11d9d3ae873995a28c3d4195bded41a4d070c396');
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

test('binds each recovery report to one currency and a supported horizon without granting retries', () => {
  const input = { currency: 'KWD', horizon_days: 7 };
  const evidence = {
    ...input, as_of: '2026-12-01T12:00:00.000Z', window_start: '2026-09-02T12:00:00.000Z',
    coverage: 'first_failures_90d', amount_basis: 'gross_receipts', currency_minor_exponent: 3,
    has_evidence: true, has_mature_cohort: true, eligible: 32, pending: 4, recovered: 1,
    failed_minor: 96000, recovered_minor: 3000, recovery_rate_bps: 312,
  };
  for (const [, name] of routes) {
    const { inputSchema, outputSchema } = descriptors[name]!;
    for (const horizon_days of [7, 14, 30]) assert.ok(matchesJsonSchema({ ...input, horizon_days }, inputSchema));
    for (const bad of [
      {}, { currency: 'USD' }, { ...input, currency: 'kwd' }, { ...input, horizon_days: '7' },
      { ...input, horizon_days: 8 }, { ...input, tenantId: 'other' }, { ...input, retry: true },
    ]) assert.equal(matchesJsonSchema(bad, inputSchema), false);
    assert.ok(matchesJsonSchema(evidence, outputSchema));
    const pending = { ...evidence, eligible: 0, recovered: 0, failed_minor: 0, recovered_minor: 0, has_mature_cohort: false };
    assert.ok(matchesJsonSchema(Object.fromEntries(Object.entries(pending).filter(([k]) => k !== 'recovery_rate_bps')), outputSchema));
    for (const change of [
      { failed_minor: -1 }, { recovered_minor: 1.5 }, { coverage: 'reservations_only' },
      { recovery_rate_bps: 10001 }, { window_start: 'invalid' }, { amount_basis: 'profit' },
      { customer_id: 'private' }, { retryAllowed: true }, { pending: Number.MAX_SAFE_INTEGER + 1 },
    ]) assert.equal(matchesJsonSchema({ ...evidence, ...change }, outputSchema), false);
  }
});
