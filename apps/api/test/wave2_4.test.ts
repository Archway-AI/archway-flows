import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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
  for (const options of [{ capacity: 0, refillPerSec: 1 }, { capacity: 0.5, refillPerSec: 1 }, { capacity: 1, refillPerSec: Infinity }, { capacity: 1, refillPerSec: 1, maxTenants: 0 }]) assert.throws(() => new TenantRateLimiter(options));
  const limiter = new TenantRateLimiter({ capacity: 1, refillPerSec: 1, maxTenants: 2, nowMs: () => 0 });
  limiter.consume('a'); limiter.consume('b'); limiter.consume('a'); limiter.consume('c');
  assert.equal(limiter.size, 2);
  assert.equal(limiter.consume('a').allowed, false);
  assert.equal(limiter.consume('b').allowed, true);
});

test('server rejects invalid production rate limits before connecting to the database', () => {
  const server = fileURLToPath(new URL('../dist/server.js', import.meta.url));
  const env = { ...process.env, DATABASE_URL: 'postgres://localhost:1/unused', ARCHWAY_FLOWS_TOKEN: 'test', ARCHWAY_FLOWS_ORG_ID: 'test', ARCHWAY_FLOWS_WEBHOOK_SECRET: 'test', ARCHWAY_FLOWS_INTERNAL_SECRET: 'test', ARCHWAY_FLOWS_RATE_LIMIT_CAPACITY: '120', ARCHWAY_FLOWS_RATE_LIMIT_REFILL_PER_SEC: '20' };
  for (const [key, value] of [['ARCHWAY_FLOWS_RATE_LIMIT_CAPACITY', '0.5'], ['ARCHWAY_FLOWS_RATE_LIMIT_CAPACITY', 'NaN'], ['ARCHWAY_FLOWS_RATE_LIMIT_REFILL_PER_SEC', '0'], ['ARCHWAY_FLOWS_RATE_LIMIT_REFILL_PER_SEC', 'Infinity']]) {
    const result = spawnSync(process.execPath, [server], { env: { ...env, [key!]: value }, encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid rate limiter capacity or refill rate/);
  }
});

import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { sha256Hex } from '@archwayai/flows-config';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { createApp, signWebhookBody, type DecisionSignalRequest } from '../dist/index.js';

test('a concurrent claim is recognized when the target run finishes during lookup', async () => {
  for (const state of ['pending', 'signalled'] as const) {
    let reads = 0;
    const pool = {
      async connect() {
        return {
          async query(sql: string) {
            if (sql.startsWith('SELECT metadata_json FROM fl_dedupe_keys')) return { rows: ++reads === 1 ? [] : [{ metadata_json: { state } }] };
            if (sql.includes('FROM fl_runs')) return { rows: [] };
            return { rows: [] };
          },
          release() {},
        };
      },
    } as unknown as Pool;
    const limiter = new TenantRateLimiter({ capacity: 1, refillPerSec: 1, nowMs: () => 0 });
    limiter.consume('ledger:org');
    const app = createApp({ pool, authResolver: () => null, ingressResolver: () => null, ledgerWebhookResolver: () => ({ orgId: 'org', webhookSecret: 'secret' }), internalAuthSecret: 'internal', nowSec: () => 1_800_000_000, ingressRateLimiter: limiter, workflowStarter: { async startWorkflow() { throw new Error('unexpected'); }, async signalDecision() { throw new Error('unexpected'); } } });
    const body = JSON.stringify({ event_id: 'event-123', action_id: 'action', workflow_id: 'workflow', decision: 'approved' });
    const response = await app.request('/v1/ingress/action-ledger/org', { method: 'POST', headers: { 'x-archway-signature': signWebhookBody(body, 'secret', 1_800_000_000) }, body });
    assert.equal(response.status, state === 'pending' ? 503 : 200);
    assert.deepEqual(await response.json(), state === 'pending' ? { ok: false, error: 'delivery_in_progress' } : { ok: true, duplicate: true });
    if (state === 'pending') assert.equal(response.headers.get('retry-after'), '1');
  }
});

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
    let beforeSignal: (() => Promise<void>) | undefined;
    const now = 1_800_000_000;
    const app = createApp({
      pool,
      authResolver: () => null,
      ingressResolver: () => ({ orgId: orgA, webhookSecret: 'connections-secret' }),
      ledgerWebhookResolver: slug => slug === 'a' ? { orgId: orgA, webhookSecret: 'ledger-secret' } : null,
      internalAuthSecret: 'internal', nowSec: () => now,
      workflowStarter: { async startWorkflow() { throw new Error('unexpected'); }, async signalDecision(req) { if (beforeSignal) await beforeSignal(); if (fail) { fail = false; throw new Error('temporary'); } calls.push(req); } },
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
    const stored = await withOrgTx(pool, orgA, client => client.query<{ metadata_json: { state: string; nonce: string; action_id: string; decision: string; workflow_id: string } }>('SELECT metadata_json FROM fl_dedupe_keys WHERE dedupe_key=$1', [approved.event_id]));
    assert.deepEqual({ ...stored.rows[0]?.metadata_json, nonce: '<nonce>' }, { state: 'signalled', nonce: '<nonce>', action_id: actionA, decision: 'approved', workflow_id: workflowA });
    assert.match(stored.rows[0]!.metadata_json.nonce, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    await withOrgTx(pool, orgA, client => client.query("UPDATE fl_runs SET status='succeeded' WHERE workflow_id=$1", [workflowA]));
    assert.deepEqual(await (await post(approved)).json(), { ok: true, duplicate: true });
    assert.equal((await post(payload({ workflow_id: workflowA }))).status, 404);
    await withOrgTx(pool, orgA, client => client.query("UPDATE fl_runs SET status='waiting' WHERE workflow_id=$1", [workflowA]));
    for (const decision of ['declined', 'cancelled', 'expired']) assert.equal((await post(payload({ workflow_id: workflowA, decision }))).status, 200);
    const before = calls.length;
    assert.equal((await post(payload({ workflow_id: workflowB }))).status, 404);
    assert.equal((await post(payload({ action_id: actionB }))).status, 404);
    assert.equal((await post(payload({ workflow_id: workflowA, action_id: actionB }))).status, 404);
    assert.equal(calls.length, before);
    const concurrent = payload({ workflow_id: workflowA });
    const responses = await Promise.all(Array.from({ length: 8 }, () => post(concurrent)));
    assert.ok(responses.every(r => r.status === 200 || r.status === 503));
    const bodies = await Promise.all(responses.map(r => r.json() as Promise<{ duplicate?: boolean }>));
    assert.equal(bodies.filter(x => x.duplicate === false).length, 1);
    assert.equal(calls.length, before + 1);
    let signalEntered!: () => void;
    let rejectSignal!: (error: Error) => void;
    const entered = new Promise<void>(resolve => { signalEntered = resolve; });
    const blocked = new Promise<void>((_resolve, reject) => { rejectSignal = reject; });
    beforeSignal = async () => { beforeSignal = undefined; signalEntered(); await blocked; };
    const inFlight = payload({ workflow_id: workflowA });
    const firstAttempt = post(inFlight);
    await entered;
    const inProgress = await post(inFlight);
    assert.equal(inProgress.status, 503);
    assert.equal(inProgress.headers.get('retry-after'), '1');
    assert.deepEqual(await inProgress.json(), { ok: false, error: 'delivery_in_progress' });
    rejectSignal(new Error('temporary'));
    assert.equal((await firstAttempt).status, 503);
    assert.equal((await post(inFlight)).status, 200);
    assert.deepEqual(await (await post(inFlight)).json(), { ok: true, duplicate: true });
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
        ingressRateLimiter: new TenantRateLimiter({ capacity: route === 'ledger' ? 2 : 1, refillPerSec: 0.001, nowMs: () => 0 }),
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
      if (route === 'ledger') {
        for (let i = 0; i < 3; i++) assert.deepEqual(await (await request('a', true, 1)).json(), { ok: true, duplicate: true });
        assert.equal((await request('a', true, 2)).status, 200);
      }
      const throttled = await request('a', true, 4); assert.equal(throttled.status, 429, route);
      assert.match(throttled.headers.get('retry-after') ?? '', /^[1-9][0-9]*$/);
      if (route === 'connections' || route === 'mcp') {
        const ledgerBody = JSON.stringify({ event_id: `isolated-${route}-${suffix}`, action_id: actionA, workflow_id: workflowA, decision: 'approved' });
        const response = await rateApp.request('/v1/ingress/action-ledger/a', { method: 'POST', headers: { 'content-type': 'application/json', 'x-archway-signature': signWebhookBody(ledgerBody, 'ledger-secret', now) }, body: ledgerBody });
        assert.equal(response.status, 200, `${route} must not throttle ledger`);
      }
      const quiet = await request('b', true, 3); assert.ok(quiet.status === 200 || quiet.status === 202, `${route}: ${quiet.status}`);
    }
    // Verify explicit workflow_id succeeds when the run is in waiting_approval (worker's live approval state).
    await withOrgTx(pool, orgA, client => client.query("UPDATE fl_runs SET status='waiting_approval' WHERE workflow_id=$1", [workflowA]));
    const waitingBody = JSON.stringify({ event_id: `waiting-approval-${suffix}`, action_id: actionA, workflow_id: workflowA, decision: 'approved', warrant_token: 'war_v1.waiting' });
    const waitingRes = await app.request('/v1/ingress/action-ledger/a', { method: 'POST', headers: { 'content-type': 'application/json', 'x-archway-signature': signWebhookBody(waitingBody, 'ledger-secret', now) }, body: waitingBody });
    assert.equal(waitingRes.status, 200);
    assert.deepEqual(await waitingRes.json(), { ok: true, duplicate: false, signalled: true, workflow_id: workflowA, action_id: actionA, decision: 'approved' });
  } finally { await pool?.end(); await admin.end(); }
});
