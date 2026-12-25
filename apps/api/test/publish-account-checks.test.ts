import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { TenantRateLimiter, createApp, createStaticTokenAuthResolver } from '../dist/index.js';

const internalSecret = 'internal_test_secret_publish_account_check_1';

async function connectPool(t: TestContext): Promise<Pool | null> {
  const adminUrl = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!adminUrl) {
    t.skip('DATABASE_URL not configured');
    return null;
  }
  const appUrlRaw = process.env.FLOWS_APP_DATABASE_URL;
  const parsedAppUrl = appUrlRaw ? new URL(appUrlRaw) : new URL(adminUrl);
  const appPassword = appUrlRaw ? decodeURIComponent(parsedAppUrl.password) : (process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026');
  if (!appUrlRaw) {
    parsedAppUrl.username = 'flows_app';
    parsedAppUrl.password = appPassword;
  }
  const adminPool = createPool(adminUrl, { connectionTimeoutMillis: 1000 });
  try {
    await adminPool.query('SELECT 1');
  } catch (error) {
    await adminPool.end();
    if (process.env.FLOWS_REQUIRE_PG === '1' || process.env.FLOWS_TEST_DATABASE_URL) throw error;
    t.skip('Postgres unavailable');
    return null;
  }
  try {
    const existingRole = await adminPool.query("SELECT 1 FROM pg_roles WHERE rolname='flows_app'");
    if (!existingRole.rows.length || process.env.FLOWS_TEST_BOOTSTRAP === '1') await applyControlPlaneSchema(adminPool, { appPassword });
  } finally {
    await adminPool.end();
  }
  const pool = createPool(parsedAppUrl.toString());
  t.after(async () => { await pool.end(); });
  return pool;
}

const makeHttpFlow = (slug: string, profileSlug: string, opts: { ui?: Record<string, unknown>; inLoop?: boolean } = {}) => {
  const httpNode = {
    id: 'send_http',
    title: 'Send order',
    type: 'http_request',
    method: 'GET',
    url: 'https://api.vendor.example/orders',
    headers: {
      Authorization: { $secretRef: `connect:${profileSlug}/api_key`, prefix: 'Bearer ' },
    },
    timeoutMs: 5000,
    maxResponseBytes: 65536,
  };
  const nodes = opts.inLoop
    ? [
        {
          id: 'loop_items',
          title: 'Loop items',
          type: 'for_each',
          items: { $expr: 'trigger.payload.items' },
          maxIterations: 10,
          body: {
            nodes: [httpNode],
            edges: [],
          },
        },
      ]
    : [httpNode];
  const edges = opts.inLoop
    ? [{ from: 'start', port: 'out', to: 'loop_items' }]
    : [{ from: 'start', port: 'out', to: 'send_http' }];
  return {
    schema: 'archway.flows.definition.v1',
    slug,
    title: slug,
    tenant: { connectProfileSlug: profileSlug },
    trigger: { id: 'start', type: 'manual' },
    nodes,
    edges,
    ...(opts.ui ? { ui: opts.ui } : {}),
  };
};

async function createAndPublish(app: ReturnType<typeof createApp>, headers: Record<string, string>, definition: Record<string, unknown>) {
  const slug = String(definition.slug);
  const created = await app.request('/v1/flows', {
    method: 'POST',
    headers,
    body: JSON.stringify({ slug, title: slug }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const ver = await app.request(`/v1/flows/${slug}/versions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(definition),
  });
  assert.equal(ver.status, 201, await ver.clone().text());
  return app.request(`/v1/flows/${slug}/publish`, { method: 'POST', headers, body: '{}' });
}

async function seedBinding(
  pool: Pool,
  orgId: string,
  profileSlug: string,
  binding: { displayName: string; enabled: boolean; lastStatus: string; credentialRef?: string },
) {
  await withOrgTx(pool, orgId, async client => {
    await client.query(
      `INSERT INTO fl_state_kv (org_id,namespace,key,value_json)
       VALUES ($1,'_connect_bindings',$2,$3::jsonb)
       ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,updated_at=now()`,
      [
        orgId,
        profileSlug,
        JSON.stringify({
          url: 'https://connect.vendor.example/mcp',
          authKind: 'header_ref',
          displayName: binding.displayName,
          enabled: binding.enabled,
          lastStatus: binding.lastStatus,
          ...(binding.credentialRef ? { credentialRef: binding.credentialRef } : {}),
        }),
      ],
    );
  });
}

test('Postgres 18 API: publish allows hand-built flows without saved bindings or with unknown/degraded status, and refuses import-open and disabled/unauthorized accounts with message and step', async t => {
  const pool = await connectPool(t);
  if (!pool) return;
  const orgId = `org_pubacct_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const headers = { authorization: 'Bearer admin', 'content-type': 'application/json' };
  const app = createApp({
    pool,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    controlPlaneRateLimiter: new TenantRateLimiter({ capacity: 100_000, refillPerSec: 10_000 }),
    ingressRateLimiter: new TenantRateLimiter({ capacity: 100_000, refillPerSec: 10_000 }),
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId, actorId: 'adm_pub', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    workflowStarter: {
      async startWorkflow(req) { return { workflowId: req.workflowId, runId: `run_${randomUUID()}`, alreadyExists: false }; },
    },
  });

  const handBuiltNoRow = await createAndPublish(app, headers, makeHttpFlow('hand-no-row', 'store-primary'));
  assert.equal(handBuiltNoRow.status, 200, await handBuiltNoRow.clone().text());

  await seedBinding(pool, orgId, 'acct-unknown', { displayName: 'Unknown', enabled: true, lastStatus: 'unknown', credentialRef: 'connect:acct-unknown/api_key' });
  const unknownRes = await createAndPublish(app, headers, makeHttpFlow('hand-unknown', 'acct-unknown'));
  assert.equal(unknownRes.status, 200, await unknownRes.clone().text());

  await seedBinding(pool, orgId, 'acct-degraded', { displayName: 'Degraded', enabled: true, lastStatus: 'degraded', credentialRef: 'connect:acct-degraded/api_key' });
  const degradedRes = await createAndPublish(app, headers, makeHttpFlow('hand-degraded', 'acct-degraded'));
  assert.equal(degradedRes.status, 200, await degradedRes.clone().text());

  await seedBinding(pool, orgId, 'default', { displayName: 'Default', enabled: true, lastStatus: 'connected', credentialRef: 'connect:default/other_key' });
  const importOpenRes = await createAndPublish(
    app,
    headers,
    makeHttpFlow('import-open-default', 'default', {
      ui: {
        credentialMappings: {
          'open:klaviyo': {
            nodeId: 'send_http',
            connectProfile: 'default',
            credentialRef: 'connect:default/http_bearer_klaviyo',
            open: true,
          },
        },
      },
    }),
  );
  assert.equal(importOpenRes.status, 422);
  const importOpenBody = (await importOpenRes.json()) as { ok: boolean; message?: string; steps?: string[]; findings?: Array<{ rule: string; stepId: string; message: string }> };
  assert.equal(importOpenBody.ok, false);
  assert.match(importOpenBody.message ?? '', /Send order/);
  assert.deepEqual(importOpenBody.steps, ['send_http']);
  assert.equal(importOpenBody.findings?.[0]?.rule, 'ACCOUNT_REQUIRED');

  const loopOpenRes = await createAndPublish(
    app,
    headers,
    makeHttpFlow('import-open-loop', 'default', {
      inLoop: true,
      ui: {
        credentialMappings: {
          'open:loop_http': {
            nodeId: 'send_http',
            connectProfile: 'default',
            credentialRef: 'connect:default/http_bearer_klaviyo',
            open: true,
          },
        },
      },
    }),
  );
  assert.equal(loopOpenRes.status, 422);
  const loopOpenBody = (await loopOpenRes.json()) as { ok: boolean; message?: string; steps?: string[] };
  assert.match(loopOpenBody.message ?? '', /Send order/);
  assert.deepEqual(loopOpenBody.steps, ['send_http']);

  await seedBinding(pool, orgId, 'acct-off', { displayName: 'Disabled', enabled: false, lastStatus: 'connected', credentialRef: 'connect:acct-off/api_key' });
  const disabledRes = await createAndPublish(app, headers, makeHttpFlow('hand-disabled', 'acct-off'));
  assert.equal(disabledRes.status, 422);
  const disabledBody = (await disabledRes.json()) as { ok: boolean; message?: string; steps?: string[] };
  assert.match(disabledBody.message ?? '', /Send order/);
  assert.deepEqual(disabledBody.steps, ['send_http']);

  await seedBinding(pool, orgId, 'acct-signed-out', { displayName: 'Signed out', enabled: true, lastStatus: 'unauthorized', credentialRef: 'connect:acct-signed-out/api_key' });
  const unauthRes = await createAndPublish(app, headers, makeHttpFlow('hand-unauth', 'acct-signed-out'));
  assert.equal(unauthRes.status, 422);
  const unauthBody = (await unauthRes.json()) as { ok: boolean; message?: string; steps?: string[] };
  assert.match(unauthBody.message ?? '', /Send order/);
  assert.deepEqual(unauthBody.steps, ['send_http']);
});
