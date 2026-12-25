import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHmac, randomUUID } from 'node:crypto';
import { createPool, withOrgTx, applyControlPlaneSchema } from '@archwayai/flows-db';
import { buildFlowsConfigEnvelope } from '@archwayai/flows-config';
import { BUILTIN_ESTATE_MANIFESTS } from '@archwayai/flows-extensions';
import { createApp, createStaticTokenAuthResolver, signWebhookBody, verifyWebhookSignature, signInternalRequest, verifyInternalSignature, WorkflowBridgeError } from '../dist/index.js';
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
      if (sql.includes('FROM fl_runs') && sql.includes('WHERE r.id=')) return { rows: [{ id: 'record-1', flow_slug: 'example' }] };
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
        async listConnectTools() {
          return {
            liveAvailable: true,
            tools: [
              {
                name: 'shopify_getOrder',
                schemaHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
                inputSchema: { type: 'object' },
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
              },
              {
                name: 'gorgias_addInternalNote',
                schemaHash: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
                inputSchema: { type: 'object' },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
              },
              {
                name: 'slack_postMessage',
                schemaHash: 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
                inputSchema: { type: 'object' },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
              },
            ],
            skippedCount: 0,
            truncated: false,
          };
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

    const failingEvent = { event_id: 'fail-event-001', event_name: 'order_created', properties: { total_cents: 60000, risk_level: 'high' } };
    starterHook = async () => { throw new WorkflowBridgeError('temporal unavailable', 422, true); };
    const failedIngress = await ingress(failingEvent, signWebhookBody(JSON.stringify(failingEvent), secret, now));
    starterHook = null;
    assert.equal(failedIngress.status, 503);
    const failedRun = await withOrgTx(pool, org, (client) => client.query<{ status: string; error_summary: string | null; finished_at: Date | null }>("SELECT status,error_summary,finished_at FROM fl_runs WHERE trigger_event_id='fail-event-001'"));
    assert.equal(failedRun.rows[0]?.status, 'start_failed');
    assert.equal(failedRun.rows[0]?.error_summary, 'temporal unavailable');
    assert.ok(failedRun.rows[0]?.finished_at !== null);
    const retriedIngress = await ingress(failingEvent, signWebhookBody(JSON.stringify(failingEvent), secret, now));
    assert.equal(retriedIngress.status, 202);
    assert.equal((await retriedIngress.json()).status, 'accepted');
    const recoveredRun = await withOrgTx(pool, org, (client) => client.query<{ status: string; error_summary: string | null; finished_at: Date | null }>("SELECT status,error_summary,finished_at FROM fl_runs WHERE trigger_event_id='fail-event-001'"));
    assert.equal(recoveredRun.rows[0]?.status, 'running');
    assert.equal(recoveredRun.rows[0]?.error_summary, null);
    assert.equal(recoveredRun.rows[0]?.finished_at, null);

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
    assert.equal((await post(stepPath, runningBody, { authorization: 'Bearer internal-test-secret', 'content-type': 'application/json' })).status, 401);
    const legacySig = `sha256=${createHmac('sha256', 'internal-test-secret').update(JSON.stringify(runningBody)).digest('hex')}`;
    assert.equal((await post(stepPath, runningBody, { 'x-archway-internal-signature': legacySig, 'content-type': 'application/json' })).status, 401);
    assert.equal((await sendInternal(runningBody, now - 301)).status, 401);
    assert.equal((await sendInternal({ ...runningBody, output_json: { leaked: 'sk_live_1234567890abcdef' } })).status, 400);
    assert.equal((await sendInternal({ ...runningBody, output_json: { api_key: 'raw-key-value' } })).status, 400);
    assert.equal((await sendInternal({ ...runningBody, status: 'completed' })).status, 400);
    assert.equal((await sendInternal({ ...runningBody, run_status: 'canceled' })).status, 400);
    const runningStep = await sendInternal(runningBody);
    assert.equal(runningStep.status, 200, await runningStep.clone().text());
    const succeededStep = await sendInternal({
      org_id: org, run_id: 'temporal-run-1', node_id: 'task-router', status: 'succeeded',
      ledger_action_id: 'act_001', ledger_receipt_id: 'rcpt_001', run_status: 'succeeded',
    });
    assert.equal(succeededStep.status, 200, await succeededStep.clone().text());
    const replayStep = await sendInternal({
      org_id: org, run_id: 'temporal-run-1', node_id: 'task-router', status: 'running',
      ledger_action_id: 'act_evil', ledger_receipt_id: 'rcpt_evil', run_status: 'running',
    });
    assert.equal(replayStep.status, 409);
    const postStep = await sendInternal({
      org_id: org, run_id: 'temporal-run-1', node_id: 'post_step', status: 'failed', run_status: 'failed',
    });
    assert.equal(postStep.status, 200);
    const verifiedRun = await (await app.request('/v1/runs/temporal-run-1', { headers })).json();
    assert.equal(verifiedRun.status, 'succeeded');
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
    const draftDetail = await (await app.request(`/v1/flows/${manualFlow.slug}`, { headers })).json();
    assert.equal(draftDetail.definition.slug, manualFlow.slug);
    const draftVersions = await (await app.request(`/v1/flows/${manualFlow.slug}/versions`, { headers })).json();
    assert.equal(draftVersions.versions.length, 1);
    assert.equal(draftVersions.versions[0].published, false);
    assert.equal((await app.request(`/v1/flows/${manualFlow.slug}/versions`, { headers: otherHeaders })).status, 404);

    // Real Postgres 18 FORCE RLS check for GET /v1/flows/:slug/observed-schemas (embedded child exclusion + pin clear precedence)
    const obsRes = await app.request(`/v1/flows/${example.slug}/observed-schemas`, { headers });
    assert.equal(obsRes.status, 200);
    const obsBody = (await obsRes.json()) as { ok: boolean; byNodeId: Record<string, unknown>; byToolName: Record<string, unknown> };
    assert.equal(obsBody.ok, true);
    assert.equal(typeof obsBody.byNodeId, 'object');
    assert.equal((await app.request(`/v1/flows/${example.slug}/observed-schemas`, { headers: otherHeaders })).status, 404);
    const published = await post(`/v1/flows/${manualFlow.slug}/publish`, { flow_version_id: versionBody.id });
    assert.equal(published.status, 200);
    assert.equal((await published.json()).flow_version_id, versionBody.id);
    const publishedVersions = await (await app.request(`/v1/flows/${manualFlow.slug}/versions`, { headers })).json();
    assert.equal(publishedVersions.versions[0].published, true);
    const pin = await app.request(`/v1/flows/${manualFlow.slug}/pin-data/done`, { method: 'PUT', headers, body: JSON.stringify({ value: 42 }) });
    assert.equal(pin.status, 200);
    assert.equal((await app.request(`/v1/flows/${manualFlow.slug}/pin-data/done`, { method: 'PUT', headers, body: JSON.stringify({ token: 'sk_live_1234567890abcdef' }) })).status, 422);
    const pinnedDetail = await (await app.request(`/v1/flows/${manualFlow.slug}`, { headers })).json();
    assert.deepEqual(pinnedDetail.pin_data, { done: { value: 42 } });
    const simulated = await post(`/v1/flows/${manualFlow.slug}/simulate`, {});
    const simulation = await simulated.json();
    assert.equal(simulation.executedExternalWrites, 0);
    assert.deepEqual(simulation.steps[0].output, { value: 42 });
    const overridden = await (await post(`/v1/flows/${manualFlow.slug}/simulate`, { pinData: { done: { value: 43 } } })).json();
    assert.deepEqual(overridden.steps[0].output, { value: 43 });
    assert.equal((await app.request(`/v1/flows/${manualFlow.slug}/pin-data/done`, { method: 'DELETE', headers: otherHeaders })).status, 404);
    const clearedPin = await app.request(`/v1/flows/${manualFlow.slug}/pin-data/done`, { method: 'DELETE', headers });
    assert.equal(clearedPin.status, 200);
    assert.equal((await clearedPin.json()).deleted, true);
    const afterClear = await (await app.request(`/v1/flows/${manualFlow.slug}`, { headers })).json();
    assert.deepEqual(afterClear.pin_data, {});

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
    const sig = signWebhookBody(payload, secret, now);
    const response = await webhookApp.request(webhookPath, { method: 'POST', headers: { 'x-archway-signature': sig }, body: payload });
    assert.equal(response.status, 201, await response.clone().text());
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.deepEqual(await response.json(), { accepted: true });
    assert.equal((await webhookApp.request(webhookPath, { method: 'POST', headers: { 'x-archway-signature': sig }, body: payload })).status, 409);
    const [tPart, v1Part] = sig.split(',');
    const mutatedSig = ` ${tPart} , v1=${'0'.repeat(64)} , v1=${v1Part!.slice(3).toUpperCase()} `;
    assert.equal((await webhookApp.request(webhookPath, { method: 'POST', headers: { 'x-archway-signature': mutatedSig }, body: payload })).status, 409);

    const runDetail = await app.request(`/v1/runs/${replayRun.rows[0]?.id}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(runDetail.status, 200);
    assert.equal((await runDetail.json() as { flow_slug: string }).flow_slug, example.slug);

    assert.equal((await app.request(`/v1/flows/${example.slug}/versions?limit=1`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
    assert.equal((await app.request(`/v1/flows/${example.slug}/versions?limit=201`, { headers: { authorization: `Bearer ${token}` } })).status, 400);

    const ownerDedupePath = `/internal/dedupe/${org}/orders/owner-retry-key`;
    assert.equal((await (await signed('POST', ownerDedupePath, { ttlSec: 60, ownerId: 'act-1' })).json()).duplicate, false);
    assert.equal((await (await signed('POST', ownerDedupePath, { ttlSec: 60, ownerId: 'act-1' })).json()).duplicate, false);
    assert.equal((await (await signed('POST', ownerDedupePath, { ttlSec: 60, ownerId: 'act-2' })).json()).duplicate, true);

    const regPath = '/internal/runs/register';
    const regBody = { org_id: org, flow_slug: example.slug, flow_version_id: (await withOrgTx(pool, org, c => c.query<{ active_version_id: string }>('SELECT active_version_id FROM fl_flows WHERE slug=$1', [example.slug]))).rows[0]?.active_version_id, workflow_id: `sched:${org}:test:1`, run_id: 'sched-temporal-run-1', trigger_event_id: 'sched-evt-1', trigger_payload_json: { type: 'schedule' } };
    const regFirst = await signed('POST', regPath, regBody);
    assert.equal(regFirst.status, 200, await regFirst.clone().text());
    const regId = (await regFirst.json() as { id: string }).id;
    const regSecond = await signed('POST', regPath, regBody);
    assert.equal(regSecond.status, 200);
    assert.equal((await regSecond.json() as { id: string }).id, regId);

    // Registered external child subflow (with parent_run_record_id) persists child marker in fl_state_kv and is refused for standalone replay on real Postgres
    const extChildRegBody = {
      org_id: org,
      flow_slug: example.slug,
      flow_version_id: regBody.flow_version_id,
      workflow_id: `parent:${org}:call_child:ext_sub`,
      run_id: 'pending:ext-child-run-1',
      trigger_event_id: regId,
      trigger_payload_json: { itemId: 'item:' },
      parent_run_record_id: regId,
      cancel_on_withdrawal: true,
      is_embedded_child: false,
    };
    const extChildReg = await signed('POST', regPath, extChildRegBody);
    assert.equal(extChildReg.status, 200, await extChildReg.clone().text());
    const extChildRunId = (await extChildReg.json() as { id: string }).id;
    const extChildReplay = await post(`/v1/runs/${extChildRunId}/replay`, {
      fromNodeId: 'approve_hold',
      overridePolicy: true,
    });
    assert.equal(extChildReplay.status, 422);
    assert.deepEqual(await extChildReplay.json(), { ok: false, error: 'child_subflow_replay_unsupported' });

    const pinFlow = { ...manualFlow, slug: 'pin-tombstone-flow', title: 'Pin Tombstone', pinData: { done: { embedded: 1 } } };
    assert.equal((await post('/v1/flows', { slug: pinFlow.slug, title: pinFlow.title })).status, 201);
    assert.equal((await post(`/v1/flows/${pinFlow.slug}/versions`, pinFlow)).status, 201);
    assert.equal((await post(`/v1/flows/${pinFlow.slug}/publish`, {})).status, 200);
    assert.equal((await app.request(`/v1/flows/${pinFlow.slug}/pin-data/done`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } })).status, 200);
    const afterTombstoneClear = await (await app.request(`/v1/flows/${pinFlow.slug}`, { headers: { authorization: `Bearer ${token}` } })).json() as { pin_data: Record<string, unknown>; definition: { pinData?: Record<string, unknown> } };
    assert.equal(afterTombstoneClear.pin_data.done, undefined);
    assert.equal(afterTombstoneClear.definition.pinData?.done, undefined);

    const terminalFailEvent = { event_id: 'terminal-fail-001', event_name: 'order_created', properties: { total_cents: 60000, risk_level: 'high' } };
    assert.equal((await ingress(terminalFailEvent, signWebhookBody(JSON.stringify(terminalFailEvent), secret, now))).status, 202);
    const terminalRun = await withOrgTx(pool, org, c => c.query<{ id: string; flow_version_id: string }>('SELECT id,flow_version_id FROM fl_runs WHERE trigger_event_id=$1', ['terminal-fail-001']));
    const origVersion = terminalRun.rows[0]!.flow_version_id;
    await withOrgTx(pool, org, c => c.query("UPDATE fl_runs SET status='failed',finished_at=now(),error_summary='runtime boom' WHERE id=$1", [terminalRun.rows[0]!.id]));
    const redelivered = await ingress(terminalFailEvent, signWebhookBody(JSON.stringify(terminalFailEvent), secret, now));
    assert.equal(redelivered.status, 202);
    assert.equal((await redelivered.json() as { status: string }).status, 'duplicate');
    const afterRedeliver = await withOrgTx(pool, org, c => c.query<{ status: string; flow_version_id: string }>('SELECT status,flow_version_id FROM fl_runs WHERE id=$1', [terminalRun.rows[0]!.id]));
    assert.equal(afterRedeliver.rows[0]?.status, 'failed');
    assert.equal(afterRedeliver.rows[0]?.flow_version_id, origVersion);

    const prunePlan = await (await post('/v1/config/plan', { config: updatedConfig, prune: true })).json();
    const pruned = await post('/v1/config/apply', { config: updatedConfig, dry_run: false, prune: true, expected_revision: prunePlan.before_revision, plan_hash: prunePlan.plan_hash });
    assert.equal(pruned.status, 200);
    const prunedBody = await pruned.json();
    assert.equal(prunedBody.summary.delete, 4);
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
  assert.equal(result.extensions.length, 7);
  const expectedTriggerCount = BUILTIN_ESTATE_MANIFESTS.reduce((sum, manifest) => sum + manifest.triggers.length, 0);
  assert.equal(result.palette.triggers.length, expectedTriggerCount);
});

test('schedule outbox retries after bridge failure even when config diff is empty, and subflows resolve snapshots', async () => {
  const kv = new Map<string, unknown>();
  const flowsTable = new Map<string, { id: string; slug: string; title: string; status: string; active_version_id: string | null }>();
  const versionsTable = new Map<string, { id: string; flow_id: string; version_num: number; definition_json: Record<string, unknown>; content_sha256: string }>();
  let latestSnapshot: Record<string, unknown> | null = null;
  const client = {
    async query(sql: string, args: unknown[] = []) {
      if (sql.includes('SELECT f.slug,v.definition_json FROM fl_flows')) {
        const rows = [...flowsTable.values()].filter(f => f.status === 'active' && f.active_version_id).map(f => ({ slug: f.slug, definition_json: versionsTable.get(f.active_version_id!)!.definition_json }));
        return { rows };
      }
      if (sql.startsWith('SELECT snapshot_json FROM fl_config_revisions')) {
        return { rows: latestSnapshot ? [{ snapshot_json: latestSnapshot }] : [] };
      }
      if (sql.startsWith('SELECT id, slug, title, description, status, active_version_id FROM fl_flows WHERE slug')) {
        const found = flowsTable.get(String(args[0]));
        return { rows: found ? [found] : [] };
      }
      if (sql.startsWith('INSERT INTO fl_flows')) {
        flowsTable.set(String(args[2]), { id: String(args[0]), slug: String(args[2]), title: String(args[3]), status: 'draft', active_version_id: null });
        return { rows: [] };
      }
      if (sql.startsWith('SELECT id, definition_json, content_sha256 FROM fl_flow_versions')) {
        const found = versionsTable.get(String(args[0]));
        return { rows: found ? [found] : [] };
      }
      if (sql.startsWith('INSERT INTO fl_flow_versions')) {
        const def = JSON.parse(String(args[3])) as Record<string, unknown>;
        versionsTable.set(String(args[0]), { id: String(args[0]), flow_id: String(args[2]), version_num: versionsTable.size + 1, definition_json: def, content_sha256: String(args[4]) });
        return { rows: [] };
      }
      if (sql.startsWith('UPDATE fl_flows SET title=')) {
        const row = [...flowsTable.values()].find(f => f.id === args[0]);
        if (row) { row.status = 'active'; row.active_version_id = String(args[3]); }
        return { rows: [] };
      }
      if (sql.startsWith('SELECT f.id,f.slug,f.active_version_id,v.definition_json FROM fl_flows') && sql.includes('WHERE f.slug = ANY($1::text[])')) {
        const slugs = Array.isArray(args[0]) ? (args[0] as string[]) : [];
        const rows = slugs
          .map(slug => flowsTable.get(slug))
          .filter((f): f is { id: string; slug: string; title: string; status: string; active_version_id: string } => Boolean(f && f.status === 'active' && f.active_version_id))
          .map(f => ({ id: f.id, slug: f.slug, active_version_id: f.active_version_id, definition_json: versionsTable.get(f.active_version_id)!.definition_json }));
        return { rows };
      }
      if (sql.includes('FROM UNNEST($1::text[], $2::text[]) AS u(slug, version_id)')) {
        const slugs = Array.isArray(args[0]) ? (args[0] as string[]) : [];
        const versionIds = Array.isArray(args[1]) ? (args[1] as string[]) : [];
        const rows: Array<{ slug: string; version_id: string; definition_json: Record<string, unknown> }> = [];
        for (let i = 0; i < slugs.length; i++) {
          const f = flowsTable.get(String(slugs[i]));
          const v = versionsTable.get(String(versionIds[i]));
          if (f && v && v.flow_id === f.id) rows.push({ slug: f.slug, version_id: v.id, definition_json: v.definition_json });
        }
        return { rows };
      }
      if (sql.startsWith('INSERT INTO fl_state_kv')) {
        if (args[1] === '_schedule_outbox_lease') {
          const leaseKey = `${args[1]}:lock`;
          if (kv.has(leaseKey)) return { rows: [], rowCount: 0 };
          kv.set(leaseKey, JSON.parse(String(args[2])));
          return { rows: [{ key: 'lock' }], rowCount: 1 };
        }
        if (sql.includes('FROM UNNEST($3::text[],$4::jsonb[])')) {
          const keys = args[2] as string[];
          const values = args[3] as string[];
          for (let i = 0; i < keys.length; i++) kv.set(`${args[1]}:${keys[i]}`, JSON.parse(String(values[i])));
          return { rows: [], rowCount: keys.length };
        }
        if (sql.includes('FROM UNNEST($4::text[])')) {
          const keys = args[3] as string[];
          const value = JSON.parse(String(args[2]));
          for (const key of keys) kv.set(`${args[1]}:${key}`, value);
          return { rows: [], rowCount: keys.length };
        }
        kv.set(`${args[1]}:${args[2]}`, JSON.parse(String(args[3])));
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE fl_state_kv')) {
        const leaseKey = `${args[0]}:lock`;
        const current = kv.get(leaseKey) as { owner?: string } | undefined;
        if (current?.owner === args[1]) return { rows: [{ key: 'lock' }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }
      if (sql.startsWith('SELECT key FROM fl_state_kv')) {
        if (sql.includes('key = ANY($2::text[])')) {
          const keys = Array.isArray(args[1]) ? (args[1] as string[]) : [];
          return { rows: keys.filter(k => kv.has(`${args[0]}:${k}`)).map(key => ({ key })) };
        }
        const leaseKey = `${args[0]}:lock`;
        const current = kv.get(leaseKey) as { owner?: string } | undefined;
        if (current?.owner === args[1]) return { rows: [{ key: 'lock' }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }
      if (sql.startsWith('SELECT key,value_json FROM fl_state_kv WHERE namespace=')) {
        const prefix = `${args[0]}:`;
        const rows = [...kv.entries()].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => ({ key: k.slice(prefix.length), value_json: v }));
        return { rows };
      }
      if (sql.startsWith('SELECT value_json FROM fl_state_kv WHERE namespace=')) {
        const key = `${args[0]}:${args[1]}`;
        return { rows: kv.has(key) ? [{ value_json: kv.get(key) }] : [] };
      }
      if (sql.startsWith('DELETE FROM fl_state_kv WHERE namespace=')) {
        if (args[0] === '_schedule_outbox_lease') {
          kv.delete(`${args[0]}:lock`);
          return { rows: [] };
        }
        kv.delete(`${args[0]}:${args[1]}`);
        return { rows: [] };
      }
      if (sql.startsWith('INSERT INTO fl_config_revisions')) {
        latestSnapshot = JSON.parse(String(args[5])) as Record<string, unknown>;
        return { rows: [] };
      }
      return { rows: [] };
    },
    release() {},
  };
  let syncCalls = 0;
  let failFirst = true;
  const app = createApp({
    pool: { connect: async () => client } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({ tok: { orgId: 'org', actorId: 'actor', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] } }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async syncSchedule() {
        syncCalls++;
        if (failFirst) { failFirst = false; throw new Error('bridge down'); }
      },
    },
  });
  const flowDef = { schema: 'archway.flows.definition.v1', slug: 'daily-flow', title: 'Daily', tenant: { connectProfileSlug: 'store-primary' }, trigger: { id: 'start', type: 'manual' }, nodes: [{ id: 'done', type: 'noop' }], edges: [{ from: 'start', port: 'out', to: 'done' }] };
  const desired = buildFlowsConfigEnvelope({ flows: [flowDef], schedules: [{ slug: 'daily-run', flowSlug: 'daily-flow', cron: '0 3 * * *', timezone: 'UTC' }] });
  const plan1 = await (await app.request('/v1/config/plan', { method: 'POST', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: JSON.stringify({ config: desired }) })).json() as { before_revision: string; plan_hash: string };
  const firstApply = await app.request('/v1/config/apply', { method: 'POST', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: JSON.stringify({ config: desired, dry_run: false, expected_revision: plan1.before_revision, plan_hash: plan1.plan_hash }) });
  const countNamespace = (ns: string) => [...kv.keys()].filter(k => k.startsWith(`${ns}:`)).length;
  assert.equal(firstApply.status, 500);
  assert.equal(syncCalls, 1);
  assert.equal(countNamespace('_schedule_outbox'), 1);
  assert.equal(countNamespace('_strict_http_v1_versions'), 0);
  const plan2 = await (await app.request('/v1/config/plan', { method: 'POST', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: JSON.stringify({ config: desired }) })).json() as { before_revision: string; plan_hash: string; has_changes: boolean };
  assert.equal(plan2.has_changes, false);
  const secondApply = await app.request('/v1/config/apply', { method: 'POST', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: JSON.stringify({ config: desired, dry_run: false, expected_revision: plan2.before_revision, plan_hash: plan2.plan_hash }) });
  assert.equal(secondApply.status, 200);
  assert.equal(syncCalls, 2);
  assert.equal(countNamespace('_schedule_outbox'), 0);
  assert.equal(countNamespace('_strict_http_v1_versions'), 0);
});

test('consent withdrawal signals pending and waiting_approval runs and eager start preserves run_id', async () => {
  const signalled: string[] = [];
  let withdrawalQuery = '';
  const updates: Array<{ sql: string; args: unknown[] }> = [];
  const client = {
    async query(sql: string, args: unknown[] = []) {
      if (sql.includes('SELECT workflow_id FROM fl_runs WHERE person_key=')) {
        withdrawalQuery = sql;
        return { rows: [{ workflow_id: 'org:wf:pending-1' }, { workflow_id: 'org:wf:approval-2' }] };
      }
      if (sql.startsWith('SELECT f.id,f.slug,v.id AS version_id')) {
        return { rows: [{ id: 'f1', slug: 'hook', version_id: 'v1', definition_json: { tenant: { connectProfileSlug: 'store-primary' }, nodes: [{ id: 'done', type: 'noop' }] }, webhook_secret_ref: null }] };
      }
      if (sql.includes('fl_consume_run_quota')) return { rows: [{ exceeded_metric: null, quota_limit: 0, current_usage: 0 }] };
      if (sql.startsWith('INSERT INTO fl_runs')) return { rows: [{ id: 'rec-1' }] };
      if (sql.startsWith('UPDATE fl_runs SET run_id=')) { updates.push({ sql, args }); return { rows: [] }; }
      return { rows: [] };
    },
    release() {},
  };
  const secret = 'wh-secret';
  const app = createApp({
    pool: { query: async () => ({ rows: [{ org_id: 'org', flow_id: 'f1', subscription_id: 'sub-1' }] }), connect: async () => client } as unknown as Pool,
    authResolver: () => null,
    ingressResolver: () => ({ orgId: 'org', webhookSecret: secret }),
    internalAuthSecret: 'int-secret',
    nowSec: () => now,
    workflowStarter: {
      async startWorkflow(req) { return { workflowId: req.workflowId, runId: 'real-temporal-run-id' }; },
      async signalConsentWithdrawal(req) { signalled.push(req.workflowId); },
    },
  });
  const payload = JSON.stringify({ event_id: 'evt_withdraw_01', person_key: 'person-1' });
  const withdrawRes = await app.request('/v1/ingress/connections/org/consent-withdrawal', {
    method: 'POST',
    headers: { 'x-archway-signature': signWebhookBody(payload, secret, now) },
    body: payload,
  });
  assert.equal(withdrawRes.status, 200);
  assert.match(withdrawalQuery, /'pending'/);
  assert.match(withdrawalQuery, /'waiting_approval'/);
  assert.deepEqual(signalled, ['org:wf:pending-1', 'org:wf:approval-2']);

  const hookRes = await app.request('/v1/ingress/webhooks/token', { method: 'POST', body: '{}' });
  assert.equal(hookRes.status, 202);
  assert.equal(updates.length, 1);
  assert.doesNotMatch(updates[0]!.sql, /WHERE id=\$1 AND status='pending'/);
  assert.match(updates[0]!.sql, /SET run_id=\$2,status=CASE WHEN status='pending'/);
});

test('sync webhook 204 strips body, step callback clears start_failed finished_at, and signed webhook retries after 503', async () => {
  const dedupe = new Map<string, { state?: string; nonce: string }>();
  const runRows = new Map<string, { id: string; workflow_id: string; status: string; finished_at: string | null; error_summary: string | null }>();
  let stepUpdateSql = '';
  let failSyncOnce = true;
  const syncDef = { tenant: { connectProfileSlug: 'store-primary' }, nodes: [{ id: 'reply', type: 'respond_to_webhook', status: 204 }] };
  const client = {
    async query(sql: string, args: unknown[] = []) {
      if (sql.startsWith('SELECT f.id,f.slug,v.id AS version_id')) {
        return { rows: [{ id: 'f1', slug: 'hook204', version_id: 'v1', definition_json: syncDef, webhook_secret_ref: 'env:wh-sec' }] };
      }
      if (sql.includes('fl_consume_run_quota')) return { rows: [{ exceeded_metric: null, quota_limit: 0, current_usage: 0 }] };
      if (sql.startsWith('INSERT INTO fl_dedupe_keys')) {
        const key = String(args[1]);
        if (dedupe.has(key)) return { rows: [], rowCount: 0 };
        dedupe.set(key, JSON.parse(String(args[2])));
        return { rows: [{ dedupe_key: key }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT metadata_json FROM fl_dedupe_keys WHERE scope='webhook_signature'")) {
        const entry = dedupe.get(String(args[0]));
        return { rows: entry ? [{ metadata_json: entry }] : [] };
      }
      if (sql.startsWith('UPDATE fl_dedupe_keys SET metadata_json=')) {
        const key = String(args[0]);
        if (dedupe.get(key)?.nonce === String(args[1])) dedupe.set(key, JSON.parse(String(args[2])));
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('DELETE FROM fl_dedupe_keys')) {
        const key = String(args[0]);
        if (dedupe.get(key)?.nonce === String(args[1])) dedupe.delete(key);
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('INSERT INTO fl_runs')) {
        const wf = String(args[2]);
        if ([...runRows.values()].some(r => r.workflow_id === wf)) return { rows: [] };
        const id = String(args[0]);
        runRows.set(id, { id, workflow_id: wf, status: 'pending', finished_at: null, error_summary: null });
        return { rows: [{ id }] };
      }
      if (sql.startsWith("UPDATE fl_runs SET status='pending',run_id=$2")) {
        const row = [...runRows.values()].find(r => r.workflow_id === String(args[0]) && r.status === 'start_failed');
        if (!row) return { rows: [] };
        row.status = 'pending';
        row.finished_at = null;
        row.error_summary = null;
        return { rows: [{ id: row.id, flow_version_id: 'v1', trigger_payload_json: {}, person_key: null, cancel_on_withdrawal: false }] };
      }
      if (sql.startsWith("UPDATE fl_runs SET status='start_failed'")) {
        const row = runRows.get(String(args[0]));
        if (row && row.status === 'pending') {
          row.status = 'start_failed';
          row.finished_at = 'now';
          return { rows: [{ id: row.id }] };
        }
        return { rows: [] };
      }
      if (sql.startsWith('UPDATE fl_runs SET run_id=')) {
        const row = runRows.get(String(args[0]));
        if (row && row.status === 'pending') row.status = String(args[2]);
        return { rows: [] };
      }
      if (sql.includes('FROM fl_runs')) {
        return { rows: [{ id: String(args[0]), flow_id: 'f1', flow_version_id: 'v1', workflow_id: 'org:hook204:1', run_id: String(args[0]), status: 'start_failed', error_summary: 'Workflow start failed', is_error_handler: false }] };
      }
      if (sql.startsWith('INSERT INTO fl_run_steps')) return { rows: [{ id: 'step-1', duration_ms: '42000' }] };
      if (sql.includes('SET status=COALESCE($2,status)')) {
        stepUpdateSql = sql;
        return { rows: [{ status: 'running', error_summary: null }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const secret = 'wh-retry-secret';
  const internalSecret = 'int-step-secret';
  const app = createApp({
    pool: { query: async () => ({ rows: [{ org_id: 'org', flow_id: 'f1', subscription_id: 'sub-204' }] }), connect: async () => client } as unknown as Pool,
    authResolver: () => null,
    ingressResolver: () => null,
    webhookSecretResolver: ref => ref === 'env:wh-sec' ? secret : null,
    internalAuthSecret: internalSecret,
    nowSec: () => now,
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async startSyncWebhook() {
        if (failSyncOnce) { failSyncOnce = false; throw new WorkflowBridgeError('transient', 422, true); }
        return { status: 204, headers: { 'content-type': 'application/json' }, body: { ignored: true }, runId: 'run-204', runStatus: 'succeeded' };
      },
    },
  });
  const payload = JSON.stringify({ event: 'ping' });
  const sig = signWebhookBody(payload, secret, now);
  const first = await app.request('/v1/ingress/webhooks/token', { method: 'POST', headers: { 'x-archway-signature': sig }, body: payload });
  assert.equal(first.status, 503);
  assert.equal(dedupe.size, 0);
  const retry = await app.request('/v1/ingress/webhooks/token', { method: 'POST', headers: { 'x-archway-signature': sig }, body: payload });
  assert.equal(retry.status, 204);
  assert.equal(await retry.text(), '');
  assert.equal(retry.headers.get('content-type'), null);
  const replay = await app.request('/v1/ingress/webhooks/token', { method: 'POST', headers: { 'x-archway-signature': sig }, body: payload });
  assert.equal(replay.status, 409);

  const stepBody = JSON.stringify({ org_id: 'org', run_id: 'run-rec-1', node_id: 'done', status: 'running', run_status: 'running' });
  const stepPath = '/internal/runs/run-rec-1/steps';
  const stepRes = await app.request(stepPath, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-archway-org-id': 'org',
      'x-archway-internal-signature': signInternalRequest('POST', stepPath, stepBody, internalSecret, now),
    },
    body: stepBody,
  });
  assert.equal(stepRes.status, 200);
  const stepJson = await stepRes.json() as { duration_ms: unknown };
  assert.strictEqual(stepJson.duration_ms, 42000);
  assert.match(stepUpdateSql, /WHEN \$2 IN \('running','waiting','waiting_approval','queued','succeeded'\) THEN NULL/);
});

test('embedded child runs refuse parent-definition replay and withdrawal continues past one failing run', async () => {
  const signalled: string[] = [];
  let backfilledRunId: string | null = null;
  const client = {
    async query(sql: string, args: unknown[] = []) {
      if (sql.includes('SELECT workflow_id FROM fl_runs WHERE person_key=')) {
        return { rows: [{ workflow_id: 'org:wf:missing' }, { workflow_id: 'org:wf:alive' }] };
      }
      if (sql.includes('FROM fl_runs')) {
        if (String(args[0]) === 'embedded-run') {
          return { rows: [{ id: 'embedded-run', flow_id: 'f1', flow_version_id: 'v1', workflow_id: 'org:wf:child', run_id: 'pending:org:wf:child', status: 'running', is_embedded_child: true, is_error_handler: false }] };
        }
        return { rows: [{ id: 'child-run', flow_id: 'f1', flow_version_id: 'v1', workflow_id: 'org:wf:child', run_id: 'pending:org:wf:child', status: 'running', is_embedded_child: false, is_error_handler: false }] };
      }
      if (sql.startsWith('UPDATE fl_runs SET run_id=$2') && sql.includes("run_id LIKE 'pending:%'")) {
        backfilledRunId = String(args[1]);
        return { rows: [{ run_id: backfilledRunId }] };
      }
      if (sql.startsWith('INSERT INTO fl_run_steps')) return { rows: [{ id: 'st-1', duration_ms: '10' }] };
      return { rows: [] };
    },
    release() {},
  };
  const secret = 'wh-sec';
  const internalSecret = 'int-sec';
  const app = createApp({
    pool: { connect: async () => client } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({ tok: { orgId: 'org', actorId: 'actor', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] } }),
    ingressResolver: () => ({ orgId: 'org', webhookSecret: secret }),
    internalAuthSecret: internalSecret,
    nowSec: () => now,
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async signalConsentWithdrawal(req) {
        if (req.workflowId === 'org:wf:missing') throw new Error('missing');
        signalled.push(req.workflowId);
      },
    },
  });
  const replayRes = await app.request('/v1/runs/embedded-run/replay', {
    method: 'POST',
    headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
    body: JSON.stringify({ fromNodeId: 'done' }),
  });
  assert.equal(replayRes.status, 422);
  assert.deepEqual(await replayRes.json(), { ok: false, error: 'embedded_child_replay_unsupported' });

  const withdrawBody = JSON.stringify({ event_id: 'evt_w_01', person_key: 'p-1' });
  const withdrawRes = await app.request('/v1/ingress/connections/org/consent-withdrawal', {
    method: 'POST',
    headers: { 'x-archway-signature': signWebhookBody(withdrawBody, secret, now) },
    body: withdrawBody,
  });
  assert.equal(withdrawRes.status, 503);
  assert.deepEqual(signalled, ['org:wf:alive']);

  const stepBody = JSON.stringify({ org_id: 'org', run_id: 'child-run', node_id: 'done', status: 'succeeded', temporal_run_id: 'real-child-run-99' });
  const stepPath = '/internal/runs/child-run/steps';
  const stepRes = await app.request(stepPath, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-archway-org-id': 'org',
      'x-archway-internal-signature': signInternalRequest('POST', stepPath, stepBody, internalSecret, now),
    },
    body: stepBody,
  });
  assert.equal(stepRes.status, 200);
  assert.equal(backfilledRunId, 'real-child-run-99');
});
