import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TenantRateLimiter } from '../dist/index.js';

test('token buckets bound bursts, refill, isolate tenants and survive clock skew', () => {
  let now = 1000;
  const limiter = new TenantRateLimiter({ capacity: 2, refillPerSec: 0.5, nowMs: () => now });
  assert.deepEqual(limiter.consume('a'), { allowed: true, remaining: 1, retryAfterSec: 0 });
  assert.equal(limiter.consume('a').allowed, true);
  assert.deepEqual(limiter.consume('a'), { allowed: false, remaining: 0, retryAfterSec: 2 });
  assert.equal(limiter.consume('b').allowed, true);
  now = 2000;
  assert.deepEqual(limiter.consume('a'), { allowed: false, remaining: 0, retryAfterSec: 1 });
  now = 0;
  assert.equal(limiter.consume('a').retryAfterSec, 1);
  now = 3000;
  assert.equal(limiter.consume('a').allowed, true);
});

test('tenant buckets use bounded least-recently-used eviction and validate options', () => {
  for (const options of [{ capacity: 0, refillPerSec: 1 }, { capacity: 1, refillPerSec: Infinity }, { capacity: 1, refillPerSec: 1, maxTenants: 0 }]) assert.throws(() => new TenantRateLimiter(options));
  const limiter = new TenantRateLimiter({ capacity: 1, refillPerSec: 1, maxTenants: 2, nowMs: () => 0 });
  limiter.consume('a'); limiter.consume('b'); limiter.consume('a'); limiter.consume('c');
  assert.equal(limiter.size, 2);
  assert.equal(limiter.consume('a').allowed, false);
  assert.equal(limiter.consume('b').allowed, true);
});

import { randomUUID } from 'node:crypto';
import { sha256Hex } from '@archwayai/flows-config';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { createApp, signWebhookBody, type DecisionSignalRequest } from '../dist/index.js';

test('decision webhook enforces tenant isolation and deduplicates retries on Postgres 18', async t => {
  const url = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://flows_admin:flows_dev_password@127.0.0.1:15439/archway_flows_dev';
  const password = process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026';
  const admin = createPool(url, { connectionTimeoutMillis: 1500 });
  try { await admin.query('SELECT 1'); } catch (error) {
    await admin.end();
    if (process.env.FLOWS_REQUIRE_PG === '1' || process.env.FLOWS_TEST_DATABASE_URL) throw error;
    t.skip('Postgres unavailable'); return;
  }
  let pool: ReturnType<typeof createPool> | undefined;
  try {
    const version = await admin.query<{ server_version_num: string }>('SHOW server_version_num');
    assert.ok(Number(version.rows[0]?.server_version_num) >= 180000);
    const role = await admin.query("SELECT 1 FROM pg_roles WHERE rolname='flows_app'");
    if (!role.rows.length || process.env.FLOWS_TEST_BOOTSTRAP === '1') await applyControlPlaneSchema(admin, { appPassword: password });
    const appUrl = new URL(url); appUrl.username = 'flows_app'; appUrl.password = password;
    pool = createPool(appUrl.toString());
    const suffix = randomUUID().replaceAll('-', '');
    const orgA = `w24a_${suffix}`, orgB = `w24b_${suffix}`;
    const seed = async (orgId: string, id: string) => withOrgTx(pool!, orgId, async client => {
      await client.query('INSERT INTO fl_flows (id,org_id,slug,title) VALUES ($1,$2,$3,$4)', [`flow-${id}`, orgId, `flow-${id}`, 'test']);
      await client.query('INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,published_by) VALUES ($1,$2,$3,1,$4,$5,$6)', [`version-${id}`, orgId, `flow-${id}`, '{}', 'hash', 'test']);
      await client.query('INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status) VALUES ($1,$2,$3,$4,$5,$6,$7)', [`run-${id}`, orgId, `flow-${id}`, `version-${id}`, `workflow-${id}`, `temporal-${id}`, 'waiting']);
      await client.query('INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,status,ledger_action_id) VALUES ($1,$2,$3,$4,$5,$6)', [`step-${id}`, orgId, `run-${id}`, 'approval', 'waiting', `action-${id}`]);
    });
    await seed(orgA, `a-${suffix}`); await seed(orgB, `b-${suffix}`);
    const actionA = `action-a-${suffix}`, workflowA = `workflow-a-${suffix}`, actionB = `action-b-${suffix}`, workflowB = `workflow-b-${suffix}`;
    const calls: DecisionSignalRequest[] = []; let fail = false;
    const now = 1_800_000_000;
    const app = createApp({
      pool,
      authResolver: () => null,
      ingressResolver: () => ({ orgId: orgA, webhookSecret: 'connections-secret' }),
      ledgerWebhookResolver: slug => slug === 'a' ? { orgId: orgA, webhookSecret: 'ledger-secret' } : null,
      internalAuthSecret: 'internal', nowSec: () => now,
      workflowStarter: { async startWorkflow() { throw new Error('unexpected'); }, async signalDecision(req) { if (fail) { fail = false; throw new Error('temporary'); } calls.push(req); } },
    });
    let serial = 0;
    const payload = (extra: Record<string, unknown> = {}) => ({ event_id: `event-${suffix}-${serial++}`, action_id: actionA, decision: 'approved', ...extra });
    const send = (body: string, signature?: string, slug = 'a') => app.request(`/v1/ingress/action-ledger/${slug}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(signature ? { 'x-archway-signature': signature } : {}) }, body });
    const signed = (body: string, secret = 'ledger-secret', timestamp = now) => signWebhookBody(body, secret, timestamp);
    const post = (event: Record<string, unknown>) => { const body = JSON.stringify(event); return send(body, signed(body)); };
    const body = JSON.stringify(payload());
    assert.equal((await send(body)).status, 401);
    assert.equal((await send(body, signed('{}'))).status, 401);
    assert.equal((await send(body, signed(body, 'ledger-secret', now - 301))).status, 401);
    assert.equal((await send(body, signed(body, 'connections-secret'))).status, 401);
    assert.equal((await send(body, signed(body), 'unknown')).status, 401);
    const unconfigured = createApp({ pool, authResolver: () => null, ingressResolver: () => ({ orgId: orgA, webhookSecret: 'connections-secret' }), internalAuthSecret: 'internal', nowSec: () => now, workflowStarter: { async startWorkflow() { throw new Error('unexpected'); } } });
    assert.equal((await unconfigured.request('/v1/ingress/action-ledger/a', { method: 'POST', headers: { 'x-archway-signature': signed(body, 'connections-secret') }, body })).status, 401);
    const unavailable = createApp({ pool, authResolver: () => null, ingressResolver: () => null, ledgerWebhookResolver: () => ({ orgId: orgA, webhookSecret: 'ledger-secret' }), internalAuthSecret: 'internal', nowSec: () => now, workflowStarter: { async startWorkflow() { throw new Error('unexpected'); } } });
    assert.deepEqual(await (await unavailable.request('/v1/ingress/action-ledger/a', { method: 'POST', headers: { 'x-archway-signature': signed(body) }, body })).json(), { ok: false, error: 'decision_signal_unavailable' });
    const large = 'x'.repeat(1024 * 1024 + 1); assert.equal((await send(large)).status, 413);
    assert.equal((await send('{', signed('{'))).status, 400);
    assert.equal((await send('[]', signed('[]'))).status, 400);
    assert.equal((await post(payload({ decision: 'declined', warrant_token: 'war_v1.token' }))).status, 400);
    assert.equal((await post(payload({ warrant_token: 'bad token' }))).status, 400);
    const approved = payload({ warrant_token: 'war_v1.value', reason: 'ok', decided_at: '2026-01-01' });
    assert.equal((await post(approved)).status, 200);
    assert.deepEqual(calls[0], { workflowId: workflowA, orgId: orgA, actionId: actionA, decision: 'approved', warrantToken: 'war_v1.value', reason: 'ok', decidedAt: '2026-01-01' });
    const stored = await withOrgTx(pool, orgA, client => client.query<{ metadata_json: unknown }>('SELECT metadata_json FROM fl_dedupe_keys WHERE dedupe_key=$1', [approved.event_id]));
    assert.deepEqual(stored.rows[0]?.metadata_json, { action_id: actionA, decision: 'approved', workflow_id: workflowA });
    await withOrgTx(pool, orgA, client => client.query("UPDATE fl_runs SET status='succeeded' WHERE workflow_id=$1", [workflowA]));
    assert.deepEqual(await (await post(approved)).json(), { ok: true, duplicate: true });
    for (const decision of ['declined', 'cancelled', 'expired']) assert.equal((await post(payload({ workflow_id: workflowA, decision }))).status, 200);
    const before = calls.length;
    assert.equal((await post(payload({ workflow_id: workflowB }))).status, 404);
    assert.equal((await post(payload({ action_id: actionB }))).status, 404);
    assert.equal(calls.length, before);
    const concurrent = payload({ workflow_id: workflowA });
    const responses = await Promise.all(Array.from({ length: 8 }, () => post(concurrent)));
    assert.ok(responses.every(r => r.status === 200));
    const bodies = await Promise.all(responses.map(r => r.json() as Promise<{ duplicate: boolean }>));
    assert.equal(bodies.filter(x => x.duplicate === false).length, 1);
    assert.equal(calls.length, before + 1);
    const retry = payload({ workflow_id: workflowA }); fail = true;
    assert.equal((await post(retry)).status, 503);
    assert.equal((await post(retry)).status, 200);
    const seedWebhook = async (orgId: string, id: string, token: string) => withOrgTx(pool!, orgId, async client => {
      await client.query("UPDATE fl_flows SET status='active',active_version_id=$2 WHERE id=$1", [`flow-${id}`, `version-${id}`]);
      await client.query("INSERT INTO fl_trigger_subscriptions (id,org_id,flow_id,flow_version_id,trigger_kind,subscription_token_hash,webhook_secret_ref) VALUES ($1,$2,$3,$4,'webhook',$5,'env:wh-secret')", [`subscription-${id}`, orgId, `flow-${id}`, `version-${id}`, sha256Hex(token)]);
    });
    await seedWebhook(orgA, `a-${suffix}`, `token-a-${suffix}`);
    await seedWebhook(orgB, `b-${suffix}`, `token-b-${suffix}`);
    for (const route of ['connections', 'consent', 'ledger', 'webhook', 'mcp'] as const) {
      const rateApp = createApp({
        pool,
        authResolver: token => token === 'auth-a' || token === 'auth-b' ? { orgId: token === 'auth-a' ? orgA : orgB, actorId: 'tester', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] } : null,
        ingressResolver: slug => ({ orgId: slug === 'a' ? orgA : orgB, webhookSecret: 'connections-secret' }),
        ledgerWebhookResolver: slug => ({ orgId: slug === 'a' ? orgA : orgB, webhookSecret: 'ledger-secret' }),
        webhookSecretResolver: () => 'webhook-secret',
        internalAuthSecret: 'internal', nowSec: () => now,
        ingressRateLimiter: new TenantRateLimiter({ capacity: 1, refillPerSec: 0.001, nowMs: () => 0 }),
        workflowStarter: { async startWorkflow(req) { return { workflowId: req.workflowId, runId: 'started' }; }, async signalDecision() {} },
      });
      const request = async (tenant: 'a' | 'b', authentic: boolean, n: number) => {
        const path = route === 'connections' ? `/v1/ingress/connections/${tenant}` : route === 'consent' ? `/v1/ingress/connections/${tenant}/consent-withdrawal` : route === 'ledger' ? `/v1/ingress/action-ledger/${tenant}` : route === 'webhook' ? `/v1/ingress/webhooks/token-${tenant}-${suffix}` : '/v1/mcp';
        const event = route === 'connections' ? { event_id: `connect-${tenant}-${n}-${suffix}`, event_name: 'no-match' } : route === 'consent' ? { event_id: `consent-${tenant}-${n}-${suffix}`, person_key: 'unmatched' } : route === 'ledger' ? { event_id: `ledger-${tenant}-${n}-${suffix}`, action_id: tenant === 'a' ? actionA : actionB, workflow_id: tenant === 'a' ? workflowA : workflowB, decision: 'cancelled' } : route === 'webhook' ? { event_id: `webhook-${tenant}-${n}-${suffix}` } : { jsonrpc: '2.0', id: n, method: 'tools/list', params: {} };
        const raw = JSON.stringify(event);
        const secret = route === 'connections' || route === 'consent' ? 'connections-secret' : route === 'ledger' ? 'ledger-secret' : 'webhook-secret';
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (authentic && route === 'mcp') headers.authorization = `Bearer auth-${tenant}`;
        else if (authentic) headers['x-archway-signature'] = signWebhookBody(raw, secret, now);
        return rateApp.request(path, { method: 'POST', headers, body: raw });
      };
      assert.equal((await request('b', false, 0)).status, 401, route);
      const first = await request('a', true, 1); assert.ok(first.status === 200 || first.status === 202, `${route}: ${first.status}`);
      const throttled = await request('a', true, 2); assert.equal(throttled.status, 429, route);
      assert.match(throttled.headers.get('retry-after') ?? '', /^[1-9][0-9]*$/);
      const quiet = await request('b', true, 3); assert.ok(quiet.status === 200 || quiet.status === 202, `${route}: ${quiet.status}`);
    }
  } finally { await pool?.end(); await admin.end(); }
});
