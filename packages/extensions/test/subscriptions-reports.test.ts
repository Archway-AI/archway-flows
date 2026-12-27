import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { computeToolDigest, createEstateExtensionRegistry, validateExtensionManifest } from '../dist/index.js';
import { matchesJsonSchema } from '../dist/json-schema.js';

const registry = createEstateExtensionRegistry();
const descriptors = registry.exportConnectToolDescriptors();
const prefix = 'archway-subscriptions-reports__';
const fixture = JSON.parse(readFileSync(new URL('./fixtures/subscriptions-reports.json', import.meta.url), 'utf8'));
const pins = new Map([
  ['subscriptions_recovery_claims', 'sha256:e1c4bb8b6818c0c848f2f4d47a164a84d97a7f6b77116a4a1d9c9d43707812c1'],
  [prefix + 'subscriptions_recovery_claims', 'sha256:6594911f0f01d1a1d2f557d6e16ad313ccddb4a7e99281885fbbf15ce7fb1e9f'],
  ['subscriptions_monthly_retention', 'sha256:c803075a3d3024f57835faaaaff4db880889b46a063e964077adf5fbd8741996'],
  ['subscriptions_email_health', 'sha256:f03e539ab0f95711e0618db5b8023027fdcb0aa117375498a7845a8854e28c94'],
  [prefix + 'subscriptions_monthly_retention', 'sha256:4178f7bccdd7adc61681d33678fe52310cba9006af65be79b849d83c22f79b74'],
  [prefix + 'subscriptions_email_health', 'sha256:df8513fe5be993194b42a8fa30839da519f885ffec1cefaecbaafb1e2127c6b8'],
]);

test('pins both reporting paths to wire discovery and preserves every previous Subscriptions query', () => {
  const ids = new Set<string>();
  const kernel = registry.exportKernelToolSchemas();
  for (const { title, ...tool } of fixture) {
    for (const ns of ['', prefix]) {
      const name = ns + tool.name;
      const id = tool.name.replace(/^subscriptions_/, 'subscriptions.') + (ns ? '_connect' : '');
      ids.add(id);
      assert.equal(registry.getQuery(id)?.title, ns ? title + ' in Connect' : title);
      assert.equal(registry.getAction(id), undefined);
      const descriptor = { ...tool, name };
      assert.deepEqual(kernel[name], descriptor);
      assert.equal(computeToolDigest(descriptor), pins.get(name));
      assert.deepEqual(descriptors[name], {
        ...descriptor, extensionId: id, schemaHash: pins.get(name), appSlug: 'subscriptions',
        kind: 'query', sideEffects: 'none', defaultRisk: 'low',
      });
    }
  }
  assert.equal(ids.size, 6);
  const current = registry.getManifest('subscriptions')!;
  assert.equal(current.version, '1.9.0');
  const earlier = current.queries.filter(q => ![
    'subscriptions.consolidation_status', 'subscriptions.consolidation_status_connect',
    'subscriptions.gift_continuation', 'subscriptions.gift_continuation_connect',
    'subscriptions.paid_save_cohort', 'subscriptions.paid_save_cohort_connect',
    'subscriptions.recovery_cohort', 'subscriptions.recovery_cohort_connect',
  ].includes(q.id));
  const newIds = new Set(['subscriptions.recovery_claims', 'subscriptions.recovery_claims_connect']);
  const previous = validateExtensionManifest({
    ...current, version: '1.4.0', queries: earlier.filter(q => !newIds.has(q.id)),
  });
  assert.ok(previous.ok);
  assert.equal(previous.manifest_sha256, '62fcd7f1966cf4d540187f851450e4cd07a71849d52623bcdb6fff6d77771231');
  const prior = validateExtensionManifest({
    ...current, version: '1.3.0', queries: earlier.filter(q => !ids.has(q.id)),
  });
  assert.ok(prior.ok);
  assert.equal(prior.manifest_sha256, 'b435421f9c6ff2a2ea25b7f92d2f49e7f0525aeea9a2b303327a7e5cd2a33076');
});

test('keeps tenant identity and raw email details out of reporting inputs and results', () => {
  for (const ns of ['', prefix]) {
    const health = descriptors[ns + 'subscriptions_email_health']!;
    assert.ok(matchesJsonSchema({}, health.inputSchema));
    assert.equal(matchesJsonSchema({ tenantId: 'foreign' }, health.inputSchema), false);
    const state = {
      window_start: '2026-11-01T00:00:00Z', as_of: '2026-12-01T00:00:00Z',
      notifications_to_review: 2, guest_events_to_review: 0, gift_queue_to_review: 3,
      gifts_overdue_day: 3, gifts_held: 0, gifts_uncertain: 0, review_required: true,
    };
    assert.ok(matchesJsonSchema(state, health.outputSchema));
    assert.equal(matchesJsonSchema({ ...state, recipient: 'private' }, health.outputSchema), false);
    const monthly = descriptors[ns + 'subscriptions_monthly_retention']!;
    const args = { month: '2026-11', currency: 'JPY' };
    assert.ok(matchesJsonSchema(args, monthly.inputSchema));
    for (const change of [{ month: '2026-00' }, { currency: 'jpy' }, { tenant: 'foreign' }]) {
      assert.equal(matchesJsonSchema({ ...args, ...change }, monthly.inputSchema), false);
    }
    const data = {
      ...args, as_of: state.as_of, currency_minor_exponent: 0, opening_mrr_minor: 100,
      gross_retained_mrr_minor: 90, net_retained_mrr_minor: 120, ending_mrr_minor: 140,
      has_opening: true, gross_retention_bps: 9000, net_retention_bps: 12000,
    };
    assert.ok(matchesJsonSchema(data, monthly.outputSchema));
    for (const change of [{ gross_retention_bps: 10001 }, { ending_mrr_minor: 1.1 }, { net_retention_bps: Number.MAX_SAFE_INTEGER + 1 }]) {
      assert.equal(matchesJsonSchema({ ...data, ...change }, monthly.outputSchema), false);
    }
  }
});

test('keeps reservation coverage explicit, counts bounded and input tenant-free', () => {
  for (const ns of ['', prefix]) {
    const { inputSchema, outputSchema } = descriptors[ns + 'subscriptions_recovery_claims']!;
    const args = { threshold_minutes: 60 };
    assert.ok(matchesJsonSchema(args, inputSchema));
    for (const invalid of [{}, { ...args, tenantId: 'other' }, { ...args, resend: true },
      ...[0, 1.5, '60', 525601].map(threshold_minutes => ({ threshold_minutes }))]) {
      assert.equal(matchesJsonSchema(invalid, inputSchema), false);
    }
    const report = {
      ...args, as_of: '2026-11-16T08:00:00Z', coverage: 'reservations_only',
      has_evidence: true, review_required: true, claims: 2, pending: 1, unconfirmed: 0,
      refused: 1, rejected: 0, simulated: 0, branded_to_review: 1, shopify_to_review: 1, portal_to_review: 0,
      aged_for_review: 1, oldest_review_minutes: 60,
    };
    assert.ok(matchesJsonSchema(report, outputSchema));
    for (const change of [{ simulated: -1 }, { claims: 100001 }, { pending: -1 }, { rejected: 0.5 }, { ticket: 'x' },
      { coverage: 'delivered' }, { review_required: null }, { has_evidence: 'true' }]) {
      assert.equal(matchesJsonSchema({ ...report, ...change }, outputSchema), false);
    }
  }
});
