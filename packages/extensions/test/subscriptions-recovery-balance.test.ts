import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { simulateFlowDryRun } from '@archwayai/flows-config';
import { computeToolDigest, createEstateExtensionRegistry, validateExtensionManifest } from '../dist/index.js';
import { matchesJsonSchema } from '../dist/json-schema.js';

// Pinned from Subscriptions discovery. Connect qualifies the name before hashing.
const { title, ...discovered } = JSON.parse(readFileSync(
  new URL('./fixtures/subscriptions-review-recovery-balance.json', import.meta.url), 'utf8',
));
const direct = 'subscriptions_review_recovery_balance';
const prefix = 'archway-subscriptions-flows__';
const routes = [
  ['subscriptions.review_recovery_balance', direct, 'sha256:a94b27db489f8e507d9a5480d60db7c04f32609af47c8713069a55e084ecb88e'],
  ['subscriptions.review_recovery_balance_connect', prefix + direct, 'sha256:ba9d1711b551ffaa710ebc45cdbfe8879899909dd3e5bf1567a77c73a8786045'],
] as const;
const registry = createEstateExtensionRegistry();
const tools = registry.exportConnectToolDescriptors();
const flow = JSON.parse(readFileSync(
  new URL('../src/templates/subscriptions-dunning-recovery.flow.json', import.meta.url), 'utf8',
));

test('both names pin the recovery balance read and preserve every prior subscription entry', () => {
  assert.equal(discovered.name, direct);
  assert.equal(registry.getQuery(routes[0][0])?.title, title);
  const kernel = registry.exportKernelToolSchemas();
  for (const [id, name, digest] of routes) {
    const query = registry.getQuery(id)!;
    assert.equal(query.connectToolName ?? query.toolOrOperation, name);
    assert.equal(registry.getAction(id), undefined);
    const pin = { ...discovered, name };
    assert.deepEqual(kernel[name], pin);
    assert.equal(computeToolDigest(pin), digest);
    assert.deepEqual(tools[name], {
      ...pin, extensionId: id, schemaHash: digest, appSlug: 'subscriptions',
      kind: 'query', sideEffects: 'none', defaultRisk: 'low',
    });
  }
  assert.equal(tools[direct + '_connect'], undefined);
  const current = registry.getManifest('subscriptions')!;
  assert.equal(current.version, '1.9.0');
  const earlier = current.queries.filter(q => ![
    'subscriptions.consolidation_status', 'subscriptions.consolidation_status_connect',
    'subscriptions.gift_continuation', 'subscriptions.gift_continuation_connect',
    'subscriptions.paid_save_cohort', 'subscriptions.paid_save_cohort_connect',
    'subscriptions.recovery_cohort', 'subscriptions.recovery_cohort_connect',
  ].includes(q.id));
  const reports = new Set(['subscriptions.monthly_retention', 'subscriptions.monthly_retention_connect',
    'subscriptions.email_health', 'subscriptions.email_health_connect',
    'subscriptions.recovery_claims', 'subscriptions.recovery_claims_connect']);
  const prior = validateExtensionManifest({
    ...current, version: '1.2.0', queries: earlier.filter(q => !reports.has(q.id) && !routes.some(([id]) => id === q.id)),
  });
  assert.ok(prior.ok);
  assert.equal(prior.manifest_sha256, '4566fcb9c2915216fc963adbc9be485b27e322f6f3de2889c37301893eae4e0c');
});

test('reviews carry exact native amounts and exponents and never fit the old cents contract', () => {
  const old = tools[prefix + 'subscriptions_check_recovery_attempt']!;
  const { amount_due_cents, ...attempt } = flow.pinData.refresh_balance;
  assert.equal(amount_due_cents, 2500);
  assert.ok(matchesJsonSchema(flow.pinData.refresh_balance, old.outputSchema));
  for (const [, name] of routes) {
    const { inputSchema, outputSchema } = tools[name]!;
    const args = { contract_id: attempt.contract_id, billing_attempt_id: 'attempt_1' };
    assert.ok(matchesJsonSchema(args, inputSchema));
    for (const invalid of [{ contract_id: args.contract_id }, { ...args, billing_attempt_id: '' }, { ...args, approve: true }]) {
      assert.equal(matchesJsonSchema(invalid, inputSchema), false);
    }
    assert.equal(matchesJsonSchema(flow.pinData.refresh_balance, outputSchema), false);
    for (const [currency, currency_exponent, amount_due_minor] of [['JPY', 0, 2501], ['KWD', 3, 2501], ['USD', 2, 2501]] as const) {
      const review = { ...attempt, currency, currency_exponent, amount_due_minor, review_only: true };
      assert.ok(matchesJsonSchema(review, outputSchema));
      assert.ok(matchesJsonSchema({ ...review, contract_status: 'paused', attempt_matches: false }, outputSchema));
      assert.equal(matchesJsonSchema(review, old.outputSchema), false);
      for (const field of ['amount_due_minor', 'currency_exponent', 'review_only']) {
        const partial = { ...review };
        delete partial[field];
        assert.equal(matchesJsonSchema(partial, outputSchema), false);
      }
      for (const change of [
        { amount_due_minor: 0 }, { amount_due_minor: 2.501 }, { amount_due_minor: Number.MAX_SAFE_INTEGER + 1 }, { amount_due_cents },
        { currency_exponent: -1 }, { currency_exponent: 5 }, { currency_exponent: 1.5 },
        { review_only: false }, { dunning_status: 'retrying' }, { attempt_seq: 0 },
        { contract_status: 'cancelled' }, { charge_version: 0 }, { failed_attempt_count: 0 },
      ]) assert.equal(matchesJsonSchema({ ...review, ...change }, outputSchema), false);
    }
  }
});

test('the pinned cents workflow still skips the approved write and stops on rejection or expiry', async () => {
  for (const id of ['refresh_balance', 'confirm_balance']) {
    const step = flow.nodes.find((node: { id: string }) => node.id === id);
    assert.equal(step.tool, prefix + 'subscriptions_check_recovery_attempt');
    assert.equal(step.schemaHash, tools[step.tool]?.schemaHash);
  }
  for (const decision of ['approved', 'rejected', 'expired']) {
    const run = await simulateFlowDryRun(flow, decision === 'approved' ? {} : { pinData: { approve_retry: { decision } } });
    assert.ok(run.ok, run.error);
    assert.ok(run.steps.some(s => s.nodeId === 'approve_retry'));
    assert.deepEqual(run.steps.filter(s => s.nodeId === 'retry_billing').map(s => s.skippedWrite),
      decision === 'approved' ? [true] : []);
  }
});
