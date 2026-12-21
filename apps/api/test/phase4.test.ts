import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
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
const backupPassword = 'flows_test_backup_password_2026';
const required = process.env.FLOWS_REQUIRE_PG === '1' || Boolean(process.env.FLOWS_TEST_DATABASE_URL);
const fixedNow = 1797724800;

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

  // Tenant admin cannot raise quota above operator ceiling
  const raiseBlocked = await app.request('/v1/quotas', {
    method: 'PUT',
    headers: auth('admin'),
    body: JSON.stringify({ max_runs_per_day: DEFAULT_ORG_QUOTA.max_runs_per_day + 1 }),
  });
  assert.equal(raiseBlocked.status, 403);
  assert.equal((await raiseBlocked.json() as { error: string }).error, 'quota_ceiling_exceeded');

  // Strict RFC 3339 validation on audit export rejects partial dates
  assert.equal((await app.request('/v1/audit/export?since=2026', { headers: auth('admin') })).status, 400);
  assert.equal((await app.request('/v1/audit/export?cursor=not-valid', { headers: auth('admin') })).status, 400);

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
      let failNextStart = false;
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
            if (failNextStart) {
              failNextStart = false;
              throw new Error('temporal unavailable');
            }
            starts.push({ orgId: req.orgId, workflowId: req.workflowId, runRecordId: req.runRecordId });
            return { workflowId: req.workflowId, runId: `temporal-${starts.length}` };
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
      failNextStart = true;
      const failedStart = await postSigned(mintA.token, { seq: 0 });
      assert.equal(failedStart.status, 503);
      const usageAfterFail = await (await app.request('/v1/usage?days=7', { headers: auth('adminA') })).json() as {
        active_runs: number;
        day: { runs_started: number };
      };
      assert.equal(usageAfterFail.active_runs, 0);
      assert.equal(usageAfterFail.day.runs_started, 0);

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

      // Verify dedicated read-only flows_backup role (sql/setup-backup-role.sql) reads both orgs across FORCE RLS and rejects writes
      const backupSql = await readFile(new URL('../../../sql/setup-backup-role.sql', import.meta.url), 'utf8');
      const setupClient = await admin.connect();
      try {
        await setupClient.query('BEGIN');
        await setupClient.query("SELECT set_config('flows.backup_role','flows_backup',true), set_config('flows.backup_password',$1,true)", [backupPassword]);
        await setupClient.query(backupSql);
        await setupClient.query('COMMIT');
      } finally {
        setupClient.release();
      }
      const backupUrl = new URL(url);
      backupUrl.username = 'flows_backup';
      backupUrl.password = backupPassword;
      const backupPool = createPool(backupUrl.toString(), { connectionTimeoutMillis: 2000 });
      try {
        const orgCounts = await backupPool.query<{ cnt: string }>('SELECT COUNT(DISTINCT org_id)::text AS cnt FROM fl_flows WHERE org_id = ANY($1::text[])', [[orgA, orgB]]);
        assert.equal(Number(orgCounts.rows[0]?.cnt), 2);
        await assert.rejects(
          backupPool.query("INSERT INTO fl_flows (id,org_id,slug,title) VALUES ('ro_fail',$1,'ro-fail','ReadOnly')", [orgA]),
          /read-only transaction|permission denied/,
        );
      } finally {
        await backupPool.end();
      }
    } finally {
      await pool.end();
    }
  } finally {
    await admin.end();
  }
});
