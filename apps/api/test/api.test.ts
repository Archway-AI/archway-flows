import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHmac, randomUUID } from 'node:crypto';
import { createPool, withOrgTx, applyControlPlaneSchema } from '@archwayai/flows-db';
import { buildFlowsConfigEnvelope } from '@archwayai/flows-config';
import { BUILTIN_ESTATE_MANIFESTS } from '@archwayai/flows-extensions';
import { createApp, createStaticTokenAuthResolver, signWebhookBody, verifyWebhookSignature, signInternalRequest, verifyInternalSignature } from '../dist/index.js';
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
      if (sql.startsWith('SELECT * FROM fl_runs WHERE id=')) return { rows: [{ id: 'record-1' }] };
      if (sql.startsWith('INSERT INTO fl_run_steps')) return { rows: [{ id: 'step-1' }] };
      return { rows: [] };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const secret = 'internal-test-secret';
  const app = createApp({ pool, authResolver: () => null, ingressResolver: () => null, internalAuthSecret: secret, workflowStarter: { async startWorkflow() { throw new Error('not called'); } }, nowSec: () => now });
  const send = (path: string, data: unknown, orgHeader?: string) => {
    const raw = JSON.stringify(data);
    const signature = signInternalRequest('POST', path, raw, secret, now);
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-archway-internal-signature': signature };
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
    let starterHook: ((request: StartWorkflowRequest) => Promise<{ workflowId: string; runId: string; alreadyExists?: boolean }>) | null = null;
    const app = createApp({
      pool,
      authResolver: createStaticTokenAuthResolver({ [token]: { orgId: org, actorId: 'actor' }, [otherToken]: { orgId: otherOrg, actorId: 'actor-b' } }),
      ingressResolver: (slug) => slug === 'shop' ? { orgId: org, webhookSecret: secret } : null,
      internalAuthSecret: 'internal-test-secret',
      workflowStarter: {
        async startWorkflow(request) {
          calls.push(request);
          if (starterHook) return starterHook(request);
          return { workflowId: request.workflowId, runId: `temporal-run-${calls.length}` };
        },
      },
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
    // M3: live apply requires expected_revision and enforces plan_hash
    assert.equal((await post('/v1/config/apply', { config, dry_run: false })).status, 400);
    assert.equal((await post('/v1/config/apply', { config, dry_run: false, expected_revision: initial.before_revision, plan_hash: '0'.repeat(64) })).status, 409);
    const applied = await post('/v1/config/apply', { config, dry_run: false, expected_revision: initial.before_revision, plan_hash: initial.plan_hash });
    assert.equal(applied.status, 200, await applied.clone().text());
    const result = await applied.json();
    count = await withOrgTx(pool, org, (client) => client.query(`SELECT (SELECT count(*) FROM fl_flow_versions)::int AS versions, (SELECT count(*) FROM fl_trigger_subscriptions WHERE enabled)::int AS subscriptions, (SELECT count(*) FROM fl_config_revisions)::int AS revisions`));
    assert.deepEqual(count.rows[0], { versions: 1, subscriptions: 1, revisions: 1 });
    assert.equal((await post('/v1/config/apply', { config, dry_run: false, expected_revision: initial.before_revision })).status, 409);
    const exported = await (await app.request('/v1/config/export', { headers })).json();
    assert.deepEqual(exported.resources, result.effective_resources);
    const ingress = (event: unknown, signature: string, text = JSON.stringify(event)) => app.request('/v1/ingress/connections/shop', { method: 'POST', headers: { 'content-type': 'application/json', 'x-archway-signature': signature }, body: text });
    // Event ID bounds validation (archway.event.v1)
    for (const badId of ['short', '-bad-start-123', 'has space 123', 'a'.repeat(129)]) {
      const badEvt = { event_id: badId, event_name: 'order_created', properties: { total_cents: 60000 } };
      assert.equal((await ingress(badEvt, signWebhookBody(JSON.stringify(badEvt), secret, now))).status, 400, badId);
    }
    const low = { event_id: 'low-event', event_name: 'order_created', properties: { total_cents: 1000, risk_level: 'low' } };
    const high = { event_id: 'high-event', event_name: 'order_created', properties: { total_cents: 60000, risk_level: 'low' } };
    assert.equal((await ingress(high, 'bad')).status, 401);
    assert.equal((await ingress(high, signWebhookBody(JSON.stringify(high), secret, now - 301))).status, 401);
    assert.equal((await ingress(high, signWebhookBody(JSON.stringify(high), secret, now), `${JSON.stringify(high)} `)).status, 401);
    assert.equal((await (await ingress(low, signWebhookBody(JSON.stringify(low), secret, now))).json()).status, 'ignored');
    // M1: prove startWorkflow runs outside any DB transaction/lock with pending row already committed
    let observedPendingStatus: string | null = null;
    let acquiredExclusiveFlowLock = false;
    starterHook = async (request) => {
      await withOrgTx(pool, org, async (client) => {
        const locked = await client.query('SELECT id FROM fl_flows WHERE id=$1 FOR UPDATE NOWAIT', [request.flowId]);
        acquiredExclusiveFlowLock = locked.rows.length === 1;
        const pendingRow = await client.query<{ status: string }>('SELECT status FROM fl_runs WHERE workflow_id=$1', [request.workflowId]);
        observedPendingStatus = pendingRow.rows[0]?.status ?? null;
      });
      return { workflowId: request.workflowId, runId: 'temporal-run-1' };
    };
    const accepted = await ingress(high, signWebhookBody(JSON.stringify(high), secret, now));
    starterHook = null;
    assert.equal(accepted.status, 202);
    assert.equal((await accepted.json()).status, 'accepted');
    assert.equal(acquiredExclusiveFlowLock, true);
    assert.equal(observedPendingStatus, 'pending');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.workflowId, `${org}:commerce-high-value-order-review:high-event`);
    assert.equal((await (await ingress(high, signWebhookBody(JSON.stringify(high), secret, now))).json()).status, 'duplicate');
    assert.equal(calls.length, 1);

    // M1: non-duplicate startWorkflow failure transitions pending fl_runs row to failed, returns 503, and retry reclaims the failed row cleanly
    const failingEvent = { event_id: 'fail-event-001', event_name: 'order_created', properties: { total_cents: 60000, risk_level: 'high' } };
    starterHook = async () => { throw new Error('temporal unavailable'); };
    const failedIngress = await ingress(failingEvent, signWebhookBody(JSON.stringify(failingEvent), secret, now));
    starterHook = null;
    assert.equal(failedIngress.status, 503);
    const failedRun = await withOrgTx(pool, org, (client) => client.query<{ status: string; error_summary: string | null; finished_at: Date | null }>("SELECT status,error_summary,finished_at FROM fl_runs WHERE trigger_event_id='fail-event-001'"));
    assert.equal(failedRun.rows[0]?.status, 'failed');
    assert.equal(failedRun.rows[0]?.error_summary, 'temporal unavailable');
    assert.ok(failedRun.rows[0]?.finished_at !== null);
    // Retrying the same event reclaims the failed row instead of silently dropping as duplicate
    const retriedIngress = await ingress(failingEvent, signWebhookBody(JSON.stringify(failingEvent), secret, now));
    assert.equal(retriedIngress.status, 202);
    assert.equal((await retriedIngress.json()).status, 'accepted');
    const recoveredRun = await withOrgTx(pool, org, (client) => client.query<{ status: string; error_summary: string | null; finished_at: Date | null }>("SELECT status,error_summary,finished_at FROM fl_runs WHERE trigger_event_id='fail-event-001'"));
    assert.equal(recoveredRun.rows[0]?.status, 'running');
    assert.equal(recoveredRun.rows[0]?.error_summary, null);
    assert.equal(recoveredRun.rows[0]?.finished_at, null);

    // H3 + B1: reject static bearer & legacy un-timestamped HMAC; accept valid worker identifiers; reject real secrets; enforce write-once terminal steps and monotonic run status
    const stepPath = '/internal/runs/temporal-run-1/steps';
    const sendInternal = (data: unknown, ts = now) => {
      const raw = JSON.stringify(data);
      return app.request(stepPath, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-archway-internal-signature': signInternalRequest('POST', stepPath, raw, 'internal-test-secret', ts),
        },
        body: raw,
      });
    };
    const runningBody = { org_id: org, run_id: 'temporal-run-1', node_id: 'task-router', status: 'running', output_json: { route: 'task-router', connector: 'klaviyo_sync', tool: 'mcp_search', event: 'klaviyo_profile_updated', risk: 'risk-review', alert: 'disk-alerts', prompt: 'ask-support' } };
    // Static bearer rejected
    assert.equal((await post(stepPath, runningBody, { authorization: 'Bearer internal-test-secret', 'content-type': 'application/json' })).status, 401);
    // Legacy un-timestamped sha256= rejected
    const legacySig = `sha256=${createHmac('sha256', 'internal-test-secret').update(JSON.stringify(runningBody)).digest('hex')}`;
    assert.equal((await post(stepPath, runningBody, { 'x-archway-internal-signature': legacySig, 'content-type': 'application/json' })).status, 401);
    // Expired timestamp rejected
    assert.equal((await sendInternal(runningBody, now - 301)).status, 401);
    // Real secret in step telemetry fails closed; non-canonical statuses fail closed with 400
    assert.equal((await sendInternal({ ...runningBody, output_json: { leaked: 'sk_live_1234567890abcdef' } })).status, 400);
    assert.equal((await sendInternal({ ...runningBody, output_json: { api_key: 'raw-key-value' } })).status, 400);
    assert.equal((await sendInternal({ ...runningBody, status: 'completed' })).status, 400);
    assert.equal((await sendInternal({ ...runningBody, run_status: 'canceled' })).status, 400);
    // Valid identifiers pass cleanly
    const runningStep = await sendInternal(runningBody);
    assert.equal(runningStep.status, 200, await runningStep.clone().text());
    // Complete step and run with ledger IDs
    const succeededStep = await sendInternal({
      org_id: org, run_id: 'temporal-run-1', node_id: 'task-router', status: 'succeeded',
      ledger_action_id: 'act_001', ledger_receipt_id: 'rcpt_001', run_status: 'succeeded',
    });
    assert.equal(succeededStep.status, 200, await succeededStep.clone().text());
    // Replaying against terminal step fails with 409 and cannot regress status or overwrite ledger IDs
    const replayStep = await sendInternal({
      org_id: org, run_id: 'temporal-run-1', node_id: 'task-router', status: 'running',
      ledger_action_id: 'act_evil', ledger_receipt_id: 'rcpt_evil', run_status: 'running',
    });
    assert.equal(replayStep.status, 409);
    // A new step reporting run_status: 'failed' cannot regress an already-succeeded run
    const postStep = await sendInternal({
      org_id: org, run_id: 'temporal-run-1', node_id: 'post_step', status: 'failed', run_status: 'failed',
    });
    assert.equal(postStep.status, 200);
    const verifiedRun = await (await app.request('/v1/runs/temporal-run-1', { headers })).json();
    assert.equal(verifiedRun.status, 'succeeded');
    // H3: canonical fl_runs.id lookup succeeds and matches
    const canonicalRun = await (await app.request(`/v1/runs/${verifiedRun.id}`, { headers })).json();
    assert.equal(canonicalRun.id, verifiedRun.id);
    assert.equal(canonicalRun.status, 'succeeded');
    const verifiedSteps = (await (await app.request('/v1/runs/temporal-run-1/steps', { headers })).json()).steps as Array<{ node_id: string; status: string; ledger_action_id: string | null; ledger_receipt_id: string | null }>;
    const routerStep = verifiedSteps.find(s => s.node_id === 'task-router');
    assert.equal(routerStep?.status, 'succeeded');
    assert.equal(routerStep?.ledger_action_id, 'act_001');
    assert.equal(routerStep?.ledger_receipt_id, 'rcpt_001');
    assert.equal((await (await app.request('/v1/runs', { headers })).json()).runs.length, 2);
    const otherHeaders = { authorization: `Bearer ${otherToken}` };
    assert.equal((await (await app.request('/v1/flows', { headers: otherHeaders })).json()).flows.length, 0);
    assert.equal((await (await app.request('/v1/runs', { headers: otherHeaders })).json()).runs.length, 0);
    assert.equal((await app.request('/v1/runs/temporal-run-1', { headers: otherHeaders })).status, 404);
    assert.equal((await app.request(`/v1/flows/${example.slug}`, { headers: otherHeaders })).status, 404);

    // H2: unchanged flow subscription UUID is NOT churned across config/apply
    const initialSub = await withOrgTx(pool, org, (client) => client.query<{ id: string }>("SELECT id FROM fl_trigger_subscriptions WHERE enabled AND trigger_kind='connections_event'"));
    const secondFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'task-router',
      title: 'Task Router',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'on_klaviyo', type: 'connections_event', eventName: 'klaviyo_profile_updated' },
      nodes: [{ id: 'mcp_search', type: 'noop' }],
      edges: [{ from: 'on_klaviyo', port: 'out', to: 'mcp_search' }],
    };
    const twoFlowsConfig = buildFlowsConfigEnvelope({ flows: [example, secondFlow] });
    const twoFlowsPlan = await (await post('/v1/config/plan', { config: twoFlowsConfig })).json();
    assert.equal((await post('/v1/config/apply', { config: twoFlowsConfig, dry_run: false, expected_revision: twoFlowsPlan.before_revision, plan_hash: twoFlowsPlan.plan_hash })).status, 200);
    const afterUnchangedApplySub = await withOrgTx(pool, org, (client) => client.query<{ id: string }>("SELECT s.id FROM fl_trigger_subscriptions s JOIN fl_flows f ON f.id=s.flow_id WHERE s.enabled AND f.slug=$1", [example.slug]));
    assert.equal(afterUnchangedApplySub.rows[0]?.id, initialSub.rows[0]?.id);

    const tokenHash = `fixture-hash-${org}`;
    await withOrgTx(pool, org, (client) => client.query("UPDATE fl_trigger_subscriptions SET subscription_token_hash=$1,webhook_secret_ref='env:webhook-key' WHERE enabled AND trigger_kind='connections_event' AND flow_id=(SELECT id FROM fl_flows WHERE slug=$2)", [tokenHash, example.slug]));
    const updatedConfig = buildFlowsConfigEnvelope({ flows: [{ ...example, title: 'Updated review title' }] });
    const updatedPlan = await (await post('/v1/config/plan', { config: updatedConfig })).json();
    // H2: concurrent subscription rotation during ingress must NOT drop event as 202 ignored
    const concurrentEvent = { event_id: 'concurrent-evt-01', event_name: 'order_created', properties: { total_cents: 75000, risk_level: 'high' } };
    const [applyConcurrent, ingressConcurrent] = await Promise.all([
      post('/v1/config/apply', { config: updatedConfig, dry_run: false, expected_revision: updatedPlan.before_revision, plan_hash: updatedPlan.plan_hash }),
      ingress(concurrentEvent, signWebhookBody(JSON.stringify(concurrentEvent), secret, now)),
    ]);
    assert.equal(applyConcurrent.status, 200);
    assert.equal(ingressConcurrent.status, 202);
    assert.equal((await ingressConcurrent.json()).status, 'accepted');
    const subscription = await withOrgTx(pool, org, (client) => client.query("SELECT s.subscription_token_hash,s.webhook_secret_ref FROM fl_trigger_subscriptions s JOIN fl_flows f ON f.id=s.flow_id WHERE s.enabled AND f.slug=$1", [example.slug]));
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
    const pin = await app.request(`/v1/flows/${manualFlow.slug}/pin-data/done`, { method: 'PUT', headers, body: JSON.stringify({ value: 42 }) });
    assert.equal(pin.status, 200);
    assert.equal((await app.request(`/v1/flows/${manualFlow.slug}/pin-data/done`, { method: 'PUT', headers, body: JSON.stringify({ token: 'sk_live_1234567890abcdef' }) })).status, 422);
    const simulated = await post(`/v1/flows/${manualFlow.slug}/simulate`, {});
    const simulation = await simulated.json();
    assert.equal(simulation.executedExternalWrites, 0);
    assert.deepEqual(simulation.steps[0].output, { value: 42 });
    const overridden = await (await post(`/v1/flows/${manualFlow.slug}/simulate`, { pinData: { done: { value: 43 } } })).json();
    assert.deepEqual(overridden.steps[0].output, { value: 43 });

    let clock = now;
    const stateApp = createApp({ pool, authResolver: () => null, ingressResolver: () => null, internalAuthSecret: 'internal-test-secret', workflowStarter: { async startWorkflow() { throw new Error('unexpected'); } }, nowSec: () => clock });
    const signed = (method: string, path: string, value?: unknown, orgHeader = org) => {
      const raw = value === undefined ? '' : JSON.stringify(value);
      return stateApp.request(path, { method, headers: { 'content-type': 'application/json', 'x-archway-org-id': orgHeader, 'x-archway-internal-signature': signInternalRequest(method, path, raw, 'internal-test-secret', clock) }, ...(raw ? { body: raw } : {}) });
    };
    const statePath = `/internal/state/${org}/test/key`;
    assert.equal((await signed('PUT', statePath, { value: { count: 1 }, expires_at: now + 5 })).status, 200);
    assert.deepEqual((await (await signed('GET', statePath)).json()).value, { count: 1 });
    assert.equal((await signed('GET', statePath, undefined, otherOrg)).status, 401);
    assert.equal((await signed('PUT', statePath, { value: { token: 'sk_live_1234567890abcdef' } })).status, 400);
    clock += 6;
    assert.equal((await signed('GET', statePath)).status, 404);
    assert.equal((await signed('DELETE', statePath)).status, 200);
    const dedupePath = `/internal/dedupe/${org}/test/key`;
    assert.equal((await (await signed('POST', dedupePath, { ttlSec: 5 })).json()).duplicate, false);
    assert.equal((await (await signed('POST', dedupePath, { ttlSec: 5 })).json()).duplicate, true);
    clock += 6;
    assert.equal((await (await signed('POST', dedupePath, { ttlSec: 5 })).json()).duplicate, false);

    const replayRun = await withOrgTx(pool, org, client => client.query<{ id: string }>('SELECT id FROM fl_runs WHERE workflow_id=$1', [`${org}:${example.slug}:high-event`]));
    assert.equal((await post(`/v1/runs/${replayRun.rows[0]?.id}/replay`, { fromNodeId: 'approve_hold' })).status, 409);
    const replayed = await post(`/v1/runs/${replayRun.rows[0]?.id}/replay`, { fromNodeId: 'approve_hold', overridePolicy: true });
    assert.equal(replayed.status, 201, await replayed.clone().text());
    assert.equal(calls.at(-1)?.replay?.overrideNonIdempotent, true);
    const webhookApp = createApp({ pool, authResolver: createStaticTokenAuthResolver({ [token]: { orgId: org, actorId: 'actor', orgRole: 'admin', scopes: ['flows:write'] }, reader: { orgId: org, actorId: 'reader', orgRole: 'viewer', scopes: ['flows:read'] } }), ingressResolver: () => null, internalAuthSecret: 'internal-test-secret', webhookSecretResolver: ref => ref === 'env:webhook-key' ? secret : null, workflowStarter: { async startWorkflow(request) { return { workflowId: request.workflowId, runId: 'async-run' }; }, async startSyncWebhook() { return { status: 201, headers: { 'content-type': 'application/json' }, body: { accepted: true } }; } }, nowSec: () => now });
    const webhookFlow = { ...manualFlow, slug: 'inbound-webhook', title: 'Inbound', trigger: { id: 'start', type: 'webhook' }, nodes: [{ id: 'reply', type: 'respond_to_webhook', body: { accepted: true } }], edges: [{ from: 'start', port: 'out', to: 'reply' }] };
    const webhookPost = (path: string, data: unknown, auth = token) => webhookApp.request(path, { method: 'POST', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' }, body: JSON.stringify(data) });
    assert.equal((await webhookPost('/v1/flows', { slug: webhookFlow.slug, title: webhookFlow.title })).status, 201);
    assert.equal((await webhookPost(`/v1/flows/${webhookFlow.slug}/versions`, webhookFlow)).status, 201);
    assert.equal((await webhookPost(`/v1/flows/${webhookFlow.slug}/publish`, {})).status, 200);
    assert.equal((await webhookPost(`/v1/flows/${webhookFlow.slug}/webhook-token`, {}, 'reader')).status, 403);
    const minted = await webhookPost(`/v1/flows/${webhookFlow.slug}/webhook-token`, { webhook_secret_ref: 'env:webhook-key' });
    assert.equal(minted.status, 201);
    const mintedBody = await minted.json();
    const stored = await withOrgTx(pool, org, client => client.query<{ subscription_token_hash: string }>('SELECT subscription_token_hash FROM fl_trigger_subscriptions WHERE id=$1', [mintedBody.subscription_id]));
    assert.notEqual(stored.rows[0]?.subscription_token_hash, mintedBody.token);
    const payload = JSON.stringify({ hello: 'world' });
    const webhookPath = `/v1/ingress/webhooks/${mintedBody.token}`;
    assert.equal((await webhookApp.request(webhookPath, { method: 'POST', body: payload })).status, 401);
    const response = await webhookApp.request(webhookPath, { method: 'POST', headers: { 'x-archway-signature': signWebhookBody(payload, secret, now) }, body: payload });
    assert.equal(response.status, 201, await response.clone().text());
    assert.deepEqual(await response.json(), { accepted: true });
    // L1: Prune removes unmanaged flows cleanly in fl_flows -> fl_trigger_subscriptions lock order
    const prunePlan = await (await post('/v1/config/plan', { config: updatedConfig, prune: true })).json();
    const pruned = await post('/v1/config/apply', { config: updatedConfig, dry_run: false, prune: true, expected_revision: prunePlan.before_revision, plan_hash: prunePlan.plan_hash });
    assert.equal(pruned.status, 200);
    const prunedBody = await pruned.json();
    assert.equal(prunedBody.summary.delete, 3);
  } finally { await pool.end(); await admin.end(); }
});


test('internal signatures bind method, path, body and timestamp', () => {
  const signature = signInternalRequest('post', '/internal/runs/a/steps', body, 'secret', now);
  assert.equal(verifyInternalSignature('POST', '/internal/runs/a/steps', body, signature, 'secret', { nowSec: now }), true);
  for (const [method, path, time] of [['GET','/internal/runs/a/steps',now],['POST','/internal/runs/b/steps',now],['POST','/internal/runs/a/steps',now+301],['POST','/internal/runs/a/steps',now-301]] as const) assert.equal(verifyInternalSignature(method, path, body, signature, 'secret', { nowSec: time }), false);
  assert.equal(verifyInternalSignature('POST', '/internal/runs/a/steps', body, `t=${now},${signature}`, 'secret', { nowSec: now }), false);
});

test('body limits apply before authentication to declared and streamed bytes', async () => {
  const pool = {} as Pool;
  const app = createApp({ pool, authResolver: () => null, ingressResolver: () => null, internalAuthSecret: 'secret', workflowStarter: { async startWorkflow() { throw new Error('not called'); } } });
  for (const [path, limit] of [['/v1/ingress/connections/test', 1024 * 1024], ['/internal/runs/a/steps', 1024 * 1024], ['/v1/config/apply', 4 * 1024 * 1024]] as const) {
    assert.equal((await app.request(path, { method: 'POST', headers: { 'content-length': String(limit + 1) }, body: 'x' })).status, 413);
    const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(limit + 1)); controller.close(); } });
    const request = new Request(`http://localhost${path}`, { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
    assert.equal((await app.fetch(request)).status, 413);
    const spoofedStream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(limit + 1)); controller.close(); } });
    const spoofed = new Request(`http://localhost${path}`, { method: 'POST', headers: { 'content-length': '10' }, body: spoofedStream, duplex: 'half' } as RequestInit);
    assert.equal((await app.fetch(spoofed)).status, 413);
    assert.equal((await app.request(path, { method: 'POST', headers: { 'content-length': 'bad' }, body: 'x' })).status, 413);
  }
});


test('extension catalog requires authentication and auth failures expose only public errors', async () => {
  const pool = {} as Pool;
  const app = createApp({ pool, authResolver: token => token === 'ok' ? { orgId: 'org', actorId: 'user' } : { ok: false, status: 503, error: 'temporarily_unavailable', reason: 'private_detail' } as any, ingressResolver: () => null, internalAuthSecret: 'test', workflowStarter: { async startWorkflow() { throw new Error('unexpected'); } } });
  assert.equal((await app.request('/v1/extensions')).status, 401);
  const failure = await app.request('/v1/extensions', { headers: { authorization: 'Bearer fail' } });
  assert.equal(failure.status, 503);
  assert.deepEqual(await failure.json(), { ok: false, error: 'temporarily_unavailable' });
  const response = await app.request('/v1/extensions', { headers: { authorization: 'Bearer ok' } });
  assert.equal(response.status, 200);
  const result = await response.json() as { ok: boolean; extensions: unknown[]; palette: { triggers: unknown[] } };
  assert.equal(result.ok, true);
  assert.equal(result.extensions.length, BUILTIN_ESTATE_MANIFESTS.length);
  assert.equal(result.extensions.length, 6);
  const expectedTriggerCount = BUILTIN_ESTATE_MANIFESTS.reduce((sum, manifest) => sum + manifest.triggers.length, 0);
  assert.equal(result.palette.triggers.length, expectedTriggerCount);
});
