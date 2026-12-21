import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { applyControlPlaneSchema, createPool } from '@archwayai/flows-db';
import { buildFlowsConfigEnvelope } from '@archwayai/flows-config';
import {
  createApp,
  createStaticTokenAuthResolver,
  signInternalRequest,
  signWebhookBody,
  DEFAULT_ORG_QUOTA,
} from '../dist/index.js';

const url = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://flows_admin:flows_dev_password@127.0.0.1:15439/archway_flows_dev';
const appPassword = process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026';
const required = process.env.FLOWS_REQUIRE_PG === '1' || Boolean(process.env.FLOWS_TEST_DATABASE_URL);
const fixedNow = 1797724800;

test('fine-grained RBAC distinguishes owner/admin, editor, and viewer roles', async () => {
  const client = {
    async query(sql: string, args: unknown[] = []) {
      if (sql.startsWith('INSERT INTO fl_flows')) {
        return { rows: [{ id: String(args[0]), slug: String(args[2]), title: String(args[3]), description: null, status: 'draft', active_version_id: null }] };
      }
      if (sql.startsWith('SELECT max_runs_per_day')) return { rows: [] };
      if (sql.startsWith('SELECT id,org_id,actor_id')) return { rows: [] };
      return { rows: [] };
    },
    release() {},
  };
  const app = createApp({
    pool: { connect: async () => client } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org', actorId: 'adm', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      editor: { orgId: 'org', actorId: 'ed', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
      viewer: { orgId: 'org', actorId: 'vw', orgRole: 'viewer', scopes: ['flows:read'] },
      editorReadOnly: { orgId: 'org', actorId: 'ed2', orgRole: 'editor', scopes: ['flows:read'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    nowSec: () => fixedNow,
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
  });

  const auth = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers: auth('editor'), body: JSON.stringify({ slug: 'editor-draft', title: 'Draft' }) })).status, 201);
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers: auth('editorReadOnly'), body: JSON.stringify({ slug: 'editor-draft', title: 'Draft' }) })).status, 403);
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers: auth('viewer'), body: JSON.stringify({ slug: 'viewer-draft', title: 'Draft' }) })).status, 403);

  assert.equal((await app.request('/v1/flows/editor-draft/publish', { method: 'POST', headers: auth('editor'), body: '{}' })).status, 403);
  assert.equal((await app.request('/v1/flows/editor-draft/webhook-token', { method: 'POST', headers: auth('editor'), body: '{}' })).status, 403);
  assert.equal((await app.request('/v1/quotas', { method: 'PUT', headers: auth('editor'), body: JSON.stringify({ max_runs_per_day: 5 }) })).status, 403);
  assert.equal((await app.request('/v1/audit/export', { headers: auth('editor') })).status, 403);
  assert.equal((await app.request('/v1/audit/export', { headers: auth('viewer') })).status, 403);

  const adminAudit = await app.request('/v1/audit/export?format=json', { headers: auth('admin') });
  assert.equal(adminAudit.status, 200);
  const viewerQuotas = await app.request('/v1/quotas', { headers: auth('viewer') });
  assert.equal(viewerQuotas.status, 200);
  const quotaBody = await viewerQuotas.json() as { max_runs_per_day: number; is_default: boolean };
  assert.equal(quotaBody.max_runs_per_day, DEFAULT_ORG_QUOTA.max_runs_per_day);
  assert.equal(quotaBody.is_default, true);
});

test('Phase 4 quotas, step metering, and immutable audit export on Postgres 18 with FORCE RLS', async (t) => {
  const admin = createPool(url, { connectionTimeoutMillis: 2000 });
  try {
    try { await admin.query('SELECT 1'); } catch (error) {
      if (required) throw error;
      t.skip('Postgres unavailable');
      return;
    }
    const roleExists = await admin.query("SELECT 1 FROM pg_roles WHERE rolname='flows_app'");
    if (!roleExists.rowCount || process.env.FLOWS_TEST_BOOTSTRAP === '1') {
      await applyControlPlaneSchema(admin, { appPassword });
    }
    const runtimeUrl = new URL(url);
    runtimeUrl.username = 'flows_app';
    runtimeUrl.password = appPassword;
    const pool = createPool(runtimeUrl.toString(), { connectionTimeoutMillis: 2000 });
    try {
      const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
      const orgA = `p4a_${suffix}`;
      const orgB = `p4b_${suffix}`;
      const internalSecret = 'phase4-internal-secret';
      const webhookSecret = 'phase4-webhook-secret';
      const starts: Array<{ orgId: string; workflowId: string; runRecordId?: string }> = [];
      const app = createApp({
        pool,
        authResolver: createStaticTokenAuthResolver({
          adminA: { orgId: orgA, actorId: 'alice', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
          editorA: { orgId: orgA, actorId: 'eddie', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
          adminB: { orgId: orgB, actorId: 'bob', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
        }),
        ingressResolver: slug => slug === orgA ? { orgId: orgA, webhookSecret } : slug === orgB ? { orgId: orgB, webhookSecret } : null,
        webhookSecretResolver: ref => ref === 'env:p4-wh' ? webhookSecret : null,
        internalAuthSecret: internalSecret,
        nowSec: () => fixedNow,
        workflowStarter: {
          async startWorkflow(req) {
            starts.push({ orgId: req.orgId, workflowId: req.workflowId, runRecordId: req.runRecordId });
            return { workflowId: req.workflowId, runId: `temporal-${starts.length}` };
          },
        },
      });
      const auth = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
      const hookFlow = {
        schema: 'archway.flows.definition.v1',
        slug: 'quota-hook',
        title: 'Quota Hook',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: { id: 'start', type: 'webhook' },
        nodes: [{ id: 'done', type: 'noop' }],
        edges: [{ from: 'start', port: 'out', to: 'done' }],
      };

      assert.equal((await app.request('/v1/flows', { method: 'POST', headers: auth('editorA'), body: JSON.stringify({ slug: hookFlow.slug, title: hookFlow.title }) })).status, 201);
      const verRes = await app.request(`/v1/flows/${hookFlow.slug}/versions`, { method: 'POST', headers: auth('editorA'), body: JSON.stringify(hookFlow) });
      assert.equal(verRes.status, 201);
      assert.equal((await app.request(`/v1/flows/${hookFlow.slug}/publish`, { method: 'POST', headers: auth('editorA'), body: '{}' })).status, 403);
      assert.equal((await app.request(`/v1/flows/${hookFlow.slug}/publish`, { method: 'POST', headers: auth('adminA'), body: '{}' })).status, 200);
      const mintA = await (await app.request(`/v1/flows/${hookFlow.slug}/webhook-token`, { method: 'POST', headers: auth('adminA'), body: JSON.stringify({ webhook_secret_ref: 'env:p4-wh' }) })).json() as { token: string };

      const packB = buildFlowsConfigEnvelope({ flows: [hookFlow] });
      const planB = await (await app.request('/v1/config/plan', { method: 'POST', headers: auth('adminB'), body: JSON.stringify({ config: packB }) })).json() as { before_revision: string; plan_hash: string };
      assert.equal((await app.request('/v1/config/apply', { method: 'POST', headers: auth('adminB'), body: JSON.stringify({ config: packB, dry_run: false, expected_revision: planB.before_revision, plan_hash: planB.plan_hash }) })).status, 200);
      const mintB = await (await app.request(`/v1/flows/${hookFlow.slug}/webhook-token`, { method: 'POST', headers: auth('adminB'), body: JSON.stringify({ webhook_secret_ref: 'env:p4-wh' }) })).json() as { token: string };

      const setQuota = await app.request('/v1/quotas', {
        method: 'PUT',
        headers: auth('adminA'),
        body: JSON.stringify({ max_runs_per_day: 2, max_concurrent_runs: 1, max_steps_per_month: 100 }),
      });
      assert.equal(setQuota.status, 200);
      assert.equal((await setQuota.json() as { max_runs_per_day: number }).max_runs_per_day, 2);

      const postSigned = (token: string, bodyObj: Record<string, unknown>) => {
        const raw = JSON.stringify(bodyObj);
        return app.request(`/v1/ingress/webhooks/${token}`, {
          method: 'POST',
          headers: { 'x-archway-signature': signWebhookBody(raw, webhookSecret, fixedNow) },
          body: raw,
        });
      };

      const run1 = await postSigned(mintA.token, { seq: 1 });
      assert.equal(run1.status, 202);
      const run1RecordId = starts.at(-1)!.runRecordId!;

      const concurrentBlocked = await postSigned(mintA.token, { seq: 2 });
      assert.equal(concurrentBlocked.status, 429);
      assert.equal(concurrentBlocked.headers.get('retry-after'), '60');
      assert.equal((await concurrentBlocked.json() as { metric: string }).metric, 'max_concurrent_runs');

      const orgBRun = await postSigned(mintB.token, { seq: 1 });
      assert.equal(orgBRun.status, 202);

      const stepBatchPath = `/internal/runs/${run1RecordId}/steps/batch`;
      const stepBatchBody = JSON.stringify({
        org_id: orgA,
        run_id: run1RecordId,
        steps: [
          { node_id: 'step_a', status: 'succeeded' },
          { node_id: 'step_b', status: 'succeeded' },
          { node_id: 'done', status: 'succeeded', run_status: 'succeeded' },
        ],
      });
      const stepRes = await app.request(stepBatchPath, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-archway-org-id': orgA,
          'x-archway-internal-signature': signInternalRequest('POST', stepBatchPath, stepBatchBody, internalSecret, fixedNow),
        },
        body: stepBatchBody,
      });
      assert.equal(stepRes.status, 200);

      const retrySeq2 = await postSigned(mintA.token, { seq: 2 });
      assert.equal(retrySeq2.status, 202);
      const run2RecordId = starts.at(-1)!.runRecordId!;

      const finish2Path = `/internal/runs/${run2RecordId}/steps`;
      const finish2Body = JSON.stringify({ org_id: orgA, run_id: run2RecordId, node_id: 'done', status: 'succeeded', run_status: 'succeeded' });
      assert.equal((await app.request(finish2Path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-archway-org-id': orgA,
          'x-archway-internal-signature': signInternalRequest('POST', finish2Path, finish2Body, internalSecret, fixedNow),
        },
        body: finish2Body,
      })).status, 200);

      const dailyBlocked = await postSigned(mintA.token, { seq: 3 });
      assert.equal(dailyBlocked.status, 429);
      assert.equal((await dailyBlocked.json() as { metric: string }).metric, 'max_runs_per_day');

      const usageA = await (await app.request('/v1/usage?days=7', { headers: auth('adminA') })).json() as {
        active_runs: number;
        day: { runs_started: number; steps_recorded: number };
        month: { runs_started: number; steps_recorded: number };
      };
      assert.equal(usageA.active_runs, 0);
      assert.equal(usageA.day.runs_started, 2);
      assert.equal(usageA.day.steps_recorded, 4);
      assert.equal(usageA.month.runs_started, 2);
      assert.equal(usageA.month.steps_recorded, 4);

      const auditJson = await (await app.request('/v1/audit/export?format=json', { headers: auth('adminA') })).json() as {
        org_id: string;
        count: number;
        entries: Array<{ org_id: string; action: string }>;
      };
      assert.equal(auditJson.org_id, orgA);
      assert.ok(auditJson.entries.every(e => e.org_id === orgA));
      const actionsA = new Set(auditJson.entries.map(e => e.action));
      for (const expected of ['flow.created', 'flow.version_created', 'flow.published', 'webhook.token_minted', 'quota.updated']) {
        assert.ok(actionsA.has(expected), `missing audit action ${expected}`);
      }

      const ndjsonRes = await app.request('/v1/audit/export?format=ndjson&action=quota.updated', { headers: auth('adminA') });
      assert.equal(ndjsonRes.status, 200);
      assert.match(ndjsonRes.headers.get('content-type') ?? '', /application\/x-ndjson/);
      const lines = (await ndjsonRes.text()).trim().split('\n').map(l => JSON.parse(l) as { org_id: string; action: string });
      assert.equal(lines.length, 1);
      assert.equal(lines[0]?.org_id, orgA);
      assert.equal(lines[0]?.action, 'quota.updated');

      const auditB = await (await app.request('/v1/audit/export?format=json', { headers: auth('adminB') })).json() as {
        entries: Array<{ org_id: string; action: string }>;
      };
      assert.ok(auditB.entries.every(e => e.org_id === orgB));
      assert.ok(auditB.entries.some(e => e.action === 'config.applied'));
    } finally {
      await pool.end();
    }
  } finally {
    await admin.end();
  }
});
