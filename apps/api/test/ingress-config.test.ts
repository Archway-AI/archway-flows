import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { inspect } from 'node:util';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseIngressConfig } from '../dist/ingress-config.js';

const orgA = { orgId: 'org_a', webhookSecret: 'a'.repeat(32) };
const orgB = { orgId: 'org_b', webhookSecret: 'b'.repeat(32) };
const ledgerKey = 'l'.repeat(32);

function jsonEnv(targets: unknown) {
  return { ARCHWAY_FLOWS_INGRESS_TARGETS_JSON: JSON.stringify(targets) };
}

test('the JSON map resolves only the exact slug and configured kind of webhook', () => {
  const { ingressResolver, ledgerWebhookResolver } = parseIngressConfig(jsonEnv({
    'org-a': { ...orgA, ledgerWebhookSecret: ledgerKey },
    'org-b': orgB,
  }));
  assert.deepEqual(ingressResolver('org-a'), orgA);
  assert.deepEqual(ingressResolver('org-b'), orgB);
  assert.deepEqual(ledgerWebhookResolver('org-a'), { orgId: 'org_a', webhookSecret: ledgerKey });
  assert.equal(ledgerWebhookResolver('org-b'), null);
  for (const slug of ['missing', 'Org-A', 'constructor', '__proto__', 'toString']) {
    assert.equal(ingressResolver(slug), null);
    assert.equal(ledgerWebhookResolver(slug), null);
  }
});

test('JSON signing keys use the exact configured bytes, including UTF-8 and spaces', () => {
  const webhookSecret = 'é'.repeat(16);
  const ledgerWebhookSecret = ' ' + 'b'.repeat(30) + ' ';
  const slug = 'a_9-'.repeat(16);
  const config = parseIngressConfig(jsonEnv({ [slug]: { orgId: 'A_9-b', webhookSecret, ledgerWebhookSecret } }));
  assert.deepEqual(config.ingressResolver(slug), { orgId: 'A_9-b', webhookSecret });
  assert.deepEqual(config.ledgerWebhookResolver(slug), { orgId: 'A_9-b', webhookSecret: ledgerWebhookSecret });
});

test('valid strings containing JSON punctuation and escaped characters pass through intact', () => {
  const webhookSecret = 'key-{"orgId":"test"}-\\-\n-"'.repeat(2);
  const config = parseIngressConfig(jsonEnv({ a: { orgId: 'org_a', webhookSecret } }));
  assert.deepEqual(config.ingressResolver('a'), { orgId: 'org_a', webhookSecret });
});

test('invalid JSON and invalid map shapes fail at startup', () => {
  for (const raw of ['', ' ', 'null', '[]', 'true', '42', '"string"', '{}', '{"org-a":', '{"org-a":{},}']) {
    assert.throws(() => parseIngressConfig({ ARCHWAY_FLOWS_INGRESS_TARGETS_JSON: raw }));
  }
  for (const entry of [null, true, 42, 'key', [], {}, { ...orgA, ledgerSecret: ledgerKey }]) {
    assert.throws(() => parseIngressConfig(jsonEnv({ 'org-a': orgA, 'org-b': entry })));
  }
});

test('unsafe slugs and invalid or reserved tenant IDs are rejected', () => {
  for (const slug of ['', '__proto__', 'constructor', 'prototype', 'A', 'a/b', 'a.b', 'a b', 'a'.repeat(65)]) {
    assert.throws(() => parseIngressConfig(jsonEnv({ [slug]: orgA })));
  }
  for (const orgId of [undefined, null, 0, '', ' ', 'a/b', '_sys_agent_callbacks', 'a'.repeat(129)]) {
    assert.throws(() => parseIngressConfig(jsonEnv({ org: { ...orgA, orgId } })));
  }
});

test('missing webhook keys and invalid webhook or ledger keys are rejected', () => {
  assert.throws(() => parseIngressConfig(jsonEnv({ org: { orgId: 'org_a', ledgerWebhookSecret: ledgerKey } })));
  for (const field of ['webhookSecret', 'ledgerWebhookSecret']) {
    for (const value of [null, 32, [], '', ' '.repeat(32), 's'.repeat(31), 'é'.repeat(15)]) {
      assert.throws(() => parseIngressConfig(jsonEnv({ org: { ...orgA, [field]: value } })));
    }
  }
});

test('duplicate JSON slugs and duplicate entry fields are rejected, including escape equivalents', () => {
  const a = JSON.stringify(orgA);
  const b = JSON.stringify(orgB);
  for (const raw of [
    `{"org-a":${a},"org-a":${b}}`,
    String.raw`{"org-a":${a},"org-\u0061":${b}}`,
    String.raw`{"org-a":{"orgId":"org_a","org\u0049d":"org_b","webhookSecret":"${orgA.webhookSecret}"}}`,
  ]) {
    assert.throws(() => parseIngressConfig({ ARCHWAY_FLOWS_INGRESS_TARGETS_JSON: raw }));
  }
});

test('startup diagnostics omit raw input, including malformed keys and JSON parser errors', () => {
  const marker = 'synthetic-marker';
  const rawInputs = [
    marker,
    JSON.stringify({ [marker + '/']: orgA }),
    JSON.stringify({ org: { ...orgA, [marker]: ledgerKey } }),
    JSON.stringify({ org: { ...orgA, ledgerWebhookSecret: marker } }),
  ];
  for (const raw of rawInputs) {
    assert.throws(() => parseIngressConfig({ ARCHWAY_FLOWS_INGRESS_TARGETS_JSON: raw }), error => {
      assert.ok(error instanceof Error);
      const printed = inspect(error);
      for (const value of [marker, orgA.webhookSecret, ledgerKey]) {
        assert.ok(!printed.includes(value), 'startup error exposed a configured value');
      }
      return true;
    });
  }
});

test('legacy configuration preserves default and explicit slugs and optional ledger keys', () => {
  const legacy = { ARCHWAY_FLOWS_ORG_ID: ' org_A ', ARCHWAY_FLOWS_WEBHOOK_SECRET: 'short' };
  const config = parseIngressConfig(legacy);
  assert.deepEqual(config.ingressResolver('org_A'), { orgId: 'org_A', webhookSecret: 'short' });
  assert.equal(config.ledgerWebhookResolver('org_A'), null);

  const mixed = parseIngressConfig({
    ...legacy,
    ARCHWAY_FLOWS_INGRESS_ORG_SLUG: 'legacy',
    ARCHWAY_FLOWS_LEDGER_WEBHOOK_SECRET: 'ledger',
    ...jsonEnv({ 'org-b': orgB }),
  });
  assert.deepEqual(mixed.ingressResolver('legacy'), { orgId: 'org_A', webhookSecret: 'short' });
  assert.deepEqual(mixed.ledgerWebhookResolver('legacy'), { orgId: 'org_A', webhookSecret: 'ledger' });
  assert.equal(mixed.ingressResolver('org_A'), null);
  assert.deepEqual(mixed.ingressResolver('org-b'), orgB);
  assert.equal(mixed.ledgerWebhookResolver('org-b'), null);
});

test('neither explicit nor default legacy slugs can shadow JSON targets', () => {
  const env = { ...jsonEnv({ 'org-a': orgA }), ARCHWAY_FLOWS_WEBHOOK_SECRET: orgA.webhookSecret };
  assert.throws(() => parseIngressConfig({ ...env, ARCHWAY_FLOWS_ORG_ID: 'org-a' }));
  assert.throws(() => parseIngressConfig({ ...env, ARCHWAY_FLOWS_ORG_ID: 'org_b', ARCHWAY_FLOWS_INGRESS_ORG_SLUG: 'org-a' }));
});

test('a malformed JSON map fails even with a complete legacy configuration', () => {
  assert.throws(() => parseIngressConfig({
    ARCHWAY_FLOWS_ORG_ID: 'legacy',
    ARCHWAY_FLOWS_WEBHOOK_SECRET: 'short',
    ARCHWAY_FLOWS_LEDGER_WEBHOOK_SECRET: 'ledger',
    ARCHWAY_FLOWS_INGRESS_TARGETS_JSON: '{',
  }));
});

test('an auth org alone creates no ingress target, and a legacy key alone has no tenant', () => {
  const cloud = parseIngressConfig({ ...jsonEnv({ 'org-a': orgA }), ARCHWAY_FLOWS_ORG_ID: 'auth_org' });
  assert.equal(cloud.ingressResolver('auth_org'), null);
  assert.deepEqual(cloud.ingressResolver('org-a'), orgA);
  const unbound = parseIngressConfig({ ARCHWAY_FLOWS_WEBHOOK_SECRET: 'short', ARCHWAY_FLOWS_INGRESS_ORG_SLUG: 'orphan' });
  assert.equal(unbound.ingressResolver('orphan'), null);
  assert.equal(unbound.ledgerWebhookResolver('orphan'), null);
});

test('Console JWT with only the JSON map passes the server ingress startup gate', () => {
  const server = fileURLToPath(new URL('../dist/server.js', import.meta.url));
  const run = spawnSync(process.execPath, [server], {
    env: {
      DATABASE_URL: 'postgres://localhost:1/unused',
      ARCHWAY_CONSOLE_ISSUER: 'https://console.example.test',
      ARCHWAY_CONSOLE_JWKS_URL: 'https://console.example.test/.well-known/jwks.json',
      ARCHWAY_CONSOLE_RESOURCE_URI: 'https://flows.example.test',
      ARCHWAY_FLOWS_INTERNAL_SECRET: 'test',
      ...jsonEnv({ 'org-a': orgA }),
      ARCHWAY_FLOWS_RATE_LIMIT_CAPACITY: '0.5',
    },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Invalid rate limiter capacity or refill rate/);
});
