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
            credentialRef: 'connect:default/api_key',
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
            credentialRef: 'connect:default/api_key',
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

test('Postgres 18 API: app steps and subflows block before tool lookup, unknown import publishes, auth None and stripped webhook publish', async t => {
  const pool = await connectPool(t);
  if (!pool) return;
  const orgId = `org_app_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const headers = { authorization: 'Bearer admin', 'content-type': 'application/json' };
  let discoveryCalls = 0;
  const { exportTop25ConnectTools } = await import('@archwayai/flows-extensions');
  const topTools = exportTop25ConnectTools();
  const getOrderTool = topTools.find(tool => tool.name === 'shopify_get_order')!;
  const addTagTool = topTools.find(tool => tool.name === 'shopify_add_order_tag')!;
  assert.ok(getOrderTool && addTagTool);
  const app = createApp({
    pool,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    controlPlaneRateLimiter: new TenantRateLimiter({ capacity: 100_000, refillPerSec: 10_000 }),
    ingressRateLimiter: new TenantRateLimiter({ capacity: 100_000, refillPerSec: 10_000 }),
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId, actorId: 'adm_app', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    workflowStarter: {
      async startWorkflow(req) { return { workflowId: req.workflowId, runId: `run_${randomUUID()}`, alreadyExists: false }; },
      async listConnectTools(req) {
        discoveryCalls += 1;
        if (req.connectProfileSlug === 'hubspot-off' || req.connectProfileSlug === 'hubspot-unauth') {
          return { liveAvailable: false, tools: [], skippedCount: 0, truncated: false, reason: 'connect_discovery_unavailable' };
        }
        return {
          liveAvailable: true,
          tools: [
            { name: getOrderTool.name, schemaHash: getOrderTool.schemaHash, sideEffects: getOrderTool.sideEffects, inputSchema: {} },
            { name: addTagTool.name, schemaHash: addTagTool.schemaHash, sideEffects: addTagTool.sideEffects, inputSchema: {} },
          ],
          skippedCount: 0,
          truncated: false,
        };
      },
    },
  });

  await seedBinding(pool, orgId, 'hubspot-off', { displayName: 'HubSpot', enabled: false, lastStatus: 'connected', credentialRef: 'connect:hubspot-off/api_key' });
  const queryOff = {
    schema: 'archway.flows.definition.v1',
    slug: 'app-disabled',
    title: 'app-disabled',
    tenant: { connectProfileSlug: 'hubspot-off' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'app_step', title: 'Fetch order', type: 'query', tool: getOrderTool.name, schemaHash: getOrderTool.schemaHash, args: { order_id: { $expr: 'trigger.order_id' } } }],
    edges: [{ from: 'start', port: 'out', to: 'app_step' }],
  };
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers, body: JSON.stringify({ slug: queryOff.slug, title: queryOff.title }) })).status, 201);
  assert.equal((await app.request(`/v1/flows/${queryOff.slug}/versions`, { method: 'POST', headers, body: JSON.stringify(queryOff) })).status, 201);
  discoveryCalls = 0;
  const disabledApp = await app.request(`/v1/flows/${queryOff.slug}/publish`, { method: 'POST', headers, body: '{}' });
  assert.equal(disabledApp.status, 422, await disabledApp.clone().text());
  const disabledAppBody = (await disabledApp.json()) as { ok: boolean; message?: string; steps?: string[] };
  assert.match(disabledAppBody.message ?? '', /Fetch order/);
  assert.deepEqual(disabledAppBody.steps, ['app_step']);
  assert.equal(discoveryCalls, 0);

  await seedBinding(pool, orgId, 'hubspot-unauth', { displayName: 'HubSpot', enabled: true, lastStatus: 'unauthorized', credentialRef: 'connect:hubspot-unauth/api_key' });
  const connectOff = {
    schema: 'archway.flows.definition.v1',
    slug: 'app-unauth',
    title: 'app-unauth',
    tenant: { connectProfileSlug: 'hubspot-unauth' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'tag_step', title: 'Tag order', type: 'connect_tool', tool: addTagTool.name, schemaHash: addTagTool.schemaHash, sideEffects: 'idempotent', args: { order_id: { $expr: 'trigger.order_id' }, tag: 'vip' } }],
    edges: [{ from: 'start', port: 'out', to: 'tag_step' }],
  };
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers, body: JSON.stringify({ slug: connectOff.slug, title: connectOff.title }) })).status, 201);
  assert.equal((await app.request(`/v1/flows/${connectOff.slug}/versions`, { method: 'POST', headers, body: JSON.stringify(connectOff) })).status, 201);
  discoveryCalls = 0;
  const unauthApp = await app.request(`/v1/flows/${connectOff.slug}/publish`, { method: 'POST', headers, body: '{}' });
  assert.equal(unauthApp.status, 422, await unauthApp.clone().text());
  const unauthAppBody = (await unauthApp.json()) as { ok: boolean; message?: string; steps?: string[] };
  assert.match(unauthAppBody.message ?? '', /Tag order/);
  assert.deepEqual(unauthAppBody.steps, ['tag_step']);
  assert.equal(discoveryCalls, 0);

  await seedBinding(pool, orgId, 'sub-acct', { displayName: 'Sub Account', enabled: true, lastStatus: 'connected', credentialRef: 'connect:sub-acct/api_key' });
  const childPublished = await createAndPublish(app, headers, makeHttpFlow('child-sub', 'sub-acct'));
  assert.equal(childPublished.status, 200, await childPublished.clone().text());
  const childBody = (await childPublished.json()) as { flow_version_id: string };
  await seedBinding(pool, orgId, 'sub-acct', { displayName: 'Sub Account', enabled: false, lastStatus: 'connected', credentialRef: 'connect:sub-acct/api_key' });
  const parentCallingOffSub = {
    schema: 'archway.flows.definition.v1',
    slug: 'parent-sub',
    title: 'Parent Sub',
    tenant: { connectProfileSlug: 'sub-acct' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'call_child', title: 'Call child', type: 'subflow', flowSlug: 'child-sub', flowVersionId: childBody.flow_version_id }],
    edges: [{ from: 'start', port: 'out', to: 'call_child' }],
  };
  const parentRes = await createAndPublish(app, headers, parentCallingOffSub);
  assert.equal(parentRes.status, 422, await parentRes.clone().text());
  const parentBody = (await parentRes.json()) as { ok: boolean; message?: string; steps?: string[] };
  assert.match(parentBody.message ?? '', /child-sub/);

  await seedBinding(pool, orgId, 'newly-saved', { displayName: 'Klaviyo', enabled: true, lastStatus: 'unknown', credentialRef: 'connect:newly-saved/api_key' });
  const chosenUnknown = await createAndPublish(app, headers, makeHttpFlow('import-chosen-unknown', 'newly-saved'));
  assert.equal(chosenUnknown.status, 200, await chosenUnknown.clone().text());

  const authNoneAfterImport = {
    schema: 'archway.flows.definition.v1',
    slug: 'auth-none-after-import',
    title: 'Auth None',
    tenant: { connectProfileSlug: 'no-row-profile' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'plain', title: 'Plain', type: 'http_request', method: 'GET', url: 'https://api.example.com/data' }],
    edges: [{ from: 'start', port: 'out', to: 'plain' }],
    ui: {
      credentialMappings: {
        'open:klaviyo': {
          nodeId: 'plain',
          connectProfile: 'no-row-profile',
          credentialRef: 'connect:no-row-profile/http_bearer_klaviyo',
          open: true,
        },
      },
    },
  };
  const authNoneRes = await createAndPublish(app, headers, authNoneAfterImport);
  assert.equal(authNoneRes.status, 200, await authNoneRes.clone().text());

  const webhookStripped = {
    schema: 'archway.flows.definition.v1',
    slug: 'wh-stripped',
    title: 'Webhook stripped',
    tenant: { connectProfileSlug: 'no-row-profile' },
    trigger: { id: 'start', type: 'webhook' },
    nodes: [{ id: 'plain2', title: 'Plain', type: 'http_request', method: 'GET', url: 'https://api.example.com/data' }],
    edges: [{ from: 'start', port: 'out', to: 'plain2' }],
  };
  const whRes = await createAndPublish(app, headers, webhookStripped);
  assert.equal(whRes.status, 200, await whRes.clone().text());

  const oldUnresolvedAuthNone = {
    schema: 'archway.flows.definition.v1',
    slug: 'auth-none-old-unresolved',
    title: 'Auth None Old Unresolved',
    tenant: { connectProfileSlug: 'no-row-profile' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'plain3', title: 'Plain', type: 'http_request', method: 'GET', url: 'https://api.example.com/data' }],
    edges: [{ from: 'start', port: 'out', to: 'plain3' }],
    ui: {
      credentialMappings: {
        'open:old': {
          nodeId: 'plain3',
          nodeType: 'http_request',
          connectProfile: 'no-row-profile',
          credentialRef: 'connect:no-row-profile/old_key',
          open: true,
          resolved: false,
        },
        'unbrought:query': {
          nodeId: 'plain3',
          nodeType: 'http_request',
          inlineUnbrought: true,
        },
      },
    },
  };
  const oldUnresolvedRes = await createAndPublish(app, headers, oldUnresolvedAuthNone);
  assert.equal(oldUnresolvedRes.status, 200, await oldUnresolvedRes.clone().text());

  const reusedCodeId = {
    schema: 'archway.flows.definition.v1',
    slug: 'reused-code-id',
    title: 'Reused Code Id',
    tenant: { connectProfileSlug: 'no-row-profile' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'old_http', title: 'Computed', type: 'code', language: 'javascript', code: 'return { ok: true };' }],
    edges: [{ from: 'start', port: 'out', to: 'old_http' }],
    ui: {
      credentialMappings: {
        'open:http': {
          nodeId: 'old_http',
          nodeType: 'http_request',
          connectProfile: 'no-row-profile',
          credentialRef: 'connect:no-row-profile/http_key',
          open: true,
        },
      },
    },
  };
  const reusedCodeRes = await createAndPublish(app, headers, reusedCodeId);
  assert.equal(reusedCodeRes.status, 200, await reusedCodeRes.clone().text());

  const oneOfTwoOpen = {
    schema: 'archway.flows.definition.v1',
    slug: 'one-of-two-open',
    title: 'One of Two Open',
    tenant: { connectProfileSlug: 'newly-saved' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'chosen_step', title: 'Chosen', type: 'http_request', method: 'GET', url: 'https://api.example.com/a', headers: { Authorization: { $secretRef: 'connect:newly-saved/api_key' } } },
      { id: 'open_step', title: 'Open', type: 'http_request', method: 'GET', url: 'https://api.example.com/b', headers: { 'X-Api-Key': { $secretRef: 'connect:newly-saved/http_header_open' } } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'chosen_step' },
      { from: 'chosen_step', port: 'out', to: 'open_step' },
    ],
    ui: {
      credentialMappings: {
        'open:step2': {
          nodeId: 'open_step',
          nodeType: 'http_request',
          connectProfile: 'newly-saved',
          credentialRef: 'connect:newly-saved/http_header_open',
          open: true,
          resolved: true,
        },
      },
    },
  };
  const oneOpenRes = await createAndPublish(app, headers, oneOfTwoOpen);
  assert.equal(oneOpenRes.status, 422, await oneOpenRes.clone().text());
  const oneOpenBody = (await oneOpenRes.json()) as { steps?: string[] };
  assert.deepEqual(oneOpenBody.steps, ['open_step']);

  const blockedWithSecondKey = {
    schema: 'archway.flows.definition.v1',
    slug: 'blocked-with-second-key',
    title: 'Blocked With Second Key',
    tenant: { connectProfileSlug: 'hubspot-off' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fetch', title: 'Fetch', type: 'http_request', method: 'GET', url: 'https://api.example.com/v1', headers: { Authorization: { $secretRef: 'connect:hubspot-off/api_key' } } },
    ],
    edges: [{ from: 'start', port: 'out', to: 'fetch' }],
    ui: {
      credentialMappings: {
        'unbrought:m2': {
          nodeId: 'fetch',
          nodeType: 'http_request',
          inlineUnbrought: true,
          baselineRefs: ['connect:hubspot-off/api_key'],
        },
      },
    },
  };
  const blockedSecondRes = await createAndPublish(app, headers, blockedWithSecondKey);
  assert.equal(blockedSecondRes.status, 422, await blockedSecondRes.clone().text());
  const blockedSecondBody = (await blockedSecondRes.json()) as { steps?: string[] };
  assert.deepEqual(blockedSecondBody.steps, ['fetch']);

  await seedBinding(pool, orgId, 'hubspot-unauth', { displayName: 'HubSpot Unauth', enabled: true, lastStatus: 'unauthorized', credentialRef: 'connect:hubspot-unauth/api_key' });
  const signedOutWithSecondKey = {
    schema: 'archway.flows.definition.v1',
    slug: 'signed-out-with-second-key',
    title: 'Signed Out With Second Key',
    tenant: { connectProfileSlug: 'hubspot-unauth' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fetch', title: 'Fetch', type: 'http_request', method: 'GET', url: 'https://api.example.com/v1', headers: { Authorization: { $secretRef: 'connect:hubspot-unauth/api_key' } } },
    ],
    edges: [{ from: 'start', port: 'out', to: 'fetch' }],
    ui: {
      credentialMappings: {
        'unbrought:m2': {
          nodeId: 'fetch',
          nodeType: 'http_request',
          inlineUnbrought: true,
          baselineRefs: ['connect:hubspot-unauth/api_key'],
        },
      },
    },
  };
  const signedOutSecondRes = await createAndPublish(app, headers, signedOutWithSecondKey);
  assert.equal(signedOutSecondRes.status, 422, await signedOutSecondRes.clone().text());
  const signedOutSecondBody = (await signedOutSecondRes.json()) as { steps?: string[] };
  assert.deepEqual(signedOutSecondBody.steps, ['fetch']);
});
