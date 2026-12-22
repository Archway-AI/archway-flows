import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { buildFlowsConfigEnvelope } from '@archwayai/flows-config';
import {
  createApp,
  createStaticTokenAuthResolver,
  signInternalRequest,
  signWebhookBody,
  DEFAULT_ORG_QUOTA,
  QuotaExceededError,
  WorkflowBridgeError,
} from '../dist/index.js';
import { consumeRunQuota, recordStepUsage } from '../dist/governance.js';

const url = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://flows_admin:flows_dev_password@127.0.0.1:15439/archway_flows_dev';
const appPassword = process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026';
const backupPassword = 'flows_test_backup_password_2026';
const required = process.env.FLOWS_REQUIRE_PG === '1' || Boolean(process.env.FLOWS_TEST_DATABASE_URL);
const fixedNow = 1797768000;

test('fine-grained RBAC distinguishes owner/admin, editor, and viewer roles and enforces quota ceilings', async () => {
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
      member: { orgId: 'org', actorId: 'mem', orgRole: 'member', scopes: ['flows:read', 'flows:write'] },
      consoleAdminProfile: {
        orgId: 'org',
        actorId: 'cadm',
        orgRole: 'admin',
        scopes: ['profile'],
        consoleAuth: { ok: true, actorKind: 'person', expiresAtMs: (fixedNow + 300) * 1000, subject: 'cadm', orgId: 'org', orgRole: 'admin', scopes: ['profile'], clientId: 'flows-app', firstPartyProfileSession: true },
      },
      consoleUntrustedProfile: {
        orgId: 'org',
        actorId: 'cuadm',
        orgRole: 'admin',
        scopes: ['profile'],
        consoleAuth: { ok: true, actorKind: 'person', expiresAtMs: (fixedNow + 300) * 1000, subject: 'cuadm', orgId: 'org', orgRole: 'admin', scopes: ['profile'] },
      },
      consoleMemberProfile: {
        orgId: 'org',
        actorId: 'cmem',
        orgRole: 'member',
        scopes: ['profile'],
        consoleAuth: { ok: true, actorKind: 'person', expiresAtMs: (fixedNow + 300) * 1000, subject: 'cmem', orgId: 'org', orgRole: 'member', scopes: ['profile'], clientId: 'flows-app', firstPartyProfileSession: true },
      },
      consoleUnknownRoleProfile: {
        orgId: 'org',
        actorId: 'cunk',
        orgRole: 'guest',
        scopes: ['profile'],
        consoleAuth: { ok: true, actorKind: 'person', expiresAtMs: (fixedNow + 300) * 1000, subject: 'cunk', orgId: 'org', orgRole: 'guest', scopes: ['profile'], clientId: 'flows-app', firstPartyProfileSession: true },
      },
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
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers: auth('consoleAdminProfile'), body: JSON.stringify({ slug: 'console-admin-draft', title: 'Draft' }) })).status, 201);
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers: auth('consoleUntrustedProfile'), body: JSON.stringify({ slug: 'untrusted-draft', title: 'Draft' }) })).status, 403);
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers: auth('member'), body: JSON.stringify({ slug: 'member-draft', title: 'Draft' }) })).status, 403);
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers: auth('consoleMemberProfile'), body: JSON.stringify({ slug: 'console-member-draft', title: 'Draft' }) })).status, 403);
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers: auth('editorReadOnly'), body: JSON.stringify({ slug: 'editor-draft', title: 'Draft' }) })).status, 403);
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers: auth('viewer'), body: JSON.stringify({ slug: 'viewer-draft', title: 'Draft' }) })).status, 403);
  assert.equal((await app.request('/v1/flows', { headers: auth('consoleMemberProfile') })).status, 200);
  assert.equal((await app.request('/v1/flows', { headers: auth('consoleUntrustedProfile') })).status, 403);
  assert.equal((await app.request('/v1/flows', { headers: auth('consoleUnknownRoleProfile') })).status, 403);
  assert.equal((await app.request('/v1/runs', { headers: auth('consoleMemberProfile') })).status, 200);
  assert.equal((await app.request('/v1/extensions', { headers: auth('consoleMemberProfile') })).status, 200);
  assert.equal((await app.request('/v1/quotas', { headers: auth('consoleMemberProfile') })).status, 200);
  assert.equal((await app.request('/v1/runs/missing-run/steps', { headers: auth('consoleMemberProfile') })).status, 404);
  assert.equal((await app.request('/v1/runs/missing-run/steps', { headers: auth('consoleUntrustedProfile') })).status, 403);
  assert.equal((await app.request('/v1/runs/missing-run/steps', { headers: auth('consoleUnknownRoleProfile') })).status, 403);

  assert.equal((await app.request('/v1/flows/editor-draft/publish', { method: 'POST', headers: auth('editor'), body: '{}' })).status, 403);
  assert.equal((await app.request('/v1/flows/member-draft/publish', { method: 'POST', headers: auth('member'), body: '{}' })).status, 403);
  assert.equal((await app.request('/v1/flows/console-member-draft/publish', { method: 'POST', headers: auth('consoleMemberProfile'), body: '{}' })).status, 403);
  assert.equal((await app.request('/v1/flows/editor-draft/webhook-token', { method: 'POST', headers: auth('editor'), body: '{}' })).status, 403);
  assert.equal((await app.request('/v1/quotas', { method: 'PUT', headers: auth('editor'), body: JSON.stringify({ max_runs_per_day: 5 }) })).status, 403);
  assert.equal((await app.request('/v1/audit/export', { headers: auth('editor') })).status, 403);
  assert.equal((await app.request('/v1/audit/export', { headers: auth('consoleMemberProfile') })).status, 403);
  assert.equal((await app.request('/v1/audit/export', { headers: auth('viewer') })).status, 403);

  // Tenant admin cannot raise quota above operator ceiling
  const raiseBlocked = await app.request('/v1/quotas', {
    method: 'PUT',
    headers: auth('admin'),
    body: JSON.stringify({ max_runs_per_day: DEFAULT_ORG_QUOTA.max_runs_per_day + 1 }),
  });
  assert.equal(raiseBlocked.status, 403);
  assert.equal((await raiseBlocked.json() as { error: string }).error, 'quota_ceiling_exceeded');

  // Strict RFC 3339 validation on audit export rejects partial and impossible calendar dates
  assert.equal((await app.request('/v1/audit/export?since=2026', { headers: auth('admin') })).status, 400);
  assert.equal((await app.request('/v1/audit/export?since=2026-02-30T00:00:00Z', { headers: auth('admin') })).status, 400);
  assert.equal((await app.request('/v1/audit/export?cursor=not-valid', { headers: auth('admin') })).status, 400);

  // Below-default operator ceilings apply to fresh tenants on both GET and PUT
  const tightApp = createApp({
    pool: { connect: async () => client } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org', actorId: 'adm', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    quotaCeiling: { max_runs_per_day: 100 },
    nowSec: () => fixedNow,
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
  });
  const tightGet = await (await tightApp.request('/v1/quotas', { headers: auth('admin') })).json() as { max_runs_per_day: number; is_default: boolean };
  assert.equal(tightGet.max_runs_per_day, 100);
  assert.equal(tightGet.is_default, true);
  assert.equal((await tightApp.request('/v1/quotas', { method: 'PUT', headers: auth('admin'), body: JSON.stringify({ max_runs_per_day: 500 }) })).status, 403);

  // Above-default operator ceiling keeps fresh tenant at DEFAULT_ORG_QUOTA while letting admin raise up to ceiling
  const highCeilingApp = createApp({
    pool: { connect: async () => client } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org', actorId: 'adm', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    quotaCeiling: { max_runs_per_day: 25_000 },
    nowSec: () => fixedNow,
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
  });
  const highGet = await (await highCeilingApp.request('/v1/quotas', { headers: auth('admin') })).json() as { max_runs_per_day: number; is_default: boolean };
  assert.equal(highGet.max_runs_per_day, DEFAULT_ORG_QUOTA.max_runs_per_day);
  assert.equal(highGet.is_default, true);
  assert.equal((await highCeilingApp.request('/v1/quotas', { method: 'PUT', headers: auth('admin'), body: JSON.stringify({ max_runs_per_day: 25_000 }) })).status, 200);
  assert.equal((await highCeilingApp.request('/v1/quotas', { method: 'PUT', headers: auth('admin'), body: JSON.stringify({ max_runs_per_day: 25_001 }) })).status, 403);

  const adminAudit = await app.request('/v1/audit/export?format=json', { headers: auth('admin') });
  assert.equal(adminAudit.status, 200);
  const viewerQuotas = await app.request('/v1/quotas', { headers: auth('viewer') });
  assert.equal(viewerQuotas.status, 200);
  const quotaBody = await viewerQuotas.json() as { max_runs_per_day: number; is_default: boolean };
  assert.equal(quotaBody.max_runs_per_day, DEFAULT_ORG_QUOTA.max_runs_per_day);
  assert.equal(quotaBody.is_default, true);
});

test('Phase 4 quotas, operator ceilings, start_failed refunds, step dedup, schedule registration, pagination, and backup role on Postgres 18', async (t) => {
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
      let nowClock = fixedNow;
      let nextStartMode: 'ok' | 'fail' | 'timeout504' = 'ok';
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
        nowSec: () => nowClock,
        workflowStarter: {
          async startWorkflow(req) {
            const mode = nextStartMode;
            nextStartMode = 'ok';
            if (mode === 'fail') throw new WorkflowBridgeError('pre-start rejection', 422, true);
            if (mode === 'timeout504') throw new WorkflowBridgeError('Workflow bridge returned HTTP 504', 504, false);
            starts.push({ orgId: req.orgId, workflowId: req.workflowId, runRecordId: req.runRecordId });
            return { workflowId: req.workflowId, runId: `temporal-${starts.length}` };
          },
          async startSyncWebhook(req) {
            const mode = nextStartMode;
            nextStartMode = 'ok';
            if (mode === 'timeout504') throw new WorkflowBridgeError('Workflow bridge returned HTTP 504', 504, false);
            starts.push({ orgId: req.orgId, workflowId: req.workflowId, runRecordId: req.runRecordId });
            return { status: 200, headers: {}, body: { ok: true }, workflowId: req.workflowId, runId: `temporal-sync-${starts.length}`, runStatus: 'succeeded' };
          },
        },
      });
      const auth = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
      const signInt = (method: string, path: string, body: string, orgId: string) => ({
        'content-type': 'application/json',
        'x-archway-org-id': orgId,
        'x-archway-internal-signature': signInternalRequest(method, path, body, internalSecret, fixedNow),
      });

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
      const versionBody = await verRes.json() as { id: string };
      assert.equal((await app.request(`/v1/flows/${hookFlow.slug}/publish`, { method: 'POST', headers: auth('editorA'), body: '{}' })).status, 403);
      assert.equal((await app.request(`/v1/flows/${hookFlow.slug}/publish`, { method: 'POST', headers: auth('adminA'), body: '{}' })).status, 200);
      assert.equal((await app.request(`/v1/flows/${hookFlow.slug}/versions`, { method: 'POST', headers: auth('editorA'), body: JSON.stringify(hookFlow) })).status, 201);
      const flowsSummaryA = await (await app.request('/v1/flows', { headers: auth('adminA') })).json() as { flows: Array<{ slug: string; active_version_num: number | null }> };
      assert.equal(flowsSummaryA.flows.find(item => item.slug === hookFlow.slug)?.active_version_num, 1);
      const mintA = await (await app.request(`/v1/flows/${hookFlow.slug}/webhook-token`, { method: 'POST', headers: auth('adminA'), body: JSON.stringify({ webhook_secret_ref: 'env:p4-wh' }) })).json() as { token: string };

      const packB = buildFlowsConfigEnvelope({ flows: [hookFlow] });
      const planB = await (await app.request('/v1/config/plan', { method: 'POST', headers: auth('adminB'), body: JSON.stringify({ config: packB }) })).json() as { before_revision: string; plan_hash: string };
      assert.equal((await app.request('/v1/config/apply', { method: 'POST', headers: auth('adminB'), body: JSON.stringify({ config: packB, dry_run: false, expected_revision: planB.before_revision, plan_hash: planB.plan_hash }) })).status, 200);
      const mintB = await (await app.request(`/v1/flows/${hookFlow.slug}/webhook-token`, { method: 'POST', headers: auth('adminB'), body: JSON.stringify({ webhook_secret_ref: 'env:p4-wh' }) })).json() as { token: string };

      // Tenant admin cannot raise above default ceiling, but operator endpoint can
      assert.equal((await app.request('/v1/quotas', { method: 'PUT', headers: auth('adminA'), body: JSON.stringify({ max_runs_per_day: 50_000 }) })).status, 403);
      const opPath = `/internal/orgs/${orgA}/quotas`;
      const opBody = JSON.stringify({ max_runs_per_day: 50_000 });
      assert.equal((await app.request(opPath, { method: 'PUT', headers: signInt('PUT', opPath, opBody, orgA), body: opBody })).status, 200);

      // Tenant admin can lower quotas to tight test caps
      const setQuota = await app.request('/v1/quotas', {
        method: 'PUT',
        headers: auth('adminA'),
        body: JSON.stringify({ max_runs_per_day: 2, max_concurrent_runs: 1, max_steps_per_month: 100 }),
      });
      assert.equal(setQuota.status, 200);

      const postSigned = (token: string, bodyObj: Record<string, unknown>) => {
        const raw = JSON.stringify(bodyObj);
        return app.request(`/v1/ingress/webhooks/${token}`, {
          method: 'POST',
          headers: { 'x-archway-signature': signWebhookBody(raw, webhookSecret, fixedNow) },
          body: raw,
        });
      };

      // Failed workflow start transitions to start_failed and refunds quota immediately
      nextStartMode = 'fail';
      const failedStart = await postSigned(mintA.token, { seq: 0 });
      assert.equal(failedStart.status, 503);
      const usageAfterFail = await (await app.request('/v1/usage?days=7', { headers: auth('adminA') })).json() as {
        active_runs: number;
        day: { runs_started: number };
      };
      assert.equal(usageAfterFail.active_runs, 0);
      assert.equal(usageAfterFail.day.runs_started, 0);

      // Ambiguous 504 timeout MUST NOT refund quota (keeps run charged and active as running)
      const orgC = `p4c_${suffix}`;
      const appC = createApp({
        pool,
        authResolver: createStaticTokenAuthResolver({
          adminC: { orgId: orgC, actorId: 'carol', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
        }),
        ingressResolver: () => null,
        webhookSecretResolver: ref => ref === 'env:p4-wh' ? webhookSecret : null,
        internalAuthSecret: internalSecret,
        nowSec: () => nowClock,
        workflowStarter: {
          async startWorkflow() { throw new Error('unused'); },
          async startSyncWebhook() { throw new WorkflowBridgeError('Workflow bridge returned HTTP 504', 504, false, true); },
        },
      });
      const syncFlow = {
        schema: 'archway.flows.definition.v1',
        slug: 'sync-timeout-hook',
        title: 'Sync Timeout Hook',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: { id: 'start', type: 'webhook' },
        nodes: [{ id: 'reply', type: 'respond_to_webhook', status: 200, body: { ok: true } }],
        edges: [{ from: 'start', port: 'out', to: 'reply' }],
      };
      const packC = buildFlowsConfigEnvelope({ flows: [syncFlow] });
      const planC = await (await appC.request('/v1/config/plan', { method: 'POST', headers: auth('adminC'), body: JSON.stringify({ config: packC }) })).json() as { before_revision: string; plan_hash: string };
      assert.equal((await appC.request('/v1/config/apply', { method: 'POST', headers: auth('adminC'), body: JSON.stringify({ config: packC, dry_run: false, expected_revision: planC.before_revision, plan_hash: planC.plan_hash }) })).status, 200);
      const mintC = await (await appC.request(`/v1/flows/${syncFlow.slug}/webhook-token`, { method: 'POST', headers: auth('adminC'), body: JSON.stringify({ webhook_secret_ref: 'env:p4-wh' }) })).json() as { token: string };
      const rawTimeout = JSON.stringify({ slow: true });
      const timeoutSig = signWebhookBody(rawTimeout, webhookSecret, nowClock);
      const timeoutRes = await appC.request(`/v1/ingress/webhooks/${mintC.token}`, {
        method: 'POST',
        headers: { 'x-archway-signature': timeoutSig },
        body: rawTimeout,
      });
      assert.equal(timeoutRes.status, 504);
      // Confirmed-started 504 seals replay guard so exact retry returns 409 duplicate
      assert.equal((await appC.request(`/v1/ingress/webhooks/${mintC.token}`, {
        method: 'POST',
        headers: { 'x-archway-signature': timeoutSig },
        body: rawTimeout,
      })).status, 409);
      const usageC = await (await appC.request('/v1/usage?days=7', { headers: auth('adminC') })).json() as {
        active_runs: number;
        day: { runs_started: number };
      };
      assert.equal(usageC.active_runs, 1);
      assert.equal(usageC.day.runs_started, 1);

      // Uncertain start (socket reset / timeout before dispatch): keeps quota charged, seals guard,
      // and releases concurrency after >300s (timed_out) WITHOUT refunding daily runs!
      const orgE = `p4e_${suffix}`;
      let orgEClock = fixedNow;
      let orgEMode: 'timeout' | 'reset' | 'ok' = 'timeout';
      const appE = createApp({
        pool,
        authResolver: createStaticTokenAuthResolver({
          adminE: { orgId: orgE, actorId: 'eve', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
        }),
        ingressResolver: () => null,
        webhookSecretResolver: ref => ref === 'env:p4-wh' ? webhookSecret : null,
        internalAuthSecret: internalSecret,
        nowSec: () => orgEClock,
        workflowStarter: {
          async startWorkflow(req) {
            if (orgEMode === 'timeout') throw new DOMException('Timeout before dispatch', 'TimeoutError');
            if (orgEMode === 'reset') throw new TypeError('fetch failed');
            return { workflowId: req.workflowId, runId: `run-e-${orgEClock}` };
          },
        },
      });
      const packE = buildFlowsConfigEnvelope({ flows: [hookFlow] });
      const planE = await (await appE.request('/v1/config/plan', { method: 'POST', headers: auth('adminE'), body: JSON.stringify({ config: packE }) })).json() as { before_revision: string; plan_hash: string };
      assert.equal((await appE.request('/v1/config/apply', { method: 'POST', headers: auth('adminE'), body: JSON.stringify({ config: packE, dry_run: false, expected_revision: planE.before_revision, plan_hash: planE.plan_hash }) })).status, 200);
      assert.equal((await appE.request('/v1/quotas', { method: 'PUT', headers: auth('adminE'), body: JSON.stringify({ max_runs_per_day: 2, max_concurrent_runs: 1 }) })).status, 200);
      const mintE = await (await appE.request(`/v1/flows/${hookFlow.slug}/webhook-token`, { method: 'POST', headers: auth('adminE'), body: JSON.stringify({ webhook_secret_ref: 'env:p4-wh' }) })).json() as { token: string };
      const postE = (payload: Record<string, unknown>) => {
        const raw = JSON.stringify(payload);
        return appE.request(`/v1/ingress/webhooks/${mintE.token}`, {
          method: 'POST',
          headers: { 'x-archway-signature': signWebhookBody(raw, webhookSecret, orgEClock) },
          body: raw,
        });
      };
      // 1) Timeout before dispatch -> 504 uncertain, pending + uncertain_start, active=1, day=1
      assert.equal((await postE({ n: 1 })).status, 504);
      // 2) Immediate second request hits concurrency cap (429) while <300s
      orgEClock += 100;
      assert.equal((await postE({ n: 2 })).status, 429);
      // 3) After >300s, reaper marks uncertain_start -> timed_out (releasing concurrency!) WITHOUT refunding day runs!
      orgEClock += 300;
      orgEMode = 'reset';
      // Socket reset also fails closed (504, NO refund): day.runs_started is now 2!
      assert.equal((await postE({ n: 3 })).status, 504);
      const usageEAfterReset = await (await appE.request('/v1/usage?days=7', { headers: auth('adminE') })).json() as {
        active_runs: number;
        day: { runs_started: number };
      };
      assert.equal(usageEAfterReset.active_runs, 1);
      assert.equal(usageEAfterReset.day.runs_started, 2);
      // 4) After another >300s on SAME UTC day, concurrency reaps timed_out, but dayRuns=2 is NOT refunded -> 429!
      orgEClock += 400;
      orgEMode = 'ok';
      assert.equal((await postE({ n: 4 })).status, 429);
      // 5) Next UTC day: reaper clears stale uncertain_start -> timed_out and fresh run SUCCEEDS (202)!
      orgEClock += 86_400;
      assert.equal((await postE({ n: 5 })).status, 202);
      const timedOutE = await admin.query<{ cnt: string }>("SELECT COUNT(*)::text AS cnt FROM fl_runs WHERE org_id=$1 AND status='timed_out'", [orgE]);
      assert.equal(Number(timedOutE.rows[0]?.cnt), 2);

      // Post-start DB persistence failure after confirmed workflow start MUST NOT refund quota or delete replay guard
      let failRunUpdateOnce = true;
      const interceptPool = {
        query: (...args: Parameters<Pool['query']>) => pool.query(...args),
        async connect() {
          const inner = await pool.connect();
          const origQuery = inner.query.bind(inner);
          const origRelease = inner.release.bind(inner);
          inner.query = ((sql: unknown, params?: unknown) => {
            if (failRunUpdateOnce && typeof sql === 'string' && sql.startsWith("UPDATE fl_runs SET run_id=$2,status=CASE WHEN status='pending'")) {
              failRunUpdateOnce = false;
              return Promise.reject(new Error('simulated post-start DB failure'));
            }
            return (origQuery as (a: unknown, b?: unknown) => unknown)(sql, params);
          }) as typeof inner.query;
          inner.release = ((err?: Error | boolean) => {
            inner.query = origQuery as typeof inner.query;
            inner.release = origRelease as typeof inner.release;
            return origRelease(err);
          }) as typeof inner.release;
          return inner;
        },
      } as unknown as Pool;
      const appEPersist = createApp({
        pool: interceptPool,
        authResolver: createStaticTokenAuthResolver({
          adminE: { orgId: orgE, actorId: 'eve', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
        }),
        ingressResolver: () => null,
        webhookSecretResolver: ref => ref === 'env:p4-wh' ? webhookSecret : null,
        internalAuthSecret: internalSecret,
        nowSec: () => orgEClock,
        workflowStarter: {
          async startWorkflow(req) { return { workflowId: req.workflowId, runId: 'confirmed-temporal-run' }; },
        },
      });
      assert.equal((await appE.request('/v1/quotas', { method: 'PUT', headers: auth('adminE'), body: JSON.stringify({ max_runs_per_day: 10, max_concurrent_runs: 10 }) })).status, 200);
      const persistRaw = JSON.stringify({ n: 6 });
      const persistSig = signWebhookBody(persistRaw, webhookSecret, orgEClock);
      const persistFailRes = await appEPersist.request(`/v1/ingress/webhooks/${mintE.token}`, {
        method: 'POST',
        headers: { 'x-archway-signature': persistSig },
        body: persistRaw,
      });
      assert.equal(persistFailRes.status, 503);
      assert.equal((await persistFailRes.json() as { error: string }).error, 'run_persistence_failed');
      // Exact same signed webhook MUST be rejected as duplicate (replay guard was sealed, NOT deleted!)
      const replayAfterPersistFail = await appEPersist.request(`/v1/ingress/webhooks/${mintE.token}`, {
        method: 'POST',
        headers: { 'x-archway-signature': persistSig },
        body: persistRaw,
      });
      assert.equal(replayAfterPersistFail.status, 409);
      // Quota was NOT refunded (day 2 has run n=5 + run n=6 = 2 runs_started)
      const usageEAfterPersist = await (await appE.request('/v1/usage?days=7', { headers: auth('adminE') })).json() as {
        day: { runs_started: number };
      };
      assert.equal(usageEAfterPersist.day.runs_started, 2);

      // Transient outage recovery (Fable Round-4 regression test):
      // Connections, Poll, and Signed Webhook retries reclaim uncertain_start WITHOUT dropping events
      // and WITHOUT double-charging quota (and preserve original started_at on repeated failed retries).
      const orgF = `p4f_${suffix}`;
      let orgFClock = fixedNow;
      let orgFMode: 'reset' | 'ok' | 'alreadyExists' = 'reset';
      const appF = createApp({
        pool,
        authResolver: createStaticTokenAuthResolver({
          adminF: { orgId: orgF, actorId: 'frank', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
        }),
        ingressResolver: slug => slug === orgF ? { orgId: orgF, webhookSecret } : null,
        webhookSecretResolver: ref => ref === 'env:p4-wh' ? webhookSecret : null,
        internalAuthSecret: internalSecret,
        nowSec: () => orgFClock,
        workflowStarter: {
          async startWorkflow(req) {
            if (orgFMode === 'reset') throw new TypeError('fetch failed');
            if (orgFMode === 'alreadyExists') return { workflowId: req.workflowId, runId: 'temporal-already-started', alreadyExists: true };
            return { workflowId: req.workflowId, runId: `temporal-recovered-${orgFClock}`, alreadyExists: false };
          },
        },
      });
      const connFlow = {
        schema: 'archway.flows.definition.v1',
        slug: 'conn-retry-flow',
        title: 'Connections Retry Flow',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
        nodes: [{ id: 'done', type: 'noop' }],
        edges: [{ from: 'start', port: 'out', to: 'done' }],
      };
      const pollFlow = {
        schema: 'archway.flows.definition.v1',
        slug: 'poll-retry-flow',
        title: 'Poll Retry Flow',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: { id: 'start', type: 'manual' },
        nodes: [{ id: 'done', type: 'noop' }],
        edges: [{ from: 'start', port: 'out', to: 'done' }],
      };
      const packF = buildFlowsConfigEnvelope({ flows: [hookFlow, connFlow, pollFlow] });
      const planF = await (await appF.request('/v1/config/plan', { method: 'POST', headers: auth('adminF'), body: JSON.stringify({ config: packF }) })).json() as { before_revision: string; plan_hash: string };
      assert.equal((await appF.request('/v1/config/apply', { method: 'POST', headers: auth('adminF'), body: JSON.stringify({ config: packF, dry_run: false, expected_revision: planF.before_revision, plan_hash: planF.plan_hash }) })).status, 200);
      const mintF = await (await appF.request(`/v1/flows/${hookFlow.slug}/webhook-token`, { method: 'POST', headers: auth('adminF'), body: JSON.stringify({ webhook_secret_ref: 'env:p4-wh' }) })).json() as { token: string };

      // (a) Connections event fails with fetch failed (worker restart) -> 503, then retry delivers cleanly (202 accepted) with 1 quota unit!
      const connEvt1 = JSON.stringify({ event_id: 'evt_conn_recover_01', event_name: 'order_created', properties: { total: 100 } });
      orgFMode = 'reset';
      const connFail1 = await appF.request(`/v1/ingress/connections/${orgF}`, {
        method: 'POST',
        headers: { 'x-archway-signature': signWebhookBody(connEvt1, webhookSecret, orgFClock) },
        body: connEvt1,
      });
      assert.equal(connFail1.status, 503);
      orgFClock += 5;
      orgFMode = 'ok';
      const connOk1 = await appF.request(`/v1/ingress/connections/${orgF}`, {
        method: 'POST',
        headers: { 'x-archway-signature': signWebhookBody(connEvt1, webhookSecret, orgFClock) },
        body: connEvt1,
      });
      assert.equal(connOk1.status, 202);
      assert.equal((await connOk1.json() as { status: string }).status, 'accepted');
      const connRun1 = await admin.query<{ status: string; error_summary: string | null }>("SELECT status,error_summary FROM fl_runs WHERE org_id=$1 AND trigger_event_id='evt_conn_recover_01'", [orgF]);
      assert.equal(connRun1.rows[0]?.status, 'running');
      assert.equal(connRun1.rows[0]?.error_summary, null);

      // (b) Connections event fails with fetch failed, retry gets alreadyExists=true -> heals row & returns duplicate, 1 quota unit!
      const connEvt2 = JSON.stringify({ event_id: 'evt_conn_recover_02', event_name: 'order_created', properties: { total: 200 } });
      orgFMode = 'reset';
      assert.equal((await appF.request(`/v1/ingress/connections/${orgF}`, {
        method: 'POST',
        headers: { 'x-archway-signature': signWebhookBody(connEvt2, webhookSecret, orgFClock) },
        body: connEvt2,
      })).status, 503);
      orgFClock += 5;
      orgFMode = 'alreadyExists';
      const connDup2 = await appF.request(`/v1/ingress/connections/${orgF}`, {
        method: 'POST',
        headers: { 'x-archway-signature': signWebhookBody(connEvt2, webhookSecret, orgFClock) },
        body: connEvt2,
      });
      assert.equal(connDup2.status, 202);
      assert.equal((await connDup2.json() as { status: string }).status, 'duplicate');
      const connRun2 = await admin.query<{ status: string; run_id: string; error_summary: string | null }>("SELECT status,run_id,error_summary FROM fl_runs WHERE org_id=$1 AND trigger_event_id='evt_conn_recover_02'", [orgF]);
      assert.equal(connRun2.rows[0]?.status, 'running');
      assert.equal(connRun2.rows[0]?.run_id, 'temporal-already-started');
      assert.equal(connRun2.rows[0]?.error_summary, null);

      // (c) Signed webhook fails with fetch failed -> 504 -> retry with SAME signature succeeds (202) -> 3rd gets 409!
      const whRetryRaw = JSON.stringify({ event: 'worker-restart-retry' });
      const whRetrySig = signWebhookBody(whRetryRaw, webhookSecret, orgFClock);
      orgFMode = 'reset';
      assert.equal((await appF.request(`/v1/ingress/webhooks/${mintF.token}`, {
        method: 'POST',
        headers: { 'x-archway-signature': whRetrySig },
        body: whRetryRaw,
      })).status, 504);
      orgFClock += 5;
      orgFMode = 'ok';
      assert.equal((await appF.request(`/v1/ingress/webhooks/${mintF.token}`, {
        method: 'POST',
        headers: { 'x-archway-signature': whRetrySig },
        body: whRetryRaw,
      })).status, 202);
      assert.equal((await appF.request(`/v1/ingress/webhooks/${mintF.token}`, {
        method: 'POST',
        headers: { 'x-archway-signature': whRetrySig },
        body: whRetryRaw,
      })).status, 409);

      // (d) Poll trigger fails with fetch failed -> 503 (cursor NOT advanced) -> retry succeeds (202, cursor advances)!
      const pollBody = JSON.stringify({ items: [{ key: 'item-1', payload: { x: 1 } }], nextCursor: 'cur-2' });
      orgFMode = 'reset';
      assert.equal((await appF.request(`/v1/triggers/poll/${pollFlow.slug}`, { method: 'POST', headers: auth('adminF'), body: pollBody })).status, 503);
      orgFClock += 5;
      orgFMode = 'ok';
      const pollOk = await appF.request(`/v1/triggers/poll/${pollFlow.slug}`, { method: 'POST', headers: auth('adminF'), body: pollBody });
      assert.equal(pollOk.status, 202);
      const pollJson = await pollOk.json() as { cursor: string; started: Array<{ key: string }> };
      assert.equal(pollJson.cursor, 'cur-2');
      assert.equal(pollJson.started.length, 1);

      // Exact quota accounting across all 4 recovered triggers: 4 runs_started (zero double-charging, zero lost events!)
      const usageF = await (await appF.request('/v1/usage?days=7', { headers: auth('adminF') })).json() as {
        day: { runs_started: number };
      };
      assert.equal(usageF.day.runs_started, 4);

      // (e) H1 + H2 regression: Reclaim of a reaped timed_out run does NOT double-charge daily quota (works even at 100% daily cap),
      // preserves original started_at across retries, AND protects active in-flight retry via lease_expires_at from premature reaping!
      const orgG = `p4g_${suffix}`;
      let orgGClock = fixedNow;
      let orgGMode: 'reset' | 'ok' | 'gate' = 'reset';
      let releaseGate: (() => void) | null = null;
      let inFlightArrived: (() => void) | null = null;
      const appG = createApp({
        pool,
        authResolver: createStaticTokenAuthResolver({
          adminG: { orgId: orgG, actorId: 'grace', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
        }),
        ingressResolver: slug => slug === orgG ? { orgId: orgG, webhookSecret } : null,
        internalAuthSecret: internalSecret,
        nowSec: () => orgGClock,
        workflowStarter: {
          async startWorkflow(req) {
            if (orgGMode === 'reset') throw new TypeError('fetch failed');
            if (orgGMode === 'gate') {
              inFlightArrived?.();
              await new Promise<void>(resolve => { releaseGate = resolve; });
            }
            return { workflowId: req.workflowId, runId: `temporal-g-${orgGClock}`, alreadyExists: false };
          },
        },
      });
      const packG = buildFlowsConfigEnvelope({ flows: [connFlow] });
      const planG = await (await appG.request('/v1/config/plan', { method: 'POST', headers: auth('adminG'), body: JSON.stringify({ config: packG }) })).json() as { before_revision: string; plan_hash: string };
      assert.equal((await appG.request('/v1/config/apply', { method: 'POST', headers: auth('adminG'), body: JSON.stringify({ config: packG, dry_run: false, expected_revision: planG.before_revision, plan_hash: planG.plan_hash }) })).status, 200);
      assert.equal((await appG.request('/v1/quotas', { method: 'PUT', headers: auth('adminG'), body: JSON.stringify({ max_runs_per_day: 2, max_concurrent_runs: 1 }) })).status, 200);

      // 1) Initial delivery fails with fetch failed -> day.runs_started=1, started_at=fixedNow
      const evtG = JSON.stringify({ event_id: 'evt_reap_reclaim_01', event_name: 'order_created', properties: { total: 500 } });
      assert.equal((await appG.request(`/v1/ingress/connections/${orgG}`, {
        method: 'POST',
        headers: { 'x-archway-signature': signWebhookBody(evtG, webhookSecret, orgGClock) },
        body: evtG,
      })).status, 503);
      // 2) Second failed retry at +100s preserves original started_at (fixedNow)!
      orgGClock += 100;
      assert.equal((await appG.request(`/v1/ingress/connections/${orgG}`, {
        method: 'POST',
        headers: { 'x-archway-signature': signWebhookBody(evtG, webhookSecret, orgGClock) },
        body: evtG,
      })).status, 503);
      const startedRowG = await admin.query<{ started_sec: string }>("SELECT FLOOR(EXTRACT(EPOCH FROM started_at))::bigint::text AS started_sec FROM fl_runs WHERE org_id=$1 AND trigger_event_id='evt_reap_reclaim_01'", [orgG]);
      assert.equal(Number(startedRowG.rows[0]?.started_sec), fixedNow);
      // 3) Advance past 300s from fixedNow: a second event triggers the REAL reaper (evt_reap_reclaim_01 -> timed_out, NO refund)
      //    and consumes the 2nd daily run (now at 100% of max_runs_per_day=2!). Finish run 2 so concurrency opens.
      orgGClock = fixedNow + 350;
      orgGMode = 'ok';
      const evtGReaper = JSON.stringify({ event_id: 'evt_reap_trigger_02', event_name: 'order_created', properties: { total: 550 } });
      assert.equal((await appG.request(`/v1/ingress/connections/${orgG}`, {
        method: 'POST',
        headers: { 'x-archway-signature': signWebhookBody(evtGReaper, webhookSecret, orgGClock) },
        body: evtGReaper,
      })).status, 202);
      const reapedRowG = await admin.query<{ status: string }>("SELECT status FROM fl_runs WHERE org_id=$1 AND trigger_event_id='evt_reap_reclaim_01'", [orgG]);
      assert.equal(reapedRowG.rows[0]?.status, 'timed_out');
      const run2RowG = await admin.query<{ id: string }>("SELECT id FROM fl_runs WHERE org_id=$1 AND trigger_event_id='evt_reap_trigger_02'", [orgG]);
      const finishRun2Path = `/internal/runs/${run2RowG.rows[0]!.id}/steps`;
      const finishRun2Body = JSON.stringify({ org_id: orgG, run_id: run2RowG.rows[0]!.id, node_id: 'done', status: 'succeeded', run_status: 'succeeded' });
      assert.equal((await appG.request(finishRun2Path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-archway-org-id': orgG, 'x-archway-internal-signature': signInternalRequest('POST', finishRun2Path, finishRun2Body, internalSecret, orgGClock) }, body: finishRun2Body })).status, 200);
      // 4) Reclaim timed_out run while max_runs_per_day=2 is ALREADY at 100% (dayRuns=2), AND pause mid-dispatch to verify:
      //    - Reclaim SUCCEEDS without double-charging daily quota (H1!)
      //    - Overlapping retry while active gets 503 delivery_in_progress (H2!)
      //    - Another event hitting max_concurrent_runs=1 CANNOT prematurely reap this active retry even though started_at is 350s old (H2!)
      orgGMode = 'gate';
      const arrived = new Promise<void>(resolve => { inFlightArrived = resolve; });
      const inFlightReq = appG.request(`/v1/ingress/connections/${orgG}`, {
        method: 'POST',
        headers: { 'x-archway-signature': signWebhookBody(evtG, webhookSecret, orgGClock) },
        body: evtG,
      });
      await arrived;
      // Concurrent overlapping retry of same event -> 503 delivery_in_progress (not double-started!)
      const overlapRes = await appG.request(`/v1/ingress/connections/${orgG}`, {
        method: 'POST',
        headers: { 'x-archway-signature': signWebhookBody(evtG, webhookSecret, orgGClock) },
        body: evtG,
      });
      assert.equal(overlapRes.status, 503);
      assert.match(await overlapRes.text(), /delivery_in_progress/);
      // Open daily quota while evtG is STILL paused mid-dispatch so evtG3 MUST be blocked by max_concurrent_runs (not daily cap)!
      assert.equal((await appG.request('/v1/quotas', { method: 'PUT', headers: auth('adminG'), body: JSON.stringify({ max_runs_per_day: 10, max_concurrent_runs: 1 }) })).status, 200);
      // Unrelated event while active retry is in-flight -> 429 max_concurrent_runs (reaper MUST NOT reap active lease!)
      const evtG3 = JSON.stringify({ event_id: 'evt_reap_reclaim_03', event_name: 'order_created', properties: { total: 600 } });
      const evtG3Res = await appG.request(`/v1/ingress/connections/${orgG}`, {
        method: 'POST',
        headers: { 'x-archway-signature': signWebhookBody(evtG3, webhookSecret, orgGClock) },
        body: evtG3,
      });
      assert.equal(evtG3Res.status, 429);
      assert.equal((await evtG3Res.json() as { metric: string }).metric, 'max_concurrent_runs');
      // Release gate -> in-flight retry finishes cleanly as running with day.runs_started STILL 2 (no double-charge)!
      releaseGate!();
      const recoveredG = await inFlightReq;
      assert.equal(recoveredG.status, 202);
      const finalRowG = await admin.query<{ status: string; error_summary: string | null }>("SELECT status,error_summary FROM fl_runs WHERE org_id=$1 AND trigger_event_id='evt_reap_reclaim_01'", [orgG]);
      assert.equal(finalRowG.rows[0]?.status, 'running');
      assert.equal(finalRowG.rows[0]?.error_summary, null);
      const usageG = await (await appG.request('/v1/usage?days=7', { headers: auth('adminG') })).json() as { day: { runs_started: number } };
      assert.equal(usageG.day.runs_started, 2);

      // (f) Round-5 H2 regression: aged (350s) reclaimed run that confirms Temporal start but fails completion DB persistence
      //     MUST preserve its concurrency slot against unrelated events with available daily quota until worker callback completes!
      const orgH = `p4h_${suffix}`;
      let orgHClock = fixedNow;
      let orgHMode: 'reset' | 'ok' = 'reset';
      let failOrgHCompletionOnce = false;
      const orgHPool = {
        query: (...args: Parameters<Pool['query']>) => pool.query(...args),
        async connect() {
          const inner = await pool.connect();
          const origQuery = inner.query.bind(inner);
          const origRelease = inner.release.bind(inner);
          inner.query = ((sql: unknown, params?: unknown) => {
            if (failOrgHCompletionOnce && typeof sql === 'string' && sql.startsWith("UPDATE fl_runs SET run_id=$2,status=CASE WHEN status='pending'")) {
              failOrgHCompletionOnce = false;
              return Promise.reject(new Error('simulated completion persistence failure'));
            }
            return (origQuery as (a: unknown, b?: unknown) => unknown)(sql, params);
          }) as typeof inner.query;
          inner.release = ((err?: Error | boolean) => {
            inner.query = origQuery as typeof inner.query;
            inner.release = origRelease as typeof inner.release;
            return origRelease(err);
          }) as typeof inner.release;
          return inner;
        },
      } as unknown as Pool;
      const appH = createApp({
        pool: orgHPool,
        authResolver: createStaticTokenAuthResolver({
          adminH: { orgId: orgH, actorId: 'heidi', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
        }),
        ingressResolver: slug => slug === orgH ? { orgId: orgH, webhookSecret } : null,
        internalAuthSecret: internalSecret,
        nowSec: () => orgHClock,
        workflowStarter: {
          async startWorkflow(req) {
            if (orgHMode === 'reset') throw new TypeError('fetch failed');
            return { workflowId: req.workflowId, runId: `temporal-h-${orgHClock}`, alreadyExists: false };
          },
        },
      });
      const packH = buildFlowsConfigEnvelope({ flows: [connFlow] });
      const planH = await (await appH.request('/v1/config/plan', { method: 'POST', headers: auth('adminH'), body: JSON.stringify({ config: packH }) })).json() as { before_revision: string; plan_hash: string };
      assert.equal((await appH.request('/v1/config/apply', { method: 'POST', headers: auth('adminH'), body: JSON.stringify({ config: packH, dry_run: false, expected_revision: planH.before_revision, plan_hash: planH.plan_hash }) })).status, 200);
      assert.equal((await appH.request('/v1/quotas', { method: 'PUT', headers: auth('adminH'), body: JSON.stringify({ max_runs_per_day: 10, max_concurrent_runs: 1 }) })).status, 200);

      // 1) Initial delivery fails ambiguously at t=fixedNow
      const evtH1 = JSON.stringify({ event_id: 'evt_confirmed_conc_01', event_name: 'order_created', properties: { total: 100 } });
      assert.equal((await appH.request(`/v1/ingress/connections/${orgH}`, {
        method: 'POST',
        headers: { 'x-archway-signature': signWebhookBody(evtH1, webhookSecret, orgHClock) },
        body: evtH1,
      })).status, 503);
      // 2) At t+350s, Event 2 triggers real reaper (evtH1 -> timed_out) and finishes cleanly (dayRuns=2/10, active=0)
      orgHClock = fixedNow + 350;
      orgHMode = 'ok';
      const evtH2 = JSON.stringify({ event_id: 'evt_confirmed_conc_02', event_name: 'order_created', properties: { total: 200 } });
      assert.equal((await appH.request(`/v1/ingress/connections/${orgH}`, {
        method: 'POST',
        headers: { 'x-archway-signature': signWebhookBody(evtH2, webhookSecret, orgHClock) },
        body: evtH2,
      })).status, 202);
      const runH2 = await admin.query<{ id: string }>("SELECT id FROM fl_runs WHERE org_id=$1 AND trigger_event_id='evt_confirmed_conc_02'", [orgH]);
      const finishH2Path = `/internal/runs/${runH2.rows[0]!.id}/steps`;
      const finishH2Body = JSON.stringify({ org_id: orgH, run_id: runH2.rows[0]!.id, node_id: 'done', status: 'succeeded', run_status: 'succeeded' });
      assert.equal((await appH.request(finishH2Path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-archway-org-id': orgH, 'x-archway-internal-signature': signInternalRequest('POST', finishH2Path, finishH2Body, internalSecret, orgHClock) }, body: finishH2Body })).status, 200);
      // 3) Reclaim aged 350s timed_out evtH1: Temporal start SUCCEEDS, completion DB update FAILS -> fallback records running/confirmed_started_unrecorded
      failOrgHCompletionOnce = true;
      assert.equal((await appH.request(`/v1/ingress/connections/${orgH}`, {
        method: 'POST',
        headers: { 'x-archway-signature': signWebhookBody(evtH1, webhookSecret, orgHClock) },
        body: evtH1,
      })).status, 503);
      // 4) At t+351s with available daily quota (2/10), Event 3 MUST be blocked by max_concurrent_runs (evtH1 NOT reaped!)
      orgHClock = fixedNow + 351;
      const evtH3 = JSON.stringify({ event_id: 'evt_confirmed_conc_03', event_name: 'order_created', properties: { total: 300 } });
      const evtH3Blocked = await appH.request(`/v1/ingress/connections/${orgH}`, {
        method: 'POST',
        headers: { 'x-archway-signature': signWebhookBody(evtH3, webhookSecret, orgHClock) },
        body: evtH3,
      });
      assert.equal(evtH3Blocked.status, 429);
      assert.equal((await evtH3Blocked.json() as { metric: string }).metric, 'max_concurrent_runs');
      // 5) Worker callback restores evtH1 to waiting with real temporal_run_id -> active_runs stays 1 (NEVER 2!)
      const runH1 = await admin.query<{ id: string }>("SELECT id FROM fl_runs WHERE org_id=$1 AND trigger_event_id='evt_confirmed_conc_01'", [orgH]);
      const stepH1Path = `/internal/runs/${runH1.rows[0]!.id}/steps`;
      const waitH1Body = JSON.stringify({ org_id: orgH, run_id: runH1.rows[0]!.id, temporal_run_id: `temporal-h-${fixedNow + 350}`, node_id: 'wait_1', status: 'waiting', run_status: 'waiting' });
      assert.equal((await appH.request(stepH1Path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-archway-org-id': orgH, 'x-archway-internal-signature': signInternalRequest('POST', stepH1Path, waitH1Body, internalSecret, orgHClock) }, body: waitH1Body })).status, 200);
      const usageHWaiting = await (await appH.request('/v1/usage?days=7', { headers: auth('adminH') })).json() as { active_runs: number; day: { runs_started: number } };
      assert.equal(usageHWaiting.active_runs, 1);
      assert.equal(usageHWaiting.day.runs_started, 2);
      const rowH1Waiting = await admin.query<{ status: string; run_id: string; error_summary: string | null }>("SELECT status,run_id,error_summary FROM fl_runs WHERE id=$1", [runH1.rows[0]!.id]);
      assert.equal(rowH1Waiting.rows[0]?.status, 'waiting');
      assert.equal(rowH1Waiting.rows[0]?.run_id, `temporal-h-${fixedNow + 350}`);
      assert.equal(rowH1Waiting.rows[0]?.error_summary, null);
      // 6) Complete evtH1 -> concurrency opens -> evtH3 now succeeds (202)!
      const doneH1Body = JSON.stringify({ org_id: orgH, run_id: runH1.rows[0]!.id, node_id: 'done', status: 'succeeded', run_status: 'succeeded' });
      assert.equal((await appH.request(stepH1Path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-archway-org-id': orgH, 'x-archway-internal-signature': signInternalRequest('POST', stepH1Path, doneH1Body, internalSecret, orgHClock) }, body: doneH1Body })).status, 200);
      assert.equal((await appH.request(`/v1/ingress/connections/${orgH}`, {
        method: 'POST',
        headers: { 'x-archway-signature': signWebhookBody(evtH3, webhookSecret, orgHClock) },
        body: evtH3,
      })).status, 202);

      // Sustained DB outage / stale unmarked pending run (>300s):
      // Reaper MUST NOT refund daily/monthly quota (H3 fail-closed), so day cap=1 still returns 429,
      // while concurrency cap=1 with day cap=2 reaps stale pending -> timed_out and lets a new run start!
      const orgD = `p4d_${suffix}`;
      const appD = createApp({
        pool,
        authResolver: createStaticTokenAuthResolver({
          adminD: { orgId: orgD, actorId: 'dave', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
        }),
        ingressResolver: () => null,
        webhookSecretResolver: ref => ref === 'env:p4-wh' ? webhookSecret : null,
        internalAuthSecret: internalSecret,
        nowSec: () => nowClock,
        workflowStarter: {
          async startWorkflow(req) { return { workflowId: req.workflowId, runId: 'run-d-ok' }; },
        },
      });
      const packD = buildFlowsConfigEnvelope({ flows: [hookFlow] });
      const planD = await (await appD.request('/v1/config/plan', { method: 'POST', headers: auth('adminD'), body: JSON.stringify({ config: packD }) })).json() as { before_revision: string; plan_hash: string };
      assert.equal((await appD.request('/v1/config/apply', { method: 'POST', headers: auth('adminD'), body: JSON.stringify({ config: packD, dry_run: false, expected_revision: planD.before_revision, plan_hash: planD.plan_hash }) })).status, 200);
      assert.equal((await appD.request('/v1/quotas', { method: 'PUT', headers: auth('adminD'), body: JSON.stringify({ max_runs_per_day: 1, max_concurrent_runs: 1 }) })).status, 200);
      const mintD = await (await appD.request(`/v1/flows/${hookFlow.slug}/webhook-token`, { method: 'POST', headers: auth('adminD'), body: JSON.stringify({ webhook_secret_ref: 'env:p4-wh' }) })).json() as { token: string };
      // Seed an unmarked pending row 400s in the past (e.g. sustained DB outage after start) + 1 consumed daily meter
      const flowDRow = await admin.query<{ id: string; active_version_id: string }>('SELECT id,active_version_id FROM fl_flows WHERE org_id=$1 AND slug=$2', [orgD, hookFlow.slug]);
      await admin.query(
        "INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,started_at) VALUES ($1,$2,$3,$4,$5,$6,'pending',to_timestamp($7::double precision - 400))",
        [`stale_${suffix}`, orgD, flowDRow.rows[0]!.id, flowDRow.rows[0]!.active_version_id, `${orgD}:stale`, 'pending:stale', nowClock],
      );
      const dayKey = new Date(nowClock * 1000).toISOString().slice(0, 10);
      const monthKey = dayKey.slice(0, 7);
      await admin.query("INSERT INTO fl_usage_meters (org_id,period_kind,period_key,runs_started,steps_recorded) VALUES ($1,'day',$2,1,0),($1,'month',$3,1,0)", [orgD, dayKey, monthKey]);
      const rawBlockedD = JSON.stringify({ seq: 98 });
      // With max_runs_per_day=1, unmarked stale pending row is NOT refunded -> 429!
      assert.equal((await appD.request(`/v1/ingress/webhooks/${mintD.token}`, {
        method: 'POST',
        headers: { 'x-archway-signature': signWebhookBody(rawBlockedD, webhookSecret, nowClock) },
        body: rawBlockedD,
      })).status, 429);
      // Raise daily cap to 2 while keeping max_concurrent_runs=1: reaper releases concurrency (timed_out) WITHOUT refunding daily meter!
      assert.equal((await appD.request('/v1/quotas', { method: 'PUT', headers: auth('adminD'), body: JSON.stringify({ max_runs_per_day: 2, max_concurrent_runs: 1 }) })).status, 200);
      const rawFreshD = JSON.stringify({ seq: 99 });
      const freshDRes = await appD.request(`/v1/ingress/webhooks/${mintD.token}`, {
        method: 'POST',
        headers: { 'x-archway-signature': signWebhookBody(rawFreshD, webhookSecret, nowClock) },
        body: rawFreshD,
      });
      assert.equal(freshDRes.status, 202);
      const usageD = await (await appD.request('/v1/usage?days=7', { headers: auth('adminD') })).json() as { day: { runs_started: number } };
      assert.equal(usageD.day.runs_started, 2);
      const staleRowD = await admin.query<{ status: string }>('SELECT status FROM fl_runs WHERE id=$1', [`stale_${suffix}`]);
      assert.equal(staleRowD.rows[0]?.status, 'timed_out');

      // Simultaneous requests under max_concurrent_runs=1: exactly 1 succeeds (202), 1 gets 429 with redacted body
      const [conc1, conc2] = await Promise.all([
        postSigned(mintA.token, { seq: 1 }),
        postSigned(mintA.token, { seq: 2 }),
      ]);
      const statuses = [conc1.status, conc2.status].sort();
      assert.deepEqual(statuses, [202, 429]);
      const rejectedRes = conc1.status === 429 ? conc1 : conc2;
      assert.equal(rejectedRes.headers.get('retry-after'), '60');
      const rejectedBody = await rejectedRes.json() as Record<string, unknown>;
      assert.deepEqual(rejectedBody, { ok: false, error: 'quota_exceeded' });
      const run1RecordId = starts.at(-1)!.runRecordId!;

      // Org B is completely unaffected by Org A quota
      assert.equal((await postSigned(mintB.token, { seq: 1 })).status, 202);

      // Step deduplication: waiting -> waiting -> succeeded -> repeated succeeded charges exactly 1 step!
      const stepSinglePath = `/internal/runs/${run1RecordId}/steps`;
      for (const payload of [
        { org_id: orgA, run_id: run1RecordId, node_id: 'wait_node', attempt: 1, status: 'waiting' },
        { org_id: orgA, run_id: run1RecordId, node_id: 'wait_node', attempt: 1, status: 'waiting' },
        { org_id: orgA, run_id: run1RecordId, node_id: 'wait_node', attempt: 1, status: 'succeeded' },
      ]) {
        const raw = JSON.stringify(payload);
        assert.equal((await app.request(stepSinglePath, { method: 'POST', headers: signInt('POST', stepSinglePath, raw, orgA), body: raw })).status, 200);
      }
      const dupTerminalRaw = JSON.stringify({ org_id: orgA, run_id: run1RecordId, node_id: 'wait_node', attempt: 1, status: 'succeeded' });
      assert.equal((await app.request(stepSinglePath, { method: 'POST', headers: signInt('POST', stepSinglePath, dupTerminalRaw, orgA), body: dupTerminalRaw })).status, 409);

      const batchPath = `/internal/runs/${run1RecordId}/steps/batch`;
      const batchRaw = JSON.stringify({
        org_id: orgA,
        run_id: run1RecordId,
        steps: [
          { node_id: 'step_b', status: 'succeeded' },
          { node_id: 'done', status: 'succeeded', run_status: 'succeeded' },
        ],
      });
      assert.equal((await app.request(batchPath, { method: 'POST', headers: signInt('POST', batchPath, batchRaw, orgA), body: batchRaw })).status, 200);

      // Schedule-triggered /internal/runs/register consumes run quota and enforces limits
      const regPath = '/internal/runs/register';
      const sched1 = JSON.stringify({
        org_id: orgA,
        flow_slug: hookFlow.slug,
        flow_version_id: versionBody.id,
        workflow_id: `${orgA}:sched:1`,
        run_id: 'temporal-sched-1',
        trigger_event_id: 'sched-1',
      });
      const sched1Res = await app.request(regPath, { method: 'POST', headers: signInt('POST', regPath, sched1, orgA), body: sched1 });
      assert.equal(sched1Res.status, 200);
      const sched1Body = await sched1Res.json() as { id: string };

      // Finish sched1 so concurrency opens, then sched2 hits max_runs_per_day=2
      const finishSched1Path = `/internal/runs/${sched1Body.id}/steps`;
      const finishSched1Raw = JSON.stringify({ org_id: orgA, run_id: sched1Body.id, node_id: 'done', status: 'succeeded', run_status: 'succeeded' });
      assert.equal((await app.request(finishSched1Path, { method: 'POST', headers: signInt('POST', finishSched1Path, finishSched1Raw, orgA), body: finishSched1Raw })).status, 200);

      const sched2 = JSON.stringify({
        org_id: orgA,
        flow_slug: hookFlow.slug,
        flow_version_id: versionBody.id,
        workflow_id: `${orgA}:sched:2`,
        run_id: 'temporal-sched-2',
        trigger_event_id: 'sched-2',
      });
      const sched2Res = await app.request(regPath, { method: 'POST', headers: signInt('POST', regPath, sched2, orgA), body: sched2 });
      assert.equal(sched2Res.status, 429);
      assert.equal((await sched2Res.json() as { metric: string }).metric, 'max_runs_per_day');

      // Usage reflects exact deduplicated counts: 2 runs started, 4 unique step attempts (wait_node + step_b + done + sched1 done)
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

      // Keyset cursor pagination across audit log with microsecond precision
      const page1Res = await app.request('/v1/audit/export?format=json&limit=2', { headers: auth('adminA') });
      assert.equal(page1Res.status, 200);
      const page1 = await page1Res.json() as { has_more: boolean; next_cursor: string | null; entries: Array<{ id: string; org_id: string; action: string; created_at: string }> };
      assert.equal(page1.entries.length, 2);
      assert.equal(page1.has_more, true);
      assert.ok(page1.next_cursor);
      assert.match(page1.entries[0]!.created_at, /\.\d{6}Z$/);

      const seenIds = new Set(page1.entries.map(e => e.id));
      let cursor: string | null = page1.next_cursor;
      const allActions = new Set(page1.entries.map(e => e.action));
      while (cursor) {
        const nextRes = await app.request(`/v1/audit/export?format=json&limit=2&cursor=${encodeURIComponent(cursor)}`, { headers: auth('adminA') });
        assert.equal(nextRes.status, 200);
        const nextPage = await nextRes.json() as { has_more: boolean; next_cursor: string | null; entries: Array<{ id: string; org_id: string; action: string }> };
        for (const entry of nextPage.entries) {
          assert.equal(entry.org_id, orgA);
          assert.equal(seenIds.has(entry.id), false, 'duplicate audit row across cursor pages');
          seenIds.add(entry.id);
          allActions.add(entry.action);
        }
        cursor = nextPage.has_more ? nextPage.next_cursor : null;
      }
      for (const expected of ['flow.created', 'flow.version_created', 'flow.published', 'webhook.token_minted', 'quota.operator_updated', 'quota.updated']) {
        assert.ok(allActions.has(expected), `missing audit action ${expected}`);
      }

      const ndjsonRes = await app.request('/v1/audit/export?format=ndjson&limit=2', { headers: auth('adminA') });
      assert.equal(ndjsonRes.status, 200);
      assert.equal(ndjsonRes.headers.get('x-has-more'), 'true');
      assert.ok(ndjsonRes.headers.get('x-next-cursor'));

      // Only provision a disposable test backup role on explicitly isolated bootstrap clusters
      if (process.env.FLOWS_TEST_BOOTSTRAP === '1') {
        const testBackupRole = `flows_backup_t_${suffix}`;
        const backupSql = await readFile(new URL('../../../sql/setup-backup-role.sql', import.meta.url), 'utf8');
        const setupClient = await admin.connect();
        try {
          await setupClient.query('BEGIN');
          await setupClient.query("SELECT set_config('flows.backup_role',$1,true), set_config('flows.backup_password',$2,true)", [testBackupRole, backupPassword]);
          await setupClient.query(backupSql);
          await setupClient.query('COMMIT');
        } finally {
          setupClient.release();
        }
        const backupUrl = new URL(url);
        backupUrl.username = testBackupRole;
        backupUrl.password = backupPassword;
        const backupPool = createPool(backupUrl.toString(), { connectionTimeoutMillis: 2000 });
        try {
          const orgCounts = await backupPool.query<{ cnt: string }>('SELECT COUNT(DISTINCT org_id)::text AS cnt FROM fl_flows WHERE org_id = ANY($1::text[])', [[orgA, orgB]]);
          assert.equal(Number(orgCounts.rows[0]?.cnt), 2);
          await assert.rejects(
            backupPool.query("INSERT INTO fl_flows (id,org_id,slug,title) VALUES ('ro_fail',$1,'ro-fail','ReadOnly')", [orgA]),
            /read-only transaction|permission denied/,
          );
          await assert.rejects(
            backupPool.query('SELECT * FROM public.fl_consume_run_quota($1,1797768000,300,NULL,true,10,100,1000,5)', [orgA]),
            /permission denied/,
          );
          await assert.rejects(
            backupPool.query('SELECT public.fl_record_step_usage($1,1797768000,1)', [orgA]),
            /permission denied/,
          );
        } finally {
          await backupPool.end();
          await admin.query(`REVOKE pg_read_all_data FROM "${testBackupRole}"`).catch(() => {});
          await admin.query(`REVOKE ALL ON DATABASE "${backupUrl.pathname.slice(1)}" FROM "${testBackupRole}"`).catch(() => {});
          await admin.query(`DROP ROLE IF EXISTS "${testBackupRole}"`).catch(() => {});
        }
      }

      // Two-connection concurrency regression tests:
      // 1) Failed-step error-handler admission overlapping with unrelated admission must never deadlock (40P01)
      // 2) Uncommitted step hitting max_steps_per_month must serialize and block concurrent admission
      const orgConc = `p4k_${suffix}`;
      const errTargetFlow = {
        schema: 'archway.flows.definition.v1',
        slug: 'err-handler',
        title: 'Error Handler',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: { id: 'start', type: 'manual' },
        nodes: [{ id: 'done', type: 'noop' }],
        edges: [{ from: 'start', port: 'out', to: 'done' }],
      };
      const primaryWithErr = {
        schema: 'archway.flows.definition.v1',
        slug: 'primary-with-err',
        title: 'Primary With Err',
        errorFlowSlug: 'err-handler',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: { id: 'start', type: 'webhook' },
        nodes: [{ id: 'done', type: 'noop' }],
        edges: [{ from: 'start', port: 'out', to: 'done' }],
      };
      const concRunRecords: string[] = [];
      const appConc = createApp({
        pool,
        authResolver: createStaticTokenAuthResolver({
          adminConc: { orgId: orgConc, actorId: 'kate', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
        }),
        ingressResolver: () => null,
        webhookSecretResolver: ref => ref === 'env:p4-wh' ? webhookSecret : null,
        internalAuthSecret: internalSecret,
        nowSec: () => fixedNow,
        workflowStarter: {
          async startWorkflow(req) {
            if (req.flowSlug === primaryWithErr.slug && req.runRecordId) {
              concRunRecords.push(req.runRecordId);
            }
            return { workflowId: req.workflowId, runId: `conc-${randomUUID().slice(0, 8)}` };
          },
        },
      });
      const packConc = buildFlowsConfigEnvelope({ flows: [errTargetFlow, primaryWithErr] });
      const planConc = await (await appConc.request('/v1/config/plan', { method: 'POST', headers: auth('adminConc'), body: JSON.stringify({ config: packConc }) })).json() as { before_revision: string; plan_hash: string };
      assert.equal((await appConc.request('/v1/config/apply', { method: 'POST', headers: auth('adminConc'), body: JSON.stringify({ config: packConc, dry_run: false, expected_revision: planConc.before_revision, plan_hash: planConc.plan_hash }) })).status, 200);
      const mintConc = await (await appConc.request(`/v1/flows/${primaryWithErr.slug}/webhook-token`, { method: 'POST', headers: auth('adminConc'), body: JSON.stringify({ webhook_secret_ref: 'env:p4-wh' }) })).json() as { token: string };

      for (let i = 0; i < 8; i++) {
        const raw = JSON.stringify({ seed: i });
        const r = await appConc.request(`/v1/ingress/webhooks/${mintConc.token}`, {
          method: 'POST',
          headers: { 'x-archway-signature': signWebhookBody(raw, webhookSecret, fixedNow) },
          body: raw,
        });
        assert.equal(r.status, 202);
      }
      const seedRuns = concRunRecords.slice(0, 8);
      assert.equal(seedRuns.length, 8);
      // Overlap failed-step (which records steps AND launches error_flow via consumeQuota) with concurrent run admissions
      const overlapResults = await Promise.all(seedRuns.flatMap((runId, i) => {
        const stepPath = `/internal/runs/${runId}/steps`;
        const stepBody = JSON.stringify({ org_id: orgConc, run_id: runId, node_id: 'done', status: 'failed', run_status: 'failed', error_summary: `boom-${i}` });
        const admitRaw = JSON.stringify({ concurrent: i });
        return [
          appConc.request(stepPath, { method: 'POST', headers: signInt('POST', stepPath, stepBody, orgConc), body: stepBody }),
          appConc.request(`/v1/ingress/webhooks/${mintConc.token}`, { method: 'POST', headers: { 'x-archway-signature': signWebhookBody(admitRaw, webhookSecret, fixedNow) }, body: admitRaw }),
        ];
      }));
      for (const res of overlapResults) {
        assert.ok(res.status === 200 || res.status === 202, `expected 200/202 with 0 deadlocks, got ${res.status}`);
      }
      // 8 initial runs + 8 error-handler launches + 8 concurrent runs = 24 runs, 8 failed steps recorded
      const usageConc = await (await appConc.request('/v1/usage?days=7', { headers: auth('adminConc') })).json() as {
        day: { runs_started: number; steps_recorded: number };
      };
      assert.equal(usageConc.day.runs_started, 24);
      assert.equal(usageConc.day.steps_recorded, 8);

      // Monthly step limit linearizability under Read Committed
      const orgStepCap = `p4s_${suffix}`;
      await withOrgTx(pool, orgStepCap, async (c) => {
        await c.query("INSERT INTO fl_org_quotas (org_id,max_runs_per_day,max_runs_per_month,max_steps_per_month,max_concurrent_runs,updated_by) VALUES ($1,100,100,100,10,'test')", [orgStepCap]);
        await recordStepUsage(c, orgStepCap, 99, fixedNow);
      });
      const stepClient = await pool.connect();
      let stepCommitted = false;
      try {
        const pidRes = await stepClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        const stepPid = pidRes.rows[0]!.pid;
        await stepClient.query('BEGIN');
        await stepClient.query("SELECT set_config('app.org_id', $1, true)", [orgStepCap]);
        await recordStepUsage(stepClient, orgStepCap, 1, fixedNow);
        const admitPromise = withOrgTx(pool, orgStepCap, (c) => consumeRunQuota(c, orgStepCap, fixedNow));
        // Confirm admission is genuinely blocked on stepClient's advisory lock before committing
        let observedBlocked = false;
        for (let i = 0; i < 40; i++) {
          const waiting = await admin.query<{ blocked: boolean }>(
            'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid <> $1 AND $1 = ANY(pg_blocking_pids(pid))) AS blocked',
            [stepPid],
          );
          if (waiting.rows[0]?.blocked) {
            observedBlocked = true;
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert.equal(observedBlocked, true, 'expected concurrent admission to block on org advisory lock');
        await stepClient.query('COMMIT');
        stepCommitted = true;
        await assert.rejects(admitPromise, (err: unknown) => err instanceof QuotaExceededError && err.metric === 'max_steps_per_month' && err.current === 100);
      } finally {
        if (!stepCommitted) await stepClient.query('ROLLBACK').catch(() => {});
        stepClient.release();
      }
    } finally {
      await pool.end();
    }
  } finally {
    await admin.end();
  }
});
