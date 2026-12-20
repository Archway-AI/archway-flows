import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHmac, randomUUID } from 'node:crypto';
import { createPool, withOrgTx, applyControlPlaneSchema } from '@archwayai/flows-db';
import { buildFlowsConfigEnvelope } from '@archwayai/flows-config';
import { createApp, createStaticTokenAuthResolver, signWebhookBody, verifyWebhookSignature } from '../dist/index.js';
import type { StartWorkflowRequest } from '../dist/index.js';
import type { Pool } from 'pg';

const now = 1_800_000_000;
const body = '{"hello":true}';
test('webhook signatures cover exact bytes, support key rotation, and enforce replay window', () => {
  const signature = signWebhookBody(body, 'private-test-key', now);
  assert.equal(verifyWebhookSignature(body, signature, 'private-test-key', { nowSec: now + 300 }), true);
  const rotated = `${signWebhookBody(body, 'old-key', now)},v1=${signature.split('v1=')[1]}`;
  assert.equal(verifyWebhookSignature(body, rotated, 'private-test-key', { nowSec: now }), true);
  assert.equal(verifyWebhookSignature(`${body} `, signature, 'private-test-key', { nowSec: now }), false);
  assert.equal(verifyWebhookSignature(body, signature, 'private-test-key', { nowSec: now + 301 }), false);
  assert.equal(verifyWebhookSignature(body, signature, 'wrong', { nowSec: now }), false);
  assert.equal(verifyWebhookSignature(body, 't=bad,v1=bad', 'private-test-key', { nowSec: now }), false);
});

test('health and authentication routes', async () => {
  const pool = { query: async () => ({ rows: [] }) } as unknown as Pool;
  const app = createApp({ pool, authResolver: createStaticTokenAuthResolver({ good: { orgId: 'test', actorId: 'actor' } }), ingressResolver: () => null, internalAuthSecret: 'internal-test', workflowStarter: { async startWorkflow() { throw new Error('not called'); } } });
  assert.deepEqual(await (await app.request('/healthz')).json(), { ok: true, status: 'ok' });
  assert.deepEqual(await (await app.request('/readyz')).json(), { ok: true, db: 'ok' });
  assert.equal((await app.request('/v1/flows')).status, 401);
  assert.equal((await app.request('/v1/flows', { headers: { authorization: 'Bearer wrong' } })).status, 401);
  const publishHeaders = { authorization: 'Bearer good', 'content-type': 'application/json' };
  assert.equal((await app.request('/v1/flows/test-flow/publish', { method: 'POST', headers: publishHeaders, body: '{bad' })).status, 400);
  assert.equal((await app.request('/v1/flows/test-flow/publish', { method: 'POST', headers: publishHeaders, body: '{"version_id":42}' })).status, 400);
});

test('internal HMAC binds organization and run to the signed body', async () => {
  const client = {
    async query(sql: string) {
      if (sql.startsWith('SELECT id FROM fl_runs')) return { rows: [{ id: 'record-1' }] };
      if (sql.startsWith('INSERT INTO fl_run_steps')) return { rows: [{ id: 'step-1' }] };
      return { rows: [] };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const secret = 'internal-test-secret';
  const app = createApp({ pool, authResolver: () => null, ingressResolver: () => null, internalAuthSecret: secret, workflowStarter: { async startWorkflow() { throw new Error('not called'); } } });
  const send = (path: string, data: unknown, orgHeader?: string) => {
    const raw = JSON.stringify(data);
    const signature = createHmac('sha256', secret).update(raw).digest('hex');
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-archway-internal-signature': `sha256=${signature}` };
    if (orgHeader !== undefined) headers['x-archway-org-id'] = orgHeader;
    return app.request(path, { method: 'POST', headers, body: raw });
  };
  const body = { org_id: 'org_a', run_id: 'run-1', node_id: 'node', status: 'succeeded' };
  assert.equal((await send('/internal/runs/run-2/steps', body)).status, 401);
  assert.equal((await send('/internal/runs/run-1/steps', body, 'org_b')).status, 401);
  assert.equal((await send('/internal/runs/run-1/steps', { run_id: 'run-1', node_id: 'node', status: 'succeeded' }, 'org_a')).status, 401);
  assert.equal((await send('/internal/runs/run-1/steps', { org_id: 'org_a', node_id: 'node', status: 'succeeded' })).status, 401);
  assert.equal((await send('/internal/runs/run-1/steps', body, 'org_a')).status, 200);
});

test('Postgres control plane and webhook integration', async (t) => {
  const url = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://flows_admin:flows_dev_password@127.0.0.1:15439/archway_flows_dev';
  const password = process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026';
  const admin = createPool(url, { connectionTimeoutMillis: 1000 });
  try { await admin.query('SELECT 1'); } catch (error) {
    await admin.end();
    if (process.env.FLOWS_REQUIRE_PG === '1' || process.env.FLOWS_TEST_DATABASE_URL) throw error;
    t.skip('Postgres unavailable');
    return;
  }
  try {
    const existingRole = await admin.query("SELECT 1 FROM pg_roles WHERE rolname='flows_app'");
    if (!existingRole.rows.length || process.env.FLOWS_TEST_BOOTSTRAP === '1') await applyControlPlaneSchema(admin, { appPassword: password });
    else {
      const schema = await admin.query("SELECT to_regclass('public.fl_flows') AS table_name");
      if (!schema.rows[0].table_name) throw new Error('flows_app already exists but this database has not been initialized; use an isolated cluster or explicitly set FLOWS_TEST_BOOTSTRAP=1 to reset its password and initialize it');
    }
  } catch (error) { await admin.end(); throw error; }
  const appUrl = new URL(url);
  appUrl.username = 'flows_app';
  appUrl.password = password;
  const pool = createPool(appUrl.toString());
  try {
    const role = await pool.query("SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user");
    assert.equal(role.rows[0].current_user, 'flows_app');
    assert.equal(role.rows[0].rolsuper, false);
    assert.equal(role.rows[0].rolbypassrls, false);
    const org = `api_${randomUUID()}`;
    const otherOrg = `api_${randomUUID()}`;
    const token = 'api-test-token';
    const otherToken = 'api-other-token';
    const secret = 'webhook-test-secret';
    const calls: StartWorkflowRequest[] = [];
    const app = createApp({
      pool,
      authResolver: createStaticTokenAuthResolver({ [token]: { orgId: org, actorId: 'actor' }, [otherToken]: { orgId: otherOrg, actorId: 'actor-b' } }),
      ingressResolver: (slug) => slug === 'shop' ? { orgId: org, webhookSecret: secret } : null,
      internalAuthSecret: 'internal-test-secret',
      workflowStarter: { async startWorkflow(request) { calls.push(request); return { workflowId: request.workflowId, runId: 'temporal-run-1' }; } },
      nowSec: () => now,
    });
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const example = JSON.parse(await readFile(new URL('../../../examples/commerce-order-review.flow.json', import.meta.url), 'utf8'));
    const config = buildFlowsConfigEnvelope({ flows: [example] });
    const post = (path: string, data: unknown, extra: HeadersInit = headers) => app.request(path, { method: 'POST', headers: extra, body: JSON.stringify(data) });
    assert.equal((await app.request('/readyz')).status, 200);
    const plan = await post('/v1/config/plan', { config });
    assert.equal(plan.status, 200);
    const initial = await plan.json();
    assert.equal(initial.dry_run, true);
    assert.equal((await post('/v1/config/apply', { config })).status, 200);
    let count = await withOrgTx(pool, org, (client) => client.query('SELECT count(*)::int AS n FROM fl_flows'));
    assert.equal(count.rows[0].n, 0);
    const applied = await post('/v1/config/apply', { config, dry_run: false, expected_revision: initial.before_revision });
    assert.equal(applied.status, 200, await applied.clone().text());
    const result = await applied.json();
    count = await withOrgTx(pool, org, (client) => client.query(`SELECT (SELECT count(*) FROM fl_flow_versions)::int AS versions, (SELECT count(*) FROM fl_trigger_subscriptions WHERE enabled)::int AS subscriptions, (SELECT count(*) FROM fl_config_revisions)::int AS revisions`));
    assert.deepEqual(count.rows[0], { versions: 1, subscriptions: 1, revisions: 1 });
    assert.equal((await post('/v1/config/apply', { config, dry_run: false, expected_revision: initial.before_revision })).status, 409);
    const exported = await (await app.request('/v1/config/export', { headers })).json();
    assert.deepEqual(exported.resources, result.effective_resources);
    const ingress = (event: unknown, signature: string, text = JSON.stringify(event)) => app.request('/v1/ingress/connections/shop', { method: 'POST', headers: { 'content-type': 'application/json', 'x-archway-signature': signature }, body: text });
    const low = { event_id: 'low', event_name: 'order_created', properties: { total_cents: 1000, risk_level: 'low' } };
    const high = { event_id: 'high', event_name: 'order_created', properties: { total_cents: 60000, risk_level: 'low' } };
    assert.equal((await ingress(high, 'bad')).status, 401);
    assert.equal((await ingress(high, signWebhookBody(JSON.stringify(high), secret, now - 301))).status, 401);
    assert.equal((await ingress(high, signWebhookBody(JSON.stringify(high), secret, now), `${JSON.stringify(high)} `)).status, 401);
    assert.equal((await (await ingress(low, signWebhookBody(JSON.stringify(low), secret, now))).json()).status, 'ignored');
    const accepted = await ingress(high, signWebhookBody(JSON.stringify(high), secret, now));
    assert.equal(accepted.status, 202);
    assert.equal((await accepted.json()).status, 'accepted');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.workflowId, `${org}:commerce-high-value-order-review:high`);
    assert.equal((await (await ingress(high, signWebhookBody(JSON.stringify(high), secret, now))).json()).status, 'duplicate');
    assert.equal(calls.length, 1);
    assert.equal((await post('/internal/runs/temporal-run-1/steps', { org_id: org, node_id: 'node', status: 'succeeded' }, { authorization: 'Bearer wrong', 'content-type': 'application/json' })).status, 401);
    const step = await post('/internal/runs/temporal-run-1/steps', { org_id: org, node_id: 'node', status: 'succeeded', run_status: 'succeeded' }, { authorization: 'Bearer internal-test-secret', 'content-type': 'application/json' });
    assert.equal(step.status, 200, await step.clone().text());
    assert.equal((await (await app.request('/v1/runs', { headers })).json()).runs.length, 1);
    assert.equal((await app.request('/v1/runs/temporal-run-1', { headers })).status, 200);
    assert.equal((await (await app.request('/v1/runs/temporal-run-1/steps', { headers })).json()).steps.length, 1);
    const otherHeaders = { authorization: `Bearer ${otherToken}` };
    assert.equal((await (await app.request('/v1/flows', { headers: otherHeaders })).json()).flows.length, 0);
    assert.equal((await (await app.request('/v1/runs', { headers: otherHeaders })).json()).runs.length, 0);
    assert.equal((await app.request('/v1/runs/temporal-run-1', { headers: otherHeaders })).status, 404);
    assert.equal((await app.request(`/v1/flows/${example.slug}`, { headers: otherHeaders })).status, 404);
    const tokenHash = `fixture-hash-${org}`;
    await withOrgTx(pool, org, (client) => client.query("UPDATE fl_trigger_subscriptions SET subscription_token_hash=$1,webhook_secret_ref='env:webhook-key' WHERE enabled AND trigger_kind='connections_event'", [tokenHash]));
    const updatedConfig = buildFlowsConfigEnvelope({ flows: [{ ...example, title: 'Updated review title' }] });
    assert.equal((await post('/v1/config/apply', { config: updatedConfig, dry_run: false })).status, 200);
    const subscription = await withOrgTx(pool, org, (client) => client.query("SELECT subscription_token_hash,webhook_secret_ref FROM fl_trigger_subscriptions WHERE enabled AND trigger_kind='connections_event'"));
    assert.deepEqual(subscription.rows, [{ subscription_token_hash: tokenHash, webhook_secret_ref: 'env:webhook-key' }]);

    // Imperative flow CRUD + immutable version + publish lifecycle
    const manualFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'manual-ops-check',
      title: 'Manual Ops Check',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'on_manual', type: 'manual' },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'on_manual', port: 'out', to: 'done' }],
    };
    const createdFlow = await post('/v1/flows', { slug: manualFlow.slug, title: manualFlow.title });
    assert.equal(createdFlow.status, 201);
    const createdVersion = await post(`/v1/flows/${manualFlow.slug}/versions`, manualFlow);
    assert.equal(createdVersion.status, 201);
    const versionBody = await createdVersion.json();
    const published = await post(`/v1/flows/${manualFlow.slug}/publish`, { flow_version_id: versionBody.id });
    assert.equal(published.status, 200);
    assert.equal((await published.json()).flow_version_id, versionBody.id);
    // Prune removes unmanaged manual-ops-check cleanly
    const pruned = await post('/v1/config/apply', { config: updatedConfig, dry_run: false, prune: true });
    assert.equal(pruned.status, 200);
    const prunedBody = await pruned.json();
    assert.equal(prunedBody.summary.delete, 1);
  } finally { await pool.end(); await admin.end(); }
});
